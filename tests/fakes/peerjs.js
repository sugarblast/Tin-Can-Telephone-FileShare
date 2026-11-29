// An in-memory stand-in for PeerJS, for tests in plain Node. It has the same calls the app uses
// (new Peer(id, options), peer.on / connect / destroy, conn.send / close / dataChannel) and a data channel with a
// real queue: `bufferedAmount` grows on send, drains at a chosen speed, and fires `bufferedamountlow`.
//
// What it does NOT prove: the real PeerJS service, real WebRTC, or any browser. See STATUS.md.

export const network = {
  /** Bytes the fake channel delivers per millisecond (an unthrottled link by default). */
  bytesPerMs: 4 * 1024 * 1024,
  /** When set, the next Peers cannot reach the PeerJS service (they report this error type). */
  brokerDown: null,
  /** Every test starts with a clean registry and the default speed. */
  reset() {
    for (const peer of network.peers) peer.destroy();
    registry.clear();
    network.bytesPerMs = 4 * 1024 * 1024;
    network.log.length = 0;
    network.peers.length = 0;
    network.peakBuffered = 0;
    network.delivered = 0;
    network.brokerDown = null;
  },
  log: [], // what each Peer did, in order: ['new', id] ...
  peers: [], // every Peer made
  peakBuffered: 0, // the highest bufferedAmount any channel reached
  delivered: 0, // file bytes (binary messages) delivered so far, on any channel
};

const registry = new Map(); // id -> Peer

class Emitter {
  #handlers = new Map();
  on(name, handler) {
    if (!this.#handlers.has(name)) this.#handlers.set(name, []);
    this.#handlers.get(name).push(handler);
    return this;
  }
  emit(name, ...args) {
    for (const handler of [...(this.#handlers.get(name) ?? [])]) handler(...args);
  }
}

const sizeOf = (data) => (typeof data === 'string' ? data.length : data.byteLength);

class FakeChannel {
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  #queue = [];
  #timer = null;
  #listeners = new Map();
  constructor(deliver) {
    this.deliver = deliver;
  }
  addEventListener(name, handler) {
    if (!this.#listeners.has(name)) this.#listeners.set(name, new Set());
    this.#listeners.get(name).add(handler);
  }
  removeEventListener(name, handler) {
    this.#listeners.get(name)?.delete(handler);
  }
  send(data) {
    const size = sizeOf(data);
    this.bufferedAmount += size;
    network.peakBuffered = Math.max(network.peakBuffered, this.bufferedAmount);
    // The wire carries a copy, as a real channel would.
    this.#queue.push({ data: typeof data === 'string' ? data : data.slice(0), size });
    if (!this.#timer) {
      this.#credit = 0;
      this.#last = performance.now();
      this.#timer = setInterval(() => this.#drain(), 2);
    }
  }
  #credit = 0;
  #last = 0;
  #drain() {
    // A token bucket: the link earns `bytesPerMs` of credit per millisecond, and a message leaves once there is enough.
    const at = performance.now();
    const cap = Math.max(network.bytesPerMs * 20, this.#queue[0]?.size ?? 0);
    this.#credit = Math.min(this.#credit + (at - this.#last) * network.bytesPerMs, cap);
    this.#last = at;
    while (this.#queue.length && this.#credit >= this.#queue[0].size) {
      const item = this.#queue.shift();
      this.#credit -= item.size;
      const before = this.bufferedAmount;
      this.bufferedAmount -= item.size;
      if (typeof item.data !== 'string') network.delivered += item.size;
      this.deliver(item.data);
      if (before > this.bufferedAmountLowThreshold && this.bufferedAmount <= this.bufferedAmountLowThreshold) {
        for (const handler of this.#listeners.get('bufferedamountlow') ?? []) handler();
      }
    }
    if (!this.#queue.length) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
  stop() {
    clearInterval(this.#timer);
    this.#timer = null;
    this.#queue.length = 0;
    this.bufferedAmount = 0;
  }
}

class Connection extends Emitter {
  open = false;
  dataChannel = null;
  other = null;
  constructor(peer) {
    super();
    this.peer = peer;
  }
  send(data) {
    if (!this.open) throw new Error('Connection is not open');
    this.dataChannel.send(data);
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dataChannel.stop();
    const other = this.other;
    setTimeout(() => {
      this.emit('close');
      if (other?.open) {
        other.open = false;
        other.dataChannel.stop();
        other.emit('close');
      }
    }, 1);
  }
}

function link(connectorPeer, targetPeer) {
  const a = new Connection(connectorPeer); // the connecting side
  const b = new Connection(targetPeer);
  connectorPeer.connections.push(a);
  targetPeer.connections.push(b);
  a.other = b;
  b.other = a;
  a.dataChannel = new FakeChannel((data) => a.open && b.open && b.emit('data', data));
  b.dataChannel = new FakeChannel((data) => a.open && b.open && a.emit('data', data));
  return [a, b];
}

export class Peer extends Emitter {
  destroyed = false;
  connections = [];
  constructor(id, options) {
    super();
    this.id = id;
    this.options = options;
    network.log.push(['new', id, options]);
    network.peers.push(this);
    setTimeout(() => {
      if (network.brokerDown) this.emit('error', { type: network.brokerDown });
      else if (registry.has(id)) this.emit('error', { type: 'unavailable-id' });
      else {
        registry.set(id, this);
        this.emit('open', id);
      }
    }, 1);
  }
  connect(id, options) {
    const target = registry.get(id);
    const [mine, theirs] = link(this, target ?? this);
    network.log.push(['connect', id, options]);
    setTimeout(() => {
      if (!target || target.destroyed) {
        this.emit('error', { type: 'peer-unavailable' });
        return;
      }
      mine.open = theirs.open = true;
      target.emit('connection', theirs);
      theirs.emit('open');
      mine.emit('open');
    }, 3);
    return mine;
  }
  destroy() {
    this.destroyed = true;
    if (registry.get(this.id) === this) registry.delete(this.id);
    for (const conn of this.connections) conn.close(); // like the real thing: a destroyed peer closes its connections
  }
}

export default Peer;
