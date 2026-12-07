import { decodeEntities, parseXml } from "./parser.js";
import { parseRes } from "./res.js";
import { readEntryTextSync, readZip } from "./zip.js";
import { fastParseRgb8Slice, parseColor, resolveColorValues } from "../shared/color.js";
import { resolvePath } from "../shared/path.js";
import {
  attr,
  child,
  children,
  num,
  parseBox,
  parseBoxSlice,
  parseMatrix,
  parseMatrixSlice,
  stripNs,
  text,
} from "../shared/xml.js";

// ==================== OFD 页面解析 ====================
// 解析上下文：文档版本（决定 Clips 的 TransFlag 默认值）、资源表（颜色空间）、默认颜色空间
function normalizeCtx(ctx) {
  return ctx || {};
}

// 按 Unicode 码点计数（等价于 Array.from(s).length，但不分配数组）
function codePointLength(s) {
  const len = s.length;
  let count = len;
  for (let i = 0; i < len; i++) {
    const cc = s.charCodeAt(i);
    if (cc >= 0xd800 && cc <= 0xdbff && i + 1 < len) {
      const c2 = s.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        count--;
        i++;
      }
    }
  }
  return count;
}

function trimTextCodeNewlines(t) {
  if (!t || t.indexOf("\n") < 0) return t || "";
  return t.replace(/^\s*\n[\s ]*/, "").replace(/[\s ]*\n\s*$/, "");
}

function parseNumAttr(v, dflt) {
  if (v == null || v === "") return dflt;
  const n = parseFloat(v);
  return isFinite(n) ? n : dflt;
}

function parseBoolAttr(v, dflt) {
  if (v == null || v === "") return dflt;
  return v === "true" || v === "1";
}

function parseGlyphIds(raw) {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const n = s.length;
  const gids = [];
  let i = 0;
  while (i < n) {
    while (i < n && s.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const st = i;
    while (i < n && s.charCodeAt(i) > 32) i++;
    const numVal = Number(s.slice(st, i));
    if (!Number.isFinite(numVal)) return null;
    gids.push(numVal);
  }
  return gids.length ? gids : null;
}

function buildGlyphMapFromSegments(segments) {
  if (!segments || !segments.length) return null;
  const map = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const gids = seg.glyphs;
    const last = gids.length - 1;
    for (let j = 0; j < seg.codeCount; j++) {
      // GlyphCount < CodeCount 时，规范约定重复使用最后一个字形
      map[seg.codePosition + j] = gids[j < last ? j : last];
    }
  }
  return map;
}

// Clips 采用对象空间坐标系：
//   - 多个 Clip 取交集；
//   - 一个 Clip 内的多个 Area（Path）取并集。
// TransFlag 控制裁剪区是否受“图元自身 CTM”影响。OFD 1.2 起缺省为 false；
// 1.1 文档（如 Foxit 产物）实测缺省为 true，否则裁剪区会被缩到左上角。
function parseClipsEl(clipsEl, ctx) {
  if (!clipsEl) return null;
  const tfAttr = attr(clipsEl, "TransFlag");
  let transFlag;
  if (tfAttr !== null && tfAttr !== "") {
    transFlag = /^(true|1)$/i.test(tfAttr);
  } else {
    const ver = parseFloat(ctx && ctx.version);
    transFlag = isFinite(ver) ? ver < 1.2 : true;
  }
  const clips = [];
  for (const clipEl of children(clipsEl, "Clip")) {
    const areas = [];
    for (const areaEl of children(clipEl, "Area")) {
      const ctm = parseMatrix(attr(areaEl, "CTM"));
      const paths = [];
      const texts = [];
      for (let i = 0; i < areaEl.children.length; i++) {
        const ch = areaEl.children[i];
        const tag = stripNs(ch.tag);
        if (tag === "Path") {
          paths.push({
            boundary: parseBox(attr(ch, "Boundary")),
            ctm: parseMatrix(attr(ch, "CTM")),
            abbr: text(child(ch, "AbbreviatedData")),
            rule: attr(ch, "Rule"),
          });
        } else if (tag === "Text") {
          // Area 的裁剪对象也可以是文字（CT_Text），其结构与 TextObject 相同
          texts.push(parseTextObject(ch, undefined, ctx));
        }
      }
      if (paths.length || texts.length) areas.push({ ctm, paths, texts });
    }
    if (areas.length) clips.push({ transFlag, areas });
  }
  return clips.length ? clips : null;
}

function parseClips(el, ctx) {
  return parseClipsEl(child(el, "Clips"), ctx);
}

export function parseObjectEl(c, layerDp, ctx) {
  const name = stripNs(c.tag);
  if (name === "PathObject") return parsePathObject(c, layerDp, ctx);
  if (name === "TextObject") return parseTextObject(c, layerDp, ctx);
  if (name === "ImageObject") return parseImageObject(c, ctx);
  if (name === "CompositeObject")
    // 复合图元：只记引用，真正的图元在 DocumentRes 的 CompositeGraphicUnit 里。
    // 渲染时由 renderObject 展开（见 display/svg.js）。
    return {
      type: "composite",
      resourceId: attr(c, "ResourceID"),
      ctm: parseMatrix(attr(c, "CTM")),
      boundary: parseBox(attr(c, "Boundary")),
      drawParam: attr(c, "DrawParam") || layerDp,
      clips: parseClips(c, ctx),
    };
  return null;
}

function parseLayer(layerEl, layerDp, ctx) {
  const drawParam = attr(layerEl, "DrawParam") || layerDp;
  const objects = [];
  const ch = layerEl.children;
  for (let i = 0; i < ch.length; i++) {
    const obj = parseObjectEl(ch[i], drawParam, ctx);
    if (obj) objects.push(obj);
  }
  return { drawParam, objects };
}

// 从已解析的 Res XML 根节点提取 CompositeGraphicUnits
export function parseCompositeUnitsFromRoot(root, ctx) {
  ctx = normalizeCtx(ctx);
  const units = {};
  if (!root) return units;
  const list = child(root, "CompositeGraphicUnits");
  if (!list) return units;
  for (const u of children(list, "CompositeGraphicUnit")) {
    const layers = [];
    for (const content of children(u, "Content")) {
      const layerEls = children(content, "Layer");
      if (layerEls.length) {
        for (const l of layerEls) layers.push(parseLayer(l, undefined, ctx));
        // Layer 之外直接挂在 Content 下的图元也不能丢
        const direct = parseLayer(content, undefined, ctx);
        if (direct.objects.length) layers.push(direct);
      } else {
        layers.push(parseLayer(content, undefined, ctx));
      }
    }
    const boundary = attr(u, "Boundary")
      ? parseBox(attr(u, "Boundary"))
      : { x: 0, y: 0, w: num(u, "Width", 0), h: num(u, "Height", 0) };
    units[attr(u, "ID")] = { boundary, layers };
  }
  return units;
}

// 解析 DocumentRes/PublicRes 里的 <ofd:CompositeGraphicUnit>，供 CompositeObject 引用展开。
export async function parseCompositeUnits(resPath, zip, ctx) {
  const xmlText = readEntryTextSync(zip, resPath);
  if (!xmlText) return {};
  const root = parseXml(xmlText).documentElement;
  return parseCompositeUnitsFromRoot(root, ctx);
}

