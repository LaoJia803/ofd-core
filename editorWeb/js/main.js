// ==================== OFDEdit 前端主入口（ES Modules 协调器） ====================
import {
  $, closeAllUiSelects, enhanceUiSelect, syncUiSelect,
  openUiInputModal, buildRuler, syncRulerPosition, setStatus,
} from './ui-controls.js';
import { initAiPanel } from './ai-panel.js';
import { initModals } from './modals.js';
import { initFileIo } from './file-io.js';

const ctx = {
  editor: null,
  currentFileName: '6.2.001 正常文件结构.ofd',
  currentFileHandle: null,
  curState: {},
  drawerMode: 'annot',
  closeFileMenus: () => {},
  closeParaMenus: () => {},
  closeWmMenu: () => {},
  closeHfMenu: () => {},
  closePnMenu: () => {},
};

let curSelState = { mode: 'none' };
let annotFilter = 'all';
let annotSearch = '';
let activeAnnotKey = '';
let drawerRenderSeq = 0;
let thumbRenderedOfd = null;
let thumbRenderedCount = -1;
let objPageIndex = 0;
let objFilter = 'all';
let objSearch = '';
let activeObjKey = '';
let aiPanel = null;
let modals = null;
let fileIo = null;

function syncActiveThumbnail() {
  const cards = $('drawerBody').querySelectorAll('.thumb-card');
  for (let i = 0; i < cards.length; i++) {
    cards[i].classList.toggle('active', i === ctx.curState.pageIndex);
  }
}

