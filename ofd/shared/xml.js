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

// 避免 .trim().split(/\s+/).map(Number) 产生正则和中间数组
export function parseBox(str) {
  if (!str) return { x: 0, y: 0, w: 0, h: 0 };
  const n = str.length;
  let i = 0;
  const next = () => {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) return 0;
    const s = i;
    while (i < n && str.charCodeAt(i) > 32) i++;
    return Number(str.slice(s, i)) || 0;
  };
  return { x: next(), y: next(), w: next(), h: next() };
}
export function parseMatrix(str) {
  if (!str) return null;
  const n = str.length;
  let i = 0;
  const next = () => {
    while (i < n && str.charCodeAt(i) <= 32) i++;
    if (i >= n) return 0;
    const s = i;
    while (i < n && str.charCodeAt(i) > 32) i++;
    return Number(str.slice(s, i)) || 0;
  };
  return [next(), next(), next(), next(), next(), next()];
}
