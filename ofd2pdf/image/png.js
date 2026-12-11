// PNG 解析与直通：8 位不透明 RGB/灰度无隔行 PNG 直接透传 IDAT（ISO 32000-1 §7.4.4.4 Predictor 15），
// 避免解压、反滤波与重新 deflate；其余形态在 Node 侧走纯 JS 解码。
import { checkImageSize } from "./xobject.js";

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const readU32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

function parsePngChunks(bytes) {
  if (bytes.length < 24) throw new Error('非 PNG 图像');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('非 PNG 图像');
  let pos = 8, w = 0, h = 0, bitDepth = 8, colorType = 2, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (pos + 8 <= bytes.length) {
    const len = readU32(bytes, pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    pos += 12 + len;
    if (type === 'IHDR') {
      w = readU32(data, 0); h = readU32(data, 4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  return { w, h, bitDepth, colorType, interlace, palette, trns, idat };
}

function concatIdat(idat) {
  if (idat.length === 1) return idat[0];
  let totalLen = 0;
  for (let i = 0; i < idat.length; i++) totalLen += idat[i].length;
  const raw = new Uint8Array(totalLen);
  let off = 0;
  for (let i = 0; i < idat.length; i++) { raw.set(idat[i], off); off += idat[i].length; }
  return raw;
}

// 浏览器/Node 通用直通：非隔行 8 位不透明真彩/灰度 PNG 直接把 IDAT 原始 zlib 流写入 PDF，
// 由阅读器按 FlateDecode + Predictor 15（PNG Optimum）解码，零解压、零重压。
export function tryPassthroughPng(bytes) {
  const p = parsePngChunks(bytes);
  if (p.interlace !== 0 || p.bitDepth !== 8 || p.trns || !p.idat.length) return null;
  if (p.colorType !== 2 && p.colorType !== 0) return null;
  checkImageSize(p.w, p.h);
  const colors = p.colorType === 0 ? 1 : 3;
  return {
    w: p.w,
    h: p.h,
    data: concatIdat(p.idat),
    filter: 'FlateDecode',
    colorSpace: p.colorType === 0 ? 'DeviceGray' : 'DeviceRGB',
    decodeParms: { predictor: 15, colors, bitsPerComponent: 8, columns: p.w },
    smask: null
  };
}

// Node：PNG 解码为 RGB/RGBA（支持 8/16 位、灰/真彩/调色板/RGBA、tRNS、Adam7 隔行）
export function decodePng(bytes, zlib) {
  const { w, h, bitDepth, colorType, interlace, palette, trns, idat } = parsePngChunks(bytes);
  if (interlace !== 0 && interlace !== 1) throw new Error('PNG 隔行方式 ' + interlace + ' 不支持');
  if (bitDepth !== 8 && bitDepth !== 16) throw new Error('PNG 位深 ' + bitDepth + ' 不支持');
  if ([0, 2, 3, 4, 6].indexOf(colorType) < 0) throw new Error('PNG 颜色类型 ' + colorType + ' 不支持');
  checkImageSize(w, h);
  const rawIdat = concatIdat(idat);
  const inflated = zlib.inflateSync(Buffer.from(rawIdat.buffer, rawIdat.byteOffset, rawIdat.byteLength));
  const all = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
  const ch = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
  const depthBytes = bitDepth === 16 ? 2 : 1;
  const bpp = ch * depthBytes;
  const rowBytes = w * ch * depthBytes;
  // 逐行反滤波：把滤波器分支提到行外，减少每字节的分支与函数调用开销
  const readScanlines = (src, ph, passRowBytes) => {
    const buf = new Uint8Array(ph * passRowBytes);
    let prev = new Uint8Array(passRowBytes);
    for (let y = 0; y < ph; y++) {
      const f = all[src++];
      const rowOff = y * passRowBytes;
      const row = buf.subarray(rowOff, rowOff + passRowBytes);
      if (f === 0) {
        row.set(all.subarray(src, src + passRowBytes));
        src += passRowBytes;
      } else if (f === 1) {
        for (let x = 0; x < bpp; x++) row[x] = all[src++];
        for (let x = bpp; x < passRowBytes; x++) row[x] = (all[src++] + row[x - bpp]) & 0xff;
      } else if (f === 2) {
        for (let x = 0; x < passRowBytes; x++) row[x] = (all[src++] + prev[x]) & 0xff;
      } else if (f === 3) {
        for (let x = 0; x < bpp; x++) row[x] = (all[src++] + (prev[x] >> 1)) & 0xff;
        for (let x = bpp; x < passRowBytes; x++) row[x] = (all[src++] + ((row[x - bpp] + prev[x]) >> 1)) & 0xff;
      } else if (f === 4) {
        for (let x = 0; x < bpp; x++) row[x] = (all[src++] + prev[x]) & 0xff;
        for (let x = bpp; x < passRowBytes; x++) {
          const left = row[x - bpp];
          const up = prev[x];
          const ul = prev[x - bpp];
          const p = left + up - ul;
          const pa = p >= left ? p - left : left - p;
          const pb = p >= up ? p - up : up - p;
          const pc = p >= ul ? p - ul : ul - p;
          const pr = (pa <= pb && pa <= pc) ? left : (pb <= pc ? up : ul);
          row[x] = (all[src++] + pr) & 0xff;
        }
      } else {
        for (let x = 0; x < passRowBytes; x++) row[x] = all[src++];
      }
      prev = row;
    }
    return { buf, next: src };
  };
  let recon;
  if (interlace === 0) {
    recon = readScanlines(0, h, rowBytes).buf;
  } else {
    recon = new Uint8Array(h * rowBytes);
    // Adam7：7 个子图按 (x0,y0,dx,dy) 拆分，逐个子图反滤波后回填到完整图
    const PASSES = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
    let src = 0;
    for (const ps of PASSES) {
      const x0 = ps[0], y0 = ps[1], dx = ps[2], dy = ps[3];
      const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy);
      if (pw <= 0 || ph <= 0) continue; // 该子图没有像素
      const passRowBytes = pw * bpp;
      const r = readScanlines(src, ph, passRowBytes);
      src = r.next;
      const rBuf = r.buf;
      if (bpp === 4) {
        for (let py = 0; py < ph; py++) {
          let o = (y0 + py * dy) * rowBytes + x0 * 4;
          let po = py * passRowBytes;
          const step = dx * 4;
          for (let px = 0; px < pw; px++) {
            recon[o] = rBuf[po];
            recon[o + 1] = rBuf[po + 1];
            recon[o + 2] = rBuf[po + 2];
            recon[o + 3] = rBuf[po + 3];
            o += step;
            po += 4;
          }
        }
      } else {
        for (let py = 0; py < ph; py++) {
          const rowOff = (y0 + py * dy) * rowBytes;
          const pOff = py * passRowBytes;
          for (let px = 0; px < pw; px++) {
            const o = rowOff + (x0 + px * dx) * bpp;
            const po = pOff + px * bpp;
            for (let k = 0; k < bpp; k++) recon[o + k] = rBuf[po + k];
          }
        }
      }
    }
  }
  // 8 位不透明真彩 PNG 直接返回 RGB，避免先扩成 RGBA 再拆回 RGB 的双重拷贝
  if (colorType === 2 && bitDepth === 8 && !trns) {
    return { rgb: recon, w, h, hasAlpha: false };
  }
  // 8 位 RGBA PNG 的 recon 已是连续 RGBA 像素，直接复用省去逐像素重拷贝
  if (colorType === 6 && bitDepth === 8) {
    return { rgba: recon, w, h, hasAlpha: true };
  }
  // 展平为 RGBA（4 字节/像素），无透明像素时 hasAlpha=false（无需 SMask）
  const rgba = new Uint8Array(w * h * 4);
  let hasAlpha = false;
  // tRNS 透明色：灰/真彩单值匹配（8 位样本 = 16 位值/257；16 位样本取高字节）
  const u16 = o => (trns[o] << 8) | trns[o + 1];
  const grayKey = trns ? (bitDepth === 16 ? u16(0) >> 8 : Math.round(u16(0) / 257)) : -1;
  const rgbKey = trns && colorType === 2 ? [u16(0), u16(2), u16(4)].map(v => bitDepth === 16 ? v >> 8 : Math.round(v / 257)) : null;
  let o = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const base = y * rowBytes + x * bpp;
      let r, g, b, a = 255;
      if (colorType === 3) {
        const idx = recon[base];
        r = palette ? palette[idx * 3] : idx;
        g = palette ? palette[idx * 3 + 1] : idx;
        b = palette ? palette[idx * 3 + 2] : idx;
        if (trns) a = trns[idx] !== undefined ? trns[idx] : 255;
      } else if (colorType === 0) {
        r = g = b = recon[base];
        if (trns && recon[base] === grayKey) a = 0;
      } else if (colorType === 2) {
        r = recon[base]; g = recon[base + depthBytes]; b = recon[base + 2 * depthBytes];
        if (rgbKey && r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2]) a = 0;
      } else if (colorType === 4) {
        r = g = b = recon[base];
        a = recon[base + depthBytes];
      } else {
        r = recon[base]; g = recon[base + depthBytes]; b = recon[base + 2 * depthBytes];
        a = recon[base + 3 * depthBytes];
      }
      rgba[o++] = r; rgba[o++] = g; rgba[o++] = b; rgba[o++] = a;
      if (a < 255) hasAlpha = true;
    }
  }
  return { rgba, w, h, hasAlpha };
}
