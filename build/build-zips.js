// 打包三个模块的产物 zip：dist/<版本号>/<模块>.zip
// 先执行对应模块的构建，再按 build/<模块>/ 的目录结构打进包内，解压即得同名文件夹。
// 产物 zip 只落在 dist/（已 gitignore），不再混进 build/ 目录。
// 用法：node build/build-zips.js [--no-build]
const fs = require("fs");
const path = require("path");
const { BUILD, DIST, VERSION, makeZip, md5 } = require("./common");

// --no-build：直接复用 build/<模块>/ 已有产物（build:all 已构建过，避免重复构建）。
const NO_BUILD = process.argv.includes("--no-build");

const MODULES = [
  { name: "ofd", script: "./build-ofd" },
  { name: "ofd2pdf", script: "./build-ofd2pdf" },
  { name: "pdf2ofd", script: "./build-pdf2ofd" },
];

async function build() {
  const outDir = path.join(DIST, VERSION);
  fs.mkdirSync(outDir, { recursive: true });

  const outPaths = [];
  for (const m of MODULES) {
    if (NO_BUILD) {
      // 复用产物时先确认存在，否则会把空目录打成不能用的包。
      if (!fs.existsSync(path.join(BUILD, m.name))) {
        throw new Error(`缺少 build/${m.name}/ 产物，请先执行 node build/build-${m.name}.js`);
      }
    } else {
      const mod = require(m.script);
      await mod.build();
    }

    // 打包 build/<模块>/ 下的全部产物，目录结构原样保留在 zip 内。
    const dir = path.join(BUILD, m.name);
    const entries = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".js"))
      .sort()
      .map((f) => ({ name: `${m.name}/${f}`, data: fs.readFileSync(path.join(dir, f)) }));

    const zip = makeZip(entries);
    const outPath = path.join(outDir, `${m.name}.zip`);
    fs.writeFileSync(outPath, zip);
    console.log(
      `  dist/${VERSION}/${m.name}.zip  ${String(zip.length).padStart(7)} 字节  ` +
        `${entries.length} 个文件  md5 ` +
        md5(zip).slice(0, 12),
    );
    outPaths.push(outPath);
  }
  return outPaths;
}

module.exports = { build, MODULES };

if (require.main === module) {
  build().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
