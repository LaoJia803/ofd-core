// ==================== 全文查找、批量替换与局部富文本样式 ====================

import { collectPageParagraphs } from '../text/model.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export const searchReplaceMethods = {
  _clearFindLayerEls() {
    for (const slot of this.pageSlots) {
      if (!slot || !slot.overlayEl) continue;
      const old = slot.overlayEl.querySelector('.ofd-find-layer');
      if (old && old.parentNode) old.parentNode.removeChild(old);
    }
  },

  clearFindHighlights() {
    this._clearFindLayerEls();
    this._findMatches = [];
    this._findIndex = -1;
    this._findQuery = '';
  },

  async _renderFindHighlights(scrollToActive = false) {
    this._clearFindLayerEls();
    const matches = this._findMatches || [];
    if (!matches.length) return;
    const activeIdx = clamp(this._findIndex, 0, matches.length - 1);
    this._findIndex = activeIdx;
    const active = matches[activeIdx];

    if (scrollToActive && active && this.pageSlots[active.pageIndex]) {
      this.scrollToPage(active.pageIndex, true);
      if (!this.pageSlots[active.pageIndex].rendered) {
        await this._renderPageSlot(active.pageIndex);
      }
    }

    const byPage = new Map();
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      if (!byPage.has(m.pageIndex)) byPage.set(m.pageIndex, []);
      byPage.get(m.pageIndex).push({ match: m, idx: i });
    }

    for (const [pIdx, arr] of byPage.entries()) {
      const slot = this.pageSlots[pIdx];
      if (!slot || !slot.overlayEl || !slot.rendered) continue;
      const scale = this._pxPerMm(pIdx);
      const layer = document.createElement('div');
      layer.className = 'ofd-find-layer';
      layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:34;';
      for (const { match, idx } of arr) {
        const isAct = idx === activeIdx;
        const rects = Array.isArray(match.rects) && match.rects.length ? match.rects : [match.rect];
        for (const r of rects) {
          if (!r) continue;
          const el = document.createElement('div');
          el.className = 'ofd-find-match' + (isAct ? ' ofd-find-match-active' : '');
          el.style.cssText =
            `position:absolute;left:${r.x * scale - 1}px;top:${r.y * scale - 1}px;` +
            `width:${Math.max(8, r.w * scale + 2)}px;height:${Math.max(10, r.h * scale + 2)}px;` +
            `border-radius:2px;pointer-events:none;box-sizing:border-box;` +
            (isAct
              ? 'background:rgba(249,115,22,0.34);border:1.5px solid #ea580c;z-index:2;'
              : 'background:rgba(250,204,21,0.32);border:1px solid rgba(202,138,4,0.55);');
          layer.appendChild(el);
        }
      }
      slot.overlayEl.appendChild(layer);
    }
  },

  async findText(query, opts = {}) {
    if (!this.session) return { total: 0, current: 0 };
    const q = String(query || '');
    const matchCase = Boolean(opts.matchCase);
    this._findQuery = q;
    this._findOpts = { matchCase };
    if (!q) {
      this.clearFindHighlights();
      return { total: 0, current: 0 };
    }

    const needle = matchCase ? q : q.toLowerCase();
    const compactNeedle = needle.replace(/\s+/g, '');
    const matches = [];
    const pageCount = this.session.pages.length;

    // 在整段拼接文本上匹配（支持跨行高亮/下划线/删除线/涂黑与 Ctrl+F 跨行查找），并按行切片计算精确矩形数组
    for (let pi = 0; pi < pageCount; pi++) {
      const parsed = await this._ensurePageParsed(pi);
      if (!parsed) continue;
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      for (let bi = 0; bi < blocks.length; bi++) {
        const blk = blocks[bi];
        const sz = blk.size > 0 ? blk.size : 4.2;
        const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;

        const lineInfos = [];
        let paraText = '';
        for (let li = 0; li < blk.lines.length; li++) {
          const ln = blk.lines[li];
          const runs = ln.runs || [];
          const lineText = runs.map((r) => r.text || '').join('');
          if (!lineText) continue;
          const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, Array.from(lineText).length * sz * 0.85);
          const totalUnits = Array.from(lineText).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
          const unitW = lineW / totalUnits;
          // 优先采集 OFD 原始逐字物理坐标（Boundary + TextCode.X + DeltaX），消除英文/标点/多对象拼行带来的高亮偏移
          let charCoords = [];
          let hasExactCoords = true;
          for (const r of runs) {
            const rt = r.text || '';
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
            xBase: (ln.box && Number.isFinite(ln.box.x)) ? ln.box.x : (blk.box.x + (ln.indent || 0)),
            y: (ln.box && Number.isFinite(ln.box.y)) ? ln.box.y : (blk.box.y + li * step),
            h: (ln.box && ln.box.h > 0) ? Math.max(sz * 1.15, ln.box.h) : Math.max(sz * 1.25, 4.2),
            unitW,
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

        // 若精确匹配未命中，回退到忽略空白字符的跨行模糊匹配（兼容段落内多余空格/换行符）
        if (!spans.length && compactNeedle.length >= 2) {
          let compactPara = '';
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
              h: info.h,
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
            rects,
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
      const txt = r.text || '';
      const rStart = offset;
      const rEnd = offset + txt.length;
      offset = rEnd;
      if (rEnd <= startIdx || rStart >= endIdx) {
        out.push({ ...r, charWidths: null });
        continue;
      }
      const left = startIdx > rStart ? txt.slice(0, startIdx - rStart) : '';
      const right = endIdx < rEnd ? txt.slice(endIdx - rStart) : '';
      const nextText = left + (!inserted ? replacement : '') + right;
      inserted = true;
      if (nextText.length > 0 || out.length === 0) {
        out.push({ ...r, text: nextText, charWidths: null });
      }
    }
    return out.length ? out : [{ ...runs[0], text: replacement, charWidths: null }];
  },

  async replaceCurrentMatch(replacement = '') {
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
    this._notice(`已替换 1 处匹配内容。`, 'ok');
    return { ...next, replaced: 1 };
  },

  async replaceAllMatches(query, replacement = '', opts = {}) {
    if (!this._ensureEditable()) return { replaced: 0 };
    await this.commitTextEdit();
    const q = String(query || this._findQuery || '');
    if (!q) return { replaced: 0 };
    const matchCase = Boolean(opts.matchCase);
    const needle = matchCase ? q : q.toLowerCase();
    const rep = String(replacement);
    const targetId = opts.targetId ? String(opts.targetId).replace(/^#/, '').trim() : '';
    const targetPageIdx = opts.pageIndex != null ? clamp(Number(opts.pageIndex), 0, this.session.pages.length - 1) : null;
    const targetParaIdx = opts.paraIndex != null && Number(opts.paraIndex) >= 1 ? Number(opts.paraIndex) - 1 : null;
    let replaced = 0;
    const touchedPages = new Set();
    const idMap = new Map();
    let firstHit = null;

    const pageIndices = targetPageIdx != null
      ? [targetPageIdx]
      : Array.from({ length: this.session.pages.length }, (_, i) => i);

    for (const pi of pageIndices) {
      const parsed = await this._ensurePageParsed(pi);
      if (!parsed) continue;
      let blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      if (targetParaIdx != null) {
        blocks = blocks
          .slice()
          .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));
        blocks = blocks[targetParaIdx] ? [blocks[targetParaIdx]] : [];
      }
      for (const blk of blocks) {
        if (targetId && !(blk.ids || []).map(String).includes(targetId)) continue;
        let blkChanged = false;
        let blkCrossReflow = false;
        for (let li = 0; li < blk.lines.length; li++) {
          const ln = blk.lines[li];
          let lineText = (ln.runs || []).map((r) => r.text || '').join('');
          let hay = matchCase ? lineText : lineText.toLowerCase();
          // 从后往前替换，避免索引偏移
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
        // 兜底：若目标子串跨行（折行处被拆成两行），在整段合并文本上做跨行替换并按段落框宽自动折行重排
        if (!blkChanged && blk.lines.length > 1) {
          const lineTexts = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || '').join(''));
          const fullText = lineTexts.join('');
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
        // 二次兜底（AI 改字/删字场景）：忽略空格差异与全半角乘号 X/× 差异匹配
        if (!blkChanged && opts.fuzzySpace) {
          const normChar = (ch) => {
            if (/\s/.test(ch)) return '';
            if (ch === '×' || ch === '✕' || ch === '✖') return 'x';
            return matchCase ? ch : ch.toLowerCase();
          };
          const fullText = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('');
          const normChars = [];
          const idxMap = [];
          for (let i = 0; i < fullText.length; i++) {
            const nc = normChar(fullText[i]);
            if (nc) {
              normChars.push(nc);
              idxMap.push(i);
            }
          }
          const normHay = normChars.join('');
          const normNeedle = Array.from(q).map(normChar).join('');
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
          const remaining = blk.lines
            .map((ln) => (ln.runs || []).map((r) => r.text || '').join(''))
            .join('')
            .trim();
          if (!remaining) {
            // 整段文字被清空（如“删除文号”），直接从页面 XML 逐个删除该段落图元，不留空虚线框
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
            const newMainId = repRes && (repRes.newId || (repRes.newIds && repRes.newIds[0]));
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
      // 替换后若某段变长导致遮挡下方段落或压住页码，自动向下推开并按序跨页重排，防止文字重叠
      await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: Array.from(touchedPages) });
      this._pushHistory();
      this._emitState();
      this.clearFindHighlights();
      this._notice(`已全部替换 ${replaced} 处「${q}」。`, 'ok');
    } else {
      this._notice(`未找到匹配「${q}」的内容。`, 'info');
    }
    return { replaced, idMap, firstHit };
  },

  /**
   * 局部富文本样式修改：精准定位页面中匹配的文字子串，仅对该子串切分 Run 并应用颜色/加粗/斜体/字体/字号，
   * 保留同一段落其余文字原有样式不变。
   */
  async styleTextMatches(query, stylePatch = {}, opts = {}) {
    if (!this._ensureEditable()) return { styled: 0, idMap: new Map() };
    await this.commitTextEdit();
    const q = String(query || '').trim();
    if (!q || !Object.keys(stylePatch).length) return { styled: 0, idMap: new Map() };

    const matchCase = Boolean(opts.matchCase);
    const needle = matchCase ? q : q.toLowerCase();
    const targetPageIdx = opts.pageIndex != null ? opts.pageIndex : null;
    const targetId = opts.targetId ? String(opts.targetId).replace(/^#/, '') : '';
    let styled = 0;
    const touchedPages = new Set();
    const idMap = new Map();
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
        const txt = r.text || '';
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

    const pageIndices = targetPageIdx != null
      ? [clamp(targetPageIdx, 0, this.session.pages.length - 1)]
      : Array.from({ length: this.session.pages.length }, (_, i) => i);

    for (const pi of pageIndices) {
      const parsed = await this._ensurePageParsed(pi);
      if (!parsed) continue;
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      for (const blk of blocks) {
        if (targetId && !(blk.ids || []).map(String).includes(targetId)) continue;
        let blkChanged = false;
        for (let li = 0; li < blk.lines.length; li++) {
          const ln = blk.lines[li];
          const lineText = (ln.runs || []).map((r) => r.text || '').join('');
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
          const newMainId = repRes && (repRes.newId || (repRes.newIds && repRes.newIds[0]));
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
  },

};
