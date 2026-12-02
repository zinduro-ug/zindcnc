import { formatCoord } from './svgPostprocess';
import {
  APEX_MAX_ANGLE_DEG,
  APEX_MERGE_DIST_MM,
  CncCircle,
  CncLayerName,
  CncPath,
  DASH_ASPECT_RATIO_THRESHOLD,
  DASH_MAX_THICKNESS_MM,
  HOLLOW_WALL_AREA_RATIO_MIN,
  HOLLOW_WALL_MAX_OFFSET_MM,
  LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD,
  MIN_MICRO_FEATURE_MM2,
  MIN_STROKE_MM,
  Point,
  ResolvedMode,
  SymmetryMode,
  TileRepeatConfig,
} from './types';

export const STANDARD_METRIC_DIAMETERS_MM: readonly number[] = [
  1, 1.5, 2, 2.5, 3, 3.2, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5, 8, 8.5, 9, 9.5, 10,
  11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 25, 28, 30, 32, 35, 36, 40, 45, 50,
];

const CAD_SNAP_ANGLES_DEG: readonly number[] = [
  -180, -157.5, -150, -135, -120, -112.5, -90, -67.5, -60, -45, -30, -22.5,
  0, 22.5, 30, 45, 60, 67.5, 90, 112.5, 120, 135, 150, 157.5, 180,
];

export function signedPolygonArea(pts: Point[]): number {
  if (pts.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    area += p1.x * p2.y - p2.x * p1.y;
  }
  return area * 0.5;
}

/**
 * Enforces deterministic SVG winding order:
 * - `'ccw'` (screen counter-clockwise in SVG Y-down coords -> signedArea < 0) for outer_perimeter
 * - `'cw'`  (screen clockwise in SVG Y-down coords -> signedArea > 0) for inner_pockets
 */
export function ensureWindingOrder(pts: Point[], desired: 'ccw' | 'cw'): Point[] {
  if (pts.length < 3) return pts;
  const s = signedPolygonArea(pts);
  if (Math.abs(s) < 1e-9) return pts;
  const isCcw = s < 0;
  if ((desired === 'ccw' && !isCcw) || (desired === 'cw' && isCcw)) {
    return [...pts].reverse();
  }
  return pts;
}

/**
 * Taubin algebraic circle fit (more accurate and bias-free than Kasa on partial arcs).
 */
export function fitCircleTaubin(
  pts: Point[],
): { cx: number; cy: number; r: number; maxError: number; rmsError: number } | null {
  const n = pts.length;
  if (n < 5) return null;

  let meanX = 0;
  let meanY = 0;
  for (let i = 0; i < n; i++) {
    meanX += pts[i].x;
    meanY += pts[i].y;
  }
  meanX /= n;
  meanY /= n;

  let Mxx = 0;
  let Myy = 0;
  let Mxy = 0;
  let Mxz = 0;
  let Myz = 0;
  let Mzz = 0;

  for (let i = 0; i < n; i++) {
    const xi = pts[i].x - meanX;
    const yi = pts[i].y - meanY;
    const zi = xi * xi + yi * yi;
    Mxy += xi * yi;
    Mxx += xi * xi;
    Myy += yi * yi;
    Mxz += xi * zi;
    Myz += yi * zi;
    Mzz += zi * zi;
  }

  Mxx /= n;
  Myy /= n;
  Mxy /= n;
  Mxz /= n;
  Myz /= n;
  Mzz /= n;

  const Mz = Mxx + Myy;
  const Cov_xy = Mxx * Myy - Mxy * Mxy;
  const Var_z = Mzz - Mz * Mz;
  const A3 = 4 * Mz;
  const A2 = -3 * Mz * Mz - Mzz;
  const A1 = Var_z * Mz + 4 * Cov_xy * Mz - Mxz * Mxz - Myz * Myz;
  const A0 = Mxz * (Mxz * Myy - Myz * Mxy) + Myz * (Myz * Mxx - Mxz * Mxy) - Var_z * Cov_xy;
  const A22 = A2 + A2;
  const A33 = A3 + A3 + A3;

  let xNew = 0;
  let yNew = A0;
  for (let iter = 0; iter < 99; iter++) {
    const yOld = yNew;
    const Dy = A1 + xNew * (A22 + A33 * xNew);
    if (Math.abs(Dy) < 1e-14) break;
    xNew = xNew - yOld / Dy;
    yNew = A0 + xNew * (A1 + xNew * (A2 + xNew * A3));
    if (Math.abs(yNew - yOld) < 1e-12) break;
  }

  const DET = xNew * xNew - xNew * Mz + Cov_xy;
  if (Math.abs(DET) < 1e-12) return null;

  const ucx = (Mxz * (Myy - xNew) - Myz * Mxy) / (2 * DET);
  const ucy = (Myz * (Mxx - xNew) - Mxz * Mxy) / (2 * DET);
  const radSq = ucx * ucx + ucy * ucy + Mz - xNew - xNew;
  if (!(radSq > 0)) return null;

  const r = Math.sqrt(radSq);
  const cx = ucx + meanX;
  const cy = ucy + meanY;

  let maxError = 0;
  let sumSqErr = 0;
  for (let i = 0; i < n; i++) {
    const err = Math.abs(Math.hypot(pts[i].x - cx, pts[i].y - cy) - r);
    if (err > maxError) maxError = err;
    sumSqErr += err * err;
  }
  return { cx, cy, r, maxError, rmsError: Math.sqrt(sumSqErr / n) };
}

/**
 * Robust circle fit that tolerates localized chips or missing edge segments by finding
 * the strongest 3-point perimeter consensus hypothesis and refitting Taubin on inliers only.
 */
export function fitRobustCircleWithInliers(
  pts: Point[],
): {
  cx: number;
  cy: number;
  r: number;
  maxError: number;
  rmsError: number;
  inlierMaxError: number;
  inlierRmsError: number;
  inlierRatio: number;
  isChipped: boolean;
} | null {
  const full = fitCircleTaubin(pts);
  if (!full || pts.length < 8) {
    return full
      ? {
          ...full,
          inlierMaxError: full.maxError,
          inlierRmsError: full.rmsError,
          inlierRatio: 1,
          isChipped: false,
        }
      : null;
  }

  const cleanTol = Math.max(2.2, full.r * 0.065);
  if (full.maxError <= cleanTol && full.rmsError <= Math.max(1.1, full.r * 0.03)) {
    return {
      ...full,
      inlierMaxError: full.maxError,
      inlierRmsError: full.rmsError,
      inlierRatio: 1,
      isChipped: false,
    };
  }

  const n = pts.length;
  // Resample closed loop uniformly by arc length so dense flat-cut raster edges don't skew vertex density
  const cumLen = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    cumLen[i + 1] = cumLen[i] + Math.hypot(b.x - a.x, b.y - a.y);
  }
  const totalPerim = cumLen[n];
  const m = 48;
  const candidates: Point[] = [];
  if (totalPerim > 1e-4) {
    let segIdx = 0;
    for (let k = 0; k < m; k++) {
      const target = (k / m) * totalPerim;
      while (segIdx + 1 < n && cumLen[segIdx + 1] < target) segIdx++;
      const sl = Math.max(1e-8, cumLen[segIdx + 1] - cumLen[segIdx]);
      const t = Math.max(0, Math.min(1, (target - cumLen[segIdx]) / sl));
      const a = pts[segIdx];
      const b = pts[(segIdx + 1) % n];
      candidates.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
    }
  } else {
    candidates.push(...pts);
  }
  if (candidates.length < 8) {
    return {
      ...full,
      inlierMaxError: full.maxError,
      inlierRmsError: full.rmsError,
      inlierRatio: 1,
      isChipped: false,
    };
  }

  let bestCx = full.cx;
  let bestCy = full.cy;
  let bestR = full.r;
  let bestInlierCount = 0;
  let bestScore = -1;

  const stridePairs: Array<[number, number]> = [
    [Math.max(2, Math.floor(m / 6)), Math.max(4, Math.floor(m / 3))],
    [Math.max(3, Math.floor(m / 4)), Math.max(6, Math.floor(m / 2))],
    [Math.max(2, Math.floor(m / 3)), Math.max(4, Math.floor((2 * m) / 3))],
  ];

  for (const [k1, k2] of stridePairs) {
    for (let i = 0; i < m; i++) {
      const a = candidates[i];
      const b = candidates[(i + k1) % m];
      const c = candidates[(i + k2) % m];
      const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
      if (Math.abs(d) < 1e-4) continue;
      const a2 = a.x * a.x + a.y * a.y;
      const b2 = b.x * b.x + b.y * b.y;
      const c2 = c.x * c.x + c.y * c.y;
      const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
      const cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
      const r = Math.hypot(a.x - cx, a.y - cy);
      if (!Number.isFinite(r) || r < 3 || r > full.r * 1.45) continue;

      const tol = Math.max(1.8, Math.min(2.8, full.r * 0.06));
      let inliers = 0;
      let sqErr = 0;
      for (let k = 0; k < m; k++) {
        const e = Math.abs(Math.hypot(candidates[k].x - cx, candidates[k].y - cy) - r);
        if (e <= tol) {
          inliers++;
          sqErr += e * e;
        }
      }
      const rmsIn = inliers > 0 ? Math.sqrt(sqErr / inliers) : tol;
      const score = inliers - rmsIn * 3.5;
      if (inliers > bestInlierCount || (inliers === bestInlierCount && score > bestScore)) {
        bestInlierCount = inliers;
        bestScore = score;
        bestCx = cx;
        bestCy = cy;
        bestR = r;
      }
    }
  }

  const initialTol = Math.max(1.8, Math.min(2.8, bestR * 0.06));
  const inlierPts = candidates.filter(
    (p) => Math.abs(Math.hypot(p.x - bestCx, p.y - bestCy) - bestR) <= initialTol,
  );
  const inlierRatio = inlierPts.length / candidates.length;
  if (inlierRatio < 0.5 || inlierPts.length < 6) {
    return {
      ...full,
      inlierMaxError: full.maxError,
      inlierRmsError: full.rmsError,
      inlierRatio,
      isChipped: false,
    };
  }

  let refit = fitCircleTaubin(inlierPts);
  if (refit && refit.r >= 3) {
    const trimTol = Math.max(1.8, Math.min(2.5, refit.r * 0.048));
    const trimmedPts = inlierPts.filter(
      (p) => Math.abs(Math.hypot(p.x - refit!.cx, p.y - refit!.cy) - refit!.r) <= trimTol,
    );
    if (trimmedPts.length >= 6 && trimmedPts.length >= inlierPts.length * 0.8) {
      const refined = fitCircleTaubin(trimmedPts);
      if (refined && refined.r >= 3) refit = refined;
    }
  }
  if (!refit || refit.r < 3) {
    return {
      ...full,
      inlierMaxError: full.maxError,
      inlierRmsError: full.rmsError,
      inlierRatio,
      isChipped: false,
    };
  }

  // Recompute error relative to the robust refit across uniform arc samples
  let allMaxErr = 0;
  let allSqErr = 0;
  let finalInliers = 0;
  const finalTol = Math.max(2.2, Math.min(3.0, refit.r * 0.065));
  for (let i = 0; i < candidates.length; i++) {
    const e = Math.abs(Math.hypot(candidates[i].x - refit.cx, candidates[i].y - refit.cy) - refit.r);
    if (e > allMaxErr) allMaxErr = e;
    allSqErr += e * e;
    if (e <= finalTol) finalInliers++;
  }

  return {
    cx: refit.cx,
    cy: refit.cy,
    r: refit.r,
    maxError: allMaxErr,
    rmsError: Math.sqrt(allSqErr / candidates.length),
    inlierMaxError: refit.maxError,
    inlierRmsError: refit.rmsError,
    inlierRatio: finalInliers / candidates.length,
    isChipped: true,
  };
}

/**
 * Snap circular bore diameters within ±toleranceMm (default 0.15mm) to standard metric sizes.
 */
export function snapMetricHoleDiameter(
  radiusMm: number,
  toleranceMm = 0.15,
): { radiusMm: number; snappedDiameterMm: number | null } {
  const diam = radiusMm * 2;
  let bestStd: number | null = null;
  let bestDiff = toleranceMm;
  for (const stdDiam of STANDARD_METRIC_DIAMETERS_MM) {
    const diff = Math.abs(diam - stdDiam);
    if (diff <= bestDiff) {
      bestDiff = diff;
      bestStd = stdDiam;
    }
  }
  if (bestStd !== null) {
    return { radiusMm: bestStd * 0.5, snappedDiameterMm: bestStd };
  }
  return { radiusMm, snappedDiameterMm: null };
}

function perpDist(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - a.x, pt.y - a.y);
  return Math.abs(dy * pt.x - dx * pt.y + b.x * a.y - b.y * a.x) / Math.sqrt(lenSq);
}

/**
 * Merges consecutive segments whose turning angle is < maxAngleDeg (default 2.0°)
 * and whose chord deviation stays within maxDevPx.
 */
