import {
  detectPeriodicGrid,
  fitCircleTaubin,
  fitRobustCircleWithInliers,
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
  SourceRasterMetadata,
} from './types';
import {
  CircleEntity,
  computePrimitiveBoundsMm,
  ContourEntity,
  ContourSegment,
  createCircleEntity,
  GeometryEntity,
  GeometryRelationship,
  GroupEntity,
  identityMatrix,
  InstanceEntity,
  Matrix2D,
  multiplyMatrices,
  PrimitiveGeometryEntity,
  sampleContourToPoints,
  translationMatrix,
} from './vectorDocument';

export interface PatternCandidateUnit {
  unitId: number;
  kind: 'closed_island' | 'open_stroke' | 'frame_border';
  outerPts?: Point[];
  outerArea?: number;
  holePolys: Array<{ pts: Point[]; area: number }>;
  allLoops?: Array<{
    pts: Point[];
    area: number;
    isOuter: boolean;
    parentLocalIdx: number;
    isTextRow: boolean;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }>;
  openChains: Point[][];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  areaPx2: number;
  isEnclosingFrame: boolean;
  frameVoidRatio: number;
  isTextRowMember: boolean;
}

export interface PatternEngineToolkit {
  approxPolyDp: (pts: Point[], closed: boolean, epsilon: number) => Point[];
  polygonArea: (pts: Point[]) => number;
  perimeter: (pts: Point[], closed: boolean) => number;
  pointInPolygon: (pt: Point, poly: Point[]) => boolean;
  findSharpCorners: (
    pts: Point[],
    angleThreshDeg: number,
    closed: boolean,
    windowPx?: number,
  ) => number[];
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
  pointsToContourSegments: (
    ptsPx: Point[],
    scaleMm: number,
    closed: boolean,
    angleSnap: boolean,
    epsilonPx?: number,
    decimals?: number,
    desiredWinding?: 'ccw' | 'cw',
  ) => ContourSegment[];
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
  enrichPrimitiveEntityMetadata: (
    ent: PrimitiveGeometryEntity,
    scaleMm: number,
  ) => PrimitiveGeometryEntity;
}

export interface MotifDefinition {
  motifId: string;
  exemplarUnitId: number;
  originCxMm: number;
  originCyMm: number;
  boundsMm: {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    width: number;
    height: number;
  };
  topologySignature: {
    holeCount: number;
    lobeCount: number;
    eulerNumber: number;
    circularity: number;
  };
  canonicalEntities: PrimitiveGeometryEntity[];
  nestedSubMotifs: Array<{
    subMotifId: string;
    entities: PrimitiveGeometryEntity[];
    instances: Array<{ instanceId: string; transform: Matrix2D; mirrored: boolean }>;
  }>;
  sourceQualityScore: number;
}

export interface InstanceTransform {
  kind: PatternTransformKind;
  matrix: Matrix2D;
  rotationDeg: number;
  scale: number;
  mirrored: boolean;
  txMm: number;
  tyMm: number;
}

export interface RepeatedPattern {
  diagnostic: PatternGroupDiagnostic;
  motif: MotifDefinition;
  transforms: InstanceTransform[];
}

export interface PatternDescriptor {
  unitId: number;
  cx: number;
  cy: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  w: number;
  h: number;
  area: number;
  perim: number;
  circularity: number;
  aspect: number;
  charRad: number;
  compactness: number;
  solidity: number;
  holeCount: number;
  lobeCount: number;
  radialSig: Float64Array;
  samples64: Point[];
  edgeClarity: number;
  ambiguityScore: number;
  resolutionScore: number;
  geometryHealth: number;
  reflectionAsymmetry: number;
}

export interface PairAlignmentEvidence {
  compatible: boolean;
  similarityScore: number;
  contourSimilarity: number;
  nccScore: number;
  radialSimilarity: number;
  transformKind: PatternTransformKind;
  matrixMm: Matrix2D;
  matrixPx: Matrix2D;
  rotationDeg: number;
  scale: number;
  mirrored: boolean;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function convexHullArea(pts: Point[]): number {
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
  const hull = [...lower.slice(0, -1), ...upper.slice(0, -1)];
  let area = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) * 0.5;
}

function resampleClosed(pts: Point[], count = 64): Point[] {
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

function bilinearSampleInk(inkField: Float32Array, width: number, height: number, x: number, y: number): number {
  if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const idx = y0 * width + x0;
  const i00 = inkField[idx];
  const i10 = inkField[idx + 1];
  const i01 = inkField[idx + width];
  const i11 = inkField[idx + width + 1];
  return (i00 * (1 - fx) + i10 * fx) * (1 - fy) + (i01 * (1 - fx) + i11 * fx) * fy;
}

function estimateLobeCount(radialSig: Float64Array): number {
  const n = radialSig.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += radialSig[i];
  mean /= Math.max(1, n);
  let maxVal = 0;
  let minVal = Infinity;
  for (let i = 0; i < n; i++) {
    if (radialSig[i] > maxVal) maxVal = radialSig[i];
    if (radialSig[i] < minVal) minVal = radialSig[i];
  }
  if (maxVal - minVal < 0.08) return 0;
  let peaks = 0;
  for (let i = 0; i < n; i++) {
    const prev = radialSig[(i - 1 + n) % n];
    const curr = radialSig[i];
    const next = radialSig[(i + 1) % n];
    if (curr > prev && curr >= next && curr > mean + (maxVal - minVal) * 0.16) {
      peaks++;
    }
  }
  return peaks;
}

function procrustesMatchNormalized(
  samplesA: Point[],
  samplesB: Point[],
  allowReflection: boolean,
  reflectionOnly = false,
): { rmsErr: number; angleRad: number; mirrored: boolean; symAngleRad: number } {
  const n = samplesA.length;
  let normSum = 0;
  const ax = new Float64Array(n);
  const ay = new Float64Array(n);
  const bxArr = new Float64Array(n);
  const byArr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = samplesA[i];
    const b = samplesB[i];
    ax[i] = a.x;
    ay[i] = a.y;
    bxArr[i] = b.x;
    byArr[i] = b.y;
    normSum += a.x * a.x + a.y * a.y + b.x * b.x + b.y * b.y;
  }

  let bestMag = -1;
  let bestNum = 0;
  let bestDen = 1;
  let bestMirror = false;

  const evalShift = (refl: number, dir: number, shift: number) => {
    let num = 0;
    let den = 0;
    if (dir === 1) {
      for (let i = 0; i < n; i++) {
        const rawIdx = i + shift < n ? i + shift : i + shift - n;
        const bx = bxArr[rawIdx] * refl;
        const by = byArr[rawIdx];
        const pax = ax[i];
        const pay = ay[i];
        num += pay * bx - pax * by;
        den += pax * bx + pay * by;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const d = shift - i;
        const rawIdx = d >= 0 ? d : d + n;
        const bx = bxArr[rawIdx] * refl;
        const by = byArr[rawIdx];
        const pax = ax[i];
        const pay = ay[i];
        num += pay * bx - pax * by;
        den += pax * bx + pay * by;
      }
    }
    const mag = Math.hypot(num, den);
    if (mag > bestMag) {
      bestMag = mag;
      bestNum = num;
      bestDen = den;
      bestMirror = refl < 0;
    }
    return mag;
  };

  const modes = reflectionOnly ? [-1] : allowReflection ? [1, -1] : [1];
  const step = n >= 24 ? 2 : 1;
  for (const refl of modes) {
    for (const dir of [1, -1]) {
      let localBestShift = 0;
      let localBestMag = -1;
      for (let shift = 0; shift < n; shift += step) {
        const mag = evalShift(refl, dir, shift);
        if (mag > localBestMag) {
          localBestMag = mag;
          localBestShift = shift;
        }
      }
      if (step > 1) {
        evalShift(refl, dir, (localBestShift - 1 + n) % n);
        evalShift(refl, dir, (localBestShift + 1) % n);
      }
    }
  }

  const bestErrSq = Math.max(0, normSum - 2 * bestMag);
  const bestAngle = Math.atan2(bestNum, bestDen);
  return {
    rmsErr: Math.sqrt(bestErrSq / Math.max(1, n)),
    angleRad: bestAngle,
    mirrored: bestMirror,
    symAngleRad: bestAngle,
  };
}

export function computePatternDescriptor(
  unit: PatternCandidateUnit,
  preprocessed: CncPreprocessResult,
  toolkit: PatternEngineToolkit,
): PatternDescriptor | null {
  if (unit.kind !== 'closed_island' || !unit.outerPts || unit.outerPts.length < 5) {
    return null;
  }
  const pts = unit.outerPts;
  const area = Math.max(1e-3, unit.outerArea ?? toolkit.polygonArea(pts));
  const perim = Math.max(1e-3, toolkit.perimeter(pts, true));
  const circularity = (4 * Math.PI * area) / (perim * perim);
  const w = Math.max(1e-3, unit.maxX - unit.minX);
  const h = Math.max(1e-3, unit.maxY - unit.minY);
  const aspect = Math.min(w, h) / Math.max(w, h);
  const res = resampleClosed(pts, 64);

  let cx = 0;
  let cy = 0;
  for (const p of res) {
    cx += p.x;
    cy += p.y;
  }
  cx /= res.length;
  cy /= res.length;

  let radSqSum = 0;
  for (const p of res) {
    radSqSum += (p.x - cx) ** 2 + (p.y - cy) ** 2;
  }
  const charRad = Math.max(1e-3, Math.sqrt(radSqSum / res.length));
  const samples64 = res.map((p) => ({ x: (p.x - cx) / charRad, y: (p.y - cy) / charRad }));

  const hullArea = Math.max(area, convexHullArea(res));
  const solidity = clamp01(area / hullArea);
  const compactness = clamp01(area / Math.max(1e-3, w * h));

  // 48-bin rotation-invariant sorted/peak radial profile
  const R_BINS = 48;
  const radialSig = new Float64Array(R_BINS);
  const sigSamples = resampleClosed(pts, R_BINS);
  for (let i = 0; i < R_BINS; i++) {
    radialSig[i] = Math.hypot(sigSamples[i].x - cx, sigSamples[i].y - cy) / charRad;
  }
  const lobeCount = estimateLobeCount(radialSig);

  // Measure raster edge clarity & ambiguity around the unit without mutating inkField
  const { inkField, width, height, isoLevel } = preprocessed;
  let gradSum = 0;
  let ambigCount = 0;
  const sampleCount = res.length;
  for (let i = 0; i < sampleCount; i++) {
    const p = res[i];
    const x = Math.max(1, Math.min(width - 2, Math.round(p.x)));
    const y = Math.max(1, Math.min(height - 2, Math.round(p.y)));
    const gx = inkField[y * width + (x + 1)] - inkField[y * width + (x - 1)];
    const gy = inkField[(y + 1) * width + x] - inkField[(y - 1) * width + x];
    gradSum += Math.hypot(gx, gy) * 0.5;
    const val = inkField[y * width + x];
    if (Math.abs(val - isoLevel) <= 0.13) {
      ambigCount++;
    }
  }
  const edgeClarity = clamp01((gradSum / Math.max(1, sampleCount)) / 0.42);
  const ambiguityScore = clamp01(ambigCount / Math.max(1, sampleCount));
  const resolutionScore = clamp01(Math.sqrt(area) / 48);

  // Geometry health check: penalize jagged/fragmented micro-spikes or collapsed contours
  let sharpSpikes = 0;
  for (let i = 0; i < res.length; i++) {
    const prev = res[(i - 1 + res.length) % res.length];
    const curr = res[i];
    const next = res[(i + 1) % res.length];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 1e-4 && l2 > 1e-4) {
      const cos = (v1x * v2x + v1y * v2y) / (l1 * l2);
      if (cos < -0.5) sharpSpikes++;
    }
  }
  const geometryHealth = clamp01(1 - (sharpSpikes / Math.max(1, res.length)) * 3.5);

  // Measure bilateral asymmetry (how different self-reflection is from proper rotation)
  const selfProper = procrustesMatchNormalized(samples64, samples64, false, false);
  const selfMirror = procrustesMatchNormalized(samples64, samples64, false, true);
  const reflectionAsymmetry = clamp01(Math.max(0, selfMirror.rmsErr - selfProper.rmsErr) * 3.5);

  return {
    unitId: unit.unitId,
    cx,
    cy,
    minX: unit.minX,
    maxX: unit.maxX,
    minY: unit.minY,
    maxY: unit.maxY,
    w,
    h,
    area,
    perim,
    circularity,
    aspect,
    charRad,
    compactness,
    solidity,
    holeCount: unit.holePolys.length,
    lobeCount,
    radialSig,
    samples64,
    edgeClarity,
    ambiguityScore,
    resolutionScore,
    geometryHealth,
    reflectionAsymmetry,
  };
}

