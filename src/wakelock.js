// Asks the browser to keep the screen awake while a link is live or a file is moving (phones put the page to sleep
// otherwise, and a sleeping page stops the transfer). Where the Screen Wake Lock API is missing, nothing happens.
// Returns a function that lets go again.

export function keepAwake() {
  let lock = null;
  let stopped = false;

  async function acquire() {
    try {
      if (stopped || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
      const next = await navigator.wakeLock.request('screen');
      if (stopped) await next.release();
      else lock = next;
    } catch {
      /* not allowed or not supported: the screen may sleep, and the page already tells people to keep it on */
    }
  }

  // The browser lets go of the lock whenever the page is hidden, so ask again when it comes back.
  const onVisible = () => {
    if (document.visibilityState === 'visible') acquire();
  };
  document.addEventListener('visibilitychange', onVisible);
  acquire();

  return () => {
    stopped = true;
    document.removeEventListener('visibilitychange', onVisible);
    try {
      lock?.release();
    } catch {
      /* already released */
    }
    lock = null;
  };
}
