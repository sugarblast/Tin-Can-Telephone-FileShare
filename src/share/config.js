// Settings for sending a file straight from one browser to another (see README).
//
// How it works: two browsers talk to each other directly (WebRTC). The free public PeerJS service only
// introduces them ("signalling": a few small messages) and Google's public STUN server tells each side how it
// looks from the internet. The file itself never goes through a server of ours, or through any relay.

/** Chunk numbers are 4 bytes, so a transfer can have at most this many chunks. */
export const MAX_CHUNKS = 2 ** 32;

/**
 * The largest file the protocol can describe (about 281 TB). This is not a product limit, only a sanity bound:
 * where the browser can save straight to disk there is no fixed limit (decision D2).
 */
export const MAX_TRANSFER_BYTES = MAX_CHUNKS * 64 * 1024;

/** Where a browser cannot save straight to disk (phones, Firefox, Safari) the whole file is held in memory, so it is capped. */
export const MEMORY_LIMIT_BYTES = 100 * 1024 * 1024;

/** The file is read and sent in slices of this size (well under the 256 KB every browser accepts). */
export const CHUNK_BYTES = 64 * 1024;

/** Sending pauses while this much is waiting in the data channel, and carries on once it has drained to LOW_WATER. */
export const HIGH_WATER = 8 * 1024 * 1024;
export const LOW_WATER = 1024 * 1024;

/**
 * Flow control for the receiving side. The receiver reports how many bytes it has WRITTEN (not just received)
 * about every ACK_EVERY bytes. The sender stops while more than ACK_WINDOW bytes are unreported, so a slow disk
 * can never make the receiver's memory grow without limit.
 */
export const ACK_EVERY = 4 * 1024 * 1024;
export const ACK_WINDOW = 32 * 1024 * 1024;

export const PROTOCOL = 1;

/** All the waiting times, in milliseconds. Tests can shorten them through the `timing` option of the sender and receiver. */
export const TIMING = Object.freeze({
  /** No direct connection after this long: give up. */
  connectMs: 30_000,
  /** Nothing moved for this long during a transfer: give up (both sides). */
  stallMs: 25_000,
  /** A visitor who connects but never says hello frees the link after this long. */
  helloMs: 10_000,
  /** The receiving person has this long to choose Save or Don't save. */
  decideMs: 120_000,
  /** The sender waits this much longer than the receiver before giving up on the choice. */
  decideGraceMs: 30_000,
  /** After `complete`, how long the sender waits to hear `stored` before reporting "sent, not confirmed". */
  storedMs: 30_000,
  /** How long the PeerJS service gets to answer. */
  brokerMs: 15_000,
});

/**
 * Only Google's public STUN server is used. PeerJS's own default also lists a free relay (TURN) server, which
 * would pass the (encrypted) file through a third party when a direct connection is impossible. That is left
 * out on purpose so that "the file goes straight from one browser to the other" stays true. The cost: on some
 * networks (mobile data, strict Wi-Fi) two devices cannot reach each other, and the site says so. To allow
 * a relay, add a TURN entry here and update public/privacy.html to say so.
 */
export const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];

/** Share links look like  <site>#/receive/tc-xxxxxxxxxxxxxxxxxxxx  (20 random letters and digits). */
export const LINK_PREFIX = 'tc-';
export const RECEIVER_PREFIX = 'tcr-';
export const LINK_ID = /^tc-[a-z2-7]{20}$/;
export const shareLink = (id) => `${location.href.split('#')[0]}#/receive/${id}`;
