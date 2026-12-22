// ==================== AI 公文助手面板（多模型、队列/暂停/接管、三层混合执行与日志调试） ====================
import { $, setStatus, closeAllUiSelects } from './ui-controls.js';

export function initAiPanel(ctx) {
  // ==================== AI 公文助手（多模型配置 + 对话生成公文 + 多轮修改） ====================
  const AI_CFG_KEY = 'ofd_ai_config_v1';
  const AI_PROFILES_KEY = 'ofd_ai_profiles_v1';
  let aiStore = { activeId: 'local', profiles: [] };
  try {
    const savedProfiles = JSON.parse(localStorage.getItem(AI_PROFILES_KEY) || 'null');
    if (savedProfiles && Array.isArray(savedProfiles.profiles)) {
      aiStore = {
        activeId: savedProfiles.activeId || 'local',
        profiles: savedProfiles.profiles.filter((p) => p && p.id && p.model),
      };
    } else {
      // 兼容旧版单模型配置，自动迁移为首个已保存模型
      const legacy = JSON.parse(localStorage.getItem(AI_CFG_KEY) || 'null');
      if (legacy && legacy.apiKey && legacy.apiKey.trim()) {
        const migrated = {
          id: 'p_migrated',
          baseUrl: legacy.baseUrl || 'https://api.openai.com/v1',
          apiKey: legacy.apiKey.trim(),
          model: legacy.model || 'gpt-4o-mini',
        };
        aiStore = { activeId: migrated.id, profiles: [migrated] };
        localStorage.setItem(AI_PROFILES_KEY, JSON.stringify(aiStore));
      }
    }
  } catch (_) {}

  function saveAiStore() {
    try { localStorage.setItem(AI_PROFILES_KEY, JSON.stringify(aiStore)); } catch (_) {}
  }

  function getActiveAiProfile() {
    if (!aiStore.activeId || aiStore.activeId === 'local') return null;
    return aiStore.profiles.find((p) => p.id === aiStore.activeId) || null;
  }

  const aiModelMenu = document.createElement('div');
  aiModelMenu.id = 'aiModelDropdownMenu';
  aiModelMenu.className = 'ui-select-menu';
  aiModelMenu.style.minWidth = '232px';
  document.body.appendChild(aiModelMenu);
  aiModelMenu.addEventListener('click', (ev) => ev.stopPropagation());
  function closeAiModelMenu() { aiModelMenu.classList.remove('open'); }
  document.addEventListener('click', closeAiModelMenu);

  let aiConfigOpen = false;
  let aiEditingProfileId = null; // null 表示新增模型，否则表示编辑对应 id 模型
  let aiBusy = false;
  let aiPaused = false;
  let aiAbortController = null;
  let aiAbortRequested = false;
  const aiQueue = []; // [{ id, promptText, parts }]
  let aiQueueSeq = 0;

  // 隐藏调试后门：连点左侧「AI 公文助手」标题 10 次以上打开实时通信日志面板
  const aiDebugLogs = [];
  let aiDebugPanelOpen = false;
  let aiTitleClickCount = 0;
  let aiTitleClickTimer = null;

  const aiDebugPanel = document.createElement('div');
  aiDebugPanel.id = 'aiDebugPanel';
  aiDebugPanel.className = 'ai-debug-panel';
  aiDebugPanel.innerHTML =
    '<div class="ai-debug-head">' +
      '<span class="ai-debug-title" id="aiDebugTitle">AI 通信日志（0）</span>' +
      '<div class="ai-debug-actions">' +
        '<button type="button" class="ai-debug-btn" id="btnAiDebugCopyAll">复制全部</button>' +
        '<button type="button" class="ai-debug-btn" id="btnAiDebugClear">清空</button>' +
        '<button type="button" class="ai-debug-btn" id="btnAiDebugClose">关闭</button>' +
      '</div>' +
    '</div>' +
    '<div class="ai-debug-body" id="aiDebugBody"></div>';
  document.body.appendChild(aiDebugPanel);

  function renderAiDebugPanel() {
    const titleEl = $('aiDebugTitle');
    const bodyEl = $('aiDebugBody');
    if (!titleEl || !bodyEl) return;
    titleEl.textContent = `AI 通信日志（${aiDebugLogs.length}）`;
    if (!aiDebugPanelOpen) return;
    if (!aiDebugLogs.length) {
      bodyEl.innerHTML = '<div class="ai-debug-empty">暂无通信记录，发送一条 AI 对话即可实时查看请求与返回详情。</div>';
      return;
    }
    const escHtml = (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    bodyEl.innerHTML = '';
    for (let i = aiDebugLogs.length - 1; i >= 0; i--) {
      const log = aiDebugLogs[i];
      const card = document.createElement('div');
      card.className = 'ai-debug-card';
      const statusTxt = log.status === 'pending'
        ? '请求中…'
        : log.status === 'ok'
          ? `成功 ${log.durationMs}ms`
          : `失败 ${log.durationMs || 0}ms`;
      const reqStr = log.requestPayload ? JSON.stringify(log.requestPayload, null, 2) : '(无)';
      const rawStr = log.rawResponse != null ? (typeof log.rawResponse === 'string' ? log.rawResponse : JSON.stringify(log.rawResponse, null, 2)) : '(等待返回…)';
      const parsedStr = log.parsedResult != null ? JSON.stringify({ parsed: log.parsedResult, executed: log.execLogs || [] }, null, 2) : (log.error ? `Error: ${log.error}` : '(等待解析…)');

      card.innerHTML =
        `<div class="ai-debug-card-head">` +
          `<span class="ai-debug-tag ${log.status}">${statusTxt}</span>` +
          `<span style="color:#94a3b8;">#${log.seq}</span>` +
          `<span style="color:#38bdf8;">${escHtml(log.model)}</span>` +
          `<span style="color:#64748b;margin-left:auto;">${escHtml(log.time)}</span>` +
        `</div>` +
        `<div class="ai-debug-prompt"><strong>用户：</strong>${escHtml(log.userPrompt)}</div>` +
        `<details class="ai-debug-sec"${i === aiDebugLogs.length - 1 ? ' open' : ''}>` +
          `<summary><span>发送内容 Request (${reqStr.length} 字符)</span><button type="button" class="ai-debug-btn" data-copy="req">复制</button></summary>` +
          `<pre class="ai-debug-pre">${escHtml(reqStr)}</pre>` +
        `</details>` +
        `<details class="ai-debug-sec"${log.status !== 'pending' && i === aiDebugLogs.length - 1 ? ' open' : ''}>` +
          `<summary><span>模型原始返回 Raw Response</span><button type="button" class="ai-debug-btn" data-copy="raw">复制</button></summary>` +
          `<pre class="ai-debug-pre">${escHtml(rawStr)}</pre>` +
        `</details>` +
        `<details class="ai-debug-sec">` +
          `<summary><span>解析与执行结果 Parsed &amp; Executed</span><button type="button" class="ai-debug-btn" data-copy="parsed">复制</button></summary>` +
          `<pre class="ai-debug-pre">${escHtml(parsedStr)}</pre>` +
        `</details>`;

      card.querySelectorAll('[data-copy]').forEach((btn) => {
        btn.addEventListener('click', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          const k = btn.dataset.copy;
          const txt = k === 'req' ? reqStr : k === 'raw' ? rawStr : parsedStr;
          navigator.clipboard?.writeText(txt).then(() => {
            btn.textContent = '已复制';
            setTimeout(() => { btn.textContent = '复制'; }, 1200);
          }).catch(() => {});
        });
      });
      bodyEl.appendChild(card);
    }
  }

  $('btnAiDebugClose').addEventListener('click', () => {
    aiDebugPanelOpen = false;
    aiDebugPanel.classList.remove('open');
  });
  $('btnAiDebugClear').addEventListener('click', () => {
    aiDebugLogs.length = 0;
    renderAiDebugPanel();
  });
  $('btnAiDebugCopyAll').addEventListener('click', () => {
    const txt = JSON.stringify(aiDebugLogs, null, 2);
    navigator.clipboard?.writeText(txt).then(() => {
      $('btnAiDebugCopyAll').textContent = '已复制';
      setTimeout(() => { $('btnAiDebugCopyAll').textContent = '复制全部'; }, 1200);
    }).catch(() => {});
  });

  // 监听侧边栏标题「AI 公文助手」连点 10 次以上触发隐藏日志面板
  $('drawerTitle').addEventListener('click', () => {
    if (ctx.drawerMode !== 'ai') return;
    aiTitleClickCount++;
    clearTimeout(aiTitleClickTimer);
    aiTitleClickTimer = setTimeout(() => { aiTitleClickCount = 0; }, 3500);
    if (aiTitleClickCount >= 10) {
      aiTitleClickCount = 0;
      aiDebugPanelOpen = !aiDebugPanelOpen;
      aiDebugPanel.classList.toggle('open', aiDebugPanelOpen);
      if (aiDebugPanelOpen) renderAiDebugPanel();
    }
  });
  const aiMessages = [
    {
      role: 'assistant',
      text: '你好！我可以按 GB/T 9704 国标为你生成红头通知、请示、报告、会议纪要，并立即加载到右侧编辑器供原地修改；也可以对当前文档下达修改指令（如加水印、加页码、替换文字、追加段落）。\n\n未配置 API Key 时默认使用「本地模板引擎」，点击右上角「模型配置」可接入任意 OpenAI 兼容大模型。',
      badges: ['GB/T 9704 红头公文', '多轮指令修改'],
    },
  ];

  function extractJsonObject(rawText) {
    const str = String(rawText || '').trim();
    const fenced = str.match(/```(?:json)?\s*([\s\S]*?)```/i);
    let candidate = fenced ? fenced[1].trim() : str;
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      candidate = candidate.slice(firstBrace, lastBrace + 1);
    }
    try {
      return JSON.parse(candidate);
    } catch (firstErr) {
      // 容错修复常见大模型 JSON 瑕疵：尾逗号、字符串内未转义的换行/制表符
      let fixed = candidate.replace(/,\s*([}\]])/g, '$1');
      let out = '';
      let inStr = false;
      let esc = false;
      for (let i = 0; i < fixed.length; i++) {
        const ch = fixed[i];
        if (esc) {
          out += ch;
          esc = false;
          continue;
        }
        if (ch === '\\' && inStr) {
          out += ch;
          esc = true;
          continue;
        }
        if (ch === '"') {
          inStr = !inStr;
          out += ch;
          continue;
        }
        if (inStr && ch === '\n') { out += '\\n'; continue; }
        if (inStr && ch === '\r') { out += '\\r'; continue; }
        if (inStr && ch === '\t') { out += '\\t'; continue; }
        out += ch;
      }
      try {
        return JSON.parse(out);
      } catch (_) {
        throw firstErr;
      }
    }
  }

  async function callLlmForOfd(userPrompt, debugEntry, signal) {
    let docSummary = '';
    if (ctx.editor.getDocumentContext) {
      const docCtx = await ctx.editor.getDocumentContext({ maxChars: 4000, fileName: ctx.currentFileName });
      if (docCtx) docSummary = JSON.stringify(docCtx);
    }
    const sysPrompt =
      '你是 GB/T 33190-2016 OFD 专业编辑与党政机关公文助手。严格只返回单个合法 JSON（禁用 Markdown 代码块，字符串双引号转义为 \\"），reply 简洁直给（≤30字）以加快响应：\n' +
      '【模式1 生成新文档】生成公文/通知/请示/报告/纪要或整篇重写：\n' +
      '{"mode":"generate","reply":"简短说明","schema":{"docType":"notice|request|report|minutes|official","redHeader":false,"issuer":"","docNumber":"","signer":"","title":"标题","recipient":"主送","body":[{"type":"paragraph|heading1|heading2|heading3|table","text":"...","rows":[["..."]]}],"attachments":[],"signature":{"org":"机关","date":"YYYY年M月D日"},"footerRecord":{"cc":"","printOrg":"","printDate":""}}}\n' +
      '【模式2 修改当前文档】返回 {"mode":"actions","reply":"简短说明","actions":[...]}，仅传需改字段：\n' +
      '1) 文本与段落（target 优先段落 id 如 "59"，也支持 page+paraIndex 如 page:2,paraIndex:3 或 "first"|"last"|"all"|精确原文）：\n' +
      '  - 改可见文字/段内续写（指定某段时务必传 target 段落 id 限定替换范围，避免误改其它段）：{"action":"replace_text","target":"可选段落id","find":"段落text中精确子串","replace":"新文字"}\n' +
      '  - 局部文字样式（仅改某几个字的颜色/加粗/斜体/字体/字号，不动整段；注意：下划线/删除线/高亮必须用 annotate_text，严禁用 style_text）：{"action":"style_text","find":"精确子串","bold":true,"color":"#dc2626","italic":false,"size":5.0,"fontName":""}\n' +
      '  - 删除段落：{"action":"delete_paragraph","target":"59","page":2,"paraIndex":3}\n' +
      '  - 追加/插段（二选一，严禁对同段文字同时输出两个动作；默认最大版心占满左对齐，仅继承前后字体字号）：{"action":"append_paragraph","text":"..."} | {"action":"insert_text_after","target":"59","text":"..."}\n' +
      '  - 追加表格：{"action":"append_table","rows":[["列1","列2"],["值1","值2"]],"size":4.2}\n' +
      '2) 排版与对齐（未提及样式切勿擅改，禁止编造 w 数值）：\n' +
      '  - 段落样式/对齐/层级：{"action":"format_paragraph","target":"59","page":2,"paraIndex":3,"fontName":"","size":5.0,"bold":true,"italic":false,"color":"#000","align":"left|center|right","firstLineIndentChars":2,"lineHeight":1.5,"alignTo":"prev|next|first|参考段","edge":"left|right|center|width","matchWidth":true,"flowMode":"parallel|above|below"}\n' +
      '  - 一键国标公文排版（GB/T 9704：标题二号小标宋居中、一级黑体、二级楷体、正文三号仿宋缩进2字并自动重排）：{"action":"normalize_gb9704"}\n' +
      '  - 重排防重叠：{"action":"relayout_document","gap":3.2}\n' +
      '3) 模板页 TemplatePage（参考 commonData.templatePages / headerFooter / pageNumbers，增量覆盖）：\n' +
      '  - 页眉页脚：{"action":"add_header_footer","headerLeft":"","headerCenter":"","headerRight":"","footerLeft":"","footerCenter":"","footerRight":"","scope":"all|custom","pages":""} | {"action":"remove_header_footer","scope":"all","pages":""}\n' +
      '  - 页码：{"action":"add_page_numbers","format":"page-n-of-total|page-n|n-of-total|dash-n|1","position":"bottom-center|bottom-left|bottom-right|top-left|top-center|top-right","startNum":1,"skipFirstPage":false,"scope":"all|custom","pages":""} | {"action":"remove_page_numbers","scope":"all","pages":""}\n' +
      '4) 水印与批注 Annotations（参考 commonData.watermarks 与 pages[i].annotations）：\n' +
      '  - 水印（size单位mm：五号3.7/四号5.0/三号5.6/大水印14；opacity=不透明度，透明60%→0.4）：{"action":"add_watermark","text":"水印","size":14,"color":"#dc2626","opacity":0.4,"angle":-45,"scope":"all|odd|even|custom","pages":"2"} | {"action":"remove_watermark","scope":"all","pages":""}\n' +
      '  - 文字标注/脱敏/查找：{"action":"annotate_text","find":"精确子串","kind":"highlight|underline|strikeout","color":"#facc15"} | {"action":"redact_text","find":"精确子串","color":"#000000"} | {"action":"find_text","query":"关键词"} | {"action":"clear_find"}\n' +
      '  - 便签与清批注（不删模板页/水印；高亮/下划线/删除线→highlight，画笔/矩形→drawing，便签→note）：{"action":"add_note","text":"...","color":"#eab308","page":1} | {"action":"clear_annotations","id":"","category":"all|highlight|drawing|note"}\n' +
      '5) 图形、红头与对象（objId 来自 pages[i].images 或 shapes，boundary 为国标 ST_Box [x,y,w,h] mm）：\n' +
      '  - 在当前文档顶部插入国标红头（机关名+可选文号+红星分隔线，自动下移正文防重叠）：{"action":"add_red_header","issuer":"某某市人民政府文件","docNumber":"某政发〔2026〕1号","withStar":true}\n' +
      '  - 在末页底部添加国标版记（上粗线+抄送+中细线+印发机关/印发日期+下粗线，空间不足自动加页）：{"action":"add_footer_record","cc":"各县（市、区）人民政府，市直有关单位。","printOrg":"某某市人民政府办公室","printDate":"2026年3月6日"}\n' +
      '  - 插入线/框：{"action":"insert_line","color":"#CC0000","lineWidth":0.7} | {"action":"insert_rect","preset":"rect|highlight|redact","page":1,"x":28,"y":50,"w":60,"h":16,"color":"#dc2626"}\n' +
      '  - 调序/几何/删除：{"action":"reorder_object","page":1,"objId":"24","order":"front|back|forward|backward"} | {"action":"update_object_geometry","page":1,"objId":"24","x":20,"y":30,"w":80,"h":60} | {"action":"delete_object","page":1,"objId":"24"}\n' +
      '6) 页面、视图与文档：\n' +
      '  - 页面：{"action":"rotate_page","deg":90,"page":1,"scope":"custom|all"} | {"action":"add_blank_page"} | {"action":"delete_page","page":2} | {"action":"move_page","from":2,"to":1} | {"action":"go_to_page","page":1}\n' +
      '  - 文档/视图/导出：{"action":"new_blank_doc","title":"未命名"} | {"action":"strip_signatures"} | {"action":"set_read_only","readOnly":true} | {"action":"set_view_options","showMargins":false,"showRuler":false,"showLineNumbers":true,"showParagraphNumbers":true,"drawer":"nav|objects|annot|info|ai|none"} | {"action":"undo","steps":1} | {"action":"redo","steps":1} | {"action":"set_zoom","zoom":"fit-width|fit-page|1.25"} | {"action":"check_compliance"} | {"action":"export_document","format":"ofd|pdf|archive|print"} | {"action":"update_metadata","title":"...","author":"..."}\n' +
      '【模式3 纯问答/总结】{"mode":"chat","reply":"准确简洁的中文回答"}\n' +
      '【铁律】\n' +
      '1. 精准定位：优先采用用户引用标签中的段落ID/行号（匹配 paragraphs[j].id 与 lines:[start,end]）及非空 selection.id；次选精确 id；最后用原文子串。\n' +
      '2. 默认非红头：redHeader 必须为 false 且 issuer/docNumber 留空，仅在用户明确要求“红头”时开启。\n' +
      '3. 可见改字必用 replace_text（find 严格取自 paragraphs[j].text），绝不用 update_metadata 代替改字。\n' +
      '4. 缩进/行高/对齐/字号/颜色必用 format_paragraph，严禁用空格模拟首行缩进。\n' +
      '5. 增量继承：修改模板页（页眉页脚/页码）、水印或段落样式时，参考 commonData 或目标 style 仅覆盖变更项；简短追问延续上轮目标。\n' +
      '6. 截断保护：budget.paragraphsTruncated 为 true 时，带 truncated:true 的段落仅作大纲定位，禁止整篇重写。\n' +
      (docSummary ? `\n【OFD标准结构化上下文 GB/T 33190-2016 JSON v3.0】\n${docSummary}` : '\n（当前未加载文档）');

    // 携带最近 6 条对话历史（附带上一轮实际执行徽章，便于大模型准确理解简短追问）
    const historyMsgs = aiMessages
      .slice(1, -2)
      .filter((m) => m && m.text && !(m.badges && m.badges.includes('出错')))
      .slice(-6)
      .map((m) => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: m.role === 'assistant' && m.badges && m.badges.length
          ? `${m.text}\n[已执行：${m.badges.join('；')}]`
          : m.text,
      }));

    const toolsSchema = Array.isArray(OFDEditor.AGENT_TOOLS_SCHEMA) && OFDEditor.AGENT_TOOLS_SCHEMA.length
      ? OFDEditor.AGENT_TOOLS_SCHEMA
      : null;

    // 精简版 Function Calling 系统提示词：动作枚举与参数类型由 8 大强类型工具 Schema 强制约束，减少 Token 消耗与模型混淆
    const toolSysPrompt =
      '你是 GB/T 33190-2016 OFD 专业编辑与党政机关公文助手。修改文档请直接调用对应工具（可一次并发调用多个工具）；纯问答/总结直接用简洁中文回复（不调工具）。\n' +
      '【核心铁律】\n' +
      '1. 精准作用域：指定某段/某页修改或标注时，务必传入 target（段落 id，取自下方 JSON 的 paragraphs[j].id）或 page，避免误改其它段。\n' +
      '2. 区分样式与批注：下划线、删除线、高亮、涂黑脱敏必须调用 annotate_text，严禁调用 edit_text(op:"style") 或 format_paragraph！\n' +
      '3. 严禁格式漂移：format_paragraph / edit_text(op:"style") 只传用户明确要求的字段，切勿擅改未提及的字体/字号/颜色/缩进/宽度；严禁用空格模拟首行缩进。\n' +
      '4. 默认非红头：生成公文时 redHeader 必须为 false 且 issuer/docNumber 留空，仅在用户明确要求“红头”时开启。\n' +
      '5. 增量继承：修改水印/页眉页脚/页码时参考 commonData 仅覆盖变更项；水印透明 60% 对应 opacity:0.4。\n' +
      (docSummary ? `\n【OFD标准结构化上下文 GB/T 33190-2016 JSON v3.0】\n${docSummary}` : '\n（当前未加载文档）');

    const activeProf = getActiveAiProfile();
    if (!activeProf || !activeProf.apiKey) throw new Error('未选择有效的大模型配置');
    const endpoint = String(activeProf.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '') + '/chat/completions';

    const doFetch = async (mode) => {
      const useTools = mode === 'tools' && toolsSchema;
      const payload = {
        model: activeProf.model || 'gpt-4o-mini',
        temperature: 0.15,
        messages: [
          { role: 'system', content: useTools ? toolSysPrompt : sysPrompt },
          ...historyMsgs,
          { role: 'user', content: userPrompt },
        ],
      };
      if (useTools) {
        payload.tools = toolsSchema;
        payload.tool_choice = 'auto';
      } else if (mode === 'json') {
        payload.response_format = { type: 'json_object' };
      }
      if (debugEntry) {
        debugEntry.endpoint = endpoint;
        debugEntry.requestPayload = payload;
        renderAiDebugPanel();
      }
      return await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${activeProf.apiKey.trim()}`,
        },
        body: JSON.stringify(payload),
        signal,
      });
    };

    let usedMode = toolsSchema ? 'tools' : 'json';
    let resp = await doFetch(usedMode);
    if (usedMode === 'tools' && (resp.status === 400 || resp.status === 422)) {
      // 兼容不支持原生 Function Calling tools 的端点，自动降级为 JSON 模式
      usedMode = 'json';
      resp = await doFetch('json');
    }
    if (usedMode === 'json' && resp.status === 400) {
      // 兼容不支持 response_format: json_object 的 OpenAI 兼容端点
      usedMode = 'plain';
      resp = await doFetch('plain');
    }
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      if (debugEntry) {
        debugEntry.rawResponse = `HTTP ${resp.status}\n${errTxt}`;
        renderAiDebugPanel();
      }
      throw new Error(`模型接口返回 ${resp.status}${errTxt ? '：' + errTxt.slice(0, 120) : ''}`);
    }
    const data = await resp.json();
    const msg = data && data.choices && data.choices[0] && data.choices[0].message;
    const toolCalls = msg && Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const content = msg && typeof msg.content === 'string' ? msg.content : '';
    if (debugEntry) {
      debugEntry.rawResponse = toolCalls.length
        ? JSON.stringify({ tool_calls: toolCalls, content }, null, 2)
        : (content || JSON.stringify(data, null, 2));
      renderAiDebugPanel();
    }
    if (toolCalls.length && OFDEditor.expandToolCallsToActions) {
      return OFDEditor.expandToolCallsToActions(toolCalls, content);
    }
    if (!content) throw new Error('模型未返回有效内容');
    // Function Calling 模式下若模型未调工具直接回复纯中文（文档问答/总结），直接作为 chat 返回
    if (usedMode === 'tools') {
      const trimmed = content.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
        try { return extractJsonObject(trimmed); } catch (_) {}
      }
      return { mode: 'chat', reply: trimmed };
    }
    return extractJsonObject(content);
  }

  function renderAiMessagesOnly(msgList) {
    if (!msgList) return;
    msgList.innerHTML = '';
    for (const m of aiMessages) {
      const div = document.createElement('div');
      div.className = `ai-msg ${m.role}`;
      if (m.role === 'user' && Array.isArray(m.parts) && m.parts.length) {
        for (const p of m.parts) {
          if (p.type === 'ref' && p.ref) {
            const isLine = p.ref.kind === 'line';
            const chip = document.createElement('span');
            chip.className = 'ai-ref-tag ' + (isLine ? 'kind-line' : 'kind-paragraph');
            chip.innerHTML =
              `<span class="ai-ref-badge">${isLine ? 'L' + p.ref.lineIndex : 'P' + p.ref.paraIndex}</span>` +
              `<span class="ai-ref-label">${isLine ? `第${p.ref.page}页·第${p.ref.lineIndex}行` : `第${p.ref.page}页·第${p.ref.paraIndex}段`}</span>`;
            div.appendChild(chip);
          } else if (p.text) {
            const tSpan = document.createElement('span');
            tSpan.className = 'ai-msg-text-seg';
            tSpan.textContent = p.text;
            div.appendChild(tSpan);
          }
        }
      } else {
        div.textContent = m.text;
      }
      if (m.badges && m.badges.length) {
        const bw = document.createElement('div');
        bw.className = 'ai-msg-badges';
        for (const b of m.badges) {
          const sp = document.createElement('span');
          sp.className = 'ai-msg-badge';
          sp.textContent = b;
          bw.appendChild(sp);
        }
        div.appendChild(bw);
      }
      msgList.appendChild(div);
    }
    msgList.scrollTop = msgList.scrollHeight;
  }

  function renderAiQueueBarOnly(barEl) {
    if (!barEl) return;
    barEl.classList.toggle('has-items', aiQueue.length > 0);
    if (!aiQueue.length) {
      barEl.innerHTML = '';
      return;
    }
    barEl.innerHTML =
      `<div class="ai-queue-head">` +
        `<span>待执行队列（${aiQueue.length}）${aiPaused ? ' · 已暂停' : ''}</span>` +
        `<span class="ai-queue-head-btns">` +
          `<button type="button" class="ai-queue-mini-btn" id="btnAiQueueToggle">${aiPaused ? '继续' : '暂停'}</button>` +
          `<button type="button" class="ai-queue-mini-btn danger" id="btnAiQueueClear">清空</button>` +
        `</span>` +
      `</div>` +
      `<div class="ai-queue-list" id="aiQueueList"></div>`;
    const listEl = barEl.querySelector('#aiQueueList');
    aiQueue.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'ai-queue-item';
      const idxSp = document.createElement('span');
      idxSp.className = 'ai-queue-idx';
      idxSp.textContent = `#${idx + 1}`;
      const txtSp = document.createElement('span');
      txtSp.className = 'ai-queue-text';
      const preview = item.promptText.replace(/\s+/g, ' ');
      txtSp.textContent = preview;
      txtSp.title = item.promptText;
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ai-queue-del';
      delBtn.title = '移出队列';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', () => {
        const pos = aiQueue.findIndex((q) => q.id === item.id);
        if (pos >= 0) aiQueue.splice(pos, 1);
        syncAiDynamicViews();
      });
      row.append(idxSp, txtSp, delBtn);
      listEl.appendChild(row);
    });
    const toggleBtn = barEl.querySelector('#btnAiQueueToggle');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        if (aiPaused) resumeAiExecution();
        else pauseAiExecution();
      });
    }
    const clearBtn = barEl.querySelector('#btnAiQueueClear');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        aiQueue.length = 0;
        if (!aiBusy) aiPaused = false;
        syncAiDynamicViews();
      });
    }
  }

  function syncAiFootControls(bodyEl) {
    if (!bodyEl) return;
    const pauseBtn = bodyEl.querySelector('#btnAiPause');
    const resumeBtn = bodyEl.querySelector('#btnAiResume');
    const sendBtn = bodyEl.querySelector('#btnAiSend');
    if (pauseBtn) pauseBtn.style.display = aiBusy ? '' : 'none';
    if (resumeBtn) {
      const showResume = !aiBusy && aiPaused && aiQueue.length > 0;
      resumeBtn.style.display = showResume ? '' : 'none';
      if (showResume) resumeBtn.textContent = `继续 (${aiQueue.length})`;
    }
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = (aiBusy || aiPaused) ? '加入队列' : '发送';
    }
  }

  function syncAgentWorkingOverlay(forceOff = false) {
    const glowEl = $('agentCanvasGlow');
    const hudEl = $('agentCanvasHud');
    const isActive = !forceOff && !aiAbortRequested && Boolean(aiBusy);
    document.body.classList.toggle('agent-working', isActive);
    if (isActive && ctx.editor) {
      // AI 操作中禁止画布编辑：自动提交/退出可能打开的行内编辑与对象选区
      if (ctx.editor.activeTextEdit && ctx.editor.commitTextEdit) {
        ctx.editor.commitTextEdit().catch(() => {});
      }
      if (ctx.editor.clearSelection) ctx.editor.clearSelection();
    }
    if (!glowEl || !hudEl) return;
    glowEl.classList.toggle('active', isActive);
    hudEl.classList.toggle('active', isActive);
  }

  // AI 操作中拦截画布编辑类快捷键（撤销/重做/删除/保存），但保留 AI 输入框正常打字入队与画布滚动快捷键
  document.addEventListener('keydown', (ev) => {
    if (!document.body.classList.contains('agent-working')) return;
    const t = ev.target;
    const inAiOrForm = t && (t.closest && t.closest('#aiPromptInput, #aiCfgBox') || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
    if (inAiOrForm) return;
    const k = String(ev.key || '').toLowerCase();
    if (k === 'delete' || k === 'backspace' || ((ev.ctrlKey || ev.metaKey) && ['z', 'y', 's', 'x', 'v'].includes(k))) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  }, true);

  if ($('btnAgentTakeover')) {
    $('btnAgentTakeover').addEventListener('click', () => {
      pauseAiExecution(true);
    });
  }

  // 局部刷新消息区、队列条与底部按钮，避免在 AI 执行期间重建输入框打断用户连续输入与中文输入法
  function syncAiDynamicViews() {
    syncAgentWorkingOverlay();
    if (ctx.drawerMode !== 'ai') return;
    const bodyEl = $('drawerBody');
    if (!bodyEl) return;
    const msgList = bodyEl.querySelector('#aiMessagesList');
    if (!msgList) {
      renderAiDrawer(bodyEl);
      return;
    }
    renderAiMessagesOnly(msgList);
    renderAiQueueBarOnly(bodyEl.querySelector('#aiQueueBar'));
    syncAiFootControls(bodyEl);
  }

  function pauseAiExecution(isTakeover = false) {
    const takeover = isTakeover === true;
    aiPaused = true;
    if (aiBusy) {
      aiAbortRequested = true;
      if (aiAbortController) {
        try { aiAbortController.abort(); } catch (_) {}
      }
      setStatus(takeover ? '已接管，公文助手操作已暂停' : '已暂停 AI 执行', 'info');
    } else if (aiQueue.length) {
      setStatus(takeover ? '已接管，AI 队列已暂停' : '已暂停 AI 队列执行', 'info');
    }
    syncAgentWorkingOverlay(true);
    syncAiDynamicViews();
  }

  function resumeAiExecution() {
    aiPaused = false;
    setStatus('已恢复 AI 队列执行', 'ok');
    syncAiDynamicViews();
    processAiQueue();
  }

  function processAiQueue() {
    if (aiBusy || aiPaused || !aiQueue.length) return;
    const next = aiQueue.shift();
    syncAiDynamicViews();
    if (next) runSingleAiTask(next.promptText, next.parts);
  }

  async function handleAiSend(promptText, displayParts = null) {
    const q = String(promptText || '').trim();
    if (!q) return;
    if (aiBusy || aiPaused) {
      aiQueue.push({ id: ++aiQueueSeq, promptText: q, parts: displayParts });
      setStatus(`已加入 AI 队列（当前待执行 ${aiQueue.length} 条）`, 'info');
      syncAiDynamicViews();
      return;
    }
    await runSingleAiTask(q, displayParts);
  }

  async function runSingleAiTask(q, displayParts = null) {
    aiBusy = true;
    aiAbortRequested = false;
    aiAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    aiMessages.push({ role: 'user', text: q, parts: displayParts });
    const activeProf = getActiveAiProfile();
    const tStart = performance.now();
    const debugEntry = {
      seq: aiDebugLogs.length + 1,
      time: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
      model: activeProf ? activeProf.model : '本地模板模式',
      endpoint: activeProf ? activeProf.baseUrl : 'local',
      userPrompt: q,
      status: 'pending',
      durationMs: 0,
      requestPayload: activeProf ? null : { mode: 'local', prompt: q },
      rawResponse: null,
      parsedResult: null,
      execLogs: [],
      error: null,
    };
    aiDebugLogs.push(debugEntry);
    renderAiDebugPanel();

    const pendingIdx = aiMessages.push({
      role: 'assistant',
      text: activeProf ? `正在调用 ${activeProf.model} 能力，请稍等...` : '正在调用 本地模板引擎 能力，请稍等...',
      badges: [],
    }) - 1;
    syncAiDynamicViews();

    try {
      const normalizeAiResult = (raw) => {
        let r = raw;
        if (r && !r.mode) {
          if (r.schema) r = { ...r, mode: 'generate' };
          else if (r.title && r.body) r = { mode: 'generate', reply: r.reply, schema: r };
          else if (Array.isArray(r.actions)) r = { ...r, mode: 'actions' };
          else if (r.action) r = { mode: 'actions', reply: r.reply, actions: [r] };
        } else if (r && r.mode === 'generate' && !r.schema && r.title && r.body) {
          r = { mode: 'generate', reply: r.reply, schema: r };
        } else if (r && r.mode === 'actions' && !Array.isArray(r.actions) && r.action) {
          r = { mode: 'actions', reply: r.reply, actions: [r] };
        }
        return r;
      };

      const docCtx = ctx.editor.getDocumentContext
        ? await ctx.editor.getDocumentContext({ maxChars: 2400, fileName: ctx.currentFileName })
        : null;

      const batchPreHistCursor = (ctx.editor.history && Array.isArray(ctx.editor.history.stack))
        ? ctx.editor.history.cursor
        : -1;
      const execOpts = { shouldAbort: () => aiAbortRequested, preHistCursor: batchPreHistCursor };

      // ===== 第 1 层：确定性规则路由引擎（零 LLM 调用、零格式漂移、毫秒级直达） =====
      const detRes = OFDEditor.parseDeterministicCommand
        ? OFDEditor.parseDeterministicCommand(q, docCtx)
        : null;
      let detPartialOk = null;
      if (detRes && detRes.mode === 'actions' && Array.isArray(detRes.actions) && detRes.actions.length) {
        const detExec = await ctx.editor.applyAiActions(detRes.actions, execOpts);
        // 仅当全部步骤成功（failed === 0）或被用户接管中止或无 LLM 可兜底时直接返回；部分失败则交由 LLM 仅补修失败项
        if ((detExec.executed > 0 && detExec.failed === 0) || detExec.aborted || !activeProf) {
          debugEntry.model = '确定性规则引擎';
          debugEntry.endpoint = 'rule-engine';
          debugEntry.requestPayload = { mode: 'deterministic', prompt: q };
          debugEntry.rawResponse = detRes;
          debugEntry.parsedResult = detRes;
          const badges = ['规则引擎直达', ...(detExec.logs.length ? detExec.logs : ['未匹配到可执行操作'])];
          debugEntry.execLogs = badges;
          aiMessages[pendingIdx] = {
            role: 'assistant',
            text: detExec.aborted
              ? '已接管，规则引擎后续步骤已中止。'
              : (detExec.failed > 0 ? `部分步骤未命中（${detExec.failed} 项），其余已完成。` : (detRes.reply || '已由确定性规则引擎完成文档操作。')),
            badges,
          };
          debugEntry.status = 'ok';
          debugEntry.durationMs = Math.round(performance.now() - tStart);
          return;
        }
        if (detExec.executed > 0 && detExec.failed > 0) {
          detPartialOk = detExec;
        }
      }

      // ===== 第 2 层：大模型规划（复杂语义、公文撰稿、模糊改写，或规则引擎部分失败补修） =====
      const llmPrompt = detPartialOk
        ? `【规则引擎部分完成，请仅补修未命中项】用户原需求：「${q}」。\n` +
          `已完成（切勿重复执行）：${(detPartialOk.details || []).filter((d) => d.ok).map((d) => d.message).join('；')}\n` +
          `未命中失败项：${(detPartialOk.details || []).filter((d) => !d.ok).map((d) => `${d.action} → ${d.message}`).join('；')}\n` +
          `请直接调用对应工具（或返回标准 JSON actions）仅修复上述失败项。`
        : q;
      const rawRes = activeProf
        ? await callLlmForOfd(llmPrompt, debugEntry, aiAbortController ? aiAbortController.signal : undefined)
        : OFDEditor.generateLocalOfficialDocFromPrompt(q);
      if (aiAbortRequested) {
        const abortErr = new Error('已暂停当前 AI 任务');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      if (!activeProf) debugEntry.rawResponse = rawRes;
      debugEntry.parsedResult = rawRes;

      let result = normalizeAiResult(rawRes);

      // 防幻觉闭环：若用户明确下达修改指令，但模型以 chat 模式口头声称“已修改/已添加”却未下发任何 actions，自动纠错重试 1 次
      const looksLikeEditIntent = /(修改|替换|改成|改为|删除|删掉|去掉|追加|插入|添加|加上|设置|标红|变红|加粗|斜体|高亮|下划线|删除线|涂黑|对齐|缩进|行高|水印|页眉|页脚|页码|红头|版记|抄送|印发|旋转|重排|国标|规范排版|导出|改色|字号|字体)/.test(q);
      if (
        activeProf &&
        !aiAbortRequested &&
        result &&
        result.mode === 'chat' &&
        looksLikeEditIntent &&
        /(已为您|已经为您|已完成|已修改|已替换|已添加|已删除|已设置|已加粗|已高亮|已标红|已插入|已追加)/.test(String(result.reply || ''))
      ) {
        aiMessages[pendingIdx] = {
          role: 'assistant',
          text: `检测到模型未下发操作指令，正在自动纠错重试...`,
          badges: ['自动纠错'],
        };
        syncAiDynamicViews();
        const retryPrompt =
          `【系统纠错】用户原需求：「${q}」。你上一轮返回了 mode:"chat" 并口头说已完成，但未输出任何 actions，文档实际未被修改！` +
          `请严格对照最新 OFD JSON 上下文，立即返回 {"mode":"actions","reply":"...","actions":[...]} 完成用户的修改操作。`;
        const retryRaw = await callLlmForOfd(retryPrompt, debugEntry, aiAbortController ? aiAbortController.signal : undefined);
        if (!aiAbortRequested) {
          debugEntry.parsedResult = { first: rawRes, retry: retryRaw };
          const retryNorm = normalizeAiResult(retryRaw);
          if (retryNorm && retryNorm.mode === 'actions' && Array.isArray(retryNorm.actions) && retryNorm.actions.length) {
            result = retryNorm;
          }
        }
      }

      // ===== 第 3 层：后置格式防漂移拦截器（剥离模型擅自篡改的样式、纠正单位与假缩进） =====
      const guardNotes = [];
      if (result && result.mode === 'generate' && result.schema) {
        if (OFDEditor.sanitizeGenerateSchema) {
          const gs = OFDEditor.sanitizeGenerateSchema(result.schema, q);
          result.schema = gs.schema;
          if (gs.notes && gs.notes.length) guardNotes.push(...gs.notes);
        }
        const loaded = await ctx.editor.loadOfficialDoc(result.schema);
        ctx.currentFileName = (loaded.title || 'AI公文').replace(/[\\/:*?"<>|]/g, '_') + '.ofd';
        ctx.currentFileHandle = null;
        setStatus(`AI 已生成《${loaded.title}》（共 ${loaded.pageCount} 页），可直接点击文字编辑`, 'ok');
        const badges = [`已加载 ${loaded.pageCount} 页`, '点击画布可原地编辑'];
        if (guardNotes.length) {
          badges.push('格式防漂移校验');
          debugEntry.guardNotes = guardNotes;
        }
        debugEntry.execLogs = badges;
        aiMessages[pendingIdx] = {
          role: 'assistant',
          text: result.reply || `已生成《${loaded.title}》并加载到编辑器。`,
          badges,
        };
      } else if (result && result.mode === 'actions' && Array.isArray(result.actions)) {
        if (OFDEditor.sanitizeAgentActions) {
          const san = OFDEditor.sanitizeAgentActions(result.actions, q, docCtx);
          result.actions = san.actions;
          if (san.notes && san.notes.length) guardNotes.push(...san.notes);
        }
        const exec = await ctx.editor.applyAiActions(result.actions, execOpts);
        let allLogs = [
          ...(detPartialOk ? (detPartialOk.details || []).filter((d) => d.ok).map((d) => d.message) : []),
          ...exec.logs,
        ];
        let replyText = exec.aborted ? '已接管，公文助手后续步骤已中止。' : (result.reply || '已执行文档修改指令。');

        // 执行失败自动纠错闭环（最多 1 轮）：将失败项与最新文档上下文回传大模型，仅补发修正后的指令
        if (activeProf && !aiAbortRequested && !exec.aborted && exec.failed > 0) {
          const failedItems = (exec.details || []).filter((d) => !d.ok);
          const okItems = (exec.details || []).filter((d) => d.ok);
          aiMessages[pendingIdx] = {
            role: 'assistant',
            text: `部分指令未命中（${failedItems.length} 项），正在结合最新文档状态自动纠错重试...`,
            badges: [...allLogs, '自动纠错中'],
          };
          syncAiDynamicViews();
          const retryPrompt =
            `【执行反馈自动纠错】用户原需求：「${q}」。\n` +
            (okItems.length ? `已成功执行（切勿重复执行）：${okItems.map((d) => d.message).join('；')}\n` : '') +
            `执行失败项：${failedItems.map((d) => `${d.action} → ${d.message}`).join('；')}\n` +
            `请严格对照上方最新 OFD JSON 上下文中的真实 paragraphs[j].id、paragraphs[j].text 或 page+paraIndex，直接调用对应工具（或返回标准 JSON actions）仅修复失败项。`;
          try {
            const retryRaw = await callLlmForOfd(retryPrompt, debugEntry, aiAbortController ? aiAbortController.signal : undefined);
            if (!aiAbortRequested) {
              debugEntry.parsedResult = { first: rawRes, retry: retryRaw };
              const retryNorm = normalizeAiResult(retryRaw);
              if (retryNorm && retryNorm.mode === 'actions' && Array.isArray(retryNorm.actions) && retryNorm.actions.length) {
                let retryActs = retryNorm.actions;
                const freshDocCtx = ctx.editor.getDocumentContext
                  ? await ctx.editor.getDocumentContext({ maxChars: 2400, fileName: ctx.currentFileName })
                  : docCtx;
                if (OFDEditor.sanitizeAgentActions) {
                  const san2 = OFDEditor.sanitizeAgentActions(retryActs, q, freshDocCtx);
                  retryActs = san2.actions;
                  if (san2.notes && san2.notes.length) guardNotes.push(...san2.notes);
                }
                const retryExec = await ctx.editor.applyAiActions(retryActs, execOpts);
                allLogs = [...okItems.map((d) => d.message), '自动纠错重试', ...retryExec.logs];
                if (retryNorm.reply) replyText = retryNorm.reply;
              }
            }
          } catch (_) {}
        }

        if (guardNotes.length) {
          allLogs.push('格式防漂移校验');
          debugEntry.guardNotes = guardNotes;
        }
        const badges = allLogs.length ? allLogs : ['未匹配到可执行操作'];
        debugEntry.execLogs = badges;
        aiMessages[pendingIdx] = {
          role: 'assistant',
          text: replyText,
          badges,
        };
      } else if (result && result.mode === 'chat' && result.reply) {
        debugEntry.execLogs = ['文档问答'];
        aiMessages[pendingIdx] = {
          role: 'assistant',
          text: String(result.reply),
          badges: ['文档问答'],
        };
      } else {
        aiMessages[pendingIdx] = {
          role: 'assistant',
          text: (result && result.reply) || '未能识别该指令，请尝试「生成红头通知」「生成请示公文」或「加一个内部资料水印」。',
          badges: [],
        };
      }
      debugEntry.status = 'ok';
      debugEntry.durationMs = Math.round(performance.now() - tStart);
    } catch (e) {
      const isAbort = aiAbortRequested || (e && e.name === 'AbortError');
      const errMsg = isAbort ? '已暂停（当前任务已中止）' : (e && e.message ? e.message : String(e));
      debugEntry.status = isAbort ? 'ok' : 'error';
      debugEntry.error = isAbort ? null : errMsg;
      debugEntry.execLogs = isAbort ? ['已暂停'] : [];
      debugEntry.durationMs = Math.round(performance.now() - tStart);
      aiMessages[pendingIdx] = {
        role: 'assistant',
        text: isAbort
          ? (aiQueue.length ? `已暂停当前任务（队列中还有 ${aiQueue.length} 条待执行，点击「继续」恢复）。` : '已暂停当前任务。')
          : '执行失败：' + errMsg,
        badges: [isAbort ? '已暂停' : '出错'],
      };
    } finally {
      aiBusy = false;
      aiAbortController = null;
      aiAbortRequested = false;
      if (!aiQueue.length && aiPaused) aiPaused = false;
      renderAiDebugPanel();
      syncAiDynamicViews();
      if (!aiPaused && aiQueue.length > 0) {
        setTimeout(processAiQueue, 0);
      }
    }
  }

  let aiSavedRange = null;

  function createAiRefTagEl(ref) {
    const isLine = ref && ref.kind === 'line';
    const span = document.createElement('span');
    span.className = 'ai-ref-tag ' + (isLine ? 'kind-line' : 'kind-paragraph');
    span.setAttribute('contenteditable', 'false');
    span.dataset.ref = JSON.stringify(ref);
    span.title = ref.textPreview ? `${ref.label}：${ref.textPreview}` : (ref.label || '');

    const badge = document.createElement('span');
    badge.className = 'ai-ref-badge';
    badge.textContent = isLine ? `L${ref.lineIndex}` : `P${ref.paraIndex}`;

    const label = document.createElement('span');
    label.className = 'ai-ref-label';
    label.textContent = isLine ? `第${ref.page}页·第${ref.lineIndex}行` : `第${ref.page}页·第${ref.paraIndex}段`;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ai-ref-del';
    del.title = '删除引用';
    del.textContent = '×';
    del.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
    });
    del.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const inputEl = span.closest('#aiPromptInput');
      span.remove();
      if (inputEl) {
        syncAiInputEmpty(inputEl);
        inputEl.focus();
      }
    });

    span.appendChild(badge);
    span.appendChild(label);
    span.appendChild(del);
    return span;
  }

  function syncAiInputEmpty(el) {
    if (!el) return;
    const hasTag = Boolean(el.querySelector('.ai-ref-tag'));
    const plain = (el.textContent || '').replace(/\u200B/g, '').trim();
    const isEmpty = !hasTag && !plain;
    // 清空 Chromium 在 contenteditable 为空时残留的 <br> 或空块，避免光标错落到第二行
    if (isEmpty && el.childNodes.length > 0) {
      el.innerHTML = '';
    }
    el.classList.toggle('is-empty', isEmpty);
  }

  function serializeAiRichInput(el) {
    if (!el) return { promptText: '', parts: [] };
    const parts = [];
    const tokens = [];
    const walk = (node) => {
      if (node.nodeType === 3) {
        const t = (node.nodeValue || '').replace(/\u200B/g, '');
        if (t) {
          tokens.push(t);
          parts.push({ type: 'text', text: t });
        }
      } else if (node.nodeType === 1) {
        if (node.classList && node.classList.contains('ai-ref-tag')) {
          let ref = null;
          try { ref = JSON.parse(node.dataset.ref || 'null'); } catch (_) {}
          if (ref) {
            parts.push({ type: 'ref', ref });
            if (ref.kind === 'line') {
              const snippet = ref.lineText ? `，行文:"${ref.lineText.slice(0, 40)}"` : '';
              tokens.push(`[第${ref.page}页·第${ref.lineIndex}行(所属段落id:${ref.id}${snippet})]`);
            } else {
              tokens.push(`[第${ref.page}页·第${ref.paraIndex}段(段落id:${ref.id})]`);
            }
          }
          return;
        }
        if (node.tagName === 'BR') {
          tokens.push('\n');
          parts.push({ type: 'text', text: '\n' });
          return;
        }
        const isBlock = node.tagName === 'DIV' || node.tagName === 'P';
        if (isBlock && tokens.length && !tokens[tokens.length - 1].endsWith('\n')) {
          tokens.push('\n');
          parts.push({ type: 'text', text: '\n' });
        }
        for (const ch of Array.from(node.childNodes)) walk(ch);
      }
    };
    for (const ch of Array.from(el.childNodes)) walk(ch);
    return { promptText: tokens.join('').trim(), parts };
  }

  function insertAiRefTag(ref) {
    if (ctx.drawerMode !== 'ai') return;
    const inputEl = $('drawerBody') && $('drawerBody').querySelector('#aiPromptInput');
    if (!inputEl) return;
    inputEl.focus();

    const sel = window.getSelection();
    let range = null;
    if (sel && sel.rangeCount > 0 && inputEl.contains(sel.getRangeAt(0).commonAncestorContainer)) {
      range = sel.getRangeAt(0);
    } else if (aiSavedRange && inputEl.contains(aiSavedRange.commonAncestorContainer)) {
      range = aiSavedRange.cloneRange();
      sel.removeAllRanges();
      sel.addRange(range);
    } else {
      range = document.createRange();
      range.selectNodeContents(inputEl);
      range.collapse(false);
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }

    range.deleteContents();
    const tagEl = createAiRefTagEl(ref);
    const trailingSpace = document.createTextNode('\u200B');
    const frag = document.createDocumentFragment();
    frag.appendChild(tagEl);
    frag.appendChild(trailingSpace);
    range.insertNode(frag);

    const nextRange = document.createRange();
    nextRange.setStartAfter(trailingSpace);
    nextRange.collapse(true);
    if (sel) {
      sel.removeAllRanges();
      sel.addRange(nextRange);
    }
    aiSavedRange = nextRange.cloneRange();
    syncAiInputEmpty(inputEl);
  }

  function renderAiDrawer(bodyEl) {
    if (!bodyEl) return;
    const oldInput = bodyEl.querySelector('#aiPromptInput');
    const prevDraftHtml = oldInput ? oldInput.innerHTML : '';
    const activeProf = getActiveAiProfile();
    const editingProf = aiEditingProfileId
      ? aiStore.profiles.find((p) => p.id === aiEditingProfileId) || null
      : null;
    const pillText = activeProf ? activeProf.model : '本地模板模式';
    const esc = (s) => String(s || '').replace(/"/g, '&quot;');

    bodyEl.innerHTML =
      `<div class="ai-panel">` +
        `<div class="ai-top-bar">` +
          `<button type="button" class="ai-mode-pill${activeProf ? ' llm' : ''}" id="btnAiModelDropdown" title="切换或管理 AI 模型：${esc(pillText)}">` +
            `<span class="ai-pill-name">${esc(pillText)}</span>` +
            `<svg width="8" height="8" viewBox="0 0 10 10" fill="currentColor" style="flex-shrink:0;opacity:0.75;"><path d="M1.8 3.2L5 7.2L8.2 3.2Z"/></svg>` +
          `</button>` +
          `<button type="button" class="ai-cfg-toggle" id="btnAiClearChat" title="清空对话上下文">清空</button>` +
        `</div>` +
        `<div class="ai-cfg-box${aiConfigOpen ? ' open' : ''}" id="aiCfgBox">` +
          `<div style="font-weight:600;color:#1e293b;font-size:12px;">${editingProf ? '编辑模型配置' : '添加新模型'}</div>` +
          `<label>模型名称<input type="text" id="aiCfgModel" value="${esc(editingProf ? editingProf.model : '')}" placeholder="如 gpt-4o-mini / deepseek-chat"></label>` +
          `<label>API Base URL（OpenAI 兼容）<input type="text" id="aiCfgUrl" value="${esc(editingProf ? editingProf.baseUrl : 'https://api.openai.com/v1')}" placeholder="https://api.openai.com/v1"></label>` +
          `<label>API Key<input type="password" id="aiCfgKey" value="${esc(editingProf ? editingProf.apiKey : '')}" placeholder="sk-..."></label>` +
          `<div style="display:flex;justify-content:flex-end;gap:6px;margin-top:2px;">` +
            `<button type="button" class="btn" id="btnAiCfgCancel" style="height:24px;padding:0 8px;font-size:11.5px;">取消</button>` +
            `<button type="button" class="btn primary" id="btnAiCfgSave" style="height:24px;padding:0 10px;font-size:11.5px;">保存并启用</button>` +
          `</div>` +
        `</div>` +
        `<div class="ai-messages" id="aiMessagesList"></div>` +
        `<div class="ai-quick-chips" id="aiQuickChips">` +
          `<button type="button" class="ai-quick-chip" data-q="生成一份关于开展2026年安全生产检查的红头通知">红头通知</button>` +
          `<button type="button" class="ai-quick-chip" data-q="起草一份关于申请信息化建设经费的请示">请示公文</button>` +
          `<button type="button" class="ai-quick-chip" data-q="生成一份年度数字办公工作报告">工作报告</button>` +
          `<button type="button" class="ai-quick-chip" data-q="生成一份推进办公国产化替代专题会议纪要">会议纪要</button>` +
          `<button type="button" class="ai-quick-chip" data-q="加一个“内部资料”红色水印">加水印</button>` +
          `<button type="button" class="ai-quick-chip" data-q="添加公文页码">加页码</button>` +
          `<button type="button" class="ai-quick-chip" data-q="按国标规范排版">国标排版</button>` +
        `</div>` +
        `<div class="ai-input-wrap">` +
          `<div class="ai-queue-bar" id="aiQueueBar"></div>` +
          `<div class="ai-rich-input is-empty" id="aiPromptInput" contenteditable="true" spellcheck="false" data-placeholder="输入需求，如：写一份关于春节放假安排的通知"></div>` +
          `<div class="ai-input-foot">` +
            `<span class="ai-hint">Enter 发送 · Shift+Enter 换行</span>` +
            `<div class="ai-foot-actions">` +
              `<button type="button" class="btn ai-btn-pause" id="btnAiPause" style="display:none;">暂停</button>` +
              `<button type="button" class="btn ai-btn-resume" id="btnAiResume" style="display:none;">继续</button>` +
              `<button type="button" class="btn primary" id="btnAiSend" style="height:26px;padding:0 12px;font-size:12px;">发送</button>` +
            `</div>` +
          `</div>` +
        `</div>` +
      `</div>`;

    renderAiMessagesOnly(bodyEl.querySelector('#aiMessagesList'));
    renderAiQueueBarOnly(bodyEl.querySelector('#aiQueueBar'));
    syncAiFootControls(bodyEl);

    const ta = bodyEl.querySelector('#aiPromptInput');
    if (prevDraftHtml) {
      ta.innerHTML = prevDraftHtml;
      // 恢复草稿内已有标签的删除事件
      ta.querySelectorAll('.ai-ref-tag').forEach((tag) => {
        const del = tag.querySelector('.ai-ref-del');
        if (del) {
          del.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
          del.addEventListener('click', (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            tag.remove();
            syncAiInputEmpty(ta);
            ta.focus();
          });
        }
      });
    }
    syncAiInputEmpty(ta);
    const saveCaret = () => {
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0 && ta.contains(sel.getRangeAt(0).commonAncestorContainer)) {
        aiSavedRange = sel.getRangeAt(0).cloneRange();
      }
    };
    ta.addEventListener('input', () => { syncAiInputEmpty(ta); saveCaret(); });
    ta.addEventListener('keyup', saveCaret);
    ta.addEventListener('mouseup', saveCaret);
    ta.addEventListener('paste', (ev) => {
      ev.preventDefault();
      const txt = (ev.clipboardData || window.clipboardData).getData('text/plain');
      if (txt) document.execCommand('insertText', false, txt);
      syncAiInputEmpty(ta);
    });

    // 左上方模型下拉菜单：切换本地/任意已保存模型、删除某个模型配置、或新增模型
    const openAiModelMenu = (anchorEl) => {
      const wasOpen = aiModelMenu.classList.contains('open');
      closeAllUiSelects();
      ctx.closeFileMenus();
      ctx.closeParaMenus();
      closeAiModelMenu();
      if (wasOpen) return;

      aiModelMenu.innerHTML = '';

      // 1. 本地模板模式
      const localBtn = document.createElement('button');
      localBtn.type = 'button';
      const isLocal = !getActiveAiProfile();
      localBtn.className = 'ui-select-opt' + (isLocal ? ' active' : '');
      localBtn.innerHTML = `<span class="ai-model-opt-name">本地模板模式</span>${isLocal ? '<span class="opt-check">✓</span>' : ''}`;
      localBtn.addEventListener('click', () => {
        aiStore.activeId = 'local';
        saveAiStore();
        closeAiModelMenu();
        setStatus('已切换至本地模板模式', 'ok');
        renderAiDrawer(bodyEl);
      });
      aiModelMenu.appendChild(localBtn);

      // 2. 已保存的多个大模型配置（支持切换与直接删除）
      for (const prof of aiStore.profiles) {
        const row = document.createElement('div');
        row.className = 'ai-model-opt-row';
        const isAct = aiStore.activeId === prof.id;
        const optBtn = document.createElement('button');
        optBtn.type = 'button';
        optBtn.className = 'ui-select-opt' + (isAct ? ' active' : '');
        optBtn.title = `${prof.model} (${prof.baseUrl})`;
        optBtn.innerHTML = `<span class="ai-model-opt-name">${esc(prof.model)}</span>${isAct ? '<span class="opt-check">✓</span>' : ''}`;
        optBtn.addEventListener('click', () => {
          aiStore.activeId = prof.id;
          saveAiStore();
          closeAiModelMenu();
          setStatus(`已切换模型：${prof.model}`, 'ok');
          renderAiDrawer(bodyEl);
        });

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'ai-model-edit';
        editBtn.title = `编辑配置「${prof.model}」`;
        editBtn.innerHTML = '<span class="icon sm icon-pen"></span>';
        editBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeAiModelMenu();
          aiEditingProfileId = prof.id;
          aiConfigOpen = true;
          renderAiDrawer(bodyEl);
          setTimeout(() => {
            const mInp = bodyEl.querySelector('#aiCfgModel');
            if (mInp) mInp.focus();
          }, 20);
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'ai-model-del';
        delBtn.title = `删除配置「${prof.model}」`;
        delBtn.innerHTML = '<span class="icon sm icon-trash"></span>';
        delBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          aiStore.profiles = aiStore.profiles.filter((p) => p.id !== prof.id);
          if (aiStore.activeId === prof.id) {
            aiStore.activeId = aiStore.profiles.length ? aiStore.profiles[0].id : 'local';
          }
          if (aiEditingProfileId === prof.id) {
            aiEditingProfileId = null;
            aiConfigOpen = false;
          }
          saveAiStore();
          closeAiModelMenu();
          setStatus(`已删除模型配置「${prof.model}」`, 'ok');
          renderAiDrawer(bodyEl);
        });

        row.append(optBtn, editBtn, delBtn);
        aiModelMenu.appendChild(row);
      }

      // 3. 添加新模型入口
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'ai-model-add-btn';
      addBtn.textContent = '+ 添加新模型';
      addBtn.addEventListener('click', () => {
        closeAiModelMenu();
        aiEditingProfileId = null;
        aiConfigOpen = true;
        renderAiDrawer(bodyEl);
        setTimeout(() => {
          const mInp = bodyEl.querySelector('#aiCfgModel');
          if (mInp) mInp.focus();
        }, 20);
      });
      aiModelMenu.appendChild(addBtn);

      const r = anchorEl.getBoundingClientRect();
      aiModelMenu.style.left = Math.min(r.left, window.innerWidth - 224) + 'px';
      aiModelMenu.style.top = (r.bottom + 5) + 'px';
      aiModelMenu.classList.add('open');
    };

    bodyEl.querySelector('#btnAiModelDropdown').addEventListener('click', (ev) => {
      ev.stopPropagation();
      openAiModelMenu(ev.currentTarget);
    });

    bodyEl.querySelector('#btnAiClearChat').addEventListener('click', () => {
      aiMessages.splice(1);
      renderAiDrawer(bodyEl);
    });
    bodyEl.querySelector('#btnAiCfgCancel').addEventListener('click', () => {
      aiConfigOpen = false;
      renderAiDrawer(bodyEl);
    });
    bodyEl.querySelector('#btnAiCfgSave').addEventListener('click', () => {
      const model = bodyEl.querySelector('#aiCfgModel').value.trim();
      const baseUrl = bodyEl.querySelector('#aiCfgUrl').value.trim() || 'https://api.openai.com/v1';
      const apiKey = bodyEl.querySelector('#aiCfgKey').value.trim();
      if (!model) {
        setStatus('请填写模型名称（如 deepseek-chat / gpt-4o-mini）。', 'err');
        bodyEl.querySelector('#aiCfgModel').focus();
        return;
      }
      if (!apiKey) {
        setStatus('请填写 API Key。', 'err');
        bodyEl.querySelector('#aiCfgKey').focus();
        return;
      }
      if (aiEditingProfileId) {
        const hit = aiStore.profiles.find((p) => p.id === aiEditingProfileId);
        if (hit) {
          hit.model = model;
          hit.baseUrl = baseUrl;
          hit.apiKey = apiKey;
          aiStore.activeId = hit.id;
        }
      } else {
        const newProf = {
          id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          model,
          baseUrl,
          apiKey,
        };
        aiStore.profiles.push(newProf);
        aiStore.activeId = newProf.id;
      }
      saveAiStore();
      aiConfigOpen = false;
      aiEditingProfileId = null;
      setStatus(`已保存并切换至模型：${model}`, 'ok');
      renderAiDrawer(bodyEl);
    });

    bodyEl.querySelector('#aiQuickChips').addEventListener('click', (ev) => {
      const chip = ev.target.closest('.ai-quick-chip');
      if (!chip) return;
      handleAiSend(chip.dataset.q || chip.textContent);
    });

    const triggerSend = () => {
      const { promptText, parts } = serializeAiRichInput(ta);
      if (!promptText) return;
      ta.innerHTML = '';
      aiSavedRange = null;
      syncAiInputEmpty(ta);
      handleAiSend(promptText, parts);
    };
    bodyEl.querySelector('#btnAiPause').addEventListener('click', pauseAiExecution);
    bodyEl.querySelector('#btnAiResume').addEventListener('click', resumeAiExecution);
    bodyEl.querySelector('#btnAiSend').addEventListener('click', triggerSend);
    ta.addEventListener('keydown', (ev) => {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        triggerSend();
      }
    });
  }

  return {
    renderAiDrawer,
    insertAiRefTag,
    pauseAiExecution,
    resumeAiExecution,
    syncAiDynamicViews,
    closeAiModelMenu,
  };
}
