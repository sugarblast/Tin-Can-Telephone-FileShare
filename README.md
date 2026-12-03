# Tin-Can Telephone

A free website that sends a file **straight from one browser to another**, like two tin cans and a string. No account, no upload to a server, no tracking.

The two devices are the cans. The direct connection (WebRTC) is the string. A free public "switchboard" (the PeerJS service) only helps the two cans find each other, then steps out of the way.

> **Read `STATUS.md` first.** It says exactly what has been tested and what has not.

## Run it

Needs Node 22.13 or newer.

```bash
npm install
npm run dev          # local site
npm run build        # makes dist/ (the static site)
npm test             # 126 checks in plain Node (protocol, hostile peers, saving, CSP, pages)
npx playwright install chromium   # once, for the next command
npm run test:e2e     # real Chrome, two pages, real WebRTC channel (about 5 minutes)
```

Deploying is up to you (it is a static site: build command `npm run build`, output folder `dist`, `NODE_VERSION=22`, leave Cloudflare Web Analytics off). `npm install` will create `package-lock.json`; commit it.

## The rules (what makes the privacy promise true)

1. **No backend of our own.** Static files only.
2. **No cookies, no analytics, no ads, no third-party fonts or scripts.** PeerJS is bundled from npm and loaded only when someone taps Send or Receive.
3. **Nothing is contacted until a person taps.** Opening the home page or a link contacts no one, so a chat app's link preview can never use up a one-time link.
4. **Trust nothing the other side sends.** Sizes, chunk numbers, chunk lengths, names and labels are all checked (`src/share/wire.js`, `receiver.js`).
5. **One transfer per link, and the sender approves each one.**
6. **Never open, run or display a received file.** Names are shown as text only.
7. **Strict Content Security Policy**, built at build time (`build/csp.js`): scripts and styles only from the site, connections only to `https://0.peerjs.com` and `wss://0.peerjs.com`.
8. **No relay server.** Only Google's public STUN server is listed (`src/share/config.js`). If a relay (TURN) is ever added, the privacy page must say so.
9. **Privacy and Terms pages** with a "Last updated" date. Update the pages and the date (both files) whenever the site stores something new, contacts a new service, or links to one in a new way. (The Donations window is already covered in both pages; the date is 30 November 2026.)
10. **Plain-language errors and honest claims.** Say "straight from one device to the other". Never say "anonymous", "untraceable" or "100% secure".

`tests/unit/site.test.js` checks several of these automatically (no storage, no outside calls, no `innerHTML`, PeerJS only imported dynamically in `peer.js`, the CSP, the headers).

## How a transfer works

```
sender                         PeerJS switchboard                  receiver
  | make id "tc-" + 20 chars          |                                |
  | show link  <site>#/receive/<id>   |        person taps Receive     |
  |<============== direct, encrypted data channel ====================>|
  |<- hello {v, agent}                                                 |
  | person taps Send                                                   |
  |-> metadata {v, name, size, mimeType, totalChunks}                  |
  |                person sees name/size/type (+ warning), taps Save   |
  |<- ready                                                            |
  |-> chunk 0, 1, 2 ...      <- ack {received} about every 4 MB        |
  |-> complete                                                         |
  |<- stored                                                           |
```

Other messages: `reject {reason}` (cannot take it, or "Don't save"), `failed {reason}`, `cancel`, `denied`, `busy`. Control messages are JSON under 100,000 characters. A chunk is a 4-byte big-endian number followed by up to 64 KB.

| Setting | Value |
| --- | --- |
| Chunk size | 64 KB (each chunk must be exactly this size, except the last) |
| Pause sending above / resume at | 8 MB / 1 MB waiting in the data channel |
| Receiver reports progress | `ack` about every 4 MB **written** |
| Sender stops when unreported data exceeds | 32 MB (and the receiver refuses a sender that runs further ahead) |
| In-memory size limit (phones, Firefox, Safari) | 100 MB |
| Limit where the browser can save straight to disk | none (the format allows about 281 TB) |
| PeerJS service / direct connection | 15 s / 30 s |
| Hello from a new visitor | 10 s, then the link is freed |
| Nothing moving | 25 s, both sides |
| Person choosing Save | 2 min (the sender waits 30 s longer) |
| Waiting for `stored` after `complete` | 30 s, then "sent, not confirmed" |

