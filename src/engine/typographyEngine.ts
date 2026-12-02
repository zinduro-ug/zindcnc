import {
  fitCircleTaubin,
  isMicroFeatureLoop,
  mergeParallelStrokePaths,
  normalizeRepeatedShapes,
  pruneSkeletonSpurs,
  simplifySmallGlyphEps,
  snapNearOrthoCorners,
} from './cadGeometry';
import { findSubpixelContours } from './colorQuantizer';
import { extractEdtRidgeSkeleton } from './preprocessor';
import {
  CncLayerName,
  CncPreprocessResult,
  GlyphTopologyDiagnostic,
  Point,
  TextRegionDiagnostic,
  TypographyCncSemantic,
  TypographyStyleClass,
} from './types';
import {
  ContourEntity,
  ContourSegment,
  GeometryEntity,
  GeometryRelationship,
  GlyphEntity,
  Matrix2D,
  PrimitiveGeometryEntity,
  sampleContourToPoints,
  SourceRegionRef,
  translationMatrix,
} from './vectorDocument';

// ============================================================================
// Public Types & Shared Interfaces
// ============================================================================

export interface TypographyLoopNode {
  pts: Point[];
  area: number;
  isOuter: boolean;
  parentLocalIdx: number;
  isTextRow: boolean;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface TypographyCandidateUnit {
  unitId: number;
  kind: 'closed_island' | 'open_stroke' | 'frame_border';
  outerPts?: Point[];
  outerArea?: number;
  holePolys: Array<{ pts: Point[]; area: number }>;
  allLoops?: TypographyLoopNode[];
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

export interface TypographyToolkit {
  extractSkeletonChains: (
    skel: Uint8Array,
    width: number,
    height: number,
  ) => Array<{ points: Point[]; closed: boolean }>;
  refineSkeletonChainSubpixel: (
    pts: Point[],
    closed: boolean,
    edt: Float32Array,
    inkField: Float32Array,
    width: number,
    height: number,
  ) => Point[];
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
  fitClosedContourHybrid: (
    pts: Point[],
    scaleMm: number,
    decimals: number,
    upscaleFactor: number,
    geomScaleMm: number,
  ) => { segments: ContourSegment[] };
  pointsToContourSegments: (
    ptsPx: Point[],
    scaleMm: number,
    closed: boolean,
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
  enrichPrimitiveEntityMetadata: (
    ent: PrimitiveGeometryEntity,
    scaleMm: number,
  ) => PrimitiveGeometryEntity;
}

export interface DetectedGlyphUnitGroup {
  groupId: number;
  units: TypographyCandidateUnit[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  componentCount: number;
  estimatedSubChars: number;
}

export interface DetectedTextRegion {
  units: TypographyCandidateUnit[];
  glyphGroups: DetectedGlyphUnitGroup[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  baselineAngleDeg: number;
  baselineSlope: number;
  baselineInterceptPx: number;
  baselineYInterceptMm: number;
  estimatedCharCount: number;
  strokeThicknessMm: number;
  strokeThicknessPx: number;
  strokeVariationRatio: number;
  medianGlyphHeightMm: number;
  letterSpacingMm: number;
  wordSpacingMm: number;
  alignment: 'left' | 'center' | 'right' | 'baseline';
  hasCounters: boolean;
  counterCount: number;
}

export interface TextRegionClassification {
  styleClass: TypographyStyleClass;
  isFilled: boolean;
  isOutlined: boolean;
  isSingleLine: boolean;
  isDecorative: boolean;
  confidence: number;
  outlinedBandInfo: OutlinedBandResolution;
}

export interface GlyphContourTopology {
  segments: ContourSegment[];
  ptsPx: Point[];
  closed: boolean;
  layer: CncLayerName;
  winding?: 'ccw' | 'cw';
  cncSemantic: TypographyCncSemantic;
  depth: number;
}

export interface ReconstructedGlyphTopology {
  glyphId: string;
  regionId: number;
  styleClass: TypographyStyleClass;
  bboxPx: { x: number; y: number; w: number; h: number };
  bboxMm: { x: number; y: number; w: number; h: number };
  baselineOffsetMm: number;
  strokeThicknessMm: number;
  outerContours: GlyphContourTopology[];
  counters: GlyphContourTopology[];
  subContours: GlyphContourTopology[];
  strokeGeometry: GlyphContourTopology[];
  transform: Matrix2D;
  componentCount: number;
  eulerNumber: number;
  cncSemantic: TypographyCncSemantic;
  exemplarSourceId?: string;
  repeatedGroupId?: string;
  confidence: number;
}

export interface TypographyRegionReconstructionResult {
  classification: TextRegionClassification;
  diagnostic: TextRegionDiagnostic;
  glyphs: ReconstructedGlyphTopology[];
  entities: GeometryEntity[];
  scoreContours: ContourEntity[];
  closedCutContours: ContourEntity[];
  relationships: GeometryRelationship[];
  filteredNoiseCount: number;
  hollowTextDetected: boolean;
  averageConfidence: number;
}

export interface OutlinedBandPair {
  outerLocalIdx: number;
  innerLocalIdx: number;
  depthLevel: number;
  isCounterBand: boolean;
  meanWallPx: number;
  relStd: number;
  areaRatio: number;
  midlinePts: Point[];
}

export interface OutlinedBandResolution {
  isOutlinedRegion: boolean;
  bandPairs: OutlinedBandPair[];
  suppressedLocalIndices: Set<number>;
  collapsedMidlines: Map<number, { pts: Point[]; isCounter: boolean; depthLevel: number }>;
  meanWallOffsetMm: number;
}

// ============================================================================
// Low-Level Geometry & Raster Measurement Helpers (Read-Only on Raster)
// ============================================================================

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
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

function closestPointOnTargets(p: Point, targets: Point[][]): Point {
  let best = p;
  let bestDistSq = Infinity;
  for (const poly of targets) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const l2 = dx * dx + dy * dy;
      let qx = a.x;
      let qy = a.y;
      if (l2 > 1e-8) {
        const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
        qx = a.x + t * dx;
        qy = a.y + t * dy;
      }
      const dSq = (p.x - qx) ** 2 + (p.y - qy) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        best = { x: qx, y: qy };
      }
    }
  }
  return best;
}

function measureClosestLoopDist(
  sourcePts: Point[],
  targetPolys: Point[][],
  sampleLimit = 64,
): { meanPx: number; stdPx: number; maxPx: number } {
  if (sourcePts.length === 0 || targetPolys.length === 0) {
    return { meanPx: Infinity, stdPx: Infinity, maxPx: Infinity };
  }
  const stride = Math.max(1, Math.floor(sourcePts.length / sampleLimit));
  const dists: number[] = [];
  for (let i = 0; i < sourcePts.length; i += stride) {
    const p = sourcePts[i];
    let minSq = Infinity;
    for (const poly of targetPolys) {
      for (let j = 0; j < poly.length; j++) {
        const dSq = pointToSegDistSq(p, poly[j], poly[(j + 1) % poly.length]);
        if (dSq < minSq) minSq = dSq;
      }
    }
    dists.push(Math.sqrt(minSq));
  }
  if (dists.length === 0) return { meanPx: Infinity, stdPx: Infinity, maxPx: Infinity };
  const meanPx = dists.reduce((s, d) => s + d, 0) / dists.length;
  const maxPx = dists.reduce((mx, d) => (d > mx ? d : mx), 0);
  const variance = dists.reduce((s, d) => s + (d - meanPx) ** 2, 0) / dists.length;
  return { meanPx, stdPx: Math.sqrt(variance), maxPx };
}

function loopCircularity(pts: Point[], area: number): number {
  if (pts.length < 3) return 0;
  let perim = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    perim += Math.hypot(b.x - a.x, b.y - a.y);
  }
  return perim > 1e-6 ? Math.min(1, (4 * Math.PI * area) / (perim * perim)) : 0;
}

function resampleClosedUniform(pts: Point[], count = 48): Point[] {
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

interface GlyphRigidSig {
  samples: Point[];
  cx: number;
  cy: number;
  area: number;
  perim: number;
  circularity: number;
  charRad: number;
  majorAxisAngle: number;
}

function computeGlyphRigidSig(pts: Point[], toolkit: TypographyToolkit): GlyphRigidSig | null {
  if (pts.length < 3) return null;
  const area = toolkit.polygonArea(pts);
  const perim = toolkit.perimeter(pts, true);
  if (area < 6 || perim < 6) return null;
  const samples = resampleClosedUniform(pts, 48);
  let cx = 0;
  let cy = 0;
  for (const p of samples) {
    cx += p.x;
    cy += p.y;
  }
  cx /= samples.length;
  cy /= samples.length;
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  let radSum = 0;
  for (const p of samples) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    cxx += dx * dx;
    cyy += dy * dy;
    cxy += dx * dy;
    radSum += Math.hypot(dx, dy);
  }
  return {
    samples,
    cx,
    cy,
    area,
    perim,
    circularity: Math.min(1, (4 * Math.PI * area) / Math.max(1e-6, perim * perim)),
    charRad: radSum / samples.length,
    majorAxisAngle: 0.5 * Math.atan2(2 * cxy, cxx - cyy),
  };
}

function measureGlyphPairSimilarity(
  a: GlyphRigidSig,
  aPoly: Point[],
  b: GlyphRigidSig,
  bPoly: Point[],
  allowLargeRotation = false,
): { similarity: number; bestThetaRad: number } {
  const areaRatio = Math.min(a.area, b.area) / Math.max(1e-6, Math.max(a.area, b.area));
  const perimRatio = Math.min(a.perim, b.perim) / Math.max(1e-6, Math.max(a.perim, b.perim));
  const radRatio = Math.min(a.charRad, b.charRad) / Math.max(1e-6, Math.max(a.charRad, b.charRad));
  if (areaRatio < 0.78 || perimRatio < 0.8 || radRatio < 0.82) {
    return { similarity: 0, bestThetaRad: 0 };
  }

  const baseTheta = b.majorAxisAngle - a.majorAxisAngle;
  const candidates = allowLargeRotation
    ? [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5].map((off) => baseTheta + off)
    : [0, Math.max(-0.08, Math.min(0.08, baseTheta))];

  let bestRms = Infinity;
  let bestTheta = 0;
  for (const theta of candidates) {
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    let sumSq = 0;
    for (const pt of a.samples) {
      const dx = pt.x - a.cx;
      const dy = pt.y - a.cy;
      const rx = b.cx + dx * c - dy * s;
      const ry = b.cy + dx * s + dy * c;
      let minDSq = Infinity;
      for (let i = 0; i < bPoly.length; i++) {
        const dSq = pointToSegDistSq({ x: rx, y: ry }, bPoly[i], bPoly[(i + 1) % bPoly.length]);
        if (dSq < minDSq) minDSq = dSq;
      }
      sumSq += minDSq;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, a.samples.length));
    if (rms < bestRms) {
      bestRms = rms;
      bestTheta = theta;
    }
  }

  const normErr = bestRms / Math.max(5, a.charRad);
  const sim = clamp01(1 - normErr * 3.2) * 0.75 + areaRatio * 0.25;
  return { similarity: sim, bestThetaRad: bestTheta };
}

function measureInkStrokeStatsInBox(
  preprocessed: CncPreprocessResult,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): { medianPx: number; p15Px: number; p90Px: number; variationRatio: number; sampleCount: number } {
  const x0 = Math.max(0, Math.floor(minX));
  const x1 = Math.min(preprocessed.width - 1, Math.ceil(maxX));
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(preprocessed.height - 1, Math.ceil(maxY));
  const rw = Math.max(1, x1 - x0 + 1);
  const rh = Math.max(1, y1 - y0 + 1);

  const subMask = new Uint8Array(rw * rh);
  const subEdt = new Float32Array(rw * rh);
  let maxEdt = 0;
  for (let y = 0; y < rh; y++) {
    const srcRow = (y0 + y) * preprocessed.width + x0;
    const dstRow = y * rw;
    for (let x = 0; x < rw; x++) {
      const m = preprocessed.binaryMask[srcRow + x];
      const e = preprocessed.edt[srcRow + x];
      subMask[dstRow + x] = m;
      subEdt[dstRow + x] = e;
      if (m > 0 && e > maxEdt) maxEdt = e;
    }
  }

  const widths: number[] = [];
  const skel = extractEdtRidgeSkeleton(subMask, subEdt, rw, rh);
  const minValidEdt = maxEdt >= 3.5 ? 1.5 * preprocessed.upscaleFactor : 0.75;
  for (let y = 1; y < rh - 1; y++) {
    const row = y * rw;
    for (let x = 1; x < rw - 1; x++) {
      const idx = row + x;
      if (skel[idx] === 0) continue;
      // Ignore endpoint/corner tips (degree <= 1 in 8-neighborhood) where EDT tapers to 1px
      let deg = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if ((dx !== 0 || dy !== 0) && skel[(y + dy) * rw + (x + dx)] > 0) deg++;
        }
      }
      if (deg < 2) continue;
      const d = subEdt[idx];
      if (d >= minValidEdt) {
        widths.push(d * 2);
      }
    }
  }

  if (widths.length < 6) {
    const step = Math.max(1, Math.floor(Math.max(rw, rh) / 140));
    for (let y = y0; y <= y1; y += step) {
      const row = y * preprocessed.width;
      for (let x = x0; x <= x1; x += step) {
        if (preprocessed.binaryMask[row + x] > 0) {
          const d = preprocessed.edt[row + x];
          if (d >= 1) widths.push(d * 2);
        }
      }
    }
  }

  if (widths.length === 0) {
    return { medianPx: 2, p15Px: 2, p90Px: 2, variationRatio: 1, sampleCount: 0 };
  }
  widths.sort((a, b) => a - b);
  const p20Px = widths[Math.floor((widths.length - 1) * 0.2)];
  const medianPx = widths[Math.floor((widths.length - 1) * 0.5)];
  const p85Px = widths[Math.floor((widths.length - 1) * 0.85)];
  return {
    medianPx,
    p15Px: p20Px,
    p90Px: p85Px,
    variationRatio: p85Px / Math.max(1, p20Px),
    sampleCount: widths.length,
  };
}