function renderDrawer() {
  const seq = ++drawerRenderSeq;
  const drawer = $('sideDrawer');
  const body = $('drawerBody');
  $('railNavBtn').classList.toggle('active', ctx.drawerMode === 'nav');
  if ($('railObjBtn')) $('railObjBtn').classList.toggle('active', ctx.drawerMode === 'objects');
  $('railAnnotBtn').classList.toggle('active', ctx.drawerMode === 'annot');
  $('railInfoBtn').classList.toggle('active', ctx.drawerMode === 'info');
  if ($('railAiBtn')) $('railAiBtn').classList.toggle('active', ctx.drawerMode === 'ai');
  $('btnToggleNav').classList.toggle('active', ctx.drawerMode === 'nav');
  drawer.classList.toggle('ai-open', ctx.drawerMode === 'ai');
  if (typeof editor !== 'undefined' && editor && editor.setGutterInteractive) {
    editor.setGutterInteractive(ctx.drawerMode === 'ai');
  }
  if (!ctx.drawerMode) {
    thumbRenderedOfd = null;
    thumbRenderedCount = -1;
    drawer.classList.remove('open');
    requestAnimationFrame(syncRulerPosition);
    return;
  }
  drawer.classList.add('open');
  requestAnimationFrame(syncRulerPosition);
  body.innerHTML = '';

  if (ctx.drawerMode === 'nav') {
    const count = ctx.curState.pageCount || 0;
    thumbRenderedOfd = editor.ofd;
    thumbRenderedCount = count;
    $('drawerTitle').textContent = `页面缩略图（${count}）`;
    const list = document.createElement('div');
    list.className = 'thumb-list';
    const papers = [];
    for (let i = 0; i < count; i++) {
      const card = document.createElement('div');
      card.className = 'thumb-card' + (i === ctx.curState.pageIndex ? ' active' : '');
      const paper = document.createElement('div');
      paper.className = 'thumb-paper';
      paper.innerHTML = '<span class="thumb-loading">渲染中…</span>';
      const meta = document.createElement('div');
      meta.className = 'thumb-meta';
      meta.innerHTML = `<span>第 ${i + 1} 页</span><span style="opacity:0.65;">A4</span>`;
      card.append(paper, meta);
      card.addEventListener('click', () => {
        list.querySelectorAll('.thumb-card').forEach((c) => c.classList.toggle('active', c === card));
        editor.goToPage(i);
      });
      list.appendChild(card);
      papers.push({ index: i, paper, meta });
    }
    body.appendChild(list);

    // 异步逐页渲染矢量缩略图（带 seq 令牌防并发竞态）
    if (editor.ofd && typeof OFD !== 'undefined' && OFD.renderPage) {
      (async () => {
        for (const item of papers) {
          if (seq !== drawerRenderSeq) return;
          try {
            const dims = OFD.getPageDimensions ? await OFD.getPageDimensions(editor.ofd, item.index) : null;
            if (seq !== drawerRenderSeq) return;
            if (dims && dims.width && dims.height) {
              item.meta.lastElementChild.textContent = `${Math.round(dims.width)}×${Math.round(dims.height)}mm`;
            }
            const svg = await OFD.renderPage(editor.ofd, item.index, { width: 176, editable: false });
            if (seq !== drawerRenderSeq) return;
            svg.style.display = 'block';
            svg.style.width = '100%';
            svg.style.height = 'auto';
            item.paper.innerHTML = '';
            item.paper.appendChild(svg);
          } catch (_) {
            if (seq === drawerRenderSeq) item.paper.innerHTML = '<span class="thumb-loading">预览失败</span>';
          }
        }
      })();
    }
  } else if (ctx.drawerMode === 'objects') {
    thumbRenderedOfd = null;
    thumbRenderedCount = -1;
    const pageCount = ctx.curState.pageCount || 0;
    if (objPageIndex >= pageCount) objPageIndex = Math.max(0, pageCount - 1);
    $('drawerTitle').textContent = '文件对象';

    // 可搜索的页码下拉选择框（适配几百页大文档，不平铺占满侧栏）
    if (pageCount > 1) {
      let pageMenu = document.getElementById('objPageDropdownMenu');
      if (!pageMenu) {
        pageMenu = document.createElement('div');
        pageMenu.id = 'objPageDropdownMenu';
        pageMenu.className = 'ui-select-menu';
        pageMenu.addEventListener('click', (ev) => ev.stopPropagation());
        document.body.appendChild(pageMenu);
        document.addEventListener('click', () => pageMenu.classList.remove('open'));
      }
      pageMenu.classList.remove('open');

      const picker = document.createElement('div');
      picker.className = 'obj-page-picker';
      const trigger = document.createElement('button');
      trigger.type = 'button';
      trigger.className = 'obj-page-trigger';
      trigger.innerHTML =
        `<span>第 ${objPageIndex + 1} 页 <span style="color:#94a3b8;font-size:11px;">/ 共 ${pageCount} 页</span></span>` +
        `<span class="ui-select-arrow"><svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5L6 7.5L9 4.5"/></svg></span>`;

      const renderPageOpts = (listEl, filterText) => {
        const raw = String(filterText || '').trim();
        const numOnly = raw.replace(/[^\d]/g, '');
        const matched = [];
        for (let i = 0; i < pageCount; i++) {
          const pNo = String(i + 1);
          if (!raw || pNo.includes(numOnly || raw) || `第${pNo}页`.includes(raw) || `第 ${pNo} 页`.includes(raw)) {
            matched.push(i);
          }
        }
        listEl.innerHTML = '';
        if (!matched.length) {
          listEl.innerHTML = '<div style="padding:10px 6px;text-align:center;color:#94a3b8;font-size:11.5px;">无匹配页码</div>';
          return matched;
        }
        const maxShow = 120;
        const slice = matched.slice(0, maxShow);
        for (const pi of slice) {
          const opt = document.createElement('button');
          opt.type = 'button';
          opt.className = 'ui-select-opt' + (pi === objPageIndex ? ' active' : '');
          opt.innerHTML = `<span>第 ${pi + 1} 页</span>${pi === objPageIndex ? '<span class="opt-check">✓</span>' : ''}`;
          opt.addEventListener('click', () => {
            objPageIndex = pi;
            pageMenu.classList.remove('open');
            renderDrawer();
          });
          listEl.appendChild(opt);
        }
        if (matched.length > maxShow) {
          const hint = document.createElement('div');
          hint.style.cssText = 'padding:5px 8px;font-size:11px;color:#94a3b8;text-align:center;';
          hint.textContent = `已显示前 ${maxShow} 页，请输入页码精准筛选`;
          listEl.appendChild(hint);
        }
        return matched;
      };

      trigger.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const wasOpen = pageMenu.classList.contains('open');
        closeAllUiSelects();
        pageMenu.classList.remove('open');
        if (wasOpen) return;

        pageMenu.innerHTML = '';
        const searchInp = document.createElement('input');
        searchInp.type = 'text';
        searchInp.className = 'obj-page-menu-search';
        searchInp.placeholder = `输入页码搜索（1-${pageCount}）…`;
        const listEl = document.createElement('div');
        listEl.className = 'obj-page-menu-list';
        pageMenu.append(searchInp, listEl);

        let curMatched = renderPageOpts(listEl, '');
        searchInp.addEventListener('input', () => {
          curMatched = renderPageOpts(listEl, searchInp.value);
        });
        searchInp.addEventListener('keydown', (kev) => {
          if (kev.key === 'Enter' && curMatched.length > 0) {
            kev.preventDefault();
            const exact = parseInt(searchInp.value.replace(/[^\d]/g, ''), 10);
            const pick = exact >= 1 && exact <= pageCount ? exact - 1 : curMatched[0];
            objPageIndex = pick;
            pageMenu.classList.remove('open');
            renderDrawer();
          } else if (kev.key === 'Escape') {
            pageMenu.classList.remove('open');
          }
        });

        const r = trigger.getBoundingClientRect();
        pageMenu.style.width = Math.max(190, r.width) + 'px';
        pageMenu.style.left = r.left + 'px';
        pageMenu.style.top = (r.bottom + 4) + 'px';
        pageMenu.classList.add('open');
        setTimeout(() => searchInp.focus(), 10);
      });

      picker.appendChild(trigger);
      body.appendChild(picker);
    }

    // 搜索框
    const searchWrap = document.createElement('div');
    searchWrap.className = 'annot-search-wrap';
    const searchInp = document.createElement('input');
    searchInp.className = 'annot-search';
    searchInp.type = 'search';
    searchInp.placeholder = '搜索文字内容或对象 ID…';
    searchInp.value = objSearch;
    searchInp.addEventListener('input', (e) => {
      objSearch = e.target.value;
      renderDrawer();
      const cur = body.querySelector('.annot-search');
      if (cur) { cur.focus(); cur.setSelectionRange(cur.value.length, cur.value.length); }
    });
    searchWrap.appendChild(searchInp);
    body.appendChild(searchWrap);

    const filtersWrap = document.createElement('div');
    filtersWrap.className = 'annot-filters';
    body.appendChild(filtersWrap);

    const listWrap = document.createElement('div');
    listWrap.innerHTML = '<div style="padding:20px 10px;text-align:center;color:#94a3b8;font-size:12px;">正在读取页面对象…</div>';
    body.appendChild(listWrap);

    if (editor.getPageObjects) {
      editor.getPageObjects(objPageIndex).then((allObjs) => {
        if (seq !== drawerRenderSeq) return;
        $('drawerTitle').textContent = `文件对象（${allObjs.length}）`;

        const typeDefs = [
          { key: 'all', label: '全部' },
          { key: 'text', label: '文字' },
          { key: 'image', label: '图片' },
          { key: 'path', label: '图形' },
        ];
        filtersWrap.innerHTML = '';
        for (const td of typeDefs) {
          const cnt = td.key === 'all' ? allObjs.length : allObjs.filter((o) => o.type === td.key).length;
          if (td.key !== 'all' && cnt === 0) continue;
          const chip = document.createElement('button');
          chip.className = 'filter-chip' + (objFilter === td.key ? ' active' : '');
          chip.innerHTML = `<span>${td.label}</span><span class="chip-cnt">${cnt}</span>`;
          chip.addEventListener('click', () => { objFilter = td.key; renderDrawer(); });
          filtersWrap.appendChild(chip);
        }

        const q = objSearch.trim().toLowerCase();
        const visible = allObjs.filter((o) => {
          if (objFilter !== 'all' && o.type !== objFilter) return false;
          if (!q) return true;
          const hay = `${o.id} ${o.type} ${o.textPreview || ''}`.toLowerCase();
          return hay.includes(q);
        });

        listWrap.innerHTML = '';
        if (!visible.length) {
          listWrap.innerHTML = `<div style="padding:26px 10px;text-align:center;color:#94a3b8;font-size:12px;">${q ? '未找到匹配的文件对象' : '当前页暂无可展示的图元对象'}</div>`;
          return;
        }

        const typeLabelMap = { text: '文字', image: '图片', path: '图形' };
        const canDel = editor.isEditable && editor.isEditable();
        for (const o of visible) {
          const key = `${o.pageIndex}:${o.id}`;
          const card = document.createElement('div');
          card.className = 'obj-card' + (activeObjKey === key ? ' active' : '');
          const title =
            o.type === 'text'
              ? (o.textPreview || `文字段落 #${o.id}`)
              : `${typeLabelMap[o.type] || '对象'} #${o.id}`;
          const sub =
            o.type === 'text'
              ? `${o.lineCount || 1} 行 · ${o.box.w.toFixed(1)}×${o.box.h.toFixed(1)} mm`
              : `#${o.id} · ${o.box.w.toFixed(1)}×${o.box.h.toFixed(1)} mm`;
          card.innerHTML =
            `<span class="obj-badge ${o.type}">${o.type === 'text' ? '段落' : (typeLabelMap[o.type] || o.type)}</span>` +
            `<div class="obj-info">` +
              `<div class="obj-title" title="${title.replace(/"/g, '&quot;')}">${title}</div>` +
              `<div class="obj-sub">${sub}</div>` +
            `</div>` +
            (canDel ? `<button type="button" class="obj-del" title="删除此对象"><span class="icon sm icon-trash"></span></button>` : '');
          card.addEventListener('click', (ev) => {
            if (ev.target.closest('.obj-del')) return;
            activeObjKey = key;
            listWrap.querySelectorAll('.obj-card').forEach((c) => c.classList.toggle('active', c === card));
            editor.focusObjectById(o.pageIndex, o.id);
          });
          const delBtn = card.querySelector('.obj-del');
          if (delBtn) {
            delBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              editor.deleteObjectById(o.pageIndex, o.id, o.ids);
            });
          }
          listWrap.appendChild(card);
        }
      });
    }
  } else if (ctx.drawerMode === 'annot') {
    thumbRenderedOfd = null;
    thumbRenderedCount = -1;
    // 水印、页眉页脚、页码不显示在批注列表里，由各自下拉菜单统一管理
    const isHiddenAnnot = (a) => a.category === 'watermark' || a.category === 'header-footer' || a.category === 'page-number';
    const allAnnots = (editor.getAnnotations ? editor.getAnnotations() : []).filter((a) => !isHiddenAnnot(a));
    $('drawerTitle').textContent = `批注列表（${allAnnots.length}）`;

    // 搜索框
    const searchWrap = document.createElement('div');
    searchWrap.className = 'annot-search-wrap';
    const searchInp = document.createElement('input');
    searchInp.className = 'annot-search';
    searchInp.type = 'search';
    searchInp.placeholder = '搜索批注内容、类型或创建人…';
    searchInp.value = annotSearch;
    searchInp.addEventListener('input', (e) => {
      annotSearch = e.target.value;
      renderDrawer();
      const cur = body.querySelector('.annot-search');
      if (cur) { cur.focus(); cur.setSelectionRange(cur.value.length, cur.value.length); }
    });
    searchWrap.appendChild(searchInp);
    body.appendChild(searchWrap);

    // 分类筛选胶囊（去重，避免重复出现「全部」）
    const filtersWrap = document.createElement('div');
    filtersWrap.className = 'annot-filters';
    const rawCats = OFDEditor.ANNOT_CATEGORIES || [];
    const hasAll = rawCats.some((c) => c.key === 'all');
    const cats = hasAll ? rawCats : [{ key: 'all', label: '全部' }, ...rawCats];
    for (const cat of cats) {
      const cnt = cat.key === 'all' ? allAnnots.length : allAnnots.filter((a) => a.category === cat.key).length;
      if (cat.key !== 'all' && cnt === 0) continue;
      const chip = document.createElement('button');
      chip.className = 'filter-chip' + (annotFilter === cat.key ? ' active' : '');
      chip.innerHTML = `<span>${cat.label}</span><span class="chip-cnt">${cnt}</span>`;
      chip.addEventListener('click', () => { annotFilter = cat.key; renderDrawer(); });
      filtersWrap.appendChild(chip);
    }
    body.appendChild(filtersWrap);

    const q = annotSearch.trim().toLowerCase();
    const visible = allAnnots.filter((a) => {
      if (annotFilter !== 'all' && a.category !== annotFilter) return false;
      if (!q) return true;
      const hay = `${a.categoryLabel || ''} ${a.subtypeLabel || ''} ${a.remark || ''} ${a.creator || ''}`.toLowerCase();
      return hay.includes(q);
    });

    const listWrap = document.createElement('div');
    if (!visible.length) {
      listWrap.innerHTML = `<div style="padding:26px 10px;text-align:center;color:#94a3b8;font-size:12px;line-height:1.7;">${q ? '未找到匹配的批注' : '暂无批注，可在顶部「批注」选项卡中添加。'}</div>`;
    } else {
      for (const a of visible) {
        const key = `${a.pageIndex}:${a.id}`;
        const card = document.createElement('div');
        card.className = 'annot-card' + (activeAnnotKey === key ? ' active' : '');
        const st = a.badgeStyle || { bg: '#eff6ff', border: '#93c5fd', text: '#1d4ed8' };
        const shortDate = (a.lastModDate || '').replace(/^(\d{4}-\d{2}-\d{2})[T\s](\d{2}:\d{2}).*$/, '$1 $2');
        card.innerHTML =
          `<div class="annot-card-head">` +
            `<span class="annot-badge" style="background:${st.bg};border-color:${st.border};color:${st.text};">${a.subtypeLabel || a.categoryLabel}</span>` +
            `<span class="annot-head-right">` +
              `<span class="annot-page-tag">第 ${a.pageIndex + 1} 页</span>` +
              `<button class="annot-del" title="删除此批注"><span class="icon sm icon-trash"></span></button>` +
            `</span>` +
          `</div>` +
          (a.remark ? `<div class="annot-remark">${a.remark}</div>` : '') +
          `<div class="annot-meta">` +
            `<span>${a.creator || a.categoryLabel}</span>` +
            `<span>${shortDate || '标准批注'}</span>` +
          `</div>`;
        card.addEventListener('click', (ev) => {
          if (ev.target.closest('.annot-del')) return;
          activeAnnotKey = key;
          listWrap.querySelectorAll('.annot-card').forEach((c) => c.classList.toggle('active', c === card));
          editor.focusAnnotation(a.pageIndex, a.boundary, a.rects);
        });
        card.querySelector('.annot-del').addEventListener('click', (ev) => {
          ev.stopPropagation();
          editor.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
        });
        listWrap.appendChild(card);
      }
    }
    body.appendChild(listWrap);
  } else if (ctx.drawerMode === 'info') {
    thumbRenderedOfd = null;
    thumbRenderedCount = -1;
    $('drawerTitle').textContent = '文档信息与归档';
    const info = editor.ofd ? OFD.getDocumentInfo(editor.ofd) : {};
    const canEditMeta = ctx.curState.loaded && !ctx.curState.lockedBySignature && !ctx.curState.readOnly;
    body.innerHTML =
      `<div class="info-block">` +
        `<div class="info-block-title"><span>基本概览</span></div>` +
        `<div class="info-kv">` +
          `<div><b>文件名：</b>${ctx.currentFileName}</div>` +
          `<div><b>总页数：</b>${ctx.curState.pageCount || 0} 页</div>` +
          `<div><b>已统计字数：</b>${ctx.curState.totalChars || 0} 字</div>` +
          `<div><b>签章状态：</b>${ctx.curState.lockedBySignature ? `含 ${ctx.curState.signatureCount} 个签章（锁定）` : ctx.curState.signaturesStripped ? '已剥离签章（未签章副本）' : '无签章'}</div>` +
          `<div><b>创建工具：</b>${info.creator || '—'}</div>` +
        `</div>` +
      `</div>` +
      `<div class="info-block" id="metaBlock">` +
        `<div class="info-block-title"><span>文档元数据属性</span><button type="button" class="btn primary" id="btnSaveMeta" ${canEditMeta ? '' : 'disabled'} style="height:22px;padding:0 8px;font-size:11px;">保存属性</button></div>` +
        `<div class="info-field"><label>标题</label><input type="text" id="metaTitle" placeholder="文档标题" ${canEditMeta ? '' : 'disabled'}></div>` +
        `<div class="info-field"><label>作者</label><input type="text" id="metaAuthor" placeholder="作者 / 单位" ${canEditMeta ? '' : 'disabled'}></div>` +
        `<div class="info-field"><label>主题</label><input type="text" id="metaSubject" placeholder="主题说明" ${canEditMeta ? '' : 'disabled'}></div>` +
        `<div class="info-field"><label>关键词（逗号分隔）</label><input type="text" id="metaKeywords" placeholder="例如：OFD, 公文, 归档" ${canEditMeta ? '' : 'disabled'}></div>` +
        `<div class="info-field" style="margin-bottom:0;"><label>摘要</label><textarea id="metaAbstract" rows="2" placeholder="文档内容摘要…" ${canEditMeta ? '' : 'disabled'}></textarea></div>` +
      `</div>` +
      `<div class="info-block" id="complianceBlock">` +
        `<div class="info-block-title"><span>OFD-A 归档合规检测</span><span id="complianceSummary" style="font-size:11px;color:#64748b;">检测中…</span></div>` +
        `<div id="complianceList" style="font-size:11.5px;color:#94a3b8;">正在检查 GB/T 42133 指标…</div>` +
        `<div style="margin-top:9px;display:flex;justify-content:flex-end;">` +
          `<button type="button" class="btn" id="btnExportArchiveFromInfo" style="height:26px;font-size:11.5px;">导出归档包 (.zip)</button>` +
        `</div>` +
      `</div>`;

    if (editor.getDocumentMetadata) {
      editor.getDocumentMetadata().then((m) => {
        if (seq !== drawerRenderSeq || !m) return;
        if ($('metaTitle')) $('metaTitle').value = m.title || '';
        if ($('metaAuthor')) $('metaAuthor').value = m.author || '';
        if ($('metaSubject')) $('metaSubject').value = m.subject || '';
        if ($('metaKeywords')) $('metaKeywords').value = Array.isArray(m.keywords) ? m.keywords.join(', ') : (m.keywords || '');
        if ($('metaAbstract')) $('metaAbstract').value = m.abstract || '';
      });
    }
    if ($('btnSaveMeta')) {
      $('btnSaveMeta').addEventListener('click', async () => {
        await editor.updateDocumentMetadata({
          title: $('metaTitle').value.trim(),
          author: $('metaAuthor').value.trim(),
          subject: $('metaSubject').value.trim(),
          keywords: $('metaKeywords').value.trim(),
          abstract: $('metaAbstract').value.trim(),
        });
      });
    }
    if (editor.checkArchiveCompliance) {
      editor.checkArchiveCompliance().then((rep) => {
        if (seq !== drawerRenderSeq || !rep) return;
        if ($('complianceSummary')) {
          $('complianceSummary').textContent = `${rep.passCount} / ${rep.totalCount} 通过`;
          $('complianceSummary').style.color = rep.passCount === rep.totalCount ? '#15803d' : '#b45309';
        }
        const listEl = $('complianceList');
        if (!listEl) return;
        listEl.innerHTML = '';
        for (const it of rep.items || []) {
          const row = document.createElement('div');
          row.className = 'compliance-item';
          row.innerHTML =
            `<span class="compliance-dot ${it.pass ? 'pass' : 'warn'}">${it.pass ? '✓' : '!'}</span>` +
            `<div style="flex:1;min-width:0;">` +
              `<div style="color:#1e293b;font-weight:500;">${it.name}</div>` +
              `<div style="color:#64748b;font-size:11px;">${it.detail || ''}</div>` +
            `</div>`;
          listEl.appendChild(row);
        }
      });
    }
    if ($('btnExportArchiveFromInfo')) {
      $('btnExportArchiveFromInfo').addEventListener('click', () => triggerExportArchive());
    }
  } else if (ctx.drawerMode === 'ai') {
    thumbRenderedOfd = null;
    thumbRenderedCount = -1;
    $('drawerTitle').textContent = 'AI 公文助手';
    aiPanel.renderAiDrawer(body);
  }
}

