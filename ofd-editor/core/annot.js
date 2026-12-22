// ==================== GB/T 33190 批注归类与标准 Annot XML 构造 ====================
// 按国标 5 大类（文本标记 / 图形与手绘 / 图章 / 水印 / 链接）归类，
// 并生成标准 <ofd:Annot> 写入 Annotations 层，不污染正文 Content.xml。

export const ANNOT_CATEGORIES = [
  { key: 'all', label: '全部' },
  { key: 'highlight', label: '文本标记' },
  { key: 'path', label: '图形手绘' },
  { key: 'stamp', label: '图章' },
  { key: 'watermark', label: '水印' },
  { key: 'link', label: '链接' },
];

const SUBTYPE_LABELS = {
  highlight: '高亮',
  underline: '下划线',
  strikeout: '删除线',
  squiggly: '波浪线',
  caret: '插入符',
  pen: '自由画笔',
  ink: '手写笔迹',
  freehand: '自由画笔',
  line: '直线',
  arrow: '箭头',
  rectangle: '矩形批注',
  oval: '椭圆批注',
  polygon: '多边形',
  cloud: '云线批注',
  freetext: '文字批注',
  note: '便签批注',
  text: '便签批注',
  redact: '脱敏涂黑',
  stamp: '业务图章',
  watermark: '水印',
  headerfooter: '页眉页脚',
  pageheaderfooter: '页眉页脚',
  pagenumber: '页码',
  link: '超链接',
};

const CATEGORY_COLORS = {
  highlight: { bg: '#fef9c3', border: '#facc15', text: '#854d0e' },
  path: { bg: '#eff6ff', border: '#60a5fa', text: '#1d4ed8' },
  stamp: { bg: '#fef2f2', border: '#f87171', text: '#b91c1c' },
  watermark: { bg: '#f3e8ff', border: '#c084fc', text: '#6b21a8' },
  link: { bg: '#ecfdf5', border: '#34d399', text: '#047857' },
};

/**
 * 将任意 OFD Annot 归类为国标 5 大类之一，并附带中文子类名与配色
 */
export function classifyAnnotation(raw) {
  const type = String((raw && raw.type) || '').trim();
  const subtype = String((raw && (raw.subtype || raw.annotType)) || type).trim();
  const tLow = type.toLowerCase();
  const sLow = subtype.toLowerCase();
  const params = (raw && raw.parameters && typeof raw.parameters === 'object') ? raw.parameters : null;

  let category = 'path';
  if (sLow === 'pageheaderfooter') {
    // 双向兼容 WPS / 数科（Suwell）页眉页脚与页码协议：
    // 两者均使用 Type="Watermark" Subtype="PageHeaderFooter"，通过 Parameters 中是否含 PageNumber| 或 ofd_role 区分
    const paramVals = params ? Object.values(params).map((v) => String(v || '')) : [];
    const isPageNum =
      (params && String(params.ofd_role || '').toLowerCase() === 'page-number') ||
      paramVals.some((v) => /PageNumber\|/i.test(v));
    category = isPageNum ? 'page-number' : 'header-footer';
  } else if (sLow === 'headerfooter') {
    category = 'header-footer';
  } else if (sLow === 'pagenumber') {
    category = 'page-number';
  } else if (tLow === 'highlight' || ['highlight', 'underline', 'strikeout', 'squiggly', 'caret'].includes(sLow)) {
    category = 'highlight';
  } else if (tLow === 'stamp' || sLow === 'stamp') {
    category = 'stamp';
  } else if (tLow === 'watermark' || sLow === 'watermark') {
    category = 'watermark';
  } else if (tLow === 'link' || sLow === 'link') {
    category = 'link';
  } else {
    category = 'path';
  }

  const categoryObj =
    category === 'header-footer'
      ? { key: 'header-footer', label: '页眉页脚' }
      : category === 'page-number'
        ? { key: 'page-number', label: '页码' }
        : ANNOT_CATEGORIES.find((c) => c.key === category) || ANNOT_CATEGORIES[2];
  const subtypeLabel =
    category === 'page-number'
      ? '页码'
      : category === 'header-footer'
        ? '页眉页脚'
        : SUBTYPE_LABELS[sLow] || subtype || categoryObj.label;
  return {
    category,
    categoryLabel: categoryObj.label,
    subtypeLabel,
    badgeStyle: CATEGORY_COLORS[category] || CATEGORY_COLORS.path,
  };
}

