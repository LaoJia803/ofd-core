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

function parseZipCentralDirectory(data, view, len) {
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
  return {
    cdEntries: view.getUint16(eocd + 10, true),
    cdSize: view.getUint32(eocd + 12, true),
    cdOffset: view.getUint32(eocd + 16, true),
  };
}

function parseZipEntries(data, view, cdOffset, cdEntries) {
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
    entries[name] = {
      compMethod,
      compSize,
      uncompSize,
      localOff,
      cdNameLen: nameLen,
      cdExtraLen: extraLen,
    };
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export async function readZip(data) {
  if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const len = data.byteLength;
  const { cdEntries, cdOffset } = parseZipCentralDirectory(data, view, len);
  const entries = parseZipEntries(data, view, cdOffset, cdEntries);
  return { data, view, entries, cache: new LRUCache(ZIP_ENTRY_CACHE_MAX) };
}

// ==================== HTTP HEAD + Range 切片加载 ====================
const DEFAULT_RANGE_CHUNK = 128 * 1024; // 单片 128 KB
const DEFAULT_MIN_RANGE_SIZE = 64 * 1024; // 小于 64 KB 的文件直接整包 GET 更快
const MAX_COALESCED_CHUNKS = 4; // 按需合并连续切片上限（默认 512 KB）

// 获取一段连续切片 [startChunk..endChunk]（闭区间），共享 inFlight 去重避免重复下载
async function fetchChunkRun(rs, startChunk, endChunk) {
  const startByte = startChunk * rs.chunkSize;
  const endByte = Math.min(rs.totalSize, (endChunk + 1) * rs.chunkSize) - 1;
  const reqPromise = (async () => {
    const res = await rs.fetchFn(rs.url, {
      headers: { Range: "bytes=" + startByte + "-" + endByte },
      signal: rs.controller.signal,
    });
    if (res.status !== 206 && res.status !== 200) {
      throw new Error("切片请求失败: " + res.status + " " + res.statusText);
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (res.status === 200) {
      // 服务端忽略 Range 返回整包：直接写满整个缓冲并标记全部完成
      rs.data.set(buf.subarray(0, rs.totalSize), 0);
      for (let c = 0; c < rs.chunkCount; c++) {
        if (!rs.loadedChunks[c]) {
          rs.loadedChunks[c] = 1;
          rs.loadedCount++;
        }
      }
      rs.loadedBytes = rs.totalSize;
      rs.complete = true;
      rs.emitProgress("complete");
      return;
    }
    const expectedLen = endByte - startByte + 1;
    if (buf.byteLength !== expectedLen) {
      throw new Error(
        "切片长度不匹配: 期望 " + expectedLen + " 实际 " + buf.byteLength,
      );
    }
    rs.data.set(buf, startByte);
    let newlyLoaded = 0;
    for (let c = startChunk; c <= endChunk; c++) {
      if (!rs.loadedChunks[c]) {
        rs.loadedChunks[c] = 1;
        rs.loadedCount++;
        const cStart = c * rs.chunkSize;
        const cEnd = Math.min(rs.totalSize, cStart + rs.chunkSize);
        newlyLoaded += cEnd - cStart;
      }
    }
    rs.loadedBytes += newlyLoaded;
    if (rs.loadedCount >= rs.chunkCount) rs.complete = true;
    rs.emitProgress(rs.complete ? "complete" : "downloading");
  })();

  for (let c = startChunk; c <= endChunk; c++) {
    rs.inFlight.set(c, reqPromise);
  }
  try {
    await reqPromise;
  } finally {
    for (let c = startChunk; c <= endChunk; c++) {
      if (rs.inFlight.get(c) === reqPromise) rs.inFlight.delete(c);
    }
  }
}

async function ensureByteRange(rs, startByte, endByte) {
  if (rs.complete) return;
  const clampedStart = Math.max(0, startByte);
  const clampedEnd = Math.min(rs.totalSize, endByte);
  if (clampedEnd <= clampedStart) return;
  const c0 = Math.floor(clampedStart / rs.chunkSize);
  const c1 = Math.floor((clampedEnd - 1) / rs.chunkSize);
  const waits = new Set();
  const missing = [];
  for (let c = c0; c <= c1; c++) {
    if (rs.loadedChunks[c]) continue;
    const inflight = rs.inFlight.get(c);
    if (inflight) waits.add(inflight);
    else missing.push(c);
  }
  // 将连续缺失切片合并为少量 Range 请求并发拉取
  let i = 0;
  while (i < missing.length) {
    const runStart = missing[i];
    let runEnd = runStart;
    while (
      i + 1 < missing.length &&
      missing[i + 1] === runEnd + 1 &&
      runEnd - runStart + 1 < MAX_COALESCED_CHUNKS
    ) {
      i++;
      runEnd = missing[i];
    }
    waits.add(fetchChunkRun(rs, runStart, runEnd));
    i++;
  }
  if (waits.size) await Promise.all(waits);
}

// 批量确保多个 ZIP 条目对应的字节区间已拉取到本地缓冲
export async function ensureEntries(zip, names) {
  if (!zip || !zip._range || zip._range.complete || !names || !names.length)
    return;
  const rs = zip._range;
  const missingSet = new Set();
  const waits = new Set();
  const validEntries = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (!name || (zip.cache && zip.cache.has(name))) continue;
    const e = zip.entries[name];
    if (!e) continue;
    validEntries.push(e);
    // 预估局部文件头最大长度（部分打包器局部 extra 略大于中央目录），先一次拉够
    const estHeader = 30 + (e.cdNameLen || 0) + Math.max(e.cdExtraLen || 0, 64);
    const startByte = e.localOff;
    const endByte = Math.min(rs.totalSize, startByte + estHeader + e.compSize);
    const c0 = Math.floor(startByte / rs.chunkSize);
    const c1 = Math.floor((endByte - 1) / rs.chunkSize);
    for (let c = c0; c <= c1; c++) {
      if (rs.loadedChunks[c]) continue;
      const inflight = rs.inFlight.get(c);
      if (inflight) waits.add(inflight);
      else missingSet.add(c);
    }
  }
  if (missingSet.size) {
    const missing = Array.from(missingSet).sort((a, b) => a - b);
    let i = 0;
    while (i < missing.length) {
      const runStart = missing[i];
      let runEnd = runStart;
      while (
        i + 1 < missing.length &&
        missing[i + 1] === runEnd + 1 &&
        runEnd - runStart + 1 < MAX_COALESCED_CHUNKS
      ) {
        i++;
        runEnd = missing[i];
      }
      waits.add(fetchChunkRun(rs, runStart, runEnd));
      i++;
    }
  }
  if (waits.size) await Promise.all(waits);
  // 极少数情况局部文件头 extra 超过 64 字节导致数据尾超出初次拉取区间，补拉剩余字节
  for (let i = 0; i < validEntries.length; i++) {
    const e = validEntries[i];
    const lOff = e.localOff;
    const d = zip.data;
    const nameLen = d[lOff + 26] | (d[lOff + 27] << 8);
    const extraLen = d[lOff + 28] | (d[lOff + 29] << 8);
    const actualEnd = lOff + 30 + nameLen + extraLen + e.compSize;
    await ensureByteRange(rs, lOff, actualEnd);
  }
}

export async function ensureEntry(zip, name) {
  if (!zip || !zip._range || zip._range.complete || !name) return;
  return ensureEntries(zip, [name]);
}

// 后台渐进切片下载：不阻塞首屏，与按需请求共用 inFlight 去重表
export function startBackgroundDownload(zip) {
  if (!zip || !zip._range) return;
  const rs = zip._range;
  if (rs.bgStarted || rs.complete || !rs.background) return;
  rs.bgStarted = true;
  const concurrency = Math.max(1, rs.concurrency || 2);
  let cursor = 0;
  const worker = async () => {
    while (!rs.complete && !rs.controller.signal.aborted) {
      let nextChunk = -1;
      while (cursor < rs.chunkCount) {
        const c = cursor++;
        if (!rs.loadedChunks[c] && !rs.inFlight.has(c)) {
          nextChunk = c;
          break;
        }
      }
      if (nextChunk < 0) break;
      try {
        await fetchChunkRun(rs, nextChunk, nextChunk);
      } catch (e) {
        if (rs.controller.signal.aborted) break;
        // 后台单切片网络抖动不打断前台阅读，留待按需读取时再重试
        break;
      }
    }
  };
  const workers = [];
  for (let w = 0; w < concurrency; w++) workers.push(worker());
  rs.bgPromise = Promise.all(workers).catch(() => {});
}

export function abortRangeDownload(zip) {
  if (zip && zip._range && zip._range.controller) {
    zip._range.controller.abort();
  }
}

// 先发 HEAD 探测文件大小与 Range 能力，再按切片拉取尾部 EOCD 与中央目录。
// 返回：{ zip } 表示启用切片加载；{ fallbackFull: Uint8Array } 表示服务端直接回了整包；null 表示应回退普通 GET。
export async function readZipFromUrl(url, opts) {
  opts = opts || {};
  if (opts.range === false) return null;
  const fetchFn = opts.fetch || fetch;
  const chunkSize =
    opts.chunkSize > 0 ? opts.chunkSize : DEFAULT_RANGE_CHUNK;
  const minRangeSize =
    opts.minRangeSize >= 0 ? opts.minRangeSize : DEFAULT_MIN_RANGE_SIZE;
  const onProgress = typeof opts.onProgress === "function" ? opts.onProgress : null;
  const controller = new AbortController();
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort();
    else opts.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }

  let headRes;
  try {
    headRes = await fetchFn(url, { method: "HEAD", signal: controller.signal });
  } catch (e) {
    if (controller.signal.aborted) throw e;
    return null;
  }
  if (!headRes.ok) return null;
  const headLen = parseInt(headRes.headers.get("content-length") || "", 10);
  const acceptRanges = (headRes.headers.get("accept-ranges") || "").toLowerCase();
  const headEncoding = (headRes.headers.get("content-encoding") || "").toLowerCase();
  // 部分 CDN（如 GitHub Pages/Fastly）在 HEAD 上会返回 content-encoding: gzip，
  // 此时 content-length 是压缩后的传输体积，并非原始文件真实大小。
  const headCompressed = !!(headEncoding && headEncoding !== "identity");
  if (!Number.isFinite(headLen) || headLen <= 0) return null;
  if (acceptRanges === "none") return null;
  if (!headCompressed && headLen <= minRangeSize) return null;

  const parseContentRange = (hdr) => {
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+)$/i.exec((hdr || "").trim());
    if (!m) return null;
    return {
      start: parseInt(m[1], 10),
      end: parseInt(m[2], 10),
      total: parseInt(m[3], 10),
    };
  };

  if (onProgress) {
    onProgress({
      loaded: 0,
      total: headLen,
      percent: 0,
      phase: "head",
      rangeMode: true,
    });
  }

  // HEAD 带压缩编码时，用后缀 Range（bytes=-65557）直接取真实文件尾并从 Content-Range 读真实总大小；
  // 否则按切片边界对齐拉取尾部（覆盖 EOCD + 最大 64 KB ZIP 注释）。
  const TAIL_PROBE = 65557;
  let tailStartReq;
  let rangeHeader;
  if (headCompressed) {
    tailStartReq = -1;
    rangeHeader = "bytes=-" + TAIL_PROBE;
  } else {
    const tailStartByte = Math.max(0, headLen - TAIL_PROBE);
    tailStartReq = Math.floor(tailStartByte / chunkSize) * chunkSize;
    rangeHeader = "bytes=" + tailStartReq + "-" + (headLen - 1);
  }

  let tailRes = await fetchFn(url, {
    headers: { Range: rangeHeader },
    signal: controller.signal,
  });
  if (tailRes.status === 200) {
    // 服务端不支持 Range 直接返回了整包，直接复用本次响应避免二次请求
    const full = new Uint8Array(await tailRes.arrayBuffer());
    return { fallbackFull: full };
  }
  if (tailRes.status !== 206) return null;
  let tailBuf = new Uint8Array(await tailRes.arrayBuffer());
  let cr = parseContentRange(tailRes.headers.get("content-range"));

  let totalSize;
  let tailStart;
  if (cr) {
    totalSize = cr.total;
    tailStart = cr.start;
    if (tailBuf.byteLength !== cr.end - cr.start + 1) return null;
    // 若 HEAD 未暴露 content-encoding 但 Content-Range 显示真实大小更大，说明上次拉的不是文件尾，补拉真正的文件尾
    if (cr.end < totalSize - 1) {
      const realStart = Math.floor(Math.max(0, totalSize - TAIL_PROBE) / chunkSize) * chunkSize;
      tailRes = await fetchFn(url, {
        headers: { Range: "bytes=" + realStart + "-" + (totalSize - 1) },
        signal: controller.signal,
      });
      if (tailRes.status !== 206) return null;
      tailBuf = new Uint8Array(await tailRes.arrayBuffer());
      if (tailBuf.byteLength !== totalSize - realStart) return null;
      tailStart = realStart;
    }
  } else {
    // 跨域未暴露 Content-Range 时：若 HEAD 被压缩则无法得知真实大小，安全回退整包下载
    if (headCompressed) return null;
    totalSize = headLen;
    tailStart = tailStartReq;
    if (tailBuf.byteLength !== totalSize - tailStart) return null;
  }

  if (totalSize <= minRangeSize) return null;

  const chunkCount = Math.ceil(totalSize / chunkSize);
  const data = new Uint8Array(totalSize);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const loadedChunks = new Uint8Array(chunkCount);
  const rs = {
    url,
    fetchFn,
    totalSize,
    chunkSize,
    chunkCount,
    data,
    loadedChunks,
    loadedCount: 0,
    loadedBytes: 0,
    inFlight: new Map(),
    complete: false,
    background: opts.background !== false,
    concurrency: opts.concurrency || 2,
    bgStarted: false,
    bgPromise: null,
    controller,
    emitProgress(phase) {
      if (!onProgress) return;
      const percent = rs.totalSize
        ? Math.min(100, Math.round((rs.loadedBytes / rs.totalSize) * 100))
        : 100;
      onProgress({
        loaded: rs.loadedBytes,
        total: rs.totalSize,
        percent,
        phase,
        rangeMode: true,
      });
    },
  };

  data.set(tailBuf, tailStart);
  // 仅标记被 tailBuf 完整覆盖的切片，避免未对齐的后缀切片把前半截空白误标为已下载
  const firstFullChunk = Math.ceil(tailStart / chunkSize);
  for (let c = firstFullChunk; c < chunkCount; c++) {
    loadedChunks[c] = 1;
    rs.loadedCount++;
    const cStart = c * chunkSize;
    rs.loadedBytes += Math.min(totalSize, cStart + chunkSize) - cStart;
  }
  if (rs.loadedCount >= chunkCount) rs.complete = true;
  rs.emitProgress("directory");

  let cdInfo;
  try {
    cdInfo = parseZipCentralDirectory(data, view, totalSize);
  } catch (e) {
    // 尾部未找到合法 EOCD（例如代理篡改 Range 响应），安全回退整包下载再由标准路径校验
    return null;
  }
  const { cdEntries, cdSize, cdOffset } = cdInfo;
  if (cdOffset < tailStart) {
    await ensureByteRange(rs, cdOffset, cdOffset + cdSize);
  }
  const entries = parseZipEntries(data, view, cdOffset, cdEntries);
  const zip = {
    data,
    view,
    entries,
    cache: new LRUCache(ZIP_ENTRY_CACHE_MAX),
    _range: rs,
  };
  return { zip };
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
  await ensureEntry(zip, name);
  return readEntrySync(zip, name);
}

export async function readEntryText(zip, name) {
  await ensureEntry(zip, name);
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
