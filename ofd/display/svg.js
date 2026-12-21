import { ensureImageDataUrlSync } from "../core/image.js";
import { parsePageSync } from "../core/page.js";
import { escapeXml, expandDelta } from "../core/parser.js";
import { getFontCmap, mapFontFamily } from "./font.js";
import { colorToCss } from "../shared/color.js";
import { LRUCache } from "../shared/lru.js";

// ==================== SVG 元素渲染 ====================
// 把解析后的页面图元（路径 / 文字 / 图像 / 印章 / 注解）转成 SVG 片段。
const ABBR_PATH_CACHE_MAX = 4096;
const abbrPathCache = new LRUCache(ABBR_PATH_CACHE_MAX);

function isNumSlice(s, start, end) {
  let i = start;
  if (i >= end) return false;
  let cc = s.charCodeAt(i);
  if (cc === 43 || cc === 45) {
    i++;
    if (i >= end) return false;
  }
  let hasDigit = false;
  while (i < end) {
    cc = s.charCodeAt(i);
    if (cc >= 48 && cc <= 57) {
      hasDigit = true;
      i++;
    } else break;
  }
  if (i < end && s.charCodeAt(i) === 46) {
    i++;
    while (i < end) {
      cc = s.charCodeAt(i);
      if (cc >= 48 && cc <= 57) {
        hasDigit = true;
        i++;
      } else break;
    }
  }
  if (!hasDigit) return false;
  if (i < end) {
    cc = s.charCodeAt(i);
    if (cc === 101 || cc === 69) {
      i++;
      if (i < end) {
        cc = s.charCodeAt(i);
        if (cc === 43 || cc === 45) i++;
      }
      if (i >= end) return false;
      let expDigit = false;
      while (i < end) {
        cc = s.charCodeAt(i);
        if (cc >= 48 && cc <= 57) {
          expDigit = true;
          i++;
        } else return false;
      }
      if (!expDigit) return false;
    } else {
      return false;
    }
  }
  return i === end;
}

