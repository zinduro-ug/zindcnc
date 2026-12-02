import {
  alignGlobalCollinearPolygons,
  classifyDashedHiddenChains,
  collapseHollowSkeletonLoops,
  collapseOrthoCornerAntialiasing,
  collapseThinDashLoops,
  detectHollowOutlinedStrokes,
  detectHorizontalTextRowIndices,
  fitCircleTaubin,
  fitRobustCircleWithInliers,
  isMicroFeatureLoop,
  mergeParallelStrokePaths,
  pruneSkeletonSpurs,
  simplifySmallGlyphEps,
  snapMetricHoleDiameter,
  snapNearOrthoCorners,
  snapSharpApexIntersections,
  weldCornerVertices,
} from './cadGeometry';
import {
  extractEdtRidgeSkeleton,
} from './preprocessor';
import {
  DetectedTextRegion,
  detectTextRegionsInUnits,
  reconstructTextRegion,
  resolveOutlinedTopologyBands,
} from './typographyEngine';
import {
  buildTypographyPatternDiagnostics,
  discoverPatternClusters,
  reconstructCircleArrayPattern,
  reconstructPatternRegion,
} from './patternEngine';
import {
  CncLayerName,
  CncPreprocessResult,
  PatternGroupDiagnostic,
  Point,
  RegionalAnalysisSummary,
  RegionDiagnostic,
  RegionFeatures,
  RegionType,
  ResolvedMode,
  SpecialistEngineKind,
  TextRegionDiagnostic,
} from './types';
import {
  CircleEntity,
  computePrimitiveBoundsMm,
  ContourEntity,
  ContourSegment,
  createCircleEntity,
  deduplicateCenterlineEntities,
  GeometryEntity,
  GeometryRelationship,
  GlyphEntity,
  Matrix2D,
  PrimitiveGeometryEntity,
  SourceRegionRef,
  translationMatrix,
} from './vectorDocument';

export type { RegionalAnalysisSummary };

export interface RegionContourLoop {
  pts: Point[];
  area: number;
  bboxArea: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  isOuter: boolean;
  parentIdx: number;
  isTextRow: boolean;
}

export interface RegionalSpecialistToolkit {
  extractOrderedContainmentLoops: (
    preprocessed: CncPreprocessResult,
    minAreaPx2: number,
    scaleMm: number,
  ) => { loops: RegionContourLoop[]; filteredNoiseCount: number };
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
  circleFitConfidence: (fit: { r: number; rmsError: number }) => number;
  enrichPrimitiveEntityMetadata: (
    ent: PrimitiveGeometryEntity,
    scaleMm: number,
  ) => PrimitiveGeometryEntity;
}

interface CandidateUnit {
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

interface RegionCandidate {
  regionId: number;
  units: CandidateUnit[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  isEnclosingFrame: boolean;
  frameVoidRatio: number;
  textRowCluster: boolean;
  repeatedSimilarity: number;
  periodicGrid?: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  detectedText?: DetectedTextRegion;
}

export interface RegionalReconstructionOutput {
  entities: GeometryEntity[];
  relationships: GeometryRelationship[];
  filteredNoiseCount: number;
  dedupedSegments: number;
  hollowTextDetected: boolean;
  summary: RegionalAnalysisSummary;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function round3(v: number): number {
  return Number(v.toFixed(3));
}

function pointToSegDistSqLocal(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-8) return (p.x - a.x) ** 2 + (p.y - a.y) ** 2;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return (p.x - px) ** 2 + (p.y - py) ** 2;
}

function computePolygonBounds(pts: Point[]): { minX: number; maxX: number; minY: number; maxY: number } {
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

interface RigidShapeSignature {
  samples: Point[];
  cx: number;
  cy: number;
  area: number;
  perim: number;
  circularity: number;
  charRad: number;
  majorAxisAngle: number;
  aspect: number;
}

function computeRigidSignature(
  pts: Point[],
  toolkit: RegionalSpecialistToolkit,
): RigidShapeSignature | null {
  if (pts.length < 3) return null;
  const area = toolkit.polygonArea(pts);
  const perim = toolkit.perimeter(pts, true);
  if (area < 9 || perim < 8) return null;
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
  const charRad = radSum / samples.length;
  const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of samples) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const lenU = Math.max(1e-4, maxU - minU);
  const lenV = Math.max(1e-4, maxV - minV);
  const circularity = Math.min(1, (4 * Math.PI * area) / Math.max(1e-6, perim * perim));
  return {
    samples,
    cx,
    cy,
    area,
    perim,
    circularity,
    charRad,
    majorAxisAngle: angle,
    aspect: Math.max(lenU, lenV) / Math.max(1e-4, Math.min(lenU, lenV)),
  };
}

function measureRigidMotifPairSimilarity(
  a: RigidShapeSignature,
  aPoly: Point[],
  b: RigidShapeSignature,
  bPoly: Point[],
): { similarity: number; bestThetaRad: number } {
  const areaRatio = Math.min(a.area, b.area) / Math.max(1e-6, Math.max(a.area, b.area));
  const perimRatio = Math.min(a.perim, b.perim) / Math.max(1e-6, Math.max(a.perim, b.perim));
  const radRatio = Math.min(a.charRad, b.charRad) / Math.max(1e-6, Math.max(a.charRad, b.charRad));
  if (areaRatio < 0.78 || perimRatio < 0.8 || radRatio < 0.82) {
    return { similarity: 0, bestThetaRad: 0 };
  }

  const baseTheta = b.majorAxisAngle - a.majorAxisAngle;
  // Test candidate 0, 90, 180, 270 offsets around principal axis for square/star symmetries
  const candidates = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5].map((off) => baseTheta + off);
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
        const dSq = pointToSegDistSqLocal({ x: rx, y: ry }, bPoly[i], bPoly[(i + 1) % bPoly.length]);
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