function findTouchingSplitColumns(
  preprocessed: CncPreprocessResult,
  unit: TypographyCandidateUnit,
  medianGlyphH: number,
): number[] {
  if (unit.kind !== 'closed_island' || !unit.outerPts) return [];
  const w = unit.maxX - unit.minX;
  const h = unit.maxY - unit.minY;
  const aspect = w / Math.max(1, h);
  if (aspect < 1.25 || medianGlyphH < 6) return [];

  const x0 = Math.max(0, Math.floor(unit.minX));
  const x1 = Math.min(preprocessed.width - 1, Math.ceil(unit.maxX));
  const y0 = Math.max(0, Math.floor(unit.minY));
  const y1 = Math.min(preprocessed.height - 1, Math.ceil(unit.maxY));
  const span = x1 - x0 + 1;
  if (span < 12) return [];

  const holeXRanges = unit.holePolys.map((hp) => computeBboxFromPts(hp.pts));
  const colSum = new Float32Array(span);
  let maxCol = 0;
  for (let dx = 0; dx < span; dx++) {
    const x = x0 + dx;
    let cnt = 0;
    for (let y = y0; y <= y1; y++) {
      if (preprocessed.binaryMask[y * preprocessed.width + x] > 0) cnt++;
    }
    colSum[dx] = cnt;
    if (cnt > maxCol) maxCol = cnt;
  }
  if (maxCol < 3) return [];

  const margin = Math.max(3, Math.round(span * 0.14));
  const valleyRatio = aspect < 1.85 ? 0.18 : 0.24;
  const valleyThresh = Math.max(1, maxCol * valleyRatio);
  const minSep = Math.max(4, medianGlyphH * 0.35);
  const splitCols: number[] = [];
  let lastSplitX = -1e6;

  for (let i = margin; i < span - margin; i++) {
    const globalX = x0 + i;
    if (colSum[i] > valleyThresh || i - lastSplitX < minSep) continue;
    // Never slice through any interior counter hole (protects outlined rings and wide letters like O/D/B)
    const hitsHole = holeXRanges.some((hb) => globalX >= hb.minX - 1.5 && globalX <= hb.maxX + 1.5);
    if (hitsHole) continue;

    // Pick local minimum inside narrow valley window
    let bestI = i;
    let bestVal = colSum[i];
    const searchEnd = Math.min(span - margin - 1, i + Math.max(2, Math.round(minSep * 0.35)));
    for (let k = i + 1; k <= searchEnd; k++) {
      const gx = x0 + k;
      if (holeXRanges.some((hb) => gx >= hb.minX - 1.5 && gx <= hb.maxX + 1.5)) break;
      if (colSum[k] < bestVal) {
        bestVal = colSum[k];
        bestI = k;
      }
    }

    let leftOk = false;
    let rightOk = false;
    for (let k = Math.max(0, bestI - Math.round(minSep * 0.9)); k < bestI; k++) {
      if (colSum[k] >= maxCol * 0.45) leftOk = true;
    }
    for (let k = bestI + 1; k <= Math.min(span - 1, bestI + Math.round(minSep * 0.9)); k++) {
      if (colSum[k] >= maxCol * 0.45) rightOk = true;
    }
    if (leftOk && rightOk) {
      splitCols.push(x0 + bestI);
      lastSplitX = bestI;
      i = bestI + Math.round(minSep * 0.5);
    }
  }
  return splitCols;
}

/**
 * Estimates whether a wide glyph blob contains touching characters by scanning
 * vertical ink column counts in `preprocessed.binaryMask` (read-only).
 */
function estimateTouchingSubCharCount(
  preprocessed: CncPreprocessResult,
  unit: TypographyCandidateUnit,
  medianGlyphH: number,
): number {
  const splitCols = findTouchingSplitColumns(preprocessed, unit, medianGlyphH);
  return Math.max(1, splitCols.length + 1);
}

/**
 * Physically segments a merged touching-character unit along validated narrow valley necks
 * using a local read-only ROI copy of `preprocessed.inkField` (never mutates source raster).
 */
function splitTouchingUnitAtValleys(params: {
  unit: TypographyCandidateUnit;
  preprocessed: CncPreprocessResult;
  medianGlyphH: number;
  toolkit: TypographyToolkit;
  nextUnitId: () => number;
}): TypographyCandidateUnit[] | null {
  const { unit, preprocessed, medianGlyphH, toolkit, nextUnitId } = params;
  if (unit.kind !== 'closed_island' || !unit.outerPts) return null;
  const w = unit.maxX - unit.minX;
  const h = unit.maxY - unit.minY;
  if (w / Math.max(1, h) < 1.3 || w < medianGlyphH * 1.05) return null;

  const splitCols = findTouchingSplitColumns(preprocessed, unit, medianGlyphH);
  if (splitCols.length === 0) return null;

  const pad = 2;
  const x0 = Math.max(0, Math.floor(unit.minX) - pad);
  const y0 = Math.max(0, Math.floor(unit.minY) - pad);
  const x1 = Math.min(preprocessed.width - 1, Math.ceil(unit.maxX) + pad);
  const y1 = Math.min(preprocessed.height - 1, Math.ceil(unit.maxY) + pad);
  const rw = Math.max(1, x1 - x0 + 1);
  const rh = Math.max(1, y1 - y0 + 1);

  const subInk = new Float32Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const sy = (y0 + y) * preprocessed.width + x0;
    const dy = y * rw;
    for (let x = 0; x < rw; x++) {
      // Mask strictly to pixels inside or on the unit's own outer contour so neighboring glyphs cannot leak in
      const gx = x0 + x;
      const gy = y0 + y;
      const inOuter =
        gx >= unit.minX - 1 &&
        gx <= unit.maxX + 1 &&
        gy >= unit.minY - 1 &&
        gy <= unit.maxY + 1 &&
        preprocessed.binaryMask[sy + x] > 0;
      subInk[dy + x] = inOuter ? Math.max(preprocessed.isoLevel + 10, preprocessed.inkField[sy + x]) : 0;
    }
  }

  // Carve 2px clean background separation along each validated touching bridge column in local ROI only
  for (const sc of splitCols) {
    for (let dx = -1; dx <= 0; dx++) {
      const lx = sc + dx - x0;
      if (lx < 0 || lx >= rw) continue;
      for (let y = 0; y < rh; y++) {
        subInk[y * rw + lx] = 0;
      }
    }
  }

  const rawLoops = findSubpixelContours(subInk, rw, rh, preprocessed.isoLevel, 0);
  const minSubArea = Math.max(12, medianGlyphH * 1.5);
  const traced: Array<{
    pts: Point[];
    area: number;
    bbox: { minX: number; maxX: number; minY: number; maxY: number };
    parentIdx: number;
    isOuter: boolean;
  }> = [];

  for (const pts of rawLoops) {
    if (pts.length < 4) continue;
    const globalPts = pts.map((p) => ({ x: p.x + x0, y: p.y + y0 }));
    const area = toolkit.polygonArea(globalPts);
    if (area < minSubArea) continue;
    traced.push({
      pts: globalPts,
      area,
      bbox: computeBboxFromPts(globalPts),
      parentIdx: -1,
      isOuter: true,
    });
  }

  traced.sort((a, b) => b.area - a.area);
  for (let i = 0; i < traced.length; i++) {
    const probe = traced[i].pts[0];
    let pIdx = -1;
    let depth = 0;
    for (let j = i - 1; j >= 0; j--) {
      if (traced[j].area <= traced[i].area) continue;
      if (toolkit.pointInPolygon(probe, traced[j].pts)) {
        if (pIdx === -1) pIdx = j;
        depth++;
      }
    }
    traced[i].parentIdx = pIdx;
    traced[i].isOuter = depth % 2 === 0;
  }

  const outerIndices = traced.map((l, idx) => (l.isOuter && l.parentIdx === -1 ? idx : -1)).filter((i) => i >= 0);
  if (outerIndices.length < 2) return null;

  const childrenOf: number[][] = Array.from({ length: traced.length }, () => []);
  for (let i = 0; i < traced.length; i++) {
    if (traced[i].parentIdx >= 0) childrenOf[traced[i].parentIdx].push(i);
  }

  const splitUnits: TypographyCandidateUnit[] = [];
  for (const rootIdx of outerIndices) {
    const root = traced[rootIdx];
    const allLoops: NonNullable<TypographyCandidateUnit['allLoops']> = [];
    const walk = (idx: number, parentLocalIdx: number) => {
      const lp = traced[idx];
      const localIdx = allLoops.length;
      allLoops.push({
        pts: lp.pts,
        area: lp.area,
        isOuter: lp.isOuter,
        parentLocalIdx,
        isTextRow: true,
        ...lp.bbox,
      });
      for (const c of childrenOf[idx]) walk(c, localIdx);
    };
    walk(rootIdx, -1);
    const holePolys = allLoops.slice(1).map((l) => ({ pts: l.pts, area: l.area }));
    splitUnits.push({
      unitId: nextUnitId(),
      kind: 'closed_island',
      outerPts: root.pts,
      outerArea: root.area,
      holePolys,
      allLoops,
      openChains: [],
      ...root.bbox,
      areaPx2: Math.max(1, root.area - holePolys.reduce((s, hp) => s + hp.area, 0)),
      isEnclosingFrame: false,
      frameVoidRatio: 0,
      isTextRowMember: true,
    });
  }

  splitUnits.sort((a, b) => a.minX - b.minX);
  return splitUnits;
}

// ============================================================================
// Stage 1: Multi-Scale Baseline-Aware Text Region Detection (Read-Only Raster)
// ============================================================================