const editor = OFDEditor.create($('editorMount'), {
  width: 794,
  paragraphMode: true,
  showMargins: true,
  showCornerMarks: false,
  onGutterRefClick(ref) { aiPanel.insertAiRefTag(ref); },
  onNotice(msg, level) { setStatus(msg, level); },
  async onAiExport(format) {
    if (format === 'pdf') await fileIo.triggerExportPdf();
    else if (format === 'archive') await fileIo.triggerExportArchive();
    else if (format === 'print') await fileIo.triggerPrintDocument();
    else await fileIo.triggerExportOfd();
  },
  onAiViewOption(opts) {
    if (!opts) return;
    if (opts.showRuler != null) {
      const show = Boolean(opts.showRuler);
      $('rulerBar').classList.toggle('hidden', !show);
      $('btnToggleRuler').classList.toggle('active', show);
      if (show) requestAnimationFrame(syncRulerPosition);
    }
    if (opts.drawer != null) {
      ctx.drawerMode = opts.drawer === 'none' ? null : opts.drawer;
      renderDrawer();
    }
  },
  onPrompt(opts) {
    return new Promise((resolve) => {
      openUiInputModal({
        ...opts,
        onConfirm: (val) => resolve(val),
        onCancel: () => resolve(null),
      });
    });
  },
  onStateChange(st) {
    ctx.curState = st;
    document.body.dataset.activePageIndex = String(st.pageIndex || 0);
    const docMutable = st.loaded && !st.lockedBySignature && !st.readOnly;
    const canEditBody = docMutable && st.mode === 'edit';
    const canAnnotate = docMutable && st.mode === 'annotate';

    // 当程序内部（如 AI 指令）将编辑器切回 edit 模式时，同步顶部 Tab 高亮与工具栏
    if (st.mode === 'edit') {
      const activeTab = document.querySelector('#ribbonTabs .tab.active');
      if (activeTab && activeTab.dataset.tab !== 'edit') {
        document.querySelectorAll('#ribbonTabs .tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === 'edit'));
        document.querySelectorAll('.ribbon-group').forEach((g) => g.classList.toggle('active', g.dataset.group === 'edit'));
      }
    }

    $('btnExport').disabled = !st.loaded;
    if ($('btnSave')) $('btnSave').disabled = !st.loaded;
    if ($('btnPrint')) $('btnPrint').disabled = !st.loaded;
    $('btnUndo').disabled = !st.canUndo;
    $('btnRedo').disabled = !st.canRedo;
    $('btnAddText').disabled = !canEditBody;
    $('btnAddText').classList.toggle('active', canEditBody && Boolean(st.placingTextBox));
    $('btnAddImg').disabled = !canEditBody;
    if ($('btnHeaderFooterMenu')) $('btnHeaderFooterMenu').disabled = !canEditBody;
    if ($('btnPageNumMenu')) $('btnPageNumMenu').disabled = !canEditBody;
    $('btnAddPage').disabled = !docMutable;
    $('btnDelPage').disabled = !docMutable || st.pageCount <= 1;
    $('btnPageUp').disabled = !docMutable || st.pageIndex <= 0;
    $('btnPageDown').disabled = !docMutable || st.pageIndex >= st.pageCount - 1;
    if ($('btnRotateLeft')) $('btnRotateLeft').disabled = !docMutable;
    if ($('btnRotateRight')) $('btnRotateRight').disabled = !docMutable;
    $('btnPrevPage').disabled = !st.loaded || st.pageIndex <= 0;
    $('btnNextPage').disabled = !st.loaded || st.pageIndex >= st.pageCount - 1;

    const visibleAnnotCount = (editor.getAnnotations ? editor.getAnnotations() : []).filter(
      (a) => a.category !== 'watermark' && a.category !== 'header-footer' && a.category !== 'page-number',
    ).length;
    $('annotCountBadge').textContent = String(visibleAnnotCount);
    const toolMap = {
      select: 'toolSelect', highlight: 'toolHighlight', underline: 'toolUnderline',
      strikeout: 'toolStrikeout', pen: 'toolPen', rectangle: 'toolRectAnnot', note: 'toolNote',
    };
    for (const [k, btnId] of Object.entries(toolMap)) {
      const b = $(btnId);
      if (!b) continue;
      b.disabled = !canAnnotate;
      b.classList.toggle('active', canAnnotate && (st.activeTool || 'select') === k);
    }
    $('btnWatermarkMenu').disabled = !canAnnotate;

    if ($('readOnlyLabel')) $('readOnlyLabel').textContent = st.readOnly ? '进入编辑' : '进入只读';
    $('btnToggleReadOnly').classList.toggle('active', st.readOnly);
    $('btnToggleMargins').classList.toggle('active', st.showMargins);
    $('btnToggleLineNumbers').classList.toggle('active', Boolean(st.showLineNumbers));
    $('btnToggleParaNumbers').classList.toggle('active', Boolean(st.showParagraphNumbers));

    $('statPages').textContent = st.loaded ? `第 ${st.pageIndex + 1} / ${st.pageCount} 页` : '0 页';
    $('statChars').textContent = `${st.totalChars || 0} 字`;
    $('statSave').textContent = st.dirty ? '未保存' : '未修改';
    $('statFormat').textContent = st.signaturesStripped ? 'OFD（未签章副本）' : 'OFD';
    $('statMode').textContent = st.lockedBySignature
      ? '签章保护只读'
      : st.readOnly
        ? '只读浏览'
        : st.mode === 'annotate'
          ? (['select', 'highlight', 'underline', 'strikeout'].includes(st.activeTool || 'select')
              ? '批注模式（禁止改字）· 划选任意文字即可批注'
              : `批注绘制中（${st.activeTool}）· 禁止编辑正文`)
          : st.mode === 'view'
            ? '页面/视图模式 · 切回「编辑」可修改正文'
            : st.placingTextBox
              ? '放置文本框模式 · 点击文档任意位置创建文本框（Enter 手动换行，Esc 取消）'
              : '编辑模式 · 单击任意文字原地修改（选中部分文字可局部改色/换字体）';
    $('zoomLabel').textContent = Math.round((st.zoom || 1) * 100) + '%';
    requestAnimationFrame(syncRulerPosition);

    const banner = $('sigBanner');
    if (st.lockedBySignature) {
      $('sigBannerText').textContent = `检测到文档包含 ${st.signatureCount} 个数字签章，当前为只读保护模式；如需编辑，可剥离签章并另存为未签章副本。`;
      banner.classList.add('show');
    } else {
      banner.classList.remove('show');
    }
    if (ctx.drawerMode === 'nav' && thumbRenderedOfd === editor.ofd && thumbRenderedCount === (st.pageCount || 0)) {
      syncActiveThumbnail();
    } else if (ctx.drawerMode && ctx.drawerMode !== 'ai') {
      renderDrawer();
    }
  },
  onSelectionChange(sel) {
    curSelState = sel;
    $('btnDeleteObj').disabled = (sel.mode !== 'selected' && sel.mode !== 'editing-text') || !editor.isEditable();
    if (sel.mode === 'editing-text') {
      $('btnBold').classList.toggle('active', Boolean(sel.bold));
      $('btnItalic').classList.toggle('active', Boolean(sel.italic));
      $('btnAlignLeft').classList.toggle('active', (sel.align || 'left') === 'left');
      $('btnAlignCenter').classList.toggle('active', sel.align === 'center');
      $('btnAlignRight').classList.toggle('active', sel.align === 'right');
      if ($('btnFirstLineIndent')) $('btnFirstLineIndent').classList.toggle('active', Boolean(sel.firstLineIndent));
      $('colorInput').value = sel.color || '#000000';
      if (sel.fontName) {
        const fn = String(sel.fontName).toLowerCase();
        for (const opt of $('fontSelect').options) {
          const ov = opt.value.toLowerCase();
          const ot = opt.textContent.toLowerCase();
          if (fn.includes(ov) || ot.includes(fn) || (/楷体|kaiti/.test(fn) && ov === 'kaiti') || (/黑体|simhei/.test(fn) && ov === 'simhei') || (/仿宋|fangsong/.test(fn) && ov === 'fangsong') || (/雅黑|yahei/.test(fn) && ov === 'microsoft yahei') || (/宋体|simsun/.test(fn) && ov === 'simsun')) {
            $('fontSelect').value = opt.value;
            syncUiSelect($('fontSelect'));
            break;
          }
        }
      }
      if (sel.size) {
        let bestOpt = $('sizeSelect').options[0], bestDiff = Infinity;
        for (const opt of $('sizeSelect').options) {
          const diff = Math.abs(parseFloat(opt.value) - sel.size);
          if (diff < bestDiff) { bestDiff = diff; bestOpt = opt; }
        }
        if (bestOpt) {
          $('sizeSelect').value = bestOpt.value;
          syncUiSelect($('sizeSelect'));
        }
      }
      if (sel.lineHeight) {
        curLineHeightVal = Number(sel.lineHeight) || 1.5;
      }
      if (sel.firstLineIndentChars != null) {
        curIndentCharsVal = Number(sel.firstLineIndentChars) || 0;
      }
    } else {
      $('btnBold').classList.remove('active');
      $('btnItalic').classList.remove('active');
      $('btnAlignLeft').classList.remove('active');
      $('btnAlignCenter').classList.remove('active');
      $('btnAlignRight').classList.remove('active');
      if ($('btnFirstLineIndent')) $('btnFirstLineIndent').classList.remove('active');
    }
  },
});


ctx.editor = editor;
aiPanel = initAiPanel(ctx);
modals = initModals(ctx);
ctx.closeWmMenu = modals.closeWmMenu;
ctx.closeHfMenu = modals.closeHfMenu;
ctx.closePnMenu = modals.closePnMenu;
fileIo = initFileIo(ctx);
ctx.closeFileMenus = fileIo.closeFileMenus;

$('ribbonTabs').addEventListener('click', async (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  const tab = btn.dataset.tab;
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === btn));
  document.querySelectorAll('.ribbon-group').forEach((g) => g.classList.toggle('active', g.dataset.group === tab));
  if (tab === 'edit') await editor.setMode('edit');
  else if (tab === 'annotate') await editor.setMode('annotate');
  else await editor.setMode('view');
});

