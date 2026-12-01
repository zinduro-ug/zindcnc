import {
  collapseCornerBevels,
  fitCircleTaubin,
  mergeCollinearSegments,
  snapCadAngles,
} from '../engine/cadGeometry';
import { findSubpixelContours } from '../engine/colorQuantizer';
import { preprocessForCnc } from '../engine/preprocessor';
import { Point, RasterBuffer } from '../engine/types';
import {
  approxPolyDp,
  isCanvasBorderArtifact,
  perimeter,
  polygonArea,
  vectorizeCncRaster,
} from '../engine/vectorizer';
import { GeometryProfile, VectorFrontViewGeometry } from '../types';

function pointInPoly(pt: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect =
      yi > pt.y !== yj > pt.y &&
      pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function polyCentroid(pts: Point[]): Point {
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
  }
  const n = Math.max(1, pts.length);
  return { x: sx / n, y: sy / n };
}

function polyBbox(pts: Point[]): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  return { minX, minY, maxX, maxY };
}

function simplifyCadLoop(pts: Point[], maxEnv: number): Point[] {
  const dpEps = Math.max(0.85, maxEnv * 0.0022);
  let poly = approxPolyDp(pts, true, dpEps);
  poly = mergeCollinearSegments(poly, true, 1.5, Math.max(0.65, maxEnv * 0.0016));
  poly = collapseCornerBevels(poly, true, Math.max(3.0, maxEnv * 0.009), Math.max(12, maxEnv * 0.035));
  poly = snapCadAngles(poly, true, 1.8);
  return poly;
}

function computePcaExtent(pts: Point[]): {
  cx: number;
  cy: number;
  majorLen: number;
  minorLen: number;
  angleDeg: number;
} {
  const c = polyCentroid(pts);
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  for (const p of pts) {
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    cxx += dx * dx;
    cyy += dy * dy;
    cxy += dx * dy;
  }
  const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of pts) {
    const dx = p.x - c.x;
    const dy = p.y - c.y;
    const u = dx * cosT + dy * sinT;
    const v = -dx * sinT + dy * cosT;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const spanU = maxU - minU;
  const spanV = maxV - minV;
  const majorIsU = spanU >= spanV;
  const majorLen = Math.max(1, majorIsU ? spanU : spanV);
  const minorLen = Math.max(1, majorIsU ? spanV : spanU);
  const angleRad = majorIsU ? theta : theta + Math.PI * 0.5;
  let angleDeg = (angleRad * 180) / Math.PI;
  while (angleDeg <= -90) angleDeg += 180;
  while (angleDeg > 90) angleDeg -= 180;

  return { cx: c.x, cy: c.y, majorLen, minorLen, angleDeg };
}

function normalizePts(
  pts: Point[],
  minX: number,
  minY: number,
  bw: number,
  bh: number,
): [number, number][] {
  return pts.map((p) => [
    Number(Math.max(0, Math.min(1, (p.x - minX) / bw)).toFixed(4)),
    Number(Math.max(0, Math.min(1, (p.y - minY) / bh)).toFixed(4)),
  ]);
}

function padEdgeToEdgeDarkFrame(raster: RasterBuffer): RasterBuffer {
  const { width, height, data } = raster;
  if (width < 16 || height < 16) return raster;

  let borderDark = 0;
  let borderTotal = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x < 2 || x >= width - 2 || y < 2 || y >= height - 2) {
        const idx = (y * width + x) * 4;
        const a = data[idx + 3] / 255;
        const lum =
          0.299 * (data[idx] * a + 255 * (1 - a)) +
          0.587 * (data[idx + 1] * a + 255 * (1 - a)) +
          0.114 * (data[idx + 2] * a + 255 * (1 - a));
        borderTotal++;
        if (lum < 140) borderDark++;
      }
    }
  }

  if (borderTotal === 0 || borderDark / borderTotal < 0.45) {
    return raster;
  }

  let interiorBright = 0;
  let interiorSamples = 0;
  const step = Math.max(2, Math.floor(Math.min(width, height) / 80));
  for (let y = 4; y < height - 4; y += step) {
    for (let x = 4; x < width - 4; x += step) {
      const idx = (y * width + x) * 4;
      const a = data[idx + 3] / 255;
      const lum =
        0.299 * (data[idx] * a + 255 * (1 - a)) +
        0.587 * (data[idx + 1] * a + 255 * (1 - a)) +
        0.114 * (data[idx + 2] * a + 255 * (1 - a));
      interiorSamples++;
      if (lum > 180) interiorBright++;
    }
  }

  if (interiorSamples === 0 || interiorBright / interiorSamples < 0.15) {
    return raster;
  }

  const pad = 14;
  const pw = width + pad * 2;
  const ph = height + pad * 2;
  const padded = new Uint8ClampedArray(pw * ph * 4);
  padded.fill(255);
  for (let y = 0; y < height; y++) {
    const srcRow = y * width * 4;
    const dstRow = ((y + pad) * pw + pad) * 4;
    padded.set(data.subarray(srcRow, srcRow + width * 4), dstRow);
  }
  return { width: pw, height: ph, data: padded };
}

