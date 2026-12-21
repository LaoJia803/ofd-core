// ==================== 段落排版、国标规范化、防重叠重排与末页版记 ====================

import { collectPageParagraphs } from '../text/model.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export const layoutMethods = {
  async addFooterRecord(opts = {}) {
    if (!this.session || !this.isDocMutable()) {
      this._ensureEditable();
      return { ok: false, reason: '文档未加载或处于只读锁定状态' };
    }
    await this.commitTextEdit();
    const rawCc = String(opts.cc || '').trim();
    const ccText = rawCc ? (/^抄送[：:]/.test(rawCc) ? rawCc : `抄送：${rawCc}`) : '';
    const printOrg = String(opts.printOrg || '').trim();
    const rawDate = String(opts.printDate || '').trim();
    const printDate = rawDate ? (/印发$/.test(rawDate) ? rawDate : `${rawDate}印发`) : '';
    if (!ccText && !printOrg && !printDate) {
      this._notice('请至少填写抄送、印发机关或印发日期中的一项。', 'warn');
      return { ok: false, reason: '请至少填写抄送、印发机关或印发日期中的一项' };
    }

    const lastPi = Math.max(0, this.session.pages.length - 1);
    let targetPi = opts.page != null && Number(opts.page) >= 1
      ? clamp(Number(opts.page) - 1, 0, lastPi)
      : lastPi;
    const slot = this.pageSlots[targetPi] || this.pageSlots[0];
    const pageW = (slot && slot.box && slot.box.w) || 210;
    const pageH = (slot && slot.box && slot.box.h) || 297;
    const xLeft = 28;
    const w = Math.max(80, pageW - 54);
    const size = 4.94; // 四号仿宋 14pt
    const lineStep = size * 1.55;
    const charsPerLine = Math.max(10, Math.floor((w - size * 2) / size));
    const ccLineCount = ccText ? Math.max(1, Math.ceil(Array.from(ccText).length / charsPerLine)) : 0;
    const ccBlockH = ccText ? (ccLineCount * lineStep + 3.2) : 0;
    const printBlockH = (printOrg || printDate) ? (lineStep + 3.2) : 0;
    const totalH = ccBlockH + printBlockH + 2.4;
    const contentBottomY = pageH - 35;

    // 检测目标页当前内容底边，若空间不足且未强行指定页码，自动新增末页放置版记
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
        fillColor: '#000000',
        stroke: false,
      });
    };

    // 1. 顶部粗横线（0.35mm）
    await addRule(curY, 0.35);
    curY += 1.6;

    // 2. 抄送行（左空一字）+ 中间细横线（0.25mm）
    if (ccText) {
      const bh = ccLineCount * lineStep;
      const ccId = await this.session.insertTextObject(targetPi, {
        text: ccText,
        fontName: 'FangSong',
        size,
        color: '#000000',
        align: 'left',
        lineHeight: lineStep,
        box: { x: xLeft + size, y: curY, w: Math.max(40, w - size * 2), h: bh },
      });
      this.freeTextBoxIds.add(String(ccId));
      curY += bh + 1.4;
      if (printOrg || printDate) {
        await addRule(curY, 0.25);
        curY += 1.6;
      }
    }

    // 3. 印发机关（左空一字）与印发日期（右空一字）
    if (printOrg) {
      const orgId = await this.session.insertTextObject(targetPi, {
        text: printOrg,
        fontName: 'FangSong',
        size,
        color: '#000000',
        align: 'left',
        box: { x: xLeft + size, y: curY, w: w * 0.6, h: lineStep },
      });
      this.freeTextBoxIds.add(String(orgId));
    }
    if (printDate) {
      const estW = Array.from(printDate).reduce((s, ch) => s + (ch.charCodeAt(0) > 127 ? size : size * 0.56), 0);
      const rx = Math.max(xLeft + w * 0.4, xLeft + w - size - estW);
      const dateId = await this.session.insertTextObject(targetPi, {
        text: printDate,
        fontName: 'FangSong',
        size,
        color: '#000000',
        align: 'left',
        box: { x: rx, y: curY, w: estW + size * 0.6, h: lineStep },
      });
      this.freeTextBoxIds.add(String(dateId));
    }
    if (printOrg || printDate) {
      curY += lineStep + 1.4;
    }

    // 4. 底部粗横线（0.35mm）
    await addRule(curY, 0.35);

    this._pushHistory();
    await this._reloadAndRenderPage(targetPi);
    this._emitState();
    this._notice(`已在第 ${targetPi + 1} 页底部添加国标版记。`, 'ok');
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
    const touchedPages = new Set();
    const pendingReconciles = [];
    let firstHit = null;

    for (let pi = 0; pi < this.session.pages.length; pi++) {
      const parsed = await this._ensurePageParsed(pi);
      if (!parsed) continue;
      const slot = this.pageSlots[pi] || this.pageSlots[0];
      const pageW = (slot && slot.box && slot.box.w) || 210;
      const pageH = (slot && slot.box && slot.box.h) || 297;
      const contentX = 28;
      const contentW = Math.max(80, pageW - 54);

      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
        .slice()
        .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));

      for (let bi = 0; bi < blocks.length; bi++) {
        const blk = blocks[bi];
        const txt = (blk.lines || []).map((l) => (l.runs || []).map((r) => r.text || '').join('')).join('').trim();
        if (!txt || !blk.box) continue;

        // 跳过红头机关名、底栏版记、页码以及多栏并排单元格/图注
        const col = String(blk.color || '').toLowerCase();
        if (col === '#cc0000' || col === '#dc2626' || (blk.size || 0) >= 9.0) continue;
        if (/^抄送[：:]/.test(txt) || /印发$/.test(txt) || blk.box.y >= pageH - 42) continue;
        if (/^[—\-\s第]*\d+[\s页—\-]*$/.test(txt)) continue;
        const hasSideSibling = blocks.some((other, oi) => oi !== bi && other.box && Math.abs(other.box.y - blk.box.y) <= 3.5);
        if (hasSideSibling) continue;

        // 捕获该段原有批注（高亮/下划线/删除线反推锚点文字，图形/便签记录位移），排版重折行后精准重贴
        const origBoxSnap = { ...blk.box };
        const captured = this._captureParagraphAnnotations(pi, blk);

        // 按 GB/T 9704 规则判定段落语义角色
        let spec = null;
        if (pi === 0 && bi <= 2 && /[〔\[【]\d{4}[〕\]】].*号$/.test(txt)) {
          spec = { fontName: 'FangSong', size: 5.2, bold: false, align: 'center', indent: 0, lineHeight: 1.5, x: contentX, w: contentW };
        } else if (
          pi === 0 && bi <= 2 && txt.length >= 4 && txt.length <= 48 && !/[。；]$/.test(txt) &&
          ((blk.size || 0) >= 6.0 || /^(关于.+的(通知|请示|报告|函|决定|意见|批复|通报|公告)|.+会议纪要)$/.test(txt))
        ) {
          spec = { fontName: 'SimSun', size: 7.76, bold: true, align: 'center', indent: 0, lineHeight: 1.5, x: contentX, w: contentW };
        } else if (/^[一二三四五六七八九十]+、/.test(txt)) {
          spec = { fontName: 'SimHei', size: 5.64, bold: false, align: 'left', indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
        } else if (/^（[一二三四五六七八九十]+）/.test(txt)) {
          spec = { fontName: 'KaiTi', size: 5.64, bold: false, align: 'left', indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
        } else if (/^\d{4}年\d{1,2}月\d{1,2}日$/.test(txt)) {
          spec = { fontName: 'FangSong', size: 5.64, bold: false, align: 'right', indent: 0, lineHeight: 1.65, x: contentX, w: contentW - 12 };
        } else if (/[：:]$/.test(txt) && txt.length <= 36 && !/如下[：:]$/.test(txt) && !/^[（(\d]/.test(txt)) {
          spec = { fontName: 'FangSong', size: 5.64, bold: false, align: 'left', indent: 0, lineHeight: 1.65, x: contentX, w: contentW };
        } else {
          spec = { fontName: 'FangSong', size: 5.64, bold: false, align: 'left', indent: 2, lineHeight: 1.65, x: contentX, w: contentW };
        }

        const cleanTxt = spec.indent > 0 ? txt.replace(/^[ \u3000]+/, '') : txt;
        const nextLines = [{
          indent: spec.indent * spec.size,
          runs: [{
            text: cleanTxt,
            fontName: spec.fontName,
            forceFontName: spec.fontName,
            size: spec.size,
            bold: spec.bold,
            italic: false,
            color: '#000000',
            charWidths: null,
          }],
        }];
        const nextBlk = {
          ...blk,
          fontName: spec.fontName,
          size: spec.size,
          bold: spec.bold,
          italic: false,
          color: '#000000',
          align: spec.align,
          lineStep: spec.size * spec.lineHeight,
          box: {
            x: spec.x,
            y: blk.box.y,
            w: spec.w,
            h: 0,
          },
          lines: nextLines,
        };
        const wrapW = Math.max(spec.w - spec.size * 0.6, spec.size * 4);
        const resRep = await this.session.replaceParagraphModel(pi, blk.ids, nextBlk, wrapW);
        const newIds = resRep
          ? (Array.isArray(resRep.newIds) && resRep.newIds.length ? resRep.newIds.map(String) : (resRep.newId ? [String(resRep.newId)] : []))
          : [];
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
      // 国标排版导致字号/折行变化后，按新行逐字坐标重贴高亮/下划线/删除线，并平移图形批注
      const annotTouched = new Set();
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
      await this.relayoutDocument({ gap: 3.0, skipHistory: true, modifiedPages: Array.from(touchedPages) });
      this._pushHistory();
      this._emitState();
      this._notice(`已按 GB/T 9704 规范排版 ${formatted} 个段落。`, 'ok');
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
    if (['parallel', 'above', 'below'].includes(opts.flowMode)) patch.flowMode = opts.flowMode;
    if (!Object.keys(patch).length) return { count: 0 };

    // 若未指定 target/objId/位置对齐 且当前正好处于段落编辑态，直接对当前编辑段落应用原生样式
    if (!opts.target && !opts.objId && !patch.alignTo && patch.x == null && patch.y == null && patch.w == null && this.activeTextEdit && this.activeTextEdit.svgEditor) {
      this.activeTextEdit.svgEditor.applyStyle(patch);
      await this.commitTextEdit();
      return { count: 1 };
    }

    await this.commitTextEdit();
    const targetRaw = String(opts.target || '').trim();
    const normStr = (s) => String(s || '').replace(/\s+/g, '').replace(/[×✕✖]/g, 'x').toLowerCase();
    const normTarget = normStr(targetRaw);

    const targets = []; // [{ pi, blk, idx, pageBlocks }]
    const pageIndices = opts.pageIndex != null
      ? [opts.pageIndex]
      : Array.from({ length: this.session.pages.length }, (_, i) => i);

    for (const pi of pageIndices) {
      const parsed = await this._ensurePageParsed(pi);
      if (!parsed) continue;
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
        .slice()
        .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));
      if (opts.objId) {
        const idx = blocks.findIndex((b) => (b.ids || []).map(String).includes(String(opts.objId)));
        if (idx >= 0) targets.push({ pi, blk: blocks[idx], idx, pageBlocks: blocks });
      } else if (opts.paraIndex != null && Number(opts.paraIndex) >= 1) {
        const pIdx = Number(opts.paraIndex) - 1;
        if ((opts.pageIndex != null || pi === (this.pageIndex || 0)) && pIdx < blocks.length) {
          targets.push({ pi, blk: blocks[pIdx], idx: pIdx, pageBlocks: blocks });
        }
      } else if (targetRaw === 'all') {
        blocks.forEach((blk, idx) => targets.push({ pi, blk, idx, pageBlocks: blocks }));
      } else if (targetRaw === 'first') {
        if (pi === (this.pageIndex || 0) && blocks.length) {
          targets.push({ pi, blk: blocks[0], idx: 0, pageBlocks: blocks });
        }
      } else if (!targetRaw || targetRaw === 'last') {
        // 显式指定 pageIndex 时取该页末段；未指定页码时统一由下方逻辑定位全文档最后一个非空页的末段
        if (opts.pageIndex != null && blocks.length) {
          const lastIdx = blocks.length - 1;
          targets.push({ pi, blk: blocks[lastIdx], idx: lastIdx, pageBlocks: blocks });
        }
      } else {
        const idClean = targetRaw.replace(/^#/, '');
        const isIdQuery = /^\d+$/.test(idClean);
        blocks.forEach((blk, idx) => {
          if (isIdQuery && (blk.ids || []).map(String).includes(idClean)) {
            targets.push({ pi, blk, idx, pageBlocks: blocks });
            return;
          }
          const fullText = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('');
          if (fullText.includes(targetRaw) || (normTarget && normStr(fullText).includes(normTarget))) {
            targets.push({ pi, blk, idx, pageBlocks: blocks });
          }
        });
      }
    }

    // 若 target='last' 在当前页没找到，回退到文档最后一个非空页的视觉最后一段
    if (!targets.length && (!targetRaw || targetRaw === 'last')) {
      for (let pi = this.session.pages.length - 1; pi >= 0; pi--) {
        const parsed = await this._ensurePageParsed(pi);
        if (!parsed) continue;
        const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
          .slice()
          .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));
        if (blocks.length) {
          const lastIdx = blocks.length - 1;
          targets.push({ pi, blk: blocks[lastIdx], idx: lastIdx, pageBlocks: blocks });
          break;
        }
      }
    }

    if (!targets.length) return { count: 0 };

    const touchedPages = new Set();
    const pendingReconciles = [];
    const idMap = new Map();
    let firstHit = null;
    for (const { pi, blk, idx, pageBlocks } of targets) {
      // 记录修改前的原始段落宽度，供 _groupLogicalLines 判断旧换行是否属于硬换行（避免变宽后把旧软折行误判为硬换行）
      const origBoxW = (blk.box && blk.box.w) || 150;
      const origBoxSnap = blk.box ? { ...blk.box } : { x: 0, y: 0, w: origBoxW, h: 0 };
      const captured = this._captureParagraphAnnotations(pi, blk);
      const nextFlowMode = patch.flowMode || this.getParagraphFlowMode(blk.ids);
      // 处理相对参考段落的水平对齐（如“最后一段左对齐前一段”）
      if (patch.alignTo && pageBlocks && pageBlocks.length) {
        let refBlk = null;
        if (patch.alignTo === 'prev' && idx > 0) {
          refBlk = pageBlocks[idx - 1];
        } else if (patch.alignTo === 'next' && idx + 1 < pageBlocks.length) {
          refBlk = pageBlocks[idx + 1];
        } else if (patch.alignTo === 'first') {
          refBlk = pageBlocks[0];
        } else {
          const normRef = normStr(patch.alignTo);
          refBlk = pageBlocks.find((b) => {
            const ft = (b.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('');
            return ft.includes(patch.alignTo) || (normRef && normStr(ft).includes(normRef));
          });
        }
        if (refBlk && refBlk.box) {
          const edge = patch.edge || 'left';
          if (edge === 'width') {
            blk.box = { ...blk.box, x: refBlk.box.x, w: refBlk.box.w };
            patch.w = refBlk.box.w;
          } else if (edge === 'right') {
            blk.box = { ...blk.box, x: Math.max(0, refBlk.box.x + refBlk.box.w - blk.box.w) };
          } else if (edge === 'center') {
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
        blk.box = { ...blk.box, w: clamp(patch.w, 20, maxPageW) };
      }
      const oldSz = blk.size || 4.2;
      const sz = patch.size || oldSz;
      if (patch.size) {
        blk.size = sz;
        // 仅修改字号未指定行高时，按比例同步缩放行步进，防止字变大后行重叠或字变小后行距过大
        if (!patch.lineHeight) {
          const ratio = clamp((blk.lineStep || oldSz * 1.5) / oldSz, 1.35, 1.85);
          blk.lineStep = sz * ratio;
        }
      }
      if (patch.align) blk.align = patch.align;
      if (patch.lineHeight) blk.lineStep = sz * patch.lineHeight;

      // 将各行 runs 更新样式；若需重排，按硬换行/子段首行缩进分组，保留子段换行而不暴力拼成一段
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

      const oldIndent = (blk.lines[0] && blk.lines[0].indent) || 0;
      const firstIndent =
        patch.firstLineIndentChars != null
          ? patch.firstLineIndentChars * sz
          : (patch.size && oldIndent > 0 ? (oldIndent / oldSz) * sz : oldIndent);

      const needReflow =
        patch.firstLineIndentChars != null || patch.size != null || patch.fontName != null || patch.w != null;

      if (needReflow) {
        const grouped = this._groupLogicalLines(blk, origBoxW);
        if (grouped.length) {
          grouped[0].indent = firstIndent;
          // 若设置了首行缩进 > 0，顺手清除段首可能存在的伪缩进空格
          if (patch.firstLineIndentChars != null && patch.firstLineIndentChars > 0 && grouped[0].runs.length) {
            grouped[0].runs[0].text = String(grouped[0].runs[0].text || '').replace(/^[ \u3000]+/, '');
          }
        }
        blk.lines = grouped;
        // 清除旧盒高以便按新字号与折行结果精确重算 Boundary 高度
        blk.box = { ...blk.box, h: 0 };
      }

      // buildTextObjectXml 会额外留出 sz * 0.6 右安全边距，因此按目标框宽折行时预扣除该余量，确保最终盒宽严格等于目标宽
      const wrapW = needReflow
        ? Math.max((blk.box.w || 150) - (patch.w != null ? sz * 0.6 : 0), sz * 4)
        : 0;
      const resRep = await this.session.replaceParagraphModel(pi, blk.ids, blk, wrapW);
      const newIds = resRep
        ? (Array.isArray(resRep.newIds) && resRep.newIds.length ? resRep.newIds.map(String) : (resRep.newId ? [String(resRep.newId)] : []))
        : [];
      if (newIds.length) {
        for (const oid of blk.ids || []) idMap.set(String(oid), newIds[0]);
      }
      for (const oid of blk.ids || []) this.paraFlowModes.delete(String(oid));
      if (newIds.length) {
        this.setParagraphFlowMode(newIds, nextFlowMode);
        if (nextFlowMode === 'above') {
          for (const nid of newIds) await this.session.reorderObjectLayer(pi, nid, 'front');
        } else if (nextFlowMode === 'below') {
          for (const nid of newIds) await this.session.reorderObjectLayer(pi, nid, 'back');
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
    // 改字号/宽度重排后自动重贴或平移原有批注
    const annotTouched = new Set();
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
    // 字号/行高/缩进变更导致段落变高时，自动消除与下方段落的遮挡重叠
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
    const boxW = (refBoxW != null && refBoxW > 0) ? refBoxW : ((blk.box && blk.box.w) ? blk.box.w : 150);
    const groups = [];
    for (let li = 0; li < lines.length; li++) {
      const ln = lines[li];
      const txt = (ln.runs || []).map((r) => r.text || '').join('');
      const prev = li > 0 ? lines[li - 1] : null;
      const prevTxt = prev ? (prev.runs || []).map((r) => r.text || '').join('').trimEnd() : '';
      const prevW = prev ? (prev.width || (prev.indent || 0) + prevTxt.length * sz * 0.9) : 0;
      const startsNewPara =
        li === 0 ||
        (ln.indent || 0) >= sz * 0.8 ||
        /^\s*(?:（[一二三四五六七八九十]+）|[一二三四五六七八九十]+、|\d+[.、])/.test(txt) ||
        (prev && /[。！？：:；;]$/.test(prevTxt) && prevW < boxW * 0.82);

      if (startsNewPara || !groups.length) {
        groups.push({
          ...ln,
          runs: (ln.runs || []).map((r) => ({ ...r, charWidths: null })),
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
      if (!parsed) { pi++; continue; }
      const slot = this.pageSlots[pi];
      const pageH = (slot && slot.box && slot.box.h) || 297;
      const topMargin = 35;

      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
        .slice()
        .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));

      // 探测本页底部页码（如 "— 1 —"）顶边，动态收紧正文底边距确保正文绝不压住页码
      let bottomLimit = pageH - 28;
      const isPageNumBlock = (b) => {
        if (!b || !b.box) return false;
        const txt = (b.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('').trim();
        return b.box.y >= pageH - 34 && /^[\s—\-–\d页共第/]+$/.test(txt);
      };
      for (const b of blocks) {
        if (isPageNumBlock(b)) {
          bottomLimit = Math.min(bottomLimit, b.box.y - 3.0);
        }
      }

      // 过滤掉页面底部页码、旋转文字以及「置于上方/置于下方」浮动段落，只对平行正文流做避让顺推
      const flowBlocks = blocks.filter(
        (b) => b.box && !b.rotationDeg && !isPageNumBlock(b) && this.getParagraphFlowMode(b.ids) === 'parallel',
      );
      const pageAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : [])
        .filter((a) => a.pageIndex === pi && !this._isSystemAnnot(a) && a.boundary);
      const handledAnnotIds = new Set();

      const placed = []; // [{ x, y, w, h }]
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
        const linesEstH = blk.lines && blk.lines.length > 1
          ? (blk.lines.length - 1) * stepEst + szEst * 1.25
          : szEst * 1.25;
        const bh = Math.max(blk.box.h || 0, linesEstH);

        // 一旦本页前面的某个段落已溢出迁往下一页，后续所有段落必须按原阅读顺序一并迁走，绝不允许后段超车留在前页
        if (overflowStarted) {
          overflowBlocks.push({ blk, bh });
          continue;
        }

        // 查找上方与当前段落水平有交集的已放置段落的最大底边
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
          dy = (maxPrevBottom + minGap) - by;
          newY = by + dy;
        }

        // 本页被修改过（含自身扩写导致 dy===0 但底边压过页码线）或因上方推挤超过页底安全线时，触发有序跨页
        const exceedsSafeBottom = newY + bh > bottomLimit + 0.5;
        const shouldOverflow =
          placed.length > 0 &&
          ((isPageActive && exceedsSafeBottom) || (dy > 0.15 && exceedsSafeBottom) || newY + bh > pageH - 10);

        if (shouldOverflow) {
          overflowStarted = true;
          overflowBlocks.push({ blk, bh });
          continue;
        }

        if (dy > 0.15) {
          for (const id of blk.ids || []) {
            await this.session.shiftObjectY(pi, String(id), dy);
          }
          // 同步平移归属于该段落的批注（高亮/下划线/删除线/画笔/便签）
          for (const a of pageAnnots) {
            if (handledAnnotIds.has(a.id)) continue;
            if (this._rectsOverlap(a.boundary, blk.box, 2.0)) {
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
        // 标记下一页为已修改，确保下一页迭代也会严格检查底部溢出并继续级联
        modifiedSet.add(pi + 1);

        // 计算即将迁入下一页的块总高
        let insertH = 0;
        for (let oi = 0; oi < overflowBlocks.length; oi++) {
          insertH += overflowBlocks[oi].bh + (oi > 0 ? minGap : 0);
        }
        // 若下一页已有靠近顶部的正文，先整体向下腾出足额空间（避开页码，并同步平移下一页原有批注）
        const nextParsed = pi + 1 < (this.ofd.document.pages || []).length ? await this._ensurePageParsed(pi + 1) : null;
        if (nextParsed) {
          const nextBlocks = collectPageParagraphs(nextParsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
            .filter((b) => b.box && !b.rotationDeg && !isPageNumBlock(b) && this.getParagraphFlowMode(b.ids) === 'parallel');
          if (nextBlocks.length) {
            const minNextY = Math.min(...nextBlocks.map((b) => b.box.y));
            const neededTop = topMargin + insertH + minGap;
            if (minNextY < neededTop) {
              const pushDy = neededTop - minNextY;
              const shiftedIds = new Set();
              const nextAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : [])
                .filter((a) => a.pageIndex === pi + 1 && !this._isSystemAnnot(a) && a.boundary);
              const nextHandled = new Set();
              for (const nb of nextBlocks) {
                for (const id of nb.ids || []) {
                  if (!shiftedIds.has(String(id))) {
                    shiftedIds.add(String(id));
                    await this.session.shiftObjectY(pi + 1, String(id), pushDy);
                  }
                }
                for (const a of nextAnnots) {
                  if (nextHandled.has(a.id)) continue;
                  if (this._rectsOverlap(a.boundary, nb.box, 2.0)) {
                    nextHandled.add(a.id);
                    await this.session.shiftAnnotationY(pi + 1, a.id, pushDy, a.annotPath);
                  }
                }
              }
            }
          }
        }
        // 逐段将溢出段落及归属批注按原顺序迁至下一页顶部
        let curY = topMargin;
        for (const item of overflowBlocks) {
          const dyMove = curY - item.blk.box.y;
          await this.session.moveObjectsToPage(pi, pi + 1, item.blk.ids, dyMove);
          for (const a of pageAnnots) {
            if (handledAnnotIds.has(a.id)) continue;
            if (this._rectsOverlap(a.boundary, item.blk.box, 2.0)) {
              handledAnnotIds.add(a.id);
              await this.session.moveAnnotationToPage(pi, a.id, pi + 1, dyMove, a.annotPath);
            }
          }
          curY += item.bh + minGap;
          totalMoved++;
        }
        pageModified = true;
        anyChanged = true;
        // 跨页迁移后先重建 OFD 内存视图，确保下一页迭代能读到刚迁入的段落并继续级联排布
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
  },
};