$('railNavBtn').addEventListener('click', () => { ctx.drawerMode = ctx.drawerMode === 'nav' ? null : 'nav'; renderDrawer(); });
$('railObjBtn').addEventListener('click', () => {
  objPageIndex = ctx.curState.pageIndex || 0;
  ctx.drawerMode = ctx.drawerMode === 'objects' ? null : 'objects';
  renderDrawer();
});
$('railAnnotBtn').addEventListener('click', () => { ctx.drawerMode = ctx.drawerMode === 'annot' ? null : 'annot'; renderDrawer(); });
$('railInfoBtn').addEventListener('click', () => { ctx.drawerMode = ctx.drawerMode === 'info' ? null : 'info'; renderDrawer(); });
if ($('railAiBtn')) $('railAiBtn').addEventListener('click', () => { ctx.drawerMode = ctx.drawerMode === 'ai' ? null : 'ai'; renderDrawer(); });
$('btnOpenAnnotPanel').addEventListener('click', () => { ctx.drawerMode = 'annot'; renderDrawer(); });
$('btnToggleNav').addEventListener('click', () => { ctx.drawerMode = ctx.drawerMode === 'nav' ? null : 'nav'; renderDrawer(); });
$('btnCloseDrawer').addEventListener('click', () => { ctx.drawerMode = null; renderDrawer(); });

