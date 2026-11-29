// What the two browsers say to each other over the data channel.
//
//   text messages (JSON, always {type, ...}):
//     receiver -> sender   hello {v, agent} | ready | reject {reason} | ack {received} | stored | failed {reason} | cancel
//     sender -> receiver   metadata {v, name, size, mimeType, totalChunks} | complete | denied | busy | cancel
//   binary messages: a 4-byte big-endian chunk number, then up to 64 KB of the file
//
// Order of a transfer: hello, metadata, ready, the file's chunks (0, 1, 2, ...), then complete, then stored.
// While chunks flow, the receiver sends an `ack` about every 4 MB with the number of bytes it has written.

import { CHUNK_BYTES, MAX_TRANSFER_BYTES, MEMORY_LIMIT_BYTES, PROTOCOL } from './config.js';

export const chunkCount = (size) => Math.ceil(size / CHUNK_BYTES);

export function sendJson(conn, message) {
  conn.send(JSON.stringify(message));
}

/** A chunk ready to send: its number, then its bytes. */
export function frame(index, bytes) {
  const out = new Uint8Array(4 + bytes.byteLength);
  new DataView(out.buffer).setUint32(0, index);
  out.set(new Uint8Array(bytes), 4);
  return out.buffer;
}

/** Reads one incoming message: { json } or { chunk: { index, bytes } }, or null when it is neither. */
export function parse(data) {
  if (typeof data === 'string') {
    if (data.length > 100_000) return null; // control messages are tiny
    try {
      const json = JSON.parse(data);
      return json && typeof json === 'object' && typeof json.type === 'string' ? { json } : null;
    } catch {
      return null;
    }
  }
  const buffer = data instanceof ArrayBuffer ? data : ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : null;
  if (!buffer || buffer.byteLength < 4 || buffer.byteLength > CHUNK_BYTES + 4) return null;
  return { chunk: { index: new DataView(buffer).getUint32(0), bytes: new Uint8Array(buffer, 4) } };
}

/**
 * A name that is safe to show and to store: no folders, no control or direction-flipping characters, no characters
 * Windows refuses in a file name, no trailing dots or spaces, not endless. A name made only of dots comes back empty.
 */
export function safeName(raw) {
  let name = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  if (name.length > 200) {
    const dot = name.lastIndexOf('.');
    const extension = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : '';
    name = name.slice(0, 200 - extension.length) + extension;
  }
  name = name.replace(/[. ]+$/, '');
  return /^\.*$/.test(name) ? '' : name;
}

const whole = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

/** File endings of programs and scripts: the receiver gets a plain warning before saving one (decision D9). */
const RISKY_ENDINGS = new Set([
  'exe', 'msi', 'bat', 'cmd', 'com', 'scr', 'pif', 'lnk', 'reg', 'hta', 'cpl', 'msc', 'dll',
  'vbs', 'vbe', 'js', 'jse', 'mjs', 'wsf', 'wsh', 'ps1', 'psm1', 'jar', 'apk', 'app', 'dmg', 'pkg',
  'sh', 'bash', 'command', 'appimage', 'deb', 'rpm', 'docm', 'xlsm', 'pptm',
]);

/** True for names ending like a program or script. Looks at the last ending only, ignoring trailing dots and spaces ("a.pdf.exe", "a.exe."). */
export function isRiskyName(name) {
  const clean = String(name ?? '').replace(/[. ]+$/, '').toLowerCase();
  const dot = clean.lastIndexOf('.');
  return dot >= 0 && RISKY_ENDINGS.has(clean.slice(dot + 1));
}

export const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
};

export const formatSpeed = (bytesPerSecond) => `${formatBytes(bytesPerSecond)}/s`;

/**
 * Checks the sender's description of the file. Returns it cleaned, or { error } in plain words.
 * `canSaveToDisk` says whether this browser can write straight to disk; if not, the file is held in memory and capped.
 */
export function readMetadata(message, { canSaveToDisk = false } = {}) {
  if (message.v !== PROTOCOL) return { error: 'Your friend is using a different version of Tin-Can Telephone. Ask them to reload the page and make a new link.' };
  const name = safeName(message.name);
  if (!name) return { error: 'The file came without a usable name.' };
  if (message.size === 0) return { error: 'The file is empty, so there is nothing to send.' };
  if (!whole(message.size, 1, MAX_TRANSFER_BYTES)) return { error: 'The file has no size.' };
  if (!canSaveToDisk && message.size > MEMORY_LIMIT_BYTES) {
    return { error: `This file is bigger than ${MEMORY_LIMIT_BYTES / 1024 / 1024} MB, which is the most this browser can receive. Chrome, Edge or Opera on a computer can receive bigger files.` };
  }
  if (message.totalChunks !== chunkCount(message.size)) return { error: 'The file’s details do not add up.' };
  // The type is only a hint from the sender, never proof of what is inside.
  const mimeType = typeof message.mimeType === 'string' && /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(message.mimeType) ? message.mimeType : '';
  return { name, size: message.size, mimeType, totalChunks: message.totalChunks, risky: isRiskyName(name) };
}

/** A phrase for who is on the other end ("Chrome on Windows"), shown before the sender approves. */
export function deviceLabel() {
  const ua = navigator.userAgent || '';
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X|Macintosh/.test(ua) ? 'Mac' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux' : 'a device';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /FxiOS|Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'a browser';
  return `${browser} on ${os}`;
}

/** What the sender reads out of the other side's "hello" (the other side could say anything, so it is trimmed). */
export const cleanLabel = (value) => String(value ?? '').replace(/[^\w .,()+\-]/g, '').trim().slice(0, 60) || 'a device';

/** Speed over the last couple of seconds, in bytes per second. `samples` is a list of [time ms, bytes]. */
export function windowSpeed(samples, now, bytes) {
  samples.push([now, bytes]);
  while (samples.length > 2 && now - samples[0][0] > 2000) samples.shift();
  const [t0, b0] = samples[0];
  return now > t0 ? Math.max(0, (bytes - b0) / ((now - t0) / 1000)) : 0;
}
