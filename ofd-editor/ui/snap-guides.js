// ==================== 智能辅助对齐虚线（Smart Guides） ====================
// 拖动或缩放图片、段落、自由文本框时，自动检测与页面内相邻对象的左/中/右、上/中/下边界
// 以及页面中心线的对齐关系，显示洋红色辅助对齐虚线并提供轻磁吸（按住 Alt 可临时禁用磁吸）。

function parseBoxAttr(raw) {
  if (!raw) return null;
  const p = raw.trim().split(/\s+/).map(Number);
  if (p.length === 4 && p.every(Number.isFinite)) {
    return { x: p[0], y: p[1], w: p[2], h: p[3] };
  }
  return null;
}

/**
 * 收集当前页内所有可对齐的邻居对象包围盒（mm 坐标），排除当前正在拖动的对象 ID
 */
export function collectSnapTargets(slot, excludeIds = []) {
  const targets = [];
  if (!slot) return targets;
  const exSet = new Set((excludeIds || []).map(String));

  // 优先使用已合并好的段落/图片线框（自带精确 mm 坐标），若线框关闭则直接从 SVG 读取
  let usedWireframes = false;
  if (slot.wireframeEl && slot.wireframeEl.childElementCount > 0) {
    const wfs = slot.wireframeEl.querySelectorAll('[data-wf-box]');
    if (wfs.length > 0) {
      usedWireframes = true;
      for (let i = 0; i < wfs.length; i++) {
        const wf = wfs[i];
        const idsStr = wf.dataset.wfIds || '';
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
      const id = el.getAttribute('data-ofd-id');
      if (id != null && exSet.has(String(id))) continue;
      const b = parseBoxAttr(el.getAttribute('data-ofd-box'));
      if (b && b.w > 0.5 && b.h > 0.5) targets.push(b);
    }
  }

  // 加入页面水平/垂直中心参考线
  if (slot.box && slot.box.w > 0 && slot.box.h > 0) {
    targets.push({
      x: slot.box.w / 2,
      y: 0,
      w: 0,
      h: slot.box.h,
      isPageCenterX: true,
    });
    targets.push({
      x: 0,
      y: slot.box.h / 2,
      w: slot.box.w,
      h: 0,
      isPageCenterY: true,
    });
  }

  return targets;
}

/**
 * 移动对象时计算对齐虚线与磁吸坐标
 */
export function computeSnapForMove(box, targets, thresholdMm = 1.6, allowSnap = true) {
  const res = {
    x: box.x,
    y: box.y,
    guides: [], // { orientation: 'v' | 'h', pos: mm, start: mm, end: mm }
  };
  if (!targets || !targets.length) return res;

  const myXs = [
    { val: box.x, offset: 0 },
    { val: box.x + box.w / 2, offset: -box.w / 2 },
    { val: box.x + box.w, offset: -box.w },
  ];
  const myYs = [
    { val: box.y, offset: 0 },
    { val: box.y + box.h / 2, offset: -box.h / 2 },
    { val: box.y + box.h, offset: -box.h },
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
      orientation: 'v',
      pos: xLine,
      start: fullSpan ? 0 : Math.max(0, minY - 4),
      end: fullSpan ? maxY : maxY + 4,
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
      orientation: 'h',
      pos: yLine,
      start: fullSpan ? 0 : Math.max(0, minX - 4),
      end: fullSpan ? maxX : maxX + 4,
    });
  }

  return res;
}

/**
 * 渲染辅助对齐虚线到页面 overlayEl
 */
export function renderSnapGuides(overlayEl, guides, scale) {
  if (!overlayEl) return;
  let layer = overlayEl.querySelector('.ofd-snap-guides-layer');
  if (!guides || !guides.length) {
    if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
    return;
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.className = 'ofd-snap-guides-layer';
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:44;overflow:visible;';
    overlayEl.appendChild(layer);
  }
  layer.innerHTML = '';

  for (const g of guides) {
    const line = document.createElement('div');
    line.className = `ofd-snap-guide ofd-snap-guide-${g.orientation}`;
    if (g.orientation === 'v') {
      line.style.cssText =
        `position:absolute;left:${g.pos * scale}px;top:${g.start * scale}px;` +
        `width:0;height:${Math.max(4, (g.end - g.start) * scale)}px;` +
        `border-left:1px dashed #f43f5e;pointer-events:none;box-sizing:border-box;`;
    } else {
      line.style.cssText =
        `position:absolute;left:${g.start * scale}px;top:${g.pos * scale}px;` +
        `width:${Math.max(4, (g.end - g.start) * scale)}px;height:0;` +
        `border-top:1px dashed #f43f5e;pointer-events:none;box-sizing:border-box;`;
    }
    layer.appendChild(line);
  }
}

/**
 * 清除辅助对齐虚线
 */
export function clearSnapGuides(overlayEl) {
  if (!overlayEl) return;
  const layer = overlayEl.querySelector('.ofd-snap-guides-layer');
  if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
}
