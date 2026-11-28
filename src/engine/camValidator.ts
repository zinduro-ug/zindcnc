import {
  CamValidationSummary,
  CncCircle,
  CncPath,
  CncWarning,
  Point,
} from './types';

interface BoundarySample {
  x: number;
  y: number;
  contourId: number;
  isOuter: boolean;
}

interface ContourPolyline {
  contourId: number;
  isOuter: boolean;
  pts: Point[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  areaMm2: number;
}

/**
 * Samples path M/L/H/V/A/C subpaths cleanly into millimeter polygons for physical CAM validation.
 */
function samplePathPolylinesMm(d: string): Point[][] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const polys: Point[][] = [];
  let curPoly: Point[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const nextNum = () => Number(tokens[i++]);

  const flushPoly = () => {
    if (curPoly.length >= 2) polys.push(curPoly);
    curPoly = [];
  };

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        if (curPoly.length > 0 && Math.hypot(sx - cx, sy - cy) > 1e-4) {
          curPoly.push({ x: sx, y: sy });
        }
        cx = sx;
        cy = sy;
        flushPoly();
      }
      continue;
    }

    switch (cmd) {
      case 'M': {
        flushPoly();
        cx = nextNum();
        cy = nextNum();
        sx = cx;
        sy = cy;
        curPoly.push({ x: cx, y: cy });
        cmd = 'L';
        break;
      }
      case 'L': {
        cx = nextNum();
        cy = nextNum();
        curPoly.push({ x: cx, y: cy });
        break;
      }
      case 'H': {
        cx = nextNum();
        curPoly.push({ x: cx, y: cy });
        break;
      }
      case 'V': {
        cy = nextNum();
        curPoly.push({ x: cx, y: cy });
        break;
      }
      case 'A': {
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        nextNum();
        const nx = nextNum();
        const ny = nextNum();
        for (let k = 1; k <= 6; k++) {
          const f = k / 6;
          curPoly.push({ x: cx + (nx - cx) * f, y: cy + (ny - cy) * f });
        }
        cx = nx;
        cy = ny;
        break;
      }
      case 'C': {
        const x1 = nextNum();
        const y1 = nextNum();
        const x2 = nextNum();
        const y2 = nextNum();
        const nx = nextNum();
        const ny = nextNum();
        for (let k = 1; k <= 6; k++) {
          const u = k / 6;
          const m = 1 - u;
          curPoly.push({
            x: m * m * m * cx + 3 * m * m * u * x1 + 3 * m * u * u * x2 + u * u * u * nx,
            y: m * m * m * cy + 3 * m * m * u * y1 + 3 * m * u * u * y2 + u * u * u * ny,
          });
        }
        cx = nx;
        cy = ny;
        break;
      }
      default:
        i++;
        break;
    }
  }
  flushPoly();
  return polys;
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
 * Validates CNC manufacturability against physical kerf, minimum bridge/web width,
 * and minimum hole / micro-island dimensions in millimeters.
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
  const { kerfMm, minBridgeMm, minHoleMm, isFilledGraphicMode = false } = params;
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

  const addCircleContour = (c: CncCircle, isOuter: boolean) => {
    const diam = c.r * 2;
    const cid = nextContourId++;
    const pts: Point[] = [];
    for (let k = 0; k <= 24; k++) {
      const a = (k / 24) * Math.PI * 2;
      pts.push({ x: c.cx + c.r * Math.cos(a), y: c.cy + c.r * Math.sin(a) });
    }
    contours.push({
      contourId: cid,
      isOuter,
      pts,
      minX: c.cx - c.r,
      maxX: c.cx + c.r,
      minY: c.cy - c.r,
      maxY: c.cy + c.r,
      areaMm2: Math.PI * c.r * c.r,
    });

    const minAllowed = Math.max(kerfMm, minHoleMm);
    if (!isOuter && diam < minAllowed) {
      subKerfHoleCount++;
      const severe = diam < kerfMm;
      warnings.push({
        id: `hole-${cid}`,
        kind: 'sub_kerf_hole',
        severity: severe ? 'error' : 'warning',
        xMm: c.cx,
        yMm: c.cy,
        radiusMm: Math.max(c.r, minAllowed * 0.7),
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
        xMm: c.cx,
        yMm: c.cy,
        radiusMm: Math.max(c.r, minHoleMm * 0.7),
        actualMm: Number(diam.toFixed(2)),
        requiredMm: Number(minHoleMm.toFixed(2)),
        title: 'Micro-island perimeter',
        detail: `Island Ø ${diam.toFixed(2)} mm < ${minHoleMm.toFixed(2)} mm min feature`,
      });
    }
  };

  for (const c of params.outerCircles) addCircleContour(c, true);
  for (const c of params.pocketCircles) addCircleContour(c, false);

  const addPathContours = (paths: CncPath[], isOuter: boolean) => {
    for (const p of paths) {
      const polys = samplePathPolylinesMm(p.d);
      for (const pts of polys) {
        if (pts.length < 3) continue;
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
          pts,
          minX,
          maxX,
          minY,
          maxY,
          areaMm2: area,
        });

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
      }
    }
  };

  addPathContours(params.outerPaths, true);
  addPathContours(params.pocketPaths, false);

  // Pinched bridge / web detector via spatial grid hashing over boundary samples in mm
  if (minBridgeMm > 0 && contours.length >= 2) {
    const cellSize = Math.max(0.4, minBridgeMm);
    const stepMm = Math.max(0.25, Math.min(0.8, minBridgeMm * 0.3));
    const samples: BoundarySample[] = [];
    const grid = new Map<string, number[]>();

    for (const c of contours) {
      for (let i = 0; i < c.pts.length - 1; i++) {
        const p0 = c.pts[i];
        const p1 = c.pts[i + 1];
        const segLen = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        const steps = Math.max(1, Math.min(40, Math.ceil(segLen / stepMm)));
        for (let s = 0; s < steps; s++) {
          const t = s / steps;
          const sx = p0.x + (p1.x - p0.x) * t;
          const sy = p0.y + (p1.y - p0.y) * t;
          const idx = samples.length;
          samples.push({ x: sx, y: sy, contourId: c.contourId, isOuter: c.isOuter });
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
      const gx = Math.floor(a.x / cellSize);
      const gy = Math.floor(a.y / cellSize);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const bucket = grid.get(`${gx + dx}:${gy + dy}`);
          if (!bucket) continue;
          for (const j of bucket) {
            if (j <= i) continue;
            const b = samples[j];
            if (a.contourId === b.contourId) continue;
            // Skip outer-to-outer checks unless close parts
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

    // Deduplicate spatially close bridge warnings (cluster radius = max(1.8, minBridgeMm * 1.4))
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
