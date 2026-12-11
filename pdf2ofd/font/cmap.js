// 内嵌字体的 cmap 处理与 Mac(1/0) 子表补齐（纯 Uint8Array，双端通用）。
import { rebuildSfnt } from "./sfnt.js";

function u16be(b, o) {
  return (b[o] << 8) | b[o + 1];
}
function i16be(b, o) {
  const v = (b[o] << 8) | b[o + 1];
  return v & 0x8000 ? v - 0x10000 : v;
}
function u32be(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function w16be(b, o, v) {
  b[o] = (v >>> 8) & 0xff;
  b[o + 1] = v & 0xff;
}
function w32be(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}
function readTag4(b, o) {
  return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
}

export function buildFontCmap(buf) {
  const map = new Map();
  try {
    if (!buf || buf.length < 12) return map;
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const numTables = u16be(u8, 4);
    let cm = null;
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      if (readTag4(u8, o) !== 'cmap') continue;
      const off = u32be(u8, o + 8);
      const len = u32be(u8, o + 12);
      cm = u8.subarray(off, off + len);
      break;
    }
    if (!cm || cm.length < 4) return map;
    const n = u16be(cm, 2);
    let fmt4 = -1;
    let fmt12 = -1;
    for (let i = 0; i < n; i++) {
      const r = 4 + i * 8;
      const plat = u16be(cm, r);
      const enc = u16be(cm, r + 2);
      const off = u32be(cm, r + 4);
      if (off + 2 > cm.length) continue;
      const fmt = u16be(cm, off);
      if (fmt === 4 && (fmt4 < 0 || (plat === 3 && enc === 1))) fmt4 = off;
      else if (fmt === 12 && fmt12 < 0) fmt12 = off;
    }
    if (fmt4 >= 0) return readFmt4(cm, fmt4);
    if (fmt12 >= 0) {
      const nGroups = u32be(cm, fmt12 + 12);
      for (let g = 0; g < nGroups; g++) {
        const o = fmt12 + 16 + g * 12;
        if (o + 12 > cm.length) break;
        const start = u32be(cm, o);
        const end = u32be(cm, o + 4);
        const gid = u32be(cm, o + 8);
        const hi = Math.min(end, start + 0xffff);
        for (let c = start; c <= hi; c++) map.set(c, gid + (c - start));
      }
    }
  } catch (e) {
    return map;
  }
  return map;
}

export function ensureMacCmap(buf) {
  try {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const sfntVer = u32be(u8, 0);
    const numTables = u16be(u8, 4);
    const dirs = [];
    let cmapOff = -1;
    for (let i = 0; i < numTables; i++) {
      const o = 12 + i * 16;
      const tag = readTag4(u8, o);
      const off = u32be(u8, o + 8);
      const len = u32be(u8, o + 12);
      dirs.push({ tag, data: u8.subarray(off, off + len) });
      if (tag === 'cmap') cmapOff = off;
    }
    if (cmapOff < 0) return u8;
    const cmap = dirs.find((d) => d.tag === 'cmap').data;
    const n = u16be(cmap, 2);
    let winAbs = -1, macAbs = -1;
    for (let i = 0; i < n; i++) {
      const r = 4 + i * 8;
      const p = u16be(cmap, r), e = u16be(cmap, r + 2), off = u32be(cmap, r + 4);
      if (p === 3 && e === 1) winAbs = off;
      if (p === 1 && e === 0) macAbs = off;
    }
    if (macAbs >= 0) return u8; // 已有 Mac 子表
    if (winAbs < 0 || u16be(cmap, winAbs) !== 4) return u8; // 只处理 format-4 Win 表
    const map = readFmt4(cmap, winAbs);
    if (!map.size) return u8;
    const macSub = buildFmt4(map);
    if (!macSub) return u8;
    const winSub = cmap.subarray(winAbs);
    const newCmap = buildCmap(winSub, macSub);
    const cmapDir = dirs.find((d) => d.tag === 'cmap');
    cmapDir.data = newCmap;
    return rebuildSfnt(sfntVer, dirs);
  } catch (e) {
    return buf;
  }
}

