import { parseGradient } from "./page.js";
import { parseXml } from "./parser.js";
import { readEntryTextSync } from "./zip.js";
import { parseColor, parseColorComponents } from "../shared/color.js";
import { dirOf, resolvePath } from "../shared/path.js";
import {
  attr,
  bool,
  child,
  children,
  num,
  stripNs,
  text,
} from "../shared/xml.js";

// ==================== OFD 资源解析 ====================
export function mergeRes(target, src) {
  Object.assign(target.fonts, src.fonts);
  Object.assign(target.colorSpaces, src.colorSpaces);
  Object.assign(target.multiMedias, src.multiMedias);
  Object.assign(target.drawParams, src.drawParams);
  Object.assign(target.compositeUnits, src.compositeUnits);
}

export function parseResFromRoot(root, resPath, zip, defaultCs) {
  const res = {
    fonts: {},
    colorSpaces: {},
    multiMedias: {},
    drawParams: {},
    compositeUnits: {},
  };
  if (!root) return res;
  const baseLoc = attr(root, "BaseLoc") || "";
  const baseDir = baseLoc ? resolvePath(resPath, baseLoc) : dirOf(resPath);

  // 单次遍历 root.children 查找各资源容器；ColorSpaces 仍需先于 DrawParams 解析
  let csEl = null,
    fontsEl = null,
    mmEl = null,
    dpEl = null,
    compEl = null;
  for (let i = 0; i < root.children.length; i++) {
    const c = root.children[i];
    const t = stripNs(c.tag);
    if (t === "ColorSpaces" && !csEl) csEl = c;
    else if (t === "Fonts" && !fontsEl) fontsEl = c;
    else if (t === "MultiMedias" && !mmEl) mmEl = c;
    else if (t === "DrawParams" && !dpEl) dpEl = c;
    else if (t === "CompositeGraphicUnits" && !compEl) compEl = c;
  }

  // 先解析颜色空间：后面的 DrawParam / 页面图元都要按它解释通道
  if (csEl)
    for (const c of children(csEl, "ColorSpace")) {
      const palEl = child(c, "Palette");
      res.colorSpaces[attr(c, "ID")] = {
        type: attr(c, "Type"),
        bits: attr(c, "BitsPerComponent"),
        palette: palEl
          ? children(palEl, "CV").map((cv) => parseColorComponents(text(cv)))
          : null,
      };
    }

  if (fontsEl)
    for (const f of children(fontsEl, "Font")) {
      const fontFileEl = child(f, "FontFile");
      res.fonts[attr(f, "ID")] = {
        fontName: attr(f, "FontName"),
        familyName: attr(f, "FamilyName"),
        bold: bool(f, "Bold", false),
        italic: bool(f, "Italic", false),
        fontFile: fontFileEl ? text(fontFileEl) : null,
        fontBaseDir: baseDir,
        _zip: zip,
      };
    }
  if (mmEl)
    for (const m of children(mmEl, "MultiMedia")) {
      const mf = child(m, "MediaFile");
      res.multiMedias[attr(m, "ID")] = {
        type: attr(m, "Type"),
        format: attr(m, "Format"),
        mediaFile: mf ? text(mf) : null,
        baseDir,
        _zip: zip,
      };
    }
  if (dpEl)
    for (const d of children(dpEl, "DrawParam")) {
      const dp = {
        id: attr(d, "ID"),
        lineWidth: num(d, "LineWidth", null),
        dashPattern: attr(d, "DashPattern") || null,
        cap: attr(d, "Cap"),
        join: attr(d, "Join"),
        miterLimit: num(d, "MiterLimit", null),
        dashOffset: num(d, "DashOffset", null),
      };
      let sc = null,
        fc = null;
      for (let i = 0; i < d.children.length; i++) {
        const ch = d.children[i];
        const t = stripNs(ch.tag);
        if (t === "StrokeColor" && !sc) sc = ch;
        else if (t === "FillColor" && !fc) fc = ch;
      }
      if (sc) {
        const g = parseGradient(sc);
        if (g) dp.strokeGradient = g;
        else dp.strokeColor = parseColor(sc, res, defaultCs);
      }
      if (fc) {
        const g = parseGradient(fc);
        if (g) dp.fillGradient = g;
        else dp.fillColor = parseColor(fc, res, defaultCs);
      }
      res.drawParams[dp.id] = dp;
    }
  return res;
}

// 拆出 <CompositeGraphicUnits> 区间，避免 parseXml 对大体积复合图元区构造整棵 AST
function splitCompositeSection(xmlText) {
  if (xmlText.indexOf("CompositeGraphicUnits") < 0) {
    return { mainXml: xmlText, compSection: null };
  }
  const mOpen = /<(?:[A-Za-z0-9_-]+:)?CompositeGraphicUnits(?:\s[^>]*)?>/.exec(
    xmlText,
  );
  if (!mOpen || mOpen[0].endsWith("/>")) {
    return { mainXml: xmlText, compSection: null };
  }
  const openLt = mOpen.index;
  const openEnd = openLt + mOpen[0].length;
  const tagSlice = mOpen[0].slice(1, -1).trim();
  const spaceIdx = tagSlice.search(/\s/);
  const tagName = spaceIdx >= 0 ? tagSlice.slice(0, spaceIdx) : tagSlice;
  const closeMarker = "</" + tagName + ">";
  let closeIdx = xmlText.indexOf(closeMarker, openEnd);
  let closeEnd;
  if (closeIdx >= 0) {
    closeEnd = closeIdx + closeMarker.length;
  } else {
    const mClose = /<\/(?:[A-Za-z0-9_-]+:)?CompositeGraphicUnits\s*>/.exec(
      xmlText.slice(openEnd),
    );
    if (!mClose) return { mainXml: xmlText, compSection: null };
    closeIdx = openEnd + mClose.index;
    closeEnd = closeIdx + mClose[0].length;
  }
  return {
    mainXml: xmlText.slice(0, openLt) + xmlText.slice(closeEnd),
    compSection: xmlText.slice(openEnd, closeIdx),
  };
}

export async function parseResWithRoot(resPath, zip, defaultCs) {
  const xmlText = readEntryTextSync(zip, resPath);
  if (!xmlText) {
    return {
      res: {
        fonts: {},
        colorSpaces: {},
        multiMedias: {},
        drawParams: {},
        compositeUnits: {},
      },
      compSection: null,
    };
  }
  const { mainXml, compSection } = splitCompositeSection(xmlText);
  const root = parseXml(mainXml).documentElement;
  return {
    res: parseResFromRoot(root, resPath, zip, defaultCs),
    compSection,
  };
}

export async function parseRes(resPath, zip, defaultCs) {
  const xmlText = readEntryTextSync(zip, resPath);
  if (!xmlText) {
    return {
      fonts: {},
      colorSpaces: {},
      multiMedias: {},
      drawParams: {},
      compositeUnits: {},
    };
  }
  const root = parseXml(xmlText).documentElement;
  return parseResFromRoot(root, resPath, zip, defaultCs);
}
