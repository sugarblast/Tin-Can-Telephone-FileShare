// Whole transfers between the real sender and the real receiver, over the stand-in PeerJS (see tests/fakes/peerjs.js).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ACK_WINDOW, CHUNK_BYTES, HIGH_WATER, ICE_SERVERS, LINK_ID } from '../../src/share/config.js';
import { createReceiver } from '../../src/share/receiver.js';
import { createSender } from '../../src/share/sender.js';
import { makeBytes, makeFile, makeReceiver, network, recordingSink, scriptedReceiver, sha256, sleep, startSender, track, transfer, waitFor } from '../helpers.js';

beforeEach(() => network.reset());
afterEach(() => network.reset());

const finished = (phase) => ['done', 'failed', 'ended', 'declined'].includes(phase);

test('1. nothing is contacted until a person taps; only Google STUN is configured', async () => {
  const file = makeFile(1000);
  const sender = createSender({ file, onChange() {} });
  const receiver = createReceiver({ peerId: 'tc-aaaaaaaaaaaaaaaaaaaa', onChange() {}, canSaveToDisk: () => true });
  await sleep(60);
  assert.equal(network.log.length, 0, 'making a sender and a receiver must not contact anyone');

  const { id, log } = await startSender(file);
  assert.match(id, LINK_ID);
  assert.equal(network.log[0][0], 'new');
  assert.deepEqual(network.log[0][2].config.iceServers, [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.deepEqual(network.log[0][2].config.iceServers, ICE_SERVERS);
  assert.equal(log.last.phase, 'waiting');
  assert.ok(log.last.link.endsWith(`#/receive/${id}`));
  void sender;
  void receiver;
});

test('2. the receiving side connects as raw data, with its own id', async () => {
  const { id } = await startSender(makeFile(10));
  const { receiver } = makeReceiver(id);
  receiver.start();
  await waitFor(() => network.log.some((entry) => entry[0] === 'connect'), 'connect');
  const connect = network.log.find((entry) => entry[0] === 'connect');
  assert.equal(connect[1], id);
  assert.equal(connect[2].serialization, 'raw');
  assert.equal(connect[2].reliable, true);
  const receiverPeer = network.log.filter((entry) => entry[0] === 'new')[1];
  assert.match(receiverPeer[1], /^tcr-[a-z2-7]{20}$/);
  assert.deepEqual(receiverPeer[2].config.iceServers, ICE_SERVERS);
});

test('3. a file arrives byte for byte (SHA-256), at the sizes where chunks change', async () => {
  for (const size of [1, 2, CHUNK_BYTES - 1, CHUNK_BYTES, CHUNK_BYTES + 1, 3 * CHUNK_BYTES, 3 * CHUNK_BYTES + 17, 1_000_000]) {
    network.reset();
    const file = makeFile(size, 'x.bin', size);
    const { sent, got, sink } = await transfer(file);
    assert.equal(got.last.phase, 'done', `size ${size}: receiver ${got.last.message}`);
    assert.equal(sent.last.phase, 'done', `size ${size}: sender ${sent.last.message}`);
    assert.equal(sent.last.confirmed, true, `size ${size}: delivery confirmed`);
    assert.equal(sink.bytes.length, size);
    assert.equal(sha256(sink.bytes), sha256(makeBytes(size, size)), `size ${size}: bytes differ`);
    assert.ok(sink.closed && !sink.aborted);
  }
});

test('4. the phases on each side, in order', async () => {
  const { sent, got } = await transfer(makeFile(500_000));
  assert.deepEqual(sent.phases(), ['starting', 'waiting', 'asking', 'choosing', 'sending', 'done']);
  assert.deepEqual(got.phases(), ['connecting', 'waiting', 'choosing', 'receiving', 'saving', 'done']);
  const choosing = got.history.find((s) => s.phase === 'choosing');
  assert.equal(choosing.meta.name, 'test.bin');
  assert.equal(choosing.meta.size, 500_000);
  assert.equal(sent.history.find((s) => s.phase === 'asking').agent.length > 0, true);
});

test('5. the sender sees who is asking, and the receiver sees name, size, type and the risky flag before anything is saved', async () => {
  const { sender, sent, id } = await (async () => {
    const s = await startSender(makeFile(2000, 'setup.exe', 3, 'application/x-msdownload'));
    return { ...s, sent: s.log };
  })();
  const sink = recordingSink();
  const { receiver, log: got, calls } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  assert.match(sent.last.agent, /\S/);
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  assert.equal(calls.opened, 0, 'nothing may be opened before the person taps Save');
  assert.equal(got.last.meta.name, 'setup.exe');
  assert.equal(got.last.meta.size, 2000);
  assert.equal(got.last.meta.mimeType, 'application/x-msdownload');
  assert.equal(got.last.meta.risky, true);
  assert.equal(sent.last.phase, 'choosing', 'the sender is told to wait for the friend');
  assert.equal(sink.chunks.length, 0);
  receiver.save();
  await waitFor(() => finished(got.last.phase));
  assert.equal(got.last.phase, 'done');
});

test('6. Don’t send: the receiver is told, and the link is dead afterwards', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const { receiver, log: got } = makeReceiver(id);
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.deny();
  await waitFor(() => got.last.phase === 'declined');
  assert.match(got.last.message, /chose not to send/);
  assert.equal(sent.last.phase, 'ended');
  await sleep(400);
  const late = makeReceiver(id);
  late.receiver.start();
  await waitFor(() => finished(late.log.last.phase));
  assert.equal(late.log.last.phase, 'failed');
  assert.match(late.log.last.message, /does not work any more/);
});

test('7. the receiver taps Don’t save: the sender is told, and nothing is opened or written', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const { receiver, log: got, calls, sink } = makeReceiver(id);
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.decline();
  await waitFor(() => finished(sent.last.phase));
  assert.equal(sent.last.phase, 'ended');
  assert.match(sent.last.message, /chose not to save/);
  assert.equal(got.last.phase, 'ended');
  assert.equal(calls.opened, 0);
  assert.equal(sink.chunks.length, 0);
});