export function readFmt4(buf, off) {
  const map = new Map();
  const segX2 = u16be(buf, off + 6), sc = segX2 / 2, base = off + 14;
  const end = [], start = [], delta = [], range = [];
  for (let i = 0; i < sc; i++) end.push(u16be(buf, base + i * 2));
  for (let i = 0; i < sc; i++) start.push(u16be(buf, base + segX2 + 2 + i * 2));
  for (let i = 0; i < sc; i++) delta.push(i16be(buf, base + segX2 * 2 + 2 + i * 2));
  const rangeBase = base + segX2 * 3 + 2;
  for (let i = 0; i < sc; i++) range.push(u16be(buf, rangeBase + i * 2));
  for (let s = 0; s < sc; s++) {
    if (start[s] === 0xFFFF) continue;
    for (let c = start[s]; c <= end[s]; c++) {
      let gid;
      if (range[s] === 0) gid = (c + delta[s]) & 0xFFFF;
      else {
        const gi = rangeBase + s * 2 + range[s] + (c - start[s]) * 2;
        if (gi + 1 < buf.length) { gid = u16be(buf, gi); if (gid !== 0) gid = (gid + delta[s]) & 0xFFFF; }
        else gid = 0;
      }
      if (gid) map.set(c, gid);
    }
  }
  return map;
}

export function buildFmt4(map) {
  const codes = [...map.keys()].filter((c) => c <= 0xFFFF && c !== 0xFFFF).sort((a, b) => a - b);
  if (!codes.length) return null;
  const segs = [];
  let s = codes[0], p = codes[0];
  for (let i = 1; i < codes.length; i++) {
    if (codes[i] === p + 1) p = codes[i];
    else { segs.push([s, p]); s = codes[i]; p = codes[i]; }
  }
  segs.push([s, p]); segs.push([0xFFFF, 0xFFFF]);
  const sc = segs.length, segX2 = sc * 2;
  const end = [], start = [], delta = [], gidArr = [];
  for (let i = 0; i < sc; i++) {
    const [a, b] = segs[i]; end.push(b); start.push(a);
    if (a === 0xFFFF) { delta.push(1); gidArr.push(null); continue; }
    const delta0 = ((map.get(a) || 0) - a) & 0xFFFF;
    let uniform = true;
    for (let c = a; c <= b; c++) if ((map.get(c) || 0) !== ((c + delta0) & 0xFFFF)) { uniform = false; break; }
    if (uniform) { delta.push(delta0); gidArr.push(null); }
    else {
      delta.push(0);
      const arr = []; for (let c = a; c <= b; c++) arr.push(map.get(c) || 0);
      gidArr.push(arr);
    }
  }
  const gidTotal = gidArr.reduce((n, r) => n + (r ? r.length : 0), 0);
  const size = 16 + segX2 * 4 + gidTotal * 2;
  const sub = new Uint8Array(size);
  w16be(sub, 0, 4); w16be(sub, 2, size); w16be(sub, 6, segX2); w16be(sub, 8, 1);
  let o = 14;
  end.forEach((v) => { w16be(sub, o, v); o += 2; });
  o += 2; // reservedPad
  start.forEach((v) => { w16be(sub, o, v); o += 2; });
  delta.forEach((v) => { w16be(sub, o, v & 0xFFFF); o += 2; });
  const rangeOffsetPos = o;
  const gidStart = rangeOffsetPos + sc * 2;
  let cursor = gidStart;
  for (let i = 0; i < sc; i++) {
    if (gidArr[i]) { gidArr[i].forEach((g) => { w16be(sub, cursor, g); cursor += 2; }); }
  }
  for (let i = 0; i < sc; i++) {
    let gs = gidStart;
    for (let t = 0; t < i; t++) if (gidArr[t]) gs += gidArr[t].length * 2;
    const iro = gidArr[i] ? gs - (rangeOffsetPos + i * 2) : 0;
    w16be(sub, rangeOffsetPos + i * 2, iro);
  }
  return sub;
}

export function buildCmap(winSub, macSub) {
  const recs = [{ p: 1, e: 0, sub: macSub }, { p: 3, e: 1, sub: winSub }];
  const header = 4 + recs.length * 8;
  let total = header;
  for (const r of recs) { r.off = total; total += r.sub.length + ((4 - (r.sub.length % 4)) % 4); }
  const out = new Uint8Array(total);
  w16be(out, 0, 0); w16be(out, 2, recs.length);
  recs.forEach((r, i) => { const o = 4 + i * 8; w16be(out, o, r.p); w16be(out, o + 2, r.e); w32be(out, o + 4, r.off); });
  recs.forEach((r) => out.set(r.sub, r.off));
  return out;
}
