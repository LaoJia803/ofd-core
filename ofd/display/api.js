import { asn1TimeToMs, oidName } from "../core/asn1.js";
import { parseOFD } from "../core/document.js";
import { ensureImageDataUrlSync } from "../core/image.js";
import { ensureSignatureDetails } from "../core/signature.js";
import {
  abortRangeDownload,
  ensureEntries,
  ensureEntry,
  readZip,
  readZipFromUrl,
  startBackgroundDownload,
} from "../core/zip.js";
import { resolvePath } from "../shared/path.js";
import {
  builtinFontStack,
  ensureFontLoaded,
  fetchFontIndex,
  getFontCacheEpoch,
  hasEmbeddedFont,
  localFontAvailable,
  registerEmbeddedFonts,
  splitFontVariant,
  uniqueFamily,
} from "./font.js";
import {
  collectObjectResources,
  ensurePageParsedSync,
  getTemplateLayersSync,
  renderAnnotSync,
  renderObjectSync,
  renderStampSync,
  sealToSvgString,
} from "./svg.js";
import { LRUCache } from "../shared/lru.js";
import { _profiling, flushProfile, mark } from "../shared/util.js";

// ==================== SVG 缓存 ====================
const SVG_CACHE_MAX = 256;
function svgCacheKey(pageIndex) {
  return String(pageIndex);
}
function svgWidthAttr(opts) {
  const width = Number(opts && opts.width);
  return Number.isFinite(width) && width > 0 ? ` width="${width}"` : "";
}
export async function renderPageToString(ofd, pageIndex, opts) {
  opts = opts || {};
  if (!ofd._svgCache) ofd._svgCache = new LRUCache(SVG_CACHE_MAX);
  const cacheKey = svgCacheKey(pageIndex);
  const widthAttr = svgWidthAttr(opts);
  const cached = ofd._svgCache.get(cacheKey);
  // 缓存只存与宽度无关的 head/mid/body，各缩放级别共享同一份页面内容
  if (cached !== undefined)
    return cached.head + widthAttr + cached.mid + ">" + cached.body;
  const doc = ofd.document;
  const pgTag = _profiling ? "page-" + pageIndex : "";
  if (_profiling)
    mark("页面 " + (pageIndex + 1) + "：解析页面 XML", pgTag);
  // Range 模式下先按需拉取本页 XML，再同步解析
  const pageEntry = doc.pages[pageIndex];
  if (pageEntry && !pageEntry._parsed && ofd.zip && ofd.zip._range && !ofd.zip._range.complete) {
    await ensureEntry(ofd.zip, pageEntry.baseLoc);
  }
  const page = ensurePageParsedSync(ofd, pageIndex);
  const pageBox = page.pageBox || doc.pageBox;
  const pageW = pageBox.w,
    pageH = pageBox.h;

  // 若本页引用了尚未解析的模板页，在 Range 模式下先批量拉取模板 XML
  if (page.templates.length && ofd.zip && ofd.zip._range && !ofd.zip._range.complete) {
    const tplPaths = [];
    for (const t of page.templates) {
      const tpl = doc.templateById.get(t.templateId);
      if (tpl && !tpl._parsed && tpl.baseLoc) tplPaths.push(tpl.baseLoc);
    }
    if (tplPaths.length) await ensureEntries(ofd.zip, tplPaths);
  }

  const layers = [];
  for (const t of page.templates) {
    if (t.zOrder !== "Foreground") {
      const tpl = doc.templateById.get(t.templateId);
      if (tpl) layers.push(...getTemplateLayersSync(tpl, ofd));
    }
  }
  layers.push(...page.layers);
  for (const t of page.templates) {
    if (t.zOrder === "Foreground") {
      const tpl = doc.templateById.get(t.templateId);
      if (tpl) layers.push(...getTemplateLayersSync(tpl, ofd));
    }
  }
  if (_profiling)
    mark("页面 " + (pageIndex + 1) + "：加载模板/图层", pgTag);

  // 必须**先**登记内嵌字体，再收集字体名 ——
  // hasEmbeddedFont() 依赖 embeddedFontMap，顺序颠倒会导致全部字体被判为「无内嵌」
  // 而退回系统字体栈（build/font/ 是空目录），字形与 PDF 原稿、WPS 都不一致。
  const fontEpoch = getFontCacheEpoch();
  if (doc._fontsEpoch !== fontEpoch) {
    registerEmbeddedFonts(doc.res.fonts);
    doc._fontsEpoch = fontEpoch;
  }

  const imgIds = new Set();
  // 收集 **Font ID**（而不是字体名）：同名不同 ID 的内嵌字体必须各自预取，
  // 否则只有第一个注册成功，其余静默回退系统字体（第 13 页整页乱码的真凶）。
  const fontIds = new Set();
  const seenComposite = new Set();
  for (const layer of layers) {
    for (const obj of layer.objects)
      collectObjectResources(obj, doc.res, imgIds, fontIds, seenComposite);
  }
  const pageId = doc.pages[pageIndex] ? doc.pages[pageIndex].id : null;
  // 注解外观（水印/高亮/链接）里的图片与字体同样要参与整页预取
  if (doc.stamps && pageId)
    for (const stamp of doc.stamps) {
      if (stamp.pageRef !== pageId) continue;
      for (const obj of stamp.objects || [])
        collectObjectResources(obj, doc.res, imgIds, fontIds, seenComposite);
    }

  // Range 模式下一次批量拉取本页用到的所有图像与内嵌字体条目，再同步解码
  if (ofd.zip && ofd.zip._range && !ofd.zip._range.complete) {
    const resPaths = [];
    for (const id of imgIds) {
      const mm = doc.res.multiMedias[id];
      if (mm && !mm.dataUrl && mm.mediaFile) {
        resPaths.push(resolvePath(mm.baseDir + "/_.x", mm.mediaFile));
      }
    }
    for (const fid of fontIds) {
      const f = doc.res.fonts[fid];
      if (f && f.fontFile) {
        resPaths.push(resolvePath(f.fontBaseDir + "/_.x", f.fontFile));
      }
    }
    if (resPaths.length) await ensureEntries(ofd.zip, resPaths);
  }

  const prefetchTasks = [];
  for (const id of imgIds) {
    const mm = doc.res.multiMedias[id];
    if (mm && !mm.dataUrl) ensureImageDataUrlSync(mm);
  }
  // 字体预取：与 mapFontFamily 的优先级保持一致 ——
  // **只要有内嵌字体就必须加载**（内嵌优先于系统字体栈），
  // 否则 Helvetica/Calibri 这类命中 builtinFontStack 的名字会被跳过预取，
  // SVG 用系统字体渲染，字形与 PDF 原稿、WPS 都不一致。
  let needFontIndex = false;
  for (const fid of fontIds) {
    const f = doc.res.fonts[fid];
    const name = f && f.fontName;
    if (!name) continue;
    const v = splitFontVariant(name);
    const family = uniqueFamily(fid, v.base || name);
    if (hasEmbeddedFont(name, fid) || hasEmbeddedFont(v.base, fid)) {
      prefetchTasks.push(ensureFontLoaded(family, fid));
      continue;
    }
    if (
      !builtinFontStack(v.base) &&
      !builtinFontStack(name) &&
      !localFontAvailable(v.base)
    ) {
      needFontIndex = true;
      prefetchTasks.push(ensureFontLoaded(family, fid));
    }
  }
  if (needFontIndex && typeof FontFace !== "undefined" && typeof document !== "undefined")
    prefetchTasks.push(fetchFontIndex());
  if (prefetchTasks.length) await Promise.allSettled(prefetchTasks);
  if (_profiling) mark("页面 " + (pageIndex + 1) + "：预取", pgTag);

  const bodyParts = [
    `<rect x="0" y="0" width="${pageW}" height="${pageH}" fill="#ffffff"/>`,
  ];
  for (let li = 0; li < layers.length; li++) {
    const objs = layers[li].objects;
    for (let oi = 0; oi < objs.length; oi++)
      bodyParts.push(renderObjectSync(objs[oi], doc.res));
  }
  if (doc.stamps && pageId) {
    let stampIdx = 0;
    for (const stamp of doc.stamps) {
      if (stamp.pageRef === pageId) {
        if (stamp.isAnnot) {
          bodyParts.push(renderAnnotSync(stamp, doc.res));
        } else {
          bodyParts.push(renderStampSync(stamp, stampIdx++));
        }
      }
    }
  }
  if (_profiling) mark("页面 " + (pageIndex + 1) + "：SVG 构建", pgTag);
  const head = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${pageW} ${pageH}"`;
  const mid = ` preserveAspectRatio="xMidYMin meet" class="ofd-page-svg"`;
  const body = `${bodyParts.join("")}</svg>`;
  const svg = head + widthAttr + mid + ">" + body;
  ofd._svgCache.set(cacheKey, { head, mid, body });
  if (_profiling) mark("页面 " + (pageIndex + 1) + "：渲染完成", pgTag);
  if (_profiling) flushProfile("渲染 第 " + (pageIndex + 1) + " 页", pgTag);
  return svg;
}

