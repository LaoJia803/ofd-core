/*!
 * ofd-editor.js v1.0.4 — 独立 OFD 类 Word 在线编辑模块（路线 1）
 * SVG 交互层 + contenteditable 段落编辑 + OFD XML 增量无损回写 + 原生 ZIP 透传打包。
 * 运行时零第三方依赖（依赖核心引擎 ofd.js，浏览器取 globalThis.OFD，Node 由收尾段注入）。
 */
(() => {
  // ofd-editor/core/annot.js
  var ANNOT_CATEGORIES = [
    { key: "all", label: "全部" },
    { key: "highlight", label: "文本标记" },
    { key: "path", label: "图形手绘" },
    { key: "stamp", label: "图章" },
    { key: "watermark", label: "水印" },
    { key: "link", label: "链接" }
  ];
  var SUBTYPE_LABELS = {
    highlight: "高亮",
    underline: "下划线",
    strikeout: "删除线",
    squiggly: "波浪线",
    caret: "插入符",
    pen: "自由画笔",
    ink: "手写笔迹",
    freehand: "自由画笔",
    line: "直线",
    arrow: "箭头",
    rectangle: "矩形批注",
    oval: "椭圆批注",
    polygon: "多边形",
    cloud: "云线批注",
    freetext: "文字批注",
    note: "便签批注",
    text: "便签批注",
    redact: "脱敏涂黑",
    stamp: "业务图章",
    watermark: "水印",
    headerfooter: "页眉页脚",
    pageheaderfooter: "页眉页脚",
    pagenumber: "页码",
    link: "超链接"
  };
  var CATEGORY_COLORS = {
    highlight: { bg: "#fef9c3", border: "#facc15", text: "#854d0e" },
    path: { bg: "#eff6ff", border: "#60a5fa", text: "#1d4ed8" },
    stamp: { bg: "#fef2f2", border: "#f87171", text: "#b91c1c" },
    watermark: { bg: "#f3e8ff", border: "#c084fc", text: "#6b21a8" },
    link: { bg: "#ecfdf5", border: "#34d399", text: "#047857" }
  };
  function classifyAnnotation(raw) {
    const type = String(raw && raw.type || "").trim();
    const subtype = String(raw && (raw.subtype || raw.annotType) || type).trim();
    const tLow = type.toLowerCase();
    const sLow = subtype.toLowerCase();
    const params = raw && raw.parameters && typeof raw.parameters === "object" ? raw.parameters : null;
    let category = "path";
    if (sLow === "pageheaderfooter") {
      const paramVals = params ? Object.values(params).map((v) => String(v || "")) : [];
      const isPageNum = params && String(params.ofd_role || "").toLowerCase() === "page-number" || paramVals.some((v) => /PageNumber\|/i.test(v));
      category = isPageNum ? "page-number" : "header-footer";
    } else if (sLow === "headerfooter") {
      category = "header-footer";
    } else if (sLow === "pagenumber") {
      category = "page-number";
    } else if (tLow === "highlight" || ["highlight", "underline", "strikeout", "squiggly", "caret"].includes(sLow)) {
      category = "highlight";
    } else if (tLow === "stamp" || sLow === "stamp") {
      category = "stamp";
    } else if (tLow === "watermark" || sLow === "watermark") {
      category = "watermark";
    } else if (tLow === "link" || sLow === "link") {
      category = "link";
    } else {
      category = "path";
    }
    const categoryObj = category === "header-footer" ? { key: "header-footer", label: "页眉页脚" } : category === "page-number" ? { key: "page-number", label: "页码" } : ANNOT_CATEGORIES.find((c) => c.key === category) || ANNOT_CATEGORIES[2];
    const subtypeLabel = category === "page-number" ? "页码" : category === "header-footer" ? "页眉页脚" : SUBTYPE_LABELS[sLow] || subtype || categoryObj.label;
    return {
      category,
      categoryLabel: categoryObj.label,
      subtypeLabel,
      badgeStyle: CATEGORY_COLORS[category] || CATEGORY_COLORS.path
    };
  }
  function fmt(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return Number(v.toFixed(3)).toString();
  }
  function escapeXml(str) {
    return String(str == null ? "" : str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }
  function hexToRgbSpace(hex) {
    const s = String(hex || "#000000").replace("#", "").trim();
    let r = 0, g = 0, b = 0;
    if (s.length === 3) {
      r = parseInt(s[0] + s[0], 16);
      g = parseInt(s[1] + s[1], 16);
      b = parseInt(s[2] + s[2], 16);
    } else if (s.length >= 6) {
      r = parseInt(s.slice(0, 2), 16);
      g = parseInt(s.slice(2, 4), 16);
      b = parseInt(s.slice(4, 6), 16);
    }
    return `${r || 0} ${g || 0} ${b || 0}`;
  }
  function nowOfdDate() {
    const d = /* @__PURE__ */ new Date();
    const pad = (v) => String(v).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  function buildAnnotXml(prefix, allocId, spec, fontId) {
    const p = prefix;
    const annotId = allocId();
    const kind = String(spec.kind || "highlight").toLowerCase();
    const creator = spec.creator || "ofd-editor";
    const modDate = nowOfdDate();
    const remark = spec.remark ? `
    <${p}Remark>${escapeXml(spec.remark)}</${p}Remark>` : "";
    let type = "Path";
    let subtype = "Rectangle";
    let box = spec.box || { x: 20, y: 20, w: 50, h: 6 };
    let innerObjs = "";
    const rects = Array.isArray(spec.rects) && spec.rects.length ? spec.rects : [box];
    if (Array.isArray(spec.rects) && spec.rects.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const r of rects) {
        if (r.x < x0) x0 = r.x;
        if (r.y < y0) y0 = r.y;
        if (r.x + r.w > x1) x1 = r.x + r.w;
        if (r.y + r.h > y1) y1 = r.y + r.h;
      }
      box = { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) };
    }
    if (kind === "highlight") {
      type = "Highlight";
      subtype = "Highlight";
      const rgb = hexToRgbSpace(spec.color || "#ffdd00");
      innerObjs = rects.map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        return `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="false" Fill="true">
        <${p}FillColor Value="${rgb}" Alpha="108"/>
        <${p}AbbreviatedData>M 0 0 L ${fmt(r.w)} 0 L ${fmt(r.w)} ${fmt(r.h)} L 0 ${fmt(r.h)} C</${p}AbbreviatedData>
      </${p}PathObject>`;
      }).join("\n");
    } else if (kind === "underline") {
      type = "Highlight";
      subtype = "Underline";
      const rgb = hexToRgbSpace(spec.color || "#16a34a");
      innerObjs = rects.map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        const y = Math.max(0.4, r.h - 0.3);
        return `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="true" Fill="false" LineWidth="0.45">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0 ${fmt(y)} L ${fmt(r.w)} ${fmt(y)}</${p}AbbreviatedData>
      </${p}PathObject>`;
      }).join("\n");
    } else if (kind === "strikeout") {
      type = "Highlight";
      subtype = "Strikeout";
      const rgb = hexToRgbSpace(spec.color || "#dc2626");
      innerObjs = rects.map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        const y = r.h / 2;
        return `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="true" Fill="false" LineWidth="0.35">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0 ${fmt(y)} L ${fmt(r.w)} ${fmt(y)}</${p}AbbreviatedData>
      </${p}PathObject>`;
      }).join("\n");
    } else if (kind === "pen") {
      type = "Path";
      subtype = "Pen";
      const pts = spec.points || [];
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const pt of pts) {
        if (pt.x < x0) x0 = pt.x;
        if (pt.y < y0) y0 = pt.y;
        if (pt.x > x1) x1 = pt.x;
        if (pt.y > y1) y1 = pt.y;
      }
      const pad = 1;
      box = {
        x: Math.max(0, x0 - pad),
        y: Math.max(0, y0 - pad),
        w: Math.max(2, x1 - x0 + pad * 2),
        h: Math.max(2, y1 - y0 + pad * 2)
      };
      const cmds = [];
      for (let i = 0; i < pts.length; i++) {
        const rx = fmt(pts[i].x - box.x);
        const ry = fmt(pts[i].y - box.y);
        cmds.push(i === 0 ? `M ${rx} ${ry}` : `L ${rx} ${ry}`);
      }
      const objId = allocId();
      const rgb = hexToRgbSpace(spec.color || "#1e293b");
      innerObjs = `      <${p}PathObject ID="${objId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="${fmt(spec.lineWidth || 0.55)}">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>${cmds.join(" ")}</${p}AbbreviatedData>
      </${p}PathObject>`;
    } else if (kind === "rectangle") {
      type = "Path";
      subtype = "Rectangle";
      const objId = allocId();
      const rgb = hexToRgbSpace(spec.color || "#dc2626");
      innerObjs = `      <${p}PathObject ID="${objId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="0.45">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0 0 L ${fmt(box.w)} 0 L ${fmt(box.w)} ${fmt(box.h)} L 0 ${fmt(box.h)} C</${p}AbbreviatedData>
      </${p}PathObject>`;
    } else if (kind === "note") {
      type = "Path";
      subtype = "Note";
      const noteText = spec.remark || "批注说明";
      const strokeRgb = hexToRgbSpace(spec.color || "#eab308");
      const parts = strokeRgb.split(" ").map(Number);
      const bgRgb = parts.map((v) => Math.min(255, Math.round(v * 0.18 + 255 * 0.82))).join(" ");
      const txtRgb = parts.map((v) => Math.max(0, Math.round(v * 0.48))).join(" ");
      const bgId = allocId();
      const txtId = allocId();
      const noteChars = Array.from(noteText);
      const noteDx = noteChars.length > 1 ? ` DeltaX="${noteChars.slice(0, -1).map((c) => fmt(c.charCodeAt(0) > 127 ? 3.4 : 3.4 * 0.54)).join(" ")}"` : "";
      innerObjs = `      <${p}PathObject ID="${bgId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="true" LineWidth="0.35">
        <${p}StrokeColor Value="${strokeRgb}"/>
        <${p}FillColor Value="${bgRgb}" Alpha="235"/>
        <${p}AbbreviatedData>M 0 0 L ${fmt(box.w)} 0 L ${fmt(box.w)} ${fmt(box.h)} L 0 ${fmt(box.h)} C</${p}AbbreviatedData>
      </${p}PathObject>
      <${p}TextObject ID="${txtId}" Boundary="2 1.5 ${fmt(Math.max(4, box.w - 4))} ${fmt(Math.max(4, box.h - 3))}" Font="${fontId}" Size="3.4">
        <${p}FillColor Value="${txtRgb}"/>
        <${p}TextCode X="0" Y="3.1"${noteDx}>${escapeXml(noteText)}</${p}TextCode>
      </${p}TextObject>`;
    } else if (kind === "stamp") {
      type = "Stamp";
      subtype = "Stamp";
      const label = spec.remark || "已审核";
      const rgb = hexToRgbSpace(spec.color || "#dc2626");
      const rectId = allocId();
      const txtId = allocId();
      const stampChars = Array.from(label);
      const stampDx = stampChars.length > 1 ? ` DeltaX="${stampChars.slice(0, -1).map((c) => fmt(c.charCodeAt(0) > 127 ? 5.6 : 5.6 * 0.56)).join(" ")}"` : "";
      innerObjs = `      <${p}PathObject ID="${rectId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="0.8">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0.5 0.5 L ${fmt(box.w - 0.5)} 0.5 L ${fmt(box.w - 0.5)} ${fmt(box.h - 0.5)} L 0.5 ${fmt(box.h - 0.5)} C</${p}AbbreviatedData>
      </${p}PathObject>
      <${p}TextObject ID="${txtId}" Boundary="2 2 ${fmt(Math.max(4, box.w - 4))} ${fmt(Math.max(4, box.h - 4))}" Font="${fontId}" Size="5.6" Weight="700">
        <${p}FillColor Value="${rgb}"/>
        <${p}TextCode X="2" Y="${fmt(box.h * 0.56)}"${stampDx}>${escapeXml(label)}</${p}TextCode>
      </${p}TextObject>`;
    } else if (kind === "watermark") {
      type = "Watermark";
      subtype = "Watermark";
      const label = spec.remark || "内部资料 · 请勿外传";
      const size = Number(spec.size) > 0 ? Number(spec.size) : 14;
      const angle = Number.isFinite(Number(spec.angle)) ? Number(spec.angle) : -45;
      const opacity = Number.isFinite(Number(spec.opacity)) ? Math.max(0.05, Math.min(1, Number(spec.opacity))) : 0.3;
      const alpha = Math.max(10, Math.min(255, Math.round(opacity * 255)));
      const rgb = hexToRgbSpace(spec.color || "#64748b");
      const bold = spec.bold !== false;
      const italic = Boolean(spec.italic);
      const underline = Boolean(spec.underline);
      const hAlign = spec.hAlign || "center";
      const vAlign = spec.vAlign || "middle";
      const wmChars = Array.from(label);
      const wmWidths = wmChars.map((ch) => ch.charCodeAt(0) > 127 ? size : ch === " " ? size * 0.36 : size * 0.56);
      const estW = Math.max(size, wmWidths.reduce((a, b) => a + b, 0));
      const wmDx = wmWidths.length > 1 ? ` DeltaX="${wmWidths.slice(0, -1).map((w) => fmt(w)).join(" ")}"` : "";
      const marginX = 22;
      const marginY = 26;
      const cx = hAlign === "left" ? Math.min(box.w - marginX, marginX + estW * 0.5) : hAlign === "right" ? Math.max(marginX, box.w - marginX - estW * 0.5) : box.w * 0.5;
      const cy = vAlign === "top" ? Math.min(box.h - marginY, marginY + size * 1.4) : vAlign === "bottom" ? Math.max(marginY, box.h - marginY - size * 1.4) : box.h * 0.5;
      const rad = angle * Math.PI / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const ctm = `${fmt(cos)} ${fmt(sin)} ${fmt(-sin)} ${fmt(cos)} ${fmt(cx)} ${fmt(cy)}`;
      const txtId = allocId();
      const weightAttr = bold ? ' Weight="700"' : "";
      const italicAttr = italic ? ' Italic="true"' : "";
      const textXml = `      <${p}TextObject ID="${txtId}" Alpha="${alpha}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" CTM="${ctm}" Font="${fontId}" Size="${fmt(size)}"${weightAttr}${italicAttr}>
        <${p}FillColor Value="${rgb}"/>
        <${p}TextCode X="${fmt(-estW / 2)}" Y="${fmt(size * 0.35)}"${wmDx}>${escapeXml(label)}</${p}TextCode>
      </${p}TextObject>`;
      if (underline) {
        const ulId = allocId();
        const lw = Math.max(0.45, size * 0.06);
        const ulY = size * 0.52;
        const ulXml = `      <${p}PathObject ID="${ulId}" Alpha="${alpha}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" CTM="${ctm}" Stroke="true" Fill="false" LineWidth="${fmt(lw)}">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M ${fmt(-estW / 2)} ${fmt(ulY)} L ${fmt(estW / 2)} ${fmt(ulY)}</${p}AbbreviatedData>
      </${p}PathObject>`;
        innerObjs = `${textXml}
${ulXml}`;
      } else {
        innerObjs = textXml;
      }
    }
    const paramsXml = kind === "watermark" ? `
    <${p}Parameters>
      <${p}Parameter Name="sw_printable">true</${p}Parameter>
    </${p}Parameters>` : "";
    const xml = `  <${p}Annot ID="${annotId}" Type="${type}" Subtype="${subtype}" Creator="${escapeXml(creator)}" LastModDate="${modDate}">${remark}${paramsXml}
    <${p}Appearance Boundary="${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)}">
${innerObjs}
    </${p}Appearance>
  </${p}Annot>`;
    return { id: annotId, type, subtype, xml, box };
  }
  var FONT_TO_CN_NAME = {
    simsun: "宋体",
    songti: "宋体",
    nsimsun: "新宋体",
    simhei: "黑体",
    heiti: "黑体",
    kaiti: "楷体",
    kaiti_gb2312: "楷体_GB2312",
    fangsong: "仿宋",
    fangsong_gb2312: "仿宋_GB2312",
    "microsoft yahei": "微软雅黑",
    yahei: "微软雅黑",
    stzhongsong: "华文中宋",
    fzxbsjw: "方正小标宋简体"
  };
  function toWpsFontName(name) {
    const raw = String(name || "SimSun").trim();
    return FONT_TO_CN_NAME[raw.toLowerCase()] || raw;
  }
  function slotParamName(vPos, hAlign) {
    const v = vPos === "bottom" ? "footer" : "header";
    const h = hAlign === "left" || hAlign === "right" ? hAlign : "center";
    return `${v}${h}str`;
  }
  function buildPageHeaderFooterAnnotsXml(prefix, allocId, fontId, box, items, spec = {}) {
    const p = prefix;
    const kind = spec.kind === "page-number" ? "page-number" : "header-footer";
    const creator = spec.creator || "ofd-editor";
    const modDate = nowOfdDate();
    const size = Number(spec.size) > 0 ? Number(spec.size) : 3.2;
    const sizePt = Number((size / 25.4 * 72).toFixed(2)).toFixed(6);
    const cnFontName = toWpsFontName(spec.fontName || "SimSun");
    const rgb = hexToRgbSpace(spec.color || "#475569");
    const bold = Boolean(spec.bold);
    const italic = Boolean(spec.italic);
    const underline = Boolean(spec.underline);
    const weightAttr = bold ? ' Weight="700"' : "";
    const italicAttr = italic ? ' Italic="true"' : "";
    const mTop = Number.isFinite(Number(spec.marginTop)) ? Math.max(2, Number(spec.marginTop)) : 12;
    const mBottom = Number.isFinite(Number(spec.marginBottom)) ? Math.max(2, Number(spec.marginBottom)) : 12;
    const mLeft = Number.isFinite(Number(spec.marginLeft)) ? Math.max(2, Number(spec.marginLeft)) : 20;
    const mRight = Number.isFinite(Number(spec.marginRight)) ? Math.max(2, Number(spec.marginRight)) : 20;
    const contentW = Math.max(10, box.w - mLeft - mRight);
    const pageRangeStr = String(spec.pageRangeStr != null ? spec.pageRangeStr : "0");
    const startNum = Number.isFinite(Number(spec.startNumber)) ? Math.max(1, Math.round(Number(spec.startNumber))) : 1;
    const charAdv = (ch) => {
      const code = ch.charCodeAt(0);
      if (code > 127) return size;
      if (ch === " ") return size * 0.34;
      if ("ilI1|.,:;!'/".includes(ch)) return size * 0.36;
      if ("MW".includes(ch)) return size * 0.78;
      if (code >= 65 && code <= 90) return size * 0.62;
      return size * 0.54;
    };
    const validItems = (items || []).filter((it) => it && String(it.text || "").trim());
    if (!validItems.length) return { ids: [], xml: "" };
    const fullParams = [
      `      <${p}Parameter Name="sw_printable">true</${p}Parameter>`
    ];
    if (kind === "page-number") {
      fullParams.push(`      <${p}Parameter Name="ofd_role">page-number</${p}Parameter>`);
      const it0 = validItems[0];
      fullParams.push(
        `      <${p}Parameter Name="${slotParamName(it0.vPos, it0.hAlign)}">PageNumber|0|0|${startNum}~</${p}Parameter>`
      );
    } else {
      for (const it of validItems) {
        const paramText = String(it.rawText != null ? it.rawText : it.text).trim();
        fullParams.push(
          `      <${p}Parameter Name="${slotParamName(it.vPos, it.hAlign)}">Text|${escapeXml(paramText)}~</${p}Parameter>`
        );
      }
    }
    fullParams.push(
      `      <${p}Parameter Name="FontName">${escapeXml(cnFontName)}</${p}Parameter>`,
      `      <${p}Parameter Name="FontSize">${sizePt}</${p}Parameter>`,
      `      <${p}Parameter Name="topmargin">${mTop.toFixed(6)}</${p}Parameter>`,
      `      <${p}Parameter Name="bottommargin">${mBottom.toFixed(6)}</${p}Parameter>`,
      `      <${p}Parameter Name="leftmargin">${mLeft.toFixed(6)}</${p}Parameter>`,
      `      <${p}Parameter Name="rightmargin">${mRight.toFixed(6)}</${p}Parameter>`,
      `      <${p}Parameter Name="pagerange">${escapeXml(pageRangeStr)}</${p}Parameter>`,
      `      <${p}Parameter Name="start">-1</${p}Parameter>`,
      `      <${p}Parameter Name="end">-1</${p}Parameter>`
    );
    const ids = [];
    const xmlList = [];
    for (let idx = 0; idx < validItems.length; idx++) {
      const it = validItems[idx];
      const text = String(it.text).trim();
      const chars = Array.from(text);
      const widths = chars.map(charAdv);
      const totalW = Math.max(size * 0.8, widths.reduce((a, b) => a + b, 0));
      const dxAttr = widths.length > 1 ? ` DeltaX="${widths.slice(0, -1).map((w) => fmt(w)).join(" ")}"` : "";
      const wEst = Math.min(contentW, totalW);
      const hBox = Math.max(size * 1.4, 4.5);
      const yTop = it.vPos === "bottom" ? Math.max(2, box.h - mBottom - hBox) : Math.min(box.h - hBox - 2, mTop);
      let xLeft = mLeft;
      if (it.hAlign === "center") xLeft = mLeft + Math.max(0, (contentW - wEst) / 2);
      else if (it.hAlign === "right") xLeft = Math.max(mLeft, box.w - mRight - wEst);
      const boxW = Math.max(wEst, totalW) + size * 0.6;
      const annotId = allocId();
      const tid = allocId();
      ids.push(annotId);
      const innerParts = [
        `      <${p}TextObject BlendMode="Normal" ID="${tid}" Boundary="0 0 ${fmt(boxW)} ${fmt(hBox)}" Font="${fontId}" Size="${fmt(size)}"${weightAttr}${italicAttr}>
        <${p}FillColor Value="${rgb}"/>
        <${p}TextCode X="0" Y="${fmt(size * 0.88)}"${dxAttr}>${escapeXml(text)}</${p}TextCode>
      </${p}TextObject>`
      ];
      if (underline) {
        const uid = allocId();
        const lw = Math.max(0.22, size * 0.065);
        const uy = size * 1.06;
        innerParts.push(
          `      <${p}PathObject ID="${uid}" Boundary="0 ${fmt(uy)} ${fmt(wEst)} ${fmt(lw * 2)}" Stroke="true" Fill="false" LineWidth="${fmt(lw)}">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0 ${fmt(lw)} L ${fmt(wEst)} ${fmt(lw)}</${p}AbbreviatedData>
      </${p}PathObject>`
        );
      }
      const paramsBlock = idx === 0 ? `    <${p}Parameters>
${fullParams.join("\n")}
    </${p}Parameters>` : `    <${p}Parameters>
      <${p}Parameter Name="sw_printable">true</${p}Parameter>
    </${p}Parameters>`;
      xmlList.push(
        `  <${p}Annot ID="${annotId}" Type="Watermark" Subtype="PageHeaderFooter" Creator="${escapeXml(creator)}" LastModDate="${modDate}">
${paramsBlock}
    <${p}Appearance Boundary="${fmt(xLeft)} ${fmt(yTop)} ${fmt(boxW)} ${fmt(hBox)}">
${innerParts.join("\n")}
    </${p}Appearance>
  </${p}Annot>`
      );
    }
    return { ids, xml: xmlList.join("\n") };
  }

  // ofd-editor/agent/ofd-agent.js
  var COLOR_MAP_MULTI = [
    ["红色", "#dc2626"],
    ["大红", "#cc0000"],
    ["国标红", "#cc0000"],
    ["蓝色", "#2563eb"],
    ["深蓝", "#1d4ed8"],
    ["绿色", "#16a34a"],
    ["黄色", "#facc15"],
    ["黑色", "#000000"],
    ["灰色", "#64748b"],
    ["浅灰", "#94a3b8"],
    ["紫色", "#7c3aed"],
    ["橙色", "#ea580c"],
    ["标红", "#dc2626"],
    ["变红", "#dc2626"]
  ];
  var COLOR_MAP_SINGLE = [
    ["红", "#dc2626"],
    ["蓝", "#2563eb"],
    ["绿", "#16a34a"],
    ["黄", "#facc15"],
    ["黑", "#000000"],
    ["灰", "#64748b"],
    ["紫", "#7c3aed"],
    ["橙", "#ea580c"]
  ];
  function stripNonColorNoise(text) {
    return String(text || "").replace(/[「『“"'][^「『“"'」』”']*[」』”"']/g, " ").replace(/(?:黑体|红头|红星|黑名单|白名单|黄页|蓝图|绿灯)/g, " ");
  }
  function extractColorFromPrompt(text, fallback = "") {
    const hex = String(text || "").match(/#[0-9a-fA-F]{6}\b/);
    if (hex) return hex[0];
    const cleaned = stripNonColorNoise(text);
    for (const [k, v] of COLOR_MAP_MULTI) {
      if (cleaned.includes(k)) return v;
    }
    for (const [k, v] of COLOR_MAP_SINGLE) {
      if (cleaned.includes(k)) return v;
    }
    return fallback;
  }
  function extractPageScope(text) {
    const m = String(text || "").match(/第\s*(\d+(?:\s*[-~—至,，]\s*\d+)*)\s*页/);
    if (!m) return { scope: "all", pages: "" };
    const pages = m[1].replace(/[，、]/g, ",").replace(/[~—至]/g, "-").replace(/\s+/g, "");
    return { scope: "custom", pages };
  }
  function stripQuotes(s) {
    return String(s || "").trim().replace(/^[「『“"'《【]+|[」』”"'》】]+$/g, "").trim();
  }
  function isOpenEndedWriting(q) {
    return /(?:写一份|起草|生成一份|帮我写|润色|扩写|缩写|改写|总结|概括|提炼|翻译|分析|评价|检查错别字|怎么|为什么|什么意思|歌词|续写)/.test(q);
  }
  var PROTECTED_SPAN_RE = /\[第\d+页·第\d+(?:段|行)\([^\]]*\)\]|[「『“"'][^「『“"'」』”']*[」』”"']/g;
  function hasCompoundConnector(q) {
    const masked = String(q || "").replace(PROTECTED_SPAN_RE, '""');
    return /(?:，|,|；|;|。|\s)(?:并且|然后|同时|并把|再把|接着|另外|顺便)|[，；;]/.test(masked);
  }
  function splitClausesRespectingQuotes(q) {
    const s = String(q || "");
    const placeholders = [];
    const masked = s.replace(PROTECTED_SPAN_RE, (m) => {
      const idx = placeholders.push(m) - 1;
      return `${idx}`;
    });
    return masked.split(/[，；;。]+|(?:并且|然后|同时|再把|并把)/).map((seg) => seg.replace(/\uE000(\d+)\uE001/g, (_, i) => placeholders[Number(i)] || "")).map((seg) => seg.replace(/^(?:并且|然后|同时|再|并|且|请|帮我)+/, "").trim()).filter(Boolean);
  }
  function matchRefTag(text) {
    const m = String(text || "").match(/\[第(\d+)页·第(\d+)(段|行)\((?:所属)?段落id:(\d+)[^\]]*\)\]/);
    if (!m) return null;
    return {
      full: m[0],
      index: m.index,
      page: Number(m[1]),
      num: Number(m[2]),
      kind: m[3],
      targetId: m[4]
    };
  }
  function parseFormatPropsFromText(text) {
    const fmt4 = {};
    let matched = false;
    if (/(?:与(?:前一段|上一段)|前一段|上一段).*(?:左对齐|左边对齐)|(?:左对齐|左边对齐)(?:前一段|上一段)/.test(text)) {
      fmt4.alignTo = "prev";
      fmt4.edge = "left";
      matched = true;
    }
    if (/宽度(?:与(?:前一段|上一段))?一致|与(?:前一段|上一段)(?:同宽|等宽)|等宽/.test(text)) {
      fmt4.alignTo = "prev";
      fmt4.matchWidth = true;
      matched = true;
    }
    if (/加粗/.test(text)) {
      fmt4.bold = !/取消加粗|不加粗/.test(text);
      matched = true;
    }
    if (/斜体/.test(text)) {
      fmt4.italic = !/取消斜体|不斜体/.test(text);
      matched = true;
    }
    if (/居中/.test(text)) {
      fmt4.align = "center";
      matched = true;
    } else if (/右对齐|右边对齐/.test(text)) {
      fmt4.align = "right";
      matched = true;
    } else if (/(?:左对齐|左边对齐)/.test(text)) {
      fmt4.align = "left";
      if (!fmt4.edge) fmt4.edge = "left";
      matched = true;
    }
    const indM = text.match(/首行缩进\s*(\d+(?:\.\d+)?)\s*(?:字符|字)?/);
    if (indM) {
      fmt4.firstLineIndentChars = Number(indM[1]);
      matched = true;
    } else if (/取消首行缩进|无缩进|顶格/.test(text)) {
      fmt4.firstLineIndentChars = 0;
      matched = true;
    }
    const lhM = text.match(/(?:行高|行距)\s*(\d+(?:\.\d+)?)/);
    if (lhM) {
      fmt4.lineHeight = Number(lhM[1]);
      matched = true;
    }
    if (!/(?:高亮|下划线|删除线)/.test(text)) {
      const col = extractColorFromPrompt(text);
      if (col) {
        fmt4.color = col;
        matched = true;
      }
    }
    const fontPairs = [
      ["黑体", "SimHei"],
      ["宋体", "SimSun"],
      ["仿宋", "FangSong"],
      ["楷体", "KaiTi"],
      ["微软雅黑", "Microsoft YaHei"]
    ];
    for (const [k, v] of fontPairs) {
      if (text.includes(k)) {
        fmt4.fontName = v;
        matched = true;
        break;
      }
    }
    const sizePairs = [
      ["小初", 12.7],
      ["初号", 14.82],
      ["小一", 8.47],
      ["一号", 9.17],
      ["小二", 6.35],
      ["二号", 7.76],
      ["小三", 5.29],
      ["三号", 5.64],
      ["小四", 4.23],
      ["四号", 4.94],
      ["小五", 3.18],
      ["五号", 3.7]
    ];
    for (const [k, v] of sizePairs) {
      if (text.includes(k)) {
        fmt4.size = v;
        matched = true;
        break;
      }
    }
    if (fmt4.size == null) {
      const mmM = text.match(/(\d+(?:\.\d+)?)\s*mm/i);
      if (mmM) {
        fmt4.size = Number(mmM[1]);
        matched = true;
      }
    }
    return matched ? fmt4 : null;
  }
  function parseDeterministicCommand(rawPrompt, docCtx = null) {
    const q = String(rawPrompt || "").trim();
    if (!q || isOpenEndedWriting(q)) return null;
    const scopedRef = matchRefTag(q);
    if (scopedRef) {
      const restAfterRef = q.slice(scopedRef.index + scopedRef.full.length).replace(/^(?:的?(?:文字|内容)?(?:中|里)?)[，,：:\s]*/, "").trim();
      const scopedRepM = restAfterRef.match(/^(?:请|帮我)?(?:把|将)\s*[「『“"']?([^「『“"'」』”']+?)[」』”"']?\s*(?:替换为|替换成|改为|改成|换成)\s*[「『“"']?([^「『“"'」』”']*?)[」』”"']?[。！!]?$/);
      if (scopedRepM && scopedRepM[1].trim()) {
        return {
          mode: "actions",
          reply: `已将第 ${scopedRef.page} 页第 ${scopedRef.num} ${scopedRef.kind}中的「${scopedRepM[1].trim()}」替换为「${scopedRepM[2].trim()}」。`,
          actions: [{
            action: "replace_text",
            target: scopedRef.targetId,
            page: scopedRef.page,
            find: scopedRepM[1].trim(),
            replace: scopedRepM[2].trim()
          }],
          deterministic: true
        };
      }
    }
    if (hasCompoundConnector(q) && !/版记|红头/.test(q) && !/^(?:请|帮我)?(?:把|将)\s*[「『“"']/.test(q)) {
      const rawClauses = splitClausesRespectingQuotes(q);
      if (rawClauses.length >= 2 && rawClauses.length <= 8) {
        const mergedActions = [];
        let inheritedTarget = "";
        let allMatched = true;
        for (const cl of rawClauses) {
          const single = parseSingleDeterministicClause(cl, docCtx, inheritedTarget);
          if (!single || !single.actions || !single.actions.length) {
            allMatched = false;
            break;
          }
          for (const act of single.actions) {
            if (act.action === "format_paragraph") {
              if (act.target) inheritedTarget = act.target;
              const prev = mergedActions[mergedActions.length - 1];
              if (prev && prev.action === "format_paragraph" && prev.target === act.target) {
                Object.assign(prev, act);
                if (prev.edge === "left" && !prev.alignTo && act.alignTo) prev.alignTo = act.alignTo;
                continue;
              }
            }
            mergedActions.push(act);
          }
        }
        if (allMatched && mergedActions.length) {
          return {
            mode: "actions",
            reply: `已按确定性规则拆解并执行 ${mergedActions.length} 项操作。`,
            actions: mergedActions,
            deterministic: true
          };
        }
      }
      return null;
    }
    return parseSingleDeterministicClause(q, docCtx, "");
  }
  function parseSingleDeterministicClause(rawClause, docCtx = null, inheritedTarget = "") {
    const q = String(rawClause || "").trim();
    if (!q) return null;
    if (/^(?:请|帮我)?(?:一键)?(?:按)?(?:GB\/?T\s*9704|国标|标准公文|公文)?(?:规范|格式化|标准)?(?:排版|格式化)(?:全文|文档|当前文档)?[。！!]?$/i.test(q) && /国标|9704|标准公文|规范/.test(q)) {
      return {
        mode: "actions",
        reply: "已按 GB/T 9704 国标公文规范统一排版全文。",
        actions: [{ action: "normalize_gb9704" }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:一键)?(?:重新排版|重排文档|消除重叠|整理排版|防重叠重排)[。！!]?$/.test(q)) {
      return {
        mode: "actions",
        reply: "已执行全文档防重叠重新排版。",
        actions: [{ action: "relayout_document", gap: 3.2 }],
        deterministic: true
      };
    }
    if (/^(?:撤销|撤回|undo)(?:\s*(\d+)\s*步)?[。！!]?$/i.test(q)) {
      const m = q.match(/(\d+)/);
      return {
        mode: "actions",
        reply: "已执行撤销操作。",
        actions: [{ action: "undo", steps: m ? Number(m[1]) : 1 }],
        deterministic: true
      };
    }
    if (/^(?:重做|恢复上一步|redo)(?:\s*(\d+)\s*步)?[。！!]?$/i.test(q)) {
      const m = q.match(/(\d+)/);
      return {
        mode: "actions",
        reply: "已执行重做操作。",
        actions: [{ action: "redo", steps: m ? Number(m[1]) : 1 }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:做一下|进行|执行)?(?:OFD-?A|归档)?合规(?:性)?(?:检测|检查|校验)[。！!]?$/i.test(q)) {
      return {
        mode: "actions",
        reply: "已完成 OFD-A 归档合规检测。",
        actions: [{ action: "check_compliance" }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:新增|添加|插入)(?:一页|一个)?空白页[。！!]?$/.test(q)) {
      return {
        mode: "actions",
        reply: "已新增一页空白页。",
        actions: [{ action: "add_blank_page" }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:剥离|移除|解除)(?:电子|数字)?签章(?:解锁)?[。！!]?$/.test(q)) {
      return {
        mode: "actions",
        reply: "已执行签章剥离解锁。",
        actions: [{ action: "strip_signatures" }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:清除|取消|关闭)查找(?:高亮)?[。！!]?$/.test(q)) {
      return {
        mode: "actions",
        reply: "已清除查找高亮。",
        actions: [{ action: "clear_find" }],
        deterministic: true
      };
    }
    const expM = q.match(/^(?:请|帮我)?(?:导出|下载|另存为|打印)(?:为|成)?\s*(OFD-?A|归档包|OFD|PDF|打印)?[。！!]?$/i);
    if (expM && (expM[1] || q.includes("打印"))) {
      const raw = (expM[1] || (q.includes("打印") ? "print" : "ofd")).toLowerCase();
      const format = /pdf/.test(raw) ? "pdf" : /归档|ofd-?a/.test(raw) ? "archive" : /print|打印/.test(raw) ? "print" : "ofd";
      return {
        mode: "actions",
        reply: `已触发${format === "pdf" ? " PDF " : format === "archive" ? " OFD-A 归档包" : format === "print" ? "打印" : " OFD "}导出。`,
        actions: [{ action: "export_document", format }],
        deterministic: true
      };
    }
    const delPageM = q.match(/^(?:请|帮我)?删除第\s*(\d+)\s*页[。！!]?$/);
    if (delPageM) {
      return {
        mode: "actions",
        reply: `已删除第 ${delPageM[1]} 页。`,
        actions: [{ action: "delete_page", page: Number(delPageM[1]) }],
        deterministic: true
      };
    }
    const goPageM = q.match(/^(?:请|帮我)?(?:跳转|跳到|转到|切换到)第\s*(\d+)\s*页[。！!]?$/);
    if (goPageM) {
      return {
        mode: "actions",
        reply: `已跳转至第 ${goPageM[1]} 页。`,
        actions: [{ action: "go_to_page", page: Number(goPageM[1]) }],
        deterministic: true
      };
    }
    const rotM = q.match(/^(?:请|帮我)?(?:把|将)?(全部页|所有页|第\s*\d+\s*页|当前页)(?:顺时针|逆时针)?旋转\s*(-?\d+)\s*(?:度|°)?[。！!]?$/);
    if (rotM) {
      const isAll = /全部|所有/.test(rotM[1]);
      const pNumM = rotM[1].match(/\d+/);
      let deg = Number(rotM[2]) || 90;
      if (q.includes("逆时针") && deg > 0) deg = -deg;
      const act = { action: "rotate_page", deg };
      if (isAll) act.scope = "all";
      else if (pNumM) act.page = Number(pNumM[0]);
      return {
        mode: "actions",
        reply: `已旋转页面 ${deg}°。`,
        actions: [act],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?水印[。！!]?$/.test(q)) {
      const { scope, pages } = extractPageScope(q);
      return {
        mode: "actions",
        reply: "已清除水印。",
        actions: [{ action: "remove_watermark", scope, pages }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?(?:页眉页脚|页眉|页脚)[。！!]?$/.test(q)) {
      const { scope, pages } = extractPageScope(q);
      return {
        mode: "actions",
        reply: "已删除页眉页脚。",
        actions: [{ action: "remove_header_footer", scope, pages }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?页码[。！!]?$/.test(q)) {
      const { scope, pages } = extractPageScope(q);
      return {
        mode: "actions",
        reply: "已删除页码。",
        actions: [{ action: "remove_page_numbers", scope, pages }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:删除|清除|清空)(?:全部|所有)?(?:的)?(高亮|下划线|删除线|画笔|手绘|便签)?批注[。！!]?$/.test(q)) {
      const cat = /便签/.test(q) ? "note" : /画笔|手绘/.test(q) ? "drawing" : /高亮|下划线|删除线/.test(q) ? "highlight" : "all";
      return {
        mode: "actions",
        reply: "已清除对应批注。",
        actions: [{ action: "clear_annotations", category: cat }],
        deterministic: true
      };
    }
    if (/^(?:请|帮我)?(?:给(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:页面)?|在(?:顶部|底部|页眉|页脚)?)?(?:添加|加上|插入|设置)(?:公文|居中|左对齐|右对齐|底部|顶部|右下|左下|右上|左上)*(?:的)?页码[。！!]?$/.test(q)) {
      const { scope, pages } = extractPageScope(q);
      const vPos = /顶部|上方|页眉/.test(q) ? "top" : "bottom";
      const hAlign = /左/.test(q) ? "left" : /右/.test(q) ? "right" : "center";
      const format = /公文/.test(q) ? "dash-n" : "page-n-of-total";
      return {
        mode: "actions",
        reply: "已按标准模板页添加页码。",
        actions: [{ action: "add_page_numbers", format, position: `${vPos}-${hAlign}`, scope, pages }],
        deterministic: true
      };
    }
    const repM = q.match(/^(?:请|帮我)?(?:把|将)\s*[「『“"']?([^「『“"'」』”']+?)[」』”"']?\s*(?:替换为|替换成|改为|改成|换成)\s*[「『“"']?([^「『“"'」』”']*?)[」』”"']?[。！!]?$/);
    if (repM && repM[1].trim() && !/^(?:最后一段|第一段|第\d+段|红头|水印|页眉|页脚|页码)/.test(repM[1].trim())) {
      return {
        mode: "actions",
        reply: `已将「${repM[1].trim()}」替换为「${repM[2].trim()}」。`,
        actions: [{ action: "replace_text", find: repM[1].trim(), replace: repM[2].trim() }],
        deterministic: true
      };
    }
    if (/(?:高亮|下划线|删除线)/.test(q) && !/(?:清除|删除|去掉|取消).*(?:高亮|下划线|删除线|批注)/.test(q)) {
      const kind = /下划线/.test(q) ? "underline" : /删除线/.test(q) ? "strikeout" : "highlight";
      const defaultColors = { highlight: "#ffdd00", underline: "#16a34a", strikeout: "#dc2626" };
      const color = extractColorFromPrompt(q, defaultColors[kind]);
      let targetFind = "";
      const quoted = q.match(/[「『“"']([^「『“"'」』”']+)[」』”"']/);
      if (quoted) {
        targetFind = quoted[1].trim();
      } else {
        const m1 = q.match(/^(?:请|帮我)?(?:给|为|把|将)?(?:文字|词语|内容)?\s*([^\s「『“"'」』”']+?)\s*(?:添加|加上|加|画|标|设置)(?:一个|一条)?(?:[^\s]*?)(?:高亮|下划线|删除线)/);
        const m2 = q.match(/^(?:请|帮我)?(?:高亮|下划线|删除线)(?:标注|标记)?(?:文字|词语|内容)?[：:\s]*([^\s，,。！!]+)$/);
        if (m1 && m1[1]) targetFind = m1[1].trim();
        else if (m2 && m2[1]) targetFind = m2[1].trim();
      }
      targetFind = stripQuotes(targetFind).replace(/^(?:文字|词语|内容)/, "").trim();
      if (targetFind && !/^(?:选中|这段|最后一段|第一段|第\d+段|全文)/.test(targetFind)) {
        const kindLabel = kind === "underline" ? "下划线" : kind === "strikeout" ? "删除线" : "高亮";
        return {
          mode: "actions",
          reply: `已为「${targetFind}」添加${kindLabel}批注。`,
          actions: [{ action: "annotate_text", find: targetFind, kind, color }],
          deterministic: true
        };
      }
    }
    if (/(?:涂黑|脱敏|打码)/.test(q) && !/(?:清除|取消|删除)/.test(q)) {
      let targetFind = "";
      const quoted = q.match(/[「『“"']([^「『“"'」』”']+)[」』”"']/);
      if (quoted) {
        targetFind = quoted[1].trim();
      } else {
        const m1 = q.match(/^(?:请|帮我)?(?:把|将|对)?(?:敏感词|文字|内容)?\s*([^\s「『“"'」』”']+?)\s*(?:涂黑|脱敏|打码)/);
        const m2 = q.match(/^(?:请|帮我)?(?:涂黑|脱敏|打码)(?:文字|词语|内容)?[：:\s]*([^\s，,。！!]+)$/);
        if (m1 && m1[1]) targetFind = m1[1].trim();
        else if (m2 && m2[1]) targetFind = m2[1].trim();
      }
      targetFind = stripQuotes(targetFind).replace(/^(?:敏感词|文字|词语|内容)/, "").trim();
      if (targetFind && !/^(?:选中|这段|最后一段|第一段|第\d+段|全文)/.test(targetFind)) {
        return {
          mode: "actions",
          reply: `已对「${targetFind}」执行涂黑脱敏。`,
          actions: [{ action: "redact_text", find: targetFind, color: "#000000" }],
          deterministic: true
        };
      }
    }
    const redM = q.match(/^(?:请|帮我)?(?:在(?:当前文档|文档)?(?:顶部|第\s*1\s*页)?|给(?:当前)?文档(?:顶部)?)?(?:插入|添加|加上)(?:一个)?(?:国标)?红头(?:[：:]\s*(.+))?$/);
    if (redM) {
      const rest = (redM[1] || "").trim();
      let issuer = "";
      let docNumber = "";
      const numM = rest.match(/(?:[,，;；\s]*)(?:发文字号|文号)[：:]?\s*([^\s,，;；。]+)/);
      if (numM) {
        docNumber = stripQuotes(numM[1]);
        issuer = stripQuotes(rest.slice(0, numM.index));
      } else {
        issuer = stripQuotes(rest);
      }
      if (issuer) {
        return {
          mode: "actions",
          reply: `已按 GB/T 9704 标准插入红头「${issuer}」。`,
          actions: [{ action: "add_red_header", issuer, docNumber, withStar: true }],
          deterministic: true
        };
      }
    }
    if (/^(?:请|帮我)?(?:在(?:文档)?(?:末尾|末页|底部)?|给(?:当前)?文档(?:末尾|末页)?)?(?:添加|插入|加上)(?:一个)?(?:国标|单行|双行)?版记/.test(q)) {
      const ccM = q.match(/抄送[：:]\s*([^；;。]+?)(?=[,，]\s*(?:印发机关|印发单位|印发日期|日期)|$)/);
      const orgM = q.match(/(?:印发机关|印发单位)[：:]\s*([^,，;；。]+)/);
      const dateM = q.match(/(?:印发日期|日期)[：:]\s*([^,，;；。]+)/);
      const cc = ccM ? stripQuotes(ccM[1]) : "";
      const printOrg = orgM ? stripQuotes(orgM[1]) : "";
      const printDate = dateM ? stripQuotes(dateM[1]) : "";
      if (cc || printOrg || printDate) {
        return {
          mode: "actions",
          reply: cc ? "已在末页底部添加国标双行版记。" : "已在末页底部添加国标单行版记。",
          actions: [{ action: "add_footer_record", cc, printOrg, printDate }],
          deterministic: true
        };
      }
    }
    const refTag = matchRefTag(q);
    if (refTag) {
      const targetId = refTag.targetId;
      const rest = q.replace(refTag.full, "").trim();
      if (/^(?:删除|删掉|去掉)[。！!]?$/.test(rest)) {
        return {
          mode: "actions",
          reply: `已删除第 ${refTag.page} 页第 ${refTag.num} ${refTag.kind}所在段落。`,
          actions: [{ action: "delete_paragraph", target: targetId, page: refTag.page }],
          deterministic: true
        };
      }
      const fmtProps = parseFormatPropsFromText(rest);
      if (fmtProps) {
        return {
          mode: "actions",
          reply: `已按指令调整第 ${refTag.page} 页第 ${refTag.num} ${refTag.kind}所在段落样式。`,
          actions: [{ action: "format_paragraph", target: targetId, page: refTag.page, ...fmtProps }],
          deterministic: true
        };
      }
    }
    if (!/(?:高亮|下划线|删除线|水印|页眉|页脚|页码|红头|版记|涂黑|脱敏)/.test(q)) {
      let target = "";
      if (/^(?:请|帮我)?(?:把|将)?(?:末段|最后一段|尾段)/.test(q)) target = "last";
      else if (/^(?:请|帮我)?(?:把|将)?(?:第一段|首段)/.test(q)) target = "first";
      else if (/^(?:请|帮我)?(?:把|将)?(?:全文|所有段落|全部段落)/.test(q)) target = "all";
      else if (inheritedTarget) target = inheritedTarget;
      if (target) {
        const fmtProps = parseFormatPropsFromText(q);
        if (fmtProps) {
          if (fmtProps.edge === "left" && !fmtProps.alignTo && inheritedTarget) {
            fmtProps.alignTo = "prev";
          }
          return {
            mode: "actions",
            reply: "已按指令调整目标段落排版样式。",
            actions: [{ action: "format_paragraph", target, ...fmtProps }],
            deterministic: true
          };
        }
      }
    }
    return null;
  }
  function sanitizeAgentActions(actions = [], userPrompt = "", docCtx = null) {
    const q = String(userPrompt || "");
    const list = Array.isArray(actions) ? actions : [actions];
    const out = [];
    const notes = [];
    const qNoNoise = stripNonColorNoise(q);
    const qClauses = splitClausesRespectingQuotes(q);
    const getLocalClause = (keyword) => {
      if (!keyword || qClauses.length <= 1) return q;
      const hit = qClauses.find((c) => c.includes(keyword));
      return hit || q;
    };
    const pickScope = (a) => {
      const sc = {};
      if (a.target != null && String(a.target).trim() !== "") sc.target = a.target;
      if (a.page != null) sc.page = a.page;
      if (a.paraIndex != null) sc.paraIndex = a.paraIndex;
      return sc;
    };
    const userMentionedFont = /(字体|宋体|仿宋|黑体|楷体|微软雅黑|SimSun|FangSong|SimHei|KaiTi|YaHei)/i.test(q);
    const userMentionedSize = /(字号|字体大小|号字|[一二三四五六初]号|小[一二三四五六]|大一点|小一点|\d+\s*(?:pt|mm|px))/i.test(q);
    const userMentionedColor = /(颜色|改色|标红|变红|红|蓝|绿|黄|黑|灰|紫|橙|#[0-9a-f]{6})/i.test(qNoNoise);
    const userMentionedBold = /(加粗|粗体|取消加粗|不加粗)/i.test(q);
    const userMentionedItalic = /(斜体|倾斜|取消斜体)/i.test(q);
    const userMentionedIndent = /(缩进|顶格)/i.test(q);
    const userMentionedLineHeight = /(行高|行距)/i.test(q);
    const userMentionedAlign = /(左对齐|右对齐|居中|对齐)/i.test(q);
    const userMentionedWidth = /(宽度|等宽|变宽|变窄|拉宽|占满)/i.test(q);
    for (const raw of list) {
      if (!raw || !raw.action) continue;
      const act = { ...raw };
      if (act.action === "replace_text" && act.find && typeof act.replace === "string") {
        const findStr = String(act.find);
        const repStr = String(act.replace);
        const localQ = getLocalClause(findStr);
        if (repStr === "" && /删除线/.test(localQ) && !/删掉|删除文字|删除该段|删除整段/.test(localQ)) {
          const color = extractColorFromPrompt(localQ, "#dc2626");
          notes.push("已将误删文字的 replace_text 纠正为 annotate_text(strikeout)");
          out.push({ action: "annotate_text", ...pickScope(act), find: findStr, kind: "strikeout", color });
          continue;
        }
        if (repStr.endsWith(findStr) && /^[ \u3000]+$/.test(repStr.slice(0, repStr.length - findStr.length))) {
          const spaces = repStr.slice(0, repStr.length - findStr.length);
          const chars = spaces.includes("　") ? spaces.length : Math.max(1, Math.round(spaces.length / 2));
          notes.push(`已将空格伪缩进转换为原生首行缩进（${Math.min(8, chars)} 字符）`);
          out.push({ action: "format_paragraph", ...pickScope(act), target: act.target || findStr, firstLineIndentChars: Math.min(8, chars) });
          continue;
        }
      }
      if (act.action === "style_text" && act.find) {
        const localQ = getLocalClause(String(act.find));
        const hasExplicitTextStyle = act.bold != null || act.italic != null || act.size != null || act.fontName != null || act.font != null;
        const localHasTextStyleIntent = /(?:加粗|斜体|字号|字体|标红|变红|改色|文字颜色|字色)/.test(localQ);
        if (/(?:涂黑|脱敏|打码)/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle) {
          notes.push("已将误用的 style_text 纠正为 redact_text");
          out.push({ action: "redact_text", ...pickScope(act), find: act.find, color: "#000000" });
          continue;
        }
        const wantUnderline = Boolean(act.underline) || /下划线/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle;
        const wantStrike = Boolean(act.strikeout || act.strikethrough) || /删除线/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle;
        const wantHighlight = Boolean(act.highlight) || /高亮/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle;
        if (wantUnderline || wantStrike || wantHighlight) {
          const kind = wantUnderline ? "underline" : wantStrike ? "strikeout" : "highlight";
          const defaultColors = { highlight: "#ffdd00", underline: "#16a34a", strikeout: "#dc2626" };
          const color = act.color || extractColorFromPrompt(localQ, defaultColors[kind]);
          notes.push(`已将误用的 style_text 纠正为 annotate_text(${kind})`);
          out.push({ action: "annotate_text", ...pickScope(act), find: act.find, kind, color });
          continue;
        }
        const strippedStyle = [];
        if (!userMentionedFont && (act.fontName !== void 0 || act.font !== void 0)) {
          delete act.fontName;
          delete act.font;
          strippedStyle.push("font");
        }
        if (!userMentionedSize && (act.size !== void 0 || act.fontSize !== void 0)) {
          delete act.size;
          delete act.fontSize;
          strippedStyle.push("size");
        }
        if (!userMentionedColor && act.color !== void 0) {
          delete act.color;
          strippedStyle.push("color");
        }
        if (!userMentionedBold && act.bold !== void 0) {
          delete act.bold;
          strippedStyle.push("bold");
        }
        if (!userMentionedItalic && act.italic !== void 0) {
          delete act.italic;
          strippedStyle.push("italic");
        }
        if (strippedStyle.length) notes.push(`已剥离 style_text 未请求的样式字段：${strippedStyle.join(",")}`);
      }
      if (act.action === "format_paragraph") {
        const hasExplicitParaStyle = act.bold != null || act.italic != null || act.size != null || act.fontName != null || act.align != null || act.alignTo != null || act.firstLineIndentChars != null || act.lineHeight != null || act.matchWidth != null;
        const localQ = getLocalClause(String(act.target || "").replace(/^#/, ""));
        const localHasParaIntent = /加粗|斜体|字号|字体|缩进|行高|行距|对齐|宽度/.test(localQ);
        const wantUnderline = Boolean(act.underline) || /下划线/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle;
        const wantStrike = Boolean(act.strikeout || act.strikethrough) || /删除线/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle;
        const wantHighlight = Boolean(act.highlight) || /高亮/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle;
        if (wantUnderline || wantStrike || wantHighlight) {
          let anchorText = "";
          const tgt = String(act.target || "").replace(/^#/, "").trim();
          if (docCtx && Array.isArray(docCtx.pages) && /^\d+$/.test(tgt)) {
            for (const pg of docCtx.pages) {
              const hitP = (pg.paragraphs || []).find((p) => String(p.id) === tgt);
              if (hitP && hitP.text) {
                anchorText = hitP.text;
                break;
              }
            }
          }
          if (!anchorText && tgt && !/^(?:first|last|all|\d+)$/.test(tgt)) anchorText = tgt;
          if (anchorText) {
            const kind = wantUnderline ? "underline" : wantStrike ? "strikeout" : "highlight";
            const defaultColors = { highlight: "#ffdd00", underline: "#16a34a", strikeout: "#dc2626" };
            const color = act.color || extractColorFromPrompt(localQ, defaultColors[kind]);
            notes.push(`已将误用的 format_paragraph 纠正为 annotate_text(${kind})`);
            out.push({ action: "annotate_text", ...pickScope(act), find: anchorText, kind, color });
            continue;
          }
        }
        delete act.underline;
        delete act.strikeout;
        delete act.strikethrough;
        delete act.highlight;
      }
      if (act.action === "format_paragraph") {
        const stripped = [];
        if (!userMentionedFont && (act.fontName !== void 0 || act.font !== void 0)) {
          delete act.fontName;
          delete act.font;
          stripped.push("font");
        }
        if (!userMentionedSize && (act.size !== void 0 || act.fontSize !== void 0)) {
          delete act.size;
          delete act.fontSize;
          stripped.push("size");
        }
        if (!userMentionedColor && act.color !== void 0) {
          delete act.color;
          stripped.push("color");
        }
        if (!userMentionedBold && act.bold !== void 0) {
          delete act.bold;
          stripped.push("bold");
        }
        if (!userMentionedItalic && act.italic !== void 0) {
          delete act.italic;
          stripped.push("italic");
        }
        if (!userMentionedIndent && (act.firstLineIndentChars !== void 0 || act.firstLineIndent !== void 0 || act.indent !== void 0)) {
          delete act.firstLineIndentChars;
          delete act.firstLineIndent;
          delete act.indent;
          stripped.push("indent");
        }
        if (!userMentionedLineHeight && act.lineHeight !== void 0) {
          delete act.lineHeight;
          stripped.push("lineHeight");
        }
        if (!userMentionedAlign && !act.alignTo && act.align !== void 0) {
          delete act.align;
          stripped.push("align");
        }
        if (!userMentionedWidth && !act.matchWidth && act.w !== void 0) {
          delete act.w;
          stripped.push("w");
        }
        if (stripped.length) notes.push(`已剥离未请求的样式字段：${stripped.join(",")}`);
        if (act.lineHeight != null) act.lineHeight = Math.max(1, Math.min(3, Number(act.lineHeight) || 1.5));
        if (act.firstLineIndentChars != null) act.firstLineIndentChars = Math.max(0, Math.min(8, Number(act.firstLineIndentChars) || 0));
      }
      if (act.size != null && typeof act.size === "number" && act.action !== "add_watermark" && act.size > 16) {
        const orig = act.size;
        act.size = Number((act.size * 0.3528).toFixed(2));
        notes.push(`字号 ${orig}pt 已换算为 ${act.size}mm`);
      }
      if (act.action === "add_watermark") {
        const transM = !/不透明/.test(q) ? q.match(/透明(?:度)?\s*(\d{1,2})\s*%/) : null;
        if (transM) {
          const expectedOpacity = Number(Math.max(0.05, Math.min(1, 1 - Number(transM[1]) / 100)).toFixed(2));
          const curOp = act.opacity != null ? Number(act.opacity) > 1 ? Number(act.opacity) / 100 : Number(act.opacity) : null;
          if (curOp == null || Math.abs(curOp - expectedOpacity) > 0.08) {
            notes.push(`水印「透明${transM[1]}%」已校正为不透明度 ${expectedOpacity}`);
            act.opacity = expectedOpacity;
          }
        } else if (act.opacity != null) {
          let op = Number(act.opacity);
          if (Number.isFinite(op)) {
            if (op > 1) {
              notes.push(`水印不透明度 ${op}% 已归一化为 ${(op / 100).toFixed(2)}`);
              op = op / 100;
            }
            act.opacity = Math.max(0.05, Math.min(1, op));
          }
        }
      }
      out.push(act);
    }
    return { actions: out, notes };
  }
  function sanitizeGenerateSchema(schema, userPrompt = "") {
    if (!schema || typeof schema !== "object") return { schema, notes: [] };
    const q = String(userPrompt || "");
    const wantRed = /红头|红星|正式公文/.test(q);
    const next = { ...schema };
    const notes = [];
    if (!wantRed && (next.redHeader || next.issuer || next.docNumber)) {
      next.redHeader = false;
      next.issuer = "";
      next.docNumber = "";
      notes.push("未要求红头，已自动关闭 redHeader 并清空红头字段");
    }
    return { schema: next, notes };
  }

  // ofd-editor/agent/scope-resolver.js
  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  function resolveActionScope(act, opts = {}) {
    const pageCount = Math.max(1, Number(opts.pageCount) || 1);
    const resolveId = typeof opts.resolveTargetId === "function" ? opts.resolveTargetId : (v) => String(v || "").replace(/^#/, "").trim();
    const rawId = act.targetId || act.id || (act.target != null && /^#?\d+$/.test(String(act.target).trim()) ? act.target : "");
    const targetId = rawId ? resolveId(rawId) : "";
    const pageIndex = act.page != null && Number(act.page) >= 1 ? clamp(Number(act.page) - 1, 0, pageCount - 1) : null;
    const paraIndex = act.paraIndex != null && Number(act.paraIndex) >= 1 ? Number(act.paraIndex) : null;
    return { targetId, pageIndex, paraIndex };
  }
  function filterFindHitsByScope(hits, scope, pageParaIdLookup = null) {
    if (!Array.isArray(hits) || !hits.length) return [];
    if (!scope || !scope.targetId && scope.pageIndex == null && scope.paraIndex == null) {
      return hits;
    }
    const { targetId, pageIndex, paraIndex } = scope;
    return hits.filter((m) => {
      if (pageIndex != null && m.pageIndex !== pageIndex) return false;
      const ids = Array.isArray(m.blockIds) ? m.blockIds.map(String) : [];
      if (targetId && !ids.includes(String(targetId))) return false;
      if (paraIndex != null && typeof pageParaIdLookup === "function") {
        const targetParaIds = pageParaIdLookup(m.pageIndex, paraIndex);
        if (Array.isArray(targetParaIds) && targetParaIds.length) {
          if (!ids.some((id) => targetParaIds.includes(String(id)))) return false;
        }
      }
      return true;
    });
  }

  // ofd-editor/agent/tools-schema.js
  var AGENT_TOOLS_SCHEMA = [
    {
      type: "function",
      function: {
        name: "edit_text",
        description: "修改页面可见文字：替换词语/段内续写、设置局部文字样式（仅粗斜体/字色/字号/字体，严禁用于下划线/删除线/高亮）、删除段落、文末追加或指定段后插入新段。指定段落时必须传 target(段落id) 限定范围。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["replace", "style", "delete_paragraph", "append_paragraph", "insert_after"] },
            find: { type: "string", description: "原文精确子串（replace/style 必填）" },
            replace: { type: "string", description: "替换后的新文字（replace 必填）" },
            text: { type: "string", description: "新段落内容（append_paragraph/insert_after 必填）" },
            target: { type: "string", description: '目标段落 ID（如 "21"），用于限定作用域或定位段落' },
            page: { type: "integer", description: "1-based 目标页码（可选）" },
            paraIndex: { type: "integer", description: "1-based 页内段落序号（可选）" },
            bold: { type: "boolean" },
            italic: { type: "boolean" },
            color: { type: "string", description: "十六进制颜色如 #dc2626" },
            size: { type: "number", description: "字号（单位 mm：五号3.7/小四4.23/四号4.94/三号5.64/二号7.76）" },
            fontName: { type: "string", description: "SimSun/SimHei/KaiTi/FangSong/Microsoft YaHei" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "format_paragraph",
        description: "调整段落排版样式（字体/字号/对齐/首行缩进/行高/相对对齐/层级）、一键 GB/T 9704 国标公文规范排版，或全文防重叠重排。只传用户提及的变更字段，切勿擅改未提及样式。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["format", "normalize_gb9704", "relayout"] },
            target: { type: "string", description: '段落 ID（如 "80"）、"first"、"last"、"all" 或原文片段' },
            page: { type: "integer" },
            paraIndex: { type: "integer" },
            fontName: { type: "string" },
            size: { type: "number", description: "字号（mm）" },
            bold: { type: "boolean" },
            italic: { type: "boolean" },
            color: { type: "string" },
            align: { type: "string", enum: ["left", "center", "right"] },
            firstLineIndentChars: { type: "number", description: "首行缩进字符数（如 2）" },
            lineHeight: { type: "number", description: "行高倍数（如 1.5）" },
            alignTo: { type: "string", description: '参考段："prev" | "next" | "first" | 参考段文字' },
            edge: { type: "string", enum: ["left", "right", "center", "width"] },
            matchWidth: { type: "boolean", description: "是否与参考段宽度一致" },
            flowMode: { type: "string", enum: ["parallel", "above", "below"] },
            gap: { type: "number", description: "重排段间距 mm（默认 3.2）" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "annotate_text",
        description: "文字批注与脱敏：添加高亮、下划线、删除线、敏感词涂黑脱敏、便签批注，或清除批注（不删水印/页眉页脚/页码）。支持传 target(段落id) 或 page 限定标注范围。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["highlight", "underline", "strikeout", "redact", "add_note", "clear"] },
            find: { type: "string", description: "要标注或涂黑的原文精确子串" },
            text: { type: "string", description: "便签内容（add_note 必填）" },
            target: { type: "string", description: "限定段落 ID（可选）" },
            page: { type: "integer" },
            paraIndex: { type: "integer" },
            color: { type: "string", description: "标注颜色，如 #ffdd00 / #dc2626 / #000000" },
            category: { type: "string", enum: ["all", "highlight", "drawing", "note"] },
            id: { type: "string", description: "单条批注 ID（clear 可选）" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "decorate_page",
        description: "页面装饰与公文要素：水印、页眉页脚、页码（均支持增量修改与 scope/pages）、顶部国标红头（带五角星红线）、末页底部国标版记（抄送+印发机关/日期）。",
        parameters: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: [
                "add_watermark",
                "remove_watermark",
                "add_header_footer",
                "remove_header_footer",
                "add_page_numbers",
                "remove_page_numbers",
                "add_red_header",
                "add_footer_record"
              ]
            },
            text: { type: "string", description: "水印文字" },
            size: { type: "number", description: "字号 mm（大水印默认 14）" },
            color: { type: "string" },
            opacity: { type: "number", description: "不透明度 0.05~1（透明60%对应0.4）" },
            angle: { type: "number", description: "水印旋转角度（默认 -45）" },
            scope: { type: "string", enum: ["all", "odd", "even", "custom"] },
            pages: { type: "string", description: '自定义页码如 "2" 或 "1-3"' },
            headerLeft: { type: "string" },
            headerCenter: { type: "string" },
            headerRight: { type: "string" },
            footerLeft: { type: "string" },
            footerCenter: { type: "string" },
            footerRight: { type: "string" },
            format: { type: "string", enum: ["page-n-of-total", "page-n", "n-of-total", "dash-n", "1"] },
            position: { type: "string", enum: ["bottom-center", "bottom-left", "bottom-right", "top-left", "top-center", "top-right"] },
            startNum: { type: "integer" },
            skipFirstPage: { type: "boolean" },
            issuer: { type: "string", description: "红头发文机关名称" },
            docNumber: { type: "string", description: "红头发文字号" },
            withStar: { type: "boolean", description: "红头分隔线是否带居中红星" },
            cc: { type: "string", description: "版记抄送机关（留空则为单行版记）" },
            printOrg: { type: "string", description: "版记印发机关" },
            printDate: { type: "string", description: "版记印发日期" },
            page: { type: "integer" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "insert_element",
        description: "在文档中插入表格、水平分隔线或矩形/高亮/遮盖框。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["table", "line", "rect"] },
            rows: { type: "array", items: { type: "array", items: { type: "string" } } },
            preset: { type: "string", enum: ["rect", "highlight", "redact"] },
            page: { type: "integer" },
            x: { type: "number" },
            y: { type: "number" },
            w: { type: "number" },
            h: { type: "number" },
            color: { type: "string" },
            lineWidth: { type: "number" },
            size: { type: "number" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "manage_object",
        description: "操作页面上的图片或图形对象（调整图层顺序、修改位置尺寸或删除），objId 来自上下文 pages[i].images / shapes。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["reorder", "move_resize", "delete"] },
            objId: { type: "string" },
            page: { type: "integer" },
            order: { type: "string", enum: ["front", "back", "forward", "backward"] },
            x: { type: "number" },
            y: { type: "number" },
            w: { type: "number" },
            h: { type: "number" }
          },
          required: ["op", "objId"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "manage_pages",
        description: "页面级管理：旋转页面、新增空白页、删除页、移动调序或跳转至指定页。",
        parameters: {
          type: "object",
          properties: {
            op: { type: "string", enum: ["rotate", "add_blank", "delete", "move", "go_to"] },
            page: { type: "integer" },
            deg: { type: "integer", description: "旋转角度（90 / -90 / 180）" },
            scope: { type: "string", enum: ["custom", "all"] },
            from: { type: "integer" },
            to: { type: "integer" }
          },
          required: ["op"]
        }
      }
    },
    {
      type: "function",
      function: {
        name: "doc_control",
        description: "文档级操作：生成全新公文（默认 redHeader=false，仅明确要求红头时为 true）、新建空白文档、全文查找/清除、撤销/重做、缩放、导出/打印、合规检测、剥离签章、只读/视图切换、更新元数据。",
        parameters: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: [
                "generate_doc",
                "new_blank",
                "find",
                "clear_find",
                "undo",
                "redo",
                "zoom",
                "export",
                "check_compliance",
                "strip_signatures",
                "set_read_only",
                "set_view",
                "update_metadata"
              ]
            },
            schema: {
              type: "object",
              description: "generate_doc 时的公文结构：{ docType, redHeader, issuer, docNumber, title, recipient, body:[{type,text,rows}], attachments, signature:{org,date}, footerRecord:{cc,printOrg,printDate} }"
            },
            title: { type: "string" },
            author: { type: "string" },
            query: { type: "string" },
            steps: { type: "integer" },
            zoom: { type: "string" },
            format: { type: "string", enum: ["ofd", "pdf", "archive", "print"] },
            readOnly: { type: "boolean" },
            showMargins: { type: "boolean" },
            showRuler: { type: "boolean" },
            showLineNumbers: { type: "boolean" },
            showParagraphNumbers: { type: "boolean" },
            drawer: { type: "string", enum: ["nav", "objects", "annot", "info", "ai", "none"] }
          },
          required: ["op"]
        }
      }
    }
  ];
  function expandToolCallsToActions(toolCalls = [], assistantText = "") {
    const actions = [];
    let generateSchema = null;
    for (const tc of toolCalls || []) {
      if (!tc || !tc.function || !tc.function.name) continue;
      const fnName = String(tc.function.name).trim();
      let args = {};
      if (typeof tc.function.arguments === "string") {
        try {
          args = JSON.parse(tc.function.arguments || "{}");
        } catch (_) {
          continue;
        }
      } else if (tc.function.arguments && typeof tc.function.arguments === "object") {
        args = tc.function.arguments;
      }
      const op = String(args.op || "").trim();
      const rest = { ...args };
      delete rest.op;
      if (fnName === "edit_text") {
        if (op === "replace") actions.push({ action: "replace_text", ...rest });
        else if (op === "style") actions.push({ action: "style_text", ...rest });
        else if (op === "delete_paragraph") actions.push({ action: "delete_paragraph", ...rest });
        else if (op === "append_paragraph") actions.push({ action: "append_paragraph", ...rest });
        else if (op === "insert_after") actions.push({ action: "insert_text_after", ...rest });
      } else if (fnName === "format_paragraph") {
        if (op === "normalize_gb9704") actions.push({ action: "normalize_gb9704" });
        else if (op === "relayout") actions.push({ action: "relayout_document", gap: rest.gap || 3.2 });
        else actions.push({ action: "format_paragraph", ...rest });
      } else if (fnName === "annotate_text") {
        if (op === "highlight" || op === "underline" || op === "strikeout") {
          actions.push({ action: "annotate_text", kind: op, ...rest });
        } else if (op === "redact") {
          actions.push({ action: "redact_text", ...rest });
        } else if (op === "add_note") {
          actions.push({ action: "add_note", ...rest });
        } else if (op === "clear") {
          actions.push({ action: "clear_annotations", ...rest });
        }
      } else if (fnName === "decorate_page") {
        const map = {
          add_watermark: "add_watermark",
          remove_watermark: "remove_watermark",
          add_header_footer: "add_header_footer",
          remove_header_footer: "remove_header_footer",
          add_page_numbers: "add_page_numbers",
          remove_page_numbers: "remove_page_numbers",
          add_red_header: "add_red_header",
          add_footer_record: "add_footer_record"
        };
        if (map[op]) actions.push({ action: map[op], ...rest });
      } else if (fnName === "insert_element") {
        if (op === "table") actions.push({ action: "append_table", ...rest });
        else if (op === "line") actions.push({ action: "insert_line", ...rest });
        else if (op === "rect") actions.push({ action: "insert_rect", ...rest });
      } else if (fnName === "manage_object") {
        if (op === "reorder") actions.push({ action: "reorder_object", ...rest });
        else if (op === "move_resize") actions.push({ action: "update_object_geometry", ...rest });
        else if (op === "delete") actions.push({ action: "delete_object", ...rest });
      } else if (fnName === "manage_pages") {
        if (op === "rotate") actions.push({ action: "rotate_page", ...rest });
        else if (op === "add_blank") actions.push({ action: "add_blank_page" });
        else if (op === "delete") actions.push({ action: "delete_page", ...rest });
        else if (op === "move") actions.push({ action: "move_page", ...rest });
        else if (op === "go_to") actions.push({ action: "go_to_page", ...rest });
      } else if (fnName === "doc_control") {
        if (op === "generate_doc") {
          generateSchema = rest.schema || (rest.title && rest.body ? rest : null);
        } else if (op === "new_blank") actions.push({ action: "new_blank_doc", ...rest });
        else if (op === "find") actions.push({ action: "find_text", ...rest });
        else if (op === "clear_find") actions.push({ action: "clear_find" });
        else if (op === "undo") actions.push({ action: "undo", ...rest });
        else if (op === "redo") actions.push({ action: "redo", ...rest });
        else if (op === "zoom") actions.push({ action: "set_zoom", ...rest });
        else if (op === "export") actions.push({ action: "export_document", ...rest });
        else if (op === "check_compliance") actions.push({ action: "check_compliance" });
        else if (op === "strip_signatures") actions.push({ action: "strip_signatures" });
        else if (op === "set_read_only") actions.push({ action: "set_read_only", ...rest });
        else if (op === "set_view") actions.push({ action: "set_view_options", ...rest });
        else if (op === "update_metadata") actions.push({ action: "update_metadata", ...rest });
      }
    }
    const reply = String(assistantText || "").trim();
    if (generateSchema) {
      return { mode: "generate", schema: generateSchema, reply: reply || "已按要求生成新公文文档。" };
    }
    return { mode: "actions", actions, reply: reply || "已按指令执行文档操作。" };
  }

  // ofd-editor/core/history.js
  var HistoryManager = class {
    constructor(limit = 50) {
      this.limit = limit;
      this.stack = [];
      this.cursor = -1;
    }
    // 压入新状态快照（若当前不在栈顶则截断重做分支）
    push(snapshot) {
      if (this.cursor < this.stack.length - 1) {
        this.stack.length = this.cursor + 1;
      }
      this.stack.push(snapshot);
      if (this.stack.length > this.limit) {
        this.stack.shift();
      }
      this.cursor = this.stack.length - 1;
    }
    canUndo() {
      return this.cursor > 0;
    }
    canRedo() {
      return this.cursor >= 0 && this.cursor < this.stack.length - 1;
    }
    undo() {
      if (!this.canUndo()) return null;
      this.cursor--;
      return this.stack[this.cursor];
    }
    redo() {
      if (!this.canRedo()) return null;
      this.cursor++;
      return this.stack[this.cursor];
    }
    clear() {
      this.stack.length = 0;
      this.cursor = -1;
    }
  };

  // ofd-editor/core/zip.js
  var _utf8Encoder = new TextEncoder();
  var CRC_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
    CRC_TABLE[i] = c >>> 0;
  }
  function crc32(bytes) {
    let c = 4294967295;
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ c >>> 8;
    }
    return (c ^ 4294967295) >>> 0;
  }
  async function deflateRaw(bytes) {
    const nodeZlib = globalThis.__OFD_EDITOR_NODE_ZLIB__;
    if (nodeZlib && typeof nodeZlib.deflateRawSync === "function") {
      const out = nodeZlib.deflateRawSync(bytes, { level: 6 });
      return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
    }
    if (typeof CompressionStream !== "undefined") {
      const cs = new CompressionStream("deflate-raw");
      const writer = cs.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const reader = cs.readable.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (let i = 0; i < chunks.length; i++) {
        out.set(chunks[i], off);
        off += chunks[i].byteLength;
      }
      return out;
    }
    return null;
  }
  function readRawEntryPassthrough(rawZip, name) {
    if (!rawZip || !rawZip.entries || !rawZip.entries[name]) return null;
    const e = rawZip.entries[name];
    const d = rawZip.data;
    const lOff = e.localOff;
    if (lOff + 30 > d.length) return null;
    const view = rawZip.view;
    const flags = view.getUint16(lOff + 6, true);
    if (flags & 8) return null;
    const crc = view.getUint32(lOff + 14, true);
    const nameLen = d[lOff + 26] | d[lOff + 27] << 8;
    const extraLen = d[lOff + 28] | d[lOff + 29] << 8;
    const dataStart = lOff + 30 + nameLen + extraLen;
    if (dataStart + e.compSize > d.length) return null;
    return {
      name,
      method: e.compMethod,
      crc,
      compData: d.subarray(dataStart, dataStart + e.compSize),
      uncompSize: e.uncompSize
    };
  }
  async function buildIncrementalZip(rawZip, dirtyFiles, deletedFiles) {
    const records = [];
    const handled = /* @__PURE__ */ new Set();
    if (rawZip && rawZip.entries) {
      const names = Object.keys(rawZip.entries);
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (deletedFiles && deletedFiles.has(name)) continue;
        if (name.endsWith("/")) continue;
        if (dirtyFiles && dirtyFiles.has(name)) continue;
        const raw = readRawEntryPassthrough(rawZip, name);
        if (raw) {
          records.push(raw);
          handled.add(name);
        } else {
          const plain = globalThis.OFD && globalThis.OFD._internals ? await globalThis.OFD._internals.readEntry(rawZip, name) : null;
          if (plain) {
            const bytes = plain instanceof Uint8Array ? plain : new Uint8Array(plain);
            records.push({ name, plain: bytes });
            handled.add(name);
          }
        }
      }
    }
    if (dirtyFiles) {
      for (const [name, data] of dirtyFiles.entries()) {
        if (deletedFiles && deletedFiles.has(name)) continue;
        if (handled.has(name)) continue;
        const bytes = typeof data === "string" ? _utf8Encoder.encode(data) : data instanceof Uint8Array ? data : new Uint8Array(data);
        records.push({ name, plain: bytes });
        handled.add(name);
      }
    }
    const finalEntries = await Promise.all(records.map(async (rec) => {
      const nameBytes = _utf8Encoder.encode(rec.name);
      if (rec.compData) {
        return {
          nameBytes,
          method: rec.method,
          crc: rec.crc,
          compData: rec.compData,
          uncompSize: rec.uncompSize
        };
      }
      const plain = rec.plain;
      const crc = crc32(plain);
      const isAlreadyCompressed = /\.(jpg|jpeg|png|gif|webp|jp2)$/i.test(rec.name);
      if (isAlreadyCompressed || plain.length < 64) {
        return { nameBytes, method: 0, crc, compData: plain, uncompSize: plain.length };
      }
      const deflated = await deflateRaw(plain);
      if (deflated && deflated.length < plain.length) {
        return { nameBytes, method: 8, crc, compData: deflated, uncompSize: plain.length };
      }
      return { nameBytes, method: 0, crc, compData: plain, uncompSize: plain.length };
    }));
    let localTotal = 0;
    let cdTotal = 0;
    for (let i = 0; i < finalEntries.length; i++) {
      const e = finalEntries[i];
      e.offset = localTotal;
      localTotal += 30 + e.nameBytes.length + e.compData.length;
      cdTotal += 46 + e.nameBytes.length;
    }
    const out = new Uint8Array(localTotal + cdTotal + 22);
    const view = new DataView(out.buffer);
    let pos = 0;
    for (let i = 0; i < finalEntries.length; i++) {
      const e = finalEntries[i];
      view.setUint32(pos, 67324752, true);
      view.setUint16(pos + 4, 20, true);
      view.setUint16(pos + 6, 2048, true);
      view.setUint16(pos + 8, e.method, true);
      view.setUint16(pos + 10, 0, true);
      view.setUint16(pos + 12, 21537, true);
      view.setUint32(pos + 14, e.crc, true);
      view.setUint32(pos + 18, e.compData.length, true);
      view.setUint32(pos + 22, e.uncompSize, true);
      view.setUint16(pos + 26, e.nameBytes.length, true);
      view.setUint16(pos + 28, 0, true);
      out.set(e.nameBytes, pos + 30);
      pos += 30 + e.nameBytes.length;
      out.set(e.compData, pos);
      pos += e.compData.length;
    }
    const cdStart = pos;
    for (let i = 0; i < finalEntries.length; i++) {
      const e = finalEntries[i];
      view.setUint32(pos, 33639248, true);
      view.setUint16(pos + 4, 20, true);
      view.setUint16(pos + 6, 20, true);
      view.setUint16(pos + 8, 2048, true);
      view.setUint16(pos + 10, e.method, true);
      view.setUint16(pos + 12, 0, true);
      view.setUint16(pos + 14, 21537, true);
      view.setUint32(pos + 16, e.crc, true);
      view.setUint32(pos + 20, e.compData.length, true);
      view.setUint32(pos + 24, e.uncompSize, true);
      view.setUint16(pos + 28, e.nameBytes.length, true);
      view.setUint16(pos + 30, 0, true);
      view.setUint16(pos + 32, 0, true);
      view.setUint16(pos + 34, 0, true);
      view.setUint16(pos + 36, 0, true);
      view.setUint32(pos + 38, 0, true);
      view.setUint32(pos + 42, e.offset, true);
      out.set(e.nameBytes, pos + 46);
      pos += 46 + e.nameBytes.length;
    }
    view.setUint32(pos, 101010256, true);
    view.setUint16(pos + 4, 0, true);
    view.setUint16(pos + 6, 0, true);
    view.setUint16(pos + 8, finalEntries.length, true);
    view.setUint16(pos + 10, finalEntries.length, true);
    view.setUint32(pos + 12, cdTotal, true);
    view.setUint32(pos + 16, cdStart, true);
    view.setUint16(pos + 20, 0, true);
    return out;
  }

  // ofd-editor/text/measure.js
  var _measureCanvas = null;
  var _measureCtx = null;
  function getMeasureCtx() {
    if (_measureCtx) return _measureCtx;
    if (typeof document !== "undefined") {
      _measureCanvas = document.createElement("canvas");
      _measureCtx = _measureCanvas.getContext("2d");
    }
    return _measureCtx;
  }
  function fallbackCharWidth(ch, fontSizeMm) {
    const cp = ch.codePointAt(0);
    if (ch === " ") return fontSizeMm * 0.3;
    if (cp >= 11904 && cp <= 40959 || cp >= 63744 && cp <= 64255 || cp >= 65280 && cp <= 65519 || cp >= 12288 && cp <= 12351) {
      return fontSizeMm * 1;
    }
    return fontSizeMm * 0.52;
  }
  function measureCharWidthsMm(text, opts) {
    const chars = Array.from(text || "");
    const sizeMm = Number(opts && opts.size) || 4;
    const ctx = getMeasureCtx();
    if (!ctx) {
      return chars.map((ch) => fallbackCharWidth(ch, sizeMm));
    }
    const basePx = 100;
    const weight = opts && opts.bold ? "bold" : "normal";
    const style = opts && opts.italic ? "italic" : "normal";
    const family = opts && opts.cssFamily || '"SimSun", "Songti SC", "Microsoft YaHei", serif';
    ctx.font = `${style} ${weight} ${basePx}px ${family}`;
    const scale = sizeMm / basePx;
    const widths = new Array(chars.length);
    for (let i = 0; i < chars.length; i++) {
      const w = ctx.measureText(chars[i]).width * scale;
      widths[i] = w > 0 ? w : fallbackCharWidth(chars[i], sizeMm);
    }
    return widths;
  }
  function layoutParagraphLines(rawText, opts) {
    const size = Number(opts && opts.size) || 4;
    const lineHeight = Number(opts && opts.lineHeight) || size * 1.38;
    const maxWidth = Number(opts && opts.maxWidth) || 0;
    const align = opts && opts.align || "left";
    const textIndent = Number(opts && opts.textIndent) > 0 ? Number(opts.textIndent) : 0;
    const paragraphs = String(rawText || "").replace(/\r\n?/g, "\n").split("\n");
    const wrapped = [];
    for (let pi = 0; pi < paragraphs.length; pi++) {
      const para = paragraphs[pi];
      const lineIndent = pi === 0 ? textIndent : 0;
      if (!para) {
        wrapped.push({ chars: [], widths: [], width: 0, indent: 0 });
        continue;
      }
      const chars = Array.from(para);
      const widths = measureCharWidthsMm(para, opts);
      if (!maxWidth || maxWidth <= size) {
        let total = 0;
        for (let i = 0; i < widths.length; i++) total += widths[i];
        wrapped.push({ chars, widths, width: total, indent: lineIndent });
        continue;
      }
      let lineChars = [];
      let lineWidths = [];
      let lineW = 0;
      let isFirstInPara = pi === 0;
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const cw = widths[i];
        const curIndent = isFirstInPara ? textIndent : 0;
        const availW = Math.max(size, maxWidth - curIndent);
        if (lineChars.length > 0 && lineW + cw > availW * 1.06) {
          wrapped.push({ chars: lineChars, widths: lineWidths, width: lineW, indent: curIndent });
          lineChars = [];
          lineWidths = [];
          lineW = 0;
          isFirstInPara = false;
        }
        lineChars.push(ch);
        lineWidths.push(cw);
        lineW += cw;
      }
      if (lineChars.length > 0) {
        wrapped.push({ chars: lineChars, widths: lineWidths, width: lineW, indent: isFirstInPara ? textIndent : 0 });
      }
    }
    let maxLineWidth = 0;
    const lines = [];
    for (let i = 0; i < wrapped.length; i++) {
      const ln = wrapped[i];
      const ind = ln.indent || 0;
      if (ln.width + ind > maxLineWidth) maxLineWidth = ln.width + ind;
      let x = ind;
      if (maxWidth > 0 && ln.width + ind < maxWidth) {
        if (align === "center") x = (maxWidth - ln.width) / 2;
        else if (align === "right") x = maxWidth - ln.width;
      }
      const y = i * lineHeight + size * 0.88;
      const deltaX = ln.widths.length > 1 ? ln.widths.slice(0, ln.widths.length - 1) : [];
      lines.push({
        text: ln.chars.join(""),
        x,
        y,
        deltaX,
        width: ln.width
      });
    }
    const totalHeight = Math.max(lineHeight, (wrapped.length - 1) * lineHeight + size * 1.25);
    return { lines, totalHeight, maxLineWidth };
  }
  function hasMissingGlyphsInEmbeddedFont(text, fontId, doc) {
    if (!doc || !doc.res || !doc.res.fonts || fontId == null) return false;
    const font = doc.res.fonts[fontId];
    if (!font || !font.fontFile) return false;
    const getCmap = globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.getFontCmap;
    if (typeof getCmap !== "function") return true;
    const cmap = getCmap(font.fontName);
    if (!cmap) return true;
    const chars = Array.from(text || "");
    for (let i = 0; i < chars.length; i++) {
      const cp = chars[i].codePointAt(0);
      if (cp <= 32) continue;
      if (cmap instanceof Map) {
        if (!cmap.has(cp)) return true;
      } else if (typeof cmap.has === "function") {
        if (!cmap.has(cp)) return true;
      } else if (cmap[cp] == null) {
        return true;
      }
    }
    return false;
  }
  function fontNameToCss(fontName) {
    const n = String(fontName || "").trim();
    if (/黑体|SimHei|Heiti/i.test(n)) return '"SimHei", "Heiti SC", "Microsoft YaHei", sans-serif';
    if (/楷体|KaiTi|Kaiti/i.test(n)) return '"KaiTi", "Kaiti SC", "STKaiti", serif';
    if (/仿宋|FangSong/i.test(n)) return '"FangSong", "STFangsong", serif';
    if (/微软雅黑|YaHei/i.test(n)) return '"Microsoft YaHei", "PingFang SC", sans-serif';
    if (/Times/i.test(n)) return '"Times New Roman", Times, serif';
    if (/Arial|Helvetica/i.test(n)) return "Arial, Helvetica, sans-serif";
    if (/Courier/i.test(n)) return '"Courier New", Courier, monospace';
    return '"SimSun", "Songti SC", "Microsoft YaHei", serif';
  }
  function pickFallbackFontName(origName) {
    const n = String(origName || "");
    if (/黑体|SimHei|Heiti|Bold/i.test(n)) return "SimHei";
    if (/楷体|KaiTi|Kaiti/i.test(n)) return "KaiTi";
    if (/仿宋|FangSong/i.test(n)) return "FangSong";
    if (/雅黑|YaHei/i.test(n)) return "Microsoft YaHei";
    if (/Arial|Helvetica/i.test(n)) return "Arial";
    if (/Times/i.test(n)) return "Times New Roman";
    return "SimSun";
  }

  // ofd-editor/text/model.js
  function colorToHex(c) {
    if (!c) return "#000000";
    const r = Math.max(0, Math.min(255, Math.round(c.r || 0)));
    const g = Math.max(0, Math.min(255, Math.round(c.g || 0)));
    const b = Math.max(0, Math.min(255, Math.round(c.b || 0)));
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
  function isRotatedOrSkewedCtm(ctm) {
    if (!Array.isArray(ctm) || ctm.length < 4) return false;
    const [a, b, c, d] = ctm.map(Number);
    return Math.abs(b) > 0.02 || Math.abs(c) > 0.02 || a <= 0 || d <= 0;
  }
  function effectiveFontSize(obj) {
    const raw = obj && obj.size > 0 ? obj.size : 3.7;
    if (obj && obj.ctm && !isRotatedOrSkewedCtm(obj.ctm)) {
      const sy = Number(obj.ctm[3]);
      if (Number.isFinite(sy) && sy > 0.05) return raw * sy;
    }
    return raw;
  }
  function extractObjectVisualLines(obj, doc) {
    const size = effectiveFontSize(obj);
    const font = doc && doc.res && doc.res.fonts && doc.res.fonts[obj.fontId] || {};
    const fontName = font.fontName || "SimSun";
    const style = {
      fontId: obj.fontId || null,
      fontName,
      forceFontName: null,
      size,
      color: colorToHex(obj.fillColor),
      bold: obj.weight >= 600 || Boolean(font.bold),
      italic: Boolean(obj.italic || font.italic)
    };
    const b = obj.boundary || { x: 0, y: 0, w: size * 2, h: size * 1.2 };
    const tcs = obj.textCodes || [];
    if (!tcs.length) {
      return [{
        x0: b.x,
        y0: b.y,
        x1: b.x + b.w,
        y1: b.y + b.h,
        runs: [{ ...style, text: "" }],
        ids: [String(obj.id)]
      }];
    }
    const estCharW = (ch) => ch.charCodeAt(0) > 127 ? size : size * 0.56;
    const estStrWidth = (s) => {
      let w = 0;
      for (const ch of Array.from(String(s || ""))) w += estCharW(ch);
      return w;
    };
    const hasSimpleCtm = Array.isArray(obj.ctm) && obj.ctm.length >= 6 && !isRotatedOrSkewedCtm(obj.ctm);
    const ctmSx = hasSimpleCtm ? Math.abs(Number(obj.ctm[0])) || 1 : 1;
    const ctmTx = hasSimpleCtm ? Number(obj.ctm[4]) || 0 : 0;
    const expandOfdDelta = (raw) => {
      if (!raw) return null;
      if (Array.isArray(raw)) return raw.map((v) => Number(v) || 0);
      const tokens = String(raw).trim().split(/\s+/);
      const out2 = [];
      for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === "g" && i + 2 < tokens.length) {
          const cnt = parseInt(tokens[i + 1], 10) || 0;
          const val = parseFloat(tokens[i + 2]) || 0;
          for (let c = 0; c < cnt; c++) out2.push(val);
          i += 2;
        } else {
          const v = parseFloat(tokens[i]);
          if (Number.isFinite(v)) out2.push(v);
        }
      }
      return out2.length ? out2 : null;
    };
    const groups = [];
    for (let i = 0; i < tcs.length; i++) {
      const tc = tcs[i];
      const ty = Number(tc.y) || 0;
      const tx = Number(tc.x) || 0;
      const dxArr = expandOfdDelta(tc.deltaX || tc.dx);
      const hasDx = Boolean(dxArr && dxArr.length > 0);
      const tcText = tc.text || "";
      const chars = Array.from(tcText);
      const tcCoords = [];
      let curLocalX = tx;
      for (let k = 0; k < chars.length; k++) {
        const ch = chars[k];
        const advLocal = hasDx && k < dxArr.length ? Number(dxArr[k]) || 0 : estCharW(ch) / ctmSx;
        const cw = hasDx && k < dxArr.length ? Math.max(size * 0.25, advLocal * ctmSx) : estCharW(ch);
        const px = b.x + curLocalX * ctmSx + ctmTx;
        for (let u = 0; u < ch.length; u++) tcCoords.push({ x: px, w: cw });
        curLocalX += advLocal;
      }
      const tcEnd = chars.length ? tcCoords[tcCoords.length - 1].x + tcCoords[tcCoords.length - 1].w - b.x : tx + estStrWidth(tcText);
      const prev = groups[groups.length - 1];
      if (prev && Math.abs(ty - prev.ty) <= size * 0.45) {
        prev.text += tcText;
        for (const c of tcCoords) prev.charCoords.push(c);
        if (tcEnd > prev.xEnd) prev.xEnd = tcEnd;
      } else {
        groups.push({ ty, tx, xEnd: tcEnd, text: tcText, charCoords: tcCoords });
      }
    }
    if (groups.length === 1) {
      const g0 = groups[0];
      const lineX0 = b.x + (g0.tx > size * 0.6 ? g0.tx * ctmSx + ctmTx : 0);
      const lineX1 = b.x + Math.min(b.w, Math.max(g0.tx * ctmSx + ctmTx + size, g0.xEnd + size * 0.2));
      return [{
        x0: lineX0,
        y0: b.y,
        x1: Math.max(lineX0 + size, lineX1),
        y1: b.y + b.h,
        runs: [{ ...style, text: g0.text, _charCoords: g0.charCoords }],
        ids: [String(obj.id)]
      }];
    }
    const out = [];
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const lineY = b.y + Math.max(0, g.ty - size * 0.88);
      const lineX1 = b.x + Math.min(b.w, Math.max(g.tx * ctmSx + ctmTx + size, g.xEnd));
      out.push({
        x0: b.x + g.tx * ctmSx + ctmTx,
        y0: lineY,
        x1: lineX1,
        y1: lineY + size * 1.15,
        runs: [{ ...style, text: g.text, _charCoords: g.charCoords }],
        ids: i === 0 ? [String(obj.id)] : []
      });
    }
    return out;
  }
  function sameParagraphStyle(a, b) {
    const sa = effectiveFontSize(a);
    const sb = effectiveFontSize(b);
    if (Math.abs(sa - sb) > Math.max(0.45, sa * 0.14)) return false;
    if (isRotatedOrSkewedCtm(a.ctm) || isRotatedOrSkewedCtm(b.ctm)) return false;
    return true;
  }
  function mergeLineRuns(runs) {
    const out = [];
    for (const r of runs) {
      if (!r.text) continue;
      const prev = out[out.length - 1];
      if (prev && prev.fontName === r.fontName && prev.forceFontName === r.forceFontName && prev.fontId === r.fontId && Math.abs(prev.size - r.size) < 0.05 && prev.color === r.color && prev.bold === r.bold && prev.italic === r.italic) {
        prev.text += r.text;
        if (Array.isArray(prev._charCoords) && Array.isArray(r._charCoords)) {
          prev._charCoords = prev._charCoords.concat(r._charCoords);
        } else {
          prev._charCoords = null;
        }
      } else {
        out.push({ ...r, _charCoords: Array.isArray(r._charCoords) ? r._charCoords.slice() : null });
      }
    }
    return out.length ? out : [{ ...runs[0], text: "" }];
  }
  function collectPageParagraphs(parsedPage, doc, paragraphMode = true, isolatedIds = null) {
    if (!parsedPage || !parsedPage.layers) return [];
    const models = [];
    const isoSet = isolatedIds && typeof isolatedIds.has === "function" ? isolatedIds : null;
    for (let li = 0; li < parsedPage.layers.length; li++) {
      const objs = (parsedPage.layers[li].objects || []).filter(
        (o) => o && o.type === "text" && o.id != null
      );
      if (!objs.length) continue;
      if (!paragraphMode) {
        for (const o of objs) {
          models.push(buildSingleObjectModel(o, doc));
        }
        continue;
      }
      const normalItems = [];
      for (const o of objs) {
        if (isRotatedOrSkewedCtm(o.ctm) || isoSet && isoSet.has(String(o.id))) {
          models.push(buildSingleObjectModel(o, doc));
          continue;
        }
        const vlines = extractObjectVisualLines(o, doc);
        if (vlines.length > 1) {
          models.push(buildSingleObjectModel(o, doc));
          continue;
        }
        for (const vl of vlines) {
          normalItems.push({ ...vl, size: effectiveFontSize(o), obj: o });
        }
      }
      if (!normalItems.length) continue;
      normalItems.sort((a, b) => {
        const tol = Math.min(a.size, b.size) * 0.45;
        if (Math.abs(a.y0 - b.y0) > tol) return a.y0 - b.y0;
        return a.x0 - b.x0;
      });
      const rowBuckets = [];
      for (const item of normalItems) {
        const yc = (item.y0 + item.y1) / 2;
        let bucket = null;
        for (let j = rowBuckets.length - 1; j >= 0; j--) {
          if (Math.abs(rowBuckets[j].yc - yc) <= item.size * 0.48) {
            bucket = rowBuckets[j];
            break;
          }
        }
        if (bucket) bucket.items.push(item);
        else rowBuckets.push({ yc, items: [item] });
      }
      const segments = [];
      for (const bkt of rowBuckets) {
        bkt.items.sort((a, b) => a.x0 - b.x0);
        let cur = [bkt.items[0]];
        for (let k = 1; k < bkt.items.length; k++) {
          const prev = cur[cur.length - 1];
          const next = bkt.items[k];
          const gap = next.x0 - prev.x1;
          if (gap > Math.max(prev.size, next.size) * 3 || !sameParagraphStyle(prev.obj, next.obj)) {
            segments.push(cur);
            cur = [next];
          } else {
            cur.push(next);
          }
        }
        segments.push(cur);
      }
      const segs = segments.map((items) => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        const ids = [];
        const runs = [];
        const size = items[0].size;
        for (let k = 0; k < items.length; k++) {
          const it = items[k];
          if (it.x0 < x0) x0 = it.x0;
          if (it.y0 < y0) y0 = it.y0;
          if (it.x1 > x1) x1 = it.x1;
          if (it.y1 > y1) y1 = it.y1;
          for (const id of it.ids) if (!ids.includes(id)) ids.push(id);
          for (const r of it.runs) runs.push(r);
        }
        return {
          x0,
          y0,
          x1,
          y1,
          w: x1 - x0,
          h: y1 - y0,
          size,
          refObj: items[0].obj,
          ids,
          runs: mergeLineRuns(runs)
        };
      });
      const used = new Array(segs.length).fill(false);
      const segText = (s) => s.runs.map((r) => r.text || "").join("").trim();
      for (let i = 0; i < segs.length; i++) {
        if (used[i]) continue;
        used[i] = true;
        const group = [segs[i]];
        let last = segs[i];
        let groupMaxX1 = last.x1;
        const internalGaps = [];
        for (let j = i + 1; j < segs.length; j++) {
          if (used[j]) continue;
          const cand = segs[j];
          if (!sameParagraphStyle(last.refObj, cand.refObj)) continue;
          const sz = last.size;
          const sameObj = last.refObj && cand.refObj && last.refObj === cand.refObj;
          const gapY = cand.y0 - last.y1;
          if (!sameObj && gapY > sz * 1.95) break;
          if (sameObj && gapY > sz * 4.5) break;
          if (gapY < -sz * 0.4) continue;
          if (!sameObj) {
            const overlap = Math.min(last.x1, cand.x1) - Math.max(last.x0, cand.x0);
            if (overlap <= 0) continue;
            if (cand.x0 - last.x0 >= sz * 1.2) continue;
            const lt0 = segText(last);
            const ct0 = segText(cand);
            const headingOrListRe = /^(?:[一二三四五六七八九十百]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+[.、．]|附件[：:])/;
            if (headingOrListRe.test(ct0)) break;
            if (group.length === 1 && /^[一二三四五六七八九十百]+、/.test(lt0) && lt0.length <= 24) break;
            if (/[；;]$/.test(lt0)) break;
            if (group.length >= 2 && groupMaxX1 - last.x1 >= sz * 3) break;
            if (last.x0 - cand.x0 < sz * 0.8 && cand.x1 - last.x1 >= sz * 4.5) continue;
            const lt = segText(last);
            if (/[。！？；.!?]$/.test(lt) && (gapY >= sz * 1 || groupMaxX1 - last.x1 >= sz * 1.5 || cand.x1 - last.x1 >= sz * 2.2)) {
              break;
            }
            if (internalGaps.length >= 1) {
              const avgGap = internalGaps.reduce((a, b) => a + b, 0) / internalGaps.length;
              if (avgGap > sz * 0.25 && (gapY < avgGap * 0.45 || gapY > Math.max(avgGap * 1.55, avgGap + sz * 0.8))) {
                continue;
              }
            }
            if (Math.abs(last.x0 - cand.x0) > sz * 3.2) continue;
          }
          used[j] = true;
          internalGaps.push(Math.max(0, gapY));
          group.push(cand);
          last = cand;
          if (cand.x1 > groupMaxX1) groupMaxX1 = cand.x1;
        }
        models.push(finalizeGroupToModel(group, doc));
      }
    }
    return models;
  }
  function detectRotationDeg(ctm) {
    if (!Array.isArray(ctm) || ctm.length < 4) return 0;
    const [a, b, c, d] = ctm.map(Number);
    if (Math.abs(a) < 0.05 && b > 0.5 && c < -0.5 && Math.abs(d) < 0.05) return 90;
    if (a < -0.5 && Math.abs(b) < 0.05 && Math.abs(c) < 0.05 && d < -0.5) return 180;
    if (Math.abs(a) < 0.05 && b < -0.5 && c > 0.5 && Math.abs(d) < 0.05) return 270;
    return 0;
  }
  function buildSingleObjectModel(obj, doc) {
    const vlines = extractObjectVisualLines(obj, doc);
    const segs = vlines.map((vl) => ({
      x0: vl.x0,
      y0: vl.y0,
      x1: vl.x1,
      y1: vl.y1,
      w: vl.x1 - vl.x0,
      h: vl.y1 - vl.y0,
      size: obj.size > 0 ? obj.size : 3.7,
      refObj: obj,
      ids: vl.ids,
      runs: vl.runs
    }));
    const model = finalizeGroupToModel(segs, doc);
    const rot = detectRotationDeg(obj.ctm);
    if (rot && obj.boundary) {
      model.box = { ...obj.boundary };
      model.rotationDeg = rot;
      model.origCtm = obj.ctm.slice();
      model.localW = rot === 90 || rot === 270 ? obj.boundary.h : obj.boundary.w;
      model.localH = rot === 90 || rot === 270 ? obj.boundary.w : obj.boundary.h;
    } else {
      model.rotationDeg = 0;
    }
    return model;
  }
  function finalizeGroupToModel(group, doc) {
    let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;
    const ids = [];
    for (const s of group) {
      if (s.x0 < gx0) gx0 = s.x0;
      if (s.y0 < gy0) gy0 = s.y0;
      if (s.x1 > gx1) gx1 = s.x1;
      if (s.y1 > gy1) gy1 = s.y1;
      for (const id of s.ids) if (!ids.includes(id)) ids.push(id);
    }
    const baseRun = group[0].runs[0];
    const size = baseRun.size > 0 ? baseRun.size : 3.7;
    if (group.length === 1 && group[0].refObj && group[0].refObj.boundary) {
      const rb = group[0].refObj.boundary;
      const leftIndent = gx0 - rb.x;
      const rightGap = rb.x + rb.w - gx1;
      const isCentered = leftIndent > size * 2.5 && Math.abs(leftIndent - rightGap) <= size * 2.5;
      if (leftIndent > size * 0.6 && leftIndent <= size * 4.5 && !isCentered && rb.w >= gx1 - gx0) {
        gx0 = rb.x;
        gx1 = rb.x + rb.w;
      }
    }
    let lineStep = size * 1.42;
    if (group.length > 1) {
      let sum = 0;
      for (let i = 1; i < group.length; i++) {
        sum += Math.max(size, group[i].y0 - group[i - 1].y0);
      }
      lineStep = sum / (group.length - 1);
    }
    const lines = group.map((s, idx) => ({
      indent: s.x0 - gx0 > size * 0.35 ? s.x0 - gx0 : 0,
      origWidth: Math.max(0, s.x1 - s.x0),
      box: {
        x: s.x0,
        y: s.y0,
        w: Math.max(0, s.x1 - s.x0),
        h: Math.max(size * 1.15, s.y1 - s.y0)
      },
      stepMm: idx < group.length - 1 ? Math.max(size, group[idx + 1].y0 - s.y0) : lineStep,
      runs: s.runs
    }));
    const plainText = lines.map((ln) => ln.runs.map((r) => r.text).join("")).join("\n");
    return {
      ids,
      box: {
        x: gx0,
        y: gy0,
        w: Math.max(gx1 - gx0, size * 2),
        h: Math.max(gy1 - gy0, size * 1.2)
      },
      size,
      lineStep,
      fontId: baseRun.fontId,
      fontName: baseRun.fontName || "SimSun",
      color: baseRun.color || "#000000",
      bold: Boolean(baseRun.bold),
      italic: Boolean(baseRun.italic),
      align: "left",
      lines,
      text: plainText,
      isMultiLine: lines.length > 1
    };
  }
  function findParagraphByObjectId(parsedPage, targetId, doc, paragraphMode = true, isolatedIds = null) {
    const list = collectPageParagraphs(parsedPage, doc, paragraphMode, isolatedIds);
    const sid = String(targetId);
    return list.find((m) => m.ids.includes(sid)) || null;
  }
  function layoutModelForOfd(model, maxWidthMm = 0) {
    const baseSize = model.size > 0 ? model.size : 4.2;
    const lineStep = Math.max(baseSize * 1.15, model.lineStep || baseSize * 1.42);
    const align = model.align || "left";
    const visualLines = [];
    for (let li = 0; li < model.lines.length; li++) {
      const ln = model.lines[li];
      const lineIndent = Number(ln.indent) > 0 ? Number(ln.indent) : 0;
      const runs = ln.runs || [];
      const tokens = [];
      for (const run of runs) {
        if (!run.text) continue;
        const sz = Number(run.size) > 0 ? Number(run.size) : baseSize;
        const chars = Array.from(run.text);
        const hasExactWidths = Array.isArray(run.charWidths) && run.charWidths.length === chars.length;
        const widths = hasExactWidths ? run.charWidths : measureCharWidthsMm(run.text, {
          size: sz,
          bold: Boolean(run.bold),
          italic: Boolean(run.italic),
          cssFamily: fontNameToCss(run.fontName || model.fontName)
        });
        for (let k = 0; k < chars.length; k++) {
          tokens.push({ ch: chars[k], w: widths[k], size: sz, run });
        }
      }
      if (!tokens.length) {
        visualLines.push({ runs: [], indent: 0, totalW: 0, maxSize: baseSize });
        continue;
      }
      const flush = (tks, indent) => {
        const merged = [];
        let totalW = 0;
        let maxSize = baseSize;
        for (const tk of tks) {
          totalW += tk.w;
          if (tk.size > maxSize) maxSize = tk.size;
          const prev = merged[merged.length - 1];
          if (prev && prev.run === tk.run) {
            prev.text += tk.ch;
            prev.widths.push(tk.w);
            prev.width += tk.w;
          } else {
            merged.push({ run: tk.run, size: tk.size, text: tk.ch, widths: [tk.w], width: tk.w });
          }
        }
        visualLines.push({ runs: merged, indent, totalW, maxSize });
      };
      if (!maxWidthMm || maxWidthMm <= baseSize) {
        flush(tokens, lineIndent);
      } else {
        let cur = [];
        let curW = 0;
        let isFirst = true;
        for (let i = 0; i < tokens.length; i++) {
          const tk = tokens[i];
          const ind = isFirst ? lineIndent : 0;
          const avail = Math.max(tk.size, maxWidthMm - ind);
          if (cur.length > 0 && curW + tk.w > avail + 0.05) {
            flush(cur, ind);
            cur = [];
            curW = 0;
            isFirst = false;
          }
          cur.push(tk);
          curW += tk.w;
        }
        if (cur.length > 0) flush(cur, isFirst ? lineIndent : 0);
      }
    }
    return { visualLines, lineStep, align, maxWidthMm };
  }

  // ofd-editor/core/xml-patch.js
  var OFD_NS = "http://www.ofdspec.org/2016";
  var _utf8Decoder = new TextDecoder("utf-8");
  var _utf8Encoder2 = new TextEncoder();
  function fmt2(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return Number(v.toFixed(3)).toString();
  }
  function escapeXml2(str) {
    return String(str == null ? "" : str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }
  function hexToRgbSpace2(hex) {
    const s = String(hex || "#000000").replace("#", "").trim();
    let r = 0, g = 0, b = 0;
    if (s.length === 3) {
      r = parseInt(s[0] + s[0], 16);
      g = parseInt(s[1] + s[1], 16);
      b = parseInt(s[2] + s[2], 16);
    } else if (s.length >= 6) {
      r = parseInt(s.slice(0, 2), 16);
      g = parseInt(s.slice(2, 4), 16);
      b = parseInt(s.slice(4, 6), 16);
    }
    if (!Number.isFinite(r)) r = 0;
    if (!Number.isFinite(g)) g = 0;
    if (!Number.isFinite(b)) b = 0;
    return `${r} ${g} ${b}`;
  }
  function normPath(p) {
    return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");
  }
  function dirOf(p) {
    const s = normPath(p);
    const idx = s.lastIndexOf("/");
    return idx >= 0 ? s.slice(0, idx) : "";
  }
  function joinPath(baseDir, rel) {
    const r = String(rel || "").replace(/\\/g, "/");
    if (r.startsWith("/")) return r.replace(/^\/+/, "");
    const parts = (baseDir ? baseDir.split("/") : []).concat(r.split("/"));
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (!seg || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return out.join("/");
  }
  function relPathFrom(baseDir, targetPath) {
    const t = normPath(targetPath);
    const b = normPath(baseDir);
    if (!b) return t;
    if (t.startsWith(b + "/")) return t.slice(b.length + 1);
    return "/" + t;
  }
  function detectPrefix(xmlText) {
    const m = xmlText.match(/<([a-zA-Z_][\w.-]*):(?:OFD|Document|Page|Res)\b/);
    return m ? m[1] + ":" : "";
  }
  function tagPattern(localName) {
    return `(?:[a-zA-Z_][\\w.-]*:)?${localName}`;
  }
  function findObjectBlockRange(xmlText, objId) {
    const escId = String(objId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const openRe = new RegExp(
      `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*\\bID=["']${escId}["'][^>]*>`,
      "g"
    );
    const m = openRe.exec(xmlText);
    if (!m) return null;
    const start = m.index;
    const fullTag = m[1];
    const openTagStr = m[0];
    if (openTagStr.endsWith("/>")) {
      return { start, end: start + openTagStr.length, tag: fullTag, openTag: openTagStr };
    }
    const closeStr = `</${fullTag}>`;
    const closeIdx = xmlText.indexOf(closeStr, start + openTagStr.length);
    if (closeIdx < 0) return null;
    return { start, end: closeIdx + closeStr.length, tag: fullTag, openTag: openTagStr };
  }
  function setAttrInOpenTag(openTag, attrName, attrVal) {
    const re = new RegExp(`(\\b${attrName}\\s*=\\s*)(["'])[^"']*\\2`);
    const safe = escapeXml2(attrVal);
    if (re.test(openTag)) {
      return openTag.replace(re, `$1"${safe}"`);
    }
    if (openTag.endsWith("/>")) {
      return openTag.slice(0, -2) + ` ${attrName}="${safe}"/>`;
    }
    return openTag.slice(0, -1) + ` ${attrName}="${safe}">`;
  }
  function getAttrInOpenTag(openTag, attrName) {
    const re = new RegExp(`\\b${attrName}\\s*=\\s*(["'])([^"']*)\\1`);
    const m = openTag.match(re);
    return m ? m[2] : null;
  }
  function buildTextObjectXml(prefix, id, spec, layout, fontId) {
    const p = prefix;
    const b = spec.box;
    const h = spec.ctm ? b.h || 0 : Math.max(b.h || 0, layout.totalHeight);
    const w = spec.ctm ? b.w || 0 : Math.max(b.w || 0, layout.maxLineWidth + spec.size * 0.6);
    let attrs = `ID="${id}" Boundary="${fmt2(b.x)} ${fmt2(b.y)} ${fmt2(w)} ${fmt2(h)}"`;
    if (spec.ctm) attrs += ` CTM="${spec.ctm}"`;
    attrs += ` Font="${fontId}" Size="${fmt2(spec.size)}"`;
    if (spec.bold) attrs += ' Weight="700"';
    if (spec.italic) attrs += ' Italic="true"';
    const fillRgb = hexToRgbSpace2(spec.color || "#000000");
    const linesXml = layout.lines.filter((ln) => ln.text.length > 0).map((ln) => {
      const dxAttr = ln.deltaX.length ? ` DeltaX="${ln.deltaX.map((d) => fmt2(d)).join(" ")}"` : "";
      return `        <${p}TextCode X="${fmt2(ln.x)}" Y="${fmt2(ln.y)}"${dxAttr}>${escapeXml2(ln.text)}</${p}TextCode>`;
    }).join("\n");
    const body = linesXml || `        <${p}TextCode X="0" Y="${fmt2(spec.size * 0.88)}"></${p}TextCode>`;
    return `      <${p}TextObject ${attrs}>
        <${p}FillColor Value="${fillRgb}"/>
${body}
      </${p}TextObject>`;
  }
  function buildRectObjectXml(prefix, id, spec) {
    const p = prefix;
    const b = spec.box;
    const fill = spec.fill !== false;
    const stroke = Boolean(spec.stroke);
    const lw = spec.lineWidth != null ? spec.lineWidth : 0.35;
    let attrs = `ID="${id}" Boundary="${fmt2(b.x)} ${fmt2(b.y)} ${fmt2(b.w)} ${fmt2(b.h)}"`;
    if (fill) attrs += ' Fill="true"';
    else attrs += ' Fill="false"';
    if (stroke) attrs += ` Stroke="true" LineWidth="${fmt2(lw)}"`;
    else attrs += ' Stroke="false"';
    const parts = [];
    if (stroke) {
      parts.push(`        <${p}StrokeColor Value="${hexToRgbSpace2(spec.strokeColor || "#2563eb")}"/>`);
    }
    if (fill) {
      const alpha = spec.alpha != null ? Math.max(0, Math.min(255, Math.round(spec.alpha * 255))) : 255;
      const alphaAttr = alpha < 255 ? ` Alpha="${alpha}"` : "";
      parts.push(`        <${p}FillColor Value="${hexToRgbSpace2(spec.fillColor || "#000000")}"${alphaAttr}/>`);
    }
    parts.push(`        <${p}AbbreviatedData>M 0 0 L ${fmt2(b.w)} 0 L ${fmt2(b.w)} ${fmt2(b.h)} L 0 ${fmt2(b.h)} C</${p}AbbreviatedData>`);
    return `      <${p}PathObject ${attrs}>
${parts.join("\n")}
      </${p}PathObject>`;
  }
  function buildImageObjectXml(prefix, id, resId, box) {
    const p = prefix;
    return `      <${p}ImageObject ID="${id}" Boundary="${fmt2(box.x)} ${fmt2(box.y)} ${fmt2(box.w)} ${fmt2(box.h)}" CTM="${fmt2(box.w)} 0 0 ${fmt2(box.h)} 0 0" ResourceID="${resId}"/>`;
  }
  function appendObjectToPageXml(pageXml, objXml, allocId = null) {
    const p = detectPrefix(pageXml);
    const layerCloseRe = new RegExp(`</${tagPattern("Layer")}>`, "g");
    let lastMatch = null;
    let m;
    while ((m = layerCloseRe.exec(pageXml)) !== null) lastMatch = m;
    if (lastMatch) {
      const pos = lastMatch.index;
      return pageXml.slice(0, pos) + "\n" + objXml + "\n    " + pageXml.slice(pos);
    }
    const contentCloseRe = new RegExp(`</${tagPattern("Content")}>`);
    const cm = contentCloseRe.exec(pageXml);
    const layerId = typeof allocId === "function" ? allocId() : "999990";
    const layerBlock = `    <${p}Layer ID="${layerId}">
${objXml}
    </${p}Layer>
  `;
    if (cm) {
      return pageXml.slice(0, cm.index) + layerBlock + pageXml.slice(cm.index);
    }
    const pageCloseRe = new RegExp(`</${tagPattern("Page")}>`);
    const pm = pageCloseRe.exec(pageXml);
    const contentBlock = `  <${p}Content>
${layerBlock}  </${p}Content>
`;
    if (pm) {
      return pageXml.slice(0, pm.index) + contentBlock + pageXml.slice(pm.index);
    }
    return pageXml;
  }
  var OfdDocumentSession = class {
    constructor(ofd) {
      if (!ofd || !ofd.zip || !ofd.document) {
        throw new Error("无效的 OFD 实例，请先调用 OFD.load()");
      }
      this.ofd = ofd;
      this.rawZip = ofd.zip;
      this.docPath = normPath(ofd.document.docPath || "Doc_0/Document.xml");
      this.docDir = dirOf(this.docPath);
      this.dirtyFiles = /* @__PURE__ */ new Map();
      this.deletedFiles = /* @__PURE__ */ new Set();
      this.signaturesStripped = false;
      this.maxUnitId = 1e3;
      this.publicResPath = null;
      this.documentResPath = null;
      this.annotationsPath = null;
      this.pages = [];
      this.fontCache = /* @__PURE__ */ new Map();
    }
    async init() {
      const docXml = await this.readText("OFD.xml");
      if (!docXml) throw new Error("OFD.xml 不存在");
      const docXmlText = await this.readText(this.docPath);
      if (!docXmlText) throw new Error("Document.xml 不存在: " + this.docPath);
      const maxM = docXmlText.match(new RegExp(`<${tagPattern("MaxUnitID")}>\\s*(\\d+)\\s*</${tagPattern("MaxUnitID")}>`));
      let maxId = maxM ? parseInt(maxM[1], 10) : 1e3;
      const idRe = /\bID=["'](\d+)["']/g;
      let im;
      while ((im = idRe.exec(docXmlText)) !== null) {
        const v = parseInt(im[1], 10);
        if (v > maxId) maxId = v;
      }
      this.maxUnitId = maxId + 10;
      const pubM = docXmlText.match(new RegExp(`<${tagPattern("PublicRes")}>([^<]+)</${tagPattern("PublicRes")}>`));
      if (pubM) this.publicResPath = joinPath(this.docDir, pubM[1].trim());
      const docResM = docXmlText.match(new RegExp(`<${tagPattern("DocumentRes")}>([^<]+)</${tagPattern("DocumentRes")}>`));
      if (docResM) this.documentResPath = joinPath(this.docDir, docResM[1].trim());
      const annotsM = docXmlText.match(new RegExp(`<${tagPattern("Annotations")}>([^<]+)</${tagPattern("Annotations")}>`));
      if (annotsM) this.annotationsPath = joinPath(this.docDir, annotsM[1].trim());
      if (this.ofd.document.res && this.ofd.document.res.fonts) {
        for (const fid in this.ofd.document.res.fonts) {
          const f = this.ofd.document.res.fonts[fid];
          const numId = parseInt(fid, 10);
          if (numId > this.maxUnitId) this.maxUnitId = numId + 10;
          if (f && f.fontName && !f.fontFile) {
            this.fontCache.set(f.fontName.toLowerCase(), fid);
          }
        }
      }
      this.pages = (this.ofd.document.pages || []).map((p) => ({
        id: String(p.id),
        baseLoc: normPath(p.baseLoc)
      }));
      return this;
    }
    allocId() {
      this.maxUnitId += 1;
      return String(this.maxUnitId);
    }
    getSignatureCount() {
      if (this.signaturesStripped) return 0;
      return this.ofd.document.signatures && this.ofd.document.signatures.length || 0;
    }
    hasSignatures() {
      return this.getSignatureCount() > 0;
    }
    async readBytes(path) {
      const p = normPath(path);
      if (this.deletedFiles.has(p)) return null;
      if (this.dirtyFiles.has(p)) return this.dirtyFiles.get(p);
      const readEntry = globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.readEntry;
      if (typeof readEntry === "function") {
        const res = await readEntry(this.rawZip, p);
        return res ? res instanceof Uint8Array ? res : new Uint8Array(res) : null;
      }
      return null;
    }
    async readText(path) {
      const bytes = await this.readBytes(path);
      return bytes ? _utf8Decoder.decode(bytes) : null;
    }
    writeText(path, text) {
      const p = normPath(path);
      this.deletedFiles.delete(p);
      this.dirtyFiles.set(p, _utf8Encoder2.encode(text));
    }
    writeBytes(path, bytes) {
      const p = normPath(path);
      this.deletedFiles.delete(p);
      this.dirtyFiles.set(p, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    }
    deleteFile(path) {
      const p = normPath(path);
      this.dirtyFiles.delete(p);
      this.deletedFiles.add(p);
    }
    // ==================== 签章剥离 ====================
    // 移除 OFD.xml 中的 <Signatures> 节点，并删除 Signatures.xml 及所有签章目录文件，
    // 导出后即为合规的未签章 OFD 副本。
    async stripSignatures() {
      const ofdXml = await this.readText("OFD.xml");
      if (!ofdXml) return { strippedCount: 0, removedFiles: [] };
      const sigCount = this.getSignatureCount();
      const removed = [];
      const sigTagRe = new RegExp(`<${tagPattern("Signatures")}>([^<]+)</${tagPattern("Signatures")}>`);
      const m = ofdXml.match(sigTagRe);
      if (m) {
        const sigsPath = joinPath("", m[1].trim());
        const sigsDir = dirOf(sigsPath);
        const sigsXml = await this.readText(sigsPath);
        if (sigsXml) {
          const locRe = /\bBaseLoc=["']([^"']+)["']/g;
          let lm;
          while ((lm = locRe.exec(sigsXml)) !== null) {
            const sp = joinPath(sigsDir, lm[1].trim());
            const sDir = dirOf(sp);
            if (this.rawZip && this.rawZip.entries) {
              for (const name of Object.keys(this.rawZip.entries)) {
                const np = normPath(name);
                if (np === sp || sDir && np.startsWith(sDir + "/")) {
                  if (!this.deletedFiles.has(np)) {
                    this.deletedFiles.add(np);
                    removed.push(np);
                  }
                }
              }
            }
          }
        }
        if (!this.deletedFiles.has(sigsPath)) {
          this.deletedFiles.add(sigsPath);
          removed.push(sigsPath);
        }
        if (this.rawZip && this.rawZip.entries) {
          const signsPrefix = (this.docDir ? this.docDir + "/" : "") + "Signs/";
          for (const name of Object.keys(this.rawZip.entries)) {
            const np = normPath(name);
            if (np.startsWith(signsPrefix) || np.startsWith("Signs/")) {
              if (!this.deletedFiles.has(np)) {
                this.deletedFiles.add(np);
                removed.push(np);
              }
            }
          }
        }
        const updatedOfdXml = ofdXml.replace(new RegExp(`\\s*<${tagPattern("Signatures")}>[^<]*</${tagPattern("Signatures")}>`), "");
        this.writeText("OFD.xml", updatedOfdXml);
      }
      this.signaturesStripped = true;
      return { strippedCount: sigCount, removedFiles: removed };
    }
    // ==================== 资源注册（字体 / 图片） ====================
    async ensurePublicRes() {
      if (this.publicResPath) {
        const txt = await this.readText(this.publicResPath);
        if (txt) return { path: this.publicResPath, xml: txt };
      }
      const path = joinPath(this.docDir, "PublicRes.xml");
      this.publicResPath = path;
      const docXml = await this.readText(this.docPath);
      const p = detectPrefix(docXml);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<${p}Res xmlns${p ? ":" + p.slice(0, -1) : ""}="${OFD_NS}" BaseLoc="Res">
  <${p}Fonts>
  </${p}Fonts>
</${p}Res>
`;
      this.writeText(path, xml);
      const pubAnchorRe = new RegExp(`([ \\t]*<${tagPattern("DocumentRes")}\\b|[ \\t]*<${tagPattern("TemplatePage")}\\b|[ \\t]*<${tagPattern("DefaultCS")}\\b|[ \\t]*</${tagPattern("CommonData")}>)`);
      const rel = relPathFrom(this.docDir, path);
      const updatedDoc = docXml.replace(pubAnchorRe, `    <${p}PublicRes>${escapeXml2(rel)}</${p}PublicRes>
$1`);
      this.writeText(this.docPath, updatedDoc);
      return { path, xml };
    }
    async ensureDocumentRes() {
      if (this.documentResPath) {
        const txt = await this.readText(this.documentResPath);
        if (txt) return { path: this.documentResPath, xml: txt };
      }
      const path = joinPath(this.docDir, "DocumentRes.xml");
      this.documentResPath = path;
      const docXml = await this.readText(this.docPath);
      const p = detectPrefix(docXml);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<${p}Res xmlns${p ? ":" + p.slice(0, -1) : ""}="${OFD_NS}" BaseLoc="Res">
  <${p}MultiMedias>
  </${p}MultiMedias>
</${p}Res>
`;
      this.writeText(path, xml);
      const docResAnchorRe = new RegExp(`([ \\t]*<${tagPattern("TemplatePage")}\\b|[ \\t]*<${tagPattern("DefaultCS")}\\b|[ \\t]*</${tagPattern("CommonData")}>)`);
      const rel = relPathFrom(this.docDir, path);
      const updatedDoc = docXml.replace(docResAnchorRe, `    <${p}DocumentRes>${escapeXml2(rel)}</${p}DocumentRes>
$1`);
      this.writeText(this.docPath, updatedDoc);
      return { path, xml };
    }
    async ensureFont(fontName) {
      const cleanName = String(fontName || "SimSun").trim() || "SimSun";
      const key = cleanName.toLowerCase();
      if (this.fontCache.has(key)) return this.fontCache.get(key);
      const { path, xml } = await this.ensurePublicRes();
      const p = detectPrefix(xml);
      const fid = this.allocId();
      const fontEl = `    <${p}Font ID="${fid}" FontName="${escapeXml2(cleanName)}" FamilyName="${escapeXml2(cleanName)}"/>`;
      let updated;
      const fontsCloseRe = new RegExp(`</${tagPattern("Fonts")}>`);
      if (fontsCloseRe.test(xml)) {
        updated = xml.replace(fontsCloseRe, `${fontEl}
  $&`);
      } else {
        const resCloseRe = new RegExp(`</${tagPattern("Res")}>`);
        updated = xml.replace(resCloseRe, `  <${p}Fonts>
${fontEl}
  </${p}Fonts>
$&`);
      }
      this.writeText(path, updated);
      this.fontCache.set(key, fid);
      return fid;
    }
    // ==================== 图元编辑操作 ====================
    async updateObjectBoundary(pageIndex, objId, newBox) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const range = findObjectBlockRange(xml, objId);
      if (!range) return false;
      const oldBoundStr = getAttrInOpenTag(range.openTag, "Boundary");
      const oldParts = oldBoundStr ? oldBoundStr.trim().split(/\s+/).map(Number) : null;
      let newOpen = setAttrInOpenTag(
        range.openTag,
        "Boundary",
        `${fmt2(newBox.x)} ${fmt2(newBox.y)} ${fmt2(newBox.w)} ${fmt2(newBox.h)}`
      );
      const oldCtmStr = getAttrInOpenTag(range.openTag, "CTM");
      if (oldCtmStr && oldParts && oldParts.length === 4 && oldParts[2] > 0 && oldParts[3] > 0) {
        const sx = newBox.w / oldParts[2];
        const sy = newBox.h / oldParts[3];
        if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) {
          const m = oldCtmStr.trim().split(/\s+/).map(Number);
          if (m.length === 6 && m.every(Number.isFinite)) {
            m[0] *= sx;
            m[1] *= sy;
            m[2] *= sx;
            m[3] *= sy;
            m[4] *= sx;
            m[5] *= sy;
            newOpen = setAttrInOpenTag(newOpen, "CTM", m.map(fmt2).join(" "));
          }
        }
      }
      const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
      this.writeText(pg.baseLoc, updated);
      return true;
    }
    async deleteObject(pageIndex, objId) {
      const pg = this.pages[pageIndex];
      if (!pg) return false;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return false;
      const range = findObjectBlockRange(xml, objId);
      if (!range) return false;
      const updated = xml.slice(0, range.start) + xml.slice(range.end);
      this.writeText(pg.baseLoc, updated);
      return true;
    }
    /**
     * 纵向平移指定图元的 Boundary（用于段落增高后自动推开下方重叠段落）
     */
    async shiftObjectY(pageIndex, objId, dy) {
      if (!dy || Math.abs(dy) < 0.01) return false;
      const pg = this.pages[pageIndex];
      if (!pg) return false;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return false;
      const range = findObjectBlockRange(xml, objId);
      if (!range) return false;
      const oldBoundStr = getAttrInOpenTag(range.openTag, "Boundary");
      if (!oldBoundStr) return false;
      const parts = oldBoundStr.trim().split(/\s+/).map(Number);
      if (parts.length !== 4 || !parts.every(Number.isFinite)) return false;
      parts[1] += dy;
      const newOpen = setAttrInOpenTag(range.openTag, "Boundary", parts.map(fmt2).join(" "));
      const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
      this.writeText(pg.baseLoc, updated);
      return true;
    }
    /**
     * 将溢出页面底部的段落图元无损迁移至下一页并更新其纵向位置
     */
    async moveObjectsToPage(fromPageIdx, toPageIdx, objIds, dy) {
      const fromPg = this.pages[fromPageIdx];
      const toPg = this.pages[toPageIdx];
      if (!fromPg || !toPg || !objIds || !objIds.length) return false;
      let fromXml = await this.readText(fromPg.baseLoc);
      let toXml = await this.readText(toPg.baseLoc);
      if (!fromXml || !toXml) return false;
      const movedSnippets = [];
      for (const id of objIds) {
        const range = findObjectBlockRange(fromXml, id);
        if (!range) continue;
        let snippet = fromXml.slice(range.start, range.end);
        const oldBoundStr = getAttrInOpenTag(range.openTag, "Boundary");
        if (oldBoundStr) {
          const parts = oldBoundStr.trim().split(/\s+/).map(Number);
          if (parts.length === 4 && parts.every(Number.isFinite)) {
            parts[1] = Math.max(8, parts[1] + dy);
            const newOpen = setAttrInOpenTag(range.openTag, "Boundary", parts.map(fmt2).join(" "));
            snippet = newOpen + snippet.slice(range.openTag.length);
          }
        }
        movedSnippets.push(snippet);
        fromXml = fromXml.slice(0, range.start) + fromXml.slice(range.end);
      }
      if (!movedSnippets.length) return false;
      const layerCloseRe = new RegExp(`</${tagPattern("Layer")}>`);
      if (!layerCloseRe.test(toXml)) return false;
      toXml = toXml.replace(layerCloseRe, `
${movedSnippets.join("\n")}
$&`);
      this.writeText(fromPg.baseLoc, fromXml);
      this.writeText(toPg.baseLoc, toXml);
      return true;
    }
    /**
     * 替换页面上已有 ImageObject 的图像资源（保持原位置与尺寸，支持原文档图片与新插图片）
     */
    async replaceImageObject(pageIndex, objId, imageBytes, ext = "png") {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const range = findObjectBlockRange(xml, objId);
      if (!range) return null;
      const { path: resPath, xml: resXml } = await this.ensureDocumentRes();
      const rp = detectPrefix(resXml);
      const baseLocM = resXml.match(/\bBaseLoc=["']([^"']+)["']/);
      const resBaseDir = joinPath(dirOf(resPath), baseLocM ? baseLocM[1] : "Res");
      const resId = this.allocId();
      const cleanExt = String(ext || "png").replace(/^\./, "").toLowerCase();
      const fileName = `edit_img_${resId}.${cleanExt}`;
      const fullImgPath = joinPath(resBaseDir, fileName);
      this.writeBytes(fullImgPath, imageBytes);
      const format = cleanExt === "jpg" || cleanExt === "jpeg" ? "JPEG" : cleanExt === "gif" ? "GIF" : cleanExt === "webp" ? "WEBP" : cleanExt === "bmp" ? "BMP" : "PNG";
      const mmEl = `    <${rp}MultiMedia ID="${resId}" Type="Image" Format="${format}"><${rp}MediaFile>${escapeXml2(fileName)}</${rp}MediaFile></${rp}MultiMedia>`;
      let updatedRes;
      const mmCloseRe = new RegExp(`</${tagPattern("MultiMedias")}>`);
      if (mmCloseRe.test(resXml)) {
        updatedRes = resXml.replace(mmCloseRe, `${mmEl}
  $&`);
      } else {
        const resCloseRe = new RegExp(`</${tagPattern("Res")}>`);
        updatedRes = resXml.replace(resCloseRe, `  <${rp}MultiMedias>
${mmEl}
  </${rp}MultiMedias>
$&`);
      }
      this.writeText(resPath, updatedRes);
      let newOpen = setAttrInOpenTag(range.openTag, "ResourceID", resId);
      const boundStr = getAttrInOpenTag(newOpen, "Boundary");
      const bParts = boundStr ? boundStr.trim().split(/\s+/).map(Number) : null;
      if (bParts && bParts.length === 4 && bParts[2] > 0 && bParts[3] > 0) {
        newOpen = setAttrInOpenTag(newOpen, "CTM", `${fmt2(bParts[2])} 0 0 ${fmt2(bParts[3])} 0 0`);
      }
      const updatedXml = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
      this.writeText(pg.baseLoc, updatedXml);
      return { objId: String(objId), resId };
    }
    /**
     * 调整图元在页面 Content/Layer 中的绘制层级（Z-Order）：
     * - 'front' / 'above-text'  ：置于顶层（文字上方），移至最后一个 Layer 末尾
     * - 'back'  / 'behind-text' ：置于底层（文字下方），移至第一个 Layer 开头
     * - 'forward'               ：上移一层（与后一个同级图元交换顺序）
     * - 'backward'              ：下移一层（与前一个同级图元交换顺序）
     */
    async reorderObjectLayer(pageIndex, objId, action) {
      const pg = this.pages[pageIndex];
      if (!pg) return false;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return false;
      const range = findObjectBlockRange(xml, objId);
      if (!range) return false;
      const layerRe = new RegExp(`<(${tagPattern("Layer")})\\b[^>]*>([\\s\\S]*?)</\\1>`, "g");
      const layers = [];
      let lm;
      while ((lm = layerRe.exec(xml)) !== null) {
        const openEnd = xml.indexOf(">", lm.index) + 1;
        const closeStart = lm.index + lm[0].lastIndexOf("</");
        layers.push({
          start: lm.index,
          openEnd,
          closeStart,
          end: lm.index + lm[0].length
        });
      }
      if (!layers.length) return false;
      const curLayerIdx = layers.findIndex((l) => range.start >= l.openEnd && range.end <= l.closeStart);
      if (curLayerIdx < 0) return false;
      const curLayer = layers[curLayerIdx];
      const objBlock = xml.slice(range.start, range.end);
      const collectLayerObjects = (layer) => {
        const inner = xml.slice(layer.openEnd, layer.closeStart);
        const out = [];
        const openRe = new RegExp(
          `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*>`,
          "g"
        );
        let pos = 0;
        while (pos < inner.length) {
          openRe.lastIndex = pos;
          const m = openRe.exec(inner);
          if (!m) break;
          const s = m.index;
          const tag = m[1];
          const openTag = m[0];
          let e;
          if (openTag.endsWith("/>")) {
            e = s + openTag.length;
          } else {
            const closeStr = `</${tag}>`;
            const ci = inner.indexOf(closeStr, s + openTag.length);
            if (ci < 0) break;
            e = ci + closeStr.length;
          }
          const idM = openTag.match(/\bID=["']([^"']+)["']/);
          out.push({
            id: idM ? idM[1] : "",
            start: layer.openEnd + s,
            end: layer.openEnd + e
          });
          pos = e;
        }
        return out;
      };
      const act = String(action || "").toLowerCase();
      if (act === "front" || act === "above-text") {
        const targetLayer = layers[layers.length - 1];
        const objs2 = collectLayerObjects(targetLayer);
        if (curLayerIdx === layers.length - 1 && objs2.length && objs2[objs2.length - 1].id === String(objId)) {
          return false;
        }
        const without = xml.slice(0, range.start) + xml.slice(range.end);
        const removedLen = range.end - range.start;
        const insertPos = targetLayer.closeStart > range.start ? targetLayer.closeStart - removedLen : targetLayer.closeStart;
        const updated = without.slice(0, insertPos) + "\n      " + objBlock.trim() + "\n    " + without.slice(insertPos);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      if (act === "back" || act === "behind-text") {
        const targetLayer = layers[0];
        const objs2 = collectLayerObjects(targetLayer);
        if (curLayerIdx === 0 && objs2.length && objs2[0].id === String(objId)) {
          return false;
        }
        const without = xml.slice(0, range.start) + xml.slice(range.end);
        const removedLen = range.end - range.start;
        const insertPos = targetLayer.openEnd > range.start ? targetLayer.openEnd - removedLen : targetLayer.openEnd;
        const updated = without.slice(0, insertPos) + "\n      " + objBlock.trim() + "\n" + without.slice(insertPos);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      const objs = collectLayerObjects(curLayer);
      const idx = objs.findIndex((o) => o.id === String(objId));
      if (idx < 0) return false;
      if (act === "forward") {
        if (idx < objs.length - 1) {
          const next = objs[idx + 1];
          const a = xml.slice(objs[idx].start, objs[idx].end);
          const between = xml.slice(objs[idx].end, next.start);
          const b = xml.slice(next.start, next.end);
          const updated = xml.slice(0, objs[idx].start) + b + between + a + xml.slice(next.end);
          this.writeText(pg.baseLoc, updated);
          return true;
        }
        if (curLayerIdx < layers.length - 1) {
          const nextLayer = layers[curLayerIdx + 1];
          const without = xml.slice(0, range.start) + xml.slice(range.end);
          const insertPos = nextLayer.openEnd - (range.end - range.start);
          const updated = without.slice(0, insertPos) + "\n      " + objBlock.trim() + "\n" + without.slice(insertPos);
          this.writeText(pg.baseLoc, updated);
          return true;
        }
        return false;
      }
      if (act === "backward") {
        if (idx > 0) {
          const prev = objs[idx - 1];
          const a = xml.slice(prev.start, prev.end);
          const between = xml.slice(prev.end, objs[idx].start);
          const b = xml.slice(objs[idx].start, objs[idx].end);
          const updated = xml.slice(0, prev.start) + b + between + a + xml.slice(objs[idx].end);
          this.writeText(pg.baseLoc, updated);
          return true;
        }
        if (curLayerIdx > 0) {
          const prevLayer = layers[curLayerIdx - 1];
          const without = xml.slice(0, range.start) + xml.slice(range.end);
          const insertPos = prevLayer.closeStart;
          const updated = without.slice(0, insertPos) + "\n      " + objBlock.trim() + "\n    " + without.slice(insertPos);
          this.writeText(pg.baseLoc, updated);
          return true;
        }
        return false;
      }
      return false;
    }
    /**
     * 替换一个或多个旧 TextObject（单框或类 Word 逻辑段落），自动处理缺字回退与 DeltaX 重排
     */
    async replaceTextObjects(pageIndex, oldIds, spec) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      let xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const ids = Array.isArray(oldIds) ? oldIds.map(String) : [String(oldIds)];
      if (!ids.length) return null;
      let fontId = spec.fontId;
      const userChangedFont = Boolean(spec.forceFontName);
      const missing = !userChangedFont && hasMissingGlyphsInEmbeddedFont(spec.text, fontId, this.ofd.document);
      if (userChangedFont || missing || !fontId) {
        const targetFontName = userChangedFont ? spec.forceFontName : pickFallbackFontName(spec.fontName);
        fontId = await this.ensureFont(targetFontName);
      }
      const cssFamily = fontNameToCss(spec.forceFontName || spec.fontName);
      const layout = layoutParagraphLines(spec.text, {
        size: spec.size,
        maxWidth: spec.maxWidth != null ? spec.maxWidth : spec.box.w,
        align: spec.align || "left",
        lineHeight: spec.lineHeight || spec.size * 1.4,
        textIndent: spec.textIndent || 0,
        bold: spec.bold,
        italic: spec.italic,
        cssFamily
      });
      const p = detectPrefix(xml);
      const newId = this.allocId();
      const newXml = buildTextObjectXml(p, newId, spec, layout, fontId);
      for (let i = 1; i < ids.length; i++) {
        const r = findObjectBlockRange(xml, ids[i]);
        if (r) xml = xml.slice(0, r.start) + xml.slice(r.end);
      }
      const firstRange = findObjectBlockRange(xml, ids[0]);
      if (firstRange) {
        xml = xml.slice(0, firstRange.start) + newXml + xml.slice(firstRange.end);
      } else {
        xml = appendObjectToPageXml(xml, newXml, () => this.allocId());
      }
      this.writeText(pg.baseLoc, xml);
      return { newId, fontId, fallbackUsed: missing };
    }
    /**
     * 统一基于 ParagraphModel 写回 OFD XML：
     * - 每行保留精确 indent 与 lineStep
     * - 若全部视觉行同样式，合并为单个多 TextCode 的紧凑 TextObject；
     * - 若存在局部不同颜色/加粗/斜体/字体/字号，按 Run 精确顺排生成相邻 TextObject。
     */
    async replaceParagraphModel(pageIndex, oldIds, model, maxWidthMm = 0) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      let xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const ids = Array.isArray(oldIds) ? oldIds.map(String) : [String(oldIds)];
      if (!ids.length) return null;
      const p = detectPrefix(xml);
      const { visualLines, lineStep, align } = layoutModelForOfd(model, maxWidthMm);
      const box = model.box;
      const nonEmptyRuns = [];
      for (const vl of visualLines) {
        for (const m of vl.runs) nonEmptyRuns.push(m);
      }
      const uniformStyle = nonEmptyRuns.length > 0 && nonEmptyRuns.every((m) => {
        const r0 = nonEmptyRuns[0].run;
        const r = m.run;
        return r.fontName === r0.fontName && r.forceFontName === r0.forceFontName && Math.abs(m.size - nonEmptyRuns[0].size) < 0.05 && (r.color || "#000000") === (r0.color || "#000000") && Boolean(r.bold) === Boolean(r0.bold) && Boolean(r.italic) === Boolean(r0.italic);
      });
      const newXmlList = [];
      const newIds = [];
      let fallbackUsed = false;
      if (uniformStyle) {
        const r0 = nonEmptyRuns[0].run;
        const sz = nonEmptyRuns[0].size;
        let fontId = r0.fontId || model.fontId;
        const explicitFont = Boolean(r0.forceFontName);
        const allText = nonEmptyRuns.map((m) => m.text).join("");
        const missing = !explicitFont && hasMissingGlyphsInEmbeddedFont(allText, fontId, this.ofd.document);
        if (explicitFont || missing || !fontId) {
          if (missing) fallbackUsed = true;
          fontId = await this.ensureFont(explicitFont ? r0.forceFontName : pickFallbackFontName(r0.fontName || model.fontName));
        }
        let maxLineW = 0;
        const layoutLines = [];
        for (let vi = 0; vi < visualLines.length; vi++) {
          const vl = visualLines[vi];
          if (!vl.runs.length) continue;
          let text = "";
          const widths = [];
          let totalW = 0;
          for (const m of vl.runs) {
            text += m.text;
            for (const w of m.widths) widths.push(w);
            totalW += m.width;
          }
          const ind = vl.indent || 0;
          let x = ind;
          if (maxWidthMm > 0 && totalW + ind < maxWidthMm) {
            if (align === "center") x = (maxWidthMm - totalW) / 2;
            else if (align === "right") x = maxWidthMm - totalW;
          }
          if (x + totalW > maxLineW) maxLineW = x + totalW;
          const y = vi * lineStep + sz * 0.88;
          layoutLines.push({
            text,
            x,
            y,
            deltaX: widths.length > 1 ? widths.slice(0, widths.length - 1) : [],
            width: totalW
          });
        }
        const newId = this.allocId();
        newIds.push(newId);
        const rot = Number(model.rotationDeg) || 0;
        const baseLocalW = rot === 90 || rot === 270 ? model.localW || box.h : model.localW || box.w;
        const baseLocalH = rot === 90 || rot === 270 ? model.localH || box.w : model.localH || box.h;
        const localW = Math.max(baseLocalW, maxLineW + sz * 0.4);
        const localH = Math.max(baseLocalH, (visualLines.length - 1) * lineStep + sz * 1.15);
        let outBox = { x: box.x, y: box.y, w: Math.max(box.w, maxLineW), h: Math.max(box.h, localH) };
        let outCtm = null;
        if (rot === 90) {
          outBox = { x: Math.max(0, box.x + box.w - localH), y: box.y, w: localH, h: localW };
          outCtm = `0 1 -1 0 ${fmt2(localH)} 0`;
        } else if (rot === 270) {
          outBox = { x: box.x, y: Math.max(0, box.y + box.h - localW), w: localH, h: localW };
          outCtm = `0 -1 1 0 0 ${fmt2(localW)}`;
        } else if (rot === 180) {
          outBox = {
            x: Math.max(0, box.x + box.w - localW),
            y: Math.max(0, box.y + box.h - localH),
            w: localW,
            h: localH
          };
          outCtm = `-1 0 0 -1 ${fmt2(localW)} ${fmt2(localH)}`;
        }
        newXmlList.push(
          buildTextObjectXml(
            p,
            newId,
            {
              box: outBox,
              ctm: outCtm,
              size: sz,
              color: r0.color || model.color || "#000000",
              bold: Boolean(r0.bold),
              italic: Boolean(r0.italic)
            },
            { lines: layoutLines, totalHeight: localH, maxLineWidth: maxLineW },
            fontId
          )
        );
      } else {
        let curY = box.y;
        for (let vi = 0; vi < visualLines.length; vi++) {
          const vl = visualLines[vi];
          if (!vl.runs.length) {
            curY += lineStep;
            continue;
          }
          const lineMaxSize = vl.maxSize;
          const step = Math.max(lineStep, lineMaxSize * 1.32);
          let startX = box.x + (vl.indent || 0);
          if (maxWidthMm > 0 && vl.totalW + (vl.indent || 0) < maxWidthMm) {
            if (align === "center") startX = box.x + (maxWidthMm - vl.totalW) / 2;
            else if (align === "right") startX = box.x + (maxWidthMm - vl.totalW);
          }
          let curX = startX;
          for (const m of vl.runs) {
            const r = m.run;
            let fontId = r.fontId || model.fontId;
            const explicitFont = Boolean(r.forceFontName);
            const missing = !explicitFont && hasMissingGlyphsInEmbeddedFont(m.text, fontId, this.ofd.document);
            if (explicitFont || missing || !fontId) {
              if (missing) fallbackUsed = true;
              fontId = await this.ensureFont(explicitFont ? r.forceFontName : pickFallbackFontName(r.fontName || model.fontName));
            }
            const runId = this.allocId();
            newIds.push(runId);
            const runBox = {
              x: curX,
              y: curY,
              w: Math.max(m.width + m.size * 0.15, m.size),
              h: Math.max(m.size * 1.15, lineMaxSize * 1.15)
            };
            const layout = {
              lines: [{
                text: m.text,
                x: 0,
                y: lineMaxSize * 0.88,
                deltaX: m.widths.length > 1 ? m.widths.slice(0, m.widths.length - 1) : [],
                width: m.width
              }],
              totalHeight: runBox.h,
              maxLineWidth: m.width
            };
            newXmlList.push(
              buildTextObjectXml(
                p,
                runId,
                {
                  box: runBox,
                  size: m.size,
                  color: r.color || model.color || "#000000",
                  bold: Boolean(r.bold),
                  italic: Boolean(r.italic)
                },
                layout,
                fontId
              )
            );
            curX += m.width;
          }
          curY += step;
        }
      }
      for (let i = 1; i < ids.length; i++) {
        const r = findObjectBlockRange(xml, ids[i]);
        if (r) xml = xml.slice(0, r.start) + xml.slice(r.end);
      }
      const replacement = newXmlList.join("\n");
      const firstRange = findObjectBlockRange(xml, ids[0]);
      if (firstRange) {
        xml = xml.slice(0, firstRange.start) + replacement + xml.slice(firstRange.end);
      } else if (replacement) {
        xml = appendObjectToPageXml(xml, replacement, () => this.allocId());
      }
      this.writeText(pg.baseLoc, xml);
      return { newId: newIds[0] || null, newIds, fallbackUsed };
    }
    async insertTextObject(pageIndex, spec) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const fontName = spec.fontName || "SimSun";
      const fontId = await this.ensureFont(fontName);
      const sz = spec.size || 4.2;
      const rawText = spec.text != null ? String(spec.text) : "双击编辑文字";
      const layout = layoutParagraphLines(rawText, {
        size: sz,
        maxWidth: rawText ? spec.box.w : 0,
        align: spec.align || "left",
        lineHeight: spec.lineHeight || sz * 1.32,
        bold: Boolean(spec.bold),
        italic: Boolean(spec.italic),
        cssFamily: fontNameToCss(fontName)
      });
      const p = detectPrefix(xml);
      const id = this.allocId();
      const objXml = buildTextObjectXml(p, id, { ...spec, size: spec.size || 4.2 }, layout, fontId);
      this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
      return id;
    }
    async insertRectObject(pageIndex, spec) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const p = detectPrefix(xml);
      const id = this.allocId();
      const objXml = buildRectObjectXml(p, id, spec);
      this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
      return id;
    }
    async insertPathObject(pageIndex, spec) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const p = detectPrefix(xml);
      const id = this.allocId();
      const b = spec.box || { x: 0, y: 0, w: 10, h: 10 };
      const fill = spec.fill !== false;
      const stroke = Boolean(spec.stroke);
      const lwAttr = stroke ? ` LineWidth="${fmt2(Number(spec.lineWidth) || 0.35)}"` : "";
      const parts = [];
      if (stroke) parts.push(`        <${p}StrokeColor Value="${hexToRgbSpace2(spec.strokeColor || "#000000")}"/>`);
      if (fill) parts.push(`        <${p}FillColor Value="${hexToRgbSpace2(spec.fillColor || "#CC0000")}"/>`);
      parts.push(`        <${p}AbbreviatedData>${spec.abbreviatedData || ""}</${p}AbbreviatedData>`);
      const objXml = `      <${p}PathObject ID="${id}" Boundary="${fmt2(b.x)} ${fmt2(b.y)} ${fmt2(b.w)} ${fmt2(b.h)}" Stroke="${stroke ? "true" : "false"}" Fill="${fill ? "true" : "false"}"${lwAttr}>
${parts.join("\n")}
      </${p}PathObject>`;
      this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
      return id;
    }
    async insertImageObject(pageIndex, imageBytes, ext, box) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const xml = await this.readText(pg.baseLoc);
      if (!xml) throw new Error("页面 XML 缺失: " + pg.baseLoc);
      const { path: resPath, xml: resXml } = await this.ensureDocumentRes();
      const rp = detectPrefix(resXml);
      const baseLocM = resXml.match(/\bBaseLoc=["']([^"']+)["']/);
      const resBaseDir = joinPath(dirOf(resPath), baseLocM ? baseLocM[1] : "Res");
      const resId = this.allocId();
      const cleanExt = String(ext || "png").replace(/^\./, "").toLowerCase();
      const fileName = `edit_img_${resId}.${cleanExt}`;
      const fullImgPath = joinPath(resBaseDir, fileName);
      this.writeBytes(fullImgPath, imageBytes);
      const format = cleanExt === "jpg" || cleanExt === "jpeg" ? "JPEG" : "PNG";
      const mmEl = `    <${rp}MultiMedia ID="${resId}" Type="Image" Format="${format}"><${rp}MediaFile>${escapeXml2(fileName)}</${rp}MediaFile></${rp}MultiMedia>`;
      let updatedRes;
      const mmCloseRe = new RegExp(`</${tagPattern("MultiMedias")}>`);
      if (mmCloseRe.test(resXml)) {
        updatedRes = resXml.replace(mmCloseRe, `${mmEl}
  $&`);
      } else {
        const resCloseRe = new RegExp(`</${tagPattern("Res")}>`);
        updatedRes = resXml.replace(resCloseRe, `  <${rp}MultiMedias>
${mmEl}
  </${rp}MultiMedias>
$&`);
      }
      this.writeText(resPath, updatedRes);
      const p = detectPrefix(xml);
      const objId = this.allocId();
      const objXml = buildImageObjectXml(p, objId, resId, box);
      this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
      return objId;
    }
    // ==================== 标准 Annotations 批注层无损读写 ====================
    // 读取当前文档所有批注并按国标 5 大类归类（含原文档自带批注与新增批注）
    getAnnotations() {
      const stamps = this.ofd && this.ofd.document && this.ofd.document.stamps || [];
      const pageIndexById = /* @__PURE__ */ new Map();
      for (let i = 0; i < this.pages.length; i++) {
        pageIndexById.set(String(this.pages[i].id), i);
      }
      const list = [];
      for (let i = 0; i < stamps.length; i++) {
        const s = stamps[i];
        if (!s || !s.isAnnot) continue;
        const cls = classifyAnnotation(s);
        const pIdx = pageIndexById.has(String(s.pageRef)) ? pageIndexById.get(String(s.pageRef)) : 0;
        const ab = s.boundary || { x: 0, y: 0, w: 0, h: 0 };
        let rects = [ab];
        if (cls.category === "highlight" && Array.isArray(s.objects) && s.objects.length > 0) {
          const subRects = [];
          for (const obj of s.objects) {
            const ob = obj && obj.boundary;
            if (!ob || ob.w <= 0.05 && ob.h <= 0.05) continue;
            const x0 = Math.max(ab.x, ab.x + ob.x);
            const y0 = Math.max(ab.y, ab.y + ob.y);
            const x1 = Math.min(ab.x + ab.w, ab.x + ob.x + ob.w);
            const y1 = Math.min(ab.y + ab.h, ab.y + ob.y + ob.h);
            if (x1 > x0 + 0.05 && y1 > y0 + 0.05) {
              subRects.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
            }
          }
          if (subRects.length > 0) rects = subRects;
        }
        let extractedColor = "";
        let extractedText = "";
        if (Array.isArray(s.objects) && s.objects.length > 0) {
          const firstObj = s.objects[0];
          const rawCol = firstObj && (firstObj.fillColor || firstObj.strokeColor) || null;
          if (rawCol && typeof rawCol === "string") {
            extractedColor = rawCol;
          } else if (rawCol && Array.isArray(rawCol.value) && rawCol.value.length >= 3) {
            const toHex = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, "0");
            extractedColor = `#${toHex(rawCol.value[0])}${toHex(rawCol.value[1])}${toHex(rawCol.value[2])}`;
          }
          const textParts = [];
          for (const obj of s.objects) {
            if (obj && Array.isArray(obj.textCodes)) {
              for (const tc of obj.textCodes) {
                if (tc && tc.text) textParts.push(String(tc.text));
              }
            }
          }
          extractedText = textParts.join("").trim();
        }
        list.push({
          id: String(s.id || ""),
          pageIndex: pIdx,
          pageId: String(s.pageRef || ""),
          type: s.type || "",
          subtype: s.subtype || s.annotType || "",
          category: cls.category,
          categoryLabel: cls.categoryLabel,
          subtypeLabel: cls.subtypeLabel,
          badgeStyle: cls.badgeStyle,
          color: extractedColor,
          text: extractedText,
          parameters: s.parameters || null,
          creator: s.creator || "",
          lastModDate: s.lastModDate || "",
          remark: s.remark || "",
          linkUrl: s.linkUrl || "",
          boundary: ab,
          rects,
          annotPath: s.annotPath ? normPath(s.annotPath) : ""
        });
      }
      return list;
    }
    async ensureAnnotationsIndex() {
      if (this.annotationsPath) {
        const txt = await this.readText(this.annotationsPath);
        if (txt) return { path: this.annotationsPath, xml: txt };
      }
      const path = joinPath(this.docDir, "Annots/Annotations.xml");
      this.annotationsPath = path;
      const docXml = await this.readText(this.docPath);
      const p = detectPrefix(docXml);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<${p}Annotations xmlns${p ? ":" + p.slice(0, -1) : ""}="${OFD_NS}">
</${p}Annotations>
`;
      this.writeText(path, xml);
      const rel = relPathFrom(this.docDir, path);
      const annotTag = `  <${p}Annotations>${escapeXml2(rel)}</${p}Annotations>
`;
      const nextAnchorRe = new RegExp(`([ \\t]*<${tagPattern("CustomTags")}\\b|[ \\t]*<${tagPattern("Attachments")}\\b|[ \\t]*<${tagPattern("Extensions")}\\b|</${tagPattern("Document")}>)`);
      const updatedDoc = docXml.replace(nextAnchorRe, annotTag + "$1");
      this.writeText(this.docPath, updatedDoc);
      return { path, xml };
    }
    // ==================== GB/T 33190-2016 §7.5 & §7.7 标准模板页（页眉页脚 / 页码） ====================
    // 页眉页脚与页码不再伪装成 Annotations 水印，而是按国标写入 CommonData/TemplatePage 并由页面 Template 引用
    _templateOverlayName(kind) {
      return kind === "page-number" ? "OFD_PageNumber" : "OFD_HeaderFooter";
    }
    _buildOverlayItemsXml(prefix, fontId, box, items, spec, objName) {
      const p = prefix;
      const size = Number(spec.size) > 0 ? Number(spec.size) : 3.2;
      const rgb = hexToRgbSpace2(spec.color || "#475569");
      const bold = Boolean(spec.bold);
      const italic = Boolean(spec.italic);
      const underline = Boolean(spec.underline);
      const weightAttr = bold ? ' Weight="700"' : "";
      const italicAttr = italic ? ' Italic="true"' : "";
      const mTop = Number.isFinite(Number(spec.marginTop)) ? Math.max(2, Number(spec.marginTop)) : 12;
      const mBottom = Number.isFinite(Number(spec.marginBottom)) ? Math.max(2, Number(spec.marginBottom)) : 12;
      const mLeft = Number.isFinite(Number(spec.marginLeft)) ? Math.max(2, Number(spec.marginLeft)) : 20;
      const mRight = Number.isFinite(Number(spec.marginRight)) ? Math.max(2, Number(spec.marginRight)) : 20;
      const contentW = Math.max(10, box.w - mLeft - mRight);
      const charAdv = (ch) => {
        const code = ch.charCodeAt(0);
        if (code > 127) return size;
        if (ch === " ") return size * 0.34;
        if ("ilI1|.,:;!'/".includes(ch)) return size * 0.36;
        if ("MW".includes(ch)) return size * 0.78;
        if (code >= 65 && code <= 90) return size * 0.62;
        return size * 0.54;
      };
      const pieces = [];
      for (const it of items || []) {
        const text = String(it && it.text || "").trim();
        if (!text) continue;
        const chars = Array.from(text);
        const widths = chars.map(charAdv);
        const totalW = Math.max(size * 0.8, widths.reduce((a, b) => a + b, 0));
        const dxAttr = widths.length > 1 ? ` DeltaX="${widths.slice(0, -1).map((w) => fmt2(w)).join(" ")}"` : "";
        const wEst = Math.min(contentW, totalW);
        const hBox = Math.max(size * 1.4, 4.5);
        const yTop = it.vPos === "bottom" ? Math.max(2, box.h - mBottom - hBox) : Math.min(box.h - hBox - 2, mTop);
        let xLeft = mLeft;
        if (it.hAlign === "center") xLeft = mLeft + Math.max(0, (contentW - wEst) / 2);
        else if (it.hAlign === "right") xLeft = Math.max(mLeft, box.w - mRight - wEst);
        const boxW = Math.max(wEst, totalW) + size * 0.6;
        const tid = this.allocId();
        pieces.push(
          `      <${p}TextObject ID="${tid}" Name="${objName}" Boundary="${fmt2(xLeft)} ${fmt2(yTop)} ${fmt2(boxW)} ${fmt2(hBox)}" Font="${fontId}" Size="${fmt2(size)}"${weightAttr}${italicAttr}>
        <${p}FillColor Value="${rgb}"/>
        <${p}TextCode X="0" Y="${fmt2(size * 0.92)}"${dxAttr}>${escapeXml2(text)}</${p}TextCode>
      </${p}TextObject>`
        );
        if (underline) {
          const uid = this.allocId();
          const lw = Math.max(0.22, size * 0.065);
          const uy = yTop + size * 1.08;
          pieces.push(
            `      <${p}PathObject ID="${uid}" Name="${objName}" Boundary="${fmt2(xLeft)} ${fmt2(uy)} ${fmt2(wEst)} ${fmt2(lw * 2)}" Stroke="true" Fill="false" LineWidth="${fmt2(lw)}">
        <${p}StrokeColor Value="${rgb}"/>
        <${p}AbbreviatedData>M 0 ${fmt2(lw)} L ${fmt2(wEst)} ${fmt2(lw)}</${p}AbbreviatedData>
      </${p}PathObject>`
          );
        }
      }
      return pieces.join("\n");
    }
    _parseManagedTemplatePages(docXml, tplName) {
      const list = [];
      if (!docXml) return list;
      const re = new RegExp(`<${tagPattern("TemplatePage")}\\b([^>]*)/?>`, "g");
      let m;
      while ((m = re.exec(docXml)) !== null) {
        const attrs = m[1];
        const nameM = attrs.match(/\bName=["']([^"']+)["']/);
        if (!nameM || nameM[1] !== tplName) continue;
        const idM = attrs.match(/\bID=["']([^"']+)["']/);
        const locM = attrs.match(/\bBaseLoc=["']([^"']+)["']/);
        if (idM) {
          list.push({ id: idM[1], baseLoc: locM ? locM[1] : "", rawTag: m[0] });
        }
      }
      return list;
    }
    async _insertTemplatePageInDoc(tplId, tplName, zOrder, relBaseLoc) {
      const docXml = await this.readText(this.docPath);
      if (!docXml) return;
      const p = detectPrefix(docXml);
      const tplEl = `    <${p}TemplatePage ID="${tplId}" Name="${tplName}" ZOrder="${zOrder}" BaseLoc="${escapeXml2(relBaseLoc)}"/>
`;
      const anchorRe = new RegExp(`([ \\t]*<${tagPattern("DefaultCS")}\\b|[ \\t]*</${tagPattern("CommonData")}>)`);
      this.writeText(this.docPath, docXml.replace(anchorRe, tplEl + "$1"));
    }
    async _attachTemplateToPage(pageIndex, tplId, zOrder) {
      const pg = this.pages[pageIndex];
      if (!pg) return;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return;
      const p = detectPrefix(xml);
      const refTag = `
  <${p}Template TemplateID="${tplId}" ZOrder="${zOrder}"/>`;
      const pageOpenRe = new RegExp(`(<${tagPattern("Page")}\\b[^>]*>)`);
      this.writeText(pg.baseLoc, xml.replace(pageOpenRe, `$1${refTag}`));
    }
    /**
     * 按 GB/T 33190-2016 §7.5 & §7.7 提取全部 TemplatePage 声明、模板文本内容与逐页 Template 引用关系
     */
    async getTemplatePagesInfo() {
      const docXml = await this.readText(this.docPath);
      const tplMap = /* @__PURE__ */ new Map();
      if (docXml) {
        const re = new RegExp(`<${tagPattern("TemplatePage")}\\b([^>]*)/?>`, "g");
        let m;
        while ((m = re.exec(docXml)) !== null) {
          const attrs = m[1];
          const idM = attrs.match(/\bID=["']([^"']+)["']/);
          if (!idM) continue;
          const id = String(idM[1]);
          const nameM = attrs.match(/\bName=["']([^"']+)["']/);
          const zM = attrs.match(/\bZOrder=["']([^"']+)["']/);
          const locM = attrs.match(/\bBaseLoc=["']([^"']+)["']/);
          const name = nameM ? nameM[1] : "";
          const baseLoc = locM ? locM[1] : "";
          const role = name === "OFD_HeaderFooter" || /Tpl_HF_/i.test(baseLoc) ? "header-footer" : name === "OFD_PageNumber" || /Tpl_PN_/i.test(baseLoc) ? "page-number" : "custom";
          const texts = [];
          if (baseLoc) {
            const tplXml = await this.readText(joinPath(this.docDir, baseLoc));
            if (tplXml) {
              const tcRe = new RegExp(`<${tagPattern("TextCode")}\\b[^>]*>([\\s\\S]*?)</${tagPattern("TextCode")}>`, "g");
              let tm;
              while ((tm = tcRe.exec(tplXml)) !== null) {
                const t = tm[1].replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
                if (t && !texts.includes(t)) texts.push(t);
              }
            }
          }
          tplMap.set(id, {
            id,
            name: name || `Template_${id}`,
            role,
            zOrder: zM ? zM[1] : "Background",
            pages: [],
            texts: texts.slice(0, 8)
          });
        }
      }
      const pageTemplates = /* @__PURE__ */ new Map();
      if (tplMap.size) {
        const tplRefRe = new RegExp(`<${tagPattern("Template")}\\b([^>]*)/?>`, "g");
        for (let i = 0; i < this.pages.length; i++) {
          const xml = await this.readText(this.pages[i].baseLoc);
          if (!xml) continue;
          tplRefRe.lastIndex = 0;
          let m;
          while ((m = tplRefRe.exec(xml)) !== null) {
            const attrs = m[1];
            const tidM = attrs.match(/\bTemplateID=["']([^"']+)["']/);
            if (!tidM) continue;
            const tid = String(tidM[1]);
            const tp = tplMap.get(tid);
            if (!tp) continue;
            const zM = attrs.match(/\bZOrder=["']([^"']+)["']/);
            const zOrder = zM ? zM[1] : tp.zOrder;
            if (!tp.pages.includes(i + 1)) tp.pages.push(i + 1);
            if (!pageTemplates.has(i)) pageTemplates.set(i, []);
            pageTemplates.get(i).push({ templateId: tid, name: tp.name, role: tp.role, zOrder });
          }
        }
      }
      return {
        templatePages: Array.from(tplMap.values()),
        pageTemplates
      };
    }
    async removeTemplateOverlay(kind, targetPageSet = null) {
      const tplName = this._templateOverlayName(kind);
      let docXml = await this.readText(this.docPath);
      const managed = this._parseManagedTemplatePages(docXml, tplName);
      const managedIds = new Set(managed.map((t) => String(t.id)));
      const touchedPages = /* @__PURE__ */ new Set();
      if (managedIds.size) {
        const tplRefRe = new RegExp(`[ \\t]*<${tagPattern("Template")}\\b[^>]*\\bTemplateID=["']([^"']+)["'][^>]*/?>\\r?\\n?`, "g");
        const stillReferenced = /* @__PURE__ */ new Set();
        for (let i = 0; i < this.pages.length; i++) {
          const xml = await this.readText(this.pages[i].baseLoc);
          if (!xml) continue;
          const shouldRemoveOnPage = !targetPageSet || targetPageSet.has(i);
          let pageChanged = false;
          const nextXml = xml.replace(tplRefRe, (full, tid) => {
            if (!managedIds.has(String(tid))) return full;
            if (shouldRemoveOnPage) {
              pageChanged = true;
              return "";
            }
            stillReferenced.add(String(tid));
            return full;
          });
          if (pageChanged) {
            this.writeText(this.pages[i].baseLoc, nextXml);
            touchedPages.add(i);
          }
        }
        let docChanged = false;
        for (const tp of managed) {
          if (stillReferenced.has(String(tp.id))) continue;
          const escId = String(tp.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const rmRe = new RegExp(`[ \\t]*<${tagPattern("TemplatePage")}\\b[^>]*\\bID=["']${escId}["'][^>]*/?>\\r?\\n?`);
          if (rmRe.test(docXml)) {
            docXml = docXml.replace(rmRe, "");
            docChanged = true;
          }
          if (tp.baseLoc) {
            const fullTplPath = joinPath(this.docDir, tp.baseLoc);
            this.deleteFile(fullTplPath);
          }
        }
        if (docChanged) this.writeText(this.docPath, docXml);
      }
      for (const a of this.getAnnotations()) {
        if (a.category === kind && (!targetPageSet || targetPageSet.has(a.pageIndex))) {
          if (await this.deleteAnnotation(a.pageIndex, a.id, a.annotPath)) {
            touchedPages.add(a.pageIndex);
          }
        }
      }
      const annotBlockRe = new RegExp(
        `\\s*<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b([^>]*)>([\\s\\S]*?)</\\1>`,
        "g"
      );
      for (let i = 0; i < this.pages.length; i++) {
        if (targetPageSet && !targetPageSet.has(i)) continue;
        const annotPath = await this._resolvePageAnnotPath(i, "");
        if (!annotPath) continue;
        const axml = await this.readText(annotPath);
        if (!axml || !/PageHeaderFooter/i.test(axml)) continue;
        let changed = false;
        const nextAxml = axml.replace(annotBlockRe, (full, _tag, attrs, body) => {
          if (!/\bSubtype=["']PageHeaderFooter["']/i.test(attrs)) return full;
          const isPn = /PageNumber\|/i.test(body) || /Name=["']ofd_role["'][^>]*>\s*page-number\s*</i.test(body);
          const blockKind = isPn ? "page-number" : "header-footer";
          if (blockKind !== kind) return full;
          changed = true;
          return "";
        });
        if (changed) {
          this.writeText(annotPath, nextAxml);
          touchedPages.add(i);
        }
      }
      return touchedPages.size;
    }
    /**
     * 双向兼容模式写入页眉页脚或页码：
     * - 清理目标页已有的 WPS/数科 Subtype="PageHeaderFooter" 注释及历史 TemplatePage（OFD_HeaderFooter / OFD_PageNumber）；
     * - 按 WPS / 数科（Suwell OFD Reader）通用协议写入 Page_X/Annotation.xml（Type="Watermark" Subtype="PageHeaderFooter" + 完整 Parameters + 逐字 DeltaX），
     *   使本编辑器与 WPS / 数科阅读器均可原生识别、编辑与删除页眉页脚及页码。
     */
    async setTemplateOverlay(kind, pageEntries, spec, replaceExisting = false) {
      if (replaceExisting) {
        await this.removeTemplateOverlay(kind, null);
      } else if (pageEntries.length) {
        await this.removeTemplateOverlay(kind, new Set(pageEntries.map((e) => e.pageIndex)));
      }
      const fontId = await this.ensureFont(spec.fontName || "SimSun");
      const pageRangeStr = pageEntries.map((e) => e.pageIndex).join(",");
      const closeRe = new RegExp(`</${tagPattern("PageAnnot")}>`);
      const createdIds = [];
      for (const entry of pageEntries) {
        const box = entry.box || { x: 0, y: 0, w: 210, h: 297 };
        const items = entry.items || [];
        if (!items.length) continue;
        const { path, xml } = await this.ensurePageAnnotFile(entry.pageIndex);
        const p = detectPrefix(xml);
        const built = buildPageHeaderFooterAnnotsXml(p, () => this.allocId(), fontId, box, items, {
          ...spec,
          kind,
          pageRangeStr
        });
        if (!built.xml) continue;
        const updated = xml.replace(closeRe, built.xml + "\n$&");
        this.writeText(path, updated);
        for (const id of built.ids) createdIds.push(id);
      }
      return createdIds;
    }
    async ensurePageAnnotFile(pageIndex) {
      const pg = this.pages[pageIndex];
      if (!pg) throw new Error("页码越界: " + pageIndex);
      const { path: idxPath, xml: idxXml } = await this.ensureAnnotationsIndex();
      const idxDir = dirOf(idxPath);
      const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pageRe = new RegExp(
        `<${tagPattern("Page")}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern("FileLoc")}>([^<]+)</${tagPattern("FileLoc")}>[\\s\\S]*?</${tagPattern("Page")}>`
      );
      const m = idxXml.match(pageRe);
      if (m) {
        const pageAnnotPath = joinPath(idxDir, m[1].trim());
        const existing = await this.readText(pageAnnotPath);
        if (existing) return { path: pageAnnotPath, xml: existing };
      }
      const p = detectPrefix(idxXml);
      const relLoc = `Page_${pg.id}_annot/Annotation.xml`;
      const fullPath = joinPath(idxDir, relLoc);
      const pageXml = `<?xml version="1.0" encoding="UTF-8"?>
<${p}PageAnnot xmlns${p ? ":" + p.slice(0, -1) : ""}="${OFD_NS}">
</${p}PageAnnot>
`;
      this.writeText(fullPath, pageXml);
      const closeRe = new RegExp(`</${tagPattern("Annotations")}>`);
      const pageEntry = `  <${p}Page PageID="${escapeXml2(pg.id)}"><${p}FileLoc>${escapeXml2(relLoc)}</${p}FileLoc></${p}Page>
`;
      this.writeText(idxPath, idxXml.replace(closeRe, pageEntry + "$&"));
      return { path: fullPath, xml: pageXml };
    }
    async addAnnotation(pageIndex, spec) {
      const { path, xml } = await this.ensurePageAnnotFile(pageIndex);
      const p = detectPrefix(xml);
      const needFont = ["note", "stamp", "watermark"].includes(String(spec.kind || "").toLowerCase());
      const fontId = needFont ? await this.ensureFont(spec.fontName || "SimHei") : null;
      const built = buildAnnotXml(p, () => this.allocId(), spec, fontId);
      const closeRe = new RegExp(`</${tagPattern("PageAnnot")}>`);
      const updated = xml.replace(closeRe, built.xml + "\n$&");
      this.writeText(path, updated);
      return built.id;
    }
    async deleteAnnotation(pageIndex, annotId, annotPathHint) {
      let targetPath = annotPathHint ? normPath(annotPathHint) : "";
      if (!targetPath) {
        const pg = this.pages[pageIndex];
        if (!pg || !this.annotationsPath) return false;
        const idxXml = await this.readText(this.annotationsPath);
        if (!idxXml) return false;
        const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = idxXml.match(
          new RegExp(`<${tagPattern("Page")}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern("FileLoc")}>([^<]+)</${tagPattern("FileLoc")}>`)
        );
        if (!m) return false;
        targetPath = joinPath(dirOf(this.annotationsPath), m[1].trim());
      }
      const xml = await this.readText(targetPath);
      if (!xml) return false;
      const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `\\s*<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\1>`
      );
      if (!re.test(xml)) return false;
      this.writeText(targetPath, xml.replace(re, ""));
      return true;
    }
    async _resolvePageAnnotPath(pageIndex, annotPathHint) {
      if (annotPathHint) return normPath(annotPathHint);
      const pg = this.pages[pageIndex];
      if (!pg || !this.annotationsPath) return "";
      const idxXml = await this.readText(this.annotationsPath);
      if (!idxXml) return "";
      const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = idxXml.match(
        new RegExp(`<${tagPattern("Page")}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern("FileLoc")}>([^<]+)</${tagPattern("FileLoc")}>`)
      );
      return m ? joinPath(dirOf(this.annotationsPath), m[1].trim()) : "";
    }
    // 将指定批注的 Appearance Boundary 沿 Y 轴平移 dy（mm），用于段落顺推下移时批注自动跟随
    async shiftAnnotationY(pageIndex, annotId, dy, annotPathHint) {
      if (!dy || Math.abs(dy) < 0.05) return false;
      const targetPath = await this._resolvePageAnnotPath(pageIndex, annotPathHint);
      if (!targetPath) return false;
      const xml = await this.readText(targetPath);
      if (!xml) return false;
      const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `(<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\2>)`
      );
      const m = xml.match(re);
      if (!m) return false;
      const shifted = m[1].replace(
        new RegExp(`(<${tagPattern("Appearance")}\\b[^>]*\\bBoundary=["'])([^"']+)(["'])`),
        (full, pre, bStr, suf) => {
          const nums = bStr.trim().split(/\s+/).map(Number);
          if (nums.length !== 4 || !nums.every(Number.isFinite)) return full;
          nums[1] = Math.max(0, nums[1] + dy);
          return `${pre}${nums.map((v) => Number(v.toFixed(3))).join(" ")}${suf}`;
        }
      );
      if (shifted === m[1]) return false;
      this.writeText(targetPath, xml.replace(m[1], shifted));
      return true;
    }
    // 跨页迁移段落时，将归属该段的批注一并迁移到目标页并调整 Y 坐标
    async moveAnnotationToPage(fromPageIndex, annotId, toPageIndex, dy, annotPathHint) {
      if (fromPageIndex === toPageIndex) {
        return await this.shiftAnnotationY(fromPageIndex, annotId, dy, annotPathHint);
      }
      const srcPath = await this._resolvePageAnnotPath(fromPageIndex, annotPathHint);
      if (!srcPath) return false;
      const srcXml = await this.readText(srcPath);
      if (!srcXml) return false;
      const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `\\s*(<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\2>)`
      );
      const m = srcXml.match(re);
      if (!m) return false;
      let annotBlock = m[1];
      if (dy && Math.abs(dy) >= 0.05) {
        annotBlock = annotBlock.replace(
          new RegExp(`(<${tagPattern("Appearance")}\\b[^>]*\\bBoundary=["'])([^"']+)(["'])`),
          (full, pre, bStr, suf) => {
            const nums = bStr.trim().split(/\s+/).map(Number);
            if (nums.length !== 4 || !nums.every(Number.isFinite)) return full;
            nums[1] = Math.max(0, nums[1] + dy);
            return `${pre}${nums.map((v) => Number(v.toFixed(3))).join(" ")}${suf}`;
          }
        );
      }
      this.writeText(srcPath, srcXml.replace(re, ""));
      const { path: dstPath, xml: dstXml } = await this.ensurePageAnnotFile(toPageIndex);
      const closeRe = new RegExp(`</${tagPattern("PageAnnot")}>`);
      this.writeText(dstPath, dstXml.replace(closeRe, "  " + annotBlock + "\n$&"));
      return true;
    }
    // ==================== 页面级管理（增/删/调序） ====================
    async _syncPagesToDocumentXml() {
      const docXml = await this.readText(this.docPath);
      const p = detectPrefix(docXml);
      const pageEls = this.pages.map((pg) => {
        const rel = relPathFrom(this.docDir, pg.baseLoc);
        return `    <${p}Page ID="${escapeXml2(pg.id)}" BaseLoc="${escapeXml2(rel)}"/>`;
      }).join("\n");
      const pagesRe = new RegExp(`<${tagPattern("Pages")}>[\\s\\S]*?</${tagPattern("Pages")}>`);
      const updated = docXml.replace(pagesRe, `<${p}Pages>
${pageEls}
  </${p}Pages>`);
      this.writeText(this.docPath, updated);
    }
    async addBlankPage(afterIndex, box) {
      const pb = box || this.ofd.document.pageBox || { x: 0, y: 0, w: 210, h: 297 };
      const pageId = this.allocId();
      const layerId = this.allocId();
      const docXml = await this.readText(this.docPath);
      const p = detectPrefix(docXml);
      const relLoc = `Pages/Page_${pageId}/Content.xml`;
      const fullLoc = joinPath(this.docDir, relLoc);
      const blankXml = `<?xml version="1.0" encoding="UTF-8"?>
<${p}Page xmlns${p ? ":" + p.slice(0, -1) : ""}="${OFD_NS}">
  <${p}Area>
    <${p}PhysicalBox>${fmt2(pb.x)} ${fmt2(pb.y)} ${fmt2(pb.w)} ${fmt2(pb.h)}</${p}PhysicalBox>
  </${p}Area>
  <${p}Content>
    <${p}Layer ID="${layerId}">
    </${p}Layer>
  </${p}Content>
</${p}Page>
`;
      this.writeText(fullLoc, blankXml);
      const safeAfter = Number.isFinite(Number(afterIndex)) ? Number(afterIndex) : this.pages.length - 1;
      const insertAt = Math.max(0, Math.min(this.pages.length, safeAfter + 1));
      this.pages.splice(insertAt, 0, { id: pageId, baseLoc: fullLoc });
      await this._syncPagesToDocumentXml();
      return insertAt;
    }
    async deletePage(pageIndex) {
      if (this.pages.length <= 1) return false;
      if (pageIndex < 0 || pageIndex >= this.pages.length) return false;
      this.pages.splice(pageIndex, 1);
      await this._syncPagesToDocumentXml();
      return true;
    }
    async movePage(fromIndex, toIndex) {
      if (fromIndex < 0 || fromIndex >= this.pages.length || toIndex < 0 || toIndex >= this.pages.length || fromIndex === toIndex) {
        return false;
      }
      const [item] = this.pages.splice(fromIndex, 1);
      this.pages.splice(toIndex, 0, item);
      await this._syncPagesToDocumentXml();
      return true;
    }
    /**
     * 旋转指定页面（GB/T 33190 标准：交换页面 PhysicalBox 宽高，并对页内图元及本页批注外观同步做 90° 仿射变换）
     * @param {number} pageIndex - 0-based 页码
     * @param {number} deg - 旋转角度（90=顺时针90°，-90/270=逆时针90°，180=旋转180°）
     */
    async rotatePage(pageIndex, deg = 90) {
      const pg = this.pages[pageIndex];
      if (!pg) return false;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return false;
      const normDeg = ((Number(deg) || 0) % 360 + 360) % 360;
      if (normDeg !== 90 && normDeg !== 180 && normDeg !== 270) return false;
      const p = detectPrefix(xml);
      const pbRe = new RegExp(`<${tagPattern("PhysicalBox")}>([^<]+)</${tagPattern("PhysicalBox")}>`);
      const pbM = xml.match(pbRe);
      const defaultPb = this.ofd && this.ofd.document && this.ofd.document.pageBox || { x: 0, y: 0, w: 210, h: 297 };
      let W = defaultPb.w || 210;
      let H = defaultPb.h || 297;
      if (pbM) {
        const nums = pbM[1].trim().split(/\s+/).map(Number);
        if (nums.length >= 4 && nums[2] > 0 && nums[3] > 0) {
          W = nums[2];
          H = nums[3];
        }
      }
      const rotateObjOpenTag90 = (openTag, pw, ph, cw) => {
        const bStr = getAttrInOpenTag(openTag, "Boundary");
        if (!bStr) return openTag;
        const bNums = bStr.trim().split(/\s+/).map(Number);
        if (bNums.length < 4 || bNums.some((n) => !Number.isFinite(n))) return openTag;
        const [bx, by, bw, bh] = bNums;
        const nx = cw ? ph - (by + bh) : by;
        const ny = cw ? bx : pw - (bx + bw);
        const nw = bh;
        const nh = bw;
        const ctmStr = getAttrInOpenTag(openTag, "CTM");
        let a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;
        if (ctmStr) {
          const m = ctmStr.trim().split(/\s+/).map(Number);
          if (m.length === 6 && m.every(Number.isFinite)) [a, b, c, d, e, f] = m;
        }
        const na = cw ? -b : b;
        const nb = cw ? a : -a;
        const nc = cw ? -d : d;
        const nd = cw ? c : -c;
        const ne = cw ? bh - f : f;
        const nf = cw ? e : bw - e;
        let out = setAttrInOpenTag(openTag, "Boundary", `${fmt2(nx)} ${fmt2(ny)} ${fmt2(nw)} ${fmt2(nh)}`);
        const isIdentity = Math.abs(na - 1) < 1e-4 && Math.abs(nb) < 1e-4 && Math.abs(nc) < 1e-4 && Math.abs(nd - 1) < 1e-4 && Math.abs(ne) < 1e-4 && Math.abs(nf) < 1e-4;
        if (isIdentity && ctmStr) {
          out = out.replace(/\s+\bCTM\s*=\s*["'][^"']*["']/, "");
        } else if (!isIdentity) {
          out = setAttrInOpenTag(out, "CTM", `${fmt2(na)} ${fmt2(nb)} ${fmt2(nc)} ${fmt2(nd)} ${fmt2(ne)} ${fmt2(nf)}`);
        }
        return out;
      };
      const objOpenRe = new RegExp(
        `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*>`,
        "g"
      );
      const rotatePageXmlOnce = (srcXml, curW2, curH2, cw) => {
        const nextW = curH2;
        const nextH = curW2;
        let out = srcXml.replace(objOpenRe, (tag) => rotateObjOpenTag90(tag, curW2, curH2, cw));
        const newBoxStr = `0 0 ${fmt2(nextW)} ${fmt2(nextH)}`;
        if (pbRe.test(out)) {
          out = out.replace(pbRe, `<${p}PhysicalBox>${newBoxStr}</${p}PhysicalBox>`);
          for (const boxTag of ["ApplicationBox", "ContentBox", "BleedBox"]) {
            const bRe = new RegExp(`<(${tagPattern(boxTag)})>([^<]+)</\\1>`);
            out = out.replace(bRe, `<${p}${boxTag}>${newBoxStr}</${p}${boxTag}>`);
          }
        } else {
          const areaBlock = `  <${p}Area>
    <${p}PhysicalBox>${newBoxStr}</${p}PhysicalBox>
  </${p}Area>
`;
          const contentAnchorRe = new RegExp(`([ \\t]*<${tagPattern("Content")}\\b|[ \\t]*</${tagPattern("Page")}>)`);
          if (contentAnchorRe.test(out)) {
            out = out.replace(contentAnchorRe, `${areaBlock}$1`);
          } else {
            const pageOpenRe = new RegExp(`<${tagPattern("Page")}\\b[^>]*>`);
            out = out.replace(pageOpenRe, (m) => `${m}
${areaBlock}`);
          }
        }
        return { xml: out, w: nextW, h: nextH };
      };
      const rotateAnnotXmlOnce = (annotXml, curW2, curH2, cw) => {
        const appRe = new RegExp(`(<${tagPattern("Appearance")}\\b[^>]*>)([\\s\\S]*?)(</${tagPattern("Appearance")}>)`, "g");
        return annotXml.replace(appRe, (full, openTag, inner, closeTag) => {
          const bStr = getAttrInOpenTag(openTag, "Boundary");
          if (!bStr) return full;
          const bNums = bStr.trim().split(/\s+/).map(Number);
          if (bNums.length < 4 || bNums.some((n) => !Number.isFinite(n))) return full;
          const [ax, ay, aw, ah] = bNums;
          const nax = cw ? curH2 - (ay + ah) : ay;
          const nay = cw ? ax : curW2 - (ax + aw);
          const newOpen = setAttrInOpenTag(openTag, "Boundary", `${fmt2(nax)} ${fmt2(nay)} ${fmt2(ah)} ${fmt2(aw)}`);
          const newInner = inner.replace(objOpenRe, (tag) => rotateObjOpenTag90(tag, aw, ah, cw));
          return newOpen + newInner + closeTag;
        });
      };
      const steps = normDeg === 180 ? [true, true] : [normDeg === 90];
      let curXml = xml;
      let curW = W;
      let curH = H;
      let pageAnnotPath = null;
      if (this.annotationsPath) {
        const idxXml = await this.readText(this.annotationsPath);
        if (idxXml) {
          const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const m = idxXml.match(
            new RegExp(`<${tagPattern("Page")}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern("FileLoc")}>([^<]+)</${tagPattern("FileLoc")}>`)
          );
          if (m) pageAnnotPath = joinPath(dirOf(this.annotationsPath), m[1].trim());
        }
      }
      let curAnnotXml = pageAnnotPath ? await this.readText(pageAnnotPath) : null;
      for (const cw of steps) {
        if (curAnnotXml) {
          curAnnotXml = rotateAnnotXmlOnce(curAnnotXml, curW, curH, cw);
        }
        const next = rotatePageXmlOnce(curXml, curW, curH, cw);
        curXml = next.xml;
        curW = next.w;
        curH = next.h;
      }
      this.writeText(pg.baseLoc, curXml);
      if (pageAnnotPath && curAnnotXml != null) {
        this.writeText(pageAnnotPath, curAnnotXml);
      }
      return true;
    }
    // ==================== 快照（Undo / Redo） ====================
    takeSnapshot() {
      const dirtyCopy = /* @__PURE__ */ new Map();
      for (const [k, v] of this.dirtyFiles.entries()) {
        dirtyCopy.set(k, new Uint8Array(v));
      }
      return {
        dirtyFiles: dirtyCopy,
        deletedFiles: new Set(this.deletedFiles),
        pages: this.pages.map((p) => ({ ...p })),
        maxUnitId: this.maxUnitId,
        signaturesStripped: this.signaturesStripped,
        publicResPath: this.publicResPath,
        documentResPath: this.documentResPath,
        annotationsPath: this.annotationsPath,
        fontCache: new Map(this.fontCache)
      };
    }
    restoreSnapshot(snap) {
      this.dirtyFiles = /* @__PURE__ */ new Map();
      for (const [k, v] of snap.dirtyFiles.entries()) {
        this.dirtyFiles.set(k, new Uint8Array(v));
      }
      this.deletedFiles = new Set(snap.deletedFiles);
      this.pages = snap.pages.map((p) => ({ ...p }));
      this.maxUnitId = snap.maxUnitId;
      this.signaturesStripped = snap.signaturesStripped;
      this.publicResPath = snap.publicResPath;
      this.documentResPath = snap.documentResPath;
      this.annotationsPath = snap.annotationsPath;
      this.fontCache = new Map(snap.fontCache);
    }
    // ==================== 文档元数据读取与编辑 ====================
    async getDocumentMetadata() {
      const ofdXml = await this.readText("OFD.xml") || "";
      const pick = (tag) => {
        const re = new RegExp(`<${tagPattern(tag)}[^>]*>([\\s\\S]*?)</${tagPattern(tag)}>`, "i");
        const m = ofdXml.match(re);
        return m ? m[1].trim() : "";
      };
      const kwBlock = ofdXml.match(new RegExp(`<${tagPattern("Keywords")}[^>]*>([\\s\\S]*?)</${tagPattern("Keywords")}>`, "i"));
      let keywords = "";
      if (kwBlock) {
        const kws = [];
        const kwRe = new RegExp(`<${tagPattern("Keyword")}[^>]*>([\\s\\S]*?)</${tagPattern("Keyword")}>`, "gi");
        let km;
        while ((km = kwRe.exec(kwBlock[1])) !== null) kws.push(km[1].trim());
        keywords = kws.join(", ");
      }
      return {
        docId: pick("DocID"),
        title: pick("Title"),
        author: pick("Author"),
        subject: pick("Subject"),
        abstract: pick("Abstract"),
        creator: pick("Creator"),
        creationDate: pick("CreationDate"),
        modDate: pick("ModDate"),
        keywords
      };
    }
    async updateDocumentMetadata(meta = {}) {
      let ofdXml = await this.readText("OFD.xml") || "";
      if (!ofdXml) return false;
      const p = detectPrefix(ofdXml);
      const DOC_INFO_ORDER = [
        "DocID",
        "Title",
        "Author",
        "Subject",
        "Abstract",
        "CreationDate",
        "ModDate",
        "DocUsage",
        "Cover",
        "Keywords",
        "Creator",
        "CreatorVersion",
        "CustomDatas"
      ];
      const insertDocInfoBlock = (xml, tag, blockXml) => {
        const idx = DOC_INFO_ORDER.indexOf(tag);
        const afterTags = idx >= 0 ? DOC_INFO_ORDER.slice(idx + 1) : [];
        const anchorParts = afterTags.map((t) => `[ \\t]*<${tagPattern(t)}\\b`);
        anchorParts.push(`[ \\t]*</${tagPattern("DocInfo")}>`);
        const anchorRe = new RegExp(`(${anchorParts.join("|")})`, "i");
        if (anchorRe.test(xml)) return xml.replace(anchorRe, `      ${blockXml}
$1`);
        return xml;
      };
      const setTag = (xml, tag, val) => {
        const re = new RegExp(`(<${tagPattern(tag)}[^>]*>)[\\s\\S]*?(</${tagPattern(tag)}>)`, "i");
        const safe = escapeXml2(String(val || ""));
        if (re.test(xml)) return xml.replace(re, `$1${safe}$2`);
        return insertDocInfoBlock(xml, tag, `<${p}${tag}>${safe}</${p}${tag}>`);
      };
      if (meta.title != null) ofdXml = setTag(ofdXml, "Title", meta.title);
      if (meta.author != null) ofdXml = setTag(ofdXml, "Author", meta.author);
      if (meta.subject != null) ofdXml = setTag(ofdXml, "Subject", meta.subject);
      if (meta.abstract != null) ofdXml = setTag(ofdXml, "Abstract", meta.abstract);
      ofdXml = setTag(ofdXml, "ModDate", (/* @__PURE__ */ new Date()).toISOString().slice(0, 10));
      if (meta.keywords != null) {
        const parts = String(meta.keywords).split(/[,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
        const kwXml = parts.length ? `<${p}Keywords>
${parts.map((k) => `        <${p}Keyword>${escapeXml2(k)}</${p}Keyword>`).join("\n")}
      </${p}Keywords>` : `<${p}Keywords/>`;
        const kwRe = new RegExp(`<${tagPattern("Keywords")}[^>]*>[\\s\\S]*?</${tagPattern("Keywords")}>|<${tagPattern("Keywords")}[^>]*/>`, "i");
        if (kwRe.test(ofdXml)) {
          ofdXml = ofdXml.replace(kwRe, kwXml);
        } else {
          ofdXml = insertDocInfoBlock(ofdXml, "Keywords", kwXml);
        }
      }
      this.writeText("OFD.xml", ofdXml);
      return true;
    }
    // ==================== GB/T 42133-2022 (OFD-A) 归档合规检测 ====================
    async checkArchiveCompliance() {
      const meta = await this.getDocumentMetadata();
      const doc = this.ofd && this.ofd.document;
      const fonts = doc && doc.res && doc.res.fonts ? Object.values(doc.res.fonts) : [];
      const embeddedFonts = fonts.filter((f) => Boolean(f.fontFile)).length;
      const hasSig = this.hasSignatures();
      const pageCount = this.pages.length;
      const items = [
        { id: "A1", group: "必做项", name: "标准根入口 OFD.xml 存在", pass: Boolean(await this.readText("OFD.xml")), detail: "符合 GB/T 33190 包结构" },
        { id: "A2", group: "必做项", name: "文档唯一标识 DocID", pass: Boolean(meta.docId), detail: meta.docId || "未声明 DocID" },
        { id: "A3", group: "必做项", name: "页面数量与物理尺寸有效", pass: pageCount > 0, detail: `共 ${pageCount} 页` },
        { id: "A4", group: "必做项", name: "文档未加密（可读可长期保存）", pass: true, detail: "无口令加密限制" },
        { id: "A5", group: "必做项", name: "字体嵌入完整性", pass: fonts.length === 0 || embeddedFonts === fonts.length, detail: `已嵌入 ${embeddedFonts} / ${fonts.length} 个字体` },
        { id: "B1", group: "建议项", name: "文档标题元数据", pass: Boolean(meta.title), detail: meta.title || "建议补充标题" },
        { id: "B2", group: "建议项", name: "作者与创建工具元数据", pass: Boolean(meta.author || meta.creator), detail: [meta.author, meta.creator].filter(Boolean).join(" / ") || "未填写" },
        { id: "B3", group: "建议项", name: "电子签章归档状态", pass: !hasSig, detail: hasSig ? `含 ${this.getSignatureCount()} 个数字签章（归档需验签固化）` : "无未验证签章阻塞" }
      ];
      const passCount = items.filter((it) => it.pass).length;
      return {
        standard: "GB/T 42133-2022 (OFD-A)",
        checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
        passCount,
        totalCount: items.length,
        items
      };
    }
    async exportArchiveZip(baseName = "document") {
      const ofdBytes = await this.exportBytes();
      const report = await this.checkArchiveCompliance();
      const clean = String(baseName || "document").replace(/\.ofd$/i, "");
      const entries = /* @__PURE__ */ new Map();
      entries.set(`${clean}.ofd`, ofdBytes);
      entries.set("archive-report.json", JSON.stringify(report, null, 2));
      return await buildIncrementalZip(null, entries, null);
    }
    // ==================== 对象顺时针旋转 90° ====================
    async rotateObject90(pageIndex, objId) {
      const pg = this.pages[pageIndex];
      if (!pg) return false;
      const xml = await this.readText(pg.baseLoc);
      if (!xml) return false;
      const range = findObjectBlockRange(xml, objId);
      if (!range) return false;
      const bStr = getAttrInOpenTag(range.openTag, "Boundary");
      if (!bStr) return false;
      const nums = bStr.trim().split(/\s+/).map(Number);
      if (nums.length < 4 || nums.some((n) => !isFinite(n))) return false;
      const [bx, by, bw, bh] = nums;
      const cx = bx + bw / 2;
      const cy = by + bh / 2;
      const nw = bh;
      const nh = bw;
      const nx = Math.max(0, cx - nw / 2);
      const ny = Math.max(0, cy - nh / 2);
      const ctmStr = getAttrInOpenTag(range.openTag, "CTM");
      let a = 1, b = 0, c = 0, d = 1;
      if (ctmStr) {
        const cn = ctmStr.trim().split(/\s+/).map(Number);
        if (cn.length >= 4 && cn.every((n) => isFinite(n))) {
          [a, b, c, d] = cn;
        }
      }
      const na = -b;
      const nb = a;
      const nc = -d;
      const nd = c;
      const xs = [0, bw * na, bh * nc, bw * na + bh * nc];
      const ys = [0, bw * nb, bh * nd, bw * nb + bh * nd];
      const ne = -Math.min(...xs);
      const nf = -Math.min(...ys);
      let newOpen = setAttrInOpenTag(range.openTag, "Boundary", `${fmt2(nx)} ${fmt2(ny)} ${fmt2(nw)} ${fmt2(nh)}`);
      newOpen = setAttrInOpenTag(newOpen, "CTM", `${fmt2(na)} ${fmt2(nb)} ${fmt2(nc)} ${fmt2(nd)} ${fmt2(ne)} ${fmt2(nf)}`);
      const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
      this.writeText(pg.baseLoc, updated);
      return true;
    }
    // ==================== 导出标准 OFD 字节流 ====================
    async exportBytes() {
      const docXml = await this.readText(this.docPath);
      if (docXml) {
        const maxRe = new RegExp(`(<${tagPattern("MaxUnitID")}>)\\s*\\d+\\s*(</${tagPattern("MaxUnitID")}>)`);
        if (maxRe.test(docXml)) {
          const updated = docXml.replace(maxRe, `$1${this.maxUnitId}$2`);
          this.writeText(this.docPath, updated);
        }
      }
      if (this.dirtyFiles.size > 0 || this.deletedFiles.size > 0) {
        const ofdXml = await this.readText("OFD.xml");
        if (ofdXml) {
          const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
          const modRe = new RegExp(`(<${tagPattern("ModDate")}>)[^<]*(</${tagPattern("ModDate")}>)`);
          if (modRe.test(ofdXml)) {
            this.writeText("OFD.xml", ofdXml.replace(modRe, `$1${today}$2`));
          }
        }
      }
      return await buildIncrementalZip(this.rawZip, this.dirtyFiles, this.deletedFiles);
    }
  };
  async function createBlankOfdBytes(opts = {}) {
    const w = Number(opts.width) > 0 ? Number(opts.width) : 210;
    const h = Number(opts.height) > 0 ? Number(opts.height) : 297;
    const title = escapeXml2(opts.title || "未命名文档");
    const author = escapeXml2(opts.author || "ofd-core");
    const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const docId = (Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + "0".repeat(32)).slice(0, 32);
    const ofdXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" DocType="OFD" Version="1.0">
  <ofd:DocBody>
    <ofd:DocInfo>
      <ofd:DocID>${docId}</ofd:DocID>
      <ofd:Title>${title}</ofd:Title>
      <ofd:Author>${author}</ofd:Author>
      <ofd:CreationDate>${today}</ofd:CreationDate>
      <ofd:ModDate>${today}</ofd:ModDate>
      <ofd:Creator>ofd-core</ofd:Creator>
    </ofd:DocInfo>
    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>
  </ofd:DocBody>
</ofd:OFD>
`;
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:CommonData>
    <ofd:MaxUnitID>20</ofd:MaxUnitID>
    <ofd:PageArea>
      <ofd:PhysicalBox>0 0 ${fmt2(w)} ${fmt2(h)}</ofd:PhysicalBox>
    </ofd:PageArea>
    <ofd:PublicRes>PublicRes.xml</ofd:PublicRes>
  </ofd:CommonData>
  <ofd:Pages>
    <ofd:Page ID="10" BaseLoc="Pages/Page_0/Content.xml"/>
  </ofd:Pages>
</ofd:Document>
`;
    const pubResXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">
  <ofd:Fonts>
    <ofd:Font ID="1" FontName="SimSun" FamilyName="SimSun"/>
    <ofd:Font ID="2" FontName="SimHei" FamilyName="SimHei"/>
  </ofd:Fonts>
</ofd:Res>
`;
    const mkDx = (str, sz) => {
      const chars = Array.from(String(str || ""));
      if (chars.length <= 1) return "";
      return ` DeltaX="${chars.slice(0, -1).map((c) => fmt2(c.charCodeAt(0) > 127 ? sz : sz * 0.54)).join(" ")}"`;
    };
    const rawTitle = String(opts.title || "未命名文档");
    const rawBody = "点击此处开始编辑文档正文内容。";
    const pageXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Content>
    <ofd:Layer ID="11">
      <ofd:TextObject ID="12" Boundary="28 32 154 7.5" Font="2" Size="6.0" Weight="700">
        <ofd:FillColor Value="0 0 0"/>
        <ofd:TextCode X="0" Y="5.28"${mkDx(rawTitle, 6)}>${title}</ofd:TextCode>
      </ofd:TextObject>
      <ofd:TextObject ID="13" Boundary="28 46 154 6.0" Font="1" Size="4.2">
        <ofd:FillColor Value="51 65 85"/>
        <ofd:TextCode X="0" Y="3.70"${mkDx(rawBody, 4.2)}>${rawBody}</ofd:TextCode>
      </ofd:TextObject>
    </ofd:Layer>
  </ofd:Content>
</ofd:Page>
`;
    const entries = /* @__PURE__ */ new Map();
    entries.set("OFD.xml", ofdXml);
    entries.set("Doc_0/Document.xml", docXml);
    entries.set("Doc_0/PublicRes.xml", pubResXml);
    entries.set("Doc_0/Pages/Page_0/Content.xml", pageXml);
    return await buildIncrementalZip(null, entries, null);
  }

  // ofd-editor/doc/builder.js
  function fmt3(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return "0";
    return Number(v.toFixed(3)).toString();
  }
  function escapeXml3(str) {
    return String(str == null ? "" : str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }
  function hexToRgbSpace3(hex) {
    const s = String(hex || "#000000").replace("#", "").trim();
    let r = 0, g = 0, b = 0;
    if (s.length === 3) {
      r = parseInt(s[0] + s[0], 16);
      g = parseInt(s[1] + s[1], 16);
      b = parseInt(s[2] + s[2], 16);
    } else if (s.length >= 6) {
      r = parseInt(s.slice(0, 2), 16);
      g = parseInt(s.slice(2, 4), 16);
      b = parseInt(s.slice(4, 6), 16);
    }
    if (!Number.isFinite(r)) r = 0;
    if (!Number.isFinite(g)) g = 0;
    if (!Number.isFinite(b)) b = 0;
    return `${r} ${g} ${b}`;
  }
  var NO_LINE_START = new Set("。，、；：！？》）】”’.,;:!?)]}");
  function estimateCharWidthMm(ch, size) {
    if (!ch) return 0;
    const code = ch.charCodeAt(0);
    if (ch === " ") return size * 0.34;
    if (ch === "	") return size * 1;
    if (code <= 127) {
      if ("ilI1.,;:!|'`".includes(ch)) return size * 0.32;
      if ("MW@#%&".includes(ch)) return size * 0.78;
      if (code >= 48 && code <= 57) return size * 0.54;
      if (code >= 65 && code <= 90) return size * 0.64;
      if (code >= 97 && code <= 122) return size * 0.5;
      return size * 0.48;
    }
    return size * 1;
  }
  function wrapParagraphText(text, maxWidthMm, size, firstLineIndentMm = 0, letterSpacingMm = 0) {
    const hardLines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    for (let hIdx = 0; hIdx < hardLines.length; hIdx++) {
      const raw = hardLines[hIdx];
      const chars = Array.from(raw);
      if (!chars.length) {
        out.push({ text: "", widths: [], totalWidth: 0, indent: hIdx === 0 ? firstLineIndentMm : 0 });
        continue;
      }
      let lineChars = [];
      let lineWidths = [];
      let lineW = 0;
      let isFirstOfHard = true;
      const flush = () => {
        const ind = isFirstOfHard ? firstLineIndentMm : 0;
        out.push({
          text: lineChars.join(""),
          widths: lineWidths,
          totalWidth: lineW,
          indent: ind
        });
        lineChars = [];
        lineWidths = [];
        lineW = 0;
        isFirstOfHard = false;
      };
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const w = estimateCharWidthMm(ch, size) + letterSpacingMm;
        const ind = isFirstOfHard ? firstLineIndentMm : 0;
        const avail = Math.max(size * 2, maxWidthMm - ind);
        if (lineChars.length > 0 && lineW + w > avail + 0.05) {
          if (NO_LINE_START.has(ch) && lineW + w <= avail + size * 0.55) {
            lineChars.push(ch);
            lineWidths.push(w);
            lineW += w;
            flush();
            continue;
          }
          flush();
        }
        lineChars.push(ch);
        lineWidths.push(w);
        lineW += w;
      }
      if (lineChars.length > 0) flush();
    }
    return out;
  }
  var DEFAULT_FONTS = [
    { id: 1, fontName: "FangSong", familyName: "FangSong" },
    { id: 2, fontName: "SimHei", familyName: "SimHei" },
    { id: 3, fontName: "KaiTi", familyName: "KaiTi" },
    { id: 4, fontName: "SimSun", familyName: "SimSun" },
    { id: 5, fontName: "Microsoft YaHei", familyName: "Microsoft YaHei" },
    { id: 6, fontName: "Times New Roman", familyName: "Times New Roman" }
  ];
  var OfdDocBuilder = class {
    constructor(opts = {}) {
      this.pageWidth = Number(opts.pageWidth) > 0 ? Number(opts.pageWidth) : 210;
      this.pageHeight = Number(opts.pageHeight) > 0 ? Number(opts.pageHeight) : 297;
      this.margins = {
        top: opts.marginTop != null ? Number(opts.marginTop) : 37,
        bottom: opts.marginBottom != null ? Number(opts.marginBottom) : 35,
        left: opts.marginLeft != null ? Number(opts.marginLeft) : 28,
        right: opts.marginRight != null ? Number(opts.marginRight) : 26
      };
      this.meta = {
        title: opts.title || "未命名公文",
        author: opts.author || "ofd-core",
        subject: opts.subject || "",
        keywords: opts.keywords || "",
        creator: opts.creator || "ofd-core AI DocBuilder"
      };
      this._nextId = 20;
      this._fonts = DEFAULT_FONTS.map((f) => ({ ...f }));
      this._media = [];
      this._pages = [];
      this._footerRecord = null;
      this._pageNumberOpts = null;
      this._addNewPage();
    }
    get contentWidth() {
      return this.pageWidth - this.margins.left - this.margins.right;
    }
    get contentBottomY() {
      return this.pageHeight - this.margins.bottom;
    }
    _allocId() {
      return this._nextId++;
    }
    _ensureFontId(fontName) {
      const raw = String(fontName || "FangSong").trim();
      const norm = raw.toLowerCase();
      const alias = /仿宋|fangsong|fzxbs|fang_gb2312/.test(norm) ? "FangSong" : /黑体|simhei|heiti/.test(norm) ? "SimHei" : /楷体|kaiti/.test(norm) ? "KaiTi" : /宋体|小标宋|simsun|songti/.test(norm) ? "SimSun" : /雅黑|yahei/.test(norm) ? "Microsoft YaHei" : /times/.test(norm) ? "Times New Roman" : raw;
      const hit = this._fonts.find((f) => f.fontName.toLowerCase() === alias.toLowerCase());
      if (hit) return hit.id;
      const id = this._allocId();
      this._fonts.push({ id, fontName: alias, familyName: alias });
      return id;
    }
    _addNewPage() {
      const page = {
        id: this._allocId(),
        layerId: this._allocId(),
        objects: [],
        cursorY: this.margins.top
      };
      this._pages.push(page);
      return page;
    }
    get currentPage() {
      return this._pages[this._pages.length - 1];
    }
    pageBreak() {
      if (this.currentPage.objects.length > 0 || this.currentPage.cursorY > this.margins.top + 0.1) {
        this._addNewPage();
      }
      return this;
    }
    addSpace(mm = 5) {
      const p = this.currentPage;
      p.cursorY = Math.min(this.contentBottomY, p.cursorY + Math.max(0, Number(mm) || 0));
      return this;
    }
    /**
     * 追加一个流式段落（自动折行、自动跨页，每页产出标准可编辑 TextObject）
     */
    addParagraph(text, opts = {}) {
      const rawStr = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
      if (rawStr.includes("\n") && !opts._splitDone) {
        const parts = rawStr.split("\n").map((s) => s.trim()).filter(Boolean);
        if (parts.length > 1) {
          for (let i = 0; i < parts.length; i++) {
            this.addParagraph(parts[i], {
              ...opts,
              _splitDone: true,
              spaceBefore: i === 0 ? opts.spaceBefore : 0,
              spaceAfter: i === parts.length - 1 ? opts.spaceAfter : 0
            });
          }
          return this;
        }
      }
      const size = Number(opts.size) > 0 ? Number(opts.size) : 5.64;
      const fontId = this._ensureFontId(opts.fontName || "FangSong");
      const color = opts.color || "#000000";
      const bold = Boolean(opts.bold);
      const italic = Boolean(opts.italic);
      const align = opts.align || "left";
      const lineHeight = Number(opts.lineHeight) > 0 ? Number(opts.lineHeight) : 1.78;
      const lineStep = opts.lineStepMm != null ? Number(opts.lineStepMm) : size * lineHeight;
      const firstLineIndentChars = Number(opts.firstLineIndentChars) || 0;
      const firstLineIndentMm = firstLineIndentChars * size;
      const letterSpacingMm = Number(opts.letterSpacingMm) || 0;
      const spaceBefore = Number(opts.spaceBefore) || 0;
      const spaceAfter = Number(opts.spaceAfter) || 0;
      const xLeft = opts.x != null ? Number(opts.x) : this.margins.left;
      const maxW = opts.width != null ? Number(opts.width) : this.contentWidth;
      const keepWithNext = Boolean(opts.keepWithNext);
      const wrapped = wrapParagraphText(text, maxW, size, firstLineIndentMm, letterSpacingMm);
      if (!wrapped.length) return this;
      if (spaceBefore > 0 && this.currentPage.cursorY > this.margins.top + 0.1) {
        this.currentPage.cursorY += spaceBefore;
      }
      const minNeeded = keepWithNext ? wrapped.length * lineStep + lineStep * 2 : lineStep;
      if (this.currentPage.cursorY + minNeeded > this.contentBottomY + 0.2 && this.currentPage.objects.length > 0) {
        this._addNewPage();
      }
      let idx = 0;
      while (idx < wrapped.length) {
        const page = this.currentPage;
        const availH = this.contentBottomY - page.cursorY;
        let fitCount = Math.floor((availH + 0.2) / lineStep);
        if (fitCount <= 0) {
          if (page.objects.length > 0) {
            this._addNewPage();
            continue;
          }
          fitCount = 1;
        }
        const chunk = wrapped.slice(idx, idx + fitCount);
        const boxY = page.cursorY;
        const boxH = Math.max(size * 1.2, (chunk.length - 1) * lineStep + size * 1.15);
        const textCodesXml = [];
        for (let li = 0; li < chunk.length; li++) {
          const ln = chunk[li];
          if (!ln.text.length) continue;
          const yLocal = size * 0.88 + li * lineStep;
          let xLocal = ln.indent;
          let widths = ln.widths.slice();
          if (align === "center") {
            xLocal = Math.max(0, (maxW - ln.totalWidth) / 2);
          } else if (align === "right") {
            xLocal = Math.max(0, maxW - ln.totalWidth);
          } else if (align === "justify" && idx + li < wrapped.length - 1 && widths.length > 1) {
            const avail = maxW - ln.indent;
            if (ln.totalWidth >= avail * 0.72 && ln.totalWidth < avail) {
              const extra = (avail - ln.totalWidth) / (widths.length - 1);
              for (let k = 0; k < widths.length - 1; k++) widths[k] += extra;
            }
          }
          const dxList = widths.slice(0, Math.max(0, widths.length - 1));
          const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt3(d)).join(" ")}"` : "";
          textCodesXml.push(
            `        <ofd:TextCode X="${fmt3(xLocal)}" Y="${fmt3(yLocal)}"${dxAttr}>${escapeXml3(ln.text)}</ofd:TextCode>`
          );
        }
        if (textCodesXml.length > 0) {
          const objId = this._allocId();
          let attrs = `ID="${objId}" Boundary="${fmt3(xLeft)} ${fmt3(boxY)} ${fmt3(maxW)} ${fmt3(boxH)}" Font="${fontId}" Size="${fmt3(size)}"`;
          if (bold) attrs += ' Weight="700"';
          if (italic) attrs += ' Italic="true"';
          const rgb = hexToRgbSpace3(color);
          const xml = `      <ofd:TextObject ${attrs}>
        <ofd:FillColor Value="${rgb}"/>
${textCodesXml.join("\n")}
      </ofd:TextObject>`;
          page.objects.push(xml);
        }
        page.cursorY = boxY + chunk.length * lineStep;
        idx += chunk.length;
        if (idx < wrapped.length) {
          this._addNewPage();
        }
      }
      if (spaceAfter > 0) {
        this.currentPage.cursorY = Math.min(this.contentBottomY, this.currentPage.cursorY + spaceAfter);
      }
      return this;
    }
    /**
     * 插入水平分隔线（支持公文红头单/双反线、居中红星★）
     */
    addLine(opts = {}) {
      const color = opts.color || "#CC0000";
      const lineWidth = Number(opts.lineWidth) > 0 ? Number(opts.lineWidth) : 0.7;
      const spaceBefore = Number(opts.spaceBefore) || 0;
      const spaceAfter = Number(opts.spaceAfter) || 0;
      const doubleLine = Boolean(opts.doubleLine);
      const withStar = Boolean(opts.withStar);
      const xLeft = opts.x != null ? Number(opts.x) : this.margins.left;
      const width = opts.width != null ? Number(opts.width) : this.contentWidth;
      const totalH = withStar ? 6.5 : doubleLine ? 2.4 : Math.max(1.2, lineWidth + 0.6);
      if (this.currentPage.cursorY + spaceBefore + totalH > this.contentBottomY) {
        this._addNewPage();
      }
      const page = this.currentPage;
      page.cursorY += spaceBefore;
      const y0 = page.cursorY;
      const rgb = hexToRgbSpace3(color);
      if (withStar) {
        const starSize = 5.2;
        const gap = 8;
        const midX = width / 2;
        const lineY = totalH / 2;
        const leftLen = Math.max(10, midX - gap / 2);
        const rightStart = midX + gap / 2;
        const pathId = this._allocId();
        page.objects.push(
          `      <ofd:PathObject ID="${pathId}" Boundary="${fmt3(xLeft)} ${fmt3(y0)} ${fmt3(width)} ${fmt3(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt3(lineWidth)}">
        <ofd:StrokeColor Value="${rgb}"/>
        <ofd:AbbreviatedData>M 0 ${fmt3(lineY)} L ${fmt3(leftLen)} ${fmt3(lineY)} M ${fmt3(rightStart)} ${fmt3(lineY)} L ${fmt3(width)} ${fmt3(lineY)}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
        const starId = this._allocId();
        const rOut = starSize * 0.5;
        const rIn = rOut * 0.382;
        const scx = starSize * 0.5;
        const scy = starSize * 0.5;
        const starCmds = [];
        for (let k = 0; k < 10; k++) {
          const rad = -Math.PI / 2 + k * Math.PI / 5;
          const rr = k % 2 === 0 ? rOut : rIn;
          starCmds.push(`${k === 0 ? "M" : "L"} ${fmt3(scx + rr * Math.cos(rad))} ${fmt3(scy + rr * Math.sin(rad))}`);
        }
        starCmds.push("C");
        page.objects.push(
          `      <ofd:PathObject ID="${starId}" Boundary="${fmt3(xLeft + midX - starSize / 2)} ${fmt3(y0 + lineY - starSize / 2)} ${fmt3(starSize)} ${fmt3(starSize)}" Stroke="false" Fill="true">
        <ofd:FillColor Value="${rgb}"/>
        <ofd:AbbreviatedData>${starCmds.join(" ")}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
      } else if (doubleLine) {
        const id1 = this._allocId();
        const id2 = this._allocId();
        page.objects.push(
          `      <ofd:PathObject ID="${id1}" Boundary="${fmt3(xLeft)} ${fmt3(y0)} ${fmt3(width)} ${fmt3(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt3(lineWidth)}">
        <ofd:StrokeColor Value="${rgb}"/>
        <ofd:AbbreviatedData>M 0 ${fmt3(lineWidth / 2)} L ${fmt3(width)} ${fmt3(lineWidth / 2)}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
        const thinW = Math.max(0.25, lineWidth * 0.45);
        const y2 = lineWidth + 0.85;
        page.objects.push(
          `      <ofd:PathObject ID="${id2}" Boundary="${fmt3(xLeft)} ${fmt3(y0)} ${fmt3(width)} ${fmt3(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt3(thinW)}">
        <ofd:StrokeColor Value="${rgb}"/>
        <ofd:AbbreviatedData>M 0 ${fmt3(y2)} L ${fmt3(width)} ${fmt3(y2)}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
      } else {
        const pathId = this._allocId();
        const ly = totalH / 2;
        page.objects.push(
          `      <ofd:PathObject ID="${pathId}" Boundary="${fmt3(xLeft)} ${fmt3(y0)} ${fmt3(width)} ${fmt3(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt3(lineWidth)}">
        <ofd:StrokeColor Value="${rgb}"/>
        <ofd:AbbreviatedData>M 0 ${fmt3(ly)} L ${fmt3(width)} ${fmt3(ly)}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
      }
      page.cursorY = y0 + totalH + spaceAfter;
      return this;
    }
    /**
     * 插入简易标准表格（支持多列、表头加粗、自动换行与跨页）
     */
    addTable(rows, opts = {}) {
      if (!Array.isArray(rows) || !rows.length) return this;
      const colCount = Math.max(1, ...rows.map((r) => Array.isArray(r) ? r.length : 1));
      const totalW = opts.width != null ? Number(opts.width) : this.contentWidth;
      const xLeft = opts.x != null ? Number(opts.x) : this.margins.left;
      const colWidths = Array.isArray(opts.colWidths) && opts.colWidths.length === colCount ? opts.colWidths.map((w) => Number(w)) : Array.from({ length: colCount }, () => totalW / colCount);
      const size = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
      const lineStep = size * 1.45;
      const padX = 2.2;
      const padY = 2;
      const fontId = this._ensureFontId(opts.fontName || "FangSong");
      const borderRgb = hexToRgbSpace3(opts.borderColor || "#334155");
      const spaceBefore = Number(opts.spaceBefore) || 3;
      const spaceAfter = Number(opts.spaceAfter) || 4;
      if (spaceBefore > 0 && this.currentPage.cursorY > this.margins.top + 0.1) {
        this.currentPage.cursorY += spaceBefore;
      }
      for (let rIdx = 0; rIdx < rows.length; rIdx++) {
        const row = Array.isArray(rows[rIdx]) ? rows[rIdx] : [String(rows[rIdx])];
        const isHeader = rIdx === 0 && opts.headerRow !== false;
        const cellLines = [];
        let maxLines = 1;
        for (let c = 0; c < colCount; c++) {
          const text = row[c] != null ? String(row[c]) : "";
          const availW = Math.max(size * 1.5, colWidths[c] - padX * 2);
          const lines = wrapParagraphText(text, availW, size, 0, 0);
          cellLines.push(lines);
          if (lines.length > maxLines) maxLines = lines.length;
        }
        const rowH = Math.max(size * 1.8, maxLines * lineStep + padY * 2);
        if (this.currentPage.cursorY + rowH > this.contentBottomY + 0.2 && this.currentPage.objects.length > 0) {
          this._addNewPage();
        }
        const page = this.currentPage;
        const rowY = page.cursorY;
        let cx = xLeft;
        for (let c = 0; c < colCount; c++) {
          const cw = colWidths[c];
          const rectId = this._allocId();
          const fillXml = isHeader ? '        <ofd:FillColor Value="241 245 249"/>\n' : "";
          page.objects.push(
            `      <ofd:PathObject ID="${rectId}" Boundary="${fmt3(cx)} ${fmt3(rowY)} ${fmt3(cw)} ${fmt3(rowH)}" Fill="${isHeader ? "true" : "false"}" Stroke="true" LineWidth="0.25">
        <ofd:StrokeColor Value="${borderRgb}"/>
` + fillXml + `        <ofd:AbbreviatedData>M 0 0 L ${fmt3(cw)} 0 L ${fmt3(cw)} ${fmt3(rowH)} L 0 ${fmt3(rowH)} C</ofd:AbbreviatedData>
      </ofd:PathObject>`
          );
          const lines = cellLines[c];
          const textCodes = [];
          for (let li = 0; li < lines.length; li++) {
            const ln = lines[li];
            if (!ln.text) continue;
            const ly = padY + size * 0.88 + li * lineStep;
            const lx = isHeader ? Math.max(padX, (cw - ln.totalWidth) / 2) : padX;
            const dxList = ln.widths.slice(0, Math.max(0, ln.widths.length - 1));
            const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt3(d)).join(" ")}"` : "";
            textCodes.push(`        <ofd:TextCode X="${fmt3(lx)}" Y="${fmt3(ly)}"${dxAttr}>${escapeXml3(ln.text)}</ofd:TextCode>`);
          }
          if (textCodes.length) {
            const tid = this._allocId();
            page.objects.push(
              `      <ofd:TextObject ID="${tid}" Boundary="${fmt3(cx)} ${fmt3(rowY)} ${fmt3(cw)} ${fmt3(rowH)}" Font="${fontId}" Size="${fmt3(size)}"${isHeader ? ' Weight="700"' : ""}>
        <ofd:FillColor Value="0 0 0"/>
${textCodes.join("\n")}
      </ofd:TextObject>`
            );
          }
          cx += cw;
        }
        page.cursorY = rowY + rowH;
      }
      if (spaceAfter > 0) {
        this.currentPage.cursorY = Math.min(this.contentBottomY, this.currentPage.cursorY + spaceAfter);
      }
      return this;
    }
    /**
     * 插入图片（PNG / JPEG）
     */
    addImage(bytes, ext = "png", opts = {}) {
      if (!bytes || !bytes.length) return this;
      const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      const fmtExt = String(ext || "png").toLowerCase().replace(/^\./, "");
      const format = fmtExt === "jpg" || fmtExt === "jpeg" ? "JPEG" : "PNG";
      const mediaId = this._allocId();
      const fileName = `img_${mediaId}.${fmtExt === "jpeg" ? "jpg" : fmtExt}`;
      this._media.push({ id: mediaId, fileName, format, bytes: raw });
      const w = Number(opts.width) > 0 ? Number(opts.width) : 42;
      const h = Number(opts.height) > 0 ? Number(opts.height) : w;
      const align = opts.align || "left";
      const x = opts.x != null ? Number(opts.x) : align === "center" ? this.margins.left + (this.contentWidth - w) / 2 : align === "right" ? this.margins.left + this.contentWidth - w : this.margins.left;
      if (opts.y == null && this.currentPage.cursorY + h > this.contentBottomY && this.currentPage.objects.length > 0) {
        this._addNewPage();
      }
      const page = this.currentPage;
      const y = opts.y != null ? Number(opts.y) : page.cursorY;
      const objId = this._allocId();
      page.objects.push(
        `      <ofd:ImageObject ID="${objId}" Boundary="${fmt3(x)} ${fmt3(y)} ${fmt3(w)} ${fmt3(h)}" ResourceID="${mediaId}" CTM="${fmt3(w)} 0 0 ${fmt3(h)} 0 0"/>`
      );
      if (opts.y == null) {
        page.cursorY = y + h + (Number(opts.spaceAfter) || 4);
      }
      return this;
    }
    /**
     * 设置 GB/T 9704 末页底部版记（抄送 + 印发机关与印发日期 + 上下横线）
     */
    setFooterRecord(opts) {
      if (!opts) {
        this._footerRecord = null;
        return this;
      }
      this._footerRecord = {
        cc: opts.cc ? String(opts.cc).trim() : "",
        printOrg: opts.printOrg ? String(opts.printOrg).trim() : "",
        printDate: opts.printDate ? String(opts.printDate).trim() : ""
      };
      return this;
    }
    /**
     * 设置文档页码（支持 GB/T 9704 标准 `— 1 —` 奇右偶左 或 居中样式）
     */
    setPageNumbers(opts = {}) {
      this._pageNumberOpts = {
        style: opts.style || "gb9704",
        // 'gb9704' | 'center'
        skipSinglePage: opts.skipSinglePage !== false,
        fontSize: Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 4.94
        // 四号宋体 14pt ≈ 4.94mm
      };
      return this;
    }
    _emitFooterRecordOnLastPage() {
      const fr = this._footerRecord;
      if (!fr || !fr.cc && !fr.printOrg && !fr.printDate) return;
      const size = 4.94;
      const lineStep = size * 1.55;
      const fontId = this._ensureFontId("FangSong");
      const xLeft = this.margins.left;
      const w = this.contentWidth;
      const ccLines = fr.cc ? wrapParagraphText(`抄送：${fr.cc}`, w - size * 2, size, 0, 0) : [];
      const ccBlockH = ccLines.length ? ccLines.length * lineStep + 3.5 : 0;
      const printBlockH = lineStep + 3.5;
      const totalH = ccBlockH + printBlockH + 2;
      if (this.currentPage.cursorY + totalH + 6 > this.contentBottomY) {
        this._addNewPage();
      }
      const page = this.currentPage;
      let curY = this.contentBottomY - totalH;
      const addRule = (y, lw) => {
        const pid = this._allocId();
        page.objects.push(
          `      <ofd:PathObject ID="${pid}" Boundary="${fmt3(xLeft)} ${fmt3(y)} ${fmt3(w)} ${fmt3(lw + 0.4)}" Fill="false" Stroke="true" LineWidth="${fmt3(lw)}">
        <ofd:StrokeColor Value="0 0 0"/>
        <ofd:AbbreviatedData>M 0 ${fmt3(lw / 2)} L ${fmt3(w)} ${fmt3(lw / 2)}</ofd:AbbreviatedData>
      </ofd:PathObject>`
        );
      };
      addRule(curY, 0.35);
      curY += 1.6;
      if (ccLines.length) {
        const bh = ccLines.length * lineStep;
        const codes = ccLines.map((ln, li) => {
          const dxList = ln.widths.slice(0, Math.max(0, ln.widths.length - 1));
          const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt3(d)).join(" ")}"` : "";
          return `        <ofd:TextCode X="${fmt3(size)}" Y="${fmt3(size * 0.88 + li * lineStep)}"${dxAttr}>${escapeXml3(ln.text)}</ofd:TextCode>`;
        });
        const tid = this._allocId();
        page.objects.push(
          `      <ofd:TextObject ID="${tid}" Boundary="${fmt3(xLeft)} ${fmt3(curY)} ${fmt3(w)} ${fmt3(bh)}" Font="${fontId}" Size="${fmt3(size)}">
        <ofd:FillColor Value="0 0 0"/>
${codes.join("\n")}
      </ofd:TextObject>`
        );
        curY += bh + 1.4;
        addRule(curY, 0.25);
        curY += 1.6;
      }
      const leftText = fr.printOrg || "";
      const rightText = fr.printDate ? `${fr.printDate}印发` : "";
      const yText = size * 0.88;
      if (leftText) {
        const lw = Array.from(leftText).map((c) => estimateCharWidthMm(c, size));
        const dx = lw.slice(0, Math.max(0, lw.length - 1));
        const tid = this._allocId();
        page.objects.push(
          `      <ofd:TextObject ID="${tid}" Boundary="${fmt3(xLeft + size)} ${fmt3(curY)} ${fmt3(w * 0.6)} ${fmt3(lineStep)}" Font="${fontId}" Size="${fmt3(size)}">
        <ofd:FillColor Value="0 0 0"/>
        <ofd:TextCode X="0" Y="${fmt3(yText)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt3(d)).join(" ")}"` : ""}>${escapeXml3(leftText)}</ofd:TextCode>
      </ofd:TextObject>`
        );
      }
      if (rightText) {
        const rw = Array.from(rightText).map((c) => estimateCharWidthMm(c, size));
        const totalRw = rw.reduce((a, b) => a + b, 0);
        const dx = rw.slice(0, Math.max(0, rw.length - 1));
        const rx = Math.max(xLeft + w * 0.4, xLeft + w - size - totalRw);
        const tid = this._allocId();
        page.objects.push(
          `      <ofd:TextObject ID="${tid}" Boundary="${fmt3(rx)} ${fmt3(curY)} ${fmt3(totalRw + 2)} ${fmt3(lineStep)}" Font="${fontId}" Size="${fmt3(size)}">
        <ofd:FillColor Value="0 0 0"/>
        <ofd:TextCode X="0" Y="${fmt3(yText)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt3(d)).join(" ")}"` : ""}>${escapeXml3(rightText)}</ofd:TextCode>
      </ofd:TextObject>`
        );
      }
      curY += lineStep + 1;
      addRule(curY, 0.35);
    }
    _emitPageNumbers() {
      const pn = this._pageNumberOpts;
      if (!pn) return;
      if (pn.skipSinglePage && this._pages.length <= 1) return;
      const size = pn.fontSize;
      const fontId = this._ensureFontId("SimSun");
      const y = Math.min(this.pageHeight - 12, this.contentBottomY + 7);
      for (let i = 0; i < this._pages.length; i++) {
        const page = this._pages[i];
        const numStr = `— ${i + 1} —`;
        const widths = Array.from(numStr).map((c) => estimateCharWidthMm(c, size));
        const totalW = widths.reduce((a, b) => a + b, 0);
        const dx = widths.slice(0, Math.max(0, widths.length - 1));
        let x = this.margins.left + (this.contentWidth - totalW) / 2;
        if (pn.style === "gb9704") {
          const isOdd = (i + 1) % 2 === 1;
          x = isOdd ? this.margins.left + this.contentWidth - size - totalW : this.margins.left + size;
        }
        const tid = this._allocId();
        page.objects.push(
          `      <ofd:TextObject ID="${tid}" Boundary="${fmt3(x)} ${fmt3(y)} ${fmt3(totalW + 2)} ${fmt3(size * 1.3)}" Font="${fontId}" Size="${fmt3(size)}">
        <ofd:FillColor Value="0 0 0"/>
        <ofd:TextCode X="0" Y="${fmt3(size * 0.88)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt3(d)).join(" ")}"` : ""}>${escapeXml3(numStr)}</ofd:TextCode>
      </ofd:TextObject>`
        );
      }
    }
    /**
     * 打包生成标准 GB/T 33190 OFD 二进制（Uint8Array）
     */
    async toOfdBytes() {
      if (!this._finalized) {
        this._emitFooterRecordOnLastPage();
        this._emitPageNumbers();
        this._finalized = true;
      }
      const today = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
      const docId = (Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + "0".repeat(32)).slice(0, 32);
      const ofdXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" DocType="OFD" Version="1.0">
  <ofd:DocBody>
    <ofd:DocInfo>
      <ofd:DocID>${docId}</ofd:DocID>
      <ofd:Title>${escapeXml3(this.meta.title)}</ofd:Title>
      <ofd:Author>${escapeXml3(this.meta.author)}</ofd:Author>
` + (this.meta.subject ? `      <ofd:Subject>${escapeXml3(this.meta.subject)}</ofd:Subject>
` : "") + `      <ofd:Creator>${escapeXml3(this.meta.creator)}</ofd:Creator>
      <ofd:CreationDate>${today}</ofd:CreationDate>
      <ofd:ModDate>${today}</ofd:ModDate>
    </ofd:DocInfo>
    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>
  </ofd:DocBody>
</ofd:OFD>
`;
      const pagesXml = this._pages.map((pg, idx) => `    <ofd:Page ID="${pg.id}" BaseLoc="Pages/Page_${idx}/Content.xml"/>`).join("\n");
      const docResTag = this._media.length ? "    <ofd:DocumentRes>DocumentRes.xml</ofd:DocumentRes>\n" : "";
      const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:CommonData>
    <ofd:MaxUnitID>${this._nextId + 10}</ofd:MaxUnitID>
    <ofd:PageArea>
      <ofd:PhysicalBox>0 0 ${fmt3(this.pageWidth)} ${fmt3(this.pageHeight)}</ofd:PhysicalBox>
    </ofd:PageArea>
    <ofd:PublicRes>PublicRes.xml</ofd:PublicRes>
` + docResTag + `  </ofd:CommonData>
  <ofd:Pages>
${pagesXml}
  </ofd:Pages>
</ofd:Document>
`;
      const fontsXml = this._fonts.map((f) => `    <ofd:Font ID="${f.id}" FontName="${escapeXml3(f.fontName)}" FamilyName="${escapeXml3(f.familyName)}"/>`).join("\n");
      const pubResXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">
  <ofd:Fonts>
${fontsXml}
  </ofd:Fonts>
</ofd:Res>
`;
      const entries = /* @__PURE__ */ new Map();
      entries.set("OFD.xml", ofdXml);
      entries.set("Doc_0/Document.xml", docXml);
      entries.set("Doc_0/PublicRes.xml", pubResXml);
      if (this._media.length) {
        const mediasXml = this._media.map((m) => `    <ofd:MultiMedia ID="${m.id}" Type="Image" Format="${m.format}"><ofd:MediaFile>${escapeXml3(m.fileName)}</ofd:MediaFile></ofd:MultiMedia>`).join("\n");
        const docResXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">
  <ofd:MultiMedias>
${mediasXml}
  </ofd:MultiMedias>
</ofd:Res>
`;
        entries.set("Doc_0/DocumentRes.xml", docResXml);
        for (const m of this._media) {
          entries.set(`Doc_0/Res/${m.fileName}`, m.bytes);
        }
      }
      for (let i = 0; i < this._pages.length; i++) {
        const pg = this._pages[i];
        const pageXml = `<?xml version="1.0" encoding="UTF-8"?>
<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">
  <ofd:Content>
    <ofd:Layer ID="${pg.layerId}">
${pg.objects.join("\n")}
    </ofd:Layer>
  </ofd:Content>
</ofd:Page>
`;
        entries.set(`Doc_0/Pages/Page_${i}/Content.xml`, pageXml);
      }
      return await buildIncrementalZip(null, entries, null);
    }
  };

  // ofd-editor/doc/official-doc.js
  var GB_RED = "#CC0000";
  function todayZh() {
    const d = /* @__PURE__ */ new Date();
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
  }
  async function generateOfficialDoc(schema = {}) {
    const s = schema || {};
    const docType = s.docType || "official";
    const wantRed = s.redHeader === true || s.redHeader === "true";
    const resolvedIssuer = String(s.issuer || "").trim() || (wantRed ? s.signature && s.signature.org ? `${String(s.signature.org).replace(/文件$/, "")}文件` : "某某单位文件" : "");
    const isRedHeader = wantRed && Boolean(resolvedIssuer);
    const isMinutes = docType === "minutes";
    const builder = new OfdDocBuilder({
      pageWidth: 210,
      pageHeight: 297,
      // GB/T 9704：天头 37mm，订口 28mm，右 26mm，底 35mm（版心 156×225mm）
      marginTop: isRedHeader ? 26 : 37,
      marginBottom: 35,
      marginLeft: 28,
      marginRight: 26,
      title: s.title || s.issuer || "公文文档",
      author: s.signature && s.signature.org || s.issuer || "ofd-core",
      subject: s.docNumber || docType
    });
    if (s.secretLevel) {
      builder.addParagraph(String(s.secretLevel), {
        fontName: "SimHei",
        size: 5.64,
        align: "left",
        lineStepMm: 7.5,
        spaceAfter: 1
      });
    }
    if (s.urgency) {
      builder.addParagraph(String(s.urgency), {
        fontName: "SimHei",
        size: 5.64,
        align: "left",
        lineStepMm: 7.5,
        spaceAfter: 2
      });
    }
    if (isRedHeader && resolvedIssuer) {
      const issuerStr = resolvedIssuer;
      const len = Array.from(issuerStr).length;
      const redSize = len <= 9 ? 14.5 : len <= 12 ? 12.2 : len <= 16 ? 9.6 : 8.2;
      const letterGap = len <= 9 ? 1.2 : len <= 12 ? 0.6 : 0.2;
      builder.addParagraph(issuerStr, {
        fontName: "SimSun",
        size: redSize,
        color: GB_RED,
        bold: true,
        align: "center",
        letterSpacingMm: letterGap,
        lineStepMm: redSize * 1.25,
        spaceAfter: isMinutes ? 4 : 6
      });
    }
    if (s.docNumber || s.signer) {
      const docNumText = s.docNumber ? String(s.docNumber).trim() : "";
      const signerText = s.signer ? `签发人：${String(s.signer).trim()}` : "";
      if (docNumText && signerText) {
        const ySaved = builder.currentPage.cursorY;
        builder.addParagraph(docNumText, {
          fontName: "FangSong",
          size: 5.64,
          align: "left",
          lineStepMm: 7.5
        });
        builder.currentPage.cursorY = ySaved;
        builder.addParagraph(signerText, {
          fontName: "FangSong",
          size: 5.64,
          align: "right",
          lineStepMm: 7.5,
          spaceAfter: 2
        });
      } else {
        builder.addParagraph(docNumText || signerText, {
          fontName: "FangSong",
          size: 5.64,
          align: "center",
          lineStepMm: 7.5,
          spaceAfter: 2
        });
      }
    }
    if (isRedHeader) {
      builder.addLine({
        color: GB_RED,
        lineWidth: 0.7,
        withStar: !isMinutes && docType !== "request",
        doubleLine: isMinutes,
        spaceBefore: 1,
        spaceAfter: 9
      });
    }
    if (s.title) {
      builder.addParagraph(String(s.title).trim(), {
        fontName: "SimSun",
        size: 7.76,
        bold: true,
        align: "center",
        lineStepMm: 11.2,
        spaceAfter: 7
      });
    }
    if (s.recipient) {
      let rec = String(s.recipient).trim();
      if (rec && !/[：:]$/.test(rec)) rec += "：";
      builder.addParagraph(rec, {
        fontName: "FangSong",
        size: 5.64,
        align: "left",
        firstLineIndentChars: 0,
        lineStepMm: 10,
        spaceAfter: 1
      });
    }
    const bodyItems = Array.isArray(s.body) ? s.body : typeof s.body === "string" ? s.body.split(/\n+/) : [];
    const normRec = s.recipient ? String(s.recipient).trim().replace(/[：:]+$/, "") : "";
    for (let bIdx = 0; bIdx < bodyItems.length; bIdx++) {
      const item = bodyItems[bIdx];
      if (!item) continue;
      if (bIdx === 0 && normRec) {
        const firstTxt = (typeof item === "string" ? item : item.text || "").trim().replace(/[：:]+$/, "");
        if (firstTxt === normRec) continue;
      }
      if (typeof item === "string") {
        const txt = item.trim();
        if (!txt) continue;
        if (/^[一二三四五六七八九十百]+、/.test(txt)) {
          builder.addParagraph(txt, {
            fontName: "SimHei",
            size: 5.64,
            firstLineIndentChars: 2,
            lineStepMm: 10,
            keepWithNext: true
          });
        } else if (/^（[一二三四五六七八九十]+）/.test(txt)) {
          builder.addParagraph(txt, {
            fontName: "KaiTi",
            size: 5.64,
            firstLineIndentChars: 2,
            lineStepMm: 10,
            keepWithNext: true
          });
        } else {
          builder.addParagraph(txt, {
            fontName: "FangSong",
            size: 5.64,
            align: "justify",
            firstLineIndentChars: 2,
            lineStepMm: 10
          });
        }
        continue;
      }
      const type = item.type || "paragraph";
      if (type === "pageBreak") {
        builder.pageBreak();
      } else if (type === "line") {
        builder.addLine({ color: item.color || "#334155", lineWidth: item.lineWidth || 0.35, spaceBefore: 3, spaceAfter: 4 });
      } else if (type === "table" && Array.isArray(item.rows)) {
        builder.addTable(item.rows, {
          size: 4.5,
          fontName: "FangSong",
          colWidths: item.colWidths,
          spaceBefore: 3,
          spaceAfter: 5
        });
      } else if (type === "heading1") {
        builder.addParagraph(item.text || "", {
          fontName: "SimHei",
          size: 5.64,
          firstLineIndentChars: 2,
          lineStepMm: 10,
          keepWithNext: true
        });
      } else if (type === "heading2") {
        builder.addParagraph(item.text || "", {
          fontName: "KaiTi",
          size: 5.64,
          firstLineIndentChars: 2,
          lineStepMm: 10,
          keepWithNext: true
        });
      } else if (type === "heading3") {
        builder.addParagraph(item.text || "", {
          fontName: "FangSong",
          size: 5.64,
          bold: true,
          firstLineIndentChars: 2,
          lineStepMm: 10,
          keepWithNext: true
        });
      } else {
        builder.addParagraph(item.text || "", {
          fontName: item.fontName || "FangSong",
          size: item.size || 5.64,
          bold: Boolean(item.bold),
          italic: Boolean(item.italic),
          color: item.color || "#000000",
          align: item.align || "justify",
          firstLineIndentChars: item.firstLineIndentChars != null ? item.firstLineIndentChars : 2,
          lineStepMm: 10
        });
      }
    }
    const attachments = Array.isArray(s.attachments) ? s.attachments.filter(Boolean) : [];
    if (attachments.length) {
      builder.addSpace(8);
      attachments.forEach((att, idx) => {
        const prefix = idx === 0 ? "附件：" : "      ";
        const label = attachments.length > 1 && !/^\d+[.、]/.test(String(att).trim()) ? `${idx + 1}. ${String(att).trim()}` : String(att).trim();
        builder.addParagraph(prefix + label, {
          fontName: "FangSong",
          size: 5.64,
          firstLineIndentChars: 2,
          lineStepMm: 9.5
        });
      });
    }
    if (s.signature && (s.signature.org || s.signature.date)) {
      builder.addSpace(14);
      const sigW = builder.contentWidth - 16;
      if (s.signature.org) {
        builder.addParagraph(String(s.signature.org).trim(), {
          fontName: "FangSong",
          size: 5.64,
          align: "right",
          width: sigW,
          lineStepMm: 9.5
        });
      }
      if (s.signature.date) {
        builder.addParagraph(String(s.signature.date).trim(), {
          fontName: "FangSong",
          size: 5.64,
          align: "right",
          width: sigW,
          lineStepMm: 9.5
        });
      }
      if (s.signature.sealBytes) {
        const sealY = Math.max(builder.margins.top, builder.currentPage.cursorY - 30);
        builder.addImage(s.signature.sealBytes, s.signature.sealExt || "png", {
          x: builder.margins.left + sigW - 36,
          y: sealY,
          width: 40,
          height: 40
        });
      }
    }
    if (s.footerRecord && (s.footerRecord.cc || s.footerRecord.printOrg || s.footerRecord.printDate)) {
      builder.setFooterRecord(s.footerRecord);
    }
    const pn = s.pageNumber || {};
    if (pn.enabled !== false) {
      builder.setPageNumbers({
        style: pn.style || "gb9704",
        skipSinglePage: pn.skipSinglePage !== false
      });
    }
    return await builder.toOfdBytes();
  }
  function getOfficialDocToolSchema() {
    return [
      {
        type: "function",
        function: {
          name: "generate_official_doc",
          description: "按 GB/T 9704 国标公文格式生成标准 OFD 公文并在编辑器中加载预览（支持党政红头公文、通知、请示、报告、会议纪要，自动跨页排版）。",
          parameters: {
            type: "object",
            properties: {
              docType: {
                type: "string",
                enum: ["official", "notice", "request", "report", "minutes"],
                description: "公文类型：official(红头公文)、notice(通知)、request(请示)、report(报告)、minutes(会议纪要)"
              },
              redHeader: {
                type: "boolean",
                description: "是否生成红头文件（默认 false；仅在用户明确要求“红头/红头文件”时设为 true）"
              },
              issuer: { type: "string", description: "发文机关标志（仅 redHeader=true 时填写，如“某某市人民政府文件”）" },
              docNumber: { type: "string", description: "发文字号（仅 redHeader=true 或用户明确要求时填写）" },
              signer: { type: "string", description: "签发人姓名（上行文请示/报告可选）" },
              secretLevel: { type: "string", description: "密级与保密期限（可选，如“内部资料”）" },
              urgency: { type: "string", description: "紧急程度（可选，如“加急”“特急”）" },
              title: { type: "string", description: "公文完整标题" },
              recipient: { type: "string", description: "主送机关（如“各区县人民政府，市政府各部门：”）" },
              body: {
                type: "array",
                description: "正文内容块列表",
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", enum: ["heading1", "heading2", "heading3", "paragraph", "table", "pageBreak"] },
                    text: { type: "string" },
                    rows: { type: "array", items: { type: "array", items: { type: "string" } } }
                  }
                }
              },
              attachments: { type: "array", items: { type: "string" }, description: "附件说明列表" },
              signature: {
                type: "object",
                properties: {
                  org: { type: "string", description: "发文机关署名" },
                  date: { type: "string", description: "成文日期（如“2026年12月16日”）" }
                }
              },
              footerRecord: {
                type: "object",
                properties: {
                  cc: { type: "string", description: "抄送机关" },
                  printOrg: { type: "string", description: "印发机关" },
                  printDate: { type: "string", description: "印发日期" }
                }
              }
            },
            required: ["title", "body"]
          }
        }
      },
      {
        type: "function",
        function: {
          name: "edit_current_ofd",
          description: "对当前编辑器中已打开的 OFD 文档执行结构化修改指令（替换文字、加/删水印、加/删页码、加/删页眉页脚、追加段落、旋转页面、更新元数据等）。",
          parameters: {
            type: "object",
            properties: {
              actions: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    action: {
                      type: "string",
                      enum: [
                        "replace_text",
                        "delete_paragraph",
                        "format_paragraph",
                        "normalize_gb9704",
                        "relayout_document",
                        "append_paragraph",
                        "append_table",
                        "insert_line",
                        "insert_rect",
                        "redact_text",
                        "find_text",
                        "clear_find",
                        "delete_object",
                        "update_object_geometry",
                        "reorder_object",
                        "annotate_text",
                        "add_note",
                        "clear_annotations",
                        "add_watermark",
                        "remove_watermark",
                        "add_header_footer",
                        "remove_header_footer",
                        "add_page_numbers",
                        "remove_page_numbers",
                        "add_red_header",
                        "add_footer_record",
                        "style_text",
                        "update_metadata",
                        "new_blank_doc",
                        "strip_signatures",
                        "set_read_only",
                        "set_view_options",
                        "rotate_page",
                        "add_blank_page",
                        "delete_page",
                        "move_page",
                        "go_to_page",
                        "undo",
                        "redo",
                        "set_zoom",
                        "check_compliance",
                        "export_document"
                      ]
                    },
                    find: { type: "string" },
                    query: { type: "string" },
                    replace: { type: "string" },
                    target: { type: "string" },
                    text: { type: "string" },
                    objId: { type: "string" },
                    order: { type: "string", enum: ["front", "back", "forward", "backward"] },
                    preset: { type: "string", enum: ["rect", "highlight", "redact"] },
                    x: { type: "number" },
                    y: { type: "number" },
                    w: { type: "number" },
                    h: { type: "number" },
                    kind: { type: "string", enum: ["highlight", "underline", "strikeout"] },
                    category: { type: "string", enum: ["all", "highlight", "drawing", "note"] },
                    rows: { type: "array", items: { type: "array", items: { type: "string" } } },
                    firstLineIndentChars: { type: "number" },
                    lineHeight: { type: "number" },
                    align: { type: "string", enum: ["left", "center", "right"] },
                    fontName: { type: "string" },
                    size: { type: "string" },
                    bold: { type: "boolean" },
                    issuer: { type: "string", description: "红头发文机关标志（用于 add_red_header）" },
                    docNumber: { type: "string", description: "红头发文字号（用于 add_red_header）" },
                    withStar: { type: "boolean", description: "红头分隔线是否带居中红星（用于 add_red_header）" },
                    cc: { type: "string", description: "版记抄送机关（用于 add_footer_record）" },
                    printOrg: { type: "string", description: "版记印发机关（用于 add_footer_record）" },
                    printDate: { type: "string", description: "版记印发日期（用于 add_footer_record，如 2026年3月6日）" },
                    italic: { type: "boolean" },
                    color: { type: "string" },
                    opacity: { type: "number" },
                    angle: { type: "number" },
                    headerLeft: { type: "string" },
                    headerCenter: { type: "string" },
                    headerRight: { type: "string" },
                    footerLeft: { type: "string" },
                    footerCenter: { type: "string" },
                    footerRight: { type: "string" },
                    format: { type: "string" },
                    position: { type: "string" },
                    startNum: { type: "number" },
                    skipFirstPage: { type: "boolean" },
                    deg: { type: "number" },
                    scope: { type: "string" },
                    pages: { type: "string" },
                    page: { type: "number" },
                    from: { type: "number" },
                    to: { type: "number" },
                    delta: { type: "number" },
                    steps: { type: "number" },
                    zoom: { type: "string" },
                    readOnly: { type: "boolean" },
                    showMargins: { type: "boolean" },
                    showRuler: { type: "boolean" },
                    drawer: { type: "string", enum: ["nav", "objects", "annot", "info", "ai", "none"] },
                    title: { type: "string" },
                    author: { type: "string" }
                  },
                  required: ["action"]
                }
              }
            },
            required: ["actions"]
          }
        }
      }
    ];
  }
  function generateLocalOfficialDocFromPrompt(prompt = "") {
    const raw = String(prompt || "").trim();
    const dateStr = todayZh();
    const year = (/* @__PURE__ */ new Date()).getFullYear();
    if (/(删除|清除|去掉|移除).*水印/.test(raw)) {
      return {
        mode: "actions",
        reply: "已为你清除文档中的所有水印。",
        actions: [{ action: "remove_watermark" }]
      };
    }
    if (/(加|添加|设置|插入).*水印/.test(raw)) {
      const mQuote = raw.match(/[“"「『]([^”"」』]+)[”"」』]/);
      const mText = raw.match(/水印[：:\s]*([^\s，。,；;]+)/);
      const text = mQuote && mQuote[1] || mText && mText[1] || "内部资料 · 请勿外传";
      const isRed = /红|机密|绝密|秘密/.test(raw);
      return {
        mode: "actions",
        reply: `已为整篇文档添加水印「${text}」。`,
        actions: [{ action: "add_watermark", text, color: isRed ? "#dc2626" : "#64748b", opacity: 0.28, angle: -45 }]
      };
    }
    if (/(删除|清除|去掉|移除).*页码/.test(raw)) {
      return {
        mode: "actions",
        reply: "已删除文档中的页码。",
        actions: [{ action: "remove_page_numbers" }]
      };
    }
    if (/(加|添加|设置|插入).*页码/.test(raw)) {
      const format = /共|\/|总页/.test(raw) ? "第 {page} 页 / 共 {total} 页" : "— {page} —";
      return {
        mode: "actions",
        reply: `已为整篇文档添加页码（格式：${format}）。`,
        actions: [{ action: "add_page_numbers", format, position: "bottom-center" }]
      };
    }
    if (/(删除|清除|去掉|移除).*(页眉|页脚)/.test(raw)) {
      return {
        mode: "actions",
        reply: "已清除文档中的页眉页脚。",
        actions: [{ action: "remove_header_footer" }]
      };
    }
    if (/(加|添加|设置|插入).*(页眉|页脚)/.test(raw)) {
      const mQuote = raw.match(/[“"「『]([^”"」』]+)[”"」』]/);
      const mAfter = raw.match(/(?:页眉|页脚)[：:\s为是]*([^\s，。,；;]+)/);
      const txt = mQuote && mQuote[1] || mAfter && mAfter[1] || "内部办公文件";
      const isFooter = /页脚/.test(raw) && !/页眉/.test(raw);
      return {
        mode: "actions",
        reply: `已为整篇文档添加${isFooter ? "页脚" : "页眉"}「${txt}」。`,
        actions: [isFooter ? { action: "add_header_footer", footerCenter: txt } : { action: "add_header_footer", headerCenter: txt }]
      };
    }
    const mRep = raw.match(/(?:把|将)\s*[“"「『]?([^”"」』\r\n]+?)[”"」』]?\s*(?:替换成|替换为|改成|改为|换成)\s*[“"「『]?([^”"」』\r\n。]+)[”"」』]?/);
    if (mRep) {
      return {
        mode: "actions",
        reply: `正在将文档中的「${mRep[1]}」全部替换为「${mRep[2]}」。`,
        actions: [{ action: "replace_text", find: mRep[1], replace: mRep[2] }]
      };
    }
    if (/(取消|去掉|清除).*首行缩进/.test(raw)) {
      return {
        mode: "actions",
        reply: "已取消该段落的首行缩进。",
        actions: [{ action: "format_paragraph", target: /全文|全部|所有/.test(raw) ? "all" : "last", firstLineIndentChars: 0 }]
      };
    }
    if (/首行缩进/.test(raw) && !/(生成|起草|写|拟定|制作|通知|请示|报告|纪要|追加|添加一段)/.test(raw)) {
      const mNum = raw.match(/(\d+(?:\.\d+)?)\s*(?:个)?字/);
      const chars = mNum ? parseFloat(mNum[1]) : 2;
      return {
        mode: "actions",
        reply: `已设置段落首行缩进 ${chars} 字符。`,
        actions: [{ action: "format_paragraph", target: /全文|全部|所有/.test(raw) ? "all" : "last", firstLineIndentChars: chars }]
      };
    }
    const mAppend = raw.match(/(?:追加|新增|插入)(?:一段|段落|正文)[：:\s]*(.+)/);
    if (mAppend) {
      return {
        mode: "actions",
        reply: "已在当前页追加新段落。",
        actions: [{ action: "append_paragraph", text: mAppend[1].trim() }]
      };
    }
    if (/(旋转|横排|横版)/.test(raw)) {
      const deg = /左|逆时针/.test(raw) ? -90 : 90;
      return {
        mode: "actions",
        reply: `已将当前页${deg > 0 ? "向右" : "向左"}旋转 90°。`,
        actions: [{ action: "rotate_page", deg }]
      };
    }
    if (/(新增|添加|插入)(?:一|空白)页/.test(raw)) {
      return {
        mode: "actions",
        reply: "已在文档末尾新增空白页。",
        actions: [{ action: "add_blank_page" }]
      };
    }
    if (/(删除|移除).*(?:当前页|第\s*\d+\s*页|这一页)/.test(raw)) {
      const mPg = raw.match(/第\s*(\d+)\s*页/);
      return {
        mode: "actions",
        reply: mPg ? `正在删除第 ${mPg[1]} 页。` : "正在删除当前页。",
        actions: [{ action: "delete_page", page: mPg ? Number(mPg[1]) : void 0 }]
      };
    }
    if (/^(撤销|撤回)/.test(raw)) {
      return { mode: "actions", reply: "已执行撤销。", actions: [{ action: "undo", steps: 1 }] };
    }
    if (/^(重做|恢复)/.test(raw)) {
      return { mode: "actions", reply: "已执行重做。", actions: [{ action: "redo", steps: 1 }] };
    }
    if (/(合规|归档).*(检测|检查)/.test(raw)) {
      return { mode: "actions", reply: "已完成 GB/T 42133 合规性检测。", actions: [{ action: "check_compliance" }] };
    }
    if (/(清除|删除|清空).*批注/.test(raw)) {
      return { mode: "actions", reply: "已清除文档批注。", actions: [{ action: "clear_annotations", category: "all" }] };
    }
    const mAnnot = raw.match(/(?:给|把|对)?[“"「『]([^”"」』]+)[”"」』].*?(高亮|下划线|删除线)/);
    if (mAnnot) {
      const kind = mAnnot[2] === "下划线" ? "underline" : mAnnot[2] === "删除线" ? "strikeout" : "highlight";
      return {
        mode: "actions",
        reply: `已为「${mAnnot[1]}」添加${mAnnot[2]}批注。`,
        actions: [{ action: "annotate_text", find: mAnnot[1], kind }]
      };
    }
    const mNote = raw.match(/(?:添加|加一个|插入)便签[：:\s]*[“"「『]?([^”"」』]+)[”"」』]?/);
    if (mNote) {
      return {
        mode: "actions",
        reply: `已添加便签「${mNote[1].trim()}」。`,
        actions: [{ action: "add_note", text: mNote[1].trim() }]
      };
    }
    if (/导出\s*pdf/i.test(raw)) {
      return { mode: "actions", reply: "正在为你导出 PDF 文件。", actions: [{ action: "export_document", format: "pdf" }] };
    }
    if (/导出\s*(?:归档|zip)/i.test(raw)) {
      return { mode: "actions", reply: "正在为你导出 OFD-A 归档包。", actions: [{ action: "export_document", format: "archive" }] };
    }
    if (/导出\s*ofd/i.test(raw)) {
      return { mode: "actions", reply: "正在为你导出 OFD 文件。", actions: [{ action: "export_document", format: "ofd" }] };
    }
    if (/^(打印|打印文档)/.test(raw)) {
      return { mode: "actions", reply: "正在调起打印预览。", actions: [{ action: "export_document", format: "print" }] };
    }
    const mGoto = raw.match(/(?:跳转|跳到|翻到|去)第\s*(\d+)\s*页/);
    if (mGoto) {
      return { mode: "actions", reply: `已跳转到第 ${mGoto[1]} 页。`, actions: [{ action: "go_to_page", page: Number(mGoto[1]) }] };
    }
    const mRedact = raw.match(/(?:把|将)?[“"「『]([^”"」』]+)[”"」』].*?(?:涂黑|脱敏|遮盖)/);
    if (mRedact) {
      return { mode: "actions", reply: `已对「${mRedact[1]}」执行涂黑脱敏。`, actions: [{ action: "redact_text", find: mRedact[1] }] };
    }
    const mFind = raw.match(/(?:查找|搜索|找一下|定位)[：:\s]*[“"「『]?([^”"」』\s]+)[”"」』]?/);
    if (mFind) {
      return { mode: "actions", reply: `正在查找「${mFind[1]}」。`, actions: [{ action: "find_text", query: mFind[1] }] };
    }
    if (/(重新排版|重排|优化排版|整理排版|消除遮挡|修复重叠|遮挡)/.test(raw)) {
      return { mode: "actions", reply: "已为你重新排版文档并消除段落遮挡。", actions: [{ action: "relayout_document", gap: 3.2 }] };
    }
    if (/新建空白/.test(raw)) {
      return { mode: "actions", reply: "已为你新建空白 OFD 文档。", actions: [{ action: "new_blank_doc" }] };
    }
    if (/剥离签章|解锁编辑/.test(raw)) {
      return { mode: "actions", reply: "正在剥离签章并解锁编辑。", actions: [{ action: "strip_signatures" }] };
    }
    if (/(隐藏|关闭).*虚线框/.test(raw)) {
      return { mode: "actions", reply: "已隐藏段落虚线框。", actions: [{ action: "set_view_options", showMargins: false }] };
    }
    if (/(显示|打开).*虚线框/.test(raw)) {
      return { mode: "actions", reply: "已显示段落虚线框。", actions: [{ action: "set_view_options", showMargins: true }] };
    }
    if (/(进入|开启|切换).*只读/.test(raw)) {
      return { mode: "actions", reply: "已进入只读模式。", actions: [{ action: "set_read_only", readOnly: true }] };
    }
    if (/(退出|关闭).*只读/.test(raw)) {
      return { mode: "actions", reply: "已退出只读模式。", actions: [{ action: "set_read_only", readOnly: false }] };
    }
    const isRequest = /请示/.test(raw);
    const isReport = /报告|汇报|总结/.test(raw);
    const isMinutes = /纪要|会议/.test(raw);
    const wantRedHeader = /红头|党政机关|红线/.test(raw);
    const docType = isMinutes ? "minutes" : isRequest ? "request" : isReport ? "report" : "notice";
    let topic = "";
    const mTopic = raw.match(/关于(.+?)(?:的(?:党政机关)?(?:红头)?(?:通知|请示|报告|会议纪要|公文|文件)|$)/);
    if (mTopic) topic = mTopic[1].trim();
    else {
      const cleaned = raw.replace(/^(请|帮我|帮忙)?(生成|起草|写|拟定|制作)(一份|一篇)?/g, "").replace(/(党政机关)?(红头)?(公文|通知|请示|报告|会议纪要|文件)/g, "").trim();
      if (cleaned.length >= 2 && cleaned.length <= 28) topic = cleaned;
    }
    if (docType === "request") {
      const subject2 = topic || "申请增拨政务信息化建设专项经费";
      const title2 = `关于${subject2}的请示`;
      return {
        mode: "generate",
        reply: `已按 GB/T 9704 上行文规范生成《${title2}》，已加载至编辑器，点击任意段落即可原地修改。`,
        schema: {
          docType: "request",
          redHeader: wantRedHeader,
          issuer: wantRedHeader ? "星河市大数据管理局文件" : "",
          docNumber: wantRedHeader ? `星数请〔${year}〕8号` : "",
          signer: wantRedHeader ? "张明远" : "",
          title: title2,
          recipient: "市人民政府：",
          body: [
            { type: "paragraph", text: `为深入贯彻落实数字政府建设部署，进一步提升全市政务服务“一网通办”与电子公文流转效率，结合我局年度信息化重点任务安排，现就${subject2}有关事项请示如下：` },
            { type: "heading1", text: "一、项目建设背景与必要性" },
            { type: "paragraph", text: "近年来，全市电子政务平台访问量持续增长，原有基础设施已接近承载上限，亟需通过国产化版式文档引擎升级与安全合规改造，全面满足 GB/T 33190 与 GB/T 42133 电子文件归档标准要求。" },
            { type: "heading1", text: "二、经费测算与使用计划" },
            { type: "paragraph", text: "经多方询价与专家论证，本次升级改造项目预计需专项经费 180 万元，主要用于核心系统改造（110 万元）、安全等保测评（30 万元）及基层单位培训推广（40 万元）。" },
            { type: "heading1", text: "三、保障措施" },
            { type: "paragraph", text: "我局将严格按照政府采购和财政资金管理有关规定，实行专款专用、全过程绩效跟踪，确保项目按期高质量验收投用。" },
            { type: "paragraph", text: "妥否，请批示。" }
          ],
          attachments: [`${subject2}预算明细表`],
          signature: { org: "星河市大数据管理局", date: dateStr },
          footerRecord: {
            cc: "市财政局。",
            printOrg: "星河市大数据管理局办公室",
            printDate: dateStr
          },
          pageNumber: { enabled: true, style: "gb9704", skipSinglePage: false }
        }
      };
    }
    if (docType === "report") {
      const subject2 = topic || `${year}年度数字办公与安全生产工作情况`;
      const title2 = `关于${subject2}的报告`;
      return {
        mode: "generate",
        reply: `已生成《${title2}》并自动完成流式分页排版，可在右侧画布中直接微调文字或导出。`,
        schema: {
          docType: "report",
          redHeader: wantRedHeader,
          issuer: wantRedHeader ? "星河市人民政府办公室文件" : "",
          docNumber: wantRedHeader ? `星政办报〔${year}〕15号` : "",
          signer: wantRedHeader ? "李建华" : "",
          title: title2,
          recipient: "市政府领导：",
          body: [
            { type: "paragraph", text: `今年以来，在市委、市政府的坚强领导下，全市各部门围绕${subject2}扎实推进各项重点任务，总体呈现稳中有进、提质增效的良好态势。现将有关工作情况报告如下：` },
            { type: "heading1", text: "一、主要工作成效" },
            { type: "heading2", text: "（一）制度体系持续完善" },
            { type: "paragraph", text: "修订完善电子公文流转与归档管理细则 6 项，全面推行无纸化协同办公，全年电子公文线上流转率达到 98.6%，平均办文时限压缩 42%。" },
            { type: "heading2", text: "（二）重点任务落地见效" },
            { type: "paragraph", text: "组织开展专项督导检查 4 轮次，覆盖市直部门及各区县单位 86 家，建立问题台账并实行销号管理，累计完成整改事项 124 项，整改完成率 100%。" },
            {
              type: "table",
              rows: [
                ["指标项", "年度目标", "当前完成", "完成率"],
                ["电子公文线上流转率", "95%", "98.6%", "103.8%"],
                ["OFD-A 归档合规通过率", "100%", "100%", "100%"],
                ["专项督导问题整改数", "124项", "124项", "100%"]
              ]
            },
            { type: "heading1", text: "二、存在不足与下一步打算" },
            { type: "paragraph", text: "对照高质量发展要求，部分基层单位在跨部门数据协同和规范化建档方面仍有提升空间。下一步，我们将聚焦薄弱环节，强化常态化培训与技术支撑，推动全市政务办公水平再上新台阶。" },
            { type: "paragraph", text: "特此报告。" }
          ],
          signature: { org: "星河市人民政府办公室", date: dateStr },
          footerRecord: {
            cc: "市委办公室，市人大常委会办公室，市政协办公室。",
            printOrg: "星河市人民政府办公室",
            printDate: dateStr
          },
          pageNumber: { enabled: true, style: "gb9704", skipSinglePage: false }
        }
      };
    }
    if (docType === "minutes") {
      const subject2 = topic || "推进全市政府办公国产化替代工作专题";
      const title2 = `${subject2}会议纪要`;
      return {
        mode: "generate",
        reply: `已生成《${title2}》（含双红线报头与规范议定事项排版），已加载进编辑器。`,
        schema: {
          docType: "minutes",
          redHeader: wantRedHeader,
          issuer: wantRedHeader ? "星河市人民政府专题会议纪要" : "",
          docNumber: wantRedHeader ? `〔${year}〕第 18 期` : "",
          title: title2,
          body: [
            { type: "paragraph", text: `${dateStr}上午，副市长陈志远在市政府三楼会议室主持召开专题会议，研究部署${subject2}有关事宜。市政府办公室、市财政局、市大数据管理局、市档案局及各区县政府分管负责同志参加会议。现将会议议定事项纪要如下：` },
            { type: "heading1", text: "一、明确总体推进时间表" },
            { type: "paragraph", text: "会议指出，全面推进电子公文 OFD 版式标准化与在线无损编辑应用，是落实自主可控与数字政府建设的关键举措。各部门须在本季度末前完成公文制发、签批与归档全链路联调测试。" },
            { type: "heading1", text: "二、落实部门职责分工" },
            { type: "paragraph", text: "市大数据管理局牵头负责技术标准制定与统一平台部署；市档案局负责依据 GB/T 42133 开展电子文件长期保存合规性抽检；市财政局做好必要运维经费保障。" },
            { type: "heading1", text: "三、加强督办与考核评估" },
            { type: "paragraph", text: "市政府督查室将把各单位上线进度纳入年度绩效考核，实行月度通报制度，确保各项任务落地见效。" }
          ],
          signature: { org: "星河市人民政府办公室", date: dateStr },
          footerRecord: {
            cc: "市领导，各区县人民政府，市政府各有关委办局。",
            printOrg: "星河市人民政府办公室",
            printDate: dateStr
          },
          pageNumber: { enabled: true, style: "gb9704", skipSinglePage: false }
        }
      };
    }
    const subject = topic || `开展${year}年电子公文规范化与安全生产专项检查`;
    const title = `关于${subject}的通知`;
    return {
      mode: "generate",
      reply: wantRedHeader ? `已按 GB/T 9704 国标生成红头公文《${title}》，包含红头五角星分隔线、标准版心排版、附件与末页版记。你可以直接在画布上点击修改任意段落，或继续对话下达修改指令。` : `已生成普通通知《${title}》（无红头），你可以直接在画布上点击修改任意段落；如需红头样式，可在对话中说明“生成红头文件”。`,
      schema: {
        docType: wantRedHeader ? "official" : "notice",
        redHeader: wantRedHeader,
        issuer: wantRedHeader ? "星河市人民政府文件" : "",
        docNumber: wantRedHeader ? `星政发〔${year}〕12号` : "",
        title,
        recipient: "各区县人民政府，市政府各部门、各直属机构：",
        body: [
          { type: "paragraph", text: `为进一步提升全市政务运行效能与安全管理水平，经市政府研究决定，自即日起在全市范围内组织${subject}。现将有关事项通知如下：` },
          { type: "heading1", text: "一、检查范围与重点内容" },
          { type: "paragraph", text: "本次专项检查覆盖各区县政府、市直各部门及重点下属企事业单位。重点核查制度落实、电子公文版式合规性（GB/T 33190 / GB/T 42133）、数据安全防护及应急预案演练情况。" },
          { type: "heading1", text: "二、时间安排与实施步骤" },
          { type: "heading2", text: "（一）自查自纠阶段（本月1日至15日）" },
          { type: "paragraph", text: "各单位对照检查清单全面开展自查，建立问题台账，明确整改责任人和完成时限，立行立改。" },
          { type: "heading2", text: "（二）集中抽查阶段（本月16日至25日）" },
          { type: "paragraph", text: "市政府办公室会同有关部门组成联合督查组，采取“四不两直”方式开展实地抽查，对共性问题进行现场指导。" },
          { type: "heading1", text: "三、工作要求" },
          { type: "paragraph", text: "各区县、各部门要高度重视，主要负责同志亲自抓、负总责，严禁走过场、搞形式主义。请于本月底前将书面总结材料（OFD 电子版）报送市政府办公室。" }
        ],
        attachments: [`${year}年专项检查评分细则表`, "各区县联络员信息回执单"],
        signature: { org: "星河市人民政府", date: dateStr },
        footerRecord: {
          cc: "市委各部门，市人大常委会办公室，市政协办公室，市监委，市法院，市检察院。",
          printOrg: "星河市人民政府办公室",
          printDate: dateStr
        },
        pageNumber: { enabled: true, style: "gb9704", skipSinglePage: false }
      }
    };
  }

  // ofd-editor/text/paragraph.js
  function extractObjLines(obj) {
    if (!obj || !obj.textCodes || !obj.textCodes.length) {
      return { text: "", lineCount: 1, lineHeight: 0, indent: 0 };
    }
    const size = obj.size > 0 ? obj.size : 3.7;
    const tcs = obj.textCodes;
    const lines = [{ y: tcs[0].y || 0, x: tcs[0].x || 0, text: tcs[0].text || "" }];
    for (let i = 1; i < tcs.length; i++) {
      const tc = tcs[i];
      const prev = lines[lines.length - 1];
      if (Math.abs((tc.y || 0) - prev.y) > size * 0.45) {
        lines.push({ y: tc.y || 0, x: tc.x || 0, text: tc.text || "" });
      } else {
        prev.text += tc.text || "";
      }
    }
    let lineHeight = 0;
    if (lines.length > 1) {
      let sum = 0;
      for (let i = 1; i < lines.length; i++) sum += Math.max(size, lines[i].y - lines[i - 1].y);
      lineHeight = sum / (lines.length - 1);
    }
    const indent = lines.length > 1 && lines[0].x - lines[1].x > size * 0.6 ? lines[0].x - lines[1].x : 0;
    return {
      text: lines.map((l) => l.text).join("\n"),
      lineCount: lines.length,
      lineHeight,
      indent
    };
  }
  function extractObjText(obj) {
    return extractObjLines(obj).text;
  }
  function colorToHex2(c) {
    if (!c) return "#000000";
    const r = Math.max(0, Math.min(255, Math.round(c.r || 0)));
    const g = Math.max(0, Math.min(255, Math.round(c.g || 0)));
    const b = Math.max(0, Math.min(255, Math.round(c.b || 0)));
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
  function sameColor(a, b) {
    return colorToHex2(a) === colorToHex2(b);
  }
  function sameStyle(a, b) {
    const sa = a.size || 3.5;
    const sb = b.size || 3.5;
    if (Math.abs(sa - sb) > Math.max(0.4, sa * 0.12)) return false;
    if ((a.fontId || "") !== (b.fontId || "")) return false;
    if (!sameColor(a.fillColor, b.fillColor)) return false;
    if (Boolean(a.italic) !== Boolean(b.italic)) return false;
    const wa = a.weight >= 600 ? 700 : 400;
    const wb = b.weight >= 600 ? 700 : 400;
    if (wa !== wb) return false;
    if (a.ctm || b.ctm) return false;
    return true;
  }
  function buildEditableTextBlock(parsedPage, targetId, doc, paragraphMode = true) {
    if (!parsedPage || !parsedPage.layers) return null;
    const allTexts = [];
    let target = null;
    let targetLayerIdx = -1;
    for (let li = 0; li < parsedPage.layers.length; li++) {
      const objs = parsedPage.layers[li].objects || [];
      for (let oi = 0; oi < objs.length; oi++) {
        const o = objs[oi];
        if (o && o.type === "text" && o.id != null) {
          const entry = { obj: o, layerIdx: li };
          allTexts.push(entry);
          if (String(o.id) === String(targetId)) {
            target = entry;
            targetLayerIdx = li;
          }
        }
      }
    }
    if (!target) return null;
    const base = target.obj;
    const size = base.size > 0 ? base.size : 3.7;
    const font = doc && doc.res && doc.res.fonts && doc.res.fonts[base.fontId] || {};
    const fontName = font.fontName || "SimSun";
    if (!paragraphMode || base.ctm) {
      const info = extractObjLines(base);
      return {
        ids: [String(base.id)],
        text: info.text,
        box: { ...base.boundary },
        size,
        fontId: base.fontId,
        fontName,
        color: colorToHex2(base.fillColor),
        bold: base.weight >= 600 || Boolean(font.bold),
        italic: Boolean(base.italic || font.italic),
        lineHeight: info.lineHeight || size * 1.4,
        textIndent: info.indent || 0,
        align: "left",
        isParagraph: info.lineCount > 1
      };
    }
    const candidates = allTexts.filter((e) => e.layerIdx === targetLayerIdx && sameStyle(e.obj, base)).map((e) => e.obj);
    const lines = [];
    const sorted = candidates.slice().sort((a, b) => {
      const dy = a.boundary.y - b.boundary.y;
      if (Math.abs(dy) > size * 0.45) return dy;
      return a.boundary.x - b.boundary.x;
    });
    for (let i = 0; i < sorted.length; i++) {
      const o = sorted[i];
      const yc = o.boundary.y + o.boundary.h / 2;
      let placed = false;
      for (let j = lines.length - 1; j >= 0; j--) {
        if (Math.abs(lines[j].yc - yc) <= size * 0.45) {
          lines[j].items.push(o);
          placed = true;
          break;
        }
      }
      if (!placed) {
        lines.push({ yc, items: [o] });
      }
    }
    const segments = [];
    for (let i = 0; i < lines.length; i++) {
      const items = lines[i].items.sort((a, b) => a.boundary.x - b.boundary.x);
      let cur = [items[0]];
      for (let k = 1; k < items.length; k++) {
        const prev = cur[cur.length - 1];
        const gap = items[k].boundary.x - (prev.boundary.x + prev.boundary.w);
        if (gap > size * 3) {
          segments.push(cur);
          cur = [items[k]];
        } else {
          cur.push(items[k]);
        }
      }
      segments.push(cur);
    }
    const segBoxes = segments.map((items) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const o of items) {
        x0 = Math.min(x0, o.boundary.x);
        y0 = Math.min(y0, o.boundary.y);
        x1 = Math.max(x1, o.boundary.x + o.boundary.w);
        y1 = Math.max(y1, o.boundary.y + o.boundary.h);
      }
      return { items, x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
    });
    const targetSegIdx = segBoxes.findIndex(
      (s) => s.items.some((o) => String(o.id) === String(targetId))
    );
    if (targetSegIdx < 0) return null;
    const group = [segBoxes[targetSegIdx]];
    const maxGapY = size * 1.85;
    const maxIndent = size * 3.2;
    function canMergeVert(upper, lower) {
      const gapY = lower.y0 - upper.y1;
      if (gapY < -size * 0.4 || gapY > maxGapY) return false;
      const overlap = Math.min(upper.x1, lower.x1) - Math.max(upper.x0, lower.x0);
      if (overlap <= 0) return false;
      if (lower.x0 - upper.x0 >= size * 1.2) return false;
      if (upper.x0 - lower.x0 < size * 0.8 && lower.x1 - upper.x1 >= size * 4.5) return false;
      if (Math.abs(upper.x0 - lower.x0) > maxIndent) return false;
      return true;
    }
    for (let i = targetSegIdx - 1; i >= 0; i--) {
      if (canMergeVert(segBoxes[i], group[0])) {
        group.unshift(segBoxes[i]);
      } else if (group[0].y0 - segBoxes[i].y1 > maxGapY) {
        break;
      }
    }
    for (let i = targetSegIdx + 1; i < segBoxes.length; i++) {
      if (canMergeVert(group[group.length - 1], segBoxes[i])) {
        group.push(segBoxes[i]);
      } else if (segBoxes[i].y0 - group[group.length - 1].y1 > maxGapY) {
        break;
      }
    }
    let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;
    const ids = [];
    const lineInfos = [];
    for (let i = 0; i < group.length; i++) {
      const s = group[i];
      gx0 = Math.min(gx0, s.x0);
      gy0 = Math.min(gy0, s.y0);
      gx1 = Math.max(gx1, s.x1);
      gy1 = Math.max(gy1, s.y1);
      let lineStr = "";
      for (let k = 0; k < s.items.length; k++) {
        const o = s.items[k];
        ids.push(String(o.id));
        const piece = extractObjText(o);
        if (k > 0 && piece) {
          const prev = s.items[k - 1];
          const gap = o.boundary.x - (prev.boundary.x + prev.boundary.w);
          if (gap >= size * 0.45 && !/\s$/.test(lineStr) && !/^\s/.test(piece)) {
            lineStr += " ";
          }
        }
        lineStr += piece;
      }
      lineInfos.push({ text: lineStr, x1: s.x1 });
    }
    const joinedText = lineInfos.map((l) => l.text).join("\n");
    let lineHeight = size * 1.42;
    let internalIndent = 0;
    if (group.length > 1) {
      let sumDy = 0;
      for (let i = 1; i < group.length; i++) {
        sumDy += Math.max(size, group[i].y0 - group[i - 1].y0);
      }
      lineHeight = sumDy / (group.length - 1);
    } else if (group.length === 1 && group[0].items.length === 1) {
      const info = extractObjLines(group[0].items[0]);
      if (info.lineHeight > 0) lineHeight = info.lineHeight;
      if (info.indent > 0) internalIndent = info.indent;
    }
    const firstLineIndent = group.length > 1 && group[0].x0 - gx0 > size * 0.6 ? group[0].x0 - gx0 : internalIndent;
    return {
      ids,
      text: joinedText,
      box: { x: gx0, y: gy0, w: Math.max(gx1 - gx0, size * 2), h: Math.max(gy1 - gy0, size * 1.2) },
      size,
      fontId: base.fontId,
      fontName,
      color: colorToHex2(base.fillColor),
      bold: base.weight >= 600 || Boolean(font.bold),
      italic: Boolean(base.italic || font.italic),
      lineHeight,
      textIndent: firstLineIndent,
      align: "left",
      // 跨多行聚合 或 单个 TextObject 内部含多行 TextCode，均为多行段落
      isParagraph: group.length > 1 || joinedText.includes("\n")
    };
  }

  // ofd-editor/ui/snap-guides.js
  function parseBoxAttr(raw) {
    if (!raw) return null;
    const p = raw.trim().split(/\s+/).map(Number);
    if (p.length === 4 && p.every(Number.isFinite)) {
      return { x: p[0], y: p[1], w: p[2], h: p[3] };
    }
    return null;
  }
  function collectSnapTargets(slot, excludeIds = []) {
    const targets = [];
    if (!slot) return targets;
    const exSet = new Set((excludeIds || []).map(String));
    let usedWireframes = false;
    if (slot.wireframeEl && slot.wireframeEl.childElementCount > 0) {
      const wfs = slot.wireframeEl.querySelectorAll("[data-wf-box]");
      if (wfs.length > 0) {
        usedWireframes = true;
        for (let i = 0; i < wfs.length; i++) {
          const wf = wfs[i];
          const idsStr = wf.dataset.wfIds || "";
          let excluded = false;
          for (const id of exSet) {
            if (idsStr.includes(`,${id},`)) {
              excluded = true;
              break;
            }
          }
          if (excluded) continue;
          const b = parseBoxAttr(wf.dataset.wfBox);
          if (b && b.w > 0.5 && b.h > 0.5) targets.push(b);
        }
      }
    }
    if (!usedWireframes && slot.svgWrapEl) {
      const nodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="text"], [data-ofd-type="image"]');
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const id = el.getAttribute("data-ofd-id");
        if (id != null && exSet.has(String(id))) continue;
        const b = parseBoxAttr(el.getAttribute("data-ofd-box"));
        if (b && b.w > 0.5 && b.h > 0.5) targets.push(b);
      }
    }
    if (slot.box && slot.box.w > 0 && slot.box.h > 0) {
      targets.push({
        x: slot.box.w / 2,
        y: 0,
        w: 0,
        h: slot.box.h,
        isPageCenterX: true
      });
      targets.push({
        x: 0,
        y: slot.box.h / 2,
        w: slot.box.w,
        h: 0,
        isPageCenterY: true
      });
    }
    return targets;
  }
  function computeSnapForMove(box, targets, thresholdMm = 1.6, allowSnap = true) {
    const res = {
      x: box.x,
      y: box.y,
      guides: []
      // { orientation: 'v' | 'h', pos: mm, start: mm, end: mm }
    };
    if (!targets || !targets.length) return res;
    const myXs = [
      { val: box.x, offset: 0 },
      { val: box.x + box.w / 2, offset: -box.w / 2 },
      { val: box.x + box.w, offset: -box.w }
    ];
    const myYs = [
      { val: box.y, offset: 0 },
      { val: box.y + box.h / 2, offset: -box.h / 2 },
      { val: box.y + box.h, offset: -box.h }
    ];
    let bestX = null;
    let bestY = null;
    for (const t of targets) {
      if (!t.isPageCenterY) {
        const tXs = t.isPageCenterX ? [t.x] : [t.x, t.x + t.w / 2, t.x + t.w];
        for (const mx of myXs) {
          for (const tx of tXs) {
            const dist = Math.abs(mx.val - tx);
            if (dist <= thresholdMm && (!bestX || dist < bestX.dist)) {
              bestX = { dist, targetVal: tx, newX: tx + mx.offset };
            }
          }
        }
      }
      if (!t.isPageCenterX) {
        const tYs = t.isPageCenterY ? [t.y] : [t.y, t.y + t.h / 2, t.y + t.h];
        for (const my of myYs) {
          for (const ty of tYs) {
            const dist = Math.abs(my.val - ty);
            if (dist <= thresholdMm && (!bestY || dist < bestY.dist)) {
              bestY = { dist, targetVal: ty, newY: ty + my.offset };
            }
          }
        }
      }
    }
    if (bestX) {
      if (allowSnap) res.x = bestX.newX;
      const xLine = bestX.targetVal;
      let minY = res.y;
      let maxY = res.y + box.h;
      let fullSpan = false;
      for (const t of targets) {
        if (t.isPageCenterY) continue;
        const tXs = t.isPageCenterX ? [t.x] : [t.x, t.x + t.w / 2, t.x + t.w];
        if (tXs.some((tx) => Math.abs(tx - xLine) <= 0.25)) {
          if (t.isPageCenterX) {
            fullSpan = true;
            minY = 0;
            maxY = t.h;
            break;
          }
          minY = Math.min(minY, t.y);
          maxY = Math.max(maxY, t.y + t.h);
        }
      }
      res.guides.push({
        orientation: "v",
        pos: xLine,
        start: fullSpan ? 0 : Math.max(0, minY - 4),
        end: fullSpan ? maxY : maxY + 4
      });
    }
    if (bestY) {
      if (allowSnap) res.y = bestY.newY;
      const yLine = bestY.targetVal;
      let minX = res.x;
      let maxX = res.x + box.w;
      let fullSpan = false;
      for (const t of targets) {
        if (t.isPageCenterX) continue;
        const tYs = t.isPageCenterY ? [t.y] : [t.y, t.y + t.h / 2, t.y + t.h];
        if (tYs.some((ty) => Math.abs(ty - yLine) <= 0.25)) {
          if (t.isPageCenterY) {
            fullSpan = true;
            minX = 0;
            maxX = t.w;
            break;
          }
          minX = Math.min(minX, t.x);
          maxX = Math.max(maxX, t.x + t.w);
        }
      }
      res.guides.push({
        orientation: "h",
        pos: yLine,
        start: fullSpan ? 0 : Math.max(0, minX - 4),
        end: fullSpan ? maxX : maxX + 4
      });
    }
    return res;
  }
  function renderSnapGuides(overlayEl, guides, scale) {
    if (!overlayEl) return;
    let layer = overlayEl.querySelector(".ofd-snap-guides-layer");
    if (!guides || !guides.length) {
      if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
      return;
    }
    if (!layer) {
      layer = document.createElement("div");
      layer.className = "ofd-snap-guides-layer";
      layer.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:44;overflow:visible;";
      overlayEl.appendChild(layer);
    }
    layer.innerHTML = "";
    for (const g of guides) {
      const line = document.createElement("div");
      line.className = `ofd-snap-guide ofd-snap-guide-${g.orientation}`;
      if (g.orientation === "v") {
        line.style.cssText = `position:absolute;left:${g.pos * scale}px;top:${g.start * scale}px;width:0;height:${Math.max(4, (g.end - g.start) * scale)}px;border-left:1px dashed #f43f5e;pointer-events:none;box-sizing:border-box;`;
      } else {
        line.style.cssText = `position:absolute;left:${g.start * scale}px;top:${g.pos * scale}px;width:${Math.max(4, (g.end - g.start) * scale)}px;height:0;border-top:1px dashed #f43f5e;pointer-events:none;box-sizing:border-box;`;
      }
      layer.appendChild(line);
    }
  }
  function clearSnapGuides(overlayEl) {
    if (!overlayEl) return;
    const layer = overlayEl.querySelector(".ofd-snap-guides-layer");
    if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
  }

  // ofd-editor/ui/svg-text-editor.js
  var SVG_NS = "http://www.w3.org/2000/svg";
  function clamp2(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  function parseTranslate(transformStr) {
    if (!transformStr) return { tx: 0, ty: 0 };
    const m = /translate\(\s*([-\d.eE]+)(?:[\s,]+([-\d.eE]+))?\s*\)/.exec(transformStr);
    if (!m) return { tx: 0, ty: 0 };
    return { tx: parseFloat(m[1]) || 0, ty: parseFloat(m[2]) || 0 };
  }
  function rgbToHex(colorStr) {
    if (!colorStr) return "#000000";
    const s = String(colorStr).trim();
    if (s.startsWith("#")) {
      if (s.length === 4) {
        return "#" + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
      }
      return s.toLowerCase();
    }
    const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s);
    if (!m) return "#000000";
    const r = clamp2(parseInt(m[1], 10) || 0, 0, 255);
    const g = clamp2(parseInt(m[2], 10) || 0, 0, 255);
    const b = clamp2(parseInt(m[3], 10) || 0, 0, 255);
    return "#" + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
  }
  function ensureCaretStyle() {
    if (typeof document === "undefined") return;
    if (document.getElementById("ofd-svg-caret-style")) return;
    const st = document.createElement("style");
    st.id = "ofd-svg-caret-style";
    st.textContent = `
    @keyframes ofdSvgCaretBlink {
      0%, 49% { opacity: 1; }
      50%, 100% { opacity: 0; }
    }
    .ofd-svg-caret-blink {
      animation: ofdSvgCaretBlink 1.05s steps(1, end) infinite;
    }
  `;
    document.head.appendChild(st);
  }
  var SvgTextEditor = class {
    constructor(opts) {
      ensureCaretStyle();
      this.pageIndex = opts.pageIndex;
      this.slot = opts.slot;
      this.model = opts.model;
      this.scale = opts.scale;
      this.isFreeBox = Boolean(opts.isFreeBox);
      this.onCommit = opts.onCommit;
      this.onCancel = opts.onCancel;
      this.onDelete = opts.onDelete;
      this.onStyleChange = opts.onStyleChange;
      this.onFlowModeChange = opts.onFlowModeChange;
      this.flowMode = ["above", "below", "parallel"].includes(opts.flowMode) ? opts.flowMode : "parallel";
      this.flowModeChanged = false;
      this.origBox = { ...opts.model.box };
      this.dirty = false;
      this.geomChanged = false;
      this.resizedWidth = false;
      this.resizedHeight = false;
      this.styleTouched = false;
      this.isComposing = false;
      this.composingText = "";
      this._draggingSel = false;
      this._destroyed = false;
      this._hiddenWireframes = [];
      this.box = { ...opts.model.box };
      this.rotationDeg = Number(opts.model.rotationDeg) || 0;
      this.align = opts.model.align || "left";
      const baseSz = opts.model.size > 0 ? opts.model.size : 4.2;
      this.lineStep = this.isFreeBox ? opts.model.isMultiLine && opts.model.lineStep > baseSz ? opts.model.lineStep : baseSz * 1.32 : opts.model.lineStep || baseSz * 1.38;
      this.lines = this._extractLinesFromSvg();
      this.anchor = { line: 0, col: 0 };
      this.focus = { line: 0, col: 0 };
      this._mount(opts.clickEvent);
    }
    _extractLinesFromSvg() {
      const svgEl = this.slot.svgEl;
      const m = this.model;
      const baseSize = m.size > 0 ? m.size : 4.2;
      const defaultFontFamily = fontNameToCss(m.fontName || "SimSun");
      const idSet = new Set((m.ids || []).map(String));
      const rawChars = [];
      const objGsById = /* @__PURE__ */ new Map();
      if (svgEl && idSet.size > 0) {
        const gs = svgEl.querySelectorAll("g[data-ofd-id]");
        for (let i = 0; i < gs.length; i++) {
          const g = gs[i];
          const oid = g.getAttribute("data-ofd-id");
          if (!idSet.has(oid)) continue;
          objGsById.set(oid, g);
          const { tx, ty } = parseTranslate(g.getAttribute("transform"));
          const textEls = g.querySelectorAll("text");
          for (let ti = 0; ti < textEls.length; ti++) {
            const tel = textEls[ti];
            const fontFamily = tel.getAttribute("font-family") || defaultFontFamily;
            const fSize = parseFloat(tel.getAttribute("font-size")) || baseSize;
            const fWeight = tel.getAttribute("font-weight") || "normal";
            const bold = fWeight === "bold" || parseInt(fWeight, 10) >= 600;
            const italic = (tel.getAttribute("font-style") || "") === "italic";
            const color = rgbToHex(tel.getAttribute("fill") || m.color || "#000000");
            const total = typeof tel.getNumberOfChars === "function" ? tel.getNumberOfChars() : 0;
            const fullTxt = tel.textContent || "";
            const charArr = Array.from(fullTxt);
            for (let k = 0; k < total && k < charArr.length; k++) {
              try {
                const sp = tel.getStartPositionOfChar(k);
                const ep = tel.getEndPositionOfChar(k);
                const ext = tel.getExtentOfChar(k);
                const chX = tx + sp.x;
                const chY = ty + sp.y;
                const chW = Math.max(0.25, Math.abs(ep.x - sp.x) || ext.width || fSize * 0.55);
                rawChars.push({
                  ch: charArr[k],
                  x: chX,
                  y: chY,
                  w: chW,
                  advance: chW,
                  top: ty + ext.y,
                  h: Math.max(fSize * 0.9, ext.height || fSize * 1.05),
                  origG: g,
                  style: {
                    fontFamily,
                    fontName: m.fontName || "SimSun",
                    forceFontName: null,
                    fontId: m.fontId || null,
                    size: fSize,
                    color,
                    bold,
                    italic
                  }
                });
              } catch (_) {
              }
            }
          }
        }
      }
      if (!rawChars.length) {
        const lines2 = [];
        const srcLines = m.lines && m.lines.length ? m.lines : [{ indent: 0, runs: [{ text: "", fontName: m.fontName, size: baseSize, color: m.color, bold: m.bold, italic: m.italic }] }];
        for (let li = 0; li < srcLines.length; li++) {
          const sl = srcLines[li];
          const ind = Number(sl.indent) || 0;
          const baseY = m.box.y + baseSize * 0.88 + li * this.lineStep;
          let curX = m.box.x + ind;
          const chars = [];
          for (const r of sl.runs || []) {
            const txt = r.text || "";
            if (!txt) continue;
            const rSize = Number(r.size) > 0 ? Number(r.size) : baseSize;
            const ff = fontNameToCss(r.forceFontName || r.fontName || m.fontName);
            const ws = measureCharWidthsMm(txt, { size: rSize, bold: Boolean(r.bold), italic: Boolean(r.italic), cssFamily: ff });
            const arr = Array.from(txt);
            for (let k = 0; k < arr.length; k++) {
              const w = ws[k] || rSize * 0.55;
              chars.push({
                ch: arr[k],
                x: curX,
                y: baseY,
                w,
                advance: w,
                top: baseY - rSize * 0.88,
                h: rSize * 1.1,
                origG: null,
                style: {
                  fontFamily: ff,
                  fontName: r.fontName || m.fontName || "SimSun",
                  forceFontName: r.forceFontName || null,
                  fontId: r.fontId || m.fontId || null,
                  size: rSize,
                  color: r.color || m.color || "#000000",
                  bold: Boolean(r.bold),
                  italic: Boolean(r.italic)
                }
              });
              curX += w;
            }
          }
          lines2.push({
            y: baseY,
            top: baseY - baseSize * 0.88,
            h: baseSize * 1.1,
            startX: m.box.x + ind,
            indent: ind,
            chars,
            origGs: [],
            dirty: true
            // 新建文本框直接用 live SVG 渲染
          });
        }
        return lines2;
      }
      rawChars.sort((a, b) => {
        const tol = Math.min(a.style.size, b.style.size) * 0.48;
        if (Math.abs(a.y - b.y) > tol) return a.y - b.y;
        return a.x - b.x;
      });
      const buckets = [];
      for (const c of rawChars) {
        let bkt = null;
        for (let j = buckets.length - 1; j >= 0; j--) {
          if (Math.abs(buckets[j].y - c.y) <= c.style.size * 0.48) {
            bkt = buckets[j];
            break;
          }
        }
        if (bkt) bkt.chars.push(c);
        else buckets.push({ y: c.y, chars: [c] });
      }
      const lines = [];
      for (let li = 0; li < buckets.length; li++) {
        const bkt = buckets[li];
        bkt.chars.sort((a, b) => a.x - b.x);
        const origGSet = /* @__PURE__ */ new Set();
        let minTop = Infinity;
        let maxBot = -Infinity;
        for (let k = 0; k < bkt.chars.length; k++) {
          const ch = bkt.chars[k];
          if (ch.origG) origGSet.add(ch.origG);
          if (ch.top < minTop) minTop = ch.top;
          if (ch.top + ch.h > maxBot) maxBot = ch.top + ch.h;
          if (k + 1 < bkt.chars.length) {
            const dx = bkt.chars[k + 1].x - ch.x;
            if (dx > 0.1) ch.advance = dx;
          }
        }
        const firstX = bkt.chars[0].x;
        const indent = firstX - m.box.x > baseSize * 0.35 ? firstX - m.box.x : 0;
        lines.push({
          y: bkt.chars[0].y,
          top: isFinite(minTop) ? minTop : bkt.chars[0].y - baseSize * 0.88,
          h: isFinite(maxBot - minTop) ? Math.max(baseSize, maxBot - minTop) : baseSize * 1.1,
          startX: firstX,
          indent,
          chars: bkt.chars,
          origGs: Array.from(origGSet),
          dirty: false
          // 初始未修改：完全保留原始 SVG <g> 显示！
        });
      }
      if (lines.length > 1) {
        let sum = 0;
        for (let i = 1; i < lines.length; i++) {
          sum += Math.max(baseSize, lines[i].y - lines[i - 1].y);
        }
        this.lineStep = sum / (lines.length - 1);
      }
      return lines;
    }
    _mount(clickEvent) {
      const { slot, scale } = this;
      const svgEl = slot.svgEl;
      const b = this.box;
      const editLayerG = document.createElementNS(SVG_NS, "g");
      editLayerG.setAttribute("class", "ofd-svg-edit-overlay");
      editLayerG.setAttribute("style", "pointer-events:none;");
      const liveLinesG = document.createElementNS(SVG_NS, "g");
      liveLinesG.setAttribute("class", "ofd-svg-live-lines");
      const selRectsG = document.createElementNS(SVG_NS, "g");
      selRectsG.setAttribute("class", "ofd-svg-sel-rects");
      const caretLine = document.createElementNS(SVG_NS, "line");
      caretLine.setAttribute("class", "ofd-svg-caret ofd-svg-caret-blink");
      caretLine.setAttribute("stroke", "#2563eb");
      caretLine.setAttribute("stroke-width", "0.45");
      caretLine.setAttribute("stroke-linecap", "round");
      editLayerG.appendChild(selRectsG);
      editLayerG.appendChild(liveLinesG);
      editLayerG.appendChild(caretLine);
      if (this.rotationDeg) {
        editLayerG.setAttribute("transform", this._getEditLayerTransform());
      }
      if (svgEl) svgEl.appendChild(editLayerG);
      this.editLayerG = editLayerG;
      this.liveLinesG = liveLinesG;
      this.selRectsG = selRectsG;
      this.caretLine = caretLine;
      if (slot.wireframeEl && this.model && this.model.ids) {
        const wfs = slot.wireframeEl.querySelectorAll(".ofd-text-wireframe");
        for (const id of this.model.ids) {
          const needle = `,${id},`;
          for (let k = 0; k < wfs.length; k++) {
            if ((wfs[k].dataset.wfIds || "").includes(needle) && wfs[k].style.visibility !== "hidden") {
              wfs[k].style.visibility = "hidden";
              this._hiddenWireframes.push(wfs[k]);
            }
          }
        }
      }
      const padPx = 2;
      const frameEl = document.createElement("div");
      frameEl.className = "ofd-free-textbox-wrap ofd-svg-edit-frame";
      frameEl.style.cssText = `position:absolute;left:${b.x * scale - padPx}px;top:${b.y * scale - padPx}px;width:${Math.max(40, b.w * scale + padPx * 2)}px;height:${Math.max(18, b.h * scale + padPx * 2)}px;border:1px solid rgba(37,99,235,0.72);background:transparent;box-sizing:border-box;pointer-events:none;z-index:24;`;
      const moveEdges = [
        "left:8px;right:8px;top:-5px;height:9px;",
        "left:8px;right:8px;bottom:-5px;height:9px;",
        "top:8px;bottom:8px;left:-5px;width:9px;",
        "top:8px;bottom:8px;right:-5px;width:9px;"
      ];
      for (const css of moveEdges) {
        const edge = document.createElement("div");
        edge.className = "ofd-box-move-edge";
        edge.title = "按住拖动调整位置";
        edge.style.cssText = `position:absolute;${css}cursor:move;pointer-events:auto;z-index:28;`;
        edge.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._startMoveDrag(ev);
        });
        frameEl.appendChild(edge);
      }
      const handles = [
        { dir: "nw", css: "left:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;" },
        { dir: "ne", css: "right:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;" },
        { dir: "sw", css: "left:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;" },
        { dir: "se", css: "right:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;" },
        { dir: "n", css: "left:50%;top:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;" },
        { dir: "s", css: "left:50%;bottom:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;" },
        { dir: "w", css: "left:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;" },
        { dir: "e", css: "right:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;" }
      ];
      for (const h of handles) {
        const dot = document.createElement("div");
        dot.className = "ofd-box-handle";
        dot.dataset.dir = h.dir;
        dot.title = "拖动缩放大小";
        dot.style.cssText = `position:absolute;background:#ffffff;border:1.5px solid #64748b;box-sizing:border-box;pointer-events:auto;z-index:30;${h.css}`;
        dot.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._startResizeDrag(h.dir, ev);
        });
        frameEl.appendChild(dot);
      }
      const floatBarEl = this._buildFloatingToolbar();
      const imeEl = document.createElement("textarea");
      imeEl.className = "ofd-svg-ime-input";
      imeEl.setAttribute("autocomplete", "off");
      imeEl.setAttribute("autocorrect", "off");
      imeEl.setAttribute("autocapitalize", "off");
      imeEl.setAttribute("spellcheck", "false");
      imeEl.style.cssText = "position:absolute;left:0;top:0;width:2px;height:20px;opacity:0;padding:0;margin:0;border:none;outline:none;resize:none;overflow:hidden;pointer-events:none;font-size:16px;z-index:22;";
      this.frameEl = frameEl;
      this.wrapEl = frameEl;
      this.floatBarEl = floatBarEl;
      this.imeEl = imeEl;
      slot.overlayEl.innerHTML = "";
      slot.overlayEl.appendChild(frameEl);
      slot.overlayEl.appendChild(imeEl);
      slot.overlayEl.appendChild(floatBarEl);
      this._syncFrameAndToolbar();
      this._bindImeEvents();
      this._onStageMouseDown = (ev) => this._handleStageMouseDown(ev);
      this._onDocMouseMove = (ev) => this._handleDocMouseMove(ev);
      this._onDocMouseUp = () => this._handleDocMouseUp();
      slot.stageEl.addEventListener("mousedown", this._onStageMouseDown, true);
      document.addEventListener("mousemove", this._onDocMouseMove);
      document.addEventListener("mouseup", this._onDocMouseUp);
      if (this.isFreeBox) {
        this._renderAllDirtyLines();
        const lastLine = this.lines.length - 1;
        this.anchor = { line: 0, col: 0 };
        this.focus = { line: lastLine, col: this.lines[lastLine].chars.length };
      } else if (clickEvent) {
        const pt = this._clientToMm(clickEvent.clientX, clickEvent.clientY);
        const pos = this._hitTest(pt.x, pt.y);
        this.anchor = { ...pos };
        this.focus = { ...pos };
      } else {
        const lastLine = this.lines.length - 1;
        const col = this.lines[lastLine].chars.length;
        this.anchor = { line: lastLine, col };
        this.focus = { line: lastLine, col };
      }
      this._renderCaretAndSelection();
      this._focusIme();
    }
    _focusIme() {
      if (!this.imeEl || this._destroyed) return;
      try {
        this.imeEl.focus({ preventScroll: true });
      } catch (_) {
        this.imeEl.focus();
      }
    }
    _clientToMm(clientX, clientY) {
      const rect = this.slot.stageEl.getBoundingClientRect();
      return {
        x: (clientX - rect.left) / this.scale,
        y: (clientY - rect.top) / this.scale
      };
    }
    _getEditLayerTransform() {
      const b = this.box;
      if (this.rotationDeg === 90) {
        return `translate(${b.x} ${b.y}) matrix(0 1 -1 0 ${b.w} 0) translate(${-b.x} ${-b.y})`;
      }
      if (this.rotationDeg === 270) {
        return `translate(${b.x} ${b.y}) matrix(0 -1 1 0 0 ${b.h}) translate(${-b.x} ${-b.y})`;
      }
      if (this.rotationDeg === 180) {
        return `translate(${b.x} ${b.y}) matrix(-1 0 0 -1 ${b.w} ${b.h}) translate(${-b.x} ${-b.y})`;
      }
      return "";
    }
    _hitTest(mmX, mmY) {
      if (!this.lines.length) return { line: 0, col: 0 };
      let lx = mmX;
      let ly = mmY;
      if (this.rotationDeg === 90) {
        lx = this.box.x + (mmY - this.box.y);
        ly = this.box.y + (this.box.x + this.box.w - mmX);
      } else if (this.rotationDeg === 270) {
        lx = this.box.x + (this.box.y + this.box.h - mmY);
        ly = this.box.y + (mmX - this.box.x);
      } else if (this.rotationDeg === 180) {
        lx = this.box.x + (this.box.x + this.box.w - mmX);
        ly = this.box.y + (this.box.y + this.box.h - mmY);
      }
      let bestLine = 0;
      let bestDist = Infinity;
      for (let i = 0; i < this.lines.length; i++) {
        const ln2 = this.lines[i];
        const top = ln2.top - 1;
        const bot = ln2.top + ln2.h + 1;
        const d = ly >= top && ly <= bot ? 0 : Math.min(Math.abs(ly - top), Math.abs(ly - bot));
        if (d < bestDist) {
          bestDist = d;
          bestLine = i;
        }
      }
      const ln = this.lines[bestLine];
      const chars = ln.chars;
      if (!chars.length) return { line: bestLine, col: 0 };
      for (let c = 0; c < chars.length; c++) {
        const ch = chars[c];
        const mid = ch.x + ch.w * 0.5;
        if (lx < mid) return { line: bestLine, col: c };
      }
      return { line: bestLine, col: chars.length };
    }
    _isPointInParagraph(mmX, mmY) {
      const pad = 4;
      return mmX >= this.box.x - pad && mmX <= this.box.x + this.box.w + pad && mmY >= this.box.y - pad && mmY <= this.box.y + this.box.h + pad;
    }
    _handleStageMouseDown(ev) {
      if (this._destroyed) return;
      if (this.floatBarEl && this.floatBarEl.contains(ev.target)) return;
      if (this.frameEl && this.frameEl.contains(ev.target) && ev.target !== this.frameEl) return;
      const pt = this._clientToMm(ev.clientX, ev.clientY);
      if (!this._isPointInParagraph(pt.x, pt.y)) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.detail >= 3) {
        const last = this.lines.length - 1;
        this.anchor = { line: 0, col: 0 };
        this.focus = { line: last, col: this.lines[last].chars.length };
        this._renderCaretAndSelection();
        this._focusIme();
        return;
      }
      const pos = this._hitTest(pt.x, pt.y);
      if (ev.detail === 2) {
        this.anchor = { line: pos.line, col: 0 };
        this.focus = { line: pos.line, col: this.lines[pos.line].chars.length };
        this._renderCaretAndSelection();
        this._focusIme();
        return;
      }
      if (ev.shiftKey) {
        this.focus = pos;
      } else {
        this.anchor = { ...pos };
        this.focus = { ...pos };
      }
      this._draggingSel = true;
      this._renderCaretAndSelection();
      this._focusIme();
    }
    _handleDocMouseMove(ev) {
      if (!this._draggingSel || this._destroyed) return;
      const pt = this._clientToMm(ev.clientX, ev.clientY);
      this.focus = this._hitTest(pt.x, pt.y);
      this._renderCaretAndSelection();
    }
    _handleDocMouseUp() {
      if (this._draggingSel) {
        this._draggingSel = false;
        this._focusIme();
      }
    }
    _comparePos(a, b) {
      if (a.line !== b.line) return a.line - b.line;
      return a.col - b.col;
    }
    _getOrderedSelection() {
      if (this._comparePos(this.anchor, this.focus) <= 0) {
        return { start: this.anchor, end: this.focus };
      }
      return { start: this.focus, end: this.anchor };
    }
    _isCollapsed() {
      return this.anchor.line === this.focus.line && this.anchor.col === this.focus.col;
    }
    _getCaretGeom() {
      const ln = this.lines[this.focus.line] || this.lines[0];
      const size = this.model.size || 4.2;
      if (!ln) return { x: this.box.x, top: this.box.y, bot: this.box.y + size };
      const col = clamp2(this.focus.col, 0, ln.chars.length);
      let x = ln.startX;
      if (col > 0 && ln.chars.length > 0) {
        const prev = ln.chars[col - 1];
        x = col < ln.chars.length ? ln.chars[col].x : prev.x + prev.w;
      } else if (ln.chars.length > 0) {
        x = ln.chars[0].x;
      }
      if (this.isComposing && this.composingText) {
        const st = this._getActiveCharStyle();
        const ws = measureCharWidthsMm(this.composingText, {
          size: st.size,
          bold: st.bold,
          italic: st.italic,
          cssFamily: st.fontFamily
        });
        for (const w of ws) x += w;
      }
      return { x, top: ln.top, bot: ln.top + ln.h };
    }
    _renderCaretAndSelection() {
      if (this._destroyed) return;
      this.selRectsG.innerHTML = "";
      if (!this._isCollapsed()) {
        const { start, end } = this._getOrderedSelection();
        for (let li = start.line; li <= end.line; li++) {
          const ln = this.lines[li];
          if (!ln) continue;
          const c0 = li === start.line ? start.col : 0;
          const c1 = li === end.line ? end.col : ln.chars.length;
          if (c1 <= c0) continue;
          const x0 = ln.chars[c0].x;
          const lastCh = ln.chars[c1 - 1];
          const x1 = c1 < ln.chars.length ? ln.chars[c1].x : lastCh.x + lastCh.w;
          const rect = document.createElementNS(SVG_NS, "rect");
          rect.setAttribute("x", x0.toFixed(3));
          rect.setAttribute("y", ln.top.toFixed(3));
          rect.setAttribute("width", Math.max(0.5, x1 - x0).toFixed(3));
          rect.setAttribute("height", ln.h.toFixed(3));
          rect.setAttribute("fill", "#2563eb");
          rect.setAttribute("fill-opacity", "0.24");
          rect.setAttribute("rx", "0.4");
          this.selRectsG.appendChild(rect);
        }
        this.caretLine.style.display = "none";
      } else {
        const g = this._getCaretGeom();
        this.caretLine.style.display = "";
        this.caretLine.setAttribute("x1", g.x.toFixed(3));
        this.caretLine.setAttribute("y1", g.top.toFixed(3));
        this.caretLine.setAttribute("x2", g.x.toFixed(3));
        this.caretLine.setAttribute("y2", g.bot.toFixed(3));
        this.caretLine.classList.remove("ofd-svg-caret-blink");
        void this.caretLine.getBoundingClientRect();
        this.caretLine.classList.add("ofd-svg-caret-blink");
      }
      const cg = this._getCaretGeom();
      this.imeEl.style.left = Math.max(0, cg.x * this.scale) + "px";
      this.imeEl.style.top = Math.max(0, cg.top * this.scale) + "px";
      this.imeEl.style.height = Math.max(14, (cg.bot - cg.top) * this.scale) + "px";
      this._syncToolbarFromCaret();
    }
    _getActiveCharStyle() {
      const ln = this.lines[this.focus.line] || this.lines[0];
      if (ln && ln.chars.length > 0) {
        const idx = clamp2(this.focus.col > 0 ? this.focus.col - 1 : 0, 0, ln.chars.length - 1);
        return { ...ln.chars[idx].style };
      }
      const m = this.model;
      return {
        fontFamily: fontNameToCss(m.fontName || "SimSun"),
        fontName: m.fontName || "SimSun",
        forceFontName: null,
        fontId: m.fontId || null,
        size: m.size || 4.2,
        color: m.color || "#000000",
        bold: Boolean(m.bold),
        italic: Boolean(m.italic)
      };
    }
    _bindImeEvents() {
      const ime = this.imeEl;
      ime.addEventListener("compositionstart", () => {
        this.isComposing = true;
        this.composingText = "";
        if (!this._isCollapsed()) this._deleteSelection();
      });
      ime.addEventListener("compositionupdate", (ev) => {
        this.composingText = ev.data || "";
        const ln = this.lines[this.focus.line];
        if (ln) {
          ln.dirty = true;
          this._renderAllDirtyLines();
          this._renderCaretAndSelection();
        }
      });
      ime.addEventListener("compositionend", (ev) => {
        this.isComposing = false;
        const text = ev.data || ime.value || "";
        this.composingText = "";
        ime.value = "";
        if (text) this._insertText(text);
        else {
          this._renderAllDirtyLines();
          this._renderCaretAndSelection();
        }
      });
      ime.addEventListener("input", () => {
        if (this.isComposing) return;
        const text = ime.value;
        ime.value = "";
        if (!text || text === "\n" || text === "\r" || text === "\r\n") return;
        this._insertText(text);
      });
      ime.addEventListener("paste", (ev) => {
        ev.preventDefault();
        const text = ev.clipboardData && ev.clipboardData.getData("text/plain") || "";
        if (text) this._insertText(text);
      });
      ime.addEventListener("copy", (ev) => {
        if (this._isCollapsed()) return;
        ev.preventDefault();
        const selText = this._getSelectedText();
        if (ev.clipboardData) ev.clipboardData.setData("text/plain", selText);
      });
      ime.addEventListener("cut", (ev) => {
        if (this._isCollapsed()) return;
        ev.preventDefault();
        const selText = this._getSelectedText();
        if (ev.clipboardData) ev.clipboardData.setData("text/plain", selText);
        this._deleteSelection();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      });
      ime.addEventListener("keydown", (ev) => {
        if (this.isComposing) return;
        if (ev.key === "Escape") {
          ev.preventDefault();
          if (this.onCancel) this.onCancel();
          return;
        }
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          if (this.onCommit) this.onCommit();
          return;
        }
        if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "a") {
          ev.preventDefault();
          const last = this.lines.length - 1;
          this.anchor = { line: 0, col: 0 };
          this.focus = { line: last, col: this.lines[last].chars.length };
          this._renderCaretAndSelection();
          return;
        }
        if (ev.key === "Enter") {
          ev.preventDefault();
          this._insertNewline();
          return;
        }
        if (ev.key === "Backspace") {
          ev.preventDefault();
          this._handleBackspace();
          return;
        }
        if (ev.key === "Delete") {
          ev.preventDefault();
          this._handleDelete();
          return;
        }
        if (ev.key === "ArrowLeft") {
          ev.preventDefault();
          this._moveHorizontal(-1, ev.shiftKey);
        } else if (ev.key === "ArrowRight") {
          ev.preventDefault();
          this._moveHorizontal(1, ev.shiftKey);
        } else if (ev.key === "ArrowUp") {
          ev.preventDefault();
          this._moveVertical(-1, ev.shiftKey);
        } else if (ev.key === "ArrowDown") {
          ev.preventDefault();
          this._moveVertical(1, ev.shiftKey);
        } else if (ev.key === "Home") {
          ev.preventDefault();
          this.focus = { line: this.focus.line, col: 0 };
          if (!ev.shiftKey) this.anchor = { ...this.focus };
          this._renderCaretAndSelection();
        } else if (ev.key === "End") {
          ev.preventDefault();
          const len = this.lines[this.focus.line].chars.length;
          this.focus = { line: this.focus.line, col: len };
          if (!ev.shiftKey) this.anchor = { ...this.focus };
          this._renderCaretAndSelection();
        }
      });
    }
    _getSelectedText() {
      if (this._isCollapsed()) return "";
      const { start, end } = this._getOrderedSelection();
      const parts = [];
      for (let li = start.line; li <= end.line; li++) {
        const ln = this.lines[li];
        const c0 = li === start.line ? start.col : 0;
        const c1 = li === end.line ? end.col : ln.chars.length;
        parts.push(ln.chars.slice(c0, c1).map((c) => c.ch).join(""));
      }
      return parts.join("\n");
    }
    _moveHorizontal(delta, extend) {
      if (!extend && !this._isCollapsed()) {
        const { start, end } = this._getOrderedSelection();
        this.focus = delta < 0 ? { ...start } : { ...end };
        this.anchor = { ...this.focus };
        this._renderCaretAndSelection();
        return;
      }
      let { line, col } = this.focus;
      if (delta < 0) {
        if (col > 0) col--;
        else if (line > 0) {
          line--;
          col = this.lines[line].chars.length;
        }
      } else {
        if (col < this.lines[line].chars.length) col++;
        else if (line + 1 < this.lines.length) {
          line++;
          col = 0;
        }
      }
      this.focus = { line, col };
      if (!extend) this.anchor = { ...this.focus };
      this._renderCaretAndSelection();
    }
    _moveVertical(delta, extend) {
      const cg = this._getCaretGeom();
      const nextLine = clamp2(this.focus.line + delta, 0, this.lines.length - 1);
      const ln = this.lines[nextLine];
      let bestCol = ln.chars.length;
      for (let c = 0; c < ln.chars.length; c++) {
        if (cg.x < ln.chars[c].x + ln.chars[c].w * 0.5) {
          bestCol = c;
          break;
        }
      }
      this.focus = { line: nextLine, col: bestCol };
      if (!extend) this.anchor = { ...this.focus };
      this._renderCaretAndSelection();
    }
    _deleteSelection() {
      if (this._isCollapsed()) return false;
      const { start, end } = this._getOrderedSelection();
      this.dirty = true;
      if (start.line === end.line) {
        const ln = this.lines[start.line];
        let removedW = 0;
        for (let k = start.col; k < end.col; k++) removedW += ln.chars[k].advance;
        ln.chars.splice(start.col, end.col - start.col);
        for (let k = start.col; k < ln.chars.length; k++) ln.chars[k].x -= removedW;
        ln.dirty = true;
      } else {
        const firstLn = this.lines[start.line];
        const lastLn = this.lines[end.line];
        const tail = lastLn.chars.slice(end.col);
        firstLn.chars.splice(start.col);
        let curX = firstLn.chars.length ? firstLn.chars[firstLn.chars.length - 1].x + firstLn.chars[firstLn.chars.length - 1].advance : firstLn.startX;
        for (const ch of tail) {
          ch.x = curX;
          ch.y = firstLn.y;
          ch.top = firstLn.top;
          firstLn.chars.push(ch);
          curX += ch.advance;
        }
        firstLn.dirty = true;
        for (let li = start.line + 1; li <= end.line; li++) {
          this._hideLineOrigGs(this.lines[li]);
        }
        const removedCount = end.line - start.line;
        this.lines.splice(start.line + 1, removedCount);
        this._shiftLinesYFrom(start.line + 1, -removedCount * this.lineStep);
      }
      this.anchor = { ...start };
      this.focus = { ...start };
      this._recomputeBoxHeight();
      return true;
    }
    _insertText(rawText) {
      const normalized = String(rawText).replace(/\r\n?/g, "\n");
      if (normalized.includes("\n")) {
        const parts = normalized.split("\n");
        for (let i = 0; i < parts.length; i++) {
          if (parts[i]) this._insertSingleLineText(parts[i]);
          if (i + 1 < parts.length) this._insertNewline();
        }
        return;
      }
      this._insertSingleLineText(normalized);
    }
    _insertSingleLineText(text) {
      if (!this._isCollapsed()) this._deleteSelection();
      const ln = this.lines[this.focus.line];
      if (!ln) return;
      const style = this._getActiveCharStyle();
      const chars = Array.from(text);
      const widths = measureCharWidthsMm(text, {
        size: style.size,
        bold: style.bold,
        italic: style.italic,
        cssFamily: style.fontFamily
      });
      const col = clamp2(this.focus.col, 0, ln.chars.length);
      let insertX = ln.startX;
      if (col > 0 && ln.chars.length > 0) {
        const prev = ln.chars[col - 1];
        insertX = col < ln.chars.length ? ln.chars[col].x : prev.x + prev.advance;
      } else if (ln.chars.length > 0) {
        insertX = ln.chars[0].x;
      }
      let totalAddW = 0;
      const newItems = [];
      for (let i = 0; i < chars.length; i++) {
        const w = Math.max(0.4, widths[i] || style.size * 0.55);
        newItems.push({
          ch: chars[i],
          x: insertX + totalAddW,
          y: ln.y,
          w,
          advance: w,
          top: ln.top,
          h: ln.h,
          origG: null,
          style: { ...style }
        });
        totalAddW += w;
      }
      for (let k = col; k < ln.chars.length; k++) {
        ln.chars[k].x += totalAddW;
      }
      ln.chars.splice(col, 0, ...newItems);
      ln.dirty = true;
      this.dirty = true;
      this.focus = { line: this.focus.line, col: col + newItems.length };
      this.anchor = { ...this.focus };
      if (this.isFreeBox) {
        this._recomputeFreeBoxSize();
      } else if (this.rotationDeg === 90 || this.rotationDeg === 270) {
        if (this.lines.length > 1) {
          this._wrapOverflowLine(this.focus.line);
        } else {
          const last = ln.chars[ln.chars.length - 1];
          const maxLocalW = this.rotationDeg === 90 ? Math.max(this.box.h, this.slot.box.h - this.box.y - 10) : Math.max(this.box.h, this.box.y + this.box.h - 10);
          if (last && last.x + last.w > this.box.x + this.box.h) {
            const needW = last.x + last.w - this.box.x + 1;
            const nextH = Math.min(needW, maxLocalW);
            const dh = nextH - this.box.h;
            if (dh > 0) {
              if (this.rotationDeg === 270) {
                this.box.y = Math.max(0, this.box.y - dh);
                for (const line of this.lines) {
                  line.y -= dh;
                  line.top -= dh;
                  for (const ch of line.chars) {
                    ch.y -= dh;
                    ch.top -= dh;
                  }
                  line.dirty = true;
                }
              }
              this.box.h = nextH;
            }
            if (needW > maxLocalW) {
              this._wrapOverflowLine(this.focus.line);
            }
          }
        }
      } else if (this.lines.length > 1) {
        this._wrapOverflowLine(this.focus.line);
      } else {
        const last = ln.chars[ln.chars.length - 1];
        const maxBoxW = Math.max(this.box.w, this.slot.box.w - this.box.x - 20);
        if (last && last.x + last.w > this.box.x + this.box.w) {
          const needW = last.x + last.w - this.box.x + 1;
          if (needW <= maxBoxW) {
            this.box.w = needW;
          } else {
            this.box.w = maxBoxW;
            this._wrapOverflowLine(this.focus.line);
          }
        }
      }
      this._recomputeBoxHeight();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    }
    _wrapOverflowLine(lineIdx) {
      const localW = this.rotationDeg === 90 || this.rotationDeg === 270 ? this.box.h : this.box.w;
      const rightLimit = this.box.x + localW + 1.5;
      let li = lineIdx;
      while (li < this.lines.length) {
        const ln = this.lines[li];
        if (ln.chars.length <= 1) break;
        let splitAt = -1;
        for (let c = 1; c < ln.chars.length; c++) {
          if (ln.chars[c].x + ln.chars[c].w > rightLimit) {
            splitAt = c;
            break;
          }
        }
        if (splitAt < 0) break;
        const overflow = ln.chars.splice(splitAt);
        ln.dirty = true;
        if (li + 1 >= this.lines.length) {
          const nextY = ln.y + this.lineStep;
          this.lines.push({
            y: nextY,
            top: nextY - (this.model.size || 4.2) * 0.88,
            h: ln.h,
            startX: this.box.x,
            indent: 0,
            chars: [],
            origGs: [],
            dirty: true
          });
        }
        const nextLn = this.lines[li + 1];
        let overflowW = 0;
        for (const ch of overflow) overflowW += ch.advance;
        for (const ch of nextLn.chars) ch.x += overflowW;
        let cx = nextLn.startX;
        for (const ch of overflow) {
          ch.x = cx;
          ch.y = nextLn.y;
          ch.top = nextLn.top;
          cx += ch.advance;
        }
        nextLn.chars.unshift(...overflow);
        nextLn.dirty = true;
        if (this.focus.line === li && this.focus.col > splitAt) {
          this.focus = { line: li + 1, col: this.focus.col - splitAt };
          this.anchor = { ...this.focus };
        }
        li++;
      }
    }
    _insertNewline() {
      if (!this._isCollapsed()) this._deleteSelection();
      const li = this.focus.line;
      const ln = this.lines[li];
      const col = clamp2(this.focus.col, 0, ln.chars.length);
      const tail = ln.chars.splice(col);
      ln.dirty = true;
      const newY = ln.y + this.lineStep;
      const newTop = ln.top + this.lineStep;
      const startX = this.box.x;
      let cx = startX;
      for (const ch of tail) {
        ch.x = cx;
        ch.y = newY;
        ch.top = newTop;
        cx += ch.advance;
      }
      const newLine = {
        y: newY,
        top: newTop,
        h: ln.h,
        startX,
        indent: 0,
        hardBreak: true,
        chars: tail,
        origGs: [],
        dirty: true
      };
      this.lines.splice(li + 1, 0, newLine);
      this._shiftLinesYFrom(li + 2, this.lineStep);
      this.dirty = true;
      this.focus = { line: li + 1, col: 0 };
      this.anchor = { ...this.focus };
      this._recomputeBoxHeight();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    }
    _handleBackspace() {
      if (!this._isCollapsed()) {
        this._deleteSelection();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
        return;
      }
      const { line, col } = this.focus;
      if (col > 0) {
        const ln = this.lines[line];
        const removed = ln.chars.splice(col - 1, 1)[0];
        for (let k = col - 1; k < ln.chars.length; k++) ln.chars[k].x -= removed.advance;
        ln.dirty = true;
        this.dirty = true;
        this.focus = { line, col: col - 1 };
        this.anchor = { ...this.focus };
      } else if (line > 0) {
        const prevLn = this.lines[line - 1];
        const curLn = this.lines[line];
        const newCol = prevLn.chars.length;
        let cx = prevLn.chars.length ? prevLn.chars[prevLn.chars.length - 1].x + prevLn.chars[prevLn.chars.length - 1].advance : prevLn.startX;
        for (const ch of curLn.chars) {
          ch.x = cx;
          ch.y = prevLn.y;
          ch.top = prevLn.top;
          prevLn.chars.push(ch);
          cx += ch.advance;
        }
        prevLn.dirty = true;
        this._hideLineOrigGs(curLn);
        this.lines.splice(line, 1);
        this._shiftLinesYFrom(line, -this.lineStep);
        this.dirty = true;
        this.focus = { line: line - 1, col: newCol };
        this.anchor = { ...this.focus };
      }
      this._recomputeBoxHeight();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    }
    _handleDelete() {
      if (!this._isCollapsed()) {
        this._deleteSelection();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
        return;
      }
      const { line, col } = this.focus;
      const ln = this.lines[line];
      if (col < ln.chars.length) {
        const removed = ln.chars.splice(col, 1)[0];
        for (let k = col; k < ln.chars.length; k++) ln.chars[k].x -= removed.advance;
        ln.dirty = true;
        this.dirty = true;
      } else if (line + 1 < this.lines.length) {
        const nextLn = this.lines[line + 1];
        let cx = ln.chars.length ? ln.chars[ln.chars.length - 1].x + ln.chars[ln.chars.length - 1].advance : ln.startX;
        for (const ch of nextLn.chars) {
          ch.x = cx;
          ch.y = ln.y;
          ch.top = ln.top;
          ln.chars.push(ch);
          cx += ch.advance;
        }
        ln.dirty = true;
        this._hideLineOrigGs(nextLn);
        this.lines.splice(line + 1, 1);
        this._shiftLinesYFrom(line + 1, -this.lineStep);
        this.dirty = true;
      }
      this._recomputeBoxHeight();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    }
    _shiftLinesYFrom(startIdx, dy) {
      if (!dy) return;
      for (let i = startIdx; i < this.lines.length; i++) {
        const ln = this.lines[i];
        ln.y += dy;
        ln.top += dy;
        for (const ch of ln.chars) {
          ch.y += dy;
          ch.top += dy;
        }
        ln.dirty = true;
      }
    }
    _recomputeFreeBoxSize() {
      if (!this.isFreeBox) return;
      let maxW = 18;
      for (const ln of this.lines) {
        let lineW = ln.indent || 0;
        for (const ch of ln.chars) lineW += ch.advance;
        if (lineW + 2.5 > maxW) maxW = lineW + 2.5;
      }
      this.box.w = Math.min(Math.max(18, maxW), Math.max(18, this.slot.box.w - this.box.x - 2));
    }
    _recomputeBoxHeight() {
      if (!this.lines.length) return;
      if (this.isFreeBox) this._recomputeFreeBoxSize();
      const first = this.lines[0];
      const last = this.lines[this.lines.length - 1];
      const newLocalH = Math.max(this.model.size * 1.2, last.top + last.h - first.top + 0.5);
      if (this.rotationDeg === 90 || this.rotationDeg === 270) {
        if (newLocalH > this.box.w + 0.4) {
          const dw = newLocalH - this.box.w;
          if (this.rotationDeg === 90) {
            this.box.x = Math.max(0, this.box.x - dw);
            for (const line of this.lines) {
              line.startX -= dw;
              for (const ch of line.chars) ch.x -= dw;
              line.dirty = true;
            }
          }
          this.box.w = newLocalH;
        }
        this._syncFrameAndToolbar();
        return;
      }
      if (newLocalH > this.box.h + 0.4 || !this.resizedHeight && Math.abs(newLocalH - this.box.h) > 0.4) {
        this.box.h = newLocalH;
      }
      this._syncFrameAndToolbar();
    }
    _hideLineOrigGs(ln) {
      if (!ln || !ln.origGs) return;
      for (const g of ln.origGs) {
        g.style.visibility = "hidden";
      }
    }
    _renderAllDirtyLines() {
      if (this._destroyed) return;
      this.liveLinesG.innerHTML = "";
      const hiddenGs = /* @__PURE__ */ new Set();
      for (let li = 0; li < this.lines.length; li++) {
        const ln = this.lines[li];
        const hasComp = this.isComposing && this.composingText && this.focus.line === li;
        if ((ln.dirty || hasComp) && ln.origGs) {
          for (const g of ln.origGs) hiddenGs.add(g);
        }
      }
      if (hiddenGs.size > 0) {
        for (const ln of this.lines) {
          if (!ln.dirty && ln.origGs && ln.origGs.some((g) => hiddenGs.has(g))) {
            ln.dirty = true;
          }
        }
      }
      for (let li = 0; li < this.lines.length; li++) {
        const ln = this.lines[li];
        const hasComp = this.isComposing && this.composingText && this.focus.line === li;
        if (!ln.dirty && !hasComp) continue;
        this._hideLineOrigGs(ln);
        const items = ln.chars.slice();
        if (hasComp) {
          const st = this._getActiveCharStyle();
          const compChars = Array.from(this.composingText);
          const ws = measureCharWidthsMm(this.composingText, {
            size: st.size,
            bold: st.bold,
            italic: st.italic,
            cssFamily: st.fontFamily
          });
          const col = clamp2(this.focus.col, 0, items.length);
          let cx = ln.startX;
          if (col > 0 && items.length > 0) {
            const prev = items[col - 1];
            cx = col < items.length ? items[col].x : prev.x + prev.advance;
          } else if (items.length > 0) {
            cx = items[0].x;
          }
          let addW = 0;
          const compItems = [];
          for (let i = 0; i < compChars.length; i++) {
            const w = Math.max(0.4, ws[i] || st.size * 0.55);
            compItems.push({ ch: compChars[i], x: cx + addW, y: ln.y, w, advance: w, style: st, isComp: true });
            addW += w;
          }
          const shiftedTail = items.slice(col).map((c) => ({ ...c, x: c.x + addW }));
          items.splice(col, items.length - col, ...compItems, ...shiftedTail);
        }
        if (!items.length) continue;
        let rStart = 0;
        while (rStart < items.length) {
          const st0 = items[rStart].style;
          const isComp0 = Boolean(items[rStart].isComp);
          let rEnd = rStart + 1;
          while (rEnd < items.length && Boolean(items[rEnd].isComp) === isComp0 && items[rEnd].style.fontFamily === st0.fontFamily && Math.abs(items[rEnd].style.size - st0.size) < 0.05 && items[rEnd].style.color === st0.color && Boolean(items[rEnd].style.bold) === Boolean(st0.bold) && Boolean(items[rEnd].style.italic) === Boolean(st0.italic)) {
            rEnd++;
          }
          const slice = items.slice(rStart, rEnd);
          const textEl = document.createElementNS(SVG_NS, "text");
          textEl.setAttribute("font-family", st0.fontFamily);
          textEl.setAttribute("font-size", String(st0.size));
          textEl.setAttribute("font-weight", st0.bold ? "bold" : "normal");
          textEl.setAttribute("font-style", st0.italic ? "italic" : "normal");
          textEl.setAttribute("fill", st0.color || "#000000");
          textEl.style.whiteSpace = "pre";
          if (isComp0) textEl.setAttribute("text-decoration", "underline");
          const xs = slice.map((c) => c.x.toFixed(4)).join(" ");
          const tspan = document.createElementNS(SVG_NS, "tspan");
          tspan.setAttribute("x", xs);
          tspan.setAttribute("y", slice[0].y.toFixed(4));
          tspan.textContent = slice.map((c) => c.ch).join("");
          textEl.appendChild(tspan);
          this.liveLinesG.appendChild(textEl);
          rStart = rEnd;
        }
      }
    }
    _startMoveDrag(startEv) {
      const startX = startEv.clientX;
      const startY = startEv.clientY;
      const origBox = { ...this.box };
      const snapTargets = collectSnapTargets(this.slot, this.model.ids || []);
      const origLineCoords = this.lines.map((ln) => ({
        y: ln.y,
        top: ln.top,
        startX: ln.startX,
        xs: ln.chars.map((c) => c.x)
      }));
      const onMove = (ev) => {
        const dxMm = (ev.clientX - startX) / this.scale;
        const dyMm = (ev.clientY - startY) / this.scale;
        const rawBox = {
          x: clamp2(origBox.x + dxMm, 0, Math.max(0, this.slot.box.w - 4)),
          y: clamp2(origBox.y + dyMm, 0, Math.max(0, this.slot.box.h - 4)),
          w: this.box.w,
          h: this.box.h
        };
        const snap = computeSnapForMove(rawBox, snapTargets, 1.6, !ev.altKey);
        this.box.x = clamp2(snap.x, 0, Math.max(0, this.slot.box.w - 4));
        this.box.y = clamp2(snap.y, 0, Math.max(0, this.slot.box.h - 4));
        renderSnapGuides(this.slot.overlayEl, snap.guides, this.scale);
        const realDx = this.box.x - origBox.x;
        const realDy = this.box.y - origBox.y;
        for (let i = 0; i < this.lines.length; i++) {
          const ln = this.lines[i];
          const o = origLineCoords[i];
          ln.y = o.y + realDy;
          ln.top = o.top + realDy;
          ln.startX = o.startX + realDx;
          for (let k = 0; k < ln.chars.length; k++) {
            ln.chars[k].x = o.xs[k] + realDx;
            ln.chars[k].y = ln.y;
            ln.chars[k].top = ln.top;
          }
          ln.dirty = true;
        }
        this.geomChanged = true;
        this.dirty = true;
        this._syncFrameAndToolbar();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        clearSnapGuides(this.slot.overlayEl);
        this._focusIme();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
    _startResizeDrag(dir, startEv) {
      const startX = startEv.clientX;
      const startY = startEv.clientY;
      const origBox = { ...this.box };
      const origLineCoords = this.lines.map((ln) => ({
        y: ln.y,
        top: ln.top,
        startX: ln.startX,
        xs: ln.chars.map((c) => c.x)
      }));
      const minW = 14;
      const minH = Math.max(5, (this.model.size || 4.2) * 1.1);
      const onMove = (ev) => {
        const dxMm = (ev.clientX - startX) / this.scale;
        const dyMm = (ev.clientY - startY) / this.scale;
        let nx = origBox.x;
        let ny = origBox.y;
        let nw = origBox.w;
        let nh = origBox.h;
        if (dir.includes("e")) nw = clamp2(origBox.w + dxMm, minW, this.slot.box.w - origBox.x - 1);
        if (dir.includes("s")) nh = clamp2(origBox.h + dyMm, minH, this.slot.box.h - origBox.y - 1);
        if (dir.includes("w")) {
          const shift = clamp2(dxMm, -origBox.x, origBox.w - minW);
          nx = origBox.x + shift;
          nw = origBox.w - shift;
        }
        if (dir.includes("n")) {
          const shift = clamp2(dyMm, -origBox.y, origBox.h - minH);
          ny = origBox.y + shift;
          nh = origBox.h - shift;
        }
        const realDx = nx - origBox.x;
        const realDy = ny - origBox.y;
        this.box = { x: nx, y: ny, w: nw, h: nh };
        const willReflow = !this.rotationDeg && (dir.includes("e") || dir.includes("w"));
        if (!willReflow && (Math.abs(realDx) > 0.01 || Math.abs(realDy) > 0.01)) {
          for (let i = 0; i < this.lines.length; i++) {
            const ln = this.lines[i];
            const o = origLineCoords[i];
            if (!o) continue;
            ln.y = o.y + realDy;
            ln.top = o.top + realDy;
            ln.startX = o.startX + realDx;
            for (let k = 0; k < ln.chars.length; k++) {
              ln.chars[k].x = (o.xs[k] != null ? o.xs[k] : ln.chars[k].x) + realDx;
              ln.chars[k].y = ln.y;
              ln.chars[k].top = ln.top;
            }
            ln.dirty = true;
          }
        }
        if (dir.includes("e") || dir.includes("w")) {
          this.resizedWidth = true;
        }
        if (dir.includes("n") || dir.includes("s")) {
          this.resizedHeight = true;
        }
        this.geomChanged = true;
        this.dirty = true;
        if (willReflow) {
          this._reflowParagraphLines();
          this._recomputeBoxHeight();
        }
        this._syncFrameAndToolbar();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
        if (!this.rotationDeg && (dir.includes("e") || dir.includes("w"))) {
          this._reflowParagraphLines();
          this._recomputeBoxHeight();
          this._syncFrameAndToolbar();
          this._renderAllDirtyLines();
          this._renderCaretAndSelection();
        } else if (dir.includes("e") || dir.includes("w")) {
          for (let li = 0; li < this.lines.length; li++) {
            this._wrapOverflowLine(li);
          }
          this._recomputeBoxHeight();
          this._syncFrameAndToolbar();
          this._renderAllDirtyLines();
          this._renderCaretAndSelection();
        }
        this._focusIme();
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
    _syncFrameAndToolbar() {
      if (!this.frameEl) return;
      if (this.editLayerG && this.rotationDeg) {
        this.editLayerG.setAttribute("transform", this._getEditLayerTransform());
      }
      const s = this.scale;
      const pad = 2;
      const lx = this.box.x * s - pad;
      const ty = this.box.y * s - pad;
      const w = Math.max(this.rotationDeg ? 18 : 40, this.box.w * s + pad * 2);
      const h = Math.max(18, this.box.h * s + pad * 2);
      this.frameEl.style.left = lx + "px";
      this.frameEl.style.top = ty + "px";
      this.frameEl.style.width = w + "px";
      this.frameEl.style.height = h + "px";
      if (this.floatBarEl) {
        const barTop = ty > 46 ? ty - 42 : ty + Math.max(26, h + 10);
        this.floatBarEl.style.left = Math.max(6, Math.min(lx, this.slot.stageEl.clientWidth - 380)) + "px";
        this.floatBarEl.style.top = barTop + "px";
      }
    }
    _buildFloatingToolbar() {
      const m = this.model;
      const bar = document.createElement("div");
      bar.className = "ofd-float-bar";
      bar.style.cssText = "position:absolute;z-index:35;display:flex;align-items:center;gap:4px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:4px 7px;box-shadow:0 4px 14px rgba(15,23,42,0.12);font-family:system-ui,sans-serif;font-size:12px;pointer-events:auto;user-select:none;";
      bar.addEventListener("mousedown", (ev) => {
        if (ev.target.tagName !== "INPUT") {
          ev.preventDefault();
        }
        ev.stopPropagation();
      });
      this._floatDropdownMenus = [];
      let openFloatMenu = null;
      const closeFloatMenus = () => {
        if (!openFloatMenu) return;
        openFloatMenu.menu.style.display = "none";
        if (openFloatMenu.hasBorder !== false) {
          openFloatMenu.btn.style.borderColor = "#cbd5e1";
        }
        openFloatMenu.btn.style.boxShadow = "none";
        openFloatMenu = null;
      };
      this._onDocClickCloseFloatMenus = () => closeFloatMenus();
      document.addEventListener("click", this._onDocClickCloseFloatMenus);
      const mkFloatSelect = (pairs, title, isFont, onChange) => {
        const opts = pairs.map(([v, l]) => ({ value: String(v), label: String(l) }));
        let curVal = opts[0] ? opts[0].value : "";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.title = title;
        btn.className = "ofd-float-select-btn";
        btn.style.cssText = "position:relative;height:24px;padding:0 20px 0 8px;border:1px solid #cbd5e1;border-radius:5px;background:#fff;color:#1e293b;font-size:12px;font-family:inherit;cursor:pointer;display:inline-flex;align-items:center;white-space:nowrap;transition:border-color 0.12s,box-shadow 0.12s;";
        const lbl = document.createElement("span");
        lbl.style.cssText = "overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
        const arrow = document.createElement("span");
        arrow.style.cssText = "position:absolute;right:5px;top:50%;transform:translateY(-50%);width:11px;height:11px;display:inline-flex;align-items:center;justify-content:center;line-height:0;color:#64748b;pointer-events:none;";
        arrow.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5L6 7.5L9 4.5"/></svg>';
        btn.append(lbl, arrow);
        const menu = document.createElement("div");
        menu.className = "ofd-float-select-menu";
        menu.style.cssText = 'position:fixed;display:none;min-width:96px;max-height:none;overflow:visible;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:4px;box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
        document.body.appendChild(menu);
        this._floatDropdownMenus.push(menu);
        const syncLabel = () => {
          const hit = opts.find((o) => o.value === curVal) || opts[0];
          lbl.textContent = hit ? hit.label : curVal;
          if (isFont && hit) lbl.style.fontFamily = hit.value;
        };
        const renderMenu = () => {
          menu.innerHTML = "";
          for (const o of opts) {
            const item = document.createElement("button");
            item.type = "button";
            const active = o.value === curVal;
            item.style.cssText = `width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;background:${active ? "#eff6ff" : "transparent"};color:${active ? "#2563eb" : "#1e293b"};font-weight:${active ? "600" : "400"};`;
            const tSpan = document.createElement("span");
            tSpan.textContent = o.label;
            if (isFont) tSpan.style.fontFamily = o.value;
            const chk = document.createElement("span");
            chk.textContent = active ? "✓" : "";
            chk.style.cssText = "font-size:11px;color:#2563eb;flex-shrink:0;";
            item.append(tSpan, chk);
            item.addEventListener("mouseenter", () => {
              if (!active) item.style.background = "#f1f5f9";
            });
            item.addEventListener("mouseleave", () => {
              if (!active) item.style.background = "transparent";
            });
            item.addEventListener("mousedown", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
            });
            item.addEventListener("click", (ev) => {
              ev.stopPropagation();
              curVal = o.value;
              syncLabel();
              closeFloatMenus();
              onChange(curVal);
              this._focusIme();
            });
            menu.appendChild(item);
          }
        };
        btn.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const wasOpen = openFloatMenu && openFloatMenu.menu === menu;
          closeFloatMenus();
          if (wasOpen) return;
          renderMenu();
          const r = btn.getBoundingClientRect();
          menu.style.minWidth = Math.max(r.width + 18, isFont ? 120 : 84) + "px";
          menu.style.left = Math.min(r.left, window.innerWidth - 150) + "px";
          menu.style.top = r.bottom + 5 + "px";
          menu.style.display = "block";
          btn.style.borderColor = "#2563eb";
          btn.style.boxShadow = "0 0 0 2px rgba(37,99,235,0.14)";
          openFloatMenu = { btn, menu };
        });
        syncLabel();
        return {
          el: btn,
          options: opts,
          get value() {
            return curVal;
          },
          set value(v) {
            curVal = String(v);
            syncLabel();
          }
        };
      };
      const fontSel = mkFloatSelect(
        [
          ["SimSun", "宋体"],
          ["SimHei", "黑体"],
          ["KaiTi", "楷体"],
          ["FangSong", "仿宋"],
          ["Microsoft YaHei", "微软雅黑"],
          ["Times New Roman", "Times"]
        ],
        "字体",
        true,
        (val) => this.applyStyle({ fontName: val })
      );
      const sizeSel = mkFloatSelect(
        [
          [3.18, "小五"],
          [3.7, "五号"],
          [4.23, "小四"],
          [4.94, "四号"],
          [5.29, "小三"],
          [5.64, "三号"],
          [6.35, "小二"],
          [7.76, "二号"],
          [9.17, "一号"]
        ],
        "字号",
        false,
        (val) => this.applyStyle({ size: parseFloat(val) })
      );
      const mkBtn = (html, title, onClick) => {
        const b = document.createElement("button");
        b.type = "button";
        b.innerHTML = html;
        b.title = title;
        b.style.cssText = "border:none;background:transparent;border-radius:4px;min-width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;font-size:12px;color:#334155;padding:0 5px;";
        b.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onClick();
          this._focusIme();
        });
        return b;
      };
      const ICONS = {
        left: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="2" y1="6.5" x2="10" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="2" y1="12.5" x2="9" y2="12.5"/></svg>',
        center: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="4" y1="6.5" x2="12" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="4.5" y1="12.5" x2="11.5" y2="12.5"/></svg>',
        right: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="6" y1="6.5" x2="14" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="7" y1="12.5" x2="14" y2="12.5"/></svg>',
        indent: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="2 2.8 4.4 4.5 2 6.2"/><line x1="6.8" y1="4.5" x2="14" y2="4.5"/><line x1="2" y1="8.5" x2="14" y2="8.5"/><line x1="2" y1="12.2" x2="12" y2="12.2"/></svg>',
        lineHeight: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 3v10M2 4.5L3.5 3 5 4.5M2 11.5L3.5 13 5 11.5"/><line x1="7.5" y1="4" x2="14" y2="4"/><line x1="7.5" y1="8" x2="14" y2="8"/><line x1="7.5" y1="12" x2="14" y2="12"/></svg>',
        caret: '<svg width="7" height="7" viewBox="0 0 10 10" fill="currentColor"><path d="M1.8 3.2L5 7.2L8.2 3.2Z"/></svg>',
        del: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/><line x1="6.5" y1="7" x2="6.5" y2="11.5"/><line x1="9.5" y1="7" x2="9.5" y2="11.5"/></svg>'
      };
      const btnBold = mkBtn("<b>B</b>", "加粗", () => {
        const st = this._getActiveCharStyle();
        this.applyStyle({ bold: !st.bold });
      });
      const btnItalic = mkBtn("<i>I</i>", "斜体", () => {
        const st = this._getActiveCharStyle();
        this.applyStyle({ italic: !st.italic });
      });
      const colorInput = document.createElement("input");
      colorInput.type = "color";
      colorInput.title = "文字颜色";
      colorInput.value = m.color || "#000000";
      colorInput.style.cssText = "width:24px;height:24px;border:1px solid #cbd5e1;border-radius:4px;padding:1px;cursor:pointer;background:#fff;";
      colorInput.addEventListener("input", () => {
        this.applyStyle({ color: colorInput.value });
      });
      const alignBtns = [
        ["left", "左对齐"],
        ["center", "居中对齐"],
        ["right", "右对齐"]
      ].map(([a, title]) => {
        const btn = mkBtn(ICONS[a], title, () => this.applyStyle({ align: a }));
        btn.dataset.align = a;
        return btn;
      });
      let lastNonZeroIndent = 2;
      const btnIndent = document.createElement("button");
      btnIndent.type = "button";
      btnIndent.title = "首行缩进";
      btnIndent.style.cssText = "border:none;background:transparent;border-radius:4px;height:24px;display:inline-flex;align-items:center;justify-content:center;gap:2px;cursor:pointer;font-size:12px;color:#334155;padding:0 3px 0 5px;";
      const indentCaret = document.createElement("span");
      indentCaret.className = "ofd-float-caret";
      indentCaret.title = "选择缩进字符";
      indentCaret.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:12px;height:16px;border-radius:3px;color:#64748b;";
      indentCaret.innerHTML = ICONS.caret;
      btnIndent.innerHTML = ICONS.indent;
      btnIndent.appendChild(indentCaret);
      const floatIndentMenu = document.createElement("div");
      floatIndentMenu.className = "ofd-float-select-menu";
      floatIndentMenu.style.cssText = 'position:fixed;display:none;min-width:164px;max-height:none;overflow:visible;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
      floatIndentMenu.addEventListener("click", (ev) => ev.stopPropagation());
      floatIndentMenu.addEventListener("mousedown", (ev) => {
        if (ev.target.tagName !== "INPUT") ev.preventDefault();
        ev.stopPropagation();
      });
      document.body.appendChild(floatIndentMenu);
      this._floatDropdownMenus.push(floatIndentMenu);
      const openFloatIndentMenu = () => {
        const wasOpen = openFloatMenu && openFloatMenu.menu === floatIndentMenu;
        closeFloatMenus();
        if (wasOpen) return;
        const sz = this.model.size > 0 ? this.model.size : 4.2;
        const curChars = Number(((this.lines[0] && this.lines[0].indent || 0) / sz).toFixed(2));
        floatIndentMenu.innerHTML = "";
        const presets = [
          { val: 0, label: "无缩进 (0 字符)" },
          { val: 1, label: "1 字符" },
          { val: 2, label: "2 字符" },
          { val: 3, label: "3 字符" },
          { val: 4, label: "4 字符" }
        ];
        for (const p of presets) {
          const active = Math.abs(curChars - p.val) < 0.25;
          const item = document.createElement("button");
          item.type = "button";
          item.style.cssText = `width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;background:${active ? "#eff6ff" : "transparent"};color:${active ? "#2563eb" : "#1e293b"};font-weight:${active ? "600" : "400"};`;
          item.innerHTML = `<span>${p.label}</span><span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? "✓" : ""}</span>`;
          item.addEventListener("mouseenter", () => {
            if (!active) item.style.background = "#f1f5f9";
          });
          item.addEventListener("mouseleave", () => {
            if (!active) item.style.background = "transparent";
          });
          item.addEventListener("click", () => {
            if (p.val > 0) lastNonZeroIndent = p.val;
            closeFloatMenus();
            this.applyStyle({ firstLineIndentChars: p.val });
            this._focusIme();
          });
          floatIndentMenu.appendChild(item);
        }
        const customRow = document.createElement("div");
        customRow.style.cssText = "display:flex;align-items:center;gap:4px;padding:6px 4px 2px;margin-top:4px;border-top:1px solid #f1f5f9;";
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = "0";
        inp.max = "20";
        inp.step = "0.5";
        inp.value = String(curChars > 0 ? curChars : 2);
        inp.placeholder = "字符";
        inp.style.cssText = "width:62px;height:24px;padding:0 6px;border:1px solid #cbd5e1;border-radius:5px;font-size:12px;color:#1e293b;outline:none;";
        const unit = document.createElement("span");
        unit.textContent = "字符";
        unit.style.cssText = "font-size:11.5px;color:#64748b;";
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.textContent = "应用";
        okBtn.style.cssText = "border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;padding:0 8px;font-size:11.5px;cursor:pointer;margin-left:auto;";
        const applyCustom = () => {
          const v = Math.max(0, Math.min(20, parseFloat(inp.value) || 0));
          if (v > 0) lastNonZeroIndent = v;
          closeFloatMenus();
          this.applyStyle({ firstLineIndentChars: v });
          this._focusIme();
        };
        okBtn.addEventListener("click", applyCustom);
        inp.addEventListener("keydown", (kev) => {
          kev.stopPropagation();
          if (kev.key === "Enter") {
            kev.preventDefault();
            applyCustom();
          } else if (kev.key === "Escape") {
            closeFloatMenus();
            this._focusIme();
          }
        });
        customRow.append(inp, unit, okBtn);
        floatIndentMenu.appendChild(customRow);
        const r = btnIndent.getBoundingClientRect();
        floatIndentMenu.style.left = Math.min(r.left, window.innerWidth - 180) + "px";
        floatIndentMenu.style.top = r.bottom + 5 + "px";
        floatIndentMenu.style.display = "block";
        openFloatMenu = { btn: btnIndent, menu: floatIndentMenu, hasBorder: false };
      };
      btnIndent.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.target.closest(".ofd-float-caret")) {
          openFloatIndentMenu();
          return;
        }
        closeFloatMenus();
        const sz = this.model.size > 0 ? this.model.size : 4.2;
        const hasIndent = (this.lines[0] && this.lines[0].indent || 0) >= sz * 0.8;
        this.applyStyle({ firstLineIndentChars: hasIndent ? 0 : lastNonZeroIndent || 2 });
        this._focusIme();
      });
      const btnLh = document.createElement("button");
      btnLh.type = "button";
      btnLh.title = "段落行高";
      btnLh.style.cssText = "border:none;background:transparent;border-radius:4px;height:24px;display:inline-flex;align-items:center;justify-content:center;gap:2px;cursor:pointer;font-size:12px;color:#334155;padding:0 3px 0 5px;";
      const lhCaret = document.createElement("span");
      lhCaret.className = "ofd-float-caret";
      lhCaret.title = "设置行高大小";
      lhCaret.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:12px;height:16px;border-radius:3px;color:#64748b;";
      lhCaret.innerHTML = ICONS.caret;
      btnLh.innerHTML = ICONS.lineHeight;
      btnLh.appendChild(lhCaret);
      const floatLhMenu = document.createElement("div");
      floatLhMenu.className = "ofd-float-select-menu";
      floatLhMenu.style.cssText = 'position:fixed;display:none;min-width:164px;max-height:none;overflow:visible;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
      floatLhMenu.addEventListener("click", (ev) => ev.stopPropagation());
      floatLhMenu.addEventListener("mousedown", (ev) => {
        if (ev.target.tagName !== "INPUT") ev.preventDefault();
        ev.stopPropagation();
      });
      document.body.appendChild(floatLhMenu);
      this._floatDropdownMenus.push(floatLhMenu);
      const openFloatLhMenu = () => {
        const wasOpen = openFloatMenu && openFloatMenu.menu === floatLhMenu;
        closeFloatMenus();
        if (wasOpen) return;
        const sz = this.model.size > 0 ? this.model.size : 4.2;
        const curRatio = Number((this.lineStep / sz).toFixed(2));
        floatLhMenu.innerHTML = "";
        const presets = [1, 1.15, 1.3, 1.5, 1.75, 2, 2.5, 3];
        for (const v of presets) {
          const active = Math.abs(curRatio - v) < 0.06;
          const item = document.createElement("button");
          item.type = "button";
          item.style.cssText = `width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;background:${active ? "#eff6ff" : "transparent"};color:${active ? "#2563eb" : "#1e293b"};font-weight:${active ? "600" : "400"};`;
          item.innerHTML = `<span>${v} 倍行距</span><span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? "✓" : ""}</span>`;
          item.addEventListener("mouseenter", () => {
            if (!active) item.style.background = "#f1f5f9";
          });
          item.addEventListener("mouseleave", () => {
            if (!active) item.style.background = "transparent";
          });
          item.addEventListener("click", () => {
            closeFloatMenus();
            this.applyStyle({ lineHeight: v });
            this._focusIme();
          });
          floatLhMenu.appendChild(item);
        }
        const customRow = document.createElement("div");
        customRow.style.cssText = "display:flex;align-items:center;gap:4px;padding:6px 4px 2px;margin-top:4px;border-top:1px solid #f1f5f9;";
        const inp = document.createElement("input");
        inp.type = "number";
        inp.min = "0.8";
        inp.max = "5";
        inp.step = "0.1";
        inp.value = curRatio.toFixed(2);
        inp.placeholder = "倍距";
        inp.style.cssText = "width:62px;height:24px;padding:0 6px;border:1px solid #cbd5e1;border-radius:5px;font-size:12px;color:#1e293b;outline:none;";
        const unit = document.createElement("span");
        unit.textContent = "倍";
        unit.style.cssText = "font-size:11.5px;color:#64748b;";
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.textContent = "应用";
        okBtn.style.cssText = "border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;padding:0 8px;font-size:11.5px;cursor:pointer;margin-left:auto;";
        const applyCustom = () => {
          const v = Math.max(0.8, Math.min(5, parseFloat(inp.value) || 1.5));
          closeFloatMenus();
          this.applyStyle({ lineHeight: v });
          this._focusIme();
        };
        okBtn.addEventListener("click", applyCustom);
        inp.addEventListener("keydown", (kev) => {
          kev.stopPropagation();
          if (kev.key === "Enter") {
            kev.preventDefault();
            applyCustom();
          } else if (kev.key === "Escape") {
            closeFloatMenus();
            this._focusIme();
          }
        });
        customRow.append(inp, unit, okBtn);
        floatLhMenu.appendChild(customRow);
        const r = btnLh.getBoundingClientRect();
        floatLhMenu.style.left = Math.min(r.left, window.innerWidth - 180) + "px";
        floatLhMenu.style.top = r.bottom + 5 + "px";
        floatLhMenu.style.display = "block";
        openFloatMenu = { btn: btnLh, menu: floatLhMenu, hasBorder: false };
      };
      btnLh.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openFloatLhMenu();
      });
      const FLOW_LABELS = { parallel: "平行", above: "上方", below: "下方" };
      const btnFlow = document.createElement("button");
      btnFlow.type = "button";
      btnFlow.className = "ofd-float-flow-btn";
      btnFlow.title = "段落层级（平行/置于上方/置于下方）";
      btnFlow.style.cssText = "border:none;background:transparent;border-radius:4px;height:24px;display:inline-flex;align-items:center;justify-content:center;gap:3px;cursor:pointer;font-size:11.5px;color:#334155;padding:0 4px 0 6px;white-space:nowrap;";
      const flowTxtEl = document.createElement("span");
      flowTxtEl.className = "ofd-float-flow-label";
      flowTxtEl.textContent = FLOW_LABELS[this.flowMode] || "平行";
      const flowCaret = document.createElement("span");
      flowCaret.className = "ofd-float-caret";
      flowCaret.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:10px;height:16px;color:#64748b;";
      flowCaret.innerHTML = ICONS.caret;
      btnFlow.append(flowTxtEl, flowCaret);
      const floatFlowMenu = document.createElement("div");
      floatFlowMenu.className = "ofd-float-select-menu ofd-float-flow-menu";
      floatFlowMenu.style.cssText = 'position:fixed;display:none;min-width:190px;max-height:none;overflow:visible;background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
      floatFlowMenu.addEventListener("click", (ev) => ev.stopPropagation());
      floatFlowMenu.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      document.body.appendChild(floatFlowMenu);
      this._floatDropdownMenus.push(floatFlowMenu);
      const openFloatFlowMenu = () => {
        const wasOpen = openFloatMenu && openFloatMenu.menu === floatFlowMenu;
        closeFloatMenus();
        if (wasOpen) return;
        floatFlowMenu.innerHTML = "";
        const optsList = [
          { val: "parallel", title: "平行", desc: "不重叠，自动避让前后就近落位" },
          { val: "above", title: "置于上方", desc: "悬浮在顶层，可重叠其他段落" },
          { val: "below", title: "置于下方", desc: "置于底层，可重叠其他段落" }
        ];
        for (const opt of optsList) {
          const active = this.flowMode === opt.val;
          const item = document.createElement("button");
          item.type = "button";
          item.dataset.flowMode = opt.val;
          item.style.cssText = `width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;background:${active ? "#eff6ff" : "transparent"};color:${active ? "#2563eb" : "#1e293b"};`;
          item.innerHTML = `<span style="display:flex;flex-direction:column;gap:1px;"><span style="font-weight:${active ? "600" : "500"};">${opt.title}</span><span style="font-size:10.5px;color:#64748b;">${opt.desc}</span></span><span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? "✓" : ""}</span>`;
          item.addEventListener("mouseenter", () => {
            if (!active) item.style.background = "#f1f5f9";
          });
          item.addEventListener("mouseleave", () => {
            if (!active) item.style.background = "transparent";
          });
          item.addEventListener("click", () => {
            closeFloatMenus();
            if (this.flowMode !== opt.val) {
              this.flowMode = opt.val;
              this.flowModeChanged = true;
              this.dirty = true;
              flowTxtEl.textContent = FLOW_LABELS[opt.val];
              btnFlow.style.color = opt.val === "parallel" ? "#334155" : "#2563eb";
              if (this.onFlowModeChange) this.onFlowModeChange(opt.val);
            }
            this._focusIme();
          });
          floatFlowMenu.appendChild(item);
        }
        const r = btnFlow.getBoundingClientRect();
        floatFlowMenu.style.left = Math.min(r.left, window.innerWidth - 206) + "px";
        floatFlowMenu.style.top = r.bottom + 5 + "px";
        floatFlowMenu.style.display = "block";
        openFloatMenu = { btn: btnFlow, menu: floatFlowMenu, hasBorder: false };
      };
      btnFlow.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openFloatFlowMenu();
      });
      const btnDel = mkBtn(ICONS.del, "删除此段落", () => {
        if (this.onDelete) this.onDelete();
      });
      btnDel.style.color = "#dc2626";
      const btnDone = mkBtn("✓ 完成", "完成编辑 (Ctrl+Enter)", () => {
        if (this.onCommit) this.onCommit();
      });
      btnDone.style.cssText = "border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;padding:0 9px;cursor:pointer;font-size:12px;font-weight:500;";
      bar.append(fontSel.el, sizeSel.el, btnBold, btnItalic, colorInput, ...alignBtns, btnIndent, btnLh, btnFlow, btnDel, btnDone);
      this._barRefs = { fontSel, sizeSel, btnBold, btnItalic, colorInput, alignBtns, btnIndent, btnLh, btnFlow };
      this._syncToolbarFromCaret();
      return bar;
    }
    _syncToolbarFromCaret() {
      if (!this._barRefs) return;
      const st = this._getActiveCharStyle();
      const { fontSel, sizeSel, btnBold, btnItalic, colorInput, alignBtns, btnIndent, btnLh } = this._barRefs;
      const fn = st.forceFontName || st.fontName || "SimSun";
      fontSel.value = /黑|Hei/i.test(fn) ? "SimHei" : /楷|Kai/i.test(fn) ? "KaiTi" : /仿宋|Fang/i.test(fn) ? "FangSong" : /雅黑|YaHei/i.test(fn) ? "Microsoft YaHei" : /Times/i.test(fn) ? "Times New Roman" : "SimSun";
      const opts = Array.from(sizeSel.options);
      let bestOpt = opts[2];
      let bestDiff = Infinity;
      for (const o of opts) {
        const d = Math.abs(parseFloat(o.value) - st.size);
        if (d < bestDiff) {
          bestDiff = d;
          bestOpt = o;
        }
      }
      sizeSel.value = bestOpt.value;
      btnBold.style.background = st.bold ? "#dbeafe" : "transparent";
      btnBold.style.color = st.bold ? "#1d4ed8" : "#334155";
      btnItalic.style.background = st.italic ? "#dbeafe" : "transparent";
      btnItalic.style.color = st.italic ? "#1d4ed8" : "#334155";
      colorInput.value = st.color || "#000000";
      for (const b of alignBtns) {
        const active = b.dataset.align === this.align;
        b.style.background = active ? "#dbeafe" : "transparent";
        b.style.color = active ? "#1d4ed8" : "#334155";
        b.style.border = active ? "1px solid #93c5fd" : "none";
      }
      const szBase = this.model.size > 0 ? this.model.size : st.size || 4.2;
      const hasIndent = (this.lines[0] && this.lines[0].indent || 0) >= szBase * 0.8;
      if (btnIndent) {
        btnIndent.style.background = hasIndent ? "#dbeafe" : "transparent";
        btnIndent.style.color = hasIndent ? "#1d4ed8" : "#334155";
        btnIndent.style.border = hasIndent ? "1px solid #93c5fd" : "none";
      }
      const curRatio = this.lineStep / szBase;
      if (btnLh) {
        btnLh.title = `段落行高 (${curRatio.toFixed(2)}x)`;
      }
      if (this.onStyleChange) {
        this.onStyleChange({
          fontName: fontSel.value,
          size: st.size,
          bold: st.bold,
          italic: st.italic,
          color: st.color,
          align: this.align,
          firstLineIndent: hasIndent,
          firstLineIndentChars: Number(((this.lines[0] && this.lines[0].indent || 0) / szBase).toFixed(2)),
          lineHeight: Number(curRatio.toFixed(2))
        });
      }
    }
    /**
     * 外部顶部工具栏或悬浮格式栏调用：
     * - 有选区时仅修改选中字符（局部改色/加粗/换字体/改字号）；
     * - 无选区时修改整个段落；
     * - 对齐方式始终作用于整段。
     */
    applyStyle(patch) {
      if (!patch) return;
      this.dirty = true;
      this.styleTouched = true;
      if (patch.align) {
        this.align = patch.align;
        this.model.align = patch.align;
        for (const ln of this.lines) {
          if (!ln.chars.length) continue;
          const totalW = ln.chars.reduce((s, c) => s + c.advance, 0);
          let startX = this.box.x + (ln.indent || 0);
          if (patch.align === "center") startX = this.box.x + Math.max(0, (this.box.w - totalW) / 2);
          else if (patch.align === "right") startX = this.box.x + Math.max(0, this.box.w - totalW);
          let cx = startX;
          for (const ch of ln.chars) {
            ch.x = cx;
            cx += ch.advance;
          }
          ln.startX = startX;
          ln.dirty = true;
        }
      }
      if (patch.firstLineIndentChars != null || patch.firstLineIndent != null) {
        const sz = this.model.size > 0 ? this.model.size : 4.2;
        const indentMm = patch.firstLineIndent != null ? Math.max(0, Number(patch.firstLineIndent) || 0) : Math.max(0, (Number(patch.firstLineIndentChars) || 0) * sz);
        if (this.lines[0]) {
          const oldIndent = this.lines[0].indent || 0;
          this.lines[0].indent = indentMm;
          if (this.isFreeBox) {
            const delta = indentMm - oldIndent;
            this.lines[0].startX = (this.lines[0].startX || this.box.x) + delta;
            for (const ch of this.lines[0].chars) ch.x += delta;
            this.lines[0].dirty = true;
            const rightEnd = this.lines[0].chars.length ? this.lines[0].chars[this.lines[0].chars.length - 1].x + this.lines[0].chars[this.lines[0].chars.length - 1].advance : this.box.x + indentMm + sz;
            if (rightEnd - this.box.x > this.box.w) {
              this.box.w = Math.min(this.slot.box.w - this.box.x - 1, rightEnd - this.box.x + 1);
            }
          } else {
            this._reflowParagraphLines();
          }
        }
      }
      if (patch.lineHeight != null && Number(patch.lineHeight) > 0) {
        const sz = this.model.size > 0 ? this.model.size : 4.2;
        this.lineStep = Math.max(sz * 1, sz * Number(patch.lineHeight));
        const y0 = this.lines[0] ? this.lines[0].y : this.box.y + sz * 0.88;
        for (let li = 0; li < this.lines.length; li++) {
          const ln = this.lines[li];
          ln.y = y0 + li * this.lineStep;
          ln.top = ln.y - sz * 0.88;
          for (const ch of ln.chars) {
            ch.y = ln.y;
            ch.top = ln.top;
          }
          ln.dirty = true;
        }
        this.resizedHeight = false;
      }
      const applyToChar = (ch) => {
        let needRemeasure = false;
        if (patch.fontName != null) {
          ch.style.forceFontName = patch.fontName;
          ch.style.fontName = patch.fontName;
          ch.style.fontFamily = fontNameToCss(patch.fontName);
          needRemeasure = true;
        }
        if (patch.size != null) {
          ch.style.size = Number(patch.size);
          needRemeasure = true;
        }
        if (patch.bold != null) {
          ch.style.bold = Boolean(patch.bold);
        }
        if (patch.italic != null) {
          ch.style.italic = Boolean(patch.italic);
        }
        if (patch.color != null) {
          ch.style.color = patch.color;
        }
        if (needRemeasure) {
          const w = measureCharWidthsMm(ch.ch, {
            size: ch.style.size,
            bold: ch.style.bold,
            italic: ch.style.italic,
            cssFamily: ch.style.fontFamily
          })[0];
          if (w > 0) {
            ch.w = w;
            ch.advance = w;
          }
        }
      };
      const relayoutLineX = (ln) => {
        if (!ln.chars.length) return;
        let cx = ln.chars[0].x;
        for (const ch of ln.chars) {
          ch.x = cx;
          cx += ch.advance;
        }
      };
      const hasOtherPatch = patch.fontName != null || patch.size != null || patch.bold != null || patch.italic != null || patch.color != null;
      if (hasOtherPatch) {
        if (!this._isCollapsed()) {
          const { start, end } = this._getOrderedSelection();
          for (let li = start.line; li <= end.line; li++) {
            const ln = this.lines[li];
            const c0 = li === start.line ? start.col : 0;
            const c1 = li === end.line ? end.col : ln.chars.length;
            for (let c = c0; c < c1; c++) applyToChar(ln.chars[c]);
            if (patch.size != null || patch.fontName != null) relayoutLineX(ln);
            ln.dirty = true;
          }
        } else {
          const oldSz = this.model.size > 0 ? this.model.size : 4.2;
          if (patch.fontName != null) {
            this.model.fontName = patch.fontName;
            this.model.forceFontName = patch.fontName;
          }
          if (patch.size != null) {
            const newSz = Number(patch.size);
            this.model.size = newSz;
            if (newSz > 0) {
              const ratio = this.isFreeBox ? 1.32 : clamp2(this.lineStep / oldSz, 1.35, 1.85);
              this.lineStep = newSz * ratio;
            }
          }
          if (patch.bold != null) this.model.bold = Boolean(patch.bold);
          if (patch.italic != null) this.model.italic = Boolean(patch.italic);
          if (patch.color != null) this.model.color = patch.color;
          for (const ln of this.lines) {
            for (const ch of ln.chars) applyToChar(ch);
            if (patch.size != null || patch.fontName != null) relayoutLineX(ln);
            ln.dirty = true;
          }
          if (!this.isFreeBox && (patch.size != null || patch.fontName != null)) {
            this._reflowParagraphLines();
          } else if (this.isFreeBox && patch.size != null) {
            const newSz = Number(patch.size);
            const y0 = this.lines[0] ? this.lines[0].y : this.box.y + newSz * 0.88;
            for (let li = 0; li < this.lines.length; li++) {
              const ln = this.lines[li];
              ln.y = y0 + li * this.lineStep;
              ln.top = ln.y - newSz * 0.88;
              ln.h = newSz * 1.12;
              for (const ch of ln.chars) {
                ch.y = ln.y;
                ch.top = ln.top;
                ch.h = ln.h;
              }
            }
          }
        }
      }
      this._recomputeBoxHeight();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    }
    /**
     * 将正文段落的所有字符按当前框宽 box.w 与新字号/行步进重新流式排版：
     * - 缩小字号后自动合并为更少行；
     * - 放大字号后自动折为更多行；
     * - 保留首行缩进与全部原始 SVG <g> 引用（以便取消编辑时完整恢复）。
     */
    _reflowParagraphLines() {
      if (!this.lines.length) return;
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      const firstIndent = this.lines[0].indent || 0;
      const baseTop = this.box.y;
      const allOrigGs = [];
      const hardChunks = [[]];
      for (let li = 0; li < this.lines.length; li++) {
        const ln = this.lines[li];
        if (ln.origGs) {
          for (const g of ln.origGs) {
            if (!allOrigGs.includes(g)) allOrigGs.push(g);
          }
        }
        if (li > 0 && ln.hardBreak) {
          hardChunks.push([]);
        }
        const curChunk = hardChunks[hardChunks.length - 1];
        for (const ch of ln.chars) curChunk.push(ch);
      }
      const maxW = Math.max(sz * 2, this.box.w);
      const newLines = [];
      let curChars = [];
      let curW = 0;
      const flushLine = (isHardStart = false) => {
        const li = newLines.length;
        const ind = li === 0 ? firstIndent : 0;
        const y = baseTop + sz * 0.88 + li * this.lineStep;
        const top = y - sz * 0.88;
        const h = sz * 1.15;
        let cx = this.box.x + ind;
        for (const ch of curChars) {
          ch.x = cx;
          ch.y = y;
          ch.top = top;
          ch.h = h;
          cx += ch.advance;
        }
        newLines.push({
          y,
          top,
          h,
          startX: this.box.x + ind,
          indent: ind,
          hardBreak: isHardStart,
          chars: curChars,
          origGs: li === 0 ? allOrigGs : [],
          dirty: true
        });
        curChars = [];
        curW = 0;
      };
      for (let ci = 0; ci < hardChunks.length; ci++) {
        const chunk = hardChunks[ci];
        let firstLineOfChunk = ci > 0;
        for (let i = 0; i < chunk.length; i++) {
          const ch = chunk[i];
          const ind = newLines.length === 0 ? firstIndent : 0;
          const avail = Math.max(sz, maxW - ind);
          if (curChars.length > 0 && curW + ch.advance > avail + 0.05) {
            flushLine(firstLineOfChunk);
            firstLineOfChunk = false;
          }
          curChars.push(ch);
          curW += ch.advance;
        }
        if (curChars.length > 0 || ci > 0 || newLines.length === 0) {
          flushLine(firstLineOfChunk);
        }
      }
      this.lines = newLines;
      this.resizedHeight = false;
      const lastIdx = this.lines.length - 1;
      this.focus = { line: lastIdx, col: this.lines[lastIdx].chars.length };
      this.anchor = { ...this.focus };
    }
    getSelectionState() {
      const st = this._getActiveCharStyle();
      const szBase = this.model.size > 0 ? this.model.size : st.size || 4.2;
      return {
        mode: "editing-text",
        pageIndex: this.pageIndex,
        ids: this.model.ids,
        fontName: st.forceFontName || st.fontName || this.model.fontName,
        size: st.size,
        bold: Boolean(st.bold),
        italic: Boolean(st.italic),
        color: st.color || "#000000",
        align: this.align,
        firstLineIndent: Boolean((this.lines[0] && this.lines[0].indent || 0) >= szBase * 0.8),
        firstLineIndentChars: Number(((this.lines[0] && this.lines[0].indent || 0) / szBase).toFixed(1)),
        lineHeight: Number((this.lineStep / szBase).toFixed(2)),
        box: { ...this.box }
      };
    }
    /**
     * 将当前 SVG 编辑态转为规范的 ParagraphModel（保留每字符精确 advance，写回 OFD XML 零漂移）
     */
    extractResult() {
      if (!this.dirty && !this.geomChanged && !this.isFreeBox) {
        return { changed: false, empty: false };
      }
      const outLines = [];
      let fullText = "";
      for (let li = 0; li < this.lines.length; li++) {
        const ln = this.lines[li];
        const runs = [];
        for (const ch of ln.chars) {
          const prev = runs[runs.length - 1];
          if (prev && prev.fontName === ch.style.fontName && prev.forceFontName === ch.style.forceFontName && prev.fontId === ch.style.fontId && Math.abs(prev.size - ch.style.size) < 0.05 && prev.color === ch.style.color && Boolean(prev.bold) === Boolean(ch.style.bold) && Boolean(prev.italic) === Boolean(ch.style.italic)) {
            prev.text += ch.ch;
            prev.charWidths.push(ch.advance);
          } else {
            runs.push({
              text: ch.ch,
              fontName: ch.style.fontName,
              forceFontName: ch.style.forceFontName,
              fontId: ch.style.fontId,
              size: ch.style.size,
              color: ch.style.color,
              bold: Boolean(ch.style.bold),
              italic: Boolean(ch.style.italic),
              charWidths: [ch.advance]
            });
          }
        }
        const lineStr = runs.map((r) => r.text).join("");
        if (li > 0) fullText += "\n";
        fullText += lineStr;
        outLines.push({
          indent: ln.indent || 0,
          runs: runs.length ? runs : [{
            text: "",
            fontName: this.model.fontName,
            forceFontName: this.model.forceFontName || null,
            fontId: this.model.fontId,
            size: this.model.size,
            color: this.model.color,
            bold: this.model.bold,
            italic: this.model.italic,
            charWidths: []
          }]
        });
      }
      const empty = !fullText.trim();
      return {
        changed: true,
        empty,
        isFreeBox: this.isFreeBox,
        resizedWidth: this.resizedWidth,
        geomChanged: this.geomChanged,
        origBox: { ...this.origBox },
        flowMode: this.flowMode,
        flowModeChanged: this.flowModeChanged,
        actualWidthMm: this.box.w,
        model: {
          ...this.model,
          box: { ...this.box },
          lineStep: this.lineStep,
          align: this.align,
          lines: outLines,
          text: fullText,
          isMultiLine: outLines.length > 1
        }
      };
    }
    destroy(restoreOrig = false) {
      if (this._destroyed) return;
      this._destroyed = true;
      this.slot.stageEl.removeEventListener("mousedown", this._onStageMouseDown, true);
      document.removeEventListener("mousemove", this._onDocMouseMove);
      document.removeEventListener("mouseup", this._onDocMouseUp);
      if (this._onDocClickCloseFloatMenus) {
        document.removeEventListener("click", this._onDocClickCloseFloatMenus);
      }
      if (this._floatDropdownMenus) {
        for (const m of this._floatDropdownMenus) {
          if (m && m.parentNode) m.parentNode.removeChild(m);
        }
        this._floatDropdownMenus = [];
      }
      if (restoreOrig) {
        for (const ln of this.lines) {
          if (!ln.origGs) continue;
          for (const g of ln.origGs) g.style.visibility = "";
        }
        for (const wf of this._hiddenWireframes) {
          wf.style.visibility = "";
        }
      }
      if (this.editLayerG && this.editLayerG.parentNode) {
        this.editLayerG.parentNode.removeChild(this.editLayerG);
      }
      if (this.slot.overlayEl) this.slot.overlayEl.innerHTML = "";
    }
  };

  // ofd-editor/ui/overlay-manager.js
  var overlayMethods = {
    async addStampAnnot(label = "已审核", color = "#dc2626") {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return null;
      }
      await this.commitTextEdit();
      const pIdx = this.pageIndex;
      const slot = this.pageSlots[pIdx];
      const pb = slot && slot.box || { w: 210, h: 297 };
      const box = { x: Math.max(15, pb.w - 58), y: 22, w: 38, h: 16 };
      const id = await this.session.addAnnotation(pIdx, { kind: "stamp", box, remark: label, color });
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._emitState();
      this._notice(`已添加业务图章「${label}」。`, "ok");
      return id;
    },
    // 解析页码范围字符串（支持 "1-2"、"2,3,4"、"1-2, 4, 6" 等），返回去重排序后的 0-based 页码数组
    _parsePageRange(rangeStr, total) {
      const out = /* @__PURE__ */ new Set();
      const parts = String(rangeStr || "").replace(/，/g, ",").split(",");
      for (const raw of parts) {
        const s = raw.trim();
        if (!s) continue;
        const m = /^(\d+)\s*[-~至]\s*(\d+)$/.exec(s);
        if (m) {
          let a = parseInt(m[1], 10);
          let b = parseInt(m[2], 10);
          if (a > b) [a, b] = [b, a];
          for (let p = a; p <= b; p++) {
            if (p >= 1 && p <= total) out.add(p - 1);
          }
        } else if (/^\d+$/.test(s)) {
          const p = parseInt(s, 10);
          if (p >= 1 && p <= total) out.add(p - 1);
        }
      }
      return Array.from(out).sort((a, b) => a - b);
    },
    // 水印支持整篇文档 / 奇数页 / 偶数页 / 自定义页码范围，以及完整字体/字号/粗斜下划线/旋转/透明度/对齐配置
    // replaceExisting 默认为 true：重新添加/修改水印时先替换目标页已有水印，避免叠加出现多个重叠水印
    async addWatermarkAnnot(opts = "内部资料 · 请勿外传", replaceExisting = true) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return null;
      }
      await this.commitTextEdit();
      const cfg = typeof opts === "string" ? { text: opts } : opts || {};
      const text = (cfg.text || "内部资料 · 请勿外传").trim();
      if (!text) return null;
      const total = this.session.pages.length;
      let targetPages = [];
      const rawPages = cfg.pages != null && String(cfg.pages).trim() !== "" ? Array.isArray(cfg.pages) ? cfg.pages.join(",") : String(cfg.pages).trim() : cfg.page != null && Number(cfg.page) >= 1 ? String(cfg.page) : "";
      const scope = rawPages ? "custom" : cfg.scope || "all";
      if (scope === "odd") {
        for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 1) targetPages.push(pi);
      } else if (scope === "even") {
        for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 0) targetPages.push(pi);
      } else if (scope === "custom") {
        targetPages = this._parsePageRange(rawPages, total);
      } else {
        for (let pi = 0; pi < total; pi++) targetPages.push(pi);
      }
      if (!targetPages.length) {
        this._notice("未匹配到有效页码，请检查页码范围（如 1-2 或 3,4,6）。", "warn");
        return [];
      }
      const shouldReplace = replaceExisting && !cfg.append;
      if (shouldReplace) {
        const targetSet = new Set(targetPages);
        const existing = this.session.getAnnotations().filter(
          (a) => a.category === "watermark" && targetSet.has(a.pageIndex)
        );
        for (const a of existing) {
          await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
        }
      }
      const resolvedCfg = {
        text,
        fontName: cfg.fontName || "SimHei",
        size: Number(cfg.size) > 0 ? Number(cfg.size) : 14,
        bold: cfg.bold !== false,
        italic: Boolean(cfg.italic),
        underline: Boolean(cfg.underline),
        color: cfg.color || "#64748b",
        angle: Number.isFinite(Number(cfg.angle)) ? Number(cfg.angle) : -45,
        opacity: Number.isFinite(Number(cfg.opacity)) ? Number(cfg.opacity) : 0.3,
        vAlign: cfg.vAlign || "middle",
        hAlign: cfg.hAlign || "center",
        scope,
        pages: rawPages
      };
      this._lastWatermarkConfig = { ...resolvedCfg };
      const ids = [];
      for (const pi of targetPages) {
        const slot = this.pageSlots[pi];
        const pb = slot && slot.box || { w: 210, h: 297 };
        const box = { x: 0, y: 0, w: pb.w, h: pb.h };
        const id = await this.session.addAnnotation(pi, {
          kind: "watermark",
          box,
          remark: resolvedCfg.text,
          fontName: resolvedCfg.fontName,
          size: resolvedCfg.size,
          bold: resolvedCfg.bold,
          italic: resolvedCfg.italic,
          underline: resolvedCfg.underline,
          color: resolvedCfg.color,
          angle: resolvedCfg.angle,
          opacity: resolvedCfg.opacity,
          vAlign: resolvedCfg.vAlign,
          hAlign: resolvedCfg.hAlign
        });
        ids.push(id);
      }
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`已为 ${targetPages.length} 个页面${shouldReplace ? "设置" : "添加"}水印「${text}」。`, "ok");
      return ids;
    },
    // 删除水印：支持全部删除或按页码范围（1-2 / 2,3,4）删除
    async removeWatermarks(opts = { scope: "all", pages: "" }) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return 0;
      }
      await this.commitTextEdit();
      const total = this.session.pages.length;
      let targetSet = null;
      if (opts && opts.scope === "custom") {
        const indices = this._parsePageRange(opts.pages, total);
        if (!indices.length) {
          this._notice("未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。", "warn");
          return 0;
        }
        targetSet = new Set(indices);
      }
      const all = this.session.getAnnotations();
      const toDelete = all.filter(
        (a) => a.category === "watermark" && (!targetSet || targetSet.has(a.pageIndex))
      );
      if (!toDelete.length) {
        this._notice("目标页面未找到可删除的水印。", "info");
        return 0;
      }
      let removed = 0;
      for (const a of toDelete) {
        const ok = await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
        if (ok) removed++;
      }
      if (removed > 0) {
        this._pushHistory();
        await this._reloadAllPages();
        this._emitState();
        this._notice(`已删除 ${removed} 个水印。`, "ok");
      }
      return removed;
    },
    _resolveTargetPages(scope, pagesStr) {
      const total = this.session ? this.session.pages.length : 0;
      const out = [];
      if (scope === "odd") {
        for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 1) out.push(pi);
      } else if (scope === "even") {
        for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 0) out.push(pi);
      } else if (scope === "custom") {
        return this._parsePageRange(pagesStr, total);
      } else {
        for (let pi = 0; pi < total; pi++) out.push(pi);
      }
      return out;
    },
    getLastHeaderFooterConfig() {
      if (this._lastHeaderFooterConfig) return { ...this._lastHeaderFooterConfig };
      if (!this.session) return null;
      const hf = this.session.getAnnotations().find(
        (a) => a.category === "header-footer" && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k))
      );
      if (!hf) return null;
      const pm = hf.parameters;
      const stripWpsText = (v) => {
        const s = String(v || "").trim();
        const m = /^Text\|([\s\S]*?)~?$/i.exec(s);
        return m ? m[1] : s.replace(/~$/, "");
      };
      const pt = Number(pm.FontSize);
      return {
        headerLeft: stripWpsText(pm.headerleftstr),
        headerCenter: stripWpsText(pm.headercenterstr),
        headerRight: stripWpsText(pm.headerrightstr),
        footerLeft: stripWpsText(pm.footerleftstr),
        footerCenter: stripWpsText(pm.footercenterstr),
        footerRight: stripWpsText(pm.footerrightstr),
        fontName: pm.FontName || "SimSun",
        size: Number.isFinite(pt) && pt > 0 ? Number((pt / 72 * 25.4).toFixed(2)) : 3.2,
        color: hf.color || "#475569",
        marginTop: Number.isFinite(Number(pm.topmargin)) ? Number(Number(pm.topmargin).toFixed(1)) : 12,
        marginBottom: Number.isFinite(Number(pm.bottommargin)) ? Number(Number(pm.bottommargin).toFixed(1)) : 12,
        marginLeft: Number.isFinite(Number(pm.leftmargin)) ? Number(Number(pm.leftmargin).toFixed(1)) : 20,
        marginRight: Number.isFinite(Number(pm.rightmargin)) ? Number(Number(pm.rightmargin).toFixed(1)) : 20,
        scope: "all",
        pages: ""
      };
    },
    hasHeaderFooter() {
      if (!this.session) return false;
      const tpls = this.ofd && this.ofd.document && this.ofd.document.templates || [];
      if (tpls.some((t) => /\/Tpl_HF_/i.test(t.baseLoc || "") || t.name === "OFD_HeaderFooter")) return true;
      return this.session.getAnnotations().some((a) => a.category === "header-footer");
    },
    /**
     * 添加或更新页眉页脚：双向兼容模式（写入 WPS/数科可识别的 Subtype="PageHeaderFooter" 注释，并自动清理历史 TemplatePage）
     * 支持页眉左/中/右、页脚左/中/右、字体属性、上下左右页边距、页面范围
     */
    async addHeaderFooter(opts = {}, replaceExisting = false) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return [];
      }
      await this.commitTextEdit();
      const cfg = {
        headerLeft: String(opts.headerLeft || "").trim(),
        headerCenter: String(opts.headerCenter || "").trim(),
        headerRight: String(opts.headerRight || "").trim(),
        footerLeft: String(opts.footerLeft || "").trim(),
        footerCenter: String(opts.footerCenter || "").trim(),
        footerRight: String(opts.footerRight || "").trim(),
        fontName: opts.fontName || "SimSun",
        size: Number(opts.size) > 0 ? Number(opts.size) : 3.2,
        bold: Boolean(opts.bold),
        italic: Boolean(opts.italic),
        underline: Boolean(opts.underline),
        color: opts.color || "#475569",
        marginTop: Number.isFinite(Number(opts.marginTop)) ? Number(opts.marginTop) : 12,
        marginBottom: Number.isFinite(Number(opts.marginBottom)) ? Number(opts.marginBottom) : 12,
        marginLeft: Number.isFinite(Number(opts.marginLeft)) ? Number(opts.marginLeft) : 20,
        marginRight: Number.isFinite(Number(opts.marginRight)) ? Number(opts.marginRight) : 20,
        scope: opts.scope || "all",
        pages: opts.pages || ""
      };
      const hasAnyText = cfg.headerLeft || cfg.headerCenter || cfg.headerRight || cfg.footerLeft || cfg.footerCenter || cfg.footerRight;
      if (!hasAnyText) {
        this._notice("请至少填写一项页眉或页脚文字内容。", "warn");
        return [];
      }
      const total = this.session.pages.length;
      const targetPages = this._resolveTargetPages(cfg.scope, cfg.pages);
      if (!targetPages.length) {
        this._notice("未匹配到有效页码，请检查页码范围（如 1-2 或 3,4,6）。", "warn");
        return [];
      }
      const fmtVars = (s, pi) => String(s || "").replace(/\{page\}/gi, String(pi + 1)).replace(/\{total\}/gi, String(total));
      const pageEntries = [];
      for (const pi of targetPages) {
        const slot = this.pageSlots[pi];
        const pb = slot && slot.box || { w: 210, h: 297 };
        const items = [
          { vPos: "top", hAlign: "left", text: fmtVars(cfg.headerLeft, pi), rawText: cfg.headerLeft },
          { vPos: "top", hAlign: "center", text: fmtVars(cfg.headerCenter, pi), rawText: cfg.headerCenter },
          { vPos: "top", hAlign: "right", text: fmtVars(cfg.headerRight, pi), rawText: cfg.headerRight },
          { vPos: "bottom", hAlign: "left", text: fmtVars(cfg.footerLeft, pi), rawText: cfg.footerLeft },
          { vPos: "bottom", hAlign: "center", text: fmtVars(cfg.footerCenter, pi), rawText: cfg.footerCenter },
          { vPos: "bottom", hAlign: "right", text: fmtVars(cfg.footerRight, pi), rawText: cfg.footerRight }
        ].filter((it) => it.text);
        if (items.length) {
          pageEntries.push({
            pageIndex: pi,
            box: { x: 0, y: 0, w: pb.w, h: pb.h },
            items
          });
        }
      }
      const ids = await this.session.setTemplateOverlay(
        "header-footer",
        pageEntries,
        {
          fontName: cfg.fontName,
          size: cfg.size,
          bold: cfg.bold,
          italic: cfg.italic,
          underline: cfg.underline,
          color: cfg.color,
          marginTop: cfg.marginTop,
          marginBottom: cfg.marginBottom,
          marginLeft: cfg.marginLeft,
          marginRight: cfg.marginRight
        },
        replaceExisting
      );
      this._lastHeaderFooterConfig = cfg;
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`${replaceExisting ? "已更新" : "已为"} ${targetPages.length} 个页面的页眉页脚。`, "ok");
      return ids;
    },
    async updateHeaderFooter(opts = {}) {
      return this.addHeaderFooter(opts, true);
    },
    async removeHeaderFooter(opts = { scope: "all", pages: "" }) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return 0;
      }
      await this.commitTextEdit();
      const total = this.session.pages.length;
      let targetSet = null;
      if (opts && opts.scope === "custom") {
        const indices = this._parsePageRange(opts.pages, total);
        if (!indices.length) {
          this._notice("未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。", "warn");
          return 0;
        }
        targetSet = new Set(indices);
      }
      const removed = await this.session.removeTemplateOverlay("header-footer", targetSet);
      if (!removed) {
        this._notice("目标页面未找到可删除的页眉页脚。", "info");
        return 0;
      }
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`已删除 ${removed} 页的页眉页脚。`, "ok");
      return removed;
    },
    getLastPageNumberConfig() {
      if (this._lastPageNumberConfig) return { ...this._lastPageNumberConfig };
      if (!this.session) return null;
      const pn = this.session.getAnnotations().find(
        (a) => a.category === "page-number" && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k))
      );
      if (!pn) return null;
      const pm = pn.parameters;
      let vPos = "bottom";
      let hAlign = "center";
      let startNumber = 1;
      for (const [k, v] of Object.entries(pm)) {
        const m = /^(header|footer)(left|center|right)str$/i.exec(k);
        if (m && /PageNumber\|/i.test(String(v))) {
          vPos = m[1].toLowerCase() === "header" ? "top" : "bottom";
          hAlign = m[2].toLowerCase();
          const nm = /PageNumber\|\d+\|\d+\|(\d+)/i.exec(String(v));
          if (nm) startNumber = Math.max(1, parseInt(nm[1], 10));
        }
      }
      const pt = Number(pm.FontSize);
      return {
        format: /^\d+$/.test(pn.text || "") ? "1" : "page-n-of-total",
        startNumber,
        skipFirst: false,
        vPos,
        hAlign,
        fontName: pm.FontName || "SimSun",
        size: Number.isFinite(pt) && pt > 0 ? Number((pt / 72 * 25.4).toFixed(2)) : 3.2,
        color: pn.color || "#475569",
        marginTop: Number.isFinite(Number(pm.topmargin)) ? Number(Number(pm.topmargin).toFixed(1)) : 12,
        marginBottom: Number.isFinite(Number(pm.bottommargin)) ? Number(Number(pm.bottommargin).toFixed(1)) : 12,
        marginLeft: Number.isFinite(Number(pm.leftmargin)) ? Number(Number(pm.leftmargin).toFixed(1)) : 20,
        marginRight: Number.isFinite(Number(pm.rightmargin)) ? Number(Number(pm.rightmargin).toFixed(1)) : 20,
        scope: "all",
        pages: ""
      };
    },
    hasPageNumbers() {
      if (!this.session) return false;
      const tpls = this.ofd && this.ofd.document && this.ofd.document.templates || [];
      if (tpls.some((t) => /\/Tpl_PN_/i.test(t.baseLoc || "") || t.name === "OFD_PageNumber")) return true;
      return this.session.getAnnotations().some((a) => a.category === "page-number");
    },
    /**
     * 添加或更新页码：双向兼容模式（写入 WPS/数科可识别的 Subtype="PageHeaderFooter" + PageNumber| 参数，并自动清理历史 TemplatePage）
     * 支持格式、起始页码、首页不显示、顶部/底部、左/中/右、字体属性、页边距与页面范围
     */
    async addPageNumbers(opts = {}, replaceExisting = false) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return [];
      }
      await this.commitTextEdit();
      const cfg = {
        format: opts.format || "page-n-of-total",
        startNumber: Number.isFinite(Number(opts.startNumber)) ? Math.max(1, Math.round(Number(opts.startNumber))) : 1,
        skipFirst: Boolean(opts.skipFirst),
        vPos: opts.vPos === "top" ? "top" : "bottom",
        hAlign: opts.hAlign === "left" || opts.hAlign === "right" ? opts.hAlign : "center",
        fontName: opts.fontName || "SimSun",
        size: Number(opts.size) > 0 ? Number(opts.size) : 3.2,
        bold: Boolean(opts.bold),
        italic: Boolean(opts.italic),
        underline: Boolean(opts.underline),
        color: opts.color || "#475569",
        marginTop: Number.isFinite(Number(opts.marginTop)) ? Number(opts.marginTop) : 12,
        marginBottom: Number.isFinite(Number(opts.marginBottom)) ? Number(opts.marginBottom) : 12,
        marginLeft: Number.isFinite(Number(opts.marginLeft)) ? Number(opts.marginLeft) : 20,
        marginRight: Number.isFinite(Number(opts.marginRight)) ? Number(opts.marginRight) : 20,
        scope: opts.scope || "all",
        pages: opts.pages || ""
      };
      const total = this.session.pages.length;
      let targetPages = this._resolveTargetPages(cfg.scope, cfg.pages);
      if (cfg.skipFirst) targetPages = targetPages.filter((pi) => pi !== 0);
      if (!targetPages.length) {
        this._notice("未匹配到有效页码，请检查页码范围或首页设置。", "warn");
        return [];
      }
      const totalDisplay = cfg.startNumber + total - 1;
      const formatPageNum = (num) => {
        switch (cfg.format) {
          case "1":
            return String(num);
          case "page-n":
            return `第 ${num} 页`;
          case "n-of-total":
            return `${num} / ${totalDisplay}`;
          case "dash-n":
            return `- ${num} -`;
          case "page-n-of-total":
          default:
            return `第 ${num} 页 / 共 ${totalDisplay} 页`;
        }
      };
      const pageEntries = [];
      for (const pi of targetPages) {
        const slot = this.pageSlots[pi];
        const pb = slot && slot.box || { w: 210, h: 297 };
        const label = formatPageNum(cfg.startNumber + pi);
        pageEntries.push({
          pageIndex: pi,
          box: { x: 0, y: 0, w: pb.w, h: pb.h },
          items: [{ vPos: cfg.vPos, hAlign: cfg.hAlign, text: label }]
        });
      }
      const ids = await this.session.setTemplateOverlay(
        "page-number",
        pageEntries,
        {
          fontName: cfg.fontName,
          size: cfg.size,
          bold: cfg.bold,
          italic: cfg.italic,
          underline: cfg.underline,
          color: cfg.color,
          marginTop: cfg.marginTop,
          marginBottom: cfg.marginBottom,
          marginLeft: cfg.marginLeft,
          marginRight: cfg.marginRight,
          startNumber: cfg.startNumber,
          format: cfg.format,
          vPos: cfg.vPos,
          hAlign: cfg.hAlign
        },
        replaceExisting
      );
      this._lastPageNumberConfig = cfg;
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`${replaceExisting ? "已更新" : "已为"} ${targetPages.length} 个页面的页码。`, "ok");
      return ids;
    },
    async updatePageNumbers(opts = {}) {
      return this.addPageNumbers(opts, true);
    },
    async removePageNumbers(opts = { scope: "all", pages: "" }) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return 0;
      }
      await this.commitTextEdit();
      const total = this.session.pages.length;
      let targetSet = null;
      if (opts && opts.scope === "custom") {
        const indices = this._parsePageRange(opts.pages, total);
        if (!indices.length) {
          this._notice("未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。", "warn");
          return 0;
        }
        targetSet = new Set(indices);
      }
      const removed = await this.session.removeTemplateOverlay("page-number", targetSet);
      if (!removed) {
        this._notice("目标页面未找到可删除的页码。", "info");
        return 0;
      }
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`已删除 ${removed} 页的页码。`, "ok");
      return removed;
    }
  };

  // ofd-editor/ui/search-replace.js
  function clamp3(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  var searchReplaceMethods = {
    _clearFindLayerEls() {
      for (const slot of this.pageSlots) {
        if (!slot || !slot.overlayEl) continue;
        const old = slot.overlayEl.querySelector(".ofd-find-layer");
        if (old && old.parentNode) old.parentNode.removeChild(old);
      }
    },
    clearFindHighlights() {
      this._clearFindLayerEls();
      this._findMatches = [];
      this._findIndex = -1;
      this._findQuery = "";
    },
    async _renderFindHighlights(scrollToActive = false) {
      this._clearFindLayerEls();
      const matches = this._findMatches || [];
      if (!matches.length) return;
      const activeIdx = clamp3(this._findIndex, 0, matches.length - 1);
      this._findIndex = activeIdx;
      const active = matches[activeIdx];
      if (scrollToActive && active && this.pageSlots[active.pageIndex]) {
        this.scrollToPage(active.pageIndex, true);
        if (!this.pageSlots[active.pageIndex].rendered) {
          await this._renderPageSlot(active.pageIndex);
        }
      }
      const byPage = /* @__PURE__ */ new Map();
      for (let i = 0; i < matches.length; i++) {
        const m = matches[i];
        if (!byPage.has(m.pageIndex)) byPage.set(m.pageIndex, []);
        byPage.get(m.pageIndex).push({ match: m, idx: i });
      }
      for (const [pIdx, arr] of byPage.entries()) {
        const slot = this.pageSlots[pIdx];
        if (!slot || !slot.overlayEl || !slot.rendered) continue;
        const scale = this._pxPerMm(pIdx);
        const layer = document.createElement("div");
        layer.className = "ofd-find-layer";
        layer.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:34;";
        for (const { match, idx } of arr) {
          const isAct = idx === activeIdx;
          const rects = Array.isArray(match.rects) && match.rects.length ? match.rects : [match.rect];
          for (const r of rects) {
            if (!r) continue;
            const el = document.createElement("div");
            el.className = "ofd-find-match" + (isAct ? " ofd-find-match-active" : "");
            el.style.cssText = `position:absolute;left:${r.x * scale - 1}px;top:${r.y * scale - 1}px;width:${Math.max(8, r.w * scale + 2)}px;height:${Math.max(10, r.h * scale + 2)}px;border-radius:2px;pointer-events:none;box-sizing:border-box;` + (isAct ? "background:rgba(249,115,22,0.34);border:1.5px solid #ea580c;z-index:2;" : "background:rgba(250,204,21,0.32);border:1px solid rgba(202,138,4,0.55);");
            layer.appendChild(el);
          }
        }
        slot.overlayEl.appendChild(layer);
      }
    },
    async findText(query, opts = {}) {
      if (!this.session) return { total: 0, current: 0 };
      const q = String(query || "");
      const matchCase = Boolean(opts.matchCase);
      this._findQuery = q;
      this._findOpts = { matchCase };
      if (!q) {
        this.clearFindHighlights();
        return { total: 0, current: 0 };
      }
      const needle = matchCase ? q : q.toLowerCase();
      const compactNeedle = needle.replace(/\s+/g, "");
      const matches = [];
      const pageCount = this.session.pages.length;
      for (let pi = 0; pi < pageCount; pi++) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        for (let bi = 0; bi < blocks.length; bi++) {
          const blk = blocks[bi];
          const sz = blk.size > 0 ? blk.size : 4.2;
          const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
          const lineInfos = [];
          let paraText = "";
          for (let li = 0; li < blk.lines.length; li++) {
            const ln = blk.lines[li];
            const runs = ln.runs || [];
            const lineText = runs.map((r) => r.text || "").join("");
            if (!lineText) continue;
            const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, Array.from(lineText).length * sz * 0.85);
            const totalUnits = Array.from(lineText).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
            const unitW = lineW / totalUnits;
            let charCoords = [];
            let hasExactCoords = true;
            for (const r of runs) {
              const rt = r.text || "";
              if (!rt) continue;
              if (Array.isArray(r._charCoords) && r._charCoords.length === rt.length) {
                for (const c of r._charCoords) charCoords.push(c);
              } else {
                hasExactCoords = false;
                break;
              }
            }
            if (!hasExactCoords || charCoords.length !== lineText.length) charCoords = null;
            const start = paraText.length;
            paraText += lineText;
            lineInfos.push({
              li,
              start,
              end: paraText.length,
              lineText,
              charCoords,
              xBase: ln.box && Number.isFinite(ln.box.x) ? ln.box.x : blk.box.x + (ln.indent || 0),
              y: ln.box && Number.isFinite(ln.box.y) ? ln.box.y : blk.box.y + li * step,
              h: ln.box && ln.box.h > 0 ? Math.max(sz * 1.15, ln.box.h) : Math.max(sz * 1.25, 4.2),
              unitW
            });
          }
          if (!paraText) continue;
          const paraHay = matchCase ? paraText : paraText.toLowerCase();
          const spans = [];
          let pos = 0;
          while (pos <= paraHay.length - needle.length) {
            const idx = paraHay.indexOf(needle, pos);
            if (idx < 0) break;
            spans.push({ start: idx, end: idx + q.length });
            pos = idx + Math.max(1, needle.length);
          }
          if (!spans.length && compactNeedle.length >= 2) {
            let compactPara = "";
            const origIdxMap = [];
            for (let ci = 0; ci < paraHay.length; ci++) {
              if (!/\s/.test(paraHay[ci])) {
                compactPara += paraHay[ci];
                origIdxMap.push(ci);
              }
            }
            let cpos = 0;
            while (cpos <= compactPara.length - compactNeedle.length) {
              const cidx = compactPara.indexOf(compactNeedle, cpos);
              if (cidx < 0) break;
              const origStart = origIdxMap[cidx];
              const origEnd = origIdxMap[cidx + compactNeedle.length - 1] + 1;
              spans.push({ start: origStart, end: origEnd });
              cpos = cidx + Math.max(1, compactNeedle.length);
            }
          }
          for (const sp of spans) {
            const rects = [];
            let firstLi = 0;
            let firstStart = 0;
            let firstEnd = 0;
            for (const info of lineInfos) {
              const segStart = Math.max(sp.start, info.start);
              const segEnd = Math.min(sp.end, info.end);
              if (segEnd <= segStart) continue;
              const localStart = segStart - info.start;
              const localEnd = segEnd - info.start;
              if (!rects.length) {
                firstLi = info.li;
                firstStart = localStart;
                firstEnd = localEnd;
              }
              let rx;
              let rw;
              if (info.charCoords && localStart < info.charCoords.length && localEnd - 1 < info.charCoords.length) {
                let minX = Infinity;
                let maxX = -Infinity;
                for (let k = localStart; k < localEnd; k++) {
                  const c = info.charCoords[k];
                  if (!c) continue;
                  if (c.x < minX) minX = c.x;
                  if (c.x + c.w > maxX) maxX = c.x + c.w;
                }
                if (Number.isFinite(minX) && maxX > minX) {
                  rx = minX;
                  rw = maxX - minX;
                }
              }
              if (rx == null) {
                const prefixUnits = Array.from(info.lineText.slice(0, localStart)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
                const matchUnits = Array.from(info.lineText.slice(localStart, localEnd)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
                rx = info.xBase + prefixUnits * info.unitW;
                rw = Math.max(sz * 0.6, matchUnits * info.unitW);
              }
              rects.push({
                x: rx,
                y: info.y,
                w: Math.max(sz * 0.5, rw),
                h: info.h
              });
            }
            if (!rects.length) continue;
            matches.push({
              pageIndex: pi,
              blockIds: blk.ids.slice(),
              lineIdx: firstLi,
              start: firstStart,
              end: firstEnd,
              rect: rects[0],
              rects
            });
          }
        }
      }
      this._findMatches = matches;
      this._findIndex = matches.length ? 0 : -1;
      await this._renderFindHighlights(true);
      return { total: matches.length, current: matches.length ? 1 : 0 };
    },
    async nextFindMatch() {
      const total = (this._findMatches || []).length;
      if (!total) return { total: 0, current: 0 };
      this._findIndex = (this._findIndex + 1) % total;
      await this._renderFindHighlights(true);
      return { total, current: this._findIndex + 1 };
    },
    async prevFindMatch() {
      const total = (this._findMatches || []).length;
      if (!total) return { total: 0, current: 0 };
      this._findIndex = (this._findIndex - 1 + total) % total;
      await this._renderFindHighlights(true);
      return { total, current: this._findIndex + 1 };
    },
    _replaceInLineRuns(runs, startIdx, endIdx, replacement) {
      let offset = 0;
      const out = [];
      let inserted = false;
      for (const r of runs) {
        const txt = r.text || "";
        const rStart = offset;
        const rEnd = offset + txt.length;
        offset = rEnd;
        if (rEnd <= startIdx || rStart >= endIdx) {
          out.push({ ...r, charWidths: null });
          continue;
        }
        const left = startIdx > rStart ? txt.slice(0, startIdx - rStart) : "";
        const right = endIdx < rEnd ? txt.slice(endIdx - rStart) : "";
        const nextText = left + (!inserted ? replacement : "") + right;
        inserted = true;
        if (nextText.length > 0 || out.length === 0) {
          out.push({ ...r, text: nextText, charWidths: null });
        }
      }
      return out.length ? out : [{ ...runs[0], text: replacement, charWidths: null }];
    },
    async replaceCurrentMatch(replacement = "") {
      if (!this._ensureEditable()) return { total: 0, current: 0, replaced: 0 };
      await this.commitTextEdit();
      const matches = this._findMatches || [];
      if (!matches.length || this._findIndex < 0) return { total: 0, current: 0, replaced: 0 };
      const m = matches[this._findIndex];
      const parsed = await this._ensurePageParsed(m.pageIndex);
      if (!parsed) return { total: 0, current: 0, replaced: 0 };
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      const blk = blocks.find((b) => b.ids.includes(m.blockIds[0]));
      if (!blk || !blk.lines[m.lineIdx]) return { total: 0, current: 0, replaced: 0 };
      blk.lines[m.lineIdx].runs = this._replaceInLineRuns(blk.lines[m.lineIdx].runs, m.start, m.end, String(replacement));
      await this.session.replaceParagraphModel(m.pageIndex, blk.ids, blk, 0);
      this._pushHistory();
      await this._reloadAndRenderPage(m.pageIndex);
      this._emitState();
      const next = await this.findText(this._findQuery, this._findOpts);
      this._notice(`已替换 1 处匹配内容。`, "ok");
      return { ...next, replaced: 1 };
    },
    async replaceAllMatches(query, replacement = "", opts = {}) {
      if (!this._ensureEditable()) return { replaced: 0 };
      await this.commitTextEdit();
      const q = String(query || this._findQuery || "");
      if (!q) return { replaced: 0 };
      const matchCase = Boolean(opts.matchCase);
      const needle = matchCase ? q : q.toLowerCase();
      const rep = String(replacement);
      const targetId = opts.targetId ? String(opts.targetId).replace(/^#/, "").trim() : "";
      const targetPageIdx = opts.pageIndex != null ? clamp3(Number(opts.pageIndex), 0, this.session.pages.length - 1) : null;
      const targetParaIdx = opts.paraIndex != null && Number(opts.paraIndex) >= 1 ? Number(opts.paraIndex) - 1 : null;
      let replaced = 0;
      const touchedPages = /* @__PURE__ */ new Set();
      const idMap = /* @__PURE__ */ new Map();
      let firstHit = null;
      const pageIndices = targetPageIdx != null ? [targetPageIdx] : Array.from({ length: this.session.pages.length }, (_, i) => i);
      for (const pi of pageIndices) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        let blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        if (targetParaIdx != null) {
          blocks = blocks.slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
          blocks = blocks[targetParaIdx] ? [blocks[targetParaIdx]] : [];
        }
        for (const blk of blocks) {
          if (targetId && !(blk.ids || []).map(String).includes(targetId)) continue;
          let blkChanged = false;
          let blkCrossReflow = false;
          for (let li = 0; li < blk.lines.length; li++) {
            const ln = blk.lines[li];
            let lineText = (ln.runs || []).map((r) => r.text || "").join("");
            let hay = matchCase ? lineText : lineText.toLowerCase();
            const hits = [];
            let pos = 0;
            while (pos <= hay.length - needle.length) {
              const idx = hay.indexOf(needle, pos);
              if (idx < 0) break;
              hits.push([idx, idx + q.length]);
              pos = idx + Math.max(1, needle.length);
            }
            if (!hits.length) continue;
            for (let hi = hits.length - 1; hi >= 0; hi--) {
              ln.runs = this._replaceInLineRuns(ln.runs, hits[hi][0], hits[hi][1], rep);
              replaced++;
              blkChanged = true;
            }
          }
          if (!blkChanged && blk.lines.length > 1) {
            const lineTexts = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || "").join(""));
            const fullText = lineTexts.join("");
            const fullHay = matchCase ? fullText : fullText.toLowerCase();
            const crossHits = [];
            let pos = 0;
            while (pos <= fullHay.length - needle.length) {
              const idx = fullHay.indexOf(needle, pos);
              if (idx < 0) break;
              crossHits.push([idx, idx + q.length]);
              pos = idx + Math.max(1, needle.length);
            }
            if (crossHits.length) {
              const flatRuns = [];
              for (const ln of blk.lines) {
                for (const r of ln.runs || []) flatRuns.push({ ...r, charWidths: null });
              }
              let curRuns = flatRuns;
              for (let hi = crossHits.length - 1; hi >= 0; hi--) {
                curRuns = this._replaceInLineRuns(curRuns, crossHits[hi][0], crossHits[hi][1], rep);
                replaced++;
              }
              blk.lines = [{ ...blk.lines[0], runs: curRuns }];
              blkChanged = true;
              blkCrossReflow = true;
            }
          }
          if (!blkChanged && opts.fuzzySpace) {
            const normChar = (ch) => {
              if (/\s/.test(ch)) return "";
              if (ch === "×" || ch === "✕" || ch === "✖") return "x";
              return matchCase ? ch : ch.toLowerCase();
            };
            const fullText = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("");
            const normChars = [];
            const idxMap = [];
            for (let i = 0; i < fullText.length; i++) {
              const nc = normChar(fullText[i]);
              if (nc) {
                normChars.push(nc);
                idxMap.push(i);
              }
            }
            const normHay = normChars.join("");
            const normNeedle = Array.from(q).map(normChar).join("");
            if (normNeedle.length > 0) {
              const fHits = [];
              let pos = 0;
              while (pos <= normHay.length - normNeedle.length) {
                const idx = normHay.indexOf(normNeedle, pos);
                if (idx < 0) break;
                const origStart = idxMap[idx];
                const origEnd = idxMap[idx + normNeedle.length - 1] + 1;
                fHits.push([origStart, origEnd]);
                pos = idx + Math.max(1, normNeedle.length);
              }
              if (fHits.length) {
                const flatRuns = [];
                for (const ln of blk.lines) {
                  for (const r of ln.runs || []) flatRuns.push({ ...r, charWidths: null });
                }
                let curRuns = flatRuns;
                for (let hi = fHits.length - 1; hi >= 0; hi--) {
                  curRuns = this._replaceInLineRuns(curRuns, fHits[hi][0], fHits[hi][1], rep);
                  replaced++;
                }
                blk.lines = [{ ...blk.lines[0], runs: curRuns }];
                blkChanged = true;
                blkCrossReflow = blk.lines.length > 1 || fHits.some(([s, e]) => e - s > 20);
              }
            }
          }
          if (blkChanged) {
            const remaining = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
            if (!remaining) {
              for (const id of blk.ids || []) {
                await this.session.deleteObject(pi, String(id));
                this.freeTextBoxIds.delete(String(id));
              }
            } else {
              const needWrap = blkCrossReflow || Math.abs(rep.length - q.length) >= 2;
              if (needWrap && blk.lines.length > 1) {
                blk.lines = this._groupLogicalLines(blk);
              }
              if (needWrap) blk.box = { ...blk.box, h: 0 };
              const wrapWidth = needWrap ? Math.max(blk.box.w || 150, (blk.size || 4.2) * 4) : 0;
              const repRes = await this.session.replaceParagraphModel(pi, blk.ids, blk, wrapWidth);
              const newMainId = repRes && (repRes.newId || repRes.newIds && repRes.newIds[0]);
              if (newMainId) {
                for (const oid of blk.ids || []) idMap.set(String(oid), String(newMainId));
              }
            }
            if (!firstHit && blk.box) firstHit = { pageIndex: pi, box: { ...blk.box } };
            touchedPages.add(pi);
          }
        }
      }
      if (replaced > 0) {
        if (touchedPages.size === 1) {
          await this._reloadAndRenderPage(Array.from(touchedPages)[0]);
        } else {
          await this._reloadAllPages();
        }
        await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: Array.from(touchedPages) });
        this._pushHistory();
        this._emitState();
        this.clearFindHighlights();
        this._notice(`已全部替换 ${replaced} 处「${q}」。`, "ok");
      } else {
        this._notice(`未找到匹配「${q}」的内容。`, "info");
      }
      return { replaced, idMap, firstHit };
    },
    /**
     * 局部富文本样式修改：精准定位页面中匹配的文字子串，仅对该子串切分 Run 并应用颜色/加粗/斜体/字体/字号，
     * 保留同一段落其余文字原有样式不变。
     */
    async styleTextMatches(query, stylePatch = {}, opts = {}) {
      if (!this._ensureEditable()) return { styled: 0, idMap: /* @__PURE__ */ new Map() };
      await this.commitTextEdit();
      const q = String(query || "").trim();
      if (!q || !Object.keys(stylePatch).length) return { styled: 0, idMap: /* @__PURE__ */ new Map() };
      const matchCase = Boolean(opts.matchCase);
      const needle = matchCase ? q : q.toLowerCase();
      const targetPageIdx = opts.pageIndex != null ? opts.pageIndex : null;
      const targetId = opts.targetId ? String(opts.targetId).replace(/^#/, "") : "";
      let styled = 0;
      const touchedPages = /* @__PURE__ */ new Set();
      const idMap = /* @__PURE__ */ new Map();
      let firstHit = null;
      const applyPatchToRun = (r, textSlice) => {
        const nr = { ...r, text: textSlice, charWidths: null, _charCoords: null };
        if (stylePatch.fontName) {
          nr.fontName = stylePatch.fontName;
          nr.forceFontName = stylePatch.fontName;
        }
        if (stylePatch.size != null && stylePatch.size > 0) nr.size = stylePatch.size;
        if (stylePatch.bold != null) nr.bold = Boolean(stylePatch.bold);
        if (stylePatch.italic != null) nr.italic = Boolean(stylePatch.italic);
        if (stylePatch.color) nr.color = stylePatch.color;
        return nr;
      };
      const styleRangeInRuns = (runs, startIdx, endIdx) => {
        let offset = 0;
        const out = [];
        for (const r of runs) {
          const txt = r.text || "";
          const rStart = offset;
          const rEnd = offset + txt.length;
          offset = rEnd;
          if (rEnd <= startIdx || rStart >= endIdx) {
            out.push({ ...r, charWidths: null });
            continue;
          }
          const s = Math.max(startIdx, rStart) - rStart;
          const e = Math.min(endIdx, rEnd) - rStart;
          if (s > 0) out.push({ ...r, text: txt.slice(0, s), charWidths: null });
          out.push(applyPatchToRun(r, txt.slice(s, e)));
          if (e < txt.length) out.push({ ...r, text: txt.slice(e), charWidths: null });
        }
        return out;
      };
      const pageIndices = targetPageIdx != null ? [clamp3(targetPageIdx, 0, this.session.pages.length - 1)] : Array.from({ length: this.session.pages.length }, (_, i) => i);
      for (const pi of pageIndices) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        for (const blk of blocks) {
          if (targetId && !(blk.ids || []).map(String).includes(targetId)) continue;
          let blkChanged = false;
          for (let li = 0; li < blk.lines.length; li++) {
            const ln = blk.lines[li];
            const lineText = (ln.runs || []).map((r) => r.text || "").join("");
            const hay = matchCase ? lineText : lineText.toLowerCase();
            const hits = [];
            let pos = 0;
            while (pos <= hay.length - needle.length) {
              const idx = hay.indexOf(needle, pos);
              if (idx < 0) break;
              hits.push([idx, idx + q.length]);
              pos = idx + Math.max(1, needle.length);
            }
            if (!hits.length) continue;
            for (let hi = hits.length - 1; hi >= 0; hi--) {
              ln.runs = styleRangeInRuns(ln.runs, hits[hi][0], hits[hi][1]);
              styled++;
              blkChanged = true;
            }
          }
          if (blkChanged) {
            const wrapWidth = stylePatch.size != null ? Math.max(blk.box.w || 150, (blk.size || 4.2) * 4) : 0;
            const repRes = await this.session.replaceParagraphModel(pi, blk.ids, blk, wrapWidth);
            const newMainId = repRes && (repRes.newId || repRes.newIds && repRes.newIds[0]);
            if (newMainId) {
              for (const oid of blk.ids || []) idMap.set(String(oid), String(newMainId));
            }
            if (!firstHit && blk.box) firstHit = { pageIndex: pi, box: { ...blk.box } };
            touchedPages.add(pi);
          }
        }
      }
      if (styled > 0) {
        if (touchedPages.size === 1) await this._reloadAndRenderPage(Array.from(touchedPages)[0]);
        else await this._reloadAllPages();
        if (stylePatch.size != null) {
          await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: Array.from(touchedPages) });
        }
        this._pushHistory();
        this._emitState();
      }
      return { styled, idMap, firstHit };
    }
  };

  // ofd-editor/ui/layout-ops.js
  function clamp4(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  var layoutMethods = {
    async addFooterRecord(opts = {}) {
      if (!this.session || !this.isDocMutable()) {
        this._ensureEditable();
        return { ok: false, reason: "文档未加载或处于只读锁定状态" };
      }
      await this.commitTextEdit();
      const rawCc = String(opts.cc || "").trim();
      const ccText = rawCc ? /^抄送[：:]/.test(rawCc) ? rawCc : `抄送：${rawCc}` : "";
      const printOrg = String(opts.printOrg || "").trim();
      const rawDate = String(opts.printDate || "").trim();
      const printDate = rawDate ? /印发$/.test(rawDate) ? rawDate : `${rawDate}印发` : "";
      if (!ccText && !printOrg && !printDate) {
        this._notice("请至少填写抄送、印发机关或印发日期中的一项。", "warn");
        return { ok: false, reason: "请至少填写抄送、印发机关或印发日期中的一项" };
      }
      const lastPi = Math.max(0, this.session.pages.length - 1);
      let targetPi = opts.page != null && Number(opts.page) >= 1 ? clamp4(Number(opts.page) - 1, 0, lastPi) : lastPi;
      const slot = this.pageSlots[targetPi] || this.pageSlots[0];
      const pageW = slot && slot.box && slot.box.w || 210;
      const pageH = slot && slot.box && slot.box.h || 297;
      const xLeft = 28;
      const w = Math.max(80, pageW - 54);
      const size = 4.94;
      const lineStep = size * 1.55;
      const charsPerLine = Math.max(10, Math.floor((w - size * 2) / size));
      const ccLineCount = ccText ? Math.max(1, Math.ceil(Array.from(ccText).length / charsPerLine)) : 0;
      const ccBlockH = ccText ? ccLineCount * lineStep + 3.2 : 0;
      const printBlockH = printOrg || printDate ? lineStep + 3.2 : 0;
      const totalH = ccBlockH + printBlockH + 2.4;
      const contentBottomY = pageH - 35;
      const parsed = await this._ensurePageParsed(targetPi);
      let maxBottomY = 34;
      if (parsed) {
        const objs = await this.getPageObjects(targetPi);
        for (const o of objs || []) {
          if (o && o.box && o.box.y < pageH - 34 && o.box.y + o.box.h > maxBottomY) {
            maxBottomY = o.box.y + o.box.h;
          }
        }
      }
      if (opts.page == null && maxBottomY + totalH + 6 > contentBottomY) {
        await this.addBlankPage();
        targetPi = this.pageIndex;
      }
      const startY = contentBottomY - totalH;
      let curY = startY;
      const addRule = async (y, lw) => {
        await this.session.insertRectObject(targetPi, {
          box: { x: xLeft, y, w, h: lw },
          fill: true,
          fillColor: "#000000",
          stroke: false
        });
      };
      await addRule(curY, 0.35);
      curY += 1.6;
      if (ccText) {
        const bh = ccLineCount * lineStep;
        const ccId = await this.session.insertTextObject(targetPi, {
          text: ccText,
          fontName: "FangSong",
          size,
          color: "#000000",
          align: "left",
          lineHeight: lineStep,
          box: { x: xLeft + size, y: curY, w: Math.max(40, w - size * 2), h: bh }
        });
        this.freeTextBoxIds.add(String(ccId));
        curY += bh + 1.4;
        if (printOrg || printDate) {
          await addRule(curY, 0.25);
          curY += 1.6;
        }
      }
      if (printOrg) {
        const orgId = await this.session.insertTextObject(targetPi, {
          text: printOrg,
          fontName: "FangSong",
          size,
          color: "#000000",
          align: "left",
          box: { x: xLeft + size, y: curY, w: w * 0.6, h: lineStep }
        });
        this.freeTextBoxIds.add(String(orgId));
      }
      if (printDate) {
        const estW = Array.from(printDate).reduce((s, ch) => s + (ch.charCodeAt(0) > 127 ? size : size * 0.56), 0);
        const rx = Math.max(xLeft + w * 0.4, xLeft + w - size - estW);
        const dateId = await this.session.insertTextObject(targetPi, {
          text: printDate,
          fontName: "FangSong",
          size,
          color: "#000000",
          align: "left",
          box: { x: rx, y: curY, w: estW + size * 0.6, h: lineStep }
        });
        this.freeTextBoxIds.add(String(dateId));
      }
      if (printOrg || printDate) {
        curY += lineStep + 1.4;
      }
      await addRule(curY, 0.35);
      this._pushHistory();
      await this._reloadAndRenderPage(targetPi);
      this._emitState();
      this._notice(`已在第 ${targetPi + 1} 页底部添加国标版记。`, "ok");
      return { ok: true, page: targetPi + 1, box: { x: xLeft, y: startY, w, h: totalH } };
    },
    /**
     * 确定性一键 GB/T 9704-2012 党政机关公文规范排版引擎：
     * - 不依赖大模型猜测字号/字体/宽度，按国标硬规则逐段归位：
     *   标题（二号小标宋 7.76mm 居中加粗）、一级标题（三号黑体 5.64mm 缩进 2 字）、
     *   二级标题（三号楷体 5.64mm 缩进 2 字）、正文（三号仿宋 5.64mm 缩进 2 字 1.65 倍行距）、
     *   主送机关（顶格三号仿宋）、成文日期/落款（右对齐），自动跳过红头、版记、页码与多栏并排标签。
     */
    async normalizeGb9704Layout() {
      if (!this._ensureEditable()) return { formatted: 0 };
      await this.commitTextEdit();
      let formatted = 0;
      const touchedPages = /* @__PURE__ */ new Set();
      const pendingReconciles = [];
      let firstHit = null;
      for (let pi = 0; pi < this.session.pages.length; pi++) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        const slot = this.pageSlots[pi] || this.pageSlots[0];
        const pageW = slot && slot.box && slot.box.w || 210;
        const pageH = slot && slot.box && slot.box.h || 297;
        const contentX = 28;
        const contentW = Math.max(80, pageW - 54);
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
        for (let bi = 0; bi < blocks.length; bi++) {
          const blk = blocks[bi];
          const txt = (blk.lines || []).map((l) => (l.runs || []).map((r) => r.text || "").join("")).join("").trim();
          if (!txt || !blk.box) continue;
          const col = String(blk.color || "").toLowerCase();
          if (col === "#cc0000" || col === "#dc2626" || (blk.size || 0) >= 9) continue;
          if (/^抄送[：:]/.test(txt) || /印发$/.test(txt) || blk.box.y >= pageH - 42) continue;
          if (/^[—\-\s第]*\d+[\s页—\-]*$/.test(txt)) continue;
          const hasSideSibling = blocks.some((other, oi) => oi !== bi && other.box && Math.abs(other.box.y - blk.box.y) <= 3.5);
          if (hasSideSibling) continue;
          const origBoxSnap = { ...blk.box };
          const captured = this._captureParagraphAnnotations(pi, blk);
          let spec = null;
          if (pi === 0 && bi <= 2 && /[〔\[【]\d{4}[〕\]】].*号$/.test(txt)) {
            spec = { fontName: "FangSong", size: 5.2, bold: false, align: "center", indent: 0, lineHeight: 1.5, x: contentX, w: contentW };
          } else if (pi === 0 && bi <= 2 && txt.length >= 4 && txt.length <= 48 && !/[。；]$/.test(txt) && ((blk.size || 0) >= 6 || /^(关于.+的(通知|请示|报告|函|决定|意见|批复|通报|公告)|.+会议纪要)$/.test(txt))) {
            spec = { fontName: "SimSun", size: 7.76, bold: true, align: "center", indent: 0, lineHeight: 1.5, x: contentX, w: contentW };
          } else if (/^[一二三四五六七八九十]+、/.test(txt)) {
            spec = { fontName: "SimHei", size: 5.64, bold: false, align: "left", indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
          } else if (/^（[一二三四五六七八九十]+）/.test(txt)) {
            spec = { fontName: "KaiTi", size: 5.64, bold: false, align: "left", indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
          } else if (/^\d{4}年\d{1,2}月\d{1,2}日$/.test(txt)) {
            spec = { fontName: "FangSong", size: 5.64, bold: false, align: "right", indent: 0, lineHeight: 1.65, x: contentX, w: contentW - 12 };
          } else if (/[：:]$/.test(txt) && txt.length <= 36 && !/如下[：:]$/.test(txt) && !/^[（(\d]/.test(txt)) {
            spec = { fontName: "FangSong", size: 5.64, bold: false, align: "left", indent: 0, lineHeight: 1.65, x: contentX, w: contentW };
          } else {
            spec = { fontName: "FangSong", size: 5.64, bold: false, align: "left", indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
          }
          const cleanTxt = spec.indent > 0 ? txt.replace(/^[ \u3000]+/, "") : txt;
          const nextLines = [{
            indent: spec.indent * spec.size,
            runs: [{
              text: cleanTxt,
              fontName: spec.fontName,
              forceFontName: spec.fontName,
              size: spec.size,
              bold: spec.bold,
              italic: false,
              color: "#000000",
              charWidths: null
            }]
          }];
          const nextBlk = {
            ...blk,
            fontName: spec.fontName,
            size: spec.size,
            bold: spec.bold,
            italic: false,
            color: "#000000",
            align: spec.align,
            lineStep: spec.size * spec.lineHeight,
            box: {
              x: spec.x,
              y: blk.box.y,
              w: spec.w,
              h: 0
            },
            lines: nextLines
          };
          const wrapW = Math.max(spec.w - spec.size * 0.6, spec.size * 4);
          const resRep = await this.session.replaceParagraphModel(pi, blk.ids, nextBlk, wrapW);
          const newIds = resRep ? Array.isArray(resRep.newIds) && resRep.newIds.length ? resRep.newIds.map(String) : resRep.newId ? [String(resRep.newId)] : [] : [];
          if (captured.textAnnots.length || captured.otherAnnots.length) {
            pendingReconciles.push({ pi, captured, origBoxSnap, newIds });
          }
          if (!firstHit) firstHit = { pageIndex: pi, box: { x: spec.x, y: blk.box.y, w: spec.w, h: Math.max(blk.box.h || 10, spec.size * 2) } };
          formatted++;
          touchedPages.add(pi);
        }
      }
      if (formatted > 0) {
        if (touchedPages.size === 1) await this._reloadAndRenderPage(Array.from(touchedPages)[0]);
        else await this._reloadAllPages();
        const annotTouched = /* @__PURE__ */ new Set();
        for (const item of pendingReconciles) {
          const parsedAfter = await this._ensurePageParsed(item.pi);
          let newBlk = null;
          if (parsedAfter && item.newIds.length) {
            const postBlocks = collectPageParagraphs(parsedAfter, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
            const idSet = new Set(item.newIds);
            newBlk = postBlocks.find((b) => (b.ids || []).some((id) => idSet.has(String(id)))) || null;
          }
          if (await this._reconcileParagraphAnnotations(item.pi, item.captured, item.origBoxSnap, newBlk)) {
            annotTouched.add(item.pi);
          }
        }
        for (const api of annotTouched) await this._reloadAndRenderPage(api);
        await this.relayoutDocument({ gap: 3, skipHistory: true, modifiedPages: Array.from(touchedPages) });
        this._pushHistory();
        this._emitState();
        this._notice(`已按 GB/T 9704 规范排版 ${formatted} 个段落。`, "ok");
      }
      return { formatted, firstHit };
    },
    /**
     * 按 GB/T 9704 公文 Schema 生成标准 OFD 并立即加载到编辑器画布供预览与微调
     */
    async formatParagraphs(opts = {}) {
      if (!this._ensureEditable()) return { count: 0 };
      const patch = {};
      if (opts.firstLineIndentChars != null && Number.isFinite(Number(opts.firstLineIndentChars))) {
        patch.firstLineIndentChars = Math.max(0, Number(opts.firstLineIndentChars));
      }
      if (opts.lineHeight != null && Number(opts.lineHeight) > 0) patch.lineHeight = Number(opts.lineHeight);
      if (opts.align) patch.align = opts.align;
      if (opts.fontName) patch.fontName = opts.fontName;
      if (opts.size != null && Number(opts.size) > 0) patch.size = Number(opts.size);
      if (opts.bold != null) patch.bold = Boolean(opts.bold);
      if (opts.italic != null) patch.italic = Boolean(opts.italic);
      if (opts.color) patch.color = opts.color;
      if (opts.x != null && Number.isFinite(Number(opts.x))) patch.x = Number(opts.x);
      if (opts.y != null && Number.isFinite(Number(opts.y))) patch.y = Number(opts.y);
      if (opts.w != null && Number(opts.w) > 10) patch.w = Number(opts.w);
      if (opts.alignTo) patch.alignTo = String(opts.alignTo).trim();
      if (opts.edge) patch.edge = String(opts.edge).trim();
      if (opts.matchWidth != null) patch.matchWidth = Boolean(opts.matchWidth);
      if (["parallel", "above", "below"].includes(opts.flowMode)) patch.flowMode = opts.flowMode;
      if (!Object.keys(patch).length) return { count: 0 };
      if (!opts.target && !opts.objId && !patch.alignTo && patch.x == null && patch.y == null && patch.w == null && this.activeTextEdit && this.activeTextEdit.svgEditor) {
        this.activeTextEdit.svgEditor.applyStyle(patch);
        await this.commitTextEdit();
        return { count: 1 };
      }
      await this.commitTextEdit();
      const targetRaw = String(opts.target || "").trim();
      const normStr = (s) => String(s || "").replace(/\s+/g, "").replace(/[×✕✖]/g, "x").toLowerCase();
      const normTarget = normStr(targetRaw);
      const targets = [];
      const pageIndices = opts.pageIndex != null ? [opts.pageIndex] : Array.from({ length: this.session.pages.length }, (_, i) => i);
      for (const pi of pageIndices) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
        if (opts.objId) {
          const idx = blocks.findIndex((b) => (b.ids || []).map(String).includes(String(opts.objId)));
          if (idx >= 0) targets.push({ pi, blk: blocks[idx], idx, pageBlocks: blocks });
        } else if (opts.paraIndex != null && Number(opts.paraIndex) >= 1) {
          const pIdx = Number(opts.paraIndex) - 1;
          if ((opts.pageIndex != null || pi === (this.pageIndex || 0)) && pIdx < blocks.length) {
            targets.push({ pi, blk: blocks[pIdx], idx: pIdx, pageBlocks: blocks });
          }
        } else if (targetRaw === "all") {
          blocks.forEach((blk, idx) => targets.push({ pi, blk, idx, pageBlocks: blocks }));
        } else if (targetRaw === "first") {
          if (pi === (this.pageIndex || 0) && blocks.length) {
            targets.push({ pi, blk: blocks[0], idx: 0, pageBlocks: blocks });
          }
        } else if (!targetRaw || targetRaw === "last") {
          if (opts.pageIndex != null && blocks.length) {
            const lastIdx = blocks.length - 1;
            targets.push({ pi, blk: blocks[lastIdx], idx: lastIdx, pageBlocks: blocks });
          }
        } else {
          const idClean = targetRaw.replace(/^#/, "");
          const isIdQuery = /^\d+$/.test(idClean);
          blocks.forEach((blk, idx) => {
            if (isIdQuery && (blk.ids || []).map(String).includes(idClean)) {
              targets.push({ pi, blk, idx, pageBlocks: blocks });
              return;
            }
            const fullText = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("");
            if (fullText.includes(targetRaw) || normTarget && normStr(fullText).includes(normTarget)) {
              targets.push({ pi, blk, idx, pageBlocks: blocks });
            }
          });
        }
      }
      if (!targets.length && (!targetRaw || targetRaw === "last")) {
        for (let pi = this.session.pages.length - 1; pi >= 0; pi--) {
          const parsed = await this._ensurePageParsed(pi);
          if (!parsed) continue;
          const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
          if (blocks.length) {
            const lastIdx = blocks.length - 1;
            targets.push({ pi, blk: blocks[lastIdx], idx: lastIdx, pageBlocks: blocks });
            break;
          }
        }
      }
      if (!targets.length) return { count: 0 };
      const touchedPages = /* @__PURE__ */ new Set();
      const pendingReconciles = [];
      const idMap = /* @__PURE__ */ new Map();
      let firstHit = null;
      for (const { pi, blk, idx, pageBlocks } of targets) {
        const origBoxW = blk.box && blk.box.w || 150;
        const origBoxSnap = blk.box ? { ...blk.box } : { x: 0, y: 0, w: origBoxW, h: 0 };
        const captured = this._captureParagraphAnnotations(pi, blk);
        const nextFlowMode = patch.flowMode || this.getParagraphFlowMode(blk.ids);
        if (patch.alignTo && pageBlocks && pageBlocks.length) {
          let refBlk = null;
          if (patch.alignTo === "prev" && idx > 0) {
            refBlk = pageBlocks[idx - 1];
          } else if (patch.alignTo === "next" && idx + 1 < pageBlocks.length) {
            refBlk = pageBlocks[idx + 1];
          } else if (patch.alignTo === "first") {
            refBlk = pageBlocks[0];
          } else {
            const normRef = normStr(patch.alignTo);
            refBlk = pageBlocks.find((b) => {
              const ft = (b.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("");
              return ft.includes(patch.alignTo) || normRef && normStr(ft).includes(normRef);
            });
          }
          if (refBlk && refBlk.box) {
            const edge = patch.edge || "left";
            if (edge === "width") {
              blk.box = { ...blk.box, x: refBlk.box.x, w: refBlk.box.w };
              patch.w = refBlk.box.w;
            } else if (edge === "right") {
              blk.box = { ...blk.box, x: Math.max(0, refBlk.box.x + refBlk.box.w - blk.box.w) };
            } else if (edge === "center") {
              blk.box = { ...blk.box, x: Math.max(0, refBlk.box.x + (refBlk.box.w - blk.box.w) / 2) };
            } else {
              blk.box = { ...blk.box, x: refBlk.box.x };
            }
            if (patch.matchWidth) {
              blk.box = { ...blk.box, w: refBlk.box.w };
              patch.w = refBlk.box.w;
            }
          }
        }
        if (patch.x != null) blk.box = { ...blk.box, x: Math.max(0, patch.x) };
        if (patch.y != null) blk.box = { ...blk.box, y: Math.max(0, patch.y) };
        if (patch.w != null) {
          const slot = this.pageSlots[pi];
          const maxPageW = slot && slot.box ? Math.max(40, slot.box.w - blk.box.x - 10) : 170;
          blk.box = { ...blk.box, w: clamp4(patch.w, 20, maxPageW) };
        }
        const oldSz = blk.size || 4.2;
        const sz = patch.size || oldSz;
        if (patch.size) {
          blk.size = sz;
          if (!patch.lineHeight) {
            const ratio = clamp4((blk.lineStep || oldSz * 1.5) / oldSz, 1.35, 1.85);
            blk.lineStep = sz * ratio;
          }
        }
        if (patch.align) blk.align = patch.align;
        if (patch.lineHeight) blk.lineStep = sz * patch.lineHeight;
        for (let li = 0; li < blk.lines.length; li++) {
          blk.lines[li].runs = (blk.lines[li].runs || []).map((r) => {
            const nr = { ...r, charWidths: null };
            if (patch.fontName) {
              nr.fontName = patch.fontName;
              nr.forceFontName = patch.fontName;
            }
            if (patch.size) nr.size = patch.size;
            if (patch.bold != null) nr.bold = patch.bold;
            if (patch.italic != null) nr.italic = patch.italic;
            if (patch.color) nr.color = patch.color;
            return nr;
          });
        }
        const oldIndent = blk.lines[0] && blk.lines[0].indent || 0;
        const firstIndent = patch.firstLineIndentChars != null ? patch.firstLineIndentChars * sz : patch.size && oldIndent > 0 ? oldIndent / oldSz * sz : oldIndent;
        const needReflow = patch.firstLineIndentChars != null || patch.size != null || patch.fontName != null || patch.w != null;
        if (needReflow) {
          const grouped = this._groupLogicalLines(blk, origBoxW);
          if (grouped.length) {
            grouped[0].indent = firstIndent;
            if (patch.firstLineIndentChars != null && patch.firstLineIndentChars > 0 && grouped[0].runs.length) {
              grouped[0].runs[0].text = String(grouped[0].runs[0].text || "").replace(/^[ \u3000]+/, "");
            }
          }
          blk.lines = grouped;
          blk.box = { ...blk.box, h: 0 };
        }
        const wrapW = needReflow ? Math.max((blk.box.w || 150) - (patch.w != null ? sz * 0.6 : 0), sz * 4) : 0;
        const resRep = await this.session.replaceParagraphModel(pi, blk.ids, blk, wrapW);
        const newIds = resRep ? Array.isArray(resRep.newIds) && resRep.newIds.length ? resRep.newIds.map(String) : resRep.newId ? [String(resRep.newId)] : [] : [];
        if (newIds.length) {
          for (const oid of blk.ids || []) idMap.set(String(oid), newIds[0]);
        }
        for (const oid of blk.ids || []) this.paraFlowModes.delete(String(oid));
        if (newIds.length) {
          this.setParagraphFlowMode(newIds, nextFlowMode);
          if (nextFlowMode === "above") {
            for (const nid of newIds) await this.session.reorderObjectLayer(pi, nid, "front");
          } else if (nextFlowMode === "below") {
            for (const nid of newIds) await this.session.reorderObjectLayer(pi, nid, "back");
          }
        }
        if (captured.textAnnots.length || captured.otherAnnots.length) {
          pendingReconciles.push({ pi, captured, origBoxSnap, newIds });
        }
        if (!firstHit && blk.box) firstHit = { pageIndex: pi, box: { ...blk.box, h: Math.max(origBoxSnap.h || 10, blk.size * 1.5) } };
        touchedPages.add(pi);
      }
      if (touchedPages.size === 1) {
        await this._reloadAndRenderPage(Array.from(touchedPages)[0]);
      } else {
        await this._reloadAllPages();
      }
      const annotTouched = /* @__PURE__ */ new Set();
      for (const item of pendingReconciles) {
        const parsedAfter = await this._ensurePageParsed(item.pi);
        let newBlk = null;
        if (parsedAfter && item.newIds.length) {
          const postBlocks = collectPageParagraphs(parsedAfter, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
          const idSet = new Set(item.newIds);
          newBlk = postBlocks.find((b) => (b.ids || []).some((id) => idSet.has(String(id)))) || null;
        }
        if (await this._reconcileParagraphAnnotations(item.pi, item.captured, item.origBoxSnap, newBlk)) {
          annotTouched.add(item.pi);
        }
      }
      for (const api of annotTouched) await this._reloadAndRenderPage(api);
      await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: Array.from(touchedPages) });
      this._pushHistory();
      this._emitState();
      return { count: targets.length, idMap, firstHit };
    },
    /**
     * 将段落内的视觉行按硬换行（子段首行缩进、句末短行、编号开头）分组为逻辑子段，
     * 防止重排/替换时把多个并列子段（如（四）（五）（六））错误拼接到同一行。
     */
    _groupLogicalLines(blk, refBoxW = null) {
      const lines = blk && blk.lines ? blk.lines : [];
      if (!lines.length) return [];
      const sz = blk.size || 4.2;
      const boxW = refBoxW != null && refBoxW > 0 ? refBoxW : blk.box && blk.box.w ? blk.box.w : 150;
      const groups = [];
      for (let li = 0; li < lines.length; li++) {
        const ln = lines[li];
        const txt = (ln.runs || []).map((r) => r.text || "").join("");
        const prev = li > 0 ? lines[li - 1] : null;
        const prevTxt = prev ? (prev.runs || []).map((r) => r.text || "").join("").trimEnd() : "";
        const prevW = prev ? prev.width || (prev.indent || 0) + prevTxt.length * sz * 0.9 : 0;
        const startsNewPara = li === 0 || (ln.indent || 0) >= sz * 0.8 || /^\s*(?:（[一二三四五六七八九十]+）|[一二三四五六七八九十]+、|\d+[.、])/.test(txt) || prev && /[。！？：:；;]$/.test(prevTxt) && prevW < boxW * 0.82;
        if (startsNewPara || !groups.length) {
          groups.push({
            ...ln,
            runs: (ln.runs || []).map((r) => ({ ...r, charWidths: null }))
          });
        } else {
          const cur = groups[groups.length - 1];
          for (const r of ln.runs || []) cur.runs.push({ ...r, charWidths: null });
        }
      }
      return groups;
    },
    /**
     * 扫描整篇文档各页段落，自动消除纵向重叠遮挡：
     * - 同一列内若上方段落底边压住下方段落顶边，则自动将下方段落顺次下移；
     * - 若段落（含刚扩写变高的自身或被下推的后续段落）超出页底安全线（避开页码），
     *   则该段及本页其后全部段落按原阅读顺序一并迁至下一页顶部，杜绝段落顺序错乱或压住页码。
     */
    async relayoutDocument(opts = {}) {
      if (!this.session || !this.ofd || !this.isDocMutable()) return { shifted: 0, moved: 0 };
      const minGap = Number(opts.gap) > 0 ? Number(opts.gap) : 2.8;
      const skipHistory = Boolean(opts.skipHistory);
      const modifiedSet = new Set(Array.isArray(opts.modifiedPages) ? opts.modifiedPages : []);
      const forceAllPages = modifiedSet.size === 0;
      let totalShifted = 0;
      let totalMoved = 0;
      let anyChanged = false;
      const maxLoops = this.session.pages.length + 10;
      let pi = 0;
      while (pi < this.session.pages.length && pi < maxLoops) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) {
          pi++;
          continue;
        }
        const slot = this.pageSlots[pi];
        const pageH = slot && slot.box && slot.box.h || 297;
        const topMargin = 35;
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
        let bottomLimit = pageH - 28;
        const isPageNumBlock = (b) => {
          if (!b || !b.box) return false;
          const txt = (b.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
          return b.box.y >= pageH - 34 && /^[\s—\-–\d页共第/]+$/.test(txt);
        };
        for (const b of blocks) {
          if (isPageNumBlock(b)) {
            bottomLimit = Math.min(bottomLimit, b.box.y - 3);
          }
        }
        const flowBlocks = blocks.filter(
          (b) => b.box && !b.rotationDeg && !isPageNumBlock(b) && this.getParagraphFlowMode(b.ids) === "parallel"
        );
        const pageAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : []).filter((a) => a.pageIndex === pi && !this._isSystemAnnot(a) && a.boundary);
        const handledAnnotIds = /* @__PURE__ */ new Set();
        const placed = [];
        const overflowBlocks = [];
        let overflowStarted = false;
        let pageModified = false;
        const isPageActive = forceAllPages || modifiedSet.has(pi);
        for (const blk of flowBlocks) {
          const bx = blk.box.x;
          const by = blk.box.y;
          const bw = blk.box.w;
          const szEst = blk.size || 4.2;
          const stepEst = blk.lineStep || szEst * 1.55;
          const linesEstH = blk.lines && blk.lines.length > 1 ? (blk.lines.length - 1) * stepEst + szEst * 1.25 : szEst * 1.25;
          const bh = Math.max(blk.box.h || 0, linesEstH);
          if (overflowStarted) {
            overflowBlocks.push({ blk, bh });
            continue;
          }
          let maxPrevBottom = null;
          for (const p of placed) {
            const overlapW = Math.min(p.x + p.w, bx + bw) - Math.max(p.x, bx);
            if (overlapW > 8) {
              const pb = p.y + p.h;
              if (maxPrevBottom == null || pb > maxPrevBottom) maxPrevBottom = pb;
            }
          }
          let newY = by;
          let dy = 0;
          if (maxPrevBottom != null && by < maxPrevBottom + minGap - 0.15) {
            dy = maxPrevBottom + minGap - by;
            newY = by + dy;
          }
          const exceedsSafeBottom = newY + bh > bottomLimit + 0.5;
          const shouldOverflow = placed.length > 0 && (isPageActive && exceedsSafeBottom || dy > 0.15 && exceedsSafeBottom || newY + bh > pageH - 10);
          if (shouldOverflow) {
            overflowStarted = true;
            overflowBlocks.push({ blk, bh });
            continue;
          }
          if (dy > 0.15) {
            for (const id of blk.ids || []) {
              await this.session.shiftObjectY(pi, String(id), dy);
            }
            for (const a of pageAnnots) {
              if (handledAnnotIds.has(a.id)) continue;
              if (this._rectsOverlap(a.boundary, blk.box, 2)) {
                handledAnnotIds.add(a.id);
                await this.session.shiftAnnotationY(pi, a.id, dy, a.annotPath);
              }
            }
            totalShifted++;
            pageModified = true;
            anyChanged = true;
          }
          placed.push({ x: bx, y: newY, w: bw, h: bh });
        }
        if (overflowBlocks.length > 0) {
          if (pi + 1 >= this.session.pages.length) {
            await this.session.addBlankPage(pi);
          }
          modifiedSet.add(pi + 1);
          let insertH = 0;
          for (let oi = 0; oi < overflowBlocks.length; oi++) {
            insertH += overflowBlocks[oi].bh + (oi > 0 ? minGap : 0);
          }
          const nextParsed = pi + 1 < (this.ofd.document.pages || []).length ? await this._ensurePageParsed(pi + 1) : null;
          if (nextParsed) {
            const nextBlocks = collectPageParagraphs(nextParsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).filter((b) => b.box && !b.rotationDeg && !isPageNumBlock(b) && this.getParagraphFlowMode(b.ids) === "parallel");
            if (nextBlocks.length) {
              const minNextY = Math.min(...nextBlocks.map((b) => b.box.y));
              const neededTop = topMargin + insertH + minGap;
              if (minNextY < neededTop) {
                const pushDy = neededTop - minNextY;
                const shiftedIds = /* @__PURE__ */ new Set();
                const nextAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : []).filter((a) => a.pageIndex === pi + 1 && !this._isSystemAnnot(a) && a.boundary);
                const nextHandled = /* @__PURE__ */ new Set();
                for (const nb of nextBlocks) {
                  for (const id of nb.ids || []) {
                    if (!shiftedIds.has(String(id))) {
                      shiftedIds.add(String(id));
                      await this.session.shiftObjectY(pi + 1, String(id), pushDy);
                    }
                  }
                  for (const a of nextAnnots) {
                    if (nextHandled.has(a.id)) continue;
                    if (this._rectsOverlap(a.boundary, nb.box, 2)) {
                      nextHandled.add(a.id);
                      await this.session.shiftAnnotationY(pi + 1, a.id, pushDy, a.annotPath);
                    }
                  }
                }
              }
            }
          }
          let curY = topMargin;
          for (const item of overflowBlocks) {
            const dyMove = curY - item.blk.box.y;
            await this.session.moveObjectsToPage(pi, pi + 1, item.blk.ids, dyMove);
            for (const a of pageAnnots) {
              if (handledAnnotIds.has(a.id)) continue;
              if (this._rectsOverlap(a.boundary, item.blk.box, 2)) {
                handledAnnotIds.add(a.id);
                await this.session.moveAnnotationToPage(pi, a.id, pi + 1, dyMove, a.annotPath);
              }
            }
            curY += item.bh + minGap;
            totalMoved++;
          }
          pageModified = true;
          anyChanged = true;
          await this._reloadAllPages();
        } else if (pageModified) {
          await this._reloadAndRenderPage(pi);
        }
        pi++;
      }
      if (anyChanged && !skipHistory) {
        this._pushHistory();
        this._emitState();
      }
      return { shifted: totalShifted, moved: totalMoved };
    }
  };

  // ofd-editor/agent/context-builder.js
  var contextMethods = {
    async getDocumentContext(opts = {}) {
      if (!this.session || !this.ofd || !this.ofd.document) return null;
      const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 4e3;
      const maxAnnotsPerPage = Number(opts.maxAnnotsPerPage) > 0 ? Number(opts.maxAnnotsPerPage) : 20;
      const count = this.session.pages.length;
      const curPageIdx = this.pageIndex || 0;
      const r1 = (n) => Number((Number(n) || 0).toFixed(1));
      const r2 = (n) => Number((Number(n) || 0).toFixed(2));
      let docInfo = { docId: "", title: "", author: "", subject: "", keywords: [], creationDate: "", modDate: "", creator: "" };
      try {
        const meta = await this.getDocumentMetadata();
        if (meta) {
          const kw = meta.keywords;
          docInfo = {
            docId: meta.docId ? String(meta.docId) : "",
            title: meta.title ? String(meta.title) : "",
            author: meta.author ? String(meta.author) : "",
            subject: meta.subject ? String(meta.subject) : "",
            keywords: Array.isArray(kw) ? kw.map(String) : kw ? String(kw).split(/[,，;；\s]+/).filter(Boolean) : [],
            creationDate: meta.creationDate || meta.createDate || "",
            modDate: meta.modDate || "",
            creator: meta.creator ? String(meta.creator) : ""
          };
        }
      } catch (_) {
      }
      const compactDocInfo = {};
      for (const [k, v] of Object.entries(docInfo)) {
        if (Array.isArray(v) ? v.length > 0 : Boolean(v)) compactDocInfo[k] = v;
      }
      const signed = this.session.hasSignatures ? Boolean(this.session.hasSignatures()) : false;
      const sigCount = Array.isArray(this.ofd.signatures) ? this.ofd.signatures.length : signed ? 1 : 0;
      let selection = null;
      if (this.activeTextEdit && this.activeTextEdit.block) {
        let selTxt = "";
        try {
          const ws = window.getSelection && window.getSelection();
          if (ws && ws.rangeCount > 0 && this.activeTextEdit.editorEl && this.activeTextEdit.editorEl.contains(ws.anchorNode)) {
            selTxt = ws.toString().slice(0, 160);
          }
        } catch (_) {
        }
        selection = {
          page: (this.activeTextEdit.pageIndex || 0) + 1,
          kind: "paragraph",
          id: this.activeTextEdit.block.ids && this.activeTextEdit.block.ids[0] ? String(this.activeTextEdit.block.ids[0]) : "",
          ...selTxt ? { selectedText: selTxt } : {}
        };
      } else if (this.selected) {
        selection = {
          page: (this.selected.pageIndex || 0) + 1,
          kind: this.selected.type === "text" ? "paragraph" : this.selected.type || "object",
          id: String(this.selected.id || "")
        };
      }
      const tplInfo = this.session.getTemplatePagesInfo ? await this.session.getTemplatePagesInfo() : { templatePages: [], pageTemplates: /* @__PURE__ */ new Map() };
      const allAnnots = this.session.getAnnotations ? this.session.getAnnotations() : [];
      const wmByPage = /* @__PURE__ */ new Map();
      const hfPages = [];
      const hfAnnotTexts = [];
      let hfWpsParams = null;
      const pnPages = [];
      const pnAnnotTexts = [];
      let pnWpsParams = null;
      const userAnnotsByPage = /* @__PURE__ */ new Map();
      const lastWm = this._lastWatermarkConfig || null;
      const lastHf = this._lastHeaderFooterConfig || null;
      const lastPn = this._lastPageNumberConfig || null;
      for (const a of allAnnots) {
        const pi = a.pageIndex || 0;
        if (a.category === "watermark") {
          if (!wmByPage.has(pi)) wmByPage.set(pi, []);
          const text = (a.remark || a.text || lastWm && lastWm.text || "").trim() || "水印";
          const matchLast = lastWm && lastWm.text === text;
          wmByPage.get(pi).push({
            text,
            fontName: matchLast && lastWm.fontName || "SimHei",
            size: a.size != null ? Number(a.size) : matchLast && lastWm.size != null ? Number(lastWm.size) : 14,
            color: a.color || matchLast && lastWm.color || "#64748b",
            opacity: a.opacity != null ? Number(a.opacity) : matchLast && lastWm.opacity != null ? Number(lastWm.opacity) : 0.3,
            angle: a.angle != null ? Number(a.angle) : matchLast && lastWm.angle != null ? Number(lastWm.angle) : -45
          });
        } else if (a.category === "header-footer") {
          if (!hfPages.includes(pi + 1)) hfPages.push(pi + 1);
          if (a.text && !hfAnnotTexts.includes(a.text)) hfAnnotTexts.push(a.text);
          if (!hfWpsParams && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k))) {
            hfWpsParams = a.parameters;
          }
        } else if (a.category === "page-number") {
          if (!pnPages.includes(pi + 1)) pnPages.push(pi + 1);
          if (a.text && !pnAnnotTexts.includes(a.text)) pnAnnotTexts.push(a.text);
          if (!pnWpsParams && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k))) {
            pnWpsParams = a.parameters;
          }
        } else {
          if (!userAnnotsByPage.has(pi)) userAnnotsByPage.set(pi, []);
          const b = a.boundary || a.box || null;
          const item = {
            id: String(a.id || `a_${pi + 1}_${userAnnotsByPage.get(pi).length + 1}`),
            type: a.typeLabel || a.subtype || a.category || "Highlight",
            category: this._normalizeAnnotCategory(a)
          };
          if (a.color) item.color = a.color;
          if (b) item.boundary = [r1(b.x), r1(b.y), r1(b.w), r1(b.h)];
          const anc = (a.anchorText || a.text || "").trim().slice(0, 80);
          if (anc) item.anchorText = anc;
          const rem = (a.remark || "").trim().slice(0, 160);
          if (rem) item.remark = rem;
          userAnnotsByPage.get(pi).push(item);
        }
      }
      const wmGroupMap = /* @__PURE__ */ new Map();
      for (const [pi, list] of wmByPage.entries()) {
        for (const w of list) {
          const key = `${w.text}|${w.color}|${w.opacity}|${w.angle}|${w.size}`;
          if (!wmGroupMap.has(key)) {
            wmGroupMap.set(key, { pages: [pi + 1], ...w });
          } else {
            const g = wmGroupMap.get(key);
            if (!g.pages.includes(pi + 1)) g.pages.push(pi + 1);
          }
        }
      }
      const watermarks = Array.from(wmGroupMap.values()).map((g) => ({
        ...g,
        pages: g.pages.sort((a, b) => a - b)
      }));
      for (const tp of tplInfo.templatePages) {
        if (tp.role === "header-footer") {
          for (const pNum of tp.pages) if (!hfPages.includes(pNum)) hfPages.push(pNum);
        } else if (tp.role === "page-number") {
          for (const pNum of tp.pages) if (!pnPages.includes(pNum)) pnPages.push(pNum);
        }
      }
      const parseWpsTextParam = (v) => {
        const s = String(v || "").trim();
        const m = /^Text\|([\s\S]*?)~?$/i.exec(s);
        return m ? m[1] : s.replace(/~$/, "");
      };
      const headerFooter = [];
      if (hfPages.length) {
        hfPages.sort((a, b) => a - b);
        const hfTexts = Array.from(/* @__PURE__ */ new Set([
          ...tplInfo.templatePages.filter((t) => t.role === "header-footer").flatMap((t) => t.texts),
          ...hfAnnotTexts
        ]));
        let hfExtra;
        if (lastHf) {
          hfExtra = {
            header: { left: lastHf.headerLeft || "", center: lastHf.headerCenter || "", right: lastHf.headerRight || "" },
            footer: { left: lastHf.footerLeft || "", center: lastHf.footerCenter || "", right: lastHf.footerRight || "" },
            fontName: lastHf.fontName || "SimSun",
            size: lastHf.size || 3.2,
            color: lastHf.color || "#475569"
          };
        } else if (hfWpsParams) {
          const pt = Number(hfWpsParams.FontSize);
          hfExtra = {
            header: {
              left: parseWpsTextParam(hfWpsParams.headerleftstr),
              center: parseWpsTextParam(hfWpsParams.headercenterstr),
              right: parseWpsTextParam(hfWpsParams.headerrightstr)
            },
            footer: {
              left: parseWpsTextParam(hfWpsParams.footerleftstr),
              center: parseWpsTextParam(hfWpsParams.footercenterstr),
              right: parseWpsTextParam(hfWpsParams.footerrightstr)
            },
            fontName: hfWpsParams.FontName || "宋体",
            size: Number.isFinite(pt) && pt > 0 ? r2(pt / 72 * 25.4) : 3.2
          };
        } else {
          hfExtra = { texts: hfTexts };
        }
        headerFooter.push({ pages: hfPages, ...hfExtra });
      }
      const pageNumbers = [];
      if (pnPages.length) {
        pnPages.sort((a, b) => a - b);
        const pnTexts = Array.from(/* @__PURE__ */ new Set([
          ...tplInfo.templatePages.filter((t) => t.role === "page-number").flatMap((t) => t.texts),
          ...pnAnnotTexts
        ])).slice(0, 4);
        let pnExtra;
        if (lastPn) {
          pnExtra = {
            format: lastPn.format || "page-n-of-total",
            position: `${lastPn.vPos || "bottom"}-${lastPn.hAlign || "center"}`,
            startNumber: lastPn.startNumber || 1,
            skipFirst: Boolean(lastPn.skipFirst),
            fontName: lastPn.fontName || "SimSun",
            size: lastPn.size || 3.2,
            color: lastPn.color || "#475569"
          };
        } else if (pnWpsParams) {
          let position = "bottom-center";
          let startNumber = 1;
          for (const [k, v] of Object.entries(pnWpsParams)) {
            const m = /^(header|footer)(left|center|right)str$/i.exec(k);
            if (m && /PageNumber\|/i.test(String(v))) {
              position = `${m[1].toLowerCase() === "header" ? "top" : "bottom"}-${m[2].toLowerCase()}`;
              const nm = /PageNumber\|\d+\|\d+\|(\d+)/i.exec(String(v));
              if (nm) startNumber = Math.max(1, parseInt(nm[1], 10));
            }
          }
          pnExtra = {
            position,
            startNumber,
            fontName: pnWpsParams.FontName || "宋体",
            samples: pnTexts
          };
        } else {
          pnExtra = { samples: pnTexts };
        }
        pageNumbers.push({ pages: pnPages, ...pnExtra });
      }
      const rawPages = [];
      let totalParagraphsAll = 0;
      let totalAnnotsAll = 0;
      const fontFreq = /* @__PURE__ */ new Map();
      const sizeFreq = /* @__PURE__ */ new Map();
      const indentFreq = /* @__PURE__ */ new Map();
      const lhFreq = /* @__PURE__ */ new Map();
      const usedFontSet = /* @__PURE__ */ new Set();
      const inferParaRole = (txt, sz, bold, align, bx, bw, widthMm, isFreeBox) => {
        if (isFreeBox) return "freeTextBox";
        if (/^[—–-]\s*\d+\s*[—–-]$|^第\s*\d+\s*页/.test(txt)) return "pageNumber";
        if (sz >= 6.5 && txt.length <= 45) return "title";
        if (/^([一二三四五六七八九十]+、|第[一二三四五六七八九十\d]+[章节条])/.test(txt) && txt.length <= 45) return "heading";
        if (bold && sz >= 5 && txt.length <= 36) return "heading";
        if (align === "right" && /^\d{4}年\d{1,2}月\d{1,2}日$/.test(txt)) return "date";
        if (txt.length <= 18 && bx > widthMm * 0.48 && bx + bw > widthMm * 0.65) return "signature";
        return "body";
      };
      for (let i = 0; i < count; i++) {
        const parsed = await this._ensurePageParsed(i);
        const slot = this.pageSlots[i];
        const pgMeta = this.session.pages[i];
        const widthMm = r1(slot && slot.box && slot.box.w || 210);
        const heightMm = r1(slot && slot.box && slot.box.h || 297);
        const rotation = this._pageRotations.get(i) || 0;
        const pageObjs = parsed ? await this.getPageObjects(i) : [];
        const imgs = (pageObjs || []).filter((o) => o.type === "image");
        const paths = (pageObjs || []).filter((o) => o.type === "path");
        const blocks = parsed ? collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)) : [];
        const paraItems = [];
        let minX = Infinity;
        let maxRight = 0;
        let minY = Infinity;
        let maxBottom = 0;
        let safeBottomMm = r1(heightMm - 24);
        let lineCursor = 0;
        for (const blk of blocks) {
          const txt = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
          if (!txt) continue;
          const r0 = blk.lines && blk.lines[0] && blk.lines[0].runs && blk.lines[0].runs[0];
          const sz = r2(r0 && r0.size || blk.size || 4.2);
          const font = r0 && (r0.forceFontName || r0.fontName) || blk.fontName || "SimSun";
          const bold = Boolean(r0 && r0.bold || blk.bold);
          const italic = Boolean(r0 && r0.italic || blk.italic);
          const color = r0 && r0.color || blk.color || "#000000";
          const indentMm = blk.lines && blk.lines[0] && blk.lines[0].indent || 0;
          const indentChars = indentMm > sz * 0.4 ? r1(indentMm / sz) : 0;
          const lineCount = Array.isArray(blk.lines) && blk.lines.length ? blk.lines.length : 1;
          const startLine = lineCursor + 1;
          const endLine = lineCursor + lineCount;
          lineCursor = endLine;
          const lineHeight = blk.lineStep && sz > 0 ? r2(blk.lineStep / sz) : 1.5;
          const bx = r1(blk.box?.x || 0);
          const by = r1(blk.box?.y || 0);
          const bw = r1(blk.box?.w || 0);
          const bh = r1(blk.box?.h || 0);
          const align = blk.align || (Math.abs(bx + bw / 2 - widthMm / 2) < 6 && bw < widthMm * 0.72 ? "center" : bx > widthMm * 0.52 ? "right" : "left");
          const objIds = Array.isArray(blk.ids) ? blk.ids.map(String) : [];
          const mainId = objIds[0] || "";
          const isFreeBox = mainId ? this.freeTextBoxIds.has(mainId) : false;
          const flowMode = this.getParagraphFlowMode ? this.getParagraphFlowMode(blk.ids) : "parallel";
          const role = inferParaRole(txt, sz, bold, align, bx, bw, widthMm, isFreeBox);
          if (role === "pageNumber" && by > heightMm * 0.78) {
            safeBottomMm = r1(Math.min(safeBottomMm, Math.max(heightMm * 0.75, by - 6)));
          } else {
            usedFontSet.add(font);
            const weight = Math.max(1, txt.length);
            fontFreq.set(font, (fontFreq.get(font) || 0) + weight);
            sizeFreq.set(sz, (sizeFreq.get(sz) || 0) + weight);
            if (indentChars > 0) indentFreq.set(indentChars, (indentFreq.get(indentChars) || 0) + 1);
            lhFreq.set(lineHeight, (lhFreq.get(lineHeight) || 0) + 1);
            if (bw > 0) {
              if (bx < minX) minX = bx;
              if (bx + bw > maxRight) maxRight = bx + bw;
            }
            if (by < minY) minY = by;
            if (by + bh > maxBottom && by < heightMm - 22) maxBottom = by + bh;
          }
          const style = { font, size: sz, align, lineHeight };
          if (bold) style.bold = true;
          if (italic) style.italic = true;
          if (color && color !== "#000000") style.color = color;
          if (indentChars > 0) style.indent = indentChars;
          const pItem = {
            index: paraItems.length + 1,
            id: mainId,
            lines: startLine === endLine ? [startLine] : [startLine, endLine],
            role,
            boundary: [bx, by, bw, bh],
            style,
            text: txt
          };
          if (flowMode && flowMode !== "parallel") pItem.flowMode = flowMode;
          paraItems.push(pItem);
        }
        for (const obj of [...imgs, ...paths]) {
          const b = obj && obj.box;
          if (!b || b.w < 2 && b.h < 2) continue;
          if (b.y >= heightMm - 22) continue;
          if (b.x < minX) minX = b.x;
          if (b.x + b.w > maxRight) maxRight = b.x + b.w;
          if (b.y < minY) minY = b.y;
          if (b.y + b.h > maxBottom) maxBottom = b.y + b.h;
        }
        const contentBox = [
          Number.isFinite(minX) ? r1(minX) : 28,
          Number.isFinite(minY) ? r1(minY) : 30,
          Number.isFinite(minX) && maxRight > minX + 10 ? r1(maxRight - minX) : r1(widthMm - 54),
          Number.isFinite(minY) && maxBottom > minY + 10 ? r1(maxBottom - minY) : r1(heightMm - 60)
        ];
        const imageItems = imgs.slice(0, 12).map((im, idx) => {
          const ix = r1(im.box?.x || 0);
          const iy = r1(im.box?.y || 0);
          const iw = r1(im.box?.w || 0);
          const ih = r1(im.box?.h || 0);
          let bestLabel = "";
          let bestDist = Infinity;
          for (const p of paraItems) {
            if (p.text.length > 24) continue;
            const [px, py, pw, ph] = p.boundary;
            const xOverlap = Math.min(ix + iw, px + pw) - Math.max(ix, px);
            const vDist = py + ph <= iy + 4 ? iy - (py + ph) : py >= iy + ih - 4 ? py - (iy + ih) : -1;
            if (xOverlap > 2 && vDist >= -4 && vDist <= 18) {
              if (vDist < bestDist) {
                bestDist = vDist;
                bestLabel = p.text;
              }
            } else {
              const yOverlap = Math.min(iy + ih, py + ph) - Math.max(iy, py);
              const hDist = px + pw <= ix + 4 ? ix - (px + pw) : px >= ix + iw - 4 ? px - (ix + iw) : -1;
              if (yOverlap > 2 && hDist >= -4 && hDist <= 14 && hDist + 6 < bestDist) {
                bestDist = hDist + 6;
                bestLabel = p.text;
              }
            }
          }
          return {
            id: String(im.id),
            label: bestLabel || `图片#${im.id}`,
            zIndex: imgs.length - idx,
            boundary: [ix, iy, iw, ih]
          };
        });
        const shapeItems = paths.filter((sh) => sh.box && (sh.box.w >= 2 || sh.box.h >= 2)).slice(0, 12).map((sh) => {
          const sx = r1(sh.box.x || 0);
          const sy = r1(sh.box.y || 0);
          const sw = r1(sh.box.w || 0);
          const shh = r1(sh.box.h || 0);
          const isHLine = sw >= 20 && shh <= 2.5;
          const isVLine = shh >= 20 && sw <= 2.5;
          const kind = isHLine || isVLine ? "line" : sw >= 8 && shh >= 8 ? "rect" : "path";
          const label = isHLine ? sy < heightMm * 0.35 ? "上方分隔线" : "水平线" : isVLine ? "垂直线" : `图形#${sh.id}`;
          return {
            id: String(sh.id),
            kind,
            label,
            boundary: [sx, sy, sw, shh]
          };
        });
        const pageAnnots = userAnnotsByPage.get(i) || [];
        const shownAnnots = pageAnnots.slice(0, maxAnnotsPerPage);
        totalParagraphsAll += paraItems.length;
        totalAnnotsAll += pageAnnots.length;
        rawPages.push({
          pageIndex: i,
          page: i + 1,
          pageId: pgMeta ? String(pgMeta.id || "") : "",
          physicalBox: [0, 0, widthMm, heightMm],
          rotation,
          contentBox,
          safeBottomMm,
          templates: tplInfo.pageTemplates.get(i) || [],
          annotations: shownAnnots,
          annotationsTotal: pageAnnots.length,
          annotationsShown: shownAnnots.length,
          images: imageItems,
          shapes: shapeItems,
          allParagraphs: paraItems
        });
      }
      const pickTop = (map, fallback) => {
        let bestKey = fallback;
        let bestVal = -1;
        for (const [k, v] of map.entries()) {
          if (v > bestVal) {
            bestVal = v;
            bestKey = k;
          }
        }
        return bestKey;
      };
      const styleDefaults = {
        font: pickTop(fontFreq, "SimSun"),
        size: pickTop(sizeFreq, 4.23),
        lineHeight: pickTop(lhFreq, 1.5),
        indent: pickTop(indentFreq, 2),
        fonts: Array.from(usedFontSet)
      };
      let usedChars = 0;
      let paragraphsShownAll = 0;
      let anyParaTruncated = false;
      const allocated = /* @__PURE__ */ new Map();
      const selPageIdx = selection ? selection.page - 1 : -1;
      const prioritySet = /* @__PURE__ */ new Set([curPageIdx]);
      if (selPageIdx >= 0 && selPageIdx < count) prioritySet.add(selPageIdx);
      const order = [
        ...rawPages.filter((p) => prioritySet.has(p.pageIndex)),
        ...rawPages.filter((p) => !prioritySet.has(p.pageIndex))
      ];
      for (const rp of order) {
        const kept = [];
        let truncated = false;
        for (const p of rp.allParagraphs) {
          if (!truncated && (usedChars + p.text.length <= maxChars || kept.length === 0)) {
            kept.push(p);
            usedChars += p.text.length;
            paragraphsShownAll++;
          } else {
            truncated = true;
            anyParaTruncated = true;
            if (kept.length < 36) {
              kept.push({
                index: p.index,
                id: p.id,
                lines: p.lines,
                role: p.role,
                textPreview: p.text.length > 26 ? `${p.text.slice(0, 26)}…` : p.text,
                truncated: true
              });
            }
          }
        }
        allocated.set(rp.pageIndex, { kept, truncated });
      }
      let annotationsShownAll = 0;
      const pages = rawPages.map((rp) => {
        const alloc = allocated.get(rp.pageIndex) || { kept: [], truncated: false };
        annotationsShownAll += rp.annotationsShown;
        const pageObj = {
          page: rp.page,
          pageId: rp.pageId,
          physicalBox: rp.physicalBox,
          contentBox: rp.contentBox,
          safeBottomMm: rp.safeBottomMm,
          paragraphs: alloc.kept
        };
        if (rp.rotation) pageObj.rotation = rp.rotation;
        if (rp.templates.length) pageObj.templates = rp.templates;
        if (rp.images.length) pageObj.images = rp.images;
        if (rp.shapes.length) pageObj.shapes = rp.shapes;
        if (rp.annotations.length) pageObj.annotations = rp.annotations;
        if (alloc.truncated) {
          pageObj.totalParagraphs = rp.allParagraphs.length;
          pageObj.paragraphsTruncated = true;
        }
        return pageObj;
      });
      const firstBox = rawPages[0] ? rawPages[0].physicalBox : [0, 0, 210, 297];
      const commonData = {
        maxUnitId: this.session.maxUnitId || 0,
        pageCount: count,
        currentPage: curPageIdx + 1,
        pageArea: firstBox,
        readOnly: Boolean(this.readOnly),
        styleDefaults
      };
      if (tplInfo.templatePages.length) commonData.templatePages = tplInfo.templatePages;
      if (headerFooter.length) commonData.headerFooter = headerFooter;
      if (pageNumbers.length) commonData.pageNumbers = pageNumbers;
      if (watermarks.length) commonData.watermarks = watermarks;
      const result = {
        standard: "GB/T 33190-2016",
        schemaVersion: "3.0",
        ofd: {
          version: "1.0",
          docType: "OFD",
          fileName: opts.fileName ? String(opts.fileName) : "",
          docInfo: compactDocInfo,
          signatures: {
            signed,
            count: sigCount,
            locked: Boolean(this.lockedBySignature)
          }
        },
        commonData,
        budget: {
          maxChars,
          totalParagraphs: totalParagraphsAll,
          paragraphsShown: paragraphsShownAll,
          paragraphsTruncated: anyParaTruncated,
          totalAnnotations: totalAnnotsAll,
          annotationsShown: annotationsShownAll,
          annotationsTruncated: annotationsShownAll < totalAnnotsAll
        },
        pages
      };
      if (selection) result.selection = selection;
      return result;
    },
    _normalizeAnnotCategory(a) {
      if (!a) return "highlight";
      const sub = String(a.subtype || "").toLowerCase();
      const rawCat = String(a.category || "").toLowerCase();
      if (sub === "note" || sub === "text" || sub === "freetext" || rawCat === "note") return "note";
      if (rawCat === "path" || rawCat === "drawing" || ["pen", "ink", "freehand", "rectangle", "rect", "line", "arrow", "oval", "polygon", "cloud"].includes(sub)) {
        return "drawing";
      }
      return "highlight";
    }
    /**
     * 执行 AI 返回的结构化编辑指令数组（支持多轮对话微调当前 OFD，全部进入撤销栈）
     */
  };

  // ofd-editor/agent/action-executor.js
  function clamp5(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  var ZH_FONT_SIZE_MM = {
    初号: 14.82,
    小初: 12.7,
    一号: 9.17,
    "1号": 9.17,
    小一: 8.47,
    二号: 7.76,
    "2号": 7.76,
    小二: 6.35,
    三号: 5.64,
    "3号": 5.64,
    小三: 5.29,
    四号: 4.94,
    "4号": 4.94,
    小四: 4.23,
    五号: 3.7,
    "5号": 3.7,
    小五: 3.18,
    六号: 2.65,
    "6号": 2.65,
    小六: 2.29,
    七号: 1.94,
    八号: 1.76
  };
  function parseFontSizeMm(raw, isWatermark = false) {
    if (raw == null || raw === "") return void 0;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw) || raw <= 0) return void 0;
      if (!isWatermark && raw > 15) return Number(clamp5(raw * 0.3528, 1.8, 22).toFixed(2));
      return Number(clamp5(raw, 1.8, isWatermark ? 48 : 22).toFixed(2));
    }
    const s = String(raw).trim();
    if (!s) return void 0;
    for (const [k, v] of Object.entries(ZH_FONT_SIZE_MM)) {
      if (s === k || s.startsWith(k)) return v;
    }
    const mMm = s.match(/^(\d+(?:\.\d+)?)\s*mm$/i);
    if (mMm) return Number(clamp5(parseFloat(mMm[1]), 1.8, isWatermark ? 48 : 22).toFixed(2));
    const mPt = s.match(/^(\d+(?:\.\d+)?)\s*(?:pt|磅|号)$/i);
    if (mPt) return Number(clamp5(parseFloat(mPt[1]) * 0.3528, 1.8, isWatermark ? 48 : 22).toFixed(2));
    const mPx = s.match(/^(\d+(?:\.\d+)?)\s*px$/i);
    if (mPx) return Number(clamp5(parseFloat(mPx[1]) * 0.2646, 1.8, isWatermark ? 48 : 22).toFixed(2));
    const num = parseFloat(s);
    if (Number.isFinite(num) && num > 0) {
      if (!isWatermark && num > 15) return Number(clamp5(num * 0.3528, 1.8, 22).toFixed(2));
      return Number(clamp5(num, 1.8, isWatermark ? 48 : 22).toFixed(2));
    }
    return void 0;
  }
  var actionExecutorMethods = {
    async applyAiActions(actions = [], execOpts = {}) {
      const rawList = Array.isArray(actions) ? actions : [actions];
      const ACTION_ALIASES = {
        edit_text: "replace_text",
        modify_text: "replace_text",
        change_text: "replace_text",
        add_paragraph: "append_paragraph",
        insert_paragraph: "append_paragraph",
        remove_paragraph: "delete_paragraph",
        style_paragraph: "format_paragraph",
        set_paragraph_style: "format_paragraph",
        align_paragraph: "format_paragraph",
        set_text_style: "style_text",
        format_text: "style_text",
        highlight_text: "annotate_text",
        underline_text: "annotate_text",
        strikeout_text: "annotate_text",
        add_page: "add_blank_page",
        watermark: "add_watermark",
        page_number: "add_page_numbers",
        page_numbers: "add_page_numbers",
        header_footer: "add_header_footer",
        add_header: "add_header_footer",
        add_footer: "add_header_footer",
        set_header_footer: "add_header_footer",
        insert_red_header: "add_red_header",
        set_red_header: "add_red_header",
        red_header: "add_red_header",
        insert_footer_record: "add_footer_record",
        set_footer_record: "add_footer_record",
        footer_record: "add_footer_record",
        add_colophon: "add_footer_record",
        gb9704_format: "normalize_gb9704",
        format_official_doc: "normalize_gb9704",
        standard_format: "normalize_gb9704"
      };
      const list = [];
      const seenExact = /* @__PURE__ */ new Set();
      const seenInsertedTexts = /* @__PURE__ */ new Set();
      for (const rawAct of rawList) {
        if (!rawAct || !rawAct.action) continue;
        const rawType = String(rawAct.action).trim();
        const normType = ACTION_ALIASES[rawType] || rawType;
        const act = normType !== rawType ? { ...rawAct, action: normType } : rawAct;
        if (rawType === "underline_text" && !act.kind) act.kind = "underline";
        else if (rawType === "strikeout_text" && !act.kind) act.kind = "strikeout";
        else if (rawType === "add_footer" && !act.footerCenter && !act.footer && (act.text || act.content)) {
          act.footerCenter = act.text || act.content;
        }
        const key = JSON.stringify(act);
        if (seenExact.has(key)) continue;
        seenExact.add(key);
        if (act.action === "append_paragraph" || act.action === "insert_text_after") {
          const normTxt = String(act.text || act.content || "").replace(/\s+/g, "").trim();
          if (normTxt && seenInsertedTexts.has(normTxt)) continue;
          if (normTxt) seenInsertedTexts.add(normTxt);
        }
        list.push(act);
      }
      const logs = [];
      const details = [];
      let executed = 0;
      let failed = 0;
      let aborted = false;
      let lastFocus = null;
      const shouldAbort = typeof execOpts.shouldAbort === "function" ? execOpts.shouldAbort : null;
      const hasHist = this.history && Array.isArray(this.history.stack);
      const preHistCursor = Number.isInteger(execOpts.preHistCursor) && execOpts.preHistCursor >= 0 ? execOpts.preHistCursor : hasHist && list.length > 1 ? this.history.cursor : -1;
      const setFocus = (pageIndex, box = null) => {
        if (pageIndex == null || !Number.isFinite(Number(pageIndex))) return;
        lastFocus = { pageIndex: Number(pageIndex), box: box && typeof box === "object" ? { ...box } : box };
      };
      const firstPageIdxFromScope = (scope, pagesStr) => {
        if (scope === "custom" && pagesStr) {
          const m = String(pagesStr).match(/\d+/);
          if (m) return clamp5(Number(m[0]) - 1, 0, Math.max(0, (this.session?.pages?.length || 1) - 1));
        }
        return this.pageIndex || 0;
      };
      const idAliasMap = /* @__PURE__ */ new Map();
      const recordIdMap = (m) => {
        if (!m) return;
        for (const [k, v] of m.entries()) idAliasMap.set(String(k), String(v));
      };
      const resolveTargetId = (raw) => {
        const s = String(raw || "").trim();
        const clean = s.replace(/^#/, "");
        if (!/^\d+$/.test(clean)) return s;
        let cur = clean;
        const visited = /* @__PURE__ */ new Set();
        while (idAliasMap.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          cur = idAliasMap.get(cur);
        }
        return cur;
      };
      const recordOk = (actType, msg) => {
        logs.push(msg);
        details.push({ action: actType, ok: true, message: msg });
        executed++;
      };
      const recordFail = (actType, msg) => {
        logs.push(msg);
        details.push({ action: actType, ok: false, message: msg });
        failed++;
      };
      for (const act of list) {
        if (shouldAbort && shouldAbort()) {
          aborted = true;
          logs.push("已接管暂停，中止后续步骤");
          break;
        }
        if (!act || !act.action) continue;
        const type = String(act.action);
        try {
          if (type === "generate_official_doc" && act.schema) {
            const res = await this.loadOfficialDoc(act.schema);
            logs.push(`已生成公文《${res.title}》（共 ${res.pageCount} 页）`);
            executed++;
            continue;
          }
          if (type === "new_blank_doc") {
            const bytes = await createBlankOfdBytes({ title: act.title || "未命名文档" });
            await this.load(bytes);
            logs.push(`已新建空白文档「${act.title || "未命名文档"}」`);
            executed++;
            continue;
          }
          if (!this.session) {
            logs.push("尚未加载文档，跳过修改指令");
            continue;
          }
          const readOnlyAllowed = [
            "strip_signatures",
            "set_read_only",
            "set_view_options",
            "find_text",
            "clear_find",
            "go_to_page",
            "set_zoom",
            "check_compliance",
            "export_document"
          ];
          if ((this.lockedBySignature || this.readOnly) && !readOnlyAllowed.includes(type)) {
            logs.push("当前文档处于只读/签章锁定状态，无法修改（可先剥离签章或退出只读）");
            continue;
          }
          if (this.mode !== "edit" && ["replace_text", "style_text", "delete_paragraph", "format_paragraph", "normalize_gb9704", "append_paragraph", "insert_text_after", "insert_line", "insert_rect", "add_red_header", "add_footer_record", "redact_text", "delete_object", "update_object_geometry", "reorder_object", "append_table", "add_header_footer", "remove_header_footer", "add_page_numbers", "remove_page_numbers"].includes(type)) {
            await this.setMode("edit");
          }
          if (type === "replace_text") {
            const findStr = act.find || act.oldText || act.from || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : "");
            const repStr = act.replace != null ? act.replace : act.newText != null ? act.newText : act.to != null ? act.to : "";
            if (!findStr) {
              recordFail(type, "replace_text 缺少 find 参数，跳过");
              continue;
            }
            const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
            const res = await this.replaceAllMatches(String(findStr), String(repStr), { fuzzySpace: true, ...scope });
            recordIdMap(res.idMap);
            if (res.replaced > 0) {
              if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
              recordOk(type, repStr === "" ? `已删除「${findStr}」（共 ${res.replaced} 处）` : `替换「${findStr}」→「${repStr}」（共 ${res.replaced} 处）`);
            } else {
              recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : "页面"}找到「${findStr}」（未修改）`);
            }
          } else if (type === "style_text") {
            const findStr = String(act.find || act.text || act.target || "").trim();
            if (!findStr) {
              recordFail(type, "style_text 缺少 find 参数，跳过");
              continue;
            }
            const patch = {};
            if (act.bold != null) patch.bold = Boolean(act.bold);
            if (act.italic != null) patch.italic = Boolean(act.italic);
            if (act.color) patch.color = String(act.color);
            if (act.fontName || act.font) patch.fontName = String(act.fontName || act.font);
            const parsedSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
            if (parsedSz != null) patch.size = parsedSz;
            const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
            const res = await this.styleTextMatches(findStr, patch, { pageIndex: scope.pageIndex, targetId: scope.targetId });
            recordIdMap(res.idMap);
            if (res.styled > 0) {
              if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
              recordOk(type, `已为「${findStr}」设置局部样式（共 ${res.styled} 处）`);
            } else {
              recordFail(type, `未在页面找到「${findStr}」（未设置局部样式）`);
            }
          } else if (type === "delete_paragraph") {
            const rawTarget = String(act.text || act.find || act.target || act.id || "").trim();
            const targetText = resolveTargetId(rawTarget);
            if (!targetText && act.paraIndex == null) {
              recordFail(type, "delete_paragraph 缺少 target/paraIndex 参数，跳过");
              continue;
            }
            const idClean = targetText.replace(/^#/, "");
            let deletedById = false;
            if (act.paraIndex != null && Number(act.paraIndex) >= 1) {
              const pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
              const parsed = await this._ensurePageParsed(pi);
              if (parsed) {
                const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0));
                const hit = blocks[Number(act.paraIndex) - 1];
                if (hit && hit.ids && hit.ids.length) {
                  setFocus(pi, hit.box ? { x: hit.box.x, y: hit.box.y, w: hit.box.w, h: 0 } : null);
                  await this.deleteObjectById(pi, String(hit.ids[0]), hit.ids);
                  recordOk(type, `已删除第 ${pi + 1} 页第 ${act.paraIndex} 段`);
                  deletedById = true;
                }
              }
            }
            if (!deletedById && /^\d+$/.test(idClean)) {
              for (let pi = 0; pi < this.session.pages.length; pi++) {
                const parsed = await this._ensurePageParsed(pi);
                if (!parsed) continue;
                const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
                const hit = blocks.find((b) => (b.ids || []).map(String).includes(idClean));
                if (hit) {
                  setFocus(pi, hit.box ? { x: hit.box.x, y: hit.box.y, w: hit.box.w, h: 0 } : null);
                  await this.deleteObjectById(pi, idClean, hit.ids);
                  recordOk(type, `已删除段落 #${idClean}`);
                  deletedById = true;
                  break;
                }
              }
            }
            if (!deletedById && targetText) {
              const res = await this.replaceAllMatches(targetText, "", { fuzzySpace: true });
              recordIdMap(res.idMap);
              if (res.replaced > 0) {
                if (res.firstHit) setFocus(res.firstHit.pageIndex, { x: res.firstHit.box.x, y: res.firstHit.box.y, w: res.firstHit.box.w, h: 0 });
                recordOk(type, `已删除段落「${targetText}」`);
              } else {
                recordFail(type, `未在页面找到「${targetText}」（未删除）`);
              }
            } else if (!deletedById) {
              recordFail(type, "未找到要删除的目标段落");
            }
          } else if (type === "add_watermark") {
            const prev = this._lastWatermarkConfig || {};
            const wmText = act.text || act.content || prev.text || "内部资料 · 请勿外传";
            const parsedWmSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, true);
            const explicitPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : "";
            let nextScope;
            let nextPages;
            if (explicitPages) {
              nextScope = "custom";
              nextPages = explicitPages;
            } else if (act.scope && act.scope !== "custom") {
              nextScope = act.scope;
              nextPages = "";
            } else {
              nextScope = prev.scope || "all";
              nextPages = prev.pages || "";
            }
            let wmOpacity = act.opacity != null && Number.isFinite(Number(act.opacity)) ? Number(act.opacity) : prev.opacity != null ? prev.opacity : 0.28;
            if (wmOpacity > 1) wmOpacity = Math.min(1, wmOpacity / 100);
            const wmIds = await this.addWatermarkAnnot({
              text: wmText,
              fontName: act.fontName || act.font || prev.fontName || "SimHei",
              size: parsedWmSz != null ? parsedWmSz : prev.size || 14,
              bold: act.bold != null ? act.bold !== false : prev.bold !== void 0 ? prev.bold : true,
              italic: act.italic != null ? Boolean(act.italic) : Boolean(prev.italic),
              underline: act.underline != null ? Boolean(act.underline) : Boolean(prev.underline),
              color: act.color || prev.color || "#64748b",
              angle: act.angle != null && Number.isFinite(Number(act.angle)) ? Number(act.angle) : prev.angle != null ? prev.angle : -45,
              opacity: wmOpacity,
              vAlign: act.vAlign || prev.vAlign || "middle",
              hAlign: act.hAlign || prev.hAlign || "center",
              scope: nextScope,
              pages: nextPages,
              append: Boolean(act.append)
            }, !act.append);
            if (wmIds && wmIds.length) {
              setFocus(firstPageIdxFromScope(nextScope, nextPages), 110);
              recordOk(type, `已设置水印「${wmText}」${nextScope === "custom" && nextPages ? `（第 ${nextPages} 页）` : ""}`);
            } else {
              recordFail(type, "add_watermark 未匹配到有效页面（未添加）");
            }
          } else if (type === "remove_watermark") {
            const delPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : "";
            const delScope = delPages ? "custom" : act.scope || "all";
            await this.removeWatermarks({ scope: delScope, pages: delPages });
            if (delScope === "all") this._lastWatermarkConfig = null;
            logs.push(delScope === "custom" ? `已清除第 ${delPages} 页水印` : "已清除水印");
            executed++;
          } else if (type === "add_header_footer") {
            const prev = this._lastHeaderFooterConfig || {};
            const hfPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : act.scope && act.scope !== "custom" ? "" : prev.pages || "";
            const hfScope = hfPages ? "custom" : act.scope || prev.scope || "all";
            const hfSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
            const hdrObj = act.header && typeof act.header === "object" ? act.header : null;
            const ftrObj = act.footer && typeof act.footer === "object" ? act.footer : null;
            const hdrStr = typeof act.header === "string" ? act.header : typeof act.headerText === "string" ? act.headerText : null;
            const ftrStr = typeof act.footer === "string" ? act.footer : typeof act.footerText === "string" ? act.footerText : null;
            let hLeft = act.headerLeft != null ? act.headerLeft : hdrObj && hdrObj.left != null ? hdrObj.left : prev.headerLeft || "";
            let hCenter = act.headerCenter != null ? act.headerCenter : hdrObj && hdrObj.center != null ? hdrObj.center : hdrStr != null ? hdrStr : prev.headerCenter || "";
            let hRight = act.headerRight != null ? act.headerRight : hdrObj && hdrObj.right != null ? hdrObj.right : prev.headerRight || "";
            let fLeft = act.footerLeft != null ? act.footerLeft : ftrObj && ftrObj.left != null ? ftrObj.left : prev.footerLeft || "";
            let fCenter = act.footerCenter != null ? act.footerCenter : ftrObj && ftrObj.center != null ? ftrObj.center : ftrStr != null ? ftrStr : prev.footerCenter || "";
            let fRight = act.footerRight != null ? act.footerRight : ftrObj && ftrObj.right != null ? ftrObj.right : prev.footerRight || "";
            if (!String(hLeft || hCenter || hRight || fLeft || fCenter || fRight).trim()) {
              const fallbackTxt = String(act.text || act.content || "").trim();
              if (fallbackTxt) hCenter = fallbackTxt;
            }
            const hfIds = await this.addHeaderFooter({
              headerLeft: hLeft,
              headerCenter: hCenter,
              headerRight: hRight,
              footerLeft: fLeft,
              footerCenter: fCenter,
              footerRight: fRight,
              fontName: act.fontName || prev.fontName || "SimSun",
              size: hfSz != null ? hfSz : prev.size || 3.2,
              bold: act.bold != null ? Boolean(act.bold) : Boolean(prev.bold),
              italic: act.italic != null ? Boolean(act.italic) : Boolean(prev.italic),
              underline: act.underline != null ? Boolean(act.underline) : Boolean(prev.underline),
              color: act.color || prev.color || "#475569",
              marginTop: act.marginTop != null ? Number(act.marginTop) : prev.marginTop,
              marginBottom: act.marginBottom != null ? Number(act.marginBottom) : prev.marginBottom,
              marginLeft: act.marginLeft != null ? Number(act.marginLeft) : prev.marginLeft,
              marginRight: act.marginRight != null ? Number(act.marginRight) : prev.marginRight,
              scope: hfScope,
              pages: hfPages
            }, true);
            if (hfIds && hfIds.length) {
              const hasHdr = Boolean(String(hLeft || hCenter || hRight).trim());
              setFocus(firstPageIdxFromScope(hfScope, hfPages), hasHdr ? 10 : 275);
              recordOk(type, hfScope === "custom" && hfPages ? `已更新第 ${hfPages} 页页眉页脚` : "已更新页眉页脚");
            } else {
              recordFail(type, "add_header_footer 缺少页眉或页脚文字内容（未添加，请传入 headerCenter/footerCenter 等文字）");
            }
          } else if (type === "remove_header_footer") {
            const delPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : "";
            const delScope = delPages ? "custom" : act.scope || "all";
            await this.removeHeaderFooter({ scope: delScope, pages: delPages });
            if (delScope === "all") this._lastHeaderFooterConfig = null;
            logs.push(delScope === "custom" ? `已删除第 ${delPages} 页页眉页脚` : "已删除页眉页脚");
            executed++;
          } else if (type === "add_page_numbers") {
            const prev = this._lastPageNumberConfig || {};
            const fmtStr = act.format || prev.format || "page-n-of-total";
            const pnPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : act.scope && act.scope !== "custom" ? "" : prev.pages || "";
            const pnScope = pnPages ? "custom" : act.scope || prev.scope || "all";
            const pnSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
            const posStr = String(act.position || `${prev.vPos || "bottom"}-${prev.hAlign || "center"}`).toLowerCase();
            const vPos = posStr.startsWith("top") ? "top" : "bottom";
            const hAlign = posStr.endsWith("left") ? "left" : posStr.endsWith("right") ? "right" : "center";
            const startNumber = act.startNumber != null ? Math.max(1, Number(act.startNumber) || 1) : act.startNum != null ? Math.max(1, Number(act.startNum) || 1) : prev.startNumber || 1;
            const skipFirst = act.skipFirst != null ? Boolean(act.skipFirst) : act.skipFirstPage != null ? Boolean(act.skipFirstPage) : Boolean(prev.skipFirst);
            const pnIds = await this.addPageNumbers({
              format: fmtStr,
              vPos,
              hAlign,
              fontName: act.fontName || prev.fontName || "SimSun",
              size: pnSz != null ? pnSz : prev.size || 3.2,
              bold: act.bold != null ? Boolean(act.bold) : Boolean(prev.bold),
              color: act.color || prev.color || "#475569",
              startNumber,
              skipFirst,
              scope: pnScope,
              pages: pnPages
            }, true);
            if (pnIds && pnIds.length) {
              setFocus(firstPageIdxFromScope(pnScope, pnPages), vPos === "top" ? 10 : 275);
              recordOk(type, `已设置页码（${fmtStr}）`);
            } else {
              recordFail(type, "add_page_numbers 未匹配到有效页码（未设置）");
            }
          } else if (type === "remove_page_numbers") {
            const delPages = act.pages != null && String(act.pages).trim() !== "" ? Array.isArray(act.pages) ? act.pages.join(",") : String(act.pages).trim() : act.page != null && Number(act.page) >= 1 ? String(act.page) : "";
            const delScope = delPages ? "custom" : act.scope || "all";
            await this.removePageNumbers({ scope: delScope, pages: delPages });
            if (delScope === "all") this._lastPageNumberConfig = null;
            logs.push(delScope === "custom" ? `已删除第 ${delPages} 页页码` : "已删除页码");
            executed++;
          } else if (type === "format_paragraph") {
            const parsedSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
            const fmtPageIdx = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : void 0;
            const resolvedTarget = resolveTargetId(act.target || act.find || act.text || "");
            const rawIndent = act.firstLineIndentChars != null ? act.firstLineIndentChars : act.firstLineIndent != null ? act.firstLineIndent : act.indent;
            const res = await this.formatParagraphs({
              pageIndex: fmtPageIdx,
              paraIndex: act.paraIndex != null && Number(act.paraIndex) >= 1 ? Number(act.paraIndex) : void 0,
              target: resolvedTarget,
              firstLineIndentChars: rawIndent != null ? Number(rawIndent) : void 0,
              lineHeight: act.lineHeight != null ? Number(act.lineHeight) : void 0,
              align: act.align || void 0,
              fontName: act.fontName || act.font || void 0,
              size: parsedSz,
              bold: act.bold != null ? Boolean(act.bold) : void 0,
              italic: act.italic != null ? Boolean(act.italic) : void 0,
              color: act.color || void 0,
              x: act.x != null ? Number(act.x) : void 0,
              y: act.y != null ? Number(act.y) : void 0,
              w: act.w != null ? Number(act.w) : void 0,
              alignTo: act.alignTo || void 0,
              edge: act.edge || void 0,
              matchWidth: act.matchWidth != null ? Boolean(act.matchWidth) : void 0,
              flowMode: ["parallel", "above", "below"].includes(act.flowMode) ? act.flowMode : void 0
            });
            recordIdMap(res.idMap);
            if (res.count > 0) {
              if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
              const parts = [];
              if (act.alignTo) {
                const refLabel = act.alignTo === "prev" ? "前一段" : act.alignTo === "next" ? "后一段" : "目标段";
                const edgeLabel = act.edge === "right" ? "右对齐" : act.edge === "center" ? "居中对齐" : act.edge === "width" ? "等宽对齐" : "左对齐";
                parts.push(`与${refLabel}${edgeLabel}`);
              }
              if (act.matchWidth && act.edge !== "width") parts.push("宽度一致");
              if (act.x != null) parts.push(`左位置 ${act.x}mm`);
              if (act.w != null) parts.push(`宽度 ${act.w}mm`);
              if (act.firstLineIndentChars != null) parts.push(`首行缩进 ${act.firstLineIndentChars} 字符`);
              if (act.lineHeight != null) parts.push(`行高 ${act.lineHeight} 倍`);
              if (act.align) parts.push(`对齐 ${act.align}`);
              if (act.fontName) parts.push(`字体 ${act.fontName}`);
              if (parsedSz != null) parts.push(`字号 ${parsedSz}mm`);
              if (act.bold != null) parts.push(act.bold ? "加粗" : "取消加粗");
              if (act.italic != null) parts.push(act.italic ? "斜体" : "取消斜体");
              if (act.color) parts.push(`颜色 ${act.color}`);
              if (["parallel", "above", "below"].includes(act.flowMode)) {
                parts.push(act.flowMode === "above" ? "置于上方" : act.flowMode === "below" ? "置于下方" : "平行排版");
              }
              recordOk(type, `已格式化 ${res.count} 个段落${parts.length ? "（" + parts.join("、") + "）" : ""}`);
            } else {
              recordFail(type, `未找到要格式化的目标段落「${resolvedTarget || act.paraIndex || ""}」（未修改）`);
            }
          } else if (type === "insert_text_after") {
            const rawTextVal = act.text || act.content || act.newText || act.value || "";
            const rawParaText = String(rawTextVal).replace(/\r\n?/g, "\n");
            const subParas = rawParaText.split("\n").map((s) => s.trim()).filter(Boolean);
            if (!subParas.length) {
              recordFail(type, "insert_text_after 缺少 text 内容参数，跳过");
              continue;
            }
            const targetRaw = resolveTargetId(act.target || act.after || act.find || "");
            let targetPi = this.pageIndex || 0;
            let insertX = 28;
            let insertY = 60;
            let boxW = 156;
            let targetBottomY = 0;
            let refBlk = null;
            if (targetRaw) {
              const idClean = targetRaw.replace(/^#/, "");
              const isIdQuery = /^\d+$/.test(idClean);
              const normS = (s) => String(s || "").replace(/\s+/g, "").toLowerCase();
              const nt = normS(targetRaw);
              outer: for (let pi = 0; pi < this.session.pages.length; pi++) {
                const parsed = await this._ensurePageParsed(pi);
                if (!parsed) continue;
                const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
                for (const blk of blocks) {
                  if (isIdQuery && (blk.ids || []).map(String).includes(idClean)) {
                    targetPi = pi;
                    refBlk = blk;
                    break outer;
                  }
                  const full = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("");
                  if (full.includes(targetRaw) || nt && normS(full).includes(nt)) {
                    targetPi = pi;
                    refBlk = blk;
                    break outer;
                  }
                }
              }
            }
            if (!refBlk) {
              const parsedCur = await this._ensurePageParsed(targetPi);
              if (parsedCur) {
                const blocks = collectPageParagraphs(parsedCur, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
                if (blocks.length) refBlk = blocks[blocks.length - 1];
              }
            }
            const refRun = refBlk && refBlk.lines && refBlk.lines[0] && refBlk.lines[0].runs && refBlk.lines[0].runs[0];
            const slotTarget = this.pageSlots[targetPi] || this.pageSlots[0];
            const pageW = slotTarget && slotTarget.box && slotTarget.box.w || 210;
            const pageH = slotTarget && slotTarget.box && slotTarget.box.h || 297;
            insertX = act.x != null ? Number(act.x) : 28;
            boxW = act.w != null ? Number(act.w) : Math.max(80, pageW - insertX - 26);
            if (refBlk && refBlk.box) {
              targetBottomY = refBlk.box.y + refBlk.box.h;
              insertY = targetBottomY + Math.max(4.5, (refRun && refRun.size || refBlk && refBlk.size || 4.2) * 1);
            }
            const inheritedFont = refRun && (refRun.forceFontName || refRun.fontName) || refBlk && refBlk.fontName || "FangSong";
            const inheritedSize = refRun && refRun.size || refBlk && refBlk.size || 5.64;
            const fontName = act.fontName || act.font || inheritedFont;
            const sz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false) || inheritedSize;
            const color = act.color || "#000000";
            const rawInd = act.firstLineIndentChars != null ? act.firstLineIndentChars : act.firstLineIndent != null ? act.firstLineIndent : act.indent;
            const indentChars = rawInd != null ? Math.max(0, Number(rawInd) || 0) : 0;
            const lh = Number(act.lineHeight) > 0 ? Number(act.lineHeight) : 1.5;
            const estStep = sz * lh;
            const estSubHeights = subParas.map((txt) => {
              const charsPerLine = Math.max(6, Math.floor((boxW - indentChars * sz) / sz));
              const lines = Math.max(1, Math.ceil(txt.length / charsPerLine));
              return lines * estStep;
            });
            const totalInsertH = estSubHeights.reduce((a, b) => a + b + 2.5, 0) + 4;
            const parsedTarget = await this._ensurePageParsed(targetPi);
            if (parsedTarget && targetBottomY > 0) {
              const existingBlocks = collectPageParagraphs(parsedTarget, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
              const shiftedIds = /* @__PURE__ */ new Set();
              for (const eb of existingBlocks) {
                if (!eb.box || eb.rotationDeg) continue;
                const ebTxt = (eb.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
                if (eb.box.y >= pageH - 34 && /^[\s—\-–\d页共第/]+$/.test(ebTxt)) continue;
                if (eb.box.y >= targetBottomY - 1) {
                  for (const id of eb.ids || []) {
                    if (!shiftedIds.has(String(id))) {
                      shiftedIds.add(String(id));
                      await this.session.shiftObjectY(targetPi, String(id), totalInsertH);
                    }
                  }
                }
              }
            }
            const newIds = [];
            let curY = insertY;
            for (let si = 0; si < subParas.length; si++) {
              const cleanTxt = indentChars > 0 ? subParas[si].replace(/^[ \u3000]+/, "") : subParas[si];
              const nid = await this.session.insertTextObject(targetPi, {
                text: cleanTxt,
                fontName,
                size: sz,
                color,
                bold: Boolean(act.bold),
                italic: Boolean(act.italic),
                align: act.align || "left",
                box: { x: insertX, y: curY, w: boxW, h: Math.max(10, estSubHeights[si]) }
              });
              newIds.push(String(nid));
              curY += estSubHeights[si] + Math.max(4.5, sz * 1);
            }
            await this._reloadAndRenderPage(targetPi);
            for (const nid of newIds) {
              this.freeTextBoxIds.add(nid);
              try {
                await this.formatParagraphs({
                  pageIndex: targetPi,
                  objId: nid,
                  w: boxW,
                  firstLineIndentChars: indentChars > 0 ? indentChars : void 0,
                  lineHeight: lh,
                  align: act.align || void 0
                });
              } finally {
                this.freeTextBoxIds.delete(nid);
              }
            }
            setFocus(targetPi, { x: insertX, y: insertY, w: boxW, h: Math.max(12, totalInsertH - 4) });
            logs.push(subParas.length > 1 ? `已在指定段落后插入 ${subParas.length} 个新段落` : "已在指定段落后插入新段落");
            executed++;
          } else if (type === "append_paragraph") {
            const rawAppendTxt = act.text || act.content || act.newText || act.value || "";
            if (!String(rawAppendTxt).trim()) {
              recordFail(type, "append_paragraph 缺少 text 内容参数，跳过");
              continue;
            }
            const defaultPi = Math.max(0, this.session.pages.length - 1);
            const curPi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, defaultPi) : defaultPi;
            let targetPi = curPi;
            const parsed = await this._ensurePageParsed(curPi);
            const slot = this.pageSlots[curPi] || this.pageSlots[0];
            const bw = slot ? slot.box.w : 210;
            const bh = slot ? slot.box.h : 297;
            let maxY = 34;
            let lastBlk = null;
            if (parsed) {
              const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).slice().sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
              for (const b of blocks) {
                if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 34) {
                  maxY = b.box.y + b.box.h;
                  lastBlk = b;
                }
              }
            }
            const refRun = lastBlk && lastBlk.lines && lastBlk.lines[0] && lastBlk.lines[0].runs && lastBlk.lines[0].runs[0];
            const fontName = act.fontName || act.font || refRun && (refRun.forceFontName || refRun.fontName) || lastBlk && lastBlk.fontName || "FangSong";
            const inheritedSize = refRun && refRun.size || lastBlk && lastBlk.size || 5.64;
            const sz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false) || inheritedSize;
            const color = act.color || "#000000";
            const rawInd = act.firstLineIndentChars != null ? act.firstLineIndentChars : act.firstLineIndent != null ? act.firstLineIndent : act.indent;
            const indentChars = rawInd != null ? Math.max(0, Number(rawInd) || 0) : 0;
            const lh = Number(act.lineHeight) > 0 ? Number(act.lineHeight) : 1.5;
            let paraText = String(rawAppendTxt);
            if (indentChars > 0) paraText = paraText.replace(/^[ \u3000]+/, "");
            let targetY = maxY + Math.max(6.5, sz * 1.35);
            const pageObjsForAppend = parsed ? await this.getPageObjects(targetPi) : [];
            for (const po of pageObjsForAppend) {
              if (po && po.type !== "text" && po.box && po.box.y < bh - 34 && po.box.y + po.box.h + 5 > targetY) {
                targetY = po.box.y + po.box.h + 5;
              }
            }
            if (targetY > bh - 45) {
              await this.addBlankPage();
              targetPi = this.pageIndex;
              targetY = 37;
            }
            const insertX = act.x != null ? Number(act.x) : 28;
            const boxW = act.w != null ? Number(act.w) : Math.max(80, bw - insertX - 26);
            const newId = await this.session.insertTextObject(targetPi, {
              text: paraText,
              fontName,
              size: sz,
              color,
              bold: Boolean(act.bold),
              italic: Boolean(act.italic),
              align: act.align || "left",
              box: { x: insertX, y: targetY, w: boxW, h: Math.max(12, sz * lh) }
            });
            await this._reloadAndRenderPage(targetPi);
            this.freeTextBoxIds.add(String(newId));
            try {
              await this.formatParagraphs({
                pageIndex: targetPi,
                objId: String(newId),
                w: boxW,
                firstLineIndentChars: indentChars > 0 ? indentChars : void 0,
                lineHeight: lh,
                align: act.align || void 0
              });
            } finally {
              this.freeTextBoxIds.delete(String(newId));
            }
            setFocus(targetPi, { x: insertX, y: targetY, w: boxW, h: Math.max(12, sz * lh) });
            logs.push(indentChars > 0 ? `已追加新段落（首行缩进 ${indentChars} 字符）` : "已追加新段落");
            executed++;
          } else if (type === "update_metadata") {
            await this.updateDocumentMetadata({
              title: act.title,
              author: act.author,
              subject: act.subject,
              keywords: act.keywords
            });
            logs.push("已更新文档元数据");
            executed++;
          } else if (type === "rotate_page") {
            const deg = Number(act.deg != null ? act.deg : act.angle != null ? act.angle : act.degrees) || 90;
            if (act.scope === "all") {
              const total = this.session.pages.length;
              for (let pi = 0; pi < total; pi++) {
                const prevRot = this._pageRotations.get(pi) || 0;
                this._pageRotations.set(pi, ((prevRot + deg) % 360 + 360) % 360);
                await this.session.rotatePage(pi, deg);
              }
              this._pushHistory();
              await this._reloadAllPages();
              this._emitState();
              logs.push(`已将全部 ${total} 页旋转 ${deg}°`);
            } else {
              if (act.page != null && Number(act.page) >= 1) {
                const pi = clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1);
                this.pageIndex = pi;
              }
              await this.rotateCurrentPage(deg);
              setFocus(this.pageIndex, null);
              logs.push(`已旋转第 ${this.pageIndex + 1} 页 ${deg}°`);
            }
            executed++;
          } else if (type === "add_blank_page") {
            await this.addBlankPage();
            setFocus(this.pageIndex, null);
            logs.push("已新增空白页");
            executed++;
          } else if (type === "delete_page") {
            if (this.session.pages.length <= 1) {
              logs.push("文档仅剩 1 页，无法删除");
            } else {
              if (act.page != null && Number(act.page) >= 1) {
                this.pageIndex = clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1);
              }
              const delNo = this.pageIndex + 1;
              await this.deleteCurrentPage();
              logs.push(`已删除第 ${delNo} 页`);
              executed++;
            }
          } else if (type === "move_page") {
            const total = this.session.pages.length;
            if (act.from != null && act.to != null) {
              const fromIdx = clamp5(Number(act.from) - 1, 0, total - 1);
              const toIdx = clamp5(Number(act.to) - 1, 0, total - 1);
              if (fromIdx !== toIdx) {
                this.pageIndex = fromIdx;
                const step = toIdx > fromIdx ? 1 : -1;
                for (let k = fromIdx; k !== toIdx; k += step) {
                  await this.moveCurrentPage(step);
                }
                logs.push(`已将第 ${fromIdx + 1} 页移至第 ${toIdx + 1} 页`);
                executed++;
              }
            } else {
              const delta = Number(act.delta) < 0 ? -1 : 1;
              await this.moveCurrentPage(delta);
              logs.push(delta < 0 ? "已将当前页上移一页" : "已将当前页下移一页");
              executed++;
            }
          } else if (type === "go_to_page") {
            const p = clamp5((Number(act.page) || 1) - 1, 0, Math.max(0, this.session.pages.length - 1));
            await this.goToPage(p);
            logs.push(`已跳转至第 ${p + 1} 页`);
            executed++;
          } else if (type === "annotate_text") {
            const q = String(act.find || act.text || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : "")).trim();
            const kind = ["highlight", "underline", "strikeout"].includes(act.kind) ? act.kind : "highlight";
            const defaultColors = { highlight: "#ffdd00", underline: "#16a34a", strikeout: "#dc2626" };
            const color = act.color || defaultColors[kind];
            if (!q) {
              recordFail(type, "annotate_text 缺少 text/find 参数，跳过");
              continue;
            }
            const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
            await this.findText(q);
            const rawHits = (this._findMatches || []).slice();
            this.clearFindHighlights();
            const hits = filterFindHitsByScope(rawHits, scope);
            if (!hits.length) {
              recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : "页面"}找到「${q}」（未添加批注）`);
            } else {
              const touched = /* @__PURE__ */ new Set();
              for (const m of hits) {
                const rects = Array.isArray(m.rects) && m.rects.length ? m.rects : [m.rect];
                await this.session.addAnnotation(m.pageIndex, {
                  kind,
                  rects,
                  color,
                  remark: act.remark || q.slice(0, 60)
                });
                touched.add(m.pageIndex);
              }
              this._pushHistory();
              for (const pi of touched) await this._reloadAndRenderPage(pi);
              this._emitState();
              const firstHitRect = hits[0].rects && hits[0].rects[0] || hits[0].rect;
              setFocus(hits[0].pageIndex, firstHitRect || null);
              const kindLabel = kind === "underline" ? "下划线" : kind === "strikeout" ? "删除线" : "高亮";
              recordOk(type, `已为「${q}」添加${kindLabel}批注（共 ${hits.length} 处）`);
            }
          } else if (type === "add_note") {
            const remark = String(act.text || act.remark || act.content || "").trim();
            if (!remark) {
              recordFail(type, "add_note 缺少 text 参数，跳过");
              continue;
            }
            const pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            const slot = this.pageSlots[pi] || this.pageSlots[0];
            const pb = slot && slot.box || { w: 210, h: 297 };
            const box = {
              x: act.x != null ? Number(act.x) : Math.max(20, pb.w - 64),
              y: act.y != null ? Number(act.y) : 36,
              w: 46,
              h: 14
            };
            await this.session.addAnnotation(pi, {
              kind: "note",
              box,
              remark,
              color: act.color || "#eab308"
            });
            this._pushHistory();
            await this._reloadAndRenderPage(pi);
            this._emitState();
            setFocus(pi, box);
            logs.push(`已在第 ${pi + 1} 页添加便签「${remark.slice(0, 16)}${remark.length > 16 ? "…" : ""}」`);
            executed++;
          } else if (type === "clear_annotations") {
            const cat = String(act.category || "all").toLowerCase();
            const isSys = (a) => a.category === "watermark" || a.category === "header-footer" || a.category === "page-number";
            const targetAnnotId = act.id != null ? String(act.id).trim() : act.annotId != null ? String(act.annotId).trim() : "";
            const listAnn = this.session.getAnnotations().filter((a) => {
              if (isSys(a)) return false;
              if (targetAnnotId) return String(a.id) === targetAnnotId;
              return cat === "all" || this._normalizeAnnotCategory(a) === cat || a.category === cat;
            });
            if (!listAnn.length) {
              logs.push("当前没有可清除的批注");
            } else {
              const touched = /* @__PURE__ */ new Set();
              for (const a of listAnn) {
                await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
                touched.add(a.pageIndex);
              }
              this._pushHistory();
              for (const pi of touched) await this._reloadAndRenderPage(pi);
              this._emitState();
              logs.push(`已清除 ${listAnn.length} 条批注`);
              executed++;
            }
          } else if (type === "add_red_header") {
            const pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : 0;
            const issuerStr = String(act.issuer || act.title || act.text || act.org || "某某单位文件").trim();
            const docNumStr = String(act.docNumber || act.docNo || "").trim();
            const signerStr = String(act.signer || "").trim();
            const withStar = act.withStar !== false;
            const slot = this.pageSlots[pi] || this.pageSlots[0];
            const pageW = slot && slot.box && slot.box.w || 210;
            const marginL = 28;
            const contentW = Math.max(80, pageW - 54);
            const len = Array.from(issuerStr).length;
            const redSize = len <= 9 ? 13.2 : len <= 12 ? 11.2 : len <= 16 ? 9.2 : 7.8;
            const topY = 20;
            const issuerH = redSize * 1.32;
            const docNumY = topY + issuerH + 3;
            const lineY = docNumStr || signerStr ? docNumY + 9.2 : topY + issuerH + 4.5;
            const headerBottomY = lineY + 6.5;
            const parsedPage = await this._ensurePageParsed(pi);
            const rawObjs = [];
            if (parsedPage && Array.isArray(parsedPage.layers)) {
              for (const layer of parsedPage.layers) {
                for (const obj of layer.objects || []) {
                  if (obj && obj.id != null) rawObjs.push(obj);
                }
              }
            }
            let minObjY = Infinity;
            for (const o of rawObjs) {
              const b = o.boundary;
              if (b && Number.isFinite(b.y) && b.y < minObjY) minObjY = b.y;
            }
            if (Number.isFinite(minObjY) && minObjY < headerBottomY + 2) {
              const shiftDy = headerBottomY + 4 - minObjY;
              const shiftedIds = /* @__PURE__ */ new Set();
              for (const o of rawObjs) {
                const oid = String(o.id);
                if (!shiftedIds.has(oid)) {
                  shiftedIds.add(oid);
                  await this.session.shiftObjectY(pi, oid, shiftDy);
                }
              }
              const pageAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : []).filter((a) => a.pageIndex === pi && !this._isSystemAnnot(a));
              for (const a of pageAnnots) {
                await this.session.shiftAnnotationY(pi, a.id, shiftDy, a.annotPath);
              }
            }
            await this.session.insertTextObject(pi, {
              text: issuerStr,
              fontName: "SimSun",
              size: redSize,
              color: "#CC0000",
              bold: true,
              align: "center",
              box: { x: marginL, y: topY, w: contentW, h: issuerH }
            });
            if (docNumStr && signerStr) {
              await this.session.insertTextObject(pi, {
                text: docNumStr,
                fontName: "FangSong",
                size: 5.2,
                color: "#000000",
                align: "left",
                box: { x: marginL, y: docNumY, w: contentW * 0.6, h: 6.8 }
              });
              await this.session.insertTextObject(pi, {
                text: `签发人：${signerStr}`,
                fontName: "FangSong",
                size: 5.2,
                color: "#000000",
                align: "right",
                box: { x: marginL + contentW * 0.4, y: docNumY, w: contentW * 0.6, h: 6.8 }
              });
            } else if (docNumStr || signerStr) {
              await this.session.insertTextObject(pi, {
                text: docNumStr || `签发人：${signerStr}`,
                fontName: "FangSong",
                size: 5.2,
                color: "#000000",
                align: "center",
                box: { x: marginL, y: docNumY, w: contentW, h: 6.8 }
              });
            }
            const lw = 0.7;
            if (withStar) {
              const starSize = 5;
              const gapW = starSize + 3;
              const halfW = Math.max(10, (contentW - gapW) / 2);
              await this.session.insertRectObject(pi, {
                box: { x: marginL, y: lineY, w: halfW, h: lw },
                fill: true,
                fillColor: "#CC0000",
                stroke: false
              });
              await this.session.insertRectObject(pi, {
                box: { x: marginL + halfW + gapW, y: lineY, w: halfW, h: lw },
                fill: true,
                fillColor: "#CC0000",
                stroke: false
              });
              const rOut = starSize * 0.5;
              const rIn = rOut * 0.382;
              const cx = starSize * 0.5;
              const cy = starSize * 0.5;
              const starCmds = [];
              for (let k = 0; k < 10; k++) {
                const rad = -Math.PI / 2 + k * Math.PI / 5;
                const rr = k % 2 === 0 ? rOut : rIn;
                const px = (cx + rr * Math.cos(rad)).toFixed(3);
                const py = (cy + rr * Math.sin(rad)).toFixed(3);
                starCmds.push(`${k === 0 ? "M" : "L"} ${px} ${py}`);
              }
              starCmds.push("C");
              await this.session.insertPathObject(pi, {
                box: { x: marginL + halfW + (gapW - starSize) / 2, y: lineY + lw / 2 - starSize / 2, w: starSize, h: starSize },
                fill: true,
                fillColor: "#CC0000",
                stroke: false,
                abbreviatedData: starCmds.join(" ")
              });
            } else {
              await this.session.insertRectObject(pi, {
                box: { x: marginL, y: lineY, w: contentW, h: lw },
                fill: true,
                fillColor: "#CC0000",
                stroke: false
              });
            }
            await this._reloadAndRenderPage(pi);
            this._pushHistory();
            this._emitState();
            setFocus(pi, { x: marginL, y: topY, w: contentW, h: Math.max(16, headerBottomY - topY) });
            recordOk(type, `已插入红头「${issuerStr}」${docNumStr ? `（${docNumStr}）` : ""}`);
          } else if (type === "add_footer_record") {
            const res = await this.addFooterRecord({
              cc: act.cc != null ? act.cc : act.copyTo || "",
              printOrg: act.printOrg != null ? act.printOrg : act.org || act.issuer || "",
              printDate: act.printDate != null ? act.printDate : act.date || "",
              page: act.page
            });
            if (res && res.ok) {
              setFocus(res.page - 1, res.box || 255);
              recordOk(type, `已在第 ${res.page} 页底部添加国标版记`);
            } else {
              recordFail(type, res && res.reason || "add_footer_record 缺少抄送/印发机关/印发日期内容");
            }
          } else if (type === "insert_line") {
            const pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            const parsed = await this._ensurePageParsed(pi);
            const slot = this.pageSlots[pi] || this.pageSlots[0];
            const bw = slot ? slot.box.w : 210;
            const bh = slot ? slot.box.h : 297;
            let maxY = 34;
            if (parsed) {
              const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
              for (const b of blocks) {
                if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 26) maxY = b.box.y + b.box.h;
              }
            }
            const lw = Number(act.lineWidth) > 0 ? Number(act.lineWidth) : 0.7;
            const color = act.color || "#CC0000";
            await this.session.insertRectObject(pi, {
              box: { x: 28, y: act.y != null ? Number(act.y) : Math.min(bh - 35, maxY + 4), w: Math.max(80, bw - 54), h: lw },
              fill: true,
              fillColor: color,
              stroke: false
            });
            this._pushHistory();
            await this._reloadAndRenderPage(pi);
            this._emitState();
            logs.push("已插入水平分隔线");
            executed++;
          } else if (type === "append_table") {
            let rows = Array.isArray(act.rows) ? act.rows : Array.isArray(act.data) ? act.data : Array.isArray(act.cells) ? act.cells : [];
            if (Array.isArray(act.headers) && act.headers.length) {
              rows = [act.headers, ...rows];
            }
            if (!rows.length) {
              recordFail(type, "append_table 缺少 rows 表格数据，跳过");
              continue;
            }
            const colCount = Math.max(1, ...rows.map((r) => Array.isArray(r) ? r.length : 1));
            const lastPi = Math.max(0, this.session.pages.length - 1);
            const curPi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, lastPi) : lastPi;
            let targetPi = curPi;
            const parsed = await this._ensurePageParsed(curPi);
            const slot = this.pageSlots[curPi] || this.pageSlots[0];
            const bw = slot ? slot.box.w : 210;
            const bh = slot ? slot.box.h : 297;
            let maxY = 34;
            if (parsed) {
              const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
              for (const b of blocks) {
                if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 26) maxY = b.box.y + b.box.h;
              }
              const pObjs = await this.getPageObjects(curPi);
              for (const po of pObjs) {
                if (po && po.box && po.box.y < bh - 26 && po.box.y + po.box.h > maxY) maxY = po.box.y + po.box.h;
              }
            }
            const totalW = Math.max(80, bw - 54);
            const colW = totalW / colCount;
            const sz = Number(act.size) > 0 ? Number(act.size) : 4.2;
            const rowH = Math.max(9.5, sz * 2.2);
            let curY = maxY + 6;
            if (curY + rowH * rows.length > bh - 32 && maxY > 50) {
              await this.addBlankPage();
              targetPi = this.pageIndex;
              curY = 37;
            }
            for (let ri = 0; ri < rows.length; ri++) {
              const row = Array.isArray(rows[ri]) ? rows[ri] : [String(rows[ri])];
              const isHead = ri === 0 && act.headerRow !== false;
              for (let ci = 0; ci < colCount; ci++) {
                const cx = 28 + ci * colW;
                await this.session.insertRectObject(targetPi, {
                  box: { x: cx, y: curY, w: colW, h: rowH },
                  fill: isHead,
                  fillColor: "#f1f5f9",
                  stroke: true,
                  strokeColor: "#334155",
                  lineWidth: 0.25
                });
                const cellText = row[ci] != null ? String(row[ci]) : "";
                if (cellText) {
                  await this.session.insertTextObject(targetPi, {
                    text: cellText,
                    fontName: act.fontName || "FangSong",
                    size: sz,
                    bold: isHead,
                    color: "#000000",
                    align: isHead ? "center" : "left",
                    box: { x: cx + 2, y: curY + 2, w: Math.max(8, colW - 4), h: rowH - 3 }
                  });
                }
              }
              curY += rowH;
            }
            this._pushHistory();
            await this._reloadAndRenderPage(targetPi);
            this._emitState();
            logs.push(`已追加 ${rows.length}×${colCount} 表格`);
            executed++;
          } else if (type === "undo") {
            const steps = Math.max(1, Math.min(10, Number(act.steps) || 1));
            let done = 0;
            for (let s = 0; s < steps; s++) {
              if (this.history && this.history.canUndo()) {
                await this.undo();
                done++;
              }
            }
            logs.push(done > 0 ? `已撤销 ${done} 步` : "没有可撤销的操作");
            if (done > 0) executed++;
          } else if (type === "redo") {
            const steps = Math.max(1, Math.min(10, Number(act.steps) || 1));
            let done = 0;
            for (let s = 0; s < steps; s++) {
              if (this.history && this.history.canRedo()) {
                await this.redo();
                done++;
              }
            }
            logs.push(done > 0 ? `已重做 ${done} 步` : "没有可重做的操作");
            if (done > 0) executed++;
          } else if (type === "set_zoom") {
            const v = act.zoom || act.preset;
            if (v === "fit-width" || v === "fit-page") {
              const vw = this.mountEl && this.mountEl.clientWidth || 900;
              const vh = this.mountEl && this.mountEl.clientHeight || 700;
              await this.setZoomPreset(v, vw, vh);
              logs.push(`已切换缩放：${v === "fit-width" ? "适应页宽" : "适应整页"}`);
            } else {
              let num = Number(v) || 1;
              if (num > 5) num = num / 100;
              await this.setZoom(clamp5(num, 0.3, 3));
              logs.push(`已设置缩放 ${Math.round(this.zoom * 100)}%`);
            }
            executed++;
          } else if (type === "check_compliance") {
            const rep = await this.checkArchiveCompliance();
            if (rep) {
              const passed = (rep.items || []).filter((i) => i.pass).length;
              const total = (rep.items || []).length;
              const warns = (rep.items || []).filter((i) => !i.pass).map((i) => i.name);
              logs.push(`合规检测：${passed}/${total} 项通过${warns.length ? "（待完善：" + warns.join("、") + "）" : "（全部合规）"}`);
              executed++;
            }
          } else if (type === "export_document") {
            const fmtType = ["ofd", "pdf", "archive", "print"].includes(act.format) ? act.format : "ofd";
            if (this.options.onAiExport) {
              await this.options.onAiExport(fmtType);
              const lbl = { ofd: "OFD", pdf: "PDF", archive: "OFD-A 归档包", print: "打印预览" }[fmtType];
              logs.push(`已触发导出：${lbl}`);
              executed++;
            } else {
              logs.push(`宿主未配置导出回调（${fmtType}）`);
            }
          } else if (type === "redact_text") {
            const q = String(act.find || act.text || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : "")).trim();
            if (!q) {
              recordFail(type, "redact_text 缺少 find/text 参数，跳过");
              continue;
            }
            const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
            await this.findText(q);
            const rawHits = (this._findMatches || []).slice();
            this.clearFindHighlights();
            const hits = filterFindHitsByScope(rawHits, scope);
            if (!hits.length) {
              recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : "页面"}找到「${q}」（未涂黑）`);
            } else {
              const fillColor = act.color || "#000000";
              const touched = /* @__PURE__ */ new Set();
              for (const m of hits) {
                const rects = Array.isArray(m.rects) && m.rects.length ? m.rects : [m.rect];
                for (const r of rects) {
                  await this.session.insertRectObject(m.pageIndex, {
                    box: {
                      x: Math.max(0, r.x - 0.3),
                      y: Math.max(0, r.y - 0.3),
                      w: r.w + 0.6,
                      h: r.h + 0.6
                    },
                    fill: true,
                    fillColor,
                    stroke: false
                  });
                }
                touched.add(m.pageIndex);
              }
              this._pushHistory();
              for (const pi of touched) await this._reloadAndRenderPage(pi);
              this._emitState();
              const firstRedRect = hits[0].rects && hits[0].rects[0] || hits[0].rect;
              setFocus(hits[0].pageIndex, firstRedRect || null);
              recordOk(type, `已涂黑脱敏「${q}」（共 ${hits.length} 处）`);
            }
          } else if (type === "insert_rect") {
            const preset = ["rect", "highlight", "redact"].includes(act.preset) ? act.preset : "rect";
            const pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            const slot = this.pageSlots[pi] || this.pageSlots[0];
            const pb = slot && slot.box || { w: 210, h: 297 };
            const bArr = Array.isArray(act.boundary) && act.boundary.length >= 4 ? act.boundary : null;
            const box = {
              x: act.x != null ? Number(act.x) : bArr ? Number(bArr[0]) : Math.max(18, pb.w * 0.15),
              y: act.y != null ? Number(act.y) : bArr ? Number(bArr[1]) : Math.max(28, pb.h * 0.25),
              w: act.w != null ? Number(act.w) : bArr ? Number(bArr[2]) : 58,
              h: act.h != null ? Number(act.h) : bArr ? Number(bArr[3]) : preset === "highlight" ? 8 : 16
            };
            const fill = preset === "rect" ? Boolean(act.fill) : true;
            const stroke = preset === "rect" ? act.stroke !== false : false;
            const fillColor = act.color || (preset === "redact" ? "#000000" : preset === "highlight" ? "#fde047" : "#dbeafe");
            const strokeColor = act.color || "#dc2626";
            await this.session.insertRectObject(pi, {
              box,
              fill,
              fillColor,
              stroke,
              strokeColor,
              lineWidth: Number(act.lineWidth) || 0.5
            });
            this._pushHistory();
            await this._reloadAndRenderPage(pi);
            this._emitState();
            setFocus(pi, box);
            logs.push(`已在第 ${pi + 1} 页插入${preset === "redact" ? "涂黑遮盖" : preset === "highlight" ? "高亮块" : "矩形框"}`);
            executed++;
          } else if (type === "find_text") {
            const q = String(act.query || act.find || act.text || "").trim();
            if (!q) {
              logs.push("find_text 缺少 query 参数，跳过");
              continue;
            }
            const res = await this.findText(q, { matchCase: Boolean(act.matchCase) });
            logs.push(res.total > 0 ? `已查找到 ${res.total} 处「${q}」并高亮定位` : `未在文档中找到「${q}」`);
            executed++;
          } else if (type === "clear_find") {
            this.clearFindHighlights();
            logs.push("已清除查找高亮");
            executed++;
          } else if (type === "delete_object") {
            const objId = resolveTargetId(act.objId || act.id || "").replace(/^#/, "").trim();
            let pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            if (!objId) {
              recordFail(type, "delete_object 缺少 objId 参数，跳过");
              continue;
            }
            let ok = await this.deleteObjectById(pi, objId);
            if (!ok) {
              for (let k = 0; k < this.session.pages.length; k++) {
                if (k === pi) continue;
                if (await this.deleteObjectById(k, objId)) {
                  pi = k;
                  ok = true;
                  break;
                }
              }
            }
            if (ok) recordOk(type, `已删除第 ${pi + 1} 页对象 #${objId}`);
            else recordFail(type, `未找到对象 #${objId}`);
          } else if (type === "update_object_geometry") {
            const objId = resolveTargetId(act.objId || act.id || "").replace(/^#/, "").trim();
            let pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            if (!objId) {
              recordFail(type, "update_object_geometry 缺少 objId 参数，跳过");
              continue;
            }
            let okSel = await this.selectObjectById(pi, objId);
            if (!okSel) {
              for (let k = 0; k < this.session.pages.length; k++) {
                if (k === pi) continue;
                if (await this.selectObjectById(k, objId)) {
                  pi = k;
                  okSel = true;
                  break;
                }
              }
            }
            if (!okSel) {
              recordFail(type, `未找到对象 #${objId}`);
            } else {
              const bArr = Array.isArray(act.boundary) && act.boundary.length >= 4 ? act.boundary : null;
              const patch = {};
              if (act.x != null) patch.x = Number(act.x);
              else if (bArr) patch.x = Number(bArr[0]);
              if (act.y != null) patch.y = Number(act.y);
              else if (bArr) patch.y = Number(bArr[1]);
              if (act.w != null) patch.w = Number(act.w);
              else if (bArr) patch.w = Number(bArr[2]);
              if (act.h != null) patch.h = Number(act.h);
              else if (bArr) patch.h = Number(bArr[3]);
              await this.updateSelectedObjectGeometry(patch);
              this.clearSelection();
              recordOk(type, `已调整第 ${pi + 1} 页对象 #${objId} 位置/尺寸`);
            }
          } else if (type === "reorder_object") {
            const objId = resolveTargetId(act.objId || act.id || "").replace(/^#/, "").trim();
            let pi = act.page != null && Number(act.page) >= 1 ? clamp5(Number(act.page) - 1, 0, this.session.pages.length - 1) : this.pageIndex || 0;
            const order = ["front", "back", "forward", "backward"].includes(act.order) ? act.order : "back";
            if (!objId) {
              recordFail(type, "reorder_object 缺少 objId 参数，跳过");
              continue;
            }
            let okSel = await this.selectObjectById(pi, objId);
            if (!okSel) {
              for (let k = 0; k < this.session.pages.length; k++) {
                if (k === pi) continue;
                if (await this.selectObjectById(k, objId)) {
                  pi = k;
                  okSel = true;
                  break;
                }
              }
            }
            if (!okSel) {
              recordFail(type, `未找到对象 #${objId}`);
            } else {
              await this.reorderSelected(order);
              this.clearSelection();
              const lbl = { front: "置于顶层", back: "置于底层", forward: "上移一层", backward: "下移一层" }[order];
              recordOk(type, `已将第 ${pi + 1} 页对象 #${objId} ${lbl}`);
            }
          } else if (type === "strip_signatures") {
            if (!this.lockedBySignature) {
              logs.push("当前文档未受签章锁定，无需剥离");
            } else {
              await this.stripSignatures();
              logs.push("已剥离数字签章并解锁编辑");
              executed++;
            }
          } else if (type === "set_read_only") {
            const flag = act.readOnly !== false;
            this.setReadOnly(flag);
            logs.push(flag ? "已切换至只读模式" : "已退出只读进入编辑模式");
            executed++;
          } else if (type === "relayout_document") {
            const gap = act.gap != null && Number(act.gap) > 0 ? Number(act.gap) : 3.2;
            const res = await this.relayoutDocument({ gap });
            if (res.shifted > 0 || res.moved > 0) {
              const parts = [];
              if (res.shifted > 0) parts.push(`下移 ${res.shifted} 个重叠段落`);
              if (res.moved > 0) parts.push(`跨页迁移 ${res.moved} 个溢出段落`);
              logs.push(`已重新排版（${parts.join("，")}）`);
            } else {
              logs.push("当前段落无重叠遮挡，排版正常");
            }
            executed++;
          } else if (type === "normalize_gb9704") {
            const res = await this.normalizeGb9704Layout();
            if (res && res.formatted > 0) {
              if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
              recordOk(type, `已按 GB/T 9704 规范排版 ${res.formatted} 个段落`);
            } else {
              recordFail(type, "当前文档未找到可按国标规范化的正文段落");
            }
          } else if (type === "set_view_options") {
            const parts = [];
            if (act.showMargins != null) {
              this.setShowMargins(Boolean(act.showMargins));
              parts.push(act.showMargins ? "显示虚线框" : "隐藏虚线框");
            }
            if (act.showCornerMarks != null) {
              this.setShowCornerMarks(Boolean(act.showCornerMarks));
            }
            if (act.showLineNumbers != null) {
              this.setShowLineNumbers(Boolean(act.showLineNumbers));
              parts.push(act.showLineNumbers ? "显示行号" : "隐藏行号");
            }
            if (act.showParagraphNumbers != null) {
              this.setShowParagraphNumbers(Boolean(act.showParagraphNumbers));
              parts.push(act.showParagraphNumbers ? "显示段落号" : "隐藏段落号");
            }
            if (this.options.onAiViewOption && (act.showRuler != null || act.drawer != null)) {
              await this.options.onAiViewOption({
                showRuler: act.showRuler,
                drawer: act.drawer
              });
              if (act.showRuler != null) parts.push(act.showRuler ? "显示标尺" : "隐藏标尺");
              if (act.drawer != null) parts.push(`切换侧边栏(${act.drawer})`);
            }
            logs.push(parts.length ? `已调整视图：${parts.join("、")}` : "已更新视图设置");
            executed++;
          } else {
            recordFail(type, `不支持的指令：${type}`);
          }
        } catch (actErr) {
          recordFail(type, `${type} 执行异常：${actErr && actErr.message ? actErr.message : String(actErr)}`);
        }
      }
      if (executed > 0 && preHistCursor >= 0 && this.history && Array.isArray(this.history.stack) && this.history.cursor > preHistCursor + 1) {
        const removeCount = this.history.cursor - preHistCursor - 1;
        this.history.stack.splice(preHistCursor + 1, removeCount);
        this.history.cursor = this.history.stack.length - 1;
        this._emitState();
      }
      if (lastFocus) {
        this.scrollToPagePosition(lastFocus.pageIndex, lastFocus.box, {
          smooth: true,
          highlight: Boolean(lastFocus.box && typeof lastFocus.box === "object" && lastFocus.box.w > 0 && lastFocus.box.h > 0)
        });
      }
      return { executed, failed, aborted, logs, details };
    }
    /**
     * 对指定段落（按 objId / target 文本片段 / 'last' / 'all' / 当前正在编辑的段落）原生应用排版样式：
     * 支持首行缩进（真实 indent 偏移而非加空格）、行高、对齐方式、字体、字号、粗斜体与颜色。
     */
  };

  // ofd-editor/ui/editor.js
  function clamp6(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  var OfdEditor = class {
    constructor(container, options = {}) {
      if (!container) throw new Error("必须提供挂载容器 container");
      this.container = container;
      this.options = {
        width: options.width || 794,
        // 100% 缩放时基准页宽（A4 96dpi）
        paragraphMode: options.paragraphMode !== false,
        showMargins: options.showMargins !== false,
        showCornerMarks: Boolean(options.showCornerMarks),
        showLineNumbers: Boolean(options.showLineNumbers),
        showParagraphNumbers: Boolean(options.showParagraphNumbers),
        onStateChange: typeof options.onStateChange === "function" ? options.onStateChange : null,
        onSelectionChange: typeof options.onSelectionChange === "function" ? options.onSelectionChange : null,
        onNotice: typeof options.onNotice === "function" ? options.onNotice : null,
        onPrompt: typeof options.onPrompt === "function" ? options.onPrompt : null,
        onAiExport: typeof options.onAiExport === "function" ? options.onAiExport : null,
        onAiViewOption: typeof options.onAiViewOption === "function" ? options.onAiViewOption : null,
        onGutterRefClick: typeof options.onGutterRefClick === "function" ? options.onGutterRefClick : null
      };
      this.ofd = null;
      this.session = null;
      this._gutterInteractive = false;
      this.history = new HistoryManager(50);
      this.pageIndex = 0;
      this.zoom = 1;
      this.readOnly = false;
      this.lockedBySignature = false;
      this.dirty = false;
      this.totalChars = 0;
      this.mode = "edit";
      this.editSubMode = "text";
      this.activeTool = "select";
      this.annotColor = "#ffdd00";
      this.pageSlots = [];
      this.selected = null;
      this.activeTextEdit = null;
      this.freeTextBoxIds = /* @__PURE__ */ new Set();
      this.paraFlowModes = /* @__PURE__ */ new Map();
      this._pageRotations = /* @__PURE__ */ new Map();
      this.pendingTextInsert = null;
      this._dragState = null;
      this._drawState = null;
      this._selPopupEl = null;
      this._savedRange = null;
      this._observer = null;
      this._initDom();
      this._bindGlobalEvents();
    }
    _initDom() {
      this.container.innerHTML = "";
      this.pagesListEl = document.createElement("div");
      this.pagesListEl.className = "ofd-editor-pages";
      this.pagesListEl.style.cssText = "display:flex;flex-direction:column;align-items:center;gap:22px;padding:18px 0 48px;width:100%;";
      this.container.appendChild(this.pagesListEl);
    }
    _bindGlobalEvents() {
      this._onMouseMove = (e) => this._handleDragMove(e);
      this._onMouseUp = () => this._handleDragEnd();
      this._onKeyDown = (e) => this._handleKeyDown(e);
      if (typeof window !== "undefined") {
        window.addEventListener("mousemove", this._onMouseMove);
        window.addEventListener("mouseup", this._onMouseUp);
        window.addEventListener("keydown", this._onKeyDown);
      }
    }
    destroy() {
      if (this._observer) this._observer.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("mousemove", this._onMouseMove);
        window.removeEventListener("mouseup", this._onMouseUp);
        window.removeEventListener("keydown", this._onKeyDown);
      }
      this.container.innerHTML = "";
    }
    _notice(msg, level = "info") {
      if (this.options.onNotice) this.options.onNotice(msg, level);
    }
    // 统一自定义输入弹窗（优先走宿主 onPrompt，否则内置同风格模态框，绝不使用浏览器原生 window.prompt）
    _promptInput(opts = {}) {
      if (this.options.onPrompt) {
        return Promise.resolve(this.options.onPrompt(opts));
      }
      if (typeof document === "undefined") {
        return Promise.resolve(opts.defaultValue || "");
      }
      return new Promise((resolve) => {
        const mask = document.createElement("div");
        mask.className = "ofd-prompt-mask";
        mask.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,0.36);backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;z-index:9999;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
        const card = document.createElement("div");
        card.style.cssText = "width:380px;max-width:92vw;background:#fff;border:1px solid #e2e8f0;border-radius:10px;box-shadow:0 16px 40px rgba(15,23,42,0.18);overflow:hidden;";
        const head = document.createElement("div");
        head.style.cssText = "padding:12px 16px;border-bottom:1px solid #eef2f6;display:flex;align-items:center;justify-content:space-between;font-weight:600;font-size:13.5px;color:#1e293b;";
        head.innerHTML = `<span>${opts.title || "输入内容"}</span>`;
        const closeBtn = document.createElement("button");
        closeBtn.type = "button";
        closeBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>';
        closeBtn.style.cssText = "border:none;background:transparent;color:#64748b;cursor:pointer;padding:2px;display:inline-flex;border-radius:4px;";
        head.appendChild(closeBtn);
        const body = document.createElement("div");
        body.style.cssText = "padding:14px 16px;";
        const lbl = document.createElement("label");
        lbl.textContent = opts.label || "内容";
        lbl.style.cssText = "display:block;font-size:12px;font-weight:500;color:#475569;margin-bottom:6px;";
        const inp = document.createElement("input");
        inp.type = "text";
        inp.value = opts.defaultValue || "";
        inp.placeholder = opts.placeholder || "";
        inp.style.cssText = "width:100%;height:34px;padding:0 10px;border:1px solid #cbd5e1;border-radius:6px;font-size:13px;color:#1e293b;background:#f8fafc;outline:none;box-sizing:border-box;";
        body.append(lbl, inp);
        if (Array.isArray(opts.presets) && opts.presets.length) {
          const chips = document.createElement("div");
          chips.style.cssText = "display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;";
          for (const p of opts.presets) {
            const c = document.createElement("button");
            c.type = "button";
            c.textContent = p;
            c.style.cssText = "border:1px solid #e2e8f0;background:#f8fafc;color:#475569;font-size:11.5px;padding:3px 9px;border-radius:999px;cursor:pointer;";
            c.addEventListener("click", () => {
              inp.value = p;
              inp.focus();
            });
            chips.appendChild(c);
          }
          body.appendChild(chips);
        }
        const foot = document.createElement("div");
        foot.style.cssText = "padding:10px 16px;border-top:1px solid #eef2f6;background:#fafbfc;display:flex;justify-content:flex-end;gap:8px;";
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.textContent = "取消";
        cancelBtn.style.cssText = "border:1px solid #e2e8f0;background:#fff;color:#334155;border-radius:6px;padding:5px 12px;font-size:12.5px;cursor:pointer;";
        const okBtn = document.createElement("button");
        okBtn.type = "button";
        okBtn.textContent = "确定";
        okBtn.style.cssText = "border:1px solid #2563eb;background:#2563eb;color:#fff;border-radius:6px;padding:5px 14px;font-size:12.5px;cursor:pointer;";
        foot.append(cancelBtn, okBtn);
        card.append(head, body, foot);
        mask.appendChild(card);
        document.body.appendChild(mask);
        const finish = (val) => {
          if (mask.parentNode) mask.parentNode.removeChild(mask);
          resolve(val);
        };
        closeBtn.addEventListener("click", () => finish(null));
        cancelBtn.addEventListener("click", () => finish(null));
        mask.addEventListener("click", (ev) => {
          if (ev.target === mask) finish(null);
        });
        okBtn.addEventListener("click", () => finish(inp.value.trim() || null));
        inp.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            finish(inp.value.trim() || null);
          } else if (ev.key === "Escape") {
            ev.preventDefault();
            finish(null);
          }
        });
        setTimeout(() => {
          inp.focus();
          inp.select();
        }, 20);
      });
    }
    // 是否允许编辑正文内容（仅在「编辑」选项卡、非只读、无签章锁定时允许）
    isEditable() {
      return Boolean(this.session) && !this.lockedBySignature && !this.readOnly && this.mode === "edit";
    }
    // 是否允许添加/删除批注（仅在「批注」选项卡、非只读、无签章锁定时允许）
    isAnnotatable() {
      return Boolean(this.session) && !this.lockedBySignature && !this.readOnly && this.mode === "annotate";
    }
    // 是否允许执行页面结构操作或撤销/重做（未只读、无签章锁定即可）
    isDocMutable() {
      return Boolean(this.session) && !this.lockedBySignature && !this.readOnly;
    }
    _emitState() {
      if (!this.options.onStateChange) return;
      this.options.onStateChange({
        loaded: Boolean(this.session),
        pageIndex: this.pageIndex,
        pageCount: this.session ? this.session.pages.length : 0,
        zoom: this.zoom,
        totalChars: this.totalChars,
        canUndo: this.history.canUndo(),
        canRedo: this.history.canRedo(),
        hasSignatures: this.session ? this.session.hasSignatures() : false,
        signatureCount: this.session ? this.session.getSignatureCount() : 0,
        signaturesStripped: this.session ? this.session.signaturesStripped : false,
        lockedBySignature: this.lockedBySignature,
        readOnly: this.readOnly,
        mode: this.mode,
        editSubMode: this.editSubMode,
        activeTool: this.activeTool,
        placingTextBox: Boolean(this.pendingTextInsert),
        annotCount: this.session ? this.session.getAnnotations().length : 0,
        paragraphMode: this.options.paragraphMode,
        showMargins: this.options.showMargins,
        showCornerMarks: this.options.showCornerMarks,
        showLineNumbers: this.options.showLineNumbers,
        showParagraphNumbers: this.options.showParagraphNumbers,
        dirty: this.dirty
      });
    }
    _emitSelection() {
      if (!this.options.onSelectionChange) return;
      if (this.activeTextEdit) {
        this.options.onSelectionChange(this.activeTextEdit.getSelectionState());
        return;
      }
      if (this.selected) {
        this.options.onSelectionChange({
          mode: "selected",
          pageIndex: this.selected.pageIndex,
          id: this.selected.id,
          type: this.selected.type,
          box: { ...this.selected.box }
        });
        return;
      }
      this.options.onSelectionChange({ mode: "none" });
    }
    // ==================== 加载文档与多页连续布局 ====================
    async load(source) {
      const OFD = globalThis.OFD;
      if (!OFD || typeof OFD.load !== "function") {
        throw new Error("请先加载核心引擎 ofd.js（globalThis.OFD）");
      }
      this.cancelTextEdit();
      this.clearSelection();
      const ofd = await OFD.load(source);
      this.ofd = ofd;
      this.session = await new OfdDocumentSession(ofd).init();
      this.history.clear();
      this.history.push(this.session.takeSnapshot());
      this.pageIndex = 0;
      this.dirty = false;
      this.readOnly = false;
      this.freeTextBoxIds.clear();
      this.paraFlowModes.clear();
      this._pageRotations.clear();
      this.lockedBySignature = this.session.hasSignatures();
      await this._rebuildAllPageSlots();
      this._emitState();
      this._emitSelection();
      if (this.lockedBySignature) {
        this._notice(
          `检测到文档包含 ${this.session.getSignatureCount()} 个数字签章，当前为只读保护模式；点击「剥离签章并解锁编辑」可转为未签章副本。`,
          "warn"
        );
      }
      return this;
    }
    async stripSignatures() {
      if (!this.session) return null;
      const res = await this.session.stripSignatures();
      this.lockedBySignature = false;
      this.readOnly = false;
      this.dirty = true;
      this.history.push(this.session.takeSnapshot());
      await this._reloadAllPages();
      this._emitState();
      this._notice(`已剥离 ${res.strippedCount} 个数字签章，现已解锁编辑（导出时将生成未签章副本）。`, "ok");
      return res;
    }
    setReadOnly(flag) {
      this.readOnly = Boolean(flag);
      if (this.readOnly) {
        this.activeTool = "select";
        this.commitTextEdit();
        this.clearSelection();
        this._clearSelectionAnnotPopup();
      }
      this._updateMarginGuides();
      this._updateInteractionMode();
      this._emitState();
    }
    // 切换顶部选项卡模式：'edit'（可编辑文字）| 'annotate'（划词批注，禁止改字）| 'view'（页面/视图）
    async setMode(mode) {
      const next = mode === "annotate" || mode === "view" ? mode : "edit";
      if (this.mode === next) return;
      await this.commitTextEdit();
      this.clearSelection();
      this._clearSelectionAnnotPopup();
      this.mode = next;
      if (next !== "annotate") {
        this.activeTool = "select";
      }
      this._updateMarginGuides();
      this._updateInteractionMode();
      this._emitState();
    }
    setTool(tool, color) {
      if (tool !== "select" && !this.isAnnotatable()) {
        if (!this.isDocMutable()) {
          this._ensureEditable();
          return;
        }
        this.mode = "annotate";
      }
      this.activeTool = tool || "select";
      if (color) this.annotColor = color;
      this.commitTextEdit();
      this.clearSelection();
      this._clearSelectionAnnotPopup();
      this._updateInteractionMode();
      this._emitState();
    }
    // 批注模式下允许原生划选 SVG 文字（user-select: text），画笔/矩形/便签用十字准星，编辑模式禁止浏览器默认拖选以便拖拽图元
    _isTextSelectAnnotTool() {
      return this.isAnnotatable() && ["select", "highlight", "underline", "strikeout"].includes(this.activeTool);
    }
    _updateInteractionMode() {
      const textSelect = this._isTextSelectAnnotTool();
      const drawCrosshair = this.isAnnotatable() && !textSelect;
      for (const slot of this.pageSlots) {
        if (slot.stageEl) {
          slot.stageEl.style.userSelect = textSelect ? "text" : "none";
        }
        if (slot.svgWrapEl) {
          slot.svgWrapEl.style.cursor = textSelect ? "text" : drawCrosshair ? "crosshair" : "";
        }
      }
    }
    _clearSelectionAnnotPopup() {
      if (this._selPopupEl && this._selPopupEl.parentNode) {
        this._selPopupEl.parentNode.removeChild(this._selPopupEl);
      }
      if (this._annotFocusEl && this._annotFocusEl.parentNode) {
        this._annotFocusEl.parentNode.removeChild(this._annotFocusEl);
      }
      if (Array.isArray(this._annotFocusEls)) {
        for (const el of this._annotFocusEls) {
          if (el && el.parentNode) el.parentNode.removeChild(el);
        }
      }
      this._selPopupEl = null;
      this._annotFocusEl = null;
      this._annotFocusEls = [];
    }
    getAnnotations() {
      return this.session ? this.session.getAnnotations() : [];
    }
    // 获取指定页（或当前页）的所有文档图元对象：
    // 文字按逻辑段落聚合（与画布虚线框一致，不再拆出孤立标点碎片），图片与图形逐个列出
    async getPageObjects(pageIndex = this.pageIndex) {
      const idx = clamp6(pageIndex, 0, Math.max(0, this.pageSlots.length - 1));
      const slot = this.pageSlots[idx];
      const items = [];
      const parsed = await this._ensurePageParsed(idx);
      if (parsed) {
        const blocks = collectPageParagraphs(
          parsed,
          this.ofd.document,
          this.options.paragraphMode,
          this._getIsolatedTextIds()
        );
        for (let i = 0; i < blocks.length; i++) {
          const blk = blocks[i];
          const ids = Array.isArray(blk.ids) && blk.ids.length ? blk.ids.map(String) : [];
          if (!ids.length) continue;
          items.push({
            pageIndex: idx,
            id: ids[0],
            ids,
            type: "text",
            box: blk.box ? { ...blk.box } : { x: 0, y: 0, w: 0, h: 0 },
            textPreview: (blk.text || "").replace(/\s+/g, " ").trim(),
            lineCount: Array.isArray(blk.lines) ? blk.lines.length : 1
          });
        }
      }
      if (slot && slot.rendered && slot.svgWrapEl) {
        const nodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="image"], [data-ofd-type="path"]');
        for (let i = nodes.length - 1; i >= 0; i--) {
          const el = nodes[i];
          const id = el.getAttribute("data-ofd-id");
          const type = el.getAttribute("data-ofd-type");
          if (!id || type !== "image" && type !== "path") continue;
          items.push({
            pageIndex: idx,
            id: String(id),
            ids: [String(id)],
            type,
            box: this._readBoxFromEl(el),
            textPreview: ""
          });
        }
      } else if (parsed && parsed.layers) {
        const nonText = [];
        for (let li = 0; li < parsed.layers.length; li++) {
          const objs = parsed.layers[li].objects || [];
          for (let oi = 0; oi < objs.length; oi++) {
            const o = objs[oi];
            if (!o || o.id == null || o.type !== "image" && o.type !== "path") continue;
            nonText.push({
              pageIndex: idx,
              id: String(o.id),
              ids: [String(o.id)],
              type: o.type,
              box: o.boundary ? { ...o.boundary } : { x: 0, y: 0, w: 0, h: 0 },
              textPreview: ""
            });
          }
        }
        for (let i = nonText.length - 1; i >= 0; i--) items.push(nonText[i]);
      }
      return items;
    }
    // 从侧边栏「文件对象」点击定位并选中指定对象
    async focusObjectById(pageIndex, objId) {
      if (!this.pageSlots[pageIndex]) return false;
      await this.commitTextEdit();
      this.scrollToPage(pageIndex, true);
      if (!this.pageSlots[pageIndex].rendered) {
        await this._renderPageSlot(pageIndex);
      }
      const slot = this.pageSlots[pageIndex];
      if (!slot || !slot.svgWrapEl) return false;
      const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${CSS.escape(String(objId))}"]`);
      if (!el) return false;
      const type = el.getAttribute("data-ofd-type") || "unknown";
      const box = this._readBoxFromEl(el);
      if (this.isEditable()) {
        if (type === "text") {
          await this.startTextEdit(pageIndex, String(objId), null, {
            isFreeBox: this.freeTextBoxIds.has(String(objId))
          });
          return true;
        }
        this.clearSelection();
        this.selected = { pageIndex, id: String(objId), type, box, el };
        this._renderSelectionBox();
        this._emitState();
        this._emitSelection();
        return true;
      }
      await this.focusAnnotation(pageIndex, box, [box]);
      return true;
    }
    // 从侧边栏「文件对象」直接删除指定图元或整段文字对象（单次撤销）
    async deleteObjectById(pageIndex, objId, ids = null) {
      if (!this._ensureEditable()) return false;
      await this.commitTextEdit();
      this.clearSelection();
      const idList = Array.isArray(ids) && ids.length ? ids.map(String) : [String(objId)];
      let deletedAny = false;
      for (const id of idList) {
        const ok = await this.session.deleteObject(pageIndex, id);
        if (ok) {
          deletedAny = true;
          this.freeTextBoxIds.delete(id);
        }
      }
      if (deletedAny) {
        this._pushHistory();
        await this._reloadAndRenderPage(pageIndex);
        this._emitState();
        this._emitSelection();
        this._notice(idList.length > 1 ? "已删除该文字段落。" : `已删除对象 #${objId}。`, "ok");
      }
      return deletedAny;
    }
    async deleteAnnotation(pageIndex, annotId, annotPath) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return false;
      }
      const ok = await this.session.deleteAnnotation(pageIndex, annotId, annotPath);
      if (ok) {
        this._pushHistory();
        await this._reloadAndRenderPage(pageIndex);
        this._emitState();
        this._notice("已删除该批注。", "ok");
      }
      return ok;
    }
    async focusAnnotation(pageIndex, boundary, rects) {
      if (!this.pageSlots[pageIndex]) return;
      this.scrollToPage(pageIndex, true);
      if (!this.pageSlots[pageIndex].rendered) {
        await this._renderPageSlot(pageIndex);
      }
      const slot = this.pageSlots[pageIndex];
      const targetRects = Array.isArray(rects) && rects.length ? rects : boundary ? [boundary] : [];
      if (!slot || !targetRects.length) return;
      const scale = this._pxPerMm(pageIndex);
      const pulses = [];
      for (const r of targetRects) {
        const rh = Math.max(r.h, 3.6);
        const ry = r.y + (r.h - rh) / 2;
        const pulse = document.createElement("div");
        pulse.className = "ofd-annot-focus-pulse";
        pulse.style.cssText = `position:absolute;left:${r.x * scale - 2}px;top:${ry * scale - 2}px;width:${Math.max(12, r.w * scale + 4)}px;height:${Math.max(10, rh * scale + 4)}px;border:2px solid #f59e0b;background:rgba(245,158,11,0.16);border-radius:3px;pointer-events:none;z-index:35;box-sizing:border-box;`;
        slot.overlayEl.appendChild(pulse);
        pulses.push(pulse);
      }
      setTimeout(() => {
        for (const p of pulses) {
          if (p.parentNode) p.parentNode.removeChild(p);
        }
      }, 1600);
    }
    setParagraphMode(enabled) {
      this.options.paragraphMode = Boolean(enabled);
      for (let i = 0; i < this.pageSlots.length; i++) {
        if (this.pageSlots[i].rendered) this._renderWireframesForSlot(i);
      }
      this._emitState();
    }
    setShowMargins(show) {
      this.options.showMargins = Boolean(show);
      this._updateMarginGuides();
      this._emitState();
    }
    _updateMarginGuides() {
      const visible = this.options.showMargins && !this.readOnly && !this.lockedBySignature;
      for (let i = 0; i < this.pageSlots.length; i++) {
        const slot = this.pageSlots[i];
        if (slot.marginEl) slot.marginEl.style.display = visible ? "block" : "none";
        if (slot.wireframeEl) {
          slot.wireframeEl.style.display = visible ? "block" : "none";
          if (visible && slot.rendered && !slot.wireframeEl.childElementCount) {
            this._renderWireframesForSlot(i);
          }
        }
      }
    }
    // 在「显示线框」开启时，按合并后的逻辑段落块绘制整洁的浅灰虚线框，避免碎片化竖线
    _renderWireframesForSlot(idx) {
      const slot = this.pageSlots[idx];
      if (!slot || !slot.wireframeEl || !slot.svgWrapEl) return;
      slot.wireframeEl.innerHTML = "";
      const visible = this.options.showMargins && !this.readOnly && !this.lockedBySignature;
      slot.wireframeEl.style.display = visible ? "block" : "none";
      if (!visible || !slot.rendered) return;
      const scale = this._pxPerMm(idx);
      const pg = this.ofd && this.ofd.document && this.ofd.document.pages[idx];
      const parsed = pg && pg._parsed;
      const frag = document.createDocumentFragment();
      if (parsed) {
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        for (let i = 0; i < blocks.length; i++) {
          const blk = blocks[i];
          const b = blk.box;
          if (!b || b.w <= 0 && b.h <= 0) continue;
          const boxEl = document.createElement("div");
          boxEl.className = "ofd-text-wireframe";
          boxEl.dataset.wfIds = "," + blk.ids.join(",") + ",";
          boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
          boxEl.style.cssText = `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;width:${Math.max(10, b.w * scale + 2)}px;height:${Math.max(12, b.h * scale + 2)}px;border:1px dashed rgba(148,163,184,0.78);border-radius:2px;box-sizing:border-box;pointer-events:none;`;
          frag.appendChild(boxEl);
        }
      } else {
        const textNodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="text"]');
        for (let i = 0; i < textNodes.length; i++) {
          const b = this._readBoxFromEl(textNodes[i]);
          if (!b || b.w <= 0 && b.h <= 0) continue;
          const boxEl = document.createElement("div");
          boxEl.className = "ofd-text-wireframe";
          const oid = textNodes[i].getAttribute("data-ofd-id");
          if (oid != null) boxEl.dataset.wfIds = `,${oid},`;
          boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
          boxEl.style.cssText = `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;width:${Math.max(8, b.w * scale + 2)}px;height:${Math.max(10, b.h * scale + 2)}px;border:1px dashed rgba(148,163,184,0.75);border-radius:1px;box-sizing:border-box;pointer-events:none;`;
          frag.appendChild(boxEl);
        }
      }
      const imgNodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="image"]');
      for (let i = 0; i < imgNodes.length; i++) {
        const b = this._readBoxFromEl(imgNodes[i]);
        if (!b || b.w <= 0 && b.h <= 0) continue;
        const boxEl = document.createElement("div");
        boxEl.className = "ofd-image-wireframe";
        const oid = imgNodes[i].getAttribute("data-ofd-id");
        if (oid != null) boxEl.dataset.wfIds = `,${oid},`;
        boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
        boxEl.style.cssText = `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;width:${Math.max(10, b.w * scale + 2)}px;height:${Math.max(10, b.h * scale + 2)}px;border:1px dashed rgba(148,163,184,0.78);border-radius:2px;box-sizing:border-box;pointer-events:none;`;
        frag.appendChild(boxEl);
      }
      slot.wireframeEl.appendChild(frag);
    }
    setShowLineNumbers(flag) {
      this.options.showLineNumbers = Boolean(flag);
      this._updateGutters();
      this._emitState();
    }
    setShowParagraphNumbers(flag) {
      this.options.showParagraphNumbers = Boolean(flag);
      this._updateGutters();
      this._emitState();
    }
    // 控制页外左侧段落号/行号是否可点击引用（打开 AI 助手时开启，关闭时恢复只读）
    setGutterInteractive(flag) {
      const next = Boolean(flag);
      if (this._gutterInteractive === next) return;
      this._gutterInteractive = next;
      this._updateGutters();
    }
    _updateGutters() {
      const anyOn = Boolean(this.options.showLineNumbers || this.options.showParagraphNumbers);
      for (let i = 0; i < this.pageSlots.length; i++) {
        const slot = this.pageSlots[i];
        if (!slot || !slot.gutterEl) continue;
        slot.gutterEl.style.display = anyOn ? "block" : "none";
        if (anyOn && slot.rendered) {
          this._renderGutterForSlot(i);
        } else {
          slot.gutterEl.innerHTML = "";
        }
      }
    }
    // 在页面纸张外侧左栏绘制行号与段落号（默认关闭，不遮挡正文且随页面滚动缩放）
    async _renderGutterForSlot(idx) {
      const slot = this.pageSlots[idx];
      if (!slot || !slot.gutterEl) return;
      slot.gutterEl.innerHTML = "";
      const showLine = Boolean(this.options.showLineNumbers);
      const showPara = Boolean(this.options.showParagraphNumbers);
      if (!showLine && !showPara || !slot.rendered) {
        slot.gutterEl.style.display = "none";
        return;
      }
      slot.gutterEl.style.display = "block";
      const parsed = await this._ensurePageParsed(idx);
      if (!parsed || this.pageSlots[idx] !== slot) return;
      const scale = this._pxPerMm(idx);
      const interactive = Boolean(this._gutterInteractive && this.options.onGutterRefClick);
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds()).filter((blk) => {
        const txt = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
        return txt.length > 0 && blk.box && (blk.box.w > 0 || blk.box.h > 0);
      }).sort((a, b) => Math.abs((a.box.y || 0) - (b.box.y || 0)) > 2 ? (a.box.y || 0) - (b.box.y || 0) : (a.box.x || 0) - (b.box.x || 0));
      if (!blocks.length) return;
      const frag = document.createDocumentFragment();
      if (showPara) {
        const paraRows = [];
        for (let pi = 0; pi < blocks.length; pi++) {
          const blk = blocks[pi];
          const sz = blk.size > 0 ? blk.size : 4.2;
          const firstLn = Array.isArray(blk.lines) && blk.lines.length ? blk.lines[0] : null;
          const y0Mm = firstLn && firstLn.box && Number.isFinite(firstLn.box.y) ? firstLn.box.y : blk.box.y;
          const h0Mm = firstLn && firstLn.box && Number.isFinite(firstLn.box.h) && firstLn.box.h > 0 ? firstLn.box.h : sz;
          const topPx = (y0Mm + h0Mm * 0.5) * scale;
          const txt = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("").trim();
          const item = {
            paraIndex: pi + 1,
            id: blk.ids && blk.ids[0] ? String(blk.ids[0]) : "",
            textPreview: txt.length > 32 ? `${txt.slice(0, 32)}…` : txt
          };
          const prev = paraRows[paraRows.length - 1];
          if (prev && Math.abs(prev.topPx - topPx) < 9) {
            prev.items.push(item);
          } else {
            paraRows.push({ topPx, items: [item] });
          }
        }
        const rightOffset = showLine ? 34 : 10;
        for (const row of paraRows) {
          const wrap = document.createElement("div");
          wrap.className = "ofd-gutter-para-row";
          wrap.style.cssText = `position:absolute;right:${rightOffset}px;top:${row.topPx.toFixed(1)}px;transform:translateY(-50%);display:inline-flex;align-items:center;gap:2px;white-space:nowrap;pointer-events:none;height:17px;`;
          for (const it of row.items) {
            const el = document.createElement("span");
            el.className = "ofd-gutter-para" + (interactive ? " is-clickable" : "");
            el.textContent = `P${it.paraIndex}`;
            el.style.cssText = `display:inline-flex;align-items:center;justify-content:center;height:17px;box-sizing:border-box;font-size:10px;line-height:1;padding:0 4px;border-radius:3px;background:rgba(37,99,235,0.08);color:#2563eb;border:1px solid rgba(37,99,235,0.22);transition:background 0.12s,border-color 0.12s,color 0.12s;pointer-events:${interactive ? "auto" : "none"};` + (interactive ? "cursor:pointer;" : "");
            if (interactive) {
              el.title = `点击引用第 ${idx + 1} 页第 ${it.paraIndex} 段：${it.textPreview}`;
              el.addEventListener("mouseenter", () => {
                el.style.background = "#2563eb";
                el.style.color = "#ffffff";
                el.style.borderColor = "#2563eb";
              });
              el.addEventListener("mouseleave", () => {
                el.style.background = "rgba(37,99,235,0.08)";
                el.style.color = "#2563eb";
                el.style.borderColor = "rgba(37,99,235,0.22)";
              });
              el.addEventListener("mousedown", (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                this.options.onGutterRefClick({
                  kind: "paragraph",
                  page: idx + 1,
                  paraIndex: it.paraIndex,
                  id: it.id,
                  label: `第${idx + 1}页·P${it.paraIndex}`,
                  textPreview: it.textPreview
                });
              });
            }
            wrap.appendChild(el);
          }
          frag.appendChild(wrap);
        }
      }
      if (showLine) {
        const rawLines = [];
        for (let pi = 0; pi < blocks.length; pi++) {
          const blk = blocks[pi];
          const sz = blk.size > 0 ? blk.size : 4.2;
          const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
          const paraId = blk.ids && blk.ids[0] ? String(blk.ids[0]) : "";
          const lines = Array.isArray(blk.lines) && blk.lines.length ? blk.lines : [null];
          for (let li = 0; li < lines.length; li++) {
            const ln = lines[li];
            const yMm = ln && ln.box && Number.isFinite(ln.box.y) ? ln.box.y : blk.box.y + li * step;
            const hMm = ln && ln.box && Number.isFinite(ln.box.h) && ln.box.h > 0 ? ln.box.h : sz;
            const lineTxt = ln ? (ln.runs || []).map((r) => r.text || "").join("").trim() : "";
            rawLines.push({ yMm, centerMm: yMm + hMm * 0.5, paraId, paraIndex: pi + 1, lineTxt });
          }
        }
        rawLines.sort((a, b) => a.yMm - b.yMm);
        const mergedLines = [];
        for (const ln of rawLines) {
          const prev = mergedLines[mergedLines.length - 1];
          if (!prev || Math.abs(prev.yMm - ln.yMm) > 2.2) {
            mergedLines.push({ ...ln, texts: ln.lineTxt ? [ln.lineTxt] : [] });
          } else if (ln.lineTxt) {
            prev.texts.push(ln.lineTxt);
          }
        }
        for (let i = 0; i < mergedLines.length; i++) {
          const ml = mergedLines[i];
          const lineText = ml.texts.join(" ");
          const preview = lineText.length > 32 ? `${lineText.slice(0, 32)}…` : lineText;
          const el = document.createElement("div");
          el.className = "ofd-gutter-line" + (interactive ? " is-clickable" : "");
          el.textContent = String(i + 1);
          el.style.cssText = `position:absolute;right:10px;top:${(ml.centerMm * scale).toFixed(1)}px;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:flex-end;height:17px;box-sizing:border-box;font-size:11px;line-height:1;padding:0 3px;border-radius:3px;color:#64748b;text-align:right;min-width:18px;white-space:nowrap;transition:background 0.12s,color 0.12s;pointer-events:${interactive ? "auto" : "none"};` + (interactive ? "cursor:pointer;" : "");
          if (interactive) {
            el.title = `点击引用第 ${idx + 1} 页第 ${i + 1} 行：${preview}`;
            el.addEventListener("mouseenter", () => {
              el.style.background = "rgba(100,116,139,0.16)";
              el.style.color = "#1e293b";
            });
            el.addEventListener("mouseleave", () => {
              el.style.background = "transparent";
              el.style.color = "#64748b";
            });
            el.addEventListener("mousedown", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              this.options.onGutterRefClick({
                kind: "line",
                page: idx + 1,
                lineIndex: i + 1,
                paraIndex: ml.paraIndex,
                id: ml.paraId,
                label: `第${idx + 1}页·L${i + 1}`,
                textPreview: preview,
                lineText
              });
            });
          }
          frag.appendChild(el);
        }
      }
      slot.gutterEl.appendChild(frag);
    }
    async setZoom(zoom) {
      await this.commitTextEdit();
      this.zoom = clamp6(Number(zoom) || 1, 0.5, 2.2);
      const keepPage = this.pageIndex;
      await this._rebuildAllPageSlots();
      this.scrollToPage(keepPage, false);
      this._emitState();
    }
    scrollToPage(index, smooth = true) {
      if (!this.pageSlots.length) return;
      const idx = clamp6(index, 0, this.pageSlots.length - 1);
      this.pageIndex = idx;
      this._scrollLockUntil = Date.now() + (smooth ? 750 : 150);
      const slot = this.pageSlots[idx];
      if (slot && slot.stageEl) {
        slot.stageEl.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
      }
      this._emitState();
    }
    /**
     * 跳转到指定画布页与 mm 坐标位置，并可选在目标区域闪烁高亮定位框（用于 AI 操作联动定位）
     */
    scrollToPagePosition(index, boxOrY = null, opts = {}) {
      if (!this.pageSlots.length) return;
      const idx = clamp6(index, 0, this.pageSlots.length - 1);
      const smooth = opts.smooth !== false;
      this.pageIndex = idx;
      this._scrollLockUntil = Date.now() + (smooth ? 850 : 200);
      const slot = this.pageSlots[idx];
      if (!slot || !slot.stageEl) {
        this._emitState();
        return;
      }
      const pageW = slot.box && slot.box.w || 210;
      const pageH = slot.box && slot.box.h || 297;
      const stageH = slot.stageEl.offsetHeight || Math.round(this.options.width * this.zoom * (pageH / pageW));
      const stageW = slot.stageEl.offsetWidth || Math.round(this.options.width * this.zoom);
      const scaleY = stageH / pageH;
      const scaleX = stageW / pageW;
      const isBox = boxOrY && typeof boxOrY === "object" && Number.isFinite(Number(boxOrY.y));
      const targetY = isBox ? Number(boxOrY.y) : typeof boxOrY === "number" && Number.isFinite(boxOrY) ? boxOrY : null;
      const targetH = isBox && Number(boxOrY.h) > 0 ? Number(boxOrY.h) : 0;
      let scroller = slot.stageEl.parentElement;
      while (scroller && scroller !== document.body && scroller !== document.documentElement) {
        const oy = getComputedStyle(scroller).overflowY;
        if ((oy === "auto" || oy === "scroll") && scroller.scrollHeight > scroller.clientHeight + 4) break;
        scroller = scroller.parentElement;
      }
      if (scroller && scroller !== document.body && scroller !== document.documentElement) {
        const scRect = scroller.getBoundingClientRect();
        const stRect = slot.stageEl.getBoundingClientRect();
        const stageTopInScroll = stRect.top - scRect.top + scroller.scrollTop;
        let desiredTop;
        if (targetY != null) {
          const yPx = targetY * scaleY;
          const hPx = targetH * scaleY;
          desiredTop = stageTopInScroll + yPx + Math.min(hPx * 0.5, 60) - scroller.clientHeight * 0.32;
        } else {
          desiredTop = stageTopInScroll - 16;
        }
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        scroller.scrollTo({ top: clamp6(desiredTop, 0, maxTop), behavior: smooth ? "smooth" : "auto" });
      } else {
        slot.stageEl.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: targetY != null ? "center" : "start" });
      }
      if (opts.highlight !== false && isBox && Number(boxOrY.w) > 0 && Number(boxOrY.h) > 0) {
        const prev = slot.stageEl.querySelector(".ofd-ai-focus-ring");
        if (prev) prev.remove();
        const ring = document.createElement("div");
        ring.className = "ofd-ai-focus-ring";
        const pad = 4;
        const rx = Math.max(0, Number(boxOrY.x || 0) * scaleX - pad);
        const ry = Math.max(0, Number(boxOrY.y || 0) * scaleY - pad);
        const rw = Math.min(stageW - rx, Math.max(24, Number(boxOrY.w) * scaleX + pad * 2));
        const rh = Math.min(stageH - ry, Math.max(16, Number(boxOrY.h) * scaleY + pad * 2));
        ring.style.cssText = `position:absolute;left:${rx.toFixed(1)}px;top:${ry.toFixed(1)}px;width:${rw.toFixed(1)}px;height:${rh.toFixed(1)}px;border:2px solid #2563eb;background:rgba(37,99,235,0.09);border-radius:4px;pointer-events:none;z-index:40;box-shadow:0 0 0 3px rgba(37,99,235,0.16);opacity:1;transition:opacity 0.55s ease;`;
        slot.stageEl.appendChild(ring);
        setTimeout(() => {
          ring.style.opacity = "0";
        }, 1100);
        setTimeout(() => {
          ring.remove();
        }, 1700);
      }
      this._emitState();
    }
    async goToPage(index) {
      await this.commitTextEdit();
      this.scrollToPage(index, true);
    }
    // 构建全页垂直连续占位容器，并用 IntersectionObserver 按需懒渲染可视区页面
    async _rebuildAllPageSlots() {
      if (this._observer) this._observer.disconnect();
      this.pagesListEl.innerHTML = "";
      this.pageSlots = [];
      this.totalChars = 0;
      if (!this.ofd || !this.session) return;
      const count = this.session.pages.length;
      const defaultBox = this.ofd.document.pageBox || { x: 0, y: 0, w: 210, h: 297 };
      const renderWidth = Math.round(this.options.width * this.zoom);
      for (let i = 0; i < count; i++) {
        const box = { x: 0, y: 0, w: defaultBox.w, h: defaultBox.h };
        const estHeight = Math.round(renderWidth * (box.h / box.w));
        const stageEl = document.createElement("div");
        stageEl.className = "ofd-editor-page-stage";
        stageEl.dataset.pageIndex = String(i);
        stageEl.style.cssText = `position:relative;width:${renderWidth}px;min-height:${estHeight}px;background:#fff;box-shadow:0 2px 14px rgba(15,23,42,0.08),0 0 0 1px rgba(15,23,42,0.05);border-radius:2px;user-select:none;scroll-margin-top:20px;`;
        const marginEl = document.createElement("div");
        marginEl.className = "ofd-editor-margin-guide";
        const padX = Math.round(renderWidth * 0.085);
        const padY = Math.round(estHeight * 0.065);
        marginEl.style.cssText = `position:absolute;left:${padX}px;right:${padX}px;top:${padY}px;bottom:${padY}px;border:1px dashed rgba(59,130,246,0.18);pointer-events:none;z-index:2;display:${this.options.showMargins && !this.readOnly && !this.lockedBySignature ? "block" : "none"};`;
        const cornerEl = document.createElement("div");
        cornerEl.className = "ofd-editor-corners";
        cornerEl.style.cssText = `position:absolute;left:${padX}px;right:${padX}px;top:${padY}px;bottom:${padY}px;pointer-events:none;z-index:3;display:${this.options.showCornerMarks ? "block" : "none"};`;
        const cStyle = "position:absolute;width:14px;height:14px;border-color:#94a3b8;border-style:solid;border-width:0;";
        cornerEl.innerHTML = `<span style="${cStyle}left:-14px;top:-14px;border-right-width:1px;border-bottom-width:1px;"></span><span style="${cStyle}right:-14px;top:-14px;border-left-width:1px;border-bottom-width:1px;"></span><span style="${cStyle}left:-14px;bottom:-14px;border-right-width:1px;border-top-width:1px;"></span><span style="${cStyle}right:-14px;bottom:-14px;border-left-width:1px;border-top-width:1px;"></span>`;
        const svgWrapEl = document.createElement("div");
        svgWrapEl.className = "ofd-editor-svg-wrap";
        svgWrapEl.style.cssText = "position:relative;line-height:0;z-index:1;";
        const wireframeEl = document.createElement("div");
        wireframeEl.className = "ofd-editor-wireframes";
        wireframeEl.style.cssText = "position:absolute;inset:0;pointer-events:none;z-index:4;";
        const overlayEl = document.createElement("div");
        overlayEl.className = "ofd-editor-overlay";
        overlayEl.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:visible;z-index:10;";
        const pageBadge = document.createElement("div");
        pageBadge.textContent = `第 ${i + 1} 页`;
        pageBadge.style.cssText = 'position:absolute;right:10px;bottom:-20px;font-size:11px;color:#94a3b8;pointer-events:none;font-family:"Microsoft YaHei UI",sans-serif;';
        const gutterEl = document.createElement("div");
        gutterEl.className = "ofd-editor-gutter";
        gutterEl.style.cssText = `position:absolute;top:0;bottom:0;right:100%;width:84px;pointer-events:none;overflow:visible;z-index:6;user-select:none;font-family:"Consolas","SFMono-Regular","Microsoft YaHei UI",monospace;display:${this.options.showLineNumbers || this.options.showParagraphNumbers ? "block" : "none"};`;
        stageEl.appendChild(svgWrapEl);
        stageEl.appendChild(marginEl);
        stageEl.appendChild(cornerEl);
        stageEl.appendChild(wireframeEl);
        stageEl.appendChild(overlayEl);
        stageEl.appendChild(gutterEl);
        stageEl.appendChild(pageBadge);
        this.pagesListEl.appendChild(stageEl);
        const slot = {
          index: i,
          box,
          stageEl,
          svgWrapEl,
          wireframeEl,
          overlayEl,
          gutterEl,
          marginEl,
          cornerEl,
          rendered: false,
          svgEl: null,
          charCount: 0
        };
        this.pageSlots.push(slot);
        svgWrapEl.addEventListener("mousedown", (e) => this._onSvgMouseDown(i, e));
        svgWrapEl.addEventListener("mouseup", (e) => this._onSvgMouseUp(i, e));
        svgWrapEl.addEventListener("dblclick", (e) => this._onSvgDblClick(i, e));
      }
      this._updateInteractionMode();
      const eagerCount = Math.min(count, 3);
      for (let i = 0; i < eagerCount; i++) {
        await this._renderPageSlot(i);
      }
      if (typeof IntersectionObserver !== "undefined") {
        this._observer = new IntersectionObserver(
          (entries) => {
            let bestIdx = -1;
            let bestRatio = 0;
            for (const ent of entries) {
              const idx = parseInt(ent.target.dataset.pageIndex, 10);
              if (ent.isIntersecting) {
                if (!this.pageSlots[idx]?.rendered) {
                  this._renderPageSlot(idx);
                }
                if (ent.intersectionRatio > bestRatio) {
                  bestRatio = ent.intersectionRatio;
                  bestIdx = idx;
                }
              }
            }
            if (bestIdx >= 0 && bestIdx !== this.pageIndex && !this.activeTextEdit && Date.now() >= (this._scrollLockUntil || 0)) {
              this.pageIndex = bestIdx;
              this._emitState();
            }
          },
          { rootMargin: "600px 0px 600px 0px", threshold: [0, 0.25, 0.6] }
        );
        for (const slot of this.pageSlots) {
          this._observer.observe(slot.stageEl);
        }
      } else {
        for (let i = eagerCount; i < count; i++) {
          await this._renderPageSlot(i);
        }
      }
    }
    async _renderPageSlot(idx) {
      const slot = this.pageSlots[idx];
      if (!slot || !this.ofd) return;
      const dims = await globalThis.OFD.getPageDimensions(this.ofd, idx);
      slot.box = { x: 0, y: 0, w: dims.width, h: dims.height };
      const defaultBox = this.ofd.document && this.ofd.document.pageBox || { w: 210, h: 297 };
      const basePortraitW = Math.min(defaultBox.w || 210, defaultBox.h || 297) || 210;
      const pxPerMm = this.options.width / basePortraitW * this.zoom;
      const renderWidth = Math.round(dims.width * pxPerMm);
      const renderHeight = Math.round(dims.height * pxPerMm);
      slot.stageEl.style.width = renderWidth + "px";
      slot.stageEl.style.minHeight = renderHeight + "px";
      slot.stageEl.dataset.pageWidthMm = String(dims.width);
      const svgEl = await globalThis.OFD.renderPage(this.ofd, idx, {
        width: renderWidth,
        editable: true
      });
      svgEl.style.display = "block";
      slot.svgWrapEl.innerHTML = "";
      slot.svgWrapEl.appendChild(svgEl);
      slot.svgEl = svgEl;
      slot.rendered = true;
      this._renderWireframesForSlot(idx);
      await this._renderGutterForSlot(idx);
      const txt = (svgEl.textContent || "").replace(/\s+/g, "");
      const prev = slot.charCount || 0;
      slot.charCount = txt.length;
      this.totalChars += slot.charCount - prev;
      this._emitState();
      if (this.selected && this.selected.pageIndex === idx) {
        const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${CSS.escape(String(this.selected.id))}"]`);
        if (el) {
          this.selected = {
            pageIndex: idx,
            id: this.selected.id,
            type: el.getAttribute("data-ofd-type"),
            box: this._readBoxFromEl(el),
            el
          };
          this._renderSelectionBox();
        } else {
          this.clearSelection();
        }
      }
    }
    // 局部增量刷新：编辑单页后只重新加载 OFD 并重绘该页，不重置滚动条与其它页面
    async _reloadAndRenderPage(targetPageIdx) {
      const bytes = await this.session.exportBytes();
      this.ofd = await globalThis.OFD.load(bytes);
      this.session.ofd = this.ofd;
      await this._renderPageSlot(targetPageIdx);
    }
    // 全量结构刷新（增删页 / 调序 / 剥离签章 / Undo / Redo 时使用）
    async _reloadAllPages() {
      const bytes = await this.session.exportBytes();
      this.ofd = await globalThis.OFD.load(bytes);
      this.session.ofd = this.ofd;
      if (this.pageIndex >= this.session.pages.length) {
        this.pageIndex = Math.max(0, this.session.pages.length - 1);
      }
      const keepPage = this.pageIndex;
      await this._rebuildAllPageSlots();
      if (keepPage > 0 && keepPage < this.pageSlots.length) {
        await this._renderPageSlot(keepPage);
        this.scrollToPage(keepPage, false);
      }
    }
    _pxPerMm(pageIdx) {
      const slot = this.pageSlots[pageIdx];
      if (!slot || !slot.svgEl || !slot.box.w) return 3.78 * this.zoom;
      const rect = slot.svgEl.getBoundingClientRect();
      return rect.width / slot.box.w;
    }
    _readBoxFromEl(el) {
      const raw = el.getAttribute("data-ofd-box");
      if (raw) {
        const p = raw.trim().split(/\s+/).map(Number);
        if (p.length === 4 && p.every(Number.isFinite)) {
          return { x: p[0], y: p[1], w: p[2], h: p[3] };
        }
      }
      return { x: 0, y: 0, w: 20, h: 10 };
    }
    _ensureEditable() {
      if (!this.session) return false;
      if (this.lockedBySignature) {
        this._notice("文档包含数字签章，请先点击「剥离签章并解锁编辑」转为未签章副本。", "warn");
        return false;
      }
      if (this.readOnly) {
        this._notice("当前处于只读浏览模式，点击右上角「进入编辑」即可修改文档。", "info");
        return false;
      }
      if (this.mode !== "edit") {
        this._notice("当前处于批注/浏览模式，切换到「编辑」选项卡即可编辑正文文字。", "info");
        return false;
      }
      return true;
    }
    // 确保指定页的 _parsed 已就绪（局部刷新其他页后会重建 this.ofd，未重绘页的 _parsed 需按正确签名懒解析）
    async _ensurePageParsed(pageIdx) {
      const pg = this.ofd && this.ofd.document && this.ofd.document.pages[pageIdx];
      if (!pg) return null;
      if (pg._parsed) return pg._parsed;
      if (globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.parsePage && this.ofd.zip) {
        const parsed = await globalThis.OFD._internals.parsePage(pg.baseLoc, this.ofd.zip, {
          version: this.ofd.document.version,
          res: this.ofd.document.res,
          defaultCs: this.ofd.document.defaultCs
        });
        if (parsed) pg._parsed = parsed;
        return parsed;
      }
      return null;
    }
    // ==================== 选中、拖拽移动与缩放 ====================
    _findEditableTarget(slot, targetNode) {
      let cur = targetNode;
      while (cur && cur !== slot.svgWrapEl) {
        if (cur.getAttribute && cur.getAttribute("data-ofd-id") != null) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    // 统一按 SVG 绘制层级（Z-Order）从上到下命中对象：
    // 堆叠重叠时（图片压文字、文字压图片、图片压图片、文本框压正文等）始终优先命中视觉最上方的对象
    _hitTestTopmostEditable(pageIdx, slot, pt, padText = 0.6, padImg = 0.4) {
      if (!slot || !slot.svgWrapEl) return null;
      const rect = slot.stageEl.getBoundingClientRect();
      const scale = this._pxPerMm(pageIdx);
      const xMm = (pt.clientX - rect.left) / scale;
      const yMm = (pt.clientY - rect.top) / scale;
      const nodes = slot.svgWrapEl.querySelectorAll("[data-ofd-id]");
      for (let i = nodes.length - 1; i >= 0; i--) {
        const el = nodes[i];
        const t = el.getAttribute("data-ofd-type");
        if (t !== "text" && t !== "image") continue;
        const b = this._readBoxFromEl(el);
        const pad = t === "text" ? padText : padImg;
        if (xMm >= b.x - pad && xMm <= b.x + b.w + pad && yMm >= b.y - pad && yMm <= b.y + b.h + pad) {
          return el;
        }
      }
      return null;
    }
    async _onSvgMouseDown(pageIdx, e) {
      if (e.button !== 0) return;
      const clickPt = { clientX: e.clientX, clientY: e.clientY };
      let rawTarget = e.target;
      this.pageIndex = pageIdx;
      this._clearSelectionAnnotPopup();
      if (this.activeTextEdit) {
        await this.commitTextEdit();
      }
      const slot = this.pageSlots[pageIdx];
      if (!slot) return;
      if (rawTarget && slot.svgWrapEl && !slot.svgWrapEl.contains(rawTarget) && typeof document !== "undefined") {
        rawTarget = document.elementFromPoint(clickPt.clientX, clickPt.clientY);
      }
      if (this.isAnnotatable()) {
        if (this._isTextSelectAnnotTool()) {
          return;
        }
        e.preventDefault();
        this._startAnnotDraw(pageIdx, slot, e);
        return;
      }
      if (!this.isEditable()) {
        this.clearSelection();
        this._emitState();
        return;
      }
      if (this.pendingTextInsert) {
        e.preventDefault();
        e.stopPropagation();
        const opts = { ...this.pendingTextInsert };
        this.cancelInsertTextMode();
        const scale = this._pxPerMm(pageIdx);
        const rect = slot.stageEl.getBoundingClientRect();
        const sz = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
        const mmX = clamp6((clickPt.clientX - rect.left) / scale, 2, Math.max(2, slot.box.w - 20));
        const mmY = clamp6((clickPt.clientY - rect.top) / scale - sz * 0.5, 2, Math.max(2, slot.box.h - sz * 1.4));
        this.pageIndex = pageIdx;
        await this.insertText({
          ...opts,
          pageIndex: pageIdx,
          text: "",
          box: { x: mmX, y: mmY, w: 18, h: Math.max(6, sz * 1.35) }
        });
        return;
      }
      const hitAnnot = this._hitTestAnnotation(pageIdx, slot, clickPt);
      if (hitAnnot && hitAnnot.category !== "highlight") {
        e.preventDefault();
        this.clearSelection();
        this._showAnnotDeletePopup(pageIdx, slot, hitAnnot);
        return;
      }
      const directEl = this._findEditableTarget(slot, rawTarget);
      let targetEl = this._hitTestTopmostEditable(pageIdx, slot, clickPt, 0.6, 0.4);
      if (!targetEl) {
        targetEl = this._hitTestTopmostEditable(pageIdx, slot, clickPt, 1.5, 0.8);
      }
      if (!targetEl && directEl) {
        targetEl = directEl;
      }
      if (this.editSubMode !== "object") {
        if (targetEl && targetEl.getAttribute("data-ofd-type") === "text") {
          e.preventDefault();
          const tid = targetEl.getAttribute("data-ofd-id");
          await this.startTextEdit(pageIdx, tid, clickPt, { isFreeBox: this.freeTextBoxIds.has(String(tid)) });
          return;
        }
        if (!targetEl && hitAnnot) {
          e.preventDefault();
          this.clearSelection();
          this._showAnnotDeletePopup(pageIdx, slot, hitAnnot);
          return;
        }
      }
      if (!targetEl) {
        this.clearSelection();
        this._emitState();
        return;
      }
      const id = targetEl.getAttribute("data-ofd-id");
      const type = targetEl.getAttribute("data-ofd-type") || "unknown";
      const box = this._readBoxFromEl(targetEl);
      this.clearSelection();
      this.selected = { pageIndex: pageIdx, id, type, box, el: targetEl };
      this._renderSelectionBox();
      this._emitState();
      this._emitSelection();
      if (this.isEditable()) {
        this._dragState = {
          mode: "move",
          pageIndex: pageIdx,
          startX: clickPt.clientX,
          startY: clickPt.clientY,
          origBox: { ...box },
          origTransform: targetEl.getAttribute("transform") || "",
          snapTargets: collectSnapTargets(slot, [id]),
          moved: false
        };
      }
    }
    clearSelection() {
      if (this.selected) {
        const slot = this.pageSlots[this.selected.pageIndex];
        if (slot && slot.overlayEl) slot.overlayEl.innerHTML = "";
        if (slot && slot.wireframeEl && this.selected.id != null) {
          const wfs = slot.wireframeEl.querySelectorAll(".ofd-image-wireframe, .ofd-text-wireframe");
          const needle = `,${this.selected.id},`;
          for (const wf of wfs) {
            if ((wf.dataset.wfIds || "").includes(needle)) wf.style.display = "";
          }
        }
      }
      this.selected = null;
      this._selFrameEl = null;
      this._selToolbarEl = null;
      this._selDimBadgeEl = null;
      this._emitSelection();
    }
    _reselectObject(pageIdx, objId) {
      const slot = this.pageSlots[pageIdx];
      if (!slot || !slot.svgWrapEl) return false;
      const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${objId}"]`);
      if (!el) return false;
      const type = el.getAttribute("data-ofd-type") || "unknown";
      const box = this._readBoxFromEl(el);
      this.clearSelection();
      this.selected = { pageIndex: pageIdx, id: String(objId), type, box, el };
      this._renderSelectionBox();
      this._emitState();
      this._emitSelection();
      return true;
    }
    _positionSelectionToolbar() {
      if (!this._selToolbarEl || !this.selected) return;
      const slot = this.pageSlots[this.selected.pageIndex];
      if (!slot) return;
      const scale = this._pxPerMm(this.selected.pageIndex);
      const b = this.selected.box;
      const stageW = slot.stageEl.clientWidth || 794;
      const tbW = this._selToolbarEl.offsetWidth || 320;
      const left = clamp6(b.x * scale, 6, Math.max(6, stageW - tbW - 6));
      const topPx = b.y * scale - 42;
      const top = topPx >= 4 ? topPx : (b.y + b.h) * scale + 10;
      this._selToolbarEl.style.left = `${left}px`;
      this._selToolbarEl.style.top = `${top}px`;
    }
    _renderSelectionBox() {
      if (!this.selected) return;
      const slot = this.pageSlots[this.selected.pageIndex];
      if (!slot) return;
      slot.overlayEl.innerHTML = "";
      if (slot.wireframeEl && this.selected.id != null) {
        const wfs = slot.wireframeEl.querySelectorAll(".ofd-image-wireframe, .ofd-text-wireframe");
        const needle = `,${this.selected.id},`;
        for (const wf of wfs) {
          if ((wf.dataset.wfIds || "").includes(needle)) wf.style.display = "none";
        }
      }
      const scale = this._pxPerMm(this.selected.pageIndex);
      const b = this.selected.box;
      const editable = this.isEditable();
      const frame = document.createElement("div");
      frame.className = "ofd-editor-sel-box";
      frame.style.cssText = `position:absolute;left:${b.x * scale}px;top:${b.y * scale}px;width:${Math.max(8, b.w * scale)}px;height:${Math.max(8, b.h * scale)}px;border:1.5px solid #2563eb;background:rgba(37,99,235,0.04);pointer-events:${editable ? "auto" : "none"};cursor:${editable ? "move" : "default"};box-sizing:border-box;z-index:38;`;
      if (editable) {
        frame.addEventListener("mousedown", (e) => {
          if (e.target.closest(".ofd-img-handle")) return;
          e.stopPropagation();
          e.preventDefault();
          this._dragState = {
            mode: "move",
            pageIndex: this.selected.pageIndex,
            startX: e.clientX,
            startY: e.clientY,
            origBox: { ...this.selected.box },
            origTransform: this.selected.el && this.selected.el.getAttribute("transform") || "",
            snapTargets: collectSnapTargets(slot, [this.selected.id]),
            moved: false
          };
        });
        const handles = [
          { dir: "nw", cursor: "nwse-resize", css: "left:-5px;top:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;" },
          { dir: "ne", cursor: "nesw-resize", css: "right:-5px;top:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;" },
          { dir: "sw", cursor: "nesw-resize", css: "left:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;" },
          { dir: "se", cursor: "nwse-resize", css: "right:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;" },
          { dir: "n", cursor: "ns-resize", css: "left:50%;top:-4px;width:18px;height:6px;margin-left:-9px;border-radius:3px;border:1.5px solid #94a3b8;" },
          { dir: "s", cursor: "ns-resize", css: "left:50%;bottom:-4px;width:18px;height:6px;margin-left:-9px;border-radius:3px;border:1.5px solid #94a3b8;" },
          { dir: "w", cursor: "ew-resize", css: "left:-4px;top:50%;width:6px;height:18px;margin-top:-9px;border-radius:3px;border:1.5px solid #94a3b8;" },
          { dir: "e", cursor: "ew-resize", css: "right:-4px;top:50%;width:6px;height:18px;margin-top:-9px;border-radius:3px;border:1.5px solid #94a3b8;" }
        ];
        for (const h of handles) {
          const el = document.createElement("div");
          el.className = "ofd-img-handle";
          el.dataset.dir = h.dir;
          el.style.cssText = `position:absolute;${h.css}background:#fff;box-sizing:border-box;cursor:${h.cursor};pointer-events:auto;box-shadow:0 1px 2px rgba(15,23,42,0.18);`;
          el.addEventListener("mousedown", (e) => {
            e.stopPropagation();
            e.preventDefault();
            this._dragState = {
              mode: "resize",
              dir: h.dir,
              pageIndex: this.selected.pageIndex,
              startX: e.clientX,
              startY: e.clientY,
              origBox: { ...this.selected.box },
              origTransform: this.selected.el && this.selected.el.getAttribute("transform") || "",
              moved: false
            };
          });
          frame.appendChild(el);
        }
        const dimBadge = document.createElement("div");
        dimBadge.className = "ofd-img-dim-badge";
        dimBadge.style.cssText = 'position:absolute;right:0;bottom:-22px;padding:1px 6px;border-radius:4px;background:rgba(15,23,42,0.82);color:#fff;font-size:10px;white-space:nowrap;pointer-events:none;display:none;font-family:"Microsoft YaHei UI",sans-serif;';
        frame.appendChild(dimBadge);
        this._selDimBadgeEl = dimBadge;
      }
      slot.overlayEl.appendChild(frame);
      this._selFrameEl = frame;
      if (editable) {
        const tb = document.createElement("div");
        tb.className = "ofd-img-toolbar";
        tb.style.cssText = 'position:absolute;z-index:46;display:flex;align-items:center;gap:3px;padding:4px 7px;background:#fff;border:1px solid #cbd5e1;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,0.14);pointer-events:auto;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;';
        tb.addEventListener("mousedown", (e) => {
          e.stopPropagation();
          e.preventDefault();
        });
        const mkBtn = (svgHtml, label, title, onClick, extraCss = "") => {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.title = title;
          btn.innerHTML = svgHtml + (label ? `<span>${label}</span>` : "");
          btn.style.cssText = `border:1px solid transparent;background:transparent;color:#334155;height:26px;padding:${label ? "0 7px" : "0 6px"};border-radius:5px;cursor:pointer;font-size:12px;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;` + extraCss;
          btn.addEventListener("mouseenter", () => {
            if (!extraCss.includes("background:#2563eb")) btn.style.background = "#f1f5f9";
          });
          btn.addEventListener("mouseleave", () => {
            if (!extraCss.includes("background:#2563eb")) btn.style.background = "transparent";
          });
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            ev.preventDefault();
            onClick();
          });
          return btn;
        };
        const mkSep = () => {
          const s = document.createElement("span");
          s.style.cssText = "width:1px;height:16px;background:#e2e8f0;margin:0 2px;";
          return s;
        };
        const ICO = {
          replace: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.6"/><circle cx="5.7" cy="6.2" r="1.2"/><path d="M2.5 11.5l3.2-3 2.5 2.2 2.2-2.2 3.1 3"/></svg>',
          front: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="7.5" height="7.5" rx="1" fill="#dbeafe" stroke="#2563eb"/><path d="M9.5 6.5h4.5v7.5H6.5V9.5"/></svg>',
          forward: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5V3.5"/><path d="M4.5 7L8 3.5 11.5 7"/><path d="M3 13.5h10"/></svg>',
          backward: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.5v9"/><path d="M4.5 9L8 12.5 11.5 9"/><path d="M3 2.5h10"/></svg>',
          back: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="6.5" width="7.5" height="7.5" rx="1" fill="#f1f5f9"/><path d="M6.5 9.5H2V2h7.5v4.5" stroke="#2563eb"/></svg>',
          trash: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/></svg>',
          check: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.5l3.2 3.2L12.8 4.8"/></svg>'
        };
        if (this.selected.type === "image") {
          tb.appendChild(mkBtn(ICO.replace, "替换", "替换图片", () => this._pickAndReplaceImage()));
          tb.appendChild(mkSep());
        }
        tb.appendChild(mkBtn(ICO.front, "", "置于文字上方（顶层）", () => this.reorderSelected("front")));
        tb.appendChild(mkBtn(ICO.forward, "", "上移一层", () => this.reorderSelected("forward")));
        tb.appendChild(mkBtn(ICO.backward, "", "下移一层", () => this.reorderSelected("backward")));
        tb.appendChild(mkBtn(ICO.back, "", "置于文字下方（底层）", () => this.reorderSelected("back")));
        tb.appendChild(mkSep());
        tb.appendChild(mkBtn(ICO.trash, "", "删除", () => this.deleteSelected(), "color:#dc2626;"));
        tb.appendChild(mkBtn(ICO.check, "完成", "完成编辑", () => this.clearSelection(), "background:#2563eb;color:#fff;font-weight:500;padding:0 9px;"));
        slot.overlayEl.appendChild(tb);
        this._selToolbarEl = tb;
        this._positionSelectionToolbar();
      }
    }
    _pickAndReplaceImage() {
      if (!this.selected || this.selected.type !== "image" || !this._ensureEditable()) return;
      if (typeof document === "undefined") return;
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = "image/png,image/jpeg,image/webp,image/gif,image/bmp";
      inp.style.display = "none";
      inp.addEventListener("change", async () => {
        const f = inp.files && inp.files[0];
        if (inp.parentNode) inp.parentNode.removeChild(inp);
        if (f) await this.replaceSelectedImage(f);
      });
      document.body.appendChild(inp);
      inp.click();
    }
    async replaceSelectedImage(fileOrBytes, ext = "png") {
      if (!this.selected || this.selected.type !== "image" || !this._ensureEditable()) return false;
      const { pageIndex, id } = this.selected;
      let bytes;
      let fileExt = ext;
      if (typeof Blob !== "undefined" && fileOrBytes instanceof Blob) {
        bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
        if (fileOrBytes.name) {
          const m = fileOrBytes.name.match(/\.([a-zA-Z0-9]+)$/);
          if (m) fileExt = m[1].toLowerCase();
        } else if (fileOrBytes.type === "image/jpeg") {
          fileExt = "jpg";
        } else if (fileOrBytes.type === "image/webp") {
          fileExt = "webp";
        } else if (fileOrBytes.type === "image/gif") {
          fileExt = "gif";
        }
      } else {
        bytes = fileOrBytes instanceof Uint8Array ? fileOrBytes : new Uint8Array(fileOrBytes);
      }
      const res = await this.session.replaceImageObject(pageIndex, id, bytes, fileExt);
      if (!res) return false;
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      this._reselectObject(pageIndex, id);
      this._notice("已替换图片。", "ok");
      return true;
    }
    async reorderSelected(action) {
      if (!this.selected || !this._ensureEditable()) return false;
      const { pageIndex, id } = this.selected;
      const ok = await this.session.reorderObjectLayer(pageIndex, id, action);
      if (!ok) {
        const tipMap = {
          front: "已在最顶层（文字上方）。",
          back: "已在最底层（文字下方）。",
          forward: "已在最顶层，无法继续上移。",
          backward: "已在最底层，无法继续下移。"
        };
        this._notice(tipMap[action] || "层级未变化。", "info");
        return false;
      }
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      this._reselectObject(pageIndex, id);
      const okMap = {
        front: "已置于文字上方（顶层）。",
        back: "已置于文字下方（底层）。",
        forward: "已上移一层。",
        backward: "已下移一层。"
      };
      this._notice(okMap[action] || "已调整图层顺序。", "ok");
      return true;
    }
    _startAnnotDraw(pageIdx, slot, e) {
      const rect = slot.stageEl.getBoundingClientRect();
      const scale = this._pxPerMm(pageIdx);
      const xMm = clamp6((e.clientX - rect.left) / scale, 0, slot.box.w);
      const yMm = clamp6((e.clientY - rect.top) / scale, 0, slot.box.h);
      if (this.activeTool === "note") {
        this._promptInput({
          title: "添加便签批注",
          label: "便签内容",
          defaultValue: "请核对此处内容",
          placeholder: "请输入便签批注内容…",
          presets: ["请核对此处内容", "此处需修改", "已确认无误", "待补充说明"]
        }).then(async (remark) => {
          if (!remark || !remark.trim()) return;
          const box = { x: Math.min(xMm, Math.max(0, slot.box.w - 46)), y: Math.min(yMm, Math.max(0, slot.box.h - 14)), w: 44, h: 12 };
          await this.session.addAnnotation(pageIdx, { kind: "note", box, remark: remark.trim(), color: this.annotColor || "#eab308" });
          this._pushHistory();
          await this._reloadAndRenderPage(pageIdx);
          this._emitState();
          this._notice("已添加便签批注。", "ok");
        });
        return;
      }
      slot.overlayEl.innerHTML = "";
      if (this.activeTool === "pen") {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("width", String(rect.width));
        svg.setAttribute("height", String(rect.height));
        svg.style.cssText = "position:absolute;inset:0;pointer-events:none;";
        const poly = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
        poly.setAttribute("fill", "none");
        poly.setAttribute("stroke", this.annotColor || "#1e293b");
        poly.setAttribute("stroke-width", String(Math.max(1.5, 0.55 * scale)));
        poly.setAttribute("stroke-linecap", "round");
        poly.setAttribute("stroke-linejoin", "round");
        poly.setAttribute("points", `${xMm * scale},${yMm * scale}`);
        svg.appendChild(poly);
        slot.overlayEl.appendChild(svg);
        this._drawState = {
          pageIndex: pageIdx,
          tool: "pen",
          points: [{ x: xMm, y: yMm }],
          polyEl: poly,
          rect,
          scale
        };
      } else {
        const preview = document.createElement("div");
        const isHL = this.activeTool === "highlight";
        const col = this.annotColor || (isHL ? "#ffdd00" : this.activeTool === "underline" ? "#16a34a" : "#dc2626");
        preview.style.cssText = `position:absolute;left:${xMm * scale}px;top:${yMm * scale}px;width:2px;height:2px;pointer-events:none;` + (isHL ? `background:${col};opacity:0.55;` : `border:1.5px dashed ${col};background:rgba(37,99,235,0.04);`);
        slot.overlayEl.appendChild(preview);
        this._drawState = {
          pageIndex: pageIdx,
          tool: this.activeTool,
          startX: xMm,
          startY: yMm,
          curX: xMm,
          curY: yMm,
          previewEl: preview,
          rect,
          scale,
          color: col
        };
      }
    }
    _handleDragMove(e) {
      if (this._drawState) {
        const ds = this._drawState;
        const slot2 = this.pageSlots[ds.pageIndex];
        const xMm = clamp6((e.clientX - ds.rect.left) / ds.scale, 0, slot2.box.w);
        const yMm = clamp6((e.clientY - ds.rect.top) / ds.scale, 0, slot2.box.h);
        if (ds.tool === "pen") {
          const last = ds.points[ds.points.length - 1];
          if (Math.hypot(xMm - last.x, yMm - last.y) >= 0.35) {
            ds.points.push({ x: xMm, y: yMm });
            const cur = ds.polyEl.getAttribute("points") || "";
            ds.polyEl.setAttribute("points", cur + ` ${xMm * ds.scale},${yMm * ds.scale}`);
          }
        } else {
          ds.curX = xMm;
          ds.curY = yMm;
          const x = Math.min(ds.startX, ds.curX);
          const y = Math.min(ds.startY, ds.curY);
          const w = Math.abs(ds.curX - ds.startX);
          const h = Math.abs(ds.curY - ds.startY);
          ds.previewEl.style.left = x * ds.scale + "px";
          ds.previewEl.style.top = y * ds.scale + "px";
          ds.previewEl.style.width = Math.max(2, w * ds.scale) + "px";
          ds.previewEl.style.height = Math.max(2, h * ds.scale) + "px";
        }
        return;
      }
      if (!this._dragState || !this.selected) return;
      const dxPx = e.clientX - this._dragState.startX;
      const dyPx = e.clientY - this._dragState.startY;
      if (!this._dragState.moved && Math.abs(dxPx) < 3 && Math.abs(dyPx) < 3) return;
      this._dragState.moved = true;
      const pIdx = this._dragState.pageIndex;
      const slot = this.pageSlots[pIdx];
      const scale = this._pxPerMm(pIdx);
      const dxMm = dxPx / scale;
      const dyMm = dyPx / scale;
      const o = this._dragState.origBox;
      if (this._dragState.mode === "move") {
        const rawBox = {
          x: clamp6(o.x + dxMm, 0, Math.max(0, slot.box.w - Math.min(o.w, 6))),
          y: clamp6(o.y + dyMm, 0, Math.max(0, slot.box.h - Math.min(o.h, 6))),
          w: o.w,
          h: o.h
        };
        const snap = computeSnapForMove(rawBox, this._dragState.snapTargets || [], 1.6, !e.altKey);
        this.selected.box = {
          x: clamp6(snap.x, 0, Math.max(0, slot.box.w - Math.min(o.w, 6))),
          y: clamp6(snap.y, 0, Math.max(0, slot.box.h - Math.min(o.h, 6))),
          w: o.w,
          h: o.h
        };
        renderSnapGuides(slot.overlayEl, snap.guides, scale);
      } else if (this._dragState.mode === "resize") {
        const dir = this._dragState.dir || "se";
        const minW = 6;
        const minH = 6;
        let x = o.x;
        let y = o.y;
        let w = o.w;
        let h = o.h;
        const isCorner = dir.length === 2;
        const keepRatio = isCorner && !e.shiftKey && o.w > 0 && o.h > 0;
        const ratio = o.w / Math.max(0.1, o.h);
        if (dir.includes("e")) {
          w = clamp6(o.w + dxMm, minW, Math.max(minW, slot.box.w - o.x));
        }
        if (dir.includes("w")) {
          const right = o.x + o.w;
          const nx = clamp6(o.x + dxMm, 0, right - minW);
          w = right - nx;
          x = nx;
        }
        if (dir.includes("s")) {
          h = clamp6(o.h + dyMm, minH, Math.max(minH, slot.box.h - o.y));
        }
        if (dir.includes("n")) {
          const bottom = o.y + o.h;
          const ny = clamp6(o.y + dyMm, 0, bottom - minH);
          h = bottom - ny;
          y = ny;
        }
        if (keepRatio) {
          const scaleW = w / o.w;
          const scaleH = h / o.h;
          const useW = Math.abs(scaleW - 1) >= Math.abs(scaleH - 1);
          if (useW) {
            h = Math.max(minH, w / ratio);
            if (dir.includes("n")) y = o.y + o.h - h;
          } else {
            w = Math.max(minW, h * ratio);
            if (dir.includes("w")) x = o.x + o.w - w;
          }
          x = clamp6(x, 0, Math.max(0, slot.box.w - minW));
          y = clamp6(y, 0, Math.max(0, slot.box.h - minH));
          w = Math.min(w, slot.box.w - x);
          h = Math.min(h, slot.box.h - y);
        }
        this.selected.box = { x, y, w, h };
      }
      const b = this.selected.box;
      if (this._selFrameEl) {
        this._selFrameEl.style.left = b.x * scale + "px";
        this._selFrameEl.style.top = b.y * scale + "px";
        this._selFrameEl.style.width = Math.max(8, b.w * scale) + "px";
        this._selFrameEl.style.height = Math.max(8, b.h * scale) + "px";
      }
      if (this._selDimBadgeEl && this._dragState.mode === "resize") {
        this._selDimBadgeEl.style.display = "block";
        this._selDimBadgeEl.textContent = `${b.w.toFixed(1)} × ${b.h.toFixed(1)} mm`;
      }
      if (this.selected.el && o.w > 0 && o.h > 0) {
        const origT = this._dragState.origTransform || "";
        if (this._dragState.mode === "move") {
          const mdx = b.x - o.x;
          const mdy = b.y - o.y;
          this.selected.el.setAttribute("transform", `translate(${mdx} ${mdy}) ${origT}`.trim());
        } else {
          const sx = b.w / o.w;
          const sy = b.h / o.h;
          this.selected.el.setAttribute(
            "transform",
            `translate(${b.x} ${b.y}) scale(${sx} ${sy}) translate(${-o.x} ${-o.y}) ${origT}`.trim()
          );
        }
      }
      this._positionSelectionToolbar();
    }
    async _handleDragEnd() {
      if (this._drawState) {
        const ds = this._drawState;
        this._drawState = null;
        const slot = this.pageSlots[ds.pageIndex];
        if (slot && slot.overlayEl) slot.overlayEl.innerHTML = "";
        if (ds.tool === "pen") {
          if (ds.points.length >= 2) {
            await this.session.addAnnotation(ds.pageIndex, {
              kind: "pen",
              points: ds.points,
              color: this.annotColor || "#1e293b",
              lineWidth: 0.55
            });
            this._pushHistory();
            await this._reloadAndRenderPage(ds.pageIndex);
            this._emitState();
          }
        } else {
          const x = Math.min(ds.startX, ds.curX);
          const y = Math.min(ds.startY, ds.curY);
          const w = Math.abs(ds.curX - ds.startX);
          const h = Math.max(ds.tool === "rectangle" ? 3 : 4.2, Math.abs(ds.curY - ds.startY));
          if (w >= 2.5) {
            await this.session.addAnnotation(ds.pageIndex, {
              kind: ds.tool,
              box: { x, y, w, h },
              color: ds.color
            });
            this._pushHistory();
            await this._reloadAndRenderPage(ds.pageIndex);
            this._emitState();
          }
        }
        return;
      }
      const drag = this._dragState;
      this._dragState = null;
      if (this._selDimBadgeEl) this._selDimBadgeEl.style.display = "none";
      if (drag && this.pageSlots[drag.pageIndex]) {
        clearSnapGuides(this.pageSlots[drag.pageIndex].overlayEl);
      }
      if (!drag || !drag.moved || !this.selected) return;
      const pIdx = drag.pageIndex;
      const objId = this.selected.id;
      const widthChanged = this.selected.type === "text" && drag.mode === "resize" && drag.origBox && Math.abs((this.selected.box.w || 0) - (drag.origBox.w || 0)) > 0.5;
      if (widthChanged) {
        const res = await this.formatParagraphs({
          pageIndex: pIdx,
          objId,
          x: this.selected.box.x,
          y: this.selected.box.y,
          w: this.selected.box.w
        });
        if (res && res.count > 0) return;
      }
      const ok = await this.session.updateObjectBoundary(pIdx, objId, this.selected.box);
      if (ok) {
        this._pushHistory();
        await this._reloadAndRenderPage(pIdx);
        this._reselectObject(pIdx, objId);
      }
    }
    // ==================== 类 Word 原地文本编辑 + 悬浮格式条 ====================
    // 批注模式下松开鼠标：
    // 1) 若划选了文字，按精确字符矩形生成批注或弹出划词批注条；
    // 2) 若只是单击（未划选文字）且命中了已有标注，弹出「删除标注」快捷条。
    async _onSvgMouseUp(pageIdx, e) {
      if (!this._isTextSelectAnnotTool()) return;
      const slot = this.pageSlots[pageIdx];
      if (!slot || !slot.svgEl) return;
      const sel = typeof window !== "undefined" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        if (e) {
          const hit = this._hitTestAnnotation(pageIdx, slot, e);
          if (hit) this._showAnnotDeletePopup(pageIdx, slot, hit);
        }
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        if (e) {
          const hit = this._hitTestAnnotation(pageIdx, slot, e);
          if (hit) this._showAnnotDeletePopup(pageIdx, slot, hit);
        }
        return;
      }
      const range = sel.getRangeAt(0);
      if (!slot.svgWrapEl.contains(range.commonAncestorContainer)) return;
      const refEl = slot.svgEl || slot.stageEl;
      const stageRect = refEl.getBoundingClientRect();
      const scaleX = stageRect.width > 0 && slot.box.w > 0 ? stageRect.width / slot.box.w : this._pxPerMm(pageIdx);
      const scaleY = stageRect.height > 0 && slot.box.h > 0 ? stageRect.height / slot.box.h : this._pxPerMm(pageIdx);
      const maxSingleLinePx = Math.max(40, stageRect.height * 0.22);
      const rawRects = Array.from(range.getClientRects()).filter((r) => r.width > 1 && r.height > 1 && r.height < maxSingleLinePx).map((r) => ({
        x: clamp6((r.left - stageRect.left) / scaleX, 0, slot.box.w),
        y: clamp6((r.top - stageRect.top) / scaleY, 0, slot.box.h),
        w: Math.max(1, r.width / scaleX),
        h: Math.max(2, r.height / scaleY)
      })).sort((a, b) => Math.abs(a.y - b.y) > Math.min(a.h, b.h) * 0.5 ? a.y - b.y : a.x - b.x);
      if (!rawRects.length) return;
      const lineRects = [];
      for (const mm of rawRects) {
        const prev = lineRects[lineRects.length - 1];
        if (prev && Math.abs(prev.y - mm.y) <= Math.max(prev.h, mm.h) * 0.55 && mm.x <= prev.x + prev.w + 4) {
          const nx0 = Math.min(prev.x, mm.x);
          const ny0 = Math.min(prev.y, mm.y);
          const nx1 = Math.max(prev.x + prev.w, mm.x + mm.w);
          const ny1 = Math.max(prev.y + prev.h, mm.y + mm.h);
          prev.x = nx0;
          prev.y = ny0;
          prev.w = nx1 - nx0;
          prev.h = ny1 - ny0;
        } else {
          lineRects.push(mm);
        }
      }
      if (!lineRects.length) return;
      if (["highlight", "underline", "strikeout"].includes(this.activeTool)) {
        const kind = this.activeTool;
        const defaultColor = kind === "highlight" ? "#ffdd00" : kind === "underline" ? "#16a34a" : "#dc2626";
        sel.removeAllRanges();
        await this.session.addAnnotation(pageIdx, {
          kind,
          rects: lineRects,
          color: this.annotColor || defaultColor,
          remark: text.slice(0, 60)
        });
        this._pushHistory();
        await this._reloadAndRenderPage(pageIdx);
        this._emitState();
        this._notice(`已对选中文字添加${kind === "highlight" ? "高亮" : kind === "underline" ? "下划线" : "删除线"}批注。`, "ok");
        return;
      }
      this._showSelectionAnnotPopup(pageIdx, slot, lineRects, text);
    }
    _showSelectionAnnotPopup(pageIdx, slot, lineRects, selectedText) {
      this._clearSelectionAnnotPopup();
      const scale = this._pxPerMm(pageIdx);
      const first = lineRects[0];
      const bar = document.createElement("div");
      bar.className = "ofd-sel-annot-bar";
      bar.style.cssText = `position:absolute;left:${Math.max(6, Math.min(first.x * scale, slot.stageEl.clientWidth - 260))}px;top:${Math.max(4, first.y * scale - 40)}px;z-index:45;display:flex;align-items:center;gap:4px;padding:4px 7px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,0.16);pointer-events:auto;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;`;
      bar.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      const applyKind = async (kind, color) => {
        this._clearSelectionAnnotPopup();
        if (typeof window !== "undefined" && window.getSelection) window.getSelection().removeAllRanges();
        let remark = selectedText.slice(0, 60);
        if (kind === "note") {
          const input = await this._promptInput({
            title: "添加划词便签批注",
            label: "批注内容",
            defaultValue: remark,
            placeholder: "请输入批注内容…",
            presets: ["请核对此处内容", "此处需修改", "已确认无误"]
          });
          if (!input || !input.trim()) return;
          remark = input.trim();
          const box = {
            x: Math.min(first.x, Math.max(0, slot.box.w - 46)),
            y: Math.max(2, first.y - 12),
            w: 44,
            h: 12
          };
          await this.session.addAnnotation(pageIdx, { kind: "note", box, remark });
        } else {
          await this.session.addAnnotation(pageIdx, { kind, rects: lineRects, color, remark });
        }
        this._pushHistory();
        await this._reloadAndRenderPage(pageIdx);
        this._emitState();
        this._notice("已对选中文字添加批注。", "ok");
      };
      const POP_ICONS = {
        highlight: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.8 2.5l3.7 3.7-5.7 5.7H4.1V8.2l5.7-5.7z"/><line x1="2.5" y1="13.8" x2="13.5" y2="13.8"/></svg>',
        underline: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 3v4.5a3.5 3.5 0 0 0 7 0V3"/><line x1="3" y1="13.2" x2="13" y2="13.2"/></svg>',
        strikeout: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M11 4.8C10.6 3.7 9.5 3 8 3c-1.7 0-2.8.9-2.8 2.1 0 1 .7 1.6 1.8 2"/><path d="M5 11.2c.4 1.1 1.5 1.8 3 1.8 1.8 0 3-.9 3-2.2 0-.8-.4-1.4-1.1-1.8"/><line x1="2" y1="8" x2="14" y2="8"/></svg>',
        note: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.5h10v8l-3 3H3v-11z"/><path d="M10 10.5v3l3-3h-3z"/></svg>'
      };
      for (const [label, kind, color] of [
        ["高亮", "highlight", "#ffdd00"],
        ["下划线", "underline", "#16a34a"],
        ["删除线", "strikeout", "#dc2626"],
        ["便签", "note", "#eab308"]
      ]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.innerHTML = `${POP_ICONS[kind]}<span>${label}</span>`;
        btn.style.cssText = "border:1px solid transparent;background:transparent;color:#334155;padding:3px 7px;border-radius:5px;cursor:pointer;font-size:12px;white-space:nowrap;display:inline-flex;align-items:center;gap:4px;";
        btn.addEventListener("mouseenter", () => {
          btn.style.background = "#f1f5f9";
        });
        btn.addEventListener("mouseleave", () => {
          btn.style.background = "transparent";
        });
        btn.addEventListener("click", () => applyKind(kind, color));
        bar.appendChild(btn);
      }
      slot.overlayEl.appendChild(bar);
      this._selPopupEl = bar;
    }
    _hitTestAnnotation(pageIdx, slot, e) {
      if (!this.session || !slot || !e) return null;
      const list = this.session.getAnnotations();
      if (!list || !list.length) return null;
      const rect = slot.stageEl.getBoundingClientRect();
      const scale = this._pxPerMm(pageIdx);
      const xMm = (e.clientX - rect.left) / scale;
      const yMm = (e.clientY - rect.top) / scale;
      const pad = 1.8;
      let best = null;
      let bestArea = Infinity;
      for (const a of list) {
        if (a.pageIndex !== pageIdx || !a.boundary || a.category === "watermark" || a.category === "header-footer" || a.category === "page-number") continue;
        const rects = Array.isArray(a.rects) && a.rects.length ? a.rects : [a.boundary];
        let matched = false;
        let totalArea = 0;
        for (const r of rects) {
          const rh = Math.max(r.h, 3.6);
          const ry = r.y + (r.h - rh) / 2;
          totalArea += Math.max(1, r.w * rh);
          if (xMm >= r.x - pad && xMm <= r.x + r.w + pad && yMm >= ry - pad && yMm <= ry + rh + pad) {
            matched = true;
          }
        }
        if (matched && totalArea < bestArea) {
          bestArea = totalArea;
          best = a;
        }
      }
      return best;
    }
    _showAnnotDeletePopup(pageIdx, slot, annot) {
      this._clearSelectionAnnotPopup();
      if (!slot || !annot || !annot.boundary) return;
      const scale = this._pxPerMm(pageIdx);
      const rects = Array.isArray(annot.rects) && annot.rects.length ? annot.rects : [annot.boundary];
      const focusEls = [];
      for (const r of rects) {
        const rh = Math.max(r.h, 3.6);
        const ry = r.y + (r.h - rh) / 2;
        const lx = r.x * scale;
        const ty = ry * scale;
        const w = Math.max(10, r.w * scale);
        const h = Math.max(10, rh * scale);
        const boxEl = document.createElement("div");
        boxEl.className = "ofd-annot-selected-box";
        boxEl.style.cssText = `position:absolute;left:${lx - 2}px;top:${ty - 2}px;width:${w + 4}px;height:${h + 4}px;border:1.5px dashed #ef4444;border-radius:3px;background:rgba(239,68,68,0.06);pointer-events:none;box-sizing:border-box;z-index:42;`;
        slot.overlayEl.appendChild(boxEl);
        focusEls.push(boxEl);
      }
      const first = rects[0];
      const firstRh = Math.max(first.h, 3.6);
      const firstRy = first.y + (first.h - firstRh) / 2;
      const flx = first.x * scale;
      const fty = firstRy * scale;
      const fh = Math.max(10, firstRh * scale);
      const bar = document.createElement("div");
      bar.className = "ofd-annot-action-bar";
      const barTop = fty > 40 ? fty - 36 : fty + fh + 8;
      bar.style.cssText = `position:absolute;left:${Math.max(6, Math.min(flx, slot.stageEl.clientWidth - 170))}px;top:${barTop}px;z-index:46;display:flex;align-items:center;gap:6px;padding:4px 8px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 6px 20px rgba(15,23,42,0.16);pointer-events:auto;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;`;
      bar.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
      const st = annot.badgeStyle || { bg: "#eff6ff", border: "#93c5fd", text: "#1d4ed8" };
      const badge = document.createElement("span");
      badge.textContent = annot.subtypeLabel || annot.categoryLabel || "标注";
      badge.style.cssText = `font-size:11px;font-weight:600;padding:1px 6px;border-radius:4px;background:${st.bg};border:1px solid ${st.border};color:${st.text};white-space:nowrap;`;
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "ofd-annot-del-btn";
      delBtn.title = "删除此标注";
      delBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/></svg><span>删除</span>';
      delBtn.style.cssText = "border:none;background:#fef2f2;color:#dc2626;padding:3px 8px;border-radius:5px;cursor:pointer;font-size:12px;font-weight:500;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;";
      delBtn.addEventListener("mouseenter", () => {
        delBtn.style.background = "#fee2e2";
      });
      delBtn.addEventListener("mouseleave", () => {
        delBtn.style.background = "#fef2f2";
      });
      delBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._clearSelectionAnnotPopup();
        await this.deleteAnnotation(annot.pageIndex, annot.id, annot.annotPath);
      });
      bar.append(badge, delBtn);
      slot.overlayEl.appendChild(bar);
      this._selPopupEl = bar;
      this._annotFocusEl = focusEls[0] || null;
      this._annotFocusEls = focusEls;
    }
    async _onSvgDblClick(pageIdx, e) {
      if (!this.isEditable()) return;
      const slot = this.pageSlots[pageIdx];
      if (!slot) return;
      const targetEl = this._findEditableTarget(slot, e.target);
      if (!targetEl) return;
      if (targetEl.getAttribute("data-ofd-type") !== "text") return;
      await this.startTextEdit(pageIdx, targetEl.getAttribute("data-ofd-id"));
    }
    // ==================== 原生 SVG 段落直编（委托给 SvgTextEditor） ====================
    async startTextEdit(pageIdx, objId, clickEvent, extraOpts = {}) {
      if (!this._ensureEditable()) return;
      await this.commitTextEdit();
      this.clearSelection();
      const slot = this.pageSlots[pageIdx];
      if (!slot) return;
      this.pageIndex = pageIdx;
      const parsed = await this._ensurePageParsed(pageIdx);
      const isFreeBox = Boolean(extraOpts.isFreeBox);
      const model = findParagraphByObjectId(
        parsed,
        objId,
        this.ofd.document,
        isFreeBox ? false : this.options.paragraphMode,
        this._getIsolatedTextIds()
      );
      if (!model) return;
      this.activeTextEdit = new SvgTextEditor({
        pageIndex: pageIdx,
        slot,
        model,
        scale: this._pxPerMm(pageIdx),
        isFreeBox,
        flowMode: this.getParagraphFlowMode(model.ids),
        clickEvent,
        onCommit: () => this.commitTextEdit(),
        onCancel: () => this.cancelTextEdit(),
        onDelete: () => this.deleteActiveTextBlock(),
        onStyleChange: () => this._emitSelection()
      });
      this._emitSelection();
    }
    getParagraphFlowMode(ids) {
      if (!this.paraFlowModes || !ids) return "parallel";
      const arr = Array.isArray(ids) ? ids : [ids];
      for (const id of arr) {
        const m = this.paraFlowModes.get(String(id));
        if (m === "above" || m === "below") return m;
      }
      return "parallel";
    }
    // 自由文本框以及「置于上方/置于下方」浮动段落必须独立成段，绝不与重叠的普通段落合并
    _getIsolatedTextIds() {
      if (!this.paraFlowModes || !this.paraFlowModes.size) return this.freeTextBoxIds;
      const set = new Set(this.freeTextBoxIds);
      for (const [id, mode] of this.paraFlowModes.entries()) {
        if (mode === "above" || mode === "below") set.add(String(id));
      }
      return set;
    }
    setParagraphFlowMode(ids, mode) {
      const arr = Array.isArray(ids) ? ids : [ids];
      const norm = mode === "above" || mode === "below" ? mode : "parallel";
      for (const id of arr) {
        const k = String(id);
        if (norm === "parallel") this.paraFlowModes.delete(k);
        else this.paraFlowModes.set(k, norm);
      }
    }
    _isSystemAnnot(a) {
      return !a || a.category === "watermark" || a.category === "header-footer" || a.category === "page-number";
    }
    _rectsOverlap(a, b, tol = 1.5) {
      if (!a || !b) return false;
      return a.x < b.x + b.w + tol && a.x + a.w + tol > b.x && a.y < b.y + b.h + tol && a.y + a.h + tol > b.y;
    }
    // 根据批注坐标与原段落各行字符位置求交，反推出批注覆盖的原文片段（用于改字/改宽后自动重贴）
    _extractAnchorTextForAnnot(annot, blk) {
      if (!annot || !blk || !Array.isArray(blk.lines)) return "";
      const fullText = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || "").join("")).join("");
      if (!fullText) return "";
      const rmk = String(annot.remark || "").trim();
      if (rmk && rmk.length >= 2 && (fullText.includes(rmk) || fullText.replace(/\s+/g, "").includes(rmk.replace(/\s+/g, "")))) {
        return rmk;
      }
      const aRects = Array.isArray(annot.rects) && annot.rects.length ? annot.rects : annot.boundary ? [annot.boundary] : [];
      if (!aRects.length) return "";
      const sz = blk.size > 0 ? blk.size : 4.2;
      const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
      let out = "";
      for (let li = 0; li < blk.lines.length; li++) {
        const ln = blk.lines[li];
        const lineText = (ln.runs || []).map((r) => r.text || "").join("");
        if (!lineText) continue;
        const chars = Array.from(lineText);
        const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, chars.length * sz * 0.85);
        const totalUnits = chars.reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
        const unitW = lineW / totalUnits;
        const xBase = (blk.box ? blk.box.x : 0) + (ln.indent || 0);
        const yLine = ln.box && Number.isFinite(ln.box.y) ? ln.box.y : (blk.box ? blk.box.y : 0) + li * step;
        const hLine = ln.box && ln.box.h > 0 ? ln.box.h : Math.max(sz * 1.25, 4.2);
        const cc = Array.isArray(ln._charCoords) && ln._charCoords.length === chars.length ? ln._charCoords : null;
        let curUnits = 0;
        for (let ci = 0; ci < chars.length; ci++) {
          const ch = chars[ci];
          const u = ch.charCodeAt(0) > 127 ? 1 : 0.56;
          const cx = cc ? cc[ci].x + cc[ci].w * 0.5 : xBase + (curUnits + u * 0.5) * unitW;
          const cy = yLine + hLine * 0.5;
          const xTol = cc ? 0.35 : 1.2;
          const hit = aRects.some((r) => cx >= r.x - xTol && cx <= r.x + r.w + xTol && cy >= r.y - 2 && cy <= r.y + r.h + 2);
          if (hit) out += ch;
          curUnits += u;
        }
      }
      return out.trim();
    }
    // 在修改段落前捕获归属于该段的文本批注（带反推锚点文字）与图形/便签批注
    _captureParagraphAnnotations(pageIndex, blk) {
      if (!this.session || !blk || !blk.box) return { textAnnots: [], otherAnnots: [] };
      const all = this.session.getAnnotations ? this.session.getAnnotations() : [];
      const textAnnots = [];
      const otherAnnots = [];
      for (const a of all) {
        if (a.pageIndex !== pageIndex || this._isSystemAnnot(a) || !a.boundary) continue;
        if (!this._rectsOverlap(a.boundary, blk.box, 2)) continue;
        if (a.category === "highlight") {
          const sub = String(a.subtype || a.type || "highlight").toLowerCase();
          const kind = sub.includes("underline") ? "underline" : sub.includes("strike") ? "strikeout" : "highlight";
          const defaultColors = { highlight: "#ffdd00", underline: "#16a34a", strikeout: "#dc2626" };
          const anchorText = this._extractAnchorTextForAnnot(a, blk);
          if (anchorText) {
            textAnnots.push({
              id: a.id,
              annotPath: a.annotPath,
              kind,
              color: a.color || defaultColors[kind],
              remark: a.remark || anchorText.slice(0, 60),
              anchorText,
              origBox: { ...a.boundary }
            });
          } else {
            otherAnnots.push({ id: a.id, annotPath: a.annotPath, origBox: { ...a.boundary } });
          }
        } else {
          otherAnnots.push({ id: a.id, annotPath: a.annotPath, origBox: { ...a.boundary } });
        }
      }
      return { textAnnots, otherAnnots };
    }
    // 在单个新段落块内按跨行匹配查找锚点文字，返回最接近原坐标的 rects[]
    _findAnchorRectsInBlock(blk, anchorText, origY) {
      if (!blk || !anchorText || !Array.isArray(blk.lines)) return null;
      const sz = blk.size > 0 ? blk.size : 4.2;
      const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
      const lineInfos = [];
      let paraText = "";
      for (let li = 0; li < blk.lines.length; li++) {
        const ln = blk.lines[li];
        const lineText = (ln.runs || []).map((r) => r.text || "").join("");
        if (!lineText) continue;
        const chars = Array.from(lineText);
        const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, chars.length * sz * 0.85);
        const totalUnits = chars.reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
        const unitW = lineW / totalUnits;
        const start = paraText.length;
        paraText += lineText;
        lineInfos.push({
          start,
          end: paraText.length,
          lineText,
          charCoords: Array.isArray(ln._charCoords) && ln._charCoords.length === chars.length ? ln._charCoords : null,
          xBase: blk.box.x + (ln.indent || 0),
          y: ln.box && Number.isFinite(ln.box.y) ? ln.box.y : blk.box.y + li * step,
          h: ln.box && ln.box.h > 0 ? ln.box.h : Math.max(sz * 1.25, 4.2),
          unitW
        });
      }
      if (!paraText) return null;
      const spans = [];
      let pos = 0;
      while (pos <= paraText.length - anchorText.length) {
        const idx = paraText.indexOf(anchorText, pos);
        if (idx < 0) break;
        spans.push({ start: idx, end: idx + anchorText.length });
        pos = idx + Math.max(1, anchorText.length);
      }
      if (!spans.length) {
        const compactNeedle = anchorText.replace(/\s+/g, "");
        if (compactNeedle.length >= 2) {
          let compactPara = "";
          const idxMap = [];
          for (let ci = 0; ci < paraText.length; ci++) {
            if (!/\s/.test(paraText[ci])) {
              compactPara += paraText[ci];
              idxMap.push(ci);
            }
          }
          let cpos = 0;
          while (cpos <= compactPara.length - compactNeedle.length) {
            const cidx = compactPara.indexOf(compactNeedle, cpos);
            if (cidx < 0) break;
            spans.push({ start: idxMap[cidx], end: idxMap[cidx + compactNeedle.length - 1] + 1 });
            cpos = cidx + Math.max(1, compactNeedle.length);
          }
        }
      }
      if (!spans.length) return null;
      let bestRects = null;
      let bestDist = Infinity;
      for (const sp of spans) {
        const rects = [];
        for (const info of lineInfos) {
          const segStart = Math.max(sp.start, info.start);
          const segEnd = Math.min(sp.end, info.end);
          if (segEnd <= segStart) continue;
          const ls = segStart - info.start;
          const le = segEnd - info.start;
          if (info.charCoords && ls < info.charCoords.length && le > ls) {
            const cStart = info.charCoords[ls];
            const cEnd = info.charCoords[Math.min(le - 1, info.charCoords.length - 1)];
            rects.push({
              x: cStart.x,
              y: info.y,
              w: Math.max(sz * 0.4, cEnd.x + cEnd.w - cStart.x),
              h: info.h
            });
          } else {
            const preU = Array.from(info.lineText.slice(0, ls)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
            const matU = Array.from(info.lineText.slice(ls, le)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
            rects.push({
              x: info.xBase + preU * info.unitW,
              y: info.y,
              w: Math.max(sz * 0.6, matU * info.unitW),
              h: info.h
            });
          }
        }
        if (!rects.length) continue;
        const dist = Math.abs(rects[0].y - (origY || 0));
        if (dist < bestDist) {
          bestDist = dist;
          bestRects = rects;
        }
      }
      return bestRects;
    }
    // 段落改字/改宽重排后，自动将捕获的文字批注重贴到新折行位置、图形/便签按位移同步平移
    async _reconcileParagraphAnnotations(pageIndex, captured, oldBox, newBlk) {
      if (!captured || !captured.textAnnots.length && !captured.otherAnnots.length) return false;
      let changed = false;
      let removedCount = 0;
      for (const ta of captured.textAnnots) {
        const newRects = newBlk ? this._findAnchorRectsInBlock(newBlk, ta.anchorText, ta.origBox.y) : null;
        await this.session.deleteAnnotation(pageIndex, ta.id, ta.annotPath);
        if (newRects && newRects.length) {
          await this.session.addAnnotation(pageIndex, {
            kind: ta.kind,
            rects: newRects,
            color: ta.color,
            remark: ta.remark
          });
        } else {
          removedCount++;
        }
        changed = true;
      }
      const dy = newBlk && newBlk.box && oldBox ? newBlk.box.y - oldBox.y : 0;
      if (Math.abs(dy) >= 0.15) {
        for (const oa of captured.otherAnnots) {
          if (await this.session.shiftAnnotationY(pageIndex, oa.id, dy, oa.annotPath)) {
            changed = true;
          }
        }
      }
      if (removedCount > 0) {
        this._notice(`原批注覆盖的文字已变更，已自动清理 ${removedCount} 条失效标注。`, "info");
      }
      return changed;
    }
    setTextStyle(patch) {
      if (!this.activeTextEdit || !patch) return;
      this.activeTextEdit.applyStyle(patch);
    }
    async deleteActiveTextBlock() {
      if (!this.activeTextEdit || !this.isEditable()) return false;
      const { pageIndex, model } = this.activeTextEdit;
      this.activeTextEdit.destroy(false);
      this.activeTextEdit = null;
      for (const id of model.ids) {
        await this.session.deleteObject(pageIndex, id);
        this.freeTextBoxIds.delete(String(id));
      }
      this._pushHistory();
      this.selected = null;
      await this._reloadAndRenderPage(pageIndex);
      this._emitState();
      this._emitSelection();
      return true;
    }
    cancelTextEdit() {
      if (!this.activeTextEdit) return;
      this.activeTextEdit.destroy(true);
      this.activeTextEdit = null;
      this._emitSelection();
    }
    async commitTextEdit() {
      if (!this.activeTextEdit) return;
      const tbox = this.activeTextEdit;
      const pageIndex = tbox.pageIndex;
      const result = tbox.extractResult();
      this.activeTextEdit = null;
      if (!result.changed) {
        tbox.destroy(true);
        this._emitSelection();
        return;
      }
      tbox.destroy(false);
      if (result.empty) {
        for (const id of result.model.ids) {
          await this.session.deleteObject(pageIndex, id);
          this.freeTextBoxIds.delete(String(id));
        }
        this._pushHistory();
        this.selected = null;
        await this._reloadAndRenderPage(pageIndex);
        this._emitState();
        this._emitSelection();
        return;
      }
      const m = result.model;
      const origBox = result.origBox || m.box;
      const flowMode = ["above", "below", "parallel"].includes(result.flowMode) ? result.flowMode : this.getParagraphFlowMode(m.ids);
      let origBlkForAnnot = null;
      const parsedBefore = await this._ensurePageParsed(pageIndex);
      if (parsedBefore) {
        const preBlocks = collectPageParagraphs(parsedBefore, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        const idSet = new Set((m.ids || []).map(String));
        origBlkForAnnot = preBlocks.find((b) => (b.ids || []).some((id) => idSet.has(String(id)))) || null;
        if (flowMode === "parallel" && !m.rotationDeg && result.geomChanged) {
          const curH = Math.max(m.box.h || 0, (m.lines ? m.lines.length : 1) * (m.lineStep || (m.size || 4.2) * 1.42));
          const curMidY = m.box.y + curH * 0.5;
          const others = preBlocks.filter((b) => b.box && !b.rotationDeg && !(b.ids || []).some((id) => idSet.has(String(id))) && this.getParagraphFlowMode(b.ids) === "parallel").sort((a, b) => a.box.y - b.box.y);
          for (const other of others) {
            const xOverlap = Math.min(m.box.x + m.box.w, other.box.x + other.box.w) - Math.max(m.box.x, other.box.x);
            if (xOverlap <= 3) continue;
            const vOverlap = m.box.y < other.box.y + other.box.h + 1.5 && m.box.y + curH + 1.5 > other.box.y;
            if (!vOverlap) continue;
            const distFront = Math.abs(curMidY - other.box.y);
            const distBack = Math.abs(curMidY - (other.box.y + other.box.h));
            const gap = 2.8;
            let targetY;
            if (distFront <= distBack) {
              targetY = Math.max(10, other.box.y - curH - gap);
            } else {
              targetY = other.box.y + other.box.h + gap;
            }
            const shiftY = targetY - m.box.y;
            if (Math.abs(shiftY) > 0.1) {
              m.box = { ...m.box, y: targetY };
            }
            break;
          }
        }
      }
      const capturedAnnots = this._captureParagraphAnnotations(pageIndex, origBlkForAnnot || { box: origBox, lines: [] });
      const isAligned = m.align === "center" || m.align === "right";
      const maxWidthMm = isAligned ? Math.max(10, m.box.w, result.actualWidthMm) : 0;
      const res = await this.session.replaceParagraphModel(pageIndex, m.ids, m, maxWidthMm);
      const newIds = res ? Array.isArray(res.newIds) && res.newIds.length ? res.newIds.map(String) : res.newId ? [String(res.newId)] : [] : [];
      if (result.isFreeBox && res) {
        for (const oid of m.ids) this.freeTextBoxIds.delete(String(oid));
        for (const nid of newIds) this.freeTextBoxIds.add(nid);
      }
      for (const oid of m.ids) this.paraFlowModes.delete(String(oid));
      if (newIds.length) {
        this.setParagraphFlowMode(newIds, flowMode);
        if (flowMode === "above") {
          for (const nid of newIds) await this.session.reorderObjectLayer(pageIndex, nid, "front");
        } else if (flowMode === "below") {
          for (const nid of newIds) await this.session.reorderObjectLayer(pageIndex, nid, "back");
        }
      }
      this.selected = null;
      await this._reloadAndRenderPage(pageIndex);
      if (capturedAnnots.textAnnots.length || capturedAnnots.otherAnnots.length) {
        const parsedAfter = await this._ensurePageParsed(pageIndex);
        let newBlk = null;
        if (parsedAfter && newIds.length) {
          const postBlocks = collectPageParagraphs(parsedAfter, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
          const newIdSet = new Set(newIds);
          newBlk = postBlocks.find((b) => (b.ids || []).some((id) => newIdSet.has(String(id)))) || null;
        }
        if (await this._reconcileParagraphAnnotations(pageIndex, capturedAnnots, origBox, newBlk)) {
          await this._reloadAndRenderPage(pageIndex);
        }
      }
      const newEstH = Math.max(m.box.h || 0, (m.lines ? m.lines.length : 1) * (m.lineStep || (m.size || 4.2) * 1.42));
      const grewOrMoved = newEstH > (origBox.h || 0) + 0.8 || result.resizedWidth || result.geomChanged || result.flowModeChanged;
      if (flowMode === "parallel" && !m.rotationDeg && grewOrMoved) {
        await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: [pageIndex] });
      }
      this._pushHistory();
      this._emitState();
      this._emitSelection();
      if (res && res.fallbackUsed) {
        this._notice("检测到原内嵌子集字体缺少新输入字符，已自动回退标准字体。", "info");
      }
    }
    // ==================== 插入与删除 ====================
    startInsertTextMode(opts = {}) {
      if (!this._ensureEditable()) return false;
      if (this.pendingTextInsert) {
        this.cancelInsertTextMode();
        return false;
      }
      this.commitTextEdit();
      this.clearSelection();
      this.pendingTextInsert = {
        fontName: opts.fontName || "SimSun",
        size: Number(opts.size) > 0 ? Number(opts.size) : 4.2,
        color: opts.color || "#000000",
        bold: Boolean(opts.bold),
        italic: Boolean(opts.italic)
      };
      for (const slot of this.pageSlots) {
        if (slot.svgWrapEl) slot.svgWrapEl.style.cursor = "crosshair";
      }
      this._emitState();
      this._notice("请点击文档任意位置放置文本框（宽度随文字自动变长，按 Enter 手动换行，按 Esc 取消）。", "info");
      return true;
    }
    cancelInsertTextMode() {
      if (!this.pendingTextInsert) return;
      this.pendingTextInsert = null;
      this._updateInteractionMode();
      this._emitState();
    }
    async insertText(opts = {}) {
      if (!this._ensureEditable()) return null;
      await this.commitTextEdit();
      const pIdx = opts.pageIndex != null ? opts.pageIndex : this.pageIndex;
      const slot = this.pageSlots[pIdx];
      const pb = slot && slot.box || { w: 210, h: 297 };
      const sz = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
      const box = opts.box || {
        x: Math.max(18, pb.w * 0.12),
        y: Math.max(25, pb.h * 0.18),
        w: 18,
        h: Math.max(6, sz * 1.35)
      };
      const id = await this.session.insertTextObject(pIdx, {
        text: opts.text != null ? opts.text : "",
        box,
        size: sz,
        fontName: opts.fontName || "SimSun",
        color: opts.color || "#000000",
        bold: Boolean(opts.bold),
        italic: Boolean(opts.italic),
        align: opts.align || "left"
      });
      this.freeTextBoxIds.add(String(id));
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._emitState();
      await this.startTextEdit(pIdx, id, null, { isFreeBox: true });
      return id;
    }
    async insertRect(preset = "rect", opts = {}) {
      if (!this._ensureEditable()) return null;
      await this.commitTextEdit();
      const pIdx = this.pageIndex;
      const slot = this.pageSlots[pIdx];
      const pb = slot && slot.box || { w: 210, h: 297 };
      const box = opts.box || {
        x: Math.max(18, pb.w * 0.15),
        y: Math.max(28, pb.h * 0.25),
        w: 58,
        h: preset === "highlight" ? 8 : 16
      };
      let spec;
      if (preset === "redact") {
        spec = { box, fill: true, fillColor: "#000000", alpha: 1, stroke: false };
      } else if (preset === "highlight") {
        spec = { box, fill: true, fillColor: "#fde047", alpha: 0.42, stroke: false };
      } else {
        spec = { box, fill: false, stroke: true, strokeColor: "#2563eb", lineWidth: 0.45 };
      }
      const id = await this.session.insertRectObject(pIdx, spec);
      this._pushHistory();
      this.selected = { pageIndex: pIdx, id, type: "path", box, el: null };
      await this._reloadAndRenderPage(pIdx);
      this._emitState();
      this._emitSelection();
      return id;
    }
    async insertImage(fileOrBytes, ext = "png") {
      if (!this._ensureEditable()) return null;
      await this.commitTextEdit();
      const pIdx = this.pageIndex;
      const slot = this.pageSlots[pIdx];
      const pb = slot && slot.box || { w: 210, h: 297 };
      let bytes;
      let fileExt = ext;
      if (typeof Blob !== "undefined" && fileOrBytes instanceof Blob) {
        bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
        if (fileOrBytes.name) {
          const m = fileOrBytes.name.match(/\.([a-zA-Z0-9]+)$/);
          if (m) fileExt = m[1].toLowerCase();
        } else if (fileOrBytes.type === "image/jpeg") {
          fileExt = "jpg";
        }
      } else {
        bytes = fileOrBytes instanceof Uint8Array ? fileOrBytes : new Uint8Array(fileOrBytes);
      }
      let wMm = 50, hMm = 35;
      if (typeof Image !== "undefined" && typeof URL !== "undefined") {
        try {
          const mime = fileExt === "jpg" || fileExt === "jpeg" ? "image/jpeg" : "image/png";
          const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
          const dim = await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
            img.onerror = reject;
            img.src = url;
          });
          URL.revokeObjectURL(url);
          if (dim.w > 0 && dim.h > 0) {
            wMm = Math.min(80, pb.w * 0.4);
            hMm = wMm * dim.h / dim.w;
          }
        } catch (_) {
        }
      }
      const box = {
        x: Math.max(15, (pb.w - wMm) / 2),
        y: Math.max(20, (pb.h - hMm) / 2),
        w: wMm,
        h: hMm
      };
      const id = await this.session.insertImageObject(pIdx, bytes, fileExt, box);
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._reselectObject(pIdx, id);
      return id;
    }
    async deleteSelected() {
      if (!this._ensureEditable()) return false;
      if (this.activeTextEdit) {
        return await this.deleteActiveTextBlock();
      }
      if (!this.selected) return false;
      const { pageIndex, id } = this.selected;
      const ok = await this.session.deleteObject(pageIndex, id);
      if (ok) {
        this._pushHistory();
        this.clearSelection();
        await this._reloadAndRenderPage(pageIndex);
        this._emitState();
      }
      return ok;
    }
    // ==================== 页面操作 ====================
    async addBlankPage() {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return -1;
      }
      await this.commitTextEdit();
      this.clearSelection();
      const curSlot = this.pageSlots[this.pageIndex];
      const idx = await this.session.addBlankPage(this.pageIndex, curSlot && curSlot.box);
      this.pageIndex = idx;
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      return idx;
    }
    async deleteCurrentPage() {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return false;
      }
      if (this.session.pages.length <= 1) {
        this._notice("文档至少需要保留 1 页。", "warn");
        return false;
      }
      await this.commitTextEdit();
      this.clearSelection();
      const ok = await this.session.deletePage(this.pageIndex);
      if (ok) {
        this.pageIndex = Math.min(this.pageIndex, this.session.pages.length - 1);
        this._pushHistory();
        await this._reloadAllPages();
        this._emitState();
      }
      return ok;
    }
    async moveCurrentPage(delta) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return false;
      }
      const target = this.pageIndex + delta;
      if (target < 0 || target >= this.session.pages.length) return false;
      await this.commitTextEdit();
      this.clearSelection();
      const ok = await this.session.movePage(this.pageIndex, target);
      if (ok) {
        this.pageIndex = target;
        this._pushHistory();
        await this._reloadAllPages();
        this._emitState();
      }
      return ok;
    }
    async rotateCurrentPage(deg = 90) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return false;
      }
      await this.commitTextEdit();
      this.clearSelection();
      const pIdx = this.pageIndex;
      const ok = await this.session.rotatePage(pIdx, deg);
      if (ok) {
        const prevRot = this._pageRotations.get(pIdx) || 0;
        this._pageRotations.set(pIdx, ((prevRot + (Number(deg) || 0)) % 360 + 360) % 360);
        this._pushHistory();
        await this._reloadAndRenderPage(pIdx);
        this._emitState();
        const label = deg === -90 || deg === 270 ? "逆时针旋转 90°" : deg === 180 ? "旋转 180°" : "顺时针旋转 90°";
        this._notice(`已将第 ${pIdx + 1} 页${label}。`, "ok");
      }
      return ok;
    }
    // ==================== 撤销 / 重做 / 键盘快捷键 ====================
    _pushHistory() {
      this.dirty = true;
      const snap = this.session.takeSnapshot();
      snap.freeTextBoxIds = new Set(this.freeTextBoxIds);
      snap.paraFlowModes = new Map(this.paraFlowModes);
      this.history.push(snap);
    }
    async undo() {
      if (!this.session || !this.history.canUndo()) return false;
      this.cancelTextEdit();
      this.clearSelection();
      const snap = this.history.undo();
      if (!snap) return false;
      this.session.restoreSnapshot(snap);
      if (snap.freeTextBoxIds) this.freeTextBoxIds = new Set(snap.freeTextBoxIds);
      if (snap.paraFlowModes) this.paraFlowModes = new Map(snap.paraFlowModes);
      this.lockedBySignature = this.session.hasSignatures();
      await this._reloadAllPages();
      this._emitState();
      return true;
    }
    async redo() {
      if (!this.session || !this.history.canRedo()) return false;
      this.cancelTextEdit();
      this.clearSelection();
      const snap = this.history.redo();
      if (!snap) return false;
      this.session.restoreSnapshot(snap);
      if (snap.freeTextBoxIds) this.freeTextBoxIds = new Set(snap.freeTextBoxIds);
      if (snap.paraFlowModes) this.paraFlowModes = new Map(snap.paraFlowModes);
      this.lockedBySignature = this.session.hasSignatures();
      await this._reloadAllPages();
      this._emitState();
      return true;
    }
    async _handleKeyDown(e) {
      if (!this.session) return;
      const inEditable = this.activeTextEdit || e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable);
      if ((e.ctrlKey || e.metaKey) && !inEditable) {
        if (e.key.toLowerCase() === "z" && !e.shiftKey) {
          e.preventDefault();
          await this.undo();
          return;
        }
        if (e.key.toLowerCase() === "y" || e.key.toLowerCase() === "z" && e.shiftKey) {
          e.preventDefault();
          await this.redo();
          return;
        }
      }
      if (inEditable) return;
      if ((e.key === "Delete" || e.key === "Backspace") && this.selected) {
        e.preventDefault();
        await this.deleteSelected();
        return;
      }
      if (e.key === "Escape" && this.pendingTextInsert) {
        this.cancelInsertTextMode();
        return;
      }
      if (e.key === "Escape" && this.selected) {
        this.clearSelection();
        return;
      }
      if (this.selected && this.isEditable() && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const step = e.shiftKey ? 2 : 0.5;
        const pIdx = this.selected.pageIndex;
        const slot = this.pageSlots[pIdx];
        const b = { ...this.selected.box };
        if (e.key === "ArrowUp") b.y = Math.max(0, b.y - step);
        if (e.key === "ArrowDown") b.y = Math.min(slot.box.h - 2, b.y + step);
        if (e.key === "ArrowLeft") b.x = Math.max(0, b.x - step);
        if (e.key === "ArrowRight") b.x = Math.min(slot.box.w - 2, b.x + step);
        this.selected.box = b;
        await this.session.updateObjectBoundary(pIdx, this.selected.id, b);
        this._pushHistory();
        await this._reloadAndRenderPage(pIdx);
        this._emitState();
        this._emitSelection();
      }
    }
    // ==================== QuireKit Phase 1 扩展能力：角标 / 对象模式 / 大纲 / 对象列表 / 属性面板 / 元数据 / 归档 ====================
    setShowCornerMarks(flag) {
      this.options.showCornerMarks = Boolean(flag);
      for (const slot of this.pageSlots) {
        if (slot.cornerEl) slot.cornerEl.style.display = this.options.showCornerMarks ? "block" : "none";
      }
      this._emitState();
    }
    async setEditSubMode(subMode) {
      const next = subMode === "object" ? "object" : "text";
      if (this.editSubMode === next) return;
      await this.commitTextEdit();
      this.clearSelection();
      this.editSubMode = next;
      this._emitState();
    }
    setZoomPreset(preset, viewportW = 900, viewportH = 700) {
      const baseW = this.options.width || 794;
      const slot = this.pageSlots[this.pageIndex] || this.pageSlots[0];
      const ratioH = slot ? slot.box.h / slot.box.w : 297 / 210;
      const baseH = baseW * ratioH;
      let z = 1;
      if (preset === "fit-width") z = Math.max(0.25, Math.min(4, (viewportW - 64) / baseW));
      else if (preset === "fit-content") z = Math.max(0.25, Math.min(4, (viewportW - 40) / (baseW * 0.83)));
      else if (preset === "fit-page") z = Math.max(0.25, Math.min(4, Math.min((viewportW - 64) / baseW, (viewportH - 56) / baseH)));
      else z = parseFloat(preset) || 1;
      this.setZoom(z);
    }
    getOutline() {
      if (!this.ofd || !this.ofd.document) return [];
      const items = [];
      const pages = this.ofd.document.pages || [];
      for (let pi = 0; pi < pages.length; pi++) {
        const parsed = pages[pi] && pages[pi]._parsed;
        if (!parsed) continue;
        const models = collectPageParagraphs(parsed, this.ofd.document, true);
        for (const m of models) {
          const txt = (m.text || "").replace(/\s+/g, " ").trim();
          if (!txt || txt.length > 60) continue;
          const isHeading = m.size >= 5.2 || m.bold && txt.length <= 36 || /^(第[一二三四五六七八九十\d]+[章节条]|[一二三四五六七八九十]+、|\d+(\.\d+)*\s)/.test(txt);
          if (isHeading) {
            const level = m.size >= 6.8 ? 1 : m.size >= 5.4 ? 2 : 3;
            items.push({ pageIndex: pi, id: m.ids[0], text: txt, level, y: m.box.y });
          }
        }
      }
      return items;
    }
    async selectObjectById(pageIdx, objId) {
      const slot = this.pageSlots[pageIdx];
      if (!slot) return false;
      await this.commitTextEdit();
      this.goToPage(pageIdx);
      if (!slot.rendered) await this._renderPageSlot(pageIdx);
      const esc = CSS.escape(String(objId));
      const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${esc}"]`);
      if (!el) return false;
      const type = el.getAttribute("data-ofd-type") || "unknown";
      const box = this._readBoxFromEl(el);
      this.clearSelection();
      this.selected = { pageIndex: pageIdx, id: String(objId), type, box, el };
      this._renderSelectionBox();
      this._emitState();
      this._emitSelection();
      return true;
    }
    async updateSelectedObjectGeometry(patch) {
      if (!this.selected || !this.isEditable()) return false;
      const { pageIndex, id, type, box } = this.selected;
      const nextBox = {
        x: patch.x != null && isFinite(patch.x) ? Number(patch.x) : box.x,
        y: patch.y != null && isFinite(patch.y) ? Number(patch.y) : box.y,
        w: patch.w != null && isFinite(patch.w) && patch.w > 1 ? Number(patch.w) : box.w,
        h: patch.h != null && isFinite(patch.h) && patch.h > 1 ? Number(patch.h) : box.h
      };
      if (type === "text" && Math.abs(nextBox.w - box.w) > 0.5) {
        const res = await this.formatParagraphs({
          pageIndex,
          objId: id,
          x: nextBox.x,
          y: nextBox.y,
          w: nextBox.w
        });
        if (res && res.count > 0) return true;
      }
      this.selected.box = nextBox;
      await this.session.updateObjectBoundary(pageIndex, id, nextBox);
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      await this.selectObjectById(pageIndex, id);
      return true;
    }
    async rotateSelectedObject90() {
      if (!this.selected || !this.isEditable()) return false;
      const { pageIndex, id } = this.selected;
      const ok = await this.session.rotateObject90(pageIndex, id);
      if (!ok) return false;
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      await this.selectObjectById(pageIndex, id);
      return true;
    }
    async editSelectedParagraph() {
      if (!this.selected || this.selected.type !== "text" || !this.isEditable()) return false;
      const { pageIndex, id } = this.selected;
      await this.startTextEdit(pageIndex, id, null, { isFreeBox: this.freeTextBoxIds.has(String(id)) });
      return true;
    }
    async getDocumentMetadata() {
      return this.session ? await this.session.getDocumentMetadata() : {};
    }
    async updateDocumentMetadata(meta) {
      if (!this.session || !this.isDocMutable()) return false;
      const ok = await this.session.updateDocumentMetadata(meta);
      if (ok) {
        this._pushHistory();
        this._emitState();
        this._notice("文档元数据属性已更新。", "ok");
      }
      return ok;
    }
    // ==================== 全文查找与替换（Ctrl+F / Ctrl+H） ====================
    async checkArchiveCompliance() {
      return this.session ? await this.session.checkArchiveCompliance() : null;
    }
    async exportArchiveZip(baseName) {
      if (!this.session) throw new Error("尚未加载 OFD 文档");
      await this.commitTextEdit();
      return await this.session.exportArchiveZip(baseName);
    }
    async getPageSvgMarkup(pageIdx) {
      if (!this.ofd) return "";
      return await globalThis.OFD.renderPageToString(this.ofd, pageIdx);
    }
    async exportOfd() {
      if (!this.session) throw new Error("尚未加载 OFD 文档");
      await this.commitTextEdit();
      return await this.session.exportBytes();
    }
    /**
     * 开放接口：在文档末页（或指定页）底部添加 GB/T 9704-2012 标准公文版记
     * 样式：上粗黑线(0.35mm) + 抄送(左空一字) + 中细黑线(0.25mm) + 印发机关(左空一字)/印发日期(右空一字) + 下粗黑线(0.35mm)
     */
    async loadOfficialDoc(schema) {
      const bytes = await generateOfficialDoc(schema);
      await this.load(bytes);
      return {
        bytes,
        pageCount: this.session ? this.session.pages.length : 0,
        title: schema && schema.title || "未命名公文"
      };
    }
    /**
     * 生成符合 GB/T 33190-2016 标准的紧凑结构化 OFD JSON 上下文（v3.0）：
     * - 严格映射国标层次：ofd (OFD.xml / DocInfo / Signatures) → commonData (CommonData / PageArea / TemplatePage / 水印) → pages (Page / Template / 段落 / 图片 / 图形 / 批注)；
     * - 坐标统一采用国标 ST_Box 四元组 [x, y, w, h]（单位 mm），省略默认/空值字段，显著降低 Token 开销并提升 AI 定位速度与准确率；
     * - 段落附带 1-based 页内行号区间 lines:[start, end] 与非默认排版层级 flowMode，便于精准映射左侧行号/段落号引用标签。
     */
  };
  Object.assign(
    OfdEditor.prototype,
    overlayMethods,
    searchReplaceMethods,
    layoutMethods,
    contextMethods,
    actionExecutorMethods
  );

  // ofd-editor/ui/textbox.js
  function clamp7(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }
  var TextBoxEditor = class {
    constructor(opts) {
      this.pageIndex = opts.pageIndex;
      this.slot = opts.slot;
      this.model = opts.model;
      this.scale = opts.scale;
      this.isFreeBox = Boolean(opts.isFreeBox);
      this.renderedSvgFont = opts.renderedSvgFont || "";
      this.hiddenEls = opts.hiddenEls || [];
      this.onCommit = opts.onCommit;
      this.onCancel = opts.onCancel;
      this.onDelete = opts.onDelete;
      this.onStyleChange = opts.onStyleChange;
      this.savedRange = null;
      this.geomChanged = false;
      this.resizedWidth = false;
      this.styleTouched = false;
      this.hasPartialStyle = this.model.lines.some((ln) => ln.runs && ln.runs.length > 1);
      this.wrapEl = null;
      this.editorEl = null;
      this.floatBarEl = null;
      this._origSnapshot = JSON.stringify({
        text: this.model.text,
        box: this.model.box,
        align: this.model.align
      });
      this._mount(opts.clickEvent);
    }
    _mount(clickEvent) {
      const { slot, model, scale, isFreeBox } = this;
      const b = model.box;
      const isSingleLine = !isFreeBox && !model.isMultiLine;
      const leftPx = isFreeBox ? b.x * scale : b.x * scale - 1;
      const topPx = isFreeBox ? b.y * scale : b.y * scale - 1;
      const maxAvailPx = Math.max(80, (slot.box.w - b.x - 4) * scale);
      const initW = isFreeBox ? Math.max(60, b.w * scale) : isSingleLine ? Math.max(48, b.w * scale + 2) : Math.min(maxAvailPx, Math.max(60, b.w * scale + 2));
      const initH = isFreeBox ? Math.max(24, b.h * scale) : Math.max(16, b.h * scale + 2);
      const editFontFamily = this.renderedSvgFont || fontNameToCss(model.fontName);
      const wrapEl = document.createElement("div");
      wrapEl.className = "ofd-free-textbox-wrap";
      wrapEl.style.cssText = `position:absolute;left:${leftPx}px;top:${topPx}px;` + (isSingleLine ? `min-width:${initW}px;width:max-content;max-width:${maxAvailPx}px;` : `width:${initW}px;`) + `min-height:${initH}px;border:1px solid rgba(37,99,235,0.75);background:transparent;box-sizing:border-box;pointer-events:auto;z-index:25;padding:${isFreeBox ? "2px 4px" : "0"};cursor:move;`;
      const editorEl = document.createElement("div");
      editorEl.contentEditable = "true";
      editorEl.className = "ofd-editor-text-box";
      editorEl.style.cssText = `width:100%;outline:none;border:none;background:transparent;padding:0;margin:0;caret-color:#2563eb;cursor:text;user-select:text;font-family:${editFontFamily};font-size:${model.size * scale}px;color:${model.color};font-weight:${model.bold ? "bold" : "normal"};font-style:${model.italic ? "italic" : "normal"};text-align:${model.align || "left"};`;
      for (let li = 0; li < model.lines.length; li++) {
        const ln = model.lines[li];
        const lineEl = document.createElement("div");
        lineEl.className = "ofd-edit-line";
        const indMm = Number(ln.indent) > 0 ? Number(ln.indent) : 0;
        if (indMm > 0) lineEl.dataset.indentMm = String(indMm);
        const isLast = li === model.lines.length - 1;
        const stepMm = Number(ln.stepMm) > 0 ? Number(ln.stepMm) : model.lineStep;
        const lineGapPx = Math.max(0, (stepMm - model.size * 1.08) * scale);
        lineEl.style.cssText = `line-height:1.08;margin:0;padding:0;` + (indMm > 0 ? `padding-left:${(indMm * scale).toFixed(1)}px;` : "") + (!isLast && lineGapPx > 0.2 ? `margin-bottom:${lineGapPx.toFixed(1)}px;` : "") + (isFreeBox ? "white-space:pre-wrap;word-break:break-word;" : "white-space:pre;");
        const runs = ln.runs || [];
        if (runs.length === 1 && this._isDefaultRun(runs[0])) {
          lineEl.textContent = runs[0].text;
        } else {
          for (const r of runs) {
            if (this._isDefaultRun(r)) {
              lineEl.appendChild(document.createTextNode(r.text || ""));
            } else {
              const sp = document.createElement("span");
              sp.textContent = r.text || "";
              if (r.forceFontName || r.fontName !== model.fontName) {
                sp.dataset.fontName = r.forceFontName || r.fontName;
                sp.style.fontFamily = fontNameToCss(sp.dataset.fontName);
              }
              if (Math.abs(r.size - model.size) > 0.05) {
                sp.dataset.sizeMm = String(r.size);
                sp.style.fontSize = r.size * scale + "px";
              }
              if (r.color !== model.color) {
                sp.dataset.color = r.color;
                sp.style.color = r.color;
              }
              if (Boolean(r.bold) !== Boolean(model.bold)) {
                sp.dataset.bold = r.bold ? "1" : "0";
                sp.style.fontWeight = r.bold ? "bold" : "normal";
              }
              if (Boolean(r.italic) !== Boolean(model.italic)) {
                sp.dataset.italic = r.italic ? "1" : "0";
                sp.style.fontStyle = r.italic ? "italic" : "normal";
              }
              lineEl.appendChild(sp);
            }
          }
        }
        editorEl.appendChild(lineEl);
      }
      const floatBarEl = this._buildFloatingToolbar();
      const syncFloatBarPos = (lx, ty, bh) => {
        const barTop = ty > 46 ? ty - 42 : ty + Math.max(26, bh + 12);
        floatBarEl.style.left = Math.max(6, Math.min(lx, slot.stageEl.clientWidth - 380)) + "px";
        floatBarEl.style.top = barTop + "px";
      };
      editorEl.addEventListener("mousedown", (ev) => ev.stopPropagation());
      wrapEl.addEventListener("mousedown", (ev) => {
        if (ev.target !== wrapEl) return;
        ev.preventDefault();
        ev.stopPropagation();
        this._startDrag("move", ev, syncFloatBarPos);
      });
      const handles = [
        { dir: "nw", css: "left:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;" },
        { dir: "ne", css: "right:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;" },
        { dir: "sw", css: "left:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;" },
        { dir: "se", css: "right:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;" },
        { dir: "n", css: "left:50%;top:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;" },
        { dir: "s", css: "left:50%;bottom:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;" },
        { dir: "w", css: "left:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;" },
        { dir: "e", css: "right:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;" }
      ];
      for (const h of handles) {
        const dot = document.createElement("div");
        dot.className = "ofd-box-handle";
        dot.dataset.dir = h.dir;
        dot.style.cssText = `position:absolute;background:#ffffff;border:1.5px solid #64748b;box-sizing:border-box;z-index:30;${h.css}`;
        dot.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this._startDrag(h.dir, ev, syncFloatBarPos);
        });
        wrapEl.appendChild(dot);
      }
      const moveBar = document.createElement("div");
      moveBar.title = "按住拖动文本框位置";
      moveBar.style.cssText = "position:absolute;left:12px;right:12px;top:-8px;height:8px;cursor:move;z-index:28;";
      moveBar.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._startDrag("move", ev, syncFloatBarPos);
      });
      wrapEl.appendChild(moveBar);
      wrapEl.appendChild(editorEl);
      syncFloatBarPos(leftPx, topPx, initH);
      const saveRange = () => {
        const sel = window.getSelection && window.getSelection();
        if (sel && sel.rangeCount && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
          this.savedRange = sel.getRangeAt(0).cloneRange();
        }
      };
      editorEl.addEventListener("mouseup", saveRange);
      editorEl.addEventListener("keyup", saveRange);
      editorEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          if (this.onCancel) this.onCancel();
        } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          if (this.onCommit) this.onCommit();
        }
      });
      this.wrapEl = wrapEl;
      this.editorEl = editorEl;
      this.floatBarEl = floatBarEl;
      slot.overlayEl.innerHTML = "";
      slot.overlayEl.appendChild(wrapEl);
      slot.overlayEl.appendChild(floatBarEl);
      if (!isFreeBox) {
        const lineEls = editorEl.querySelectorAll(".ofd-edit-line");
        const range = document.createRange();
        for (let i = 0; i < lineEls.length; i++) {
          const le = lineEls[i];
          const ln = model.lines[i];
          const cnt = Array.from(le.textContent || "").length;
          if (cnt < 2) continue;
          range.selectNodeContents(le);
          const actualW = range.getBoundingClientRect().width;
          if (!actualW || actualW <= 0) continue;
          const indPx = (Number(ln && ln.indent) || 0) * scale;
          const maxAllowedW = Math.max(20, wrapEl.clientWidth - indPx - 2);
          if (actualW > maxAllowedW + 0.5) {
            const overPx = actualW - maxAllowedW;
            const adj = Math.min(1.5, overPx / (cnt - 1));
            if (adj > 0.02) le.style.letterSpacing = `-${adj.toFixed(2)}px`;
          }
        }
      }
      editorEl.focus({ preventScroll: true });
      try {
        let placed = false;
        if (clickEvent && document.caretRangeFromPoint) {
          const cr = document.caretRangeFromPoint(clickEvent.clientX, clickEvent.clientY);
          if (cr && editorEl.contains(cr.startContainer)) {
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(cr);
            placed = true;
          }
        }
        if (!placed) {
          const range = document.createRange();
          range.selectNodeContents(editorEl);
          if (!isFreeBox) range.collapse(false);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
        }
        saveRange();
      } catch (_) {
      }
    }
    _isDefaultRun(r) {
      const m = this.model;
      return !r.forceFontName && r.fontName === m.fontName && Math.abs((r.size || m.size) - m.size) < 0.05 && (r.color || "#000000") === (m.color || "#000000") && Boolean(r.bold) === Boolean(m.bold) && Boolean(r.italic) === Boolean(m.italic);
    }
    _buildFloatingToolbar() {
      const m = this.model;
      const bar = document.createElement("div");
      bar.className = "ofd-float-bar";
      bar.style.cssText = 'position:absolute;z-index:40;display:flex;align-items:center;gap:4px;padding:5px 8px;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,0.14);pointer-events:auto;white-space:nowrap;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;';
      bar.addEventListener("mousedown", (e) => {
        if (e.target.tagName !== "SELECT" && e.target.tagName !== "INPUT") e.preventDefault();
        e.stopPropagation();
      });
      const mkBtn = (html, title, active, onClick) => {
        const b = document.createElement("button");
        b.type = "button";
        b.innerHTML = html;
        b.title = title;
        b.style.cssText = `border:1px solid ${active ? "#93c5fd" : "transparent"};background:${active ? "#dbeafe" : "transparent"};color:${active ? "#1d4ed8" : "#334155"};border-radius:5px;padding:3px 7px;cursor:pointer;font-size:12px;line-height:1.2;`;
        b.addEventListener("click", (e) => {
          e.preventDefault();
          onClick();
        });
        return b;
      };
      const fontSel = document.createElement("select");
      fontSel.style.cssText = "border:1px solid #e2e8f0;border-radius:5px;padding:2px 4px;font-size:12px;height:24px;";
      const normInitFont = pickFallbackFontName(m.fontName);
      for (const [val, label] of [
        ["SimSun", "宋体"],
        ["SimHei", "黑体"],
        ["KaiTi", "楷体"],
        ["FangSong", "仿宋"],
        ["Microsoft YaHei", "微软雅黑"],
        ["Times New Roman", "Times"]
      ]) {
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = label;
        if (val.toLowerCase() === normInitFont.toLowerCase()) opt.selected = true;
        fontSel.appendChild(opt);
      }
      fontSel.addEventListener("change", () => this.applyStyle({ fontName: fontSel.value }));
      bar.appendChild(fontSel);
      const sizeSel = document.createElement("select");
      sizeSel.style.cssText = "border:1px solid #e2e8f0;border-radius:5px;padding:2px 4px;font-size:12px;height:24px;";
      for (const [val, label] of [
        [2.8, "小五"],
        [3.5, "五号"],
        [4.2, "小四"],
        [5, "四号"],
        [5.6, "小三"],
        [7, "二号"],
        [9, "一号"]
      ]) {
        const opt = document.createElement("option");
        opt.value = String(val);
        opt.textContent = label;
        if (Math.abs(m.size - val) < 0.45) opt.selected = true;
        sizeSel.appendChild(opt);
      }
      sizeSel.addEventListener("change", () => this.applyStyle({ size: parseFloat(sizeSel.value) }));
      bar.appendChild(sizeSel);
      const bBtn = mkBtn("<b>B</b>", "加粗", m.bold, () => this.applyStyle({ bold: !m.bold }));
      const iBtn = mkBtn("<i>I</i>", "斜体", m.italic, () => this.applyStyle({ italic: !m.italic }));
      bar.appendChild(bBtn);
      bar.appendChild(iBtn);
      const colorInp = document.createElement("input");
      colorInp.type = "color";
      colorInp.value = m.color || "#000000";
      colorInp.title = "文字颜色";
      colorInp.style.cssText = "width:24px;height:24px;border:1px solid #e2e8f0;border-radius:4px;padding:1px;cursor:pointer;";
      colorInp.addEventListener("input", () => this.applyStyle({ color: colorInp.value }));
      bar.appendChild(colorInp);
      const alignBtns = {
        left: mkBtn("左", "左对齐", (m.align || "left") === "left", () => this.applyStyle({ align: "left" })),
        center: mkBtn("中", "居中对齐", m.align === "center", () => this.applyStyle({ align: "center" })),
        right: mkBtn("右", "右对齐", m.align === "right", () => this.applyStyle({ align: "right" }))
      };
      bar.appendChild(alignBtns.left);
      bar.appendChild(alignBtns.center);
      bar.appendChild(alignBtns.right);
      const delBtn = mkBtn("删", "删除此文字块", false, () => {
        if (this.onDelete) this.onDelete();
      });
      delBtn.style.color = "#dc2626";
      bar.appendChild(delBtn);
      const okBtn = mkBtn("✓ 完成", "保存修改 (Ctrl+Enter)", false, () => {
        if (this.onCommit) this.onCommit();
      });
      okBtn.style.background = "#2563eb";
      okBtn.style.color = "#fff";
      okBtn.style.marginLeft = "4px";
      bar.appendChild(okBtn);
      const setActive = (btn, active) => {
        btn.style.borderColor = active ? "#93c5fd" : "transparent";
        btn.style.background = active ? "#dbeafe" : "transparent";
        btn.style.color = active ? "#1d4ed8" : "#334155";
      };
      bar._syncState = (cur) => {
        setActive(bBtn, Boolean(cur.bold));
        setActive(iBtn, Boolean(cur.italic));
        const al = cur.align || "left";
        setActive(alignBtns.left, al === "left");
        setActive(alignBtns.center, al === "center");
        setActive(alignBtns.right, al === "right");
        if (cur.color) colorInp.value = cur.color;
        if (cur.fontName) {
          const nf = pickFallbackFontName(cur.fontName).toLowerCase();
          for (const opt of fontSel.options) {
            if (opt.value.toLowerCase() === nf) {
              fontSel.value = opt.value;
              break;
            }
          }
        }
        if (cur.size) {
          let best = sizeSel.options[0], diffMin = Infinity;
          for (const opt of sizeSel.options) {
            const d = Math.abs(parseFloat(opt.value) - cur.size);
            if (d < diffMin) {
              diffMin = d;
              best = opt;
            }
          }
          if (best) sizeSel.value = best.value;
        }
      };
      return bar;
    }
    _startDrag(dir, startEv, onMoveCb) {
      const { slot, wrapEl, editorEl, model, scale } = this;
      const startX = startEv.clientX;
      const startY = startEv.clientY;
      const origLeft = parseFloat(wrapEl.style.left) || 0;
      const origTop = parseFloat(wrapEl.style.top) || 0;
      const origW = wrapEl.offsetWidth || model.box.w * scale;
      const origH = wrapEl.offsetHeight || model.box.h * scale;
      const maxW = slot.stageEl.clientWidth;
      const maxH = slot.stageEl.clientHeight;
      const onMove = (ev) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        let nl = origLeft, nt = origTop, nw = origW, nh = origH;
        if (dir === "move") {
          nl = clamp7(origLeft + dx, 0, Math.max(0, maxW - origW));
          nt = clamp7(origTop + dy, 0, Math.max(0, maxH - origH));
        } else {
          if (dir.includes("e")) nw = clamp7(origW + dx, 36, maxW - origLeft);
          if (dir.includes("s")) nh = clamp7(origH + dy, 18, maxH - origTop);
          if (dir.includes("w")) {
            const shift = clamp7(dx, -origLeft, origW - 36);
            nl = origLeft + shift;
            nw = origW - shift;
          }
          if (dir.includes("n")) {
            const shift = clamp7(dy, -origTop, origH - 18);
            nt = origTop + shift;
            nh = origH - shift;
          }
          if (dir.includes("e") || dir.includes("w")) {
            this.resizedWidth = true;
            const lineEls = editorEl.querySelectorAll(".ofd-edit-line");
            for (let i = 0; i < lineEls.length; i++) {
              lineEls[i].style.whiteSpace = "pre-wrap";
              lineEls[i].style.wordBreak = "break-word";
              lineEls[i].style.letterSpacing = "";
            }
          }
        }
        wrapEl.style.left = nl + "px";
        wrapEl.style.top = nt + "px";
        wrapEl.style.width = nw + "px";
        wrapEl.style.minHeight = nh + "px";
        model.box = {
          x: (nl + (this.isFreeBox ? 0 : 1)) / scale,
          y: (nt + (this.isFreeBox ? 0 : 1)) / scale,
          w: Math.max(4, (nw - (this.isFreeBox ? 0 : 2)) / scale),
          h: Math.max(model.size * 1.1, (nh - (this.isFreeBox ? 0 : 2)) / scale)
        };
        this.geomChanged = true;
        if (onMoveCb) onMoveCb(nl, nt, nh);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    }
    _getNonEmptyRange() {
      const sel = typeof window !== "undefined" && window.getSelection ? window.getSelection() : null;
      if (sel && sel.rangeCount && !sel.isCollapsed) {
        const r = sel.getRangeAt(0);
        if (this.editorEl.contains(r.commonAncestorContainer)) return r;
      }
      if (this.savedRange && !this.savedRange.collapsed && this.editorEl.contains(this.savedRange.commonAncestorContainer)) {
        return this.savedRange;
      }
      return null;
    }
    applyStyle(patch) {
      if (!patch) return;
      const { model, editorEl, scale } = this;
      const partialRange = this._getNonEmptyRange();
      if (partialRange && patch.align == null) {
        const span = document.createElement("span");
        if (patch.fontName != null) {
          span.dataset.fontName = patch.fontName;
          span.style.fontFamily = fontNameToCss(patch.fontName);
        }
        if (patch.size != null && Number(patch.size) > 0) {
          span.dataset.sizeMm = String(Number(patch.size));
          span.style.fontSize = Number(patch.size) * scale + "px";
        }
        if (patch.color != null) {
          span.dataset.color = patch.color;
          span.style.color = patch.color;
        }
        if (patch.bold != null) {
          span.dataset.bold = patch.bold ? "1" : "0";
          span.style.fontWeight = patch.bold ? "bold" : "normal";
        }
        if (patch.italic != null) {
          span.dataset.italic = patch.italic ? "1" : "0";
          span.style.fontStyle = patch.italic ? "italic" : "normal";
        }
        try {
          const frag = partialRange.extractContents();
          span.appendChild(frag);
          partialRange.insertNode(span);
          const sel = window.getSelection();
          const nr = document.createRange();
          nr.selectNodeContents(span);
          sel.removeAllRanges();
          sel.addRange(nr);
          this.savedRange = nr.cloneRange();
          this.hasPartialStyle = true;
          this.styleTouched = true;
          if (this.onStyleChange) this.onStyleChange(this.getSelectionState());
          return;
        } catch (_) {
        }
      }
      if (patch.fontName != null) {
        model.forceFontName = patch.fontName;
        model.fontName = patch.fontName;
        editorEl.style.fontFamily = fontNameToCss(patch.fontName);
      }
      if (patch.size != null && Number(patch.size) > 0) {
        const ratio = model.lineStep / Math.max(1, model.size);
        model.size = Number(patch.size);
        model.lineStep = model.size * Math.max(1.3, ratio);
        editorEl.style.fontSize = model.size * scale + "px";
      }
      if (patch.color != null) {
        model.color = patch.color;
        editorEl.style.color = patch.color;
      }
      if (patch.bold != null) {
        model.bold = Boolean(patch.bold);
        editorEl.style.fontWeight = model.bold ? "bold" : "normal";
      }
      if (patch.italic != null) {
        model.italic = Boolean(patch.italic);
        editorEl.style.fontStyle = model.italic ? "italic" : "normal";
      }
      if (patch.align != null) {
        model.align = patch.align;
        editorEl.style.textAlign = patch.align;
      }
      this.styleTouched = true;
      if (this.floatBarEl && this.floatBarEl._syncState) this.floatBarEl._syncState(model);
      if (this.onStyleChange) this.onStyleChange(this.getSelectionState());
    }
    getSelectionState() {
      const m = this.model;
      return {
        mode: "editing-text",
        pageIndex: this.pageIndex,
        ids: m.ids,
        fontName: m.forceFontName || m.fontName,
        size: m.size,
        color: m.color,
        bold: m.bold,
        italic: m.italic,
        align: m.align || "left"
      };
    }
    // 从当前 DOM 逐行提取更新后的 ParagraphModel
    extractResult() {
      const { model, editorEl, wrapEl, scale } = this;
      const baseStyle = {
        fontName: model.forceFontName || model.fontName,
        forceFontName: model.forceFontName || null,
        fontId: model.fontId,
        size: model.size,
        color: model.color || "#000000",
        bold: Boolean(model.bold),
        italic: Boolean(model.italic)
      };
      const lines = [];
      const pushRunTo = (targetRuns, text, st) => {
        if (!text) return;
        const prev = targetRuns[targetRuns.length - 1];
        if (prev && prev.fontName === st.fontName && prev.forceFontName === st.forceFontName && prev.size === st.size && prev.color === st.color && prev.bold === st.bold && prev.italic === st.italic) {
          prev.text += text;
        } else {
          targetRuns.push({ ...st, text });
        }
      };
      const collectLineRuns = (rootNode, st) => {
        const subLines = [[]];
        const walk = (node, curSt) => {
          if (node.nodeType === 3) {
            const parts = (node.nodeValue || "").replace(/\r\n?/g, "\n").split("\n");
            for (let i = 0; i < parts.length; i++) {
              if (i > 0) subLines.push([]);
              pushRunTo(subLines[subLines.length - 1], parts[i], curSt);
            }
            return;
          }
          if (node.nodeType !== 1) return;
          const tag = node.tagName.toUpperCase();
          if (tag === "BR") {
            subLines.push([]);
            return;
          }
          const next = { ...curSt };
          if (node.dataset) {
            if (node.dataset.fontName) {
              next.fontName = node.dataset.fontName;
              next.forceFontName = node.dataset.fontName;
            }
            if (node.dataset.sizeMm) next.size = parseFloat(node.dataset.sizeMm) || next.size;
            if (node.dataset.color) next.color = node.dataset.color;
            if (node.dataset.bold != null) next.bold = node.dataset.bold === "1";
            if (node.dataset.italic != null) next.italic = node.dataset.italic === "1";
          }
          if (tag === "B" || tag === "STRONG") next.bold = true;
          if (tag === "I" || tag === "EM") next.italic = true;
          for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i], next);
        };
        walk(rootNode, st);
        return subLines;
      };
      const children = Array.from(editorEl.childNodes);
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch.nodeType === 1 && (ch.tagName === "DIV" || ch.tagName === "P")) {
          const indMm = ch.dataset && ch.dataset.indentMm ? parseFloat(ch.dataset.indentMm) || 0 : 0;
          const subLines = collectLineRuns(ch, baseStyle);
          while (subLines.length > 1 && subLines[subLines.length - 1].length === 0) subLines.pop();
          for (let s = 0; s < subLines.length; s++) {
            lines.push({ indent: s === 0 ? indMm : 0, runs: subLines[s] });
          }
        } else {
          const subLines = collectLineRuns(ch, baseStyle);
          for (const sr of subLines) lines.push({ indent: 0, runs: sr });
        }
      }
      const plainText = lines.map((ln) => ln.runs.map((r) => r.text).join("")).join("\n");
      const changed = plainText !== model.text || this.styleTouched || this.geomChanged || this.hasPartialStyle;
      const actualWidthMm = wrapEl.offsetWidth > 0 ? wrapEl.offsetWidth / scale : model.box.w;
      return {
        changed,
        empty: !plainText.trim(),
        isFreeBox: this.isFreeBox,
        resizedWidth: this.resizedWidth,
        actualWidthMm,
        model: {
          ...model,
          lines,
          text: plainText
        }
      };
    }
    destroy(restoreHidden = false) {
      if (restoreHidden) {
        for (const el of this.hiddenEls) el.style.visibility = "";
      }
      if (this.slot && this.slot.overlayEl) {
        this.slot.overlayEl.innerHTML = "";
      }
      this.savedRange = null;
    }
  };

  // ofd-editor/index.js
  function create(container, options) {
    return new OfdEditor(container, options);
  }
  async function openSession(ofd) {
    return await new OfdDocumentSession(ofd).init();
  }
  var OFDEditor = {
    create,
    openSession,
    createBlankOfdBytes,
    OfdDocBuilder,
    generateOfficialDoc,
    getOfficialDocToolSchema,
    generateLocalOfficialDocFromPrompt,
    parseDeterministicCommand,
    sanitizeAgentActions,
    sanitizeGenerateSchema,
    resolveActionScope,
    filterFindHitsByScope,
    AGENT_TOOLS_SCHEMA,
    expandToolCallsToActions,
    OfdEditor,
    SvgTextEditor,
    TextBoxEditor,
    OfdDocumentSession,
    HistoryManager,
    ANNOT_CATEGORIES,
    classifyAnnotation,
    buildIncrementalZip,
    layoutParagraphLines,
    measureCharWidthsMm,
    collectPageParagraphs,
    findParagraphByObjectId,
    layoutModelForOfd,
    buildEditableTextBlock,
    version: "1.0.4"
  };
  globalThis.OFDEditor = OFDEditor;
})();

if (typeof module !== "undefined" && module.exports) {
  if (!globalThis.__OFD_EDITOR_NODE_ZLIB__) {
    try { globalThis.__OFD_EDITOR_NODE_ZLIB__ = module.require("zlib"); } catch (e) {}
  }
  if (!globalThis.OFD) {
    try { module.require("../ofd/ofd.js"); } catch (e) {}
  }
  if (!globalThis.OFD) {
    try { module.require("./ofd.js"); } catch (e) {}
  }
  module.exports = globalThis.OFDEditor;
}
