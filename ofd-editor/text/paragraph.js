// ==================== 类 Word 逻辑段落聚合器 ====================
// OFD 中一段文字常被拆分为多行甚至多个相邻的 TextObject。
// 双击某个 TextObject 时，按几何与样式特征将其自动聚合为逻辑段落，
// 使编辑体验接近 Word（支持自动折行、跨行删改与整体重排）。

// 从单个 TextObject 提取文本，若其内部包含多行不同 Y 坐标的 TextCode，保留换行符 \n
// 同时返回内部行距与首行缩进，确保编辑第 2 次、第 N 次时不会塌缩成一条直线
function extractObjLines(obj) {
  if (!obj || !obj.textCodes || !obj.textCodes.length) {
    return { text: '', lineCount: 1, lineHeight: 0, indent: 0 };
  }
  const size = obj.size > 0 ? obj.size : 3.7;
  const tcs = obj.textCodes;
  const lines = [{ y: tcs[0].y || 0, x: tcs[0].x || 0, text: tcs[0].text || '' }];
  for (let i = 1; i < tcs.length; i++) {
    const tc = tcs[i];
    const prev = lines[lines.length - 1];
    if (Math.abs((tc.y || 0) - prev.y) > size * 0.45) {
      lines.push({ y: tc.y || 0, x: tc.x || 0, text: tc.text || '' });
    } else {
      prev.text += tc.text || '';
    }
  }
  let lineHeight = 0;
  if (lines.length > 1) {
    let sum = 0;
    for (let i = 1; i < lines.length; i++) sum += Math.max(size, lines[i].y - lines[i - 1].y);
    lineHeight = sum / (lines.length - 1);
  }
  const indent = lines.length > 1 && lines[0].x - lines[1].x > size * 0.6
    ? lines[0].x - lines[1].x
    : 0;
  return {
    text: lines.map((l) => l.text).join('\n'),
    lineCount: lines.length,
    lineHeight,
    indent,
  };
}

function extractObjText(obj) {
  return extractObjLines(obj).text;
}