// 解析填充/描边色节点里的渐变子元素（OFD AxialShd / RadialShd）。
export function parseGradient(el, res, defaultCs) {
  if (!el || !el.children || !el.children.length) return null;
  let ax = null,
    rad = null;
  for (let i = 0; i < el.children.length; i++) {
    const c = el.children[i];
    const t = stripNs(c.tag);
    if (t === "AxialShd" && !ax) ax = c;
    else if (t === "RadialShd" && !rad) rad = c;
  }
  const g = ax || rad;
  if (!g) return null;
  const nums = (s) =>
    (s || "")
      .trim()
      .split(/\s+/)
      .map(parseFloat)
      .filter((n) => !isNaN(n));
  const readStops = (name) =>
    children(g, name).map((seg) => {
      let pos = parseFloat(
        attr(seg, "Position") != null ? attr(seg, "Position") : attr(seg, "Offset"),
      );
      if (isNaN(pos)) pos = null;
      const colorEl = child(seg, "Color") || seg;
      return { pos, color: parseColor(colorEl, res, defaultCs) };
    });
  let stops = readStops("Segment");
  if (!stops.length) stops = readStops("Stop");
  if (stops.some((s) => s.pos === null)) {
    const n = stops.length || 1;
    stops = stops.map((s, i) => ({
      pos: s.pos === null ? i / (n - 1 || 1) : s.pos,
      color: s.color,
    }));
  }
  return {
    kind: ax ? "axial" : "radial",
    extend: attr(g, "Extend") || "",
    start: nums(attr(g, "StartPoint")),
    end: nums(attr(g, "EndPoint")),
    stops,
  };
}

function parsePathObject(el, layerDp, ctx) {
  ctx = normalizeCtx(ctx);
  let fillEl = null,
    strokeEl = null,
    abbr = null,
    clipsEl = null;
  const ch = el.children;
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    const t = stripNs(c.tag);
    if (t === "FillColor" && !fillEl) fillEl = c;
    else if (t === "StrokeColor" && !strokeEl) strokeEl = c;
    else if (t === "AbbreviatedData" && !abbr) abbr = c;
    else if (t === "Clips" && !clipsEl) clipsEl = c;
  }
  const fillGrad = fillEl ? parseGradient(fillEl, ctx.res, ctx.defaultCs) : null;
  const strokeGrad = strokeEl
    ? parseGradient(strokeEl, ctx.res, ctx.defaultCs)
    : null;
  return {
    type: "path",
    id: attr(el, "ID"),
    boundary: parseBox(attr(el, "Boundary")),
    ctm: parseMatrix(attr(el, "CTM")),
    lineWidth: num(el, "LineWidth", null),
    dash: attr(el, "DashPattern") || null,
    stroke: parseBoolAttr(el.attrs.Stroke, true),
    fill: parseBoolAttr(el.attrs.Fill, false),
    fillColor: fillGrad
      ? null
      : fillEl
        ? parseColor(fillEl, ctx.res, ctx.defaultCs)
        : null,
    fillGradient: fillGrad,
    strokeColor: strokeGrad
      ? null
      : strokeEl
        ? parseColor(strokeEl, ctx.res, ctx.defaultCs)
        : null,
    strokeGradient: strokeGrad,
    abbreviatedData: abbr ? text(abbr) : "",
    rule: attr(el, "Rule"),
    drawParam: attr(el, "DrawParam") || layerDp,
    clips: clipsEl ? parseClipsEl(clipsEl, ctx) : null,
  };
}

function parseTextObject(el, layerDp, ctx) {
  ctx = normalizeCtx(ctx);
  let fillEl = null,
    strokeEl = null,
    clipsEl = null;
  const textCodes = [];
  let glyphSegments = null;
  let codeOffset = 0;
  const ch = el.children;
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    const t = stripNs(c.tag);
    if (t === "TextCode") {
      const txt = trimTextCodeNewlines(c.text);
      const tc = {
        x: num(c, "X", 0),
        y: num(c, "Y", 0),
        deltaX: attr(c, "DeltaX"),
        deltaY: attr(c, "DeltaY"),
        text: txt,
        codeStart: codeOffset,
      };
      codeOffset += codePointLength(txt);
      textCodes.push(tc);
    } else if (t === "FillColor" && !fillEl) {
      fillEl = c;
    } else if (t === "StrokeColor" && !strokeEl) {
      strokeEl = c;
    } else if (t === "CGTransform") {
      const g = child(c, "Glyphs");
      if (g) {
        const gids = parseGlyphIds(g.text);
        if (gids) {
          const cp = +attr(c, "CodePosition");
          const cc = +attr(c, "CodeCount");
          if (!glyphSegments) glyphSegments = [];
          glyphSegments.push({
            codePosition: Number.isFinite(cp) && cp >= 0 ? cp : 0,
            codeCount:
              Number.isFinite(cc) && cc > 0
                ? Math.min(cc, 1000000)
                : gids.length,
            glyphs: gids,
          });
        }
      }
    } else if (t === "Clips" && !clipsEl) {
      clipsEl = c;
    }
  }
  const a = el.attrs;
  return {
    type: "text",
    id: a.ID != null ? a.ID : null,
    boundary: parseBox(a.Boundary),
    ctm: parseMatrix(a.CTM),
    fontId: a.Font != null ? a.Font : null,
    size: parseNumAttr(a.Size, null),
    readDirection: parseNumAttr(a.ReadDirection, 0),
    charDirection: parseNumAttr(a.CharDirection, 0),
    hScale: parseNumAttr(a.HScale, 1),
    lineWidth: parseNumAttr(a.LineWidth, null),
    weight: parseNumAttr(a.Weight, 400),
    italic: parseBoolAttr(a.Italic, false),
    stroke: parseBoolAttr(a.Stroke, false),
    fill: parseBoolAttr(a.Fill, true),
    fillColor: fillEl
      ? parseColor(fillEl, ctx.res, ctx.defaultCs)
      : { r: 0, g: 0, b: 0, a: 1 },
    strokeColor: strokeEl
      ? parseColor(strokeEl, ctx.res, ctx.defaultCs)
      : null,
    textCodes,
    glyphMap: buildGlyphMapFromSegments(glyphSegments),
    drawParam: a.DrawParam || layerDp,
    clips: clipsEl ? parseClipsEl(clipsEl, ctx) : null,
  };
}

function parseImageObject(el, ctx) {
  return {
    type: "image",
    boundary: parseBox(attr(el, "Boundary")),
    ctm: parseMatrix(attr(el, "CTM")),
    resourceId: attr(el, "ResourceID"),
    clips: parseClips(el, ctx),
  };
}

// ==================== 单遍直出式页面 / 复合图元解析 ====================
// 从已定位到标签名之后的下标 ti 开始扫描属性；返回正整数 end 表示非自闭合，负整数 -end 表示自闭合，零堆对象分配。
function decodeSlice(str, vs, ve) {
  const raw = str.slice(vs, ve);
  return raw.indexOf("&") >= 0 ? decodeEntities(raw) : raw;
}

function parseBoolSlice(str, vs, ve, dflt) {
  const len = ve - vs;
  if (len <= 0) return dflt;
  if (len === 1) return str.charCodeAt(vs) === 49; // '1'
  if (len === 4) return str.startsWith("true", vs);
  return false;
}

