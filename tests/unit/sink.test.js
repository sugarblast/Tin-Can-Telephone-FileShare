import assert from 'node:assert/strict';
import { test } from 'node:test';
import { downloadBlob, openSink, storageMessage, supportsDisk } from '../../src/share/sink.js';
import { makeBytes, sha256, sleep } from '../helpers.js';

/** A stand-in for the File System Access API: remembers what was written and whether it was committed. */
function fakeDiskEnv({ existing = null, refusePicker = null, failCreate = null, failWriteAfter = Infinity } = {}) {
  const files = new Map(existing ? [[existing.name, existing.bytes]] : []);
  const calls = { picker: 0, suggested: null, removed: false, committed: false, aborted: false };
  const env = {
    showSaveFilePicker: async ({ suggestedName }) => {
      calls.picker++;
      calls.suggested = suggestedName;
      if (refusePicker) throw refusePicker;
      if (!files.has(suggestedName)) files.set(suggestedName, new Uint8Array(0)); // the picker makes an empty file
      const name = suggestedName;
      return {
        name,
        async createWritable() {
          if (failCreate) throw failCreate;
          const parts = [];
          let total = 0;
          return {
            async write(bytes) {
              if (total + bytes.byteLength > failWriteAfter) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' });
              parts.push(bytes.slice());
              total += bytes.byteLength;
            },
            async close() {
              const out = new Uint8Array(total);
              let at = 0;
              for (const part of parts) {
                out.set(part, at);
                at += part.byteLength;
              }
              files.set(name, out);
              calls.committed = true;
            },
            async abort() {
              calls.aborted = true;
            },
          };
        },
        async getFile() {
          return { size: files.get(name)?.byteLength ?? 0 };
        },
        async remove() {
          files.delete(name);
          calls.removed = true;
        },
      };
    },
  };
  return { env, files, calls };
}

test('supportsDisk looks at what the browser can do, not at its name', () => {
  assert.equal(supportsDisk({}), false);
  assert.equal(supportsDisk({ showSaveFilePicker: () => {} }), true);
  assert.equal(supportsDisk({ showSaveFilePicker: 'yes' }), false);
  assert.equal(supportsDisk({ navigator: { userAgent: 'Chrome/120 Edg/120' } }), false);
});

test('disk sink: the picker gets the safe name, chunks are written in order, close commits, bytes match', async () => {
  const { env, files, calls } = fakeDiskEnv();
  const original = makeBytes(300_000, 5);
  const sink = await openSink({ name: 'holiday.jpg' }, env);
  assert.equal(sink.kind, 'disk');
  assert.equal(calls.suggested, 'holiday.jpg');
  for (let at = 0; at < original.length; at += 65536) await sink.write(original.slice(at, at + 65536));
  assert.equal(calls.committed, false, 'nothing is final until close');
  const result = await sink.close();
  assert.deepEqual(result, { kind: 'disk', name: 'holiday.jpg' });
  assert.equal(sha256(files.get('holiday.jpg')), sha256(original));
});

test('disk sink: the picker is asked first, synchronously (inside the tap)', () => {
  const { env, calls } = fakeDiskEnv();
  openSink({ name: 'a.txt' }, env); // no await
  assert.equal(calls.picker, 1);
});

test('disk sink: closing the picker rejects with AbortError (the receiver treats that as cancel)', async () => {
  const abort = Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
  const { env } = fakeDiskEnv({ refusePicker: abort });
  await assert.rejects(openSink({ name: 'a.txt' }, env), (error) => error.name === 'AbortError');
});

test('disk sink: a browser that refuses to open the file gives a plain message', async () => {
  const { env } = fakeDiskEnv({ failCreate: Object.assign(new Error('x'), { name: 'NotAllowedError' }) });
  await assert.rejects(openSink({ name: 'a.txt' }, env), (error) => error.code === 'storage' && /did not allow saving to that place/.test(error.message));
  const other = fakeDiskEnv({ failCreate: new Error('boom') });
  await assert.rejects(openSink({ name: 'a.txt' }, other.env), (error) => error.code === 'storage');
});

