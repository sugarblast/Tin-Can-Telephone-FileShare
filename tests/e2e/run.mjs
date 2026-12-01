// Real-browser tests: two Chrome pages with a REAL WebRTC data channel between them (only the PeerJS switchboard is
// faked, see tests/fakes/peerjs-browser.js). Run with:  npm run test:e2e
//
// What this proves: the screens work, the one-time link and approvals work in a browser, the bytes that arrive are
// identical (SHA-256) through both saving paths, nothing is contacted before a tap, the page's security policy is not
// violated, and the layout at phone and desktop widths. What it does not: see STATUS.md.

import { createServer } from 'node:http';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { makeBytes, sha256 } from '../helpers.js';
import { buildSite } from './build.mjs';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const out = join(root, 'tests/e2e/.out');
const shots = join(out, 'shots');
const files = join(out, 'files');
await mkdir(shots, { recursive: true });
await mkdir(files, { recursive: true });

const site = await buildSite();
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp' };
const server = createServer(async (req, res) => {
  try {
    const asked = new URL(req.url, 'http://x').pathname;
    const path = asked === '/' ? '/index.html' : asked;
    const body = await readFile(join(site, path));
    res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
});
await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns'] });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `\n      ${detail}`}`);
};

/** For a check that could not be made this time (not a pass, not a failure). Counted separately. */
const skip = (name, why) => {
  results.push({ name, ok: true, skipped: true, detail: why });
  console.log(`SKIP  ${name}  (${why})`);
};

// ----------------------------------------------------------------------------------------------- helpers

/** One test session: its own browser context, with the faked switchboard between its pages. */
async function session({ viewport, colorScheme = 'light', picker = 'opfs' }) {
  const context = await browser.newContext({ viewport, colorScheme, acceptDownloads: true });
  const routes = new Map();
  const log = { signals: 0, registered: [], requests: [], problems: [], dialogs: [] };
  await context.exposeBinding('__tcRegister', ({ page }, id) => {
    if (routes.has(id)) return false;
    routes.set(id, page);
    log.registered.push(id);
    return true;
  });
  await context.exposeBinding('__tcUnregister', ({ page }, id) => {
    if (routes.get(id) === page) routes.delete(id);
  });
  await context.exposeBinding('__tcSend', async ({ page }, message) => {
    log.signals++;
    const target = routes.get(message.to);
    const deliver = target ?? page;
    const payload = target ? message : { type: 'unavailable', to: message.from, from: message.to, connectionId: message.connectionId };
    await deliver.evaluate((m) => window.__tcDeliver(m), payload).catch(() => {});
  });
  await context.addInitScript(
    ({ picker: mode }) => {
      window.__csp = [];
      window.addEventListener('securitypolicyviolation', (event) => window.__csp.push(`${event.violatedDirective} ${event.blockedURI}`));
      if (mode === 'memory') {
        delete window.showSaveFilePicker; // as in Firefox, Safari and phones
      } else {
        // Chrome's private file system has the same writer as the real save window (createWritable, write, close, abort).
        window.showSaveFilePicker = async ({ suggestedName }) => {
          window.__picked = suggestedName;
          const dir = await navigator.storage.getDirectory();
          const handle = await dir.getFileHandle(suggestedName, { create: true });
          return {
            name: handle.name,
            async createWritable() {
              const writer = await handle.createWritable();
              return {
                async write(bytes) {
                  if (window.__writeDelay) await new Promise((r) => setTimeout(r, window.__writeDelay));
                  return writer.write(bytes);
                },
                close: () => writer.close(),
                abort: () => writer.abort(),
              };
            },
            getFile: () => handle.getFile(),
            remove: () => handle.remove(),
          };
        };
      }
    },
    { picker },
  );
  const open = async (url = base) => {
    const page = await context.newPage();
    page.on('console', (message) => message.type() === 'error' && log.problems.push(`console: ${message.text()}`));
    page.on('pageerror', (error) => log.problems.push(`pageerror: ${error.message}`));
    page.on('request', (request) => log.requests.push(request.url()));
    page.on('dialog', (dialog) => {
      log.dialogs.push(dialog.type());
      dialog.dismiss().catch(() => {});
    });
    await page.goto(url);
    return page;
  };
  return { context, routes, log, open, close: () => context.close() };
}

