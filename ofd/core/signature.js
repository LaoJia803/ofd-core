import {
  extractCertValidity,
  extractSealAttrsFromTree,
  extractSignatureValue,
  extractSignerNameFromCerts,
  parseTlvTree,
} from "./asn1.js";
import { hashBytes } from "./md.js";
import { parseSealOfd } from "./page.js";
import { parseXml } from "./parser.js";
import {
  collectCerts,
  decodeAscii,
  extractSealName,
  extractSealPicture,
  oidDotStr,
} from "./seal.js";
import {
  bytesToBase64,
  ensureEntries,
  ensureEntry,
  readEntrySync,
  readEntryTextSync,
} from "./zip.js";
import { resolvePath } from "../shared/path.js";
import {
  attr,
  child,
  children,
  parseBox,
  text,
} from "../shared/xml.js";

const _utf8Decoder = new TextDecoder("utf-8");

// 懒提取签名详情（SM3 摘要、ASN.1 证书/印章属性、回退签章时间/算法），
// 仅在 getSignatures() / verifySignature() 时触发，避免纯预览加载阶段付出 ASN.1 与哈希开销。
export async function ensureSignatureDetails(sig) {
  if (!sig || sig._detailsLoaded) return sig;
  sig._detailsLoaded = true;
  const sigRaw = sig._sigRaw;
  const svBytes = sig._svBytes;
  sig._sigRaw = null;
  sig._svBytes = null;

  if (sigRaw) {
    try {
      const d = await hashBytes(sigRaw, "SM3");
      let hex = "";
      for (let i = 0; i < d.length; i++)
        hex += ("0" + d[i].toString(16)).slice(-2);
      sig.signatureDigest = hex;
    } catch (e) {
      sig.signatureDigest = "";
    }
  }

  let sealName = null;
  let signerName = null;
  let certs = null;
  let svTree = null;
  if (svBytes) {
    sealName = extractSealName(svBytes);
    try {
      certs = collectCerts(svBytes);
      signerName = extractSignerNameFromCerts(certs, sealName);
    } catch (e) {
      certs = [];
    }
    if (svBytes.length >= 10) {
      try {
        svTree = parseTlvTree(svBytes);
      } catch (e) {
        svTree = null;
      }
    }
    sig.signatureValueHex = extractSignatureValue(svBytes);
  }

  // 回退提取签章时间和签名方法：单次遍历复用的 svTree
  if ((!sig.signTime || !sig.signatureMethod) && svTree) {
    try {
      const tsRe = /^\d{14}Z$/;
      const signAlgRe =
        /^(1\.2\.156\.10197\.1\.501|1\.2\.840\.113549\.1\.1\.\d+|1\.2\.840\.10045\.4\.3)$/;
      (function find(node) {
        if ((!sig.signTime || !sig.signatureMethod) && node.children) {
          for (const c of node.children) find(c);
        }
        if (!sig.signTime && (node.tag === 0x17 || node.tag === 0x18)) {
          const s = decodeAscii(node);
          if (tsRe.test(s)) sig.signTime = s;
        }
        if (
          !sig.signTime &&
          node.tag === 0x04 &&
          node.content &&
          node.content.length >= 14 &&
          node.content.length <= 20
        ) {
          const s = decodeAscii(node);
          if (tsRe.test(s.trim())) sig.signTime = s.trim();
        }
        if (!sig.signatureMethod && node.tag === 0x06) {
          const oid = oidDotStr(node.content);
          if (signAlgRe.test(oid)) sig.signatureMethod = oid;
        }
      })(svTree);
      if (!sig.signTime || !sig.signatureMethod) {
        (function findInOctets(node) {
          if ((!sig.signTime || !sig.signatureMethod) && node.children) {
            for (const c of node.children) findInOctets(c);
          }
          if (
            node.tag === 0x04 &&
            node.content &&
            node.content.length > 10
          ) {
            try {
              const inner = parseTlvTree(node.content);
              if (inner) find(inner);
            } catch (e) {
              console.warn("[OFD] 签名 SignedValue 嵌套解析失败", e);
            }
          }
        })(svTree);
      }
    } catch (e) {
      /* 签名值解析失败不影响整体 */
    }
  }

  sig.signer = signerName || sealName || sig.provider || "";
  sig.sealAttrs = svTree ? extractSealAttrsFromTree(svTree) : null;
  sig.certValidity = certs ? certs.map(extractCertValidity).filter(Boolean) : [];
  return sig;
}