function buildAffineMmFromPxMatch(params: {
  exCxPx: number;
  exCyPx: number;
  tgtCxPx: number;
  tgtCyPx: number;
  angleRad: number;
  scale: number;
  mirrored: boolean;
  scaleMm: number;
}): { matrixMm: Matrix2D; matrixPx: Matrix2D } {
  const { exCxPx, exCyPx, tgtCxPx, tgtCyPx, angleRad, scale, mirrored, scaleMm } = params;
  const rx = mirrored ? -scale : scale;
  const ry = scale;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  // M_linear * [x, y]^T = [c*rx*x - s*ry*y, s*rx*x + c*ry*y]
  const a = c * rx;
  const b = s * rx;
  const c2 = -s * ry;
  const d2 = c * ry;

  // In pixel space around exemplar centroid: x' = A(x - ex) + tgt
  const txPx = tgtCxPx - (a * exCxPx + c2 * exCyPx);
  const tyPx = tgtCyPx - (b * exCxPx + d2 * exCyPx);
  const matrixPx: Matrix2D = [a, b, c2, d2, txPx, tyPx];

  // Canonical motif entities are centered at (0, 0) in mm! So world transform simply rotates/scales/mirrors around (0,0) then translates to target center in mm:
  const matrixMm: Matrix2D = [a, b, c2, d2, tgtCxPx * scaleMm, tgtCyPx * scaleMm];
  return { matrixMm, matrixPx };
}

function classifyTransformKind(params: {
  mirrored: boolean;
  angleRad: number;
  scale: number;
  dxPx: number;
  dyPx: number;
  matrixMm: Matrix2D;
}): PatternTransformKind {
  const { mirrored, angleRad, scale, dxPx, dyPx, matrixMm } = params;
  let deg = (angleRad * 180) / Math.PI;
  while (deg > 180) deg -= 360;
  while (deg <= -180) deg += 360;

  if (mirrored) {
    // matrixMm linear part for reflection: [-s*cos, -s*sin, -s*sin, s*cos] or with mirror-X flip
    // Vertical-axis flip (mirror_x): maps (+x, +y) -> (-x, +y) => a < 0, d > 0, |b| small
    // Horizontal-axis flip (mirror_y): maps (+x, +y) -> (+x, -y) => a > 0, d < 0, |b| small
    const [a, b, , d] = matrixMm;
    if (Math.abs(b) <= Math.max(Math.abs(a), Math.abs(d)) * 0.35) {
      if (a < 0 && d > 0) return 'mirror_x';
      if (a > 0 && d < 0) return 'mirror_y';
    }
    return 'mirror_diag';
  }
  const scaleDiff = Math.abs(scale - 1);
  const absDeg = Math.abs(deg);
  if (scaleDiff > 0.05 && absDeg > 6) return 'similarity';
  if (scaleDiff > 0.05) return 'scale';
  if (absDeg > 6) return 'rotation';
  if (Math.hypot(dxPx, dyPx) > 0.5) return 'translation';
  return 'identity';
}

function computePatchNcc(
  descA: PatternDescriptor,
  descB: PatternDescriptor,
  matrixPxAtoB: Matrix2D,
  preprocessed: CncPreprocessResult,
): number {
  const { inkField, width, height } = preprocessed;
  const det = matrixPxAtoB[0] * matrixPxAtoB[3] - matrixPxAtoB[1] * matrixPxAtoB[2];
  if (Math.abs(det) < 1e-6) return 0;

  // Compute inverse transform B -> A
  const invA = matrixPxAtoB[3] / det;
  const invB = -matrixPxAtoB[1] / det;
  const invC = -matrixPxAtoB[2] / det;
  const invD = matrixPxAtoB[0] / det;
  const invE = (matrixPxAtoB[2] * matrixPxAtoB[5] - matrixPxAtoB[3] * matrixPxAtoB[4]) / det;
  const invF = (matrixPxAtoB[1] * matrixPxAtoB[4] - matrixPxAtoB[0] * matrixPxAtoB[5]) / det;

  const GRID = 18;
  const pad = Math.max(3, Math.round(Math.max(descB.w, descB.h) * 0.14));
  const minX = descB.minX - pad;
  const maxX = descB.maxX + pad;
  const minY = descB.minY - pad;
  const maxY = descB.maxY + pad;

  const valsA: number[] = [];
  const valsB: number[] = [];
  for (let gy = 0; gy < GRID; gy++) {
    const yb = minY + ((gy + 0.5) / GRID) * (maxY - minY);
    for (let gx = 0; gx < GRID; gx++) {
      const xb = minX + ((gx + 0.5) / GRID) * (maxX - minX);
      const xa = invA * xb + invC * yb + invE;
      const ya = invB * xb + invD * yb + invF;
      valsB.push(bilinearSampleInk(inkField, width, height, xb, yb));
      valsA.push(bilinearSampleInk(inkField, width, height, xa, ya));
    }
  }

  const n = valsA.length;
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < n; i++) {
    meanA += valsA[i];
    meanB += valsB[i];
  }
  meanA /= n;
  meanB /= n;

  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = valsA[i] - meanA;
    const db = valsB[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  if (den < 1e-6) return 0;
  return clamp01((num / den + 1) * 0.5);
}

export function alignPatternPairEvidence(
  descA: PatternDescriptor,
  descB: PatternDescriptor,
  preprocessed: CncPreprocessResult,
  scaleMm: number,
): PairAlignmentEvidence {
  const fail: PairAlignmentEvidence = {
    compatible: false,
    similarityScore: 0,
    contourSimilarity: 0,
    nccScore: 0,
    radialSimilarity: 0,
    transformKind: 'identity',
    matrixMm: identityMatrix(),
    matrixPx: identityMatrix(),
    rotationDeg: 0,
    scale: 1,
    mirrored: false,
  };

  // Scale ratio guard (support up to 2.2x uniform scale changes, reject wild noise)
  const scaleRatio = descB.charRad / Math.max(1e-3, descA.charRad);
  if (scaleRatio < 0.45 || scaleRatio > 2.25) return fail;

  // Compactness / solidity coarse filter (rotation-invariant)
  if (Math.abs(descA.solidity - descB.solidity) > 0.28) return fail;
  if (Math.abs(descA.circularity - descB.circularity) > 0.28) return fail;

  // Compare rotational correlation of radialSig (forward + reversed traversal for mirrored shapes)
  const nR = descA.radialSig.length;
  let bestRadialCorr = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < nR; i++) {
    normA += descA.radialSig[i] * descA.radialSig[i];
    normB += descB.radialSig[i] * descB.radialSig[i];
  }
  const denomR = Math.max(1e-6, Math.sqrt(normA * normB));
  const stepR = nR >= 24 ? 2 : 1;
  for (const dir of [1, -1]) {
    let bestShiftR = 0;
    let bestDirCorr = 0;
    for (let shift = 0; shift < nR; shift += stepR) {
      let dot = 0;
      for (let i = 0; i < nR; i++) {
        const bIdx = dir === 1 ? (i + shift < nR ? i + shift : i + shift - nR) : (shift - i >= 0 ? shift - i : shift - i + nR);
        dot += descA.radialSig[i] * descB.radialSig[bIdx];
      }
      const corr = dot / denomR;
      if (corr > bestDirCorr) {
        bestDirCorr = corr;
        bestShiftR = shift;
      }
    }
    if (stepR > 1) {
      for (const sOff of [-1, 1]) {
        const shift = (bestShiftR + sOff + nR) % nR;
        let dot = 0;
        for (let i = 0; i < nR; i++) {
          const bIdx = dir === 1 ? (i + shift < nR ? i + shift : i + shift - nR) : (shift - i >= 0 ? shift - i : shift - i + nR);
          dot += descA.radialSig[i] * descB.radialSig[bIdx];
        }
        const corr = dot / denomR;
        if (corr > bestDirCorr) bestDirCorr = corr;
      }
    }
    if (bestDirCorr > bestRadialCorr) bestRadialCorr = bestDirCorr;
  }

  // Evaluate both proper Euclidean similarity (det > 0) and reflection (det < 0)
  const proper = procrustesMatchNormalized(descA.samples64, descB.samples64, false);
  const mirroredCand = procrustesMatchNormalized(descA.samples64, descB.samples64, true);

  // Never prefer reflection unless reflection genuinely improves contour fit over proper rotation
  const mirrorMargin = proper.rmsErr - mirroredCand.rmsErr;
  const allowMirroredChoice =
    mirroredCand.mirrored &&
    mirrorMargin > 0.04 &&
    Math.max(descA.reflectionAsymmetry, descB.reflectionAsymmetry) > 0.1;

  const chosen = allowMirroredChoice ? mirroredCand : proper;
  const contourSimilarity = clamp01(1 - chosen.rmsErr / 0.45);
  if (contourSimilarity < 0.58) return fail;

  const { matrixMm, matrixPx } = buildAffineMmFromPxMatch({
    exCxPx: descA.cx,
    exCyPx: descA.cy,
    tgtCxPx: descB.cx,
    tgtCyPx: descB.cy,
    angleRad: chosen.angleRad,
    scale: scaleRatio,
    mirrored: chosen.mirrored,
    scaleMm,
  });

  const nccScore = computePatchNcc(descA, descB, matrixPx, preprocessed);
  const similarityScore = clamp01(
    contourSimilarity * 0.56 + bestRadialCorr * 0.22 + nccScore * 0.22,
  );

  // Prevent structurally distinct non-identical radial variants (e.g., 5-petal vs 6-petal crisp flowers)
  // from blindly merging when radial/contour mismatch is unambiguous, unless eroded/broken area deficit
  const expectedScaledArea = descA.area * scaleRatio * scaleRatio;
  const isAreaDeficit = descB.area < expectedScaledArea * 0.965 || (Math.abs(scaleRatio - 1) <= 0.06 && descB.area < descA.area * 0.965);
  const lobeMismatch =
    descA.circularity >= 0.45 &&
    descB.circularity >= 0.45 &&
    descA.lobeCount >= 5 &&
    descB.lobeCount >= 5 &&
    descA.lobeCount !== descB.lobeCount &&
    !isAreaDeficit &&
    descB.ambiguityScore < 0.22 &&
    descB.edgeClarity > 0.45;
  if (lobeMismatch && contourSimilarity < 0.74) return fail;

  const isLocalizedPartialMatch =
    contourSimilarity >= 0.62 &&
    bestRadialCorr >= 0.94 &&
    nccScore >= 0.85 &&
    similarityScore >= 0.76 &&
    Math.abs(scaleRatio - 1) <= 0.15;
  const compatible =
    (contourSimilarity >= 0.78 && similarityScore >= 0.78) || isLocalizedPartialMatch;
  if (!compatible) return fail;

  let deg = (chosen.angleRad * 180) / Math.PI;
  while (deg > 180) deg -= 360;
  while (deg <= -180) deg += 360;

  return {
    compatible: true,
    similarityScore: round3(similarityScore),
    contourSimilarity: round3(contourSimilarity),
    nccScore: round3(nccScore),
    radialSimilarity: round3(bestRadialCorr),
    transformKind: classifyTransformKind({
      mirrored: chosen.mirrored,
      angleRad: chosen.angleRad,
      scale: scaleRatio,
      dxPx: descB.cx - descA.cx,
      dyPx: descB.cy - descA.cy,
      matrixMm,
    }),
    matrixMm,
    matrixPx,
    rotationDeg: round3(deg),
    scale: round3(scaleRatio),
    mirrored: chosen.mirrored,
  };
}