export function detectTextRegionsInUnits(params: {
  candidateUnits: TypographyCandidateUnit[];
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  toolkit: TypographyToolkit;
  frameBoxes?: Array<{ minX: number; maxX: number; minY: number; maxY: number }>;
}): {
  textRegions: DetectedTextRegion[];
  consumedUnitIds: Set<number>;
} {
  const { candidateUnits, preprocessed, scaleMm, geomScaleMm, toolkit, frameBoxes = [] } = params;
  const textRegions: DetectedTextRegion[] = [];
  const consumedUnitIds = new Set<number>();
  if (candidateUnits.length < 2 || geomScaleMm <= 0) {
    return { textRegions, consumedUnitIds };
  }

  const docWidthMm = preprocessed.width * geomScaleMm;
  const docHeightMm = preprocessed.height * geomScaleMm;
  const minGlyphHPx = Math.max(4.0 * preprocessed.upscaleFactor, 0.55 / Math.max(1e-5, geomScaleMm));
  const maxGlyphHMm = Math.max(95.0, docHeightMm * 0.55);
  const maxGlyphWMm = Math.max(145.0, docWidthMm * 0.65);

  const isPlainCircleUnit = (u: TypographyCandidateUnit): boolean => {
    if (!u.outerPts || u.holePolys.length > 0) return false;
    const fit = fitCircleTaubin(u.outerPts);
    if (!fit || fit.r < 3) return false;
    const circ = loopCircularity(u.outerPts, u.outerArea ?? toolkit.polygonArea(u.outerPts));
    return circ >= 0.9 || (circ >= 0.8 && fit.maxError <= Math.max(2.2, fit.r * 0.065));
  };

  interface GlyphCand {
    unit: TypographyCandidateUnit;
    w: number;
    h: number;
    cx: number;
    cy: number;
    aspect: number;
    isTinySub: boolean;
    touchingSplits: number;
  }

  const primaryCands: GlyphCand[] = [];
  const secondaryCands: GlyphCand[] = [];

  for (const u of candidateUnits) {
    if (u.kind === 'frame_border' || u.isEnclosingFrame) continue;
    const w = Math.max(1, u.maxX - u.minX);
    const h = Math.max(1, u.maxY - u.minY);
    const wMm = w * geomScaleMm;
    const hMm = h * geomScaleMm;
    const aspect = w / h;
    const cx = 0.5 * (u.minX + u.maxX);
    const cy = 0.5 * (u.minY + u.maxY);

    if (wMm > maxGlyphWMm || hMm > maxGlyphHMm) continue;

    const entry: GlyphCand = {
      unit: u,
      w,
      h,
      cx,
      cy,
      aspect,
      isTinySub: false,
      touchingSplits: 1,
    };

    // Exclude plain holeless bolt circles from seeding text rows (e.g. flange bolt patterns),
    // but allow compact dot-sized circles into secondaryCands so 'i'-dots and periods join text rows.
    const plainCircle = isPlainCircleUnit(u);

    const isTinyPunctuation =
      h < minGlyphHPx * 1.35 ||
      (aspect >= 1.8 && h < minGlyphHPx * 2.1 && u.holePolys.length === 0) ||
      (plainCircle && Math.max(w, h) < minGlyphHPx * 3.0);

    if (plainCircle && !isTinyPunctuation) continue;

    if (isTinyPunctuation) {
      secondaryCands.push({ ...entry, isTinySub: true });
      continue;
    }

    if (h < minGlyphHPx) continue;

    // Also keep compact hyphens/dashes/dots in secondaryCands as backup in case they sit inside a tall text row
    if (u.holePolys.length === 0 && (aspect >= 1.85 || (w <= h * 1.4 && h <= minGlyphHPx * 3.5))) {
      secondaryCands.push({ ...entry, isTinySub: true });
    }

    if (aspect >= 0.08 && aspect <= 2.8) {
      const splits =
        aspect >= 1.25
          ? estimateTouchingSubCharCount(preprocessed, u, h)
          : 1;
      primaryCands.push({ ...entry, touchingSplits: splits });
    } else if (aspect > 2.8 && aspect <= 10.0) {
      const splits = estimateTouchingSubCharCount(preprocessed, u, h);
      if (splits >= 2) {
        primaryCands.push({ ...entry, touchingSplits: splits });
      }
    }
  }

  // Fallback for vertically stacked single-component stems/crossbars (e.g. disconnected open strokes)
  primaryCands.sort((a, b) => a.unit.minX - b.unit.minX);
  const visited = new Array<boolean>(primaryCands.length).fill(false);

  const maxSlopeTan = Math.tan((24 * Math.PI) / 180); // supports horizontal & angled baselines up to ±24°
  const rowCompatible = (a: GlyphCand, b: GlyphCand): boolean => {
    const hMin = Math.min(a.h, b.h);
    const hMax = Math.max(a.h, b.h);
    if (hMax / Math.max(1e-5, hMin) > 1.85) return false;
    const dx = Math.abs(b.cx - a.cx);
    const maxDyAllowance = Math.max(hMax * 0.45, dx * maxSlopeTan);
    const cyDiff = Math.abs(b.cy - a.cy);
    const baseDiff = Math.abs(b.unit.maxY - a.unit.maxY);
    if (cyDiff > maxDyAllowance && baseDiff > Math.max(hMax * 0.35, dx * maxSlopeTan)) {
      return false;
    }
    // Stacked different-size lines (e.g. 37px subtitle directly above 60px digits) must not jump rows diagonally
    if (hMax / Math.max(1e-5, hMin) > 1.32 && cyDiff > hMax * 0.72) {
      return false;
    }
    // Prevent giant area or wide non-text ornament disparity from merging with normal glyphs,
    // while allowing narrow stems ('i', 'l', '1') beside wide glyphs ('O', 'W', 'M').
    const boxA = a.w * a.h;
    const boxB = b.w * b.h;
    const minAspect = Math.min(a.aspect, b.aspect);
    const maxAspect = Math.max(a.aspect, b.aspect);
    const maxBoxRatio = minAspect < 0.5 && maxAspect < 1.25 ? 9.0 : 4.2;
    if (
      Math.max(boxA, boxB) / Math.max(1, Math.min(boxA, boxB)) > maxBoxRatio &&
      a.touchingSplits === 1 &&
      b.touchingSplits === 1
    ) {
      return false;
    }
    const wRatio = Math.max(a.w, b.w) / Math.max(1, Math.min(a.w, b.w));
    if (wRatio > 2.3 && maxAspect > 1.35 && a.touchingSplits === 1 && b.touchingSplits === 1) {
      return false;
    }
    return true;
  };

  for (let i = 0; i < primaryCands.length; i++) {
    if (visited[i]) continue;
    visited[i] = true;
    const cluster: GlyphCand[] = [primaryCands[i]];
    const queue = [i];
    while (queue.length > 0) {
      const cur = primaryCands[queue.pop()!];
      for (let j = 0; j < primaryCands.length; j++) {
        if (visited[j]) continue;
        const cand = primaryCands[j];
        if (!rowCompatible(cur, cand)) continue;
        const xGap = Math.max(
          0,
          Math.max(cur.unit.minX, cand.unit.minX) - Math.min(cur.unit.maxX, cand.unit.maxX),
        );
        const xOverlap = Math.max(
          0,
          Math.min(cur.unit.maxX, cand.unit.maxX) - Math.max(cur.unit.minX, cand.unit.minX),
        );
        const hRef = Math.max(cur.h, cand.h);
        // Allow vertically stacked glyph parts (e.g. accent / equals / split crossbar) OR horizontal spacing <= 2.45 * hRef
        const verticalStackedPart =
          xOverlap >= Math.min(cur.w, cand.w) * 0.35 &&
          Math.abs(cur.cy - cand.cy) <= hRef * 1.15;
        if (!verticalStackedPart && xOverlap > Math.min(cur.w, cand.w) * 0.65) continue;
        if (verticalStackedPart || xGap <= hRef * 2.45) {
          visited[j] = true;
          cluster.push(cand);
          queue.push(j);
        }
      }
    }

    const totalEstChars = cluster.reduce((s, c) => s + c.touchingSplits, 0);
    if (totalEstChars < 3) continue;

    // Fit preliminary baseline (y_bottom = slope * cx + intercept) to reject non-collinear scattered blobs
    cluster.sort((a, b) => a.cx - b.cx);
    const nC = cluster.length;
    let sumX = 0;
    let sumY = 0;
    for (const c of cluster) {
      sumX += c.cx;
      sumY += c.unit.maxY;
    }
    const meanX = sumX / nC;
    const meanY = sumY / nC;
    let sxx = 0;
    let sxy = 0;
    for (const c of cluster) {
      const dx = c.cx - meanX;
      sxx += dx * dx;
      sxy += dx * (c.unit.maxY - meanY);
    }
    const slope = sxx > 1e-4 ? sxy / sxx : 0;
    const intercept = meanY - slope * meanX;
    if (Math.abs((Math.atan(slope) * 180) / Math.PI) > 28) continue;

    // Filter out any accidental outlier whose bottom edge or wide ornament size deviates from the row
    const heights = cluster.map((c) => c.h).sort((a, b) => a - b);
    const widths = cluster.map((c) => c.w).sort((a, b) => a - b);
    const medianH = heights[Math.floor(heights.length * 0.5)];
    const medianW = widths[Math.floor(widths.length * 0.5)];
    const coreCluster = cluster.filter((c) => {
      if (c.touchingSplits === 1 && c.w > medianW * 2.1 && c.aspect > 1.35) {
        return false;
      }
      const expectedBaseY = slope * c.cx + intercept;
      const baseErr = Math.abs(c.unit.maxY - expectedBaseY);
      const midErr = Math.abs(c.cy - (expectedBaseY - medianH * 0.5));
      return baseErr <= medianH * 0.62 || midErr <= medianH * 0.55;
    });
    const coreCharCount = coreCluster.reduce((s, c) => s + c.touchingSplits, 0);
    if (coreCharCount < 3) continue;

    // Guard against hijacking horizontal rows of identical/rotated/scaled ornamental motifs (stars, leaves, flowers, diamonds, hole arrays)
    const closedCore = coreCluster.filter(
      (c) => c.unit.kind === 'closed_island' && c.unit.outerPts && c.touchingSplits === 1,
    );
    if (coreCluster.length >= 3 && closedCore.length === coreCluster.length) {
      const sortedX = [...coreCluster].sort((a, b) => a.unit.minX - b.unit.minX);
      const gaps: number[] = [];
      for (let k = 1; k < sortedX.length; k++) {
        gaps.push(sortedX[k].unit.minX - sortedX[k - 1].unit.maxX);
      }
      gaps.sort((a, b) => a - b);
      const medGap = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)] : 0;
      const medGapToWidth = medGap / Math.max(1e-3, medianW);

      // Spaced solid circular hole arrays (e.g., 3+ filled disks with circularity >= 0.87 or chipped bore + large spacing) are never text
      const sigsCore = coreCluster.map((c) => computeGlyphRigidSig(c.unit.outerPts!, toolkit));
      const noHoleCount = coreCluster.filter((c) => c.unit.holePolys.length === 0).length;
      const roundSolidCount = coreCluster.filter(
        (_, idx) => sigsCore[idx] && sigsCore[idx]!.circularity >= 0.86,
      ).length;
      if (
        noHoleCount === coreCluster.length &&
        roundSolidCount >= Math.max(2, coreCluster.length - 1) &&
        medGapToWidth >= 0.4
      ) {
        continue;
      }

      const holeCountsSorted = coreCluster
        .map((c) => c.unit.holePolys.length)
        .sort((a, b) => a - b);
      const minHoles = holeCountsSorted[0];
      const maxHoles = holeCountsSorted[holeCountsSorted.length - 1];
      const medianHoleCount = holeCountsSorted[Math.floor(holeCountsSorted.length / 2)];
      // Never mistake mixed 1-hole + 2-hole typography (e.g., O/B, 0/8, D/8) for an ornament row;
      // only tolerate a missing-hole (0 vs 1) outlier inside wide-spaced uniform motifs.
      const compatibleHoles =
        minHoles === maxHoles || (maxHoles === 1 && medianHoleCount === 1 && medGapToWidth >= 0.56);
      const s0 = sigsCore[0];
      if (compatibleHoles && s0 && s0.circularity < 0.89) {
        let allRigidMatch = medianHoleCount === 0 && s0.circularity < 0.88;
        const unitNormSamples = coreCluster.map((c) => {
          const pts = c.unit.outerPts!;
          let mx = 0;
          let my = 0;
          for (const p of pts) {
            mx += p.x;
            my += p.y;
          }
          mx /= pts.length;
          my /= pts.length;
          const rad = Math.max(1e-3, Math.hypot(c.w, c.h) * 0.5);
          const N_SAMPLES = 48;
          const out: Point[] = [];
          for (let i = 0; i < N_SAMPLES; i++) {
            const p = pts[Math.floor((i * pts.length) / N_SAMPLES) % pts.length];
            out.push({ x: (p.x - mx) / rad, y: (p.y - my) / rad });
          }
          return { samples: out, rad };
        });

        const base = unitNormSamples[0].samples;
        const nS = base.length;
        const radii = unitNormSamples.map((u) => u.rad);
        const minMaxScaleRatio =
          Math.min(...radii) / Math.max(1e-6, Math.max(...radii));
        const rotAngles: number[] = [0];
        let matchedCount = 1;

        for (let k = 1; k < coreCluster.length; k++) {
          const sk = sigsCore[k];
          if (!sk) {
            allRigidMatch = false;
            continue;
          }
          if (allRigidMatch) {
            const mRigid = measureGlyphPairSimilarity(
              s0,
              coreCluster[0].unit.outerPts!,
              sk,
              coreCluster[k].unit.outerPts!,
              true,
            );
            if (mRigid.similarity < 0.91) allRigidMatch = false;
          }

          const cand = unitNormSamples[k].samples;
          let bestErrSq = Infinity;
          let bestDeg = 0;
          for (const reflX of [1, -1]) {
            for (const dir of [1, -1]) {
              for (let shift = 0; shift < nS; shift += 2) {
                let num = 0;
                let den = 0;
                for (let i = 0; i < nS; i++) {
                  const pa = base[i];
                  const pb0 = cand[dir === 1 ? (i + shift) % nS : (shift - i + nS) % nS];
                  const bx = pb0.x * reflX;
                  const by = pb0.y;
                  num += pa.y * bx - pa.x * by;
                  den += pa.x * bx + pa.y * by;
                }
                const theta = Math.atan2(num, den);
                const ct = Math.cos(theta);
                const st = Math.sin(theta);
                let errSq = 0;
                for (let i = 0; i < nS; i++) {
                  const pa = base[i];
                  const pb0 = cand[dir === 1 ? (i + shift) % nS : (shift - i + nS) % nS];
                  const bx = pb0.x * reflX;
                  const by = pb0.y;
                  const rx = bx * ct - by * st;
                  const ry = bx * st + by * ct;
                  errSq += (rx - pa.x) * (rx - pa.x) + (ry - pa.y) * (ry - pa.y);
                }
                if (errSq < bestErrSq) {
                  bestErrSq = errSq;
                  bestDeg = Math.abs((theta * 180) / Math.PI);
                }
              }
            }
          }
          const rmsNorm = Math.sqrt(bestErrSq / nS);
          if (rmsNorm <= 0.165) {
            matchedCount++;
            rotAngles.push(bestDeg > 180 ? 360 - bestDeg : bestDeg);
          }
        }

        // Distinguish repeated orthogonal block glyphs (like repeated rectilinear 'C's) from star/flower/leaf motifs
        const poly0 = toolkit.approxPolyDp(
          coreCluster[0].unit.outerPts!,
          true,
          Math.max(1.0, 0.55 * preprocessed.upscaleFactor),
        );
        let orthoEdgeLen = 0;
        let totalPolyLen = 0;
        for (let ei = 0; ei < poly0.length; ei++) {
          const pA = poly0[ei];
          const pB = poly0[(ei + 1) % poly0.length];
          const dx = Math.abs(pB.x - pA.x);
          const dy = Math.abs(pB.y - pA.y);
          const elen = Math.hypot(dx, dy);
          totalPolyLen += elen;
          if (elen > 1e-3) {
            const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
            if (ang <= 6 || ang >= 84) orthoEdgeLen += elen;
          }
        }
        const isPureRectilinearBlock = totalPolyLen > 1e-3 && orthoEdgeLen / totalPolyLen >= 0.92;

        const maxRotSpread = Math.max(...rotAngles);
        const isUnrotatedUniformRectBlock =
          isPureRectilinearBlock && maxRotSpread < 14 && minMaxScaleRatio > 0.9;
        const majorityMatch =
          matchedCount === coreCluster.length ||
          (coreCluster.length >= 4 &&
            matchedCount >= Math.ceil(coreCluster.length * 0.72) &&
            medGapToWidth >= 0.42);
        const hasOrnamentCues =
          medianHoleCount === 0
            ? allRigidMatch ||
              medGapToWidth >= 0.42 ||
              maxRotSpread >= 14 ||
              minMaxScaleRatio <= 0.9
            : medGapToWidth >= 0.42 || maxRotSpread >= 14 || minMaxScaleRatio <= 0.9;

        if (!isUnrotatedUniformRectBlock && (allRigidMatch || (majorityMatch && hasOrnamentCues))) continue;
      }
    }

    // Absorb nearby unassigned punctuation / hyphens / 'i' dots aligned with this text baseline
    let rowMinX = Math.min(...coreCluster.map((c) => c.unit.minX));
    let rowMaxX = Math.max(...coreCluster.map((c) => c.unit.maxX));
    const absorbedSecondary: GlyphCand[] = [];
    for (const sec of secondaryCands) {
      if (consumedUnitIds.has(sec.unit.unitId)) continue;
      if (sec.w > medianH * 1.15 || sec.h > medianH * 0.58 || sec.aspect > 5.5) continue;
      const expectedBaseY = slope * sec.cx + intercept;
      const expectedTopY = expectedBaseY - medianH;
      const insideVerticalBand =
        sec.cy >= expectedTopY - medianH * 0.25 &&
        sec.cy <= expectedBaseY + medianH * 0.28;
      const insideHorizBand =
        sec.unit.minX >= rowMinX - medianH * 1.2 &&
        sec.unit.maxX <= rowMaxX + medianH * 1.2;
      if (insideVerticalBand && insideHorizBand) {
        absorbedSecondary.push(sec);
      }
    }

    const rowMembersRaw = [...coreCluster, ...absorbedSecondary].filter(
      (m) => !consumedUnitIds.has(m.unit.unitId),
    );
    if (rowMembersRaw.length === 0) continue;

    for (const m of rowMembersRaw) {
      consumedUnitIds.add(m.unit.unitId);
    }

    // Physically segment touching-character units along validated narrow valleys (read-only on raster)
    let splitUnitSeq = 900000 + textRegions.length * 1000;
    const rowMembers: GlyphCand[] = [];
    for (const m of rowMembersRaw) {
      if (m.touchingSplits >= 2 && m.unit.kind === 'closed_island') {
        const splitUnits = splitTouchingUnitAtValleys({
          unit: m.unit,
          preprocessed,
          medianGlyphH: medianH,
          toolkit,
          nextUnitId: () => splitUnitSeq++,
        });
        if (splitUnits && splitUnits.length >= 2) {
          for (const su of splitUnits) {
            const sw = Math.max(1, su.maxX - su.minX);
            const sh = Math.max(1, su.maxY - su.minY);
            rowMembers.push({
              unit: su,
              w: sw,
              h: sh,
              cx: 0.5 * (su.minX + su.maxX),
              cy: 0.5 * (su.minY + su.maxY),
              aspect: sw / sh,
              isTinySub: false,
              touchingSplits: 1,
            });
          }
          continue;
        }
      }
      rowMembers.push(m);
    }

    // Group stacked sub-components (e.g., 'i' dot + stem, ':' upper + lower dot) into logical glyphs
    rowMembers.sort((a, b) => a.unit.minX - b.unit.minX);
    const glyphGroups: DetectedGlyphUnitGroup[] = [];
    const grouped = new Array<boolean>(rowMembers.length).fill(false);
    let grpSeq = 1;
    for (let a = 0; a < rowMembers.length; a++) {
      if (grouped[a]) continue;
      grouped[a] = true;
      const grpUnits: TypographyCandidateUnit[] = [rowMembers[a].unit];
      let gMinX = rowMembers[a].unit.minX;
      let gMaxX = rowMembers[a].unit.maxX;
      let gMinY = rowMembers[a].unit.minY;
      let gMaxY = rowMembers[a].unit.maxY;
      let estSplits = rowMembers[a].touchingSplits;

      for (let b = a + 1; b < rowMembers.length; b++) {
        if (grouped[b]) continue;
        const cand = rowMembers[b];
        const xOv = Math.max(0, Math.min(gMaxX, cand.unit.maxX) - Math.max(gMinX, cand.unit.minX));
        const minW = Math.max(1, Math.min(gMaxX - gMinX, cand.w));
        const verticallyAligned =
          xOv >= minW * 0.32 ||
          Math.abs(cand.cx - 0.5 * (gMinX + gMaxX)) <= Math.max(gMaxX - gMinX, cand.w) * 0.38;
        if (verticallyAligned && (cand.isTinySub || rowMembers[a].isTinySub || cand.h < medianH * 0.65)) {
          grouped[b] = true;
          grpUnits.push(cand.unit);
          gMinX = Math.min(gMinX, cand.unit.minX);
          gMaxX = Math.max(gMaxX, cand.unit.maxX);
          gMinY = Math.min(gMinY, cand.unit.minY);
          gMaxY = Math.max(gMaxY, cand.unit.maxY);
          estSplits = Math.max(estSplits, cand.touchingSplits);
        }
      }

      glyphGroups.push({
        groupId: grpSeq++,
        units: grpUnits,
        minX: gMinX,
        maxX: gMaxX,
        minY: gMinY,
        maxY: gMaxY,
        componentCount: grpUnits.length,
        estimatedSubChars: estSplits,
      });
    }

    glyphGroups.sort((a, b) => a.minX - b.minX);

    rowMinX = Math.min(...glyphGroups.map((g) => g.minX));
    rowMaxX = Math.max(...glyphGroups.map((g) => g.maxX));
    const rowMinY = Math.min(...glyphGroups.map((g) => g.minY));
    const rowMaxY = Math.max(...glyphGroups.map((g) => g.maxY));

    // Recompute clean baseline regression on non-punctuation full-height glyph groups
    const fullGroups = glyphGroups.filter((g) => g.maxY - g.minY >= medianH * 0.65);
    const regSrc = fullGroups.length >= 2 ? fullGroups : glyphGroups;
    let rSx = 0;
    let rSy = 0;
    for (const g of regSrc) {
      rSx += 0.5 * (g.minX + g.maxX);
      rSy += g.maxY;
    }
    const rMx = rSx / regSrc.length;
    const rMy = rSy / regSrc.length;
    let rSxx = 0;
    let rSxy = 0;
    for (const g of regSrc) {
      const dx = 0.5 * (g.minX + g.maxX) - rMx;
      rSxx += dx * dx;
      rSxy += dx * (g.maxY - rMy);
    }
    const finalSlope = rSxx > 1e-4 ? rSxy / rSxx : 0;
    const finalIntercept = rMy - finalSlope * rMx;
    const rawDeg = (Math.atan(finalSlope) * 180) / Math.PI;
    const baselineAngleDeg = Math.abs(rawDeg) < 0.75 ? 0 : round3(rawDeg);

    // Measure letter spacing & word spacing along X
    const positiveGapsMm: number[] = [];
    for (let k = 1; k < glyphGroups.length; k++) {
      const gapPx = glyphGroups[k].minX - glyphGroups[k - 1].maxX;
      if (gapPx > -0.5) positiveGapsMm.push(Math.max(0, gapPx * scaleMm));
    }
    positiveGapsMm.sort((a, b) => a - b);
    const letterSpacingMm =
      positiveGapsMm.length > 0
        ? round3(positiveGapsMm[Math.floor((positiveGapsMm.length - 1) * 0.35)])
        : 0;
    const medianCharW =
      glyphGroups
        .map((g) => (g.maxX - g.minX) * scaleMm)
        .sort((a, b) => a - b)[Math.floor(glyphGroups.length * 0.5)] || 4;
    const wordGapThreshold = Math.max(letterSpacingMm * 1.9, medianCharW * 0.45);
    const wordGaps = positiveGapsMm.filter((g) => g > wordGapThreshold);
    const wordSpacingMm =
      wordGaps.length > 0
        ? round3(wordGaps.reduce((s, v) => s + v, 0) / wordGaps.length)
        : round3(Math.max(letterSpacingMm * 2.4, medianCharW * 0.55));

    // Alignment relative to enclosing frame or canvas
    let alignment: DetectedTextRegion['alignment'] = 'baseline';
    if (Math.abs(baselineAngleDeg) <= 2.0) {
      const container =
        frameBoxes.find(
          (fb) =>
            rowMinX >= fb.minX &&
            rowMaxX <= fb.maxX &&
            rowMinY >= fb.minY &&
            rowMaxY <= fb.maxY,
        ) ?? { minX: 0, maxX: preprocessed.width, minY: 0, maxY: preprocessed.height };
      const leftMargin = rowMinX - container.minX;
      const rightMargin = container.maxX - rowMaxX;
      const span = Math.max(1, container.maxX - container.minX);
      if (Math.abs(leftMargin - rightMargin) <= span * 0.08) {
        alignment = 'center';
      } else if (leftMargin < rightMargin * 0.65) {
        alignment = 'left';
      } else if (rightMargin < leftMargin * 0.65) {
        alignment = 'right';
      } else {
        alignment = 'center';
      }
    }

    const strokeStats = measureInkStrokeStatsInBox(preprocessed, rowMinX, rowMaxX, rowMinY, rowMaxY);
    const allRegionUnits = rowMembers.map((m) => m.unit);
    let counterCount = 0;
    for (const u of allRegionUnits) {
      if (u.allLoops) {
        counterCount += u.allLoops.filter((l) => !l.isOuter).length;
      } else {
        counterCount += u.holePolys.length;
      }
    }

    textRegions.push({
      units: allRegionUnits,
      glyphGroups,
      minX: rowMinX,
      maxX: rowMaxX,
      minY: rowMinY,
      maxY: rowMaxY,
      baselineAngleDeg,
      baselineSlope: finalSlope,
      baselineInterceptPx: finalIntercept,
      baselineYInterceptMm: round3(finalIntercept * scaleMm),
      estimatedCharCount: glyphGroups.reduce((s, g) => s + g.estimatedSubChars, 0),
      strokeThicknessMm: round3(strokeStats.medianPx * geomScaleMm),
      strokeThicknessPx: strokeStats.medianPx,
      strokeVariationRatio: strokeStats.variationRatio,
      medianGlyphHeightMm: round3(medianH * scaleMm),
      letterSpacingMm,
      wordSpacingMm,
      alignment,
      hasCounters: counterCount > 0,
      counterCount,
    });
  }

  return { textRegions, consumedUnitIds };
}

