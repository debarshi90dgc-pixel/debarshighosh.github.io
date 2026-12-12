/* PyGrain Mobile 1.3: measurement in a background thread so the screen stays smooth.
 * License: GPL-3.0-or-later. */
/* global PyGrainCore, PyGrainPipeline, importScripts */
if (typeof PyGrainPipeline === "undefined") importScripts("core.js", "pipeline.js");

self.onmessage = (e) => {
  const m = e.data || {};
  if (m.cmd === "ping") { self.postMessage({ id: m.id, pong: true, version: PyGrainCore.VERSION }); return; }
  if (m.cmd !== "measure") return;
  let last = 0;
  const progress = (f, msg) => {
    const now = Date.now();
    if (now - last < 120 && f < 1) return;
    last = now;
    self.postMessage({ id: m.id, progress: [f, msg || ""] });
  };
  try {
    const r = PyGrainPipeline.run(m.img, m.spec, progress);
    const transfer = [];
    for (const p of r.pebbles) if (p.contour) transfer.push(p.contour.buffer);
    if (r.scale.hull) transfer.push(r.scale.hull.buffer);
    self.postMessage({ id: m.id, result: r }, transfer);
  } catch (err) {
    self.postMessage({ id: m.id, error: (err && err.message) || String(err) });
  }
};