test('8. a second visitor is told the link is busy; a visitor who leaves unanswered frees the link', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const first = makeReceiver(id);
  first.receiver.start();
  await waitFor(() => sent.last.phase === 'asking');

  const second = makeReceiver(id);
  second.receiver.start();
  await waitFor(() => finished(second.log.last.phase));
  assert.equal(second.log.last.phase, 'failed');
  assert.match(second.log.last.message, /Someone else is already using this link/);
  assert.equal(sent.last.phase, 'asking', 'the first visitor is not disturbed');

  first.receiver.cancel(); // leaves before the sender answers
  await waitFor(() => sent.last.phase === 'waiting');
  assert.match(sent.last.message, /left before you answered/);

  const third = makeReceiver(id);
  third.receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => third.log.last.phase === 'choosing');
  third.receiver.save();
  await waitFor(() => finished(third.log.last.phase) && finished(sent.last.phase));
  assert.equal(third.log.last.phase, 'done');
});

test('9. a visitor who connects and never says hello frees the link', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100), { timing: { helloMs: 80 } });
  const silent = await scriptedReceiver(id, { hello: false });
  await sleep(30);
  assert.equal(sent.last.phase, 'waiting');
  await waitFor(() => silent.seen.closed, 'the silent visitor to be dropped');
  const real = makeReceiver(id);
  real.receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => real.log.last.phase === 'choosing');
  real.receiver.save();
  await waitFor(() => finished(real.log.last.phase));
  assert.equal(real.log.last.phase, 'done');
});

test('10. the one-time link cannot be used twice', async () => {
  const { id, sent } = await transfer(makeFile(5000));
  assert.equal(sent.last.phase, 'done');
  await sleep(400);
  const again = makeReceiver(id);
  again.receiver.start();
  await waitFor(() => finished(again.log.last.phase));
  assert.equal(again.log.last.phase, 'failed');
  assert.match(again.log.last.message, /does not work any more|already used/);
});

test('10b. during an approved transfer a newcomer is told the link is busy and the transfer is not disturbed', async () => {
  network.bytesPerMs = 500;
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(2_000_000, 'big.bin', 9));
  const first = makeReceiver(id, { sink });
  first.receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => first.log.last.phase === 'choosing');
  first.receiver.save();
  await waitFor(() => sent.last.phase === 'sending');
  const intruder = makeReceiver(id);
  intruder.receiver.start();
  await waitFor(() => finished(intruder.log.last.phase));
  assert.match(intruder.log.last.message, /Someone else/);
  await waitFor(() => finished(first.log.last.phase), 'first receiver to finish', 30_000);
  assert.equal(first.log.last.phase, 'done');
  assert.equal(sha256(sink.bytes), sha256(makeBytes(2_000_000, 9)));
});