// ============================================================================
// Arbitrary-Depth Topological Band Resolver for Outlined / Double-Wall Glyphs
// ============================================================================

/**
 * Scale-invariant double-wall / nested-outlined ring resolver.
 * Correctly handles:
 *  - Outlined open-like glyphs ('C', 'L', 'E', 'T') with 2 boundaries: (depth 0 outer -> depth 1 inner)
 *  - Nested outlined glyphs WITH internal counters ('O', 'A', 'B', 'D', 'R', '8', '0', '6', '9'):
 *      depth 0 (outer perimeter outer edge) -> depth 1 (outer perimeter inner edge) ->
 *      depth 2.. (counter wall outer edge) -> depth 3.. (counter wall inner edge)!
 * Never drops depth 2/3 counter rings and never scales out of range at 500mm+ widths.
 */
export function resolveOutlinedTopologyBands(
  loops: Array<{
    pts: Point[];
    area: number;
    isOuter: boolean;
    parentIdx: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }>,
  geomScaleMm: number,
  regionStrokePx: number,
): OutlinedBandResolution {
  const suppressedLocalIndices = new Set<number>();
  const collapsedMidlines = new Map<
    number,
    { pts: Point[]; isCounter: boolean; depthLevel: number }
  >();
  const bandPairs: OutlinedBandPair[] = [];

  if (loops.length < 2) {
    return {
      isOutlinedRegion: false,
      bandPairs,
      suppressedLocalIndices,
      collapsedMidlines,
      meanWallOffsetMm: 0,
    };
  }

  const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
  const depthOf = new Int32Array(loops.length);
  for (let i = 0; i < loops.length; i++) {
    const p = loops[i].parentIdx;
    if (p >= 0 && p < loops.length) {
      childrenOf[p].push(i);
    }
  }
  const computeDepth = (idx: number): number => {
    let d = 0;
    let cur = loops[idx].parentIdx;
    while (cur >= 0 && cur < loops.length && d < 16) {
      d++;
      cur = loops[cur].parentIdx;
    }
    return d;
  };
  for (let i = 0; i < loops.length; i++) depthOf[i] = computeDepth(i);

  const tryMatchInkBand = (outerIdx: number, isCounterBand: boolean): number | null => {
    const cList = childrenOf[outerIdx];
    if (cList.length !== 1) return null;
    const innerIdx = cList[0];
    const outer = loops[outerIdx];
    const inner = loops[innerIdx];

    const glyphH = Math.max(8, outer.maxY - outer.minY);
    const glyphW = Math.max(8, outer.maxX - outer.minX);
    const glyphDim = Math.max(glyphH, glyphW);

    const areaRatio = inner.area / Math.max(1e-6, outer.area);
    const minAreaRatio = isCounterBand ? 0.34 : 0.42;
    if (areaRatio < minAreaRatio) return null;

    const dOI = measureClosestLoopDist(outer.pts, [inner.pts]);
    const dIO = measureClosestLoopDist(inner.pts, [outer.pts]);
    const relStd = dOI.stdPx / Math.max(1e-5, dOI.meanPx);
    const revRelStd = dIO.stdPx / Math.max(1e-5, dIO.meanPx);

    // Wall thickness relative to glyph size AND region ink stroke thickness
    const maxWallPx = Math.max(glyphDim * 0.19, regionStrokePx * 2.1, 3.0);
    const minWallPx = 0.8;
    if (
      dOI.meanPx < minWallPx ||
      dOI.meanPx > maxWallPx ||
      dIO.meanPx < minWallPx ||
      dIO.meanPx > maxWallPx ||
      relStd > 0.56 ||
      revRelStd > 0.56
    ) {
      return null;
    }

    // If inner encloses deeper grandchildren (counter rings), confirm there is clear interior white gap
    // larger than or distinguishable from the ink wall itself (or they are themselves counter rings)
    const grandChildren = childrenOf[innerIdx];
    if (grandChildren.length > 0 && !isCounterBand) {
      const dGap = measureClosestLoopDist(
        inner.pts,
        grandChildren.map((g) => loops[g].pts),
      );
      if (dGap.meanPx < dOI.meanPx * 0.45) {
        return null;
      }
    }

    const midlinePts = outer.pts.map((p) => {
      const hit = closestPointOnTargets(p, [inner.pts]);
      return { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 };
    });

    bandPairs.push({
      outerLocalIdx: outerIdx,
      innerLocalIdx: innerIdx,
      depthLevel: depthOf[outerIdx],
      isCounterBand,
      meanWallPx: dOI.meanPx,
      relStd,
      areaRatio,
      midlinePts,
    });
    suppressedLocalIndices.add(innerIdx);
    collapsedMidlines.set(outerIdx, {
      pts: midlinePts,
      isCounter: isCounterBand,
      depthLevel: depthOf[outerIdx],
    });
    return innerIdx;
  };

  let depth0SolidCount = 0;
  let depth0BandCount = 0;
  let nestedCounterBandCount = 0;

  for (let i = 0; i < loops.length; i++) {
    if (depthOf[i] !== 0) continue;
    const matchedInner = tryMatchInkBand(i, false);
    if (matchedInner === null) {
      depth0SolidCount++;
      continue;
    }
    depth0BandCount++;

    // Recursively inspect counter rings inside matchedInner (e.g., depth 2 -> depth 3 in outlined O/A/B/8)
    for (const c2 of childrenOf[matchedInner]) {
      const matchedCounterInner = tryMatchInkBand(c2, true);
      if (matchedCounterInner !== null) {
        nestedCounterBandCount++;
      } else if (childrenOf[c2].length === 0) {
        // Fallback: single inner ring inside hollow void (collapsed as counter)
        const d12 = measureClosestLoopDist(loops[matchedInner].pts, [loops[c2].pts]);
        if (d12.meanPx > 0.8) {
          collapsedMidlines.set(c2, {
            pts: loops[c2].pts,
            isCounter: true,
            depthLevel: depthOf[c2],
          });
        }
      }
    }
  }

  // Also check single hollow glyph whose outer band encloses 1..4 direct leaf cavities (no double counter ring, e.g. wireframe letter 'B' / 'A')
  if (depth0BandCount === 0) {
    for (let i = 0; i < loops.length; i++) {
      if (depthOf[i] !== 0) continue;
      const cList = childrenOf[i];
      if (cList.length < 2 || cList.length > 4) continue;
      if (!cList.every((c) => childrenOf[c].length === 0)) continue;
      const outer = loops[i];
      const glyphDim = Math.max(8, outer.maxX - outer.minX, outer.maxY - outer.minY);
      const childAreaSum = cList.reduce((s, c) => s + loops[c].area, 0);
      const areaRatio = childAreaSum / Math.max(1e-6, outer.area);
      const childPolys = cList.map((c) => loops[c].pts);
      const dOI = measureClosestLoopDist(outer.pts, childPolys);
      const relStd = dOI.stdPx / Math.max(1e-5, dOI.meanPx);
      const maxWallPx = Math.max(glyphDim * 0.16, regionStrokePx * 2.0, 3.0);
      if (areaRatio >= 0.44 && dOI.meanPx >= 0.8 && dOI.meanPx <= maxWallPx && relStd <= 0.55) {
        let allRevOk = true;
        for (const cIdx of cList) {
          const rev = measureClosestLoopDist(loops[cIdx].pts, [outer.pts]);
          if (rev.meanPx > maxWallPx || rev.maxPx > maxWallPx * 2.2) {
            allRevOk = false;
            break;
          }
        }
        if (allRevOk) {
          depth0BandCount++;
          const mid = outer.pts.map((p) => {
            const hit = closestPointOnTargets(p, childPolys);
            return Math.hypot(hit.x - p.x, hit.y - p.y) <= maxWallPx * 1.4
              ? { x: (p.x + hit.x) * 0.5, y: (p.y + hit.y) * 0.5 }
              : p;
          });
          collapsedMidlines.set(i, { pts: mid, isCounter: false, depthLevel: 0 });
          for (const cIdx of cList) {
            suppressedLocalIndices.add(cIdx);
            bandPairs.push({
              outerLocalIdx: i,
              innerLocalIdx: cIdx,
              depthLevel: 0,
              isCounterBand: false,
              meanWallPx: dOI.meanPx,
              relStd,
              areaRatio,
              midlinePts: mid,
            });
          }
        }
      }
    }
  }

  // Decide whether this text region is truly outlined/double-wall vs filled-with-holes:
  // Any nested counter ring (depth 2->3) OR majority of outer glyphs being hollow thin bands
  // (when solid glyphs don't dominate, preventing a single filled 'O' in "CON" from triggering outlined!)
  const totalOuter = depth0BandCount + depth0SolidCount;
  const isOutlinedRegion =
    nestedCounterBandCount >= 1 ||
    (depth0BandCount >= 2 && depth0BandCount >= depth0SolidCount) ||
    (totalOuter === 1 && depth0BandCount === 1 && bandPairs[0].areaRatio >= 0.58);

  if (!isOutlinedRegion) {
    return {
      isOutlinedRegion: false,
      bandPairs: [],
      suppressedLocalIndices: new Set<number>(),
      collapsedMidlines: new Map(),
      meanWallOffsetMm: 0,
    };
  }

  const meanWallOffsetMm =
    bandPairs.length > 0
      ? round3(
          (bandPairs.reduce((s, b) => s + b.meanWallPx, 0) / bandPairs.length) * geomScaleMm,
        )
      : 0;

  return {
    isOutlinedRegion: true,
    bandPairs,
    suppressedLocalIndices,
    collapsedMidlines,
    meanWallOffsetMm,
  };
}

