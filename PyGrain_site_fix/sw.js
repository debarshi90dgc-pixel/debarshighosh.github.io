// Clean-up worker: the PyGrain app now lives in /pygrain-app/.
// This removes the old app copy that was briefly cached at the site's top level,
// so visitors see the foundation homepage again. It leaves /pygrain-app/ alone.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  const keep = new URL("pygrain-app/", self.registration.scope).href;
  for (const name of await caches.keys()) {
    const c = await caches.open(name);
    for (const req of await c.keys()) if (!req.url.startsWith(keep)) await c.delete(req);
  }
  await self.registration.unregister();
  for (const client of await self.clients.matchAll({ type: "window" })) client.navigate(client.url);
})()));