function sampleSvgArcPoints(
  x0: number,
  y0: number,
  rxIn: number,
  ryIn: number,
  xAxisRotDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x1: number,
  y1: number,
): Point[] {
  if (rxIn <= 0 || ryIn <= 0 || (x0 === x1 && y0 === y1)) {
    return [{ x: x1, y: y1 }];
  }
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx2 = (x0 - x1) * 0.5;
  const dy2 = (y0 - y1) * 0.5;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  const lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) {
    const s = Math.sqrt(lam);
    rx *= s;
    ry *= s;
  }

  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const den = rxSq * y1pSq + rySq * x1pSq;
  const num = Math.max(0, rxSq * rySq - den);
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(num / Math.max(1e-12, den));
  const cxp = (coef * rx * y1p) / ry;
  const cyp = (-coef * ry * x1p) / rx;

  const cx = cosPhi * cxp - sinPhi * cyp + (x0 + x1) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y0 + y1) * 0.5;

  const vecAng = (ux: number, uy: number, vx: number, vy: number) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = Math.max(-1, Math.min(1, dot / Math.max(1e-12, len)));
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(ratio);
  };

  const theta1 = vecAng(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dTheta = vecAng(
    (x1p - cxp) / rx,
    (y1p - cyp) / ry,
    (-x1p - cxp) / rx,
    (-y1p - cyp) / ry,
  );
  if (sweepFlag === 0 && dTheta > 0) dTheta -= 2 * Math.PI;
  if (sweepFlag === 1 && dTheta < 0) dTheta += 2 * Math.PI;

  const pts: Point[] = [];
  for (let s = 1; s <= 8; s++) {
    const t = s / 8;
    const ang = theta1 + dTheta * t;
    const ex = rx * Math.cos(ang);
    const ey = ry * Math.sin(ang);
    pts.push({
      x: cx + cosPhi * ex - sinPhi * ey,
      y: cy + sinPhi * ex + cosPhi * ey,
    });
  }
  return pts;
}