function svgStringToElement(svgString) {
  if (typeof document === "undefined") return svgString;
  const container = document.createElement("div");
  container.innerHTML = svgString;
  return container.firstElementChild;
}

export async function load(source, opts) {
  opts = opts || {};
  mark("读取文件数据", "load");
  let zip;
  if (typeof source === "string") {
    if (/^(javascript|file|data):/i.test(source))
      throw new Error("不安全的 URL 协议");
    // 优先走 HEAD + Range 切片加载：快速读取 ZIP 目录与元数据，首屏即渲染，其余切片后台渐进下载
    const rangeResult = await readZipFromUrl(source, opts);
    if (rangeResult && rangeResult.zip) {
      zip = rangeResult.zip;
      mark("ZIP 目录读取（Range）", "load");
      const ofd = await parseOFD(zip);
      startBackgroundDownload(zip);
      return ofd;
    }
    let data;
    if (rangeResult && rangeResult.fallbackFull) {
      data = rangeResult.fallbackFull;
    } else {
      const res = await fetch(source, opts.signal ? { signal: opts.signal } : undefined);
      if (!res.ok)
        throw new Error("加载 OFD 失败: " + res.status + " " + res.statusText);
      data = new Uint8Array(await res.arrayBuffer());
    }
    zip = await readZip(data);
  } else {
    let data;
    if (typeof Blob !== "undefined" && source instanceof Blob) {
      data = new Uint8Array(await source.arrayBuffer());
    } else if (source instanceof ArrayBuffer) {
      data = new Uint8Array(source);
    } else if (source instanceof Uint8Array) {
      data = source;
    } else if (source && source.byteLength !== undefined) {
      data = new Uint8Array(source.buffer ? source.buffer : source);
    } else {
      throw new Error("不支持的 source 类型");
    }
    zip = await readZip(data);
  }
  mark("ZIP 解压", "load");
  return await parseOFD(zip);
}

