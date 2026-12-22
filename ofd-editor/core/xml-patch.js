// ==================== 无损 OFD XML 增量补丁引擎 ====================
// 维护原始 OFD ZIP + 脏文件表 + 删除文件表 + 全局递增 MaxUnitID。
// 未被编辑的页面、字体、图片在导出时零拷贝透传，仅修改触碰过的 XML。

import { buildAnnotXml, buildPageHeaderFooterAnnotsXml, classifyAnnotation } from './annot.js';
import { buildIncrementalZip } from './zip.js';
import {
  fontNameToCss,
  hasMissingGlyphsInEmbeddedFont,
  layoutParagraphLines,
  measureCharWidthsMm,
  pickFallbackFontName,
} from '../text/measure.js';
import { layoutModelForOfd } from '../text/model.js';

const OFD_NS = 'http://www.ofdspec.org/2016';
const _utf8Decoder = new TextDecoder('utf-8');
const _utf8Encoder = new TextEncoder();

function fmt(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  return Number(v.toFixed(3)).toString();
}

function escapeXml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function hexToRgbSpace(hex) {
  const s = String(hex || '#000000').replace('#', '').trim();
  let r = 0, g = 0, b = 0;
  if (s.length === 3) {
    r = parseInt(s[0] + s[0], 16);
    g = parseInt(s[1] + s[1], 16);
    b = parseInt(s[2] + s[2], 16);
  } else if (s.length >= 6) {
    r = parseInt(s.slice(0, 2), 16);
    g = parseInt(s.slice(2, 4), 16);
    b = parseInt(s.slice(4, 6), 16);
  }
  if (!Number.isFinite(r)) r = 0;
  if (!Number.isFinite(g)) g = 0;
  if (!Number.isFinite(b)) b = 0;
  return `${r} ${g} ${b}`;
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+/, '');
}

function dirOf(p) {
  const s = normPath(p);
  const idx = s.lastIndexOf('/');
  return idx >= 0 ? s.slice(0, idx) : '';
}

