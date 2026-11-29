// A hostile or broken other side. Each test scripts one side by hand (see scriptedSender / scriptedReceiver) and
// checks that the real side on the other end stops safely and keeps nothing.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ACK_EVERY, ACK_WINDOW, CHUNK_BYTES } from '../../src/share/config.js';
import { makeBytes, makeFile, makeReceiver, network, recordingSink, scriptedReceiver, scriptedSender, sha256, sleep, startSender, waitFor } from '../helpers.js';

beforeEach(() => network.reset());
afterEach(() => network.reset());

const finished = (phase) => ['done', 'failed', 'ended', 'declined'].includes(phase);
const meta = (over = {}) => ({ type: 'metadata', v: 1, name: 'x.bin', size: 3 * CHUNK_BYTES, mimeType: 'application/octet-stream', totalChunks: 3, ...over });
const chunkOf = (n, byte = 7) => new Uint8Array(n).fill(byte);

/** Real receiver connected to a scripted sender, up to the point where the person has tapped Save. */
async function receiverReady(metadata = meta(), { sinkOptions, timing, canSaveToDisk } = {}) {
  const hostile = await scriptedSender();
  const sink = recordingSink(sinkOptions);
  const { receiver, log, calls } = makeReceiver(hostile.id, { sink, timing, canSaveToDisk });
  receiver.start();
  await waitFor(() => hostile.types().includes('hello'), 'hello');
  hostile.send(metadata);
  await waitFor(() => log.last.phase === 'choosing' || finished(log.last.phase), 'metadata to be handled');
  return { hostile, receiver, log, sink, calls };
}

async function receiverReceiving(metadata, options) {
  const ctx = await receiverReady(metadata, options);
  assert.equal(ctx.log.last.phase, 'choosing');
  ctx.receiver.save();
  await waitFor(() => ctx.hostile.types().includes('ready'), 'ready');
  return ctx;
}

const stopped = async (ctx, pattern) => {
  await waitFor(() => finished(ctx.log.last.phase), 'the receiver to stop');
  assert.equal(ctx.log.last.phase, 'failed', ctx.log.last.message);
  if (pattern) assert.match(ctx.log.last.message, pattern);
  assert.equal(ctx.sink.closed, false, 'nothing may be finished or saved');
  await sleep(20);
  if (ctx.sink.chunks.length || ctx.calls.opened) assert.equal(ctx.sink.aborted, true, 'what was opened is thrown away');
};

// ---------------------------------------------------------------- hostile sender (talking to the real receiver)

test('H1. the sender lies about the size: more data than announced', async () => {
  const ctx = await receiverReceiving(meta({ size: CHUNK_BYTES, totalChunks: 1 }));
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  ctx.hostile.chunk(1, chunkOf(CHUNK_BYTES)); // a chunk that was never announced
  await stopped(ctx, /More data arrived than your friend announced/);
});

test('H2. the sender lies about the size: a chunk of the wrong length', async () => {
  const ctx = await receiverReceiving(meta());
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES - 1));
  await stopped(ctx, /wrong size/);
});

test('H3. the last chunk is longer than it should be', async () => {
  const ctx = await receiverReceiving(meta({ size: CHUNK_BYTES + 10, totalChunks: 2 }));
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  ctx.hostile.chunk(1, chunkOf(11));
  await stopped(ctx, /wrong size/);
});

test('H4. chunks out of order', async () => {
  const ctx = await receiverReceiving(meta());
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  ctx.hostile.chunk(2, chunkOf(CHUNK_BYTES));
  await stopped(ctx, /out of order/);
});

test('H5. a repeated chunk', async () => {
  const ctx = await receiverReceiving(meta());
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  await stopped(ctx, /out of order/);
});

test('H6. complete arrives early', async () => {
  const ctx = await receiverReceiving(meta());
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  ctx.hostile.send({ type: 'complete' });
  await stopped(ctx, /ended early/);
});

