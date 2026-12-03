// The things around the code: CSP, headers, the two policy pages, settings, and the rules from the guide's section 2.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildCsp, injectCsp } from '../../build/csp.js';
import { ICE_SERVERS, LINK_ID, LINK_PREFIX, RECEIVER_PREFIX, TIMING } from '../../src/share/config.js';
import { newId } from '../../src/share/peer.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path) => readFileSync(join(root, path), 'utf8');
/** The source without comments, so a comment that talks about innerHTML is not mistaken for code that uses it. */
const code = (path) => read(path).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/\s.*$/gm, '');
const walk = (dir) => readdirSync(join(root, dir)).flatMap((name) => (statSync(join(root, dir, name)).isDirectory() ? walk(join(dir, name)) : [join(dir, name)]));

test('CSP: scripts and styles only from the site; connections only to the PeerJS service', () => {
  const csp = buildCsp();
  const directives = Object.fromEntries(csp.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));
  assert.deepEqual(directives['script-src'], ["'self'"]);
  assert.deepEqual(directives['style-src'], ["'self'"]);
  assert.deepEqual(directives['connect-src'], ['https://0.peerjs.com', 'wss://0.peerjs.com']);
  assert.deepEqual(directives['default-src'], ["'none'"]);
  assert.deepEqual(directives['object-src'], ["'none'"]);
  assert.deepEqual(directives['base-uri'], ["'none'"]);
  assert.deepEqual(directives['form-action'], ["'none'"]);
  assert.ok(!/unsafe-inline|unsafe-eval|\*/.test(csp.replace(/'self'/g, '')), 'no unsafe sources or wildcards');
  assert.ok(!/google|cloudflare|stun/.test(csp), 'STUN is WebRTC, outside CSP, and not listed');
});

test('CSP: injected as the first thing in <head>', () => {
  const html = injectCsp('<!doctype html><html><head>\n<meta charset="UTF-8" /></head><body></body></html>');
  const csp = html.indexOf('Content-Security-Policy');
  assert.ok(csp > 0 && csp < html.indexOf('charset'));
  assert.ok(html.includes(buildCsp()));
});

test('settings: only Google STUN, no relay; ids look as the guide says', () => {
  assert.deepEqual(ICE_SERVERS, [{ urls: 'stun:stun.l.google.com:19302' }]);
  assert.ok(!JSON.stringify(ICE_SERVERS).includes('turn'));
  assert.equal(LINK_PREFIX, 'tc-');
  assert.equal(RECEIVER_PREFIX, 'tcr-');
  for (let i = 0; i < 50; i++) {
    assert.match(newId(LINK_PREFIX), LINK_ID);
    assert.match(newId(RECEIVER_PREFIX), /^tcr-[a-z2-7]{20}$/);
  }
  assert.notEqual(newId(LINK_PREFIX), newId(LINK_PREFIX));
  assert.equal(LINK_ID.test('tc-abcdefghijklmnopqrst'), true);
  for (const bad of ['bw-abcdefghijklmnopqrst', 'tc-ABCDEFGHIJKLMNOPQRST', 'tc-abcdefghijklmnopqrs', 'tc-abcdefghijklmnopqrstu', 'tc-abcdefghijklmnopqrs1', 'x tc-abcdefghijklmnopqrst', '']) {
    assert.equal(LINK_ID.test(bad), false, bad);
  }
});

test('settings: the waiting times are the ones in the guide', () => {
  assert.deepEqual({ ...TIMING }, { connectMs: 30_000, stallMs: 25_000, helloMs: 10_000, decideMs: 120_000, decideGraceMs: 30_000, storedMs: 30_000, brokerMs: 15_000 });
});

test('policy pages: both exist, carry the same "Last updated" date, and link back to the site', () => {
  const dates = ['public/privacy.html', 'public/terms.html'].map((file) => {
    const html = read(file);
    const match = /Last updated:?\s*(?:<[^>]+>\s*)*(\d{1,2} [A-Z][a-z]+ \d{4})/.exec(html);
    assert.ok(match, `${file} needs a "Last updated" date`);
    assert.ok(/href="\.\/"/.test(html), `${file} needs a link back to the site`);
    return match[1];
  });
  assert.equal(dates[0], dates[1]);
  assert.equal(dates[0], '30 November 2026');
});

