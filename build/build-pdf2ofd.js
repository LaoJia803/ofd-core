// 打包 PDF → OFD 转换器：build/pdf2ofd/pdf2ofd.js + build/pdf2ofd/pdf2ofd.min.js
// 用法：node build/build-pdf2ofd.js
const path = require("path");
const { ROOT, BUILD, VERSION, esbuildBuild, minify, writeArtifact } = require("./common");

const OUT_DIR = path.join(BUILD, "pdf2ofd");
const OUT = path.join(OUT_DIR, "pdf2ofd.js");
const OUT_MIN = path.join(OUT_DIR, "pdf2ofd.min.js");

const HEAD = `/*!
 * pdf2ofd.js v__OFD_VERSION__ — PDF → OFD 转换器（Node / 浏览器双端，beta）
 * 浏览器端挂载 globalThis.PDF2OFD（提供 pdfToOfd(bytes, opts)），需自行加载 pdfjs-dist；
 * Node 端同时支持 CommonJS（convert / pdfToOfd）与 CLI，依赖由本文件收尾段注入。
 */
`;

// Node 侧依赖注入与 CLI 入口放在 bundle 之后（真实文件作用域），避免源码出现 require / module。
const TAIL = `
if (typeof module !== "undefined" && module.exports) {
  if (!globalThis.__PDF2OFD_NODE__) {
    try {
      const _fs = module.require("fs");
      const _zlib = module.require("zlib");
      const _crypto = module.require("crypto");
      const _path = module.require("path");
      const _url = module.require("url");
      const _resolveBase = () => {
        try {
          return _path.dirname(require.resolve("pdfjs-dist/package.json"));
        } catch (e) {
          return _path.join(__dirname, "..", "..", "node_modules", "pdfjs-dist");
        }
      };
      globalThis.__PDF2OFD_NODE__ = {
        fs: _fs,
        zlib: _zlib,
        crypto: _crypto,
        pdfjsResUrl: (dir) => _path.join(_resolveBase(), dir).replace(/\\\\/g, "/") + "/",
        loadPdfjs: () => {
          let entry;
          try {
            entry = require.resolve("pdfjs-dist/legacy/build/pdf.mjs");
          } catch (e) {
            entry = _path.join(_resolveBase(), "legacy", "build", "pdf.mjs");
          }
          return import(_url.pathToFileURL(entry).href);
        },
      };
    } catch (e) {}
  }
  module.exports = globalThis.PDF2OFD;
}

// Node CLI 入口
if (typeof require !== "undefined" && require.main === module) {
  const [, , inp, outp] = process.argv;
  if (!inp) {
    console.error("用法: node build/pdf2ofd/pdf2ofd.js input.pdf [output.ofd]");
    process.exit(1);
  }
  module.exports.convert(inp, outp || inp.replace(/\\.pdf$/i, ".ofd")).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
`;

async function build() {
  // 默认 IIFE + browser 平台：源码零 Node 静态依赖，Node 侧能力由上方 TAIL 注入
  const bundled = await esbuildBuild(path.join(ROOT, "pdf2ofd", "index.js"));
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