// ============================================================================
// Stage 2: 4-Way Typography Style Classification
// ============================================================================

export function classifyTextRegion(params: {
  detected: DetectedTextRegion;
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  toolkit: TypographyToolkit;
}): TextRegionClassification {
  const { detected, preprocessed, scaleMm, geomScaleMm, toolkit } = params;

  // Flatten loops inside the region so outlined-band analysis can inspect full depth trees
  const flatLoops: Array<{
    pts: Point[];
    area: number;
    isOuter: boolean;
    parentIdx: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }> = [];

  let openUnitCount = 0;
  let closedUnitCount = 0;
  let totalOuterArea = 0;
  let totalOuterPerim = 0;
  let straightSegLen = 0;
  let orthoStemLen = 0;
  let totalSegLen = 0;
  let sharpCornerSum = 0;
  let circularArcLoops = 0;

  for (const u of detected.units) {
    if (u.kind === 'open_stroke') {
      openUnitCount++;
      for (const ch of u.openChains) {
        totalSegLen += toolkit.perimeter(ch, false);
      }
      continue;
    }
    closedUnitCount++;
    if (u.allLoops && u.allLoops.length > 0) {
      const base = flatLoops.length;
      for (const lp of u.allLoops) {
        flatLoops.push({
          pts: lp.pts,
          area: lp.area,
          isOuter: lp.isOuter,
          parentIdx: lp.parentLocalIdx >= 0 ? base + lp.parentLocalIdx : -1,
          minX: lp.minX,
          maxX: lp.maxX,
          minY: lp.minY,
          maxY: lp.maxY,
        });
        if (lp.isOuter) {
          totalOuterArea += lp.area;
          totalOuterPerim += toolkit.perimeter(lp.pts, true);
        }
      }
    } else if (u.outerPts) {
      const base = flatLoops.length;
      flatLoops.push({
        pts: u.outerPts,
        area: u.outerArea ?? toolkit.polygonArea(u.outerPts),
        isOuter: true,
        parentIdx: -1,
        minX: u.minX,
        maxX: u.maxX,
        minY: u.minY,
        maxY: u.maxY,
      });
      totalOuterArea += u.outerArea ?? toolkit.polygonArea(u.outerPts);
      totalOuterPerim += toolkit.perimeter(u.outerPts, true);
      for (const hp of u.holePolys) {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const p of hp.pts) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        flatLoops.push({
          pts: hp.pts,
          area: hp.area,
          isOuter: false,
          parentIdx: base,
          minX,
          maxX,
          minY,
          maxY,
        });
      }
    }

    if (u.outerPts) {
      const dp = toolkit.approxPolyDp(u.outerPts, true, Math.max(1.2, 0.7 * preprocessed.upscaleFactor));
      const sc = toolkit.findSharpCorners(u.outerPts, 40, true, Math.max(6, Math.round(5.0 * preprocessed.upscaleFactor)));
      sharpCornerSum += sc.length;
      if (loopCircularity(u.outerPts, u.outerArea ?? toolkit.polygonArea(u.outerPts)) >= 0.82) {
        circularArcLoops++;
      }

      let glyphDpLen = 0;
      for (let i = 0; i < dp.length; i++) {
        const a = dp[(i - 1 + dp.length) % dp.length];
        const b = dp[i];
        glyphDpLen += Math.hypot(b.x - a.x, b.y - a.y);
      }
      totalSegLen += glyphDpLen;

      // Measure true straightness & orthogonal CAD stems on raw contour spans between sharp corners
      if (sc.length >= 2) {
        for (let k = 0; k < sc.length; k++) {
          const i0 = sc[k];
          const i1 = sc[(k + 1) % sc.length];
          const spanPts: Point[] = [];
          if (i0 < i1) {
            for (let p = i0; p <= i1; p++) spanPts.push(u.outerPts[p]);
          } else {
            for (let p = i0; p < u.outerPts.length; p++) spanPts.push(u.outerPts[p]);
            for (let p = 0; p <= i1; p++) spanPts.push(u.outerPts[p]);
          }
          if (spanPts.length < 3) continue;
          const pStart = spanPts[0];
          const pEnd = spanPts[spanPts.length - 1];
          const cdx = pEnd.x - pStart.x;
          const cdy = pEnd.y - pStart.y;
          const chordLen = Math.hypot(cdx, cdy);
          let spanArcLen = 0;
          let maxDev = 0;
          for (let p = 1; p < spanPts.length; p++) {
            spanArcLen += Math.hypot(spanPts[p].x - spanPts[p - 1].x, spanPts[p].y - spanPts[p - 1].y);
            if (chordLen > 1e-4) {
              const dev =
                Math.abs(cdx * (pStart.y - spanPts[p].y) - (pStart.x - spanPts[p].x) * cdy) / chordLen;
              if (dev > maxDev) maxDev = dev;
            }
          }
          const spanFlatTol = Math.min(
            Math.max(1.1, 0.7 * preprocessed.upscaleFactor),
            Math.max(0.9, chordLen * 0.032),
          );
          if (chordLen >= 6 * preprocessed.upscaleFactor && maxDev <= spanFlatTol) {
            const clampedLen = Math.min(glyphDpLen, spanArcLen);
            straightSegLen += clampedLen;
            if (Math.abs(cdx) <= chordLen * 0.085 || Math.abs(cdy) <= chordLen * 0.085) {
              orthoStemLen += clampedLen;
            }
          }
        }
      }
    }
  }

  const outlinedBandInfo = resolveOutlinedTopologyBands(
    flatLoops,
    geomScaleMm,
    detected.strokeThicknessPx,
  );

  // 1. Check Single-Line Engraving Lettering
  const medianGlyphHPx = Math.max(6, detected.medianGlyphHeightMm / Math.max(1e-5, scaleMm));
  const strokeToHeightRatio = detected.strokeThicknessPx / medianGlyphHPx;
  const isoRatio =
    totalOuterArea > 1 ? (totalOuterPerim * totalOuterPerim) / (4 * Math.PI * totalOuterArea) : 0;
  const openRatio = openUnitCount / Math.max(1, openUnitCount + closedUnitCount);
  const thinSingleStrokeDominant =
    !outlinedBandInfo.isOutlinedRegion &&
    (openRatio >= 0.5 ||
      (detected.strokeThicknessPx <= Math.max(5.6, 3.4 * preprocessed.upscaleFactor) &&
        strokeToHeightRatio <= 0.145 &&
        isoRatio >= 4.2 &&
        detected.counterCount <= 1));

  if (thinSingleStrokeDominant) {
    return {
      styleClass: 'single_line',
      isFilled: false,
      isOutlined: false,
      isSingleLine: true,
      isDecorative: false,
      confidence: round3(openRatio >= 0.65 ? 0.94 : 0.89),
      outlinedBandInfo,
    };
  }

  // 2. Check Outlined / Double-Wall Lettering
  if (outlinedBandInfo.isOutlinedRegion) {
    const conf = outlinedBandInfo.bandPairs.some((b) => b.isCounterBand) ? 0.95 : 0.92;
    return {
      styleClass: 'outlined',
      isFilled: false,
      isOutlined: true,
      isSingleLine: false,
      isDecorative: false,
      confidence: conf,
      outlinedBandInfo,
    };
  }

  // 3. Check Decorative / Script / Serif Variable-Stroke Lettering
  // Keep geometric CAD sans-serif fonts with clear orthogonal stems & sharp corners in 'filled'
  // (where bowls fit exact circular arcs instead of Cubic Beziers).
  const lineRatio = totalSegLen > 1e-4 ? straightSegLen / totalSegLen : 0.7;
  const orthoRatio = totalSegLen > 1e-4 ? orthoStemLen / totalSegLen : 0;
  const avgSharpPerGlyph = sharpCornerSum / Math.max(1, closedUnitCount);
  const hasGeometricCadStructure = orthoRatio >= 0.16 && avgSharpPerGlyph >= 3.0;
  const hasDecorativeFlourish =
    !hasGeometricCadStructure &&
    ((lineRatio < 0.45 &&
      orthoRatio < 0.14 &&
      circularArcLoops < closedUnitCount &&
      (avgSharpPerGlyph >= 1.0 || detected.strokeVariationRatio >= 1.75)) ||
      (detected.strokeVariationRatio >= 2.25 && orthoRatio < 0.16 && lineRatio < 0.65));

  if (hasDecorativeFlourish) {
    return {
      styleClass: 'decorative',
      isFilled: true,
      isOutlined: false,
      isSingleLine: false,
      isDecorative: true,
      confidence: 0.88,
      outlinedBandInfo,
    };
  }

  // 4. Filled CAD / Architectural Block Lettering
  return {
    styleClass: 'filled',
    isFilled: true,
    isOutlined: false,
    isSingleLine: false,
    isDecorative: false,
    confidence: 0.93,
    outlinedBandInfo,
  };
}