function abbreviatedToSvgPath(abbr) {
  if (!abbr) return "";
  const cached = abbrPathCache.get(abbr);
  if (cached !== undefined) return cached;
  const n = abbr.length;
  const out = [];
  let i = 0;
  let inCmd = false;
  while (i < n) {
    while (i < n && abbr.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const tokStart = i;
    while (i < n && abbr.charCodeAt(i) > 32) i++;
    const tokLen = i - tokStart;
    const c0 = abbr.charCodeAt(tokStart);
    if (c0 === 67 && tokLen === 1) {
      out.push("Z");
      inCmd = false;
    } else if (
      c0 === 77 ||
      c0 === 76 ||
      c0 === 81 ||
      c0 === 66 ||
      c0 === 65 ||
      c0 === 83
    ) {
      out.push(
        c0 === 66
          ? "C"
          : c0 === 83
            ? "M"
            : c0 === 77
              ? "M"
              : c0 === 76
                ? "L"
                : c0 === 81
                  ? "Q"
                  : "A",
      );
      inCmd = true;
    } else if (inCmd && isNumSlice(abbr, tokStart, i)) {
      out.push(abbr.slice(tokStart, i));
    } else {
      inCmd = false;
    }
  }
  const d = out.join(" ");
  abbrPathCache.set(abbr, d);
  return d;
}

// DashPattern 只允许数字序列（空格或逗号分隔），防止属性值逃逸
const DASH_TOKEN_RE = /^[-+]?(?:\d*\.?\d+)(?:[eE][-+]?\d+)?$/;
function safeDashPattern(value) {
  if (!value) return "";
  const tokens = String(value).trim().split(/[\s,]+/);
  if (!tokens.length || !tokens[0]) return "";
  for (let i = 0; i < tokens.length; i++)
    if (!DASH_TOKEN_RE.test(tokens[i])) return "";
  return tokens.join(" ");
}

let _gradSeq = 0;
function buildGradient(gradient) {
  if (!gradient || !gradient.stops || !gradient.stops.length) return null;
  // ID 只由引擎生成，绝不拼接文档里的 ID（后者可用于属性注入）
  const id = "ofd-grad-" + (++_gradSeq);
  const clamp01 = (v) =>
    v == null || isNaN(v) ? 0 : Math.max(0, Math.min(1, v));
  const stops = gradient.stops
    .map((s) => {
      const c = s.color || { r: 0, g: 0, b: 0, a: 1 };
      const op = c.a != null ? c.a : 1;
      return `<stop offset="${clamp01(s.pos)}" stop-color="${colorToCss({ r: c.r, g: c.g, b: c.b, a: 1 })}"${op < 1 ? ` stop-opacity="${op}"` : ""}/>`;
    })
    .join("");
  const spread = /repeat/i.test(gradient.extend)
    ? "repeat"
    : /reflect/i.test(gradient.extend)
      ? "reflect"
      : "pad";
  let def;
  if (gradient.kind === "axial") {
    const s = gradient.start || [],
      e = gradient.end || [];
    def = `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${s[0] || 0}" y1="${s[1] || 0}" x2="${e[0] || 0}" y2="${e[1] || 0}" spreadMethod="${spread}">${stops}</linearGradient>`;
  } else {
    const e =
      gradient.end && gradient.end.length >= 3
        ? gradient.end
        : gradient.start || [];
    def = `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="${e[0] || 0}" cy="${e[1] || 0}" r="${e[2] || 0}" spreadMethod="${spread}">${stops}</radialGradient>`;
  }
  return { id, def };
}

// ==================== 对象级裁剪 ====================
// Clips 采用对象空间坐标系；多个 Clip 取交集，一个 Clip 内的多个 Area 取并集。
// TransFlag=true 时裁剪区受图元自身 CTM 影响（在 placement 组内引用）；
// false 时只受 Boundary 平移影响（在 placement 组外引用，祖先 CTM 仍自然生效）。
let _clipSeq = 0;
function areaToClipSvg(area, outerTransform, res) {
  const parts = [];
  const areaTf = area.ctm ? `matrix(${area.ctm.join(" ")}) ` : "";
  for (const p of area.paths || []) {
    const d = abbreviatedToSvgPath(p.abbr);
    if (!d) continue;
    let tf = outerTransform + areaTf;
    if (p.boundary && (p.boundary.x || p.boundary.y))
      tf += `translate(${p.boundary.x} ${p.boundary.y}) `;
    if (p.ctm) tf += `matrix(${p.ctm.join(" ")}) `;
    const rule = p.rule === "Even-Odd" ? ' clip-rule="evenodd"' : "";
    parts.push(
      `<path d="${d}"${rule}${tf.trim() ? ` transform="${tf.trim()}"` : ""}/>`,
    );
  }
  for (const t of area.texts || []) {
    const built = buildTextObject(t, res);
    if (!built) continue;
    parts.push(
      `<g transform="${outerTransform}${areaTf}"><g transform="${built.transform}">${built.inner}</g></g>`,
    );
  }
  return parts.join("");
}
function applyClips(inner, transform, clips, boundary, res) {
  const placed = `<g transform="${transform}">${inner}</g>`;
  if (!clips || !clips.length) return placed;
  const defs = [];
  const inside = [];
  const outside = [];
  for (const clip of clips) {
    const id = "ofd-clip-" + (++_clipSeq);
    const outer = clip.transFlag
      ? ""
      : `translate(${boundary.x} ${boundary.y}) `;
    const paths = clip.areas
      .map((a) => areaToClipSvg(a, outer, res))
      .join("");
    if (!paths) continue;
    defs.push(
      `<clipPath id="${id}" clipPathUnits="userSpaceOnUse">${paths}</clipPath>`,
    );
    (clip.transFlag ? inside : outside).push(id);
  }
  if (!defs.length) return placed;
  let local = inner;
  for (const id of inside) local = `<g clip-path="url(#${id})">${local}</g>`;
  let out = `<g transform="${transform}">${local}</g>`;
  for (const id of outside) out = `<g clip-path="url(#${id})">${out}</g>`;
  return `<defs>${defs.join("")}</defs>${out}`;
}

const LINE_CAPS = ["butt", "round", "square"];
const LINE_JOINS = ["miter", "round", "bevel"];

function buildPathObject(obj, res) {
  const d = abbreviatedToSvgPath(obj.abbreviatedData);
  if (!d) return null;
  const b = obj.boundary;
  let transform = `translate(${b.x} ${b.y})`;
  if (obj.ctm) transform += ` matrix(${obj.ctm.join(" ")})`;
  const dp = obj.drawParam ? res.drawParams[obj.drawParam] : null;
  let lineWidth =
    obj.lineWidth != null
      ? obj.lineWidth
      : dp && dp.lineWidth != null
        ? dp.lineWidth
        : 0.7;
  if (!isFinite(lineWidth) || lineWidth < 0) lineWidth = 0.7;
  const strokeColor = obj.strokeColor || (dp && dp.strokeColor) || null;
  const fillColor = obj.fillColor || (dp && dp.fillColor) || null;
  const fillGrad = obj.fillGradient || (dp && dp.fillGradient) || null;
  const strokeGrad = obj.strokeGradient || (dp && dp.strokeGradient) || null;

  const defs = [];
  let attrs = "";
  if (obj.fill) {
    if (fillGrad) {
      const g = buildGradient(fillGrad);
      if (g) {
        attrs += ` fill="url(#${g.id})"`;
        defs.push(g.def);
      } else attrs += ' fill="none"';
    } else if (fillColor) attrs += ` fill="${colorToCss(fillColor)}"`;
    else attrs += ' fill="none"';
  } else attrs += ' fill="none"';
  if (obj.rule === "Even-Odd") attrs += ' fill-rule="evenodd"';
  if (obj.stroke) {
    if (strokeGrad) {
      const g = buildGradient(strokeGrad);
      if (g) {
        attrs += ` stroke="url(#${g.id})"`;
        defs.push(g.def);
      } else {
        attrs += ` stroke="${colorToCss(strokeColor || fillColor || { r: 0, g: 0, b: 0, a: 1 })}"`;
      }
    } else {
      attrs += ` stroke="${colorToCss(strokeColor || fillColor || { r: 0, g: 0, b: 0, a: 1 })}"`;
    }
    attrs += ` stroke-width="${lineWidth}"`;
    const dashRaw =
      obj.dash != null && obj.dash !== "" ? obj.dash : dp && dp.dashPattern;
    if (dashRaw) {
      const dash = safeDashPattern(dashRaw);
      if (dash) attrs += ` stroke-dasharray="${dash}"`;
    }
    if (dp) {
      const cap = LINE_CAPS[+dp.cap];
      if (cap) attrs += ` stroke-linecap="${cap}"`;
      const join = LINE_JOINS[+dp.join];
      if (join) attrs += ` stroke-linejoin="${join}"`;
      if (dp.dashOffset != null && isFinite(dp.dashOffset))
        attrs += ` stroke-dashoffset="${dp.dashOffset}"`;
    }
    // OFD 的 MiterLimit 默认值是 3.528，SVG 是 4；未声明时也要显式对齐
    const miter =
      dp && dp.miterLimit != null && isFinite(dp.miterLimit)
        ? dp.miterLimit
        : !dp || dp.join == null || +dp.join === 0
          ? 3.528
          : null;
    if (miter != null) attrs += ` stroke-miterlimit="${miter}"`;
  }
  return {
    transform,
    inner: `${defs.length ? `<defs>${defs.join("")}</defs>` : ""}<path d="${d}"${attrs}/>`,
  };
}

function hasSurrogatePair(s) {
  for (let i = 0; i < s.length; i++) {
    const cc = s.charCodeAt(i);
    if (cc >= 0xd800 && cc <= 0xdbff) return true;
  }
  return false;
}

// 流式展开 DeltaX/DeltaY 直接写入坐标数组，避免常规水平文本分配中间 expandDelta 数组
function fillCoordsFromDelta(outArr, charLen, v0, deltaStr, hScale) {
  let v = v0;
  const scale = hScale !== 1;
  if (!deltaStr) {
    const s = (scale ? v / hScale : v).toFixed(4);
    for (let i = 0; i < charLen; i++) outArr[i] = s;
    return;
  }
  const n = deltaStr.length;
  let p = 0;
  let repLeft = 0;
  let repVal = 0;
  for (let i = 0; i < charLen; i++) {
    outArr[i] = (scale ? v / hScale : v).toFixed(4);
    if (i + 1 >= charLen) break;
    if (repLeft > 0) {
      v += repVal;
      repLeft--;
      continue;
    }
    while (p < n) {
      while (p < n && deltaStr.charCodeAt(p) <= 32) p++;
      if (p >= n) break;
      const c = deltaStr.charCodeAt(p);
      if (
        (c === 103 || c === 71) &&
        (p + 1 >= n || deltaStr.charCodeAt(p + 1) <= 32)
      ) {
        p++;
        while (p < n && deltaStr.charCodeAt(p) <= 32) p++;
        let s = p;
        while (p < n && deltaStr.charCodeAt(p) > 32) p++;
        const cnt = parseInt(deltaStr.slice(s, p), 10);
        while (p < n && deltaStr.charCodeAt(p) <= 32) p++;
        s = p;
        while (p < n && deltaStr.charCodeAt(p) > 32) p++;
        const val = parseFloat(deltaStr.slice(s, p));
        if (cnt > 0) {
          v += val;
          repLeft = cnt - 1;
          repVal = val;
          break;
        }
      } else {
        const s = p;
        while (p < n && deltaStr.charCodeAt(p) > 32) p++;
        v += parseFloat(deltaStr.slice(s, p));
        break;
      }
    }
  }
}

// 渲染单个 TextCode 的 tspan 片段。
// 「无轮廓字符」的判定：**cmap 与 Glyphs 双重确认**，缺一不可。
function buildTextCodeParts(
  tc,
  ox0,
  oy0,
  hScale,
  readDirection,
  charDirection,
  cmap,
  glyphMap,
) {
  const txt = tc.text;
  if (!txt) return "";
  const isBmp = !hasSurrogatePair(txt);
  const chars = isBmp ? null : Array.from(txt);
  const charLen = isBmp ? txt.length : chars.length;

  let draw = null;
  let anySkip = false;
  if (cmap) {
    const codeStart = tc.codeStart || 0;
    draw = new Array(charLen);
    for (let i = 0; i < charLen; i++) {
      const cp = isBmp ? txt.charCodeAt(i) : chars[i].codePointAt(0);
      let ok = true;
      if (!cmap.has(cp)) {
        const gid = glyphMap ? glyphMap[codeStart + i] : undefined;
        const isPlaceholder = gid === undefined || gid === 1;
        ok = !isPlaceholder;
      }
      draw[i] = ok;
      if (!ok) anySkip = true;
    }
  }

  const vertical = readDirection === 90 || readDirection === 270;
  const rot =
    charDirection && charDirection % 360
      ? charDirection
      : vertical
        ? readDirection
        : 0;

  // 常规水平 LTR 快路径：直接流式消费 DeltaX/DeltaY，不分配中间数组
  if (!vertical && !anySkip && !rot && readDirection !== 180) {
    let xs;
    if (charLen === 1 || !tc.deltaX) {
      // 无 DeltaX 时只给起始 x，让浏览器与 ofd2pdf 按字形自然宽度推进，避免多字叠印在同一点
      xs = (hScale !== 1 ? ox0 / hScale : ox0).toFixed(4);
    } else {
      const xsArr = new Array(charLen);
      fillCoordsFromDelta(xsArr, charLen, ox0, tc.deltaX, hScale);
      xs = xsArr.join(" ");
    }
    let ys;
    if (!tc.deltaY) {
      const yStr = oy0.toFixed(4);
      ys = charLen === 1 ? yStr : (yStr + " ").repeat(charLen - 1) + yStr;
    } else if (charLen === 1) {
      ys = oy0.toFixed(4);
    } else {
      const ysArr = new Array(charLen);
      fillCoordsFromDelta(ysArr, charLen, oy0, tc.deltaY, 1);
      ys = ysArr.join(" ");
    }
    return `<tspan x="${xs}" y="${ys}">${escapeXml(txt)}</tspan>`;
  }

  const dxArr = tc.deltaX ? expandDelta(tc.deltaX) : null;
  const dyArr = tc.deltaY ? expandDelta(tc.deltaY) : null;
  const dxLen = dxArr ? dxArr.length : 0;
  const dyLen = dyArr ? dyArr.length : 0;
  const invHScale = hScale !== 1 ? 1 / hScale : 1;

  if (vertical) {
    let ox = ox0,
      oy = oy0;
    let s = "";
    for (let i = 0; i < charLen; i++) {
      const xStr = (hScale !== 1 ? ox * invHScale : ox).toFixed(4);
      const yStr = oy.toFixed(4);
      if (!draw || draw[i]) {
        const ch = isBmp ? txt[i] : chars[i];
        s += `<tspan x="${xStr}" y="${yStr}"${rot ? ` transform="rotate(${rot} ${xStr} ${yStr})"` : ""}>${escapeXml(ch)}</tspan>`;
      }
      if (i < dxLen) ox += dxArr[i];
      if (i < dyLen) oy += dyArr[i];
    }
    return s;
  }

  // 180：字形保持直立，但字符顺序从右向左排
  let rtlPos = null;
  if (readDirection === 180) {
    let total = 0;
    for (let i = 0; i < dxLen && i < charLen; i++) total += dxArr[i];
    rtlPos = new Array(charLen);
    let prefix = 0;
    for (let i = 0; i < charLen; i++) {
      if (i < dxLen) prefix += dxArr[i];
      rtlPos[i] = ox0 + total - prefix;
    }
  }

  // RTL 常规无跳过/旋转路径
  if (!anySkip && !rot) {
    const xsArr = new Array(charLen);
    for (let i = 0; i < charLen; i++) {
      const x = rtlPos[i];
      xsArr[i] = (hScale !== 1 ? x / hScale : x).toFixed(4);
    }
    let ys;
    if (!dyLen) {
      const yStr = oy0.toFixed(4);
      ys = charLen === 1 ? yStr : (yStr + " ").repeat(charLen - 1) + yStr;
    } else {
      const ysArr = new Array(charLen);
      let oy = oy0;
      for (let i = 0; i < charLen; i++) {
        ysArr[i] = oy.toFixed(4);
        if (i < dyLen) oy += dyArr[i];
      }
      ys = ysArr.join(" ");
    }
    return `<tspan x="${xsArr.join(" ")}" y="${ys}">${escapeXml(txt)}</tspan>`;
  }

  let s = "";
  let ox = ox0,
    oy = oy0;
  for (let i = 0; i < charLen; i++) {
    const x = rtlPos ? rtlPos[i] : ox;
    const adjX = hScale !== 1 ? x / hScale : x;
    const xStr = adjX.toFixed(4);
    const yStr = oy.toFixed(4);
    const body = !draw || draw[i] ? escapeXml(isBmp ? txt[i] : chars[i]) : "";
    const tr = rot ? ` transform="rotate(${rot} ${xStr} ${yStr})"` : "";
    s += `<tspan x="${xStr}" y="${yStr}"${tr}>${body}</tspan>`;
    if (i < dxLen) ox += dxArr[i];
    if (i < dyLen) oy += dyArr[i];
  }
  return s;
}

function buildTextObject(obj, res) {
  const font = res.fonts[obj.fontId] || {};
  const fv = mapFontFamily(font.fontName, obj.fontId);
  let hScale = obj.hScale != null ? obj.hScale : 1;
  if (!isFinite(hScale) || hScale === 0) hScale = 1;
  const bx = obj.boundary.x,
    by = obj.boundary.y;
  const fill = obj.fill
    ? colorToCss(obj.fillColor || { r: 0, g: 0, b: 0, a: 1 })
    : "none";
  // 粗斜体判定：已内嵌真粗/斜体字体文件（fv.embedded && font.bold/italic）自身已带字形粗细，
  // 不再叠合成粗斜体以免双重加粗发糊；未嵌入字体或常规内嵌字体按精确字重（500~900）或 font.bold 生效。
  const objWeight = obj.weight >= 500 && obj.weight <= 900 ? String(obj.weight) : "";
  const weight =
    fv.weight ||
    (fv.embedded && font.bold
      ? "normal"
      : objWeight || (!fv.embedded && font.bold ? "bold" : "normal"));
  const wantItalic = obj.italic || (!fv.embedded && font.italic);
  const fontStyle = fv.style || (wantItalic && !(fv.embedded && font.italic) ? "italic" : "normal");
  const dp = obj.drawParam ? res.drawParams[obj.drawParam] : null;
  const cmap = getFontCmap(fv.key || font.fontName);

  const fontSize =
    obj.size != null && isFinite(obj.size) && obj.size > 0 ? obj.size : 3;
  const tcs = obj.textCodes;
  let innerText;
  if (tcs.length === 1) {
    const tc = tcs[0];
    innerText = buildTextCodeParts(
      tc,
      tc.x,
      tc.y,
      hScale,
      obj.readDirection,
      obj.charDirection,
      cmap,
      obj.glyphMap,
    );
  } else {
    const parts = new Array(tcs.length);
    for (let i = 0; i < tcs.length; i++) {
      const tc = tcs[i];
      parts[i] = buildTextCodeParts(
        tc,
        tc.x,
        tc.y,
        hScale,
        obj.readDirection,
        obj.charDirection,
        cmap,
        obj.glyphMap,
      );
    }
    innerText = parts.join("");
  }

  let attrs = ` font-family="${escapeXml(fv.family)}" font-size="${fontSize}" font-weight="${weight}" font-style="${fontStyle}" fill="${fill}"`;
  // 文字描边（Stroke/StrokeColor/LineWidth），缺省宽度沿用 DrawParam
  if (obj.stroke) {
    let sw =
      obj.lineWidth != null
        ? obj.lineWidth
        : dp && dp.lineWidth != null
          ? dp.lineWidth
          : 0.7;
    if (!isFinite(sw) || sw < 0) sw = 0.7;
    const sc =
      obj.strokeColor ||
      (dp && dp.strokeColor) || { r: 0, g: 0, b: 0, a: 1 };
    attrs += ` stroke="${colorToCss(sc)}" stroke-width="${sw}"`;
  }
  if (hScale !== 1) attrs += ` transform="scale(${hScale} 1)"`;

  // OFD CTM = [a,b,c,d,e,f]：x' = a*x + c*y + e, y' = b*x + d*y + f
  let transform = `translate(${bx} ${by})`;
  if (obj.ctm)
    transform += ` matrix(${obj.ctm[0]} ${obj.ctm[1]} ${obj.ctm[2]} ${obj.ctm[3]} ${obj.ctm[4]} ${obj.ctm[5]})`;

  return {
    transform,
    inner: `<text${attrs} xml:space="preserve" text-rendering="geometricPrecision">${innerText}</text>`,
  };
}

function buildImageObjectSync(obj, res) {
  const mm = res.multiMedias[obj.resourceId];
  if (!mm) return null;
  if (!mm.dataUrl) ensureImageDataUrlSync(mm);
  if (!mm.dataUrl) return null;
  const b = obj.boundary;
  const href = mm._escapedDataUrl || (mm._escapedDataUrl = escapeXml(mm.dataUrl));
  if (obj.ctm) {
    return {
      transform: `translate(${b.x} ${b.y}) matrix(${obj.ctm.join(" ")})`,
      inner: `<image x="0" y="0" width="1" height="1" href="${href}" preserveAspectRatio="none"/>`,
    };
  }
  return {
    transform: `translate(${b.x} ${b.y})`,
    inner: `<image x="0" y="0" width="${b.w}" height="${b.h}" href="${href}" preserveAspectRatio="none"/>`,
  };
}

function buildObjectSvgSync(obj, res, depth) {
  switch (obj.type) {
    case "path":
      return buildPathObject(obj, res);
    case "text":
      return buildTextObject(obj, res);
    case "image":
      return buildImageObjectSync(obj, res);
    case "composite":
      return buildCompositeObjectSync(obj, res, depth);
  }
  return null;
}

// OFD BlendMode（支持驼峰如 ColorDodge / HardLight）映射为标准 CSS mix-blend-mode
function ofdBlendToCss(raw) {
  if (!raw) return "normal";
  const css = String(raw)
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .toLowerCase();
  return BLEND_MODES.has(css) ? css : "normal";
}

export function renderObjectSync(obj, res, depth = 0, editable = false) {
  const built = buildObjectSvgSync(obj, res, depth);
  if (!built || !built.inner) return "";
  // 编辑模式下在顶层图元挂接 OFD ID/类型/边界，供编辑器做无损回写定位；默认只读模式零开销
  let editAttrs = "";
  if (editable && depth === 0 && obj.id != null) {
    const b = obj.boundary || { x: 0, y: 0, w: 0, h: 0 };
    editAttrs = ` data-ofd-id="${escapeXml(String(obj.id))}" data-ofd-type="${obj.type}" data-ofd-box="${b.x} ${b.y} ${b.w} ${b.h}"`;
  }
  // 图元级 BlendMode（如高亮注解 PathObject BlendMode="Darken"）与 Alpha（0~255）
  let extraAttrs = editAttrs;
  const blend = ofdBlendToCss(obj.blendMode);
  if (blend !== "normal") extraAttrs += ` style="mix-blend-mode:${blend}"`;
  if (obj.alpha != null && isFinite(obj.alpha) && obj.alpha < 255) {
    const op = Math.max(0, Math.min(1, obj.alpha / 255));
    extraAttrs += ` opacity="${op.toFixed(4)}"`;
  }
  if (!obj.clips || !obj.clips.length) {
    return `<g transform="${built.transform}"${extraAttrs}>${built.inner}</g>`;
  }
  const clipped = applyClips(
    built.inner,
    built.transform,
    obj.clips,
    obj.boundary || { x: 0, y: 0, w: 0, h: 0 },
    res,
  );
  return extraAttrs ? `<g${extraAttrs}>${clipped}</g>` : clipped;
}

// 收集图元及其引用的 CompositeGraphicUnit 内的图像/字体，供整页预取
export function collectObjectResources(obj, res, imgIds, fontIds, seenUnits) {
  if (!obj) return;
  // 文字裁剪区里的 CT_Text 也要预取字体
  if (obj.clips)
    for (const clip of obj.clips)
      for (const area of clip.areas)
        for (const t of area.texts || [])
          if (t.fontId != null) fontIds.add(t.fontId);
  if (obj.type === "image") {
    imgIds.add(obj.resourceId);
    return;
  }
  if (obj.type === "text" && obj.fontId != null) {
    fontIds.add(obj.fontId);
    return;
  }
  if (obj.type !== "composite") return;
  const unit = res.compositeUnits && res.compositeUnits[obj.resourceId];
  if (!unit || !unit.layers || seenUnits.has(obj.resourceId)) return;
  seenUnits.add(obj.resourceId);
  for (const layer of unit.layers) {
    for (const ch of layer.objects || [])
      collectObjectResources(ch, res, imgIds, fontIds, seenUnits);
  }
}

function buildCompositeObjectSync(obj, res, depth = 0) {
  if (depth > 64) return null;
  const unit = res.compositeUnits && res.compositeUnits[obj.resourceId];
  if (!unit || !unit.layers) return null;
  const b = obj.boundary;
  const ub = unit.boundary;
  const m = obj.ctm;
  let tf = `translate(${b.x} ${b.y})`;
  if (m) tf += ` matrix(${m.join(" ")})`;
  if (ub && (ub.x !== 0 || ub.y !== 0)) tf += ` translate(${-ub.x} ${-ub.y})`;
  const parts = [];
  for (const layer of unit.layers) {
    const objs = layer.objects;
    if (!objs) continue;
    for (let i = 0; i < objs.length; i++)
      parts.push(renderObjectSync(objs[i], res, depth + 1));
  }
  const inner = parts.join("");
  if (!inner) return null;
  return { transform: tf, inner };
}

function parseCtxOf(ofd) {
  const doc = ofd.document;
  return {
    version: doc.version || "",
    res: doc.res,
    defaultCs: doc.defaultCs || "",
  };
}

export function getTemplateLayersSync(tpl, ofd) {
  if (!tpl._parsed)
    tpl._parsed = parsePageSync(tpl.baseLoc, ofd.zip, parseCtxOf(ofd));
  return tpl._parsed.layers;
}

export function ensurePageParsedSync(ofd, pageIndex) {
  const doc = ofd.document;
  const p = doc.pages[pageIndex];
  if (!p) throw new Error("页码越界: " + pageIndex);
  if (!p._parsed)
    p._parsed = parsePageSync(p.baseLoc, ofd.zip, parseCtxOf(ofd));
  return p._parsed;
}

// 渲染印章（StampAnnot）
const SEAL_OPACITY = 0.8;
const BLEND_MODES = new Set([
  "normal", "multiply", "screen", "overlay", "darken", "lighten",
  "color-dodge", "color-burn", "hard-light", "soft-light", "difference",
  "exclusion", "hue", "saturation", "color", "luminosity",
]);
let _stampClipSeq = 0;

export function renderStampSync(stamp, stampIdx) {
  const b = stamp.boundary;
  const x = b.x,
    y = b.y,
    w = b.w,
    h = b.h;
  const dataAttr = ' data-stamp-idx="' + stampIdx + '"';

  // 1. OFD 矢量印章
  if (stamp.sealOfd) {
    const sealPage = stamp.sealOfd.page;
    const sealRes = stamp.sealOfd.res;
    const sealPageBox = sealPage.pageBox || { w: w, h: h };
    const sealW = sealPageBox.w;
    const sealH = sealPageBox.h;

    const pathParts = [],
      textParts = [];
    for (const layer of sealPage.layers) {
      for (const obj of layer.objects) {
        if (obj.type === "text") {
          textParts.push(renderObjectSync(obj, sealRes));
        } else {
          pathParts.push(renderObjectSync(obj, sealRes));
        }
      }
    }
    const sealSvg = pathParts.join("") + textParts.join("");
    const scaleX = w / sealW;
    const scaleY = h / sealH;

    const clip = stamp.clip;
    if (
      clip &&
      clip.w > 0 &&
      clip.h > 0 &&
      (clip.x > 0 || clip.y > 0 || clip.w < w || clip.h < h)
    ) {
      const clipId = "stampClip_" + (++_stampClipSeq);
      const clipSvgX = x + clip.x;
      const clipSvgY = y + clip.y;
      return (
        `<clipPath id="${clipId}"><rect x="${clipSvgX}" y="${clipSvgY}" width="${clip.w}" height="${clip.h}"/></clipPath>` +
        `<g transform="translate(${x} ${y}) scale(${scaleX} ${scaleY})" clip-path="url(#${clipId})" opacity="${SEAL_OPACITY}"${dataAttr}>${sealSvg}</g>`
      );
    }

    return `<g transform="translate(${x} ${y}) scale(${scaleX} ${scaleY})" opacity="${SEAL_OPACITY}"${dataAttr}>${sealSvg}</g>`;
  }

  // 2. PNG 位图印章
  if (stamp.sealDataUrl) {
    const href =
      stamp._escapedDataUrl ||
      (stamp._escapedDataUrl = escapeXml(stamp.sealDataUrl));
    const clip = stamp.clip;
    if (
      clip &&
      clip.w > 0 &&
      clip.h > 0 &&
      (clip.x > 0 || clip.y > 0 || clip.w < w || clip.h < h)
    ) {
      const clipId = "stampClip_" + (++_stampClipSeq);
      const clipSvgX = x + clip.x;
      const clipSvgY = y + clip.y;
      return (
        `<clipPath id="${clipId}"><rect x="${clipSvgX}" y="${clipSvgY}" width="${clip.w}" height="${clip.h}"/></clipPath>` +
        `<image x="${x}" y="${y}" width="${w}" height="${h}" href="${href}" preserveAspectRatio="none" clip-path="url(#${clipId})" opacity="${SEAL_OPACITY}"${dataAttr}/>`
      );
    }
    return `<image x="${x}" y="${y}" width="${w}" height="${h}" href="${href}" preserveAspectRatio="none" opacity="${SEAL_OPACITY}"${dataAttr}/>`;
  }

  // 3. 占位符
  const cx = x + w / 2;
  const cy = y + h / 2;
  const rx = w / 2;
  const ry = h / 2;
  const strokeWidth = Math.max(0.4, Math.min(rx, ry) * 0.06);
  return (
    `<g opacity="${SEAL_OPACITY}"${dataAttr}>` +
    `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="none" stroke="red" stroke-width="${strokeWidth}" stroke-dasharray="2 1"/>` +
    `</g>`
  );
}

export function renderAnnotSync(annot, res) {
  const b = annot.boundary || { x: 0, y: 0, w: 0, h: 0 };
  let blend = ofdBlendToCss(annot.blendMode);
  // GB/T 33190-2016 高亮注释（Subtype/Type="Highlight"）默认按荧光笔正片叠底渲染，避免覆盖正文时导致黑字发灰
  if (blend === "normal" && /^highlight$/i.test(annot.annotType || "")) {
    blend = "multiply";
  }
  const style = blend === "normal" ? "" : ` style="mix-blend-mode:${blend}"`;
  const parts = [];
  for (const o of annot.objects || []) parts.push(renderObjectSync(o, res));
  let out = parts.join("");
  if (out) out = `<g transform="translate(${b.x} ${b.y})"${style}>${out}</g>`;
  if (
    annot.linkUrl &&
    b.w > 0 &&
    b.h > 0 &&
    /^https?:\/\//i.test(annot.linkUrl)
  ) {
    out +=
      `<rect class="ofd-link" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}"` +
      ` fill="none" pointer-events="all" data-link-url="${escapeXml(annot.linkUrl)}"/>`;
  }
  return out;
}

export async function sealToSvgString(sealOfd, widthPx) {
  const page = sealOfd.page;
  const res = sealOfd.res;
  const box = page.pageBox || { w: 1, h: 1 };
  let body = "";
  for (const layer of page.layers) {
    for (const obj of layer.objects) body += renderObjectSync(obj, res);
  }
  const w = widthPx || 100;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${box.w} ${box.h}" width="${w}" preserveAspectRatio="xMidYMid meet" style="display:block">${body}</svg>`;
}
