// ==================== 无头流式 OFD 文档构建器 (OfdDocBuilder) ====================
// 零 DOM 依赖，浏览器与 Node 双端可用，按 GB/T 33190 标准直接生成可编辑 OFD 字节流。
// 支持自动折行、自动跨页、红头分隔线、表格、图片、末页版记与国标页码。

import { buildIncrementalZip } from '../core/zip.js';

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
  if (!Number.isFinite(r)) r = 0;
  if (!Number.isFinite(g)) g = 0;
  if (!Number.isFinite(b)) b = 0;
  return `${r} ${g} ${b}`;
}

// 避头标点（尽量不出现在行首）
const NO_LINE_START = new Set('。，、；：！？》）】”’.,;:!?)]}');

// 零 DOM 字符宽度估算（单位 mm），兼顾中文全角与 ASCII 比例宽度
export function estimateCharWidthMm(ch, size) {
  if (!ch) return 0;
  const code = ch.charCodeAt(0);
  if (ch === ' ') return size * 0.34;
  if (ch === '\t') return size * 1.0;
  if (code <= 0x7f) {
    if ('ilI1.,;:!|\'`'.includes(ch)) return size * 0.32;
    if ('MW@#%&'.includes(ch)) return size * 0.78;
    if (code >= 48 && code <= 57) return size * 0.54; // 0-9
    if (code >= 65 && code <= 90) return size * 0.64; // A-Z
    if (code >= 97 && code <= 122) return size * 0.50; // a-z
    return size * 0.48;
  }
  // 常见全角标点与中文汉字
  return size * 1.0;
}