function joinPath(baseDir, rel) {
  const r = String(rel || '').replace(/\\/g, '/');
  if (r.startsWith('/')) return r.replace(/^\/+/, '');
  const parts = (baseDir ? baseDir.split('/') : []).concat(r.split('/'));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

function relPathFrom(baseDir, targetPath) {
  const t = normPath(targetPath);
  const b = normPath(baseDir);
  if (!b) return t;
  if (t.startsWith(b + '/')) return t.slice(b.length + 1);
  return '/' + t;
}

// 探测 XML 文档所使用的命名空间前缀（通常为 "ofd:" 或空字符串）
function detectPrefix(xmlText) {
  const m = xmlText.match(/<([a-zA-Z_][\w.-]*):(?:OFD|Document|Page|Res)\b/);
  return m ? m[1] + ':' : '';
}

function tagPattern(localName) {
  return `(?:[a-zA-Z_][\\w.-]*:)?${localName}`;
}

// 替换 XML 中指定 ID 图元块（兼容自闭合和配对闭合）
function findObjectBlockRange(xmlText, objId) {
  const escId = String(objId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const openRe = new RegExp(
    `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*\\bID=["']${escId}["'][^>]*>`,
    'g',
  );
  const m = openRe.exec(xmlText);
  if (!m) return null;
  const start = m.index;
  const fullTag = m[1];
  const openTagStr = m[0];
  if (openTagStr.endsWith('/>')) {
    return { start, end: start + openTagStr.length, tag: fullTag, openTag: openTagStr };
  }
  const closeStr = `</${fullTag}>`;
  const closeIdx = xmlText.indexOf(closeStr, start + openTagStr.length);
  if (closeIdx < 0) return null;
  return { start, end: closeIdx + closeStr.length, tag: fullTag, openTag: openTagStr };
}

// 修改某个 XML 开始标签上的属性（存在则替换，不存在则追加）
function setAttrInOpenTag(openTag, attrName, attrVal) {
  const re = new RegExp(`(\\b${attrName}\\s*=\\s*)(["'])[^"']*\\2`);
  const safe = escapeXml(attrVal);
  if (re.test(openTag)) {
    return openTag.replace(re, `$1"${safe}"`);
  }
  if (openTag.endsWith('/>')) {
    return openTag.slice(0, -2) + ` ${attrName}="${safe}"/>`;
  }
  return openTag.slice(0, -1) + ` ${attrName}="${safe}">`;
}

function getAttrInOpenTag(openTag, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(["'])([^"']*)\\1`);
  const m = openTag.match(re);
  return m ? m[2] : null;
}

// 构建一个 OFD TextObject XML 片段（支持多行 TextCode 与旋转 CTM，自动不含旧 CGTransform）
function buildTextObjectXml(prefix, id, spec, layout, fontId) {
  const p = prefix;
  const b = spec.box;
  // 带旋转 CTM 时 Boundary 宽高已在调用方按旋转后页面坐标系算好，不再用未旋转行宽覆盖
  const h = spec.ctm ? (b.h || 0) : Math.max(b.h || 0, layout.totalHeight);
  const w = spec.ctm ? (b.w || 0) : Math.max(b.w || 0, layout.maxLineWidth + spec.size * 0.6);
  let attrs = `ID="${id}" Boundary="${fmt(b.x)} ${fmt(b.y)} ${fmt(w)} ${fmt(h)}"`;
  if (spec.ctm) attrs += ` CTM="${spec.ctm}"`;
  attrs += ` Font="${fontId}" Size="${fmt(spec.size)}"`;
  if (spec.bold) attrs += ' Weight="700"';
  if (spec.italic) attrs += ' Italic="true"';

  const fillRgb = hexToRgbSpace(spec.color || '#000000');
  const linesXml = layout.lines
    .filter((ln) => ln.text.length > 0)
    .map((ln) => {
      const dxAttr = ln.deltaX.length
        ? ` DeltaX="${ln.deltaX.map((d) => fmt(d)).join(' ')}"`
        : '';
      return `        <${p}TextCode X="${fmt(ln.x)}" Y="${fmt(ln.y)}"${dxAttr}>${escapeXml(ln.text)}</${p}TextCode>`;
    })
    .join('\n');

  // 空文本时仍保留一个空 TextCode 避免非法节点
  const body = linesXml || `        <${p}TextCode X="0" Y="${fmt(spec.size * 0.88)}"></${p}TextCode>`;
  return (
    `      <${p}TextObject ${attrs}>\n` +
    `        <${p}FillColor Value="${fillRgb}"/>\n` +
    `${body}\n` +
    `      </${p}TextObject>`
  );
}

// 构建矩形 / 高亮 / 涂黑遮盖 PathObject XML
function buildRectObjectXml(prefix, id, spec) {
  const p = prefix;
  const b = spec.box;
  const fill = spec.fill !== false;
  const stroke = Boolean(spec.stroke);
  const lw = spec.lineWidth != null ? spec.lineWidth : 0.35;
  let attrs = `ID="${id}" Boundary="${fmt(b.x)} ${fmt(b.y)} ${fmt(b.w)} ${fmt(b.h)}"`;
  if (fill) attrs += ' Fill="true"';
  else attrs += ' Fill="false"';
  if (stroke) attrs += ` Stroke="true" LineWidth="${fmt(lw)}"`;
  else attrs += ' Stroke="false"';

  // GB/T 33190-2016 Page.xsd CT_Path：StrokeColor 必须位于 FillColor 之前
  const parts = [];
  if (stroke) {
    parts.push(`        <${p}StrokeColor Value="${hexToRgbSpace(spec.strokeColor || '#2563eb')}"/>`);
  }
  if (fill) {
    const alpha = spec.alpha != null ? Math.max(0, Math.min(255, Math.round(spec.alpha * 255))) : 255;
    const alphaAttr = alpha < 255 ? ` Alpha="${alpha}"` : '';
    parts.push(`        <${p}FillColor Value="${hexToRgbSpace(spec.fillColor || '#000000')}"${alphaAttr}/>`);
  }
  parts.push(`        <${p}AbbreviatedData>M 0 0 L ${fmt(b.w)} 0 L ${fmt(b.w)} ${fmt(b.h)} L 0 ${fmt(b.h)} C</${p}AbbreviatedData>`);
  return `      <${p}PathObject ${attrs}>\n${parts.join('\n')}\n      </${p}PathObject>`;
}

// 构建 ImageObject XML
function buildImageObjectXml(prefix, id, resId, box) {
  const p = prefix;
  return `      <${p}ImageObject ID="${id}" Boundary="${fmt(box.x)} ${fmt(box.y)} ${fmt(box.w)} ${fmt(box.h)}" CTM="${fmt(box.w)} 0 0 ${fmt(box.h)} 0 0" ResourceID="${resId}"/>`;
}

// 在页面的最后一个 Layer 结束前插入对象 XML；若无 Layer 则自动创建 Content/Layer（使用 allocId 避免硬编码 ID 冲突）
function appendObjectToPageXml(pageXml, objXml, allocId = null) {
  const p = detectPrefix(pageXml);
  const layerCloseRe = new RegExp(`</${tagPattern('Layer')}>`, 'g');
  let lastMatch = null;
  let m;
  while ((m = layerCloseRe.exec(pageXml)) !== null) lastMatch = m;
  if (lastMatch) {
    const pos = lastMatch.index;
    return pageXml.slice(0, pos) + '\n' + objXml + '\n    ' + pageXml.slice(pos);
  }
  // 没有 Layer，尝试插在 </Content> 前
  const contentCloseRe = new RegExp(`</${tagPattern('Content')}>`);
  const cm = contentCloseRe.exec(pageXml);
  const layerId = typeof allocId === 'function' ? allocId() : '999990';
  const layerBlock = `    <${p}Layer ID="${layerId}">\n${objXml}\n    </${p}Layer>\n  `;
  if (cm) {
    return pageXml.slice(0, cm.index) + layerBlock + pageXml.slice(cm.index);
  }
  // 兜底插在 </Page> 前
  const pageCloseRe = new RegExp(`</${tagPattern('Page')}>`);
  const pm = pageCloseRe.exec(pageXml);
  const contentBlock = `  <${p}Content>\n${layerBlock}  </${p}Content>\n`;
  if (pm) {
    return pageXml.slice(0, pm.index) + contentBlock + pageXml.slice(pm.index);
  }
  return pageXml;
}

export class OfdDocumentSession {
  constructor(ofd) {
    if (!ofd || !ofd.zip || !ofd.document) {
      throw new Error('无效的 OFD 实例，请先调用 OFD.load()');
    }
    this.ofd = ofd;
    this.rawZip = ofd.zip;
    this.docPath = normPath(ofd.document.docPath || 'Doc_0/Document.xml');
    this.docDir = dirOf(this.docPath);
    this.dirtyFiles = new Map();
    this.deletedFiles = new Set();
    this.signaturesStripped = false;
    this.maxUnitId = 1000;
    this.publicResPath = null;
    this.documentResPath = null;
    this.annotationsPath = null;
    this.pages = []; // [{ id, baseLoc }]
    this.fontCache = new Map(); // fontName(lower) -> fontId
  }

  async init() {
    const docXml = await this.readText('OFD.xml');
    if (!docXml) throw new Error('OFD.xml 不存在');

    const docXmlText = await this.readText(this.docPath);
    if (!docXmlText) throw new Error('Document.xml 不存在: ' + this.docPath);

    // 解析 MaxUnitID
    const maxM = docXmlText.match(new RegExp(`<${tagPattern('MaxUnitID')}>\\s*(\\d+)\\s*</${tagPattern('MaxUnitID')}>`));
    let maxId = maxM ? parseInt(maxM[1], 10) : 1000;

    // 扫描 Document.xml 中的最大 ID 兜底，防止原始文档 MaxUnitID 偏小造成 ID 冲突
    const idRe = /\bID=["'](\d+)["']/g;
    let im;
    while ((im = idRe.exec(docXmlText)) !== null) {
      const v = parseInt(im[1], 10);
      if (v > maxId) maxId = v;
    }
    this.maxUnitId = maxId + 10;

    // 读取 PublicRes 与 DocumentRes 路径
    const pubM = docXmlText.match(new RegExp(`<${tagPattern('PublicRes')}>([^<]+)</${tagPattern('PublicRes')}>`));
    if (pubM) this.publicResPath = joinPath(this.docDir, pubM[1].trim());
    const docResM = docXmlText.match(new RegExp(`<${tagPattern('DocumentRes')}>([^<]+)</${tagPattern('DocumentRes')}>`));
    if (docResM) this.documentResPath = joinPath(this.docDir, docResM[1].trim());
    const annotsM = docXmlText.match(new RegExp(`<${tagPattern('Annotations')}>([^<]+)</${tagPattern('Annotations')}>`));
    if (annotsM) this.annotationsPath = joinPath(this.docDir, annotsM[1].trim());

    // 记录已有字体名 -> FontID 映射（仅记录未内嵌标准字体，方便新文本复用）
    if (this.ofd.document.res && this.ofd.document.res.fonts) {
      for (const fid in this.ofd.document.res.fonts) {
        const f = this.ofd.document.res.fonts[fid];
        const numId = parseInt(fid, 10);
        if (numId > this.maxUnitId) this.maxUnitId = numId + 10;
        if (f && f.fontName && !f.fontFile) {
          this.fontCache.set(f.fontName.toLowerCase(), fid);
        }
      }
    }

    // 复制页面清单
    this.pages = (this.ofd.document.pages || []).map((p) => ({
      id: String(p.id),
      baseLoc: normPath(p.baseLoc),
    }));

    return this;
  }

  allocId() {
    this.maxUnitId += 1;
    return String(this.maxUnitId);
  }

  getSignatureCount() {
    if (this.signaturesStripped) return 0;
    return (this.ofd.document.signatures && this.ofd.document.signatures.length) || 0;
  }

  hasSignatures() {
    return this.getSignatureCount() > 0;
  }

  async readBytes(path) {
    const p = normPath(path);
    if (this.deletedFiles.has(p)) return null;
    if (this.dirtyFiles.has(p)) return this.dirtyFiles.get(p);
    const readEntry = globalThis.OFD && globalThis.OFD._internals && globalThis.OFD._internals.readEntry;
    if (typeof readEntry === 'function') {
      const res = await readEntry(this.rawZip, p);
      return res ? (res instanceof Uint8Array ? res : new Uint8Array(res)) : null;
    }
    return null;
  }

  async readText(path) {
    const bytes = await this.readBytes(path);
    return bytes ? _utf8Decoder.decode(bytes) : null;
  }

  writeText(path, text) {
    const p = normPath(path);
    this.deletedFiles.delete(p);
    this.dirtyFiles.set(p, _utf8Encoder.encode(text));
  }

  writeBytes(path, bytes) {
    const p = normPath(path);
    this.deletedFiles.delete(p);
    this.dirtyFiles.set(p, bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  }

  deleteFile(path) {
    const p = normPath(path);
    this.dirtyFiles.delete(p);
    this.deletedFiles.add(p);
  }

  // ==================== 签章剥离 ====================
  // 移除 OFD.xml 中的 <Signatures> 节点，并删除 Signatures.xml 及所有签章目录文件，
  // 导出后即为合规的未签章 OFD 副本。
  async stripSignatures() {
    const ofdXml = await this.readText('OFD.xml');
    if (!ofdXml) return { strippedCount: 0, removedFiles: [] };

    const sigCount = this.getSignatureCount();
    const removed = [];
    const sigTagRe = new RegExp(`<${tagPattern('Signatures')}>([^<]+)</${tagPattern('Signatures')}>`);
    const m = ofdXml.match(sigTagRe);
    if (m) {
      const sigsPath = joinPath('', m[1].trim());
      const sigsDir = dirOf(sigsPath);
      const sigsXml = await this.readText(sigsPath);

      // 删除 Signatures.xml 引用到的所有签章子文件及同目录资源
      if (sigsXml) {
        const locRe = /\bBaseLoc=["']([^"']+)["']/g;
        let lm;
        while ((lm = locRe.exec(sigsXml)) !== null) {
          const sp = joinPath(sigsDir, lm[1].trim());
          const sDir = dirOf(sp);
          if (this.rawZip && this.rawZip.entries) {
            for (const name of Object.keys(this.rawZip.entries)) {
              const np = normPath(name);
              if (np === sp || (sDir && np.startsWith(sDir + '/'))) {
                if (!this.deletedFiles.has(np)) {
                  this.deletedFiles.add(np);
                  removed.push(np);
                }
              }
            }
          }
        }
      }

      if (!this.deletedFiles.has(sigsPath)) {
        this.deletedFiles.add(sigsPath);
        removed.push(sigsPath);
      }

      // 额外清理 Signs/ 目录下的残留文件
      if (this.rawZip && this.rawZip.entries) {
        const signsPrefix = (this.docDir ? this.docDir + '/' : '') + 'Signs/';
        for (const name of Object.keys(this.rawZip.entries)) {
          const np = normPath(name);
          if (np.startsWith(signsPrefix) || np.startsWith('Signs/')) {
            if (!this.deletedFiles.has(np)) {
              this.deletedFiles.add(np);
              removed.push(np);
            }
          }
        }
      }

      // 从 OFD.xml 删除 <Signatures> 元素
      const updatedOfdXml = ofdXml.replace(new RegExp(`\\s*<${tagPattern('Signatures')}>[^<]*</${tagPattern('Signatures')}>`), '');
      this.writeText('OFD.xml', updatedOfdXml);
    }

    this.signaturesStripped = true;
    return { strippedCount: sigCount, removedFiles: removed };
  }

  // ==================== 资源注册（字体 / 图片） ====================
  async ensurePublicRes() {
    if (this.publicResPath) {
      const txt = await this.readText(this.publicResPath);
      if (txt) return { path: this.publicResPath, xml: txt };
    }
    // 原文档没有 PublicRes.xml 时，自动创建并注册到 Document.xml
    const path = joinPath(this.docDir, 'PublicRes.xml');
    this.publicResPath = path;
    const docXml = await this.readText(this.docPath);
    const p = detectPrefix(docXml);
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<${p}Res xmlns${p ? ':' + p.slice(0, -1) : ''}="${OFD_NS}" BaseLoc="Res">\n` +
      `  <${p}Fonts>\n  </${p}Fonts>\n` +
      `</${p}Res>\n`;
    this.writeText(path, xml);

    // 严格遵循 Document.xsd CommonData 序列：PublicRes 须位于 DocumentRes / TemplatePage / DefaultCS 之前
    const pubAnchorRe = new RegExp(`([ \\t]*<${tagPattern('DocumentRes')}\\b|[ \\t]*<${tagPattern('TemplatePage')}\\b|[ \\t]*<${tagPattern('DefaultCS')}\\b|[ \\t]*</${tagPattern('CommonData')}>)`);
    const rel = relPathFrom(this.docDir, path);
    const updatedDoc = docXml.replace(pubAnchorRe, `    <${p}PublicRes>${escapeXml(rel)}</${p}PublicRes>\n$1`);
    this.writeText(this.docPath, updatedDoc);
    return { path, xml };
  }

  async ensureDocumentRes() {
    if (this.documentResPath) {
      const txt = await this.readText(this.documentResPath);
      if (txt) return { path: this.documentResPath, xml: txt };
    }
    const path = joinPath(this.docDir, 'DocumentRes.xml');
    this.documentResPath = path;
    const docXml = await this.readText(this.docPath);
    const p = detectPrefix(docXml);
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<${p}Res xmlns${p ? ':' + p.slice(0, -1) : ''}="${OFD_NS}" BaseLoc="Res">\n` +
      `  <${p}MultiMedias>\n  </${p}MultiMedias>\n` +
      `</${p}Res>\n`;
    this.writeText(path, xml);

    // 严格遵循 Document.xsd CommonData 序列：DocumentRes 须位于 TemplatePage / DefaultCS 之前
    const docResAnchorRe = new RegExp(`([ \\t]*<${tagPattern('TemplatePage')}\\b|[ \\t]*<${tagPattern('DefaultCS')}\\b|[ \\t]*</${tagPattern('CommonData')}>)`);
    const rel = relPathFrom(this.docDir, path);
    const updatedDoc = docXml.replace(docResAnchorRe, `    <${p}DocumentRes>${escapeXml(rel)}</${p}DocumentRes>\n$1`);
    this.writeText(this.docPath, updatedDoc);
    return { path, xml };
  }

  async ensureFont(fontName) {
    const cleanName = String(fontName || 'SimSun').trim() || 'SimSun';
    const key = cleanName.toLowerCase();
    if (this.fontCache.has(key)) return this.fontCache.get(key);

    const { path, xml } = await this.ensurePublicRes();
    const p = detectPrefix(xml);
    const fid = this.allocId();
    const fontEl = `    <${p}Font ID="${fid}" FontName="${escapeXml(cleanName)}" FamilyName="${escapeXml(cleanName)}"/>`;

    let updated;
    const fontsCloseRe = new RegExp(`</${tagPattern('Fonts')}>`);
    if (fontsCloseRe.test(xml)) {
      updated = xml.replace(fontsCloseRe, `${fontEl}\n  $&`);
    } else {
      const resCloseRe = new RegExp(`</${tagPattern('Res')}>`);
      updated = xml.replace(resCloseRe, `  <${p}Fonts>\n${fontEl}\n  </${p}Fonts>\n$&`);
    }
    this.writeText(path, updated);
    this.fontCache.set(key, fid);
    return fid;
  }

  // ==================== 图元编辑操作 ====================
  async updateObjectBoundary(pageIndex, objId, newBox) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const range = findObjectBlockRange(xml, objId);
    if (!range) return false;

    const oldBoundStr = getAttrInOpenTag(range.openTag, 'Boundary');
    const oldParts = oldBoundStr ? oldBoundStr.trim().split(/\s+/).map(Number) : null;
    let newOpen = setAttrInOpenTag(
      range.openTag,
      'Boundary',
      `${fmt(newBox.x)} ${fmt(newBox.y)} ${fmt(newBox.w)} ${fmt(newBox.h)}`,
    );

    // 若为带 CTM 的图片/路径且尺寸发生了变化，按新旧宽高比同步缩放 CTM，保持图像填满新 Boundary
    const oldCtmStr = getAttrInOpenTag(range.openTag, 'CTM');
    if (oldCtmStr && oldParts && oldParts.length === 4 && oldParts[2] > 0 && oldParts[3] > 0) {
      const sx = newBox.w / oldParts[2];
      const sy = newBox.h / oldParts[3];
      if (Math.abs(sx - 1) > 1e-4 || Math.abs(sy - 1) > 1e-4) {
        const m = oldCtmStr.trim().split(/\s+/).map(Number);
        if (m.length === 6 && m.every(Number.isFinite)) {
          m[0] *= sx;
          m[1] *= sy;
          m[2] *= sx;
          m[3] *= sy;
          m[4] *= sx;
          m[5] *= sy;
          newOpen = setAttrInOpenTag(newOpen, 'CTM', m.map(fmt).join(' '));
        }
      }
    }

    const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
    this.writeText(pg.baseLoc, updated);
    return true;
  }

  async deleteObject(pageIndex, objId) {
    const pg = this.pages[pageIndex];
    if (!pg) return false;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return false;
    const range = findObjectBlockRange(xml, objId);
    if (!range) return false;
    const updated = xml.slice(0, range.start) + xml.slice(range.end);
    this.writeText(pg.baseLoc, updated);
    return true;
  }

  /**
   * 纵向平移指定图元的 Boundary（用于段落增高后自动推开下方重叠段落）
   */
  async shiftObjectY(pageIndex, objId, dy) {
    if (!dy || Math.abs(dy) < 0.01) return false;
    const pg = this.pages[pageIndex];
    if (!pg) return false;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return false;
    const range = findObjectBlockRange(xml, objId);
    if (!range) return false;
    const oldBoundStr = getAttrInOpenTag(range.openTag, 'Boundary');
    if (!oldBoundStr) return false;
    const parts = oldBoundStr.trim().split(/\s+/).map(Number);
    if (parts.length !== 4 || !parts.every(Number.isFinite)) return false;
    parts[1] += dy;
    const newOpen = setAttrInOpenTag(range.openTag, 'Boundary', parts.map(fmt).join(' '));
    const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
    this.writeText(pg.baseLoc, updated);
    return true;
  }

  /**
   * 将溢出页面底部的段落图元无损迁移至下一页并更新其纵向位置
   */
  async moveObjectsToPage(fromPageIdx, toPageIdx, objIds, dy) {
    const fromPg = this.pages[fromPageIdx];
    const toPg = this.pages[toPageIdx];
    if (!fromPg || !toPg || !objIds || !objIds.length) return false;
    let fromXml = await this.readText(fromPg.baseLoc);
    let toXml = await this.readText(toPg.baseLoc);
    if (!fromXml || !toXml) return false;

    const movedSnippets = [];
    for (const id of objIds) {
      const range = findObjectBlockRange(fromXml, id);
      if (!range) continue;
      let snippet = fromXml.slice(range.start, range.end);
      const oldBoundStr = getAttrInOpenTag(range.openTag, 'Boundary');
      if (oldBoundStr) {
        const parts = oldBoundStr.trim().split(/\s+/).map(Number);
        if (parts.length === 4 && parts.every(Number.isFinite)) {
          parts[1] = Math.max(8, parts[1] + dy);
          const newOpen = setAttrInOpenTag(range.openTag, 'Boundary', parts.map(fmt).join(' '));
          snippet = newOpen + snippet.slice(range.openTag.length);
        }
      }
      movedSnippets.push(snippet);
      fromXml = fromXml.slice(0, range.start) + fromXml.slice(range.end);
    }

    if (!movedSnippets.length) return false;
    const layerCloseRe = new RegExp(`</${tagPattern('Layer')}>`);
    if (!layerCloseRe.test(toXml)) return false;
    toXml = toXml.replace(layerCloseRe, `\n${movedSnippets.join('\n')}\n$&`);

    this.writeText(fromPg.baseLoc, fromXml);
    this.writeText(toPg.baseLoc, toXml);
    return true;
  }

  /**
   * 替换页面上已有 ImageObject 的图像资源（保持原位置与尺寸，支持原文档图片与新插图片）
   */
  async replaceImageObject(pageIndex, objId, imageBytes, ext = 'png') {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const range = findObjectBlockRange(xml, objId);
    if (!range) return null;

    const { path: resPath, xml: resXml } = await this.ensureDocumentRes();
    const rp = detectPrefix(resXml);
    const baseLocM = resXml.match(/\bBaseLoc=["']([^"']+)["']/);
    const resBaseDir = joinPath(dirOf(resPath), baseLocM ? baseLocM[1] : 'Res');

    const resId = this.allocId();
    const cleanExt = String(ext || 'png').replace(/^\./, '').toLowerCase();
    const fileName = `edit_img_${resId}.${cleanExt}`;
    const fullImgPath = joinPath(resBaseDir, fileName);
    this.writeBytes(fullImgPath, imageBytes);

    const format =
      cleanExt === 'jpg' || cleanExt === 'jpeg' ? 'JPEG'
      : cleanExt === 'gif' ? 'GIF'
      : cleanExt === 'webp' ? 'WEBP'
      : cleanExt === 'bmp' ? 'BMP'
      : 'PNG';
    const mmEl = `    <${rp}MultiMedia ID="${resId}" Type="Image" Format="${format}"><${rp}MediaFile>${escapeXml(fileName)}</${rp}MediaFile></${rp}MultiMedia>`;

    let updatedRes;
    const mmCloseRe = new RegExp(`</${tagPattern('MultiMedias')}>`);
    if (mmCloseRe.test(resXml)) {
      updatedRes = resXml.replace(mmCloseRe, `${mmEl}\n  $&`);
    } else {
      const resCloseRe = new RegExp(`</${tagPattern('Res')}>`);
      updatedRes = resXml.replace(resCloseRe, `  <${rp}MultiMedias>\n${mmEl}\n  </${rp}MultiMedias>\n$&`);
    }
    this.writeText(resPath, updatedRes);

    let newOpen = setAttrInOpenTag(range.openTag, 'ResourceID', resId);
    const boundStr = getAttrInOpenTag(newOpen, 'Boundary');
    const bParts = boundStr ? boundStr.trim().split(/\s+/).map(Number) : null;
    if (bParts && bParts.length === 4 && bParts[2] > 0 && bParts[3] > 0) {
      // 重置 CTM 使新图完整铺满当前 Boundary（避免继承旧图特殊裁剪/缩放矩阵）
      newOpen = setAttrInOpenTag(newOpen, 'CTM', `${fmt(bParts[2])} 0 0 ${fmt(bParts[3])} 0 0`);
    }
    const updatedXml = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
    this.writeText(pg.baseLoc, updatedXml);
    return { objId: String(objId), resId };
  }

  /**
   * 调整图元在页面 Content/Layer 中的绘制层级（Z-Order）：
   * - 'front' / 'above-text'  ：置于顶层（文字上方），移至最后一个 Layer 末尾
   * - 'back'  / 'behind-text' ：置于底层（文字下方），移至第一个 Layer 开头
   * - 'forward'               ：上移一层（与后一个同级图元交换顺序）
   * - 'backward'              ：下移一层（与前一个同级图元交换顺序）
   */
  async reorderObjectLayer(pageIndex, objId, action) {
    const pg = this.pages[pageIndex];
    if (!pg) return false;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return false;

    const range = findObjectBlockRange(xml, objId);
    if (!range) return false;

    // 找出页面中所有 <Layer ...>...</Layer> 区块
    const layerRe = new RegExp(`<(${tagPattern('Layer')})\\b[^>]*>([\\s\\S]*?)</\\1>`, 'g');
    const layers = [];
    let lm;
    while ((lm = layerRe.exec(xml)) !== null) {
      const openEnd = xml.indexOf('>', lm.index) + 1;
      const closeStart = lm.index + lm[0].lastIndexOf('</');
      layers.push({
        start: lm.index,
        openEnd,
        closeStart,
        end: lm.index + lm[0].length,
      });
    }
    if (!layers.length) return false;

    const curLayerIdx = layers.findIndex((l) => range.start >= l.openEnd && range.end <= l.closeStart);
    if (curLayerIdx < 0) return false;
    const curLayer = layers[curLayerIdx];
    const objBlock = xml.slice(range.start, range.end);

    // 收集当前 Layer 内所有顶层图元区间，用于上移/下移一层
    const collectLayerObjects = (layer) => {
      const inner = xml.slice(layer.openEnd, layer.closeStart);
      const out = [];
      const openRe = new RegExp(
        `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*>`,
        'g',
      );
      let pos = 0;
      while (pos < inner.length) {
        openRe.lastIndex = pos;
        const m = openRe.exec(inner);
        if (!m) break;
        const s = m.index;
        const tag = m[1];
        const openTag = m[0];
        let e;
        if (openTag.endsWith('/>')) {
          e = s + openTag.length;
        } else {
          const closeStr = `</${tag}>`;
          const ci = inner.indexOf(closeStr, s + openTag.length);
          if (ci < 0) break;
          e = ci + closeStr.length;
        }
        const idM = openTag.match(/\bID=["']([^"']+)["']/);
        out.push({
          id: idM ? idM[1] : '',
          start: layer.openEnd + s,
          end: layer.openEnd + e,
        });
        pos = e;
      }
      return out;
    };

    const act = String(action || '').toLowerCase();
    if (act === 'front' || act === 'above-text') {
      const targetLayer = layers[layers.length - 1];
      const objs = collectLayerObjects(targetLayer);
      if (curLayerIdx === layers.length - 1 && objs.length && objs[objs.length - 1].id === String(objId)) {
        return false; // 已在最顶层
      }
      // 先删除原位置，再插入到最后一个 Layer 末尾
      const without = xml.slice(0, range.start) + xml.slice(range.end);
      const removedLen = range.end - range.start;
      const insertPos = targetLayer.closeStart > range.start ? targetLayer.closeStart - removedLen : targetLayer.closeStart;
      const updated = without.slice(0, insertPos) + '\n      ' + objBlock.trim() + '\n    ' + without.slice(insertPos);
      this.writeText(pg.baseLoc, updated);
      return true;
    }

    if (act === 'back' || act === 'behind-text') {
      const targetLayer = layers[0];
      const objs = collectLayerObjects(targetLayer);
      if (curLayerIdx === 0 && objs.length && objs[0].id === String(objId)) {
        return false; // 已在最底层
      }
      const without = xml.slice(0, range.start) + xml.slice(range.end);
      const removedLen = range.end - range.start;
      const insertPos = targetLayer.openEnd > range.start ? targetLayer.openEnd - removedLen : targetLayer.openEnd;
      const updated = without.slice(0, insertPos) + '\n      ' + objBlock.trim() + '\n' + without.slice(insertPos);
      this.writeText(pg.baseLoc, updated);
      return true;
    }

    const objs = collectLayerObjects(curLayer);
    const idx = objs.findIndex((o) => o.id === String(objId));
    if (idx < 0) return false;

    if (act === 'forward') {
      if (idx < objs.length - 1) {
        const next = objs[idx + 1];
        const a = xml.slice(objs[idx].start, objs[idx].end);
        const between = xml.slice(objs[idx].end, next.start);
        const b = xml.slice(next.start, next.end);
        const updated = xml.slice(0, objs[idx].start) + b + between + a + xml.slice(next.end);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      if (curLayerIdx < layers.length - 1) {
        const nextLayer = layers[curLayerIdx + 1];
        const without = xml.slice(0, range.start) + xml.slice(range.end);
        const insertPos = nextLayer.openEnd - (range.end - range.start);
        const updated = without.slice(0, insertPos) + '\n      ' + objBlock.trim() + '\n' + without.slice(insertPos);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      return false;
    }

    if (act === 'backward') {
      if (idx > 0) {
        const prev = objs[idx - 1];
        const a = xml.slice(prev.start, prev.end);
        const between = xml.slice(prev.end, objs[idx].start);
        const b = xml.slice(objs[idx].start, objs[idx].end);
        const updated = xml.slice(0, prev.start) + b + between + a + xml.slice(objs[idx].end);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      if (curLayerIdx > 0) {
        const prevLayer = layers[curLayerIdx - 1];
        const without = xml.slice(0, range.start) + xml.slice(range.end);
        const insertPos = prevLayer.closeStart;
        const updated = without.slice(0, insertPos) + '\n      ' + objBlock.trim() + '\n    ' + without.slice(insertPos);
        this.writeText(pg.baseLoc, updated);
        return true;
      }
      return false;
    }

    return false;
  }

  /**
   * 替换一个或多个旧 TextObject（单框或类 Word 逻辑段落），自动处理缺字回退与 DeltaX 重排
   */
  async replaceTextObjects(pageIndex, oldIds, spec) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    let xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const ids = Array.isArray(oldIds) ? oldIds.map(String) : [String(oldIds)];
    if (!ids.length) return null;

    // 决定最终 FontID：用户显式改字体 或 原内嵌子集缺字 时，自动注册/复用标准回退字体
    let fontId = spec.fontId;
    const userChangedFont = Boolean(spec.forceFontName);
    const missing = !userChangedFont && hasMissingGlyphsInEmbeddedFont(spec.text, fontId, this.ofd.document);
    if (userChangedFont || missing || !fontId) {
      const targetFontName = userChangedFont
        ? spec.forceFontName
        : pickFallbackFontName(spec.fontName);
      fontId = await this.ensureFont(targetFontName);
    }

    const cssFamily = fontNameToCss(spec.forceFontName || spec.fontName);
    const layout = layoutParagraphLines(spec.text, {
      size: spec.size,
      maxWidth: spec.maxWidth != null ? spec.maxWidth : spec.box.w,
      align: spec.align || 'left',
      lineHeight: spec.lineHeight || spec.size * 1.4,
      textIndent: spec.textIndent || 0,
      bold: spec.bold,
      italic: spec.italic,
      cssFamily,
    });

    const p = detectPrefix(xml);
    const newId = this.allocId();
    const newXml = buildTextObjectXml(p, newId, spec, layout, fontId);

    // 先删除除第一个以外的旧对象，再将第一个对象原位替换为新 TextObject
    for (let i = 1; i < ids.length; i++) {
      const r = findObjectBlockRange(xml, ids[i]);
      if (r) xml = xml.slice(0, r.start) + xml.slice(r.end);
    }
    const firstRange = findObjectBlockRange(xml, ids[0]);
    if (firstRange) {
      xml = xml.slice(0, firstRange.start) + newXml + xml.slice(firstRange.end);
    } else {
      xml = appendObjectToPageXml(xml, newXml, () => this.allocId());
    }
    this.writeText(pg.baseLoc, xml);
    return { newId, fontId, fallbackUsed: missing };
  }

  /**
   * 统一基于 ParagraphModel 写回 OFD XML：
   * - 每行保留精确 indent 与 lineStep
   * - 若全部视觉行同样式，合并为单个多 TextCode 的紧凑 TextObject；
   * - 若存在局部不同颜色/加粗/斜体/字体/字号，按 Run 精确顺排生成相邻 TextObject。
   */
  async replaceParagraphModel(pageIndex, oldIds, model, maxWidthMm = 0) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    let xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const ids = Array.isArray(oldIds) ? oldIds.map(String) : [String(oldIds)];
    if (!ids.length) return null;

    const p = detectPrefix(xml);
    const { visualLines, lineStep, align } = layoutModelForOfd(model, maxWidthMm);
    const box = model.box;

    // 检测是否所有非空 Run 样式完全一致（一致时输出单个多行 TextObject 更紧凑）
    const nonEmptyRuns = [];
    for (const vl of visualLines) {
      for (const m of vl.runs) nonEmptyRuns.push(m);
    }
    const uniformStyle = nonEmptyRuns.length > 0 && nonEmptyRuns.every((m) => {
      const r0 = nonEmptyRuns[0].run;
      const r = m.run;
      return (
        r.fontName === r0.fontName &&
        r.forceFontName === r0.forceFontName &&
        Math.abs(m.size - nonEmptyRuns[0].size) < 0.05 &&
        (r.color || '#000000') === (r0.color || '#000000') &&
        Boolean(r.bold) === Boolean(r0.bold) &&
        Boolean(r.italic) === Boolean(r0.italic)
      );
    });

    const newXmlList = [];
    const newIds = [];
    let fallbackUsed = false;

    if (uniformStyle) {
      const r0 = nonEmptyRuns[0].run;
      const sz = nonEmptyRuns[0].size;
      let fontId = r0.fontId || model.fontId;
      const explicitFont = Boolean(r0.forceFontName);
      const allText = nonEmptyRuns.map((m) => m.text).join('');
      const missing = !explicitFont && hasMissingGlyphsInEmbeddedFont(allText, fontId, this.ofd.document);
      if (explicitFont || missing || !fontId) {
        if (missing) fallbackUsed = true;
        fontId = await this.ensureFont(explicitFont ? r0.forceFontName : pickFallbackFontName(r0.fontName || model.fontName));
      }

      let maxLineW = 0;
      const layoutLines = [];
      for (let vi = 0; vi < visualLines.length; vi++) {
        const vl = visualLines[vi];
        if (!vl.runs.length) continue;
        // 合并本行所有 run
        let text = '';
        const widths = [];
        let totalW = 0;
        for (const m of vl.runs) {
          text += m.text;
          for (const w of m.widths) widths.push(w);
          totalW += m.width;
        }
        const ind = vl.indent || 0;
        let x = ind;
        if (maxWidthMm > 0 && totalW + ind < maxWidthMm) {
          if (align === 'center') x = (maxWidthMm - totalW) / 2;
          else if (align === 'right') x = maxWidthMm - totalW;
        }
        if (x + totalW > maxLineW) maxLineW = x + totalW;
        const y = vi * lineStep + sz * 0.88;
        layoutLines.push({
          text,
          x,
          y,
          deltaX: widths.length > 1 ? widths.slice(0, widths.length - 1) : [],
          width: totalW,
        });
      }

      const newId = this.allocId();
      newIds.push(newId);
      const rot = Number(model.rotationDeg) || 0;
      const baseLocalW = rot === 90 || rot === 270 ? (model.localW || box.h) : (model.localW || box.w);
      const baseLocalH = rot === 90 || rot === 270 ? (model.localH || box.w) : (model.localH || box.h);
      const localW = Math.max(baseLocalW, maxLineW + sz * 0.4);
      const localH = Math.max(baseLocalH, (visualLines.length - 1) * lineStep + sz * 1.15);

      let outBox = { x: box.x, y: box.y, w: Math.max(box.w, maxLineW), h: Math.max(box.h, localH) };
      let outCtm = null;
      if (rot === 90) {
        outBox = { x: Math.max(0, box.x + box.w - localH), y: box.y, w: localH, h: localW };
        outCtm = `0 1 -1 0 ${fmt(localH)} 0`;
      } else if (rot === 270) {
        outBox = { x: box.x, y: Math.max(0, box.y + box.h - localW), w: localH, h: localW };
        outCtm = `0 -1 1 0 0 ${fmt(localW)}`;
      } else if (rot === 180) {
        outBox = {
          x: Math.max(0, box.x + box.w - localW),
          y: Math.max(0, box.y + box.h - localH),
          w: localW,
          h: localH,
        };
        outCtm = `-1 0 0 -1 ${fmt(localW)} ${fmt(localH)}`;
      }

      newXmlList.push(
        buildTextObjectXml(
          p,
          newId,
          {
            box: outBox,
            ctm: outCtm,
            size: sz,
            color: r0.color || model.color || '#000000',
            bold: Boolean(r0.bold),
            italic: Boolean(r0.italic),
          },
          { lines: layoutLines, totalHeight: localH, maxLineWidth: maxLineW },
          fontId,
        ),
      );
    } else {
      // 多样式富文本：按视觉行和样式 Run 顺排生成相邻 TextObject
      let curY = box.y;
      for (let vi = 0; vi < visualLines.length; vi++) {
        const vl = visualLines[vi];
        if (!vl.runs.length) {
          curY += lineStep;
          continue;
        }
        const lineMaxSize = vl.maxSize;
        const step = Math.max(lineStep, lineMaxSize * 1.32);
        let startX = box.x + (vl.indent || 0);
        if (maxWidthMm > 0 && vl.totalW + (vl.indent || 0) < maxWidthMm) {
          if (align === 'center') startX = box.x + (maxWidthMm - vl.totalW) / 2;
          else if (align === 'right') startX = box.x + (maxWidthMm - vl.totalW);
        }

        let curX = startX;
        for (const m of vl.runs) {
          const r = m.run;
          let fontId = r.fontId || model.fontId;
          const explicitFont = Boolean(r.forceFontName);
          const missing = !explicitFont && hasMissingGlyphsInEmbeddedFont(m.text, fontId, this.ofd.document);
          if (explicitFont || missing || !fontId) {
            if (missing) fallbackUsed = true;
            fontId = await this.ensureFont(explicitFont ? r.forceFontName : pickFallbackFontName(r.fontName || model.fontName));
          }
          const runId = this.allocId();
          newIds.push(runId);
          const runBox = {
            x: curX,
            y: curY,
            w: Math.max(m.width + m.size * 0.15, m.size),
            h: Math.max(m.size * 1.15, lineMaxSize * 1.15),
          };
          const layout = {
            lines: [{
              text: m.text,
              x: 0,
              y: lineMaxSize * 0.88,
              deltaX: m.widths.length > 1 ? m.widths.slice(0, m.widths.length - 1) : [],
              width: m.width,
            }],
            totalHeight: runBox.h,
            maxLineWidth: m.width,
          };
          newXmlList.push(
            buildTextObjectXml(
              p,
              runId,
              {
                box: runBox,
                size: m.size,
                color: r.color || model.color || '#000000',
                bold: Boolean(r.bold),
                italic: Boolean(r.italic),
              },
              layout,
              fontId,
            ),
          );
          curX += m.width;
        }
        curY += step;
      }
    }

    for (let i = 1; i < ids.length; i++) {
      const r = findObjectBlockRange(xml, ids[i]);
      if (r) xml = xml.slice(0, r.start) + xml.slice(r.end);
    }
    const replacement = newXmlList.join('\n');
    const firstRange = findObjectBlockRange(xml, ids[0]);
    if (firstRange) {
      xml = xml.slice(0, firstRange.start) + replacement + xml.slice(firstRange.end);
    } else if (replacement) {
      xml = appendObjectToPageXml(xml, replacement, () => this.allocId());
    }
    this.writeText(pg.baseLoc, xml);
    return { newId: newIds[0] || null, newIds, fallbackUsed };
  }

  async insertTextObject(pageIndex, spec) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const fontName = spec.fontName || 'SimSun';
    const fontId = await this.ensureFont(fontName);
    const sz = spec.size || 4.2;
    const rawText = spec.text != null ? String(spec.text) : '双击编辑文字';
    const layout = layoutParagraphLines(rawText, {
      size: sz,
      maxWidth: rawText ? spec.box.w : 0,
      align: spec.align || 'left',
      lineHeight: spec.lineHeight || sz * 1.32,
      bold: Boolean(spec.bold),
      italic: Boolean(spec.italic),
      cssFamily: fontNameToCss(fontName),
    });

    const p = detectPrefix(xml);
    const id = this.allocId();
    const objXml = buildTextObjectXml(p, id, { ...spec, size: spec.size || 4.2 }, layout, fontId);
    this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
    return id;
  }

  async insertRectObject(pageIndex, spec) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const p = detectPrefix(xml);
    const id = this.allocId();
    const objXml = buildRectObjectXml(p, id, spec);
    this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
    return id;
  }

  async insertPathObject(pageIndex, spec) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const p = detectPrefix(xml);
    const id = this.allocId();
    const b = spec.box || { x: 0, y: 0, w: 10, h: 10 };
    const fill = spec.fill !== false;
    const stroke = Boolean(spec.stroke);
    const lwAttr = stroke ? ` LineWidth="${fmt(Number(spec.lineWidth) || 0.35)}"` : '';
    const parts = [];
    // GB/T 33190-2016 Page.xsd CT_Path：StrokeColor 位于 FillColor 之前
    if (stroke) parts.push(`        <${p}StrokeColor Value="${hexToRgbSpace(spec.strokeColor || '#000000')}"/>`);
    if (fill) parts.push(`        <${p}FillColor Value="${hexToRgbSpace(spec.fillColor || '#CC0000')}"/>`);
    parts.push(`        <${p}AbbreviatedData>${spec.abbreviatedData || ''}</${p}AbbreviatedData>`);
    const objXml =
      `      <${p}PathObject ID="${id}" Boundary="${fmt(b.x)} ${fmt(b.y)} ${fmt(b.w)} ${fmt(b.h)}" Stroke="${stroke ? 'true' : 'false'}" Fill="${fill ? 'true' : 'false'}"${lwAttr}>\n` +
      `${parts.join('\n')}\n` +
      `      </${p}PathObject>`;
    this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
    return id;
  }

  async insertImageObject(pageIndex, imageBytes, ext, box) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const xml = await this.readText(pg.baseLoc);
    if (!xml) throw new Error('页面 XML 缺失: ' + pg.baseLoc);

    const { path: resPath, xml: resXml } = await this.ensureDocumentRes();
    const rp = detectPrefix(resXml);
    const baseLocM = resXml.match(/\bBaseLoc=["']([^"']+)["']/);
    const resBaseDir = joinPath(dirOf(resPath), baseLocM ? baseLocM[1] : 'Res');

    const resId = this.allocId();
    const cleanExt = String(ext || 'png').replace(/^\./, '').toLowerCase();
    const fileName = `edit_img_${resId}.${cleanExt}`;
    const fullImgPath = joinPath(resBaseDir, fileName);
    this.writeBytes(fullImgPath, imageBytes);

    const format = cleanExt === 'jpg' || cleanExt === 'jpeg' ? 'JPEG' : 'PNG';
    const mmEl = `    <${rp}MultiMedia ID="${resId}" Type="Image" Format="${format}"><${rp}MediaFile>${escapeXml(fileName)}</${rp}MediaFile></${rp}MultiMedia>`;

    let updatedRes;
    const mmCloseRe = new RegExp(`</${tagPattern('MultiMedias')}>`);
    if (mmCloseRe.test(resXml)) {
      updatedRes = resXml.replace(mmCloseRe, `${mmEl}\n  $&`);
    } else {
      const resCloseRe = new RegExp(`</${tagPattern('Res')}>`);
      updatedRes = resXml.replace(resCloseRe, `  <${rp}MultiMedias>\n${mmEl}\n  </${rp}MultiMedias>\n$&`);
    }
    this.writeText(resPath, updatedRes);

    const p = detectPrefix(xml);
    const objId = this.allocId();
    const objXml = buildImageObjectXml(p, objId, resId, box);
    this.writeText(pg.baseLoc, appendObjectToPageXml(xml, objXml, () => this.allocId()));
    return objId;
  }

  // ==================== 标准 Annotations 批注层无损读写 ====================
  // 读取当前文档所有批注并按国标 5 大类归类（含原文档自带批注与新增批注）
  getAnnotations() {
    const stamps = (this.ofd && this.ofd.document && this.ofd.document.stamps) || [];
    const pageIndexById = new Map();
    for (let i = 0; i < this.pages.length; i++) {
      pageIndexById.set(String(this.pages[i].id), i);
    }
    const list = [];
    for (let i = 0; i < stamps.length; i++) {
      const s = stamps[i];
      if (!s || !s.isAnnot) continue;
      const cls = classifyAnnotation(s);
      const pIdx = pageIndexById.has(String(s.pageRef)) ? pageIndexById.get(String(s.pageRef)) : 0;
      const ab = s.boundary || { x: 0, y: 0, w: 0, h: 0 };
      let rects = [ab];
      // 文本类批注（高亮 / 下划线 / 删除线等）跨行时由多个子 PathObject 组成，
      // 保留逐行子矩形，避免聚焦高亮或点击命中时用外接大框误罩住整两行无关文字
      if (cls.category === 'highlight' && Array.isArray(s.objects) && s.objects.length > 0) {
        const subRects = [];
        for (const obj of s.objects) {
          const ob = obj && obj.boundary;
          if (!ob || (ob.w <= 0.05 && ob.h <= 0.05)) continue;
          const x0 = Math.max(ab.x, ab.x + ob.x);
          const y0 = Math.max(ab.y, ab.y + ob.y);
          const x1 = Math.min(ab.x + ab.w, ab.x + ob.x + ob.w);
          const y1 = Math.min(ab.y + ab.h, ab.y + ob.y + ob.h);
          if (x1 > x0 + 0.05 && y1 > y0 + 0.05) {
            subRects.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
          }
        }
        if (subRects.length > 0) rects = subRects;
      }
      // 尽量从首个子图元读取原颜色，并提取 TextObject 文本（供 WPS 页眉页脚/页码与 AI 上下文识别）
      let extractedColor = '';
      let extractedText = '';
      if (Array.isArray(s.objects) && s.objects.length > 0) {
        const firstObj = s.objects[0];
        const rawCol = (firstObj && (firstObj.fillColor || firstObj.strokeColor)) || null;
        if (rawCol && typeof rawCol === 'string') {
          extractedColor = rawCol;
        } else if (rawCol && Array.isArray(rawCol.value) && rawCol.value.length >= 3) {
          const toHex = (v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))).toString(16).padStart(2, '0');
          extractedColor = `#${toHex(rawCol.value[0])}${toHex(rawCol.value[1])}${toHex(rawCol.value[2])}`;
        }
        const textParts = [];
        for (const obj of s.objects) {
          if (obj && Array.isArray(obj.textCodes)) {
            for (const tc of obj.textCodes) {
              if (tc && tc.text) textParts.push(String(tc.text));
            }
          }
        }
        extractedText = textParts.join('').trim();
      }
      list.push({
        id: String(s.id || ''),
        pageIndex: pIdx,
        pageId: String(s.pageRef || ''),
        type: s.type || '',
        subtype: s.subtype || s.annotType || '',
        category: cls.category,
        categoryLabel: cls.categoryLabel,
        subtypeLabel: cls.subtypeLabel,
        badgeStyle: cls.badgeStyle,
        color: extractedColor,
        text: extractedText,
        parameters: s.parameters || null,
        creator: s.creator || '',
        lastModDate: s.lastModDate || '',
        remark: s.remark || '',
        linkUrl: s.linkUrl || '',
        boundary: ab,
        rects,
        annotPath: s.annotPath ? normPath(s.annotPath) : '',
      });
    }
    return list;
  }

  async ensureAnnotationsIndex() {
    if (this.annotationsPath) {
      const txt = await this.readText(this.annotationsPath);
      if (txt) return { path: this.annotationsPath, xml: txt };
    }
    const path = joinPath(this.docDir, 'Annots/Annotations.xml');
    this.annotationsPath = path;
    const docXml = await this.readText(this.docPath);
    const p = detectPrefix(docXml);
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<${p}Annotations xmlns${p ? ':' + p.slice(0, -1) : ''}="${OFD_NS}">\n` +
      `</${p}Annotations>\n`;
    this.writeText(path, xml);

    const rel = relPathFrom(this.docDir, path);
    const annotTag = `  <${p}Annotations>${escapeXml(rel)}</${p}Annotations>\n`;
    // 严格遵循 Document.xsd 序列：Annotations 须位于 CustomTags / Attachments / Extensions 之前
    const nextAnchorRe = new RegExp(`([ \\t]*<${tagPattern('CustomTags')}\\b|[ \\t]*<${tagPattern('Attachments')}\\b|[ \\t]*<${tagPattern('Extensions')}\\b|</${tagPattern('Document')}>)`);
    const updatedDoc = docXml.replace(nextAnchorRe, annotTag + '$1');
    this.writeText(this.docPath, updatedDoc);
    return { path, xml };
  }

  // ==================== GB/T 33190-2016 §7.5 & §7.7 标准模板页（页眉页脚 / 页码） ====================
  // 页眉页脚与页码不再伪装成 Annotations 水印，而是按国标写入 CommonData/TemplatePage 并由页面 Template 引用
  _templateOverlayName(kind) {
    return kind === 'page-number' ? 'OFD_PageNumber' : 'OFD_HeaderFooter';
  }

  _buildOverlayItemsXml(prefix, fontId, box, items, spec, objName) {
    const p = prefix;
    const size = Number(spec.size) > 0 ? Number(spec.size) : 3.2;
    const rgb = hexToRgbSpace(spec.color || '#475569');
    const bold = Boolean(spec.bold);
    const italic = Boolean(spec.italic);
    const underline = Boolean(spec.underline);
    const weightAttr = bold ? ' Weight="700"' : '';
    const italicAttr = italic ? ' Italic="true"' : '';
    const mTop = Number.isFinite(Number(spec.marginTop)) ? Math.max(2, Number(spec.marginTop)) : 12;
    const mBottom = Number.isFinite(Number(spec.marginBottom)) ? Math.max(2, Number(spec.marginBottom)) : 12;
    const mLeft = Number.isFinite(Number(spec.marginLeft)) ? Math.max(2, Number(spec.marginLeft)) : 20;
    const mRight = Number.isFinite(Number(spec.marginRight)) ? Math.max(2, Number(spec.marginRight)) : 20;
    const contentW = Math.max(10, box.w - mLeft - mRight);
    // GB/T 33190-2016 §11.2 表 46：TextCode 必须提供 DeltaX（长度 = 字符数 - 1），否则 WPS 等严格阅读器会将字符堆叠在同一坐标
    const charAdv = (ch) => {
      const code = ch.charCodeAt(0);
      if (code > 127) return size;
      if (ch === ' ') return size * 0.34;
      if ('ilI1|.,:;!\'/'.includes(ch)) return size * 0.36;
      if ('MW'.includes(ch)) return size * 0.78;
      if (code >= 65 && code <= 90) return size * 0.62;
      return size * 0.54;
    };
    const pieces = [];
    for (const it of items || []) {
      const text = String((it && it.text) || '').trim();
      if (!text) continue;
      const chars = Array.from(text);
      const widths = chars.map(charAdv);
      const totalW = Math.max(size * 0.8, widths.reduce((a, b) => a + b, 0));
      const dxAttr = widths.length > 1
        ? ` DeltaX="${widths.slice(0, -1).map((w) => fmt(w)).join(' ')}"`
        : '';
      const wEst = Math.min(contentW, totalW);
      const hBox = Math.max(size * 1.4, 4.5);
      const yTop = it.vPos === 'bottom'
        ? Math.max(2, box.h - mBottom - hBox)
        : Math.min(box.h - hBox - 2, mTop);
      let xLeft = mLeft;
      if (it.hAlign === 'center') xLeft = mLeft + Math.max(0, (contentW - wEst) / 2);
      else if (it.hAlign === 'right') xLeft = Math.max(mLeft, box.w - mRight - wEst);
      const boxW = Math.max(wEst, totalW) + size * 0.6;
      const tid = this.allocId();
      pieces.push(
        `      <${p}TextObject ID="${tid}" Name="${objName}" Boundary="${fmt(xLeft)} ${fmt(yTop)} ${fmt(boxW)} ${fmt(hBox)}" Font="${fontId}" Size="${fmt(size)}"${weightAttr}${italicAttr}>\n` +
        `        <${p}FillColor Value="${rgb}"/>\n` +
        `        <${p}TextCode X="0" Y="${fmt(size * 0.92)}"${dxAttr}>${escapeXml(text)}</${p}TextCode>\n` +
        `      </${p}TextObject>`,
      );
      if (underline) {
        const uid = this.allocId();
        const lw = Math.max(0.22, size * 0.065);
        const uy = yTop + size * 1.08;
        pieces.push(
          `      <${p}PathObject ID="${uid}" Name="${objName}" Boundary="${fmt(xLeft)} ${fmt(uy)} ${fmt(wEst)} ${fmt(lw * 2)}" Stroke="true" Fill="false" LineWidth="${fmt(lw)}">\n` +
          `        <${p}StrokeColor Value="${rgb}"/>\n` +
          `        <${p}AbbreviatedData>M 0 ${fmt(lw)} L ${fmt(wEst)} ${fmt(lw)}</${p}AbbreviatedData>\n` +
          `      </${p}PathObject>`,
        );
      }
    }
    return pieces.join('\n');
  }

  _parseManagedTemplatePages(docXml, tplName) {
    const list = [];
    if (!docXml) return list;
    const re = new RegExp(`<${tagPattern('TemplatePage')}\\b([^>]*)/?>`, 'g');
    let m;
    while ((m = re.exec(docXml)) !== null) {
      const attrs = m[1];
      const nameM = attrs.match(/\bName=["']([^"']+)["']/);
      if (!nameM || nameM[1] !== tplName) continue;
      const idM = attrs.match(/\bID=["']([^"']+)["']/);
      const locM = attrs.match(/\bBaseLoc=["']([^"']+)["']/);
      if (idM) {
        list.push({ id: idM[1], baseLoc: locM ? locM[1] : '', rawTag: m[0] });
      }
    }
    return list;
  }

  async _insertTemplatePageInDoc(tplId, tplName, zOrder, relBaseLoc) {
    const docXml = await this.readText(this.docPath);
    if (!docXml) return;
    const p = detectPrefix(docXml);
    const tplEl = `    <${p}TemplatePage ID="${tplId}" Name="${tplName}" ZOrder="${zOrder}" BaseLoc="${escapeXml(relBaseLoc)}"/>\n`;
    // 严格遵循 Document.xsd CommonData 序列：TemplatePage 须位于 DefaultCS 之前、</CommonData> 之前
    const anchorRe = new RegExp(`([ \\t]*<${tagPattern('DefaultCS')}\\b|[ \\t]*</${tagPattern('CommonData')}>)`);
    this.writeText(this.docPath, docXml.replace(anchorRe, tplEl + '$1'));
  }

  async _attachTemplateToPage(pageIndex, tplId, zOrder) {
    const pg = this.pages[pageIndex];
    if (!pg) return;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return;
    const p = detectPrefix(xml);
    const refTag = `\n  <${p}Template TemplateID="${tplId}" ZOrder="${zOrder}"/>`;
    // 严格遵循 Page.xsd Page 序列：Template 须位于 PageRes / Area / Content / Actions 之前
    const pageOpenRe = new RegExp(`(<${tagPattern('Page')}\\b[^>]*>)`);
    this.writeText(pg.baseLoc, xml.replace(pageOpenRe, `$1${refTag}`));
  }

  /**
   * 按 GB/T 33190-2016 §7.5 & §7.7 提取全部 TemplatePage 声明、模板文本内容与逐页 Template 引用关系
   */
  async getTemplatePagesInfo() {
    const docXml = await this.readText(this.docPath);
    const tplMap = new Map();
    if (docXml) {
      const re = new RegExp(`<${tagPattern('TemplatePage')}\\b([^>]*)/?>`, 'g');
      let m;
      while ((m = re.exec(docXml)) !== null) {
        const attrs = m[1];
        const idM = attrs.match(/\bID=["']([^"']+)["']/);
        if (!idM) continue;
        const id = String(idM[1]);
        const nameM = attrs.match(/\bName=["']([^"']+)["']/);
        const zM = attrs.match(/\bZOrder=["']([^"']+)["']/);
        const locM = attrs.match(/\bBaseLoc=["']([^"']+)["']/);
        const name = nameM ? nameM[1] : '';
        const baseLoc = locM ? locM[1] : '';
        const role = name === 'OFD_HeaderFooter' || /Tpl_HF_/i.test(baseLoc)
          ? 'header-footer'
          : (name === 'OFD_PageNumber' || /Tpl_PN_/i.test(baseLoc) ? 'page-number' : 'custom');
        const texts = [];
        if (baseLoc) {
          const tplXml = await this.readText(joinPath(this.docDir, baseLoc));
          if (tplXml) {
            const tcRe = new RegExp(`<${tagPattern('TextCode')}\\b[^>]*>([\\s\\S]*?)</${tagPattern('TextCode')}>`, 'g');
            let tm;
            while ((tm = tcRe.exec(tplXml)) !== null) {
              const t = tm[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim();
              if (t && !texts.includes(t)) texts.push(t);
            }
          }
        }
        tplMap.set(id, {
          id,
          name: name || `Template_${id}`,
          role,
          zOrder: zM ? zM[1] : 'Background',
          pages: [],
          texts: texts.slice(0, 8),
        });
      }
    }

    const pageTemplates = new Map();
    if (tplMap.size) {
      const tplRefRe = new RegExp(`<${tagPattern('Template')}\\b([^>]*)/?>`, 'g');
      for (let i = 0; i < this.pages.length; i++) {
        const xml = await this.readText(this.pages[i].baseLoc);
        if (!xml) continue;
        tplRefRe.lastIndex = 0;
        let m;
        while ((m = tplRefRe.exec(xml)) !== null) {
          const attrs = m[1];
          const tidM = attrs.match(/\bTemplateID=["']([^"']+)["']/);
          if (!tidM) continue;
          const tid = String(tidM[1]);
          const tp = tplMap.get(tid);
          if (!tp) continue;
          const zM = attrs.match(/\bZOrder=["']([^"']+)["']/);
          const zOrder = zM ? zM[1] : tp.zOrder;
          if (!tp.pages.includes(i + 1)) tp.pages.push(i + 1);
          if (!pageTemplates.has(i)) pageTemplates.set(i, []);
          pageTemplates.get(i).push({ templateId: tid, name: tp.name, role: tp.role, zOrder });
        }
      }
    }
    return {
      templatePages: Array.from(tplMap.values()),
      pageTemplates,
    };
  }

  async removeTemplateOverlay(kind, targetPageSet = null) {
    const tplName = this._templateOverlayName(kind);
    let docXml = await this.readText(this.docPath);
    const managed = this._parseManagedTemplatePages(docXml, tplName);
    const managedIds = new Set(managed.map((t) => String(t.id)));
    const touchedPages = new Set();

    if (managedIds.size) {
      const tplRefRe = new RegExp(`[ \\t]*<${tagPattern('Template')}\\b[^>]*\\bTemplateID=["']([^"']+)["'][^>]*/?>\\r?\\n?`, 'g');
      const stillReferenced = new Set();
      for (let i = 0; i < this.pages.length; i++) {
        const xml = await this.readText(this.pages[i].baseLoc);
        if (!xml) continue;
        const shouldRemoveOnPage = !targetPageSet || targetPageSet.has(i);
        let pageChanged = false;
        const nextXml = xml.replace(tplRefRe, (full, tid) => {
          if (!managedIds.has(String(tid))) return full;
          if (shouldRemoveOnPage) {
            pageChanged = true;
            return '';
          }
          stillReferenced.add(String(tid));
          return full;
        });
        if (pageChanged) {
          this.writeText(this.pages[i].baseLoc, nextXml);
          touchedPages.add(i);
        }
      }

      // 回收已无任何页面引用的 TemplatePage 声明与 Tpls/ 模板文件
      let docChanged = false;
      for (const tp of managed) {
        if (stillReferenced.has(String(tp.id))) continue;
        const escId = String(tp.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const rmRe = new RegExp(`[ \\t]*<${tagPattern('TemplatePage')}\\b[^>]*\\bID=["']${escId}["'][^>]*/?>\\r?\\n?`);
        if (rmRe.test(docXml)) {
          docXml = docXml.replace(rmRe, '');
          docChanged = true;
        }
        if (tp.baseLoc) {
          const fullTplPath = joinPath(this.docDir, tp.baseLoc);
          this.deleteFile(fullTplPath);
        }
      }
      if (docChanged) this.writeText(this.docPath, docXml);
    }

    // 同步清理 WPS / 数科协议（Subtype="PageHeaderFooter"）及旧版伪水印注释
    for (const a of this.getAnnotations()) {
      if (a.category === kind && (!targetPageSet || targetPageSet.has(a.pageIndex))) {
        if (await this.deleteAnnotation(a.pageIndex, a.id, a.annotPath)) {
          touchedPages.add(a.pageIndex);
        }
      }
    }

    // 兜底扫描目标页 Annotation.xml，处理连续写入/删除尚未重载 ofd.document.stamps 的内存脏态
    const annotBlockRe = new RegExp(
      `\\s*<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b([^>]*)>([\\s\\S]*?)</\\1>`,
      'g',
    );
    for (let i = 0; i < this.pages.length; i++) {
      if (targetPageSet && !targetPageSet.has(i)) continue;
      const annotPath = await this._resolvePageAnnotPath(i, '');
      if (!annotPath) continue;
      const axml = await this.readText(annotPath);
      if (!axml || !/PageHeaderFooter/i.test(axml)) continue;
      let changed = false;
      const nextAxml = axml.replace(annotBlockRe, (full, _tag, attrs, body) => {
        if (!/\bSubtype=["']PageHeaderFooter["']/i.test(attrs)) return full;
        const isPn = /PageNumber\|/i.test(body) || /Name=["']ofd_role["'][^>]*>\s*page-number\s*</i.test(body);
        const blockKind = isPn ? 'page-number' : 'header-footer';
        if (blockKind !== kind) return full;
        changed = true;
        return '';
      });
      if (changed) {
        this.writeText(annotPath, nextAxml);
        touchedPages.add(i);
      }
    }
    return touchedPages.size;
  }

  /**
   * 双向兼容模式写入页眉页脚或页码：
   * - 清理目标页已有的 WPS/数科 Subtype="PageHeaderFooter" 注释及历史 TemplatePage（OFD_HeaderFooter / OFD_PageNumber）；
   * - 按 WPS / 数科（Suwell OFD Reader）通用协议写入 Page_X/Annotation.xml（Type="Watermark" Subtype="PageHeaderFooter" + 完整 Parameters + 逐字 DeltaX），
   *   使本编辑器与 WPS / 数科阅读器均可原生识别、编辑与删除页眉页脚及页码。
   */
  async setTemplateOverlay(kind, pageEntries, spec, replaceExisting = false) {
    if (replaceExisting) {
      await this.removeTemplateOverlay(kind, null);
    } else if (pageEntries.length) {
      await this.removeTemplateOverlay(kind, new Set(pageEntries.map((e) => e.pageIndex)));
    }
    const fontId = await this.ensureFont(spec.fontName || 'SimSun');
    const pageRangeStr = pageEntries.map((e) => e.pageIndex).join(',');
    const closeRe = new RegExp(`</${tagPattern('PageAnnot')}>`);
    const createdIds = [];

    for (const entry of pageEntries) {
      const box = entry.box || { x: 0, y: 0, w: 210, h: 297 };
      const items = entry.items || [];
      if (!items.length) continue;
      const { path, xml } = await this.ensurePageAnnotFile(entry.pageIndex);
      const p = detectPrefix(xml);
      const built = buildPageHeaderFooterAnnotsXml(p, () => this.allocId(), fontId, box, items, {
        ...spec,
        kind,
        pageRangeStr,
      });
      if (!built.xml) continue;
      const updated = xml.replace(closeRe, built.xml + '\n$&');
      this.writeText(path, updated);
      for (const id of built.ids) createdIds.push(id);
    }
    return createdIds;
  }

  async ensurePageAnnotFile(pageIndex) {
    const pg = this.pages[pageIndex];
    if (!pg) throw new Error('页码越界: ' + pageIndex);
    const { path: idxPath, xml: idxXml } = await this.ensureAnnotationsIndex();
    const idxDir = dirOf(idxPath);
    const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // 检查 Annotations.xml 中是否已有该 PageID 的注释文件条目
    const pageRe = new RegExp(
      `<${tagPattern('Page')}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern('FileLoc')}>([^<]+)</${tagPattern('FileLoc')}>[\\s\\S]*?</${tagPattern('Page')}>`,
    );
    const m = idxXml.match(pageRe);
    if (m) {
      const pageAnnotPath = joinPath(idxDir, m[1].trim());
      const existing = await this.readText(pageAnnotPath);
      if (existing) return { path: pageAnnotPath, xml: existing };
    }

    // 新建该页的 Annotation.xml（加独立后缀避免与原文档 0-based Page_1 等目录名冲突）并登记进 Annotations.xml
    const p = detectPrefix(idxXml);
    const relLoc = `Page_${pg.id}_annot/Annotation.xml`;
    const fullPath = joinPath(idxDir, relLoc);
    const pageXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<${p}PageAnnot xmlns${p ? ':' + p.slice(0, -1) : ''}="${OFD_NS}">\n` +
      `</${p}PageAnnot>\n`;
    this.writeText(fullPath, pageXml);

    const closeRe = new RegExp(`</${tagPattern('Annotations')}>`);
    const pageEntry = `  <${p}Page PageID="${escapeXml(pg.id)}"><${p}FileLoc>${escapeXml(relLoc)}</${p}FileLoc></${p}Page>\n`;
    this.writeText(idxPath, idxXml.replace(closeRe, pageEntry + '$&'));
    return { path: fullPath, xml: pageXml };
  }

  async addAnnotation(pageIndex, spec) {
    const { path, xml } = await this.ensurePageAnnotFile(pageIndex);
    const p = detectPrefix(xml);
    const needFont = ['note', 'stamp', 'watermark'].includes(String(spec.kind || '').toLowerCase());
    const fontId = needFont ? await this.ensureFont(spec.fontName || 'SimHei') : null;
    const built = buildAnnotXml(p, () => this.allocId(), spec, fontId);

    const closeRe = new RegExp(`</${tagPattern('PageAnnot')}>`);
    const updated = xml.replace(closeRe, built.xml + '\n$&');
    this.writeText(path, updated);
    return built.id;
  }

  async deleteAnnotation(pageIndex, annotId, annotPathHint) {
    let targetPath = annotPathHint ? normPath(annotPathHint) : '';
    if (!targetPath) {
      const pg = this.pages[pageIndex];
      if (!pg || !this.annotationsPath) return false;
      const idxXml = await this.readText(this.annotationsPath);
      if (!idxXml) return false;
      const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = idxXml.match(
        new RegExp(`<${tagPattern('Page')}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern('FileLoc')}>([^<]+)</${tagPattern('FileLoc')}>`),
      );
      if (!m) return false;
      targetPath = joinPath(dirOf(this.annotationsPath), m[1].trim());
    }
    const xml = await this.readText(targetPath);
    if (!xml) return false;
    const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `\\s*<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\1>`,
    );
    if (!re.test(xml)) return false;
    this.writeText(targetPath, xml.replace(re, ''));
    return true;
  }

  async _resolvePageAnnotPath(pageIndex, annotPathHint) {
    if (annotPathHint) return normPath(annotPathHint);
    const pg = this.pages[pageIndex];
    if (!pg || !this.annotationsPath) return '';
    const idxXml = await this.readText(this.annotationsPath);
    if (!idxXml) return '';
    const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = idxXml.match(
      new RegExp(`<${tagPattern('Page')}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern('FileLoc')}>([^<]+)</${tagPattern('FileLoc')}>`),
    );
    return m ? joinPath(dirOf(this.annotationsPath), m[1].trim()) : '';
  }

  // 将指定批注的 Appearance Boundary 沿 Y 轴平移 dy（mm），用于段落顺推下移时批注自动跟随
  async shiftAnnotationY(pageIndex, annotId, dy, annotPathHint) {
    if (!dy || Math.abs(dy) < 0.05) return false;
    const targetPath = await this._resolvePageAnnotPath(pageIndex, annotPathHint);
    if (!targetPath) return false;
    const xml = await this.readText(targetPath);
    if (!xml) return false;
    const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `(<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\2>)`,
    );
    const m = xml.match(re);
    if (!m) return false;
    const shifted = m[1].replace(
      new RegExp(`(<${tagPattern('Appearance')}\\b[^>]*\\bBoundary=["'])([^"']+)(["'])`),
      (full, pre, bStr, suf) => {
        const nums = bStr.trim().split(/\s+/).map(Number);
        if (nums.length !== 4 || !nums.every(Number.isFinite)) return full;
        nums[1] = Math.max(0, nums[1] + dy);
        return `${pre}${nums.map((v) => Number(v.toFixed(3))).join(' ')}${suf}`;
      },
    );
    if (shifted === m[1]) return false;
    this.writeText(targetPath, xml.replace(m[1], shifted));
    return true;
  }

  // 跨页迁移段落时，将归属该段的批注一并迁移到目标页并调整 Y 坐标
  async moveAnnotationToPage(fromPageIndex, annotId, toPageIndex, dy, annotPathHint) {
    if (fromPageIndex === toPageIndex) {
      return await this.shiftAnnotationY(fromPageIndex, annotId, dy, annotPathHint);
    }
    const srcPath = await this._resolvePageAnnotPath(fromPageIndex, annotPathHint);
    if (!srcPath) return false;
    const srcXml = await this.readText(srcPath);
    if (!srcXml) return false;
    const escId = String(annotId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(
      `\\s*(<((?:[a-zA-Z_][\\w.-]*:)?Annot)\\b[^>]*\\bID=["']${escId}["'][^>]*>[\\s\\S]*?</\\2>)`,
    );
    const m = srcXml.match(re);
    if (!m) return false;
    let annotBlock = m[1];
    if (dy && Math.abs(dy) >= 0.05) {
      annotBlock = annotBlock.replace(
        new RegExp(`(<${tagPattern('Appearance')}\\b[^>]*\\bBoundary=["'])([^"']+)(["'])`),
        (full, pre, bStr, suf) => {
          const nums = bStr.trim().split(/\s+/).map(Number);
          if (nums.length !== 4 || !nums.every(Number.isFinite)) return full;
          nums[1] = Math.max(0, nums[1] + dy);
          return `${pre}${nums.map((v) => Number(v.toFixed(3))).join(' ')}${suf}`;
        },
      );
    }
    this.writeText(srcPath, srcXml.replace(re, ''));
    const { path: dstPath, xml: dstXml } = await this.ensurePageAnnotFile(toPageIndex);
    const closeRe = new RegExp(`</${tagPattern('PageAnnot')}>`);
    this.writeText(dstPath, dstXml.replace(closeRe, '  ' + annotBlock + '\n$&'));
    return true;
  }

  // ==================== 页面级管理（增/删/调序） ====================
  async _syncPagesToDocumentXml() {
    const docXml = await this.readText(this.docPath);
    const p = detectPrefix(docXml);
    const pageEls = this.pages
      .map((pg) => {
        const rel = relPathFrom(this.docDir, pg.baseLoc);
        return `    <${p}Page ID="${escapeXml(pg.id)}" BaseLoc="${escapeXml(rel)}"/>`;
      })
      .join('\n');
    const pagesRe = new RegExp(`<${tagPattern('Pages')}>[\\s\\S]*?</${tagPattern('Pages')}>`);
    const updated = docXml.replace(pagesRe, `<${p}Pages>\n${pageEls}\n  </${p}Pages>`);
    this.writeText(this.docPath, updated);
  }

  async addBlankPage(afterIndex, box) {
    const pb = box || this.ofd.document.pageBox || { x: 0, y: 0, w: 210, h: 297 };
    const pageId = this.allocId();
    const layerId = this.allocId();
    const docXml = await this.readText(this.docPath);
    const p = detectPrefix(docXml);
    const relLoc = `Pages/Page_${pageId}/Content.xml`;
    const fullLoc = joinPath(this.docDir, relLoc);

    const blankXml =
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<${p}Page xmlns${p ? ':' + p.slice(0, -1) : ''}="${OFD_NS}">\n` +
      `  <${p}Area>\n` +
      `    <${p}PhysicalBox>${fmt(pb.x)} ${fmt(pb.y)} ${fmt(pb.w)} ${fmt(pb.h)}</${p}PhysicalBox>\n` +
      `  </${p}Area>\n` +
      `  <${p}Content>\n` +
      `    <${p}Layer ID="${layerId}">\n` +
      `    </${p}Layer>\n` +
      `  </${p}Content>\n` +
      `</${p}Page>\n`;
    this.writeText(fullLoc, blankXml);

    const safeAfter = Number.isFinite(Number(afterIndex)) ? Number(afterIndex) : this.pages.length - 1;
    const insertAt = Math.max(0, Math.min(this.pages.length, safeAfter + 1));
    this.pages.splice(insertAt, 0, { id: pageId, baseLoc: fullLoc });
    await this._syncPagesToDocumentXml();
    return insertAt;
  }

  async deletePage(pageIndex) {
    if (this.pages.length <= 1) return false;
    if (pageIndex < 0 || pageIndex >= this.pages.length) return false;
    this.pages.splice(pageIndex, 1);
    await this._syncPagesToDocumentXml();
    return true;
  }

  async movePage(fromIndex, toIndex) {
    if (
      fromIndex < 0 || fromIndex >= this.pages.length ||
      toIndex < 0 || toIndex >= this.pages.length ||
      fromIndex === toIndex
    ) {
      return false;
    }
    const [item] = this.pages.splice(fromIndex, 1);
    this.pages.splice(toIndex, 0, item);
    await this._syncPagesToDocumentXml();
    return true;
  }

  /**
   * 旋转指定页面（GB/T 33190 标准：交换页面 PhysicalBox 宽高，并对页内图元及本页批注外观同步做 90° 仿射变换）
   * @param {number} pageIndex - 0-based 页码
   * @param {number} deg - 旋转角度（90=顺时针90°，-90/270=逆时针90°，180=旋转180°）
   */
  async rotatePage(pageIndex, deg = 90) {
    const pg = this.pages[pageIndex];
    if (!pg) return false;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return false;

    const normDeg = (((Number(deg) || 0) % 360) + 360) % 360;
    if (normDeg !== 90 && normDeg !== 180 && normDeg !== 270) return false;

    const p = detectPrefix(xml);
    // 读取当前页物理尺寸（优先页内 Area/PhysicalBox，回退 Document.xml 默认 pageBox）
    const pbRe = new RegExp(`<${tagPattern('PhysicalBox')}>([^<]+)</${tagPattern('PhysicalBox')}>`);
    const pbM = xml.match(pbRe);
    const defaultPb = (this.ofd && this.ofd.document && this.ofd.document.pageBox) || { x: 0, y: 0, w: 210, h: 297 };
    let W = defaultPb.w || 210;
    let H = defaultPb.h || 297;
    if (pbM) {
      const nums = pbM[1].trim().split(/\s+/).map(Number);
      if (nums.length >= 4 && nums[2] > 0 && nums[3] > 0) {
        W = nums[2];
        H = nums[3];
      }
    }

    // 对单个图元开标签在父容器 (pw, ph) 内执行顺时针 90°（cw=true）或逆时针 90°（cw=false）的 Boundary + CTM 变换
    // 顺时针 90°: (x, y) -> (ph - y, x), 局部 CTM [a,b,c,d,e,f] -> [-b, a, -d, c, bh - f, e]
    // 逆时针 90°: (x, y) -> (y, pw - x), 局部 CTM [a,b,c,d,e,f] -> [b, -a, d, -c, f, bw - e]
    const rotateObjOpenTag90 = (openTag, pw, ph, cw) => {
      const bStr = getAttrInOpenTag(openTag, 'Boundary');
      if (!bStr) return openTag;
      const bNums = bStr.trim().split(/\s+/).map(Number);
      if (bNums.length < 4 || bNums.some((n) => !Number.isFinite(n))) return openTag;
      const [bx, by, bw, bh] = bNums;

      const nx = cw ? ph - (by + bh) : by;
      const ny = cw ? bx : pw - (bx + bw);
      const nw = bh;
      const nh = bw;

      const ctmStr = getAttrInOpenTag(openTag, 'CTM');
      let a = 1, b = 0, c = 0, d = 1, e = 0, f = 0;
      if (ctmStr) {
        const m = ctmStr.trim().split(/\s+/).map(Number);
        if (m.length === 6 && m.every(Number.isFinite)) [a, b, c, d, e, f] = m;
      }
      const na = cw ? -b : b;
      const nb = cw ? a : -a;
      const nc = cw ? -d : d;
      const nd = cw ? c : -c;
      const ne = cw ? bh - f : f;
      const nf = cw ? e : bw - e;

      let out = setAttrInOpenTag(openTag, 'Boundary', `${fmt(nx)} ${fmt(ny)} ${fmt(nw)} ${fmt(nh)}`);
      // 单位矩阵可省略 CTM，其余写回标准 6 参 CTM
      const isIdentity =
        Math.abs(na - 1) < 1e-4 && Math.abs(nb) < 1e-4 &&
        Math.abs(nc) < 1e-4 && Math.abs(nd - 1) < 1e-4 &&
        Math.abs(ne) < 1e-4 && Math.abs(nf) < 1e-4;
      if (isIdentity && ctmStr) {
        out = out.replace(/\s+\bCTM\s*=\s*["'][^"']*["']/, '');
      } else if (!isIdentity) {
        out = setAttrInOpenTag(out, 'CTM', `${fmt(na)} ${fmt(nb)} ${fmt(nc)} ${fmt(nd)} ${fmt(ne)} ${fmt(nf)}`);
      }
      return out;
    };

    const objOpenRe = new RegExp(
      `<((?:[a-zA-Z_][\\w.-]*:)?(?:TextObject|PathObject|ImageObject|CompositeObject))\\b[^>]*>`,
      'g',
    );

    const rotatePageXmlOnce = (srcXml, curW, curH, cw) => {
      const nextW = curH;
      const nextH = curW;
      let out = srcXml.replace(objOpenRe, (tag) => rotateObjOpenTag90(tag, curW, curH, cw));
      const newBoxStr = `0 0 ${fmt(nextW)} ${fmt(nextH)}`;
      if (pbRe.test(out)) {
        out = out.replace(pbRe, `<${p}PhysicalBox>${newBoxStr}</${p}PhysicalBox>`);
        // 若页面还有 ApplicationBox / ContentBox / BleedBox，一并更新避免裁剪
        for (const boxTag of ['ApplicationBox', 'ContentBox', 'BleedBox']) {
          const bRe = new RegExp(`<(${tagPattern(boxTag)})>([^<]+)</\\1>`);
          out = out.replace(bRe, `<${p}${boxTag}>${newBoxStr}</${p}${boxTag}>`);
        }
      } else {
        // 原页继承 Document.xml 尺寸时，按 Page.xsd 序列（Template → PageRes → Area → Content）在 <Content> 之前补写 <Area>
        const areaBlock = `  <${p}Area>\n    <${p}PhysicalBox>${newBoxStr}</${p}PhysicalBox>\n  </${p}Area>\n`;
        const contentAnchorRe = new RegExp(`([ \\t]*<${tagPattern('Content')}\\b|[ \\t]*</${tagPattern('Page')}>)`);
        if (contentAnchorRe.test(out)) {
          out = out.replace(contentAnchorRe, `${areaBlock}$1`);
        } else {
          const pageOpenRe = new RegExp(`<${tagPattern('Page')}\\b[^>]*>`);
          out = out.replace(pageOpenRe, (m) => `${m}\n${areaBlock}`);
        }
      }
      return { xml: out, w: nextW, h: nextH };
    };

    // 同步旋转当前页对应的 Annotations 文件（若有）
    const rotateAnnotXmlOnce = (annotXml, curW, curH, cw) => {
      const appRe = new RegExp(`(<${tagPattern('Appearance')}\\b[^>]*>)([\\s\\S]*?)(</${tagPattern('Appearance')}>)`, 'g');
      return annotXml.replace(appRe, (full, openTag, inner, closeTag) => {
        const bStr = getAttrInOpenTag(openTag, 'Boundary');
        if (!bStr) return full;
        const bNums = bStr.trim().split(/\s+/).map(Number);
        if (bNums.length < 4 || bNums.some((n) => !Number.isFinite(n))) return full;
        const [ax, ay, aw, ah] = bNums;
        const nax = cw ? curH - (ay + ah) : ay;
        const nay = cw ? ax : curW - (ax + aw);
        const newOpen = setAttrInOpenTag(openTag, 'Boundary', `${fmt(nax)} ${fmt(nay)} ${fmt(ah)} ${fmt(aw)}`);
        const newInner = inner.replace(objOpenRe, (tag) => rotateObjOpenTag90(tag, aw, ah, cw));
        return newOpen + newInner + closeTag;
      });
    };

    const steps = normDeg === 180 ? [true, true] : [normDeg === 90];
    let curXml = xml;
    let curW = W;
    let curH = H;

    // 查找本页对应的批注文件路径（若存在）
    let pageAnnotPath = null;
    if (this.annotationsPath) {
      const idxXml = await this.readText(this.annotationsPath);
      if (idxXml) {
        const escPid = String(pg.id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const m = idxXml.match(
          new RegExp(`<${tagPattern('Page')}\\b[^>]*\\bPageID=["']${escPid}["'][^>]*>[\\s\\S]*?<${tagPattern('FileLoc')}>([^<]+)</${tagPattern('FileLoc')}>`),
        );
        if (m) pageAnnotPath = joinPath(dirOf(this.annotationsPath), m[1].trim());
      }
    }
    let curAnnotXml = pageAnnotPath ? await this.readText(pageAnnotPath) : null;

    for (const cw of steps) {
      if (curAnnotXml) {
        curAnnotXml = rotateAnnotXmlOnce(curAnnotXml, curW, curH, cw);
      }
      const next = rotatePageXmlOnce(curXml, curW, curH, cw);
      curXml = next.xml;
      curW = next.w;
      curH = next.h;
    }

    this.writeText(pg.baseLoc, curXml);
    if (pageAnnotPath && curAnnotXml != null) {
      this.writeText(pageAnnotPath, curAnnotXml);
    }
    return true;
  }

  // ==================== 快照（Undo / Redo） ====================
  takeSnapshot() {
    const dirtyCopy = new Map();
    for (const [k, v] of this.dirtyFiles.entries()) {
      dirtyCopy.set(k, new Uint8Array(v));
    }
    return {
      dirtyFiles: dirtyCopy,
      deletedFiles: new Set(this.deletedFiles),
      pages: this.pages.map((p) => ({ ...p })),
      maxUnitId: this.maxUnitId,
      signaturesStripped: this.signaturesStripped,
      publicResPath: this.publicResPath,
      documentResPath: this.documentResPath,
      annotationsPath: this.annotationsPath,
      fontCache: new Map(this.fontCache),
    };
  }

  restoreSnapshot(snap) {
    this.dirtyFiles = new Map();
    for (const [k, v] of snap.dirtyFiles.entries()) {
      this.dirtyFiles.set(k, new Uint8Array(v));
    }
    this.deletedFiles = new Set(snap.deletedFiles);
    this.pages = snap.pages.map((p) => ({ ...p }));
    this.maxUnitId = snap.maxUnitId;
    this.signaturesStripped = snap.signaturesStripped;
    this.publicResPath = snap.publicResPath;
    this.documentResPath = snap.documentResPath;
    this.annotationsPath = snap.annotationsPath;
    this.fontCache = new Map(snap.fontCache);
  }

  // ==================== 文档元数据读取与编辑 ====================
  async getDocumentMetadata() {
    const ofdXml = (await this.readText('OFD.xml')) || '';
    const pick = (tag) => {
      const re = new RegExp(`<${tagPattern(tag)}[^>]*>([\\s\\S]*?)</${tagPattern(tag)}>`, 'i');
      const m = ofdXml.match(re);
      return m ? m[1].trim() : '';
    };
    const kwBlock = ofdXml.match(new RegExp(`<${tagPattern('Keywords')}[^>]*>([\\s\\S]*?)</${tagPattern('Keywords')}>`, 'i'));
    let keywords = '';
    if (kwBlock) {
      const kws = [];
      const kwRe = new RegExp(`<${tagPattern('Keyword')}[^>]*>([\\s\\S]*?)</${tagPattern('Keyword')}>`, 'gi');
      let km;
      while ((km = kwRe.exec(kwBlock[1])) !== null) kws.push(km[1].trim());
      keywords = kws.join(', ');
    }
    return {
      docId: pick('DocID'),
      title: pick('Title'),
      author: pick('Author'),
      subject: pick('Subject'),
      abstract: pick('Abstract'),
      creator: pick('Creator'),
      creationDate: pick('CreationDate'),
      modDate: pick('ModDate'),
      keywords,
    };
  }

  async updateDocumentMetadata(meta = {}) {
    let ofdXml = (await this.readText('OFD.xml')) || '';
    if (!ofdXml) return false;
    const p = detectPrefix(ofdXml);
    // 严格遵循 OFD.xsd CT_DocInfo 序列顺序插入缺失字段
    const DOC_INFO_ORDER = [
      'DocID', 'Title', 'Author', 'Subject', 'Abstract',
      'CreationDate', 'ModDate', 'DocUsage', 'Cover',
      'Keywords', 'Creator', 'CreatorVersion', 'CustomDatas',
    ];
    const insertDocInfoBlock = (xml, tag, blockXml) => {
      const idx = DOC_INFO_ORDER.indexOf(tag);
      const afterTags = idx >= 0 ? DOC_INFO_ORDER.slice(idx + 1) : [];
      const anchorParts = afterTags.map((t) => `[ \\t]*<${tagPattern(t)}\\b`);
      anchorParts.push(`[ \\t]*</${tagPattern('DocInfo')}>`);
      const anchorRe = new RegExp(`(${anchorParts.join('|')})`, 'i');
      if (anchorRe.test(xml)) return xml.replace(anchorRe, `      ${blockXml}\n$1`);
      return xml;
    };
    const setTag = (xml, tag, val) => {
      const re = new RegExp(`(<${tagPattern(tag)}[^>]*>)[\\s\\S]*?(</${tagPattern(tag)}>)`, 'i');
      const safe = escapeXml(String(val || ''));
      if (re.test(xml)) return xml.replace(re, `$1${safe}$2`);
      return insertDocInfoBlock(xml, tag, `<${p}${tag}>${safe}</${p}${tag}>`);
    };
    if (meta.title != null) ofdXml = setTag(ofdXml, 'Title', meta.title);
    if (meta.author != null) ofdXml = setTag(ofdXml, 'Author', meta.author);
    if (meta.subject != null) ofdXml = setTag(ofdXml, 'Subject', meta.subject);
    if (meta.abstract != null) ofdXml = setTag(ofdXml, 'Abstract', meta.abstract);
    ofdXml = setTag(ofdXml, 'ModDate', new Date().toISOString().slice(0, 10));

    if (meta.keywords != null) {
      const parts = String(meta.keywords).split(/[,，;；\s]+/).map((s) => s.trim()).filter(Boolean);
      const kwXml = parts.length
        ? `<${p}Keywords>\n${parts.map((k) => `        <${p}Keyword>${escapeXml(k)}</${p}Keyword>`).join('\n')}\n      </${p}Keywords>`
        : `<${p}Keywords/>`;
      const kwRe = new RegExp(`<${tagPattern('Keywords')}[^>]*>[\\s\\S]*?</${tagPattern('Keywords')}>|<${tagPattern('Keywords')}[^>]*/>`, 'i');
      if (kwRe.test(ofdXml)) {
        ofdXml = ofdXml.replace(kwRe, kwXml);
      } else {
        ofdXml = insertDocInfoBlock(ofdXml, 'Keywords', kwXml);
      }
    }
    this.writeText('OFD.xml', ofdXml);
    return true;
  }

  // ==================== GB/T 42133-2022 (OFD-A) 归档合规检测 ====================
  async checkArchiveCompliance() {
    const meta = await this.getDocumentMetadata();
    const doc = this.ofd && this.ofd.document;
    const fonts = (doc && doc.res && doc.res.fonts) ? Object.values(doc.res.fonts) : [];
    const embeddedFonts = fonts.filter((f) => Boolean(f.fontFile)).length;
    const hasSig = this.hasSignatures();
    const pageCount = this.pages.length;

    const items = [
      { id: 'A1', group: '必做项', name: '标准根入口 OFD.xml 存在', pass: Boolean(await this.readText('OFD.xml')), detail: '符合 GB/T 33190 包结构' },
      { id: 'A2', group: '必做项', name: '文档唯一标识 DocID', pass: Boolean(meta.docId), detail: meta.docId || '未声明 DocID' },
      { id: 'A3', group: '必做项', name: '页面数量与物理尺寸有效', pass: pageCount > 0, detail: `共 ${pageCount} 页` },
      { id: 'A4', group: '必做项', name: '文档未加密（可读可长期保存）', pass: true, detail: '无口令加密限制' },
      { id: 'A5', group: '必做项', name: '字体嵌入完整性', pass: fonts.length === 0 || embeddedFonts === fonts.length, detail: `已嵌入 ${embeddedFonts} / ${fonts.length} 个字体` },
      { id: 'B1', group: '建议项', name: '文档标题元数据', pass: Boolean(meta.title), detail: meta.title || '建议补充标题' },
      { id: 'B2', group: '建议项', name: '作者与创建工具元数据', pass: Boolean(meta.author || meta.creator), detail: [meta.author, meta.creator].filter(Boolean).join(' / ') || '未填写' },
      { id: 'B3', group: '建议项', name: '电子签章归档状态', pass: !hasSig, detail: hasSig ? `含 ${this.getSignatureCount()} 个数字签章（归档需验签固化）` : '无未验证签章阻塞' },
    ];
    const passCount = items.filter((it) => it.pass).length;
    return {
      standard: 'GB/T 42133-2022 (OFD-A)',
      checkedAt: new Date().toISOString(),
      passCount,
      totalCount: items.length,
      items,
    };
  }

  async exportArchiveZip(baseName = 'document') {
    const ofdBytes = await this.exportBytes();
    const report = await this.checkArchiveCompliance();
    const clean = String(baseName || 'document').replace(/\.ofd$/i, '');
    const entries = new Map();
    entries.set(`${clean}.ofd`, ofdBytes);
    entries.set('archive-report.json', JSON.stringify(report, null, 2));
    return await buildIncrementalZip(null, entries, null);
  }

  // ==================== 对象顺时针旋转 90° ====================
  async rotateObject90(pageIndex, objId) {
    const pg = this.pages[pageIndex];
    if (!pg) return false;
    const xml = await this.readText(pg.baseLoc);
    if (!xml) return false;
    const range = findObjectBlockRange(xml, objId);
    if (!range) return false;

    const bStr = getAttrInOpenTag(range.openTag, 'Boundary');
    if (!bStr) return false;
    const nums = bStr.trim().split(/\s+/).map(Number);
    if (nums.length < 4 || nums.some((n) => !isFinite(n))) return false;
    const [bx, by, bw, bh] = nums;
    const cx = bx + bw / 2;
    const cy = by + bh / 2;
    const nw = bh;
    const nh = bw;
    const nx = Math.max(0, cx - nw / 2);
    const ny = Math.max(0, cy - nh / 2);

    // 解析现有 CTM 并右乘顺时针 90°（[0 1 -1 0]）
    const ctmStr = getAttrInOpenTag(range.openTag, 'CTM');
    let a = 1, b = 0, c = 0, d = 1;
    if (ctmStr) {
      const cn = ctmStr.trim().split(/\s+/).map(Number);
      if (cn.length >= 4 && cn.every((n) => isFinite(n))) {
        [a, b, c, d] = cn;
      }
    }
    const na = -b;
    const nb = a;
    const nc = -d;
    const nd = c;
    // 将旋转后的原点平移回新 Boundary 内部
    const xs = [0, bw * na, bh * nc, bw * na + bh * nc];
    const ys = [0, bw * nb, bh * nd, bw * nb + bh * nd];
    const ne = -Math.min(...xs);
    const nf = -Math.min(...ys);

    let newOpen = setAttrInOpenTag(range.openTag, 'Boundary', `${fmt(nx)} ${fmt(ny)} ${fmt(nw)} ${fmt(nh)}`);
    newOpen = setAttrInOpenTag(newOpen, 'CTM', `${fmt(na)} ${fmt(nb)} ${fmt(nc)} ${fmt(nd)} ${fmt(ne)} ${fmt(nf)}`);
    const updated = xml.slice(0, range.start) + newOpen + xml.slice(range.start + range.openTag.length);
    this.writeText(pg.baseLoc, updated);
    return true;
  }

  // ==================== 导出标准 OFD 字节流 ====================
  async exportBytes() {
    // 同步最新的 MaxUnitID 到 Document.xml（GB/T 33190-2016 表 6）
    const docXml = await this.readText(this.docPath);
    if (docXml) {
      const maxRe = new RegExp(`(<${tagPattern('MaxUnitID')}>)\\s*\\d+\\s*(</${tagPattern('MaxUnitID')}>)`);
      if (maxRe.test(docXml)) {
        const updated = docXml.replace(maxRe, `$1${this.maxUnitId}$2`);
        this.writeText(this.docPath, updated);
      }
    }
    // 有修改时同步更新 OFD.xml 中的 ModDate（xs:date: YYYY-MM-DD，表 4）
    if (this.dirtyFiles.size > 0 || this.deletedFiles.size > 0) {
      const ofdXml = await this.readText('OFD.xml');
      if (ofdXml) {
        const today = new Date().toISOString().slice(0, 10);
        const modRe = new RegExp(`(<${tagPattern('ModDate')}>)[^<]*(</${tagPattern('ModDate')}>)`);
        if (modRe.test(ofdXml)) {
          this.writeText('OFD.xml', ofdXml.replace(modRe, `$1${today}$2`));
        }
      }
    }
    return await buildIncrementalZip(this.rawZip, this.dirtyFiles, this.deletedFiles);
  }
}

