import {
  alignGlobalCollinearPolygons,
  classifyDashedHiddenChains,
  classifyLineArtVsFill,
  collapseCornerBevels,
  collapseHollowSkeletonLoops,
  collapseLineArtDoubleWallLoops,
  collapseOrthoCornerAntialiasing,
  collapseThinDashLoops,
  detectHollowOutlinedStrokes,
  detectHorizontalTextRowIndices,
  detectPeriodicGrid,
  ensureWindingOrder,
  fitCircleTaubin,
  isMicroFeatureLoop,
  mergeCollinearSegments,
  mergeParallelStrokePaths,
  normalizeRepeatedShapes,
  pruneSkeletonSpurs,
  removeSelfIntersections,
  simplifySmallGlyphEps,
  snapCadAngles,
  snapMetricHoleDiameter,
  snapNearOrthoCorners,
  snapPeriodicGridPolygons,
  snapSharpApexIntersections,
  weldCornerVertices,
} from './cadGeometry';
import { validateCamManufacturabilityFromDocument } from './camValidator';
import {
  buildColorDistanceField,
  countDistinctForegroundColors,
  findSubpixelContours,
  quantizeDominantColors,
} from './colorQuantizer';
import {
  computeAutoMinAreaPx2,
  computeEuclideanDistanceTransform,
  extractEdtRidgeSkeleton,
  preprocessForCnc,
} from './preprocessor';
import { computeSourceQualityDiagnostic } from './sourcePipeline';
import { formatCoord } from './svgPostprocess';
import {
  applySymmetryToEntities,
  applyTileRepeatToEntities,
  buildCircularArcSegment,
  buildContourFromPoints,
  buildVectorDocument,
  CircleEntity,
  CompoundPathEntity,
  computePrimitiveBoundsMm,
  ContourEntity,
  ContourSegment,
  contourSegmentsToSvgD,
  countDocumentPrimitives,
  createCircleEntity,
  deduplicateCenterlineEntities,
  GeometryEntity,
  PrimitiveGeometryEntity,
  resolveWorldPrimitives,
  serializeVectorDocumentToSvg,
  VectorDocument,
} from './vectorDocument';
import { vectorizeTiledNative } from './tiledVectorizer';
import { analyzeAndReconstructRegions, RegionalAnalysisSummary } from './regionAnalyzer';
import {
  APEX_MAX_ANGLE_DEG,
  APEX_MERGE_DIST_MM,
  CncCircle,
  CncLayerName,
  CncPreprocessResult,
  CncVectorResult,
  ContourFilterMode,
  CORNER_ANGLE_DEG_THRESHOLD,
  DASH_ASPECT_RATIO_THRESHOLD,
  DASH_MAX_THICKNESS_MM,
  DualViewPayload,
  EngineMode,
  HOLLOW_WALL_AREA_RATIO_MIN,
  HOLLOW_WALL_MAX_OFFSET_MM,
  LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD,
  MIN_MICRO_FEATURE_MM2,
  MIN_STROKE_MM,
  Point,
  RasterBuffer,
  ResolvedMode,
  SymmetryMode,
  VectorizeOptions,
} from './types';
import type { GeometryRelationship } from './vectorDocument';

export {
  APEX_MAX_ANGLE_DEG,
  APEX_MERGE_DIST_MM,
  classifyLineArtVsFill,
  collapseHollowSkeletonLoops,
  collapseLineArtDoubleWallLoops,
  collapseOrthoCornerAntialiasing,
  collapseThinDashLoops,
  CORNER_ANGLE_DEG_THRESHOLD,
  DASH_ASPECT_RATIO_THRESHOLD,
  DASH_MAX_THICKNESS_MM,
  detectHollowOutlinedStrokes,
  detectHorizontalTextRowIndices,
  HOLLOW_WALL_AREA_RATIO_MIN,
  HOLLOW_WALL_MAX_OFFSET_MM,
  isMicroFeatureLoop,
  LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD,
  mergeParallelStrokePaths,
  MIN_MICRO_FEATURE_MM2,
  MIN_STROKE_MM,
  normalizeRepeatedShapes,
  simplifySmallGlyphEps,
  snapNearOrthoCorners,
  snapSharpApexIntersections,
};

const NEIGHBORS_8: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
];

export function polygonArea(pts: Point[]): number {
  if (pts.length < 3) return 0;
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    area += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(area) * 0.5;
}

export function perimeter(pts: Point[], closed: boolean): number {
  if (pts.length < 2) return 0;
  let total = 0;
  const limit = closed ? pts.length : pts.length - 1;
  for (let i = 0; i < limit; i++) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    total += Math.hypot(p2.x - p1.x, p2.y - p1.y);
  }
  return total;
}

function perpendicularDistance(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - a.x, pt.y - a.y);
  return Math.abs(dy * pt.x - dx * pt.y + b.x * a.y - b.y * a.x) / Math.sqrt(lenSq);
}

function pointToSegmentDist(pt: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(pt.x - a.x, pt.y - a.y);
  const t = Math.max(0, Math.min(1, ((pt.x - a.x) * dx + (pt.y - a.y) * dy) / lenSq));
  return Math.hypot(pt.x - (a.x + t * dx), pt.y - (a.y + t * dy));
}

function maxPolylineDeviation(pts: Point[], poly: Point[]): number {
  if (poly.length < 2) return Infinity;
  let maxErr = 0;
  for (let i = 0; i < pts.length; i++) {
    let best = Infinity;
    for (let j = 0; j < poly.length - 1; j++) {
      const d = pointToSegmentDist(pts[i], poly[j], poly[j + 1]);
      if (d < best) best = d;
    }
    if (best > maxErr) maxErr = best;
  }
  return maxErr;
}

export function fitCircleKasa(
  pts: Point[],
): { cx: number; cy: number; r: number; maxError: number } | null {
  const fit = fitCircleTaubin(pts);
  if (!fit) return null;
  return { cx: fit.cx, cy: fit.cy, r: fit.r, maxError: fit.maxError };
}

/**
 * Counts enclosed interior background pockets (not touching image border) to distinguish
 * multi-pocket geometric fretwork/lattices from open mechanical drawings.
 */
function countEnclosedPolygonalPockets(
  binaryMask: Uint8Array,
  width: number,
  height: number,
): { enclosedPockets: number; avgCircularity: number } {
  const total = width * height;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let enclosedPockets = 0;
  let circularitySum = 0;

  for (let start = 0; start < total; start++) {
    if (binaryMask[start] !== 0 || visited[start] === 1) continue;
    visited[start] = 1;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;
    let touchesBorder = false;
    let area = 0;
    let perimEdges = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      area++;
      const x = idx % width;
      const y = (idx - x) / width;
      if (x === 0 || x === width - 1 || y === 0 || y === height - 1) {
        touchesBorder = true;
      }
      const nbrs = [
        x > 0 ? idx - 1 : -1,
        x + 1 < width ? idx + 1 : -1,
        y > 0 ? idx - width : -1,
        y + 1 < height ? idx + width : -1,
      ];
      for (let k = 0; k < 4; k++) {
        const nIdx = nbrs[k];
        if (nIdx < 0 || binaryMask[nIdx] !== 0) {
          perimEdges++;
        } else if (visited[nIdx] === 0) {
          visited[nIdx] = 1;
          queue[qTail++] = nIdx;
        }
      }
    }

    if (!touchesBorder && area >= 80 && perimEdges > 0) {
      enclosedPockets++;
      const circ = Math.min(1, (4 * Math.PI * area) / (perimEdges * perimEdges));
      circularitySum += circ;
    }
  }

  return {
    enclosedPockets,
    avgCircularity: enclosedPockets > 0 ? circularitySum / enclosedPockets : 1,
  };
}

/**
 * Returns true if a contour loop spans virtually the entire raster canvas (>=97% both axes),
 * indicating an outer image-border artifact rather than physical part geometry.
 */
export function isCanvasBorderArtifact(
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  width: number,
  height: number,
): boolean {
  return maxX - minX >= width * 0.97 && maxY - minY >= height * 0.97;
}

/**
 * Inspects contour curvature vs. orthogonal/polygonal straightness:
 * returns true if >30% of non-trivial contours exhibit smooth continuous curvature
 * without orthogonal/45-deg straight-edge dominance.
 */
function hasOrganicCurvatureDominance(
  binaryMask: Uint8Array,
  width: number,
  height: number,
  inkField?: Float32Array,
  isoLevel = 127.5,
): boolean {
  let field = inkField;
  if (!field) {
    field = new Float32Array(binaryMask.length);
    for (let i = 0; i < binaryMask.length; i++) {
      field[i] = binaryMask[i] > 0 ? 255 : 0;
    }
  }

  const rawContours = findSubpixelContours(field, width, height, isoLevel, 0);
  const minDim = Math.max(1, Math.min(width, height));
  const minArea = Math.max(64, width * height * 0.0012);
  const epsCoarse = Math.max(1.5, minDim * 0.0042);

  const validLoops: Array<{
    pts: Point[];
    area: number;
    bboxArea: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }> = [];

  for (const pts of rawContours) {
    if (pts.length < 10) continue;
    const area = polygonArea(pts);
    if (area < minArea) continue;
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
    if (rawContours.length > 1 && isCanvasBorderArtifact(minX, maxX, minY, maxY, width, height)) {
      continue;
    }
    validLoops.push({
      pts,
      area,
      bboxArea: (maxX - minX) * (maxY - minY),
      minX,
      maxX,
      minY,
      maxY,
    });
  }

  if (validLoops.length === 0) return false;

  let smoothCurvedContours = 0;
  let inspectedContours = 0;

  for (const loop of validLoops) {
    const poly = approxPolyDp(loop.pts, true, epsCoarse);
    const polyPerim = perimeter(poly, true);
    if (polyPerim < 24) continue;
    inspectedContours++;

    // Measure orthogonal / 45-degree / straight-line dominance
    let orthoLen = 0;
    let straightEdgeLen = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i];
      const b = poly[(i + 1) % poly.length];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      const deg = ((Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + 360) % 45;
      const dist45 = Math.min(deg, 45 - deg);
      if (dist45 <= 4.0) orthoLen += len;
      if (len >= minDim * 0.08) straightEdgeLen += len;
    }
    const orthoFraction = orthoLen / Math.max(1e-4, polyPerim);
    const longStraightFraction = straightEdgeLen / Math.max(1e-4, polyPerim);

    // Measure smooth continuous curvature variance between >45° corner vertices
    const cornerWin = Math.max(5, Math.min(20, minDim * 0.015));
    const corners = findSharpCorners(loop.pts, 45, true, cornerWin);
    const anchors = corners.length >= 2 ? corners : [0, Math.floor(loop.pts.length / 2)];

    let curvedPerim = 0;
    let totalSpanPerim = 0;
    for (let s = 0; s < anchors.length; s++) {
      const aIdx = anchors[s];
      const bIdx = anchors[(s + 1) % anchors.length];
      const sub =
        bIdx <= aIdx
          ? [...loop.pts.slice(aIdx), ...loop.pts.slice(0, bIdx + 1)]
          : loop.pts.slice(aIdx, bIdx + 1);
      if (sub.length < 4) continue;
      const chord = Math.hypot(sub[sub.length - 1].x - sub[0].x, sub[sub.length - 1].y - sub[0].y);
      const spanLen = perimeter(sub, false);
      totalSpanPerim += spanLen;
      if (chord < 8) continue;

      let maxDev = 0;
      for (let k = 1; k < sub.length - 1; k++) {
        maxDev = Math.max(maxDev, perpendicularDistance(sub[k], sub[0], sub[sub.length - 1]));
      }
      if (maxDev >= Math.max(2.0, chord * 0.055)) {
        curvedPerim += spanLen;
      }
    }

    const loopPerim = perimeter(loop.pts, true);
    const circularity = loopPerim > 0 ? (4 * Math.PI * loop.area) / (loopPerim * loopPerim) : 0;
    const isCirclePrimitive = circularity >= 0.84;
    const curvedRatio = totalSpanPerim > 0 ? curvedPerim / totalSpanPerim : 0;
    // Also require poly approximation to need many vertices (>6) when curved (rules out hexagons/octagons/circles)
    if (
      !isCirclePrimitive &&
      curvedRatio >= 0.45 &&
      orthoFraction < 0.45 &&
      longStraightFraction < 0.45 &&
      poly.length >= 7
    ) {
      smoothCurvedContours++;
    }
  }

  return inspectedContours > 0 && smoothCurvedContours / inspectedContours > 0.3;
}

export function detectEngineMode(
  binaryMask: Uint8Array,
  edt: Float32Array,
  width: number,
  height: number,
  isColorImage = false,
  distinctColorCount = 1,
  inkField?: Float32Array,
  isoLevel = 127.5,
): ResolvedMode {
  const minDim = Math.max(1, Math.min(width, height));
  let fgCount = 0;
  let maxEdt = 0;
  for (let i = 0; i < binaryMask.length; i++) {
    if (binaryMask[i] > 0) {
      fgCount++;
      if (edt[i] > maxEdt) maxEdt = edt[i];
    }
  }
  if (fgCount === 0) return 'cad_centerline';

  const fgRatio = fgCount / (width * height);
  const maxEdtRatio = maxEdt / minDim;

  const ridgeVals: number[] = [];
  const filteredRidgeVals: number[] = [];
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (binaryMask[idx] === 0) continue;
      const e = edt[idx];
      const vPeak =
        (e > edt[idx - width] && e >= edt[idx + width]) ||
        (e >= edt[idx - width] && e > edt[idx + width]);
      const hPeak =
        (e > edt[idx - 1] && e >= edt[idx + 1]) ||
        (e >= edt[idx - 1] && e > edt[idx + 1]);
      if (vPeak || hPeak) {
        ridgeVals.push(e);
        if (e >= 2.2) filteredRidgeVals.push(e);
      }
    }
  }

  let samples = filteredRidgeVals.length >= 12 ? filteredRidgeVals : ridgeVals;
  if (samples.length < 12) {
    samples = [];
    for (let i = 0; i < binaryMask.length; i++) {
      if (binaryMask[i] > 0) samples.push(edt[i]);
    }
  }
  samples.sort((a, b) => a - b);

  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i];
  const mean = sum / samples.length;
  let sq = 0;
  for (let i = 0; i < samples.length; i++) {
    const d = samples[i] - mean;
    sq += d * d;
  }
  const cvW = Math.sqrt(sq / samples.length) / Math.max(1e-4, mean);
  const p25 = samples[Math.floor(samples.length * 0.25)];
  const p90 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.9))];
  const ratio90_25 = p90 / Math.max(1, p25);

  const totalPixels = width * height;
  const visited = new Uint8Array(totalPixels);
  const queue = new Int32Array(totalPixels);
  let totalComps = 0;
  let nonDashComps = 0;
  let nonRingGlyphComps = 0;
  let solidLargeComps = 0;

  for (let start = 0; start < totalPixels; start++) {
    if (binaryMask[start] === 0 || visited[start] === 1) continue;
    visited[start] = 1;
    let qHead = 0;
    let qTail = 0;
    queue[qTail++] = start;

    let minX = start % width;
    let maxX = minX;
    let minY = (start - minX) / width;
    let maxY = minY;
    let area = 0;

    while (qHead < qTail) {
      const idx = queue[qHead++];
      area++;
      const cx = idx % width;
      const cy = (idx - cx) / width;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      for (let k = 0; k < 8; k++) {
        const nx = cx + NEIGHBORS_8[k][0];
        const ny = cy + NEIGHBORS_8[k][1];
        if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
          const nIdx = ny * width + nx;
          if (binaryMask[nIdx] > 0 && visited[nIdx] === 0) {
            visited[nIdx] = 1;
            queue[qTail++] = nIdx;
          }
        }
      }
    }

    if (area < 16) continue;
    totalComps++;
    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const fill = area / Math.max(1, bw * bh);
    const isTinyDash =
      Math.min(bw, bh) <= 0.02 * minDim &&
      Math.max(bw, bh) <= 0.05 * minDim &&
      fill >= 0.7;
    const isHollowFrame = Math.max(bw, bh) >= 0.25 * minDim && fill < 0.22;
    const isSmallRing =
      bw <= 0.14 * minDim &&
      bh <= 0.14 * minDim &&
      Math.abs(bw - bh) <= 0.2 * Math.max(bw, bh) &&
      fill >= 0.28 &&
      fill <= 0.58;

    if (!isTinyDash) nonDashComps++;
    if (!isTinyDash && !isHollowFrame && (area >= 48 || Math.max(bw, bh) >= 14) && !isSmallRing) {
      nonRingGlyphComps++;
    }
    if (!isTinyDash && !isSmallRing && area >= 0.003 * totalPixels && fill >= 0.42) {
      solidLargeComps++;
    }
  }

  // Strictly reserve Graphic / Illustration Fill for multi-color artwork (>= 3 distinct non-bg colors)
  if (isColorImage && distinctColorCount >= 3) {
    return 'contour_logo';
  }

  // Classify geometric fretwork / lattice panels (single connected frame with >= 7 polygonal pockets)
  if (nonDashComps <= 2 && maxEdtRatio <= 0.0145) {
    const pocketInfo = countEnclosedPolygonalPockets(binaryMask, width, height);
    if (pocketInfo.enclosedPockets >= 7 && pocketInfo.avgCircularity < 0.85) {
      return 'polygonal_fretwork';
    }
  }

  // Monochrome / 2-tone closed-pocket artwork -> distinguish Organic Curve (>30% smooth non-ortho contours) vs Polygonal Fretwork
  if (
    maxEdtRatio > 0.0145 ||
    fgRatio > 0.135 ||
    (cvW > 0.44 && ratio90_25 > 2.4) ||
    solidLargeComps >= 2 ||
    nonRingGlyphComps >= 8 ||
    (totalComps >= 18 && nonDashComps >= 10)
  ) {
    if (hasOrganicCurvatureDominance(binaryMask, width, height, inkField, isoLevel)) {
      return 'organic_curve';
    }
    return 'polygonal_fretwork';
  }

  return 'cad_centerline';
}

export function extractSkeletonChains(
  skel: Uint8Array,
  width: number,
  height: number,
): Array<{ points: Point[]; closed: boolean }> {
  const fg = new Set<number>();
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (skel[row + x] > 0) fg.add(row + x);
    }
  }
  if (fg.size === 0) return [];

  const adj = new Map<number, Set<number>>();
  for (const key of fg) {
    const x = key % width;
    const y = (key - x) / width;
    const nbrs = new Set<number>();
    for (const [dx, dy] of NEIGHBORS_8) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx >= 0 && nx < width && ny >= 0 && ny < height) {
        const nKey = ny * width + nx;
        if (fg.has(nKey)) nbrs.add(nKey);
      }
    }
    adj.set(key, nbrs);
  }

  for (const key of fg) {
    const x = key % width;
    const y = (key - x) / width;
    const nKey = y > 0 ? (y - 1) * width + x : -1;
    const sKey = y + 1 < height ? (y + 1) * width + x : -1;
    const wKey = x > 0 ? y * width + (x - 1) : -1;
    const eKey = x + 1 < width ? y * width + (x + 1) : -1;
    const pairs: Array<[boolean, number, number]> = [
      [fg.has(nKey) && fg.has(eKey), nKey, eKey],
      [fg.has(nKey) && fg.has(wKey), nKey, wKey],
      [fg.has(sKey) && fg.has(eKey), sKey, eKey],
      [fg.has(sKey) && fg.has(wKey), sKey, wKey],
    ];
    for (const [cond, a, b] of pairs) {
      if (cond) {
        adj.get(a)?.delete(b);
        adj.get(b)?.delete(a);
      }
    }
  }

  const adjList = new Map<number, number[]>();
  for (const [k, set] of adj.entries()) {
    adjList.set(k, Array.from(set).sort((a, b) => a - b));
  }

  const visitedEdges = new Set<string>();
  const edgeKey = (a: number, b: number) => (a <= b ? `${a}:${b}` : `${b}:${a}`);
  const toPoint = (k: number): Point => {
    const x = k % width;
    return { x, y: (k - x) / width };
  };

  const chains: Array<{ points: Point[]; closed: boolean }> = [];
  const nodes: number[] = [];
  for (const [k, nbrs] of adjList.entries()) {
    if (nbrs.length !== 2) nodes.push(k);
  }

  for (const start of nodes) {
    for (const nxt of adjList.get(start) || []) {
      const ek = edgeKey(start, nxt);
      if (visitedEdges.has(ek)) continue;
      visitedEdges.add(ek);
      const chain: Point[] = [toPoint(start), toPoint(nxt)];
      let prev = start;
      let curr = nxt;
      while ((adjList.get(curr)?.length ?? 0) === 2) {
        const [n0, n1] = adjList.get(curr)!;
        const cand = n0 === prev ? n1 : n0;
        const ek2 = edgeKey(curr, cand);
        if (visitedEdges.has(ek2)) break;
        visitedEdges.add(ek2);
        chain.push(toPoint(cand));
        prev = curr;
        curr = cand;
      }
      const closed = curr === start && chain.length >= 4;
      if (closed) chain.pop();
      if (chain.length >= 3) chains.push({ points: chain, closed });
    }
  }

  for (const [start, nbrs] of adjList.entries()) {
    if (nbrs.length !== 2) continue;
    for (const nxt of nbrs) {
      const ek = edgeKey(start, nxt);
      if (visitedEdges.has(ek)) continue;
      visitedEdges.add(ek);
      const chain: Point[] = [toPoint(start), toPoint(nxt)];
      let prev = start;
      let curr = nxt;
      while (true) {
        const curNbrs = adjList.get(curr);
        if (!curNbrs || curNbrs.length !== 2) break;
        const cand = curNbrs[0] === prev ? curNbrs[1] : curNbrs[0];
        if (cand === start) {
          visitedEdges.add(edgeKey(curr, cand));
          break;
        }
        const ek2 = edgeKey(curr, cand);
        if (visitedEdges.has(ek2)) break;
        visitedEdges.add(ek2);
        chain.push(toPoint(cand));
        prev = curr;
        curr = cand;
      }
      if (chain.length >= 4) chains.push({ points: chain, closed: true });
    }
  }
  return chains;
}

function refineSkeletonChainSubpixel(
  pts: Point[],
  closed: boolean,
  edt: Float32Array,
  inkField: Float32Array,
  width: number,
  height: number,
): Point[] {
  if (pts.length < 5) return pts;
  const startIdx = closed ? 0 : 1;
  const endIdx = closed ? pts.length : pts.length - 1;
  const out = pts.map((p) => ({ x: p.x, y: p.y }));

  for (let i = startIdx; i < endIdx; i++) {
    const ix = Math.round(pts[i].x);
    const iy = Math.round(pts[i].y);
    if (ix < 1 || ix >= width - 1 || iy < 1 || iy >= height - 1) continue;
    let wSum = 0;
    let xSum = 0;
    let ySum = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const row = (iy + dy) * width;
      for (let dx = -1; dx <= 1; dx++) {
        const idx = row + (ix + dx);
        const e = edt[idx];
        if (e <= 0) continue;
        const w = e * e * (0.4 + 0.6 * (inkField[idx] / 255));
        wSum += w;
        xSum += w * (ix + dx);
        ySum += w * (iy + dy);
      }
    }
    if (wSum > 1e-6) {
      const dx = Math.max(-0.42, Math.min(0.42, xSum / wSum - ix));
      const dy = Math.max(-0.42, Math.min(0.42, ySum / wSum - iy));
      out[i].x = ix + dx;
      out[i].y = iy + dy;
    }
  }
  return out;
}

