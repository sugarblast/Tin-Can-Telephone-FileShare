// The screen a person sees after tapping "Make a link": the link, who is asking, progress, and the result.
// Phases come from the sender: starting, waiting, asking, choosing, sending, done, failed, ended.

import { logoImage } from '../brand.js';
import { createSender } from '../share/sender.js';
import { formatBytes, formatSpeed } from '../share/wire.js';
import { classes, h, primaryButton, progressBar, secondaryButton } from '../ui.js';
import { keepAwake } from '../wakelock.js';

const LIVE = ['starting', 'waiting', 'asking', 'choosing', 'sending'];
const FINISHED = ['done', 'failed', 'ended'];

export function createSendView({ file, onBack }) {
  const root = h('div', { class: 'space-y-5', 'aria-live': 'polite' });
  const releaseWake = keepAwake();
  let shownKey = null;
  let panel = null;
  let notice = null;

  const fileCard = h('div', { class: `${classes.card} flex items-center gap-3` }, h('span', { class: 'text-3xl', 'aria-hidden': 'true' }, '📄'), h('div', { class: 'min-w-0' }, h('p', { class: 'truncate font-semibold' }, file.name), h('p', { class: classes.muted }, formatBytes(file.size))));

  const sender = createSender({ file, name: file.name, mimeType: file.type, onChange });

  function onChange(state) {
    const key = `${state.phase}|${state.message}|${state.confirmed}`;
    if (key !== shownKey) {
      shownKey = key;
      notice = null;
      panel = build(state);
      root.replaceChildren(fileCard, panel.el);
    }
    panel.update?.(state);
    if (FINISHED.includes(state.phase)) releaseWake();
  }

  function card(...children) {
    return h('div', { class: `${classes.card} space-y-4` }, ...children);
  }

  const message = (state) => (state.message ? h('p', { class: classes.notice }, state.message) : null);

  function build(state) {
    switch (state.phase) {
      case 'starting':
        return { el: card(h('h2', { class: classes.heading }, 'Making your link…'), h('p', { class: classes.muted }, 'Contacting the free connection service. This takes a moment.'), secondaryButton('Cancel', () => sender.cancel())) };

      case 'waiting':
        return waiting(state);

      case 'asking':
        return {
          el: card(
            h('h2', { class: classes.heading }, 'Someone opened your link'),
            h('p', { class: 'text-lg font-semibold' }, state.agent),
            h('p', { class: classes.muted }, 'Only send the file if this is who you expect. Once you answer, the link stops working.'),
            h('div', { class: 'flex flex-col gap-3 sm:flex-row' }, primaryButton('Send the file', () => sender.allow()), secondaryButton('Don’t send', () => sender.deny())),
          ),
        };

      case 'choosing':
        return {
          el: card(
            h('h2', { class: classes.heading }, 'Waiting for your friend to choose'),
            h('p', { class: classes.muted }, 'They can see the file’s name and size, and decide whether to save it. Keep this page open.'),
            logoImage('h-auto w-40 max-w-full animate-pulse'),
            secondaryButton('Cancel', () => sender.cancel()),
          ),
        };

      case 'sending':
        return sending();

      case 'done':
        return {
          el: card(
            h('h2', { class: classes.heading }, state.confirmed ? '✅ Delivered' : 'Sent'),
            h('p', {}, state.confirmed ? 'Your friend has the file, saved on their device. The link no longer works.' : state.message),
            primaryButton('Send another file', onBack),
          ),
        };

      case 'ended':
        return { el: card(h('h2', { class: classes.heading }, 'Stopped'), h('p', {}, state.message), primaryButton('Start over', onBack)) };

      default:
        return {
          el: card(h('h2', { class: classes.heading }, 'That did not work'), h('p', { class: classes.error }, state.message || 'Something went wrong. Please try again.'), primaryButton('Start over', onBack)),
        };
    }
  }

  function waiting(state) {
    const input = h('input', { type: 'text', readonly: true, value: state.link, 'aria-label': 'Your link', class: 'w-full rounded-xl border border-stone-300 bg-stone-50 px-3 py-3 font-mono text-sm dark:border-stone-700 dark:bg-stone-950', onfocus: (event) => event.target.select() });
    const status = h('p', { class: classes.muted, role: 'status' });
    const copy = primaryButton('Copy link', async () => {
      try {
        await navigator.clipboard.writeText(state.link);
        status.textContent = 'Copied. Now send it to your friend.';
      } catch {
        input.focus();
        input.select();
        status.textContent = 'Press Ctrl+C (Cmd+C on a Mac) to copy the link.';
      }
    });
    const buttons = [copy];
    if (typeof navigator.share === 'function') {
      buttons.push(
        secondaryButton('Share…', async () => {
          try {
            await navigator.share({ title: 'A file for you', text: 'Open this link to receive a file straight from my device:', url: state.link });
          } catch {
            /* the person closed the share sheet */
          }
        }),
      );
    }
    return {
      el: card(
        h('h2', { class: classes.heading }, 'Send this link to your friend'),
        message(state),
        input,
        h('div', { class: 'flex flex-col gap-3 sm:flex-row' }, ...buttons),
        status,
        h('ul', { class: `${classes.muted} list-disc space-y-1 pl-5` }, h('li', {}, 'The link works once.'), h('li', {}, 'Keep this page open on this device until the file has arrived.'), h('li', {}, 'You will be asked before anything is sent.')),
        secondaryButton('Stop sharing', () => sender.cancel()),
      ),
    };
  }

  function sending() {
    const bar = progressBar('Sending');
    const numbers = h('p', { class: 'font-semibold' });
    const detail = h('p', { class: classes.muted });
    return {
      el: card(h('h2', { class: classes.heading }, 'Sending…'), bar.el, numbers, detail, h('p', { class: classes.notice }, 'Keep this page open on both devices.'), secondaryButton('Cancel', () => sender.cancel())),
      update(state) {
        const percent = bar.update(state.total ? state.sent / state.total : 0);
        numbers.textContent = `${percent}%`;
        detail.textContent = `${formatBytes(state.sent)} of ${formatBytes(state.total)}${state.speed > 0 ? ` · ${formatSpeed(state.speed)}` : ''}`;
      },
    };
  }

  sender.start();

  return {
    el: root,
    isBusy: () => LIVE.includes(sender.state.phase),
    destroy() {
      sender.cancel();
      releaseWake();
    },
  };
}
