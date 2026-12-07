import { parseAnnotations } from "./annotation.js";
import { parseOutline, parseOutlineFromXml } from "./outline.js";
import { registerLazyCompositeUnits } from "./page.js";
import { parseXml } from "./parser.js";
import { mergeRes, parseResWithRoot } from "./res.js";
import { parseSignatures } from "./signature.js";
import { ensureEntries, ensureEntry, readEntryTextSync } from "./zip.js";
import { embeddedFontMap, resetFontCaches } from "../display/font.js";
import { resolvePath } from "../shared/path.js";
import { _profiling, flushProfile, mark } from "../shared/util.js";
import {
  attr,
  child,
  children,
  parseBox,
  text,
} from "../shared/xml.js";

// ==================== OFD 文档解析 ====================
async function parseDocument(zip) {
  mark("解析 OFD.xml", "load");
  await ensureEntry(zip, "OFD.xml");
  const ofdXmlText = readEntryTextSync(zip, "OFD.xml");
  if (!ofdXmlText) throw new Error("OFD.xml 不存在");
  const ofdRoot = parseXml(ofdXmlText).documentElement;
  const version = attr(ofdRoot, "Version") || "";
  const docBody = child(ofdRoot, "DocBody");
  const docInfo = child(docBody, "DocInfo");
  const info = {
    docId: "",
    author: "",
    title: "",
    subject: "",
    creator: "",
    producer: "",
    creationDate: "",
    modDate: "",
    customDatas: {},
  };
  if (docInfo) {
    info.docId = text(child(docInfo, "DocID"));
    info.author = text(child(docInfo, "Author"));
    info.title = text(child(docInfo, "Title"));
    info.subject = text(child(docInfo, "Subject"));
    info.creator = text(child(docInfo, "Creator"));
    info.creationDate = text(child(docInfo, "CreationDate"));
    info.modDate = text(child(docInfo, "ModDate"));
    const cd = child(docInfo, "CustomDatas");
    if (cd)
      for (const c of children(cd, "CustomData")) {
        info.customDatas[attr(c, "Name") || (c.text || "").trim()] = (
          c.text || ""
        ).trim();
      }
  }
  const docRootEl = child(docBody, "DocRoot");
  const docPath = resolvePath("OFD.xml", text(docRootEl));

  await ensureEntry(zip, docPath);
  const docXmlText = readEntryTextSync(zip, docPath);
  if (!docXmlText) throw new Error("Document.xml 不存在: " + docPath);
  const docRoot = parseXml(docXmlText).documentElement;
  mark("解析 Document.xml", "load");
  const common = child(docRoot, "CommonData");
  const pageArea = child(common, "PageArea");
  const physBox = child(pageArea, "PhysicalBox");
  const pageBox = parseBox(text(physBox));
  const defaultCs = common ? text(child(common, "DefaultCS")) : "";

  const templates = children(common, "TemplatePage").map((tp) => ({
    id: attr(tp, "ID"),
    baseLoc: resolvePath(docPath, attr(tp, "BaseLoc")),
    _parsed: null,
  }));
  const templateById = new Map(templates.map((t) => [t.id, t]));

  const res = {
    fonts: {},
    colorSpaces: {},
    multiMedias: {},
    drawParams: {},
    compositeUnits: {},
  };
  const publicRes = child(common, "PublicRes");
  const documentRes = child(common, "DocumentRes");
  const signaturesEl = child(docBody, "Signatures");
  const annotationsEl = child(docRoot, "Annotations");
  const embeddedOutlinesEl = child(docRoot, "Outlines");
  // Range 模式下批量预拉文档元数据条目（资源索引/签名索引/批注索引/目录），减少 HTTP 往返
  if (zip._range && !zip._range.complete) {
    const metaPaths = [];
    if (publicRes) metaPaths.push(resolvePath(docPath, text(publicRes)));
    if (documentRes) metaPaths.push(resolvePath(docPath, text(documentRes)));
    if (signaturesEl) metaPaths.push(resolvePath("OFD.xml", text(signaturesEl)));
    if (annotationsEl) metaPaths.push(resolvePath(docPath, text(annotationsEl)));
    if (!embeddedOutlinesEl) metaPaths.push(resolvePath(docPath, "Document_Structure.xml"));
    if (metaPaths.length) await ensureEntries(zip, metaPaths);
  }
  let pubComp = null;
  let docResComp = null;
  if (publicRes) {
    const pubResPath = resolvePath(docPath, text(publicRes));
    const parsed = await parseResWithRoot(pubResPath, zip, defaultCs);
    mergeRes(res, parsed.res);
    pubComp = parsed.compSection;
  }
  if (documentRes) {
    const docResPath = resolvePath(docPath, text(documentRes));
    const parsed = await parseResWithRoot(docResPath, zip, defaultCs);
    mergeRes(res, parsed.res);
    docResComp = parsed.compSection;
  }
  // CompositeGraphicUnit 里的图元依赖两份 Res 合并后的颜色空间；在此基于切片注册按需懒解析 getter，
  // 既保留 res.compositeUnits[id] 与 Object.keys 语义，又避免加载阶段全量构造 AST。
  const allCompositeUnits = {};
  const parseCtx = { version, res, defaultCs };
  if (pubComp) registerLazyCompositeUnits(pubComp, allCompositeUnits, parseCtx);
  if (docResComp) registerLazyCompositeUnits(docResComp, allCompositeUnits, parseCtx);
  res.compositeUnits = allCompositeUnits;
  resetFontCaches();
  for (const id in res.fonts) {
    const f = res.fonts[id];
    if (f.fontFile && f.fontName && !embeddedFontMap.has(f.fontName)) {
      embeddedFontMap.set(f.fontName, {
        fontFile: f.fontFile,
        baseDir: f.fontBaseDir,
        _zip: f._zip,
      });
    }
  }
  mark("解析资源/预载图像", "load");

  const pagesEl = child(docRoot, "Pages");
  const pages = pagesEl
    ? children(pagesEl, "Page").map((p) => ({
        id: attr(p, "ID"),
        baseLoc: resolvePath(docPath, attr(p, "BaseLoc")),
        _parsed: null,
      }))
    : [];

  let stamps = [];
  let signatures = [];
  if (signaturesEl) {
    const signaturesPath = resolvePath("OFD.xml", text(signaturesEl));
    try {
      const sr = await parseSignatures(signaturesPath, zip);
      stamps.push(...sr.stamps);
      signatures.push(...sr.signatures);
    } catch (e) {
      console.warn("[OFD] 解析签名文件失败：" + signaturesPath, e);
    }
  }
  if (annotationsEl) {
    const annotationsPath = resolvePath(docPath, text(annotationsEl));
    try {
      stamps.push(
        ...(await parseAnnotations(annotationsPath, zip, {
          version,
          res,
          defaultCs,
        })),
      );
    } catch (e) {
      console.warn("[OFD] 解析批注文件失败：" + annotationsPath, e);
    }
  }
  let outlines = [];
  if (embeddedOutlinesEl) {
    outlines = parseOutline(embeddedOutlinesEl, pages);
  } else {
    const outlinePath = resolvePath(docPath, "Document_Structure.xml");
    try {
      const outlineText = readEntryTextSync(zip, outlinePath);
      if (outlineText) outlines = parseOutlineFromXml(outlineText, pages);
    } catch (e) {
      console.warn("[OFD] 解析目录大纲失败：" + outlinePath, e);
    }
  }
  mark("解析签名/印章/目录", "load");

  if (_profiling) flushProfile("OFD 加载", "load");

  return {
    info,
    document: {
      docPath,
      version,
      defaultCs,
      pageBox,
      templates,
      templateById,
      pages,
      res,
      stamps,
      signatures,
      outlines,
    },
    zip,
  };
}

export async function parseOFD(zip) {
  return parseDocument(zip);
}