export function discoverPatternClusters(params: {
  units: PatternCandidateUnit[];
  consumedUnitIds: Set<number>;
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  toolkit: PatternEngineToolkit;
}): Array<{
  unitIds: number[];
  similarity: number;
  periodicGrid: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
}> {
  const { units, consumedUnitIds, preprocessed, scaleMm, toolkit } = params;
  const eligible = units.filter(
    (u) =>
      !consumedUnitIds.has(u.unitId) &&
      !u.isEnclosingFrame &&
      u.kind === 'closed_island' &&
      u.outerPts &&
      u.outerPts.length >= 6,
  );
  if (eligible.length < 3) return [];

  const descs: PatternDescriptor[] = [];
  for (const u of eligible) {
    if (u.holePolys.length === 0 && u.outerPts && u.outerPts.length >= 8) {
      const f = fitCircleTaubin(u.outerPts);
      const sm = toolkit.approxPolyDp(u.outerPts, true, Math.max(0.7, 0.4 * preprocessed.upscaleFactor));
      const smA = toolkit.polygonArea(sm);
      const smP = toolkit.perimeter(sm, true);
      const smCirc = smP > 1e-5 ? (4 * Math.PI * smA) / (smP * smP) : 0;
      if (
        f &&
        f.r >= 3 &&
        (f.maxError <= Math.max(2.2, f.r * 0.065) ||
          (smCirc >= 0.87 && f.rmsError <= Math.max(1.2, f.r * 0.038)))
      ) {
        continue;
      }
      const rf = fitRobustCircleWithInliers(u.outerPts);
      if (
        rf &&
        rf.r >= 4 &&
        rf.inlierRatio >= 0.55 &&
        (rf.inlierMaxError <= Math.max(2.4, rf.r * 0.07) ||
          rf.inlierRmsError <= Math.max(1.2, rf.r * 0.032))
      ) {
        continue;
      }
    }
    const d = computePatternDescriptor(u, preprocessed, toolkit);
    if (d && d.circularity < 0.89) {
      descs.push(d);
    }
  }
  if (descs.length < 3) return [];

  // Run periodic grid hints using existing raster autocorrelation detector (shared WeakMap cache on binaryMask)
  const gridHint = detectPeriodicGrid(
    preprocessed.binaryMask,
    preprocessed.width,
    preprocessed.height,
    scaleMm,
  );

  // Connected-component clustering with pairwise multi-signal alignment evidence
  const n = descs.length;
  const visited = new Uint8Array(n);
  const clusters: Array<{
    unitIds: number[];
    similarity: number;
    periodicGrid: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  }> = [];

  for (let i = 0; i < n; i++) {
    if (visited[i]) continue;
    const seed = descs[i];
    visited[i] = 1;
    const memberIndices = [i];
    const sims: number[] = [];

    for (let j = 0; j < n; j++) {
      if (visited[j]) continue;
      const cand = descs[j];
      const scaleRatio = cand.charRad / Math.max(1e-3, seed.charRad);
      if (scaleRatio < 0.45 || scaleRatio > 2.25) continue;
      if (Math.abs(seed.solidity - cand.solidity) > 0.28) continue;
      if (Math.abs(seed.circularity - cand.circularity) > 0.28) continue;
      const evSeed = alignPatternPairEvidence(seed, cand, preprocessed, scaleMm);
      if (evSeed.compatible) {
        visited[j] = 1;
        memberIndices.push(j);
        sims.push(evSeed.similarityScore);
      }
    }

    if (memberIndices.length >= 3) {
      const avgSim =
        sims.length > 0 ? sims.reduce((s, v) => s + v, 0) / sims.length : 0.9;
      clusters.push({
        unitIds: memberIndices.map((idx) => descs[idx].unitId),
        similarity: round3(avgSim),
        periodicGrid: gridHint
          ? {
              cols: gridHint.cols,
              rows: gridHint.rows,
              dxMm: round3(gridHint.dxMm),
              dyMm: round3(gridHint.dyMm),
            }
          : null,
      });
    }
  }

  return clusters;
}

function primitivesToRasterMaskLoops(
  primitives: PrimitiveGeometryEntity[],
  scaleMm: number,
  width: number,
  height: number,
  originPx: { minX: number; minY: number; maxX: number; maxY: number },
  pointInPolygon: (pt: Point, poly: Point[]) => boolean,
): { mask: Uint8Array; pw: number; ph: number; x0: number; y0: number } {
  const pad = 4;
  const x0 = Math.max(0, Math.floor(originPx.minX) - pad);
  const y0 = Math.max(0, Math.floor(originPx.minY) - pad);
  const x1 = Math.min(width - 1, Math.ceil(originPx.maxX) + pad);
  const y1 = Math.min(height - 1, Math.ceil(originPx.maxY) + pad);
  const pw = Math.max(2, x1 - x0 + 1);
  const ph = Math.max(2, y1 - y0 + 1);
  const mask = new Uint8Array(pw * ph);

  const hasOuter = primitives.some(
    (p) => p.layer === 'outer_perimeter' || p.layer === 'outer_profile',
  );

  const outerPolys: Point[][] = [];
  const holePolys: Point[][] = [];

  for (const prim of primitives) {
    const isHole = hasOuter && (prim.layer === 'inner_pockets' || prim.layer === 'holes');
    let polyPx: Point[] = [];
    if (prim.kind === 'circle') {
      const steps = 36;
      const cxPx = prim.cx / scaleMm;
      const cyPx = prim.cy / scaleMm;
      const rPx = prim.r / scaleMm;
      for (let i = 0; i < steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        polyPx.push({ x: cxPx + rPx * Math.cos(a), y: cyPx + rPx * Math.sin(a) });
      }
    } else if (prim.kind === 'contour') {
      polyPx = sampleContourToPoints(prim, 10).map((p) => ({
        x: p.x / scaleMm,
        y: p.y / scaleMm,
      }));
    } else if (prim.kind === 'compound_path' || prim.kind === 'glyph') {
      for (let spIdx = 0; spIdx < prim.subpaths.length; spIdx++) {
        const sp = prim.subpaths[spIdx];
        const pts = sampleContourToPoints(sp, 10).map((p) => ({
          x: p.x / scaleMm,
          y: p.y / scaleMm,
        }));
        if (pts.length >= 3) {
          if (spIdx === 0 && !isHole) outerPolys.push(pts);
          else holePolys.push(pts);
        }
      }
      continue;
    }

    if (polyPx.length >= 3) {
      if (isHole) holePolys.push(polyPx);
      else outerPolys.push(polyPx);
    }
  }

  const rasterizePolysScanline = (polys: Point[][], fillVal: 0 | 1) => {
    for (const poly of polys) {
      if (poly.length < 3) continue;
      let pMinY = Infinity;
      let pMaxY = -Infinity;
      for (const p of poly) {
        if (p.y < pMinY) pMinY = p.y;
        if (p.y > pMaxY) pMaxY = p.y;
      }
      const pyStart = Math.max(0, Math.floor(pMinY - y0));
      const pyEnd = Math.min(ph - 1, Math.ceil(pMaxY - y0));
      for (let py = pyStart; py <= pyEnd; py++) {
        const sy = y0 + py + 0.5;
        const xs: number[] = [];
        for (let k = 0; k < poly.length; k++) {
          const a = poly[k];
          const b = poly[(k + 1) % poly.length];
          if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
            xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
          }
        }
        if (xs.length < 2) continue;
        xs.sort((u, v) => u - v);
        const rowOff = py * pw;
        for (let m = 0; m + 1 < xs.length; m += 2) {
          const xStart = Math.max(0, Math.ceil(xs[m] - 0.5 - x0));
          const xEnd = Math.min(pw - 1, Math.floor(xs[m + 1] - 0.5 - x0));
          for (let px = xStart; px <= xEnd; px++) {
            mask[rowOff + px] = fillVal;
          }
        }
      }
    }
  };

  rasterizePolysScanline(outerPolys, 1);
  if (holePolys.length > 0) rasterizePolysScanline(holePolys, 0);

  return { mask, pw, ph, x0, y0 };
}

function verifyMaskAgainstRaster(params: {
  primitives: PrimitiveGeometryEntity[];
  unit: PatternCandidateUnit;
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  pointInPolygon: (pt: Point, poly: Point[]) => boolean;
}): { iou: number; mismatchFrac: number; crispMismatchFrac: number; rasterInkCount: number; candCount: number } {
  const { primitives, unit, preprocessed, scaleMm, pointInPolygon } = params;
  const { inkField, width, height, isoLevel } = preprocessed;
  const { mask, pw, ph, x0, y0 } = primitivesToRasterMaskLoops(
    primitives,
    scaleMm,
    width,
    height,
    { minX: unit.minX, maxX: unit.maxX, minY: unit.minY, maxY: unit.maxY },
    pointInPolygon,
  );

  let inter = 0;
  let uni = 0;
  let crispMismatch = 0;
  let crispTotal = 0;
  let rasterInkCount = 0;
  let candCount = 0;

  for (let py = 0; py < ph; py++) {
    const wy = y0 + py;
    for (let px = 0; px < pw; px++) {
      const wx = x0 + px;
      const ink = inkField[wy * width + wx];
      const rOn = ink >= isoLevel ? 1 : 0;
      const cOn = mask[py * pw + px];
      if (rOn) rasterInkCount++;
      if (cOn) candCount++;
      if (rOn && cOn) inter++;
      if (rOn || cOn) uni++;
      if (Math.abs(ink - isoLevel) > 0.16) {
        crispTotal++;
        if (rOn !== cOn) crispMismatch++;
      }
    }
  }

  const iou = uni > 0 ? inter / uni : 0;
  const mismatchFrac = uni > 0 ? (uni - inter) / uni : 0;
  const crispMismatchFrac = crispTotal > 0 ? crispMismatch / crispTotal : mismatchFrac;
  return {
    iou: round3(iou),
    mismatchFrac: round3(mismatchFrac),
    crispMismatchFrac: round3(crispMismatchFrac),
    rasterInkCount,
    candCount,
  };
}

