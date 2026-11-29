// Builds the site for the real-browser tests WITHOUT vite (which could not be installed in the sandbox):
//   - esbuild bundles src/main.js, with `peerjs` swapped for tests/fakes/peerjs-browser.js (real WebRTC, faked switchboard),
//     split the same way as the real build (PeerJS arrives in its own file, loaded on the first tap)
//   - Tailwind's own compiler makes the CSS from the class names found in the source
//   - index.html gets the real Content-Security-Policy from build/csp.js, and public/ is copied as it is
// This is a stand-in for `npm run build`, not a replacement: see STATUS.md.

import { build } from 'esbuild';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile } from 'tailwindcss';
import { injectCsp } from '../../build/csp.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(root, 'tests/e2e/.out/site');
const require = createRequire(import.meta.url);

async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => (entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])))).flat();
}

export async function buildSite() {
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, 'assets'), { recursive: true });

  const result = await build({
    entryPoints: [join(root, 'src/main.js')],
    outdir: join(out, 'assets'),
    bundle: true,
    splitting: true,
    format: 'esm',
    target: 'es2022',
    entryNames: '[name]-[hash]',
    chunkNames: '[name]-[hash]',
    alias: { peerjs: join(root, 'tests/fakes/peerjs-browser.js') },
    loader: { '.css': 'empty' }, // the CSS is made below
    metafile: true,
    logLevel: 'error',
  });
  const entry = Object.keys(result.metafile.outputs).find((file) => result.metafile.outputs[file].entryPoint);

  // Tailwind: every class-like word in the sources is a candidate; the compiler keeps the ones that exist.
  const files = [...(await walk(join(root, 'src'))), join(root, 'index.html')];
  const candidates = new Set();
  for (const file of files) for (const word of (await readFile(file, 'utf8')).match(/[^\s"'`<>=(){}\[\],;]+/g) ?? []) candidates.add(word);
  const source = await readFile(join(root, 'src/style.css'), 'utf8');
  const compiler = await compile(source, {
    base: join(root, 'src'),
    onDependency() {},
    async loadStylesheet(id, base) {
      const path = id.startsWith('tailwindcss') ? require.resolve(id.endsWith('.css') ? id : `${id}/index.css`) : resolve(base, id);
      return { path, base: dirname(path), content: await readFile(path, 'utf8') };
    },
  });
  await writeFile(join(out, 'assets/style.css'), compiler.build([...candidates]));

  // The page: the real index.html, its script swapped for the built one, the stylesheet added, the real policy injected.
  let html = await readFile(join(root, 'index.html'), 'utf8');
  html = html.replace('<script type="module" src="/src/main.js"></script>', `<link rel="stylesheet" href="./assets/style.css" />\n    <script type="module" src="./${entry.replace(/^.*tests\/e2e\/\.out\/site\//, '')}"></script>`);
  await writeFile(join(out, 'index.html'), injectCsp(html));
  await cp(join(root, 'public'), out, { recursive: true });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = await buildSite();
  console.log(`built ${dir}`);
  console.log((await readdir(join(dir, 'assets'))).join('\n'));
}