export function computeSvgPathBBox(d: string): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  subpathBoxes: Array<{ minX: number; minY: number; maxX: number; maxY: number }>;
} | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return null;

  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCp2x = 0;
  let lastCp2y = 0;
  let lastCmd = '';

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const subpathBoxes: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];
  let curSub: { minX: number; minY: number; maxX: number; maxY: number } | null = null;

  const record = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (curSub) {
      if (x < curSub.minX) curSub.minX = x;
      if (y < curSub.minY) curSub.minY = y;
      if (x > curSub.maxX) curSub.maxX = x;
      if (y > curSub.maxY) curSub.maxY = y;
    }
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
        lastCmd = cmd;
      }
      continue;
    }

    const isRel = cmd === cmd.toLowerCase();
    const uc = cmd.toUpperCase();
    if (uc === 'M' || uc === 'L' || uc === 'T') {
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      if (uc === 'M') {
        sx = x;
        sy = y;
        curSub = { minX: x, minY: y, maxX: x, maxY: y };
        subpathBoxes.push(curSub);
        cmd = isRel ? 'l' : 'L';
      } else if (uc === 'T') {
        const qx = lastCmd === 'Q' || lastCmd === 'T' ? 2 * cx - lastCp2x : cx;
        const qy = lastCmd === 'Q' || lastCmd === 'T' ? 2 * cy - lastCp2y : cy;
        for (const t of [0.25, 0.5, 0.75]) {
          const mt = 1 - t;
          record(mt * mt * cx + 2 * mt * t * qx + t * t * x, mt * mt * cy + 2 * mt * t * qy + t * t * y);
        }
        lastCp2x = qx;
        lastCp2y = qy;
      }
      cx = x;
      cy = y;
      record(x, y);
      lastCmd = uc;
    } else if (uc === 'H') {
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      cx = x;
      record(cx, cy);
      lastCmd = uc;
    } else if (uc === 'V') {
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cy = y;
      record(cx, cy);
      lastCmd = uc;
    } else if (uc === 'C') {
      const x1 = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y1 = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      const x2 = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y2 = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const mt = 1 - t;
        record(
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x,
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y,
        );
      }
      lastCp2x = x2;
      lastCp2y = y2;
      cx = x;
      cy = y;
      lastCmd = uc;
    } else if (uc === 'S') {
      const x1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * cx - lastCp2x : cx;
      const y1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * cy - lastCp2y : cy;
      const x2 = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y2 = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const mt = 1 - t;
        record(
          mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x,
          mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y,
        );
      }
      lastCp2x = x2;
      lastCp2y = y2;
      cx = x;
      cy = y;
      lastCmd = uc;
    } else if (uc === 'Q') {
      const qx = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const qy = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      for (const t of [0.25, 0.5, 0.75, 1]) {
        const mt = 1 - t;
        record(mt * mt * cx + 2 * mt * t * qx + t * t * x, mt * mt * cy + 2 * mt * t * qy + t * t * y);
      }
      lastCp2x = qx;
      lastCp2y = qy;
      cx = x;
      cy = y;
      lastCmd = uc;
    } else if (uc === 'A') {
      const rx = parseFloat(tokens[i++]);
      const ry = parseFloat(tokens[i++]);
      const rot = parseFloat(tokens[i++]);
      const large = parseFloat(tokens[i++]);
      const sweep = parseFloat(tokens[i++]);
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      const sampled = sampleSvgArcPoints(cx, cy, rx, ry, rot, large, sweep, x, y);
      for (const sp of sampled) record(sp.x, sp.y);
      cx = x;
      cy = y;
      lastCmd = uc;
    } else {
      i++;
    }
  }

  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY, subpathBoxes };
}

function getAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}="([^"]*)"`, 'i');
  const m = tag.match(re);
  return m ? m[1] : null;
}

function parseLayerElements(groupBody: string): {
  circles: Array<{ cx: number; cy: number; r: number }>;
  paths: Array<{ d: string; dashed?: boolean; fillRule?: 'evenodd' | 'nonzero' }>;
} {
  const circles: Array<{ cx: number; cy: number; r: number }> = [];
  const paths: Array<{ d: string; dashed?: boolean; fillRule?: 'evenodd' | 'nonzero' }> = [];

  const tagRe = /<(circle|path)\b([^>]*?)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(groupBody)) !== null) {
    const tagType = m[1].toLowerCase();
    const attrs = m[2];
    if (tagType === 'circle') {
      const cx = parseFloat(getAttr(attrs, 'cx') || '');
      const cy = parseFloat(getAttr(attrs, 'cy') || '');
      const r = parseFloat(getAttr(attrs, 'r') || '');
      if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0) {
        circles.push({ cx, cy, r });
      }
    } else {
      const d = getAttr(attrs, 'd');
      if (d && d.trim().length > 0) {
        const dash = getAttr(attrs, 'stroke-dasharray');
        const fillRuleRaw = getAttr(attrs, 'fill-rule');
        const fillRule =
          fillRuleRaw === 'evenodd' || fillRuleRaw === 'nonzero' ? fillRuleRaw : undefined;
        paths.push({
          d,
          ...(dash && dash !== 'none' ? { dashed: true } : {}),
          ...(fillRule ? { fillRule } : {}),
        });
      }
    }
  }
  return { circles, paths };
}

function extractLayerGroupBody(svg: string, layerId: string): string {
  const openRe = new RegExp(`<g\\b[^>]*\\bid="${layerId}"[^>]*(\\/?)>`, 'i');
  const m = openRe.exec(svg);
  if (!m || m[1] === '/') return '';
  const startIdx = m.index + m[0].length;
  const closeIdx = svg.indexOf('</g>', startIdx);
  if (closeIdx < 0) return '';
  return svg.slice(startIdx, closeIdx);
}

