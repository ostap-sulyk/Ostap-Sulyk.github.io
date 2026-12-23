// Lets the installed app open without a connection. Only the page itself is kept, and the network always
// comes first, so a new version shows up on the next launch. Other requests, the old site at /old-site/
// included, go straight to the network.
const PAGE = 'charts-page';
const OWN = ['/', '/index.html', '/config.js', '/sheets.js', '/manifest.webmanifest'];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== location.origin || !OWN.includes(url.pathname)) return;
  // GitHub lets browsers reuse a file for 10 minutes; no-cache asks it whether the file has changed first.
  event.respondWith(fetch(event.request.url, { cache: 'no-cache' }).then((response) => {
    if (response.ok) { const copy = response.clone(); caches.open(PAGE).then((cache) => cache.put(url.pathname, copy)); }
    return response;
  }).catch(() => caches.match(url.pathname)));
});
