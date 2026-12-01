import {
  fitCircleTaubin,
  fitRobustCircleWithInliers,
  normalizeRepeatedShapes,
  PeriodicGridInfo,
  snapMetricHoleDiameter,
} from './cadGeometry';
import {
  CncLayerName,
  CncPreprocessResult,
  PatternGroupDiagnostic,
  PatternInstanceDiagnostic,
  PatternInstanceStatus,
  PatternTransformKind,
  Point,
  RegionFeatures,
  RegionType,
  TextRegionDiagnostic,
} from './types';
import {
  applyMatrixToPoint,
  ContourEntity,
  ContourSegment,
  createCircleEntity,
  GeometryEntity,
  GeometryRelationship,
  GroupEntity,
  identityMatrix,
  Matrix2D,
  multiplyMatrices,
  PrimitiveGeometryEntity,
  rotationMatrix,
  SourceRegionRef,
  transformPrimitiveEntity,
  translationMatrix,
} from './vectorDocument';

export interface PatternCandidateUnit {
  unitId: number;
  outerPts?: Point[];
  outerArea?: number;
  holePolys: Array<{ pts: Point[]; area: number }>;
  openChains: Point[][];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  areaPx2: number;
}

export interface PatternToolkit {
  approxPolyDp: (pts: Point[], closed: boolean, epsilon: number) => Point[];
  polygonArea: (pts: Point[]) => number;
  perimeter: (pts: Point[], closed: boolean) => number;
  pointInPolygon: (pt: Point, poly: Point[]) => boolean;
  fitOrganicClosedLoop: (
    rawPts: Point[],
    scaleMm: number,
    upscaleFactor: number,
    decimals: number,
    angleSnap: boolean,
    desiredWinding: 'ccw' | 'cw',
    geomScaleMm: number,
  ) => { segments: ContourSegment[] };
  buildPathWithArcs: (
    pts: Point[],
    closed: boolean,
    scaleMm: number,
    epsilonPx: number,
    upscaleFactor: number,
    decimals: number,
    angleSnap: boolean,
    desiredWinding: 'ccw' | 'cw' | undefined,
    allowBeziers: boolean,
    geomScaleMm: number,
  ) => {
    segments: ContourSegment[];
    polyPoints?: Point[];
  };
  pointsToContourSegments: (ptsPx: Point[], scaleMm: number, closed: boolean) => ContourSegment[];
  buildCanonicalContourEntity: (params: {
    id: string;
    segments: ContourSegment[];
    closed: boolean;
    layer: CncLayerName;
    winding?: 'ccw' | 'cw';
    isTypography?: boolean;
    dashed?: boolean;
    fill?: string;
    stroke?: string;
    confidence?: number;
  }) => ContourEntity | null;
  circleFitConfidence: (fit: { r: number; rmsError: number }) => number;
}

interface PatternDescriptor {
  unit: PatternCandidateUnit;
  pts: Point[];
  samples: Point[];
  centered: Point[];
  cx: number;
  cy: number;
  area: number;
  signedArea: number;
  perim: number;
  hullArea: number;
  solidity: number;
  compactness: number;
  charRad: number;
  majorAxisAngle: number;
  aspect: number;
  radialSig: Float64Array; // 32 normalized radial bins sorted circularly by peak orientation
  edgeClarity: number;
  ambiguityPenalty: number;
  resolutionScore: number;
  inkCoverageRatio: number;
  geometryHealth: number;
  baseQuality: number;
}

interface PairAlignmentResult {
  matched: boolean;
  similarity: number;
  contourSim: number;
  patchNcc: number;
  patchIoU: number;
  bestMatrixPxToB: Matrix2D; // maps A-centered? Wait: maps world(A) -> world(B)
  thetaRad: number;
  scaleFactor: number;
  mirrored: boolean;
  mirrorAxis?: 'x' | 'y' | 'diag';
  transformKind: PatternTransformKind;
  rmsPx: number;
}

export interface DiscoveredPatternCluster {
  units: PatternCandidateUnit[];
  avgSimilarity: number;
  pairMatrixMap: Map<string, PairAlignmentResult>;
}

const SAMPLE_N = 64;
const RADIAL_BINS = 32;

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function signedAreaLocal(pts: Point[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s * 0.5;
}

function convexHullAreaLocal(pts: Point[]): number {
  if (pts.length < 3) return 0;
  const sorted = [...pts].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: Point, a: Point, b: Point) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  const hull = lower.slice(0, -1).concat(upper.slice(0, -1));
  return Math.abs(signedAreaLocal(hull));
}

function resampleClosedLocal(pts: Point[], count = SAMPLE_N): Point[] {
  const n = pts.length;
  if (n === 0) return [];
  if (n === 1) return Array.from({ length: count }, () => ({ ...pts[0] }));
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    cum[i + 1] = cum[i] + Math.hypot(b.x - a.x, b.y - a.y);
  }
  const total = cum[n];
  if (total < 1e-6) return Array.from({ length: count }, () => ({ ...pts[0] }));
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

function pointToSegDistSq(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-8) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return (p.x - px) ** 2 + (p.y - py) ** 2;
}

function sampleInkBilinear(inkField: Float32Array, w: number, h: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(w - 1.001, x));
  const cy = Math.max(0, Math.min(h - 1.001, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const fx = cx - x0;
  const fy = cy - y0;
  const i00 = inkField[y0 * w + x0];
  const i10 = inkField[y0 * w + (x0 + 1)];
  const i01 = inkField[(y0 + 1) * w + x0];
  const i11 = inkField[(y0 + 1) * w + (x0 + 1)];
  return (
    i00 * (1 - fx) * (1 - fy) +
    i10 * fx * (1 - fy) +
    i01 * (1 - fx) * fy +
    i11 * fx * fy
  );
}

function sampleSobelMag(inkField: Float32Array, w: number, h: number, x: number, y: number): number {
  const ix = Math.max(1, Math.min(w - 2, Math.round(x)));
  const iy = Math.max(1, Math.min(h - 2, Math.round(y)));
  const tl = inkField[(iy - 1) * w + (ix - 1)];
  const tc = inkField[(iy - 1) * w + ix];
  const tr = inkField[(iy - 1) * w + (ix + 1)];
  const ml = inkField[iy * w + (ix - 1)];
  const mr = inkField[iy * w + (ix + 1)];
  const bl = inkField[(iy + 1) * w + (ix - 1)];
  const bc = inkField[(iy + 1) * w + ix];
  const br = inkField[(iy + 1) * w + (ix + 1)];
  const gx = -tl - 2 * ml - bl + tr + 2 * mr + br;
  const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
  return Math.hypot(gx, gy) / 4;
}

function measureUnitRasterQuality(
  unit: PatternCandidateUnit,
  pts: Point[],
  samples: Point[],
  area: number,
  perim: number,
  hullArea: number,
  preprocessed: CncPreprocessResult,
): {
  edgeClarity: number;
  ambiguityPenalty: number;
  resolutionScore: number;
  inkCoverageRatio: number;
  geometryHealth: number;
} {
  const { width, height, inkField, binaryMask, isoLevel, upscaleFactor } = preprocessed;
  const bw = Math.max(1, unit.maxX - unit.minX);
  const bh = Math.max(1, unit.maxY - unit.minY);
  const minDim = Math.min(bw, bh);
  const resolutionScore = clamp01(minDim / Math.max(24, 18 * upscaleFactor));

  // Sample gradient clarity along contour samples (average over exact sample and ±0.75px normal jitter)
  let gradSum = 0;
  let gradStrong = 0;
  let bandAmbiguous = 0;
  let bandTotal = 0;

  for (let i = 0; i < samples.length; i++) {
    const prev = samples[(i - 1 + samples.length) % samples.length];
    const cur = samples[i];
    const next = samples[(i + 1) % samples.length];
    const tx = next.x - prev.x;
    const ty = next.y - prev.y;
    const tLen = Math.max(1e-5, Math.hypot(tx, ty));
    const nx = -ty / tLen;
    const ny = tx / tLen;
    const g0 = sampleSobelMag(inkField, width, height, cur.x, cur.y);
    const gp = sampleSobelMag(inkField, width, height, cur.x + nx * 0.75, cur.y + ny * 0.75);
    const gm = sampleSobelMag(inkField, width, height, cur.x - nx * 0.75, cur.y - ny * 0.75);
    const peakG = Math.max(g0, gp, gm);
    gradSum += peakG;
    if (peakG >= 55) gradStrong++;

    // Sample ink ambiguity across edge band (±1.2px)
    for (const off of [-1.2, 0, 1.2]) {
      const sx = cur.x + nx * off;
      const sy = cur.y + ny * off;
      const iv = sampleInkBilinear(inkField, width, height, sx, sy);
      bandTotal++;
      if (Math.abs(iv - isoLevel) < 28) bandAmbiguous++;
    }
  }

  const meanGrad = gradSum / Math.max(1, samples.length);
  const strongFrac = gradStrong / Math.max(1, samples.length);
  const edgeClarity = clamp01((meanGrad / 145) * 0.65 + strongFrac * 0.35);

  // Also check interior mask density inside bbox
  const x0 = Math.max(0, Math.floor(unit.minX));
  const y0 = Math.max(0, Math.floor(unit.minY));
  const x1 = Math.min(width - 1, Math.ceil(unit.maxX));
  const y1 = Math.min(height - 1, Math.ceil(unit.maxY));
  let maskFgCount = 0;
  let midGrayInterior = 0;
  let bboxPxCount = 0;
  const stride = Math.max(1, Math.floor(Math.max(bw, bh) / 48));
  for (let y = y0; y <= y1; y += stride) {
    const row = y * width;
    for (let x = x0; x <= x1; x += stride) {
      bboxPxCount++;
      if (binaryMask[row + x] > 0) maskFgCount++;
      const iv = inkField[row + x];
      if (Math.abs(iv - isoLevel) < 24) midGrayInterior++;
    }
  }
  const holeAreaSum = unit.holePolys.reduce((s, h) => s + h.area, 0);
  const expectedNetArea = Math.max(4, area - holeAreaSum);
  const approxEstMaskArea = maskFgCount * stride * stride;
  const inkCoverageRatio = clamp01(
    Math.min(approxEstMaskArea, expectedNetArea) / Math.max(4, Math.max(approxEstMaskArea, expectedNetArea)),
  );

  // Measure jagged high-frequency turning wobble along raw contour
  let tinyJitterCount = 0;
  if (pts.length >= 8) {
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1.35 * upscaleFactor) {
        tinyJitterCount++;
      }
    }
  }
  const jitterFrac = pts.length > 0 ? tinyJitterCount / pts.length : 0;
  const solidity = hullArea > 1e-5 ? clamp01(area / hullArea) : 0.8;
  const perimStepDensity = pts.length / Math.max(1, perim / Math.max(1, upscaleFactor));
  const geometryHealth = clamp01(
    1 - jitterFrac * 0.45 - Math.max(0, perimStepDensity - 1.1) * 0.25 + solidity * 0.08,
  );

  const edgeAmbigFrac = bandTotal > 0 ? bandAmbiguous / bandTotal : 0.3;
  const interiorAmbigFrac = bboxPxCount > 0 ? midGrayInterior / bboxPxCount : 0.1;
  const ambiguityPenalty = clamp01(
    edgeAmbigFrac * 0.55 + interiorAmbigFrac * 0.35 + jitterFrac * 0.25,
  );

  return {
    edgeClarity: round3(edgeClarity),
    ambiguityPenalty: round3(ambiguityPenalty),
    resolutionScore: round3(resolutionScore),
    inkCoverageRatio: round3(inkCoverageRatio),
    geometryHealth: round3(geometryHealth),
  };
}

