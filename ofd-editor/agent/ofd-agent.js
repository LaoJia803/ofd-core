// ==================== 混合式 OFD 智能体引擎（确定性规则引擎 + 抗格式漂移护栏） ====================
// 设计目标：
// 1. 确定性快路径（parseDeterministicCommand）：对明确的结构化/国标排版/增删改查指令，不经过 LLM 直接生成
//    100% 确定性的标准指令（< 5ms、零幻觉、零格式漂移、免 Key 可用）；
// 2. 抗漂移护栏（sanitizeAgentActions / sanitizeGenerateSchema）：对开放式写作/复杂多步等必须走 LLM 的场景，
//    在执行前对模型输出的每条指令做严格规范校验与防漂移清洗，杜绝擅改字号/字体/缩进、单位错位、空格伪缩进与越权红头。

const COLOR_MAP_MULTI = [
  ['红色', '#dc2626'], ['大红', '#cc0000'], ['国标红', '#cc0000'],
  ['蓝色', '#2563eb'], ['深蓝', '#1d4ed8'], ['绿色', '#16a34a'],
  ['黄色', '#facc15'], ['黑色', '#000000'], ['灰色', '#64748b'],
  ['浅灰', '#94a3b8'], ['紫色', '#7c3aed'], ['橙色', '#ea580c'],
  ['标红', '#dc2626'], ['变红', '#dc2626'],
];
const COLOR_MAP_SINGLE = [
  ['红', '#dc2626'], ['蓝', '#2563eb'], ['绿', '#16a34a'],
  ['黄', '#facc15'], ['黑', '#000000'], ['灰', '#64748b'],
  ['紫', '#7c3aed'], ['橙', '#ea580c'],
];

