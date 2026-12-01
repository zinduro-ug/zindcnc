import {
  CamPresetOverride,
  generateGcodeFromPlan,
} from './gcodeExporter';
import {
  LeadInType,
  MachineProfileId,
  PostProcessorId,
  resolveSheetCamPreset,
  SheetCamPresetConfig,
  SheetMaterialId,
} from './sheetMaterials';
import { Point } from './types';
import {
  CircularArcSegment,
  CompoundPathEntity,
  ContourEntity,
  ContourSegment,
  getCircularArcSweepRad,
  GlyphEntity,
  importSvgToVectorDocument,
  resolveWorldPrimitives,
  sampleCircularArcPoints,
  sampleContourToPoints,
  sampleCubicBezierPoints,
  sampleQuadraticBezierPoints,
  VectorDocument,
} from './vectorDocument';

export type CamPassLayer = 'centerlines_score' | 'inner_pockets' | 'outer_perimeter';

export interface ToolpathSegment {
  kind: 'rapid' | 'lead_in' | 'cut' | 'arc' | 'overcut' | 'lead_out';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx?: number;
  cy?: number;
  cw?: boolean;
  lengthMm: number;
}

export interface CamOperation {
  seq: number;
  id: string;
  layer: CamPassLayer;
  operationType: 'score' | 'cut_inner' | 'cut_outer';
  isCircle: boolean;
  isClosed: boolean;
  nominalPts: Point[];
  kerfPts: Point[];
  nominalCircle: { cx: number; cy: number; r: number } | null;
  kerfCircle: { cx: number; cy: number; r: number } | null;
  piercePt: Point;
  entryPt: Point;
  exitPt: Point;
  leadInSegments: ToolpathSegment[];
  cutSegments: ToolpathSegment[];
  leadOutSegments: ToolpathSegment[];
  rapidFromPrev: ToolpathSegment | null;
  cutLengthMm: number;
  rapidLengthMm: number;
  tabsApplied: number;
}

export interface CamCheckItem {
  id: string;
  category:
    | 'open_contour'
    | 'self_intersection'
    | 'duplicate_segment'
    | 'kerf_fit'
    | 'min_hole'
    | 'thin_bridge'
    | 'sheet_bounds';
  severity: 'pass' | 'warning' | 'error';
  title: string;
  detail: string;
  xMm?: number;
  yMm?: number;
}

export type CutOrderMode = 'score_inner_outer' | 'inner_outer_score' | 'shortest_path';

export interface SheetCamOptions {
  materialId?: SheetMaterialId;
  thicknessMm?: number;
  machineId?: MachineProfileId;
  kerfMm?: number;
  feedRateMmMin?: number;
  pierceDelayS?: number;
  leadInType?: LeadInType;
  leadInLengthMm?: number;
  leadOutLengthMm?: number;
  cutOrder?: CutOrderMode;
  minHoleMm?: number;
  minBridgeMm?: number;
  postProcessor?: PostProcessorId;
  tabsEnabled?: boolean;
  tabWidthMm?: number;
  sheetWidthMm?: number;
  sheetHeightMm?: number;
}

export interface SheetCamPlan {
  widthMm: number;
  heightMm: number;
  preset: SheetCamPresetConfig;
  postProcessor: PostProcessorId;
  cutOrder: CutOrderMode;
  kerfMm: number;
  feedRateMmMin: number;
  scoreFeedRateMmMin: number;
  rapidRateMmMin: number;
  pierceDelayS: number;
  leadInType: LeadInType;
  leadInLengthMm: number;
  leadOutLengthMm: number;
  minHoleMm: number;
  minBridgeMm: number;
  tabsEnabled: boolean;
  tabWidthMm: number;
  sheetWidthMm: number;
  sheetHeightMm: number;
  operations: CamOperation[];
  checks: CamCheckItem[];
  status: 'ready' | 'warning' | 'blocked';
  statusLabel: string;
  totalCutLengthMm: number;
  totalRapidLengthMm: number;
  pierceCount: number;
  estimatedTimeS: number;
  gcode: string;
}

interface ParsedShape {
  id: string;
  layer: CamPassLayer;
  isClosed: boolean;
  isCircle: boolean;
  pts: Point[];
  cx: number;
  cy: number;
  r: number;
  nestingDepth: number;
  areaMm2: number;
  nominalSegments?: ContourSegment[];
}

function signedArea(pts: Point[]): number {
  if (pts.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return sum * 0.5;
}

function polyArea(pts: Point[]): number {
  return Math.abs(signedArea(pts));
}

function pointInPolygon(pt: Point, poly: Point[]): boolean {
  if (poly.length < 3) return false;
  let inside = false;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    if ((a.y > pt.y) !== (b.y > pt.y)) {
      const xInter =
        ((b.x - a.x) * (pt.y - a.y)) / (Math.abs(b.y - a.y) > 1e-12 ? b.y - a.y : 1e-12) + a.x;
      if (pt.x < xInter) inside = !inside;
    }
  }
  return inside;
}

function dedupeConsecutive(pts: Point[], tol = 1e-4): Point[] {
  const out: Point[] = [];
  for (const p of pts) {
    if (out.length === 0 || Math.hypot(p.x - out[out.length - 1].x, p.y - out[out.length - 1].y) > tol) {
      out.push(p);
    }
  }
  if (out.length > 1 && Math.hypot(out[0].x - out[out.length - 1].x, out[0].y - out[out.length - 1].y) <= tol) {
    out.pop();
  }
  return out;
}

function mapLayerId(gid: string): CamPassLayer {
  if (gid === 'outer_perimeter' || gid === 'outer_profile') return 'outer_perimeter';
  if (gid === 'inner_pockets' || gid === 'holes') return 'inner_pockets';
  return 'centerlines_score';
}

function contourSegmentsToToolpathSegments(segments: ContourSegment[]): ToolpathSegment[] {
  const out: ToolpathSegment[] = [];
  for (const seg of segments) {
    if (seg.kind === 'line') {
      const len = Math.hypot(seg.to.x - seg.from.x, seg.to.y - seg.from.y);
      if (len >= 1e-5) {
        out.push({
          kind: 'cut',
          x1: seg.from.x,
          y1: seg.from.y,
          x2: seg.to.x,
          y2: seg.to.y,
          lengthMm: len,
        });
      }
    } else if (seg.kind === 'circular_arc') {
      const sweepRad = getCircularArcSweepRad(seg);
      const absSweep = Math.abs(sweepRad);
      if (absSweep <= Math.PI + 1e-4) {
        out.push({
          kind: 'arc',
          x1: seg.from.x,
          y1: seg.from.y,
          x2: seg.to.x,
          y2: seg.to.y,
          cx: seg.cx,
          cy: seg.cy,
          cw: seg.sweep,
          lengthMm: seg.r * absSweep,
        });
      } else {
        const midAng = seg.startAngleRad + sweepRad * 0.5;
        const midPt: Point = {
          x: seg.cx + seg.r * Math.cos(midAng),
          y: seg.cy + seg.r * Math.sin(midAng),
        };
        const halfLen = seg.r * (absSweep * 0.5);
        out.push(
          {
            kind: 'arc',
            x1: seg.from.x,
            y1: seg.from.y,
            x2: midPt.x,
            y2: midPt.y,
            cx: seg.cx,
            cy: seg.cy,
            cw: seg.sweep,
            lengthMm: halfLen,
          },
          {
            kind: 'arc',
            x1: midPt.x,
            y1: midPt.y,
            x2: seg.to.x,
            y2: seg.to.y,
            cx: seg.cx,
            cy: seg.cy,
            cw: seg.sweep,
            lengthMm: halfLen,
          },
        );
      }
    } else if (seg.kind === 'quadratic_bezier') {
      const pts = [seg.from, ...sampleQuadraticBezierPoints(seg, 12)];
      for (let i = 0; i < pts.length - 1; i++) {
        const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
        if (len >= 1e-5) {
          out.push({
            kind: 'cut',
            x1: pts[i].x,
            y1: pts[i].y,
            x2: pts[i + 1].x,
            y2: pts[i + 1].y,
            lengthMm: len,
          });
        }
      }
    } else if (seg.kind === 'cubic_bezier') {
      const pts = [seg.from, ...sampleCubicBezierPoints(seg, 14)];
      for (let i = 0; i < pts.length - 1; i++) {
        const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
        if (len >= 1e-5) {
          out.push({
            kind: 'cut',
            x1: pts[i].x,
            y1: pts[i].y,
            x2: pts[i + 1].x,
            y2: pts[i + 1].y,
            lengthMm: len,
          });
        }
      }
    }
  }
  return out;
}

