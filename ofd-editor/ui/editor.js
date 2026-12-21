// ==================== 类 Word OFD 连续多页在线交互编辑器 ====================
// 视图层：全页垂直连续滚动（IntersectionObserver 按需懒渲染）+ 选中/缩放叠加层
//         + contenteditable 段落编辑浮层 + 悬浮快捷格式工具条（Floating Toolbar）
// 数据层：OfdDocumentSession 增量无损 XML 补丁 + HistoryManager 快照撤销栈

import { HistoryManager } from '../core/history.js';
import { createBlankOfdBytes, OfdDocumentSession } from '../core/xml-patch.js';
import { generateOfficialDoc } from '../doc/official-doc.js';
import { collectPageParagraphs, findParagraphByObjectId } from '../text/model.js';
import { SvgTextEditor } from './svg-text-editor.js';
import {
  clearSnapGuides,
  collectSnapTargets,
  computeSnapForMove,
  renderSnapGuides,
} from './snap-guides.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

import { overlayMethods } from './overlay-manager.js';
import { searchReplaceMethods } from './search-replace.js';
import { layoutMethods } from './layout-ops.js';
import { contextMethods } from '../agent/context-builder.js';
import { actionExecutorMethods } from '../agent/action-executor.js';


export class OfdEditor {
  constructor(container, options = {}) {
    if (!container) throw new Error('必须提供挂载容器 container');
    this.container = container;
    this.options = {
      width: options.width || 794,       // 100% 缩放时基准页宽（A4 96dpi）
      paragraphMode: options.paragraphMode !== false,
      showMargins: options.showMargins !== false,
      showCornerMarks: Boolean(options.showCornerMarks),
      showLineNumbers: Boolean(options.showLineNumbers),
      showParagraphNumbers: Boolean(options.showParagraphNumbers),
      onStateChange: typeof options.onStateChange === 'function' ? options.onStateChange : null,
      onSelectionChange: typeof options.onSelectionChange === 'function' ? options.onSelectionChange : null,
      onNotice: typeof options.onNotice === 'function' ? options.onNotice : null,
      onPrompt: typeof options.onPrompt === 'function' ? options.onPrompt : null,
      onAiExport: typeof options.onAiExport === 'function' ? options.onAiExport : null,
      onAiViewOption: typeof options.onAiViewOption === 'function' ? options.onAiViewOption : null,
      onGutterRefClick: typeof options.onGutterRefClick === 'function' ? options.onGutterRefClick : null,
    };

    this.ofd = null;
    this.session = null;
    this._gutterInteractive = false;
    this.history = new HistoryManager(50);
    this.pageIndex = 0;       // 当前活动页（用于插入/页序操作/状态栏显示）
    this.zoom = 1;
    this.readOnly = false;
    this.lockedBySignature = false;
    this.dirty = false;
    this.totalChars = 0;
    this.mode = 'edit';         // 'edit'（编辑正文）| 'annotate'（批注/划词）| 'view'（页面/视图）
    this.editSubMode = 'text';  // 'text'（正文编辑）| 'object'（对象选择）
    this.activeTool = 'select'; // 'select' | 'highlight' | 'underline' | 'strikeout' | 'pen' | 'rectangle' | 'note'
    this.annotColor = '#ffdd00';

    this.pageSlots = [];      // [{ index, box, stageEl, svgWrapEl, overlayEl, marginEl, rendered, svgEl }]
    this.selected = null;     // { pageIndex, id, type, box, el }
    this.activeTextEdit = null; // { pageIndex, block, editorEl, floatBarEl, hiddenEls }
    this.freeTextBoxIds = new Set(); // 记录用户插入的自由文本框 ID，再次点击时保持宽度自适应与回车手动换行
    this.paraFlowModes = new Map();  // 段落排版层级：'parallel'(默认平行不重叠) | 'above'(置于上方可重叠) | 'below'(置于下方可重叠)
    this._pageRotations = new Map(); // 记录每页累计旋转角度（0/90/180/270），供 AI 上下文读取
    this.pendingTextInsert = null;   // 待放置文本框配置（点击「文本框」后，再次点击页面内容才创建）
    this._dragState = null;
    this._drawState = null;
    this._selPopupEl = null;
    this._savedRange = null;
    this._observer = null;

    this._initDom();
    this._bindGlobalEvents();
  }

  _initDom() {
    this.container.innerHTML = '';
    this.pagesListEl = document.createElement('div');
    this.pagesListEl.className = 'ofd-editor-pages';
    this.pagesListEl.style.cssText =
      'display:flex;flex-direction:column;align-items:center;gap:22px;padding:18px 0 48px;width:100%;';
    this.container.appendChild(this.pagesListEl);
  }

  _bindGlobalEvents() {
    this._onMouseMove = (e) => this._handleDragMove(e);
    this._onMouseUp = () => this._handleDragEnd();
    this._onKeyDown = (e) => this._handleKeyDown(e);
    if (typeof window !== 'undefined') {
      window.addEventListener('mousemove', this._onMouseMove);
      window.addEventListener('mouseup', this._onMouseUp);
      window.addEventListener('keydown', this._onKeyDown);
    }
  }

