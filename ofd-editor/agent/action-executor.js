// ==================== AI 结构化编辑指令执行器（applyAiActions） ====================

import { createBlankOfdBytes } from '../core/xml-patch.js';
import { collectPageParagraphs } from '../text/model.js';
import { filterFindHitsByScope, resolveActionScope } from './scope-resolver.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

// 中文字号与常见单位（pt/px/mm）统一换算为 OFD 毫米字号
const ZH_FONT_SIZE_MM = {
  初号: 14.82, 小初: 12.70,
  一号: 9.17, '1号': 9.17, 小一: 8.47,
  二号: 7.76, '2号': 7.76, 小二: 6.35,
  三号: 5.64, '3号': 5.64, 小三: 5.29,
  四号: 4.94, '4号': 4.94, 小四: 4.23,
  五号: 3.70, '5号': 3.70, 小五: 3.18,
  六号: 2.65, '6号': 2.65, 小六: 2.29,
  七号: 1.94, 八号: 1.76,
};

function parseFontSizeMm(raw, isWatermark = false) {
  if (raw == null || raw === '') return undefined;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    // 正文字号裸数字 > 15 时通常为大模型误传的 pt 磅值（如 16/20/24），自动折算为 mm
    if (!isWatermark && raw > 15) return Number(clamp(raw * 0.3528, 1.8, 22).toFixed(2));
    return Number(clamp(raw, 1.8, isWatermark ? 48 : 22).toFixed(2));
  }
  const s = String(raw).trim();
  if (!s) return undefined;
  for (const [k, v] of Object.entries(ZH_FONT_SIZE_MM)) {
    if (s === k || s.startsWith(k)) return v;
  }
  const mMm = s.match(/^(\d+(?:\.\d+)?)\s*mm$/i);
  if (mMm) return Number(clamp(parseFloat(mMm[1]), 1.8, isWatermark ? 48 : 22).toFixed(2));
  const mPt = s.match(/^(\d+(?:\.\d+)?)\s*(?:pt|磅|号)$/i);
  if (mPt) return Number(clamp(parseFloat(mPt[1]) * 0.3528, 1.8, isWatermark ? 48 : 22).toFixed(2));
  const mPx = s.match(/^(\d+(?:\.\d+)?)\s*px$/i);
  if (mPx) return Number(clamp(parseFloat(mPx[1]) * 0.2646, 1.8, isWatermark ? 48 : 22).toFixed(2));
  const num = parseFloat(s);
  if (Number.isFinite(num) && num > 0) {
    if (!isWatermark && num > 15) return Number(clamp(num * 0.3528, 1.8, 22).toFixed(2));
    return Number(clamp(num, 1.8, isWatermark ? 48 : 22).toFixed(2));
  }
  return undefined;
}

