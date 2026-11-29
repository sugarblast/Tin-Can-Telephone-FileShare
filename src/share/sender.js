// The sending side: one file, one link, one approval.
//
//   const sender = createSender({ file, name, mimeType, onChange, timing })
//   sender.start()   makes the link (contacts the PeerJS service)
//   sender.allow()   the person agreed to send to whoever just opened the link
//   sender.deny()    they did not
//   sender.cancel()  stop (also ends the link)
//
// onChange gets { phase, link, agent, name, sent, total, speed, message, confirmed }, where phase is
//   'idle' | 'starting' | 'waiting' (link ready) | 'asking' (someone opened it: allow or deny?)
//   | 'choosing' (approved; the friend is deciding whether to save) | 'sending' | 'done' | 'failed'
//   | 'ended' (cancelled, denied or declined)
//
// A link works for one approved transfer. Before approval a second visitor is told it is busy (and a visitor
// who leaves without an answer frees the link again); after approval, or when the sender stops, the link is dead.
//
// Flow control, two layers: the data channel's own queue (HIGH_WATER / LOW_WATER) protects this side, and the
// receiver's `ack` messages (bytes WRITTEN so far) keep a slow disk on the other side from piling data up in memory.

import { ACK_WINDOW, CHUNK_BYTES, HIGH_WATER, LINK_PREFIX, LOW_WATER, PROTOCOL, TIMING, shareLink } from './config.js';
import { ShareError } from './errors.js';
import { closeAfterFlush, newId, openPeer, peerError } from './peer.js';
import { chunkCount, cleanLabel, frame, parse, safeName, sendJson, windowSpeed } from './wire.js';

const plain = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '').slice(0, 200);
const now = () => performance.now();
const closedError = () => new ShareError('closed', 'The connection closed.');

