// ==================== 基础 DOM、自定义下拉框、输入弹窗、标尺与状态提示 ====================

export const $ = (id) => document.getElementById(id);

// ==================== 自定义统一下拉框（替代原生 select 弹窗） ====================
const uiSelectSyncMap = new Map();
let openSelectMenu = null;

export function closeAllUiSelects() {
  if (!openSelectMenu) return;
  openSelectMenu.wrap.classList.remove('open');
  openSelectMenu.menu.classList.remove('open');
  openSelectMenu = null;
}

export function enhanceUiSelect(sel) {
  if (!sel || uiSelectSyncMap.has(sel)) return;
  const kind = sel.dataset.uiSelect || 'default';
  sel.style.display = 'none';

  const wrap = document.createElement('div');
  wrap.className = 'ui-select' + (kind === 'ghost' ? ' ghost-select' : '');
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'ui-select-trigger';
  trigger.title = sel.title || '';
  const labelEl = document.createElement('span');
  labelEl.className = 'ui-select-label';
  const arrow = document.createElement('span');
  arrow.className = 'ui-select-arrow';
  arrow.innerHTML = '<svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5L6 7.5L9 4.5"/></svg>';
  trigger.append(labelEl, arrow);
  wrap.appendChild(trigger);
  sel.parentNode.insertBefore(wrap, sel.nextSibling);

  const menu = document.createElement('div');
  menu.className = 'ui-select-menu';
  document.body.appendChild(menu);

  const rebuildMenu = () => {
    menu.innerHTML = '';
    for (const opt of sel.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ui-select-opt' + (opt.value === sel.value ? ' active' : '');
      const txtSpan = document.createElement('span');
      txtSpan.textContent = opt.textContent;
      if (kind === 'font') txtSpan.style.fontFamily = opt.value;
      const chk = document.createElement('span');
      chk.className = 'opt-check';
      chk.textContent = opt.value === sel.value ? '✓' : '';
      btn.append(txtSpan, chk);
      btn.addEventListener('mousedown', (ev) => ev.preventDefault());
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        sel.value = opt.value;
        syncLabel();
        closeAllUiSelects();
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      });
      menu.appendChild(btn);
    }
    // 字号下拉底部提供自定义毫米输入
    if (kind === 'size') {
      const customRow = document.createElement('div');
      customRow.className = 'ui-select-custom';
      const inp = document.createElement('input');
      inp.type = 'number';
      inp.min = '1.8';
      inp.max = '30';
      inp.step = '0.2';
      inp.placeholder = '自定义 mm';
      inp.value = sel.value;
      const okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'btn primary';
      okBtn.textContent = '应用';
      okBtn.style.cssText = 'height:26px;padding:0 8px;font-size:11.5px;';
      const applyCustom = () => {
        const v = parseFloat(inp.value);
        if (!isFinite(v) || v < 1.5 || v > 36) return;
        const vs = String(Number(v.toFixed(1)));
        let exists = Array.from(sel.options).find((o) => o.value === vs);
        if (!exists) {
          exists = document.createElement('option');
          exists.value = vs;
          exists.textContent = vs + 'mm';
          sel.appendChild(exists);
        }
        sel.value = vs;
        syncLabel();
        closeAllUiSelects();
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      };
      okBtn.addEventListener('click', (ev) => { ev.stopPropagation(); applyCustom(); });
      inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); applyCustom(); } });
      inp.addEventListener('click', (ev) => ev.stopPropagation());
      customRow.append(inp, okBtn);
      menu.appendChild(customRow);
    }
  };

  const syncLabel = () => {
    const cur = sel.options[sel.selectedIndex];
    labelEl.textContent = cur ? cur.textContent : sel.value;
    if (kind === 'font' && cur) labelEl.style.fontFamily = cur.value;
  };

  trigger.addEventListener('mousedown', (ev) => {
    if (kind !== 'ghost') ev.preventDefault(); // 防止编辑态失焦
  });
  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = openSelectMenu && openSelectMenu.wrap === wrap;
    closeAllUiSelects();
    if (wasOpen) return;
    rebuildMenu();
    const r = trigger.getBoundingClientRect();
    menu.style.minWidth = Math.max(r.width, kind === 'compact' ? 88 : 138) + 'px';
    menu.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
    menu.style.top = (r.bottom + 5) + 'px';
    wrap.classList.add('open');
    menu.classList.add('open');
    openSelectMenu = { wrap, menu };
  });

  syncLabel();
  uiSelectSyncMap.set(sel, syncLabel);
}

