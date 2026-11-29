import { createHash } from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `check()` is truthy; fails the test with `what` if it takes too long. */
export async function waitFor(check, what = 'condition', timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = check();
    if (value) return value;
    await sleep(5);
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
}

/** Deterministic, non-repeating bytes: the same seed always gives the same file, and a flipped byte is detectable. */
export function makeBytes(size, seed = 1) {
  const out = new Uint8Array(size);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 0xff;
  }
  return out;
}

export const makeFile = (size, name = 'test.bin', seed = 1, type = 'application/octet-stream') => new File([makeBytes(size, seed)], name, { type });

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Keeps every state the object reports, so a test can look at the whole history, not only the end. */
export function track() {
  const history = [];
  return {
    history,
    onChange: (state) => history.push(state),
    get last() {
      return history[history.length - 1] ?? {};
    },
    phases: () => history.map((s) => s.phase).filter((phase, i, all) => phase !== all[i - 1]),
  };
}

/** A sink that keeps everything in an array, so tests can compare the bytes with the original. */
export function recordingSink({ writeDelayMs = 0, failAfterBytes = Infinity, failWith = null } = {}) {
  const chunks = [];
  let total = 0;
  let pending = 0;
  const sink = {
    kind: 'test',
    chunks,
    closed: false,
    aborted: false,
    peakPending: 0,
    async write(bytes) {
      pending += bytes.byteLength;
      sink.peakPending = Math.max(sink.peakPending, pending);
      if (writeDelayMs) await sleep(writeDelayMs);
      if (total + bytes.byteLength > failAfterBytes) {
        pending -= bytes.byteLength;
        throw failWith ?? Object.assign(new Error('disk full'), { name: 'QuotaExceededError' });
      }
      chunks.push(bytes.slice()); // a copy, as a real disk would hold
      total += bytes.byteLength;
      pending -= bytes.byteLength;
    },
    async close() {
      sink.closed = true;
      return { kind: 'test', name: 'saved' };
    },
    async abort() {
      sink.aborted = true;
    },
    get bytes() {
      const out = new Uint8Array(total);
      let at = 0;
      for (const chunk of chunks) {
        out.set(chunk, at);
        at += chunk.byteLength;
      }
      return out;
    },
  };
  return sink;
}

// ---------------------------------------------------------------------------------------------------------------
// Scripted other sides, for hostile-behaviour tests: they use the same stand-in PeerJS, but say whatever the test wants.
import { Peer, network } from './fakes/peerjs.js';
import { createReceiver } from '../src/share/receiver.js';
import { createSender } from '../src/share/sender.js';
import { frame } from '../src/share/wire.js';

export { network };

let counter = 0;
const nextId = (prefix) => `${prefix}-${++counter}-${Math.random().toString(36).slice(2, 8)}`;

/** A fake "sender" that listens under `id` and lets the test say anything to whoever connects. */
export async function scriptedSender(id = nextId('tc-scripted')) {
  const peer = new Peer(id, {});
  await new Promise((resolve) => peer.on('open', resolve));
  const seen = { conn: null, messages: [], binary: 0, closed: false };
  peer.on('connection', (conn) => {
    seen.conn = conn;
    conn.on('data', (data) => (typeof data === 'string' ? seen.messages.push(JSON.parse(data)) : seen.binary++));
    conn.on('close', () => (seen.closed = true));
  });
  const send = (message) => seen.conn.send(typeof message === 'string' ? message : JSON.stringify(message));
  return {
    id,
    peer,
    seen,
    send,
    raw: (data) => seen.conn.send(data),
    chunk: (index, bytes) => seen.conn.send(frame(index, bytes)),
    types: () => seen.messages.map((m) => m.type),
    close: () => seen.conn?.close(),
  };
}

/** A fake "receiver" that connects to a real sender's link and lets the test say anything. */
export async function scriptedReceiver(linkId, { hello = true, agent = 'Chrome on Windows' } = {}) {
  const peer = new Peer(nextId('tcr-scripted'), {});
  await new Promise((resolve) => peer.on('open', resolve));
  const conn = peer.connect(linkId, { serialization: 'raw', reliable: true });
  const seen = { messages: [], binary: 0, closed: false, bytes: 0 };
  conn.on('data', (data) => {
    if (typeof data === 'string') seen.messages.push(JSON.parse(data));
    else {
      seen.binary++;
      seen.bytes += data.byteLength - 4;
    }
  });
  conn.on('close', () => (seen.closed = true));
  conn.on('error', () => (seen.closed = true));
  await waitFor(() => conn.open, 'scripted receiver to connect');
  const send = (message) => conn.send(typeof message === 'string' ? message : JSON.stringify(message));
  if (hello) send({ type: 'hello', v: 1, agent });
  return { peer, conn, seen, send, types: () => seen.messages.map((m) => m.type), close: () => conn.close() };
}

/** A real sender, started and waiting with its link ready. */
export async function startSender(file, { timing, name, mimeType } = {}) {
  const log = track();
  const sender = createSender({ file, name, mimeType, onChange: log.onChange, timing });
  sender.start();
  await waitFor(() => log.last.phase === 'waiting' || log.last.phase === 'failed', 'the link');
  return { sender, log, id: log.last.link?.split('#/receive/')[1] };
}

/** A real receiver (not started). The sink is a recording one unless you pass another. */
export function makeReceiver(id, { sink = recordingSink(), timing, canSaveToDisk = () => true, openSink } = {}) {
  const log = track();
  const calls = { opened: 0 };
  const receiver = createReceiver({
    peerId: id,
    onChange: log.onChange,
    canSaveToDisk,
    timing,
    openSink: openSink ?? (async () => {
      calls.opened++;
      return sink;
    }),
  });
  return { receiver, log, sink, calls };
}

/** Runs one whole transfer between a real sender and a real receiver. Resolves when both are finished. */
export async function transfer(file, { sinkOptions, timing, decideAfterMs = 0, name, mimeType } = {}) {
  const sink = recordingSink(sinkOptions);
  const { sender, log: sent, id } = await startSender(file, { timing, name, mimeType });
  const { receiver, log: got } = makeReceiver(id, { sink, timing });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking', 'sender to be asked');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing', 'receiver to choose');
  if (decideAfterMs) await sleep(decideAfterMs);
  receiver.save();
  await waitFor(() => ['done', 'failed', 'ended'].includes(got.last.phase) && ['done', 'failed', 'ended'].includes(sent.last.phase), 'both sides to finish', 60_000);
  return { sender, sent, receiver, got, sink, id };
}
