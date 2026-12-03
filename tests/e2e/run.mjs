// Real-browser tests: two Chrome pages with a REAL WebRTC data channel between them (only the PeerJS switchboard is
// faked, see tests/fakes/peerjs-browser.js). Run with:  npm run test:e2e
//
// What this proves: the screens work, the one-time link and approvals work in a browser, the bytes that arrive are
// identical (SHA-256) through both saving paths, nothing is contacted before a tap, the page's security policy is not
// violated, and the layout at phone and desktop widths. What it does not: see STATUS.md.

import { spawnSync } from 'node:child_process';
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
async function session({ viewport, colorScheme = 'light', picker = 'opfs', deviceScaleFactor }) {
  const context = await browser.newContext({ viewport, colorScheme, acceptDownloads: true, ...(deviceScaleFactor ? { deviceScaleFactor } : {}) });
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
  for (const [name, heading, date] of [['privacy.html', 'Privacy Policy', '30 November 2026'], ['terms.html', 'Terms', '30 November 2026']]) {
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

/** Do the cards and the picture card fill the open window's content exactly, with nothing wider than it? */
const fitOf = (page) => page.evaluate(() => {
  const d = document.querySelector('dialog[open]');
  const style = getComputedStyle(d);
  const box = d.getBoundingClientRect();
  const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
  const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
  const items = [...d.querySelectorAll('a, figure')].map((el) => el.getBoundingClientRect());
  return { ok: items.length > 0 && items.every((r) => Math.abs(r.left - left) < 1 && Math.abs(r.right - right) < 1) && d.scrollWidth <= d.clientWidth, left, right, items: items.map((r) => [Math.round(r.left), Math.round(r.right)]), scrollWidth: d.scrollWidth, clientWidth: d.clientWidth };
});

// "Dev info" and "Donations": the footer buttons and the two windows (src/dialogs). `scale` is the screen's pixel density.
const qrShots = [];
async function scenarioDialogs(label, viewport, colorScheme, scale) {
  const s = await session({ viewport, colorScheme, deviceScaleFactor: scale });
  const page = await s.open();
  await page.getByRole('heading', { name: 'Send a file straight to a friend' }).waitFor();
  const open = () => page.locator('dialog[open]').count();
  const total = () => page.locator('dialog').count();
  /** The window removes itself when its "close" event has run, which is a moment after the key or click: wait for that. */
  const gone = () => page.locator('dialog').waitFor({ state: 'detached', timeout: 3000 }).then(() => true, () => false);
  const footerButton = (name) => page.locator('footer').getByRole('button', { name, exact: true });
  const focused = () => page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body || el === document.documentElement) return 'page';
    if (el.tagName === 'DIALOG') return 'window';
    return el.dataset?.link ?? el.getAttribute('aria-label') ?? el.textContent;
  });

  // What Tin-Can's own card, footer text and body look like in this theme: the windows must use the same.
  const house = await page.evaluate(() => {
    const card = [...document.querySelectorAll('main section')].find((el) => el.className.includes('rounded-2xl') && el.className.includes('bg-white'));
    const style = getComputedStyle(card);
    return { bg: style.backgroundColor, border: style.borderTopColor, muted: getComputedStyle(document.querySelector('footer')).color, font: getComputedStyle(document.body).fontFamily };
  });

  // ---- the footer
  const footer = await page.evaluate(() => ({
    buttons: [...document.querySelectorAll('footer button')].map((b) => ({ text: b.textContent, type: b.type, popup: b.getAttribute('aria-haspopup'), height: b.getBoundingClientRect().height, underline: getComputedStyle(b).textDecorationLine })),
    links: [...document.querySelectorAll('footer a')].map((a) => ({ text: a.textContent, height: a.getBoundingClientRect().height })),
  }));
  check(`[${label}] the footer has two buttons, Dev info and Donations, that open a window (buttons, not links), underlined like the other footer items`, footer.buttons.length === 2 && footer.buttons[0].text === 'Dev info' && footer.buttons[1].text === 'Donations' && footer.buttons.every((b) => b.type === 'button' && b.popup === 'dialog' && b.underline.includes('underline')), JSON.stringify(footer));
  check(`[${label}] every footer button and link is at least 2rem tall (easy to tap)`, [...footer.buttons, ...footer.links].every((item) => item.height >= 31.9), JSON.stringify(footer));
  check(`[${label}] the footer does not scroll sideways`, !(await overflowing(page)));
  await shot(page, `${label}-footer`);

  // ---- Dev info
  const before = { requests: s.log.requests.length, signals: s.log.signals, registered: s.log.registered.length };
  await footerButton('Dev info').click();
  await page.locator('dialog[open]').waitFor();
  const dev = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    return {
      title: d.querySelector('h2').textContent,
      labelledBy: document.getElementById(d.getAttribute('aria-labelledby'))?.textContent,
      modal: d.matches(':modal'),
      intro: d.querySelector('p').textContent,
      section: d.querySelector('h3')?.textContent,
      close: d.querySelector('button')?.getAttribute('aria-label'),
      cards: [...d.querySelectorAll('a')].map((a) => ({ id: a.dataset.link, label: a.querySelectorAll('span span')[0]?.textContent, handle: a.querySelectorAll('span span')[1]?.textContent, href: a.getAttribute('href'), target: a.target, rel: a.rel, sr: a.querySelector('.sr-only')?.textContent })),
    };
  });
  const expectedDev = [
    ['linkedin', 'LinkedIn', 'in/samman-regmi', 'https://www.linkedin.com/in/samman-regmi/'],
    ['github', 'GitHub', 'sugarblast', 'https://github.com/sugarblast'],
    ['bookworm', 'Bookworm Ahoy', 'bookworm-1rt.pages.dev', 'https://bookworm-1rt.pages.dev/'],
    ['game-demo', 'Game demo', 'sugarblast.github.io/Game-demo', 'https://sugarblast.github.io/Game-demo/'],
  ];
  check(`[${label}] Dev info: a modal window titled "Dev info", labelled by its title, with the intro line, a Close button and an "Other projects" heading`, dev.title === 'Dev info' && dev.labelledBy === 'Dev info' && dev.modal && dev.intro === 'Tin-Can Telephone is built by Samman Regmi. You can find him here:' && dev.close === 'Close' && dev.section === 'Other projects', JSON.stringify(dev));
  check(`[${label}] Dev info: four cards in order (LinkedIn, GitHub, Bookworm Ahoy, Game demo) with the right names, handles and addresses`, JSON.stringify(dev.cards.map((c) => [c.id, c.label, c.handle, c.href])) === JSON.stringify(expectedDev), JSON.stringify(dev.cards));
  check(`[${label}] Dev info: every card opens in a new tab with rel="noopener noreferrer" and says so for screen readers`, dev.cards.every((c) => c.target === '_blank' && c.rel === 'noopener noreferrer' && c.sr === '(opens in a new tab)'), JSON.stringify(dev.cards));
  check(`[${label}] opening Dev info contacts nobody: no request at all, nothing sent to the switchboard`, s.log.requests.length === before.requests && s.log.signals === before.signals && s.log.registered.length === before.registered, s.log.requests.slice(before.requests).join(' '));

  const look = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const style = getComputedStyle(d);
    const card = d.querySelector('a');
    const box = d.getBoundingClientRect();
    return { bg: style.backgroundColor, border: style.borderTopColor, color: style.color, font: style.fontFamily, cardBg: getComputedStyle(card).backgroundColor, cardHeight: card.getBoundingClientRect().height, muted: getComputedStyle(d.querySelector('p')).color, box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width }, vw: innerWidth, vh: innerHeight };
  });
  check(`[${label}] the window uses Tin-Can's own card colours, border and font (same as the cards already on the page)`, look.bg === house.bg && look.border === house.border && look.font === house.font, `${JSON.stringify(look)} vs ${JSON.stringify(house)}`);
  check(`[${label}] the intro line uses Tin-Can's muted text colour`, look.muted === house.muted, `${look.muted} vs ${house.muted}`);
  check(`[${label}] the cards are not the same shade as the window (they use the page colour) and are at least 3.5rem tall`, look.cardBg !== look.bg && look.cardHeight >= 55.9, JSON.stringify(look));
  check(`[${label}] the window is centred, within the screen, and no wider than 26rem or the screen less 2rem`, Math.abs((look.box.left + look.box.right) / 2 - look.vw / 2) <= 1 && look.box.left >= 15 && look.box.right <= look.vw - 15 && look.box.width <= Math.min(416, look.vw - 32) + 1, JSON.stringify(look.box));
  const fit = await fitOf(page);
  check(`[${label}] Dev info: every card is as wide as the window's content and nothing pushes out of it (long addresses are cut short)`, fit.ok, JSON.stringify(fit));
  await shot(page, `${label}-devinfo`);

  // keyboard: focus starts inside the window, Tab visits every card and the close button and never leaves the window
  const visited = [];
  let leftWindow = false;
  for (let i = 0; i < 7; i++) {
    visited.push(await focused());
    // Tab past the last card may go to the browser's own address bar (the page then has no focused element) or to the
    // window itself (a window that scrolls can be focused); it must never land on anything behind the window.
    leftWindow ||= await page.evaluate(() => {
      const el = document.activeElement;
      return Boolean(el) && el !== document.body && el !== document.documentElement && !document.querySelector('dialog[open]').contains(el);
    });
    await page.keyboard.press('Tab');
  }
  check(`[${label}] Dev info keyboard: Tab reaches Close and all four cards, and never lands on anything behind the window`, !leftWindow && ['Close', 'linkedin', 'github', 'bookworm', 'game-demo'].every((name) => visited.includes(name)), visited.join(' > '));
  await page.keyboard.press('Tab');
  const ring = await page.evaluate(() => {
    const style = getComputedStyle(document.activeElement);
    return { style: style.outlineStyle, width: style.outlineWidth, offset: style.outlineOffset, name: document.activeElement.dataset.link ?? document.activeElement.getAttribute('aria-label') };
  });
  check(`[${label}] a card focused by keyboard shows Tin-Can's focus ring (2px solid outline)`, ring.style === 'solid' && ring.width === '2px', JSON.stringify(ring));
  const ringColour = await page.evaluate(() => ({ outline: getComputedStyle(document.activeElement).outlineColor, text: getComputedStyle(document.activeElement).color }));
  check(`[${label}] the focus ring is already the accent colour at once (not the text colour, not fading in)`, ringColour.outline !== ringColour.text, JSON.stringify(ringColour));
  await shot(page, `${label}-devinfo-focus`);
  await page.locator('a[data-link=github]').hover();
  await page.waitForTimeout(300); // the border colour fades in
  const hover = await page.evaluate(() => ({ hovered: getComputedStyle(document.querySelector('a[data-link=github]')).borderTopColor, plain: getComputedStyle(document.querySelector('a[data-link=bookworm]')).borderTopColor }));
  check(`[${label}] hovering a card changes its border to the accent colour`, hover.hovered !== hover.plain, JSON.stringify(hover));
  await shot(page, `${label}-devinfo-hover`);

  // ---- closing: Escape (focus goes back to the footer button), the X, the backdrop, the padding (does not close), pressing twice, changing screen
  await page.keyboard.press('Escape');
  const closedByEscape = await gone();
  check(`[${label}] Escape closes the window, removes it from the page, and puts focus back on the Dev info button`, closedByEscape && (await focused()) === 'Dev info', `gone ${closedByEscape}, focus on ${await focused()}`);
  await footerButton('Dev info').focus();
  await page.keyboard.press('Enter');
  check(`[${label}] Enter on the focused Dev info button opens the window`, (await open()) === 1);
  await page.evaluate(() => document.querySelectorAll('footer button')[0].click());
  check(`[${label}] pressing Dev info again keeps the one window (never two)`, (await total()) === 1);
  await page.getByRole('button', { name: 'Close' }).click();
  check(`[${label}] the X button closes it`, await gone());
  await footerButton('Dev info').click();
  const padding = await page.evaluate(() => {
    const box = document.querySelector('dialog[open]').getBoundingClientRect();
    return { x: box.left + 4, y: box.top + 4 };
  });
  await page.mouse.click(padding.x, padding.y);
  check(`[${label}] a click on the window's own padding does not close it`, (await open()) === 1);
  await page.mouse.click(2, 2);
  check(`[${label}] a click on the dimmed backdrop closes it`, await gone());
  await footerButton('Dev info').click();
  await page.evaluate(() => { location.hash = '#/receive/tc-aaaaaaaaaaaaaaaaaaaa'; });
  await page.getByText('Nothing has been contacted yet.').waitFor();
  check(`[${label}] changing screen with the window open closes it (no window left behind)`, await gone());
  await page.evaluate(() => { location.hash = '#/'; });
  await page.getByRole('heading', { name: 'Send a file straight to a friend' }).waitFor();

  // ---- Donations
  const beforeDonate = s.log.requests.length;
  await footerButton('Donations').click();
  await page.locator('dialog[open]').waitFor();
  await page.locator('dialog[open] img').evaluate((img) => img.decode());
  const don = await page.evaluate(() => {
    const d = document.querySelector('dialog[open]');
    const img = d.querySelector('img');
    const figure = d.querySelector('figure');
    const wrap = img.parentElement;
    const rect = img.getBoundingClientRect();
    const card = (id) => { const a = d.querySelector(`a[data-link=${id}]`); return a && { label: a.querySelectorAll('span span')[0]?.textContent, handle: a.querySelectorAll('span span')[1]?.textContent, href: a.getAttribute('href'), target: a.target, rel: a.rel, sr: a.querySelector('.sr-only')?.textContent }; };
    return {
      title: d.querySelector('h2').textContent,
      labelledBy: document.getElementById(d.getAttribute('aria-labelledby'))?.textContent,
      intro: d.querySelector('p').textContent,
      order: [...d.querySelectorAll('[data-link]')].map((e) => e.dataset.link),
      paypal: card('paypal'),
      venmo: card('venmo'),
      caption: d.querySelector('figcaption').textContent,
      img: { src: img.getAttribute('src'), alt: img.alt, width: img.getAttribute('width'), height: img.getAttribute('height'), naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, w: rect.width, h: rect.height, rendering: getComputedStyle(img).imageRendering, bg: getComputedStyle(img).backgroundColor, wrapBg: getComputedStyle(wrap).backgroundColor, wrapPadding: getComputedStyle(wrap).paddingLeft, figureBg: getComputedStyle(figure).backgroundColor },
    };
  });
  check(`[${label}] Donations: a window titled "Donations", labelled by its title, with the intro text`, don.title === 'Donations' && don.labelledBy === 'Donations' && don.intro === 'Tin-Can Telephone is free to use. If you would like to help keep it going, you can chip in with any of these. It is entirely optional, and thank you.', JSON.stringify(don));
  check(`[${label}] Donations: PayPal, then the Zelle code, then Venmo`, JSON.stringify(don.order) === JSON.stringify(['paypal', 'zelle', 'venmo']), don.order.join(','));
  check(`[${label}] Donations: PayPal and Venmo are the right links, in a new tab with rel="noopener noreferrer"`, JSON.stringify([don.paypal?.label, don.paypal?.handle, don.paypal?.href, don.venmo?.label, don.venmo?.handle, don.venmo?.href]) === JSON.stringify(['PayPal', 'paypal.me/SammanRegmi', 'https://paypal.me/SammanRegmi', 'Venmo', '@Samman-Regmi', 'https://venmo.com/u/Samman-Regmi']) && [don.paypal, don.venmo].every((c) => c.target === '_blank' && c.rel === 'noopener noreferrer' && c.sr === '(opens in a new tab)'), JSON.stringify([don.paypal, don.venmo]));
  check(`[${label}] Donations: the Zelle picture is this site's own file, loaded, 505 x 628, not stretched, with its alt text and caption`, don.img.src === './zelle-qr.png' && don.img.alt === 'Zelle QR code' && don.img.width === '505' && don.img.height === '628' && don.img.naturalWidth === 505 && don.img.naturalHeight === 628 && Math.abs(don.img.w / don.img.h - 505 / 628) < 0.005 && don.img.w <= 224.5 && don.caption === 'Zelle: scan this code with your bank’s app.', JSON.stringify(don.img));
  check(`[${label}] Donations: the code sits on a plain white square with a margin, and is drawn with sharp squares (pixelated)`, don.img.bg === 'rgb(255, 255, 255)' && don.img.wrapBg === 'rgb(255, 255, 255)' && parseFloat(don.img.wrapPadding) >= 12 && don.img.rendering === 'pixelated', JSON.stringify(don.img));
  const donateRequests = s.log.requests.slice(beforeDonate);
  check(`[${label}] opening Donations loads only the Zelle picture from this site, and contacts no payment service`, donateRequests.length === 1 && donateRequests[0] === `${base}zelle-qr.png` && s.log.signals === before.signals, donateRequests.join(' '));
  const keys = [];
  for (let i = 0; i < 5; i++) {
    keys.push(await focused());
    await page.keyboard.press('Tab');
  }
  check(`[${label}] Donations keyboard: Tab reaches Close, PayPal and Venmo (the picture is not a stop)`, ['Close', 'paypal', 'venmo'].every((name) => keys.includes(name)) && !keys.includes('zelle'), keys.join(' > '));
  const donateFit = await fitOf(page);
  check(`[${label}] Donations: the two links and the Zelle card are as wide as the window's content and nothing pushes out of it`, donateFit.ok, JSON.stringify(donateFit));
  await shot(page, `${label}-donations`);
  await mkdir(join(out, 'qr'), { recursive: true });
  await page.locator('dialog[open] figure').screenshot({ path: join(out, 'qr', `${label}-x${scale}-${colorScheme}.png`) });
  qrShots.push(join(out, 'qr', `${label}-x${scale}-${colorScheme}.png`));

  // a short screen: the window scrolls inside itself and stays on the screen
  await page.setViewportSize({ width: viewport.width, height: 320 });
  const short = await page.evaluate(async () => {
    const d = document.querySelector('dialog[open]');
    d.scrollTop = d.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 50));
    const box = d.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, vh: innerHeight, scrolls: d.scrollHeight > d.clientHeight, scrolled: d.scrollTop > 0, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });
  check(`[${label}] on a short screen (320 px tall) the Donations window stays on the screen and scrolls inside itself`, short.top >= 0 && short.bottom <= short.vh && short.scrolls && short.scrolled && !short.sideways, JSON.stringify(short));
  await shot(page, `${label}-donations-short`);
  await page.setViewportSize(viewport);
  await page.keyboard.press('Escape');
  const donationsGone = await gone();
  check(`[${label}] Escape closes Donations and focus goes back to the Donations button`, donationsGone && (await focused()) === 'Donations', `gone ${donationsGone}, focus on ${await focused()}`);

  check(`[${label}] no security-policy violations and no console errors with the windows`, s.log.problems.length === 0 && (await page.evaluate(() => window.__csp.length)) === 0, s.log.problems.join(' | '));
  check(`[${label}] nothing outside this site was requested at any point`, s.log.requests.every((url) => url.startsWith(base)), s.log.requests.filter((url) => !url.startsWith(base)).join(' '));
  await s.close();
}