// 各批注工具独立记忆颜色 + 点击文字左侧三角图标弹出对应颜色选择面板
const annotToolColors = {
  highlight: '#ffdd00',
  underline: '#16a34a',
  strikeout: '#dc2626',
  pen: '#1e293b',
  rectangle: '#dc2626',
  note: '#eab308',
};
const annotToolLabels = {
  highlight: '高亮颜色',
  underline: '下划线颜色',
  strikeout: '删除线颜色',
  pen: '自由画笔颜色',
  rectangle: '矩形批注颜色',
  note: '便签颜色',
};
const annotBtnIds = {
  highlight: 'toolHighlight',
  underline: 'toolUnderline',
  strikeout: 'toolStrikeout',
  pen: 'toolPen',
  rectangle: 'toolRectAnnot',
  note: 'toolNote',
};
const ANNOT_SWATCHES = [
  '#ffdd00', '#fde047', '#f97316', '#dc2626', '#ec4899', '#9333ea',
  '#2563eb', '#0ea5e9', '#16a34a', '#22c55e', '#eab308', '#1e293b',
];

const annotColorPop = document.createElement('div');
annotColorPop.className = 'annot-color-popover';
annotColorPop.innerHTML =
  '<div class="annot-color-pop-title"><span id="annotPopTitle">选择颜色</span><span id="annotPopHex" style="font-weight:400;color:#94a3b8;font-size:11px;"></span></div>' +
  '<div class="annot-color-grid" id="annotPopGrid">' +
    ANNOT_SWATCHES.map((c) => `<button type="button" class="annot-swatch" data-color="${c}" style="background:${c};" title="${c}"></button>`).join('') +
  '</div>' +
  '<label class="annot-color-custom">' +
    '<span>自定义颜色</span>' +
    '<input type="color" id="annotPopCustom" value="#ffdd00">' +
  '</label>';
