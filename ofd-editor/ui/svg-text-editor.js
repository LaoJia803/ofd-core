// ==================== SVG 原生直编文本组件（SvgTextEditor） ====================
// 彻底抛弃 HTML div[contenteditable] 覆盖层（HTML 字体/粗细/字距/基线永远无法与 SVG 视图一致）：
// 1. 直接在页面原始 <svg> 视图上原地编辑：点击进入编辑态时 0.000px 位移、字体/粗细/缩进/间距 100% 与视图一致；
// 2. 未修改的行直接保留原始 SVG <g data-ofd-id> 不隐藏不动弹；
// 3. 发生增删改的行在同一个 <svg> 内用真实 <text>/<tspan> 实时重绘（继承原内嵌 @font-face + 原字符精确 X/advance）；
// 4. 光标（SVG <line>）与选区高亮（SVG <rect>）直接绘制在 SVG 毫米坐标系中；
// 5. 通过跟随光标定位的透明 <textarea> 桥接原生中文输入法（IME 候选框紧贴光标）、复制粘贴与键盘导航。

import { fontNameToCss, measureCharWidthsMm } from '../text/measure.js';
import {
  clearSnapGuides,
  collectSnapTargets,
  computeSnapForMove,
  renderSnapGuides,
} from './snap-guides.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function parseTranslate(transformStr) {
  if (!transformStr) return { tx: 0, ty: 0 };
  const m = /translate\(\s*([-\d.eE]+)(?:[\s,]+([-\d.eE]+))?\s*\)/.exec(transformStr);
  if (!m) return { tx: 0, ty: 0 };
  return { tx: parseFloat(m[1]) || 0, ty: parseFloat(m[2]) || 0 };
}

function rgbToHex(colorStr) {
  if (!colorStr) return '#000000';
  const s = String(colorStr).trim();
  if (s.startsWith('#')) {
    if (s.length === 4) {
      return '#' + s[1] + s[1] + s[2] + s[2] + s[3] + s[3];
    }
    return s.toLowerCase();
  }
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(s);
  if (!m) return '#000000';
  const r = clamp(parseInt(m[1], 10) || 0, 0, 255);
  const g = clamp(parseInt(m[2], 10) || 0, 0, 255);
  const b = clamp(parseInt(m[3], 10) || 0, 0, 255);
  return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
}

function ensureCaretStyle() {
  if (typeof document === 'undefined') return;
  if (document.getElementById('ofd-svg-caret-style')) return;
  const st = document.createElement('style');
  st.id = 'ofd-svg-caret-style';
  st.textContent = `
    @keyframes ofdSvgCaretBlink {
      0%, 49% { opacity: 1; }
      50%, 100% { opacity: 0; }
    }
    .ofd-svg-caret-blink {
      animation: ofdSvgCaretBlink 1.05s steps(1, end) infinite;
    }
  `;
  document.head.appendChild(st);
}

export class SvgTextEditor {
  constructor(opts) {
    ensureCaretStyle();
    this.pageIndex = opts.pageIndex;
    this.slot = opts.slot;
    this.model = opts.model;
    this.scale = opts.scale;
    this.isFreeBox = Boolean(opts.isFreeBox);
    this.onCommit = opts.onCommit;
    this.onCancel = opts.onCancel;
    this.onDelete = opts.onDelete;
    this.onStyleChange = opts.onStyleChange;
    this.onFlowModeChange = opts.onFlowModeChange;
    this.flowMode = ['above', 'below', 'parallel'].includes(opts.flowMode) ? opts.flowMode : 'parallel';
    this.flowModeChanged = false;
    this.origBox = { ...opts.model.box };

    this.dirty = false;
    this.geomChanged = false;
    this.resizedWidth = false;
    this.resizedHeight = false;
    this.styleTouched = false;
    this.isComposing = false;
    this.composingText = '';
    this._draggingSel = false;
    this._destroyed = false;
    this._hiddenWireframes = [];

    this.box = { ...opts.model.box };
    this.rotationDeg = Number(opts.model.rotationDeg) || 0;
    this.align = opts.model.align || 'left';
    const baseSz = opts.model.size > 0 ? opts.model.size : 4.2;
    // 自由文本框采用紧凑自然的 Word 默认行距（1.32 倍字号）；正文段落沿用原 OFD 行步进
    this.lineStep = this.isFreeBox
      ? (opts.model.isMultiLine && opts.model.lineStep > baseSz ? opts.model.lineStep : baseSz * 1.32)
      : (opts.model.lineStep || baseSz * 1.38);

    // 1. 直接从页面真实 SVG <g data-ofd-id> 提取逐字几何与样式（100% 忠实于视图）
    this.lines = this._extractLinesFromSvg();

    // 2. 光标与选区状态（{ line, col }）
    this.anchor = { line: 0, col: 0 };
    this.focus = { line: 0, col: 0 };

    // 3. 挂载 SVG 光标/选区层 + 外框 + 悬浮格式条 + 隐藏 IME textarea
    this._mount(opts.clickEvent);
  }

  _extractLinesFromSvg() {
    const svgEl = this.slot.svgEl;
    const m = this.model;
    const baseSize = m.size > 0 ? m.size : 4.2;
    const defaultFontFamily = fontNameToCss(m.fontName || 'SimSun');

    // 收集该段落对应的所有真实 SVG <g data-ofd-id="...">
    const idSet = new Set((m.ids || []).map(String));
    const rawChars = [];
    const objGsById = new Map();

    if (svgEl && idSet.size > 0) {
      const gs = svgEl.querySelectorAll('g[data-ofd-id]');
      for (let i = 0; i < gs.length; i++) {
        const g = gs[i];
        const oid = g.getAttribute('data-ofd-id');
        if (!idSet.has(oid)) continue;
        objGsById.set(oid, g);

        const { tx, ty } = parseTranslate(g.getAttribute('transform'));
        const textEls = g.querySelectorAll('text');
        for (let ti = 0; ti < textEls.length; ti++) {
          const tel = textEls[ti];
          const fontFamily = tel.getAttribute('font-family') || defaultFontFamily;
          const fSize = parseFloat(tel.getAttribute('font-size')) || baseSize;
          const fWeight = tel.getAttribute('font-weight') || 'normal';
          const bold = fWeight === 'bold' || parseInt(fWeight, 10) >= 600;
          const italic = (tel.getAttribute('font-style') || '') === 'italic';
          const color = rgbToHex(tel.getAttribute('fill') || m.color || '#000000');

          const total = typeof tel.getNumberOfChars === 'function' ? tel.getNumberOfChars() : 0;
          const fullTxt = tel.textContent || '';
          const charArr = Array.from(fullTxt);

          for (let k = 0; k < total && k < charArr.length; k++) {
            try {
              const sp = tel.getStartPositionOfChar(k);
              const ep = tel.getEndPositionOfChar(k);
              const ext = tel.getExtentOfChar(k);
              const chX = tx + sp.x;
              const chY = ty + sp.y;
              const chW = Math.max(0.25, Math.abs(ep.x - sp.x) || ext.width || fSize * 0.55);
              rawChars.push({
                ch: charArr[k],
                x: chX,
                y: chY,
                w: chW,
                advance: chW,
                top: ty + ext.y,
                h: Math.max(fSize * 0.9, ext.height || fSize * 1.05),
                origG: g,
                style: {
                  fontFamily,
                  fontName: m.fontName || 'SimSun',
                  forceFontName: null,
                  fontId: m.fontId || null,
                  size: fSize,
                  color,
                  bold,
                  italic,
                },
              });
            } catch (_) {
              // 偶发不可测字符忽略
            }
          }
        }
      }
    }

    // 如果 SVG 中没有字符（例如刚插入的空文本框），则基于 model.lines 构造可编辑行
    if (!rawChars.length) {
      const lines = [];
      const srcLines = (m.lines && m.lines.length) ? m.lines : [{ indent: 0, runs: [{ text: '', fontName: m.fontName, size: baseSize, color: m.color, bold: m.bold, italic: m.italic }] }];
      for (let li = 0; li < srcLines.length; li++) {
        const sl = srcLines[li];
        const ind = Number(sl.indent) || 0;
        const baseY = m.box.y + baseSize * 0.88 + li * this.lineStep;
        let curX = m.box.x + ind;
        const chars = [];
        for (const r of (sl.runs || [])) {
          const txt = r.text || '';
          if (!txt) continue;
          const rSize = Number(r.size) > 0 ? Number(r.size) : baseSize;
          const ff = fontNameToCss(r.forceFontName || r.fontName || m.fontName);
          const ws = measureCharWidthsMm(txt, { size: rSize, bold: Boolean(r.bold), italic: Boolean(r.italic), cssFamily: ff });
          const arr = Array.from(txt);
          for (let k = 0; k < arr.length; k++) {
            const w = ws[k] || rSize * 0.55;
            chars.push({
              ch: arr[k],
              x: curX,
              y: baseY,
              w,
              advance: w,
              top: baseY - rSize * 0.88,
              h: rSize * 1.1,
              origG: null,
              style: {
                fontFamily: ff,
                fontName: r.fontName || m.fontName || 'SimSun',
                forceFontName: r.forceFontName || null,
                fontId: r.fontId || m.fontId || null,
                size: rSize,
                color: r.color || m.color || '#000000',
                bold: Boolean(r.bold),
                italic: Boolean(r.italic),
              },
            });
            curX += w;
          }
        }
        lines.push({
          y: baseY,
          top: baseY - baseSize * 0.88,
          h: baseSize * 1.1,
          startX: m.box.x + ind,
          indent: ind,
          chars,
          origGs: [],
          dirty: true, // 新建文本框直接用 live SVG 渲染
        });
      }
      return lines;
    }

    // 按基线 Y 聚类成视觉行，同行按 X 排序
    rawChars.sort((a, b) => {
      const tol = Math.min(a.style.size, b.style.size) * 0.48;
      if (Math.abs(a.y - b.y) > tol) return a.y - b.y;
      return a.x - b.x;
    });

    const buckets = [];
    for (const c of rawChars) {
      let bkt = null;
      for (let j = buckets.length - 1; j >= 0; j--) {
        if (Math.abs(buckets[j].y - c.y) <= c.style.size * 0.48) {
          bkt = buckets[j];
          break;
        }
      }
      if (bkt) bkt.chars.push(c);
      else buckets.push({ y: c.y, chars: [c] });
    }

    const lines = [];
    for (let li = 0; li < buckets.length; li++) {
      const bkt = buckets[li];
      bkt.chars.sort((a, b) => a.x - b.x);
      const origGSet = new Set();
      let minTop = Infinity;
      let maxBot = -Infinity;
      for (let k = 0; k < bkt.chars.length; k++) {
        const ch = bkt.chars[k];
        if (ch.origG) origGSet.add(ch.origG);
        if (ch.top < minTop) minTop = ch.top;
        if (ch.top + ch.h > maxBot) maxBot = ch.top + ch.h;
        // 精确保留原 OFD 字符间实际步进（含中英文间自然空隙！）
        if (k + 1 < bkt.chars.length) {
          const dx = bkt.chars[k + 1].x - ch.x;
          if (dx > 0.1) ch.advance = dx;
        }
      }
      const firstX = bkt.chars[0].x;
      const indent = firstX - m.box.x > baseSize * 0.35 ? firstX - m.box.x : 0;
      lines.push({
        y: bkt.chars[0].y,
        top: isFinite(minTop) ? minTop : bkt.chars[0].y - baseSize * 0.88,
        h: isFinite(maxBot - minTop) ? Math.max(baseSize, maxBot - minTop) : baseSize * 1.1,
        startX: firstX,
        indent,
        chars: bkt.chars,
        origGs: Array.from(origGSet),
        dirty: false, // 初始未修改：完全保留原始 SVG <g> 显示！
      });
    }

    // 用真实 SVG 行基线更新准确的 lineStep
    if (lines.length > 1) {
      let sum = 0;
      for (let i = 1; i < lines.length; i++) {
        sum += Math.max(baseSize, lines[i].y - lines[i - 1].y);
      }
      this.lineStep = sum / (lines.length - 1);
    }

    return lines;
  }

