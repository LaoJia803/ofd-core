// ==================== 独立逐行文本框编辑组件（TextBoxEditor） ====================
// 彻底摒弃裸单 div + margin-top/margin-bottom 魔术补丁：
// 1. 外框坐标 100% 与原虚线框重合（点击原地变蓝框 + 8 向手柄，0 像素位移）；
// 2. 内部按 ParagraphModel.lines 逐行渲染 <div class="ofd-edit-line">，
//    每行用 line-height: 1.08 贴紧字身 + margin-bottom 精确表达行距 + padding-left 精确表达首行缩进，
//    从根子上消除顶部/底部多余边距与行跳动；
// 3. 原生支持局部选区富文本样式（<span>）与二次打开无损回显。

import { fontNameToCss, pickFallbackFontName } from '../text/measure.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export class TextBoxEditor {
  constructor(opts) {
    this.pageIndex = opts.pageIndex;
    this.slot = opts.slot;
    this.model = opts.model;
    this.scale = opts.scale;
    this.isFreeBox = Boolean(opts.isFreeBox);
    this.renderedSvgFont = opts.renderedSvgFont || '';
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
      align: this.model.align,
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
    const initW = isFreeBox
      ? Math.max(60, b.w * scale)
      : isSingleLine
        ? Math.max(48, b.w * scale + 2)
        : Math.min(maxAvailPx, Math.max(60, b.w * scale + 2));
    const initH = isFreeBox ? Math.max(24, b.h * scale) : Math.max(16, b.h * scale + 2);
    const editFontFamily = this.renderedSvgFont || fontNameToCss(model.fontName);

    // 1. 外层蓝色编辑框（与原浅灰虚线框 0.00px 重合）
    const wrapEl = document.createElement('div');
    wrapEl.className = 'ofd-free-textbox-wrap';
    wrapEl.style.cssText =
      `position:absolute;left:${leftPx}px;top:${topPx}px;` +
      (isSingleLine
        ? `min-width:${initW}px;width:max-content;max-width:${maxAvailPx}px;`
        : `width:${initW}px;`) +
      `min-height:${initH}px;border:1px solid rgba(37,99,235,0.75);background:transparent;` +
      `box-sizing:border-box;pointer-events:auto;z-index:25;padding:${isFreeBox ? '2px 4px' : '0'};cursor:move;`;

    // 2. 内部逐行 contenteditable 编辑容器
    const editorEl = document.createElement('div');
    editorEl.contentEditable = 'true';
    editorEl.className = 'ofd-editor-text-box';
    editorEl.style.cssText =
      `width:100%;outline:none;border:none;background:transparent;padding:0;margin:0;` +
      `caret-color:#2563eb;cursor:text;user-select:text;` +
      `font-family:${editFontFamily};font-size:${model.size * scale}px;` +
      `color:${model.color};font-weight:${model.bold ? 'bold' : 'normal'};` +
      `font-style:${model.italic ? 'italic' : 'normal'};text-align:${model.align || 'left'};`;

    // 逐行渲染 <div class="ofd-edit-line">：每行紧凑贴紧字身（line-height: 1.08），
    // 行间净距按每行自身的 stepMm 精确控制，彻底消除上下半行距空白黑洞与非等距行偏移！
    for (let li = 0; li < model.lines.length; li++) {
      const ln = model.lines[li];
      const lineEl = document.createElement('div');
      lineEl.className = 'ofd-edit-line';
      const indMm = Number(ln.indent) > 0 ? Number(ln.indent) : 0;
      if (indMm > 0) lineEl.dataset.indentMm = String(indMm);
      const isLast = li === model.lines.length - 1;
      const stepMm = Number(ln.stepMm) > 0 ? Number(ln.stepMm) : model.lineStep;
      const lineGapPx = Math.max(0, (stepMm - model.size * 1.08) * scale);
      lineEl.style.cssText =
        `line-height:1.08;margin:0;padding:0;` +
        (indMm > 0 ? `padding-left:${(indMm * scale).toFixed(1)}px;` : '') +
        (!isLast && lineGapPx > 0.2 ? `margin-bottom:${lineGapPx.toFixed(1)}px;` : '') +
        (isFreeBox ? 'white-space:pre-wrap;word-break:break-word;' : 'white-space:pre;');

      const runs = ln.runs || [];
      if (runs.length === 1 && this._isDefaultRun(runs[0])) {
        lineEl.textContent = runs[0].text;
      } else {
        for (const r of runs) {
          if (this._isDefaultRun(r)) {
            lineEl.appendChild(document.createTextNode(r.text || ''));
          } else {
            const sp = document.createElement('span');
            sp.textContent = r.text || '';
            if (r.forceFontName || r.fontName !== model.fontName) {
              sp.dataset.fontName = r.forceFontName || r.fontName;
              sp.style.fontFamily = fontNameToCss(sp.dataset.fontName);
            }
            if (Math.abs(r.size - model.size) > 0.05) {
              sp.dataset.sizeMm = String(r.size);
              sp.style.fontSize = r.size * scale + 'px';
            }
            if (r.color !== model.color) {
              sp.dataset.color = r.color;
              sp.style.color = r.color;
            }
            if (Boolean(r.bold) !== Boolean(model.bold)) {
              sp.dataset.bold = r.bold ? '1' : '0';
              sp.style.fontWeight = r.bold ? 'bold' : 'normal';
            }
            if (Boolean(r.italic) !== Boolean(model.italic)) {
              sp.dataset.italic = r.italic ? '1' : '0';
              sp.style.fontStyle = r.italic ? 'italic' : 'normal';
            }
            lineEl.appendChild(sp);
          }
        }
      }
      editorEl.appendChild(lineEl);
    }

    // 3. 悬浮快捷格式条
    const floatBarEl = this._buildFloatingToolbar();
    const syncFloatBarPos = (lx, ty, bh) => {
      const barTop = ty > 46 ? ty - 42 : ty + Math.max(26, bh + 12);
      floatBarEl.style.left = Math.max(6, Math.min(lx, slot.stageEl.clientWidth - 380)) + 'px';
      floatBarEl.style.top = barTop + 'px';
    };

    // 4. 8 向控制手柄（四角圆形 + 四边胶囊）+ 顶部隐形拖动带
    editorEl.addEventListener('mousedown', (ev) => ev.stopPropagation());
    wrapEl.addEventListener('mousedown', (ev) => {
      if (ev.target !== wrapEl) return;
      ev.preventDefault();
      ev.stopPropagation();
      this._startDrag('move', ev, syncFloatBarPos);
    });

    const handles = [
      { dir: 'nw', css: 'left:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;' },
      { dir: 'ne', css: 'right:-5px;top:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;' },
      { dir: 'sw', css: 'left:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nesw-resize;' },
      { dir: 'se', css: 'right:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;cursor:nwse-resize;' },
      { dir: 'n', css: 'left:50%;top:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;' },
      { dir: 's', css: 'left:50%;bottom:-4px;transform:translateX(-50%);width:18px;height:6px;border-radius:999px;cursor:ns-resize;' },
      { dir: 'w', css: 'left:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;' },
      { dir: 'e', css: 'right:-4px;top:50%;transform:translateY(-50%);width:6px;height:18px;border-radius:999px;cursor:ew-resize;' },
    ];
    for (const h of handles) {
      const dot = document.createElement('div');
      dot.className = 'ofd-box-handle';
      dot.dataset.dir = h.dir;
      dot.style.cssText =
        `position:absolute;background:#ffffff;border:1.5px solid #64748b;box-sizing:border-box;z-index:30;${h.css}`;
      dot.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._startDrag(h.dir, ev, syncFloatBarPos);
      });
      wrapEl.appendChild(dot);
    }

    const moveBar = document.createElement('div');
    moveBar.title = '按住拖动文本框位置';
    moveBar.style.cssText = 'position:absolute;left:12px;right:12px;top:-8px;height:8px;cursor:move;z-index:28;';
    moveBar.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this._startDrag('move', ev, syncFloatBarPos);
    });
    wrapEl.appendChild(moveBar);
    wrapEl.appendChild(editorEl);
    syncFloatBarPos(leftPx, topPx, initH);

    // 5. 缓存选区 Range + 快捷键
    const saveRange = () => {
      const sel = window.getSelection && window.getSelection();
      if (sel && sel.rangeCount && editorEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        this.savedRange = sel.getRangeAt(0).cloneRange();
      }
    };
    editorEl.addEventListener('mouseup', saveRange);
    editorEl.addEventListener('keyup', saveRange);
    editorEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (this.onCancel) this.onCancel();
      } else if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        if (this.onCommit) this.onCommit();
      }
    });

    this.wrapEl = wrapEl;
    this.editorEl = editorEl;
    this.floatBarEl = floatBarEl;

    slot.overlayEl.innerHTML = '';
    slot.overlayEl.appendChild(wrapEl);
    slot.overlayEl.appendChild(floatBarEl);

    // 用 Range 精确测量每行真实文字宽度（避免块级 div.scrollWidth 恒等于 100% 容器宽度的误判）：
    // 仅在某行实际超出蓝框右边界时做微幅负字距收敛，防止行尾字压蓝框；
    // 绝不对未超出的行施加正 letter-spacing，避免把英文单词字母间距拉大。
    if (!isFreeBox) {
      const lineEls = editorEl.querySelectorAll('.ofd-edit-line');
      const range = document.createRange();
      for (let i = 0; i < lineEls.length; i++) {
        const le = lineEls[i];
        const ln = model.lines[i];
        const cnt = Array.from(le.textContent || '').length;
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

    // preventScroll: true 彻底杜绝点击聚焦时浏览器自动拉动滚动条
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
    } catch (_) {}
  }

  _isDefaultRun(r) {
    const m = this.model;
    return (
      !r.forceFontName &&
      r.fontName === m.fontName &&
      Math.abs((r.size || m.size) - m.size) < 0.05 &&
      (r.color || '#000000') === (m.color || '#000000') &&
      Boolean(r.bold) === Boolean(m.bold) &&
      Boolean(r.italic) === Boolean(m.italic)
    );
  }

  _buildFloatingToolbar() {
    const m = this.model;
    const bar = document.createElement('div');
    bar.className = 'ofd-float-bar';
    bar.style.cssText =
      'position:absolute;z-index:40;display:flex;align-items:center;gap:4px;padding:5px 8px;' +
      'background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;' +
      'box-shadow:0 8px 24px rgba(15,23,42,0.14);pointer-events:auto;white-space:nowrap;' +
      'font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;';

    bar.addEventListener('mousedown', (e) => {
      if (e.target.tagName !== 'SELECT' && e.target.tagName !== 'INPUT') e.preventDefault();
      e.stopPropagation();
    });

    const mkBtn = (html, title, active, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = html;
      b.title = title;
      b.style.cssText =
        `border:1px solid ${active ? '#93c5fd' : 'transparent'};background:${active ? '#dbeafe' : 'transparent'};` +
        `color:${active ? '#1d4ed8' : '#334155'};border-radius:5px;padding:3px 7px;cursor:pointer;font-size:12px;line-height:1.2;`;
      b.addEventListener('click', (e) => { e.preventDefault(); onClick(); });
      return b;
    };

    const fontSel = document.createElement('select');
    fontSel.style.cssText = 'border:1px solid #e2e8f0;border-radius:5px;padding:2px 4px;font-size:12px;height:24px;';
    const normInitFont = pickFallbackFontName(m.fontName);
    for (const [val, label] of [
      ['SimSun', '宋体'], ['SimHei', '黑体'], ['KaiTi', '楷体'],
      ['FangSong', '仿宋'], ['Microsoft YaHei', '微软雅黑'], ['Times New Roman', 'Times'],
    ]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if (val.toLowerCase() === normInitFont.toLowerCase()) opt.selected = true;
      fontSel.appendChild(opt);
    }
    fontSel.addEventListener('change', () => this.applyStyle({ fontName: fontSel.value }));
    bar.appendChild(fontSel);

    const sizeSel = document.createElement('select');
    sizeSel.style.cssText = 'border:1px solid #e2e8f0;border-radius:5px;padding:2px 4px;font-size:12px;height:24px;';
    for (const [val, label] of [
      [2.8, '小五'], [3.5, '五号'], [4.2, '小四'], [5.0, '四号'], [5.6, '小三'], [7.0, '二号'], [9.0, '一号'],
    ]) {
      const opt = document.createElement('option');
      opt.value = String(val);
      opt.textContent = label;
      if (Math.abs(m.size - val) < 0.45) opt.selected = true;
      sizeSel.appendChild(opt);
    }
    sizeSel.addEventListener('change', () => this.applyStyle({ size: parseFloat(sizeSel.value) }));
    bar.appendChild(sizeSel);

    const bBtn = mkBtn('<b>B</b>', '加粗', m.bold, () => this.applyStyle({ bold: !m.bold }));
    const iBtn = mkBtn('<i>I</i>', '斜体', m.italic, () => this.applyStyle({ italic: !m.italic }));
    bar.appendChild(bBtn);
    bar.appendChild(iBtn);

    const colorInp = document.createElement('input');
    colorInp.type = 'color';
    colorInp.value = m.color || '#000000';
    colorInp.title = '文字颜色';
    colorInp.style.cssText = 'width:24px;height:24px;border:1px solid #e2e8f0;border-radius:4px;padding:1px;cursor:pointer;';
    colorInp.addEventListener('input', () => this.applyStyle({ color: colorInp.value }));
    bar.appendChild(colorInp);

    const alignBtns = {
      left: mkBtn('左', '左对齐', (m.align || 'left') === 'left', () => this.applyStyle({ align: 'left' })),
      center: mkBtn('中', '居中对齐', m.align === 'center', () => this.applyStyle({ align: 'center' })),
      right: mkBtn('右', '右对齐', m.align === 'right', () => this.applyStyle({ align: 'right' })),
    };
    bar.appendChild(alignBtns.left);
    bar.appendChild(alignBtns.center);
    bar.appendChild(alignBtns.right);

    const delBtn = mkBtn('删', '删除此文字块', false, () => { if (this.onDelete) this.onDelete(); });
    delBtn.style.color = '#dc2626';
    bar.appendChild(delBtn);

    const okBtn = mkBtn('✓ 完成', '保存修改 (Ctrl+Enter)', false, () => { if (this.onCommit) this.onCommit(); });
    okBtn.style.background = '#2563eb';
    okBtn.style.color = '#fff';
    okBtn.style.marginLeft = '4px';
    bar.appendChild(okBtn);

    const setActive = (btn, active) => {
      btn.style.borderColor = active ? '#93c5fd' : 'transparent';
      btn.style.background = active ? '#dbeafe' : 'transparent';
      btn.style.color = active ? '#1d4ed8' : '#334155';
    };
    bar._syncState = (cur) => {
      setActive(bBtn, Boolean(cur.bold));
      setActive(iBtn, Boolean(cur.italic));
      const al = cur.align || 'left';
      setActive(alignBtns.left, al === 'left');
      setActive(alignBtns.center, al === 'center');
      setActive(alignBtns.right, al === 'right');
      if (cur.color) colorInp.value = cur.color;
      if (cur.fontName) {
        const nf = pickFallbackFontName(cur.fontName).toLowerCase();
        for (const opt of fontSel.options) {
          if (opt.value.toLowerCase() === nf) { fontSel.value = opt.value; break; }
        }
      }
      if (cur.size) {
        let best = sizeSel.options[0], diffMin = Infinity;
        for (const opt of sizeSel.options) {
          const d = Math.abs(parseFloat(opt.value) - cur.size);
          if (d < diffMin) { diffMin = d; best = opt; }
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

      if (dir === 'move') {
        nl = clamp(origLeft + dx, 0, Math.max(0, maxW - origW));
        nt = clamp(origTop + dy, 0, Math.max(0, maxH - origH));
      } else {
        if (dir.includes('e')) nw = clamp(origW + dx, 36, maxW - origLeft);
        if (dir.includes('s')) nh = clamp(origH + dy, 18, maxH - origTop);
        if (dir.includes('w')) {
          const shift = clamp(dx, -origLeft, origW - 36);
          nl = origLeft + shift;
          nw = origW - shift;
        }
        if (dir.includes('n')) {
          const shift = clamp(dy, -origTop, origH - 18);
          nt = origTop + shift;
          nh = origH - shift;
        }
        if (dir.includes('e') || dir.includes('w')) {
          this.resizedWidth = true;
          const lineEls = editorEl.querySelectorAll('.ofd-edit-line');
          for (let i = 0; i < lineEls.length; i++) {
            lineEls[i].style.whiteSpace = 'pre-wrap';
            lineEls[i].style.wordBreak = 'break-word';
            lineEls[i].style.letterSpacing = '';
          }
        }
      }

      wrapEl.style.left = nl + 'px';
      wrapEl.style.top = nt + 'px';
      wrapEl.style.width = nw + 'px';
      wrapEl.style.minHeight = nh + 'px';

      model.box = {
        x: (nl + (this.isFreeBox ? 0 : 1)) / scale,
        y: (nt + (this.isFreeBox ? 0 : 1)) / scale,
        w: Math.max(4, (nw - (this.isFreeBox ? 0 : 2)) / scale),
        h: Math.max(model.size * 1.1, (nh - (this.isFreeBox ? 0 : 2)) / scale),
      };
      this.geomChanged = true;
      if (onMoveCb) onMoveCb(nl, nt, nh);
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  _getNonEmptyRange() {
    const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null;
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

    // 选中部分文字时：仅对选区包裹局部样式 <span>
    if (partialRange && patch.align == null) {
      const span = document.createElement('span');
      if (patch.fontName != null) {
        span.dataset.fontName = patch.fontName;
        span.style.fontFamily = fontNameToCss(patch.fontName);
      }
      if (patch.size != null && Number(patch.size) > 0) {
        span.dataset.sizeMm = String(Number(patch.size));
        span.style.fontSize = Number(patch.size) * scale + 'px';
      }
      if (patch.color != null) {
        span.dataset.color = patch.color;
        span.style.color = patch.color;
      }
      if (patch.bold != null) {
        span.dataset.bold = patch.bold ? '1' : '0';
        span.style.fontWeight = patch.bold ? 'bold' : 'normal';
      }
      if (patch.italic != null) {
        span.dataset.italic = patch.italic ? '1' : '0';
        span.style.fontStyle = patch.italic ? 'italic' : 'normal';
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
      } catch (_) {}
    }

    // 未选中局部文字时：更新整块默认样式
    if (patch.fontName != null) {
      model.forceFontName = patch.fontName;
      model.fontName = patch.fontName;
      editorEl.style.fontFamily = fontNameToCss(patch.fontName);
    }
    if (patch.size != null && Number(patch.size) > 0) {
      const ratio = model.lineStep / Math.max(1, model.size);
      model.size = Number(patch.size);
      model.lineStep = model.size * Math.max(1.3, ratio);
      editorEl.style.fontSize = model.size * scale + 'px';
    }
    if (patch.color != null) {
      model.color = patch.color;
      editorEl.style.color = patch.color;
    }
    if (patch.bold != null) {
      model.bold = Boolean(patch.bold);
      editorEl.style.fontWeight = model.bold ? 'bold' : 'normal';
    }
    if (patch.italic != null) {
      model.italic = Boolean(patch.italic);
      editorEl.style.fontStyle = model.italic ? 'italic' : 'normal';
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
      mode: 'editing-text',
      pageIndex: this.pageIndex,
      ids: m.ids,
      fontName: m.forceFontName || m.fontName,
      size: m.size,
      color: m.color,
      bold: m.bold,
      italic: m.italic,
      align: m.align || 'left',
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
      color: model.color || '#000000',
      bold: Boolean(model.bold),
      italic: Boolean(model.italic),
    };

    const lines = [];
    const pushRunTo = (targetRuns, text, st) => {
      if (!text) return;
      const prev = targetRuns[targetRuns.length - 1];
      if (
        prev &&
        prev.fontName === st.fontName &&
        prev.forceFontName === st.forceFontName &&
        prev.size === st.size &&
        prev.color === st.color &&
        prev.bold === st.bold &&
        prev.italic === st.italic
      ) {
        prev.text += text;
      } else {
        targetRuns.push({ ...st, text });
      }
    };

    const collectLineRuns = (rootNode, st) => {
      const subLines = [[]];
      const walk = (node, curSt) => {
        if (node.nodeType === 3) {
          const parts = (node.nodeValue || '').replace(/\r\n?/g, '\n').split('\n');
          for (let i = 0; i < parts.length; i++) {
            if (i > 0) subLines.push([]);
            pushRunTo(subLines[subLines.length - 1], parts[i], curSt);
          }
          return;
        }
        if (node.nodeType !== 1) return;
        const tag = node.tagName.toUpperCase();
        if (tag === 'BR') {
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
          if (node.dataset.bold != null) next.bold = node.dataset.bold === '1';
          if (node.dataset.italic != null) next.italic = node.dataset.italic === '1';
        }
        if (tag === 'B' || tag === 'STRONG') next.bold = true;
        if (tag === 'I' || tag === 'EM') next.italic = true;
        for (let i = 0; i < node.childNodes.length; i++) walk(node.childNodes[i], next);
      };
      walk(rootNode, st);
      return subLines;
    };

    // 遍历 editorEl 的直接子块（每个 <div> 即一行，兼容退格合并或直接文本子节点）
    const children = Array.from(editorEl.childNodes);
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      if (ch.nodeType === 1 && (ch.tagName === 'DIV' || ch.tagName === 'P')) {
        const indMm = ch.dataset && ch.dataset.indentMm ? parseFloat(ch.dataset.indentMm) || 0 : 0;
        const subLines = collectLineRuns(ch, baseStyle);
        // 去掉单行末尾多余空 <br> 产生的空子行
        while (subLines.length > 1 && subLines[subLines.length - 1].length === 0) subLines.pop();
        for (let s = 0; s < subLines.length; s++) {
          lines.push({ indent: s === 0 ? indMm : 0, runs: subLines[s] });
        }
      } else {
        const subLines = collectLineRuns(ch, baseStyle);
        for (const sr of subLines) lines.push({ indent: 0, runs: sr });
      }
    }

    const plainText = lines.map((ln) => ln.runs.map((r) => r.text).join('')).join('\n');
    const changed =
      plainText !== model.text ||
      this.styleTouched ||
      this.geomChanged ||
      this.hasPartialStyle;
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
        text: plainText,
      },
    };
  }

  destroy(restoreHidden = false) {
    if (restoreHidden) {
      for (const el of this.hiddenEls) el.style.visibility = '';
    }
    if (this.slot && this.slot.overlayEl) {
      this.slot.overlayEl.innerHTML = '';
    }
    this.savedRange = null;
  }
}
