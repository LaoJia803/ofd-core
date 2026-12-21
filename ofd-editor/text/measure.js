// ==================== 字符宽度测量、自动折行与缺字检测 ====================
// 将类 Word 编辑后的文本重排为 OFD 标准的 TextCode + DeltaX，
// 并在原内嵌子集字体缺字时自动切换回退字体。

let _measureCanvas = null;
let _measureCtx = null;

function getMeasureCtx() {
  if (_measureCtx) return _measureCtx;
  if (typeof document !== 'undefined') {
    _measureCanvas = document.createElement('canvas');
    _measureCtx = _measureCanvas.getContext('2d');
  }
  return _measureCtx;
}

// 粗略估算字宽（Node 无头环境兜底，浏览器端始终走 Canvas 2D 实测）
function fallbackCharWidth(ch, fontSizeMm) {
  const cp = ch.codePointAt(0);
  if (ch === ' ') return fontSizeMm * 0.3;
  // CJK / 全角字符按 1.0em，ASCII 字符按 0.52em 估算
  if (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x3000 && cp <= 0x303f)
  ) {
    return fontSizeMm * 1.0;
  }
  return fontSizeMm * 0.52;
}

// 测量单个字符步进宽度（返回 mm）
export function measureCharWidthsMm(text, opts) {
  const chars = Array.from(text || '');
  const sizeMm = Number(opts && opts.size) || 4;
  const ctx = getMeasureCtx();
  if (!ctx) {
    return chars.map((ch) => fallbackCharWidth(ch, sizeMm));
  }
  // 使用较大基准字号（100px）测量以消除亚像素舍入误差，再线性缩放回 mm
  const basePx = 100;
  const weight = opts && opts.bold ? 'bold' : 'normal';
  const style = opts && opts.italic ? 'italic' : 'normal';
  const family = (opts && opts.cssFamily) || '"SimSun", "Songti SC", "Microsoft YaHei", serif';
  ctx.font = `${style} ${weight} ${basePx}px ${family}`;

  const scale = sizeMm / basePx;
  const widths = new Array(chars.length);
  for (let i = 0; i < chars.length; i++) {
    const w = ctx.measureText(chars[i]).width * scale;
    widths[i] = w > 0 ? w : fallbackCharWidth(chars[i], sizeMm);
  }
  return widths;
}

/**
 * 将多行文本按容器宽度自动折行，并输出每行的文字、起点 X 与 DeltaX 数组
 * @param {string} rawText
 * @param {object} opts - { size, maxWidth, align, lineHeight, bold, italic, cssFamily }
 * @returns {{ lines: Array<{ text: string, x: number, y: number, deltaX: number[], width: number }>, totalHeight: number, maxLineWidth: number }}
 */
export function layoutParagraphLines(rawText, opts) {
  const size = Number(opts && opts.size) || 4;
  const lineHeight = Number(opts && opts.lineHeight) || size * 1.38;
  const maxWidth = Number(opts && opts.maxWidth) || 0;
  const align = (opts && opts.align) || 'left';
  const textIndent = Number(opts && opts.textIndent) > 0 ? Number(opts.textIndent) : 0;

  const paragraphs = String(rawText || '').replace(/\r\n?/g, '\n').split('\n');
  const wrapped = [];

  for (let pi = 0; pi < paragraphs.length; pi++) {
    const para = paragraphs[pi];
    // 仅整段第一行（pi === 0）应用首行缩进，后续行（原 OFD 保留的换行行）严格顶格（X=0）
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
      // 允许 6% 容差，吸收 Canvas 与系统字体度量微差，避免原本单行能放下的最后一个字被挤到下一行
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
      if (align === 'center') x = (maxWidth - ln.width) / 2;
      else if (align === 'right') x = maxWidth - ln.width;
    }
    // OFD 基线 Y 位于字符底部偏上约 0.85 * size
    const y = i * lineHeight + size * 0.88;
    const deltaX = ln.widths.length > 1 ? ln.widths.slice(0, ln.widths.length - 1) : [];
    lines.push({
      text: ln.chars.join(''),
      x,
      y,
      deltaX,
      width: ln.width,
    });
  }

  const totalHeight = Math.max(lineHeight, (wrapped.length - 1) * lineHeight + size * 1.25);
  return { lines, totalHeight, maxLineWidth };
}

/**
 * 检测新文本中是否存在原内嵌子集字体 cmap 缺失的字符
 * 若缺失，需要回退到标准公文字体（避免在 WPS/数科中显示为方块或空白）
 */
export function hasMissingGlyphsInEmbeddedFont(text, fontId, doc) {
  if (!doc || !doc.res || !doc.res.fonts || fontId == null) return false;
  const font = doc.res.fonts[fontId];
  if (!font || !font.fontFile) return false; // 非内嵌字体由系统字体栈渲染，无需子集检查
  const getCmap = globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.getFontCmap;
  if (typeof getCmap !== 'function') return true; // 无法验证 cmap 时保守回退，确保新字可见

  const cmap = getCmap(font.fontName);
  if (!cmap) return true;

  const chars = Array.from(text || '');
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0);
    if (cp <= 0x20) continue; // 空白字符忽略
    if (cmap instanceof Map) {
      if (!cmap.has(cp)) return true;
    } else if (typeof cmap.has === 'function') {
      if (!cmap.has(cp)) return true;
    } else if (cmap[cp] == null) {
      return true;
    }
  }
  return false;
}

// 将字体名映射为标准浏览器 CSS 字体栈（用于编辑覆盖层与字宽测量）
export function fontNameToCss(fontName) {
  const n = String(fontName || '').trim();
  if (/黑体|SimHei|Heiti/i.test(n)) return '"SimHei", "Heiti SC", "Microsoft YaHei", sans-serif';
  if (/楷体|KaiTi|Kaiti/i.test(n)) return '"KaiTi", "Kaiti SC", "STKaiti", serif';
  if (/仿宋|FangSong/i.test(n)) return '"FangSong", "STFangsong", serif';
  if (/微软雅黑|YaHei/i.test(n)) return '"Microsoft YaHei", "PingFang SC", sans-serif';
  if (/Times/i.test(n)) return '"Times New Roman", Times, serif';
  if (/Arial|Helvetica/i.test(n)) return 'Arial, Helvetica, sans-serif';
  if (/Courier/i.test(n)) return '"Courier New", Courier, monospace';
  return '"SimSun", "Songti SC", "Microsoft YaHei", serif';
}

// 规范化回退字体名（写入 PublicRes.xml，确保 WPS/数科/ofd.js 均能识别）
export function pickFallbackFontName(origName) {
  const n = String(origName || '');
  if (/黑体|SimHei|Heiti|Bold/i.test(n)) return 'SimHei';
  if (/楷体|KaiTi|Kaiti/i.test(n)) return 'KaiTi';
  if (/仿宋|FangSong/i.test(n)) return 'FangSong';
  if (/雅黑|YaHei/i.test(n)) return 'Microsoft YaHei';
  if (/Arial|Helvetica/i.test(n)) return 'Arial';
  if (/Times/i.test(n)) return 'Times New Roman';
  return 'SimSun';
}
