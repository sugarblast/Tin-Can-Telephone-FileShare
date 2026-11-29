import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHUNK_BYTES, MAX_TRANSFER_BYTES, MEMORY_LIMIT_BYTES, PROTOCOL } from '../../src/share/config.js';
import { chunkCount, cleanLabel, formatBytes, frame, isRiskyName, parse, readMetadata, safeName, windowSpeed } from '../../src/share/wire.js';

const good = (over = {}) => ({ v: PROTOCOL, name: 'holiday.jpg', size: 1000, mimeType: 'image/jpeg', totalChunks: 1, ...over });
const disk = { canSaveToDisk: true };

test('safeName: ordinary names are untouched (spaces, emoji, non-English letters, no extension)', () => {
  assert.equal(safeName('holiday photo 2026.jpg'), 'holiday photo 2026.jpg');
  assert.equal(safeName('🎉 party 🎈.png'), '🎉 party 🎈.png');
  assert.equal(safeName('Büchlein – 日本語 – العربية.pdf'), 'Büchlein – 日本語 – العربية.pdf');
  assert.equal(safeName('README'), 'README');
});

test('safeName: folders are removed', () => {
  assert.equal(safeName('../../x'), '.._.._x');
  assert.equal(safeName('..\\..\\windows\\system32\\evil.dll'), '.._.._windows_system32_evil.dll');
  assert.equal(safeName('/etc/passwd'), '_etc_passwd');
  assert.ok(!/[\\/]/.test(safeName('a/b\\c//d')));
});

test('safeName: names made only of dots, spaces or nothing come back empty', () => {
  for (const raw of ['', '   ', '.', '..', '...', ' . ', null, undefined]) assert.equal(safeName(raw), '', JSON.stringify(raw));
});

test('safeName: control and direction-flipping characters are removed', () => {
  assert.equal(safeName('a\u0000b\u001fc\u007fd.txt'), 'abcd.txt');
  // "invoice‮fdp.exe" would DISPLAY as "invoiceexe.pdf" with the override left in
  assert.equal(safeName('invoice‮fdp.exe'), 'invoicefdp.exe');
  assert.equal(safeName('‪‫‬‭‮⁦⁧⁨⁩x.txt'), 'x.txt');
});

test('safeName: characters Windows refuses, and trailing dots and spaces, are cleaned', () => {
  assert.equal(safeName('what? "now": <a|b>*.txt'), 'what_ _now__ _a_b__.txt');
  assert.equal(safeName('report.exe.'), 'report.exe');
  assert.equal(safeName('report.exe . . '), 'report.exe');
});

test('safeName: a 300-character name is shortened and keeps its ending', () => {
  const long = `${'a'.repeat(300)}.pdf`;
  const out = safeName(long);
  assert.equal(out.length, 200);
  assert.ok(out.endsWith('.pdf'));
  const noExt = safeName('b'.repeat(5000));
  assert.equal(noExt.length, 200);
  const hugeExt = safeName(`x.${'e'.repeat(100)}`.padEnd(400, 'y'));
  assert.ok(hugeExt.length <= 200);
});

test('chunkCount and frame/parse round trip', () => {
  assert.equal(chunkCount(1), 1);
  assert.equal(chunkCount(CHUNK_BYTES), 1);
  assert.equal(chunkCount(CHUNK_BYTES + 1), 2);
  const payload = new Uint8Array([9, 8, 7, 6, 5]);
  const parsed = parse(frame(70000, payload.buffer));
  assert.equal(parsed.chunk.index, 70000);
  assert.deepEqual([...parsed.chunk.bytes], [9, 8, 7, 6, 5]);
  const asView = parse(new Uint8Array(frame(3, payload.buffer)));
  assert.equal(asView.chunk.index, 3);
});

test('parse: garbage is refused', () => {
  assert.equal(parse('not json'), null);
  assert.equal(parse('42'), null);
  assert.equal(parse('null'), null);
  assert.equal(parse('{"no":"type"}'), null);
  assert.equal(parse('{"type":5}'), null);
  assert.equal(parse('[1,2]'), null);
  assert.equal(parse('x'.repeat(100_001)), null);
  assert.equal(parse(new ArrayBuffer(3)), null);
  assert.equal(parse(new ArrayBuffer(CHUNK_BYTES + 5)), null);
  assert.equal(parse(12345), null);
  assert.equal(parse(null), null);
  assert.deepEqual(parse('{"type":"hello"}'), { json: { type: 'hello' } });
});

test('readMetadata: a good description is accepted and cleaned', () => {
  const read = readMetadata(good(), disk);
  assert.deepEqual(read, { name: 'holiday.jpg', size: 1000, mimeType: 'image/jpeg', totalChunks: 1, risky: false });
});

test('readMetadata: empty name, name with ../, 300-character name', () => {
  assert.match(readMetadata(good({ name: '' }), disk).error, /name/);
  assert.match(readMetadata(good({ name: '..' }), disk).error, /name/);
  assert.match(readMetadata(good({ name: undefined }), disk).error, /name/);
  assert.equal(readMetadata(good({ name: '../../x' }), disk).name, '.._.._x');
  const long = readMetadata(good({ name: `${'z'.repeat(300)}.zip` }), disk);
  assert.equal(long.name.length, 200);
  assert.ok(long.name.endsWith('.zip'));
});

