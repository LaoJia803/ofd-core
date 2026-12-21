// ==================== 双端无损 ZIP 增量打包器 ====================
// 未修改的条目直接从原始 OFD ZIP 零拷贝透传（保留原始压缩流与 CRC32），
// 仅对修改/新增的脏条目执行 Deflate 压缩（浏览器走 CompressionStream，Node 走 zlib 注入）。

const _utf8Encoder = new TextEncoder();

// 预计算 IEEE 802.3 CRC32 查找表
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// 平台 Deflate-Raw 压缩：优先 Node 注入（打包收尾段挂在 globalThis.__OFD_EDITOR_NODE_ZLIB__），
// 浏览器端走原生 CompressionStream('deflate-raw')，零第三方依赖。
async function deflateRaw(bytes) {
  const nodeZlib = globalThis.__OFD_EDITOR_NODE_ZLIB__;
  if (nodeZlib && typeof nodeZlib.deflateRawSync === 'function') {
    const out = nodeZlib.deflateRawSync(bytes, { level: 6 });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  }
  if (typeof CompressionStream !== 'undefined') {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const reader = cs.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    return out;
  }
  // 极端兜底：无压缩支持时降级为 STORED（method=0）
  return null;
}

// 从原始 ofd.zip 读取未修改条目的原始压缩字节与 CRC32，避免重复解压再压缩
function readRawEntryPassthrough(rawZip, name) {
  if (!rawZip || !rawZip.entries || !rawZip.entries[name]) return null;
  const e = rawZip.entries[name];
  const d = rawZip.data;
  const lOff = e.localOff;
  if (lOff + 30 > d.length) return null;
  const view = rawZip.view;
  const flags = view.getUint16(lOff + 6, true);
  // 若使用了 Data Descriptor（bit 3），Local Header 里的 CRC 可能是 0，此时不透传而改走重新计算
  if (flags & 0x08) return null;
  const crc = view.getUint32(lOff + 14, true);
  const nameLen = d[lOff + 26] | (d[lOff + 27] << 8);
  const extraLen = d[lOff + 28] | (d[lOff + 29] << 8);
  const dataStart = lOff + 30 + nameLen + extraLen;
  if (dataStart + e.compSize > d.length) return null;
  return {
    name,
    method: e.compMethod,
    crc,
    compData: d.subarray(dataStart, dataStart + e.compSize),
    uncompSize: e.uncompSize,
  };
}

/**
 * 增量构建标准 OFD ZIP 字节流
 * @param {object} rawZip - ofd.zip 原始解压对象
 * @param {Map<string, Uint8Array>} dirtyFiles - 新增或修改的条目（未压缩字节）
 * @param {Set<string>} deletedFiles - 需要移除的条目名集合
 * @returns {Promise<Uint8Array>}
 */
