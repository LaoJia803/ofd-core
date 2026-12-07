import { LRUCache } from "../shared/lru.js";

// ==================== ZIP 解压 ====================
const _utf8Decoder = new TextDecoder("utf-8");

// 单条目解压后体积上限（256MB），用于阻断 ZIP 炸弹；OFD 内单个资源远超此值即属异常
const MAX_UNCOMPRESSED_SIZE = 256 * 1024 * 1024;
// ZIP 条目缓存上限（条目数），避免大文档 / 多图文档内存无限膨胀
const ZIP_ENTRY_CACHE_MAX = 128;

// ==================== 纯 JS RFC 1951 Deflate 解压 ====================
const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
]);
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
]);
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
]);
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
]);
const CL_ORDER = new Uint8Array([
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]);

// 两级查表：10 位根表（1024 项）+ 按需子表；正值=(len<<16)|sym，负值=-((subOff<<4)|subBits)
const ROOT_BITS = 10;
const ROOT_SIZE = 1 << ROOT_BITS;
const ROOT_MASK = ROOT_SIZE - 1;

const BIT_REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let v = i, r = 0;
  for (let b = 0; b < 8; b++) {
    r = (r << 1) | (v & 1);
    v >>>= 1;
  }
  BIT_REV8[i] = r;
}

function bitRev16(v, bits) {
  return ((BIT_REV8[v & 255] << 8) | BIT_REV8[(v >>> 8) & 255]) >>> (16 - bits);
}

// 复用建表草稿缓冲，避免每个压缩块重复分配 TypedArray
const _huffCounts = new Int32Array(16);
const _huffOffsets = new Int32Array(16);
const _huffRootSubBits = new Uint8Array(ROOT_SIZE);
const _huffSymCodes = new Uint16Array(288);

function buildHuffTable(lengths, numSyms, tableBuf) {
  const counts = _huffCounts;
  counts.fill(0);
  let maxLen = 0;
  for (let i = 0; i < numSyms; i++) {
    const l = lengths[i];
    if (l) {
      counts[l]++;
      if (l > maxLen) maxLen = l;
    }
  }
  if (maxLen === 0) return null;

  const offsets = _huffOffsets;
  let code = 0;
  for (let bits = 1; bits <= 15; bits++) {
    code = (code + counts[bits - 1]) << 1;
    offsets[bits] = code;
  }

  // 计算每个根表槽位需要的最大子表深度（针对 > ROOT_BITS 位的编码）
  const rootSubBits = _huffRootSubBits;
  const hasSub = maxLen > ROOT_BITS;
  if (hasSub) rootSubBits.fill(0);
  const symCodes = _huffSymCodes;
  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[sym];
    if (!len) continue;
    const c = offsets[len]++;
    const rev = bitRev16(c, len);
    symCodes[sym] = rev;
    if (len > ROOT_BITS) {
      const rIdx = rev & ROOT_MASK;
      const sb = len - ROOT_BITS;
      if (sb > rootSubBits[rIdx]) rootSubBits[rIdx] = sb;
    }
  }

  // 计算所需表总长度，复用或按需扩容 tableBuf
  let totalSize = ROOT_SIZE;
  if (hasSub) {
    for (let i = 0; i < ROOT_SIZE; i++) {
      if (rootSubBits[i]) totalSize += 1 << rootSubBits[i];
    }
  }
  const table =
    tableBuf && tableBuf.length >= totalSize
      ? tableBuf
      : new Int32Array(totalSize);
  table.fill(0, 0, totalSize);

  // 为需要子表的根槽位分配子表偏移
  if (hasSub) {
    let nextSub = ROOT_SIZE;
    for (let i = 0; i < ROOT_SIZE; i++) {
      const sb = rootSubBits[i];
      if (sb) {
        table[i] = -((nextSub << 4) | sb);
        nextSub += 1 << sb;
      }
    }
  }

  for (let sym = 0; sym < numSyms; sym++) {
    const len = lengths[sym];
    if (!len) continue;
    const rev = symCodes[sym];
    if (len <= ROOT_BITS) {
      const val = (len << 16) | sym;
      const step = 1 << len;
      for (let idx = rev; idx < ROOT_SIZE; idx += step) {
        table[idx] = val;
      }
    } else {
      const rIdx = rev & ROOT_MASK;
      const rEntry = table[rIdx];
      const subOff = -rEntry >>> 4;
      const subBits = -rEntry & 15;
      const subLen = len - ROOT_BITS;
      const val = (subLen << 16) | sym;
      const subSize = 1 << subBits;
      const step = 1 << subLen;
      for (let idx = rev >>> ROOT_BITS; idx < subSize; idx += step) {
        table[subOff + idx] = val;
      }
    }
  }
  return table;
}

