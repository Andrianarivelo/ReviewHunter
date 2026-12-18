// The build supplies a versioned list of public assets. Never intercept API calls,
// documents outside the app, DOI lookups, or user-generated files.
const base = self.registration.scope;
const urls = files.map(file => new URL(file,base).href);
const prefix = 'reviewhunter:' + base + ':';
const cacheName = prefix + version;

self.addEventListener('install', event => {
  // Take over as soon as the new version is fully cached. The page reloads once when that
  // happens (app.js), so a deployment no longer waits for every old tab to be closed.
  event.waitUntil(caches.open(cacheName).then(cache =>
    cache.addAll(urls.map(url => new Request(url, {cache:'reload'})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(n => n.startsWith(prefix) && n !== cacheName).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  // A bookmark fragment chooses an Insight locally, using the same cached shell.
  const resource = request.url.split('#',1)[0];
  const url = resource === base ? base + 'index.html' : resource;
  if (!urls.includes(url)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(url)) || fetch(request)));
});
