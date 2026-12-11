// pdf.js 编译后字体对象的解析与 sfnt 头校验和修正（纯 Uint8Array，双端通用）。
import { crc32 } from "../core/platform.js";

function w16be(u8, off, v) {
  u8[off] = (v >>> 8) & 0xff;
  u8[off + 1] = v & 0xff;
}
function w32be(u8, off, v) {
  u8[off] = (v >>> 24) & 0xff;
  u8[off + 1] = (v >>> 16) & 0xff;
  u8[off + 2] = (v >>> 8) & 0xff;
  u8[off + 3] = v & 0xff;
}

export function parseCompiledFont(buffer) {
  if (!buffer || !buffer.byteLength) return null;
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  try {
    let off = 92; // OFFSET_STRINGS
    view.getUint32(off);
    off += 4;
    const out = {};
    const strs = ['fallbackName', 'loadedName', 'mimetype', 'name'];
    const dec = new TextDecoder();
    for (const s of strs) {
      const len = view.getUint32(off);
      off += 4;
      out[s] = dec.decode(bytes.subarray(off, off + len));
      off += len;
    }
    // 数值（ascent/defaultWidth/descent）在头部 3..27
    out.ascent = view.getFloat64(3);
    out.descent = view.getFloat64(19);
    // systemFontInfo
    let l = view.getUint32(off);
    off += 4 + l;
    // cssFontInfo
    l = view.getUint32(off);
    off += 4 + l;
    // data
    const dl = view.getUint32(off);
    off += 4;
    // 显式拷贝一份独立 Uint8Array，避免浏览器端原始 Worker 消息缓冲被回收/转移
    out.data = bytes.slice(off, off + dl);
    return out;
  } catch (e) {
    return null;
  }
}

export function rebuildSfnt(sfntVer, dirs) {
  const sorted = dirs.slice().sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const num = sorted.length;
  let sr = 1, es = 0; while (sr * 2 <= num) { sr *= 2; es++; }
  let cursor = 12 + num * 16;
  const entries = [];
  for (const d of sorted) {
    const len = d.data.length;
    entries.push({ tag: d.tag, data: d.data, chk: crc32(d.data), off: cursor, len });
    cursor += len + ((4 - (len % 4)) % 4);
  }
  const out = new Uint8Array(cursor);
  w32be(out, 0, sfntVer);
  w16be(out, 4, num);
  w16be(out, 6, sr * 16);
  w16be(out, 8, es);
  w16be(out, 10, (num - sr) * 16);
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const o = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[o + k] = e.tag.charCodeAt(k) & 0xff;
    w32be(out, o + 4, e.chk);
    w32be(out, o + 8, e.off);
    w32be(out, o + 12, e.len);
    out.set(e.data, e.off);
  }
  const hi = entries.findIndex((e) => e.tag === 'head');
  if (hi >= 0) {
    w32be(out, entries[hi].off + 8, 0);
    const adj = (0xb1b0afba - crc32(out)) >>> 0;
    w32be(out, entries[hi].off + 8, adj);
  }
  return out;
}
