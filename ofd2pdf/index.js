// 公共 API 入口。
import { getCore, nodeZlib } from "./core/platform.js";
import { deflate } from "./image/deflate.js";
import { assemblePdf } from "./pdf/writer.js";
import { svgToContentStream } from "./pdf/render.js";
import { parseSvgXml } from "./svg/parse.js";
import { pathToPdf } from "./svg/path.js";
import { parseTransform } from "./svg/transform.js";

/* ------------------------- 公共 API ------------------------- */
const _textEnc = new TextEncoder();

// 压缩单页 PDF 内容流（ISO 32000-1 §7.4.4 FlateDecode），压缩后不更小或环境不支持时回退明文
async function encodePageContent(content, compress) {
  const raw = _textEnc.encode(content);
  if (compress === false || raw.length < 64) {
    return { contentBytes: raw, compressed: false };
  }
  const zlib = nodeZlib();
  if (!zlib && typeof CompressionStream === 'undefined') {
    return { contentBytes: raw, compressed: false };
  }
  try {
    const zipped = await deflate(raw, zlib, 1);
    if (zipped.length < raw.length) {
      return { contentBytes: zipped, compressed: true };
    }
  } catch (e) {
    // 压缩异常时优雅回退明文流，不阻断转换
  }
  return { contentBytes: raw, compressed: false };
}

// 每页独立的上下文：图元/裁剪/渐变定义都是页面级（id 会重复），
// 而图像、字体、ExtGState、着色对象是全文共享的，靠各自的 Reg 去重。
function pageContext(regs) {
  return {
    imageReg: regs.imageReg, alphaReg: regs.alphaReg,
    shadingReg: regs.shadingReg, fontReg: regs.fontReg
  };
}
function pdfRegs() {
  return { imageReg: new Map(), alphaReg: new Map(), shadingReg: new Map(), fontReg: new Map() };
}
function pageEntry(ctx, dims, content, encoded) {
  return {
    w: dims.width, h: dims.height, content,
    contentBytes: encoded && encoded.contentBytes,
    compressed: !!(encoded && encoded.compressed),
    images: Array.from(ctx.images), alphas: Array.from(ctx.alphas),
    shadings: Array.from(ctx.shadings), fonts: Array.from(ctx.fonts)
  };
}
// ofdToPdf(ofd, opts) → Promise<Uint8Array>
// opts: { title, author, subject, renderOpts, onProgress, compress }
async function ofdToPdf(ofd, opts) {
  const coreFn = getCore();
  if (!coreFn || typeof coreFn.renderPageToString !== 'function') {
    throw new Error('ofd2pdf.js 需要先加载 ofd.js');
  }
  opts = opts || {};
  const compress = opts.compress !== false;
  const regs = pdfRegs();
  const pages = [];
  const count = coreFn.getPageCount(ofd);
  for (let i = 0; i < count; i++) {
    const svg = await coreFn.renderPageToString(ofd, i, opts.renderOpts);
    const dims = await coreFn.getPageDimensions(ofd, i);
    const ctx = pageContext(regs);
    const content = await svgToContentStream(svg, dims.width, dims.height, ctx);
    const encoded = await encodePageContent(content, compress);
    pages.push(pageEntry(ctx, dims, content, encoded));
    if (opts.onProgress) opts.onProgress(i + 1, count);
  }
  return assemblePdf(pages, regs, opts);
}
// svgToPdf(svgString, pageWmm, pageHmm, opts) → Promise<Uint8Array>（单页，便于调试）
async function svgToPdf(svgString, pageWmm, pageHmm, opts) {
  opts = opts || {};
  const regs = pdfRegs();
  const ctx = pageContext(regs);
  const content = await svgToContentStream(svgString, pageWmm, pageHmm, ctx);
  const encoded = await encodePageContent(content, opts.compress !== false);
  const pages = [pageEntry(ctx, { width: pageWmm, height: pageHmm }, content, encoded)];
  return assemblePdf(pages, regs, opts);
}

const TOPDF = {
  ofdToPdf,
  svgToPdf,
  // 非稳定接口，供调试/扩展使用。
  // parseXml 是 parseSvgXml 的旧名，保留为别名以免打断既有脚本，新代码请用 parseSvgXml。
  _internals: {
    svgToContentStream, parseSvgXml, pathToPdf, parseTransform, assemblePdf,
    parseXml: parseSvgXml
  }
};

// 浏览器挂 globalThis.TOPDF，Node 的 module.exports 由 build.js 的 TOPDF_TAIL 桥接。
globalThis.TOPDF = TOPDF;
