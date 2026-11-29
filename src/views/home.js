// The home screen: pick a file, confirm you may send it, make a link. Then the send screen takes over.

import { LOGO_STRING } from '../brand.js';
import { formatBytes } from '../share/wire.js';
import { classes, h, primaryButton, secondaryButton } from '../ui.js';
import { createSendView } from './sendView.js';

export function createHomeView() {
  const root = h('div', { class: 'space-y-6' });
  let sendView = null;

  function showPicker() {
    sendView?.destroy();
    sendView = null;
    let file = null;
    let allowed = false;

    const error = h('p', { class: classes.error, role: 'alert', hidden: true });
    const chosen = h('div', { class: 'hidden items-center gap-3' });
    const makeLink = primaryButton('Make a link', () => {
      if (!file || !allowed) return;
      sendView = createSendView({ file, onBack: showPicker });
      root.replaceChildren(sendView.el);
    }, { disabled: true, class: `${classes.primary} w-full` });
    const refresh = () => {
      makeLink.disabled = !(file && allowed);
    };
    const fail = (text) => {
      error.textContent = text;
      error.hidden = false;
    };
    const choose = (list, entry) => {
      error.hidden = true;
      if (entry?.isDirectory) return fail('That is a folder. Put its files in a zip file first, or pick a single file.');
      if (!list || list.length === 0) return undefined;
      if (list.length > 1) return fail('Tin-Can Telephone sends one file at a time. Pick one file, or put several in a zip file.');
      const picked = list[0];
      if (picked.size === 0) return fail('That file is empty, so there is nothing to send.');
      file = picked;
      showChosen();
      refresh();
      return undefined;
    };
    function showChosen() {
      chosen.replaceChildren(h('span', { class: 'text-3xl', 'aria-hidden': 'true' }, '📄'), h('div', { class: 'min-w-0 flex-1' }, h('p', { class: 'truncate font-semibold' }, file.name), h('p', { class: classes.muted }, formatBytes(file.size))));
      chosen.className = 'flex items-center gap-3';
    }

    const input = h('input', { type: 'file', class: 'sr-only', id: 'file-input', onchange: (event) => {
      choose(event.target.files);
      event.target.value = ''; // so picking the same file again still counts
    } });
    const idle = 'border-stone-300 bg-white dark:border-stone-700 dark:bg-stone-900';
    const hover = 'border-amber-500 bg-amber-50 dark:border-amber-500 dark:bg-stone-800';
    const zone = h(
      'label',
      {
        for: 'file-input',
        class: `flex cursor-pointer flex-col items-center gap-3 rounded-2xl border-2 border-dashed p-8 text-center focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-amber-600 ${idle}`,
        ondragover: (event) => {
          event.preventDefault();
          zone.className = zone.className.replace(idle, hover);
        },
        ondragleave: () => {
          zone.className = zone.className.replace(hover, idle);
        },
        ondrop: (event) => {
          event.preventDefault();
          zone.className = zone.className.replace(hover, idle);
          const entry = event.dataTransfer?.items?.[0]?.webkitGetAsEntry?.();
          choose(event.dataTransfer?.files, entry);
        },
      },
      input,
      h('span', { class: 'text-4xl', 'aria-hidden': 'true' }, '📄'),
      h('span', { class: 'text-lg font-semibold' }, 'Drop a file here'),
      h('span', { class: classes.muted }, 'or'),
      h('span', { class: `${classes.primary} pointer-events-none` }, 'Choose file'),
    );

    const rights = h('input', { type: 'checkbox', class: 'mt-1 size-5 shrink-0 accent-amber-500', id: 'rights', onchange: (event) => {
      allowed = event.target.checked;
      refresh();
    } });

    root.replaceChildren(
      h('div', { class: 'space-y-2 text-center' }, h('p', { class: 'text-4xl', 'aria-hidden': 'true' }, LOGO_STRING), h('h1', { class: 'text-3xl font-bold tracking-tight' }, 'Send a file straight to a friend'), h('p', { class: classes.muted }, 'Pick a file, get a one-time link, and your friend receives it directly from your device.')),
      zone,
      chosen,
      error,
      h('label', { for: 'rights', class: 'flex cursor-pointer items-start gap-3' }, rights, h('span', {}, 'I have the right to send this file.')),
      makeLink,
      h('ul', { class: 'space-y-1 text-center font-medium' }, h('li', {}, 'Straight from your device to your friend’s.'), h('li', {}, 'No account. Nothing is uploaded.'), h('li', {}, 'Keep this page open until it is done.')),
      explainer(),
    );
  }

  showPicker();

  return {
    el: root,
    isBusy: () => sendView?.isBusy() ?? false,
    destroy: () => sendView?.destroy(),
  };
}

function explainer() {
  return h(
    'section',
    { class: `${classes.card} space-y-3` },
    h('h2', { class: 'text-lg font-bold' }, 'How it works'),
    h('p', {}, 'Think of two tin cans joined by a string. Your device and your friend’s device are the cans, and the direct connection between them is the string. A free public “switchboard” (the PeerJS service) only helps the two devices find each other, and then steps out of the way. The file never passes through a server of ours.'),
    h('p', { class: 'font-semibold' }, 'Good to know'),
    h('ul', { class: `${classes.muted} list-disc space-y-1 pl-5` }, h('li', {}, 'Both devices must be online at the same time, and you keep this page open until the file has arrived.'), h('li', {}, 'Some networks (mobile data, work or school Wi-Fi) block direct connections. If that happens, try the same Wi-Fi or another network.'), h('li', {}, 'Your friend’s device can see your internet address, as in any direct connection.'), h('li', {}, 'Chrome, Edge and Opera on a computer can receive files of any size. Other browsers can receive files up to 100 MB.')),
  );
}