  destroy() {
    if (this._observer) this._observer.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('mousemove', this._onMouseMove);
      window.removeEventListener('mouseup', this._onMouseUp);
      window.removeEventListener('keydown', this._onKeyDown);
    }
    this.container.innerHTML = '';
  }

  _notice(msg, level = 'info') {
    if (this.options.onNotice) this.options.onNotice(msg, level);
  }

  // 统一自定义输入弹窗（优先走宿主 onPrompt，否则内置同风格模态框，绝不使用浏览器原生 window.prompt）
  _promptInput(opts = {}) {
    if (this.options.onPrompt) {
      return Promise.resolve(this.options.onPrompt(opts));
    }
    if (typeof document === 'undefined') {
      return Promise.resolve(opts.defaultValue || '');
    }
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'ofd-prompt-mask';
      mask.style.cssText =
        'position:fixed;inset:0;background:rgba(15,23,42,0.36);backdrop-filter:blur(2px);' +
        'display:flex;align-items:center;justify-content:center;z-index:9999;' +
        'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI",sans-serif;';

      const card = document.createElement('div');
      card.style.cssText =
        'width:380px;max-width:92vw;background:#fff;border:1px solid #e2e8f0;border-radius:10px;' +
        'box-shadow:0 16px 40px rgba(15,23,42,0.18);overflow:hidden;';

      const head = document.createElement('div');
      head.style.cssText =
        'padding:12px 16px;border-bottom:1px solid #eef2f6;display:flex;align-items:center;' +
        'justify-content:space-between;font-weight:600;font-size:13.5px;color:#1e293b;';
      head.innerHTML = `<span>${opts.title || '输入内容'}</span>`;

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="4" y1="4" x2="12" y2="12"/><line x1="12" y1="4" x2="4" y2="12"/></svg>';
      closeBtn.style.cssText = 'border:none;background:transparent;color:#64748b;cursor:pointer;padding:2px;display:inline-flex;border-radius:4px;';
      head.appendChild(closeBtn);

      const body = document.createElement('div');
      body.style.cssText = 'padding:14px 16px;';
      const lbl = document.createElement('label');
      lbl.textContent = opts.label || '内容';
      lbl.style.cssText = 'display:block;font-size:12px;font-weight:500;color:#475569;margin-bottom:6px;';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.value = opts.defaultValue || '';
      inp.placeholder = opts.placeholder || '';
      inp.style.cssText =
        'width:100%;height:34px;padding:0 10px;border:1px solid #cbd5e1;border-radius:6px;' +
        'font-size:13px;color:#1e293b;background:#f8fafc;outline:none;box-sizing:border-box;';
      body.append(lbl, inp);

      if (Array.isArray(opts.presets) && opts.presets.length) {
        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;';
        for (const p of opts.presets) {
          const c = document.createElement('button');
          c.type = 'button';
          c.textContent = p;
          c.style.cssText =
            'border:1px solid #e2e8f0;background:#f8fafc;color:#475569;font-size:11.5px;' +
            'padding:3px 9px;border-radius:999px;cursor:pointer;';
          c.addEventListener('click', () => { inp.value = p; inp.focus(); });
          chips.appendChild(c);
        }
        body.appendChild(chips);
      }

      const foot = document.createElement('div');
      foot.style.cssText =
        'padding:10px 16px;border-top:1px solid #eef2f6;background:#fafbfc;' +
        'display:flex;justify-content:flex-end;gap:8px;';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.textContent = '取消';
      cancelBtn.style.cssText =
        'border:1px solid #e2e8f0;background:#fff;color:#334155;border-radius:6px;' +
        'padding:5px 12px;font-size:12.5px;cursor:pointer;';
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.textContent = '确定';
      okBtn.style.cssText =
        'border:1px solid #2563eb;background:#2563eb;color:#fff;border-radius:6px;' +
        'padding:5px 14px;font-size:12.5px;cursor:pointer;';
      foot.append(cancelBtn, okBtn);

      card.append(head, body, foot);
      mask.appendChild(card);
      document.body.appendChild(mask);

      const finish = (val) => {
        if (mask.parentNode) mask.parentNode.removeChild(mask);
        resolve(val);
      };
      closeBtn.addEventListener('click', () => finish(null));
      cancelBtn.addEventListener('click', () => finish(null));
      mask.addEventListener('click', (ev) => { if (ev.target === mask) finish(null); });
      okBtn.addEventListener('click', () => finish(inp.value.trim() || null));
      inp.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') { ev.preventDefault(); finish(inp.value.trim() || null); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(null); }
      });
      setTimeout(() => { inp.focus(); inp.select(); }, 20);
    });
  }

  // 是否允许编辑正文内容（仅在「编辑」选项卡、非只读、无签章锁定时允许）
  isEditable() {
    return Boolean(this.session) && !this.lockedBySignature && !this.readOnly && this.mode === 'edit';
  }

  // 是否允许添加/删除批注（仅在「批注」选项卡、非只读、无签章锁定时允许）
  isAnnotatable() {
    return Boolean(this.session) && !this.lockedBySignature && !this.readOnly && this.mode === 'annotate';
  }

  // 是否允许执行页面结构操作或撤销/重做（未只读、无签章锁定即可）
  isDocMutable() {
    return Boolean(this.session) && !this.lockedBySignature && !this.readOnly;
  }

  _emitState() {
    if (!this.options.onStateChange) return;
    this.options.onStateChange({
      loaded: Boolean(this.session),
      pageIndex: this.pageIndex,
      pageCount: this.session ? this.session.pages.length : 0,
      zoom: this.zoom,
      totalChars: this.totalChars,
      canUndo: this.history.canUndo(),
      canRedo: this.history.canRedo(),
      hasSignatures: this.session ? this.session.hasSignatures() : false,
      signatureCount: this.session ? this.session.getSignatureCount() : 0,
      signaturesStripped: this.session ? this.session.signaturesStripped : false,
      lockedBySignature: this.lockedBySignature,
      readOnly: this.readOnly,
      mode: this.mode,
      editSubMode: this.editSubMode,
      activeTool: this.activeTool,
      placingTextBox: Boolean(this.pendingTextInsert),
      annotCount: this.session ? this.session.getAnnotations().length : 0,
      paragraphMode: this.options.paragraphMode,
      showMargins: this.options.showMargins,
      showCornerMarks: this.options.showCornerMarks,
      showLineNumbers: this.options.showLineNumbers,
      showParagraphNumbers: this.options.showParagraphNumbers,
      dirty: this.dirty,
    });
  }

  _emitSelection() {
    if (!this.options.onSelectionChange) return;
    if (this.activeTextEdit) {
      this.options.onSelectionChange(this.activeTextEdit.getSelectionState());
      return;
    }
    if (this.selected) {
      this.options.onSelectionChange({
        mode: 'selected',
        pageIndex: this.selected.pageIndex,
        id: this.selected.id,
        type: this.selected.type,
        box: { ...this.selected.box },
      });
      return;
    }
    this.options.onSelectionChange({ mode: 'none' });
  }

  // ==================== 加载文档与多页连续布局 ====================
  async load(source) {
    const OFD = globalThis.OFD;
    if (!OFD || typeof OFD.load !== 'function') {
      throw new Error('请先加载核心引擎 ofd.js（globalThis.OFD）');
    }
    this.cancelTextEdit();
    this.clearSelection();

    const ofd = await OFD.load(source);
    this.ofd = ofd;
    this.session = await new OfdDocumentSession(ofd).init();
    this.history.clear();
    this.history.push(this.session.takeSnapshot());
    this.pageIndex = 0;
    this.dirty = false;
    this.readOnly = false;
    this.freeTextBoxIds.clear();
    this.paraFlowModes.clear();
    this._pageRotations.clear();
    this.lockedBySignature = this.session.hasSignatures();

    await this._rebuildAllPageSlots();
    this._emitState();
    this._emitSelection();

    if (this.lockedBySignature) {
      this._notice(
        `检测到文档包含 ${this.session.getSignatureCount()} 个数字签章，当前为只读保护模式；点击「剥离签章并解锁编辑」可转为未签章副本。`,
        'warn',
      );
    }
    return this;
  }

  async stripSignatures() {
    if (!this.session) return null;
    const res = await this.session.stripSignatures();
    this.lockedBySignature = false;
    this.readOnly = false;
    this.dirty = true;
    this.history.push(this.session.takeSnapshot());
    await this._reloadAllPages();
    this._emitState();
    this._notice(`已剥离 ${res.strippedCount} 个数字签章，现已解锁编辑（导出时将生成未签章副本）。`, 'ok');
    return res;
  }

  setReadOnly(flag) {
    this.readOnly = Boolean(flag);
    if (this.readOnly) {
      this.activeTool = 'select';
      this.commitTextEdit();
      this.clearSelection();
      this._clearSelectionAnnotPopup();
    }
    this._updateMarginGuides();
    this._updateInteractionMode();
    this._emitState();
  }

  // 切换顶部选项卡模式：'edit'（可编辑文字）| 'annotate'（划词批注，禁止改字）| 'view'（页面/视图）
  async setMode(mode) {
    const next = mode === 'annotate' || mode === 'view' ? mode : 'edit';
    if (this.mode === next) return;
    await this.commitTextEdit();
    this.clearSelection();
    this._clearSelectionAnnotPopup();
    this.mode = next;
    if (next !== 'annotate') {
      this.activeTool = 'select';
    }
    this._updateMarginGuides();
    this._updateInteractionMode();
    this._emitState();
  }

  setTool(tool, color) {
    if (tool !== 'select' && !this.isAnnotatable()) {
      if (!this.isDocMutable()) {
        this._ensureEditable();
        return;
      }
      this.mode = 'annotate';
    }
    this.activeTool = tool || 'select';
    if (color) this.annotColor = color;
    this.commitTextEdit();
    this.clearSelection();
    this._clearSelectionAnnotPopup();
    this._updateInteractionMode();
    this._emitState();
  }

  // 批注模式下允许原生划选 SVG 文字（user-select: text），画笔/矩形/便签用十字准星，编辑模式禁止浏览器默认拖选以便拖拽图元
  _isTextSelectAnnotTool() {
    return (
      this.isAnnotatable() &&
      ['select', 'highlight', 'underline', 'strikeout'].includes(this.activeTool)
    );
  }

  _updateInteractionMode() {
    const textSelect = this._isTextSelectAnnotTool();
    const drawCrosshair = this.isAnnotatable() && !textSelect;
    for (const slot of this.pageSlots) {
      if (slot.stageEl) {
        slot.stageEl.style.userSelect = textSelect ? 'text' : 'none';
      }
      if (slot.svgWrapEl) {
        slot.svgWrapEl.style.cursor = textSelect ? 'text' : drawCrosshair ? 'crosshair' : '';
      }
    }
  }

  _clearSelectionAnnotPopup() {
    if (this._selPopupEl && this._selPopupEl.parentNode) {
      this._selPopupEl.parentNode.removeChild(this._selPopupEl);
    }
    if (this._annotFocusEl && this._annotFocusEl.parentNode) {
      this._annotFocusEl.parentNode.removeChild(this._annotFocusEl);
    }
    if (Array.isArray(this._annotFocusEls)) {
      for (const el of this._annotFocusEls) {
        if (el && el.parentNode) el.parentNode.removeChild(el);
      }
    }
    this._selPopupEl = null;
    this._annotFocusEl = null;
    this._annotFocusEls = [];
  }

  getAnnotations() {
    return this.session ? this.session.getAnnotations() : [];
  }

  // 获取指定页（或当前页）的所有文档图元对象：
  // 文字按逻辑段落聚合（与画布虚线框一致，不再拆出孤立标点碎片），图片与图形逐个列出
  async getPageObjects(pageIndex = this.pageIndex) {
    const idx = clamp(pageIndex, 0, Math.max(0, this.pageSlots.length - 1));
    const slot = this.pageSlots[idx];
    const items = [];
    const parsed = await this._ensurePageParsed(idx);

    // 1. 按逻辑段落聚合文字对象
    if (parsed) {
      const blocks = collectPageParagraphs(
        parsed,
        this.ofd.document,
        this.options.paragraphMode,
        this._getIsolatedTextIds(),
      );
      for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        const ids = Array.isArray(blk.ids) && blk.ids.length ? blk.ids.map(String) : [];
        if (!ids.length) continue;
        items.push({
          pageIndex: idx,
          id: ids[0],
          ids,
          type: 'text',
          box: blk.box ? { ...blk.box } : { x: 0, y: 0, w: 0, h: 0 },
          textPreview: (blk.text || '').replace(/\s+/g, ' ').trim(),
          lineCount: Array.isArray(blk.lines) ? blk.lines.length : 1,
        });
      }
    }

    // 2. 收集图片与图形对象（按视觉绘制逆序，上层在前）
    if (slot && slot.rendered && slot.svgWrapEl) {
      const nodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="image"], [data-ofd-type="path"]');
      for (let i = nodes.length - 1; i >= 0; i--) {
        const el = nodes[i];
        const id = el.getAttribute('data-ofd-id');
        const type = el.getAttribute('data-ofd-type');
        if (!id || (type !== 'image' && type !== 'path')) continue;
        items.push({
          pageIndex: idx,
          id: String(id),
          ids: [String(id)],
          type,
          box: this._readBoxFromEl(el),
          textPreview: '',
        });
      }
    } else if (parsed && parsed.layers) {
      const nonText = [];
      for (let li = 0; li < parsed.layers.length; li++) {
        const objs = parsed.layers[li].objects || [];
        for (let oi = 0; oi < objs.length; oi++) {
          const o = objs[oi];
          if (!o || o.id == null || (o.type !== 'image' && o.type !== 'path')) continue;
          nonText.push({
            pageIndex: idx,
            id: String(o.id),
            ids: [String(o.id)],
            type: o.type,
            box: o.boundary ? { ...o.boundary } : { x: 0, y: 0, w: 0, h: 0 },
            textPreview: '',
          });
        }
      }
      for (let i = nonText.length - 1; i >= 0; i--) items.push(nonText[i]);
    }

    return items;
  }

  // 从侧边栏「文件对象」点击定位并选中指定对象
  async focusObjectById(pageIndex, objId) {
    if (!this.pageSlots[pageIndex]) return false;
    await this.commitTextEdit();
    this.scrollToPage(pageIndex, true);
    if (!this.pageSlots[pageIndex].rendered) {
      await this._renderPageSlot(pageIndex);
    }
    const slot = this.pageSlots[pageIndex];
    if (!slot || !slot.svgWrapEl) return false;
    const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${CSS.escape(String(objId))}"]`);
    if (!el) return false;
    const type = el.getAttribute('data-ofd-type') || 'unknown';
    const box = this._readBoxFromEl(el);

    if (this.isEditable()) {
      if (type === 'text') {
        await this.startTextEdit(pageIndex, String(objId), null, {
          isFreeBox: this.freeTextBoxIds.has(String(objId)),
        });
        return true;
      }
      this.clearSelection();
      this.selected = { pageIndex, id: String(objId), type, box, el };
      this._renderSelectionBox();
      this._emitState();
      this._emitSelection();
      return true;
    }

    // 非编辑模式下脉冲高亮定位
    await this.focusAnnotation(pageIndex, box, [box]);
    return true;
  }

  // 从侧边栏「文件对象」直接删除指定图元或整段文字对象（单次撤销）
  async deleteObjectById(pageIndex, objId, ids = null) {
    if (!this._ensureEditable()) return false;
    await this.commitTextEdit();
    this.clearSelection();
    const idList = Array.isArray(ids) && ids.length ? ids.map(String) : [String(objId)];
    let deletedAny = false;
    for (const id of idList) {
      const ok = await this.session.deleteObject(pageIndex, id);
      if (ok) {
        deletedAny = true;
        this.freeTextBoxIds.delete(id);
      }
    }
    if (deletedAny) {
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      this._emitState();
      this._emitSelection();
      this._notice(idList.length > 1 ? '已删除该文字段落。' : `已删除对象 #${objId}。`, 'ok');
    }
    return deletedAny;
  }

  async deleteAnnotation(pageIndex, annotId, annotPath) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return false;
    }
    const ok = await this.session.deleteAnnotation(pageIndex, annotId, annotPath);
    if (ok) {
      this._pushHistory();
      await this._reloadAndRenderPage(pageIndex);
      this._emitState();
      this._notice('已删除该批注。', 'ok');
    }
    return ok;
  }

  async focusAnnotation(pageIndex, boundary, rects) {
    if (!this.pageSlots[pageIndex]) return;
    this.scrollToPage(pageIndex, true);
    if (!this.pageSlots[pageIndex].rendered) {
      await this._renderPageSlot(pageIndex);
    }
    const slot = this.pageSlots[pageIndex];
    const targetRects = Array.isArray(rects) && rects.length ? rects : (boundary ? [boundary] : []);
    if (!slot || !targetRects.length) return;
    const scale = this._pxPerMm(pageIndex);
    const pulses = [];
    for (const r of targetRects) {
      const rh = Math.max(r.h, 3.6);
      const ry = r.y + (r.h - rh) / 2;
      const pulse = document.createElement('div');
      pulse.className = 'ofd-annot-focus-pulse';
      pulse.style.cssText =
        `position:absolute;left:${r.x * scale - 2}px;top:${ry * scale - 2}px;` +
        `width:${Math.max(12, r.w * scale + 4)}px;height:${Math.max(10, rh * scale + 4)}px;` +
        `border:2px solid #f59e0b;background:rgba(245,158,11,0.16);border-radius:3px;pointer-events:none;z-index:35;box-sizing:border-box;`;
      slot.overlayEl.appendChild(pulse);
      pulses.push(pulse);
    }
    setTimeout(() => {
      for (const p of pulses) {
        if (p.parentNode) p.parentNode.removeChild(p);
      }
    }, 1600);
  }

  setParagraphMode(enabled) {
    this.options.paragraphMode = Boolean(enabled);
    for (let i = 0; i < this.pageSlots.length; i++) {
      if (this.pageSlots[i].rendered) this._renderWireframesForSlot(i);
    }
    this._emitState();
  }

  setShowMargins(show) {
    this.options.showMargins = Boolean(show);
    this._updateMarginGuides();
    this._emitState();
  }

  _updateMarginGuides() {
    // 「显示线框」作为视图开关，在非只读模式下实时生效（在「视图」选项卡切换时也能立即看到变化）
    const visible = this.options.showMargins && !this.readOnly && !this.lockedBySignature;
    for (let i = 0; i < this.pageSlots.length; i++) {
      const slot = this.pageSlots[i];
      if (slot.marginEl) slot.marginEl.style.display = visible ? 'block' : 'none';
      if (slot.wireframeEl) {
        slot.wireframeEl.style.display = visible ? 'block' : 'none';
        if (visible && slot.rendered && !slot.wireframeEl.childElementCount) {
          this._renderWireframesForSlot(i);
        }
      }
    }
  }

  // 在「显示线框」开启时，按合并后的逻辑段落块绘制整洁的浅灰虚线框，避免碎片化竖线
  _renderWireframesForSlot(idx) {
    const slot = this.pageSlots[idx];
    if (!slot || !slot.wireframeEl || !slot.svgWrapEl) return;
    slot.wireframeEl.innerHTML = '';
    const visible = this.options.showMargins && !this.readOnly && !this.lockedBySignature;
    slot.wireframeEl.style.display = visible ? 'block' : 'none';
    if (!visible || !slot.rendered) return;

    const scale = this._pxPerMm(idx);
    const pg = this.ofd && this.ofd.document && this.ofd.document.pages[idx];
    const parsed = pg && pg._parsed;
    const frag = document.createDocumentFragment();

    if (parsed) {
      const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        const b = blk.box;
        if (!b || (b.w <= 0 && b.h <= 0)) continue;
        const boxEl = document.createElement('div');
        boxEl.className = 'ofd-text-wireframe';
        boxEl.dataset.wfIds = ',' + blk.ids.join(',') + ',';
        boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
        boxEl.style.cssText =
          `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;` +
          `width:${Math.max(10, b.w * scale + 2)}px;height:${Math.max(12, b.h * scale + 2)}px;` +
          `border:1px dashed rgba(148,163,184,0.78);border-radius:2px;box-sizing:border-box;pointer-events:none;`;
        frag.appendChild(boxEl);
      }
    } else {
      const textNodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="text"]');
      for (let i = 0; i < textNodes.length; i++) {
        const b = this._readBoxFromEl(textNodes[i]);
        if (!b || (b.w <= 0 && b.h <= 0)) continue;
        const boxEl = document.createElement('div');
        boxEl.className = 'ofd-text-wireframe';
        const oid = textNodes[i].getAttribute('data-ofd-id');
        if (oid != null) boxEl.dataset.wfIds = `,${oid},`;
        boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
        boxEl.style.cssText =
          `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;` +
          `width:${Math.max(8, b.w * scale + 2)}px;height:${Math.max(10, b.h * scale + 2)}px;` +
          `border:1px dashed rgba(148,163,184,0.75);border-radius:1px;box-sizing:border-box;pointer-events:none;`;
        frag.appendChild(boxEl);
      }
    }
    // 图片可编辑虚线框（与文字段落线框风格一致，提示文中原有与新插图片均可点击编辑）
    const imgNodes = slot.svgWrapEl.querySelectorAll('[data-ofd-type="image"]');
    for (let i = 0; i < imgNodes.length; i++) {
      const b = this._readBoxFromEl(imgNodes[i]);
      if (!b || (b.w <= 0 && b.h <= 0)) continue;
      const boxEl = document.createElement('div');
      boxEl.className = 'ofd-image-wireframe';
      const oid = imgNodes[i].getAttribute('data-ofd-id');
      if (oid != null) boxEl.dataset.wfIds = `,${oid},`;
      boxEl.dataset.wfBox = `${b.x} ${b.y} ${b.w} ${b.h}`;
      boxEl.style.cssText =
        `position:absolute;left:${b.x * scale - 1}px;top:${b.y * scale - 1}px;` +
        `width:${Math.max(10, b.w * scale + 2)}px;height:${Math.max(10, b.h * scale + 2)}px;` +
        `border:1px dashed rgba(148,163,184,0.78);border-radius:2px;box-sizing:border-box;pointer-events:none;`;
      frag.appendChild(boxEl);
    }

    slot.wireframeEl.appendChild(frag);
  }

  setShowLineNumbers(flag) {
    this.options.showLineNumbers = Boolean(flag);
    this._updateGutters();
    this._emitState();
  }

  setShowParagraphNumbers(flag) {
    this.options.showParagraphNumbers = Boolean(flag);
    this._updateGutters();
    this._emitState();
  }

  // 控制页外左侧段落号/行号是否可点击引用（打开 AI 助手时开启，关闭时恢复只读）
  setGutterInteractive(flag) {
    const next = Boolean(flag);
    if (this._gutterInteractive === next) return;
    this._gutterInteractive = next;
    this._updateGutters();
  }

  _updateGutters() {
    const anyOn = Boolean(this.options.showLineNumbers || this.options.showParagraphNumbers);
    for (let i = 0; i < this.pageSlots.length; i++) {
      const slot = this.pageSlots[i];
      if (!slot || !slot.gutterEl) continue;
      slot.gutterEl.style.display = anyOn ? 'block' : 'none';
      if (anyOn && slot.rendered) {
        this._renderGutterForSlot(i);
      } else {
        slot.gutterEl.innerHTML = '';
      }
    }
  }

  // 在页面纸张外侧左栏绘制行号与段落号（默认关闭，不遮挡正文且随页面滚动缩放）
  async _renderGutterForSlot(idx) {
    const slot = this.pageSlots[idx];
    if (!slot || !slot.gutterEl) return;
    slot.gutterEl.innerHTML = '';
    const showLine = Boolean(this.options.showLineNumbers);
    const showPara = Boolean(this.options.showParagraphNumbers);
    if ((!showLine && !showPara) || !slot.rendered) {
      slot.gutterEl.style.display = 'none';
      return;
    }
    slot.gutterEl.style.display = 'block';

    const parsed = await this._ensurePageParsed(idx);
    if (!parsed || this.pageSlots[idx] !== slot) return;

    const scale = this._pxPerMm(idx);
    const interactive = Boolean(this._gutterInteractive && this.options.onGutterRefClick);
    const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
      .filter((blk) => {
        const txt = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('').trim();
        return txt.length > 0 && blk.box && (blk.box.w > 0 || blk.box.h > 0);
      })
      .sort((a, b) => (Math.abs((a.box.y || 0) - (b.box.y || 0)) > 2 ? (a.box.y || 0) - (b.box.y || 0) : (a.box.x || 0) - (b.box.x || 0)));

    if (!blocks.length) return;
    const frag = document.createDocumentFragment();

    // 1. 段落号（P1, P2...）：严格采用首行与行号一致的垂直中心公式，确保与同行行号 0px 水平对齐
    if (showPara) {
      const paraRows = [];
      for (let pi = 0; pi < blocks.length; pi++) {
        const blk = blocks[pi];
        const sz = blk.size > 0 ? blk.size : 4.2;
        const firstLn = Array.isArray(blk.lines) && blk.lines.length ? blk.lines[0] : null;
        const y0Mm = (firstLn && firstLn.box && Number.isFinite(firstLn.box.y)) ? firstLn.box.y : blk.box.y;
        const h0Mm = (firstLn && firstLn.box && Number.isFinite(firstLn.box.h) && firstLn.box.h > 0) ? firstLn.box.h : sz;
        const topPx = (y0Mm + h0Mm * 0.5) * scale;
        const txt = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('').trim();
        const item = {
          paraIndex: pi + 1,
          id: blk.ids && blk.ids[0] ? String(blk.ids[0]) : '',
          textPreview: txt.length > 32 ? `${txt.slice(0, 32)}…` : txt,
        };
        const prev = paraRows[paraRows.length - 1];
        if (prev && Math.abs(prev.topPx - topPx) < 9) {
          prev.items.push(item);
        } else {
          paraRows.push({ topPx, items: [item] });
        }
      }
      const rightOffset = showLine ? 34 : 10;
      for (const row of paraRows) {
        const wrap = document.createElement('div');
        wrap.className = 'ofd-gutter-para-row';
        wrap.style.cssText =
          `position:absolute;right:${rightOffset}px;top:${row.topPx.toFixed(1)}px;transform:translateY(-50%);` +
          'display:inline-flex;align-items:center;gap:2px;white-space:nowrap;pointer-events:none;height:17px;';
        for (const it of row.items) {
          const el = document.createElement('span');
          el.className = 'ofd-gutter-para' + (interactive ? ' is-clickable' : '');
          el.textContent = `P${it.paraIndex}`;
          el.style.cssText =
            'display:inline-flex;align-items:center;justify-content:center;height:17px;box-sizing:border-box;' +
            'font-size:10px;line-height:1;padding:0 4px;border-radius:3px;' +
            'background:rgba(37,99,235,0.08);color:#2563eb;border:1px solid rgba(37,99,235,0.22);' +
            `transition:background 0.12s,border-color 0.12s,color 0.12s;pointer-events:${interactive ? 'auto' : 'none'};` +
            (interactive ? 'cursor:pointer;' : '');
          if (interactive) {
            el.title = `点击引用第 ${idx + 1} 页第 ${it.paraIndex} 段：${it.textPreview}`;
            el.addEventListener('mouseenter', () => {
              el.style.background = '#2563eb';
              el.style.color = '#ffffff';
              el.style.borderColor = '#2563eb';
            });
            el.addEventListener('mouseleave', () => {
              el.style.background = 'rgba(37,99,235,0.08)';
              el.style.color = '#2563eb';
              el.style.borderColor = 'rgba(37,99,235,0.22)';
            });
            // mousedown 阻止默认聚焦转移，确保 AI 输入框内光标位置不丢失
            el.addEventListener('mousedown', (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              this.options.onGutterRefClick({
                kind: 'paragraph',
                page: idx + 1,
                paraIndex: it.paraIndex,
                id: it.id,
                label: `第${idx + 1}页·P${it.paraIndex}`,
                textPreview: it.textPreview,
              });
            });
          }
          wrap.appendChild(el);
        }
        frag.appendChild(wrap);
      }
    }

    // 2. 行号（1, 2, 3...）：收集各段逻辑行，按 y 排序并合并同行（2.2mm 容差）避免多栏重叠
    if (showLine) {
      const rawLines = [];
      for (let pi = 0; pi < blocks.length; pi++) {
        const blk = blocks[pi];
        const sz = blk.size > 0 ? blk.size : 4.2;
        const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
        const paraId = blk.ids && blk.ids[0] ? String(blk.ids[0]) : '';
        const lines = Array.isArray(blk.lines) && blk.lines.length ? blk.lines : [null];
        for (let li = 0; li < lines.length; li++) {
          const ln = lines[li];
          const yMm = (ln && ln.box && Number.isFinite(ln.box.y)) ? ln.box.y : (blk.box.y + li * step);
          const hMm = (ln && ln.box && Number.isFinite(ln.box.h) && ln.box.h > 0) ? ln.box.h : sz;
          const lineTxt = ln ? (ln.runs || []).map((r) => r.text || '').join('').trim() : '';
          rawLines.push({ yMm, centerMm: yMm + hMm * 0.5, paraId, paraIndex: pi + 1, lineTxt });
        }
      }
      rawLines.sort((a, b) => a.yMm - b.yMm);
      const mergedLines = [];
      for (const ln of rawLines) {
        const prev = mergedLines[mergedLines.length - 1];
        if (!prev || Math.abs(prev.yMm - ln.yMm) > 2.2) {
          mergedLines.push({ ...ln, texts: ln.lineTxt ? [ln.lineTxt] : [] });
        } else if (ln.lineTxt) {
          prev.texts.push(ln.lineTxt);
        }
      }
      for (let i = 0; i < mergedLines.length; i++) {
        const ml = mergedLines[i];
        const lineText = ml.texts.join(' ');
        const preview = lineText.length > 32 ? `${lineText.slice(0, 32)}…` : lineText;
        const el = document.createElement('div');
        el.className = 'ofd-gutter-line' + (interactive ? ' is-clickable' : '');
        el.textContent = String(i + 1);
        el.style.cssText =
          `position:absolute;right:10px;top:${(ml.centerMm * scale).toFixed(1)}px;transform:translateY(-50%);` +
          'display:inline-flex;align-items:center;justify-content:flex-end;height:17px;box-sizing:border-box;' +
          'font-size:11px;line-height:1;padding:0 3px;border-radius:3px;color:#64748b;text-align:right;min-width:18px;' +
          `white-space:nowrap;transition:background 0.12s,color 0.12s;pointer-events:${interactive ? 'auto' : 'none'};` +
          (interactive ? 'cursor:pointer;' : '');
        if (interactive) {
          el.title = `点击引用第 ${idx + 1} 页第 ${i + 1} 行：${preview}`;
          el.addEventListener('mouseenter', () => {
            el.style.background = 'rgba(100,116,139,0.16)';
            el.style.color = '#1e293b';
          });
          el.addEventListener('mouseleave', () => {
            el.style.background = 'transparent';
            el.style.color = '#64748b';
          });
          el.addEventListener('mousedown', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.options.onGutterRefClick({
              kind: 'line',
              page: idx + 1,
              lineIndex: i + 1,
              paraIndex: ml.paraIndex,
              id: ml.paraId,
              label: `第${idx + 1}页·L${i + 1}`,
              textPreview: preview,
              lineText,
            });
          });
        }
        frag.appendChild(el);
      }
    }

    slot.gutterEl.appendChild(frag);
  }

  async setZoom(zoom) {
    await this.commitTextEdit();
    this.zoom = clamp(Number(zoom) || 1, 0.5, 2.2);
    const keepPage = this.pageIndex;
    await this._rebuildAllPageSlots();
    this.scrollToPage(keepPage, false);
    this._emitState();
  }

  scrollToPage(index, smooth = true) {
    if (!this.pageSlots.length) return;
    const idx = clamp(index, 0, this.pageSlots.length - 1);
    this.pageIndex = idx;
    // 平滑滚动期间暂时锁定页码，防止 IntersectionObserver 经过中间页时反复回弹选中态
    this._scrollLockUntil = Date.now() + (smooth ? 750 : 150);
    const slot = this.pageSlots[idx];
    if (slot && slot.stageEl) {
      slot.stageEl.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    }
    this._emitState();
  }

  /**
   * 跳转到指定画布页与 mm 坐标位置，并可选在目标区域闪烁高亮定位框（用于 AI 操作联动定位）
   */
  scrollToPagePosition(index, boxOrY = null, opts = {}) {
    if (!this.pageSlots.length) return;
    const idx = clamp(index, 0, this.pageSlots.length - 1);
    const smooth = opts.smooth !== false;
    this.pageIndex = idx;
    this._scrollLockUntil = Date.now() + (smooth ? 850 : 200);
    const slot = this.pageSlots[idx];
    if (!slot || !slot.stageEl) {
      this._emitState();
      return;
    }

    const pageW = (slot.box && slot.box.w) || 210;
    const pageH = (slot.box && slot.box.h) || 297;
    const stageH = slot.stageEl.offsetHeight || Math.round(this.options.width * this.zoom * (pageH / pageW));
    const stageW = slot.stageEl.offsetWidth || Math.round(this.options.width * this.zoom);
    const scaleY = stageH / pageH;
    const scaleX = stageW / pageW;

    const isBox = boxOrY && typeof boxOrY === 'object' && Number.isFinite(Number(boxOrY.y));
    const targetY = isBox ? Number(boxOrY.y) : (typeof boxOrY === 'number' && Number.isFinite(boxOrY) ? boxOrY : null);
    const targetH = isBox && Number(boxOrY.h) > 0 ? Number(boxOrY.h) : 0;

    // 查找包裹画布的垂直滚动容器
    let scroller = slot.stageEl.parentElement;
    while (scroller && scroller !== document.body && scroller !== document.documentElement) {
      const oy = getComputedStyle(scroller).overflowY;
      if ((oy === 'auto' || oy === 'scroll') && scroller.scrollHeight > scroller.clientHeight + 4) break;
      scroller = scroller.parentElement;
    }

    if (scroller && scroller !== document.body && scroller !== document.documentElement) {
      const scRect = scroller.getBoundingClientRect();
      const stRect = slot.stageEl.getBoundingClientRect();
      const stageTopInScroll = (stRect.top - scRect.top) + scroller.scrollTop;
      let desiredTop;
      if (targetY != null) {
        const yPx = targetY * scaleY;
        const hPx = targetH * scaleY;
        // 将目标区域置于视口偏中上（约 32% 处），既完整展示上下文又紧贴视线焦点
        desiredTop = stageTopInScroll + yPx + Math.min(hPx * 0.5, 60) - scroller.clientHeight * 0.32;
      } else {
        desiredTop = stageTopInScroll - 16;
      }
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTo({ top: clamp(desiredTop, 0, maxTop), behavior: smooth ? 'smooth' : 'auto' });
    } else {
      slot.stageEl.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: targetY != null ? 'center' : 'start' });
    }

    // 短暂闪烁定位框，清晰指示 AI 刚修改/新增的区域
    if (opts.highlight !== false && isBox && Number(boxOrY.w) > 0 && Number(boxOrY.h) > 0) {
      const prev = slot.stageEl.querySelector('.ofd-ai-focus-ring');
      if (prev) prev.remove();
      const ring = document.createElement('div');
      ring.className = 'ofd-ai-focus-ring';
      const pad = 4;
      const rx = Math.max(0, Number(boxOrY.x || 0) * scaleX - pad);
      const ry = Math.max(0, Number(boxOrY.y || 0) * scaleY - pad);
      const rw = Math.min(stageW - rx, Math.max(24, Number(boxOrY.w) * scaleX + pad * 2));
      const rh = Math.min(stageH - ry, Math.max(16, Number(boxOrY.h) * scaleY + pad * 2));
      ring.style.cssText =
        `position:absolute;left:${rx.toFixed(1)}px;top:${ry.toFixed(1)}px;width:${rw.toFixed(1)}px;height:${rh.toFixed(1)}px;` +
        `border:2px solid #2563eb;background:rgba(37,99,235,0.09);border-radius:4px;pointer-events:none;z-index:40;` +
        `box-shadow:0 0 0 3px rgba(37,99,235,0.16);opacity:1;transition:opacity 0.55s ease;`;
      slot.stageEl.appendChild(ring);
      setTimeout(() => { ring.style.opacity = '0'; }, 1100);
      setTimeout(() => { ring.remove(); }, 1700);
    }

    this._emitState();
  }

  async goToPage(index) {
    await this.commitTextEdit();
    this.scrollToPage(index, true);
  }

  // 构建全页垂直连续占位容器，并用 IntersectionObserver 按需懒渲染可视区页面
  async _rebuildAllPageSlots() {
    if (this._observer) this._observer.disconnect();
    this.pagesListEl.innerHTML = '';
    this.pageSlots = [];
    this.totalChars = 0;

    if (!this.ofd || !this.session) return;
    const count = this.session.pages.length;
    const defaultBox = this.ofd.document.pageBox || { x: 0, y: 0, w: 210, h: 297 };
    const renderWidth = Math.round(this.options.width * this.zoom);

    for (let i = 0; i < count; i++) {
      const box = { x: 0, y: 0, w: defaultBox.w, h: defaultBox.h };
      const estHeight = Math.round(renderWidth * (box.h / box.w));

      const stageEl = document.createElement('div');
      stageEl.className = 'ofd-editor-page-stage';
      stageEl.dataset.pageIndex = String(i);
      stageEl.style.cssText =
        `position:relative;width:${renderWidth}px;min-height:${estHeight}px;background:#fff;` +
        `box-shadow:0 2px 14px rgba(15,23,42,0.08),0 0 0 1px rgba(15,23,42,0.05);` +
        `border-radius:2px;user-select:none;scroll-margin-top:20px;`;

      // 柔和的 Word 风格页边距虚线框（仅编辑态且开启时可见）
      const marginEl = document.createElement('div');
      marginEl.className = 'ofd-editor-margin-guide';
      const padX = Math.round(renderWidth * 0.085);
      const padY = Math.round(estHeight * 0.065);
      marginEl.style.cssText =
        `position:absolute;left:${padX}px;right:${padX}px;top:${padY}px;bottom:${padY}px;` +
        `border:1px dashed rgba(59,130,246,0.18);pointer-events:none;z-index:2;` +
        `display:${this.options.showMargins && !this.readOnly && !this.lockedBySignature ? 'block' : 'none'};`;

      // 页边距角标（四角 L 形细裁切线）
      const cornerEl = document.createElement('div');
      cornerEl.className = 'ofd-editor-corners';
      cornerEl.style.cssText =
        `position:absolute;left:${padX}px;right:${padX}px;top:${padY}px;bottom:${padY}px;` +
        `pointer-events:none;z-index:3;display:${this.options.showCornerMarks ? 'block' : 'none'};`;
      const cStyle = 'position:absolute;width:14px;height:14px;border-color:#94a3b8;border-style:solid;border-width:0;';
      cornerEl.innerHTML =
        `<span style="${cStyle}left:-14px;top:-14px;border-right-width:1px;border-bottom-width:1px;"></span>` +
        `<span style="${cStyle}right:-14px;top:-14px;border-left-width:1px;border-bottom-width:1px;"></span>` +
        `<span style="${cStyle}left:-14px;bottom:-14px;border-right-width:1px;border-top-width:1px;"></span>` +
        `<span style="${cStyle}right:-14px;bottom:-14px;border-left-width:1px;border-top-width:1px;"></span>`;

      const svgWrapEl = document.createElement('div');
      svgWrapEl.className = 'ofd-editor-svg-wrap';
      svgWrapEl.style.cssText = 'position:relative;line-height:0;z-index:1;';

      const wireframeEl = document.createElement('div');
      wireframeEl.className = 'ofd-editor-wireframes';
      wireframeEl.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:4;';

      const overlayEl = document.createElement('div');
      overlayEl.className = 'ofd-editor-overlay';
      overlayEl.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:visible;z-index:10;';

      const pageBadge = document.createElement('div');
      pageBadge.textContent = `第 ${i + 1} 页`;
      pageBadge.style.cssText =
        'position:absolute;right:10px;bottom:-20px;font-size:11px;color:#94a3b8;pointer-events:none;' +
        'font-family:"Microsoft YaHei UI",sans-serif;';

      // 页面外左侧行号/段落号槽位（位于纸张左边缘之外的灰色区域，默认隐藏）
      const gutterEl = document.createElement('div');
      gutterEl.className = 'ofd-editor-gutter';
      gutterEl.style.cssText =
        'position:absolute;top:0;bottom:0;right:100%;width:84px;pointer-events:none;overflow:visible;z-index:6;' +
        'user-select:none;font-family:"Consolas","SFMono-Regular","Microsoft YaHei UI",monospace;' +
        `display:${this.options.showLineNumbers || this.options.showParagraphNumbers ? 'block' : 'none'};`;

      stageEl.appendChild(svgWrapEl);
      stageEl.appendChild(marginEl);
      stageEl.appendChild(cornerEl);
      stageEl.appendChild(wireframeEl);
      stageEl.appendChild(overlayEl);
      stageEl.appendChild(gutterEl);
      stageEl.appendChild(pageBadge);
      this.pagesListEl.appendChild(stageEl);

      const slot = {
        index: i,
        box,
        stageEl,
        svgWrapEl,
        wireframeEl,
        overlayEl,
        gutterEl,
        marginEl,
        cornerEl,
        rendered: false,
        svgEl: null,
        charCount: 0,
      };
      this.pageSlots.push(slot);

      svgWrapEl.addEventListener('mousedown', (e) => this._onSvgMouseDown(i, e));
      svgWrapEl.addEventListener('mouseup', (e) => this._onSvgMouseUp(i, e));
      svgWrapEl.addEventListener('dblclick', (e) => this._onSvgDblClick(i, e));
    }
    this._updateInteractionMode();

    // 优先同步渲染首屏前 3 页，确保打开瞬间无白屏
    const eagerCount = Math.min(count, 3);
    for (let i = 0; i < eagerCount; i++) {
      await this._renderPageSlot(i);
    }

    // 其余页面用 IntersectionObserver 滚动接近视口时按需渲染，并实时更新当前活动页码
    if (typeof IntersectionObserver !== 'undefined') {
      this._observer = new IntersectionObserver(
        (entries) => {
          let bestIdx = -1;
          let bestRatio = 0;
          for (const ent of entries) {
            const idx = parseInt(ent.target.dataset.pageIndex, 10);
            if (ent.isIntersecting) {
              if (!this.pageSlots[idx]?.rendered) {
                this._renderPageSlot(idx);
              }
              if (ent.intersectionRatio > bestRatio) {
                bestRatio = ent.intersectionRatio;
                bestIdx = idx;
              }
            }
          }
          if (
            bestIdx >= 0 &&
            bestIdx !== this.pageIndex &&
            !this.activeTextEdit &&
            Date.now() >= (this._scrollLockUntil || 0)
          ) {
            this.pageIndex = bestIdx;
            this._emitState();
          }
        },
        { rootMargin: '600px 0px 600px 0px', threshold: [0, 0.25, 0.6] },
      );
      for (const slot of this.pageSlots) {
        this._observer.observe(slot.stageEl);
      }
    } else {
      for (let i = eagerCount; i < count; i++) {
        await this._renderPageSlot(i);
      }
    }
  }

  async _renderPageSlot(idx) {
    const slot = this.pageSlots[idx];
    if (!slot || !this.ofd) return;
    const dims = await globalThis.OFD.getPageDimensions(this.ofd, idx);
    slot.box = { x: 0, y: 0, w: dims.width, h: dims.height };
    // 按统一物理比例（px/mm）渲染横竖页，确保旋转为横向（297×210mm）后与纵向页（210×297mm）保持完全一致的缩放比例
    const defaultBox = (this.ofd.document && this.ofd.document.pageBox) || { w: 210, h: 297 };
    const basePortraitW = Math.min(defaultBox.w || 210, defaultBox.h || 297) || 210;
    const pxPerMm = (this.options.width / basePortraitW) * this.zoom;
    const renderWidth = Math.round(dims.width * pxPerMm);
    const renderHeight = Math.round(dims.height * pxPerMm);
    slot.stageEl.style.width = renderWidth + 'px';
    slot.stageEl.style.minHeight = renderHeight + 'px';
    slot.stageEl.dataset.pageWidthMm = String(dims.width);

    const svgEl = await globalThis.OFD.renderPage(this.ofd, idx, {
      width: renderWidth,
      editable: true,
    });
    svgEl.style.display = 'block';
    slot.svgWrapEl.innerHTML = '';
    slot.svgWrapEl.appendChild(svgEl);
    slot.svgEl = svgEl;
    slot.rendered = true;
    this._renderWireframesForSlot(idx);
    await this._renderGutterForSlot(idx);

    // 统计本页字符数并汇总到状态栏
    const txt = (svgEl.textContent || '').replace(/\s+/g, '');
    const prev = slot.charCount || 0;
    slot.charCount = txt.length;
    this.totalChars += slot.charCount - prev;
    this._emitState();

    // 若本页有选中对象，刷新选框引用
    if (this.selected && this.selected.pageIndex === idx) {
      const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${CSS.escape(String(this.selected.id))}"]`);
      if (el) {
        this.selected = {
          pageIndex: idx,
          id: this.selected.id,
          type: el.getAttribute('data-ofd-type'),
          box: this._readBoxFromEl(el),
          el,
        };
        this._renderSelectionBox();
      } else {
        this.clearSelection();
      }
    }
  }

  // 局部增量刷新：编辑单页后只重新加载 OFD 并重绘该页，不重置滚动条与其它页面
  async _reloadAndRenderPage(targetPageIdx) {
    const bytes = await this.session.exportBytes();
    this.ofd = await globalThis.OFD.load(bytes);
    this.session.ofd = this.ofd;
    await this._renderPageSlot(targetPageIdx);
  }

  // 全量结构刷新（增删页 / 调序 / 剥离签章 / Undo / Redo 时使用）
  async _reloadAllPages() {
    const bytes = await this.session.exportBytes();
    this.ofd = await globalThis.OFD.load(bytes);
    this.session.ofd = this.ofd;
    if (this.pageIndex >= this.session.pages.length) {
      this.pageIndex = Math.max(0, this.session.pages.length - 1);
    }
    const keepPage = this.pageIndex;
    await this._rebuildAllPageSlots();
    if (keepPage > 0 && keepPage < this.pageSlots.length) {
      await this._renderPageSlot(keepPage);
      this.scrollToPage(keepPage, false);
    }
  }

  _pxPerMm(pageIdx) {
    const slot = this.pageSlots[pageIdx];
    if (!slot || !slot.svgEl || !slot.box.w) return 3.78 * this.zoom;
    const rect = slot.svgEl.getBoundingClientRect();
    return rect.width / slot.box.w;
  }

  _readBoxFromEl(el) {
    const raw = el.getAttribute('data-ofd-box');
    if (raw) {
      const p = raw.trim().split(/\s+/).map(Number);
      if (p.length === 4 && p.every(Number.isFinite)) {
        return { x: p[0], y: p[1], w: p[2], h: p[3] };
      }
    }
    return { x: 0, y: 0, w: 20, h: 10 };
  }

  _ensureEditable() {
    if (!this.session) return false;
    if (this.lockedBySignature) {
      this._notice('文档包含数字签章，请先点击「剥离签章并解锁编辑」转为未签章副本。', 'warn');
      return false;
    }
    if (this.readOnly) {
      this._notice('当前处于只读浏览模式，点击右上角「进入编辑」即可修改文档。', 'info');
      return false;
    }
    if (this.mode !== 'edit') {
      this._notice('当前处于批注/浏览模式，切换到「编辑」选项卡即可编辑正文文字。', 'info');
      return false;
    }
    return true;
  }

  // 确保指定页的 _parsed 已就绪（局部刷新其他页后会重建 this.ofd，未重绘页的 _parsed 需按正确签名懒解析）
  async _ensurePageParsed(pageIdx) {
    const pg = this.ofd && this.ofd.document && this.ofd.document.pages[pageIdx];
    if (!pg) return null;
    if (pg._parsed) return pg._parsed;
    if (globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.parsePage && this.ofd.zip) {
      const parsed = await globalThis.OFD._internals.parsePage(pg.baseLoc, this.ofd.zip, {
        version: this.ofd.document.version,
        res: this.ofd.document.res,
        defaultCs: this.ofd.document.defaultCs,
      });
      if (parsed) pg._parsed = parsed;
      return parsed;
    }
    return null;
  }

  // ==================== 选中、拖拽移动与缩放 ====================
  _findEditableTarget(slot, targetNode) {
    let cur = targetNode;
    while (cur && cur !== slot.svgWrapEl) {
      if (cur.getAttribute && cur.getAttribute('data-ofd-id') != null) return cur;
      cur = cur.parentNode;
    }
    return null;
  }

  // 统一按 SVG 绘制层级（Z-Order）从上到下命中对象：
  // 堆叠重叠时（图片压文字、文字压图片、图片压图片、文本框压正文等）始终优先命中视觉最上方的对象
  _hitTestTopmostEditable(pageIdx, slot, pt, padText = 0.6, padImg = 0.4) {
    if (!slot || !slot.svgWrapEl) return null;
    const rect = slot.stageEl.getBoundingClientRect();
    const scale = this._pxPerMm(pageIdx);
    const xMm = (pt.clientX - rect.left) / scale;
    const yMm = (pt.clientY - rect.top) / scale;
    const nodes = slot.svgWrapEl.querySelectorAll('[data-ofd-id]');
    // SVG 中越靠后的节点绘制在越上方，逆序遍历即严格按 Z-Order 从顶到底命中
    for (let i = nodes.length - 1; i >= 0; i--) {
      const el = nodes[i];
      const t = el.getAttribute('data-ofd-type');
      if (t !== 'text' && t !== 'image') continue;
      const b = this._readBoxFromEl(el);
      const pad = t === 'text' ? padText : padImg;
      if (xMm >= b.x - pad && xMm <= b.x + b.w + pad && yMm >= b.y - pad && yMm <= b.y + b.h + pad) {
        return el;
      }
    }
    return null;
  }

  async _onSvgMouseDown(pageIdx, e) {
    if (e.button !== 0) return;
    const clickPt = { clientX: e.clientX, clientY: e.clientY };
    let rawTarget = e.target;
    this.pageIndex = pageIdx;
    this._clearSelectionAnnotPopup();
    if (this.activeTextEdit) {
      await this.commitTextEdit();
    }
    const slot = this.pageSlots[pageIdx];
    if (!slot) return;

    // commitTextEdit 可能触发当前页 SVG 重绘导致原 e.target 脱离文档，此时按坐标重新拾取最新 DOM 节点
    if (rawTarget && slot.svgWrapEl && !slot.svgWrapEl.contains(rawTarget) && typeof document !== 'undefined') {
      rawTarget = document.elementFromPoint(clickPt.clientX, clickPt.clientY);
    }

    // 批注模式下：
    // 1) 若为划词批注工具（select / highlight / underline / strikeout），直接放行浏览器原生文字选择
    // 2) 若为自由画笔 / 矩形批注 / 便签，启动绘制
    if (this.isAnnotatable()) {
      if (this._isTextSelectAnnotTool()) {
        return;
      }
      e.preventDefault();
      this._startAnnotDraw(pageIdx, slot, e);
      return;
    }

    // 非编辑模式（只读 / 视图 / 页面管理）不允许选中拖拽正文图元
    if (!this.isEditable()) {
      this.clearSelection();
      this._emitState();
      return;
    }

    // 「放置文本框」待命态：点击页面任意内容位置后才创建自由文本框并直接进入输入
    if (this.pendingTextInsert) {
      e.preventDefault();
      e.stopPropagation();
      const opts = { ...this.pendingTextInsert };
      this.cancelInsertTextMode();
      const scale = this._pxPerMm(pageIdx);
      const rect = slot.stageEl.getBoundingClientRect();
      const sz = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
      const mmX = clamp((clickPt.clientX - rect.left) / scale, 2, Math.max(2, slot.box.w - 20));
      const mmY = clamp((clickPt.clientY - rect.top) / scale - sz * 0.5, 2, Math.max(2, slot.box.h - sz * 1.4));
      this.pageIndex = pageIdx;
      await this.insertText({
        ...opts,
        pageIndex: pageIdx,
        text: '',
        box: { x: mmX, y: mmY, w: 18, h: Math.max(6, sz * 1.35) },
      });
      return;
    }

    // 优先检测是否点击在页面上的非文字覆盖类标注（手绘自由画笔 / 矩形框 / 便签 / 图章，始终绘制在正文之上）
    const hitAnnot = this._hitTestAnnotation(pageIdx, slot, clickPt);
    if (hitAnnot && hitAnnot.category !== 'highlight') {
      e.preventDefault();
      this.clearSelection();
      this._showAnnotDeletePopup(pageIdx, slot, hitAnnot);
      return;
    }

    const directEl = this._findEditableTarget(slot, rawTarget);
    // 严格按 Z-Order 从上到下查找命中对象（先紧容差，再宽松容差以兼容字缝点击）
    let targetEl = this._hitTestTopmostEditable(pageIdx, slot, clickPt, 0.6, 0.4);
    if (!targetEl) {
      targetEl = this._hitTestTopmostEditable(pageIdx, slot, clickPt, 1.5, 0.8);
    }
    if (!targetEl && directEl) {
      targetEl = directEl;
    }

    // 仅在「正文编辑」子模式下单击文字直接进入 SVG 直编；「对象选择」子模式下选中对象并显示属性面板
    if (this.editSubMode !== 'object') {
      if (targetEl && targetEl.getAttribute('data-ofd-type') === 'text') {
        e.preventDefault();
        const tid = targetEl.getAttribute('data-ofd-id');
        await this.startTextEdit(pageIdx, tid, clickPt, { isFreeBox: this.freeTextBoxIds.has(String(tid)) });
        return;
      }
      // 若下方既无正文文字也无图片，但命中了文本类标注（如高亮/下划线/删除线），弹出删除标注条
      if (!targetEl && hitAnnot) {
        e.preventDefault();
        this.clearSelection();
        this._showAnnotDeletePopup(pageIdx, slot, hitAnnot);
        return;
      }
    }

    if (!targetEl) {
      this.clearSelection();
      this._emitState();
      return;
    }
    const id = targetEl.getAttribute('data-ofd-id');
    const type = targetEl.getAttribute('data-ofd-type') || 'unknown';
    const box = this._readBoxFromEl(targetEl);
    this.clearSelection();
    this.selected = { pageIndex: pageIdx, id, type, box, el: targetEl };
    this._renderSelectionBox();
    this._emitState();
    this._emitSelection();

    if (this.isEditable()) {
      this._dragState = {
        mode: 'move',
        pageIndex: pageIdx,
        startX: clickPt.clientX,
        startY: clickPt.clientY,
        origBox: { ...box },
        origTransform: targetEl.getAttribute('transform') || '',
        snapTargets: collectSnapTargets(slot, [id]),
        moved: false,
      };
    }
  }

  clearSelection() {
    if (this.selected) {
      const slot = this.pageSlots[this.selected.pageIndex];
      if (slot && slot.overlayEl) slot.overlayEl.innerHTML = '';
      if (slot && slot.wireframeEl && this.selected.id != null) {
        const wfs = slot.wireframeEl.querySelectorAll('.ofd-image-wireframe, .ofd-text-wireframe');
        const needle = `,${this.selected.id},`;
        for (const wf of wfs) {
          if ((wf.dataset.wfIds || '').includes(needle)) wf.style.display = '';
        }
      }
    }
    this.selected = null;
    this._selFrameEl = null;
    this._selToolbarEl = null;
    this._selDimBadgeEl = null;
    this._emitSelection();
  }

  _reselectObject(pageIdx, objId) {
    const slot = this.pageSlots[pageIdx];
    if (!slot || !slot.svgWrapEl) return false;
    const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${objId}"]`);
    if (!el) return false;
    const type = el.getAttribute('data-ofd-type') || 'unknown';
    const box = this._readBoxFromEl(el);
    this.clearSelection();
    this.selected = { pageIndex: pageIdx, id: String(objId), type, box, el };
    this._renderSelectionBox();
    this._emitState();
    this._emitSelection();
    return true;
  }

  _positionSelectionToolbar() {
    if (!this._selToolbarEl || !this.selected) return;
    const slot = this.pageSlots[this.selected.pageIndex];
    if (!slot) return;
    const scale = this._pxPerMm(this.selected.pageIndex);
    const b = this.selected.box;
    const stageW = slot.stageEl.clientWidth || 794;
    const tbW = this._selToolbarEl.offsetWidth || 320;
    const left = clamp(b.x * scale, 6, Math.max(6, stageW - tbW - 6));
    const topPx = b.y * scale - 42;
    const top = topPx >= 4 ? topPx : (b.y + b.h) * scale + 10;
    this._selToolbarEl.style.left = `${left}px`;
    this._selToolbarEl.style.top = `${top}px`;
  }

  _renderSelectionBox() {
    if (!this.selected) return;
    const slot = this.pageSlots[this.selected.pageIndex];
    if (!slot) return;
    slot.overlayEl.innerHTML = '';

    // 隐藏当前选中图元自身的浅灰虚线框，避免与蓝色编辑框重叠
    if (slot.wireframeEl && this.selected.id != null) {
      const wfs = slot.wireframeEl.querySelectorAll('.ofd-image-wireframe, .ofd-text-wireframe');
      const needle = `,${this.selected.id},`;
      for (const wf of wfs) {
        if ((wf.dataset.wfIds || '').includes(needle)) wf.style.display = 'none';
      }
    }

    const scale = this._pxPerMm(this.selected.pageIndex);
    const b = this.selected.box;
    const editable = this.isEditable();

    const frame = document.createElement('div');
    frame.className = 'ofd-editor-sel-box';
    frame.style.cssText =
      `position:absolute;left:${b.x * scale}px;top:${b.y * scale}px;` +
      `width:${Math.max(8, b.w * scale)}px;height:${Math.max(8, b.h * scale)}px;` +
      `border:1.5px solid #2563eb;background:rgba(37,99,235,0.04);` +
      `pointer-events:${editable ? 'auto' : 'none'};cursor:${editable ? 'move' : 'default'};box-sizing:border-box;z-index:38;`;

    if (editable) {
      // 点击图片框内部即可直接拖动位置
      frame.addEventListener('mousedown', (e) => {
        if (e.target.closest('.ofd-img-handle')) return;
        e.stopPropagation();
        e.preventDefault();
        this._dragState = {
          mode: 'move',
          pageIndex: this.selected.pageIndex,
          startX: e.clientX,
          startY: e.clientY,
          origBox: { ...this.selected.box },
          origTransform: (this.selected.el && this.selected.el.getAttribute('transform')) || '',
          snapTargets: collectSnapTargets(slot, [this.selected.id]),
          moved: false,
        };
      });

      // 与文字编辑框完全一致的 8 方向缩放手柄（4 角圆点 + 4 边胶囊）
      const handles = [
        { dir: 'nw', cursor: 'nwse-resize', css: 'left:-5px;top:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;' },
        { dir: 'ne', cursor: 'nesw-resize', css: 'right:-5px;top:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;' },
        { dir: 'sw', cursor: 'nesw-resize', css: 'left:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;' },
        { dir: 'se', cursor: 'nwse-resize', css: 'right:-5px;bottom:-5px;width:9px;height:9px;border-radius:50%;border:1.5px solid #2563eb;' },
        { dir: 'n', cursor: 'ns-resize', css: 'left:50%;top:-4px;width:18px;height:6px;margin-left:-9px;border-radius:3px;border:1.5px solid #94a3b8;' },
        { dir: 's', cursor: 'ns-resize', css: 'left:50%;bottom:-4px;width:18px;height:6px;margin-left:-9px;border-radius:3px;border:1.5px solid #94a3b8;' },
        { dir: 'w', cursor: 'ew-resize', css: 'left:-4px;top:50%;width:6px;height:18px;margin-top:-9px;border-radius:3px;border:1.5px solid #94a3b8;' },
        { dir: 'e', cursor: 'ew-resize', css: 'right:-4px;top:50%;width:6px;height:18px;margin-top:-9px;border-radius:3px;border:1.5px solid #94a3b8;' },
      ];
      for (const h of handles) {
        const el = document.createElement('div');
        el.className = 'ofd-img-handle';
        el.dataset.dir = h.dir;
        el.style.cssText =
          `position:absolute;${h.css}background:#fff;box-sizing:border-box;` +
          `cursor:${h.cursor};pointer-events:auto;box-shadow:0 1px 2px rgba(15,23,42,0.18);`;
        el.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          this._dragState = {
            mode: 'resize',
            dir: h.dir,
            pageIndex: this.selected.pageIndex,
            startX: e.clientX,
            startY: e.clientY,
            origBox: { ...this.selected.box },
            origTransform: (this.selected.el && this.selected.el.getAttribute('transform')) || '',
            moved: false,
          };
        });
        frame.appendChild(el);
      }

      // 缩放时的实时尺寸提示角标
      const dimBadge = document.createElement('div');
      dimBadge.className = 'ofd-img-dim-badge';
      dimBadge.style.cssText =
        'position:absolute;right:0;bottom:-22px;padding:1px 6px;border-radius:4px;' +
        'background:rgba(15,23,42,0.82);color:#fff;font-size:10px;white-space:nowrap;' +
        'pointer-events:none;display:none;font-family:"Microsoft YaHei UI",sans-serif;';
      frame.appendChild(dimBadge);
      this._selDimBadgeEl = dimBadge;
    }

    slot.overlayEl.appendChild(frame);
    this._selFrameEl = frame;

    // 悬浮工具栏（图片拥有替换图片 + 图层置于文字上方/上移/下移/置于文字下方 + 删除 + 完成）
    if (editable) {
      const tb = document.createElement('div');
      tb.className = 'ofd-img-toolbar';
      tb.style.cssText =
        'position:absolute;z-index:46;display:flex;align-items:center;gap:3px;' +
        'padding:4px 7px;background:#fff;border:1px solid #cbd5e1;border-radius:8px;' +
        'box-shadow:0 8px 24px rgba(15,23,42,0.14);pointer-events:auto;' +
        'font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;';
      tb.addEventListener('mousedown', (e) => {
        e.stopPropagation();
        e.preventDefault();
      });

      const mkBtn = (svgHtml, label, title, onClick, extraCss = '') => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.title = title;
        btn.innerHTML = svgHtml + (label ? `<span>${label}</span>` : '');
        btn.style.cssText =
          'border:1px solid transparent;background:transparent;color:#334155;height:26px;' +
          `padding:${label ? '0 7px' : '0 6px'};border-radius:5px;cursor:pointer;font-size:12px;` +
          'display:inline-flex;align-items:center;gap:4px;white-space:nowrap;' + extraCss;
        btn.addEventListener('mouseenter', () => { if (!extraCss.includes('background:#2563eb')) btn.style.background = '#f1f5f9'; });
        btn.addEventListener('mouseleave', () => { if (!extraCss.includes('background:#2563eb')) btn.style.background = 'transparent'; });
        btn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          ev.preventDefault();
          onClick();
        });
        return btn;
      };
      const mkSep = () => {
        const s = document.createElement('span');
        s.style.cssText = 'width:1px;height:16px;background:#e2e8f0;margin:0 2px;';
        return s;
      };

      const ICO = {
        replace: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="11" rx="1.6"/><circle cx="5.7" cy="6.2" r="1.2"/><path d="M2.5 11.5l3.2-3 2.5 2.2 2.2-2.2 3.1 3"/></svg>',
        front: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2" width="7.5" height="7.5" rx="1" fill="#dbeafe" stroke="#2563eb"/><path d="M9.5 6.5h4.5v7.5H6.5V9.5"/></svg>',
        forward: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 12.5V3.5"/><path d="M4.5 7L8 3.5 11.5 7"/><path d="M3 13.5h10"/></svg>',
        backward: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.5v9"/><path d="M4.5 9L8 12.5 11.5 9"/><path d="M3 2.5h10"/></svg>',
        back: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><rect x="6.5" y="6.5" width="7.5" height="7.5" rx="1" fill="#f1f5f9"/><path d="M6.5 9.5H2V2h7.5v4.5" stroke="#2563eb"/></svg>',
        trash: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/></svg>',
        check: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.5l3.2 3.2L12.8 4.8"/></svg>',
      };

      if (this.selected.type === 'image') {
        tb.appendChild(mkBtn(ICO.replace, '替换', '替换图片', () => this._pickAndReplaceImage()));
        tb.appendChild(mkSep());
      }
      tb.appendChild(mkBtn(ICO.front, '', '置于文字上方（顶层）', () => this.reorderSelected('front')));
      tb.appendChild(mkBtn(ICO.forward, '', '上移一层', () => this.reorderSelected('forward')));
      tb.appendChild(mkBtn(ICO.backward, '', '下移一层', () => this.reorderSelected('backward')));
      tb.appendChild(mkBtn(ICO.back, '', '置于文字下方（底层）', () => this.reorderSelected('back')));
      tb.appendChild(mkSep());
      tb.appendChild(mkBtn(ICO.trash, '', '删除', () => this.deleteSelected(), 'color:#dc2626;'));
      tb.appendChild(mkBtn(ICO.check, '完成', '完成编辑', () => this.clearSelection(), 'background:#2563eb;color:#fff;font-weight:500;padding:0 9px;'));

      slot.overlayEl.appendChild(tb);
      this._selToolbarEl = tb;
      this._positionSelectionToolbar();
    }
  }

  _pickAndReplaceImage() {
    if (!this.selected || this.selected.type !== 'image' || !this._ensureEditable()) return;
    if (typeof document === 'undefined') return;
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = 'image/png,image/jpeg,image/webp,image/gif,image/bmp';
    inp.style.display = 'none';
    inp.addEventListener('change', async () => {
      const f = inp.files && inp.files[0];
      if (inp.parentNode) inp.parentNode.removeChild(inp);
      if (f) await this.replaceSelectedImage(f);
    });
    document.body.appendChild(inp);
    inp.click();
  }

  async replaceSelectedImage(fileOrBytes, ext = 'png') {
    if (!this.selected || this.selected.type !== 'image' || !this._ensureEditable()) return false;
    const { pageIndex, id } = this.selected;
    let bytes;
    let fileExt = ext;
    if (typeof Blob !== 'undefined' && fileOrBytes instanceof Blob) {
      bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
      if (fileOrBytes.name) {
        const m = fileOrBytes.name.match(/\.([a-zA-Z0-9]+)$/);
        if (m) fileExt = m[1].toLowerCase();
      } else if (fileOrBytes.type === 'image/jpeg') {
        fileExt = 'jpg';
      } else if (fileOrBytes.type === 'image/webp') {
        fileExt = 'webp';
      } else if (fileOrBytes.type === 'image/gif') {
        fileExt = 'gif';
      }
    } else {
      bytes = fileOrBytes instanceof Uint8Array ? fileOrBytes : new Uint8Array(fileOrBytes);
    }

    const res = await this.session.replaceImageObject(pageIndex, id, bytes, fileExt);
    if (!res) return false;
    this._pushHistory();
    await this._reloadAndRenderPage(pageIndex);
    this._reselectObject(pageIndex, id);
    this._notice('已替换图片。', 'ok');
    return true;
  }

  async reorderSelected(action) {
    if (!this.selected || !this._ensureEditable()) return false;
    const { pageIndex, id } = this.selected;
    const ok = await this.session.reorderObjectLayer(pageIndex, id, action);
    if (!ok) {
      const tipMap = {
        front: '已在最顶层（文字上方）。',
        back: '已在最底层（文字下方）。',
        forward: '已在最顶层，无法继续上移。',
        backward: '已在最底层，无法继续下移。',
      };
      this._notice(tipMap[action] || '层级未变化。', 'info');
      return false;
    }
    this._pushHistory();
    await this._reloadAndRenderPage(pageIndex);
    this._reselectObject(pageIndex, id);
    const okMap = {
      front: '已置于文字上方（顶层）。',
      back: '已置于文字下方（底层）。',
      forward: '已上移一层。',
      backward: '已下移一层。',
    };
    this._notice(okMap[action] || '已调整图层顺序。', 'ok');
    return true;
  }

  _startAnnotDraw(pageIdx, slot, e) {
    const rect = slot.stageEl.getBoundingClientRect();
    const scale = this._pxPerMm(pageIdx);
    const xMm = clamp((e.clientX - rect.left) / scale, 0, slot.box.w);
    const yMm = clamp((e.clientY - rect.top) / scale, 0, slot.box.h);

    if (this.activeTool === 'note') {
      this._promptInput({
        title: '添加便签批注',
        label: '便签内容',
        defaultValue: '请核对此处内容',
        placeholder: '请输入便签批注内容…',
        presets: ['请核对此处内容', '此处需修改', '已确认无误', '待补充说明'],
      }).then(async (remark) => {
        if (!remark || !remark.trim()) return;
        const box = { x: Math.min(xMm, Math.max(0, slot.box.w - 46)), y: Math.min(yMm, Math.max(0, slot.box.h - 14)), w: 44, h: 12 };
        await this.session.addAnnotation(pageIdx, { kind: 'note', box, remark: remark.trim(), color: this.annotColor || '#eab308' });
        this._pushHistory();
        await this._reloadAndRenderPage(pageIdx);
        this._emitState();
        this._notice('已添加便签批注。', 'ok');
      });
      return;
    }

    slot.overlayEl.innerHTML = '';
    if (this.activeTool === 'pen') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', String(rect.width));
      svg.setAttribute('height', String(rect.height));
      svg.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
      const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', this.annotColor || '#1e293b');
      poly.setAttribute('stroke-width', String(Math.max(1.5, 0.55 * scale)));
      poly.setAttribute('stroke-linecap', 'round');
      poly.setAttribute('stroke-linejoin', 'round');
      poly.setAttribute('points', `${xMm * scale},${yMm * scale}`);
      svg.appendChild(poly);
      slot.overlayEl.appendChild(svg);
      this._drawState = {
        pageIndex: pageIdx,
        tool: 'pen',
        points: [{ x: xMm, y: yMm }],
        polyEl: poly,
        rect,
        scale,
      };
    } else {
      const preview = document.createElement('div');
      const isHL = this.activeTool === 'highlight';
      const col = this.annotColor || (isHL ? '#ffdd00' : this.activeTool === 'underline' ? '#16a34a' : '#dc2626');
      preview.style.cssText =
        `position:absolute;left:${xMm * scale}px;top:${yMm * scale}px;width:2px;height:2px;pointer-events:none;` +
        (isHL
          ? `background:${col};opacity:0.55;`
          : `border:1.5px dashed ${col};background:rgba(37,99,235,0.04);`);
      slot.overlayEl.appendChild(preview);
      this._drawState = {
        pageIndex: pageIdx,
        tool: this.activeTool,
        startX: xMm,
        startY: yMm,
        curX: xMm,
        curY: yMm,
        previewEl: preview,
        rect,
        scale,
        color: col,
      };
    }
  }

  _handleDragMove(e) {
    if (this._drawState) {
      const ds = this._drawState;
      const slot = this.pageSlots[ds.pageIndex];
      const xMm = clamp((e.clientX - ds.rect.left) / ds.scale, 0, slot.box.w);
      const yMm = clamp((e.clientY - ds.rect.top) / ds.scale, 0, slot.box.h);
      if (ds.tool === 'pen') {
        const last = ds.points[ds.points.length - 1];
        if (Math.hypot(xMm - last.x, yMm - last.y) >= 0.35) {
          ds.points.push({ x: xMm, y: yMm });
          const cur = ds.polyEl.getAttribute('points') || '';
          ds.polyEl.setAttribute('points', cur + ` ${xMm * ds.scale},${yMm * ds.scale}`);
        }
      } else {
        ds.curX = xMm;
        ds.curY = yMm;
        const x = Math.min(ds.startX, ds.curX);
        const y = Math.min(ds.startY, ds.curY);
        const w = Math.abs(ds.curX - ds.startX);
        const h = Math.abs(ds.curY - ds.startY);
        ds.previewEl.style.left = x * ds.scale + 'px';
        ds.previewEl.style.top = y * ds.scale + 'px';
        ds.previewEl.style.width = Math.max(2, w * ds.scale) + 'px';
        ds.previewEl.style.height = Math.max(2, h * ds.scale) + 'px';
      }
      return;
    }
    if (!this._dragState || !this.selected) return;
    const dxPx = e.clientX - this._dragState.startX;
    const dyPx = e.clientY - this._dragState.startY;
    if (!this._dragState.moved && Math.abs(dxPx) < 3 && Math.abs(dyPx) < 3) return;
    this._dragState.moved = true;

    const pIdx = this._dragState.pageIndex;
    const slot = this.pageSlots[pIdx];
    const scale = this._pxPerMm(pIdx);
    const dxMm = dxPx / scale;
    const dyMm = dyPx / scale;
    const o = this._dragState.origBox;

    if (this._dragState.mode === 'move') {
      const rawBox = {
        x: clamp(o.x + dxMm, 0, Math.max(0, slot.box.w - Math.min(o.w, 6))),
        y: clamp(o.y + dyMm, 0, Math.max(0, slot.box.h - Math.min(o.h, 6))),
        w: o.w,
        h: o.h,
      };
      const snap = computeSnapForMove(rawBox, this._dragState.snapTargets || [], 1.6, !e.altKey);
      this.selected.box = {
        x: clamp(snap.x, 0, Math.max(0, slot.box.w - Math.min(o.w, 6))),
        y: clamp(snap.y, 0, Math.max(0, slot.box.h - Math.min(o.h, 6))),
        w: o.w,
        h: o.h,
      };
      renderSnapGuides(slot.overlayEl, snap.guides, scale);
    } else if (this._dragState.mode === 'resize') {
      const dir = this._dragState.dir || 'se';
      const minW = 6;
      const minH = 6;
      let x = o.x;
      let y = o.y;
      let w = o.w;
      let h = o.h;
      const isCorner = dir.length === 2;
      const keepRatio = isCorner && !e.shiftKey && o.w > 0 && o.h > 0;
      const ratio = o.w / Math.max(0.1, o.h);

      if (dir.includes('e')) {
        w = clamp(o.w + dxMm, minW, Math.max(minW, slot.box.w - o.x));
      }
      if (dir.includes('w')) {
        const right = o.x + o.w;
        const nx = clamp(o.x + dxMm, 0, right - minW);
        w = right - nx;
        x = nx;
      }
      if (dir.includes('s')) {
        h = clamp(o.h + dyMm, minH, Math.max(minH, slot.box.h - o.y));
      }
      if (dir.includes('n')) {
        const bottom = o.y + o.h;
        const ny = clamp(o.y + dyMm, 0, bottom - minH);
        h = bottom - ny;
        y = ny;
      }

      if (keepRatio) {
        // 四角手柄默认等比缩放（按 Shift 可自由拉伸）
        const scaleW = w / o.w;
        const scaleH = h / o.h;
        const useW = Math.abs(scaleW - 1) >= Math.abs(scaleH - 1);
        if (useW) {
          h = Math.max(minH, w / ratio);
          if (dir.includes('n')) y = o.y + o.h - h;
        } else {
          w = Math.max(minW, h * ratio);
          if (dir.includes('w')) x = o.x + o.w - w;
        }
        x = clamp(x, 0, Math.max(0, slot.box.w - minW));
        y = clamp(y, 0, Math.max(0, slot.box.h - minH));
        w = Math.min(w, slot.box.w - x);
        h = Math.min(h, slot.box.h - y);
      }
      this.selected.box = { x, y, w, h };
    }

    const b = this.selected.box;
    if (this._selFrameEl) {
      this._selFrameEl.style.left = b.x * scale + 'px';
      this._selFrameEl.style.top = b.y * scale + 'px';
      this._selFrameEl.style.width = Math.max(8, b.w * scale) + 'px';
      this._selFrameEl.style.height = Math.max(8, b.h * scale) + 'px';
    }
    if (this._selDimBadgeEl && this._dragState.mode === 'resize') {
      this._selDimBadgeEl.style.display = 'block';
      this._selDimBadgeEl.textContent = `${b.w.toFixed(1)} × ${b.h.toFixed(1)} mm`;
    }
    // 实时预览移动/缩放效果到真实 SVG 图元
    if (this.selected.el && o.w > 0 && o.h > 0) {
      const origT = this._dragState.origTransform || '';
      if (this._dragState.mode === 'move') {
        const mdx = b.x - o.x;
        const mdy = b.y - o.y;
        this.selected.el.setAttribute('transform', `translate(${mdx} ${mdy}) ${origT}`.trim());
      } else {
        const sx = b.w / o.w;
        const sy = b.h / o.h;
        this.selected.el.setAttribute(
          'transform',
          `translate(${b.x} ${b.y}) scale(${sx} ${sy}) translate(${-o.x} ${-o.y}) ${origT}`.trim(),
        );
      }
    }
    this._positionSelectionToolbar();
  }

  async _handleDragEnd() {
    if (this._drawState) {
      const ds = this._drawState;
      this._drawState = null;
      const slot = this.pageSlots[ds.pageIndex];
      if (slot && slot.overlayEl) slot.overlayEl.innerHTML = '';

      if (ds.tool === 'pen') {
        if (ds.points.length >= 2) {
          await this.session.addAnnotation(ds.pageIndex, {
            kind: 'pen',
            points: ds.points,
            color: this.annotColor || '#1e293b',
            lineWidth: 0.55,
          });
          this._pushHistory();
          await this._reloadAndRenderPage(ds.pageIndex);
          this._emitState();
        }
      } else {
        const x = Math.min(ds.startX, ds.curX);
        const y = Math.min(ds.startY, ds.curY);
        const w = Math.abs(ds.curX - ds.startX);
        const h = Math.max(ds.tool === 'rectangle' ? 3 : 4.2, Math.abs(ds.curY - ds.startY));
        if (w >= 2.5) {
          await this.session.addAnnotation(ds.pageIndex, {
            kind: ds.tool,
            box: { x, y, w, h },
            color: ds.color,
          });
          this._pushHistory();
          await this._reloadAndRenderPage(ds.pageIndex);
          this._emitState();
        }
      }
      return;
    }
    const drag = this._dragState;
    this._dragState = null;
    if (this._selDimBadgeEl) this._selDimBadgeEl.style.display = 'none';
    if (drag && this.pageSlots[drag.pageIndex]) {
      clearSnapGuides(this.pageSlots[drag.pageIndex].overlayEl);
    }
    if (!drag || !drag.moved || !this.selected) return;

    const pIdx = drag.pageIndex;
    const objId = this.selected.id;
    const widthChanged =
      this.selected.type === 'text' &&
      drag.mode === 'resize' &&
      drag.origBox &&
      Math.abs((this.selected.box.w || 0) - (drag.origBox.w || 0)) > 0.5;
    if (widthChanged) {
      const res = await this.formatParagraphs({
        pageIndex: pIdx,
        objId,
        x: this.selected.box.x,
        y: this.selected.box.y,
        w: this.selected.box.w,
      });
      if (res && res.count > 0) return;
    }
    const ok = await this.session.updateObjectBoundary(pIdx, objId, this.selected.box);
    if (ok) {
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._reselectObject(pIdx, objId);
    }
  }

  // ==================== 类 Word 原地文本编辑 + 悬浮格式条 ====================
  // 批注模式下松开鼠标：
  // 1) 若划选了文字，按精确字符矩形生成批注或弹出划词批注条；
  // 2) 若只是单击（未划选文字）且命中了已有标注，弹出「删除标注」快捷条。
  async _onSvgMouseUp(pageIdx, e) {
    if (!this._isTextSelectAnnotTool()) return;
    const slot = this.pageSlots[pageIdx];
    if (!slot || !slot.svgEl) return;
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!sel || sel.isCollapsed || !sel.rangeCount) {
      if (e) {
        const hit = this._hitTestAnnotation(pageIdx, slot, e);
        if (hit) this._showAnnotDeletePopup(pageIdx, slot, hit);
      }
      return;
    }

    const text = sel.toString().trim();
    if (!text) {
      if (e) {
        const hit = this._hitTestAnnotation(pageIdx, slot, e);
        if (hit) this._showAnnotDeletePopup(pageIdx, slot, hit);
      }
      return;
    }
    const range = sel.getRangeAt(0);
    if (!slot.svgWrapEl.contains(range.commonAncestorContainer)) return;

    // 以实际 SVG viewBox 渲染框为准换算毫米坐标，避免缩放舍入误差导致高亮偏移
    const refEl = slot.svgEl || slot.stageEl;
    const stageRect = refEl.getBoundingClientRect();
    const scaleX = stageRect.width > 0 && slot.box.w > 0 ? stageRect.width / slot.box.w : this._pxPerMm(pageIdx);
    const scaleY = stageRect.height > 0 && slot.box.h > 0 ? stageRect.height / slot.box.h : this._pxPerMm(pageIdx);
    const maxSingleLinePx = Math.max(40, stageRect.height * 0.22);
    const rawRects = Array.from(range.getClientRects())
      .filter((r) => r.width > 1 && r.height > 1 && r.height < maxSingleLinePx)
      .map((r) => ({
        x: clamp((r.left - stageRect.left) / scaleX, 0, slot.box.w),
        y: clamp((r.top - stageRect.top) / scaleY, 0, slot.box.h),
        w: Math.max(1, r.width / scaleX),
        h: Math.max(2, r.height / scaleY),
      }))
      .sort((a, b) => (Math.abs(a.y - b.y) > Math.min(a.h, b.h) * 0.5 ? a.y - b.y : a.x - b.x));
    if (!rawRects.length) return;

    // 把同行相邻的 tspan 字符矩形合并为连续的整行矩形（避免生成碎块）
    const lineRects = [];
    for (const mm of rawRects) {
      const prev = lineRects[lineRects.length - 1];
      if (prev && Math.abs(prev.y - mm.y) <= Math.max(prev.h, mm.h) * 0.55 && mm.x <= prev.x + prev.w + 4) {
        const nx0 = Math.min(prev.x, mm.x);
        const ny0 = Math.min(prev.y, mm.y);
        const nx1 = Math.max(prev.x + prev.w, mm.x + mm.w);
        const ny1 = Math.max(prev.y + prev.h, mm.y + mm.h);
        prev.x = nx0;
        prev.y = ny0;
        prev.w = nx1 - nx0;
        prev.h = ny1 - ny0;
      } else {
        lineRects.push(mm);
      }
    }
    if (!lineRects.length) return;

    // 若已点选具体文本标记工具（高亮/下划线/删除线），松手直接落地批注
    if (['highlight', 'underline', 'strikeout'].includes(this.activeTool)) {
      const kind = this.activeTool;
      const defaultColor = kind === 'highlight' ? '#ffdd00' : kind === 'underline' ? '#16a34a' : '#dc2626';
      sel.removeAllRanges();
      await this.session.addAnnotation(pageIdx, {
        kind,
        rects: lineRects,
        color: this.annotColor || defaultColor,
        remark: text.slice(0, 60),
      });
      this._pushHistory();
      await this._reloadAndRenderPage(pageIdx);
      this._emitState();
      this._notice(`已对选中文字添加${kind === 'highlight' ? '高亮' : kind === 'underline' ? '下划线' : '删除线'}批注。`, 'ok');
      return;
    }

    // 否则在选区上方弹出划词批注快捷条，一键选择高亮/下划线/删除线/便签
    this._showSelectionAnnotPopup(pageIdx, slot, lineRects, text);
  }

  _showSelectionAnnotPopup(pageIdx, slot, lineRects, selectedText) {
    this._clearSelectionAnnotPopup();
    const scale = this._pxPerMm(pageIdx);
    const first = lineRects[0];
    const bar = document.createElement('div');
    bar.className = 'ofd-sel-annot-bar';
    bar.style.cssText =
      `position:absolute;left:${Math.max(6, Math.min(first.x * scale, slot.stageEl.clientWidth - 260))}px;` +
      `top:${Math.max(4, first.y * scale - 40)}px;z-index:45;display:flex;align-items:center;gap:4px;` +
      `padding:4px 7px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;` +
      `box-shadow:0 8px 24px rgba(15,23,42,0.16);pointer-events:auto;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;`;

    bar.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });

    const applyKind = async (kind, color) => {
      this._clearSelectionAnnotPopup();
      if (typeof window !== 'undefined' && window.getSelection) window.getSelection().removeAllRanges();
      let remark = selectedText.slice(0, 60);
      if (kind === 'note') {
        const input = await this._promptInput({
          title: '添加划词便签批注',
          label: '批注内容',
          defaultValue: remark,
          placeholder: '请输入批注内容…',
          presets: ['请核对此处内容', '此处需修改', '已确认无误'],
        });
        if (!input || !input.trim()) return;
        remark = input.trim();
        const box = {
          x: Math.min(first.x, Math.max(0, slot.box.w - 46)),
          y: Math.max(2, first.y - 12),
          w: 44,
          h: 12,
        };
        await this.session.addAnnotation(pageIdx, { kind: 'note', box, remark });
      } else {
        await this.session.addAnnotation(pageIdx, { kind, rects: lineRects, color, remark });
      }
      this._pushHistory();
      await this._reloadAndRenderPage(pageIdx);
      this._emitState();
      this._notice('已对选中文字添加批注。', 'ok');
    };

    const POP_ICONS = {
      highlight: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.8 2.5l3.7 3.7-5.7 5.7H4.1V8.2l5.7-5.7z"/><line x1="2.5" y1="13.8" x2="13.5" y2="13.8"/></svg>',
      underline: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 3v4.5a3.5 3.5 0 0 0 7 0V3"/><line x1="3" y1="13.2" x2="13" y2="13.2"/></svg>',
      strikeout: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M11 4.8C10.6 3.7 9.5 3 8 3c-1.7 0-2.8.9-2.8 2.1 0 1 .7 1.6 1.8 2"/><path d="M5 11.2c.4 1.1 1.5 1.8 3 1.8 1.8 0 3-.9 3-2.2 0-.8-.4-1.4-1.1-1.8"/><line x1="2" y1="8" x2="14" y2="8"/></svg>',
      note: '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 2.5h10v8l-3 3H3v-11z"/><path d="M10 10.5v3l3-3h-3z"/></svg>',
    };

    for (const [label, kind, color] of [
      ['高亮', 'highlight', '#ffdd00'],
      ['下划线', 'underline', '#16a34a'],
      ['删除线', 'strikeout', '#dc2626'],
      ['便签', 'note', '#eab308'],
    ]) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.innerHTML = `${POP_ICONS[kind]}<span>${label}</span>`;
      btn.style.cssText =
        'border:1px solid transparent;background:transparent;color:#334155;padding:3px 7px;' +
        'border-radius:5px;cursor:pointer;font-size:12px;white-space:nowrap;' +
        'display:inline-flex;align-items:center;gap:4px;';
      btn.addEventListener('mouseenter', () => { btn.style.background = '#f1f5f9'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = 'transparent'; });
      btn.addEventListener('click', () => applyKind(kind, color));
      bar.appendChild(btn);
    }

    slot.overlayEl.appendChild(bar);
    this._selPopupEl = bar;
  }

  _hitTestAnnotation(pageIdx, slot, e) {
    if (!this.session || !slot || !e) return null;
    const list = this.session.getAnnotations();
    if (!list || !list.length) return null;
    const rect = slot.stageEl.getBoundingClientRect();
    const scale = this._pxPerMm(pageIdx);
    const xMm = (e.clientX - rect.left) / scale;
    const yMm = (e.clientY - rect.top) / scale;
    const pad = 1.8;

    let best = null;
    let bestArea = Infinity;
    for (const a of list) {
      if (
        a.pageIndex !== pageIdx ||
        !a.boundary ||
        a.category === 'watermark' ||
        a.category === 'header-footer' ||
        a.category === 'page-number'
      ) continue;
      const rects = Array.isArray(a.rects) && a.rects.length ? a.rects : [a.boundary];
      let matched = false;
      let totalArea = 0;
      for (const r of rects) {
        const rh = Math.max(r.h, 3.6);
        const ry = r.y + (r.h - rh) / 2;
        totalArea += Math.max(1, r.w * rh);
        if (xMm >= r.x - pad && xMm <= r.x + r.w + pad && yMm >= ry - pad && yMm <= ry + rh + pad) {
          matched = true;
        }
      }
      if (matched && totalArea < bestArea) {
        bestArea = totalArea;
        best = a;
      }
    }
    return best;
  }

  _showAnnotDeletePopup(pageIdx, slot, annot) {
    this._clearSelectionAnnotPopup();
    if (!slot || !annot || !annot.boundary) return;
    const scale = this._pxPerMm(pageIdx);
    const rects = Array.isArray(annot.rects) && annot.rects.length ? annot.rects : [annot.boundary];
    const focusEls = [];

    // 逐行标注外框高亮提示（跨行删除线/高亮分框显示，不框住无关文字）
    for (const r of rects) {
      const rh = Math.max(r.h, 3.6);
      const ry = r.y + (r.h - rh) / 2;
      const lx = r.x * scale;
      const ty = ry * scale;
      const w = Math.max(10, r.w * scale);
      const h = Math.max(10, rh * scale);
      const boxEl = document.createElement('div');
      boxEl.className = 'ofd-annot-selected-box';
      boxEl.style.cssText =
        `position:absolute;left:${lx - 2}px;top:${ty - 2}px;width:${w + 4}px;height:${h + 4}px;` +
        `border:1.5px dashed #ef4444;border-radius:3px;background:rgba(239,68,68,0.06);` +
        `pointer-events:none;box-sizing:border-box;z-index:42;`;
      slot.overlayEl.appendChild(boxEl);
      focusEls.push(boxEl);
    }

    const first = rects[0];
    const firstRh = Math.max(first.h, 3.6);
    const firstRy = first.y + (first.h - firstRh) / 2;
    const flx = first.x * scale;
    const fty = firstRy * scale;
    const fh = Math.max(10, firstRh * scale);

    // 浮动删除操作条
    const bar = document.createElement('div');
    bar.className = 'ofd-annot-action-bar';
    const barTop = fty > 40 ? fty - 36 : fty + fh + 8;
    bar.style.cssText =
      `position:absolute;left:${Math.max(6, Math.min(flx, slot.stageEl.clientWidth - 170))}px;` +
      `top:${barTop}px;z-index:46;display:flex;align-items:center;gap:6px;` +
      `padding:4px 8px;background:#fff;border:1px solid #e2e8f0;border-radius:8px;` +
      `box-shadow:0 6px 20px rgba(15,23,42,0.16);pointer-events:auto;font-family:"Microsoft YaHei UI",sans-serif;font-size:12px;`;
    bar.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });

    const st = annot.badgeStyle || { bg: '#eff6ff', border: '#93c5fd', text: '#1d4ed8' };
    const badge = document.createElement('span');
    badge.textContent = annot.subtypeLabel || annot.categoryLabel || '标注';
    badge.style.cssText =
      `font-size:11px;font-weight:600;padding:1px 6px;border-radius:4px;` +
      `background:${st.bg};border:1px solid ${st.border};color:${st.text};white-space:nowrap;`;

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'ofd-annot-del-btn';
    delBtn.title = '删除此标注';
    delBtn.innerHTML =
      '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4h11"/><path d="M6 4V2.6c0-.3.3-.6.6-.6h2.8c.3 0 .6.3.6.6V4"/><path d="M4 4l.7 9.2c.1.5.5.8 1 .8h4.6c.5 0 .9-.3 1-.8L12 4"/></svg>' +
      '<span>删除</span>';
    delBtn.style.cssText =
      'border:none;background:#fef2f2;color:#dc2626;padding:3px 8px;border-radius:5px;' +
      'cursor:pointer;font-size:12px;font-weight:500;display:inline-flex;align-items:center;gap:4px;white-space:nowrap;';
    delBtn.addEventListener('mouseenter', () => { delBtn.style.background = '#fee2e2'; });
    delBtn.addEventListener('mouseleave', () => { delBtn.style.background = '#fef2f2'; });
    delBtn.addEventListener('click', async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      this._clearSelectionAnnotPopup();
      await this.deleteAnnotation(annot.pageIndex, annot.id, annot.annotPath);
    });

    bar.append(badge, delBtn);
    slot.overlayEl.appendChild(bar);
    this._selPopupEl = bar;
    this._annotFocusEl = focusEls[0] || null;
    this._annotFocusEls = focusEls;
  }

  async _onSvgDblClick(pageIdx, e) {
    // 只有「编辑」选项卡下才允许双击编辑文字；批注模式严格禁止编辑文字
    if (!this.isEditable()) return;
    const slot = this.pageSlots[pageIdx];
    if (!slot) return;
    const targetEl = this._findEditableTarget(slot, e.target);
    if (!targetEl) return;
    if (targetEl.getAttribute('data-ofd-type') !== 'text') return;
    await this.startTextEdit(pageIdx, targetEl.getAttribute('data-ofd-id'));
  }

  // ==================== 原生 SVG 段落直编（委托给 SvgTextEditor） ====================
  async startTextEdit(pageIdx, objId, clickEvent, extraOpts = {}) {
    if (!this._ensureEditable()) return;
    await this.commitTextEdit();
    this.clearSelection();

    const slot = this.pageSlots[pageIdx];
    if (!slot) return;
    this.pageIndex = pageIdx;

    const parsed = await this._ensurePageParsed(pageIdx);
    const isFreeBox = Boolean(extraOpts.isFreeBox);
    const model = findParagraphByObjectId(
      parsed,
      objId,
      this.ofd.document,
      isFreeBox ? false : this.options.paragraphMode,
      this._getIsolatedTextIds(),
    );
    if (!model) return;

    // SVG 原生直编：不隐藏原 SVG 文字，直接把真实 SVG 视图作为编辑面（0.000px 位移，字体/粗细/间距 100% 一致）
    this.activeTextEdit = new SvgTextEditor({
      pageIndex: pageIdx,
      slot,
      model,
      scale: this._pxPerMm(pageIdx),
      isFreeBox,
      flowMode: this.getParagraphFlowMode(model.ids),
      clickEvent,
      onCommit: () => this.commitTextEdit(),
      onCancel: () => this.cancelTextEdit(),
      onDelete: () => this.deleteActiveTextBlock(),
      onStyleChange: () => this._emitSelection(),
    });
    this._emitSelection();
  }

  getParagraphFlowMode(ids) {
    if (!this.paraFlowModes || !ids) return 'parallel';
    const arr = Array.isArray(ids) ? ids : [ids];
    for (const id of arr) {
      const m = this.paraFlowModes.get(String(id));
      if (m === 'above' || m === 'below') return m;
    }
    return 'parallel';
  }

  // 自由文本框以及「置于上方/置于下方」浮动段落必须独立成段，绝不与重叠的普通段落合并
  _getIsolatedTextIds() {
    if (!this.paraFlowModes || !this.paraFlowModes.size) return this.freeTextBoxIds;
    const set = new Set(this.freeTextBoxIds);
    for (const [id, mode] of this.paraFlowModes.entries()) {
      if (mode === 'above' || mode === 'below') set.add(String(id));
    }
    return set;
  }

  setParagraphFlowMode(ids, mode) {
    const arr = Array.isArray(ids) ? ids : [ids];
    const norm = mode === 'above' || mode === 'below' ? mode : 'parallel';
    for (const id of arr) {
      const k = String(id);
      if (norm === 'parallel') this.paraFlowModes.delete(k);
      else this.paraFlowModes.set(k, norm);
    }
  }

  _isSystemAnnot(a) {
    return !a || a.category === 'watermark' || a.category === 'header-footer' || a.category === 'page-number';
  }

  _rectsOverlap(a, b, tol = 1.5) {
    if (!a || !b) return false;
    return (
      a.x < b.x + b.w + tol &&
      a.x + a.w + tol > b.x &&
      a.y < b.y + b.h + tol &&
      a.y + a.h + tol > b.y
    );
  }

  // 根据批注坐标与原段落各行字符位置求交，反推出批注覆盖的原文片段（用于改字/改宽后自动重贴）
  _extractAnchorTextForAnnot(annot, blk) {
    if (!annot || !blk || !Array.isArray(blk.lines)) return '';
    const fullText = blk.lines.map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('');
    if (!fullText) return '';
    const rmk = String(annot.remark || '').trim();
    if (rmk && rmk.length >= 2 && (fullText.includes(rmk) || fullText.replace(/\s+/g, '').includes(rmk.replace(/\s+/g, '')))) {
      return rmk;
    }
    const aRects = Array.isArray(annot.rects) && annot.rects.length ? annot.rects : (annot.boundary ? [annot.boundary] : []);
    if (!aRects.length) return '';
    const sz = blk.size > 0 ? blk.size : 4.2;
    const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
    let out = '';
    for (let li = 0; li < blk.lines.length; li++) {
      const ln = blk.lines[li];
      const lineText = (ln.runs || []).map((r) => r.text || '').join('');
      if (!lineText) continue;
      const chars = Array.from(lineText);
      const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, chars.length * sz * 0.85);
      const totalUnits = chars.reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
      const unitW = lineW / totalUnits;
      const xBase = (blk.box ? blk.box.x : 0) + (ln.indent || 0);
      const yLine = (ln.box && Number.isFinite(ln.box.y)) ? ln.box.y : ((blk.box ? blk.box.y : 0) + li * step);
      const hLine = (ln.box && ln.box.h > 0) ? ln.box.h : Math.max(sz * 1.25, 4.2);
      const cc = Array.isArray(ln._charCoords) && ln._charCoords.length === chars.length ? ln._charCoords : null;
      let curUnits = 0;
      for (let ci = 0; ci < chars.length; ci++) {
        const ch = chars[ci];
        const u = ch.charCodeAt(0) > 127 ? 1 : 0.56;
        const cx = cc ? (cc[ci].x + cc[ci].w * 0.5) : (xBase + (curUnits + u * 0.5) * unitW);
        const cy = yLine + hLine * 0.5;
        const xTol = cc ? 0.35 : 1.2;
        const hit = aRects.some((r) => cx >= r.x - xTol && cx <= r.x + r.w + xTol && cy >= r.y - 2.0 && cy <= r.y + r.h + 2.0);
        if (hit) out += ch;
        curUnits += u;
      }
    }
    return out.trim();
  }

  // 在修改段落前捕获归属于该段的文本批注（带反推锚点文字）与图形/便签批注
  _captureParagraphAnnotations(pageIndex, blk) {
    if (!this.session || !blk || !blk.box) return { textAnnots: [], otherAnnots: [] };
    const all = this.session.getAnnotations ? this.session.getAnnotations() : [];
    const textAnnots = [];
    const otherAnnots = [];
    for (const a of all) {
      if (a.pageIndex !== pageIndex || this._isSystemAnnot(a) || !a.boundary) continue;
      if (!this._rectsOverlap(a.boundary, blk.box, 2.0)) continue;
      if (a.category === 'highlight') {
        const sub = String(a.subtype || a.type || 'highlight').toLowerCase();
        const kind = sub.includes('underline') ? 'underline' : sub.includes('strike') ? 'strikeout' : 'highlight';
        const defaultColors = { highlight: '#ffdd00', underline: '#16a34a', strikeout: '#dc2626' };
        const anchorText = this._extractAnchorTextForAnnot(a, blk);
        if (anchorText) {
          textAnnots.push({
            id: a.id,
            annotPath: a.annotPath,
            kind,
            color: a.color || defaultColors[kind],
            remark: a.remark || anchorText.slice(0, 60),
            anchorText,
            origBox: { ...a.boundary },
          });
        } else {
          otherAnnots.push({ id: a.id, annotPath: a.annotPath, origBox: { ...a.boundary } });
        }
      } else {
        otherAnnots.push({ id: a.id, annotPath: a.annotPath, origBox: { ...a.boundary } });
      }
    }
    return { textAnnots, otherAnnots };
  }

  // 在单个新段落块内按跨行匹配查找锚点文字，返回最接近原坐标的 rects[]
  _findAnchorRectsInBlock(blk, anchorText, origY) {
    if (!blk || !anchorText || !Array.isArray(blk.lines)) return null;
    const sz = blk.size > 0 ? blk.size : 4.2;
    const step = blk.lineStep > 0 ? blk.lineStep : sz * 1.42;
    const lineInfos = [];
    let paraText = '';
    for (let li = 0; li < blk.lines.length; li++) {
      const ln = blk.lines[li];
      const lineText = (ln.runs || []).map((r) => r.text || '').join('');
      if (!lineText) continue;
      const chars = Array.from(lineText);
      const lineW = ln.origWidth > 0 ? ln.origWidth : Math.max(sz, chars.length * sz * 0.85);
      const totalUnits = chars.reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0) || 1;
      const unitW = lineW / totalUnits;
      const start = paraText.length;
      paraText += lineText;
      lineInfos.push({
        start,
        end: paraText.length,
        lineText,
        charCoords: Array.isArray(ln._charCoords) && ln._charCoords.length === chars.length ? ln._charCoords : null,
        xBase: blk.box.x + (ln.indent || 0),
        y: (ln.box && Number.isFinite(ln.box.y)) ? ln.box.y : (blk.box.y + li * step),
        h: (ln.box && ln.box.h > 0) ? ln.box.h : Math.max(sz * 1.25, 4.2),
        unitW,
      });
    }
    if (!paraText) return null;

    const spans = [];
    let pos = 0;
    while (pos <= paraText.length - anchorText.length) {
      const idx = paraText.indexOf(anchorText, pos);
      if (idx < 0) break;
      spans.push({ start: idx, end: idx + anchorText.length });
      pos = idx + Math.max(1, anchorText.length);
    }
    if (!spans.length) {
      const compactNeedle = anchorText.replace(/\s+/g, '');
      if (compactNeedle.length >= 2) {
        let compactPara = '';
        const idxMap = [];
        for (let ci = 0; ci < paraText.length; ci++) {
          if (!/\s/.test(paraText[ci])) {
            compactPara += paraText[ci];
            idxMap.push(ci);
          }
        }
        let cpos = 0;
        while (cpos <= compactPara.length - compactNeedle.length) {
          const cidx = compactPara.indexOf(compactNeedle, cpos);
          if (cidx < 0) break;
          spans.push({ start: idxMap[cidx], end: idxMap[cidx + compactNeedle.length - 1] + 1 });
          cpos = cidx + Math.max(1, compactNeedle.length);
        }
      }
    }
    if (!spans.length) return null;

    let bestRects = null;
    let bestDist = Infinity;
    for (const sp of spans) {
      const rects = [];
      for (const info of lineInfos) {
        const segStart = Math.max(sp.start, info.start);
        const segEnd = Math.min(sp.end, info.end);
        if (segEnd <= segStart) continue;
        const ls = segStart - info.start;
        const le = segEnd - info.start;
        if (info.charCoords && ls < info.charCoords.length && le > ls) {
          const cStart = info.charCoords[ls];
          const cEnd = info.charCoords[Math.min(le - 1, info.charCoords.length - 1)];
          rects.push({
            x: cStart.x,
            y: info.y,
            w: Math.max(sz * 0.4, (cEnd.x + cEnd.w) - cStart.x),
            h: info.h,
          });
        } else {
          const preU = Array.from(info.lineText.slice(0, ls)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
          const matU = Array.from(info.lineText.slice(ls, le)).reduce((acc, ch) => acc + (ch.charCodeAt(0) > 127 ? 1 : 0.56), 0);
          rects.push({
            x: info.xBase + preU * info.unitW,
            y: info.y,
            w: Math.max(sz * 0.6, matU * info.unitW),
            h: info.h,
          });
        }
      }
      if (!rects.length) continue;
      const dist = Math.abs(rects[0].y - (origY || 0));
      if (dist < bestDist) {
        bestDist = dist;
        bestRects = rects;
      }
    }
    return bestRects;
  }

  // 段落改字/改宽重排后，自动将捕获的文字批注重贴到新折行位置、图形/便签按位移同步平移
  async _reconcileParagraphAnnotations(pageIndex, captured, oldBox, newBlk) {
    if (!captured || (!captured.textAnnots.length && !captured.otherAnnots.length)) return false;
    let changed = false;
    let removedCount = 0;
    for (const ta of captured.textAnnots) {
      const newRects = newBlk ? this._findAnchorRectsInBlock(newBlk, ta.anchorText, ta.origBox.y) : null;
      await this.session.deleteAnnotation(pageIndex, ta.id, ta.annotPath);
      if (newRects && newRects.length) {
        await this.session.addAnnotation(pageIndex, {
          kind: ta.kind,
          rects: newRects,
          color: ta.color,
          remark: ta.remark,
        });
      } else {
        removedCount++;
      }
      changed = true;
    }
    const dy = (newBlk && newBlk.box && oldBox) ? (newBlk.box.y - oldBox.y) : 0;
    if (Math.abs(dy) >= 0.15) {
      for (const oa of captured.otherAnnots) {
        if (await this.session.shiftAnnotationY(pageIndex, oa.id, dy, oa.annotPath)) {
          changed = true;
        }
      }
    }
    if (removedCount > 0) {
      this._notice(`原批注覆盖的文字已变更，已自动清理 ${removedCount} 条失效标注。`, 'info');
    }
    return changed;
  }

  setTextStyle(patch) {
    if (!this.activeTextEdit || !patch) return;
    this.activeTextEdit.applyStyle(patch);
  }

  async deleteActiveTextBlock() {
    if (!this.activeTextEdit || !this.isEditable()) return false;
    const { pageIndex, model } = this.activeTextEdit;
    this.activeTextEdit.destroy(false);
    this.activeTextEdit = null;
    for (const id of model.ids) {
      await this.session.deleteObject(pageIndex, id);
      this.freeTextBoxIds.delete(String(id));
    }
    this._pushHistory();
    this.selected = null;
    await this._reloadAndRenderPage(pageIndex);
    this._emitState();
    this._emitSelection();
    return true;
  }

  cancelTextEdit() {
    if (!this.activeTextEdit) return;
    this.activeTextEdit.destroy(true);
    this.activeTextEdit = null;
    this._emitSelection();
  }

  async commitTextEdit() {
    if (!this.activeTextEdit) return;
    const tbox = this.activeTextEdit;
    const pageIndex = tbox.pageIndex;
    const result = tbox.extractResult();
    this.activeTextEdit = null;

    if (!result.changed) {
      tbox.destroy(true);
      this._emitSelection();
      return;
    }
    tbox.destroy(false);

    if (result.empty) {
      for (const id of result.model.ids) {
        await this.session.deleteObject(pageIndex, id);
        this.freeTextBoxIds.delete(String(id));
      }
      this._pushHistory();
      this.selected = null;
      await this._reloadAndRenderPage(pageIndex);
      this._emitState();
      this._emitSelection();
      return;
    }

    const m = result.model;
    const origBox = result.origBox || m.box;
    const flowMode = ['above', 'below', 'parallel'].includes(result.flowMode)
      ? result.flowMode
      : this.getParagraphFlowMode(m.ids);

    // 1. 编辑提交前先捕获归属该段的原有批注（反推锚点文字，供改字/改宽后自动重贴）
    let origBlkForAnnot = null;
    const parsedBefore = await this._ensurePageParsed(pageIndex);
    if (parsedBefore) {
      const preBlocks = collectPageParagraphs(parsedBefore, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
      const idSet = new Set((m.ids || []).map(String));
      origBlkForAnnot = preBlocks.find((b) => (b.ids || []).some((id) => idSet.has(String(id)))) || null;

      // 2. 平行模式拖动移动段落且与其他平行段落重叠时：只能落位在目标段落前面（上方）或后面（下方），哪边近贴哪边
      if (flowMode === 'parallel' && !m.rotationDeg && result.geomChanged) {
        const curH = Math.max(m.box.h || 0, (m.lines ? m.lines.length : 1) * (m.lineStep || (m.size || 4.2) * 1.42));
        const curMidY = m.box.y + curH * 0.5;
        const others = preBlocks
          .filter((b) => b.box && !b.rotationDeg && !(b.ids || []).some((id) => idSet.has(String(id))) && this.getParagraphFlowMode(b.ids) === 'parallel')
          .sort((a, b) => a.box.y - b.box.y);
        for (const other of others) {
          const xOverlap = Math.min(m.box.x + m.box.w, other.box.x + other.box.w) - Math.max(m.box.x, other.box.x);
          if (xOverlap <= 3) continue;
          const vOverlap = m.box.y < other.box.y + other.box.h + 1.5 && m.box.y + curH + 1.5 > other.box.y;
          if (!vOverlap) continue;
          const distFront = Math.abs(curMidY - other.box.y);
          const distBack = Math.abs(curMidY - (other.box.y + other.box.h));
          const gap = 2.8;
          let targetY;
          if (distFront <= distBack) {
            // 离前面（上方）更近：尽量贴到目标段上方；若页顶空间不足则置顶由后续 relayout 顺推目标段
            targetY = Math.max(10, other.box.y - curH - gap);
          } else {
            // 离后面（下方）更近：贴到目标段下方
            targetY = other.box.y + other.box.h + gap;
          }
          const shiftY = targetY - m.box.y;
          if (Math.abs(shiftY) > 0.1) {
            m.box = { ...m.box, y: targetY };
          }
          break;
        }
      }
    }
    const capturedAnnots = this._captureParagraphAnnotations(pageIndex, origBlkForAnnot || { box: origBox, lines: [] });

    const isAligned = m.align === 'center' || m.align === 'right';
    // 拖宽/拖窄时 svg-text-editor 已按新框宽完成实时流式折行，此处仅在居中/右对齐时传盒宽计算偏移，避免二次折行产生孤立单字行
    const maxWidthMm = isAligned ? Math.max(10, m.box.w, result.actualWidthMm) : 0;

    const res = await this.session.replaceParagraphModel(pageIndex, m.ids, m, maxWidthMm);
    const newIds = res
      ? (Array.isArray(res.newIds) && res.newIds.length ? res.newIds.map(String) : (res.newId ? [String(res.newId)] : []))
      : [];
    if (result.isFreeBox && res) {
      for (const oid of m.ids) this.freeTextBoxIds.delete(String(oid));
      for (const nid of newIds) this.freeTextBoxIds.add(nid);
    }
    // 继承并同步段落排版层级（parallel / above / below）及底层图层顺序
    for (const oid of m.ids) this.paraFlowModes.delete(String(oid));
    if (newIds.length) {
      this.setParagraphFlowMode(newIds, flowMode);
      if (flowMode === 'above') {
        for (const nid of newIds) await this.session.reorderObjectLayer(pageIndex, nid, 'front');
      } else if (flowMode === 'below') {
        for (const nid of newIds) await this.session.reorderObjectLayer(pageIndex, nid, 'back');
      }
    }

    this.selected = null;
    await this._reloadAndRenderPage(pageIndex);

    // 3. 段落改字/改宽/移动后自动重贴或平移原有批注
    if (capturedAnnots.textAnnots.length || capturedAnnots.otherAnnots.length) {
      const parsedAfter = await this._ensurePageParsed(pageIndex);
      let newBlk = null;
      if (parsedAfter && newIds.length) {
        const postBlocks = collectPageParagraphs(parsedAfter, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
        const newIdSet = new Set(newIds);
        newBlk = postBlocks.find((b) => (b.ids || []).some((id) => newIdSet.has(String(id)))) || null;
      }
      if (await this._reconcileParagraphAnnotations(pageIndex, capturedAnnots, origBox, newBlk)) {
        await this._reloadAndRenderPage(pageIndex);
      }
    }

    // 4. 平行段落行增多/改宽/移动时自动顺推下方平行段落（含跨页与批注跟随）；置于上方/下方允许自由重叠
    const newEstH = Math.max(m.box.h || 0, (m.lines ? m.lines.length : 1) * (m.lineStep || (m.size || 4.2) * 1.42));
    const grewOrMoved =
      newEstH > (origBox.h || 0) + 0.8 ||
      result.resizedWidth ||
      result.geomChanged ||
      result.flowModeChanged;
    if (flowMode === 'parallel' && !m.rotationDeg && grewOrMoved) {
      await this.relayoutDocument({ gap: 2.8, skipHistory: true, modifiedPages: [pageIndex] });
    }

    this._pushHistory();
    this._emitState();
    this._emitSelection();
    if (res && res.fallbackUsed) {
      this._notice('检测到原内嵌子集字体缺少新输入字符，已自动回退标准字体。', 'info');
    }
  }

  // ==================== 插入与删除 ====================
  startInsertTextMode(opts = {}) {
    if (!this._ensureEditable()) return false;
    if (this.pendingTextInsert) {
      this.cancelInsertTextMode();
      return false;
    }
    this.commitTextEdit();
    this.clearSelection();
    this.pendingTextInsert = {
      fontName: opts.fontName || 'SimSun',
      size: Number(opts.size) > 0 ? Number(opts.size) : 4.2,
      color: opts.color || '#000000',
      bold: Boolean(opts.bold),
      italic: Boolean(opts.italic),
    };
    for (const slot of this.pageSlots) {
      if (slot.svgWrapEl) slot.svgWrapEl.style.cursor = 'crosshair';
    }
    this._emitState();
    this._notice('请点击文档任意位置放置文本框（宽度随文字自动变长，按 Enter 手动换行，按 Esc 取消）。', 'info');
    return true;
  }

  cancelInsertTextMode() {
    if (!this.pendingTextInsert) return;
    this.pendingTextInsert = null;
    this._updateInteractionMode();
    this._emitState();
  }

  async insertText(opts = {}) {
    if (!this._ensureEditable()) return null;
    await this.commitTextEdit();
    const pIdx = opts.pageIndex != null ? opts.pageIndex : this.pageIndex;
    const slot = this.pageSlots[pIdx];
    const pb = (slot && slot.box) || { w: 210, h: 297 };
    const sz = Number(opts.size) > 0 ? Number(opts.size) : 4.2;
    const box = opts.box || {
      x: Math.max(18, pb.w * 0.12),
      y: Math.max(25, pb.h * 0.18),
      w: 18,
      h: Math.max(6, sz * 1.35),
    };
    const id = await this.session.insertTextObject(pIdx, {
      text: opts.text != null ? opts.text : '',
      box,
      size: sz,
      fontName: opts.fontName || 'SimSun',
      color: opts.color || '#000000',
      bold: Boolean(opts.bold),
      italic: Boolean(opts.italic),
      align: opts.align || 'left',
    });
    this.freeTextBoxIds.add(String(id));
    this._pushHistory();
    await this._reloadAndRenderPage(pIdx);
    this._emitState();
    await this.startTextEdit(pIdx, id, null, { isFreeBox: true });
    return id;
  }

  async insertRect(preset = 'rect', opts = {}) {
    if (!this._ensureEditable()) return null;
    await this.commitTextEdit();
    const pIdx = this.pageIndex;
    const slot = this.pageSlots[pIdx];
    const pb = (slot && slot.box) || { w: 210, h: 297 };
    const box = opts.box || {
      x: Math.max(18, pb.w * 0.15),
      y: Math.max(28, pb.h * 0.25),
      w: 58,
      h: preset === 'highlight' ? 8 : 16,
    };
    let spec;
    if (preset === 'redact') {
      spec = { box, fill: true, fillColor: '#000000', alpha: 1, stroke: false };
    } else if (preset === 'highlight') {
      spec = { box, fill: true, fillColor: '#fde047', alpha: 0.42, stroke: false };
    } else {
      spec = { box, fill: false, stroke: true, strokeColor: '#2563eb', lineWidth: 0.45 };
    }
    const id = await this.session.insertRectObject(pIdx, spec);
    this._pushHistory();
    this.selected = { pageIndex: pIdx, id, type: 'path', box, el: null };
    await this._reloadAndRenderPage(pIdx);
    this._emitState();
    this._emitSelection();
    return id;
  }

  async insertImage(fileOrBytes, ext = 'png') {
    if (!this._ensureEditable()) return null;
    await this.commitTextEdit();
    const pIdx = this.pageIndex;
    const slot = this.pageSlots[pIdx];
    const pb = (slot && slot.box) || { w: 210, h: 297 };

    let bytes;
    let fileExt = ext;
    if (typeof Blob !== 'undefined' && fileOrBytes instanceof Blob) {
      bytes = new Uint8Array(await fileOrBytes.arrayBuffer());
      if (fileOrBytes.name) {
        const m = fileOrBytes.name.match(/\.([a-zA-Z0-9]+)$/);
        if (m) fileExt = m[1].toLowerCase();
      } else if (fileOrBytes.type === 'image/jpeg') {
        fileExt = 'jpg';
      }
    } else {
      bytes = fileOrBytes instanceof Uint8Array ? fileOrBytes : new Uint8Array(fileOrBytes);
    }

    let wMm = 50, hMm = 35;
    if (typeof Image !== 'undefined' && typeof URL !== 'undefined') {
      try {
        const mime = fileExt === 'jpg' || fileExt === 'jpeg' ? 'image/jpeg' : 'image/png';
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        const dim = await new Promise((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
          img.onerror = reject;
          img.src = url;
        });
        URL.revokeObjectURL(url);
        if (dim.w > 0 && dim.h > 0) {
          wMm = Math.min(80, pb.w * 0.4);
          hMm = (wMm * dim.h) / dim.w;
        }
      } catch (_) {}
    }

    const box = {
      x: Math.max(15, (pb.w - wMm) / 2),
      y: Math.max(20, (pb.h - hMm) / 2),
      w: wMm,
      h: hMm,
    };
    const id = await this.session.insertImageObject(pIdx, bytes, fileExt, box);
    this._pushHistory();
    await this._reloadAndRenderPage(pIdx);
    this._reselectObject(pIdx, id);
    return id;
  }

  async deleteSelected() {
    if (!this._ensureEditable()) return false;
    if (this.activeTextEdit) {
      return await this.deleteActiveTextBlock();
    }
    if (!this.selected) return false;
    const { pageIndex, id } = this.selected;
    const ok = await this.session.deleteObject(pageIndex, id);
    if (ok) {
      this._pushHistory();
      this.clearSelection();
      await this._reloadAndRenderPage(pageIndex);
      this._emitState();
    }
    return ok;
  }

  // ==================== 页面操作 ====================
  async addBlankPage() {
    if (!this.isDocMutable()) { this._ensureEditable(); return -1; }
    await this.commitTextEdit();
    this.clearSelection();
    const curSlot = this.pageSlots[this.pageIndex];
    const idx = await this.session.addBlankPage(this.pageIndex, curSlot && curSlot.box);
    this.pageIndex = idx;
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    return idx;
  }

  async deleteCurrentPage() {
    if (!this.isDocMutable()) { this._ensureEditable(); return false; }
    if (this.session.pages.length <= 1) {
      this._notice('文档至少需要保留 1 页。', 'warn');
      return false;
    }
    await this.commitTextEdit();
    this.clearSelection();
    const ok = await this.session.deletePage(this.pageIndex);
    if (ok) {
      this.pageIndex = Math.min(this.pageIndex, this.session.pages.length - 1);
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
    }
    return ok;
  }

  async moveCurrentPage(delta) {
    if (!this.isDocMutable()) { this._ensureEditable(); return false; }
    const target = this.pageIndex + delta;
    if (target < 0 || target >= this.session.pages.length) return false;
    await this.commitTextEdit();
    this.clearSelection();
    const ok = await this.session.movePage(this.pageIndex, target);
    if (ok) {
      this.pageIndex = target;
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
    }
    return ok;
  }

  async rotateCurrentPage(deg = 90) {
    if (!this.isDocMutable()) { this._ensureEditable(); return false; }
    await this.commitTextEdit();
    this.clearSelection();
    const pIdx = this.pageIndex;
    const ok = await this.session.rotatePage(pIdx, deg);
    if (ok) {
      const prevRot = this._pageRotations.get(pIdx) || 0;
      this._pageRotations.set(pIdx, ((prevRot + (Number(deg) || 0)) % 360 + 360) % 360);
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._emitState();
      const label = deg === -90 || deg === 270 ? '逆时针旋转 90°' : deg === 180 ? '旋转 180°' : '顺时针旋转 90°';
      this._notice(`已将第 ${pIdx + 1} 页${label}。`, 'ok');
    }
    return ok;
  }

  // ==================== 撤销 / 重做 / 键盘快捷键 ====================
  _pushHistory() {
    this.dirty = true;
    const snap = this.session.takeSnapshot();
    snap.freeTextBoxIds = new Set(this.freeTextBoxIds);
    snap.paraFlowModes = new Map(this.paraFlowModes);
    this.history.push(snap);
  }

  async undo() {
    if (!this.session || !this.history.canUndo()) return false;
    this.cancelTextEdit();
    this.clearSelection();
    const snap = this.history.undo();
    if (!snap) return false;
    this.session.restoreSnapshot(snap);
    if (snap.freeTextBoxIds) this.freeTextBoxIds = new Set(snap.freeTextBoxIds);
    if (snap.paraFlowModes) this.paraFlowModes = new Map(snap.paraFlowModes);
    this.lockedBySignature = this.session.hasSignatures();
    await this._reloadAllPages();
    this._emitState();
    return true;
  }

  async redo() {
    if (!this.session || !this.history.canRedo()) return false;
    this.cancelTextEdit();
    this.clearSelection();
    const snap = this.history.redo();
    if (!snap) return false;
    this.session.restoreSnapshot(snap);
    if (snap.freeTextBoxIds) this.freeTextBoxIds = new Set(snap.freeTextBoxIds);
    if (snap.paraFlowModes) this.paraFlowModes = new Map(snap.paraFlowModes);
    this.lockedBySignature = this.session.hasSignatures();
    await this._reloadAllPages();
    this._emitState();
    return true;
  }

  async _handleKeyDown(e) {
    if (!this.session) return;
    const inEditable =
      this.activeTextEdit ||
      (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable));

    if ((e.ctrlKey || e.metaKey) && !inEditable) {
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        await this.undo();
        return;
      }
      if (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey)) {
        e.preventDefault();
        await this.redo();
        return;
      }
    }

    if (inEditable) return;

    if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected) {
      e.preventDefault();
      await this.deleteSelected();
      return;
    }
    if (e.key === 'Escape' && this.pendingTextInsert) {
      this.cancelInsertTextMode();
      return;
    }
    if (e.key === 'Escape' && this.selected) {
      this.clearSelection();
      return;
    }
    if (this.selected && this.isEditable() && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? 2 : 0.5;
      const pIdx = this.selected.pageIndex;
      const slot = this.pageSlots[pIdx];
      const b = { ...this.selected.box };
      if (e.key === 'ArrowUp') b.y = Math.max(0, b.y - step);
      if (e.key === 'ArrowDown') b.y = Math.min(slot.box.h - 2, b.y + step);
      if (e.key === 'ArrowLeft') b.x = Math.max(0, b.x - step);
      if (e.key === 'ArrowRight') b.x = Math.min(slot.box.w - 2, b.x + step);
      this.selected.box = b;
      await this.session.updateObjectBoundary(pIdx, this.selected.id, b);
      this._pushHistory();
      await this._reloadAndRenderPage(pIdx);
      this._emitState();
      this._emitSelection();
    }
  }

  // ==================== QuireKit Phase 1 扩展能力：角标 / 对象模式 / 大纲 / 对象列表 / 属性面板 / 元数据 / 归档 ====================
  setShowCornerMarks(flag) {
    this.options.showCornerMarks = Boolean(flag);
    for (const slot of this.pageSlots) {
      if (slot.cornerEl) slot.cornerEl.style.display = this.options.showCornerMarks ? 'block' : 'none';
    }
    this._emitState();
  }

  async setEditSubMode(subMode) {
    const next = subMode === 'object' ? 'object' : 'text';
    if (this.editSubMode === next) return;
    await this.commitTextEdit();
    this.clearSelection();
    this.editSubMode = next;
    this._emitState();
  }

  setZoomPreset(preset, viewportW = 900, viewportH = 700) {
    const baseW = this.options.width || 794;
    const slot = this.pageSlots[this.pageIndex] || this.pageSlots[0];
    const ratioH = slot ? slot.box.h / slot.box.w : 297 / 210;
    const baseH = baseW * ratioH;
    let z = 1;
    if (preset === 'fit-width') z = Math.max(0.25, Math.min(4, (viewportW - 64) / baseW));
    else if (preset === 'fit-content') z = Math.max(0.25, Math.min(4, (viewportW - 40) / (baseW * 0.83)));
    else if (preset === 'fit-page') z = Math.max(0.25, Math.min(4, Math.min((viewportW - 64) / baseW, (viewportH - 56) / baseH)));
    else z = parseFloat(preset) || 1;
    this.setZoom(z);
  }

  getOutline() {
    if (!this.ofd || !this.ofd.document) return [];
    const items = [];
    const pages = this.ofd.document.pages || [];
    for (let pi = 0; pi < pages.length; pi++) {
      const parsed = pages[pi] && pages[pi]._parsed;
      if (!parsed) continue;
      const models = collectPageParagraphs(parsed, this.ofd.document, true);
      for (const m of models) {
        const txt = (m.text || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt.length > 60) continue;
        const isHeading =
          m.size >= 5.2 ||
          (m.bold && txt.length <= 36) ||
          /^(第[一二三四五六七八九十\d]+[章节条]|[一二三四五六七八九十]+、|\d+(\.\d+)*\s)/.test(txt);
        if (isHeading) {
          const level = m.size >= 6.8 ? 1 : m.size >= 5.4 ? 2 : 3;
          items.push({ pageIndex: pi, id: m.ids[0], text: txt, level, y: m.box.y });
        }
      }
    }
    return items;
  }

  async selectObjectById(pageIdx, objId) {
    const slot = this.pageSlots[pageIdx];
    if (!slot) return false;
    await this.commitTextEdit();
    this.goToPage(pageIdx);
    if (!slot.rendered) await this._renderPageSlot(pageIdx);
    const esc = CSS.escape(String(objId));
    const el = slot.svgWrapEl.querySelector(`[data-ofd-id="${esc}"]`);
    if (!el) return false;
    const type = el.getAttribute('data-ofd-type') || 'unknown';
    const box = this._readBoxFromEl(el);
    this.clearSelection();
    this.selected = { pageIndex: pageIdx, id: String(objId), type, box, el };
    this._renderSelectionBox();
    this._emitState();
    this._emitSelection();
    return true;
  }

  async updateSelectedObjectGeometry(patch) {
    if (!this.selected || !this.isEditable()) return false;
    const { pageIndex, id, type, box } = this.selected;
    const nextBox = {
      x: patch.x != null && isFinite(patch.x) ? Number(patch.x) : box.x,
      y: patch.y != null && isFinite(patch.y) ? Number(patch.y) : box.y,
      w: patch.w != null && isFinite(patch.w) && patch.w > 1 ? Number(patch.w) : box.w,
      h: patch.h != null && isFinite(patch.h) && patch.h > 1 ? Number(patch.h) : box.h,
    };
    // 修改文字对象宽度时走段落流式重排，而非仅改 Boundary 框，确保按新宽度重新自动折行
    if (type === 'text' && Math.abs(nextBox.w - box.w) > 0.5) {
      const res = await this.formatParagraphs({
        pageIndex,
        objId: id,
        x: nextBox.x,
        y: nextBox.y,
        w: nextBox.w,
      });
      if (res && res.count > 0) return true;
    }
    this.selected.box = nextBox;
    await this.session.updateObjectBoundary(pageIndex, id, nextBox);
    this._pushHistory();
    await this._reloadAndRenderPage(pageIndex);
    await this.selectObjectById(pageIndex, id);
    return true;
  }

  async rotateSelectedObject90() {
    if (!this.selected || !this.isEditable()) return false;
    const { pageIndex, id } = this.selected;
    const ok = await this.session.rotateObject90(pageIndex, id);
    if (!ok) return false;
    this._pushHistory();
    await this._reloadAndRenderPage(pageIndex);
    await this.selectObjectById(pageIndex, id);
    return true;
  }

  async editSelectedParagraph() {
    if (!this.selected || this.selected.type !== 'text' || !this.isEditable()) return false;
    const { pageIndex, id } = this.selected;
    await this.startTextEdit(pageIndex, id, null, { isFreeBox: this.freeTextBoxIds.has(String(id)) });
    return true;
  }

  async getDocumentMetadata() {
    return this.session ? await this.session.getDocumentMetadata() : {};
  }

  async updateDocumentMetadata(meta) {
    if (!this.session || !this.isDocMutable()) return false;
    const ok = await this.session.updateDocumentMetadata(meta);
    if (ok) {
      this._pushHistory();
      this._emitState();
      this._notice('文档元数据属性已更新。', 'ok');
    }
    return ok;
  }

  // ==================== 全文查找与替换（Ctrl+F / Ctrl+H） ====================
  async checkArchiveCompliance() {
    return this.session ? await this.session.checkArchiveCompliance() : null;
  }

  async exportArchiveZip(baseName) {
    if (!this.session) throw new Error('尚未加载 OFD 文档');
    await this.commitTextEdit();
    return await this.session.exportArchiveZip(baseName);
  }

  async getPageSvgMarkup(pageIdx) {
    if (!this.ofd) return '';
    return await globalThis.OFD.renderPageToString(this.ofd, pageIdx);
  }

  async exportOfd() {
    if (!this.session) throw new Error('尚未加载 OFD 文档');
    await this.commitTextEdit();
    return await this.session.exportBytes();
  }

  /**
   * 开放接口：在文档末页（或指定页）底部添加 GB/T 9704-2012 标准公文版记
   * 样式：上粗黑线(0.35mm) + 抄送(左空一字) + 中细黑线(0.25mm) + 印发机关(左空一字)/印发日期(右空一字) + 下粗黑线(0.35mm)
   */
  async loadOfficialDoc(schema) {
    const bytes = await generateOfficialDoc(schema);
    await this.load(bytes);
    return {
      bytes,
      pageCount: this.session ? this.session.pages.length : 0,
      title: (schema && schema.title) || '未命名公文',
    };
  }

  /**
   * 生成符合 GB/T 33190-2016 标准的紧凑结构化 OFD JSON 上下文（v3.0）：
   * - 严格映射国标层次：ofd (OFD.xml / DocInfo / Signatures) → commonData (CommonData / PageArea / TemplatePage / 水印) → pages (Page / Template / 段落 / 图片 / 图形 / 批注)；
   * - 坐标统一采用国标 ST_Box 四元组 [x, y, w, h]（单位 mm），省略默认/空值字段，显著降低 Token 开销并提升 AI 定位速度与准确率；
   * - 段落附带 1-based 页内行号区间 lines:[start, end] 与非默认排版层级 flowMode，便于精准映射左侧行号/段落号引用标签。
   */
}

Object.assign(
  OfdEditor.prototype,
  overlayMethods,
  searchReplaceMethods,
  layoutMethods,
  contextMethods,
  actionExecutorMethods,
);