export const actionExecutorMethods = {
  async applyAiActions(actions = [], execOpts = {}) {
    const rawList = Array.isArray(actions) ? actions : [actions];
    // 归一化大模型偶发别名（如 edit_text → replace_text、style_paragraph → format_paragraph），降低漏执行率
    const ACTION_ALIASES = {
      edit_text: 'replace_text',
      modify_text: 'replace_text',
      change_text: 'replace_text',
      add_paragraph: 'append_paragraph',
      insert_paragraph: 'append_paragraph',
      remove_paragraph: 'delete_paragraph',
      style_paragraph: 'format_paragraph',
      set_paragraph_style: 'format_paragraph',
      align_paragraph: 'format_paragraph',
      set_text_style: 'style_text',
      format_text: 'style_text',
      highlight_text: 'annotate_text',
      underline_text: 'annotate_text',
      strikeout_text: 'annotate_text',
      add_page: 'add_blank_page',
      watermark: 'add_watermark',
      page_number: 'add_page_numbers',
      page_numbers: 'add_page_numbers',
      header_footer: 'add_header_footer',
      add_header: 'add_header_footer',
      add_footer: 'add_header_footer',
      set_header_footer: 'add_header_footer',
      insert_red_header: 'add_red_header',
      set_red_header: 'add_red_header',
      red_header: 'add_red_header',
      insert_footer_record: 'add_footer_record',
      set_footer_record: 'add_footer_record',
      footer_record: 'add_footer_record',
      add_colophon: 'add_footer_record',
      gb9704_format: 'normalize_gb9704',
      format_official_doc: 'normalize_gb9704',
      standard_format: 'normalize_gb9704',
    };

    // 去重：防止大模型偶发对同一段文字重复输出相同指令，或同时输出 append_paragraph 与 insert_text_after 导致文内出现两段一模一样的内容
    const list = [];
    const seenExact = new Set();
    const seenInsertedTexts = new Set();
    for (const rawAct of rawList) {
      if (!rawAct || !rawAct.action) continue;
      const rawType = String(rawAct.action).trim();
      const normType = ACTION_ALIASES[rawType] || rawType;
      const act = normType !== rawType ? { ...rawAct, action: normType } : rawAct;
      if (rawType === 'underline_text' && !act.kind) act.kind = 'underline';
      else if (rawType === 'strikeout_text' && !act.kind) act.kind = 'strikeout';
      else if (rawType === 'add_footer' && !act.footerCenter && !act.footer && (act.text || act.content)) {
        act.footerCenter = act.text || act.content;
      }
      const key = JSON.stringify(act);
      if (seenExact.has(key)) continue;
      seenExact.add(key);
      if (act.action === 'append_paragraph' || act.action === 'insert_text_after') {
        const normTxt = String(act.text || act.content || '').replace(/\s+/g, '').trim();
        if (normTxt && seenInsertedTexts.has(normTxt)) continue;
        if (normTxt) seenInsertedTexts.add(normTxt);
      }
      list.push(act);
    }

    const logs = [];
    const details = [];
    let executed = 0;
    let failed = 0;
    let aborted = false;
    let lastFocus = null;
    const shouldAbort = typeof execOpts.shouldAbort === 'function' ? execOpts.shouldAbort : null;
    // 事务化撤销基线：支持外部传入共享基线（含重试轮次合并为单条快照），一次 Ctrl+Z 整批回退
    const hasHist = this.history && Array.isArray(this.history.stack);
    const preHistCursor = Number.isInteger(execOpts.preHistCursor) && execOpts.preHistCursor >= 0
      ? execOpts.preHistCursor
      : (hasHist && list.length > 1 ? this.history.cursor : -1);
    const setFocus = (pageIndex, box = null) => {
      if (pageIndex == null || !Number.isFinite(Number(pageIndex))) return;
      lastFocus = { pageIndex: Number(pageIndex), box: box && typeof box === 'object' ? { ...box } : box };
    };
    const firstPageIdxFromScope = (scope, pagesStr) => {
      if (scope === 'custom' && pagesStr) {
        const m = String(pagesStr).match(/\d+/);
        if (m) return clamp(Number(m[0]) - 1, 0, Math.max(0, (this.session?.pages?.length || 1) - 1));
      }
      return this.pageIndex || 0;
    };
    // 维护单轮多步指令间的 oldId → newId 映射，避免前一步改字/格式化生成新 ID 后，后一步持旧 ID 找不到段落
    const idAliasMap = new Map();
    const recordIdMap = (m) => {
      if (!m) return;
      for (const [k, v] of m.entries()) idAliasMap.set(String(k), String(v));
    };
    const resolveTargetId = (raw) => {
      const s = String(raw || '').trim();
      const clean = s.replace(/^#/, '');
      if (!/^\d+$/.test(clean)) return s;
      let cur = clean;
      const visited = new Set();
      while (idAliasMap.has(cur) && !visited.has(cur)) {
        visited.add(cur);
        cur = idAliasMap.get(cur);
      }
      return cur;
    };
    const recordOk = (actType, msg) => {
      logs.push(msg);
      details.push({ action: actType, ok: true, message: msg });
      executed++;
    };
    const recordFail = (actType, msg) => {
      logs.push(msg);
      details.push({ action: actType, ok: false, message: msg });
      failed++;
    };

    for (const act of list) {
      if (shouldAbort && shouldAbort()) {
        aborted = true;
        logs.push('已接管暂停，中止后续步骤');
        break;
      }
      if (!act || !act.action) continue;
      const type = String(act.action);
      try {
      if (type === 'generate_official_doc' && act.schema) {
        const res = await this.loadOfficialDoc(act.schema);
        logs.push(`已生成公文《${res.title}》（共 ${res.pageCount} 页）`);
        executed++;
        continue;
      }
      if (type === 'new_blank_doc') {
        const bytes = await createBlankOfdBytes({ title: act.title || '未命名文档' });
        await this.load(bytes);
        logs.push(`已新建空白文档「${act.title || '未命名文档'}」`);
        executed++;
        continue;
      }
      if (!this.session) {
        logs.push('尚未加载文档，跳过修改指令');
        continue;
      }
      // 允许在只读/签章锁定状态下执行的查看、解锁、导出与控制指令
      const readOnlyAllowed = [
        'strip_signatures', 'set_read_only', 'set_view_options',
        'find_text', 'clear_find', 'go_to_page', 'set_zoom',
        'check_compliance', 'export_document',
      ];
      if ((this.lockedBySignature || this.readOnly) && !readOnlyAllowed.includes(type)) {
        logs.push('当前文档处于只读/签章锁定状态，无法修改（可先剥离签章或退出只读）');
        continue;
      }
      // 若当前处于批注/视图 Tab，自动切回编辑态，避免正文/对象修改指令静默跳过
      if (this.mode !== 'edit' && ['replace_text', 'style_text', 'delete_paragraph', 'format_paragraph', 'normalize_gb9704', 'append_paragraph', 'insert_text_after', 'insert_line', 'insert_rect', 'add_red_header', 'add_footer_record', 'redact_text', 'delete_object', 'update_object_geometry', 'reorder_object', 'append_table', 'add_header_footer', 'remove_header_footer', 'add_page_numbers', 'remove_page_numbers'].includes(type)) {
        await this.setMode('edit');
      }
      if (type === 'replace_text') {
        const findStr = act.find || act.oldText || act.from || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : '');
        const repStr = act.replace != null ? act.replace : (act.newText != null ? act.newText : (act.to != null ? act.to : ''));
        if (!findStr) {
          recordFail(type, 'replace_text 缺少 find 参数，跳过');
          continue;
        }
        const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
        const res = await this.replaceAllMatches(String(findStr), String(repStr), { fuzzySpace: true, ...scope });
        recordIdMap(res.idMap);
        if (res.replaced > 0) {
          if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
          recordOk(type, repStr === '' ? `已删除「${findStr}」（共 ${res.replaced} 处）` : `替换「${findStr}」→「${repStr}」（共 ${res.replaced} 处）`);
        } else {
          recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : '页面'}找到「${findStr}」（未修改）`);
        }
      } else if (type === 'style_text') {
        const findStr = String(act.find || act.text || act.target || '').trim();
        if (!findStr) {
          recordFail(type, 'style_text 缺少 find 参数，跳过');
          continue;
        }
        const patch = {};
        if (act.bold != null) patch.bold = Boolean(act.bold);
        if (act.italic != null) patch.italic = Boolean(act.italic);
        if (act.color) patch.color = String(act.color);
        if (act.fontName || act.font) patch.fontName = String(act.fontName || act.font);
        const parsedSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
        if (parsedSz != null) patch.size = parsedSz;
        const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
        const res = await this.styleTextMatches(findStr, patch, { pageIndex: scope.pageIndex, targetId: scope.targetId });
        recordIdMap(res.idMap);
        if (res.styled > 0) {
          if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
          recordOk(type, `已为「${findStr}」设置局部样式（共 ${res.styled} 处）`);
        } else {
          recordFail(type, `未在页面找到「${findStr}」（未设置局部样式）`);
        }
      } else if (type === 'delete_paragraph') {
        const rawTarget = String(act.text || act.find || act.target || act.id || '').trim();
        const targetText = resolveTargetId(rawTarget);
        if (!targetText && act.paraIndex == null) {
          recordFail(type, 'delete_paragraph 缺少 target/paraIndex 参数，跳过');
          continue;
        }
        const idClean = targetText.replace(/^#/, '');
        let deletedById = false;
        if (act.paraIndex != null && Number(act.paraIndex) >= 1) {
          const pi = act.page != null && Number(act.page) >= 1
            ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
            : (this.pageIndex || 0);
          const parsed = await this._ensurePageParsed(pi);
          if (parsed) {
            const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
              .slice()
              .sort((a, b) => (Math.abs((a.box?.y || 0) - (b.box?.y || 0)) > 2 ? (a.box?.y || 0) - (b.box?.y || 0) : (a.box?.x || 0) - (b.box?.x || 0)));
            const hit = blocks[Number(act.paraIndex) - 1];
            if (hit && hit.ids && hit.ids.length) {
              setFocus(pi, hit.box ? { x: hit.box.x, y: hit.box.y, w: hit.box.w, h: 0 } : null);
              await this.deleteObjectById(pi, String(hit.ids[0]), hit.ids);
              recordOk(type, `已删除第 ${pi + 1} 页第 ${act.paraIndex} 段`);
              deletedById = true;
            }
          }
        }
        if (!deletedById && /^\d+$/.test(idClean)) {
          for (let pi = 0; pi < this.session.pages.length; pi++) {
            const parsed = await this._ensurePageParsed(pi);
            if (!parsed) continue;
            const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
            const hit = blocks.find((b) => (b.ids || []).map(String).includes(idClean));
            if (hit) {
              setFocus(pi, hit.box ? { x: hit.box.x, y: hit.box.y, w: hit.box.w, h: 0 } : null);
              await this.deleteObjectById(pi, idClean, hit.ids);
              recordOk(type, `已删除段落 #${idClean}`);
              deletedById = true;
              break;
            }
          }
        }
        if (!deletedById && targetText) {
          const res = await this.replaceAllMatches(targetText, '', { fuzzySpace: true });
          recordIdMap(res.idMap);
          if (res.replaced > 0) {
            if (res.firstHit) setFocus(res.firstHit.pageIndex, { x: res.firstHit.box.x, y: res.firstHit.box.y, w: res.firstHit.box.w, h: 0 });
            recordOk(type, `已删除段落「${targetText}」`);
          } else {
            recordFail(type, `未在页面找到「${targetText}」（未删除）`);
          }
        } else if (!deletedById) {
          recordFail(type, '未找到要删除的目标段落');
        }
      } else if (type === 'add_watermark') {
        const prev = this._lastWatermarkConfig || {};
        const wmText = act.text || act.content || prev.text || '内部资料 · 请勿外传';
        const parsedWmSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, true);
        const explicitPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : '');
        let nextScope;
        let nextPages;
        if (explicitPages) {
          nextScope = 'custom';
          nextPages = explicitPages;
        } else if (act.scope && act.scope !== 'custom') {
          nextScope = act.scope;
          nextPages = '';
        } else {
          nextScope = prev.scope || 'all';
          nextPages = prev.pages || '';
        }
        let wmOpacity = act.opacity != null && Number.isFinite(Number(act.opacity)) ? Number(act.opacity) : (prev.opacity != null ? prev.opacity : 0.28);
        if (wmOpacity > 1) wmOpacity = Math.min(1, wmOpacity / 100);
        const wmIds = await this.addWatermarkAnnot({
          text: wmText,
          fontName: act.fontName || act.font || prev.fontName || 'SimHei',
          size: parsedWmSz != null ? parsedWmSz : (prev.size || 14),
          bold: act.bold != null ? act.bold !== false : (prev.bold !== undefined ? prev.bold : true),
          italic: act.italic != null ? Boolean(act.italic) : Boolean(prev.italic),
          underline: act.underline != null ? Boolean(act.underline) : Boolean(prev.underline),
          color: act.color || prev.color || '#64748b',
          angle: act.angle != null && Number.isFinite(Number(act.angle)) ? Number(act.angle) : (prev.angle != null ? prev.angle : -45),
          opacity: wmOpacity,
          vAlign: act.vAlign || prev.vAlign || 'middle',
          hAlign: act.hAlign || prev.hAlign || 'center',
          scope: nextScope,
          pages: nextPages,
          append: Boolean(act.append),
        }, !act.append);
        if (wmIds && wmIds.length) {
          setFocus(firstPageIdxFromScope(nextScope, nextPages), 110);
          recordOk(type, `已设置水印「${wmText}」${nextScope === 'custom' && nextPages ? `（第 ${nextPages} 页）` : ''}`);
        } else {
          recordFail(type, 'add_watermark 未匹配到有效页面（未添加）');
        }
      } else if (type === 'remove_watermark') {
        const delPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : '');
        const delScope = delPages ? 'custom' : (act.scope || 'all');
        await this.removeWatermarks({ scope: delScope, pages: delPages });
        if (delScope === 'all') this._lastWatermarkConfig = null;
        logs.push(delScope === 'custom' ? `已清除第 ${delPages} 页水印` : '已清除水印');
        executed++;
      } else if (type === 'add_header_footer') {
        const prev = this._lastHeaderFooterConfig || {};
        const hfPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : (act.scope && act.scope !== 'custom' ? '' : (prev.pages || '')));
        const hfScope = hfPages ? 'custom' : (act.scope || prev.scope || 'all');
        const hfSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
        // 兼容大模型常见的多种传参格式：扁平 headerCenter/footerCenter、嵌套 header:{left,center,right}、简写 header:"..."/footer:"..."/text:"..."
        const hdrObj = act.header && typeof act.header === 'object' ? act.header : null;
        const ftrObj = act.footer && typeof act.footer === 'object' ? act.footer : null;
        const hdrStr = typeof act.header === 'string' ? act.header : (typeof act.headerText === 'string' ? act.headerText : null);
        const ftrStr = typeof act.footer === 'string' ? act.footer : (typeof act.footerText === 'string' ? act.footerText : null);
        let hLeft = act.headerLeft != null ? act.headerLeft : (hdrObj && hdrObj.left != null ? hdrObj.left : (prev.headerLeft || ''));
        let hCenter = act.headerCenter != null ? act.headerCenter : (hdrObj && hdrObj.center != null ? hdrObj.center : (hdrStr != null ? hdrStr : (prev.headerCenter || '')));
        let hRight = act.headerRight != null ? act.headerRight : (hdrObj && hdrObj.right != null ? hdrObj.right : (prev.headerRight || ''));
        let fLeft = act.footerLeft != null ? act.footerLeft : (ftrObj && ftrObj.left != null ? ftrObj.left : (prev.footerLeft || ''));
        let fCenter = act.footerCenter != null ? act.footerCenter : (ftrObj && ftrObj.center != null ? ftrObj.center : (ftrStr != null ? ftrStr : (prev.footerCenter || '')));
        let fRight = act.footerRight != null ? act.footerRight : (ftrObj && ftrObj.right != null ? ftrObj.right : (prev.footerRight || ''));
        if (!String(hLeft || hCenter || hRight || fLeft || fCenter || fRight).trim()) {
          const fallbackTxt = String(act.text || act.content || '').trim();
          if (fallbackTxt) hCenter = fallbackTxt;
        }
        const hfIds = await this.addHeaderFooter({
          headerLeft: hLeft,
          headerCenter: hCenter,
          headerRight: hRight,
          footerLeft: fLeft,
          footerCenter: fCenter,
          footerRight: fRight,
          fontName: act.fontName || prev.fontName || 'SimSun',
          size: hfSz != null ? hfSz : (prev.size || 3.2),
          bold: act.bold != null ? Boolean(act.bold) : Boolean(prev.bold),
          italic: act.italic != null ? Boolean(act.italic) : Boolean(prev.italic),
          underline: act.underline != null ? Boolean(act.underline) : Boolean(prev.underline),
          color: act.color || prev.color || '#475569',
          marginTop: act.marginTop != null ? Number(act.marginTop) : prev.marginTop,
          marginBottom: act.marginBottom != null ? Number(act.marginBottom) : prev.marginBottom,
          marginLeft: act.marginLeft != null ? Number(act.marginLeft) : prev.marginLeft,
          marginRight: act.marginRight != null ? Number(act.marginRight) : prev.marginRight,
          scope: hfScope,
          pages: hfPages,
        }, true);
        if (hfIds && hfIds.length) {
          const hasHdr = Boolean(String(hLeft || hCenter || hRight).trim());
          setFocus(firstPageIdxFromScope(hfScope, hfPages), hasHdr ? 10 : 275);
          recordOk(type, hfScope === 'custom' && hfPages ? `已更新第 ${hfPages} 页页眉页脚` : '已更新页眉页脚');
        } else {
          recordFail(type, 'add_header_footer 缺少页眉或页脚文字内容（未添加，请传入 headerCenter/footerCenter 等文字）');
        }
      } else if (type === 'remove_header_footer') {
        const delPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : '');
        const delScope = delPages ? 'custom' : (act.scope || 'all');
        await this.removeHeaderFooter({ scope: delScope, pages: delPages });
        if (delScope === 'all') this._lastHeaderFooterConfig = null;
        logs.push(delScope === 'custom' ? `已删除第 ${delPages} 页页眉页脚` : '已删除页眉页脚');
        executed++;
      } else if (type === 'add_page_numbers') {
        const prev = this._lastPageNumberConfig || {};
        const fmtStr = act.format || prev.format || 'page-n-of-total';
        const pnPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : (act.scope && act.scope !== 'custom' ? '' : (prev.pages || '')));
        const pnScope = pnPages ? 'custom' : (act.scope || prev.scope || 'all');
        const pnSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
        const posStr = String(act.position || `${prev.vPos || 'bottom'}-${prev.hAlign || 'center'}`).toLowerCase();
        const vPos = posStr.startsWith('top') ? 'top' : 'bottom';
        const hAlign = posStr.endsWith('left') ? 'left' : (posStr.endsWith('right') ? 'right' : 'center');
        const startNumber = act.startNumber != null
          ? Math.max(1, Number(act.startNumber) || 1)
          : (act.startNum != null ? Math.max(1, Number(act.startNum) || 1) : (prev.startNumber || 1));
        const skipFirst = act.skipFirst != null
          ? Boolean(act.skipFirst)
          : (act.skipFirstPage != null ? Boolean(act.skipFirstPage) : Boolean(prev.skipFirst));
        const pnIds = await this.addPageNumbers({
          format: fmtStr,
          vPos,
          hAlign,
          fontName: act.fontName || prev.fontName || 'SimSun',
          size: pnSz != null ? pnSz : (prev.size || 3.2),
          bold: act.bold != null ? Boolean(act.bold) : Boolean(prev.bold),
          color: act.color || prev.color || '#475569',
          startNumber,
          skipFirst,
          scope: pnScope,
          pages: pnPages,
        }, true);
        if (pnIds && pnIds.length) {
          setFocus(firstPageIdxFromScope(pnScope, pnPages), vPos === 'top' ? 10 : 275);
          recordOk(type, `已设置页码（${fmtStr}）`);
        } else {
          recordFail(type, 'add_page_numbers 未匹配到有效页码（未设置）');
        }
      } else if (type === 'remove_page_numbers') {
        const delPages = act.pages != null && String(act.pages).trim() !== ''
          ? (Array.isArray(act.pages) ? act.pages.join(',') : String(act.pages).trim())
          : (act.page != null && Number(act.page) >= 1 ? String(act.page) : '');
        const delScope = delPages ? 'custom' : (act.scope || 'all');
        await this.removePageNumbers({ scope: delScope, pages: delPages });
        if (delScope === 'all') this._lastPageNumberConfig = null;
        logs.push(delScope === 'custom' ? `已删除第 ${delPages} 页页码` : '已删除页码');
        executed++;
      } else if (type === 'format_paragraph') {
        const parsedSz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false);
        const fmtPageIdx = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : undefined;
        const resolvedTarget = resolveTargetId(act.target || act.find || act.text || '');
        const rawIndent = act.firstLineIndentChars != null ? act.firstLineIndentChars : (act.firstLineIndent != null ? act.firstLineIndent : act.indent);
        const res = await this.formatParagraphs({
          pageIndex: fmtPageIdx,
          paraIndex: act.paraIndex != null && Number(act.paraIndex) >= 1 ? Number(act.paraIndex) : undefined,
          target: resolvedTarget,
          firstLineIndentChars: rawIndent != null ? Number(rawIndent) : undefined,
          lineHeight: act.lineHeight != null ? Number(act.lineHeight) : undefined,
          align: act.align || undefined,
          fontName: act.fontName || act.font || undefined,
          size: parsedSz,
          bold: act.bold != null ? Boolean(act.bold) : undefined,
          italic: act.italic != null ? Boolean(act.italic) : undefined,
          color: act.color || undefined,
          x: act.x != null ? Number(act.x) : undefined,
          y: act.y != null ? Number(act.y) : undefined,
          w: act.w != null ? Number(act.w) : undefined,
          alignTo: act.alignTo || undefined,
          edge: act.edge || undefined,
          matchWidth: act.matchWidth != null ? Boolean(act.matchWidth) : undefined,
          flowMode: ['parallel', 'above', 'below'].includes(act.flowMode) ? act.flowMode : undefined,
        });
        recordIdMap(res.idMap);
        if (res.count > 0) {
          if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
          const parts = [];
          if (act.alignTo) {
            const refLabel = act.alignTo === 'prev' ? '前一段' : act.alignTo === 'next' ? '后一段' : '目标段';
            const edgeLabel = act.edge === 'right' ? '右对齐' : act.edge === 'center' ? '居中对齐' : act.edge === 'width' ? '等宽对齐' : '左对齐';
            parts.push(`与${refLabel}${edgeLabel}`);
          }
          if (act.matchWidth && act.edge !== 'width') parts.push('宽度一致');
          if (act.x != null) parts.push(`左位置 ${act.x}mm`);
          if (act.w != null) parts.push(`宽度 ${act.w}mm`);
          if (act.firstLineIndentChars != null) parts.push(`首行缩进 ${act.firstLineIndentChars} 字符`);
          if (act.lineHeight != null) parts.push(`行高 ${act.lineHeight} 倍`);
          if (act.align) parts.push(`对齐 ${act.align}`);
          if (act.fontName) parts.push(`字体 ${act.fontName}`);
          if (parsedSz != null) parts.push(`字号 ${parsedSz}mm`);
          if (act.bold != null) parts.push(act.bold ? '加粗' : '取消加粗');
          if (act.italic != null) parts.push(act.italic ? '斜体' : '取消斜体');
          if (act.color) parts.push(`颜色 ${act.color}`);
          if (['parallel', 'above', 'below'].includes(act.flowMode)) {
            parts.push(act.flowMode === 'above' ? '置于上方' : act.flowMode === 'below' ? '置于下方' : '平行排版');
          }
          recordOk(type, `已格式化 ${res.count} 个段落${parts.length ? '（' + parts.join('、') + '）' : ''}`);
        } else {
          recordFail(type, `未找到要格式化的目标段落「${resolvedTarget || act.paraIndex || ''}」（未修改）`);
        }
      } else if (type === 'insert_text_after') {
        const rawTextVal = act.text || act.content || act.newText || act.value || '';
        const rawParaText = String(rawTextVal).replace(/\r\n?/g, '\n');
        const subParas = rawParaText.split('\n').map((s) => s.trim()).filter(Boolean);
        if (!subParas.length) {
          recordFail(type, 'insert_text_after 缺少 text 内容参数，跳过');
          continue;
        }
        const targetRaw = resolveTargetId(act.target || act.after || act.find || '');
        let targetPi = this.pageIndex || 0;
        let insertX = 28;
        let insertY = 60;
        let boxW = 156;
        let targetBottomY = 0;
        let refBlk = null;
        if (targetRaw) {
          const idClean = targetRaw.replace(/^#/, '');
          const isIdQuery = /^\d+$/.test(idClean);
          const normS = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
          const nt = normS(targetRaw);
          outer: for (let pi = 0; pi < this.session.pages.length; pi++) {
            const parsed = await this._ensurePageParsed(pi);
            if (!parsed) continue;
            const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
              .slice()
              .sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
            for (const blk of blocks) {
              if (isIdQuery && (blk.ids || []).map(String).includes(idClean)) {
                targetPi = pi;
                refBlk = blk;
                break outer;
              }
              const full = (blk.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('');
              if (full.includes(targetRaw) || (nt && normS(full).includes(nt))) {
                targetPi = pi;
                refBlk = blk;
                break outer;
              }
            }
          }
        }
        // 未指定或未命中 target 时，自动取当前页视觉最后一段作为参考段，继承其位置、宽度、字体与字号
        if (!refBlk) {
          const parsedCur = await this._ensurePageParsed(targetPi);
          if (parsedCur) {
            const blocks = collectPageParagraphs(parsedCur, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
              .slice()
              .sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
            if (blocks.length) refBlk = blocks[blocks.length - 1];
          }
        }
        const refRun = refBlk && refBlk.lines && refBlk.lines[0] && refBlk.lines[0].runs && refBlk.lines[0].runs[0];
        const slotTarget = this.pageSlots[targetPi] || this.pageSlots[0];
        const pageW = (slotTarget && slotTarget.box && slotTarget.box.w) || 210;
        const pageH = (slotTarget && slotTarget.box && slotTarget.box.h) || 297;
        // AI 新增段落默认按页面最大版心占满、左对齐、不继承前后段缩进/颜色/粗斜体，仅继承前后段落字体与字号
        insertX = act.x != null ? Number(act.x) : 28;
        boxW = act.w != null ? Number(act.w) : Math.max(80, pageW - insertX - 26);
        if (refBlk && refBlk.box) {
          targetBottomY = refBlk.box.y + refBlk.box.h;
          insertY = targetBottomY + Math.max(4.5, ((refRun && refRun.size) || (refBlk && refBlk.size) || 4.2) * 1.0);
        }
        const inheritedFont = (refRun && (refRun.forceFontName || refRun.fontName)) || (refBlk && refBlk.fontName) || 'FangSong';
        const inheritedSize = (refRun && refRun.size) || (refBlk && refBlk.size) || 5.64;
        const fontName = act.fontName || act.font || inheritedFont;
        const sz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false) || inheritedSize;
        const color = act.color || '#000000';
        const rawInd = act.firstLineIndentChars != null ? act.firstLineIndentChars : (act.firstLineIndent != null ? act.firstLineIndent : act.indent);
        const indentChars = rawInd != null ? Math.max(0, Number(rawInd) || 0) : 0;
        const lh = Number(act.lineHeight) > 0 ? Number(act.lineHeight) : 1.5;

        // 先将目标段落下方所有已有段落整体下移，保证新插入段落严格排在目标段之后、不会被后续段落“反超”
        const estStep = sz * lh;
        const estSubHeights = subParas.map((txt) => {
          const charsPerLine = Math.max(6, Math.floor((boxW - indentChars * sz) / sz));
          const lines = Math.max(1, Math.ceil(txt.length / charsPerLine));
          return lines * estStep;
        });
        const totalInsertH = estSubHeights.reduce((a, b) => a + b + 2.5, 0) + 4;
        const parsedTarget = await this._ensurePageParsed(targetPi);
        if (parsedTarget && targetBottomY > 0) {
          const existingBlocks = collectPageParagraphs(parsedTarget, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
          const shiftedIds = new Set();
          for (const eb of existingBlocks) {
            if (!eb.box || eb.rotationDeg) continue;
            const ebTxt = (eb.lines || []).map((ln) => (ln.runs || []).map((r) => r.text || '').join('')).join('').trim();
            if (eb.box.y >= pageH - 34 && /^[\s—\-–\d页共第/]+$/.test(ebTxt)) continue;
            if (eb.box.y >= targetBottomY - 1.0) {
              for (const id of eb.ids || []) {
                if (!shiftedIds.has(String(id))) {
                  shiftedIds.add(String(id));
                  await this.session.shiftObjectY(targetPi, String(id), totalInsertH);
                }
              }
            }
          }
        }

        const newIds = [];
        let curY = insertY;
        for (let si = 0; si < subParas.length; si++) {
          const cleanTxt = indentChars > 0 ? subParas[si].replace(/^[ \u3000]+/, '') : subParas[si];
          const nid = await this.session.insertTextObject(targetPi, {
            text: cleanTxt,
            fontName,
            size: sz,
            color,
            bold: Boolean(act.bold),
            italic: Boolean(act.italic),
            align: act.align || 'left',
            box: { x: insertX, y: curY, w: boxW, h: Math.max(10, estSubHeights[si]) },
          });
          newIds.push(String(nid));
          curY += estSubHeights[si] + Math.max(4.5, sz * 1.0);
        }
        await this._reloadAndRenderPage(targetPi);
        // 临时隔离新插入段落 ID，防止 formatParagraphs 在 collectPageParagraphs 时把新段与上一段误合并成同一段
        for (const nid of newIds) {
          this.freeTextBoxIds.add(nid);
          try {
            await this.formatParagraphs({
              pageIndex: targetPi,
              objId: nid,
              w: boxW,
              firstLineIndentChars: indentChars > 0 ? indentChars : undefined,
              lineHeight: lh,
              align: act.align || undefined,
            });
          } finally {
            this.freeTextBoxIds.delete(nid);
          }
        }
        setFocus(targetPi, { x: insertX, y: insertY, w: boxW, h: Math.max(12, totalInsertH - 4) });
        logs.push(subParas.length > 1 ? `已在指定段落后插入 ${subParas.length} 个新段落` : '已在指定段落后插入新段落');
        executed++;
      } else if (type === 'append_paragraph') {
        const rawAppendTxt = act.text || act.content || act.newText || act.value || '';
        if (!String(rawAppendTxt).trim()) {
          recordFail(type, 'append_paragraph 缺少 text 内容参数，跳过');
          continue;
        }
        // 默认追加到文档最后一页（若指令显式指定 page 则追加到指定页），避免用户在第 1 页浏览时误插到第 1 页覆盖图文
        const defaultPi = Math.max(0, this.session.pages.length - 1);
        const curPi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, defaultPi)
          : defaultPi;
        let targetPi = curPi;
        const parsed = await this._ensurePageParsed(curPi);
        const slot = this.pageSlots[curPi] || this.pageSlots[0];
        const bw = slot ? slot.box.w : 210;
        const bh = slot ? slot.box.h : 297;
        // 自动继承当前页最后一段的左边界、宽度、字体、字号、颜色与首行缩进
        let maxY = 34;
        let lastBlk = null;
        if (parsed) {
          const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds())
            .slice()
            .sort((a, b) => (a.box?.y || 0) - (b.box?.y || 0));
          for (const b of blocks) {
            if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 34) {
              maxY = b.box.y + b.box.h;
              lastBlk = b;
            }
          }
        }
        const refRun = lastBlk && lastBlk.lines && lastBlk.lines[0] && lastBlk.lines[0].runs && lastBlk.lines[0].runs[0];
        // AI 追加段落默认按最大版心占满、左对齐、不继承缩进/颜色/粗斜体，仅继承前后段落的字体与字号
        const fontName = act.fontName || act.font || (refRun && (refRun.forceFontName || refRun.fontName)) || (lastBlk && lastBlk.fontName) || 'FangSong';
        const inheritedSize = (refRun && refRun.size) || (lastBlk && lastBlk.size) || 5.64;
        const sz = parseFontSizeMm(act.size != null ? act.size : act.fontSize, false) || inheritedSize;
        const color = act.color || '#000000';
        const rawInd = act.firstLineIndentChars != null ? act.firstLineIndentChars : (act.firstLineIndent != null ? act.firstLineIndent : act.indent);
        const indentChars = rawInd != null ? Math.max(0, Number(rawInd) || 0) : 0;
        const lh = Number(act.lineHeight) > 0 ? Number(act.lineHeight) : 1.5;
        let paraText = String(rawAppendTxt);
        if (indentChars > 0) paraText = paraText.replace(/^[ \u3000]+/, '');

        let targetY = maxY + Math.max(6.5, sz * 1.35);
        // 同时考虑本页图片/图形底边，避免追加段压住图文页底部图片
        const pageObjsForAppend = parsed ? await this.getPageObjects(targetPi) : [];
        for (const po of pageObjsForAppend) {
          if (po && po.type !== 'text' && po.box && po.box.y < bh - 34 && po.box.y + po.box.h + 5 > targetY) {
            targetY = po.box.y + po.box.h + 5;
          }
        }
        if (targetY > bh - 45) {
          await this.addBlankPage();
          targetPi = this.pageIndex;
          targetY = 37;
        }
        const insertX = act.x != null ? Number(act.x) : 28;
        const boxW = act.w != null ? Number(act.w) : Math.max(80, bw - insertX - 26);
        const newId = await this.session.insertTextObject(targetPi, {
          text: paraText,
          fontName,
          size: sz,
          color,
          bold: Boolean(act.bold),
          italic: Boolean(act.italic),
          align: act.align || 'left',
          box: { x: insertX, y: targetY, w: boxW, h: Math.max(12, sz * lh) },
        });
        await this._reloadAndRenderPage(targetPi);
        // 临时隔离新段 ID，防止与上一段落误合并
        this.freeTextBoxIds.add(String(newId));
        try {
          await this.formatParagraphs({
            pageIndex: targetPi,
            objId: String(newId),
            w: boxW,
            firstLineIndentChars: indentChars > 0 ? indentChars : undefined,
            lineHeight: lh,
            align: act.align || undefined,
          });
        } finally {
          this.freeTextBoxIds.delete(String(newId));
        }
        setFocus(targetPi, { x: insertX, y: targetY, w: boxW, h: Math.max(12, sz * lh) });
        logs.push(indentChars > 0 ? `已追加新段落（首行缩进 ${indentChars} 字符）` : '已追加新段落');
        executed++;
      } else if (type === 'update_metadata') {
        await this.updateDocumentMetadata({
          title: act.title,
          author: act.author,
          subject: act.subject,
          keywords: act.keywords,
        });
        logs.push('已更新文档元数据');
        executed++;
      } else if (type === 'rotate_page') {
        const deg = Number(act.deg != null ? act.deg : (act.angle != null ? act.angle : act.degrees)) || 90;
        if (act.scope === 'all') {
          const total = this.session.pages.length;
          for (let pi = 0; pi < total; pi++) {
            const prevRot = this._pageRotations.get(pi) || 0;
        this._pageRotations.set(pi, ((prevRot + deg) % 360 + 360) % 360);
        await this.session.rotatePage(pi, deg);
          }
          this._pushHistory();
          await this._reloadAllPages();
          this._emitState();
          logs.push(`已将全部 ${total} 页旋转 ${deg}°`);
        } else {
          if (act.page != null && Number(act.page) >= 1) {
            const pi = clamp(Number(act.page) - 1, 0, this.session.pages.length - 1);
            this.pageIndex = pi;
          }
          await this.rotateCurrentPage(deg);
          setFocus(this.pageIndex, null);
          logs.push(`已旋转第 ${this.pageIndex + 1} 页 ${deg}°`);
        }
        executed++;
      } else if (type === 'add_blank_page') {
        await this.addBlankPage();
        setFocus(this.pageIndex, null);
        logs.push('已新增空白页');
        executed++;
      } else if (type === 'delete_page') {
        if (this.session.pages.length <= 1) {
          logs.push('文档仅剩 1 页，无法删除');
        } else {
          if (act.page != null && Number(act.page) >= 1) {
            this.pageIndex = clamp(Number(act.page) - 1, 0, this.session.pages.length - 1);
          }
          const delNo = this.pageIndex + 1;
          await this.deleteCurrentPage();
          logs.push(`已删除第 ${delNo} 页`);
          executed++;
        }
      } else if (type === 'move_page') {
        const total = this.session.pages.length;
        if (act.from != null && act.to != null) {
          const fromIdx = clamp(Number(act.from) - 1, 0, total - 1);
          const toIdx = clamp(Number(act.to) - 1, 0, total - 1);
          if (fromIdx !== toIdx) {
            this.pageIndex = fromIdx;
            const step = toIdx > fromIdx ? 1 : -1;
            for (let k = fromIdx; k !== toIdx; k += step) {
              await this.moveCurrentPage(step);
            }
            logs.push(`已将第 ${fromIdx + 1} 页移至第 ${toIdx + 1} 页`);
            executed++;
          }
        } else {
          const delta = Number(act.delta) < 0 ? -1 : 1;
          await this.moveCurrentPage(delta);
          logs.push(delta < 0 ? '已将当前页上移一页' : '已将当前页下移一页');
          executed++;
        }
      } else if (type === 'go_to_page') {
        const p = clamp((Number(act.page) || 1) - 1, 0, Math.max(0, this.session.pages.length - 1));
        await this.goToPage(p);
        logs.push(`已跳转至第 ${p + 1} 页`);
        executed++;
      } else if (type === 'annotate_text') {
        const q = String(act.find || act.text || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : '')).trim();
        const kind = ['highlight', 'underline', 'strikeout'].includes(act.kind) ? act.kind : 'highlight';
        const defaultColors = { highlight: '#ffdd00', underline: '#16a34a', strikeout: '#dc2626' };
        const color = act.color || defaultColors[kind];
        if (!q) {
          recordFail(type, 'annotate_text 缺少 text/find 参数，跳过');
          continue;
        }
        const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
        await this.findText(q);
        const rawHits = (this._findMatches || []).slice();
        this.clearFindHighlights();
        const hits = filterFindHitsByScope(rawHits, scope);
        if (!hits.length) {
          recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : '页面'}找到「${q}」（未添加批注）`);
        } else {
          const touched = new Set();
          for (const m of hits) {
            const rects = Array.isArray(m.rects) && m.rects.length ? m.rects : [m.rect];
            await this.session.addAnnotation(m.pageIndex, {
              kind,
              rects,
              color,
              remark: act.remark || q.slice(0, 60),
            });
            touched.add(m.pageIndex);
          }
          this._pushHistory();
          for (const pi of touched) await this._reloadAndRenderPage(pi);
          this._emitState();
          const firstHitRect = (hits[0].rects && hits[0].rects[0]) || hits[0].rect;
          setFocus(hits[0].pageIndex, firstHitRect || null);
          const kindLabel = kind === 'underline' ? '下划线' : kind === 'strikeout' ? '删除线' : '高亮';
          recordOk(type, `已为「${q}」添加${kindLabel}批注（共 ${hits.length} 处）`);
        }
      } else if (type === 'add_note') {
        const remark = String(act.text || act.remark || act.content || '').trim();
        if (!remark) {
          recordFail(type, 'add_note 缺少 text 参数，跳过');
          continue;
        }
        const pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        const slot = this.pageSlots[pi] || this.pageSlots[0];
        const pb = (slot && slot.box) || { w: 210, h: 297 };
        const box = {
          x: act.x != null ? Number(act.x) : Math.max(20, pb.w - 64),
          y: act.y != null ? Number(act.y) : 36,
          w: 46,
          h: 14,
        };
        await this.session.addAnnotation(pi, {
          kind: 'note',
          box,
          remark,
          color: act.color || '#eab308',
        });
        this._pushHistory();
        await this._reloadAndRenderPage(pi);
        this._emitState();
        setFocus(pi, box);
        logs.push(`已在第 ${pi + 1} 页添加便签「${remark.slice(0, 16)}${remark.length > 16 ? '…' : ''}」`);
        executed++;
      } else if (type === 'clear_annotations') {
        const cat = String(act.category || 'all').toLowerCase();
        const isSys = (a) => a.category === 'watermark' || a.category === 'header-footer' || a.category === 'page-number';
        const targetAnnotId = act.id != null ? String(act.id).trim() : (act.annotId != null ? String(act.annotId).trim() : '');
        const listAnn = this.session.getAnnotations().filter((a) => {
          if (isSys(a)) return false;
          if (targetAnnotId) return String(a.id) === targetAnnotId;
          return cat === 'all' || this._normalizeAnnotCategory(a) === cat || a.category === cat;
        });
        if (!listAnn.length) {
          logs.push('当前没有可清除的批注');
        } else {
          const touched = new Set();
          for (const a of listAnn) {
            await this.session.deleteAnnotation(a.pageIndex, a.id, a.annotPath);
            touched.add(a.pageIndex);
          }
          this._pushHistory();
          for (const pi of touched) await this._reloadAndRenderPage(pi);
          this._emitState();
          logs.push(`已清除 ${listAnn.length} 条批注`);
          executed++;
        }
      } else if (type === 'add_red_header') {
        const pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : 0;
        const issuerStr = String(act.issuer || act.title || act.text || act.org || '某某单位文件').trim();
        const docNumStr = String(act.docNumber || act.docNo || '').trim();
        const signerStr = String(act.signer || '').trim();
        const withStar = act.withStar !== false;
        const slot = this.pageSlots[pi] || this.pageSlots[0];
        const pageW = (slot && slot.box && slot.box.w) || 210;
        const marginL = 28;
        const contentW = Math.max(80, pageW - 54);
        const len = Array.from(issuerStr).length;
        const redSize = len <= 9 ? 13.2 : len <= 12 ? 11.2 : len <= 16 ? 9.2 : 7.8;

        const topY = 20;
        const issuerH = redSize * 1.32;
        const docNumY = topY + issuerH + 3.0;
        const lineY = (docNumStr || signerStr) ? (docNumY + 9.2) : (topY + issuerH + 4.5);
        const headerBottomY = lineY + 6.5;

        // 直接遍历页面底层全部原始图层对象（含同段拆分的多个 TextObject、图片、矢量线），整体下移，绝不遗漏任何图元
        const parsedPage = await this._ensurePageParsed(pi);
        const rawObjs = [];
        if (parsedPage && Array.isArray(parsedPage.layers)) {
          for (const layer of parsedPage.layers) {
            for (const obj of layer.objects || []) {
              if (obj && obj.id != null) rawObjs.push(obj);
            }
          }
        }
        let minObjY = Infinity;
        for (const o of rawObjs) {
          const b = o.boundary;
          if (b && Number.isFinite(b.y) && b.y < minObjY) minObjY = b.y;
        }
        if (Number.isFinite(minObjY) && minObjY < headerBottomY + 2) {
          const shiftDy = (headerBottomY + 4) - minObjY;
          const shiftedIds = new Set();
          for (const o of rawObjs) {
            const oid = String(o.id);
            if (!shiftedIds.has(oid)) {
              shiftedIds.add(oid);
              await this.session.shiftObjectY(pi, oid, shiftDy);
            }
          }
          const pageAnnots = (this.session.getAnnotations ? this.session.getAnnotations() : [])
            .filter((a) => a.pageIndex === pi && !this._isSystemAnnot(a));
          for (const a of pageAnnots) {
            await this.session.shiftAnnotationY(pi, a.id, shiftDy, a.annotPath);
          }
        }

        // 1. 发文机关标志（GB/T 9704 红色居中大字）
        await this.session.insertTextObject(pi, {
          text: issuerStr,
          fontName: 'SimSun',
          size: redSize,
          color: '#CC0000',
          bold: true,
          align: 'center',
          box: { x: marginL, y: topY, w: contentW, h: issuerH },
        });

        // 2. 发文字号与可选签发人
        if (docNumStr && signerStr) {
          await this.session.insertTextObject(pi, {
            text: docNumStr,
            fontName: 'FangSong',
            size: 5.2,
            color: '#000000',
            align: 'left',
            box: { x: marginL, y: docNumY, w: contentW * 0.6, h: 6.8 },
          });
          await this.session.insertTextObject(pi, {
            text: `签发人：${signerStr}`,
            fontName: 'FangSong',
            size: 5.2,
            color: '#000000',
            align: 'right',
            box: { x: marginL + contentW * 0.4, y: docNumY, w: contentW * 0.6, h: 6.8 },
          });
        } else if (docNumStr || signerStr) {
          await this.session.insertTextObject(pi, {
            text: docNumStr || `签发人：${signerStr}`,
            fontName: 'FangSong',
            size: 5.2,
            color: '#000000',
            align: 'center',
            box: { x: marginL, y: docNumY, w: contentW, h: 6.8 },
          });
        }

        // 3. 红色分隔线（含可选居中五角星 ★，位于文号下方）
        const lw = 0.7;
        if (withStar) {
          const starSize = 5.0;
          const gapW = starSize + 3.0;
          const halfW = Math.max(10, (contentW - gapW) / 2);
          await this.session.insertRectObject(pi, {
            box: { x: marginL, y: lineY, w: halfW, h: lw },
            fill: true,
            fillColor: '#CC0000',
            stroke: false,
          });
          await this.session.insertRectObject(pi, {
            box: { x: marginL + halfW + gapW, y: lineY, w: halfW, h: lw },
            fill: true,
            fillColor: '#CC0000',
            stroke: false,
          });
          // 使用标准矢量 PathObject 绘制五角星，避免作为 TextObject 被段落框误合并或跨平台缺字
          const rOut = starSize * 0.5;
          const rIn = rOut * 0.382;
          const cx = starSize * 0.5;
          const cy = starSize * 0.5;
          const starCmds = [];
          for (let k = 0; k < 10; k++) {
            const rad = (-Math.PI / 2) + (k * Math.PI) / 5;
            const rr = k % 2 === 0 ? rOut : rIn;
            const px = (cx + rr * Math.cos(rad)).toFixed(3);
            const py = (cy + rr * Math.sin(rad)).toFixed(3);
            starCmds.push(`${k === 0 ? 'M' : 'L'} ${px} ${py}`);
          }
          starCmds.push('C');
          await this.session.insertPathObject(pi, {
            box: { x: marginL + halfW + (gapW - starSize) / 2, y: lineY + lw / 2 - starSize / 2, w: starSize, h: starSize },
            fill: true,
            fillColor: '#CC0000',
            stroke: false,
            abbreviatedData: starCmds.join(' '),
          });
        } else {
          await this.session.insertRectObject(pi, {
            box: { x: marginL, y: lineY, w: contentW, h: lw },
            fill: true,
            fillColor: '#CC0000',
            stroke: false,
          });
        }

        // 已精确整体下移原页全部图元，此处不跑 relayoutDocument 避免把 ★ 与红线拆散
        await this._reloadAndRenderPage(pi);
        this._pushHistory();
        this._emitState();
        setFocus(pi, { x: marginL, y: topY, w: contentW, h: Math.max(16, headerBottomY - topY) });
        recordOk(type, `已插入红头「${issuerStr}」${docNumStr ? `（${docNumStr}）` : ''}`);
      } else if (type === 'add_footer_record') {
        const res = await this.addFooterRecord({
          cc: act.cc != null ? act.cc : (act.copyTo || ''),
          printOrg: act.printOrg != null ? act.printOrg : (act.org || act.issuer || ''),
          printDate: act.printDate != null ? act.printDate : (act.date || ''),
          page: act.page,
        });
        if (res && res.ok) {
          setFocus(res.page - 1, res.box || 255);
          recordOk(type, `已在第 ${res.page} 页底部添加国标版记`);
        } else {
          recordFail(type, (res && res.reason) || 'add_footer_record 缺少抄送/印发机关/印发日期内容');
        }
      } else if (type === 'insert_line') {
        const pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        const parsed = await this._ensurePageParsed(pi);
        const slot = this.pageSlots[pi] || this.pageSlots[0];
        const bw = slot ? slot.box.w : 210;
        const bh = slot ? slot.box.h : 297;
        let maxY = 34;
        if (parsed) {
          const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
          for (const b of blocks) {
            if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 26) maxY = b.box.y + b.box.h;
          }
        }
        const lw = Number(act.lineWidth) > 0 ? Number(act.lineWidth) : 0.7;
        const color = act.color || '#CC0000';
        await this.session.insertRectObject(pi, {
          box: { x: 28, y: act.y != null ? Number(act.y) : Math.min(bh - 35, maxY + 4), w: Math.max(80, bw - 54), h: lw },
          fill: true,
          fillColor: color,
          stroke: false,
        });
        this._pushHistory();
        await this._reloadAndRenderPage(pi);
        this._emitState();
        logs.push('已插入水平分隔线');
        executed++;
      } else if (type === 'append_table') {
        let rows = Array.isArray(act.rows) ? act.rows : (Array.isArray(act.data) ? act.data : (Array.isArray(act.cells) ? act.cells : []));
        if (Array.isArray(act.headers) && act.headers.length) {
          rows = [act.headers, ...rows];
        }
        if (!rows.length) {
          recordFail(type, 'append_table 缺少 rows 表格数据，跳过');
          continue;
        }
        const colCount = Math.max(1, ...rows.map((r) => (Array.isArray(r) ? r.length : 1)));
        // 默认追加到文档最后一页（若指定 page 则插入指定页）
        const lastPi = Math.max(0, this.session.pages.length - 1);
        const curPi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, lastPi)
          : lastPi;
        let targetPi = curPi;
        const parsed = await this._ensurePageParsed(curPi);
        const slot = this.pageSlots[curPi] || this.pageSlots[0];
        const bw = slot ? slot.box.w : 210;
        const bh = slot ? slot.box.h : 297;
        let maxY = 34;
        if (parsed) {
          const blocks = collectPageParagraphs(parsed, this.ofd.document, this.options.paragraphMode, this._getIsolatedTextIds());
          for (const b of blocks) {
            if (b.box && b.box.y + b.box.h > maxY && b.box.y < bh - 26) maxY = b.box.y + b.box.h;
          }
          const pObjs = await this.getPageObjects(curPi);
          for (const po of pObjs) {
            if (po && po.box && po.box.y < bh - 26 && po.box.y + po.box.h > maxY) maxY = po.box.y + po.box.h;
          }
        }
        const totalW = Math.max(80, bw - 54);
        const colW = totalW / colCount;
        const sz = Number(act.size) > 0 ? Number(act.size) : 4.2;
        const rowH = Math.max(9.5, sz * 2.2);
        let curY = maxY + 6;
        if (curY + rowH * rows.length > bh - 32 && maxY > 50) {
          await this.addBlankPage();
          targetPi = this.pageIndex;
          curY = 37;
        }
        for (let ri = 0; ri < rows.length; ri++) {
          const row = Array.isArray(rows[ri]) ? rows[ri] : [String(rows[ri])];
          const isHead = ri === 0 && act.headerRow !== false;
          for (let ci = 0; ci < colCount; ci++) {
            const cx = 28 + ci * colW;
            await this.session.insertRectObject(targetPi, {
              box: { x: cx, y: curY, w: colW, h: rowH },
              fill: isHead,
              fillColor: '#f1f5f9',
              stroke: true,
              strokeColor: '#334155',
              lineWidth: 0.25,
            });
            const cellText = row[ci] != null ? String(row[ci]) : '';
            if (cellText) {
              await this.session.insertTextObject(targetPi, {
                text: cellText,
                fontName: act.fontName || 'FangSong',
                size: sz,
                bold: isHead,
                color: '#000000',
                align: isHead ? 'center' : 'left',
                box: { x: cx + 2, y: curY + 2, w: Math.max(8, colW - 4), h: rowH - 3 },
              });
            }
          }
          curY += rowH;
        }
        this._pushHistory();
        await this._reloadAndRenderPage(targetPi);
        this._emitState();
        logs.push(`已追加 ${rows.length}×${colCount} 表格`);
        executed++;
      } else if (type === 'undo') {
        const steps = Math.max(1, Math.min(10, Number(act.steps) || 1));
        let done = 0;
        for (let s = 0; s < steps; s++) {
          if (this.history && this.history.canUndo()) {
            await this.undo();
            done++;
          }
        }
        logs.push(done > 0 ? `已撤销 ${done} 步` : '没有可撤销的操作');
        if (done > 0) executed++;
      } else if (type === 'redo') {
        const steps = Math.max(1, Math.min(10, Number(act.steps) || 1));
        let done = 0;
        for (let s = 0; s < steps; s++) {
          if (this.history && this.history.canRedo()) {
            await this.redo();
            done++;
          }
        }
        logs.push(done > 0 ? `已重做 ${done} 步` : '没有可重做的操作');
        if (done > 0) executed++;
      } else if (type === 'set_zoom') {
        const v = act.zoom || act.preset;
        if (v === 'fit-width' || v === 'fit-page') {
          const vw = (this.mountEl && this.mountEl.clientWidth) || 900;
          const vh = (this.mountEl && this.mountEl.clientHeight) || 700;
          await this.setZoomPreset(v, vw, vh);
          logs.push(`已切换缩放：${v === 'fit-width' ? '适应页宽' : '适应整页'}`);
        } else {
          let num = Number(v) || 1;
          if (num > 5) num = num / 100;
          await this.setZoom(clamp(num, 0.3, 3.0));
          logs.push(`已设置缩放 ${Math.round(this.zoom * 100)}%`);
        }
        executed++;
      } else if (type === 'check_compliance') {
        const rep = await this.checkArchiveCompliance();
        if (rep) {
          const passed = (rep.items || []).filter((i) => i.pass).length;
          const total = (rep.items || []).length;
          const warns = (rep.items || []).filter((i) => !i.pass).map((i) => i.name);
          logs.push(`合规检测：${passed}/${total} 项通过${warns.length ? '（待完善：' + warns.join('、') + '）' : '（全部合规）'}`);
          executed++;
        }
      } else if (type === 'export_document') {
        const fmtType = ['ofd', 'pdf', 'archive', 'print'].includes(act.format) ? act.format : 'ofd';
        if (this.options.onAiExport) {
          await this.options.onAiExport(fmtType);
          const lbl = { ofd: 'OFD', pdf: 'PDF', archive: 'OFD-A 归档包', print: '打印预览' }[fmtType];
          logs.push(`已触发导出：${lbl}`);
          executed++;
        } else {
          logs.push(`宿主未配置导出回调（${fmtType}）`);
        }
      } else if (type === 'redact_text') {
        const q = String(act.find || act.text || (act.target && !/^#?\d+$/.test(String(act.target).trim()) ? act.target : '')).trim();
        if (!q) {
          recordFail(type, 'redact_text 缺少 find/text 参数，跳过');
          continue;
        }
        const scope = resolveActionScope(act, { pageCount: this.session.pages.length, resolveTargetId });
        await this.findText(q);
        const rawHits = (this._findMatches || []).slice();
        this.clearFindHighlights();
        const hits = filterFindHitsByScope(rawHits, scope);
        if (!hits.length) {
          recordFail(type, `未在${scope.targetId ? `段落 #${scope.targetId}` : '页面'}找到「${q}」（未涂黑）`);
        } else {
          const fillColor = act.color || '#000000';
          const touched = new Set();
          for (const m of hits) {
            const rects = Array.isArray(m.rects) && m.rects.length ? m.rects : [m.rect];
            for (const r of rects) {
              await this.session.insertRectObject(m.pageIndex, {
                box: {
                  x: Math.max(0, r.x - 0.3),
                  y: Math.max(0, r.y - 0.3),
                  w: r.w + 0.6,
                  h: r.h + 0.6,
                },
                fill: true,
                fillColor,
                stroke: false,
              });
            }
            touched.add(m.pageIndex);
          }
          this._pushHistory();
          for (const pi of touched) await this._reloadAndRenderPage(pi);
          this._emitState();
          const firstRedRect = (hits[0].rects && hits[0].rects[0]) || hits[0].rect;
          setFocus(hits[0].pageIndex, firstRedRect || null);
          recordOk(type, `已涂黑脱敏「${q}」（共 ${hits.length} 处）`);
        }
      } else if (type === 'insert_rect') {
        const preset = ['rect', 'highlight', 'redact'].includes(act.preset) ? act.preset : 'rect';
        const pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        const slot = this.pageSlots[pi] || this.pageSlots[0];
        const pb = (slot && slot.box) || { w: 210, h: 297 };
        const bArr = Array.isArray(act.boundary) && act.boundary.length >= 4 ? act.boundary : null;
        const box = {
          x: act.x != null ? Number(act.x) : (bArr ? Number(bArr[0]) : Math.max(18, pb.w * 0.15)),
          y: act.y != null ? Number(act.y) : (bArr ? Number(bArr[1]) : Math.max(28, pb.h * 0.25)),
          w: act.w != null ? Number(act.w) : (bArr ? Number(bArr[2]) : 58),
          h: act.h != null ? Number(act.h) : (bArr ? Number(bArr[3]) : (preset === 'highlight' ? 8 : 16)),
        };
        const fill = preset === 'rect' ? Boolean(act.fill) : true;
        const stroke = preset === 'rect' ? (act.stroke !== false) : false;
        const fillColor = act.color || (preset === 'redact' ? '#000000' : preset === 'highlight' ? '#fde047' : '#dbeafe');
        const strokeColor = act.color || '#dc2626';
        await this.session.insertRectObject(pi, {
          box,
          fill,
          fillColor,
          stroke,
          strokeColor,
          lineWidth: Number(act.lineWidth) || 0.5,
        });
        this._pushHistory();
        await this._reloadAndRenderPage(pi);
        this._emitState();
        setFocus(pi, box);
        logs.push(`已在第 ${pi + 1} 页插入${preset === 'redact' ? '涂黑遮盖' : preset === 'highlight' ? '高亮块' : '矩形框'}`);
        executed++;
      } else if (type === 'find_text') {
        const q = String(act.query || act.find || act.text || '').trim();
        if (!q) {
          logs.push('find_text 缺少 query 参数，跳过');
          continue;
        }
        const res = await this.findText(q, { matchCase: Boolean(act.matchCase) });
        logs.push(res.total > 0 ? `已查找到 ${res.total} 处「${q}」并高亮定位` : `未在文档中找到「${q}」`);
        executed++;
      } else if (type === 'clear_find') {
        this.clearFindHighlights();
        logs.push('已清除查找高亮');
        executed++;
      } else if (type === 'delete_object') {
        const objId = resolveTargetId(act.objId || act.id || '').replace(/^#/, '').trim();
        let pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        if (!objId) {
          recordFail(type, 'delete_object 缺少 objId 参数，跳过');
          continue;
        }
        let ok = await this.deleteObjectById(pi, objId);
        if (!ok) {
          for (let k = 0; k < this.session.pages.length; k++) {
            if (k === pi) continue;
            if (await this.deleteObjectById(k, objId)) { pi = k; ok = true; break; }
          }
        }
        if (ok) recordOk(type, `已删除第 ${pi + 1} 页对象 #${objId}`);
        else recordFail(type, `未找到对象 #${objId}`);
      } else if (type === 'update_object_geometry') {
        const objId = resolveTargetId(act.objId || act.id || '').replace(/^#/, '').trim();
        let pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        if (!objId) {
          recordFail(type, 'update_object_geometry 缺少 objId 参数，跳过');
          continue;
        }
        let okSel = await this.selectObjectById(pi, objId);
        if (!okSel) {
          for (let k = 0; k < this.session.pages.length; k++) {
            if (k === pi) continue;
            if (await this.selectObjectById(k, objId)) { pi = k; okSel = true; break; }
          }
        }
        if (!okSel) {
          recordFail(type, `未找到对象 #${objId}`);
        } else {
          const bArr = Array.isArray(act.boundary) && act.boundary.length >= 4 ? act.boundary : null;
          const patch = {};
          if (act.x != null) patch.x = Number(act.x); else if (bArr) patch.x = Number(bArr[0]);
          if (act.y != null) patch.y = Number(act.y); else if (bArr) patch.y = Number(bArr[1]);
          if (act.w != null) patch.w = Number(act.w); else if (bArr) patch.w = Number(bArr[2]);
          if (act.h != null) patch.h = Number(act.h); else if (bArr) patch.h = Number(bArr[3]);
          await this.updateSelectedObjectGeometry(patch);
          this.clearSelection();
          recordOk(type, `已调整第 ${pi + 1} 页对象 #${objId} 位置/尺寸`);
        }
      } else if (type === 'reorder_object') {
        const objId = resolveTargetId(act.objId || act.id || '').replace(/^#/, '').trim();
        let pi = act.page != null && Number(act.page) >= 1
          ? clamp(Number(act.page) - 1, 0, this.session.pages.length - 1)
          : (this.pageIndex || 0);
        const order = ['front', 'back', 'forward', 'backward'].includes(act.order) ? act.order : 'back';
        if (!objId) {
          recordFail(type, 'reorder_object 缺少 objId 参数，跳过');
          continue;
        }
        let okSel = await this.selectObjectById(pi, objId);
        if (!okSel) {
          for (let k = 0; k < this.session.pages.length; k++) {
            if (k === pi) continue;
            if (await this.selectObjectById(k, objId)) { pi = k; okSel = true; break; }
          }
        }
        if (!okSel) {
          recordFail(type, `未找到对象 #${objId}`);
        } else {
          await this.reorderSelected(order);
          this.clearSelection();
          const lbl = { front: '置于顶层', back: '置于底层', forward: '上移一层', backward: '下移一层' }[order];
          recordOk(type, `已将第 ${pi + 1} 页对象 #${objId} ${lbl}`);
        }
      } else if (type === 'strip_signatures') {
        if (!this.lockedBySignature) {
          logs.push('当前文档未受签章锁定，无需剥离');
        } else {
          await this.stripSignatures();
          logs.push('已剥离数字签章并解锁编辑');
          executed++;
        }
      } else if (type === 'set_read_only') {
        const flag = act.readOnly !== false;
        this.setReadOnly(flag);
        logs.push(flag ? '已切换至只读模式' : '已退出只读进入编辑模式');
        executed++;
      } else if (type === 'relayout_document') {
        const gap = act.gap != null && Number(act.gap) > 0 ? Number(act.gap) : 3.2;
        const res = await this.relayoutDocument({ gap });
        if (res.shifted > 0 || res.moved > 0) {
          const parts = [];
          if (res.shifted > 0) parts.push(`下移 ${res.shifted} 个重叠段落`);
          if (res.moved > 0) parts.push(`跨页迁移 ${res.moved} 个溢出段落`);
          logs.push(`已重新排版（${parts.join('，')}）`);
        } else {
          logs.push('当前段落无重叠遮挡，排版正常');
        }
        executed++;
      } else if (type === 'normalize_gb9704') {
        const res = await this.normalizeGb9704Layout();
        if (res && res.formatted > 0) {
          if (res.firstHit) setFocus(res.firstHit.pageIndex, res.firstHit.box);
          recordOk(type, `已按 GB/T 9704 规范排版 ${res.formatted} 个段落`);
        } else {
          recordFail(type, '当前文档未找到可按国标规范化的正文段落');
        }
      } else if (type === 'set_view_options') {
        const parts = [];
        if (act.showMargins != null) {
          this.setShowMargins(Boolean(act.showMargins));
          parts.push(act.showMargins ? '显示虚线框' : '隐藏虚线框');
        }
        if (act.showCornerMarks != null) {
          this.setShowCornerMarks(Boolean(act.showCornerMarks));
        }
        if (act.showLineNumbers != null) {
          this.setShowLineNumbers(Boolean(act.showLineNumbers));
          parts.push(act.showLineNumbers ? '显示行号' : '隐藏行号');
        }
        if (act.showParagraphNumbers != null) {
          this.setShowParagraphNumbers(Boolean(act.showParagraphNumbers));
          parts.push(act.showParagraphNumbers ? '显示段落号' : '隐藏段落号');
        }
        if (this.options.onAiViewOption && (act.showRuler != null || act.drawer != null)) {
          await this.options.onAiViewOption({
            showRuler: act.showRuler,
            drawer: act.drawer,
          });
          if (act.showRuler != null) parts.push(act.showRuler ? '显示标尺' : '隐藏标尺');
          if (act.drawer != null) parts.push(`切换侧边栏(${act.drawer})`);
        }
        logs.push(parts.length ? `已调整视图：${parts.join('、')}` : '已更新视图设置');
        executed++;
      } else {
        recordFail(type, `不支持的指令：${type}`);
      }
      } catch (actErr) {
        recordFail(type, `${type} 执行异常：${actErr && actErr.message ? actErr.message : String(actErr)}`);
      }
    }

    // 将多步复合指令期间产生的多条中间撤销快照压缩为单条原子快照（Ctrl+Z 一次整批回退）
    if (executed > 0 && preHistCursor >= 0 && this.history && Array.isArray(this.history.stack) && this.history.cursor > preHistCursor + 1) {
      const removeCount = this.history.cursor - preHistCursor - 1;
      this.history.stack.splice(preHistCursor + 1, removeCount);
      this.history.cursor = this.history.stack.length - 1;
      this._emitState();
    }

    if (lastFocus) {
      this.scrollToPagePosition(lastFocus.pageIndex, lastFocus.box, {
        smooth: true,
        highlight: Boolean(lastFocus.box && typeof lastFocus.box === 'object' && lastFocus.box.w > 0 && lastFocus.box.h > 0),
      });
    }

    return { executed, failed, aborted, logs, details };
  },

  /**
   * 对指定段落（按 objId / target 文本片段 / 'last' / 'all' / 当前正在编辑的段落）原生应用排版样式：
   * 支持首行缩进（真实 indent 偏移而非加空格）、行高、对齐方式、字体、字号、粗斜体与颜色。
   */
};
