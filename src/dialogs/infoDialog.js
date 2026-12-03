// The small pop-up window shared by "Dev info" and "Donations" (opened from the footer).
//
// openInfoDialog({ key, title, content }) shows ONE native <dialog> with a title, a close button and the given nodes.
// showModal() makes the browser provide the dimmed backdrop, the keyboard focus trap, the Escape key, and putting focus
// back on the footer button when the window closes. Pressing the footer button twice keeps the one window.
// It closes with Escape, the X button, a click on the dimmed backdrop, or when the screen changes (hash route).

import { icon } from '../icons.js';
import { classes, h } from '../ui.js';

const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600';

export function openInfoDialog({ key, title, content }) {
  const existing = document.querySelector(`dialog[data-dialog="${key}"]`);
  if (existing?.open) return existing; // pressed twice: keep the one window
  existing?.remove();

  const dialog = h('dialog', {
    class: 'sheet m-auto rounded-2xl border border-stone-200 bg-white p-5 text-stone-900 shadow-xl backdrop:bg-black/50 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-100',
    'aria-labelledby': `${key}-title`,
    'data-dialog': key,
  });

  dialog.append(
    h(
      'div',
      { class: 'mb-3 flex items-center justify-between gap-4' },
      h('h2', { id: `${key}-title`, class: classes.heading }, title),
      h('button', { type: 'button', 'aria-label': 'Close', class: `inline-grid size-10 flex-none cursor-pointer place-items-center rounded-lg text-stone-700 hover:bg-stone-100 dark:text-stone-300 dark:hover:bg-stone-800 ${focusRing}`, onclick: () => dialog.close() }, icon('x')),
    ),
    ...content,
  );

  // A click on the dimmed backdrop closes the window. A click on the window's own padding also reports the dialog as
  // its target, so the position is checked too: only a click outside the window's box counts.
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    if (!inside) dialog.close();
  });

  // Moving to another screen (the browser's back button, a link) must not leave the window behind.
  const leave = () => dialog.close();
  window.addEventListener('hashchange', leave);
  dialog.addEventListener('close', () => {
    window.removeEventListener('hashchange', leave);
    dialog.remove();
  });

  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/**
 * A card that is one link to another site, opening in a new tab. A plain link: nothing is loaded from that site, and
 * nothing is contacted, until someone clicks it.
 */
export function linkCard({ id, label, handle, url, icon: iconName }) {
  return h(
    'a',
    {
      href: url,
      target: '_blank',
      rel: 'noopener noreferrer',
      'data-link': id,
      class: `link-card flex min-h-14 min-w-0 items-center gap-3.5 rounded-xl border border-stone-200 bg-stone-50 px-4 py-3 no-underline hover:-translate-y-px hover:border-amber-500 dark:border-stone-800 dark:bg-stone-950 ${focusRing}`,
    },
    icon(iconName, 'size-6'),
    h('span', { class: 'min-w-0 flex-1' }, h('span', { class: 'block font-medium' }, label), h('span', { class: 'block truncate text-sm text-stone-600 dark:text-stone-400' }, handle)),
    icon('external', 'size-4 text-stone-500'),
    h('span', { class: 'sr-only' }, '(opens in a new tab)'),
  );
}