function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Number(v.toFixed(3)).toString();
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hexToRgbSpace(hex) {
  const s = String(hex || '#000000').replace('#', '').trim();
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

// GB/T 33190-2016 表 61 / Annotation.xsd：LastModDate 类型为 xs:date（严格 YYYY-MM-DD）
function nowOfdDate() {
  const d = new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 构造符合 GB/T 33190 的标准 <ofd:Annot> XML 片段
 * 支持：Highlight / Underline / Strikeout / Pen / Rectangle / Note / Stamp / Watermark
 */
export function buildAnnotXml(prefix, allocId, spec, fontId) {
  const p = prefix;
  const annotId = allocId();
  const kind = String(spec.kind || 'highlight').toLowerCase();
  const creator = spec.creator || 'ofd-editor';
  const modDate = nowOfdDate();
  const remark = spec.remark ? `\n    <${p}Remark>${escapeXml(spec.remark)}</${p}Remark>` : '';

  let type = 'Path';
  let subtype = 'Rectangle';
  let box = spec.box || { x: 20, y: 20, w: 50, h: 6 };
  let innerObjs = '';

  // 支持跨行划词多矩形（rects: [{x,y,w,h}, ...]），合并计算外接 Appearance Boundary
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

  if (kind === 'highlight') {
    type = 'Highlight';
    subtype = 'Highlight';
    const rgb = hexToRgbSpace(spec.color || '#ffdd00');
    // GB/T 33190-2016 §8.3.2 表 26 / Page.xsd：CT_Path 无 BlendMode 属性，使用标准 CT_Color Alpha（0~255）实现半透明高亮透出正文
    innerObjs = rects
      .map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        return (
          `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="false" Fill="true">\n` +
          `        <${p}FillColor Value="${rgb}" Alpha="108"/>\n` +
          `        <${p}AbbreviatedData>M 0 0 L ${fmt(r.w)} 0 L ${fmt(r.w)} ${fmt(r.h)} L 0 ${fmt(r.h)} C</${p}AbbreviatedData>\n` +
          `      </${p}PathObject>`
        );
      })
      .join('\n');
  } else if (kind === 'underline') {
    type = 'Highlight';
    subtype = 'Underline';
    const rgb = hexToRgbSpace(spec.color || '#16a34a');
    innerObjs = rects
      .map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        const y = Math.max(0.4, r.h - 0.3);
        return (
          `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="true" Fill="false" LineWidth="0.45">\n` +
          `        <${p}StrokeColor Value="${rgb}"/>\n` +
          `        <${p}AbbreviatedData>M 0 ${fmt(y)} L ${fmt(r.w)} ${fmt(y)}</${p}AbbreviatedData>\n` +
          `      </${p}PathObject>`
        );
      })
      .join('\n');
  } else if (kind === 'strikeout') {
    type = 'Highlight';
    subtype = 'Strikeout';
    const rgb = hexToRgbSpace(spec.color || '#dc2626');
    innerObjs = rects
      .map((r) => {
        const objId = allocId();
        const rx = r.x - box.x;
        const ry = r.y - box.y;
        const y = r.h / 2;
        return (
          `      <${p}PathObject ID="${objId}" Boundary="${fmt(rx)} ${fmt(ry)} ${fmt(r.w)} ${fmt(r.h)}" Stroke="true" Fill="false" LineWidth="0.35">\n` +
          `        <${p}StrokeColor Value="${rgb}"/>\n` +
          `        <${p}AbbreviatedData>M 0 ${fmt(y)} L ${fmt(r.w)} ${fmt(y)}</${p}AbbreviatedData>\n` +
          `      </${p}PathObject>`
        );
      })
      .join('\n');
  } else if (kind === 'pen') {
    type = 'Path';
    subtype = 'Pen';
    const pts = spec.points || [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const pt of pts) {
      if (pt.x < x0) x0 = pt.x;
      if (pt.y < y0) y0 = pt.y;
      if (pt.x > x1) x1 = pt.x;
      if (pt.y > y1) y1 = pt.y;
    }
    const pad = 1.0;
    box = {
      x: Math.max(0, x0 - pad),
      y: Math.max(0, y0 - pad),
      w: Math.max(2, x1 - x0 + pad * 2),
      h: Math.max(2, y1 - y0 + pad * 2),
    };
    const cmds = [];
    for (let i = 0; i < pts.length; i++) {
      const rx = fmt(pts[i].x - box.x);
      const ry = fmt(pts[i].y - box.y);
      cmds.push(i === 0 ? `M ${rx} ${ry}` : `L ${rx} ${ry}`);
    }
    const objId = allocId();
    const rgb = hexToRgbSpace(spec.color || '#1e293b');
    innerObjs =
      `      <${p}PathObject ID="${objId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="${fmt(spec.lineWidth || 0.55)}">\n` +
      `        <${p}StrokeColor Value="${rgb}"/>\n` +
      `        <${p}AbbreviatedData>${cmds.join(' ')}</${p}AbbreviatedData>\n` +
      `      </${p}PathObject>`;
  } else if (kind === 'rectangle') {
    type = 'Path';
    subtype = 'Rectangle';
    const objId = allocId();
    const rgb = hexToRgbSpace(spec.color || '#dc2626');
    innerObjs =
      `      <${p}PathObject ID="${objId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="0.45">\n` +
      `        <${p}StrokeColor Value="${rgb}"/>\n` +
      `        <${p}AbbreviatedData>M 0 0 L ${fmt(box.w)} 0 L ${fmt(box.w)} ${fmt(box.h)} L 0 ${fmt(box.h)} C</${p}AbbreviatedData>\n` +
      `      </${p}PathObject>`;
  } else if (kind === 'note') {
    type = 'Path';
    subtype = 'Note';
    const noteText = spec.remark || '批注说明';
    const strokeRgb = hexToRgbSpace(spec.color || '#eab308');
    // 将所选颜色与白色按 18%:82% 混合作为便签柔和底色，确保文字清晰可读
    const parts = strokeRgb.split(' ').map(Number);
    const bgRgb = parts.map((v) => Math.min(255, Math.round(v * 0.18 + 255 * 0.82))).join(' ');
    const txtRgb = parts.map((v) => Math.max(0, Math.round(v * 0.48))).join(' ');
    const bgId = allocId();
    const txtId = allocId();
    // GB/T 33190-2016 §11.2 表 46：TextCode 必须携带 DeltaX（长度 = 字符数 - 1），避免 WPS 等阅读器叠字
    const noteChars = Array.from(noteText);
    const noteDx = noteChars.length > 1
      ? ` DeltaX="${noteChars.slice(0, -1).map((c) => fmt(c.charCodeAt(0) > 127 ? 3.4 : 3.4 * 0.54)).join(' ')}"`
      : '';
    // GB/T 33190-2016 Page.xsd CT_Path：StrokeColor 必须位于 FillColor 之前
    innerObjs =
      `      <${p}PathObject ID="${bgId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="true" LineWidth="0.35">\n` +
      `        <${p}StrokeColor Value="${strokeRgb}"/>\n` +
      `        <${p}FillColor Value="${bgRgb}" Alpha="235"/>\n` +
      `        <${p}AbbreviatedData>M 0 0 L ${fmt(box.w)} 0 L ${fmt(box.w)} ${fmt(box.h)} L 0 ${fmt(box.h)} C</${p}AbbreviatedData>\n` +
      `      </${p}PathObject>\n` +
      `      <${p}TextObject ID="${txtId}" Boundary="2 1.5 ${fmt(Math.max(4, box.w - 4))} ${fmt(Math.max(4, box.h - 3))}" Font="${fontId}" Size="3.4">\n` +
      `        <${p}FillColor Value="${txtRgb}"/>\n` +
      `        <${p}TextCode X="0" Y="3.1"${noteDx}>${escapeXml(noteText)}</${p}TextCode>\n` +
      `      </${p}TextObject>`;
  } else if (kind === 'stamp') {
    type = 'Stamp';
    subtype = 'Stamp';
    const label = spec.remark || '已审核';
    const rgb = hexToRgbSpace(spec.color || '#dc2626');
    const rectId = allocId();
    const txtId = allocId();
    const stampChars = Array.from(label);
    const stampDx = stampChars.length > 1
      ? ` DeltaX="${stampChars.slice(0, -1).map((c) => fmt(c.charCodeAt(0) > 127 ? 5.6 : 5.6 * 0.56)).join(' ')}"`
      : '';
    innerObjs =
      `      <${p}PathObject ID="${rectId}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" Stroke="true" Fill="false" LineWidth="0.8">\n` +
      `        <${p}StrokeColor Value="${rgb}"/>\n` +
      `        <${p}AbbreviatedData>M 0.5 0.5 L ${fmt(box.w - 0.5)} 0.5 L ${fmt(box.w - 0.5)} ${fmt(box.h - 0.5)} L 0.5 ${fmt(box.h - 0.5)} C</${p}AbbreviatedData>\n` +
      `      </${p}PathObject>\n` +
      `      <${p}TextObject ID="${txtId}" Boundary="2 2 ${fmt(Math.max(4, box.w - 4))} ${fmt(Math.max(4, box.h - 4))}" Font="${fontId}" Size="5.6" Weight="700">\n` +
      `        <${p}FillColor Value="${rgb}"/>\n` +
      `        <${p}TextCode X="2" Y="${fmt(box.h * 0.56)}"${stampDx}>${escapeXml(label)}</${p}TextCode>\n` +
      `      </${p}TextObject>`;
  } else if (kind === 'watermark') {
    type = 'Watermark';
    subtype = 'Watermark';
    const label = spec.remark || '内部资料 · 请勿外传';
    const size = Number(spec.size) > 0 ? Number(spec.size) : 14;
    const angle = Number.isFinite(Number(spec.angle)) ? Number(spec.angle) : -45;
    const opacity = Number.isFinite(Number(spec.opacity)) ? Math.max(0.05, Math.min(1, Number(spec.opacity))) : 0.3;
    const alpha = Math.max(10, Math.min(255, Math.round(opacity * 255)));
    const rgb = hexToRgbSpace(spec.color || '#64748b');
    const bold = spec.bold !== false;
    const italic = Boolean(spec.italic);
    const underline = Boolean(spec.underline);
    const hAlign = spec.hAlign || 'center';
    const vAlign = spec.vAlign || 'middle';

    // 估算逐字步进与总宽度（CJK 全角约 1.0*size，ASCII 约 0.56*size），并写入标准 DeltaX 防止 WPS 等阅读器叠字
    const wmChars = Array.from(label);
    const wmWidths = wmChars.map((ch) => (ch.charCodeAt(0) > 127 ? size : (ch === ' ' ? size * 0.36 : size * 0.56)));
    const estW = Math.max(size, wmWidths.reduce((a, b) => a + b, 0));
    const wmDx = wmWidths.length > 1
      ? ` DeltaX="${wmWidths.slice(0, -1).map((w) => fmt(w)).join(' ')}"`
      : '';

    const marginX = 22;
    const marginY = 26;
    const cx =
      hAlign === 'left'
        ? Math.min(box.w - marginX, marginX + estW * 0.5)
        : hAlign === 'right'
          ? Math.max(marginX, box.w - marginX - estW * 0.5)
          : box.w * 0.5;
    const cy =
      vAlign === 'top'
        ? Math.min(box.h - marginY, marginY + size * 1.4)
        : vAlign === 'bottom'
          ? Math.max(marginY, box.h - marginY - size * 1.4)
          : box.h * 0.5;

    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const ctm = `${fmt(cos)} ${fmt(sin)} ${fmt(-sin)} ${fmt(cos)} ${fmt(cx)} ${fmt(cy)}`;

    const txtId = allocId();
    const weightAttr = bold ? ' Weight="700"' : '';
    const italicAttr = italic ? ' Italic="true"' : '';
    const textXml =
      `      <${p}TextObject ID="${txtId}" Alpha="${alpha}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" CTM="${ctm}" Font="${fontId}" Size="${fmt(size)}"${weightAttr}${italicAttr}>\n` +
      `        <${p}FillColor Value="${rgb}"/>\n` +
      `        <${p}TextCode X="${fmt(-estW / 2)}" Y="${fmt(size * 0.35)}"${wmDx}>${escapeXml(label)}</${p}TextCode>\n` +
      `      </${p}TextObject>`;

    if (underline) {
      const ulId = allocId();
      const lw = Math.max(0.45, size * 0.06);
      const ulY = size * 0.52;
      const ulXml =
        `      <${p}PathObject ID="${ulId}" Alpha="${alpha}" Boundary="0 0 ${fmt(box.w)} ${fmt(box.h)}" CTM="${ctm}" Stroke="true" Fill="false" LineWidth="${fmt(lw)}">\n` +
        `        <${p}StrokeColor Value="${rgb}"/>\n` +
        `        <${p}AbbreviatedData>M ${fmt(-estW / 2)} ${fmt(ulY)} L ${fmt(estW / 2)} ${fmt(ulY)}</${p}AbbreviatedData>\n` +
        `      </${p}PathObject>`;
      innerObjs = `${textXml}\n${ulXml}`;
    } else {
      innerObjs = textXml;
    }
  }

  const paramsXml = kind === 'watermark'
    ? `\n    <${p}Parameters>\n      <${p}Parameter Name="sw_printable">true</${p}Parameter>\n    </${p}Parameters>`
    : '';

  const xml =
    `  <${p}Annot ID="${annotId}" Type="${type}" Subtype="${subtype}" Creator="${escapeXml(creator)}" LastModDate="${modDate}">${remark}${paramsXml}\n` +
    `    <${p}Appearance Boundary="${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)}">\n` +
    `${innerObjs}\n` +
    `    </${p}Appearance>\n` +
    `  </${p}Annot>`;

  return { id: annotId, type, subtype, xml, box };
}

