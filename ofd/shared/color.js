import { attr } from "./xml.js";

// ==================== 颜色 ====================
// "156 82 35" | "#9C5223" | "#ee #20 #25" | "255"(灰度)
// ColorSpace 支持 GRAY / RGB / CMYK，以及调色板（<Color Index="n">）。
export function parseColorComponents(str) {
  if (!str) return [];
  const s = String(str);
  const n = s.length;
  const out = [];
  let i = 0;
  while (i < n) {
    while (i < n && s.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && s.charCodeAt(i) > 32) i++;
    if (s.charCodeAt(start) === 35) {
      // '#'
      const v = parseInt(s.slice(start + 1, i), 16);
      out.push(isNaN(v) ? 0 : v);
    } else {
      const v = parseFloat(s.slice(start, i));
      out.push(isNaN(v) ? 0 : v);
    }
  }
  return out;
}

// 快速解析 8-bit RGB 常见路径（支持直接从原字符串区间解析，避免分配中间子串与数组）
export function fastParseRgb8Slice(str, i, n, a) {
  let c0 = 0, c1 = 0, c2 = 0;
  let count = 0;
  while (i < n) {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    if (count >= 3) return null;
    let v = 0;
    let neg = false;
    const cc0 = str.charCodeAt(i);
    if (cc0 === 45) {
      neg = true;
      i++;
    } else if (cc0 === 43) {
      i++;
    }
    const digitStart = i;
    while (i < n) {
      const cc = str.charCodeAt(i);
      if (cc >= 48 && cc <= 57) {
        v = v * 10 + (cc - 48);
        i++;
      } else if (cc <= 32) {
        break;
      } else {
        return null;
      }
    }
    if (i === digitStart) return null;
    if (neg) v = 0;
    else if (v > 255) v = 255;
    if (count === 0) c0 = v;
    else if (count === 1) c1 = v;
    else c2 = v;
    count++;
  }
  if (count === 0) return null;
  return { r: c0, g: c1, b: c2, a };
}

function fastParseRgb8(str, a) {
  return fastParseRgb8Slice(str, 0, str.length, a);
}

export function colorFromComponents(vals, cs, a) {
  const type = ((cs && cs.type) || "RGB").toUpperCase();
  const bits = cs && +cs.bits > 0 ? +cs.bits : 8;
  const max = bits === 8 ? 255 : Math.pow(2, bits) - 1;
  const len = vals.length;
  const ch = new Array(len);
  for (let i = 0; i < len; i++) {
    const v = vals[i];
    const n = v < 0 ? 0 : v > max ? max : v;
    ch[i] = max === 255 ? Math.round(n) : Math.round((n * 255) / max);
  }
  if (type === "GRAY") {
    const g = len ? ch[0] : 0;
    return { r: g, g, b: g, a };
  }
  if (type === "CMYK") {
    const c = len > 0 ? ch[0] : 0;
    const m = len > 1 ? ch[1] : 0;
    const y = len > 2 ? ch[2] : 0;
    const k = len > 3 ? ch[3] : 0;
    // 简单 CMYK→RGB（不做 ICC 色彩管理）
    return {
      r: Math.round(255 * (1 - c / 255) * (1 - k / 255)),
      g: Math.round(255 * (1 - m / 255) * (1 - k / 255)),
      b: Math.round(255 * (1 - y / 255) * (1 - k / 255)),
      a,
    };
  }
  return {
    r: len > 0 ? ch[0] : 0,
    g: len > 1 ? ch[1] : 0,
    b: len > 2 ? ch[2] : 0,
    a,
  };
}

export function resolveColorValues(val, alpha, csId, index, res, defaultCs) {
  let a = 1;
  if (alpha !== null && alpha !== "") {
    const af = parseFloat(alpha) / 255;
    a = af < 0 ? 0 : af > 1 ? 1 : af;
  }
  const cid = csId || defaultCs || "";
  const cs =
    res && res.colorSpaces && cid != null ? res.colorSpaces[cid] : null;
  if (index !== null && index !== "" && cs && cs.palette) {
    const entry = cs.palette[parseInt(index, 10)];
    if (entry) return colorFromComponents(entry, cs, a);
  }
  if (!val) return { r: 0, g: 0, b: 0, a };
  if (!cs || (((cs.type || "RGB").toUpperCase() === "RGB") && (!(cs.bits > 0) || +cs.bits === 8))) {
    const fast = fastParseRgb8(val, a);
    if (fast) return fast;
  }
  return colorFromComponents(parseColorComponents(val), cs, a);
}

export function parseColor(el, res, defaultCs) {
  if (!el) return null;
  return resolveColorValues(
    attr(el, "Value"),
    attr(el, "Alpha"),
    attr(el, "ColorSpace"),
    attr(el, "Index"),
    res,
    defaultCs,
  );
}

const _colorCache = new Map();
export function colorToCss(c) {
  if (!c) return "#000";
  const key = c.r + "," + c.g + "," + c.b + "," + c.a;
  let css = _colorCache.get(key);
  if (css !== undefined) return css;
  css =
    c.a < 1
      ? `rgba(${c.r},${c.g},${c.b},${c.a})`
      : `rgb(${c.r},${c.g},${c.b})`;
  if (_colorCache.size >= 256) _colorCache.clear(); // 简单防膨胀
  _colorCache.set(key, css);
  return css;
}
