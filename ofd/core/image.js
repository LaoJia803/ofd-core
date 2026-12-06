import { bytesToBase64, readEntrySync } from "./zip.js";
import { resolvePath } from "../shared/path.js";

// ==================== 图像解码 ====================
const TIFF_TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
// TIFF 宽高来自文件标签，必须先限制再分配内存；32MP 可覆盖约 400dpi 的 A4 扫描件
const TIFF_MAX_PIXELS = 32 * 1000 * 1000;
const TIFF_MAX_BMP_BYTES = 160 * 1000 * 1000; // 保持 160 * 1024 * 1024 下方对齐原值
const TIFF_MAX_BMP_BYTES_EXACT = 160 * 1024 * 1024;

function parseTiffTags(bytes) {
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const u16 = (o) =>
    le ? bytes[o] | (bytes[o + 1] << 8) : (bytes[o] << 8) | bytes[o + 1];
  const u32 = (o) =>
    le
      ? (bytes[o] |
          (bytes[o + 1] << 8) |
          (bytes[o + 2] << 16) |
          (bytes[o + 3] << 24)) >>>
        0
      : ((bytes[o] << 24) |
          (bytes[o + 1] << 16) |
          (bytes[o + 2] << 8) |
          bytes[o + 3]) >>>
        0;
  if (bytes.length < 8 || u16(2) !== 42) return null;
  const ifd = u32(4);
  if (ifd + 2 > bytes.length) return null;
  const cnt = u16(ifd);
  const tags = {};
  for (let i = 0; i < cnt; i++) {
    const eo = ifd + 2 + i * 12;
    if (eo + 12 > bytes.length) break;
    const tag = u16(eo),
      type = u16(eo + 2),
      c = u32(eo + 4);
    const tsz = TIFF_TYPE_SIZE[type] || 1;
    const off = tsz * c <= 4 ? eo + 8 : u32(eo + 8);
    const vals = [];
    if (type === 1 || type === 7) {
      for (let j = 0; j < c && off + j < bytes.length; j++)
        vals.push(bytes[off + j]);
    } else if (type === 3) {
      for (let j = 0; j < c && off + j * 2 + 1 < bytes.length; j++)
        vals.push(u16(off + j * 2));
    } else if (type === 4) {
      for (let j = 0; j < c && off + j * 4 + 3 < bytes.length; j++)
        vals.push(u32(off + j * 4));
    }
    tags[tag] = { vals, count: c };
  }
  return tags;
}

// 复用扁平 LZW 字典缓冲区，避免每条带重复分配 Uint8Array/JS 数组
const _lzwPrefix = new Int32Array(4096);
const _lzwSuffix = new Uint8Array(4096);
const _lzwFirst = new Uint8Array(4096);
const _lzwStack = new Uint8Array(4096);

function tiffLzwDecode(data, maxOut) {
  const dataLen = data.length;
  const out = new Uint8Array(maxOut);
  let outPos = 0;

  const prefix = _lzwPrefix;
  const suffix = _lzwSuffix;
  const first = _lzwFirst;
  const stack = _lzwStack;

  for (let i = 0; i < 256; i++) {
    prefix[i] = -1;
    suffix[i] = i;
    first[i] = i;
  }

  let bytePos = 0;
  let bitBuf = 0;
  let bitCnt = 0;
  let codeWidth = 9;
  let mask = 511;
  let next = 258;
  let prev = -1;

  for (;;) {
    while (bitCnt < codeWidth) {
      if (bytePos >= dataLen) return outPos === maxOut ? out : out.subarray(0, outPos);
      bitBuf = (bitBuf << 8) | data[bytePos++];
      bitCnt += 8;
    }
    const code = (bitBuf >>> (bitCnt - codeWidth)) & mask;
    bitCnt -= codeWidth;

    if (code === 256) {
      next = 258;
      codeWidth = 9;
      mask = 511;
      prev = -1;
      continue;
    }
    if (code === 257) break;

    let sp = 0;
    let cur;
    if (code < next) {
      cur = code;
    } else if (code === next && prev >= 0) {
      stack[sp++] = first[prev];
      cur = prev;
    } else {
      break;
    }

    while (cur >= 256) {
      stack[sp++] = suffix[cur];
      cur = prefix[cur];
    }
    const headChar = cur;
    stack[sp++] = headChar;

    if (outPos + sp > maxOut) return null;
    for (let k = sp - 1; k >= 0; k--) {
      out[outPos++] = stack[k];
    }

    if (prev >= 0 && next < 4096) {
      prefix[next] = prev;
      suffix[next] = headChar;
      first[next] = first[prev];
      next++;
      if (codeWidth === 9 && next >= 511) {
        codeWidth = 10;
        mask = 1023;
      } else if (codeWidth === 10 && next >= 1023) {
        codeWidth = 11;
        mask = 2047;
      } else if (codeWidth === 11 && next >= 2047) {
        codeWidth = 12;
        mask = 4095;
      }
    }
    prev = code;
  }
  return outPos === maxOut ? out : out.subarray(0, outPos);
}