const FONT_TO_CN_NAME = {
  simsun: '宋体',
  songti: '宋体',
  nsimsun: '新宋体',
  simhei: '黑体',
  heiti: '黑体',
  kaiti: '楷体',
  kaiti_gb2312: '楷体_GB2312',
  fangsong: '仿宋',
  fangsong_gb2312: '仿宋_GB2312',
  'microsoft yahei': '微软雅黑',
  yahei: '微软雅黑',
  stzhongsong: '华文中宋',
  fzxbsjw: '方正小标宋简体',
};

function toWpsFontName(name) {
  const raw = String(name || 'SimSun').trim();
  return FONT_TO_CN_NAME[raw.toLowerCase()] || raw;
}

function slotParamName(vPos, hAlign) {
  const v = vPos === 'bottom' ? 'footer' : 'header';
  const h = hAlign === 'left' || hAlign === 'right' ? hAlign : 'center';
  return `${v}${h}str`;
}

/**
 * 构造双向兼容 WPS / 数科（Suwell OFD Reader）的页眉页脚 / 页码 Annot XML 列表：
 * - 使用 Type="Watermark" Subtype="PageHeaderFooter" 写入 Page_X/Annotation.xml
 * - 首栏携带完整 <ofd:Parameters>（sw_printable / header*str / footer*str / FontName / FontSize(pt) / 四边距(mm) / pagerange / start / end）
 * - 页码同时写入 PageNumber|0|0|{startNum}~ 与 ofd_role="page-number"，便于 WPS 与本编辑器双方准确识别
 * - 每个 TextCode 携带逐字 DeltaX，防止 WPS 等阅读器叠字
 */