test('privacy page says what the guide requires it to say', () => {
  const text = read('public/privacy.html').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  for (const phrase of [
    'straight from one device to the other',
    'peerjs',
    'setup messages',
    'internet address',
    'stun',
    'nothing is stored',
    'no cookies',
    'no analytics',
    'no account',
  ]) {
    assert.ok(text.includes(phrase), `privacy page should mention "${phrase}"`);
  }
  for (const claim of ['anonymous', 'untraceable', '100% secure', 'works on every network']) {
    assert.ok(!text.includes(claim) || text.includes(`not ${claim}`) || text.includes(`never ${claim}`), `no "${claim}" claims`);
  }
});

test('terms page says the sender is responsible and the receiver should be careful', () => {
  const text = read('public/terms.html').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
  for (const phrase of ['right to send', 'you are responsible', 'copyright', 'as is', 'same time']) assert.ok(text.includes(phrase), `terms should mention "${phrase}"`);
});

test('policy pages run no scripts and load nothing from elsewhere', () => {
  for (const file of ['public/privacy.html', 'public/terms.html']) {
    const html = read(file);
    assert.ok(!/<script/i.test(html), `${file}: no scripts`);
    assert.ok(!/(src|href)="https?:/i.test(html), `${file}: no outside links or resources`);
    assert.ok(/Content-Security-Policy/.test(html), `${file}: has its own policy`);
  }
});

test('_headers: nosniff, no framing, no referrer, locked-down permissions, long caching, and no COOP', () => {
  const headers = read('public/_headers').replace(/^\s*#.*$/gm, ''); // comment lines do not count
  assert.match(headers, /X-Content-Type-Options: nosniff/);
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /Referrer-Policy: no-referrer/);
  assert.match(headers, /Permissions-Policy: .*camera=\(\)/);
  assert.match(headers, /Permissions-Policy: .*microphone=\(\)/);
  assert.match(headers, /Permissions-Policy: .*screen-wake-lock=\(self\)/, 'the screen may be kept awake during a transfer');
  assert.match(headers, /\/assets\/\*\s+Cache-Control: public, max-age=31536000, immutable/);
  assert.ok(!/Cross-Origin-Opener-Policy/i.test(headers), 'no COOP header');
});

test('rule 1-3: no backend, no cookies, no storage, no analytics, no outside scripts or fonts anywhere in the source', () => {
  const files = [...walk('src'), 'index.html'];
  for (const file of files) {
    const source = code(file);
    assert.ok(!/document\.cookie/.test(source), `${file}: cookies`);
    assert.ok(!/localStorage|sessionStorage|indexedDB/.test(source), `${file}: browser storage (the privacy page says nothing is stored)`);
    assert.ok(!/\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|EventSource/.test(source), `${file}: network calls other than PeerJS/WebRTC`);
    assert.ok(!/googletagmanager|google-analytics|plausible|umami|gtag|fonts\.googleapis|fonts\.gstatic|cdn\./i.test(source), `${file}: third-party scripts or fonts`);
    assert.ok(!/\beval\(|new Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), `${file}: unsafe HTML or code construction`);
  }
  const html = read('index.html');
  assert.ok(!/<script[^>]+src="https?:/i.test(html));
  assert.ok(!/<link[^>]+href="https?:/i.test(html));
});

test('rule 3: PeerJS is imported only by peer.js, and only when a person taps (dynamic import)', () => {
  for (const file of walk('src')) {
    const source = code(file);
    const importsPeerJs = /(?:from|import\s*\(|require\s*\()\s*['"]peerjs['"]/.test(source);
    if (file.endsWith('peer.js')) {
      assert.ok(/import\('peerjs'\)/.test(source), 'peer.js loads PeerJS with a dynamic import');
      assert.ok(!/^\s*import\b[^(]*from\s*['"]peerjs['"]/m.test(source), 'and never with a static import');
    } else {
      assert.ok(!importsPeerJs, `${file} must not import PeerJS`);
    }
  }
});

test('footer links to Privacy and Terms open in a new tab, so a transfer is never interrupted', () => {
  const main = read('src/main.js');
  assert.match(main, /privacy\.html/);
  assert.match(main, /terms\.html/);
  assert.match(main, /_blank/);
  assert.match(main, /noopener/);
});

test('logo: the picture and both icons exist, are the right kind of file, and are all files of this site', () => {
  const bytes = (path) => readFileSync(join(root, path));
  const logo = bytes('public/logo.webp');
  assert.equal(logo.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(logo.subarray(8, 12).toString('latin1'), 'WEBP');
  assert.ok(logo.length < 100_000, 'the logo stays small (it is loaded on every page view)');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const [file, size] of [['public/favicon.png', 96], ['public/apple-touch-icon.png', 180]]) {
    const data = bytes(file);
    assert.ok(data.subarray(0, 8).equals(png), `${file} is a PNG`);
    assert.equal(data.readUInt32BE(16), size, `${file} width`);
    assert.equal(data.readUInt32BE(20), size, `${file} height`);
  }
  const { LOGO_URL } = brandSource();
  assert.equal(LOGO_URL, './logo.webp', 'the page asks for the logo as a plain file of this site');
});

test('logo: every page points its tab icon and home-screen icon at files that exist; no emoji placeholder is left', () => {
  for (const [file, prefix] of [['index.html', '/'], ['public/privacy.html', './'], ['public/terms.html', './']]) {
    const html = read(file);
    assert.ok(html.includes(`<link rel="icon" href="${prefix}favicon.png" type="image/png" />`), `${file}: tab icon`);
    assert.ok(html.includes(`<link rel="apple-touch-icon" href="${prefix}apple-touch-icon.png" />`), `${file}: home-screen icon`);
  }
  assert.ok(!/favicon\.svg/.test([read('index.html'), read('public/privacy.html'), read('public/terms.html')].join('')), 'the old emoji icon is gone');
  for (const file of walk('src')) assert.ok(!/🥫/u.test(read(file)), `${file}: no emoji placeholder left`);
});

test('logo: it is decoration next to the written name, so it has no alt text and no fixed size that could break a phone', () => {
  const source = read('src/brand.js');
  assert.match(source, /alt: ''/);
  assert.match(source, /width: '720', height: '240'/, 'the real size is given so the page does not jump');
  for (const file of ['src/main.js', 'src/views/home.js', 'src/views/sendView.js', 'src/views/receiveView.js']) {
    for (const [, className] of read(file).matchAll(/logoImage\('([^']*)'\)/g)) {
      assert.match(className, /\bw-auto\b|\bh-auto\b/, `${file}: "${className}" keeps the picture's proportions`);
      assert.ok(!/\bw-\[|\bh-\[|\bw-\d{3,}/.test(className), `${file}: no huge fixed size`);
    }
  }
});

/** brand.js reads as text here: it builds DOM elements, which plain Node does not have. */
function brandSource() {
  const match = read('src/brand.js').match(/export const LOGO_URL = '([^']+)'/);
  assert.ok(match, 'LOGO_URL is a plain string');
  return { LOGO_URL: match[1] };
}

// ---------------------------------------------------------------------------------- Dev info and Donations windows

test('dialogs: every link in Dev info and Donations is exactly the one the author gave', () => {
  const urls = [...read('src/dialogs/devInfo.js').matchAll(/url: '([^']+)'/g), ...read('src/dialogs/donations.js').matchAll(/url: '([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(urls, [
    'https://www.linkedin.com/in/samman-regmi/',
    'https://github.com/sugarblast',
    'https://bookworm-1rt.pages.dev/',
    'https://sugarblast.github.io/Game-demo/',
    'https://paypal.me/SammanRegmi',
    'https://venmo.com/u/Samman-Regmi',
  ]);
});

test('dialogs: links open in a new tab, safely, and say so; nothing is loaded from another site', () => {
  const card = read('src/dialogs/infoDialog.js');
  assert.match(card, /target: '_blank'/);
  assert.match(card, /rel: 'noopener noreferrer'/);
  assert.match(card, /\(opens in a new tab\)/);
  for (const file of walk('src')) {
    const source = code(file);
    assert.ok(!/\b(src|href)\s*[:=]\s*['"`]https?:/.test(source.replace(/url: '[^']+'/g, '')), `${file}: no picture, script or font is addressed outside this site`);
  }
  assert.match(read('src/dialogs/donations.js'), /zelleImage: '\.\/zelle-qr\.png'/, 'the Zelle code is a file of this site');
});

test('dialogs: the shared window uses the browser’s own modal dialog, is labelled, closes on the right events, and keeps one window', () => {
  const source = read('src/dialogs/infoDialog.js');
  assert.match(source, /showModal\(\)/);
  assert.match(source, /'aria-labelledby'/);
  assert.match(source, /'aria-label': 'Close'/);
  assert.match(source, /addEventListener\('hashchange'/);
  assert.match(source, /removeEventListener\('hashchange'/);
  assert.match(source, /getBoundingClientRect\(\)/, 'a backdrop click is checked against the window’s box');
  assert.match(source, /existing\?\.open\) return existing/, 'pressing the footer button twice keeps one window');
  assert.match(source, /dialog\.remove\(\)/);
});

test('dialogs: the footer has Dev info and Donations as buttons that open a dialog, at least 2rem tall', () => {
  const main = read('src/main.js');
  assert.match(main, /h\('button', \{ type: 'button', class: `\$\{footerItem\} cursor-pointer`, 'aria-haspopup': 'dialog', onclick: \(\) => openDevDialog\(\) \}, 'Dev info'\)/);
  assert.match(main, /h\('button', \{ type: 'button', class: `\$\{footerItem\} cursor-pointer`, 'aria-haspopup': 'dialog', onclick: \(\) => openDonateDialog\(\) \}, 'Donations'\)/);
  assert.match(main, /const footerItem = '[^']*\bmin-h-8\b/);
});

test('dialogs: the Zelle picture is a PNG of the size the page says, and the window shows it on a white square', () => {
  const png = readFileSync(join(root, 'public/zelle-qr.png'));
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'a PNG');
  const source = read('src/dialogs/donations.js');
  assert.ok(source.includes(`width: '${png.readUInt32BE(16)}'`) && source.includes(`height: '${png.readUInt32BE(20)}'`), 'width and height in the code match the picture, so the page does not jump');
  assert.match(source, /bg-white p-4/, 'the white square with a margin');
  assert.match(read('src/style.css'), /\.zelle-qr \{[^}]*background: #fff;[^}]*image-rendering: pixelated;/);
  assert.ok(png.length < 100_000, 'a small file');
});

test('dialogs: no markup string is ever built (icons are made element by element); the page’s security policy stays as it was', () => {
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(code('src/icons.js')));
  const csp = buildCsp();
  assert.ok(csp.includes("img-src 'self' data:"), 'pictures only from this site');
  assert.ok(!/linkedin|github|paypal|venmo|zelle/i.test(csp), 'no payment or profile site is allowed to be contacted');
});

test('legal pages: both have a Donations section with the author’s wording, and the same new date', () => {
  const privacy = read('public/privacy.html');
  const terms = read('public/terms.html');
  assert.match(privacy, /<h2>Donations<\/h2>\s*<p>The Donations window on the site has links to PayPal and Venmo and a Zelle QR code\. The QR code is a picture served from this site, and the two links are ordinary links that open in a new tab: nothing is loaded from PayPal, Venmo or Zelle unless you click a link\. If you choose to donate, the payment happens on their sites or in your bank’s app under their own policies, and Tin-Can Telephone never sees or stores any payment details\. Donating is optional and does not change what the site does or collects\.<\/p>/);
  assert.match(terms, /<h2>Donations<\/h2>\s*<p>Tin-Can Telephone is free\. The Donations window offers optional ways to give \(PayPal, Zelle and Venmo\)\. A donation is a voluntary gift to the author: it does not buy features, support, a warranty or any change to these Terms\. Payments are handled entirely by those services under their own terms, and we are not responsible for them\. Tin-Can Telephone never sees or stores your payment details\.<\/p>/);
  for (const html of [privacy, terms]) assert.ok(html.includes('<time datetime="2026-11-30">30 November 2026</time>'));
});
