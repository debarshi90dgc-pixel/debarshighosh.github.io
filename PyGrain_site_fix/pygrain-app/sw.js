// Offline cache for the web (PWA) version of PyGrain Mobile
const CACHE = "pygrain-mobile-1.3.0-b2";
const FILES = ["./", "./index.html", "./app.css", "./js/core.js", "./js/pipeline.js", "./js/worker.js", "./js/exif.js", "./js/xlsx.js", "./js/app.js",
  "./manifest.webmanifest", "./icons/icon-192.png", "./icons/icon-512.png"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (e) => {
  if (e.request.method !== "GET") return;
  e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)));
});
