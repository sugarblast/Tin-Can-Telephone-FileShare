// "Donations" window, opened from the footer, next to "Dev info".
//
// Tin-Can Telephone is free; this is only a place to say thanks. PayPal and Venmo are plain links that open in a new
// tab, and the Zelle code is a picture served from this site (public/zelle-qr.png), so nothing is contacted until
// someone clicks a link. The site never sees or stores any payment details.
// To change an address, edit DONATE below (and replace public/zelle-qr.png for Zelle: the same picture, never redrawn).

import { h } from '../ui.js';
import { linkCard, openInfoDialog } from './infoDialog.js';

const DONATE = {
  paypal: { id: 'paypal', label: 'PayPal', handle: 'paypal.me/SammanRegmi', url: 'https://paypal.me/SammanRegmi', icon: 'wallet' },
  venmo: { id: 'venmo', label: 'Venmo', handle: '@Samman-Regmi', url: 'https://venmo.com/u/Samman-Regmi', icon: 'wallet' },
  zelleImage: './zelle-qr.png',
};

export function openDonateDialog() {
  return openInfoDialog({
    key: 'donations',
    title: 'Donations',
    content: [
      h('p', { class: 'mb-4 text-stone-600 dark:text-stone-400' }, 'Tin-Can Telephone is free to use. If you would like to help keep it going, you can chip in with any of these. It is entirely optional, and thank you.'),
      h(
        'div',
        { class: 'grid grid-cols-1 gap-3' },
        linkCard(DONATE.paypal),
        h(
          'figure',
          { class: 'grid justify-items-center rounded-xl border border-stone-200 bg-stone-50 p-4 dark:border-stone-800 dark:bg-stone-950', 'data-link': 'zelle' },
          // The code always sits on a plain white square with a margin, in every theme: a phone camera or a banking app
          // cannot scan it from a dark surround.
          h('div', { class: 'rounded-lg bg-white p-4' }, h('img', { class: 'zelle-qr', src: DONATE.zelleImage, alt: 'Zelle QR code', width: '505', height: '628', decoding: 'async' })),
          h('figcaption', { class: 'mt-3 text-center text-sm text-stone-600 dark:text-stone-400' }, 'Zelle: scan this code with your bank’s app.'),
        ),
        linkCard(DONATE.venmo),
      ),
    ],
  });
}