// 主动中止后台 Range 切片下载（切换或关闭文档时调用）
export function close(ofd) {
  if (ofd && ofd.zip) abortRangeDownload(ofd.zip);
}

export async function renderPage(ofd, pageIndex, opts) {
  return svgStringToElement(await renderPageToString(ofd, pageIndex, opts));
}

export async function renderAll(ofd, opts) {
  const count = ofd.document.pages.length;
  const els = [];
  for (let i = 0; i < count; i++) els.push(await renderPage(ofd, i, opts));
  return els;
}

export function getPageCount(ofd) {
  return ofd.document.pages.length;
}

export async function getPageDimensions(ofd, pageIndex) {
  if (pageIndex == null) pageIndex = 0;
  const pageEntry = ofd.document.pages[pageIndex];
  if (pageEntry && !pageEntry._parsed && ofd.zip && ofd.zip._range && !ofd.zip._range.complete) {
    await ensureEntry(ofd.zip, pageEntry.baseLoc);
  }
  const page = ensurePageParsedSync(ofd, pageIndex);
  const box = page.pageBox || ofd.document.pageBox;
  return { width: box.w, height: box.h, unit: "mm" };
}

export function getDocumentInfo(ofd) {
  return Object.assign({ pageCount: ofd.document.pages.length }, ofd.info);
}