function buildPatternDescriptor(
  unit: PatternCandidateUnit,
  preprocessed: CncPreprocessResult,
  toolkit: PatternToolkit,
): PatternDescriptor | null {
  const pts = unit.outerPts;
  if (!pts || pts.length < 3) return null;
  const signedArea = signedAreaLocal(pts);
  const area = unit.outerArea ?? Math.abs(signedArea);
  const perim = toolkit.perimeter(pts, true);
  if (area < 9 || perim < 8) return null;

  const hullArea = Math.max(area, convexHullAreaLocal(pts));
  const solidity = clamp01(area / Math.max(1e-6, hullArea));
  const samples = resampleClosedLocal(pts, SAMPLE_N);

  let cx = 0;
  let cy = 0;
  for (const p of samples) {
    cx += p.x;
    cy += p.y;
  }
  cx /= samples.length;
  cy /= samples.length;

  const centered = samples.map((p) => ({ x: p.x - cx, y: p.y - cy }));
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  let radSum = 0;
  for (const p of centered) {
    cxx += p.x * p.x;
    cyy += p.y * p.y;
    cxy += p.x * p.y;
    radSum += Math.hypot(p.x, p.y);
  }
  const charRad = Math.max(1e-4, radSum / samples.length);
  const majorAxisAngle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const cosA = Math.cos(majorAxisAngle);
  const sinA = Math.sin(majorAxisAngle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of centered) {
    const u = p.x * cosA + p.y * sinA;
    const v = -p.x * sinA + p.y * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const lenU = Math.max(1e-4, maxU - minU);
  const lenV = Math.max(1e-4, maxV - minV);
  const aspect = Math.max(lenU, lenV) / Math.max(1e-4, Math.min(lenU, lenV));
  const compactness = Math.min(1, (4 * Math.PI * area) / Math.max(1e-6, perim * perim));

  const radialSig = new Float64Array(RADIAL_BINS);
  const counts = new Uint16Array(RADIAL_BINS);
  for (const p of centered) {
    const r = Math.hypot(p.x, p.y) / charRad;
    let ang = Math.atan2(p.y, p.x);
    if (ang < 0) ang += Math.PI * 2;
    const bin = Math.min(RADIAL_BINS - 1, Math.floor((ang / (Math.PI * 2)) * RADIAL_BINS));
    radialSig[bin] += r;
    counts[bin]++;
  }
  for (let b = 0; b < RADIAL_BINS; b++) {
    if (counts[b] > 0) {
      radialSig[b] /= counts[b];
    } else {
      radialSig[b] = 1.0;
    }
  }

  const qual = measureUnitRasterQuality(
    unit,
    pts,
    samples,
    area,
    perim,
    hullArea,
    preprocessed,
  );
  const baseQuality = clamp01(
    0.34 * qual.edgeClarity +
      0.22 * qual.resolutionScore +
      0.22 * qual.geometryHealth +
      0.12 * qual.inkCoverageRatio -
      0.34 * qual.ambiguityPenalty,
  );

  return {
    unit,
    pts,
    samples,
    centered,
    cx,
    cy,
    area,
    signedArea,
    perim,
    hullArea,
    solidity,
    compactness,
    charRad,
    majorAxisAngle,
    aspect,
    radialSig,
    ...qual,
    baseQuality,
  };
}

function radialSignatureBestCorrelation(a: Float64Array, b: Float64Array): {
  directCorr: number;
  mirroredCorr: number;
} {
  let bestDirect = 0;
  let bestMirrored = 0;
  for (let shift = 0; shift < RADIAL_BINS; shift++) {
    let diffD = 0;
    let diffM = 0;
    for (let k = 0; k < RADIAL_BINS; k++) {
      const av = a[k];
      const bvD = b[(k + shift) % RADIAL_BINS];
      const bvM = b[(RADIAL_BINS - ((k + shift) % RADIAL_BINS)) % RADIAL_BINS];
      diffD += Math.abs(av - bvD);
      diffM += Math.abs(av - bvM);
    }
    const sD = clamp01(1 - (diffD / RADIAL_BINS) * 1.45);
    const sM = clamp01(1 - (diffM / RADIAL_BINS) * 1.45);
    if (sD > bestDirect) bestDirect = sD;
    if (sM > bestMirrored) bestMirrored = sM;
  }
  return { directCorr: bestDirect, mirroredCorr: bestMirrored };
}

function measurePatchSimilarity(
  a: PatternDescriptor,
  b: PatternDescriptor,
  matAtoB: Matrix2D,
  preprocessed: CncPreprocessResult,
): { ncc: number; iou: number } {
  const { inkField, binaryMask, width, height } = preprocessed;
  const invScale = a.charRad / Math.max(1e-5, Math.hypot(matAtoB[0], matAtoB[1]) * a.charRad);
  void invScale;
  const N = 22;
  const halfSpan = a.charRad * 1.45;
  const valsA: number[] = [];
  const valsB: number[] = [];
  let inter = 0;
  let union = 0;

  for (let gy = 0; gy < N; gy++) {
    const ly = -halfSpan + ((gy + 0.5) / N) * (halfSpan * 2);
    for (let gx = 0; gx < N; gx++) {
      const lx = -halfSpan + ((gx + 0.5) / N) * (halfSpan * 2);
      const ax = a.cx + lx;
      const ay = a.cy + ly;
      const bp = applyMatrixToPoint({ x: ax, y: ay }, matAtoB);

      const ia = sampleInkBilinear(inkField, width, height, ax, ay);
      const ib = sampleInkBilinear(inkField, width, height, bp.x, bp.y);
      valsA.push(ia);
      valsB.push(ib);

      const axI = Math.max(0, Math.min(width - 1, Math.round(ax)));
      const ayI = Math.max(0, Math.min(height - 1, Math.round(ay)));
      const bxI = Math.max(0, Math.min(width - 1, Math.round(bp.x)));
      const byI = Math.max(0, Math.min(height - 1, Math.round(bp.y)));
      const ma = binaryMask[ayI * width + axI] > 0;
      const mb = binaryMask[byI * width + bxI] > 0;
      if (ma && mb) inter++;
      if (ma || mb) union++;
    }
  }

  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < valsA.length; i++) {
    meanA += valsA[i];
    meanB += valsB[i];
  }
  meanA /= valsA.length;
  meanB /= valsB.length;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < valsA.length; i++) {
    const da = valsA[i] - meanA;
    const db = valsB[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const ncc = denA > 1e-5 && denB > 1e-5 ? clamp01((num / Math.sqrt(denA * denB) + 1) * 0.5) : 0.5;
  const rawNcc = denA > 1e-5 && denB > 1e-5 ? num / Math.sqrt(denA * denB) : 0;
  const iou = union > 0 ? inter / union : 0;
  return {
    ncc: clamp01(Math.max(0, rawNcc) * 0.75 + ncc * 0.25),
    iou,
  };
}

function classifyTransformFromMatrix(
  m: Matrix2D,
  scaleFactor: number,
  gridHint: boolean,
): {
  kind: PatternTransformKind;
  rotationDeg: number;
  mirrored: boolean;
  mirrorAxis?: 'x' | 'y' | 'diag';
} {
  const det = m[0] * m[3] - m[1] * m[2];
  const mirrored = det < 0;
  const hasScale = Math.abs(scaleFactor - 1) > 0.08;

  if (mirrored) {
    // Orthogonal reflection normalized by scale: [[a, b], [c, d]] ≈ s * [[cos, sin], [sin, -cos]] or [[-1,0],[0,1]]
    const s = Math.max(1e-5, scaleFactor);
    const a0 = m[0] / s;
    const b0 = m[1] / s;
    const d0 = m[3] / s;
    // Reflect across vertical axis (X -> -X): a0 ≈ -1, d0 ≈ 1
    // Reflect across horizontal axis (Y -> -Y): a0 ≈ 1, d0 ≈ -1
    let mirrorAxis: 'x' | 'y' | 'diag' = 'diag';
    if (a0 < -0.78 && d0 > 0.78 && Math.abs(b0) < 0.45) {
      mirrorAxis = 'x';
    } else if (a0 > 0.78 && d0 < -0.78 && Math.abs(b0) < 0.45) {
      mirrorAxis = 'y';
    }
    const kind: PatternTransformKind =
      mirrorAxis === 'x' ? 'mirror_x' : mirrorAxis === 'y' ? 'mirror_y' : 'mirror_diag';
    const rotRad = Math.atan2(b0, Math.abs(a0));
    return {
      kind,
      rotationDeg: Number(((rotRad * 180) / Math.PI).toFixed(1)),
      mirrored: true,
      mirrorAxis,
    };
  }

  const rotRad = Math.atan2(m[1], m[0]);
  const rotationDeg = Number(((rotRad * 180) / Math.PI).toFixed(1));
  const absRot = Math.abs(rotationDeg);
  const hasRot = absRot > 4.0 && Math.abs(absRot - 360) > 4.0;

  let kind: PatternTransformKind = 'translation';
  if (hasRot && hasScale) kind = 'rotation_and_scale';
  else if (hasScale) kind = 'uniform_scale';
  else if (hasRot) kind = 'rotation';
  else if (gridHint) kind = 'grid_repeat';

  return { kind, rotationDeg, mirrored: false };
}

function solveScaledOrthogonalProcrustes(
  srcCentered: Point[],
  dstCentered: Point[],
  scaleFactor: number,
  reflectX: boolean,
): {
  cosT: number;
  sinT: number;
  rmsPx: number;
} {
  const n = srcCentered.length;
  const transformedSrc = reflectX
    ? [...srcCentered].reverse().map((p) => ({ x: -p.x, y: p.y }))
    : srcCentered;

  let bestScore = Infinity;
  let bestShift = 0;
  let bestCos = 1;
  let bestSin = 0;

  for (let shift = 0; shift < n; shift += 2) {
    let a = 0;
    let b = 0;
    for (let k = 0; k < n; k++) {
      const p = transformedSrc[(k + shift) % n];
      const q = dstCentered[k];
      a += p.x * q.x + p.y * q.y;
      b += p.x * q.y - p.y * q.x;
    }
    const norm = Math.hypot(a, b);
    if (norm < 1e-8) continue;
    const cosA = a / norm;
    const sinA = b / norm;
    let errSq = 0;
    for (let k = 0; k < n; k += 2) {
      const p = transformedSrc[(k + shift) % n];
      const q = dstCentered[k];
      const rx = scaleFactor * (cosA * p.x - sinA * p.y) - q.x;
      const ry = scaleFactor * (sinA * p.x + cosA * p.y) - q.y;
      errSq += rx * rx + ry * ry;
    }
    if (errSq < bestScore) {
      bestScore = errSq;
      bestShift = shift;
      bestCos = cosA;
      bestSin = sinA;
    }
  }

  // Fine neighbor shift search (±1)
  for (const delta of [-1, 1]) {
    const shift = (bestShift + delta + n) % n;
    let a = 0;
    let b = 0;
    for (let k = 0; k < n; k++) {
      const p = transformedSrc[(k + shift) % n];
      const q = dstCentered[k];
      a += p.x * q.x + p.y * q.y;
      b += p.x * q.y - p.y * q.x;
    }
    const norm = Math.hypot(a, b);
    if (norm < 1e-8) continue;
    const cosA = a / norm;
    const sinA = b / norm;
    let errSq = 0;
    for (let k = 0; k < n; k++) {
      const p = transformedSrc[(k + shift) % n];
      const q = dstCentered[k];
      const rx = scaleFactor * (cosA * p.x - sinA * p.y) - q.x;
      const ry = scaleFactor * (sinA * p.x + cosA * p.y) - q.y;
      errSq += rx * rx + ry * ry;
    }
    if (errSq < bestScore) {
      bestScore = errSq;
      bestCos = cosA;
      bestSin = sinA;
    }
  }

  // Exact symmetric segment-distance refinement around winning angle
  const baseTheta = Math.atan2(bestSin, bestCos);
  let winnerCos = bestCos;
  let winnerSin = bestSin;
  let winnerRms = Infinity;

  for (const offDeg of [-2.0, -0.8, 0, 0.8, 2.0]) {
    const th = baseTheta + (offDeg * Math.PI) / 180;
    const c = Math.cos(th);
    const s = Math.sin(th);
    let sumSq = 0;
    for (let k = 0; k < n; k += 2) {
      const p = transformedSrc[k];
      const px = scaleFactor * (c * p.x - s * p.y);
      const py = scaleFactor * (s * p.x + c * p.y);
      let minD2 = Infinity;
      for (let j = 0; j < n; j++) {
        const d2 = pointToSegDistSq({ x: px, y: py }, dstCentered[j], dstCentered[(j + 1) % n]);
        if (d2 < minD2) minD2 = d2;
      }
      sumSq += minD2;
    }
    const rms = Math.sqrt(sumSq / (n / 2));
    if (rms < winnerRms) {
      winnerRms = rms;
      winnerCos = c;
      winnerSin = s;
    }
  }

  return { cosT: winnerCos, sinT: winnerSin, rmsPx: winnerRms };
}

function buildWorldMatrixFromCentered(
  cx0: number,
  cy0: number,
  cx1: number,
  cy1: number,
  cosT: number,
  sinT: number,
  scaleFactor: number,
  reflectX: boolean,
): Matrix2D {
  const s = scaleFactor;
  // linear: R(theta) * S(scale) * (reflectX ? [-1,0,0,1] : I)
  const a = s * (reflectX ? -cosT : cosT);
  const b = s * (reflectX ? -sinT : sinT);
  const c = s * -sinT;
  const d = s * cosT;
  const e = cx1 - (a * cx0 + c * cy0);
  const f = cy1 - (b * cx0 + d * cy0);
  return [a, b, c, d, e, f];
}

export function alignPatternPairEvidence(
  a: PatternDescriptor,
  b: PatternDescriptor,
  preprocessed: CncPreprocessResult,
  gridHint = false,
): PairAlignmentResult {
  const noMatch: PairAlignmentResult = {
    matched: false,
    similarity: 0,
    contourSim: 0,
    patchNcc: 0,
    patchIoU: 0,
    bestMatrixPxToB: identityMatrix(),
    thetaRad: 0,
    scaleFactor: 1,
    mirrored: false,
    transformKind: 'translation',
    rmsPx: Infinity,
  };

  const aspectRatio = Math.min(a.aspect, b.aspect) / Math.max(1e-5, Math.max(a.aspect, b.aspect));
  const rawScale = b.charRad / Math.max(1e-5, a.charRad);
  const scaleFactor = Math.abs(rawScale - 1) <= 0.06 ? 1 : rawScale;
  if (scaleFactor < 0.45 || scaleFactor > 2.22 || aspectRatio < 0.68) {
    return noMatch;
  }

  // Compare compactness & solidity softly (allow partial missing petal / degradation up to ~0.22)
  if (Math.abs(a.compactness - b.compactness) > 0.24 || Math.abs(a.solidity - b.solidity) > 0.22) {
    return noMatch;
  }

  const radCorr = radialSignatureBestCorrelation(a.radialSig, b.radialSig);
  if (Math.max(radCorr.directCorr, radCorr.mirroredCorr) < 0.62) {
    return noMatch;
  }

  // Evaluate Proper (det > 0) and Improper/Mirrored (det < 0) alignments
  const proper = solveScaledOrthogonalProcrustes(a.centered, b.centered, scaleFactor, false);
  const properMat = buildWorldMatrixFromCentered(
    a.cx,
    a.cy,
    b.cx,
    b.cy,
    proper.cosT,
    proper.sinT,
    scaleFactor,
    false,
  );
  const properNormErr = proper.rmsPx / Math.max(5, b.charRad);
  const properContourSim = clamp01(1 - properNormErr * 3.1);

  const improper = solveScaledOrthogonalProcrustes(a.centered, b.centered, scaleFactor, true);
  const improperMat = buildWorldMatrixFromCentered(
    a.cx,
    a.cy,
    b.cx,
    b.cy,
    improper.cosT,
    improper.sinT,
    scaleFactor,
    true,
  );
  const improperNormErr = improper.rmsPx / Math.max(5, b.charRad);
  const improperContourSim = clamp01(1 - improperNormErr * 3.1);

  // Measure normalized image similarity on best proper & improper candidates
  const properPatch = properContourSim >= 0.45 ? measurePatchSimilarity(a, b, properMat, preprocessed) : { ncc: 0, iou: 0 };
  const improperPatch = improperContourSim >= 0.45 ? measurePatchSimilarity(a, b, improperMat, preprocessed) : { ncc: 0, iou: 0 };

  const properCombined = clamp01(
    0.48 * properContourSim + 0.26 * properPatch.ncc + 0.16 * properPatch.iou + 0.10 * radCorr.directCorr,
  );
  const improperCombined = clamp01(
    0.48 * improperContourSim + 0.26 * improperPatch.ncc + 0.16 * improperPatch.iou + 0.10 * radCorr.mirroredCorr,
  );

  // NO UNWANTED MIRRORING SAFEGUARD:
  // Only select reflection if it beats proper translation+rotation by a genuine asymmetry margin!
  const useMirrored =
    improperCombined > properCombined + 0.045 &&
    improperContourSim > properContourSim + 0.04;

  const chosenSim = useMirrored ? improperCombined : properCombined;
  const chosenContour = useMirrored ? improperContourSim : properContourSim;
  const chosenPatch = useMirrored ? improperPatch : properPatch;
  const chosenMat = useMirrored ? improperMat : properMat;
  const chosenRms = useMirrored ? improper.rmsPx : proper.rmsPx;
  const chosenCos = useMirrored ? improper.cosT : proper.cosT;
  const chosenSin = useMirrored ? improper.sinT : proper.sinT;

  const tMeta = classifyTransformFromMatrix(chosenMat, scaleFactor, gridHint);

  // Require joint contour + patch agreement (reject crisp unrelated shapes early)
  const holeDiff = Math.abs(a.unit.holePolys.length - b.unit.holePolys.length);
  const minSim = holeDiff === 0 ? 0.77 : 0.80;
  const matched =
    chosenSim >= minSim &&
    chosenContour >= 0.68 &&
    (chosenPatch.iou >= 0.62 || chosenPatch.ncc >= 0.68);

  return {
    matched,
    similarity: round3(chosenSim),
    contourSim: round3(chosenContour),
    patchNcc: round3(chosenPatch.ncc),
    patchIoU: round3(chosenPatch.iou),
    bestMatrixPxToB: chosenMat,
    thetaRad: Math.atan2(chosenSin, chosenCos),
    scaleFactor: round3(scaleFactor),
    mirrored: useMirrored,
    mirrorAxis: tMeta.mirrorAxis,
    transformKind: tMeta.kind,
    rmsPx: round3(chosenRms),
  };
}

export function discoverPatternClusters(params: {
  units: PatternCandidateUnit[];
  preprocessed: CncPreprocessResult;
  toolkit: PatternToolkit;
  isPlainCircle: (u: PatternCandidateUnit) => boolean;
  gridInfo?: PeriodicGridInfo | null;
}): DiscoveredPatternCluster[] {
  const { units, preprocessed, toolkit, isPlainCircle, gridInfo } = params;
  const eligible = units.filter((u) => u.outerPts && !isPlainCircle(u));
  if (eligible.length < 2) return [];

  const descMap = new Map<number, PatternDescriptor>();
  for (const u of eligible) {
    const desc = buildPatternDescriptor(u, preprocessed, toolkit);
    if (desc) descMap.set(u.unitId, desc);
  }

  const assigned = new Set<number>();
  const clusters: DiscoveredPatternCluster[] = [];

  for (let i = 0; i < eligible.length; i++) {
    const uA = eligible[i];
    if (assigned.has(uA.unitId)) continue;
    const dA = descMap.get(uA.unitId);
    if (!dA) continue;

    const cluster: PatternCandidateUnit[] = [uA];
    const sims: number[] = [];
    const pairMap = new Map<string, PairAlignmentResult>();

    for (let j = i + 1; j < eligible.length; j++) {
      const uB = eligible[j];
      if (assigned.has(uB.unitId)) continue;
      const dB = descMap.get(uB.unitId);
      if (!dB) continue;

      let gridHint = false;
      if (gridInfo && gridInfo.dxPx > 4 && gridInfo.dyPx > 4) {
        const dxGrid = Math.abs(dB.cx - dA.cx) / gridInfo.dxPx;
        const dyGrid = Math.abs(dB.cy - dA.cy) / gridInfo.dyPx;
        if (
          Math.abs(dxGrid - Math.round(dxGrid)) <= 0.12 &&
          Math.abs(dyGrid - Math.round(dyGrid)) <= 0.12
        ) {
          gridHint = true;
        }
      }

      const align = alignPatternPairEvidence(dA, dB, preprocessed, gridHint);
      if (align.matched) {
        cluster.push(uB);
        sims.push(align.similarity);
        pairMap.set(`${uA.unitId}:${uB.unitId}`, align);
      }
    }

    if (cluster.length >= 2) {
      for (const m of cluster) assigned.add(m.unitId);
      const avgSimilarity = sims.reduce((s, v) => s + v, 0) / Math.max(1, sims.length);
      clusters.push({
        units: cluster,
        avgSimilarity: round3(avgSimilarity),
        pairMatrixMap: pairMap,
      });
    }
  }

  return clusters;
}

function rasterizeContoursLocalMask(
  loopsPx: Array<{ pts: Point[]; isHole: boolean }>,
  x0: number,
  y0: number,
  w: number,
  h: number,
): Uint8Array {
  const mask = new Uint8Array(w * h);
  const paintPoly = (pts: Point[], val: 0 | 1) => {
    if (pts.length < 3) return;
    for (let ly = 0; ly < h; ly++) {
      const sy = y0 + ly + 0.5;
      const xs: number[] = [];
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i];
        const b = pts[(i + 1) % pts.length];
        if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
          xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const sx0 = Math.max(0, Math.ceil(xs[k] - x0 - 0.5));
        const sx1 = Math.min(w - 1, Math.floor(xs[k + 1] - x0 - 0.5));
        const row = ly * w;
        for (let lx = sx0; lx <= sx1; lx++) {
          mask[row + lx] = val;
        }
      }
    }
  };
  for (const lp of loopsPx) if (!lp.isHole) paintPoly(lp.pts, 1);
  for (const lp of loopsPx) if (lp.isHole) paintPoly(lp.pts, 0);
  return mask;
}

