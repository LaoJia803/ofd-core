// ==================== 文件加载、保存写回、PDF 导入导出与打印 ====================
import { $, setStatus, closeAllUiSelects } from './ui-controls.js';

export function initFileIo(ctx) {
  async function loadSource(src, name, fileHandle = null) {
    try {
      ctx.currentFileName = name || 'document.ofd';
      ctx.currentFileHandle = fileHandle || null;
      setStatus('正在加载 ' + ctx.currentFileName + ' …');
      await ctx.editor.load(src);
      if (!ctx.editor.lockedBySignature) {
        setStatus(`已加载 ${ctx.currentFileName}（共 ${ctx.editor.session.pages.length} 页，可连续滚动并单击文字编辑）`, 'ok');
      }
    } catch (e) {
      setStatus('加载失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  // ==================== 文件菜单 / 导出菜单 / 新建空白 / 导入 PDF / 导出 PDF / 打印 ====================
  function downloadBytes(bytes, fileName, mime = 'application/octet-stream') {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  async function triggerOpenLocalOfd() {
    if (typeof window.showOpenFilePicker === 'function') {
      try {
        const [handle] = await window.showOpenFilePicker({
          multiple: false,
          types: [{
            description: 'OFD 文档',
            accept: {
              'application/ofd': ['.ofd'],
              'application/octet-stream': ['.ofd'],
            },
          }],
        });
        if (!handle) return;
        const file = await handle.getFile();
        await loadSource(file, file.name, handle);
        return;
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        // 某些受限上下文（如跨域 iframe）无法弹出原生选择器，静默回退到 file input
      }
    }
    $('fileInput').click();
  }

  async function triggerSaveDocument() {
    if (!ctx.curState || !ctx.curState.loaded) return;
    try {
      const t0 = performance.now();
      const bytes = await ctx.editor.exportOfd();
      const ms = (performance.now() - t0).toFixed(1);
      const base = ctx.currentFileName.replace(/\.ofd$/i, '');
      const stripped = Boolean(ctx.editor.session && ctx.editor.session.signaturesStripped);
      const outName = stripped ? `${base}_unsigned.ofd` : `${base}.ofd`;

      // 剥离过签章的副本严禁覆盖原带签章文件，强制清空原句柄走另存为
      if (stripped) ctx.currentFileHandle = null;

      let savedInPlace = false;
      let savedName = outName;

      if (ctx.currentFileHandle && typeof ctx.currentFileHandle.createWritable === 'function') {
        if (typeof ctx.currentFileHandle.queryPermission === 'function') {
          let perm = await ctx.currentFileHandle.queryPermission({ mode: 'readwrite' });
          if (perm !== 'granted' && typeof ctx.currentFileHandle.requestPermission === 'function') {
            perm = await ctx.currentFileHandle.requestPermission({ mode: 'readwrite' });
          }
          if (perm !== 'granted') {
            throw new Error('未授予原文件写入权限');
          }
        }
        const writable = await ctx.currentFileHandle.createWritable();
        await writable.write(bytes);
        await writable.close();
        savedInPlace = true;
        savedName = ctx.currentFileHandle.name || ctx.currentFileName;
      } else if (typeof window.showSaveFilePicker === 'function') {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: outName,
            types: [{
              description: 'OFD 文档',
              accept: { 'application/ofd': ['.ofd'] },
            }],
          });
          const writable = await handle.createWritable();
          await writable.write(bytes);
          await writable.close();
          ctx.currentFileHandle = handle;
          ctx.currentFileName = handle.name || outName;
          savedInPlace = true;
          savedName = ctx.currentFileName;
        } catch (e) {
          if (e && e.name === 'AbortError') return;
          downloadBytes(bytes, outName, 'application/octet-stream');
        }
      } else {
        downloadBytes(bytes, outName, 'application/octet-stream');
      }

      ctx.editor.dirty = false;
      if (ctx.curState) ctx.curState.dirty = false;
      $('statSave').textContent = '已保存';
      setStatus(
        savedInPlace
          ? `已写回文件 ${savedName}（${(bytes.length / 1024).toFixed(1)} KB，耗时 ${ms} ms）`
          : `已保存 ${savedName}（${(bytes.length / 1024).toFixed(1)} KB，耗时 ${ms} ms）`,
        'ok',
      );
    } catch (e) {
      setStatus('保存 OFD 失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  async function triggerExportOfd() {
    try {
      const t0 = performance.now();
      const bytes = await ctx.editor.exportOfd();
      const ms = (performance.now() - t0).toFixed(1);
      const base = ctx.currentFileName.replace(/\.ofd$/i, '');
      const suffix = ctx.editor.session && ctx.editor.session.signaturesStripped ? '_unsigned_edited.ofd' : '_edited.ofd';
      const outName = base + suffix;
      downloadBytes(bytes, outName, 'application/octet-stream');
      setStatus(`已导出 ${outName}（${(bytes.length / 1024).toFixed(1)} KB，耗时 ${ms} ms）`, 'ok');
    } catch (e) {
      setStatus('导出 OFD 失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  async function triggerExportPdf() {
    const pdfApi = typeof TOPDF !== 'undefined' ? TOPDF : (typeof OFD2PDF !== 'undefined' ? OFD2PDF : null);
    if (!pdfApi || !pdfApi.ofdToPdf) {
      setStatus('未加载 TOPDF (ofd2pdf) 模块，无法导出 PDF。', 'err');
      return;
    }
    try {
      setStatus('正在将当前 OFD 转换为 PDF…');
      const t0 = performance.now();
      const ofdBytes = await ctx.editor.exportOfd();
      const latestOfd = await OFD.load(ofdBytes);
      const pdfBytes = await pdfApi.ofdToPdf(latestOfd);
      const ms = (performance.now() - t0).toFixed(1);
      const base = ctx.currentFileName.replace(/\.ofd$/i, '');
      const outName = base + '.pdf';
      downloadBytes(pdfBytes, outName, 'application/pdf');
      setStatus(`已导出 ${outName}（${(pdfBytes.length / 1024).toFixed(1)} KB，耗时 ${ms} ms）`, 'ok');
    } catch (e) {
      setStatus('导出 PDF 失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  async function triggerExportArchive() {
    try {
      setStatus('正在打包 OFD-A 归档包…');
      const base = ctx.currentFileName.replace(/\.ofd$/i, '');
      const zipBytes = await ctx.editor.exportArchiveZip(base);
      const outName = base + '_archive.zip';
      downloadBytes(zipBytes, outName, 'application/zip');
      setStatus(`已导出归档包 ${outName}（${(zipBytes.length / 1024).toFixed(1)} KB）`, 'ok');
    } catch (e) {
      setStatus('导出归档包失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  async function triggerNewBlankOfd() {
    try {
      if (!OFDEditor.createBlankOfdBytes) {
        setStatus('当前构建未包含新建空白文档接口。', 'err');
        return;
      }
      const bytes = await OFDEditor.createBlankOfdBytes({ title: '未命名文档' });
      await loadSource(bytes, '未命名文档.ofd');
      setStatus('已新建空白 A4 OFD 文档，可直接插入文本框、图片或页眉页脚。', 'ok');
    } catch (e) {
      setStatus('新建空白文档失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  let pdfjsLibPromise = null;
  async function loadPdfjsLib() {
    if (!pdfjsLibPromise) {
      pdfjsLibPromise = (async () => {
        const ver = '5.7.284';
        const bases = [
          new URL('../node_modules/pdfjs-dist/', window.location.href).href,
          `https://cdn.jsdelivr.net/npm/pdfjs-dist@${ver}/`,
          `https://unpkg.com/pdfjs-dist@${ver}/`,
        ];
        let lastErr = null;
        for (const base of bases) {
          try {
            const lib = await import(base + 'build/pdf.min.mjs');
            const workerUrl = base + 'build/pdf.worker.min.mjs';
            if (new URL(workerUrl).origin === window.location.origin) {
              lib.GlobalWorkerOptions.workerSrc = workerUrl;
            } else {
              const resp = await fetch(workerUrl);
              const blob = new Blob([await resp.text()], { type: 'application/javascript' });
              lib.GlobalWorkerOptions.workerSrc = URL.createObjectURL(blob);
            }
            return lib;
          } catch (err) {
            lastErr = err;
          }
        }
        throw lastErr || new Error('无法加载 pdfjs-dist');
      })();
    }
    return pdfjsLibPromise;
  }

  async function triggerImportPdfFile(file) {
    if (typeof PDF2OFD === 'undefined' || !PDF2OFD.pdfToOfd) {
      setStatus('未加载 PDF2OFD 模块，无法导入 PDF。', 'err');
      return;
    }
    try {
      setStatus(`正在将 ${file.name} 转换为 OFD…`);
      const t0 = performance.now();
      const pdfjsLib = await loadPdfjsLib();
      const pdfBytes = new Uint8Array(await file.arrayBuffer());
      const ofdBytes = await PDF2OFD.pdfToOfd(pdfBytes, { pdfjsLib });
      const ms = (performance.now() - t0).toFixed(1);
      const ofdName = file.name.replace(/\.pdf$/i, '') + '.ofd';
      await loadSource(ofdBytes, ofdName);
      setStatus(`已将 ${file.name} 转换为 OFD 并打开（耗时 ${ms} ms）`, 'ok');
    } catch (e) {
      setStatus('导入 PDF 失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  async function triggerPrintDocument() {
    if (!ctx.editor.ofd || !ctx.curState.loaded) return;
    try {
      await ctx.editor.commitTextEdit();
      setStatus('正在准备打印矢量页面…');
      const container = $('printContainer');
      container.innerHTML = '';
      const count = ctx.curState.pageCount || 0;
      for (let i = 0; i < count; i++) {
        const wrap = document.createElement('div');
        wrap.className = 'print-page';
        const svg = await OFD.renderPage(ctx.editor.ofd, i, { width: 794, editable: false });
        wrap.appendChild(svg);
        container.appendChild(wrap);
      }
      setStatus('已调起系统打印预览。', 'ok');
      setTimeout(() => window.print(), 60);
    } catch (e) {
      setStatus('准备打印失败：' + (e && e.message ? e.message : String(e)), 'err');
    }
  }

  const fileMenu = document.createElement('div');
  fileMenu.className = 'ui-select-menu';
  fileMenu.style.minWidth = '156px';
  fileMenu.innerHTML =
    '<button type="button" class="ui-select-opt" id="fileOptNew"><span>新建空白 OFD</span></button>' +
    '<button type="button" class="ui-select-opt" id="fileOptOpen"><span>打开本地 OFD</span></button>' +
    '<button type="button" class="ui-select-opt" id="fileOptImportPdf"><span>导入 PDF 转 OFD</span></button>';
  document.body.appendChild(fileMenu);

  const exportMenu = document.createElement('div');
  exportMenu.className = 'ui-select-menu';
  exportMenu.style.minWidth = '156px';
  exportMenu.innerHTML =
    '<button type="button" class="ui-select-opt" id="expOptOfd"><span>导出 OFD (.ofd)</span></button>' +
    '<button type="button" class="ui-select-opt" id="expOptPdf"><span>导出 PDF (.pdf)</span></button>' +
    '<button type="button" class="ui-select-opt" id="expOptArchive"><span>导出归档包 (.zip)</span></button>';
  document.body.appendChild(exportMenu);

  function closeFileMenus() {
    fileMenu.classList.remove('open');
    exportMenu.classList.remove('open');
  }
  document.addEventListener('click', closeFileMenus);

  $('btnFileMenu').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = fileMenu.classList.contains('open');
    closeAllUiSelects();
    ctx.closeWmMenu();
    ctx.closeHfMenu();
    ctx.closePnMenu();
    closeFileMenus();
    if (wasOpen) return;
    const r = $('btnFileMenu').getBoundingClientRect();
    fileMenu.style.left = Math.min(r.left, window.innerWidth - 170) + 'px';
    fileMenu.style.top = (r.bottom + 5) + 'px';
    fileMenu.classList.add('open');
  });

  $('btnExport').addEventListener('click', (ev) => {
    ev.stopPropagation();
    const wasOpen = exportMenu.classList.contains('open');
    closeAllUiSelects();
    ctx.closeWmMenu();
    ctx.closeHfMenu();
    ctx.closePnMenu();
    closeFileMenus();
    if (wasOpen) return;
    const r = $('btnExport').getBoundingClientRect();
    exportMenu.style.left = Math.max(8, Math.min(r.right - 156, window.innerWidth - 170)) + 'px';
    exportMenu.style.top = (r.bottom + 5) + 'px';
    exportMenu.classList.add('open');
  });

  $('fileOptNew').addEventListener('click', () => { closeFileMenus(); triggerNewBlankOfd(); });
  $('fileOptOpen').addEventListener('click', () => { closeFileMenus(); triggerOpenLocalOfd(); });
  $('fileOptImportPdf').addEventListener('click', () => { closeFileMenus(); $('pdfInput').click(); });
  $('expOptOfd').addEventListener('click', () => { closeFileMenus(); triggerExportOfd(); });
  $('expOptPdf').addEventListener('click', () => { closeFileMenus(); triggerExportPdf(); });
  $('expOptArchive').addEventListener('click', () => { closeFileMenus(); triggerExportArchive(); });
  if ($('btnPrint')) $('btnPrint').addEventListener('click', triggerPrintDocument);
  if ($('btnSave')) $('btnSave').addEventListener('click', triggerSaveDocument);

  $('fileInput').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) loadSource(f, f.name);
    e.target.value = '';
  });
  $('pdfInput').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0];
    if (f) triggerImportPdfFile(f);
    e.target.value = '';
  });
  $('sampleSelect').addEventListener('change', (e) => loadSource(e.target.value, e.target.value.split('/').pop()));
  $('btnStripSig').addEventListener('click', async () => {
    ctx.currentFileHandle = null;
    await ctx.editor.stripSignatures();
  });

  return {
    loadSource,
    triggerOpenLocalOfd,
    triggerSaveDocument,
    triggerExportOfd,
    triggerExportPdf,
    triggerExportArchive,
    triggerNewBlankOfd,
    triggerImportPdfFile,
    triggerPrintDocument,
    closeFileMenus,
  };
}
