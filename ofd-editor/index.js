// ==================== ofd-editor 公开入口 ====================
// 独立的纯前端零依赖类 Word OFD 无损编辑模块（路线 1：SVG 交互层 + XML 增量补丁回写）

import { ANNOT_CATEGORIES, classifyAnnotation } from './core/annot.js';
import {
  parseDeterministicCommand,
  sanitizeAgentActions,
  sanitizeGenerateSchema,
} from './agent/ofd-agent.js';
import { filterFindHitsByScope, resolveActionScope } from './agent/scope-resolver.js';
import { AGENT_TOOLS_SCHEMA, expandToolCallsToActions } from './agent/tools-schema.js';
import { HistoryManager } from './core/history.js';
import { createBlankOfdBytes, OfdDocumentSession } from './core/xml-patch.js';
import { buildIncrementalZip } from './core/zip.js';
import { OfdDocBuilder } from './doc/builder.js';
import {
  generateLocalOfficialDocFromPrompt,
  generateOfficialDoc,
  getOfficialDocToolSchema,
} from './doc/official-doc.js';
import { layoutParagraphLines, measureCharWidthsMm } from './text/measure.js';
import { collectPageParagraphs, findParagraphByObjectId, layoutModelForOfd } from './text/model.js';
import { buildEditableTextBlock } from './text/paragraph.js';
import { OfdEditor } from './ui/editor.js';
import { SvgTextEditor } from './ui/svg-text-editor.js';
import { TextBoxEditor } from './ui/textbox.js';

function create(container, options) {
  return new OfdEditor(container, options);
}

async function openSession(ofd) {
  return await new OfdDocumentSession(ofd).init();
}

const OFDEditor = {
  create,
  openSession,
  createBlankOfdBytes,
  OfdDocBuilder,
  generateOfficialDoc,
  getOfficialDocToolSchema,
  generateLocalOfficialDocFromPrompt,
  parseDeterministicCommand,
  sanitizeAgentActions,
  sanitizeGenerateSchema,
  resolveActionScope,
  filterFindHitsByScope,
  AGENT_TOOLS_SCHEMA,
  expandToolCallsToActions,
  OfdEditor,
  SvgTextEditor,
  TextBoxEditor,
  OfdDocumentSession,
  HistoryManager,
  ANNOT_CATEGORIES,
  classifyAnnotation,
  buildIncrementalZip,
  layoutParagraphLines,
  measureCharWidthsMm,
  collectPageParagraphs,
  findParagraphByObjectId,
  layoutModelForOfd,
  buildEditableTextBlock,
  version: '__OFD_VERSION__',
};

globalThis.OFDEditor = OFDEditor;
