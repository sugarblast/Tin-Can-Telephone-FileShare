// The receiving side: connects to a link, waits for the sender's approval, shows the file's details, waits for the
// person to choose Save or Don't save, takes the file in and writes it out as it arrives.
//
//   const receiver = createReceiver({ peerId, onChange, openSink, canSaveToDisk, timing })
//   receiver.start()    connects (contacts the PeerJS service); call it when the person taps Receive
//   receiver.save()     the person tapped Save. Call it straight from the tap: it opens the save window (see sink.js)
//   receiver.decline()  the person tapped Don't save
//   receiver.cancel()   stop
//
// onChange gets { phase, meta, picking, received, total, speed, message, result }, where phase is
//   'ready' | 'connecting' | 'waiting' (for the sender to approve) | 'choosing' (the person decides)
//   | 'receiving' | 'saving' | 'done' | 'declined' (the sender chose not to send) | 'failed' | 'ended' (cancelled)
// and meta is { name, size, mimeType, totalChunks, risky } once the sender has described the file.
//
// Everything the other side sends is treated as untrusted: sizes are checked against what it announced and
// against the limit, chunk numbers must arrive in order and have exactly the right size, the sender may not run
// further ahead than the flow-control window, and nothing is kept unless it all adds up.

import { ACK_EVERY, ACK_WINDOW, CHUNK_BYTES, HIGH_WATER, PROTOCOL, TIMING } from './config.js';
import { closeAfterFlush, connectFailed, newReceiverId, openPeer, peerError } from './peer.js';
import { openSink as defaultOpenSink, storageMessage, supportsDisk } from './sink.js';
import { deviceLabel, parse, readMetadata, sendJson, windowSpeed } from './wire.js';

const now = () => performance.now();