document.body.appendChild(annotColorPop);

let activeColorPopTool = null;
function closeAnnotColorPop() {
  annotColorPop.classList.remove('open');
  activeColorPopTool = null;
}
annotColorPop.addEventListener('click', (ev) => ev.stopPropagation());
document.addEventListener('click', closeAnnotColorPop);

function applyAnnotToolColor(toolKey, color) {
  annotToolColors[toolKey] = color;
  const btn = $(annotBtnIds[toolKey]);
  if (btn) {
    const bar = btn.querySelector('.annot-color-bar');
    if (bar) bar.style.background = color;
  }
  editor.setTool(toolKey, color);
}

function openAnnotColorPop(toolKey, anchorBtn) {
  const wasSame = activeColorPopTool === toolKey && annotColorPop.classList.contains('open');
  closeAllUiSelects();
  modals.closeWmMenu();
  closeAnnotColorPop();
  if (wasSame) return;

  activeColorPopTool = toolKey;
  const curColor = (annotToolColors[toolKey] || '#ffdd00').toLowerCase();
  $('annotPopTitle').textContent = annotToolLabels[toolKey] || '选择颜色';
  $('annotPopHex').textContent = curColor.toUpperCase();
  $('annotPopCustom').value = curColor;
  annotColorPop.querySelectorAll('.annot-swatch').forEach((s) => {
    s.classList.toggle('active', s.dataset.color.toLowerCase() === curColor);
  });

  const r = anchorBtn.getBoundingClientRect();
  annotColorPop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 208)) + 'px';
  annotColorPop.style.top = (r.bottom + 5) + 'px';
  annotColorPop.classList.add('open');
}

$('annotPopGrid').addEventListener('click', (ev) => {
  const sw = ev.target.closest('.annot-swatch');
  if (!sw || !activeColorPopTool) return;
  applyAnnotToolColor(activeColorPopTool, sw.dataset.color);
  closeAnnotColorPop();
});
$('annotPopCustom').addEventListener('input', (ev) => {
  if (!activeColorPopTool) return;
  const c = ev.target.value;
  $('annotPopHex').textContent = c.toUpperCase();
  annotColorPop.querySelectorAll('.annot-swatch').forEach((s) => s.classList.remove('active'));
  applyAnnotToolColor(activeColorPopTool, c);
});

$('toolSelect').addEventListener('click', () => { closeAnnotColorPop(); editor.setTool('select'); });
for (const [toolKey, btnId] of Object.entries(annotBtnIds)) {
  const btn = $(btnId);
  if (!btn) continue;
  btn.addEventListener('click', (ev) => {
    const caret = ev.target.closest('.annot-caret');
    if (caret) {
      ev.stopPropagation();
      openAnnotColorPop(toolKey, btn);
      return;
    }
    closeAnnotColorPop();
    editor.setTool(toolKey, annotToolColors[toolKey]);
  });
}

$('btnToggleRuler').addEventListener('click', () => {
  $('rulerBar').classList.toggle('hidden');
  $('btnToggleRuler').classList.toggle('active', !$('rulerBar').classList.contains('hidden'));
  requestAnimationFrame(syncRulerPosition);
});
$('scrollArea').addEventListener('scroll', syncRulerPosition, { passive: true });
window.addEventListener('resize', syncRulerPosition);
$('btnToggleMargins').addEventListener('click', () => editor.setShowMargins(!ctx.curState.showMargins));
$('btnToggleLineNumbers').addEventListener('click', () => editor.setShowLineNumbers(!ctx.curState.showLineNumbers));
$('btnToggleParaNumbers').addEventListener('click', () => editor.setShowParagraphNumbers(!ctx.curState.showParagraphNumbers));
$('btnToggleReadOnly').addEventListener('click', () => editor.setReadOnly(!ctx.curState.readOnly));


// ==================== 查找与替换（Ctrl+F / Ctrl+H） ====================
let findMatchCase = false;
function updateFindCounter(res) {
  $('findCount').textContent = `${res.current || 0} / ${res.total || 0}`;
}
async function runFind() {
  const q = $('findInput').value;
  const res = await editor.findText(q, { matchCase: findMatchCase });
  updateFindCounter(res);
}
function openFindBar(focusReplace = false) {
  $('findReplaceBar').classList.add('open');
  setTimeout(() => {
    if (focusReplace) $('replaceInput').focus();
    else { $('findInput').focus(); $('findInput').select(); }
  }, 10);
  if ($('findInput').value) runFind();
}
function closeFindBar() {
  $('findReplaceBar').classList.remove('open');
  editor.clearFindHighlights();
  $('findCount').textContent = '0 / 0';
}

$('btnFindReplace').addEventListener('click', () => {
  if ($('findReplaceBar').classList.contains('open')) closeFindBar();
  else openFindBar(false);
});
$('findCloseBtn').addEventListener('click', closeFindBar);
$('findInput').addEventListener('input', runFind);
$('findInput').addEventListener('keydown', async (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    updateFindCounter(ev.shiftKey ? await editor.prevFindMatch() : await editor.nextFindMatch());
  } else if (ev.key === 'Escape') {
    closeFindBar();
  }
});
$('replaceInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') closeFindBar();
});
$('findCaseBtn').addEventListener('click', () => {
  findMatchCase = !findMatchCase;
  $('findCaseBtn').classList.toggle('active', findMatchCase);
  runFind();
});
$('findPrevBtn').addEventListener('click', async () => updateFindCounter(await editor.prevFindMatch()));
$('findNextBtn').addEventListener('click', async () => updateFindCounter(await editor.nextFindMatch()));
$('btnReplaceOne').addEventListener('click', async () => {
  const res = await editor.replaceCurrentMatch($('replaceInput').value);
  updateFindCounter(res);
});
$('btnReplaceAll').addEventListener('click', async () => {
  await editor.replaceAllMatches($('findInput').value, $('replaceInput').value, { matchCase: findMatchCase });
  $('findCount').textContent = '0 / 0';
});

