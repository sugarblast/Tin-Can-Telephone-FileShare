import { register } from 'node:module';

register('./loader.mjs', import.meta.url);

// The code asks for these browser things; Node has no page, so give it just enough.
globalThis.location ??= { href: 'https://tin-can.test/' };
