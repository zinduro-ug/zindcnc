import {
  CamValidationSummary,
  CncCircle,
  CncPath,
  CncWarning,
  Point,
} from './types';
import {
  buildVectorDocument,
  computePrimitiveBoundsMm,
  createCircleEntity,
  createContourOrCompoundFromPath,
  GeometryEntity,
  resolveWorldPrimitives,
  sampleCircularArcPoints,
  sampleContourToPoints,
  sampleCubicBezierPoints,
  sampleQuadraticBezierPoints,
  VectorDocument,
} from './vectorDocument';

interface BoundarySample {
  x: number;
  y: number;
  contourId: number;
  isOuter: boolean;
  isTypography: boolean;
}

interface ContourPolyline {
  contourId: number;
  isOuter: boolean;
  isTypography: boolean;
  pts: Point[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  areaMm2: number;
}

function polyAreaMm2(pts: Point[]): number {
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) * 0.5;
}

/**
 * Validates CNC manufacturability directly from canonical `VectorDocument`
 * (using true circle radii, accurate arc/Bezier sampling, and semantic typography/hole metadata).
 */
export function validateCamManufacturabilityFromDocument(params: {
  document: VectorDocument;
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
  isFilledGraphicMode?: boolean;
}): CamValidationSummary {
  const { document, kerfMm, minBridgeMm, minHoleMm, isFilledGraphicMode = false } = params;
  const warnings: CncWarning[] = [];

  if (isFilledGraphicMode) {
    return {
      kerfMm,
      minBridgeMm,
      minHoleMm,
      thinBridgeCount: 0,
      subKerfHoleCount: 0,
      microIslandCount: 0,
      warnings: [],
    };
  }

  let subKerfHoleCount = 0;
  let microIslandCount = 0;
  let thinBridgeCount = 0;

  const contours: ContourPolyline[] = [];
  let nextContourId = 1;

  const inspectCircleLike = (
    cx: number,
    cy: number,
    r: number,
    isOuter: boolean,
    isTypography: boolean,
  ) => {
    const diam = r * 2;
    const cid = nextContourId++;
    const pts: Point[] = [];
    for (let k = 0; k <= 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
    }
    contours.push({
      contourId: cid,
      isOuter,
      isTypography,
      pts,
      minX: cx - r,
      maxX: cx + r,
      minY: cy - r,
      maxY: cy + r,
      areaMm2: Math.PI * r * r,
    });

    if (isTypography) return;

    const minAllowed = Math.max(kerfMm, minHoleMm);
    if (!isOuter && diam < minAllowed) {
      subKerfHoleCount++;
      const severe = diam < kerfMm;
      warnings.push({
        id: `hole-${cid}`,
        kind: 'sub_kerf_hole',
        severity: severe ? 'error' : 'warning',
        xMm: cx,
        yMm: cy,
        radiusMm: Math.max(r, minAllowed * 0.7),
        actualMm: Number(diam.toFixed(2)),
        requiredMm: Number(minAllowed.toFixed(2)),
        title: severe ? 'Sub-kerf bore (< tool diameter)' : 'Undersized bore (< min hole)',
        detail: `Ø ${diam.toFixed(2)} mm < ${minAllowed.toFixed(2)} mm required`,
      });
    } else if (isOuter && diam < minHoleMm) {
      microIslandCount++;
      warnings.push({
        id: `island-${cid}`,
        kind: 'micro_island',
        severity: 'warning',
        xMm: cx,
        yMm: cy,
        radiusMm: Math.max(r, minHoleMm * 0.7),
        actualMm: Number(diam.toFixed(2)),
        requiredMm: Number(minHoleMm.toFixed(2)),
        title: 'Micro-island perimeter',
        detail: `Island Ø ${diam.toFixed(2)} mm < ${minHoleMm.toFixed(2)} mm min feature`,
      });
    }
  };

  const inspectPolyline = (pts: Point[], isOuter: boolean, isTypography: boolean) => {
    if (pts.length < 3) return;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of pts) {
      if (pt.x < minX) minX = pt.x;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.y > maxY) maxY = pt.y;
    }
    const bw = maxX - minX;
    const bh = maxY - minY;
    const area = polyAreaMm2(pts);
    const minSpan = Math.min(bw, bh);
    const equivDim = Math.min(minSpan, Math.sqrt(Math.max(0, area)));
    const cid = nextContourId++;

    contours.push({
      contourId: cid,
      isOuter,
      isTypography,
      pts,
      minX,
      maxX,
      minY,
      maxY,
      areaMm2: area,
    });

    if (isTypography) return;

    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const minAllowed = Math.max(kerfMm, minHoleMm);

    if (!isOuter && (minSpan < minAllowed || area < minAllowed * minAllowed * 0.35)) {
      subKerfHoleCount++;
      const severe = minSpan < kerfMm;
      warnings.push({
        id: `pocket-${cid}`,
        kind: 'sub_kerf_hole',
        severity: severe ? 'error' : 'warning',
        xMm: cx,
        yMm: cy,
        radiusMm: Math.max(minSpan * 0.65, minAllowed * 0.8),
        actualMm: Number(equivDim.toFixed(2)),
        requiredMm: Number(minAllowed.toFixed(2)),
        title: severe ? 'Sub-kerf pocket cutout' : 'Undersized pocket cutout',
        detail: `Pocket ${minSpan.toFixed(2)} mm < ${minAllowed.toFixed(2)} mm min hole`,
      });
    } else if (isOuter && (minSpan < minHoleMm || area < minHoleMm * minHoleMm * 0.5)) {
      microIslandCount++;
      warnings.push({
        id: `island-${cid}`,
        kind: 'micro_island',
        severity: 'warning',
        xMm: cx,
        yMm: cy,
        radiusMm: Math.max(minSpan * 0.65, minHoleMm * 0.8),
        actualMm: Number(equivDim.toFixed(2)),
        requiredMm: Number(minHoleMm.toFixed(2)),
        title: 'Micro-island outer fragment',
        detail: `Fragment ${minSpan.toFixed(2)} mm < ${minHoleMm.toFixed(2)} mm min island`,
      });
    }
  };

  for (const ent of resolveWorldPrimitives(document)) {
    const isOuter = ent.layer === 'outer_perimeter' || ent.layer === 'outer_profile';
    const isPocket = ent.layer === 'inner_pockets' || ent.layer === 'holes';
    if (!isOuter && !isPocket) continue;

    const isTypography = Boolean(ent.semantic?.isTypography || ent.kind === 'glyph');

    if (ent.kind === 'circle') {
      inspectCircleLike(ent.cx, ent.cy, ent.r, isOuter, isTypography);
    } else if (ent.kind === 'ellipse') {
      inspectCircleLike(ent.cx, ent.cy, Math.min(ent.rx, ent.ry), isOuter, isTypography);
    } else if (ent.kind === 'contour') {
      const pts = sampleContourToPoints(ent, 12);
      inspectPolyline(pts, isOuter, isTypography);
    } else if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      for (let si = 0; si < ent.subpaths.length; si++) {
        const sp = ent.subpaths[si];
        const pts = sampleContourToPoints(sp, 12);
        const subOuter = si === 0 ? isOuter : false;
        inspectPolyline(pts, subOuter, isTypography);
      }
    } else if (ent.kind === 'circular_arc') {
      const b = computePrimitiveBoundsMm(ent);
      void b;
      const pts = [ent.from, ...sampleCircularArcPoints(ent, 12)];
      inspectPolyline(pts, isOuter, isTypography);
    } else if (ent.kind === 'quadratic_bezier') {
      const pts = [ent.from, ...sampleQuadraticBezierPoints(ent, 12)];
      inspectPolyline(pts, isOuter, isTypography);
    } else if (ent.kind === 'cubic_bezier') {
      const pts = [ent.from, ...sampleCubicBezierPoints(ent, 12)];
      inspectPolyline(pts, isOuter, isTypography);
    }
  }

  // Pinched bridge / web detector via spatial grid hashing over boundary samples in mm
  if (minBridgeMm > 0 && contours.length >= 2) {
    const cellSize = Math.max(0.4, minBridgeMm);
    const stepMm = Math.max(0.25, Math.min(0.8, minBridgeMm * 0.3));
    const samples: BoundarySample[] = [];
    const grid = new Map<string, number[]>();

    for (const c of contours) {
      for (let i = 0; i < c.pts.length; i++) {
        const p0 = c.pts[i];
        const p1 = c.pts[(i + 1) % c.pts.length];
        const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        const steps = Math.max(1, Math.min(40, Math.ceil(segLen / stepMm)));
        for (let s = 0; s < steps; s++) {
          const t = s / steps;
          const sx = p0.x + (p1.x - p0.x) * t;
          const sy = p0.y + (p1.y - p0.y) * t;
          const idx = samples.length;
          samples.push({
            x: sx,
            y: sy,
            contourId: c.contourId,
            isOuter: c.isOuter,
            isTypography: c.isTypography,
          });
          const gx = Math.floor(sx / cellSize);
          const gy = Math.floor(sy / cellSize);
          const key = `${gx}:${gy}`;
          const bucket = grid.get(key);
          if (bucket) bucket.push(idx);
          else grid.set(key, [idx]);
        }
      }
    }

    const pairBest = new Map<string, { dist: number; a: BoundarySample; b: BoundarySample }>();
    const thrSq = minBridgeMm * minBridgeMm;

    for (let i = 0; i < samples.length; i++) {
      const a = samples[i];
      if (a.isTypography) continue;
      const gx = Math.floor(a.x / cellSize);
      const gy = Math.floor(a.y / cellSize);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const bucket = grid.get(`${gx + dx}:${gy + dy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const b = samples[j];
            if (b.isTypography || a.contourId === b.contourId) continue;
            const d2 = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y);
            if (d2 >= thrSq || d2 < 1e-6) continue;
            const pairKey =
              a.contourId < b.contourId
                ? `${a.contourId}:${b.contourId}`
                : `${b.contourId}:${a.contourId}`;
            const dist = Math.sqrt(d2);
            const cur = pairBest.get(pairKey);
            if (!cur || dist < cur.dist) {
              pairBest.set(pairKey, { dist, a, b });
            }
          }
        }
      }
    }

    const rawBridges = Array.from(pairBest.values()).sort((u, v) => u.dist - v.dist);
    const bridgeCenters: Point[] = [];
    const clusterDist = Math.max(1.8, minBridgeMm * 1.4);

    for (const br of rawBridges) {
      const mx = (br.a.x + br.b.x) * 0.5;
      const my = (br.a.y + br.b.y) * 0.5;
      if (bridgeCenters.some((pt) => Math.hypot(pt.x - mx, pt.y - my) < clusterDist)) {
        continue;
      }
      bridgeCenters.push({ x: mx, y: my });
      thinBridgeCount++;
      const severe = br.dist < Math.max(kerfMm * 1.1, minBridgeMm * 0.55);
      warnings.push({
        id: `bridge-${thinBridgeCount}`,
        kind: 'thin_bridge',
        severity: severe ? 'error' : 'warning',
        xMm: mx,
        yMm: my,
        p1Mm: { x: br.a.x, y: br.a.y },
        p2Mm: { x: br.b.x, y: br.b.y },
        radiusMm: Math.max(1.4, minBridgeMm * 0.9),
        actualMm: Number(br.dist.toFixed(2)),
        requiredMm: Number(minBridgeMm.toFixed(2)),
        title: severe ? 'Critical pinched bridge (melt/blowout risk)' : 'Thin bridge web (< min bridge)',
        detail: `Web ${br.dist.toFixed(2)} mm < ${minBridgeMm.toFixed(2)} mm min bridge`,
      });
      if (thinBridgeCount >= 24) break;
    }
  }

  return {
    kerfMm,
    minBridgeMm,
    minHoleMm,
    thinBridgeCount,
    subKerfHoleCount,
    microIslandCount,
    warnings,
  };
}

/**
 * Legacy compatibility wrapper for array-based callers / unit tests.
 */
export function validateCamManufacturability(params: {
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
  isFilledGraphicMode?: boolean;
}): CamValidationSummary {
  const entities: GeometryEntity[] = [];
  let seq = 1;
  for (const c of params.outerCircles) {
    entities.push(createCircleEntity(`oc-${seq++}`, { ...c, layer: 'outer_perimeter' }));
  }
  for (const c of params.pocketCircles) {
    entities.push(createCircleEntity(`pc-${seq++}`, { ...c, layer: 'inner_pockets' }));
  }
  for (const p of params.outerPaths) {
    const ent = createContourOrCompoundFromPath(`op-${seq++}`, { ...p, layer: 'outer_perimeter' });
    if (ent) entities.push(ent);
  }
  for (const p of params.pocketPaths) {
    const ent = createContourOrCompoundFromPath(`pp-${seq++}`, { ...p, layer: 'inner_pockets' });
    if (ent) entities.push(ent);
  }
  const doc = buildVectorDocument({
    widthMm: 1000,
    heightMm: 1000,
    entities,
  });
  return validateCamManufacturabilityFromDocument({
    document: doc,
    kerfMm: params.kerfMm,
    minBridgeMm: params.minBridgeMm,
    minHoleMm: params.minHoleMm,
    isFilledGraphicMode: params.isFilledGraphicMode,
  });
}
