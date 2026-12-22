// ==================== 8 大强类型高层工具（OpenAI Function Calling Schema + 适配器） ====================
// 将原本平铺在 Prompt 里的 42 个碎动作收敛为 8 个语义清晰、强类型枚举约束的高层工具，
// 显著降低中小模型的动作混淆率（如把下划线发成 style_text、漏传作用域 target 等）。

export const AGENT_TOOLS_SCHEMA = [
  {
    type: 'function',
    function: {
      name: 'edit_text',
      description: '修改页面可见文字：替换词语/段内续写、设置局部文字样式（仅粗斜体/字色/字号/字体，严禁用于下划线/删除线/高亮）、删除段落、文末追加或指定段后插入新段。指定段落时必须传 target(段落id) 限定范围。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['replace', 'style', 'delete_paragraph', 'append_paragraph', 'insert_after'] },
          find: { type: 'string', description: '原文精确子串（replace/style 必填）' },
          replace: { type: 'string', description: '替换后的新文字（replace 必填）' },
          text: { type: 'string', description: '新段落内容（append_paragraph/insert_after 必填）' },
          target: { type: 'string', description: '目标段落 ID（如 "21"），用于限定作用域或定位段落' },
          page: { type: 'integer', description: '1-based 目标页码（可选）' },
          paraIndex: { type: 'integer', description: '1-based 页内段落序号（可选）' },
          bold: { type: 'boolean' },
          italic: { type: 'boolean' },
          color: { type: 'string', description: '十六进制颜色如 #dc2626' },
          size: { type: 'number', description: '字号（单位 mm：五号3.7/小四4.23/四号4.94/三号5.64/二号7.76）' },
          fontName: { type: 'string', description: 'SimSun/SimHei/KaiTi/FangSong/Microsoft YaHei' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'format_paragraph',
      description: '调整段落排版样式（字体/字号/对齐/首行缩进/行高/相对对齐/层级）、一键 GB/T 9704 国标公文规范排版，或全文防重叠重排。只传用户提及的变更字段，切勿擅改未提及样式。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['format', 'normalize_gb9704', 'relayout'] },
          target: { type: 'string', description: '段落 ID（如 "80"）、"first"、"last"、"all" 或原文片段' },
          page: { type: 'integer' },
          paraIndex: { type: 'integer' },
          fontName: { type: 'string' },
          size: { type: 'number', description: '字号（mm）' },
          bold: { type: 'boolean' },
          italic: { type: 'boolean' },
          color: { type: 'string' },
          align: { type: 'string', enum: ['left', 'center', 'right'] },
          firstLineIndentChars: { type: 'number', description: '首行缩进字符数（如 2）' },
          lineHeight: { type: 'number', description: '行高倍数（如 1.5）' },
          alignTo: { type: 'string', description: '参考段："prev" | "next" | "first" | 参考段文字' },
          edge: { type: 'string', enum: ['left', 'right', 'center', 'width'] },
          matchWidth: { type: 'boolean', description: '是否与参考段宽度一致' },
          flowMode: { type: 'string', enum: ['parallel', 'above', 'below'] },
          gap: { type: 'number', description: '重排段间距 mm（默认 3.2）' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'annotate_text',
      description: '文字批注与脱敏：添加高亮、下划线、删除线、敏感词涂黑脱敏、便签批注，或清除批注（不删水印/页眉页脚/页码）。支持传 target(段落id) 或 page 限定标注范围。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['highlight', 'underline', 'strikeout', 'redact', 'add_note', 'clear'] },
          find: { type: 'string', description: '要标注或涂黑的原文精确子串' },
          text: { type: 'string', description: '便签内容（add_note 必填）' },
          target: { type: 'string', description: '限定段落 ID（可选）' },
          page: { type: 'integer' },
          paraIndex: { type: 'integer' },
          color: { type: 'string', description: '标注颜色，如 #ffdd00 / #dc2626 / #000000' },
          category: { type: 'string', enum: ['all', 'highlight', 'drawing', 'note'] },
          id: { type: 'string', description: '单条批注 ID（clear 可选）' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'decorate_page',
      description: '页面装饰与公文要素：水印、页眉页脚、页码（均支持增量修改与 scope/pages）、顶部国标红头（带五角星红线）、末页底部国标版记（抄送+印发机关/日期）。',
      parameters: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: [
              'add_watermark', 'remove_watermark',
              'add_header_footer', 'remove_header_footer',
              'add_page_numbers', 'remove_page_numbers',
              'add_red_header', 'add_footer_record',
            ],
          },
          text: { type: 'string', description: '水印文字' },
          size: { type: 'number', description: '字号 mm（大水印默认 14）' },
          color: { type: 'string' },
          opacity: { type: 'number', description: '不透明度 0.05~1（透明60%对应0.4）' },
          angle: { type: 'number', description: '水印旋转角度（默认 -45）' },
          scope: { type: 'string', enum: ['all', 'odd', 'even', 'custom'] },
          pages: { type: 'string', description: '自定义页码如 "2" 或 "1-3"' },
          headerLeft: { type: 'string' },
          headerCenter: { type: 'string' },
          headerRight: { type: 'string' },
          footerLeft: { type: 'string' },
          footerCenter: { type: 'string' },
          footerRight: { type: 'string' },
          format: { type: 'string', enum: ['page-n-of-total', 'page-n', 'n-of-total', 'dash-n', '1'] },
          position: { type: 'string', enum: ['bottom-center', 'bottom-left', 'bottom-right', 'top-left', 'top-center', 'top-right'] },
          startNum: { type: 'integer' },
          skipFirstPage: { type: 'boolean' },
          issuer: { type: 'string', description: '红头发文机关名称' },
          docNumber: { type: 'string', description: '红头发文字号' },
          withStar: { type: 'boolean', description: '红头分隔线是否带居中红星' },
          cc: { type: 'string', description: '版记抄送机关（留空则为单行版记）' },
          printOrg: { type: 'string', description: '版记印发机关' },
          printDate: { type: 'string', description: '版记印发日期' },
          page: { type: 'integer' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'insert_element',
      description: '在文档中插入表格、水平分隔线或矩形/高亮/遮盖框。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['table', 'line', 'rect'] },
          rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          preset: { type: 'string', enum: ['rect', 'highlight', 'redact'] },
          page: { type: 'integer' },
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
          color: { type: 'string' },
          lineWidth: { type: 'number' },
          size: { type: 'number' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_object',
      description: '操作页面上的图片或图形对象（调整图层顺序、修改位置尺寸或删除），objId 来自上下文 pages[i].images / shapes。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['reorder', 'move_resize', 'delete'] },
          objId: { type: 'string' },
          page: { type: 'integer' },
          order: { type: 'string', enum: ['front', 'back', 'forward', 'backward'] },
          x: { type: 'number' },
          y: { type: 'number' },
          w: { type: 'number' },
          h: { type: 'number' },
        },
        required: ['op', 'objId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_pages',
      description: '页面级管理：旋转页面、新增空白页、删除页、移动调序或跳转至指定页。',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['rotate', 'add_blank', 'delete', 'move', 'go_to'] },
          page: { type: 'integer' },
          deg: { type: 'integer', description: '旋转角度（90 / -90 / 180）' },
          scope: { type: 'string', enum: ['custom', 'all'] },
          from: { type: 'integer' },
          to: { type: 'integer' },
        },
        required: ['op'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'doc_control',
      description: '文档级操作：生成全新公文（默认 redHeader=false，仅明确要求红头时为 true）、新建空白文档、全文查找/清除、撤销/重做、缩放、导出/打印、合规检测、剥离签章、只读/视图切换、更新元数据。',
      parameters: {
        type: 'object',
        properties: {
          op: {
            type: 'string',
            enum: [
              'generate_doc', 'new_blank', 'find', 'clear_find',
              'undo', 'redo', 'zoom', 'export',
              'check_compliance', 'strip_signatures', 'set_read_only',
              'set_view', 'update_metadata',
            ],
          },
          schema: {
            type: 'object',
            description: 'generate_doc 时的公文结构：{ docType, redHeader, issuer, docNumber, title, recipient, body:[{type,text,rows}], attachments, signature:{org,date}, footerRecord:{cc,printOrg,printDate} }',
          },
          title: { type: 'string' },
          author: { type: 'string' },
          query: { type: 'string' },
          steps: { type: 'integer' },
          zoom: { type: 'string' },
          format: { type: 'string', enum: ['ofd', 'pdf', 'archive', 'print'] },
          readOnly: { type: 'boolean' },
          showMargins: { type: 'boolean' },
          showRuler: { type: 'boolean' },
          showLineNumbers: { type: 'boolean' },
          showParagraphNumbers: { type: 'boolean' },
          drawer: { type: 'string', enum: ['nav', 'objects', 'annot', 'info', 'ai', 'none'] },
        },
        required: ['op'],
      },
    },
  },
];

/**
 * 将 OpenAI Function Calling 返回的 tool_calls 数组精确展开为标准内部执行计划：
 * 返回 { mode: 'generate', schema, reply } 或 { mode: 'actions', actions, reply }
 */
export function expandToolCallsToActions(toolCalls = [], assistantText = '') {
  const actions = [];
  let generateSchema = null;

  for (const tc of toolCalls || []) {
    if (!tc || !tc.function || !tc.function.name) continue;
    const fnName = String(tc.function.name).trim();
    let args = {};
    if (typeof tc.function.arguments === 'string') {
      try {
        args = JSON.parse(tc.function.arguments || '{}');
      } catch (_) {
        continue;
      }
    } else if (tc.function.arguments && typeof tc.function.arguments === 'object') {
      args = tc.function.arguments;
    }
    const op = String(args.op || '').trim();
    const rest = { ...args };
    delete rest.op;

    if (fnName === 'edit_text') {
      if (op === 'replace') actions.push({ action: 'replace_text', ...rest });
      else if (op === 'style') actions.push({ action: 'style_text', ...rest });
      else if (op === 'delete_paragraph') actions.push({ action: 'delete_paragraph', ...rest });
      else if (op === 'append_paragraph') actions.push({ action: 'append_paragraph', ...rest });
      else if (op === 'insert_after') actions.push({ action: 'insert_text_after', ...rest });
    } else if (fnName === 'format_paragraph') {
      if (op === 'normalize_gb9704') actions.push({ action: 'normalize_gb9704' });
      else if (op === 'relayout') actions.push({ action: 'relayout_document', gap: rest.gap || 3.2 });
      else actions.push({ action: 'format_paragraph', ...rest });
    } else if (fnName === 'annotate_text') {
      if (op === 'highlight' || op === 'underline' || op === 'strikeout') {
        actions.push({ action: 'annotate_text', kind: op, ...rest });
      } else if (op === 'redact') {
        actions.push({ action: 'redact_text', ...rest });
      } else if (op === 'add_note') {
        actions.push({ action: 'add_note', ...rest });
      } else if (op === 'clear') {
        actions.push({ action: 'clear_annotations', ...rest });
      }
    } else if (fnName === 'decorate_page') {
      const map = {
        add_watermark: 'add_watermark',
        remove_watermark: 'remove_watermark',
        add_header_footer: 'add_header_footer',
        remove_header_footer: 'remove_header_footer',
        add_page_numbers: 'add_page_numbers',
        remove_page_numbers: 'remove_page_numbers',
        add_red_header: 'add_red_header',
        add_footer_record: 'add_footer_record',
      };
      if (map[op]) actions.push({ action: map[op], ...rest });
    } else if (fnName === 'insert_element') {
      if (op === 'table') actions.push({ action: 'append_table', ...rest });
      else if (op === 'line') actions.push({ action: 'insert_line', ...rest });
      else if (op === 'rect') actions.push({ action: 'insert_rect', ...rest });
    } else if (fnName === 'manage_object') {
      if (op === 'reorder') actions.push({ action: 'reorder_object', ...rest });
      else if (op === 'move_resize') actions.push({ action: 'update_object_geometry', ...rest });
      else if (op === 'delete') actions.push({ action: 'delete_object', ...rest });
    } else if (fnName === 'manage_pages') {
      if (op === 'rotate') actions.push({ action: 'rotate_page', ...rest });
      else if (op === 'add_blank') actions.push({ action: 'add_blank_page' });
      else if (op === 'delete') actions.push({ action: 'delete_page', ...rest });
      else if (op === 'move') actions.push({ action: 'move_page', ...rest });
      else if (op === 'go_to') actions.push({ action: 'go_to_page', ...rest });
    } else if (fnName === 'doc_control') {
      if (op === 'generate_doc') {
        generateSchema = rest.schema || (rest.title && rest.body ? rest : null);
      } else if (op === 'new_blank') actions.push({ action: 'new_blank_doc', ...rest });
      else if (op === 'find') actions.push({ action: 'find_text', ...rest });
      else if (op === 'clear_find') actions.push({ action: 'clear_find' });
      else if (op === 'undo') actions.push({ action: 'undo', ...rest });
      else if (op === 'redo') actions.push({ action: 'redo', ...rest });
      else if (op === 'zoom') actions.push({ action: 'set_zoom', ...rest });
      else if (op === 'export') actions.push({ action: 'export_document', ...rest });
      else if (op === 'check_compliance') actions.push({ action: 'check_compliance' });
      else if (op === 'strip_signatures') actions.push({ action: 'strip_signatures' });
      else if (op === 'set_read_only') actions.push({ action: 'set_read_only', ...rest });
      else if (op === 'set_view') actions.push({ action: 'set_view_options', ...rest });
      else if (op === 'update_metadata') actions.push({ action: 'update_metadata', ...rest });
    }
  }

  const reply = String(assistantText || '').trim();
  if (generateSchema) {
    return { mode: 'generate', schema: generateSchema, reply: reply || '已按要求生成新公文文档。' };
  }
  return { mode: 'actions', actions, reply: reply || '已按指令执行文档操作。' };
}