export function syncUiSelect(sel) {
  const fn = uiSelectSyncMap.get(sel);
  if (fn) fn();
}

document.querySelectorAll('select[data-ui-select]').forEach(enhanceUiSelect);
document.addEventListener('click', closeAllUiSelects);
window.addEventListener('resize', closeAllUiSelects);

// ==================== 自定义统一输入弹窗（水印 / 便签等） ====================
let modalConfirmCb = null;
let modalCancelCb = null;
export function closeUiInputModal(confirmed = false) {
  $('uiInputModal').classList.remove('open');
  const cancel = modalCancelCb;
  modalConfirmCb = null;
  modalCancelCb = null;
  if (!confirmed && cancel) cancel();
}
export function openUiInputModal(opts) {
  $('uiModalTitle').textContent = opts.title || '输入内容';
  $('uiModalLabel').textContent = opts.label || '内容';
  const inp = $('uiModalInput');
  inp.value = opts.defaultValue || '';
  inp.placeholder = opts.placeholder || '';
  const presetsEl = $('uiModalPresets');
  presetsEl.innerHTML = '';
  for (const p of (opts.presets || [])) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'ui-preset-chip';
    chip.textContent = p;
    chip.addEventListener('click', () => { inp.value = p; inp.focus(); });
    presetsEl.appendChild(chip);
  }
  modalConfirmCb = opts.onConfirm || null;
  modalCancelCb = opts.onCancel || null;
  $('uiInputModal').classList.add('open');
  setTimeout(() => { inp.focus(); inp.select(); }, 20);
}
$('uiModalClose').addEventListener('click', () => closeUiInputModal(false));
$('uiModalCancel').addEventListener('click', () => closeUiInputModal(false));
$('uiInputModal').addEventListener('click', (e) => { if (e.target === $('uiInputModal')) closeUiInputModal(false); });
$('uiModalConfirm').addEventListener('click', () => {
  const val = $('uiModalInput').value.trim();
  const cb = modalConfirmCb;
  closeUiInputModal(true);
  if (val && cb) cb(val);
  else if (!val && cb) cb(null);
});
$('uiModalInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('uiModalConfirm').click(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeUiInputModal(); }
});

// 初始化并按当前页物理宽度动态更新顶部厘米标尺（竖向 A4 显示 1-21cm，横向 A4 显示 1-30cm）
let lastRulerCm = 0;
export function buildRuler(cmCount = 21) {
  const count = Math.max(10, Math.min(50, Math.round(cmCount)));
  if (count === lastRulerCm) return;
  lastRulerCm = count;
  const ticks = $('rulerTicks');
  ticks.innerHTML = '';
  for (let cm = 1; cm <= count; cm++) {
    const d = document.createElement('div');
    d.className = 'ruler-cm';
    d.textContent = String(cm);
    ticks.appendChild(d);
  }
}
buildRuler(21);

// 将水平标尺的左边界、宽度与刻度严格锚定到当前活动页纸张（兼容横竖混排页）
export function syncRulerPosition(pageIdx) {
  const bar = $('rulerBar');
  const track = $('rulerTrack');
  if (!bar || !track || bar.classList.contains('hidden')) return;
  const activeIdx = typeof pageIdx === 'number' ? pageIdx : (parseInt(document.body.dataset.activePageIndex || '0', 10) || 0);
  const stage =
    $('editorMount').querySelector(`.ofd-editor-page-stage[data-page-index="${activeIdx}"]`) ||
    $('editorMount').querySelector('.ofd-editor-page-stage');
  if (!stage) return;
  const widthMm = parseFloat(stage.dataset.pageWidthMm) || 210;
  buildRuler(Math.round(widthMm / 10));
  const barRect = bar.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  track.style.left = (stageRect.left - barRect.left) + 'px';
  track.style.width = stageRect.width + 'px';
}

export function setStatus(msg, level = 'info') {
  const el = $('statusMsg');
  el.textContent = msg;
  el.className = 'status-msg' + (level === 'ok' ? ' ok' : level === 'warn' ? ' warn' : level === 'err' ? ' err' : '');
}

