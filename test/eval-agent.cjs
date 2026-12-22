// ==================== OFD AI 公文助手 Agent 自动化回归评测集（Golden Eval Suite） ====================
// 用法：node test/eval-agent.cjs
// 覆盖：1. 统一作用域解析器  2. 8 大强类型 Function Calling 工具与展开  3. 第一层确定性规则直达  4. 第三层抗格式漂移护栏

'use strict';

const assert = require('node:assert/strict');
const OFDEditor = require('../build/editor/ofd-editor.js');

const cases = [];
function test(group, name, fn) {
  cases.push({ group, name, fn });
}

// ==================== A. 统一作用域解析器（Scope Resolver） ====================
test('Scope', '解析数字 target / #ID 与 1-based 页码', () => {
  const s = OFDEditor.resolveActionScope({ target: '#21', page: 1, paraIndex: 5 }, { pageCount: 2 });
  assert.deepEqual(s, { targetId: '21', pageIndex: 0, paraIndex: 5 });
});

test('Scope', '经 idAliasMap 追踪单轮多步更新后的新段落 ID', () => {
  const map = new Map([['21', '115'], ['115', '128']]);
  const s = OFDEditor.resolveActionScope(
    { target: '21', page: 1 },
    { pageCount: 2, resolveTargetId: (v) => map.get(map.get(String(v))) || String(v) },
  );
  assert.equal(s.targetId, '128');
});

test('Scope', '非数字 target 文本片段不误判为 targetId', () => {
  const s = OFDEditor.resolveActionScope({ target: '符合标准的阅读器', find: '阅读器' }, { pageCount: 2 });
  assert.equal(s.targetId, '');
  assert.equal(s.pageIndex, null);
});

test('Scope', 'filterFindHitsByScope 按 targetId 精准过滤（5 处「格式」仅留段落 #21）', () => {
  const hits = [
    { pageIndex: 0, blockIds: ['3', '6'] },
    { pageIndex: 0, blockIds: ['7', '8'] },
    { pageIndex: 0, blockIds: ['13', '14'] },
    { pageIndex: 0, blockIds: ['15', '16'] },
    { pageIndex: 0, blockIds: ['21', '22'] },
  ];
  const filtered = OFDEditor.filterFindHitsByScope(hits, { targetId: '21', pageIndex: 0, paraIndex: null });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].blockIds[0], '21');
});

test('Scope', 'filterFindHitsByScope 按 pageIndex 限定整页范围', () => {
  const hits = [
    { pageIndex: 0, blockIds: ['3'] },
    { pageIndex: 1, blockIds: ['41'] },
    { pageIndex: 1, blockIds: ['80'] },
  ];
  const filtered = OFDEditor.filterFindHitsByScope(hits, { targetId: '', pageIndex: 1, paraIndex: null });
  assert.equal(filtered.length, 2);
});

test('Scope', 'filterFindHitsByScope 无范围限定时返回全部命中', () => {
  const hits = [{ pageIndex: 0, blockIds: ['3'] }, { pageIndex: 1, blockIds: ['41'] }];
  const filtered = OFDEditor.filterFindHitsByScope(hits, { targetId: '', pageIndex: null, paraIndex: null });
  assert.equal(filtered.length, 2);
});

// ==================== B. 8 大强类型 Function Calling 工具与展开 ====================
test('Tools', 'AGENT_TOOLS_SCHEMA 严格收敛为 8 个标准 OpenAI Function 工具', () => {
  assert.equal(OFDEditor.AGENT_TOOLS_SCHEMA.length, 8);
  const names = OFDEditor.AGENT_TOOLS_SCHEMA.map((t) => t.function.name);
  assert.deepEqual(names, [
    'edit_text',
    'format_paragraph',
    'annotate_text',
    'decorate_page',
    'insert_element',
    'manage_object',
    'manage_pages',
    'doc_control',
  ]);
});

test('Tools', 'edit_text(replace + target) 展开为带作用域的 replace_text', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'edit_text', arguments: JSON.stringify({ op: 'replace', target: '21', page: 1, find: '格式', replace: '图像' }) } },
  ]);
  assert.equal(res.mode, 'actions');
  assert.deepEqual(res.actions[0], { action: 'replace_text', target: '21', page: 1, find: '格式', replace: '图像' });
});

