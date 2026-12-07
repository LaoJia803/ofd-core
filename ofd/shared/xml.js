// ==================== XML 节点工具 ====================
export function stripNs(tag) {
  const c = tag.indexOf(":");
  return c >= 0 ? tag.slice(c + 1) : tag;
}
export function child(parent, name) {
  if (!parent || !parent.children) return null;
  const ch = parent.children;
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (stripNs(c.tag) === name) return c;
  }
  return null;
}
export function children(parent, name) {
  const out = [];
  if (!parent || !parent.children) return out;
  const ch = parent.children;
  for (let i = 0; i < ch.length; i++) {
    const c = ch[i];
    if (stripNs(c.tag) === name) out.push(c);
  }
  return out;
}
export function text(node) {
  return node ? (node.text || "").trim() : "";
}
export function attr(el, name) {
  return el && el.attrs[name] != null ? el.attrs[name] : null;
}
export function num(el, name, dflt) {
  const v = el && el.attrs[name];
  if (v == null || v === "") return dflt;
  const n = parseFloat(v);
  return isFinite(n) ? n : dflt;
}
export function bool(el, name, dflt) {
  const v = el && el.attrs[name];
  if (v == null || v === "") return dflt;
  return v === "true" || v === "1";
}

// 避免 .trim().split(/\s+/).map(Number) 产生正则和中间数组；支持直接从原字符串区间解析
export function parseBoxSlice(str, i, n) {
  let x = 0, y = 0, w = 0, h = 0;
  for (let k = 0; k < 4; k++) {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const s = i;
    while (i < n && str.charCodeAt(i) > 32) i++;
    const v = Number(str.slice(s, i)) || 0;
    if (k === 0) x = v;
    else if (k === 1) y = v;
    else if (k === 2) w = v;
    else h = v;
  }
  return { x, y, w, h };
}
export function parseBox(str) {
  if (!str) return { x: 0, y: 0, w: 0, h: 0 };
  return parseBoxSlice(str, 0, str.length);
}
export function parseMatrixSlice(str, i, n) {
  const m = [0, 0, 0, 0, 0, 0];
  for (let k = 0; k < 6; k++) {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) break;
    const s = i;
    while (i < n && str.charCodeAt(i) > 32) i++;
    m[k] = Number(str.slice(s, i)) || 0;
  }
  return m;
}
export function parseMatrix(str) {
  if (!str) return null;
  return parseMatrixSlice(str, 0, str.length);
}
