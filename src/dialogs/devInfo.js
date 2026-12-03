// "Dev info" window, opened from the footer: who built Tin-Can Telephone, where to find them, and their other projects.
//
// The links open in a new tab and nothing is contacted until one is clicked (they are plain links, so no script,
// image or font is loaded from LinkedIn, GitHub or anywhere else). To change what the window shows, edit DEVELOPER below.

import { h } from '../ui.js';
import { linkCard, openInfoDialog } from './infoDialog.js';

const DEVELOPER = {
  name: 'Samman Regmi',
  links: [
    { id: 'linkedin', label: 'LinkedIn', handle: 'in/samman-regmi', url: 'https://www.linkedin.com/in/samman-regmi/', icon: 'linkedin' },
    { id: 'github', label: 'GitHub', handle: 'sugarblast', url: 'https://github.com/sugarblast', icon: 'github' },
  ],
  projects: [
    { id: 'bookworm', label: 'Bookworm Ahoy', handle: 'bookworm-1rt.pages.dev', url: 'https://bookworm-1rt.pages.dev/', icon: 'bookOpen' },
    { id: 'game-demo', label: 'Game demo', handle: 'sugarblast.github.io/Game-demo', url: 'https://sugarblast.github.io/Game-demo/', icon: 'gamepad' },
  ],
};

export function openDevDialog() {
  return openInfoDialog({
    key: 'dev-info',
    title: 'Dev info',
    content: [
      h('p', { class: 'mb-4 text-stone-600 dark:text-stone-400' }, `Tin-Can Telephone is built by ${DEVELOPER.name}. You can find him here:`),
      h('div', { class: 'grid grid-cols-1 gap-3' }, DEVELOPER.links.map(linkCard)),
      h('h3', { class: 'mb-2 mt-6 text-sm font-medium', 'data-section': 'projects' }, 'Other projects'),
      h('div', { class: 'grid grid-cols-1 gap-3' }, DEVELOPER.projects.map(linkCard)),
    ],
  });
}