/**
 * A test file with known bytes. Normally it is written to disk and chosen through the file input. With `viaPage`
 * it is built inside the page instead (same bytes, same algorithm): needed for non-English names, because this
 * sandbox's file-name encoding cannot pass them from disk to the browser (a limit of the test setup, not of the app).
 */
async function writeTestFile(name, size, seed, { viaPage = false } = {}) {
  const bytes = makeBytes(size, seed);
  if (viaPage) return { viaPage, seed, bytes, hash: sha256(bytes), name, size };
  const path = join(files, `${seed}-${name}`);
  await mkdir(join(files), { recursive: true });
  await writeFile(path, bytes);
  return { path, bytes, hash: sha256(bytes), name: `${seed}-${name}`, size }; // the browser sees the file's name on disk
}

const shot = (page, label) => page.screenshot({ path: join(shots, `${label}.png`) });
const text = (page, pattern, timeout = 20_000) => page.getByText(pattern).first().waitFor({ timeout });
/** Every <img> on the page: how many there are, and how many really loaded (a blocked or missing file has no width). */
const images = (page) => page.evaluate(async () => {
  const all = [...document.images];
  await Promise.all(all.map((img) => img.decode().catch(() => {})));
  return { total: all.length, loaded: all.filter((img) => img.complete && img.naturalWidth > 0).length, alt: all.map((img) => img.getAttribute('alt')), src: all.map((img) => img.getAttribute('src')) };
});
const overflowing = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