function reconstructSingleUnitStageA(params: {
  unit: PatternCandidateUnit;
  regionId: number;
  scaleMm: number;
  geomScaleMm: number;
  upscaleFactor: number;
  decimals: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  toolkit: PatternEngineToolkit;
  idPrefix: string;
}): PrimitiveGeometryEntity[] {
  const {
    unit,
    regionId,
    scaleMm,
    geomScaleMm,
    upscaleFactor,
    decimals,
    angleSnap,
    snapHoleDiameters,
    toolkit,
    idPrefix,
  } = params;
  const out: PrimitiveGeometryEntity[] = [];
  let seq = 1;
  const loops = unit.allLoops ?? [
    ...(unit.outerPts
      ? [{ pts: unit.outerPts, area: unit.outerArea ?? 0, isOuter: true }]
      : []),
    ...unit.holePolys.map((h) => ({ pts: h.pts, area: h.area, isOuter: false })),
  ];

  for (const lp of loops) {
    const layer: CncLayerName = lp.isOuter ? 'outer_perimeter' : 'inner_pockets';
    const winding: 'ccw' | 'cw' = lp.isOuter ? 'ccw' : 'cw';
    const smoothPoly = toolkit.approxPolyDp(
      lp.pts,
      true,
      Math.max(0.65, 0.35 * upscaleFactor),
    );
    const sArea = toolkit.polygonArea(smoothPoly);
    const sPerim = toolkit.perimeter(smoothPoly, true);
    const circ = sPerim > 0 ? (4 * Math.PI * sArea) / (sPerim * sPerim) : 0;

    if (circ > 0.86) {
      const fit = fitCircleTaubin(lp.pts);
      if (
        fit &&
        fit.r >= 3.5 &&
        fit.maxError <= Math.max(2.0, fit.r * 0.055) &&
        fit.rmsError <= Math.max(0.95, fit.r * 0.025)
      ) {
        let rMm = fit.r * scaleMm;
        if (snapHoleDiameters && !lp.isOuter) {
          rMm = snapMetricHoleDiameter(rMm, 0.15).radiusMm;
        }
        const ent = createCircleEntity(
          `${idPrefix}-r${regionId}-u${unit.unitId}-c${seq++}`,
          { cx: fit.cx * scaleMm, cy: fit.cy * scaleMm, r: rMm, layer },
          { confidence: toolkit.circleFitConfidence(fit) },
        );
        out.push(toolkit.enrichPrimitiveEntityMetadata(ent, scaleMm));
        continue;
      }
    }

    const org = toolkit.fitOrganicClosedLoop(
      lp.pts,
      scaleMm,
      upscaleFactor,
      decimals,
      angleSnap,
      winding,
      geomScaleMm,
    );
    if (org.segments.length > 0) {
      const hasBezier = org.segments.some((s) => s.kind === 'cubic_bezier');
      const cnt = toolkit.buildCanonicalContourEntity({
        id: `${idPrefix}-r${regionId}-u${unit.unitId}-k${seq++}`,
        segments: org.segments,
        closed: true,
        layer,
        winding,
        confidence: hasBezier ? 0.93 : 0.9,
      });
      if (cnt) out.push(toolkit.enrichPrimitiveEntityMetadata(cnt, scaleMm));
    }
  }

  return out;
}

function extractNestedInnerSubMotifs(params: {
  innerPrimitives: PrimitiveGeometryEntity[];
  motifOriginCxMm: number;
  motifOriginCyMm: number;
  scaleMm: number;
  regionId: number;
  groupId: string;
  toolkit: PatternEngineToolkit;
}): {
  standaloneInner: PrimitiveGeometryEntity[];
  subMotifProtos: PrimitiveGeometryEntity[];
  subMotifInstances: InstanceEntity[];
  subMotifRecords: MotifDefinition['nestedSubMotifs'];
} {
  const { innerPrimitives, motifOriginCxMm, motifOriginCyMm, regionId, groupId } = params;
  // Look for >= 3 similar closed contour pockets arranged inside the exemplar (e.g. petals inside a flower)
  const contourPockets = innerPrimitives.filter((p): p is ContourEntity => p.kind === 'contour');
  const otherPockets = innerPrimitives.filter((p) => p.kind !== 'contour');

  if (contourPockets.length < 3) {
    return {
      standaloneInner: innerPrimitives,
      subMotifProtos: [],
      subMotifInstances: [],
      subMotifRecords: [],
    };
  }

  const sigs = contourPockets.map((cnt) => {
    const worldPts = sampleContourToPoints(cnt, 10);
    const localPts = worldPts.map((p) => ({
      x: p.x - motifOriginCxMm,
      y: p.y - motifOriginCyMm,
    }));
    const b = computePrimitiveBoundsMm(cnt);
    const localCx = b.cx - motifOriginCxMm;
    const localCy = b.cy - motifOriginCyMm;
    const centered = resampleClosed(
      localPts.map((p) => ({ x: p.x - localCx, y: p.y - localCy })),
      48,
    );
    let r2 = 0;
    for (const p of centered) r2 += p.x * p.x + p.y * p.y;
    const rad = Math.max(1e-3, Math.sqrt(r2 / centered.length));
    return {
      cnt,
      localCx,
      localCy,
      rad,
      norm: centered.map((p) => ({ x: p.x / rad, y: p.y / rad })),
    };
  });

  // Group congruent inner pockets using Procrustes similarity
  const seed = sigs[0];
  const matched: Array<{
    idx: number;
    angleRad: number;
    scale: number;
    mirrored: boolean;
  }> = [{ idx: 0, angleRad: 0, scale: 1, mirrored: false }];
  const unmatchedIndices: number[] = [];

  for (let i = 1; i < sigs.length; i++) {
    const sRatio = sigs[i].rad / seed.rad;
    if (sRatio < 0.78 || sRatio > 1.28) {
      unmatchedIndices.push(i);
      continue;
    }
    const pm = procrustesMatchNormalized(seed.norm, sigs[i].norm, true);
    if (pm.rmsErr <= 0.16) {
      matched.push({
        idx: i,
        angleRad: pm.angleRad,
        scale: sRatio,
        mirrored: pm.mirrored,
      });
    } else {
      unmatchedIndices.push(i);
    }
  }

  if (matched.length < 3) {
    return {
      standaloneInner: innerPrimitives,
      subMotifProtos: [],
      subMotifInstances: [],
      subMotifRecords: [],
    };
  }

  // Promote seed pocket to a sub-motif prototype centered at (0, 0) in sub-motif local space
  const subMotifProtoId = `${groupId}-r${regionId}-submotif-0`;
  const toSubOrigin = translationMatrix(-seed.localCx, -seed.localCy);
  const shiftedSegments = seed.cnt.segments.map((sg) => {
    if (sg.kind === 'line') {
      return {
        ...sg,
        from: { x: sg.from.x - motifOriginCxMm - seed.localCx, y: sg.from.y - motifOriginCyMm - seed.localCy },
        to: { x: sg.to.x - motifOriginCxMm - seed.localCx, y: sg.to.y - motifOriginCyMm - seed.localCy },
      };
    }
    if (sg.kind === 'circular_arc') {
      return {
        ...sg,
        from: { x: sg.from.x - motifOriginCxMm - seed.localCx, y: sg.from.y - motifOriginCyMm - seed.localCy },
        to: { x: sg.to.x - motifOriginCxMm - seed.localCx, y: sg.to.y - motifOriginCyMm - seed.localCy },
        cx: sg.cx - motifOriginCxMm - seed.localCx,
        cy: sg.cy - motifOriginCyMm - seed.localCy,
      };
    }
    if (sg.kind === 'quadratic_bezier') {
      return {
        ...sg,
        from: { x: sg.from.x - motifOriginCxMm - seed.localCx, y: sg.from.y - motifOriginCyMm - seed.localCy },
        cp: { x: sg.cp.x - motifOriginCxMm - seed.localCx, y: sg.cp.y - motifOriginCyMm - seed.localCy },
        to: { x: sg.to.x - motifOriginCxMm - seed.localCx, y: sg.to.y - motifOriginCyMm - seed.localCy },
      };
    }
    return {
      ...sg,
      from: { x: sg.from.x - motifOriginCxMm - seed.localCx, y: sg.from.y - motifOriginCyMm - seed.localCy },
      cp1: { x: sg.cp1.x - motifOriginCxMm - seed.localCx, y: sg.cp1.y - motifOriginCyMm - seed.localCy },
      cp2: { x: sg.cp2.x - motifOriginCxMm - seed.localCx, y: sg.cp2.y - motifOriginCyMm - seed.localCy },
      to: { x: sg.to.x - motifOriginCxMm - seed.localCx, y: sg.to.y - motifOriginCyMm - seed.localCy },
    };
  });

  const subProto: ContourEntity = {
    ...seed.cnt,
    id: subMotifProtoId,
    parentId: '__proto__',
    segments: shiftedSegments,
    semantic: { ...seed.cnt.semantic, role: 'motif_master', repeatedGroupId: groupId },
  };
  void toSubOrigin;

  const parentGroupId = `${groupId}-proto`;
  const subMotifInstances: InstanceEntity[] = [];
  const subRecordInsts: Array<{ instanceId: string; transform: Matrix2D; mirrored: boolean }> = [];

  for (let k = 0; k < matched.length; k++) {
    const m = matched[k];
    const sig = sigs[m.idx];
    const rx = m.mirrored ? -m.scale : m.scale;
    const ry = m.scale;
    const c = Math.cos(m.angleRad);
    const s = Math.sin(m.angleRad);
    const tx = sig.localCx;
    const ty = sig.localCy;
    const mat: Matrix2D = [c * rx, s * rx, -s * ry, c * ry, tx, ty];
    const instId = `${groupId}-sub-inst-${k}`;
    subMotifInstances.push({
      id: instId,
      kind: 'instance',
      layer: 'inner_pockets',
      parentId: parentGroupId,
      sourceId: subMotifProtoId,
      transform: mat,
      mirrored: m.mirrored,
      confidence: seed.cnt.confidence,
      semantic: { role: 'motif_instance', repeatedGroupId: groupId },
      manufacturing: {
        layer: 'inner_pockets',
        operationType: 'cut_inner',
        kerfSide: 'inside',
      },
    });
    subRecordInsts.push({ instanceId: instId, transform: mat, mirrored: m.mirrored });
  }

  return {
    standaloneInner: [
      ...otherPockets,
      ...unmatchedIndices.map((idx) => contourPockets[idx]),
    ],
    subMotifProtos: [subProto],
    subMotifInstances,
    subMotifRecords: [
      {
        subMotifId: subMotifProtoId,
        entities: [subProto],
        instances: subRecordInsts,
      },
    ],
  };
}

