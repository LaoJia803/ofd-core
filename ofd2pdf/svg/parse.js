// 轻量 SVG XML 解析：输入是 ofd.js 自己产出的 SVG，可信且结构已知。
import { unescapeXml } from "../core/util.js";

/* ------------------------- 轻量 SVG XML 解析 ------------------------- */
// 只解析 SVG 所需的结构（元素/属性/文本），返回裸节点 { tag, attrs, children, text }。
// 与 ofd.js 的 parseXml(str) 刻意区分：那边返回 { documentElement }、用显式栈并严格
// 校验标签匹配，用于解析不可信的 OFD 输入；这边面向 ofd.js 自己产出的 SVG（可信、
// 结构已知），保持宽松省事。返回结构不同，绝不能互换调用。
export function parseSvgXml(str) {
  let pos = 0;
  const len = str.length;
  function skipWs() {
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
      else break;
    }
  }
  function parseEl() {
    if (str.charCodeAt(pos + 1) === 33 && str.charCodeAt(pos + 2) === 45 && str.charCodeAt(pos + 3) === 45) {
      const end = str.indexOf('-->', pos + 4);
      pos = end < 0 ? len : end + 3;
      return null;
    }
    pos++; // 跳过 '<'
    skipWs();
    const tagStart = pos;
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 47 || c === 62) break;
      pos++;
    }
    const el = { tag: str.slice(tagStart, pos).toLowerCase(), attrs: {}, children: [], text: '', rawText: '' };
    skipWs();
    // 属性
    for (;;) {
      if (pos >= len) break;
      const ch = str.charCodeAt(pos);
      if (ch === 47) { // '/'
        pos++; skipWs();
        if (pos < len && str.charCodeAt(pos) === 62) { pos++; return el; }
        continue;
      }
      if (ch === 62) { pos++; break; } // '>'
      const nameStart = pos;
      while (pos < len) {
        const c = str.charCodeAt(pos);
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 61 || c === 47 || c === 62) break;
        pos++;
      }
      const name = str.slice(nameStart, pos);
      skipWs();
      let value = '';
      if (pos < len && str.charCodeAt(pos) === 61) { // '='
        pos++; skipWs();
        const q = pos < len ? str.charCodeAt(pos) : 0;
        if (q === 34 || q === 39) { // '"' | "'"
          pos++;
          const qIdx = str.indexOf(q === 34 ? '"' : "'", pos);
          if (qIdx < 0) {
            value = str.slice(pos);
            pos = len;
          } else {
            value = str.slice(pos, qIdx);
            pos = qIdx + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len) {
            const c = str.charCodeAt(pos);
            if (c === 32 || c === 9 || c === 10 || c === 13 || c === 47 || c === 62) break;
            pos++;
          }
          value = str.slice(valStart, pos);
        }
      }
      if (name) el.attrs[name] = value.indexOf('&') >= 0 ? unescapeXml(value) : value;
      skipWs();
    }
    // 子元素 / 文本
    let text = '';
    for (;;) {
      if (pos >= len) break;
      if (str.charCodeAt(pos) === 60) { // '<'
        if (str.charCodeAt(pos + 1) === 47) { // '</'
          const end = str.indexOf('>', pos + 2);
          pos = end < 0 ? len : end + 1;
          break;
        }
        const child = parseEl();
        if (child) el.children.push(child);
      } else {
        const lt = str.indexOf('<', pos);
        const seg = lt < 0 ? str.slice(pos) : str.slice(pos, lt);
        text = text ? text + seg : seg;
        pos = lt < 0 ? len : lt;
      }
    }
    if (text) {
      // text 去掉首尾空白（元素间排版）；rawText 原样保留，供 tspan 逐字定位使用
      el.rawText = text.indexOf('&') >= 0 ? unescapeXml(text) : text;
      el.text = el.rawText.trim();
    }
    return el;
  }
  return parseEl();
}