function rdpOpen(pts: Point[], epsilon: number): Point[] {
  if (pts.length <= 2) return pts;
  let maxDist = -1;
  let splitIdx = 0;
  const first = pts[0];
  const last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpendicularDistance(pts[i], first, last);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpOpen(pts.slice(0, splitIdx + 1), epsilon);
    const right = rdpOpen(pts.slice(splitIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

export function approxPolyDp(pts: Point[], closed: boolean, epsilon: number): Point[] {
  if (pts.length < 3) return pts;
  const n = pts.length;
  const cornerWin = Math.max(3.0, Math.min(9.0, perimeter(pts, closed) * 0.035));
  const corners = n >= 8 ? findSharpCorners(pts, 25, closed, cornerWin) : [];

  if (!closed) {
    if (corners.length === 0) return rdpOpen(pts, epsilon);
    const anchors = Array.from(new Set([0, ...corners, n - 1])).sort((a, b) => a - b);
    const out: Point[] = [];
    for (let i = 0; i < anchors.length - 1; i++) {
      const span = rdpOpen(pts.slice(anchors[i], anchors[i + 1] + 1), epsilon);
      out.push(...(i === 0 ? span : span.slice(1)));
    }
    return out.length >= 2 ? out : rdpOpen(pts, epsilon);
  }

  if (corners.length >= 1) {
    const anchorSet = new Set<number>(corners);
    if (anchorSet.size < 3) {
      const c0 = corners[0];
      let farIdx = (c0 + Math.floor(n / 2)) % n;
      let bestD = -1;
      for (let i = 0; i < n; i++) {
        if (anchorSet.has(i)) continue;
        const d = Math.hypot(pts[i].x - pts[c0].x, pts[i].y - pts[c0].y);
        if (d > bestD) {
          bestD = d;
          farIdx = i;
        }
      }
      anchorSet.add(farIdx);
      if (anchorSet.size < 3) {
        anchorSet.add((c0 + Math.floor(n / 3)) % n);
      }
    }
    const anchors = Array.from(anchorSet).sort((a, b) => a - b);
    if (anchors.length >= 3) {
      const combined: Point[] = [];
      for (let i = 0; i < anchors.length; i++) {
        const a = anchors[i];
        const b = anchors[(i + 1) % anchors.length];
        const slice = b > a ? pts.slice(a, b + 1) : [...pts.slice(a), ...pts.slice(0, b + 1)];
        const simplified = rdpOpen(slice, epsilon);
        combined.push(...simplified.slice(0, -1));
      }
      if (combined.length >= 3) return combined;
    }
  }

  let maxDist = -1;
  let splitA = 0;
  let splitB = Math.floor(n / 2);
  for (let i = 0; i < n; i++) {
    const opp = (i + Math.floor(n / 2)) % n;
    const d = Math.hypot(pts[opp].x - pts[i].x, pts[opp].y - pts[i].y);
    if (d > maxDist) {
      maxDist = d;
      splitA = i;
      splitB = opp;
    }
  }
  const rotated = [...pts.slice(splitA), ...pts.slice(0, splitA)];
  const bIdx = (splitB - splitA + n) % n;
  const half1 = rdpOpen(rotated.slice(0, bIdx + 1), epsilon);
  const half2 = rdpOpen([...rotated.slice(bIdx), rotated[0]], epsilon);
  const combined = [...half1.slice(0, -1), ...half2.slice(0, -1)];
  return combined.length >= 3 ? combined : pts.slice(0, 3);
}

export function snapOrthogonal45(
  pts: Point[],
  closed: boolean,
  tolDeg = 5.0,
): Point[] {
  if (pts.length < 2) return pts;
  const snapped = pts.map((p) => ({ x: p.x, y: p.y }));
  const n = snapped.length;
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const j = (i + 1) % n;
    const p0 = snapped[i];
    const p1 = snapped[j];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
    const nearest45 = Math.round(angleDeg / 45) * 45;
    if (Math.abs(angleDeg - nearest45) <= tolDeg) {
      const rad = (nearest45 * Math.PI) / 180;
      if (!(closed && j === 0)) {
        snapped[j].x = p0.x + len * Math.cos(rad);
        snapped[j].y = p0.y + len * Math.sin(rad);
      }
    }
  }
  return snapped;
}

function rotateClosedForArcs(pts: Point[]): Point[] {
  const n = pts.length;
  if (n < 8) return pts;
  const step = Math.max(3, Math.min(18, Math.floor(n / 18)));
  let sharpestIdx = 0;
  let sharpestDot = 2;
  const dots = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - step + n) % n];
    const curr = pts[i];
    const next = pts[(i + step) % n];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-4 || l2 < 1e-4) {
      dots[i] = 1;
      continue;
    }
    const dot = (v1x * v2x + v1y * v2y) / (l1 * l2);
    dots[i] = dot;
    if (dot < sharpestDot) {
      sharpestDot = dot;
      sharpestIdx = i;
    }
  }
  if (sharpestDot < 0.72) {
    return [...pts.slice(sharpestIdx), ...pts.slice(0, sharpestIdx)];
  }
  // Smooth closed loop (e.g., obround slot): pick the midpoint of the longest contiguous flat run
  let bestRunLen = 0;
  let bestMidIdx = 0;
  const threshold = 0.996;
  let curLen = 0;
  let curStart = 0;
  for (let pass = 0; pass < n * 2; pass++) {
    const idx = pass % n;
    if (dots[idx] >= threshold) {
      if (curLen === 0) curStart = pass;
      curLen++;
      if (curLen > bestRunLen && curLen <= n) {
        bestRunLen = curLen;
        bestMidIdx = (curStart + Math.floor(curLen / 2)) % n;
      }
    } else {
      curLen = 0;
    }
  }
  return [...pts.slice(bestMidIdx), ...pts.slice(0, bestMidIdx)];
}

export function isSmoothCircularArc(
  segment: Point[],
  cx: number,
  cy: number,
  r: number,
  minSweepDeg = 40,
  checkPolyGate = true,
  minRadiusPx = 12,
): boolean {
  const segLen = perimeter(segment, false);
  if (segment.length < 12 || r < minRadiusPx) return false;
  if (checkPolyGate && segLen < 24) return false;

  const p0 = segment[0];
  const p1 = segment[segment.length - 1];
  const chordLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  let maxSagitta = 0;
  for (let i = 1; i < segment.length - 1; i++) {
    const d = perpendicularDistance(segment[i], p0, p1);
    if (d > maxSagitta) maxSagitta = d;
  }
  const minSagReq = minSweepDeg >= 35 ? (r < 12 ? Math.max(1.8, r * 0.22) : 3.0) : 0.35;
  if (maxSagitta < minSagReq) return false;

  const angles: number[] = [];
  for (let i = 0; i < segment.length; i++) {
    angles.push(Math.atan2(segment[i].y - cy, segment[i].x - cx));
  }
  let totalSweep = 0;
  let posSteps = 0;
  let negSteps = 0;
  for (let i = 1; i < angles.length; i++) {
    let da = angles[i] - angles[i - 1];
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    totalSweep += da;
    if (da > 0.004) posSteps++;
    if (da < -0.004) negSteps++;
  }
  const absSweepDeg = (Math.abs(totalSweep) * 180) / Math.PI;
  if (absSweepDeg < minSweepDeg) return false;
  if (posSteps > 0 && negSteps > 0 && Math.min(posSteps, negSteps) > 3) return false;

  if (checkPolyGate) {
    const eps = Math.max(0.4, 0.008 * segLen);
    const poly = approxPolyDp(segment, false, eps);
    const polyErr = maxPolylineDeviation(segment, poly);
    if (poly.length < 4 && polyErr <= 1.2) return false;
  }

  if (segment.length >= 16) {
    const step = Math.max(4, Math.min(12, Math.floor(segment.length / 8)));
    for (let k = step; k < segment.length - step; k++) {
      const a = segment[k - step];
      const b = segment[k];
      const c = segment[k + step];
      const v1x = b.x - a.x;
      const v1y = b.y - a.y;
      const v2x = c.x - b.x;
      const v2y = c.y - b.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 > 2 && l2 > 2) {
        const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        if ((Math.acos(cosT) * 180) / Math.PI > 34) return false;
      }
    }
  }

  if (minSweepDeg >= 35) {
    if (checkPolyGate && segLen < minRadiusPx * 2.4 && absSweepDeg < 75) return false;

    if (segment.length >= 24) {
      const q1 = Math.floor(segment.length * 0.25);
      const q3 = Math.ceil(segment.length * 0.75);
      let mid50Sagitta = 0;
      for (let i = q1 + 1; i < Math.min(q3, segment.length); i++) {
        mid50Sagitta = Math.max(
          mid50Sagitta,
          perpendicularDistance(segment[i], segment[q1], segment[q3]),
        );
      }
      if (mid50Sagitta < Math.max(1.2, r * 0.015)) return false;
    }

    const midIdx = Math.floor(segment.length / 2);
    let leftBulge = 0;
    for (let i = 1; i < midIdx; i++) {
      leftBulge = Math.max(leftBulge, perpendicularDistance(segment[i], p0, segment[midIdx]));
    }
    let rightBulge = 0;
    for (let i = midIdx + 1; i < segment.length - 1; i++) {
      rightBulge = Math.max(rightBulge, perpendicularDistance(segment[i], segment[midIdx], p1));
    }
    if (
      chordLen > 4 &&
      (leftBulge < Math.max(1.0, r * 0.012) || rightBulge < Math.max(1.0, r * 0.012))
    ) {
      return false;
    }
  }
  return true;
}

export function enforceSlotArcTangency(
  inSeg: Point[] | null,
  outSeg: Point[] | null,
  pStart: Point,
  pEnd: Point,
  r: number,
  arcLen?: number,
): { pStart: Point; pEnd: Point; rTan: number } {
  if (inSeg && inSeg.length >= 2 && outSeg && outSeg.length >= 2) {
    const pIn0 = inSeg[inSeg.length - 2];
    const pIn1 = inSeg[inSeg.length - 1];
    const pOut0 = outSeg[0];
    const pOut1 = outSeg[1];
    let ux1 = pIn1.x - pIn0.x;
    let uy1 = pIn1.y - pIn0.y;
    let ux2 = pOut1.x - pOut0.x;
    let uy2 = pOut1.y - pOut0.y;
    const l1 = Math.hypot(ux1, uy1);
    const l2 = Math.hypot(ux2, uy2);
    if (l1 > 2 && l2 > 2) {
      ux1 /= l1;
      uy1 /= l1;
      ux2 /= l2;
      uy2 /= l2;
      if (ux1 * ux2 + uy1 * uy2 < -0.92) {
        const nx = -uy1;
        const ny = ux1;
        const signedGap = (pOut0.x - pIn1.x) * nx + (pOut0.y - pIn1.y) * ny;
        const wallGap = Math.abs(signedGap);
        const halfGap = wallGap * 0.5;
        const isSlotSemicircle =
          wallGap > 4 &&
          Math.abs(r - halfGap) <= wallGap * 0.35 &&
          (arcLen === undefined || arcLen <= 1.25 * Math.PI * r);
        if (isSlotSemicircle) {
          const rTan = halfGap;
          const tProj = ((pOut0.x - pIn1.x) * ux1 + (pOut0.y - pIn1.y) * uy1) * 0.5;
          const newStart: Point = { x: pIn1.x + tProj * ux1, y: pIn1.y + tProj * uy1 };
          const signN = signedGap >= 0 ? 1 : -1;
          const newEnd: Point = {
            x: newStart.x + signN * wallGap * nx,
            y: newStart.y + signN * wallGap * ny,
          };
          return { pStart: newStart, pEnd: newEnd, rTan };
        }
      }
    }
  }
  const chord = Math.hypot(pEnd.x - pStart.x, pEnd.y - pStart.y);
  return { pStart, pEnd, rTan: Math.max(r, chord * 0.5 + 1e-4) };
}

export function findSharpCorners(
  pts: Point[],
  angleThresholdDeg = 38,
  closed = true,
  windowPxOverride?: number,
): number[] {
  const n = pts.length;
  if (n < 8) return [];
  const totalPerim = perimeter(pts, closed);
  const windowPx =
    windowPxOverride ?? Math.max(3.5, Math.min(10.0, totalPerim * 0.045));
  const angles = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) continue;
    let acc = 0;
    let idxB = i;
    let steps = 0;
    while (acc < windowPx && steps < n / 3) {
      if (!closed && idxB === 0) break;
      const nxtB = (idxB - 1 + n) % n;
      acc += Math.hypot(pts[idxB].x - pts[nxtB].x, pts[idxB].y - pts[nxtB].y);
      idxB = nxtB;
      steps++;
    }

    acc = 0;
    let idxF = i;
    steps = 0;
    while (acc < windowPx && steps < n / 3) {
      if (!closed && idxF === n - 1) break;
      const nxtF = (idxF + 1) % n;
      acc += Math.hypot(pts[nxtF].x - pts[idxF].x, pts[nxtF].y - pts[idxF].y);
      idxF = nxtF;
      steps++;
    }

    const prev = pts[idxB];
    const curr = pts[i];
    const next = pts[idxF];
    const v1x = curr.x - prev.x;
    const v1y = curr.y - prev.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 > 1e-4 && l2 > 1e-4) {
      const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      angles[i] = (Math.acos(cosT) * 180) / Math.PI;
    }
  }

  const corners: number[] = [];
  const nmsPx = windowPx * 0.65;
  for (let i = 0; i < n; i++) {
    if (angles[i] <= angleThresholdDeg) continue;
    let isPeak = true;
    for (const dir of [-1, 1] as const) {
      let acc = 0;
      let j = i;
      let steps = 0;
      while (acc < nmsPx && steps < n / 3) {
        if (!closed && ((dir < 0 && j === 0) || (dir > 0 && j === n - 1))) break;
        const nj = (j + dir + n) % n;
        acc += Math.hypot(pts[nj].x - pts[j].x, pts[nj].y - pts[j].y);
        j = nj;
        steps++;
        if (j === i) break;
        if (angles[j] > angles[i] || (angles[j] === angles[i] && dir < 0)) {
          isPeak = false;
          break;
        }
      }
      if (!isPeak) break;
    }
    if (isPeak) corners.push(i);
  }
  return corners;
}

function unitVec(dx: number, dy: number): Point {
  const mag = Math.hypot(dx, dy);
  return mag < 1e-8 ? { x: 1, y: 0 } : { x: dx / mag, y: dy / mag };
}

function evalCubic(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * p1.x + 3 * mt * t2 * p2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * p1.y + 3 * mt * t2 * p2.y + t2 * t * p3.y,
  };
}

function evalCubicD1(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: 3 * mt * mt * (p1.x - p0.x) + 6 * mt * t * (p2.x - p1.x) + 3 * t * t * (p3.x - p2.x),
    y: 3 * mt * mt * (p1.y - p0.y) + 6 * mt * t * (p2.y - p1.y) + 3 * t * t * (p3.y - p2.y),
  };
}

function evalCubicD2(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const mt = 1 - t;
  return {
    x: 6 * mt * (p2.x - 2 * p1.x + p0.x) + 6 * t * (p3.x - 2 * p2.x + p1.x),
    y: 6 * mt * (p2.y - 2 * p1.y + p0.y) + 6 * t * (p3.y - 2 * p2.y + p1.y),
  };
}

function chordParams(seg: Point[]): Float64Array {
  const n = seg.length;
  const u = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    u[i] = u[i - 1] + Math.hypot(seg[i].x - seg[i - 1].x, seg[i].y - seg[i - 1].y);
  }
  const totalLen = u[n - 1];
  if (totalLen < 1e-6) {
    for (let i = 0; i < n; i++) u[i] = i / Math.max(1, n - 1);
  } else {
    for (let i = 0; i < n; i++) u[i] /= totalLen;
  }
  return u;
}

function estimateEndpointTangents(seg: Point[]): [Point, Point] {
  const n = seg.length;
  const p0 = seg[0];
  const p1 = seg[n - 1];
  const span = Math.max(1, Math.min(10, Math.floor(n / 3)));
  let dx1 = 0;
  let dy1 = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let k = 1; k <= span; k++) {
    const w = k;
    dx1 += w * (seg[k].x - p0.x);
    dy1 += w * (seg[k].y - p0.y);
    dx2 += w * (seg[n - 1 - k].x - p1.x);
    dy2 += w * (seg[n - 1 - k].y - p1.y);
  }
  return [unitVec(dx1, dy1), unitVec(dx2, dy2)];
}

function fitCubicBezierSingle(
  seg: Point[],
  tHat1: Point,
  tHat2: Point,
  u?: Float64Array,
): [Point, Point, Point, Point] {
  const p0 = seg[0];
  const p3 = seg[seg.length - 1];
  const n = seg.length;
  if (n <= 3) {
    const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y) / 3;
    return [
      p0,
      { x: p0.x + tHat1.x * chord, y: p0.y + tHat1.y * chord },
      { x: p3.x + tHat2.x * chord, y: p3.y + tHat2.y * chord },
      p3,
    ];
  }

  const params = u ?? chordParams(seg);
  let c00 = 0;
  let c01 = 0;
  let c11 = 0;
  let x0 = 0;
  let x1 = 0;
  for (let i = 0; i < n; i++) {
    const ti = params[i];
    const mt = 1 - ti;
    const b0 = mt * mt * mt;
    const b1 = 3 * mt * mt * ti;
    const b2 = 3 * mt * ti * ti;
    const b3 = ti * ti * ti;

    const a1x = tHat1.x * b1;
    const a1y = tHat1.y * b1;
    const a2x = tHat2.x * b2;
    const a2y = tHat2.y * b2;

    c00 += a1x * a1x + a1y * a1y;
    c01 += a1x * a2x + a1y * a2y;
    c11 += a2x * a2x + a2y * a2y;

    const tx = seg[i].x - (p0.x * (b0 + b1) + p3.x * (b2 + b3));
    const ty = seg[i].y - (p0.y * (b0 + b1) + p3.y * (b2 + b3));
    x0 += a1x * tx + a1y * ty;
    x1 += a2x * tx + a2y * ty;
  }

  const det = c00 * c11 - c01 * c01;
  let alpha1 = 0;
  let alpha2 = 0;
  if (Math.abs(det) > 1e-8) {
    alpha1 = (x0 * c11 - x1 * c01) / det;
    alpha2 = (c00 * x1 - c01 * x0) / det;
  }

  const chord = Math.hypot(p3.x - p0.x, p3.y - p0.y);
  const eps = 1e-6 * chord;
  if (alpha1 < eps || alpha2 < eps || alpha1 > chord * 1.4 || alpha2 > chord * 1.4) {
    const fallback = chord / 3;
    alpha1 = fallback;
    alpha2 = fallback;
  }

  let cp1 = { x: p0.x + tHat1.x * alpha1, y: p0.y + tHat1.y * alpha1 };
  let cp2 = { x: p3.x + tHat2.x * alpha2, y: p3.y + tHat2.y * alpha2 };

  // Prevent Bezier overshoot blobs on nearly flat spans by clamping lateral control bulge
  let maxSegDev = 0;
  for (let i = 1; i < n - 1; i++) {
    const d = perpendicularDistance(seg[i], p0, p3);
    if (d > maxSegDev) maxSegDev = d;
  }
  const cp1Dev = perpendicularDistance(cp1, p0, p3);
  const cp2Dev = perpendicularDistance(cp2, p0, p3);
  const devLimit = maxSegDev * 2.5 + 2.0;
  if (Math.max(cp1Dev, cp2Dev) > devLimit) {
    const s1 = cp1Dev > devLimit ? devLimit / cp1Dev : 1;
    const s2 = cp2Dev > devLimit ? devLimit / cp2Dev : 1;
    const clamped1 = Math.min(alpha1 * s1, chord * 0.65);
    const clamped2 = Math.min(alpha2 * s2, chord * 0.65);
    cp1 = { x: p0.x + tHat1.x * clamped1, y: p0.y + tHat1.y * clamped1 };
    cp2 = { x: p3.x + tHat2.x * clamped2, y: p3.y + tHat2.y * clamped2 };
  }

  return [p0, cp1, cp2, p3];
}

function reparameterizeCubic(
  seg: Point[],
  b0: Point,
  b1: Point,
  b2: Point,
  b3: Point,
  u: Float64Array,
): Float64Array {
  const out = new Float64Array(u);
  for (let i = 1; i < seg.length - 1; i++) {
    const ui = out[i];
    const q = evalCubic(b0, b1, b2, b3, ui);
    const q1 = evalCubicD1(b0, b1, b2, b3, ui);
    const q2 = evalCubicD2(b0, b1, b2, b3, ui);
    const dx = q.x - seg[i].x;
    const dy = q.y - seg[i].y;
    const num = dx * q1.x + dy * q1.y;
    const den = q1.x * q1.x + q1.y * q1.y + dx * q2.x + dy * q2.y;
    if (Math.abs(den) > 1e-8) {
      out[i] = Math.max(0, Math.min(1, ui - num / den));
    }
  }
  return out;
}

export type FittedCurveOp =
  | { kind: 'L'; p: Point }
  | { kind: 'C'; cp1: Point; cp2: Point; p: Point }
  | { kind: 'A'; r: number; largeFlag: number; sweepFlag: number; p: Point; cx?: number; cy?: number };

function pointsToContourSegments(
  ptsPx: Point[],
  scaleMm: number,
  closed: boolean,
): ContourSegment[] {
  if (ptsPx.length < 2) return [];
  const mmPts = ptsPx.map((p) => ({ x: p.x * scaleMm, y: p.y * scaleMm }));
  const segs: ContourSegment[] = [];
  for (let i = 0; i < mmPts.length - 1; i++) {
    const a = mmPts[i];
    const b = mmPts[i + 1];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) continue;
    segs.push({ kind: 'line', from: a, to: b });
  }
  if (closed && mmPts.length >= 2) {
    const last = mmPts[mmPts.length - 1];
    const first = mmPts[0];
    if (Math.hypot(first.x - last.x, first.y - last.y) >= 1e-6) {
      segs.push({ kind: 'line', from: last, to: first });
    }
  }
  return segs;
}

function fittedCurveOpsToContourSegments(
  startPtPx: Point,
  ops: FittedCurveOp[],
  scaleMm: number,
  closed: boolean,
): ContourSegment[] {
  const segs: ContourSegment[] = [];
  const startMm = { x: startPtPx.x * scaleMm, y: startPtPx.y * scaleMm };
  let curMm = { ...startMm };

  for (const op of ops) {
    const nextMm = { x: op.p.x * scaleMm, y: op.p.y * scaleMm };
    if (op.kind === 'L') {
      if (Math.hypot(nextMm.x - curMm.x, nextMm.y - curMm.y) > 1e-6) {
        segs.push({ kind: 'line', from: curMm, to: nextMm });
        curMm = nextMm;
      }
    } else if (op.kind === 'C') {
      segs.push({
        kind: 'cubic_bezier',
        from: curMm,
        cp1: { x: op.cp1.x * scaleMm, y: op.cp1.y * scaleMm },
        cp2: { x: op.cp2.x * scaleMm, y: op.cp2.y * scaleMm },
        to: nextMm,
      });
      curMm = nextMm;
    } else {
      segs.push(
        buildCircularArcSegment({
          from: curMm,
          to: nextMm,
          r: op.r * scaleMm,
          largeArc: op.largeFlag === 1,
          sweep: op.sweepFlag === 1,
          cx: op.cx !== undefined ? op.cx * scaleMm : undefined,
          cy: op.cy !== undefined ? op.cy * scaleMm : undefined,
        }),
      );
      curMm = nextMm;
    }
  }

  if (closed && segs.length > 0 && Math.hypot(startMm.x - curMm.x, startMm.y - curMm.y) > 1e-5) {
    segs.push({ kind: 'line', from: curMm, to: startMm });
  }
  return segs;
}

function circleFitConfidence(fit: { r: number; rmsError: number }): number {
  const ratio = fit.rmsError / Math.max(1, fit.r);
  return Number(Math.max(0.5, Math.min(0.995, 1 - ratio * 2)).toFixed(3));
}

function enrichPrimitiveEntityMetadata(
  ent: PrimitiveGeometryEntity,
  scaleMm: number,
): PrimitiveGeometryEntity {
  const b = computePrimitiveBoundsMm(ent);
  const safeScale = Math.max(1e-6, scaleMm);
  const wMm = Math.max(0, b.maxX - b.minX);
  const hMm = Math.max(0, b.maxY - b.minY);
  const sourceRegion = ent.sourceRegion ?? {
    xPx: Math.max(0, Math.round(b.minX / safeScale)),
    yPx: Math.max(0, Math.round(b.minY / safeScale)),
    wPx: Math.max(1, Math.round(wMm / safeScale)),
    hPx: Math.max(1, Math.round(hMm / safeScale)),
    xMm: Number(b.minX.toFixed(3)),
    yMm: Number(b.minY.toFixed(3)),
    wMm: Number(wMm.toFixed(3)),
    hMm: Number(hMm.toFixed(3)),
  };

  let confidence = ent.confidence;
  if (confidence === undefined) {
    if (ent.kind === 'circle') {
      confidence = 0.96;
    } else if (ent.kind === 'contour') {
      const hasCurves = ent.segments.some(
        (s) => s.kind === 'circular_arc' || s.kind === 'cubic_bezier' || s.kind === 'quadratic_bezier',
      );
      confidence = ent.closed ? (hasCurves ? 0.94 : 0.92) : 0.9;
    } else if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      confidence = 0.92;
    } else {
      confidence = 0.91;
    }
  }

  if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
    return {
      ...ent,
      confidence,
      sourceRegion,
      subpaths: ent.subpaths.map(
        (sp) => enrichPrimitiveEntityMetadata(sp, scaleMm) as ContourEntity,
      ),
    };
  }
  return {
    ...ent,
    confidence,
    sourceRegion,
  };
}