  const normErr = bestRms / Math.max(6, a.charRad);
  const sim = clamp01(1 - normErr * 3.2) * 0.75 + areaRatio * 0.25;
  return { similarity: sim, bestThetaRad: bestTheta };
}

function estimateRegionSymmetry(
  unitPtsList: Point[][],
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): number {
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const diag = Math.max(4, Math.hypot(maxX - minX, maxY - minY));
  const samples: Point[] = [];
  for (const poly of unitPtsList) {
    const step = Math.max(1, Math.floor(poly.length / 24));
    for (let i = 0; i < poly.length && samples.length < 72; i += step) {
      samples.push(poly[i]);
    }
  }
  if (samples.length < 4) return 0.5;

  const evalMirror = (mirrorX: boolean) => {
    let err = 0;
    for (const p of samples) {
      const mp = mirrorX ? { x: 2 * cx - p.x, y: p.y } : { x: p.x, y: 2 * cy - p.y };
      let bestSq = Infinity;
      for (const poly of unitPtsList) {
        const stride = Math.max(1, Math.floor(poly.length / 40));
        for (let i = 0; i < poly.length; i += stride) {
          const dSq = (mp.x - poly[i].x) ** 2 + (mp.y - poly[i].y) ** 2;
          if (dSq < bestSq) bestSq = dSq;
        }
      }
      err += Math.sqrt(bestSq);
    }
    return clamp01(1 - (err / samples.length) / (diag * 0.14));
  };

  return Math.max(evalMirror(true), evalMirror(false));
}

function computeRegionFeatures(
  cand: RegionCandidate,
  preprocessed: CncPreprocessResult,
  scaleMm: number,
  geomScaleMm: number,
  toolkit: RegionalSpecialistToolkit,
): RegionFeatures {
  const bwPx = Math.max(1, cand.maxX - cand.minX);
  const bhPx = Math.max(1, cand.maxY - cand.minY);
  const bboxPx = {
    x: Math.round(cand.minX),
    y: Math.round(cand.minY),
    w: Math.round(bwPx),
    h: Math.round(bhPx),
  };
  const bboxMm = {
    x: round3(cand.minX * scaleMm),
    y: round3(cand.minY * scaleMm),
    w: round3(bwPx * scaleMm),
    h: round3(bhPx * scaleMm),
  };

  let areaPx2 = 0;
  let perimeterPx = 0;
  let holeCount = 0;
  let weightedCirc = 0;
  let circWeight = 0;
  let straightLen = 0;
  let totalEvalLen = 0;
  let sharpCornerCount = 0;
  let totalVertexCount = 0;
  const contourListsForSym: Point[][] = [];

  for (const u of cand.units) {
    if (u.outerPts && u.outerPts.length >= 3) {
      const oArea = u.outerArea ?? toolkit.polygonArea(u.outerPts);
      const holeArea = u.holePolys.reduce((s, h) => s + h.area, 0);
      const netArea = Math.max(1, oArea - holeArea);
      areaPx2 += netArea;
      const oPerim = toolkit.perimeter(u.outerPts, true);
      perimeterPx += oPerim;
      for (const h of u.holePolys) {
        perimeterPx += toolkit.perimeter(h.pts, true);
      }
      holeCount += u.holePolys.length;
      contourListsForSym.push(u.outerPts);

      const circ = oPerim > 1e-6 ? Math.min(1, (4 * Math.PI * oArea) / (oPerim * oPerim)) : 0;
      weightedCirc += circ * Math.max(1, oArea);
      circWeight += Math.max(1, oArea);

      // Evaluate straight-line ratio & sharp corners on outer loop (+ major inner void if frame)
      const evalLoops = u.isEnclosingFrame && u.holePolys.length > 0 ? [u.outerPts, u.holePolys[0].pts] : [u.outerPts];
      for (const lp of evalLoops) {
        const dpEps = Math.max(0.85, 0.45 * preprocessed.upscaleFactor, 0.04 / Math.max(1e-5, geomScaleMm));
        const poly = toolkit.approxPolyDp(lp, true, dpEps);
        totalVertexCount += poly.length;
        const sc = toolkit.findSharpCorners(lp, 35, true, Math.max(6, Math.round(4 * preprocessed.upscaleFactor)));
        sharpCornerCount += sc.length;

        // Use coarse DP chords so curved organic spans cannot hide behind fine-step chords,
        // and measure exact perpendicular deviation along each matched raw lp sub-span.
        const coarseEps = Math.max(3.0, 1.8 * preprocessed.upscaleFactor);
        const coarsePoly = toolkit.approxPolyDp(lp, true, coarseEps);
        if (coarsePoly.length >= 3 && lp.length >= 3) {
          const matchedIdx: number[] = [];
          let searchStart = 0;
          for (let k = 0; k < coarsePoly.length; k++) {
            const v = coarsePoly[k];
            let bestIdx = searchStart % lp.length;
            let bestD = Infinity;
            for (let step = 0; step < lp.length; step++) {
              const idx = (searchStart + step) % lp.length;
              const d = (lp[idx].x - v.x) ** 2 + (lp[idx].y - v.y) ** 2;
              if (d < bestD) {
                bestD = d;
                bestIdx = idx;
                if (d < 0.25) break;
              }
            }
            matchedIdx.push(bestIdx);
            searchStart = bestIdx;
          }

          const flatTolPx = Math.max(1.25, 0.72 * preprocessed.upscaleFactor);
          const minFlatSpanPx = Math.max(7, 3.8 * preprocessed.upscaleFactor);
          for (let k = 0; k < coarsePoly.length; k++) {
            const a = coarsePoly[k];
            const b = coarsePoly[(k + 1) % coarsePoly.length];
            const segLen = Math.hypot(b.x - a.x, b.y - a.y);
            if (segLen < 2) continue;

            const iStart = matchedIdx[k];
            const iEnd = matchedIdx[(k + 1) % coarsePoly.length];
            const fwdCount = (iEnd - iStart + lp.length) % lp.length;
            const bwdCount = (iStart - iEnd + lp.length) % lp.length;
            if (fwdCount === 0 || bwdCount === 0) continue;

            const useForward = fwdCount <= bwdCount;
            const spanCount = useForward ? fwdCount : bwdCount;
            const dir = useForward ? 1 : -1;
            const spanStride = Math.max(1, Math.floor(spanCount / 36));
            let maxDev = 0;
            for (let s = 1; s < spanCount; s += spanStride) {
              const idx = (iStart + dir * s + lp.length * 2) % lp.length;
              const p = lp[idx];
              const d = Math.sqrt(pointToSegDistSqLocal(p, a, b));
              if (d > maxDev) maxDev = d;
            }
            if (segLen >= minFlatSpanPx && maxDev <= flatTolPx) {
              straightLen += segLen;
            }
            totalEvalLen += segLen;
          }
        }
      }
    }
    for (const ch of u.openChains) {
      const chLen = toolkit.perimeter(ch, false);
      perimeterPx += chLen;
      areaPx2 += chLen * Math.max(1, preprocessed.upscaleFactor * 1.5);
      contourListsForSym.push(ch);
      const poly = toolkit.approxPolyDp(ch, false, Math.max(0.85, 0.45 * preprocessed.upscaleFactor));
      totalVertexCount += poly.length;
      for (let k = 0; k < poly.length - 1; k++) {
        const segLen = Math.hypot(poly[k + 1].x - poly[k].x, poly[k + 1].y - poly[k].y);
        totalEvalLen += segLen;
        if (poly.length <= 8 || segLen >= Math.max(8, 4 * preprocessed.upscaleFactor)) {
          straightLen += segLen;
        }
      }
    }
  }

  // Estimate stroke width via EDT inside bbox foreground pixels
  const edtVals: number[] = [];
  const x0 = Math.max(0, Math.floor(cand.minX));
  const x1 = Math.min(preprocessed.width - 1, Math.ceil(cand.maxX));
  const y0 = Math.max(0, Math.floor(cand.minY));
  const y1 = Math.min(preprocessed.height - 1, Math.ceil(cand.maxY));
  const step = Math.max(1, Math.floor(Math.max(bwPx, bhPx) / 48));
  let fgSamples = 0;
  let bboxSamples = 0;
  for (let y = y0; y <= y1; y += step) {
    const row = y * preprocessed.width;
    for (let x = x0; x <= x1; x += step) {
      bboxSamples++;
      const idx = row + x;
      if (preprocessed.binaryMask[idx] > 0) {
        fgSamples++;
        edtVals.push(preprocessed.edt[idx] * 2);
      }
    }
  }
  edtVals.sort((a, b) => a - b);
  const medianStrokePx = edtVals.length > 0 ? edtVals[Math.floor(edtVals.length * 0.5)] : 1.5;
  const strokeWidthEstimateMm = round3(medianStrokePx * scaleMm);

  const areaMm2 = round3(areaPx2 * scaleMm * scaleMm);
  const perimeterMm = round3(perimeterPx * scaleMm);
  const circularity = round3(circWeight > 0 ? weightedCirc / circWeight : 0);
  const lineCurveRatio = round3(
    totalEvalLen > 1e-4 ? clamp01(straightLen / totalEvalLen) : cand.units.every((u) => u.kind === 'open_stroke') ? 0.85 : 0.5,
  );

  // Measure contour complexity (isoperimetric excess + turning complexity)
  const isoExcess = areaPx2 > 1 ? Math.max(0, (perimeterPx * perimeterPx) / (4 * Math.PI * areaPx2) - 1) : 0;
  const contourComplexity = round3(
    clamp01(isoExcess / 14 + Math.min(1, totalVertexCount / Math.max(8, cand.units.length * 36)) * 0.4),
  );

  const symmetry = round3(
    estimateRegionSymmetry(contourListsForSym, cand.minX, cand.maxX, cand.minY, cand.maxY),
  );

  const repeatedInstanceSimilarity = round3(cand.repeatedSimilarity);

  // Text-likeness score (never attribute textLikeness to explicit repeated-motif or pure-circle clusters)
  let textLikeness = 0;
  const isAllPlainCircles =
    cand.units.length > 0 &&
    cand.units.every((u) => {
      if (!u.outerPts || u.holePolys.length > 0) return false;
      if (cand.units.length >= 2) {
        const rf = fitRobustCircleWithInliers(u.outerPts);
        return Boolean(
          rf &&
            rf.r >= 3 &&
            rf.inlierRatio >= 0.55 &&
            (rf.inlierMaxError <= Math.max(2.4, rf.r * 0.07) ||
              rf.inlierRmsError <= Math.max(1.2, rf.r * 0.032)),
        );
      }
      const fit = fitCircleTaubin(u.outerPts);
      return Boolean(fit && fit.r >= 3 && fit.maxError <= Math.max(2.2, fit.r * 0.065));
    });

  if (cand.textRowCluster) {
    textLikeness = clamp01(0.76 + Math.min(0.22, (cand.units.length - 3) * 0.03));
  } else if (cand.repeatedSimilarity < 0.82 && !isAllPlainCircles) {
    const compactUnits = cand.units.filter((u) => {
      const w = u.maxX - u.minX;
      const h = u.maxY - u.minY;
      const asp = w / Math.max(1e-4, h);
      return h * scaleMm >= 0.8 && h * scaleMm <= 36 && asp >= 0.15 && asp <= 2.4;
    });
    if (compactUnits.length >= 3) {
      textLikeness = 0.65;
    } else if (compactUnits.length === 1 && !cand.isEnclosingFrame && sharpCornerCount >= 2 && holeCount <= 2) {
      textLikeness = 0.18;
    }
  }

  const localDensity = round3(
    cand.isEnclosingFrame
      ? clamp01(areaPx2 / Math.max(1, bwPx * bhPx))
      : clamp01(fgSamples / Math.max(1, bboxSamples)),
  );

  const openCount = cand.units.reduce((s, u) => s + u.openChains.length, 0);
  const closedCount = cand.units.filter((u) => u.outerPts !== undefined).length;
  const connectivity = round3(
    clamp01((closedCount + openCount + holeCount * 0.5) / 12),
  );

  return {
    bboxPx,
    bboxMm,
    areaPx2: round3(areaPx2),
    areaMm2,
    perimeterPx: round3(perimeterPx),
    perimeterMm,
    strokeWidthEstimateMm,
    contourComplexity,
    holeCount,
    lineCurveRatio,
    circularity,
    symmetry,
    repeatedInstanceSimilarity,
    textLikeness: round3(textLikeness),
    localDensity,
    connectivity,
  };
}

function mapRegionTypeToSpecialist(regionType: RegionType): SpecialistEngineKind {
  switch (regionType) {
    case 'frame_border':
    case 'geometric_cad':
      return 'CADPrimitiveEngine';
    case 'circular_arc':
      return 'CircleArcEngine';
    case 'organic_contour':
      return 'OrganicEngine';
    case 'centerline_stroke':
      return 'CenterlineEngine';
    case 'typography':
      return 'TypographyEngine';
    case 'repeated_motif':
      return 'PatternEngine';
    case 'unknown_mixed':
    default:
      return 'OrganicEngine';
  }
}

function humanLabelForRegion(regionType: RegionType): string {
  switch (regionType) {
    case 'frame_border':
      return 'frame';
    case 'geometric_cad':
      return 'geometric CAD';
    case 'organic_contour':
      return 'organic ornament';
    case 'centerline_stroke':
      return 'centerline stroke';
    case 'typography':
      return 'text';
    case 'repeated_motif':
      return 'repeated motif';
    case 'circular_arc':
      return 'circular/arc feature';
    case 'unknown_mixed':
    default:
      return 'mixed region';
  }
}

function classifyRegionCandidate(
  cand: RegionCandidate,
  features: RegionFeatures,
  preprocessed: CncPreprocessResult,
  globalPrior: ResolvedMode,
  toolkit: RegionalSpecialistToolkit,
): {
  regionType: RegionType;
  specialist: SpecialistEngineKind;
  classificationConfidence: number;
  runnerUpType: RegionType | null;
  marginToRunnerUp: number;
  lowConfidence: boolean;
} {
  const scores: Record<RegionType, number> = {
    frame_border: 0.02,
    geometric_cad: 0.05,
    organic_contour: 0.05,
    centerline_stroke: 0.02,
    typography: 0.02,
    repeated_motif: 0.02,
    circular_arc: 0.02,
    unknown_mixed: 0.12,
  };

  const hasClosed = cand.units.some((u) => u.kind !== 'open_stroke');
  const onlyOpen = cand.units.length > 0 && cand.units.every((u) => u.kind === 'open_stroke');
  const wSpanRatio = features.bboxPx.w / Math.max(1, preprocessed.width);
  const hSpanRatio = features.bboxPx.h / Math.max(1, preprocessed.height);

  // 1. Frame / border
  if (cand.isEnclosingFrame) {
    scores.frame_border += 0.88;
  } else if (
    hasClosed &&
    wSpanRatio >= 0.6 &&
    hSpanRatio >= 0.6 &&
    features.holeCount === 1 &&
    features.localDensity < 0.28 &&
    features.lineCurveRatio >= 0.7
  ) {
    scores.frame_border += 0.78;
  }

  // 2. Typography
  if (cand.textRowCluster || features.textLikeness >= 0.65) {
    scores.typography += 0.88 + Math.min(0.1, (features.textLikeness - 0.65) * 0.3);
  } else if (features.textLikeness >= 0.4) {
    scores.typography += 0.45;
  }

  // 3. Repeated motif
  const isRepeatedCluster =
    cand.units.length >= 2 && features.repeatedInstanceSimilarity >= 0.82 && !cand.textRowCluster;
  if (isRepeatedCluster) {
    scores.repeated_motif += 0.86 + (features.repeatedInstanceSimilarity - 0.82) * 0.6;
  }

  // 4. Centerline / open stroke engraving
  if (onlyOpen) {
    scores.centerline_stroke += 0.92;
  } else if (cand.units.some((u) => u.openChains.length > 0) && !hasClosed) {
    scores.centerline_stroke += 0.84;
  }

  // 5. Circular / arc-heavy geometry (single circle, multi-circle bore cluster, or keyed/notched circular bore)
  let circleFitTight = false;
  let partialArcDominant = false;
  if (hasClosed && !cand.isEnclosingFrame && !cand.textRowCluster && !isRepeatedCluster) {
    const allUnitsFitCircles =
      cand.units.length >= 1 &&
      cand.units.every((u) => {
        if (!u.outerPts || u.holePolys.length > 0 || u.outerPts.length < 8) return false;
        if (cand.units.length >= 2) {
          const rf = fitRobustCircleWithInliers(u.outerPts);
          return Boolean(
            rf &&
              rf.r >= 3 &&
              rf.inlierRatio >= 0.55 &&
              (rf.inlierMaxError <= Math.max(2.4, rf.r * 0.07) ||
                rf.inlierRmsError <= Math.max(1.2, rf.r * 0.032)),
          );
        }
        const f = fitCircleTaubin(u.outerPts);
        return Boolean(f && f.r >= 3 && f.maxError <= Math.max(2.2, f.r * 0.065));
      });
    if (
      allUnitsFitCircles &&
      (features.circularity >= 0.8 || cand.units.length >= 2)
    ) {
      circleFitTight = true;
    } else if (cand.units.length <= 2) {
      const outer = cand.units[0].outerPts;
      if (outer && outer.length >= 8) {
        const fit = fitCircleTaubin(outer);
        if (fit && fit.r >= 3) {
          if (features.circularity >= 0.85 && fit.maxError <= Math.max(2.0, fit.r * 0.055)) {
            circleFitTight = true;
          } else if (features.circularity >= 0.65 && fit.r >= 8) {
            const tol = Math.max(2.2, fit.r * 0.06);
            let inliers = 0;
            for (const pt of outer) {
              if (Math.abs(Math.hypot(pt.x - fit.cx, pt.y - fit.cy) - fit.r) <= tol) {
                inliers++;
              }
            }
            if (inliers / outer.length >= 0.65) {
              partialArcDominant = true;
            }
          }
        }
      }
    }
  }
  if (circleFitTight) {
    scores.circular_arc += 0.91;
  } else if (partialArcDominant) {
    scores.circular_arc += 0.86;
  } else if (hasClosed && !cand.isEnclosingFrame && features.circularity >= 0.86) {
    scores.circular_arc += 0.78;
  }

  // 6. Geometric CAD vs Organic contour
  if (
    hasClosed &&
    !cand.isEnclosingFrame &&
    !cand.textRowCluster &&
    !isRepeatedCluster &&
    !circleFitTight &&
    !partialArcDominant
  ) {
    let maxSharpCorners = 0;
    let totalVerticesDp = 0;
    for (const u of cand.units) {
      if (!u.outerPts) continue;
      const sc = toolkit.findSharpCorners(
        u.outerPts,
        35,
        true,
        Math.max(6, Math.round(4 * preprocessed.upscaleFactor)),
      );
      maxSharpCorners = Math.max(maxSharpCorners, sc.length);
      const poly = toolkit.approxPolyDp(u.outerPts, true, Math.max(0.85, 0.45 * preprocessed.upscaleFactor));
      totalVerticesDp += poly.length;
    }

    const strongStraight = features.lineCurveRatio >= 0.7;
    const moderateStraight = features.lineCurveRatio >= 0.48 && maxSharpCorners >= 3;
    if (strongStraight && (maxSharpCorners >= 3 || totalVerticesDp <= 16)) {
      scores.geometric_cad += 0.84;
    } else if (moderateStraight) {
      scores.geometric_cad += features.lineCurveRatio >= 0.56 && maxSharpCorners >= 4 ? 0.66 : 0.56;
    }

    if (features.lineCurveRatio <= 0.46 && !circleFitTight) {
      scores.organic_contour += 0.84;
    } else if (features.lineCurveRatio <= 0.68 && !circleFitTight) {
      scores.organic_contour += maxSharpCorners <= 2 ? 0.68 : 0.54;
    }
  }

  // Gentle global-mode prior so single ambiguous shapes align with global detector without overriding clear evidence
  if (globalPrior === 'cad_centerline') {
    scores.geometric_cad += 0.05;
    scores.centerline_stroke += 0.04;
  } else if (globalPrior === 'polygonal_fretwork') {
    scores.geometric_cad += 0.06;
  } else if (globalPrior === 'organic_curve') {
    scores.organic_contour += 0.06;
  }

  const ranked = (Object.entries(scores) as Array<[RegionType, number]>).sort((a, b) => b[1] - a[1]);
  const [topType, topScore] = ranked[0];
  const [runnerUpType, secondScore] = ranked[1] ?? [null, 0];
  const margin = Math.max(0, topScore - secondScore);

  const expSum = ranked.reduce((s, [, sc]) => s + Math.exp(sc * 4.5), 0);
  const rawConf = expSum > 0 ? Math.exp(topScore * 4.5) / expSum : 0.5;
  const classificationConfidence = round3(
    clamp01(Math.max(rawConf, topScore * 0.72 + Math.min(0.28, margin * 0.55))),
  );

  const finalType: RegionType =
    topScore < 0.45 || (margin < 0.07 && topType !== 'typography' && topType !== 'frame_border')
      ? 'unknown_mixed'
      : topType;

  const specialist = mapRegionTypeToSpecialist(finalType);
  const lowConfidence =
    finalType === 'unknown_mixed' || classificationConfidence < 0.65 || margin < 0.1;

  return {
    regionType: finalType,
    specialist,
    classificationConfidence,
    runnerUpType,
    marginToRunnerUp: round3(margin),
    lowConfidence,
  };
}

function attachRegionMetadata<T extends PrimitiveGeometryEntity>(
  ent: T,
  srcRef: SourceRegionRef,
  scaleMm: number,
  toolkit: RegionalSpecialistToolkit,
  confidenceOverride?: number,
): T {
  const enriched = toolkit.enrichPrimitiveEntityMetadata(ent, scaleMm) as T;
  const baseSrc = enriched.sourceRegion ?? srcRef;
  return {
    ...enriched,
    ...(confidenceOverride !== undefined ? { confidence: confidenceOverride } : {}),
    sourceRegion: {
      ...baseSrc,
      regionId: srcRef.regionId,
      regionType: srcRef.regionType,
      specialist: srcRef.specialist,
    },
  };
}

export function analyzeAndReconstructRegions(params: {
  preprocessed: CncPreprocessResult;
  globalPrior: ResolvedMode;
  scaleMm: number;
  geomScaleMm: number;
  minAreaPx2: number;
  decimals: number;
  polygonalToleranceMm: number;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  hollowStrokeDetection: boolean;
  forceRegionalMerge?: boolean;
  enablePatternEngine?: boolean;
  disabledPatternGroupIds?: string[];
  toolkit: RegionalSpecialistToolkit;
}): {
  summary: RegionalAnalysisSummary;
  reconstruction: RegionalReconstructionOutput | null;
} {
  const {
    preprocessed,
    globalPrior,
    scaleMm,
    geomScaleMm,
    minAreaPx2,
    decimals,
    polygonalToleranceMm,
    angleSnap,
    snapHoleDiameters,
    hollowStrokeDetection,
    forceRegionalMerge = false,
    enablePatternEngine = true,
    disabledPatternGroupIds = [],
    toolkit,
  } = params;
  const disabledGroupSet = new Set(disabledPatternGroupIds);

  // 1. Extract ordered containment loops across the full canvas in global pixel coordinates
  const loopsOut = toolkit.extractOrderedContainmentLoops(preprocessed, minAreaPx2, geomScaleMm);
  const loops = loopsOut.loops;
  let filteredNoiseCount = loopsOut.filteredNoiseCount;

  const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
  const depthOf = new Int32Array(loops.length);
  for (let i = 0; i < loops.length; i++) {
    const p = loops[i].parentIdx;
    if (p >= 0 && p < loops.length) {
      childrenOf[p].push(i);
      depthOf[i] = depthOf[p] + 1;
    }
  }

  // 2. Extract EDT ridge skeleton open chains for centerline / score strokes
  const skel = extractEdtRidgeSkeleton(
    preprocessed.binaryMask,
    preprocessed.edt,
    preprocessed.width,
    preprocessed.height,
  );
  const rawChains = toolkit.extractSkeletonChains(skel, preprocessed.width, preprocessed.height);
  const minSpurLenPx = Math.min(10 * preprocessed.upscaleFactor, 1.35 / Math.max(1e-5, geomScaleMm));
  const prunedChains = pruneSkeletonSpurs(rawChains, minSpurLenPx);
  const minOpenLenPx = Math.max(5.5, 3.0 * preprocessed.upscaleFactor);

  // Run hollow-outlined typography detector up front so hollow glyphs like D/O/R are never misclassified as enclosing frames
  const globalHollowInfo = hollowStrokeDetection
    ? detectHollowOutlinedStrokes(loops, geomScaleMm)
    : {
        isHollowOutlined: false,
        hollowOuterIndices: [] as number[],
        suppressedIndices: new Set<number>(),
        collapsedMidlines: new Map<number, Point[]>(),
        meanWallOffsetMm: 0,
      };
  const globalHollowOuterSet = new Set<number>(globalHollowInfo.hollowOuterIndices);

  // Identify frame-with-interior roots cleanly so interior artwork inside a border becomes independent regions
  const enclosingFrameRootSet = new Set<number>();
  const enclosingFrameHoleSet = new Set<number>();
  const promotedInteriorRoots = new Set<number>();

  for (let i = 0; i < loops.length; i++) {
    if (depthOf[i] !== 0) continue;
    if (globalHollowOuterSet.has(i)) continue;
    const fw = loops[i].maxX - loops[i].minX;
    const fh = loops[i].maxY - loops[i].minY;
    if (fw < preprocessed.width * 0.35 || fh < preprocessed.height * 0.35) continue;

    const cList = childrenOf[i];
    if (cList.length !== 1) continue;
    const c1 = cList[0];
    const voidRatio = loops[c1].area / Math.max(1e-6, loops[i].area);
    const interiorChildCount = childrenOf[c1].length;
    const hasInteriorIslands = interiorChildCount >= 1;
    // Also detect open centerline strokes strictly inside c1
    let hasInteriorOpenStroke = false;
    if (!hasInteriorIslands && voidRatio >= 0.42) {
      for (const ch of prunedChains) {
        if (ch.closed || ch.points.length < 3) continue;
        const mid = ch.points[Math.floor(ch.points.length / 2)];
        if (toolkit.pointInPolygon(mid, loops[c1].pts)) {
          hasInteriorOpenStroke = true;
          break;
        }
      }
    }
    const qualifiesAsPanelFrame =
      interiorChildCount >= 2 ||
      hasInteriorOpenStroke ||
      (hasInteriorIslands &&
        voidRatio >= 0.52 &&
        fw >= preprocessed.width * 0.5 &&
        fh >= preprocessed.height * 0.5);
    if (voidRatio >= 0.38 && qualifiesAsPanelFrame) {
      enclosingFrameRootSet.add(i);
      enclosingFrameHoleSet.add(c1);
      for (const subRoot of childrenOf[c1]) {
        promotedInteriorRoots.add(subRoot);
      }
    }
  }

  // Collect all solid outer-level candidate units + track non-frame solid polygons for open-chain filtering
  const units: CandidateUnit[] = [];
  const solidOuterPolys: Point[][] = [];
  let unitSeq = 1;

  const collectDescendantTree = (
    rootIdx: number,
    treatRootAsOuter: boolean,
  ): NonNullable<CandidateUnit['allLoops']> => {
    const collected: NonNullable<CandidateUnit['allLoops']> = [];
    const indexMap = new Map<number, number>();
    const walk = (idx: number, parentLocalIdx: number, isOuterFlag: boolean) => {
      const lp = loops[idx];
      const localIdx = collected.length;
      indexMap.set(idx, localIdx);
      collected.push({
        pts: lp.pts,
        area: lp.area,
        isOuter: isOuterFlag,
        parentLocalIdx,
        isTextRow: lp.isTextRow,
        minX: lp.minX,
        maxX: lp.maxX,
        minY: lp.minY,
        maxY: lp.maxY,
      });
      for (const child of childrenOf[idx]) {
        // Flip outer/inner cleanly by parity inside promoted subtree
        walk(child, localIdx, !isOuterFlag);
      }
    };
    walk(rootIdx, -1, treatRootAsOuter);
    return collected;
  };

  for (let i = 0; i < loops.length; i++) {
    if (enclosingFrameRootSet.has(i)) {
      const c1 = childrenOf[i][0];
      const outer = loops[i];
      const inner = loops[c1];
      const voidRatio = inner.area / Math.max(1e-6, outer.area);
      units.push({
        unitId: unitSeq++,
        kind: 'frame_border',
        outerPts: outer.pts,
        outerArea: outer.area,
        holePolys: [{ pts: inner.pts, area: inner.area }],
        allLoops: [
          {
            pts: outer.pts,
            area: outer.area,
            isOuter: true,
            parentLocalIdx: -1,
            isTextRow: false,
            minX: outer.minX,
            maxX: outer.maxX,
            minY: outer.minY,
            maxY: outer.maxY,
          },
          {
            pts: inner.pts,
            area: inner.area,
            isOuter: false,
            parentLocalIdx: 0,
            isTextRow: false,
            minX: inner.minX,
            maxX: inner.maxX,
            minY: inner.minY,
            maxY: inner.maxY,
          },
        ],
        openChains: [],
        minX: outer.minX,
        maxX: outer.maxX,
        minY: outer.minY,
        maxY: outer.maxY,
        areaPx2: Math.max(1, outer.area - inner.area),
        isEnclosingFrame: true,
        frameVoidRatio: voidRatio,
        isTextRowMember: false,
      });
      continue;
    }

    const isTopLevelSolid = depthOf[i] === 0 && !enclosingFrameRootSet.has(i);
    const isPromotedInterior = promotedInteriorRoots.has(i);
    if (!isTopLevelSolid && !isPromotedInterior) continue;

    const lp = loops[i];
    const treeLoops = collectDescendantTree(i, true);
    const holePolys = treeLoops.slice(1).map((t) => ({ pts: t.pts, area: t.area }));
    solidOuterPolys.push(lp.pts);

    units.push({
      unitId: unitSeq++,
      kind: 'closed_island',
      outerPts: lp.pts,
      outerArea: lp.area,
      holePolys,
      allLoops: treeLoops,
      openChains: [],
      minX: lp.minX,
      maxX: lp.maxX,
      minY: lp.minY,
      maxY: lp.maxY,
      areaPx2: Math.max(1, lp.area - holePolys.reduce((s, h) => s + h.area, 0)),
      isEnclosingFrame: false,
      frameVoidRatio: 0,
      isTextRowMember: lp.isTextRow,
    });
  }

  // Pre-detect text-row membership across closed islands so thin letters ('I', '1', '-') are NOT collapsed to open_stroke
  const preTextIndices = new Set<number>();
  if (units.length >= 3) {
    const tSet = detectHorizontalTextRowIndices(
      units.map((u) => ({
        minX: u.minX,
        maxX: u.maxX,
        minY: u.minY,
        maxY: u.maxY,
        isOuter: true,
      })),
      geomScaleMm,
      preprocessed.upscaleFactor,
    );
    for (const idx of tSet) preTextIndices.add(idx);
  }

  // Refine open skeleton chains once and promote thin single-stroke closed_island engraving strokes
  const refinedPrunedChains = prunedChains
    .filter((ch) => !ch.closed && ch.points.length >= 2)
    .map((ch) => {
      const refined = toolkit.refineSkeletonChainSubpixel(
        ch.points,
        false,
        preprocessed.edt,
        preprocessed.inkField,
        preprocessed.width,
        preprocessed.height,
      );
      return { pts: refined, len: toolkit.perimeter(refined, false) };
    })
    .filter((ch) => ch.len >= minOpenLenPx);

  const promotedOpenUnitIds = new Set<number>();
  const promotedOpenPolys: Point[][] = [];
  for (let ui = 0; ui < units.length; ui++) {
    const u = units[ui];
    if (u.kind !== 'closed_island' || !u.outerPts || u.holePolys.length > 0) continue;
    if (u.isTextRowMember || preTextIndices.has(ui)) continue;

    const oArea = Math.max(1, u.outerArea ?? toolkit.polygonArea(u.outerPts));
    const oPerim = toolkit.perimeter(u.outerPts, true);
    const isoRatio = (oPerim * oPerim) / (4 * Math.PI * oArea);
    if (isoRatio < 4.5) continue;

    // Verify stroke thickness via EDT inside u bbox
    const ux0 = Math.max(0, Math.floor(u.minX));
    const ux1 = Math.min(preprocessed.width - 1, Math.ceil(u.maxX));
    const uy0 = Math.max(0, Math.floor(u.minY));
    const uy1 = Math.min(preprocessed.height - 1, Math.ceil(u.maxY));
    const widths: number[] = [];
    for (let y = uy0; y <= uy1; y += 2) {
      const row = y * preprocessed.width;
      for (let x = ux0; x <= ux1; x += 2) {
        if (preprocessed.binaryMask[row + x] > 0) {
          widths.push(preprocessed.edt[row + x] * 2);
        }
      }
    }
    if (widths.length === 0) continue;
    widths.sort((a, b) => a - b);
    const medStrokePx = widths[Math.floor(widths.length * 0.5)];
    if (medStrokePx > Math.max(7.5, 4.2 * preprocessed.upscaleFactor)) continue;

    // Collect open skeleton chains residing inside this thin stroke loop
    const insideChains: Array<{ pts: Point[]; len: number }> = [];
    let insideLen = 0;
    for (const ch of refinedPrunedChains) {
      const mid = ch.pts[Math.floor(ch.pts.length / 2)];
      if (toolkit.pointInPolygon(mid, u.outerPts)) {
        insideChains.push(ch);
        insideLen += ch.len;
      }
    }
    if (insideChains.length > 0 && insideLen >= 0.34 * oPerim) {
      u.kind = 'open_stroke';
      u.openChains = mergeParallelStrokePaths(
        insideChains.map((c) => c.pts),
        Math.max(1.5, 2.0 * preprocessed.upscaleFactor),
        false,
      );
      u.outerPts = undefined;
      u.allLoops = undefined;
      promotedOpenUnitIds.add(u.unitId);
      // Remove from solidOuterPolys so its skeleton chains aren't blocked below
      if (u.holePolys.length === 0) {
        promotedOpenPolys.push(insideChains[0].pts);
      }
    }
  }

  const solidOuterBoxes = solidOuterPolys.map((sp) => ({
    pts: sp,
    ...computePolygonBounds(sp),
  }));
  const activeSolidBoxes = solidOuterBoxes.filter((sb) => {
    for (const samplePt of promotedOpenPolys) {
      const pt = samplePt[Math.floor(samplePt.length / 2)];
      if (
        pt.x >= sb.minX &&
        pt.x <= sb.maxX &&
        pt.y >= sb.minY &&
        pt.y <= sb.maxY &&
        toolkit.pointInPolygon(pt, sb.pts)
      ) {
        return false;
      }
    }
    return true;
  });

  // Keep genuine open skeleton chains outside all remaining non-frame solid polygons
  const rawOpenCenterlines: Point[][] = [];
  for (const ch of refinedPrunedChains) {
    const refined = ch.pts;
    if (
      promotedOpenUnitIds.size > 0 &&
      units.some(
        (u) =>
          promotedOpenUnitIds.has(u.unitId) &&
          u.minX <= refined[0].x + 2 &&
          u.maxX >= refined[0].x - 2 &&
          u.minY <= refined[0].y + 2 &&
          u.maxY >= refined[0].y - 2,
      )
    ) {
      continue;
    }

    const probeIndices = [
      Math.floor(refined.length * 0.25),
      Math.floor(refined.length * 0.5),
      Math.floor(refined.length * 0.75),
    ];
    let insideSolidCount = 0;
    let onFrameBorderCount = 0;
    for (const pi of probeIndices) {
      const pt = refined[Math.min(refined.length - 1, Math.max(0, pi))];
      if (
        activeSolidBoxes.some(
          (sb) =>
            pt.x >= sb.minX &&
            pt.x <= sb.maxX &&
            pt.y >= sb.minY &&
            pt.y <= sb.maxY &&
            toolkit.pointInPolygon(pt, sb.pts),
        )
      ) {
        insideSolidCount++;
      } else {
        for (const fIdx of enclosingFrameRootSet) {
          const cIdx = childrenOf[fIdx][0];
          const outerL = loops[fIdx];
          const innerL = loops[cIdx];
          if (
            pt.x >= outerL.minX &&
            pt.x <= outerL.maxX &&
            pt.y >= outerL.minY &&
            pt.y <= outerL.maxY &&
            toolkit.pointInPolygon(pt, outerL.pts) &&
            !(
              pt.x >= innerL.minX &&
              pt.x <= innerL.maxX &&
              pt.y >= innerL.minY &&
              pt.y <= innerL.maxY &&
              toolkit.pointInPolygon(pt, innerL.pts)
            )
          ) {
            onFrameBorderCount++;
            break;
          }
        }
      }
    }
    if (insideSolidCount === 0 && onFrameBorderCount === 0) {
      rawOpenCenterlines.push(refined);
    }
  }

  const mergedOpenCenterlines = mergeParallelStrokePaths(
    rawOpenCenterlines,
    Math.max(1.5, 2.0 * preprocessed.upscaleFactor),
    false,
  );

  // Cluster proximal open centerline strokes into open_stroke CandidateUnits
  if (mergedOpenCenterlines.length > 0) {
    const chBoxes = mergedOpenCenterlines.map((pts) => ({
      pts,
      ...computePolygonBounds(pts),
    }));
    const gapTolPx = Math.max(14, 10 * preprocessed.upscaleFactor);
    const visitedCh = new Array<boolean>(chBoxes.length).fill(false);

    for (let i = 0; i < chBoxes.length; i++) {
      if (visitedCh[i]) continue;
      visitedCh[i] = true;
      const cluster = [chBoxes[i]];
      const q = [i];
      while (q.length > 0) {
        const cur = chBoxes[q.pop()!];
        for (let j = 0; j < chBoxes.length; j++) {
          if (visitedCh[j]) continue;
          const cand = chBoxes[j];
          const gx = Math.max(0, Math.max(cur.minX, cand.minX) - Math.min(cur.maxX, cand.maxX));
          const gy = Math.max(0, Math.max(cur.minY, cand.minY) - Math.min(cur.maxY, cand.maxY));
          if (Math.hypot(gx, gy) <= gapTolPx) {
            visitedCh[j] = true;
            cluster.push(cand);
            q.push(j);
          }
        }
      }
      const minX = Math.min(...cluster.map((c) => c.minX));
      const maxX = Math.max(...cluster.map((c) => c.maxX));
      const minY = Math.min(...cluster.map((c) => c.minY));
      const maxY = Math.max(...cluster.map((c) => c.maxY));
      const totalLen = cluster.reduce((s, c) => s + toolkit.perimeter(c.pts, false), 0);
      units.push({
        unitId: unitSeq++,
        kind: 'open_stroke',
        holePolys: [],
        openChains: cluster.map((c) => c.pts),
        minX,
        maxX,
        minY,
        maxY,
        areaPx2: Math.max(4, totalLen * Math.max(1.5, preprocessed.upscaleFactor * 2)),
        isEnclosingFrame: false,
        frameVoidRatio: 0,
        isTextRowMember: false,
      });
    }
  }

  // Fallback if no units found
  if (units.length === 0) {
    return {
      summary: {
        enabled: true,
        usedMixedPipeline: false,
        globalPrior,
        regionCount: 0,
        distinctTypes: [],
        lowConfidenceCount: 0,
        regions: [],
        summaryLines: [],
      },
      reconstruction: null,
    };
  }

  // 3. Semantic Region Grouping (Frame, Horizontal Text Rows, Repeated Motifs, Proximal Features)
  const assignedUnitIds = new Set<number>();
  const candidates: RegionCandidate[] = [];
  let regionSeq = 1;

  // 3a. Frames first
  for (const u of units) {
    if (u.kind !== 'frame_border') continue;
    assignedUnitIds.add(u.unitId);
    candidates.push({
      regionId: regionSeq++,
      units: [u],
      minX: u.minX,
      maxX: u.maxX,
      minY: u.minY,
      maxY: u.maxY,
      isEnclosingFrame: true,
      frameVoidRatio: u.frameVoidRatio,
      textRowCluster: false,
      repeatedSimilarity: 0,
    });
  }

  // Precompute rigid shape signatures on closed_island units so Step 3b, 3c, and 3d share consistent circle/motif checks
  const allClosedUnits = units.filter(
    (u) => !assignedUnitIds.has(u.unitId) && u.kind === 'closed_island' && u.outerPts,
  );
  const sigMap = new Map<number, RigidShapeSignature>();
  for (const u of allClosedUnits) {
    const sig = computeRigidSignature(u.outerPts!, toolkit);
    if (sig) sigMap.set(u.unitId, sig);
  }

  const robustCircleRadMap = new Map<number, number>();
  const chippedCircleCandidateIds = new Set<number>();
  const isPlainCircleUnit = (u: CandidateUnit, sig: RigidShapeSignature | undefined): boolean => {
    if (!u.outerPts || u.holePolys.length > 0 || !sig) return false;
    if (sig.circularity >= 0.9) {
      const f = fitCircleTaubin(u.outerPts);
      if (f) robustCircleRadMap.set(u.unitId, f.r);
      return true;
    }
    if (sig.circularity >= 0.8) {
      const fit = fitCircleTaubin(u.outerPts);
      if (fit && fit.r >= 3 && fit.maxError <= Math.max(2.2, fit.r * 0.065)) {
        robustCircleRadMap.set(u.unitId, fit.r);
        return true;
      }
    }
    if (sig.circularity >= 0.42 && u.outerPts.length >= 12) {
      const rf = fitRobustCircleWithInliers(u.outerPts);
      if (
        rf &&
        rf.r >= 4 &&
        rf.inlierRatio >= 0.55 &&
        (rf.inlierMaxError <= Math.max(2.4, rf.r * 0.07) ||
          rf.inlierRmsError <= Math.max(1.2, rf.r * 0.032))
      ) {
        robustCircleRadMap.set(u.unitId, rf.r);
        chippedCircleCandidateIds.add(u.unitId);
        return true;
      }
    }
    return false;
  };

  // 3b. Dedicated Baseline-Aware Text Region Detection across unassigned units (closed + single-line open strokes)
  const nonFrameUnits = units.filter((u) => !assignedUnitIds.has(u.unitId));
  const frameBoxes = candidates
    .filter((c) => c.isEnclosingFrame)
    .map((c) => ({ minX: c.minX, maxX: c.maxX, minY: c.minY, maxY: c.maxY }));
  const detectedTextRes = detectTextRegionsInUnits({
    candidateUnits: nonFrameUnits,
    preprocessed,
    scaleMm,
    geomScaleMm,
    toolkit,
    frameBoxes,
  });
  for (const dt of detectedTextRes.textRegions) {
    for (const u of dt.units) {
      assignedUnitIds.add(u.unitId);
    }
    candidates.push({
      regionId: regionSeq++,
      units: dt.units,
      minX: dt.minX,
      maxX: dt.maxX,
      minY: dt.minY,
      maxY: dt.maxY,
      isEnclosingFrame: false,
      frameVoidRatio: 0,
      textRowCluster: true,
      repeatedSimilarity: 0,
      detectedText: dt,
    });
  }

  // 3c. Repeated Motif clustering on remaining non-frame, non-text closed_island units
  if (enablePatternEngine && !globalHollowInfo.isHollowOutlined) {
    const unitById = new Map<number, CandidateUnit>(units.map((u) => [u.unitId, u]));
    const multiClusters = discoverPatternClusters({
      units,
      consumedUnitIds: assignedUnitIds,
      preprocessed,
      scaleMm,
      toolkit,
    });
    for (const mc of multiClusters) {
      const grpUnits: CandidateUnit[] = [];
      for (const uid of mc.unitIds) {
        const u = unitById.get(uid);
        if (u && !assignedUnitIds.has(u.unitId)) grpUnits.push(u);
      }
      if (grpUnits.length < 3) continue;
      for (const m of grpUnits) assignedUnitIds.add(m.unitId);
      candidates.push({
        regionId: regionSeq++,
        units: grpUnits,
        minX: Math.min(...grpUnits.map((g) => g.minX)),
        maxX: Math.max(...grpUnits.map((g) => g.maxX)),
        minY: Math.min(...grpUnits.map((g) => g.minY)),
        maxY: Math.max(...grpUnits.map((g) => g.maxY)),
        isEnclosingFrame: false,
        frameVoidRatio: 0,
        textRowCluster: false,
        repeatedSimilarity: mc.similarity,
        periodicGrid: mc.periodicGrid,
      });
    }
  }

  const remainingClosed = globalHollowInfo.isHollowOutlined
    ? []
    : units.filter(
        (u) => !assignedUnitIds.has(u.unitId) && u.kind === 'closed_island' && u.outerPts,
      );

  for (let i = 0; i < remainingClosed.length; i++) {
    const uA = remainingClosed[i];
    if (assignedUnitIds.has(uA.unitId)) continue;
    const sigA = sigMap.get(uA.unitId);
    if (!sigA) continue;
    // Pure circular holes without internal rings/ornamentation belong to CircleArcEngine rather than PatternEngine
    if (isPlainCircleUnit(uA, sigA)) continue;

    const cluster: CandidateUnit[] = [uA];
    const sims: number[] = [];
    for (let j = i + 1; j < remainingClosed.length; j++) {
      const uB = remainingClosed[j];
      if (assignedUnitIds.has(uB.unitId)) continue;
      if (uA.holePolys.length !== uB.holePolys.length) continue;
      const sigB = sigMap.get(uB.unitId);
      if (!sigB) continue;
      const sRatio = sigB.charRad / Math.max(1e-3, sigA.charRad);
      if (sRatio < 0.7 || sRatio > 1.43) continue;
      if (Math.abs(sigA.circularity - sigB.circularity) > 0.2) continue;
      const match = measureRigidMotifPairSimilarity(sigA, uA.outerPts!, sigB, uB.outerPts!);
      if (match.similarity >= 0.84) {
        cluster.push(uB);
        sims.push(match.similarity);
      }
    }
    if (cluster.length >= 2) {
      for (const m of cluster) assignedUnitIds.add(m.unitId);
      const avgSim = sims.reduce((s, v) => s + v, 0) / sims.length;
      candidates.push({
        regionId: regionSeq++,
        units: cluster,
        minX: Math.min(...cluster.map((g) => g.minX)),
        maxX: Math.max(...cluster.map((g) => g.maxX)),
        minY: Math.min(...cluster.map((g) => g.minY)),
        maxY: Math.max(...cluster.map((g) => g.maxY)),
        isEnclosingFrame: false,
        frameVoidRatio: 0,
        textRowCluster: false,
        repeatedSimilarity: avgSim,
      });
    }
  }

  // 3d. Remaining units -> group plain circles sharing ~equal fitted radius into a circular bore pattern region,
  // otherwise keep distinct separated shapes as individual regions
  const leftoverUnits = units.filter((u) => !assignedUnitIds.has(u.unitId));
  const plainCircleUnits = leftoverUnits.filter((u) => {
    if (u.kind !== 'closed_island') return false;
    return isPlainCircleUnit(u, sigMap.get(u.unitId));
  });

  if (plainCircleUnits.length >= 2) {
    const usedCirc = new Set<number>();
    for (let i = 0; i < plainCircleUnits.length; i++) {
      const uA = plainCircleUnits[i];
      if (usedCirc.has(uA.unitId)) continue;
      const rA = robustCircleRadMap.get(uA.unitId) ?? sigMap.get(uA.unitId)!.charRad;
      const grp = [uA];
      for (let j = i + 1; j < plainCircleUnits.length; j++) {
        const uB = plainCircleUnits[j];
        if (usedCirc.has(uB.unitId)) continue;
        const rB = robustCircleRadMap.get(uB.unitId) ?? sigMap.get(uB.unitId)!.charRad;
        const rRatio = Math.min(rA, rB) / Math.max(1e-4, Math.max(rA, rB));
        if (rRatio >= 0.8) grp.push(uB);
      }
      if (grp.length >= 2 && grp.some((g) => !chippedCircleCandidateIds.has(g.unitId))) {
        for (const g of grp) {
          usedCirc.add(g.unitId);
          assignedUnitIds.add(g.unitId);
        }
        candidates.push({
          regionId: regionSeq++,
          units: grp,
          minX: Math.min(...grp.map((g) => g.minX)),
          maxX: Math.max(...grp.map((g) => g.maxX)),
          minY: Math.min(...grp.map((g) => g.minY)),
          maxY: Math.max(...grp.map((g) => g.maxY)),
          isEnclosingFrame: false,
          frameVoidRatio: 0,
          textRowCluster: false,
          repeatedSimilarity: 0,
        });
      }
    }
  }

  for (const u of units) {
    if (assignedUnitIds.has(u.unitId)) continue;
    assignedUnitIds.add(u.unitId);
    candidates.push({
      regionId: regionSeq++,
      units: [u],
      minX: u.minX,
      maxX: u.maxX,
      minY: u.minY,
      maxY: u.maxY,
      isEnclosingFrame: u.isEnclosingFrame,
      frameVoidRatio: u.frameVoidRatio,
      textRowCluster: false,
      repeatedSimilarity: 0,
    });
  }

  // Sort candidates spatially top-to-bottom, outer frames first, left-to-right
  candidates.sort((a, b) => {
    if (a.isEnclosingFrame !== b.isEnclosingFrame) return a.isEnclosingFrame ? -1 : 1;
    if (Math.abs(a.minY - b.minY) > 12) return a.minY - b.minY;
    return a.minX - b.minX;
  });
  candidates.forEach((c, idx) => {
    c.regionId = idx + 1;
  });

  // 4. Compute Features & Classify Every Region
  const classifiedRegions = candidates.map((cand) => {
    const features = computeRegionFeatures(cand, preprocessed, scaleMm, geomScaleMm, toolkit);
    const cls = classifyRegionCandidate(cand, features, preprocessed, globalPrior, toolkit);
    return { cand, features, cls };
  });

  const distinctTypesSet = new Set<RegionType>(classifiedRegions.map((r) => r.cls.regionType));
  const distinctSpecialists = new Set<SpecialistEngineKind>(
    classifiedRegions.map((r) => r.cls.specialist),
  );

  // Trigger multi-specialist regional reconstruction whenever >= 2 distinct specialists/types exist
  // (e.g., frame + text, frame + ornament, text + ornament, geometric + organic, repeated motifs + text, all-in-one)
  // OR when explicitly forced. Purely single-specialist CAD brackets/lattices/monochrome logos preserve legacy behavior
  // while still receiving rich regional diagnostics!
  const geomScaleRatio = geomScaleMm / Math.max(1e-6, scaleMm);
  const hasSolidOrganicOrFilled = classifiedRegions.some(
    (r) =>
      r.cls.regionType === 'organic_contour' &&
      (r.features.localDensity >= 0.36 ||
        r.features.strokeWidthEstimateMm * geomScaleRatio > 1.25),
  );
  const hasNonMechanicalSemantic =
    distinctTypesSet.has('typography') || hasSolidOrganicOrFilled;

  const hasNonTypoHollowOuter = globalHollowInfo.hollowOuterIndices.some((idx) => {
    const lp = loops[idx];
    return !classifiedRegions.some(
      (r) =>
        r.cls.regionType === 'typography' &&
        lp.minX >= r.cand.minX - 2 &&
        lp.maxX <= r.cand.maxX + 2 &&
        lp.minY >= r.cand.minY - 2 &&
        lp.maxY <= r.cand.maxY + 2,
    );
  });

  const isCohesiveHollowLogo =
    globalHollowInfo.isHollowOutlined &&
    hasNonTypoHollowOuter &&
    !distinctTypesSet.has('organic_contour') &&
    !distinctTypesSet.has('frame_border') &&
    !distinctTypesSet.has('repeated_motif') &&
    !distinctTypesSet.has('centerline_stroke');

  const hasStandalonePatternOrCircleArray =
    enablePatternEngine &&
    !(globalPrior === 'cad_centerline' && !hasNonMechanicalSemantic) &&
    !distinctTypesSet.has('frame_border') &&
    !distinctTypesSet.has('centerline_stroke') &&
    (distinctTypesSet.has('repeated_motif') ||
      classifiedRegions.some(
        (r) => r.cls.regionType === 'circular_arc' && r.cand.units.length >= 3,
      ));

  const shouldRunMixedPipeline =
    forceRegionalMerge ||
    (distinctTypesSet.has('typography') && !isCohesiveHollowLogo) ||
    (hasStandalonePatternOrCircleArray && !isCohesiveHollowLogo) ||
    (classifiedRegions.length >= 2 &&
      (distinctSpecialists.size >= 2 || distinctTypesSet.size >= 2) &&
      !(globalPrior === 'cad_centerline' && !hasNonMechanicalSemantic) &&
      !isCohesiveHollowLogo);

  if (!shouldRunMixedPipeline) {
    const diagList: RegionDiagnostic[] = classifiedRegions.map(({ cand, features, cls }) => {
      const reconConf = round3(Math.max(0.75, cls.classificationConfidence));
      const geomConf = round3(0.92);
      const overall = round3(0.4 * cls.classificationConfidence + 0.35 * reconConf + 0.25 * geomConf);
      const label = humanLabelForRegion(cls.regionType);
      return {
        regionId: cand.regionId,
        label,
        regionType: cls.regionType,
        specialist: cls.specialist,
        classificationConfidence: cls.classificationConfidence,
        reconstructionConfidence: reconConf,
        geometryConfidence: geomConf,
        overallConfidence: overall,
        lowConfidence: cls.lowConfidence,
        runnerUpType: cls.runnerUpType,
        features,
        entityCount: cand.units.length,
        formattedSummary: `REGION ${cand.regionId} → ${label} → ${cls.specialist} → confidence ${overall.toFixed(2)}`,
      };
    });
    return {
      summary: {
        enabled: true,
        usedMixedPipeline: false,
        globalPrior,
        regionCount: diagList.length,
        distinctTypes: Array.from(distinctTypesSet),
        lowConfidenceCount: diagList.filter((d) => d.lowConfidence).length,
        regions: diagList,
        summaryLines: diagList.map((d) => d.formattedSummary),
      },
      reconstruction: null,
    };
  }

  // 5. Specialist Routing & Canonical Reconstruction per Region (Global mm coordinates!)
  const mergedPrimitives: PrimitiveGeometryEntity[] = [];
  const mergedNonPrimitives: GeometryEntity[] = [];
  const mergedRelationships: GeometryRelationship[] = [];
  const rawScoreContours: ContourEntity[] = [];
  const closedCutContours: ContourEntity[] = [];
  const regionDiags: RegionDiagnostic[] = [];
  const typographyRegionDiags: TextRegionDiagnostic[] = [];
  const patternGroupDiags: PatternGroupDiagnostic[] = [];
  let hollowTextDetected = false;
  let seq = 1;
  let patSeq = 0;

  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  const epsCad = Math.max(
    polygonalToleranceMm / Math.max(1e-5, geomScaleMm),
    1.15 * preprocessed.upscaleFactor,
  );
  const maxMicroLenPx = Math.max(
    0.35 / Math.max(1e-5, geomScaleMm),
    Math.min(0.85 / Math.max(1e-5, geomScaleMm), 5.2 * preprocessed.upscaleFactor),
  );
  const minNeighborLenPx = Math.max(
    6.0 * preprocessed.upscaleFactor,
    1.5 / Math.max(1e-5, geomScaleMm),
  );

  for (const { cand, features, cls } of classifiedRegions) {
    const srcRef: SourceRegionRef = {
      xPx: features.bboxPx.x,
      yPx: features.bboxPx.y,
      wPx: features.bboxPx.w,
      hPx: features.bboxPx.h,
      xMm: features.bboxMm.x,
      yMm: features.bboxMm.y,
      wMm: features.bboxMm.w,
      hMm: features.bboxMm.h,
      regionId: cand.regionId,
      regionType: cls.regionType,
      specialist: cls.specialist,
    };

    const regionPrims: PrimitiveGeometryEntity[] = [];
    const regionNonPrims: GeometryEntity[] = [];
    const entityConfidences: number[] = [];

    const recordPrim = (ent: PrimitiveGeometryEntity, confOverride?: number) => {
      const withMeta = attachRegionMetadata(ent, srcRef, scaleMm, toolkit, confOverride);
      regionPrims.push(withMeta);
      if (withMeta.confidence !== undefined) entityConfidences.push(withMeta.confidence);
      if (
        withMeta.kind === 'contour' &&
        (withMeta.layer === 'outer_perimeter' || withMeta.layer === 'inner_pockets')
      ) {
        closedCutContours.push(withMeta);
      }
    };

    // Helper: Reconstruct a CAD/Frame polygon cleanly with ortho snapping & zero Beziers
    const emitCadPolygon = (
      pts: Point[],
      isOuter: boolean,
      layer: CncLayerName,
      isTypography = false,
      allowArcs = true,
    ) => {
      const winding: 'ccw' | 'cw' = isOuter ? 'ccw' : 'cw';
      const built = toolkit.buildPathWithArcs(
        pts,
        true,
        scaleMm,
        epsCad,
        preprocessed.upscaleFactor,
        decimals,
        angleSnap,
        winding,
        false, // Zero Beziers in CAD specialist
        geomScaleMm,
      );
      if (built.polyPoints && built.polyPoints.length >= 3) {
        const aligned = alignGlobalCollinearPolygons(
          [{ pts: built.polyPoints, closed: true }],
          geomScaleMm,
          angleSnap,
          Math.max(4.0, 2.0 * preprocessed.upscaleFactor),
        )[0];
        const deBeveled = angleSnap
          ? snapNearOrthoCorners(
              collapseOrthoCornerAntialiasing(aligned, true, geomScaleMm, preprocessed.upscaleFactor),
              true,
              preprocessed.upscaleFactor,
              4.5,
            )
          : aligned;
        const welded = snapSharpApexIntersections(
          weldCornerVertices(deBeveled, true, maxMicroLenPx, minNeighborLenPx),
          true,
          geomScaleMm,
          preprocessed.upscaleFactor,
        );
        const segs = toolkit.pointsToContourSegments(welded, scaleMm, true);
        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${cand.regionId}-cad`),
          segments: segs,
          closed: true,
          layer,
          winding,
          isTypography,
          confidence: 0.95,
        });
        if (cnt) recordPrim(cnt, 0.95);
      } else if (allowArcs && built.segments.length > 0) {
        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${cand.regionId}-cad`),
          segments: built.segments,
          closed: true,
          layer,
          winding,
          isTypography,
          confidence: 0.93,
        });
        if (cnt) recordPrim(cnt, 0.93);
      }
    };

    if (cls.specialist === 'CircleArcEngine') {
      const canRunCircleArrayPattern =
        enablePatternEngine &&
        cand.units.length >= 3 &&
        cand.units.every((u) => isPlainCircleUnit(u, sigMap.get(u.unitId)));

      if (canRunCircleArrayPattern) {
        const groupId = `pat-grp-${++patSeq}`;
        const label = `Pattern Group ${patSeq} (Circle Array)`;
        const disabledByUser = disabledGroupSet.has(groupId);
        const arrRes = reconstructCircleArrayPattern({
          groupId,
          label,
          regionId: cand.regionId,
          units: cand.units,
          preprocessed,
          scaleMm,
          snapHoleDiameters,
          disabledByUser,
          toolkit,
        });
        for (const cEnt of arrRes.entities) {
          recordPrim(cEnt, cEnt.confidence);
        }
        patternGroupDiags.push(arrRes.diagnostic);
      } else {
        for (const u of cand.units) {
          const loopsInUnit = u.allLoops ?? (u.outerPts ? [{ pts: u.outerPts, area: u.outerArea ?? 0, isOuter: true, parentLocalIdx: -1, isTextRow: false, minX: u.minX, maxX: u.maxX, minY: u.minY, maxY: u.maxY }] : []);
          for (const lp of loopsInUnit) {
            const layer: CncLayerName = lp.isOuter ? 'outer_perimeter' : 'inner_pockets';
            const robustFit =
              cand.units.length >= 2 ? fitRobustCircleWithInliers(lp.pts) : null;
            const fit = robustFit ?? fitCircleTaubin(lp.pts);
            const fitTight = robustFit
              ? robustFit.r >= 3 &&
                robustFit.inlierRatio >= 0.55 &&
                (robustFit.inlierMaxError <= Math.max(2.4, robustFit.r * 0.07) ||
                  robustFit.inlierRmsError <= Math.max(1.2, robustFit.r * 0.032))
              : Boolean(fit && fit.r >= 3 && fit.maxError <= Math.max(2.2, fit.r * 0.055));

            if (fit && fitTight) {
              let rMm = fit.r * scaleMm;
              let snappedFromMm: number | undefined;
              if (snapHoleDiameters && !lp.isOuter) {
                const snapped = snapMetricHoleDiameter(rMm, 0.15);
                if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
                rMm = snapped.radiusMm;
              }
              const conf = toolkit.circleFitConfidence(fit);
              const cEnt = createCircleEntity(
                nextId(`r${cand.regionId}-cir`),
                {
                  cx: fit.cx * scaleMm,
                  cy: fit.cy * scaleMm,
                  r: rMm,
                  layer,
                },
                {
                  confidence: conf,
                  ...(snappedFromMm
                    ? {
                        manufacturing: {
                          layer,
                          operationType: 'cut_inner',
                          kerfSide: 'inside',
                          diameterSnappedFromMm: snappedFromMm,
                        },
                      }
                    : {}),
                },
              );
              recordPrim(cEnt, conf);
            } else {
            const built = toolkit.buildPathWithArcs(
              lp.pts,
              true,
              scaleMm,
              epsCad,
              preprocessed.upscaleFactor,
              decimals,
              angleSnap,
              lp.isOuter ? 'ccw' : 'cw',
              false,
              geomScaleMm,
            );
            const cnt = toolkit.buildCanonicalContourEntity({
              id: nextId(`r${cand.regionId}-arc`),
              segments:
                built.segments.length > 0
                  ? built.segments
                  : toolkit.pointsToContourSegments(lp.pts, scaleMm, true),
              closed: true,
              layer,
              winding: lp.isOuter ? 'ccw' : 'cw',
              confidence: 0.9,
            });
            if (cnt) recordPrim(cnt, 0.9);
            }
          }
        }
      }
    } else if (cls.specialist === 'CADPrimitiveEngine') {
      for (const u of cand.units) {
        const loopsInUnit = u.allLoops ?? [];
        for (const lp of loopsInUnit) {
          const layer: CncLayerName = lp.isOuter ? 'outer_perimeter' : 'inner_pockets';
          const smoothPoly = toolkit.approxPolyDp(
            lp.pts,
            true,
            Math.max(0.8, 0.55 * preprocessed.upscaleFactor),
          );
          const sArea = toolkit.polygonArea(smoothPoly);
          const sPerim = toolkit.perimeter(smoothPoly, true);
          const circ = sPerim > 0 ? (4 * Math.PI * sArea) / (sPerim * sPerim) : 0;
          if (circ > 0.88) {
            const fit = fitCircleTaubin(lp.pts);
            if (fit && fit.r >= 4 && fit.maxError <= Math.max(1.8, fit.r * 0.04)) {
              let rMm = fit.r * scaleMm;
              let snappedFromMm: number | undefined;
              if (snapHoleDiameters && !lp.isOuter) {
                const snapped = snapMetricHoleDiameter(rMm, 0.15);
                if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
                rMm = snapped.radiusMm;
              }
              const conf = toolkit.circleFitConfidence(fit);
              recordPrim(
                createCircleEntity(
                  nextId(`r${cand.regionId}-cir`),
                  { cx: fit.cx * scaleMm, cy: fit.cy * scaleMm, r: rMm, layer },
                  {
                    confidence: conf,
                    ...(snappedFromMm
                      ? {
                          manufacturing: {
                            layer,
                            operationType: 'cut_inner',
                            kerfSide: 'inside',
                            diameterSnappedFromMm: snappedFromMm,
                          },
                        }
                      : {}),
                  },
                ),
                conf,
              );
              continue;
            }
          }
          emitCadPolygon(lp.pts, lp.isOuter, layer, false, true);
        }
      }
    } else if (cls.specialist === 'OrganicEngine') {
      for (const u of cand.units) {
        const loopsInUnit = u.allLoops ?? [];
        for (const lp of loopsInUnit) {
          const layer: CncLayerName = lp.isOuter ? 'outer_perimeter' : 'inner_pockets';
          const winding: 'ccw' | 'cw' = lp.isOuter ? 'ccw' : 'cw';
          const smoothPoly = toolkit.approxPolyDp(
            lp.pts,
            true,
            Math.max(0.65, 0.35 * preprocessed.upscaleFactor),
          );
          const sArea = toolkit.polygonArea(smoothPoly);
          const sPerim = toolkit.perimeter(smoothPoly, true);
          const circ = sPerim > 0 ? (4 * Math.PI * sArea) / (sPerim * sPerim) : 0;
          if (circ > 0.87) {
            const fit = fitCircleTaubin(lp.pts);
            if (
              fit &&
              fit.r >= 4 &&
              fit.maxError <= Math.max(2.0, fit.r * 0.055) &&
              fit.rmsError <= Math.max(0.95, fit.r * 0.025)
            ) {
              let rMm = fit.r * scaleMm;
              if (snapHoleDiameters && !lp.isOuter) {
                rMm = snapMetricHoleDiameter(rMm, 0.15).radiusMm;
              }
              const conf = toolkit.circleFitConfidence(fit);
              recordPrim(
                createCircleEntity(
                  nextId(`r${cand.regionId}-cir`),
                  { cx: fit.cx * scaleMm, cy: fit.cy * scaleMm, r: rMm, layer },
                  { confidence: conf },
                ),
                conf,
              );
              continue;
            }
          }

          if (cls.regionType === 'unknown_mixed') {
            const hybrid = toolkit.fitClosedContourHybrid(
              lp.pts,
              scaleMm,
              decimals,
              preprocessed.upscaleFactor,
              geomScaleMm,
            );
            const cnt = toolkit.buildCanonicalContourEntity({
              id: nextId(`r${cand.regionId}-hyb`),
              segments: hybrid.segments,
              closed: true,
              layer,
              winding,
              confidence: 0.72,
            });
            if (cnt) recordPrim(cnt, 0.72);
          } else {
            const org = toolkit.fitOrganicClosedLoop(
              lp.pts,
              scaleMm,
              preprocessed.upscaleFactor,
              decimals,
              angleSnap,
              winding,
              geomScaleMm,
            );
            if (org.segments.length > 0) {
              const hasBezier = org.segments.some((s) => s.kind === 'cubic_bezier');
              const conf = hasBezier ? 0.94 : 0.91;
              const cnt = toolkit.buildCanonicalContourEntity({
                id: nextId(`r${cand.regionId}-org`),
                segments: org.segments,
                closed: true,
                layer,
                winding,
                confidence: conf,
              });
              if (cnt) recordPrim(cnt, conf);
            }
          }
        }
      }
    } else if (cls.specialist === 'CenterlineEngine') {
      const allOpen: Point[][] = [];
      for (const u of cand.units) allOpen.push(...u.openChains);
      const classified = classifyDashedHiddenChains(allOpen, geomScaleMm);
      const epsOpen = Math.max(1.1, 0.7 * preprocessed.upscaleFactor);
      for (const ch of classified) {
        const built = toolkit.buildPathWithArcs(
          ch.pointsPx,
          false,
          scaleMm,
          epsOpen,
          preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          undefined,
          false,
          geomScaleMm,
        );
        const segs =
          built.polyPoints && built.polyPoints.length >= 2
            ? toolkit.pointsToContourSegments(
                angleSnap
                  ? snapNearOrthoCorners(
                      built.polyPoints,
                      false,
                      preprocessed.upscaleFactor,
                      4.0,
                    )
                  : built.polyPoints,
                scaleMm,
                false,
              )
            : built.segments;
        const cnt = toolkit.buildCanonicalContourEntity({
          id: nextId(`r${cand.regionId}-cl`),
          segments: segs,
          closed: false,
          layer: 'centerlines_score',
          dashed: ch.dashed,
          confidence: 0.91,
        });
        if (cnt) {
          const withMeta = attachRegionMetadata(cnt, srcRef, scaleMm, toolkit, 0.91) as ContourEntity;
          rawScoreContours.push(withMeta);
          entityConfidences.push(0.91);
        }
      }
    } else if (cls.specialist === 'TypographyEngine') {
      const detectedText: DetectedTextRegion = cand.detectedText ?? {
        units: cand.units,
        glyphGroups: cand.units.map((u, idx) => ({
          groupId: idx + 1,
          units: [u],
          minX: u.minX,
          maxX: u.maxX,
          minY: u.minY,
          maxY: u.maxY,
          componentCount: 1,
          estimatedSubChars: 1,
        })),
        minX: cand.minX,
        maxX: cand.maxX,
        minY: cand.minY,
        maxY: cand.maxY,
        baselineAngleDeg: 0,
        baselineSlope: 0,
        baselineInterceptPx: cand.maxY,
        baselineYInterceptMm: round3(cand.maxY * scaleMm),
        estimatedCharCount: cand.units.length,
        strokeThicknessMm: features.strokeWidthEstimateMm,
        strokeThicknessPx: Math.max(1.5, features.strokeWidthEstimateMm / Math.max(1e-5, geomScaleMm)),
        strokeVariationRatio: 1,
        medianGlyphHeightMm: round3(
          (cand.units.reduce((s, u) => s + (u.maxY - u.minY), 0) / Math.max(1, cand.units.length)) * scaleMm,
        ),
        letterSpacingMm: 0,
        wordSpacingMm: 0,
        alignment: 'baseline',
        hasCounters: features.holeCount > 0,
        counterCount: features.holeCount,
      };

      const typoRes = reconstructTextRegion({
        regionId: cand.regionId,
        detected: detectedText,
        preprocessed,
        scaleMm,
        geomScaleMm,
        decimals,
        angleSnap,
        hollowStrokeDetection,
        siblingHollowContext: globalHollowInfo.isHollowOutlined || hollowTextDetected,
        sourceRegionRef: srcRef,
        nextId,
        toolkit,
      });

      if (typoRes.hollowTextDetected) hollowTextDetected = true;
      filteredNoiseCount += typoRes.filteredNoiseCount;
      for (const e of typoRes.entities) {
        regionPrims.push(e as PrimitiveGeometryEntity);
      }
      closedCutContours.push(...typoRes.closedCutContours);
      rawScoreContours.push(...typoRes.scoreContours);
      mergedRelationships.push(...typoRes.relationships);
      entityConfidences.push(typoRes.averageConfidence);
      typographyRegionDiags.push(typoRes.diagnostic);
      if (enablePatternEngine) {
        const typoPatGroupId = `pat-grp-${++patSeq}`;
        const typoPatDiag = buildTypographyPatternDiagnostics({
          groupId: typoPatGroupId,
          label: `Pattern Group ${patSeq} (Repeated Glyphs)`,
          regionId: cand.regionId,
          entities: typoRes.entities,
          disabledByUser: disabledGroupSet.has(typoPatGroupId),
        });
        if (typoPatDiag) patternGroupDiags.push(typoPatDiag);
      }
    } else if (cls.specialist === 'PatternEngine') {
      const groupId = `pat-grp-${++patSeq}`;
      const label = `Pattern Group ${patSeq} (Repeated Motif)`;
      const disabledByUser = disabledGroupSet.has(groupId);
      const patOut = reconstructPatternRegion({
        groupId,
        label,
        regionId: cand.regionId,
        units: cand.units,
        periodicGrid: cand.periodicGrid ?? null,
        preprocessed,
        scaleMm,
        geomScaleMm,
        decimals,
        angleSnap,
        snapHoleDiameters,
        disabledByUser,
        toolkit,
      });

      for (const ent of patOut.entities) {
        if (ent.kind === 'group' || ent.kind === 'instance' || ent.parentId) {
          const taggedEnt: GeometryEntity = {
            ...ent,
            sourceRegion: {
              ...(ent.sourceRegion ?? srcRef),
              regionId: srcRef.regionId,
              regionType: srcRef.regionType,
              specialist: srcRef.specialist,
            },
          };
          regionNonPrims.push(taggedEnt);
          if (taggedEnt.confidence !== undefined) entityConfidences.push(taggedEnt.confidence);
        } else {
          recordPrim(ent, ent.confidence);
        }
      }
      mergedRelationships.push(...patOut.relationships);
      patternGroupDiags.push(patOut.pattern.diagnostic);
    }

    mergedPrimitives.push(...regionPrims);
    mergedNonPrimitives.push(...regionNonPrims);

    const entCount =
      regionPrims.length +
      regionNonPrims.filter((e) => e.kind === 'instance').length +
      (cls.specialist === 'CenterlineEngine'
        ? cand.units.reduce((s, u) => s + u.openChains.length, 0)
        : cls.specialist === 'TypographyEngine'
          ? rawScoreContours.filter((sc) => sc.sourceRegion?.regionId === cand.regionId).length
          : 0);

    const geomConf = round3(
      entityConfidences.length > 0
        ? entityConfidences.reduce((s, v) => s + v, 0) / entityConfidences.length
        : 0.85,
    );
    const reconConf = round3(
      entCount > 0
        ? clamp01(geomConf * 0.85 + (cls.lowConfidence ? 0.05 : 0.12))
        : 0.45,
    );
    const overallConf = round3(
      0.4 * cls.classificationConfidence + 0.35 * reconConf + 0.25 * geomConf,
    );
    const typoDiagForRegion = typographyRegionDiags.find((t) => t.regionId === cand.regionId);
    const label = typoDiagForRegion
      ? `text (${typoDiagForRegion.styleClass}, ${typoDiagForRegion.glyphCount} glyphs${typoDiagForRegion.counterCount > 0 ? `, ${typoDiagForRegion.counterCount} counters` : ''})`
      : humanLabelForRegion(cls.regionType);
    const lowFlag = cls.lowConfidence || overallConf < 0.65;

    regionDiags.push({
      regionId: cand.regionId,
      label,
      regionType: cls.regionType,
      specialist: cls.specialist,
      classificationConfidence: cls.classificationConfidence,
      reconstructionConfidence: reconConf,
      geometryConfidence: geomConf,
      overallConfidence: overallConf,
      lowConfidence: lowFlag,
      runnerUpType: cls.runnerUpType,
      features,
      entityCount: entCount,
      formattedSummary: `REGION ${cand.regionId} → ${label} → ${cls.specialist} → confidence ${overallConf.toFixed(2)}${lowFlag ? ' [review]' : ''}`,
    });
  }

  // Deduplicate any coincident closed contours across region boundaries (using actual entity bounds + spatial hash buckets)
  const dedupedPrimitives: PrimitiveGeometryEntity[] = [];
  const seenClosedBuckets = new Map<
    string,
    Array<{ cx: number; cy: number; w: number; h: number; layer: CncLayerName }>
  >();
  for (const ent of mergedPrimitives) {
    if (ent.kind === 'contour' || ent.kind === 'circle') {
      const b = computePrimitiveBoundsMm(ent);
      const w = b.maxX - b.minX;
      const h = b.maxY - b.minY;
      const bx = Math.round(b.cx * 2);
      const by = Math.round(b.cy * 2);
      let dup = false;
      for (let dy = -1; dy <= 1 && !dup; dy++) {
        for (let dx = -1; dx <= 1 && !dup; dx++) {
          const list = seenClosedBuckets.get(`${ent.layer}:${bx + dx}:${by + dy}`);
          if (!list) continue;
          for (const k of list) {
            if (
              Math.hypot(k.cx - b.cx, k.cy - b.cy) <= 0.12 &&
              Math.abs(k.w - w) <= 0.15 &&
              Math.abs(k.h - h) <= 0.15
            ) {
              dup = true;
              break;
            }
          }
        }
      }
      if (dup) continue;
      const key = `${ent.layer}:${bx}:${by}`;
      const bucket = seenClosedBuckets.get(key) ?? [];
      bucket.push({ cx: b.cx, cy: b.cy, w, h, layer: ent.layer });
      seenClosedBuckets.set(key, bucket);
    }
    dedupedPrimitives.push(ent);
  }

  // Deduplicate centerlines/score strokes against closed boundaries
  const dedupScore = deduplicateCenterlineEntities(closedCutContours, rawScoreContours, 0.02);
  const allEntities: GeometryEntity[] = [
    ...mergedNonPrimitives,
    ...dedupedPrimitives,
    ...dedupScore.kept,
  ];

  const summary: RegionalAnalysisSummary = {
    enabled: true,
    usedMixedPipeline: true,
    globalPrior,
    regionCount: regionDiags.length,
    distinctTypes: Array.from(distinctTypesSet),
    lowConfidenceCount: regionDiags.filter((d) => d.lowConfidence).length,
    regions: regionDiags,
    summaryLines: regionDiags.map((d) => d.formattedSummary),
    ...(typographyRegionDiags.length > 0 ? { typographyRegions: typographyRegionDiags } : {}),
    ...(patternGroupDiags.length > 0 ? { patternGroups: patternGroupDiags } : {}),
  };

  return {
    summary,
    reconstruction: {
      entities: allEntities,
      relationships: mergedRelationships,
      filteredNoiseCount,
      dedupedSegments: dedupScore.dedupedCount,
      hollowTextDetected,
      summary,
    },
  };
}
