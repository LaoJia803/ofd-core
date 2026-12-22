// ==================== 水印、页眉页脚与页码（TemplatePage / Annotation）管理 ====================

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

export const overlayMethods = {
  async addStampAnnot(label = '已审核', color = '#dc2626') {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return null;
    }
    await this.commitTextEdit();
    const pIdx = this.pageIndex;
    const slot = this.pageSlots[pIdx];
    const pb = (slot && slot.box) || { w: 210, h: 297 };
    const box = { x: Math.max(15, pb.w - 58), y: 22, w: 38, h: 16 };
    const id = await this.session.addAnnotation(pIdx, { kind: 'stamp', box, remark: label, color });
    this._pushHistory();
    await this._reloadAndRenderPage(pIdx);
    this._emitState();
    this._notice(`已添加业务图章「${label}」。`, 'ok');
    return id;
  },

  // 解析页码范围字符串（支持 "1-2"、"2,3,4"、"1-2, 4, 6" 等），返回去重排序后的 0-based 页码数组
  _parsePageRange(rangeStr, total) {
    const out = new Set();
    const parts = String(rangeStr || '').replace(/，/g, ',').split(',');
    for (const raw of parts) {
      const s = raw.trim();
      if (!s) continue;
      const m = /^(\d+)\s*[-~至]\s*(\d+)$/.exec(s);
      if (m) {
        let a = parseInt(m[1], 10);
        let b = parseInt(m[2], 10);
        if (a > b) [a, b] = [b, a];
        for (let p = a; p <= b; p++) {
          if (p >= 1 && p <= total) out.add(p - 1);
        }
      } else if (/^\d+$/.test(s)) {
        const p = parseInt(s, 10);
        if (p >= 1 && p <= total) out.add(p - 1);
      }
    }
    return Array.from(out).sort((a, b) => a - b);
  },

  // 水印支持整篇文档 / 奇数页 / 偶数页 / 自定义页码范围，以及完整字体/字号/粗斜下划线/旋转/透明度/对齐配置
  // replaceExisting 默认为 true：重新添加/修改水印时先替换目标页已有水印，避免叠加出现多个重叠水印
  async addWatermarkAnnot(opts = '内部资料 · 请勿外传', replaceExisting = true) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return null;
    }
    await this.commitTextEdit();
    const cfg = typeof opts === 'string' ? { text: opts } : (opts || {});
    const text = (cfg.text || '内部资料 · 请勿外传').trim();
    if (!text) return null;

    const total = this.session.pages.length;
    let targetPages = [];
    // 若传入了具体的 page 或 pages，即使未显式传 scope="custom" 也自动按指定页码生效
    const rawPages = cfg.pages != null && String(cfg.pages).trim() !== ''
      ? (Array.isArray(cfg.pages) ? cfg.pages.join(',') : String(cfg.pages).trim())
      : (cfg.page != null && Number(cfg.page) >= 1 ? String(cfg.page) : '');
    const scope = rawPages ? 'custom' : (cfg.scope || 'all');
    if (scope === 'odd') {
      for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 1) targetPages.push(pi);
    } else if (scope === 'even') {
      for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 0) targetPages.push(pi);
    } else if (scope === 'custom') {
      targetPages = this._parsePageRange(rawPages, total);
    } else {
      for (let pi = 0; pi < total; pi++) targetPages.push(pi);
    }

    if (!targetPages.length) {
      this._notice('未匹配到有效页码，请检查页码范围（如 1-2 或 3,4,6）。', 'warn');
      return [];
    }

    const shouldReplace = replaceExisting && !cfg.append;
    if (shouldReplace) {
      const targetSet = new Set(targetPages);
      const existing = this.session.getAnnotations().filter(
        (a) => a.category === 'watermark' && targetSet.has(a.pageIndex),
      );
      for (const a of existing) {
        await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
      }
    }

    const resolvedCfg = {
      text,
      fontName: cfg.fontName || 'SimHei',
      size: Number(cfg.size) > 0 ? Number(cfg.size) : 14,
      bold: cfg.bold !== false,
      italic: Boolean(cfg.italic),
      underline: Boolean(cfg.underline),
      color: cfg.color || '#64748b',
      angle: Number.isFinite(Number(cfg.angle)) ? Number(cfg.angle) : -45,
      opacity: Number.isFinite(Number(cfg.opacity)) ? Number(cfg.opacity) : 0.3,
      vAlign: cfg.vAlign || 'middle',
      hAlign: cfg.hAlign || 'center',
      scope,
      pages: rawPages,
    };
    this._lastWatermarkConfig = { ...resolvedCfg };

    const ids = [];
    for (const pi of targetPages) {
      const slot = this.pageSlots[pi];
      const pb = (slot && slot.box) || { w: 210, h: 297 };
      const box = { x: 0, y: 0, w: pb.w, h: pb.h };
      const id = await this.session.addAnnotation(pi, {
        kind: 'watermark',
        box,
        remark: resolvedCfg.text,
        fontName: resolvedCfg.fontName,
        size: resolvedCfg.size,
        bold: resolvedCfg.bold,
        italic: resolvedCfg.italic,
        underline: resolvedCfg.underline,
        color: resolvedCfg.color,
        angle: resolvedCfg.angle,
        opacity: resolvedCfg.opacity,
        vAlign: resolvedCfg.vAlign,
        hAlign: resolvedCfg.hAlign,
      });
      ids.push(id);
    }
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    this._notice(`已为 ${targetPages.length} 个页面${shouldReplace ? '设置' : '添加'}水印「${text}」。`, 'ok');
    return ids;
  },

  // 删除水印：支持全部删除或按页码范围（1-2 / 2,3,4）删除
  async removeWatermarks(opts = { scope: 'all', pages: '' }) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return 0;
    }
    await this.commitTextEdit();
    const total = this.session.pages.length;
    let targetSet = null;
    if (opts && opts.scope === 'custom') {
      const indices = this._parsePageRange(opts.pages, total);
      if (!indices.length) {
        this._notice('未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。', 'warn');
        return 0;
      }
      targetSet = new Set(indices);
    }

    const all = this.session.getAnnotations();
    const toDelete = all.filter(
      (a) => a.category === 'watermark' && (!targetSet || targetSet.has(a.pageIndex)),
    );
    if (!toDelete.length) {
      this._notice('目标页面未找到可删除的水印。', 'info');
      return 0;
    }

    let removed = 0;
    for (const a of toDelete) {
      const ok = await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
      if (ok) removed++;
    }
    if (removed > 0) {
      this._pushHistory();
      await this._reloadAllPages();
      this._emitState();
      this._notice(`已删除 ${removed} 个水印。`, 'ok');
    }
    return removed;
  },

  _resolveTargetPages(scope, pagesStr) {
    const total = this.session ? this.session.pages.length : 0;
    const out = [];
    if (scope === 'odd') {
      for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 1) out.push(pi);
    } else if (scope === 'even') {
      for (let pi = 0; pi < total; pi++) if ((pi + 1) % 2 === 0) out.push(pi);
    } else if (scope === 'custom') {
      return this._parsePageRange(pagesStr, total);
    } else {
      for (let pi = 0; pi < total; pi++) out.push(pi);
    }
    return out;
  },

  getLastHeaderFooterConfig() {
    if (this._lastHeaderFooterConfig) return { ...this._lastHeaderFooterConfig };
    // 若当前文档由 WPS/数科写入页眉页脚，直接从 PageHeaderFooter 参数反解析回填表单
    if (!this.session) return null;
    const hf = this.session.getAnnotations().find(
      (a) => a.category === 'header-footer' && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k)),
    );
    if (!hf) return null;
    const pm = hf.parameters;
    const stripWpsText = (v) => {
      const s = String(v || '').trim();
      const m = /^Text\|([\s\S]*?)~?$/i.exec(s);
      return m ? m[1] : s.replace(/~$/, '');
    };
    const pt = Number(pm.FontSize);
    return {
      headerLeft: stripWpsText(pm.headerleftstr),
      headerCenter: stripWpsText(pm.headercenterstr),
      headerRight: stripWpsText(pm.headerrightstr),
      footerLeft: stripWpsText(pm.footerleftstr),
      footerCenter: stripWpsText(pm.footercenterstr),
      footerRight: stripWpsText(pm.footerrightstr),
      fontName: pm.FontName || 'SimSun',
      size: Number.isFinite(pt) && pt > 0 ? Number(((pt / 72) * 25.4).toFixed(2)) : 3.2,
      color: hf.color || '#475569',
      marginTop: Number.isFinite(Number(pm.topmargin)) ? Number(Number(pm.topmargin).toFixed(1)) : 12,
      marginBottom: Number.isFinite(Number(pm.bottommargin)) ? Number(Number(pm.bottommargin).toFixed(1)) : 12,
      marginLeft: Number.isFinite(Number(pm.leftmargin)) ? Number(Number(pm.leftmargin).toFixed(1)) : 20,
      marginRight: Number.isFinite(Number(pm.rightmargin)) ? Number(Number(pm.rightmargin).toFixed(1)) : 20,
      scope: 'all',
      pages: '',
    };
  },

  hasHeaderFooter() {
    if (!this.session) return false;
    const tpls = (this.ofd && this.ofd.document && this.ofd.document.templates) || [];
    if (tpls.some((t) => /\/Tpl_HF_/i.test(t.baseLoc || '') || t.name === 'OFD_HeaderFooter')) return true;
    return this.session.getAnnotations().some((a) => a.category === 'header-footer');
  },

  /**
   * 添加或更新页眉页脚：双向兼容模式（写入 WPS/数科可识别的 Subtype="PageHeaderFooter" 注释，并自动清理历史 TemplatePage）
   * 支持页眉左/中/右、页脚左/中/右、字体属性、上下左右页边距、页面范围
   */
  async addHeaderFooter(opts = {}, replaceExisting = false) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return [];
    }
    await this.commitTextEdit();
    const cfg = {
      headerLeft: String(opts.headerLeft || '').trim(),
      headerCenter: String(opts.headerCenter || '').trim(),
      headerRight: String(opts.headerRight || '').trim(),
      footerLeft: String(opts.footerLeft || '').trim(),
      footerCenter: String(opts.footerCenter || '').trim(),
      footerRight: String(opts.footerRight || '').trim(),
      fontName: opts.fontName || 'SimSun',
      size: Number(opts.size) > 0 ? Number(opts.size) : 3.2,
      bold: Boolean(opts.bold),
      italic: Boolean(opts.italic),
      underline: Boolean(opts.underline),
      color: opts.color || '#475569',
      marginTop: Number.isFinite(Number(opts.marginTop)) ? Number(opts.marginTop) : 12,
      marginBottom: Number.isFinite(Number(opts.marginBottom)) ? Number(opts.marginBottom) : 12,
      marginLeft: Number.isFinite(Number(opts.marginLeft)) ? Number(opts.marginLeft) : 20,
      marginRight: Number.isFinite(Number(opts.marginRight)) ? Number(opts.marginRight) : 20,
      scope: opts.scope || 'all',
      pages: opts.pages || '',
    };

    const hasAnyText =
      cfg.headerLeft || cfg.headerCenter || cfg.headerRight ||
      cfg.footerLeft || cfg.footerCenter || cfg.footerRight;
    if (!hasAnyText) {
      this._notice('请至少填写一项页眉或页脚文字内容。', 'warn');
      return [];
    }

    const total = this.session.pages.length;
    const targetPages = this._resolveTargetPages(cfg.scope, cfg.pages);
    if (!targetPages.length) {
      this._notice('未匹配到有效页码，请检查页码范围（如 1-2 或 3,4,6）。', 'warn');
      return [];
    }

    const fmtVars = (s, pi) =>
      String(s || '')
        .replace(/\{page\}/gi, String(pi + 1))
        .replace(/\{total\}/gi, String(total));

    const pageEntries = [];
    for (const pi of targetPages) {
      const slot = this.pageSlots[pi];
      const pb = (slot && slot.box) || { w: 210, h: 297 };
      const items = [
        { vPos: 'top', hAlign: 'left', text: fmtVars(cfg.headerLeft, pi), rawText: cfg.headerLeft },
        { vPos: 'top', hAlign: 'center', text: fmtVars(cfg.headerCenter, pi), rawText: cfg.headerCenter },
        { vPos: 'top', hAlign: 'right', text: fmtVars(cfg.headerRight, pi), rawText: cfg.headerRight },
        { vPos: 'bottom', hAlign: 'left', text: fmtVars(cfg.footerLeft, pi), rawText: cfg.footerLeft },
        { vPos: 'bottom', hAlign: 'center', text: fmtVars(cfg.footerCenter, pi), rawText: cfg.footerCenter },
        { vPos: 'bottom', hAlign: 'right', text: fmtVars(cfg.footerRight, pi), rawText: cfg.footerRight },
      ].filter((it) => it.text);
      if (items.length) {
        pageEntries.push({
          pageIndex: pi,
          box: { x: 0, y: 0, w: pb.w, h: pb.h },
          items,
        });
      }
    }

    const ids = await this.session.setTemplateOverlay(
      'header-footer',
      pageEntries,
      {
        fontName: cfg.fontName,
        size: cfg.size,
        bold: cfg.bold,
        italic: cfg.italic,
        underline: cfg.underline,
        color: cfg.color,
        marginTop: cfg.marginTop,
        marginBottom: cfg.marginBottom,
        marginLeft: cfg.marginLeft,
        marginRight: cfg.marginRight,
      },
      replaceExisting,
    );

    this._lastHeaderFooterConfig = cfg;
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    this._notice(`${replaceExisting ? '已更新' : '已为'} ${targetPages.length} 个页面的页眉页脚。`, 'ok');
    return ids;
  },

  async updateHeaderFooter(opts = {}) {
    return this.addHeaderFooter(opts, true);
  },

  async removeHeaderFooter(opts = { scope: 'all', pages: '' }) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return 0;
    }
    await this.commitTextEdit();
    const total = this.session.pages.length;
    let targetSet = null;
    if (opts && opts.scope === 'custom') {
      const indices = this._parsePageRange(opts.pages, total);
      if (!indices.length) {
        this._notice('未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。', 'warn');
        return 0;
      }
      targetSet = new Set(indices);
    }

    const removed = await this.session.removeTemplateOverlay('header-footer', targetSet);
    if (!removed) {
      this._notice('目标页面未找到可删除的页眉页脚。', 'info');
      return 0;
    }
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    this._notice(`已删除 ${removed} 页的页眉页脚。`, 'ok');
    return removed;
  },

  getLastPageNumberConfig() {
    if (this._lastPageNumberConfig) return { ...this._lastPageNumberConfig };
    // 若当前文档由 WPS/数科写入页码，直接从 PageHeaderFooter 参数反解析回填表单
    if (!this.session) return null;
    const pn = this.session.getAnnotations().find(
      (a) => a.category === 'page-number' && a.parameters && Object.keys(a.parameters).some((k) => /^(header|footer)(left|center|right)str$/i.test(k)),
    );
    if (!pn) return null;
    const pm = pn.parameters;
    let vPos = 'bottom';
    let hAlign = 'center';
    let startNumber = 1;
    for (const [k, v] of Object.entries(pm)) {
      const m = /^(header|footer)(left|center|right)str$/i.exec(k);
      if (m && /PageNumber\|/i.test(String(v))) {
        vPos = m[1].toLowerCase() === 'header' ? 'top' : 'bottom';
        hAlign = m[2].toLowerCase();
        const nm = /PageNumber\|\d+\|\d+\|(\d+)/i.exec(String(v));
        if (nm) startNumber = Math.max(1, parseInt(nm[1], 10));
      }
    }
    const pt = Number(pm.FontSize);
    return {
      format: /^\d+$/.test(pn.text || '') ? '1' : 'page-n-of-total',
      startNumber,
      skipFirst: false,
      vPos,
      hAlign,
      fontName: pm.FontName || 'SimSun',
      size: Number.isFinite(pt) && pt > 0 ? Number(((pt / 72) * 25.4).toFixed(2)) : 3.2,
      color: pn.color || '#475569',
      marginTop: Number.isFinite(Number(pm.topmargin)) ? Number(Number(pm.topmargin).toFixed(1)) : 12,
      marginBottom: Number.isFinite(Number(pm.bottommargin)) ? Number(Number(pm.bottommargin).toFixed(1)) : 12,
      marginLeft: Number.isFinite(Number(pm.leftmargin)) ? Number(Number(pm.leftmargin).toFixed(1)) : 20,
      marginRight: Number.isFinite(Number(pm.rightmargin)) ? Number(Number(pm.rightmargin).toFixed(1)) : 20,
      scope: 'all',
      pages: '',
    };
  },

  hasPageNumbers() {
    if (!this.session) return false;
    const tpls = (this.ofd && this.ofd.document && this.ofd.document.templates) || [];
    if (tpls.some((t) => /\/Tpl_PN_/i.test(t.baseLoc || '') || t.name === 'OFD_PageNumber')) return true;
    return this.session.getAnnotations().some((a) => a.category === 'page-number');
  },

  /**
   * 添加或更新页码：双向兼容模式（写入 WPS/数科可识别的 Subtype="PageHeaderFooter" + PageNumber| 参数，并自动清理历史 TemplatePage）
   * 支持格式、起始页码、首页不显示、顶部/底部、左/中/右、字体属性、页边距与页面范围
   */
  async addPageNumbers(opts = {}, replaceExisting = false) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return [];
    }
    await this.commitTextEdit();
    const cfg = {
      format: opts.format || 'page-n-of-total',
      startNumber: Number.isFinite(Number(opts.startNumber)) ? Math.max(1, Math.round(Number(opts.startNumber))) : 1,
      skipFirst: Boolean(opts.skipFirst),
      vPos: opts.vPos === 'top' ? 'top' : 'bottom',
      hAlign: opts.hAlign === 'left' || opts.hAlign === 'right' ? opts.hAlign : 'center',
      fontName: opts.fontName || 'SimSun',
      size: Number(opts.size) > 0 ? Number(opts.size) : 3.2,
      bold: Boolean(opts.bold),
      italic: Boolean(opts.italic),
      underline: Boolean(opts.underline),
      color: opts.color || '#475569',
      marginTop: Number.isFinite(Number(opts.marginTop)) ? Number(opts.marginTop) : 12,
      marginBottom: Number.isFinite(Number(opts.marginBottom)) ? Number(opts.marginBottom) : 12,
      marginLeft: Number.isFinite(Number(opts.marginLeft)) ? Number(opts.marginLeft) : 20,
      marginRight: Number.isFinite(Number(opts.marginRight)) ? Number(opts.marginRight) : 20,
      scope: opts.scope || 'all',
      pages: opts.pages || '',
    };

    const total = this.session.pages.length;
    let targetPages = this._resolveTargetPages(cfg.scope, cfg.pages);
    if (cfg.skipFirst) targetPages = targetPages.filter((pi) => pi !== 0);
    if (!targetPages.length) {
      this._notice('未匹配到有效页码，请检查页码范围或首页设置。', 'warn');
      return [];
    }

    const totalDisplay = cfg.startNumber + total - 1;
    const formatPageNum = (num) => {
      switch (cfg.format) {
        case '1':
          return String(num);
        case 'page-n':
          return `第 ${num} 页`;
        case 'n-of-total':
          return `${num} / ${totalDisplay}`;
        case 'dash-n':
          return `- ${num} -`;
        case 'page-n-of-total':
        default:
          return `第 ${num} 页 / 共 ${totalDisplay} 页`;
      }
    };

    const pageEntries = [];
    for (const pi of targetPages) {
      const slot = this.pageSlots[pi];
      const pb = (slot && slot.box) || { w: 210, h: 297 };
      const label = formatPageNum(cfg.startNumber + pi);
      pageEntries.push({
        pageIndex: pi,
        box: { x: 0, y: 0, w: pb.w, h: pb.h },
        items: [{ vPos: cfg.vPos, hAlign: cfg.hAlign, text: label }],
      });
    }

    const ids = await this.session.setTemplateOverlay(
      'page-number',
      pageEntries,
      {
        fontName: cfg.fontName,
        size: cfg.size,
        bold: cfg.bold,
        italic: cfg.italic,
        underline: cfg.underline,
        color: cfg.color,
        marginTop: cfg.marginTop,
        marginBottom: cfg.marginBottom,
        marginLeft: cfg.marginLeft,
        marginRight: cfg.marginRight,
        startNumber: cfg.startNumber,
        format: cfg.format,
        vPos: cfg.vPos,
        hAlign: cfg.hAlign,
      },
      replaceExisting,
    );

    this._lastPageNumberConfig = cfg;
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    this._notice(`${replaceExisting ? '已更新' : '已为'} ${targetPages.length} 个页面的页码。`, 'ok');
    return ids;
  },

  async updatePageNumbers(opts = {}) {
    return this.addPageNumbers(opts, true);
  },

  async removePageNumbers(opts = { scope: 'all', pages: '' }) {
    if (!this.isDocMutable()) {
      this._ensureEditable();
      return 0;
    }
    await this.commitTextEdit();
    const total = this.session.pages.length;
    let targetSet = null;
    if (opts && opts.scope === 'custom') {
      const indices = this._parsePageRange(opts.pages, total);
      if (!indices.length) {
        this._notice('未匹配到有效页码，请检查输入（如 1-2 或 2,3,4）。', 'warn');
        return 0;
      }
      targetSet = new Set(indices);
    }

    const removed = await this.session.removeTemplateOverlay('page-number', targetSet);
    if (!removed) {
      this._notice('目标页面未找到可删除的页码。', 'info');
      return 0;
    }
    this._pushHistory();
    await this._reloadAllPages();
    this._emitState();
    this._notice(`已删除 ${removed} 页的页码。`, 'ok');
    return removed;
  },

};