export function createReceiver({ peerId, onChange, openSink = defaultOpenSink, canSaveToDisk = supportsDisk, timing = {} }) {
  const t = { ...TIMING, ...timing };
  let state = { phase: 'ready', meta: null, picking: false, received: 0, total: 0, speed: 0, message: '', result: null };
  let peer = null;
  let conn = null;
  let over = false;
  // hello (waiting for the file's details) > deciding (the person chooses) > file (chunks arrive) > after-file > saving
  let stage = 'hello';
  let meta = null;
  let sink = null;
  let nextIndex = 0;
  let fileGot = 0; // bytes that have arrived
  let written = 0; // bytes that have been stored
  let ackedAt = 0; // `written` at the time of the last ack
  let writeChain = Promise.resolve();
  let lastMove = 0;
  let connectTimer = null;
  let decideTimer = null;
  let ticker = null;
  let beat = null;
  const samples = [];

  const set = (patch) => {
    state = { ...state, ...patch };
    onChange(state);
  };
  const tell = (message) => {
    try {
      if (conn?.open) sendJson(conn, message);
    } catch {
      /* it left already */
    }
  };

  function end(phase, message = '', extra = {}) {
    if (over) return;
    over = true;
    clearTimeout(connectTimer);
    clearTimeout(decideTimer);
    clearInterval(ticker);
    clearInterval(beat);
    const leftover = sink;
    sink = null;
    if (leftover && phase !== 'done') leftover.abort().catch(() => {}); // nothing half-saved is left behind
    set({ phase, message, speed: 0, picking: false, ...extra });
    const [c, p] = [conn, peer];
    conn = peer = null;
    closeAfterFlush(c, p);
  }

  /** The other side broke the rules (or the data does not add up): tell it, save nothing. */
  function bad(message = 'The other device sent something Tin-Can Telephone did not expect, so nothing was saved.') {
    tell({ type: 'failed', reason: 'protocol' });
    end('failed', message);
  }

  async function start() {
    if (state.phase !== 'ready') return;
    set({ phase: 'connecting' });
    let opened;
    try {
      opened = await openPeer(newReceiverId(), { brokerMs: t.brokerMs });
    } catch (error) {
      return end('failed', error.message);
    }
    if (over) {
      try {
        opened.destroy();
      } catch {
        /* already gone */
      }
      return undefined;
    }
    peer = opened;
    // Once connected the service is no longer needed, so only a failure while connecting matters.
    peer.on('error', (error) => {
      if (state.phase === 'connecting') end('failed', peerError(error).message);
    });
    const next = peer.connect(peerId, { serialization: 'raw', reliable: true, label: 'tin-can-share' });
    if (!next) return end('failed', connectFailed().message);
    conn = next;
    connectTimer = setTimeout(() => end('failed', connectFailed().message), t.connectMs);
    next.on('open', () => {
      clearTimeout(connectTimer);
      sendJson(next, { type: 'hello', v: PROTOCOL, agent: deviceLabel() });
      lastMove = now();
      ticker = setInterval(tick, 250);
      set({ phase: 'waiting' });
    });
    next.on('data', onData);
    next.on('close', onClose);
    next.on('error', (error) => end('failed', peerError(error).message));
    return undefined;
  }

  function onClose() {
    if (over || stage === 'saving') return; // a file that is already complete is still saved
    end('failed', stage === 'file' || stage === 'after-file' ? 'The connection dropped before the whole file arrived, so nothing was saved. Ask your friend for a new link.' : 'The connection closed. Your friend may have closed their window. Ask them for a new link.');
  }

  function onData(data) {
    if (over || stage === 'saving') return; // once the whole file is in, nothing more can change it
    const packet = parse(data);
    if (!packet) return bad();
    if (packet.json) onMessage(packet.json);
    else onChunk(packet.chunk);
  }

  function onMessage(message) {
    switch (message.type) {
      case 'busy':
        return end('failed', 'Someone else is already using this link, or it was already used. Ask your friend for a new one.');
      case 'denied':
        return end('declined', 'Your friend chose not to send the file.');
      case 'cancel':
        return end('failed', 'Your friend stopped sharing before the file arrived. Nothing was saved.');
      case 'metadata':
        return offer(message);
      case 'complete':
        return finish();
      default:
        return bad();
    }
  }

  /** The sender approved and described the file. Check it, then hand the decision to the person. */
  function offer(message) {
    if (stage !== 'hello' || state.phase !== 'waiting') return bad();
    const read = readMetadata(message, { canSaveToDisk: canSaveToDisk() });
    if (read.error) {
      tell({ type: 'reject', reason: read.error });
      return end('failed', read.error);
    }
    meta = read;
    stage = 'deciding';
    // The stall timer does not run while a person is deciding; they get this long instead.
    decideTimer = setTimeout(() => {
      tell({ type: 'cancel' });
      end('failed', 'You did not choose in time, so the transfer was cancelled and nothing was saved. Ask your friend for a new link.');
    }, t.decideMs);
    set({ phase: 'choosing', meta, total: meta.size, received: 0, speed: 0 });
    return undefined;
  }

  /** The person tapped Save. Must be called straight from that tap, so the save window is allowed to open. */
  async function save() {
    if (over || stage !== 'deciding' || state.picking) return;
    set({ picking: true });
    let opened;
    try {
      opened = await openSink(meta); // the save window opens here, inside the tap
    } catch (error) {
      if (over || stage !== 'deciding') return;
      if (error?.name === 'AbortError') {
        // They closed the save window: treat it as "cancel".
        tell({ type: 'cancel' });
        return end('ended', 'You closed the save window, so nothing was saved.');
      }
      tell({ type: 'reject', reason: 'The file could not be opened to save into.' });
      return end('failed', storageMessage(error));
    }
    if (over || stage !== 'deciding') {
      await opened.abort().catch(() => {}); // the sender gave up while the save window was open
      return;
    }
    clearTimeout(decideTimer);
    sink = opened;
    stage = 'file';
    nextIndex = 0;
    lastMove = now();
    set({ phase: 'receiving', picking: false, received: 0, speed: 0 });
    tell({ type: 'ready' });
  }

  function decline() {
    if (over || stage !== 'deciding') return;
    tell({ type: 'reject', reason: 'Your friend chose not to save the file.', declined: true });
    end('ended', 'You chose not to save the file. Nothing was saved.');
  }

  function onChunk({ index, bytes }) {
    if (stage === 'after-file') return bad('More data arrived than your friend announced, so nothing was saved.');
    if (stage !== 'file') return bad();
    if (index !== nextIndex) return bad('Some of the file arrived out of order, so nothing was saved.');
    if (index >= meta.totalChunks) return bad('More data arrived than your friend announced, so nothing was saved.');
    const expected = index === meta.totalChunks - 1 ? meta.size - index * CHUNK_BYTES : CHUNK_BYTES;
    if (bytes.byteLength !== expected) return bad('A piece of the file had the wrong size, so nothing was saved.');
    // An honest sender never runs further ahead than the window it was given.
    if (fileGot - written > ACK_WINDOW + HIGH_WATER) return bad('Data arrived faster than it could be saved, so the transfer was stopped and nothing was saved.');
    nextIndex++;
    fileGot += bytes.byteLength;
    lastMove = now();
    if (nextIndex === meta.totalChunks) stage = 'after-file';
    queueWrite(bytes);
    return undefined;
  }

  /** Writes chunks one after another, in order, waiting for each, and reports progress to the sender. */
  function queueWrite(bytes) {
    writeChain = writeChain.then(async () => {
      if (over) return;
      try {
        await sink.write(bytes);
      } catch (error) {
        return storageFailed(error);
      }
      written += bytes.byteLength;
      lastMove = now();
      if (written - ackedAt >= ACK_EVERY) {
        ackedAt = written;
        tell({ type: 'ack', received: written });
      }
      return undefined;
    });
  }

  function storageFailed(error) {
    if (over) return;
    const reason = storageMessage(error);
    tell({ type: 'failed', reason: error?.name === 'QuotaExceededError' ? 'out of space' : 'could not save' });
    end('failed', reason);
  }

  async function finish() {
    if (stage !== 'after-file') return bad('The transfer ended early, so nothing was saved.');
    stage = 'saving';
    clearInterval(ticker);
    set({ phase: 'saving', received: meta.size, speed: 0 });
    // Closing a very large file can take a while: keep telling the sender that things are moving.
    beat = setInterval(() => tell({ type: 'ack', received: written }), 5000);
    await writeChain;
    if (over) return;
    let result;
    try {
      result = await sink.close();
    } catch (error) {
      return storageFailed(error);
    }
    clearInterval(beat);
    tell({ type: 'stored' });
    end('done', '', { result });
    return undefined;
  }

  function tick() {
    if (over || (stage !== 'file' && stage !== 'after-file')) return;
    const at = now();
    if (at - lastMove > t.stallMs) {
      tell({ type: 'cancel' });
      end('failed', 'Nothing arrived for a while, so the transfer stopped and nothing was saved. Ask your friend for a new link.');
      return;
    }
    set({ received: fileGot, speed: windowSpeed(samples, at, fileGot) });
  }

  function cancel() {
    if (over || stage === 'saving') return;
    tell({ type: 'cancel' });
    end('ended', 'Cancelled. Nothing was saved.');
  }

  return {
    start,
    save,
    decline,
    cancel,
    get state() {
      return state;
    },
  };
}
