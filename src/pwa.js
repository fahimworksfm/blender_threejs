// Installable app + offline support.
//  - Android / desktop Chrome & Edge: shows an "Install" button (beforeinstallprompt)
//  - iPhone / iPad Safari: shows a one-line "Share → Add to Home Screen" hint
//  - Service worker (built by vite.config.js) caches the app, map data and 3D models,
//    so the lots open instantly and work with no signal; tonight's claims still need a connection.
export function setupPwa({ toast, installButton, iosHint }) {
  let deferred = null;
  addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    installButton.hidden = false;
  });
  installButton.addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    await deferred.userChoice;
    deferred = null;
    installButton.hidden = true;
  });
  addEventListener('appinstalled', () => {
    installButton.hidden = true;
    toast('Installed. Open The Spot from your home screen');
  });

  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios && !standalone) iosHint.hidden = false;
  document.documentElement.classList.toggle('standalone', standalone);

  if (!('serviceWorker' in navigator) || !import.meta.env.PROD) return;
  let updating = false; // only reload when the person tapped "update", not on the very first install
  navigator.serviceWorker
    .register('./sw.js')
    .then((reg) => {
      const offer = (worker) =>
        toast('New version ready · tap to update', {
          ms: 20000,
          onClick: () => {
            updating = true;
            worker.postMessage('skip-waiting');
          },
        });
      if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        w?.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
        });
      });
      // installed apps can stay open for days: look for a new version whenever it's reopened
      document.addEventListener('visibilitychange', () => !document.hidden && reg.update().catch(() => {}));
    })
    .catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!updating) return;
    updating = false;
    location.reload();
  });
}