test('Tools', 'edit_text(style/delete_paragraph/append_paragraph/insert_after) 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'edit_text', arguments: JSON.stringify({ op: 'style', find: '通知', bold: true, color: '#dc2626' }) } },
    { function: { name: 'edit_text', arguments: JSON.stringify({ op: 'delete_paragraph', target: '80' }) } },
    { function: { name: 'edit_text', arguments: JSON.stringify({ op: 'append_paragraph', text: '新增末段' }) } },
    { function: { name: 'edit_text', arguments: JSON.stringify({ op: 'insert_after', target: '59', text: '中间插段' }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['style_text', 'delete_paragraph', 'append_paragraph', 'insert_text_after']);
});

test('Tools', 'format_paragraph(format / normalize_gb9704 / relayout) 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'format_paragraph', arguments: JSON.stringify({ op: 'format', target: '80', alignTo: 'prev', edge: 'left', matchWidth: true, firstLineIndentChars: 2 }) } },
    { function: { name: 'format_paragraph', arguments: JSON.stringify({ op: 'normalize_gb9704' }) } },
    { function: { name: 'format_paragraph', arguments: JSON.stringify({ op: 'relayout', gap: 3.5 }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['format_paragraph', 'normalize_gb9704', 'relayout_document']);
  assert.equal(res.actions[2].gap, 3.5);
});

test('Tools', 'annotate_text(highlight / underline / strikeout / redact / add_note / clear) 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'highlight', find: '图片', target: '80', color: '#dc2626' }) } },
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'underline', find: '多个', color: '#000000' }) } },
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'strikeout', find: 'DEFLATED', color: '#dc2626' }) } },
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'redact', find: 'STORED', page: 2 }) } },
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'add_note', text: '请核对', page: 2 }) } },
    { function: { name: 'annotate_text', arguments: JSON.stringify({ op: 'clear', category: 'highlight' }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['annotate_text', 'annotate_text', 'annotate_text', 'redact_text', 'add_note', 'clear_annotations']);
  assert.equal(res.actions[0].kind, 'highlight');
  assert.equal(res.actions[0].target, '80');
  assert.equal(res.actions[1].kind, 'underline');
  assert.equal(res.actions[2].kind, 'strikeout');
});

test('Tools', 'decorate_page(红头 / 版记 / 水印 / 页眉页脚 / 页码) 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'decorate_page', arguments: JSON.stringify({ op: 'add_red_header', issuer: '星河市人民政府文件', docNumber: '星政发〔2026〕1号', withStar: true }) } },
    { function: { name: 'decorate_page', arguments: JSON.stringify({ op: 'add_footer_record', printOrg: '办公室', printDate: '2026年3月6日' }) } },
    { function: { name: 'decorate_page', arguments: JSON.stringify({ op: 'add_watermark', text: '保密', opacity: 0.4, scope: 'custom', pages: '2' }) } },
    { function: { name: 'decorate_page', arguments: JSON.stringify({ op: 'add_header_footer', headerCenter: '内部文件' }) } },
    { function: { name: 'decorate_page', arguments: JSON.stringify({ op: 'add_page_numbers', format: 'dash-n', position: 'bottom-center' }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['add_red_header', 'add_footer_record', 'add_watermark', 'add_header_footer', 'add_page_numbers']);
});

test('Tools', 'insert_element / manage_object / manage_pages 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'insert_element', arguments: JSON.stringify({ op: 'table', rows: [['A', 'B'], ['1', '2']] }) } },
    { function: { name: 'manage_object', arguments: JSON.stringify({ op: 'reorder', objId: '24', page: 1, order: 'front' }) } },
    { function: { name: 'manage_pages', arguments: JSON.stringify({ op: 'rotate', page: 2, deg: 90 }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['append_table', 'reorder_object', 'rotate_page']);
});

test('Tools', 'doc_control(generate_doc) 展开为 mode=generate', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'generate_doc', schema: { docType: 'notice', redHeader: false, title: '放假通知', body: [] } }) } },
  ]);
  assert.equal(res.mode, 'generate');
  assert.equal(res.schema.title, '放假通知');
});

test('Tools', 'doc_control(undo / zoom / export / check_compliance / set_view) 全覆盖', () => {
  const res = OFDEditor.expandToolCallsToActions([
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'undo', steps: 2 }) } },
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'zoom', zoom: 'fit-width' }) } },
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'export', format: 'pdf' }) } },
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'check_compliance' }) } },
    { function: { name: 'doc_control', arguments: JSON.stringify({ op: 'set_view', showLineNumbers: true }) } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.action), ['undo', 'set_zoom', 'export_document', 'check_compliance', 'set_view_options']);
});