function buildCanonicalContourEntity(params: {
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
}): ContourEntity | null {
  if (params.segments.length === 0) return null;
  const opType =
    params.layer === 'outer_perimeter' || params.layer === 'outer_profile'
      ? 'cut_outer'
      : params.layer === 'inner_pockets' || params.layer === 'holes'
        ? 'cut_inner'
        : 'score';
  const role = params.isTypography
    ? 'typography'
    : opType === 'cut_outer'
      ? 'outer_boundary'
      : opType === 'cut_inner'
        ? 'inner_pocket'
        : params.dashed
          ? 'dash_hidden'
          : 'score';
  return {
    id: params.id,
    kind: 'contour',
    layer: params.layer,
    closed: params.closed,
    segments: params.segments,
    winding: params.winding,
    ...(params.confidence !== undefined ? { confidence: params.confidence } : {}),
    semantic: {
      role,
      ...(params.isTypography ? { isTypography: true } : {}),
      ...(params.dashed ? { dashed: true } : {}),
    },
    manufacturing: {
      layer: params.layer,
      operationType: opType,
      ...(params.fill ? { fill: params.fill } : {}),
      ...(params.stroke ? { stroke: params.stroke } : {}),
      ...(params.dashed ? { dashed: true } : {}),
      kerfSide: opType === 'cut_outer' ? 'outside' : opType === 'cut_inner' ? 'inside' : 'center',
    },
  };
}

function fitCubicSchneiderG1(
  seg: Point[],
  tHat1: Point,
  tHat2: Point,
  maxErrorPx: number,
  depth: number,
  maxDepth: number,
): FittedCurveOp[] {
  if (seg.length < 2) return [];
  if (seg.length === 2) return [{ kind: 'L', p: seg[1] }];

  let u = chordParams(seg);
  let [b0, b1, b2, b3] = fitCubicBezierSingle(seg, tHat1, tHat2, u);

  const measureDev = (c0: Point, c1: Point, c2: Point, c3: Point, params: Float64Array) => {
    let bestErr = 0;
    let bestIdx = Math.floor(seg.length / 2);
    for (let i = 1; i < seg.length - 1; i++) {
      const ep = evalCubic(c0, c1, c2, c3, params[i]);
      const err = Math.hypot(seg[i].x - ep.x, seg[i].y - ep.y);
      if (err > bestErr) {
        bestErr = err;
        bestIdx = i;
      }
    }
    return { bestErr, bestIdx };
  };

  let { bestErr: maxErr, bestIdx: splitIdx } = measureDev(b0, b1, b2, b3, u);
  if (maxErr > maxErrorPx && seg.length >= 6) {
    for (let iter = 0; iter < 4; iter++) {
      const uNext = reparameterizeCubic(seg, b0, b1, b2, b3, u);
      const [c0, c1, c2, c3] = fitCubicBezierSingle(seg, tHat1, tHat2, uNext);
      const devNext = measureDev(c0, c1, c2, c3, uNext);
      if (devNext.bestErr < maxErr) {
        u = uNext;
        b0 = c0;
        b1 = c1;
        b2 = c2;
        b3 = c3;
        maxErr = devNext.bestErr;
        splitIdx = devNext.bestIdx;
        if (maxErr <= maxErrorPx) break;
      } else {
        break;
      }
    }
  }

  if (seg.length < 5 && depth === 0 && maxErr > maxErrorPx * 2) {
    return seg.slice(1).map((p) => ({ kind: 'L' as const, p }));
  }
  if (seg.length < 5 || maxErr <= maxErrorPx || depth >= maxDepth) {
    return [{ kind: 'C', cp1: b1, cp2: b2, p: b3 }];
  }

  splitIdx = Math.max(2, Math.min(seg.length - 3, splitIdx));
  const kSpan = Math.min(6, splitIdx, seg.length - 1 - splitIdx);
  const tCenter = unitVec(
    seg[splitIdx + kSpan].x - seg[splitIdx - kSpan].x,
    seg[splitIdx + kSpan].y - seg[splitIdx - kSpan].y,
  );
  const tCenterNeg = { x: -tCenter.x, y: -tCenter.y };

  return [
    ...fitCubicSchneiderG1(seg.slice(0, splitIdx + 1), tHat1, tCenterNeg, maxErrorPx, depth + 1, maxDepth),
    ...fitCubicSchneiderG1(seg.slice(splitIdx), tCenter, tHat2, maxErrorPx, depth + 1, maxDepth),
  ];
}

export function fitContourSegment(
  seg: Point[],
  maxErrorPx = 0.65,
  depth = 0,
  maxDepth = 6,
  overrideTangents?: [Point, Point],
): FittedCurveOp[] {
  if (seg.length < 2) return [];
  const p0 = seg[0];
  const p1 = seg[seg.length - 1];
  const chord = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  let maxLineErr = 0;
  for (let i = 1; i < seg.length - 1; i++) {
    maxLineErr = Math.max(maxLineErr, perpendicularDistance(seg[i], p0, p1));
  }
  if (
    seg.length <= 2 ||
    maxLineErr <= Math.max(0.35, Math.min(0.55, maxErrorPx * 0.3)) ||
    (chord >= 8 && maxLineErr <= 0.55)
  ) {
    return [{ kind: 'L', p: p1 }];
  }

  const cleanSeg = seg.length > 10 ? rdpOpen(seg, Math.min(0.22, maxErrorPx * 0.3)) : seg;
  const workSeg = cleanSeg.length >= 4 ? cleanSeg : seg;

  const [tHat1, tHat2] = overrideTangents ?? estimateEndpointTangents(workSeg);
  return fitCubicSchneiderG1(workSeg, tHat1, tHat2, maxErrorPx, depth, maxDepth);
}

/**
 * Fits a non-arc CAD centerline span: strongly favors crisp L segments with collinear
 * merging (< 2.0°) and CAD multi-angle snapping (±1.5°) on straight edges, emitting C Beziers
 * strictly when true smooth curvature deviates beyond tolerance.
 */
function fitCadNonArcSpan(
  seg: Point[],
  closed: boolean,
  epsilonPx: number,
  upscaleFactor: number,
  angleSnap: boolean,
  desiredWinding?: 'ccw' | 'cw',
  scaleMm = 0.1,
): { ops: FittedCurveOp[]; startPt: Point } {
  if (seg.length < 2) return { ops: [], startPt: seg[0] ?? { x: 0, y: 0 } };

  const straightTol = Math.max(2.6, 1.05 * upscaleFactor);
  const bezierErrPx = Math.max(0.7, 0.3 * upscaleFactor);
  const cadCornerWin = Math.max(4, Math.min(22, 4.5 * upscaleFactor));
  const corners = findSharpCorners(seg, 26, closed, cadCornerWin);

  let dpPoly = approxPolyDp(seg, closed, epsilonPx);
  dpPoly = mergeCollinearSegments(dpPoly, closed, 3.0, Math.max(1.6, 0.7 * upscaleFactor));
  dpPoly = collapseCornerBevels(
    dpPoly,
    closed,
    Math.max(4.0, 2.5 * upscaleFactor),
    Math.max(8.0, 5.0 * upscaleFactor),
  );
  if (angleSnap) {
    dpPoly = collapseOrthoCornerAntialiasing(dpPoly, closed, scaleMm, upscaleFactor);
    dpPoly = snapNearOrthoCorners(dpPoly, closed, upscaleFactor, 4.5);
  }
  if (closed) {
    dpPoly = removeSelfIntersections(dpPoly);
    if (desiredWinding) dpPoly = ensureWindingOrder(dpPoly, desiredWinding);
  }

  const dpVertCount = dpPoly.length;
  if (dpVertCount >= 2 && dpVertCount <= Math.max(24, Math.round(seg.length * 0.25))) {
    let snappedPoly = angleSnap
      ? snapCadAngles(snapOrthogonal45(dpPoly, closed), closed, 1.5, upscaleFactor)
      : dpPoly;
    if (angleSnap) {
      snappedPoly = collapseOrthoCornerAntialiasing(snappedPoly, closed, scaleMm, upscaleFactor);
      snappedPoly = snapNearOrthoCorners(snappedPoly, closed, upscaleFactor, 4.5);
    }
    const polyClosed =
      closed && snappedPoly.length >= 3 ? [...snappedPoly, snappedPoly[0]] : snappedPoly;
    const polyErr = maxPolylineDeviation(seg, polyClosed);
    let minTurn = 180;
    let maxTurn = 0;
    const vCount = snappedPoly.length;
    const limit = closed ? vCount : vCount - 1;
    for (let k = closed ? 0 : 1; k < limit; k++) {
      const pa = snappedPoly[(k - 1 + vCount) % vCount];
      const pb = snappedPoly[k];
      const pc = snappedPoly[(k + 1) % vCount];
      const v1x = pb.x - pa.x;
      const v1y = pb.y - pa.y;
      const v2x = pc.x - pb.x;
      const v2y = pc.y - pb.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 > 1e-4 && l2 > 1e-4) {
        const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        const turn = (Math.acos(cosT) * 180) / Math.PI;
        if (turn < minTurn) minTurn = turn;
        if (turn > maxTurn) maxTurn = turn;
      }
    }
    const isMechanicalPolygon =
      dpVertCount <= 2 ||
      (corners.length >= 2 &&
        dpVertCount <= corners.length + (closed ? 2 : 3) &&
        maxTurn >= 30 &&
        minTurn >= 24) ||
      (closed &&
        dpVertCount >= 3 &&
        dpVertCount <= 12 &&
        polyErr <= Math.max(2.6, 1.15 * upscaleFactor) &&
        maxTurn >= 45 &&
        minTurn >= 28);
    if (polyErr <= Math.max(4.4, 1.45 * upscaleFactor) && isMechanicalPolygon) {
      const welded = weldCornerVertices(
        snappedPoly,
        closed,
        Math.max(4.0, 3.6 * upscaleFactor),
        Math.max(6.0 * upscaleFactor, 12.0),
      );
      return {
        startPt: welded[0],
        ops: welded.slice(1).map((p) => ({ kind: 'L' as const, p })),
      };
    }
  }

  const cornersArr = closed ? corners : [0, ...corners, seg.length - 1];
  const dedupCorners = Array.from(new Set(cornersArr)).sort((a, b) => a - b);

  // Guard against thin elongated straight bars/rectangles fitting 8 noisy C Beziers when cadCornerWin spans their thickness
  if (closed && dedupCorners.length <= 2 && dpPoly.length >= 3 && dpPoly.length <= 10) {
    const closedDp = [...dpPoly, dpPoly[0]];
    const dpErr = maxPolylineDeviation(seg, closedDp);
    let minEdge = Infinity;
    let maxEdge = 0;
    let bestUx = 1;
    let bestUy = 0;
    for (let k = 0; k < dpPoly.length; k++) {
      const a = dpPoly[k];
      const b = dpPoly[(k + 1) % dpPoly.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < minEdge) minEdge = len;
      if (len > maxEdge) {
        maxEdge = len;
        if (len > 1e-5) {
          bestUx = dx / len;
          bestUy = dy / len;
        }
      }
    }
    let minAlong = Infinity;
    let maxAlong = -Infinity;
    let minPerp = Infinity;
    let maxPerp = -Infinity;
    for (const p of dpPoly) {
      const along = p.x * bestUx + p.y * bestUy;
      const perp = -p.x * bestUy + p.y * bestUx;
      if (along < minAlong) minAlong = along;
      if (along > maxAlong) maxAlong = along;
      if (perp < minPerp) minPerp = perp;
      if (perp > maxPerp) maxPerp = perp;
    }
    const alongSpan = maxAlong - minAlong;
    const perpSpan = maxPerp - minPerp;
    const edgeAspect = maxEdge / Math.max(1e-4, minEdge);
    const barAspect = alongSpan / Math.max(1e-4, perpSpan);
    const isSmallStraightBar =
      (dedupCorners.length === 0 && dpErr <= Math.max(2.0, 0.95 * upscaleFactor) && (dpPoly.length <= 4 || edgeAspect >= 3.0)) ||
      (barAspect >= 6.0 && perpSpan <= Math.max(18.0, 14.0 * upscaleFactor) && dpErr <= Math.max(2.6, 1.3 * upscaleFactor));
    if (isSmallStraightBar) {
      let snapped = angleSnap
        ? snapNearOrthoCorners(
            collapseOrthoCornerAntialiasing(
              snapCadAngles(snapOrthogonal45(dpPoly, true), true, 1.5, upscaleFactor),
              true,
              scaleMm,
              upscaleFactor,
            ),
            true,
            upscaleFactor,
            4.5,
          )
        : dpPoly;
      snapped = mergeCollinearSegments(snapped, true, 2.0, Math.max(0.85, 0.35 * upscaleFactor));
      return {
        startPt: snapped[0],
        ops: snapped.slice(1).map((p) => ({ kind: 'L' as const, p })),
      };
    }
  }

  if (closed && dedupCorners.length === 0) {
    const ordered = desiredWinding ? ensureWindingOrder(seg, desiredWinding) : seg;
    const n = ordered.length;
    const half = Math.floor(n / 2);
    const kSpan = Math.max(1, Math.min(4, Math.floor(n / 12)));
    const t0 = unitVec(ordered[kSpan].x - ordered[n - kSpan].x, ordered[kSpan].y - ordered[n - kSpan].y);
    const tHalf = unitVec(
      ordered[(half + kSpan) % n].x - ordered[(half - kSpan + n) % n].x,
      ordered[(half + kSpan) % n].y - ordered[(half - kSpan + n) % n].y,
    );
    const h1 = ordered.slice(0, half + 1);
    const h2 = [...ordered.slice(half), ordered[0]];
    return {
      startPt: ordered[0],
      ops: [
        ...fitContourSegment(h1, bezierErrPx, 0, 6, [t0, { x: -tHalf.x, y: -tHalf.y }]),
        ...fitContourSegment(h2, bezierErrPx, 0, 6, [tHalf, { x: -t0.x, y: -t0.y }]),
      ],
    };
  }

  const spanCount = closed ? dedupCorners.length : dedupCorners.length - 1;
  let allSpansStraight = true;
  for (let s = 0; s < spanCount; s++) {
    const a = dedupCorners[s];
    const b = dedupCorners[(s + 1) % dedupCorners.length];
    const sub = closed && b <= a ? [...seg.slice(a), ...seg.slice(0, b + 1)] : seg.slice(a, b + 1);
    if (sub.length > 2) {
      let maxD = 0;
      for (let i = 1; i < sub.length - 1; i++) {
        maxD = Math.max(maxD, perpendicularDistance(sub[i], sub[0], sub[sub.length - 1]));
      }
      if (maxD > straightTol) {
        allSpansStraight = false;
        break;
      }
    }
  }

  if (allSpansStraight && dpPoly.length >= 2) {
    let snapped = angleSnap
      ? snapCadAngles(snapOrthogonal45(dpPoly, closed), closed, 1.5, upscaleFactor)
      : dpPoly;
    if (angleSnap) {
      snapped = collapseOrthoCornerAntialiasing(snapped, closed, scaleMm, upscaleFactor);
      snapped = snapNearOrthoCorners(snapped, closed, upscaleFactor, 4.5);
      snapped = mergeCollinearSegments(snapped, closed, 2.0, Math.max(0.85, 0.35 * upscaleFactor));
    }
    return {
      startPt: snapped[0],
      ops: snapped.slice(1).map((p) => ({ kind: 'L' as const, p })),
    };
  }

  const ops: FittedCurveOp[] = [];
  const startPt = seg[dedupCorners[0]];
  for (let s = 0; s < spanCount; s++) {
    const a = dedupCorners[s];
    const b = dedupCorners[(s + 1) % dedupCorners.length];
    const sub = closed && b <= a ? [...seg.slice(a), ...seg.slice(0, b + 1)] : seg.slice(a, b + 1);
    if (sub.length < 2) continue;

    let maxD = 0;
    for (let i = 1; i < sub.length - 1; i++) {
      maxD = Math.max(maxD, perpendicularDistance(sub[i], sub[0], sub[sub.length - 1]));
    }
    if (maxD <= straightTol) {
      ops.push({ kind: 'L', p: sub[sub.length - 1] });
    } else {
      ops.push(...fitContourSegment(sub, bezierErrPx, 0, 6));
    }
  }

  return { startPt, ops };
}

function fitOpenArcBetweenCorners(
  pts: Point[],
  startIdx: number,
  endIdx: number,
  minRadiusPx: number,
  maxErrPx: number,
  upscaleFactor: number,
): { startIdx: number; endIdx: number; cx: number; cy: number; r: number; totalSweep: number } | null {
  const spanCount = endIdx - startIdx + 1;
  if (spanCount < 5) return null;
  const maxTrim = Math.min(3, Math.floor((endIdx - startIdx) * 0.08));

  const smallSlotMinRadiusPx = Math.max(5.5, 2.5 * upscaleFactor);
  for (let trim = 0; trim <= maxTrim; trim++) {
    const s = startIdx + trim;
    const e = endIdx - trim;
    if (e - s + 1 < 5) break;
    const sub = pts.slice(s, e + 1);
    const fit = fitCircleTaubin(sub);
    if (!fit || fit.r < Math.min(minRadiusPx, smallSlotMinRadiusPx) || fit.maxError > maxErrPx) continue;

    let totalSweep = 0;
    let posSteps = 0;
    let negSteps = 0;
    let prevAng = Math.atan2(sub[0].y - fit.cy, sub[0].x - fit.cx);
    for (let k = 1; k < sub.length; k++) {
      const ang = Math.atan2(sub[k].y - fit.cy, sub[k].x - fit.cx);
      let da = ang - prevAng;
      while (da > Math.PI) da -= 2 * Math.PI;
      while (da < -Math.PI) da += 2 * Math.PI;
      totalSweep += da;
      if (da > 0.004) posSteps++;
      if (da < -0.004) negSteps++;
      prevAng = ang;
    }

    const absSweepDeg = (Math.abs(totalSweep) * 180) / Math.PI;
    if (absSweepDeg < 25) continue;
    if (posSteps > 0 && negSteps > 0 && Math.min(posSteps, negSteps) > Math.max(1, Math.floor(sub.length * 0.12))) {
      continue;
    }

    let maxSagitta = 0;
    const p0 = sub[0];
    const p1 = sub[sub.length - 1];
    for (let k = 1; k < sub.length - 1; k++) {
      const d = perpendicularDistance(sub[k], p0, p1);
      if (d > maxSagitta) maxSagitta = d;
    }
    const minSag = absSweepDeg >= 180 ? 0.8 : Math.max(0.8, fit.r * 0.01);
    if (absSweepDeg < 180 && maxSagitta < minSag) continue;

    if (fit.r < minRadiusPx) {
      if (absSweepDeg < 115 || maxSagitta < Math.max(1.8, fit.r * 0.22) || fit.maxError > Math.max(0.95, 0.55 * upscaleFactor)) {
        continue;
      }
    }

    // Guard against misclassifying a straight line or sharp 2-edge chamfer bevel as a wide-radius arc
    const poly = approxPolyDp(sub, false, Math.max(0.4, 0.008 * perimeter(sub, false)));
    const polyErr = maxPolylineDeviation(sub, poly);
    if (absSweepDeg < 120 && polyErr <= Math.max(1.0, 0.5 * upscaleFactor)) continue;
    if (absSweepDeg < 65 && poly.length <= 3 && polyErr <= Math.max(1.25, 0.65 * upscaleFactor)) continue;

    return {
      startIdx: s,
      endIdx: e,
      cx: fit.cx,
      cy: fit.cy,
      r: fit.r,
      totalSweep,
    };
  }
  return null;
}

function snapEndpointToCircle(
  pt: Point,
  dirSeg: Point[] | null,
  fromEnd: boolean,
  cx: number,
  cy: number,
  r: number,
  maxDistPx: number,
): Point {
  if (dirSeg && dirSeg.length >= 2) {
    const pA = fromEnd ? dirSeg[dirSeg.length - 2] : dirSeg[1];
    const pB = fromEnd ? dirSeg[dirSeg.length - 1] : dirSeg[0];
    const dx = pB.x - pA.x;
    const dy = pB.y - pA.y;
    const len = Math.hypot(dx, dy);
    if (len > 1e-4) {
      const ux = dx / len;
      const uy = dy / len;
      const fx = pB.x - cx;
      const fy = pB.y - cy;
      const b = 2 * (fx * ux + fy * uy);
      const c = fx * fx + fy * fy - r * r;
      const disc = b * b - 4 * c;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        const t1 = (-b - sq) * 0.5;
        const t2 = (-b + sq) * 0.5;
        const tBest = Math.abs(t1) <= Math.abs(t2) ? t1 : t2;
        if (Math.abs(tBest) <= maxDistPx) {
          return { x: pB.x + tBest * ux, y: pB.y + tBest * uy };
        }
      }
    }
  }
  const d = Math.hypot(pt.x - cx, pt.y - cy);
  if (d > 1e-5 && Math.abs(d - r) <= maxDistPx) {
    return {
      x: cx + ((pt.x - cx) / d) * r,
      y: cy + ((pt.y - cy) / d) * r,
    };
  }
  return pt;
}