test('readMetadata: size 0, missing, negative, fractional, text, huge', () => {
  assert.match(readMetadata(good({ size: 0, totalChunks: 0 }), disk).error, /empty/);
  for (const size of [undefined, -5, 1.5, '1000', null, NaN, Infinity, MAX_TRANSFER_BYTES + 1, 1e300]) {
    assert.ok(readMetadata(good({ size, totalChunks: 1 }), disk).error, `size ${String(size)} must be refused`);
  }
});

test('readMetadata: the in-memory limit applies only when the browser cannot save to disk', () => {
  const big = MEMORY_LIMIT_BYTES + 1;
  const meta = good({ size: big, totalChunks: chunkCount(big) });
  assert.match(readMetadata(meta, { canSaveToDisk: false }).error, /100 MB/);
  assert.match(readMetadata(meta).error, /100 MB/, 'default is the cautious one');
  assert.equal(readMetadata(meta, disk).error, undefined);
  const exactly = good({ size: MEMORY_LIMIT_BYTES, totalChunks: chunkCount(MEMORY_LIMIT_BYTES) });
  assert.equal(readMetadata(exactly, { canSaveToDisk: false }).error, undefined);
  // 5 GB on disk is fine
  const gb5 = 5 * 1024 ** 3;
  assert.equal(readMetadata(good({ size: gb5, totalChunks: chunkCount(gb5) }), disk).error, undefined);
});

test('readMetadata: totalChunks that does not match is refused', () => {
  for (const totalChunks of [0, 2, -1, 1.5, '1', undefined, null]) {
    assert.match(readMetadata(good({ totalChunks }), disk).error, /do not add up/, String(totalChunks));
  }
});

test('readMetadata: wrong protocol version is refused', () => {
  for (const v of [0, 2, '1', undefined, null]) assert.match(readMetadata(good({ v }), disk).error, /different version/, String(v));
});

test('readMetadata: the type is only kept if it has a plain type/subtype shape', () => {
  assert.equal(readMetadata(good({ mimeType: 'application/pdf' }), disk).mimeType, 'application/pdf');
  assert.equal(readMetadata(good({ mimeType: 'text/html; charset=utf-8' }), disk).mimeType, '');
  assert.equal(readMetadata(good({ mimeType: '<script>' }), disk).mimeType, '');
  assert.equal(readMetadata(good({ mimeType: 'x'.repeat(200) + '/y' }), disk).mimeType, '');
  assert.equal(readMetadata(good({ mimeType: { a: 1 } }), disk).mimeType, '');
  assert.equal(readMetadata(good({ mimeType: undefined }), disk).mimeType, '');
});

test('readMetadata: the risky flag follows the name', () => {
  assert.equal(readMetadata(good({ name: 'setup.exe' }), disk).risky, true);
  assert.equal(readMetadata(good({ name: 'photo.jpg' }), disk).risky, false);
});

test('isRiskyName: programs and scripts are flagged, ordinary files are not', () => {
  for (const name of ['a.exe', 'A.EXE', 'run.bat', 'x.cmd', 'x.msi', 'x.scr', 'x.js', 'x.vbs', 'x.ps1', 'x.sh', 'x.jar', 'x.apk', 'x.dmg', 'x.pkg', 'x.app', 'x.lnk', 'x.docm', 'x.deb', 'invoice.pdf.exe', 'x.exe.', 'x.exe  ', '.exe']) {
    assert.equal(isRiskyName(name), true, name);
  }
  for (const name of ['photo.jpg', 'notes.txt', 'movie.mkv', 'archive.zip', 'doc.pdf', 'song.mp3', 'README', 'exe', 'x.exe.pdf', 'x.docx', 'sheet.xlsx', 'my.executive.summary.txt', '', null]) {
    assert.equal(isRiskyName(name), false, String(name));
  }
});

test('cleanLabel strips odd characters and shortens', () => {
  assert.equal(cleanLabel('Chrome on Windows'), 'Chrome on Windows');
  assert.equal(cleanLabel('<img src=x onerror=alert(1)>'), 'img srcx onerroralert(1)');
  assert.equal(cleanLabel('x'.repeat(500)).length, 60);
  assert.equal(cleanLabel(''), 'a device');
  assert.equal(cleanLabel(undefined), 'a device');
  assert.equal(cleanLabel('‮\u0000'), 'a device');
});

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(100 * 1024 * 1024), '100 MB');
  assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
  assert.equal(formatBytes(-1), '0 B');
  assert.equal(formatBytes(NaN), '0 B');
});

test('windowSpeed measures over the last two seconds', () => {
  const samples = [];
  assert.equal(windowSpeed(samples, 0, 0), 0);
  assert.equal(windowSpeed(samples, 1000, 1000), 1000);
  assert.equal(windowSpeed(samples, 2000, 4000), 2000);
  // old samples fall out of the window, but two are always kept as a baseline, so after a long quiet gap
  // the speed is averaged over that gap: (14000 - 4000) bytes over 8 seconds
  assert.equal(windowSpeed(samples, 10_000, 14_000), 1250);
  // and with steady updates it follows the last two seconds
  assert.equal(windowSpeed(samples, 11_000, 15_000), 1000);
  assert.equal(windowSpeed(samples, 12_000, 19_000), 2500);
});