// ==================== C. 第一层确定性规则直达（Fast-Path） ====================
test('FastPath', '一键国标排版', () => {
  const r = OFDEditor.parseDeterministicCommand('按国标规范排版');
  assert.equal(r.actions[0].action, 'normalize_gb9704');
});

test('FastPath', '带段落引用标签的单段精准替换', () => {
  const r = OFDEditor.parseDeterministicCommand('在[第1页·第5段(段落id:21)]文字中，将格式替换成图像');
  assert.equal(r.actions[0].action, 'replace_text');
  assert.equal(r.actions[0].target, '21');
  assert.equal(r.actions[0].page, 1);
  assert.equal(r.actions[0].find, '格式');
  assert.equal(r.actions[0].replace, '图像');
});

test('FastPath', '5 步复合排版 + 精准高亮 + 精准下划线', () => {
  const r = OFDEditor.parseDeterministicCommand('末段修改宽度与上一段一致，并且左边对齐，添加首行缩进2字符，图片添加红色高亮，文字多个添加下划线黑色');
  assert.equal(r.actions.length, 3);
  assert.equal(r.actions[0].action, 'format_paragraph');
  assert.equal(r.actions[0].target, 'last');
  assert.equal(r.actions[0].matchWidth, true);
  assert.equal(r.actions[0].firstLineIndentChars, 2);
  assert.deepEqual(r.actions[1], { action: 'annotate_text', find: '图片', kind: 'highlight', color: '#dc2626' });
  assert.deepEqual(r.actions[2], { action: 'annotate_text', find: '多个', kind: 'underline', color: '#000000' });
});

test('FastPath', '文字添加红色下划线不误成局部改色', () => {
  const r = OFDEditor.parseDeterministicCommand('文字抓住他添加下划线红色');
  assert.deepEqual(r.actions[0], { action: 'annotate_text', find: '抓住他', kind: 'underline', color: '#dc2626' });
});

test('FastPath', '高亮文字', () => {
  const r = OFDEditor.parseDeterministicCommand('高亮文字丢手绢');
  assert.equal(r.actions[0].action, 'annotate_text');
  assert.equal(r.actions[0].kind, 'highlight');
  assert.equal(r.actions[0].find, '丢手绢');
});

test('FastPath', '敏感词涂黑脱敏', () => {
  const r = OFDEditor.parseDeterministicCommand('把「STORED」涂黑脱敏');
  assert.deepEqual(r.actions[0], { action: 'redact_text', find: 'STORED', color: '#000000' });
});

test('FastPath', '插入国标红头（含文号）', () => {
  const r = OFDEditor.parseDeterministicCommand('添加红头：星河市人民政府文件，文号星政发〔2026〕1号');
  assert.equal(r.actions[0].action, 'add_red_header');
  assert.equal(r.actions[0].issuer, '星河市人民政府文件');
  assert.equal(r.actions[0].docNumber, '星政发〔2026〕1号');
});

test('FastPath', '添加国标单行版记', () => {
  const r = OFDEditor.parseDeterministicCommand('添加单行版记，印发机关：某某市人民政府办公室，印发日期：2026年3月6日');
  assert.equal(r.actions[0].action, 'add_footer_record');
  assert.equal(r.actions[0].cc, '');
  assert.equal(r.actions[0].printOrg, '某某市人民政府办公室');
  assert.equal(r.actions[0].printDate, '2026年3月6日');
});

test('FastPath', '带引用标签段落多样式调整（黑体/四号/加粗/居中/缩进）', () => {
  const r = OFDEditor.parseDeterministicCommand('[第2页·第3段(段落id:80)] 改为黑体、四号、加粗、居中、首行缩进2字符');
  assert.equal(r.actions[0].action, 'format_paragraph');
  assert.equal(r.actions[0].target, '80');
  assert.equal(r.actions[0].fontName, 'SimHei');
  assert.equal(r.actions[0].size, 4.94);
  assert.equal(r.actions[0].bold, true);
  assert.equal(r.actions[0].align, 'center');
  assert.equal(r.actions[0].firstLineIndentChars, 2);
});

