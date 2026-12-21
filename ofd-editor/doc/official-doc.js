// ==================== GB/T 9704 公文排版引擎 + Agent Tool Schema ====================
// 将结构化公文 JSON（红头、文号、标题、主送机关、正文、附件、落款、版记）直接排成标准 OFD。
// 同时提供标准 Function Calling / MCP Tool Schema 与免 Key 本地公文/指令解析器。

import { OfdDocBuilder } from './builder.js';

const GB_RED = '#CC0000';

// 格式化中文日期（如 2026年12月16日）
function todayZh() {
  const d = new Date();
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

/**
 * 按 GB/T 9704-2012 党政机关公文格式生成标准 OFD 二进制（Uint8Array）
 *
 * @param {Object} schema
 * @param {'official'|'notice'|'request'|'report'|'minutes'} [schema.docType='official']
 * @param {string} [schema.secretLevel]       密级与保密期限（如 "秘密★10年"）
 * @param {string} [schema.urgency]           紧急程度（如 "特急" / "加急"）
 * @param {string} [schema.issuer]            发文机关标志（红头，如 "某某市人民政府文件"）
 * @param {string} [schema.docNumber]         发文字号（如 "某政发〔2026〕12号"）
 * @param {string} [schema.signer]            签发人（上行文请示/报告可选）
 * @param {string} schema.title               公文标题
 * @param {string} [schema.recipient]         主送机关（如 "各区县人民政府，市政府各部门："）
 * @param {Array<string|Object>} [schema.body] 正文块列表：字符串或 { type: 'heading1'|'heading2'|'heading3'|'paragraph'|'table'|'pageBreak', text, rows }
 * @param {string[]} [schema.attachments]     附件说明列表
 * @param {{ org?: string, date?: string, sealBytes?: Uint8Array, sealExt?: string }} [schema.signature] 落款与成文日期
 * @param {{ cc?: string, printOrg?: string, printDate?: string }} [schema.footerRecord] 末页底部版记
 * @param {{ enabled?: boolean, style?: 'gb9704'|'center', skipSinglePage?: boolean }} [schema.pageNumber]
 * @returns {Promise<Uint8Array>}
 */
export async function generateOfficialDoc(schema = {}) {
  const s = schema || {};
  const docType = s.docType || 'official';
  // 默认不生成红头；当 schema.redHeader 为真时自动启用红头（未填 issuer 时自动回退署名机关或默认机关名，避免红头丢失）
  const wantRed = s.redHeader === true || s.redHeader === 'true';
  const resolvedIssuer = String(s.issuer || '').trim()
    || (wantRed ? ((s.signature && s.signature.org) ? `${String(s.signature.org).replace(/文件$/, '')}文件` : '某某单位文件') : '');
  const isRedHeader = wantRed && Boolean(resolvedIssuer);
  const isMinutes = docType === 'minutes';

  const builder = new OfdDocBuilder({
    pageWidth: 210,
    pageHeight: 297,
    // GB/T 9704：天头 37mm，订口 28mm，右 26mm，底 35mm（版心 156×225mm）
    marginTop: isRedHeader ? 26 : 37,
    marginBottom: 35,
    marginLeft: 28,
    marginRight: 26,
    title: s.title || s.issuer || '公文文档',
    author: (s.signature && s.signature.org) || s.issuer || 'ofd-core',
    subject: s.docNumber || docType,
  });

  // 1. 密级 / 紧急程度（三号黑体，版心左上角）
  if (s.secretLevel) {
    builder.addParagraph(String(s.secretLevel), {
      fontName: 'SimHei',
      size: 5.64,
      align: 'left',
      lineStepMm: 7.5,
      spaceAfter: 1,
    });
  }
  if (s.urgency) {
    builder.addParagraph(String(s.urgency), {
      fontName: 'SimHei',
      size: 5.64,
      align: 'left',
      lineStepMm: 7.5,
      spaceAfter: 2,
    });
  }

  // 2. 发文机关标志（红头，小标宋/宋体加粗居中，按字数自适应字号确保单行排布）
  if (isRedHeader && resolvedIssuer) {
    const issuerStr = resolvedIssuer;
    const len = Array.from(issuerStr).length;
    const redSize = len <= 9 ? 14.5 : len <= 12 ? 12.2 : len <= 16 ? 9.6 : 8.2;
    const letterGap = len <= 9 ? 1.2 : len <= 12 ? 0.6 : 0.2;
    builder.addParagraph(issuerStr, {
      fontName: 'SimSun',
      size: redSize,
      color: GB_RED,
      bold: true,
      align: 'center',
      letterSpacingMm: letterGap,
      lineStepMm: redSize * 1.25,
      spaceAfter: isMinutes ? 4 : 6,
    });
  }

  // 3. 发文字号（三号仿宋）与签发人（上行文左文号右签发人）+ 红色分隔线
  if (s.docNumber || s.signer) {
    const docNumText = s.docNumber ? String(s.docNumber).trim() : '';
    const signerText = s.signer ? `签发人：${String(s.signer).trim()}` : '';
    if (docNumText && signerText) {
      const ySaved = builder.currentPage.cursorY;
      builder.addParagraph(docNumText, {
        fontName: 'FangSong',
        size: 5.64,
        align: 'left',
        lineStepMm: 7.5,
      });
      builder.currentPage.cursorY = ySaved;
      builder.addParagraph(signerText, {
        fontName: 'FangSong',
        size: 5.64,
        align: 'right',
        lineStepMm: 7.5,
        spaceAfter: 2,
      });
    } else {
      builder.addParagraph(docNumText || signerText, {
        fontName: 'FangSong',
        size: 5.64,
        align: 'center',
        lineStepMm: 7.5,
        spaceAfter: 2,
      });
    }
  }

  if (isRedHeader) {
    builder.addLine({
      color: GB_RED,
      lineWidth: 0.7,
      withStar: !isMinutes && docType !== 'request',
      doubleLine: isMinutes,
      spaceBefore: 1,
      spaceAfter: 9,
    });
  }

  // 4. 公文标题（二号宋体/小标宋加粗居中，7.76mm ≈ 22pt）
  if (s.title) {
    builder.addParagraph(String(s.title).trim(), {
      fontName: 'SimSun',
      size: 7.76,
      bold: true,
      align: 'center',
      lineStepMm: 11.2,
      spaceAfter: 7,
    });
  }

  // 5. 主送机关（三号仿宋顶格，5.64mm ≈ 16pt）
  if (s.recipient) {
    let rec = String(s.recipient).trim();
    if (rec && !/[：:]$/.test(rec)) rec += '：';
    builder.addParagraph(rec, {
      fontName: 'FangSong',
      size: 5.64,
      align: 'left',
      firstLineIndentChars: 0,
      lineStepMm: 10.0,
      spaceAfter: 1,
    });
  }

  // 6. 正文流式排版（GB/T 9704：三号仿宋 5.64mm，每行 28 字，行距约 10.0mm，首行缩进 2 字符）
  const bodyItems = Array.isArray(s.body) ? s.body : (typeof s.body === 'string' ? s.body.split(/\n+/) : []);
  // 防止大模型把主送机关同时写进 recipient 与 body[0] 导致页面重复渲染两遍
  const normRec = s.recipient ? String(s.recipient).trim().replace(/[：:]+$/, '') : '';
  for (let bIdx = 0; bIdx < bodyItems.length; bIdx++) {
    const item = bodyItems[bIdx];
    if (!item) continue;
    if (bIdx === 0 && normRec) {
      const firstTxt = (typeof item === 'string' ? item : item.text || '').trim().replace(/[：:]+$/, '');
      if (firstTxt === normRec) continue;
    }
    if (typeof item === 'string') {
      const txt = item.trim();
      if (!txt) continue;
      // 自动识别中文公文一/二级标题格式
      if (/^[一二三四五六七八九十百]+、/.test(txt)) {
        builder.addParagraph(txt, {
          fontName: 'SimHei',
          size: 5.64,
          firstLineIndentChars: 2,
          lineStepMm: 10.0,
          keepWithNext: true,
        });
      } else if (/^（[一二三四五六七八九十]+）/.test(txt)) {
        builder.addParagraph(txt, {
          fontName: 'KaiTi',
          size: 5.64,
          firstLineIndentChars: 2,
          lineStepMm: 10.0,
          keepWithNext: true,
        });
      } else {
        builder.addParagraph(txt, {
          fontName: 'FangSong',
          size: 5.64,
          align: 'justify',
          firstLineIndentChars: 2,
          lineStepMm: 10.0,
        });
      }
      continue;
    }

    const type = item.type || 'paragraph';
    if (type === 'pageBreak') {
      builder.pageBreak();
    } else if (type === 'line') {
      builder.addLine({ color: item.color || '#334155', lineWidth: item.lineWidth || 0.35, spaceBefore: 3, spaceAfter: 4 });
    } else if (type === 'table' && Array.isArray(item.rows)) {
      builder.addTable(item.rows, {
        size: 4.5,
        fontName: 'FangSong',
        colWidths: item.colWidths,
        spaceBefore: 3,
        spaceAfter: 5,
      });
    } else if (type === 'heading1') {
      builder.addParagraph(item.text || '', {
        fontName: 'SimHei',
        size: 5.64,
        firstLineIndentChars: 2,
        lineStepMm: 10.0,
        keepWithNext: true,
      });
    } else if (type === 'heading2') {
      builder.addParagraph(item.text || '', {
        fontName: 'KaiTi',
        size: 5.64,
        firstLineIndentChars: 2,
        lineStepMm: 10.0,
        keepWithNext: true,
      });
    } else if (type === 'heading3') {
      builder.addParagraph(item.text || '', {
        fontName: 'FangSong',
        size: 5.64,
        bold: true,
        firstLineIndentChars: 2,
        lineStepMm: 10.0,
        keepWithNext: true,
      });
    } else {
      builder.addParagraph(item.text || '', {
        fontName: item.fontName || 'FangSong',
        size: item.size || 5.64,
        bold: Boolean(item.bold),
        italic: Boolean(item.italic),
        color: item.color || '#000000',
        align: item.align || 'justify',
        firstLineIndentChars: item.firstLineIndentChars != null ? item.firstLineIndentChars : 2,
        lineStepMm: 10.0,
      });
    }
  }

  // 7. 附件说明（正文下空一行，左空二字编排“附件：”）
  const attachments = Array.isArray(s.attachments) ? s.attachments.filter(Boolean) : [];
  if (attachments.length) {
    builder.addSpace(8);
    attachments.forEach((att, idx) => {
      const prefix = idx === 0 ? '附件：' : '      ';
      const label = attachments.length > 1 && !/^\d+[.、]/.test(String(att).trim())
        ? `${idx + 1}. ${String(att).trim()}`
        : String(att).trim();
      builder.addParagraph(prefix + label, {
        fontName: 'FangSong',
        size: 5.64,
        firstLineIndentChars: 2,
        lineStepMm: 9.5,
      });
    });
  }

  // 8. 发文机关署名与成文日期（右对齐，距右边空约 4 字）
  if (s.signature && (s.signature.org || s.signature.date)) {
    builder.addSpace(14);
    const sigW = builder.contentWidth - 16;
    if (s.signature.org) {
      builder.addParagraph(String(s.signature.org).trim(), {
        fontName: 'FangSong',
        size: 5.64,
        align: 'right',
        width: sigW,
        lineStepMm: 9.5,
      });
    }
    if (s.signature.date) {
      builder.addParagraph(String(s.signature.date).trim(), {
        fontName: 'FangSong',
        size: 5.64,
        align: 'right',
        width: sigW,
        lineStepMm: 9.5,
      });
    }
    if (s.signature.sealBytes) {
      const sealY = Math.max(builder.margins.top, builder.currentPage.cursorY - 30);
      builder.addImage(s.signature.sealBytes, s.signature.sealExt || 'png', {
        x: builder.margins.left + sigW - 36,
        y: sealY,
        width: 40,
        height: 40,
      });
    }
  }

  // 9. 末页版记
  if (s.footerRecord && (s.footerRecord.cc || s.footerRecord.printOrg || s.footerRecord.printDate)) {
    builder.setFooterRecord(s.footerRecord);
  }

  // 10. 页码（默认多页自动加 GB/T 9704 风格页码）
  const pn = s.pageNumber || {};
  if (pn.enabled !== false) {
    builder.setPageNumbers({
      style: pn.style || 'gb9704',
      skipSinglePage: pn.skipSinglePage !== false,
    });
  }

  return await builder.toOfdBytes();
}

/**
 * 导出标准 OpenAI Function Calling / MCP JSON Tool Schema
 * 方便外部 Agent 平台（OpenAI / DeepSeek / Dify / Coze / MCP）直接接入调用。
 */
export function getOfficialDocToolSchema() {
  return [
    {
      type: 'function',
      function: {
        name: 'generate_official_doc',
        description: '按 GB/T 9704 国标公文格式生成标准 OFD 公文并在编辑器中加载预览（支持党政红头公文、通知、请示、报告、会议纪要，自动跨页排版）。',
        parameters: {
          type: 'object',
          properties: {
            docType: {
              type: 'string',
              enum: ['official', 'notice', 'request', 'report', 'minutes'],
              description: '公文类型：official(红头公文)、notice(通知)、request(请示)、report(报告)、minutes(会议纪要)',
            },
            redHeader: {
              type: 'boolean',
              description: '是否生成红头文件（默认 false；仅在用户明确要求“红头/红头文件”时设为 true）',
            },
            issuer: { type: 'string', description: '发文机关标志（仅 redHeader=true 时填写，如“某某市人民政府文件”）' },
            docNumber: { type: 'string', description: '发文字号（仅 redHeader=true 或用户明确要求时填写）' },
            signer: { type: 'string', description: '签发人姓名（上行文请示/报告可选）' },
            secretLevel: { type: 'string', description: '密级与保密期限（可选，如“内部资料”）' },
            urgency: { type: 'string', description: '紧急程度（可选，如“加急”“特急”）' },
            title: { type: 'string', description: '公文完整标题' },
            recipient: { type: 'string', description: '主送机关（如“各区县人民政府，市政府各部门：”）' },
            body: {
              type: 'array',
              description: '正文内容块列表',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['heading1', 'heading2', 'heading3', 'paragraph', 'table', 'pageBreak'] },
                  text: { type: 'string' },
                  rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
                },
              },
            },
            attachments: { type: 'array', items: { type: 'string' }, description: '附件说明列表' },
            signature: {
              type: 'object',
              properties: {
                org: { type: 'string', description: '发文机关署名' },
                date: { type: 'string', description: '成文日期（如“2026年12月16日”）' },
              },
            },
            footerRecord: {
              type: 'object',
              properties: {
                cc: { type: 'string', description: '抄送机关' },
                printOrg: { type: 'string', description: '印发机关' },
                printDate: { type: 'string', description: '印发日期' },
              },
            },
          },
          required: ['title', 'body'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'edit_current_ofd',
        description: '对当前编辑器中已打开的 OFD 文档执行结构化修改指令（替换文字、加/删水印、加/删页码、加/删页眉页脚、追加段落、旋转页面、更新元数据等）。',
        parameters: {
          type: 'object',
          properties: {
            actions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  action: {
                    type: 'string',
                    enum: [
                      'replace_text',
                      'delete_paragraph',
                      'format_paragraph',
                      'normalize_gb9704',
                      'relayout_document',
                      'append_paragraph',
                      'append_table',
                      'insert_line',
                      'insert_rect',
                      'redact_text',
                      'find_text',
                      'clear_find',
                      'delete_object',
                      'update_object_geometry',
                      'reorder_object',
                      'annotate_text',
                      'add_note',
                      'clear_annotations',
                      'add_watermark',
                      'remove_watermark',
                      'add_header_footer',
                      'remove_header_footer',
                      'add_page_numbers',
                      'remove_page_numbers',
                      'add_red_header',
                      'add_footer_record',
                      'style_text',
                      'update_metadata',
                      'new_blank_doc',
                      'strip_signatures',
                      'set_read_only',
                      'set_view_options',
                      'rotate_page',
                      'add_blank_page',
                      'delete_page',
                      'move_page',
                      'go_to_page',
                      'undo',
                      'redo',
                      'set_zoom',
                      'check_compliance',
                      'export_document',
                    ],
                  },
                  find: { type: 'string' },
                  query: { type: 'string' },
                  replace: { type: 'string' },
                  target: { type: 'string' },
                  text: { type: 'string' },
                  objId: { type: 'string' },
                  order: { type: 'string', enum: ['front', 'back', 'forward', 'backward'] },
                  preset: { type: 'string', enum: ['rect', 'highlight', 'redact'] },
                  x: { type: 'number' },
                  y: { type: 'number' },
                  w: { type: 'number' },
                  h: { type: 'number' },
                  kind: { type: 'string', enum: ['highlight', 'underline', 'strikeout'] },
                  category: { type: 'string', enum: ['all', 'highlight', 'drawing', 'note'] },
                  rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
                  firstLineIndentChars: { type: 'number' },
                  lineHeight: { type: 'number' },
                  align: { type: 'string', enum: ['left', 'center', 'right'] },
                  fontName: { type: 'string' },
                  size: { type: 'string' },
                  bold: { type: 'boolean' },
                  issuer: { type: 'string', description: '红头发文机关标志（用于 add_red_header）' },
                  docNumber: { type: 'string', description: '红头发文字号（用于 add_red_header）' },
                  withStar: { type: 'boolean', description: '红头分隔线是否带居中红星（用于 add_red_header）' },
                  cc: { type: 'string', description: '版记抄送机关（用于 add_footer_record）' },
                  printOrg: { type: 'string', description: '版记印发机关（用于 add_footer_record）' },
                  printDate: { type: 'string', description: '版记印发日期（用于 add_footer_record，如 2026年3月6日）' },
                  italic: { type: 'boolean' },
                  color: { type: 'string' },
                  opacity: { type: 'number' },
                  angle: { type: 'number' },
                  headerLeft: { type: 'string' },
                  headerCenter: { type: 'string' },
                  headerRight: { type: 'string' },
                  footerLeft: { type: 'string' },
                  footerCenter: { type: 'string' },
                  footerRight: { type: 'string' },
                  format: { type: 'string' },
                  position: { type: 'string' },
                  startNum: { type: 'number' },
                  skipFirstPage: { type: 'boolean' },
                  deg: { type: 'number' },
                  scope: { type: 'string' },
                  pages: { type: 'string' },
                  page: { type: 'number' },
                  from: { type: 'number' },
                  to: { type: 'number' },
                  delta: { type: 'number' },
                  steps: { type: 'number' },
                  zoom: { type: 'string' },
                  readOnly: { type: 'boolean' },
                  showMargins: { type: 'boolean' },
                  showRuler: { type: 'boolean' },
                  drawer: { type: 'string', enum: ['nav', 'objects', 'annot', 'info', 'ai', 'none'] },
                  title: { type: 'string' },
                  author: { type: 'string' },
                },
                required: ['action'],
              },
            },
          },
          required: ['actions'],
        },
      },
    },
  ];
}