document.addEventListener('keydown', (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
    const k = ev.key.toLowerCase();
    if (k === 'f') {
      ev.preventDefault();
      openFindBar(false);
    } else if (k === 'h') {
      ev.preventDefault();
      openFindBar(true);
    } else if (k === 'p') {
      ev.preventDefault();
      fileIo.triggerPrintDocument();
    } else if (k === 's') {
      ev.preventDefault();
      if (ctx.curState && ctx.curState.loaded) fileIo.triggerSaveDocument();
    }
  }
});

function bindStyleBtn(el, fn) { el.addEventListener('mousedown', (e) => { e.preventDefault(); fn(); }); }
bindStyleBtn($('btnBold'), () => editor.setTextStyle({ bold: !curSelState.bold }));
bindStyleBtn($('btnItalic'), () => editor.setTextStyle({ italic: !curSelState.italic }));
bindStyleBtn($('btnSizeUp'), () => editor.setTextStyle({ size: Math.min(18, (curSelState.size || 4.2) + 0.6) }));
bindStyleBtn($('btnSizeDown'), () => editor.setTextStyle({ size: Math.max(2.0, (curSelState.size || 4.2) - 0.6) }));
bindStyleBtn($('btnAlignLeft'), () => editor.setTextStyle({ align: 'left' }));
bindStyleBtn($('btnAlignCenter'), () => editor.setTextStyle({ align: 'center' }));
bindStyleBtn($('btnAlignRight'), () => editor.setTextStyle({ align: 'right' }));

// ==================== 首行缩进下拉（预设字符 + 自定义字符） & 行高下拉（预设倍距 + 自定义行高） ====================
let curIndentCharsVal = 0;
let lastNonZeroIndent = 2;
let curLineHeightVal = 1.5;

const indentMenu = document.createElement('div');
indentMenu.id = 'indentDropdownMenu';
indentMenu.className = 'ui-select-menu';
indentMenu.style.minWidth = '166px';
document.body.appendChild(indentMenu);
indentMenu.addEventListener('click', (ev) => ev.stopPropagation());

const lhMenu = document.createElement('div');
lhMenu.id = 'lhDropdownMenu';
lhMenu.className = 'ui-select-menu';
lhMenu.style.minWidth = '166px';
document.body.appendChild(lhMenu);
lhMenu.addEventListener('click', (ev) => ev.stopPropagation());

function closeParaMenus() {
  indentMenu.classList.remove('open');
  lhMenu.classList.remove('open');
}
document.addEventListener('click', closeParaMenus);

function openIndentMenu() {
  const wasOpen = indentMenu.classList.contains('open');
  closeAllUiSelects();
  fileIo.closeFileMenus();
  closeParaMenus();
  if (wasOpen) return;

  indentMenu.innerHTML = '';
  const presets = [
    { val: 0, label: '无缩进 (0 字符)' },
    { val: 1, label: '1 字符' },
    { val: 2, label: '2 字符' },
    { val: 3, label: '3 字符' },
    { val: 4, label: '4 字符' },
  ];
  for (const p of presets) {
    const active = Math.abs(curIndentCharsVal - p.val) < 0.25;
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'ui-select-opt' + (active ? ' active' : '');
    opt.innerHTML = `<span>${p.label}</span>${active ? '<span class="opt-check">✓</span>' : ''}`;
    opt.addEventListener('mousedown', (e) => e.preventDefault());
    opt.addEventListener('click', () => {
      curIndentCharsVal = p.val;
      if (p.val > 0) lastNonZeroIndent = p.val;
      editor.setTextStyle({ firstLineIndentChars: p.val });
      closeParaMenus();
    });
    indentMenu.appendChild(opt);
  }

  const customRow = document.createElement('div');
  customRow.className = 'ui-select-custom';
  customRow.innerHTML =
    `<input type="number" id="customIndentInput" min="0" max="20" step="0.5" value="${curIndentCharsVal > 0 ? curIndentCharsVal : 2}" placeholder="字符">` +
    `<span style="font-size:11.5px;color:#64748b;">字符</span>` +
    `<button type="button" class="btn primary" id="btnApplyCustomIndent" style="height:24px;padding:0 8px;font-size:11.5px;margin-left:auto;">应用</button>`;
  indentMenu.appendChild(customRow);

  const applyCustom = () => {
    const v = Math.max(0, Math.min(20, parseFloat($('customIndentInput').value) || 0));
    curIndentCharsVal = v;
    if (v > 0) lastNonZeroIndent = v;
    editor.setTextStyle({ firstLineIndentChars: v });
    closeParaMenus();
  };
  customRow.querySelector('#btnApplyCustomIndent').addEventListener('click', applyCustom);
  customRow.querySelector('#customIndentInput').addEventListener('keydown', (kev) => {
    if (kev.key === 'Enter') { kev.preventDefault(); applyCustom(); }
    else if (kev.key === 'Escape') closeParaMenus();
  });

  const r = $('btnFirstLineIndent').getBoundingClientRect();
  indentMenu.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
  indentMenu.style.top = (r.bottom + 5) + 'px';
  indentMenu.classList.add('open');
}

function openLineHeightMenu() {
  const wasOpen = lhMenu.classList.contains('open');
  closeAllUiSelects();
  fileIo.closeFileMenus();
  closeParaMenus();
  if (wasOpen) return;

  lhMenu.innerHTML = '';
  const presets = [1.0, 1.15, 1.3, 1.5, 1.75, 2.0, 2.5, 3.0];
  for (const v of presets) {
    const active = Math.abs(curLineHeightVal - v) < 0.06;
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'ui-select-opt' + (active ? ' active' : '');
    opt.innerHTML = `<span>${v} 倍行距</span>${active ? '<span class="opt-check">✓</span>' : ''}`;
    opt.addEventListener('mousedown', (e) => e.preventDefault());
    opt.addEventListener('click', () => {
      curLineHeightVal = v;
      editor.setTextStyle({ lineHeight: v });
      closeParaMenus();
    });
    lhMenu.appendChild(opt);
  }

  const customRow = document.createElement('div');
  customRow.className = 'ui-select-custom';
  customRow.innerHTML =
    `<input type="number" id="customLhInput" min="0.8" max="5" step="0.1" value="${curLineHeightVal.toFixed(2)}" placeholder="倍距">` +
    `<span style="font-size:11.5px;color:#64748b;">倍</span>` +
    `<button type="button" class="btn primary" id="btnApplyCustomLh" style="height:24px;padding:0 8px;font-size:11.5px;margin-left:auto;">应用</button>`;
  lhMenu.appendChild(customRow);

  const applyCustom = () => {
    const v = Math.max(0.8, Math.min(5, parseFloat($('customLhInput').value) || 1.5));
    curLineHeightVal = v;
    editor.setTextStyle({ lineHeight: v });
    closeParaMenus();
  };
  customRow.querySelector('#btnApplyCustomLh').addEventListener('click', applyCustom);
  customRow.querySelector('#customLhInput').addEventListener('keydown', (kev) => {
    if (kev.key === 'Enter') { kev.preventDefault(); applyCustom(); }
    else if (kev.key === 'Escape') closeParaMenus();
  });

  const r = $('btnLineHeight').getBoundingClientRect();
  lhMenu.style.left = Math.min(r.left, window.innerWidth - 180) + 'px';
  lhMenu.style.top = (r.bottom + 5) + 'px';
  lhMenu.classList.add('open');
}