function documentToParsedShapes(doc: VectorDocument): ParsedShape[] {
  const worldPrims = resolveWorldPrimitives(doc);
  const shapes: ParsedShape[] = [];
  let shapeSeq = 0;

  const pushContour = (ent: ContourEntity, layer: CamPassLayer) => {
    const rawPts = sampleContourToPoints(ent, 14);
    const pts = dedupeConsecutive(rawPts);
    if ((ent.closed && pts.length >= 3) || (!ent.closed && pts.length >= 2)) {
      shapeSeq++;
      shapes.push({
        id: `shape-${shapeSeq}`,
        layer,
        isClosed: ent.closed,
        isCircle: false,
        pts,
        cx: 0,
        cy: 0,
        r: 0,
        nestingDepth: 0,
        areaMm2: ent.closed ? polyArea(pts) : 0,
        nominalSegments: ent.segments,
      });
    }
  };

  for (const ent of worldPrims) {
    const layer = mapLayerId(ent.layer);
    if (ent.kind === 'circle') {
      if (ent.r > 0) {
        shapeSeq++;
        shapes.push({
          id: `shape-${shapeSeq}`,
          layer,
          isClosed: true,
          isCircle: true,
          pts: circleToPoly(ent.cx, ent.cy, ent.r, 36),
          cx: ent.cx,
          cy: ent.cy,
          r: ent.r,
          nestingDepth: 0,
          areaMm2: Math.PI * ent.r * ent.r,
        });
      }
    } else if (ent.kind === 'line') {
      const len = Math.hypot(ent.to.x - ent.from.x, ent.to.y - ent.from.y);
      if (len >= 1e-4) {
        shapeSeq++;
        shapes.push({
          id: `shape-${shapeSeq}`,
          layer,
          isClosed: false,
          isCircle: false,
          pts: [ent.from, ent.to],
          cx: 0,
          cy: 0,
          r: 0,
          nestingDepth: 0,
          areaMm2: 0,
          nominalSegments: [{ kind: 'line', from: ent.from, to: ent.to }],
        });
      }
    } else if (ent.kind === 'circular_arc') {
      const seg: CircularArcSegment = {
        kind: 'circular_arc',
        from: ent.from,
        to: ent.to,
        cx: ent.cx,
        cy: ent.cy,
        r: ent.r,
        startAngleRad: ent.startAngleRad,
        endAngleRad: ent.endAngleRad,
        sweep: ent.sweep,
        largeArc: ent.largeArc,
      };
      const pts = dedupeConsecutive([ent.from, ...sampleCircularArcPoints(seg, 14)]);
      if (pts.length >= 2) {
        shapeSeq++;
        shapes.push({
          id: `shape-${shapeSeq}`,
          layer,
          isClosed: false,
          isCircle: false,
          pts,
          cx: ent.cx,
          cy: ent.cy,
          r: ent.r,
          nestingDepth: 0,
          areaMm2: 0,
          nominalSegments: [seg],
        });
      }
    } else if (ent.kind === 'quadratic_bezier') {
      const pts = dedupeConsecutive([
        ent.from,
        ...sampleQuadraticBezierPoints(
          { kind: 'quadratic_bezier', from: ent.from, cp: ent.cp, to: ent.to },
          14,
        ),
      ]);
      if (pts.length >= 2) {
        shapeSeq++;
        shapes.push({
          id: `shape-${shapeSeq}`,
          layer,
          isClosed: false,
          isCircle: false,
          pts,
          cx: 0,
          cy: 0,
          r: 0,
          nestingDepth: 0,
          areaMm2: 0,
          nominalSegments: [{ kind: 'quadratic_bezier', from: ent.from, cp: ent.cp, to: ent.to }],
        });
      }
    } else if (ent.kind === 'cubic_bezier') {
      const pts = dedupeConsecutive([
        ent.from,
        ...sampleCubicBezierPoints(
          { kind: 'cubic_bezier', from: ent.from, cp1: ent.cp1, cp2: ent.cp2, to: ent.to },
          14,
        ),
      ]);
      if (pts.length >= 2) {
        shapeSeq++;
        shapes.push({
          id: `shape-${shapeSeq}`,
          layer,
          isClosed: false,
          isCircle: false,
          pts,
          cx: 0,
          cy: 0,
          r: 0,
          nestingDepth: 0,
          areaMm2: 0,
          nominalSegments: [
            { kind: 'cubic_bezier', from: ent.from, cp1: ent.cp1, cp2: ent.cp2, to: ent.to },
          ],
        });
      }
    } else if (ent.kind === 'ellipse') {
      const pts: Point[] = [];
      const cosR = Math.cos(ent.rotationRad);
      const sinR = Math.sin(ent.rotationRad);
      for (let k = 0; k < 36; k++) {
        const a = (2 * Math.PI * k) / 36;
        const lx = ent.rx * Math.cos(a);
        const ly = ent.ry * Math.sin(a);
        pts.push({
          x: ent.cx + lx * cosR - ly * sinR,
          y: ent.cy + lx * sinR + ly * cosR,
        });
      }
      shapeSeq++;
      shapes.push({
        id: `shape-${shapeSeq}`,
        layer,
        isClosed: true,
        isCircle: false,
        pts,
        cx: ent.cx,
        cy: ent.cy,
        r: (ent.rx + ent.ry) * 0.5,
        nestingDepth: 0,
        areaMm2: Math.PI * ent.rx * ent.ry,
      });
    } else if (ent.kind === 'contour') {
      pushContour(ent, layer);
    } else if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      const comp = ent as CompoundPathEntity | GlyphEntity;
      for (const sp of comp.subpaths) {
        pushContour(sp, sp.layer ? mapLayerId(sp.layer) : layer);
      }
    }
  }
  return shapes;
}

