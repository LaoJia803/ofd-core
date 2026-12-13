// OFD 包组装：PublicRes/DocumentRes、Document/OFD.xml 与 ZIP 写入（双端通用）。
import { nodeEnv } from "../core/platform.js";
import { ensureMacCmap } from "../font/cmap.js";
import { fontNameOf, fontProps } from "../font/naming.js";
import { PT_TO_MM } from "../core/util.js";
import { encodePngRawAsync } from "./png.js";
import { esc, fmt, nowOfd, randomId } from "./xml.js";
import { ZipWriter } from "./zip.js";

function collectFonts(fontResMap, fonts) {
  const fontEntries = [];
  const fontFiles = [];
  for (const [loadedName, fid] of fontResMap) {
    const f = fonts.get(loadedName);
    const base = fontNameOf(f) || loadedName || 'Unknown';
    if (!f || !f.data || !f.data.length) {
      // 无字体字节：只声明，不给 FontFile，由阅读器按 FontName 回退系统字体
      fontEntries.push(
        `<ofd:Font ID="${fid}" FontName="${esc(base)}"${fontProps(base, f)}/>`,
      );
      continue;
    }
    const ext = f.mimetype === 'font/opentype' || /\.(otf|otto)$/i.test(base) ? 'otf' : 'ttf';
    fontEntries.push(
      `<ofd:Font ID="${fid}" FontName="${esc(base)}"${fontProps(base, f)}><ofd:FontFile>font_${fid}_${fid}.${ext}</ofd:FontFile></ofd:Font>`,
    );
    const rawBytes = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
    fontFiles.push({ name: `Doc_0/Res/font_${fid}_${fid}.${ext}`, data: ensureMacCmap(rawBytes) });
  }
  return { fontEntries, fontFiles };
}

// 图片资源（DocumentRes）：浏览器侧延迟编码的图像在此并行压成 PNG
async function collectImages(imageStore) {
  const pendingTasks = [];
  for (const img of imageStore.values()) {
    if (img.ofdId && !img.png && img.pending) {
      const raw = img.pending;
      pendingTasks.push(
        encodePngRawAsync(raw.w, raw.h, raw.pixels, raw.colorType, raw.bpp).then((png) => {
          img.png = png;
          img.pending = null;
        }),
      );
    }
  }
  if (pendingTasks.length) await Promise.all(pendingTasks);

  const mmEntries = [];
  const resFiles = [];
  for (const img of imageStore.values()) {
    if (!img.ofdId || !img.png) continue;
    mmEntries.push(
      `<ofd:MultiMedia ID="${img.ofdId}" Type="Image" Format="PNG"><ofd:MediaFile>image_${img.ofdId}.png</ofd:MediaFile></ofd:MultiMedia>`,
    );
    resFiles.push({ name: `Doc_0/Res/image_${img.ofdId}.png`, data: img.png });
  }
  return { mmEntries, resFiles };
}

// 纯内存组装 OFD 字节流（浏览器/Node 双端通用）。
export async function buildPackageBytes(opts) {
  const { pageContents, pageSizes, pageWpt, pageHpt, maxUnitId, fontResMap, fonts, imageStore, compositeUnits } = opts;
  const fallback = [pageWpt * PT_TO_MM, pageHpt * PT_TO_MM];
  const pages = pageContents.map((_, i) => {
    const s = pageSizes && pageSizes[i];
    return s ? [s[0] * PT_TO_MM, s[1] * PT_TO_MM] : fallback;
  });
  const [Wmm, Hmm] = pages[0] || fallback;
  const { fontEntries, fontFiles } = collectFonts(fontResMap, fonts);
  const { mmEntries, resFiles } = await collectImages(imageStore);
  const { date: today, stamp: nowStamp } = nowOfd();
  const zip = new ZipWriter();
  zip.add(
    'OFD.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<ofd:OFD xmlns:ofd="http://www.ofdspec.org/2016" Version="1.1" DocType="OFD"><ofd:DocBody><ofd:DocInfo><ofd:DocID>${randomId()}</ofd:DocID><ofd:CreationDate>${today}</ofd:CreationDate><ofd:ModDate>${nowStamp}</ofd:ModDate><ofd:Creator>ofd-core</ofd:Creator><ofd:CreatorVersion>1.0.0</ofd:CreatorVersion></ofd:DocInfo><ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot></ofd:DocBody></ofd:OFD>`,
  );
  const pagesXml = [];
  for (let p = 1; p <= pageContents.length; p++) {
    pagesXml.push(
      `<ofd:Page ID="${p}" BaseLoc="Pages/Page_${p - 1}/Content.xml"/>`,
    );
  }
  zip.add(
    'Doc_0/Document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<ofd:Document xmlns:ofd="http://www.ofdspec.org/2016"><ofd:CommonData><ofd:MaxUnitID>${maxUnitId + 10}</ofd:MaxUnitID><ofd:PageArea><ofd:PhysicalBox>0 0 ${fmt(Wmm)} ${fmt(Hmm)}</ofd:PhysicalBox></ofd:PageArea><ofd:PublicRes>PublicRes.xml</ofd:PublicRes><ofd:DocumentRes>DocumentRes.xml</ofd:DocumentRes></ofd:CommonData><ofd:Pages>${pagesXml.join('')}</ofd:Pages></ofd:Document>`,
  );
  zip.add(
    'Doc_0/PublicRes.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res"><ofd:Fonts>${fontEntries.join('')}</ofd:Fonts></ofd:Res>`,
  );
  zip.add(
    'Doc_0/DocumentRes.xml',
    `<?xml version="1.0" encoding="UTF-8"?>\n<ofd:Res xmlns:ofd="http://www.ofdspec.org/2016" BaseLoc="Res"><ofd:MultiMedias>${mmEntries.join('')}</ofd:MultiMedias>${compositeUnits.length ? `<ofd:CompositeGraphicUnits>${compositeUnits.join('')}</ofd:CompositeGraphicUnits>` : ''}</ofd:Res>`,
  );

  for (const ff of fontFiles) zip.add(ff.name, ff.data);
  for (const rf of resFiles) zip.add(rf.name, rf.data);

  for (let i = 0; i < pageContents.length; i++) {
    const [pw, ph] = pages[i] || fallback;
    zip.add(
      `Doc_0/Pages/Page_${i}/Content.xml`,
      `<?xml version="1.0" encoding="UTF-8"?>\n<ofd:Page xmlns:ofd="http://www.ofdspec.org/2016"><ofd:Area><ofd:PhysicalBox>0 0 ${fmt(pw)} ${fmt(ph)}</ofd:PhysicalBox></ofd:Area><ofd:Content><ofd:Layer ID="1">${pageContents[i]}</ofd:Layer></ofd:Content></ofd:Page>`,
    );
  }

  return zip.buildAsync();
}

// Node 兼容接口：组装 OFD 并写盘。
export async function buildPackage(outPath, opts) {
  const outBytes = await buildPackageBytes(opts);
  const env = nodeEnv();
  if (!env || !env.fs) {
    throw new Error('当前环境不支持写入文件，请使用 pdfToOfd() 获取 Uint8Array');
  }
  env.fs.writeFileSync(outPath, outBytes);
  return outBytes;
}
