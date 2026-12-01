// Name and logo. The logo file is public/logo.webp (a transparent picture of two tin cans joined by a string); the
// browser tab icon is public/favicon.png and the iPhone home-screen icon is public/apple-touch-icon.png.
// To change the logo, replace those files. To change how big it shows, change the class names where logoImage() is used.

import { h } from './ui.js';

export const NAME = 'Tin-Can Telephone';

/** The logo's address. It lives in public/ so it is a plain file of this site, which the page's security policy allows. */
export const LOGO_URL = './logo.webp';

/**
 * The logo as a picture. It is decoration (the name is always written next to it), so it has no alt text and screen
 * readers skip it. The real width and height are given so the page does not jump while the picture loads.
 * `className` sets the size, for example 'h-8 w-auto'.
 */
export function logoImage(className) {
  return h('img', { src: LOGO_URL, alt: '', width: '720', height: '240', decoding: 'async', class: className });
}