All times are in `TIMING` in `src/share/config.js`.

## Decisions taken (guide section 3)

D1 one file per link · D2 no limit when saving to disk, 100 MB in memory · D3 no relay · D4 receiver confirms before saving · D5 "I have the right to send this file" checkbox · D6 QR code later (v1.1) · D7 PeerJS risk accepted, all PeerJS code is in `src/share/peer.js` · D8 name "Tin-Can Telephone" with the supplied logo (`public/logo.webp`) · D9 warning for program and script file endings · D10 Cloudflare Pages from GitHub (you deploy).

## Things to fill in

- **Logo (done):** the supplied picture is `public/logo.webp` (shown in the header, on the home page and on the two waiting screens). The tab icon `public/favicon.png` is a square crop of the same artwork (the left can and the start of the string), because the whole logo is too wide to read at 16 px; the iPhone icon `public/apple-touch-icon.png` has the whole logo. To change any of them, replace the file, same name. A dedicated square icon from your designer would be better for the tab.
- **Dev info and Donations windows (footer buttons):** the addresses are two constants, `DEVELOPER` in `src/dialogs/devInfo.js` and `DONATE` in `src/dialogs/donations.js`. Still to confirm: Bookworm Ahoy's final web address (it is `bookworm-1rt.pages.dev`, the address used for testing) and whether the Game demo card should be renamed. To change the Zelle account, replace `public/zelle-qr.png` (keep the 505 x 628 size or change `width` and `height` in `donations.js`; a test checks they match). The Zelle code is shown exactly as supplied, on a white square, and must never be redrawn, recompressed or resized.
- **Contact details:** the Terms and Privacy pages have no contact address. Add one if you want people to be able to reach you.
- **Legal review:** both pages are plain-language drafts, not legal advice. Have them looked at before you promote the site.
- Domain and repo name: not needed by the code (relative paths everywhere).

## Where things are

```
src/main.js            hash router, header and footer
src/views/             home.js (pick a file) · sendView.js · receiveView.js
src/share/             config · errors · peer (the only PeerJS file) · wire · sender · receiver · sink
src/dialogs/           infoDialog (the shared pop-up and link card) · devInfo · donations
src/icons.js           small outline icons, built element by element (no innerHTML)
src/ui.js              tiny DOM helper (text only, never markup)
src/brand.js           name, and logoImage() (the one place the logo picture is made)
public/                privacy.html · terms.html · _headers · logo.webp · favicon.png · apple-touch-icon.png · zelle-qr.png
build/csp.js           the Content-Security-Policy, injected into index.html at build time
tests/unit/            plain-Node tests (use tests/fakes/peerjs.js, an in-memory stand-in)
tests/e2e/             real-Chrome tests (use tests/fakes/peerjs-browser.js, real WebRTC, fake switchboard)
```

## What changed from the Bookworm code in the guide

Beyond what the guide's steps asked for (memos and books removed, new limits, acks, sink, receiver confirmation):

- Chunks are checked for **exact size**, not just "not too big".
- The receiver refuses a sender that runs further ahead than the flow-control window.
- `safeName` also replaces characters Windows refuses (`< > : " | ? *`), strips trailing dots and spaces, and returns an empty name for names made only of dots.
- A visitor who taps **Cancel** (not only one who closes the page) before the sender answers now frees the link, as the link rules say. The Bookworm code ended the sender's link instead.
- After `complete`, the waiting-for-`stored` timer works (it could never fire in the first version of this port; a test caught it), and the receiver sends an `ack` every 5 s while a large file is being closed so the sender does not give up.
- The memory path always saves with a plain binary type, never the type the sender claimed, and the done screen offers "Save it again" (some browsers only start a download from a tap).
- Sender and receiver take a `timing` option so tests can shorten the waiting times.