function parseNumSlice(str, vs, ve, dflt) {
  if (ve <= vs) return dflt;
  const n = parseFloat(str.slice(vs, ve));
  return isFinite(n) ? n : dflt;
}

// 通用属性扫描（跳过属性或走回调）
function scanAttrs(str, i, n, onAttr) {
  let selfClosing = false;
  while (i < n) {
    let cc = str.charCodeAt(i);
    while (cc === 32 || cc === 9 || cc === 10 || cc === 13) {
      i++;
      if (i >= n) break;
      cc = str.charCodeAt(i);
    }
    if (i >= n) break;
    if (cc === 62) {
      i++;
      break;
    }
    if (cc === 47) {
      selfClosing = true;
      i++;
      if (i < n && str.charCodeAt(i) === 62) i++;
      break;
    }
    const anStart = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (
        cc === 61 ||
        cc === 62 ||
        cc === 47 ||
        cc === 32 ||
        cc === 9 ||
        cc === 10 ||
        cc === 13
      )
        break;
      i++;
    }
    const anEnd = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    let vs = i,
      ve = i;
    if (i < n && str.charCodeAt(i) === 61) {
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          const q = cc === 34 ? '"' : "'";
          const qe = str.indexOf(q, i + 1);
          vs = i + 1;
          ve = qe < 0 ? n : qe;
          i = qe < 0 ? n : qe + 1;
        } else {
          vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
              break;
            i++;
          }
          ve = i;
        }
      }
    } else if (anEnd === anStart) {
      continue;
    }
    if (onAttr) onAttr(str.slice(anStart, anEnd), decodeSlice(str, vs, ve));
  }
  return selfClosing ? -i : i;
}

// 高频标签专用零切片属性扫描：免切属性名字符串、免闭包分发、Boundary/CTM/Bool 直接区间解析
function scanTextCodeAttrs(str, i, n, tc) {
  let selfClosing = false;
  while (i < n) {
    let cc = str.charCodeAt(i);
    while (cc === 32 || cc === 9 || cc === 10 || cc === 13) {
      if (++i >= n) break;
      cc = str.charCodeAt(i);
    }
    if (i >= n) break;
    if (cc === 62) { i++; break; }
    if (cc === 47) {
      selfClosing = true;
      i++;
      if (i < n && str.charCodeAt(i) === 62) i++;
      break;
    }
    const anStart = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc === 61 || cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
      i++;
    }
    const anLen = i - anStart;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    let vs = i, ve = i;
    if (i < n && str.charCodeAt(i) === 61) {
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          const qe = str.indexOf(cc === 34 ? '"' : "'", i + 1);
          vs = i + 1;
          ve = qe < 0 ? n : qe;
          i = qe < 0 ? n : qe + 1;
        } else {
          vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
            i++;
          }
          ve = i;
        }
      }
    } else if (!anLen) {
      continue;
    }
    const c0 = str.charCodeAt(anStart);
    if (anLen === 1) {
      if (c0 === 88) tc.x = parseNumSlice(str, vs, ve, 0);
      else if (c0 === 89) tc.y = parseNumSlice(str, vs, ve, 0);
    } else if (anLen === 6 && c0 === 68) {
      if (str.startsWith("DeltaX", anStart)) tc.deltaX = decodeSlice(str, vs, ve);
      else if (str.startsWith("DeltaY", anStart)) tc.deltaY = decodeSlice(str, vs, ve);
    }
  }
  return selfClosing ? -i : i;
}

function scanTextObjAttrs(str, i, n, obj) {
  let selfClosing = false;
  while (i < n) {
    let cc = str.charCodeAt(i);
    while (cc === 32 || cc === 9 || cc === 10 || cc === 13) {
      if (++i >= n) break;
      cc = str.charCodeAt(i);
    }
    if (i >= n) break;
    if (cc === 62) { i++; break; }
    if (cc === 47) {
      selfClosing = true;
      i++;
      if (i < n && str.charCodeAt(i) === 62) i++;
      break;
    }
    const anStart = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc === 61 || cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
      i++;
    }
    const anLen = i - anStart;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    let vs = i, ve = i;
    if (i < n && str.charCodeAt(i) === 61) {
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          const qe = str.indexOf(cc === 34 ? '"' : "'", i + 1);
          vs = i + 1;
          ve = qe < 0 ? n : qe;
          i = qe < 0 ? n : qe + 1;
        } else {
          vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
            i++;
          }
          ve = i;
        }
      }
    } else if (!anLen) {
      continue;
    }
    const c0 = str.charCodeAt(anStart);
    if (anLen === 2 && c0 === 73 && str.charCodeAt(anStart + 1) === 68) {
      obj.id = decodeSlice(str, vs, ve);
    } else if (anLen === 8 && c0 === 66 && str.startsWith("Boundary", anStart)) {
      obj.boundary = ve > vs ? parseBoxSlice(str, vs, ve) : { x: 0, y: 0, w: 0, h: 0 };
    } else if (anLen === 3 && c0 === 67 && str.startsWith("CTM", anStart)) {
      obj.ctm = ve > vs ? parseMatrixSlice(str, vs, ve) : null;
    } else if (anLen === 4) {
      if (c0 === 70) {
        if (str.startsWith("Font", anStart)) obj.fontId = decodeSlice(str, vs, ve);
        else if (str.startsWith("Fill", anStart)) obj.fill = parseBoolSlice(str, vs, ve, true);
      } else if (c0 === 83 && str.startsWith("Size", anStart)) {
        obj.size = parseNumSlice(str, vs, ve, null);
      }
    } else if (anLen === 6) {
      if (c0 === 87 && str.startsWith("Weight", anStart)) obj.weight = parseNumSlice(str, vs, ve, 400);
      else if (c0 === 72 && str.startsWith("HScale", anStart)) obj.hScale = parseNumSlice(str, vs, ve, 1);
      else if (c0 === 73 && str.startsWith("Italic", anStart)) obj.italic = parseBoolSlice(str, vs, ve, false);
      else if (c0 === 83 && str.startsWith("Stroke", anStart)) obj.stroke = parseBoolSlice(str, vs, ve, false);
    } else if (anLen === 9) {
      if (c0 === 68 && str.startsWith("DrawParam", anStart)) {
        const dp = decodeSlice(str, vs, ve);
        if (dp) obj.drawParam = dp;
      } else if (c0 === 76 && str.startsWith("LineWidth", anStart)) {
        obj.lineWidth = parseNumSlice(str, vs, ve, null);
      }
    } else if (anLen === 13) {
      if (c0 === 82 && str.startsWith("ReadDirection", anStart)) obj.readDirection = parseNumSlice(str, vs, ve, 0);
      else if (c0 === 67 && str.startsWith("CharDirection", anStart)) obj.charDirection = parseNumSlice(str, vs, ve, 0);
    }
  }
  return selfClosing ? -i : i;
}