export function mergeCollinearSegments(
  pts: Point[],
  closed: boolean,
  maxAngleDeg = 2.0,
  maxDevPx = 0.85,
): Point[] {
  if (pts.length < 3) return pts;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  let changed = true;

  while (changed && out.length >= (closed ? 4 : 3)) {
    changed = false;
    const n = out.length;
    const startIdx = closed ? 0 : 1;
    const endIdx = closed ? n : n - 1;
    for (let i = startIdx; i < endIdx; i++) {
      if (out.length < (closed ? 4 : 3)) break;
      const a = out[(i - 1 + n) % n];
      const b = out[i];
      const c = out[(i + 1) % n];
      const v1x = b.x - a.x;
      const v1y = b.y - a.y;
      const v2x = c.x - b.x;
      const v2y = c.y - b.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-5 || l2 < 1e-5) {
        out.splice(i, 1);
        changed = true;
        break;
      }
      const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
      if (turnDeg < maxAngleDeg && perpDist(b, a, c) <= maxDevPx) {
        out.splice(i, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/**
 * Collapses tiny corner bevel chords (<= maxBevelLenPx) sandwiched between two longer
 * edges meeting at a sharp corner (>= 20 deg) to their exact line intersection.
 */
export function collapseCornerBevels(
  pts: Point[],
  closed: boolean,
  maxBevelLenPx: number,
  minNeighborLenPx: number,
): Point[] {
  if (pts.length < (closed ? 4 : 4)) return pts;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  let changed = true;

  const lineIntersect = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
    const d1x = a2.x - a1.x;
    const d1y = a2.y - a1.y;
    const d2x = b2.x - b1.x;
    const d2y = b2.y - b1.y;
    const det = d1x * d2y - d1y * d2x;
    if (Math.abs(det) < 1e-6) return null;
    const rx = b1.x - a1.x;
    const ry = b1.y - a1.y;
    const t = (rx * d2y - ry * d2x) / det;
    return { x: a1.x + t * d1x, y: a1.y + t * d1y };
  };

  while (changed && out.length >= (closed ? 4 : 4)) {
    changed = false;
    const n = out.length;
    const startIdx = closed ? 0 : 1;
    const endIdx = closed ? n : n - 2;
    for (let i = startIdx; i < endIdx; i++) {
      const iPrev = (i - 1 + n) % n;
      const iNext = (i + 1) % n;
      const iNext2 = (i + 2) % n;
      if (!closed && (iPrev < 0 || iNext2 >= n)) continue;

      const pPrev = out[iPrev];
      const p0 = out[i];
      const p1 = out[iNext];
      const pNext2 = out[iNext2];

      const bevLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (bevLen > maxBevelLenPx) continue;
      const len1 = Math.hypot(p0.x - pPrev.x, p0.y - pPrev.y);
      const len2 = Math.hypot(pNext2.x - p1.x, pNext2.y - p1.y);
      if (len1 < minNeighborLenPx || len2 < minNeighborLenPx) continue;

      const v1x = (p0.x - pPrev.x) / len1;
      const v1y = (p0.y - pPrev.y) / len1;
      const v2x = (pNext2.x - p1.x) / len2;
      const v2y = (pNext2.y - p1.y) / len2;
      const dot = Math.max(-1, Math.min(1, v1x * v2x + v1y * v2y));
      const turnDeg = (Math.acos(dot) * 180) / Math.PI;
      if (turnDeg < 22 || turnDeg > 155) continue;

      const inter = lineIntersect(pPrev, p0, p1, pNext2);
      if (!inter) continue;
      if (
        Math.hypot(inter.x - p0.x, inter.y - p0.y) <= maxBevelLenPx * 1.6 &&
        Math.hypot(inter.x - p1.x, inter.y - p1.y) <= maxBevelLenPx * 1.6
      ) {
        out[i] = inter;
        out.splice(iNext, 1);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/**
 * Collapses tiny 1–2 segment diagonal anti-aliased bevels (< 1.2 mm or <= 4.2 source px,
 * strictly preserving intentional >= 1.5 mm macro chamfers) connecting near-horizontal and
 * near-vertical edges (within ±4.5° of 0°/90°) into crisp 90° intersections.
 */
export function collapseOrthoCornerAntialiasing(
  pts: Point[],
  closed: boolean,
  scaleMm: number,
  upscaleFactor = 1.0,
  orthoTolDeg = 4.5,
): Point[] {
  if (pts.length < 4 || scaleMm <= 0) return pts;
  const chamferGuardPx = 1.48 / Math.max(1e-5, scaleMm);
  const rasterAaPx = 4.2 * upscaleFactor;
  const maxDiagLenPx = Math.max(
    rasterAaPx,
    Math.min(chamferGuardPx, Math.max(4.0 * upscaleFactor, 1.2 / Math.max(1e-5, scaleMm))),
  );
  if (maxDiagLenPx <= 0.5) return pts;

  const minNeighborLenPx = Math.max(2.5 * upscaleFactor, Math.min(6.0 * upscaleFactor, 0.8 / Math.max(1e-5, scaleMm)));
  const sinTol = Math.sin((orthoTolDeg * Math.PI) / 180);
  const out = pts.map((p) => ({ x: p.x, y: p.y }));

  const isHorizontal = (dx: number, dy: number, len: number) =>
    len > 1e-6 && Math.abs(dy) / len <= sinTol;
  const isVertical = (dx: number, dy: number, len: number) =>
    len > 1e-6 && Math.abs(dx) / len <= sinTol;
  const isOrthoPair = (
    ax: number,
    ay: number,
    la: number,
    bx: number,
    by: number,
    lb: number,
  ) =>
    (isHorizontal(ax, ay, la) && isVertical(bx, by, lb)) ||
    (isVertical(ax, ay, la) && isHorizontal(bx, by, lb));

  const lineIntersect = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
    const d1x = a2.x - a1.x;
    const d1y = a2.y - a1.y;
    const d2x = b2.x - b1.x;
    const d2y = b2.y - b1.y;
    const det = d1x * d2y - d1y * d2x;
    if (Math.abs(det) < 1e-6) return null;
    const rx = b1.x - a1.x;
    const ry = b1.y - a1.y;
    const t = (rx * d2y - ry * d2x) / det;
    return { x: a1.x + t * d1x, y: a1.y + t * d1y };
  };

  let changed = true;
  while (changed && out.length >= 4) {
    changed = false;
    const n = out.length;
    const startIdx = closed ? 0 : 1;
    const endIdx = closed ? n : n - 2;

    for (let i = startIdx; i < endIdx; i++) {
      const iPrev = (i - 1 + n) % n;
      const iNext = (i + 1) % n;
      const iNext2 = (i + 2) % n;
      if (!closed && (iPrev < 0 || iNext2 >= n)) continue;

      const pPrev = out[iPrev];
      const p0 = out[i];
      const p1 = out[iNext];
      const pNext2 = out[iNext2];

      const dx1 = p0.x - pPrev.x;
      const dy1 = p0.y - pPrev.y;
      const len1 = Math.hypot(dx1, dy1);
      const diagLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      const dx2 = pNext2.x - p1.x;
      const dy2 = pNext2.y - p1.y;
      const len2 = Math.hypot(dx2, dy2);

      if (
        diagLen > 1e-5 &&
        diagLen < maxDiagLenPx &&
        len1 >= minNeighborLenPx &&
        len2 >= minNeighborLenPx &&
        isOrthoPair(dx1, dy1, len1, dx2, dy2, len2)
      ) {
        const inter = lineIntersect(pPrev, p0, p1, pNext2);
        if (inter) {
          const maxReach = maxDiagLenPx * 2.4;
          if (
            Math.hypot(inter.x - p0.x, inter.y - p0.y) <= maxReach &&
            Math.hypot(inter.x - p1.x, inter.y - p1.y) <= maxReach
          ) {
            out[i] = inter;
            out.splice(iNext, 1);
            changed = true;
            break;
          }
        }
      }

      // Also collapse 2-segment corner stubs connecting an H and a V wall
      if (out.length >= 5 && (closed || iNext2 + 1 < n)) {
        const iNext3 = (i + 3) % n;
        const pNext3 = out[iNext3];
        const dx3 = pNext3.x - pNext2.x;
        const dy3 = pNext3.y - pNext2.y;
        const len3 = Math.hypot(dx3, dy3);
        const span2 = Math.hypot(pNext2.x - p0.x, pNext2.y - p0.y);
        if (
          span2 < maxDiagLenPx * 1.15 &&
          len1 >= minNeighborLenPx &&
          len3 >= minNeighborLenPx &&
          isOrthoPair(dx1, dy1, len1, dx3, dy3, len3)
        ) {
          const inter = lineIntersect(pPrev, p0, pNext2, pNext3);
          if (inter) {
            const maxReach = maxDiagLenPx * 2.8;
            if (
              Math.hypot(inter.x - p0.x, inter.y - p0.y) <= maxReach &&
              Math.hypot(inter.x - pNext2.x, inter.y - pNext2.y) <= maxReach
            ) {
              out[i] = inter;
              const toRemove = [iNext, iNext2].sort((a, b) => b - a);
              for (const idx of toRemove) out.splice(idx, 1);
              changed = true;
              break;
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Detects near-90° corners formed by near-horizontal and near-vertical edges (±maxDriftDeg)
 * and locks those axis-aligned segments to exact H/V rays meeting at crisp 90° intersections.
 */
export function snapNearOrthoCorners(
  pts: Point[],
  closed: boolean,
  upscaleFactor = 1.0,
  maxDriftDeg = 4.5,
): Point[] {
  const n = pts.length;
  if (n < 3) return pts;
  const segCount = closed ? n : n - 1;
  const sinTol = Math.sin((maxDriftDeg * Math.PI) / 180);
  const minAxisLen = Math.max(3.0, 2.0 * upscaleFactor);

  type AxisKind = 'H' | 'V' | null;
  const rawKinds: AxisKind[] = [];
  const segLens: number[] = [];
  for (let s = 0; s < segCount; s++) {
    const a = pts[s];
    const b = pts[(s + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    segLens.push(len);
    if (len < minAxisLen) {
      rawKinds.push(null);
    } else if (Math.abs(dy) / len <= sinTol) {
      rawKinds.push('H');
    } else if (Math.abs(dx) / len <= sinTol) {
      rawKinds.push('V');
    } else {
      rawKinds.push(null);
    }
  }

  // Only force segments > 2° to H/V when at least one neighboring edge forms an orthogonal (H<->V) corner
  const lockedKind: AxisKind[] = rawKinds.map((kind, s) => {
    if (!kind) return null;
    const a = pts[s];
    const b = pts[(s + 1) % n];
    const driftSin =
      kind === 'H'
        ? Math.abs(b.y - a.y) / Math.max(1e-6, segLens[s])
        : Math.abs(b.x - a.x) / Math.max(1e-6, segLens[s]);
    if (driftSin <= Math.sin((2.0 * Math.PI) / 180)) return kind;
    const prevS = s > 0 ? s - 1 : closed ? segCount - 1 : -1;
    const nextS = s + 1 < segCount ? s + 1 : closed ? 0 : -1;
    const orthoTarget = kind === 'H' ? 'V' : 'H';
    if (
      (prevS >= 0 && rawKinds[prevS] === orthoTarget) ||
      (nextS >= 0 && rawKinds[nextS] === orthoTarget)
    ) {
      return kind;
    }
    return null;
  });

  if (lockedKind.every((k) => k === null)) return pts;

  const dirs: Point[] = [];
  const anchors: Point[] = [];
  for (let s = 0; s < segCount; s++) {
    const a = pts[s];
    const b = pts[(s + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.max(1e-6, segLens[s]);
    if (!closed && s === 0) {
      anchors.push({ x: a.x, y: a.y });
    } else if (!closed && s === segCount - 1) {
      anchors.push({ x: b.x, y: b.y });
    } else {
      anchors.push({ x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 });
    }
    if (lockedKind[s] === 'H') {
      dirs.push({ x: dx >= 0 ? 1 : -1, y: 0 });
    } else if (lockedKind[s] === 'V') {
      dirs.push({ x: 0, y: dy >= 0 ? 1 : -1 });
    } else {
      dirs.push({ x: dx / len, y: dy / len });
    }
  }

  const maxReach = Math.max(6.0, 4.5 * upscaleFactor);
  const intersect = (m1: Point, d1: Point, m2: Point, d2: Point): Point | null => {
    const det = d1.x * d2.y - d1.y * d2.x;
    if (Math.abs(det) < 0.05) return null;
    const t = ((m2.x - m1.x) * d2.y - (m2.y - m1.y) * d2.x) / det;
    return { x: m1.x + t * d1.x, y: m1.y + t * d1.y };
  };

  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const orig = pts[i];
    if (!closed && (i === 0 || i === n - 1)) {
      out.push({ x: orig.x, y: orig.y });
      continue;
    }

    const pIdx = (i - 1 + segCount) % segCount;
    const nIdx = i % segCount;
    if (lockedKind[pIdx] && lockedKind[nIdx] && lockedKind[pIdx] !== lockedKind[nIdx]) {
      const inter = intersect(anchors[pIdx], dirs[pIdx], anchors[nIdx], dirs[nIdx]);
      const localReach = Math.max(
        maxReach,
        (segLens[pIdx] + segLens[nIdx]) * sinTol * 0.85,
      );
      if (inter && Math.hypot(inter.x - orig.x, inter.y - orig.y) <= localReach) {
        out.push(inter);
        continue;
      }
    }
    if (lockedKind[pIdx] || lockedKind[nIdx]) {
      const inter = intersect(anchors[pIdx], dirs[pIdx], anchors[nIdx], dirs[nIdx]);
      if (inter && Math.hypot(inter.x - orig.x, inter.y - orig.y) <= maxReach) {
        out.push(inter);
        continue;
      }
    }
    out.push({ x: orig.x, y: orig.y });
  }
  return out;
}

/**
 * Collapses anti-aliased micro-chamfer segments (< maxMicroLenPx, e.g. < 0.35 mm)
 * connecting two longer adjoining edges (> minNeighborLenPx, e.g. > 1.5 mm) that meet
 * at a crisp corner angle (30° to 150°) to their exact mathematical line-line intersection.
 */
export function weldCornerVertices(
  pts: Point[],
  closed: boolean,
  maxMicroLenPx: number,
  minNeighborLenPx: number,
): Point[] {
  if (pts.length < 4) return pts;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  let changed = true;

  const lineIntersect = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
    const d1x = a2.x - a1.x;
    const d1y = a2.y - a1.y;
    const d2x = b2.x - b1.x;
    const d2y = b2.y - b1.y;
    const det = d1x * d2y - d1y * d2x;
    if (Math.abs(det) < 1e-6) return null;
    const rx = b1.x - a1.x;
    const ry = b1.y - a1.y;
    const t = (rx * d2y - ry * d2x) / det;
    return { x: a1.x + t * d1x, y: a1.y + t * d1y };
  };

  while (changed && out.length >= 4) {
    changed = false;
    const n = out.length;
    const startIdx = closed ? 0 : 1;
    const endIdx = closed ? n : n - 2;
    for (let i = startIdx; i < endIdx; i++) {
      const iPrev = (i - 1 + n) % n;
      const iNext = (i + 1) % n;
      const iNext2 = (i + 2) % n;
      if (!closed && (iPrev < 0 || iNext2 >= n)) continue;

      const pPrev = out[iPrev];
      const p0 = out[i];
      const p1 = out[iNext];
      const pNext2 = out[iNext2];

      const bevLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      if (bevLen >= maxMicroLenPx) continue;
      const len1 = Math.hypot(p0.x - pPrev.x, p0.y - pPrev.y);
      const len2 = Math.hypot(pNext2.x - p1.x, pNext2.y - p1.y);

      if (len1 > minNeighborLenPx && len2 > minNeighborLenPx) {
        const v1x = (p0.x - pPrev.x) / len1;
        const v1y = (p0.y - pPrev.y) / len1;
        const v2x = (pNext2.x - p1.x) / len2;
        const v2y = (pNext2.y - p1.y) / len2;
        const dot = Math.max(-1, Math.min(1, v1x * v2x + v1y * v2y));
        const turnDeg = (Math.acos(dot) * 180) / Math.PI;
        if (turnDeg >= 30 && turnDeg <= 150) {
          const inter = lineIntersect(pPrev, p0, p1, pNext2);
          if (inter) {
            const maxJump = Math.max(bevLen * 2.5, maxMicroLenPx * 2.2);
            if (
              Math.hypot(inter.x - p0.x, inter.y - p0.y) <= maxJump &&
              Math.hypot(inter.x - p1.x, inter.y - p1.y) <= maxJump
            ) {
              out[i] = inter;
              out.splice(iNext, 1);
              changed = true;
              break;
            }
          }
        }
      }

      // Also collapse 2-segment corner stubs (p0 -> p1 -> pNext2) connecting two long walls
      if (out.length >= 5 && (closed || iNext2 + 1 < n)) {
        const iNext3 = (i + 3) % n;
        const pNext3 = out[iNext3];
        const len3 = Math.hypot(pNext3.x - pNext2.x, pNext3.y - pNext2.y);
        const span2 = Math.hypot(pNext2.x - p0.x, pNext2.y - p0.y);
        if (len1 > minNeighborLenPx && len2 < maxMicroLenPx && len3 > minNeighborLenPx && span2 < maxMicroLenPx * 1.5) {
          const v1x = (p0.x - pPrev.x) / len1;
          const v1y = (p0.y - pPrev.y) / len1;
          const v3x = (pNext3.x - pNext2.x) / len3;
          const v3y = (pNext3.y - pNext2.y) / len3;
          const dot = Math.max(-1, Math.min(1, v1x * v3x + v1y * v3y));
          const turnDeg = (Math.acos(dot) * 180) / Math.PI;
          if (turnDeg >= 30 && turnDeg <= 150) {
            const inter = lineIntersect(pPrev, p0, pNext2, pNext3);
            if (inter) {
              const maxJump = Math.max(span2 * 2.5, maxMicroLenPx * 2.5);
              if (
                Math.hypot(inter.x - p0.x, inter.y - p0.y) <= maxJump &&
                Math.hypot(inter.x - pNext2.x, inter.y - pNext2.y) <= maxJump
              ) {
                out[i] = inter;
                const toRemove = [iNext, iNext2].sort((a, b) => b - a);
                for (const idx of toRemove) out.splice(idx, 1);
                changed = true;
                break;
              }
            }
          }
        }
      }
    }
  }

  return mergeCollinearSegments(out, closed, 0.5, 0.25);
}

/**
 * Snaps polygon/polyline edge angles within ±tolDeg (default ±1.5°) to standard CAD/isometric angles:
 * 0°, 22.5°, 30°, 45°, 60°, 67.5°, 90° (+ reflections), then intersects adjacent snapped rays
 * so closed corners remain crisp and leak-free.
 */
export function snapCadAngles(
  pts: Point[],
  closed: boolean,
  tolDeg = 1.5,
  upscaleFactor = 1.0,
): Point[] {
  if (pts.length < 2) return pts;
  const n = pts.length;
  const segCount = closed ? n : n - 1;
  const dirs: Point[] = [];
  const mids: Point[] = [];

  for (let i = 0; i < segCount; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % n];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    let angDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    let bestTarget = angDeg;
    let bestDiff = tolDeg;
    for (const target of CAD_SNAP_ANGLES_DEG) {
      const diff = Math.abs(angDeg - target);
      if (diff <= bestDiff) {
        bestDiff = diff;
        bestTarget = target;
      }
    }
    const rad = (bestTarget * Math.PI) / 180;
    dirs.push(len < 1e-6 ? { x: 1, y: 0 } : { x: Math.cos(rad), y: Math.sin(rad) });
    mids.push({ x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 });
  }

  const intersectLines = (m1: Point, d1: Point, m2: Point, d2: Point): Point | null => {
    const det = d1.x * d2.y - d1.y * d2.x;
    if (Math.abs(det) < 1e-4) return null;
    const rx = m2.x - m1.x;
    const ry = m2.y - m1.y;
    const t = (rx * d2.y - ry * d2.x) / det;
    return { x: m1.x + t * d1.x, y: m1.y + t * d1.y };
  };

  const maxSnapShift = Math.max(4.5, 4.0 * upscaleFactor);
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    if (!closed && i === 0) {
      const d = dirs[0];
      const m = mids[0];
      const len = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) * 0.5;
      out.push({ x: m.x - d.x * len, y: m.y - d.y * len });
      continue;
    }
    if (!closed && i === n - 1) {
      const d = dirs[segCount - 1];
      const m = mids[segCount - 1];
      const len = Math.hypot(pts[n - 1].x - pts[n - 2].x, pts[n - 1].y - pts[n - 2].y) * 0.5;
      out.push({ x: m.x + d.x * len, y: m.y + d.y * len });
      continue;
    }
    const prevIdx = (i - 1 + segCount) % segCount;
    const nextIdx = i % segCount;
    const inter = intersectLines(mids[prevIdx], dirs[prevIdx], mids[nextIdx], dirs[nextIdx]);
    if (inter && Math.hypot(inter.x - pts[i].x, inter.y - pts[i].y) <= maxSnapShift) {
      out.push(inter);
    } else {
      out.push({ x: pts[i].x, y: pts[i].y });
    }
  }
  return out;
}

/**
 * Global Collinear Line Alignment:
 * Clusters segments across the entire drawing whose angular difference < 1.8°
 * and perpendicular offset < 0.12 mm onto shared infinite mathematical lines
 * (ax + by + c = 0, with ±2.0° H/V and optional ±1.5° CAD angle locking), then
 * recomputes corner vertices as exact line-line intersections.
 */
export function alignGlobalCollinearPolygons(
  items: Array<{ pts: Point[]; closed: boolean }>,
  scaleMm: number,
  angleSnap = true,
  minEdgeLenPx = 4.0,
): Point[][] {
  if (items.length === 0) return [];
  const offsetTolPx = Math.max(0.8, 0.12 / Math.max(1e-5, scaleMm));
  const cosMaxDiff = Math.cos((1.8 * Math.PI) / 180);
  const sinMinCross = Math.sin((3.0 * Math.PI) / 180);

  interface LineEq {
    nx: number;
    ny: number;
    c: number;
  }

  interface SegRecord {
    itemIdx: number;
    segIdx: number;
    p0: Point;
    p1: Point;
    mid: Point;
    len: number;
    nx: number;
    ny: number;
    line: LineEq | null;
  }

  const canonicalNormal = (ux: number, uy: number): { nx: number; ny: number } => {
    let nx = -uy;
    let ny = ux;
    if (nx < -1e-6 || (Math.abs(nx) <= 1e-6 && ny < 0)) {
      nx = -nx;
      ny = -ny;
    }
    return { nx, ny };
  };

  const snapDirection = (dx: number, dy: number): { ux: number; uy: number } => {
    const angDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    // Always lock near-horizontal/vertical within ±2.0°
    let bestTarget = angDeg;
    let bestDiff = Infinity;
    for (const axisDeg of [-180, -90, 0, 90, 180]) {
      const d = Math.abs(angDeg - axisDeg);
      if (d <= 2.0 && d < bestDiff) {
        bestDiff = d;
        bestTarget = axisDeg;
      }
    }
    if (bestDiff > 2.0 && angleSnap) {
      let cadBestDiff = 1.5;
      for (const target of CAD_SNAP_ANGLES_DEG) {
        const d = Math.abs(angDeg - target);
        if (d <= cadBestDiff) {
          cadBestDiff = d;
          bestTarget = target;
        }
      }
    }
    const rad = (bestTarget * Math.PI) / 180;
    return { ux: Math.cos(rad), uy: Math.sin(rad) };
  };

  const allSegs: SegRecord[] = [];
  const itemSegRefs: Array<Array<SegRecord | null>> = items.map((item) => {
    const n = item.pts.length;
    const segCount = item.closed ? n : Math.max(0, n - 1);
    return new Array<SegRecord | null>(segCount).fill(null);
  });

  for (let itemIdx = 0; itemIdx < items.length; itemIdx++) {
    const { pts, closed } = items[itemIdx];
    const n = pts.length;
    const segCount = closed ? n : Math.max(0, n - 1);
    for (let segIdx = 0; segIdx < segCount; segIdx++) {
      const p0 = pts[segIdx];
      const p1 = pts[(segIdx + 1) % n];
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const len = Math.hypot(dx, dy);
      if (len < minEdgeLenPx) continue;
      const { ux, uy } = snapDirection(dx, dy);
      const { nx, ny } = canonicalNormal(ux, uy);
      const rec: SegRecord = {
        itemIdx,
        segIdx,
        p0,
        p1,
        mid: { x: (p0.x + p1.x) * 0.5, y: (p0.y + p1.y) * 0.5 },
        len,
        nx,
        ny,
        line: null,
      };
      allSegs.push(rec);
      itemSegRefs[itemIdx][segIdx] = rec;
    }
  }

  const byLen = [...allSegs].sort((a, b) => b.len - a.len);
  for (let sIdx = 0; sIdx < byLen.length; sIdx++) {
    const seed = byLen[sIdx];
    if (seed.line !== null) continue;

    const cluster: SegRecord[] = [seed];
    const seedC = -(seed.nx * seed.mid.x + seed.ny * seed.mid.y);

    for (let j = sIdx + 1; j < byLen.length; j++) {
      const cand = byLen[j];
      if (cand.line !== null) continue;
      const dot = seed.nx * cand.nx + seed.ny * cand.ny;
      if (Math.abs(dot) < cosMaxDiff) continue;
      const midOff = Math.abs(seed.nx * cand.mid.x + seed.ny * cand.mid.y + seedC);
      if (midOff > offsetTolPx) continue;
      const end0Off = Math.abs(seed.nx * cand.p0.x + seed.ny * cand.p0.y + seedC);
      const end1Off = Math.abs(seed.nx * cand.p1.x + seed.ny * cand.p1.y + seedC);
      if (Math.max(end0Off, end1Off) > offsetTolPx * 2.2) continue;
      cluster.push(cand);
    }

    let wSum = 0;
    let nxSum = 0;
    let nySum = 0;
    let mxSum = 0;
    let mySum = 0;
    for (const seg of cluster) {
      const sign = seed.nx * seg.nx + seed.ny * seg.ny >= 0 ? 1 : -1;
      wSum += seg.len;
      nxSum += seg.len * seg.nx * sign;
      nySum += seg.len * seg.ny * sign;
      mxSum += seg.len * seg.mid.x;
      mySum += seg.len * seg.mid.y;
    }
    const nMag = Math.hypot(nxSum, nySum);
    let nxG = nMag > 1e-8 ? nxSum / nMag : seed.nx;
    let nyG = nMag > 1e-8 ? nySum / nMag : seed.ny;
    // Re-snap cluster normal direction to exact H/V or CAD angles
    const { ux: snappedUx, uy: snappedUy } = snapDirection(nyG, -nxG);
    const canonG = canonicalNormal(snappedUx, snappedUy);
    nxG = canonG.nx;
    nyG = canonG.ny;
    const meanMx = mxSum / Math.max(1e-8, wSum);
    const meanMy = mySum / Math.max(1e-8, wSum);
    const lineEq: LineEq = {
      nx: nxG,
      ny: nyG,
      c: -(nxG * meanMx + nyG * meanMy),
    };
    for (const seg of cluster) {
      seg.line = lineEq;
    }
  }

  const maxJump = Math.max(8.0, offsetTolPx * 4.0);
  const projectOntoLine = (pt: Point, eq: LineEq): Point => {
    const signed = eq.nx * pt.x + eq.ny * pt.y + eq.c;
    return { x: pt.x - signed * eq.nx, y: pt.y - signed * eq.ny };
  };

  return items.map((item, itemIdx) => {
    const { pts, closed } = item;
    const n = pts.length;
    if (n < 2) return pts;
    const refs = itemSegRefs[itemIdx];
    const segCount = refs.length;
    const out: Point[] = [];

    for (let i = 0; i < n; i++) {
      const orig = pts[i];
      if (!closed && i === 0) {
        const eq = refs[0]?.line ?? null;
        out.push(eq ? projectOntoLine(orig, eq) : { x: orig.x, y: orig.y });
        continue;
      }
      if (!closed && i === n - 1) {
        const eq = refs[segCount - 1]?.line ?? null;
        out.push(eq ? projectOntoLine(orig, eq) : { x: orig.x, y: orig.y });
        continue;
      }

      const prevEq = refs[(i - 1 + segCount) % segCount]?.line ?? null;
      const nextEq = refs[i % segCount]?.line ?? null;

      if (prevEq && nextEq) {
        const det = prevEq.nx * nextEq.ny - prevEq.ny * nextEq.nx;
        if (Math.abs(det) >= sinMinCross) {
          const ix = (prevEq.ny * nextEq.c - nextEq.ny * prevEq.c) / det;
          const iy = (nextEq.nx * prevEq.c - prevEq.nx * nextEq.c) / det;
          if (Math.hypot(ix - orig.x, iy - orig.y) <= maxJump) {
            out.push({ x: ix, y: iy });
            continue;
          }
        }
        out.push(projectOntoLine(orig, prevEq));
      } else if (prevEq) {
        out.push(projectOntoLine(orig, prevEq));
      } else if (nextEq) {
        out.push(projectOntoLine(orig, nextEq));
      } else {
        out.push({ x: orig.x, y: orig.y });
      }
    }

    const cleaned = mergeCollinearSegments(out, closed, 0.5, 0.25);
    if (closed && cleaned.length >= 3) {
      const origSign = signedPolygonArea(pts);
      if (Math.abs(origSign) > 1e-6) {
        return ensureWindingOrder(cleaned, origSign < 0 ? 'ccw' : 'cw');
      }
    }
    return cleaned;
  });
}

function segmentsProperlyIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const ccw = (p1: Point, p2: Point, p3: Point) =>
    (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
  const cross1 = ccw(a, c, d) !== ccw(b, c, d);
  const cross2 = ccw(a, b, c) !== ccw(a, b, d);
  return cross1 && cross2;
}

/**
 * Uncrosses self-intersecting edge crossings (2-opt flip) on closed loops.
 */
export function removeSelfIntersections(pts: Point[]): Point[] {
  const n = pts.length;
  if (n < 4) return pts;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  let fixed = true;
  let guard = 0;

  while (fixed && guard < 32) {
    fixed = false;
    guard++;
    for (let i = 0; i < n; i++) {
      const iNext = (i + 1) % n;
      for (let j = i + 2; j < n; j++) {
        const jNext = (j + 1) % n;
        if (jNext === i) continue;
        if (segmentsProperlyIntersect(out[i], out[iNext], out[j], out[jNext])) {
          // Reverse subchain [iNext .. j]
          let l = iNext;
          let r = j;
          while (l < r) {
            const tmp = out[l];
            out[l] = out[r];
            out[r] = tmp;
            l++;
            r--;
          }
          fixed = true;
          break;
        }
      }
      if (fixed) break;
    }
  }
  return out;
}

export interface SkeletonChainItem {
  points: Point[];
  closed: boolean;
}

/**
 * Iteratively prunes short open spurs (< minSpurLenPx) connected to higher-degree junctions,
 * then stitches degree-2 open chain fragments back into continuous curves/closed loops
 * so angled/curved line-art (stars, leaves, glyphs) stays continuous with zero stray dots or whisker stubs.
 */
export function pruneSkeletonSpurs(
  chains: SkeletonChainItem[],
  minSpurLenPx: number,
): SkeletonChainItem[] {
  if (chains.length === 0) return chains;

  const keyOf = (p: Point) => `${Math.round(p.x * 2)}:${Math.round(p.y * 2)}`;
  const chainLen = (pts: Point[]) => {
    let len = 0;
    for (let i = 1; i < pts.length; i++) {
      len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    }
    return len;
  };

  let cur = chains.map((c) => ({ points: c.points, closed: c.closed }));

  // Pass 1: Iterative branch spur pruning until convergence
  if (minSpurLenPx > 0 && cur.length > 1) {
    let changed = true;
    while (changed) {
      changed = false;
      const degree = new Map<string, number>();
      for (const ch of cur) {
        if (ch.closed || ch.points.length < 2) continue;
        const k0 = keyOf(ch.points[0]);
        const k1 = keyOf(ch.points[ch.points.length - 1]);
        degree.set(k0, (degree.get(k0) ?? 0) + 1);
        degree.set(k1, (degree.get(k1) ?? 0) + 1);
      }

      const kept: SkeletonChainItem[] = [];
      for (const ch of cur) {
        if (ch.closed) {
          kept.push(ch);
          continue;
        }
        const len = chainLen(ch.points);
        if (len >= minSpurLenPx) {
          kept.push(ch);
          continue;
        }
        const d0 = degree.get(keyOf(ch.points[0])) ?? 1;
        const d1 = degree.get(keyOf(ch.points[ch.points.length - 1])) ?? 1;
        // Prune if attached as a spur (one end meets a junction deg>=2 and the other is a free tip deg==1)
        if ((d0 >= 2 && d1 === 1) || (d1 >= 2 && d0 === 1)) {
          changed = true;
          continue;
        }
        kept.push(ch);
      }
      cur = kept;
    }
  }

  // Pass 2: Stitch open chains sharing degree-2 vertices back into continuous chains or closed loops
  const closedList: SkeletonChainItem[] = [];
  const openList: SkeletonChainItem[] = [];
  for (const ch of cur) {
    if (ch.closed) {
      closedList.push(ch);
    } else if (ch.points.length >= 2) {
      const k0 = keyOf(ch.points[0]);
      const k1 = keyOf(ch.points[ch.points.length - 1]);
      if (k0 === k1 && ch.points.length >= 4) {
        closedList.push({ points: ch.points.slice(0, -1), closed: true });
      } else {
        openList.push(ch);
      }
    }
  }

  if (openList.length >= 2) {
    const incident = new Map<string, number[]>();
    for (let i = 0; i < openList.length; i++) {
      const k0 = keyOf(openList[i].points[0]);
      const k1 = keyOf(openList[i].points[openList[i].points.length - 1]);
      if (!incident.has(k0)) incident.set(k0, []);
      if (!incident.has(k1)) incident.set(k1, []);
      incident.get(k0)!.push(i);
      if (k1 !== k0) incident.get(k1)!.push(i);
    }

    const used = new Array<boolean>(openList.length).fill(false);

    const extendFrom = (pts: Point[], atEnd: boolean) => {
      let progressed = true;
      while (progressed) {
        progressed = false;
        const tip = atEnd ? pts[pts.length - 1] : pts[0];
        const kTip = keyOf(tip);
        const list = incident.get(kTip) ?? [];
        if (list.length !== 2) break;
        for (const candIdx of list) {
          if (used[candIdx]) continue;
          const cand = openList[candIdx].points;
          const ck0 = keyOf(cand[0]);
          const ck1 = keyOf(cand[cand.length - 1]);
          used[candIdx] = true;
          if (atEnd) {
            const add = ck0 === kTip ? cand.slice(1) : [...cand].reverse().slice(1);
            pts.push(...add);
          } else {
            const add = ck1 === kTip ? cand.slice(0, -1) : [...cand].reverse().slice(0, -1);
            pts.unshift(...add);
          }
          progressed = true;
          break;
        }
      }
    };

    for (let i = 0; i < openList.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      const merged = openList[i].points.map((p) => ({ x: p.x, y: p.y }));
      extendFrom(merged, true);
      extendFrom(merged, false);

      if (
        merged.length >= 4 &&
        Math.hypot(merged[0].x - merged[merged.length - 1].x, merged[0].y - merged[merged.length - 1].y) <= 1.5
      ) {
        merged.pop();
        closedList.push({ points: merged, closed: true });
      } else {
        closedList.push({ points: merged, closed: false });
      }
    }
    return closedList;
  }

  return [...closedList, ...openList];
}

export interface OpenChainClassified {
  pointsPx: Point[];
  dashed: boolean;
}

/**
 * Identifies collinear sequences of short dashes (e.g., hidden feature lines in orthographic views)
 * and marks them dashed so they serialize into `centerlines_score` with `stroke-dasharray`.
 */
export function classifyDashedHiddenChains(
  openChainsPx: Point[][],
  scaleMm: number,
): OpenChainClassified[] {
  interface DashCand {
    idx: number;
    p0: Point;
    p1: Point;
    midMm: Point;
    ux: number;
    uy: number;
    lenMm: number;
  }

  interface ChainMeta {
    p0Mm: Point;
    p1Mm: Point;
    ux: number;
    uy: number;
  }
  const allMeta: Array<ChainMeta | null> = openChainsPx.map((pts) => {
    if (pts.length < 2) return null;
    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    const chordPx = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    return {
      p0Mm: { x: p0.x * scaleMm, y: p0.y * scaleMm },
      p1Mm: { x: p1.x * scaleMm, y: p1.y * scaleMm },
      ux: (p1.x - p0.x) / Math.max(1e-6, chordPx),
      uy: (p1.y - p0.y) / Math.max(1e-6, chordPx),
    };
  });

  const cands: DashCand[] = [];
  const junctionDistTolMm = Math.max(0.75, 4.0 * scaleMm);
  const perpTolMm = Math.max(0.65, 3.0 * scaleMm);
  for (let i = 0; i < openChainsPx.length; i++) {
    const pts = openChainsPx[i];
    if (pts.length < 2) continue;
    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    let pathLenPx = 0;
    for (let k = 1; k < pts.length; k++) {
      pathLenPx += Math.hypot(pts[k].x - pts[k - 1].x, pts[k].y - pts[k - 1].y);
    }
    const chordPx = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const lenMm = chordPx * scaleMm;
    if (lenMm >= 0.6 && lenMm <= 16.0 && chordPx >= 0.9 * pathLenPx) {
      const m = allMeta[i]!;
      // Connected lattice/frame edges touch non-collinear struts at their endpoints; true dashes are isolated.
      let touchedJunctionEnds = 0;
      for (const endPt of [m.p0Mm, m.p1Mm]) {
        let touchesOther = false;
        for (let k = 0; k < allMeta.length; k++) {
          if (k === i || !allMeta[k]) continue;
          const om = allMeta[k]!;
          const dEnd = Math.min(
            Math.hypot(endPt.x - om.p0Mm.x, endPt.y - om.p0Mm.y),
            Math.hypot(endPt.x - om.p1Mm.x, endPt.y - om.p1Mm.y),
          );
          if (dEnd <= junctionDistTolMm && Math.abs(m.ux * om.ux + m.uy * om.uy) < 0.88) {
            touchesOther = true;
            break;
          }
        }
        if (touchesOther) touchedJunctionEnds++;
      }
      if (touchedJunctionEnds >= 1) continue;

      cands.push({
        idx: i,
        p0,
        p1,
        midMm: { x: (p0.x + p1.x) * 0.5 * scaleMm, y: (p0.y + p1.y) * 0.5 * scaleMm },
        ux: m.ux,
        uy: m.uy,
        lenMm,
      });
    }
  }

  const isDashedIdx = new Set<number>();
  for (let i = 0; i < cands.length; i++) {
    const a = cands[i];
    let collinearNeighbors = 0;
    for (let j = 0; j < cands.length; j++) {
      if (i === j) continue;
      const b = cands[j];
      const dot = Math.abs(a.ux * b.ux + a.uy * b.uy);
      if (dot < 0.996) continue; // ~5 deg
      const dx = b.midMm.x - a.midMm.x;
      const dy = b.midMm.y - a.midMm.y;
      const perpMm = Math.abs(-a.uy * dx + a.ux * dy);
      const alongMm = Math.abs(a.ux * dx + a.uy * dy);
      const gapMm = alongMm - (a.lenMm + b.lenMm) * 0.5;
      if (perpMm <= perpTolMm && gapMm >= 0.12 && alongMm <= Math.max(a.lenMm, b.lenMm) * 4.5) {
        collinearNeighbors++;
      }
    }
    if (collinearNeighbors >= 1) {
      isDashedIdx.add(a.idx);
    }
  }

  return openChainsPx.map((pts, idx) => ({
    pointsPx: pts,
    dashed: isDashedIdx.has(idx),
  }));
}

export interface SegmentMm {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/**
 * Parses straight segments from SVG path `d` commands in mm space for deduplication.
 */
export function extractLineSegmentsFromD(d: string): SegmentMm[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const segs: SegmentMm[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;

  const nextNum = () => Number(tokens[i++]);
  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        if (Math.hypot(sx - cx, sy - cy) > 1e-4) {
          segs.push({ x1: cx, y1: cy, x2: sx, y2: sy });
        }
        cx = sx;
        cy = sy;
      }
      continue;
    }
    switch (cmd) {
      case 'M': {
        cx = nextNum();
        cy = nextNum();
        sx = cx;
        sy = cy;
        cmd = 'L';
        break;
      }
      case 'L': {
        const nx = nextNum();
        const ny = nextNum();
        segs.push({ x1: cx, y1: cy, x2: nx, y2: ny });
        cx = nx;
        cy = ny;
        break;
      }
      case 'H': {
        const nx = nextNum();
        segs.push({ x1: cx, y1: cy, x2: nx, y2: cy });
        cx = nx;
        break;
      }
      case 'V': {
        const ny = nextNum();
        segs.push({ x1: cx, y1: cy, x2: cx, y2: ny });
        cy = ny;
        break;
      }
      case 'A': {
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        cx = nextNum();
        cy = nextNum();
        break;
      }
      case 'C': {
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        cx = nextNum();
        cy = nextNum();
        break;
      }
      default:
        i++;
        break;
    }
  }
  return segs;
}

export function segmentsMatchWithinTol(a: SegmentMm, b: SegmentMm, tolMm = 0.02): boolean {
  const sameDir =
    Math.hypot(a.x1 - b.x1, a.y1 - b.y1) <= tolMm &&
    Math.hypot(a.x2 - b.x2, a.y2 - b.y2) <= tolMm;
  if (sameDir) return true;
  const revDir =
    Math.hypot(a.x1 - b.x2, a.y1 - b.y2) <= tolMm &&
    Math.hypot(a.x2 - b.x1, a.y2 - b.y1) <= tolMm;
  return revDir;
}

/**
 * Deduplicates open centerline/score segments against already-cut perimeter/pocket edges within tolMm (0.02mm).
 */
export function deduplicateCenterlinePaths(
  existingClosedPaths: CncPath[],
  centerlinePaths: CncPath[],
  tolMm = 0.02,
): { paths: CncPath[]; dedupedCount: number } {
  const seenSegs: SegmentMm[] = [];
  for (const p of existingClosedPaths) {
    seenSegs.push(...extractLineSegmentsFromD(p.d));
  }

  const kept: CncPath[] = [];
  let dedupedCount = 0;

  for (const p of centerlinePaths) {
    const segs = extractLineSegmentsFromD(p.d);
    if (segs.length === 1 && !p.d.includes('A') && !p.d.includes('C')) {
      const seg = segs[0];
      const dup = seenSegs.some((s) => segmentsMatchWithinTol(s, seg, tolMm));
      if (dup) {
        dedupedCount++;
        continue;
      }
      seenSegs.push(seg);
    }
    kept.push(p);
  }
  return { paths: kept, dedupedCount };
}

/**
 * Transforms an SVG path string by reflecting across x = widthMm/2 and/or y = heightMm/2
 * (adjusting A sweepFlag parity when an odd number of axis reflections occur).
 */
function mirrorSvgPathD(
  d: string,
  widthMm: number,
  heightMm: number,
  flipX: boolean,
  flipY: boolean,
  decimals: number,
): string {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return d;

  const tx = (x: number) => (flipX ? widthMm - x : x);
  const ty = (y: number) => (flipY ? heightMm - y : y);
  const oddFlip = flipX !== flipY;

  let i = 0;
  let cmd = '';
  const out: string[] = [];
  const nextNum = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        out.push('Z');
      }
      continue;
    }
    switch (cmd) {
      case 'M': {
        const x = tx(nextNum());
        const y = ty(nextNum());
        out.push(`M${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`);
        cmd = 'L';
        break;
      }
      case 'L': {
        const x = tx(nextNum());
        const y = ty(nextNum());
        out.push(`L${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`);
        break;
      }
      case 'H': {
        const x = tx(nextNum());
        out.push(`H${formatCoord(x, decimals)}`);
        break;
      }
      case 'V': {
        const y = ty(nextNum());
        out.push(`V${formatCoord(y, decimals)}`);
        break;
      }
      case 'A': {
        const rx = nextNum();
        const ry = nextNum();
        const rot = nextNum();
        const large = nextNum();
        let sweep = nextNum();
        if (oddFlip) sweep = sweep === 1 ? 0 : 1;
        const x = tx(nextNum());
        const y = ty(nextNum());
        out.push(
          `A${formatCoord(rx, decimals)} ${formatCoord(ry, decimals)} ${formatCoord(rot, decimals)} ${large} ${sweep} ${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`,
        );
        break;
      }
      case 'C': {
        const x1 = tx(nextNum());
        const y1 = ty(nextNum());
        const x2 = tx(nextNum());
        const y2 = ty(nextNum());
        const x = tx(nextNum());
        const y = ty(nextNum());
        out.push(
          `C${formatCoord(x1, decimals)} ${formatCoord(y1, decimals)} ${formatCoord(x2, decimals)} ${formatCoord(y2, decimals)} ${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`,
        );
        break;
      }
      default:
        i++;
        break;
    }
  }
  return out.join('');
}

function getPathCenterMm(d: string): Point | null {
  const segs = extractLineSegmentsFromD(d);
  if (segs.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.x1, s.x2);
    maxX = Math.max(maxX, s.x1, s.x2);
    minY = Math.min(minY, s.y1, s.y2);
    maxY = Math.max(maxY, s.y1, s.y2);
  }
  return { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5 };
}

/**
 * Applies horizontal, vertical, or quad symmetry across the part centerlines,
 * filtering primary features from the source half/quadrant and mirroring deterministically
 * (welding any shared seam vertices within 0.05mm).
 */
export function applySymmetryMode(params: {
  symmetryMode: SymmetryMode;
  widthMm: number;
  heightMm: number;
  decimals: number;
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
}): {
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
} {
  if (params.symmetryMode === 'none') {
    return {
      outerCircles: params.outerCircles,
      outerPaths: params.outerPaths,
      pocketCircles: params.pocketCircles,
      pocketPaths: params.pocketPaths,
      centerlinePaths: params.centerlinePaths,
    };
  }

  const midX = params.widthMm * 0.5;
  const midY = params.heightMm * 0.5;
  const mirrorX = params.symmetryMode === 'mirror_x' || params.symmetryMode === 'quad_mirror';
  const mirrorY = params.symmetryMode === 'mirror_y' || params.symmetryMode === 'quad_mirror';
  const seamTol = 0.05;

  const mirrorCircles = (circles: CncCircle[]): CncCircle[] => {
    const primary = circles.filter(
      (c) => (!mirrorX || c.cx <= midX + seamTol) && (!mirrorY || c.cy <= midY + seamTol),
    );
    const out: CncCircle[] = [];
    const seen = new Set<string>();
    const addUnique = (c: CncCircle) => {
      const k = `${Math.round(c.cx * 20)}:${Math.round(c.cy * 20)}:${Math.round(c.r * 20)}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(c);
      }
    };
    for (const c of primary) {
      const cx = mirrorX && Math.abs(c.cx - midX) <= seamTol ? midX : c.cx;
      const cy = mirrorY && Math.abs(c.cy - midY) <= seamTol ? midY : c.cy;
      addUnique({ ...c, cx, cy });
      if (mirrorX && Math.abs(cx - midX) > seamTol) {
        addUnique({ ...c, cx: params.widthMm - cx, cy });
      }
      if (mirrorY && Math.abs(cy - midY) > seamTol) {
        addUnique({ ...c, cx, cy: params.heightMm - cy });
      }
      if (mirrorX && mirrorY && Math.abs(cx - midX) > seamTol && Math.abs(cy - midY) > seamTol) {
        addUnique({ ...c, cx: params.widthMm - cx, cy: params.heightMm - cy });
      }
    }
    return out;
  };

  const mirrorPaths = (paths: CncPath[], keepSpanningAll = false): CncPath[] => {
    const out: CncPath[] = [];
    const seen = new Set<string>();
    const addPath = (p: CncPath) => {
      if (!seen.has(p.d)) {
        seen.add(p.d);
        out.push(p);
      }
    };

    for (const p of paths) {
      const center = getPathCenterMm(p.d);
      const inX = !center || !mirrorX || center.x <= midX + seamTol;
      const inY = !center || !mirrorY || center.y <= midY + seamTol;
      const spansCenter =
        keepSpanningAll &&
        center &&
        (!mirrorX || Math.abs(center.x - midX) <= params.widthMm * 0.12) &&
        (!mirrorY || Math.abs(center.y - midY) <= params.heightMm * 0.12);

      if (spansCenter) {
        // Reflect full outer contour onto itself for exact bilateral symmetry
        addPath(p);
        continue;
      }

      if (!(inX && inY)) continue;
      addPath(p);

      const nearMidX = center ? Math.abs(center.x - midX) <= 0.15 : false;
      const nearMidY = center ? Math.abs(center.y - midY) <= 0.15 : false;

      if (mirrorX && !nearMidX) {
        addPath({
          ...p,
          d: mirrorSvgPathD(p.d, params.widthMm, params.heightMm, true, false, params.decimals),
        });
      }
      if (mirrorY && !nearMidY) {
        addPath({
          ...p,
          d: mirrorSvgPathD(p.d, params.widthMm, params.heightMm, false, true, params.decimals),
        });
      }
      if (mirrorX && mirrorY && !nearMidX && !nearMidY) {
        addPath({
          ...p,
          d: mirrorSvgPathD(p.d, params.widthMm, params.heightMm, true, true, params.decimals),
        });
      }
    }
    return out;
  };

  return {
    outerCircles: mirrorCircles(params.outerCircles),
    outerPaths: mirrorPaths(params.outerPaths, true),
    pocketCircles: mirrorCircles(params.pocketCircles),
    pocketPaths: mirrorPaths(params.pocketPaths, false),
    centerlinePaths: mirrorPaths(params.centerlinePaths, false),
  };
}

export function polygonToPathD(
  ptsPx: Point[],
  scaleMm: number,
  closed: boolean,
  decimals = 3,
): { d: string; lineCount: number } {
  if (ptsPx.length < 2) return { d: '', lineCount: 0 };
  let curFx = formatCoord(ptsPx[0].x * scaleMm, decimals);
  let curFy = formatCoord(ptsPx[0].y * scaleMm, decimals);
  const cmds: string[] = [`M${curFx} ${curFy}`];
  let lineCount = 0;

  for (let i = 1; i < ptsPx.length; i++) {
    const nx = formatCoord(ptsPx[i].x * scaleMm, decimals);
    const ny = formatCoord(ptsPx[i].y * scaleMm, decimals);
    if (nx === curFx && ny === curFy) continue;
    if (ny === curFy) cmds.push(`H${nx}`);
    else if (nx === curFx) cmds.push(`V${ny}`);
    else cmds.push(`L${nx} ${ny}`);
    curFx = nx;
    curFy = ny;
    lineCount++;
  }
  if (closed) {
    cmds.push('Z');
    lineCount++;
  }
  return { d: cmds.join(''), lineCount };
}

export function countPathLineCommands(d: string): number {
  const matches = d.match(/[LHV]/g);
  return matches ? matches.length : 0;
}

export function isOuterLayer(layer: CncLayerName): boolean {
  return layer === 'outer_perimeter' || layer === 'outer_profile';
}

export function isPocketLayer(layer: CncLayerName): boolean {
  return layer === 'inner_pockets' || layer === 'holes';
}

interface PathStats {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  cmdCount: number;
  hasBeziers: boolean;
}

function measureSvgPathStats(d: string): PathStats | null {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return null;
  let i = 0;
  let cmd = '';
  let curX = 0;
  let curY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let cmdCount = 0;
  let hasBeziers = false;

  const record = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  const nextNum = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') cmdCount++;
      continue;
    }
    switch (cmd) {
      case 'M': {
        curX = nextNum();
        curY = nextNum();
        record(curX, curY);
        cmdCount++;
        cmd = 'L';
        break;
      }
      case 'L': {
        curX = nextNum();
        curY = nextNum();
        record(curX, curY);
        cmdCount++;
        break;
      }
      case 'H': {
        curX = nextNum();
        record(curX, curY);
        cmdCount++;
        break;
      }
      case 'V': {
        curY = nextNum();
        record(curX, curY);
        cmdCount++;
        break;
      }
      case 'A': {
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        curX = nextNum();
        curY = nextNum();
        record(curX, curY);
        cmdCount++;
        break;
      }
      case 'C': {
        hasBeziers = true;
        const x1 = nextNum();
        const y1 = nextNum();
        const x2 = nextNum();
        const y2 = nextNum();
        curX = nextNum();
        curY = nextNum();
        record(x1, y1);
        record(x2, y2);
        record(curX, curY);
        cmdCount++;
        break;
      }
      default:
        i++;
        break;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    cmdCount,
    hasBeziers,
  };
}

function transformSvgPathD(
  d: string,
  mapX: (x: number) => number,
  mapY: (y: number) => number,
  scaleRx: number,
  scaleRy: number,
  oddReflection: boolean,
  decimals: number,
): string {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return d;

  let i = 0;
  let cmd = '';
  const out: string[] = [];
  const nextNum = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        out.push('Z');
      }
      continue;
    }
    switch (cmd) {
      case 'M': {
        const x = mapX(nextNum());
        const y = mapY(nextNum());
        out.push(`M${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`);
        cmd = 'L';
        break;
      }
      case 'L': {
        const x = mapX(nextNum());
        const y = mapY(nextNum());
        out.push(`L${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`);
        break;
      }
      case 'H': {
        const x = mapX(nextNum());
        out.push(`H${formatCoord(x, decimals)}`);
        break;
      }
      case 'V': {
        const y = mapY(nextNum());
        out.push(`V${formatCoord(y, decimals)}`);
        break;
      }
      case 'A': {
        const rx = Math.abs(nextNum() * scaleRx);
        const ry = Math.abs(nextNum() * scaleRy);
        const rot = oddReflection ? -nextNum() : nextNum();
        const large = nextNum();
        let sweep = nextNum();
        if (oddReflection) sweep = sweep === 1 ? 0 : 1;
        const x = mapX(nextNum());
        const y = mapY(nextNum());
        out.push(
          `A${formatCoord(rx, decimals)} ${formatCoord(ry, decimals)} ${formatCoord(rot, decimals)} ${large} ${sweep} ${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`,
        );
        break;
      }
      case 'C': {
        const x1 = mapX(nextNum());
        const y1 = mapY(nextNum());
        const x2 = mapX(nextNum());
        const y2 = mapY(nextNum());
        const x = mapX(nextNum());
        const y = mapY(nextNum());
        out.push(
          `C${formatCoord(x1, decimals)} ${formatCoord(y1, decimals)} ${formatCoord(x2, decimals)} ${formatCoord(y2, decimals)} ${formatCoord(x, decimals)} ${formatCoord(y, decimals)}`,
        );
        break;
      }
      default:
        i++;
        break;
    }
  }
  return out.join('');
}

/**
 * Tile / Motif Repeat tool:
 * Selects a single repeating unit (cleanest non-empty quadrant or explicit source quadrant, or single isolated motif),
 * arrays & optionally mirrors it identically across cols × rows cells (preserving any spanning outer panel frame),
 * and welds shared seam/border vertices within weldToleranceMm (default 0.05 mm).
 */
export function applyTileRepeat(params: {
  config?: TileRepeatConfig;
  widthMm: number;
  heightMm: number;
  decimals: number;
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
}): {
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
  applied: boolean;
} {
  const cfg = params.config;
  if (!cfg || !cfg.enabled) {
    return {
      outerCircles: params.outerCircles,
      outerPaths: params.outerPaths,
      pocketCircles: params.pocketCircles,
      pocketPaths: params.pocketPaths,
      centerlinePaths: params.centerlinePaths,
      applied: false,
    };
  }

  const cols = Math.max(1, Math.min(8, Math.round(cfg.cols || 1)));
  const rows = Math.max(1, Math.min(8, Math.round(cfg.rows || 1)));
  if (cols === 1 && rows === 1) {
    return {
      outerCircles: params.outerCircles,
      outerPaths: params.outerPaths,
      pocketCircles: params.pocketCircles,
      pocketPaths: params.pocketPaths,
      centerlinePaths: params.centerlinePaths,
      applied: false,
    };
  }

  const weldTol = Math.max(0.005, cfg.weldToleranceMm ?? 0.05);
  const { widthMm, heightMm, decimals } = params;

  type FeatureCircle = { kind: 'circle'; bucket: 'outer' | 'pocket'; item: CncCircle; minX: number; minY: number; maxX: number; maxY: number; cx: number; cy: number; score: number };
  type FeaturePath = { kind: 'path'; bucket: 'outer' | 'pocket' | 'centerline'; item: CncPath; minX: number; minY: number; maxX: number; maxY: number; cx: number; cy: number; score: number };
  type AnyFeature = FeatureCircle | FeaturePath;

  const keptOuterCircles: CncCircle[] = [];
  const keptOuterPaths: CncPath[] = [];
  const candidateFeatures: AnyFeature[] = [];

  const isSpanningFrame = (minX: number, minY: number, maxX: number, maxY: number) =>
    maxX - minX >= widthMm * 0.72 && maxY - minY >= heightMm * 0.72;

  for (const c of params.outerCircles) {
    const minX = c.cx - c.r;
    const maxX = c.cx + c.r;
    const minY = c.cy - c.r;
    const maxY = c.cy + c.r;
    if (isSpanningFrame(minX, minY, maxX, maxY)) {
      keptOuterCircles.push(c);
    } else {
      candidateFeatures.push({
        kind: 'circle',
        bucket: 'outer',
        item: c,
        minX,
        minY,
        maxX,
        maxY,
        cx: c.cx,
        cy: c.cy,
        score: 100,
      });
    }
  }

  for (const p of params.outerPaths) {
    const st = measureSvgPathStats(p.d);
    if (!st) continue;
    if (isSpanningFrame(st.minX, st.minY, st.maxX, st.maxY)) {
      keptOuterPaths.push(p);
    } else {
      const area = (st.maxX - st.minX) * (st.maxY - st.minY);
      const smoothnessScore = st.hasBeziers ? 2.0 : 1.0;
      candidateFeatures.push({
        kind: 'path',
        bucket: 'outer',
        item: p,
        minX: st.minX,
        minY: st.minY,
        maxX: st.maxX,
        maxY: st.maxY,
        cx: st.cx,
        cy: st.cy,
        score: (area * smoothnessScore) / Math.max(4, st.cmdCount),
      });
    }
  }

  for (const c of params.pocketCircles) {
    candidateFeatures.push({
      kind: 'circle',
      bucket: 'pocket',
      item: c,
      minX: c.cx - c.r,
      minY: c.cy - c.r,
      maxX: c.cx + c.r,
      maxY: c.cy + c.r,
      cx: c.cx,
      cy: c.cy,
      score: 100,
    });
  }

  for (const p of params.pocketPaths) {
    const st = measureSvgPathStats(p.d);
    if (!st) continue;
    const area = (st.maxX - st.minX) * (st.maxY - st.minY);
    const smoothnessScore = st.hasBeziers ? 2.0 : 1.0;
    candidateFeatures.push({
      kind: 'path',
      bucket: 'pocket',
      item: p,
      minX: st.minX,
      minY: st.minY,
      maxX: st.maxX,
      maxY: st.maxY,
      cx: st.cx,
      cy: st.cy,
      score: (area * smoothnessScore) / Math.max(4, st.cmdCount),
    });
  }

  for (const p of params.centerlinePaths) {
    const st = measureSvgPathStats(p.d);
    if (!st) continue;
    candidateFeatures.push({
      kind: 'path',
      bucket: 'centerline',
      item: p,
      minX: st.minX,
      minY: st.minY,
      maxX: st.maxX,
      maxY: st.maxY,
      cx: st.cx,
      cy: st.cy,
      score: 50 / Math.max(2, st.cmdCount),
    });
  }

  if (candidateFeatures.length === 0) {
    return {
      outerCircles: params.outerCircles,
      outerPaths: params.outerPaths,
      pocketCircles: params.pocketCircles,
      pocketPaths: params.pocketPaths,
      centerlinePaths: params.centerlinePaths,
      applied: false,
    };
  }

  let domMinX = Infinity;
  let domMinY = Infinity;
  let domMaxX = -Infinity;
  let domMaxY = -Infinity;
  for (const f of candidateFeatures) {
    if (f.minX < domMinX) domMinX = f.minX;
    if (f.maxX > domMaxX) domMaxX = f.maxX;
    if (f.minY < domMinY) domMinY = f.minY;
    if (f.maxY > domMaxY) domMaxY = f.maxY;
  }

  let frameMinX = Infinity;
  let frameMaxX = -Infinity;
  let frameMinY = Infinity;
  let frameMaxY = -Infinity;
  for (const c of keptOuterCircles) {
    frameMinX = Math.min(frameMinX, c.cx - c.r);
    frameMaxX = Math.max(frameMaxX, c.cx + c.r);
    frameMinY = Math.min(frameMinY, c.cy - c.r);
    frameMaxY = Math.max(frameMaxY, c.cy + c.r);
  }
  for (const p of keptOuterPaths) {
    const st = measureSvgPathStats(p.d);
    if (!st) continue;
    frameMinX = Math.min(frameMinX, st.minX);
    frameMaxX = Math.max(frameMaxX, st.maxX);
    frameMinY = Math.min(frameMinY, st.minY);
    frameMaxY = Math.max(frameMaxY, st.maxY);
  }

  const hasSpanningFrame = keptOuterCircles.length > 0 || keptOuterPaths.length > 0;
  const domW = Math.max(1e-3, domMaxX - domMinX);
  const domH = Math.max(1e-3, domMaxY - domMinY);
  const frameMidX = Number.isFinite(frameMinX) ? (frameMinX + frameMaxX) * 0.5 : (domMinX + domMaxX) * 0.5;
  const frameMidY = Number.isFinite(frameMinY) ? (frameMinY + frameMaxY) * 0.5 : (domMinY + domMaxY) * 0.5;
  const domMidX =
    hasSpanningFrame && frameMidX > domMinX && frameMidX < domMaxX
      ? frameMidX
      : (domMinX + domMaxX) * 0.5;
  const domMidY =
    hasSpanningFrame && frameMidY > domMinY && frameMidY < domMaxY
      ? frameMidY
      : (domMinY + domMaxY) * 0.5;

  type QuadrantKey = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
  const quadrants: Record<QuadrantKey, AnyFeature[]> = {
    top_left: [],
    top_right: [],
    bottom_left: [],
    bottom_right: [],
  };

  for (const f of candidateFeatures) {
    const right = f.cx >= domMidX;
    const bottom = f.cy >= domMidY;
    const key: QuadrantKey =
      !right && !bottom
        ? 'top_left'
        : right && !bottom
          ? 'top_right'
          : !right && bottom
            ? 'bottom_left'
            : 'bottom_right';
    quadrants[key].push(f);
  }

  const populatedQuadrants = (Object.keys(quadrants) as QuadrantKey[]).filter(
    (k) => quadrants[k].length > 0,
  );

  // Determine whether the source image already holds repeated quadrants vs. a single master motif
  const isSingleMasterMotif =
    candidateFeatures.length === 1 ||
    populatedQuadrants.length <= 1 ||
    (!hasSpanningFrame && domW <= (widthMm / cols) * 1.15 && domH <= (heightMm / rows) * 1.15);

  let selectedFeatures: AnyFeature[];
  let srcX0: number;
  let srcY0: number;
  let srcX1: number;
  let srcY1: number;
  let targetX0: number;
  let targetY0: number;
  let targetW: number;
  let targetH: number;
  let normFlipX = false;
  let normFlipY = false;

  if (isSingleMasterMotif) {
    selectedFeatures = candidateFeatures;
    const padX = Math.max(0.5, domW * 0.08);
    const padY = Math.max(0.5, domH * 0.08);
    srcX0 = domMinX - padX;
    srcX1 = domMaxX + padX;
    srcY0 = domMinY - padY;
    srcY1 = domMaxY + padY;

    if (hasSpanningFrame) {
      targetX0 = Math.max(0, domMinX - padX * 0.5);
      targetY0 = Math.max(0, domMinY - padY * 0.5);
      targetW = Math.min(widthMm - targetX0, domW + padX);
      targetH = Math.min(heightMm - targetY0, domH + padY);
    } else {
      const marginX = widthMm * 0.04;
      const marginY = heightMm * 0.04;
      targetX0 = marginX;
      targetY0 = marginY;
      targetW = widthMm - marginX * 2;
      targetH = heightMm - marginY * 2;
    }
  } else {
    let chosenKey: QuadrantKey;
    if (cfg.sourceUnit !== 'auto_cleanest' && quadrants[cfg.sourceUnit].length > 0) {
      chosenKey = cfg.sourceUnit;
    } else {
      // Pick cleanest non-empty quadrant (highest geometry score & median-consistent feature count)
      const counts = populatedQuadrants.map((k) => quadrants[k].length).sort((a, b) => a - b);
      const medCount = counts[Math.floor(counts.length / 2)] || 1;
      let bestKey = populatedQuadrants[0];
      let bestScore = -Infinity;
      for (const k of populatedQuadrants) {
        const feats = quadrants[k];
        const avgQuality = feats.reduce((s, f) => s + f.score, 0) / feats.length;
        const countPenalty = Math.abs(feats.length - medCount) * 0.25;
        const totalScore = avgQuality - countPenalty;
        if (totalScore > bestScore) {
          bestScore = totalScore;
          bestKey = k;
        }
      }
      chosenKey = bestKey;
    }

    selectedFeatures = quadrants[chosenKey];
    const isRight = chosenKey === 'top_right' || chosenKey === 'bottom_right';
    const isBottom = chosenKey === 'bottom_left' || chosenKey === 'bottom_right';
    srcX0 = isRight ? domMidX : domMinX;
    srcX1 = isRight ? domMaxX : domMidX;
    srcY0 = isBottom ? domMidY : domMinY;
    srcY1 = isBottom ? domMaxY : domMidY;

    // Normalize mirrored quadrant orientation back into canonical top-left orientation
    // when mirrorAlternate is active so mirrored layouts match natural grid symmetry
    if (cfg.mirrorAlternate) {
      normFlipX = isRight;
      normFlipY = isBottom;
    }

    if (hasSpanningFrame) {
      const halfSpanX = Math.max(domMidX - domMinX, domMaxX - domMidX);
      const halfSpanY = Math.max(domMidY - domMinY, domMaxY - domMidY);
      targetX0 = domMidX - halfSpanX;
      targetY0 = domMidY - halfSpanY;
      targetW = halfSpanX * 2;
      targetH = halfSpanY * 2;
    } else {
      targetX0 = domMinX;
      targetY0 = domMinY;
      targetW = domW;
      targetH = domH;
    }
  }

  const srcW = Math.max(1e-3, srcX1 - srcX0);
  const srcH = Math.max(1e-3, srcY1 - srcY0);
  const cellW = targetW / cols;
  const cellH = targetH / rows;
  const scaleRx = cellW / srcW;
  const scaleRy = cellH / srcH;

  const outOuterCircles: CncCircle[] = [...keptOuterCircles];
  const outOuterPaths: CncPath[] = [...keptOuterPaths];
  const outPocketCircles: CncCircle[] = [];
  const outPocketPaths: CncPath[] = [];
  const outCenterlines: CncPath[] = [];

  const seenPaths = new Set<string>();
  const seenCircles = new Set<string>();

  const snapSeamCoord = (val: number, cellStart: number, cellEnd: number) => {
    if (Math.abs(val - cellStart) <= weldTol) return cellStart;
    if (Math.abs(val - cellEnd) <= weldTol) return cellEnd;
    return val;
  };

  for (let row = 0; row < rows; row++) {
    const cellY0 = targetY0 + row * cellH;
    const cellY1 = cellY0 + cellH;
    const rowFlipY = Boolean(cfg.mirrorAlternate) && row % 2 === 1;
    const flipY = normFlipY !== rowFlipY;

    for (let col = 0; col < cols; col++) {
      const cellX0 = targetX0 + col * cellW;
      const cellX1 = cellX0 + cellW;
      const colFlipX = Boolean(cfg.mirrorAlternate) && col % 2 === 1;
      const flipX = normFlipX !== colFlipX;
      const oddReflection = flipX !== flipY;

      const mapX = (x: number) => {
        const u = (x - srcX0) / srcW;
        const uAligned = flipX ? 1 - u : u;
        return snapSeamCoord(cellX0 + uAligned * cellW, cellX0, cellX1);
      };
      const mapY = (y: number) => {
        const v = (y - srcY0) / srcH;
        const vAligned = flipY ? 1 - v : v;
        return snapSeamCoord(cellY0 + vAligned * cellH, cellY0, cellY1);
      };

      for (const feat of selectedFeatures) {
        if (feat.kind === 'circle') {
          const cx = mapX(feat.item.cx);
          const cy = mapY(feat.item.cy);
          const r = feat.item.r * ((scaleRx + scaleRy) * 0.5);
          const key = `${feat.bucket}:${formatCoord(cx, decimals)}:${formatCoord(cy, decimals)}:${formatCoord(r, decimals)}`;
          if (seenCircles.has(key)) continue;
          seenCircles.add(key);
          const nextCircle: CncCircle = { ...feat.item, cx, cy, r };
          if (feat.bucket === 'outer') outOuterCircles.push(nextCircle);
          else outPocketCircles.push(nextCircle);
        } else {
          const mappedD = transformSvgPathD(
            feat.item.d,
            mapX,
            mapY,
            scaleRx,
            scaleRy,
            oddReflection,
            decimals,
          );
          if (!mappedD) continue;
          const key = `${feat.bucket}:${mappedD}`;
          if (seenPaths.has(key)) continue;
          seenPaths.add(key);
          const nextPath: CncPath = { ...feat.item, d: mappedD };
          if (feat.bucket === 'outer') outOuterPaths.push(nextPath);
          else if (feat.bucket === 'pocket') outPocketPaths.push(nextPath);
          else outCenterlines.push(nextPath);
        }
      }
    }
  }

  return {
    outerCircles: outOuterCircles,
    outerPaths: outOuterPaths,
    pocketCircles: outPocketCircles,
    pocketPaths: outPocketPaths,
    centerlinePaths: outCenterlines,
    applied: true,
  };
}

export interface PeriodicGridInfo {
  cols: number;
  rows: number;
  dxPx: number;
  dyPx: number;
  dxMm: number;
  dyMm: number;
  x0Px: number;
  y0Px: number;
  x1Px: number;
  y1Px: number;
}

function find1DPeriodPeak(profile: Float64Array, minLag: number): number | null {
  const n = profile.length;
  if (n < minLag * 2) return null;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += profile[i];
  mean /= n;

  const centered = new Float64Array(n);
  let varSum = 0;
  for (let i = 0; i < n; i++) {
    const d = profile[i] - mean;
    centered[i] = d;
    varSum += d * d;
  }
  if (varSum < 1e-6) return null;

  const maxLag = Math.floor(n / 2);
  const acf = new Float64Array(maxLag + 1);
  for (let lag = minLag; lag <= maxLag; lag++) {
    let num = 0;
    let denA = 0;
    let denB = 0;
    const limit = n - lag;
    for (let i = 0; i < limit; i++) {
      const a = centered[i];
      const b = centered[i + lag];
      num += a * b;
      denA += a * a;
      denB += b * b;
    }
    const den = Math.sqrt(denA * denB);
    acf[lag] = den > 1e-8 ? num / den : 0;
  }

  // Return the first strong periodic local peak > 0.65 (fundamental period, not harmonic)
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (acf[lag] > 0.65 && acf[lag] >= acf[lag - 1] && acf[lag] >= acf[lag + 1]) {
      let bestLag = lag;
      let bestVal = acf[lag];
      const lookEnd = Math.min(maxLag, lag + 3);
      for (let k = lag + 1; k <= lookEnd; k++) {
        if (acf[k] > bestVal) {
          bestVal = acf[k];
          bestLag = k;
        }
      }
      return bestLag;
    }
  }
  return null;
}

function buildSoftMask(mask: Uint8Array, width: number, height: number): Float32Array {
  const soft = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const rowM = y > 0 ? (y - 1) * width : row;
    const rowP = y + 1 < height ? (y + 1) * width : row;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (mask[idx] > 0) {
        soft[idx] = 1.0;
      } else {
        const xm = x > 0 ? x - 1 : x;
        const xp = x + 1 < width ? x + 1 : x;
        soft[idx] =
          mask[row + xm] > 0 || mask[row + xp] > 0 || mask[rowM + x] > 0 || mask[rowP + x] > 0
            ? 0.5
            : 0.0;
      }
    }
  }
  return soft;
}

function computeCellPairNccFast(
  softMask: Float32Array,
  width: number,
  height: number,
  ax0: number,
  ay0: number,
  bx0: number,
  by0: number,
  cw: number,
  ch: number,
): number {
  const stepX = cw > 140 ? 2 : 1;
  const stepY = ch > 140 ? 2 : 1;

  const evalShift = (sx: number, sy: number): number => {
    let sumA = 0;
    let sumB = 0;
    let sumAA = 0;
    let sumBB = 0;
    let sumAB = 0;
    let count = 0;
    for (let y = 0; y < ch; y += stepY) {
      const ay = ay0 + y;
      const by = by0 + y + sy;
      if (ay < 0 || ay >= height || by < 0 || by >= height) continue;
      const aRow = ay * width;
      const bRow = by * width;
      for (let x = 0; x < cw; x += stepX) {
        const ax = ax0 + x;
        const bx = bx0 + x + sx;
        if (ax < 0 || ax >= width || bx < 0 || bx >= width) continue;
        const a = softMask[aRow + ax];
        const b = softMask[bRow + bx];
        sumA += a;
        sumB += b;
        sumAA += a * a;
        sumBB += b * b;
        sumAB += a * b;
        count++;
      }
    }
    if (count < 16) return -1;
    const invN = 1 / count;
    const num = sumAB - sumA * sumB * invN;
    const denA = Math.max(0, sumAA - sumA * sumA * invN);
    const denB = Math.max(0, sumBB - sumB * sumB * invN);
    const den = Math.sqrt(denA * denB);
    return den > 1e-8 ? num / den : 0;
  };

  let bestNcc = evalShift(0, 0);
  if (bestNcc > 0.93) return bestNcc;

  for (let sy = -2; sy <= 2; sy++) {
    for (let sx = -2; sx <= 2; sx++) {
      if (sx === 0 && sy === 0) continue;
      const ncc = evalShift(sx, sy);
      if (ncc > bestNcc) bestNcc = ncc;
      if (bestNcc > 0.94) return bestNcc;
    }
  }
  return bestNcc;
}

const periodicGridCache = new WeakMap<
  Uint8Array,
  Array<{ width: number; height: number; scaleMm: number; result: PeriodicGridInfo | null }>
>();

/**
 * Detects 2D (>= 2x2) or 1D (>= 4x1 / 1x4) periodic repeating lattice grids on the
 * foreground binary mask via 1D interior projection autocorrelation + 2D cell NCC > 0.88.
 */
export function detectPeriodicGrid(
  binaryMask: Uint8Array,
  width: number,
  height: number,
  scaleMm: number,
): PeriodicGridInfo | null {
  const cachedList = periodicGridCache.get(binaryMask);
  if (cachedList) {
    for (const entry of cachedList) {
      if (
        entry.width === width &&
        entry.height === height &&
        Math.abs(entry.scaleMm - scaleMm) < 1e-6
      ) {
        return entry.result;
      }
    }
  }

  const saveCache = (result: PeriodicGridInfo | null): PeriodicGridInfo | null => {
    const list = periodicGridCache.get(binaryMask) ?? [];
    list.push({ width, height, scaleMm, result });
    periodicGridCache.set(binaryMask, list);
    return result;
  };

  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  const bboxStep = width * height > 300_000 ? 2 : 1;
  for (let y = 0; y < height; y += bboxStep) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += bboxStep) {
      if (binaryMask[rowOff + x] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (bboxStep > 1 && maxX >= minX) {
    minX = Math.max(0, minX - bboxStep);
    maxX = Math.min(width - 1, maxX + bboxStep);
    minY = Math.max(0, minY - bboxStep);
    maxY = Math.min(height - 1, maxY + bboxStep);
    for (let y = minY; y <= Math.min(height - 1, minY + bboxStep * 2); y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        if (binaryMask[rowOff + x] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
        }
      }
    }
    for (let y = Math.max(0, maxY - bboxStep * 2); y <= maxY; y++) {
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        if (binaryMask[rowOff + x] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
    }
  }

  const spanW = maxX - minX + 1;
  const spanH = maxY - minY + 1;
  if (spanW < 40 || spanH < 40) return saveCache(null);

  // Downsample large bounding boxes into a compact <= 420px grid via max-pooling so 1px strokes stay intact
  const ds = Math.max(1, Math.ceil(Math.max(spanW, spanH) / 420));
  const workW = Math.max(1, Math.ceil(spanW / ds));
  const workH = Math.max(1, Math.ceil(spanH / ds));
  const workMask = new Uint8Array(workW * workH);

  if (ds === 1) {
    for (let wy = 0; wy < workH; wy++) {
      const srcOff = (minY + wy) * width + minX;
      const dstOff = wy * workW;
      workMask.set(binaryMask.subarray(srcOff, srcOff + workW), dstOff);
    }
  } else {
    for (let wy = 0; wy < workH; wy++) {
      const sy0 = minY + wy * ds;
      const sy1 = Math.min(maxY, sy0 + ds - 1);
      const dstOff = wy * workW;
      for (let wx = 0; wx < workW; wx++) {
        const sx0 = minX + wx * ds;
        const sx1 = Math.min(maxX, sx0 + ds - 1);
        let hit = 0;
        for (let sy = sy0; sy <= sy1 && !hit; sy++) {
          const rowOff = sy * width;
          for (let sx = sx0; sx <= sx1; sx++) {
            if (binaryMask[rowOff + sx] > 0) {
              hit = 1;
              break;
            }
          }
        }
        workMask[dstOff + wx] = hit;
      }
    }
  }

  const computeColBandPeak = (yFrac0: number, yFrac1: number, minPeriod: number): number | null => {
    const y0 = Math.round((workH - 1) * yFrac0);
    const y1 = Math.round((workH - 1) * yFrac1);
    const bh = Math.max(1, y1 - y0 + 1);
    const proj = new Float64Array(workW);
    for (let y = y0; y <= y1; y++) {
      const rowOff = y * workW;
      for (let x = 0; x < workW; x++) {
        if (workMask[rowOff + x] > 0) proj[x]++;
      }
    }
    const invBh = 1 / bh;
    for (let x = 0; x < workW; x++) proj[x] *= invBh;
    return find1DPeriodPeak(proj, minPeriod);
  };

  const computeRowBandPeak = (xFrac0: number, xFrac1: number, minPeriod: number): number | null => {
    const x0 = Math.round((workW - 1) * xFrac0);
    const x1 = Math.round((workW - 1) * xFrac1);
    const bw = Math.max(1, x1 - x0 + 1);
    const proj = new Float64Array(workH);
    const invBw = 1 / bw;
    for (let y = 0; y < workH; y++) {
      let sum = 0;
      const rowOff = y * workW;
      for (let x = x0; x <= x1; x++) {
        if (workMask[rowOff + x] > 0) sum++;
      }
      proj[y] = sum * invBw;
    }
    return find1DPeriodPeak(proj, minPeriod);
  };

  const bandY0 = Math.round((workH - 1) * 0.08);
  const bandY1 = (workH - 1) - Math.round((workH - 1) * 0.08);
  const bandX0 = Math.round((workW - 1) * 0.08);
  const bandX1 = (workW - 1) - Math.round((workW - 1) * 0.08);
  const bandH = Math.max(1, bandY1 - bandY0 + 1);
  const bandW = Math.max(1, bandX1 - bandX0 + 1);

  const minPeriodFull = Math.max(12, Math.round(4.0 / Math.max(1e-5, scaleMm)));
  const minPeriodWork = Math.max(5, Math.round(minPeriodFull / ds));
  const dxWork =
    computeColBandPeak(0.08, 0.92, minPeriodWork) ??
    computeColBandPeak(0.15, 0.25, minPeriodWork) ??
    computeColBandPeak(0.75, 0.85, minPeriodWork);
  const dyWork =
    computeRowBandPeak(0.08, 0.92, minPeriodWork) ??
    computeRowBandPeak(0.15, 0.25, minPeriodWork) ??
    computeRowBandPeak(0.75, 0.85, minPeriodWork);

  let dxPx: number | null = dxWork !== null ? dxWork * ds : null;
  let dyPx: number | null = dyWork !== null ? dyWork * ds : null;

  let cols = 1;
  let rows = 1;
  let softWorkMask: Float32Array | null = null;
  const getSoft = () => {
    if (!softWorkMask) softWorkMask = buildSoftMask(workMask, workW, workH);
    return softWorkMask;
  };

  const samplePairIndices = (kStart: number, kEnd: number): number[] => {
    const count = kEnd - kStart;
    if (count <= 5) {
      const arr: number[] = [];
      for (let k = kStart; k < kEnd; k++) arr.push(k);
      return arr;
    }
    const chosen = new Set<number>();
    for (let s = 0; s < 5; s++) {
      chosen.add(kStart + Math.floor((s * (count - 1)) / 4));
    }
    return Array.from(chosen);
  };

  if (dxWork !== null && dxPx !== null) {
    const estCols = Math.max(1, Math.round(workW / dxWork));
    if (estCols >= 2) {
      const cw = Math.max(6, dxWork);
      const cellX0 = Math.round((workW - estCols * dxWork) * 0.5);
      const kStart = estCols >= 4 ? 1 : 0;
      const kEnd = estCols >= 4 ? estCols - 2 : estCols - 1;
      const ks = samplePairIndices(kStart, kEnd);
      const soft = getSoft();
      const nccs: number[] = [];
      for (const k of ks) {
        const ax = cellX0 + Math.round(k * dxWork);
        const bx = cellX0 + Math.round((k + 1) * dxWork);
        nccs.push(computeCellPairNccFast(soft, workW, workH, ax, bandY0, bx, bandY0, cw, bandH));
      }
      nccs.sort((a, b) => a - b);
      const medNcc = nccs[Math.floor(nccs.length / 2)] ?? 0;
      if (medNcc > 0.88) {
        cols = estCols;
        const refinedDx = spanW / cols;
        if (Math.abs(refinedDx - dxPx) <= Math.max(4 * ds, dxPx * 0.06)) {
          dxPx = refinedDx;
        }
      } else {
        dxPx = null;
      }
    } else {
      dxPx = null;
    }
  }

  if (dyWork !== null && dyPx !== null) {
    const estRows = Math.max(1, Math.round(workH / dyWork));
    if (estRows >= 2) {
      const ch = Math.max(6, dyWork);
      const cellY0 = Math.round((workH - estRows * dyWork) * 0.5);
      const kStart = estRows >= 4 ? 1 : 0;
      const kEnd = estRows >= 4 ? estRows - 2 : estRows - 1;
      const ks = samplePairIndices(kStart, kEnd);
      const soft = getSoft();
      const nccs: number[] = [];
      for (const k of ks) {
        const ay = cellY0 + Math.round(k * dyWork);
        const by = cellY0 + Math.round((k + 1) * dyWork);
        nccs.push(computeCellPairNccFast(soft, workW, workH, bandX0, ay, bandX0, by, bandW, ch));
      }
      nccs.sort((a, b) => a - b);
      const medNcc = nccs[Math.floor(nccs.length / 2)] ?? 0;
      if (medNcc > 0.88) {
        rows = estRows;
        const refinedDy = spanH / rows;
        if (Math.abs(refinedDy - dyPx) <= Math.max(4 * ds, dyPx * 0.06)) {
          dyPx = refinedDy;
        }
      } else {
        dyPx = null;
      }
    } else {
      dyPx = null;
    }
  }

  const valid2D = cols >= 2 && rows >= 2;
  const valid1DH = cols >= 4 && rows === 1;
  const valid1DV = rows >= 4 && cols === 1;
  if (!valid2D && !valid1DH && !valid1DV) return saveCache(null);

  const finalDx = dxPx ?? spanW;
  const finalDy = dyPx ?? spanH;
  return saveCache({
    cols,
    rows,
    dxPx: finalDx,
    dyPx: finalDy,
    dxMm: finalDx * scaleMm,
    dyMm: finalDy * scaleMm,
    x0Px: minX,
    y0Px: minY,
    x1Px: maxX,
    y1Px: maxY,
  });
}

function medianNumber(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function alignPolygonVerticesToRef(
  pts: Point[],
  ref: Point[],
  shiftX: number,
  shiftY: number,
): { aligned: Point[]; maxErr: number } {
  const n = ref.length;
  let bestErr = Infinity;
  let bestSeq: Point[] = [];
  for (const rev of [false, true]) {
    const seq = rev ? [...pts].reverse() : pts;
    for (let rot = 0; rot < n; rot++) {
      let maxD = 0;
      const cand: Point[] = [];
      for (let v = 0; v < n; v++) {
        const p = seq[(v + rot) % n];
        const sx = p.x - shiftX;
        const sy = p.y - shiftY;
        cand.push({ x: sx, y: sy });
        const d = Math.hypot(sx - ref[v].x, sy - ref[v].y);
        if (d > maxD) maxD = d;
        if (maxD >= bestErr) break;
      }
      if (maxD < bestErr) {
        bestErr = maxD;
        bestSeq = cand;
      }
    }
  }
  return { aligned: bestSeq, maxErr: bestErr };
}

/**
 * Groups repeating pocket polygons & circles across a detected periodic grid
 * into canonical motif families and snaps every member to the median template.
 */
export function snapPeriodicGridPolygons(
  grid: PeriodicGridInfo,
  pocketPolys: Point[][],
  pocketCircles: CncCircle[],
): { pocketPolys: Point[][]; pocketCircles: CncCircle[] } {
  const periodRef = Math.min(
    grid.cols > 1 ? grid.dxPx : Infinity,
    grid.rows > 1 ? grid.dyPx : Infinity,
  );
  const posTol = Math.max(3.5, 0.12 * (Number.isFinite(periodRef) ? periodRef : grid.dxPx));
  const sizeTol = Math.max(4.0, 0.15 * (Number.isFinite(periodRef) ? periodRef : grid.dxPx));
  const minFamilySize = Math.max(2, Math.floor(Math.max(grid.cols, grid.rows) * 0.5));

  interface PolyFeat {
    idx: number;
    pts: Point[];
    n: number;
    cx: number;
    cy: number;
    w: number;
    h: number;
    windingSign: number;
  }

  const feats: PolyFeat[] = pocketPolys.map((pts, idx) => {
    let sx = 0;
    let sy = 0;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      sx += p.x;
      sy += p.y;
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const n = Math.max(1, pts.length);
    return {
      idx,
      pts,
      n: pts.length,
      cx: sx / n,
      cy: sy / n,
      w: maxX - minX,
      h: maxY - minY,
      windingSign: signedPolygonArea(pts),
    };
  });

  const outPolys = pocketPolys.map((pts) => pts.map((p) => ({ x: p.x, y: p.y })));
  const used = new Array<boolean>(feats.length).fill(false);

  for (let i = 0; i < feats.length; i++) {
    if (used[i] || feats[i].n < 3 || feats[i].n > 24) continue;
    const seed = feats[i];
    const members: Array<{ feat: PolyFeat; kx: number; ky: number; aligned: Point[] }> = [
      { feat: seed, kx: 0, ky: 0, aligned: seed.pts.map((p) => ({ x: p.x, y: p.y })) },
    ];

    for (let j = i + 1; j < feats.length; j++) {
      if (used[j]) continue;
      const cand = feats[j];
      if (cand.n !== seed.n) continue;
      if (Math.abs(cand.w - seed.w) > sizeTol || Math.abs(cand.h - seed.h) > sizeTol) continue;

      const kx = grid.cols > 1 ? Math.round((cand.cx - seed.cx) / grid.dxPx) : 0;
      const ky = grid.rows > 1 ? Math.round((cand.cy - seed.cy) / grid.dyPx) : 0;
      if (kx === 0 && ky === 0) continue;
      if (Math.abs(kx) >= grid.cols || Math.abs(ky) >= grid.rows) continue;

      const shiftX = kx * grid.dxPx;
      const shiftY = ky * grid.dyPx;
      if (Math.hypot(cand.cx - seed.cx - shiftX, cand.cy - seed.cy - shiftY) > posTol) continue;

      const alignedRes = alignPolygonVerticesToRef(cand.pts, seed.pts, shiftX, shiftY);
      if (alignedRes.maxErr <= posTol) {
        members.push({ feat: cand, kx, ky, aligned: alignedRes.aligned });
      }
    }

    if (members.length < minFamilySize) continue;
    for (const m of members) used[m.feat.idx] = true;

    const canonical: Point[] = [];
    for (let v = 0; v < seed.n; v++) {
      canonical.push({
        x: medianNumber(members.map((m) => m.aligned[v].x)),
        y: medianNumber(members.map((m) => m.aligned[v].y)),
      });
    }

    for (const m of members) {
      const shiftX = m.kx * grid.dxPx;
      const shiftY = m.ky * grid.dyPx;
      let snapped = canonical.map((p) => ({ x: p.x + shiftX, y: p.y + shiftY }));
      if (Math.abs(m.feat.windingSign) > 1e-6) {
        snapped = ensureWindingOrder(snapped, m.feat.windingSign < 0 ? 'ccw' : 'cw');
      }
      outPolys[m.feat.idx] = snapped;
    }
  }

  // Also snap repeating pocket circles on detected grids
  const outCircles = pocketCircles.map((c) => ({ ...c }));
  const usedCircles = new Array<boolean>(outCircles.length).fill(false);
  const posTolMm = posTol * (grid.dxMm / Math.max(1e-5, grid.dxPx));

  for (let i = 0; i < outCircles.length; i++) {
    if (usedCircles[i]) continue;
    const seed = outCircles[i];
    const rTol = Math.max(0.25, 0.1 * seed.r);
    const members: Array<{ idx: number; kx: number; ky: number }> = [{ idx: i, kx: 0, ky: 0 }];

    for (let j = i + 1; j < outCircles.length; j++) {
      if (usedCircles[j]) continue;
      const cand = outCircles[j];
      if (Math.abs(cand.r - seed.r) > rTol) continue;
      const kx = grid.cols > 1 ? Math.round((cand.cx - seed.cx) / grid.dxMm) : 0;
      const ky = grid.rows > 1 ? Math.round((cand.cy - seed.cy) / grid.dyMm) : 0;
      if (kx === 0 && ky === 0) continue;
      if (Math.abs(kx) >= grid.cols || Math.abs(ky) >= grid.rows) continue;
      const shiftX = kx * grid.dxMm;
      const shiftY = ky * grid.dyMm;
      if (Math.hypot(cand.cx - seed.cx - shiftX, cand.cy - seed.cy - shiftY) <= posTolMm) {
        members.push({ idx: j, kx, ky });
      }
    }

    if (members.length < minFamilySize) continue;
    for (const m of members) usedCircles[m.idx] = true;
    const medCx = medianNumber(members.map((m) => outCircles[m.idx].cx - m.kx * grid.dxMm));
    const medCy = medianNumber(members.map((m) => outCircles[m.idx].cy - m.ky * grid.dyMm));
    const medR = medianNumber(members.map((m) => outCircles[m.idx].r));
    for (const m of members) {
      outCircles[m.idx] = {
        ...outCircles[m.idx],
        cx: medCx + m.kx * grid.dxMm,
        cy: medCy + m.ky * grid.dyMm,
        r: medR,
      };
    }
  }

  return { pocketPolys: outPolys, pocketCircles: outCircles };
}

/**
 * Sharp-Apex Intersection Snap (Defect D):
 * When two adjacent vertices are < 0.4 mm (< 2.5 px) apart and their flanking edges
 * form a sharp interior angle (< 110 deg), extend both flanking lines to their
 * mathematical intersection and replace both nodes with that single apex vertex.
 */
export function snapSharpApexIntersections(
  pts: Point[],
  closed: boolean,
  scaleMm: number,
  upscaleFactor = 1.0,
  maxDistMm = APEX_MERGE_DIST_MM,
  maxAngleDeg = APEX_MAX_ANGLE_DEG,
): Point[] {
  if (pts.length < 4) return pts;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));
  const maxGapPx = Math.max(3.5 * upscaleFactor, maxDistMm / Math.max(1e-5, scaleMm));

  const intersect = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
    const d1x = a2.x - a1.x;
    const d1y = a2.y - a1.y;
    const d2x = b2.x - b1.x;
    const d2y = b2.y - b1.y;
    const det = d1x * d2y - d1y * d2x;
    if (Math.abs(det) < 1e-6) return null;
    const t = ((b1.x - a1.x) * d2y - (b1.y - a1.y) * d2x) / det;
    return { x: a1.x + t * d1x, y: a1.y + t * d1y };
  };

  let changed = true;
  while (changed && out.length >= 4) {
    changed = false;
    const n = out.length;
    const startI = closed ? 0 : 1;
    const endI = closed ? n : n - 2;
    for (let i = startI; i < endI; i++) {
      const iPrev = (i - 1 + n) % n;
      const iNext = (i + 1) % n;
      const iNext2 = (i + 2) % n;
      if (!closed && (iPrev < 0 || iNext2 >= n)) continue;

      const pPrev = out[iPrev];
      const p0 = out[i];
      const p1 = out[iNext];
      const pNext2 = out[iNext2];
      const edgeLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);

      const v1x = p0.x - pPrev.x;
      const v1y = p0.y - pPrev.y;
      const v2x = pNext2.x - p1.x;
      const v2y = pNext2.y - p1.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (edgeLen <= maxGapPx && l1 >= Math.max(2.5, edgeLen * 1.35) && l2 >= Math.max(2.5, edgeLen * 1.35)) {
        const cosInt = Math.max(-1, Math.min(1, (v1x * -v2x + v1y * -v2y) / (l1 * l2)));
        const interiorDeg = (Math.acos(cosInt) * 180) / Math.PI;
        if (interiorDeg < maxAngleDeg && interiorDeg >= 3.0) {
          const inter = intersect(pPrev, p0, p1, pNext2);
          if (inter) {
            const midX = 0.5 * (p0.x + p1.x);
            const midY = 0.5 * (p0.y + p1.y);
            const maxReach = Math.max(maxGapPx * 3.5, 7.0 * upscaleFactor);
            if (
              Math.hypot(inter.x - midX, inter.y - midY) <= maxReach &&
              (inter.x - pPrev.x) * v1x + (inter.y - pPrev.y) * v1y > 0 &&
              (pNext2.x - inter.x) * v2x + (pNext2.y - inter.y) * v2y > 0
            ) {
              out[i] = inter;
              out.splice(iNext, 1);
              changed = true;
              break;
            }
          }
        }
      }

      // Also collapse 2-segment rounded/clipped apex stubs between two flanking walls
      if (out.length >= 5 && (closed || iNext2 + 1 < n)) {
        const iNext3 = (i + 3) % n;
        const pNext3 = out[iNext3];
        const v3x = pNext3.x - pNext2.x;
        const v3y = pNext3.y - pNext2.y;
        const l3 = Math.hypot(v3x, v3y);
        const span2 = Math.hypot(pNext2.x - p0.x, pNext2.y - p0.y);
        const step2 = Math.hypot(pNext2.x - p1.x, pNext2.y - p1.y);
        if (
          span2 <= maxGapPx * 1.65 &&
          edgeLen <= maxGapPx &&
          step2 <= maxGapPx &&
          l1 >= Math.max(3.5, span2 * 1.4) &&
          l3 >= Math.max(3.5, span2 * 1.4)
        ) {
          const cosInt = Math.max(-1, Math.min(1, (v1x * -v3x + v1y * -v3y) / (l1 * l3)));
          const interiorDeg = (Math.acos(cosInt) * 180) / Math.PI;
          if (interiorDeg < maxAngleDeg && interiorDeg >= 3.0) {
            const inter = intersect(pPrev, p0, pNext2, pNext3);
            if (inter) {
              const midX = 0.5 * (p0.x + pNext2.x);
              const midY = 0.5 * (p0.y + pNext2.y);
              const maxReach = Math.max(maxGapPx * 4.0, 8.0 * upscaleFactor);
              if (
                Math.hypot(inter.x - midX, inter.y - midY) <= maxReach &&
                (inter.x - pPrev.x) * v1x + (inter.y - pPrev.y) * v1y > 0 &&
                (pNext3.x - inter.x) * v3x + (pNext3.y - inter.y) * v3y > 0
              ) {
                out[i] = inter;
                const toRemove = [iNext, iNext2].sort((a, b) => b - a);
                for (const idx of toRemove) out.splice(idx, 1);
                changed = true;
                break;
              }
            }
          }
        }
      }
    }
  }
  return out;
}

/**
 * Thin-Dash Collapse (Defect B):
 * Detects small closed loops with aspect ratio > 3.5 and thickness < 1.2 mm
 * and collapses them along their principal PCA axis into 2-point open segments.
 */
export function collapseThinDashLoops(
  closedLoops: Array<{ points: Point[]; area: number }>,
  scaleMm: number,
  maxThicknessMm = DASH_MAX_THICKNESS_MM,
  minAspectRatio = DASH_ASPECT_RATIO_THRESHOLD,
  maxLenMm = 22.0,
): { remainingLoops: Array<{ points: Point[]; area: number }>; collapsedDashes: Point[][] } {
  const remainingLoops: Array<{ points: Point[]; area: number }> = [];
  const collapsedDashes: Point[][] = [];

  for (const item of closedLoops) {
    const pts = item.points;
    const n = pts.length;
    if (n < 4) {
      remainingLoops.push(item);
      continue;
    }
    let mx = 0;
    let my = 0;
    for (const p of pts) {
      mx += p.x;
      my += p.y;
    }
    mx /= n;
    my /= n;

    let cxx = 0;
    let cyy = 0;
    let cxy = 0;
    for (const p of pts) {
      const dx = p.x - mx;
      const dy = p.y - my;
      cxx += dx * dx;
      cyy += dy * dy;
      cxy += dx * dy;
    }
    cxx /= n;
    cyy /= n;
    cxy /= n;

    const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    let ux = Math.cos(angle);
    let uy = Math.sin(angle);
    let vx = -uy;
    let vy = ux;

    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of pts) {
      const u = (p.x - mx) * ux + (p.y - my) * uy;
      const v = (p.x - mx) * vx + (p.y - my) * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    let lenPx = maxU - minU;
    let thickPx = maxV - minV;
    if (thickPx > lenPx) {
      const tu = ux;
      const tv = uy;
      ux = vx;
      uy = vy;
      vx = -tu;
      vy = tv;
      const tmpMin = minU;
      const tmpMax = maxU;
      minU = minV;
      maxU = maxV;
      minV = tmpMin;
      maxV = tmpMax;
      const tmpLen = lenPx;
      lenPx = thickPx;
      thickPx = tmpLen;
    }

    const lenMm = lenPx * scaleMm;
    const thickMm = thickPx * scaleMm;
    const aspect = lenPx / Math.max(1e-4, thickPx);
    const obbArea = Math.max(1e-4, lenPx * Math.max(1, thickPx));
    const fillRatio = item.area / obbArea;

    if (
      thickMm < maxThicknessMm &&
      aspect > minAspectRatio &&
      lenMm <= maxLenMm &&
      fillRatio >= 0.35
    ) {
      const midV = 0.5 * (minV + maxV);
      const p0: Point = { x: mx + minU * ux + midV * vx, y: my + minU * uy + midV * vy };
      const p1: Point = { x: mx + maxU * ux + midV * vx, y: my + maxU * uy + midV * vy };
      collapsedDashes.push([p0, p1]);
    } else {
      remainingLoops.push(item);
    }
  }

  return { remainingLoops, collapsedDashes };
}

/**
 * Merge parallel stroke paths closer than 1.5 * estimatedStrokeWidthPx into one centerline (Defect A).
 */
export function mergeParallelStrokePaths(
  chains: Point[][],
  estimatedStrokeWidthPx: number,
  closed = false,
): Point[][] {
  if (chains.length < 2 || estimatedStrokeWidthPx <= 0) return chains;
  const maxGapPx = Math.max(2.5, 1.5 * estimatedStrokeWidthPx);
  const used = new Array<boolean>(chains.length).fill(false);
  const merged: Point[][] = [];

  const chainLen = (pts: Point[]): number => {
    let total = 0;
    const lim = closed ? pts.length : pts.length - 1;
    for (let i = 0; i < lim; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      total += Math.hypot(b.x - a.x, b.y - a.y);
    }
    return total;
  };

  const getBbox = (pts: Point[]) => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX, maxX, minY, maxY };
  };

  const closestOnChain = (p: Point, target: Point[]): { dist: number; pt: Point } => {
    let bestD = Infinity;
    let bestPt = target[0];
    const m = target.length;
    const lim = closed ? m : Math.max(0, m - 1);
    for (let k = 0; k < lim; k++) {
      const a = target[k];
      const b = target[(k + 1) % m];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      let cand = a;
      if (lenSq >= 1e-8) {
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
        cand = { x: a.x + t * dx, y: a.y + t * dy };
      }
      const d = Math.hypot(p.x - cand.x, p.y - cand.y);
      if (d < bestD) {
        bestD = d;
        bestPt = cand;
      }
    }
    return { dist: bestD, pt: bestPt };
  };

  const order = chains.map((_, i) => i).sort((a, b) => chainLen(chains[b]) - chainLen(chains[a]));

  for (const idx of order) {
    if (used[idx]) continue;
    const base = chains[idx];
    used[idx] = true;
    if (base.length < 2) {
      merged.push(base);
      continue;
    }
    const b0 = getBbox(base);
    const baseLen = chainLen(base);
    const u0x = base[base.length - 1].x - base[0].x;
    const u0y = base[base.length - 1].y - base[0].y;
    const l0 = Math.hypot(u0x, u0y) || 1;

    const partners: Point[][] = [];
    for (const j of order) {
      if (used[j]) continue;
      const cand = chains[j];
      if (cand.length < 2) continue;
      const candLen = chainLen(cand);
      if (candLen > baseLen * 1.35 || candLen < baseLen * 0.45) continue;
      const b1 = getBbox(cand);
      if (
        b1.maxX + maxGapPx < b0.minX ||
        b0.maxX + maxGapPx < b1.minX ||
        b1.maxY + maxGapPx < b0.minY ||
        b0.maxY + maxGapPx < b1.minY
      ) {
        continue;
      }
      if (!closed) {
        const u1x = cand[cand.length - 1].x - cand[0].x;
        const u1y = cand[cand.length - 1].y - cand[0].y;
        const l1 = Math.hypot(u1x, u1y) || 1;
        if (Math.abs((u0x * u1x + u0y * u1y) / (l0 * l1)) < 0.85) continue;
      }
      const step = Math.max(1, Math.floor(cand.length / 16));
      let closeCnt = 0;
      let totalCnt = 0;
      let sumD = 0;
      for (let k = 0; k < cand.length; k += step) {
        const d = closestOnChain(cand[k], base).dist;
        if (d <= maxGapPx) closeCnt++;
        sumD += d;
        totalCnt++;
      }
      if (totalCnt === 0) continue;
      const meanD = sumD / totalCnt;
      if (closeCnt / totalCnt >= 0.7 && meanD >= 0.05 && meanD <= maxGapPx) {
        used[j] = true;
        partners.push(cand);
      }
    }

    if (partners.length === 0) {
      merged.push(base);
    } else {
      merged.push(
        base.map((p) => {
          let sx = p.x;
          let sy = p.y;
          let cnt = 1;
          for (const pr of partners) {
            const hit = closestOnChain(p, pr);
            if (hit.dist <= maxGapPx) {
              sx += hit.pt.x;
              sy += hit.pt.y;
              cnt++;
            }
          }
          return { x: sx / cnt, y: sy / cnt };
        }),
      );
    }
  }

  return merged;
}

/**
 * Line-Art vs. Fill Classifier (Defect A):
 * Uses perimeter^2 / area and EDT stroke-width estimation to flag stroke/line-art inputs.
 */
export function classifyLineArtVsFill(
  binaryMask: Uint8Array,
  edt: Float32Array,
  width: number,
  height: number,
  scaleMm = 1.0,
  resolvedMode?: ResolvedMode,
  isMultiColor = false,
): {
  isLineArt: boolean;
  kind: 'line_art' | 'fill';
  perimeterAreaRatio: number;
  estimatedStrokeWidthPx: number;
  estimatedStrokeWidthMm: number;
  maxEdtRatio: number;
} {
  let fgArea = 0;
  let perimEdges = 0;
  let maxEdt = 0;
  const ridgeVals: number[] = [];
  const fgEdts: number[] = [];

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (binaryMask[idx] === 0) continue;
      fgArea++;
      const e = edt[idx];
      if (e > maxEdt) maxEdt = e;
      fgEdts.push(e);

      if (x === 0 || binaryMask[idx - 1] === 0) perimEdges++;
      if (x + 1 >= width || binaryMask[idx + 1] === 0) perimEdges++;
      if (y === 0 || binaryMask[idx - width] === 0) perimEdges++;
      if (y + 1 >= height || binaryMask[idx + width] === 0) perimEdges++;

      if (x > 0 && x + 1 < width && y > 0 && y + 1 < height) {
        const vPeak =
          (e > edt[idx - width] && e >= edt[idx + width]) ||
          (e >= edt[idx - width] && e > edt[idx + width]);
        const hPeak =
          (e > edt[idx - 1] && e >= edt[idx + 1]) ||
          (e >= edt[idx - 1] && e > edt[idx + 1]);
        if (vPeak || hPeak) ridgeVals.push(e);
      }
    }
  }

  if (fgArea === 0) {
    return {
      isLineArt: false,
      kind: 'fill',
      perimeterAreaRatio: 0,
      estimatedStrokeWidthPx: 0,
      estimatedStrokeWidthMm: 0,
      maxEdtRatio: 0,
    };
  }

  const samples = ridgeVals.length >= 6 ? ridgeVals : fgEdts;
  samples.sort((a, b) => a - b);
  const strokePx = samples.length > 0 ? samples[Math.floor(samples.length / 2)] * 2 : 1;
  const minDim = Math.max(1, Math.min(width, height));
  const perimAreaRatio = (perimEdges * perimEdges) / Math.max(1, fgArea);
  const maxEdtRatio = maxEdt / minDim;
  const strokeRatio = strokePx / minDim;

  const isLineArt =
    !isMultiColor &&
    perimAreaRatio >= LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD &&
    (resolvedMode === 'cad_centerline' || (strokeRatio <= 0.055 && maxEdtRatio <= 0.038));

  return {
    isLineArt,
    kind: isLineArt ? 'line_art' : 'fill',
    perimeterAreaRatio: Number(perimAreaRatio.toFixed(3)),
    estimatedStrokeWidthPx: Number(strokePx.toFixed(3)),
    estimatedStrokeWidthMm: Number((strokePx * scaleMm).toFixed(3)),
    maxEdtRatio: Number(maxEdtRatio.toFixed(4)),
  };
}

export interface ContainmentLoopInput {
  pts: Point[];
  area: number;
  isOuter: boolean;
  parentIdx: number;
}

export interface HollowStrokeDetectionResult {
  isHollowOutlined: boolean;
  hollowOuterIndices: number[];
  suppressedIndices: Set<number>;
  collapsedMidlines: Map<number, Point[]>;
  meanWallOffsetMm: number;
}

function measureClosestLoopDist(
  pts: Point[],
  targets: Point[][],
  sampleCount = 48,
): { meanPx: number; stdPx: number; maxPx: number } {
  if (pts.length === 0 || targets.length === 0) {
    return { meanPx: Infinity, stdPx: Infinity, maxPx: Infinity };
  }
  const step = Math.max(1, Math.floor(pts.length / sampleCount));
  const dists: number[] = [];
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    let best = Infinity;
    for (const target of targets) {
      for (let k = 0; k < target.length; k++) {
        const a = target[k];
        const b = target[(k + 1) % target.length];
        const dSq = pointToSegmentDistSqLocal(p, a, b);
        if (dSq < best) best = dSq;
      }
    }
    dists.push(Math.sqrt(best));
  }
  if (dists.length === 0) return { meanPx: Infinity, stdPx: Infinity, maxPx: Infinity };
  const meanPx = dists.reduce((s, v) => s + v, 0) / dists.length;
  const variance = dists.reduce((s, v) => s + (v - meanPx) * (v - meanPx), 0) / dists.length;
  const maxPx = dists.reduce((m, v) => (v > m ? v : m), 0);
  return { meanPx, stdPx: Math.sqrt(variance), maxPx };
}

function pointToSegmentDistSqLocal(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return (p.x - a.x) * (p.x - a.x) + (p.y - a.y) * (p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return (p.x - px) * (p.x - px) + (p.y - py) * (p.y - py);
}

function closestPointOnTargetsLocal(p: Point, targets: Point[][]): Point {
  let bestDSq = Infinity;
  let bestPt = p;
  for (const target of targets) {
    for (let k = 0; k < target.length; k++) {
      const a = target[k];
      const b = target[(k + 1) % target.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const lenSq = dx * dx + dy * dy;
      let cand = a;
      if (lenSq >= 1e-8) {
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
        cand = { x: a.x + t * dx, y: a.y + t * dy };
      }
      const dSq = (p.x - cand.x) * (p.x - cand.x) + (p.y - cand.y) * (p.y - cand.y);
      if (dSq < bestDSq) {
        bestDSq = dSq;
        bestPt = cand;
      }
    }
  }
  return bestPt;
}

function loopCircularityLocal(pts: Point[], area: number): number {
  if (pts.length < 3 || area <= 0) return 0;
  let perim = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return perim > 1e-6 ? Math.min(1, (4 * Math.PI * area) / (perim * perim)) : 0;
}

/**
 * Hollow-Stroke / Double-Wall Detection:
 * Detects paired concentric walls or hollow stroke bands (`outer` + `inner` walls with a
 * consistent thin offset/gap) before skeletonization so hollow typography and wireframe shapes
 * collapse into clean single-wall contours instead of twin offset centerlines or inner_pockets clutter.
 */
export function detectHollowOutlinedStrokes(
  loops: ContainmentLoopInput[],
  scaleMm: number,
): HollowStrokeDetectionResult {
  const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
  const depthOf = new Int32Array(loops.length);
  for (let i = 0; i < loops.length; i++) {
    const p = loops[i].parentIdx;
    if (p >= 0 && p < loops.length) {
      childrenOf[p].push(i);
      depthOf[i] = depthOf[p] + 1;
    }
  }

  const hollowOuterIndices: number[] = [];
  const hollowRootSet = new Set<number>();
  const suppressedIndices = new Set<number>();
  const collapsedMidlines = new Map<number, Point[]>();
  const matchedOffsetsMm: number[] = [];
  let nonCircularMatchedCount = 0;
  let leafHollowMatches = 0;

  const tryMatchHollowBand = (i: number): boolean => {
    if (suppressedIndices.has(i)) return false;
    const outer = loops[i];
    const cList = childrenOf[i];
    if (cList.length === 0 || cList.length > 4) return false;

    // Pattern B: Tightly nested triple shell (0 -> 1 -> 2 where c2 has no children and off12 <= 2.2mm)
    if (cList.length === 1 && childrenOf[cList[0]].length === 1) {
      const c1 = cList[0];
      const c2 = childrenOf[c1][0];
      if (childrenOf[c2].length === 0) {
        const ratio01 = loops[c1].area / Math.max(1e-6, outer.area);
        const ratio12 = loops[c2].area / Math.max(1e-6, loops[c1].area);
        if (ratio01 >= HOLLOW_WALL_AREA_RATIO_MIN && ratio12 >= HOLLOW_WALL_AREA_RATIO_MIN) {
          const d01 = measureClosestLoopDist(outer.pts, [loops[c1].pts]);
          const d12 = measureClosestLoopDist(loops[c1].pts, [loops[c2].pts]);
          const off01Mm = d01.meanPx * scaleMm;
          const off12Mm = d12.meanPx * scaleMm;
          if (
            off01Mm >= 0.08 &&
            off01Mm <= HOLLOW_WALL_MAX_OFFSET_MM &&
            off12Mm >= 0.08 &&
            off12Mm <= HOLLOW_WALL_MAX_OFFSET_MM &&
            d01.stdPx / Math.max(1e-5, d01.meanPx) <= 0.6
          ) {
            hollowOuterIndices.push(i);
            matchedOffsetsMm.push(off01Mm);
            nonCircularMatchedCount++;
            leafHollowMatches++;
            const targetLoop = loops[c2].pts;
            collapsedMidlines.set(
              i,
              outer.pts.map((p) => {
                const hit = closestPointOnTargetsLocal(p, [targetLoop]);
                return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
              }),
            );
            const stack = [...cList];
            while (stack.length > 0) {
              const idx = stack.pop()!;
              suppressedIndices.add(idx);
              for (const sub of childrenOf[idx]) stack.push(sub);
            }
            return true;
          }
        }
      }
    }

    // Pattern A: Hollow stroke outer boundary enclosing 1..4 leaf cavities, or single inner cavity with <=4 nested counter rings/islands
    const allLeaf = cList.every((cIdx) => childrenOf[cIdx].length === 0);
    const singleNestedWireframe =
      cList.length === 1 &&
      childrenOf[cList[0]].length >= 1 &&
      childrenOf[cList[0]].length <= 4 &&
      childrenOf[cList[0]].every((sub) => childrenOf[sub].length <= 2);
    if (!allLeaf && !singleNestedWireframe) return false;

    const childAreaSum = cList.reduce((sum, cIdx) => sum + loops[cIdx].area, 0);
    const areaRatio = childAreaSum / Math.max(1e-6, outer.area);
    if (areaRatio < HOLLOW_WALL_AREA_RATIO_MIN) return false;

    const childPtsList = cList.map((cIdx) => loops[cIdx].pts);
    const outerToInner = measureClosestLoopDist(outer.pts, childPtsList);
    const meanMm = outerToInner.meanPx * scaleMm;
    const relStd = outerToInner.stdPx / Math.max(1e-5, outerToInner.meanPx);

    if (meanMm < 0.08 || meanMm > HOLLOW_WALL_MAX_OFFSET_MM || relStd > 0.55) return false;
    if (cList.length === 1) {
      const innerToOuter = measureClosestLoopDist(loops[cList[0]].pts, [outer.pts]);
      const revMeanMm = innerToOuter.meanPx * scaleMm;
      if (revMeanMm < 0.08 || revMeanMm > HOLLOW_WALL_MAX_OFFSET_MM) return false;
    } else {
      if (outerToInner.maxPx * scaleMm > HOLLOW_WALL_MAX_OFFSET_MM * 2.2) return false;
      // Preserve multi-cell shapes with internal shared ribs (e.g., isometric wireframe cube faces)
      for (const cIdx of cList) {
        const revDist = measureClosestLoopDist(loops[cIdx].pts, [outer.pts]);
        const revMeanMm = revDist.meanPx * scaleMm;
        const revMaxMm = revDist.maxPx * scaleMm;
        if (
          revMeanMm > HOLLOW_WALL_MAX_OFFSET_MM ||
          revMaxMm > HOLLOW_WALL_MAX_OFFSET_MM * 2.2
        ) {
          return false;
        }
      }
    }

    const outerCirc = loopCircularityLocal(outer.pts, outer.area);
    const innerCirc = cList.length === 1 ? loopCircularityLocal(loops[cList[0]].pts, loops[cList[0]].area) : 0;
    if (!(cList.length === 1 && outerCirc > 0.92 && innerCirc > 0.92)) {
      nonCircularMatchedCount++;
    }
    if (allLeaf) leafHollowMatches++;

    hollowOuterIndices.push(i);
    matchedOffsetsMm.push(meanMm);

    if (cList.length === 1) {
      const innerPts = loops[cList[0]].pts;
      collapsedMidlines.set(
        i,
        outer.pts.map((p) => {
          const hit = closestPointOnTargetsLocal(p, [innerPts]);
          return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
        }),
      );
      suppressedIndices.add(cList[0]);
    } else {
      collapsedMidlines.set(
        i,
        outer.pts.map((p) => {
          const hit = closestPointOnTargetsLocal(p, childPtsList);
          const dist = Math.hypot(hit.x - p.x, hit.y - p.y);
          if (dist <= (HOLLOW_WALL_MAX_OFFSET_MM / Math.max(1e-5, scaleMm)) * 1.4) {
            return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
          }
          return p;
        }),
      );
      for (const cIdx of cList) {
        suppressedIndices.add(cIdx);
      }
    }
    return true;
  };

  // Pass 1: Evaluate top-level (depth 0) loops so mechanical CAD plates with inner slots/bores never false-trigger
  for (let i = 0; i < loops.length; i++) {
    if (!loops[i].isOuter) continue;
    if (tryMatchHollowBand(i)) {
      hollowRootSet.add(i);
    }
  }

  // A standalone single thick-pen closed frame/ring (only 1 hollow outer loop with 1 empty inner loop) is a normal closed path, not hollow typography.
  const outerCount = loops.filter((l) => l.isOuter).length;
  const singleEmptyRing =
    hollowOuterIndices.length === 1 &&
    childrenOf[hollowOuterIndices[0]].length === 1 &&
    childrenOf[childrenOf[hollowOuterIndices[0]][0]].length === 0;

  const isHollowOutlined =
    hollowOuterIndices.length >= 2 ||
    (!singleEmptyRing &&
      hollowOuterIndices.length === 1 &&
      leafHollowMatches >= 1 &&
      (nonCircularMatchedCount >= 1 || outerCount >= 2));

  // Pass 2: When hollow outlined typography is confirmed, also collapse nested depth-2 hollow frames (e.g. cube faces or counter walls)
  if (isHollowOutlined) {
    for (let i = 0; i < loops.length; i++) {
      if (depthOf[i] !== 2) continue;
      let ancestor = loops[i].parentIdx;
      while (ancestor >= 0 && loops[ancestor].parentIdx >= 0) {
        ancestor = loops[ancestor].parentIdx;
      }
      if (ancestor >= 0 && hollowRootSet.has(ancestor)) {
        tryMatchHollowBand(i);
      }
    }
  }

  const meanWallOffsetMm =
    matchedOffsetsMm.length > 0
      ? Number((matchedOffsetsMm.reduce((s, v) => s + v, 0) / matchedOffsetsMm.length).toFixed(3))
      : 0;

  return {
    isHollowOutlined,
    hollowOuterIndices: isHollowOutlined ? hollowOuterIndices : [],
    suppressedIndices: isHollowOutlined ? suppressedIndices : new Set<number>(),
    collapsedMidlines: isHollowOutlined ? collapsedMidlines : new Map<number, Point[]>(),
    meanWallOffsetMm: isHollowOutlined ? meanWallOffsetMm : 0,
  };
}

export interface TextRowLoopBbox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  isOuter: boolean;
}

/**
 * Horizontal & Baseline-Aligned Text Row Protection:
 * Detects rows of >= 3 aligned compact character bounding boxes sharing
 * similar height and linear baseline (including angled rows, large >=500mm titles,
 * and adjacent punctuation/dots) so text glyphs are never discarded by area/micro-feature filters.
 */
export function detectHorizontalTextRowIndices(
  loops: TextRowLoopBbox[],
  scaleMm: number,
  upscaleFactor = 1.0,
): Set<number> {
  const protectedOuter = new Set<number>();
  if (loops.length < 3 || scaleMm <= 0) return protectedOuter;

  const minGlyphHPx = Math.max(4.0 * upscaleFactor, 0.55 / Math.max(1e-5, scaleMm));
  const maxGlyphHMm = 140.0;
  const maxGlyphWMm = 180.0;

  interface Cand {
    idx: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
  }

  const cands: Cand[] = [];
  const tinyCands: Cand[] = [];
  for (let i = 0; i < loops.length; i++) {
    const l = loops[i];
    if (!l.isOuter) continue;
    const w = l.maxX - l.minX;
    const h = l.maxY - l.minY;
    const hMm = h * scaleMm;
    const wMm = w * scaleMm;
    if (hMm > maxGlyphHMm || wMm > maxGlyphWMm) continue;
    const aspect = w / Math.max(1e-5, h);
    const entry: Cand = {
      idx: i,
      minX: l.minX,
      maxX: l.maxX,
      minY: l.minY,
      maxY: l.maxY,
      w,
      h,
      cx: 0.5 * (l.minX + l.maxX),
      cy: 0.5 * (l.minY + l.maxY),
    };
    if (h < minGlyphHPx || (aspect > 2.8 && h < minGlyphHPx * 2.2)) {
      tinyCands.push(entry);
      continue;
    }
    if (aspect < 0.08 || aspect > 2.8) continue;
    cands.push(entry);
  }

  if (cands.length < 3) return protectedOuter;
  cands.sort((a, b) => a.minX - b.minX);

  const visited = new Array<boolean>(cands.length).fill(false);
  const areRowCompatible = (a: Cand, b: Cand): boolean => {
    const hMin = Math.min(a.h, b.h);
    const hMax = Math.max(a.h, b.h);
    if (hMax / Math.max(1e-5, hMin) > 1.85) return false;
    const dx = Math.abs(a.cx - b.cx);
    const slopeAllowance = dx * 0.45;
    const cyDiff = Math.abs(a.cy - b.cy);
    const baseDiff = Math.abs(a.maxY - b.maxY);
    if (cyDiff > Math.max(hMax * 0.55, slopeAllowance + hMax * 0.3) && baseDiff > Math.max(hMax * 0.35, slopeAllowance + hMax * 0.2)) {
      return false;
    }
    return true;
  };

  for (let i = 0; i < cands.length; i++) {
    if (visited[i]) continue;
    const cluster: Cand[] = [];
    const queue = [i];
    visited[i] = true;
    while (queue.length > 0) {
      const curIdx = queue.pop()!;
      const cur = cands[curIdx];
      cluster.push(cur);
      for (let j = 0; j < cands.length; j++) {
        if (visited[j]) continue;
        const cand = cands[j];
        if (!areRowCompatible(cur, cand)) continue;
        const xGap = Math.max(0, Math.max(cur.minX, cand.minX) - Math.min(cur.maxX, cand.maxX));
        const xOverlap = Math.max(0, Math.min(cur.maxX, cand.maxX) - Math.max(cur.minX, cand.minX));
        const hRef = Math.max(cur.h, cand.h);
        if (xOverlap > Math.min(cur.w, cand.w) * 0.65) continue;
        if (xGap <= hRef * 2.5) {
          visited[j] = true;
          queue.push(j);
        }
      }
    }
    if (cluster.length >= 3) {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      let hSum = 0;
      for (const c of cluster) {
        protectedOuter.add(c.idx);
        if (c.minX < minX) minX = c.minX;
        if (c.maxX > maxX) maxX = c.maxX;
        if (c.minY < minY) minY = c.minY;
        if (c.maxY > maxY) maxY = c.maxY;
        hSum += c.h;
      }
      const meanH = hSum / cluster.length;
      // Protect hyphens, dots, 'i'/'j' accents sitting directly within this text row corridor
      for (const t of tinyCands) {
        const tAspect = t.w / Math.max(1, t.h);
        if (
          t.w <= meanH * 1.0 &&
          t.h <= meanH * 0.9 &&
          tAspect <= 5.5 &&
          t.cx >= minX - meanH * 1.2 &&
          t.cx <= maxX + meanH * 1.2 &&
          t.cy >= minY - meanH * 0.45 &&
          t.cy <= maxY + meanH * 0.3
        ) {
          protectedOuter.add(t.idx);
        }
      }
    }
  }

  return protectedOuter;
}

/**
 * Small-Glyph / Micro-Feature Guard:
 * Identifies tiny sub-text counters and micro-fragments below `MIN_MICRO_FEATURE_MM2` or
 * `MIN_STROKE_MM` while protecting horizontal text-row glyphs and preserving >=0.35mm counters.
 */
export function isMicroFeatureLoop(
  pts: Point[],
  area: number,
  scaleMm: number,
  isOuter: boolean,
  hasLargerOuter = false,
  options?: {
    isProtectedText?: boolean;
    parentStrokeMm?: number;
    isHollowText?: boolean;
  },
): boolean {
  if (pts.length < 3 || scaleMm <= 0) return true;
  if (options?.isProtectedText && isOuter) return false;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let perimPx = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if (a.x < minX) minX = a.x;
    if (a.x > maxX) maxX = a.x;
    if (a.y < minY) minY = a.y;
    if (a.y > maxY) maxY = a.y;
    perimPx += Math.hypot(b.x - a.x, b.y - a.y);
  }
  const areaMm2 = area * scaleMm * scaleMm;
  const bwMm = (maxX - minX) * scaleMm;
  const bhMm = (maxY - minY) * scaleMm;
  const perimMm = perimPx * scaleMm;
  const strokeThickMm = perimMm > 1e-6 ? (2 * areaMm2) / perimMm : 0;
  const equivDiamMm = 2 * Math.sqrt(Math.max(0, areaMm2) / Math.PI);
  const circularity = perimMm > 1e-6 ? (4 * Math.PI * areaMm2) / (perimMm * perimMm) : 0;

  if (!isOuter) {
    if (options?.isProtectedText) {
      const minDimMm = Math.min(bwMm, bhMm);
      if (equivDiamMm < 0.35 || minDimMm < 0.35) {
        return true;
      }
      if (
        options.isHollowText &&
        hasLargerOuter &&
        Math.max(bwMm, bhMm) <= 3.6 &&
        minDimMm <= 2.2 &&
        areaMm2 < 3.6
      ) {
        return true;
      }
      if (options.parentStrokeMm !== undefined && options.parentStrokeMm < 0.6) {
        return equivDiamMm < 0.35 || minDimMm < 0.35;
      }
      return false;
    }

    // Genuine circular mounting/pilot holes (>= 0.7mm diameter) must NOT be deleted as speckle noise
    if (!options?.isHollowText && pts.length >= 12 && circularity >= 0.86 && equivDiamMm >= 0.7) {
      return false;
    }

    if (
      areaMm2 < MIN_MICRO_FEATURE_MM2 ||
      Math.min(bwMm, bhMm) < MIN_STROKE_MM * 1.6 ||
      strokeThickMm < MIN_STROKE_MM * 0.5
    ) {
      return true;
    }
    if (hasLargerOuter && Math.max(bwMm, bhMm) <= 3.6 && minOrZero(bwMm, bhMm) <= 2.2 && areaMm2 < 3.6) {
      return true;
    }
    return false;
  }
  if (hasLargerOuter) {
    return (
      areaMm2 < MIN_MICRO_FEATURE_MM2 * 0.45 ||
      Math.max(bwMm, bhMm) < MIN_STROKE_MM * 1.4
    );
  }
  return false;
}

function minOrZero(a: number, b: number): number {
  return Math.min(a, b);
}

/**
 * Returns an aggressively simplified Douglas-Peucker epsilon (in pixels) for small glyphs
 * so tiny sub-text characters remain crisp without generating dozens of stair-step nodes.
 */
export function simplifySmallGlyphEps(
  pts: Point[],
  area: number,
  scaleMm: number,
  baseEpsPx: number,
): number {
  if (pts.length < 3 || scaleMm <= 0) return baseEpsPx;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const areaMm2 = area * scaleMm * scaleMm;
  const maxDimMm = Math.max(maxX - minX, maxY - minY) * scaleMm;
  if (areaMm2 < 16.0 || maxDimMm < 6.0) {
    return Math.max(baseEpsPx, 0.14 / Math.max(1e-5, scaleMm));
  }
  return baseEpsPx;
}

/**
 * Collapses twin concentric skeleton loops within HOLLOW_WALL_MAX_OFFSET_MM into single centerlines.
 */
export function collapseHollowSkeletonLoops(
  closedLoops: Array<{ points: Point[]; area: number }>,
  scaleMm: number,
): Array<{ points: Point[]; area: number }> {
  if (closedLoops.length < 2) return closedLoops;
  const sorted = [...closedLoops].sort((a, b) => b.area - a.area);
  const dropped = new Array<boolean>(sorted.length).fill(false);
  const out: Array<{ points: Point[]; area: number }> = [];

  for (let i = 0; i < sorted.length; i++) {
    if (dropped[i]) continue;
    const outer = sorted[i];
    let mergedPts: Point[] | null = null;
    for (let j = i + 1; j < sorted.length; j++) {
      if (dropped[j]) continue;
      const inner = sorted[j];
      const ratio = inner.area / Math.max(1e-6, outer.area);
      if (ratio < HOLLOW_WALL_AREA_RATIO_MIN) continue;
      const d = measureClosestLoopDist(inner.points, [outer.points], 32);
      const meanMm = d.meanPx * scaleMm;
      if (meanMm >= 0.05 && meanMm <= HOLLOW_WALL_MAX_OFFSET_MM && d.stdPx / Math.max(1e-5, d.meanPx) <= 0.6) {
        dropped[j] = true;
        mergedPts = outer.points.map((p) => {
          const hit = closestPointOnTargetsLocal(p, [inner.points]);
          return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
        });
        break;
      }
    }
    if (mergedPts) {
      out.push({ points: mergedPts, area: Math.abs(signedPolygonArea(mergedPts)) });
    } else {
      out.push(outer);
    }
  }
  return out;
}

/**
 * Collapses paired double-wall stroke rings (outer+inner edge of the same drafting ink line)
 * inside CAD line-art Contour View so frames, holes, and slots are not cut twice.
 */
export function collapseLineArtDoubleWallLoops(
  loops: ContainmentLoopInput[],
  scaleMm: number,
  strokeWidthMm: number,
): {
  suppressedIndices: Set<number>;
  collapsedMidlines: Map<number, Point[]>;
} {
  const suppressedIndices = new Set<number>();
  const collapsedMidlines = new Map<number, Point[]>();
  if (loops.length < 2 || scaleMm <= 0) {
    return { suppressedIndices, collapsedMidlines };
  }

  const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
  for (let i = 0; i < loops.length; i++) {
    const p = loops[i].parentIdx;
    if (p >= 0 && p < loops.length) {
      childrenOf[p].push(i);
    }
  }

  const maxInkWallMm = Math.min(4.0, Math.max(HOLLOW_WALL_MAX_OFFSET_MM, strokeWidthMm * 1.85));

  for (let i = 0; i < loops.length; i++) {
    if (suppressedIndices.has(i)) continue;
    if (childrenOf[i].length !== 1) continue;
    const cIdx = childrenOf[i][0];
    if (suppressedIndices.has(cIdx)) continue;

    const outer = loops[i];
    const inner = loops[cIdx];
    const areaRatio = inner.area / Math.max(1e-6, outer.area);
    const minRatio = outer.isOuter ? 0.45 : 0.3;
    if (areaRatio < minRatio) continue;

    const dOI = measureClosestLoopDist(outer.pts, [inner.pts]);
    const dIO = measureClosestLoopDist(inner.pts, [outer.pts]);
    const meanMm = dOI.meanPx * scaleMm;
    const revMeanMm = dIO.meanPx * scaleMm;
    const relStd = dOI.stdPx / Math.max(1e-5, dOI.meanPx);
    const revRelStd = dIO.stdPx / Math.max(1e-5, dIO.meanPx);

    if (
      meanMm < 0.08 ||
      meanMm > maxInkWallMm ||
      revMeanMm < 0.08 ||
      revMeanMm > maxInkWallMm ||
      relStd > 0.45 ||
      revRelStd > 0.45
    ) {
      continue;
    }

    // If inner encloses deeper concentric rings (e.g., outer bore r=44 enclosing inner bore r=22),
    // ensure inner->grandchild separation is clearly distinct from this stroke wall thickness.
    const grandChildren = childrenOf[cIdx];
    if (!outer.isOuter && grandChildren.length > 0) {
      const dGrand = measureClosestLoopDist(inner.pts, grandChildren.map((g) => loops[g].pts));
      if (dGrand.meanPx * scaleMm <= Math.max(meanMm * 1.6, maxInkWallMm * 0.9)) {
        continue;
      }
    }

    suppressedIndices.add(cIdx);
    collapsedMidlines.set(
      i,
      outer.pts.map((p) => {
        const hit = closestPointOnTargetsLocal(p, [inner.pts]);
        return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
      }),
    );
  }

  return { suppressedIndices, collapsedMidlines };
}

export interface NormalizeRepeatedShapesOptions {
  upscaleFactor?: number;
  maxRmsPx?: number;
  maxHausdorffPx?: number;
}

export interface NormalizeRepeatedShapesResult {
  polys: Point[][];
  clusterCount: number;
  replacedCount: number;
}

function resampleClosedPolygonUniform(pts: Point[], count = 64): Point[] {
  const n = pts.length;
  if (n === 0) return [];
  if (n === 1) return Array.from({ length: count }, () => ({ x: pts[0].x, y: pts[0].y }));
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.y - a.y);
  }
  const total = cum[n];
  if (total < 1e-6) return Array.from({ length: count }, () => ({ x: pts[0].x, y: pts[0].y }));
  const out: Point[] = [];
  let seg = 0;
  for (let k = 0; k < count; k++) {
    const target = (k / count) * total;
    while (seg + 1 < n && cum[seg + 1] < target) seg++;
    const segLen = Math.max(1e-8, cum[seg + 1] - cum[seg]);
    const t = Math.max(0, Math.min(1, (target - cum[seg]) / segLen));
    const a = pts[seg];
    const b = pts[(seg + 1) % n];
    out.push({ x: a.x + t * (b.x - a.x), y: a.y + t * (b.y - a.y) });
  }
  return out;
}

function measureSymmetricPolyError(
  aSamples: Point[],
  aPoly: Point[],
  bSamples: Point[],
  bPoly: Point[],
): { rms: number; max: number } {
  let sumSq = 0;
  let maxD = 0;
  const total = aSamples.length + bSamples.length;
  for (const p of aSamples) {
    let bestSq = Infinity;
    for (let i = 0; i < bPoly.length; i++) {
      const dSq = pointToSegmentDistSqLocal(p, bPoly[i], bPoly[(i + 1) % bPoly.length]);
      if (dSq < bestSq) bestSq = dSq;
    }
    sumSq += bestSq;
    const d = Math.sqrt(bestSq);
    if (d > maxD) maxD = d;
  }
  for (const p of bSamples) {
    let bestSq = Infinity;
    for (let i = 0; i < aPoly.length; i++) {
      const dSq = pointToSegmentDistSqLocal(p, aPoly[i], aPoly[(i + 1) % aPoly.length]);
      if (dSq < bestSq) bestSq = dSq;
    }
    sumSq += bestSq;
    const d = Math.sqrt(bestSq);
    if (d > maxD) maxD = d;
  }
  return {
    rms: Math.sqrt(sumSq / Math.max(1, total)),
    max: maxD,
  };
}

/**
 * Guarded Repeated-Shape Normalization:
 * Clusters closed pattern polygons that match under rigid 2D translation + continuous rotation
 * with verified uniform scale, area/compactness agreement, and tight RMS/Hausdorff contour error.
 * Never forces replacements on mismatched geometry.
 */
export function normalizeRepeatedShapes(
  polys: Point[][],
  options: NormalizeRepeatedShapesOptions = {},
): NormalizeRepeatedShapesResult {
  const out = polys.map((pts) => pts.map((p) => ({ x: p.x, y: p.y })));
  if (out.length < 2) {
    return { polys: out, clusterCount: 0, replacedCount: 0 };
  }

  const upscaleFactor = options.upscaleFactor ?? 1.0;
  const SAMPLE_N = 64;

  interface ShapeDescriptor {
    idx: number;
    pts: Point[];
    samples: Point[];
    centered: Point[];
    cx: number;
    cy: number;
    area: number;
    signedArea: number;
    perim: number;
    compactness: number;
    charRad: number;
    lenMajor: number;
    lenMinor: number;
  }

  const descs: Array<ShapeDescriptor | null> = out.map((pts, idx) => {
    if (pts.length < 3) return null;
    const signedArea = signedPolygonArea(pts);
    const area = Math.abs(signedArea);
    let perim = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      perim += Math.hypot(b.x - a.x, b.y - a.y);
    }
    if (area < 4 || perim < 6) return null;

    const samples = resampleClosedPolygonUniform(pts, SAMPLE_N);
    let cx = 0;
    let cy = 0;
    for (const p of samples) {
      cx += p.x;
      cy += p.y;
    }
    cx /= SAMPLE_N;
    cy /= SAMPLE_N;

    const centered = samples.map((p) => ({ x: p.x - cx, y: p.y - cy }));
    let cxx = 0;
    let cyy = 0;
    let cxy = 0;
    for (const p of centered) {
      cxx += p.x * p.x;
      cyy += p.y * p.y;
      cxy += p.x * p.y;
    }
    const ang = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    const vx = -uy;
    const vy = ux;
    let minU = Infinity;
    let maxU = -Infinity;
    let minV = Infinity;
    let maxV = -Infinity;
    for (const p of centered) {
      const u = p.x * ux + p.y * uy;
      const v = p.x * vx + p.y * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    const eU = maxU - minU;
    const eV = maxV - minV;

    return {
      idx,
      pts,
      samples,
      centered,
      cx,
      cy,
      area,
      signedArea,
      perim,
      compactness: (4 * Math.PI * area) / Math.max(1e-6, perim * perim),
      charRad: Math.sqrt(area / Math.PI),
      lenMajor: Math.max(eU, eV),
      lenMinor: Math.min(eU, eV),
    };
  });

  const findBestRigidAlignment = (
    src: ShapeDescriptor,
    ref: ShapeDescriptor,
  ): { cosA: number; sinA: number; dx: number; dy: number; rms: number; max: number } | null => {
    const areaRatio = Math.min(src.area, ref.area) / Math.max(src.area, ref.area);
    const perimRatio = Math.min(src.perim, ref.perim) / Math.max(src.perim, ref.perim);
    const majorRatio = Math.min(src.lenMajor, ref.lenMajor) / Math.max(src.lenMajor, ref.lenMajor);
    const minorRatio = Math.min(src.lenMinor, ref.lenMinor) / Math.max(src.lenMinor, ref.lenMinor);
    if (
      areaRatio < 0.88 ||
      perimRatio < 0.9 ||
      majorRatio < 0.9 ||
      minorRatio < 0.9 ||
      Math.abs(src.compactness - ref.compactness) > 0.08
    ) {
      return null;
    }

    const srcSameSign =
      (src.signedArea >= 0 && ref.signedArea >= 0) || (src.signedArea < 0 && ref.signedArea < 0);
    const srcCentered = srcSameSign ? src.centered : [...src.centered].reverse();

    let bestScore = Infinity;
    let bestCos = 1;
    let bestSin = 0;

    // 2D Procrustes closed-form rotation across cyclic shifts
    for (let shift = 0; shift < SAMPLE_N; shift += 2) {
      let a = 0;
      let b = 0;
      for (let k = 0; k < SAMPLE_N; k++) {
        const p = srcCentered[(k + shift) % SAMPLE_N];
        const q = ref.centered[k];
        a += p.x * q.x + p.y * q.y;
        b += p.x * q.y - p.y * q.x;
      }
      const norm = Math.hypot(a, b);
      if (norm < 1e-8) continue;
      const cosA = a / norm;
      const sinA = b / norm;
      let errSum = 0;
      for (let k = 0; k < SAMPLE_N; k += 2) {
        const p = srcCentered[(k + shift) % SAMPLE_N];
        const q = ref.centered[k];
        const rx = cosA * p.x - sinA * p.y - q.x;
        const ry = sinA * p.x + cosA * p.y - q.y;
        errSum += rx * rx + ry * ry;
      }
      if (errSum < bestScore) {
        bestScore = errSum;
        bestCos = cosA;
        bestSin = sinA;
      }
    }

    // Refine at +1/-1 neighbor shifts around best coarse match
    const refRmsLim = options.maxRmsPx ?? Math.max(1.8 * upscaleFactor, ref.charRad * 0.055);
    const refMaxLim = options.maxHausdorffPx ?? Math.max(3.2 * upscaleFactor, ref.charRad * 0.12);

    const alignedSamples = src.samples.map((p) => {
      const x0 = p.x - src.cx;
      const y0 = p.y - src.cy;
      return {
        x: bestCos * x0 - bestSin * y0 + ref.cx,
        y: bestSin * x0 + bestCos * y0 + ref.cy,
      };
    });
    const alignedPts = src.pts.map((p) => {
      const x0 = p.x - src.cx;
      const y0 = p.y - src.cy;
      return {
        x: bestCos * x0 - bestSin * y0 + ref.cx,
        y: bestSin * x0 + bestCos * y0 + ref.cy,
      };
    });

    const err = measureSymmetricPolyError(alignedSamples, alignedPts, ref.samples, ref.pts);
    if (err.rms > refRmsLim || err.max > refMaxLim) {
      return null;
    }

    // Return inverse rigid transform mapping ref -> src (since alignment above mapped src -> ref by R)
    // R^T has cos = bestCos, sin = -bestSin
    return {
      cosA: bestCos,
      sinA: -bestSin,
      dx: src.cx,
      dy: src.cy,
      rms: err.rms,
      max: err.max,
    };
  };

  const assigned = new Array<boolean>(out.length).fill(false);
  let clusterCount = 0;
  let replacedCount = 0;

  for (let i = 0; i < descs.length; i++) {
    const seed = descs[i];
    if (!seed || assigned[i]) continue;

    const cluster: Array<{
      desc: ShapeDescriptor;
      cosToMember: number;
      sinToMember: number;
    }> = [{ desc: seed, cosToMember: 1, sinToMember: 0 }];

    for (let j = i + 1; j < descs.length; j++) {
      const cand = descs[j];
      if (!cand || assigned[j]) continue;
      const hit = findBestRigidAlignment(cand, seed);
      if (hit) {
        cluster.push({ desc: cand, cosToMember: hit.cosA, sinToMember: hit.sinA });
      }
    }

    if (cluster.length < 2) continue;

    // Canonical template: choose member with minimal vertex count (cleanest simplified CAD corners) and smallest error
    let bestRep = cluster[0];
    for (const m of cluster) {
      if (
        m.desc.pts.length < bestRep.desc.pts.length ||
        (m.desc.pts.length === bestRep.desc.pts.length && m.desc.idx < bestRep.desc.idx)
      ) {
        bestRep = m;
      }
    }

    clusterCount++;
    for (const m of cluster) assigned[m.desc.idx] = true;

    const repPts = bestRep.desc.pts;
    const repSamples = bestRep.desc.samples;
    const repCx = bestRep.desc.cx;
    const repCy = bestRep.desc.cy;

    // Transform canonical representative onto every verified member and double-check residual before committing
    for (const m of cluster) {
      if (m.desc.idx === bestRep.desc.idx) continue;
      const cand = m.desc;
      // Rotate from bestRep -> seed -> cand: R(seed->cand) * R(rep->seed)
      // Since seed->bestRep is bestRep.cosToMember / bestRep.sinToMember, rep->seed is its transpose
      const c1 = bestRep.cosToMember;
      const s1 = -bestRep.sinToMember;
      const c2 = m.cosToMember;
      const s2 = m.sinToMember;
      const cosNet = c2 * c1 - s2 * s1;
      const sinNet = s2 * c1 + c2 * s1;

      let mapped = repPts.map((p) => {
        const x0 = p.x - repCx;
        const y0 = p.y - repCy;
        return {
          x: cosNet * x0 - sinNet * y0 + cand.cx,
          y: sinNet * x0 + cosNet * y0 + cand.cy,
        };
      });
      if (Math.abs(cand.signedArea) > 1e-6) {
        mapped = ensureWindingOrder(mapped, cand.signedArea < 0 ? 'ccw' : 'cw');
      }
      const mappedSamples = repSamples.map((p) => {
        const x0 = p.x - repCx;
        const y0 = p.y - repCy;
        return {
          x: cosNet * x0 - sinNet * y0 + cand.cx,
          y: sinNet * x0 + cosNet * y0 + cand.cy,
        };
      });

      const verifyRmsLim = options.maxRmsPx ?? Math.max(1.8 * upscaleFactor, cand.charRad * 0.055);
      const verifyMaxLim = options.maxHausdorffPx ?? Math.max(3.2 * upscaleFactor, cand.charRad * 0.12);
      const checkErr = measureSymmetricPolyError(mappedSamples, mapped, cand.samples, cand.pts);
      if (checkErr.rms <= verifyRmsLim && checkErr.max <= verifyMaxLim) {
        out[cand.idx] = mapped;
        replacedCount++;
      }
    }
  }

  return { polys: out, clusterCount, replacedCount };
}




