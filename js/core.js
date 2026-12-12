/* PyGrain Mobile core 1.3: pebble measurement from photos in plain JavaScript (no libraries).
 *
 * A port of the PyGrain 1.3 desktop field app and its package (pygrain.scale, segment, measure,
 * core) so that the phone app gives the same pebbles and numbers as the desktop:
 *   - surfaces: "board" (pebbles on a sheet or board), "bar" (separated pebbles on sand or a bar,
 *     same algorithm as board) and "field" (packed pebble bed, experimental);
 *   - scales: ruler (two points, optional Fourier refinement on the 1 mm ticks), sheet of known
 *     size (board only, at least one whole side visible) and known px/mm (saved camera setup);
 *   - measurement: Feret a and b on the convex hull, Deq, b/a, ellipse axes, area, perimeter,
 *     circularity and solidity; percentiles, sorting, Folk & Ward, calliper agreement and the
 *     calibration tests of the desktop app.
 * Runs in the browser, in a Web Worker, inside the Android/iOS app and in Node (tests).
 *
 * Images are {width, height, data} with RGBA bytes (ImageData layout).
 * Label images are Int32Array (0 = background, 1..n = pebbles).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PyGrainCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const VERSION = "1.3.0";

  // Sheet sizes in mm (long side, short side), as in pygrain.scale.PAPER_SIZES
  const PAPER_SIZES = {
    "chart_22x28in": [711.2, 558.8],
    "A2": [594.0, 420.0],
    "A3": [420.0, 297.0],
    "A4": [297.0, 210.0],
    "letter": [279.4, 215.9],
  };

  const noop = () => {};

  // ------------------------------------------------------------------ basic image ops
  function toGray(img) {
    // OpenCV COLOR_BGR2GRAY for 8-bit images (fixed point, as cv2 does it)
    const n = img.width * img.height, d = img.data, g = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = (d[j] * 4899 + d[j + 1] * 9617 + d[j + 2] * 1868 + 8192) >> 14;
    return g;
  }

  function gaussKernel(ksize, sigma) {
    if (!(sigma > 0)) sigma = 0.3 * ((ksize - 1) * 0.5 - 1) + 0.8;
    const k = new Float64Array(ksize), c = (ksize - 1) / 2;
    let s = 0;
    for (let i = 0; i < ksize; i++) { k[i] = Math.exp(-((i - c) ** 2) / (2 * sigma * sigma)); s += k[i]; }
    for (let i = 0; i < ksize; i++) k[i] /= s;
    return k;
  }

  function reflect101(i, n) {
    if (n === 1) return 0;
    while (i < 0 || i >= n) { if (i < 0) i = -i; if (i >= n) i = 2 * n - 2 - i; }
    return i;
  }
  // scipy.ndimage "reflect" (d c b a | a b c d)
  function reflectSym(i, n) {
    if (n === 1) return 0;
    const p = 2 * n;
    i = ((i % p) + p) % p;
    return i < n ? i : p - 1 - i;
  }

  // separable blur with a given 1-D kernel and border rule; returns Float32Array
  function sepConv(src, w, h, k, border) {
    const r = (k.length - 1) / 2, tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    const bx = new Int32Array(w + 2 * r), by = new Int32Array(h + 2 * r);
    for (let x = -r; x < w + r; x++) bx[x + r] = border(x, w);
    for (let y = -r; y < h + r; y++) by[y + r] = border(y, h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        let s = 0;
        for (let t = 0; t < k.length; t++) s += k[t] * src[row + bx[x + t]];
        tmp[row + x] = s;
      }
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0;
      for (let t = 0; t < k.length; t++) s += k[t] * tmp[by[y + t] * w + x];
      out[y * w + x] = s;
    }
    return out;
  }

  // cv2.GaussianBlur (border reflect 101)
  function gaussianBlur(src, w, h, ksize, sigma) { return sepConv(src, w, h, gaussKernel(ksize, sigma), reflect101); }

  // scipy.ndimage.gaussian_filter (truncate 4, mode reflect)
  function ndiGaussian(src, w, h, sigma) {
    const r = Math.round(4 * sigma), k = new Float64Array(2 * r + 1);
    let s = 0;
    for (let i = -r; i <= r; i++) { k[i + r] = Math.exp(-0.5 * i * i / (sigma * sigma)); s += k[i + r]; }
    for (let i = 0; i < k.length; i++) k[i] /= s;
    return sepConv(src, w, h, k, reflectSym);
  }

  function toU8(f) {
    const o = new Uint8Array(f.length);
    for (let i = 0; i < f.length; i++) { const v = Math.round(f[i]); o[i] = v < 0 ? 0 : v > 255 ? 255 : v; }
    return o;
  }

  // Otsu threshold (cv2 THRESH_OTSU): foreground of THRESH_BINARY is value > t
  function otsu(u8, mask) {
    const hist = new Float64Array(256);
    let n = 0;
    for (let i = 0; i < u8.length; i++) if (!mask || mask[i]) { hist[u8[i]]++; n++; }
    let mu = 0;
    for (let i = 0; i < 256; i++) mu += i * hist[i] / n;
    let q1 = 0, mu1 = 0, best = 0, t = 0;
    for (let i = 0; i < 256; i++) {
      const p = hist[i] / n, q1n = q1 + p;
      if (q1n === 0) { q1 = q1n; continue; }
      mu1 = (mu1 * q1 + i * p) / q1n; q1 = q1n;
      const q2 = 1 - q1;
      if (Math.min(q1, q2) < 1.1920929e-7 || Math.max(q1, q2) > 1 - 1.1920929e-7) continue;
      const mu2 = (mu - q1 * mu1) / q2, sigma = q1 * q2 * (mu1 - mu2) * (mu1 - mu2);
      if (sigma > best) { best = sigma; t = i; }
    }
    return t;
  }

  // ------------------------------------------------------------------ distance transform
  // squared Euclidean distance to the nearest pixel where target[i] is true (Felzenszwalb & Huttenlocher)
  const BIG = 1e20;
  function edt1d(f, n, d, v, z) {
    let k = 0; v[0] = 0; z[0] = -BIG; z[1] = BIG;
    for (let q = 1; q < n; q++) {
      let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
      k++; v[k] = q; z[k] = s; z[k + 1] = BIG;
    }
    k = 0;
    for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; d[q] = (q - v[k]) * (q - v[k]) + f[v[k]]; }
  }
  function sqDist(target, w, h) {
    const out = new Float32Array(w * h), m = Math.max(w, h);
    const f = new Float64Array(m), d = new Float64Array(m), v = new Int32Array(m), z = new Float64Array(m + 1);
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) f[y] = target[y * w + x] ? 0 : BIG;
      edt1d(f, h, d, v, z);
      for (let y = 0; y < h; y++) out[y * w + x] = d[y];
    }
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) f[x] = out[row + x];
      edt1d(f, w, d, v, z);
      for (let x = 0; x < w; x++) out[row + x] = d[x];
    }
    return out;
  }

  // ------------------------------------------------------------------ binary morphology
  // half-widths of the rows of cv2.getStructuringElement(MORPH_ELLIPSE, (k, k))
  function ellipseRows(k) {
    const r = k >> 1, rows = new Int32Array(k);
    const inv = r ? 1 / (r * r) : 0;
    for (let i = 0; i < k; i++) {
      const dy = i - r;
      rows[i] = Math.abs(dy) <= r ? Math.round(r * Math.sqrt((r * r - dy * dy) * inv)) : -1;
    }
    return { r, rows };
  }
  // binary dilation with the OpenCV ellipse kernel; outside the image counts as background
  function dilateEllipse(mask, w, h, k) {
    const { r, rows } = ellipseRows(k);
    const D = new Uint16Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {              // horizontal distance to the nearest 1 in the same row
      const o = y * w; let last = -1e9;
      for (let x = 0; x < w; x++) { if (mask[o + x]) last = x; D[o + x] = Math.min(65535, x - last); }
      last = 1e9;
      for (let x = w - 1; x >= 0; x--) { if (mask[o + x]) last = x; const v = last - x; if (v < D[o + x]) D[o + x] = v; }
    }
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let i = 0; i < k; i++) {
        const hw = rows[i]; if (hw < 0) continue;
        const yy = y + i - r; if (yy < 0 || yy >= h) continue;
        const so = yy * w;
        for (let x = 0; x < w; x++) if (D[so + x] <= hw) out[o + x] = 1;
      }
    }
    return out;
  }
  // cv2.morphologyEx(MORPH_CLOSE) with an ellipse kernel (erosion border counts as foreground)
  function closeEllipse(mask, w, h, k) {
    const dil = dilateEllipse(mask, w, h, k), inv = new Uint8Array(w * h);
    for (let i = 0; i < inv.length; i++) inv[i] = dil[i] ? 0 : 1;
    const e = dilateEllipse(inv, w, h, k);
    for (let i = 0; i < e.length; i++) e[i] = e[i] ? 0 : 1;
    return e;
  }
  // kept for compatibility
  const closeDisk = closeEllipse;

  function erodeSquare(mask, w, h, k) {
    // cv2.erode with a k x k square; border counts as foreground
    const r = (k - 1) >> 1, tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let ok = 1;
      for (let dx = -r; dx <= r; dx++) { const xx = x + dx; if (xx >= 0 && xx < w && !mask[y * w + xx]) { ok = 0; break; } }
      tmp[y * w + x] = ok;
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let ok = 1;
      for (let dy = -r; dy <= r; dy++) { const yy = y + dy; if (yy >= 0 && yy < h && !tmp[yy * w + x]) { ok = 0; break; } }
      out[y * w + x] = ok;
    }
    return out;
  }
  function dilateSquare(mask, w, h, k) {
    const inv = new Uint8Array(w * h);
    for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1;
    // dilation with outside = background equals complement of erosion with outside = foreground
    const e = erodeSquare(inv, w, h, k);
    for (let i = 0; i < e.length; i++) e[i] = e[i] ? 0 : 1;
    return e;
  }

  // ------------------------------------------------------------------ connected components
  function label(mask, w, h, conn8) {
    const lab = new Int32Array(w * h), stack = new Int32Array(w * h);
    let n = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i] || lab[i]) continue;
      n++; let sp = 0; stack[sp++] = i; lab[i] = n;
      while (sp) {
        const p = stack[--sp], x = p % w, y = (p - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!conn8 && dx && dy) continue;
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const q = yy * w + xx;
            if (mask[q] && !lab[q]) { lab[q] = n; stack[sp++] = q; }
          }
        }
      }
    }
    return { labels: lab, n };
  }

  // connected regions of equal value in an integer image (skimage measure.label, background 0)
  function labelValues(img, w, h, conn8) {
    const lab = new Int32Array(w * h), stack = new Int32Array(w * h);
    let n = 0;
    for (let i = 0; i < img.length; i++) {
      if (!img[i] || lab[i]) continue;
      const v = img[i]; n++; let sp = 0; stack[sp++] = i; lab[i] = n;
      while (sp) {
        const p = stack[--sp], x = p % w, y = (p - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            if (!conn8 && dx && dy) continue;
            const xx = x + dx; if (xx < 0 || xx >= w) continue;
            const q = yy * w + xx;
            if (img[q] === v && !lab[q]) { lab[q] = n; stack[sp++] = q; }
          }
        }
      }
    }
    return { labels: lab, n };
  }

  function componentAreas(lab, n) {
    const a = new Int32Array(n + 1);
    for (let i = 0; i < lab.length; i++) a[lab[i]]++;
    return a;
  }

  function removeSmallObjects(mask, w, h, minSize) {      // skimage default connectivity 1 (4-neighbour)
    const { labels, n } = label(mask, w, h, false), a = componentAreas(labels, n), out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = labels[i] && a[labels[i]] >= minSize ? 1 : 0;
    return out;
  }

  function removeSmallHoles(mask, w, h, area) {
    const inv = new Uint8Array(w * h);
    for (let i = 0; i < inv.length; i++) inv[i] = mask[i] ? 0 : 1;
    const { labels, n } = label(inv, w, h, false), a = componentAreas(labels, n), out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = mask[i] || (labels[i] && a[labels[i]] < area) ? 1 : 0;
    return out;
  }

  function clearBorder(mask, w, h) {
    const { labels, n } = label(mask, w, h, true), touch = new Uint8Array(n + 1);
    for (let x = 0; x < w; x++) { touch[labels[x]] = 1; touch[labels[(h - 1) * w + x]] = 1; }
    for (let y = 0; y < h; y++) { touch[labels[y * w]] = 1; touch[labels[y * w + w - 1]] = 1; }
    const out = new Uint8Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = labels[i] && !touch[labels[i]] ? 1 : 0;
    return out;
  }

  // drop labels touching the image edge from a label image (skimage clear_border on labels)
  function clearBorderLabels(lab, w, h) {
    let mx = 0; for (let i = 0; i < lab.length; i++) if (lab[i] > mx) mx = lab[i];
    const touch = new Uint8Array(mx + 1);
    for (let x = 0; x < w; x++) { touch[lab[x]] = 1; touch[lab[(h - 1) * w + x]] = 1; }
    for (let y = 0; y < h; y++) { touch[lab[y * w]] = 1; touch[lab[y * w + w - 1]] = 1; }
    for (let i = 0; i < lab.length; i++) if (touch[lab[i]]) lab[i] = 0;
    return lab;
  }

  function relabelSequential(lab) {
    let mx = 0; for (let i = 0; i < lab.length; i++) if (lab[i] > mx) mx = lab[i];
    const seen = new Uint8Array(mx + 1);
    for (let i = 0; i < lab.length; i++) seen[lab[i]] = 1;
    const map = new Int32Array(mx + 1); let c = 0;
    for (let l = 1; l <= mx; l++) if (seen[l]) map[l] = ++c;
    const out = new Int32Array(lab.length);
    for (let i = 0; i < lab.length; i++) out[i] = map[lab[i]];
    return { labels: out, n: c };
  }

  // ------------------------------------------------------------------ geometry
  function convexHull(pts) {           // pts: array of [x, y]; monotone chain, counter-clockwise in y-up
    if (pts.length < 3) return pts.slice();
    const p = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    up.pop(); lo.pop();
    return lo.concat(up);
  }

  // Feret length (longest chord of the hull) and the width perpendicular to it (calliper a and b)
  function feretAxes(hull) {
    if (hull.length < 2) return { a: 0, b: 0, ends: null };
    let best = -1, P = hull[0], Q = hull[0];
    for (let i = 0; i < hull.length; i++) {
      let bd = -1, bj = 0;
      for (let j = 0; j < hull.length; j++) {
        const d = Math.hypot(hull[j][0] - hull[i][0], hull[j][1] - hull[i][1]);
        if (d > bd) { bd = d; bj = j; }
      }
      if (bd > best) { best = bd; P = hull[i]; Q = hull[bj]; }
    }
    const ux = (Q[0] - P[0]) / Math.max(best, 1e-9), uy = (Q[1] - P[1]) / Math.max(best, 1e-9);
    const nx = -uy, ny = ux;
    let mn = Infinity, mx = -Infinity;
    for (const q of hull) { const pr = q[0] * nx + q[1] * ny; if (pr < mn) mn = pr; if (pr > mx) mx = pr; }
    const wdt = mx - mn, mid = [(P[0] + Q[0]) / 2, (P[1] + Q[1]) / 2];
    const c = (mx + mn) / 2 - (mid[0] * nx + mid[1] * ny);
    const w1 = [mid[0] + nx * (c + wdt / 2), mid[1] + ny * (c + wdt / 2)];
    const w2 = [mid[0] + nx * (c - wdt / 2), mid[1] + ny * (c - wdt / 2)];
    return { a: best, b: wdt, ends: [P, Q, w1, w2] };
  }

  // minimum-area rectangle around a hull (cv2.minAreaRect); corners in order
  function minAreaRect(hull) {
    let best = { area: Infinity, w: 0, h: 0, corners: null };
    for (let i = 0; i < hull.length; i++) {
      const p = hull[i], q = hull[(i + 1) % hull.length];
      const L = Math.hypot(q[0] - p[0], q[1] - p[1]); if (L === 0) continue;
      const ux = (q[0] - p[0]) / L, uy = (q[1] - p[1]) / L;
      let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
      for (const r of hull) {
        const s = r[0] * ux + r[1] * uy, t = -r[0] * uy + r[1] * ux;
        if (s < a0) a0 = s; if (s > a1) a1 = s; if (t < b0) b0 = t; if (t > b1) b1 = t;
      }
      const area = (a1 - a0) * (b1 - b0);
      if (area < best.area) {
        const pt = (s, t) => [s * ux - t * uy, s * uy + t * ux];
        best = { area, w: a1 - a0, h: b1 - b0, u: [ux, uy], corners: [pt(a0, b0), pt(a1, b0), pt(a1, b1), pt(a0, b1)] };
      }
    }
    return best;
  }

  function fillConvexPolygon(poly, w, h) {
    const m = new Uint8Array(w * h);
    let y0 = Infinity, y1 = -Infinity;
    for (const p of poly) { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    for (let y = Math.max(0, Math.ceil(y0)); y <= Math.min(h - 1, Math.floor(y1)); y++) {
      let xl = Infinity, xr = -Infinity;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        if ((a[1] <= y && b[1] >= y) || (b[1] <= y && a[1] >= y)) {
          if (a[1] === b[1]) { xl = Math.min(xl, a[0], b[0]); xr = Math.max(xr, a[0], b[0]); }
          else { const x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]); xl = Math.min(xl, x); xr = Math.max(xr, x); }
        }
      }
      for (let x = Math.max(0, Math.ceil(xl - 1e-9)); x <= Math.min(w - 1, Math.floor(xr + 1e-9)); x++) m[y * w + x] = 1;
    }
    return m;
  }

  // outer border of the 8-connected blob containing (sx, sy) of a binary mask (Suzuki & Abe,
  // as cv2.findContours RETR_EXTERNAL / CHAIN_APPROX_NONE). Returns [[x, y], ...]
  const NX = [1, 1, 0, -1, -1, -1, 0, 1], NY = [0, -1, -1, -1, 0, 1, 1, 1];   // counter-clockwise on screen
  function traceBorder(mask, w, h, sx, sy) {
    const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x];
    const dirOf = (dx, dy) => { for (let k = 0; k < 8; k++) if (NX[k] === dx && NY[k] === dy) return k; return 0; };
    // (i2, j2) = west neighbour (background); search clockwise from it for the first foreground pixel
    let d = 4, found = -1;
    for (let t = 0; t < 8; t++) { const k = (d - t + 8) % 8; if (at(sx + NX[k], sy + NY[k])) { found = k; break; } }
    if (found < 0) return [[sx, sy]];
    const pts = [];
    const x1 = sx + NX[found], y1 = sy + NY[found];
    let px = x1, py = y1, cx = sx, cy = sy;
    for (let guard = 0; guard < 4 * w * h + 8; guard++) {
      // counter-clockwise from the element after (px, py) around (cx, cy)
      const start = dirOf(px - cx, py - cy);
      let nk = -1;
      for (let t = 1; t <= 8; t++) { const k = (start + t) % 8; if (at(cx + NX[k], cy + NY[k])) { nk = k; break; } }
      pts.push([cx, cy]);
      const nx = cx + NX[nk], ny = cy + NY[nk];
      if (nx === sx && ny === sy && cx === x1 && cy === y1) break;
      px = cx; py = cy; cx = nx; cy = ny;
    }
    return pts;
  }

  function arcLength(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      s += Math.hypot(b[0] - a[0], b[1] - a[1]);
    }
    return s;
  }
  function polyArea(pts) {
    let s = 0;
    for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; s += a[0] * b[1] - b[0] * a[1]; }
    return Math.abs(s) / 2;
  }

  // ------------------------------------------------------------------ colour (OpenCV 8-bit Lab)
  const SRGB = new Float64Array(256);
  for (let i = 0; i < 256; i++) { const x = i / 255; SRGB[i] = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }
  function labF(t) { return t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  function rgbToLab8(r, g, b) {
    const R = SRGB[r], G = SRGB[g], B = SRGB[b];
    const X = (0.412453 * R + 0.357580 * G + 0.180423 * B) / 0.950456;
    const Y = 0.212671 * R + 0.715160 * G + 0.072169 * B;
    const Z = (0.019334 * R + 0.119193 * G + 0.950227 * B) / 1.088754;
    const fx = labF(X), fy = labF(Y), fz = labF(Z);
    const L = Y > 0.008856 ? 116 * fy - 16 : 903.3 * Y;
    return [L * 255 / 100, 500 * (fx - fy) + 128, 200 * (fy - fz) + 128];
  }
  // exact OpenCV 8-bit RGB -> Lab (cv2.COLOR_BGR2LAB on uint8: fixed point with lookup tables)
  const LAB8 = (() => {
    const fr = Math.fround, rnd = v => { const r = Math.round(v); return (r - v === 0.5 && r % 2 !== 0) ? r - 1 : r; };
    const gam = new Int32Array(256);
    for (let i = 0; i < 256; i++) {
      const x = fr(i / 255), g = x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      gam[i] = rnd(fr(fr(2040) * fr(g)));
    }
    const lthresh = fr(216 / 24389), lscale = fr(841 / 108), lbias = fr(16 / 116), cbs = fr(1 / 2040);
    const cbrt = new Int32Array(3072);
    for (let i = 0; i < 3072; i++) {
      const x = fr(cbs * i);
      cbrt[i] = rnd(fr(32768 * fr(x < lthresh ? x * lscale + lbias : Math.cbrt(x))));
    }
    const M = [[0.412453, 0.357580, 0.180423], [0.212671, 0.715160, 0.072169], [0.019334, 0.119193, 0.950227]];
    const wp = [0.950456, 1, 1.088754];
    const C = M.map((row, i) => row.map(c => rnd(4096 * c / wp[i])));
    return { gam, cbrt, C };
  })();
  function rgbToLab8u(r, g, b) {
    const R = LAB8.gam[r], G = LAB8.gam[g], B = LAB8.gam[b], C = LAB8.C, T = LAB8.cbrt;
    const fX = T[(R * C[0][0] + G * C[0][1] + B * C[0][2] + 2048) >> 12];
    const fY = T[(R * C[1][0] + G * C[1][1] + B * C[1][2] + 2048) >> 12];
    const fZ = T[(R * C[2][0] + G * C[2][1] + B * C[2][2] + 2048) >> 12];
    const sat = v => v < 0 ? 0 : v > 255 ? 255 : v;
    return [sat((296 * fY - 1336934 + 16384) >> 15), sat((500 * (fX - fY) + 4194304 + 16384) >> 15), sat((200 * (fY - fZ) + 4194304 + 16384) >> 15)];
  }

  // 8-bit Lab planes (rounded as cv2 stores them) for interleaved 3-channel RGB planes
  function labPlanes(R, G, B, n, round) {
    const L = new Float32Array(n), A = new Float32Array(n), Bb = new Float32Array(n), cache = new Map();
    for (let i = 0; i < n; i++) {
      const key = (R[i] << 16) | (G[i] << 8) | B[i];
      let v = cache.get(key);
      if (!v) {
        v = round ? rgbToLab8u(R[i], G[i], B[i]) : rgbToLab8(R[i], G[i], B[i]);
        if (cache.size < 400000) cache.set(key, v);
      }
      L[i] = v[0]; A[i] = v[1]; Bb[i] = v[2];
    }
    return [L, A, Bb];
  }

  function channels(img) {
    const n = img.width * img.height, R = new Uint8Array(n), G = new Uint8Array(n), B = new Uint8Array(n), d = img.data;
    for (let i = 0, j = 0; i < n; i++, j += 4) { R[i] = d[j]; G[i] = d[j + 1]; B[i] = d[j + 2]; }
    return [R, G, B];
  }

  function blurRGB(img, ksize) {
    const w = img.width, h = img.height;
    return channels(img).map(ch => toU8(gaussianBlur(ch, w, h, ksize, 0)));
  }

  // area-average resize (cv2 INTER_AREA for shrinking)
  function resizeArea(img, nw, nh, scale) {
    const w = img.width, h = img.height, out = new Uint8ClampedArray(nw * nh * 4);
    const sx = scale || w / nw, sy = scale || h / nh;
    for (let y = 0; y < nh; y++) {
      const y0 = y * sy, y1 = y0 + sy;
      for (let x = 0; x < nw; x++) {
        const x0 = x * sx, x1 = x0 + sx;
        let r = 0, g = 0, b = 0, wt = 0;
        for (let yy = Math.floor(y0); yy < Math.min(h, Math.ceil(y1)); yy++) {
          const fy = Math.min(yy + 1, y1) - Math.max(yy, y0); if (fy <= 0) continue;
          for (let xx = Math.floor(x0); xx < Math.min(w, Math.ceil(x1)); xx++) {
            const fx = Math.min(xx + 1, x1) - Math.max(xx, x0); if (fx <= 0) continue;
            const q = (yy * w + xx) * 4, f = fx * fy;
            r += img.data[q] * f; g += img.data[q + 1] * f; b += img.data[q + 2] * f; wt += f;
          }
        }
        const o = (y * nw + x) * 4;
        out[o] = Math.round(r / wt); out[o + 1] = Math.round(g / wt); out[o + 2] = Math.round(b / wt); out[o + 3] = 255;
      }
    }
    return { width: nw, height: nh, data: out };
  }

  function resizeMaskNearest(m, w, h, nw, nh) {
    const out = new Uint8Array(nw * nh);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(h - 1, Math.floor(y * h / nh));
      for (let x = 0; x < nw; x++) out[y * nw + x] = m[sy * w + Math.min(w - 1, Math.floor(x * w / nw))];
    }
    return out;
  }

  // ------------------------------------------------------------------ scale
  function scaleFromPoints(p1, p2, distanceMm) {
    const d = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (d < 20) throw new Error("The two ruler points are too close together. Tap two marks far apart on the ruler.");
    if (!(distanceMm > 0)) throw new Error("Type the real distance between the two ruler points (mm).");
    return { pxPerMm: d / distanceMm, method: "ruler (two points)", details: { p1, p2, distancePx: d, distanceMm } };
  }

  function scaleKnown(pxPerMm, method) {
    if (!(pxPerMm > 0)) throw new Error("px/mm must be a positive number.");
    return { pxPerMm: +pxPerMm, method: method || "known value", details: {} };
  }

  // bilinear sample of a gray image (cv2.remap INTER_LINEAR, constant 0 border)
  function sampleBilinear(g, w, h, x, y) {
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const v = (xx, yy) => (xx >= 0 && yy >= 0 && xx < w && yy < h) ? g[yy * w + xx] : 0;
    return (1 - fy) * ((1 - fx) * v(x0, y0) + fx * v(x0 + 1, y0)) + fy * ((1 - fx) * v(x0, y0 + 1) + fx * v(x0 + 1, y0 + 1));
  }

  /* Refine a ruler scale from the period of its millimetre ticks (pygrain.scale.scale_from_ruler_ticks):
   * intensity profile along the line (10 px band), detrended, Hanning window, Fourier peak with
   * parabolic refinement. Needs a clear tick pattern (peak at least 4 times the median). */
  function scaleFromRulerTicks(img, p1, p2, tickMm, bandPx, approxDistanceMm) {
    tickMm = tickMm || 1; bandPx = bandPx || 10;
    const L = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]);
    if (L < 50) throw new Error("The ruler line is too short for the tick refinement.");
    const w = img.width, h = img.height, g = toGray(img);
    const ux = (p2[0] - p1[0]) / L, uy = (p2[1] - p1[1]) / L, nx = -uy, ny = ux;
    const N = Math.ceil(L / 0.5), prof = new Float64Array(N), offs = [];
    for (let o = -bandPx / 2; o <= bandPx / 2 + 0.1 - 1e-9; o += 1) offs.push(o);
    for (let i = 0; i < N; i++) {
      const t = i * 0.5; let s = 0;
      for (const o of offs) s += sampleBilinear(g, w, h, p1[0] + t * ux + o * nx, p1[1] + t * uy + o * ny);
      prof[i] = s / offs.length;
    }
    // np.convolve(prof, ones(31)/31, "same")
    const det = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      let s = 0;
      for (let k = i - 15; k <= i + 15; k++) if (k >= 0 && k < N) s += prof[k];
      det[i] = (prof[i] - s / 31) * (N > 1 ? 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)) : 1);
    }
    const df = 1 / (N * 0.5);           // rfftfreq spacing for sample spacing 0.5 px
    let lo = 1 / 80, hi = 1 / 2.2;
    if (approxDistanceMm) { const guess = (L / approxDistanceMm) * tickMm; lo = 1 / (guess * 1.4); hi = 1 / (guess / 1.4); }
    const kmax = Math.floor(N / 2);
    const mag = k => {
      let re = 0, im = 0; const a = -2 * Math.PI * k / N;
      for (let i = 0; i < N; i++) { re += det[i] * Math.cos(a * i); im += det[i] * Math.sin(a * i); }
      return Math.hypot(re, im);
    };
    const sel = [];
    for (let k = 0; k <= kmax; k++) { const f = k * df; if (f > lo && f < hi) sel.push(k); }
    if (!sel.length) throw new Error("The tick search range is empty; check the ruler length.");
    const F = new Map(); let bk = sel[0], bv = -1;
    for (const k of sel) { const v = mag(k); F.set(k, v); if (v > bv) { bv = v; bk = k; } }
    const get = k => F.has(k) ? F.get(k) : mag(k);
    const y0 = Math.log(get(bk - 1) + 1e-12), y1 = Math.log(get(bk) + 1e-12), y2 = Math.log(get(bk + 1) + 1e-12);
    const den = y0 - 2 * y1 + y2, dk = den !== 0 ? 0.5 * (y0 - y2) / den : 0;
    const period = 1 / ((bk + dk) * df);
    const mags = sel.map(k => F.get(k)).sort((a, b) => a - b);
    const med = mags.length % 2 ? mags[(mags.length - 1) / 2] : (mags[mags.length / 2 - 1] + mags[mags.length / 2]) / 2;
    const snr = bv / med;
    if (snr < 4) throw new Error(`The ruler ticks are not clear enough (peak ${snr.toFixed(1)} times the background; 4 needed).`);
    return { pxPerMm: period / tickMm, method: "ruler ticks (Fourier)", details: { p1, p2, periodPx: period, snr } };
  }

  // Find the coloured or white sheet the pebbles lie on (pygrain.scale.detect_paper)
  function detectPaper(img, minFraction) {
    minFraction = minFraction || 0.15;
    const w = img.width, h = img.height, n = w * h;
    const [R, G, B] = blurRGB(img, 5);
    const [L, A, Bb] = labPlanes(R, G, B, n, true);
    // dominant colour of the central region by a coarse 3-D histogram (bins of 12)
    const counts = new Map();
    const x0 = Math.floor(w / 4), x1 = Math.floor(3 * w / 4), y0 = Math.floor(h / 4), y1 = Math.floor(3 * h / 4);
    const key = i => (Math.floor(L[i] / 12) * 64 + Math.floor(A[i] / 12)) * 64 + Math.floor(Bb[i] / 12);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const k = key(y * w + x); counts.set(k, (counts.get(k) || 0) + 1); }
    let dom = 0, dc = -1;
    for (const [k, c] of counts) if (c > dc || (c === dc && k < dom)) { dc = c; dom = k; }
    let sL = 0, sA = 0, sB = 0, sn = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = y * w + x;
      if (key(i) === dom) { sL += L[i]; sA += A[i]; sB += Bb[i]; sn++; }
    }
    const ref = [sL / sn, sA / sn, sB / sn];
    const cd = new Float64Array((x1 - x0) * (y1 - y0)); let ci = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = y * w + x; cd[ci++] = Math.hypot(L[i] - ref[0], A[i] - ref[1], Bb[i] - ref[2]); }
    const sd = Math.max(6, percentile(cd, 40) * 2.5);
    let m = new Uint8Array(n);
    for (let i = 0; i < n; i++) m[i] = Math.hypot(L[i] - ref[0], A[i] - ref[1], Bb[i] - ref[2]) < sd ? 1 : 0;
    m = closeEllipse(m, w, h, 31);
    const { labels, n: nl } = label(m, w, h, true);
    if (nl < 1) throw new Error("No sheet was found in the photo.");
    const areas = componentAreas(labels, nl);
    let k = 1; for (let i = 2; i <= nl; i++) if (areas[i] > areas[k]) k = i;
    const pts = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x; if (labels[i] !== k) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || labels[i - 1] !== k || labels[i + 1] !== k || labels[i - w] !== k || labels[i + w] !== k) pts.push([x, y]);
    }
    const hull = convexHull(pts);
    const filled = fillConvexPolygon(hull, w, h);
    let fa = 0; for (let i = 0; i < n; i++) fa += filled[i];
    if (fa < minFraction * n) throw new Error("The sheet found covers less than 15% of the photo. Move closer or use the ruler.");
    return { mask: filled, hull, rect: minAreaRect(hull), ref, area: fa };
  }

  /* Scale from a sheet of known size. If the whole sheet is in the photo both sides are used
   * (combine "max" as in PyGrain). If the sheet runs off the photo on one axis, the side running
   * along the other axis is whole and gives the scale. If it runs off on both axes no side is
   * whole: refused, unless allowCut, which returns a lower bound. */
  function scaleFromPaper(img, paper, opts) {
    opts = Object.assign({ combine: "max", edgeMargin: 3, allowCut: false }, typeof opts === "string" ? { combine: opts } : (opts || {}));
    paper = paper || "chart_22x28in";
    const [longMm, shortMm] = typeof paper === "string" ? PAPER_SIZES[paper] : paper;
    const name = typeof paper === "string" ? paper : paper.join("x") + " mm";
    const sh = detectPaper(img);
    const w = img.width, h = img.height, e = opts.edgeMargin;
    let xmin = Infinity, xmax = -1, ymin = Infinity, ymax = -1;
    for (const p of sh.hull) { xmin = Math.min(xmin, p[0]); xmax = Math.max(xmax, p[0]); ymin = Math.min(ymin, p[1]); ymax = Math.max(ymax, p[1]); }
    const cutX = xmin <= e || xmax >= w - 1 - e, cutY = ymin <= e || ymax >= h - 1 - e;
    const Lpx = Math.max(sh.rect.w, sh.rect.h), Spx = Math.min(sh.rect.w, sh.rect.h);
    const base = { sheetMask: sh.mask, hull: sh.hull };
    if (!cutX && !cutY) {
      const eL = Lpx / longMm, eS = Spx / shortMm, eA = Math.sqrt(sh.area / (longMm * shortMm));
      const value = { max: Math.max(eL, eS), mean: (eL + eS) / 2, area: eA }[opts.combine];
      const dis = 100 * Math.abs(eL - eS) / Math.max(eL, eS);
      const notes = dis > 3 ? [`The long and short sides of the sheet disagree by ${dis.toFixed(1)}%: the photo may be tilted.`] : [];
      return { ...base, pxPerMm: value, method: `sheet ${name} (${opts.combine})`, cut: false, notes,
        details: { sheetLongPx: Lpx, sheetShortPx: Spx, pxPerMmLong: eL, pxPerMmShort: eS, pxPerMmArea: eA, disagreementPct: dis } };
    }
    if (cutX && cutY) {
      if (!opts.allowCut) throw new Error("The sheet runs off the photo on two sides, so no whole side of it is visible. Take the photo so that at least one full side of the sheet is in it, use the ruler, or tick 'allow a cut sheet' for a lower-bound result.");
      const v = Math.max(Lpx / longMm, Spx / shortMm);
      return { ...base, pxPerMm: v, method: `sheet ${name}, cut on both axes (lower bound)`, cut: true, lowerBound: true,
        notes: ["The sheet is cut by the photo on both axes: px/mm is a lower bound, so sizes are upper bounds."], details: { sheetLongPx: Lpx, sheetShortPx: Spx } };
    }
    // one axis cut: the rectangle side that runs along the uncut axis is whole
    const c = sh.rect.corners, s1 = [c[1][0] - c[0][0], c[1][1] - c[0][1]], s2 = [c[2][0] - c[1][0], c[2][1] - c[1][1]];
    const ax = cutX ? [0, 1] : [1, 0];
    const l1 = Math.hypot(s1[0], s1[1]), l2 = Math.hypot(s2[0], s2[1]);
    const a1 = Math.abs(s1[0] * ax[0] + s1[1] * ax[1]) / l1, a2 = Math.abs(s2[0] * ax[0] + s2[1] * ax[1]) / l2;
    const full = a1 >= a2 ? l1 : l2, part = a1 >= a2 ? l2 : l1;
    // which sheet side is it? Prefer the one that runs along the photo's long axis when the
    // whole side does, then check that the cut side is not longer than the sheet allows.
    const fullAlongX = !cutX;
    const photoLongIsX = w >= h;
    let first = fullAlongX === photoLongIsX ? longMm : shortMm;
    let other = first === longMm ? shortMm : longMm;
    let v = full / first;
    if (part > other * v * 1.02) { [first, other] = [other, first]; v = full / first; }
    return { ...base, pxPerMm: v, method: `sheet ${name}, one whole side (${first} mm)`, cut: true, wholeSideMm: first,
      notes: [`The sheet runs off the photo; the scale comes from its one whole side (${first} mm).`], details: { wholeSidePx: full, cutSidePx: part } };
  }

  // band mask around a line (to hide the ruler from the detection); widthPx wide, extended by extendPx past both ends
  function bandMask(w, h, p1, p2, widthPx, extendPx) {
    const m = new Uint8Array(w * h);
    const L = Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) || 1, ux = (p2[0] - p1[0]) / L, uy = (p2[1] - p1[1]) / L;
    const half = widthPx / 2, e = extendPx || 0;
    const xs = [p1[0] - ux * e, p2[0] + ux * e], ys = [p1[1] - uy * e, p2[1] + uy * e];
    const x0 = Math.max(0, Math.floor(Math.min(...xs) - half)), x1 = Math.min(w - 1, Math.ceil(Math.max(...xs) + half));
    const y0 = Math.max(0, Math.floor(Math.min(...ys) - half)), y1 = Math.min(h - 1, Math.ceil(Math.max(...ys) + half));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const dx = x - p1[0], dy = y - p1[1], s = dx * ux + dy * uy, t = Math.abs(-dx * uy + dy * ux);
      if (s >= -e && s <= L + e && t <= half) m[y * w + x] = 1;
    }
    return m;
  }

  // ------------------------------------------------------------------ segmentation: board / bar
  // Pebble polarity as in the desktop app: Otsu of the blurred photo; if most of the central
  // part of the photo is brighter than the threshold, the background is bright, so pebbles are dark.
  function darkPebblesAuto(img) {
    const w = img.width, h = img.height;
    const g = toU8(gaussianBlur(toGray(img), w, h, 7, 2));
    const t = otsu(g);
    let above = 0, tot = 0;
    for (let y = Math.floor(h / 5); y < Math.floor(4 * h / 5); y++) for (let x = Math.floor(w / 5); x < Math.floor(4 * w / 5); x++) { tot++; if (g[y * w + x] > t) above++; }
    return above / Math.max(tot, 1) > 0.5;
  }

  /* pygrain.segment.segment_board: Gaussian blur, Otsu (on the sheet only when asked), closing with
   * an ellipse, removal of small objects and holes, removal of pebbles touching the photo edge,
   * the sheet edge or the ruler band. */
  function segmentBoard(img, opts) {
    opts = Object.assign({ closePx: 25, minAreaPx: 700, maxHolePx: null, blurPx: 7, dark: true, sheetMask: null, exclude: null, thresholdOn: "image", progress: noop }, opts || {});
    const w = img.width, h = img.height, n = w * h, P = opts.progress;
    const g = toU8(gaussianBlur(toGray(img), w, h, opts.blurPx | 1, 2));
    P(0.25, "Separating pebbles from the background");
    const onSheet = opts.thresholdOn === "sheet" && opts.sheetMask;
    const t = otsu(g, onSheet ? opts.sheetMask : null);
    const dark = !!opts.dark;
    let b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = dark ? (g[i] <= t ? 1 : 0) : (g[i] > t ? 1 : 0);
    let ck = Math.max(3, Math.round(opts.closePx)); if (ck % 2 === 0) ck++;
    b = closeEllipse(b, w, h, ck);
    P(0.5, "Cleaning up the outlines");
    b = removeSmallObjects(b, w, h, opts.minAreaPx);
    b = removeSmallHoles(b, w, h, opts.maxHolePx || opts.minAreaPx);
    b = clearBorder(b, w, h);
    let { labels, n: nl } = label(b, w, h, true);
    const drop = new Uint8Array(nl + 1);
    if (opts.sheetMask || opts.exclude) {
      const inner = opts.sheetMask ? erodeSquare(opts.sheetMask, w, h, 5) : null;
      const cnt = new Int32Array(nl + 1), inS = new Int32Array(nl + 1), inE = new Int32Array(nl + 1);
      for (let i = 0; i < n; i++) {
        const l = labels[i]; if (!l) continue;
        cnt[l]++; if (inner && inner[i]) inS[l]++; if (opts.exclude && opts.exclude[i]) inE[l]++;
      }
      for (let l = 1; l <= nl; l++) {
        if (inner && inS[l] / cnt[l] < 0.5) drop[l] = 1;
        if (opts.exclude && inE[l] / cnt[l] > 0.2) drop[l] = 1;
      }
    }
    const keep = new Uint8Array(n);
    for (let i = 0; i < n; i++) keep[i] = labels[i] && !drop[labels[i]] ? 1 : 0;
    return { ...label(keep, w, h, true), threshold: t, darkPebbles: dark };
  }

  // ------------------------------------------------------------------ segmentation: field (packed bed)
  // 8-bit image pyramid helpers (cv2.pyrDown / pyrUp, 5-tap binomial kernel, border reflect 101)
  function pyrDown3(ch, w, h) {
    const nw = (w + 1) >> 1, nh = (h + 1) >> 1, k = [1, 4, 6, 4, 1];
    return ch.map(src => {
      const tmp = new Int32Array(nw * h), out = new Uint8Array(nw * nh);
      for (let y = 0; y < h; y++) for (let x = 0; x < nw; x++) {
        let s = 0; for (let t = -2; t <= 2; t++) s += k[t + 2] * src[y * w + reflect101(2 * x + t, w)];
        tmp[y * nw + x] = s;
      }
      for (let y = 0; y < nh; y++) for (let x = 0; x < nw; x++) {
        let s = 0; for (let t = -2; t <= 2; t++) s += k[t + 2] * tmp[reflect101(2 * y + t, h) * nw + x];
        out[y * nw + x] = (s + 128) >> 8;
      }
      return out;
    });
  }
  function pyrUp3(ch, w, h, W, H) {
    // cv2.pyrUp: rows/cols extended as r[-1] = r[1] and r[n] = r[n-1]; even = r[i-1] + 6 r[i] + r[i+1], odd = 4 (r[i] + r[i+1])
    const up = (get, X, n) => {
      const i = X >> 1, g = k => get(k < 0 ? (n > 1 ? 1 : 0) : k >= n ? n - 1 : k);
      return X % 2 === 0 ? g(i - 1) + 6 * g(i) + g(i + 1) : 4 * (g(i) + g(i + 1));
    };
    return ch.map(src => {
      const tmp = new Int32Array(W * h), out = new Uint8Array(W * H);
      for (let y = 0; y < h; y++) { const o = y * w; for (let X = 0; X < W; X++) tmp[y * W + X] = up(i => src[o + i], X, w); }
      for (let Y = 0; Y < H; Y++) for (let x = 0; x < W; x++) out[Y * W + x] = Math.min(255, (up(i => tmp[i * W + x], Y, h) + 32) >> 6);
      return out;
    });
  }

  // cvRound: round half to even
  const rint = v => { const r = Math.round(v); return (r - v === 0.5 && r % 2 !== 0) ? r - 1 : r; };

  // mean shift of one level (cv2.pyrMeanShiftFiltering core: square spatial window, colour radius sr)
  function meanShiftLevel(src, w, h, sp, sr, dst, mask, progress) {
    const [S0, S1, S2] = src, isr2 = rint(sr * sr), MAXIT = 5, EPS = 1;
    for (let y = 0; y < h; y++) {
      if (progress && y % 32 === 0) progress(y / h);
      for (let x = 0; x < w; x++) {
        const i0 = y * w + x;
        if (mask && !mask[i0]) continue;
        let x0 = x, y0 = y, c0 = S0[i0], c1 = S1[i0], c2 = S2[i0];
        for (let it = 0; it < MAXIT; it++) {
          const minx = Math.max(rint(x0 - sp), 0), miny = Math.max(rint(y0 - sp), 0), maxx = Math.min(rint(x0 + sp), w - 1), maxy = Math.min(rint(y0 + sp), h - 1);
          let s0 = 0, s1 = 0, s2 = 0, sx = 0, sy = 0, cnt = 0;
          for (let yy = miny; yy <= maxy; yy++) {
            const row = yy * w; let rc = 0;
            for (let xx = minx; xx <= maxx; xx++) {
              const q = row + xx, t0 = S0[q], t1 = S1[q], t2 = S2[q];
              const d0 = t0 - c0, d1 = t1 - c1, d2 = t2 - c2;
              if (d0 * d0 + d1 * d1 + d2 * d2 <= isr2) { s0 += t0; s1 += t1; s2 += t2; sx += xx; rc++; }
            }
            cnt += rc; sy += yy * rc;
          }
          if (cnt === 0) break;
          const ic = 1 / cnt;
          const x1 = rint(sx * ic), y1 = rint(sy * ic);
          s0 = rint(s0 * ic); s1 = rint(s1 * ic); s2 = rint(s2 * ic);
          const stop = (x0 === x1 && y0 === y1) || Math.abs(x1 - x0) + Math.abs(y1 - y0) + (s0 - c0) ** 2 + (s1 - c1) ** 2 + (s2 - c2) ** 2 <= EPS;
          x0 = x1; y0 = y1; c0 = s0; c1 = s1; c2 = s2;
          if (stop) break;
        }
        dst[0][i0] = c0; dst[1][i0] = c1; dst[2][i0] = c2;
      }
    }
  }

  // cv2.pyrMeanShiftFiltering(img, sp, sr) with the default maxLevel = 1
  function pyrMeanShift(img, sp, sr, progress) {
    progress = progress || noop;
    const w = img.width, h = img.height, n = w * h;
    // OpenCV runs on BGR; the colour distance is the same in any channel order
    const src0 = channels(img);
    const w1 = (w + 1) >> 1, h1 = (h + 1) >> 1;
    const src1 = pyrDown3(src0, w, h);
    const dst1 = [new Uint8Array(w1 * h1), new Uint8Array(w1 * h1), new Uint8Array(w1 * h1)];
    meanShiftLevel(src1, w1, h1, Math.max(sp / 2, 1), sr, dst1, null, p => progress(0.7 * p));
    const dst0 = pyrUp3(dst1, w1, h1, w, h);
    // pixels next to a colour change of the coarse result get the full-resolution mean shift
    const isr22 = Math.max(rint(sr * sr), 16), m = new Uint8Array(n);
    const cd = (a, b) => (dst1[0][a] - dst1[0][b]) ** 2 + (dst1[1][a] - dst1[1][b]) ** 2 + (dst1[2][a] - dst1[2][b]) ** 2 >= isr22;
    for (let i = 1; i < h1 - 1; i++) for (let j = 1; j < w1 - 1; j++) {
      const p = i * w1 + j;
      const v = cd(p, p - 1) || cd(p, p + 1) || cd(p, p - w1 - 1) || cd(p, p - w1) || cd(p, p - w1 + 1) || cd(p, p + w1 - 1) || cd(p, p + w1) || cd(p, p + w1 + 1);
      const Y = 1 + 2 * i, X = 2 * j - 1;
      if (Y < h && X < w) m[Y * w + X] = v ? 1 : 0;
    }
    const mask = dilateSquare(m, w, h, 3);
    meanShiftLevel(src0, w, h, sp, sr, dst0, mask, p => progress(0.7 + 0.3 * p));
    return dst0;   // [R, G, B] planes
  }

  // skimage.filters.sobel magnitude, mode reflect
  function sobelMag(src, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const ym = reflectSym(y - 1, h) * w, y0 = y * w, yp = reflectSym(y + 1, h) * w;
      for (let x = 0; x < w; x++) {
        const xm = reflectSym(x - 1, w), xp = reflectSym(x + 1, w);
        const gx = ((src[ym + xp] - src[ym + xm]) + 2 * (src[y0 + xp] - src[y0 + xm]) + (src[yp + xp] - src[yp + xm])) / 4;
        const gy = ((src[yp + xm] - src[ym + xm]) + 2 * (src[yp + x] - src[ym + x]) + (src[yp + xp] - src[ym + xp])) / 4;
        out[y0 + x] = Math.sqrt((gx * gx + gy * gy) / 2);
      }
    }
    return out;
  }

  // binary min-heap keyed by (value, age)
  class Heap {
    constructor(cap) { this.v = new Float64Array(cap); this.a = new Float64Array(cap); this.i = new Int32Array(cap); this.n = 0; }
    grow() { const c = this.v.length * 2; for (const k of ["v", "a"]) { const t = new Float64Array(c); t.set(this[k]); this[k] = t; } const t = new Int32Array(c); t.set(this.i); this.i = t; }
    less(p, q) { return this.v[p] < this.v[q] || (this.v[p] === this.v[q] && this.a[p] < this.a[q]); }
    swap(p, q) { for (const k of ["v", "a", "i"]) { const t = this[k][p]; this[k][p] = this[k][q]; this[k][q] = t; } }
    push(val, age, idx) {
      if (this.n === this.v.length) this.grow();
      let c = this.n++; this.v[c] = val; this.a[c] = age; this.i[c] = idx;
      while (c > 0) { const p = (c - 1) >> 1; if (this.less(c, p)) { this.swap(c, p); c = p; } else break; }
    }
    pop() {
      const idx = this.i[0]; this.n--;
      if (this.n > 0) {
        this.v[0] = this.v[this.n]; this.a[0] = this.a[this.n]; this.i[0] = this.i[this.n];
        let c = 0;
        for (;;) { const l = 2 * c + 1, r = l + 1; let m = c; if (l < this.n && this.less(l, m)) m = l; if (r < this.n && this.less(r, m)) m = r; if (m === c) break; this.swap(c, m); c = m; }
      }
      return idx;
    }
  }

  // skimage.segmentation.watershed (connectivity 1, no compactness): label is set when a pixel is first reached
  function watershed(img, markers, w, h, mask) {
    const n = w * h, out = Int32Array.from(markers), heap = new Heap(1 << 16);
    let age = 0;
    for (let i = 0; i < n; i++) if (out[i] && (!mask || mask[i])) heap.push(img[i], age++, i);
    while (heap.n) {
      const p = heap.pop(), x = p % w, y = (p - x) / w, L = out[p];
      const nb = [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1];
      for (const q of nb) {
        if (q < 0 || out[q] || (mask && !mask[q])) continue;
        out[q] = L; heap.push(img[q], age++, q);
      }
    }
    if (mask) for (let i = 0; i < n; i++) if (!mask[i]) out[i] = 0;
    return out;
  }

  /* Region adjacency graph on boundaries + hierarchical merging (skimage graph.rag_boundary with
   * connectivity 2, then merge_hierarchical with the count-weighted mean boundary strength). */
  function ragMerge(lab, edge, w, h, thresh) {
    let nmax = 0; for (let i = 0; i < lab.length; i++) if (lab[i] > nmax) nmax = lab[i];
    const adj = Array.from({ length: nmax + 1 }, () => new Map());   // node -> Map(nbr -> {w (sum), c})
    const add = (a, b, val) => {
      let e = adj[a].get(b);
      if (!e) { e = { s: 0, c: 0 }; adj[a].set(b, e); adj[b].set(a, e); }
      e.s += val; e.c++;
    };
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, l = lab[i];
      let mn = l, mx = l;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          const v = lab[yy * w + xx]; if (v < mn) mn = v; if (v > mx) mx = v;
        }
      }
      if (mn !== l) add(mn, l, edge[i]);
      if (mx !== l) add(l, mx, edge[i]);
    }
    // edge data: weight (mean) and count
    const W = Array.from({ length: nmax + 1 }, () => new Map());
    for (let a = 1; a <= nmax; a++) for (const [b, e] of adj[a]) if (!W[a].has(b)) { const d = { weight: e.s / e.c, count: e.c, item: null }; W[a].set(b, d); W[b].set(a, d); }
    // priority queue of [weight, n1, n2, valid]
    const heap = [];
    const lessItem = (p, q) => p[0] < q[0] || (p[0] === q[0] && (p[1] < q[1] || (p[1] === q[1] && p[2] < q[2])));
    const hpush = it => { heap.push(it); let c = heap.length - 1; while (c > 0) { const p = (c - 1) >> 1; if (lessItem(heap[c], heap[p])) { [heap[c], heap[p]] = [heap[p], heap[c]]; c = p; } else break; } };
    const hpop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let c = 0; for (;;) { const l = 2 * c + 1, r = l + 1; let m = c; if (l < heap.length && lessItem(heap[l], heap[m])) m = l; if (r < heap.length && lessItem(heap[r], heap[m])) m = r; if (m === c) break; [heap[c], heap[m]] = [heap[m], heap[c]]; c = m; } } return top; };
    for (let a = 1; a <= nmax; a++) for (const [b, d] of W[a]) if (a < b) { d.item = [d.weight, a, b, true]; hpush(d.item); }
    const parent = new Int32Array(nmax + 1); for (let i = 0; i <= nmax; i++) parent[i] = i;
    const alive = new Uint8Array(nmax + 1); for (let i = 1; i <= nmax; i++) alive[i] = 1;
    while (heap.length && heap[0][0] < thresh) {
      const [, n1, n2, valid] = hpop();
      if (!valid) continue;
      for (const d of W[n1].values()) if (d.item) d.item[3] = false;
      for (const d of W[n2].values()) if (d.item) d.item[3] = false;
      // merge n1 (src) into n2 (dst)
      const nbrs = new Set([...W[n1].keys(), ...W[n2].keys()]); nbrs.delete(n1); nbrs.delete(n2);
      for (const nb of nbrs) {
        const ds = W[n1].get(nb), dd = W[n2].get(nb);
        const cs = ds ? ds.count : 0, cd = dd ? dd.count : 0, ws = ds ? ds.weight : 0, wd = dd ? dd.weight : 0;
        const nd = { count: cs + cd, weight: (cs * ws + cd * wd) / Math.max(cs + cd, 1), item: dd ? dd.item : null };
        if (ds) W[nb].delete(n1);
        W[n2].set(nb, nd); W[nb].set(n2, nd);
      }
      W[n2].delete(n1); W[n1] = new Map(); alive[n1] = 0; parent[n1] = n2;
      for (const [nb, d] of W[n2]) { if (d.item) d.item[3] = false; d.item = [d.weight, n2, nb, true]; hpush(d.item); }
    }
    const root = l => { while (parent[l] !== l) l = parent[l]; return l; };
    const out = new Int32Array(lab.length);
    const map = new Int32Array(nmax + 1);
    for (let l = 1; l <= nmax; l++) map[l] = root(l);
    for (let i = 0; i < lab.length; i++) out[i] = map[lab[i]];
    return out;
  }

  // morphological reconstruction by dilation (8-connected), Vincent's raster / anti-raster scans
  function reconstructDilation(seed, maskImg, w, h) {
    const r = Float64Array.from(seed);
    for (let i = 0; i < r.length; i++) if (r[i] > maskImg[i]) r[i] = maskImg[i];
    let changed = true, guard = 0;
    while (changed && guard++ < 10000) {
      changed = false;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x; let m = r[i];
        if (x > 0) m = Math.max(m, r[i - 1]);
        if (y > 0) { m = Math.max(m, r[i - w]); if (x > 0) m = Math.max(m, r[i - w - 1]); if (x < w - 1) m = Math.max(m, r[i - w + 1]); }
        m = Math.min(m, maskImg[i]);
        if (m !== r[i]) { r[i] = m; changed = true; }
      }
      for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
        const i = y * w + x; let m = r[i];
        if (x < w - 1) m = Math.max(m, r[i + 1]);
        if (y < h - 1) { m = Math.max(m, r[i + w]); if (x < w - 1) m = Math.max(m, r[i + w + 1]); if (x > 0) m = Math.max(m, r[i + w - 1]); }
        m = Math.min(m, maskImg[i]);
        if (m !== r[i]) { r[i] = m; changed = true; }
      }
    }
    return r;
  }

  // skimage.morphology.h_maxima for a float image
  function hMaxima(img, w, h, hh) {
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < img.length; i++) { if (img[i] < mn) mn = img[i]; if (img[i] > mx) mx = img[i]; }
    const out = new Uint8Array(img.length);
    if (hh > mx - mn) return out;
    const sh = new Float64Array(img.length);
    for (let i = 0; i < img.length; i++) sh[i] = img[i] - hh - 2 * 2.220446049250313e-16 * Math.abs(img[i]);
    const rec = reconstructDilation(sh, img, w, h);
    for (let i = 0; i < img.length; i++) out[i] = img[i] - rec[i] >= hh ? 1 : 0;
    return out;
  }

  // per-label pixel bounding boxes and areas
  function regionBoxes(lab, w, h) {
    let n = 0; for (let i = 0; i < lab.length; i++) if (lab[i] > n) n = lab[i];
    const x0 = new Int32Array(n + 1).fill(w), y0 = new Int32Array(n + 1).fill(h), x1 = new Int32Array(n + 1).fill(-1), y1 = new Int32Array(n + 1).fill(-1), area = new Int32Array(n + 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const l = lab[y * w + x]; if (!l) continue;
      area[l]++; if (x < x0[l]) x0[l] = x; if (x > x1[l]) x1[l] = x; if (y < y0[l]) y0[l] = y; if (y > y1[l]) y1[l] = y;
    }
    return { n, x0, y0, x1, y1, area };
  }

  // area of skimage's convex_image for a binary sub-mask (hull of the pixel-edge midpoints)
  function convexArea(m, bw, bh) {
    const pts = [];
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const i = y * bw + x; if (!m[i]) continue;
      if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1 || !m[i - 1] || !m[i + 1] || !m[i - bw] || !m[i + bw])
        pts.push([x - 0.5, y], [x + 0.5, y], [x, y - 0.5], [x, y + 0.5]);
    }
    const hull = convexHull(pts);
    if (hull.length < 3) { let a = 0; for (let i = 0; i < m.length; i++) a += m[i]; return a; }
    // count pixel centres inside or on the hull
    let cnt = 0;
    for (let y = 0; y < bh; y++) {
      let xl = Infinity, xr = -Infinity;
      for (let i = 0; i < hull.length; i++) {
        const a = hull[i], b = hull[(i + 1) % hull.length];
        if ((a[1] <= y && b[1] >= y) || (b[1] <= y && a[1] >= y)) {
          if (a[1] === b[1]) { xl = Math.min(xl, a[0], b[0]); xr = Math.max(xr, a[0], b[0]); }
          else { const x = a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]); xl = Math.min(xl, x); xr = Math.max(xr, x); }
        }
      }
      if (xr >= xl) cnt += Math.max(0, Math.min(bw - 1, Math.floor(xr + 1e-9)) - Math.max(0, Math.ceil(xl - 1e-9)) + 1);
    }
    return cnt;
  }

  // sub-mask of one label inside its bounding box
  function subMask(lab, w, l, bx) {
    const bw = bx.x1[l] - bx.x0[l] + 1, bh = bx.y1[l] - bx.y0[l] + 1, m = new Uint8Array(bw * bh);
    for (let y = 0; y < bh; y++) { const o = (y + bx.y0[l]) * w + bx.x0[l]; for (let x = 0; x < bw; x++) m[y * bw + x] = lab[o + x] === l ? 1 : 0; }
    return { m, bw, bh };
  }

  // split pebbles that the region growing merged (low solidity) at the necks of their distance map
  function splitNonconvex(lab, w, h, solidity, hh, minAreaPx) {
    const bx = regionBoxes(lab, w, h), out = new Int32Array(lab.length);
    let nxt = 1;
    for (let l = 1; l <= bx.n; l++) {
      if (!bx.area[l]) continue;
      const { m, bw, bh } = subMask(lab, w, l, bx);
      const sol = bx.area[l] / convexArea(m, bw, bh);
      const put = (mm, v) => { for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (mm[y * bw + x]) out[(y + bx.y0[l]) * w + x + bx.x0[l]] = v; };
      if (sol >= solidity) { put(m, nxt++); continue; }
      // distance to the background with a one-pixel frame of background
      const pw = bw + 2, ph = bh + 2, pm = new Uint8Array(pw * ph);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) pm[(y + 1) * pw + x + 1] = m[y * bw + x] ? 0 : 1;
      for (let x = 0; x < pw; x++) { pm[x] = 1; pm[(ph - 1) * pw + x] = 1; }
      for (let y = 0; y < ph; y++) { pm[y * pw] = 1; pm[y * pw + pw - 1] = 1; }
      const dd = sqDist(pm, pw, ph), d = new Float64Array(bw * bh);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) d[y * bw + x] = Math.sqrt(dd[(y + 1) * pw + x + 1]);
      const ds = ndiGaussian(d, bw, bh, 1);
      const hm = hMaxima(Float64Array.from(ds), bw, bh, hh);
      const mk = label(hm, bw, bh, true).labels;
      const neg = new Float64Array(bw * bh); for (let i = 0; i < neg.length; i++) neg[i] = -d[i];
      const sub = watershed(neg, mk, bw, bh, m);
      const sb = regionBoxes(sub, bw, bh);
      for (let s = 1; s <= sb.n; s++) {
        if (sb.area[s] < minAreaPx) continue;
        const sm = subMask(sub, bw, s, sb);
        if (sb.area[s] / convexArea(sm.m, sm.bw, sm.bh) < solidity) continue;
        const mm = new Uint8Array(bw * bh); for (let i = 0; i < mm.length; i++) mm[i] = sub[i] === s ? 1 : 0;
        put(mm, nxt++);
      }
    }
    return out;
  }

  /* pygrain.segment.segment_field (experimental, packed pebble beds): mean-shift smoothing, colour
   * gradient, watershed from low-gradient seeds, merging of regions across weak boundaries,
   * removal of edge and very large regions, splitting of non-convex regions. */
  function segmentField(img, opts) {
    opts = Object.assign({ smoothSpace: 12, smoothColour: 22, seedPercentile: 60, mergeThreshold: 0.45, splitH: 3.0, solidity: 0.85, minAreaPx: 120, maxAreaFraction: 0.15, exclude: null, progress: noop }, opts || {});
    const w = img.width, h = img.height, n = w * h, P = opts.progress;
    P(0.05, "Smoothing the photo (mean shift)");
    const ms = pyrMeanShift(img, opts.smoothSpace, opts.smoothColour, p => P(0.05 + 0.55 * p, "Smoothing the photo (mean shift)"));
    P(0.6, "Finding pebble edges");
    const lab3 = labPlanes(ms[0], ms[1], ms[2], n, true);
    let grad = new Float32Array(n);
    for (const ch of lab3) { const s = sobelMag(ch, w, h); for (let i = 0; i < n; i++) if (s[i] > grad[i]) grad[i] = s[i]; }
    grad = ndiGaussian(grad, w, h, 1);
    const p99 = Math.max(percentileTyped(grad, 99), 1e-9);
    for (let i = 0; i < n; i++) grad[i] /= p99;
    const pT = percentileTyped(grad, opts.seedPercentile);
    let seeds = new Uint8Array(n);
    for (let i = 0; i < n; i++) seeds[i] = grad[i] < pT ? 1 : 0;
    // binary erosion with a cross (disk(1)), border counts as foreground
    const er = new Uint8Array(n);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      er[i] = seeds[i] && (x === 0 || seeds[i - 1]) && (x === w - 1 || seeds[i + 1]) && (y === 0 || seeds[i - w]) && (y === h - 1 || seeds[i + w]) ? 1 : 0;
    }
    seeds = removeSmallObjects(er, w, h, 15);
    const mk = label(seeds, w, h, true).labels;
    P(0.7, "Growing regions from seeds");
    let lab = watershed(grad, mk, w, h, null);
    P(0.78, "Merging regions across weak edges");
    lab = ragMerge(lab, grad, w, h, opts.mergeThreshold);
    const plus = new Int32Array(n); for (let i = 0; i < n; i++) plus[i] = lab[i] + 1;
    lab = labelValues(plus, w, h, false).labels;
    if (opts.exclude) for (let i = 0; i < n; i++) if (opts.exclude[i]) lab[i] = 0;
    lab = clearBorderLabels(lab, w, h);
    const bx = regionBoxes(lab, w, h);
    for (let i = 0; i < n; i++) if (lab[i] && bx.area[lab[i]] > opts.maxAreaFraction * n) lab[i] = 0;
    P(0.85, "Splitting joined pebbles");
    lab = splitNonconvex(lab, w, h, opts.solidity, opts.splitH, opts.minAreaPx);
    if (opts.exclude) {
      const grown = dilateSquare(opts.exclude, w, h, 5), bad = new Set();
      for (let i = 0; i < n; i++) if (lab[i] && grown[i]) bad.add(lab[i]);
      if (bad.size) for (let i = 0; i < n; i++) if (bad.has(lab[i])) lab[i] = 0;
    }
    return relabelSequential(lab);
  }

  // ------------------------------------------------------------------ measurement
  /* pygrain.measure.measure_labels: for each region, the largest outer contour gives the Feret
   * a and b (on its convex hull) and the perimeter; area, centroid, ellipse axes and solidity
   * come from the whole region (scikit-image regionprops). */
  function measureLabels(lab, w, h, n, pxPerMm, minBmm) {
    const bx = regionBoxes(lab, w, h), s = pxPerMm, out = [];
    const sx = new Float64Array(bx.n + 1), sy = new Float64Array(bx.n + 1);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const l = lab[y * w + x]; if (l) { sx[l] += x; sy[l] += y; } }
    for (let l = 1; l <= bx.n; l++) {
      const A = bx.area[l]; if (!A) continue;
      const { m, bw, bh } = subMask(lab, w, l, bx);
      // largest 8-connected piece -> its outer contour
      const comp = label(m, bw, bh, true);
      let best = 1;
      if (comp.n > 1) { const ar = componentAreas(comp.labels, comp.n); for (let k = 2; k <= comp.n; k++) if (ar[k] > ar[best]) best = k; }
      let start = -1;
      for (let i = 0; i < m.length; i++) if (comp.labels[i] === best) { start = i; break; }
      const one = comp.n > 1 ? comp.labels.map(v => (v === best ? 1 : 0)) : m;
      const sxp = start % bw, syp = (start - sxp) / bw;
      const contour = traceBorder(one, bw, bh, sxp, syp).map(p => [p[0] + bx.x0[l], p[1] + bx.y0[l]]);
      const hull = convexHull(contour);
      const f = feretAxes(hull);
      const per = contour.length > 1 ? arcLength(contour) : 0;
      // central moments for the ellipse axes (skimage axis_major_length / axis_minor_length)
      const cx = sx[l] / A, cy = sy[l] / A;
      let mu20 = 0, mu02 = 0, mu11 = 0;
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) if (m[y * bw + x]) {
        const dx = x + bx.x0[l] - cx, dy = y + bx.y0[l] - cy; mu20 += dx * dx; mu02 += dy * dy; mu11 += dx * dy;
      }
      mu20 /= A; mu02 /= A; mu11 /= A;
      const tr = (mu20 + mu02) / 2, dt = Math.sqrt(Math.max(0, ((mu20 - mu02) / 2) ** 2 + mu11 * mu11));
      const l1 = tr + dt, l2 = Math.max(0, tr - dt);
      const solid = A / convexArea(m, bw, bh);
      const a = f.a / s, b = f.b / s;
      out.push({
        label: l, x: cx, y: cy, a_mm: a, b_mm: b, Deq_mm: Math.sqrt(a * b), ba: a > 0 ? b / a : NaN,
        a_ell_mm: 4 * Math.sqrt(l1) / s, b_ell_mm: 4 * Math.sqrt(l2) / s, area_mm2: A / (s * s), perimeter_mm: per / s,
        circularity: per > 0 ? 4 * Math.PI * A / (per * per) : NaN, solidity: solid,
        ends: f.ends, hull, contour, source: "auto",
      });
    }
    return minBmm > 0 ? out.filter(g => g.b_mm >= minBmm) : out;
  }

  // renumber 1, 2, 3 ... in reading order (rows top to bottom, then left to right)
  function readingOrder(grains, rowHeightPx) {
    const rh = Math.max(rowHeightPx || 1, 1);
    const g = grains.slice().sort((p, q) => Math.floor(p.y / rh) - Math.floor(q.y / rh) || p.x - q.x);
    g.forEach((r, i) => { r.id = i + 1; });
    return g;
  }

  // ------------------------------------------------------------------ statistics
  function percentile(arr, p) {      // numpy linear interpolation
    const v = Array.from(arr).filter(Number.isFinite).sort((a, b) => a - b);
    if (!v.length) return NaN;
    const k = (v.length - 1) * p / 100, f = Math.floor(k), c = Math.min(v.length - 1, f + 1);
    return v[f] + (v[c] - v[f]) * (k - f);
  }
  function percentileTyped(arr, p) {
    const v = Float32Array.from(arr).sort();
    const k = (v.length - 1) * p / 100, f = Math.floor(k), c = Math.min(v.length - 1, f + 1);
    return v[f] + (v[c] - v[f]) * (k - f);
  }

  function median(arr) { return percentile(arr, 50); }

  function summarize(grains, pcts) {
    pcts = pcts || [10, 16, 25, 50, 75, 84, 90];
    const out = { n: grains.length };
    if (!grains.length) return out;
    for (const [col, nm] of [["b_mm", "b"], ["a_mm", "a"], ["Deq_mm", "Deq"]]) {
      const v = grains.map(r => r[col]);
      for (const p of pcts) out[`D${p}_${nm}`] = percentile(v, p);
      out[`mean_${nm}`] = v.reduce((s, x) => s + x, 0) / v.length;
    }
    out.median_ba = median(grains.map(r => r.ba));
    out.sorting_b = Math.sqrt(out.D84_b / out.D16_b);
    return out;
  }

  function folkWard(bmm) {
    const b = bmm.filter(x => Number.isFinite(x) && x > 0);
    if (b.length < 5) return null;
    const phi = x => -Math.log2(percentile(b, 100 - x));
    const [p5, p16, p25, p50, p75, p84, p95] = [5, 16, 25, 50, 75, 84, 95].map(phi);
    const mz = (p16 + p50 + p84) / 3;
    const si = (p84 - p16) / 4 + (p95 - p5) / 6.6;
    const sk = p95 !== p5 ? (p16 + p84 - 2 * p50) / (2 * (p84 - p16)) + (p5 + p95 - 2 * p50) / (2 * (p95 - p5)) : NaN;
    const kg = p75 !== p25 ? (p95 - p5) / (2.44 * (p75 - p25)) : NaN;
    const words = si < 0.35 ? "very well sorted" : si < 0.5 ? "well sorted" : si < 0.71 ? "moderately well sorted"
      : si < 1.0 ? "moderately sorted" : si < 2.0 ? "poorly sorted" : "very poorly sorted";
    return { mean_phi: mz, mean_mm: Math.pow(2, -mz), sorting_phi: si, skewness: sk, kurtosis: kg, sorting_class: words };
  }

  // agreement of paired image and calliper values (same pebbles)
  function pairedStats(img, cal) {
    const i = [], c = [];
    for (let k = 0; k < img.length; k++) if (Number.isFinite(img[k]) && Number.isFinite(cal[k]) && cal[k] > 0) { i.push(img[k]); c.push(cal[k]); }
    const n = i.length; if (!n) return { n: 0 };
    const d = i.map((x, k) => x - c[k]), mean = d.reduce((s, x) => s + x, 0) / n;
    const sd = n > 1 ? Math.sqrt(d.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1)) : NaN;
    let r = NaN;
    if (n > 2) {
      const mi = i.reduce((s, x) => s + x, 0) / n, mc = c.reduce((s, x) => s + x, 0) / n;
      let sxy = 0, sxx = 0, syy = 0;
      for (let k = 0; k < n; k++) { sxy += (i[k] - mi) * (c[k] - mc); sxx += (i[k] - mi) ** 2; syy += (c[k] - mc) ** 2; }
      r = sxy / Math.sqrt(sxx * syy);
    }
    return {
      n, bias: mean, sd, loa_low: mean - 1.96 * sd, loa_high: mean + 1.96 * sd,
      mae_pct: d.reduce((s, x, k) => s + Math.abs(x) / c[k], 0) / n * 100,
      rmse: Math.sqrt(d.reduce((s, x) => s + x * x, 0) / n), ratio: i.reduce((s, x, k) => s + x / c[k], 0) / n, r,
    };
  }

  // ratio and offset calibrations, each tested by leaving one pebble out at a time
  function calibrationTest(img, cal) {
    const i = [], c = [];
    for (let k = 0; k < img.length; k++) if (Number.isFinite(img[k]) && Number.isFinite(cal[k]) && cal[k] > 0 && img[k] > 0) { i.push(img[k]); c.push(cal[k]); }
    const n = i.length;
    const res = { n, none: { value: null, mae: n ? i.reduce((s, x, k) => s + Math.abs(x - c[k]) / c[k], 0) / n * 100 : NaN } };
    if (n < 3) return res;
    let lr = 0, lo = 0;
    for (let k = 0; k < n; k++) {
      let sr = 0, so = 0;
      for (let j = 0; j < n; j++) if (j !== k) { sr += c[j] / i[j]; so += c[j] - i[j]; }
      const kr = sr / (n - 1), ko = so / (n - 1);
      lr += Math.abs(i[k] * kr - c[k]) / c[k]; lo += Math.abs(i[k] + ko - c[k]) / c[k];
    }
    res.ratio = { value: i.reduce((s, x, k) => s + c[k] / x, 0) / n, mae: lr / n * 100 };
    res.offset = { value: i.reduce((s, x, k) => s + c[k] - x, 0) / n, mae: lo / n * 100 };
    let best = "none";
    for (const m of ["ratio", "offset"]) if (res[m].mae < res[best].mae) best = m;
    if (best !== "none" && res[best].mae > res.none.mae - 1.0) best = "none";   // offered only if it helps by > 1 point
    res.best = best;
    return res;
  }

  /* pooled calliper pairs from several sites (calibration carried to other reaches):
   * leave-one-SITE-out with 3 or more sites, otherwise leave-one-pebble-out */
  function profileTest(pairs) {
    const sites = [...new Set(pairs.map(p => p.site))];
    const out = { n_sites: sites.length, n_pairs: pairs.length, scheme: sites.length >= 3 ? "leave-one-site-out" : "leave-one-pebble-out" };
    for (const ax of ["a", "b"]) {
      const q = pairs.filter(p => p[ax + "_img"] > 0 && p[ax + "_cal"] > 0);
      if (q.length < 3) continue;
      const groups = sites.length >= 3 ? q.map(p => p.site) : q.map((_, k) => k);
      const err = { none: [], ratio: [], offset: [] };
      for (const g of [...new Set(groups)]) {
        const tr = q.filter((_, k) => groups[k] !== g), te = q.filter((_, k) => groups[k] === g);
        const kr = tr.reduce((s, p) => s + p[ax + "_cal"] / p[ax + "_img"], 0) / tr.length;
        const ko = tr.reduce((s, p) => s + p[ax + "_cal"] - p[ax + "_img"], 0) / tr.length;
        for (const p of te) {
          const im = p[ax + "_img"], ca = p[ax + "_cal"];
          err.none.push(Math.abs(im - ca) / ca); err.ratio.push(Math.abs(im * kr - ca) / ca); err.offset.push(Math.abs(im + ko - ca) / ca);
        }
      }
      const mae = {}; for (const k in err) mae[k] = err[k].reduce((s, x) => s + x, 0) / err[k].length * 100;
      let best = "none"; for (const k of ["ratio", "offset"]) if (mae[k] < mae[best]) best = k;
      if (best !== "none" && mae[best] > mae.none - 1.0) best = "none";
      out[ax] = {
        ratio: q.reduce((s, p) => s + p[ax + "_cal"] / p[ax + "_img"], 0) / q.length,
        offset: q.reduce((s, p) => s + p[ax + "_cal"] - p[ax + "_img"], 0) / q.length, mae, best, n: q.length,
      };
    }
    return out;
  }

  // ------------------------------------------------------------------ one call: photo -> pebbles
  /* Same settings path as the desktop app (_analyze_kwargs):
   *   o.surface   "board" | "bar" | "field"
   *   o.scale     {pxPerMm, method, sheetMask?} for the photo as given (full resolution)
   *   o.ruler     {p1, p2} in photo pixels (hidden from the detection: 40 mm band, 25 mm past the ends)
   *   o.minB      smallest b kept, mm (board/bar default 4; field: <= 8 means 20 px at working scale)
   *   o.closePx   "auto" or a number of pixels (board/bar)
   *   o.dark      "auto" | "darker" | "lighter"
   *   o.maxSide   board/bar run at full resolution up to this long side (else area-reduced)
   *   o.fieldMaxSide  field runs on a copy with this long side (1200)                           */
  function analyze(img, o) {
    o = Object.assign({ surface: "board", scale: null, ruler: null, minB: 4, closePx: "auto", dark: "auto", maxSide: 4096, fieldMaxSide: 1200, progress: noop }, o || {});
    const P = o.progress, t0 = Date.now();
    const W = img.width, H = img.height, pxmm = o.scale.pxPerMm;
    const field = o.surface === "field";
    const cap = field ? o.fieldMaxSide : o.maxSide;
    const f = Math.min(1, cap / Math.max(W, H));
    let work = img;
    if (f < 1) { P(0.02, "Preparing the photo"); work = resizeArea(img, Math.max(1, Math.round(W * f)), Math.max(1, Math.round(H * f)), 1 / f); }
    const w = work.width, h = work.height, pxw = pxmm * f;
    let exclude = null;
    if (o.ruler && o.ruler.p1 && o.ruler.p2) {
      const p1 = [o.ruler.p1[0] * f, o.ruler.p1[1] * f], p2 = [o.ruler.p2[0] * f, o.ruler.p2[1] * f];
      exclude = bandMask(w, h, p1, p2, 40 * pxw, 25 * pxw);
    }
    let sheetMask = o.scale.sheetMask || null;
    if (sheetMask && f < 1) sheetMask = resizeMaskNearest(sheetMask, W, H, w, h);
    let seg, dark = null, params = {}, minB;
    if (!field) {
      dark = o.dark === "auto" ? darkPebblesAuto(work) : o.dark === "darker";
      let cp = o.closePx === "auto" || o.closePx == null ? Math.round(4 * pxw) : Math.round(+o.closePx * f);
      cp = Math.max(3, cp | 1);
      params = {
        closePx: cp, minAreaPx: Math.round(Math.max(40, 0.5 * (Math.max(o.minB, 2) * pxw) ** 2)), maxHolePx: Math.round((40 * pxw) ** 2),
        dark, thresholdOn: o.surface === "board" && sheetMask ? "sheet" : "image",
      };
      seg = segmentBoard(work, Object.assign({}, params, { sheetMask: o.surface === "board" ? sheetMask : null, exclude, progress: P }));
      minB = o.minB > 0 ? o.minB : 0;
    } else {
      seg = segmentField(work, { exclude, progress: P });
      minB = o.minB > 8 ? o.minB : 20 / pxw;
      params = { workingScale: f };
    }
    P(0.92, "Measuring pebbles");
    let grains = measureLabels(seg.labels, w, h, seg.n, pxw, minB);
    if (f !== 1) for (const g of grains) {        // report positions in photo pixels
      g.x /= f; g.y /= f;
      g.ends = g.ends && g.ends.map(p => [p[0] / f, p[1] / f]);
      g.hull = g.hull.map(p => [p[0] / f, p[1] / f]);
      g.contour = g.contour.map(p => [p[0] / f, p[1] / f]);
    }
    const rowH = median(grains.map(g => Math.sqrt(g.area_mm2))) * pxmm * 1.2;
    grains = readingOrder(grains, Number.isFinite(rowH) ? rowH : 50);
    P(1, "Done");
    return {
      grains, labels: seg.labels, n: seg.n, workWidth: w, workHeight: h, f, threshold: seg.threshold, darkPebbles: dark,
      params, minBmm: minB, ms: Date.now() - t0,
    };
  }

  // pebble added by hand: a-axis ends p0,p1 and b-axis ends p2,p3 (photo pixels)
  function manualPebble(p, pxmm) {
    let a = Math.hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]) / pxmm, b = Math.hypot(p[3][0] - p[2][0], p[3][1] - p[2][1]) / pxmm;
    let ends = [p[0], p[1], p[2], p[3]];
    if (b > a) { [a, b] = [b, a]; ends = [p[2], p[3], p[0], p[1]]; }
    const x = (p[0][0] + p[1][0] + p[2][0] + p[3][0]) / 4, y = (p[0][1] + p[1][1] + p[2][1] + p[3][1]) / 4;
    return {
      label: 0, x, y, a_mm: a, b_mm: b, Deq_mm: Math.sqrt(a * b), ba: b / a, a_ell_mm: NaN, b_ell_mm: NaN,
      area_mm2: Math.PI / 4 * a * b, perimeter_mm: NaN, circularity: NaN, solidity: NaN,
      ends, hull: null, contour: null, source: "manual", manual_pts: p.map(q => [q[0], q[1]]),
    };
  }

  return {
    VERSION, PAPER_SIZES, toGray, gaussianBlur, ndiGaussian, otsu, sqDist, closeDisk, closeEllipse, dilateEllipse, label, labelValues,
    removeSmallObjects, removeSmallHoles, clearBorder, convexHull, feretAxes, minAreaRect, traceBorder, arcLength, polyArea,
    detectPaper, scaleFromPaper, scaleFromPoints, scaleFromRulerTicks, scaleKnown, darkPebblesAuto, segmentBoard, segmentField,
    pyrMeanShift, sobelMag, watershed, ragMerge, splitNonconvex, hMaxima, reconstructDilation, convexArea, measureLabels, readingOrder,
    percentile, median, summarize, folkWard, pairedStats, calibrationTest, profileTest, analyze, manualPebble, bandMask,
    rgbToLab8, rgbToLab8u, resizeArea,
  };
});