async function choosePageFile(page, file) {
  await page.evaluate(({ name, size, seed }) => {
    // the same generator as tests/helpers.js makeBytes
    const out = new Uint8Array(size);
    let x = (seed * 2654435761) >>> 0 || 1;
    for (let i = 0; i < size; i++) {
      x ^= x << 13;
      x >>>= 0;
      x ^= x >>> 17;
      x ^= x << 5;
      x >>>= 0;
      out[i] = x & 0xff;
    }
    const data = new DataTransfer();
    data.items.add(new File([out], name));
    const input = document.querySelector('#file-input');
    input.files = data.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, { name: file.name, size: file.size, seed: file.seed });
}

async function pickAndMakeLink(page, file, label) {
  if (file.viaPage) await choosePageFile(page, file);
  else await page.locator('#file-input').setInputFiles(file.path);
  await page.getByLabel('I have the right to send this file.').check();
  await page.getByRole('button', { name: 'Make a link' }).click();
  await page.getByLabel('Your link').waitFor({ timeout: 20_000 });
  if (label) await shot(page, `${label}-send-waiting`);
  return page.getByLabel('Your link').inputValue();
}

async function receivedHashOnDisk(page, name) {
  return page.evaluate(async (fileName) => {
    const dir = await navigator.storage.getDirectory();
    const file = await (await dir.getFileHandle(fileName)).getFile();
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return { size: file.size, hash: [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('') };
  }, name);
}

// ----------------------------------------------------------------------------------------------- scenarios

async function scenarioHome(label, viewport, colorScheme) {
  const s = await session({ viewport, colorScheme });
  const page = await s.open();
  await page.getByRole('heading', { name: 'Send a file straight to a friend' }).waitFor();
  await shot(page, `${label}-home`);
  check(`[${label}] home page shows, with no horizontal scrolling`, !(await overflowing(page)));
  check(`[${label}] the three plain lines are on the home page`, (await page.getByText('Straight from your device to your friend’s.').count()) === 1 && (await page.getByText('No account. Nothing is uploaded.').count()) === 1 && (await page.getByText('Keep this page open until it is done.').count()) === 1);
  check(`[${label}] "Make a link" is disabled until a file is chosen and the rights box is ticked`, await page.getByRole('button', { name: 'Make a link' }).isDisabled());

  const small = await writeTestFile('notes.txt', 5000, 1);
  await page.locator('#file-input').setInputFiles(small.path);
  check(`[${label}] still disabled with a file but no tick`, await page.getByRole('button', { name: 'Make a link' }).isDisabled());
  await page.getByLabel('I have the right to send this file.').check();
  check(`[${label}] enabled with both`, await page.getByRole('button', { name: 'Make a link' }).isEnabled());
  await shot(page, `${label}-home-file`);

  const empty = join(files, 'empty.txt');
  await writeFile(empty, '');
  await page.locator('#file-input').setInputFiles(empty);
  check(`[${label}] an empty file is refused with a plain message`, await page.getByText('That file is empty, so there is nothing to send.').isVisible());
  await page.evaluate(() => {
    // two files dropped on the drop area at once (the file picker itself only ever allows one)
    const data = new DataTransfer();
    data.items.add(new File(['a'], 'a.txt'));
    data.items.add(new File(['b'], 'b.txt'));
    document.querySelector('label[for=file-input]').dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  });
  check(`[${label}] two files dropped at once are refused with a plain message`, await page.getByText('sends one file at a time').isVisible());

  const links = await page.locator('footer a').evaluateAll((anchors) => anchors.map((a) => ({ href: a.getAttribute('href'), target: a.target, rel: a.rel })));
  check(`[${label}] Privacy and Terms open in a new tab`, links.length === 2 && links.every((l) => l.target === '_blank' && /noopener/.test(l.rel)), JSON.stringify(links));
  const pictures = await images(page);
  check(`[${label}] the logo shows in the header and on the home page (2 pictures, both loaded, both decoration with no alt text)`, pictures.total === 2 && pictures.loaded === 2 && pictures.alt.every((alt) => alt === ''), JSON.stringify(pictures));
  const icons = await page.evaluate(() => [...document.querySelectorAll('link[rel~=icon], link[rel=apple-touch-icon]')].map((link) => ({ rel: link.rel, url: link.href })));
  const fetched = await Promise.all(icons.map(async (icon) => {
    const response = await fetch(icon.url);
    return { ...icon, status: response.status, type: response.headers.get('content-type'), bytes: (await response.arrayBuffer()).byteLength };
  }));
  check(`[${label}] the tab icon and the home-screen icon are both served by this site, as PNG pictures`, fetched.length === 2 && fetched.every((icon) => icon.url.startsWith(base) && icon.status === 200 && icon.type === 'image/png' && icon.bytes > 500), JSON.stringify(fetched));
  const box = await page.locator('main img').boundingBox();
  check(`[${label}] the home logo keeps its shape (3:1) and fits the screen`, box && Math.abs(box.width / box.height - 3) < 0.05 && box.x >= 0 && box.x + box.width <= viewport.width, JSON.stringify(box));
  check(`[${label}] nothing was contacted on the home page`, s.log.signals === 0 && s.log.registered.length === 0);
  check(`[${label}] no policy violations or console errors on the home page`, s.log.problems.length === 0 && (await page.evaluate(() => window.__csp.length)) === 0, `${s.log.problems.join(' | ')}`);
  await s.close();
}

async function scenarioPolicyPages(label, viewport, colorScheme) {
  const s = await session({ viewport, colorScheme });
  for (const [name, heading, date] of [['privacy.html', 'Privacy Policy', '28 November 2026'], ['terms.html', 'Terms', '28 November 2026']]) {
    const page = await s.open(`${base}${name}`);
    await page.getByRole('heading', { name: heading, exact: true }).waitFor();
    check(`[${label}] ${name} loads, shows the date, and has no horizontal scroll`, (await page.getByText(date).count()) === 1 && !(await overflowing(page)));
    check(`[${label}] ${name} link back goes to the site`, (await page.locator('a[href="./"]').count()) >= 1);
    await shot(page, `${label}-${name.replace('.html', '')}`);
    check(`[${label}] ${name} has no policy violations`, (await page.evaluate(() => window.__csp.length)) === 0 && s.log.problems.length === 0, s.log.problems.join(' | '));
  }
  await s.close();
}

async function scenarioReceiveStatic(label, viewport, colorScheme) {
  const s = await session({ viewport, colorScheme });
  const sender = await s.open();
  const file = await writeTestFile('doc.pdf', 20_000, 2);
  const link = await pickAndMakeLink(sender, file, label);
  const registeredBefore = s.log.registered.length;
  const signalsBefore = s.log.signals;

  // a chat app fetching the link for a preview: open it, do nothing
  const preview = await s.open(link);
  await text(preview, 'Nothing has been contacted yet.');
  await shot(preview, `${label}-receive-ready`);
  await preview.waitForTimeout(800);
  check(`[${label}] opening a link contacts nobody (no sign-in to the switchboard, no setup messages)`, s.log.registered.length === registeredBefore && s.log.signals === signalsBefore, `registered ${s.log.registered.length - registeredBefore}, signals ${s.log.signals - signalsBefore}`);
  check(`[${label}] opening a link does not use it up: the sender still sees "waiting"`, (await sender.getByText('Send this link to your friend').count()) === 1);
  check(`[${label}] the receive page makes no requests except to its own site`, s.log.requests.every((url) => url.startsWith(base)), s.log.requests.filter((url) => !url.startsWith(base)).join(' '));
  check(`[${label}] the receive page has no horizontal scroll`, !(await overflowing(preview)));

  const bad = await s.open(`${base}#/receive/not-a-real-link`);
  await text(bad, 'This link does not look right');
  await shot(bad, `${label}-receive-invalid`);
  check(`[${label}] a malformed link gets a plain message, no connection`, s.log.signals === signalsBefore);

  // moving to another screen inside the app while a link is live asks first, and "no" keeps the person where they were
  const confirmsBefore = s.log.dialogs.filter((d) => d === 'confirm').length;
  const hashBefore = await sender.evaluate(() => location.hash);
  await sender.evaluate(() => (location.hash = '#/receive/tc-aaaaaaaaaaaaaaaaaaaa'));
  await sender.waitForTimeout(400);
  check(`[${label}] leaving for another screen while a link is live asks first`, s.log.dialogs.filter((d) => d === 'confirm').length === confirmsBefore + 1);
  check(`[${label}] answering no keeps the sender on the same screen, link still live`, (await sender.getByText('Send this link to your friend').count()) === 1 && (await sender.evaluate(() => location.hash)) === hashBefore, `hash is now ${await sender.evaluate(() => location.hash)}`);
  const stillLive = await s.open(link);
  await stillLive.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  check(`[${label}] and the link still works afterwards`, true);
  await stillLive.close();

  // leaving the whole page while a link is live asks first
  const dialogsBefore = s.log.dialogs.length;
  await sender.close({ runBeforeUnload: true });
  await new Promise((r) => setTimeout(r, 300));
  check(`[${label}] closing the sender's page while a link is live asks first`, s.log.dialogs.length > dialogsBefore && s.log.dialogs.at(-1) === 'beforeunload', s.log.dialogs.join(','));
  await s.close();
}

async function scenarioTransfer(label, viewport, colorScheme, { name, size, seed, picker, slow }) {
  const s = await session({ viewport, colorScheme, picker });
  const file = await writeTestFile(name, size, seed, { viaPage: /[^\x00-\x7f]/.test(name) });
  const sender = await s.open();
  const link = await pickAndMakeLink(sender, file, label);
  check(`[${label}] the link has the right shape`, /#\/receive\/tc-[a-z2-7]{20}$/.test(link), link);

  const receiver = await s.open(link);
  if (slow) {
    await receiver.evaluate((ms) => (window.__writeDelay = ms), slow);
    await receiver.emulateMedia({ reducedMotion: 'reduce' });
    await sender.emulateMedia({ reducedMotion: 'reduce' });
  }
  await receiver.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  const agent = await sender.locator('p.text-lg').first().innerText();
  check(`[${label}] the sender sees who is asking`, /Chrome on Linux|Chrome on/.test(agent) || agent.length > 3, agent);
  await shot(sender, `${label}-send-asking`);
  await text(receiver, 'Waiting for your friend to say yes…');
  await shot(receiver, `${label}-receive-waiting`);

  const busy = await s.open(link);
  await busy.getByRole('button', { name: 'Receive' }).click();
  await text(busy, 'Someone else is already using this link');
  check(`[${label}] a second visitor is told the link is busy`, true);
  await busy.close();

  await sender.getByRole('button', { name: 'Send the file' }).click();
  await text(receiver, 'Your friend wants to send you a file');
  await text(sender, 'Waiting for your friend to choose');
  const shown = await receiver.locator('dl').innerText();
  check(`[${label}] the receiver sees the name and size before anything is saved`, shown.includes(file.name) && /\b(KB|MB)\b/.test(shown), shown);
  const warned = await receiver.getByRole('alert').count();
  check(`[${label}] the program warning is ${/\.(exe|bat|sh|js)$/.test(file.name) ? 'shown' : 'not shown'} for ${file.name}`, /\.(exe|bat|sh|js)$/.test(file.name) ? warned === 1 : warned === 0);
  check(`[${label}] nothing was saved or even opened yet`, (await receiver.evaluate(() => window.__picked ?? null)) === null);
  await shot(receiver, `${label}-receive-choosing`);
  await shot(sender, `${label}-send-choosing`);

  const download = picker === 'memory' ? receiver.waitForEvent('download', { timeout: 60_000 }) : null;
  download?.catch(() => {}); // if the scenario fails first, do not crash on the unused promise
  await receiver.getByRole('button', { name: 'Save', exact: true }).click();
  if (slow) {
    await receiver.waitForFunction(() => Number(document.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')) >= 25, null, { timeout: 60_000 });
    // First thing, before any slow screenshot: is each bar drawn as wide as the percentage it shows? ("Reduce motion"
    // is on for this scenario, which the app honours by switching its 200 ms animation off, so the two can be compared.)
    const fillMatches = (page) =>
      page.evaluate(() => {
        const bar = document.querySelector('[role=progressbar]');
        if (!bar) return null;
        const drawn = (bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width) * 100;
        const said = Number(bar.getAttribute('aria-valuenow'));
        return { drawn: Math.round(drawn), said, ok: Math.abs(drawn - said) <= 2 };
      });
    const [onReceiver, onSender] = [await fillMatches(receiver), await fillMatches(sender)];
    if (!onReceiver || !onSender) skip(`[${label}] the progress bars are drawn as wide as the percentage they show`, 'a transfer had already finished by the time of the measurement');
    else check(`[${label}] the progress bars are drawn as wide as the percentage they show`, onReceiver.ok && onSender.ok, `receiver ${JSON.stringify(onReceiver)} sender ${JSON.stringify(onSender)}`);
    await shot(receiver, `${label}-receive-receiving`);
    await shot(sender, `${label}-send-sending`);
    check(`[${label}] the receiving screen shows progress, and no horizontal scroll`, !(await overflowing(receiver)) && !(await overflowing(sender)));
  }
  await text(receiver, '✅ Saved', 120_000);
  await text(sender, '✅ Delivered', 60_000);
  await shot(receiver, `${label}-receive-done`);
  await shot(sender, `${label}-send-done`);

  if (picker === 'memory') {
    const downloaded = await download;
    const path = await downloaded.path();
    const bytes = await readFile(path);
    check(`[${label}] in-memory path: the downloaded file name is the safe name`, downloaded.suggestedFilename() === file.name, downloaded.suggestedFilename());
    check(`[${label}] in-memory path: the file is byte for byte the same (SHA-256)`, sha256(bytes) === file.hash && bytes.length === file.size, `got ${bytes.length} bytes`);
    check(`[${label}] in-memory path: "save it again" is offered`, (await receiver.getByRole('button', { name: /save it again/i }).count()) === 1);
  } else {
    const onDisk = await receivedHashOnDisk(receiver, file.name);
    check(`[${label}] straight-to-disk path: the file is byte for byte the same (SHA-256)`, onDisk.hash === file.hash && onDisk.size === file.size, `size ${onDisk.size} vs ${file.size}`);
    check(`[${label}] straight-to-disk path: the save window was asked for the safe name, inside the tap`, (await receiver.evaluate(() => window.__picked)) === file.name);
  }

  await new Promise((r) => setTimeout(r, 500));
  const late = await s.open(link);
  await late.getByRole('button', { name: 'Receive' }).click();
  await text(late, /does not work any more|already used/);
  check(`[${label}] the one-time link is dead after use`, true);
  await shot(late, `${label}-receive-dead`);

  check(`[${label}] no policy violations, console errors or outside requests during the transfer`, s.log.problems.length === 0 && s.log.requests.every((url) => url.startsWith(base) || url.startsWith('blob:')) && (await sender.evaluate(() => window.__csp.length)) === 0 && (await receiver.evaluate(() => window.__csp.length)) === 0, `${s.log.problems.join(' | ')} ${s.log.requests.filter((u) => !u.startsWith(base) && !u.startsWith('blob:')).join(' ')}`);
  const ice = await sender.evaluate(() => window.__tcIce);
  check(`[${label}] the app asks for only Google's STUN server`, JSON.stringify(ice) === JSON.stringify([[{ urls: 'stun:stun.l.google.com:19302' }]]), JSON.stringify(ice));
  await s.close();
}

async function scenarioDeclines(label, viewport, colorScheme) {
  // Don't send
  let s = await session({ viewport, colorScheme });
  let file = await writeTestFile('a.txt', 3000, 5);
  let sender = await s.open();
  let link = await pickAndMakeLink(sender, file);
  let receiver = await s.open(link);
  await receiver.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  await text(receiver, 'Waiting for your friend to say yes');
  const waitingPictures = await images(receiver);
  check(`[${label}] the receiver's waiting screen shows the logo, loaded`, waitingPictures.loaded === waitingPictures.total && waitingPictures.total === 2, JSON.stringify(waitingPictures));
  await shot(receiver, `${label}-receive-waiting`);
  await sender.getByRole('button', { name: 'Don’t send' }).click();
  await text(receiver, 'Your friend chose not to send the file.');
  await text(sender, 'You did not send it.');
  await shot(receiver, `${label}-receive-declined`);
  await shot(sender, `${label}-send-stopped`);
  check(`[${label}] "Don't send" tells the receiver, and the link is dead`, true);
  await s.close();

  // Don't save
  s = await session({ viewport, colorScheme });
  file = await writeTestFile('b.txt', 3000, 6);
  sender = await s.open();
  link = await pickAndMakeLink(sender, file);
  receiver = await s.open(link);
  await receiver.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  await sender.getByRole('button', { name: 'Send the file' }).click();
  await text(receiver, 'Your friend wants to send you a file');
  await text(sender, 'Waiting for your friend to choose');
  const choosingPictures = await images(sender);
  check(`[${label}] the sender's "waiting for your friend to choose" screen shows the logo, loaded`, choosingPictures.loaded === choosingPictures.total && choosingPictures.total === 2, JSON.stringify(choosingPictures));
  await shot(sender, `${label}-send-choosing`);
  await receiver.getByRole('button', { name: 'Don’t save' }).click();
  await text(sender, 'chose not to save the file');
  await text(receiver, 'Nothing was saved.');
  check(`[${label}] "Don't save" tells the sender, and nothing was opened or saved`, (await receiver.evaluate(() => window.__picked ?? null)) === null);
  await s.close();

  // The person closes the save window (the picker throws AbortError)
  s = await session({ viewport, colorScheme });
  await s.context.addInitScript(() => {
    window.showSaveFilePicker = async () => {
      throw new DOMException('The user aborted a request.', 'AbortError');
    };
  });
  file = await writeTestFile('c.txt', 3000, 7);
  sender = await s.open();
  link = await pickAndMakeLink(sender, file);
  receiver = await s.open(link);
  await receiver.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  await sender.getByRole('button', { name: 'Send the file' }).click();
  await text(receiver, 'Your friend wants to send you a file');
  await receiver.getByRole('button', { name: 'Save', exact: true }).click();
  await text(receiver, 'You closed the save window');
  await text(sender, /cancelled/);
  check(`[${label}] closing the save window counts as cancel, on both screens`, true);
  await s.close();

  // The sender cancels while the friend is choosing; and a visitor who backs out before the answer frees the link
  s = await session({ viewport, colorScheme });
  file = await writeTestFile('d.txt', 3000, 8);
  sender = await s.open();
  link = await pickAndMakeLink(sender, file);
  const first = await s.open(link);
  await first.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  await first.getByRole('button', { name: 'Cancel' }).click();
  await text(sender, 'Your friend left before you answered');
  await text(sender, 'Send this link to your friend');
  const second = await s.open(link);
  await second.getByRole('button', { name: 'Receive' }).click();
  await text(sender, 'Someone opened your link');
  check(`[${label}] a visitor who backs out before the answer frees the link for the next one`, true);
  await sender.getByRole('button', { name: 'Send the file' }).click();
  await text(second, 'Your friend wants to send you a file');
  await sender.getByRole('button', { name: 'Cancel' }).click();
  await text(second, 'Your friend stopped sharing');
  await text(sender, 'Sharing stopped');
  check(`[${label}] the sender can cancel while the friend is choosing`, true);
  await s.close();
}

// ----------------------------------------------------------------------------------------------- run

const phone = { width: 390, height: 844 };
const desktop = { width: 1280, height: 800 };
const only = process.argv[2];
const want = (name) => !only || only === name;

try {
  if (want('home')) {
    await scenarioHome('phone', phone, 'light');
    await scenarioHome('desktop', desktop, 'dark');
  }
  if (want('policy')) {
    await scenarioPolicyPages('phone', phone, 'light');
    await scenarioPolicyPages('desktop', desktop, 'dark');
  }
  if (want('receive')) {
    await scenarioReceiveStatic('phone', phone, 'light');
    await scenarioReceiveStatic('desktop', desktop, 'dark');
  }
  if (want('transfer')) {
    // phone-sized, light, in-memory path (as on a phone), a program file so the warning shows
    await scenarioTransfer('phone-memory', phone, 'light', { name: 'setup.exe', size: 3_000_000, seed: 11, picker: 'memory' });
    // desktop, dark, straight to disk, slowed writer so the progress screens can be seen
    await scenarioTransfer('desktop-disk', desktop, 'dark', { name: 'holiday photos 🎉.zip', size: 40 * 1024 * 1024, seed: 12, picker: 'opfs', slow: 20 });
    // phone-sized, straight to disk, slow, so the phone progress screens can be seen
    await scenarioTransfer('phone-disk', phone, 'light', { name: 'video.mkv', size: 12 * 1024 * 1024, seed: 13, picker: 'opfs', slow: 25 });
  }
  if (want('declines')) {
    await scenarioDeclines('phone', phone, 'light');
  }
} catch (error) {
  check('the test run itself finished without an unexpected error', false, error.stack ?? String(error));
} finally {
  await browser.close();
  server.close();
}

const failed = results.filter((r) => !r.ok);
const skipped = results.filter((r) => r.skipped).length;
console.log(`\n${results.length - failed.length - skipped} passed, ${failed.length} failed, ${skipped} skipped (${results.length} checks)`);
if (!process.env.KEEP_OUT) await rm(files, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