function pickProjectedHiddenEdges(
  spans: Array<{ a: number; b: number; weight: number }>,
  maxEdges = 16,
  minGap = 0.028,
): number[] {
  if (spans.length === 0) return [];
  const kept: number[] = [];

  // 1. Always preserve the primary outer structural cutout frame boundaries
  let frameMin = Infinity;
  let frameMax = -Infinity;
  for (const s of spans) {
    if (s.a < frameMin) frameMin = s.a;
    if (s.b > frameMax) frameMax = s.b;
  }
  for (const edge of [frameMin, frameMax]) {
    if (edge > 0.015 && edge < 0.985 && !kept.some((k) => Math.abs(k - edge) < minGap)) {
      kept.push(Number(edge.toFixed(4)));
    }
  }

  // 2. Add largest cutout boundaries cleanly without smudging dense arrays
  const ranked = [...spans].sort((u, v) => v.weight - u.weight);
  for (const s of ranked) {
    for (const edge of [s.a, s.b]) {
      if (kept.length >= maxEdges) break;
      if (edge <= 0.015 || edge >= 0.985) continue;
      if (!kept.some((k) => Math.abs(k - edge) < minGap)) {
        kept.push(Number(edge.toFixed(4)));
      }
    }
    if (kept.length >= maxEdges) break;
  }

  return kept.sort((u, v) => u - v);
}

function extractVectorFrontView(raster: RasterBuffer): VectorFrontViewGeometry | null {
  const workRaster = padEdgeToEdgeDarkFrame(raster);
  const vecRes = vectorizeCncRaster(workRaster, 1000, 'auto', undefined, {
    _skipDualView: true,
    angleSnap: true,
    snapHoleDiameters: false,
    hollowStrokeDetection: false,
    autoGridSnap: false,
    polygonalToleranceMm: 0.4,
    minAreaPx2: Math.max(4, Math.round(workRaster.width * workRaster.height * 0.000015)),
  });

  const outerGroup = parseLayerElements(extractLayerGroupBody(vecRes.svg, 'outer_perimeter'));
  const pocketGroup = parseLayerElements(extractLayerGroupBody(vecRes.svg, 'inner_pockets'));
  const centerGroup = parseLayerElements(extractLayerGroupBody(vecRes.svg, 'centerlines_score'));

  const totalPrimitives =
    outerGroup.paths.length +
    outerGroup.circles.length +
    pocketGroup.paths.length +
    pocketGroup.circles.length +
    centerGroup.paths.length;

  if (totalPrimitives === 0) return null;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expandBox = (bx0: number, by0: number, bx1: number, by1: number) => {
    if (bx0 < minX) minX = bx0;
    if (by0 < minY) minY = by0;
    if (bx1 > maxX) maxX = bx1;
    if (by1 > maxY) maxY = by1;
  };

  for (const c of [...outerGroup.circles, ...pocketGroup.circles]) {
    expandBox(c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r);
  }

  const pocketBoxes: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = [];
  for (const c of pocketGroup.circles) {
    pocketBoxes.push({ minX: c.cx - c.r, minY: c.cy - c.r, maxX: c.cx + c.r, maxY: c.cy + c.r });
  }

  for (const p of outerGroup.paths) {
    const bb = computeSvgPathBBox(p.d);
    if (bb) {
      expandBox(bb.minX, bb.minY, bb.maxX, bb.maxY);
      // In contour_logo mode, compound subpaths inside outer_perimeter hold holes
      if (vecRes.resolvedMode === 'contour_logo' && bb.subpathBoxes.length > 1) {
        const sortedSubs = [...bb.subpathBoxes].sort(
          (u, v) => (v.maxX - v.minX) * (v.maxY - v.minY) - (u.maxX - u.minX) * (u.maxY - u.minY),
        );
        for (const sub of sortedSubs.slice(1)) {
          pocketBoxes.push(sub);
        }
      }
    }
  }

  for (const p of pocketGroup.paths) {
    const bb = computeSvgPathBBox(p.d);
    if (bb) {
      expandBox(bb.minX, bb.minY, bb.maxX, bb.maxY);
      pocketBoxes.push({ minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY });
    }
  }

  for (const p of centerGroup.paths) {
    const bb = computeSvgPathBBox(p.d);
    if (bb) {
      expandBox(bb.minX, bb.minY, bb.maxX, bb.maxY);
    }
  }

  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;

  const vw = maxX - minX;
  const vh = maxY - minY;

  const xSpans: Array<{ a: number; b: number; weight: number }> = [];
  const ySpans: Array<{ a: number; b: number; weight: number }> = [];
  for (const b of pocketBoxes) {
    const nx0 = Math.max(0, Math.min(1, (b.minX - minX) / vw));
    const nx1 = Math.max(0, Math.min(1, (b.maxX - minX) / vw));
    const ny0 = Math.max(0, Math.min(1, (b.minY - minY) / vh));
    const ny1 = Math.max(0, Math.min(1, (b.maxY - minY) / vh));
    const areaWeight = (nx1 - nx0) * (ny1 - ny0);
    xSpans.push({ a: nx0, b: nx1, weight: areaWeight });
    ySpans.push({ a: ny0, b: ny1, weight: areaWeight });
  }

  return {
    view_min_x: Number(minX.toFixed(3)),
    view_min_y: Number(minY.toFixed(3)),
    view_width: Number(vw.toFixed(3)),
    view_height: Number(vh.toFixed(3)),
    resolved_mode: vecRes.resolvedMode,
    outer_paths: outerGroup.paths.map((p) => ({
      d: p.d,
      ...(p.fillRule ? { fillRule: p.fillRule } : {}),
    })),
    pocket_paths: pocketGroup.paths.map((p) => ({
      d: p.d,
      ...(p.dashed ? { dashed: true } : {}),
    })),
    centerline_paths: centerGroup.paths.map((p) => ({
      d: p.d,
      ...(p.dashed ? { dashed: true } : {}),
    })),
    outer_circles: outerGroup.circles,
    pocket_circles: pocketGroup.circles,
    hidden_x_edges_norm: pickProjectedHiddenEdges(xSpans),
    hidden_y_edges_norm: pickProjectedHiddenEdges(ySpans),
  };
}