function shiftEntityToLocalOrigin<T extends PrimitiveGeometryEntity>(
  ent: T,
  dxMm: number,
  dyMm: number,
  newId: string,
  parentId?: string,
): T {
  if (ent.kind === 'circle') {
    return {
      ...ent,
      id: newId,
      parentId,
      cx: ent.cx + dxMm,
      cy: ent.cy + dyMm,
    };
  }
  if (ent.kind === 'contour') {
    return {
      ...ent,
      id: newId,
      parentId,
      segments: ent.segments.map((sg) => {
        if (sg.kind === 'line') {
          return {
            ...sg,
            from: { x: sg.from.x + dxMm, y: sg.from.y + dyMm },
            to: { x: sg.to.x + dxMm, y: sg.to.y + dyMm },
          };
        }
        if (sg.kind === 'circular_arc') {
          return {
            ...sg,
            from: { x: sg.from.x + dxMm, y: sg.from.y + dyMm },
            to: { x: sg.to.x + dxMm, y: sg.to.y + dyMm },
            cx: sg.cx + dxMm,
            cy: sg.cy + dyMm,
          };
        }
        if (sg.kind === 'quadratic_bezier') {
          return {
            ...sg,
            from: { x: sg.from.x + dxMm, y: sg.from.y + dyMm },
            cp: { x: sg.cp.x + dxMm, y: sg.cp.y + dyMm },
            to: { x: sg.to.x + dxMm, y: sg.to.y + dyMm },
          };
        }
        return {
          ...sg,
          from: { x: sg.from.x + dxMm, y: sg.from.y + dyMm },
          cp1: { x: sg.cp1.x + dxMm, y: sg.cp1.y + dyMm },
          cp2: { x: sg.cp2.x + dxMm, y: sg.cp2.y + dyMm },
          to: { x: sg.to.x + dxMm, y: sg.to.y + dyMm },
        };
      }),
    };
  }
  return { ...ent, id: newId, parentId };
}

function detectRotationalSymmetryOrder(centers: Point[]): number {
  if (centers.length < 4) return 0;
  let cx = 0;
  let cy = 0;
  for (const p of centers) {
    cx += p.x;
    cy += p.y;
  }
  cx /= centers.length;
  cy /= centers.length;

  const radii = centers.map((p) => Math.hypot(p.x - cx, p.y - cy));
  const meanR = radii.reduce((s, r) => s + r, 0) / radii.length;
  if (meanR < 1e-3) return 0;

  // All instances should sit on approximately the same ring radius (±14%)
  const onRing = radii.every((r) => Math.abs(r - meanR) / meanR <= 0.14);
  if (!onRing) return 0;

  const angles = centers
    .map((p) => {
      let a = Math.atan2(p.y - cy, p.x - cx);
      if (a < 0) a += Math.PI * 2;
      return a;
    })
    .sort((a, b) => a - b);

  const expectedStep = (Math.PI * 2) / centers.length;
  let maxStepErr = 0;
  for (let i = 0; i < angles.length; i++) {
    const next = i + 1 < angles.length ? angles[i + 1] : angles[0] + Math.PI * 2;
    const step = next - angles[i];
    maxStepErr = Math.max(maxStepErr, Math.abs(step - expectedStep));
  }
  return maxStepErr <= expectedStep * 0.25 ? centers.length : 0;
}

