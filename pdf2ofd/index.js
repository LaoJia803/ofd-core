// 公共 API 入口：pdfToOfd()（浏览器/Node 双端）与 convert()（Node 文件路径）。
// 挂 globalThis.PDF2OFD；Node 侧依赖注入与 CLI 由 build/build-pdf2ofd.js 的 TAIL 附加。
import { nodeEnv } from "./core/platform.js";
import { resolvePdfjs, resolvePdfjsOptions } from "./core/pdfjs.js";
import { PT_TO_MM } from "./core/util.js";
import { buildFontCmap } from "./font/cmap.js";
import { fontNameOf, isBoldFontName, isItalicFontName } from "./font/naming.js";
import { parseCompiledFont, readFontStyle } from "./font/sfnt.js";
import { buildPackageBytes } from "./ofd/package.js";
import { encodePng } from "./ofd/png.js";
import { ZipWriter } from "./ofd/zip.js";
import { walkOperators } from "./ops/walk.js";
import { prefetchGradients, prefetchPatternColors, waitImages } from "./res/prefetch.js";

// QUIET=true 时不打印进度与完成信息（供脚本调用时静默转换）
let QUIET = false;

// 核心转换：PDF 字节（Uint8Array | ArrayBuffer）→ { bytes: Uint8Array, stats }
async function convertBytesCore(pdfData, options) {
  const opts = options || {};
  const onProgress = opts.onProgress || null;
  const quiet = opts.quiet != null ? opts.quiet : QUIET;
  const pdfjs = await resolvePdfjs(opts);
  const OPS = pdfjs.OPS;
  // 拷贝一份独立 Uint8Array 交给 pdf.js：pdf.js 会把 data.buffer 以 Transferable 转移给 worker，
  // 直接传调用方缓冲会导致原 ArrayBuffer 被 detach 失效。
  const data =
    pdfData instanceof Uint8Array
      ? pdfData.slice()
      : pdfData instanceof ArrayBuffer
        ? new Uint8Array(pdfData.slice(0))
        : new Uint8Array(pdfData);

  const { cMapUrl, standardFontDataUrl } = resolvePdfjsOptions(opts);
  const docOpts = {
    data,
    disableFontFace: false, // 关键：保留字体字节
    isEvalSupported: false,
    cMapPacked: true,
    useSystemFonts: true,
    fontExtraProperties: true,
  };
  if (cMapUrl) docOpts.cMapUrl = cMapUrl;
  if (standardFontDataUrl) docOpts.standardFontDataUrl = standardFontDataUrl;

  const doc = await pdfjs.getDocument(docOpts).promise;

  // ---- 从 worker 消息层拦截字体字节（compileFontInfo 编译后的 buffer） ----
  const fonts = new Map(); // loadedName -> {name, mimetype, data(Uint8Array), ascent, descent}
  const fontCmap = new Map(); // loadedName -> Map<字符码, 字形索引>
  const comObj = doc._transport && doc._transport.messageHandler && doc._transport.messageHandler.comObj;
  const onFontMsg = (e) => {
    const m = e && e.data;
    if (m && m.action === 'commonobj' && m.data && m.data[1] === 'Font') {
      const [id, , payload] = m.data;
      const info = payload && payload.buffer ? parseCompiledFont(payload.buffer) : null;
      const style = info && info.data && info.data.length ? readFontStyle(info.data) : null;
      const baseName = fontNameOf(info);
      const isBold = Boolean((info && info.bold) || (style && style.bold) || isBoldFontName(baseName));
      const isItalic = Boolean((info && info.italic) || (style && style.italic) || isItalicFontName(baseName));
      // 元信息无条件登记，字节只在真有时才存；非嵌入字体只声明名字供阅读器回退系统字体
      fonts.set(id, {
        name: info && info.name,
        loadedName: info && info.loadedName,
        fallbackName: info && info.fallbackName,
        mimetype: info && info.mimetype,
        data: info && info.data,
        ascent: info && info.ascent,
        descent: info && info.descent,
        bold: isBold,
        italic: isItalic,
        weight: (style && style.weight) || (isBold ? 700 : 400),
      });
      if (info && info.data && info.data.length) {
        fontCmap.set(id, buildFontCmap(info.data));
      }
    }
  };
  if (comObj && typeof comObj.addEventListener === 'function') {
    comObj.addEventListener('message', onFontMsg, true);
  }

  const pageContents = [];
  const pageSizes = []; // 逐页 [w, h]（pt）：混合页尺寸文档不能共用一个值
  const imageStore = new Map(); // objId -> {png, pending, w, h, ofdId}
  const fontResMap = new Map(); // loadedName -> ofdFontId
  const compositeUnits = []; // Form XObject → CompositeGraphicUnit XML
  let maxUnitId = 1000;
  let pageWpt = 612,
    pageHpt = 792;

  // 有限并发预取流水线：主线程处理当前页的算子与 PNG 编码时，提前触发后续页的
  // getPage + getOperatorList + 资源解码，避免主线程与 pdf.js worker 互相干等。
  const PREFETCH_AHEAD = 3;
  async function loadPageData(p) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getOperatorList();
    // 图像、渐变与平铺图案彼此独立，并行等待解码完成
    const [, gradShades, patternColors] = await Promise.all([
      waitImages(page, tc, OPS, imageStore),
      prefetchGradients(page, tc, OPS),
      prefetchPatternColors(page, tc, OPS),
    ]);
    return { page, vp, tc, gradShades, patternColors };
  }

  const pendingPages = new Map();
  for (let p = 1; p <= Math.min(PREFETCH_AHEAD, doc.numPages); p++) {
    pendingPages.set(p, loadPageData(p));
  }

  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const nextP = p + PREFETCH_AHEAD;
      if (nextP <= doc.numPages) pendingPages.set(nextP, loadPageData(nextP));
      const { page, vp, tc, gradShades, patternColors } = await pendingPages.get(p);
      pendingPages.delete(p);

      pageWpt = vp.width;
      pageHpt = vp.height;
      pageSizes.push([vp.width, vp.height]);
      const body = walkOperators(tc, OPS, page, {
        pageWpt,
        pageHpt,
        fonts,
        fontResMap,
        imageStore,
        compositeUnits,
        fontCmap,
        gradShades,
        patternColors,
        nextId: () => ++maxUnitId,
      });
      pageContents.push(body);
      // 立即释放已消费页面的 pdf.js 图像/算子缓存，防止大页数扫描件内存持续堆积触发重 GC
      try { page.cleanup(); } catch (e) { /* 忽略清理异常 */ }
      if (onProgress) onProgress(p, doc.numPages);
      if (!quiet) console.error(`  已处理 ${p}/${doc.numPages} 页`);
    }
  } finally {
    if (comObj && typeof comObj.removeEventListener === 'function') {
      try { comObj.removeEventListener('message', onFontMsg, true); } catch (e) { /* 忽略 */ }
    }
  }

  // ---- 组装 OFD 字节流 ----
  const bytes = await buildPackageBytes({
    pageContents,
    pageSizes,
    pageWpt,
    pageHpt,
    maxUnitId,
    fontResMap,
    fonts,
    imageStore,
    compositeUnits,
  });
  try { await doc.destroy(); } catch (e) { /* 忽略销毁异常 */ }

  const stats = { pages: doc.numPages, fonts: fonts.size, images: imageStore.size, bytes: bytes.length };
  return { bytes, stats };
}