function sampleContourSegmentsToPtsPx(
  segs: ContourSegment[],
  scaleMm: number,
): Point[] {
  const pts: Point[] = [];
  const invScale = 1 / Math.max(1e-6, scaleMm);
  for (const seg of segs) {
    if (seg.kind === 'line') {
      pts.push({ x: seg.from.x * invScale, y: seg.from.y * invScale });
    } else if (seg.kind === 'circular_arc') {
      let a0 = seg.startAngleRad;
      let a1 = seg.endAngleRad;
      let dA = a1 - a0;
      if (seg.sweep && dA < 0) dA += Math.PI * 2;
      if (!seg.sweep && dA > 0) dA -= Math.PI * 2;
      const steps = Math.max(4, Math.ceil(Math.abs(dA) / 0.2));
      for (let k = 0; k < steps; k++) {
        const th = a0 + (k / steps) * dA;
        pts.push({
          x: (seg.cx + seg.r * Math.cos(th)) * invScale,
          y: (seg.cy + seg.r * Math.sin(th)) * invScale,
        });
      }
    } else if (seg.kind === 'quadratic_bezier') {
      const steps = 6;
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        const mt = 1 - t;
        pts.push({
          x: (mt * mt * seg.from.x + 2 * mt * t * seg.cp.x + t * t * seg.to.x) * invScale,
          y: (mt * mt * seg.from.y + 2 * mt * t * seg.cp.y + t * t * seg.to.y) * invScale,
        });
      }
    } else {
      const steps = 6;
      for (let k = 0; k < steps; k++) {
        const t = k / steps;
        const mt = 1 - t;
        const mt2 = mt * mt;
        const t2 = t * t;
        pts.push({
          x:
            (mt2 * mt * seg.from.x +
              3 * mt2 * t * seg.cp1.x +
              3 * mt * t2 * seg.cp2.x +
              t2 * t * seg.to.x) *
            invScale,
          y:
            (mt2 * mt * seg.from.y +
              3 * mt2 * t * seg.cp1.y +
              3 * mt * t2 * seg.cp2.y +
              t2 * t * seg.to.y) *
            invScale,
        });
      }
    }
  }
  return pts;
}

