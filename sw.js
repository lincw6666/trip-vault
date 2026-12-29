/* Service Worker - Cache-First Offline PWA Strategy */
const CACHE_VERSION = "trip-app-pwa-v2.0.0";

const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./css/style.css",
  "./js/zip.js",
  "./js/storage.js",
  "./js/app.js",
  "./manifest.json",
  "./assets/icon.svg",
  "./assets/icon-180.png",
  "./assets/icon-192.png",
  "./assets/icon-512.png"
];

self.addEventListener("install", event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(cache => cache.addAll(PRECACHE_URLS.map(u => new Request(u, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", event => {
  event.waitUntil(
    caches.keys()
      .then(keys =>
        Promise.all(
          keys
            .filter(key => key !== CACHE_VERSION)
            .map(oldKey => caches.delete(oldKey))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("message", event => {
  if (event.data && event.data.type === "GET_VERSION") {
    event.ports[0]?.postMessage({ version: CACHE_VERSION });
  } else if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then(cached => {
      if (cached) {
        return cached;
      }
      return fetch(req)
        .then(networkRes => {
          if (networkRes && networkRes.status === 200 && networkRes.type === "basic") {
            const copy = networkRes.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(req, copy));
          }
          return networkRes;
        })
        .catch(() => {
          if (req.mode === "navigate") {
            return caches.match("./index.html");
          }
          return new Response("Offline resource unavailable", {
            status: 503,
            statusText: "Offline"
          });
        });
    })
  );
});
