/* PyGrain Mobile 1.3: a small Excel (.xlsx) writer with formulas, styles and a picture, and a ZIP writer.
 * Formulas are written with their values already worked out, so the numbers show in any viewer,
 * and Excel recalculates them when the file opens (calliper values typed later update the sheets).
 * License: GPL-3.0-or-later. */
(function (root) {
  "use strict";

  // ------------------------------------------------------------------ ZIP (stored, no compression)
  const CRC = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  const enc = new TextEncoder();
  function zip(files) {          // files: [{name, data: string | Uint8Array}]
    const now = new Date();
    const dtime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const ddate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const parts = [], central = [];
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === "string" ? enc.encode(f.data) : f.data;
      const crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dtime, true); h.setUint16(12, ddate, true); h.setUint32(14, crc, true);
      h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), name, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dtime, true); c.setUint16(14, ddate, true); c.setUint32(16, crc, true); c.setUint32(20, data.length, true);
      c.setUint32(24, data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), name);
      off += 30 + name.length + data.length;
    }
    const csize = central.reduce((s, a) => s + a.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, csize, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: "application/zip" });
  }

  // ------------------------------------------------------------------ cell helpers
  const xesc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  function colName(j) { let s = ""; for (j++; j > 0; j = Math.floor((j - 1) / 26)) s = String.fromCharCode(65 + ((j - 1) % 26)) + s; return s; }
  function ref(r, c) { return colName(c) + (r + 1); }

  // ------------------------------------------------------------------ workbook
  class Sheet {
    constructor(name) { this.name = name; this.rows = new Map(); this.widths = {}; this.heights = {}; this.merges = []; this.freeze = null; this.image = null; }
    // r, c are 1-based like openpyxl; cell = {v, f, s, array}
    set(r, c, cell) { if (!this.rows.has(r)) this.rows.set(r, new Map()); this.rows.get(r).set(c, cell); return cell; }
    get(r, c) { const row = this.rows.get(r); return row ? row.get(c) : undefined; }
  }
  class Workbook {
    constructor() { this.sheets = []; this.styles = [{}]; this.styleKeys = new Map([["{}", 0]]); }
    sheet(name) { const s = new Sheet(name); this.sheets.push(s); return s; }
    // style: {bold, italic, fill: "DDEBF7", borderBottom: "999999", fmt: "0.00", wrap, center}
    style(st) {
      if (!st) return 0;
      const k = JSON.stringify(st);
      if (!this.styleKeys.has(k)) { this.styleKeys.set(k, this.styles.length); this.styles.push(st); }
      return this.styleKeys.get(k);
    }
    stylesXml() {
      const fonts = ['<font><sz val="10"/><name val="Arial"/></font>'], fontK = { "": 0 };
      const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'], fillK = { "": 0 };
      const borders = ["<border><left/><right/><top/><bottom/><diagonal/></border>"], borderK = { "": 0 };
      const fmts = [], fmtK = { "": 0, "0": 1, "0.00": 2 };
      const xfs = [];
      for (const st of this.styles) {
        const fk = (st.bold ? "b" : "") + (st.italic ? "i" : "");
        if (!(fk in fontK)) { fontK[fk] = fonts.length; fonts.push(`<font>${st.bold ? "<b/>" : ""}${st.italic ? "<i/>" : ""}<sz val="10"/><name val="Arial"/></font>`); }
        const fl = st.fill || "";
        if (!(fl in fillK)) { fillK[fl] = fills.length; fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${fl}"/><bgColor indexed="64"/></patternFill></fill>`); }
        const bd = st.borderBottom || "";
        if (!(bd in borderK)) { borderK[bd] = borders.length; borders.push(`<border><left/><right/><top/><bottom style="thin"><color rgb="FF${bd}"/></bottom><diagonal/></border>`); }
        const nf = st.fmt || "";
        if (!(nf in fmtK)) { fmtK[nf] = 164 + fmts.length; fmts.push(`<numFmt numFmtId="${fmtK[nf]}" formatCode="${xesc(nf)}"/>`); }
        const al = st.wrap || st.center ? `<alignment${st.center ? ' horizontal="center"' : ""}${st.wrap ? ' wrapText="1"' : ""}/>` : "";
        xfs.push(`<xf numFmtId="${fmtK[nf]}" fontId="${fontK[fk]}" fillId="${fillK[fl]}" borderId="${borderK[bd]}" xfId="0"` +
          `${fmtK[nf] ? ' applyNumberFormat="1"' : ""}${fontK[fk] ? ' applyFont="1"' : ""}${fillK[fl] ? ' applyFill="1"' : ""}${borderK[bd] ? ' applyBorder="1"' : ""}` +
          `${al ? ' applyAlignment="1">' + al + "</xf>" : "/>"}`);
      }
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        (fmts.length ? `<numFmts count="${fmts.length}">${fmts.join("")}</numFmts>` : "") +
        `<fonts count="${fonts.length}">${fonts.join("")}</fonts><fills count="${fills.length}">${fills.join("")}</fills>` +
        `<borders count="${borders.length}">${borders.join("")}</borders>` +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        `<cellXfs count="${xfs.length}">${xfs.join("")}</cellXfs>` +
        '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
    }
    sheetXml(sh, idx) {
      const rows = [...sh.rows.keys()].sort((a, b) => a - b);
      let maxC = 1, maxR = 1;
      const out = [];
      for (const r of rows) {
        const cells = [...sh.rows.get(r).entries()].sort((a, b) => a[0] - b[0]);
        maxR = Math.max(maxR, r);
        const ht = sh.heights[r] ? ` ht="${sh.heights[r]}" customHeight="1"` : "";
        const cx = [];
        for (const [c, cell] of cells) {
          maxC = Math.max(maxC, c);
          const R = ref(r - 1, c - 1), s = cell.s ? ` s="${cell.s}"` : "";
          const v = cell.v;
          if (cell.f != null) {
            const ftag = cell.array ? `<f t="array" ref="${R}">${xesc(cell.f)}</f>` : `<f>${xesc(cell.f)}</f>`;
            if (typeof v === "number" && Number.isFinite(v)) cx.push(`<c r="${R}"${s}>${ftag}<v>${v}</v></c>`);
            else cx.push(`<c r="${R}"${s} t="str">${ftag}<v>${v == null || (typeof v === "number") ? "" : xesc(v)}</v></c>`);
          } else if (typeof v === "number") {
            cx.push(Number.isFinite(v) ? `<c r="${R}"${s}><v>${v}</v></c>` : `<c r="${R}"${s}/>`);
          } else if (typeof v === "boolean") cx.push(`<c r="${R}"${s} t="b"><v>${v ? 1 : 0}</v></c>`);
          else if (v == null || v === "") cx.push(`<c r="${R}"${s}/>`);
          else cx.push(`<c r="${R}"${s} t="inlineStr"><is><t xml:space="preserve">${xesc(v)}</t></is></c>`);
        }
        out.push(`<row r="${r}"${ht}>${cx.join("")}</row>`);
      }
      const cols = Object.keys(sh.widths).map(Number).sort((a, b) => a - b)
        .map((c) => `<col min="${c}" max="${c}" width="${sh.widths[c]}" customWidth="1"/>`).join("");
      let pane = "";
      if (sh.freeze) {
        const [fr, fc] = sh.freeze;   // first unfrozen row and column, 1-based (B2 = [2, 2])
        const xs = fc - 1, ys = fr - 1;
        pane = `<sheetViews><sheetView workbookViewId="0"${idx === 0 ? ' tabSelected="1"' : ""}><pane${xs ? ` xSplit="${xs}"` : ""}${ys ? ` ySplit="${ys}"` : ""} topLeftCell="${ref(fr - 1, fc - 1)}" activePane="bottomRight" state="frozen"/><selection pane="bottomRight"/></sheetView></sheetViews>`;
      } else pane = `<sheetViews><sheetView workbookViewId="0"${idx === 0 ? ' tabSelected="1"' : ""}/></sheetViews>`;
      return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<dimension ref="A1:${ref(maxR - 1, maxC - 1)}"/>${pane}<sheetFormatPr defaultRowHeight="13"/>` +
        (cols ? `<cols>${cols}</cols>` : "") + `<sheetData>${out.join("")}</sheetData>` +
        (sh.merges.length ? `<mergeCells count="${sh.merges.length}">${sh.merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "") +
        '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
        (sh.image ? '<drawing r:id="rId1"/>' : "") + "</worksheet>";
    }
    // returns a Blob
    toBlob() {
      const files = [];
      const imgs = this.sheets.filter((s) => s.image);
      files.push({ name: "[Content_Types].xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        (imgs.length ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : "") +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        this.sheets.map((s, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        imgs.map((s, k) => `<Override PartName="/xl/drawings/drawing${k + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`).join("") +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
        '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>' });
      files.push({ name: "_rels/.rels", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
        '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>' });
      const iso = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      files.push({ name: "docProps/core.xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
        `<dc:creator>PyGrain Mobile</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${iso}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${iso}</dcterms:modified></cp:coreProperties>` });
      files.push({ name: "docProps/app.xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>PyGrain Mobile</Application></Properties>' });
      files.push({ name: "xl/workbook.xml", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<bookViews><workbookView/></bookViews><sheets>${this.sheets.map((s, i) => `<sheet name="${xesc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets>` +
        '<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>' });
      files.push({ name: "xl/_rels/workbook.xml.rels", data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        this.sheets.map((s, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
        `<Relationship Id="rId${this.sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` });
      const sheetXml = this.sheets.map((s, i) => this.sheetXml(s, i));    // styles registered while writing
      files.push({ name: "xl/styles.xml", data: this.stylesXml() });
      let k = 0;
      this.sheets.forEach((s, i) => {
        files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml[i] });
        if (!s.image) return;
        k++;
        const im = s.image, emu = 9525;
        files.push({ name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`, data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing" Target="../drawings/drawing${k}.xml"/></Relationships>` });
        files.push({ name: `xl/drawings/drawing${k}.xml`, data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
          `<xdr:oneCellAnchor><xdr:from><xdr:col>${im.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${im.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
          `<xdr:ext cx="${Math.round(im.width * emu)}" cy="${Math.round(im.height * emu)}"/>` +
          `<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="${k + 1}" name="Image ${k}"/><xdr:cNvPicPr><a:picLocks noChangeAspect="1"/></xdr:cNvPicPr></xdr:nvPicPr>` +
          `<xdr:blipFill><a:blip r:embed="rId1"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
          `<xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${Math.round(im.width * emu)}" cy="${Math.round(im.height * emu)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic>` +
          "<xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>" });
        files.push({ name: `xl/drawings/_rels/drawing${k}.xml.rels`, data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/image${k}.jpeg"/></Relationships>` });
        files.push({ name: `xl/media/image${k}.jpeg`, data: im.data });
      });
      const b = zip(files);
      return new Blob([b], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    }
  }

  root.PyGrainXlsx = { Workbook, zip, colName, crc32 };
})(typeof self !== "undefined" ? self : this);
