/* PyGrain Mobile 1.3: date taken and GPS position from a JPEG's EXIF data
 * (same fields and order as field_app.read_exif). License: GPL-3.0-or-later. */
(function (root) {
  "use strict";
  function readExif(buf) {
    const out = {};
    try {
      const d = new DataView(buf);
      if (d.getUint16(0) !== 0xffd8) return out;
      let p = 2;
      while (p + 4 < d.byteLength) {
        const marker = d.getUint16(p), len = d.getUint16(p + 2);
        if (marker === 0xffe1 && d.getUint32(p + 4) === 0x45786966) return parseTiff(d, p + 10, out);
        if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break;
        p += 2 + len;
      }
    } catch (e) { /* no EXIF */ }
    return out;
  }
  function parseTiff(d, t, out) {
    const le = d.getUint16(t) === 0x4949;
    const u16 = (o) => d.getUint16(t + o, le), u32 = (o) => d.getUint32(t + o, le);
    const ifd = (off) => {
      const tags = {}; const n = u16(off);
      for (let i = 0; i < n; i++) {
        const e = off + 2 + i * 12, tag = u16(e), type = u16(e + 2), cnt = u32(e + 4);
        const size = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }[type] || 1;
        const vo = size * cnt > 4 ? u32(e + 8) : e + 8;
        tags[tag] = { type, cnt, vo };
      }
      return tags;
    };
    const str = (x) => { let s = ""; for (let i = 0; i < x.cnt; i++) { const c = d.getUint8(t + x.vo + i); if (!c) break; s += String.fromCharCode(c); } return s; };
    const rat = (x, i) => u32(x.vo + 8 * i) / (u32(x.vo + 8 * i + 4) || 1);
    const ifd0 = ifd(u32(4));
    let dt = ifd0[36867] ? str(ifd0[36867]) : ifd0[306] ? str(ifd0[306]) : "";
    if (!dt && ifd0[0x8769]) { const ex = ifd(u32(ifd0[0x8769].vo)); if (ex[36867]) dt = str(ex[36867]); }
    if (dt) out.date_taken = dt;
    if (ifd0[0x8825]) {
      const g = ifd(u32(ifd0[0x8825].vo));
      if (g[2] && g[4]) {
        const deg = (x) => rat(x, 0) + rat(x, 1) / 60 + rat(x, 2) / 3600;
        let lat = deg(g[2]), lon = deg(g[4]);
        if (g[1] && str(g[1]) === "S") lat = -lat;
        if (g[3] && str(g[3]) === "W") lon = -lon;
        out.lat = Math.round(lat * 1e6) / 1e6; out.lon = Math.round(lon * 1e6) / 1e6;
        if (g[6]) out.alt_m = Math.round(rat(g[6], 0) * 10) / 10;
      }
    }
    return out;
  }
  root.PyGrainExif = { readExif };
})(typeof self !== "undefined" ? self : this);
