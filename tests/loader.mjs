// Makes `import('peerjs')` load the in-memory stand-in (tests/fakes/peerjs.js) when the tests run in plain Node.
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'peerjs') return { url: new URL('./fakes/peerjs.js', import.meta.url).href, shortCircuit: true };
  return nextResolve(specifier, context);
}