// ============================================================================
// Stage 3 & 4: Style-Specific Reconstruction + Exemplar Reuse
// ============================================================================

function computeBboxFromPts(pts: Point[]): { minX: number; maxX: number; minY: number; maxY: number } {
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
}

function fitGlyphContour(params: {
  ptsPx: Point[];
  closed: boolean;
  styleClass: TypographyStyleClass;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  angleSnap: boolean;
  upscaleFactor: number;
  winding?: 'ccw' | 'cw';
  toolkit: TypographyToolkit;
}): ContourSegment[] {
  const {
    ptsPx,
    closed,
    styleClass,
    scaleMm,
    geomScaleMm,
    decimals,
    angleSnap,
    upscaleFactor,
    winding,
    toolkit,
  } = params;
  const epsCad = Math.max(0.75 * upscaleFactor, 0.08 / Math.max(1e-5, geomScaleMm));
  const area = closed ? toolkit.polygonArea(ptsPx) : 0;
  const glyphEps = closed ? simplifySmallGlyphEps(ptsPx, area, geomScaleMm, epsCad) : epsCad;

  if (closed && styleClass === 'decorative') {
    const org = toolkit.fitOrganicClosedLoop(
      ptsPx,
      scaleMm,
      upscaleFactor,
      decimals,
      angleSnap,
      winding ?? 'ccw',
      geomScaleMm,
    );
    if (org.segments.length > 0) return org.segments;
  }

  const built = toolkit.buildPathWithArcs(
    ptsPx,
    closed,
    scaleMm,
    glyphEps,
    upscaleFactor,
    decimals,
    angleSnap,
    winding,
    styleClass === 'decorative',
    geomScaleMm,
  );
  if (built.segments.length > 0) return built.segments;

  const fallbackPts =
    built.polyPoints && built.polyPoints.length >= (closed ? 3 : 2)
      ? built.polyPoints
      : angleSnap && !closed
        ? snapNearOrthoCorners(ptsPx, false, upscaleFactor, 4.0)
        : ptsPx;
  return toolkit.pointsToContourSegments(fallbackPts, scaleMm, closed);
}

/**
 * Extracts crisp single-line engraving strokes strictly inside a detected `single_line` text region
 * so closed thin stroke polygons never expand into redundant outer cut boundaries.
 */
function extractSingleLineRegionStrokes(params: {
  detected: DetectedTextRegion;
  preprocessed: CncPreprocessResult;
  toolkit: TypographyToolkit;
  geomScaleMm: number;
}): Map<number, Point[][]> {
  const { detected, preprocessed, toolkit, geomScaleMm } = params;
  const result = new Map<number, Point[][]>();

  const pad = Math.max(4, Math.ceil(6 * preprocessed.upscaleFactor));
  const x0 = Math.max(0, Math.floor(detected.minX) - pad);
  const y0 = Math.max(0, Math.floor(detected.minY) - pad);
  const x1 = Math.min(preprocessed.width - 1, Math.ceil(detected.maxX) + pad);
  const y1 = Math.min(preprocessed.height - 1, Math.ceil(detected.maxY) + pad);
  const rw = Math.max(1, x1 - x0 + 1);
  const rh = Math.max(1, y1 - y0 + 1);

  const subMask = new Uint8Array(rw * rh);
  const subEdt = new Float32Array(rw * rh);
  const subInk = new Float32Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const sy = (y0 + y) * preprocessed.width + x0;
    const dy = y * rw;
    for (let x = 0; x < rw; x++) {
      subMask[dy + x] = preprocessed.binaryMask[sy + x];
      subEdt[dy + x] = preprocessed.edt[sy + x];
      subInk[dy + x] = preprocessed.inkField[sy + x];
    }
  }

  const skel = extractEdtRidgeSkeleton(subMask, subEdt, rw, rh);
  const rawChains = toolkit.extractSkeletonChains(skel, rw, rh);
  const minSpur = Math.min(7 * preprocessed.upscaleFactor, 0.9 / Math.max(1e-5, geomScaleMm));
  const pruned = pruneSkeletonSpurs(rawChains, minSpur);
  const minKeepLen = Math.max(3.5 * preprocessed.upscaleFactor, 0.5 / Math.max(1e-5, geomScaleMm));

  const globalChains: Point[][] = [];
  for (const ch of pruned) {
    if (ch.points.length < 2) continue;
    const refinedLocal = toolkit.refineSkeletonChainSubpixel(
      ch.points,
      ch.closed,
      subEdt,
      subInk,
      rw,
      rh,
    );
    if (toolkit.perimeter(refinedLocal, ch.closed) < minKeepLen) continue;
    const shifted = refinedLocal.map((p) => ({ x: p.x + x0, y: p.y + y0 }));
    globalChains.push(shifted);
  }

  const merged = mergeParallelStrokePaths(
    globalChains,
    Math.max(1.5, 2.0 * preprocessed.upscaleFactor),
    false,
  );

  // Assign each skeleton chain to its nearest glyphGroup
  for (const grp of detected.glyphGroups) {
    result.set(grp.groupId, []);
  }
  for (const chain of merged) {
    const mid = chain[Math.floor(chain.length * 0.5)];
    let bestGrp = detected.glyphGroups[0];
    let bestDist = Infinity;
    for (const grp of detected.glyphGroups) {
      const gx = Math.max(grp.minX, Math.min(grp.maxX, mid.x));
      const gy = Math.max(grp.minY, Math.min(grp.maxY, mid.y));
      const d = Math.hypot(mid.x - gx, mid.y - gy);
      if (d < bestDist) {
        bestDist = d;
        bestGrp = grp;
      }
    }
    if (bestGrp && bestDist <= Math.max(14, detected.strokeThicknessPx * 4)) {
      result.get(bestGrp.groupId)!.push(chain);
    }
  }

  // Fallback to openChains already present on open_stroke units if ROI skeleton produced empty for a group
  for (const grp of detected.glyphGroups) {
    const arr = result.get(grp.groupId)!;
    if (arr.length === 0) {
      for (const u of grp.units) {
        for (const ch of u.openChains) {
          if (ch.length >= 2) arr.push(ch);
        }
      }
    }
  }

  return result;
}

/**
 * Repeated Glyph Exemplar Reuse (integrates with canonical equal_geometry / repeated relationships):
 * Identifies matching repeated glyphs inside a region (e.g. '0', '8', '4' in phone numbers or repeated letters),
 * picks the cleanest prototype, and aligns repeated instances without merging 180°-rotated pairs like 6/9 or p/d.
 */
function applyRepeatedGlyphExemplars(params: {
  glyphs: ReconstructedGlyphTopology[];
  scaleMm: number;
  decimals: number;
  angleSnap: boolean;
  upscaleFactor: number;
  geomScaleMm: number;
  toolkit: TypographyToolkit;
}): {
  repeatedClusters: number;
  reusedExemplarCount: number;
} {
  const { glyphs, scaleMm, decimals, angleSnap, upscaleFactor, geomScaleMm, toolkit } = params;
  if (glyphs.length < 2) return { repeatedClusters: 0, reusedExemplarCount: 0 };

  const eligible = glyphs.filter(
    (g) =>
      g.styleClass !== 'single_line' &&
      g.outerContours.length === 1 &&
      g.componentCount === 1 &&
      g.outerContours[0].ptsPx.length >= 4,
  );
  if (eligible.length < 2) return { repeatedClusters: 0, reusedExemplarCount: 0 };

  const sigMap = new Map<string, GlyphRigidSig>();
  for (const g of eligible) {
    const sig = computeGlyphRigidSig(g.outerContours[0].ptsPx, toolkit);
    if (sig) sigMap.set(g.glyphId, sig);
  }

  const assigned = new Set<string>();
  let repeatedClusters = 0;
  let reusedExemplarCount = 0;
  let clusterSeq = 1;

  for (let i = 0; i < eligible.length; i++) {
    const gA = eligible[i];
    if (assigned.has(gA.glyphId)) continue;
    const sigA = sigMap.get(gA.glyphId);
    if (!sigA) continue;

    const cluster: ReconstructedGlyphTopology[] = [gA];
    for (let j = i + 1; j < eligible.length; j++) {
      const gB = eligible[j];
      if (assigned.has(gB.glyphId)) continue;
      if (
        gA.styleClass !== gB.styleClass ||
        gA.counters.length !== gB.counters.length ||
        gA.subContours.length !== gB.subContours.length
      ) {
        continue;
      }
      const sigB = sigMap.get(gB.glyphId);
      if (!sigB) continue;
      const pair = measureGlyphPairSimilarity(
        sigA,
        gA.outerContours[0].ptsPx,
        sigB,
        gB.outerContours[0].ptsPx,
        false,
      );
      if (pair.similarity < 0.935 || Math.abs(pair.bestThetaRad) > 0.08) continue;

      // Also verify counter areas match proportionally
      if (gA.counters.length > 0) {
        const cAreaA = gA.counters.reduce((s, c) => s + toolkit.polygonArea(c.ptsPx), 0);
        const cAreaB = gB.counters.reduce((s, c) => s + toolkit.polygonArea(c.ptsPx), 0);
        const cRatio = Math.min(cAreaA, cAreaB) / Math.max(1e-6, Math.max(cAreaA, cAreaB));
        if (cRatio < 0.84) continue;
      }
      cluster.push(gB);
    }

    if (cluster.length < 2) continue;
    repeatedClusters++;
    const groupId = `glyph-rep-${gA.regionId}-${clusterSeq++}`;

    // Select cleanest exemplar (highest confidence, ties broken by median perimeter smoothness)
    let exemplar = cluster[0];
    for (const cand of cluster) {
      if (cand.confidence > exemplar.confidence) {
        exemplar = cand;
      }
    }
    const exSig = sigMap.get(exemplar.glyphId)!;

    // Normalize matching contours across the cluster via normalizeRepeatedShapes for crisp alignment
    const normRes = normalizeRepeatedShapes(
      cluster.map((c) => c.outerContours[0].ptsPx),
      { upscaleFactor },
    );

    for (let ci = 0; ci < cluster.length; ci++) {
      const target = cluster[ci];
      assigned.add(target.glyphId);
      target.repeatedGroupId = groupId;
      target.exemplarSourceId = exemplar.glyphId;
      if (target.glyphId === exemplar.glyphId) continue;

      const tSig = sigMap.get(target.glyphId)!;
      const dxPx = tSig.cx - exSig.cx;
      const dyPx = tSig.cy - exSig.cy;
      const translatedOuterPts =
        normRes.replacedCount > 0 && normRes.polys[ci]
          ? normRes.polys[ci]
          : exemplar.outerContours[0].ptsPx.map((p) => ({ x: p.x + dxPx, y: p.y + dyPx }));

      target.transform = translationMatrix(dxPx * scaleMm, dyPx * scaleMm);
      target.outerContours[0].ptsPx = translatedOuterPts;
      target.outerContours[0].segments = fitGlyphContour({
        ptsPx: translatedOuterPts,
        closed: true,
        styleClass: target.styleClass,
        scaleMm,
        geomScaleMm,
        decimals,
        angleSnap,
        upscaleFactor,
        winding: 'ccw',
        toolkit,
      });

      if (exemplar.counters.length === target.counters.length) {
        for (let hi = 0; hi < target.counters.length; hi++) {
          const exCounter = exemplar.counters[hi];
          const shiftedCounterPts = exCounter.ptsPx.map((p) => ({ x: p.x + dxPx, y: p.y + dyPx }));
          target.counters[hi].ptsPx = shiftedCounterPts;
          target.counters[hi].segments = fitGlyphContour({
            ptsPx: shiftedCounterPts,
            closed: true,
            styleClass: target.styleClass,
            scaleMm,
            geomScaleMm,
            decimals,
            angleSnap,
            upscaleFactor,
            winding: 'cw',
            toolkit,
          });
        }
      }
      reusedExemplarCount++;
    }
  }

  return { repeatedClusters, reusedExemplarCount };
}