test('H7. complete arrives before the person has even chosen', async () => {
  const ctx = await receiverReady();
  ctx.hostile.send({ type: 'complete' });
  await stopped(ctx, /ended early/);
  assert.equal(ctx.calls.opened, 0);
});

test('H8. chunks arrive before the person has agreed to save', async () => {
  const ctx = await receiverReady();
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'failed');
  assert.equal(ctx.calls.opened, 0, 'no save window, no file');
  assert.equal(ctx.sink.chunks.length, 0);
});

test('H9. a second metadata message', async () => {
  const ctx = await receiverReceiving(meta());
  ctx.hostile.send(meta({ name: 'other.exe' }));
  await stopped(ctx);
});

test('H10. a chunk or a message after complete is ignored; the good file is still saved intact', async () => {
  const size = CHUNK_BYTES + 5;
  const bytes = makeBytes(size, 77);
  const ctx = await receiverReceiving(meta({ size, totalChunks: 2 }));
  ctx.hostile.chunk(0, bytes.slice(0, CHUNK_BYTES));
  ctx.hostile.chunk(1, bytes.slice(CHUNK_BYTES));
  ctx.hostile.send({ type: 'complete' });
  ctx.hostile.send({ type: 'complete' });
  ctx.hostile.chunk(2, chunkOf(10));
  ctx.hostile.send('garbage');
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'done', ctx.log.last.message);
  assert.equal(sha256(ctx.sink.bytes), sha256(bytes));
  await waitFor(() => ctx.hostile.types().includes('stored'), 'the stored message to arrive');
  assert.equal(ctx.hostile.types().filter((type) => type === 'stored').length, 1);
});

test('H11. garbage text, broken JSON, wrong shapes, oversized control messages', async () => {
  for (const garbage of ['not json at all', '{"type":', '42', 'null', '[1,2,3]', '{"nope":true}', '{"type":7}', `{"type":"x","pad":"${'a'.repeat(100_000)}"}`]) {
    network.reset();
    const ctx = await receiverReady();
    ctx.hostile.send(garbage);
    await waitFor(() => finished(ctx.log.last.phase), `garbage ${garbage.slice(0, 20)}`);
    assert.equal(ctx.log.last.phase, 'failed');
    assert.equal(ctx.calls.opened, 0);
  }
});

test('H12. an unknown message type', async () => {
  const ctx = await receiverReady();
  ctx.hostile.send({ type: 'launch-missiles' });
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'failed');
});

test('H13. binary garbage: too short, too long', async () => {
  for (const size of [0, 3, CHUNK_BYTES + 5]) {
    network.reset();
    const ctx = await receiverReceiving(meta());
    ctx.hostile.raw(new ArrayBuffer(size));
    await stopped(ctx);
  }
});

test('H14. a different protocol version is refused politely and nothing is opened', async () => {
  const ctx = await receiverReady(meta({ v: 2 }));
  assert.equal(ctx.log.last.phase, 'failed');
  assert.match(ctx.log.last.message, /different version/);
  assert.equal(ctx.calls.opened, 0);
  await waitFor(() => ctx.hostile.types().includes('reject'));
});

test('H15. oversize: far more than a browser without disk access can hold', async () => {
  const size = 5 * 1024 ** 3;
  const ctx = await receiverReady(meta({ size, totalChunks: Math.ceil(size / CHUNK_BYTES) }), { canSaveToDisk: () => false });
  assert.equal(ctx.log.last.phase, 'failed');
  assert.match(ctx.log.last.message, /bigger than 100 MB/);
  assert.equal(ctx.calls.opened, 0);
  await waitFor(() => ctx.hostile.types().includes('reject'));
});