export interface ExtractGeometryOptions {
  isFormedLBracketHint?: boolean;
}

export function extractGeometryProfileFromRaster(
  raster: RasterBuffer,
  options: ExtractGeometryOptions = {},
): GeometryProfile {
  const vectorFrontView = extractVectorFrontView(raster);
  const prep = preprocessForCnc(raster, 720, 840);
  const rawContours = findSubpixelContours(prep.inkField, prep.width, prep.height, prep.isoLevel, 0);

  const minFeatureArea = Math.max(24, prep.width * prep.height * 0.00022);
  const loops: Array<{
    pts: Point[];
    area: number;
    bbox: { minX: number; minY: number; maxX: number; maxY: number };
    centroid: Point;
    parentIdx: number;
    depth: number;
  }> = [];

  for (const pts of rawContours) {
    if (pts.length < 4) continue;
    const bbox = polyBbox(pts);
    if (isCanvasBorderArtifact(bbox.minX, bbox.maxX, bbox.minY, bbox.maxY, prep.width, prep.height)) continue;
    const area = polygonArea(pts);
    if (area < minFeatureArea) continue;
    const bw = bbox.maxX - bbox.minX;
    const bh = bbox.maxY - bbox.minY;
    if (bw < 4 || bh < 4) continue;
    loops.push({
      pts,
      area,
      bbox,
      centroid: polyCentroid(pts),
      parentIdx: -1,
      depth: 0,
    });
  }

  loops.sort((a, b) => b.area - a.area);

  for (let i = 0; i < loops.length; i++) {
    const probe = loops[i].pts[0];
    let parent = -1;
    let depth = 0;
    for (let j = i - 1; j >= 0; j--) {
      if (pointInPoly(probe, loops[j].pts)) {
        if (parent === -1) parent = j;
        depth++;
      }
    }
    loops[i].parentIdx = parent;
    loops[i].depth = depth;
  }

  const outerIdx = loops.findIndex((l) => l.depth === 0);
  if (outerIdx < 0) {
    const fallbackAspect = vectorFrontView
      ? Number((vectorFrontView.view_width / Math.max(1e-3, vectorFrontView.view_height)).toFixed(3))
      : Number((raster.width / Math.max(1, raster.height)).toFixed(3));
    return {
      aspect_ratio: fallbackAspect,
      outer_contour_norm: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      is_rectangular_outer: true,
      is_circle_outer: false,
      has_bend: false,
      bend_axis: 'none',
      bend_position_norm: 0.25,
      flange_ratio: 0,
      symmetry_hint: 'none',
      internal_shapes: [],
      ...(vectorFrontView ? { vector_front_view: vectorFrontView } : {}),
    };
  }

  const outerLoop = loops[outerIdx];
  const { minX, minY, maxX, maxY } = outerLoop.bbox;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const maxEnv = Math.max(bw, bh);
  const aspect = vectorFrontView
    ? Number((vectorFrontView.view_width / Math.max(1e-3, vectorFrontView.view_height)).toFixed(3))
    : Number((bw / bh).toFixed(3));

  // Detect thin-stroke line-art sketch vs solid silhouette
  let fgInBbox = 0;
  const x0i = Math.max(0, Math.floor(minX));
  const x1i = Math.min(prep.width - 1, Math.ceil(maxX));
  const y0i = Math.max(0, Math.floor(minY));
  const y1i = Math.min(prep.height - 1, Math.ceil(maxY));
  for (let y = y0i; y <= y1i; y++) {
    const row = y * prep.width;
    for (let x = x0i; x <= x1i; x++) {
      if (prep.binaryMask[row + x]) fgInBbox++;
    }
  }
  const fgRatio = fgInBbox / Math.max(1, (x1i - x0i + 1) * (y1i - y0i + 1));

  const giantInnerWallIdx = loops.findIndex(
    (l) => l.parentIdx === outerIdx && l.area >= outerLoop.area * 0.56 && fgRatio < 0.36,
  );

  let featureLoopIndices: number[] = [];
  if (giantInnerWallIdx >= 0) {
    featureLoopIndices = loops
      .map((_, i) => i)
      .filter((i) => loops[i].parentIdx === giantInnerWallIdx);
  } else {
    featureLoopIndices = loops
      .map((_, i) => i)
      .filter((i) => loops[i].parentIdx === outerIdx);
  }

  // Fit outer contour: circle vs sharp rectangle vs exact CAD contour
  const smoothOuterCirc = approxPolyDp(outerLoop.pts, true, Math.max(0.9, maxEnv * 0.004));
  const outerCircArea = polygonArea(smoothOuterCirc);
  const outerPerim = perimeter(smoothOuterCirc, true);
  const outerCircularity = outerPerim > 0 ? (4 * Math.PI * outerCircArea) / (outerPerim * outerPerim) : 0;
  const outerCircleFit = fitCircleTaubin(outerLoop.pts);

  let isCircleOuter = false;
  let isRectOuter = false;
  let outerContourNorm: [number, number][];

  if (
    outerCircularity > 0.91 &&
    outerCircleFit &&
    outerCircleFit.rmsError / Math.max(1, outerCircleFit.r) < 0.03 &&
    outerCircleFit.maxError / Math.max(1, outerCircleFit.r) < 0.075
  ) {
    isCircleOuter = true;
    outerContourNorm = Array.from({ length: 72 }, (_, k) => {
      const ang = (k / 72) * Math.PI * 2;
      return [
        Number((0.5 + 0.5 * Math.cos(ang)).toFixed(4)),
        Number((0.5 + 0.5 * Math.sin(ang)).toFixed(4)),
      ];
    });
  } else {
    const simplifiedOuter = simplifyCadLoop(outerLoop.pts, maxEnv);
    const bboxCorners: Point[] = [
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ];
    let maxCornerDist = 0;
    for (const c of bboxCorners) {
      let best = Infinity;
      for (const p of outerLoop.pts) {
        const d = Math.hypot(p.x - c.x, p.y - c.y);
        if (d < best) best = d;
      }
      if (best > maxCornerDist) maxCornerDist = best;
    }

    const areaFill = outerLoop.area / Math.max(1, bw * bh);
    if (
      simplifiedOuter.length <= 6 &&
      areaFill > 0.985 &&
      maxCornerDist <= Math.max(3.5, 0.01 * maxEnv)
    ) {
      isRectOuter = true;
      outerContourNorm = [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ];
    } else {
      outerContourNorm = normalizePts(simplifiedOuter, minX, minY, bw, bh);
    }
  }

  // Fit internal features for engineering spec summary & discrete hole callouts
  const internalShapes: Record<string, unknown>[] = [];
  for (const idx of featureLoopIndices) {
    const h = loops[idx];
    const hw = Math.max(1, h.bbox.maxX - h.bbox.minX);
    const hh = Math.max(1, h.bbox.maxY - h.bbox.minY);
    const hSmooth = approxPolyDp(h.pts, true, Math.max(0.9, Math.min(hw, hh) * 0.035));
    const hSmoothArea = polygonArea(hSmooth);
    const hPerim = perimeter(hSmooth, true);
    const hCirc = hPerim > 0 ? (4 * Math.PI * hSmoothArea) / (hPerim * hPerim) : 0;
    const hAspect = Math.max(hw, hh) / Math.max(1, Math.min(hw, hh));

    const cFit = fitCircleTaubin(h.pts);
    if (
      hCirc > 0.87 &&
      hAspect < 1.18 &&
      cFit &&
      cFit.rmsError / Math.max(1, cFit.r) < 0.045 &&
      cFit.maxError / Math.max(1, cFit.r) < 0.11
    ) {
      internalShapes.push({
        kind: 'circle',
        cx: Number(Math.max(0, Math.min(1, (cFit.cx - minX) / bw)).toFixed(4)),
        cy: Number(Math.max(0, Math.min(1, (cFit.cy - minY) / bh)).toFixed(4)),
        r_norm: Number((cFit.r / maxEnv).toFixed(4)),
      });
      continue;
    }

    const pca = computePcaExtent(h.pts);
    const pcaAspect = pca.majorLen / Math.max(1, pca.minorLen);
    const rectArea = pca.majorLen * pca.minorLen;
    const stadiumArea =
      pca.minorLen * (pca.majorLen - pca.minorLen) + Math.PI * (pca.minorLen * 0.5) ** 2;
    const simplifiedPocket = simplifyCadLoop(h.pts, maxEnv);
    const ptsNorm = normalizePts(simplifiedPocket, minX, minY, bw, bh);

    const errStadium = Math.abs(h.area - stadiumArea);
    const errRect = Math.abs(h.area - rectArea);

    if (
      pcaAspect >= 1.45 &&
      simplifiedPocket.length >= 6 &&
      errStadium / Math.max(1, stadiumArea) < 0.14 &&
      errStadium < errRect * 0.7
    ) {
      internalShapes.push({
        kind: 'slot',
        cx: Number(Math.max(0, Math.min(1, (pca.cx - minX) / bw)).toFixed(4)),
        cy: Number(Math.max(0, Math.min(1, (pca.cy - minY) / bh)).toFixed(4)),
        w_norm: Number((hw / bw).toFixed(4)),
        h_norm: Number((hh / bh).toFixed(4)),
        major_norm: Number((pca.majorLen / maxEnv).toFixed(4)),
        minor_norm: Number((pca.minorLen / maxEnv).toFixed(4)),
        angle_deg: Number(pca.angleDeg.toFixed(1)),
        points_norm: ptsNorm,
      });
    } else {
      internalShapes.push({
        kind: 'polygon',
        cx: Number(Math.max(0, Math.min(1, (h.centroid.x - minX) / bw)).toFixed(4)),
        cy: Number(Math.max(0, Math.min(1, (h.centroid.y - minY) / bh)).toFixed(4)),
        min_x: Number(Math.max(0, Math.min(1, (h.bbox.minX - minX) / bw)).toFixed(4)),
        max_x: Number(Math.max(0, Math.min(1, (h.bbox.maxX - minX) / bw)).toFixed(4)),
        min_y: Number(Math.max(0, Math.min(1, (h.bbox.minY - minY) / bh)).toFixed(4)),
        max_y: Number(Math.max(0, Math.min(1, (h.bbox.maxY - minY) / bh)).toFixed(4)),
        points_norm: ptsNorm,
      });
    }
  }

  // Detect L-bracket / formed bend only when explicitly hinted or clearly L-shaped
  const areaFill = outerLoop.area / Math.max(1, bw * bh);
  const hasBend =
    Boolean(options.isFormedLBracketHint) ||
    (!isCircleOuter &&
      !isRectOuter &&
      areaFill > 0.38 &&
      areaFill < 0.66 &&
      outerContourNorm.length >= 5 &&
      outerContourNorm.length <= 9);

  return {
    aspect_ratio: aspect,
    outer_contour_norm: outerContourNorm,
    is_rectangular_outer: isRectOuter,
    is_circle_outer: isCircleOuter,
    has_bend: hasBend,
    bend_axis: hasBend ? 'vertical' : 'none',
    bend_position_norm: 0.42,
    flange_ratio: hasBend ? 0.28 : 0,
    symmetry_hint: 'none',
    internal_shapes: internalShapes,
    ...(vectorFrontView ? { vector_front_view: vectorFrontView } : {}),
  };
}

