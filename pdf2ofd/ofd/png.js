// 最小 PNG 编码器：支持 RGBA / RGB / 8 位灰度直接编码（Node 同步/异步 + 浏览器 CompressionStream）。
import { concatBytes, crc32, deflateAsync, deflateSync } from "../core/platform.js";

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function w32be(u8, off, v) {
  u8[off] = (v >>> 24) & 0xff;
  u8[off + 1] = (v >>> 16) & 0xff;
  u8[off + 2] = (v >>> 8) & 0xff;
  u8[off + 3] = v & 0xff;
}

function pngChunk(type, data) {
  // 单次分配分块缓冲并链式计算 CRC32，避免为校验再 concat 一份 data
  const out = new Uint8Array(12 + data.length);
  w32be(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
  if (data.length) out.set(data, 8);
  const c = crc32(data, crc32(out.subarray(4, 8)));
  w32be(out, 8 + data.length, c);
  return out;
}

function buildScanlines(width, height, pixels, bpp) {
  const rowBytes = width * bpp;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y++) {
    const o = y * (rowBytes + 1);
    raw[o] = 0; // filter none
    raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), o + 1);
  }
  return raw;
}

function packPng(width, height, colorType, idat) {
  const ihdr = new Uint8Array(13);
  w32be(ihdr, 0, width);
  w32be(ihdr, 4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return concatBytes([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))]);
}

// 同步编码（Node 侧快速路径，也兼容原有公共导出 encodePng）
export function encodePngRaw(width, height, pixels, colorType, bpp) {
  const raw = buildScanlines(width, height, pixels, bpp);
  const idat = deflateSync(raw, 1);
  return packPng(width, height, colorType, idat);
}

// 异步编码（浏览器 CompressionStream + Node 通用）
export async function encodePngRawAsync(width, height, pixels, colorType, bpp) {
  const raw = buildScanlines(width, height, pixels, bpp);
  const idat = await deflateAsync(raw, 1);
  return packPng(width, height, colorType, idat);
}

// 最小 PNG 编码器（RGBA → PNG，保留原有公共导出签名）
export function encodePng(width, height, rgba) {
  return encodePngRaw(width, height, rgba, 6, 4);
}

export function encodePngRgb(width, height, rgb) {
  return encodePngRaw(width, height, rgb, 2, 3);
}

export function encodePngGray(width, height, gray) {
  return encodePngRaw(width, height, gray, 0, 1);
}