function primitivesToRasterMaskLoops(
  prims: PrimitiveGeometryEntity[],
  scaleMm: number,
): Array<{ pts: Point[]; isHole: boolean }> {
  const out: Array<{ pts: Point[]; isHole: boolean }> = [];
  const invScale = 1 / Math.max(1e-6, scaleMm);
  const hasOuter = prims.some(
    (p) => p.layer === 'outer_perimeter' || p.layer === 'outer_profile',
  );
  for (const p of prims) {
    const isHole = hasOuter && (p.layer === 'inner_pockets' || p.layer === 'holes');
    if (p.kind === 'circle') {
      const pts: Point[] = [];
      const steps = 36;
      for (let k = 0; k < steps; k++) {
        const th = (k / steps) * Math.PI * 2;
        pts.push({
          x: (p.cx + p.r * Math.cos(th)) * invScale,
          y: (p.cy + p.r * Math.sin(th)) * invScale,
        });
      }
      out.push({ pts, isHole });
    } else if (p.kind === 'contour' && p.closed) {
      out.push({ pts: sampleContourSegmentsToPtsPx(p.segments, scaleMm), isHole });
    }
  }
  return out;
}

function verifyMaskAgainstRaster(
  loopsPx: Array<{ pts: Point[]; isHole: boolean }>,
  unit: PatternCandidateUnit,
  preprocessed: CncPreprocessResult,
): { iou: number; crispMismatchFrac: number; fgRatio: number } {
  const pad = Math.max(4, Math.round(preprocessed.upscaleFactor * 4));
  let x0 = Math.floor(unit.minX) - pad;
  let y0 = Math.floor(unit.minY) - pad;
  let x1 = Math.ceil(unit.maxX) + pad;
  let y1 = Math.ceil(unit.maxY) + pad;
  for (const lp of loopsPx) {
    for (const p of lp.pts) {
      if (Math.floor(p.x) - 2 < x0) x0 = Math.floor(p.x) - 2;
      if (Math.floor(p.y) - 2 < y0) y0 = Math.floor(p.y) - 2;
      if (Math.ceil(p.x) + 2 > x1) x1 = Math.ceil(p.x) + 2;
      if (Math.ceil(p.y) + 2 > y1) y1 = Math.ceil(p.y) + 2;
    }
  }
  x0 = Math.max(0, x0);
  y0 = Math.max(0, y0);
  x1 = Math.min(preprocessed.width - 1, x1);
  y1 = Math.min(preprocessed.height - 1, y1);
  const w = Math.max(1, x1 - x0 + 1);
  const h = Math.max(1, y1 - y0 + 1);

  const vecMask = rasterizeContoursLocalMask(loopsPx, x0, y0, w, h);
  let inter = 0;
  let union = 0;
  let vecFg = 0;
  let rastFg = 0;
  let xorCount = 0;
  let strongXorCount = 0;

  for (let ly = 0; ly < h; ly++) {
    const gy = y0 + ly;
    const rowOff = gy * preprocessed.width;
    const vRow = ly * w;
    for (let lx = 0; lx < w; lx++) {
      const gx = x0 + lx;
      const v = vecMask[vRow + lx] > 0;
      const r = preprocessed.binaryMask[rowOff + gx] > 0;
      if (v) vecFg++;
      if (r) rastFg++;
      if (v && r) inter++;
      if (v || r) {
        union++;
        if (v !== r) {
          xorCount++;
          // Check if disagreement pixel is deep interior (not 1px edge anti-aliasing)
          let sameNeighborCount = 0;
          if (gx > 0 && preprocessed.binaryMask[rowOff + gx - 1] > 0 === r) sameNeighborCount++;
          if (gx + 1 < preprocessed.width && preprocessed.binaryMask[rowOff + gx + 1] > 0 === r) sameNeighborCount++;
          if (gy > 0 && preprocessed.binaryMask[(gy - 1) * preprocessed.width + gx] > 0 === r) sameNeighborCount++;
          if (gy + 1 < preprocessed.height && preprocessed.binaryMask[(gy + 1) * preprocessed.width + gx] > 0 === r) sameNeighborCount++;
          if (sameNeighborCount === 4) strongXorCount++;
        }
      }
    }
  }

  const iou = union > 0 ? inter / union : 0;
  const crispMismatchFrac = union > 0 ? strongXorCount / union : 0;
  const fgRatio = rastFg > 0 ? Math.min(vecFg, rastFg) / Math.max(vecFg, rastFg) : 0;
  void xorCount;
  return {
    iou: round3(iou),
    crispMismatchFrac: round3(crispMismatchFrac),
    fgRatio: round3(fgRatio),
  };
}

function formatTransformHumanLabel(kind: PatternTransformKind): string {
  switch (kind) {
    case 'translation':
      return 'Translation';
    case 'rotation':
      return 'Rotation';
    case 'mirror_x':
      return 'Mirror X';
    case 'mirror_y':
      return 'Mirror Y';
    case 'mirror_diag':
      return 'Mirror Diagonal';
    case 'uniform_scale':
      return 'Uniform Scale';
    case 'rotation_and_scale':
      return 'Rotation + Scale';
    case 'rotational_array':
      return 'Rotational Symmetry';
    case 'grid_repeat':
      return 'Periodic Grid';
    default:
      return 'Repeated Motif';
  }
}

export interface ReconstructPatternRegionParams {
  regionId: number;
  regionType: RegionType;
  units: PatternCandidateUnit[];
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  epsCad: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  features: RegionFeatures;
  toolkit: PatternToolkit;
  srcRef: SourceRegionRef;
  disabledByUser: boolean;
  gridInfo?: PeriodicGridInfo | null;
  nextId: (prefix: string) => string;
  attachRegionMetadata: <T extends PrimitiveGeometryEntity>(
    ent: T,
    confidenceOverride?: number,
  ) => T;
}

export interface ReconstructPatternRegionResult {
  primitives: PrimitiveGeometryEntity[];
  nonPrimitives: GeometryEntity[];
  scoreContours: ContourEntity[];
  closedCutContours: ContourEntity[];
  relationships: GeometryRelationship[];
  confidences: number[];
  diagnostic: PatternGroupDiagnostic;
}

function buildStageAPrimitivesForUnit(params: {
  unit: PatternCandidateUnit;
  regionId: number;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  epsCad: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  useOrganic: boolean;
  upscaleFactor: number;
  toolkit: PatternToolkit;
  nextId: (prefix: string) => string;
  attachRegionMetadata: <T extends PrimitiveGeometryEntity>(
    ent: T,
    confidenceOverride?: number,
  ) => T;
}): {
  prims: PrimitiveGeometryEntity[];
  scoreContours: ContourEntity[];
} {
  const {
    unit,
    regionId,
    scaleMm,
    geomScaleMm,
    decimals,
    epsCad,
    angleSnap,
    snapHoleDiameters,
    useOrganic,
    upscaleFactor,
    toolkit,
    nextId,
    attachRegionMetadata,
  } = params;
  const prims: PrimitiveGeometryEntity[] = [];
  const scoreContours: ContourEntity[] = [];

  if (unit.outerPts && unit.outerPts.length >= 3) {
    const outerSegs = useOrganic
      ? toolkit.fitOrganicClosedLoop(
          unit.outerPts,
          scaleMm,
          upscaleFactor,
          decimals,
          angleSnap,
          'ccw',
          geomScaleMm,
        ).segments
      : (() => {
          const built = toolkit.buildPathWithArcs(
            unit.outerPts,
            true,
            scaleMm,
            epsCad,
            upscaleFactor,
            decimals,
            angleSnap,
            'ccw',
            false,
            geomScaleMm,
          );
          return built.segments.length > 0
            ? built.segments
            : toolkit.pointsToContourSegments(built.polyPoints ?? unit.outerPts, scaleMm, true);
        })();
    const outerCnt = toolkit.buildCanonicalContourEntity({
      id: nextId(`r${regionId}-p-outer`),
      segments: outerSegs,
      closed: true,
      layer: 'outer_perimeter',
      winding: 'ccw',
      confidence: 0.92,
    });
    if (outerCnt) prims.push(attachRegionMetadata(outerCnt, 0.92));
  }

  for (const hole of unit.holePolys) {
    const fit = fitCircleTaubin(hole.pts);
    if (fit && fit.r >= 3 && fit.maxError <= Math.max(2.0, fit.r * 0.055)) {
      let rMm = fit.r * scaleMm;
      let snappedFromMm: number | undefined;
      if (snapHoleDiameters) {
        const snapped = snapMetricHoleDiameter(rMm, 0.15);
        if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
        rMm = snapped.radiusMm;
      }
      const conf = toolkit.circleFitConfidence(fit);
      const cEnt = createCircleEntity(
        nextId(`r${regionId}-p-hcir`),
        {
          cx: fit.cx * scaleMm,
          cy: fit.cy * scaleMm,
          r: rMm,
          layer: 'inner_pockets',
        },
        {
          confidence: conf,
          ...(snappedFromMm
            ? {
                manufacturing: {
                  layer: 'inner_pockets',
                  operationType: 'cut_inner',
                  kerfSide: 'inside',
                  diameterSnappedFromMm: snappedFromMm,
                },
              }
            : {}),
        },
      );
      prims.push(attachRegionMetadata(cEnt, conf));
    } else {
      const hBuilt = toolkit.buildPathWithArcs(
        hole.pts,
        true,
        scaleMm,
        epsCad,
        upscaleFactor,
        decimals,
        angleSnap,
        'cw',
        useOrganic,
        geomScaleMm,
      );
      const hCnt = toolkit.buildCanonicalContourEntity({
        id: nextId(`r${regionId}-p-hole`),
        segments:
          hBuilt.segments.length > 0
            ? hBuilt.segments
            : toolkit.pointsToContourSegments(hBuilt.polyPoints ?? hole.pts, scaleMm, true),
        closed: true,
        layer: 'inner_pockets',
        winding: 'cw',
        confidence: 0.9,
      });
      if (hCnt) prims.push(attachRegionMetadata(hCnt, 0.9));
    }
  }

  for (const ch of unit.openChains) {
    if (ch.length < 2) continue;
    const chBuilt = toolkit.buildPathWithArcs(
      ch,
      false,
      scaleMm,
      epsCad,
      upscaleFactor,
      decimals,
      angleSnap,
      undefined,
      useOrganic,
      geomScaleMm,
    );
    const chCnt = toolkit.buildCanonicalContourEntity({
      id: nextId(`r${regionId}-p-vein`),
      segments:
        chBuilt.segments.length > 0
          ? chBuilt.segments
          : toolkit.pointsToContourSegments(chBuilt.polyPoints ?? ch, scaleMm, false),
      closed: false,
      layer: 'centerlines_score',
      confidence: 0.88,
    });
    if (chCnt) {
      const tagged = attachRegionMetadata(chCnt, 0.88);
      prims.push(tagged);
      scoreContours.push(tagged);
    }
  }

  return { prims, scoreContours };
}