test('H16. lies in the numbers: zero, negative, fractional, text, huge, and totalChunks that do not match', async () => {
  for (const bad of [{ size: 0, totalChunks: 0 }, { size: -1, totalChunks: 1 }, { size: 1.5, totalChunks: 1 }, { size: '100', totalChunks: 1 }, { size: 1e300, totalChunks: 1 }, { size: 100, totalChunks: 5 }, { size: 100, totalChunks: undefined }]) {
    network.reset();
    const ctx = await receiverReady(meta(bad));
    assert.equal(ctx.log.last.phase, 'failed', JSON.stringify(bad));
    assert.equal(ctx.calls.opened, 0);
  }
});

test('H17. names: a path, direction-flipping characters, an endless name, nothing', async () => {
  const cases = [
    ['../../x', (n) => !/[\\/]/.test(n) && n.includes('x')],
    ['invoice‮fdp.exe', (n) => !/[‪-‮⁦-⁩]/.test(n)],
    [`${'a'.repeat(5000)}.pdf`, (n) => n.length <= 200 && n.endsWith('.pdf')],
    [`${'a'.repeat(100_000)}.pdf`, null], // so long that the whole message is over the 100,000-character cap: refused outright
    ['\u0000\u0001', null],
    ['', null],
    ['..', null],
  ];
  for (const [name, ok] of cases) {
    network.reset();
    const ctx = await receiverReady(meta({ name, size: 10, totalChunks: 1 }));
    if (ok) {
      assert.equal(ctx.log.last.phase, 'choosing', `${JSON.stringify(name).slice(0, 30)}`);
      assert.ok(ok(ctx.log.last.meta.name), `unsafe name shown: ${ctx.log.last.meta.name}`);
    } else {
      assert.equal(ctx.log.last.phase, 'failed', JSON.stringify(name));
    }
  }
});

test('H18. the sender runs ahead of the flow-control window (a slow disk would pile up in memory): the receiver stops it', async () => {
  const size = 60 * 1024 * 1024;
  const ctx = await receiverReceiving(meta({ size, totalChunks: Math.ceil(size / CHUNK_BYTES) }), { sinkOptions: { writeDelayMs: 50 } });
  // an honest sender stops at ACK_WINDOW; this one never listens to acks
  const piece = chunkOf(CHUNK_BYTES);
  for (let i = 0; i < 1100 && !finished(ctx.log.last.phase); i++) {
    ctx.hostile.chunk(i, piece);
    if (i % 50 === 0) await sleep(1);
  }
  await stopped(ctx, /faster than it could be saved/);
});

test('H19. silence: the sender stops sending mid-file', async () => {
  const ctx = await receiverReceiving(meta(), { timing: { stallMs: 300 } });
  ctx.hostile.chunk(0, chunkOf(CHUNK_BYTES));
  await stopped(ctx, /Nothing arrived for a while/);
  assert.ok(ctx.hostile.types().length >= 0);
  await waitFor(() => ctx.hostile.types().includes('cancel'));
});

test('H20. silence before the file: no data at all after ready', async () => {
  const ctx = await receiverReceiving(meta(), { timing: { stallMs: 300 } });
  await stopped(ctx, /Nothing arrived for a while/);
});

test('H21. a sender that connects and vanishes before sending the file details', async () => {
  const hostile = await scriptedSender();
  const { receiver, log } = makeReceiver(hostile.id);
  receiver.start();
  await waitFor(() => hostile.types().includes('hello'));
  hostile.close();
  await waitFor(() => finished(log.last.phase));
  assert.equal(log.last.phase, 'failed');
  assert.match(log.last.message, /connection closed/);
});

test('H22. the sender says "busy" or "denied" or "cancel" at the start', async () => {
  for (const [type, phase, pattern] of [['busy', 'failed', /Someone else/], ['denied', 'declined', /chose not to send/], ['cancel', 'failed', /stopped sharing/]]) {
    network.reset();
    const hostile = await scriptedSender();
    const { receiver, log } = makeReceiver(hostile.id);
    receiver.start();
    await waitFor(() => hostile.types().includes('hello'));
    hostile.send({ type });
    await waitFor(() => finished(log.last.phase));
    assert.equal(log.last.phase, phase, type);
    assert.match(log.last.message, pattern);
  }
});