$('btnFirstLineIndent').addEventListener('mousedown', (e) => e.preventDefault());
$('btnFirstLineIndent').addEventListener('click', (ev) => {
  ev.stopPropagation();
  if (ev.target.closest('#indentCaret')) {
    openIndentMenu();
    return;
  }
  const next = curSelState.firstLineIndent ? 0 : (lastNonZeroIndent || 2);
  curIndentCharsVal = next;
  editor.setTextStyle({ firstLineIndentChars: next });
  closeParaMenus();
});

$('btnLineHeight').addEventListener('mousedown', (e) => e.preventDefault());
$('btnLineHeight').addEventListener('click', (ev) => {
  ev.stopPropagation();
  openLineHeightMenu();
});

$('fontSelect').addEventListener('change', (e) => editor.setTextStyle({ fontName: e.target.value }));
$('sizeSelect').addEventListener('change', (e) => editor.setTextStyle({ size: parseFloat(e.target.value) }));
$('colorInput').addEventListener('input', (e) => editor.setTextStyle({ color: e.target.value }));

$('btnUndo').addEventListener('click', () => editor.undo());
$('btnRedo').addEventListener('click', () => editor.redo());
$('btnDeleteObj').addEventListener('click', () => editor.deleteSelected());

$('btnAddText').addEventListener('click', () => editor.startInsertTextMode({
  fontName: $('fontSelect').value, size: parseFloat($('sizeSelect').value), color: $('colorInput').value,
}));
$('btnAddImg').addEventListener('click', () => $('imgInput').click());
$('imgInput').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) editor.insertImage(f);
  e.target.value = '';
});
$('btnAddPage').addEventListener('click', () => editor.addBlankPage());
$('btnDelPage').addEventListener('click', () => editor.deleteCurrentPage());
$('btnPageUp').addEventListener('click', () => editor.moveCurrentPage(-1));
$('btnPageDown').addEventListener('click', () => editor.moveCurrentPage(1));
if ($('btnRotateLeft')) $('btnRotateLeft').addEventListener('click', () => editor.rotateCurrentPage(-90));
if ($('btnRotateRight')) $('btnRotateRight').addEventListener('click', () => editor.rotateCurrentPage(90));
$('btnPrevPage').addEventListener('click', () => editor.goToPage((ctx.curState.pageIndex || 0) - 1));
$('btnNextPage').addEventListener('click', () => editor.goToPage((ctx.curState.pageIndex || 0) + 1));
$('btnZoomOut').addEventListener('click', () => editor.setZoom((ctx.curState.zoom || 1) - 0.15));
$('btnZoomIn').addEventListener('click', () => editor.setZoom((ctx.curState.zoom || 1) + 0.15));

// 右下角缩放比例向上弹出下拉选项（适应页宽 / 适应整页 / 50%~200%）
const zoomMenu = document.createElement('div');
zoomMenu.id = 'zoomDropdownMenu';
zoomMenu.className = 'ui-select-menu';
zoomMenu.style.minWidth = '118px';
document.body.appendChild(zoomMenu);
zoomMenu.addEventListener('click', (ev) => ev.stopPropagation());
document.addEventListener('click', () => zoomMenu.classList.remove('open'));

const ZOOM_PRESETS = [
  { key: 'fit-width', label: '适应页宽' },
  { key: 'fit-page', label: '适应整页' },
  { key: 'sep' },
  { key: 0.5, label: '50%' },
  { key: 0.75, label: '75%' },
  { key: 1.0, label: '100%' },
  { key: 1.25, label: '125%' },
  { key: 1.5, label: '150%' },
  { key: 2.0, label: '200%' },
];

function computeFitZoom(mode) {
  const area = $('scrollArea');
  const stage =
    $('editorMount').querySelector(`.ofd-editor-page-stage[data-page-index="${ctx.curState.pageIndex || 0}"]`) ||
    $('editorMount').querySelector('.ofd-editor-page-stage');
  if (!area || !stage) return 1;
  const curZ = ctx.curState.zoom || 1;
  const baseW = (stage.offsetWidth || 794) / curZ;
  const baseH = (stage.offsetHeight || 1123) / curZ;
  const availW = Math.max(320, area.clientWidth - 56);
  const availH = Math.max(320, area.clientHeight - 48);
  if (mode === 'fit-page') return Math.max(0.5, Math.min(2.2, Math.min(availW / baseW, availH / baseH)));
  return Math.max(0.5, Math.min(2.2, availW / baseW));
}

$('btnZoomMenu').addEventListener('click', (ev) => {
  ev.stopPropagation();
  const wasOpen = zoomMenu.classList.contains('open');
  closeAllUiSelects();
  fileIo.closeFileMenus();
  zoomMenu.classList.remove('open');
  if (wasOpen) return;

  const curZ = ctx.curState.zoom || 1;
  zoomMenu.innerHTML = '';
  for (const item of ZOOM_PRESETS) {
    if (item.key === 'sep') {
      const sep = document.createElement('div');
      sep.style.cssText = 'height:1px;background:var(--border-soft);margin:4px 4px;';
      zoomMenu.appendChild(sep);
      continue;
    }
    const isNum = typeof item.key === 'number';
    const active = isNum && Math.abs(curZ - item.key) < 0.02;
    const opt = document.createElement('button');
    opt.type = 'button';
    opt.className = 'ui-select-opt' + (active ? ' active' : '');
    opt.innerHTML = `<span>${item.label}</span>${active ? '<span class="opt-check">✓</span>' : ''}`;
    opt.addEventListener('click', () => {
      zoomMenu.classList.remove('open');
      const nextZoom = isNum ? item.key : computeFitZoom(item.key);
      editor.setZoom(nextZoom);
    });
    zoomMenu.appendChild(opt);
  }

  zoomMenu.classList.add('open');
  const r = $('btnZoomMenu').getBoundingClientRect();
  const mh = zoomMenu.offsetHeight || 240;
  const mw = zoomMenu.offsetWidth || 118;
  zoomMenu.style.left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8)) + 'px';
  zoomMenu.style.top = Math.max(8, r.top - mh - 6) + 'px';
});

// 支持 URL ?file=... 参数指定初始 OFD 文件，否则加载默认样例
const params = new URLSearchParams(window.location.search);
const fileParam = params.get('file');
if (fileParam) {
  fileIo.loadSource(fileParam, decodeURIComponent(fileParam.split('/').pop() || 'document.ofd'));
} else {
  const initUrl = $('sampleSelect').value;
  fileIo.loadSource(initUrl, initUrl.split('/').pop());
}
ctx.closeParaMenus = closeParaMenus;