/**
 * Reconstructs a pattern family via:
 *  - Multi-factor exemplar selection (edge clarity, completeness, topology stability, ambiguity penalty, resolution, consensus)
 *  - Stage A independent geometry per instance
 *  - Stage B canonical MotifDefinition (with optional hierarchical nested sub-motifs) + affine InstanceEntity transforms
 *  - Post-propagation raster IoU verification preserving authentic non-identical variants while recovering missing/noisy details.
 */
export function reconstructPatternRegion(
  params: ReconstructPatternRegionParams,
): ReconstructPatternRegionResult {
  const {
    regionId,
    regionType,
    units,
    preprocessed,
    scaleMm,
    geomScaleMm,
    decimals,
    epsCad,
    angleSnap,
    snapHoleDiameters,
    features,
    toolkit,
    srcRef,
    disabledByUser,
    gridInfo,
    nextId,
    attachRegionMetadata,
  } = params;

  const groupId = `Pattern Group ${regionId}`;
  const repeatedGroupId = `motif-grp-${regionId}`;
  const useOrganic = features.lineCurveRatio < 0.62;

  const descriptors = units
    .map((u) => buildPatternDescriptor(u, preprocessed, toolkit))
    .filter((d): d is PatternDescriptor => Boolean(d));

  // Fallback guard if < 2 valid descriptors
  if (descriptors.length < 2) {
    const prims: PrimitiveGeometryEntity[] = [];
    const scoreContours: ContourEntity[] = [];
    const closedCutContours: ContourEntity[] = [];
    for (const u of units) {
      const stageA = buildStageAPrimitivesForUnit({
        unit: u,
        regionId,
        scaleMm,
        geomScaleMm,
        decimals,
        epsCad,
        angleSnap,
        snapHoleDiameters,
        useOrganic,
        upscaleFactor: preprocessed.upscaleFactor,
        toolkit,
        nextId,
        attachRegionMetadata,
      });
      for (const p of stageA.prims) {
        prims.push(p);
        if (p.kind === 'contour' && (p.layer === 'outer_perimeter' || p.layer === 'inner_pockets')) {
          closedCutContours.push(p);
        }
      }
      scoreContours.push(...stageA.scoreContours);
    }
    return {
      primitives: prims,
      nonPrimitives: [],
      scoreContours,
      closedCutContours,
      relationships: [],
      confidences: [0.85],
      diagnostic: {
        groupId,
        regionId,
        patternKind: 'motif_family',
        instanceCount: units.length,
        convergedCount: 0,
        preservedVariantCount: units.length,
        recoveredDetailCount: 0,
        dominantTransform: 'translation',
        transformLabel: 'Independent',
        exemplarInstanceIndex: 1,
        exemplarUnitId: units[0]?.unitId ?? 0,
        exemplarScore: 0.75,
        confidence: 0.75,
        isHierarchical: false,
        subMotifCount: 0,
        disabledByUser,
        formattedSummary: `${groupId} · Instances: ${units.length} · Independent`,
        instances: [],
      },
    };
  }

  // Reference upper-quartile metrics (so incomplete/missing-detail copies don't drag down cluster target)
  const sortedAreas = [...descriptors].map((d) => d.area).sort((a, b) => a - b);
  const q75Area = sortedAreas[Math.min(sortedAreas.length - 1, Math.floor(sortedAreas.length * 0.75))];
  const sortedSolidity = [...descriptors].map((d) => d.solidity).sort((a, b) => a - b);
  const q75Solidity =
    sortedSolidity[Math.min(sortedSolidity.length - 1, Math.floor(sortedSolidity.length * 0.75))];
  const holeCounts = descriptors.map((d) => d.unit.holePolys.length).sort((a, b) => a - b);
  const modeHoleCount = holeCounts[Math.min(holeCounts.length - 1, Math.floor(holeCounts.length * 0.65))];

  // Pairwise similarity matrix inside group for consensus scoring
  const n = descriptors.length;
  const consensusMean = new Float64Array(n);
  const pairCache = new Map<string, PairAlignmentResult>();
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let cnt = 0;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const al = alignPatternPairEvidence(descriptors[i], descriptors[j], preprocessed, Boolean(gridInfo));
      pairCache.set(`${i}:${j}`, al);
      sum += al.similarity;
      cnt++;
    }
    consensusMean[i] = cnt > 0 ? sum / cnt : 1;
  }

  // Multi-factor Exemplar Quality Scoring
  const exemplarMetrics = descriptors.map((d, idx) => {
    const areaComp = clamp01(1 - Math.abs(d.area - q75Area) / Math.max(10, q75Area * 0.45));
    const holeComp =
      modeHoleCount > 0
        ? d.unit.holePolys.length >= modeHoleCount
          ? 1
          : clamp01(d.unit.holePolys.length / modeHoleCount) * 0.65
        : d.unit.holePolys.length === 0
          ? 1
          : 0.85;
    const solidComp = clamp01(1 - Math.max(0, q75Solidity - d.solidity) * 3.0);
    const completeness = round3(
      0.42 * areaComp + 0.34 * holeComp + 0.14 * d.inkCoverageRatio + 0.10 * solidComp,
    );
    const topologyStability = round3(
      clamp01(
        (d.unit.holePolys.length === modeHoleCount ? 0.88 : 0.62) +
          (d.edgeClarity > 0.65 ? 0.12 : 0),
      ),
    );
    const exemplarScore = round3(
      clamp01(
        0.26 * d.edgeClarity +
          0.24 * completeness +
          0.16 * topologyStability +
          0.14 * d.resolutionScore +
          0.12 * consensusMean[idx] +
          0.08 * d.geometryHealth -
          0.24 * d.ambiguityPenalty,
      ),
    );
    return {
      completeness,
      topologyStability,
      consensusAgreement: round3(consensusMean[idx]),
      exemplarScore,
    };
  });

  // Select best exemplar (highest exemplarScore; tie-break edgeClarity & lowest ambiguity)
  let exemplarIdx = 0;
  for (let i = 1; i < n; i++) {
    const a = exemplarMetrics[i];
    const b = exemplarMetrics[exemplarIdx];
    if (
      a.exemplarScore > b.exemplarScore + 0.002 ||
      (Math.abs(a.exemplarScore - b.exemplarScore) <= 0.002 &&
        descriptors[i].edgeClarity - descriptors[i].ambiguityPenalty >
          descriptors[exemplarIdx].edgeClarity - descriptors[exemplarIdx].ambiguityPenalty)
    ) {
      exemplarIdx = i;
    }
  }
  const exDesc = descriptors[exemplarIdx];
  const exMetrics = exemplarMetrics[exemplarIdx];

  // Stage A: Reconstruct every unit independently first
  const stageAList = descriptors.map((d) =>
    buildStageAPrimitivesForUnit({
      unit: d.unit,
      regionId,
      scaleMm,
      geomScaleMm,
      decimals,
      epsCad,
      angleSnap,
      snapHoleDiameters,
      useOrganic,
      upscaleFactor: preprocessed.upscaleFactor,
      toolkit,
      nextId,
      attachRegionMetadata,
    }),
  );

  // If disabled by user, emit Stage A geometry directly without propagation
  if (disabledByUser) {
    const primitives: PrimitiveGeometryEntity[] = [];
    const scoreContours: ContourEntity[] = [];
    const closedCutContours: ContourEntity[] = [];
    const instanceDiags: PatternInstanceDiagnostic[] = [];

    for (let i = 0; i < n; i++) {
      const d = descriptors[i];
      const stageA = stageAList[i];
      for (const p of stageA.prims) {
        primitives.push(p);
        if (p.kind === 'contour' && (p.layer === 'outer_perimeter' || p.layer === 'inner_pockets')) {
          closedCutContours.push(p);
        }
      }
      scoreContours.push(...stageA.scoreContours);
      const loops = primitivesToRasterMaskLoops(stageA.prims, scaleMm);
      const chk = verifyMaskAgainstRaster(loops, d.unit, preprocessed);
      instanceDiags.push({
        instanceId: stageA.prims[0]?.id ?? `r${regionId}-u${d.unit.unitId}`,
        instanceIndex: i + 1,
        sourceUnitId: d.unit.unitId,
        status: i === exemplarIdx ? 'exemplar' : 'variant_preserved',
        exemplarScore: exemplarMetrics[i].exemplarScore,
        edgeClarity: d.edgeClarity,
        completeness: exemplarMetrics[i].completeness,
        topologyStability: exemplarMetrics[i].topologyStability,
        ambiguityPenalty: d.ambiguityPenalty,
        consensusAgreement: exemplarMetrics[i].consensusAgreement,
        prePropagationSimilarity: i === exemplarIdx ? 1 : (pairCache.get(`${exemplarIdx}:${i}`)?.similarity ?? 0.9),
        postPropagationIoU: chk.iou,
        postPropagationContourScore: 1,
        transformKind: 'translation',
        rotationDeg: 0,
        scaleFactor: 1,
        mirrored: false,
        bboxMm: {
          x: round3(d.unit.minX * scaleMm),
          y: round3(d.unit.minY * scaleMm),
          w: round3((d.unit.maxX - d.unit.minX) * scaleMm),
          h: round3((d.unit.maxY - d.unit.minY) * scaleMm),
        },
        reason: 'Pattern normalization disabled by user',
      });
    }

    const formattedSummary = `${groupId} · Instances: ${n} · Disabled (Stage A preserved) · Exemplar: Instance ${exemplarIdx + 1} · Confidence: ${exMetrics.exemplarScore.toFixed(2)}`;
    return {
      primitives,
      nonPrimitives: [],
      scoreContours,
      closedCutContours,
      relationships: [],
      confidences: [0.88],
      diagnostic: {
        groupId,
        regionId,
        patternKind: 'motif_family',
        instanceCount: n,
        convergedCount: 0,
        preservedVariantCount: n,
        recoveredDetailCount: 0,
        dominantTransform: 'translation',
        transformLabel: 'Disabled by user',
        exemplarInstanceIndex: exemplarIdx + 1,
        exemplarUnitId: exDesc.unit.unitId,
        exemplarScore: exMetrics.exemplarScore,
        confidence: round3(exMetrics.exemplarScore),
        isHierarchical: false,
        subMotifCount: 0,
        disabledByUser: true,
        gridDetected: gridInfo
          ? {
              cols: gridInfo.cols,
              rows: gridInfo.rows,
              dxMm: round3(gridInfo.dxMm),
              dyMm: round3(gridInfo.dyMm),
            }
          : null,
        formattedSummary,
        instances: instanceDiags,
      },
    };
  }

  // Stage B: Build canonical centered MotifDefinition from winning exemplar
  // Centered at (0, 0) in mm so rotation/reflection/scale matrices apply cleanly around motif origin!
  const exStageA = stageAList[exemplarIdx];
  const exCxMm = exDesc.cx * scaleMm;
  const exCyMm = exDesc.cy * scaleMm;
  const toLocalMat = translationMatrix(-exCxMm, -exCyMm);

  const centeredPrims: PrimitiveGeometryEntity[] = exStageA.prims.map((p, idx) =>
    transformPrimitiveEntity(
      p,
      toLocalMat,
      `${nextId(`r${regionId}-proto-p${idx + 1}`)}`,
    ),
  );

  // Check if exemplar has >= 3 congruent sub-motifs inside (hierarchical PatternEngine support!)
  // e.g. repeated flower petals/hole cutouts around center or repeated radial veins
  const nonPrimitives: GeometryEntity[] = [];
  const primitives: PrimitiveGeometryEntity[] = [];
  const scoreContours: ContourEntity[] = [];
  const closedCutContours: ContourEntity[] = [];
  const relationships: GeometryRelationship[] = [];

  const innerHolePrims = centeredPrims.filter((p) => p.layer === 'inner_pockets' && p.kind === 'contour');
  let isHierarchical = false;
  let subMotifCount = 0;

  let protoSourceId = '';
  let protoEntForVerif: PrimitiveGeometryEntity[] = centeredPrims;

  if (centeredPrims.length === 1 && centeredPrims[0].kind === 'contour') {
    // Simple single-contour motif -> emit canonical ContourEntity prototype (keeps flat simple IR)
    const protoId = nextId(`r${regionId}-motif-proto`);
    const p0: ContourEntity = {
      ...(attachRegionMetadata(centeredPrims[0], 0.94) as ContourEntity),
      id: protoId,
      parentId: '__proto__',
      semantic: {
        ...centeredPrims[0].semantic,
        role: 'motif_master',
        repeatedGroupId,
        winding: 'ccw',
      },
    };
    nonPrimitives.push(p0);
    protoSourceId = protoId;
    protoEntForVerif = [p0];
  } else {
    // Composite / Hierarchical prototype wrapped in GroupEntity
    const groupProtoId = nextId(`r${regionId}-motif-grp`);
    const childIds: string[] = [];

    // Try sub-motif congruence clustering across >= 3 inner contoured cutouts around (0, 0)
    const nonInnerHoles = centeredPrims.filter((p) => !(p.layer === 'inner_pockets' && p.kind === 'contour'));
    let subHandled = false;

    if (innerHolePrims.length >= 3) {
      const holePolysMm = innerHolePrims.map((hp) =>
        sampleContourSegmentsToPtsPx((hp as ContourEntity).segments, 1),
      );
      const normSub = normalizeRepeatedShapes(holePolysMm, { upscaleFactor: 1 });
      if (normSub.clusterCount >= 1 && normSub.replacedCount >= 3) {
        const subProtoRaw = innerHolePrims[0] as ContourEntity;
        const subPts0 = holePolysMm[0];
        let sx0 = 0;
        let sy0 = 0;
        for (const q of subPts0) {
          sx0 += q.x;
          sy0 += q.y;
        }
        sx0 /= Math.max(1, subPts0.length);
        sy0 /= Math.max(1, subPts0.length);
        const subSamples0 = resampleClosedLocal(
          subPts0.map((q) => ({ x: q.x - sx0, y: q.y - sy0 })),
          SAMPLE_N,
        );

        const subId = nextId(`r${regionId}-submotif-proto`);
        const subProto = transformPrimitiveEntity(
          subProtoRaw,
          translationMatrix(-sx0, -sy0),
          subId,
        );
        subProto.parentId = '__proto__';
        subProto.semantic = {
          ...subProto.semantic,
          role: 'motif_master',
          repeatedGroupId: `${repeatedGroupId}-sub`,
        };
        nonPrimitives.push(attachRegionMetadata(subProto, 0.93));

        const subInstIds: string[] = [];
        for (let hi = 0; hi < innerHolePrims.length; hi++) {
          const hPts = holePolysMm[hi];
          let hx = 0;
          let hy = 0;
          for (const q of hPts) {
            hx += q.x;
            hy += q.y;
          }
          hx /= Math.max(1, hPts.length);
          hy /= Math.max(1, hPts.length);
          let ang = 0;
          if (hi > 0) {
            const hCentered = resampleClosedLocal(
              hPts.map((q) => ({ x: q.x - hx, y: q.y - hy })),
              SAMPLE_N,
            );
            const pro = solveScaledOrthogonalProcrustes(subSamples0, hCentered, 1, false);
            ang = Math.atan2(pro.sinT, pro.cosT);
          }
          const mSub = multiplyMatrices(translationMatrix(hx, hy), rotationMatrix(ang));
          const subInstId = nextId(`r${regionId}-submotif-inst`);
          subInstIds.push(subInstId);
          nonPrimitives.push({
            id: subInstId,
            kind: 'instance',
            layer: 'inner_pockets',
            parentId: '__proto__',
            sourceId: subId,
            transform: mSub,
            confidence: 0.92,
            sourceRegion: { ...srcRef },
            semantic: {
              role: 'motif_instance',
              repeatedGroupId: `${repeatedGroupId}-sub`,
            },
            manufacturing: {
              layer: 'inner_pockets',
              operationType: 'cut_inner',
              kerfSide: 'inside',
            },
          });
          childIds.push(subInstId);
          relationships.push({
            id: `rel-subinst-${subInstId}`,
            type: 'instance_of',
            sourceId: subInstId,
            targetId: subId,
          });
        }
        isHierarchical = true;
        subMotifCount = subInstIds.length;
        subHandled = true;
      }
    }

    const directChildren = subHandled ? nonInnerHoles : centeredPrims;
    for (const cp of directChildren) {
      const cid = nextId(`r${regionId}-grpchild`);
      const childProto = {
        ...attachRegionMetadata(cp, 0.93),
        id: cid,
        parentId: '__proto__',
      };
      nonPrimitives.push(childProto);
      childIds.push(cid);
    }

    const grp: GroupEntity = {
      id: groupProtoId,
      kind: 'group',
      name: `motif-proto-${regionId}`,
      layer: 'outer_perimeter',
      parentId: '__proto__',
      transform: identityMatrix(),
      childIds,
      confidence: exMetrics.exemplarScore,
      sourceRegion: { ...srcRef },
      semantic: {
        role: 'motif_master',
        repeatedGroupId,
      },
      manufacturing: {
        layer: 'outer_perimeter',
        operationType: 'cut_outer',
        kerfSide: 'outside',
      },
    };
    nonPrimitives.push(grp);
    protoSourceId = groupProtoId;
    protoEntForVerif = centeredPrims;
  }

  // Transform canonical prototype onto each instance & verify post-propagation against source raster!
  const instanceDiags: PatternInstanceDiagnostic[] = [];
  const emittedInstanceIds: Array<{ id: string; mirrored: boolean }> = [];
  const propagatedWorldCentersMm: Array<{ x: number; y: number; rotDeg: number }> = [];
  const transformVotes = new Map<PatternTransformKind, number>();
  let convergedCount = 0;
  let preservedVariantCount = 0;
  let recoveredDetailCount = 0;

  for (let i = 0; i < n; i++) {
    const d = descriptors[i];
    const stageA = stageAList[i];
    const stageALoops = primitivesToRasterMaskLoops(stageA.prims, scaleMm);
    const stageAChk = verifyMaskAgainstRaster(stageALoops, d.unit, preprocessed);

    let matrixMm: Matrix2D;
    let tKind: PatternTransformKind = 'translation';
    let rotDeg = 0;
    let sFactor = 1;
    let mirrored = false;
    let mirrorAxis: 'x' | 'y' | 'diag' | undefined;
    let preSim = 1;
    let contourAgreement = 1;

    if (i === exemplarIdx) {
      matrixMm = translationMatrix(exCxMm, exCyMm);
    } else {
      const align = alignPatternPairEvidence(exDesc, d, preprocessed, Boolean(gridInfo));
      preSim = align.similarity;
      contourAgreement = align.contourSim;
      sFactor = align.scaleFactor;
      mirrored = align.mirrored;
      mirrorAxis = align.mirrorAxis;
      tKind = align.transformKind;

      // Map centered exemplar (0, 0) in mm -> world(d) in mm:
      // exDesc -> world(d) in px was bestMatrixPxToB = [a, b, c, d, e_px, f_px].
      // Since local centered proto was shifted by (-exCxMm, -exCyMm), translation is simply instance centroid (d.cx * scaleMm, d.cy * scaleMm)!
      const mPx = align.bestMatrixPxToB;
      matrixMm = [
        mPx[0],
        mPx[1],
        mPx[2],
        mPx[3],
        d.cx * scaleMm,
        d.cy * scaleMm,
      ];
      const meta = classifyTransformFromMatrix(matrixMm, sFactor, Boolean(gridInfo));
      rotDeg = meta.rotationDeg;
      if (align.matched) {
        tKind = meta.kind;
      }
    }

    // Build transformed preview loops in pixel coords to run Post-Propagation Raster Verification
    const worldPreviewPrims = protoEntForVerif.map((pe) =>
      transformPrimitiveEntity(pe, matrixMm, `${pe.id}-chk`),
    );
    const propLoops = primitivesToRasterMaskLoops(worldPreviewPrims, scaleMm);
    const propChk = verifyMaskAgainstRaster(propLoops, d.unit, preprocessed);

    let status: PatternInstanceStatus;
    let reason: string | undefined;

    if (i === exemplarIdx) {
      status = 'exemplar';
    } else {
      // Decide cleanly between propagating canonical exemplar vs preserving genuine variant!
      const missingHolesInStageA = exDesc.unit.holePolys.length > d.unit.holePolys.length;
      const stageADegraded =
        exemplarMetrics[i].completeness < 0.90 ||
        d.ambiguityPenalty > 0.16 ||
        d.edgeClarity < exDesc.edgeClarity - 0.06 ||
        missingHolesInStageA;

      const stageACrispVariant =
        d.edgeClarity >= 0.65 &&
        d.ambiguityPenalty <= 0.19 &&
        ((stageAChk.iou > propChk.iou + 0.032 && propChk.crispMismatchFrac > 0.05) ||
          (propChk.iou < 0.78 && stageAChk.iou >= 0.82));

      if (stageACrispVariant && !stageADegraded) {
        status = 'variant_preserved';
        reason = `Authentic geometry differs cleanly (Stage A IoU ${stageAChk.iou.toFixed(2)} vs propagated ${propChk.iou.toFixed(2)})`;
      } else if (propChk.iou >= 0.72 && (stageADegraded || propChk.iou >= stageAChk.iou - 0.03)) {
        status =
          missingHolesInStageA ||
          exemplarMetrics[i].completeness < 0.91 ||
          d.area / Math.max(1e-5, exDesc.area * sFactor * sFactor) < 0.92
            ? 'recovered_detail'
            : 'propagated';
        if (status === 'recovered_detail') {
          reason = 'Recovered missing or degraded details from stronger exemplar';
        }
      } else {
        status = 'variant_preserved';
        reason = `Raster verification favored independent Stage A (${stageAChk.iou.toFixed(2)} vs ${propChk.iou.toFixed(2)})`;
      }
    }

    if (status === 'variant_preserved') {
      preservedVariantCount++;
      for (const p of stageA.prims) {
        const tagged = {
          ...p,
          semantic: {
            ...p.semantic,
            repeatedGroupId,
          },
        };
        primitives.push(tagged);
        if (tagged.kind === 'contour' && (tagged.layer === 'outer_perimeter' || tagged.layer === 'inner_pockets')) {
          closedCutContours.push(tagged);
        }
      }
      scoreContours.push(...stageA.scoreContours);
      instanceDiags.push({
        instanceId: stageA.prims[0]?.id ?? `r${regionId}-var-${i + 1}`,
        instanceIndex: i + 1,
        sourceUnitId: d.unit.unitId,
        status,
        exemplarScore: exemplarMetrics[i].exemplarScore,
        edgeClarity: d.edgeClarity,
        completeness: exemplarMetrics[i].completeness,
        topologyStability: exemplarMetrics[i].topologyStability,
        ambiguityPenalty: d.ambiguityPenalty,
        consensusAgreement: exemplarMetrics[i].consensusAgreement,
        prePropagationSimilarity: preSim,
        postPropagationIoU: stageAChk.iou,
        postPropagationContourScore: contourAgreement,
        transformKind: tKind,
        rotationDeg: rotDeg,
        scaleFactor: sFactor,
        mirrored,
        mirrorAxis,
        bboxMm: {
          x: round3(d.unit.minX * scaleMm),
          y: round3(d.unit.minY * scaleMm),
          w: round3((d.unit.maxX - d.unit.minX) * scaleMm),
          h: round3((d.unit.maxY - d.unit.minY) * scaleMm),
        },
        reason,
      });
      continue;
    }

    convergedCount++;
    if (status === 'recovered_detail') recoveredDetailCount++;
    if (i !== exemplarIdx) {
      transformVotes.set(tKind, (transformVotes.get(tKind) ?? 0) + 1);
    }

    const instId = nextId(`r${regionId}-motif-inst`);
    emittedInstanceIds.push({ id: instId, mirrored });
    propagatedWorldCentersMm.push({ x: d.cx * scaleMm, y: d.cy * scaleMm, rotDeg });

    nonPrimitives.push({
      id: instId,
      kind: 'instance',
      layer: 'outer_perimeter',
      sourceId: protoSourceId,
      transform: matrixMm,
      mirrored,
      confidence: round3(Math.max(0.84, propChk.iou)),
      sourceRegion: {
        xPx: Math.round(d.unit.minX),
        yPx: Math.round(d.unit.minY),
        wPx: Math.max(1, Math.round(d.unit.maxX - d.unit.minX)),
        hPx: Math.max(1, Math.round(d.unit.maxY - d.unit.minY)),
        regionId,
        regionType,
        specialist: 'PatternEngine',
      },
      semantic: {
        role: status === 'exemplar' ? 'motif_master' : 'motif_instance',
        repeatedGroupId,
      },
      manufacturing: {
        layer: 'outer_perimeter',
        operationType: 'cut_outer',
        kerfSide: 'outside',
      },
    });

    relationships.push({
      id: `rel-inst-${instId}`,
      type: 'instance_of',
      sourceId: instId,
      targetId: protoSourceId,
    });

    instanceDiags.push({
      instanceId: instId,
      instanceIndex: i + 1,
      sourceUnitId: d.unit.unitId,
      status,
      exemplarScore: exemplarMetrics[i].exemplarScore,
      edgeClarity: d.edgeClarity,
      completeness: exemplarMetrics[i].completeness,
      topologyStability: exemplarMetrics[i].topologyStability,
      ambiguityPenalty: d.ambiguityPenalty,
      consensusAgreement: exemplarMetrics[i].consensusAgreement,
      prePropagationSimilarity: preSim,
      postPropagationIoU: propChk.iou,
      postPropagationContourScore: contourAgreement,
      transformKind: i === exemplarIdx ? 'translation' : tKind,
      rotationDeg: i === exemplarIdx ? 0 : rotDeg,
      scaleFactor: i === exemplarIdx ? 1 : sFactor,
      mirrored: i === exemplarIdx ? false : mirrored,
      mirrorAxis: i === exemplarIdx ? undefined : mirrorAxis,
      bboxMm: {
        x: round3(d.unit.minX * scaleMm),
        y: round3(d.unit.minY * scaleMm),
        w: round3((d.unit.maxX - d.unit.minX) * scaleMm),
        h: round3((d.unit.maxY - d.unit.minY) * scaleMm),
      },
      reason,
    });
  }

  // Emit repeated / mirrored relationships anchored from exemplar instance
  const masterInst = emittedInstanceIds.find((_, idx) => instanceDiags.filter((x) => x.status !== 'variant_preserved')[idx]?.status === 'exemplar') ?? emittedInstanceIds[0];
  if (masterInst) {
    for (const item of emittedInstanceIds) {
      if (item.id === masterInst.id) continue;
      relationships.push({
        id: `rel-rep-${masterInst.id}-${item.id}`,
        type: item.mirrored ? 'mirrored' : 'repeated',
        sourceId: masterInst.id,
        targetId: item.id,
        metadata: { groupId: repeatedGroupId },
      });
    }
  }

  // Detect rotational array around a shared center when >= 3 rotated instances lie on a ring
  let rotationalSymmetryCenterMm: Point | undefined;
  let dominantTransform: PatternTransformKind = 'translation';
  let topVotes = -1;
  for (const [k, v] of transformVotes.entries()) {
    if (v > topVotes) {
      topVotes = v;
      dominantTransform = k;
    }
  }

  if (propagatedWorldCentersMm.length >= 3 && dominantTransform === 'rotation') {
    let meanX = 0;
    let meanY = 0;
    for (const c of propagatedWorldCentersMm) {
      meanX += c.x;
      meanY += c.y;
    }
    meanX /= propagatedWorldCentersMm.length;
    meanY /= propagatedWorldCentersMm.length;
    const radii = propagatedWorldCentersMm.map((c) => Math.hypot(c.x - meanX, c.y - meanY));
    const meanR = radii.reduce((s, r) => s + r, 0) / radii.length;
    const maxRDev = Math.max(...radii.map((r) => Math.abs(r - meanR)));
    if (meanR >= 5 && maxRDev / meanR <= 0.1) {
      rotationalSymmetryCenterMm = { x: round3(meanX), y: round3(meanY) };
      dominantTransform = 'rotational_array';
    }
  } else if (gridInfo && dominantTransform === 'translation' && convergedCount >= 3) {
    dominantTransform = 'grid_repeat';
  }

  const convergedIous = instanceDiags
    .filter((ins) => ins.status !== 'variant_preserved')
    .map((ins) => ins.postPropagationIoU);
  const avgIoU =
    convergedIous.length > 0
      ? convergedIous.reduce((s, v) => s + v, 0) / convergedIous.length
      : exMetrics.exemplarScore;
  const groupConfidence = round3(clamp01(0.45 * exMetrics.exemplarScore + 0.55 * avgIoU));
  const transformLabel = formatTransformHumanLabel(dominantTransform);
  const formattedSummary = `${groupId} · Instances: ${n} · Transformation: ${transformLabel} · Exemplar: Instance ${exemplarIdx + 1} · Confidence: ${groupConfidence.toFixed(2)}`;

  const confidences = instanceDiags.map((ins) => round3(Math.max(0.82, ins.postPropagationIoU)));

  return {
    primitives,
    nonPrimitives,
    scoreContours,
    closedCutContours,
    relationships,
    confidences,
    diagnostic: {
      groupId,
      regionId,
      patternKind: 'motif_family',
      instanceCount: n,
      convergedCount,
      preservedVariantCount,
      recoveredDetailCount,
      dominantTransform,
      transformLabel,
      exemplarInstanceIndex: exemplarIdx + 1,
      exemplarUnitId: exDesc.unit.unitId,
      exemplarScore: exMetrics.exemplarScore,
      confidence: groupConfidence,
      isHierarchical,
      subMotifCount,
      disabledByUser: false,
      gridDetected: gridInfo
        ? {
            cols: gridInfo.cols,
            rows: gridInfo.rows,
            dxMm: round3(gridInfo.dxMm),
            dyMm: round3(gridInfo.dyMm),
          }
        : null,
      rotationalSymmetryCenterMm,
      formattedSummary,
      instances: instanceDiags,
    },
  };
}

