// The Content-Security-Policy for the app page, built at build time and injected into index.html as a <meta> tag.
//
// Scripts and styles only from the site itself. The only place the page may connect to is the free PeerJS service
// (the "switchboard"). WebRTC itself, the direct connection between the two devices, is outside CSP.
// Headers that a <meta> tag cannot carry (framing, referrer, permissions) are in public/_headers.

export const PEERJS_HTTPS = 'https://0.peerjs.com';
export const PEERJS_WSS = 'wss://0.peerjs.com';

export function buildCsp() {
  const policy = {
    'default-src': ["'none'"],
    'script-src': ["'self'"],
    'style-src': ["'self'"],
    'img-src': ["'self'", 'data:'],
    'connect-src': [PEERJS_HTTPS, PEERJS_WSS],
    'base-uri': ["'none'"],
    'form-action': ["'none'"],
    'object-src': ["'none'"],
  };
  return Object.entries(policy)
    .map(([directive, sources]) => `${directive} ${sources.join(' ')}`)
    .join('; ');
}

/** Puts the policy first in <head>, so it applies to everything after it. */
export function injectCsp(html) {
  const tag = `<meta http-equiv="Content-Security-Policy" content="${buildCsp()}" />`;
  return html.replace('<head>', `<head>\n    ${tag}`);
}

/** Vite plugin: only for production builds (the dev server needs a websocket for hot reload, which the policy would block). */
export function cspPlugin() {
  return {
    name: 'tin-can-csp',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (html) => injectCsp(html) },
  };
}
