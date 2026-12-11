// 最小 ZIP 写入器：store/deflate、CRC32、中央目录（Node + 浏览器双端通用）。
import { concatBytes, crc32, deflateRawAsync, deflateRawSync, utf8Bytes } from "../core/platform.js";

export { crc32 };

// 已压缩的图片格式再走 deflate 收益几乎为零且耗 CPU，改用 Stored（method 0）直存
function isPrecompressed(name) {
  return /\.(?:png|jpe?g|webp|gif)$/i.test(name);
}

function w16le(u8, off, v) {
  u8[off] = v & 0xff;
  u8[off + 1] = (v >>> 8) & 0xff;
}

function w32le(u8, off, v) {
  u8[off] = v & 0xff;
  u8[off + 1] = (v >>> 8) & 0xff;
  u8[off + 2] = (v >>> 16) & 0xff;
  u8[off + 3] = (v >>> 24) & 0xff;
}

export class ZipWriter {
  constructor() {
    this.entries = [];
  }
  add(name, data) {
    if (typeof data === 'string') data = utf8Bytes(data);
    else if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
    this.entries.push({ rawName: name, name: utf8Bytes(name), data });
  }
  _packEntries(prepared) {
    const chunks = [];
    const central = [];
    let offset = 0;
    for (let i = 0; i < prepared.length; i++) {
      const { e, method, comp, crc } = prepared[i];
      const nameLen = e.name.length;
      const local = new Uint8Array(30);
      w32le(local, 0, 0x04034b50);
      w16le(local, 4, 20); // version needed
      w16le(local, 6, 0x0800); // flags: UTF-8 names
      w16le(local, 8, method); // method: 0=store, 8=deflate
      w16le(local, 10, 0); // time
      w16le(local, 12, 0); // date
      w32le(local, 14, crc);
      w32le(local, 18, comp.length);
      w32le(local, 22, e.data.length);
      w16le(local, 26, nameLen);
      w16le(local, 28, 0);
      chunks.push(local, e.name, comp);

      const cd = new Uint8Array(46);
      w32le(cd, 0, 0x02014b50);
      w16le(cd, 4, 20);
      w16le(cd, 6, 20);
      w16le(cd, 8, 0x0800);
      w16le(cd, 10, method);
      w16le(cd, 12, 0);
      w16le(cd, 14, 0);
      w32le(cd, 16, crc);
      w32le(cd, 20, comp.length);
      w32le(cd, 24, e.data.length);
      w16le(cd, 28, nameLen);
      w16le(cd, 30, 0);
      w16le(cd, 32, 0);
      w16le(cd, 34, 0);
      w16le(cd, 36, 0);
      w32le(cd, 38, 0);
      w32le(cd, 42, offset);
      central.push(cd, e.name);

      offset += local.length + nameLen + comp.length;
    }
    const cdStart = offset;
    let cdSize = 0;
    for (let i = 0; i < central.length; i++) cdSize += central[i].length;
    const eocd = new Uint8Array(22);
    w32le(eocd, 0, 0x06054b50);
    w16le(eocd, 4, 0);
    w16le(eocd, 6, 0);
    w16le(eocd, 8, this.entries.length);
    w16le(eocd, 10, this.entries.length);
    w32le(eocd, 12, cdSize);
    w32le(eocd, 16, cdStart);
    w16le(eocd, 20, 0);
    return concatBytes([...chunks, ...central, eocd]);
  }
  // 同步组装 ZIP 字节流（Node 侧兼容接口）。
  build() {
    const prepared = this.entries.map((e) => {
      const store = isPrecompressed(e.rawName);
      const method = store ? 0 : 8;
      const comp = store ? e.data : deflateRawSync(e.data, 4);
      return { e, method, comp, crc: crc32(e.data) };
    });
    return this._packEntries(prepared);
  }
  // 异步组装 ZIP 字节流（Node 多核线程池 + 浏览器 CompressionStream 通用）。
  async buildAsync() {
    const prepared = await Promise.all(
      this.entries.map(async (e) => {
        const store = isPrecompressed(e.rawName);
        const method = store ? 0 : 8;
        const comp = store ? e.data : await deflateRawAsync(e.data, 4);
        return { e, method, comp, crc: crc32(e.data) };
      }),
    );
    return this._packEntries(prepared);
  }
}
