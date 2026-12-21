// ==================== 统一段落模型（Single Source of Truth） ====================
// 虚线框、逐行编辑态 DOM、局部富文本样式、以及 OFD XML 回写全部共享同一套 ParagraphModel：
//   {
//     ids: string[],
//     box: { x, y, w, h },
//     size: number,
//     lineStep: number,    // 相邻行基线/顶边步进（mm），>= size
//     fontId: string,
//     fontName: string,
//     color: string,
//     bold: boolean,
//     italic: boolean,
//     align: 'left' | 'center' | 'right',
//     lines: [{ indent: number, runs: [{ text, fontName, forceFontName, fontId, size, color, bold, italic }] }]
//   }

import { fontNameToCss, measureCharWidthsMm } from './measure.js';

function colorToHex(c) {
  if (!c) return '#000000';
  const r = Math.max(0, Math.min(255, Math.round(c.r || 0)));
  const g = Math.max(0, Math.min(255, Math.round(c.g || 0)));
  const b = Math.max(0, Math.min(255, Math.round(c.b || 0)));
  return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

// 判断 CTM 是否包含旋转、错切或翻转；纯单位矩阵 / 纯正向缩放（如 PDF 转 OFD 的 pt→mm 缩放）仍属正常横排文字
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

// 从单个 TextObject 提取其内部所有逻辑行（兼容单行与含多条不同 Y 坐标 TextCode 的多行对象）
function extractObjectVisualLines(obj, doc) {
  const size = effectiveFontSize(obj);
  const font = (doc && doc.res && doc.res.fonts && doc.res.fonts[obj.fontId]) || {};
  const fontName = font.fontName || 'SimSun';
  const style = {
    fontId: obj.fontId || null,
    fontName,
    forceFontName: null,
    size,
    color: colorToHex(obj.fillColor),
    bold: obj.weight >= 600 || Boolean(font.bold),
    italic: Boolean(obj.italic || font.italic),
  };

  const b = obj.boundary || { x: 0, y: 0, w: size * 2, h: size * 1.2 };
  const tcs = obj.textCodes || [];
  if (!tcs.length) {
    return [{
      x0: b.x, y0: b.y, x1: b.x + b.w, y1: b.y + b.h,
      runs: [{ ...style, text: '' }],
      ids: [String(obj.id)],
    }];
  }

  // 按 TextCode.y 分组为行，同时记录每个字符的精确物理页坐标（X + DeltaX），供查找/高亮/脱敏零偏移定位
  const estCharW = (ch) => (ch.charCodeAt(0) > 127 ? size : size * 0.56);
  const estStrWidth = (s) => {
    let w = 0;
    for (const ch of Array.from(String(s || ''))) w += estCharW(ch);
    return w;
  };
  const hasSimpleCtm = Array.isArray(obj.ctm) && obj.ctm.length >= 6 && !isRotatedOrSkewedCtm(obj.ctm);
  const ctmSx = hasSimpleCtm ? (Math.abs(Number(obj.ctm[0])) || 1) : 1;
  const ctmTx = hasSimpleCtm ? (Number(obj.ctm[4]) || 0) : 0;

  // 展开 GB/T 33190 ST_Array 格式的 DeltaX（支持 "g N V" 压缩重复语法及数字数组）
  const expandOfdDelta = (raw) => {
    if (!raw) return null;
    if (Array.isArray(raw)) return raw.map((v) => Number(v) || 0);
    const tokens = String(raw).trim().split(/\s+/);
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      if (tokens[i] === 'g' && i + 2 < tokens.length) {
        const cnt = parseInt(tokens[i + 1], 10) || 0;
        const val = parseFloat(tokens[i + 2]) || 0;
        for (let c = 0; c < cnt; c++) out.push(val);
        i += 2;
      } else {
        const v = parseFloat(tokens[i]);
        if (Number.isFinite(v)) out.push(v);
      }
    }
    return out.length ? out : null;
  };

  const groups = [];
  for (let i = 0; i < tcs.length; i++) {
    const tc = tcs[i];
    const ty = Number(tc.y) || 0;
    const tx = Number(tc.x) || 0;
    const dxArr = expandOfdDelta(tc.deltaX || tc.dx);
    const hasDx = Boolean(dxArr && dxArr.length > 0);
    const tcText = tc.text || '';
    const chars = Array.from(tcText);
    const tcCoords = [];
    let curLocalX = tx;
    for (let k = 0; k < chars.length; k++) {
      const ch = chars[k];
      const advLocal = hasDx && k < dxArr.length ? (Number(dxArr[k]) || 0) : estCharW(ch) / ctmSx;
      const cw = hasDx && k < dxArr.length
        ? Math.max(size * 0.25, advLocal * ctmSx)
        : estCharW(ch);
      const px = b.x + curLocalX * ctmSx + ctmTx;
      // UTF-16 码元对齐（代理对占 2 槽，与 String.indexOf 索引严格 1:1）
      for (let u = 0; u < ch.length; u++) tcCoords.push({ x: px, w: cw });
      curLocalX += advLocal;
    }
    const tcEnd = chars.length
      ? (tcCoords[tcCoords.length - 1].x + tcCoords[tcCoords.length - 1].w) - b.x
      : tx + estStrWidth(tcText);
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
    // 单行 TextObject 使用实际文字右边界，避免居中标题或短标题拖出占满整页宽的空白虚线框与编辑框
    const lineX1 = b.x + Math.min(b.w, Math.max(g0.tx * ctmSx + ctmTx + size, g0.xEnd + size * 0.2));
    return [{
      x0: lineX0,
      y0: b.y,
      x1: Math.max(lineX0 + size, lineX1),
      y1: b.y + b.h,
      runs: [{ ...style, text: g0.text, _charCoords: g0.charCoords }],
      ids: [String(obj.id)],
    }];
  }

  // 多行 TextCode：按每条 TextCode 的实际 X/Y/DeltaX 还原每一行的物理坐标与真实宽度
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
      ids: i === 0 ? [String(obj.id)] : [],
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
    if (
      prev &&
      prev.fontName === r.fontName &&
      prev.forceFontName === r.forceFontName &&
      prev.fontId === r.fontId &&
      Math.abs(prev.size - r.size) < 0.05 &&
      prev.color === r.color &&
      prev.bold === r.bold &&
      prev.italic === r.italic
    ) {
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
  return out.length ? out : [{ ...runs[0], text: '' }];
}

/**
 * 将页面内所有 TextObject 按图层与几何位置聚合成规范的 ParagraphModel 列表
 */
export function collectPageParagraphs(parsedPage, doc, paragraphMode = true, isolatedIds = null) {
  if (!parsedPage || !parsedPage.layers) return [];
  const models = [];
  const isoSet = isolatedIds && typeof isolatedIds.has === 'function' ? isolatedIds : null;

  for (let li = 0; li < parsedPage.layers.length; li++) {
    const objs = (parsedPage.layers[li].objects || []).filter(
      (o) => o && o.type === 'text' && o.id != null,
    );
    if (!objs.length) continue;

    if (!paragraphMode) {
      for (const o of objs) {
        models.push(buildSingleObjectModel(o, doc));
      }
      continue;
    }

    // 1. 先拆出每个对象内部的视觉行：
    //    - 含旋转 CTM 的对象不参与合并
    //    - 自由文本框（isolatedIds）不参与合并
    //    - 本身已包含多行的 TextObject（如已编辑/已移动的完整段落）独立成段，绝不吞并上下靠近的其它段落
    const normalItems = [];
    for (const o of objs) {
      if (isRotatedOrSkewedCtm(o.ctm) || (isoSet && isoSet.has(String(o.id)))) {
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

    // 2. 按 Y 聚类为视觉行，同行按 X 排序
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

    // 每行内部按水平大间隔（> 3 * size，通常是表格分列）拆分成独立行段
    const segments = [];
    for (const bkt of rowBuckets) {
      bkt.items.sort((a, b) => a.x0 - b.x0);
      let cur = [bkt.items[0]];
      for (let k = 1; k < bkt.items.length; k++) {
        const prev = cur[cur.length - 1];
        const next = bkt.items[k];
        const gap = next.x0 - prev.x1;
        if (gap > Math.max(prev.size, next.size) * 3.0 || !sameParagraphStyle(prev.obj, next.obj)) {
          segments.push(cur);
          cur = [next];
        } else {
          cur.push(next);
        }
      }
      segments.push(cur);
    }

    // 构造每条行段的包围盒与合并后的 Runs（完整保留局部不同颜色/加粗！）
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
        x0, y0, x1, y1, w: x1 - x0, h: y1 - y0,
        size,
        refObj: items[0].obj,
        ids,
        runs: mergeLineRuns(runs),
      };
    });

    // 3. 纵向合并同一自然段（严格按首行缩进、短尾行、段末标点与行距一致性断段，避免靠近的两段被误合并）
    const used = new Array(segs.length).fill(false);
    const segText = (s) => s.runs.map((r) => r.text || '').join('').trim();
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
          // 规则 1：下一行右移 >= 1.2 字宽 → 新自然段首行缩进，绝不合并
          if (cand.x0 - last.x0 >= sz * 1.2) continue;
          // 规则 1b：上一行是公文一级标题（如“二、检查重点内容”）或下一行以公文标题/条目编号开头（如“（一）”“三、”“1.”“附件：”），绝不合并
          const lt0 = segText(last);
          const ct0 = segText(cand);
          const headingOrListRe = /^(?:[一二三四五六七八九十百]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+[.、．]|附件[：:])/;
          if (headingOrListRe.test(ct0)) break;
          if (group.length === 1 && /^[一二三四五六七八九十百]+、/.test(lt0) && lt0.length <= 24) break;
          if (/[；;]$/.test(lt0)) break;
          // 规则 2：当前段已有多行且最后一行明显短于本段右边界（短尾行）→ 本段已自然结束，不再吞并下方靠近的段落
          if (group.length >= 2 && groupMaxX1 - last.x1 >= sz * 3.0) break;
          // 规则 3：上一行未缩进且明显短于下一行 → 上一段已结束
          if (last.x0 - cand.x0 < sz * 0.8 && cand.x1 - last.x1 >= sz * 4.5) continue;
          // 规则 4：上一行以句末标点结尾，且明显短于本段右边界/下一行，或与下方独立对象存在明显段间距（>= 1.0 字高）→ 断段
          const lt = segText(last);
          if (/[。！？；.!?]$/.test(lt) && (gapY >= sz * 1.0 || groupMaxX1 - last.x1 >= sz * 1.5 || cand.x1 - last.x1 >= sz * 2.2)) {
            break;
          }
          // 规则 5：行距突变检测（拖动其它段落靠近时行距与段内既有行距明显不一致，不合并）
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
    x0: vl.x0, y0: vl.y0, x1: vl.x1, y1: vl.y1,
    w: vl.x1 - vl.x0, h: vl.y1 - vl.y0,
    size: obj.size > 0 ? obj.size : 3.7,
    refObj: obj,
    ids: vl.ids,
    runs: vl.runs,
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
  // 若单行 TextObject 在自身 Boundary 内具有明确首行左缩进（非居中标题），保留原始 Boundary 盒宽与左边界，确保首行缩进与等宽对齐不丢失
  if (group.length === 1 && group[0].refObj && group[0].refObj.boundary) {
    const rb = group[0].refObj.boundary;
    const leftIndent = gx0 - rb.x;
    const rightGap = (rb.x + rb.w) - gx1;
    const isCentered = leftIndent > size * 2.5 && Math.abs(leftIndent - rightGap) <= size * 2.5;
    if (leftIndent > size * 0.6 && leftIndent <= size * 4.5 && !isCentered && rb.w >= (gx1 - gx0)) {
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
      h: Math.max(size * 1.15, s.y1 - s.y0),
    },
    stepMm: idx < group.length - 1 ? Math.max(size, group[idx + 1].y0 - s.y0) : lineStep,
    runs: s.runs,
  }));

  const plainText = lines.map((ln) => ln.runs.map((r) => r.text).join('')).join('\n');

  return {
    ids,
    box: {
      x: gx0,
      y: gy0,
      w: Math.max(gx1 - gx0, size * 2),
      h: Math.max(gy1 - gy0, size * 1.2),
    },
    size,
    lineStep,
    fontId: baseRun.fontId,
    fontName: baseRun.fontName || 'SimSun',
    color: baseRun.color || '#000000',
    bold: Boolean(baseRun.bold),
    italic: Boolean(baseRun.italic),
    align: 'left',
    lines,
    text: plainText,
    isMultiLine: lines.length > 1,
  };
}

export function findParagraphByObjectId(parsedPage, targetId, doc, paragraphMode = true, isolatedIds = null) {
  const list = collectPageParagraphs(parsedPage, doc, paragraphMode, isolatedIds);
  const sid = String(targetId);
  return list.find((m) => m.ids.includes(sid)) || null;
}

/**
 * 将编辑后的 ParagraphModel 排布为可直接写入 OFD XML 的视觉行与 Runs（支持自动折行）
 */
export function layoutModelForOfd(model, maxWidthMm = 0) {
  const baseSize = model.size > 0 ? model.size : 4.2;
  const lineStep = Math.max(baseSize * 1.15, model.lineStep || baseSize * 1.42);
  const align = model.align || 'left';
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
      const widths = hasExactWidths
        ? run.charWidths
        : measureCharWidthsMm(run.text, {
            size: sz,
            bold: Boolean(run.bold),
            italic: Boolean(run.italic),
            cssFamily: fontNameToCss(run.fontName || model.fontName),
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