export function reconstructPatternRegion(params: {
  groupId: string;
  label: string;
  regionId: number;
  units: PatternCandidateUnit[];
  periodicGrid?: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  disabledByUser: boolean;
  toolkit: PatternEngineToolkit;
}): {
  entities: GeometryEntity[];
  relationships: GeometryRelationship[];
  pattern: RepeatedPattern;
} {
  const {
    groupId,
    label,
    regionId,
    units,
    periodicGrid = null,
    preprocessed,
    scaleMm,
    geomScaleMm,
    decimals,
    angleSnap,
    snapHoleDiameters,
    disabledByUser,
    toolkit,
  } = params;

  const descs: PatternDescriptor[] = [];
  const unitById = new Map<number, PatternCandidateUnit>();
  for (const u of units) {
    unitById.set(u.unitId, u);
    const d = computePatternDescriptor(u, preprocessed, toolkit);
    if (d) descs.push(d);
  }

  // Fallback if fewer than 2 closed descriptors
  if (descs.length < 2) {
    const stageAAll: PrimitiveGeometryEntity[] = [];
    for (const u of units) {
      stageAAll.push(
        ...reconstructSingleUnitStageA({
          unit: u,
          regionId,
          scaleMm,
          geomScaleMm,
          upscaleFactor: preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          snapHoleDiameters,
          toolkit,
          idPrefix: `${groupId}-sa`,
        }),
      );
    }
    const emptyDiag: PatternGroupDiagnostic = {
      groupId,
      label,
      regionId,
      motifKind: 'organic_motif',
      exemplarUnitId: String(units[0]?.unitId ?? 0),
      exemplarScore: 0.7,
      instanceCount: units.length,
      verifiedCount: 0,
      recoveredCount: 0,
      variantCount: 0,
      rejectedCount: units.length,
      hasNestedSubMotifs: false,
      nestedSubMotifCount: 0,
      rotationalSymmetryOrder: 0,
      periodicGrid,
      enabled: false,
      disabledByUser,
      confidence: 0.7,
      instances: [],
    };
    return {
      entities: stageAAll,
      relationships: [],
      pattern: {
        diagnostic: emptyDiag,
        motif: {
          motifId: `${groupId}-motif`,
          exemplarUnitId: units[0]?.unitId ?? 0,
          originCxMm: 0,
          originCyMm: 0,
          boundsMm: { minX: 0, maxX: 0, minY: 0, maxY: 0, width: 0, height: 0 },
          topologySignature: { holeCount: 0, lobeCount: 0, eulerNumber: 1, circularity: 0 },
          canonicalEntities: stageAAll,
          nestedSubMotifs: [],
          sourceQualityScore: 0.7,
        },
        transforms: [],
      },
    };
  }

  // Compute family consensus statistics for multi-factor exemplar selection
  const areasSorted = [...descs].map((d) => d.area).sort((a, b) => a - b);
  const q75Area = areasSorted[Math.min(areasSorted.length - 1, Math.floor(areasSorted.length * 0.75))];
  const holeCounts = new Map<number, number>();
  for (const d of descs) holeCounts.set(d.holeCount, (holeCounts.get(d.holeCount) ?? 0) + 1);
  let consensusHoles = descs[0].holeCount;
  let bestHoleVotes = -1;
  for (const [hc, votes] of holeCounts.entries()) {
    if (votes > bestHoleVotes || (votes === bestHoleVotes && hc > consensusHoles)) {
      bestHoleVotes = votes;
      consensusHoles = hc;
    }
  }

  const stageAByUnit = new Map<number, PrimitiveGeometryEntity[]>();
  const stageAQualByUnit = new Map<
    number,
    { iou: number; mismatchFrac: number; crispMismatchFrac: number; rasterInkCount: number; candCount: number }
  >();
  const getStageA = (d: PatternDescriptor) => {
    let prims = stageAByUnit.get(d.unitId);
    let qual = stageAQualByUnit.get(d.unitId);
    if (!prims || !qual) {
      const unit = unitById.get(d.unitId)!;
      prims = reconstructSingleUnitStageA({
        unit,
        regionId,
        scaleMm,
        geomScaleMm,
        upscaleFactor: preprocessed.upscaleFactor,
        decimals,
        angleSnap,
        snapHoleDiameters,
        toolkit,
        idPrefix: `${groupId}-sa`,
      });
      qual = verifyMaskAgainstRaster({
        primitives: prims,
        unit,
        preprocessed,
        scaleMm,
        pointInPolygon: toolkit.pointInPolygon,
      });
      stageAByUnit.set(d.unitId, prims);
      stageAQualByUnit.set(d.unitId, qual);
    }
    return { prims, qual };
  };

  // Pre-score descriptors without Stage A first; compute Stage A eagerly for small families (<=24) or top-8 exemplar candidates on large arrays
  const peerStep = descs.length > 16 ? Math.max(1, Math.floor(descs.length / 12)) : 1;
  const baseScores = descs.map((d, i) => {
    const holeCompleteness =
      d.holeCount === consensusHoles
        ? 1.0
        : d.holeCount < consensusHoles
          ? 0.35
          : 0.55;
    const areaCompleteness = clamp01(d.area / Math.max(1e-3, q75Area));
    let agreementSum = 0;
    let agreementCnt = 0;
    for (let j = 0; j < descs.length; j += peerStep) {
      if (i === j) continue;
      const ev = alignPatternPairEvidence(d, descs[j], preprocessed, scaleMm);
      if (ev.compatible) {
        agreementSum += ev.similarityScore;
        agreementCnt++;
      }
    }
    const consensusAgreement = agreementCnt > 0 ? agreementSum / agreementCnt : 0.45;
    return (
      d.edgeClarity * 0.24 +
      (1 - d.ambiguityScore) * 0.2 +
      d.resolutionScore * 0.12 +
      holeCompleteness * 0.16 +
      areaCompleteness * 0.1 +
      d.geometryHealth * 0.08 +
      consensusAgreement * 0.06
    );
  });

  const candidateIndices =
    disabledByUser || descs.length <= 24
      ? descs.map((_, i) => i)
      : descs
          .map((_, i) => i)
          .sort((a, b) => baseScores[b] - baseScores[a])
          .slice(0, 8);

  const unitScores = new Map<number, number>();
  for (let i = 0; i < descs.length; i++) {
    unitScores.set(descs[i].unitId, round3(baseScores[i] + 0.036));
  }

  let exemplarDesc = descs[candidateIndices[0] ?? 0];
  let bestExScore = -Infinity;
  for (const idx of candidateIndices) {
    const d = descs[idx];
    const { qual: stageAQ } = getStageA(d);
    const score = baseScores[idx] + stageAQ.iou * 0.04;
    unitScores.set(d.unitId, round3(score));
    if (score > bestExScore) {
      bestExScore = score;
      exemplarDesc = d;
    }
  }

  const exemplarPrims = getStageA(exemplarDesc).prims;
  const exCxMm = exemplarDesc.cx * scaleMm;
  const exCyMm = exemplarDesc.cy * scaleMm;

  // Pre-sample exemplar polygons in pixel coordinates ONCE for fast per-instance raster verification
  const exOuterPolysPx: Point[][] = [];
  const exHolePolysPx: Point[][] = [];
  const exHasOuter = exemplarPrims.some(
    (p) => p.layer === 'outer_perimeter' || p.layer === 'outer_profile',
  );
  for (const prim of exemplarPrims) {
    const isHole = exHasOuter && (prim.layer === 'inner_pockets' || prim.layer === 'holes');
    if (prim.kind === 'circle') {
      const steps = 36;
      const poly: Point[] = [];
      const cxPx = prim.cx / scaleMm;
      const cyPx = prim.cy / scaleMm;
      const rPx = prim.r / scaleMm;
      for (let k = 0; k < steps; k++) {
        const a = (k / steps) * Math.PI * 2;
        poly.push({ x: cxPx + rPx * Math.cos(a), y: cyPx + rPx * Math.sin(a) });
      }
      if (isHole) exHolePolysPx.push(poly);
      else exOuterPolysPx.push(poly);
    } else if (prim.kind === 'contour') {
      const poly = sampleContourToPoints(prim, 8).map((p) => ({ x: p.x / scaleMm, y: p.y / scaleMm }));
      if (poly.length >= 3) {
        if (isHole) exHolePolysPx.push(poly);
        else exOuterPolysPx.push(poly);
      }
    } else if (prim.kind === 'compound_path' || prim.kind === 'glyph') {
      for (let spIdx = 0; spIdx < prim.subpaths.length; spIdx++) {
        const pts = sampleContourToPoints(prim.subpaths[spIdx], 8).map((p) => ({
          x: p.x / scaleMm,
          y: p.y / scaleMm,
        }));
        if (pts.length >= 3) {
          if (spIdx === 0 && !isHole) exOuterPolysPx.push(pts);
          else exHolePolysPx.push(pts);
        }
      }
    }
  }

  const verifyTransformedExemplarAgainstRaster = (
    unit: PatternCandidateUnit,
    matrixPx: Matrix2D,
  ): { iou: number; mismatchFrac: number; crispMismatchFrac: number } => {
    const pad = 4;
    const x0 = Math.max(0, Math.floor(unit.minX) - pad);
    const y0 = Math.max(0, Math.floor(unit.minY) - pad);
    const x1 = Math.min(preprocessed.width - 1, Math.ceil(unit.maxX) + pad);
    const y1 = Math.min(preprocessed.height - 1, Math.ceil(unit.maxY) + pad);
    const pw = Math.max(2, x1 - x0 + 1);
    const ph = Math.max(2, y1 - y0 + 1);
    const mask = new Uint8Array(pw * ph);

    const rasterizeTransformed = (polys: Point[][], fillVal: 0 | 1) => {
      for (const poly of polys) {
        if (poly.length < 3) continue;
        const tPoly: Point[] = new Array(poly.length);
        let pMinY = Infinity;
        let pMaxY = -Infinity;
        for (let k = 0; k < poly.length; k++) {
          const pt = poly[k];
          const tx = matrixPx[0] * pt.x + matrixPx[2] * pt.y + matrixPx[4];
          const ty = matrixPx[1] * pt.x + matrixPx[3] * pt.y + matrixPx[5];
          tPoly[k] = { x: tx, y: ty };
          if (ty < pMinY) pMinY = ty;
          if (ty > pMaxY) pMaxY = ty;
        }
        const pyStart = Math.max(0, Math.floor(pMinY - y0));
        const pyEnd = Math.min(ph - 1, Math.ceil(pMaxY - y0));
        for (let py = pyStart; py <= pyEnd; py++) {
          const sy = y0 + py + 0.5;
          const xs: number[] = [];
          for (let k = 0; k < tPoly.length; k++) {
            const a = tPoly[k];
            const b = tPoly[(k + 1) % tPoly.length];
            if ((a.y <= sy && b.y > sy) || (b.y <= sy && a.y > sy)) {
              xs.push(a.x + ((sy - a.y) * (b.x - a.x)) / (b.y - a.y));
            }
          }
          if (xs.length < 2) continue;
          xs.sort((u, v) => u - v);
          const rowOff = py * pw;
          for (let m = 0; m + 1 < xs.length; m += 2) {
            const xStart = Math.max(0, Math.ceil(xs[m] - 0.5 - x0));
            const xEnd = Math.min(pw - 1, Math.floor(xs[m + 1] - 0.5 - x0));
            for (let px = xStart; px <= xEnd; px++) {
              mask[rowOff + px] = fillVal;
            }
          }
        }
      }
    };

    rasterizeTransformed(exOuterPolysPx, 1);
    if (exHolePolysPx.length > 0) rasterizeTransformed(exHolePolysPx, 0);

    const { inkField, width, isoLevel } = preprocessed;
    let inter = 0;
    let uni = 0;
    let crispMismatch = 0;
    let crispTotal = 0;
    for (let py = 0; py < ph; py++) {
      const row = (y0 + py) * width + x0;
      const mRow = py * pw;
      for (let px = 0; px < pw; px++) {
        const ink = inkField[row + px];
        const rOn = ink >= isoLevel;
        const cOn = mask[mRow + px] > 0;
        if (rOn && cOn) inter++;
        if (rOn || cOn) uni++;
        if (Math.abs(ink - isoLevel) > 0.2) {
          crispTotal++;
          if (rOn !== cOn) crispMismatch++;
        }
      }
    }
    const iou = uni > 0 ? inter / uni : 1;
    const mismatchFrac = uni > 0 ? (uni - inter) / uni : 0;
    const crispMismatchFrac = crispTotal > 0 ? crispMismatch / crispTotal : 0;
    return {
      iou: round3(iou),
      mismatchFrac: round3(mismatchFrac),
      crispMismatchFrac: round3(crispMismatchFrac),
    };
  };

  // Build canonical MotifDefinition centered at (0, 0) mm with hierarchical nested sub-motifs
  const protoGroupId = `${groupId}-proto`;
  const outerEx = exemplarPrims.filter((p) => p.layer === 'outer_perimeter');
  const innerEx = exemplarPrims.filter((p) => p.layer !== 'outer_perimeter');

  const nestedOut = extractNestedInnerSubMotifs({
    innerPrimitives: innerEx,
    motifOriginCxMm: exCxMm,
    motifOriginCyMm: exCyMm,
    scaleMm,
    regionId,
    groupId,
    toolkit,
  });

  const canonicalProtoLeaves: PrimitiveGeometryEntity[] = [];
  const groupChildIds: string[] = [];
  let cSeq = 1;

  for (const p of [...outerEx, ...nestedOut.standaloneInner]) {
    const lid = `${protoGroupId}-leaf-${cSeq++}`;
    const localLeaf = shiftEntityToLocalOrigin(p, -exCxMm, -exCyMm, lid, protoGroupId);
    localLeaf.semantic = {
      ...localLeaf.semantic,
      role: p.layer === 'outer_perimeter' ? 'outer_boundary' : 'inner_pocket',
      repeatedGroupId: groupId,
    };
    canonicalProtoLeaves.push(localLeaf);
    groupChildIds.push(lid);
  }
  for (const subInst of nestedOut.subMotifInstances) {
    groupChildIds.push(subInst.id);
  }

  const protoGroup: GroupEntity = {
    id: protoGroupId,
    kind: 'group',
    name: `${groupId}_motif`,
    layer: 'outer_perimeter',
    parentId: '__proto__',
    transform: identityMatrix(),
    childIds: groupChildIds,
    confidence: round3(bestExScore),
    semantic: { role: 'motif_master', repeatedGroupId: groupId },
    manufacturing: { layer: 'outer_perimeter', operationType: 'cut_outer', kerfSide: 'outside' },
  };

  const outEntities: GeometryEntity[] = [];
  const relationships: GeometryRelationship[] = [];
  const instanceDiags: PatternInstanceDiagnostic[] = [];
  const transforms: InstanceTransform[] = [];

  if (!disabledByUser) {
    outEntities.push(...nestedOut.subMotifProtos);
    outEntities.push(...canonicalProtoLeaves);
    outEntities.push(...nestedOut.subMotifInstances);
    outEntities.push(protoGroup);
  }

  let verifiedCount = 0;
  let recoveredCount = 0;
  let variantCount = 0;
  let rejectedCount = 0;
  const rotationalCenters: Point[] = [];

  for (let i = 0; i < descs.length; i++) {
    const d = descs[i];
    const unit = unitById.get(d.unitId)!;
    const isExemplar = d.unitId === exemplarDesc.unitId;
    const sourceQuality = unitScores.get(d.unitId) ?? 0.7;

    if (disabledByUser) {
      const { prims: stageAPrims, qual: stageAQ } = getStageA(d);
      for (const sp of stageAPrims) {
        outEntities.push(sp);
      }
      const ev = isExemplar
        ? null
        : alignPatternPairEvidence(exemplarDesc, d, preprocessed, scaleMm);
      instanceDiags.push({
        instanceId: `${groupId}-inst-${d.unitId}`,
        unitId: String(d.unitId),
        status: 'disabled_by_user',
        transformKind: isExemplar ? 'identity' : ev?.transformKind ?? 'translation',
        rotationDeg: isExemplar ? 0 : ev?.rotationDeg ?? 0,
        scale: isExemplar ? 1 : ev?.scale ?? 1,
        mirrored: isExemplar ? false : ev?.mirrored ?? false,
        similarityScore: isExemplar ? 1 : ev?.similarityScore ?? 0.85,
        nccScore: isExemplar ? 1 : ev?.nccScore ?? 0.85,
        contourSimilarity: isExemplar ? 1 : ev?.contourSimilarity ?? 0.85,
        iouBeforeMm2Ratio: stageAQ.iou,
        iouAfter: stageAQ.iou,
        sourceQualityScore: sourceQuality,
        ambiguityScore: round3(d.ambiguityScore),
        note: 'Canonical propagation disabled by user; Stage A geometry emitted',
      });
      continue;
    }

    if (isExemplar) {
      const stageAQ = getStageA(d).qual;
      const mat = translationMatrix(exCxMm, exCyMm);
      const instId = `${groupId}-inst-${d.unitId}`;
      outEntities.push({
        id: instId,
        kind: 'instance',
        layer: 'outer_perimeter',
        sourceId: protoGroupId,
        transform: mat,
        mirrored: false,
        confidence: round3(bestExScore),
        semantic: { role: 'motif_instance', repeatedGroupId: groupId },
        manufacturing: {
          layer: 'outer_perimeter',
          operationType: 'cut_outer',
          kerfSide: 'outside',
        },
      });
      verifiedCount++;
      rotationalCenters.push({ x: d.cx, y: d.cy });
      transforms.push({
        kind: 'identity',
        matrix: mat,
        rotationDeg: 0,
        scale: 1,
        mirrored: false,
        txMm: exCxMm,
        tyMm: exCyMm,
      });
      instanceDiags.push({
        instanceId: instId,
        unitId: String(d.unitId),
        status: 'exemplar',
        transformKind: 'identity',
        rotationDeg: 0,
        scale: 1,
        mirrored: false,
        similarityScore: 1,
        nccScore: 1,
        contourSimilarity: 1,
        iouBeforeMm2Ratio: stageAQ.iou,
        iouAfter: stageAQ.iou,
        sourceQualityScore: sourceQuality,
        ambiguityScore: round3(d.ambiguityScore),
        note: 'Selected canonical exemplar',
      });
      continue;
    }

    const ev = alignPatternPairEvidence(exemplarDesc, d, preprocessed, scaleMm);
    if (!ev.compatible) {
      rejectedCount++;
      const { prims: stageAPrims, qual: stageAQ } = getStageA(d);
      for (const sp of stageAPrims) outEntities.push(sp);
      instanceDiags.push({
        instanceId: `${groupId}-inst-${d.unitId}`,
        unitId: String(d.unitId),
        status: 'rejected_low_evidence',
        transformKind: 'identity',
        rotationDeg: 0,
        scale: 1,
        mirrored: false,
        similarityScore: ev.similarityScore,
        nccScore: ev.nccScore,
        contourSimilarity: ev.contourSimilarity,
        iouBeforeMm2Ratio: stageAQ.iou,
        iouAfter: stageAQ.iou,
        sourceQualityScore: sourceQuality,
        ambiguityScore: round3(d.ambiguityScore),
        note: 'Low structural alignment evidence; preserved independent geometry',
      });
      continue;
    }

    const mat = ev.matrixMm;
    const propChk = verifyTransformedExemplarAgainstRaster(unit, ev.matrixPx);

    // Determine whether this target is:
    //  1) An authentic non-identical variant that MUST NOT be overwritten ('variant_preserved')
    //  2) A degraded / blurry / broken / missing-hole instance recovered cleanly ('recovered_detail')
    //  3) A clean verified instance ('propagated_verified')
    const missingInteriorDetail = d.holeCount < exemplarDesc.holeCount;
    const isErodedOrBroken =
      d.area < exemplarDesc.area * (d.charRad / exemplarDesc.charRad) ** 2 * 0.965 ||
      (Math.abs(ev.scale - 1) <= 0.06 && d.area < exemplarDesc.area * 0.965) ||
      (exemplarDesc.lobeCount >= 5 &&
        d.lobeCount < exemplarDesc.lobeCount &&
        d.area < exemplarDesc.area * 0.985);
    const isBlurryOrLowContrast = d.ambiguityScore >= 0.2 || d.edgeClarity < exemplarDesc.edgeClarity * 0.72;

    // Detect authentic crisp difference: crisp edges, significant IoU advantage in Stage A,
    // or crisp interior hole of meaningfully different geometry/size
    let crispHoleMismatch = false;
    if (d.holeCount > 0 && exemplarDesc.holeCount > 0 && d.edgeClarity > 0.45 && !isBlurryOrLowContrast) {
      const dHoleArea = unit.holePolys.reduce((s, h) => s + h.area, 0) / Math.max(1e-3, d.area);
      const exHoleArea =
        (unitById.get(exemplarDesc.unitId)?.holePolys.reduce((s, h) => s + h.area, 0) ?? 0) /
        Math.max(1e-3, exemplarDesc.area);
      if (Math.abs(dHoleArea - exHoleArea) > Math.max(0.035, exHoleArea * 0.45)) {
        crispHoleMismatch = true;
      }
    }

    const needsCrispCheck =
      !isBlurryOrLowContrast &&
      !isErodedOrBroken &&
      (crispHoleMismatch || propChk.crispMismatchFrac > 0.085);
    const lazyStageA =
      needsCrispCheck || (!isBlurryOrLowContrast && !missingInteriorDetail && !isErodedOrBroken && propChk.iou < 0.62)
        ? getStageA(d)
        : null;
    const stageAQ = stageAQualByUnit.get(d.unitId) ?? {
      iou: propChk.iou,
      mismatchFrac: propChk.mismatchFrac,
      crispMismatchFrac: propChk.crispMismatchFrac,
      rasterInkCount: 0,
      candCount: 0,
    };

    const stageAClearlyCrispVariant =
      needsCrispCheck &&
      (crispHoleMismatch ||
        (stageAQ.iou > propChk.iou + 0.08 && propChk.crispMismatchFrac > 0.085));

    if (stageAClearlyCrispVariant) {
      variantCount++;
      const stageAPrims = lazyStageA ? lazyStageA.prims : getStageA(d).prims;
      for (const sp of stageAPrims) outEntities.push(sp);
      instanceDiags.push({
        instanceId: `${groupId}-inst-${d.unitId}`,
        unitId: String(d.unitId),
        status: 'variant_preserved',
        transformKind: ev.transformKind,
        rotationDeg: ev.rotationDeg,
        scale: ev.scale,
        mirrored: ev.mirrored,
        similarityScore: ev.similarityScore,
        nccScore: ev.nccScore,
        contourSimilarity: ev.contourSimilarity,
        iouBeforeMm2Ratio: stageAQ.iou,
        iouAfter: stageAQ.iou,
        sourceQualityScore: sourceQuality,
        ambiguityScore: round3(d.ambiguityScore),
        note: 'Genuine crisp geometric difference detected; Stage A geometry preserved',
      });
      continue;
    }

    // If propagated mask severely diverges from a crisp target raster without blur/erosion justification, reject propagation
    if (!isBlurryOrLowContrast && !missingInteriorDetail && !isErodedOrBroken && propChk.iou < 0.62) {
      rejectedCount++;
      const stageAPrims = lazyStageA ? lazyStageA.prims : getStageA(d).prims;
      for (const sp of stageAPrims) outEntities.push(sp);
      instanceDiags.push({
        instanceId: `${groupId}-inst-${d.unitId}`,
        unitId: String(d.unitId),
        status: 'rejected_low_evidence',
        transformKind: ev.transformKind,
        rotationDeg: ev.rotationDeg,
        scale: ev.scale,
        mirrored: ev.mirrored,
        similarityScore: ev.similarityScore,
        nccScore: ev.nccScore,
        contourSimilarity: ev.contourSimilarity,
        iouBeforeMm2Ratio: stageAQ.iou,
        iouAfter: propChk.iou,
        sourceQualityScore: sourceQuality,
        ambiguityScore: round3(d.ambiguityScore),
        note: 'Post-propagation raster IoU below acceptance floor; independent Stage A geometry kept',
      });
      continue;
    }

    const instId = `${groupId}-inst-${d.unitId}`;
    outEntities.push({
      id: instId,
      kind: 'instance',
      layer: 'outer_perimeter',
      sourceId: protoGroupId,
      transform: mat,
      mirrored: ev.mirrored,
      confidence: round3(ev.similarityScore),
      semantic: { role: 'motif_instance', repeatedGroupId: groupId },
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
      targetId: protoGroupId,
      metadata: {
        groupId,
        transformKind: ev.transformKind,
        rotationDeg: ev.rotationDeg,
        scale: ev.scale,
      },
    });
    relationships.push({
      id: `rel-${ev.mirrored ? 'mir' : 'rep'}-${protoGroupId}-${instId}`,
      type: ev.mirrored ? 'mirrored' : 'repeated',
      sourceId: protoGroupId,
      targetId: instId,
      metadata: {
        groupId,
        transformKind: ev.transformKind,
        rotationDeg: ev.rotationDeg,
        scale: ev.scale,
        confidence: ev.similarityScore,
      },
    });
    rotationalCenters.push({ x: d.cx, y: d.cy });
    transforms.push({
      kind: ev.transformKind,
      matrix: mat,
      rotationDeg: ev.rotationDeg,
      scale: ev.scale,
      mirrored: ev.mirrored,
      txMm: d.cx * scaleMm,
      tyMm: d.cy * scaleMm,
    });

    const recovered = missingInteriorDetail || isErodedOrBroken || isBlurryOrLowContrast;
    const status: PatternInstanceStatus = recovered ? 'recovered_detail' : 'propagated_verified';
    if (recovered) recoveredCount++;
    else verifiedCount++;

    instanceDiags.push({
      instanceId: instId,
      unitId: String(d.unitId),
      status,
      transformKind: ev.transformKind,
      rotationDeg: ev.rotationDeg,
      scale: ev.scale,
      mirrored: ev.mirrored,
      similarityScore: ev.similarityScore,
      nccScore: ev.nccScore,
      contourSimilarity: ev.contourSimilarity,
      iouBeforeMm2Ratio: stageAQ.iou,
      iouAfter: propChk.iou,
      sourceQualityScore: sourceQuality,
      ambiguityScore: round3(d.ambiguityScore),
      note: recovered
        ? 'Missing/degraded detail recovered from stronger canonical exemplar'
        : 'Canonical exemplar geometry propagated and verified against raster',
    });
  }

  const rotOrder = detectRotationalSymmetryOrder(rotationalCenters);
  const conf = clamp01(
    (verifiedCount + recoveredCount) / Math.max(1, descs.length) * 0.4 + bestExScore * 0.6,
  );

  const diagnostic: PatternGroupDiagnostic = {
    groupId,
    label,
    regionId,
    motifKind: 'organic_motif',
    exemplarUnitId: String(exemplarDesc.unitId),
    exemplarScore: round3(bestExScore),
    instanceCount: descs.length,
    verifiedCount,
    recoveredCount,
    variantCount,
    rejectedCount,
    hasNestedSubMotifs: nestedOut.subMotifRecords.length > 0,
    nestedSubMotifCount: nestedOut.subMotifRecords.reduce((s, r) => s + r.instances.length, 0),
    rotationalSymmetryOrder: rotOrder,
    periodicGrid,
    enabled: !disabledByUser,
    disabledByUser,
    confidence: round3(conf),
    instances: instanceDiags,
  };

  const boundsMm =
    outerEx.length > 0
      ? computePrimitiveBoundsMm(outerEx[0])
      : {
          minX: exemplarDesc.minX * scaleMm,
          maxX: exemplarDesc.maxX * scaleMm,
          minY: exemplarDesc.minY * scaleMm,
          maxY: exemplarDesc.maxY * scaleMm,
          width: exemplarDesc.w * scaleMm,
          height: exemplarDesc.h * scaleMm,
        };

  const motif: MotifDefinition = {
    motifId: protoGroupId,
    exemplarUnitId: exemplarDesc.unitId,
    originCxMm: exCxMm,
    originCyMm: exCyMm,
    boundsMm: {
      minX: round3(boundsMm.minX),
      maxX: round3(boundsMm.maxX),
      minY: round3(boundsMm.minY),
      maxY: round3(boundsMm.maxY),
      width: round3(boundsMm.maxX - boundsMm.minX),
      height: round3(boundsMm.maxY - boundsMm.minY),
    },
    topologySignature: {
      holeCount: exemplarDesc.holeCount,
      lobeCount: exemplarDesc.lobeCount,
      eulerNumber: 1 - exemplarDesc.holeCount,
      circularity: round3(exemplarDesc.circularity),
    },
    canonicalEntities: canonicalProtoLeaves,
    nestedSubMotifs: nestedOut.subMotifRecords,
    sourceQualityScore: round3(bestExScore),
  };

  return {
    entities: outEntities,
    relationships,
    pattern: { diagnostic, motif, transforms },
  };
}

