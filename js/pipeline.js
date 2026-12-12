/* PyGrain Mobile 1.3: one measurement run, from a photo and the settings of tab 1 to the pebbles.
 * Same path as the desktop app (field_app._analyze_kwargs + pygrain.core.analyze):
 *   scale first (ruler points, optional tick refinement, sheet of known size, or a known px/mm),
 *   then the board/bar or field detection with the size-dependent settings.
 * Runs in a Web Worker (worker.js) or, if workers are not available, on the main thread.
 * License: GPL-3.0-or-later. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./core.js"));
  else root.PyGrainPipeline = factory(root.PyGrainCore);
})(typeof self !== "undefined" ? self : this, function (C) {
  "use strict";

  /* spec = {
   *   surface: "board" | "bar" | "field",
   *   scale: {kind: "ruler", p1, p2, mm, ticks} | {kind: "sheet", paper, allowCut} | {kind: "known", pxPerMm, method},
   *   minB (mm), closePx ("auto" or px), dark ("auto" | "darker" | "lighter")
   * }  all positions in the pixels of img.  */
  function run(img, spec, progress) {
    const P = progress || (() => {});
    const t0 = Date.now();
    const sc = spec.scale || {};
    let scale, ruler = null;
    const notes = [];
    P(0.01, "Setting the scale");
    if (sc.kind === "ruler") {
      scale = C.scaleFromPoints(sc.p1, sc.p2, +sc.mm);
      if (sc.ticks) {
        try {
          const t = C.scaleFromRulerTicks(img, sc.p1, sc.p2, 1, 10, +sc.mm);
          notes.push(`Scale read from the 1 mm ticks (${t.pxPerMm.toFixed(4)} px/mm; the two points gave ${scale.pxPerMm.toFixed(4)}).`);
          scale = t;
        } catch (e) {
          notes.push("The 1 mm ticks could not be read (" + e.message + "), so the two points set the scale.");
        }
      }
      ruler = { p1: sc.p1, p2: sc.p2 };
    } else if (sc.kind === "sheet") {
      if (spec.surface !== "board") throw new Error("The sheet scale needs the 'Pebbles on a sheet / board' surface.");
      scale = C.scaleFromPaper(img, sc.paper || "chart_22x28in", { combine: "max", allowCut: !!sc.allowCut });
      for (const n of scale.notes || []) notes.push(n);
    } else if (sc.kind === "known") {
      scale = C.scaleKnown(+sc.pxPerMm, sc.method || "known value");
    } else throw new Error("Choose how to set the scale.");

    const minB = Number.isFinite(+spec.minB) ? +spec.minB : 4;
    const res = C.analyze(img, {
      surface: spec.surface, scale, ruler, minB,
      closePx: spec.closePx == null || spec.closePx === "" || String(spec.closePx).trim().toLowerCase() === "auto" ? "auto" : +spec.closePx,
      dark: spec.dark || "auto", progress: P,
    });
    if (spec.surface === "field") notes.push("Packed-bed mode is experimental: check every outline and remove wrong ones.");
    const pebbles = res.grains.map((g) => ({
      id: g.id, label: g.label, x: g.x, y: g.y, a_mm: g.a_mm, b_mm: g.b_mm, Deq_mm: g.Deq_mm, ba: g.ba,
      a_ell_mm: g.a_ell_mm, b_ell_mm: g.b_ell_mm, area_mm2: g.area_mm2, perimeter_mm: g.perimeter_mm,
      circularity: g.circularity, solidity: g.solidity, source: "auto",
      contour: flat(g.contour),
    }));
    return {
      pebbles,
      scale: { pxPerMm: scale.pxPerMm, method: scale.method, notes: scale.notes || [], cut: !!scale.cut, lowerBound: !!scale.lowerBound,
        hull: scale.hull ? flat(scale.hull) : null, details: plain(scale.details) },
      notes, darkPebbles: res.darkPebbles, params: res.params, minBmm: res.minBmm, f: res.f,
      seconds: (Date.now() - t0) / 1000,
    };
  }

  // contours as flat Float32Array [x0, y0, x1, y1, ...] (cheap to send from the worker)
  function flat(pts) {
    if (!pts) return null;
    const a = new Float32Array(pts.length * 2);
    for (let i = 0; i < pts.length; i++) { a[2 * i] = pts[i][0]; a[2 * i + 1] = pts[i][1]; }
    return a;
  }
  function plain(o) {
    if (!o) return {};
    const out = {};
    for (const k in o) { const v = o[k]; if (v == null || typeof v !== "object" || Array.isArray(v)) out[k] = v; }
    return out;
  }

  return { run };
});
