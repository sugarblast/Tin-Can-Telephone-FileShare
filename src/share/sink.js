// Where the received bytes go. Picked automatically, by asking the browser what it can do (never by its name):
//
//   1. Straight to disk, where the browser has showSaveFilePicker (Chrome, Edge and Opera on a computer).
//      Each chunk is written as it arrives, so even a huge file never has to fit in memory.
//   2. In memory, everywhere else (phones, Firefox, Safari). The chunks are collected, joined into a Blob at the
//      end, and saved with a download link. This is why there is a size cap on this path (see config.js).
//
// A sink is { kind, write(bytes), close(), abort() }:
//   write(bytes)  stores the next bytes, in order. Resolves when they are safely stored.
//   close()       finishes the file and resolves with { kind, name, ... } for the screen to show.
//   abort()       throws everything away (and removes the empty file the picker made, if the API allows).
//
// openSink() must be called straight from the person's tap on Save: browsers only open the save window then.

import { ShareError } from './errors.js';

/** Can this browser write straight to disk? Checked at run time. */
export const supportsDisk = (env = globalThis) => typeof env.showSaveFilePicker === 'function';

/** Opens the right kind of sink for this file. Call it synchronously from the tap on Save. */
export function openSink(meta, env = globalThis) {
  return supportsDisk(env) ? openDiskSink(meta, env) : openMemorySink(meta, env);
}

async function openDiskSink(meta, env) {
  // This must stay the first thing that happens, so that it still counts as part of the tap.
  const handle = await env.showSaveFilePicker({ suggestedName: meta.name });
  let writable;
  try {
    writable = await handle.createWritable();
  } catch (error) {
    throw new ShareError('storage', error?.name === 'NotAllowedError' ? 'Your browser did not allow saving to that place. Choose another folder.' : 'Your browser could not open the file to save into. Choose another place.');
  }
  return {
    kind: 'disk',
    write: (bytes) => writable.write(bytes),
    async close() {
      await writable.close();
      return { kind: 'disk', name: handle.name || meta.name };
    },
    async abort() {
      try {
        await writable.abort();
      } catch {
        /* already closed or aborted */
      }
      // The picker may have made an empty file. Take it away, but never a file that already had something in it.
      try {
        if (typeof handle.remove === 'function' && (await handle.getFile()).size === 0) await handle.remove();
      } catch {
        /* the browser does not allow it: leave the file */
      }
    },
  };
}

/** Saves a Blob with a download link and the (already safe) name. */
export function downloadBlob(blob, name, env = globalThis) {
  const url = env.URL.createObjectURL(blob);
  const link = env.document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.style.display = 'none';
  env.document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => env.URL.revokeObjectURL(url), 60_000);
}

async function openMemorySink(meta, env) {
  let parts = [];
  let blob = null;
  return {
    kind: 'memory',
    async write(bytes) {
      parts.push(bytes);
    },
    async close() {
      // Always a plain binary type, whatever the sender claimed: a saved file must never be opened by this page.
      blob = new Blob(parts, { type: 'application/octet-stream' });
      parts = [];
      downloadBlob(blob, meta.name, env);
      return {
        kind: 'memory',
        name: meta.name,
        /** Some browsers (iPhone Safari) only start a download from a tap, so the screen offers this button too. */
        saveAgain: () => blob && downloadBlob(blob, meta.name, env),
        /** Lets go of the file's memory when the person leaves the screen. */
        release: () => {
          blob = null;
        },
      };
    },
    async abort() {
      parts = [];
      blob = null;
    },
  };
}

/** What to tell the person when saving failed. */
export function storageMessage(error) {
  if (error?.code === 'storage') return error.message;
  if (error?.name === 'QuotaExceededError') return 'Your device ran out of space, so the file could not be saved. Free up some space and ask your friend for a new link.';
  return 'Your device could not save the file. It may be out of space. Nothing was saved. Ask your friend for a new link.';
}