test('H23. the receiver reports acks as it writes, and they never exceed what was written', async () => {
  const size = 10 * 1024 * 1024;
  const bytes = makeBytes(size, 23);
  const ctx = await receiverReceiving(meta({ size, totalChunks: Math.ceil(size / CHUNK_BYTES) }));
  for (let i = 0, at = 0; at < size; i++, at += CHUNK_BYTES) {
    ctx.hostile.chunk(i, bytes.slice(at, Math.min(size, at + CHUNK_BYTES)));
    if (i % 40 === 0) await sleep(1);
  }
  ctx.hostile.send({ type: 'complete' });
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'done', ctx.log.last.message);
  const acks = ctx.hostile.seen.messages.filter((m) => m.type === 'ack').map((m) => m.received);
  assert.ok(acks.length >= 2, `expected acks about every 4 MB, got ${acks.length}`);
  assert.ok(acks.every((v, i) => v % CHUNK_BYTES === 0 && v <= size && (i === 0 || v > acks[i - 1])), `acks: ${acks}`);
  assert.ok(acks[0] >= ACK_EVERY && acks[0] < ACK_EVERY + CHUNK_BYTES, `first ack at ${acks[0]}`);
  assert.equal(ctx.hostile.seen.messages.at(-1).type, 'stored');
  assert.equal(sha256(ctx.sink.bytes), sha256(bytes));
});

// ---------------------------------------------------------------- hostile receiver (talking to the real sender)

async function senderAsked(file = makeFile(5 * CHUNK_BYTES, 'f.bin', 3), options = {}) {
  const started = await startSender(file, options);
  const visitor = await scriptedReceiver(started.id);
  await waitFor(() => started.log.last.phase === 'asking', 'the sender to be asked');
  return { ...started, visitor };
}

test('S1. a label with markup and control characters is cleaned before the sender sees it', async () => {
  const started = await startSender(makeFile(100));
  await scriptedReceiver(started.id, { agent: '<img src=x onerror=alert(1)>‮\u0000'.padEnd(500, 'z') });
  await waitFor(() => started.log.last.phase === 'asking');
  const agent = started.log.last.agent;
  assert.ok(agent.length <= 60);
  assert.ok(!/[<>=‮\u0000]/.test(agent), agent);
});

test('S2. ready before the sender approved is ignored: nothing is sent', async () => {
  const ctx = await senderAsked();
  ctx.visitor.send({ type: 'ready' });
  await sleep(100);
  assert.equal(ctx.visitor.seen.binary, 0);
  assert.equal(ctx.log.last.phase, 'asking');
  assert.ok(!ctx.visitor.types().includes('metadata'), 'no details are given before the person taps Send');
});

test('S3. ready while the friend is still choosing (before approval) cannot start the transfer', async () => {
  const ctx = await senderAsked();
  ctx.visitor.send({ type: 'ready' });
  ctx.visitor.send({ type: 'ready' });
  await sleep(100);
  assert.equal(ctx.visitor.seen.bytes, 0);
});

test('S4. ack lies: more than was sent, backwards, fractional, negative, text', async () => {
  network.bytesPerMs = 600;
  const file = makeFile(2_000_000, 'f.bin', 4);
  const ctx = await senderAsked(file);
  ctx.visitor.send({ type: 'ready' }); // too early: ignored
  ctx.log.last.phase === 'asking' && ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'ready' });
  await waitFor(() => ctx.log.last.phase === 'sending');
  for (const received of [1e12, -5, 1.5, '4096', null, NaN]) ctx.visitor.send({ type: 'ack', received });
  await sleep(100);
  assert.equal(ctx.log.last.phase, 'sending', 'the lies changed nothing');
  ctx.visitor.send({ type: 'cancel' });
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'ended');
});