export async function buildIncrementalZip(rawZip, dirtyFiles, deletedFiles) {
  const records = [];
  const handled = new Set();

  // 1. 先处理原始 ZIP 中保留的条目
  if (rawZip && rawZip.entries) {
    const names = Object.keys(rawZip.entries);
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (deletedFiles && deletedFiles.has(name)) continue;
      // 跳过纯目录占位条目（重新打包时不必需，且避免目录残留）
      if (name.endsWith('/')) continue;
      if (dirtyFiles && dirtyFiles.has(name)) continue;

      const raw = readRawEntryPassthrough(rawZip, name);
      if (raw) {
        records.push(raw);
        handled.add(name);
      } else {
        // 含 Data Descriptor 的条目，解压后走标准压缩流程
        const plain = globalThis.OFD && globalThis.OFD._internals
          ? await globalThis.OFD._internals.readEntry(rawZip, name)
          : null;
        if (plain) {
          const bytes = plain instanceof Uint8Array ? plain : new Uint8Array(plain);
          records.push({ name, plain: bytes });
          handled.add(name);
        }
      }
    }
  }

  // 2. 追加脏条目（修改的 XML / 新增图片 / 新增页面）
  if (dirtyFiles) {
    for (const [name, data] of dirtyFiles.entries()) {
      if (deletedFiles && deletedFiles.has(name)) continue;
      if (handled.has(name)) continue;
      const bytes = typeof data === 'string'
        ? _utf8Encoder.encode(data)
        : (data instanceof Uint8Array ? data : new Uint8Array(data));
      records.push({ name, plain: bytes });
      handled.add(name);
    }
  }

  // 3. 并行压缩所有需要压缩的条目
  const finalEntries = await Promise.all(records.map(async (rec) => {
    const nameBytes = _utf8Encoder.encode(rec.name);
    if (rec.compData) {
      return {
        nameBytes,
        method: rec.method,
        crc: rec.crc,
        compData: rec.compData,
        uncompSize: rec.uncompSize,
      };
    }
    const plain = rec.plain;
    const crc = crc32(plain);
    // 已压缩格式（JPEG/PNG）或极小文件无需再压，直接 STORED 节省时间
    const isAlreadyCompressed = /\.(jpg|jpeg|png|gif|webp|jp2)$/i.test(rec.name);
    if (isAlreadyCompressed || plain.length < 64) {
      return { nameBytes, method: 0, crc, compData: plain, uncompSize: plain.length };
    }
    const deflated = await deflateRaw(plain);
    if (deflated && deflated.length < plain.length) {
      return { nameBytes, method: 8, crc, compData: deflated, uncompSize: plain.length };
    }
    return { nameBytes, method: 0, crc, compData: plain, uncompSize: plain.length };
  }));

  // 4. 组装 Local File Headers + Central Directory + EOCD
  let localTotal = 0;
  let cdTotal = 0;
  for (let i = 0; i < finalEntries.length; i++) {
    const e = finalEntries[i];
    e.offset = localTotal;
    localTotal += 30 + e.nameBytes.length + e.compData.length;
    cdTotal += 46 + e.nameBytes.length;
  }

  const out = new Uint8Array(localTotal + cdTotal + 22);
  const view = new DataView(out.buffer);
  let pos = 0;

  // 写入 Local File Header + 数据
  for (let i = 0; i < finalEntries.length; i++) {
    const e = finalEntries[i];
    view.setUint32(pos, 0x04034b50, true);      // 签名
    view.setUint16(pos + 4, 20, true);          // version needed
    view.setUint16(pos + 6, 0x0800, true);      // UTF-8 标志
    view.setUint16(pos + 8, e.method, true);    // 压缩方式
    view.setUint16(pos + 10, 0, true);          // mod time
    view.setUint16(pos + 12, 0x5421, true);     // mod date
    view.setUint32(pos + 14, e.crc, true);      // CRC32
    view.setUint32(pos + 18, e.compData.length, true);
    view.setUint32(pos + 22, e.uncompSize, true);
    view.setUint16(pos + 26, e.nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);          // extra len
    out.set(e.nameBytes, pos + 30);
    pos += 30 + e.nameBytes.length;
    out.set(e.compData, pos);
    pos += e.compData.length;
  }

  // 写入 Central Directory
  const cdStart = pos;
  for (let i = 0; i < finalEntries.length; i++) {
    const e = finalEntries[i];
    view.setUint32(pos, 0x02014b50, true);      // 签名
    view.setUint16(pos + 4, 20, true);          // version made by
    view.setUint16(pos + 6, 20, true);          // version needed
    view.setUint16(pos + 8, 0x0800, true);      // UTF-8 标志
    view.setUint16(pos + 10, e.method, true);
    view.setUint16(pos + 12, 0, true);
    view.setUint16(pos + 14, 0x5421, true);
    view.setUint32(pos + 16, e.crc, true);
    view.setUint32(pos + 20, e.compData.length, true);
    view.setUint32(pos + 24, e.uncompSize, true);
    view.setUint16(pos + 28, e.nameBytes.length, true);
    view.setUint16(pos + 30, 0, true);          // extra len
    view.setUint16(pos + 32, 0, true);          // comment len
    view.setUint16(pos + 34, 0, true);          // disk start
    view.setUint16(pos + 36, 0, true);          // internal attr
    view.setUint32(pos + 38, 0, true);          // external attr
    view.setUint32(pos + 42, e.offset, true);   // local header offset
    out.set(e.nameBytes, pos + 46);
    pos += 46 + e.nameBytes.length;
  }

  // 写入 End of Central Directory (EOCD)
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, finalEntries.length, true);
  view.setUint16(pos + 10, finalEntries.length, true);
  view.setUint32(pos + 12, cdTotal, true);
  view.setUint32(pos + 16, cdStart, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}