export function buildPageHeaderFooterAnnotsXml(prefix, allocId, fontId, box, items, spec = {}) {
  const p = prefix;
  const kind = spec.kind === 'page-number' ? 'page-number' : 'header-footer';
  const creator = spec.creator || 'ofd-editor';
  const modDate = nowOfdDate();
  const size = Number(spec.size) > 0 ? Number(spec.size) : 3.2;
  const sizePt = Number(((size / 25.4) * 72).toFixed(2)).toFixed(6);
  const cnFontName = toWpsFontName(spec.fontName || 'SimSun');
  const rgb = hexToRgbSpace(spec.color || '#475569');
  const bold = Boolean(spec.bold);
  const italic = Boolean(spec.italic);
  const underline = Boolean(spec.underline);
  const weightAttr = bold ? ' Weight="700"' : '';
  const italicAttr = italic ? ' Italic="true"' : '';
  const mTop = Number.isFinite(Number(spec.marginTop)) ? Math.max(2, Number(spec.marginTop)) : 12;
  const mBottom = Number.isFinite(Number(spec.marginBottom)) ? Math.max(2, Number(spec.marginBottom)) : 12;
  const mLeft = Number.isFinite(Number(spec.marginLeft)) ? Math.max(2, Number(spec.marginLeft)) : 20;
  const mRight = Number.isFinite(Number(spec.marginRight)) ? Math.max(2, Number(spec.marginRight)) : 20;
  const contentW = Math.max(10, box.w - mLeft - mRight);
  const pageRangeStr = String(spec.pageRangeStr != null ? spec.pageRangeStr : '0');
  const startNum = Number.isFinite(Number(spec.startNumber)) ? Math.max(1, Math.round(Number(spec.startNumber))) : 1;

  const charAdv = (ch) => {
    const code = ch.charCodeAt(0);
    if (code > 127) return size;
    if (ch === ' ') return size * 0.34;
    if ('ilI1|.,:;!\'/'.includes(ch)) return size * 0.36;
    if ('MW'.includes(ch)) return size * 0.78;
    if (code >= 65 && code <= 90) return size * 0.62;
    return size * 0.54;
  };

  const validItems = (items || []).filter((it) => it && String(it.text || '').trim());
  if (!validItems.length) return { ids: [], xml: '' };

  // 首栏携带完整 Parameters，供 WPS/数科及本编辑器回读完整配置
  const fullParams = [
    `      <${p}Parameter Name="sw_printable">true</${p}Parameter>`,
  ];
  if (kind === 'page-number') {
    fullParams.push(`      <${p}Parameter Name="ofd_role">page-number</${p}Parameter>`);
    const it0 = validItems[0];
    fullParams.push(
      `      <${p}Parameter Name="${slotParamName(it0.vPos, it0.hAlign)}">PageNumber|0|0|${startNum}~</${p}Parameter>`,
    );
  } else {
    for (const it of validItems) {
      const paramText = String(it.rawText != null ? it.rawText : it.text).trim();
      fullParams.push(
        `      <${p}Parameter Name="${slotParamName(it.vPos, it.hAlign)}">Text|${escapeXml(paramText)}~</${p}Parameter>`,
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
    `      <${p}Parameter Name="end">-1</${p}Parameter>`,
  );

  const ids = [];
  const xmlList = [];

  for (let idx = 0; idx < validItems.length; idx++) {
    const it = validItems[idx];
    const text = String(it.text).trim();
    const chars = Array.from(text);
    const widths = chars.map(charAdv);
    const totalW = Math.max(size * 0.8, widths.reduce((a, b) => a + b, 0));
    const dxAttr = widths.length > 1
      ? ` DeltaX="${widths.slice(0, -1).map((w) => fmt(w)).join(' ')}"`
      : '';
    const wEst = Math.min(contentW, totalW);
    const hBox = Math.max(size * 1.4, 4.5);
    const yTop = it.vPos === 'bottom'
      ? Math.max(2, box.h - mBottom - hBox)
      : Math.min(box.h - hBox - 2, mTop);
    let xLeft = mLeft;
    if (it.hAlign === 'center') xLeft = mLeft + Math.max(0, (contentW - wEst) / 2);
    else if (it.hAlign === 'right') xLeft = Math.max(mLeft, box.w - mRight - wEst);
    const boxW = Math.max(wEst, totalW) + size * 0.6;

    const annotId = allocId();
    const tid = allocId();
    ids.push(annotId);

    const innerParts = [
      `      <${p}TextObject BlendMode="Normal" ID="${tid}" Boundary="0 0 ${fmt(boxW)} ${fmt(hBox)}" Font="${fontId}" Size="${fmt(size)}"${weightAttr}${italicAttr}>\n` +
      `        <${p}FillColor Value="${rgb}"/>\n` +
      `        <${p}TextCode X="0" Y="${fmt(size * 0.88)}"${dxAttr}>${escapeXml(text)}</${p}TextCode>\n` +
      `      </${p}TextObject>`,
    ];
    if (underline) {
      const uid = allocId();
      const lw = Math.max(0.22, size * 0.065);
      const uy = size * 1.06;
      innerParts.push(
        `      <${p}PathObject ID="${uid}" Boundary="0 ${fmt(uy)} ${fmt(wEst)} ${fmt(lw * 2)}" Stroke="true" Fill="false" LineWidth="${fmt(lw)}">\n` +
        `        <${p}StrokeColor Value="${rgb}"/>\n` +
        `        <${p}AbbreviatedData>M 0 ${fmt(lw)} L ${fmt(wEst)} ${fmt(lw)}</${p}AbbreviatedData>\n` +
        `      </${p}PathObject>`,
      );
    }

    const paramsBlock = idx === 0
      ? `    <${p}Parameters>\n${fullParams.join('\n')}\n    </${p}Parameters>`
      : `    <${p}Parameters>\n      <${p}Parameter Name="sw_printable">true</${p}Parameter>\n    </${p}Parameters>`;

    xmlList.push(
      `  <${p}Annot ID="${annotId}" Type="Watermark" Subtype="PageHeaderFooter" Creator="${escapeXml(creator)}" LastModDate="${modDate}">\n` +
      `${paramsBlock}\n` +
      `    <${p}Appearance Boundary="${fmt(xLeft)} ${fmt(yTop)} ${fmt(boxW)} ${fmt(hBox)}">\n` +
      `${innerParts.join('\n')}\n` +
      `    </${p}Appearance>\n` +
      `  </${p}Annot>`,
    );
  }

  return { ids, xml: xmlList.join('\n') };
}
