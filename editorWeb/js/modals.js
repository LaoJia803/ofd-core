// ==================== 水印、页眉页脚与页码下拉菜单及模态框 ====================
import { $, setStatus, closeAllUiSelects, syncUiSelect } from './ui-controls.js';

export function initModals(ctx) {
  // ==================== 水印下拉菜单 + 添加水印 / 删除水印模态框 ====================
  const wmMenu = document.createElement('div');
  wmMenu.className = 'ui-select-menu';
  wmMenu.style.minWidth = '132px';
  wmMenu.innerHTML =
    '<button type="button" class="ui-select-opt" id="wmOptAdd"><span>添加水印</span></button>' +
    '<button type="button" class="ui-select-opt" id="wmOptDel" style="color:#dc2626;"><span>删除水印</span></button>';
  document.body.appendChild(wmMenu);

  function closeWmMenu() { wmMenu.classList.remove('open'); }
  document.addEventListener('click', closeWmMenu);

  $('btnWatermarkMenu').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = wmMenu.classList.contains('open');
    closeAllUiSelects();
    closeWmMenu();
    if (wasOpen) return;
    const r = $('btnWatermarkMenu').getBoundingClientRect();
    wmMenu.style.left = Math.min(r.left, window.innerWidth - 150) + 'px';
    wmMenu.style.top = (r.bottom + 5) + 'px';
    wmMenu.classList.add('open');
  });

  // 添加水印模态框状态与实时预览
  const wmState = {
    bold: true,
    underline: false,
    italic: false,
    angle: -45,
    vAlign: 'middle',
    hAlign: 'center',
    scope: 'all',
  };

  function updateWmPreview() {
    const page = $('wmPreviewPage');
    const txt = $('wmPreviewText');
    const textVal = $('wmText').value || '水印预览';
    const fontVal = $('wmFont').value || 'SimHei';
    const sizeVal = Math.max(6, Math.min(30, parseFloat($('wmSize').value) || 14));
    const opacityVal = Math.max(5, Math.min(100, parseInt($('wmOpacity').value, 10) || 30));
    const colorVal = $('wmColor').value || '#64748b';

    $('wmOpacityVal').textContent = opacityVal + '%';
    page.style.alignItems = wmState.vAlign === 'top' ? 'flex-start' : wmState.vAlign === 'bottom' ? 'flex-end' : 'center';
    page.style.justifyContent = wmState.hAlign === 'left' ? 'flex-start' : wmState.hAlign === 'right' ? 'flex-end' : 'center';

    txt.textContent = textVal;
    txt.style.fontFamily = fontVal;
    txt.style.fontSize = Math.round(sizeVal * 0.95) + 'px';
    txt.style.fontWeight = wmState.bold ? '700' : '400';
    txt.style.fontStyle = wmState.italic ? 'italic' : 'normal';
    txt.style.textDecoration = wmState.underline ? 'underline' : 'none';
    txt.style.color = colorVal;
    txt.style.opacity = String(opacityVal / 100);
    txt.style.transform = `rotate(${wmState.angle}deg)`;
  }

  function bindSegGroup(groupId, key, onChange) {
    $(groupId).addEventListener('click', (ev) => {
      const btn = ev.target.closest('.wm-seg-btn');
      if (!btn) return;
      $(groupId).querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
      wmState[key] = key === 'angle' ? parseFloat(btn.dataset.val) : btn.dataset.val;
      if (onChange) onChange(wmState[key]);
      updateWmPreview();
    });
  }
  bindSegGroup('wmAngleGroup', 'angle');
  bindSegGroup('wmVAlignGroup', 'vAlign');
  bindSegGroup('wmHAlignGroup', 'hAlign');
  bindSegGroup('wmScopeGroup', 'scope', (val) => {
    $('wmCustomPages').style.display = val === 'custom' ? 'block' : 'none';
    if (val === 'custom') setTimeout(() => $('wmCustomPages').focus(), 20);
  });

  ['wmBold', 'wmUnderline', 'wmItalic'].forEach((id) => {
    const key = id === 'wmBold' ? 'bold' : id === 'wmUnderline' ? 'underline' : 'italic';
    $(id).addEventListener('click', () => {
      wmState[key] = !wmState[key];
      $(id).classList.toggle('active', wmState[key]);
      updateWmPreview();
    });
  });
  $('wmText').addEventListener('input', updateWmPreview);
  $('wmPresets').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.wm-preset-tag');
    if (!btn) return;
    $('wmText').value = btn.textContent;
    updateWmPreview();
  });
  $('wmColorDots').addEventListener('click', (ev) => {
    const dot = ev.target.closest('.wm-color-dot');
    if (!dot) return;
    $('wmColor').value = dot.dataset.color;
    $('wmColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d === dot));
    updateWmPreview();
  });
  $('wmFont').addEventListener('change', updateWmPreview);
  $('wmSize').addEventListener('input', updateWmPreview);
  $('wmColor').addEventListener('input', () => {
    $('wmColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d.dataset.color === $('wmColor').value));
    updateWmPreview();
  });
  $('wmOpacity').addEventListener('input', updateWmPreview);

  function closeWmAddModal() { $('wmAddModal').classList.remove('open'); }
  $('wmOptAdd').addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeWmMenu();
    syncUiSelect($('wmFont'));
    updateWmPreview();
    $('wmAddModal').classList.add('open');
    setTimeout(() => $('wmText').focus(), 20);
  });
  $('wmAddClose').addEventListener('click', closeWmAddModal);
  $('wmAddCancel').addEventListener('click', closeWmAddModal);
  $('wmAddModal').addEventListener('click', (e) => { if (e.target === $('wmAddModal')) closeWmAddModal(); });
  $('wmAddConfirm').addEventListener('click', async () => {
    const text = $('wmText').value.trim();
    if (!text) return;
    closeWmAddModal();
    await ctx.editor.addWatermarkAnnot({
      text,
      fontName: $('wmFont').value,
      size: parseFloat($('wmSize').value) || 14,
      bold: wmState.bold,
      underline: wmState.underline,
      italic: wmState.italic,
      color: $('wmColor').value || '#64748b',
      angle: wmState.angle,
      opacity: (parseInt($('wmOpacity').value, 10) || 30) / 100,
      vAlign: wmState.vAlign,
      hAlign: wmState.hAlign,
      scope: wmState.scope,
      pages: $('wmCustomPages').value.trim(),
    });
  });

  // 删除水印模态框
  function closeWmDelModal() { $('wmDelModal').classList.remove('open'); }
  function syncDelScopeRadios() {
    const scope = document.querySelector('input[name="wmDelScope"]:checked')?.value || 'all';
    $('wmDelCardAll').classList.toggle('active', scope === 'all');
    $('wmDelCardCustom').classList.toggle('active', scope === 'custom');
    $('wmDelPages').disabled = scope !== 'custom';
    if (scope === 'custom') setTimeout(() => $('wmDelPages').focus(), 20);
  }
  document.querySelectorAll('input[name="wmDelScope"]').forEach((r) => r.addEventListener('change', syncDelScopeRadios));
  $('wmOptDel').addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeWmMenu();
    const allRadio = document.querySelector('input[name="wmDelScope"][value="all"]');
    if (allRadio) allRadio.checked = true;
    $('wmDelPages').value = '';
    syncDelScopeRadios();
    $('wmDelModal').classList.add('open');
  });
  $('wmDelClose').addEventListener('click', closeWmDelModal);
  $('wmDelCancel').addEventListener('click', closeWmDelModal);
  $('wmDelModal').addEventListener('click', (e) => { if (e.target === $('wmDelModal')) closeWmDelModal(); });
  $('wmDelConfirm').addEventListener('click', async () => {
    const scope = document.querySelector('input[name="wmDelScope"]:checked')?.value || 'all';
    const pages = $('wmDelPages').value.trim();
    closeWmDelModal();
    await ctx.editor.removeWatermarks({ scope, pages });
  });

  // ==================== 页眉页脚下拉菜单 + 添加/更新/删除模态框 ====================
  const hfMenu = document.createElement('div');
  hfMenu.className = 'ui-select-menu';
  hfMenu.style.minWidth = '148px';
  hfMenu.innerHTML =
    '<button type="button" class="ui-select-opt" id="hfOptAdd"><span>添加页眉页脚</span></button>' +
    '<button type="button" class="ui-select-opt" id="hfOptUpdate"><span>更新页眉页脚</span></button>' +
    '<button type="button" class="ui-select-opt" id="hfOptDel" style="color:#dc2626;"><span>删除页眉页脚</span></button>';
  document.body.appendChild(hfMenu);

  const pnMenu = document.createElement('div');
  pnMenu.className = 'ui-select-menu';
  pnMenu.style.minWidth = '136px';
  pnMenu.innerHTML =
    '<button type="button" class="ui-select-opt" id="pnOptAdd"><span>添加页码</span></button>' +
    '<button type="button" class="ui-select-opt" id="pnOptUpdate"><span>更新页码</span></button>' +
    '<button type="button" class="ui-select-opt" id="pnOptDel" style="color:#dc2626;"><span>删除页码</span></button>';
  document.body.appendChild(pnMenu);

  function closeHfMenu() { hfMenu.classList.remove('open'); }
  function closePnMenu() { pnMenu.classList.remove('open'); }
  document.addEventListener('click', () => { closeHfMenu(); closePnMenu(); });

  $('btnHeaderFooterMenu').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = hfMenu.classList.contains('open');
    closeAllUiSelects();
    closeWmMenu();
    closeHfMenu();
    closePnMenu();
    if (wasOpen) return;
    const r = $('btnHeaderFooterMenu').getBoundingClientRect();
    hfMenu.style.left = Math.min(r.left, window.innerWidth - 165) + 'px';
    hfMenu.style.top = (r.bottom + 5) + 'px';
    hfMenu.classList.add('open');
  });

  $('btnPageNumMenu').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = pnMenu.classList.contains('open');
    closeAllUiSelects();
    closeWmMenu();
    closeHfMenu();
    closePnMenu();
    if (wasOpen) return;
    const r = $('btnPageNumMenu').getBoundingClientRect();
    pnMenu.style.left = Math.min(r.left, window.innerWidth - 155) + 'px';
    pnMenu.style.top = (r.bottom + 5) + 'px';
    pnMenu.classList.add('open');
  });

  // ---- 页眉页脚模态框逻辑 ----
  const hfState = {
    mode: 'add', // 'add' | 'update'
    bold: false,
    italic: false,
    underline: false,
    scope: 'all',
  };

  function updateHfPreview() {
    const pvPage = $('hfPreviewPage');
    const mT = Math.max(4, Math.min(36, Math.round((parseFloat($('hfMarginTop').value) || 12) * 0.7)));
    const mB = Math.max(4, Math.min(36, Math.round((parseFloat($('hfMarginBottom').value) || 12) * 0.7)));
    const mL = Math.max(4, Math.min(36, Math.round((parseFloat($('hfMarginLeft').value) || 20) * 0.65)));
    const mR = Math.max(4, Math.min(36, Math.round((parseFloat($('hfMarginRight').value) || 20) * 0.65)));
    pvPage.style.padding = `${mT}px ${mR}px ${mB}px ${mL}px`;

    const fontVal = $('hfFont').value || 'SimSun';
    const sizeVal = Math.max(2.2, Math.min(8, parseFloat($('hfSize').value) || 3.2));
    const colorVal = $('hfColor').value || '#475569';
    const total = ctx.curState.pageCount || 2;
    const fmtPv = (s) => String(s || '').replace(/\{page\}/gi, '1').replace(/\{total\}/gi, String(total));

    const styleBand = (el) => {
      el.style.fontFamily = fontVal;
      el.style.fontSize = Math.max(7.5, Math.round(sizeVal * 2.7)) + 'px';
      el.style.fontWeight = hfState.bold ? '700' : '400';
      el.style.fontStyle = hfState.italic ? 'italic' : 'normal';
      el.style.textDecoration = hfState.underline ? 'underline' : 'none';
      el.style.color = colorVal;
    };
    styleBand($('hfPreviewHeader'));
    styleBand($('hfPreviewFooter'));
    $('hfPvHL').textContent = fmtPv($('hfHeaderLeft').value);
    $('hfPvHC').textContent = fmtPv($('hfHeaderCenter').value);
    $('hfPvHR').textContent = fmtPv($('hfHeaderRight').value);
    $('hfPvFL').textContent = fmtPv($('hfFooterLeft').value);
    $('hfPvFC').textContent = fmtPv($('hfFooterCenter').value);
    $('hfPvFR').textContent = fmtPv($('hfFooterRight').value);
  }

  function applyHfStateToForm(cfg) {
    if (!cfg) return;
    $('hfHeaderLeft').value = cfg.headerLeft || '';
    $('hfHeaderCenter').value = cfg.headerCenter || '';
    $('hfHeaderRight').value = cfg.headerRight || '';
    $('hfFooterLeft').value = cfg.footerLeft || '';
    $('hfFooterCenter').value = cfg.footerCenter || '';
    $('hfFooterRight').value = cfg.footerRight || '';
    if (cfg.fontName) { $('hfFont').value = cfg.fontName; syncUiSelect($('hfFont')); }
    if (cfg.size) { $('hfSize').value = String(cfg.size); syncUiSelect($('hfSize')); }
    hfState.bold = Boolean(cfg.bold);
    hfState.italic = Boolean(cfg.italic);
    hfState.underline = Boolean(cfg.underline);
    $('hfBold').classList.toggle('active', hfState.bold);
    $('hfItalic').classList.toggle('active', hfState.italic);
    $('hfUnderline').classList.toggle('active', hfState.underline);
    $('hfColor').value = cfg.color || '#475569';
    $('hfColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d.dataset.color === $('hfColor').value));
    $('hfMarginTop').value = cfg.marginTop != null ? cfg.marginTop : 12;
    $('hfMarginBottom').value = cfg.marginBottom != null ? cfg.marginBottom : 12;
    $('hfMarginLeft').value = cfg.marginLeft != null ? cfg.marginLeft : 20;
    $('hfMarginRight').value = cfg.marginRight != null ? cfg.marginRight : 20;
    hfState.scope = cfg.scope || 'all';
    $('hfScopeGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === hfState.scope));
    $('hfCustomPages').value = cfg.pages || '';
    $('hfCustomPages').style.display = hfState.scope === 'custom' ? 'block' : 'none';
  }

  function openHfModal(mode) {
    closeHfMenu();
    hfState.mode = mode === 'update' ? 'update' : 'add';
    $('hfModalTitle').textContent = hfState.mode === 'update' ? '更新页眉页脚' : '添加页眉页脚';
    $('hfConfirm').textContent = hfState.mode === 'update' ? '确认更新' : '确定添加';
    const last = ctx.editor.getLastHeaderFooterConfig ? ctx.editor.getLastHeaderFooterConfig() : null;
    if (last) applyHfStateToForm(last);
    updateHfPreview();
    $('hfModal').classList.add('open');
    setTimeout(() => $('hfHeaderCenter').focus(), 20);
  }
  function closeHfModal() { $('hfModal').classList.remove('open'); }

  $('hfOptAdd').addEventListener('click', () => openHfModal('add'));
  $('hfOptUpdate').addEventListener('click', () => openHfModal('update'));
  $('hfClose').addEventListener('click', closeHfModal);
  $('hfCancel').addEventListener('click', closeHfModal);
  $('hfModal').addEventListener('click', (ev) => { if (ev.target === $('hfModal')) closeHfModal(); });

  ['hfHeaderLeft', 'hfHeaderCenter', 'hfHeaderRight', 'hfFooterLeft', 'hfFooterCenter', 'hfFooterRight',
    'hfMarginTop', 'hfMarginBottom', 'hfMarginLeft', 'hfMarginRight'].forEach((id) => {
    $(id).addEventListener('input', updateHfPreview);
  });
  $('hfFont').addEventListener('change', updateHfPreview);
  $('hfSize').addEventListener('change', updateHfPreview);
  $('hfColor').addEventListener('input', () => {
    $('hfColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.remove('active'));
    updateHfPreview();
  });
  $('hfColorDots').addEventListener('click', (ev) => {
    const dot = ev.target.closest('.wm-color-dot');
    if (!dot) return;
    $('hfColor').value = dot.dataset.color;
    $('hfColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d === dot));
    updateHfPreview();
  });
  ['hfBold', 'hfItalic', 'hfUnderline'].forEach((id) => {
    const key = id === 'hfBold' ? 'bold' : id === 'hfItalic' ? 'italic' : 'underline';
    $(id).addEventListener('click', () => {
      hfState[key] = !hfState[key];
      $(id).classList.toggle('active', hfState[key]);
      updateHfPreview();
    });
  });
  $('hfScopeGroup').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.wm-seg-btn');
    if (!btn) return;
    hfState.scope = btn.dataset.val;
    $('hfScopeGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $('hfCustomPages').style.display = hfState.scope === 'custom' ? 'block' : 'none';
    if (hfState.scope === 'custom') setTimeout(() => $('hfCustomPages').focus(), 20);
  });

  $('hfConfirm').addEventListener('click', async () => {
    const opts = {
      headerLeft: $('hfHeaderLeft').value,
      headerCenter: $('hfHeaderCenter').value,
      headerRight: $('hfHeaderRight').value,
      footerLeft: $('hfFooterLeft').value,
      footerCenter: $('hfFooterCenter').value,
      footerRight: $('hfFooterRight').value,
      fontName: $('hfFont').value || 'SimSun',
      size: parseFloat($('hfSize').value) || 3.2,
      bold: hfState.bold,
      italic: hfState.italic,
      underline: hfState.underline,
      color: $('hfColor').value || '#475569',
      marginTop: parseFloat($('hfMarginTop').value) || 12,
      marginBottom: parseFloat($('hfMarginBottom').value) || 12,
      marginLeft: parseFloat($('hfMarginLeft').value) || 20,
      marginRight: parseFloat($('hfMarginRight').value) || 20,
      scope: hfState.scope,
      pages: $('hfCustomPages').value.trim(),
    };
    const hasText = opts.headerLeft.trim() || opts.headerCenter.trim() || opts.headerRight.trim() ||
      opts.footerLeft.trim() || opts.footerCenter.trim() || opts.footerRight.trim();
    if (!hasText) {
      setStatus('请至少填写一项页眉或页脚文字内容。', 'warn');
      $('hfHeaderCenter').focus();
      return;
    }
    if (opts.scope === 'custom' && !opts.pages) {
      setStatus('请输入自定义页码范围（如 1-2 或 3,4,6）。', 'warn');
      $('hfCustomPages').focus();
      return;
    }
    closeHfModal();
    if (hfState.mode === 'update') {
      await ctx.editor.updateHeaderFooter(opts);
    } else {
      await ctx.editor.addHeaderFooter(opts, false);
    }
  });

  // ---- 删除页眉页脚模态框逻辑 ----
  function syncHfDelCards() {
    const val = document.querySelector('input[name="hfDelScope"]:checked')?.value || 'all';
    $('hfDelCardAll').classList.toggle('active', val === 'all');
    $('hfDelCardCustom').classList.toggle('active', val === 'custom');
    $('hfDelPages').disabled = val !== 'custom';
    if (val === 'custom') setTimeout(() => $('hfDelPages').focus(), 20);
  }
  document.querySelectorAll('input[name="hfDelScope"]').forEach((r) => r.addEventListener('change', syncHfDelCards));
  function openHfDelModal() {
    closeHfMenu();
    const allRadio = document.querySelector('input[name="hfDelScope"][value="all"]');
    if (allRadio) allRadio.checked = true;
    $('hfDelPages').value = '';
    syncHfDelCards();
    $('hfDelModal').classList.add('open');
  }
  function closeHfDelModal() { $('hfDelModal').classList.remove('open'); }
  $('hfOptDel').addEventListener('click', openHfDelModal);
  $('hfDelClose').addEventListener('click', closeHfDelModal);
  $('hfDelCancel').addEventListener('click', closeHfDelModal);
  $('hfDelModal').addEventListener('click', (ev) => { if (ev.target === $('hfDelModal')) closeHfDelModal(); });
  $('hfDelConfirm').addEventListener('click', async () => {
    const scope = document.querySelector('input[name="hfDelScope"]:checked')?.value || 'all';
    const pages = $('hfDelPages').value.trim();
    if (scope === 'custom' && !pages) {
      setStatus('请输入要删除页眉页脚的页码（如 1-2 或 2,3,4）。', 'warn');
      $('hfDelPages').focus();
      return;
    }
    closeHfDelModal();
    await ctx.editor.removeHeaderFooter({ scope, pages });
  });

  // ---- 页码模态框逻辑 ----
  const pnState = {
    mode: 'add',
    vPos: 'bottom',
    hAlign: 'center',
    bold: false,
    italic: false,
    underline: false,
    scope: 'all',
  };

  function updatePnPreview() {
    const pvPage = $('pnPreviewPage');
    const mT = Math.max(4, Math.min(36, Math.round((parseFloat($('pnMarginTop').value) || 12) * 0.7)));
    const mB = Math.max(4, Math.min(36, Math.round((parseFloat($('pnMarginBottom').value) || 12) * 0.7)));
    const mL = Math.max(4, Math.min(36, Math.round((parseFloat($('pnMarginLeft').value) || 20) * 0.65)));
    const mR = Math.max(4, Math.min(36, Math.round((parseFloat($('pnMarginRight').value) || 20) * 0.65)));
    pvPage.style.padding = `${mT}px ${mR}px ${mB}px ${mL}px`;

    const startNum = Math.max(1, parseInt($('pnStartNum').value, 10) || 1);
    const total = startNum + Math.max(1, ctx.curState.pageCount || 2) - 1;
    const fmt = $('pnFormat').value || 'page-n-of-total';
    const sample =
      fmt === '1' ? String(startNum)
      : fmt === 'page-n' ? `第 ${startNum} 页`
      : fmt === 'n-of-total' ? `${startNum} / ${total}`
      : fmt === 'dash-n' ? `- ${startNum} -`
      : `第 ${startNum} 页 / 共 ${total} 页`;

    const fontVal = $('pnFont').value || 'SimSun';
    const sizeVal = Math.max(2.2, Math.min(8, parseFloat($('pnSize').value) || 3.2));
    const colorVal = $('pnColor').value || '#475569';

    const applyTxt = (el, txt) => {
      el.textContent = txt;
      el.style.textAlign = pnState.hAlign;
      el.style.fontFamily = fontVal;
      el.style.fontSize = Math.max(7.5, Math.round(sizeVal * 2.7)) + 'px';
      el.style.fontWeight = pnState.bold ? '700' : '400';
      el.style.fontStyle = pnState.italic ? 'italic' : 'normal';
      el.style.textDecoration = pnState.underline ? 'underline' : 'none';
      el.style.color = colorVal;
    };
    applyTxt($('pnPvTopText'), pnState.vPos === 'top' ? sample : '');
    applyTxt($('pnPvBottomText'), pnState.vPos === 'bottom' ? sample : '');
  }

  function applyPnStateToForm(cfg) {
    if (!cfg) return;
    if (cfg.format) { $('pnFormat').value = cfg.format; syncUiSelect($('pnFormat')); }
    $('pnStartNum').value = cfg.startNumber != null ? cfg.startNumber : 1;
    $('pnSkipFirst').checked = Boolean(cfg.skipFirst);
    pnState.vPos = cfg.vPos === 'top' ? 'top' : 'bottom';
    pnState.hAlign = cfg.hAlign || 'center';
    $('pnVPosGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === pnState.vPos));
    $('pnHAlignGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === pnState.hAlign));
    if (cfg.fontName) { $('pnFont').value = cfg.fontName; syncUiSelect($('pnFont')); }
    if (cfg.size) { $('pnSize').value = String(cfg.size); syncUiSelect($('pnSize')); }
    pnState.bold = Boolean(cfg.bold);
    pnState.italic = Boolean(cfg.italic);
    pnState.underline = Boolean(cfg.underline);
    $('pnBold').classList.toggle('active', pnState.bold);
    $('pnItalic').classList.toggle('active', pnState.italic);
    $('pnUnderline').classList.toggle('active', pnState.underline);
    $('pnColor').value = cfg.color || '#475569';
    $('pnColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d.dataset.color === $('pnColor').value));
    $('pnMarginTop').value = cfg.marginTop != null ? cfg.marginTop : 12;
    $('pnMarginBottom').value = cfg.marginBottom != null ? cfg.marginBottom : 12;
    $('pnMarginLeft').value = cfg.marginLeft != null ? cfg.marginLeft : 20;
    $('pnMarginRight').value = cfg.marginRight != null ? cfg.marginRight : 20;
    pnState.scope = cfg.scope || 'all';
    $('pnScopeGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.val === pnState.scope));
    $('pnCustomPages').value = cfg.pages || '';
    $('pnCustomPages').style.display = pnState.scope === 'custom' ? 'block' : 'none';
  }

  function openPnModal(mode) {
    closePnMenu();
    pnState.mode = mode === 'update' ? 'update' : 'add';
    $('pnModalTitle').textContent = pnState.mode === 'update' ? '更新页码' : '添加页码';
    $('pnConfirm').textContent = pnState.mode === 'update' ? '确认更新' : '确定添加';
    const last = ctx.editor.getLastPageNumberConfig ? ctx.editor.getLastPageNumberConfig() : null;
    if (last) applyPnStateToForm(last);
    updatePnPreview();
    $('pnModal').classList.add('open');
  }
  function closePnModal() { $('pnModal').classList.remove('open'); }

  $('pnOptAdd').addEventListener('click', () => openPnModal('add'));
  $('pnOptUpdate').addEventListener('click', () => openPnModal('update'));
  $('pnClose').addEventListener('click', closePnModal);
  $('pnCancel').addEventListener('click', closePnModal);
  $('pnModal').addEventListener('click', (ev) => { if (ev.target === $('pnModal')) closePnModal(); });

  ['pnStartNum', 'pnMarginTop', 'pnMarginBottom', 'pnMarginLeft', 'pnMarginRight'].forEach((id) => {
    $(id).addEventListener('input', updatePnPreview);
  });
  $('pnFormat').addEventListener('change', updatePnPreview);
  $('pnFont').addEventListener('change', updatePnPreview);
  $('pnSize').addEventListener('change', updatePnPreview);
  $('pnColor').addEventListener('input', () => {
    $('pnColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.remove('active'));
    updatePnPreview();
  });
  $('pnColorDots').addEventListener('click', (ev) => {
    const dot = ev.target.closest('.wm-color-dot');
    if (!dot) return;
    $('pnColor').value = dot.dataset.color;
    $('pnColorDots').querySelectorAll('.wm-color-dot').forEach((d) => d.classList.toggle('active', d === dot));
    updatePnPreview();
  });
  ['pnBold', 'pnItalic', 'pnUnderline'].forEach((id) => {
    const key = id === 'pnBold' ? 'bold' : id === 'pnItalic' ? 'italic' : 'underline';
    $(id).addEventListener('click', () => {
      pnState[key] = !pnState[key];
      $(id).classList.toggle('active', pnState[key]);
      updatePnPreview();
    });
  });
  $('pnVPosGroup').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.wm-seg-btn');
    if (!btn) return;
    pnState.vPos = btn.dataset.val;
    $('pnVPosGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    updatePnPreview();
  });
  $('pnHAlignGroup').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.wm-seg-btn');
    if (!btn) return;
    pnState.hAlign = btn.dataset.val;
    $('pnHAlignGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    updatePnPreview();
  });
  $('pnScopeGroup').addEventListener('click', (ev) => {
    const btn = ev.target.closest('.wm-seg-btn');
    if (!btn) return;
    pnState.scope = btn.dataset.val;
    $('pnScopeGroup').querySelectorAll('.wm-seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
    $('pnCustomPages').style.display = pnState.scope === 'custom' ? 'block' : 'none';
    if (pnState.scope === 'custom') setTimeout(() => $('pnCustomPages').focus(), 20);
  });

  $('pnConfirm').addEventListener('click', async () => {
    const opts = {
      format: $('pnFormat').value || 'page-n-of-total',
      startNumber: parseInt($('pnStartNum').value, 10) || 1,
      skipFirst: $('pnSkipFirst').checked,
      vPos: pnState.vPos,
      hAlign: pnState.hAlign,
      fontName: $('pnFont').value || 'SimSun',
      size: parseFloat($('pnSize').value) || 3.2,
      bold: pnState.bold,
      italic: pnState.italic,
      underline: pnState.underline,
      color: $('pnColor').value || '#475569',
      marginTop: parseFloat($('pnMarginTop').value) || 12,
      marginBottom: parseFloat($('pnMarginBottom').value) || 12,
      marginLeft: parseFloat($('pnMarginLeft').value) || 20,
      marginRight: parseFloat($('pnMarginRight').value) || 20,
      scope: pnState.scope,
      pages: $('pnCustomPages').value.trim(),
    };
    if (opts.scope === 'custom' && !opts.pages) {
      setStatus('请输入自定义页码范围（如 1-2 或 3,4,6）。', 'warn');
      $('pnCustomPages').focus();
      return;
    }
    closePnModal();
    if (pnState.mode === 'update') {
      await ctx.editor.updatePageNumbers(opts);
    } else {
      await ctx.editor.addPageNumbers(opts, false);
    }
  });

  // ---- 删除页码模态框逻辑 ----
  function syncPnDelCards() {
    const val = document.querySelector('input[name="pnDelScope"]:checked')?.value || 'all';
    $('pnDelCardAll').classList.toggle('active', val === 'all');
    $('pnDelCardCustom').classList.toggle('active', val === 'custom');
    $('pnDelPages').disabled = val !== 'custom';
    if (val === 'custom') setTimeout(() => $('pnDelPages').focus(), 20);
  }
  document.querySelectorAll('input[name="pnDelScope"]').forEach((r) => r.addEventListener('change', syncPnDelCards));
  function openPnDelModal() {
    closePnMenu();
    const allRadio = document.querySelector('input[name="pnDelScope"][value="all"]');
    if (allRadio) allRadio.checked = true;
    $('pnDelPages').value = '';
    syncPnDelCards();
    $('pnDelModal').classList.add('open');
  }
  function closePnDelModal() { $('pnDelModal').classList.remove('open'); }
  $('pnOptDel').addEventListener('click', openPnDelModal);
  $('pnDelClose').addEventListener('click', closePnDelModal);
  $('pnDelCancel').addEventListener('click', closePnDelModal);
  $('pnDelModal').addEventListener('click', (ev) => { if (ev.target === $('pnDelModal')) closePnDelModal(); });
  $('pnDelConfirm').addEventListener('click', async () => {
    const scope = document.querySelector('input[name="pnDelScope"]:checked')?.value || 'all';
    const pages = $('pnDelPages').value.trim();
    if (scope === 'custom' && !pages) {
      setStatus('请输入要删除页码的页面范围（如 1-2 或 2,3,4）。', 'warn');
      $('pnDelPages').focus();
      return;
    }
    closePnDelModal();
    await ctx.editor.removePageNumbers({ scope, pages });
  });

  return { closeWmMenu, closeHfMenu, closePnMenu };
}