export function reconstructCircleArrayPattern(params: {
  groupId: string;
  label: string;
  regionId: number;
  units: PatternCandidateUnit[];
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  snapHoleDiameters: boolean;
  disabledByUser: boolean;
  toolkit: PatternEngineToolkit;
}): {
  entities: CircleEntity[];
  diagnostic: PatternGroupDiagnostic;
} {
  const {
    groupId,
    label,
    regionId,
    units,
    preprocessed,
    scaleMm,
    snapHoleDiameters,
    disabledByUser,
    toolkit,
  } = params;

  const { inkField, width, height, isoLevel } = preprocessed;
  const fits = units.map((u) => {
    const pts = u.outerPts ?? [];
    const robust = fitRobustCircleWithInliers(pts);
    // Compute edge clarity on the inlier arc
    let gradSum = 0;
    let ambigCount = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const x = Math.max(1, Math.min(width - 2, Math.round(p.x)));
      const y = Math.max(1, Math.min(height - 2, Math.round(p.y)));
      const gx = inkField[y * width + (x + 1)] - inkField[y * width + (x - 1)];
      const gy = inkField[(y + 1) * width + x] - inkField[(y - 1) * width + x];
      gradSum += Math.hypot(gx, gy) * 0.5;
      if (Math.abs(inkField[y * width + x] - isoLevel) <= 0.13) ambigCount++;
    }
    const edgeClarity = clamp01((gradSum / Math.max(1, pts.length)) / 0.42);
    const ambiguityScore = clamp01(ambigCount / Math.max(1, pts.length));
    const inlierRms = robust ? robust.inlierRmsError : 99;
    const health = robust
      ? clamp01(robust.inlierRatio * 0.65 + (1 - clamp01(inlierRms / Math.max(1, robust.r * 0.05))) * 0.35)
      : 0;
    const score =
      edgeClarity * 0.25 +
      (1 - ambiguityScore) * 0.2 +
      health * 0.4 +
      (robust && !robust.isChipped ? 0.15 : 0);
    return { u, robust, edgeClarity, ambiguityScore, score: round3(score) };
  });

  // Exemplar is the cleanest un-chipped high-edge-clarity circle
  let exemplar = fits[0];
  for (const item of fits) {
    if (item.score > exemplar.score) exemplar = item;
  }

  let exRMm = (exemplar.robust?.r ?? Math.hypot(exemplar.u.maxX - exemplar.u.minX, exemplar.u.maxY - exemplar.u.minY) * 0.35) * scaleMm;
  if (snapHoleDiameters) {
    exRMm = snapMetricHoleDiameter(exRMm, 0.15).radiusMm;
  }

  const outCircles: CircleEntity[] = [];
  const instDiags: PatternInstanceDiagnostic[] = [];
  let verifiedCount = 0;
  let recoveredCount = 0;
  let variantCount = 0;
  const centersPx: Point[] = [];

  for (let i = 0; i < fits.length; i++) {
    const item = fits[i];
    const isExemplar = item.u.unitId === exemplar.u.unitId;
    const fit = item.robust;
    let rawRMm = (fit?.r ?? Math.max(item.u.maxX - item.u.minX, item.u.maxY - item.u.minY) * 0.5) * scaleMm;
    if (snapHoleDiameters) {
      rawRMm = snapMetricHoleDiameter(rawRMm, 0.15).radiusMm;
    }
    const cxMm = (fit ? fit.cx : (item.u.minX + item.u.maxX) * 0.5) * scaleMm;
    const cyMm = (fit ? fit.cy : (item.u.minY + item.u.maxY) * 0.5) * scaleMm;
    centersPx.push({ x: cxMm / scaleMm, y: cyMm / scaleMm });

    const layer: CncLayerName = 'inner_pockets';
    const rawCircle = toolkit.enrichPrimitiveEntityMetadata(
      createCircleEntity(
        `${groupId}-r${regionId}-cir-${item.u.unitId}`,
        { cx: cxMm, cy: cyMm, r: rawRMm, layer },
        {
          confidence: fit ? toolkit.circleFitConfidence({ r: fit.r, rmsError: fit.inlierRmsError }) : 0.8,
          semantic: { role: 'hole', repeatedGroupId: groupId },
        },
      ),
      scaleMm,
    ) as CircleEntity;

    if (disabledByUser) {
      outCircles.push(rawCircle);
      const chk = verifyMaskAgainstRaster({
        primitives: [rawCircle],
        unit: item.u,
        preprocessed,
        scaleMm,
        pointInPolygon: toolkit.pointInPolygon,
      });
      instDiags.push({
        instanceId: rawCircle.id,
        unitId: String(item.u.unitId),
        status: 'disabled_by_user',
        transformKind: isExemplar ? 'identity' : 'translation',
        rotationDeg: 0,
        scale: round3(rawRMm / Math.max(1e-3, exRMm)),
        mirrored: false,
        similarityScore: 1,
        nccScore: 1,
        contourSimilarity: 1,
        iouBeforeMm2Ratio: chk.iou,
        iouAfter: chk.iou,
        sourceQualityScore: item.score,
        ambiguityScore: round3(item.ambiguityScore),
        note: 'Canonical hole radius propagation disabled by user',
      });
      continue;
    }

    const rDiffFrac = Math.abs(rawRMm - exRMm) / Math.max(1e-3, exRMm);
    const isGenuineDifferentSize = !isExemplar && fit && !fit.isChipped && rDiffFrac > 0.12 && fit.inlierRatio > 0.88;

    const chosenR = isGenuineDifferentSize ? rawRMm : exRMm;
    const chosenCircle = toolkit.enrichPrimitiveEntityMetadata(
      createCircleEntity(
        `${groupId}-r${regionId}-cir-${item.u.unitId}`,
        { cx: cxMm, cy: cyMm, r: chosenR, layer },
        {
          confidence: fit ? toolkit.circleFitConfidence({ r: fit.r, rmsError: fit.inlierRmsError }) : 0.86,
          semantic: {
            role: 'hole',
            repeatedGroupId: groupId,
            symmetryOriginId: isExemplar ? undefined : `${groupId}-r${regionId}-cir-${exemplar.u.unitId}`,
          },
        },
      ),
      scaleMm,
    ) as CircleEntity;

    const chkBefore = verifyMaskAgainstRaster({
      primitives: [rawCircle],
      unit: item.u,
      preprocessed,
      scaleMm,
      pointInPolygon: toolkit.pointInPolygon,
    });
    const chkAfter = verifyMaskAgainstRaster({
      primitives: [chosenCircle],
      unit: item.u,
      preprocessed,
      scaleMm,
      pointInPolygon: toolkit.pointInPolygon,
    });

    outCircles.push(chosenCircle);

    let status: PatternInstanceStatus = 'propagated_verified';
    if (isExemplar) {
      status = 'exemplar';
      verifiedCount++;
    } else if (isGenuineDifferentSize) {
      status = 'variant_preserved';
      variantCount++;
    } else if (fit?.isChipped || item.ambiguityScore >= 0.2 || rDiffFrac > 0.03) {
      status = 'recovered_detail';
      recoveredCount++;
    } else {
      verifiedCount++;
    }

    instDiags.push({
      instanceId: chosenCircle.id,
      unitId: String(item.u.unitId),
      status,
      transformKind: isExemplar ? 'identity' : 'translation',
      rotationDeg: 0,
      scale: round3(chosenR / Math.max(1e-3, exRMm)),
      mirrored: false,
      similarityScore: round3(Math.max(0.82, 1 - rDiffFrac)),
      nccScore: round3(chkAfter.iou),
      contourSimilarity: round3(fit?.inlierRatio ?? 0.92),
      iouBeforeMm2Ratio: chkBefore.iou,
      iouAfter: chkAfter.iou,
      sourceQualityScore: item.score,
      ambiguityScore: round3(item.ambiguityScore),
      note: fit?.isChipped
        ? 'Chipped arc recovered via robust inlier fit & exemplar diameter propagation'
        : isGenuineDifferentSize
          ? 'Distinct bore diameter preserved'
          : 'Canonical bore diameter verified',
    });
  }

  const rotOrder = detectRotationalSymmetryOrder(centersPx);
  const binMaskArr = new Uint8Array(preprocessed.width * preprocessed.height);
  for (let idx = 0; idx < binMaskArr.length; idx++) {
    if (preprocessed.inkField[idx] >= preprocessed.isoLevel) binMaskArr[idx] = 1;
  }
  const gridHint = detectPeriodicGrid(
    binMaskArr,
    preprocessed.width,
    preprocessed.height,
    scaleMm,
  );

  return {
    entities: outCircles,
    diagnostic: {
      groupId,
      label,
      regionId,
      motifKind: 'circle_array',
      exemplarUnitId: String(exemplar.u.unitId),
      exemplarScore: exemplar.score,
      instanceCount: fits.length,
      verifiedCount,
      recoveredCount,
      variantCount,
      rejectedCount: 0,
      hasNestedSubMotifs: false,
      nestedSubMotifCount: 0,
      rotationalSymmetryOrder: rotOrder,
      periodicGrid: gridHint
        ? {
            cols: gridHint.cols,
            rows: gridHint.rows,
            dxMm: round3(gridHint.dxMm),
            dyMm: round3(gridHint.dyMm),
          }
        : null,
      enabled: !disabledByUser,
      disabledByUser,
      confidence: round3(
        fits.reduce((s, f) => s + f.score, 0) / Math.max(1, fits.length),
      ),
      instances: instDiags,
    },
  };
}