function buildPathWithArcs(
  rawPts: Point[],
  closed: boolean,
  scaleMm: number,
  epsilonPx: number,
  upscaleFactor = 1,
  decimals = 3,
  angleSnap = true,
  desiredWinding?: 'ccw' | 'cw',
  allowBeziers = true,
  geomScaleMm = scaleMm,
): {
  d: string;
  segments: ContourSegment[];
  closed: boolean;
  arcCount: number;
  bezierCount: number;
  lineCount: number;
  polyPoints?: Point[];
} {
  const orientedRaw = closed && desiredWinding ? ensureWindingOrder(rawPts, desiredWinding) : rawPts;
  const sharpCornerWin = Math.max(4, Math.min(18, 4.0 * upscaleFactor));
  const rawSharpCorners =
    orientedRaw.length >= 8 ? findSharpCorners(orientedRaw, 35, closed, sharpCornerWin) : [];

  let ptsWork: Point[];
  let cornerBounds: number[] = [];
  if (closed && rawSharpCorners.length >= 1) {
    const c0 = rawSharpCorners[0];
    const rot = [...orientedRaw.slice(c0), ...orientedRaw.slice(0, c0)];
    ptsWork = [...rot, rot[0]];
    const origN = orientedRaw.length;
    cornerBounds = [
      ...rawSharpCorners.map((c) => (c - c0 + origN) % origN).sort((a, b) => a - b),
      origN,
    ];
  } else {
    ptsWork = closed ? rotateClosedForArcs(orientedRaw) : orientedRaw;
    if (closed && ptsWork.length >= 3) {
      ptsWork = [...ptsWork, ptsWork[0]];
    }
    if (!closed && rawSharpCorners.length > 0) {
      cornerBounds = Array.from(new Set([0, ...rawSharpCorners, ptsWork.length - 1])).sort(
        (a, b) => a - b,
      );
    }
  }

  const n = ptsWork.length;
  if (n < 2) return { d: '', segments: [], closed, arcCount: 0, bezierCount: 0, lineCount: 0 };

  const minRadiusPx = Math.max(12, 5 * upscaleFactor);
  const smallSlotRadiusPx = Math.max(5.5, 2.5 * upscaleFactor);
  const cornerArcErrPx = Math.min(
    2.8 * upscaleFactor,
    Math.max(0.95 * upscaleFactor, 0.08 / Math.max(1e-5, geomScaleMm)),
  );
  const arcSpans: Array<{
    startIdx: number;
    endIdx: number;
    cx: number;
    cy: number;
    r: number;
    totalSweep?: number;
  }> = [];

  if (cornerBounds.length >= 2) {
    for (let cb = 0; cb < cornerBounds.length - 1; cb++) {
      const a = cornerBounds[cb];
      const b = cornerBounds[cb + 1];
      const arcHit = fitOpenArcBetweenCorners(
        ptsWork,
        a,
        b,
        minRadiusPx,
        cornerArcErrPx,
        upscaleFactor,
      );
      if (arcHit) {
        arcSpans.push(arcHit);
      }
    }
  }

  if (arcSpans.length === 0) {
    const baseSeed = Math.max(16, Math.round(10 * upscaleFactor));
    const seedSpans = [baseSeed * 3, baseSeed * 2, baseSeed];
    let i = 0;
    while (i < n - 12) {
      const probeEnd = Math.min(n - 1, i + baseSeed);
      const pA = ptsWork[i];
      const pB = ptsWork[probeEnd];
      let probeSagitta = 0;
      for (let k = i + 1; k < probeEnd; k++) {
        probeSagitta = Math.max(probeSagitta, perpendicularDistance(ptsWork[k], pA, pB));
      }

      if (probeSagitta < 0.45 && i + baseSeed * 2 < n) {
        const pC = ptsWork[i + baseSeed * 2];
        let wideSagitta = 0;
        for (let k = i + 1; k < i + baseSeed * 2; k += 2) {
          wideSagitta = Math.max(wideSagitta, perpendicularDistance(ptsWork[k], pA, pC));
        }
        if (wideSagitta < 0.7) {
          i += baseSeed;
          continue;
        }
      }

      let wideEnd = Math.min(n, i + baseSeed);
      let initFit: { cx: number; cy: number; r: number; maxError: number } | null = null;
      for (const spanLen of seedSpans) {
        if (i + spanLen > n && spanLen > baseSeed) continue;
        const candEnd = Math.min(n, i + spanLen);
        const segCand = ptsWork.slice(i, candEnd);
        if (segCand.length < 12) continue;
        const fit = fitCircleTaubin(segCand);
        if (
          fit !== null &&
          fit.r >= smallSlotRadiusPx &&
          fit.maxError <= Math.min(2.2, Math.max(1.3, fit.r * 0.03)) &&
          (probeSagitta >= 0.45 || segCand.length >= 20) &&
          isSmoothCircularArc(segCand, fit.cx, fit.cy, fit.r, 5, false, smallSlotRadiusPx)
        ) {
          wideEnd = candEnd;
          initFit = fit;
          break;
        }
      }

      if (!initFit) {
        i += probeSagitta < 0.45 ? 8 : 3;
        continue;
      }

      let bestStart = i;
      let bestEnd = wideEnd;
      let bestFit = initFit;
      const expandArcFrom = (startAt: number, initialEnd: number, initialFit: typeof initFit) => {
        let curEnd = initialEnd;
        let curFit = initialFit;
        let stepEnd = curEnd + 12;
        while (stepEnd <= n) {
          const seg = ptsWork.slice(startAt, stepEnd);
          const fit = fitCircleTaubin(seg);
          if (
            fit &&
            fit.r >= smallSlotRadiusPx &&
            fit.maxError <= Math.min(3.5, Math.max(2.0, fit.r * 0.025)) &&
            isSmoothCircularArc(seg, fit.cx, fit.cy, fit.r, 5, false, smallSlotRadiusPx)
          ) {
            curEnd = stepEnd;
            curFit = fit;
            if (stepEnd === n) break;
            stepEnd = Math.min(n, stepEnd + 12);
          } else {
            break;
          }
        }
        while (curEnd < n) {
          const seg = ptsWork.slice(startAt, curEnd + 1);
          const fit = fitCircleTaubin(seg);
          if (
            fit &&
            fit.r >= smallSlotRadiusPx &&
            fit.maxError <= Math.min(3.5, Math.max(2.0, fit.r * 0.025)) &&
            isSmoothCircularArc(seg, fit.cx, fit.cy, fit.r, 5, false, smallSlotRadiusPx)
          ) {
            curEnd += 1;
            curFit = fit;
          } else {
            break;
          }
        }
        return { end: curEnd, fit: curFit };
      };

      const firstExp = expandArcFrom(i, wideEnd, initFit);
      bestEnd = firstExp.end;
      bestFit = firstExp.fit;

      // If i started early on a flat tangent wall, trimming flat lead-in points lets the circle fit span the full semicircle.
      if (bestEnd < n) {
        const maxShift = Math.min(Math.round(14 * upscaleFactor), Math.floor((bestEnd - i) * 0.45));
        for (let shift = 4; shift <= maxShift; shift += 4) {
          const candStart = i + shift;
          if (bestEnd - candStart < 12) break;
          const seedEnd = Math.min(n, Math.max(bestEnd, candStart + baseSeed));
          const seedSeg = ptsWork.slice(candStart, seedEnd);
          const seedFit = fitCircleTaubin(seedSeg);
          if (
            seedFit &&
            seedFit.r >= smallSlotRadiusPx &&
            seedFit.maxError <= Math.min(2.4, Math.max(1.35, seedFit.r * 0.03)) &&
            isSmoothCircularArc(seedSeg, seedFit.cx, seedFit.cy, seedFit.r, 5, false, smallSlotRadiusPx)
          ) {
            const candExp = expandArcFrom(candStart, seedEnd, seedFit);
            if (candExp.end > bestEnd + Math.max(6, Math.round(5 * upscaleFactor))) {
              bestStart = candStart;
              bestEnd = candExp.end;
              bestFit = candExp.fit;
            }
          }
        }
      }

      const finalSeg = ptsWork.slice(bestStart, bestEnd);
      const p0 = finalSeg[0];
      const p1 = finalSeg[finalSeg.length - 1];
      const sweepApprox =
        bestFit.r > 1
          ? (2 * Math.asin(Math.min(1, Math.hypot(p1.x - p0.x, p1.y - p0.y) / (2 * bestFit.r))) * 180) /
            Math.PI
          : 0;
      const tightEnough =
        sweepApprox >= 85 || bestFit.maxError <= Math.min(1.65, bestFit.r * 0.011);
      const passesStandard =
        bestFit.r >= minRadiusPx &&
        tightEnough &&
        isSmoothCircularArc(finalSeg, bestFit.cx, bestFit.cy, bestFit.r, 40, true, minRadiusPx);
      const passesSmallSlot =
        bestFit.r < minRadiusPx &&
        bestFit.r >= smallSlotRadiusPx &&
        bestFit.maxError <= Math.max(1.1, 0.55 * upscaleFactor) &&
        isSmoothCircularArc(finalSeg, bestFit.cx, bestFit.cy, bestFit.r, 115, true, smallSlotRadiusPx);

      if (passesStandard || passesSmallSlot) {
        arcSpans.push({
          startIdx: bestStart,
          endIdx: bestEnd - 1,
          cx: bestFit.cx,
          cy: bestFit.cy,
          r: bestFit.r,
        });
        i = bestEnd - 1;
      } else {
        i += 3;
      }
    }

    // Merge consecutive co-circular arc spans split near a 90-degree apex into one continuous arc
    if (arcSpans.length >= 2) {
      let m = 0;
      while (m < arcSpans.length - 1) {
        const s1 = arcSpans[m];
        const s2 = arcSpans[m + 1];
        if (s2.startIdx - s1.endIdx <= 4) {
          const maxTrim = Math.min(Math.round(8 * upscaleFactor), Math.floor((s1.endIdx - s1.startIdx) * 0.2));
          let mergedFit: { s: number; e: number; cx: number; cy: number; r: number } | null = null;
          for (const tA of [0, 4, 8, maxTrim]) {
            if (tA > maxTrim) continue;
            for (const tB of [0, 4, 8, maxTrim]) {
              if (tB > maxTrim) continue;
              const cs = s1.startIdx + tA;
              const ce = s2.endIdx - tB;
              if (ce - cs < 14) continue;
              const seg = ptsWork.slice(cs, ce + 1);
              const fit = fitCircleTaubin(seg);
              if (
                fit &&
                fit.r >= smallSlotRadiusPx &&
                fit.maxError <= Math.min(3.5, Math.max(2.0, fit.r * 0.025)) &&
                isSmoothCircularArc(seg, fit.cx, fit.cy, fit.r, fit.r < minRadiusPx ? 115 : 40, true, smallSlotRadiusPx)
              ) {
                mergedFit = { s: cs, e: ce, cx: fit.cx, cy: fit.cy, r: fit.r };
                break;
              }
            }
            if (mergedFit) break;
          }
          if (mergedFit) {
            arcSpans.splice(m, 2, {
              startIdx: mergedFit.s,
              endIdx: mergedFit.e,
              cx: mergedFit.cx,
              cy: mergedFit.cy,
              r: mergedFit.r,
            });
            continue;
          }
        }
        m++;
      }
    }
  }

  const maxMicroLenPx = Math.max(
    0.35 / Math.max(1e-5, geomScaleMm),
    Math.min(0.85 / Math.max(1e-5, geomScaleMm), 5.2 * upscaleFactor),
  );
  const minNeighborLenPx = Math.max(6.0 * upscaleFactor, 1.5 / Math.max(1e-5, geomScaleMm));

  if (arcSpans.length === 0) {
    if (!allowBeziers) {
      let poly = approxPolyDp(orientedRaw, closed, epsilonPx);
      poly = mergeCollinearSegments(poly, closed, 4.5, Math.max(2.0, 1.0 * upscaleFactor));
      poly = collapseCornerBevels(
        poly,
        closed,
        Math.max(5.0, 3.0 * upscaleFactor),
        Math.max(10.0, 5.0 * upscaleFactor),
      );
      if (angleSnap) {
        poly = collapseOrthoCornerAntialiasing(poly, closed, geomScaleMm, upscaleFactor);
        poly = snapNearOrthoCorners(poly, closed, upscaleFactor, 4.5);
        poly = snapCadAngles(poly, closed, 1.5, upscaleFactor);
        poly = collapseOrthoCornerAntialiasing(poly, closed, geomScaleMm, upscaleFactor);
        poly = snapNearOrthoCorners(poly, closed, upscaleFactor, 4.5);
        poly = mergeCollinearSegments(poly, closed, 2.0, Math.max(1.2, 0.5 * upscaleFactor));
      }
      poly = weldCornerVertices(poly, closed, maxMicroLenPx, minNeighborLenPx);
      poly = snapSharpApexIntersections(poly, closed, geomScaleMm, upscaleFactor);
      if (closed) {
        poly = removeSelfIntersections(poly);
        if (desiredWinding) poly = ensureWindingOrder(poly, desiredWinding);
      }
      const segments = pointsToContourSegments(poly, scaleMm, closed);
      const d = contourSegmentsToSvgD(segments, closed, decimals);
      return {
        d,
        segments,
        closed,
        arcCount: 0,
        bezierCount: 0,
        lineCount: segments.length,
        polyPoints: poly,
      };
    }

    const fitted = fitCadNonArcSpan(
      orientedRaw,
      closed,
      epsilonPx,
      upscaleFactor,
      angleSnap,
      desiredWinding,
      geomScaleMm,
    );
    if (fitted.ops.length === 0) {
      return { d: '', segments: [], closed, arcCount: 0, bezierCount: 0, lineCount: 0 };
    }
    if (fitted.ops.every((op) => op.kind === 'L')) {
      let poly: Point[] = [fitted.startPt, ...fitted.ops.map((op) => (op as { kind: 'L'; p: Point }).p)];
      if (
        closed &&
        poly.length >= 4 &&
        Math.hypot(poly[poly.length - 1].x - poly[0].x, poly[poly.length - 1].y - poly[0].y) <= 1.0
      ) {
        poly.pop();
      }
      if (angleSnap) {
        poly = collapseOrthoCornerAntialiasing(poly, closed, geomScaleMm, upscaleFactor);
        poly = snapNearOrthoCorners(poly, closed, upscaleFactor, 4.5);
      }
      poly = weldCornerVertices(poly, closed, maxMicroLenPx, minNeighborLenPx);
      poly = snapSharpApexIntersections(poly, closed, geomScaleMm, upscaleFactor);
      if (closed) {
        poly = removeSelfIntersections(poly);
        if (desiredWinding) poly = ensureWindingOrder(poly, desiredWinding);
      }
      const segments = pointsToContourSegments(poly, scaleMm, closed);
      const d = contourSegmentsToSvgD(segments, closed, decimals);
      return {
        d,
        segments,
        closed,
        arcCount: 0,
        bezierCount: 0,
        lineCount: segments.length,
        polyPoints: poly,
      };
    }
    const segments = fittedCurveOpsToContourSegments(fitted.startPt, fitted.ops, scaleMm, closed);
    const d = contourSegmentsToSvgD(segments, closed, decimals);
    const bezierCount = segments.filter((s) => s.kind === 'cubic_bezier').length;
    const lineCount = segments.filter((s) => s.kind === 'line').length;
    return { d, segments, closed, arcCount: 0, bezierCount, lineCount };
  }

  const straightPieces: Point[][] = [];
  const rawPieces: Point[][] = [];
  let cursor = 0;
  for (const span of arcSpans) {
    if (span.startIdx > cursor) {
      const slice = ptsWork.slice(cursor, span.startIdx + 1);
      rawPieces.push(slice);
      let segPoly = approxPolyDp(slice, false, epsilonPx);
      segPoly = mergeCollinearSegments(segPoly, false, 2.0, Math.max(0.85, 0.35 * upscaleFactor));
      if (angleSnap) {
        segPoly = collapseOrthoCornerAntialiasing(segPoly, false, geomScaleMm, upscaleFactor);
        segPoly = snapNearOrthoCorners(segPoly, false, upscaleFactor, 4.5);
        segPoly = snapCadAngles(snapOrthogonal45(segPoly, false), false, 1.5, upscaleFactor);
        segPoly = collapseOrthoCornerAntialiasing(segPoly, false, geomScaleMm, upscaleFactor);
        segPoly = snapNearOrthoCorners(segPoly, false, upscaleFactor, 4.5);
      }
      segPoly = weldCornerVertices(segPoly, false, maxMicroLenPx, minNeighborLenPx);
      segPoly = snapSharpApexIntersections(segPoly, false, geomScaleMm, upscaleFactor);
      straightPieces.push(segPoly);
    } else {
      rawPieces.push([ptsWork[cursor]]);
      straightPieces.push([ptsWork[cursor]]);
    }
    cursor = span.endIdx;
  }
  let rawTail = cursor < n - 1 ? ptsWork.slice(cursor) : [ptsWork[n - 1]];
  let tailPoly =
    cursor < n - 1
      ? mergeCollinearSegments(
          approxPolyDp(rawTail, false, epsilonPx),
          false,
          2.0,
          Math.max(0.85, 0.35 * upscaleFactor),
        )
      : [ptsWork[n - 1]];
  if (angleSnap && tailPoly.length >= 2) {
    tailPoly = collapseOrthoCornerAntialiasing(tailPoly, false, geomScaleMm, upscaleFactor);
    tailPoly = snapNearOrthoCorners(tailPoly, false, upscaleFactor, 4.5);
    tailPoly = snapCadAngles(snapOrthogonal45(tailPoly, false), false, 1.5, upscaleFactor);
    tailPoly = collapseOrthoCornerAntialiasing(tailPoly, false, geomScaleMm, upscaleFactor);
    tailPoly = snapNearOrthoCorners(tailPoly, false, upscaleFactor, 4.5);
  }
  if (tailPoly.length >= 4) {
    tailPoly = weldCornerVertices(tailPoly, false, maxMicroLenPx, minNeighborLenPx);
    tailPoly = snapSharpApexIntersections(tailPoly, false, geomScaleMm, upscaleFactor);
  }

  // If closed and tailPoly + straightPieces[0] meet across the M seam, join them into one open
  // polyline between adjArcs[last].pEnd and adjArcs[0].pStart so corners/collinear walls across M weld cleanly.
  if (
    closed &&
    arcSpans.length >= 1 &&
    tailPoly.length >= 2 &&
    straightPieces[0].length >= 2 &&
    Math.hypot(tailPoly[tailPoly.length - 1].x - straightPieces[0][0].x, tailPoly[tailPoly.length - 1].y - straightPieces[0][0].y) <=
      Math.max(1.5, 0.8 * upscaleFactor)
  ) {
    let joined = [...tailPoly.slice(0, -1), ...straightPieces[0]];
    joined = mergeCollinearSegments(joined, false, 3.0, Math.max(1.2, 0.5 * upscaleFactor));
    if (angleSnap && joined.length >= 2) {
      joined = collapseOrthoCornerAntialiasing(joined, false, geomScaleMm, upscaleFactor);
      joined = snapNearOrthoCorners(joined, false, upscaleFactor, 4.5);
      joined = snapCadAngles(snapOrthogonal45(joined, false), false, 1.5, upscaleFactor);
      joined = collapseOrthoCornerAntialiasing(joined, false, geomScaleMm, upscaleFactor);
      joined = snapNearOrthoCorners(joined, false, upscaleFactor, 4.5);
      joined = mergeCollinearSegments(joined, false, 2.0, Math.max(0.85, 0.35 * upscaleFactor));
    }
    if (joined.length >= 4) {
      joined = weldCornerVertices(joined, false, maxMicroLenPx, minNeighborLenPx);
      joined = snapSharpApexIntersections(joined, false, geomScaleMm, upscaleFactor);
    }
    straightPieces[0] = joined;
    rawPieces[0] = [...rawTail.slice(0, -1), ...rawPieces[0]];
    tailPoly = [joined[0]];
    rawTail = [rawTail[0]];
  }

  const adjArcs: Array<{
    pStart: Point;
    pEnd: Point;
    pMid: Point;
    cx: number;
    cy: number;
    rTan: number;
    largeFlag: number;
    sweepFlag: number;
  }> = [];

  for (let idx = 0; idx < arcSpans.length; idx++) {
    const span = arcSpans[idx];
    const inSeg = straightPieces[idx];
    const outSeg = idx + 1 < straightPieces.length ? straightPieces[idx + 1] : tailPoly;
    const arcLen = perimeter(ptsWork.slice(span.startIdx, span.endIdx + 1), false);
    const pStartRaw = ptsWork[span.startIdx];
    const pEndRaw = ptsWork[span.endIdx];
    let tan = enforceSlotArcTangency(
      inSeg.length >= 2 ? inSeg : null,
      outSeg.length >= 2 ? outSeg : null,
      pStartRaw,
      pEndRaw,
      span.r,
      arcLen,
    );
    const slotApplied =
      Math.hypot(tan.pStart.x - pStartRaw.x, tan.pStart.y - pStartRaw.y) > 1e-4 ||
      Math.hypot(tan.pEnd.x - pEndRaw.x, tan.pEnd.y - pEndRaw.y) > 1e-4 ||
      Math.abs(tan.rTan - span.r) > 1e-3;
    if (!slotApplied && span.totalSweep !== undefined) {
      const snapLimit = Math.max(4, 2.5 * upscaleFactor);
      const effInSeg = inSeg.length >= 2 ? inSeg : closed && idx === 0 && tailPoly.length >= 2 ? tailPoly : null;
      const effOutSeg =
        outSeg.length >= 2 ? outSeg : closed && idx === arcSpans.length - 1 && straightPieces[0].length >= 2 ? straightPieces[0] : null;
      const pS = snapEndpointToCircle(pStartRaw, effInSeg, true, span.cx, span.cy, span.r, snapLimit);
      const pE = snapEndpointToCircle(pEndRaw, effOutSeg, false, span.cx, span.cy, span.r, snapLimit);
      const chord = Math.hypot(pE.x - pS.x, pE.y - pS.y);
      tan = { pStart: pS, pEnd: pE, rTan: Math.max(span.r, chord * 0.5 + 1e-4) };
    }

    if (inSeg.length >= 2) {
      inSeg[inSeg.length - 1] = tan.pStart;
      rawPieces[idx][rawPieces[idx].length - 1] = tan.pStart;
    } else if (closed && idx === 0 && tailPoly.length >= 2) {
      tailPoly[tailPoly.length - 1] = tan.pStart;
    }
    if (outSeg.length >= 2) {
      outSeg[0] = tan.pEnd;
      if (idx + 1 < rawPieces.length) rawPieces[idx + 1][0] = tan.pEnd;
      else rawTail[0] = tan.pEnd;
    } else if (closed && idx === arcSpans.length - 1 && straightPieces[0].length >= 2) {
      straightPieces[0][0] = tan.pEnd;
    }

    const pMid = ptsWork[Math.floor((span.startIdx + span.endIdx) / 2)];
    let sweepFlag: number;
    let largeFlag: number;
    if (span.totalSweep !== undefined) {
      sweepFlag = span.totalSweep > 0 ? 1 : 0;
      largeFlag = Math.abs(span.totalSweep) > Math.PI ? 1 : 0;
    } else {
      const v1x = pMid.x - tan.pStart.x;
      const v1y = pMid.y - tan.pStart.y;
      const v2x = tan.pEnd.x - pMid.x;
      const v2y = tan.pEnd.y - pMid.y;
      sweepFlag = v1x * v2y - v1y * v2x > 0 ? 1 : 0;
      largeFlag = arcLen > Math.PI * tan.rTan ? 1 : 0;
    }
    adjArcs.push({ ...tan, pMid, cx: span.cx, cy: span.cy, largeFlag, sweepFlag });
  }

  const segments: ContourSegment[] = [];
  const firstPt = straightPieces[0][0] ?? ptsWork[0];
  const startMm = { x: firstPt.x * scaleMm, y: firstPt.y * scaleMm };
  let curMm = { ...startMm };

  const pushStraightPt = (pt: Point) => {
    const nextMm = { x: pt.x * scaleMm, y: pt.y * scaleMm };
    if (Math.hypot(nextMm.x - curMm.x, nextMm.y - curMm.y) < 1e-6) return;
    segments.push({ kind: 'line', from: curMm, to: nextMm });
    curMm = nextMm;
  };

  const emitNonArcPiece = (rawPiece: Point[], polyPiece: Point[], skipLast = false) => {
    if (!allowBeziers || polyPiece.length <= 2) {
      const limit = skipLast && polyPiece.length >= 2 ? polyPiece.length - 1 : polyPiece.length;
      for (let k = 1; k < limit; k++) {
        pushStraightPt(polyPiece[k]);
      }
      return;
    }
    const fitted = fitCadNonArcSpan(rawPiece, false, epsilonPx, upscaleFactor, angleSnap, undefined, geomScaleMm);
    if (fitted.ops.some((o) => o.kind === 'C') && !skipLast) {
      for (const op of fitted.ops) {
        if (op.kind === 'L') {
          pushStraightPt(op.p);
        } else if (op.kind === 'C') {
          const nextMm = { x: op.p.x * scaleMm, y: op.p.y * scaleMm };
          segments.push({
            kind: 'cubic_bezier',
            from: curMm,
            cp1: { x: op.cp1.x * scaleMm, y: op.cp1.y * scaleMm },
            cp2: { x: op.cp2.x * scaleMm, y: op.cp2.y * scaleMm },
            to: nextMm,
          });
          curMm = nextMm;
        }
      }
    } else {
      const limit = skipLast && polyPiece.length >= 2 ? polyPiece.length - 1 : polyPiece.length;
      for (let k = 1; k < limit; k++) {
        pushStraightPt(polyPiece[k]);
      }
    }
  };

  const pushArc = (a: (typeof adjArcs)[number]) => {
    const rMm = a.rTan * scaleMm;
    const cxMm = a.cx * scaleMm;
    const cyMm = a.cy * scaleMm;
    const endMm = { x: a.pEnd.x * scaleMm, y: a.pEnd.y * scaleMm };
    const chordMm = Math.hypot(endMm.x - curMm.x, endMm.y - curMm.y);
    if (chordMm < 0.02 && a.largeFlag === 1) {
      const oppMm = { x: 2 * cxMm - curMm.x, y: 2 * cyMm - curMm.y };
      segments.push(
        buildCircularArcSegment({
          from: curMm,
          to: oppMm,
          r: rMm,
          largeArc: false,
          sweep: a.sweepFlag === 1,
          cx: cxMm,
          cy: cyMm,
        }),
        buildCircularArcSegment({
          from: oppMm,
          to: endMm,
          r: rMm,
          largeArc: false,
          sweep: a.sweepFlag === 1,
          cx: cxMm,
          cy: cyMm,
        }),
      );
      curMm = endMm;
    } else {
      segments.push(
        buildCircularArcSegment({
          from: curMm,
          to: endMm,
          r: rMm,
          largeArc: a.largeFlag === 1,
          sweep: a.sweepFlag === 1,
          cx: cxMm,
          cy: cyMm,
        }),
      );
      curMm = endMm;
    }
  };

  for (let idx = 0; idx < adjArcs.length; idx++) {
    emitNonArcPiece(rawPieces[idx], straightPieces[idx], false);
    pushArc(adjArcs[idx]);
  }
  if (tailPoly.length >= 2) {
    const closesToStart =
      closed &&
      Math.hypot(tailPoly[tailPoly.length - 1].x - firstPt.x, tailPoly[tailPoly.length - 1].y - firstPt.y) <=
        Math.max(1.5, 0.8 * upscaleFactor);
    emitNonArcPiece(rawTail, tailPoly, closesToStart);
  }
  if (closed && segments.length > 0 && Math.hypot(startMm.x - curMm.x, startMm.y - curMm.y) > 1e-5) {
    segments.push({ kind: 'line', from: curMm, to: startMm });
  }

  const d = contourSegmentsToSvgD(segments, closed, decimals);
  const arcCount = segments.filter((s) => s.kind === 'circular_arc').length;
  const bezierCount = segments.filter((s) => s.kind === 'cubic_bezier').length;
  const lineCount = segments.filter((s) => s.kind === 'line').length;
  return { d, segments, closed, arcCount, bezierCount, lineCount };
}

