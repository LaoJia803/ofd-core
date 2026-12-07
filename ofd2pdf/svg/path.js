// SVG 路径 → PDF 路径：Q 转三次贝塞尔、A 弧拆分、可选矩阵变换。
import { fmtNum } from "../core/util.js";

/* ------------------------- SVG 路径 → PDF ------------------------- */
// SVG 弧（端点参数化）→ 若干三次贝塞尔段
function arcToCubics(x0, y0, rx, ry, rotDeg, laf, sf, x1, y1) {
  const segs = [];
  if (x0 === x1 && y0 === y1) return segs;
  rx = Math.abs(rx); ry = Math.abs(ry);
  if (rx === 0 || ry === 0) { segs.push({ c1: [x1, y1], c2: [x1, y1], p: [x1, y1] }); return segs; }
  const phi = rotDeg * Math.PI / 180;
  const cosP = Math.cos(phi), sinP = Math.sin(phi);
  const dx = (x0 - x1) / 2, dy = (y0 - y1) / 2;
  const x1p = cosP * dx + sinP * dy;
  const y1p = -sinP * dx + cosP * dy;
  let rx2 = rx * rx, ry2 = ry * ry;
  const lam = x1p * x1p / rx2 + y1p * y1p / ry2;
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); rx2 = rx * rx; ry2 = ry * ry; }
  const num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
  const den = rx2 * y1p * y1p + ry2 * x1p * x1p;
  let rad = den ? Math.sqrt(Math.max(0, num / den)) : 0;
  if (laf === sf) rad = -rad;
  const cxp = rad * rx * y1p / ry;
  const cyp = -rad * ry * x1p / rx;
  const cx = cosP * cxp - sinP * cyp + (x0 + x1) / 2;
  const cy = sinP * cxp + cosP * cyp + (y0 + y1) / 2;
  const ang = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const l = Math.sqrt((ux * ux + uy * uy) * (vx * vx + vy * vy)) || 1;
    let a = Math.acos(Math.max(-1, Math.min(1, dot / l)));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const theta1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dtheta = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sf && dtheta > 0) dtheta -= 2 * Math.PI;
  else if (sf && dtheta < 0) dtheta += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2)));
  const dth = dtheta / n;
  const pt = t => [
    cx + rx * Math.cos(t) * cosP - ry * Math.sin(t) * sinP,
    cy + rx * Math.cos(t) * sinP + ry * Math.sin(t) * cosP
  ];
  let a0 = theta1;
  for (let k = 0; k < n; k++) {
    const a1 = a0 + dth;
    const p1 = pt(a0 + dth / 3);
    const p2 = pt(a0 + 2 * dth / 3);
    const p3 = pt(a1);
    segs.push({ c1: [p1[0], p1[1]], c2: [p2[0], p2[1]], p: [p3[0], p3[1]] });
    a0 = a1;
  }
  return segs;
}
// 椭圆 → 4 段三次贝塞尔（k = 4/3·(tan(π/8))）
// 顺时针：右顶点 → 底部 → 左顶点 → 顶部 → 回到起点
export function ellipseToCubics(cx, cy, rx, ry) {
  const k = 0.5522847498307936;
  const kx = rx * k, ky = ry * k;
  return [
    { c1: [cx + rx, cy + ky], c2: [cx + kx, cy + ry], p: [cx, cy + ry] },
    { c1: [cx - kx, cy + ry], c2: [cx - rx, cy + ky], p: [cx - rx, cy] },
    { c1: [cx - rx, cy - ky], c2: [cx - kx, cy - ry], p: [cx, cy - ry] },
    { c1: [cx + kx, cy - ry], c2: [cx + rx, cy - ky], p: [cx + rx, cy] }
  ];
}
// SVG path d（M/L/C/Q/A/Z，支持命令简写续接）→ PDF 路径指令
// tm：可选 2D 变换矩阵 [a,b,c,d,e,f]，对每个坐标点应用（SVG transform 语义：
// x' = a·x + c·y + e, y' = b·x + d·y + f）。弧段只变换终点，rx/ry/旋转角不变（纯平移场景足够）
export function pathToPdf(d, tm) {
  const s = typeof d === 'string' ? d : String(d);
  const len = s.length;
  const out = [];
  let pos = 0;
  let curX = 0, curY = 0, subX = 0, subY = 0;
  let prevCmd = 0;
  const hasTm = !!tm;
  const ma = hasTm ? tm[0] : 1, mb = hasTm ? tm[1] : 0;
  const mc = hasTm ? tm[2] : 0, md = hasTm ? tm[3] : 1;
  const me = hasTm ? tm[4] : 0, mf = hasTm ? tm[5] : 0;

  function isCmdCode(c) {
    return c === 77 || c === 76 || c === 67 || c === 81 || c === 65 || c === 90; // M L C Q A Z
  }
  function skipSep() {
    while (pos < len) {
      const c = s.charCodeAt(pos);
      if (isCmdCode(c) || (c >= 48 && c <= 57) || c === 45 || c === 43 || c === 46) return;
      pos++;
    }
  }
  // 扫描下一个浮点数；若遇命令字符或串尾返回 NaN（不消费命令字符）
  function readNum() {
    skipSep();
    if (pos >= len) return NaN;
    let c = s.charCodeAt(pos);
    if (isCmdCode(c)) return NaN;
    const start = pos;
    if (c === 45 || c === 43) pos++;
    let hasDigit = false;
    while (pos < len) {
      c = s.charCodeAt(pos);
      if (c >= 48 && c <= 57) { hasDigit = true; pos++; }
      else break;
    }
    if (pos < len && s.charCodeAt(pos) === 46) {
      pos++;
      while (pos < len) {
        c = s.charCodeAt(pos);
        if (c >= 48 && c <= 57) { hasDigit = true; pos++; }
        else break;
      }
    }
    if (!hasDigit) return NaN;
    if (pos < len) {
      c = s.charCodeAt(pos);
      if (c === 101 || c === 69) { // e / E
        const ePos = pos;
        pos++;
        if (pos < len && (s.charCodeAt(pos) === 45 || s.charCodeAt(pos) === 43)) pos++;
        let expDigit = false;
        while (pos < len) {
          c = s.charCodeAt(pos);
          if (c >= 48 && c <= 57) { expDigit = true; pos++; }
          else break;
        }
        if (!expDigit) pos = ePos;
      }
    }
    return +s.slice(start, pos);
  }

  for (;;) {
    skipSep();
    if (pos >= len) break;
    let cmd = s.charCodeAt(pos);
    if (isCmdCode(cmd)) {
      pos++;
      prevCmd = cmd;
    } else {
      cmd = prevCmd === 77 ? 76 : (prevCmd || 76); // M 后隐式续接 L
    }
    if (cmd === 90) { // Z
      out.push('h');
      curX = subX; curY = subY;
      continue;
    }
    for (;;) {
      skipSep();
      if (pos >= len || isCmdCode(s.charCodeAt(pos))) break;
      if (cmd === 77 || cmd === 76) { // M / L
        const x = readNum(), y = readNum();
        if (!isFinite(x) || !isFinite(y)) break;
        if (hasTm) { curX = ma * x + mc * y + me; curY = mb * x + md * y + mf; }
        else { curX = x; curY = y; }
        if (cmd === 77) {
          out.push(fmtNum(curX) + ' ' + fmtNum(curY) + ' m');
          subX = curX; subY = curY;
          prevCmd = 76;
          cmd = 76; // 同一 M 后续坐标对按 L 输出
        } else {
          out.push(fmtNum(curX) + ' ' + fmtNum(curY) + ' l');
        }
      } else if (cmd === 67) { // C
        const x1 = readNum(), y1 = readNum(), x2 = readNum(), y2 = readNum(), x3 = readNum(), y3 = readNum();
        if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2) || !isFinite(x3) || !isFinite(y3)) break;
        let q1x = x1, q1y = y1, q2x = x2, q2y = y2, q3x = x3, q3y = y3;
        if (hasTm) {
          q1x = ma * x1 + mc * y1 + me; q1y = mb * x1 + md * y1 + mf;
          q2x = ma * x2 + mc * y2 + me; q2y = mb * x2 + md * y2 + mf;
          q3x = ma * x3 + mc * y3 + me; q3y = mb * x3 + md * y3 + mf;
        }
        curX = q3x; curY = q3y;
        out.push(fmtNum(q1x) + ' ' + fmtNum(q1y) + ' ' + fmtNum(q2x) + ' ' + fmtNum(q2y) +
          ' ' + fmtNum(curX) + ' ' + fmtNum(curY) + ' c');
      } else if (cmd === 81) { // Q：二次贝塞尔 → 三次贝塞尔
        const x1 = readNum(), y1 = readNum(), x2 = readNum(), y2 = readNum();
        if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2)) break;
        let q1x = x1, q1y = y1, q2x = x2, q2y = y2;
        if (hasTm) {
          q1x = ma * x1 + mc * y1 + me; q1y = mb * x1 + md * y1 + mf;
          q2x = ma * x2 + mc * y2 + me; q2y = mb * x2 + md * y2 + mf;
        }
        const c1x = curX + (q1x - curX) * 2 / 3;
        const c1y = curY + (q1y - curY) * 2 / 3;
        const c2x = q2x + (q1x - q2x) * 2 / 3;
        const c2y = q2y + (q1y - q2y) * 2 / 3;
        curX = q2x; curY = q2y;
        out.push(fmtNum(c1x) + ' ' + fmtNum(c1y) + ' ' + fmtNum(c2x) + ' ' + fmtNum(c2y) +
          ' ' + fmtNum(curX) + ' ' + fmtNum(curY) + ' c');
      } else { // A：拆分为三次贝塞尔
        const rx = readNum(), ry = readNum(), rot = readNum(), laf = readNum(), sf = readNum(), ax = readNum(), ay = readNum();
        if (!isFinite(rx) || !isFinite(ry) || !isFinite(rot) || !isFinite(laf) || !isFinite(sf) || !isFinite(ax) || !isFinite(ay)) break;
        const qx = hasTm ? ma * ax + mc * ay + me : ax;
        const qy = hasTm ? mb * ax + md * ay + mf : ay;
        const segs = arcToCubics(curX, curY, rx, ry, rot, laf, sf, qx, qy);
        for (let k = 0; k < segs.length; k++) {
          const seg = segs[k];
          out.push(fmtNum(seg.c1[0]) + ' ' + fmtNum(seg.c1[1]) + ' ' + fmtNum(seg.c2[0]) + ' ' + fmtNum(seg.c2[1]) +
            ' ' + fmtNum(seg.p[0]) + ' ' + fmtNum(seg.p[1]) + ' c');
        }
        curX = qx; curY = qy;
      }
    }
  }
  return out.join(' ');
}