function circleToPoly(cx: number, cy: number, r: number, segments = 36): Point[] {
  const pts: Point[] = [];
  for (let k = 0; k < segments; k++) {
    const a = (2 * Math.PI * k) / segments;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}

export function offsetPolygonMm(pts: Point[], deltaMm: number): Point[] | null {
  const clean = dedupeConsecutive(pts);
  if (clean.length < 3 || Math.abs(deltaMm) < 1e-6) return clean;

  const n = clean.length;
  const sArea = signedArea(clean);
  if (Math.abs(sArea) < 1e-9) return null;

  const p0 = clean[0];
  const p1 = clean[1];
  const ex = p1.x - p0.x;
  const ey = p1.y - p0.y;
  const elen = Math.hypot(ex, ey) || 1;
  const nx0 = -ey / elen;
  const ny0 = ex / elen;
  const probe: Point = {
    x: (p0.x + p1.x) * 0.5 + nx0 * 1e-3,
    y: (p0.y + p1.y) * 0.5 + ny0 * 1e-3,
  };
  const leftIsInside = pointInPolygon(probe, clean);
  const inwardSign = leftIsInside ? 1 : -1;
  const desiredSign = deltaMm > 0 ? -inwardSign : inwardSign;
  const mag = Math.abs(deltaMm);

  const edgeNormals: Point[] = [];
  for (let i = 0; i < n; i++) {
    const a = clean[i];
    const b = clean[(i + 1) % n];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const l = Math.hypot(dx, dy) || 1;
    edgeNormals.push({ x: (-dy / l) * desiredSign, y: (dx / l) * desiredSign });
  }

  const miterLimit = 2.5;
  const out: Point[] = [];
  for (let i = 0; i < n; i++) {
    const n1 = edgeNormals[(i - 1 + n) % n];
    const n2 = edgeNormals[i];
    let bx = n1.x + n2.x;
    let by = n1.y + n2.y;
    const blen = Math.hypot(bx, by);
    if (blen < 1e-5) {
      out.push({ x: clean[i].x + n2.x * mag, y: clean[i].y + n2.y * mag });
      continue;
    }
    bx /= blen;
    by /= blen;
    const denom = Math.max(0.25, n1.x * bx + n1.y * by);
    const scale = Math.min(miterLimit, 1 / denom) * mag;
    out.push({ x: clean[i].x + bx * scale, y: clean[i].y + by * scale });
  }

  const newArea = polyArea(out);
  const oldArea = Math.abs(sArea);
  if (deltaMm < 0 && (newArea < 1e-4 || newArea >= oldArea * 1.02)) {
    return null;
  }

  // Repair local miter bowties on tight concave segments by trimming self-intersecting spikes
  let cleaned = dedupeConsecutive(out);
  for (let pass = 0; pass < 3 && cleaned.length >= 4; pass++) {
    let trimmed = false;
    const m = cleaned.length;
    for (let i = 0; i < m && !trimmed; i++) {
      const a1 = cleaned[i];
      const a2 = cleaned[(i + 1) % m];
      for (let j = i + 2; j < m; j++) {
        if (i === 0 && j === m - 1) continue;
        const b1 = cleaned[j];
        const b2 = cleaned[(j + 1) % m];
        if (!segmentsIntersect(a1, a2, b1, b2)) continue;
        // Compute intersection point and drop the smaller inverted loop
        const dAx = a2.x - a1.x;
        const dAy = a2.y - a1.y;
        const dBx = b2.x - b1.x;
        const dBy = b2.y - b1.y;
        const det = dAx * dBy - dAy * dBx;
        if (Math.abs(det) < 1e-9) continue;
        const t = ((b1.x - a1.x) * dBy - (b1.y - a1.y) * dBx) / det;
        const ix = a1.x + t * dAx;
        const iy = a1.y + t * dAy;
        const loopA = [
          ...cleaned.slice(0, i + 1),
          { x: ix, y: iy },
          ...cleaned.slice(j + 1),
        ];
        const loopB = [{ x: ix, y: iy }, ...cleaned.slice(i + 1, j + 1)];
        const keep = polyArea(loopA) >= polyArea(loopB) ? loopA : loopB;
        if (keep.length >= 3) {
          cleaned = dedupeConsecutive(keep);
          trimmed = true;
          break;
        }
      }
    }
    if (!trimmed) break;
  }

  if (cleaned.length < 3) return null;
  const finalArea = polyArea(cleaned);
  if (deltaMm < 0 && (finalArea < 1e-4 || finalArea >= oldArea * 1.02)) {
    return null;
  }
  return cleaned;
}

function pointToSegDist(p: Point, a: Point, b: Point): { dist: number; mid: Point } {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 1e-12 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  const cx = a.x + t * dx;
  const cy = a.y + t * dy;
  return {
    dist: Math.hypot(p.x - cx, p.y - cy),
    mid: { x: (p.x + cx) * 0.5, y: (p.y + cy) * 0.5 },
  };
}

function minBridgeBetweenShapes(a: ParsedShape, b: ParsedShape): { dist: number; mid: Point } {
  if (a.isCircle && b.isCircle) {
    const centerDist = Math.hypot(b.cx - a.cx, b.cy - a.cy);
    const gap = Math.abs(centerDist - a.r - b.r);
    const ux = centerDist > 1e-6 ? (b.cx - a.cx) / centerDist : 1;
    const uy = centerDist > 1e-6 ? (b.cy - a.cy) / centerDist : 0;
    return {
      dist: gap,
      mid: {
        x: a.cx + ux * (a.r + gap * 0.5),
        y: a.cy + uy * (a.r + gap * 0.5),
      },
    };
  }
  let bestDist = Infinity;
  let bestMid: Point = { x: 0, y: 0 };
  const sampleA = a.pts;
  const sampleB = b.pts;
  for (let i = 0; i < sampleA.length; i++) {
    const p = sampleA[i];
    for (let j = 0; j < sampleB.length; j++) {
      const b1 = sampleB[j];
      const b2 = sampleB[(j + 1) % sampleB.length];
      const res = pointToSegDist(p, b1, b2);
      if (res.dist < bestDist) {
        bestDist = res.dist;
        bestMid = res.mid;
      }
    }
  }
  return { dist: bestDist, mid: bestMid };
}

function segmentsIntersect(a1: Point, a2: Point, b1: Point, b2: Point): boolean {
  const ccw = (p1: Point, p2: Point, p3: Point) =>
    (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
  const d1 = ccw(b1, b2, a1);
  const d2 = ccw(b1, b2, a2);
  const d3 = ccw(a1, a2, b1);
  const d4 = ccw(a1, a2, b2);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
    ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
}

function hasSelfIntersection(pts: Point[], closed: boolean): boolean {
  const n = pts.length;
  if (n < 4) return false;
  const count = closed ? n : n - 1;
  for (let i = 0; i < count; i++) {
    for (let j = i + 2; j < count; j++) {
      if (closed && i === 0 && j === count - 1) continue;
      if (segmentsIntersect(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) {
        return true;
      }
    }
  }
  return false;
}

function cornerDeg(u1: Point, v: Point, u2: Point): number {
  const ax = u1.x - v.x;
  const ay = u1.y - v.y;
  const bx = u2.x - v.x;
  const by = u2.y - v.y;
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return 90;
  const c = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
  return (Math.acos(c) * 180) / Math.PI;
}

function pickScrapPierceAndLeads(params: {
  pts: Point[];
  isOuter: boolean;
  leadType: LeadInType;
  leadLenMm: number;
  leadOutMm: number;
  overcutMm: number;
}): {
  reordered: Point[];
  pierce: Point;
  entry: Point;
  exit: Point;
  leadInSegments: ToolpathSegment[];
  leadOutSegments: ToolpathSegment[];
} {
  const { pts, isOuter, leadType, leadLenMm, leadOutMm, overcutMm } = params;
  const n = pts.length;
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < n; i++) {
    const pPrev = pts[(i - 1 + n) % n];
    const pA = pts[i];
    const pB = pts[(i + 1) % n];
    const pNext = pts[(i + 2) % n];
    const segLen = Math.hypot(pB.x - pA.x, pB.y - pA.y);
    if (segLen < 1e-5) continue;
    const angA = cornerDeg(pPrev, pA, pB);
    const angB = cornerDeg(pA, pB, pNext);
    const factor = angA >= 70 && angB >= 70 ? 1 : 0.35;
    const score = segLen * factor;
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  const a = pts[bestIdx];
  const b = pts[(bestIdx + 1) % n];
  const entry: Point = { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
  let tx = b.x - a.x;
  let ty = b.y - a.y;
  const tlen = Math.hypot(tx, ty) || 1;
  tx /= tlen;
  ty /= tlen;

  const cand1: Point = { x: -ty, y: tx };
  const probe: Point = { x: entry.x + cand1.x * 1e-3, y: entry.y + cand1.y * 1e-3 };
  const cand1Inside = pointInPolygon(probe, pts);
  const wantInside = !isOuter;
  const nx = cand1Inside === wantInside ? cand1.x : ty;
  const ny = cand1Inside === wantInside ? cand1.y : -tx;

  const reordered: Point[] = [entry];
  for (let k = 1; k <= n; k++) {
    reordered.push(pts[(bestIdx + k) % n]);
  }
  reordered.push(entry);

  let effLead = Math.max(0.35, leadLenMm);
  if (!isOuter) {
    let minOpp = effLead;
    for (const sTry of [0.25, 0.5, 0.75, 1.0]) {
      const testPt: Point = { x: entry.x + nx * effLead * sTry, y: entry.y + ny * effLead * sTry };
      if (!pointInPolygon(testPt, pts)) {
        minOpp = Math.max(0.25, effLead * (sTry - 0.15));
        break;
      }
    }
    effLead = Math.min(effLead, minOpp);
  }

  const leadInSegments: ToolpathSegment[] = [];
  let pierce: Point;
  if (leadType === 'arc' && effLead >= 0.4) {
    const rArc = effLead;
    const arcCx = entry.x + nx * rArc;
    const arcCy = entry.y + ny * rArc;
    pierce = { x: arcCx - tx * rArc, y: arcCy - ty * rArc };
    if (!isOuter && !pointInPolygon(pierce, pts)) {
      pierce = {
        x: entry.x + nx * effLead * 0.6 - tx * effLead * 0.4,
        y: entry.y + ny * effLead * 0.6 - ty * effLead * 0.4,
      };
      leadInSegments.push({
        kind: 'lead_in',
        x1: pierce.x,
        y1: pierce.y,
        x2: entry.x,
        y2: entry.y,
        lengthMm: Math.hypot(entry.x - pierce.x, entry.y - pierce.y),
      });
    } else {
      const cross = (pierce.x - arcCx) * (entry.y - arcCy) - (pierce.y - arcCy) * (entry.x - arcCx);
      leadInSegments.push({
        kind: 'lead_in',
        x1: pierce.x,
        y1: pierce.y,
        x2: entry.x,
        y2: entry.y,
        cx: arcCx,
        cy: arcCy,
        cw: cross > 0,
        lengthMm: 0.5 * Math.PI * rArc,
      });
    }
  } else {
    pierce = {
      x: entry.x + nx * effLead * 0.75 - tx * effLead * 0.5,
      y: entry.y + ny * effLead * 0.75 - ty * effLead * 0.5,
    };
    leadInSegments.push({
      kind: 'lead_in',
      x1: pierce.x,
      y1: pierce.y,
      x2: entry.x,
      y2: entry.y,
      lengthMm: Math.hypot(entry.x - pierce.x, entry.y - pierce.y),
    });
  }

  const leadOutSegments: ToolpathSegment[] = [];
  let curExit = entry;
  if (overcutMm > 0.05 && tlen > overcutMm * 2) {
    const ov: Point = { x: entry.x + tx * overcutMm, y: entry.y + ty * overcutMm };
    leadOutSegments.push({
      kind: 'overcut',
      x1: curExit.x,
      y1: curExit.y,
      x2: ov.x,
      y2: ov.y,
      lengthMm: overcutMm,
    });
    curExit = ov;
  }

  const effOut = Math.min(leadOutMm, effLead * 0.7);
  let exit = curExit;
  if (effOut > 0.1) {
    exit = {
      x: curExit.x + nx * effOut + tx * effOut * 0.35,
      y: curExit.y + ny * effOut + ty * effOut * 0.35,
    };
    leadOutSegments.push({
      kind: 'lead_out',
      x1: curExit.x,
      y1: curExit.y,
      x2: exit.x,
      y2: exit.y,
      lengthMm: Math.hypot(exit.x - curExit.x, exit.y - curExit.y),
    });
  }

  return { reordered, pierce, entry, exit, leadInSegments, leadOutSegments };
}

function applyMicroJointTabs(
  pts: Point[],
  tabWidthMm: number,
  tabCount = 2,
): { segments: ToolpathSegment[]; applied: number } {
  const edgeLengths = [];
  for (let i = 0; i < pts.length - 1; i++) {
    edgeLengths.push({ i, len: Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y) });
  }
  const tabIndices = new Set(
    edgeLengths
      .filter((e) => e.len >= Math.max(4, tabWidthMm * 4.5))
      .sort((u, v) => v.len - u.len)
      .slice(0, tabCount)
      .map((e) => e.i),
  );

  const segments: ToolpathSegment[] = [];
  let applied = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 1e-6) continue;
    if (tabIndices.has(i)) {
      const halfTab = (tabWidthMm * 0.5) / len;
      const m1 = { x: a.x + (b.x - a.x) * (0.5 - halfTab), y: a.y + (b.y - a.y) * (0.5 - halfTab) };
      const m2 = { x: a.x + (b.x - a.x) * (0.5 + halfTab), y: a.y + (b.y - a.y) * (0.5 + halfTab) };
      segments.push({
        kind: 'cut',
        x1: a.x,
        y1: a.y,
        x2: m1.x,
        y2: m1.y,
        lengthMm: Math.hypot(m1.x - a.x, m1.y - a.y),
      });
      segments.push({ kind: 'rapid', x1: m1.x, y1: m1.y, x2: m2.x, y2: m2.y, lengthMm: tabWidthMm });
      segments.push({
        kind: 'cut',
        x1: m2.x,
        y1: m2.y,
        x2: b.x,
        y2: b.y,
        lengthMm: Math.hypot(b.x - m2.x, b.y - m2.y),
      });
      applied++;
    } else {
      segments.push({ kind: 'cut', x1: a.x, y1: a.y, x2: b.x, y2: b.y, lengthMm: len });
    }
  }
  return { segments, applied };
}

function nnTwoOptOrder(ops: CamOperation[], startPos: Point): CamOperation[] {
  if (ops.length <= 1) return ops;
  const remaining = [...ops];
  const ordered: CamOperation[] = [];
  let cur = startPos;
  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestD = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      const d = Math.hypot(remaining[i].piercePt.x - cur.x, remaining[i].piercePt.y - cur.y);
      if (d < bestD) {
        bestD = d;
        bestIdx = i;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0];
    ordered.push(chosen);
    cur = chosen.exitPt;
  }

  if (ordered.length >= 4) {
    const tourLen = (seq: CamOperation[]) => {
      let d = Math.hypot(seq[0].piercePt.x - startPos.x, seq[0].piercePt.y - startPos.y);
      for (let k = 0; k < seq.length - 1; k++) {
        d += Math.hypot(
          seq[k + 1].piercePt.x - seq[k].exitPt.x,
          seq[k + 1].piercePt.y - seq[k].exitPt.y,
        );
      }
      return d;
    };
    let bestD = tourLen(ordered);
    let improved = true;
    while (improved) {
      improved = false;
      for (let i = 0; i < ordered.length - 1; i++) {
        for (let j = i + 2; j <= ordered.length; j++) {
          const cand = [
            ...ordered.slice(0, i),
            ...ordered.slice(i, j).reverse(),
            ...ordered.slice(j),
          ];
          const d = tourLen(cand);
          if (d + 1e-4 < bestD) {
            ordered.splice(0, ordered.length, ...cand);
            bestD = d;
            improved = true;
          }
        }
      }
    }
  }
  return ordered;
}