test('FastPath', '开放式写作/润色/问答指令正确放行给大模型（返回 null）', () => {
  assert.equal(OFDEditor.parseDeterministicCommand('写一份关于2027年元旦放假安排的通知'), null);
  assert.equal(OFDEditor.parseDeterministicCommand('润色最后一段并且总结全文要点'), null);
  assert.equal(OFDEditor.parseDeterministicCommand('这份文档主要讲了什么？'), null);
});

// ==================== D. 第三层抗格式漂移护栏（Guardrail） ====================
test('Guardrail', 'format_paragraph 剥离用户未请求的 font/size/indent/color', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'format_paragraph', target: '80', alignTo: 'prev', edge: 'left', fontName: 'FangSong', size: 16, firstLineIndentChars: 2, color: '#ff0000' }],
    '最后一段左对齐前一段',
  );
  assert.equal(s.actions[0].alignTo, 'prev');
  assert.equal(s.actions[0].fontName, undefined);
  assert.equal(s.actions[0].size, undefined);
  assert.equal(s.actions[0].firstLineIndentChars, undefined);
  assert.equal(s.actions[0].color, undefined);
});

test('Guardrail', 'style_text 剥离用户未请求的 font/size/color', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'style_text', find: '通知', bold: true, color: '#000000', fontName: 'SimSun', size: 16 }],
    '把「通知」加粗',
  );
  assert.equal(s.actions[0].bold, true);
  assert.equal(s.actions[0].color, undefined);
  assert.equal(s.actions[0].fontName, undefined);
  assert.equal(s.actions[0].size, undefined);
});

test('Guardrail', '拦截空格伪缩进 replace_text 转换为原生 format_paragraph', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'replace_text', find: '符合标准的阅读器', replace: '    符合标准的阅读器' }],
    '给最后一段加上首行缩进2字符',
  );
  assert.equal(s.actions[0].action, 'format_paragraph');
  assert.equal(s.actions[0].firstLineIndentChars, 2);
});

test('Guardrail', '拦截 style_text 误用于红色下划线 → annotate_text(underline)', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'style_text', find: '抓住他', underline: true, color: '#dc2626' }],
    '文字抓住他添加下划线红色',
  );
  assert.equal(s.actions[0].action, 'annotate_text');
  assert.equal(s.actions[0].kind, 'underline');
  assert.equal(s.actions[0].color, '#dc2626');
});

test('Guardrail', '拦截 format_paragraph 误用于整段下划线 → 反查段落文本转 annotate_text', () => {
  const mockCtx = { pages: [{ page: 2, paragraphs: [{ id: '80', text: '符合标准的阅读器应同时看到以上的多个图片。' }] }] };
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'format_paragraph', target: '80', underline: true, color: '#dc2626' }],
    '给第2页第3段加红色下划线',
    mockCtx,
  );
  assert.equal(s.actions[0].action, 'annotate_text');
  assert.equal(s.actions[0].kind, 'underline');
  assert.equal(s.actions[0].find, '符合标准的阅读器应同时看到以上的多个图片。');
});

test('Guardrail', '拦截 style_text 误用于涂黑脱敏 → redact_text', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'style_text', find: '110101199001011234', color: '#000000' }],
    '把110101199001011234涂黑脱敏',
  );
  assert.equal(s.actions[0].action, 'redact_text');
});

test('Guardrail', '拦截 replace_text("") 误删文字代替删除线 → annotate_text(strikeout)', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'replace_text', find: '草稿', replace: '' }],
    '给草稿加删除线',
  );
  assert.equal(s.actions[0].action, 'annotate_text');
  assert.equal(s.actions[0].kind, 'strikeout');
});

test('Guardrail', '字号 pt→mm 自动换算与水印「透明60%」不透明度校正为 0.4', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'add_watermark', text: '保密', opacity: 0.6 }, { action: 'format_paragraph', target: '80', size: 22 }],
    '把字号改成22pt并加保密水印透明60%',
  );
  assert.equal(s.actions[0].opacity, 0.4);
  assert.ok(s.actions[1].size > 7 && s.actions[1].size < 8.5);
});

test('Guardrail', '未明确要求红头时强制关闭 redHeader', () => {
  const gs = OFDEditor.sanitizeGenerateSchema(
    { redHeader: true, issuer: '星河市人民政府文件', docNumber: '星政发〔2026〕1号', title: '元旦放假通知', body: [] },
    '写一份2027年元旦放假通知',
  );
  assert.equal(gs.schema.redHeader, false);
  assert.equal(gs.schema.issuer, '');
  assert.equal(gs.schema.docNumber, '');
});

