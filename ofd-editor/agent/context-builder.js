// ==================== GB/T 33190-2016 标准 OFD JSON 上下文构建器（v3.0） ====================

import { collectPageParagraphs } from '../text/model.js';

export const contextMethods = {
  async getDocumentContext(opts = {}) {
    if (!this.session || !this.ofd || !this.ofd.document) return null;
    const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 4000;
    const maxAnnotsPerPage = Number(opts.maxAnnotsPerPage) > 0 ? Number(opts.maxAnnotsPerPage) : 20;
    const count = this.session.pages.length;
    const curPageIdx = this.pageIndex || 0;
    const r1 = (n) => Number((Number(n) || 0).toFixed(1));
    const r2 = (n) => Number((Number(n) || 0).toFixed(2));

    let docInfo = { docId: '', title: '', author: '', subject: '', keywords: [], creationDate: '', modDate: '', creator: '' };
    try {
      const meta = await this.getDocumentMetadata();
      if (meta) {
        const kw = meta.keywords;
        docInfo = {
          docId: meta.docId ? String(meta.docId) : '',
          title: meta.title ? String(meta.title) : '',
          author: meta.author ? String(meta.author) : '',
          subject: meta.subject ? String(meta.subject) : '',
          keywords: Array.isArray(kw) ? kw.map(String) : (kw ? String(kw).split(/[,，;；\s]+/).filter(Boolean) : []),
          creationDate: meta.creationDate || meta.createDate || '',
          modDate: meta.modDate || '',
          creator: meta.creator ? String(meta.creator) : '',
        };
      }
    } catch (_) {}
    // 清理空元数据字段，减少无效 token
    const compactDocInfo = {};
    for (const [k, v] of Object.entries(docInfo)) {
      if (Array.isArray(v) ? v.length > 0 : Boolean(v)) compactDocInfo[k] = v;
    }

    const signed = this.session.hasSignatures ? Boolean(this.session.hasSignatures()) : false;
    const sigCount = Array.isArray(this.ofd.signatures)
      ? this.ofd.signatures.length
      : (signed ? 1 : 0);

    // 1. 当前用户选区（正在编辑的段落文本 或 选中的对象）
    let selection = null;
    if (this.activeTextEdit && this.activeTextEdit.block) {
      let selTxt = '';
      try {
        const ws = window.getSelection && window.getSelection();
        if (ws && ws.rangeCount > 0 && this.activeTextEdit.editorEl && this.activeTextEdit.editorEl.contains(ws.anchorNode)) {
          selTxt = ws.toString().slice(0, 160);
        }
      } catch (_) {}
      selection = {
        page: (this.activeTextEdit.pageIndex || 0) + 1,
        kind: 'paragraph',
        id: this.activeTextEdit.block.ids && this.activeTextEdit.block.ids[0] ? String(this.activeTextEdit.block.ids[0]) : '',
        ...(selTxt ? { selectedText: selTxt } : {}),
      };
    } else if (this.selected) {
      selection = {
        page: (this.selected.pageIndex || 0) + 1,
        kind: this.selected.type === 'text' ? 'paragraph' : (this.selected.type || 'object'),
        id: String(this.selected.id || ''),
      };
    }

    // 2. 收集标准模板页（§7.5 TemplatePage / §7.7 Template）与批注/水印（§15 Annotations）
    const tplInfo = this.session.getTemplatePagesInfo
      ? await this.session.getTemplatePagesInfo()
      : { templatePages: [], pageTemplates: new Map() };

    const allAnnots = this.session.getAnnotations ? this.session.getAnnotations() : [];
    const wmByPage = new Map();
    const hfPages = [];
    const hfAnnotTexts = [];
    let hfWpsParams = null;
    const pnPages = [];
    const pnAnnotTexts = [];
    let pnWpsParams = null;
    const userAnnotsByPage = new Map();
    const lastWm = this._lastWatermarkConfig || null;
    const lastHf = this._lastHeaderFooterConfig || null;
    const lastPn = this._lastPageNumberConfig || null;

    for (const a of allAnnots) {
      const pi = a.pageIndex || 0;
      if (a.category === 'watermark') {
        if (!wmByPage.has(pi)) wmByPage.set(pi, []);
        const text = (a.remark || a.text || (lastWm && lastWm.text) || '').trim() || '水印';
        const matchLast = lastWm && lastWm.text === text;
        wmByPage.get(pi).push({
          text,
          fontName: (matchLast && lastWm.fontName) || 'SimHei',
          size: a.size != null ? Number(a.size) : (matchLast && lastWm.size != null ? Number(lastWm.size) : 14),
          color: a.color || (matchLast && lastWm.color) || '#64748b',
          opacity: a.opacity != null ? Number(a.opacity) : (matchLast && lastWm.opacity != null ? Number(lastWm.opacity) : 0.3),
          angle: a.angle != null ? Number(a.angle) : (matchLast && lastWm.angle != null ? Number(lastWm.angle) : -45),
        });
      } else if (a.category === 'header-footer') {
        if (!hfPages.includes(pi + 1)) hfPages.push(pi + 1);
        if (a.text && !hfAnnotTexts.includes(a.text)) hfAnnotTexts.push(a.text);
        if (!hfWpsParams && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k))) {
          hfWpsParams = a.parameters;
        }
      } else if (a.category === 'page-number') {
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
          type: a.typeLabel || a.subtype || a.category || 'Highlight',
          category: this._normalizeAnnotCategory(a),
        };
        if (a.color) item.color = a.color;
        if (b) item.boundary = [r1(b.x), r1(b.y), r1(b.w), r1(b.h)];
        const anc = (a.anchorText || a.text || '').trim().slice(0, 80);
        if (anc) item.anchorText = anc;
        const rem = (a.remark || '').trim().slice(0, 160);
        if (rem) item.remark = rem;
        userAnnotsByPage.get(pi).push(item);
      }
    }

    // 汇总跨页水印（相同文案与样式合并页码数组）
    const wmGroupMap = new Map();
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
      pages: g.pages.sort((a, b) => a - b),
    }));

    // 汇总标准 TemplatePage 页眉页脚与页码应用页码（含旧版伪水印兼容）
    for (const tp of tplInfo.templatePages) {
      if (tp.role === 'header-footer') {
        for (const pNum of tp.pages) if (!hfPages.includes(pNum)) hfPages.push(pNum);
      } else if (tp.role === 'page-number') {
        for (const pNum of tp.pages) if (!pnPages.includes(pNum)) pnPages.push(pNum);
      }
    }

    const parseWpsTextParam = (v) => {
      const s = String(v || '').trim();
      const m = /^Text\|([\s\S]*?)~?$/i.exec(s);
      return m ? m[1] : s.replace(/~$/, '');
    };

    const headerFooter = [];
    if (hfPages.length) {
      hfPages.sort((a, b) => a - b);
      const hfTexts = Array.from(new Set([
        ...tplInfo.templatePages.filter((t) => t.role === 'header-footer').flatMap((t) => t.texts),
        ...hfAnnotTexts,
      ]));
      let hfExtra;
      if (lastHf) {
        hfExtra = {
          header: { left: lastHf.headerLeft || '', center: lastHf.headerCenter || '', right: lastHf.headerRight || '' },
          footer: { left: lastHf.footerLeft || '', center: lastHf.footerCenter || '', right: lastHf.footerRight || '' },
          fontName: lastHf.fontName || 'SimSun',
          size: lastHf.size || 3.2,
          color: lastHf.color || '#475569',
        };
      } else if (hfWpsParams) {
        const pt = Number(hfWpsParams.FontSize);
        hfExtra = {
          header: {
            left: parseWpsTextParam(hfWpsParams.headerleftstr),
            center: parseWpsTextParam(hfWpsParams.headercenterstr),
            right: parseWpsTextParam(hfWpsParams.headerrightstr),
          },
          footer: {
            left: parseWpsTextParam(hfWpsParams.footerleftstr),
            center: parseWpsTextParam(hfWpsParams.footercenterstr),
            right: parseWpsTextParam(hfWpsParams.footerrightstr),
          },
          fontName: hfWpsParams.FontName || '宋体',
          size: Number.isFinite(pt) && pt > 0 ? r2((pt / 72) * 25.4) : 3.2,
        };
      } else {
        hfExtra = { texts: hfTexts };
      }
      headerFooter.push({ pages: hfPages, ...hfExtra });
    }

    const pageNumbers = [];
    if (pnPages.length) {
      pnPages.sort((a, b) => a - b);
      const pnTexts = Array.from(new Set([
        ...tplInfo.templatePages.filter((t) => t.role === 'page-number').flatMap((t) => t.texts),
        ...pnAnnotTexts,
      ])).slice(0, 4);
      let pnExtra;
      if (lastPn) {
        pnExtra = {
          format: lastPn.format || 'page-n-of-total',
          position: `${lastPn.vPos || 'bottom'}-${lastPn.hAlign || 'center'}`,
          startNumber: lastPn.startNumber || 1,
          skipFirst: Boolean(lastPn.skipFirst),
          fontName: lastPn.fontName || 'SimSun',
          size: lastPn.size || 3.2,
          color: lastPn.color || '#475569',
        };
      } else if (pnWpsParams) {
        let position = 'bottom-center';
        let startNumber = 1;
        for (const [k, v] of Object.entries(pnWpsParams)) {
          const m = /^(header|footer)(left|center|right)str$/i.exec(k);
          if (m && /PageNumber\|/i.test(String(v))) {
            position = `${m[1].toLowerCase() === 'header' ? 'top' : 'bottom'}-${m[2].toLowerCase()}`;
            const nm = /PageNumber\|\d+\|\d+\|(\d+)/i.exec(String(v));
            if (nm) startNumber = Math.max(1, parseInt(nm[1], 10));
          }
        }
        pnExtra = {
          position,
          startNumber,
          fontName: pnWpsParams.FontName || '宋体',
          samples: pnTexts,
        };
      } else {
        pnExtra = { samples: pnTexts };
      }
      pageNumbers.push({ pages: pnPages, ...pnExtra });
    }

    // 3. 逐页收集段落（含 1-based 行号区间与非默认 flowMode）、图片、矢量图形与版心
    const rawPages = [];
    let totalParagraphsAll = 0;
    let totalAnnotsAll = 0;
    const fontFreq = new Map();
    const sizeFreq = new Map();
    const indentFreq = new Map();
    const lhFreq = new Map();
    const usedFontSet = new Set();

    const inferParaRole = (txt, sz, bold, align, bx, bw, widthMm, isFreeBox) => {
      if (isFreeBox) return 'freeTextBox';
      if (/^[—–-]\s*\d+\s*[—–-]$|^第\s*\d+\s*页/.test(txt)) return 'pageNumber';
      if (sz >= 6.5 && txt.length <= 45) return 'title';
      if (/^([一二三四五六七八九十]+、|第[一二三四五六七八九十\d]+[章节条])/.test(txt) && txt.length <= 45) return 'heading';
      if (bold && sz >= 5.0 && txt.length <= 36) return 'heading';
      if (align === 'right' && /^\d{4}年\d{1,2}月\d{1,2}日$/.test(txt)) return 'date';
      if (txt.length <= 18 && bx > widthMm * 0.48 && bx + bw > widthMm * 0.65) return 'signature';
      return 'body';
    };

    for (let i = 0; i < count; i++) {
      const parsed = await this._ensurePageParsed(i);
      const slot = this.pageSlots[i];
      const pgMeta = this.session.pages[i];
      const widthMm = r1((slot && slot.box && slot.box.w) || 210);
      const heightMm = r1((slot && slot.box && slot.box.h) || 297);
      const rotation = this._pageRotations.get(i) || 0;
      const pageObjs = parsed ? await this.getPageObjects(i) : [];
      const imgs = (pageObjs || []).filter((o) => o.type === 'image');
      const paths = (pageObjs || []).filter((o) => o.type === 'path');

      const blocks = parsed
        ? collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
            .slice()
            .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)))
        : [];

      const paraItems = [];
      let minX = Infinity;
      let maxRight = 0;
      let minY = Infinity;
      let maxBottom = 0;
      let safeBottomMm = r1(heightMm - 24);
      let lineCursor = 0;

      for (const blk of blocks) {
        const txt = (blk.lines || [])
          .map((ln) => (ln.runs || []).map((r) => r.text || '').join(''))
          .join('')
          .trim();
        if (!txt) continue;
        const r0 = blk.lines && blk.lines[0] && blk.lines[0].runs && blk.lines[0].runs[0];
        const sz = r2((r0 && r0.size) || blk.size || 4.2);
        const font = (r0 && (r0.forceFontName || r0.fontName)) || blk.fontName || 'SimSun';
        const bold = Boolean((r0 && r0.bold) || blk.bold);
        const italic = Boolean((r0 && r0.italic) || blk.italic);
        const color = (r0 && r0.color) || blk.color || '#000000';
        const indentMm = (blk.lines && blk.lines[0] && blk.lines[0].indent) || 0;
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
        const align = blk.align
          || (Math.abs((bx + bw / 2) - widthMm / 2) < 6 && bw < widthMm * 0.72 ? 'center' : (bx > widthMm * 0.52 ? 'right' : 'left'));
        const objIds = Array.isArray(blk.ids) ? blk.ids.map(String) : [];
        const mainId = objIds[0] || '';
        const isFreeBox = mainId ? this.freeTextBoxIds.has(mainId) : false;
        const flowMode = this.getParagraphFlowMode ? this.getParagraphFlowMode(blk.ids) : 'parallel';
        const role = inferParaRole(txt, sz, bold, align, bx, bw, widthMm, isFreeBox);

        if (role === 'pageNumber' && by > heightMm * 0.78) {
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
        if (color && color !== '#000000') style.color = color;
        if (indentChars > 0) style.indent = indentChars;

        const pItem = {
          index: paraItems.length + 1,
          id: mainId,
          lines: startLine === endLine ? [startLine] : [startLine, endLine],
          role,
          boundary: [bx, by, bw, bh],
          style,
          text: txt,
        };
        if (flowMode && flowMode !== 'parallel') pItem.flowMode = flowMode;
        paraItems.push(pItem);
      }

      // 合并图片与矢量图元包围盒，避免图文页/表格页版心漏算左栏或图片区
      for (const obj of [...imgs, ...paths]) {
        const b = obj && obj.box;
        if (!b || (b.w < 2 && b.h < 2)) continue;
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
        Number.isFinite(minY) && maxBottom > minY + 10 ? r1(maxBottom - minY) : r1(heightMm - 60),
      ];

      // 图片对象：推导语义标签并附带 zIndex
      const imageItems = imgs.slice(0, 12).map((im, idx) => {
        const ix = r1(im.box?.x || 0);
        const iy = r1(im.box?.y || 0);
        const iw = r1(im.box?.w || 0);
        const ih = r1(im.box?.h || 0);
        let bestLabel = '';
        let bestDist = Infinity;
        for (const p of paraItems) {
          if (p.text.length > 24) continue;
          const [px, py, pw, ph] = p.boundary;
          const xOverlap = Math.min(ix + iw, px + pw) - Math.max(ix, px);
          const vDist = py + ph <= iy + 4 ? (iy - (py + ph)) : (py >= iy + ih - 4 ? (py - (iy + ih)) : -1);
          if (xOverlap > 2 && vDist >= -4 && vDist <= 18) {
            if (vDist < bestDist) { bestDist = vDist; bestLabel = p.text; }
          } else {
            const yOverlap = Math.min(iy + ih, py + ph) - Math.max(iy, py);
            const hDist = px + pw <= ix + 4 ? (ix - (px + pw)) : (px >= ix + iw - 4 ? (px - (ix + iw)) : -1);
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
          boundary: [ix, iy, iw, ih],
        };
      });

      // 矢量图形对象（过滤极小噪点，区分横线/竖线/矩形/路径）
      const shapeItems = paths
        .filter((sh) => sh.box && (sh.box.w >= 2 || sh.box.h >= 2))
        .slice(0, 12)
        .map((sh) => {
          const sx = r1(sh.box.x || 0);
          const sy = r1(sh.box.y || 0);
          const sw = r1(sh.box.w || 0);
          const shh = r1(sh.box.h || 0);
          const isHLine = sw >= 20 && shh <= 2.5;
          const isVLine = shh >= 20 && sw <= 2.5;
          const kind = (isHLine || isVLine) ? 'line' : (sw >= 8 && shh >= 8 ? 'rect' : 'path');
          const label = isHLine
            ? (sy < heightMm * 0.35 ? '上方分隔线' : '水平线')
            : (isVLine ? '垂直线' : `图形#${sh.id}`);
          return {
            id: String(sh.id),
            kind,
            label,
            boundary: [sx, sy, sw, shh],
          };
        });

      const pageAnnots = userAnnotsByPage.get(i) || [];
      const shownAnnots = pageAnnots.slice(0, maxAnnotsPerPage);
      totalParagraphsAll += paraItems.length;
      totalAnnotsAll += pageAnnots.length;

      rawPages.push({
        pageIndex: i,
        page: i + 1,
        pageId: pgMeta ? String(pgMeta.id || '') : '',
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
        allParagraphs: paraItems,
      });
    }

    // 计算文档默认排版风格（按出现频次取众数）
    const pickTop = (map, fallback) => {
      let bestKey = fallback;
      let bestVal = -1;
      for (const [k, v] of map.entries()) {
        if (v > bestVal) { bestVal = v; bestKey = k; }
      }
      return bestKey;
    };
    const styleDefaults = {
      font: pickTop(fontFreq, 'SimSun'),
      size: pickTop(sizeFreq, 4.23),
      lineHeight: pickTop(lhFreq, 1.5),
      indent: pickTop(indentFreq, 2),
      fonts: Array.from(usedFontSet),
    };

    // 4. 按优先级分配字符预算：优先保留当前页与选区所在页，其余页超预算时降级为轻量骨架
    let usedChars = 0;
    let paragraphsShownAll = 0;
    let anyParaTruncated = false;
    const allocated = new Map();
    const selPageIdx = selection ? (selection.page - 1) : -1;
    const prioritySet = new Set([curPageIdx]);
    if (selPageIdx >= 0 && selPageIdx < count) prioritySet.add(selPageIdx);

    const order = [
      ...rawPages.filter((p) => prioritySet.has(p.pageIndex)),
      ...rawPages.filter((p) => !prioritySet.has(p.pageIndex)),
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
              truncated: true,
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
        paragraphs: alloc.kept,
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
      styleDefaults,
    };
    if (tplInfo.templatePages.length) commonData.templatePages = tplInfo.templatePages;
    if (headerFooter.length) commonData.headerFooter = headerFooter;
    if (pageNumbers.length) commonData.pageNumbers = pageNumbers;
    if (watermarks.length) commonData.watermarks = watermarks;

    const result = {
      standard: 'GB/T 33190-2016',
      schemaVersion: '3.0',
      ofd: {
        version: '1.0',
        docType: 'OFD',
        fileName: opts.fileName ? String(opts.fileName) : '',
        docInfo: compactDocInfo,
        signatures: {
          signed,
          count: sigCount,
          locked: Boolean(this.lockedBySignature),
        },
      },
      commonData,
      budget: {
        maxChars,
        totalParagraphs: totalParagraphsAll,
        paragraphsShown: paragraphsShownAll,
        paragraphsTruncated: anyParaTruncated,
        totalAnnotations: totalAnnotsAll,
        annotationsShown: annotationsShownAll,
        annotationsTruncated: annotationsShownAll < totalAnnotsAll,
      },
      pages,
    };
    if (selection) result.selection = selection;
    return result;
  },

  _normalizeAnnotCategory(a) {
    if (!a) return 'highlight';
    const sub = String(a.subtype || '').toLowerCase();
    const rawCat = String(a.category || '').toLowerCase();
    if (sub === 'note' || sub === 'text' || sub === 'freetext' || rawCat === 'note') return 'note';
    if (rawCat === 'path' || rawCat === 'drawing' || ['pen', 'ink', 'freehand', 'rectangle', 'rect', 'line', 'arrow', 'oval', 'polygon', 'cloud'].includes(sub)) {
      return 'drawing';
    }
    return 'highlight';
  },

  /**
   * 执行 AI 返回的结构化编辑指令数组（支持多轮对话微调当前 OFD，全部进入撤销栈）
   */
};