// 剔除引号内正文与非颜色复合词（如“黑体/红头/黑名单”），防止误提颜色
function stripNonColorNoise(text) {
  return String(text || '')
    .replace(/[「『“"'][^「『“"'」』”']*[」』”"']/g, ' ')
    .replace(/(?:黑体|红头|红星|黑名单|白名单|黄页|蓝图|绿灯)/g, ' ');
}

function extractColorFromPrompt(text, fallback = '') {
  const hex = String(text || '').match(/#[0-9a-fA-F]{6}\b/);
  if (hex) return hex[0];
  const cleaned = stripNonColorNoise(text);
  for (const [k, v] of COLOR_MAP_MULTI) {
    if (cleaned.includes(k)) return v;
  }
  for (const [k, v] of COLOR_MAP_SINGLE) {
    if (cleaned.includes(k)) return v;
  }
  return fallback;
}

function extractPageScope(text) {
  const m = String(text || '').match(/第\s*(\d+(?:\s*[-~—至,，]\s*\d+)*)\s*页/);
  if (!m) return { scope: 'all', pages: '' };
  const pages = m[1].replace(/[，、]/g, ',').replace(/[~—至]/g, '-').replace(/\s+/g, '');
  return { scope: 'custom', pages };
}

function stripQuotes(s) {
  return String(s || '').trim().replace(/^[「『“"'《【]+|[」』”"'》】]+$/g, '').trim();
}

// 检测是否包含开放式写作/润色/问答意图；若是则交由 LLM 处理
function isOpenEndedWriting(q) {
  return /(?:写一份|起草|生成一份|帮我写|润色|扩写|缩写|改写|总结|概括|提炼|翻译|分析|评价|检查错别字|怎么|为什么|什么意思|歌词|续写)/.test(q);
}

const PROTECTED_SPAN_RE = /\[第\d+页·第\d+(?:段|行)\([^\]]*\)\]|[「『“"'][^「『“"'」』”']*[」』”"']/g;

// 检测是否包含多步复合连接词（忽略引号与引用标签内标点）
function hasCompoundConnector(q) {
  const masked = String(q || '').replace(PROTECTED_SPAN_RE, '""');
  return /(?:，|,|；|;|。|\s)(?:并且|然后|同时|并把|再把|接着|另外|顺便)|[，；;]/.test(masked);
}

// 保护引号与引用标签内文本的复合指令子句切分器
function splitClausesRespectingQuotes(q) {
  const s = String(q || '');
  const placeholders = [];
  const masked = s.replace(PROTECTED_SPAN_RE, (m) => {
    const idx = placeholders.push(m) - 1;
    return `\uE000${idx}\uE001`;
  });
  return masked
    .split(/[，；;。]+|(?:并且|然后|同时|再把|并把)/)
    .map((seg) => seg.replace(/\uE000(\d+)\uE001/g, (_, i) => placeholders[Number(i)] || ''))
    .map((seg) => seg.replace(/^(?:并且|然后|同时|再|并|且|请|帮我)+/, '').trim())
    .filter(Boolean);
}

// 匹配段落引用标签或行引用标签：[第X页·第Y段(段落id:Z)] / [第X页·第Y行(所属段落id:Z...)]
function matchRefTag(text) {
  const m = String(text || '').match(/\[第(\d+)页·第(\d+)(段|行)\((?:所属)?段落id:(\d+)[^\]]*\)\]/);
  if (!m) return null;
  return {
    full: m[0],
    index: m.index,
    page: Number(m[1]),
    num: Number(m[2]),
    kind: m[3],
    targetId: m[4],
  };
}

// 通用段落样式解析器（同时服务于带引用标签的段落与“末段/最后一段/第一段/全文”自然语言指令）
function parseFormatPropsFromText(text) {
  const fmt = {};
  let matched = false;
  if (/(?:与(?:前一段|上一段)|前一段|上一段).*(?:左对齐|左边对齐)|(?:左对齐|左边对齐)(?:前一段|上一段)/.test(text)) {
    fmt.alignTo = 'prev';
    fmt.edge = 'left';
    matched = true;
  }
  if (/宽度(?:与(?:前一段|上一段))?一致|与(?:前一段|上一段)(?:同宽|等宽)|等宽/.test(text)) {
    fmt.alignTo = 'prev';
    fmt.matchWidth = true;
    matched = true;
  }
  if (/加粗/.test(text)) { fmt.bold = !/取消加粗|不加粗/.test(text); matched = true; }
  if (/斜体/.test(text)) { fmt.italic = !/取消斜体|不斜体/.test(text); matched = true; }
  if (/居中/.test(text)) { fmt.align = 'center'; matched = true; }
  else if (/右对齐|右边对齐/.test(text)) { fmt.align = 'right'; matched = true; }
  else if (/(?:左对齐|左边对齐)/.test(text)) {
    fmt.align = 'left';
    if (!fmt.edge) fmt.edge = 'left';
    matched = true;
  }
  const indM = text.match(/首行缩进\s*(\d+(?:\.\d+)?)\s*(?:字符|字)?/);
  if (indM) { fmt.firstLineIndentChars = Number(indM[1]); matched = true; }
  else if (/取消首行缩进|无缩进|顶格/.test(text)) { fmt.firstLineIndentChars = 0; matched = true; }
  const lhM = text.match(/(?:行高|行距)\s*(\d+(?:\.\d+)?)/);
  if (lhM) { fmt.lineHeight = Number(lhM[1]); matched = true; }
  // 避免把“红色高亮/黑色下划线”等批注颜色误判成段落文字颜色
  if (!/(?:高亮|下划线|删除线)/.test(text)) {
    const col = extractColorFromPrompt(text);
    if (col) { fmt.color = col; matched = true; }
  }
  const fontPairs = [
    ['黑体', 'SimHei'], ['宋体', 'SimSun'], ['仿宋', 'FangSong'],
    ['楷体', 'KaiTi'], ['微软雅黑', 'Microsoft YaHei'],
  ];
  for (const [k, v] of fontPairs) {
    if (text.includes(k)) { fmt.fontName = v; matched = true; break; }
  }
  const sizePairs = [
    ['小初', 12.7], ['初号', 14.82], ['小一', 8.47], ['一号', 9.17],
    ['小二', 6.35], ['二号', 7.76], ['小三', 5.29], ['三号', 5.64],
    ['小四', 4.23], ['四号', 4.94], ['小五', 3.18], ['五号', 3.7],
  ];
  for (const [k, v] of sizePairs) {
    if (text.includes(k)) { fmt.size = v; matched = true; break; }
  }
  if (fmt.size == null) {
    const mmM = text.match(/(\d+(?:\.\d+)?)\s*mm/i);
    if (mmM) { fmt.size = Number(mmM[1]); matched = true; }
  }
  return matched ? fmt : null;
}

/**
 * 第一层：确定性规则路由（支持单步明确指令，以及由多条明确子句组成的复合指令）
 * 命中时返回 { mode: 'actions', reply, actions, deterministic: true }；未命中返回 null（回落至 LLM）。
 */
export function parseDeterministicCommand(rawPrompt, docCtx = null) {
  const q = String(rawPrompt || '').trim();
  if (!q || isOpenEndedWriting(q)) return null;

  // 优先处理带段落/行引用标签的单段精准替换：如 "在[第1页·第5段(段落id:21)]文字中，将格式替换成图像"
  const scopedRef = matchRefTag(q);
  if (scopedRef) {
    const restAfterRef = q.slice(scopedRef.index + scopedRef.full.length).replace(/^(?:的?(?:文字|内容)?(?:中|里)?)[，,：:\s]*/, '').trim();
    const scopedRepM = restAfterRef.match(/^(?:请|帮我)?(?:把|将)\s*[「『“"']?([^「『“"'」』”']+?)[」』”"']?\s*(?:替换为|替换成|改为|改成|换成)\s*[「『“"']?([^「『“"'」』”']*?)[」』”"']?[。！!]?$/);
    if (scopedRepM && scopedRepM[1].trim()) {
      return {
        mode: 'actions',
        reply: `已将第 ${scopedRef.page} 页第 ${scopedRef.num} ${scopedRef.kind}中的「${scopedRepM[1].trim()}」替换为「${scopedRepM[2].trim()}」。`,
        actions: [{
          action: 'replace_text',
          target: scopedRef.targetId,
          page: scopedRef.page,
          find: scopedRepM[1].trim(),
          replace: scopedRepM[2].trim(),
        }],
        deterministic: true,
      };
    }
  }

  // 若包含多子句复合指令（且非版记/红头/换字等自带逗号的单项指令），尝试按子句全确定性拆解
  if (
    hasCompoundConnector(q) &&
    !/版记|红头/.test(q) &&
    !/^(?:请|帮我)?(?:把|将)\s*[「『“"']/.test(q)
  ) {
    const rawClauses = splitClausesRespectingQuotes(q);
    if (rawClauses.length >= 2 && rawClauses.length <= 8) {
      const mergedActions = [];
      let inheritedTarget = '';
      let allMatched = true;
      for (const cl of rawClauses) {
        // 先尝试按常规单句规则解析
        const single = parseSingleDeterministicClause(cl, docCtx, inheritedTarget);
        if (!single || !single.actions || !single.actions.length) {
          allMatched = false;
          break;
        }
        for (const act of single.actions) {
          if (act.action === 'format_paragraph') {
            if (act.target) inheritedTarget = act.target;
            const prev = mergedActions[mergedActions.length - 1];
            // 同一目标段落的连续样式调整合并为单条 format_paragraph，避免重复重排
            if (prev && prev.action === 'format_paragraph' && prev.target === act.target) {
              Object.assign(prev, act);
              if (prev.edge === 'left' && !prev.alignTo && act.alignTo) prev.alignTo = act.alignTo;
              continue;
            }
          }
          mergedActions.push(act);
        }
      }
      if (allMatched && mergedActions.length) {
        return {
          mode: 'actions',
          reply: `已按确定性规则拆解并执行 ${mergedActions.length} 项操作。`,
          actions: mergedActions,
          deterministic: true,
        };
      }
    }
    return null;
  }

  return parseSingleDeterministicClause(q, docCtx, '');
}

function parseSingleDeterministicClause(rawClause, docCtx = null, inheritedTarget = '') {
  const q = String(rawClause || '').trim();
  if (!q) return null;

  // 1. 一键 GB/T 9704 国标公文排版规范化
  if (/^(?:请|帮我)?(?:一键)?(?:按)?(?:GB\/?T\s*9704|国标|标准公文|公文)?(?:规范|格式化|标准)?(?:排版|格式化)(?:全文|文档|当前文档)?[。！!]?$/i.test(q) && /国标|9704|标准公文|规范/.test(q)) {
    return {
      mode: 'actions',
      reply: '已按 GB/T 9704 国标公文规范统一排版全文。',
      actions: [{ action: 'normalize_gb9704' }],
      deterministic: true,
    };
  }

  // 2. 重新排版 / 消除重叠
  if (/^(?:请|帮我)?(?:一键)?(?:重新排版|重排文档|消除重叠|整理排版|防重叠重排)[。！!]?$/.test(q)) {
    return {
      mode: 'actions',
      reply: '已执行全文档防重叠重新排版。',
      actions: [{ action: 'relayout_document', gap: 3.2 }],
      deterministic: true,
    };
  }

  // 3. 撤销 / 重做 / 合规检测 / 清除查找 / 剥离签章 / 新增空白页
  if (/^(?:撤销|撤回|undo)(?:\s*(\d+)\s*步)?[。！!]?$/i.test(q)) {
    const m = q.match(/(\d+)/);
    return {
      mode: 'actions',
      reply: '已执行撤销操作。',
      actions: [{ action: 'undo', steps: m ? Number(m[1]) : 1 }],
      deterministic: true,
    };
  }
  if (/^(?:重做|恢复上一步|redo)(?:\s*(\d+)\s*步)?[。！!]?$/i.test(q)) {
    const m = q.match(/(\d+)/);
    return {
      mode: 'actions',
      reply: '已执行重做操作。',
      actions: [{ action: 'redo', steps: m ? Number(m[1]) : 1 }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:做一下|进行|执行)?(?:OFD-?A|归档)?合规(?:性)?(?:检测|检查|校验)[。！!]?$/i.test(q)) {
    return {
      mode: 'actions',
      reply: '已完成 OFD-A 归档合规检测。',
      actions: [{ action: 'check_compliance' }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:新增|添加|插入)(?:一页|一个)?空白页[。！!]?$/.test(q)) {
    return {
      mode: 'actions',
      reply: '已新增一页空白页。',
      actions: [{ action: 'add_blank_page' }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:剥离|移除|解除)(?:电子|数字)?签章(?:解锁)?[。！!]?$/.test(q)) {
    return {
      mode: 'actions',
      reply: '已执行签章剥离解锁。',
      actions: [{ action: 'strip_signatures' }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:清除|取消|关闭)查找(?:高亮)?[。！!]?$/.test(q)) {
    return {
      mode: 'actions',
      reply: '已清除查找高亮。',
      actions: [{ action: 'clear_find' }],
      deterministic: true,
    };
  }

  // 4. 导出与打印
  const expM = q.match(/^(?:请|帮我)?(?:导出|下载|另存为|打印)(?:为|成)?\s*(OFD-?A|归档包|OFD|PDF|打印)?[。！!]?$/i);
  if (expM && (expM[1] || q.includes('打印'))) {
    const raw = (expM[1] || (q.includes('打印') ? 'print' : 'ofd')).toLowerCase();
    const format = /pdf/.test(raw) ? 'pdf' : (/归档|ofd-?a/.test(raw) ? 'archive' : (/print|打印/.test(raw) ? 'print' : 'ofd'));
    return {
      mode: 'actions',
      reply: `已触发${format === 'pdf' ? ' PDF ' : format === 'archive' ? ' OFD-A 归档包' : format === 'print' ? '打印' : ' OFD '}导出。`,
      actions: [{ action: 'export_document', format }],
      deterministic: true,
    };
  }

  // 5. 页面删除 / 旋转 / 跳转
  const delPageM = q.match(/^(?:请|帮我)?删除第\s*(\d+)\s*页[。！!]?$/);
  if (delPageM) {
    return {
      mode: 'actions',
      reply: `已删除第 ${delPageM[1]} 页。`,
      actions: [{ action: 'delete_page', page: Number(delPageM[1]) }],
      deterministic: true,
    };
  }
  const goPageM = q.match(/^(?:请|帮我)?(?:跳转|跳到|转到|切换到)第\s*(\d+)\s*页[。！!]?$/);
  if (goPageM) {
    return {
      mode: 'actions',
      reply: `已跳转至第 ${goPageM[1]} 页。`,
      actions: [{ action: 'go_to_page', page: Number(goPageM[1]) }],
      deterministic: true,
    };
  }
  const rotM = q.match(/^(?:请|帮我)?(?:把|将)?(全部页|所有页|第\s*\d+\s*页|当前页)(?:顺时针|逆时针)?旋转\s*(-?\d+)\s*(?:度|°)?[。！!]?$/);
  if (rotM) {
    const isAll = /全部|所有/.test(rotM[1]);
    const pNumM = rotM[1].match(/\d+/);
    let deg = Number(rotM[2]) || 90;
    if (q.includes('逆时针') && deg > 0) deg = -deg;
    const act = { action: 'rotate_page', deg };
    if (isAll) act.scope = 'all';
    else if (pNumM) act.page = Number(pNumM[0]);
    return {
      mode: 'actions',
      reply: `已旋转页面 ${deg}°。`,
      actions: [act],
      deterministic: true,
    };
  }

  // 6. 删除水印 / 页眉页脚 / 页码 / 清除批注
  if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?水印[。！!]?$/.test(q)) {
    const { scope, pages } = extractPageScope(q);
    return {
      mode: 'actions',
      reply: '已清除水印。',
      actions: [{ action: 'remove_watermark', scope, pages }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?(?:页眉页脚|页眉|页脚)[。！!]?$/.test(q)) {
    const { scope, pages } = extractPageScope(q);
    return {
      mode: 'actions',
      reply: '已删除页眉页脚。',
      actions: [{ action: 'remove_header_footer', scope, pages }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:删除|清除|去掉|移除)(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:的)?页码[。！!]?$/.test(q)) {
    const { scope, pages } = extractPageScope(q);
    return {
      mode: 'actions',
      reply: '已删除页码。',
      actions: [{ action: 'remove_page_numbers', scope, pages }],
      deterministic: true,
    };
  }
  if (/^(?:请|帮我)?(?:删除|清除|清空)(?:全部|所有)?(?:的)?(高亮|下划线|删除线|画笔|手绘|便签)?批注[。！!]?$/.test(q)) {
    const cat = /便签/.test(q) ? 'note' : (/画笔|手绘/.test(q) ? 'drawing' : (/高亮|下划线|删除线/.test(q) ? 'highlight' : 'all'));
    return {
      mode: 'actions',
      reply: '已清除对应批注。',
      actions: [{ action: 'clear_annotations', category: cat }],
      deterministic: true,
    };
  }

  // 7. 添加页码（纯确定性模板页）
  if (/^(?:请|帮我)?(?:给(?:全部|所有|第\s*[\d,\-]+\s*页)?(?:页面)?|在(?:顶部|底部|页眉|页脚)?)?(?:添加|加上|插入|设置)(?:公文|居中|左对齐|右对齐|底部|顶部|右下|左下|右上|左上)*(?:的)?页码[。！!]?$/.test(q)) {
    const { scope, pages } = extractPageScope(q);
    const vPos = /顶部|上方|页眉/.test(q) ? 'top' : 'bottom';
    const hAlign = /左/.test(q) ? 'left' : (/右/.test(q) ? 'right' : 'center');
    const format = /公文/.test(q) ? 'dash-n' : 'page-n-of-total';
    return {
      mode: 'actions',
      reply: '已按标准模板页添加页码。',
      actions: [{ action: 'add_page_numbers', format, position: `${vPos}-${hAlign}`, scope, pages }],
      deterministic: true,
    };
  }

  // 8. 精确文字替换：把「A」替换为「B」 / 将A改成B
  const repM = q.match(/^(?:请|帮我)?(?:把|将)\s*[「『“"']?([^「『“"'」』”']+?)[」』”"']?\s*(?:替换为|替换成|改为|改成|换成)\s*[「『“"']?([^「『“"'」』”']*?)[」』”"']?[。！!]?$/);
  if (repM && repM[1].trim() && !/^(?:最后一段|第一段|第\d+段|红头|水印|页眉|页脚|页码)/.test(repM[1].trim())) {
    return {
      mode: 'actions',
      reply: `已将「${repM[1].trim()}」替换为「${repM[2].trim()}」。`,
      actions: [{ action: 'replace_text', find: repM[1].trim(), replace: repM[2].trim() }],
      deterministic: true,
    };
  }

  // 8b. 明确文字批注（高亮 / 下划线 / 删除线）：如 "高亮文字丢手绢" / "文字抓住他添加下划线红色" / "给「抓住他」加红色下划线"
  if (/(?:高亮|下划线|删除线)/.test(q) && !/(?:清除|删除|去掉|取消).*(?:高亮|下划线|删除线|批注)/.test(q)) {
    const kind = /下划线/.test(q) ? 'underline' : /删除线/.test(q) ? 'strikeout' : 'highlight';
    const defaultColors = { highlight: '#ffdd00', underline: '#16a34a', strikeout: '#dc2626' };
    const color = extractColorFromPrompt(q, defaultColors[kind]);
    let targetFind = '';
    const quoted = q.match(/[「『“"']([^「『“"'」』”']+)[」』”"']/);
    if (quoted) {
      targetFind = quoted[1].trim();
    } else {
      // 提取常见句式中的目标词：如 "文字抓住他添加下划线红色" / "高亮文字丢手绢" / "给抓住他加红色下划线"
      const m1 = q.match(/^(?:请|帮我)?(?:给|为|把|将)?(?:文字|词语|内容)?\s*([^\s「『“"'」』”']+?)\s*(?:添加|加上|加|画|标|设置)(?:一个|一条)?(?:[^\s]*?)(?:高亮|下划线|删除线)/);
      const m2 = q.match(/^(?:请|帮我)?(?:高亮|下划线|删除线)(?:标注|标记)?(?:文字|词语|内容)?[：:\s]*([^\s，,。！!]+)$/);
      if (m1 && m1[1]) targetFind = m1[1].trim();
      else if (m2 && m2[1]) targetFind = m2[1].trim();
    }
    targetFind = stripQuotes(targetFind).replace(/^(?:文字|词语|内容)/, '').trim();
    if (targetFind && !/^(?:选中|这段|最后一段|第一段|第\d+段|全文)/.test(targetFind)) {
      const kindLabel = kind === 'underline' ? '下划线' : kind === 'strikeout' ? '删除线' : '高亮';
      return {
        mode: 'actions',
        reply: `已为「${targetFind}」添加${kindLabel}批注。`,
        actions: [{ action: 'annotate_text', find: targetFind, kind, color }],
        deterministic: true,
      };
    }
  }

  // 8c. 明确敏感词涂黑脱敏：如 "涂黑「张三」" / "把张三涂黑脱敏" / "对「机密」打码"
  if (/(?:涂黑|脱敏|打码)/.test(q) && !/(?:清除|取消|删除)/.test(q)) {
    let targetFind = '';
    const quoted = q.match(/[「『“"']([^「『“"'」』”']+)[」』”"']/);
    if (quoted) {
      targetFind = quoted[1].trim();
    } else {
      const m1 = q.match(/^(?:请|帮我)?(?:把|将|对)?(?:敏感词|文字|内容)?\s*([^\s「『“"'」』”']+?)\s*(?:涂黑|脱敏|打码)/);
      const m2 = q.match(/^(?:请|帮我)?(?:涂黑|脱敏|打码)(?:文字|词语|内容)?[：:\s]*([^\s，,。！!]+)$/);
      if (m1 && m1[1]) targetFind = m1[1].trim();
      else if (m2 && m2[1]) targetFind = m2[1].trim();
    }
    targetFind = stripQuotes(targetFind).replace(/^(?:敏感词|文字|词语|内容)/, '').trim();
    if (targetFind && !/^(?:选中|这段|最后一段|第一段|第\d+段|全文)/.test(targetFind)) {
      return {
        mode: 'actions',
        reply: `已对「${targetFind}」执行涂黑脱敏。`,
        actions: [{ action: 'redact_text', find: targetFind, color: '#000000' }],
        deterministic: true,
      };
    }
  }

  // 9. 插入红头（确定性 GB/T 9704 规范）
  const redM = q.match(/^(?:请|帮我)?(?:在(?:当前文档|文档)?(?:顶部|第\s*1\s*页)?|给(?:当前)?文档(?:顶部)?)?(?:插入|添加|加上)(?:一个)?(?:国标)?红头(?:[：:]\s*(.+))?$/);
  if (redM) {
    const rest = (redM[1] || '').trim();
    let issuer = '';
    let docNumber = '';
    const numM = rest.match(/(?:[,，;；\s]*)(?:发文字号|文号)[：:]?\s*([^\s,，;；。]+)/);
    if (numM) {
      docNumber = stripQuotes(numM[1]);
      issuer = stripQuotes(rest.slice(0, numM.index));
    } else {
      issuer = stripQuotes(rest);
    }
    if (issuer) {
      return {
        mode: 'actions',
        reply: `已按 GB/T 9704 标准插入红头「${issuer}」。`,
        actions: [{ action: 'add_red_header', issuer, docNumber, withStar: true }],
        deterministic: true,
      };
    }
  }

  // 10. 添加版记（双行 / 单行）
  if (/^(?:请|帮我)?(?:在(?:文档)?(?:末尾|末页|底部)?|给(?:当前)?文档(?:末尾|末页)?)?(?:添加|插入|加上)(?:一个)?(?:国标|单行|双行)?版记/.test(q)) {
    const ccM = q.match(/抄送[：:]\s*([^；;。]+?)(?=[,，]\s*(?:印发机关|印发单位|印发日期|日期)|$)/);
    const orgM = q.match(/(?:印发机关|印发单位)[：:]\s*([^,，;；。]+)/);
    const dateM = q.match(/(?:印发日期|日期)[：:]\s*([^,，;；。]+)/);
    const cc = ccM ? stripQuotes(ccM[1]) : '';
    const printOrg = orgM ? stripQuotes(orgM[1]) : '';
    const printDate = dateM ? stripQuotes(dateM[1]) : '';
    if (cc || printOrg || printDate) {
      return {
        mode: 'actions',
        reply: cc ? '已在末页底部添加国标双行版记。' : '已在末页底部添加国标单行版记。',
        actions: [{ action: 'add_footer_record', cc, printOrg, printDate }],
        deterministic: true,
      };
    }
  }

  // 11. 明确带引用标签的段落/行操作：[第X页·第Y段(段落id:ID)] / [第X页·第Y行(所属段落id:ID...)]
  const refTag = matchRefTag(q);
  if (refTag) {
    const targetId = refTag.targetId;
    const rest = q.replace(refTag.full, '').trim();
    if (/^(?:删除|删掉|去掉)[。！!]?$/.test(rest)) {
      return {
        mode: 'actions',
        reply: `已删除第 ${refTag.page} 页第 ${refTag.num} ${refTag.kind}所在段落。`,
        actions: [{ action: 'delete_paragraph', target: targetId, page: refTag.page }],
        deterministic: true,
      };
    }
    const fmtProps = parseFormatPropsFromText(rest);
    if (fmtProps) {
      return {
        mode: 'actions',
        reply: `已按指令调整第 ${refTag.page} 页第 ${refTag.num} ${refTag.kind}所在段落样式。`,
        actions: [{ action: 'format_paragraph', target: targetId, page: refTag.page, ...fmtProps }],
        deterministic: true,
      };
    }
  }

  // 12. 明确的段落位置目标（末段/最后一段/第一段/全文，或复合指令中继承上一子句目标）的排版样式指令
  if (!/(?:高亮|下划线|删除线|水印|页眉|页脚|页码|红头|版记|涂黑|脱敏)/.test(q)) {
    let target = '';
    if (/^(?:请|帮我)?(?:把|将)?(?:末段|最后一段|尾段)/.test(q)) target = 'last';
    else if (/^(?:请|帮我)?(?:把|将)?(?:第一段|首段)/.test(q)) target = 'first';
    else if (/^(?:请|帮我)?(?:把|将)?(?:全文|所有段落|全部段落)/.test(q)) target = 'all';
    else if (inheritedTarget) target = inheritedTarget;
    if (target) {
      const fmtProps = parseFormatPropsFromText(q);
      if (fmtProps) {
        if (fmtProps.edge === 'left' && !fmtProps.alignTo && inheritedTarget) {
          // 紧随“宽度与上一段一致”之后的“并且左边对齐”，默认指与上一段左对齐
          fmtProps.alignTo = 'prev';
        }
        return {
          mode: 'actions',
          reply: '已按指令调整目标段落排版样式。',
          actions: [{ action: 'format_paragraph', target, ...fmtProps }],
          deterministic: true,
        };
      }
    }
  }

  return null;
}

/**
 * 第二层：抗格式漂移护栏（对 LLM 返回的 actions 进行严格清洗与规范约束）
 */
export function sanitizeAgentActions(actions = [], userPrompt = '', docCtx = null) {
  const q = String(userPrompt || '');
  const list = Array.isArray(actions) ? actions : [actions];
  const out = [];
  const notes = [];

  const qNoNoise = stripNonColorNoise(q);
  const qClauses = splitClausesRespectingQuotes(q);
  const getLocalClause = (keyword) => {
    if (!keyword || qClauses.length <= 1) return q;
    const hit = qClauses.find((c) => c.includes(keyword));
    return hit || q;
  };
  const pickScope = (a) => {
    const sc = {};
    if (a.target != null && String(a.target).trim() !== '') sc.target = a.target;
    if (a.page != null) sc.page = a.page;
    if (a.paraIndex != null) sc.paraIndex = a.paraIndex;
    return sc;
  };

  const userMentionedFont = /(字体|宋体|仿宋|黑体|楷体|微软雅黑|SimSun|FangSong|SimHei|KaiTi|YaHei)/i.test(q);
  const userMentionedSize = /(字号|字体大小|号字|[一二三四五六初]号|小[一二三四五六]|大一点|小一点|\d+\s*(?:pt|mm|px))/i.test(q);
  const userMentionedColor = /(颜色|改色|标红|变红|红|蓝|绿|黄|黑|灰|紫|橙|#[0-9a-f]{6})/i.test(qNoNoise);
  const userMentionedBold = /(加粗|粗体|取消加粗|不加粗)/i.test(q);
  const userMentionedItalic = /(斜体|倾斜|取消斜体)/i.test(q);
  const userMentionedIndent = /(缩进|顶格)/i.test(q);
  const userMentionedLineHeight = /(行高|行距)/i.test(q);
  const userMentionedAlign = /(左对齐|右对齐|居中|对齐)/i.test(q);
  const userMentionedWidth = /(宽度|等宽|变宽|变窄|拉宽|占满)/i.test(q);

  for (const raw of list) {
    if (!raw || !raw.action) continue;
    const act = { ...raw };

    // 护栏 1：拦截 LLM 用 replace_text 在段首加空格来模拟首行缩进，或把“加删除线”误写成清空文字
    if (act.action === 'replace_text' && act.find && typeof act.replace === 'string') {
      const findStr = String(act.find);
      const repStr = String(act.replace);
      const localQ = getLocalClause(findStr);
      if (repStr === '' && /删除线/.test(localQ) && !/删掉|删除文字|删除该段|删除整段/.test(localQ)) {
        const color = extractColorFromPrompt(localQ, '#dc2626');
        notes.push('已将误删文字的 replace_text 纠正为 annotate_text(strikeout)');
        out.push({ action: 'annotate_text', ...pickScope(act), find: findStr, kind: 'strikeout', color });
        continue;
      }
      if (repStr.endsWith(findStr) && /^[ \u3000]+$/.test(repStr.slice(0, repStr.length - findStr.length))) {
        const spaces = repStr.slice(0, repStr.length - findStr.length);
        const chars = spaces.includes('\u3000') ? spaces.length : Math.max(1, Math.round(spaces.length / 2));
        notes.push(`已将空格伪缩进转换为原生首行缩进（${Math.min(8, chars)} 字符）`);
        out.push({ action: 'format_paragraph', ...pickScope(act), target: act.target || findStr, firstLineIndentChars: Math.min(8, chars) });
        continue;
      }
    }

    // 护栏 1b：拦截 LLM 把“下划线/删除线/高亮/涂黑脱敏”误输出成 style_text（按子句语义判定，避免复合指令误伤合法 style_text，同时保留作用域）
    if (act.action === 'style_text' && act.find) {
      const localQ = getLocalClause(String(act.find));
      const hasExplicitTextStyle = act.bold != null || act.italic != null || act.size != null || act.fontName != null || act.font != null;
      const localHasTextStyleIntent = /(?:加粗|斜体|字号|字体|标红|变红|改色|文字颜色|字色)/.test(localQ);
      if (/(?:涂黑|脱敏|打码)/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle) {
        notes.push('已将误用的 style_text 纠正为 redact_text');
        out.push({ action: 'redact_text', ...pickScope(act), find: act.find, color: '#000000' });
        continue;
      }
      const wantUnderline = Boolean(act.underline) || (/下划线/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle);
      const wantStrike = Boolean(act.strikeout || act.strikethrough) || (/删除线/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle);
      const wantHighlight = Boolean(act.highlight) || (/高亮/.test(localQ) && !localHasTextStyleIntent && !hasExplicitTextStyle);
      if (wantUnderline || wantStrike || wantHighlight) {
        const kind = wantUnderline ? 'underline' : wantStrike ? 'strikeout' : 'highlight';
        const defaultColors = { highlight: '#ffdd00', underline: '#16a34a', strikeout: '#dc2626' };
        const color = act.color || extractColorFromPrompt(localQ, defaultColors[kind]);
        notes.push(`已将误用的 style_text 纠正为 annotate_text(${kind})`);
        out.push({ action: 'annotate_text', ...pickScope(act), find: act.find, kind, color });
        continue;
      }
      // style_text 同样执行未请求样式剥离，避免用户只说“加粗”时模型擅改字号/字体/颜色
      const strippedStyle = [];
      if (!userMentionedFont && (act.fontName !== undefined || act.font !== undefined)) { delete act.fontName; delete act.font; strippedStyle.push('font'); }
      if (!userMentionedSize && (act.size !== undefined || act.fontSize !== undefined)) { delete act.size; delete act.fontSize; strippedStyle.push('size'); }
      if (!userMentionedColor && act.color !== undefined) { delete act.color; strippedStyle.push('color'); }
      if (!userMentionedBold && act.bold !== undefined) { delete act.bold; strippedStyle.push('bold'); }
      if (!userMentionedItalic && act.italic !== undefined) { delete act.italic; strippedStyle.push('italic'); }
      if (strippedStyle.length) notes.push(`已剥离 style_text 未请求的样式字段：${strippedStyle.join(',')}`);
    }

    // 护栏 1c：拦截 LLM 把“整段加下划线/删除线/高亮”误输出成 format_paragraph（保留作用域且不误伤复合指令）
    if (act.action === 'format_paragraph') {
      const hasExplicitParaStyle = act.bold != null || act.italic != null || act.size != null || act.fontName != null || act.align != null || act.alignTo != null || act.firstLineIndentChars != null || act.lineHeight != null || act.matchWidth != null;
      const localQ = getLocalClause(String(act.target || '').replace(/^#/, ''));
      const localHasParaIntent = /加粗|斜体|字号|字体|缩进|行高|行距|对齐|宽度/.test(localQ);
      const wantUnderline = Boolean(act.underline) || (/下划线/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle);
      const wantStrike = Boolean(act.strikeout || act.strikethrough) || (/删除线/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle);
      const wantHighlight = Boolean(act.highlight) || (/高亮/.test(localQ) && !localHasParaIntent && !hasExplicitParaStyle);
      if (wantUnderline || wantStrike || wantHighlight) {
        let anchorText = '';
        const tgt = String(act.target || '').replace(/^#/, '').trim();
        if (docCtx && Array.isArray(docCtx.pages) && /^\d+$/.test(tgt)) {
          for (const pg of docCtx.pages) {
            const hitP = (pg.paragraphs || []).find((p) => String(p.id) === tgt);
            if (hitP && hitP.text) { anchorText = hitP.text; break; }
          }
        }
        if (!anchorText && tgt && !/^(?:first|last|all|\d+)$/.test(tgt)) anchorText = tgt;
        if (anchorText) {
          const kind = wantUnderline ? 'underline' : wantStrike ? 'strikeout' : 'highlight';
          const defaultColors = { highlight: '#ffdd00', underline: '#16a34a', strikeout: '#dc2626' };
          const color = act.color || extractColorFromPrompt(localQ, defaultColors[kind]);
          notes.push(`已将误用的 format_paragraph 纠正为 annotate_text(${kind})`);
          out.push({ action: 'annotate_text', ...pickScope(act), find: anchorText, kind, color });
          continue;
        }
      }
      // 清除 format_paragraph 不支持的伪字段，防止干扰
      delete act.underline;
      delete act.strikeout;
      delete act.strikethrough;
      delete act.highlight;
    }

    // 护栏 2：format_paragraph 严格防漂移——剥离用户未提及却被 LLM 擅自塞入的字体/字号/颜色/缩进/宽度字段
    if (act.action === 'format_paragraph') {
      const stripped = [];
      if (!userMentionedFont && (act.fontName !== undefined || act.font !== undefined)) { delete act.fontName; delete act.font; stripped.push('font'); }
      if (!userMentionedSize && (act.size !== undefined || act.fontSize !== undefined)) { delete act.size; delete act.fontSize; stripped.push('size'); }
      if (!userMentionedColor && act.color !== undefined) { delete act.color; stripped.push('color'); }
      if (!userMentionedBold && act.bold !== undefined) { delete act.bold; stripped.push('bold'); }
      if (!userMentionedItalic && act.italic !== undefined) { delete act.italic; stripped.push('italic'); }
      if (!userMentionedIndent && (act.firstLineIndentChars !== undefined || act.firstLineIndent !== undefined || act.indent !== undefined)) {
        delete act.firstLineIndentChars; delete act.firstLineIndent; delete act.indent; stripped.push('indent');
      }
      if (!userMentionedLineHeight && act.lineHeight !== undefined) { delete act.lineHeight; stripped.push('lineHeight'); }
      if (!userMentionedAlign && !act.alignTo && act.align !== undefined) { delete act.align; stripped.push('align'); }
      if (!userMentionedWidth && !act.matchWidth && act.w !== undefined) { delete act.w; stripped.push('w'); }
      if (stripped.length) notes.push(`已剥离未请求的样式字段：${stripped.join(',')}`);
      if (act.lineHeight != null) act.lineHeight = Math.max(1.0, Math.min(3.0, Number(act.lineHeight) || 1.5));
      if (act.firstLineIndentChars != null) act.firstLineIndentChars = Math.max(0, Math.min(8, Number(act.firstLineIndentChars) || 0));
    }

    // 护栏 3：字号单位防漂移（非水印场景若 LLM 误传 pt 如 16 / 22，自动按 1pt = 0.3528mm 换算）
    if (act.size != null && typeof act.size === 'number' && act.action !== 'add_watermark' && act.size > 16) {
      const orig = act.size;
      act.size = Number((act.size * 0.3528).toFixed(2));
      notes.push(`字号 ${orig}pt 已换算为 ${act.size}mm`);
    }

    // 护栏 4：水印透明度百分比归一化（同时纠正“透明 60%”误填为不透明度 0.6 的常见反转错误）
    if (act.action === 'add_watermark') {
      const transM = !/不透明/.test(q) ? q.match(/透明(?:度)?\s*(\d{1,2})\s*%/) : null;
      if (transM) {
        const expectedOpacity = Number(Math.max(0.05, Math.min(1, 1 - Number(transM[1]) / 100)).toFixed(2));
        const curOp = act.opacity != null ? (Number(act.opacity) > 1 ? Number(act.opacity) / 100 : Number(act.opacity)) : null;
        if (curOp == null || Math.abs(curOp - expectedOpacity) > 0.08) {
          notes.push(`水印「透明${transM[1]}%」已校正为不透明度 ${expectedOpacity}`);
          act.opacity = expectedOpacity;
        }
      } else if (act.opacity != null) {
        let op = Number(act.opacity);
        if (Number.isFinite(op)) {
          if (op > 1) {
            notes.push(`水印不透明度 ${op}% 已归一化为 ${(op / 100).toFixed(2)}`);
            op = op / 100;
          }
          act.opacity = Math.max(0.05, Math.min(1, op));
        }
      }
    }

    out.push(act);
  }
  return { actions: out, notes };
}

/**
 * 生成新文档 Schema 的抗漂移护栏（确保未明确要求红头时绝不擅自加红头）
 */
export function sanitizeGenerateSchema(schema, userPrompt = '') {
  if (!schema || typeof schema !== 'object') return { schema, notes: [] };
  const q = String(userPrompt || '');
  const wantRed = /红头|红星|正式公文/.test(q);
  const next = { ...schema };
  const notes = [];
  if (!wantRed && (next.redHeader || next.issuer || next.docNumber)) {
    next.redHeader = false;
    next.issuer = '';
    next.docNumber = '';
    notes.push('未要求红头，已自动关闭 redHeader 并清空红头字段');
  }
  return { schema: next, notes };
}