// ==============================================================================
// Polygonal / Architectural Fretwork Mode (Zero Beziers, Crisp Straight + Arcs)
// ==============================================================================

function isLoopContainedIn(
  innerPts: Point[],
  outer: { pts: Point[]; minX: number; maxX: number; minY: number; maxY: number },
): boolean {
  if (innerPts.length === 0) return false;
  const step = Math.max(1, Math.floor(innerPts.length / 8));
  let checked = 0;
  let insideCount = 0;
  for (let k = 0; k < innerPts.length && checked < 8; k += step) {
    const p = innerPts[k];
    if (p.x >= outer.minX && p.x <= outer.maxX && p.y >= outer.minY && p.y <= outer.maxY) {
      if (pointInPolygon(p, outer.pts)) insideCount++;
    }
    checked++;
  }
  return checked > 0 && insideCount * 2 >= checked;
}

interface OrderedContourLoop {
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

function pointToSegmentDistSq(p: Point, a: Point, b: Point): { dSq: number; closest: Point } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) {
    return { dSq: (p.x - a.x) ** 2 + (p.y - a.y) ** 2, closest: a };
  }
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return { dSq: (p.x - cx) ** 2 + (p.y - cy) ** 2, closest: { x: cx, y: cy } };
}

function closestPointOnLoop(p: Point, loop: Point[]): { dist: number; closest: Point } {
  let bestDSq = Infinity;
  let bestPt = loop[0];
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i];
    const b = loop[(i + 1) % loop.length];
    const hit = pointToSegmentDistSq(p, a, b);
    if (hit.dSq < bestDSq) {
      bestDSq = hit.dSq;
      bestPt = hit.closest;
    }
  }
  return { dist: Math.sqrt(bestDSq), closest: bestPt };
}

export function collapseDoubleWallPocketPair(
  outerPts: Point[],
  innerPts: Point[],
  outerArea: number,
  innerArea: number,
  scaleMm: number,
): Point[] | null {
  if (outerPts.length < 4 || innerPts.length < 4) return null;
  if (innerArea / Math.max(1e-6, outerArea) <= 0.72) return null;

  const sampleStep = Math.max(1, Math.floor(innerPts.length / 48));
  let sumDist = 0;
  let samples = 0;
  for (let i = 0; i < innerPts.length; i += sampleStep) {
    sumDist += closestPointOnLoop(innerPts[i], outerPts).dist;
    samples++;
  }
  if (samples === 0) return null;
  const meanOffsetMm = (sumDist / samples) * scaleMm;
  if (meanOffsetMm >= 0.45) return null;

  // Compute exact midline loop by averaging each outer vertex with its closest inner boundary point
  return outerPts.map((p) => {
    const hit = closestPointOnLoop(p, innerPts);
    return { x: (p.x + hit.closest.x) * 0.5, y: (p.y + hit.closest.y) * 0.5 };
  });
}

function extractOrderedContainmentLoops(
  preprocessed: CncPreprocessResult,
  minAreaPx2: number,
  scaleMm = 0,
): { loops: OrderedContourLoop[]; filteredNoiseCount: number } {
  const rawContours = findSubpixelContours(
    preprocessed.inkField,
    preprocessed.width,
    preprocessed.height,
    preprocessed.isoLevel,
    0,
  );

  const minAreaUpscaled = Math.max(4, minAreaPx2 * preprocessed.upscaleFactor * preprocessed.upscaleFactor);
  const minPerimUpscaled = Math.max(8, 2.8 * Math.sqrt(minAreaUpscaled));

  interface RawLoop {
    pts: Point[];
    area: number;
    bboxArea: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }

  let filteredNoiseCount = 0;
  const candidateLoops: RawLoop[] = [];
  for (const pts of rawContours) {
    const perim = perimeter(pts, true);
    const area = polygonArea(pts);
    if (pts.length < 4 || area < minAreaUpscaled || perim < minPerimUpscaled) {
      filteredNoiseCount++;
      continue;
    }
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
    candidateLoops.push({
      pts,
      area,
      bboxArea: (maxX - minX) * (maxY - minY),
      minX,
      maxX,
      minY,
      maxY,
    });
  }

  // Exclude full-image canvas border artifact when interior contours exist
  const loops =
    candidateLoops.length > 1
      ? candidateLoops.filter((l) => {
          if (isCanvasBorderArtifact(l.minX, l.maxX, l.minY, l.maxY, preprocessed.width, preprocessed.height)) {
            filteredNoiseCount++;
            return false;
          }
          return true;
        })
      : candidateLoops;

  // Sort largest enclosing bounding-box contour first
  loops.sort((a, b) => b.bboxArea - a.bboxArea || b.area - a.area);
  const depths = new Int32Array(loops.length);
  const rawParents = new Int32Array(loops.length).fill(-1);
  for (let i = 0; i < loops.length; i++) {
    let depth = 0;
    for (let j = 0; j < i; j++) {
      if (isLoopContainedIn(loops[i].pts, loops[j])) {
        depth++;
        rawParents[i] = j;
      }
    }
    depths[i] = depth;
  }

  // Horizontal Text Row Protection runs BEFORE area-ratio pruning so small subtext characters survive
  const textRowIndices =
    scaleMm > 0
      ? detectHorizontalTextRowIndices(
          loops.map((l, idx) => ({
            minX: l.minX,
            maxX: l.maxX,
            minY: l.minY,
            maxY: l.maxY,
            isOuter: depths[idx] === 0,
          })),
          scaleMm,
          preprocessed.upscaleFactor,
        )
      : new Set<number>();

  // Every closed contour spatially contained inside a larger contour MUST be an interior pocket (depths[i] >= 1 -> isOuter = false)
  const maxOuterArea = loops.find((_, idx) => depths[idx] === 0)?.area ?? 0;
  const origToOrdered = new Int32Array(loops.length).fill(-1);
  const ordered: OrderedContourLoop[] = [];
  for (let i = 0; i < loops.length; i++) {
    const item = loops[i];
    const isOuter = depths[i] === 0;
    const isProtectedOuter = isOuter && textRowIndices.has(i);
    if (isOuter && !isProtectedOuter && maxOuterArea > 0 && item.area < maxOuterArea * 0.015 && loops.length > 4) {
      filteredNoiseCount++;
      continue;
    }
    const mappedParent = rawParents[i] >= 0 ? origToOrdered[rawParents[i]] : -1;
    const parentIsTextRow = mappedParent >= 0 ? ordered[mappedParent].isTextRow : false;
    origToOrdered[i] = ordered.length;
    ordered.push({
      ...item,
      isOuter,
      parentIdx: mappedParent,
      isTextRow: isProtectedOuter || parentIsTextRow,
    });
  }

  return { loops: ordered, filteredNoiseCount };
}

function vectorizePolygonalFretworkMode(
  preprocessed: CncPreprocessResult,
  scaleMm: number,
  minAreaPx2: number,
  _decimals: number,
  polygonalTolMm: number,
  angleSnap: boolean,
  snapHoleDiameters: boolean,
  autoGridSnap = true,
  isLineArt = false,
  _estimatedStrokeWidthMm = 0,
  hollowStrokeDetection = true,
  normalizeRepeated = false,
  geomScaleMm = scaleMm,
): {
  entities: PrimitiveGeometryEntity[];
  dedupedSegments: number;
  filteredNoiseCount: number;
  autoGridDetected: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  hollowTextDetected: boolean;
} {
  const { loops, filteredNoiseCount: initialFiltered } = extractOrderedContainmentLoops(
    preprocessed,
    minAreaPx2,
    geomScaleMm,
  );
  let filteredNoiseCount = initialFiltered;

  // Hollow-Stroke / Double-Wall Detection (toggleable)
  const hollowInfo = hollowStrokeDetection
    ? detectHollowOutlinedStrokes(loops, geomScaleMm)
    : {
        isHollowOutlined: false,
        hollowOuterIndices: [] as number[],
        suppressedIndices: new Set<number>(),
        collapsedMidlines: new Map<number, Point[]>(),
        meanWallOffsetMm: 0,
      };
  const maxOuterAreaMm2 =
    loops.reduce((mx, l) => (l.isOuter && l.area > mx ? l.area : mx), 0) * geomScaleMm * geomScaleMm;
  const hasLargerOuter = maxOuterAreaMm2 >= 25.0;

  // Build immediate containment tree for concentric double-wall pocket collapse & parent stroke thickness estimation
  const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
  for (let i = 0; i < loops.length; i++) {
    if (loops[i].parentIdx >= 0) {
      childrenOf[loops[i].parentIdx].push(i);
    }
  }
  const hollowDescendantSet = new Set<number>();
  if (hollowInfo.isHollowOutlined) {
    const q = [...hollowInfo.hollowOuterIndices];
    while (q.length > 0) {
      const cur = q.pop()!;
      if (hollowDescendantSet.has(cur)) continue;
      hollowDescendantSet.add(cur);
      for (const c of childrenOf[cur]) q.push(c);
    }
  }
  const skipLoop = new Array<boolean>(loops.length).fill(false);

  const outerCircleEnts: CircleEntity[] = [];
  const outerContourEnts: ContourEntity[] = [];
  let pocketCircles: CncCircle[] = [];
  const pocketContourEnts: ContourEntity[] = [];
  const pocketCircleExtra: Array<{
    snappedFromMm?: number;
    isTypography?: boolean;
    confidence?: number;
  }> = [];
  const rawCenterlines: ContourEntity[] = [];
  let entSeq = 1;

  const epsPx = Math.max(
    polygonalTolMm / Math.max(1e-5, geomScaleMm),
    1.15 * preprocessed.upscaleFactor,
  );
  const maxMicroLenPx = Math.max(
    0.35 / Math.max(1e-5, geomScaleMm),
    Math.min(0.85 / Math.max(1e-5, geomScaleMm), 5.2 * preprocessed.upscaleFactor),
  );
  const minNeighborLenPx = Math.max(6.0 * preprocessed.upscaleFactor, 1.5 / Math.max(1e-5, geomScaleMm));

  interface PendingPoly {
    pts: Point[];
    isOuter: boolean;
    layer: CncLayerName;
    isTypography?: boolean;
  }
  const pendingPolys: PendingPoly[] = [];

  for (let i = 0; i < loops.length; i++) {
    const suppressedByHollow = hollowInfo.suppressedIndices.has(i);
    if (skipLoop[i] || suppressedByHollow) {
      if (suppressedByHollow) filteredNoiseCount++;
      continue;
    }
    const item = loops[i];
    const isOuter = item.isOuter;
    let workingPts = hollowInfo.collapsedMidlines.get(i) ?? item.pts;
    const hasCollapsedMidline = hollowInfo.collapsedMidlines.has(i);
    let workingArea = hasCollapsedMidline ? polygonArea(workingPts) : item.area;

    // Non-line-art fretwork panels preserve concentric double-wall pocket collapse;
    // CAD line-art Contour View renders BOTH outer and inner boundary walls intact.
    if (!isLineArt && !isOuter && childrenOf[i].length === 1 && !hasCollapsedMidline) {
      const cIdx = childrenOf[i][0];
      if (childrenOf[cIdx].length === 0) {
        const midPts = collapseDoubleWallPocketPair(
          item.pts,
          loops[cIdx].pts,
          item.area,
          loops[cIdx].area,
          geomScaleMm,
        );
        if (midPts) {
          workingPts = midPts;
          workingArea = polygonArea(midPts);
          skipLoop[cIdx] = true;
          filteredNoiseCount++;
        }
      }
    }

    let parentStrokeMm: number | undefined;
    if (!isOuter && item.parentIdx >= 0) {
      const parent = loops[item.parentIdx];
      const childSumArea = childrenOf[item.parentIdx].reduce((s, c) => s + loops[c].area, 0);
      const childSumPerim = childrenOf[item.parentIdx].reduce(
        (s, c) => s + perimeter(loops[c].pts, true),
        0,
      );
      const solidInkArea = Math.max(1, parent.area - childSumArea);
      const totalPerim = Math.max(1e-5, perimeter(parent.pts, true) + childSumPerim);
      parentStrokeMm = ((2 * solidInkArea) / totalPerim) * geomScaleMm;
    }

    // Small-Glyph / Micro-Feature Guard: protect text-row glyphs & suppress tiny <0.35mm counters
    if (
      isMicroFeatureLoop(workingPts, workingArea, geomScaleMm, isOuter, hasLargerOuter, {
        isProtectedText: item.isTextRow,
        parentStrokeMm,
        isHollowText: hollowInfo.isHollowOutlined,
      })
    ) {
      filteredNoiseCount++;
      continue;
    }

    const isTypography = item.isTextRow || (hollowInfo.isHollowOutlined && hollowDescendantSet.has(i));
    const layer: CncLayerName = isOuter ? 'outer_perimeter' : 'inner_pockets';
    const winding: 'ccw' | 'cw' = isOuter ? 'ccw' : 'cw';
    const loopEpsPx = simplifySmallGlyphEps(workingPts, workingArea, geomScaleMm, epsPx);

    const smoothPoly = approxPolyDp(workingPts, true, Math.max(0.85, 0.65 * preprocessed.upscaleFactor));
    const smoothArea = polygonArea(smoothPoly);
    const smoothPerim = perimeter(smoothPoly, true);
    const circularity =
      smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;

    if (circularity > 0.82) {
      const fit = fitCircleTaubin(workingPts);
      if (
        fit &&
        fit.r >= 4 &&
        fit.maxError <= Math.max(1.4, fit.r * 0.032) &&
        fit.rmsError <= Math.max(0.85, fit.r * 0.015)
      ) {
        let rMm = fit.r * scaleMm;
        let snappedFromMm: number | undefined;
        if (snapHoleDiameters && !isOuter) {
          const snapped = snapMetricHoleDiameter(rMm, 0.15);
          if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
          rMm = snapped.radiusMm;
        }
        const circle: CncCircle = {
          cx: fit.cx * scaleMm,
          cy: fit.cy * scaleMm,
          r: rMm,
          layer,
          ...(isTypography ? { isTypography: true } : {}),
        };
        if (isOuter) {
          outerCircleEnts.push(
            createCircleEntity(`pf-c-${entSeq++}`, circle, {
              confidence: circleFitConfidence(fit),
            }),
          );
        } else {
          pocketCircles.push(circle);
          pocketCircleExtra.push({
            snappedFromMm,
            isTypography,
            confidence: circleFitConfidence(fit),
          });
        }
        continue;
      }
    }

    const loopAllowBeziers = !hollowInfo.isHollowOutlined && !item.isTextRow;
    const built = buildPathWithArcs(
      workingPts,
      true,
      scaleMm,
      loopEpsPx,
      preprocessed.upscaleFactor,
      _decimals,
      angleSnap,
      winding,
      loopAllowBeziers,
      geomScaleMm,
    );
    if (built.polyPoints && built.polyPoints.length >= 3) {
      pendingPolys.push({ pts: built.polyPoints, isOuter, layer, isTypography });
    } else if (built.segments.length > 0) {
      const cnt = buildCanonicalContourEntity({
        id: `pf-p-${entSeq++}`,
        segments: built.segments,
        closed: true,
        layer,
        winding,
        isTypography,
      });
      if (cnt) {
        if (isOuter) outerContourEnts.push(cnt);
        else pocketContourEnts.push(cnt);
      }
    }
  }

  let autoGridDetected: { cols: number; rows: number; dxMm: number; dyMm: number } | null = null;

  if (pendingPolys.length > 0 || (autoGridSnap && pocketCircles.length >= 4)) {
    const aligned =
      pendingPolys.length > 0
        ? alignGlobalCollinearPolygons(
            pendingPolys.map((p) => ({ pts: p.pts, closed: true })),
            geomScaleMm,
            angleSnap,
            Math.max(4.0, 2.0 * preprocessed.upscaleFactor),
          ).map((pts) => {
            const deBeveled = angleSnap
              ? snapNearOrthoCorners(
                  collapseOrthoCornerAntialiasing(pts, true, geomScaleMm, preprocessed.upscaleFactor),
                  true,
                  preprocessed.upscaleFactor,
                  4.5,
                )
              : pts;
            return snapSharpApexIntersections(
              weldCornerVertices(deBeveled, true, maxMicroLenPx, minNeighborLenPx),
              true,
              geomScaleMm,
              preprocessed.upscaleFactor,
            );
          })
        : [];

    const outerIndices: number[] = [];
    const pocketIndices: number[] = [];
    for (let i = 0; i < pendingPolys.length; i++) {
      if (pendingPolys[i].isOuter) outerIndices.push(i);
      else pocketIndices.push(i);
    }

    let outerPolys = outerIndices.map((idx) => aligned[idx]);
    let pocketPolys = pocketIndices.map((idx) => aligned[idx]);

    if (autoGridSnap) {
      const grid = detectPeriodicGrid(
        preprocessed.binaryMask,
        preprocessed.width,
        preprocessed.height,
        scaleMm,
      );
      if (grid) {
        autoGridDetected = {
          cols: grid.cols,
          rows: grid.rows,
          dxMm: Number(formatCoord(grid.dxMm, 2)),
          dyMm: Number(formatCoord(grid.dyMm, 2)),
        };
        const snappedGrid = snapPeriodicGridPolygons(grid, pocketPolys, pocketCircles);
        pocketPolys = snappedGrid.pocketPolys;
        pocketCircles = snappedGrid.pocketCircles;
      }
    }

    if (normalizeRepeated) {
      if (pocketPolys.length >= 2) {
        pocketPolys = normalizeRepeatedShapes(pocketPolys, {
          upscaleFactor: preprocessed.upscaleFactor,
        }).polys;
      }
      if (outerPolys.length >= 2) {
        outerPolys = normalizeRepeatedShapes(outerPolys, {
          upscaleFactor: preprocessed.upscaleFactor,
        }).polys;
      }
    }

    for (let oiIdx = 0; oiIdx < outerPolys.length; oiIdx++) {
      const meta = pendingPolys[outerIndices[oiIdx]];
      const segs = pointsToContourSegments(outerPolys[oiIdx], scaleMm, true);
      const cnt = buildCanonicalContourEntity({
        id: `pf-p-${entSeq++}`,
        segments: segs,
        closed: true,
        layer: meta.layer,
        winding: 'ccw',
        isTypography: meta.isTypography,
      });
      if (cnt) outerContourEnts.push(cnt);
    }
    for (let pi = 0; pi < pocketPolys.length; pi++) {
      const meta = pendingPolys[pocketIndices[pi]];
      const segs = pointsToContourSegments(pocketPolys[pi], scaleMm, true);
      const cnt = buildCanonicalContourEntity({
        id: `pf-p-${entSeq++}`,
        segments: segs,
        closed: true,
        layer: meta.layer,
        winding: 'cw',
        isTypography: meta.isTypography,
      });
      if (cnt) pocketContourEnts.push(cnt);
    }
  }

  const pocketCircleEnts: CircleEntity[] = pocketCircles.map((c, idx) =>
    createCircleEntity(`pf-pc-${idx + 1}`, c, {
      ...(pocketCircleExtra[idx]?.confidence !== undefined
        ? { confidence: pocketCircleExtra[idx].confidence }
        : {}),
      ...(pocketCircleExtra[idx]?.snappedFromMm
        ? {
            manufacturing: {
              layer: c.layer,
              operationType: 'cut_inner',
              kerfSide: 'inside',
              diameterSnappedFromMm: pocketCircleExtra[idx].snappedFromMm,
            },
          }
        : {}),
    }),
  );

  const dedup = deduplicateCenterlineEntities(
    [...outerContourEnts, ...pocketContourEnts],
    rawCenterlines,
    0.02,
  );

  return {
    entities: [
      ...outerCircleEnts,
      ...outerContourEnts,
      ...pocketCircleEnts,
      ...pocketContourEnts,
      ...dedup.kept,
    ],
    dedupedSegments: dedup.dedupedCount,
    filteredNoiseCount,
    autoGridDetected,
    hollowTextDetected: hollowInfo.isHollowOutlined,
  };
}

// ==============================================================================
// Organic / Botanical Curve Mode (Hard >45° Corners + 0.08mm G1 Cubic Beziers)
// ==============================================================================

function smoothOpenSpanPreservingEndpoints(span: Point[], passes = 3): Point[] {
  if (span.length <= 4 || passes <= 0) return span;
  let cur = span.map((p) => ({ x: p.x, y: p.y }));
  for (let pass = 0; pass < passes; pass++) {
    const nxt: Point[] = [cur[0]];
    for (let i = 1; i < cur.length - 1; i++) {
      nxt.push({
        x: 0.25 * cur[i - 1].x + 0.5 * cur[i].x + 0.25 * cur[i + 1].x,
        y: 0.25 * cur[i - 1].y + 0.5 * cur[i].y + 0.25 * cur[i + 1].y,
      });
    }
    nxt.push(cur[cur.length - 1]);
    cur = nxt;
  }
  return cur;
}

function fitOrganicClosedLoop(
  rawPts: Point[],
  scaleMm: number,
  upscaleFactor: number,
  _decimals: number,
  angleSnap: boolean,
  desiredWinding: 'ccw' | 'cw',
  geomScaleMm = scaleMm,
): { segments: ContourSegment[] } {
  const ordered = ensureWindingOrder(rawPts, desiredWinding);
  const n = ordered.length;
  if (n < 3) return { segments: [] };

  const perim = perimeter(ordered, true);
  const cornerWin = Math.max(8, Math.min(22, Math.max(5.5 * upscaleFactor, perim * 0.04)));
  const corners = findSharpCorners(ordered, 45, true, cornerWin);

  // Iterative Schneider G1 curve tolerance calibrated to 0.08 mm
  const bezierTolPx = Math.max(0.85 * upscaleFactor, 0.08 / Math.max(1e-5, geomScaleMm));
  const straightTolPx = Math.max(0.85 * upscaleFactor, 0.08 / Math.max(1e-5, geomScaleMm));

  let startPt: Point;
  const ops: FittedCurveOp[] = [];

  if (corners.length <= 1) {
    // Smooth closed loop (e.g. smooth oval/petal): split into 2 antipodal spans with collinear G1 tangents
    const smoothedLoop = smoothOpenSpanPreservingEndpoints(ordered, 2);
    const half = Math.floor(n / 2);
    const kSpan = Math.max(2, Math.min(8, Math.floor(n / 12)));
    const t0 = unitVec(
      smoothedLoop[kSpan].x - smoothedLoop[n - kSpan].x,
      smoothedLoop[kSpan].y - smoothedLoop[n - kSpan].y,
    );
    const tHalf = unitVec(
      smoothedLoop[(half + kSpan) % n].x - smoothedLoop[(half - kSpan + n) % n].x,
      smoothedLoop[(half + kSpan) % n].y - smoothedLoop[(half - kSpan + n) % n].y,
    );
    startPt = smoothedLoop[0];
    const h1 = smoothedLoop.slice(0, half + 1);
    const h2 = [...smoothedLoop.slice(half), smoothedLoop[0]];
    ops.push(...fitContourSegment(h1, bezierTolPx, 0, 3, [t0, { x: -tHalf.x, y: -tHalf.y }]));
    ops.push(...fitContourSegment(h2, bezierTolPx, 0, 3, [tHalf, { x: -t0.x, y: -t0.y }]));
  } else {
    startPt = ordered[corners[0]];
    for (let s = 0; s < corners.length; s++) {
      const a = corners[s];
      const b = corners[(s + 1) % corners.length];
      const sub = b <= a ? [...ordered.slice(a), ...ordered.slice(0, b + 1)] : ordered.slice(a, b + 1);
      if (sub.length < 2) continue;

      let maxDev = 0;
      for (let k = 1; k < sub.length - 1; k++) {
        maxDev = Math.max(maxDev, perpendicularDistance(sub[k], sub[0], sub[sub.length - 1]));
      }
      if (maxDev <= straightTolPx) {
        const endPt = angleSnap
          ? snapOrthogonal45([sub[0], sub[sub.length - 1]], false)[1]
          : sub[sub.length - 1];
        ops.push({ kind: 'L', p: endPt });
      } else {
        const smoothSpan = smoothOpenSpanPreservingEndpoints(sub, 3);
        const tanSpan = Math.max(2, Math.min(10, Math.floor(smoothSpan.length * 0.12)));
        const t1 = unitVec(
          smoothSpan[tanSpan].x - smoothSpan[0].x,
          smoothSpan[tanSpan].y - smoothSpan[0].y,
        );
        const t2 = unitVec(
          smoothSpan[smoothSpan.length - 1 - tanSpan].x - smoothSpan[smoothSpan.length - 1].x,
          smoothSpan[smoothSpan.length - 1 - tanSpan].y - smoothSpan[smoothSpan.length - 1].y,
        );
        ops.push(...fitContourSegment(smoothSpan, bezierTolPx, 0, 3, [t1, t2]));
      }
    }
  }

  if (ops.length === 0) return { segments: [] };
  return {
    segments: fittedCurveOpsToContourSegments(startPt, ops, scaleMm, true),
  };
}