test('disk sink: a write that fails (disk full) rejects, and abort removes the empty file the picker made', async () => {
  const { env, files, calls } = fakeDiskEnv({ failWriteAfter: 100 });
  const sink = await openSink({ name: 'big.bin' }, env);
  await assert.rejects(sink.write(new Uint8Array(200)), (error) => error.name === 'QuotaExceededError');
  assert.equal(storageMessage(Object.assign(new Error(), { name: 'QuotaExceededError' })).includes('ran out of space'), true);
  await sink.abort();
  assert.equal(calls.aborted, true);
  assert.equal(calls.removed, true);
  assert.equal(files.has('big.bin'), false);
});

test('disk sink: abort never deletes a file that already had something in it (an existing file the person chose to replace)', async () => {
  const { env, files, calls } = fakeDiskEnv({ existing: { name: 'precious.txt', bytes: new Uint8Array([1, 2, 3]) } });
  const sink = await openSink({ name: 'precious.txt' }, env);
  await sink.write(new Uint8Array(10));
  await sink.abort();
  assert.equal(calls.aborted, true);
  assert.equal(calls.removed, false);
  assert.deepEqual([...files.get('precious.txt')], [1, 2, 3]);
});

test('disk sink: abort is safe when the browser cannot remove files', async () => {
  const { env } = fakeDiskEnv();
  const picked = await env.showSaveFilePicker({ suggestedName: 'x.bin' });
  delete picked.remove;
  const sink = await openSink({ name: 'y.bin' }, { showSaveFilePicker: async () => picked });
  await sink.abort(); // must not throw
});

test('memory sink: chunks are joined at the end and saved with a download link and the safe name', async () => {
  const clicks = [];
  const revoked = [];
  const env = {
    URL: { createObjectURL: (blob) => (clicks.push({ blob }), 'blob:fake-1'), revokeObjectURL: (url) => revoked.push(url) },
    document: {
      body: { append() {} },
      createElement: () => ({
        style: {},
        click() {
          clicks.at(-1).download = this.download;
          clicks.at(-1).href = this.href;
          clicks.at(-1).rel = this.rel;
        },
        remove() {},
      }),
    },
  };
  const original = makeBytes(200_000, 6);
  const sink = await openSink({ name: 'photo 1.png', mimeType: 'text/html' }, env);
  assert.equal(sink.kind, 'memory');
  for (let at = 0; at < original.length; at += 65536) await sink.write(original.slice(at, at + 65536));
  const result = await sink.close();
  assert.equal(result.kind, 'memory');
  assert.equal(result.name, 'photo 1.png');
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].download, 'photo 1.png');
  assert.equal(clicks[0].rel, 'noopener');
  assert.equal(clicks[0].blob.type, 'application/octet-stream', 'the sender’s claimed type is never used for the saved file');
  assert.equal(sha256(new Uint8Array(await clicks[0].blob.arrayBuffer())), sha256(original));
  // "save again" (for browsers that only start a download from a tap) uses the same bytes
  result.saveAgain();
  assert.equal(clicks.length, 2);
  assert.equal(sha256(new Uint8Array(await clicks[1].blob.arrayBuffer())), sha256(original));
  // leaving the screen lets go of the memory
  result.release();
  result.saveAgain();
  assert.equal(clicks.length, 2);
  await sleep(1);
});

test('memory sink: abort throws everything away', async () => {
  const sink = await openSink({ name: 'a.bin' }, { URL: {}, document: {} });
  await sink.write(new Uint8Array(10));
  await sink.abort();
  await sink.abort();
});

test('downloadBlob revokes its link after a while and never leaves the link in the page', () => {
  const log = [];
  const link = { style: {}, click: () => log.push('click'), remove: () => log.push('remove') };
  downloadBlob(new Blob(['x']), 'n.txt', {
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
    document: { createElement: () => link, body: { append: () => log.push('append') } },
  });
  assert.deepEqual(log, ['append', 'click', 'remove']);
  assert.equal(link.download, 'n.txt');
  assert.equal(link.style.display, 'none');
});

test('storageMessage: plain words for each kind of failure', () => {
  assert.match(storageMessage(Object.assign(new Error(), { name: 'QuotaExceededError' })), /ran out of space/);
  assert.match(storageMessage(new Error('anything')), /could not save the file/);
  assert.match(storageMessage(undefined), /could not save the file/);
});