export function reconstructTextRegion(params: {
  regionId: number;
  detected: DetectedTextRegion;
  preprocessed: CncPreprocessResult;
  scaleMm: number;
  geomScaleMm: number;
  decimals: number;
  angleSnap: boolean;
  hollowStrokeDetection: boolean;
  siblingHollowContext?: boolean;
  sourceRegionRef: SourceRegionRef;
  nextId: (prefix: string) => string;
  toolkit: TypographyToolkit;
}): TypographyRegionReconstructionResult {
  const {
    regionId,
    detected,
    preprocessed,
    scaleMm,
    geomScaleMm,
    decimals,
    angleSnap,
    hollowStrokeDetection,
    siblingHollowContext = false,
    sourceRegionRef,
    nextId,
    toolkit,
  } = params;

  const classification = classifyTextRegion({
    detected,
    preprocessed,
    scaleMm,
    geomScaleMm,
    toolkit,
  });

  const { styleClass, outlinedBandInfo } = classification;
  const hollowActive = styleClass === 'outlined' && hollowStrokeDetection;
  const entities: GeometryEntity[] = [];
  const scoreContours: ContourEntity[] = [];
  const closedCutContours: ContourEntity[] = [];
  const relationships: GeometryRelationship[] = [];
  const glyphs: ReconstructedGlyphTopology[] = [];
  let filteredNoiseCount = 0;

  const attachMeta = <T extends PrimitiveGeometryEntity>(
    ent: T,
    confidence: number,
  ): T => {
    const enriched = toolkit.enrichPrimitiveEntityMetadata(ent, scaleMm) as T;
    const baseSrc = enriched.sourceRegion ?? sourceRegionRef;
    enriched.confidence = confidence;
    enriched.sourceRegion = {
      ...baseSrc,
      regionId: sourceRegionRef.regionId,
      regionType: sourceRegionRef.regionType,
      specialist: sourceRegionRef.specialist,
    };
    return enriched;
  };

  if (styleClass === 'single_line') {
    const strokeMap = extractSingleLineRegionStrokes({
      detected,
      preprocessed,
      toolkit,
      geomScaleMm,
    });

    for (const grp of detected.glyphGroups) {
      const chains = strokeMap.get(grp.groupId) ?? [];
      if (chains.length === 0) continue;

      const glyphId = nextId(`r${regionId}-gl`);
      const strokeGeometry: GlyphContourTopology[] = [];
      const subpaths: ContourEntity[] = [];

      for (const ch of chains) {
        const isClosedChain =
          ch.length >= 6 &&
          Math.hypot(ch[0].x - ch[ch.length - 1].x, ch[0].y - ch[ch.length - 1].y) <=
            Math.max(2.5, detected.strokeThicknessPx * 1.1);
        const segs = fitGlyphContour({
          ptsPx: ch,
          closed: isClosedChain,
          styleClass: 'single_line',
          scaleMm,
          geomScaleMm,
          decimals,
          angleSnap,
          upscaleFactor: preprocessed.upscaleFactor,
          winding: isClosedChain ? 'ccw' : undefined,
          toolkit,
        });
        if (segs.length === 0) continue;

        strokeGeometry.push({
          segments: segs,
          ptsPx: ch,
          closed: isClosedChain,
          layer: 'centerlines_score',
          cncSemantic: 'engraving',
          depth: 0,
        });

        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${regionId}-gls`),
          segments: segs,
          closed: isClosedChain,
          layer: 'centerlines_score',
          isTypography: true,
          confidence: classification.confidence,
        });
        if (cnt) {
          cnt.semantic = {
            ...cnt.semantic,
            role: 'typography',
            isTypography: true,
            typographyStyle: 'single_line',
            cncSemantic: 'engraving',
          };
          cnt.manufacturing = {
            ...cnt.manufacturing,
            layer: 'centerlines_score',
            operationType: 'score',
            kerfSide: 'center',
          };
          const metaCnt = attachMeta(cnt, classification.confidence);
          scoreContours.push(metaCnt);
          subpaths.push(metaCnt);
        }
      }

      if (strokeGeometry.length > 0) {
        const gx = grp.minX * scaleMm;
        const gy = grp.minY * scaleMm;
        const gw = Math.max(0.01, (grp.maxX - grp.minX) * scaleMm);
        const gh = Math.max(0.01, (grp.maxY - grp.minY) * scaleMm);
        const expectedBase = detected.baselineSlope * (0.5 * (grp.minX + grp.maxX)) + detected.baselineInterceptPx;

        // Also record a score-layer GlyphEntity reference for unified document glyph queries
        if (subpaths.length > 0) {
          const glyphEnt: GlyphEntity = {
            id: glyphId,
            kind: 'glyph',
            layer: 'centerlines_score',
            fillRule: 'evenodd',
            subpaths,
            confidence: classification.confidence,
            semantic: {
              role: 'typography',
              isTypography: true,
              typographyStyle: 'single_line',
              cncSemantic: 'engraving',
              eulerNumber: 1,
            },
            manufacturing: {
              layer: 'centerlines_score',
              operationType: 'score',
              fillRule: 'evenodd',
              kerfSide: 'center',
            },
            sourceRegion: { ...sourceRegionRef },
          };
          void glyphEnt; // Kept cleanly in scoreContours to avoid duplicate SVG <path> emission
        }

        glyphs.push({
          glyphId,
          regionId,
          styleClass: 'single_line',
          bboxPx: {
            x: Math.round(grp.minX),
            y: Math.round(grp.minY),
            w: Math.max(1, Math.round(grp.maxX - grp.minX)),
            h: Math.max(1, Math.round(grp.maxY - grp.minY)),
          },
          bboxMm: { x: round3(gx), y: round3(gy), w: round3(gw), h: round3(gh) },
          baselineOffsetMm: round3((grp.maxY - expectedBase) * scaleMm),
          strokeThicknessMm: detected.strokeThicknessMm,
          outerContours: [],
          counters: [],
          subContours: [],
          strokeGeometry,
          transform: [1, 0, 0, 1, 0, 0],
          componentCount: grp.componentCount,
          eulerNumber: 1,
          cncSemantic: 'engraving',
          confidence: classification.confidence,
        });
      }
    }
  } else {
    // Reconstruct each logical glyph group (filled, outlined, decorative)
    for (const grp of detected.glyphGroups) {
      const flatLoops: Array<{
        pts: Point[];
        area: number;
        isOuter: boolean;
        depth: number;
        parentIdx: number;
        minX: number;
        maxX: number;
        minY: number;
        maxY: number;
      }> = [];

      for (const u of grp.units) {
        if (u.allLoops && u.allLoops.length > 0) {
          const base = flatLoops.length;
          const localDepths = new Int32Array(u.allLoops.length);
          for (let li = 0; li < u.allLoops.length; li++) {
            const p = u.allLoops[li].parentLocalIdx;
            localDepths[li] = p >= 0 ? localDepths[p] + 1 : 0;
            flatLoops.push({
              pts: u.allLoops[li].pts,
              area: u.allLoops[li].area,
              isOuter: u.allLoops[li].isOuter,
              depth: localDepths[li],
              parentIdx: p >= 0 ? base + p : -1,
              minX: u.allLoops[li].minX,
              maxX: u.allLoops[li].maxX,
              minY: u.allLoops[li].minY,
              maxY: u.allLoops[li].maxY,
            });
          }
        } else if (u.outerPts) {
          const base = flatLoops.length;
          flatLoops.push({
            pts: u.outerPts,
            area: u.outerArea ?? toolkit.polygonArea(u.outerPts),
            isOuter: true,
            depth: 0,
            parentIdx: -1,
            minX: u.minX,
            maxX: u.maxX,
            minY: u.minY,
            maxY: u.maxY,
          });
          for (const hp of u.holePolys) {
            const b = computeBboxFromPts(hp.pts);
            flatLoops.push({
              pts: hp.pts,
              area: hp.area,
              isOuter: false,
              depth: 1,
              parentIdx: base,
              ...b,
            });
          }
        }
      }

      if (flatLoops.length === 0) continue;

      const localBandInfo =
        styleClass === 'outlined'
          ? resolveOutlinedTopologyBands(flatLoops, geomScaleMm, detected.strokeThicknessPx)
          : {
              isOutlinedRegion: false,
              bandPairs: [],
              suppressedLocalIndices: new Set<number>(),
              collapsedMidlines: new Map<number, { pts: Point[]; isCounter: boolean; depthLevel: number }>(),
              meanWallOffsetMm: 0,
            };

      const outerContours: GlyphContourTopology[] = [];
      const counters: GlyphContourTopology[] = [];
      const subContours: GlyphContourTopology[] = [];

      for (let li = 0; li < flatLoops.length; li++) {
        if (hollowActive && localBandInfo.suppressedLocalIndices.has(li)) {
          filteredNoiseCount++;
          continue;
        }
        const lp = flatLoops[li];
        const collapsed = hollowActive ? localBandInfo.collapsedMidlines.get(li) : undefined;
        const pts = collapsed ? collapsed.pts : lp.pts;
        const area = collapsed ? toolkit.polygonArea(pts) : lp.area;

        let isEffectiveOuter: boolean;
        if (collapsed) {
          isEffectiveOuter = !collapsed.isCounter;
        } else if (styleClass === 'outlined' && !hollowStrokeDetection) {
          // Raw double-wall mode: alternating depth parity (0 -> outer, 1 -> pocket, 2 -> outer counter wall, 3 -> inner counter hole)
          isEffectiveOuter = lp.depth % 2 === 0;
        } else {
          // Filled / decorative / collapsed: even depth = outer or nested island, odd depth = counter hole
          isEffectiveOuter = lp.depth % 2 === 0;
        }

        // Preserve counters proportionally relative to glyph scale; suppress only <0.35mm sub-pixel specks
        // (unless this is a tiny subtext hollow pinhole inside a larger outlined title, matching legacy safety)
        const maxGlyphDimMm = Math.max(
          (grp.maxX - grp.minX) * geomScaleMm,
          (grp.maxY - grp.minY) * geomScaleMm,
        );
        const microCheck = isMicroFeatureLoop(pts, area, geomScaleMm, isEffectiveOuter, maxGlyphDimMm < 5.0, {
          isProtectedText: true,
          parentStrokeMm: detected.strokeThicknessMm,
          isHollowText: hollowStrokeDetection && (hollowActive || siblingHollowContext) && maxGlyphDimMm < 5.0,
        });
        if (microCheck) {
          filteredNoiseCount++;
          continue;
        }

        const layer: CncLayerName = isEffectiveOuter ? 'outer_perimeter' : 'inner_pockets';
        const winding: 'ccw' | 'cw' = isEffectiveOuter ? 'ccw' : 'cw';
        const segs = fitGlyphContour({
          ptsPx: pts,
          closed: true,
          styleClass,
          scaleMm,
          geomScaleMm,
          decimals,
          angleSnap,
          upscaleFactor: preprocessed.upscaleFactor,
          winding,
          toolkit,
        });
        if (segs.length === 0) continue;

        const semantic: TypographyCncSemantic = !isEffectiveOuter
          ? 'counter'
          : styleClass === 'outlined'
            ? 'outline'
            : styleClass === 'decorative'
              ? 'decorative_stroke'
              : 'cut';

        const topo: GlyphContourTopology = {
          segments: segs,
          ptsPx: pts,
          closed: true,
          layer,
          winding,
          cncSemantic: semantic,
          depth: lp.depth,
        };

        if (!isEffectiveOuter) {
          counters.push(topo);
        } else if (lp.depth >= 2 && !collapsed) {
          subContours.push(topo);
        } else {
          outerContours.push(topo);
        }
      }

      if (outerContours.length === 0 && counters.length === 0 && subContours.length === 0) {
        continue;
      }

      const glyphId = nextId(`r${regionId}-gl`);
      const primarySemantic: TypographyCncSemantic =
        styleClass === 'outlined'
          ? 'outline'
          : styleClass === 'decorative'
            ? 'decorative_stroke'
            : 'cut';
      const eulerNumber = outerContours.length - counters.length + subContours.length;
      const gx = grp.minX * scaleMm;
      const gy = grp.minY * scaleMm;
      const gw = Math.max(0.01, (grp.maxX - grp.minX) * scaleMm);
      const gh = Math.max(0.01, (grp.maxY - grp.minY) * scaleMm);
      const expectedBase = detected.baselineSlope * (0.5 * (grp.minX + grp.maxX)) + detected.baselineInterceptPx;

      glyphs.push({
        glyphId,
        regionId,
        styleClass,
        bboxPx: {
          x: Math.round(grp.minX),
          y: Math.round(grp.minY),
          w: Math.max(1, Math.round(grp.maxX - grp.minX)),
          h: Math.max(1, Math.round(grp.maxY - grp.minY)),
        },
        bboxMm: { x: round3(gx), y: round3(gy), w: round3(gw), h: round3(gh) },
        baselineOffsetMm: round3((grp.maxY - expectedBase) * scaleMm),
        strokeThicknessMm: detected.strokeThicknessMm,
        outerContours,
        counters,
        subContours,
        strokeGeometry: [],
        transform: [1, 0, 0, 1, 0, 0],
        componentCount: grp.componentCount,
        eulerNumber,
        cncSemantic: primarySemantic,
        confidence: classification.confidence,
      });
    }

    // Apply Repeated Glyph Exemplar reuse across matching instances in this region
    const repStats = applyRepeatedGlyphExemplars({
      glyphs,
      scaleMm,
      decimals,
      angleSnap,
      upscaleFactor: preprocessed.upscaleFactor,
      geomScaleMm,
      toolkit,
    });

    // Materialize canonical VectorDocument entities (preserving layer separation for Overlay Diff & CAM)
    const exemplarEntityIdMap = new Map<string, string>();
    for (const g of glyphs) {
      if (g.outerContours.length > 0) {
        const subpaths: ContourEntity[] = g.outerContours.map((oc, oi) => ({
          id: `${g.glyphId}-sp${oi + 1}`,
          kind: 'contour',
          layer: 'outer_perimeter',
          closed: true,
          segments: oc.segments,
          winding: 'ccw',
          confidence: g.confidence,
          semantic: {
            role: 'typography',
            isTypography: true,
            typographyStyle: g.styleClass,
            cncSemantic: oc.cncSemantic,
            eulerNumber: g.eulerNumber,
            winding: 'ccw',
            repeatedGroupId: g.repeatedGroupId,
          },
          manufacturing: {
            layer: 'outer_perimeter',
            operationType: 'cut_outer',
            kerfSide: 'outside',
          },
        }));

        const glyphEnt: GlyphEntity = attachMeta(
          {
            id: g.glyphId,
            kind: 'glyph',
            layer: 'outer_perimeter',
            fillRule: 'evenodd',
            subpaths,
            confidence: g.confidence,
            semantic: {
              role: 'typography',
              isTypography: true,
              typographyStyle: g.styleClass,
              cncSemantic: g.cncSemantic,
              eulerNumber: g.eulerNumber,
              repeatedGroupId: g.repeatedGroupId,
            },
            manufacturing: {
              layer: 'outer_perimeter',
              operationType: 'cut_outer',
              fillRule: 'evenodd',
              kerfSide: 'outside',
            },
          },
          g.confidence,
        );
        entities.push(glyphEnt);
        closedCutContours.push(...subpaths);
        exemplarEntityIdMap.set(g.glyphId, glyphEnt.id);
      }

      for (const c of g.counters) {
        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${regionId}-glc`),
          segments: c.segments,
          closed: true,
          layer: 'inner_pockets',
          winding: 'cw',
          isTypography: true,
          confidence: round3(Math.max(0.88, g.confidence - 0.01)),
        });
        if (cnt) {
          cnt.semantic = {
            ...cnt.semantic,
            role: 'typography',
            isTypography: true,
            typographyStyle: g.styleClass,
            cncSemantic: 'counter',
            repeatedGroupId: g.repeatedGroupId,
          };
          const metaCnt = attachMeta(cnt, round3(Math.max(0.88, g.confidence - 0.01)));
          entities.push(metaCnt);
          closedCutContours.push(metaCnt);
          if (g.outerContours.length > 0) {
            relationships.push({
              id: `rel-glyph-hole-${metaCnt.id}`,
              type: 'hole_of',
              sourceId: metaCnt.id,
              targetId: g.glyphId,
            });
          }
        }
      }

      for (const sc of g.subContours) {
        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${regionId}-gli`),
          segments: sc.segments,
          closed: true,
          layer: 'outer_perimeter',
          winding: 'ccw',
          isTypography: true,
          confidence: g.confidence,
        });
        if (cnt) {
          cnt.semantic = {
            ...cnt.semantic,
            role: 'typography',
            isTypography: true,
            typographyStyle: g.styleClass,
            cncSemantic: sc.cncSemantic,
          };
          const metaCnt = attachMeta(cnt, g.confidence);
          entities.push(metaCnt);
          closedCutContours.push(metaCnt);
        }
      }

      if (g.exemplarSourceId && g.exemplarSourceId !== g.glyphId && exemplarEntityIdMap.has(g.exemplarSourceId)) {
        relationships.push({
          id: `rel-glyph-rep-${g.glyphId}`,
          type: 'equal_geometry',
          sourceId: g.glyphId,
          targetId: g.exemplarSourceId,
          ...(g.repeatedGroupId ? { metadata: { repeatedGroupId: g.repeatedGroupId } } : {}),
        });
      }
    }

    // Read-only raster fidelity IoU check against binaryMask (geometry-first guard against forced font substitution)
    const computeGlyphFidelityIoU = (g: ReconstructedGlyphTopology): number => {
      if (g.outerContours.length === 0 || preprocessed.width <= 0 || preprocessed.height <= 0) return 0;
      const gx0 = Math.max(0, Math.floor(g.bboxPx.x));
      const gy0 = Math.max(0, Math.floor(g.bboxPx.y));
      const gx1 = Math.min(preprocessed.width - 1, Math.ceil(g.bboxPx.x + g.bboxPx.w));
      const gy1 = Math.min(preprocessed.height - 1, Math.ceil(g.bboxPx.y + g.bboxPx.h));
      const outerPolysPx = g.outerContours.map((oc) =>
        sampleContourToPoints(
          { id: 'f', kind: 'contour', layer: 'outer_perimeter', closed: true, segments: oc.segments, manufacturing: { layer: 'outer_perimeter' } },
          10,
        ).map((p) => ({ x: p.x / scaleMm, y: p.y / scaleMm })),
      );
      const counterPolysPx = g.counters.map((c) =>
        sampleContourToPoints(
          { id: 'c', kind: 'contour', layer: 'inner_pockets', closed: true, segments: c.segments, manufacturing: { layer: 'inner_pockets' } },
          10,
        ).map((p) => ({ x: p.x / scaleMm, y: p.y / scaleMm })),
      );
      const step = Math.max(1, Math.floor(Math.max(gx1 - gx0, gy1 - gy0) / 28));
      let inter = 0;
      let union = 0;
      for (let y = gy0; y <= gy1; y += step) {
        for (let x = gx0; x <= gx1; x += step) {
          const rasterInk = preprocessed.binaryMask[y * preprocessed.width + x] > 0;
          const pt = { x: x + 0.5, y: y + 0.5 };
          const inOuter = outerPolysPx.some((p) => p.length >= 3 && toolkit.pointInPolygon(pt, p));
          const inCounter = counterPolysPx.some((p) => p.length >= 3 && toolkit.pointInPolygon(pt, p));
          const vecInk = styleClass === 'outlined' ? inOuter && !inCounter : inOuter && !inCounter;
          if (rasterInk || vecInk) union++;
          if (rasterInk && vecInk) inter++;
        }
      }
      return union > 0 ? round3(inter / union) : 1;
    };

    const totalCounters = glyphs.reduce((s, g) => s + g.counters.length, 0);
    const glyphDiags: GlyphTopologyDiagnostic[] = glyphs.map((g) => ({
      glyphId: g.glyphId,
      regionId: g.regionId,
      styleClass: g.styleClass,
      bboxMm: g.bboxMm,
      baselineOffsetMm: g.baselineOffsetMm,
      strokeThicknessMm: g.strokeThicknessMm,
      outerCount: g.outerContours.length,
      counterCount: g.counters.length,
      subContourCount: g.subContours.length,
      strokePathCount: g.strokeGeometry.length,
      componentCount: g.componentCount,
      eulerNumber: g.eulerNumber,
      cncSemantic: g.cncSemantic,
      exemplarSourceId: g.exemplarSourceId,
      repeatedGroupId: g.repeatedGroupId,
      geometrySource:
        g.exemplarSourceId && g.exemplarSourceId !== g.glyphId ? 'exemplar_reuse' : 'raster_topology',
      rasterFidelityIoU: styleClass === 'outlined' && hollowActive ? undefined : computeGlyphFidelityIoU(g),
      confidence: g.confidence,
    }));

    const ious = glyphDiags.map((g) => g.rasterFidelityIoU).filter((v): v is number => v !== undefined);
    const regionFidelityIoU =
      ious.length > 0 ? round3(ious.reduce((s, v) => s + v, 0) / ious.length) : undefined;
    const fontMatchReason =
      styleClass === 'decorative'
        ? 'Custom/decorative lettering retains authentic raster Bezier topology (no font substitution)'
        : styleClass === 'outlined'
          ? 'Outlined double-wall topology resolved directly from raster contours'
          : 'Raster-derived geometric topology preserved (no forced font replacement)';

    const diagnostic: TextRegionDiagnostic = {
      regionId,
      bboxPx: {
        x: Math.round(detected.minX),
        y: Math.round(detected.minY),
        w: Math.max(1, Math.round(detected.maxX - detected.minX)),
        h: Math.max(1, Math.round(detected.maxY - detected.minY)),
      },
      bboxMm: {
        x: round3(detected.minX * scaleMm),
        y: round3(detected.minY * scaleMm),
        w: round3((detected.maxX - detected.minX) * scaleMm),
        h: round3((detected.maxY - detected.minY) * scaleMm),
      },
      baselineAngleDeg: detected.baselineAngleDeg,
      baselineYInterceptMm: detected.baselineYInterceptMm,
      estimatedCharCount: Math.max(detected.estimatedCharCount, glyphs.length),
      glyphCount: glyphs.length,
      strokeThicknessMm:
        styleClass === 'outlined' && hollowActive && outlinedBandInfo.meanWallOffsetMm > 0
          ? outlinedBandInfo.meanWallOffsetMm
          : detected.strokeThicknessMm,
      medianGlyphHeightMm: detected.medianGlyphHeightMm,
      letterSpacingMm: detected.letterSpacingMm,
      wordSpacingMm: detected.wordSpacingMm,
      alignment: detected.alignment,
      styleClass,
      isFilled: classification.isFilled,
      isOutlined: classification.isOutlined,
      isSingleLine: classification.isSingleLine,
      isDecorative: classification.isDecorative,
      hasCounters: totalCounters > 0,
      counterCount: totalCounters,
      repeatedGlyphClusters: repStats.repeatedClusters,
      reusedExemplarCount: repStats.reusedExemplarCount,
      ...(regionFidelityIoU !== undefined ? { rasterFidelityIoU: regionFidelityIoU } : {}),
      fontMatchEvaluation: {
        attempted: true,
        accepted: false,
        reason: fontMatchReason,
      },
      confidence: classification.confidence,
      glyphs: glyphDiags,
    };

    return {
      classification,
      diagnostic,
      glyphs,
      entities,
      scoreContours,
      closedCutContours,
      relationships,
      filteredNoiseCount,
      hollowTextDetected: hollowActive,
      averageConfidence: classification.confidence,
    };
  }

  // Diagnostic build for single_line branch
  const glyphDiags: GlyphTopologyDiagnostic[] = glyphs.map((g) => ({
    glyphId: g.glyphId,
    regionId: g.regionId,
    styleClass: g.styleClass,
    bboxMm: g.bboxMm,
    baselineOffsetMm: g.baselineOffsetMm,
    strokeThicknessMm: g.strokeThicknessMm,
    outerCount: g.outerContours.length,
    counterCount: g.counters.length,
    subContourCount: g.subContours.length,
    strokePathCount: g.strokeGeometry.length,
    componentCount: g.componentCount,
    eulerNumber: g.eulerNumber,
    cncSemantic: g.cncSemantic,
    exemplarSourceId: g.exemplarSourceId,
    repeatedGroupId: g.repeatedGroupId,
    confidence: g.confidence,
  }));

  const diagnostic: TextRegionDiagnostic = {
    regionId,
    bboxPx: {
      x: Math.round(detected.minX),
      y: Math.round(detected.minY),
      w: Math.max(1, Math.round(detected.maxX - detected.minX)),
      h: Math.max(1, Math.round(detected.maxY - detected.minY)),
    },
    bboxMm: {
      x: round3(detected.minX * scaleMm),
      y: round3(detected.minY * scaleMm),
      w: round3((detected.maxX - detected.minX) * scaleMm),
      h: round3((detected.maxY - detected.minY) * scaleMm),
    },
    baselineAngleDeg: detected.baselineAngleDeg,
    baselineYInterceptMm: detected.baselineYInterceptMm,
    estimatedCharCount: Math.max(detected.estimatedCharCount, glyphs.length),
    glyphCount: glyphs.length,
    strokeThicknessMm: detected.strokeThicknessMm,
    medianGlyphHeightMm: detected.medianGlyphHeightMm,
    letterSpacingMm: detected.letterSpacingMm,
    wordSpacingMm: detected.wordSpacingMm,
    alignment: detected.alignment,
    styleClass: 'single_line',
    isFilled: false,
    isOutlined: false,
    isSingleLine: true,
    isDecorative: false,
    hasCounters: detected.hasCounters,
    counterCount: detected.counterCount,
    repeatedGlyphClusters: 0,
    reusedExemplarCount: 0,
    confidence: classification.confidence,
    glyphs: glyphDiags,
  };

  return {
    classification,
    diagnostic,
    glyphs,
    entities,
    scoreContours,
    closedCutContours,
    relationships,
    filteredNoiseCount,
    hollowTextDetected: false,
    averageConfidence: classification.confidence,
  };
}