function vectorizeOrganicCurveMode(
  preprocessed: CncPreprocessResult,
  scaleMm: number,
  minAreaPx2: number,
  decimals: number,
  angleSnap: boolean,
  snapHoleDiameters: boolean,
  geomScaleMm = scaleMm,
): {
  entities: PrimitiveGeometryEntity[];
  filteredNoiseCount: number;
} {
  const { loops, filteredNoiseCount } = extractOrderedContainmentLoops(preprocessed, minAreaPx2, geomScaleMm);

  const entities: PrimitiveGeometryEntity[] = [];
  let entSeq = 1;

  for (const item of loops) {
    const isOuter = item.isOuter;
    const layer: CncLayerName = isOuter ? 'outer_perimeter' : 'inner_pockets';
    const winding: 'ccw' | 'cw' = isOuter ? 'ccw' : 'cw';

    const smoothPoly = approxPolyDp(item.pts, true, Math.max(0.85, 0.65 * preprocessed.upscaleFactor));
    const smoothArea = polygonArea(smoothPoly);
    const smoothPerim = perimeter(smoothPoly, true);
    const circularity =
      smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;

    if (circularity > 0.82) {
      const fit = fitCircleTaubin(item.pts);
      if (
        fit &&
        fit.r >= 4 &&
        fit.maxError <= Math.max(1.4, fit.r * 0.032) &&
        fit.rmsError <= Math.max(0.85, fit.r * 0.015)
      ) {
        let rMm = fit.r * scaleMm;
        let snappedFromMm: number | undefined;
        if (snapHoleDiameters && !isOuter) {
          const snapped = snapMetricHoleDiameter(rMm, 0.15);
          if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
          rMm = snapped.radiusMm;
        }
        const circle: CncCircle = {
          cx: fit.cx * scaleMm,
          cy: fit.cy * scaleMm,
          r: rMm,
          layer,
        };
        entities.push(
          createCircleEntity(`org-c-${entSeq++}`, circle, {
            confidence: circleFitConfidence(fit),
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
          }),
        );
        continue;
      }
    }

    const res = fitOrganicClosedLoop(
      item.pts,
      scaleMm,
      preprocessed.upscaleFactor,
      decimals,
      angleSnap,
      winding,
      geomScaleMm,
    );
    const cnt = buildCanonicalContourEntity({
      id: `org-p-${entSeq++}`,
      segments: res.segments,
      closed: true,
      layer,
      winding,
    });
    if (cnt) entities.push(cnt);
  }

  return {
    entities,
    filteredNoiseCount,
  };
}

// ==============================================================================
// Graphic / Illustration Fill Mode (Sub-pixel Marching Squares -> Hybrid A/C/L)
// ==============================================================================

function pointInPolygon(pt: Point, poly: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    if (yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function sliceCyclic(pts: Point[], startIdx: number, endIdx: number): Point[] {
  const n = pts.length;
  if (n === 0) return [];
  if (endIdx > startIdx) return pts.slice(startIdx, endIdx + 1);
  return [...pts.slice(startIdx), ...pts.slice(0, endIdx + 1)];
}

function matchDpIndices(pts: Point[], poly: Point[]): number[] {
  const n = pts.length;
  const used = new Set<number>();
  const matched: number[] = [];
  for (const v of poly) {
    let bestIdx = -1;
    let bestD2 = Infinity;
    for (let idx = 0; idx < n; idx++) {
      if (used.has(idx)) continue;
      const dx = pts[idx].x - v.x;
      const dy = pts[idx].y - v.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) {
        bestD2 = d2;
        bestIdx = idx;
        if (d2 < 1e-8) break;
      }
    }
    if (bestIdx >= 0) {
      used.add(bestIdx);
      matched.push(bestIdx);
    }
  }
  matched.sort((a, b) => a - b);
  if (matched.length < 3 && n >= 3) {
    return [0, Math.floor(n / 3), Math.floor((2 * n) / 3)];
  }
  return matched;
}

function fitHybridCurveSpanOps(
  subSpan: Point[],
  curveFitTol: number,
  upscaleFactor: number,
  scaleMm: number,
): FittedCurveOp[] {
  if (subSpan.length < 2) return [];
  const spanLenMm = perimeter(subSpan, false) * scaleMm;
  if (spanLenMm < 0.45 && subSpan.length <= 10) {
    return [{ kind: 'L', p: subSpan[subSpan.length - 1] }];
  }
  const minArcRadiusPx = Math.max(10, 4.5 * upscaleFactor);
  const arcMaxErrPx = Math.min(
    2.4 * upscaleFactor,
    Math.max(0.95 * upscaleFactor, 0.06 / Math.max(1e-5, scaleMm)),
  );
  if (subSpan.length >= 5) {
    const arcHit = fitOpenArcBetweenCorners(
      subSpan,
      0,
      subSpan.length - 1,
      minArcRadiusPx,
      arcMaxErrPx,
      upscaleFactor,
    );
    if (arcHit && arcHit.startIdx === 0 && arcHit.endIdx === subSpan.length - 1) {
      const sweepFlag = arcHit.totalSweep > 0 ? 1 : 0;
      const largeFlag = Math.abs(arcHit.totalSweep) > Math.PI ? 1 : 0;
      return [
        {
          kind: 'A',
          r: arcHit.r,
          largeFlag,
          sweepFlag,
          p: subSpan[subSpan.length - 1],
          cx: arcHit.cx,
          cy: arcHit.cy,
        },
      ];
    }
  }
  const smoothed = smoothOpenSpanPreservingEndpoints(subSpan, 5);
  return fitContourSegment(smoothed, curveFitTol, 0, 4);
}

export function fitClosedContourHybrid(
  pts: Point[],
  scaleMm: number,
  decimals = 2,
  upscaleFactor = 1,
  geomScaleMm = scaleMm,
): {
  d: string;
  segments: ContourSegment[];
  bezierCount: number;
  arcCount: number;
  lineCount: number;
} {
  const n = pts.length;
  if (n < 3) return { d: '', segments: [], bezierCount: 0, arcCount: 0, lineCount: 0 };

  const smoothPoly = approxPolyDp(pts, true, Math.max(0.65, 0.35 * upscaleFactor));
  const smoothArea = polygonArea(smoothPoly);
  const smoothPerim = perimeter(smoothPoly, true);
  const circularity =
    smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;

  if (circularity > 0.88 && findSharpCorners(pts, 35, true).length === 0) {
    const fit = fitCircleTaubin(pts);
    if (
      fit &&
      fit.r >= 4 &&
      fit.maxError <= Math.max(1.4, fit.r * 0.025) &&
      fit.rmsError <= Math.max(0.85, fit.r * 0.015)
    ) {
      const cx = fit.cx * scaleMm;
      const cy = fit.cy * scaleMm;
      const r = fit.r * scaleMm;
      const left = { x: cx - r, y: cy };
      const right = { x: cx + r, y: cy };
      const segments: ContourSegment[] = [
        buildCircularArcSegment({ from: left, to: right, r, largeArc: true, sweep: false, cx, cy }),
        buildCircularArcSegment({ from: right, to: left, r, largeArc: true, sweep: false, cx, cy }),
      ];
      return {
        d: contourSegmentsToSvgD(segments, true, decimals),
        segments,
        bezierCount: 0,
        arcCount: 2,
        lineCount: 0,
      };
    }
  }

  const dpTol = simplifySmallGlyphEps(
    pts,
    smoothArea,
    geomScaleMm,
    Math.max(0.5, 0.2 * upscaleFactor),
  );
  const straightMaxDev = Math.max(0.55, 0.25 * upscaleFactor);
  const straightChordMin = Math.max(12, 1.0 / Math.max(1e-5, geomScaleMm));
  const curveFitTol = Math.max(1.5 * upscaleFactor, 0.06 / Math.max(1e-5, geomScaleMm));

  const dpPoly = approxPolyDp(pts, true, dpTol);
  const indices = matchDpIndices(pts, dpPoly);

  let changed = true;
  while (changed && indices.length > 3) {
    changed = false;
    const m = indices.length;
    for (let k = 0; k < m; k++) {
      if (indices.length <= 3) break;
      const prevIdx = indices[(k - 1 + m) % m];
      const currIdx = indices[k];
      const nextIdx = indices[(k + 1) % m];
      const pa = pts[prevIdx];
      const pb = pts[currIdx];
      const pc = pts[nextIdx];
      const v1x = pb.x - pa.x;
      const v1y = pb.y - pa.y;
      const v2x = pc.x - pb.x;
      const v2y = pc.y - pb.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-4 || l2 < 1e-4) {
        indices.splice(k, 1);
        changed = true;
        break;
      }
      const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
      const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
      if (turnDeg < 4.0) {
        const sub = sliceCyclic(pts, prevIdx, nextIdx);
        let maxDev = 0;
        for (let si = 1; si < sub.length - 1; si++) {
          maxDev = Math.max(maxDev, perpendicularDistance(sub[si], pa, pc));
        }
        if (maxDev <= straightMaxDev) {
          indices.splice(k, 1);
          changed = true;
          break;
        }
      }
    }
  }

  const m = indices.length;
  const chordDirs: Array<{ ux: number; uy: number; len: number }> = [];
  for (let k = 0; k < m; k++) {
    const pa = pts[indices[k]];
    const pb = pts[indices[(k + 1) % m]];
    const dx = pb.x - pa.x;
    const dy = pb.y - pa.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) chordDirs.push({ ux: 1, uy: 0, len: 0 });
    else chordDirs.push({ ux: dx / len, uy: dy / len, len });
  }

  const turnBetween = (ca: number, cb: number): number => {
    const a = chordDirs[((ca % m) + m) % m];
    const b = chordDirs[((cb % m) + m) % m];
    if (a.len < 1e-4 || b.len < 1e-4) return 0;
    const cosT = Math.max(-1, Math.min(1, a.ux * b.ux + a.uy * b.uy));
    return (Math.acos(cosT) * 180) / Math.PI;
  };

  const isStraight = new Array<boolean>(m).fill(false);
  for (let k = 0; k < m; k++) {
    const { ux, uy, len: chordLen } = chordDirs[k];
    if (chordLen < straightChordMin) continue;
    const pa = pts[indices[k]];
    const sub = sliceCyclic(pts, indices[k], indices[(k + 1) % m]);
    let maxDev = 0;
    let sumSigned = 0;
    const interiorCount = Math.max(0, sub.length - 2);
    for (let si = 1; si < sub.length - 1; si++) {
      const signed = (sub[si].x - pa.x) * -uy + (sub[si].y - pa.y) * ux;
      const absD = Math.abs(signed);
      if (absD > maxDev) maxDev = absD;
      sumSigned += signed;
    }
    const meanSigned = interiorCount > 0 ? Math.abs(sumSigned / interiorCount) : 0;
    const inTurn = turnBetween(k - 1, k);
    const outTurn = turnBetween(k, k + 1);
    const hasCornerEnds = inTurn >= 25 && outTurn >= 25;
    if (
      maxDev <= straightMaxDev &&
      meanSigned <= Math.max(0.22, 0.12 * upscaleFactor) &&
      (hasCornerEnds ||
        (chordLen >= Math.max(45, 3.5 / Math.max(1e-5, geomScaleMm)) && inTurn >= 15 && outTurn >= 15) ||
        (chordLen >= Math.max(60, 4.5 / Math.max(1e-5, geomScaleMm)) && inTurn >= 4 && outTurn >= 4))
    ) {
      isStraight[k] = true;
    }
  }

  const snappedPts: Point[] = indices.map((idx) => ({ x: pts[idx].x, y: pts[idx].y }));
  const lineIntersection = (a1: Point, a2: Point, b1: Point, b2: Point): Point | null => {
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

  let collapsed = true;
  while (collapsed && indices.length >= 4) {
    collapsed = false;
    const cm = indices.length;
    for (let k = 0; k < cm; k++) {
      if (isStraight[k]) continue;
      const prevK = (k - 1 + cm) % cm;
      if (!isStraight[prevK]) continue;

      const maxCornerSteps = Math.max(5, Math.round(4 * upscaleFactor));
      let runEnd = k;
      let steps = 0;
      while (!isStraight[runEnd] && steps < maxCornerSteps) {
        runEnd = (runEnd + 1) % cm;
        steps++;
      }
      if (!isStraight[runEnd] || runEnd === prevK || steps >= maxCornerSteps) continue;

      const maxCornerGapLen = Math.max(14, 7.0 * upscaleFactor);
      const maxCornerSnapDist = Math.max(10, 5.0 * upscaleFactor);
      const pGapStart = snappedPts[k];
      const pGapEnd = snappedPts[runEnd];
      const gapPts = sliceCyclic(pts, indices[k], indices[runEnd]);
      const gapLen = perimeter(gapPts, false);
      if (gapLen > maxCornerGapLen) continue;

      const a1 = snappedPts[prevK];
      const a2 = pGapStart;
      const b1 = pGapEnd;
      const b2 = snappedPts[(runEnd + 1) % cm];
      const l1 = Math.hypot(a2.x - a1.x, a2.y - a1.y);
      const l2 = Math.hypot(b2.x - b1.x, b2.y - b1.y);
      if (l1 < 1e-4 || l2 < 1e-4) continue;
      const cosT = Math.max(
        -1,
        Math.min(1, ((a2.x - a1.x) * (b2.x - b1.x) + (a2.y - a1.y) * (b2.y - b1.y)) / (l1 * l2)),
      );
      const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
      if (turnDeg < 18 || turnDeg > 155) continue;

      const inter = lineIntersection(a1, a2, b1, b2);
      if (!inter) continue;
      if (Math.hypot(inter.x - pGapStart.x, inter.y - pGapStart.y) > maxCornerSnapDist) continue;
      if (Math.hypot(inter.x - pGapEnd.x, inter.y - pGapEnd.y) > maxCornerSnapDist) continue;

      snappedPts[runEnd] = inter;
      const toRemove: number[] = [];
      for (let off = 0; off < steps; off++) {
        toRemove.push((k + off) % cm);
      }
      toRemove.sort((u, v) => v - u);
      for (const rIdx of toRemove) {
        indices.splice(rIdx, 1);
        isStraight.splice(rIdx, 1);
        snappedPts.splice(rIdx, 1);
      }
      collapsed = true;
      break;
    }
  }

  const mAfter = indices.length;
  const tanHalfDeg = Math.tan((0.5 * Math.PI) / 180);
  for (let k = 0; k < mAfter; k++) {
    if (!isStraight[k]) continue;
    const nk = (k + 1) % mAfter;
    const p0 = snappedPts[k];
    const p1 = snappedPts[nk];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx > 1e-4 && ady <= adx * tanHalfDeg) {
      const yMid = 0.5 * (p0.y + p1.y);
      p0.y = yMid;
      p1.y = yMid;
    } else if (ady > 1e-4 && adx <= ady * tanHalfDeg) {
      const xMid = 0.5 * (p0.x + p1.x);
      p0.x = xMid;
      p1.x = xMid;
    }
  }

  const cornerWin = Math.max(8, Math.min(18, 4.5 * upscaleFactor));
  const sharpCorners = new Set<number>(
    findSharpCorners(pts, CORNER_ANGLE_DEG_THRESHOLD, true, cornerWin),
  );
  const anyStraight = isStraight.some(Boolean);

  const rawOps: FittedCurveOp[] = [];
  let startPt: Point;

  if (!anyStraight && sharpCorners.size === 0) {
    const smoothedLoop = smoothOpenSpanPreservingEndpoints(pts, 5);
    const half = Math.floor(n / 2);
    const kSpan = Math.max(1, Math.min(4, Math.floor(n / 12)));
    const t0 = unitVec(
      smoothedLoop[kSpan].x - smoothedLoop[n - kSpan].x,
      smoothedLoop[kSpan].y - smoothedLoop[n - kSpan].y,
    );
    const tHalf = unitVec(
      smoothedLoop[(half + kSpan) % n].x - smoothedLoop[(half - kSpan + n) % n].x,
      smoothedLoop[(half + kSpan) % n].y - smoothedLoop[(half - kSpan + n) % n].y,
    );
    startPt = smoothedLoop[0];
    rawOps.push(
      ...fitContourSegment(smoothedLoop.slice(0, half + 1), curveFitTol, 0, 4, [
        t0,
        { x: -tHalf.x, y: -tHalf.y },
      ]),
      ...fitContourSegment([...smoothedLoop.slice(half), smoothedLoop[0]], curveFitTol, 0, 4, [
        tHalf,
        { x: -t0.x, y: -t0.y },
      ]),
    );
  } else if (!anyStraight) {
    const sortedSc = Array.from(sharpCorners).sort((a, b) => a - b);
    const startC = sortedSc[0];
    const ptsRot = [...pts.slice(startC), ...pts.slice(0, startC)];
    const cornersRot = sortedSc.map((c) => (c - startC + n) % n).sort((a, b) => a - b);
    startPt = ptsRot[0];
    for (let ci = 0; ci < cornersRot.length; ci++) {
      const a = cornersRot[ci];
      const b = cornersRot[(ci + 1) % cornersRot.length];
      const span = b > a ? ptsRot.slice(a, b + 1) : [...ptsRot.slice(a), ...ptsRot.slice(0, b + 1)];
      rawOps.push(...fitHybridCurveSpanOps(span, curveFitTol, upscaleFactor, geomScaleMm));
    }
  } else {
    const firstS = isStraight.indexOf(true);
    const rotIndices = firstS > 0 ? [...indices.slice(firstS), ...indices.slice(0, firstS)] : indices;
    const rotStraight =
      firstS > 0 ? [...isStraight.slice(firstS), ...isStraight.slice(0, firstS)] : isStraight;
    const rotSnapped =
      firstS > 0 ? [...snappedPts.slice(firstS), ...snappedPts.slice(0, firstS)] : snappedPts;

    startPt = rotSnapped[0];
    let k = 0;
    const minSplitMargin = Math.max(6, Math.round(4 * upscaleFactor));
    while (k < mAfter) {
      if (rotStraight[k]) {
        rawOps.push({ kind: 'L', p: rotSnapped[(k + 1) % mAfter] });
        k++;
      } else {
        const runStartK = k;
        while (k < mAfter && !rotStraight[k]) k++;
        const runEndK = k % mAfter;
        const idxStart = rotIndices[runStartK];
        const idxEnd = rotIndices[runEndK];
        const curvePts = sliceCyclic(pts, idxStart, idxEnd);
        if (curvePts.length >= 2) {
          curvePts[0] = rotSnapped[runStartK];
          curvePts[curvePts.length - 1] = rotSnapped[runEndK];
          const internalSplits: number[] = [];
          for (let pos = minSplitMargin; pos < curvePts.length - minSplitMargin; pos++) {
            const origIdx = (idxStart + pos) % n;
            if (sharpCorners.has(origIdx)) internalSplits.push(pos);
          }
          const splitBounds = [0, ...internalSplits, curvePts.length - 1];
          for (let si = 0; si < splitBounds.length - 1; si++) {
            const subSpan = curvePts.slice(splitBounds[si], splitBounds[si + 1] + 1);
            rawOps.push(...fitHybridCurveSpanOps(subSpan, curveFitTol, upscaleFactor, geomScaleMm));
          }
        }
      }
    }
  }

  const mergedOps: FittedCurveOp[] = [];
  for (const op of rawOps) {
    if (op.kind === 'L' && mergedOps.length > 0 && mergedOps[mergedOps.length - 1].kind === 'L') {
      const prevEnd = mergedOps[mergedOps.length - 1].p;
      const prevStart = mergedOps.length >= 2 ? mergedOps[mergedOps.length - 2].p : startPt;
      const nxtEnd = op.p;
      const v1x = prevEnd.x - prevStart.x;
      const v1y = prevEnd.y - prevStart.y;
      const v2x = nxtEnd.x - prevEnd.x;
      const v2y = nxtEnd.y - prevEnd.y;
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 > 1e-4 && l2 > 1e-4) {
        const cosT = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
        const turnDeg = (Math.acos(cosT) * 180) / Math.PI;
        if (turnDeg < 0.5 && perpendicularDistance(prevEnd, prevStart, nxtEnd) <= 0.3) {
          mergedOps[mergedOps.length - 1] = { kind: 'L', p: nxtEnd };
          continue;
        }
      }
    }
    mergedOps.push(op);
  }

  const segments = fittedCurveOpsToContourSegments(startPt, mergedOps, scaleMm, true);
  const d = contourSegmentsToSvgD(segments, true, decimals);
  const bezierCount = segments.filter((s) => s.kind === 'cubic_bezier').length;
  const arcCount = segments.filter((s) => s.kind === 'circular_arc').length;
  const lineCount = segments.filter((s) => s.kind === 'line').length;
  return { d, segments, bezierCount, arcCount, lineCount };
}