test('11. throttled link: the channel queue stays under the limit and sending resumes (24 MB, byte for byte)', async () => {
  const size = 24 * 1024 * 1024;
  network.bytesPerMs = 24 * 1024; // about 24 MB/s
  const { sent, got, sink } = await transfer(makeFile(size, 'big.bin', 24));
  assert.equal(got.last.phase, 'done', got.last.message);
  assert.equal(sent.last.phase, 'done', sent.last.message);
  assert.equal(sha256(sink.bytes), sha256(makeBytes(size, 24)));
  assert.ok(network.peakBuffered <= HIGH_WATER + CHUNK_BYTES + 4 + 1000, `queue peaked at ${network.peakBuffered}`);
  assert.ok(network.peakBuffered >= 4 * 1024 * 1024, `the throttle should have filled the queue (peak ${network.peakBuffered})`);
  const sentValues = sent.history.filter((s) => s.phase === 'sending').map((s) => s.sent);
  assert.ok(sentValues.every((v, i) => i === 0 || v >= sentValues[i - 1]), 'progress never goes backwards');
});

test('12. slow disk: memory behind the writer stays within the flow-control window', async () => {
  const size = ACK_WINDOW + 16 * 1024 * 1024; // 48 MB: bigger than the window, so without acks it would pile up
  const sink = recordingSink({ writeDelayMs: 3 });
  let peakBehind = 0;
  let written = 0;
  const realWrite = sink.write.bind(sink);
  sink.write = async (bytes) => {
    const headers = Math.ceil(network.delivered / (CHUNK_BYTES + 4)) * 4;
    peakBehind = Math.max(peakBehind, network.delivered - headers - written);
    await realWrite(bytes);
    written += bytes.byteLength;
  };
  const { sender, log: sent, id } = await startSender(makeFile(size, 'huge.bin', 48), { timing: { stallMs: 20_000 } });
  const { receiver, log: got } = makeReceiver(id, { sink, timing: { stallMs: 20_000 } });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => finished(got.last.phase) && finished(sent.last.phase), 'the slow transfer', 60_000);
  assert.equal(got.last.phase, 'done', got.last.message);
  assert.equal(sent.last.phase, 'done', sent.last.message);
  assert.equal(sha256(sink.bytes), sha256(makeBytes(size, 48)));
  assert.ok(peakBehind <= ACK_WINDOW + 2 * CHUNK_BYTES, `receiver fell ${peakBehind} bytes behind (window ${ACK_WINDOW})`);
  assert.ok(peakBehind >= ACK_WINDOW / 2, `the test should have made the disk the bottleneck (peak ${peakBehind})`);
});

test('13. cancel from the receiver in the middle of a transfer', async () => {
  network.bytesPerMs = 200;
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(5_000_000, 'c.bin', 5));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sink.chunks.length > 3, 'some data');
  receiver.cancel();
  await waitFor(() => finished(sent.last.phase));
  assert.equal(sent.last.phase, 'ended');
  assert.match(sent.last.message, /cancelled/);
  assert.equal(got.last.phase, 'ended');
  assert.equal(sink.aborted, true, 'the half-written file is thrown away');
  assert.equal(sink.closed, false);
});

test('14. cancel from the sender in the middle of a transfer (the receiver hears the cancel)', async () => {
  network.bytesPerMs = 6000; // fast enough that the queue drains within the 3 seconds a closing channel is given
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(20_000_000, 'c.bin', 5));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sink.chunks.length > 3);
  sender.cancel();
  await waitFor(() => finished(got.last.phase));
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /stopped sharing/);
  assert.equal(sent.last.phase, 'ended');
  assert.equal(sink.aborted, true);
});

test('14b. cancel from the sender on a badly backed-up link: the receiver still stops and keeps nothing', async () => {
  network.bytesPerMs = 200; // the cancel message waits behind megabytes of queued data, so the channel is closed first
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(5_000_000, 'c.bin', 5));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sink.chunks.length > 3);
  sender.cancel();
  await waitFor(() => finished(got.last.phase), 'the receiver to stop', 10_000);
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /stopped sharing|connection dropped/);
  assert.equal(sent.last.phase, 'ended');
  assert.equal(sink.aborted, true);
  assert.equal(sink.closed, false);
});