export function planSheetCamToolpathFromDocument(
  doc: VectorDocument,
  options: SheetCamOptions = {},
): SheetCamPlan {
  const preset = resolveSheetCamPreset(
    options.materialId,
    options.thicknessMm,
    options.machineId,
  );
  const kerfMm =
    options.kerfMm !== undefined && Number.isFinite(options.kerfMm) && options.kerfMm >= 0
      ? options.kerfMm
      : preset.kerfMm;
  const feedRateMmMin =
    options.feedRateMmMin !== undefined && Number.isFinite(options.feedRateMmMin) && options.feedRateMmMin > 0
      ? options.feedRateMmMin
      : preset.feedRateMmMin;
  const pierceDelayS =
    options.pierceDelayS !== undefined && Number.isFinite(options.pierceDelayS) && options.pierceDelayS >= 0
      ? options.pierceDelayS
      : preset.pierceDelayS;
  const leadInType: LeadInType = options.leadInType ?? preset.leadInType;
  const leadInLengthMm =
    options.leadInLengthMm !== undefined && Number.isFinite(options.leadInLengthMm) && options.leadInLengthMm >= 0
      ? options.leadInLengthMm
      : preset.leadInLengthMm;
  const leadOutLengthMm =
    options.leadOutLengthMm !== undefined && Number.isFinite(options.leadOutLengthMm) && options.leadOutLengthMm >= 0
      ? options.leadOutLengthMm
      : preset.leadOutLengthMm;
  const cutOrder: CutOrderMode = options.cutOrder ?? 'score_inner_outer';
  const minHoleMm =
    options.minHoleMm !== undefined && Number.isFinite(options.minHoleMm) && options.minHoleMm > 0
      ? options.minHoleMm
      : preset.minHoleMm;
  const minBridgeMm =
    options.minBridgeMm !== undefined && Number.isFinite(options.minBridgeMm) && options.minBridgeMm > 0
      ? options.minBridgeMm
      : preset.minBridgeMm;
  const postProcessor: PostProcessorId = options.postProcessor ?? preset.postProcessor;
  const tabsEnabled = Boolean(options.tabsEnabled ?? false);
  const tabWidthMm = Math.max(0.4, options.tabWidthMm ?? 1.0);
  const sheetWidthMm = Math.max(10, options.sheetWidthMm ?? 1250);
  const sheetHeightMm = Math.max(10, options.sheetHeightMm ?? 2500);

  const widthMm = doc.widthMm || 100;
  const heightMm = doc.heightMm || 100;
  const shapes = documentToParsedShapes(doc);

  const innerShapes = shapes.filter((s) => s.layer === 'inner_pockets');
  for (const s of innerShapes) {
    if (s.pts.length > 0) {
      const probe = s.pts[0];
      s.nestingDepth = innerShapes.filter(
        (other) => other !== s && other.areaMm2 > s.areaMm2 && pointInPolygon(probe, other.pts),
      ).length;
    }
  }

  const checks: CamCheckItem[] = [];
  const seenSegs = new Set<string>();
  let duplicateSegCount = 0;

  const recordSegs = (pts: Point[], closed: boolean) => {
    const limit = closed ? pts.length : Math.max(0, pts.length - 1);
    for (let i = 0; i < limit; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-3) continue;
      const ax = Math.round(a.x * 50);
      const ay = Math.round(a.y * 50);
      const bx = Math.round(b.x * 50);
      const by = Math.round(b.y * 50);
      const key =
        ax < bx || (ax === bx && ay <= by) ? `${ax}:${ay}-${bx}:${by}` : `${bx}:${by}-${ax}:${ay}`;
      if (seenSegs.has(key)) duplicateSegCount++;
      else seenSegs.add(key);
    }
  };

  const scoreOps: CamOperation[] = [];
  const innerOps: Array<{ depth: number; op: CamOperation }> = [];
  const outerOps: CamOperation[] = [];
  const halfKerf = kerfMm * 0.5;

  for (const s of shapes) {
    recordSegs(s.pts, s.isClosed);

    if (s.layer === 'centerlines_score') {
      let cutSegments: ToolpathSegment[];
      if (s.nominalSegments && s.nominalSegments.length > 0) {
        cutSegments = contourSegmentsToToolpathSegments(s.nominalSegments);
      } else {
        cutSegments = [];
        const limit = s.isClosed ? s.pts.length : Math.max(0, s.pts.length - 1);
        for (let i = 0; i < limit; i++) {
          const a = s.pts[i];
          const b = s.pts[(i + 1) % s.pts.length];
          cutSegments.push({
            kind: 'cut',
            x1: a.x,
            y1: a.y,
            x2: b.x,
            y2: b.y,
            lengthMm: Math.hypot(b.x - a.x, b.y - a.y),
          });
        }
      }
      if (cutSegments.length === 0) continue;
      const cutLengthMm = cutSegments.reduce((acc, seg) => acc + seg.lengthMm, 0);
      const firstPt = { x: cutSegments[0].x1, y: cutSegments[0].y1 };
      const lastSeg = cutSegments[cutSegments.length - 1];
      const lastPt = s.isClosed ? firstPt : { x: lastSeg.x2, y: lastSeg.y2 };
      scoreOps.push({
        seq: 0,
        id: s.id,
        layer: 'centerlines_score',
        operationType: 'score',
        isCircle: s.isCircle,
        isClosed: s.isClosed,
        nominalPts: s.pts,
        kerfPts: s.pts,
        nominalCircle: s.isCircle ? { cx: s.cx, cy: s.cy, r: s.r } : null,
        kerfCircle: s.isCircle ? { cx: s.cx, cy: s.cy, r: s.r } : null,
        piercePt: firstPt,
        entryPt: firstPt,
        exitPt: lastPt,
        leadInSegments: [],
        cutSegments,
        leadOutSegments: [],
        rapidFromPrev: null,
        cutLengthMm,
        rapidLengthMm: 0,
        tabsApplied: 0,
      });
      continue;
    }

    const isOuter = s.layer === 'outer_perimeter';
    if (!s.isClosed) {
      checks.push({
        id: `open-${s.id}`,
        category: 'open_contour',
        severity: 'error',
        title: 'Open cut contour detected',
        detail: `${s.layer} path is not closed; close loop before cutting.`,
        xMm: s.pts[0]?.x,
        yMm: s.pts[0]?.y,
      });
    }

    if (hasSelfIntersection(s.pts, s.isClosed)) {
      checks.push({
        id: `self-${s.id}`,
        category: 'self_intersection',
        severity: 'error',
        title: 'Self-intersecting contour',
        detail: `${s.layer} contour crosses itself.`,
        xMm: s.pts[0]?.x,
        yMm: s.pts[0]?.y,
      });
    }

    if (s.isCircle) {
      const diam = s.r * 2;
      if (!isOuter && diam < minHoleMm) {
        checks.push({
          id: `hole-${s.id}`,
          category: 'min_hole',
          severity: diam >= kerfMm ? 'warning' : 'error',
          title: `Undersized hole Ø ${diam.toFixed(2)} mm`,
          detail: `Rule requires >= ${minHoleMm.toFixed(2)} mm (${preset.thicknessMm}mm ${preset.machineId.replace('_', ' ')}).`,
          xMm: s.cx,
          yMm: s.cy,
        });
      }
      const newR = isOuter ? s.r + halfKerf : s.r - halfKerf;
      if (newR <= 0.05) {
        checks.push({
          id: `kerf-${s.id}`,
          category: 'kerf_fit',
          severity: 'error',
          title: 'Hole smaller than kerf width',
          detail: `Ø ${diam.toFixed(2)} mm cannot fit ${kerfMm.toFixed(2)} mm kerf.`,
          xMm: s.cx,
          yMm: s.cy,
        });
        continue;
      }

      const entry: Point = { x: s.cx + newR, y: s.cy };
      const scrapDir = isOuter ? 1 : -1;
      const effLead = isOuter ? leadInLengthMm : Math.min(leadInLengthMm, newR * 0.65);
      const pierce: Point = { x: entry.x + scrapDir * effLead, y: entry.y };
      const leadInSegments: ToolpathSegment[] = [
        {
          kind: 'lead_in',
          x1: pierce.x,
          y1: pierce.y,
          x2: entry.x,
          y2: entry.y,
          lengthMm: Math.abs(effLead),
        },
      ];
      const arcLen = 2 * Math.PI * newR;
      const cutSegments: ToolpathSegment[] = [
        {
          kind: 'arc',
          x1: entry.x,
          y1: entry.y,
          x2: entry.x,
          y2: entry.y,
          cx: s.cx,
          cy: s.cy,
          cw: isOuter,
          lengthMm: arcLen,
        },
      ];
      const op: CamOperation = {
        seq: 0,
        id: s.id,
        layer: s.layer,
        operationType: isOuter ? 'cut_outer' : 'cut_inner',
        isCircle: true,
        isClosed: true,
        nominalPts: s.pts,
        kerfPts: circleToPoly(s.cx, s.cy, newR, 36),
        nominalCircle: { cx: s.cx, cy: s.cy, r: s.r },
        kerfCircle: { cx: s.cx, cy: s.cy, r: newR },
        piercePt: pierce,
        entryPt: entry,
        exitPt: entry,
        leadInSegments,
        cutSegments,
        leadOutSegments: [],
        rapidFromPrev: null,
        cutLengthMm: arcLen + Math.abs(effLead),
        rapidLengthMm: 0,
        tabsApplied: 0,
      };
      if (isOuter) outerOps.push(op);
      else innerOps.push({ depth: s.nestingDepth, op });
    } else {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of s.pts) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const minSpan = Math.min(maxX - minX, maxY - minY);
      if (!isOuter && minSpan < minHoleMm) {
        checks.push({
          id: `hole-${s.id}`,
          category: 'min_hole',
          severity: minSpan >= kerfMm ? 'warning' : 'error',
          title: `Narrow pocket (${minSpan.toFixed(2)} mm)`,
          detail: `Pocket span < ${minHoleMm.toFixed(2)} mm min feature rule.`,
          xMm: (minX + maxX) * 0.5,
          yMm: (minY + maxY) * 0.5,
        });
      }

      const kerfPoly = s.isClosed ? offsetPolygonMm(s.pts, isOuter ? halfKerf : -halfKerf) : [...s.pts];
      if (!kerfPoly || kerfPoly.length < 3) {
        checks.push({
          id: `kerf-${s.id}`,
          category: 'kerf_fit',
          severity: 'error',
          title: 'Contour collapsed under kerf compensation',
          detail: `Inward offset by ${halfKerf.toFixed(3)} mm collapsed tight pocket.`,
          xMm: (minX + maxX) * 0.5,
          yMm: (minY + maxY) * 0.5,
        });
        continue;
      }

      const preserveExactArcs =
        kerfMm <= 1e-6 &&
        !(isOuter && tabsEnabled) &&
        Boolean(s.nominalSegments && s.nominalSegments.some((sg) => sg.kind === 'circular_arc'));

      let reordered = kerfPoly;
      let pierce: Point;
      let entry: Point;
      let exit: Point;
      let leadInSegments: ToolpathSegment[];
      let leadOutSegments: ToolpathSegment[];
      let cutSegments: ToolpathSegment[];
      let tabsApplied = 0;

      if (preserveExactArcs && s.nominalSegments && s.nominalSegments.length > 0) {
        const firstSeg = s.nominalSegments[0];
        entry = { ...firstSeg.from };
        const endPt = s.nominalSegments[s.nominalSegments.length - 1].to;
        exit = s.isClosed ? { ...entry } : { ...endPt };
        const dx = firstSeg.to.x - firstSeg.from.x;
        const dy = firstSeg.to.y - firstSeg.from.y;
        const segLen = Math.hypot(dx, dy) || 1;
        let nx = -dy / segLen;
        let ny = dx / segLen;
        const probe = { x: entry.x + nx * 0.05, y: entry.y + ny * 0.05 };
        const inside = s.isClosed ? pointInPolygon(probe, kerfPoly) : false;
        if ((isOuter && inside) || (!isOuter && !inside)) {
          nx = -nx;
          ny = -ny;
        }
        const effLeadIn = s.isClosed ? Math.max(0, leadInLengthMm) : 0;
        const effLeadOut = s.isClosed ? Math.max(0, leadOutLengthMm) : 0;
        pierce =
          effLeadIn > 1e-5
            ? { x: entry.x + nx * effLeadIn, y: entry.y + ny * effLeadIn }
            : { ...entry };
        leadInSegments =
          effLeadIn > 1e-5
            ? [
                {
                  kind: 'lead_in',
                  x1: pierce.x,
                  y1: pierce.y,
                  x2: entry.x,
                  y2: entry.y,
                  lengthMm: effLeadIn,
                },
              ]
            : [];
        leadOutSegments =
          effLeadOut > 1e-5
            ? [
                {
                  kind: 'lead_out',
                  x1: exit.x,
                  y1: exit.y,
                  x2: exit.x + nx * effLeadOut,
                  y2: exit.y + ny * effLeadOut,
                  lengthMm: effLeadOut,
                },
              ]
            : [];
        cutSegments = contourSegmentsToToolpathSegments(s.nominalSegments);
      } else {
        const leadPlan = pickScrapPierceAndLeads({
          pts: kerfPoly,
          isOuter,
          leadType: leadInType,
          leadLenMm: leadInLengthMm,
          leadOutMm: leadOutLengthMm,
          overcutMm: preset.overcutMm,
        });
        reordered = leadPlan.reordered;
        pierce = leadPlan.pierce;
        entry = leadPlan.entry;
        exit = leadPlan.exit;
        leadInSegments = leadPlan.leadInSegments;
        leadOutSegments = leadPlan.leadOutSegments;

        if (isOuter && tabsEnabled) {
          const tabbed = applyMicroJointTabs(reordered, tabWidthMm);
          cutSegments = tabbed.segments;
          tabsApplied = tabbed.applied;
        } else {
          cutSegments = [];
          for (let k = 0; k < reordered.length - 1; k++) {
            cutSegments.push({
              kind: 'cut',
              x1: reordered[k].x,
              y1: reordered[k].y,
              x2: reordered[k + 1].x,
              y2: reordered[k + 1].y,
              lengthMm: Math.hypot(reordered[k + 1].x - reordered[k].x, reordered[k + 1].y - reordered[k].y),
            });
          }
        }
      }

      const cutLengthMm = [...leadInSegments, ...cutSegments, ...leadOutSegments]
        .filter((sg) => sg.kind !== 'rapid')
        .reduce((acc, sg) => acc + sg.lengthMm, 0);

      const op: CamOperation = {
        seq: 0,
        id: s.id,
        layer: s.layer,
        operationType: isOuter ? 'cut_outer' : 'cut_inner',
        isCircle: false,
        isClosed: s.isClosed,
        nominalPts: s.pts,
        kerfPts: kerfPoly,
        nominalCircle: null,
        kerfCircle: null,
        piercePt: pierce,
        entryPt: entry,
        exitPt: exit,
        leadInSegments,
        cutSegments,
        leadOutSegments,
        rapidFromPrev: null,
        cutLengthMm,
        rapidLengthMm: 0,
        tabsApplied,
      };
      if (isOuter) outerOps.push(op);
      else innerOps.push({ depth: s.nestingDepth, op });
    }
  }

  const depthMap = new Map<number, CamOperation[]>();
  for (const item of innerOps) {
    const arr = depthMap.get(item.depth) ?? [];
    arr.push(item.op);
    depthMap.set(item.depth, arr);
  }

  let operations: CamOperation[] = [];
  if (cutOrder === 'inner_outer_score') {
    let curPos: Point = { x: 0, y: heightMm };
    const orderedInner: CamOperation[] = [];
    for (const depth of Array.from(depthMap.keys()).sort((a, b) => b - a)) {
      const grp = nnTwoOptOrder(depthMap.get(depth)!, curPos);
      orderedInner.push(...grp);
      if (grp.length > 0) curPos = grp[grp.length - 1].exitPt;
    }
    const orderedOuter = nnTwoOptOrder(outerOps, curPos);
    if (orderedOuter.length > 0) curPos = orderedOuter[orderedOuter.length - 1].exitPt;
    const orderedScore = nnTwoOptOrder(scoreOps, curPos);
    operations = [...orderedInner, ...orderedOuter, ...orderedScore];
  } else if (cutOrder === 'shortest_path') {
    const allCut = [...scoreOps, ...innerOps.map((x) => x.op), ...outerOps];
    operations = nnTwoOptOrder(allCut, { x: 0, y: heightMm });
  } else {
    const orderedScore = nnTwoOptOrder(scoreOps, { x: 0, y: heightMm });
    let curPos: Point =
      orderedScore.length > 0 ? orderedScore[orderedScore.length - 1].exitPt : { x: 0, y: heightMm };
    const orderedInner: CamOperation[] = [];
    for (const depth of Array.from(depthMap.keys()).sort((a, b) => b - a)) {
      const grp = nnTwoOptOrder(depthMap.get(depth)!, curPos);
      orderedInner.push(...grp);
      if (grp.length > 0) curPos = grp[grp.length - 1].exitPt;
    }
    const orderedOuter = nnTwoOptOrder(outerOps, curPos);
    operations = [...orderedScore, ...orderedInner, ...orderedOuter];
  }

  // Thin web / bridge check between distinct closed cut shapes
  const cutShapes = shapes.filter((s) => s.layer !== 'centerlines_score' && s.isClosed && s.pts.length >= 3);
  let thinBridgeCount = 0;
  for (let i = 0; i < cutShapes.length; i++) {
    for (let j = i + 1; j < cutShapes.length; j++) {
      const sa = cutShapes[i];
      const sb = cutShapes[j];
      const bridge = minBridgeBetweenShapes(sa, sb);
      if (bridge.dist > 0.05 && bridge.dist < minBridgeMm) {
        thinBridgeCount++;
        if (thinBridgeCount <= 4) {
          checks.push({
            id: `bridge-${sa.id}-${sb.id}`,
            category: 'thin_bridge',
            severity: bridge.dist < kerfMm * 1.2 ? 'error' : 'warning',
            title: `Thin bridge ${bridge.dist.toFixed(2)} mm`,
            detail: `Clearance between cut walls < ${minBridgeMm.toFixed(2)} mm min web.`,
            xMm: bridge.mid.x,
            yMm: bridge.mid.y,
          });
        }
      }
    }
  }

  let prevPt: Point = { x: 0, y: heightMm };
  let totalCutLengthMm = 0;
  let totalRapidLengthMm = 0;
  for (let idx = 0; idx < operations.length; idx++) {
    const op = operations[idx];
    op.seq = idx + 1;
    const rDist = Math.hypot(op.piercePt.x - prevPt.x, op.piercePt.y - prevPt.y);
    op.rapidFromPrev = {
      kind: 'rapid',
      x1: prevPt.x,
      y1: prevPt.y,
      x2: op.piercePt.x,
      y2: op.piercePt.y,
      lengthMm: rDist,
    };
    op.rapidLengthMm = rDist;
    totalRapidLengthMm +=
      rDist + op.cutSegments.filter((sg) => sg.kind === 'rapid').reduce((acc, sg) => acc + sg.lengthMm, 0);
    totalCutLengthMm += op.cutLengthMm;
    prevPt = op.exitPt;
  }

  if (duplicateSegCount > 0) {
    checks.push({
      id: 'dup-segs',
      category: 'duplicate_segment',
      severity: 'warning',
      title: `${duplicateSegCount} duplicate overlapping segment(s)`,
      detail: 'Overlapping segments will double-cut unless cleaned.',
    });
  }

  if (widthMm > sheetWidthMm || heightMm > sheetHeightMm) {
    checks.push({
      id: 'sheet-bounds',
      category: 'sheet_bounds',
      severity: 'error',
      title: 'Part exceeds sheet stock dimensions',
      detail: `Part ${widthMm.toFixed(1)}×${heightMm.toFixed(1)} mm > sheet ${sheetWidthMm.toFixed(0)}×${sheetHeightMm.toFixed(0)} mm.`,
    });
  }

  if (checks.length === 0) {
    checks.push({
      id: 'preflight-ok',
      category: 'sheet_bounds',
      severity: 'pass',
      title: 'All 2D Sheet CAM Pre-Flight Checks Passed',
      detail: `Closed contours verified, kerf ${kerfMm.toFixed(2)} mm applied, scrap-side lead-ins generated, fits ${sheetWidthMm.toFixed(0)}×${sheetHeightMm.toFixed(0)} mm sheet.`,
    });
  }

  const hasError = checks.some((c) => c.severity === 'error');
  const hasWarn = checks.some((c) => c.severity === 'warning');
  const status: 'ready' | 'warning' | 'blocked' = hasError
    ? 'blocked'
    : hasWarn
      ? 'warning'
      : 'ready';
  const statusLabel =
    status === 'blocked'
      ? 'Blocked — Fix CAM Errors'
      : status === 'warning'
        ? 'Ready with Warnings'
        : 'Ready for Machine';

  const pierceCount = operations.length;
  const cutTimeS = (totalCutLengthMm / Math.max(1, feedRateMmMin)) * 60;
  const rapidTimeS = (totalRapidLengthMm / Math.max(1, preset.rapidRateMmMin)) * 60;
  const estimatedTimeS = Number((cutTimeS + rapidTimeS + pierceCount * pierceDelayS).toFixed(1));

  const override: CamPresetOverride = {
    preset,
    postProcessor,
    kerfMm,
    feedRateMmMin,
    scoreFeedRateMmMin: preset.scoreFeedRateMmMin,
    pierceDelayS,
    heightMm,
  };
  const gcode = generateGcodeFromPlan(operations, override);

  return {
    widthMm: Number(widthMm.toFixed(3)),
    heightMm: Number(heightMm.toFixed(3)),
    preset,
    postProcessor,
    cutOrder,
    kerfMm,
    feedRateMmMin,
    scoreFeedRateMmMin: preset.scoreFeedRateMmMin,
    rapidRateMmMin: preset.rapidRateMmMin,
    pierceDelayS,
    leadInType,
    leadInLengthMm,
    leadOutLengthMm,
    minHoleMm,
    minBridgeMm,
    tabsEnabled,
    tabWidthMm,
    sheetWidthMm,
    sheetHeightMm,
    operations,
    checks,
    status,
    statusLabel,
    totalCutLengthMm: Number(totalCutLengthMm.toFixed(2)),
    totalRapidLengthMm: Number(totalRapidLengthMm.toFixed(2)),
    pierceCount,
    estimatedTimeS,
    gcode,
  };
}

