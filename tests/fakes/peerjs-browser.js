// A stand-in for PeerJS for the real-browser tests (tests/e2e). It has the calls the app uses, and underneath is a
// REAL WebRTC data channel between two browser pages. Only the "switchboard" is faked: the setup messages are
// passed between the two pages by the test harness (window.__tcRegister / __tcUnregister / __tcSend, see run.mjs)
// instead of by the PeerJS service.
//
// Not covered: the real PeerJS service over the internet, STUN, and any network that is not this one machine.
// The ICE servers the app asks for are only RECORDED (window.__tcIce); the stand-in itself uses none, so no internet is needed.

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

const peers = new Map(); // id -> Peer, for this page
window.__tcDeliver = (message) => peers.get(message.to)?.onSignal(message);

class Connection extends Emitter {
  open = false;
  dataChannel = null;
  #closed = false;
  #remoteSet = false;
  #pending = [];

  constructor(peer, remoteId, options, initiator, connectionId) {
    super();
    this.peer = peer;
    this.peerId = remoteId;
    this.connectionId = connectionId ?? crypto.randomUUID();
    this.pc = new RTCPeerConnection({ iceServers: [] });
    peer.connections.set(this.connectionId, this);
    this.pc.onicecandidate = (event) => event.candidate && this.signal({ type: 'candidate', candidate: event.candidate.toJSON() });
    this.pc.onconnectionstatechange = () => {
      if (this.pc.connectionState === 'failed' || this.pc.connectionState === 'closed') this.#end();
    };
    if (initiator) {
      this.#attach(this.pc.createDataChannel(options?.label ?? 'tin-can', { ordered: true }));
      this.pc
        .createOffer()
        .then((offer) => this.pc.setLocalDescription(offer))
        .then(() => this.signal({ type: 'offer', sdp: this.pc.localDescription.sdp }))
        .catch(() => this.emit('error', { type: 'webrtc' }));
    } else {
      this.pc.ondatachannel = (event) => this.#attach(event.channel);
    }
  }

  signal(message) {
    window.__tcSend({ ...message, from: this.peer.id, to: this.peerId, connectionId: this.connectionId });
  }

  #attach(channel) {
    channel.binaryType = 'arraybuffer';
    this.dataChannel = channel;
    channel.onopen = () => {
      this.open = true;
      this.emit('open');
    };
    channel.onmessage = (event) => this.emit('data', event.data);
    channel.onclose = () => this.#end();
    channel.onerror = () => {};
  }

  async #flush() {
    this.#remoteSet = true;
    for (const candidate of this.#pending.splice(0)) await this.pc.addIceCandidate(candidate).catch(() => {});
  }

  async accept(offer) {
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.signal({ type: 'answer', sdp: answer.sdp });
    await this.#flush();
  }

  async onSignal(message) {
    if (message.type === 'answer') {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: message.sdp });
      await this.#flush();
    } else if (message.type === 'candidate') {
      if (this.#remoteSet) await this.pc.addIceCandidate(message.candidate).catch(() => {});
      else this.#pending.push(message.candidate);
    }
  }

  send(data) {
    if (!this.open) throw new Error('Connection is not open');
    this.dataChannel.send(data);
  }

  close() {
    try {
      this.dataChannel?.close();
    } catch {
      /* already closed */
    }
    this.#end();
  }

  #end() {
    if (this.#closed) return;
    this.#closed = true;
    const wasOpen = this.open;
    this.open = false;
    try {
      this.pc.close();
    } catch {
      /* already closed */
    }
    this.peer.connections.delete(this.connectionId);
    void wasOpen;
    this.emit('close');
  }
}

export class Peer extends Emitter {
  destroyed = false;
  connections = new Map();

  constructor(id, options) {
    super();
    this.id = id;
    (window.__tcIce ??= []).push(options?.config?.iceServers ?? null);
    window
      .__tcRegister(id)
      .then((ok) => {
        if (this.destroyed) return;
        if (!ok) {
          this.emit('error', { type: 'unavailable-id' });
          return;
        }
        peers.set(id, this);
        this.emit('open', id);
      })
      .catch(() => this.emit('error', { type: 'network' }));
  }

  connect(remoteId, options) {
    return new Connection(this, remoteId, options, true);
  }

  onSignal(message) {
    if (message.type === 'offer') {
      const connection = new Connection(this, message.from, {}, false, message.connectionId);
      this.emit('connection', connection);
      connection.accept(message);
    } else if (message.type === 'unavailable') {
      // The error comes first, then the half-made connection goes away (the order the real PeerJS reports them in).
      const half = this.connections.get(message.connectionId);
      this.emit('error', { type: 'peer-unavailable' });
      half?.close();
    } else {
      this.connections.get(message.connectionId)?.onSignal(message);
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    window.__tcUnregister(this.id);
    peers.delete(this.id);
    for (const connection of [...this.connections.values()]) connection.close();
  }
}

export default Peer;
