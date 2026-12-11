// 图像：pdf.js 图像对象 → PNG → ImageObject（支持 Node 同步编码与浏览器延迟异步编码）。
import { nodeEnv } from "../core/platform.js";
import { encodePngRaw } from "../ofd/png.js";
import { imageToRgba } from "../core/util.js";
import { boxAttr, ctmAttr, geom } from "./geom.js";
import { visible } from "./clip.js";

// 提取 pdf.js 图像的原始像素与目标 PNG 色深，避免 RGB/灰度先扩成 RGBA 的冗余拷贝与膨胀
function extractImagePixels(img, copyForAsync) {
  if (!img || !img.width || !img.height || !img.data) return null;
  const w = img.width, h = img.height, n = w * h;
  const src = img.data;
  if (img.kind === 2 && src.length >= n * 3) {
    const view = new Uint8Array(src.buffer, src.byteOffset, n * 3);
    return { w, h, pixels: copyForAsync ? view.slice() : view, colorType: 2, bpp: 3 };
  }
  if (img.kind === 1) {
    if (src.length >= n) {
      const view = new Uint8Array(src.buffer, src.byteOffset, n);
      return { w, h, pixels: copyForAsync ? view.slice() : view, colorType: 0, bpp: 1 };
    }
    const stride = (w + 7) >> 3;
    if (src.length < stride * h) return null;
    const gray = new Uint8Array(n);
    let o = 0;
    for (let y = 0; y < h; y++) {
      const row = y * stride;
      for (let x = 0; x < w; x++) {
        gray[o++] = (src[row + (x >> 3)] >> (7 - (x & 7))) & 1 ? 255 : 0;
      }
    }
    return { w, h, pixels: gray, colorType: 0, bpp: 1 };
  }
  const rgba = imageToRgba(img);
  if (!rgba) return null;
  const pixels = copyForAsync && rgba.buffer === src.buffer ? rgba.slice() : rgba;
  return { w, h, pixels, colorType: 6, bpp: 4 };
}

export function emitImage(st, ctx, page, objId) {
  const { scale, gs } = st;
  const { ctm } = gs;
  const { imageStore, nextId } = ctx;
  const pool = typeof objId === 'string' && objId.startsWith('g_') ? page.commonObjs : page.objs;
  let img = null;
  try {
    img = pool.get(objId);
  } catch (e) {
    return '';
  }
  if (!img || !img.width) return '';
  let store = imageStore.get(objId);
  if (!store) {
    const env = nodeEnv();
    const canSyncDeflate = !!(env && env.zlib);
    const raw = extractImagePixels(img, !canSyncDeflate);
    if (!raw) return '';
    if (canSyncDeflate) {
      const png = encodePngRaw(raw.w, raw.h, raw.pixels, raw.colorType, raw.bpp);
      store = { png, w: raw.w, h: raw.h, ofdId: nextId() };
    } else {
      // 浏览器端无同步 zlib：保留独立像素缓冲，待组装阶段通过 CompressionStream 并行编码
      store = { png: null, pending: raw, w: raw.w, h: raw.h, ofdId: nextId() };
    }
    imageStore.set(objId, store);
  }
  // 图像画在单位正方形 [0,1]² 上；Y 翻转已由 Boundary 承担，CTM 仅保留缩放/旋转。
  const L = [ctm[0] * scale, ctm[1] * scale, ctm[2] * scale, ctm[3] * scale];
  const g = geom(st, ctm, [
    [0, 0],
    [1, 0],
    [0, 1],
    [1, 1],
  ]);
  if (!visible(st, g.box, 'page')) return '';
  return (
    `<ofd:ImageObject ID="${nextId()}" CTM="${ctmAttr(L)}" Boundary="${boxAttr(g.box)}" ` +
    `ResourceID="${store.ofdId}"/>`
  );
}