/** Reads every saved picture of the QR code with OpenCV (tests/e2e/decode-qr.py) and compares with the original file. */
function decodeQrShots() {
  const files = [join(root, 'public/zelle-qr.png'), ...qrShots];
  const run = spawnSync('python3', ['-I', join(root, 'tests/e2e/decode-qr.py'), ...files], { encoding: 'utf8' });
  let decoded;
  try {
    decoded = JSON.parse(run.stdout);
  } catch {
    return skip('the Zelle code on the screen can be scanned', `python3 was not available to run the reader (${run.error?.message ?? run.stderr})`);
  }
  if (decoded.error) return skip('the Zelle code on the screen can be scanned', decoded.error);
  const original = decoded[files[0]];
  check('the supplied Zelle picture itself can be read as a QR code', Boolean(original), 'the reader could not read public/zelle-qr.png');
  for (const file of qrShots) check(`the Zelle code, as drawn on the screen (${file.split('/').pop()}), reads as the same code as the original`, original && decoded[file] === original, `got ${decoded[file] ? `${decoded[file].length} characters, different` : 'nothing'}`);
  console.log(`      (reader result: ${original ? `${original.length} characters, starts with ${original.slice(0, 40).replace(/[?&=].*$/, '')}…` : 'nothing'})`);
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
  if (want('dialogs')) {
    await scenarioDialogs('phone', phone, 'light', 2);
    await scenarioDialogs('desktop', desktop, 'dark', 1);
    await scenarioDialogs('narrow', { width: 320, height: 640 }, 'dark', 3);
    decodeQrShots();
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