/**
 * Reconstructs equal-radius circular bore/hole pattern arrays using multi-factor exemplar selection
 * while emitting clean exact `CircleEntity` primitives for downstream CAD/DXF `CIRCLE` fidelity.
 */
export function reconstructCircleArrayPattern(params: {
  regionId: number;
  regionType: RegionType;
  units: PatternCandidateUnit[];
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  epsCad: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  toolkit: PatternToolkit;
  disabledByUser: boolean;
  nextId: (prefix: string) => string;
  attachRegionMetadata: <T extends PrimitiveGeometryEntity>(
    ent: T,
    confidenceOverride?: number,
  ) => T;
}): {
  primitives: PrimitiveGeometryEntity[];
  closedCutContours: ContourEntity[];
  relationships: GeometryRelationship[];
  confidences: number[];
  diagnostic: PatternGroupDiagnostic | null;
} {
  const {
    regionId,
    units,
    preprocessed,
    scaleMm,
    geomScaleMm,
    decimals,
    epsCad,
    angleSnap,
    snapHoleDiameters,
    toolkit,
    disabledByUser,
    nextId,
    attachRegionMetadata,
  } = params;

  const prims: PrimitiveGeometryEntity[] = [];
  const closedCutContours: ContourEntity[] = [];
  const relationships: GeometryRelationship[] = [];
  const confidences: number[] = [];

  interface CircleCand {
    unit: PatternCandidateUnit;
    pts: Point[];
    desc: PatternDescriptor | null;
    fit: {
      cx: number;
      cy: number;
      r: number;
      rmsError: number;
      maxError: number;
      inlierRatio: number;
      inlierRmsError: number;
    } | null;
    rawRadiusMm: number;
    snappedRadiusMm: number;
    snappedFromMm?: number;
    exemplarScore: number;
    conf: number;
  }

  const cands: CircleCand[] = [];
  for (const u of units) {
    if (!u.outerPts || u.outerPts.length < 3) continue;
    const desc = buildPatternDescriptor(u, preprocessed, toolkit);
    const fit = fitRobustCircleWithInliers(u.outerPts);
    const baseConf = fit ? toolkit.circleFitConfidence(fit) : 0.85;
    const conf = fit ? round3(baseConf * (0.4 + 0.6 * fit.inlierRatio)) : 0.85;
    const rawRadiusMm = fit ? fit.r * scaleMm : ((u.maxX - u.minX + u.maxY - u.minY) * 0.25) * scaleMm;
    let snappedRadiusMm = rawRadiusMm;
    let snappedFromMm: number | undefined;
    if (snapHoleDiameters && fit) {
      const snapped = snapMetricHoleDiameter(rawRadiusMm, 0.15);
      if (snapped.snappedDiameterMm !== null) snappedFromMm = rawRadiusMm * 2;
      snappedRadiusMm = snapped.radiusMm;
    }
    const edgeClarity = desc?.edgeClarity ?? 0.8;
    const ambig = desc?.ambiguityPenalty ?? 0.1;
    const circHealth = fit
      ? clamp01(1 - fit.rmsError / Math.max(1.5, fit.r * 0.08)) * fit.inlierRatio
      : 0.7;
    const exemplarScore = round3(clamp01(0.45 * circHealth + 0.35 * edgeClarity + 0.2 * conf - 0.25 * ambig));
    cands.push({
      unit: u,
      pts: u.outerPts,
      desc,
      fit,
      rawRadiusMm,
      snappedRadiusMm,
      snappedFromMm,
      exemplarScore,
      conf,
    });
  }

  if (cands.length === 0) {
    return { primitives: [], closedCutContours: [], relationships: [], confidences: [], diagnostic: null };
  }

  // Pick cleanest circular bore exemplar
  let bestIdx = 0;
  for (let i = 1; i < cands.length; i++) {
    if (cands[i].exemplarScore > cands[bestIdx].exemplarScore) bestIdx = i;
  }
  const ex = cands[bestIdx];
  const exRadiusMm = ex.snappedRadiusMm;
  const instanceDiags: PatternInstanceDiagnostic[] = [];
  const emittedCircleIds: string[] = [];
  let converged = 0;
  let preserved = 0;

  for (let i = 0; i < cands.length; i++) {
    const c = cands[i];
    const rDiffRatio = Math.abs(c.rawRadiusMm - exRadiusMm) / Math.max(1e-4, exRadiusMm);
    const inliersClean = Boolean(c.fit && c.fit.inlierRatio >= 0.65 && c.fit.inlierRmsError <= Math.max(1.2, c.fit.r * 0.035));
    const useExRadius =
      !disabledByUser &&
      c.fit &&
      (i === bestIdx || rDiffRatio <= 0.12 || c.conf < ex.conf - 0.03);

    const chosenRadiusMm = useExRadius ? exRadiusMm : c.snappedRadiusMm;
    const isVariant = !disabledByUser && !useExRadius && c.fit !== null;

    if (c.fit && c.fit.r >= 3 && (useExRadius || inliersClean || c.fit.maxError <= Math.max(2.2, c.fit.r * 0.06))) {
      const cEnt = createCircleEntity(
        nextId(`r${regionId}-cir`),
        {
          cx: c.fit.cx * scaleMm,
          cy: c.fit.cy * scaleMm,
          r: chosenRadiusMm,
          layer: 'inner_pockets',
        },
        {
          confidence: c.conf,
          semantic: {
            role: 'hole',
            repeatedGroupId: `circle-grp-${regionId}`,
          },
          ...(c.snappedFromMm
            ? {
                manufacturing: {
                  layer: 'inner_pockets',
                  operationType: 'cut_inner',
                  kerfSide: 'inside',
                  diameterSnappedFromMm: c.snappedFromMm,
                },
              }
            : {}),
        },
      );
      const tagged = attachRegionMetadata(cEnt, c.conf);
      prims.push(tagged);
      emittedCircleIds.push(tagged.id);
      confidences.push(c.conf);

      const chk = verifyMaskAgainstRaster(primitivesToRasterMaskLoops([tagged], scaleMm), c.unit, preprocessed);
      const status: PatternInstanceStatus = disabledByUser
        ? i === bestIdx
          ? 'exemplar'
          : 'variant_preserved'
        : i === bestIdx
          ? 'exemplar'
          : isVariant
            ? 'variant_preserved'
            : c.fit.inlierRatio < 0.96 || c.fit.maxError > ex.fit!.maxError * 1.4
              ? 'recovered_detail'
              : 'propagated';
      if (status === 'variant_preserved') preserved++;
      else converged++;

      instanceDiags.push({
        instanceId: tagged.id,
        instanceIndex: i + 1,
        sourceUnitId: c.unit.unitId,
        status,
        exemplarScore: c.exemplarScore,
        edgeClarity: c.desc?.edgeClarity ?? 0.85,
        completeness: 1,
        topologyStability: 1,
        ambiguityPenalty: c.desc?.ambiguityPenalty ?? 0.08,
        consensusAgreement: 0.96,
        prePropagationSimilarity: round3(Math.max(0, 1 - rDiffRatio)),
        postPropagationIoU: chk.iou,
        postPropagationContourScore: round3(c.conf),
        transformKind: 'translation',
        rotationDeg: 0,
        scaleFactor: 1,
        mirrored: false,
        bboxMm: {
          x: round3(c.unit.minX * scaleMm),
          y: round3(c.unit.minY * scaleMm),
          w: round3((c.unit.maxX - c.unit.minX) * scaleMm),
          h: round3((c.unit.maxY - c.unit.minY) * scaleMm),
        },
      });
    } else {
      const built = toolkit.buildPathWithArcs(
        c.pts,
        true,
        scaleMm,
        epsCad,
        preprocessed.upscaleFactor,
        decimals,
        angleSnap,
        'cw',
        false,
        geomScaleMm,
      );
      const cnt = toolkit.buildCanonicalContourEntity({
        id: nextId(`r${regionId}-arc`),
        segments:
          built.segments.length > 0
            ? built.segments
            : toolkit.pointsToContourSegments(c.pts, scaleMm, true),
        closed: true,
        layer: 'inner_pockets',
        winding: 'cw',
        confidence: 0.9,
      });
      if (cnt) {
        const tagged = attachRegionMetadata(cnt, 0.9);
        prims.push(tagged);
        closedCutContours.push(tagged);
        emittedCircleIds.push(tagged.id);
        confidences.push(0.9);
      }
      preserved++;
    }
  }

  const masterId = emittedCircleIds[bestIdx] ?? emittedCircleIds[0];
  if (!disabledByUser && masterId && emittedCircleIds.length >= 2) {
    for (let i = 0; i < emittedCircleIds.length; i++) {
      if (i === bestIdx || emittedCircleIds[i] === masterId) continue;
      relationships.push({
        id: `rel-cir-${masterId}-${emittedCircleIds[i]}`,
        type: 'equal_geometry',
        sourceId: masterId,
        targetId: emittedCircleIds[i],
        metadata: { groupId: `circle-grp-${regionId}`, diameterMm: round3(exRadiusMm * 2) },
      });
    }
  }

  if (cands.length < 2) {
    return { primitives: prims, closedCutContours, relationships, confidences, diagnostic: null };
  }

  const groupId = `Pattern Group ${regionId}`;
  const avgIoU =
    instanceDiags.length > 0
      ? instanceDiags.reduce((s, ins) => s + ins.postPropagationIoU, 0) / instanceDiags.length
      : 0.92;
  const conf = round3(clamp01(0.45 * ex.exemplarScore + 0.55 * avgIoU));

  return {
    primitives: prims,
    closedCutContours,
    relationships,
    confidences,
    diagnostic: {
      groupId,
      regionId,
      patternKind: 'circle_array',
      instanceCount: cands.length,
      convergedCount: converged,
      preservedVariantCount: preserved,
      recoveredDetailCount: instanceDiags.filter((x) => x.status === 'recovered_detail').length,
      dominantTransform: 'translation',
      transformLabel: disabledByUser ? 'Disabled by user' : 'Equal Circle Array',
      exemplarInstanceIndex: bestIdx + 1,
      exemplarUnitId: ex.unit.unitId,
      exemplarScore: ex.exemplarScore,
      confidence: conf,
      isHierarchical: false,
      subMotifCount: 0,
      disabledByUser,
      formattedSummary: `${groupId} · Instances: ${cands.length} · Transformation: ${disabledByUser ? 'Disabled (Stage A)' : 'Equal Circle Array'} · Exemplar: Instance ${bestIdx + 1} · Confidence: ${conf.toFixed(2)}`,
      instances: instanceDiags,
    },
  };
}

