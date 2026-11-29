// The hash router, and the frame around every screen (header and footer).
//   #/                  home: pick a file, make a link (the send screen replaces it in place)
//   #/receive/<id>      the screen a link opens. Static: it contacts nobody until the person taps Receive.

import './style.css';
import { LOGO, NAME } from './brand.js';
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
const footerLink = 'underline underline-offset-2 hover:no-underline';

document.getElementById('app').replaceChildren(
  h(
    'div',
    { class: 'flex min-h-screen flex-col' },
    h('header', { class: 'mx-auto w-full max-w-xl px-4 pt-6' }, h('a', { href: '#/', class: 'inline-flex items-center gap-2 text-lg font-bold no-underline' }, h('span', { 'aria-hidden': 'true', class: 'text-2xl' }, LOGO), NAME)),
    main,
    h('footer', { class: 'mx-auto w-full max-w-xl px-4 pb-8 text-sm text-stone-600 dark:text-stone-400' }, h('p', {}, 'Free. No account, no cookies, no tracking. ', h('a', { href: './privacy.html', class: footerLink, ...newTab }, 'Privacy'), ' · ', h('a', { href: './terms.html', class: footerLink, ...newTab }, 'Terms'))),
  ),
);

route();