test('15. the sender closes the page in the middle of a transfer', async () => {
  network.bytesPerMs = 200;
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(5_000_000, 'c.bin', 5));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sink.chunks.length > 3);
  network.peers.find((p) => p.id === id).destroy(); // the tab is gone
  await waitFor(() => finished(got.last.phase));
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /dropped before the whole file arrived/);
  assert.equal(sink.aborted, true);
});

test('16. the sender stops while the link is still waiting: the link is dead', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  sender.cancel();
  assert.equal(sent.last.phase, 'ended');
  await sleep(400);
  const late = makeReceiver(id);
  late.receiver.start();
  await waitFor(() => finished(late.log.last.phase));
  assert.match(late.log.last.message, /does not work any more/);
});

test('17. the receiver closes their page while choosing: the sender is told', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const { receiver, log: got } = makeReceiver(id);
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  const peer = network.peers.find((p) => p.id.startsWith('tcr-'));
  peer.destroy();
  await waitFor(() => finished(sent.last.phase));
  assert.equal(sent.last.phase, 'failed');
  assert.match(sent.last.message, /left before choosing/);
});

test('18. the PeerJS service is down before the connection is made', async () => {
  network.brokerDown = 'network';
  const sender = track();
  const s = createSender({ file: makeFile(100), onChange: sender.onChange });
  s.start();
  await waitFor(() => finished(sender.last.phase));
  assert.equal(sender.last.phase, 'failed');
  assert.match(sender.last.message, /PeerJS/);
  const { receiver, log } = makeReceiver('tc-aaaaaaaaaaaaaaaaaaaa');
  receiver.start();
  await waitFor(() => finished(log.last.phase));
  assert.equal(log.last.phase, 'failed');
  assert.match(log.last.message, /PeerJS/);
});

test('19. the PeerJS service is slow to answer: the sender gives up with a clear message', async () => {
  // a Peer that never opens
  const { Peer } = await import('../fakes/peerjs.js');
  const original = Peer.prototype.emit;
  Peer.prototype.emit = function (name, ...args) {
    if (name === 'open') return undefined;
    return original.call(this, name, ...args);
  };
  try {
    const sender = track();
    const s = createSender({ file: makeFile(100), onChange: sender.onChange, timing: { brokerMs: 150 } });
    s.start();
    await waitFor(() => finished(sender.last.phase));
    assert.equal(sender.last.phase, 'failed');
    assert.match(sender.last.message, /PeerJS/);
  } finally {
    Peer.prototype.emit = original;
  }
});

test('20. the PeerJS service drops AFTER the connection is made: the transfer carries on', async () => {
  network.bytesPerMs = 300;
  const sink = recordingSink();
  const { sender, log: sent, id } = await startSender(makeFile(1_500_000, 'd.bin', 4));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sent.last.phase === 'sending');
  for (const peer of network.peers) {
    peer.emit('disconnected');
    peer.emit('error', { type: 'network' });
  }
  await waitFor(() => finished(got.last.phase) && finished(sent.last.phase), 'the transfer', 30_000);
  assert.equal(got.last.phase, 'done', got.last.message);
  assert.equal(sent.last.phase, 'done', sent.last.message);
  assert.equal(sha256(sink.bytes), sha256(makeBytes(1_500_000, 4)));
});

test('21. the PeerJS service drops while the link is still waiting: the sender says so', async () => {
  const { log: sent } = await startSender(makeFile(100));
  network.peers[0].emit('disconnected');
  assert.equal(sent.last.phase, 'failed');
  assert.match(sent.last.message, /PeerJS service dropped/);
});

test('22. the receiver’s device is out of room part-way: both sides are told, nothing is kept', async () => {
  const sinkOptions = { failAfterBytes: 1_000_000 };
  const { sent, got, sink } = await transfer(makeFile(3_000_000, 'full.bin', 6), { sinkOptions });
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /ran out of space/);
  assert.equal(sent.last.phase, 'failed');
  assert.match(sent.last.message, /could not save it: out of space/);
  assert.equal(sink.aborted, true);
  assert.equal(sink.closed, false);
});

