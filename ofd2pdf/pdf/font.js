// SVG 文本样式 → PDF 字体。
// 拉丁字符优先用标准 14 字体（无需内嵌、几乎所有阅读器都内置），
// 中文用 Adobe-GB1 的标准 CID 字体（同样不内嵌，靠阅读器内置中文字体）。
// 说明：不内嵌字体是有意为之（体积小、无子集化风险），代价是字形由阅读器决定；
// 想要像素级还原必须从 OFD 包里取出字体文件做 FontFile2 子集化。
import { HEX2, utf16beHex } from "./docstring.js";
import { unescapeXml } from "../core/util.js";

/* ------------------------- 字体映射 ------------------------- */
// 判定主字体名是否为中文字体：中文字体（宋体/黑体/楷体/仿宋/雅黑等）里的数字与英文应保留同族 CID 字体，
// 避免发票/公文里的数字被擅自换成 Times-Roman 与旁边汉字风格割裂；
// 纯西文字体（Times New Roman / Arial / Courier New / NimbusRomNo9L 等）才走 Type1 标准西文字体。
const CJK_FONT_RE = /[\u4e00-\u9fff]|simsun|nsimsun|songti|stsong|simhei|heiti|stheiti|yahei|kaiti|stkaiti|fangsong|stfangsong|pingfang|sourcehan|notosanscjk|notoserifcjk|fzxbs|fzss|fzht|fzkt|fzfs|youyuan|lishu|dengxian/i;

function primaryFontName(fam) {
  const key = String(fam || '');
  return key.split(',')[0].replace(/["']/g, '').replace(/^ofdf_\d+_/, '').trim();
}

const _familyKindCache = new Map();
function familyKind(fam) {
  const key = String(fam || '');
  let kind = _familyKindCache.get(key);
  if (kind !== undefined) return kind;
  const first = primaryFontName(key);
  const s = (first || key).toLowerCase();
  if (/wingdings|webdings|dingbat|symbol|cmsy|cmex/.test(s)) kind = 'symbol';
  else if (/courier|monospace|consolas|menlo|cmtt|mono\b/.test(s)) kind = 'mono';
  else if (/楷|kai/.test(s)) kind = 'kai';
  else if (/仿宋|fangsong/.test(s)) kind = 'fangsong';
  else if (/黑|hei|yahei|雅黑|sans|arial|helvetica|verdana|calibri|segoe|tahoma|cmss/.test(s)) kind = 'sans';
  // 宋体/衬线/Times/Computer Modern 等（含 OFD 内嵌的 NimbusRomNo9L、CMR 系列）
  else kind = 'serif';
  if (_familyKindCache.size < 512) _familyKindCache.set(key, kind);
  return kind;
}
// 标准 14 字体的四个变体：regular / bold / italic / boldItalic
const TYPE1 = {
  mono: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'],
  sans: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'],
  serif: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic']
};
// 中文标准 CID 字体（Adobe-GB1）。除黑体有真粗体，其余用合成粗体。
const CJK = {
  serif: { regular: 'STSong-Light' },
  sans: { regular: 'STHeiti-Light', bold: 'STHeiti-Regular' },
  kai: { regular: 'STKaiti' },
  fangsong: { regular: 'STFangsong-Light' },
  symbol: { regular: 'STSong-Light' },
  mono: { regular: 'STSong-Light' }
};
// 解析文本样式。cidOnly=true 时强制用 CID 字体（文本含非 ASCII 时的回退）
// 除了 font-weight / font-style，也检查 font-family 名称中的粗斜体特征：
// ofd.js 渲染内嵌真粗/斜体字库时为了不让浏览器双重加粗，SVG 会输出 font-weight="normal"，
// 但 ofd2pdf 使用标准字体而非内嵌字库，必须从字体名还原粗斜体。
const BOLD_NAME_RE = /(?:bold|black|heavy|semibold|demibold|extrabold|ultrabold|medium|medi|demi|粗|加粗|小标宋|fzxbs)/i;
const ITALIC_NAME_RE = /(?:italic|ital|oblique|slant|斜)/i;

export function resolveFont(attrs, cidOnly) {
  attrs = attrs || {};
  const famRaw = unescapeXml(attrs['font-family'] || '');
  const primary = primaryFontName(famRaw);
  const kind = familyKind(famRaw);
  const weight = String(attrs['font-weight'] || 'normal').toLowerCase();
  const style = String(attrs['font-style'] || 'normal').toLowerCase();
  const bold =
    weight === 'bold' ||
    weight === 'bolder' ||
    (parseInt(weight, 10) || 0) >= 600 ||
    BOLD_NAME_RE.test(primary || famRaw);
  const italic = style === 'italic' || style === 'oblique' || ITALIC_NAME_RE.test(primary || famRaw);
  const isCjk = CJK_FONT_RE.test(primary);
  if (!cidOnly && !isCjk && TYPE1[kind]) {
    const names = TYPE1[kind];
    return {
      kind: 'type1',
      base: names[(bold ? 1 : 0) + (italic ? 2 : 0)],
      bold, italic, syntheticBold: false
    };
  }
  const fam = CJK[kind] || CJK.serif;
  let base = fam.regular;
  let syntheticBold = false;
  if (bold) {
    if (fam.bold) base = fam.bold;
    else syntheticBold = true;
  }
  return { kind: 'cid', base, bold, italic, syntheticBold };
}
// 注册字体（按字体对象去重），返回资源名（F1、F2…）
export function ensureFont(font, ctx) {
  const key = font.kind + '|' + font.base;
  let e = ctx.fontReg.get(key);
  if (!e) {
    e = { name: 'F' + (ctx.fontReg.size + 1), kind: font.kind, base: font.base };
    ctx.fontReg.set(key, e);
  }
  ctx.fonts.add(e.name);
  return e.name;
}
// 单字符编码：CID 字体用 UTF-16BE 十六进制，标准 Type1 用单字节码
export function encodeChar(font, ch) {
  if (font.kind === 'type1') {
    const c = ch.charCodeAt(0);
    return c < 256 ? HEX2[c] : ch.codePointAt(0).toString(16).padStart(2, '0');
  }
  return utf16beHex(ch);
}
// 文本能否用标准 Type1 字体（仅 ASCII 可见字符）
export function isType1Safe(text) {
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}
