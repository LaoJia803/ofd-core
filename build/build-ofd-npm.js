// 组装 OFD 引擎 npm 包：dist/<版本号>/npm/ofd/（包名 ofd-core，可直接 npm publish）
// 用法：node build/build-ofd-npm.js
const fs = require("fs");
const path = require("path");
const { ROOT, BUILD, DIST, NPM_DIST, VERSION, rmrf, walkFiles, md5, readmeFromDocs } = require("./common");

const OUT = path.join(NPM_DIST, "ofd");
// 旧布局（dist/<版本号>/ofd/）与发行 zip 混在同一层，留着容易被误发布。
const LEGACY = path.join(DIST, VERSION, "ofd");

const PKG = {
  name: "ofd-core",
  version: VERSION,
  private: false,
  description: "OFD（GB/T 33190）解析与 SVG 渲染引擎，零运行时依赖，浏览器与 Node（≥19）通用",
  keywords: ["ofd", "svg", "renderer", "gbt33190", "版式文档", "电子公文"],
  license: "Apache-2.0",
  main: "lib/ofd.js",
  unpkg: "lib/ofd.min.js",
  engines: { node: ">=19" },
  files: ["lib", "README.md", "LICENSE"],
};

const README = readmeFromDocs("ofd", {
  pkg: "ofd-core",
  tagline: {
    zh: "OFD（GB/T 33190）解析与 SVG 渲染引擎，浏览器端零运行时依赖。",
    en: "OFD (GB/T 33190) parser and SVG renderer for the browser, zero runtime dependencies.",
  },
  install: "npm install ofd-core",
  sections: {
    zh: [
      {
        title: "使用方式",
        text: [
          "浏览器：",
          "",
          "```html",
          '<script src="https://unpkg.com/ofd-core/lib/ofd.min.js"></script>',
          "<script>",
          "  const ofd = await OFD.load('document.ofd');   // URL / File / ArrayBuffer / Uint8Array",
          "  const svg = await OFD.renderPage(ofd, 0);     // 第 1 页 → SVG DOM 元素",
          "  document.body.appendChild(svg);",
          "</script>",
          "```",
          "",
          "Node（≥19）：",
          "",
          "```js",
          "const fs  = require('fs');",
          "const OFD = require('ofd-core');",
          "const ofd = await OFD.load(new Uint8Array(fs.readFileSync('a.ofd')));",
          "const svg = await OFD.renderPageToString(ofd, 0);",
          "```",
        ].join("\n"),
      },
      { title: "开放接口", from: "公开 API" },
    ],
    en: [
      {
        title: "Usage",
        text: [
          "Browser:",
          "",
          "```html",
          '<script src="https://unpkg.com/ofd-core/lib/ofd.min.js"></script>',
          "<script>",
          "  const ofd = await OFD.load('document.ofd');   // URL / File / ArrayBuffer / Uint8Array",
          "  const svg = await OFD.renderPage(ofd, 0);     // page 1 → SVG element",
          "  document.body.appendChild(svg);",
          "</script>",
          "```",
          "",
          "Node (≥19):",
          "",
          "```js",
          "const fs  = require('fs');",
          "const OFD = require('ofd-core');",
          "const ofd = await OFD.load(new Uint8Array(fs.readFileSync('a.ofd')));",
          "const svg = await OFD.renderPageToString(ofd, 0);",
          "```",
        ].join("\n"),
      },
      { title: "API", from: "Public API" },
    ],
  },
});

function write(rel, content) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

function main() {
  rmrf(OUT);
  if (fs.existsSync(path.join(LEGACY, "package.json"))) rmrf(LEGACY);

  const src = path.join(BUILD, "ofd", "ofd.js");
  const min = path.join(BUILD, "ofd", "ofd.min.js");
  if (!fs.existsSync(src) || !fs.existsSync(min)) {
    throw new Error("缺少 build/ofd/ofd.js 或 ofd.min.js，请先执行 node build/build-ofd.js");
  }

  write("lib/ofd.js", fs.readFileSync(src));
  write("lib/ofd.min.js", fs.readFileSync(min));
  write("README.md", README);
  const lic = path.join(ROOT, "LICENSE");
  if (fs.existsSync(lic)) write("LICENSE", fs.readFileSync(lic));
  write("package.json", JSON.stringify(PKG, null, 2) + "\n");

  printManifest();
}

function printManifest() {
  const files = [];
  for (const { rel } of walkFiles(OUT, "")) files.push(rel);
  files.sort();
  console.log(`组装完成: dist/${VERSION}/npm/ofd/  (package: ${PKG.name}@${PKG.version})`);
  for (const f of files) {
    const buf = fs.readFileSync(path.join(OUT, f));
    console.log("  " + f.padEnd(18) + String(buf.length).padStart(9) + " 字节  md5 " + md5(buf).slice(0, 12));
  }
  console.log("");
  console.log(`发布：cd dist/${VERSION}/npm/ofd && npm publish --access public`);
}

try {
  main();
} catch (e) {
  console.error("打包失败: " + (e && e.message ? e.message : e));
  process.exit(1);
}
