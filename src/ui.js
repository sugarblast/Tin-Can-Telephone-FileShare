// A tiny helper for building the screens without a framework.
//
// Everything a person or the other device could control (file names, labels, messages) goes in as TEXT, never as
// markup: h() only ever creates elements and text nodes, and the app never uses innerHTML (a test checks that).

/** h('div', { class: 'x', onclick: fn }, 'text', childElement, [more, children]) */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value == null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) el.setAttribute(key, '');
    else el.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child); // a string becomes a text node
  }
  return el;
}

const button = 'inline-flex min-h-12 items-center justify-center rounded-xl px-6 py-3 text-base font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-600 disabled:cursor-not-allowed disabled:opacity-50';

export const classes = {
  card: 'rounded-2xl border border-stone-200 bg-white p-5 shadow-sm dark:border-stone-800 dark:bg-stone-900',
  primary: `${button} bg-amber-500 text-stone-950 hover:bg-amber-400 active:bg-amber-600`,
  secondary: `${button} border border-stone-300 bg-white text-stone-800 hover:bg-stone-100 dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100 dark:hover:bg-stone-800`,
  heading: 'text-2xl font-bold tracking-tight',
  muted: 'text-sm text-stone-600 dark:text-stone-400',
  notice: 'rounded-xl bg-stone-100 p-3 text-sm text-stone-700 dark:bg-stone-800 dark:text-stone-300',
  warning: 'rounded-xl border border-amber-400 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-500 dark:bg-amber-950 dark:text-amber-100',
  error: 'rounded-xl border border-red-300 bg-red-50 p-3 text-sm text-red-900 dark:border-red-700 dark:bg-red-950 dark:text-red-100',
};

export const primaryButton = (label, onclick, extra = {}) => h('button', { type: 'button', class: classes.primary, onclick, ...extra }, label);
export const secondaryButton = (label, onclick, extra = {}) => h('button', { type: 'button', class: classes.secondary, onclick, ...extra }, label);

/** A progress bar that can be updated in place: bar.update(fraction 0..1). */
export function progressBar(label) {
  const fill = h('div', { class: 'h-full rounded-full bg-amber-500 transition-[width] duration-200' });
  fill.style.width = '0%'; // set through the style object, which the page's security policy allows
  const el = h('div', { class: 'h-4 w-full overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800', role: 'progressbar', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0' }, fill);
  return {
    el,
    update(fraction) {
      const percent = Math.max(0, Math.min(100, Math.floor(fraction * 100)));
      fill.style.width = `${percent}%`;
      el.setAttribute('aria-valuenow', String(percent));
      return percent;
    },
  };
}