function colorToHex(c) {
  if (!c) return '#000000';
  const r = Math.max(0, Math.min(255, Math.round(c.r || 0)));
  const g = Math.max(0, Math.min(255, Math.round(c.g || 0)));
  const b = Math.max(0, Math.min(255, Math.round(c.b || 0)));
  return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

function sameColor(a, b) {
  return colorToHex(a) === colorToHex(b);
}

function sameStyle(a, b) {
  const sa = a.size || 3.5;
  const sb = b.size || 3.5;
  if (Math.abs(sa - sb) > Math.max(0.4, sa * 0.12)) return false;
  if ((a.fontId || '') !== (b.fontId || '')) return false;
  if (!sameColor(a.fillColor, b.fillColor)) return false;
  if (Boolean(a.italic) !== Boolean(b.italic)) return false;
  const wa = a.weight >= 600 ? 700 : 400;
  const wb = b.weight >= 600 ? 700 : 400;
  if (wa !== wb) return false;
  // 忽略有复杂旋转 CTM 的对象，避免把竖排/旋转艺术字误并入横排段落
  if (a.ctm || b.ctm) return false;
  return true;
}

/**
 * 收集并聚合点击的 TextObject 所属逻辑段落
 * @param {object} parsedPage - parsePage 解析后的页面对象
 * @param {string} targetId - 被双击的 TextObject ID
 * @param {object} doc - ofd.document
 * @param {boolean} paragraphMode - true=类 Word 段落聚合；false=仅编辑单个对象
 */
export function buildEditableTextBlock(parsedPage, targetId, doc, paragraphMode = true) {
  if (!parsedPage || !parsedPage.layers) return null;
  const allTexts = [];
  let target = null;
  let targetLayerIdx = -1;

  for (let li = 0; li < parsedPage.layers.length; li++) {
    const objs = parsedPage.layers[li].objects || [];
    for (let oi = 0; oi < objs.length; oi++) {
      const o = objs[oi];
      if (o && o.type === 'text' && o.id != null) {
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
  const font = (doc && doc.res && doc.res.fonts && doc.res.fonts[base.fontId]) || {};
  const fontName = font.fontName || 'SimSun';

  if (!paragraphMode || base.ctm) {
    const info = extractObjLines(base);
    return {
      ids: [String(base.id)],
      text: info.text,
      box: { ...base.boundary },
      size,
      fontId: base.fontId,
      fontName,
      color: colorToHex(base.fillColor),
      bold: base.weight >= 600 || Boolean(font.bold),
      italic: Boolean(base.italic || font.italic),
      lineHeight: info.lineHeight || size * 1.4,
      textIndent: info.indent || 0,
      align: 'left',
      isParagraph: info.lineCount > 1,
    };
  }

  // 1. 筛选同图层、同样式的候选文本对象
  const candidates = allTexts
    .filter((e) => e.layerIdx === targetLayerIdx && sameStyle(e.obj, base))
    .map((e) => e.obj);

  // 2. 先按 Y 轴聚类为视觉行（同一行 Y 中心误差 <= 0.45 * size）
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

  // 每行内部按 X 排序，并拆分水平间距过大（> 3 * size，通常是表格分列）的行段
  const segments = [];
  for (let i = 0; i < lines.length; i++) {
    const items = lines[i].items.sort((a, b) => a.boundary.x - b.boundary.x);
    let cur = [items[0]];
    for (let k = 1; k < items.length; k++) {
      const prev = cur[cur.length - 1];
      const gap = items[k].boundary.x - (prev.boundary.x + prev.boundary.w);
      if (gap > size * 3.0) {
        segments.push(cur);
        cur = [items[k]];
      } else {
        cur.push(items[k]);
      }
    }
    segments.push(cur);
  }

  // 找到目标对象所在行段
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

  const targetSegIdx = segBoxes.findIndex((s) =>
    s.items.some((o) => String(o.id) === String(targetId)),
  );
  if (targetSegIdx < 0) return null;

  // 3. 向上、向下合并相邻的连续段落行（严格区分不同自然段）
  const group = [segBoxes[targetSegIdx]];
  const maxGapY = size * 1.85;
  const maxIndent = size * 3.2;

  function canMergeVert(upper, lower) {
    const gapY = lower.y0 - upper.y1;
    if (gapY < -size * 0.4 || gapY > maxGapY) return false;
    // 左右水平区域必须有明显重叠
    const overlap = Math.min(upper.x1, lower.x1) - Math.max(upper.x0, lower.x0);
    if (overlap <= 0) return false;
    // 关键断段规则 1：若下一行比上一行明显右移（首行缩进 >= 1.2 字宽），说明下一行是新自然段，绝不合并
    if (lower.x0 - upper.x0 >= size * 1.2) return false;
    // 关键断段规则 2：若上一行不是首行缩进且明显比下一行短很多（上一行已提前结束），说明上一段已完结
    if (upper.x0 - lower.x0 < size * 0.8 && lower.x1 - upper.x1 >= size * 4.5) return false;
    // 左边界差异不超过正常首行缩进范围
    if (Math.abs(upper.x0 - lower.x0) > maxIndent) return false;
    return true;
  }

  // 向上扩展
  for (let i = targetSegIdx - 1; i >= 0; i--) {
    if (canMergeVert(segBoxes[i], group[0])) {
      group.unshift(segBoxes[i]);
    } else if (group[0].y0 - segBoxes[i].y1 > maxGapY) {
      break;
    }
  }
  // 向下扩展
  for (let i = targetSegIdx + 1; i < segBoxes.length; i++) {
    if (canMergeVert(group[group.length - 1], segBoxes[i])) {
      group.push(segBoxes[i]);
    } else if (segBoxes[i].y0 - group[group.length - 1].y1 > maxGapY) {
      break;
    }
  }

  // 汇总包围盒、行距与文本
  let gx0 = Infinity, gy0 = Infinity, gx1 = -Infinity, gy1 = -Infinity;
  const ids = [];
  const lineInfos = [];
  for (let i = 0; i < group.length; i++) {
    const s = group[i];
    gx0 = Math.min(gx0, s.x0);
    gy0 = Math.min(gy0, s.y0);
    gx1 = Math.max(gx1, s.x1);
    gy1 = Math.max(gy1, s.y1);
    let lineStr = '';
    for (let k = 0; k < s.items.length; k++) {
      const o = s.items[k];
      ids.push(String(o.id));
      const piece = extractObjText(o);
      if (k > 0 && piece) {
        const prev = s.items[k - 1];
        const gap = o.boundary.x - (prev.boundary.x + prev.boundary.w);
        // 仅当同行相邻 TextObject 之间有明显大于半个字符的真实空隙时补一个空格
        if (gap >= size * 0.45 && !/\s$/.test(lineStr) && !/^\s/.test(piece)) {
          lineStr += ' ';
        }
      }
      lineStr += piece;
    }
    lineInfos.push({ text: lineStr, x1: s.x1 });
  }

  // 原样保留原 OFD 每一行的换行边界（绝不把多行揉成一条让浏览器重新瞎猜断行），
  // 确保进入编辑态的一瞬间每一行起止文字 100% 与原文档一致、绝不跳行或上吸。
  const joinedText = lineInfos.map((l) => l.text).join('\n');

  let lineHeight = size * 1.42;
  let internalIndent = 0;
  if (group.length > 1) {
    let sumDy = 0;
    for (let i = 1; i < group.length; i++) {
      sumDy += Math.max(size, group[i].y0 - group[i - 1].y0);
    }
    lineHeight = sumDy / (group.length - 1);
  } else if (group.length === 1 && group[0].items.length === 1) {
    // 编辑保存后的多行段落在 OFD 中合并为单个含多条 TextCode 的 TextObject，
    // 再次打开时必须从内部 TextCode 还原真实行距与首行缩进，绝不塌缩成单行
    const info = extractObjLines(group[0].items[0]);
    if (info.lineHeight > 0) lineHeight = info.lineHeight;
    if (info.indent > 0) internalIndent = info.indent;
  }

  // 计算首行缩进（当首行起点明显大于段落最左边界时保留缩进量）
  const firstLineIndent = group.length > 1 && group[0].x0 - gx0 > size * 0.6
    ? group[0].x0 - gx0
    : internalIndent;

  return {
    ids,
    text: joinedText,
    box: { x: gx0, y: gy0, w: Math.max(gx1 - gx0, size * 2), h: Math.max(gy1 - gy0, size * 1.2) },
    size,
    fontId: base.fontId,
    fontName,
    color: colorToHex(base.fillColor),
    bold: base.weight >= 600 || Boolean(font.bold),
    italic: Boolean(base.italic || font.italic),
    lineHeight,
    textIndent: firstLineIndent,
    align: 'left',
    // 跨多行聚合 或 单个 TextObject 内部含多行 TextCode，均为多行段落
    isParagraph: group.length > 1 || joinedText.includes('\n'),
  };
}

/**
 * 汇总整页所有可编辑逻辑段落块（用于「显示线框」按段落合并绘制整洁的浅灰虚线框）
 */
export function collectParagraphBlocks(parsedPage, doc, paragraphMode = true) {
  if (!parsedPage || !parsedPage.layers) return [];
  const seen = new Set();
  const blocks = [];
  for (let li = 0; li < parsedPage.layers.length; li++) {
    const objs = parsedPage.layers[li].objects || [];
    for (let oi = 0; oi < objs.length; oi++) {
      const o = objs[oi];
      if (!o || o.type !== 'text' || o.id == null) continue;
      const sid = String(o.id);
      if (seen.has(sid)) continue;
      const blk = buildEditableTextBlock(parsedPage, sid, doc, paragraphMode);
      if (!blk) continue;
      for (const id of blk.ids) seen.add(String(id));
      blocks.push(blk);
    }
  }
  return blocks;
}