/**
 * Summarizes repeated character/digit clusters discovered inside a Typography region
 * so repeated letters/numbers also surface cleanly in Pattern Reconstruction diagnostics.
 */
export function buildTypographyPatternDiagnostics(
  typoDiag: TextRegionDiagnostic,
  baseGroupNumberStart: number,
): PatternGroupDiagnostic[] {
  const byGroup = new Map<string, typeof typoDiag.glyphs>();
  for (const g of typoDiag.glyphs) {
    if (!g.repeatedGroupId) continue;
    const arr = byGroup.get(g.repeatedGroupId) ?? [];
    arr.push(g);
    byGroup.set(g.repeatedGroupId, arr);
  }
  const out: PatternGroupDiagnostic[] = [];
  let seq = baseGroupNumberStart;
  for (const [, glyphs] of byGroup.entries()) {
    if (glyphs.length < 2) continue;
    const groupId = `Pattern Group ${seq++}`;
    let exIdx = glyphs.findIndex((g) => g.geometrySource === 'raster_topology');
    if (exIdx < 0) exIdx = 0;
    const avgIoU =
      glyphs.reduce((s, g) => s + (g.rasterFidelityIoU ?? g.confidence), 0) / glyphs.length;
    const conf = round3(clamp01(avgIoU));
    const instances: PatternInstanceDiagnostic[] = glyphs.map((g, i) => ({
      instanceId: g.glyphId,
      instanceIndex: i + 1,
      sourceUnitId: i + 1,
      status:
        i === exIdx
          ? 'exemplar'
          : g.geometrySource === 'exemplar_reuse'
            ? 'propagated'
            : 'variant_preserved',
      exemplarScore: round3(g.confidence),
      edgeClarity: round3(g.confidence),
      completeness: 1,
      topologyStability: 1,
      ambiguityPenalty: round3(Math.max(0, 1 - g.confidence) * 0.4),
      consensusAgreement: round3(avgIoU),
      prePropagationSimilarity: round3(avgIoU),
      postPropagationIoU: round3(g.rasterFidelityIoU ?? g.confidence),
      postPropagationContourScore: round3(g.confidence),
      transformKind: 'translation',
      rotationDeg: 0,
      scaleFactor: 1,
      mirrored: false,
      bboxMm: g.bboxMm,
    }));
    out.push({
      groupId,
      regionId: typoDiag.regionId,
      patternKind: 'typography_repeat',
      instanceCount: glyphs.length,
      convergedCount: instances.filter((x) => x.status !== 'variant_preserved').length,
      preservedVariantCount: instances.filter((x) => x.status === 'variant_preserved').length,
      recoveredDetailCount: 0,
      dominantTransform: 'translation',
      transformLabel: 'Translation (Repeated Glyph)',
      exemplarInstanceIndex: exIdx + 1,
      exemplarUnitId: exIdx + 1,
      exemplarScore: round3(glyphs[exIdx].confidence),
      confidence: conf,
      isHierarchical: false,
      subMotifCount: 0,
      disabledByUser: false,
      formattedSummary: `${groupId} · Instances: ${glyphs.length} · Transformation: Translation (Repeated Glyph) · Exemplar: Instance ${exIdx + 1} · Confidence: ${conf.toFixed(2)}`,
      instances,
    });
  }
  return out;
}
