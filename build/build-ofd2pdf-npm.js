// 组装 OFD → PDF npm 包：dist/<版本号>/npm/ofd2pdf/（依赖式：dependencies.ofd-core）
// 用法：node build/build-ofd2pdf-npm.js
const fs = require("fs");
const path = require("path");
const { ROOT, BUILD, DIST, NPM_DIST, VERSION, rmrf, walkFiles, md5, readmeFromDocs } = require("./common");

const OUT = path.join(NPM_DIST, "ofd2pdf");
// 旧布局（dist/<版本号>/ofd2pdf/）与发行 zip 混在同一层，留着容易被误发布。
const LEGACY = path.join(DIST, VERSION, "ofd2pdf");

const PKG = {
  name: "ofd2pdf",
  version: VERSION,
  private: false,
  description: "OFD → PDF 转换模块（演示级），依赖 ofd-core 的渲染能力",
  keywords: ["ofd", "pdf", "convert", "gbt33190", "版式文档", "电子公文"],
  license: "Apache-2.0",
  main: "lib/ofd2pdf.js",
  unpkg: "lib/ofd2pdf.min.js",
  engines: { node: ">=19" },
  files: ["lib", "README.md", "LICENSE"],
  dependencies: { "ofd-core": "^" + VERSION },
};

const README = readmeFromDocs("ofd2pdf", {
  pkg: "ofd2pdf",
  tagline: {
    zh: "OFD → PDF 转换器，复用 ofd-core 的渲染管线，浏览器端本地完成。",
    en: "OFD → PDF converter built on ofd-core's render pipeline, fully client-side.",
  },
  install: "npm install ofd2pdf ofd-core",
  sections: {
    zh: [
      {
        title: "使用方式",
        text: [
          "浏览器（先加载 ofd-core，再加载 ofd2pdf）：",
          "",
          "```html",
          '<script src="https://unpkg.com/ofd-core/lib/ofd.min.js"></script>',
          '<script src="https://unpkg.com/ofd2pdf/lib/ofd2pdf.min.js"></script>',
          "<script>",
          "  const ofd = await OFD.load('document.ofd');",
          "  const pdf = await TOPDF.ofdToPdf(ofd);",
          "</script>",
          "```",
          "",
          "Node：",
          "",
          "```js",
          "const fs   = require('fs');",
          "const OFD  = require('ofd-core');",
          "const TOPDF = require('ofd2pdf');",
          "const ofd  = await OFD.load('document.ofd');",
          "const pdf  = await TOPDF.ofdToPdf(ofd);",
          "fs.writeFileSync('document.pdf', pdf);",
          "```",
        ].join("\n"),
      },
      { title: "开放接口", from: "公开 API" },
    ],
    en: [
      {
        title: "Usage",
        text: [
          "Browser (load ofd-core first):",
          "",
          "```html",
          '<script src="https://unpkg.com/ofd-core/lib/ofd.min.js"></script>',
          '<script src="https://unpkg.com/ofd2pdf/lib/ofd2pdf.min.js"></script>',
          "<script>",
          "  const ofd = await OFD.load('document.ofd');",
          "  const pdf = await TOPDF.ofdToPdf(ofd);",
          "</script>",
          "```",
          "",
          "Node:",
          "",
          "```js",
          "const fs    = require('fs');",
          "const OFD   = require('ofd-core');",
          "const TOPDF = require('ofd2pdf');",
          "const ofd   = await OFD.load('document.ofd');",
          "const pdf   = await TOPDF.ofdToPdf(ofd);",
          "fs.writeFileSync('document.pdf', pdf);",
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

  const src = path.join(BUILD, "ofd2pdf", "ofd2pdf.js");
  const min = path.join(BUILD, "ofd2pdf", "ofd2pdf.min.js");
  if (!fs.existsSync(src) || !fs.existsSync(min)) {
    throw new Error("缺少 build/ofd2pdf/ofd2pdf.js 或 ofd2pdf.min.js，请先执行 node build/build-ofd2pdf.js");
  }

  write("lib/ofd2pdf.js", fs.readFileSync(src));
  write("lib/ofd2pdf.min.js", fs.readFileSync(min));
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
  console.log(`组装完成: dist/${VERSION}/npm/ofd2pdf/  (package: ${PKG.name}@${PKG.version})`);
  for (const f of files) {
    const buf = fs.readFileSync(path.join(OUT, f));
    console.log("  " + f.padEnd(18) + String(buf.length).padStart(9) + " 字节  md5 " + md5(buf).slice(0, 12));
  }
  console.log("");
  console.log(`发布：cd dist/${VERSION}/npm/ofd2pdf && npm publish --access public`);
}

try {
  main();
} catch (e) {
  console.error("打包失败: " + (e && e.message ? e.message : e));
  process.exit(1);
}
