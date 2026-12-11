// 双端 pdf.js 解析：浏览器取 options.pdfjs 或 globalThis.pdfjsLib；
// Node 侧由 build/build-pdf2ofd.js 收尾段注入的 loader 动态 import pdfjs-dist。
import { nodeEnv } from "./platform.js";

export async function resolvePdfjs(options) {
  if (options && options.pdfjs) return options.pdfjs;
  if (typeof globalThis !== 'undefined' && globalThis.pdfjsLib) {
    return globalThis.pdfjsLib;
  }
  const env = nodeEnv();
  if (env && typeof env.loadPdfjs === 'function') {
    return env.loadPdfjs();
  }
  throw new Error('未找到 pdf.js：浏览器环境请先加载 pdfjs-dist（挂到 window.pdfjsLib）或通过 options.pdfjs 传入');
}

export function resolvePdfjsOptions(options) {
  const env = nodeEnv();
  const cMapUrl =
    options && options.cMapUrl != null
      ? options.cMapUrl
      : env && typeof env.pdfjsResUrl === 'function'
        ? env.pdfjsResUrl('cmaps')
        : undefined;
  const standardFontDataUrl =
    options && options.standardFontDataUrl != null
      ? options.standardFontDataUrl
      : env && typeof env.pdfjsResUrl === 'function'
        ? env.pdfjsResUrl('standard_fonts')
        : undefined;
  return { cMapUrl, standardFontDataUrl };
}