// ==================== 签名解析 ====================
export async function parseSignatures(signaturesPath, zip) {
  const stamps = [];
  const signatures = [];
  await ensureEntry(zip, signaturesPath);
  const sigsXmlText = readEntryTextSync(zip, signaturesPath);
  if (!sigsXmlText) return { stamps, signatures };
  const sigsRoot = parseXml(sigsXmlText).documentElement;
  const sigEls = children(sigsRoot, "Signature");
  if (zip._range && !zip._range.complete && sigEls.length) {
    const sigPaths = [];
    for (const sig of sigEls) {
      const loc = attr(sig, "BaseLoc");
      if (loc) sigPaths.push(resolvePath(signaturesPath, loc));
    }
    if (sigPaths.length) await ensureEntries(zip, sigPaths);
  }

  for (const sig of sigEls) {
    const sigBaseLoc = attr(sig, "BaseLoc");
    if (!sigBaseLoc) continue;
    const sigPath = resolvePath(signaturesPath, sigBaseLoc);
    const sigRaw = readEntrySync(zip, sigPath);
    if (!sigRaw) continue;
    const sigXmlText = _utf8Decoder.decode(sigRaw);
    const sigRoot = parseXml(sigXmlText).documentElement;
    const signedInfo = child(sigRoot, "SignedInfo");

    let provider = "";
    let providerVersion = "";
    let signTime = "";
    let checkMethod = "";
    let signatureMethod = "";
    const references = [];
    if (signedInfo) {
      const providerEl = child(signedInfo, "Provider");
      if (providerEl) {
        provider =
          attr(providerEl, "ProviderName") ||
          text(child(providerEl, "ProviderName")) ||
          attr(providerEl, "Company") ||
          "";
        providerVersion = attr(providerEl, "Version") || "";
      }
      signatureMethod = text(child(signedInfo, "SignatureMethod")) || "";
      signTime = text(child(signedInfo, "SignatureDateTime")) || "";
      const refsEl = child(signedInfo, "References");
      if (refsEl) {
        checkMethod = attr(refsEl, "CheckMethod") || "";
        for (const ref of children(refsEl, "Reference")) {
          references.push({
            fileRef: attr(ref, "FileRef") || "",
            checkValue: text(child(ref, "CheckValue")) || "",
          });
        }
      }
    }

    let sealDataUrl = null;
    let sealOfd = null;
    const sealEl = signedInfo ? child(signedInfo, "Seal") : null;
    if (sealEl) {
      const sealBaseLoc = text(child(sealEl, "BaseLoc"));
      if (sealBaseLoc) {
        const sealPath = resolvePath(sigPath, sealBaseLoc);
        await ensureEntry(zip, sealPath);
        const sealBytes = readEntrySync(zip, sealPath);
        if (sealBytes) {
          const pic = extractSealPicture(sealBytes);
          if (pic) {
            if (pic.type === "png") {
              sealDataUrl =
                "data:image/png;base64," + bytesToBase64(pic.data);
            } else if (pic.type === "jpeg") {
              sealDataUrl =
                "data:image/jpeg;base64," + bytesToBase64(pic.data);
            } else if (pic.type === "ofd") {
              sealOfd = await parseSealOfd(pic.data);
            }
          }
        }
      }
    }

    let signedValuePath = "";
    let svBytes = null;
    const signedValue = child(sigRoot, "SignedValue");
    if (signedValue) {
      signedValuePath = text(signedValue);
      if (signedValuePath) {
        const svFull = resolvePath(sigPath, signedValuePath);
        await ensureEntry(zip, svFull);
        svBytes = readEntrySync(zip, svFull);
      }
    }

    if (!sealDataUrl && !sealOfd && svBytes) {
      const pic = extractSealPicture(svBytes);
      if (pic) {
        if (pic.type === "png") {
          sealDataUrl = "data:image/png;base64," + bytesToBase64(pic.data);
        } else if (pic.type === "jpeg") {
          sealDataUrl = "data:image/jpeg;base64," + bytesToBase64(pic.data);
        } else if (pic.type === "ofd") {
          sealOfd = await parseSealOfd(pic.data);
        }
      }
    }

    const pageRefs = [];
    const positions = [];
    if (signedInfo) {
      for (const sa of children(signedInfo, "StampAnnot")) {
        const pageRef = attr(sa, "PageRef");
        const boundary = parseBox(attr(sa, "Boundary"));
        const clip = attr(sa, "Clip") ? parseBox(attr(sa, "Clip")) : null;
        stamps.push({
          pageRef,
          boundary,
          clip,
          sealDataUrl,
          sealName: null,
          sealOfd,
        });
        if (pageRef && pageRefs.indexOf(pageRef) < 0) pageRefs.push(pageRef);
        if (pageRef && boundary) positions.push({ pageRef, boundary });
      }
    }

    signatures.push({
      id: attr(sig, "ID") || "",
      signer: provider || "",
      signTime,
      provider,
      providerVersion,
      checkMethod,
      signatureMethod,
      sealDataUrl,
      sealOfd,
      pages: pageRefs,
      positions,
      references,
      signedValuePath,
      signedValueSize: svBytes ? svBytes.length : 0,
      signaturePath: "/" + sigPath,
      signatureDigest: "",
      signatureValueHex: "",
      sealAttrs: null,
      certValidity: [],
      hasSignedValue: !!(svBytes && svBytes.length),
      _detailsLoaded: false,
      _sigRaw: sigRaw,
      _svBytes: svBytes,
    });
  }
  return { stamps, signatures };
}