  _mount(clickEvent) {
    const { slot, scale } = this;
    const svgEl = slot.svgEl;
    const b = this.box;

    // 1. 直接挂进页面 <svg> 的编辑叠层（与文档共享毫米坐标系和 @font-face）
    const editLayerG = document.createElementNS(SVG_NS, 'g');
    editLayerG.setAttribute('class', 'ofd-svg-edit-overlay');
    editLayerG.setAttribute('style', 'pointer-events:none;');

    const liveLinesG = document.createElementNS(SVG_NS, 'g');
    liveLinesG.setAttribute('class', 'ofd-svg-live-lines');
    const selRectsG = document.createElementNS(SVG_NS, 'g');
    selRectsG.setAttribute('class', 'ofd-svg-sel-rects');
    const caretLine = document.createElementNS(SVG_NS, 'line');
    caretLine.setAttribute('class', 'ofd-svg-caret ofd-svg-caret-blink');
    caretLine.setAttribute('stroke', '#2563eb');
    caretLine.setAttribute('stroke-width', '0.45');
    caretLine.setAttribute('stroke-linecap', 'round');

    editLayerG.appendChild(selRectsG);
    editLayerG.appendChild(liveLinesG);
    editLayerG.appendChild(caretLine);
    if (this.rotationDeg) {
      editLayerG.setAttribute('transform', this._getEditLayerTransform());
    }
    if (svgEl) svgEl.appendChild(editLayerG);

    this.editLayerG = editLayerG;
    this.liveLinesG = liveLinesG;
    this.selRectsG = selRectsG;
    this.caretLine = caretLine;

    // 隐藏当前正在编辑段落对应的浅灰虚线框（避免与蓝色编辑框双层重叠），取消编辑时自动恢复
    if (slot.wireframeEl && this.model && this.model.ids) {
      const wfs = slot.wireframeEl.querySelectorAll('.ofd-text-wireframe');
      for (const id of this.model.ids) {
        const needle = `,${id},`;
        for (let k = 0; k < wfs.length; k++) {
          if ((wfs[k].dataset.wfIds || '').includes(needle) && wfs[k].style.visibility !== 'hidden') {
            wfs[k].style.visibility = 'hidden';
            this._hiddenWireframes.push(wfs[k]);
          }
        }
      }
    }

    // 2. 轻量蓝色选框 + 顶部拖动条（内部 pointer-events:none，不遮挡真实 SVG 文字！）
    const padPx = 2;
    const frameEl = document.createElement('div');
    frameEl.className = 'ofd-free-textbox-wrap ofd-svg-edit-frame';
    frameEl.style.cssText =
      `position:absolute;left:${b.x * scale - padPx}px;top:${b.y * scale - padPx}px;` +
      `width:${Math.max(40, b.w * scale + padPx * 2)}px;height:${Math.max(18, b.h * scale + padPx * 2)}px;` +
      `border:1px solid rgba(37,99,235,0.72);background:transparent;` +
      `box-sizing:border-box;pointer-events:none;z-index:24;`;

    // 四边透明拖动带（任意边框均可按住调整位置，内部仍 pointer-events:none 不遮挡点击选字）
    const moveEdges = [
      'left:8px;right:8px;top:-5px;height:9px;',
      'left:8px;right:8px;bottom:-5px;height:9px;',
      'top:8px;bottom:8px;left:-5px;width:9px;',
      'top:8px;bottom:8px;right:-5px;width:9px;',
    ];
    for (const css of moveEdges) {
      const edge = document.createElement('div');
      edge.className = 'ofd-box-move-edge';
      edge.title = '按住拖动调整位置';
      edge.style.cssText = `position:absolute;${css}cursor:move;pointer-events:auto;z-index:28;`;
      edge.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._startMoveDrag(ev);
      });
      frameEl.appendChild(edge);
    }

    // 8 向缩放控制点（四角圆形 + 四边胶囊）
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
      dot.title = '拖动缩放大小';
      dot.style.cssText =
        `position:absolute;background:#ffffff;border:1.5px solid #64748b;box-sizing:border-box;` +
        `pointer-events:auto;z-index:30;${h.css}`;
      dot.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        this._startResizeDrag(h.dir, ev);
      });
      frameEl.appendChild(dot);
    }

    // 3. 悬浮格式栏
    const floatBarEl = this._buildFloatingToolbar();

    // 4. 隐藏透明 IME 桥接 <textarea>（严格定位在光标处，保证中文输入法候选窗贴近光标）
    const imeEl = document.createElement('textarea');
    imeEl.className = 'ofd-svg-ime-input';
    imeEl.setAttribute('autocomplete', 'off');
    imeEl.setAttribute('autocorrect', 'off');
    imeEl.setAttribute('autocapitalize', 'off');
    imeEl.setAttribute('spellcheck', 'false');
    imeEl.style.cssText =
      'position:absolute;left:0;top:0;width:2px;height:20px;opacity:0;padding:0;margin:0;' +
      'border:none;outline:none;resize:none;overflow:hidden;pointer-events:none;font-size:16px;z-index:22;';

    this.frameEl = frameEl;
    this.wrapEl = frameEl;
    this.floatBarEl = floatBarEl;
    this.imeEl = imeEl;

    slot.overlayEl.innerHTML = '';
    slot.overlayEl.appendChild(frameEl);
    slot.overlayEl.appendChild(imeEl);
    slot.overlayEl.appendChild(floatBarEl);
    this._syncFrameAndToolbar();

    // 5. 绑定 IME / 键盘 / 剪贴板事件
    this._bindImeEvents();

    // 6. 绑定画布鼠标点击与拖拽选区事件（直接操作 SVG 文本）
    this._onStageMouseDown = (ev) => this._handleStageMouseDown(ev);
    this._onDocMouseMove = (ev) => this._handleDocMouseMove(ev);
    this._onDocMouseUp = () => this._handleDocMouseUp();
    slot.stageEl.addEventListener('mousedown', this._onStageMouseDown, true);
    document.addEventListener('mousemove', this._onDocMouseMove);
    document.addEventListener('mouseup', this._onDocMouseUp);

    // 7. 根据初始点击位置精确放置 SVG 光标（新建自由框则全选/置末尾）
    if (this.isFreeBox) {
      this._renderAllDirtyLines();
      const lastLine = this.lines.length - 1;
      this.anchor = { line: 0, col: 0 };
      this.focus = { line: lastLine, col: this.lines[lastLine].chars.length };
    } else if (clickEvent) {
      const pt = this._clientToMm(clickEvent.clientX, clickEvent.clientY);
      const pos = this._hitTest(pt.x, pt.y);
      this.anchor = { ...pos };
      this.focus = { ...pos };
    } else {
      const lastLine = this.lines.length - 1;
      const col = this.lines[lastLine].chars.length;
      this.anchor = { line: lastLine, col };
      this.focus = { line: lastLine, col };
    }

    this._renderCaretAndSelection();
    this._focusIme();
  }

  _focusIme() {
    if (!this.imeEl || this._destroyed) return;
    try {
      this.imeEl.focus({ preventScroll: true });
    } catch (_) {
      this.imeEl.focus();
    }
  }

  _clientToMm(clientX, clientY) {
    const rect = this.slot.stageEl.getBoundingClientRect();
    return {
      x: (clientX - rect.left) / this.scale,
      y: (clientY - rect.top) / this.scale,
    };
  }

  _getEditLayerTransform() {
    const b = this.box;
    if (this.rotationDeg === 90) {
      return `translate(${b.x} ${b.y}) matrix(0 1 -1 0 ${b.w} 0) translate(${-b.x} ${-b.y})`;
    }
    if (this.rotationDeg === 270) {
      return `translate(${b.x} ${b.y}) matrix(0 -1 1 0 0 ${b.h}) translate(${-b.x} ${-b.y})`;
    }
    if (this.rotationDeg === 180) {
      return `translate(${b.x} ${b.y}) matrix(-1 0 0 -1 ${b.w} ${b.h}) translate(${-b.x} ${-b.y})`;
    }
    return '';
  }

  _hitTest(mmX, mmY) {
    if (!this.lines.length) return { line: 0, col: 0 };
    // 若段落处于旋转状态，先把页面坐标逆变换回局部未旋转坐标系再命中行列
    let lx = mmX;
    let ly = mmY;
    if (this.rotationDeg === 90) {
      lx = this.box.x + (mmY - this.box.y);
      ly = this.box.y + ((this.box.x + this.box.w) - mmX);
    } else if (this.rotationDeg === 270) {
      lx = this.box.x + ((this.box.y + this.box.h) - mmY);
      ly = this.box.y + (mmX - this.box.x);
    } else if (this.rotationDeg === 180) {
      lx = this.box.x + ((this.box.x + this.box.w) - mmX);
      ly = this.box.y + ((this.box.y + this.box.h) - mmY);
    }
    // 找距离 ly 最近的视觉行
    let bestLine = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.lines.length; i++) {
      const ln = this.lines[i];
      const top = ln.top - 1;
      const bot = ln.top + ln.h + 1;
      const d = ly >= top && ly <= bot ? 0 : Math.min(Math.abs(ly - top), Math.abs(ly - bot));
      if (d < bestDist) {
        bestDist = d;
        bestLine = i;
      }
    }

    const ln = this.lines[bestLine];
    const chars = ln.chars;
    if (!chars.length) return { line: bestLine, col: 0 };

    for (let c = 0; c < chars.length; c++) {
      const ch = chars[c];
      const mid = ch.x + ch.w * 0.5;
      if (lx < mid) return { line: bestLine, col: c };
    }
    return { line: bestLine, col: chars.length };
  }

  _isPointInParagraph(mmX, mmY) {
    const pad = 4;
    return (
      mmX >= this.box.x - pad &&
      mmX <= this.box.x + this.box.w + pad &&
      mmY >= this.box.y - pad &&
      mmY <= this.box.y + this.box.h + pad
    );
  }

  _handleStageMouseDown(ev) {
    if (this._destroyed) return;
    // 点击悬浮栏或手柄时不拦截
    if (this.floatBarEl && this.floatBarEl.contains(ev.target)) return;
    if (this.frameEl && this.frameEl.contains(ev.target) && ev.target !== this.frameEl) return;

    const pt = this._clientToMm(ev.clientX, ev.clientY);
    if (!this._isPointInParagraph(pt.x, pt.y)) {
      // 点在段落外：不阻止冒泡，由外层 OFDEditor 提交并切换点击目标
      return;
    }

    ev.preventDefault();
    ev.stopPropagation();

    if (ev.detail >= 3) {
      // 三击全选整段
      const last = this.lines.length - 1;
      this.anchor = { line: 0, col: 0 };
      this.focus = { line: last, col: this.lines[last].chars.length };
      this._renderCaretAndSelection();
      this._focusIme();
      return;
    }

    const pos = this._hitTest(pt.x, pt.y);
    if (ev.detail === 2) {
      // 双击选中当前行
      this.anchor = { line: pos.line, col: 0 };
      this.focus = { line: pos.line, col: this.lines[pos.line].chars.length };
      this._renderCaretAndSelection();
      this._focusIme();
      return;
    }

    if (ev.shiftKey) {
      this.focus = pos;
    } else {
      this.anchor = { ...pos };
      this.focus = { ...pos };
    }
    this._draggingSel = true;
    this._renderCaretAndSelection();
    this._focusIme();
  }

  _handleDocMouseMove(ev) {
    if (!this._draggingSel || this._destroyed) return;
    const pt = this._clientToMm(ev.clientX, ev.clientY);
    this.focus = this._hitTest(pt.x, pt.y);
    this._renderCaretAndSelection();
  }

  _handleDocMouseUp() {
    if (this._draggingSel) {
      this._draggingSel = false;
      this._focusIme();
    }
  }

  _comparePos(a, b) {
    if (a.line !== b.line) return a.line - b.line;
    return a.col - b.col;
  }

  _getOrderedSelection() {
    if (this._comparePos(this.anchor, this.focus) <= 0) {
      return { start: this.anchor, end: this.focus };
    }
    return { start: this.focus, end: this.anchor };
  }

  _isCollapsed() {
    return this.anchor.line === this.focus.line && this.anchor.col === this.focus.col;
  }

  _getCaretGeom() {
    const ln = this.lines[this.focus.line] || this.lines[0];
    const size = this.model.size || 4.2;
    if (!ln) return { x: this.box.x, top: this.box.y, bot: this.box.y + size };
    const col = clamp(this.focus.col, 0, ln.chars.length);
    let x = ln.startX;
    if (col > 0 && ln.chars.length > 0) {
      const prev = ln.chars[col - 1];
      x = col < ln.chars.length ? ln.chars[col].x : prev.x + prev.w;
    } else if (ln.chars.length > 0) {
      x = ln.chars[0].x;
    }
    // 组合输入中光标移至预编辑串末尾
    if (this.isComposing && this.composingText) {
      const st = this._getActiveCharStyle();
      const ws = measureCharWidthsMm(this.composingText, {
        size: st.size,
        bold: st.bold,
        italic: st.italic,
        cssFamily: st.fontFamily,
      });
      for (const w of ws) x += w;
    }
    return { x, top: ln.top, bot: ln.top + ln.h };
  }

  _renderCaretAndSelection() {
    if (this._destroyed) return;
    // 1. 选区高亮矩形
    this.selRectsG.innerHTML = '';
    if (!this._isCollapsed()) {
      const { start, end } = this._getOrderedSelection();
      for (let li = start.line; li <= end.line; li++) {
        const ln = this.lines[li];
        if (!ln) continue;
        const c0 = li === start.line ? start.col : 0;
        const c1 = li === end.line ? end.col : ln.chars.length;
        if (c1 <= c0) continue;
        const x0 = ln.chars[c0].x;
        const lastCh = ln.chars[c1 - 1];
        const x1 = c1 < ln.chars.length ? ln.chars[c1].x : lastCh.x + lastCh.w;
        const rect = document.createElementNS(SVG_NS, 'rect');
        rect.setAttribute('x', x0.toFixed(3));
        rect.setAttribute('y', ln.top.toFixed(3));
        rect.setAttribute('width', Math.max(0.5, x1 - x0).toFixed(3));
        rect.setAttribute('height', ln.h.toFixed(3));
        rect.setAttribute('fill', '#2563eb');
        rect.setAttribute('fill-opacity', '0.24');
        rect.setAttribute('rx', '0.4');
        this.selRectsG.appendChild(rect);
      }
      this.caretLine.style.display = 'none';
    } else {
      const g = this._getCaretGeom();
      this.caretLine.style.display = '';
      this.caretLine.setAttribute('x1', g.x.toFixed(3));
      this.caretLine.setAttribute('y1', g.top.toFixed(3));
      this.caretLine.setAttribute('x2', g.x.toFixed(3));
      this.caretLine.setAttribute('y2', g.bot.toFixed(3));
      // 重新触发闪烁动画，使移动光标时立刻可见
      this.caretLine.classList.remove('ofd-svg-caret-blink');
      void this.caretLine.getBoundingClientRect();
      this.caretLine.classList.add('ofd-svg-caret-blink');
    }

    // 2. 同步隐藏 IME textarea 到光标精确像素位置（让中文拼音候选框紧贴光标！）
    const cg = this._getCaretGeom();
    this.imeEl.style.left = Math.max(0, cg.x * this.scale) + 'px';
    this.imeEl.style.top = Math.max(0, cg.top * this.scale) + 'px';
    this.imeEl.style.height = Math.max(14, (cg.bot - cg.top) * this.scale) + 'px';

    // 3. 同步浮动栏当前光标处样式状态
    this._syncToolbarFromCaret();
  }

  _getActiveCharStyle() {
    const ln = this.lines[this.focus.line] || this.lines[0];
    if (ln && ln.chars.length > 0) {
      const idx = clamp(this.focus.col > 0 ? this.focus.col - 1 : 0, 0, ln.chars.length - 1);
      return { ...ln.chars[idx].style };
    }
    const m = this.model;
    return {
      fontFamily: fontNameToCss(m.fontName || 'SimSun'),
      fontName: m.fontName || 'SimSun',
      forceFontName: null,
      fontId: m.fontId || null,
      size: m.size || 4.2,
      color: m.color || '#000000',
      bold: Boolean(m.bold),
      italic: Boolean(m.italic),
    };
  }

  _bindImeEvents() {
    const ime = this.imeEl;

    ime.addEventListener('compositionstart', () => {
      this.isComposing = true;
      this.composingText = '';
      if (!this._isCollapsed()) this._deleteSelection();
    });

    ime.addEventListener('compositionupdate', (ev) => {
      this.composingText = ev.data || '';
      const ln = this.lines[this.focus.line];
      if (ln) {
        ln.dirty = true;
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      }
    });

    ime.addEventListener('compositionend', (ev) => {
      this.isComposing = false;
      const text = ev.data || ime.value || '';
      this.composingText = '';
      ime.value = '';
      if (text) this._insertText(text);
      else {
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      }
    });

    ime.addEventListener('input', () => {
      if (this.isComposing) return;
      const text = ime.value;
      ime.value = '';
      // Enter 已由 keydown 独占处理，过滤 textarea 偶发残留的单独换行符，防止一次回车跳两行
      if (!text || text === '\n' || text === '\r' || text === '\r\n') return;
      this._insertText(text);
    });

    ime.addEventListener('paste', (ev) => {
      ev.preventDefault();
      const text = (ev.clipboardData && ev.clipboardData.getData('text/plain')) || '';
      if (text) this._insertText(text);
    });

    ime.addEventListener('copy', (ev) => {
      if (this._isCollapsed()) return;
      ev.preventDefault();
      const selText = this._getSelectedText();
      if (ev.clipboardData) ev.clipboardData.setData('text/plain', selText);
    });

    ime.addEventListener('cut', (ev) => {
      if (this._isCollapsed()) return;
      ev.preventDefault();
      const selText = this._getSelectedText();
      if (ev.clipboardData) ev.clipboardData.setData('text/plain', selText);
      this._deleteSelection();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    });

    ime.addEventListener('keydown', (ev) => {
      if (this.isComposing) return;

      if (ev.key === 'Escape') {
        ev.preventDefault();
        if (this.onCancel) this.onCancel();
        return;
      }
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        if (this.onCommit) this.onCommit();
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
        ev.preventDefault();
        const last = this.lines.length - 1;
        this.anchor = { line: 0, col: 0 };
        this.focus = { line: last, col: this.lines[last].chars.length };
        this._renderCaretAndSelection();
        return;
      }

      if (ev.key === 'Enter') {
        ev.preventDefault();
        this._insertNewline();
        return;
      }
      if (ev.key === 'Backspace') {
        ev.preventDefault();
        this._handleBackspace();
        return;
      }
      if (ev.key === 'Delete') {
        ev.preventDefault();
        this._handleDelete();
        return;
      }

      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        this._moveHorizontal(-1, ev.shiftKey);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        this._moveHorizontal(1, ev.shiftKey);
      } else if (ev.key === 'ArrowUp') {
        ev.preventDefault();
        this._moveVertical(-1, ev.shiftKey);
      } else if (ev.key === 'ArrowDown') {
        ev.preventDefault();
        this._moveVertical(1, ev.shiftKey);
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        this.focus = { line: this.focus.line, col: 0 };
        if (!ev.shiftKey) this.anchor = { ...this.focus };
        this._renderCaretAndSelection();
      } else if (ev.key === 'End') {
        ev.preventDefault();
        const len = this.lines[this.focus.line].chars.length;
        this.focus = { line: this.focus.line, col: len };
        if (!ev.shiftKey) this.anchor = { ...this.focus };
        this._renderCaretAndSelection();
      }
    });
  }

  _getSelectedText() {
    if (this._isCollapsed()) return '';
    const { start, end } = this._getOrderedSelection();
    const parts = [];
    for (let li = start.line; li <= end.line; li++) {
      const ln = this.lines[li];
      const c0 = li === start.line ? start.col : 0;
      const c1 = li === end.line ? end.col : ln.chars.length;
      parts.push(ln.chars.slice(c0, c1).map((c) => c.ch).join(''));
    }
    return parts.join('\n');
  }

  _moveHorizontal(delta, extend) {
    if (!extend && !this._isCollapsed()) {
      const { start, end } = this._getOrderedSelection();
      this.focus = delta < 0 ? { ...start } : { ...end };
      this.anchor = { ...this.focus };
      this._renderCaretAndSelection();
      return;
    }
    let { line, col } = this.focus;
    if (delta < 0) {
      if (col > 0) col--;
      else if (line > 0) {
        line--;
        col = this.lines[line].chars.length;
      }
    } else {
      if (col < this.lines[line].chars.length) col++;
      else if (line + 1 < this.lines.length) {
        line++;
        col = 0;
      }
    }
    this.focus = { line, col };
    if (!extend) this.anchor = { ...this.focus };
    this._renderCaretAndSelection();
  }

  _moveVertical(delta, extend) {
    const cg = this._getCaretGeom();
    const nextLine = clamp(this.focus.line + delta, 0, this.lines.length - 1);
    const ln = this.lines[nextLine];
    let bestCol = ln.chars.length;
    for (let c = 0; c < ln.chars.length; c++) {
      if (cg.x < ln.chars[c].x + ln.chars[c].w * 0.5) {
        bestCol = c;
        break;
      }
    }
    this.focus = { line: nextLine, col: bestCol };
    if (!extend) this.anchor = { ...this.focus };
    this._renderCaretAndSelection();
  }

  _deleteSelection() {
    if (this._isCollapsed()) return false;
    const { start, end } = this._getOrderedSelection();
    this.dirty = true;

    if (start.line === end.line) {
      const ln = this.lines[start.line];
      let removedW = 0;
      for (let k = start.col; k < end.col; k++) removedW += ln.chars[k].advance;
      ln.chars.splice(start.col, end.col - start.col);
      for (let k = start.col; k < ln.chars.length; k++) ln.chars[k].x -= removedW;
      ln.dirty = true;
    } else {
      const firstLn = this.lines[start.line];
      const lastLn = this.lines[end.line];
      const tail = lastLn.chars.slice(end.col);
      firstLn.chars.splice(start.col);
      // 将尾行剩余字符衔接到首行末尾
      let curX = firstLn.chars.length
        ? firstLn.chars[firstLn.chars.length - 1].x + firstLn.chars[firstLn.chars.length - 1].advance
        : firstLn.startX;
      for (const ch of tail) {
        ch.x = curX;
        ch.y = firstLn.y;
        ch.top = firstLn.top;
        firstLn.chars.push(ch);
        curX += ch.advance;
      }
      firstLn.dirty = true;
      // 隐藏被删除中间行的原始 SVG <g>
      for (let li = start.line + 1; li <= end.line; li++) {
        this._hideLineOrigGs(this.lines[li]);
      }
      const removedCount = end.line - start.line;
      this.lines.splice(start.line + 1, removedCount);
      // 后续行整体上移
      this._shiftLinesYFrom(start.line + 1, -removedCount * this.lineStep);
    }

    this.anchor = { ...start };
    this.focus = { ...start };
    this._recomputeBoxHeight();
    return true;
  }

  _insertText(rawText) {
    const normalized = String(rawText).replace(/\r\n?/g, '\n');
    if (normalized.includes('\n')) {
      const parts = normalized.split('\n');
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]) this._insertSingleLineText(parts[i]);
        if (i + 1 < parts.length) this._insertNewline();
      }
      return;
    }
    this._insertSingleLineText(normalized);
  }

  _insertSingleLineText(text) {
    if (!this._isCollapsed()) this._deleteSelection();
    const ln = this.lines[this.focus.line];
    if (!ln) return;
    const style = this._getActiveCharStyle();
    const chars = Array.from(text);
    const widths = measureCharWidthsMm(text, {
      size: style.size,
      bold: style.bold,
      italic: style.italic,
      cssFamily: style.fontFamily,
    });

    const col = clamp(this.focus.col, 0, ln.chars.length);
    let insertX = ln.startX;
    if (col > 0 && ln.chars.length > 0) {
      const prev = ln.chars[col - 1];
      insertX = col < ln.chars.length ? ln.chars[col].x : prev.x + prev.advance;
    } else if (ln.chars.length > 0) {
      insertX = ln.chars[0].x;
    }

    let totalAddW = 0;
    const newItems = [];
    for (let i = 0; i < chars.length; i++) {
      const w = Math.max(0.4, widths[i] || style.size * 0.55);
      newItems.push({
        ch: chars[i],
        x: insertX + totalAddW,
        y: ln.y,
        w,
        advance: w,
        top: ln.top,
        h: ln.h,
        origG: null,
        style: { ...style },
      });
      totalAddW += w;
    }

    // 仅光标后面的字符右移 totalAddW，光标前的字符 0.000px 不动！
    for (let k = col; k < ln.chars.length; k++) {
      ln.chars[k].x += totalAddW;
    }
    ln.chars.splice(col, 0, ...newItems);
    ln.dirty = true;
    this.dirty = true;

    this.focus = { line: this.focus.line, col: col + newItems.length };
    this.anchor = { ...this.focus };

    // 自由文本框（isFreeBox）：宽度随输入文字动态伸缩，绝不自动折行，仅支持回车手动换行；
    // 正文段落：超出右边界自动折行（单行先延展至页面右边距后再折行）
    if (this.isFreeBox) {
      this._recomputeFreeBoxSize();
    } else if (this.rotationDeg === 90 || this.rotationDeg === 270) {
      if (this.lines.length > 1) {
        this._wrapOverflowLine(this.focus.line);
      } else {
        const last = ln.chars[ln.chars.length - 1];
        const maxLocalW = this.rotationDeg === 90
          ? Math.max(this.box.h, this.slot.box.h - this.box.y - 10)
          : Math.max(this.box.h, this.box.y + this.box.h - 10);
        if (last && last.x + last.w > this.box.x + this.box.h) {
          const needW = last.x + last.w - this.box.x + 1;
          const nextH = Math.min(needW, maxLocalW);
          const dh = nextH - this.box.h;
          if (dh > 0) {
            if (this.rotationDeg === 270) {
              this.box.y = Math.max(0, this.box.y - dh);
              for (const line of this.lines) {
                line.y -= dh;
                line.top -= dh;
                for (const ch of line.chars) { ch.y -= dh; ch.top -= dh; }
                line.dirty = true;
              }
            }
            this.box.h = nextH;
          }
          if (needW > maxLocalW) {
            this._wrapOverflowLine(this.focus.line);
          }
        }
      }
    } else if (this.lines.length > 1) {
      this._wrapOverflowLine(this.focus.line);
    } else {
      const last = ln.chars[ln.chars.length - 1];
      const maxBoxW = Math.max(this.box.w, this.slot.box.w - this.box.x - 20);
      if (last && last.x + last.w > this.box.x + this.box.w) {
        const needW = last.x + last.w - this.box.x + 1;
        if (needW <= maxBoxW) {
          this.box.w = needW;
        } else {
          this.box.w = maxBoxW;
          this._wrapOverflowLine(this.focus.line);
        }
      }
    }

    this._recomputeBoxHeight();
    this._renderAllDirtyLines();
    this._renderCaretAndSelection();
  }

  _wrapOverflowLine(lineIdx) {
    const localW = this.rotationDeg === 90 || this.rotationDeg === 270 ? this.box.h : this.box.w;
    const rightLimit = this.box.x + localW + 1.5;
    let li = lineIdx;
    while (li < this.lines.length) {
      const ln = this.lines[li];
      if (ln.chars.length <= 1) break;
      let splitAt = -1;
      for (let c = 1; c < ln.chars.length; c++) {
        if (ln.chars[c].x + ln.chars[c].w > rightLimit) {
          splitAt = c;
          break;
        }
      }
      if (splitAt < 0) break;

      const overflow = ln.chars.splice(splitAt);
      ln.dirty = true;

      if (li + 1 >= this.lines.length) {
        const nextY = ln.y + this.lineStep;
        this.lines.push({
          y: nextY,
          top: nextY - (this.model.size || 4.2) * 0.88,
          h: ln.h,
          startX: this.box.x,
          indent: 0,
          chars: [],
          origGs: [],
          dirty: true,
        });
      }
      const nextLn = this.lines[li + 1];
      let overflowW = 0;
      for (const ch of overflow) overflowW += ch.advance;
      for (const ch of nextLn.chars) ch.x += overflowW;
      let cx = nextLn.startX;
      for (const ch of overflow) {
        ch.x = cx;
        ch.y = nextLn.y;
        ch.top = nextLn.top;
        cx += ch.advance;
      }
      nextLn.chars.unshift(...overflow);
      nextLn.dirty = true;

      if (this.focus.line === li && this.focus.col > splitAt) {
        this.focus = { line: li + 1, col: this.focus.col - splitAt };
        this.anchor = { ...this.focus };
      }
      li++;
    }
  }

  _insertNewline() {
    if (!this._isCollapsed()) this._deleteSelection();
    const li = this.focus.line;
    const ln = this.lines[li];
    const col = clamp(this.focus.col, 0, ln.chars.length);
    const tail = ln.chars.splice(col);
    ln.dirty = true;

    const newY = ln.y + this.lineStep;
    const newTop = ln.top + this.lineStep;
    const startX = this.box.x;
    let cx = startX;
    for (const ch of tail) {
      ch.x = cx;
      ch.y = newY;
      ch.top = newTop;
      cx += ch.advance;
    }

    const newLine = {
      y: newY,
      top: newTop,
      h: ln.h,
      startX,
      indent: 0,
      hardBreak: true,
      chars: tail,
      origGs: [],
      dirty: true,
    };

    this.lines.splice(li + 1, 0, newLine);
    this._shiftLinesYFrom(li + 2, this.lineStep);
    this.dirty = true;
    this.focus = { line: li + 1, col: 0 };
    this.anchor = { ...this.focus };

    this._recomputeBoxHeight();
    this._renderAllDirtyLines();
    this._renderCaretAndSelection();
  }

  _handleBackspace() {
    if (!this._isCollapsed()) {
      this._deleteSelection();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
      return;
    }
    const { line, col } = this.focus;
    if (col > 0) {
      const ln = this.lines[line];
      const removed = ln.chars.splice(col - 1, 1)[0];
      for (let k = col - 1; k < ln.chars.length; k++) ln.chars[k].x -= removed.advance;
      ln.dirty = true;
      this.dirty = true;
      this.focus = { line, col: col - 1 };
      this.anchor = { ...this.focus };
    } else if (line > 0) {
      // 合并当前行到上一行末尾
      const prevLn = this.lines[line - 1];
      const curLn = this.lines[line];
      const newCol = prevLn.chars.length;
      let cx = prevLn.chars.length
        ? prevLn.chars[prevLn.chars.length - 1].x + prevLn.chars[prevLn.chars.length - 1].advance
        : prevLn.startX;
      for (const ch of curLn.chars) {
        ch.x = cx;
        ch.y = prevLn.y;
        ch.top = prevLn.top;
        prevLn.chars.push(ch);
        cx += ch.advance;
      }
      prevLn.dirty = true;
      this._hideLineOrigGs(curLn);
      this.lines.splice(line, 1);
      this._shiftLinesYFrom(line, -this.lineStep);
      this.dirty = true;
      this.focus = { line: line - 1, col: newCol };
      this.anchor = { ...this.focus };
    }
    this._recomputeBoxHeight();
    this._renderAllDirtyLines();
    this._renderCaretAndSelection();
  }

  _handleDelete() {
    if (!this._isCollapsed()) {
      this._deleteSelection();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
      return;
    }
    const { line, col } = this.focus;
    const ln = this.lines[line];
    if (col < ln.chars.length) {
      const removed = ln.chars.splice(col, 1)[0];
      for (let k = col; k < ln.chars.length; k++) ln.chars[k].x -= removed.advance;
      ln.dirty = true;
      this.dirty = true;
    } else if (line + 1 < this.lines.length) {
      const nextLn = this.lines[line + 1];
      let cx = ln.chars.length
        ? ln.chars[ln.chars.length - 1].x + ln.chars[ln.chars.length - 1].advance
        : ln.startX;
      for (const ch of nextLn.chars) {
        ch.x = cx;
        ch.y = ln.y;
        ch.top = ln.top;
        ln.chars.push(ch);
        cx += ch.advance;
      }
      ln.dirty = true;
      this._hideLineOrigGs(nextLn);
      this.lines.splice(line + 1, 1);
      this._shiftLinesYFrom(line + 1, -this.lineStep);
      this.dirty = true;
    }
    this._recomputeBoxHeight();
    this._renderAllDirtyLines();
    this._renderCaretAndSelection();
  }

  _shiftLinesYFrom(startIdx, dy) {
    if (!dy) return;
    for (let i = startIdx; i < this.lines.length; i++) {
      const ln = this.lines[i];
      ln.y += dy;
      ln.top += dy;
      for (const ch of ln.chars) {
        ch.y += dy;
        ch.top += dy;
      }
      ln.dirty = true;
    }
  }

  _recomputeFreeBoxSize() {
    if (!this.isFreeBox) return;
    let maxW = 18;
    for (const ln of this.lines) {
      let lineW = ln.indent || 0;
      for (const ch of ln.chars) lineW += ch.advance;
      if (lineW + 2.5 > maxW) maxW = lineW + 2.5;
    }
    this.box.w = Math.min(Math.max(18, maxW), Math.max(18, this.slot.box.w - this.box.x - 2));
  }

  _recomputeBoxHeight() {
    if (!this.lines.length) return;
    if (this.isFreeBox) this._recomputeFreeBoxSize();
    const first = this.lines[0];
    const last = this.lines[this.lines.length - 1];
    const newLocalH = Math.max(this.model.size * 1.2, (last.top + last.h) - first.top + 0.5);

    if (this.rotationDeg === 90 || this.rotationDeg === 270) {
      // 90°/270° 旋转文本：页面 box.w 对应局部行高，box.h 对应局部行长，不能把局部行高误写进 box.h
      if (newLocalH > this.box.w + 0.4) {
        const dw = newLocalH - this.box.w;
        if (this.rotationDeg === 90) {
          this.box.x = Math.max(0, this.box.x - dw);
          for (const line of this.lines) {
            line.startX -= dw;
            for (const ch of line.chars) ch.x -= dw;
            line.dirty = true;
          }
        }
        this.box.w = newLocalH;
      }
      this._syncFrameAndToolbar();
      return;
    }

    if (newLocalH > this.box.h + 0.4 || (!this.resizedHeight && Math.abs(newLocalH - this.box.h) > 0.4)) {
      this.box.h = newLocalH;
    }
    this._syncFrameAndToolbar();
  }

  _hideLineOrigGs(ln) {
    if (!ln || !ln.origGs) return;
    for (const g of ln.origGs) {
      g.style.visibility = 'hidden';
    }
  }

  _renderAllDirtyLines() {
    if (this._destroyed) return;
    this.liveLinesG.innerHTML = '';

    // 若某行被标为 dirty 且与其他行共享同一个原始 SVG <g>（例如提交后的多行 TextObject），
    // 隐藏该 <g> 时必须同步把共享该 <g> 的所有兄弟行也标为 dirty，防止兄弟行消失或塌行！
    const hiddenGs = new Set();
    for (let li = 0; li < this.lines.length; li++) {
      const ln = this.lines[li];
      const hasComp = this.isComposing && this.composingText && this.focus.line === li;
      if ((ln.dirty || hasComp) && ln.origGs) {
        for (const g of ln.origGs) hiddenGs.add(g);
      }
    }
    if (hiddenGs.size > 0) {
      for (const ln of this.lines) {
        if (!ln.dirty && ln.origGs && ln.origGs.some((g) => hiddenGs.has(g))) {
          ln.dirty = true;
        }
      }
    }

    for (let li = 0; li < this.lines.length; li++) {
      const ln = this.lines[li];
      const hasComp = this.isComposing && this.composingText && this.focus.line === li;
      if (!ln.dirty && !hasComp) continue;

      // 仅隐藏已发生改动的这一行的原始 SVG <g>，其余未改行丝毫不动！
      this._hideLineOrigGs(ln);

      // 将本行字符（含可能的 IME 组合预编辑文本）按连续相同样式分组，直接生成真实 SVG <text>
      const items = ln.chars.slice();
      if (hasComp) {
        const st = this._getActiveCharStyle();
        const compChars = Array.from(this.composingText);
        const ws = measureCharWidthsMm(this.composingText, {
          size: st.size,
          bold: st.bold,
          italic: st.italic,
          cssFamily: st.fontFamily,
        });
        const col = clamp(this.focus.col, 0, items.length);
        let cx = ln.startX;
        if (col > 0 && items.length > 0) {
          const prev = items[col - 1];
          cx = col < items.length ? items[col].x : prev.x + prev.advance;
        } else if (items.length > 0) {
          cx = items[0].x;
        }
        let addW = 0;
        const compItems = [];
        for (let i = 0; i < compChars.length; i++) {
          const w = Math.max(0.4, ws[i] || st.size * 0.55);
          compItems.push({ ch: compChars[i], x: cx + addW, y: ln.y, w, advance: w, style: st, isComp: true });
          addW += w;
        }
        const shiftedTail = items.slice(col).map((c) => ({ ...c, x: c.x + addW }));
        items.splice(col, items.length - col, ...compItems, ...shiftedTail);
      }

      if (!items.length) continue;

      // 按样式分 Run 渲染 <text> + <tspan x="...">
      let rStart = 0;
      while (rStart < items.length) {
        const st0 = items[rStart].style;
        const isComp0 = Boolean(items[rStart].isComp);
        let rEnd = rStart + 1;
        while (
          rEnd < items.length &&
          Boolean(items[rEnd].isComp) === isComp0 &&
          items[rEnd].style.fontFamily === st0.fontFamily &&
          Math.abs(items[rEnd].style.size - st0.size) < 0.05 &&
          items[rEnd].style.color === st0.color &&
          Boolean(items[rEnd].style.bold) === Boolean(st0.bold) &&
          Boolean(items[rEnd].style.italic) === Boolean(st0.italic)
        ) {
          rEnd++;
        }

        const slice = items.slice(rStart, rEnd);
        const textEl = document.createElementNS(SVG_NS, 'text');
        textEl.setAttribute('font-family', st0.fontFamily);
        textEl.setAttribute('font-size', String(st0.size));
        textEl.setAttribute('font-weight', st0.bold ? 'bold' : 'normal');
        textEl.setAttribute('font-style', st0.italic ? 'italic' : 'normal');
        textEl.setAttribute('fill', st0.color || '#000000');
        textEl.style.whiteSpace = 'pre';
        if (isComp0) textEl.setAttribute('text-decoration', 'underline');

        const xs = slice.map((c) => c.x.toFixed(4)).join(' ');
        const tspan = document.createElementNS(SVG_NS, 'tspan');
        tspan.setAttribute('x', xs);
        tspan.setAttribute('y', slice[0].y.toFixed(4));
        tspan.textContent = slice.map((c) => c.ch).join('');
        textEl.appendChild(tspan);
        this.liveLinesG.appendChild(textEl);

        rStart = rEnd;
      }
    }
  }

  _startMoveDrag(startEv) {
    const startX = startEv.clientX;
    const startY = startEv.clientY;
    const origBox = { ...this.box };
    const snapTargets = collectSnapTargets(this.slot, this.model.ids || []);
    const origLineCoords = this.lines.map((ln) => ({
      y: ln.y,
      top: ln.top,
      startX: ln.startX,
      xs: ln.chars.map((c) => c.x),
    }));

    const onMove = (ev) => {
      const dxMm = (ev.clientX - startX) / this.scale;
      const dyMm = (ev.clientY - startY) / this.scale;
      const rawBox = {
        x: clamp(origBox.x + dxMm, 0, Math.max(0, this.slot.box.w - 4)),
        y: clamp(origBox.y + dyMm, 0, Math.max(0, this.slot.box.h - 4)),
        w: this.box.w,
        h: this.box.h,
      };
      const snap = computeSnapForMove(rawBox, snapTargets, 1.6, !ev.altKey);
      this.box.x = clamp(snap.x, 0, Math.max(0, this.slot.box.w - 4));
      this.box.y = clamp(snap.y, 0, Math.max(0, this.slot.box.h - 4));
      renderSnapGuides(this.slot.overlayEl, snap.guides, this.scale);
      const realDx = this.box.x - origBox.x;
      const realDy = this.box.y - origBox.y;

      for (let i = 0; i < this.lines.length; i++) {
        const ln = this.lines[i];
        const o = origLineCoords[i];
        ln.y = o.y + realDy;
        ln.top = o.top + realDy;
        ln.startX = o.startX + realDx;
        for (let k = 0; k < ln.chars.length; k++) {
          ln.chars[k].x = o.xs[k] + realDx;
          ln.chars[k].y = ln.y;
          ln.chars[k].top = ln.top;
        }
        ln.dirty = true;
      }
      this.geomChanged = true;
      this.dirty = true;
      this._syncFrameAndToolbar();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      clearSnapGuides(this.slot.overlayEl);
      this._focusIme();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  _startResizeDrag(dir, startEv) {
    const startX = startEv.clientX;
    const startY = startEv.clientY;
    const origBox = { ...this.box };
    const origLineCoords = this.lines.map((ln) => ({
      y: ln.y,
      top: ln.top,
      startX: ln.startX,
      xs: ln.chars.map((c) => c.x),
    }));
    const minW = 14;
    const minH = Math.max(5, (this.model.size || 4.2) * 1.1);

    const onMove = (ev) => {
      const dxMm = (ev.clientX - startX) / this.scale;
      const dyMm = (ev.clientY - startY) / this.scale;
      let nx = origBox.x;
      let ny = origBox.y;
      let nw = origBox.w;
      let nh = origBox.h;

      if (dir.includes('e')) nw = clamp(origBox.w + dxMm, minW, this.slot.box.w - origBox.x - 1);
      if (dir.includes('s')) nh = clamp(origBox.h + dyMm, minH, this.slot.box.h - origBox.y - 1);
      if (dir.includes('w')) {
        const shift = clamp(dxMm, -origBox.x, origBox.w - minW);
        nx = origBox.x + shift;
        nw = origBox.w - shift;
      }
      if (dir.includes('n')) {
        const shift = clamp(dyMm, -origBox.y, origBox.h - minH);
        ny = origBox.y + shift;
        nh = origBox.h - shift;
      }

      const realDx = nx - origBox.x;
      const realDy = ny - origBox.y;
      this.box = { x: nx, y: ny, w: nw, h: nh };
      const willReflow = !this.rotationDeg && (dir.includes('e') || dir.includes('w'));

      if (!willReflow && (Math.abs(realDx) > 0.01 || Math.abs(realDy) > 0.01)) {
        for (let i = 0; i < this.lines.length; i++) {
          const ln = this.lines[i];
          const o = origLineCoords[i];
          if (!o) continue;
          ln.y = o.y + realDy;
          ln.top = o.top + realDy;
          ln.startX = o.startX + realDx;
          for (let k = 0; k < ln.chars.length; k++) {
            ln.chars[k].x = (o.xs[k] != null ? o.xs[k] : ln.chars[k].x) + realDx;
            ln.chars[k].y = ln.y;
            ln.chars[k].top = ln.top;
          }
          ln.dirty = true;
        }
      }

      if (dir.includes('e') || dir.includes('w')) {
        this.resizedWidth = true;
      }
      if (dir.includes('n') || dir.includes('s')) {
        this.resizedHeight = true;
      }
      this.geomChanged = true;
      this.dirty = true;
      // 拖动修改宽度时实时按新框宽流式重排（含自由文本框），避免拖宽/拖窄过程中仍保持旧换行
      if (willReflow) {
        this._reflowParagraphLines();
        this._recomputeBoxHeight();
      }
      this._syncFrameAndToolbar();
      this._renderAllDirtyLines();
      this._renderCaretAndSelection();
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      // 拖宽或拖窄后，按最终框宽自动流式重排（拖窄自动折行，拖宽自动将下行回拉合并）
      if (!this.rotationDeg && (dir.includes('e') || dir.includes('w'))) {
        this._reflowParagraphLines();
        this._recomputeBoxHeight();
        this._syncFrameAndToolbar();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      } else if (dir.includes('e') || dir.includes('w')) {
        for (let li = 0; li < this.lines.length; li++) {
          this._wrapOverflowLine(li);
        }
        this._recomputeBoxHeight();
        this._syncFrameAndToolbar();
        this._renderAllDirtyLines();
        this._renderCaretAndSelection();
      }
      this._focusIme();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  }

  _syncFrameAndToolbar() {
    if (!this.frameEl) return;
    if (this.editLayerG && this.rotationDeg) {
      this.editLayerG.setAttribute('transform', this._getEditLayerTransform());
    }
    const s = this.scale;
    const pad = 2;
    const lx = this.box.x * s - pad;
    const ty = this.box.y * s - pad;
    const w = Math.max(this.rotationDeg ? 18 : 40, this.box.w * s + pad * 2);
    const h = Math.max(18, this.box.h * s + pad * 2);
    this.frameEl.style.left = lx + 'px';
    this.frameEl.style.top = ty + 'px';
    this.frameEl.style.width = w + 'px';
    this.frameEl.style.height = h + 'px';

    if (this.floatBarEl) {
      const barTop = ty > 46 ? ty - 42 : ty + Math.max(26, h + 10);
      this.floatBarEl.style.left = Math.max(6, Math.min(lx, this.slot.stageEl.clientWidth - 380)) + 'px';
      this.floatBarEl.style.top = barTop + 'px';
    }
  }

  _buildFloatingToolbar() {
    const m = this.model;
    const bar = document.createElement('div');
    bar.className = 'ofd-float-bar';
    bar.style.cssText =
      'position:absolute;z-index:35;display:flex;align-items:center;gap:4px;' +
      'background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:4px 7px;' +
      'box-shadow:0 4px 14px rgba(15,23,42,0.12);font-family:system-ui,sans-serif;font-size:12px;' +
      'pointer-events:auto;user-select:none;';
    bar.addEventListener('mousedown', (ev) => {
      if (ev.target.tagName !== 'INPUT') {
        ev.preventDefault();
      }
      ev.stopPropagation();
    });

    // 自定义浮动下拉框（替代悬浮格式条内的原生 <select>，与整站 UI 统一且不抢占输入焦点）
    this._floatDropdownMenus = [];
    let openFloatMenu = null;
    const closeFloatMenus = () => {
      if (!openFloatMenu) return;
      openFloatMenu.menu.style.display = 'none';
      if (openFloatMenu.hasBorder !== false) {
        openFloatMenu.btn.style.borderColor = '#cbd5e1';
      }
      openFloatMenu.btn.style.boxShadow = 'none';
      openFloatMenu = null;
    };
    this._onDocClickCloseFloatMenus = () => closeFloatMenus();
    document.addEventListener('click', this._onDocClickCloseFloatMenus);

    const mkFloatSelect = (pairs, title, isFont, onChange) => {
      const opts = pairs.map(([v, l]) => ({ value: String(v), label: String(l) }));
      let curVal = opts[0] ? opts[0].value : '';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.title = title;
      btn.className = 'ofd-float-select-btn';
      btn.style.cssText =
        'position:relative;height:24px;padding:0 20px 0 8px;border:1px solid #cbd5e1;border-radius:5px;' +
        'background:#fff;color:#1e293b;font-size:12px;font-family:inherit;cursor:pointer;' +
        'display:inline-flex;align-items:center;white-space:nowrap;transition:border-color 0.12s,box-shadow 0.12s;';

      const lbl = document.createElement('span');
      lbl.style.cssText = 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
      const arrow = document.createElement('span');
      arrow.style.cssText =
        'position:absolute;right:5px;top:50%;transform:translateY(-50%);width:11px;height:11px;' +
        'display:inline-flex;align-items:center;justify-content:center;line-height:0;color:#64748b;pointer-events:none;';
      arrow.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5L6 7.5L9 4.5"/></svg>';
      btn.append(lbl, arrow);

      const menu = document.createElement('div');
      menu.className = 'ofd-float-select-menu';
      menu.style.cssText =
        'position:fixed;display:none;min-width:96px;max-height:none;overflow:visible;' +
        'background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:4px;' +
        'box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
      document.body.appendChild(menu);
      this._floatDropdownMenus.push(menu);

      const syncLabel = () => {
        const hit = opts.find((o) => o.value === curVal) || opts[0];
        lbl.textContent = hit ? hit.label : curVal;
        if (isFont && hit) lbl.style.fontFamily = hit.value;
      };

      const renderMenu = () => {
        menu.innerHTML = '';
        for (const o of opts) {
          const item = document.createElement('button');
          item.type = 'button';
          const active = o.value === curVal;
          item.style.cssText =
            'width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;' +
            'display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;' +
            `background:${active ? '#eff6ff' : 'transparent'};color:${active ? '#2563eb' : '#1e293b'};` +
            `font-weight:${active ? '600' : '400'};`;
          const tSpan = document.createElement('span');
          tSpan.textContent = o.label;
          if (isFont) tSpan.style.fontFamily = o.value;
          const chk = document.createElement('span');
          chk.textContent = active ? '✓' : '';
          chk.style.cssText = 'font-size:11px;color:#2563eb;flex-shrink:0;';
          item.append(tSpan, chk);
          item.addEventListener('mouseenter', () => { if (!active) item.style.background = '#f1f5f9'; });
          item.addEventListener('mouseleave', () => { if (!active) item.style.background = 'transparent'; });
          item.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
          item.addEventListener('click', (ev) => {
            ev.stopPropagation();
            curVal = o.value;
            syncLabel();
            closeFloatMenus();
            onChange(curVal);
            this._focusIme();
          });
          menu.appendChild(item);
        }
      };

      btn.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const wasOpen = openFloatMenu && openFloatMenu.menu === menu;
        closeFloatMenus();
        if (wasOpen) return;
        renderMenu();
        const r = btn.getBoundingClientRect();
        menu.style.minWidth = Math.max(r.width + 18, isFont ? 120 : 84) + 'px';
        menu.style.left = Math.min(r.left, window.innerWidth - 150) + 'px';
        menu.style.top = (r.bottom + 5) + 'px';
        menu.style.display = 'block';
        btn.style.borderColor = '#2563eb';
        btn.style.boxShadow = '0 0 0 2px rgba(37,99,235,0.14)';
        openFloatMenu = { btn, menu };
      });

      syncLabel();
      return {
        el: btn,
        options: opts,
        get value() { return curVal; },
        set value(v) { curVal = String(v); syncLabel(); },
      };
    };

    const fontSel = mkFloatSelect(
      [
        ['SimSun', '宋体'],
        ['SimHei', '黑体'],
        ['KaiTi', '楷体'],
        ['FangSong', '仿宋'],
        ['Microsoft YaHei', '微软雅黑'],
        ['Times New Roman', 'Times'],
      ],
      '字体',
      true,
      (val) => this.applyStyle({ fontName: val }),
    );

    const sizeSel = mkFloatSelect(
      [
        [3.18, '小五'],
        [3.70, '五号'],
        [4.23, '小四'],
        [4.94, '四号'],
        [5.29, '小三'],
        [5.64, '三号'],
        [6.35, '小二'],
        [7.76, '二号'],
        [9.17, '一号'],
      ],
      '字号',
      false,
      (val) => this.applyStyle({ size: parseFloat(val) }),
    );

    const mkBtn = (html, title, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.innerHTML = html;
      b.title = title;
      b.style.cssText =
        'border:none;background:transparent;border-radius:4px;min-width:24px;height:24px;' +
        'display:inline-flex;align-items:center;justify-content:center;' +
        'cursor:pointer;font-size:12px;color:#334155;padding:0 5px;';
      b.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        onClick();
        this._focusIme();
      });
      return b;
    };

    const ICONS = {
      left: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="2" y1="6.5" x2="10" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="2" y1="12.5" x2="9" y2="12.5"/></svg>',
      center: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="4" y1="6.5" x2="12" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="4.5" y1="12.5" x2="11.5" y2="12.5"/></svg>',
      right: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><line x1="2" y1="3.5" x2="14" y2="3.5"/><line x1="6" y1="6.5" x2="14" y2="6.5"/><line x1="2" y1="9.5" x2="14" y2="9.5"/><line x1="7" y1="12.5" x2="14" y2="12.5"/></svg>',
      indent: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="2 2.8 4.4 4.5 2 6.2"/><line x1="6.8" y1="4.5" x2="14" y2="4.5"/><line x1="2" y1="8.5" x2="14" y2="8.5"/><line x1="2" y1="12.2" x2="12" y2="12.2"/></svg>',
      lineHeight: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 3v10M2 4.5L3.5 3 5 4.5M2 11.5L3.5 13 5 11.5"/><line x1="7.5" y1="4" x2="14" y2="4"/><line x1="7.5" y1="8" x2="14" y2="8"/><line x1="7.5" y1="12" x2="14" y2="12"/></svg>',
      caret: '<svg width="7" height="7" viewBox="0 0 10 10" fill="currentColor"><path d="M1.8 3.2L5 7.2L8.2 3.2Z"/></svg>',
      del: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/><line x1="6.5" y1="7" x2="6.5" y2="11.5"/><line x1="9.5" y1="7" x2="9.5" y2="11.5"/></svg>',
    };

    const btnBold = mkBtn('<b>B</b>', '加粗', () => {
      const st = this._getActiveCharStyle();
      this.applyStyle({ bold: !st.bold });
    });
    const btnItalic = mkBtn('<i>I</i>', '斜体', () => {
      const st = this._getActiveCharStyle();
      this.applyStyle({ italic: !st.italic });
    });

    const colorInput = document.createElement('input');
    colorInput.type = 'color';
    colorInput.title = '文字颜色';
    colorInput.value = m.color || '#000000';
    colorInput.style.cssText = 'width:24px;height:24px;border:1px solid #cbd5e1;border-radius:4px;padding:1px;cursor:pointer;background:#fff;';
    colorInput.addEventListener('input', () => {
      this.applyStyle({ color: colorInput.value });
    });

    const alignBtns = [
      ['left', '左对齐'],
      ['center', '居中对齐'],
      ['right', '右对齐'],
    ].map(([a, title]) => {
      const btn = mkBtn(ICONS[a], title, () => this.applyStyle({ align: a }));
      btn.dataset.align = a;
      return btn;
    });

    // 首行缩进（图标 + 右侧小三角下拉，无滚动条按内容展开，支持预设与自定义字符）
    let lastNonZeroIndent = 2;
    const btnIndent = document.createElement('button');
    btnIndent.type = 'button';
    btnIndent.title = '首行缩进';
    btnIndent.style.cssText =
      'border:none;background:transparent;border-radius:4px;height:24px;' +
      'display:inline-flex;align-items:center;justify-content:center;gap:2px;' +
      'cursor:pointer;font-size:12px;color:#334155;padding:0 3px 0 5px;';
    const indentCaret = document.createElement('span');
    indentCaret.className = 'ofd-float-caret';
    indentCaret.title = '选择缩进字符';
    indentCaret.style.cssText =
      'display:inline-flex;align-items:center;justify-content:center;width:12px;height:16px;' +
      'border-radius:3px;color:#64748b;';
    indentCaret.innerHTML = ICONS.caret;
    btnIndent.innerHTML = ICONS.indent;
    btnIndent.appendChild(indentCaret);

    const floatIndentMenu = document.createElement('div');
    floatIndentMenu.className = 'ofd-float-select-menu';
    floatIndentMenu.style.cssText =
      'position:fixed;display:none;min-width:164px;max-height:none;overflow:visible;' +
      'background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;' +
      'box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;' +
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
    floatIndentMenu.addEventListener('click', (ev) => ev.stopPropagation());
    floatIndentMenu.addEventListener('mousedown', (ev) => {
      if (ev.target.tagName !== 'INPUT') ev.preventDefault();
      ev.stopPropagation();
    });
    document.body.appendChild(floatIndentMenu);
    this._floatDropdownMenus.push(floatIndentMenu);

    const openFloatIndentMenu = () => {
      const wasOpen = openFloatMenu && openFloatMenu.menu === floatIndentMenu;
      closeFloatMenus();
      if (wasOpen) return;
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      const curChars = Number((((this.lines[0] && this.lines[0].indent) || 0) / sz).toFixed(2));
      floatIndentMenu.innerHTML = '';
      const presets = [
        { val: 0, label: '无缩进 (0 字符)' },
        { val: 1, label: '1 字符' },
        { val: 2, label: '2 字符' },
        { val: 3, label: '3 字符' },
        { val: 4, label: '4 字符' },
      ];
      for (const p of presets) {
        const active = Math.abs(curChars - p.val) < 0.25;
        const item = document.createElement('button');
        item.type = 'button';
        item.style.cssText =
          'width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;' +
          'display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;' +
          `background:${active ? '#eff6ff' : 'transparent'};color:${active ? '#2563eb' : '#1e293b'};` +
          `font-weight:${active ? '600' : '400'};`;
        item.innerHTML = `<span>${p.label}</span><span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? '✓' : ''}</span>`;
        item.addEventListener('mouseenter', () => { if (!active) item.style.background = '#f1f5f9'; });
        item.addEventListener('mouseleave', () => { if (!active) item.style.background = 'transparent'; });
        item.addEventListener('click', () => {
          if (p.val > 0) lastNonZeroIndent = p.val;
          closeFloatMenus();
          this.applyStyle({ firstLineIndentChars: p.val });
          this._focusIme();
        });
        floatIndentMenu.appendChild(item);
      }
      const customRow = document.createElement('div');
      customRow.style.cssText = 'display:flex;align-items:center;gap:4px;padding:6px 4px 2px;margin-top:4px;border-top:1px solid #f1f5f9;';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '0';
      inp.max = '20';
      inp.step = '0.5';
      inp.value = String(curChars > 0 ? curChars : 2);
      inp.placeholder = '字符';
      inp.style.cssText = 'width:62px;height:24px;padding:0 6px;border:1px solid #cbd5e1;border-radius:5px;font-size:12px;color:#1e293b;outline:none;';
      const unit = document.createElement('span');
      unit.textContent = '字符';
      unit.style.cssText = 'font-size:11.5px;color:#64748b;';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '应用';
      okBtn.style.cssText = 'border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;padding:0 8px;font-size:11.5px;cursor:pointer;margin-left:auto;';
      const applyCustom = () => {
        const v = Math.max(0, Math.min(20, parseFloat(inp.value) || 0));
        if (v > 0) lastNonZeroIndent = v;
        closeFloatMenus();
        this.applyStyle({ firstLineIndentChars: v });
        this._focusIme();
      };
      okBtn.addEventListener('click', applyCustom);
      inp.addEventListener('keydown', (kev) => {
        kev.stopPropagation();
        if (kev.key === 'Enter') { kev.preventDefault(); applyCustom(); }
        else if (kev.key === 'Escape') { closeFloatMenus(); this._focusIme(); }
      });
      customRow.append(inp, unit, okBtn);
      floatIndentMenu.appendChild(customRow);

      const r = btnIndent.getBoundingClientRect();
      floatIndentMenu.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
      floatIndentMenu.style.top = (r.bottom + 5) + 'px';
      floatIndentMenu.style.display = 'block';
      openFloatMenu = { btn: btnIndent, menu: floatIndentMenu, hasBorder: false };
    };

    btnIndent.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.target.closest('.ofd-float-caret')) {
        openFloatIndentMenu();
        return;
      }
      closeFloatMenus();
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      const hasIndent = (this.lines[0] && this.lines[0].indent || 0) >= sz * 0.8;
      this.applyStyle({ firstLineIndentChars: hasIndent ? 0 : (lastNonZeroIndent || 2) });
      this._focusIme();
    });

    // 行高（图标 + 右侧小三角下拉，无滚动条按内容展开，支持预设与自定义倍距）
    const btnLh = document.createElement('button');
    btnLh.type = 'button';
    btnLh.title = '段落行高';
    btnLh.style.cssText =
      'border:none;background:transparent;border-radius:4px;height:24px;' +
      'display:inline-flex;align-items:center;justify-content:center;gap:2px;' +
      'cursor:pointer;font-size:12px;color:#334155;padding:0 3px 0 5px;';
    const lhCaret = document.createElement('span');
    lhCaret.className = 'ofd-float-caret';
    lhCaret.title = '设置行高大小';
    lhCaret.style.cssText =
      'display:inline-flex;align-items:center;justify-content:center;width:12px;height:16px;' +
      'border-radius:3px;color:#64748b;';
    lhCaret.innerHTML = ICONS.caret;
    btnLh.innerHTML = ICONS.lineHeight;
    btnLh.appendChild(lhCaret);

    const floatLhMenu = document.createElement('div');
    floatLhMenu.className = 'ofd-float-select-menu';
    floatLhMenu.style.cssText =
      'position:fixed;display:none;min-width:164px;max-height:none;overflow:visible;' +
      'background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;' +
      'box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;' +
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
    floatLhMenu.addEventListener('click', (ev) => ev.stopPropagation());
    floatLhMenu.addEventListener('mousedown', (ev) => {
      if (ev.target.tagName !== 'INPUT') ev.preventDefault();
      ev.stopPropagation();
    });
    document.body.appendChild(floatLhMenu);
    this._floatDropdownMenus.push(floatLhMenu);

    const openFloatLhMenu = () => {
      const wasOpen = openFloatMenu && openFloatMenu.menu === floatLhMenu;
      closeFloatMenus();
      if (wasOpen) return;
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      const curRatio = Number((this.lineStep / sz).toFixed(2));
      floatLhMenu.innerHTML = '';
      const presets = [1.0, 1.15, 1.3, 1.5, 1.75, 2.0, 2.5, 3.0];
      for (const v of presets) {
        const active = Math.abs(curRatio - v) < 0.06;
        const item = document.createElement('button');
        item.type = 'button';
        item.style.cssText =
          'width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;' +
          'display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;' +
          `background:${active ? '#eff6ff' : 'transparent'};color:${active ? '#2563eb' : '#1e293b'};` +
          `font-weight:${active ? '600' : '400'};`;
        item.innerHTML = `<span>${v} 倍行距</span><span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? '✓' : ''}</span>`;
        item.addEventListener('mouseenter', () => { if (!active) item.style.background = '#f1f5f9'; });
        item.addEventListener('mouseleave', () => { if (!active) item.style.background = 'transparent'; });
        item.addEventListener('click', () => {
          closeFloatMenus();
          this.applyStyle({ lineHeight: v });
          this._focusIme();
        });
        floatLhMenu.appendChild(item);
      }
      const customRow = document.createElement('div');
      customRow.style.cssText = 'display:flex;align-items:center;gap:4px;padding:6px 4px 2px;margin-top:4px;border-top:1px solid #f1f5f9;';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '0.8';
      inp.max = '5';
      inp.step = '0.1';
      inp.value = curRatio.toFixed(2);
      inp.placeholder = '倍距';
      inp.style.cssText = 'width:62px;height:24px;padding:0 6px;border:1px solid #cbd5e1;border-radius:5px;font-size:12px;color:#1e293b;outline:none;';
      const unit = document.createElement('span');
      unit.textContent = '倍';
      unit.style.cssText = 'font-size:11.5px;color:#64748b;';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '应用';
      okBtn.style.cssText = 'border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;padding:0 8px;font-size:11.5px;cursor:pointer;margin-left:auto;';
      const applyCustom = () => {
        const v = Math.max(0.8, Math.min(5, parseFloat(inp.value) || 1.5));
        closeFloatMenus();
        this.applyStyle({ lineHeight: v });
        this._focusIme();
      };
      okBtn.addEventListener('click', applyCustom);
      inp.addEventListener('keydown', (kev) => {
        kev.stopPropagation();
        if (kev.key === 'Enter') { kev.preventDefault(); applyCustom(); }
        else if (kev.key === 'Escape') { closeFloatMenus(); this._focusIme(); }
      });
      customRow.append(inp, unit, okBtn);
      floatLhMenu.appendChild(customRow);

      const r = btnLh.getBoundingClientRect();
      floatLhMenu.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
      floatLhMenu.style.top = (r.bottom + 5) + 'px';
      floatLhMenu.style.display = 'block';
      openFloatMenu = { btn: btnLh, menu: floatLhMenu, hasBorder: false };
    };

    btnLh.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openFloatLhMenu();
    });

    // 段落排版层级（平行 / 置于上方 / 置于下方）：平行不可重叠且前后就近避让，上方/下方允许自由重叠
    const FLOW_LABELS = { parallel: '平行', above: '上方', below: '下方' };
    const btnFlow = document.createElement('button');
    btnFlow.type = 'button';
    btnFlow.className = 'ofd-float-flow-btn';
    btnFlow.title = '段落层级（平行/置于上方/置于下方）';
    btnFlow.style.cssText =
      'border:none;background:transparent;border-radius:4px;height:24px;' +
      'display:inline-flex;align-items:center;justify-content:center;gap:3px;' +
      'cursor:pointer;font-size:11.5px;color:#334155;padding:0 4px 0 6px;white-space:nowrap;';
    const flowTxtEl = document.createElement('span');
    flowTxtEl.className = 'ofd-float-flow-label';
    flowTxtEl.textContent = FLOW_LABELS[this.flowMode] || '平行';
    const flowCaret = document.createElement('span');
    flowCaret.className = 'ofd-float-caret';
    flowCaret.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:10px;height:16px;color:#64748b;';
    flowCaret.innerHTML = ICONS.caret;
    btnFlow.append(flowTxtEl, flowCaret);

    const floatFlowMenu = document.createElement('div');
    floatFlowMenu.className = 'ofd-float-select-menu ofd-float-flow-menu';
    floatFlowMenu.style.cssText =
      'position:fixed;display:none;min-width:190px;max-height:none;overflow:visible;' +
      'background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:5px;' +
      'box-shadow:0 10px 28px rgba(15,23,42,0.16);z-index:9999;' +
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';
    floatFlowMenu.addEventListener('click', (ev) => ev.stopPropagation());
    floatFlowMenu.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    document.body.appendChild(floatFlowMenu);
    this._floatDropdownMenus.push(floatFlowMenu);

    const openFloatFlowMenu = () => {
      const wasOpen = openFloatMenu && openFloatMenu.menu === floatFlowMenu;
      closeFloatMenus();
      if (wasOpen) return;
      floatFlowMenu.innerHTML = '';
      const optsList = [
        { val: 'parallel', title: '平行', desc: '不重叠，自动避让前后就近落位' },
        { val: 'above', title: '置于上方', desc: '悬浮在顶层，可重叠其他段落' },
        { val: 'below', title: '置于下方', desc: '置于底层，可重叠其他段落' },
      ];
      for (const opt of optsList) {
        const active = this.flowMode === opt.val;
        const item = document.createElement('button');
        item.type = 'button';
        item.dataset.flowMode = opt.val;
        item.style.cssText =
          'width:100%;border:none;border-radius:5px;padding:5px 8px;font-size:12px;cursor:pointer;' +
          'display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;' +
          `background:${active ? '#eff6ff' : 'transparent'};color:${active ? '#2563eb' : '#1e293b'};`;
        item.innerHTML =
          `<span style="display:flex;flex-direction:column;gap:1px;">` +
            `<span style="font-weight:${active ? '600' : '500'};">${opt.title}</span>` +
            `<span style="font-size:10.5px;color:#64748b;">${opt.desc}</span>` +
          `</span>` +
          `<span style="font-size:11px;color:#2563eb;flex-shrink:0;">${active ? '✓' : ''}</span>`;
        item.addEventListener('mouseenter', () => { if (!active) item.style.background = '#f1f5f9'; });
        item.addEventListener('mouseleave', () => { if (!active) item.style.background = 'transparent'; });
        item.addEventListener('click', () => {
          closeFloatMenus();
          if (this.flowMode !== opt.val) {
            this.flowMode = opt.val;
            this.flowModeChanged = true;
            this.dirty = true;
            flowTxtEl.textContent = FLOW_LABELS[opt.val];
            btnFlow.style.color = opt.val === 'parallel' ? '#334155' : '#2563eb';
            if (this.onFlowModeChange) this.onFlowModeChange(opt.val);
          }
          this._focusIme();
        });
        floatFlowMenu.appendChild(item);
      }
      const r = btnFlow.getBoundingClientRect();
      floatFlowMenu.style.left = Math.min(r.left, window.innerWidth - 206) + 'px';
      floatFlowMenu.style.top = (r.bottom + 5) + 'px';
      floatFlowMenu.style.display = 'block';
      openFloatMenu = { btn: btnFlow, menu: floatFlowMenu, hasBorder: false };
    };

    btnFlow.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openFloatFlowMenu();
    });

    const btnDel = mkBtn(ICONS.del, '删除此段落', () => {
      if (this.onDelete) this.onDelete();
    });
    btnDel.style.color = '#dc2626';

    const btnDone = mkBtn('✓ 完成', '完成编辑 (Ctrl+Enter)', () => {
      if (this.onCommit) this.onCommit();
    });
    btnDone.style.cssText =
      'border:none;background:#2563eb;color:#fff;border-radius:5px;height:24px;' +
      'padding:0 9px;cursor:pointer;font-size:12px;font-weight:500;';

    bar.append(fontSel.el, sizeSel.el, btnBold, btnItalic, colorInput, ...alignBtns, btnIndent, btnLh, btnFlow, btnDel, btnDone);

    this._barRefs = { fontSel, sizeSel, btnBold, btnItalic, colorInput, alignBtns, btnIndent, btnLh, btnFlow };
    this._syncToolbarFromCaret();
    return bar;
  }

  _syncToolbarFromCaret() {
    if (!this._barRefs) return;
    const st = this._getActiveCharStyle();
    const { fontSel, sizeSel, btnBold, btnItalic, colorInput, alignBtns, btnIndent, btnLh } = this._barRefs;

    const fn = st.forceFontName || st.fontName || 'SimSun';
    fontSel.value = /黑|Hei/i.test(fn) ? 'SimHei'
      : /楷|Kai/i.test(fn) ? 'KaiTi'
      : /仿宋|Fang/i.test(fn) ? 'FangSong'
      : /雅黑|YaHei/i.test(fn) ? 'Microsoft YaHei'
      : /Times/i.test(fn) ? 'Times New Roman'
      : 'SimSun';

    const opts = Array.from(sizeSel.options);
    let bestOpt = opts[2];
    let bestDiff = Infinity;
    for (const o of opts) {
      const d = Math.abs(parseFloat(o.value) - st.size);
      if (d < bestDiff) { bestDiff = d; bestOpt = o; }
    }
    sizeSel.value = bestOpt.value;

    btnBold.style.background = st.bold ? '#dbeafe' : 'transparent';
    btnBold.style.color = st.bold ? '#1d4ed8' : '#334155';
    btnItalic.style.background = st.italic ? '#dbeafe' : 'transparent';
    btnItalic.style.color = st.italic ? '#1d4ed8' : '#334155';
    colorInput.value = st.color || '#000000';

    for (const b of alignBtns) {
      const active = b.dataset.align === this.align;
      b.style.background = active ? '#dbeafe' : 'transparent';
      b.style.color = active ? '#1d4ed8' : '#334155';
      b.style.border = active ? '1px solid #93c5fd' : 'none';
    }

    const szBase = this.model.size > 0 ? this.model.size : (st.size || 4.2);
    const hasIndent = (this.lines[0] && this.lines[0].indent || 0) >= szBase * 0.8;
    if (btnIndent) {
      btnIndent.style.background = hasIndent ? '#dbeafe' : 'transparent';
      btnIndent.style.color = hasIndent ? '#1d4ed8' : '#334155';
      btnIndent.style.border = hasIndent ? '1px solid #93c5fd' : 'none';
    }
    const curRatio = this.lineStep / szBase;
    if (btnLh) {
      btnLh.title = `段落行高 (${curRatio.toFixed(2)}x)`;
    }

    if (this.onStyleChange) {
      this.onStyleChange({
        fontName: fontSel.value,
        size: st.size,
        bold: st.bold,
        italic: st.italic,
        color: st.color,
        align: this.align,
        firstLineIndent: hasIndent,
        firstLineIndentChars: Number((((this.lines[0] && this.lines[0].indent) || 0) / szBase).toFixed(2)),
        lineHeight: Number(curRatio.toFixed(2)),
      });
    }
  }

  /**
   * 外部顶部工具栏或悬浮格式栏调用：
   * - 有选区时仅修改选中字符（局部改色/加粗/换字体/改字号）；
   * - 无选区时修改整个段落；
   * - 对齐方式始终作用于整段。
   */
  applyStyle(patch) {
    if (!patch) return;
    this.dirty = true;
    this.styleTouched = true;

    if (patch.align) {
      this.align = patch.align;
      this.model.align = patch.align;
      // 实时重排每行水平对齐位置
      for (const ln of this.lines) {
        if (!ln.chars.length) continue;
        const totalW = ln.chars.reduce((s, c) => s + c.advance, 0);
        let startX = this.box.x + (ln.indent || 0);
        if (patch.align === 'center') startX = this.box.x + Math.max(0, (this.box.w - totalW) / 2);
        else if (patch.align === 'right') startX = this.box.x + Math.max(0, this.box.w - totalW);
        let cx = startX;
        for (const ch of ln.chars) {
          ch.x = cx;
          cx += ch.advance;
        }
        ln.startX = startX;
        ln.dirty = true;
      }
    }

    if (patch.firstLineIndentChars != null || patch.firstLineIndent != null) {
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      const indentMm =
        patch.firstLineIndent != null
          ? Math.max(0, Number(patch.firstLineIndent) || 0)
          : Math.max(0, (Number(patch.firstLineIndentChars) || 0) * sz);
      if (this.lines[0]) {
        const oldIndent = this.lines[0].indent || 0;
        this.lines[0].indent = indentMm;
        if (this.isFreeBox) {
          const delta = indentMm - oldIndent;
          this.lines[0].startX = (this.lines[0].startX || this.box.x) + delta;
          for (const ch of this.lines[0].chars) ch.x += delta;
          this.lines[0].dirty = true;
          // 自由框宽度随首行右移自动扩展
          const rightEnd = this.lines[0].chars.length
            ? this.lines[0].chars[this.lines[0].chars.length - 1].x + this.lines[0].chars[this.lines[0].chars.length - 1].advance
            : this.box.x + indentMm + sz;
          if (rightEnd - this.box.x > this.box.w) {
            this.box.w = Math.min(this.slot.box.w - this.box.x - 1, rightEnd - this.box.x + 1);
          }
        } else {
          // 正文段落按新首行缩进重新流式折行，行尾溢出字自动折入下一行，取消缩进则自动回拉
          this._reflowParagraphLines();
        }
      }
    }

    if (patch.lineHeight != null && Number(patch.lineHeight) > 0) {
      const sz = this.model.size > 0 ? this.model.size : 4.2;
      this.lineStep = Math.max(sz * 1.0, sz * Number(patch.lineHeight));
      const y0 = this.lines[0] ? this.lines[0].y : this.box.y + sz * 0.88;
      for (let li = 0; li < this.lines.length; li++) {
        const ln = this.lines[li];
        ln.y = y0 + li * this.lineStep;
        ln.top = ln.y - sz * 0.88;
        for (const ch of ln.chars) {
          ch.y = ln.y;
          ch.top = ln.top;
        }
        ln.dirty = true;
      }
      this.resizedHeight = false;
    }

    const applyToChar = (ch) => {
      let needRemeasure = false;
      if (patch.fontName != null) {
        ch.style.forceFontName = patch.fontName;
        ch.style.fontName = patch.fontName;
        ch.style.fontFamily = fontNameToCss(patch.fontName);
        needRemeasure = true;
      }
      if (patch.size != null) {
        ch.style.size = Number(patch.size);
        needRemeasure = true;
      }
      if (patch.bold != null) {
        ch.style.bold = Boolean(patch.bold);
      }
      if (patch.italic != null) {
        ch.style.italic = Boolean(patch.italic);
      }
      if (patch.color != null) {
        ch.style.color = patch.color;
      }
      if (needRemeasure) {
        const w = measureCharWidthsMm(ch.ch, {
          size: ch.style.size,
          bold: ch.style.bold,
          italic: ch.style.italic,
          cssFamily: ch.style.fontFamily,
        })[0];
        if (w > 0) {
          ch.w = w;
          ch.advance = w;
        }
      }
    };

    const relayoutLineX = (ln) => {
      if (!ln.chars.length) return;
      let cx = ln.chars[0].x;
      for (const ch of ln.chars) {
        ch.x = cx;
        cx += ch.advance;
      }
    };

    const hasOtherPatch =
      patch.fontName != null ||
      patch.size != null ||
      patch.bold != null ||
      patch.italic != null ||
      patch.color != null;

    if (hasOtherPatch) {
      if (!this._isCollapsed()) {
        const { start, end } = this._getOrderedSelection();
        for (let li = start.line; li <= end.line; li++) {
          const ln = this.lines[li];
          const c0 = li === start.line ? start.col : 0;
          const c1 = li === end.line ? end.col : ln.chars.length;
          for (let c = c0; c < c1; c++) applyToChar(ln.chars[c]);
          if (patch.size != null || patch.fontName != null) relayoutLineX(ln);
          ln.dirty = true;
        }
      } else {
        const oldSz = this.model.size > 0 ? this.model.size : 4.2;
        if (patch.fontName != null) {
          this.model.fontName = patch.fontName;
          this.model.forceFontName = patch.fontName;
        }
        if (patch.size != null) {
          const newSz = Number(patch.size);
          this.model.size = newSz;
          if (newSz > 0) {
            // 按字号等比例缩放行步进（自由框 1.32x；正文段落保持在 1.35x~1.85x，避免改小字号后行距过大拆散段落）
            const ratio = this.isFreeBox
              ? 1.32
              : clamp(this.lineStep / oldSz, 1.35, 1.85);
            this.lineStep = newSz * ratio;
          }
        }
        if (patch.bold != null) this.model.bold = Boolean(patch.bold);
        if (patch.italic != null) this.model.italic = Boolean(patch.italic);
        if (patch.color != null) this.model.color = patch.color;

        for (const ln of this.lines) {
          for (const ch of ln.chars) applyToChar(ch);
          if (patch.size != null || patch.fontName != null) relayoutLineX(ln);
          ln.dirty = true;
        }

        // 正文段落修改字号或字体后，按段落框宽重新流式排版（字变小自动合并为更少行，字变大自动折为更多行）
        if (!this.isFreeBox && (patch.size != null || patch.fontName != null)) {
          this._reflowParagraphLines();
        } else if (this.isFreeBox && patch.size != null) {
          const newSz = Number(patch.size);
          const y0 = this.lines[0] ? this.lines[0].y : this.box.y + newSz * 0.88;
          for (let li = 0; li < this.lines.length; li++) {
            const ln = this.lines[li];
            ln.y = y0 + li * this.lineStep;
            ln.top = ln.y - newSz * 0.88;
            ln.h = newSz * 1.12;
            for (const ch of ln.chars) {
              ch.y = ln.y;
              ch.top = ln.top;
              ch.h = ln.h;
            }
          }
        }
      }
    }

    this._recomputeBoxHeight();
    this._renderAllDirtyLines();
    this._renderCaretAndSelection();
  }

  /**
   * 将正文段落的所有字符按当前框宽 box.w 与新字号/行步进重新流式排版：
   * - 缩小字号后自动合并为更少行；
   * - 放大字号后自动折为更多行；
   * - 保留首行缩进与全部原始 SVG <g> 引用（以便取消编辑时完整恢复）。
   */
  _reflowParagraphLines() {
    if (!this.lines.length) return;
    const sz = this.model.size > 0 ? this.model.size : 4.2;
    const firstIndent = this.lines[0].indent || 0;
    const baseTop = this.box.y;
    const allOrigGs = [];
    // 按硬回车（hardBreak）分块流式重排，保留用户手动换行，软折行随框宽自由合行/折行
    const hardChunks = [[]];
    for (let li = 0; li < this.lines.length; li++) {
      const ln = this.lines[li];
      if (ln.origGs) {
        for (const g of ln.origGs) {
          if (!allOrigGs.includes(g)) allOrigGs.push(g);
        }
      }
      if (li > 0 && ln.hardBreak) {
        hardChunks.push([]);
      }
      const curChunk = hardChunks[hardChunks.length - 1];
      for (const ch of ln.chars) curChunk.push(ch);
    }

    const maxW = Math.max(sz * 2, this.box.w);
    const newLines = [];
    let curChars = [];
    let curW = 0;

    const flushLine = (isHardStart = false) => {
      const li = newLines.length;
      const ind = li === 0 ? firstIndent : 0;
      const y = baseTop + sz * 0.88 + li * this.lineStep;
      const top = y - sz * 0.88;
      const h = sz * 1.15;
      let cx = this.box.x + ind;
      for (const ch of curChars) {
        ch.x = cx;
        ch.y = y;
        ch.top = top;
        ch.h = h;
        cx += ch.advance;
      }
      newLines.push({
        y,
        top,
        h,
        startX: this.box.x + ind,
        indent: ind,
        hardBreak: isHardStart,
        chars: curChars,
        origGs: li === 0 ? allOrigGs : [],
        dirty: true,
      });
      curChars = [];
      curW = 0;
    };

    for (let ci = 0; ci < hardChunks.length; ci++) {
      const chunk = hardChunks[ci];
      let firstLineOfChunk = ci > 0;
      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];
        const ind = newLines.length === 0 ? firstIndent : 0;
        const avail = Math.max(sz, maxW - ind);
        if (curChars.length > 0 && curW + ch.advance > avail + 0.05) {
          flushLine(firstLineOfChunk);
          firstLineOfChunk = false;
        }
        curChars.push(ch);
        curW += ch.advance;
      }
      if (curChars.length > 0 || ci > 0 || newLines.length === 0) {
        flushLine(firstLineOfChunk);
      }
    }

    this.lines = newLines;
    this.resizedHeight = false;
    const lastIdx = this.lines.length - 1;
    this.focus = { line: lastIdx, col: this.lines[lastIdx].chars.length };
    this.anchor = { ...this.focus };
  }

  getSelectionState() {
    const st = this._getActiveCharStyle();
    const szBase = this.model.size > 0 ? this.model.size : (st.size || 4.2);
    return {
      mode: 'editing-text',
      pageIndex: this.pageIndex,
      ids: this.model.ids,
      fontName: st.forceFontName || st.fontName || this.model.fontName,
      size: st.size,
      bold: Boolean(st.bold),
      italic: Boolean(st.italic),
      color: st.color || '#000000',
      align: this.align,
      firstLineIndent: Boolean(((this.lines[0] && this.lines[0].indent) || 0) >= szBase * 0.8),
      firstLineIndentChars: Number((((this.lines[0] && this.lines[0].indent) || 0) / szBase).toFixed(1)),
      lineHeight: Number((this.lineStep / szBase).toFixed(2)),
      box: { ...this.box },
    };
  }

  /**
   * 将当前 SVG 编辑态转为规范的 ParagraphModel（保留每字符精确 advance，写回 OFD XML 零漂移）
   */
  extractResult() {
    if (!this.dirty && !this.geomChanged && !this.isFreeBox) {
      return { changed: false, empty: false };
    }

    const outLines = [];
    let fullText = '';
    for (let li = 0; li < this.lines.length; li++) {
      const ln = this.lines[li];
      const runs = [];
      for (const ch of ln.chars) {
        const prev = runs[runs.length - 1];
        if (
          prev &&
          prev.fontName === ch.style.fontName &&
          prev.forceFontName === ch.style.forceFontName &&
          prev.fontId === ch.style.fontId &&
          Math.abs(prev.size - ch.style.size) < 0.05 &&
          prev.color === ch.style.color &&
          Boolean(prev.bold) === Boolean(ch.style.bold) &&
          Boolean(prev.italic) === Boolean(ch.style.italic)
        ) {
          prev.text += ch.ch;
          prev.charWidths.push(ch.advance);
        } else {
          runs.push({
            text: ch.ch,
            fontName: ch.style.fontName,
            forceFontName: ch.style.forceFontName,
            fontId: ch.style.fontId,
            size: ch.style.size,
            color: ch.style.color,
            bold: Boolean(ch.style.bold),
            italic: Boolean(ch.style.italic),
            charWidths: [ch.advance],
          });
        }
      }
      const lineStr = runs.map((r) => r.text).join('');
      if (li > 0) fullText += '\n';
      fullText += lineStr;
      outLines.push({
        indent: ln.indent || 0,
        runs: runs.length ? runs : [{
          text: '',
          fontName: this.model.fontName,
          forceFontName: this.model.forceFontName || null,
          fontId: this.model.fontId,
          size: this.model.size,
          color: this.model.color,
          bold: this.model.bold,
          italic: this.model.italic,
          charWidths: [],
        }],
      });
    }

    const empty = !fullText.trim();
    return {
      changed: true,
      empty,
      isFreeBox: this.isFreeBox,
      resizedWidth: this.resizedWidth,
      geomChanged: this.geomChanged,
      origBox: { ...this.origBox },
      flowMode: this.flowMode,
      flowModeChanged: this.flowModeChanged,
      actualWidthMm: this.box.w,
      model: {
        ...this.model,
        box: { ...this.box },
        lineStep: this.lineStep,
        align: this.align,
        lines: outLines,
        text: fullText,
        isMultiLine: outLines.length > 1,
      },
    };
  }

  destroy(restoreOrig = false) {
    if (this._destroyed) return;
    this._destroyed = true;
    this.slot.stageEl.removeEventListener('mousedown', this._onStageMouseDown, true);
    document.removeEventListener('mousemove', this._onDocMouseMove);
    document.removeEventListener('mouseup', this._onDocMouseUp);
    if (this._onDocClickCloseFloatMenus) {
      document.removeEventListener('click', this._onDocClickCloseFloatMenus);
    }
    if (this._floatDropdownMenus) {
      for (const m of this._floatDropdownMenus) {
        if (m && m.parentNode) m.parentNode.removeChild(m);
      }
      this._floatDropdownMenus = [];
    }

    if (restoreOrig) {
      for (const ln of this.lines) {
        if (!ln.origGs) continue;
        for (const g of ln.origGs) g.style.visibility = '';
      }
      for (const wf of this._hiddenWireframes) {
        wf.style.visibility = '';
      }
    }
    if (this.editLayerG && this.editLayerG.parentNode) {
      this.editLayerG.parentNode.removeChild(this.editLayerG);
    }
    if (this.slot.overlayEl) this.slot.overlayEl.innerHTML = '';
  }
}