// 双端公共 API：pdfToOfd(pdfBytes, options) → Promise<Uint8Array>
// options: { pdfjs, cMapUrl, standardFontDataUrl, onProgress, quiet }
async function pdfToOfd(pdfData, options) {
  const opts = Object.assign({ quiet: true }, options);
  const { bytes } = await convertBytesCore(pdfData, opts);
  return bytes;
}

// Node 文件路径 API：convert(pdfPath, ofdPath, options) → Promise<stats>
async function convert(pdfPath, ofdPath, options) {
  const env = nodeEnv();
  if (!env || !env.fs) {
    throw new Error('convert(pdfPath, ofdPath) 仅支持 Node 环境；浏览器环境请使用 pdfToOfd(bytes, options)');
  }
  const quiet = options && options.quiet != null ? options.quiet : QUIET;
  const data = new Uint8Array(env.fs.readFileSync(pdfPath));
  const { bytes, stats } = await convertBytesCore(data, options);
  env.fs.writeFileSync(ofdPath, bytes);
  if (!quiet) {
    console.error(`完成：${ofdPath}（${stats.pages} 页，${stats.fonts} 字体，${stats.images} 图像，${stats.bytes} 字节）`);
  }
  return stats;
}

const PDF2OFD = {
  pdfToOfd,
  convert,
  ZipWriter,
  encodePng,
  PT_TO_MM,
};

// 浏览器挂 globalThis.PDF2OFD，Node 的 module.exports 由 build/build-pdf2ofd.js 的 TAIL 桥接。
globalThis.PDF2OFD = PDF2OFD;
