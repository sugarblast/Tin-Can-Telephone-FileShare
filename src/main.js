// The hash router, and the frame around every screen (header and footer).
//   #/                  home: pick a file, make a link (the send screen replaces it in place)
//   #/receive/<id>      the screen a link opens. Static: it contacts nobody until the person taps Receive.

import './style.css';
import { logoImage, NAME } from './brand.js';
import { openDevDialog } from './dialogs/devInfo.js';
import { openDonateDialog } from './dialogs/donations.js';
import { h } from './ui.js';
import { createHomeView } from './views/home.js';
import { createReceiveView } from './views/receiveView.js';

const main = h('main', { id: 'main', class: 'mx-auto w-full max-w-xl flex-1 px-4 py-6' });
let view = null;
let shownUrl = location.pathname + location.search + location.hash;

function route() {
  const match = /^#\/receive\/([^/?#]*)$/.exec(location.hash);
  view?.destroy();
  view = match ? createReceiveView({ id: match[1] }) : createHomeView();
  main.replaceChildren(view.el);
  shownUrl = location.pathname + location.search + location.hash;
  window.scrollTo(0, 0);
}

// Moving to another screen would stop a transfer in progress, so ask first and stay where we were if the answer is no.
window.addEventListener('hashchange', () => {
  if (view?.isBusy?.() && !window.confirm('Leave this page? The transfer in progress will stop.')) {
    history.replaceState(null, '', shownUrl);
    return;
  }
  route();
});

// Closing the tab or the browser while a link is live or a file is moving: ask first.
window.addEventListener('beforeunload', (event) => {
  if (view?.isBusy?.()) {
    event.preventDefault();
    event.returnValue = '';
  }
});

const newTab = { target: '_blank', rel: 'noopener noreferrer' }; // so a transfer in progress is never interrupted
// Every footer item is at least 2rem tall so it is easy to tap. Dev info and Donations are buttons, not links: they open
// a small window on this page (no new tab, no navigation, nothing contacted until a link inside the window is clicked).
const footerItem = 'inline-flex min-h-8 items-center rounded-sm underline underline-offset-2 hover:text-stone-900 hover:no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 dark:hover:text-stone-100';
const devInfoButton = h('button', { type: 'button', class: `${footerItem} cursor-pointer`, 'aria-haspopup': 'dialog', onclick: () => openDevDialog() }, 'Dev info');
const donationsButton = h('button', { type: 'button', class: `${footerItem} cursor-pointer`, 'aria-haspopup': 'dialog', onclick: () => openDonateDialog() }, 'Donations');

document.getElementById('app').replaceChildren(
  h(
    'div',
    { class: 'flex min-h-screen flex-col' },
    h('header', { class: 'mx-auto w-full max-w-xl px-4 pt-6' }, h('a', { href: '#/', class: 'inline-flex items-center gap-2 text-lg font-bold no-underline' }, logoImage('h-8 w-auto'), NAME)),
    main,
    h(
      'footer',
      { class: 'mx-auto w-full max-w-xl px-4 pb-8 text-sm text-stone-600 dark:text-stone-400' },
      h('p', {}, 'Free. No account, no cookies, no tracking.'),
      h('div', { class: 'mt-1 flex flex-wrap items-center gap-x-6 gap-y-1' }, h('a', { href: './privacy.html', class: footerItem, ...newTab }, 'Privacy'), h('a', { href: './terms.html', class: footerItem, ...newTab }, 'Terms'), devInfoButton, donationsButton),
    ),
  ),
);

route();
