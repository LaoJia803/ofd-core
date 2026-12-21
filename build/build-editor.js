// 打包独立编辑器模块：build/editor/ofd-editor.js + build/editor/ofd-editor.min.js
// 用法：node build/build-editor.js
const path = require("path");
const { ROOT, BUILD, VERSION, esbuildBuild, minify, writeArtifact } = require("./common");

const OUT_DIR = path.join(BUILD, "editor");
const OUT = path.join(OUT_DIR, "ofd-editor.js");
const OUT_MIN = path.join(OUT_DIR, "ofd-editor.min.js");

const HEAD = `/*!
 * ofd-editor.js v__OFD_VERSION__ — 独立 OFD 类 Word 在线编辑模块（路线 1）
 * SVG 交互层 + contenteditable 段落编辑 + OFD XML 增量无损回写 + 原生 ZIP 透传打包。
 * 运行时零第三方依赖（依赖核心引擎 ofd.js，浏览器取 globalThis.OFD，Node 由收尾段注入）。
 */
`;

const TAIL = `
if (typeof module !== "undefined" && module.exports) {
  if (!globalThis.__OFD_EDITOR_NODE_ZLIB__) {
    try { globalThis.__OFD_EDITOR_NODE_ZLIB__ = module.require("zlib"); } catch (e) {}
  }
  if (!globalThis.OFD) {
    try { module.require("../ofd/ofd.js"); } catch (e) {}
  }
  if (!globalThis.OFD) {
    try { module.require("./ofd.js"); } catch (e) {}
  }
  module.exports = globalThis.OFDEditor;
}
`;

async function build() {
  const bundled = await esbuildBuild(path.join(ROOT, "ofd-editor", "index.js"));
  const code = (HEAD + bundled + TAIL).replace(/__OFD_VERSION__/g, VERSION);

  writeArtifact(OUT, code);
  writeArtifact(OUT_MIN, await minify(code));
  return { OUT, OUT_MIN };
}

module.exports = { build, OUT_DIR, OUT, OUT_MIN };

if (require.main === module) {
  build().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