/**
 * 免 API Key 本地智能解析器：
 * 1) 优先识别对当前已打开文档的修改指令（替换文字、加删水印/页码/页眉页脚、追加段落、旋转等）；
 * 2) 否则识别公文生成意图（红头通知、请示、报告、会议纪要）并提取发文机关/主题生成标准 GB/T 9704 公文。
 */
export function generateLocalOfficialDocFromPrompt(prompt = '') {
  const raw = String(prompt || '').trim();
  const dateStr = todayZh();
  const year = new Date().getFullYear();

  // ---- 一、优先识别“对当前文档的修改指令” ----
  if (/(删除|清除|去掉|移除).*水印/.test(raw)) {
    return {
      mode: 'actions',
      reply: '已为你清除文档中的所有水印。',
      actions: [{ action: 'remove_watermark' }],
    };
  }
  if (/(加|添加|设置|插入).*水印/.test(raw)) {
    const mQuote = raw.match(/[“"「『]([^”"」』]+)[”"」』]/);
    const mText = raw.match(/水印[：:\s]*([^\s，。,；;]+)/);
    const text = (mQuote && mQuote[1]) || (mText && mText[1]) || '内部资料 · 请勿外传';
    const isRed = /红|机密|绝密|秘密/.test(raw);
    return {
      mode: 'actions',
      reply: `已为整篇文档添加水印「${text}」。`,
      actions: [{ action: 'add_watermark', text, color: isRed ? '#dc2626' : '#64748b', opacity: 0.28, angle: -45 }],
    };
  }
  if (/(删除|清除|去掉|移除).*页码/.test(raw)) {
    return {
      mode: 'actions',
      reply: '已删除文档中的页码。',
      actions: [{ action: 'remove_page_numbers' }],
    };
  }
  if (/(加|添加|设置|插入).*页码/.test(raw)) {
    const format = /共|\/|总页/.test(raw) ? '第 {page} 页 / 共 {total} 页' : '— {page} —';
    return {
      mode: 'actions',
      reply: `已为整篇文档添加页码（格式：${format}）。`,
      actions: [{ action: 'add_page_numbers', format, position: 'bottom-center' }],
    };
  }
  if (/(删除|清除|去掉|移除).*(页眉|页脚)/.test(raw)) {
    return {
      mode: 'actions',
      reply: '已清除文档中的页眉页脚。',
      actions: [{ action: 'remove_header_footer' }],
    };
  }
  if (/(加|添加|设置|插入).*(页眉|页脚)/.test(raw)) {
    const mQuote = raw.match(/[“"「『]([^”"」』]+)[”"」』]/);
    const mAfter = raw.match(/(?:页眉|页脚)[：:\s为是]*([^\s，。,；;]+)/);
    const txt = (mQuote && mQuote[1]) || (mAfter && mAfter[1]) || '内部办公文件';
    const isFooter = /页脚/.test(raw) && !/页眉/.test(raw);
    return {
      mode: 'actions',
      reply: `已为整篇文档添加${isFooter ? '页脚' : '页眉'}「${txt}」。`,
      actions: [isFooter ? { action: 'add_header_footer', footerCenter: txt } : { action: 'add_header_footer', headerCenter: txt }],
    };
  }
  const mRep = raw.match(/(?:把|将)\s*[“"「『]?([^”"」』\r\n]+?)[”"」』]?\s*(?:替换成|替换为|改成|改为|换成)\s*[“"「『]?([^”"」』\r\n。]+)[”"」』]?/);
  if (mRep) {
    return {
      mode: 'actions',
      reply: `正在将文档中的「${mRep[1]}」全部替换为「${mRep[2]}」。`,
      actions: [{ action: 'replace_text', find: mRep[1], replace: mRep[2] }],
    };
  }
  if (/(取消|去掉|清除).*首行缩进/.test(raw)) {
    return {
      mode: 'actions',
      reply: '已取消该段落的首行缩进。',
      actions: [{ action: 'format_paragraph', target: /全文|全部|所有/.test(raw) ? 'all' : 'last', firstLineIndentChars: 0 }],
    };
  }
  if (/首行缩进/.test(raw) && !/(生成|起草|写|拟定|制作|通知|请示|报告|纪要|追加|添加一段)/.test(raw)) {
    const mNum = raw.match(/(\d+(?:\.\d+)?)\s*(?:个)?字/);
    const chars = mNum ? parseFloat(mNum[1]) : 2;
    return {
      mode: 'actions',
      reply: `已设置段落首行缩进 ${chars} 字符。`,
      actions: [{ action: 'format_paragraph', target: /全文|全部|所有/.test(raw) ? 'all' : 'last', firstLineIndentChars: chars }],
    };
  }
  const mAppend = raw.match(/(?:追加|新增|插入)(?:一段|段落|正文)[：:\s]*(.+)/);
  if (mAppend) {
    return {
      mode: 'actions',
      reply: '已在当前页追加新段落。',
      actions: [{ action: 'append_paragraph', text: mAppend[1].trim() }],
    };
  }
  if (/(旋转|横排|横版)/.test(raw)) {
    const deg = /左|逆时针/.test(raw) ? -90 : 90;
    return {
      mode: 'actions',
      reply: `已将当前页${deg > 0 ? '向右' : '向左'}旋转 90°。`,
      actions: [{ action: 'rotate_page', deg }],
    };
  }
  if (/(新增|添加|插入)(?:一|空白)页/.test(raw)) {
    return {
      mode: 'actions',
      reply: '已在文档末尾新增空白页。',
      actions: [{ action: 'add_blank_page' }],
    };
  }
  if (/(删除|移除).*(?:当前页|第\s*\d+\s*页|这一页)/.test(raw)) {
    const mPg = raw.match(/第\s*(\d+)\s*页/);
    return {
      mode: 'actions',
      reply: mPg ? `正在删除第 ${mPg[1]} 页。` : '正在删除当前页。',
      actions: [{ action: 'delete_page', page: mPg ? Number(mPg[1]) : undefined }],
    };
  }
  if (/^(撤销|撤回)/.test(raw)) {
    return { mode: 'actions', reply: '已执行撤销。', actions: [{ action: 'undo', steps: 1 }] };
  }
  if (/^(重做|恢复)/.test(raw)) {
    return { mode: 'actions', reply: '已执行重做。', actions: [{ action: 'redo', steps: 1 }] };
  }
  if (/(合规|归档).*(检测|检查)/.test(raw)) {
    return { mode: 'actions', reply: '已完成 GB/T 42133 合规性检测。', actions: [{ action: 'check_compliance' }] };
  }
  if (/(清除|删除|清空).*批注/.test(raw)) {
    return { mode: 'actions', reply: '已清除文档批注。', actions: [{ action: 'clear_annotations', category: 'all' }] };
  }
  const mAnnot = raw.match(/(?:给|把|对)?[“"「『]([^”"」』]+)[”"」』].*?(高亮|下划线|删除线)/);
  if (mAnnot) {
    const kind = mAnnot[2] === '下划线' ? 'underline' : mAnnot[2] === '删除线' ? 'strikeout' : 'highlight';
    return {
      mode: 'actions',
      reply: `已为「${mAnnot[1]}」添加${mAnnot[2]}批注。`,
      actions: [{ action: 'annotate_text', find: mAnnot[1], kind }],
    };
  }
  const mNote = raw.match(/(?:添加|加一个|插入)便签[：:\s]*[“"「『]?([^”"」』]+)[”"」』]?/);
  if (mNote) {
    return {
      mode: 'actions',
      reply: `已添加便签「${mNote[1].trim()}」。`,
      actions: [{ action: 'add_note', text: mNote[1].trim() }],
    };
  }
  if (/导出\s*pdf/i.test(raw)) {
    return { mode: 'actions', reply: '正在为你导出 PDF 文件。', actions: [{ action: 'export_document', format: 'pdf' }] };
  }
  if (/导出\s*(?:归档|zip)/i.test(raw)) {
    return { mode: 'actions', reply: '正在为你导出 OFD-A 归档包。', actions: [{ action: 'export_document', format: 'archive' }] };
  }
  if (/导出\s*ofd/i.test(raw)) {
    return { mode: 'actions', reply: '正在为你导出 OFD 文件。', actions: [{ action: 'export_document', format: 'ofd' }] };
  }
  if (/^(打印|打印文档)/.test(raw)) {
    return { mode: 'actions', reply: '正在调起打印预览。', actions: [{ action: 'export_document', format: 'print' }] };
  }
  const mGoto = raw.match(/(?:跳转|跳到|翻到|去)第\s*(\d+)\s*页/);
  if (mGoto) {
    return { mode: 'actions', reply: `已跳转到第 ${mGoto[1]} 页。`, actions: [{ action: 'go_to_page', page: Number(mGoto[1]) }] };
  }
  const mRedact = raw.match(/(?:把|将)?[“"「『]([^”"」』]+)[”"」』].*?(?:涂黑|脱敏|遮盖)/);
  if (mRedact) {
    return { mode: 'actions', reply: `已对「${mRedact[1]}」执行涂黑脱敏。`, actions: [{ action: 'redact_text', find: mRedact[1] }] };
  }
  const mFind = raw.match(/(?:查找|搜索|找一下|定位)[：:\s]*[“"「『]?([^”"」』\s]+)[”"」』]?/);
  if (mFind) {
    return { mode: 'actions', reply: `正在查找「${mFind[1]}」。`, actions: [{ action: 'find_text', query: mFind[1] }] };
  }
  if (/(重新排版|重排|优化排版|整理排版|消除遮挡|修复重叠|遮挡)/.test(raw)) {
    return { mode: 'actions', reply: '已为你重新排版文档并消除段落遮挡。', actions: [{ action: 'relayout_document', gap: 3.2 }] };
  }
  if (/新建空白/.test(raw)) {
    return { mode: 'actions', reply: '已为你新建空白 OFD 文档。', actions: [{ action: 'new_blank_doc' }] };
  }
  if (/剥离签章|解锁编辑/.test(raw)) {
    return { mode: 'actions', reply: '正在剥离签章并解锁编辑。', actions: [{ action: 'strip_signatures' }] };
  }
  if (/(隐藏|关闭).*虚线框/.test(raw)) {
    return { mode: 'actions', reply: '已隐藏段落虚线框。', actions: [{ action: 'set_view_options', showMargins: false }] };
  }
  if (/(显示|打开).*虚线框/.test(raw)) {
    return { mode: 'actions', reply: '已显示段落虚线框。', actions: [{ action: 'set_view_options', showMargins: true }] };
  }
  if (/(进入|开启|切换).*只读/.test(raw)) {
    return { mode: 'actions', reply: '已进入只读模式。', actions: [{ action: 'set_read_only', readOnly: true }] };
  }
  if (/(退出|关闭).*只读/.test(raw)) {
    return { mode: 'actions', reply: '已退出只读模式。', actions: [{ action: 'set_read_only', readOnly: false }] };
  }

  // ---- 二、识别公文生成意图并构造标准 GB/T 9704 公文 Schema ----
  const isRequest = /请示/.test(raw);
  const isReport = /报告|汇报|总结/.test(raw);
  const isMinutes = /纪要|会议/.test(raw);
  const wantRedHeader = /红头|党政机关|红线/.test(raw);
  const docType = isMinutes ? 'minutes' : isRequest ? 'request' : isReport ? 'report' : 'notice';

  // 提取自定义主题
  let topic = '';
  const mTopic = raw.match(/关于(.+?)(?:的(?:党政机关)?(?:红头)?(?:通知|请示|报告|会议纪要|公文|文件)|$)/);
  if (mTopic) topic = mTopic[1].trim();
  else {
    const cleaned = raw
      .replace(/^(请|帮我|帮忙)?(生成|起草|写|拟定|制作)(一份|一篇)?/g, '')
      .replace(/(党政机关)?(红头)?(公文|通知|请示|报告|会议纪要|文件)/g, '')
      .trim();
    if (cleaned.length >= 2 && cleaned.length <= 28) topic = cleaned;
  }

  if (docType === 'request') {
    const subject = topic || '申请增拨政务信息化建设专项经费';
    const title = `关于${subject}的请示`;
    return {
      mode: 'generate',
      reply: `已按 GB/T 9704 上行文规范生成《${title}》，已加载至编辑器，点击任意段落即可原地修改。`,
      schema: {
        docType: 'request',
        redHeader: wantRedHeader,
        issuer: wantRedHeader ? '星河市大数据管理局文件' : '',
        docNumber: wantRedHeader ? `星数请〔${year}〕8号` : '',
        signer: wantRedHeader ? '张明远' : '',
        title,
        recipient: '市人民政府：',
        body: [
          { type: 'paragraph', text: `为深入贯彻落实数字政府建设部署，进一步提升全市政务服务“一网通办”与电子公文流转效率，结合我局年度信息化重点任务安排，现就${subject}有关事项请示如下：` },
          { type: 'heading1', text: '一、项目建设背景与必要性' },
          { type: 'paragraph', text: '近年来，全市电子政务平台访问量持续增长，原有基础设施已接近承载上限，亟需通过国产化版式文档引擎升级与安全合规改造，全面满足 GB/T 33190 与 GB/T 42133 电子文件归档标准要求。' },
          { type: 'heading1', text: '二、经费测算与使用计划' },
          { type: 'paragraph', text: '经多方询价与专家论证，本次升级改造项目预计需专项经费 180 万元，主要用于核心系统改造（110 万元）、安全等保测评（30 万元）及基层单位培训推广（40 万元）。' },
          { type: 'heading1', text: '三、保障措施' },
          { type: 'paragraph', text: '我局将严格按照政府采购和财政资金管理有关规定，实行专款专用、全过程绩效跟踪，确保项目按期高质量验收投用。' },
          { type: 'paragraph', text: '妥否，请批示。' },
        ],
        attachments: [`${subject}预算明细表`],
        signature: { org: '星河市大数据管理局', date: dateStr },
        footerRecord: {
          cc: '市财政局。',
          printOrg: '星河市大数据管理局办公室',
          printDate: dateStr,
        },
        pageNumber: { enabled: true, style: 'gb9704', skipSinglePage: false },
      },
    };
  }

  if (docType === 'report') {
    const subject = topic || `${year}年度数字办公与安全生产工作情况`;
    const title = `关于${subject}的报告`;
    return {
      mode: 'generate',
      reply: `已生成《${title}》并自动完成流式分页排版，可在右侧画布中直接微调文字或导出。`,
      schema: {
        docType: 'report',
        redHeader: wantRedHeader,
        issuer: wantRedHeader ? '星河市人民政府办公室文件' : '',
        docNumber: wantRedHeader ? `星政办报〔${year}〕15号` : '',
        signer: wantRedHeader ? '李建华' : '',
        title,
        recipient: '市政府领导：',
        body: [
          { type: 'paragraph', text: `今年以来，在市委、市政府的坚强领导下，全市各部门围绕${subject}扎实推进各项重点任务，总体呈现稳中有进、提质增效的良好态势。现将有关工作情况报告如下：` },
          { type: 'heading1', text: '一、主要工作成效' },
          { type: 'heading2', text: '（一）制度体系持续完善' },
          { type: 'paragraph', text: '修订完善电子公文流转与归档管理细则 6 项，全面推行无纸化协同办公，全年电子公文线上流转率达到 98.6%，平均办文时限压缩 42%。' },
          { type: 'heading2', text: '（二）重点任务落地见效' },
          { type: 'paragraph', text: '组织开展专项督导检查 4 轮次，覆盖市直部门及各区县单位 86 家，建立问题台账并实行销号管理，累计完成整改事项 124 项，整改完成率 100%。' },
          {
            type: 'table',
            rows: [
              ['指标项', '年度目标', '当前完成', '完成率'],
              ['电子公文线上流转率', '95%', '98.6%', '103.8%'],
              ['OFD-A 归档合规通过率', '100%', '100%', '100%'],
              ['专项督导问题整改数', '124项', '124项', '100%'],
            ],
          },
          { type: 'heading1', text: '二、存在不足与下一步打算' },
          { type: 'paragraph', text: '对照高质量发展要求，部分基层单位在跨部门数据协同和规范化建档方面仍有提升空间。下一步，我们将聚焦薄弱环节，强化常态化培训与技术支撑，推动全市政务办公水平再上新台阶。' },
          { type: 'paragraph', text: '特此报告。' },
        ],
        signature: { org: '星河市人民政府办公室', date: dateStr },
        footerRecord: {
          cc: '市委办公室，市人大常委会办公室，市政协办公室。',
          printOrg: '星河市人民政府办公室',
          printDate: dateStr,
        },
        pageNumber: { enabled: true, style: 'gb9704', skipSinglePage: false },
      },
    };
  }

  if (docType === 'minutes') {
    const subject = topic || '推进全市政府办公国产化替代工作专题';
    const title = `${subject}会议纪要`;
    return {
      mode: 'generate',
      reply: `已生成《${title}》（含双红线报头与规范议定事项排版），已加载进编辑器。`,
      schema: {
        docType: 'minutes',
        redHeader: wantRedHeader,
        issuer: wantRedHeader ? '星河市人民政府专题会议纪要' : '',
        docNumber: wantRedHeader ? `〔${year}〕第 18 期` : '',
        title,
        body: [
          { type: 'paragraph', text: `${dateStr}上午，副市长陈志远在市政府三楼会议室主持召开专题会议，研究部署${subject}有关事宜。市政府办公室、市财政局、市大数据管理局、市档案局及各区县政府分管负责同志参加会议。现将会议议定事项纪要如下：` },
          { type: 'heading1', text: '一、明确总体推进时间表' },
          { type: 'paragraph', text: '会议指出，全面推进电子公文 OFD 版式标准化与在线无损编辑应用，是落实自主可控与数字政府建设的关键举措。各部门须在本季度末前完成公文制发、签批与归档全链路联调测试。' },
          { type: 'heading1', text: '二、落实部门职责分工' },
          { type: 'paragraph', text: '市大数据管理局牵头负责技术标准制定与统一平台部署；市档案局负责依据 GB/T 42133 开展电子文件长期保存合规性抽检；市财政局做好必要运维经费保障。' },
          { type: 'heading1', text: '三、加强督办与考核评估' },
          { type: 'paragraph', text: '市政府督查室将把各单位上线进度纳入年度绩效考核，实行月度通报制度，确保各项任务落地见效。' },
        ],
        signature: { org: '星河市人民政府办公室', date: dateStr },
        footerRecord: {
          cc: '市领导，各区县人民政府，市政府各有关委办局。',
          printOrg: '星河市人民政府办公室',
          printDate: dateStr,
        },
        pageNumber: { enabled: true, style: 'gb9704', skipSinglePage: false },
      },
    };
  }

  // 默认：通知（仅在用户明确要求红头时生成红头与文号）
  const subject = topic || `开展${year}年电子公文规范化与安全生产专项检查`;
  const title = `关于${subject}的通知`;
  return {
    mode: 'generate',
    reply: wantRedHeader
      ? `已按 GB/T 9704 国标生成红头公文《${title}》，包含红头五角星分隔线、标准版心排版、附件与末页版记。你可以直接在画布上点击修改任意段落，或继续对话下达修改指令。`
      : `已生成普通通知《${title}》（无红头），你可以直接在画布上点击修改任意段落；如需红头样式，可在对话中说明“生成红头文件”。`,
    schema: {
      docType: wantRedHeader ? 'official' : 'notice',
      redHeader: wantRedHeader,
      issuer: wantRedHeader ? '星河市人民政府文件' : '',
      docNumber: wantRedHeader ? `星政发〔${year}〕12号` : '',
      title,
      recipient: '各区县人民政府，市政府各部门、各直属机构：',
      body: [
        { type: 'paragraph', text: `为进一步提升全市政务运行效能与安全管理水平，经市政府研究决定，自即日起在全市范围内组织${subject}。现将有关事项通知如下：` },
        { type: 'heading1', text: '一、检查范围与重点内容' },
        { type: 'paragraph', text: '本次专项检查覆盖各区县政府、市直各部门及重点下属企事业单位。重点核查制度落实、电子公文版式合规性（GB/T 33190 / GB/T 42133）、数据安全防护及应急预案演练情况。' },
        { type: 'heading1', text: '二、时间安排与实施步骤' },
        { type: 'heading2', text: '（一）自查自纠阶段（本月1日至15日）' },
        { type: 'paragraph', text: '各单位对照检查清单全面开展自查，建立问题台账，明确整改责任人和完成时限，立行立改。' },
        { type: 'heading2', text: '（二）集中抽查阶段（本月16日至25日）' },
        { type: 'paragraph', text: '市政府办公室会同有关部门组成联合督查组，采取“四不两直”方式开展实地抽查，对共性问题进行现场指导。' },
        { type: 'heading1', text: '三、工作要求' },
        { type: 'paragraph', text: '各区县、各部门要高度重视，主要负责同志亲自抓、负总责，严禁走过场、搞形式主义。请于本月底前将书面总结材料（OFD 电子版）报送市政府办公室。' },
      ],
      attachments: [`${year}年专项检查评分细则表`, '各区县联络员信息回执单'],
      signature: { org: '星河市人民政府', date: dateStr },
      footerRecord: {
        cc: '市委各部门，市人大常委会办公室，市政协办公室，市监委，市法院，市检察院。',
        printOrg: '星河市人民政府办公室',
        printDate: dateStr,
      },
      pageNumber: { enabled: true, style: 'gb9704', skipSinglePage: false },
    },
  };
}