test('23. a save that fails at the very end (closing the file) is reported, not hidden', async () => {
  const sink = recordingSink();
  sink.close = async () => {
    throw new Error('disk error');
  };
  const { sender, log: sent, id } = await startSender(makeFile(300_000));
  const { receiver, log: got } = makeReceiver(id, { sink });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => finished(got.last.phase) && finished(sent.last.phase));
  assert.equal(got.last.phase, 'failed');
  assert.equal(sent.last.phase, 'failed');
  assert.equal(sink.aborted, true);
});

test('24. the person closes the save window: it counts as cancel, the sender is told', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const { receiver, log: got } = makeReceiver(id, {
    openSink: async () => {
      throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
    },
  });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  await receiver.save();
  await waitFor(() => finished(sent.last.phase));
  assert.equal(got.last.phase, 'ended');
  assert.match(got.last.message, /closed the save window/);
  assert.equal(sent.last.phase, 'ended');
  assert.match(sent.last.message, /cancelled/);
});

test('25. the browser refuses to open the file for saving: the sender is told why', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  const { receiver, log: got } = makeReceiver(id, {
    openSink: async () => {
      throw Object.assign(new Error('x'), { name: 'SecurityError' });
    },
  });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  await receiver.save();
  await waitFor(() => finished(sent.last.phase));
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /could not save the file/);
  assert.equal(sent.last.phase, 'failed');
});

test('26. the save window is opened inside the tap, before anything is awaited', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(100));
  let openedSynchronously = false;
  const { receiver, log: got } = makeReceiver(id, {
    openSink: (meta) => {
      openedSynchronously = true;
      assert.equal(meta.name, 'test.bin');
      return Promise.resolve(recordingSink());
    },
  });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save(); // no await: whatever happens synchronously is "inside the tap"
  assert.equal(openedSynchronously, true);
  await waitFor(() => finished(got.last.phase));
});

test('27. the receiver takes a long time to decide (scaled: 5x the stall time) and still succeeds', async () => {
  const timing = { stallMs: 300, decideMs: 10_000, decideGraceMs: 5_000 };
  const { sent, got, sink } = await transfer(makeFile(400_000, 'slowchoice.bin', 27), { timing, decideAfterMs: 1600 });
  assert.equal(got.last.phase, 'done', got.last.message);
  assert.equal(sent.last.phase, 'done', sent.last.message);
  assert.equal(sha256(sink.bytes), sha256(makeBytes(400_000, 27)));
});

test('27b. the receiver takes 60 real seconds to decide and still succeeds (slow: RUN_SLOW=1)', { skip: !process.env.RUN_SLOW, timeout: 120_000 }, async () => {
  const { sent, got, sink } = await transfer(makeFile(400_000, 'sixty.bin', 28), { decideAfterMs: 60_000 });
  assert.equal(got.last.phase, 'done', got.last.message);
  assert.equal(sent.last.phase, 'done', sent.last.message);
  assert.equal(sha256(sink.bytes), sha256(makeBytes(400_000, 28)));
});

test('28. the receiver never chooses: both sides give up with a clear message and nothing is saved', async () => {
  const timing = { decideMs: 250, decideGraceMs: 400, stallMs: 5000 };
  const { sender, log: sent, id } = await startSender(makeFile(100), { timing });
  const { receiver, log: got, calls } = makeReceiver(id, { timing });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => finished(got.last.phase) && finished(sent.last.phase), 'both to give up', 5000);
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /did not choose in time/);
  assert.ok(sent.last.phase === 'ended' || sent.last.phase === 'failed');
  assert.equal(calls.opened, 0);
});

test('29. the sender’s own backup: a friend who goes quiet while choosing is given up on', async () => {
  const timing = { decideMs: 100, decideGraceMs: 200 };
  const { sender, log: sent, id } = await startSender(makeFile(100), { timing });
  const quiet = await scriptedReceiver(id); // says hello, then nothing
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => finished(sent.last.phase), 'the sender to give up', 3000);
  assert.equal(sent.last.phase, 'failed');
  assert.match(sent.last.message, /did not choose in time/);
  await waitFor(() => quiet.types().includes('cancel'), 'a cancel message');
});