function scanPathObjAttrs(str, i, n, obj) {
  let selfClosing = false;
  while (i < n) {
    let cc = str.charCodeAt(i);
    while (cc === 32 || cc === 9 || cc === 10 || cc === 13) {
      if (++i >= n) break;
      cc = str.charCodeAt(i);
    }
    if (i >= n) break;
    if (cc === 62) { i++; break; }
    if (cc === 47) {
      selfClosing = true;
      i++;
      if (i < n && str.charCodeAt(i) === 62) i++;
      break;
    }
    const anStart = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc === 61 || cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
      i++;
    }
    const anLen = i - anStart;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    let vs = i, ve = i;
    if (i < n && str.charCodeAt(i) === 61) {
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          const qe = str.indexOf(cc === 34 ? '"' : "'", i + 1);
          vs = i + 1;
          ve = qe < 0 ? n : qe;
          i = qe < 0 ? n : qe + 1;
        } else {
          vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
            i++;
          }
          ve = i;
        }
      }
    } else if (!anLen) {
      continue;
    }
    const c0 = str.charCodeAt(anStart);
    if (anLen === 2 && c0 === 73 && str.charCodeAt(anStart + 1) === 68) {
      obj.id = decodeSlice(str, vs, ve);
    } else if (anLen === 8 && c0 === 66 && str.startsWith("Boundary", anStart)) {
      obj.boundary = ve > vs ? parseBoxSlice(str, vs, ve) : { x: 0, y: 0, w: 0, h: 0 };
    } else if (anLen === 3 && c0 === 67 && str.startsWith("CTM", anStart)) {
      obj.ctm = ve > vs ? parseMatrixSlice(str, vs, ve) : null;
    } else if (anLen === 4) {
      if (c0 === 70 && str.startsWith("Fill", anStart)) obj.fill = parseBoolSlice(str, vs, ve, false);
      else if (c0 === 82 && str.startsWith("Rule", anStart)) obj.rule = decodeSlice(str, vs, ve);
    } else if (anLen === 6 && c0 === 83 && str.startsWith("Stroke", anStart)) {
      obj.stroke = parseBoolSlice(str, vs, ve, true);
    } else if (anLen === 9) {
      if (c0 === 76 && str.startsWith("LineWidth", anStart)) obj.lineWidth = parseNumSlice(str, vs, ve, null);
      else if (c0 === 68 && str.startsWith("DrawParam", anStart)) {
        const dp = decodeSlice(str, vs, ve);
        if (dp) obj.drawParam = dp;
      }
    } else if (anLen === 11 && c0 === 68 && str.startsWith("DashPattern", anStart)) {
      obj.dash = decodeSlice(str, vs, ve) || null;
    }
  }
  return selfClosing ? -i : i;
}

// 复用颜色扫描输出槽位，避免每次 <FillColor>/<StrokeColor> 创建临时对象
const _colorSlot = { vs: -1, ve: -1, alpha: null, cs: null, idx: null };
function scanColorAttrs(str, i, n) {
  _colorSlot.vs = -1;
  _colorSlot.ve = -1;
  _colorSlot.alpha = null;
  _colorSlot.cs = null;
  _colorSlot.idx = null;
  let selfClosing = false;
  while (i < n) {
    let cc = str.charCodeAt(i);
    while (cc === 32 || cc === 9 || cc === 10 || cc === 13) {
      if (++i >= n) break;
      cc = str.charCodeAt(i);
    }
    if (i >= n) break;
    if (cc === 62) { i++; break; }
    if (cc === 47) {
      selfClosing = true;
      i++;
      if (i < n && str.charCodeAt(i) === 62) i++;
      break;
    }
    const anStart = i;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc === 61 || cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
      i++;
    }
    const anLen = i - anStart;
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    let vs = i, ve = i;
    if (i < n && str.charCodeAt(i) === 61) {
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          const qe = str.indexOf(cc === 34 ? '"' : "'", i + 1);
          vs = i + 1;
          ve = qe < 0 ? n : qe;
          i = qe < 0 ? n : qe + 1;
        } else {
          vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13) break;
            i++;
          }
          ve = i;
        }
      }
    } else if (!anLen) {
      continue;
    }
    const c0 = str.charCodeAt(anStart);
    if (anLen === 5) {
      if (c0 === 86 && str.startsWith("Value", anStart)) { _colorSlot.vs = vs; _colorSlot.ve = ve; }
      else if (c0 === 65 && str.startsWith("Alpha", anStart)) _colorSlot.alpha = decodeSlice(str, vs, ve);
      else if (c0 === 73 && str.startsWith("Index", anStart)) _colorSlot.idx = decodeSlice(str, vs, ve);
    } else if (anLen === 10 && c0 === 67 && str.startsWith("ColorSpace", anStart)) {
      _colorSlot.cs = decodeSlice(str, vs, ve);
    }
  }
  return selfClosing ? -i : i;
}

function resolveScannedColor(str, ctx) {
  const vs = _colorSlot.vs, ve = _colorSlot.ve;
  const alpha = _colorSlot.alpha, csId = _colorSlot.cs, idx = _colorSlot.idx;
  if (vs >= 0 && ve > vs && alpha === null && idx === null) {
    const cid = csId || ctx.defaultCs || "";
    const cs = ctx.res && ctx.res.colorSpaces && cid != null ? ctx.res.colorSpaces[cid] : null;
    if (!cs || (((cs.type || "RGB").toUpperCase() === "RGB") && (!(cs.bits > 0) || +cs.bits === 8))) {
      const fast = fastParseRgb8Slice(str, vs, ve, 1);
      if (fast) return fast;
    }
  }
  const val = vs >= 0 ? decodeSlice(str, vs, ve) : null;
  return resolveColorValues(val, alpha, csId, idx, ctx.res, ctx.defaultCs);
}

