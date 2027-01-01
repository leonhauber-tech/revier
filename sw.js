/* Service Worker – macht die App offline startfähig und speichert Kartenkacheln.
   Bei jeder Änderung an index.html/app.js VERSION hochzählen, damit Handys die neue Version holen. */
const VERSION = 'v1.4';
const SHELL = 'revier-shell-' + VERSION;
const TILES = 'kacheln-v1';
const FOTOS = 'fotos-v1';

const LOKAL = ['./', 'index.html', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const CDN = [
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/layers.png',
  'https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/images/layers-2x.png',
];
const KACHEL_HOSTS = ['sgx.geodatenzentrum.de', 'geoservices.bayern.de'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(SHELL);
    await c.addAll(LOKAL);
    await Promise.all(CDN.map(async u => {
      try { const r = await fetch(u, { mode: 'cors' }); if (r.ok) await c.put(u, r); } catch (err) { }
    }));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys())
      if (k.startsWith('revier-shell-') && k !== SHELL) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Backend nie cachen
  if (url.hostname.endsWith('script.google.com') || url.hostname.endsWith('googleusercontent.com') && url.pathname.includes('macros')) return;

  if (KACHEL_HOSTS.includes(url.hostname)) { e.respondWith(cacheZuerst(req, TILES)); return; }
  if (url.hostname === 'drive.google.com' && url.pathname === '/thumbnail') { e.respondWith(cacheZuerst(req, FOTOS)); return; }

  // Wege aus QGIS: erst Netz (damit Änderungen sofort ankommen), offline aus dem Cache
  if (url.pathname.endsWith('.geojson')) {
    e.respondWith((async () => {
      const c = await caches.open(SHELL);
      try { const r = await fetch(req, { cache: 'no-store' }); if (r.ok) c.put(req, r.clone()); return r; }
      catch (err) { return (await c.match(req, { ignoreSearch: true })) || new Response('', { status: 504 }); }
    })());
    return;
  }

  // App-Seite (auch mit ?t=…) aus dem Cache, im Hintergrund aktualisieren
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const c = await caches.open(SHELL);
      const hit = await c.match('index.html');
      const netz = fetch(req).then(r => { if (r.ok) c.put('index.html', r.clone()); return r; }).catch(() => null);
      return hit || (await netz) || new Response('Offline', { status: 503 });
    })());
    return;
  }

  // Übrige App-Dateien: Cache zuerst, im Hintergrund aktualisieren
  e.respondWith((async () => {
    const c = await caches.open(SHELL);
    const hit = await c.match(req, { ignoreSearch: true });
    const netz = fetch(req).then(r => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => null);
    return hit || (await netz) || new Response('', { status: 504 });
  })());
});

async function cacheZuerst(req, name) {
  const c = await caches.open(name);
  const hit = await c.match(req.url);
  if (hit) return hit;
  try {
    // Erst mit CORS (lesbare Antwort, kleiner Speicherbedarf), sonst no-cors.
    let r;
    try { r = await fetch(req.url, { mode: 'cors' }); } catch (err) { r = await fetch(req.url, { mode: 'no-cors' }); }
    if (r.ok || r.type === 'opaque') c.put(req.url, r.clone());
    return r;
  } catch (err) {
    return new Response('', { status: 504 });
  }
}