function vectorizeSingleColorContours(
  rawContours: Point[][],
  fillHex: string,
  scaleMm: number,
  minAreaUpscaled: number,
  minPerimUpscaled: number,
  upscaleFactor: number,
  decimals: number,
  contourFilter: ContourFilterMode = 'all',
  geomScaleMm = scaleMm,
  idPrefix = 'clogo',
): {
  circles: CircleEntity[];
  compoundPath: CompoundPathEntity | null;
  embeddedHoleCount: number;
  filteredNoiseCount: number;
} {
  let filteredNoiseCount = 0;
  const validLoops: Array<{
    pts: Point[];
    area: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }> = [];

  for (const pts of rawContours) {
    const perim = perimeter(pts, true);
    const area = polygonArea(pts);
    if (pts.length < 4 || area < minAreaUpscaled || perim < minPerimUpscaled) {
      filteredNoiseCount++;
      continue;
    }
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
    validLoops.push({ pts, area, minX, maxX, minY, maxY });
  }

  if (validLoops.length === 0) {
    return {
      circles: [],
      compoundPath: null,
      embeddedHoleCount: 0,
      filteredNoiseCount,
    };
  }

  const numLoops = validLoops.length;
  const encCounts = new Int32Array(numLoops);
  const hasChildHole = new Uint8Array(numLoops);
  for (let i = 0; i < numLoops; i++) {
    const probe = validLoops[i].pts[0];
    let enc = 0;
    for (let j = 0; j < numLoops; j++) {
      if (i === j || validLoops[j].area <= validLoops[i].area) continue;
      const outer = validLoops[j];
      if (probe.x < outer.minX || probe.x > outer.maxX || probe.y < outer.minY || probe.y > outer.maxY) {
        continue;
      }
      if (pointInPolygon(probe, outer.pts)) {
        enc++;
        hasChildHole[j] = 1;
      }
    }
    encCounts[i] = enc;
  }

  const circles: CircleEntity[] = [];
  const subpaths: ContourEntity[] = [];
  const compId = `${idPrefix}-cmp`;
  let embeddedHoleCount = 0;

  for (let i = 0; i < numLoops; i++) {
    const { pts } = validLoops[i];
    const isHole = encCounts[i] % 2 === 1;
    if (contourFilter === 'outer_only' && isHole) continue;
    if (contourFilter === 'inner_only' && !isHole) continue;
    if (isHole) embeddedHoleCount++;

    if (!isHole && !hasChildHole[i]) {
      const smoothPoly = approxPolyDp(pts, true, Math.max(0.65, 0.35 * upscaleFactor));
      const smoothArea = polygonArea(smoothPoly);
      const smoothPerim = perimeter(smoothPoly, true);
      const circularity =
        smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;
      if (circularity > 0.88 && findSharpCorners(pts, 35, true).length === 0) {
        const fit = fitCircleTaubin(pts);
        if (
          fit &&
          fit.r >= 4 &&
          fit.maxError <= Math.max(1.4, fit.r * 0.025) &&
          fit.rmsError <= Math.max(0.85, fit.r * 0.015)
        ) {
          circles.push(
            createCircleEntity(`${idPrefix}-c-${circles.length + 1}`, {
              cx: fit.cx * scaleMm,
              cy: fit.cy * scaleMm,
              r: fit.r * scaleMm,
              layer: 'outer_perimeter',
              fill: fillHex,
              stroke: 'none',
            }, {
              confidence: circleFitConfidence(fit),
            }),
          );
          continue;
        }
      }
    }

    const fitted = fitClosedContourHybrid(pts, scaleMm, decimals, upscaleFactor, geomScaleMm);
    if (fitted.segments.length > 0) {
      subpaths.push({
        id: `${compId}-sp${subpaths.length + 1}`,
        kind: 'contour',
        layer: 'outer_perimeter',
        parentId: compId,
        closed: true,
        segments: fitted.segments,
        semantic: { role: isHole ? 'inner_pocket' : 'outer_boundary' },
        manufacturing: {
          layer: 'outer_perimeter',
          operationType: 'cut_outer',
          fill: fillHex,
          fillRule: 'evenodd',
          stroke: 'none',
          kerfSide: 'outside',
        },
      });
    }
  }

  if (subpaths.length === 0 && circles.length === 0) {
    return {
      circles: [],
      compoundPath: null,
      embeddedHoleCount: 0,
      filteredNoiseCount,
    };
  }

  const compoundPath: CompoundPathEntity | null =
    subpaths.length > 0
      ? {
          id: compId,
          kind: 'compound_path',
          layer: 'outer_perimeter',
          fillRule: 'evenodd',
          subpaths,
          semantic: { role: 'compound' },
          manufacturing: {
            layer: 'outer_perimeter',
            operationType: 'cut_outer',
            fill: fillHex,
            fillRule: 'evenodd',
            stroke: 'none',
            kerfSide: 'outside',
          },
        }
      : null;

  return {
    circles,
    compoundPath,
    embeddedHoleCount,
    filteredNoiseCount,
  };
}

function vectorizeContourLogoMode(
  preprocessed: CncPreprocessResult,
  scaleMm: number,
  minAreaPx2: number,
  maxColors: number,
  decimals: number,
  contourFilter: ContourFilterMode = 'all',
  geomScaleMm = scaleMm,
): {
  entities: PrimitiveGeometryEntity[];
  embeddedHoleCount: number;
  filteredNoiseCount: number;
  paletteColors: string[];
} {
  const minAreaUpscaled = Math.max(4, minAreaPx2 * preprocessed.upscaleFactor * preprocessed.upscaleFactor);
  const minPerimUpscaled = Math.max(8, 2.8 * Math.sqrt(minAreaUpscaled));

  const entities: PrimitiveGeometryEntity[] = [];
  let embeddedHoleCount = 0;
  let filteredNoiseCount = 0;
  const paletteColors: string[] = [];

  if (preprocessed.isColorImage && preprocessed.smoothedRgb) {
    const quant = quantizeDominantColors(
      preprocessed.smoothedRgb,
      preprocessed.width,
      preprocessed.height,
      maxColors,
      minAreaPx2,
      preprocessed.upscaleFactor,
    );

    const isSingleDark =
      quant.clusters.length === 1 && quant.clusters[0].hex === '#000000';

    if (!isSingleDark && quant.clusters.length >= 1) {
      for (let cIdx = 0; cIdx < quant.clusters.length; cIdx++) {
        const cluster = quant.clusters[cIdx];
        const field = buildColorDistanceField(
          preprocessed.smoothedRgb,
          preprocessed.width,
          preprocessed.height,
          cIdx,
          quant.clusters,
          quant.bgColor,
        );
        const rawContours = findSubpixelContours(
          field,
          preprocessed.width,
          preprocessed.height,
          0,
          -100,
        );
        const layerOut = vectorizeSingleColorContours(
          rawContours,
          cluster.hex,
          scaleMm,
          minAreaUpscaled,
          minPerimUpscaled,
          preprocessed.upscaleFactor,
          decimals,
          contourFilter,
          geomScaleMm,
          `clogo-c${cIdx + 1}`,
        );
        embeddedHoleCount += layerOut.embeddedHoleCount;
        filteredNoiseCount += layerOut.filteredNoiseCount;
        if (layerOut.circles.length > 0) entities.push(...layerOut.circles);
        if (layerOut.compoundPath) entities.push(layerOut.compoundPath);
        if (layerOut.compoundPath || layerOut.circles.length > 0) {
          paletteColors.push(cluster.hex);
        }
      }

      if (entities.length > 0) {
        return {
          entities,
          embeddedHoleCount,
          filteredNoiseCount,
          paletteColors,
        };
      }
    }
  }

  const rawContours = findSubpixelContours(
    preprocessed.inkField,
    preprocessed.width,
    preprocessed.height,
    preprocessed.isoLevel,
    0,
  );
  const monoOut = vectorizeSingleColorContours(
    rawContours,
    '#000000',
    scaleMm,
    minAreaUpscaled,
    minPerimUpscaled,
    preprocessed.upscaleFactor,
    decimals,
    contourFilter,
    geomScaleMm,
    'clogo-mono',
  );
  if (monoOut.circles.length > 0) entities.push(...monoOut.circles);
  if (monoOut.compoundPath) entities.push(monoOut.compoundPath);
  if (monoOut.compoundPath || monoOut.circles.length > 0) paletteColors.push('#000000');

  return {
    entities,
    embeddedHoleCount: monoOut.embeddedHoleCount,
    filteredNoiseCount: filteredNoiseCount + monoOut.filteredNoiseCount,
    paletteColors,
  };
}

