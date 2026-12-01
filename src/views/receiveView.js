// The screen a link opens. It is a static page: it contacts nobody until the person taps Receive (so a chat app's
// link preview can never use up a one-time link).
// Phases come from the receiver: ready, connecting, waiting, choosing, receiving, saving, done, declined, failed, ended.

import { logoImage } from '../brand.js';
import { LINK_ID } from '../share/config.js';
import { createReceiver } from '../share/receiver.js';
import { formatBytes, formatSpeed } from '../share/wire.js';
import { classes, h, primaryButton, progressBar, secondaryButton } from '../ui.js';
import { keepAwake } from '../wakelock.js';

const LIVE = ['connecting', 'waiting', 'choosing', 'receiving', 'saving'];

export function createReceiveView({ id }) {
  const root = h('div', { class: 'space-y-5', 'aria-live': 'polite' });
  let releaseWake = null;
  let shownKey = null;
  let panel = null;
  let receiver = null;
  let latest = null;

  const card = (...children) => h('div', { class: `${classes.card} space-y-4` }, ...children);
  const homeLink = () => h('a', { href: '#/', class: `${classes.secondary} no-underline` }, 'Send a file instead');

  if (!LINK_ID.test(id)) {
    root.append(card(h('h2', { class: classes.heading }, 'This link does not look right'), h('p', {}, 'It may have been cut short when it was copied. Ask your friend to send it again.'), homeLink()));
    return { el: root, isBusy: () => false, destroy() {} };
  }

  function tap() {
    releaseWake = keepAwake();
    receiver = createReceiver({ peerId: id, onChange });
    receiver.start();
  }

  function onChange(state) {
    latest = state;
    const key = `${state.phase}|${state.message}|${state.picking}`;
    if (key !== shownKey) {
      shownKey = key;
      panel = build(state);
      root.replaceChildren(panel.el);
    }
    panel.update?.(state);
    if (['done', 'declined', 'failed', 'ended'].includes(state.phase)) releaseWake?.();
  }

  function build(state) {
    switch (state.phase) {
      case 'connecting':
        return { el: card(h('h2', { class: classes.heading }, 'Connecting to your friend…'), h('p', { class: classes.muted }, 'This can take up to half a minute.'), secondaryButton('Cancel', () => receiver.cancel())) };

      case 'waiting':
        return {
          el: card(
            h('h2', { class: classes.heading }, 'Waiting for your friend to say yes…'),
            h('p', { class: classes.muted }, 'They can see what kind of device you are using, and will choose whether to send the file.'),
            logoImage('h-auto w-40 max-w-full animate-pulse'),
            secondaryButton('Cancel', () => receiver.cancel()),
          ),
        };

      case 'choosing':
        return choosing(state);

      case 'receiving':
        return receiving();

      case 'saving':
        return { el: card(h('h2', { class: classes.heading }, 'Saving…'), h('p', { class: classes.muted }, 'Almost done. Keep this page open.')) };

      case 'done':
        return done(state);

      case 'declined':
        return { el: card(h('h2', { class: classes.heading }, 'Not sent'), h('p', {}, state.message), homeLink()) };

      case 'ended':
        return { el: card(h('h2', { class: classes.heading }, 'Stopped'), h('p', {}, state.message), homeLink()) };

      default:
        return { el: card(h('h2', { class: classes.heading }, 'That did not work'), h('p', { class: classes.error }, state.message || 'Something went wrong. Please try again.'), homeLink()) };
    }
  }

  function choosing(state) {
    const meta = state.meta;
    const details = h(
      'dl',
      { class: 'space-y-2' },
      // The name is the sender's text: shown as text only, never opened, run or turned into markup.
      h('div', {}, h('dt', { class: classes.muted }, 'File name'), h('dd', { class: 'break-all text-lg font-semibold' }, meta.name)),
      h('div', {}, h('dt', { class: classes.muted }, 'Size'), h('dd', { class: 'font-semibold' }, formatBytes(meta.size))),
      meta.mimeType ? h('div', {}, h('dt', { class: classes.muted }, 'Type (as claimed by your friend’s device)'), h('dd', { class: 'break-all' }, meta.mimeType)) : null,
    );
    return {
      el: card(
        h('h2', { class: classes.heading }, state.picking ? 'Choose where to save it' : 'Your friend wants to send you a file'),
        details,
        meta.risky ? h('p', { class: classes.warning, role: 'alert' }, '⚠️ This looks like a program or a script. It can harm your device if it is run. Only save it if you know and trust the person who sent it, and do not open it unless you are sure.') : null,
        state.picking
          ? h('p', { class: classes.muted }, 'A window to pick the place to save the file is open. If you do not see it, look behind this page.')
          : h('div', { class: 'flex flex-col gap-3 sm:flex-row' }, primaryButton('Save', () => receiver.save()), secondaryButton('Don’t save', () => receiver.decline())),
        h('p', { class: classes.muted }, 'Nothing is saved until you choose.'),
      ),
    };
  }

  function receiving() {
    const bar = progressBar('Receiving');
    const numbers = h('p', { class: 'font-semibold' });
    const detail = h('p', { class: classes.muted });
    return {
      el: card(h('h2', { class: classes.heading }, 'Receiving…'), bar.el, numbers, detail, h('p', { class: classes.notice }, 'Keep this page open and your screen on until it is done.'), secondaryButton('Cancel', () => receiver.cancel())),
      update(state) {
        const percent = bar.update(state.total ? state.received / state.total : 0);
        numbers.textContent = `${percent}%`;
        detail.textContent = `${formatBytes(state.received)} of ${formatBytes(state.total)}${state.speed > 0 ? ` · ${formatSpeed(state.speed)}` : ''}`;
      },
    };
  }

  function done(state) {
    const result = state.result;
    return {
      el: card(
        h('h2', { class: classes.heading }, '✅ Saved'),
        h('p', { class: 'break-all font-semibold' }, result?.name ?? state.meta?.name ?? ''),
        h('p', { class: classes.muted }, result?.kind === 'memory' ? 'Your browser put the file in your downloads.' : 'The file is saved where you chose.'),
        result?.saveAgain ? secondaryButton('Did it not start? Save it again', () => result.saveAgain()) : null,
        h('p', { class: classes.muted }, 'The link has been used up. Never open a file you do not trust.'),
        homeLink(),
      ),
    };
  }

  // Before the tap: nothing has been contacted.
  panel = {
    el: card(
      h('h2', { class: classes.heading }, 'Someone wants to send you a file'),
      h('p', { class: 'font-semibold' }, 'Nothing has been contacted yet.'),
      h('p', { class: classes.muted }, 'When you tap Receive, your device connects straight to your friend’s device. Your friend will see what kind of device you are using, and then choose whether to send. You choose whether to save.'),
      primaryButton('Receive', tap, { class: `${classes.primary} w-full` }),
      h('p', { class: classes.muted }, 'Both devices must be online at the same time. Some networks (mobile data, work or school Wi-Fi) cannot connect directly.'),
    ),
  };
  root.append(panel.el);

  return {
    el: root,
    isBusy: () => LIVE.includes(latest?.phase),
    destroy() {
      receiver?.cancel();
      latest?.result?.release?.();
      releaseWake?.();
    },
  };
}