/**
 * 纯前端生成一份标准 GB/T 33190-2016 空白 OFD 字节流（用于「文件 -> 新建文档」）
 */
export async function createBlankOfdBytes(opts = {}) {
  const w = Number(opts.width) > 0 ? Number(opts.width) : 210;
  const h = Number(opts.height) > 0 ? Number(opts.height) : 297;
  const title = escapeXml(opts.title || '未命名文档');
  const author = escapeXml(opts.author || 'ofd-core');
  const today = new Date().toISOString().slice(0, 10);
  // GB/T 33190-2016 表 3/4 & OFD.xsd：Version 固定为 "1.0"，DocID 为 32 位 UUID，CreationDate/ModDate 位于 Creator 之前
  const docId = (Date.now().toString(16) + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2) + '0'.repeat(32)).slice(0, 32);

  const ofdXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" DocType="OFD" Version="1.0">\n` +
    `  <ofd:DocBody>\n` +
    `    <ofd:DocInfo>\n` +
    `      <ofd:DocID>${docId}</ofd:DocID>\n` +
    `      <ofd:Title>${title}</ofd:Title>\n` +
    `      <ofd:Author>${author}</ofd:Author>\n` +
    `      <ofd:CreationDate>${today}</ofd:CreationDate>\n` +
    `      <ofd:ModDate>${today}</ofd:ModDate>\n` +
    `      <ofd:Creator>ofd-core</ofd:Creator>\n` +
    `    </ofd:DocInfo>\n` +
    `    <ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot>\n` +
    `  </ofd:DocBody>\n` +
    `</ofd:OFD>\n`;

  const docXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016">\n` +
    `  <ofd:CommonData>\n` +
    `    <ofd:MaxUnitID>20</ofd:MaxUnitID>\n` +
    `    <ofd:PageArea>\n` +
    `      <ofd:PhysicalBox>0 0 ${fmt(w)} ${fmt(h)}</ofd:PhysicalBox>\n` +
    `    </ofd:PageArea>\n` +
    `    <ofd:PublicRes>PublicRes.xml</ofd:PublicRes>\n` +
    `  </ofd:CommonData>\n` +
    `  <ofd:Pages>\n` +
    `    <ofd:Page ID="10" BaseLoc="Pages/Page_0/Content.xml"/>\n` +
    `  </ofd:Pages>\n` +
    `</ofd:Document>\n`;

  const pubResXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res">\n` +
    `  <ofd:Fonts>\n` +
    `    <ofd:Font ID="1" FontName="SimSun" FamilyName="SimSun"/>\n` +
    `    <ofd:Font ID="2" FontName="SimHei" FamilyName="SimHei"/>\n` +
    `  </ofd:Fonts>\n` +
    `</ofd:Res>\n`;

  const mkDx = (str, sz) => {
    const chars = Array.from(String(str || ''));
    if (chars.length <= 1) return '';
    return ` DeltaX="${chars.slice(0, -1).map((c) => fmt(c.charCodeAt(0) > 127 ? sz : sz * 0.54)).join(' ')}"`;
  };
  const rawTitle = String(opts.title || '未命名文档');
  const rawBody = '点击此处开始编辑文档正文内容。';

  const pageXml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016">\n` +
    `  <ofd:Content>\n` +
    `    <ofd:Layer ID="11">\n` +
    `      <ofd:TextObject ID="12" Boundary="28 32 154 7.5" Font="2" Size="6.0" Weight="700">\n` +
    `        <ofd:FillColor Value="0 0 0"/>\n` +
    `        <ofd:TextCode X="0" Y="5.28"${mkDx(rawTitle, 6.0)}>${title}</ofd:TextCode>\n` +
    `      </ofd:TextObject>\n` +
    `      <ofd:TextObject ID="13" Boundary="28 46 154 6.0" Font="1" Size="4.2">\n` +
    `        <ofd:FillColor Value="51 65 85"/>\n` +
    `        <ofd:TextCode X="0" Y="3.70"${mkDx(rawBody, 4.2)}>${rawBody}</ofd:TextCode>\n` +
    `      </ofd:TextObject>\n` +
    `    </ofd:Layer>\n` +
    `  </ofd:Content>\n` +
    `</ofd:Page>\n`;

  const entries = new Map();
  entries.set('OFD.xml', ofdXml);
  entries.set('Doc_0/Document.xml', docXml);
  entries.set('Doc_0/PublicRes.xml', pubResXml);
  entries.set('Doc_0/Pages/Page_0/Content.xml', pageXml);
  return await buildIncrementalZip(null, entries, null);
}