function tiffToBmpDataUrl(bytes) {
  const tags = parseTiffTags(bytes);
  if (!tags) return null;
  const w = Math.floor(tags[256] ? tags[256].vals[0] : 0);
  const h = Math.floor(tags[257] ? tags[257].vals[0] : 0);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0)
    return null;
  if (w * h > TIFF_MAX_PIXELS) {
    console.warn(
      "[OFD] TIFF 尺寸过大，已跳过解码：" + w + "x" + h + " 像素",
    );
    return null;
  }
  const bps = tags[258] ? tags[258].vals : [8];
  if (bps.some((b) => b !== 8)) return null;
  const spp = Math.floor(tags[277] ? tags[277].vals[0] : bps.length);
  if (!Number.isInteger(spp) || spp < 1 || spp > 4) return null;
  const comp = tags[259] ? tags[259].vals[0] : 1;
  if (comp !== 1 && comp !== 5) return null;
  const photo = tags[262] ? tags[262].vals[0] : 1;
  const planar = tags[284] ? tags[284].vals[0] : 1;
  if (planar !== 1) return null;
  let rowsPerStrip = Math.floor(tags[278] ? tags[278].vals[0] : h);
  if (!Number.isInteger(rowsPerStrip) || rowsPerStrip <= 0) rowsPerStrip = h;
  const offsets = tags[273] ? tags[273].vals : [];
  const counts = tags[279] ? tags[279].vals : [];
  if (!offsets.length || !counts.length) return null;
  const predictor = tags[317] ? tags[317].vals[0] : 1;
  const cmap =
    photo === 3 && tags[320] && tags[320].vals.length >= 768
      ? tags[320].vals
      : null;
  const rowBytes = w * spp;
  const rowSize = Math.floor((w * 24 + 31) / 32) * 4;
  const dataSize = rowSize * h;
  if (54 + dataSize > TIFF_MAX_BMP_BYTES_EXACT) {
    console.warn(
      "[OFD] TIFF 解码后体积过大，已跳过：" + (54 + dataSize) + " 字节",
    );
    return null;
  }

  // 直接按 BMP 自底向上、BGR 顺序写入输出缓冲，省去中间 w*h*3 RGB 缓冲与二次拷贝
  const buf = new Uint8Array(54 + dataSize);
  buf[0] = 0x42;
  buf[1] = 0x4d;
  const dv = new DataView(buf.buffer);
  dv.setUint32(2, buf.length, true);
  dv.setUint32(10, 54, true);
  dv.setUint32(14, 40, true);
  dv.setInt32(18, w, true);
  dv.setInt32(22, h, true);
  dv.setUint16(26, 1, true);
  dv.setUint16(28, 24, true);
  dv.setUint32(34, dataSize, true);

  const stripCount = Math.min(offsets.length, counts.length);
  for (let s = 0; s < stripCount; s++) {
    const rowsThis = Math.min(rowsPerStrip, h - s * rowsPerStrip);
    if (rowsThis <= 0) break;
    const off = offsets[s];
    const cnt = counts[s];
    if (off < 0 || cnt <= 0 || off + cnt > bytes.length) continue;
    const raw = bytes.subarray(off, off + cnt);
    const maxOut = rowBytes * rowsThis;
    const px =
      comp === 5
        ? tiffLzwDecode(raw, maxOut)
        : predictor === 2
          ? new Uint8Array(raw)
          : raw;
    if (!px || px.length < maxOut) continue;
    if (predictor === 2) {
      for (let r = 0; r < rowsThis; r++) {
        const base = r * rowBytes;
        for (let x = 1; x < w; x++) {
          const cur = base + x * spp,
            prv = base + (x - 1) * spp;
          for (let c = 0; c < spp; c++)
            px[cur + c] = (px[cur + c] + px[prv + c]) & 0xff;
        }
      }
    }
    for (let r = 0; r < rowsThis; r++) {
      const y = s * rowsPerStrip + r;
      const srcOff = r * rowBytes;
      let o = 54 + (h - 1 - y) * rowSize;
      for (let x = 0; x < w; x++) {
        const p = srcOff + x * spp;
        let cr, cg, cb;
        if (photo === 2) {
          cr = px[p];
          cg = px[p + 1];
          cb = px[p + 2];
        } else if (cmap) {
          const idx = px[p];
          cr = cmap[idx];
          cg = cmap[256 + idx];
          cb = cmap[512 + idx];
        } else {
          const g = px[p];
          cr = cg = cb = g;
        }
        if (spp >= 4 && px[p + 3] < 255) {
          const a = px[p + 3] / 255;
          const inv = 255 * (1 - a);
          cr = cr * a + inv;
          cg = cg * a + inv;
          cb = cb * a + inv;
        }
        buf[o++] = cb;
        buf[o++] = cg;
        buf[o++] = cr;
      }
    }
  }
  return "data:image/bmp;base64," + bytesToBase64(buf);
}

export function ensureImageDataUrlSync(mm) {
  if (!mm || !mm.mediaFile || mm.dataUrl) return mm && mm.dataUrl;
  const zip = mm._zip;
  if (!zip) return null;
  try {
    const imgPath = resolvePath(mm.baseDir + "/_.x", mm.mediaFile);
    const bytes = readEntrySync(zip, imgPath);
    if (bytes) {
      const ext = (mm.mediaFile.match(/\.[^./]+$/) || [""])[0].slice(1);
      const fmt = (mm.format || ext || "").toUpperCase();
      if (fmt === "TIF" || fmt === "TIFF") {
        mm.dataUrl = tiffToBmpDataUrl(bytes);
      } else {
        const mime =
          fmt === "JPEG" || fmt === "JPG"
            ? "image/jpeg"
            : fmt === "BMP"
              ? "image/bmp"
              : fmt === "GIF"
                ? "image/gif"
                : "image/png";
        mm.dataUrl = "data:" + mime + ";base64," + bytesToBase64(bytes);
      }
    }
  } catch (e) {
    console.warn("[OFD] 图像资源 " + (mm.mediaFile || "") + " 解码失败", e);
  }
  return mm.dataUrl;
}

export async function ensureImageDataUrl(mm) {
  return ensureImageDataUrlSync(mm);
}
