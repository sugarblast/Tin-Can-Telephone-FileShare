// The only file that touches PeerJS (https://peerjs.com), the free public service that introduces two browsers
// to each other. It is fetched when somebody first taps Send or Receive, never while just looking at the site.
// (If the PeerJS service ever has to be swapped for another switchboard, this is the one file to change.)
//
// PeerJS gives each browser a short random ID (ours are made here), carries a few small setup messages between
// them through its server at 0.peerjs.com, and then both sides talk directly (WebRTC). With `serialization: 'raw'`
// the data channel carries our own messages untouched (see wire.js).

import { ICE_SERVERS, RECEIVER_PREFIX, TIMING } from './config.js';
import { ShareError } from './errors.js';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'; // 32 symbols: a random byte maps onto it without bias

const messages = {
  load: 'Could not load the sending code. Check your internet connection and try again.',
  unsupported: 'This browser cannot make direct connections (WebRTC), so it cannot send or receive files.',
  broker: 'Could not reach the free PeerJS connection service. Check your internet connection and try again in a moment.',
  direct: 'Could not connect directly to the other device. Some networks (mobile data, work or school Wi-Fi) block direct connections. Try both devices on the same Wi-Fi, or another network.',
  unavailable: 'This link does not work any more. It was already used, or your friend closed their window. Ask them for a new one.',
  taken: 'Could not set up the link. Please try again.',
};

let loading = null;
async function loadPeerJs() {
  try {
    loading ??= import('peerjs');
    const module = await loading;
    return module.Peer ?? module.default;
  } catch {
    loading = null;
    throw new ShareError('load', messages.load);
  }
}

/** A random ID such as tc-k3j9x2m... for a link (prefix 'tc-') or for the receiving side ('tcr-'). */
export function newId(prefix) {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return prefix + Array.from(bytes, (byte) => ALPHABET[byte % 32]).join('');
}

export const newReceiverId = () => newId(RECEIVER_PREFIX);

/** Turns anything PeerJS reports into a ShareError with a message a person can act on. */
export function peerError(error) {
  if (error instanceof ShareError) return error;
  switch (error?.type) {
    case 'peer-unavailable':
      return new ShareError('unavailable', messages.unavailable);
    case 'browser-incompatible':
      return new ShareError('unsupported', messages.unsupported);
    case 'network':
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
    case 'ssl-unavailable':
    case 'invalid-key':
      return new ShareError('broker', messages.broker);
    case 'unavailable-id':
    case 'invalid-id':
      return new ShareError('taken', messages.taken);
    case 'negotiation-failed':
    case 'connection-closed':
    case 'webrtc':
      return new ShareError('direct', messages.direct);
    default:
      return new ShareError('unknown', 'Something went wrong while connecting. Please try again.');
  }
}

export const connectFailed = () => new ShareError('direct', messages.direct);

/** Connects to the PeerJS service under `id` and resolves with the peer once it is ready. */
export async function openPeer(id, { brokerMs = TIMING.brokerMs } = {}) {
  const Peer = await loadPeerJs();
  return new Promise((resolve, reject) => {
    let peer = null;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try {
        peer?.destroy();
      } catch {
        /* already gone */
      }
      settle(reject, new ShareError('broker', messages.broker));
    }, brokerMs);
    try {
      peer = new Peer(id, { config: { iceServers: ICE_SERVERS }, debug: 0 });
    } catch {
      return settle(reject, new ShareError('unsupported', messages.unsupported));
    }
    peer.on('open', () => settle(resolve, peer));
    peer.on('error', (error) => {
      if (settled) return; // after it is open, the caller decides what an error means
      try {
        peer.destroy();
      } catch {
        /* already gone */
      }
      settle(reject, peerError(error));
    });
  });
}

/** Closes a connection and its peer, giving a last small message (cancelled, declined, stored) time to leave first. */
export function closeAfterFlush(conn, peer) {
  const started = Date.now();
  const close = () => {
    try {
      conn?.close();
    } catch {
      /* already closed */
    }
    try {
      peer?.destroy();
    } catch {
      /* already gone */
    }
  };
  const wait = () => {
    const channel = conn?.dataChannel;
    if (!channel || channel.bufferedAmount === 0 || Date.now() - started > 3000) setTimeout(close, 150);
    else setTimeout(wait, 50);
  };
  wait();
}