test('Guardrail', '复合指令中合法 style_text 标红不被邻近下划线子句误改写成 annotate_text', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [
      { action: 'style_text', target: '21', find: '重要', color: '#dc2626' },
      { action: 'annotate_text', target: '59', find: '通知', kind: 'underline', color: '#000000' },
    ],
    '把「重要」标红，并给「通知」加黑色下划线',
  );
  assert.equal(s.actions[0].action, 'style_text');
  assert.equal(s.actions[0].color, '#dc2626');
  assert.equal(s.actions[1].action, 'annotate_text');
  assert.equal(s.actions[1].kind, 'underline');
});

test('Guardrail', '护栏将 style_text 纠偏为 annotate_text 时完整保留 target/page 作用域', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'style_text', target: '59', page: 2, find: 'ZIP规范', color: '#dc2626' }],
    '给第2页第2段的「ZIP规范」加红色下划线',
  );
  assert.equal(s.actions[0].action, 'annotate_text');
  assert.equal(s.actions[0].kind, 'underline');
  assert.equal(s.actions[0].target, '59');
  assert.equal(s.actions[0].page, 2);
});

test('Guardrail', '“改为黑体”不误将“黑体”中的“黑”当作用户指定黑色', () => {
  const s = OFDEditor.sanitizeAgentActions(
    [{ action: 'format_paragraph', target: '80', fontName: 'SimHei', color: '#000000' }],
    '把最后一段改为黑体',
  );
  assert.equal(s.actions[0].fontName, 'SimHei');
  assert.equal(s.actions[0].color, undefined);
});

test('Deterministic', '行引用标签 [第2页·第4行(所属段落id:59，行文:"...")] 支持直达替换与样式调整', () => {
  const r1 = OFDEditor.parseDeterministicCommand('在[第2页·第4行(所属段落id:59，行文:"为节省压缩计算见")]中，把压缩改成编码');
  assert.ok(r1 && r1.deterministic);
  assert.equal(r1.actions[0].action, 'replace_text');
  assert.equal(r1.actions[0].target, '59');
  assert.equal(r1.actions[0].page, 2);
  assert.equal(r1.actions[0].find, '压缩');
  assert.equal(r1.actions[0].replace, '编码');

  const r2 = OFDEditor.parseDeterministicCommand('[第2页·第4行(所属段落id:59，行文:"为节省压缩计算见")] 加粗居中');
  assert.ok(r2 && r2.deterministic);
  assert.equal(r2.actions[0].action, 'format_paragraph');
  assert.equal(r2.actions[0].target, '59');
  assert.equal(r2.actions[0].bold, true);
  assert.equal(r2.actions[0].align, 'center');
});

test('Deterministic', '引号内含逗号的替换与复合指令不被切碎', () => {
  const r1 = OFDEditor.parseDeterministicCommand('把「你好，世界」替换为「再见，朋友」');
  assert.ok(r1 && r1.deterministic);
  assert.equal(r1.actions[0].action, 'replace_text');
  assert.equal(r1.actions[0].find, '你好，世界');
  assert.equal(r1.actions[0].replace, '再见，朋友');

  const r2 = OFDEditor.parseDeterministicCommand('最后一段加粗，给「你好，世界」加黄色高亮');
  assert.ok(r2 && r2.deterministic);
  assert.equal(r2.actions.length, 2);
  assert.equal(r2.actions[0].action, 'format_paragraph');
  assert.equal(r2.actions[1].action, 'annotate_text');
  assert.equal(r2.actions[1].find, '你好，世界');
});

test('Deterministic', '颜色提取过滤引号内与非颜色词（如“黑名单”高亮仍用默认黄色）', () => {
  const r = OFDEditor.parseDeterministicCommand('给「黑名单」加高亮');
  assert.ok(r && r.deterministic);
  assert.equal(r.actions[0].action, 'annotate_text');
  assert.equal(r.actions[0].find, '黑名单');
  assert.equal(r.actions[0].color, '#ffdd00');
});

// ==================== 执行并汇总报告 ====================
let passed = 0;
let failed = 0;
for (const c of cases) {
  try {
    c.fn();
    passed++;
  } catch (err) {
    failed++;
    console.error(`  [FAIL] [${c.group}] ${c.name}: ${err.message}`);
  }
}

console.log(`\nOFD Agent Golden Eval Suite: ${passed}/${cases.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