// 预计算固定霍夫曼表（BTYPE = 1）
const FIXED_LIT_LEN = new Uint8Array(288);
for (let i = 0; i <= 143; i++) FIXED_LIT_LEN[i] = 8;
for (let i = 144; i <= 255; i++) FIXED_LIT_LEN[i] = 9;
for (let i = 256; i <= 279; i++) FIXED_LIT_LEN[i] = 7;
for (let i = 280; i <= 287; i++) FIXED_LIT_LEN[i] = 8;
const FIXED_LIT_TABLE = buildHuffTable(FIXED_LIT_LEN, 288, null);

const FIXED_DIST_LEN = new Uint8Array(32).fill(5);
const FIXED_DIST_TABLE = buildHuffTable(FIXED_DIST_LEN, 32, null);

// 复用动态霍夫曼表缓冲区，减少小条目频繁解压时的 TypedArray 分配
const _dynLitBuf = new Int32Array(4096);
const _dynDistBuf = new Int32Array(2048);
const _dynClBuf = new Int32Array(1024);
const _codeLensBuf = new Uint8Array(288 + 32);
const _clLensBuf = new Uint8Array(19);

function inflateRaw(src, expectedSize) {
  const srcLen = src.length;
  let initCap =
    expectedSize > 0 && expectedSize <= MAX_UNCOMPRESSED_SIZE
      ? expectedSize
      : Math.min(MAX_UNCOMPRESSED_SIZE, Math.max(256, srcLen * 4));
  let out = new Uint8Array(initCap);
  let outPos = 0;

  let pos = 0;
  let bitBuf = 0;
  let bitCnt = 0;

  function ensureOut(add) {
    const need = outPos + add;
    if (need <= out.length) return;
    if (need > MAX_UNCOMPRESSED_SIZE) {
      throw new Error(
        "ZIP 条目解压后体积超过上限（" +
          need +
          " 字节），已中止以防解压炸弹",
      );
    }
    let newCap = out.length * 2;
    while (newCap < need) newCap *= 2;
    if (newCap > MAX_UNCOMPRESSED_SIZE) newCap = MAX_UNCOMPRESSED_SIZE;
    const grown = new Uint8Array(newCap);
    grown.set(out.subarray(0, outPos));
    out = grown;
  }

  let bfinal = 0;
  do {
    if (bitCnt < 3) {
      while (bitCnt <= 16 && pos < srcLen) {
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      if (bitCnt < 3) throw new Error("DEFLATE 流意外结束");
    }
    bfinal = bitBuf & 1;
    const btype = (bitBuf >>> 1) & 3;
    bitBuf >>>= 3;
    bitCnt -= 3;

    if (btype === 0) {
      // 非压缩块：跳过当前字节剩余位，按小端读取 LEN / NLEN
      const skip = bitCnt & 7;
      bitBuf >>>= skip;
      bitCnt -= skip;
      // 把已预读进 bitBuf 的整字节退回 pos，直接按字节读取
      pos -= bitCnt >> 3;
      bitBuf = 0;
      bitCnt = 0;
      if (pos + 4 > srcLen) throw new Error("DEFLATE 非压缩块头部截断");
      const len = src[pos] | (src[pos + 1] << 8);
      const nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen) throw new Error("DEFLATE 非压缩块校验失败");
      if (pos + len > srcLen) throw new Error("DEFLATE 非压缩块数据截断");
      ensureOut(len);
      out.set(src.subarray(pos, pos + len), outPos);
      pos += len;
      outPos += len;
      continue;
    }

    if (btype === 3) throw new Error("无效的 DEFLATE 块类型: 3");

    let litTable, distTable;
    if (btype === 1) {
      litTable = FIXED_LIT_TABLE;
      distTable = FIXED_DIST_TABLE;
    } else {
      while (bitCnt <= 16 && pos < srcLen) {
        bitBuf |= src[pos++] << bitCnt;
        bitCnt += 8;
      }
      if (bitCnt < 14) throw new Error("DEFLATE 动态表头截断");
      const hlit = (bitBuf & 31) + 257;
      const hdist = ((bitBuf >>> 5) & 31) + 1;
      const hclen = ((bitBuf >>> 10) & 15) + 4;
      bitBuf >>>= 14;
      bitCnt -= 14;

      const clLens = _clLensBuf;
      clLens.fill(0);
      for (let i = 0; i < hclen; i++) {
        if (bitCnt < 3) {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
          if (bitCnt < 3) throw new Error("DEFLATE 码长表截断");
        }
        clLens[CL_ORDER[i]] = bitBuf & 7;
        bitBuf >>>= 3;
        bitCnt -= 3;
      }
      const clTable = buildHuffTable(clLens, 19, _dynClBuf);
      if (!clTable) throw new Error("DEFLATE 码长霍夫曼表无效");

      const totalCodes = hlit + hdist;
      const codeLens = _codeLensBuf;
      let ci = 0;
      while (ci < totalCodes) {
        if (bitCnt < 15) {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
        }
        const e = clTable[bitBuf & ROOT_MASK];
        let sym;
        if (e >= 0) {
          const l = e >>> 16;
          if (l === 0 || l > bitCnt) throw new Error("DEFLATE 码长解码失败");
          bitBuf >>>= l;
          bitCnt -= l;
          sym = e & 0xffff;
        } else {
          if (bitCnt <= ROOT_BITS) throw new Error("DEFLATE 码长解码失败");
          const subOff = -e >>> 4;
          const subMask = (1 << (-e & 15)) - 1;
          const e2 = clTable[subOff + ((bitBuf >>> ROOT_BITS) & subMask)];
          const l2 = e2 >>> 16;
          const tl = ROOT_BITS + l2;
          if (l2 === 0 || tl > bitCnt) throw new Error("DEFLATE 码长解码失败");
          bitBuf >>>= tl;
          bitCnt -= tl;
          sym = e2 & 0xffff;
        }

        if (sym < 16) {
          codeLens[ci++] = sym;
        } else {
          let rep = 0;
          let val = 0;
          if (sym === 16) {
            if (bitCnt < 2) {
              while (bitCnt <= 16 && pos < srcLen) {
                bitBuf |= src[pos++] << bitCnt;
                bitCnt += 8;
              }
            }
            if (ci === 0 || bitCnt < 2) throw new Error("DEFLATE 码长重复无效");
            rep = 3 + (bitBuf & 3);
            val = codeLens[ci - 1];
            bitBuf >>>= 2;
            bitCnt -= 2;
          } else if (sym === 17) {
            if (bitCnt < 3) {
              while (bitCnt <= 16 && pos < srcLen) {
                bitBuf |= src[pos++] << bitCnt;
                bitCnt += 8;
              }
            }
            if (bitCnt < 3) throw new Error("DEFLATE 码长重复截断");
            rep = 3 + (bitBuf & 7);
            bitBuf >>>= 3;
            bitCnt -= 3;
          } else {
            if (bitCnt < 7) {
              while (bitCnt <= 16 && pos < srcLen) {
                bitBuf |= src[pos++] << bitCnt;
                bitCnt += 8;
              }
            }
            if (bitCnt < 7) throw new Error("DEFLATE 码长重复截断");
            rep = 11 + (bitBuf & 127);
            bitBuf >>>= 7;
            bitCnt -= 7;
          }
          if (ci + rep > totalCodes) throw new Error("DEFLATE 码长溢出");
          while (rep--) codeLens[ci++] = val;
        }
      }

      litTable = buildHuffTable(codeLens, hlit, _dynLitBuf);
      if (!litTable) throw new Error("DEFLATE 字面量霍夫曼表无效");
      distTable = buildHuffTable(
        codeLens.subarray(hlit, totalCodes),
        hdist,
        _dynDistBuf,
      );
    }

    // 主解码循环：先走安全区快路径（单轮最多读 8 字节、最多写 258 字节，免逐字节越界检查）
    const safeSrcEnd = srcLen - 8;
    let outSafeEnd = out.length - 258;
    let blockDone = false;
    while (pos <= safeSrcEnd && outPos <= outSafeEnd) {
      if (bitCnt < 15) {
        bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
        pos += 2;
        bitCnt += 16;
      }
      const e = litTable[bitBuf & ROOT_MASK];
      let sym;
      if (e > 0) {
        const l = e >>> 16;
        bitBuf >>>= l;
        bitCnt -= l;
        sym = e & 0xffff;
      } else if (e < 0) {
        const subOff = -e >>> 4;
        const subMask = (1 << (-e & 15)) - 1;
        const e2 = litTable[subOff + ((bitBuf >>> ROOT_BITS) & subMask)];
        const l2 = e2 >>> 16;
        if (l2 === 0) throw new Error("DEFLATE 数据损坏");
        const tl = ROOT_BITS + l2;
        bitBuf >>>= tl;
        bitCnt -= tl;
        sym = e2 & 0xffff;
      } else {
        throw new Error("DEFLATE 数据损坏");
      }

      if (sym < 256) {
        out[outPos++] = sym;
        continue;
      }
      if (sym === 256) {
        blockDone = true;
        break;
      }

      const li = sym - 257;
      if (li >= 29) throw new Error("无效的 DEFLATE 长度码");
      let len = LEN_BASE[li];
      const lex = LEN_EXTRA[li];
      if (lex) {
        if (bitCnt < lex) {
          bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
          pos += 2;
          bitCnt += 16;
        }
        len += bitBuf & ((1 << lex) - 1);
        bitBuf >>>= lex;
        bitCnt -= lex;
      }

      if (!distTable) throw new Error("DEFLATE 缺少距离霍夫曼表");
      if (bitCnt < 15) {
        bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
        pos += 2;
        bitCnt += 16;
      }
      const de = distTable[bitBuf & ROOT_MASK];
      let dsym;
      if (de > 0) {
        const dl = de >>> 16;
        bitBuf >>>= dl;
        bitCnt -= dl;
        dsym = de & 0xffff;
      } else if (de < 0) {
        const subOff = -de >>> 4;
        const subMask = (1 << (-de & 15)) - 1;
        const de2 = distTable[subOff + ((bitBuf >>> ROOT_BITS) & subMask)];
        const dl2 = de2 >>> 16;
        if (dl2 === 0) throw new Error("DEFLATE 距离解码失败");
        const dtl = ROOT_BITS + dl2;
        bitBuf >>>= dtl;
        bitCnt -= dtl;
        dsym = de2 & 0xffff;
      } else {
        throw new Error("DEFLATE 距离解码失败");
      }

      if (dsym >= 30) throw new Error("无效的 DEFLATE 距离码");
      let dist = DIST_BASE[dsym];
      const dex = DIST_EXTRA[dsym];
      if (dex) {
        if (bitCnt < dex) {
          bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
          pos += 2;
          bitCnt += 16;
        }
        dist += bitBuf & ((1 << dex) - 1);
        bitBuf >>>= dex;
        bitCnt -= dex;
      }

      if (dist > outPos) throw new Error("DEFLATE 回溯距离越界");
      if (dist === 1) {
        const b = out[outPos - 1];
        if (len <= 16) {
          for (let k = 0; k < len; k++) out[outPos + k] = b;
        } else {
          out.fill(b, outPos, outPos + len);
        }
        outPos += len;
      } else if (len <= dist) {
        if (len <= 64) {
          const srcP = outPos - dist;
          for (let k = 0; k < len; k++) out[outPos + k] = out[srcP + k];
        } else {
          out.copyWithin(outPos, outPos - dist, outPos - dist + len);
        }
        outPos += len;
      } else {
        const end = outPos + len;
        while (outPos < end) {
          out[outPos] = out[outPos - dist];
          outPos++;
        }
      }
    }

    // 尾部/扩容安全路径
    if (!blockDone)
    for (;;) {
      if (bitCnt < 15) {
        if (pos + 2 <= srcLen) {
          bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
          pos += 2;
          bitCnt += 16;
        } else {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
        }
      }
      const e = litTable[bitBuf & ROOT_MASK];
      let sym;
      if (e >= 0) {
        const l = e >>> 16;
        if (l === 0 || l > bitCnt) throw new Error("DEFLATE 数据损坏");
        bitBuf >>>= l;
        bitCnt -= l;
        sym = e & 0xffff;
      } else {
        if (bitCnt <= ROOT_BITS) throw new Error("DEFLATE 数据损坏");
        const subOff = -e >>> 4;
        const subMask = (1 << (-e & 15)) - 1;
        const e2 = litTable[subOff + ((bitBuf >>> ROOT_BITS) & subMask)];
        const l2 = e2 >>> 16;
        const tl = ROOT_BITS + l2;
        if (l2 === 0 || tl > bitCnt) throw new Error("DEFLATE 数据损坏");
        bitBuf >>>= tl;
        bitCnt -= tl;
        sym = e2 & 0xffff;
      }

      if (sym < 256) {
        if (outPos >= out.length) ensureOut(1);
        out[outPos++] = sym;
        continue;
      }
      if (sym === 256) break;

      const li = sym - 257;
      if (li >= 29) throw new Error("无效的 DEFLATE 长度码");
      let len = LEN_BASE[li];
      const lex = LEN_EXTRA[li];
      if (lex) {
        if (bitCnt < lex) {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
          if (bitCnt < lex) throw new Error("DEFLATE 长度扩展位截断");
        }
        len += bitBuf & ((1 << lex) - 1);
        bitBuf >>>= lex;
        bitCnt -= lex;
      }

      if (!distTable) throw new Error("DEFLATE 缺少距离霍夫曼表");
      if (bitCnt < 15) {
        if (pos + 2 <= srcLen) {
          bitBuf |= (src[pos] | (src[pos + 1] << 8)) << bitCnt;
          pos += 2;
          bitCnt += 16;
        } else {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
        }
      }
      const de = distTable[bitBuf & ROOT_MASK];
      let dsym;
      if (de >= 0) {
        const dl = de >>> 16;
        if (dl === 0 || dl > bitCnt) throw new Error("DEFLATE 距离解码失败");
        bitBuf >>>= dl;
        bitCnt -= dl;
        dsym = de & 0xffff;
      } else {
        if (bitCnt <= ROOT_BITS) throw new Error("DEFLATE 距离解码失败");
        const subOff = -de >>> 4;
        const subMask = (1 << (-de & 15)) - 1;
        const de2 = distTable[subOff + ((bitBuf >>> ROOT_BITS) & subMask)];
        const dl2 = de2 >>> 16;
        const dtl = ROOT_BITS + dl2;
        if (dl2 === 0 || dtl > bitCnt) throw new Error("DEFLATE 距离解码失败");
        bitBuf >>>= dtl;
        bitCnt -= dtl;
        dsym = de2 & 0xffff;
      }

      if (dsym >= 30) throw new Error("无效的 DEFLATE 距离码");
      let dist = DIST_BASE[dsym];
      const dex = DIST_EXTRA[dsym];
      if (dex) {
        if (bitCnt < dex) {
          while (bitCnt <= 16 && pos < srcLen) {
            bitBuf |= src[pos++] << bitCnt;
            bitCnt += 8;
          }
          if (bitCnt < dex) throw new Error("DEFLATE 距离扩展位截断");
        }
        dist += bitBuf & ((1 << dex) - 1);
        bitBuf >>>= dex;
        bitCnt -= dex;
      }

      if (dist > outPos) throw new Error("DEFLATE 回溯距离越界");
      if (outPos + len > out.length) ensureOut(len);

      if (dist === 1) {
        if (len <= 16) {
          const b = out[outPos - 1];
          for (let k = 0; k < len; k++) out[outPos + k] = b;
        } else {
          out.fill(out[outPos - 1], outPos, outPos + len);
        }
        outPos += len;
      } else if (len <= dist) {
        if (len <= 64) {
          let srcP = outPos - dist;
          for (let k = 0; k < len; k++) out[outPos + k] = out[srcP + k];
        } else {
          out.copyWithin(outPos, outPos - dist, outPos - dist + len);
        }
        outPos += len;
      } else {
        let end = outPos + len;
        while (outPos < end) {
          out[outPos] = out[outPos - dist];
          outPos++;
        }
      }
    }
  } while (!bfinal);

  return outPos === out.length ? out : out.subarray(0, outPos);
}

