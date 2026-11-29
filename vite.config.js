import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { cspPlugin } from './build/csp.js';

// Static site only: `npm run build` writes everything to dist/. Relative base so it works at any domain or path.
export default defineConfig({
  base: './',
  plugins: [tailwindcss(), cspPlugin()],
  build: { target: 'es2022', sourcemap: false },
});