test('S5. a receiver that never acks: the sender stops at the window instead of filling memory', async () => {
  const size = ACK_WINDOW + 8 * 1024 * 1024;
  const ctx = await senderAsked(makeFile(size, 'big.bin', 5), { timing: { stallMs: 60_000 } });
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'ready' });
  await waitFor(() => ctx.visitor.seen.bytes >= ACK_WINDOW, 'the window to fill', 20_000);
  await sleep(300);
  const sentWithoutAcks = ctx.visitor.seen.bytes;
  assert.ok(sentWithoutAcks <= ACK_WINDOW + 2 * CHUNK_BYTES, `sent ${sentWithoutAcks} without a single ack (window ${ACK_WINDOW})`);
  assert.equal(ctx.log.last.phase, 'sending');
  // an honest ack opens the window again
  ctx.visitor.send({ type: 'ack', received: sentWithoutAcks });
  await waitFor(() => ctx.visitor.seen.bytes > sentWithoutAcks + CHUNK_BYTES, 'sending to resume after the ack', 10_000);
  ctx.visitor.close();
});

test('S6. stored before the file was sent does not make the sender claim delivery', async () => {
  const ctx = await senderAsked();
  ctx.visitor.send({ type: 'stored' });
  await sleep(50);
  assert.equal(ctx.log.last.phase, 'asking');
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'stored' });
  await sleep(50);
  assert.equal(ctx.log.last.phase, 'choosing');
  assert.equal(ctx.log.last.confirmed, false);
});

test('S7. garbage and unknown messages are ignored; the link keeps working', async () => {
  const ctx = await senderAsked();
  for (const junk of ['nope', '{"type":', '{"type":"warp"}', '[]', 'x'.repeat(200_000)]) ctx.visitor.send(junk);
  ctx.visitor.conn.send(new ArrayBuffer(10));
  await sleep(60);
  assert.equal(ctx.log.last.phase, 'asking');
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
});

test('S8. a rejection reason with markup and control characters is shown as plain text', async () => {
  const ctx = await senderAsked();
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'reject', reason: `<b>hi</b>‮\u0000${'y'.repeat(1000)}` });
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'failed');
  assert.ok(!/[‮\u0000]/.test(ctx.log.last.message));
  assert.ok(ctx.log.last.message.length < 400);
});

test('S9. a receiver that says "failed" after the file went out is believed and reported', async () => {
  const ctx = await senderAsked(makeFile(CHUNK_BYTES, 'tiny.bin', 9));
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'ready' });
  await waitFor(() => ctx.visitor.types().includes('complete'));
  ctx.visitor.send({ type: 'failed', reason: 'disk full' });
  await waitFor(() => finished(ctx.log.last.phase));
  assert.equal(ctx.log.last.phase, 'failed');
  assert.match(ctx.log.last.message, /disk full/);
});

test('S10. no "stored" after complete: the sender reports sent-but-not-confirmed instead of hanging', async () => {
  const ctx = await senderAsked(makeFile(CHUNK_BYTES, 'tiny.bin', 9), { timing: { storedMs: 400 } });
  ctx.sender.allow();
  await waitFor(() => ctx.visitor.types().includes('metadata'));
  ctx.visitor.send({ type: 'ready' });
  await waitFor(() => ctx.visitor.types().includes('complete'));
  await waitFor(() => finished(ctx.log.last.phase), 'the sender to stop waiting', 5000);
  assert.equal(ctx.log.last.phase, 'done');
  assert.equal(ctx.log.last.confirmed, false);
  assert.match(ctx.log.last.message, /did not confirm/);
});

test('S11. a flood of visitors cannot take over or disturb the first one', async () => {
  const ctx = await senderAsked();
  const flood = [];
  for (let i = 0; i < 10; i++) flood.push(scriptedReceiver(ctx.id));
  const visitors = await Promise.all(flood);
  await waitFor(() => visitors.every((v) => v.seen.messages.some((m) => m.type === 'busy')), 'everyone to be told busy');
  assert.equal(ctx.log.last.phase, 'asking');
  assert.equal(ctx.visitor.seen.closed, false);
});