function parseDirectXml(str, pagePath, ctx, isUnit) {
  ctx = normalizeCtx(ctx);
  let pageBox = null;
  const templates = [];
  const layers = [];
  let unitBoundary = null;

  const tagStack = [];
  let rootFound = false;
  let seenArea = false;
  let inArea = false;
  let seenPhysBox = false;
  let seenContent = false;
  let inContent = false;
  let directObjs = null;

  let curLayer = null;
  let curObj = null;
  let objKind = 0; // 1=path, 2=text, 3=image, 4=composite
  let objDepth = 0;
  let seenFill = false,
    seenStroke = false,
    seenAbbr = false,
    seenClips = false;
  let curTextCode = null;
  let curCodeOffset = 0;
  let curGlyphSegments = null;
  let curCgPos = 0,
    curCgCount = 0;
  let inCg = false,
    seenGlyphs = false;

  let collectingDepth = 0;
  let collectingTarget = 0; // 1=physBox, 2=abbr, 3=textCode, 4=glyphs
  let textBuf = "";

  let miniStack = null;
  let miniKind = 0; // 1=fill, 2=stroke, 3=clips
  let miniRoot = null;

  let cVal = null,
    cAlpha = null,
    cCs = null,
    cIdx = null;
  const onColorAttr = (an, v) => {
    if (an === "Value") cVal = v;
    else if (an === "Alpha") cAlpha = v;
    else if (an === "ColorSpace") cCs = v;
    else if (an === "Index") cIdx = v;
  };

  let tmpId = null,
    tmpBound = null,
    tmpCtm = null,
    tmpDp = null;
  let tmpLw = null,
    tmpDash = null,
    tmpStroke = null,
    tmpFill = null,
    tmpRule = null;
  let tmpFont = null,
    tmpSize = null,
    tmpRd = null,
    tmpCd = null,
    tmpHs = null,
    tmpWt = null,
    tmpIt = null;
  let tmpResId = null;
  let tmpX = null,
    tmpY = null,
    tmpDx = null,
    tmpDy = null;
  let tmpTplId = null,
    tmpZOrder = null;
  let tmpW = null,
    tmpH = null;

  const onUnitAttr = (an, v) => {
    if (an === "Boundary") tmpBound = v;
    else if (an === "Width") tmpW = v;
    else if (an === "Height") tmpH = v;
  };
  const onTplAttr = (an, v) => {
    if (an === "TemplateID") tmpTplId = v;
    else if (an === "ZOrder") tmpZOrder = v;
  };
  const onLayerAttr = (an, v) => {
    if (an === "DrawParam") tmpDp = v;
  };
  const onPathAttr = (an, v) => {
    if (an === "ID") tmpId = v;
    else if (an === "Boundary") tmpBound = v;
    else if (an === "CTM") tmpCtm = v;
    else if (an === "LineWidth") tmpLw = v;
    else if (an === "DashPattern") tmpDash = v;
    else if (an === "Stroke") tmpStroke = v;
    else if (an === "Fill") tmpFill = v;
    else if (an === "Rule") tmpRule = v;
    else if (an === "DrawParam") tmpDp = v;
  };
  const onTextAttr = (an, v) => {
    if (an === "ID") tmpId = v;
    else if (an === "Boundary") tmpBound = v;
    else if (an === "CTM") tmpCtm = v;
    else if (an === "Font") tmpFont = v;
    else if (an === "Size") tmpSize = v;
    else if (an === "ReadDirection") tmpRd = v;
    else if (an === "CharDirection") tmpCd = v;
    else if (an === "HScale") tmpHs = v;
    else if (an === "LineWidth") tmpLw = v;
    else if (an === "Weight") tmpWt = v;
    else if (an === "Italic") tmpIt = v;
    else if (an === "Stroke") tmpStroke = v;
    else if (an === "Fill") tmpFill = v;
    else if (an === "DrawParam") tmpDp = v;
  };
  const onImageAttr = (an, v) => {
    if (an === "Boundary") tmpBound = v;
    else if (an === "CTM") tmpCtm = v;
    else if (an === "ResourceID") tmpResId = v;
  };
  const onCompAttr = (an, v) => {
    if (an === "ResourceID") tmpResId = v;
    else if (an === "CTM") tmpCtm = v;
    else if (an === "Boundary") tmpBound = v;
    else if (an === "DrawParam") tmpDp = v;
  };
  const onTcAttr = (an, v) => {
    if (an === "X") tmpX = v;
    else if (an === "Y") tmpY = v;
    else if (an === "DeltaX") tmpDx = v;
    else if (an === "DeltaY") tmpDy = v;
  };
  const onCgAttr = (an, v) => {
    if (an === "CodePosition") tmpX = v;
    else if (an === "CodeCount") tmpY = v;
  };

  let curMiniAttrs = null;
  const onMiniAttr = (an, v) => {
    curMiniAttrs[an] = v;
  };

  let i = 0;
  const n = str.length;
  while (i < n) {
    const lt = str.indexOf("<", i);
    if (lt < 0) break;
    if (lt > i) {
      if (miniStack) {
        const seg = str.slice(i, lt);
        miniStack[miniStack.length - 1].text +=
          seg.indexOf("&") >= 0 ? decodeEntities(seg) : seg;
      } else if (collectingDepth && tagStack.length === collectingDepth) {
        const seg = str.slice(i, lt);
        textBuf += seg.indexOf("&") >= 0 ? decodeEntities(seg) : seg;
      }
    }

    const c1 = str.charCodeAt(lt + 1);
    if (c1 === 33) {
      if (str.startsWith("<![CDATA[", lt)) {
        const end = str.indexOf("]]>", lt + 9);
        const cdata = str.slice(lt + 9, end < 0 ? n : end);
        if (miniStack) miniStack[miniStack.length - 1].text += cdata;
        else if (collectingDepth && tagStack.length === collectingDepth)
          textBuf += cdata;
        i = end < 0 ? n : end + 3;
        continue;
      }
      const close = str.startsWith("<!--", lt) ? "-->" : ">";
      const end = str.indexOf(close, lt + 2);
      i = end < 0 ? n : end + close.length;
      continue;
    }
    if (c1 === 63) {
      const end = str.indexOf(">", lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c1 === 47) {
      const gt = str.indexOf(">", lt);
      let s = lt + 2;
      let e = gt < 0 ? n : gt;
      while (s < e && str.charCodeAt(s) <= 32) s++;
      while (e > s && str.charCodeAt(e - 1) <= 32) e--;
      const depth = tagStack.length;
      const top = tagStack[depth - 1];
      const nameLen = e - s;
      if (
        depth > 0 &&
        nameLen > 0 &&
        !(top.length === nameLen && str.startsWith(top, s))
      ) {
        const name = str.slice(s, e);
        if (stripNs(top) !== stripNs(name)) {
          throw new Error(
            "XML 解析错误: 标签不匹配 <" +
              top +
              "> 与 </" +
              name +
              ">（位置 " +
              lt +
              "）",
          );
        }
      }

      if (miniStack) {
        miniStack.pop();
        if (miniStack.length === 0) {
          miniStack = null;
          if (miniKind === 1) {
            if (objKind === 1) {
              const fg = parseGradient(miniRoot, ctx.res, ctx.defaultCs);
              if (fg) curObj.fillGradient = fg;
              else curObj.fillColor = parseColor(miniRoot, ctx.res, ctx.defaultCs);
            } else if (objKind === 2) {
              curObj.fillColor = parseColor(miniRoot, ctx.res, ctx.defaultCs);
            }
          } else if (miniKind === 2) {
            if (objKind === 1) {
              const sg = parseGradient(miniRoot, ctx.res, ctx.defaultCs);
              if (sg) curObj.strokeGradient = sg;
              else
                curObj.strokeColor = parseColor(miniRoot, ctx.res, ctx.defaultCs);
            } else if (objKind === 2) {
              curObj.strokeColor = parseColor(miniRoot, ctx.res, ctx.defaultCs);
            }
          } else if (miniKind === 3) {
            curObj.clips = parseClipsEl(miniRoot, ctx);
          }
          miniRoot = null;
          miniKind = 0;
        }
      } else {
        if (collectingDepth === depth) {
          if (collectingTarget === 1) {
            pageBox = parseBox(textBuf.trim());
          } else if (collectingTarget === 2) {
            curObj.abbreviatedData = textBuf.trim();
          } else if (collectingTarget === 3) {
            const txt = trimTextCodeNewlines(textBuf);
            curTextCode.text = txt;
            curTextCode.codeStart = curCodeOffset;
            curCodeOffset += codePointLength(txt);
            curTextCode = null;
          } else if (collectingTarget === 4) {
            const gids = parseGlyphIds(textBuf);
            if (gids) {
              if (!curGlyphSegments) curGlyphSegments = [];
              curGlyphSegments.push({
                codePosition: Number.isFinite(curCgPos) && curCgPos >= 0 ? curCgPos : 0,
                codeCount:
                  Number.isFinite(curCgCount) && curCgCount > 0
                    ? Math.min(curCgCount, 1000000)
                    : gids.length,
                glyphs: gids,
              });
            }
          }
          collectingDepth = 0;
          collectingTarget = 0;
          textBuf = "";
        }
        if (curObj && depth === objDepth + 1 && inCg) {
          inCg = false;
          seenGlyphs = false;
        } else if (curObj && depth === objDepth) {
          if (objKind === 2) {
            if (!curObj.fillColor) curObj.fillColor = { r: 0, g: 0, b: 0, a: 1 };
            if (curGlyphSegments) {
              curObj.glyphMap = buildGlyphMapFromSegments(curGlyphSegments);
              curGlyphSegments = null;
            }
          }
          curObj = null;
          objKind = 0;
          objDepth = 0;
        } else if (depth === 3 && curLayer) {
          curLayer = null;
        } else if (depth === 2) {
          if (isUnit && inContent && directObjs && directObjs.length) {
            layers.push({ drawParam: undefined, objects: directObjs });
            directObjs = null;
          }
          inArea = false;
          inContent = false;
        }
      }

      tagStack.pop();
      i = gt < 0 ? n : gt + 1;
      continue;
    }

    // 单次扫描标签名与命名空间冒号，避免在热路径切出 rawTag/tag 字符串
    let ti = lt + 1;
    let colon = -1;
    while (ti < n) {
      const cc = str.charCodeAt(ti);
      if (cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
        break;
      if (cc === 58 && colon < 0) colon = ti;
      ti++;
    }

    if (miniStack) {
      const rawTag = str.slice(lt + 1, ti);
      curMiniAttrs = {};
      const resEnd = scanAttrs(str, ti, n, onMiniAttr);
      const selfClosing = resEnd < 0;
      const node = {
        tag: rawTag,
        attrs: curMiniAttrs,
        children: [],
        text: "",
      };
      miniStack[miniStack.length - 1].children.push(node);
      if (!selfClosing) {
        tagStack.push(rawTag);
        miniStack.push(node);
      }
      i = selfClosing ? -resEnd : resEnd;
      continue;
    }

    const depth = tagStack.length;
    if (depth === 0) {
      if (isUnit) {
        tmpBound = null;
        tmpW = null;
        tmpH = null;
        const resEnd = scanAttrs(str, ti, n, onUnitAttr);
        unitBoundary = tmpBound != null
          ? parseBox(tmpBound)
          : { x: 0, y: 0, w: parseNumAttr(tmpW, 0), h: parseNumAttr(tmpH, 0) };
        rootFound = true;
        if (resEnd > 0) tagStack.push(str.slice(lt + 1, ti));
        i = resEnd < 0 ? -resEnd : resEnd;
      } else {
        const resEnd = scanAttrs(str, ti, n, null);
        rootFound = true;
        if (resEnd > 0) tagStack.push(str.slice(lt + 1, ti));
        i = resEnd < 0 ? -resEnd : resEnd;
      }
      continue;
    }

    const tagStart = colon >= 0 ? colon + 1 : lt + 1;
    const tagLen = ti - tagStart;
    const tagC0 = str.charCodeAt(tagStart);

    // 高频子节点快路径（TextCode / AbbreviatedData / FillColor / StrokeColor / CGTransform / Clips）
    if (curObj && depth === objDepth) {
      if (objKind === 2 && tagLen === 8 && tagC0 === 84 && str.startsWith("TextCode", tagStart)) {
        const tc = {
          x: 0,
          y: 0,
          deltaX: null,
          deltaY: null,
          text: "",
          codeStart: curCodeOffset,
        };
        const resEnd = scanTextCodeAttrs(str, ti, n, tc);
        curObj.textCodes.push(tc);
        if (resEnd > 0) {
          tagStack.push(str.slice(lt + 1, ti));
          curTextCode = tc;
          collectingDepth = depth + 1;
          collectingTarget = 3;
          textBuf = "";
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if (objKind === 1 && tagLen === 15 && tagC0 === 65 && !seenAbbr && str.startsWith("AbbreviatedData", tagStart)) {
        seenAbbr = true;
        const resEnd = scanAttrs(str, ti, n, null);
        if (resEnd > 0) {
          tagStack.push(str.slice(lt + 1, ti));
          collectingDepth = depth + 1;
          collectingTarget = 2;
          textBuf = "";
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if ((objKind === 1 || objKind === 2) && tagLen === 9 && tagC0 === 70 && !seenFill && str.startsWith("FillColor", tagStart)) {
        seenFill = true;
        const resEnd = scanColorAttrs(str, ti, n);
        if (resEnd < 0) {
          curObj.fillColor = resolveScannedColor(str, ctx);
        } else {
          const rawTag = str.slice(lt + 1, ti);
          const attrs = {};
          if (_colorSlot.vs >= 0) attrs.Value = decodeSlice(str, _colorSlot.vs, _colorSlot.ve);
          if (_colorSlot.alpha !== null) attrs.Alpha = _colorSlot.alpha;
          if (_colorSlot.cs !== null) attrs.ColorSpace = _colorSlot.cs;
          if (_colorSlot.idx !== null) attrs.Index = _colorSlot.idx;
          miniRoot = { tag: rawTag, attrs, children: [], text: "" };
          miniStack = [miniRoot];
          miniKind = 1;
          tagStack.push(rawTag);
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if ((objKind === 1 || objKind === 2) && tagLen === 11 && tagC0 === 83 && !seenStroke && str.startsWith("StrokeColor", tagStart)) {
        seenStroke = true;
        const resEnd = scanColorAttrs(str, ti, n);
        if (resEnd < 0) {
          curObj.strokeColor = resolveScannedColor(str, ctx);
        } else {
          const rawTag = str.slice(lt + 1, ti);
          const attrs = {};
          if (_colorSlot.vs >= 0) attrs.Value = decodeSlice(str, _colorSlot.vs, _colorSlot.ve);
          if (_colorSlot.alpha !== null) attrs.Alpha = _colorSlot.alpha;
          if (_colorSlot.cs !== null) attrs.ColorSpace = _colorSlot.cs;
          if (_colorSlot.idx !== null) attrs.Index = _colorSlot.idx;
          miniRoot = { tag: rawTag, attrs, children: [], text: "" };
          miniStack = [miniRoot];
          miniKind = 2;
          tagStack.push(rawTag);
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if (objKind === 2 && tagLen === 11 && tagC0 === 67 && str.startsWith("CGTransform", tagStart)) {
        tmpX = null;
        tmpY = null;
        const resEnd = scanAttrs(str, ti, n, onCgAttr);
        if (resEnd > 0) {
          tagStack.push(str.slice(lt + 1, ti));
          curCgPos = +(tmpX != null ? tmpX : null);
          curCgCount = +(tmpY != null ? tmpY : null);
          inCg = true;
          seenGlyphs = false;
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if (tagLen === 5 && tagC0 === 67 && !seenClips && str.startsWith("Clips", tagStart)) {
        seenClips = true;
        curMiniAttrs = {};
        const resEnd = scanAttrs(str, ti, n, onMiniAttr);
        if (resEnd > 0) {
          const rawTag = str.slice(lt + 1, ti);
          miniRoot = { tag: rawTag, attrs: curMiniAttrs, children: [], text: "" };
          miniStack = [miniRoot];
          miniKind = 3;
          tagStack.push(rawTag);
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      const resEnd = scanAttrs(str, ti, n, null);
      if (resEnd > 0) tagStack.push(str.slice(lt + 1, ti));
      i = resEnd < 0 ? -resEnd : resEnd;
      continue;
    }

    // 图元解析（Page 在 Layer 下 depth===3；Unit 可在 Layer 下 depth===3 或直接在 Content 下 depth===2）
    if (!curObj && (curLayer || (isUnit && inContent && depth === 2))) {
      const targetArr = curLayer
        ? curLayer.objects
        : directObjs || (directObjs = []);
      const layerDp = curLayer ? curLayer.drawParam : undefined;

      if (tagLen === 10 && tagC0 === 84 && str.startsWith("TextObject", tagStart)) {
        const obj = {
          type: "text",
          id: null,
          boundary: { x: 0, y: 0, w: 0, h: 0 },
          ctm: null,
          fontId: null,
          size: null,
          readDirection: 0,
          charDirection: 0,
          hScale: 1,
          lineWidth: null,
          weight: 400,
          italic: false,
          stroke: false,
          fill: true,
          fillColor: null,
          strokeColor: null,
          textCodes: [],
          glyphMap: null,
          drawParam: layerDp,
          clips: null,
        };
        const resEnd = scanTextObjAttrs(str, ti, n, obj);
        const selfClosing = resEnd < 0;
        if (selfClosing) obj.fillColor = { r: 0, g: 0, b: 0, a: 1 };
        targetArr.push(obj);
        if (!selfClosing) {
          tagStack.push(str.slice(lt + 1, ti));
          curObj = obj;
          objKind = 2;
          objDepth = depth + 1;
          seenFill = false;
          seenStroke = false;
          seenClips = false;
          curCodeOffset = 0;
          curGlyphSegments = null;
        }
        i = selfClosing ? -resEnd : resEnd;
        continue;
      }
      if (tagLen === 10 && tagC0 === 80 && str.startsWith("PathObject", tagStart)) {
        const obj = {
          type: "path",
          id: null,
          boundary: { x: 0, y: 0, w: 0, h: 0 },
          ctm: null,
          lineWidth: null,
          dash: null,
          stroke: true,
          fill: false,
          fillColor: null,
          fillGradient: null,
          strokeColor: null,
          strokeGradient: null,
          abbreviatedData: "",
          rule: null,
          drawParam: layerDp,
          clips: null,
        };
        const resEnd = scanPathObjAttrs(str, ti, n, obj);
        const selfClosing = resEnd < 0;
        targetArr.push(obj);
        if (!selfClosing) {
          tagStack.push(str.slice(lt + 1, ti));
          curObj = obj;
          objKind = 1;
          objDepth = depth + 1;
          seenFill = false;
          seenStroke = false;
          seenAbbr = false;
          seenClips = false;
        }
        i = selfClosing ? -resEnd : resEnd;
        continue;
      }
      if (tagLen === 11 && tagC0 === 73 && str.startsWith("ImageObject", tagStart)) {
        tmpBound = null;
        tmpCtm = null;
        tmpResId = null;
        const resEnd = scanAttrs(str, ti, n, onImageAttr);
        const selfClosing = resEnd < 0;
        const obj = {
          type: "image",
          boundary: parseBox(tmpBound),
          ctm: parseMatrix(tmpCtm),
          resourceId: tmpResId,
          clips: null,
        };
        targetArr.push(obj);
        if (!selfClosing) {
          tagStack.push(str.slice(lt + 1, ti));
          curObj = obj;
          objKind = 3;
          objDepth = depth + 1;
          seenClips = false;
        }
        i = selfClosing ? -resEnd : resEnd;
        continue;
      }
      if (tagLen === 15 && tagC0 === 67 && str.startsWith("CompositeObject", tagStart)) {
        tmpResId = null;
        tmpCtm = null;
        tmpBound = null;
        tmpDp = null;
        const resEnd = scanAttrs(str, ti, n, onCompAttr);
        const selfClosing = resEnd < 0;
        const obj = {
          type: "composite",
          resourceId: tmpResId,
          ctm: parseMatrix(tmpCtm),
          boundary: parseBox(tmpBound),
          drawParam: tmpDp || layerDp,
          clips: null,
        };
        targetArr.push(obj);
        if (!selfClosing) {
          tagStack.push(str.slice(lt + 1, ti));
          curObj = obj;
          objKind = 4;
          objDepth = depth + 1;
          seenClips = false;
        }
        i = selfClosing ? -resEnd : resEnd;
        continue;
      }
    }

    if (depth === 1) {
      if (!isUnit && tagLen === 8 && tagC0 === 84 && str.startsWith("Template", tagStart)) {
        tmpTplId = null;
        tmpZOrder = null;
        const resEnd = scanAttrs(str, ti, n, onTplAttr);
        templates.push({
          templateId: tmpTplId,
          zOrder: tmpZOrder || "Background",
        });
        if (resEnd > 0) tagStack.push(str.slice(lt + 1, ti));
        i = resEnd < 0 ? -resEnd : resEnd;
      } else {
        const resEnd = scanAttrs(str, ti, n, null);
        if (resEnd > 0) {
          tagStack.push(str.slice(lt + 1, ti));
          if (!isUnit && tagLen === 4 && tagC0 === 65 && !seenArea && str.startsWith("Area", tagStart)) {
            seenArea = true;
            inArea = true;
          } else if (tagLen === 7 && tagC0 === 67 && (isUnit || !seenContent) && str.startsWith("Content", tagStart)) {
            seenContent = true;
            inContent = true;
            if (isUnit) directObjs = null;
          }
        }
        i = resEnd < 0 ? -resEnd : resEnd;
      }
      continue;
    }

    if (depth === 2) {
      if (inContent && tagLen === 5 && tagC0 === 76 && str.startsWith("Layer", tagStart)) {
        tmpDp = null;
        const resEnd = scanAttrs(str, ti, n, onLayerAttr);
        const layer = { drawParam: tmpDp || undefined, objects: [] };
        layers.push(layer);
        if (resEnd > 0) {
          tagStack.push(str.slice(lt + 1, ti));
          curLayer = layer;
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
      if (!isUnit && inArea && tagLen === 11 && tagC0 === 80 && !seenPhysBox && str.startsWith("PhysicalBox", tagStart)) {
        seenPhysBox = true;
        const resEnd = scanAttrs(str, ti, n, null);
        if (resEnd < 0) {
          pageBox = parseBox("");
        } else {
          tagStack.push(str.slice(lt + 1, ti));
          collectingDepth = 3;
          collectingTarget = 1;
          textBuf = "";
        }
        i = resEnd < 0 ? -resEnd : resEnd;
        continue;
      }
    }

    if (curObj && depth === objDepth + 1 && inCg && tagLen === 6 && tagC0 === 71 && !seenGlyphs && str.startsWith("Glyphs", tagStart)) {
      seenGlyphs = true;
      const resEnd = scanAttrs(str, ti, n, null);
      if (resEnd > 0) {
        tagStack.push(str.slice(lt + 1, ti));
        collectingDepth = depth + 1;
        collectingTarget = 4;
        textBuf = "";
      }
      i = resEnd < 0 ? -resEnd : resEnd;
      continue;
    }

    const resEnd = scanAttrs(str, ti, n, null);
    if (resEnd > 0) tagStack.push(str.slice(lt + 1, ti));
    i = resEnd < 0 ? -resEnd : resEnd;
  }

  if (!rootFound) throw new Error("XML 解析错误: 无根元素");
  if (isUnit) return { boundary: unitBoundary, layers };
  return { pagePath, pageBox, templates, layers };
}

export function parsePageDirect(str, pagePath, ctx) {
  return parseDirectXml(str, pagePath, ctx, false);
}

// 对 Res XML 中的 <CompositeGraphicUnits> 做轻量索引并注册按需懒解析 getter，
// 避免在 OFD.load() 阶段全量解析数百 KB 的字形复合图元树。
export function registerLazyCompositeUnits(compSection, targetUnits, ctx) {
  if (!compSection) return;
  const n = compSection.length;
  let pos = 0;
  let tmpId = null;
  const onAttr = (an, v) => {
    if (an === "ID") tmpId = v;
  };
  while (pos < n) {
    const lt = compSection.indexOf("<", pos);
    if (lt < 0) break;
    const c1 = compSection.charCodeAt(lt + 1);
    if (c1 === 33) {
      const close = compSection.startsWith("<![CDATA[", lt)
        ? "]]>"
        : compSection.startsWith("<!--", lt)
          ? "-->"
          : ">";
      const end = compSection.indexOf(close, lt + 2);
      pos = end < 0 ? n : end + close.length;
      continue;
    }
    if (c1 === 63 || c1 === 47) {
      const end = compSection.indexOf(">", lt + 2);
      pos = end < 0 ? n : end + 1;
      continue;
    }
    let ti = lt + 1;
    while (ti < n) {
      const cc = compSection.charCodeAt(ti);
      if (cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
        break;
      ti++;
    }
    const rawTag = compSection.slice(lt + 1, ti);
    const colon = rawTag.indexOf(":");
    const tag = colon >= 0 ? rawTag.slice(colon + 1) : rawTag;
    if (tag !== "CompositeGraphicUnit") {
      const resEnd = scanAttrs(compSection, ti, n, null);
      pos = resEnd < 0 ? -resEnd : resEnd;
      continue;
    }
    tmpId = null;
    const resEnd = scanAttrs(compSection, ti, n, onAttr);
    const unitId = tmpId;
    if (resEnd < 0) {
      pos = -resEnd;
      if (unitId != null) {
        const unitXml = compSection.slice(lt, pos);
        Object.defineProperty(targetUnits, unitId, {
          enumerable: true,
          configurable: true,
          get() {
            const parsed = parseDirectXml(unitXml, "", ctx, true);
            Object.defineProperty(targetUnits, unitId, {
              value: parsed,
              enumerable: true,
              writable: true,
              configurable: true,
            });
            return parsed;
          },
        });
      }
      continue;
    }
    // 查找匹配的 </...CompositeGraphicUnit>
    let search = resEnd;
    let depth = 1;
    let unitEnd = n;
    while (search < n && depth > 0) {
      const nlt = compSection.indexOf("<", search);
      if (nlt < 0) break;
      const nc1 = compSection.charCodeAt(nlt + 1);
      if (nc1 === 33) {
        const close = compSection.startsWith("<![CDATA[", nlt)
          ? "]]>"
          : compSection.startsWith("<!--", nlt)
            ? "-->"
            : ">";
        const end = compSection.indexOf(close, nlt + 2);
        search = end < 0 ? n : end + close.length;
        continue;
      }
      if (nc1 === 63) {
        const end = compSection.indexOf(">", nlt + 2);
        search = end < 0 ? n : end + 1;
        continue;
      }
      if (nc1 === 47) {
        const gt = compSection.indexOf(">", nlt);
        const end = gt < 0 ? n : gt + 1;
        const closeRaw = compSection.slice(nlt + 2, gt < 0 ? n : gt).trim();
        const ccColon = closeRaw.indexOf(":");
        const closeTag = ccColon >= 0 ? closeRaw.slice(ccColon + 1) : closeRaw;
        if (closeTag === "CompositeGraphicUnit") {
          depth--;
          if (depth === 0) {
            unitEnd = end;
            break;
          }
        }
        search = end;
        continue;
      }
      let nti = nlt + 1;
      while (nti < n) {
        const cc = compSection.charCodeAt(nti);
        if (cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
          break;
        nti++;
      }
      const nRaw = compSection.slice(nlt + 1, nti);
      const nCol = nRaw.indexOf(":");
      const nTag = nCol >= 0 ? nRaw.slice(nCol + 1) : nRaw;
      const nEnd = scanAttrs(compSection, nti, n, null);
      if (nTag === "CompositeGraphicUnit" && nEnd > 0) depth++;
      search = nEnd < 0 ? -nEnd : nEnd;
    }
    pos = unitEnd;
    if (unitId != null) {
      const unitXml = compSection.slice(lt, unitEnd);
      Object.defineProperty(targetUnits, unitId, {
        enumerable: true,
        configurable: true,
        get() {
          const parsed = parseDirectXml(unitXml, "", ctx, true);
          Object.defineProperty(targetUnits, unitId, {
            value: parsed,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          return parsed;
        },
      });
    }
  }
}

export function parsePageSync(pagePath, zip, ctx) {
  ctx = normalizeCtx(ctx);
  const xmlText = readEntryTextSync(zip, pagePath);
  if (!xmlText) return { pagePath, pageBox: null, templates: [], layers: [] };
  return parseDirectXml(xmlText, pagePath, ctx, false);
}

export async function parsePage(pagePath, zip, ctx) {
  return parsePageSync(pagePath, zip, ctx);
}

export async function parseSealOfd(sealZipBytes) {
  try {
    const sealZip = await readZip(sealZipBytes);
    const ofdXmlText = readEntryTextSync(sealZip, "OFD.xml");
    if (!ofdXmlText) return null;
    const ofdRoot = parseXml(ofdXmlText).documentElement;
    const version = attr(ofdRoot, "Version") || "";
    const docBody = child(ofdRoot, "DocBody");
    if (!docBody) return null;
    const docEle = child(docBody, "DocRoot");
    if (!docEle) return null;
    const docPath = text(docEle);

    const docXmlText = readEntryTextSync(sealZip, docPath);
    if (!docXmlText) return null;
    const docRoot = parseXml(docXmlText).documentElement;

    let res = {
      fonts: {},
      colorSpaces: {},
      multiMedias: {},
      drawParams: {},
      compositeUnits: {},
    };
    const commonDataEl = child(docRoot, "CommonData");
    const defaultCs = commonDataEl
      ? text(child(commonDataEl, "DefaultCS"))
      : "";
    if (commonDataEl) {
      const publicResEl = child(commonDataEl, "PublicRes");
      if (publicResEl) {
        const publicResPath = resolvePath(docPath, text(publicResEl));
        res = await parseRes(publicResPath, sealZip, defaultCs);
      }
    }

    const pagesEl = child(docRoot, "Pages");
    if (!pagesEl) return null;
    const pageEl = child(pagesEl, "Page");
    if (!pageEl) return null;
    const pageBaseLoc = attr(pageEl, "BaseLoc");
    if (!pageBaseLoc) return null;
    const pagePath = resolvePath(docPath, pageBaseLoc);
    const page = parsePageSync(pagePath, sealZip, {
      version,
      res,
      defaultCs: null,
    });

    return { page, res, pagePath };
  } catch (e) {
    console.warn("parseSealOfd error:", e);
    return null;
  }
}