// 将单段文本按最大宽度折行（支持首行缩进、自定义字距与硬换行）
function wrapParagraphText(text, maxWidthMm, size, firstLineIndentMm = 0, letterSpacingMm = 0) {
  const hardLines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];

  for (let hIdx = 0; hIdx < hardLines.length; hIdx++) {
    const raw = hardLines[hIdx];
    const chars = Array.from(raw);
    if (!chars.length) {
      out.push({ text: '', widths: [], totalWidth: 0, indent: hIdx === 0 ? firstLineIndentMm : 0 });
      continue;
    }

    let lineChars = [];
    let lineWidths = [];
    let lineW = 0;
    let isFirstOfHard = true;

    const flush = () => {
      const ind = isFirstOfHard ? firstLineIndentMm : 0;
      out.push({
        text: lineChars.join(''),
        widths: lineWidths,
        totalWidth: lineW,
        indent: ind,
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
        // 避头标点允许略微超出行尾（最多半个字宽）以避免孤立标点掉到下一行行首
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

// 标准字体表（与 ofd 引擎及编辑器字体映射一致）
const DEFAULT_FONTS = [
  { id: 1, fontName: 'FangSong', familyName: 'FangSong' },
  { id: 2, fontName: 'SimHei', familyName: 'SimHei' },
  { id: 3, fontName: 'KaiTi', familyName: 'KaiTi' },
  { id: 4, fontName: 'SimSun', familyName: 'SimSun' },
  { id: 5, fontName: 'Microsoft YaHei', familyName: 'Microsoft YaHei' },
  { id: 6, fontName: 'Times New Roman', familyName: 'Times New Roman' },
];

export class OfdDocBuilder {
  constructor(opts = {}) {
    this.pageWidth = Number(opts.pageWidth) > 0 ? Number(opts.pageWidth) : 210;
    this.pageHeight = Number(opts.pageHeight) > 0 ? Number(opts.pageHeight) : 297;
    this.margins = {
      top: opts.marginTop != null ? Number(opts.marginTop) : 37,
      bottom: opts.marginBottom != null ? Number(opts.marginBottom) : 35,
      left: opts.marginLeft != null ? Number(opts.marginLeft) : 28,
      right: opts.marginRight != null ? Number(opts.marginRight) : 26,
    };
    this.meta = {
      title: opts.title || '未命名公文',
      author: opts.author || 'ofd-core',
      subject: opts.subject || '',
      keywords: opts.keywords || '',
      creator: opts.creator || 'ofd-core AI DocBuilder',
    };

    this._nextId = 20;
    this._fonts = DEFAULT_FONTS.map((f) => ({ ...f }));
    this._media = []; // [{ id, fileName, format, bytes }]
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
    const raw = String(fontName || 'FangSong').trim();
    const norm = raw.toLowerCase();
    const alias =
      /仿宋|fangsong|fzxbs|fang_gb2312/.test(norm) ? 'FangSong'
        : /黑体|simhei|heiti/.test(norm) ? 'SimHei'
          : /楷体|kaiti/.test(norm) ? 'KaiTi'
            : /宋体|小标宋|simsun|songti/.test(norm) ? 'SimSun'
              : /雅黑|yahei/.test(norm) ? 'Microsoft YaHei'
                : /times/.test(norm) ? 'Times New Roman'
                  : raw;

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
      cursorY: this.margins.top,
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
    // 若单段文本中包含显式换行（\n），拆分为多个独立段落对象，避免后续编辑/格式化时把多段误合并成一段
    const rawStr = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
    if (rawStr.includes('\n') && !opts._splitDone) {
      const parts = rawStr.split('\n').map((s) => s.trim()).filter(Boolean);
      if (parts.length > 1) {
        for (let i = 0; i < parts.length; i++) {
          this.addParagraph(parts[i], {
            ...opts,
            _splitDone: true,
            spaceBefore: i === 0 ? opts.spaceBefore : 0,
            spaceAfter: i === parts.length - 1 ? opts.spaceAfter : 0,
          });
        }
        return this;
      }
    }

    const size = Number(opts.size) > 0 ? Number(opts.size) : 5.64; // 默认三号字 16pt ≈ 5.64mm
    const fontId = this._ensureFontId(opts.fontName || 'FangSong');
    const color = opts.color || '#000000';
    const bold = Boolean(opts.bold);
    const italic = Boolean(opts.italic);
    const align = opts.align || 'left'; // 'left' | 'center' | 'right' | 'justify'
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

    // 若标题要求 keepWithNext，且当前页剩余空间不足以放下标题 + 至少 2 行正文，则先换页
    if (spaceBefore > 0 && this.currentPage.cursorY > this.margins.top + 0.1) {
      this.currentPage.cursorY += spaceBefore;
    }
    const minNeeded = keepWithNext ? wrapped.length * lineStep + lineStep * 2 : lineStep;
    if (this.currentPage.cursorY + minNeeded > this.contentBottomY + 0.2 && this.currentPage.objects.length > 0) {
      this._addNewPage();
    }

    // 按页切分 wrapped 行块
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

        if (align === 'center') {
          xLocal = Math.max(0, (maxW - ln.totalWidth) / 2);
        } else if (align === 'right') {
          xLocal = Math.max(0, maxW - ln.totalWidth);
        } else if (align === 'justify' && idx + li < wrapped.length - 1 && widths.length > 1) {
          // 除末行外，将剩余微小空隙均匀摊分至字距（仅当行宽超过可用宽 72% 时，防止短行被拉散）
          const avail = maxW - ln.indent;
          if (ln.totalWidth >= avail * 0.72 && ln.totalWidth < avail) {
            const extra = (avail - ln.totalWidth) / (widths.length - 1);
            for (let k = 0; k < widths.length - 1; k++) widths[k] += extra;
          }
        }

        const dxList = widths.slice(0, Math.max(0, widths.length - 1));
        const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt(d)).join(' ')}"` : '';
        textCodesXml.push(
          `        <ofd:TextCode X="${fmt(xLocal)}" Y="${fmt(yLocal)}"${dxAttr}>${escapeXml(ln.text)}</ofd:TextCode>`,
        );
      }

      if (textCodesXml.length > 0) {
        const objId = this._allocId();
        let attrs = `ID="${objId}" Boundary="${fmt(xLeft)} ${fmt(boxY)} ${fmt(maxW)} ${fmt(boxH)}" Font="${fontId}" Size="${fmt(size)}"`;
        if (bold) attrs += ' Weight="700"';
        if (italic) attrs += ' Italic="true"';
        const rgb = hexToRgbSpace(color);
        const xml =
          `      <ofd:TextObject ${attrs}>\n` +
          `        <ofd:FillColor Value="${rgb}"/>\n` +
          `${textCodesXml.join('\n')}\n` +
          `      </ofd:TextObject>`;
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
    const color = opts.color || '#CC0000';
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
    const rgb = hexToRgbSpace(color);

    if (withStar) {
      // GB/T 9704 规范：红线居中加五角星 ★
      const starSize = 5.2;
      const gap = 8;
      const midX = width / 2;
      const lineY = totalH / 2;
      const leftLen = Math.max(10, midX - gap / 2);
      const rightStart = midX + gap / 2;
      const pathId = this._allocId();
      page.objects.push(
        `      <ofd:PathObject ID="${pathId}" Boundary="${fmt(xLeft)} ${fmt(y0)} ${fmt(width)} ${fmt(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt(lineWidth)}">\n` +
        `        <ofd:StrokeColor Value="${rgb}"/>\n` +
        `        <ofd:AbbreviatedData>M 0 ${fmt(lineY)} L ${fmt(leftLen)} ${fmt(lineY)} M ${fmt(rightStart)} ${fmt(lineY)} L ${fmt(width)} ${fmt(lineY)}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
      );
      // 标准矢量 PathObject 绘制居中五角星，不作为文字图元避免被段落线框误合并或跨字体偏移
      const starId = this._allocId();
      const rOut = starSize * 0.5;
      const rIn = rOut * 0.382;
      const scx = starSize * 0.5;
      const scy = starSize * 0.5;
      const starCmds = [];
      for (let k = 0; k < 10; k++) {
        const rad = (-Math.PI / 2) + (k * Math.PI) / 5;
        const rr = k % 2 === 0 ? rOut : rIn;
        starCmds.push(`${k === 0 ? 'M' : 'L'} ${fmt(scx + rr * Math.cos(rad))} ${fmt(scy + rr * Math.sin(rad))}`);
      }
      starCmds.push('C');
      page.objects.push(
        `      <ofd:PathObject ID="${starId}" Boundary="${fmt(xLeft + midX - starSize / 2)} ${fmt(y0 + lineY - starSize / 2)} ${fmt(starSize)} ${fmt(starSize)}" Stroke="false" Fill="true">\n` +
        `        <ofd:FillColor Value="${rgb}"/>\n` +
        `        <ofd:AbbreviatedData>${starCmds.join(' ')}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
      );
    } else if (doubleLine) {
      // 上粗下细双红线
      const id1 = this._allocId();
      const id2 = this._allocId();
      page.objects.push(
        `      <ofd:PathObject ID="${id1}" Boundary="${fmt(xLeft)} ${fmt(y0)} ${fmt(width)} ${fmt(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt(lineWidth)}">\n` +
        `        <ofd:StrokeColor Value="${rgb}"/>\n` +
        `        <ofd:AbbreviatedData>M 0 ${fmt(lineWidth / 2)} L ${fmt(width)} ${fmt(lineWidth / 2)}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
      );
      const thinW = Math.max(0.25, lineWidth * 0.45);
      const y2 = lineWidth + 0.85;
      page.objects.push(
        `      <ofd:PathObject ID="${id2}" Boundary="${fmt(xLeft)} ${fmt(y0)} ${fmt(width)} ${fmt(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt(thinW)}">\n` +
        `        <ofd:StrokeColor Value="${rgb}"/>\n` +
        `        <ofd:AbbreviatedData>M 0 ${fmt(y2)} L ${fmt(width)} ${fmt(y2)}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
      );
    } else {
      const pathId = this._allocId();
      const ly = totalH / 2;
      page.objects.push(
        `      <ofd:PathObject ID="${pathId}" Boundary="${fmt(xLeft)} ${fmt(y0)} ${fmt(width)} ${fmt(totalH)}" Fill="false" Stroke="true" LineWidth="${fmt(lineWidth)}">\n` +
        `        <ofd:StrokeColor Value="${rgb}"/>\n` +
        `        <ofd:AbbreviatedData>M 0 ${fmt(ly)} L ${fmt(width)} ${fmt(ly)}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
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
    const colCount = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 1)));
    const totalW = opts.width != null ? Number(opts.width) : this.contentWidth;
    const xLeft = opts.x != null ? Number(opts.x) : this.margins.left;
    const colWidths = Array.isArray(opts.colWidths) && opts.colWidths.length === colCount
      ? opts.colWidths.map((w) => Number(w))
      : Array.from({ length: colCount }, () => totalW / colCount);
    const size = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
    const lineStep = size * 1.45;
    const padX = 2.2;
    const padY = 2.0;
    const fontId = this._ensureFontId(opts.fontName || 'FangSong');
    const borderRgb = hexToRgbSpace(opts.borderColor || '#334155');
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
        const text = row[c] != null ? String(row[c]) : '';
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
        // 单元格边框（表头淡灰底色；GB/T 33190-2016 Page.xsd CT_Path：StrokeColor 必须位于 FillColor 之前）
        const rectId = this._allocId();
        const fillXml = isHeader ? '        <ofd:FillColor Value="241 245 249"/>\n' : '';
        page.objects.push(
          `      <ofd:PathObject ID="${rectId}" Boundary="${fmt(cx)} ${fmt(rowY)} ${fmt(cw)} ${fmt(rowH)}" Fill="${isHeader ? 'true' : 'false'}" Stroke="true" LineWidth="0.25">\n` +
          `        <ofd:StrokeColor Value="${borderRgb}"/>\n` +
          fillXml +
          `        <ofd:AbbreviatedData>M 0 0 L ${fmt(cw)} 0 L ${fmt(cw)} ${fmt(rowH)} L 0 ${fmt(rowH)} C</ofd:AbbreviatedData>\n` +
          `      </ofd:PathObject>`,
        );

        const lines = cellLines[c];
        const textCodes = [];
        for (let li = 0; li < lines.length; li++) {
          const ln = lines[li];
          if (!ln.text) continue;
          const ly = padY + size * 0.88 + li * lineStep;
          const lx = isHeader ? Math.max(padX, (cw - ln.totalWidth) / 2) : padX;
          const dxList = ln.widths.slice(0, Math.max(0, ln.widths.length - 1));
          const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt(d)).join(' ')}"` : '';
          textCodes.push(`        <ofd:TextCode X="${fmt(lx)}" Y="${fmt(ly)}"${dxAttr}>${escapeXml(ln.text)}</ofd:TextCode>`);
        }
        if (textCodes.length) {
          const tid = this._allocId();
          page.objects.push(
            `      <ofd:TextObject ID="${tid}" Boundary="${fmt(cx)} ${fmt(rowY)} ${fmt(cw)} ${fmt(rowH)}" Font="${fontId}" Size="${fmt(size)}"${isHeader ? ' Weight="700"' : ''}>\n` +
            `        <ofd:FillColor Value="0 0 0"/>\n` +
            `${textCodes.join('\n')}\n` +
            `      </ofd:TextObject>`,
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
  addImage(bytes, ext = 'png', opts = {}) {
    if (!bytes || !bytes.length) return this;
    const raw = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    const fmtExt = String(ext || 'png').toLowerCase().replace(/^\./, '');
    const format = fmtExt === 'jpg' || fmtExt === 'jpeg' ? 'JPEG' : 'PNG';
    const mediaId = this._allocId();
    const fileName = `img_${mediaId}.${fmtExt === 'jpeg' ? 'jpg' : fmtExt}`;
    this._media.push({ id: mediaId, fileName, format, bytes: raw });

    const w = Number(opts.width) > 0 ? Number(opts.width) : 42;
    const h = Number(opts.height) > 0 ? Number(opts.height) : w;
    const align = opts.align || 'left';
    const x = opts.x != null
      ? Number(opts.x)
      : align === 'center'
        ? this.margins.left + (this.contentWidth - w) / 2
        : align === 'right'
          ? this.margins.left + this.contentWidth - w
          : this.margins.left;

    if (opts.y == null && this.currentPage.cursorY + h > this.contentBottomY && this.currentPage.objects.length > 0) {
      this._addNewPage();
    }
    const page = this.currentPage;
    const y = opts.y != null ? Number(opts.y) : page.cursorY;
    const objId = this._allocId();
    page.objects.push(
      `      <ofd:ImageObject ID="${objId}" Boundary="${fmt(x)} ${fmt(y)} ${fmt(w)} ${fmt(h)}" ResourceID="${mediaId}" CTM="${fmt(w)} 0 0 ${fmt(h)} 0 0"/>`,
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
      cc: opts.cc ? String(opts.cc).trim() : '',
      printOrg: opts.printOrg ? String(opts.printOrg).trim() : '',
      printDate: opts.printDate ? String(opts.printDate).trim() : '',
    };
    return this;
  }

  /**
   * 设置文档页码（支持 GB/T 9704 标准 `— 1 —` 奇右偶左 或 居中样式）
   */
  setPageNumbers(opts = {}) {
    this._pageNumberOpts = {
      style: opts.style || 'gb9704', // 'gb9704' | 'center'
      skipSinglePage: opts.skipSinglePage !== false,
      fontSize: Number(opts.fontSize) > 0 ? Number(opts.fontSize) : 4.94, // 四号宋体 14pt ≈ 4.94mm
    };
    return this;
  }

  _emitFooterRecordOnLastPage() {
    const fr = this._footerRecord;
    if (!fr || (!fr.cc && !fr.printOrg && !fr.printDate)) return;

    const size = 4.94; // 四号仿宋 14pt
    const lineStep = size * 1.55;
    const fontId = this._ensureFontId('FangSong');
    const xLeft = this.margins.left;
    const w = this.contentWidth;

    const ccLines = fr.cc ? wrapParagraphText(`抄送：${fr.cc}`, w - size * 2, size, 0, 0) : [];
    const ccBlockH = ccLines.length ? ccLines.length * lineStep + 3.5 : 0;
    const printBlockH = lineStep + 3.5;
    const totalH = ccBlockH + printBlockH + 2.0;

    // 若末页剩余空间不足以放置版记，则另起一页（保证版记永远贴合末页版心底部）
    if (this.currentPage.cursorY + totalH + 6 > this.contentBottomY) {
      this._addNewPage();
    }

    const page = this.currentPage;
    let curY = this.contentBottomY - totalH;

    const addRule = (y, lw) => {
      const pid = this._allocId();
      page.objects.push(
        `      <ofd:PathObject ID="${pid}" Boundary="${fmt(xLeft)} ${fmt(y)} ${fmt(w)} ${fmt(lw + 0.4)}" Fill="false" Stroke="true" LineWidth="${fmt(lw)}">\n` +
        `        <ofd:StrokeColor Value="0 0 0"/>\n` +
        `        <ofd:AbbreviatedData>M 0 ${fmt(lw / 2)} L ${fmt(w)} ${fmt(lw / 2)}</ofd:AbbreviatedData>\n` +
        `      </ofd:PathObject>`,
      );
    };

    // 顶粗横线 (0.35mm)
    addRule(curY, 0.35);
    curY += 1.6;

    if (ccLines.length) {
      const bh = ccLines.length * lineStep;
      const codes = ccLines.map((ln, li) => {
        const dxList = ln.widths.slice(0, Math.max(0, ln.widths.length - 1));
        const dxAttr = dxList.length ? ` DeltaX="${dxList.map((d) => fmt(d)).join(' ')}"` : '';
        return `        <ofd:TextCode X="${fmt(size)}" Y="${fmt(size * 0.88 + li * lineStep)}"${dxAttr}>${escapeXml(ln.text)}</ofd:TextCode>`;
      });
      const tid = this._allocId();
      page.objects.push(
        `      <ofd:TextObject ID="${tid}" Boundary="${fmt(xLeft)} ${fmt(curY)} ${fmt(w)} ${fmt(bh)}" Font="${fontId}" Size="${fmt(size)}">\n` +
        `        <ofd:FillColor Value="0 0 0"/>\n` +
        `${codes.join('\n')}\n` +
        `      </ofd:TextObject>`,
      );
      curY += bh + 1.4;
      // 中细横线 (0.25mm)
      addRule(curY, 0.25);
      curY += 1.6;
    }

    // 印发机关（左空一字）与印发日期（右空一字）
    const leftText = fr.printOrg || '';
    const rightText = fr.printDate ? `${fr.printDate}印发` : '';
    const yText = size * 0.88;
    if (leftText) {
      const lw = Array.from(leftText).map((c) => estimateCharWidthMm(c, size));
      const dx = lw.slice(0, Math.max(0, lw.length - 1));
      const tid = this._allocId();
      page.objects.push(
        `      <ofd:TextObject ID="${tid}" Boundary="${fmt(xLeft + size)} ${fmt(curY)} ${fmt(w * 0.6)} ${fmt(lineStep)}" Font="${fontId}" Size="${fmt(size)}">\n` +
        `        <ofd:FillColor Value="0 0 0"/>\n` +
        `        <ofd:TextCode X="0" Y="${fmt(yText)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt(d)).join(' ')}"` : ''}>${escapeXml(leftText)}</ofd:TextCode>\n` +
        `      </ofd:TextObject>`,
      );
    }
    if (rightText) {
      const rw = Array.from(rightText).map((c) => estimateCharWidthMm(c, size));
      const totalRw = rw.reduce((a, b) => a + b, 0);
      const dx = rw.slice(0, Math.max(0, rw.length - 1));
      const rx = Math.max(xLeft + w * 0.4, xLeft + w - size - totalRw);
      const tid = this._allocId();
      page.objects.push(
        `      <ofd:TextObject ID="${tid}" Boundary="${fmt(rx)} ${fmt(curY)} ${fmt(totalRw + 2)} ${fmt(lineStep)}" Font="${fontId}" Size="${fmt(size)}">\n` +
        `        <ofd:FillColor Value="0 0 0"/>\n` +
        `        <ofd:TextCode X="0" Y="${fmt(yText)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt(d)).join(' ')}"` : ''}>${escapeXml(rightText)}</ofd:TextCode>\n` +
        `      </ofd:TextObject>`,
      );
    }

    curY += lineStep + 1.0;
    // 底粗横线 (0.35mm)
    addRule(curY, 0.35);
  }

  _emitPageNumbers() {
    const pn = this._pageNumberOpts;
    if (!pn) return;
    if (pn.skipSinglePage && this._pages.length <= 1) return;

    const size = pn.fontSize;
    const fontId = this._ensureFontId('SimSun');
    const y = Math.min(this.pageHeight - 12, this.contentBottomY + 7);

    for (let i = 0; i < this._pages.length; i++) {
      const page = this._pages[i];
      const numStr = `— ${i + 1} —`;
      const widths = Array.from(numStr).map((c) => estimateCharWidthMm(c, size));
      const totalW = widths.reduce((a, b) => a + b, 0);
      const dx = widths.slice(0, Math.max(0, widths.length - 1));

      let x = this.margins.left + (this.contentWidth - totalW) / 2;
      if (pn.style === 'gb9704') {
        // GB/T 9704：单页码居右空一字，双页码居左空一字
        const isOdd = (i + 1) % 2 === 1;
        x = isOdd
          ? this.margins.left + this.contentWidth - size - totalW
          : this.margins.left + size;
      }

      const tid = this._allocId();
      page.objects.push(
        `      <ofd:TextObject ID="${tid}" Boundary="${fmt(x)} ${fmt(y)} ${fmt(totalW + 2)} ${fmt(size * 1.3)}" Font="${fontId}" Size="${fmt(size)}">\n` +
        `        <ofd:FillColor Value="0 0 0"/>\n` +
        `        <ofd:TextCode X="0" Y="${fmt(size * 0.88)}"${dx.length ? ` DeltaX="${dx.map((d) => fmt(d)).join(' ')}"` : ''}>${escapeXml(numStr)}</ofd:TextCode>\n` +
        `      </ofd:TextObject>`,
      );
    }
  }

  /**
   * 打包生成标准 GB/T 33190 OFD 二进制（Uint8Array）
   */
  async toOfdBytes() {
    // 末页版记与页码在导出前最后落盘，避免重复调用时多次追加
    if (!this._finalized) {
      this._emitFooterRecordOnLastPage();
      this._emitPageNumbers();
      this._finalized = true;
    }

    const today = new Date().toISOString().slice(0, 10);
    // GB/T 33190-2016 表 3/4 & OFD.xsd：Version 固定为 "1.0"，DocID 为 32 位 UUID
    const docId = (Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + '0'.repeat(32)).slice(0, 32);

    const ofdXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" DocType="OFD" Version="1.0">\n` +
      `  <ofd:DocBody>\n` +
      `    <ofd:DocInfo>\n` +
      `      <ofd:DocID>${docId}</ofd:DocID>\n` +
      `      <ofd:Title>${escapeXml(this.meta.title)}</ofd:Title>\n` +
      `      <ofd:Author>${escapeXml(this.meta.author)}</ofd:Author>\n` +
      (this.meta.subject ? `      <ofd:Subject>${escapeXml(this.meta.subject)}</ofd:Subject>\n` : '') +
      `      <ofd:Creator>${escapeXml(this.meta.creator)}</ofd:Creator>\n` +
      `      <ofd:CreationDate>${today}</ofd:CreationDate>\n` +
      `      <ofd:ModDate>${today}</ofd:ModDate>\n` +
      `    </ofd:DocInfo>\n` +
      `    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>\n` +
      `  </ofd:DocBody>\n` +
      `</ofd:OFD>\n`;

    const pagesXml = this._pages
      .map((pg, idx) => `    <ofd:Page ID="${pg.id}" BaseLoc="Pages/Page_${idx}/Content.xml"/>`)
      .join('\n');

    const docResTag = this._media.length ? '    <ofd:DocumentRes>DocumentRes.xml</ofd:DocumentRes>\n' : '';
    const docXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">\n` +
      `  <ofd:CommonData>\n` +
      `    <ofd:MaxUnitID>${this._nextId + 10}</ofd:MaxUnitID>\n` +
      `    <ofd:PageArea>\n` +
      `      <ofd:PhysicalBox>0 0 ${fmt(this.pageWidth)} ${fmt(this.pageHeight)}</ofd:PhysicalBox>\n` +
      `    </ofd:PageArea>\n` +
      `    <ofd:PublicRes>PublicRes.xml</ofd:PublicRes>\n` +
      docResTag +
      `  </ofd:CommonData>\n` +
      `  <ofd:Pages>\n` +
      `${pagesXml}\n` +
      `  </ofd:Pages>\n` +
      `</ofd:Document>\n`;

    const fontsXml = this._fonts
      .map((f) => `    <ofd:Font ID="${f.id}" FontName="${escapeXml(f.fontName)}" FamilyName="${escapeXml(f.familyName)}"/>`)
      .join('\n');
    const pubResXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">\n` +
      `  <ofd:Fonts>\n` +
      `${fontsXml}\n` +
      `  </ofd:Fonts>\n` +
      `</ofd:Res>\n`;

    const entries = new Map();
    entries.set('OFD.xml', ofdXml);
    entries.set('Doc_0/Document.xml', docXml);
    entries.set('Doc_0/PublicRes.xml', pubResXml);

    if (this._media.length) {
      const mediasXml = this._media
        .map((m) => `    <ofd:MultiMedia ID="${m.id}" Type="Image" Format="${m.format}"><ofd:MediaFile>${escapeXml(m.fileName)}</ofd:MediaFile></ofd:MultiMedia>`)
        .join('\n');
      const docResXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">\n` +
        `  <ofd:MultiMedias>\n` +
        `${mediasXml}\n` +
        `  </ofd:MultiMedias>\n` +
        `</ofd:Res>\n`;
      entries.set('Doc_0/DocumentRes.xml', docResXml);
      for (const m of this._media) {
        entries.set(`Doc_0/Res/${m.fileName}`, m.bytes);
      }
    }

    for (let i = 0; i < this._pages.length; i++) {
      const pg = this._pages[i];
      const pageXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">\n` +
        `  <ofd:Content>\n` +
        `    <ofd:Layer ID="${pg.layerId}">\n` +
        `${pg.objects.join('\n')}\n` +
        `    </ofd:Layer>\n` +
        `  </ofd:Content>\n` +
        `</ofd:Page>\n`;
      entries.set(`Doc_0/Pages/Page_${i}/Content.xml`, pageXml);
    }

    return await buildIncrementalZip(null, entries, null);
  }
}