export function planSheetCamToolpath(
  input: VectorDocument | string,
  options: SheetCamOptions = {},
): SheetCamPlan {
  const doc = typeof input === 'string' ? importSvgToVectorDocument(input) : input;
  return planSheetCamToolpathFromDocument(doc, options);
}

function camSegmentToSvgD(seg: ToolpathSegment): string {
  if (seg.cx !== undefined && seg.cy !== undefined) {
    const r = Math.hypot(seg.x1 - seg.cx, seg.y1 - seg.cy);
    if (Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1) < 1e-3 && r > 1e-3) {
      const mx = seg.cx * 2 - seg.x1;
      const my = seg.cy * 2 - seg.y1;
      return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 1 ${seg.cw ? 1 : 0} ${mx.toFixed(3)} ${my.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 1 ${seg.cw ? 1 : 0} ${seg.x2.toFixed(3)} ${seg.y2.toFixed(3)}`;
    }
    return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 0 ${seg.cw ? 1 : 0} ${seg.x2.toFixed(3)} ${seg.y2.toFixed(3)}`;
  }
  return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} L${seg.x2.toFixed(3)} ${seg.y2.toFixed(3)}`;
}

/**
 * Exports a kerf-compensated millimeter CAM SVG directly from the active SheetCamPlan
 * so SVG export, DXF export, Toolpath Sim, and G-Code share one single source of truth.
 */
export function exportCamPlanToSvg(
  plan: SheetCamPlan,
  opts: { includeLeads?: boolean } = {},
): string {
  const includeLeads = opts.includeLeads ?? true;
  const outerEls: string[] = [];
  const innerEls: string[] = [];
  const scoreEls: string[] = [];
  const leadEls: string[] = [];

  for (const op of plan.operations) {
    const targetArr =
      op.layer === 'outer_perimeter'
        ? outerEls
        : op.layer === 'inner_pockets'
          ? innerEls
          : scoreEls;

    const hasCutArcs = op.cutSegments.some((s) => s.cx !== undefined && s.cy !== undefined);
    if (op.isCircle && op.kerfCircle && op.tabsApplied === 0) {
      targetArr.push(
        `    <circle cx="${op.kerfCircle.cx.toFixed(3)}" cy="${op.kerfCircle.cy.toFixed(3)}" r="${op.kerfCircle.r.toFixed(3)}" />`,
      );
    } else if (op.tabsApplied > 0 || !op.isClosed || hasCutArcs) {
      for (const seg of op.cutSegments) {
        if (seg.kind === 'rapid') continue;
        targetArr.push(`    <path d="${camSegmentToSvgD(seg)}" />`);
      }
    } else if (op.kerfPts.length >= 2) {
      const pts = op.kerfPts;
      const d =
        `M${pts[0].x.toFixed(3)} ${pts[0].y.toFixed(3)}` +
        pts
          .slice(1)
          .map((p) => ` L${p.x.toFixed(3)} ${p.y.toFixed(3)}`)
          .join('') +
        (op.isClosed ? ' Z' : '');
      targetArr.push(`    <path d="${d}" />`);
    }

    if (includeLeads) {
      for (const seg of [...op.leadInSegments, ...op.leadOutSegments]) {
        leadEls.push(`    <path d="${camSegmentToSvgD(seg)}" />`);
      }
    }
  }

  const groups: string[] = [];
  if (scoreEls.length > 0) {
    groups.push(
      `  <g id="centerlines_score" fill="none" stroke="#16A34A" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round">\n${scoreEls.join('\n')}\n  </g>`,
    );
  }
  if (innerEls.length > 0) {
    groups.push(
      `  <g id="inner_pockets" fill="none" stroke="#2563EB" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round">\n${innerEls.join('\n')}\n  </g>`,
    );
  }
  if (outerEls.length > 0) {
    groups.push(
      `  <g id="outer_perimeter" fill="none" stroke="#DC2626" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round">\n${outerEls.join('\n')}\n  </g>`,
    );
  }
  if (includeLeads && leadEls.length > 0) {
    groups.push(
      `  <g id="lead_paths" fill="none" stroke="#D97706" stroke-width="0.08" stroke-linecap="round" stroke-linejoin="round">\n${leadEls.join('\n')}\n  </g>`,
    );
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${plan.widthMm} ${plan.heightMm}" width="${plan.widthMm}mm" height="${plan.heightMm}mm">`,
    ...groups,
    '</svg>',
    '',
  ].join('\n');
}
