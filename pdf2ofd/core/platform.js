// 双端运行环境适配：Node 侧依赖由 build/build-pdf2ofd.js 的收尾段注入到
// globalThis.__PDF2OFD_NODE__；浏览器侧走标准 Web API（CompressionStream / crypto / Uint8Array）。

export function nodeEnv() {
  return (typeof globalThis !== 'undefined' && globalThis.__PDF2OFD_NODE__) || null;
}

// ---------------------------------------------------------------------------
// 字节拼接与 UTF-8 编解码
// ---------------------------------------------------------------------------
const _utf8Enc = new TextEncoder();

export function utf8Bytes(s) {
  return _utf8Enc.encode(String(s));
}

export function concatBytes(list) {
  let total = 0;
  for (let i = 0; i < list.length; i++) total += list[i].length;
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < list.length; i++) {
    out.set(list[i], off);
    off += list[i].length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// CRC32（ZIP 条目、PNG 分块与 sfnt 校验共用同一多项式）
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(buf, initial) {
  const env = nodeEnv();
  if (env && env.zlib && typeof env.zlib.crc32 === 'function') {
    return env.zlib.crc32(buf, initial) >>> 0;
  }
  let c = initial !== undefined ? ~initial : ~0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------------------------------------------------------------------
// 16 字节随机十六进制（DocID 用）
// ---------------------------------------------------------------------------
const HEX2 = new Array(256);
for (let i = 0; i < 256; i++) HEX2[i] = (i < 16 ? '0' : '') + i.toString(16);

export function randomHex16() {
  const bytes = new Uint8Array(16);
  if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    const env = nodeEnv();
    if (env && env.crypto && typeof env.crypto.randomBytes === 'function') {
      bytes.set(env.crypto.randomBytes(16));
    } else {
      for (let i = 0; i < 16; i++) bytes[i] = (Math.random() * 256) | 0;
    }
  }
  let s = '';
  for (let i = 0; i < 16; i++) s += HEX2[bytes[i]];
  return s;
}

// ---------------------------------------------------------------------------
// 压缩：Node 走 zlib，浏览器走标准 CompressionStream（deflate / deflate-raw）
// ---------------------------------------------------------------------------
async function compressWithStream(bytes, format) {
  if (typeof CompressionStream === 'undefined') {
    throw new Error('当前环境不支持 ' + format + ' 压缩（需要 Node zlib 或浏览器 CompressionStream）');
  }
  const cs = new CompressionStream(format);
  const writer = cs.writable.getWriter();
  // 排队 write/close 后立刻消费 readable，避免大数据块触发背压死锁
  const writeP = writer.write(bytes);
  const closeP = writer.close();
  const chunks = [];
  let total = 0;
  const reader = cs.readable.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
    writer.releaseLock();
    await Promise.allSettled([writeP, closeP]);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
  }
  return out;
}

// PNG IDAT 使用带 zlib 头的 deflate
export function deflateSync(bytes, level) {
  const env = nodeEnv();
  if (!env || !env.zlib) {
    throw new Error('当前环境不支持同步 deflate，请使用异步接口');
  }
  const out = env.zlib.deflateSync(bytes, { level: level != null ? level : 1 });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function deflateAsync(bytes, level) {
  const env = nodeEnv();
  if (env && env.zlib) {
    return new Promise((resolve, reject) => {
      env.zlib.deflate(bytes, { level: level != null ? level : 1 }, (err, out) => {
        if (err) reject(err);
        else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
      });
    });
  }
  return compressWithStream(bytes, 'deflate');
}

// ZIP 条目使用无头的 raw deflate
export function deflateRawSync(bytes, level) {
  const env = nodeEnv();
  if (!env || !env.zlib) {
    throw new Error('当前环境不支持同步 deflateRaw，请使用 ZipWriter.buildAsync()');
  }
  const out = env.zlib.deflateRawSync(bytes, { level: level != null ? level : 4 });
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function deflateRawAsync(bytes, level) {
  const env = nodeEnv();
  if (env && env.zlib) {
    return new Promise((resolve, reject) => {
      env.zlib.deflateRaw(bytes, { level: level != null ? level : 4 }, (err, out) => {
        if (err) reject(err);
        else resolve(new Uint8Array(out.buffer, out.byteOffset, out.byteLength));
      });
    });
  }
  return compressWithStream(bytes, 'deflate-raw');
}