export function vectorizeCncRaster(
  source: RasterBuffer,
  targetWidthMm = 500,
  mode: EngineMode = 'auto',
  cachedPreprocessed?: CncPreprocessResult,
  options: VectorizeOptions = {},
): CncVectorResult {
  if (!(targetWidthMm > 0)) {
    throw new Error('Target Physical Width (mm) must be greater than 0.');
  }
  const t0 = performance.now();

  const preserveNativeResolution = options.preserveNativeResolution ?? true;
  const maxDirectPx = Math.max(1024, options.maxDirectPx ?? 2800);
  const enableTiling = options.enableTiling ?? true;
  const longestNative = Math.max(source.width, source.height);

  if (
    !cachedPreprocessed &&
    !options._insideTileRun &&
    preserveNativeResolution &&
    enableTiling &&
    longestNative > maxDirectPx
  ) {
    return vectorizeTiledNative({
      source,
      targetWidthMm,
      mode,
      options,
      vectorizeTileFn: vectorizeCncRaster,
    });
  }

  const minAreaPx2 = Math.max(0, options.minAreaPx2 ?? computeAutoMinAreaPx2(source.width, source.height));
  const maxColors = Math.max(1, Math.min(12, options.maxColors ?? 6));
  const angleSnap = options.angleSnap ?? true;
  const snapHoleDiameters = options.snapHoleDiameters ?? true;
  const polygonalToleranceMm = Math.max(0.01, options.polygonalToleranceMm ?? 0.05);
  const symmetryMode: SymmetryMode = options.symmetryMode ?? 'none';
  const autoGridSnap = options.autoGridSnap ?? true;
  const kerfMm = Math.max(0.05, options.kerfMm ?? 0.2);
  const minBridgeMm = Math.max(0.1, options.minBridgeMm ?? 1.0);
  const minHoleMm = Math.max(0.1, options.minHoleMm ?? 0.8);
  const hollowStrokeDetection = options.hollowStrokeDetection ?? true;
  const skipContourView = options.skipContourView ?? false;
  const contourFilter: ContourFilterMode = options.contourFilter ?? 'all';
  const normalizeRepeated = options.normalizeRepeatedShapes ?? false;

  const preprocessed =
    cachedPreprocessed &&
    (options.smoothingRadiusPx === undefined ||
      Math.abs(cachedPreprocessed.smoothingRadiusPx - options.smoothingRadiusPx) < 1e-4)
      ? cachedPreprocessed
      : preprocessForCnc(source, {
          targetLongestPx: 900,
          maxUpscaledPx: 2000,
          smoothingRadiusPx: options.smoothingRadiusPx,
          preserveNativeResolution,
          skipResampling: options.skipResampling ?? false,
          sharpenMode: options.sharpenMode ?? 'off',
          sharpenAmount: options.sharpenAmount,
          sourceMetadata: options.sourceMetadata,
        });
  const smoothingRadiusPx = preprocessed.smoothingRadiusPx;

  const distinctColorCount =
    mode === 'auto' && preprocessed.isColorImage && preprocessed.smoothedRgb
      ? countDistinctForegroundColors(
          preprocessed.smoothedRgb,
          preprocessed.width,
          preprocessed.height,
          preprocessed.upscaleFactor,
        )
      : 1;

  const resolvedMode: ResolvedMode =
    mode === 'auto'
      ? detectEngineMode(
          preprocessed.binaryMask,
          preprocessed.edt,
          preprocessed.width,
          preprocessed.height,
          preprocessed.isColorImage,
          distinctColorCount,
          preprocessed.inkField,
          preprocessed.isoLevel,
        )
      : mode;

  const decimals = resolvedMode === 'contour_logo' ? 2 : 3;
  const scaleMm = targetWidthMm / preprocessed.width;
  const heightMm = preprocessed.height * scaleMm;
  const geomScaleMm = Math.max(
    100 / Math.max(1, preprocessed.width),
    Math.min(scaleMm, 160 / Math.max(1, preprocessed.width)),
  );
  const lineArtInfo = classifyLineArtVsFill(
    preprocessed.binaryMask,
    preprocessed.edt,
    preprocessed.width,
    preprocessed.height,
    geomScaleMm,
    resolvedMode,
    resolvedMode === 'contour_logo' || distinctColorCount >= 3,
  );

  let canonicalPrimitives: PrimitiveGeometryEntity[] = [];
  let regionalExtraEntities: GeometryEntity[] | null = null;
  let regionalRelationships: GeometryRelationship[] = [];
  let regionalAnalysis: RegionalAnalysisSummary | undefined;
  let cadClosedContours: ContourEntity[] = [];
  let dedupedSegments = 0;
  let embeddedHoleCount = 0;
  let filteredNoiseCount = 0;
  let paletteColors: string[] = [];
  let autoGridDetected: { cols: number; rows: number; dxMm: number; dyMm: number } | null = null;
  let hollowTextDetected = false;
  let cadSeq = 1;

  const shouldRunRegional =
    (options.regionalAnalysis ?? mode === 'auto') &&
    resolvedMode !== 'contour_logo' &&
    !(preprocessed.isColorImage && distinctColorCount >= 3);

  const regionalOut = shouldRunRegional
    ? analyzeAndReconstructRegions({
        preprocessed,
        globalPrior: resolvedMode,
        scaleMm,
        geomScaleMm,
        minAreaPx2,
        decimals,
        polygonalToleranceMm,
        angleSnap,
        snapHoleDiameters,
        hollowStrokeDetection,
        forceRegionalMerge: options.forceRegionalMerge,
        enablePatternEngine: options.enablePatternEngine ?? true,
        disabledPatternGroupIds: options.disabledPatternGroupIds ?? [],
        toolkit: {
          extractOrderedContainmentLoops,
          extractSkeletonChains,
          refineSkeletonChainSubpixel,
          approxPolyDp,
          polygonArea,
          perimeter,
          pointInPolygon,
          findSharpCorners,
          fitOrganicClosedLoop,
          buildPathWithArcs,
          fitClosedContourHybrid,
          pointsToContourSegments,
          buildCanonicalContourEntity,
          circleFitConfidence,
          enrichPrimitiveEntityMetadata,
        },
      })
    : null;

  if (regionalOut) {
    regionalAnalysis = regionalOut.summary;
  }

  if (regionalOut?.reconstruction) {
    regionalExtraEntities = regionalOut.reconstruction.entities;
    regionalRelationships = regionalOut.reconstruction.relationships;
    filteredNoiseCount = regionalOut.reconstruction.filteredNoiseCount;
    dedupedSegments = regionalOut.reconstruction.dedupedSegments;
    hollowTextDetected = regionalOut.reconstruction.hollowTextDetected;
  } else if (resolvedMode === 'contour_logo') {
    const contourOut = vectorizeContourLogoMode(
      preprocessed,
      scaleMm,
      minAreaPx2,
      maxColors,
      decimals,
      contourFilter,
      geomScaleMm,
    );
    canonicalPrimitives = contourOut.entities;
    embeddedHoleCount = contourOut.embeddedHoleCount;
    filteredNoiseCount = contourOut.filteredNoiseCount;
    paletteColors = contourOut.paletteColors;
  } else if (resolvedMode === 'organic_curve') {
    const orgOut = vectorizeOrganicCurveMode(
      preprocessed,
      scaleMm,
      minAreaPx2,
      decimals,
      angleSnap,
      snapHoleDiameters,
      geomScaleMm,
    );
    canonicalPrimitives = orgOut.entities;
    filteredNoiseCount = orgOut.filteredNoiseCount;
  } else if (resolvedMode === 'polygonal_fretwork') {
    const polyOut = vectorizePolygonalFretworkMode(
      preprocessed,
      scaleMm,
      minAreaPx2,
      decimals,
      polygonalToleranceMm,
      angleSnap,
      snapHoleDiameters,
      autoGridSnap,
      lineArtInfo.isLineArt,
      lineArtInfo.estimatedStrokeWidthMm,
      hollowStrokeDetection,
      normalizeRepeated,
      geomScaleMm,
    );
    canonicalPrimitives = polyOut.entities;
    dedupedSegments = polyOut.dedupedSegments;
    filteredNoiseCount = polyOut.filteredNoiseCount;
    autoGridDetected = polyOut.autoGridDetected;
    hollowTextDetected = polyOut.hollowTextDetected;
  } else {
    // Stage 2A (CAD Centerline): Toggleable Hollow / Outlined Double-Wall Typography handling
    const preLoopsOut = extractOrderedContainmentLoops(preprocessed, minAreaPx2, geomScaleMm);
    const hollowInfo = hollowStrokeDetection
      ? detectHollowOutlinedStrokes(preLoopsOut.loops, geomScaleMm)
      : {
          isHollowOutlined: false,
          hollowOuterIndices: [] as number[],
          suppressedIndices: new Set<number>(),
          collapsedMidlines: new Map<number, Point[]>(),
          meanWallOffsetMm: 0,
        };
    hollowTextDetected = hollowInfo.isHollowOutlined;

    const epsClosed = Math.max(1.4, 0.9 * preprocessed.upscaleFactor);
    const epsOpen = Math.max(1.2, 0.8 * preprocessed.upscaleFactor);

    interface PendingCadPoly {
      kind: 'closed' | 'open';
      pts: Point[];
      isOuter?: boolean;
      layer: CncLayerName;
      dashed?: boolean;
      isTypography?: boolean;
    }
    const pendingCadPolys: PendingCadPoly[] = [];
    let closedLoops: Array<{ points: Point[]; area: number }> = [];
    let openChains: Point[][] = [];
    let collapsedDashes: Point[][] = [];

    if (hollowStrokeDetection && hollowInfo.isHollowOutlined) {
      // Compute true medial axis down the center of hollow letter strokes (outer glyph filled minus true counter cavities)
      const loops = preLoopsOut.loops;
      const childrenOf: number[][] = Array.from({ length: loops.length }, () => []);
      for (let i = 0; i < loops.length; i++) {
        if (loops[i].parentIdx >= 0) childrenOf[loops[i].parentIdx].push(i);
      }

      const rasterizePolygonMask = (
        poly: Point[],
        mask: Uint8Array,
        w: number,
        h: number,
        fillVal: 0 | 1,
      ) => {
        if (poly.length < 3) return;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const p of poly) {
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        const y0 = Math.max(0, Math.floor(minY));
        const y1 = Math.min(h - 1, Math.ceil(maxY));
        for (let y = y0; y <= y1; y++) {
          const sy = y + 0.5;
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
          for (let m = 0; m + 1 < xs.length; m += 2) {
            const xStart = Math.max(0, Math.ceil(xs[m] - 0.5));
            const xEnd = Math.min(w - 1, Math.floor(xs[m + 1] - 0.5));
            const row = y * w;
            for (let x = xStart; x <= xEnd; x++) mask[row + x] = fillVal;
          }
        }
      };

      const filledGlyphMask = new Uint8Array(preprocessed.width * preprocessed.height);
      const hollowRootSet = new Set(hollowInfo.hollowOuterIndices);
      for (let idx = 0; idx < loops.length; idx++) {
        const item = loops[idx];
        if (!item.isOuter) continue;
        if (hollowRootSet.has(idx)) {
          const cList = childrenOf[idx];
          const outerPoly = hollowInfo.collapsedMidlines.get(idx) ?? item.pts;
          const allLeafWireframe =
            cList.length >= 2 && cList.every((c) => childrenOf[c].length === 0);
          const singleConvexRing =
            cList.length === 1 &&
            childrenOf[cList[0]].length === 0 &&
            item.area / Math.max(1, item.bboxArea) > 0.86 &&
            loops[cList[0]].area / Math.max(1, loops[cList[0]].bboxArea) > 0.86 &&
            (item.maxX - item.minX) / Math.max(1e-5, item.maxY - item.minY) >= 0.45 &&
            (item.maxX - item.minX) / Math.max(1e-5, item.maxY - item.minY) <= 2.2;

          rasterizePolygonMask(
            singleConvexRing ? item.pts : outerPoly,
            filledGlyphMask,
            preprocessed.width,
            preprocessed.height,
            1,
          );
          if (singleConvexRing || allLeafWireframe) {
            for (const c of cList) {
              rasterizePolygonMask(
                loops[c].pts,
                filledGlyphMask,
                preprocessed.width,
                preprocessed.height,
                0,
              );
            }
          } else {
            // Subtract genuine enclosed counter holes (depth >= 2 inside hollow outline) so D/O/Q/A rings stay open
            const subtractNestedCounters = (nodeIdx: number, depth: number) => {
              for (const childIdx of childrenOf[nodeIdx]) {
                if (depth >= 2 && childrenOf[childIdx].length === 0) {
                  rasterizePolygonMask(
                    loops[childIdx].pts,
                    filledGlyphMask,
                    preprocessed.width,
                    preprocessed.height,
                    0,
                  );
                } else {
                  subtractNestedCounters(childIdx, depth + 1);
                }
              }
            };
            subtractNestedCounters(idx, 1);
          }
        } else {
          // Solid outer glyph / shape in the same drawing
          rasterizePolygonMask(item.pts, filledGlyphMask, preprocessed.width, preprocessed.height, 1);
          for (const c of childrenOf[idx]) {
            rasterizePolygonMask(loops[c].pts, filledGlyphMask, preprocessed.width, preprocessed.height, 0);
          }
        }
      }

      const glyphEdt = computeEuclideanDistanceTransform(
        filledGlyphMask,
        preprocessed.width,
        preprocessed.height,
      );
      const skel = extractEdtRidgeSkeleton(
        filledGlyphMask,
        glyphEdt,
        preprocessed.width,
        preprocessed.height,
      );
      const rawChains = extractSkeletonChains(skel, preprocessed.width, preprocessed.height);
      const minSpurLenPx = Math.min(10 * preprocessed.upscaleFactor, 1.35 / Math.max(1e-5, geomScaleMm));
      const chains = pruneSkeletonSpurs(rawChains, minSpurLenPx);

      const minAreaUpscaled = minAreaPx2 * preprocessed.upscaleFactor * preprocessed.upscaleFactor;
      const minClosedPerimPx =
        minAreaPx2 > 0
          ? Math.max(8, 2.5 * Math.sqrt(minAreaUpscaled))
          : Math.max(6, 4 * preprocessed.upscaleFactor);
      const minOpenLenPx = Math.max(6, 3.5 * preprocessed.upscaleFactor);

      for (const chain of chains) {
        const refined = refineSkeletonChainSubpixel(
          chain.points,
          chain.closed,
          glyphEdt,
          preprocessed.inkField,
          preprocessed.width,
          preprocessed.height,
        );
        const len = perimeter(refined, chain.closed);
        if (chain.closed) {
          const area = polygonArea(refined);
          if (refined.length < 4 || area < minAreaUpscaled || len < minClosedPerimPx) {
            filteredNoiseCount++;
            continue;
          }
          closedLoops.push({ points: refined, area });
        } else {
          if (len < minOpenLenPx) {
            filteredNoiseCount++;
            continue;
          }
          openChains.push(refined);
        }
      }

      openChains = mergeParallelStrokePaths(openChains, lineArtInfo.estimatedStrokeWidthPx, false);
      closedLoops.sort((a, b) => b.area - a.area);
      const closedLoopBoxes = closedLoops.map((l) => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const p of l.points) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        return { minX, maxX, minY, maxY };
      });
      const loopDepths = new Int32Array(closedLoops.length);
      for (let i = 0; i < closedLoops.length; i++) {
        const probe = closedLoops[i].points[0];
        let d = 0;
        for (let j = 0; j < i; j++) {
          const b = closedLoopBoxes[j];
          if (probe.x >= b.minX && probe.x <= b.maxX && probe.y >= b.minY && probe.y <= b.maxY) {
            if (pointInPolygon(probe, closedLoops[j].points)) d++;
          }
        }
        loopDepths[i] = d;
      }

      for (let idx = 0; idx < closedLoops.length; idx++) {
        const { points, area } = closedLoops[idx];
        const isOuter = loopDepths[idx] === 0;
        const layer: CncLayerName = isOuter ? 'outer_perimeter' : 'inner_pockets';
        const winding: 'ccw' | 'cw' = isOuter ? 'ccw' : 'cw';
        const loopEps = simplifySmallGlyphEps(points, area, geomScaleMm, epsClosed);

        const smoothPoly = approxPolyDp(
          points,
          true,
          Math.max(0.75, 0.45 * preprocessed.upscaleFactor),
        );
        const smoothArea = polygonArea(smoothPoly);
        const smoothPerim = perimeter(smoothPoly, true);
        const circularity =
          smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;

        if (circularity > 0.9) {
          const fit = fitCircleTaubin(points);
          if (fit && fit.maxError <= Math.max(2.2, fit.r * 0.05)) {
            let rMm = fit.r * scaleMm;
            let snappedFromMm: number | undefined;
            if (snapHoleDiameters && !isOuter) {
              const snapped = snapMetricHoleDiameter(rMm, 0.15);
              if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
              rMm = snapped.radiusMm;
            }
            const circle: CncCircle = {
              cx: fit.cx * scaleMm,
              cy: fit.cy * scaleMm,
              r: rMm,
              layer,
              isTypography: true,
            };
            canonicalPrimitives.push(
              createCircleEntity(`cad-c-${cadSeq++}`, circle, {
                confidence: circleFitConfidence(fit),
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
              }),
            );
            continue;
          }
        }

        const built = buildPathWithArcs(
          points,
          true,
          scaleMm,
          loopEps,
          preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          winding,
          false,
          geomScaleMm,
        );
        if (built.polyPoints && built.polyPoints.length >= 3) {
          pendingCadPolys.push({
            kind: 'closed',
            pts: built.polyPoints,
            isOuter,
            layer,
            isTypography: true,
          });
        } else if (built.segments.length > 0) {
          const cnt = buildCanonicalContourEntity({
            id: `cad-p-${cadSeq++}`,
            segments: built.segments,
            closed: true,
            layer,
            winding,
            isTypography: true,
          });
          if (cnt) {
            canonicalPrimitives.push(cnt);
            cadClosedContours.push(cnt);
          }
        }
      }
    } else {
      // Standard EDT ridge extraction + spur pruning + primitives + hidden lines
      const skel = extractEdtRidgeSkeleton(
        preprocessed.binaryMask,
        preprocessed.edt,
        preprocessed.width,
        preprocessed.height,
      );
      const rawChains = extractSkeletonChains(skel, preprocessed.width, preprocessed.height);
      const minSpurLenPx = Math.min(10 * preprocessed.upscaleFactor, 1.35 / Math.max(1e-5, geomScaleMm));
      const chains = pruneSkeletonSpurs(rawChains, minSpurLenPx);

      const minAreaUpscaled = minAreaPx2 * preprocessed.upscaleFactor * preprocessed.upscaleFactor;
      const minClosedPerimPx =
        minAreaPx2 > 0
          ? Math.max(8, 2.5 * Math.sqrt(minAreaUpscaled))
          : Math.max(6, 4 * preprocessed.upscaleFactor);
      const preTextOpenLenPx = Math.max(4.5, 2.5 * preprocessed.upscaleFactor);
      const minOpenLenPx = Math.max(6, 3.5 * preprocessed.upscaleFactor);

      for (const chain of chains) {
        const refined = refineSkeletonChainSubpixel(
          chain.points,
          chain.closed,
          preprocessed.edt,
          preprocessed.inkField,
          preprocessed.width,
          preprocessed.height,
        );
        const len = perimeter(refined, chain.closed);
        if (chain.closed) {
          const area = polygonArea(refined);
          if (refined.length < 4 || area < minAreaUpscaled || len < minClosedPerimPx) {
            filteredNoiseCount++;
            continue;
          }
          closedLoops.push({ points: refined, area });
        } else {
          if (len < preTextOpenLenPx) {
            filteredNoiseCount++;
            continue;
          }
          openChains.push(refined);
        }
      }

      const dashOut = collapseThinDashLoops(closedLoops, geomScaleMm);
      closedLoops = hollowStrokeDetection
        ? collapseHollowSkeletonLoops(dashOut.remainingLoops, geomScaleMm)
        : dashOut.remainingLoops;
      collapsedDashes = dashOut.collapsedDashes;
      openChains = mergeParallelStrokePaths(openChains, lineArtInfo.estimatedStrokeWidthPx, false);

      // Topological nesting depth to separate outer_perimeter (even depth) vs inner_pockets (odd depth)
      closedLoops.sort((a, b) => b.area - a.area);
      const closedLoopBoxes = closedLoops.map((l) => {
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (const p of l.points) {
          if (p.x < minX) minX = p.x;
          if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.y > maxY) maxY = p.y;
        }
        return { minX, maxX, minY, maxY };
      });
      const loopDepths = new Int32Array(closedLoops.length);
      for (let i = 0; i < closedLoops.length; i++) {
        const probe = closedLoops[i].points[0];
        let d = 0;
        for (let j = 0; j < i; j++) {
          const b = closedLoopBoxes[j];
          if (probe.x >= b.minX && probe.x <= b.maxX && probe.y >= b.minY && probe.y <= b.maxY) {
            if (pointInPolygon(probe, closedLoops[j].points)) d++;
          }
        }
        loopDepths[i] = d;
      }

      // Horizontal Text Row Protection across closed glyph contours + open glyph strokes
      const computePtsBbox = (pts: Point[]) => {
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
      const textBboxes = [
        ...closedLoops.map((l, idx) => ({
          ...computePtsBbox(l.points),
          isOuter: loopDepths[idx] === 0,
        })),
        ...openChains.map((pts) => ({
          ...computePtsBbox(pts),
          isOuter: true,
        })),
      ];
      const textRowSet = detectHorizontalTextRowIndices(
        textBboxes,
        geomScaleMm,
        preprocessed.upscaleFactor,
      );

      // Filter isolated ultra-short non-text open fragments, while keeping valid short text strokes
      const openTextOffset = closedLoops.length;
      const openIsTypography: boolean[] = [];
      const keptOpenChains: Point[][] = [];
      for (let oi = 0; oi < openChains.length; oi++) {
        const ch = openChains[oi];
        const inTextRow = textRowSet.has(openTextOffset + oi);
        if (!inTextRow && perimeter(ch, false) < minOpenLenPx) {
          filteredNoiseCount++;
          continue;
        }
        keptOpenChains.push(ch);
        openIsTypography.push(inTextRow);
      }
      openChains = keptOpenChains;

      const maxCadOuterMm2 =
        closedLoops.reduce((mx, l, idx) => (loopDepths[idx] === 0 && l.area > mx ? l.area : mx), 0) *
        geomScaleMm *
        geomScaleMm;
      const hasLargerCadOuter = maxCadOuterMm2 >= 25.0;

      for (let idx = 0; idx < closedLoops.length; idx++) {
        const { points, area } = closedLoops[idx];
        const isOuter = loopDepths[idx] === 0;
        const isProtectedText = textRowSet.has(idx);
        if (
          isMicroFeatureLoop(points, area, geomScaleMm, isOuter, hasLargerCadOuter, {
            isProtectedText,
          })
        ) {
          filteredNoiseCount++;
          continue;
        }
        const layer: CncLayerName = isOuter ? 'outer_perimeter' : 'inner_pockets';
        const winding: 'ccw' | 'cw' = isOuter ? 'ccw' : 'cw';
        const loopEps = simplifySmallGlyphEps(points, area, geomScaleMm, epsClosed);

        const smoothPoly = approxPolyDp(
          points,
          true,
          Math.max(0.75, 0.45 * preprocessed.upscaleFactor),
        );
        const smoothArea = polygonArea(smoothPoly);
        const smoothPerim = perimeter(smoothPoly, true);
        const circularity =
          smoothPerim > 0 ? (4 * Math.PI * smoothArea) / (smoothPerim * smoothPerim) : 0;

        if (circularity > 0.9) {
          const fit = fitCircleTaubin(points);
          if (fit && fit.maxError <= Math.max(2.2, fit.r * 0.05)) {
            let rMm = fit.r * scaleMm;
            let snappedFromMm: number | undefined;
            if (snapHoleDiameters && !isOuter) {
              const snapped = snapMetricHoleDiameter(rMm, 0.15);
              if (snapped.snappedDiameterMm !== null) snappedFromMm = rMm * 2;
              rMm = snapped.radiusMm;
            }
            const circle: CncCircle = {
              cx: fit.cx * scaleMm,
              cy: fit.cy * scaleMm,
              r: rMm,
              layer,
              ...(isProtectedText ? { isTypography: true } : {}),
            };
            canonicalPrimitives.push(
              createCircleEntity(`cad-c-${cadSeq++}`, circle, {
                confidence: circleFitConfidence(fit),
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
              }),
            );
            continue;
          }
        }

        const built = buildPathWithArcs(
          points,
          true,
          scaleMm,
          loopEps,
          preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          winding,
          false, // Ban Cubic Beziers in CAD Centerline mode
          geomScaleMm,
        );
        if (built.polyPoints && built.polyPoints.length >= 3) {
          pendingCadPolys.push({
            kind: 'closed',
            pts: built.polyPoints,
            isOuter,
            layer,
            ...(isProtectedText ? { isTypography: true } : {}),
          });
        } else if (built.segments.length > 0) {
          const cnt = buildCanonicalContourEntity({
            id: `cad-p-${cadSeq++}`,
            segments: built.segments,
            closed: true,
            layer,
            winding,
            isTypography: isProtectedText,
          });
          if (cnt) {
            canonicalPrimitives.push(cnt);
            cadClosedContours.push(cnt);
          }
        }
      }

      const classifiedOpen = classifyDashedHiddenChains(openChains, geomScaleMm);
      const rawCenterlines: ContourEntity[] = [];
      for (let ci = 0; ci < classifiedOpen.length; ci++) {
        const ch = classifiedOpen[ci];
        const isText = openIsTypography[ci];
        const built = buildPathWithArcs(
          ch.pointsPx,
          false,
          scaleMm,
          epsOpen,
          preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          undefined,
          false, // Ban Cubic Beziers in CAD Centerline mode
          geomScaleMm,
        );
        if (built.polyPoints && built.polyPoints.length >= 2) {
          pendingCadPolys.push({
            kind: 'open',
            pts: built.polyPoints,
            layer: 'centerlines_score',
            dashed: ch.dashed,
            ...(isText ? { isTypography: true } : {}),
          });
        } else if (built.segments.length > 0) {
          const cnt = buildCanonicalContourEntity({
            id: `cad-cl-${cadSeq++}`,
            segments: built.segments,
            closed: false,
            layer: 'centerlines_score',
            dashed: ch.dashed,
            isTypography: isText,
          });
          if (cnt) rawCenterlines.push(cnt);
        }
      }

      if (pendingCadPolys.length > 0) {
        const maxMicroCadPx = Math.max(
          0.35 / Math.max(1e-5, geomScaleMm),
          Math.min(0.85 / Math.max(1e-5, geomScaleMm), 5.2 * preprocessed.upscaleFactor),
        );
        const minNeighborCadPx = Math.max(
          6.0 * preprocessed.upscaleFactor,
          1.5 / Math.max(1e-5, geomScaleMm),
        );
        const aligned = alignGlobalCollinearPolygons(
          pendingCadPolys.map((p) => ({ pts: p.pts, closed: p.kind === 'closed' })),
          geomScaleMm,
          angleSnap,
          Math.max(4.0, 2.0 * preprocessed.upscaleFactor),
        );
        for (let i = 0; i < pendingCadPolys.length; i++) {
          const meta = pendingCadPolys[i];
          const deBeveled = angleSnap
            ? snapNearOrthoCorners(
                collapseOrthoCornerAntialiasing(
                  aligned[i],
                  meta.kind === 'closed',
                  geomScaleMm,
                  preprocessed.upscaleFactor,
                ),
                meta.kind === 'closed',
                preprocessed.upscaleFactor,
                4.5,
              )
            : aligned[i];
          const weldedPts = snapSharpApexIntersections(
            weldCornerVertices(
              deBeveled,
              meta.kind === 'closed',
              maxMicroCadPx,
              minNeighborCadPx,
            ),
            meta.kind === 'closed',
            geomScaleMm,
            preprocessed.upscaleFactor,
          );
          const segs = pointsToContourSegments(weldedPts, scaleMm, meta.kind === 'closed');
          if (segs.length > 0) {
            if (meta.kind === 'closed') {
              const cnt = buildCanonicalContourEntity({
                id: `cad-p-${cadSeq++}`,
                segments: segs,
                closed: true,
                layer: meta.layer,
                winding: meta.isOuter ? 'ccw' : 'cw',
                isTypography: meta.isTypography,
              });
              if (cnt) {
                canonicalPrimitives.push(cnt);
                cadClosedContours.push(cnt);
              }
            } else {
              const cnt = buildCanonicalContourEntity({
                id: `cad-cl-${cadSeq++}`,
                segments: segs,
                closed: false,
                layer: meta.layer,
                dashed: meta.dashed,
                isTypography: meta.isTypography,
              });
              if (cnt) rawCenterlines.push(cnt);
            }
          }
        }
      }

      for (const dashPts of collapsedDashes) {
        const segs = pointsToContourSegments(dashPts, scaleMm, false);
        const cnt = buildCanonicalContourEntity({
          id: `cad-cl-${cadSeq++}`,
          segments: segs,
          closed: false,
          layer: 'centerlines_score',
          dashed: true,
        });
        if (cnt) rawCenterlines.push(cnt);
      }

      const dedup = deduplicateCenterlineEntities(cadClosedContours, rawCenterlines, 0.02);
      canonicalPrimitives.push(...dedup.kept);
      dedupedSegments = dedup.dedupedCount;
    }

    if (hollowStrokeDetection && hollowInfo.isHollowOutlined) {
      const classifiedOpen = classifyDashedHiddenChains(openChains, geomScaleMm);
      const rawCenterlines: ContourEntity[] = [];
      for (const ch of classifiedOpen) {
        const built = buildPathWithArcs(
          ch.pointsPx,
          false,
          scaleMm,
          epsOpen,
          preprocessed.upscaleFactor,
          decimals,
          angleSnap,
          undefined,
          false, // Ban Cubic Beziers in CAD Centerline mode
          geomScaleMm,
        );
        if (built.polyPoints && built.polyPoints.length >= 2) {
          pendingCadPolys.push({
            kind: 'open',
            pts: built.polyPoints,
            layer: 'centerlines_score',
            dashed: ch.dashed,
            isTypography: true,
          });
        } else if (built.segments.length > 0) {
          const cnt = buildCanonicalContourEntity({
            id: `cad-cl-${cadSeq++}`,
            segments: built.segments,
            closed: false,
            layer: 'centerlines_score',
            dashed: ch.dashed,
            isTypography: true,
          });
          if (cnt) rawCenterlines.push(cnt);
        }
      }

      if (pendingCadPolys.length > 0) {
        const maxMicroCadPx = Math.max(
          0.35 / Math.max(1e-5, geomScaleMm),
          Math.min(0.85 / Math.max(1e-5, geomScaleMm), 5.2 * preprocessed.upscaleFactor),
        );
        const minNeighborCadPx = Math.max(
          6.0 * preprocessed.upscaleFactor,
          1.5 / Math.max(1e-5, geomScaleMm),
        );
        const aligned = alignGlobalCollinearPolygons(
          pendingCadPolys.map((p) => ({ pts: p.pts, closed: p.kind === 'closed' })),
          geomScaleMm,
          angleSnap,
          Math.max(4.0, 2.0 * preprocessed.upscaleFactor),
        );
        for (let i = 0; i < pendingCadPolys.length; i++) {
          const meta = pendingCadPolys[i];
          const deBeveled = angleSnap
            ? snapNearOrthoCorners(
                collapseOrthoCornerAntialiasing(
                  aligned[i],
                  meta.kind === 'closed',
                  geomScaleMm,
                  preprocessed.upscaleFactor,
                ),
                meta.kind === 'closed',
                preprocessed.upscaleFactor,
                4.5,
              )
            : aligned[i];
          const weldedPts = snapSharpApexIntersections(
            weldCornerVertices(
              deBeveled,
              meta.kind === 'closed',
              maxMicroCadPx,
              minNeighborCadPx,
            ),
            meta.kind === 'closed',
            geomScaleMm,
            preprocessed.upscaleFactor,
          );
          const segs = pointsToContourSegments(weldedPts, scaleMm, meta.kind === 'closed');
          if (segs.length > 0) {
            if (meta.kind === 'closed') {
              const cnt = buildCanonicalContourEntity({
                id: `cad-p-${cadSeq++}`,
                segments: segs,
                closed: true,
                layer: meta.layer,
                winding: meta.isOuter ? 'ccw' : 'cw',
                isTypography: meta.isTypography,
              });
              if (cnt) {
                canonicalPrimitives.push(cnt);
                cadClosedContours.push(cnt);
              }
            } else {
              const cnt = buildCanonicalContourEntity({
                id: `cad-cl-${cadSeq++}`,
                segments: segs,
                closed: false,
                layer: meta.layer,
                dashed: meta.dashed,
                isTypography: meta.isTypography,
              });
              if (cnt) rawCenterlines.push(cnt);
            }
          }
        }
      }

      const dedup = deduplicateCenterlineEntities(cadClosedContours, rawCenterlines, 0.02);
      canonicalPrimitives.push(...dedup.kept);
      dedupedSegments = dedup.dedupedCount;
    }
  }

  const widthMmRounded = Number(formatCoord(targetWidthMm, decimals));
  const heightMmRounded = Number(formatCoord(heightMm, decimals));

  let finalEntities: GeometryEntity[];
  let tileRepeatApplied = false;

  if (regionalExtraEntities) {
    if ((symmetryMode !== 'none' || options.tileRepeat?.enabled) && resolvedMode !== 'contour_logo') {
      const tempDoc = buildVectorDocument({
        widthMm: widthMmRounded,
        heightMm: heightMmRounded,
        decimals,
        entities: regionalExtraEntities,
      });
      let flatPrims = resolveWorldPrimitives(tempDoc).map((ent) =>
        enrichPrimitiveEntityMetadata(ent, scaleMm),
      );
      if (symmetryMode !== 'none') {
        flatPrims = applySymmetryToEntities({
          symmetryMode,
          widthMm: widthMmRounded,
          heightMm: heightMmRounded,
          decimals,
          entities: flatPrims,
        });
      }
      finalEntities = flatPrims;
      if (options.tileRepeat?.enabled) {
        const tiled = applyTileRepeatToEntities({
          config: options.tileRepeat,
          widthMm: widthMmRounded,
          heightMm: heightMmRounded,
          decimals,
          entities: flatPrims,
        });
        finalEntities = tiled.entities;
        tileRepeatApplied = tiled.applied;
      }
    } else {
      finalEntities = regionalExtraEntities;
    }
  } else {
    canonicalPrimitives = canonicalPrimitives.map((ent) =>
      enrichPrimitiveEntityMetadata(ent, scaleMm),
    );

    // Optional symmetry mirroring across X / Y / Quad axes directly on canonical entities
    if (symmetryMode !== 'none' && resolvedMode !== 'contour_logo') {
      canonicalPrimitives = applySymmetryToEntities({
        symmetryMode,
        widthMm: widthMmRounded,
        heightMm: heightMmRounded,
        decimals,
        entities: canonicalPrimitives,
      });
    }

    // Optional Master Motif / Tile Repeat directly on canonical entities (creates InstanceEntity + relationships)
    finalEntities = canonicalPrimitives;
    if (options.tileRepeat?.enabled && resolvedMode !== 'contour_logo') {
      const tiled = applyTileRepeatToEntities({
        config: options.tileRepeat,
        widthMm: widthMmRounded,
        heightMm: heightMmRounded,
        decimals,
        entities: canonicalPrimitives,
      });
      finalEntities = tiled.entities;
      tileRepeatApplied = tiled.applied;
    }
  }

  // Optional Inner / Outer Contour Stripping Filter on canonical entities (pruning unreferenced prototypes)
  if (contourFilter === 'outer_only') {
    finalEntities = finalEntities.filter(
      (e) =>
        e.parentId === '__proto__' ||
        (e.layer !== 'inner_pockets' && e.layer !== 'holes'),
    );
    const referencedProtoIds = new Set(
      finalEntities
        .filter((e): e is Extract<GeometryEntity, { kind: 'instance' }> => e.kind === 'instance')
        .map((e) => e.sourceId),
    );
    finalEntities = finalEntities.filter(
      (e) => e.parentId !== '__proto__' || referencedProtoIds.has(e.id),
    );
    embeddedHoleCount = 0;
  } else if (contourFilter === 'inner_only' && resolvedMode !== 'contour_logo') {
    finalEntities = finalEntities.filter(
      (e) =>
        e.parentId === '__proto__' ||
        (e.layer !== 'outer_perimeter' && e.layer !== 'outer_profile'),
    );
    const referencedProtoIds = new Set(
      finalEntities
        .filter((e): e is Extract<GeometryEntity, { kind: 'instance' }> => e.kind === 'instance')
        .map((e) => e.sourceId),
    );
    finalEntities = finalEntities.filter(
      (e) => e.parentId !== '__proto__' || referencedProtoIds.has(e.id),
    );
  }

  const solidContour =
    lineArtInfo.isLineArt && resolvedMode !== 'cad_centerline' && resolvedMode !== 'contour_logo';

  const document: VectorDocument = buildVectorDocument({
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    decimals,
    solidContour,
    entities: finalEntities,
    relationships: regionalRelationships,
    metadata: {
      resolvedMode,
      isLineArt: lineArtInfo.isLineArt,
      hollowTextDetected,
      estimatedStrokeWidthMm: lineArtInfo.estimatedStrokeWidthMm,
      symmetryMode,
      tileRepeatApplied,
      filteredNoiseCount,
      autoGridDetected,
      regionalAnalysis,
    },
  });

  const validation = validateCamManufacturabilityFromDocument({
    document,
    kerfMm,
    minBridgeMm,
    minHoleMm,
    isFilledGraphicMode: resolvedMode === 'contour_logo',
  });

  const docCounts = countDocumentPrimitives(document);
  const svg = serializeVectorDocumentToSvg(document);

  let centerlineSvg: string | null = resolvedMode === 'cad_centerline' && skipContourView ? svg : null;
  let contourSvg: string | null = null;
  let centerlineDocument: VectorDocument | null =
    resolvedMode === 'cad_centerline' && skipContourView ? document : null;
  let contourDocument: VectorDocument | null = null;
  let dualView: DualViewPayload | null = null;

  if (!options._skipDualView && !skipContourView && lineArtInfo.isLineArt && resolvedMode !== 'contour_logo') {
    const altRegionalFlag = regionalOut?.summary.usedMixedPipeline
      ? (options.regionalAnalysis ?? true)
      : false;
    if (resolvedMode === 'cad_centerline') {
      centerlineSvg = svg;
      centerlineDocument = document;
      const altMode: ResolvedMode = hasOrganicCurvatureDominance(
        preprocessed.binaryMask,
        preprocessed.width,
        preprocessed.height,
        preprocessed.inkField,
        preprocessed.isoLevel,
      )
        ? 'organic_curve'
        : 'polygonal_fretwork';
      const contourRes = vectorizeCncRaster(source, targetWidthMm, altMode, preprocessed, {
        ...options,
        regionalAnalysis: altRegionalFlag,
        _skipDualView: true,
      });
      contourSvg = contourRes.svg;
      contourDocument = contourRes.document ?? null;
    } else {
      contourSvg = svg;
      contourDocument = document;
      const clRes = vectorizeCncRaster(source, targetWidthMm, 'cad_centerline', preprocessed, {
        ...options,
        regionalAnalysis: altRegionalFlag,
        _skipDualView: true,
      });
      centerlineSvg = clRes.svg;
      centerlineDocument = clRes.document ?? null;
    }
    dualView = {
      available: true,
      defaultView: resolvedMode === 'cad_centerline' ? 'centerline' : 'contour',
      centerlineSvg,
      contourSvg,
      centerlineDocument,
      contourDocument,
    };
  }

  const elapsedMs = performance.now() - t0;

  const sourceDiagnostic =
    preprocessed.sourceDiagnostic ??
    computeSourceQualityDiagnostic(source, {
      metadataOverride: options.sourceMetadata,
      resamplingUsed: preprocessed.upscaleFactor !== 1,
      resamplingFactor: preprocessed.upscaleFactor,
      sharpening: Boolean(preprocessed.sharpeningApplied),
      sharpeningAmount: preprocessed.sharpeningAmount ?? 0,
      smoothing: preprocessed.smoothingRadiusPx > 0.05,
      smoothingRadiusPx: preprocessed.smoothingRadiusPx,
      shadingNormalized: preprocessed.shadingNormalized,
      polarityInverted: Boolean(preprocessed.polarityInverted),
    });

  return {
    svg,
    document,
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    pixelWidth: preprocessed.width,
    pixelHeight: preprocessed.height,
    originalWidth: preprocessed.originalWidth,
    originalHeight: preprocessed.originalHeight,
    upscaleFactor: preprocessed.upscaleFactor,
    requestedMode: mode,
    resolvedMode,
    outerCount: docCounts.outerCount,
    holeCount:
      resolvedMode === 'contour_logo' ? embeddedHoleCount : docCounts.holeCount,
    featureCount: docCounts.featureCount,
    centerlineCount: docCounts.centerlineCount,
    lineCount: docCounts.lineCount,
    circleCount: docCounts.circleCount,
    arcCount: docCounts.arcCount,
    bezierCount: docCounts.bezierCount,
    dedupedSegments,
    filteredNoiseCount,
    paletteColors,
    otsuThreshold: preprocessed.otsuThreshold,
    smoothingRadiusPx: preprocessed.smoothingRadiusPx,
    minAreaPx2,
    symmetryMode,
    tileRepeatApplied,
    autoGridDetected,
    validation,
    svgBytes: new TextEncoder().encode(svg).length,
    elapsedMs,
    preprocessed,
    isLineArt: lineArtInfo.isLineArt,
    hollowTextDetected,
    perimeterAreaRatio: lineArtInfo.perimeterAreaRatio,
    estimatedStrokeWidthMm: lineArtInfo.estimatedStrokeWidthMm,
    centerlineSvg,
    contourSvg,
    centerlineDocument,
    contourDocument,
    dualView,
    sourceDiagnostic,
    tilingSummary: {
      used: false,
      tileCount: 1,
      activeTileCount: 1,
      overlapPx: 0,
      deduplicatedContours: 0,
    },
    regionalAnalysis,
  };
}