export function createSender({ file, name, mimeType, onChange, timing = {} }) {
  const t = { ...TIMING, ...timing };
  const size = file.size;
  const fileName = safeName(name ?? file.name) || 'file';
  const fileType = typeof (mimeType ?? file.type) === 'string' ? (mimeType ?? file.type) : '';
  let state = { phase: 'idle', link: null, agent: null, name: fileName, sent: 0, total: size, speed: 0, message: '', confirmed: false };
  let peer = null;
  let conn = null;
  let over = false; // finished, one way or another
  let approved = false; // the person tapped Send (or Don't send): this link is used up
  let pumping = false;
  let finishing = false; // everything is sent; waiting to hear that it was saved
  let sentBytes = 0;
  let acked = 0; // bytes the receiver says it has written
  let ackWaiter = null;
  let lastMove = 0;
  let ticker = null;
  let helloTimer = null;
  let decideTimer = null;
  const samples = [];

  const set = (patch) => {
    state = { ...state, ...patch };
    onChange(state);
  };

  function end(phase, message = '', extra = {}) {
    if (over) return;
    over = true;
    clearInterval(ticker);
    clearTimeout(helloTimer);
    clearTimeout(decideTimer);
    wakeWindow(); // lets a paused pump notice that it is over
    set({ phase, message, speed: 0, ...(phase === 'done' ? { sent: size } : {}), ...extra });
    const [c, p] = [conn, peer];
    conn = peer = null;
    closeAfterFlush(c, p);
  }

  async function start() {
    if (state.phase !== 'idle') return;
    set({ phase: 'starting' });
    if (!(size > 0)) return end('failed', 'That file is empty, so there is nothing to send.');
    let opened;
    try {
      opened = await openPeer(newId(LINK_PREFIX), { brokerMs: t.brokerMs });
    } catch (error) {
      return end('failed', error.message);
    }
    if (over) {
      try {
        opened.destroy(); // stopped while it was still connecting
      } catch {
        /* already gone */
      }
      return undefined;
    }
    peer = opened;
    peer.on('connection', onConnection);
    // Only a link that is still waiting needs the service; a transfer in progress runs directly between the two browsers.
    peer.on('disconnected', () => {
      if (state.phase === 'waiting') end('failed', 'The link stopped working because the connection to the PeerJS service dropped. Make a new link.');
    });
    peer.on('error', (error) => {
      if (state.phase === 'waiting') end('failed', peerError(error).message);
    });
    set({ phase: 'waiting', link: shareLink(peer.id) });
    return undefined;
  }

  function onConnection(next) {
    if (over) {
      next.close();
      return;
    }
    if (conn || approved) {
      next.on('open', () => {
        try {
          sendJson(next, { type: 'busy' });
        } catch {
          /* it left already */
        }
        setTimeout(() => next.close(), 400);
      });
      return;
    }
    conn = next;
    helloTimer = setTimeout(() => {
      // Someone connected but never said hello: free the link for a real visitor.
      if (conn === next && state.phase === 'waiting') {
        conn = null;
        next.close();
      }
    }, t.helloMs);
    next.on('data', (data) => onData(next, data));
    next.on('close', () => onClose(next));
    next.on('error', () => onClose(next));
  }

  function onClose(closed) {
    if (closed !== conn || over) return;
    conn = null;
    clearTimeout(helloTimer);
    if (state.phase === 'asking') {
      set({ phase: 'waiting', agent: null, message: 'Your friend left before you answered. The link still works.' });
    } else if (state.phase === 'choosing') {
      end('failed', 'Your friend left before choosing. The link no longer works. Make a new link to try again.');
    } else if (state.phase === 'sending' && !finishing) {
      end('failed', 'The connection dropped before the file arrived. Make a new link to try again.');
    } else if (state.phase === 'sending' && finishing) {
      end('done', 'The file was sent, but the connection closed before your friend’s device confirmed that it was saved.', { confirmed: false });
    }
  }

  function onData(from, data) {
    if (from !== conn || over) return;
    const message = parse(data)?.json;
    if (!message) return; // nothing the other side says can hurt us: unknown or broken messages are ignored
    switch (message.type) {
      case 'hello':
        if (state.phase !== 'waiting') return;
        clearTimeout(helloTimer);
        set({ phase: 'asking', agent: cleanLabel(message.agent), message: '' });
        break;
      case 'ready':
        if (state.phase === 'choosing') startSending();
        break;
      case 'ack':
        // Only believe an ack that makes sense: it cannot go backwards, and cannot count bytes that were never sent.
        if (state.phase === 'sending' && Number.isInteger(message.received) && message.received >= acked && message.received <= sentBytes) {
          acked = message.received;
          lastMove = now();
          wakeWindow();
        }
        break;
      case 'reject':
        if (message.declined === true) end('ended', 'Your friend chose not to save the file. The link no longer works.');
        else end('failed', `Your friend’s device cannot take this file: ${plain(message.reason) || 'no reason given'}`);
        break;
      case 'stored':
        if (state.phase === 'sending' && finishing) end('done', '', { confirmed: true });
        break;
      case 'failed':
        end('failed', `The file arrived, but your friend’s device could not save it: ${plain(message.reason) || 'no reason given'}`);
        break;
      case 'cancel':
        if (state.phase === 'waiting' || state.phase === 'asking') {
          // A visitor who backs out before the sender has answered frees the link again, the same as one who closes the page.
          const gone = conn;
          conn = null;
          clearTimeout(helloTimer);
          try {
            gone.close();
          } catch {
            /* already closed */
          }
          set({ phase: 'waiting', agent: null, message: 'Your friend left before you answered. The link still works.' });
        } else {
          end('ended', 'Your friend cancelled the transfer.');
        }
        break;
    }
  }

  function allow() {
    if (state.phase !== 'asking' || !conn) return;
    approved = true;
    sendJson(conn, { type: 'metadata', v: PROTOCOL, name: fileName, size, mimeType: fileType, totalChunks: chunkCount(size) });
    set({ phase: 'choosing', sent: 0, speed: 0, message: '' });
    // The stall timer does not run while a person is deciding. This is a backup in case the friend goes quiet.
    decideTimer = setTimeout(() => {
      try {
        if (conn?.open) sendJson(conn, { type: 'cancel' });
      } catch {
        /* it left already */
      }
      end('failed', 'Your friend did not choose in time, so the transfer was stopped. The link no longer works. Make a new link to try again.');
    }, t.decideMs + t.decideGraceMs);
  }

  function startSending() {
    clearTimeout(decideTimer);
    lastMove = now();
    set({ phase: 'sending', sent: 0, speed: 0, message: '' });
    ticker = setInterval(tick, 250);
    pump();
  }

  function deny() {
    if (state.phase !== 'asking' || !conn) return;
    approved = true;
    try {
      sendJson(conn, { type: 'denied' });
    } catch {
      /* it left already */
    }
    end('ended', 'You did not send it. The link no longer works.');
  }

  function cancel() {
    if (over) return;
    try {
      if (conn?.open) sendJson(conn, { type: 'cancel' });
    } catch {
      /* it left already */
    }
    end('ended', 'Sharing stopped. The link no longer works.');
  }

  /** Progress and speed four times a second, and giving up when nothing has moved for too long. */
  function tick() {
    const channel = conn?.dataChannel;
    if (over || !channel) return;
    const at = now();
    // What has left the queue is as close to "arrived" as the sender can know; what the receiver wrote is certain.
    const delivered = Math.min(size, Math.max(state.sent, sentBytes - channel.bufferedAmount, acked));
    if (delivered > state.sent) lastMove = at;
    if (finishing) {
      // Everything is out; only the friend's "stored" is missing. Acks (sent while the file is being closed) count as movement.
      if (at - lastMove > t.storedMs) {
        end('done', 'The file was sent, but your friend’s device did not confirm that it was saved.', { confirmed: false });
        return;
      }
    } else if (at - lastMove > t.stallMs) {
      end('failed', 'The transfer stalled, so it was stopped. Keep this tab open on both devices and make a new link to try again.');
      return;
    }
    set({ sent: delivered, speed: windowSpeed(samples, at, delivered) });
  }

  /** Resolves when the data channel has room. Over HIGH_WATER it waits for the channel's own "buffered amount low" signal. */
  function room() {
    return new Promise((resolve, reject) => {
      const channel = conn?.dataChannel;
      if (over || !channel) return reject(closedError());
      if (channel.bufferedAmount <= HIGH_WATER) return resolve();
      let poll = null;
      const settle = (fn, value) => {
        clearInterval(poll);
        channel.removeEventListener('bufferedamountlow', onLow);
        fn(value);
      };
      const onLow = () => settle(resolve);
      channel.addEventListener('bufferedamountlow', onLow);
      poll = setInterval(() => {
        // Belt and braces, in case a browser never sends the event.
        if (over || conn?.dataChannel !== channel) settle(reject, closedError());
        else if (channel.bufferedAmount <= LOW_WATER) settle(resolve);
      }, 250);
      return undefined;
    });
  }

  /** Resolves when the receiver is not too far behind (fewer than ACK_WINDOW bytes sent but not yet reported written). */
  function windowOpen() {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (over) return reject(closedError());
        if (sentBytes - acked <= ACK_WINDOW) return resolve();
        ackWaiter = check; // an ack, or the end of the transfer, calls this again
        return undefined;
      };
      check();
    });
  }

  function wakeWindow() {
    const waiting = ackWaiter;
    ackWaiter = null;
    waiting?.();
  }

  async function readSlice(at) {
    try {
      return await file.slice(at, Math.min(size, at + CHUNK_BYTES)).arrayBuffer();
    } catch {
      throw new ShareError('read', 'Could not read the file any more. It may have been moved, renamed or changed. Make a new link to try again.');
    }
  }

  /** Reads the file in slices and sends each one, pausing whenever the channel or the receiver is backed up. */
  async function pump() {
    if (pumping || over) return;
    pumping = true;
    try {
      conn.dataChannel.bufferedAmountLowThreshold = LOW_WATER;
      let index = 0;
      for (let at = 0; at < size; at += CHUNK_BYTES) {
        await room();
        await windowOpen();
        if (over) return;
        const bytes = await readSlice(at);
        if (over) return;
        conn.send(frame(index++, bytes));
        sentBytes += bytes.byteLength;
      }
      if (over) return;
      finishing = true;
      lastMove = now();
      sendJson(conn, { type: 'complete' });
    } catch (error) {
      if (error?.code === 'read') end('failed', error.message);
      else end('failed', error instanceof ShareError ? 'The connection dropped before the file arrived. Make a new link to try again.' : 'Something went wrong while sending. Make a new link to try again.');
    }
  }

  return {
    start,
    allow,
    deny,
    cancel,
    get state() {
      return state;
    },
  };
}