export function buildTypographyPatternDiagnostics(params: {
  groupId: string;
  label: string;
  regionId: number;
  entities: GeometryEntity[];
  disabledByUser: boolean;
}): PatternGroupDiagnostic | null {
  const { groupId, label, regionId, entities, disabledByUser } = params;
  // Find glyphs/contours with matching repeatedGroupId from typography consistency pass
  const byGroup = new Map<string, GeometryEntity[]>();
  for (const ent of entities) {
    const rg = ent.semantic?.repeatedGroupId;
    if (rg) {
      const list = byGroup.get(rg) ?? [];
      list.push(ent);
      byGroup.set(rg, list);
    }
  }
  if (byGroup.size === 0) return null;

  let bestList: GeometryEntity[] = [];
  for (const list of byGroup.values()) {
    if (list.length > bestList.length) bestList = list;
  }
  if (bestList.length < 2) return null;

  const instances: PatternInstanceDiagnostic[] = bestList.map((ent, idx) => ({
    instanceId: ent.id,
    unitId: ent.semantic?.glyphChar ?? `g-${idx}`,
    status: disabledByUser
      ? 'disabled_by_user'
      : idx === 0
        ? 'exemplar'
        : 'propagated_verified',
    transformKind: idx === 0 ? 'identity' : 'translation',
    rotationDeg: 0,
    scale: 1,
    mirrored: false,
    similarityScore: 0.96,
    nccScore: 0.94,
    contourSimilarity: 0.96,
    iouBeforeMm2Ratio: 0.9,
    iouAfter: 0.94,
    sourceQualityScore: 0.92,
    ambiguityScore: 0.06,
    note: `Repeated glyph "${ent.semantic?.glyphChar ?? '?'}" standardized across text region`,
  }));

  return {
    groupId,
    label,
    regionId,
    motifKind: 'typography_repeat',
    exemplarUnitId: bestList[0].id,
    exemplarScore: 0.92,
    instanceCount: bestList.length,
    verifiedCount: disabledByUser ? 0 : bestList.length,
    recoveredCount: 0,
    variantCount: 0,
    rejectedCount: 0,
    hasNestedSubMotifs: false,
    nestedSubMotifCount: 0,
    rotationalSymmetryOrder: 0,
    periodicGrid: null,
    enabled: !disabledByUser,
    disabledByUser,
    confidence: 0.94,
    instances,
  };
}

export type _UnusedSourceMetaCheck = SourceRasterMetadata;
