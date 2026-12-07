import { stripNs } from "../shared/xml.js";

// ==================== XML 解析器 ====================
// 节点 { tag, attrs, children, text }，无 DOM 中间产物，浏览器/Node 通用
export function parseXml(str) {
  const root = { tag: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  let i = 0;
  const n = str.length;
  while (i < n) {
    const lt = str.indexOf("<", i);
    const cur = stack[stack.length - 1];
    if (lt < 0) {
      if (stack.length > 1) {
        const tail = str.slice(i);
        cur.text += tail.indexOf("&") >= 0 ? decodeEntities(tail) : tail;
      }
      break;
    }
    if (lt > i && stack.length > 1) {
      const seg = str.slice(i, lt);
      cur.text += seg.indexOf("&") >= 0 ? decodeEntities(seg) : seg;
    }
    const c1 = str.charCodeAt(lt + 1);
    if (c1 === 33) {
      // '!'：CDATA / 注释 / DOCTYPE
      if (str.startsWith("<![CDATA[", lt)) {
        const end = str.indexOf("]]>", lt + 9);
        cur.text += str.slice(lt + 9, end < 0 ? n : end);
        i = end < 0 ? n : end + 3;
        continue;
      }
      const close = str.startsWith("<!--", lt) ? "-->" : ">";
      const end = str.indexOf(close, lt + 2);
      i = end < 0 ? n : end + close.length;
      continue;
    }
    if (c1 === 63) {
      // '?'：XML 声明 / 处理指令
      const end = str.indexOf(">", lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (c1 === 47) {
      // '/'：闭合标签，优先无切片比对栈顶标签名
      const gt = str.indexOf(">", lt);
      let s = lt + 2;
      let e = gt < 0 ? n : gt;
      while (s < e && str.charCodeAt(s) <= 32) s++;
      while (e > s && str.charCodeAt(e - 1) <= 32) e--;
      const top = stack[stack.length - 1];
      const nameLen = e - s;
      if (
        stack.length > 1 &&
        nameLen > 0 &&
        !(top.tag.length === nameLen && str.startsWith(top.tag, s))
      ) {
        const name = str.slice(s, e);
        if (stripNs(top.tag) !== stripNs(name)) {
          throw new Error(
            "XML 解析错误: 标签不匹配 <" +
              top.tag +
              "> 与 </" +
              name +
              ">（位置 " +
              lt +
              "）",
          );
        }
      }
      stack.pop();
      i = gt < 0 ? n : gt + 1;
      continue;
    }
    // 开始标签
    const r = parseStartTag(str, lt, n);
    const node = { tag: r.name, attrs: r.attrs, children: [], text: "" };
    cur.children.push(node);
    if (!r.selfClosing) stack.push(node);
    i = r.end;
  }
  const el = root.children[0];
  if (!el) throw new Error("XML 解析错误: 无根元素");
  return { documentElement: el };
}

function parseStartTag(str, start, n) {
  let i = start + 1;
  // 标签名扫描（避免逐字符拼接）：遇 '>'(62)、'/'(47) 或空白(<=32) 结束
  while (i < n) {
    const cc = str.charCodeAt(i);
    if (cc === 62 || cc === 47 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
      break;
    i++;
  }
  const name = str.slice(start + 1, i);
  const attrs = {};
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
      // '>'
      i++;
      break;
    }
    if (cc === 47) {
      // '/'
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
    const an = str.slice(anStart, i);
    while (i < n) {
      cc = str.charCodeAt(i);
      if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
      i++;
    }
    if (i < n && str.charCodeAt(i) === 61) {
      // '='
      i++;
      while (i < n) {
        cc = str.charCodeAt(i);
        if (cc !== 32 && cc !== 9 && cc !== 10 && cc !== 13) break;
        i++;
      }
      if (i < n) {
        cc = str.charCodeAt(i);
        if (cc === 34 || cc === 39) {
          // '"' 或 "'"
          const q = cc === 34 ? '"' : "'";
          const qe = str.indexOf(q, i + 1);
          const raw = str.slice(i + 1, qe < 0 ? n : qe);
          attrs[an] = raw.indexOf("&") >= 0 ? decodeEntities(raw) : raw;
          i = qe < 0 ? n : qe + 1;
        } else {
          const vs = i;
          while (i < n) {
            cc = str.charCodeAt(i);
            if (cc === 62 || cc === 32 || cc === 9 || cc === 10 || cc === 13)
              break;
            i++;
          }
          const raw = str.slice(vs, i);
          attrs[an] = raw.indexOf("&") >= 0 ? decodeEntities(raw) : raw;
        }
      }
    } else if (an) {
      attrs[an] = ""; // 无值属性（布尔属性）
    }
  }
  return { name, attrs, selfClosing, end: i };
}

// XML 实体解码：5 个预定义实体 + 十进制/十六进制字符引用
export function decodeEntities(s) {
  if (s.indexOf("&") < 0) return s;
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    switch (e) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const cp =
          e[1] === "x" || e[1] === "X"
            ? parseInt(e.slice(2), 16)
            : parseInt(e.slice(1), 10);
        // 码点合法性校验：代理区与超 Unicode 上限的畸形引用返回 U+FFFD，
        // 避免 String.fromCodePoint 抛 RangeError 中断整个解析
        if (
          !isFinite(cp) ||
          cp < 0 ||
          cp > 0x10ffff ||
          (cp >= 0xd800 && cp <= 0xdfff)
        )
          return "\uFFFD";
        return String.fromCodePoint(cp);
      }
    }
  });
}

// XML 转义：与 decodeEntities 互逆，只处理 5 个预定义实体
const _xmlEscapeMap = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};
const _xmlEscapeRe = /[&<>"']/;
export function escapeXml(s) {
  const str = String(s);
  if (!_xmlEscapeRe.test(str)) return str;
  return str.replace(/[&<>"']/g, (c) => _xmlEscapeMap[c]);
}

// DeltaX/DeltaY: "v1 v2 ..." | "g N V ..."（g=重复N次取值V）
export function expandDelta(str) {
  if (!str) return [];
  const n = str.length;
  let i = 0;
  const result = [];
  while (i < n) {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const c = str.charCodeAt(i);
    if ((c === 103 || c === 71) && (i + 1 >= n || str.charCodeAt(i + 1) <= 32)) {
      i++;
      while (i < n && str.charCodeAt(i) <= 32) i++;
      let s = i;
      while (i < n && str.charCodeAt(i) > 32) i++;
      const cnt = parseInt(str.slice(s, i), 10);
      while (i < n && str.charCodeAt(i) <= 32) i++;
      s = i;
      while (i < n && str.charCodeAt(i) > 32) i++;
      const val = parseFloat(str.slice(s, i));
      for (let j = 0; j < cnt; j++) result.push(val);
    } else {
      const s = i;
      while (i < n && str.charCodeAt(i) > 32) i++;
      result.push(parseFloat(str.slice(s, i)));
    }
  }
  return result;
}
