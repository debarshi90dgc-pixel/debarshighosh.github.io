/* PyGrain Mobile 1.3 — the PyGrain Field 1.3 desktop app on a phone.
 * Tabs, workflow, numbers, Excel workbook, stamp image, session and batch files follow
 * pygrain/field_app.py 1.3. All processing is on the phone (core.js, pipeline.js in a worker).
 * Copyright (C) 2025-2026 Debarshi Ghosh. License: GPL-3.0-or-later. */
(function () {
  "use strict";
  const C = window.PyGrainCore, X = window.PyGrainXlsx;
  const VERSION = C.VERSION;
  const $ = (id) => document.getElementById(id);
  const fmt = (v, d = 1) => (Number.isFinite(v) ? v.toFixed(d) : "–");
  const r2 = (v, d) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : v);
  const SURFACE_LABEL = { board: "Pebbles on a sheet / board", bar: "Separated pebbles on sand or a bar (little overlap)", field: "Packed pebble bed (experimental)" };
  const SCALE_LABEL = { ruler: "Ruler: click two points", sheet: "Sheet of known size", setup: "Saved camera setup", known: "Type px/mm" };
  const DARK_LABEL = { auto: "auto", darker: "darker than background", lighter: "brighter than background" };
  const invert = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [v, k]));

  // ------------------------------------------------------------------ settings on the phone
  const KEY = "pygrain_field_settings";
  const SET = (() => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { return {}; } })();
  SET.setups = SET.setups || {}; SET.profiles = SET.profiles || {}; SET.form = SET.form || {}; SET.active_profile = SET.active_profile || "";
  function saveSettings() { try { localStorage.setItem(KEY, JSON.stringify(SET)); } catch (e) { toast("Could not save settings on this phone (storage full?)"); } }

  // ------------------------------------------------------------------ state
  const S = {
    tab: "setup",
    photo: null,         // {name, canvas, W, H, W0, H0, s (= canvas px / photo px), exif}
    result: null,        // pipeline result: scale, notes, params ...
    grains: [],          // pebbles, positions in canvas px; source auto | manual
    removed: new Set(), cal: new Map(), undo: [], adding: false, addPts: [],
    rulerPts: [], selected: new Set(), sortKey: ["id", false], lastSpec: null, pendingSession: null,
    stamp: null, scaleKind: "ruler", busy: false,
  };

  // ------------------------------------------------------------------ small helpers
  function toast(msg, ms) {
    const t = $("toast"); t.textContent = msg; t.classList.remove("hidden");
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add("hidden"), ms || 4000);
  }
  function status(msg) { $("status").textContent = msg; }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
  function confirmTap(btn, label) {     // a second tap within 4 s confirms (dialogs are blocked in some app frames)
    if (btn.dataset.armed === "1") { clearTimeout(btn._t); btn.dataset.armed = ""; btn.classList.remove("armed"); btn.textContent = btn.dataset.label; return true; }
    btn.dataset.label = btn.textContent; btn.dataset.armed = "1"; btn.classList.add("armed"); btn.textContent = label || "Tap again to delete";
    btn._t = setTimeout(() => { btn.dataset.armed = ""; btn.classList.remove("armed"); btn.textContent = btn.dataset.label; }, 4000);
    return false;
  }
  const safeName = (s) => (String(s || "site").trim().replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, "_") || "site");
  const stem = (n) => String(n || "").replace(/\.[^.]+$/, "");
  const now = () => { const d = new Date(), p = (x) => String(x).padStart(2, "0"); return { d, s: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`, tag: `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}` }; };
  const natCmp = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const pxmm = () => (S.result ? S.result.scale.pxPerMm : null);          // canvas pixels per mm
  const kept = () => S.grains.filter((g) => !S.removed.has(g.id));

  // ------------------------------------------------------------------ measuring engine (worker, or main thread)
  const Engine = {
    w: null, ok: false, seq: 0, jobs: new Map(),
    init() {
      try {
        this.w = window.PG_WORKER_SRC ? new Worker(URL.createObjectURL(new Blob([window.PG_WORKER_SRC], { type: "text/javascript" }))) : new Worker("js/worker.js");
      } catch (e) { this.w = null; return; }
      this.w.onmessage = (e) => {
        const m = e.data, j = this.jobs.get(m.id); if (!j) return;
        if (m.pong) { this.ok = true; this.jobs.delete(m.id); j.res(true); return; }
        if (m.progress) { j.progress && j.progress(m.progress[0], m.progress[1]); return; }
        this.jobs.delete(m.id);
        if (m.error) j.rej(new Error(m.error)); else j.res(m.result);
      };
      this.w.onerror = (e) => {
        e.preventDefault && e.preventDefault();
        if (!this.ok) { try { this.w.terminate(); } catch (x) { /* gone */ } this.w = null; return; }   // no background thread here: measure in the page
        this.fail(new Error("The background measurement stopped (the photo may be too large for this phone's memory)."));
      };
      const id = ++this.seq;
      const p = new Promise((res, rej) => this.jobs.set(id, { res, rej }));
      this.w.postMessage({ id, cmd: "ping" });
      Promise.race([p, new Promise((r) => setTimeout(() => r(false), 4000))]).then((ok) => { if (!ok) { this.ok = false; } $("engineInfo").textContent = `Engine ${VERSION}; measuring in ${this.ok ? "a background thread" : "the page"}.`; });
    },
    fail(err) {
      for (const j of this.jobs.values()) j.rej(err);
      this.jobs.clear();
      try { this.w.terminate(); } catch (e) { /* gone */ }
      this.ok = false;
      if ((this.restarts = (this.restarts || 0) + 1) <= 3) this.init();
    },
    measure(img, spec, progress) {
      if (this.ok && this.w) {
        const id = ++this.seq;
        return new Promise((res, rej) => {
          this.jobs.set(id, { res, rej, progress });
          this.w.postMessage({ id, cmd: "measure", img: { width: img.width, height: img.height, data: img.data }, spec }, [img.data.buffer]);
        });
      }
      return new Promise((res, rej) => setTimeout(() => {
        try { res(window.PyGrainPipeline.run(img, spec, progress)); } catch (e) { rej(e); }
      }, 40));
    },
  };

  // ------------------------------------------------------------------ photos
  const MAX_PIXELS = 16e6;         // iOS canvases stop at about 16.7 million pixels
  async function decodePhoto(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await (img.decode ? img.decode() : new Promise((res, rej) => { img.onload = res; img.onerror = rej; }));
      const W0 = img.naturalWidth, H0 = img.naturalHeight;
      if (!W0 || !H0) throw new Error("empty image");
      const s = Math.min(1, Math.sqrt(MAX_PIXELS / (W0 * H0)));
      const W = Math.max(1, Math.round(W0 * s)), H = Math.max(1, Math.round(H0 * s));
      const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
      const cx = cv.getContext("2d", { willReadFrequently: true });
      cx.drawImage(img, 0, 0, W, H);
      return { canvas: cv, W, H, W0, H0, s: W / W0 };
    } catch (e) {
      throw new Error(`Could not read ${file.name || "the photo"} (${e.message || "unknown format"}). Use a JPEG or PNG photo.`);
    } finally { URL.revokeObjectURL(url); }
  }
  async function exifOf(file) {
    try { return window.PyGrainExif.readExif(await file.slice(0, 256 * 1024).arrayBuffer()); } catch (e) { return {}; }
  }
  function pixels(photo) { return photo.canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, photo.W, photo.H); }

  async function loadPhoto(file) {
    if (!file) return;
    status("Opening the photo…");
    let ph;
    try { ph = await decodePhoto(file); } catch (e) { toast(e.message, 6000); status("Could not open the photo."); return; }
    ph.name = file.name || "photo.jpg"; ph.exif = await exifOf(file);
    S.photo = ph; S.result = null; S.grains = []; S.removed = new Set(); S.cal = new Map(); S.undo = []; S.adding = false; S.addPts = [];
    S.rulerPts = []; S.selected = new Set(); S.stamp = null;
    if (!$("site").value) $("site").value = stem(ph.name);
    const gps = "lat" in ph.exif ? `   GPS ${ph.exif.lat.toFixed(5)}, ${ph.exif.lon.toFixed(5)}` : "";
    $("photoLbl").textContent = `${ph.name}  (${ph.W0} × ${ph.H0} px)${gps}` + (ph.s < 1 ? `  · shown at ${ph.W} × ${ph.H}` : "");
    $("runBtn").disabled = false; $("vEmpty").classList.add("hidden");
    rulerChanged(); fillAll(); fit(); draw();
    if (S.pendingSession) return applySession(S.pendingSession);
    showTab("setup");
    status("Set the scale, then press Measure.");
  }
  $("takePhoto").onchange = (e) => { loadPhoto(e.target.files[0]); e.target.value = ""; };
  $("choosePhoto").onchange = (e) => { loadPhoto(e.target.files[0]); e.target.value = ""; };

  // ------------------------------------------------------------------ tabs
  const VIEW_TABS = { setup: 1, results: 1, cal: 1 };
  function showTab(t) {
    S.tab = t;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === t));
    document.querySelectorAll(".tab").forEach((d) => d.classList.toggle("on", d.id === "tab-" + t));
    const wide = window.matchMedia("(min-width: 900px)").matches;
    $("viewerWrap").classList.toggle("off", !VIEW_TABS[t] && !wide);
    $("panel").scrollTop = 0;
    if (t === "results") drawGsd();
    if (t === "cal") updateValidation();
    if (t === "prof") showProfile();
    requestAnimationFrame(() => { resizeViewer(); if (!V.fitted) fit(); draw(); });
    setHint();
  }
  document.querySelectorAll("#tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));

  // ------------------------------------------------------------------ form values kept between visits
  const FORM_IDS = ["rulerMm", "paper", "knownPx", "minB", "closePx", "dark"];
  const FORM_CHECKS = ["rulerTicks", "allowCut", "numberOrder"];
  function saveForm() {
    const f = SET.form;
    for (const id of FORM_IDS) f[id] = $(id).value;
    for (const id of FORM_CHECKS) f[id] = $(id).checked;
    f.surface = surface(); f.scaleKind = S.scaleKind; f.setup = $("setupSel").value;
    saveSettings();
  }
  function loadForm() {
    const f = SET.form;
    for (const id of FORM_IDS) if (f[id] != null) $(id).value = f[id];
    for (const id of FORM_CHECKS) if (f[id] != null) $(id).checked = !!f[id];
    if (f.surface) setSurface(f.surface);
    fillSetups(f.setup);
    setScaleKind(f.scaleKind || "ruler");
  }
  [...FORM_IDS, ...FORM_CHECKS].forEach((id) => $(id).addEventListener("change", saveForm));
  const surface = () => document.querySelector("input[name=surface]:checked").value;
  function setSurface(v) { const r = document.querySelector(`input[name=surface][value="${v}"]`); if (r) r.checked = true; }
  document.querySelectorAll("input[name=surface]").forEach((r) => r.addEventListener("change", saveForm));

  // ------------------------------------------------------------------ scale widgets
  function setScaleKind(k) {
    S.scaleKind = k;
    document.querySelectorAll("#scaleKinds button").forEach((b) => b.classList.toggle("on", b.dataset.k === k));
    for (const n of ["ruler", "sheet", "setup", "known"]) $("sb-" + n).classList.toggle("hidden", n !== k);
    fillSetups(); setHint(); draw();
  }
  document.querySelectorAll("#scaleKinds button").forEach((b) => (b.onclick = () => { setScaleKind(b.dataset.k); saveForm(); }));
  function rulerChanged() {
    const n = S.rulerPts.length;
    $("rulerInfo").textContent = n === 2 ? `Points: 2 of 2  (${Math.hypot(S.rulerPts[1][0] - S.rulerPts[0][0], S.rulerPts[1][1] - S.rulerPts[0][1]).toFixed(0)} px apart)` : `Points: ${n} of 2`;
    setHint(); draw();
  }
  $("clearRuler").onclick = () => { S.rulerPts = []; rulerChanged(); };
  function fillSetups(want) {
    const sel = $("setupSel"), cur = want || sel.value, names = Object.keys(SET.setups);
    sel.innerHTML = names.length ? names.map((n) => `<option value="${esc(n)}">${esc(n)} — ${fmt(SET.setups[n].px_per_mm, 4)} px/mm</option>`).join("")
      : '<option value="">No saved setups yet</option>';
    if (names.includes(cur)) sel.value = cur;
  }
  $("setupSel").onchange = saveForm;
  $("delSetup").onclick = (e) => {
    const n = $("setupSel").value; if (!n || !SET.setups[n]) return;
    if (!confirmTap(e.currentTarget)) return;
    delete SET.setups[n]; saveSettings(); fillSetups(); toast(`Deleted camera setup "${n}".`);
  };
  $("saveSetup").onclick = () => {
    if (!S.result) return toast("Measure a photo first; its scale will be saved as the camera setup.");
    const pm = S.result.scale.pxPerMm / S.photo.s;
    const name = $("setupName").value.trim() || `camera ${Object.keys(SET.setups).length + 1}`;
    SET.setups[name] = { px_per_mm: pm, saved: new Date().toISOString().slice(0, 10), photo_size: [S.photo.H0, S.photo.W0] };
    saveSettings(); fillSetups(name); $("setupName").value = "";
    toast(`Saved camera setup "${name}" = ${pm.toFixed(4)} px/mm`);
  };

  // ------------------------------------------------------------------ measurement (field_app.run / _analyze_kwargs)
  function buildSpec() {
    const mode = surface();
    const minB = parseFloat($("minB").value || "0");
    const cp = ($("closePx").value || "auto").trim().toLowerCase();
    if (!Number.isFinite(minB) || (cp !== "auto" && !Number.isFinite(parseFloat(cp)))) throw new Error("Options must be numbers.");
    const spec = { surface: mode, minB, closePx: cp === "auto" ? "auto" : Math.trunc(parseFloat(cp)) * S.photo.s, dark: $("dark").value };
    const k = S.scaleKind;
    if (k === "ruler") {
      if (S.rulerPts.length !== 2) throw new Error("Tap two points on the ruler first (the two ends of a known length).");
      const mm = parseFloat($("rulerMm").value);
      if (!(mm > 0)) throw new Error("Type the ruler length in mm.");
      spec.scale = { kind: "ruler", p1: S.rulerPts[0], p2: S.rulerPts[1], mm, ticks: $("rulerTicks").checked };
    } else if (k === "sheet") {
      if (mode !== "board") throw new Error("The sheet scale needs the 'Pebbles on a sheet / board' surface.");
      spec.scale = { kind: "sheet", paper: $("paper").value, allowCut: $("allowCut").checked };
    } else if (k === "setup") {
      const s = SET.setups[$("setupSel").value];
      if (!s) throw new Error("Choose a saved camera setup (save one from a photo measured with a ruler or sheet).");
      spec.scale = { kind: "known", pxPerMm: s.px_per_mm * S.photo.s, method: `saved camera setup "${$("setupSel").value}"` };
    } else {
      const v = parseFloat($("knownPx").value);
      if (!(v > 0)) throw new Error("Type the scale in px per mm.");
      spec.scale = { kind: "known", pxPerMm: v * S.photo.s, method: "typed px/mm" };
    }
    return spec;
  }
  function progressUI(f, msg) {
    $("runBar").style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + "%";
    if (msg) { $("runMsg").textContent = msg + "…"; status(msg + "…"); }
  }
  async function run(specOverride) {
    if (!S.photo) return toast("Open a photo first.");
    if (S.busy) return;
    let spec;
    try { spec = specOverride || buildSpec(); } catch (e) { toast(e.message, 5000); return; }
    S.busy = true; $("runBtn").classList.add("busy"); $("runBtn").disabled = true; progressUI(0, "Measuring");
    try {
      const res = await Engine.measure(pixels(S.photo), spec, progressUI);
      done(res, spec);
    } catch (e) {
      console.error(e);
      status("Measurement failed."); $("runMsg").textContent = e.message; toast(e.message, 7000);
    } finally {
      S.busy = false; $("runBtn").classList.remove("busy"); $("runBtn").disabled = false; $("runBar").style.width = "0";
    }
  }
  $("runBtn").onclick = () => { saveForm(); run(); };

  function done(res, spec) {
    if (!res.pebbles.length) {
      status("No pebbles found."); $("runMsg").textContent = "";
      toast("No pebbles were found. Check the scale, the surface type and 'Pebbles are'.", 7000); return;
    }
    let g = res.pebbles;
    if (!$("numberOrder").checked) { g.sort((p, q) => p.label - q.label); g.forEach((p) => { p.id = p.label; }); }
    S.result = res; S.grains = g; S.removed = new Set(); S.cal = new Map(); S.undo = []; S.selected = new Set(); S.lastSpec = spec;
    const ss = S.pendingSession;
    if (ss) {
      S.pendingSession = null;
      const s = S.photo.s;
      for (const m of ss.manual || []) {
        const pts = (typeof m.manual_pts === "string" ? JSON.parse(m.manual_pts) : m.manual_pts || []).map((p) => [p[0] * s, p[1] * s]);
        const mp = C.manualPebble(pts, res.scale.pxPerMm);
        S.grains.push(Object.assign(mp, { id: +m.id, label: -(+m.id), x: mp.x, y: mp.y, source: "manual", manual_pts: pts }));
      }
      S.removed = new Set((ss.removed || []).map(Number));
      for (const k of Object.keys(ss.calliper || {})) { const v = ss.calliper[k]; S.cal.set(+k, [v[0] == null ? null : +v[0], v[1] == null ? null : +v[1]]); }
      if (ss.calibration_choice) setCalibChoice(ss.calibration_choice);
    }
    renderStamp(); fit(); fillAll();
    showTab("results");
    const note = [...res.notes, ...(res.scale.notes || [])].filter((n, i, a) => a.indexOf(n) === i).join(" ");
    $("runMsg").textContent = "";
    status(`${g.length} pebbles, ${res.seconds.toFixed(1)} s, scale ${(res.scale.pxPerMm / S.photo.s).toFixed(3)} px/mm.`);
    if (note) toast(note, 7000);
  }

  // ------------------------------------------------------------------ stamp image (field_app.stamp_image)
  const STAMP = { keep: "rgb(60,220,60)", rem: "rgb(230,40,40)", manual: "rgb(255,140,0)" };
  function drawStamp(c, W, H, numbers, base) {
    c.drawImage(base, 0, 0, W, H);
    const lw = Math.max(2, Math.round(Math.max(H, W) / 900));
    c.lineJoin = "round"; c.lineCap = "round";
    for (const pass of [0, 1]) {               // kept pebbles first, then removed ones on top
      c.strokeStyle = pass ? STAMP.rem : STAMP.keep; c.lineWidth = lw;
      c.beginPath();
      for (const g of S.grains) {
        if (!g.contour || S.removed.has(g.id) !== !!pass) continue;
        const p = g.contour;
        c.moveTo(p[0] + 0.5, p[1] + 0.5);
        for (let i = 2; i < p.length; i += 2) c.lineTo(p[i] + 0.5, p[i + 1] + 0.5);
        c.closePath();
      }
      c.stroke();
    }
    for (const g of S.grains) {               // pebbles added by hand: their a and b axes
      if (g.source !== "manual") continue;
      c.strokeStyle = S.removed.has(g.id) ? STAMP.rem : STAMP.manual; c.lineWidth = lw + 1;
      const p = g.manual_pts;
      c.beginPath(); c.moveTo(p[0][0], p[0][1]); c.lineTo(p[1][0], p[1][1]); c.moveTo(p[2][0], p[2][1]); c.lineTo(p[3][0], p[3][1]); c.stroke();
    }
    if (!numbers) return;
    const baseFs = Math.max(H, W) / 2400, pm = pxmm();
    c.textAlign = "center"; c.textBaseline = "alphabetic";
    for (const g of S.grains) {
      const dead = S.removed.has(g.id), txt = String(g.id);
      const tw1 = 20 * txt.length;               // Hershey duplex digits: about 20 px wide, 21 px high at scale 1
      const rp = g.source === "manual" ? Math.hypot(g.manual_pts[2][0] - g.manual_pts[3][0], g.manual_pts[2][1] - g.manual_pts[3][1]) / 2
        : Math.sqrt(Math.max(g.area_mm2 * pm * pm, 1) / Math.PI);
      const fs = Math.min(Math.max(1.1 * rp / tw1, 0.35), Math.max(0.5, baseFs * 1.2));
      const th = Math.max(1, Math.round(2 * fs));
      const tw = tw1 * fs, tht = 21 * fs;
      const rad = Math.floor(Math.max(tw, tht) * 0.62) + 3;
      const x = Math.trunc(g.x), y = Math.trunc(g.y);
      c.beginPath(); c.arc(x, y, rad, 0, 2 * Math.PI);
      c.fillStyle = dead ? "rgb(200,200,200)" : "#fff"; c.fill();
      c.lineWidth = Math.max(1, th - 1); c.strokeStyle = dead ? STAMP.rem : "#000"; c.stroke();
      c.fillStyle = dead ? STAMP.rem : "#000";
      c.font = `700 ${Math.max(6, tht / 0.72).toFixed(1)}px Arial, Helvetica, sans-serif`;
      c.fillText(txt, x, y + tht / 2);
      if (dead) { c.lineWidth = th + 1; c.beginPath(); c.moveTo(x - rad, y - rad); c.lineTo(x + rad, y + rad); c.stroke(); }
    }
  }
  function renderStamp() {
    if (!S.result) { S.stamp = null; return; }
    if (!S.stamp) { S.stamp = document.createElement("canvas"); S.stamp.width = S.photo.W; S.stamp.height = S.photo.H; }
    drawStamp(S.stamp.getContext("2d"), S.photo.W, S.photo.H, $("showNumbers").checked, S.photo.canvas);
  }
  function stampBlob(numbers, quality) {
    const c = document.createElement("canvas"); c.width = S.photo.W; c.height = S.photo.H;
    drawStamp(c.getContext("2d"), c.width, c.height, numbers, S.photo.canvas);
    return new Promise((res) => c.toBlob(res, "image/jpeg", quality || 0.92));
  }
  $("showNumbers").onchange = () => { renderStamp(); draw(); };

  // ------------------------------------------------------------------ viewer: pan, pinch, tap
  const cv = $("viewer"), ctx = cv.getContext("2d");
  const V = { k: 1, x: 0, y: 0, dpr: 1, fitted: false };
  function resizeViewer() {
    const r = cv.getBoundingClientRect(); V.dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(r.width * V.dpr)), h = Math.max(1, Math.round(r.height * V.dpr));
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; return true; }
    return false;
  }
  function fit() {
    if (!S.photo) return;
    resizeViewer();
    const w = S.photo.W, h = S.photo.H;
    V.k = Math.min(cv.width / w, cv.height / h); V.x = (cv.width - w * V.k) / 2; V.y = (cv.height - h * V.k) / 2; V.fitted = true;
  }
  function zoomAt(f, cx, cy) {
    const k = Math.min(60, Math.max(0.02, V.k * f)); f = k / V.k;
    V.x = cx - (cx - V.x) * f; V.y = cy - (cy - V.y) * f; V.k = k; draw();
  }
  function centreOn(x, y) { V.x = cv.width / 2 - x * V.k; V.y = cv.height / 2 - y * V.k; draw(); }
  $("zIn").onclick = () => zoomAt(1.6, cv.width / 2, cv.height / 2);
  $("zOut").onclick = () => zoomAt(1 / 1.6, cv.width / 2, cv.height / 2);
  $("zFit").onclick = () => { fit(); draw(); };
  window.addEventListener("resize", () => { if (resizeViewer()) { fit(); } showTab(S.tab); });

  const ptrs = new Map(); let gesture = null;
  cv.addEventListener("pointerdown", (e) => {
    cv.setPointerCapture(e.pointerId);
    ptrs.set(e.pointerId, { x: e.offsetX * V.dpr, y: e.offsetY * V.dpr });
    if (ptrs.size === 1) gesture = { tap: true, sx: e.offsetX * V.dpr, sy: e.offsetY * V.dpr, vx: V.x, vy: V.y, t: Date.now() };
    else if (ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      gesture = { tap: false, pinch: true, d: Math.hypot(a.x - b.x, a.y - b.y) || 1, k: V.k, vx: V.x, vy: V.y, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    }
  });
  cv.addEventListener("pointermove", (e) => {
    if (!ptrs.has(e.pointerId) || !gesture) return;
    ptrs.set(e.pointerId, { x: e.offsetX * V.dpr, y: e.offsetY * V.dpr });
    if (gesture.pinch && ptrs.size === 2) {
      const [a, b] = [...ptrs.values()];
      const k = Math.min(60, Math.max(0.02, gesture.k * Math.hypot(a.x - b.x, a.y - b.y) / gesture.d));
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      V.x = cx - (gesture.cx - gesture.vx) * k / gesture.k; V.y = cy - (gesture.cy - gesture.vy) * k / gesture.k; V.k = k; draw();
    } else if (!gesture.pinch) {
      const p = ptrs.get(e.pointerId), dx = p.x - gesture.sx, dy = p.y - gesture.sy;
      if (Math.hypot(dx, dy) > 10 * V.dpr) gesture.tap = false;
      if (!gesture.tap) { V.x = gesture.vx + dx; V.y = gesture.vy + dy; draw(); }
    }
  });
  function endPtr(e) {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (gesture && gesture.tap && ptrs.size === 0 && Date.now() - gesture.t < 700) onTap((gesture.sx - V.x) / V.k, (gesture.sy - V.y) / V.k);
    if (ptrs.size === 0) gesture = null;
    else if (gesture && gesture.pinch) { const p = [...ptrs.values()][0]; gesture = { tap: false, sx: p.x, sy: p.y, vx: V.x, vy: V.y }; }
  }
  cv.addEventListener("pointerup", endPtr); cv.addEventListener("pointercancel", endPtr);
  cv.addEventListener("wheel", (e) => { e.preventDefault(); zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.offsetX * V.dpr, e.offsetY * V.dpr); }, { passive: false });

  function onTap(x, y) {
    if (!S.photo || x < 0 || y < 0 || x >= S.photo.W || y >= S.photo.H) return;
    if (S.adding) return addClick(x, y);
    if (S.tab === "setup" && S.scaleKind === "ruler") {
      if (S.rulerPts.length >= 2) S.rulerPts = [];
      S.rulerPts.push([x, y]); rulerChanged(); return;
    }
    if (!S.result) return;
    const g = pebbleAt(x, y); if (!g) return;
    if (S.removed.has(g.id)) { S.removed.delete(g.id); S.undo.push(["restore", [g.id]]); }
    else { S.removed.add(g.id); S.undo.push(["remove", [g.id]]); }
    changed();
    status(`Pebble ${g.id} ${S.removed.has(g.id) ? "removed" : "restored"}.`);
  }
  function inPoly(p, x, y) {
    let inside = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      const xi = p[i] + 0.5, yi = p[i + 1] + 0.5, xj = p[j] + 0.5, yj = p[j + 1] + 0.5;
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function pebbleAt(x, y) {
    for (const g of S.grains) if (g.contour && inPoly(g.contour, x, y)) return g;
    // a number stamp or a hole: the nearest pebble centre (field_app.on_image_click)
    let best = null, bd = Infinity;
    for (const g of S.grains) { const d = Math.hypot(g.x - x, g.y - y); if (d < bd) { bd = d; best = g; } }
    if (best && bd <= Math.sqrt(best.area_mm2) * pxmm() * 0.6) return best;
    return null;
  }

  function draw() {
    if ($("viewerWrap").classList.contains("off")) return;
    resizeViewer();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = "#262826"; ctx.fillRect(0, 0, cv.width, cv.height);
    if (!S.photo) return;
    ctx.setTransform(V.k, 0, 0, V.k, V.x, V.y);
    ctx.imageSmoothingEnabled = V.k < 2;
    ctx.drawImage(S.stamp || S.photo.canvas, 0, 0);
    const u = V.dpr / V.k;        // one screen pixel in photo pixels
    if (S.result && S.result.scale.hull && S.tab === "setup") {
      const p = S.result.scale.hull; ctx.beginPath(); ctx.moveTo(p[0], p[1]);
      for (let i = 2; i < p.length; i += 2) ctx.lineTo(p[i], p[i + 1]);
      ctx.closePath(); ctx.setLineDash([8 * u, 6 * u]); ctx.lineWidth = 2.5 * u; ctx.strokeStyle = "#ffd400"; ctx.stroke(); ctx.setLineDash([]);
    }
    if (S.tab === "setup" && S.scaleKind === "ruler") marks(S.rulerPts.map((p, i) => [p, "#ff3b3b", String(i + 1)]), u, true);
    if (S.adding) marks(S.addPts.map((p, i) => [p, i < 2 ? "#1565c0" : "#d81b60", i < 2 ? "a" : "b"]), u, false);
    for (const id of S.selected) {
      const g = S.grains.find((q) => q.id === id); if (!g) continue;
      const rad = (g.source === "manual" ? Math.hypot(g.manual_pts[0][0] - g.manual_pts[1][0], g.manual_pts[0][1] - g.manual_pts[1][1]) / 2 : Math.sqrt(g.area_mm2 / Math.PI) * pxmm()) + 6 * u;
      ctx.beginPath(); ctx.arc(g.x, g.y, rad, 0, 2 * Math.PI); ctx.lineWidth = 3 * u; ctx.strokeStyle = "#00e5ff"; ctx.stroke();
    }
  }
  function marks(list, u, line) {
    if (line && list.length === 2) {
      ctx.beginPath(); ctx.moveTo(list[0][0][0], list[0][0][1]); ctx.lineTo(list[1][0][0], list[1][0][1]);
      ctx.setLineDash([6 * u, 3 * u]); ctx.lineWidth = 2 * u; ctx.strokeStyle = list[0][1]; ctx.stroke(); ctx.setLineDash([]);
    }
    if (!line && list.length >= 2) {
      for (const [a, b] of [[0, 1], [2, 3]]) if (list[b]) {
        ctx.beginPath(); ctx.moveTo(list[a][0][0], list[a][0][1]); ctx.lineTo(list[b][0][0], list[b][0][1]);
        ctx.lineWidth = 2 * u; ctx.strokeStyle = list[a][1]; ctx.stroke();
      }
    }
    for (const [p, col, txt] of list) {
      ctx.beginPath(); ctx.arc(p[0], p[1], 7 * u, 0, 2 * Math.PI); ctx.lineWidth = 3 * u; ctx.strokeStyle = col; ctx.stroke();
      ctx.beginPath(); ctx.arc(p[0], p[1], 1.5 * u, 0, 2 * Math.PI); ctx.fillStyle = col; ctx.fill();
      ctx.font = `700 ${14 * u}px sans-serif`; ctx.textAlign = "left"; ctx.fillStyle = col; ctx.fillText(txt, p[0] + 10 * u, p[1] - 10 * u);
    }
  }
  function setHint() {
    const h = $("vHint"); $("viewerWrap").classList.toggle("adding", S.adding);
    if (S.adding) h.textContent = ["Add pebble: tap one end of its LONG axis a.", "Tap the other end of a.", "Tap one side of the width b.", "Tap the other side of b."][S.addPts.length] || "";
    else if (!S.photo) h.textContent = "";
    else if (S.tab === "setup" && S.scaleKind === "ruler") h.textContent = S.rulerPts.length < 2 ? `Tap ruler point ${S.rulerPts.length + 1} of 2. Pinch to zoom.` : "Ruler set. Tap again to start over.";
    else if (S.result) h.textContent = "Tap a pebble to remove or restore it. Pinch to zoom.";
    else h.textContent = "Pinch or use + to zoom, drag to move.";
  }

  // ------------------------------------------------------------------ deleting, restoring, adding pebbles
  function changed() { renderStamp(); draw(); fillTable(); summary(); updateValidation(); setHint(); }
  $("delSel").onclick = () => {
    const ids = [...S.selected].filter((i) => !S.removed.has(i));
    if (!ids.length) return toast("Select rows in the table first, or tap a pebble on the photo.");
    ids.forEach((i) => S.removed.add(i)); S.undo.push(["remove", ids]); changed();
    status(`Deleted pebble(s) ${ids.join(", ")}. Undo brings them back.`);
  };
  $("restSel").onclick = () => {
    const ids = [...S.selected].filter((i) => S.removed.has(i));
    if (!ids.length) return toast("Select deleted rows (red) to restore them.");
    ids.forEach((i) => S.removed.delete(i)); S.undo.push(["restore", ids]); changed();
  };
  $("undoBtn").onclick = () => {
    if (!S.undo.length || !S.result) return toast("Nothing to undo.");
    const [act, data] = S.undo.pop();
    if (act === "remove") data.forEach((i) => S.removed.delete(i));
    else if (act === "restore") data.forEach((i) => S.removed.add(i));
    else if (act === "add") { S.grains = S.grains.filter((g) => g.id !== data); S.cal.delete(data); S.selected.delete(data); }
    changed(); status("Undone.");
  };
  function setAdding(on) {
    S.adding = on; S.addPts = [];
    $("addBtn").classList.toggle("on", on); $("addBtn").textContent = on ? "Cancel adding" : "+ Add missed pebble";
    setHint(); draw();
  }
  $("addBtn").onclick = () => {
    if (!S.result) return toast("Measure a photo first.");
    setAdding(!S.adding);
    status(S.adding ? "Add pebble: tap the two ends of its LONG axis a, then the two sides of its width b." : "Adding cancelled.");
  };
  function addClick(x, y) {
    S.addPts.push([x, y]); setHint(); draw();
    if (S.addPts.length < 4) return;
    const nid = S.grains.length ? Math.max(...S.grains.map((g) => g.id)) + 1 : 1;
    const mp = C.manualPebble(S.addPts, pxmm());
    S.grains.push(Object.assign(mp, { id: nid, label: -nid, source: "manual", manual_pts: S.addPts.map((p) => [p[0], p[1]]) }));
    S.undo.push(["add", nid]);
    setAdding(false); changed();
    status(`Added pebble ${nid}: a ${mp.a_mm.toFixed(1)} mm, b ${mp.b_mm.toFixed(1)} mm (orange). Undo removes it.`);
  }

  // ------------------------------------------------------------------ results table
  const COLS = { id: (g) => g.id, a: (g) => g.a_mm, b: (g) => g.b_mm, deq: (g) => g.Deq_mm, ba: (g) => g.ba,
    ca: (g) => (S.cal.get(g.id) || [])[0], cb: (g) => (S.cal.get(g.id) || [])[1], src: (g) => g.source };
  document.querySelectorAll("#tbl th").forEach((th) => (th.onclick = () => {
    const [k, rev] = S.sortKey; S.sortKey = [th.dataset.k, k === th.dataset.k ? !rev : false]; fillTable();
  }));
  function fillTable() {
    const tb = $("tbl").tBodies[0];
    if (!S.result) { tb.innerHTML = ""; return; }
    const [k, rev] = S.sortKey, f = COLS[k] || COLS.id;
    const rows = S.grains.filter((g) => !($("hideRemoved").checked && S.removed.has(g.id))).slice()
      .sort((p, q) => { const a = f(p), b = f(q); const v = a == null ? 1 : b == null ? -1 : a < b ? -1 : a > b ? 1 : 0; return rev ? -v : v; });
    tb.innerHTML = rows.map((g) => {
      const [ca, cb] = S.cal.get(g.id) || [null, null], dead = S.removed.has(g.id);
      const cls = [dead ? "removed" : g.source === "manual" ? "manual" : "", S.selected.has(g.id) ? "sel" : ""].join(" ");
      return `<tr data-id="${g.id}" class="${cls}"><td>${g.id}</td><td>${fmt(g.a_mm)}</td><td>${fmt(g.b_mm)}</td><td>${fmt(g.Deq_mm)}</td><td>${fmt(g.ba, 2)}</td>` +
        `<td class="cal">${ca == null ? "" : fmt(ca)}</td><td class="cal">${cb == null ? "" : fmt(cb)}</td><td>${dead ? "deleted" : g.source === "manual" ? "hand" : ""}</td></tr>`;
    }).join("");
  }
  $("tbl").tBodies[0].addEventListener("click", (e) => {
    const tr = e.target.closest("tr"); if (!tr) return;
    const id = +tr.dataset.id;
    if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
    tr.classList.toggle("sel", S.selected.has(id));
    if (S.selected.has(id)) {
      const g = S.grains.find((q) => q.id === id);
      $("cId").value = id; loadCalEntry();
      if (g) centreOn(g.x, g.y);
    } else draw();
  });
  $("hideRemoved").onchange = fillTable;

  // ------------------------------------------------------------------ summary and size curve
  function calibFactor() {        // field_app._calib_factor: dict(ra, oa, rb, ob, name) or null
    const c = calibChoice();
    if (c === "none" || !S.result) return null;
    if (c === "profile") return SET.active_profile ? profileFactors(SET.active_profile)[0] : null;
    const p = pairs();
    const f = { ra: 1, oa: 0, rb: 1, ob: 0, name: `${c} from this site` };
    for (const ax of ["a", "b"]) {
      const q = p.filter((r) => r[ax + "_cal"] != null);
      if (q.length < 3) continue;
      if (c === "ratio") f["r" + ax] = q.reduce((s, r) => s + r[ax + "_cal"] / r[ax + "_img"], 0) / q.length;
      else f["o" + ax] = q.reduce((s, r) => s + r[ax + "_cal"] - r[ax + "_img"], 0) / q.length;
    }
    return f;
  }
  const isIdentity = (k) => !k || (k.ra === 1 && k.oa === 0 && k.rb === 1 && k.ob === 0);
  function summary() {
    const el = $("summary");
    if (!S.result) { el.innerHTML = '<p class="muted">No measurement yet.</p>'; return; }
    const g = kept(), s = C.summarize(g), fw = g.length ? C.folkWard(g.map((r) => r.b_mm)) : null, k = calibFactor();
    const sc = S.result.scale, site = $("site").value;
    const card = (k_, v, unit) => `<div class="card"><div class="k">${k_}</div><div class="v">${v}${unit ? ` <small>${unit}</small>` : ""}</div></div>`;
    let h = `<div class="wide"><b>${esc(site || S.photo.name)}</b> · ${g.length} pebbles (removed ${S.removed.size}) · ${(sc.pxPerMm / S.photo.s).toFixed(4)} px/mm (${esc(sc.method)})</div>`;
    if (g.length) {
      h += card("b D16", fmt(s.D16_b), "mm") + card("b D50", fmt(s.D50_b), "mm") + card("b D84", fmt(s.D84_b), "mm");
      h += card("a D16", fmt(s.D16_a), "mm") + card("a D50", fmt(s.D50_a), "mm") + card("a D84", fmt(s.D84_a), "mm");
      h += card("Deq D50", fmt(s.D50_Deq), "mm") + card("median b/a", fmt(s.median_ba, 2)) + card("sorting (D84/D16)^0.5", fmt(s.sorting_b, 2));
      if (fw) h += `<div class="wide">Folk &amp; Ward (b): mean ${fmt(fw.mean_mm)} mm (${fmt(fw.mean_phi, 2)} φ), sorting ${fmt(fw.sorting_phi, 2)} φ – ${fw.sorting_class}</div>`;
      if (k && !isIdentity(k)) h += `<div class="wide"><b>Calibrated (${esc(k.name)})</b>: b D50 ${fmt(s.D50_b * k.rb + k.ob)} mm, a D50 ${fmt(s.D50_a * k.ra + k.oa)} mm</div>`;
    }
    const notes = [...(S.result.notes || []), ...(sc.notes || [])].filter((n, i, a) => a.indexOf(n) === i);
    for (const n of notes) h += `<div class="note">${esc(n)}</div>`;
    el.innerHTML = h;
    drawGsd();
  }
  function plotSetup(canvas) {
    const r = canvas.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    canvas.width = Math.max(10, Math.round(r.width * d)); canvas.height = Math.max(10, Math.round(r.height * d));
    const c = canvas.getContext("2d"); c.setTransform(d, 0, 0, d, 0, 0); c.clearRect(0, 0, r.width, r.height);
    c.font = "11px system-ui, sans-serif"; c.fillStyle = "#555"; c.strokeStyle = "#999"; c.lineWidth = 1;
    return { c, W: r.width, H: r.height };
  }
  function drawGsd() {
    const canvas = $("gsd"); if (!canvas.offsetParent) return;
    const { c, W, H } = plotSetup(canvas);
    const g = S.result ? kept() : [];
    const L = 42, R = W - 10, T = 10, B = H - 28;
    c.beginPath(); c.moveTo(L, T); c.lineTo(L, B); c.lineTo(R, B); c.stroke();
    c.textAlign = "right"; for (const p of [0, 50, 100]) { const y = B - (B - T) * p / 100; c.fillText(p, L - 4, y + 4); }
    c.save(); c.translate(11, (T + B) / 2); c.rotate(-Math.PI / 2); c.textAlign = "center"; c.fillText("% finer", 0, 0); c.restore();
    c.textAlign = "center"; c.fillText("size (mm, log scale)", (L + R) / 2, H - 3);
    if (g.length < 2) return;
    const all = g.flatMap((r) => [r.a_mm, r.b_mm]).filter((v) => v > 0);
    const lo = Math.log10(Math.min(...all) * 0.9), hi = Math.log10(Math.max(...all) * 1.1);
    const X = (v) => L + (R - L) * (Math.log10(v) - lo) / (hi - lo);
    for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) for (const m of [1, 2, 5]) {
      const v = m * 10 ** e; if (Math.log10(v) < lo || Math.log10(v) > hi) continue;
      c.fillText(v >= 1 ? String(v) : v.toFixed(1), X(v), B + 13);
      c.strokeStyle = "#eee"; c.beginPath(); c.moveTo(X(v), T); c.lineTo(X(v), B); c.stroke();
    }
    const bs = g.map((r) => r.b_mm);
    c.setLineDash([2, 3]); c.strokeStyle = "#999";
    for (const p of [16, 50, 84]) { const x = X(C.percentile(bs, p)); c.beginPath(); c.moveTo(x, T); c.lineTo(x, B); c.stroke(); }
    c.setLineDash([]);
    for (const [col, lab, color] of [["b_mm", "b", "#c8324a"], ["a_mm", "a", "#1f3fbf"]]) {
      const v = g.map((r) => r[col]).sort((p, q) => p - q);
      c.strokeStyle = color; c.lineWidth = 2; c.beginPath();
      v.forEach((x, i) => { const px = X(x), py = B - (B - T) * (i + 1) / v.length; if (i) c.lineTo(px, py); else c.moveTo(px, py); });
      c.stroke(); c.lineWidth = 1;
      c.fillStyle = color; c.textAlign = "left"; c.fillText(lab, R - (lab === "b" ? 34 : 18), B - 8);
    }
  }

  // ------------------------------------------------------------------ calliper entry (tab 3)
  function loadCalEntry() {
    const id = parseInt($("cId").value, 10), v = S.cal.get(id) || [null, null];
    $("cA").value = v[0] == null ? "" : v[0]; $("cB").value = v[1] == null ? "" : v[1];
  }
  $("cId").addEventListener("change", loadCalEntry);
  function saveCal(next) {
    if (!S.result) return toast("Measure a photo first.");
    const id = parseInt($("cId").value, 10);
    if (!Number.isFinite(id)) return toast("Pebble number must be a whole number.");
    if (!S.grains.some((g) => g.id === id)) return toast(`There is no pebble ${id} in this photo.`);
    const ta = $("cA").value.trim(), tb = $("cB").value.trim();
    let a = ta ? parseFloat(ta) : null, b = tb ? parseFloat(tb) : null;
    if ((ta && !Number.isFinite(a)) || (tb && !Number.isFinite(b))) return toast("a and b must be numbers in mm.");
    if (a != null && b != null && b > a) { [a, b] = [b, a]; toast(`Pebble ${id}: b was larger than a, values swapped so that a ≥ b.`); }
    if (a == null && b == null) S.cal.delete(id); else S.cal.set(id, [a, b]);
    fillTable(); updateValidation(); summary();
    if (next) {
      const ids = S.grains.map((g) => g.id).filter((i) => !S.removed.has(i)).sort((p, q) => p - q);
      const nxt = ids.find((i) => i > id);
      if (nxt != null) { $("cId").value = nxt; loadCalEntry(); }
      $("cA").focus();
    }
  }
  $("cSave").onclick = () => saveCal(true);
  $("cDel").onclick = () => { S.cal.delete(parseInt($("cId").value, 10)); $("cA").value = ""; $("cB").value = ""; fillTable(); updateValidation(); summary(); };
  $("cId").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadCalEntry(); $("cA").focus(); } });
  $("cA").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); $("cB").focus(); } });
  $("cB").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveCal(true); } });
  function parseCsv(text) {
    const lines = text.replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
    if (!lines.length) return [];
    const sep = [",", ";", "\t"].map((s) => [s, lines[0].split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
    const split = (l) => { const out = []; let cur = "", q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur); cur = ""; } else cur += ch; } out.push(cur); return out.map((x) => x.trim()); };
    const head = split(lines[0]).map((h) => h.toLowerCase());
    return lines.slice(1).map((l) => { const v = split(l), o = {}; head.forEach((h, i) => (o[h] = v[i])); return o; });
  }
  $("importCal").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    if (!S.result) return toast("Measure a photo first.");
    const rows = parseCsv(await f.text());
    const keys = rows.length ? Object.keys(rows[0]) : [];
    const pick = (opts) => keys.find((k) => opts.includes(k));
    const cid = pick(["id", "pebble", "pebble no.", "pebble_no", "no", "number"]);
    const ca = pick(["a", "a_mm", "a (mm)", "a calliper (mm)"]), cb = pick(["b", "b_mm", "b (mm)", "b calliper (mm)"]);
    if (!cid || !ca || !cb) return toast("The file needs columns named id, a and b.", 6000);
    const valid = new Set(S.grains.map((g) => g.id)), missing = []; let k = 0;
    for (const r of rows) {
      const id = Math.trunc(parseFloat(r[cid])), a = parseFloat(r[ca]), b = parseFloat(r[cb]);
      if (!Number.isFinite(id) || !Number.isFinite(a) || !Number.isFinite(b)) continue;
      if (!valid.has(id)) { missing.push(id); continue; }
      S.cal.set(id, [Math.max(a, b), Math.min(a, b)]); k++;
    }
    if (missing.length) toast(`These numbers are not pebbles in this photo and were skipped: ${missing.join(", ")}`, 7000);
    fillTable(); updateValidation(); summary();
    status(`Imported calliper values for ${k} pebbles.`);
  };

  function pairs() {       // field_app._pairs: kept pebbles with calliper values
    const out = [];
    for (const g of kept()) if (S.cal.has(g.id)) { const [a, b] = S.cal.get(g.id); out.push({ id: g.id, a_img: g.a_mm, b_img: g.b_mm, a_cal: a, b_cal: b }); }
    return out;
  }
  const calibChoice = () => document.querySelector("input[name=calib]:checked").value;
  function setCalibChoice(v) { const r = document.querySelector(`input[name=calib][value="${v}"]`); if (r) r.checked = true; }
  document.querySelectorAll("input[name=calib]").forEach((r) => r.addEventListener("change", () => { updateValidation(); summary(); }));

  function updateValidation() {
    $("activeProf").textContent = SET.active_profile || "none";
    renderCalList();
    const t = $("valTxt"), p = pairs();
    if (!p.length) {
      t.textContent = "No calliper values yet.\n\nMark the numbered pebbles on the bar, measure them with the calliper and type a and b here. 10–20 pebbles across the size range give a useful check.";
      plotVal(null); return;
    }
    const sb = C.pairedStats(p.map((r) => r.b_img), p.map((r) => (r.b_cal == null ? NaN : r.b_cal)));
    const sa = C.pairedStats(p.map((r) => r.a_img), p.map((r) => (r.a_cal == null ? NaN : r.a_cal)));
    const ct = C.calibrationTest(p.map((r) => r.b_img), p.map((r) => (r.b_cal == null ? NaN : r.b_cal)));
    const pad = (s, n) => String(s).padStart(n);
    const f2 = (k, nd) => pad(fmt(sb[k], nd), 10) + "  " + pad(fmt(sa[k], nd), 10);
    const L = [`Pebbles checked: b ${sb.n || 0},  a ${sa.n || 0}`, "", "                 b-axis      a-axis"];
    if (sb.n) {
      L.push(`Bias (mm)      ${f2("bias", 2)}`, `Mean error (%) ${f2("mae_pct", 1)}`, `RMSE (mm)      ${f2("rmse", 2)}`, `Ratio img/cal  ${f2("ratio", 3)}`,
        `95% limits b   ${fmt(sb.loa_low)} to ${fmt(sb.loa_high)} mm`, "");
      L.push("Calibration test (b, leave one pebble out):");
      L.push(`  none   error ${pad(fmt(ct.none.mae), 5)} %`);
      for (const m of ["ratio", "offset"]) if (ct[m]) L.push(`  ${m.padEnd(6)} error ${pad(fmt(ct[m].mae), 5)} %   (${m === "ratio" ? "×" : "+"}${ct[m].value.toFixed(3)})`);
      if (ct.none.mae > 30) {
        L.push("→ Error above 30 %: check that the numbers in the calliper sheet are the stamp", "  numbers of THIS measurement, and that the scale is right. Do not calibrate.");
      } else if (ct.ratio) {
        let best = "none"; for (const m of ["ratio", "offset"]) if (ct[m].mae < ct[best].mae) best = m;
        if (best === "none" || ct[best].mae > ct.none.mae - 1.0) L.push("→ Calibration does not help here: keep 'No calibration'.");
        else L.push(`→ ${best} lowers the error by ${(ct.none.mae - ct[best].mae).toFixed(1)} points; you may apply it.`);
      } else if ((sb.n || 0) < 3) L.push("  (needs at least 3 pebbles)");
    }
    t.textContent = L.join("\n");
    plotVal(p);
  }
  function renderCalList() {
    const ids = [...S.cal.keys()].sort((a, b) => a - b);
    $("calList").innerHTML = ids.length ? ids.map((id) => { const [a, b] = S.cal.get(id); return `<button data-id="${id}">${id}: ${a == null ? "–" : a} / ${b == null ? "–" : b}</button>`; }).join("")
      : '<span class="muted small">None yet.</span>';
  }
  $("calList").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; $("cId").value = b.dataset.id; loadCalEntry(); $("cA").focus(); };
  function plotVal(p) {
    const canvas = $("valPlot"); if (!canvas.offsetParent) return;
    const { c, W, H } = plotSetup(canvas);
    const q = (p || []).filter((r) => r.b_cal != null);
    const w2 = W / 2, T = 10, B = H - 30;
    const panel = (x0, x1, xl, yl) => {
      c.strokeStyle = "#999"; c.beginPath(); c.moveTo(x0, T); c.lineTo(x0, B); c.lineTo(x1, B); c.stroke();
      c.fillStyle = "#555"; c.textAlign = "center"; c.fillText(xl, (x0 + x1) / 2, H - 4);
      c.save(); c.translate(x0 - 26, (T + B) / 2); c.rotate(-Math.PI / 2); c.fillText(yl, 0, 0); c.restore();
    };
    const L1 = 40, R1 = w2 - 8, L2 = w2 + 40, R2 = W - 8;
    panel(L1, R1, "b calliper (mm)", "b image (mm)"); panel(L2, R2, "mean b (mm)", "image − calliper");
    if (!q.length) return;
    const m = Math.max(...q.map((r) => Math.max(r.b_cal, r.b_img))) * 1.1;
    const X1 = (v) => L1 + (R1 - L1) * v / m, Y1 = (v) => B - (B - T) * v / m;
    c.setLineDash([4, 3]); c.strokeStyle = "#888"; c.beginPath(); c.moveTo(X1(0), Y1(0)); c.lineTo(X1(m), Y1(m)); c.stroke(); c.setLineDash([]);
    c.textAlign = "right"; c.fillStyle = "#555"; c.fillText(m.toFixed(0), L1 - 3, T + 8); c.textAlign = "center"; c.fillText(m.toFixed(0), R1, B + 12);
    for (const r of q) {
      c.fillStyle = "#c8324a"; c.beginPath(); c.arc(X1(r.b_cal), Y1(r.b_img), 3.5, 0, 7); c.fill();
      c.fillStyle = "#333"; c.font = "9px sans-serif"; c.textAlign = "left"; c.fillText(r.id, X1(r.b_cal) + 4, Y1(r.b_img) - 3);
    }
    c.font = "11px system-ui, sans-serif";
    const mean = q.map((r) => (r.b_cal + r.b_img) / 2), d = q.map((r) => r.b_img - r.b_cal);
    const mx = Math.max(...mean) * 1.1, dm = Math.max(1, ...d.map(Math.abs)) * 1.3;
    const X2 = (v) => L2 + (R2 - L2) * v / mx, Y2 = (v) => (T + B) / 2 - (B - T) / 2 * v / dm;
    c.strokeStyle = "#888"; c.beginPath(); c.moveTo(L2, Y2(0)); c.lineTo(R2, Y2(0)); c.stroke();
    if (d.length > 1) {
      const mu = d.reduce((s, x) => s + x, 0) / d.length, sd = Math.sqrt(d.reduce((s, x) => s + (x - mu) ** 2, 0) / (d.length - 1));
      c.setLineDash([2, 3]); c.strokeStyle = "#1f3fbf";
      for (const v of [mu, mu - 1.96 * sd, mu + 1.96 * sd]) { c.beginPath(); c.moveTo(L2, Y2(v)); c.lineTo(R2, Y2(v)); c.stroke(); }
      c.setLineDash([]);
    }
    c.fillStyle = "#1f3fbf"; q.forEach((r, i) => { c.beginPath(); c.arc(X2(mean[i]), Y2(d[i]), 3.5, 0, 7); c.fill(); });
    c.fillStyle = "#555"; c.textAlign = "right"; c.fillText("+" + dm.toFixed(0), L2 - 3, T + 8); c.fillText("−" + dm.toFixed(0), L2 - 3, B);
  }

  // ------------------------------------------------------------------ calibration profiles (tab 4)
  function profileFactors(name) {
    const prof = SET.profiles[name];
    if (!prof || !prof.pairs.length) return [null, null];
    const t = C.profileTest(prof.pairs.map((q) => ({ site: q.site, a_img: +q.a_img, b_img: +q.b_img, a_cal: q.a_cal == null ? NaN : +q.a_cal, b_cal: q.b_cal == null ? NaN : +q.b_cal })));
    const f = { ra: 1, oa: 0, rb: 1, ob: 0, name };
    for (const ax of ["a", "b"]) {
      if (t[ax] && t[ax].best === "ratio") f["r" + ax] = t[ax].ratio;
      else if (t[ax] && t[ax].best === "offset") f["o" + ax] = t[ax].offset;
    }
    return [f, t];
  }
  function fillProfiles(want) {
    const sel = $("profSel"), names = Object.keys(SET.profiles), cur = want != null ? want : sel.value;
    sel.innerHTML = '<option value="">— choose a profile —</option>' + names.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("");
    sel.value = names.includes(cur) ? cur : names.includes(SET.active_profile) ? SET.active_profile : "";
  }
  function showProfile() {
    const t = $("profTxt"), name = $("profSel").value;
    $("activeProf").textContent = SET.active_profile || "none";
    if (!name) { t.textContent = "No profile chosen. Type a name and press 'New' to start one." + (SET.active_profile ? "\n\nIn use: " + SET.active_profile : ""); return; }
    const [, res] = profileFactors(name), prof = SET.profiles[name];
    const sites = [...new Set(prof.pairs.map((q) => q.site))].sort(natCmp);
    const L = [`Profile: ${name}`, `Sites: ${sites.length}   pebbles: ${prof.pairs.length}`];
    if (sites.length) L.push("  " + sites.join(", ").slice(0, 200));
    if (res && res.b) {
      L.push("", `Test (${res.scheme}), mean error %:`, "            none   ratio  offset   use");
      for (const ax of ["b", "a"]) if (res[ax]) {
        const m = res[ax].mae, best = res[ax].best;
        const fac = best === "ratio" ? `×${res[ax].ratio.toFixed(3)}` : best === "offset" ? `${res[ax].offset >= 0 ? "+" : ""}${res[ax].offset.toFixed(2)} mm` : "none";
        L.push(`  ${ax}-axis  ${fmt(m.none).padStart(6)} ${fmt(m.ratio).padStart(6)} ${fmt(m.offset).padStart(7)}   ${fac}`);
      }
      if (res.n_sites < 3) L.push("  (fewer than 3 sites: tested by leaving out one pebble; add sites for a real test)");
      if (res.b.mae.none > 30) L.push("  ! error above 30 %: check numbering and scale of the sites in this profile");
    } else L.push("Add calliper pebbles from at least one site.");
    L.push("", "In use for measurements: " + (SET.active_profile || "none"));
    t.textContent = L.join("\n");
  }
  $("profSel").onchange = showProfile;
  $("profNew").onclick = () => {
    const name = $("profName").value.trim();
    if (!name) return toast("Type a name for the new profile first.");
    if (SET.profiles[name]) return toast("A profile with this name exists already.");
    SET.profiles[name] = { created: new Date().toISOString().slice(0, 10), pairs: [] };
    saveSettings(); $("profName").value = ""; fillProfiles(name); showProfile();
  };
  $("profDel").onclick = (e) => {
    const n = $("profSel").value; if (!n) return;
    if (!confirmTap(e.currentTarget)) return;
    delete SET.profiles[n];
    if (SET.active_profile === n) stopProfile();
    saveSettings(); fillProfiles(""); showProfile();
  };
  function addSiteToProfile(name) {
    const p = pairs().filter((r) => r.b_cal != null);
    if (!p.length) { toast("Type or import calliper values for this photo first (tab 3)."); return; }
    if (!name) {
      const names = Object.keys(SET.profiles);
      name = $("profSel").value || (names.length === 1 ? names[0] : "");
      if (!name) { showTab("prof"); toast("Choose or create a profile here, then press 'Add this site's calliper pebbles'.", 6000); return; }
    }
    const prof = SET.profiles[name], site = $("site").value || stem(S.photo && S.photo.name) || "site";
    prof.pairs = prof.pairs.filter((q) => q.site !== site);
    for (const r of pairs()) prof.pairs.push({ site, id: r.id, a_img: r.a_img, b_img: r.b_img, a_cal: r.a_cal, b_cal: r.b_cal });
    prof.updated = new Date().toISOString().slice(0, 10);
    saveSettings(); fillProfiles(name); showProfile(); showTab("prof");
    status(`Added ${pairs().length} calliper pebbles of '${site}' to profile '${name}'.`);
  }
  $("profAdd").onclick = () => addSiteToProfile($("profSel").value);
  $("addToProf").onclick = () => addSiteToProfile();
  function useProfile() {
    const n = $("profSel").value; if (!n) return toast("Choose a profile first.");
    SET.active_profile = n; saveSettings(); setCalibChoice("profile"); showProfile(); updateValidation(); summary();
    const [f] = profileFactors(n);
    const msg = isIdentity(f) ? "no correction (the test showed no gain)" : `b ×${f.rb.toFixed(3)} ${f.ob >= 0 ? "+" : ""}${f.ob.toFixed(2)} mm, a ×${f.ra.toFixed(3)} ${f.oa >= 0 ? "+" : ""}${f.oa.toFixed(2)} mm`;
    status(`Using profile '${n}': ${msg}`); toast(`Using profile '${n}': ${msg}`);
  }
  function stopProfile() {
    SET.active_profile = ""; saveSettings();
    if (calibChoice() === "profile") setCalibChoice("none");
    showProfile(); updateValidation(); summary();
  }
  $("profUse").onclick = useProfile;
  $("profStop").onclick = stopProfile;
  $("profExport").onclick = () => {
    const n = $("profSel").value; if (!n) return toast("Choose a profile first.");
    const data = JSON.stringify({ pygrain_profile: n, version: VERSION, profile: SET.profiles[n] }, null, 1);
    shareFiles([{ name: `${safeName(n)}_profile.json`, mime: "application/json", data }]);
  };
  $("profImport").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      if (!j.profile || !Array.isArray(j.profile.pairs)) throw new Error("not a PyGrain profile file");
      let name = String(j.pygrain_profile || stem(f.name)); while (SET.profiles[name]) name += " (copy)";
      SET.profiles[name] = { created: j.profile.created || "", updated: j.profile.updated || "", pairs: j.profile.pairs.filter((q) => q && q.site != null) };
      saveSettings(); fillProfiles(name); showProfile(); toast(`Loaded profile "${name}".`);
    } catch (err) { toast("Could not read the profile file: " + err.message, 6000); }
  };

  // ------------------------------------------------------------------ files: share on the phone, download on a computer
  const claudeDownloads = window.claude && window.claude.use ? window.claude.use("downloads").catch(() => null) : Promise.resolve(null);
  const toBlob = (f) => (f.data instanceof Blob ? f.data : new Blob([f.data], { type: f.mime }));
  async function shareFiles(files, zipName) {
    try {
      const cap = window.Capacitor;
      if (cap && cap.isNativePlatform && cap.isNativePlatform() && cap.Plugins.Filesystem && cap.Plugins.Share) {
        const uris = [];
        for (const f of files) {
          const b64 = await new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(toBlob(f)); });
          const w = await cap.Plugins.Filesystem.writeFile({ path: f.name, data: b64, directory: "CACHE" });
          try { await cap.Plugins.Filesystem.writeFile({ path: "PyGrain/" + f.name, data: b64, directory: "DOCUMENTS", recursive: true }); } catch (e) { /* the share sheet is enough */ }
          uris.push(w.uri);
        }
        await cap.Plugins.Share.share({ title: files.length === 1 ? files[0].name : "PyGrain results", files: uris });
        return;
      }
      let list = files;
      if (files.length > 1 && zipName) list = [{ name: zipName, mime: "application/zip", data: await zipOf(files) }];
      const dl = await claudeDownloads;
      if (dl) {
        for (const f of list) {
          try { await dl.save({ filename: f.name, data: toBlob(f) }); toast(`Saved ${f.name}`); }
          catch (e) { if (e && e.code !== "declined") toast("This view cannot save files: " + (e.message || e.code)); }
        }
        return;
      }
      const fl = list.map((f) => new File([toBlob(f)], f.name, { type: f.mime }));
      if (navigator.canShare && /Android|iPhone|iPad/i.test(navigator.userAgent) && navigator.canShare({ files: fl })) {
        try { await navigator.share({ files: fl, title: fl.length === 1 ? fl[0].name : "PyGrain results" }); return; } catch (e) { if (e.name === "AbortError") return; }
      }
      for (const f of fl) {
        const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
      toast(`Saved ${list.map((f) => f.name).join(", ")}`);
    } catch (e) { console.error(e); toast("Could not save: " + (e.message || e), 6000); }
  }
  async function zipOf(files) {
    const parts = [];
    for (const f of files) parts.push({ name: f.name, data: new Uint8Array(await toBlob(f).arrayBuffer()) });
    return X.zip(parts);
  }

  // ------------------------------------------------------------------ export (field_app.export_to / write_workbook)
  function exportInfo() {
    const k = calibFactor(), sc = S.result.scale;
    return Object.assign({
      site: $("site").value, photo: S.photo.name, date: now().s, surface: SURFACE_LABEL[surface()],
      px_per_mm: r2(sc.pxPerMm / S.photo.s, 5), scale_method: sc.method, min_b_mm: $("minB").value,
      calibration: k ? k.name : "none", notes: $("notes").value,
    }, S.photo.exif);
  }
  function grainRowsForExport() {     // positions in the pixels of the photo as taken
    const s = S.photo.s;
    return S.grains.map((g) => {
      const [ca, cb] = S.cal.get(g.id) || [null, null];
      return Object.assign({}, g, { x_px: g.x / s, y_px: g.y / s, cal_a: ca, cal_b: cb });
    });
  }
  function workbook(info, grains, calib, stampJpeg, stampW, stampH) {
    const wb = new X.Workbook();
    const st = (o) => wb.style(o);
    const bold = st({ bold: true }), norm = 0, ital = st({ italic: true });
    const HEAD = "DDEBF7", INPUT = "FFF2CC";
    // ---- Info
    const ws = wb.sheet("Info");
    const rows = [["PyGrain Field", `version ${VERSION} (mobile)`], ["Site", info.site || ""], ["Photo", info.photo || ""], ["Date", info.date || ""],
      ["Surface type", info.surface || ""], ["Scale (px per mm)", info.px_per_mm], ["Scale method", info.scale_method || ""],
      ["Smallest pebble kept, b (mm)", info.min_b_mm], ["Calibration applied", info.calibration || "none"],
      ["b: calibration ratio (multiply)", calib ? calib.rb : 1.0], ["b: calibration offset (add, mm)", calib ? calib.ob : 0.0],
      ["a: calibration ratio (multiply)", calib ? calib.ra : 1.0], ["a: calibration offset (add, mm)", calib ? calib.oa : 0.0],
      ["Notes", info.notes || ""], ["Photo taken (EXIF)", info.date_taken || ""],
      ["Latitude, longitude (EXIF)", info.lat != null ? `${info.lat}, ${info.lon}` : ""], ["", ""],
      ["How to use", "Type calliper a and b (mm) in the yellow columns of 'Pebbles' for the numbered pebbles you measured. 'Validation' and 'Summary' update automatically. Removed outlines are not listed."]];
    const numFmtInfo = { 6: "0.0000", 10: "0.0000", 12: "0.0000", 11: "0.00", 13: "0.00" };
    rows.forEach(([k, v], i) => {
      const r = i + 1;
      ws.set(r, 1, { v: k, s: bold });
      let val = v;
      if (r === 8) { const n = parseFloat(v); val = Number.isFinite(n) && String(n) === String(v).trim() ? n : v; }
      ws.set(r, 2, { v: val, s: st(Object.assign({}, numFmtInfo[r] ? { fmt: numFmtInfo[r] } : {}, r === 18 ? { wrap: true } : {})) });
    });
    ws.widths = { 1: 30, 2: 70 };
    // ---- Pebbles
    const g = grains.filter((r) => !S.removed.has(r.id));
    const wp = wb.sheet("Pebbles");
    const cols = ["Pebble no.", "x (px)", "y (px)", "a image (mm)", "b image (mm)", "Deq image (mm)", "b/a", "Area (mm2)", "a calliper (mm)", "b calliper (mm)",
      "a diff (mm)", "b diff (mm)", "b error (%)", "a corrected (mm)", "b corrected (mm)", "Source"];
    cols.forEach((h, j) => wp.set(1, j + 1, { v: h, s: st({ bold: true, fill: j === 8 || j === 9 ? INPUT : HEAD, wrap: true, center: true, borderBottom: "999999" }) }));
    const f2 = st({ fmt: "0.00" }), fIn = st({ fill: INPUT, fmt: "0.00" });
    const rb = calib ? calib.rb : 1, ob = calib ? calib.ob : 0, ra = calib ? calib.ra : 1, oa = calib ? calib.oa : 0;
    const colVals = { D: [], E: [], F: [], I: [], J: [], K: [], L: [], M: [], O: [] };
    g.forEach((r, i) => {
      const k = i + 2;
      const vals = [r.id, r2(r.x_px, 1), r2(r.y_px, 1), r2(r.a_mm, 2), r2(r.b_mm, 2), r2(r.Deq_mm, 2), r2(r.ba, 3), r2(r.area_mm2, 1)];
      vals.forEach((v, j) => wp.set(k, j + 1, { v, s: [3, 4, 5].includes(j) ? f2 : norm }));
      const ca = r.cal_a == null ? null : r2(r.cal_a, 2), cb = r.cal_b == null ? null : r2(r.cal_b, 2);
      wp.set(k, 9, { v: ca, s: fIn }); wp.set(k, 10, { v: cb, s: fIn });
      const D = vals[3], E = vals[4];
      const K = ca == null ? "" : D - ca, L = cb == null ? "" : E - cb, M = cb == null ? "" : Math.abs(E - cb) / cb * 100;
      wp.set(k, 11, { f: `IF(I${k}="","",D${k}-I${k})`, v: K, s: f2 });
      wp.set(k, 12, { f: `IF(J${k}="","",E${k}-J${k})`, v: L, s: f2 });
      wp.set(k, 13, { f: `IF(J${k}="","",ABS(E${k}-J${k})/J${k}*100)`, v: M, s: f2 });
      wp.set(k, 14, { f: `D${k}*Info!$B$12+Info!$B$13`, v: D * ra + oa, s: f2 });
      wp.set(k, 15, { f: `E${k}*Info!$B$10+Info!$B$11`, v: E * rb + ob, s: f2 });
      wp.set(k, 16, { v: r.source || "auto" });
      colVals.D.push(D); colVals.E.push(E); colVals.F.push(vals[5]); colVals.O.push(E * rb + ob);
      if (ca != null) { colVals.I.push(ca); colVals.K.push(K); }
      if (cb != null) { colVals.J.push(cb); colVals.L.push(L); colVals.M.push(M); }
    });
    [9, 8, 8, 11, 11, 11, 7, 10, 12, 12, 10, 10, 10, 12, 12, 9].forEach((w, j) => (wp.widths[j + 1] = w));
    wp.heights[1] = 32; wp.freeze = [2, 2];
    const last = Math.max(g.length + 1, 2);
    // ---- Summary
    const sm = wb.sheet("Summary");
    sm.set(1, 1, { v: "Number-based percentiles (mm). Image values use all pebbles listed; calliper values use the pebbles typed in.", s: ital });
    const hdr = ["Statistic", "b image", "a image", "Deq image", "b corrected", "b calliper", "a calliper"];
    hdr.forEach((h, j) => sm.set(3, j + 1, { v: h, s: st({ bold: true, fill: HEAD }) }));
    const rng = { "b image": ["E", colVals.E], "a image": ["D", colVals.D], "Deq image": ["F", colVals.F], "b corrected": ["O", colVals.O], "b calliper": ["J", colVals.J], "a calliper": ["I", colVals.I] };
    const stats = [["n", null], ...[10, 16, 25, 50, 75, 84, 90].map((p) => [`D${p}`, p / 100]), ["Mean", "mean"]];
    const f0 = st({ fmt: "0" }), f1 = st({ fmt: "0.0" });
    stats.forEach(([lab, p], i) => {
      const row = i + 4;
      sm.set(row, 1, { v: lab, s: bold });
      hdr.slice(1).forEach((h, j) => {
        const [col, vals] = rng[h], R = `Pebbles!${col}2:${col}${last}`;
        let f, v;
        if (p === null) { f = `COUNT(${R})`; v = vals.length; }
        else if (p === "mean") { f = `IF(COUNT(${R})=0,"",AVERAGE(${R}))`; v = vals.length ? vals.reduce((s, x) => s + x, 0) / vals.length : ""; }
        else { f = `IF(COUNT(${R})=0,"",PERCENTILE(${R},${p}))`; v = vals.length ? C.percentile(vals, p * 100) : ""; }
        sm.set(row, j + 2, { f, v, s: p === null ? f0 : f1 });
      });
    });
    sm.set(14, 1, { v: "Sorting (D84/D16)^0.5 of b image", s: bold });
    const E = colVals.E, sD16 = E.length ? C.percentile(E, 16) : "", sD84 = E.length ? C.percentile(E, 84) : "";
    sm.set(14, 2, { f: 'IF(B6="","",SQRT(B10/B6))', v: E.length ? Math.sqrt(sD84 / sD16) : "", s: f2 });
    const ER = `Pebbles!E2:E${last}`;
    const ph = {}; for (const x of [5, 16, 25, 50, 75, 84, 95]) ph[x] = `(-LOG(PERCENTILE(${ER},${r2((100 - x) / 100, 2)}),2))`;
    const fw = C.folkWard(E);
    const fwRows = [["Folk & Ward mean, Mz (phi)", `(${ph[16]}+${ph[50]}+${ph[84]})/3`, "0.00", fw && fw.mean_phi],
      ["Folk & Ward mean (mm)", null, "0.0", fw && fw.mean_mm],
      ["Folk & Ward sorting, sigma_I (phi)", `(${ph[84]}-${ph[16]})/4+(${ph[95]}-${ph[5]})/6.6`, "0.00", fw && fw.sorting_phi],
      ["Folk & Ward skewness, Sk_I", `(${ph[16]}+${ph[84]}-2*${ph[50]})/(2*(${ph[84]}-${ph[16]}))+(${ph[5]}+${ph[95]}-2*${ph[50]})/(2*(${ph[95]}-${ph[5]}))`, "0.00", fw && fw.skewness],
      ["Folk & Ward kurtosis, K_G", `(${ph[95]}-${ph[5]})/(2.44*(${ph[75]}-${ph[25]}))`, "0.00", fw && fw.kurtosis]];
    fwRows.forEach(([lab, f, nf, v], i) => {
      const row = 16 + i;
      sm.set(row, 1, { v: lab, s: bold });
      sm.set(row, 2, { f: row === 17 ? 'IF(B16="","",2^(-B16))' : `IF(COUNT(${ER})<5,"",${f})`, v: fw && Number.isFinite(v) ? v : "", s: st({ fmt: nf }) });
    });
    sm.widths = { 1: 36, 2: 13, 3: 13, 4: 13, 5: 13, 6: 13, 7: 13 };
    // ---- Validation
    const va = wb.sheet("Validation");
    va.set(1, 1, { v: "Agreement of image and calliper values for the same numbered pebbles (difference = image - calliper).", s: ital });
    ["Statistic", "b-axis", "a-axis"].forEach((h, j) => va.set(3, j + 1, { v: h, s: st({ bold: true, fill: HEAD }) }));
    const P = (c) => `Pebbles!${c}2:${c}${last}`;
    const K_ = P("K"), L_ = P("L"), M_ = P("M"), I_ = P("I"), J_ = P("J"), D_ = P("D"), E_ = P("E");
    const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : "");
    const sdev = (a) => { if (a.length < 2) return ""; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
    const rmse = (a) => (a.length ? Math.sqrt(a.reduce((s, x) => s + x * x, 0) / a.length) : "");
    const med = (a) => (a.length ? C.median(a) : "");
    const bias_b = mean(colVals.L), bias_a = mean(colVals.K), sd_b = sdev(colVals.L), sd_a = sdev(colVals.K);
    const loa = (m, s, sg) => (s === "" ? "" : m + sg * 1.96 * s);
    const sameB = g.filter((r) => r.cal_b != null).map((r) => r2(r.b_mm, 2)), sameA = g.filter((r) => r.cal_a != null).map((r) => r2(r.a_mm, 2));
    const vrows = [
      ["Pebbles with calliper values", `COUNT(${J_})`, `COUNT(${I_})`, "0", colVals.J.length, colVals.I.length],
      ["Bias, mean difference (mm)", `IF(COUNT(${L_})=0,"",AVERAGE(${L_}))`, `IF(COUNT(${K_})=0,"",AVERAGE(${K_}))`, "0.00", bias_b, bias_a],
      ["SD of difference (mm)", `IF(COUNT(${L_})<2,"",STDEV(${L_}))`, `IF(COUNT(${K_})<2,"",STDEV(${K_}))`, "0.00", sd_b, sd_a],
      ["Lower limit of agreement (mm)", 'IF(B6="","",B5-1.96*B6)', 'IF(C6="","",C5-1.96*C6)', "0.00", loa(bias_b, sd_b, -1), loa(bias_a, sd_a, -1)],
      ["Upper limit of agreement (mm)", 'IF(B6="","",B5+1.96*B6)', 'IF(C6="","",C5+1.96*C6)', "0.00", loa(bias_b, sd_b, 1), loa(bias_a, sd_a, 1)],
      ["Mean absolute error (%)", `IF(COUNT(${M_})=0,"",AVERAGE(${M_}))`, null, "0.0", mean(colVals.M), null],
      ["RMSE (mm)", `IF(COUNT(${L_})=0,"",SQRT(SUMSQ(${L_})/COUNT(${L_})))`, `IF(COUNT(${K_})=0,"",SQRT(SUMSQ(${K_})/COUNT(${K_})))`, "0.00", rmse(colVals.L), rmse(colVals.K)],
      ["Median calliper (mm)", `IF(COUNT(${J_})=0,"",MEDIAN(${J_}))`, `IF(COUNT(${I_})=0,"",MEDIAN(${I_}))`, "0.0", med(colVals.J), med(colVals.I)],
      ["Median image, same pebbles (mm)", `IF(COUNT(${J_})=0,"",MEDIAN(IF(ISNUMBER(${J_}),${E_})))`, `IF(COUNT(${I_})=0,"",MEDIAN(IF(ISNUMBER(${I_}),${D_})))`, "0.0", med(sameB), med(sameA)],
    ];
    vrows.forEach(([lab, fb, fa, nf, vb, vA], i) => {
      const row = i + 4, s = st({ fmt: nf });
      va.set(row, 1, { v: lab, s: bold });
      if (fb) va.set(row, 2, { f: fb, v: vb, s, array: row === 12 });
      if (fa) va.set(row, 3, { f: fa, v: vA, s, array: row === 12 });
    });
    va.set(14, 1, { v: "Limits of agreement: 95 % of differences for single pebbles are expected between the lower and upper limit. A calibration factor estimated here should be applied only if it lowered the error when tested on pebbles left out of the fit (see Info).", s: st({ wrap: true }) });
    va.merges.push("A14:C17");
    va.widths = { 1: 36, 2: 14, 3: 14 };
    // ---- Stamp
    if (stampJpeg) {
      const sh = wb.sheet("Stamp");
      sh.set(1, 1, { v: "Numbered pebbles (green = measured, red cross = removed)." });
      const k = 900 / Math.max(stampW, stampH);
      sh.image = { data: stampJpeg, col: 0, row: 2, width: Math.trunc(stampW * k), height: Math.trunc(stampH * k) };
    }
    return wb.toBlob();
  }
  const CSV_COLS = ["id", "x_px", "y_px", "a_mm", "b_mm", "a_ell_mm", "b_ell_mm", "area_mm2", "perimeter_mm", "circularity", "solidity", "Deq_mm", "elongation_b_a", "source", "cal_a", "cal_b"];
  function csvOf(rows, cols) {
    const cell = (v) => (v == null || (typeof v === "number" && !Number.isFinite(v)) ? "" : typeof v === "string" && /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : String(v));
    return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
  }
  function pyRow(r) { return Object.assign({}, r, { elongation_b_a: r.ba }); }
  function analyzeKwargs(spec) {         // the desktop session's analyze_kwargs (positions in photo pixels)
    const s = S.photo.s, kw = {};
    const sc = spec.scale;
    if (sc.kind === "ruler") Object.assign(kw, { scale: "ruler", ruler_p1: sc.p1.map((v) => v / s), ruler_p2: sc.p2.map((v) => v / s), ruler_mm: sc.mm, ruler_ticks: !!sc.ticks, exclude_ruler_width_mm: 40.0 });
    else if (sc.kind === "sheet") Object.assign(kw, { scale: "paper", paper: sc.paper }, sc.allowCut ? { paper_allow_cut: true } : {});
    else Object.assign(kw, { scale: "known", px_per_mm: sc.pxPerMm / s });
    const p = S.result.params || {};
    if (spec.surface !== "field") {
      kw.mode = "board";
      kw.board_kwargs = { close_px: Math.round(p.closePx / s), min_area_px: Math.round(p.minAreaPx / s / s), max_hole_px: Math.round(p.maxHolePx / s / s), dark_clasts: !!p.dark };
      if (p.thresholdOn === "sheet") kw.board_kwargs.threshold_on = "sheet";
    } else kw.mode = "field";
    kw.min_b_mm = spec.minB > 0 ? spec.minB : null;
    if (spec.surface === "field" && spec.minB <= 8) kw.min_b_mm = null;
    return kw;
  }
  function sessionJson(info) {
    const s = S.photo.s, spec = S.lastSpec;
    const man = S.grains.filter((g) => g.source === "manual").map((g) => ({
      id: g.id, label: -g.id, x_px: g.x / s, y_px: g.y / s, a_mm: g.a_mm, b_mm: g.b_mm, Deq_mm: g.Deq_mm, elongation_b_a: g.ba, area_mm2: g.area_mm2,
      manual_pts: JSON.stringify(g.manual_pts.map((p) => [p[0] / s, p[1] / s])),
    }));
    const cal = {}; for (const [k, v] of S.cal) cal[String(k)] = v;
    const appSpec = JSON.parse(JSON.stringify(spec));
    if (appSpec.scale.p1) { appSpec.scale.p1 = appSpec.scale.p1.map((v) => v / s); appSpec.scale.p2 = appSpec.scale.p2.map((v) => v / s); }
    if (appSpec.scale.pxPerMm) appSpec.scale.pxPerMm /= s;
    if (typeof appSpec.closePx === "number") appSpec.closePx /= s;
    return JSON.stringify({
      info, photo_path: S.photo.name, removed: [...S.removed].sort((a, b) => a - b), calliper: cal, manual: man,
      settings: { surface: SURFACE_LABEL[surface()], dark: DARK_LABEL[$("dark").value], scale_kind: SCALE_LABEL[S.scaleKind], min_b: $("minB").value,
        close_px: $("closePx").value, number_order: $("numberOrder").checked },
      analyze_kwargs: analyzeKwargs(spec), ruler_points: S.rulerPts.map((p) => [p[0] / s, p[1] / s]), version: VERSION,
      app_spec: appSpec, calibration_choice: calibChoice(),
    }, null, 1);
  }
  async function exportFiles(which) {
    if (!S.result) return toast("Measure a photo first.");
    status("Preparing files…");
    const site = safeName($("site").value || stem(S.photo.name)), base = `${site}_pygrain`;
    const info = exportInfo(), files = [];
    const need = (k) => which === "all" || which === k;
    let stamp = null;
    if (need("stamp") || need("xlsx")) stamp = await stampBlob(true, 0.92);
    if (need("xlsx")) {
      const jpg = new Uint8Array(await stamp.arrayBuffer());
      files.push({ name: `${base}.xlsx`, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: workbook(info, grainRowsForExport(), calibFactor(), jpg, S.photo.W, S.photo.H) });
    }
    if (need("stamp")) files.push({ name: which === "stamp" ? `${site}_stamps.jpg` : `${base}_stamps.jpg`, mime: "image/jpeg", data: stamp });
    if (need("csv")) files.push({ name: `${base}_pebbles.csv`, mime: "text/csv", data: csvOf(grainRowsForExport().filter((g) => !S.removed.has(g.id)).map(pyRow), CSV_COLS) });
    if (need("session")) files.push({ name: `${base}_session.json`, mime: "application/json", data: sessionJson(info) });
    await shareFiles(files, `${base}.zip`);
    status(`Exported ${files.map((f) => f.name).join(", ")}`);
  }
  $("expAll").onclick = () => exportFiles("all");
  $("expXlsx").onclick = () => exportFiles("xlsx");
  $("expStamp").onclick = () => exportFiles("stamp");
  $("expCsv").onclick = () => exportFiles("csv");
  $("expSession").onclick = () => exportFiles("session");

  // ------------------------------------------------------------------ open a saved session (desktop or phone)
  $("openSession").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    let ss;
    try { ss = JSON.parse(await f.text()); } catch (err) { return toast("This is not a PyGrain session file.", 5000); }
    if (!ss.analyze_kwargs && !ss.app_spec) return toast("This session was saved by an older version and cannot be reopened automatically.", 6000);
    const want = ss.photo_path || (ss.info || {}).photo || "";
    S.pendingSession = ss;
    if (S.photo && (!want || S.photo.name === want.split(/[\\/]/).pop())) return applySession(ss);
    toast(`Now choose the photo of this session${want ? `: ${want.split(/[\\/]/).pop()}` : ""}.`, 8000);
    status("Choose the photo of the session.");
  };
  function specFromSession(ss) {
    const s = S.photo.s;
    if (ss.app_spec) {
      const sp = JSON.parse(JSON.stringify(ss.app_spec));
      if (sp.scale.p1) { sp.scale.p1 = sp.scale.p1.map((v) => v * s); sp.scale.p2 = sp.scale.p2.map((v) => v * s); }
      if (sp.scale.pxPerMm) sp.scale.pxPerMm *= s;
      if (typeof sp.closePx === "number") sp.closePx *= s;
      return sp;
    }
    const kw = ss.analyze_kwargs, st = ss.settings || {}, bk = kw.board_kwargs || {};
    const surf = kw.mode === "field" ? "field" : (invert(SURFACE_LABEL)[st.surface] || "board");
    const spec = { surface: surf, minB: kw.min_b_mm != null ? +kw.min_b_mm : (surf === "field" ? 0 : parseFloat(st.min_b) || 0),
      closePx: bk.close_px != null ? bk.close_px * s : "auto", dark: bk.dark_clasts == null ? "auto" : bk.dark_clasts ? "darker" : "lighter" };
    if (kw.scale === "ruler") spec.scale = { kind: "ruler", p1: kw.ruler_p1.map((v) => v * s), p2: kw.ruler_p2.map((v) => v * s), mm: kw.ruler_mm, ticks: !!kw.ruler_ticks };
    else if (kw.scale === "paper") spec.scale = { kind: "sheet", paper: kw.paper || "chart_22x28in", allowCut: !!kw.paper_allow_cut };
    else spec.scale = { kind: "known", pxPerMm: kw.px_per_mm * s, method: "known value (session)" };
    return spec;
  }
  function applySession(ss) {
    const info = ss.info || {}, st = ss.settings || {};
    const want = (ss.photo_path || info.photo || "").split(/[\\/]/).pop();
    if (want && want !== S.photo.name) toast(`This photo is ${S.photo.name}; the session was saved for ${want}.`, 7000);
    $("site").value = info.site || ""; $("notes").value = info.notes || "";
    const surf = invert(SURFACE_LABEL)[st.surface]; if (surf) setSurface(surf);
    const dk = invert(DARK_LABEL)[st.dark]; if (dk) $("dark").value = dk;
    const sk = invert(SCALE_LABEL)[st.scale_kind]; if (sk) setScaleKind(sk);
    if (st.min_b != null) $("minB").value = st.min_b;
    if (st.close_px != null) $("closePx").value = st.close_px;
    if (st.number_order != null) $("numberOrder").checked = !!st.number_order;
    const s = S.photo.s;
    S.rulerPts = (ss.ruler_points || []).map((p) => [p[0] * s, p[1] * s]);
    const kw = ss.analyze_kwargs || {};
    if (kw.ruler_mm) $("rulerMm").value = kw.ruler_mm;
    if (kw.ruler_ticks != null) $("rulerTicks").checked = !!kw.ruler_ticks;
    if (kw.paper) $("paper").value = kw.paper;
    if (kw.scale === "known" && sk === "known") $("knownPx").value = kw.px_per_mm;
    rulerChanged();
    let spec;
    try { spec = specFromSession(ss); } catch (e) { S.pendingSession = null; return toast("Could not read the settings of this session.", 6000); }
    S.pendingSession = ss;
    status("Reopening the session…");
    run(spec);
  }

  // ------------------------------------------------------------------ batch (field_app.batch_folder + 1.3.1 scales.csv)
  let batchFiles = null, batchScales = null, batchOut = null;
  $("batchScales").onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = ""; if (!f) return;
    const rows = parseCsv(await f.text()), m = new Map();
    for (const r of rows) {
      const name = r.photo || r.file || r.filename || r.image, v = parseFloat(r.px_per_mm || r.pxpermm || r.scale);
      if (name && v > 0) m.set(String(name).trim().split(/[\\/]/).pop().toLowerCase(), v);
    }
    batchScales = m.size ? m : null;
    $("batchScalesLbl").textContent = m.size ? `scales.csv: ${m.size} photos with their own px/mm.` : "No rows with photo and px_per_mm were found in that file.";
  };
  $("batchPhotos").onchange = (e) => {
    const fl = [...e.target.files]; e.target.value = "";
    batchFiles = fl.filter((f) => /\.(jpe?g|png|tiff?)$/i.test(f.name) && !/_stamps/i.test(f.name)).sort((a, b) => natCmp(a.name, b.name));
    if (!batchFiles.length) return toast("No photos chosen.");
    runBatch();
  };
  async function runBatch() {
    if (S.busy) return toast("Wait for the measurement that is running.");
    if (S.scaleKind === "ruler" && !batchScales) {
      showTab("setup");
      return toast("For many photos, choose a scale that works without taps on each photo: 'Sheet', 'Saved setup' or 'Type px/mm' (tab 1), or add a scales.csv.", 8000);
    }
    const calib = calibChoice() === "profile" ? calibFactor() : null;
    const surf = surface(), files = batchFiles, rows = [], peb = [], stamps = [], errors = [];
    S.busy = true; $("batchOut").classList.add("hidden");
    const keepPhoto = S.photo, keepState = { result: S.result, grains: S.grains, removed: S.removed, cal: S.cal, stamp: S.stamp };
    try {
      for (let i = 0; i < files.length; i++) {
        const fl = files[i];
        $("batchLbl").textContent = `${i + 1}/${files.length}  ${fl.name}`; $("batchBar").style.width = `${(i / files.length) * 100}%`;
        try {
          const ph = await decodePhoto(fl); ph.name = fl.name; ph.exif = await exifOf(fl);
          S.photo = ph;
          let spec;
          const own = batchScales && batchScales.get(fl.name.toLowerCase());
          if (own) {
            const save = S.scaleKind; S.scaleKind = "known"; const kv = $("knownPx").value; $("knownPx").value = own;
            try { spec = buildSpec(); } finally { S.scaleKind = save; $("knownPx").value = kv; }
            spec.scale.method = "scales.csv";
          } else spec = buildSpec();
          const res = await Engine.measure(pixels(ph), spec, (f) => { $("batchBar").style.width = `${((i + f) / files.length) * 100}%`; });
          const g = res.pebbles;
          if (!$("numberOrder").checked) { g.sort((p, q) => p.label - q.label); g.forEach((p) => { p.id = p.label; }); }
          S.result = res; S.grains = g; S.removed = new Set(); S.cal = new Map();
          if (g.length) stamps.push({ name: `${stem(fl.name)}_stamps.jpg`, mime: "image/jpeg", data: await stampBlob(true, 0.9) });
          const sm = g.length ? C.summarize(g) : null, fw = g.length ? C.folkWard(g.map((r) => r.b_mm)) : null;
          const r = { photo: fl.name, site: stem(fl.name), date_taken: ph.exif.date_taken || "", lat: ph.exif.lat, lon: ph.exif.lon, px_per_mm: r2(res.scale.pxPerMm / ph.s, 4), n: g.length };
          if (sm) {
            Object.assign(r, { D16_b: sm.D16_b, D50_b: sm.D50_b, D84_b: sm.D84_b, D50_a: sm.D50_a, D50_Deq: sm.D50_Deq, median_b_a: sm.median_ba,
              FW_mean_mm: fw ? fw.mean_mm : null, FW_sorting_phi: fw ? fw.sorting_phi : null, FW_sorting: fw ? fw.sorting_class : null });
            if (calib) Object.assign(r, { D50_b_calibrated: sm.D50_b * calib.rb + calib.ob, D50_a_calibrated: sm.D50_a * calib.ra + calib.oa });
          }
          rows.push(r);
          for (const p of g) peb.push({ photo: fl.name, id: p.id, x_px: p.x / ph.s, y_px: p.y / ph.s, a_mm: p.a_mm, b_mm: p.b_mm, a_ell_mm: p.a_ell_mm, b_ell_mm: p.b_ell_mm,
            area_mm2: p.area_mm2, perimeter_mm: p.perimeter_mm, circularity: p.circularity, solidity: p.solidity, Deq_mm: p.Deq_mm, elongation_b_a: p.ba, source: "auto" });
        } catch (err) { errors.push(`${fl.name}: ${err.message || err}`); }
      }
      // workbook: Sites (info rows 1-4, header row 6) and All pebbles
      const t = now(), wb = new X.Workbook(), ws = wb.sheet("Sites");
      const ital = wb.style({ italic: true }), hd = wb.style({ bold: true, fill: "DDEBF7" }), bold = wb.style({ bold: true });
      [`PyGrain Field ${VERSION} (mobile) batch, ${t.s}`, `Photos: ${files.length} chosen`, `Surface: ${SURFACE_LABEL[surf]}; scale: ${SCALE_LABEL[S.scaleKind]}${batchScales ? " (+ scales.csv)" : ""}`,
        "Calibration: " + (calib ? calib.name : "none")].forEach((s, i) => ws.set(i + 1, 1, { v: s, s: ital }));
      const cols = []; for (const r of rows) for (const k of Object.keys(r)) if (!cols.includes(k)) cols.push(k);
      cols.forEach((c, j) => { ws.set(6, j + 1, { v: c, s: hd }); ws.widths[j + 1] = Math.max(10, c.length + 2); });
      rows.forEach((r, i) => cols.forEach((c, j) => { let v = r[c]; if (typeof v === "number") v = Number.isFinite(v) ? (Number.isInteger(v) ? v : r2(v, 3)) : null; ws.set(i + 7, j + 1, { v: v == null ? null : v }); }));
      if (peb.length) {
        const wp = wb.sheet("All pebbles"), pc = ["photo", "id", "x_px", "y_px", "a_mm", "b_mm", "a_ell_mm", "b_ell_mm", "area_mm2", "perimeter_mm", "circularity", "solidity", "Deq_mm", "elongation_b_a", "source"];
        pc.forEach((c, j) => wp.set(1, j + 1, { v: c, s: bold }));
        peb.forEach((r, i) => pc.forEach((c, j) => { let v = r[c]; if (typeof v === "number" && !Number.isInteger(v)) v = Number.isFinite(v) ? r2(v, 3) : null; wp.set(i + 2, j + 1, { v }); }));
      }
      batchOut = { xlsx: { name: `PyGrain_batch_${t.tag}.xlsx`, mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", data: wb.toBlob() },
        stamps: stamps.length ? { name: `PyGrain_batch_${t.tag}_stamps.zip`, mime: "application/zip", data: await zipOf(stamps) } : null };
      $("batchBar").style.width = "100%";
      $("batchLbl").textContent = `Done: ${rows.length} photos measured.` + (errors.length ? `  Problems: ${errors.slice(0, 10).join("; ")}` : "");
      $("batchOut").classList.remove("hidden"); $("batchStamps").disabled = !batchOut.stamps;
      status(`Batch done: ${rows.length} photos.`);
    } finally {
      S.photo = keepPhoto; Object.assign(S, keepState); S.busy = false;
    }
  }
  $("batchXlsx").onclick = () => batchOut && shareFiles([batchOut.xlsx]);
  $("batchStamps").onclick = () => batchOut && batchOut.stamps && shareFiles([batchOut.stamps]);

  // ------------------------------------------------------------------ start
  $("site").addEventListener("input", () => { if (S.result) summary(); });
  function fillAll() { fillTable(); summary(); updateValidation(); }
  $("ver").textContent = VERSION;
  loadForm(); fillProfiles(); if (SET.active_profile && SET.profiles[SET.active_profile]) setCalibChoice("profile");
  Engine.init();
  showTab("setup");
  window.PyGrainApp = { S, SET, Engine, workbook, run, exportFiles, sessionJson, loadPhoto, onTap: (x, y) => onTap(x, y), showTab, drawStamp };
})();