// ASCII 文件名快速解码：绝大多数 ZIP 条目名仅含 ASCII，避免逐个构造 subarray 再进 TextDecoder
function decodeZipName(data, start, len) {
  let ascii = true;
  for (let i = 0; i < len; i++) {
    if (data[start + i] >= 0x80) {
      ascii = false;
      break;
    }
  }
  if (ascii) {
    if (len <= 128) {
      let s = "";
      for (let i = 0; i < len; i++) s += String.fromCharCode(data[start + i]);
      return s;
    }
    return String.fromCharCode.apply(null, data.subarray(start, start + len));
  }
  return _utf8Decoder.decode(data.subarray(start, start + len));
}

export async function readZip(data) {
  if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const len = data.byteLength;
  // 查找 End of Central Directory 记录
  let eocd = -1;
  for (let i = len - 22; i >= 0 && i >= len - 22 - 65535; i--) {
    if (
      data[i] === 0x50 &&
      data[i + 1] === 0x4b &&
      data[i + 2] === 0x05 &&
      data[i + 3] === 0x06
    ) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("无效的 OFD/ZIP 文件：未找到 EOCD");
  if (view.getUint32(eocd + 16, true) === 0xffffffff) {
    throw new Error("暂不支持 ZIP64 格式的 OFD 文件");
  }
  const cdEntries = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const entries = Object.create(null);
  let off = cdOffset;
  for (let i = 0; i < cdEntries; i++) {
    if (view.getUint32(off, true) !== 0x02014b50) break;
    const compMethod = view.getUint16(off + 10, true);
    const compSize = view.getUint32(off + 20, true);
    const uncompSize = view.getUint32(off + 24, true);
    const nameLen = view.getUint16(off + 28, true);
    const extraLen = view.getUint16(off + 30, true);
    const commentLen = view.getUint16(off + 32, true);
    const localOff = view.getUint32(off + 42, true);
    const name = decodeZipName(data, off + 46, nameLen);
    entries[name] = { compMethod, compSize, uncompSize, localOff };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return { data, view, entries, cache: new LRUCache(ZIP_ENTRY_CACHE_MAX) };
}

export function readEntrySync(zip, name) {
  if (!zip) return null;
  if (zip.cache && zip.cache.has(name)) return zip.cache.get(name);
  const e = zip.entries[name];
  if (!e) return null;
  const lOff = e.localOff;
  const d = zip.data;
  const nameLen = d[lOff + 26] | (d[lOff + 27] << 8);
  const extraLen = d[lOff + 28] | (d[lOff + 29] << 8);
  const dataStart = lOff + 30 + nameLen + extraLen;
  const compressed = d.subarray(dataStart, dataStart + e.compSize);
  let result = null;
  if (e.compMethod === 0) {
    result = compressed;
  } else if (e.compMethod === 8) {
    // 先按声明体积拦截；uncompSize 可能与实际不符，解压时按真实体积再次校验
    if (e.uncompSize > MAX_UNCOMPRESSED_SIZE) {
      throw new Error(
        "ZIP 条目声明解压体积过大（" +
          e.uncompSize +
          " 字节），已中止以防解压炸弹",
      );
    }
    result = inflateRaw(compressed, e.uncompSize);
  } else {
    throw new Error("不支持的压缩方法: " + e.compMethod);
  }
  if (zip.cache) zip.cache.set(name, result);
  return result;
}

export function readEntryTextSync(zip, name) {
  const bytes = readEntrySync(zip, name);
  if (!bytes) return null;
  return _utf8Decoder.decode(bytes);
}

export async function readEntry(zip, name) {
  return readEntrySync(zip, name);
}

export async function readEntryText(zip, name) {
  return readEntryTextSync(zip, name);
}

/* ---------- 字节与编码工具（base64 / hex / 比较） ---------- */
export function bytesToBase64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

// base64 → 字节。做三件事以防真实文档里的脏输入直接抛异常：
//   1) 去空白/NULL —— XML 里的内嵌图像 base64 常带换行；
//   2) URL-safe 字符 '-' '_' 转回 '+' '/' —— 否则 atob 抛 InvalidCharacterError；
//   3) 按需补 '=' 填充，并对长度 %4===1 的非法输入显式报错而非静默出错。
export function base64ToBytes(b64) {
  let s = String(b64);
  if (/[\s\x00\-_]/.test(s)) {
    s = s.replace(/[\s\x00]/g, "").replace(/-/g, "+").replace(/_/g, "/");
  }
  const pad = s.length % 4;
  if (pad === 2) s += "==";
  else if (pad === 3) s += "=";
  else if (pad === 1) throw new Error("base64 长度非法");
  let bin;
  if (typeof atob === "function") {
    bin = atob(s);
  } else {
    // 兜底实现（无 atob 的环境），'=' 视为组内结束
    const table =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const eq = "=".charCodeAt(0);
    bin = "";
    for (let i = 0; i < s.length; i += 4) {
      const c = [s[i], s[i + 1], s[i + 2], s[i + 3]].map((ch) =>
        ch === "=" ? eq : table.indexOf(ch),
      );
      const n = (c[0] << 18) | (c[1] << 12) | (c[2] << 6) | c[3];
      bin += String.fromCharCode((n >> 16) & 255, (n >> 8) & 255, n & 255);
    }
    const eqs = /\=*$/.exec(s)[0].length;
    if (eqs) bin = bin.slice(0, 3 - eqs);
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// 摘要比对。部分国密厂商 SDK（如 Provider="sdt"）会把摘要写入固定长度缓冲区
// （实测为 128 字节）并在尾部补零，因此 CheckValue 长度可能大于摘要本身。
// 此时允许「尾部全为 0」的补零形态，只比对前 digest.length 字节。
export function digestMatches(digest, expected) {
  if (bytesEqual(digest, expected)) return true;
  if (expected.length <= digest.length) return false;
  for (let i = digest.length; i < expected.length; i++)
    if (expected[i] !== 0) return false;
  return bytesEqual(digest, expected.subarray(0, digest.length));
}