// ==================== 签名 API ====================
function formatSignTime(t) {
  if (!t) return "";
  const s = String(t).trim();
  let m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z?$/);
  if (m)
    return (
      m[1] + "-" + m[2] + "-" + m[3] + " " + m[4] + ":" + m[5] + ":" + m[6]
    );
  m = s.match(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/);
  if (m) return s.replace("T", " ");
  return s;
}

// ASN.1 时间（UTCTime 12 位 / GeneralizedTime 14 位）→ "YYYY-MM-DD HH:MM:SS"（UTC）
function formatAsn1Time(s) {
  const ms = asn1TimeToMs(s);
  if (!isFinite(ms)) return s || "";
  const d = new Date(ms);
  const p = (v) => (v < 10 ? "0" + v : "" + v);
  return (
    d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) +
    " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes()) + ":" + p(d.getUTCSeconds())
  );
}

export async function getSignatures(ofd) {
  const doc = ofd.document;
  const sigs = doc.signatures || [];
  // 页 id → 索引：把下面每个 pageRef 的 O(N) findIndex 降为 O(1)。
  // 用原始 id 作 key（保留 === 语义），重复 id 取首次出现。
  const pageIndex = new Map();
  for (let i = 0; i < doc.pages.length; i++) {
    const id = doc.pages[i].id;
    if (!pageIndex.has(id)) pageIndex.set(id, i);
  }
  return Promise.all(
    sigs.map(async (s, i) => {
      await ensureSignatureDetails(s);
      const pageNums = [];
      for (const ref of s.pages) {
        const idx = pageIndex.get(ref);
        if (idx !== undefined) pageNums.push(idx + 1);
      }
      const positions = (s.positions || [])
        .map((pos) => {
          const idx = pageIndex.get(pos.pageRef);
          return idx !== undefined ? { page: idx + 1, boundary: pos.boundary } : null;
        })
        .filter(Boolean);
      let sealImage = null;
      if (s.sealDataUrl) sealImage = { type: "image", data: s.sealDataUrl };
      else if (s.sealOfd)
        sealImage = {
          type: "svg",
          data: await sealToSvgString(s.sealOfd, 100),
        };
      let sealAttrs = null;
      if (s.sealAttrs) {
        sealAttrs = {
          id: s.sealAttrs.id || "",
          name: s.sealAttrs.name || "",
          type: s.sealAttrs.type || "",
          createTime: formatSignTime(s.sealAttrs.createTime),
          notBefore: formatSignTime(s.sealAttrs.notBefore),
          notAfter: formatSignTime(s.sealAttrs.notAfter),
        };
      }
      return {
        index: i,
        id: s.id,
        signer: s.signer || "",
        signTime: formatSignTime(s.signTime),
        provider: s.provider || "",
        providerVersion: s.providerVersion || "",
        checkMethod: s.checkMethod || "",
        signatureMethod: oidName(s.signatureMethod),
        digestMethod: oidName(s.checkMethod),
        references: (s.references || []).map((r) => ({
          fileRef: r.fileRef,
          checkValue: r.checkValue,
        })),
        signedValuePath: s.signedValuePath || "",
        signedValueSize: s.signedValueSize || 0,
        signaturePath: s.signaturePath || "",
        signatureDigest: s.signatureDigest || "",
        signatureValueHex: s.signatureValueHex || "",
        sealAttrs,
        certValidity: (s.certValidity || []).map((c) => ({
          notBefore: formatAsn1Time(c.notBefore),
          notAfter: formatAsn1Time(c.notAfter),
        })),
        pages: pageNums,
        positions,
        sealImage,
      };
    }),
  );
}

