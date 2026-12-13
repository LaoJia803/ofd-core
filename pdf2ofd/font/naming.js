// 字体命名与属性推断。
export function fontNameOf(f) {
  // f 可能为 undefined —— 非嵌入字体没有字节，页面上仍有 TextObject 引用它
  if (!f) return '';
  const raw = f.name || f.loadedName || f.fallbackName || 'Font';
  return String(raw).replace(/^[A-Z]{6}\+/, '');
}

export function isBoldFontName(n) {
  if (!n) return false;
  return /(?:bold|black|heavy|semibold|demibold|extrabold|ultrabold|medium|medi|demi|粗|加粗|小标宋|fzxbs|cu(?:song|hei|kai))|(?:^|[-,_])b(?:old)?$/i.test(
    String(n),
  );
}

export function isItalicFontName(n) {
  if (!n) return false;
  return /italic|oblique|slant|斜/i.test(String(n));
}

// 从字体名与字体表元数据推断字形特征（对齐数科输出的 Bold / Italic / FixedWidth）
export function fontProps(n, f) {
  let s = '';
  if ((f && f.bold) || isBoldFontName(n)) s += ' Bold="true"';
  if ((f && f.italic) || isItalicFontName(n)) s += ' Italic="true"';
  if (/mono|courier|cmtt|fixed/i.test(String(n || ''))) s += ' FixedWidth="true"';
  return s;
}