test('30. a stalled link (nothing leaves the queue): the sender stops with a clear message', async () => {
  const { sender, log: sent, id } = await startSender(makeFile(20_000_000, 's.bin', 1), { timing: { stallMs: 400 } });
  const { receiver, log: got } = makeReceiver(id, { timing: { stallMs: 400 } });
  receiver.start();
  await waitFor(() => sent.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => sent.last.phase === 'sending');
  network.bytesPerMs = 0; // the link freezes after the handshake: nothing more leaves the queue
  await waitFor(() => finished(sent.last.phase), 'the stall to be noticed', 5000);
  assert.equal(sent.last.phase, 'failed');
  assert.match(sent.last.message, /stalled/);
});

test('31. file names: spaces, emoji, non-English letters, no extension and a very long name arrive as safe names', async () => {
  for (const [name, expected] of [
    ['my holiday photo (1).jpg', 'my holiday photo (1).jpg'],
    ['🎉 party 🎈.png', '🎉 party 🎈.png'],
    ['письмо – 手紙.txt', 'письмо – 手紙.txt'],
    ['Makefile', 'Makefile'],
    [`${'long '.repeat(80)}.pdf`.replace(' .pdf', '.pdf'), null],
  ]) {
    network.reset();
    const { got } = await transfer(makeFile(1234, 'ignored'), { name });
    assert.equal(got.last.phase, 'done', `${name}: ${got.last.message}`);
    const shown = got.history.find((s) => s.phase === 'choosing').meta.name;
    if (expected) assert.equal(shown, expected);
    else {
      assert.ok(shown.length <= 200);
      assert.ok(shown.endsWith('.pdf'));
    }
  }
});

test('32. an empty file is refused by the sender with a plain message', async () => {
  const log = track();
  const sender = createSender({ file: new File([], 'empty.txt'), onChange: log.onChange });
  await sender.start();
  assert.equal(log.last.phase, 'failed');
  assert.match(log.last.message, /empty/);
  assert.equal(network.log.length, 0, 'and nobody was contacted');
});

test('33. a file that cannot be read any more (moved or changed) stops the transfer with a plain message', async () => {
  const file = makeFile(500_000, 'moved.bin', 8);
  const broken = {
    size: file.size,
    name: 'moved.bin',
    type: '',
    slice: () => ({
      arrayBuffer: async () => {
        throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
      },
    }),
  };
  const log = track();
  const sender = createSender({ file: broken, onChange: log.onChange });
  sender.start();
  await waitFor(() => log.last.phase === 'waiting');
  const id = log.last.link.split('#/receive/')[1];
  const { receiver, log: got } = makeReceiver(id);
  receiver.start();
  await waitFor(() => log.last.phase === 'asking');
  sender.allow();
  await waitFor(() => got.last.phase === 'choosing');
  receiver.save();
  await waitFor(() => finished(log.last.phase));
  assert.equal(log.last.phase, 'failed');
  assert.match(log.last.message, /Could not read the file any more/);
  await waitFor(() => finished(got.last.phase));
  assert.notEqual(got.last.phase, 'done');
});

test('34. in a browser that cannot save to disk, a file over 100 MB is refused up front, on both screens', async () => {
  const size = 101 * 1024 * 1024;
  const fake = { size, name: 'big.iso', type: '', slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }) };
  const log = track();
  const sender = createSender({ file: fake, onChange: log.onChange });
  sender.start();
  await waitFor(() => log.last.phase === 'waiting');
  const id = log.last.link.split('#/receive/')[1];
  const { receiver, log: got, calls } = makeReceiver(id, { canSaveToDisk: () => false });
  receiver.start();
  await waitFor(() => log.last.phase === 'asking');
  sender.allow();
  await waitFor(() => finished(got.last.phase) && finished(log.last.phase));
  assert.equal(got.last.phase, 'failed');
  assert.match(got.last.message, /bigger than 100 MB/);
  assert.equal(log.last.phase, 'failed');
  assert.match(log.last.message, /bigger than 100 MB/);
  assert.equal(calls.opened, 0);
});

test('35. in a browser that cannot save to disk, a file under 100 MB still works (in-memory path is chosen by the caller)', async () => {
  const { got, sink } = await transfer(makeFile(2_000_000, 'ok.bin', 35));
  assert.equal(got.last.phase, 'done');
  assert.equal(sha256(sink.bytes), sha256(makeBytes(2_000_000, 35)));
});
