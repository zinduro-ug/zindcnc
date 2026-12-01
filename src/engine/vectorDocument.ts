import type {
  CncCircle,
  CncLayerName,
  CncPath,
  Point,
  RegionalAnalysisSummary,
  RegionType,
  ResolvedMode,
  SpecialistEngineKind,
  SymmetryMode,
  TypographyCncSemantic,
  TypographyStyleClass,
} from './types';

export type Matrix2D = [number, number, number, number, number, number];

export interface LineSegment {
  kind: 'line';
  from: Point;
  to: Point;
}

export interface CircularArcSegment {
  kind: 'circular_arc';
  from: Point;
  to: Point;
  cx: number;
  cy: number;
  r: number;
  largeArc: boolean;
  sweep: boolean;
  startAngleRad: number;
  endAngleRad: number;
}

export interface QuadraticBezierSegment {
  kind: 'quadratic_bezier';
  from: Point;
  cp: Point;
  to: Point;
}

export interface CubicBezierSegment {
  kind: 'cubic_bezier';
  from: Point;
  cp1: Point;
  cp2: Point;
  to: Point;
}

export type ContourSegment =
  | LineSegment
  | CircularArcSegment
  | QuadraticBezierSegment
  | CubicBezierSegment;

export type SemanticRole =
  | 'outer_boundary'
  | 'inner_pocket'
  | 'hole'
  | 'score'
  | 'dash_hidden'
  | 'typography'
  | 'motif_master'
  | 'motif_instance'
  | 'group'
  | 'compound';

export interface GeometrySemanticMetadata {
  role?: SemanticRole;
  isTypography?: boolean;
  glyphChar?: string;
  typographyStyle?: TypographyStyleClass;
  cncSemantic?: TypographyCncSemantic;
  eulerNumber?: number;
  dashed?: boolean;
  winding?: 'ccw' | 'cw';
  repeatedGroupId?: string;
  symmetryOriginId?: string;
  sourceKind?: string;
}

export interface GeometryManufacturingMetadata {
  layer: CncLayerName;
  operationType?: 'cut_outer' | 'cut_inner' | 'score' | 'none';
  fill?: string;
  fillRule?: 'evenodd' | 'nonzero';
  stroke?: string;
  strokeWidth?: string;
  dashed?: boolean;
  diameterSnappedFromMm?: number;
  kerfSide?: 'outside' | 'inside' | 'center' | 'none';
}

export interface SourceRegionRef {
  xPx: number;
  yPx: number;
  wPx: number;
  hPx: number;
  xMm?: number;
  yMm?: number;
  wMm?: number;
  hMm?: number;
  tileIndex?: number;
  regionId?: number;
  regionType?: RegionType;
  specialist?: SpecialistEngineKind;
}

export interface BaseGeometryEntity {
  id: string;
  layer: CncLayerName;
  parentId?: string;
  transform?: Matrix2D;
  sourceRegion?: SourceRegionRef;
  confidence?: number;
  semantic?: GeometrySemanticMetadata;
  manufacturing: GeometryManufacturingMetadata;
}

export interface LineEntity extends BaseGeometryEntity {
  kind: 'line';
  from: Point;
  to: Point;
}

export interface CircularArcEntity extends BaseGeometryEntity {
  kind: 'circular_arc';
  from: Point;
  to: Point;
  cx: number;
  cy: number;
  r: number;
  largeArc: boolean;
  sweep: boolean;
  startAngleRad: number;
  endAngleRad: number;
}

export interface CircleEntity extends BaseGeometryEntity {
  kind: 'circle';
  cx: number;
  cy: number;
  r: number;
}

export interface EllipseEntity extends BaseGeometryEntity {
  kind: 'ellipse';
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  rotationRad: number;
}

export interface QuadraticBezierEntity extends BaseGeometryEntity {
  kind: 'quadratic_bezier';
  from: Point;
  cp: Point;
  to: Point;
}

export interface CubicBezierEntity extends BaseGeometryEntity {
  kind: 'cubic_bezier';
  from: Point;
  cp1: Point;
  cp2: Point;
  to: Point;
}

export interface ContourEntity extends BaseGeometryEntity {
  kind: 'contour';
  closed: boolean;
  segments: ContourSegment[];
  winding?: 'ccw' | 'cw';
}

export interface CompoundPathEntity extends BaseGeometryEntity {
  kind: 'compound_path';
  fillRule: 'evenodd' | 'nonzero';
  subpaths: ContourEntity[];
}

export interface GlyphEntity extends BaseGeometryEntity {
  kind: 'glyph';
  fillRule: 'evenodd' | 'nonzero';
  subpaths: ContourEntity[];
  text?: string;
}

export interface GroupEntity extends BaseGeometryEntity {
  kind: 'group';
  name?: string;
  transform: Matrix2D;
  childIds: string[];
}

export interface InstanceEntity extends BaseGeometryEntity {
  kind: 'instance';
  sourceId: string;
  transform: Matrix2D;
  mirrored?: boolean;
  tileRow?: number;
  tileCol?: number;
}

export type GeometryEntity =
  | LineEntity
  | CircularArcEntity
  | CircleEntity
  | EllipseEntity
  | QuadraticBezierEntity
  | CubicBezierEntity
  | ContourEntity
  | CompoundPathEntity
  | GlyphEntity
  | GroupEntity
  | InstanceEntity;

export type PrimitiveGeometryEntity = Exclude<GeometryEntity, GroupEntity | InstanceEntity>;

export type GeometryRelationshipType =
  | 'coincident'
  | 'tangent'
  | 'parallel'
  | 'perpendicular'
  | 'concentric'
  | 'equal_geometry'
  | 'mirrored'
  | 'repeated'
  | 'parent_child'
  | 'hole_of'
  | 'instance_of';

export interface GeometryRelationship {
  id: string;
  type: GeometryRelationshipType;
  sourceId: string;
  targetId: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface GeometryGroupRecord {
  id: string;
  name?: string;
  layer?: CncLayerName;
  transform: Matrix2D;
  entityIds: string[];
}

export interface VectorDocumentMetadata {
  resolvedMode?: ResolvedMode;
  isLineArt?: boolean;
  hollowTextDetected?: boolean;
  estimatedStrokeWidthMm?: number;
  symmetryMode?: SymmetryMode;
  tileRepeatApplied?: boolean;
  filteredNoiseCount?: number;
  autoGridDetected?: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  regionalAnalysis?: RegionalAnalysisSummary;
}

export interface VectorDocument {
  version: 1;
  units: 'mm';
  widthMm: number;
  heightMm: number;
  decimals: number;
  solidContour?: boolean;
  entities: GeometryEntity[];
  rootIds: string[];
  groups: GeometryGroupRecord[];
  relationships: GeometryRelationship[];
  metadata: VectorDocumentMetadata;
}

// ============================================================================
// Coordinate & Matrix Helpers
// ============================================================================

export function formatCoordMm(val: number, decimals = 3): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  if (Object.is(rounded, -0) || rounded === 0) return '0';
  return Number(rounded.toFixed(decimals)).toString();
}

export function identityMatrix(): Matrix2D {
  return [1, 0, 0, 1, 0, 0];
}

export function isIdentityMatrix(m?: Matrix2D | null, eps = 1e-7): boolean {
  if (!m) return true;
  return (
    Math.abs(m[0] - 1) <= eps &&
    Math.abs(m[1]) <= eps &&
    Math.abs(m[2]) <= eps &&
    Math.abs(m[3] - 1) <= eps &&
    Math.abs(m[4]) <= eps &&
    Math.abs(m[5]) <= eps
  );
}

export function multiplyMatrices(m1: Matrix2D, m2: Matrix2D): Matrix2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function translationMatrix(tx: number, ty: number): Matrix2D {
  return [1, 0, 0, 1, tx, ty];
}

export function rotationMatrix(rad: number, cx = 0, cy = 0): Matrix2D {
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  if (cx === 0 && cy === 0) return [cos, sin, -sin, cos, 0, 0];
  return multiplyMatrices(
    translationMatrix(cx, cy),
    multiplyMatrices([cos, sin, -sin, cos, 0, 0], translationMatrix(-cx, -cy)),
  );
}

export function scaleMatrix(sx: number, sy = sx): Matrix2D {
  return [sx, 0, 0, sy, 0, 0];
}

export function mirrorAxisMatrix(
  flipX: boolean,
  flipY: boolean,
  widthMm: number,
  heightMm: number,
): Matrix2D {
  const sx = flipX ? -1 : 1;
  const sy = flipY ? -1 : 1;
  const tx = flipX ? widthMm : 0;
  const ty = flipY ? heightMm : 0;
  return [sx, 0, 0, sy, tx, ty];
}

export function applyMatrixToPoint(pt: Point, m: Matrix2D): Point {
  return {
    x: m[0] * pt.x + m[2] * pt.y + m[4],
    y: m[1] * pt.x + m[3] * pt.y + m[5],
  };
}

export function matrixDeterminant(m: Matrix2D): number {
  return m[0] * m[3] - m[1] * m[2];
}

export function matrixHasOddReflection(m: Matrix2D): boolean {
  return matrixDeterminant(m) < 0;
}

export function matrixToSvgTransform(m: Matrix2D, decimals = 4): string {
  return `matrix(${m.map((v) => formatCoordMm(v, decimals)).join(' ')})`;
}

export function parseSvgTransformAttr(attr: string | null | undefined): Matrix2D {
  if (!attr) return identityMatrix();
  let cur = identityMatrix();
  const fnRe = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(attr)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = match[2]
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;
    let next = identityMatrix();
    if (fn === 'matrix' && nums.length >= 6) {
      next = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    } else if (fn === 'translate' && nums.length >= 1) {
      next = translationMatrix(nums[0], nums[1] ?? 0);
    } else if (fn === 'scale' && nums.length >= 1) {
      next = scaleMatrix(nums[0], nums[1] ?? nums[0]);
    } else if (fn === 'rotate' && nums.length >= 1) {
      const rad = (nums[0] * Math.PI) / 180;
      next = rotationMatrix(rad, nums[1] ?? 0, nums[2] ?? 0);
    } else if (fn === 'skewx' && nums.length >= 1) {
      next = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && nums.length >= 1) {
      next = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    }
    cur = multiplyMatrices(cur, next);
  }
  return cur;
}

// ============================================================================
// Circular Arc Center & Sampling Geometry
// ============================================================================

export function computeCircularArcCenter(
  x1: number,
  y1: number,
  rIn: number,
  largeArc: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
): { cx: number; cy: number; r: number; startAngleRad: number; endAngleRad: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-7) {
    return {
      cx: x1,
      cy: y1,
      r: Math.max(0, rIn),
      startAngleRad: 0,
      endAngleRad: 0,
    };
  }
  const r = Math.max(Math.abs(rIn), chord * 0.5);
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const h = Math.sqrt(Math.max(0, r * r - chord * chord * 0.25));
  const nx = -dy / chord;
  const ny = dx / chord;
  const c1 = { x: mx + h * nx, y: my + h * ny };
  const c2 = { x: mx - h * nx, y: my - h * ny };
  const cross1 = (x1 - c1.x) * (y2 - c1.y) - (y1 - c1.y) * (x2 - c1.x);
  const pickC1 = !largeArc ? (sweep ? cross1 > 0 : cross1 < 0) : sweep ? cross1 < 0 : cross1 > 0;
  const center = pickC1 ? c1 : c2;
  const startAngleRad = Math.atan2(y1 - center.y, x1 - center.x);
  const endAngleRad = Math.atan2(y2 - center.y, x2 - center.x);
  return { cx: center.x, cy: center.y, r, startAngleRad, endAngleRad };
}

export function buildCircularArcSegment(params: {
  from: Point;
  to: Point;
  r: number;
  largeArc: boolean;
  sweep: boolean;
  cx?: number;
  cy?: number;
}): CircularArcSegment {
  const { from, to, largeArc, sweep } = params;
  if (
    params.cx !== undefined &&
    params.cy !== undefined &&
    Number.isFinite(params.cx) &&
    Number.isFinite(params.cy)
  ) {
    const rEst = Math.max(
      params.r,
      0.5 * (Math.hypot(from.x - params.cx, from.y - params.cy) + Math.hypot(to.x - params.cx, to.y - params.cy)),
    );
    return {
      kind: 'circular_arc',
      from: { ...from },
      to: { ...to },
      cx: params.cx,
      cy: params.cy,
      r: rEst > 1e-6 ? rEst : params.r,
      largeArc,
      sweep,
      startAngleRad: Math.atan2(from.y - params.cy, from.x - params.cx),
      endAngleRad: Math.atan2(to.y - params.cy, to.x - params.cx),
    };
  }
  const solved = computeCircularArcCenter(from.x, from.y, params.r, largeArc, sweep, to.x, to.y);
  return {
    kind: 'circular_arc',
    from: { ...from },
    to: { ...to },
    cx: solved.cx,
    cy: solved.cy,
    r: solved.r,
    largeArc,
    sweep,
    startAngleRad: solved.startAngleRad,
    endAngleRad: solved.endAngleRad,
  };
}

export function getCircularArcSweepRad(seg: CircularArcSegment): number {
  let d = seg.endAngleRad - seg.startAngleRad;
  if (seg.sweep) {
    while (d <= 0) d += Math.PI * 2;
    if (!seg.largeArc && d > Math.PI + 1e-4) d -= Math.PI * 2;
  } else {
    while (d >= 0) d -= Math.PI * 2;
    if (!seg.largeArc && d < -Math.PI - 1e-4) d += Math.PI * 2;
  }
  return d;
}

export function sampleCircularArcPoints(seg: CircularArcSegment, steps = 16): Point[] {
  const sweepRad = getCircularArcSweepRad(seg);
  const count = Math.max(2, Math.min(64, Math.max(steps, Math.ceil((Math.abs(sweepRad) * seg.r) / 0.5))));
  const pts: Point[] = [];
  for (let i = 1; i < count; i++) {
    const t = seg.startAngleRad + sweepRad * (i / count);
    pts.push({
      x: seg.cx + seg.r * Math.cos(t),
      y: seg.cy + seg.r * Math.sin(t),
    });
  }
  pts.push({ x: seg.to.x, y: seg.to.y });
  return pts;
}

export function sampleQuadraticBezierPoints(seg: QuadraticBezierSegment, steps = 12): Point[] {
  const pts: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const m = 1 - u;
    pts.push({
      x: m * m * seg.from.x + 2 * m * u * seg.cp.x + u * u * seg.to.x,
      y: m * m * seg.from.y + 2 * m * u * seg.cp.y + u * u * seg.to.y,
    });
  }
  return pts;
}

export function sampleCubicBezierPoints(seg: CubicBezierSegment, steps = 14): Point[] {
  const pts: Point[] = [];
  for (let i = 1; i <= steps; i++) {
    const u = i / steps;
    const m = 1 - u;
    pts.push({
      x:
        m * m * m * seg.from.x +
        3 * m * m * u * seg.cp1.x +
        3 * m * u * u * seg.cp2.x +
        u * u * u * seg.to.x,
      y:
        m * m * m * seg.from.y +
        3 * m * m * u * seg.cp1.y +
        3 * m * u * u * seg.cp2.y +
        u * u * u * seg.to.y,
    });
  }
  return pts;
}

export function sampleContourToPoints(contour: ContourEntity, curveSteps = 14): Point[] {
  if (contour.segments.length === 0) return [];
  const pts: Point[] = [{ x: contour.segments[0].from.x, y: contour.segments[0].from.y }];
  for (const seg of contour.segments) {
    if (seg.kind === 'line') {
      pts.push({ x: seg.to.x, y: seg.to.y });
    } else if (seg.kind === 'circular_arc') {
      pts.push(...sampleCircularArcPoints(seg, curveSteps));
    } else if (seg.kind === 'quadratic_bezier') {
      pts.push(...sampleQuadraticBezierPoints(seg, curveSteps));
    } else {
      pts.push(...sampleCubicBezierPoints(seg, curveSteps));
    }
  }
  const deduped: Point[] = [];
  for (const p of pts) {
    if (
      deduped.length === 0 ||
      Math.hypot(p.x - deduped[deduped.length - 1].x, p.y - deduped[deduped.length - 1].y) > 1e-4
    ) {
      deduped.push(p);
    }
  }
  if (
    contour.closed &&
    deduped.length > 1 &&
    Math.hypot(deduped[0].x - deduped[deduped.length - 1].x, deduped[0].y - deduped[deduped.length - 1].y) <=
      1e-4
  ) {
    deduped.pop();
  }
  return deduped;
}

export function buildContourFromPoints(params: {
  id: string;
  pts: Point[];
  closed: boolean;
  layer: CncLayerName;
  manufacturing?: Partial<GeometryManufacturingMetadata>;
  semantic?: GeometrySemanticMetadata;
  winding?: 'ccw' | 'cw';
}): ContourEntity | null {
  const { id, pts, closed, layer } = params;
  if (pts.length < 2) return null;
  const segments: ContourSegment[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    if (Math.hypot(b.x - a.x, b.y - a.y) < 1e-6) continue;
    segments.push({ kind: 'line', from: { ...a }, to: { ...b } });
  }
  if (closed && pts.length >= 2) {
    const last = pts[pts.length - 1];
    const first = pts[0];
    if (Math.hypot(first.x - last.x, first.y - last.y) >= 1e-6) {
      segments.push({ kind: 'line', from: { ...last }, to: { ...first } });
    }
  }
  if (segments.length === 0) return null;
  return {
    id,
    kind: 'contour',
    layer,
    closed,
    segments,
    winding: params.winding,
    semantic: params.semantic,
    manufacturing: {
      layer,
      operationType: layerToOperationType(layer),
      ...params.manufacturing,
    },
  };
}

// ============================================================================
// SVG Path `d` <-> Canonical ContourSegment[]
// ============================================================================

export function contourSegmentsToSvgD(
  segments: ContourSegment[],
  closed: boolean,
  decimals = 3,
): string {
  if (segments.length === 0) return '';
  const start = segments[0].from;
  let curFx = formatCoordMm(start.x, decimals);
  let curFy = formatCoordMm(start.y, decimals);
  const startFx = curFx;
  const startFy = curFy;
  const cmds: string[] = [`M${curFx} ${curFy}`];

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isFinalClosingLine =
      closed &&
      i === segments.length - 1 &&
      seg.kind === 'line' &&
      formatCoordMm(seg.to.x, decimals) === startFx &&
      formatCoordMm(seg.to.y, decimals) === startFy;
    if (isFinalClosingLine) continue;

    if (seg.kind === 'line') {
      const nx = formatCoordMm(seg.to.x, decimals);
      const ny = formatCoordMm(seg.to.y, decimals);
      if (nx === curFx && ny === curFy) continue;
      if (ny === curFy) cmds.push(`H${nx}`);
      else if (nx === curFx) cmds.push(`V${ny}`);
      else cmds.push(`L${nx} ${ny}`);
      curFx = nx;
      curFy = ny;
    } else if (seg.kind === 'circular_arc') {
      const rStr = formatCoordMm(seg.r, decimals);
      const ex = formatCoordMm(seg.to.x, decimals);
      const ey = formatCoordMm(seg.to.y, decimals);
      const large = seg.largeArc ? 1 : 0;
      const sweep = seg.sweep ? 1 : 0;
      cmds.push(`A${rStr} ${rStr} 0 ${large} ${sweep} ${ex} ${ey}`);
      curFx = ex;
      curFy = ey;
    } else if (seg.kind === 'quadratic_bezier') {
      const qx = formatCoordMm(seg.cp.x, decimals);
      const qy = formatCoordMm(seg.cp.y, decimals);
      const ex = formatCoordMm(seg.to.x, decimals);
      const ey = formatCoordMm(seg.to.y, decimals);
      cmds.push(`Q${qx} ${qy} ${ex} ${ey}`);
      curFx = ex;
      curFy = ey;
    } else {
      const x1 = formatCoordMm(seg.cp1.x, decimals);
      const y1 = formatCoordMm(seg.cp1.y, decimals);
      const x2 = formatCoordMm(seg.cp2.x, decimals);
      const y2 = formatCoordMm(seg.cp2.y, decimals);
      const ex = formatCoordMm(seg.to.x, decimals);
      const ey = formatCoordMm(seg.to.y, decimals);
      cmds.push(`C${x1} ${y1} ${x2} ${y2} ${ex} ${ey}`);
      curFx = ex;
      curFy = ey;
    }
  }
  if (closed) cmds.push('Z');
  return cmds.join('');
}

export function svgPathDToSubpaths(
  d: string,
): Array<{ segments: ContourSegment[]; closed: boolean }> {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const subpaths: Array<{ segments: ContourSegment[]; closed: boolean }> = [];
  let segments: ContourSegment[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCubicCp: Point | null = null;
  let lastQuadCp: Point | null = null;

  const nextNum = () => Number(tokens[i++]);
  const flush = (closed: boolean) => {
    if (segments.length > 0) {
      subpaths.push({ segments, closed });
    }
    segments = [];
  };

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      i++;
      if (cmd === 'Z' || cmd === 'z') {
        if (Math.hypot(sx - cx, sy - cy) > 1e-6) {
          segments.push({ kind: 'line', from: { x: cx, y: cy }, to: { x: sx, y: sy } });
        }
        cx = sx;
        cy = sy;
        lastCubicCp = null;
        lastQuadCp = null;
        flush(true);
      }
      continue;
    }

    const isRel = cmd === cmd.toLowerCase();
    const uc = cmd.toUpperCase();

    if (uc === 'M') {
      if (segments.length > 0) flush(false);
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      cx = sx = nx;
      cy = sy = ny;
      lastCubicCp = null;
      lastQuadCp = null;
      cmd = isRel ? 'l' : 'L';
    } else if (uc === 'L') {
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      if (Math.hypot(nx - cx, ny - cy) > 1e-7) {
        segments.push({ kind: 'line', from: { x: cx, y: cy }, to: { x: nx, y: ny } });
      }
      cx = nx;
      cy = ny;
      lastCubicCp = null;
      lastQuadCp = null;
    } else if (uc === 'H') {
      const nx = nextNum() + (isRel ? cx : 0);
      if (Math.abs(nx - cx) > 1e-7) {
        segments.push({ kind: 'line', from: { x: cx, y: cy }, to: { x: nx, y: cy } });
      }
      cx = nx;
      lastCubicCp = null;
      lastQuadCp = null;
    } else if (uc === 'V') {
      const ny = nextNum() + (isRel ? cy : 0);
      if (Math.abs(ny - cy) > 1e-7) {
        segments.push({ kind: 'line', from: { x: cx, y: cy }, to: { x: cx, y: ny } });
      }
      cy = ny;
      lastCubicCp = null;
      lastQuadCp = null;
    } else if (uc === 'A') {
      const rx = Math.abs(nextNum());
      const ry = Math.abs(nextNum());
      const rot = nextNum();
      const large = nextNum() !== 0;
      const sweep = nextNum() !== 0;
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      if (rx > 1e-6 && ry > 1e-6) {
        // Handle circular / nearly circular SVG arc cleanly
        const r = Math.abs(rx - ry) <= Math.max(1e-3, rx * 0.02) ? (rx + ry) * 0.5 : Math.max(rx, ry);
        void rot;
        segments.push(
          buildCircularArcSegment({
            from: { x: cx, y: cy },
            to: { x: nx, y: ny },
            r,
            largeArc: large,
            sweep,
          }),
        );
      } else if (Math.hypot(nx - cx, ny - cy) > 1e-7) {
        segments.push({ kind: 'line', from: { x: cx, y: cy }, to: { x: nx, y: ny } });
      }
      cx = nx;
      cy = ny;
      lastCubicCp = null;
      lastQuadCp = null;
    } else if (uc === 'C') {
      const x1 = nextNum() + (isRel ? cx : 0);
      const y1 = nextNum() + (isRel ? cy : 0);
      const x2 = nextNum() + (isRel ? cx : 0);
      const y2 = nextNum() + (isRel ? cy : 0);
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      segments.push({
        kind: 'cubic_bezier',
        from: { x: cx, y: cy },
        cp1: { x: x1, y: y1 },
        cp2: { x: x2, y: y2 },
        to: { x: nx, y: ny },
      });
      lastCubicCp = { x: x2, y: y2 };
      lastQuadCp = null;
      cx = nx;
      cy = ny;
    } else if (uc === 'S') {
      const x1 = lastCubicCp ? 2 * cx - lastCubicCp.x : cx;
      const y1 = lastCubicCp ? 2 * cy - lastCubicCp.y : cy;
      const x2 = nextNum() + (isRel ? cx : 0);
      const y2 = nextNum() + (isRel ? cy : 0);
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      segments.push({
        kind: 'cubic_bezier',
        from: { x: cx, y: cy },
        cp1: { x: x1, y: y1 },
        cp2: { x: x2, y: y2 },
        to: { x: nx, y: ny },
      });
      lastCubicCp = { x: x2, y: y2 };
      lastQuadCp = null;
      cx = nx;
      cy = ny;
    } else if (uc === 'Q') {
      const qx = nextNum() + (isRel ? cx : 0);
      const qy = nextNum() + (isRel ? cy : 0);
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      segments.push({
        kind: 'quadratic_bezier',
        from: { x: cx, y: cy },
        cp: { x: qx, y: qy },
        to: { x: nx, y: ny },
      });
      lastQuadCp = { x: qx, y: qy };
      lastCubicCp = null;
      cx = nx;
      cy = ny;
    } else if (uc === 'T') {
      const qx: number = lastQuadCp ? 2 * cx - lastQuadCp.x : cx;
      const qy: number = lastQuadCp ? 2 * cy - lastQuadCp.y : cy;
      const nx = nextNum() + (isRel ? cx : 0);
      const ny = nextNum() + (isRel ? cy : 0);
      segments.push({
        kind: 'quadratic_bezier',
        from: { x: cx, y: cy },
        cp: { x: qx, y: qy },
        to: { x: nx, y: ny },
      });
      lastQuadCp = { x: qx, y: qy };
      lastCubicCp = null;
      cx = nx;
      cy = ny;
    } else {
      i++;
    }
  }
  if (segments.length > 0) flush(false);
  return subpaths;
}

// ============================================================================
// Non-Destructive Affine Transform Helpers
// ============================================================================

export function transformContourSegment(
  seg: ContourSegment,
  m: Matrix2D,
  oddReflection = matrixHasOddReflection(m),
): ContourSegment {
  if (seg.kind === 'line') {
    return {
      kind: 'line',
      from: applyMatrixToPoint(seg.from, m),
      to: applyMatrixToPoint(seg.to, m),
    };
  }
  if (seg.kind === 'circular_arc') {
    const from = applyMatrixToPoint(seg.from, m);
    const to = applyMatrixToPoint(seg.to, m);
    const center = applyMatrixToPoint({ x: seg.cx, y: seg.cy }, m);
    const sx = Math.hypot(m[0], m[1]);
    const sy = Math.hypot(m[2], m[3]);
    const scaleR = (sx + sy) * 0.5;
    const sweep = oddReflection ? !seg.sweep : seg.sweep;
    return buildCircularArcSegment({
      from,
      to,
      r: seg.r * scaleR,
      largeArc: seg.largeArc,
      sweep,
      cx: center.x,
      cy: center.y,
    });
  }
  if (seg.kind === 'quadratic_bezier') {
    return {
      kind: 'quadratic_bezier',
      from: applyMatrixToPoint(seg.from, m),
      cp: applyMatrixToPoint(seg.cp, m),
      to: applyMatrixToPoint(seg.to, m),
    };
  }
  return {
    kind: 'cubic_bezier',
    from: applyMatrixToPoint(seg.from, m),
    cp1: applyMatrixToPoint(seg.cp1, m),
    cp2: applyMatrixToPoint(seg.cp2, m),
    to: applyMatrixToPoint(seg.to, m),
  };
}

export function transformPrimitiveEntity<T extends PrimitiveGeometryEntity>(
  entity: T,
  m: Matrix2D,
  newId?: string,
): T {
  const odd = matrixHasOddReflection(m);
  const id = newId ?? entity.id;
  if (entity.kind === 'line') {
    return {
      ...entity,
      id,
      from: applyMatrixToPoint(entity.from, m),
      to: applyMatrixToPoint(entity.to, m),
    };
  }
  if (entity.kind === 'circular_arc') {
    const transformed = transformContourSegment(
      {
        kind: 'circular_arc',
        from: entity.from,
        to: entity.to,
        cx: entity.cx,
        cy: entity.cy,
        r: entity.r,
        largeArc: entity.largeArc,
        sweep: entity.sweep,
        startAngleRad: entity.startAngleRad,
        endAngleRad: entity.endAngleRad,
      },
      m,
      odd,
    ) as CircularArcSegment;
    return {
      ...entity,
      id,
      from: transformed.from,
      to: transformed.to,
      cx: transformed.cx,
      cy: transformed.cy,
      r: transformed.r,
      largeArc: transformed.largeArc,
      sweep: transformed.sweep,
      startAngleRad: transformed.startAngleRad,
      endAngleRad: transformed.endAngleRad,
    };
  }
  if (entity.kind === 'circle') {
    const c = applyMatrixToPoint({ x: entity.cx, y: entity.cy }, m);
    const sx = Math.hypot(m[0], m[1]);
    const sy = Math.hypot(m[2], m[3]);
    return {
      ...entity,
      id,
      cx: c.x,
      cy: c.y,
      r: entity.r * ((sx + sy) * 0.5),
    };
  }
  if (entity.kind === 'ellipse') {
    const c = applyMatrixToPoint({ x: entity.cx, y: entity.cy }, m);
    const sx = Math.hypot(m[0], m[1]);
    const sy = Math.hypot(m[2], m[3]);
    const rotDelta = Math.atan2(m[1], m[0]);
    return {
      ...entity,
      id,
      cx: c.x,
      cy: c.y,
      rx: entity.rx * sx,
      ry: entity.ry * sy,
      rotationRad: odd ? -entity.rotationRad + rotDelta : entity.rotationRad + rotDelta,
    };
  }
  if (entity.kind === 'quadratic_bezier') {
    return {
      ...entity,
      id,
      from: applyMatrixToPoint(entity.from, m),
      cp: applyMatrixToPoint(entity.cp, m),
      to: applyMatrixToPoint(entity.to, m),
    };
  }
  if (entity.kind === 'cubic_bezier') {
    return {
      ...entity,
      id,
      from: applyMatrixToPoint(entity.from, m),
      cp1: applyMatrixToPoint(entity.cp1, m),
      cp2: applyMatrixToPoint(entity.cp2, m),
      to: applyMatrixToPoint(entity.to, m),
    };
  }
  if (entity.kind === 'contour') {
    return {
      ...entity,
      id,
      segments: entity.segments.map((seg) => transformContourSegment(seg, m, odd)),
      winding: odd && entity.winding ? (entity.winding === 'ccw' ? 'cw' : 'ccw') : entity.winding,
    };
  }
  // CompoundPathEntity or GlyphEntity
  return {
    ...entity,
    id,
    subpaths: entity.subpaths.map((sp, idx) =>
      transformPrimitiveEntity(sp, m, `${id}-sp${idx + 1}`),
    ),
  };
}

export function offsetPrimitiveEntity<T extends PrimitiveGeometryEntity>(
  entity: T,
  dxMm: number,
  dyMm: number,
  newId?: string,
): T {
  return transformPrimitiveEntity(entity, translationMatrix(dxMm, dyMm), newId);
}

// ============================================================================
// Document Flattening & Resolution (Groups + Instances -> World Primitives)
// ============================================================================

export function buildEntityMap(doc: VectorDocument): Map<string, GeometryEntity> {
  const map = new Map<string, GeometryEntity>();
  for (const ent of doc.entities) {
    map.set(ent.id, ent);
  }
  return map;
}

/**
 * Resolves `GroupEntity` and `InstanceEntity` transforms into world-space primitive entities
 * while preserving original layer/semantic/manufacturing metadata.
 */
export function resolveWorldPrimitives(doc: VectorDocument): PrimitiveGeometryEntity[] {
  const entityMap = buildEntityMap(doc);
  const out: PrimitiveGeometryEntity[] = [];

  const visit = (
    ent: GeometryEntity,
    accMatrix: Matrix2D,
    inheritedLayer?: CncLayerName,
    depth = 0,
    suffix = '',
  ) => {
    if (depth > 16) return;
    const localM = ent.transform ?? identityMatrix();
    const worldM = multiplyMatrices(accMatrix, localM);

    if (ent.kind === 'group') {
      for (let i = 0; i < ent.childIds.length; i++) {
        const child = entityMap.get(ent.childIds[i]);
        if (child) {
          visit(child, worldM, child.layer ?? inheritedLayer, depth + 1, suffix);
        }
      }
      return;
    }

    if (ent.kind === 'instance') {
      const target = entityMap.get(ent.sourceId);
      if (!target) return;
      visit(
        target,
        worldM,
        ent.layer ?? target.layer ?? inheritedLayer,
        depth + 1,
        `${suffix}__inst_${ent.id}`,
      );
      return;
    }

    const effLayer = inheritedLayer ?? ent.layer;
    const resolved = isIdentityMatrix(worldM)
      ? suffix
        ? { ...ent, id: `${ent.id}${suffix}`, layer: effLayer }
        : ent
      : {
          ...transformPrimitiveEntity(ent, worldM, suffix ? `${ent.id}${suffix}` : ent.id),
          layer: effLayer,
        };
    out.push(resolved);
  };

  if (doc.rootIds.length > 0) {
    for (const rid of doc.rootIds) {
      const root = entityMap.get(rid);
      if (root) visit(root, identityMatrix());
    }
  } else {
    for (const ent of doc.entities) {
      if (!ent.parentId) visit(ent, identityMatrix());
    }
  }

  return out;
}

// ============================================================================
// Bounds, Area, and Anchor Extraction directly from Canonical Document
// ============================================================================

export interface EntityBoundsMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  areaApprox: number;
}

function expandArcBounds(
  seg: CircularArcSegment,
  record: (x: number, y: number) => void,
): void {
  record(seg.from.x, seg.from.y);
  record(seg.to.x, seg.to.y);
  const sweep = getCircularArcSweepRad(seg);
  const cardinals = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5];
  for (const ang of cardinals) {
    let diff = ang - seg.startAngleRad;
    if (sweep >= 0) {
      while (diff < 0) diff += Math.PI * 2;
      if (diff <= sweep + 1e-6) {
        record(seg.cx + seg.r * Math.cos(ang), seg.cy + seg.r * Math.sin(ang));
      }
    } else {
      while (diff > 0) diff -= Math.PI * 2;
      if (diff >= sweep - 1e-6) {
        record(seg.cx + seg.r * Math.cos(ang), seg.cy + seg.r * Math.sin(ang));
      }
    }
  }
}

export function computeContourBoundsMm(contour: ContourEntity): EntityBoundsMm {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const record = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const seg of contour.segments) {
    record(seg.from.x, seg.from.y);
    record(seg.to.x, seg.to.y);
    if (seg.kind === 'circular_arc') {
      expandArcBounds(seg, record);
    } else if (seg.kind === 'quadratic_bezier') {
      for (const p of sampleQuadraticBezierPoints(seg, 8)) record(p.x, p.y);
    } else if (seg.kind === 'cubic_bezier') {
      for (const p of sampleCubicBezierPoints(seg, 8)) record(p.x, p.y);
    }
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, cx: 0, cy: 0, areaApprox: 0 };
  }
  const pts = sampleContourToPoints(contour, 8);
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a.x * b.y - b.x * a.y;
  }
  return {
    minX,
    minY,
    maxX,
    maxY,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    areaApprox: contour.closed ? Math.abs(area) * 0.5 : 0,
  };
}

export function computePrimitiveBoundsMm(ent: PrimitiveGeometryEntity): EntityBoundsMm {
  if (ent.kind === 'circle') {
    return {
      minX: ent.cx - ent.r,
      minY: ent.cy - ent.r,
      maxX: ent.cx + ent.r,
      maxY: ent.cy + ent.r,
      cx: ent.cx,
      cy: ent.cy,
      areaApprox: Math.PI * ent.r * ent.r,
    };
  }
  if (ent.kind === 'ellipse') {
    const rx = ent.rx;
    const ry = ent.ry;
    const ux = rx * Math.cos(ent.rotationRad);
    const uy = rx * Math.sin(ent.rotationRad);
    const vx = -ry * Math.sin(ent.rotationRad);
    const vy = ry * Math.cos(ent.rotationRad);
    const hx = Math.hypot(ux, vx);
    const hy = Math.hypot(uy, vy);
    return {
      minX: ent.cx - hx,
      minY: ent.cy - hy,
      maxX: ent.cx + hx,
      maxY: ent.cy + hy,
      cx: ent.cx,
      cy: ent.cy,
      areaApprox: Math.PI * rx * ry,
    };
  }
  if (ent.kind === 'line') {
    const minX = Math.min(ent.from.x, ent.to.x);
    const maxX = Math.max(ent.from.x, ent.to.x);
    const minY = Math.min(ent.from.y, ent.to.y);
    const maxY = Math.max(ent.from.y, ent.to.y);
    return { minX, minY, maxX, maxY, cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, areaApprox: 0 };
  }
  if (ent.kind === 'circular_arc') {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    expandArcBounds(
      {
        kind: 'circular_arc',
        from: ent.from,
        to: ent.to,
        cx: ent.cx,
        cy: ent.cy,
        r: ent.r,
        largeArc: ent.largeArc,
        sweep: ent.sweep,
        startAngleRad: ent.startAngleRad,
        endAngleRad: ent.endAngleRad,
      },
      (x, y) => {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      },
    );
    return { minX, minY, maxX, maxY, cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, areaApprox: 0 };
  }
  if (ent.kind === 'quadratic_bezier' || ent.kind === 'cubic_bezier') {
    const pts =
      ent.kind === 'quadratic_bezier'
        ? [ent.from, ...sampleQuadraticBezierPoints(ent, 10)]
        : [ent.from, ...sampleCubicBezierPoints(ent, 12)];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    return { minX, minY, maxX, maxY, cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, areaApprox: 0 };
  }
  if (ent.kind === 'contour') {
    return computeContourBoundsMm(ent);
  }
  // CompoundPathEntity or GlyphEntity
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let areaApprox = 0;
  for (const sp of ent.subpaths) {
    const b = computeContourBoundsMm(sp);
    if (b.minX < minX) minX = b.minX;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxY > maxY) maxY = b.maxY;
    areaApprox = Math.max(areaApprox, b.areaApprox);
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, cx: 0, cy: 0, areaApprox: 0 };
  }
  return { minX, minY, maxX, maxY, cx: (minX + maxX) * 0.5, cy: (minY + maxY) * 0.5, areaApprox };
}

/**
 * Extracts exact geometric anchor/vertex nodes directly from canonical `VectorDocument`
 * (segment endpoints & circle/ellipse centers) with zero SVG XML parsing.
 */
export function extractAnchorNodesFromDocument(
  doc: VectorDocument | null | undefined,
  dedupeTolMm = 0.04,
  maxNodes = 1200,
): Point[] {
  if (!doc) return [];
  const nodes: Point[] = [];
  const circleCenters: Point[] = [];

  const pushContourNodes = (contour: ContourEntity) => {
    const subpathStart = nodes.length;
    const pushNode = (p: Point) => {
      if (nodes.length >= maxNodes) return;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
      for (let k = nodes.length - 1; k >= Math.max(subpathStart, nodes.length - 6); k--) {
        if (Math.hypot(nodes[k].x - p.x, nodes[k].y - p.y) < dedupeTolMm) return;
      }
      if (
        nodes.length > subpathStart &&
        Math.hypot(nodes[subpathStart].x - p.x, nodes[subpathStart].y - p.y) < dedupeTolMm
      ) {
        return;
      }
      nodes.push({ x: p.x, y: p.y });
    };
    if (contour.segments.length === 0) return;
    pushNode(contour.segments[0].from);
    for (const seg of contour.segments) {
      pushNode(seg.to);
    }
  };

  for (const ent of resolveWorldPrimitives(doc)) {
    if (nodes.length >= maxNodes) break;
    if (ent.kind === 'circle' || ent.kind === 'ellipse') {
      if (!circleCenters.some((c) => Math.hypot(c.x - ent.cx, c.y - ent.cy) < dedupeTolMm)) {
        circleCenters.push({ x: ent.cx, y: ent.cy });
        nodes.push({ x: ent.cx, y: ent.cy });
      }
    } else if (ent.kind === 'line' || ent.kind === 'circular_arc' || ent.kind === 'quadratic_bezier' || ent.kind === 'cubic_bezier') {
      if (nodes.length < maxNodes) nodes.push({ x: ent.from.x, y: ent.from.y });
      if (
        nodes.length < maxNodes &&
        Math.hypot(ent.to.x - ent.from.x, ent.to.y - ent.from.y) >= dedupeTolMm
      ) {
        nodes.push({ x: ent.to.x, y: ent.to.y });
      }
    } else if (ent.kind === 'contour') {
      pushContourNodes(ent);
    } else {
      for (const sp of ent.subpaths) {
        if (nodes.length >= maxNodes) break;
        pushContourNodes(sp);
      }
    }
  }

  return nodes.slice(0, maxNodes);
}

// ============================================================================
// Statistics & Relationship Discovery
// ============================================================================

export function countDocumentPrimitives(doc: VectorDocument): {
  outerCount: number;
  holeCount: number;
  featureCount: number;
  centerlineCount: number;
  lineCount: number;
  circleCount: number;
  arcCount: number;
  bezierCount: number;
} {
  let outerCount = 0;
  let holeCount = 0;
  let featureCount = 0;
  let lineCount = 0;
  let circleCount = 0;
  let arcCount = 0;
  let bezierCount = 0;

  const countContour = (c: ContourEntity) => {
    for (const seg of c.segments) {
      if (seg.kind === 'line') lineCount++;
      else if (seg.kind === 'circular_arc') arcCount++;
      else bezierCount++;
    }
    if (c.closed && c.segments.length > 0) {
      const last = c.segments[c.segments.length - 1];
      const first = c.segments[0];
      if (
        last.kind === 'line' &&
        Math.hypot(last.to.x - first.from.x, last.to.y - first.from.y) < 1e-4
      ) {
        // Closing segment counted consistently with SVG `Z`
      }
    }
  };

  for (const ent of resolveWorldPrimitives(doc)) {
    const isOuter = ent.layer === 'outer_perimeter' || ent.layer === 'outer_profile';
    const isPocket = ent.layer === 'inner_pockets' || ent.layer === 'holes';
    if (isOuter) outerCount++;
    else if (isPocket) holeCount++;
    else featureCount++;

    if (ent.kind === 'circle' || ent.kind === 'ellipse') {
      circleCount++;
    } else if (ent.kind === 'line') {
      lineCount++;
    } else if (ent.kind === 'circular_arc') {
      arcCount++;
    } else if (ent.kind === 'quadratic_bezier' || ent.kind === 'cubic_bezier') {
      bezierCount++;
    } else if (ent.kind === 'contour') {
      countContour(ent);
    } else {
      for (let si = 0; si < ent.subpaths.length; si++) {
        const sp = ent.subpaths[si];
        const isGlyphOuterPart =
          ent.kind === 'glyph' &&
          (sp.layer === 'outer_perimeter' || sp.layer === 'outer_profile') &&
          sp.semantic?.cncSemantic !== 'counter' &&
          sp.semantic?.role !== 'inner_pocket';
        if (si > 0 && ent.fillRule === 'evenodd' && !isGlyphOuterPart) {
          holeCount++;
        }
        countContour(sp);
      }
    }
  }

  return {
    outerCount,
    holeCount,
    featureCount,
    centerlineCount: featureCount,
    lineCount,
    circleCount,
    arcCount,
    bezierCount,
  };
}

export function populateDocumentRelationships(
  doc: VectorDocument,
  existing: GeometryRelationship[] = [],
): GeometryRelationship[] {
  const rels: GeometryRelationship[] = [...existing];
  const seen = new Set<string>(rels.map((r) => `${r.type}:${r.sourceId}->${r.targetId}`));
  let seq = rels.length + 1;

  const pushRel = (
    type: GeometryRelationshipType,
    sourceId: string,
    targetId: string,
    metadata?: Record<string, string | number | boolean>,
  ) => {
    if (sourceId === targetId) return;
    const key = `${type}:${sourceId}->${targetId}`;
    if (seen.has(key)) return;
    seen.add(key);
    rels.push({ id: `rel-${seq++}`, type, sourceId, targetId, metadata });
  };

  // 1. Structural group & instance relationships
  for (const ent of doc.entities) {
    if (ent.parentId) {
      pushRel('parent_child', ent.parentId, ent.id);
    }
    if (ent.kind === 'group') {
      for (const cid of ent.childIds) {
        pushRel('parent_child', ent.id, cid);
      }
    } else if (ent.kind === 'instance') {
      pushRel('instance_of', ent.id, ent.sourceId, {
        ...(ent.mirrored ? { mirrored: true } : {}),
        ...(ent.tileRow !== undefined ? { tileRow: ent.tileRow } : {}),
        ...(ent.tileCol !== undefined ? { tileCol: ent.tileCol } : {}),
      });
      if (ent.mirrored) {
        pushRel('mirrored', ent.id, ent.sourceId);
      } else {
        pushRel('repeated', ent.id, ent.sourceId);
      }
    } else if ((ent.kind === 'compound_path' || ent.kind === 'glyph') && ent.subpaths.length > 1) {
      const parentSub = ent.subpaths[0];
      for (let si = 1; si < ent.subpaths.length; si++) {
        pushRel('hole_of', ent.subpaths[si].id, parentSub.id);
      }
    }
    if (ent.semantic?.symmetryOriginId) {
      pushRel('mirrored', ent.id, ent.semantic.symmetryOriginId);
    }
    if (ent.semantic?.repeatedGroupId) {
      pushRel('equal_geometry', ent.id, ent.semantic.repeatedGroupId);
    }
  }

  // 2. Intra-contour coincident / tangent / perpendicular / parallel relationships
  const prims = resolveWorldPrimitives(doc);
  const segLen = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);

  for (const ent of prims) {
    if (ent.kind !== 'contour' || ent.segments.length < 2) continue;
    const segs = ent.segments;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i];
      const b = segs[(i + 1) % segs.length];
      if (!ent.closed && i === segs.length - 1) continue;
      if (Math.hypot(a.to.x - b.from.x, a.to.y - b.from.y) <= 0.05) {
        if (a.kind === 'line' && b.kind === 'line') {
          const la = segLen(a.from, a.to);
          const lb = segLen(b.from, b.to);
          if (la > 1e-4 && lb > 1e-4) {
            const dot =
              ((a.to.x - a.from.x) * (b.to.x - b.from.x) + (a.to.y - a.from.y) * (b.to.y - b.from.y)) /
              (la * lb);
            if (Math.abs(dot) <= 0.03) {
              pushRel('perpendicular', ent.id, ent.id, { segA: i, segB: (i + 1) % segs.length });
            }
          }
        } else if (
          (a.kind === 'line' && b.kind === 'circular_arc') ||
          (a.kind === 'circular_arc' && b.kind === 'line')
        ) {
          const lineSeg = a.kind === 'line' ? a : (b as LineSegment);
          const arcSeg = a.kind === 'circular_arc' ? a : (b as CircularArcSegment);
          const lineLen = segLen(lineSeg.from, lineSeg.to);
          if (lineLen > 1e-4 && arcSeg.r > 1e-4) {
            const lx = (lineSeg.to.x - lineSeg.from.x) / lineLen;
            const ly = (lineSeg.to.y - lineSeg.from.y) / lineLen;
            const touchPt = a.kind === 'line' ? arcSeg.from : arcSeg.to;
            const sweepDir = arcSeg.sweep ? 1 : -1;
            const rx = touchPt.x - arcSeg.cx;
            const ry = touchPt.y - arcSeg.cy;
            const rLen = Math.hypot(rx, ry) || 1;
            const tx = (-sweepDir * ry) / rLen;
            const ty = (sweepDir * rx) / rLen;
            if (Math.abs(lx * tx + ly * ty) >= 0.94) {
              pushRel('tangent', ent.id, ent.id, { segA: i, segB: (i + 1) % segs.length });
            }
          }
        }
      }
    }
  }

  // 3. Concentric circles & nested holes (parent_child / hole_of)
  const circles = prims.filter((e): e is CircleEntity => e.kind === 'circle');
  for (let i = 0; i < circles.length && i < 64; i++) {
    for (let j = i + 1; j < circles.length && j < 64; j++) {
      const c1 = circles[i];
      const c2 = circles[j];
      if (Math.hypot(c1.cx - c2.cx, c1.cy - c2.cy) <= 0.08) {
        pushRel('concentric', c1.id, c2.id);
      }
      if (Math.abs(c1.r - c2.r) <= 0.04) {
        pushRel('equal_geometry', c1.id, c2.id);
      }
    }
  }

  const closedBounds = prims
    .filter(
      (e) =>
        e.layer === 'outer_perimeter' ||
        e.layer === 'outer_profile' ||
        e.layer === 'inner_pockets' ||
        e.layer === 'holes',
    )
    .slice(0, 128)
    .map((e) => ({ ent: e, b: computePrimitiveBoundsMm(e) }))
    .sort((u, v) => v.b.areaApprox - u.b.areaApprox);

  for (let i = 0; i < closedBounds.length; i++) {
    const inner = closedBounds[i];
    if (inner.ent.layer !== 'inner_pockets' && inner.ent.layer !== 'holes') continue;
    for (let j = i - 1; j >= 0; j--) {
      const outer = closedBounds[j];
      if (
        inner.b.minX >= outer.b.minX - 0.1 &&
        inner.b.maxX <= outer.b.maxX + 0.1 &&
        inner.b.minY >= outer.b.minY - 0.1 &&
        inner.b.maxY <= outer.b.maxY + 0.1 &&
        outer.b.areaApprox > inner.b.areaApprox * 1.05
      ) {
        pushRel('hole_of', inner.ent.id, outer.ent.id);
        break;
      }
    }
  }

  // 4. Coincident centerline endpoints to contours/adjacent centerlines (bounded O(n^2) for <= 80 items)
  const openLines = prims.filter(
    (e): e is LineEntity => e.kind === 'line',
  );
  for (let i = 0; i < openLines.length && i < 64; i++) {
    for (let j = i + 1; j < openLines.length && j < 64; j++) {
      const a = openLines[i];
      const b = openLines[j];
      if (
        Math.hypot(a.from.x - b.from.x, a.from.y - b.from.y) <= 0.05 ||
        Math.hypot(a.to.x - b.from.x, a.to.y - b.from.y) <= 0.05 ||
        Math.hypot(a.to.x - b.to.x, a.to.y - b.to.y) <= 0.05 ||
        Math.hypot(a.from.x - b.to.x, a.from.y - b.to.y) <= 0.05
      ) {
        pushRel('coincident', a.id, b.id);
      }
      const la = segLen(a.from, a.to);
      const lb = segLen(b.from, b.to);
      if (la > 1e-4 && lb > 1e-4) {
        const dot =
          Math.abs((a.to.x - a.from.x) * (b.to.x - b.from.x) + (a.to.y - a.from.y) * (b.to.y - b.from.y)) /
          (la * lb);
        if (dot >= 0.998) pushRel('parallel', a.id, b.id);
        else if (dot <= 0.03) pushRel('perpendicular', a.id, b.id);
      }
    }
  }

  return rels;
}

// ============================================================================
// Document Construction & Layer Helpers
// ============================================================================

export function layerToOperationType(
  layer: CncLayerName,
): 'cut_outer' | 'cut_inner' | 'score' {
  if (layer === 'outer_perimeter' || layer === 'outer_profile') return 'cut_outer';
  if (layer === 'inner_pockets' || layer === 'holes') return 'cut_inner';
  return 'score';
}

export function createCircleEntity(
  id: string,
  c: CncCircle,
  extra?: Partial<CircleEntity>,
): CircleEntity {
  return {
    id,
    kind: 'circle',
    layer: c.layer,
    cx: c.cx,
    cy: c.cy,
    r: c.r,
    semantic: {
      role:
        c.layer === 'outer_perimeter' || c.layer === 'outer_profile'
          ? 'outer_boundary'
          : c.layer === 'inner_pockets' || c.layer === 'holes'
            ? 'hole'
            : 'score',
      isTypography: c.isTypography,
      dashed: c.dashed,
      ...extra?.semantic,
    },
    manufacturing: {
      layer: c.layer,
      operationType: layerToOperationType(c.layer),
      fill: c.fill,
      stroke: c.stroke,
      dashed: c.dashed,
      kerfSide:
        c.layer === 'outer_perimeter' || c.layer === 'outer_profile'
          ? 'outside'
          : c.layer === 'inner_pockets' || c.layer === 'holes'
            ? 'inside'
            : 'center',
      ...extra?.manufacturing,
    },
    ...extra,
  };
}

export function createContourOrCompoundFromPath(
  id: string,
  p: CncPath,
  precomputedSegments?: ContourSegment[],
  precomputedClosed?: boolean,
): ContourEntity | CompoundPathEntity | GlyphEntity | null {
  const opType = layerToOperationType(p.layer);
  const role: SemanticRole =
    p.isTypography
      ? 'typography'
      : p.layer === 'outer_perimeter' || p.layer === 'outer_profile'
        ? 'outer_boundary'
        : p.layer === 'inner_pockets' || p.layer === 'holes'
          ? 'inner_pocket'
          : p.dashed
            ? 'dash_hidden'
            : 'score';

  const manufacturing: GeometryManufacturingMetadata = {
    layer: p.layer,
    operationType: opType,
    fill: p.fill,
    fillRule: p.fillRule,
    stroke: p.stroke,
    strokeWidth: p.strokeWidth,
    dashed: p.dashed,
    kerfSide:
      opType === 'cut_outer' ? 'outside' : opType === 'cut_inner' ? 'inside' : 'center',
  };

  if (precomputedSegments && precomputedSegments.length > 0) {
    return {
      id,
      kind: 'contour',
      layer: p.layer,
      closed: precomputedClosed ?? true,
      segments: precomputedSegments,
      semantic: {
        role,
        isTypography: p.isTypography,
        dashed: p.dashed,
      },
      manufacturing,
    };
  }

  const subs = svgPathDToSubpaths(p.d);
  if (subs.length === 0) return null;
  if (subs.length === 1 && !p.fillRule) {
    return {
      id,
      kind: 'contour',
      layer: p.layer,
      closed: subs[0].closed,
      segments: subs[0].segments,
      semantic: {
        role,
        isTypography: p.isTypography,
        dashed: p.dashed,
      },
      manufacturing,
    };
  }

  const subEntities: ContourEntity[] = subs.map((sp, idx) => ({
    id: `${id}-sp${idx + 1}`,
    kind: 'contour',
    layer: p.layer,
    parentId: id,
    closed: sp.closed,
    segments: sp.segments,
    semantic: {
      role: idx === 0 ? role : 'inner_pocket',
      isTypography: p.isTypography,
      dashed: p.dashed,
    },
    manufacturing,
  }));

  if (p.isTypography) {
    return {
      id,
      kind: 'glyph',
      layer: p.layer,
      fillRule: p.fillRule ?? 'evenodd',
      subpaths: subEntities,
      semantic: { role: 'typography', isTypography: true },
      manufacturing,
    };
  }

  return {
    id,
    kind: 'compound_path',
    layer: p.layer,
    fillRule: p.fillRule ?? 'evenodd',
    subpaths: subEntities,
    semantic: { role: 'compound', isTypography: p.isTypography },
    manufacturing,
  };
}

export function buildVectorDocument(params: {
  widthMm: number;
  heightMm: number;
  decimals?: number;
  solidContour?: boolean;
  entities: GeometryEntity[];
  groups?: GeometryGroupRecord[];
  relationships?: GeometryRelationship[];
  metadata?: VectorDocumentMetadata;
}): VectorDocument {
  const entities = params.entities;
  const rootIds = entities.filter((e) => !e.parentId).map((e) => e.id);
  const groups: GeometryGroupRecord[] =
    params.groups ??
    entities
      .filter((e): e is GroupEntity => e.kind === 'group')
      .map((g) => ({
        id: g.id,
        name: g.name,
        layer: g.layer,
        transform: g.transform,
        entityIds: [...g.childIds],
      }));

  const doc: VectorDocument = {
    version: 1,
    units: 'mm',
    widthMm: params.widthMm,
    heightMm: params.heightMm,
    decimals: params.decimals ?? 3,
    solidContour: params.solidContour,
    entities,
    rootIds,
    groups,
    relationships: [],
    metadata: params.metadata ?? {},
  };
  doc.relationships = populateDocumentRelationships(doc, params.relationships ?? []);
  return doc;
}

// ============================================================================
// Canonical Serialization -> SVG (Output Format Only)
// ============================================================================

const SVG_LAYER_COLORS: Record<string, string> = {
  outer_perimeter: '#FF0000',
  outer_profile: '#FF0000',
  inner_pockets: '#0000FF',
  holes: '#0000FF',
  centerlines_score: '#00AA00',
  centerlines: '#00AA00',
  features: '#00AA00',
};

function normalizeCanonicalLayerGroup(layer: CncLayerName): 'outer_perimeter' | 'inner_pockets' | 'centerlines_score' {
  if (layer === 'outer_perimeter' || layer === 'outer_profile') return 'outer_perimeter';
  if (layer === 'inner_pockets' || layer === 'holes') return 'inner_pockets';
  return 'centerlines_score';
}

function serializePrimitiveSvgElement(
  ent: PrimitiveGeometryEntity,
  decimals: number,
  solidContour: boolean,
  isFilledLayer: boolean,
): string | null {
  const typoAttr = ent.semantic?.isTypography ? ' data-vf-typography="true"' : '';
  const confAttr =
    ent.confidence !== undefined && Number.isFinite(ent.confidence)
      ? ` data-vf-confidence="${formatCoordMm(Math.max(0, Math.min(1, ent.confidence)), Math.min(2, decimals))}"`
      : '';
  const srcAttr = ent.sourceRegion
    ? ` data-vf-src="${Math.round(ent.sourceRegion.xPx)},${Math.round(ent.sourceRegion.yPx)},${Math.round(ent.sourceRegion.wPx)},${Math.round(ent.sourceRegion.hPx)}${ent.sourceRegion.tileIndex !== undefined ? `,${ent.sourceRegion.tileIndex}` : ''}"`
    : '';
  const regionAttr =
    ent.sourceRegion?.regionId !== undefined
      ? ` data-vf-region="${ent.sourceRegion.regionId}:${ent.sourceRegion.regionType ?? 'unknown'}"`
      : '';
  const metaAttrs = `${typoAttr}${confAttr}${srcAttr}${regionAttr}`;
  const transformAttr =
    ent.transform && !isIdentityMatrix(ent.transform)
      ? ` transform="${matrixToSvgTransform(ent.transform, 5)}"`
      : '';
  const mfg = ent.manufacturing;
  const isFilled = Boolean(mfg.fill && mfg.fill !== 'none');
  const dashAttr = isFilled
    ? ''
    : solidContour
      ? ' stroke-dasharray="none"'
      : mfg.dashed
        ? ' stroke-dasharray="2.5 1.5"'
        : '';

  if (ent.kind === 'circle') {
    const cx = formatCoordMm(ent.cx, decimals);
    const cy = formatCoordMm(ent.cy, decimals);
    const r = formatCoordMm(ent.r, decimals);
    if (isFilled) {
      const stroke = mfg.stroke ?? 'none';
      return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${mfg.fill}" stroke="${stroke}"${metaAttrs}${transformAttr} />`;
    }
    return `<circle cx="${cx}" cy="${cy}" r="${r}"${dashAttr}${metaAttrs}${transformAttr} />`;
  }

  if (ent.kind === 'ellipse') {
    const cx = formatCoordMm(ent.cx, decimals);
    const cy = formatCoordMm(ent.cy, decimals);
    const rx = formatCoordMm(ent.rx, decimals);
    const ry = formatCoordMm(ent.ry, decimals);
    const rotTransform =
      Math.abs(ent.rotationRad) > 1e-5
        ? ` transform="${matrixToSvgTransform(multiplyMatrices(ent.transform ?? identityMatrix(), rotationMatrix(ent.rotationRad, ent.cx, ent.cy)), 5)}"`
        : transformAttr;
    if (isFilled) {
      return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="${mfg.fill}" stroke="${mfg.stroke ?? 'none'}"${metaAttrs}${rotTransform} />`;
    }
    return `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"${dashAttr}${metaAttrs}${rotTransform} />`;
  }

  let d = '';
  let fillRuleAttr = '';
  let glyphAttr = '';

  if (ent.kind === 'line') {
    d = contourSegmentsToSvgD(
      [{ kind: 'line', from: ent.from, to: ent.to }],
      false,
      decimals,
    );
  } else if (ent.kind === 'circular_arc') {
    d = contourSegmentsToSvgD(
      [
        {
          kind: 'circular_arc',
          from: ent.from,
          to: ent.to,
          cx: ent.cx,
          cy: ent.cy,
          r: ent.r,
          largeArc: ent.largeArc,
          sweep: ent.sweep,
          startAngleRad: ent.startAngleRad,
          endAngleRad: ent.endAngleRad,
        },
      ],
      false,
      decimals,
    );
  } else if (ent.kind === 'quadratic_bezier') {
    d = contourSegmentsToSvgD(
      [{ kind: 'quadratic_bezier', from: ent.from, cp: ent.cp, to: ent.to }],
      false,
      decimals,
    );
  } else if (ent.kind === 'cubic_bezier') {
    d = contourSegmentsToSvgD(
      [{ kind: 'cubic_bezier', from: ent.from, cp1: ent.cp1, cp2: ent.cp2, to: ent.to }],
      false,
      decimals,
    );
  } else if (ent.kind === 'contour') {
    d = contourSegmentsToSvgD(ent.segments, ent.closed, decimals);
  } else {
    // CompoundPathEntity or GlyphEntity
    const parts = ent.subpaths
      .map((sp) => contourSegmentsToSvgD(sp.segments, sp.closed, decimals))
      .filter(Boolean);
    d = parts.join(' ');
    if (ent.fillRule) {
      fillRuleAttr = ` fill-rule="${ent.fillRule}"`;
    }
    if (ent.kind === 'glyph') {
      glyphAttr = ` data-vf-glyph="${ent.text ?? ''}"`;
    }
  }

  if (!d) return null;
  if (isFilled || isFilledLayer) {
    const fill = mfg.fill ?? '#000000';
    const stroke = mfg.stroke ?? 'none';
    return `<path${fillRuleAttr} fill="${fill}" stroke="${stroke}"${glyphAttr}${transformAttr} d="${d}"${metaAttrs} />`;
  }
  return `<path${fillRuleAttr}${dashAttr}${glyphAttr}${transformAttr} d="${d}"${metaAttrs} />`;
}

export function serializeVectorDocumentToSvg(doc: VectorDocument): string {
  const decimals = doc.decimals ?? 3;
  const solidContour = Boolean(doc.solidContour);
  const wStr = formatCoordMm(doc.widthMm, decimals);
  const hStr = formatCoordMm(doc.heightMm, decimals);

  const entityMap = buildEntityMap(doc);
  const layerBuckets: Record<
    'outer_perimeter' | 'inner_pockets' | 'centerlines_score',
    string[]
  > = {
    outer_perimeter: [],
    inner_pockets: [],
    centerlines_score: [],
  };

  const outerPrimitives: PrimitiveGeometryEntity[] = [];
  const collectOuterCheck = (ent: GeometryEntity, depth = 0) => {
    if (depth > 16) return;
    if (ent.kind === 'group') {
      for (const cid of ent.childIds) {
        const c = entityMap.get(cid);
        if (c) collectOuterCheck(c, depth + 1);
      }
      return;
    }
    if (ent.kind === 'instance') {
      const target = entityMap.get(ent.sourceId);
      if (target) collectOuterCheck(target, depth + 1);
      return;
    }
    if (normalizeCanonicalLayerGroup(ent.layer) === 'outer_perimeter') {
      outerPrimitives.push(ent);
    }
  };
  const roots =
    doc.rootIds.length > 0
      ? doc.rootIds.map((id) => entityMap.get(id)).filter((e): e is GeometryEntity => Boolean(e))
      : doc.entities.filter((e) => !e.parentId);
  for (const r of roots) collectOuterCheck(r);

  const isContourFilled =
    outerPrimitives.length > 0 &&
    outerPrimitives.every((e) => Boolean(e.manufacturing.fill && e.manufacturing.fill !== 'none'));

  const renderNodeLines = (
    ent: GeometryEntity,
    indent: string,
    overrideLayer?: CncLayerName,
    depth = 0,
  ): Array<{ bucket: 'outer_perimeter' | 'inner_pockets' | 'centerlines_score'; text: string }> => {
    if (depth > 16) return [];
    const targetLayer = normalizeCanonicalLayerGroup(overrideLayer ?? ent.layer);
    const filled = targetLayer === 'outer_perimeter' && isContourFilled;

    if (ent.kind === 'group') {
      const childBuckets = new Map<
        'outer_perimeter' | 'inner_pockets' | 'centerlines_score',
        string[]
      >();
      for (const cid of ent.childIds) {
        const child = entityMap.get(cid);
        if (!child) continue;
        for (const rendered of renderNodeLines(child, `${indent}  `, undefined, depth + 1)) {
          const arr = childBuckets.get(rendered.bucket) ?? [];
          arr.push(rendered.text);
          childBuckets.set(rendered.bucket, arr);
        }
      }
      const out: Array<{
        bucket: 'outer_perimeter' | 'inner_pockets' | 'centerlines_score';
        text: string;
      }> = [];
      const nameAttr = ent.name ? ` data-vf-group="${ent.name}"` : ` data-vf-group="${ent.id}"`;
      const txAttr = !isIdentityMatrix(ent.transform)
        ? ` transform="${matrixToSvgTransform(ent.transform, 5)}"`
        : '';
      for (const [b, lines] of childBuckets.entries()) {
        if (lines.length === 0) continue;
        out.push({
          bucket: b,
          text: `${indent}<g${nameAttr}${txAttr}>\n${lines.join('\n')}\n${indent}</g>`,
        });
      }
      return out;
    }

    if (ent.kind === 'instance') {
      const source = entityMap.get(ent.sourceId);
      if (!source) return [];
      const childOut = renderNodeLines(source, `${indent}  `, ent.layer ?? source.layer, depth + 1);
      if (childOut.length === 0) return [];
      const mirAttr = ent.mirrored ? ' data-vf-mirrored="true"' : '';
      const tileAttr =
        ent.tileRow !== undefined && ent.tileCol !== undefined
          ? ` data-vf-tile="${ent.tileRow},${ent.tileCol}"`
          : '';
      const txAttr = ` transform="${matrixToSvgTransform(ent.transform, 5)}"`;
      return childOut.map((item) => ({
        bucket: item.bucket,
        text: `${indent}<g data-vf-instance-of="${ent.sourceId}"${mirAttr}${tileAttr}${txAttr}>\n${item.text}\n${indent}</g>`,
      }));
    }

    const elem = serializePrimitiveSvgElement(ent, decimals, solidContour, filled);
    if (!elem) return [];
    return [{ bucket: targetLayer, text: `${indent}${elem}` }];
  };

  for (const r of roots) {
    for (const item of renderNodeLines(r, '    ')) {
      layerBuckets[item.bucket].push(item.text);
    }
  }

  const serializeGroup = (layerId: 'outer_perimeter' | 'inner_pockets' | 'centerlines_score') => {
    const items = layerBuckets[layerId];
    const isFilled = layerId === 'outer_perimeter' && isContourFilled;
    let attrs: string;
    if (isFilled) {
      const firstFill = outerPrimitives[0]?.manufacturing.fill ?? '#000000';
      const singleFill =
        outerPrimitives.length > 0 &&
        outerPrimitives.every((e) => e.manufacturing.fill === firstFill);
      attrs = singleFill
        ? `id="${layerId}" fill-rule="evenodd" fill="${firstFill}" stroke="none"`
        : `id="${layerId}" fill-rule="evenodd" stroke="none"`;
    } else {
      const stroke = SVG_LAYER_COLORS[layerId] ?? '#000000';
      const dashAttr = solidContour ? ' stroke-dasharray="none"' : '';
      attrs = `id="${layerId}" fill="none" stroke="${stroke}" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round"${dashAttr}`;
    }
    if (items.length === 0) return `  <g ${attrs} />`;
    return `  <g ${attrs}>\n${items.join('\n')}\n  </g>`;
  };

  const layers = [
    serializeGroup('outer_perimeter'),
    serializeGroup('inner_pockets'),
    serializeGroup('centerlines_score'),
  ].join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${wStr} ${hStr}" width="${wStr}mm" height="${hStr}mm">`,
    layers,
    '</svg>',
    '',
  ].join('\n');
}

// ============================================================================
// External SVG Importer -> Canonical VectorDocument (Round-Trip & External Import)
// ============================================================================

function readXmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = attrs.match(re);
  return m ? m[1] : null;
}

function normalizeImportedLayer(id: string | null): CncLayerName {
  if (!id) return 'outer_perimeter';
  const low = id.toLowerCase();
  if (low === 'outer_perimeter' || low === 'outer_profile') return low as CncLayerName;
  if (low === 'inner_pockets' || low === 'holes') return low as CncLayerName;
  if (low === 'centerlines_score' || low === 'centerlines' || low === 'features') {
    return low as CncLayerName;
  }
  return 'outer_perimeter';
}

interface SvgTokenTag {
  kind: 'open' | 'close' | 'self';
  tagName: string;
  attrs: string;
}

/**
 * Parses SVG XML cleanly (preserving groups, transforms, compound fill-rule paths, arcs, Beziers,
 * circles, ellipses, lines, polylines, polygons, rects, and instance metadata) into a canonical `VectorDocument`.
 */
export function importSvgToVectorDocument(svgXml: string): VectorDocument {
  const svgTag = svgXml.match(/<svg\b([^>]*)>/i);
  const vbAttr = svgTag ? readXmlAttr(svgTag[1], 'viewBox') : null;
  const vbParts = (vbAttr ?? '0 0 100 100').trim().split(/[\s,]+/).map(Number);
  const widthMm =
    Number.isFinite(vbParts[2]) && vbParts[2] > 0
      ? vbParts[2]
      : parseFloat(readXmlAttr(svgTag?.[1] ?? '', 'width') ?? '100') || 100;
  const heightMm =
    Number.isFinite(vbParts[3]) && vbParts[3] > 0
      ? vbParts[3]
      : parseFloat(readXmlAttr(svgTag?.[1] ?? '', 'height') ?? '100') || 100;

  const entities: GeometryEntity[] = [];
  const prototypeMap = new Map<string, GeometryEntity>();
  let nextId = 1;
  const genId = (prefix: string) => `${prefix}-${nextId++}`;

  interface StackFrame {
    layer: CncLayerName;
    fill?: string;
    fillRule?: 'evenodd' | 'nonzero';
    stroke?: string;
    dashed?: boolean;
    groupEntity?: GroupEntity;
    instanceMeta?: { sourceId: string; transform: Matrix2D; mirrored: boolean; tileRow?: number; tileCol?: number };
    collectedChildIds: string[];
  }

  const stack: StackFrame[] = [
    {
      layer: 'outer_perimeter',
      collectedChildIds: [],
    },
  ];

  const attachToParentOrRoot = (ent: GeometryEntity) => {
    const top = stack[stack.length - 1];
    if (top.groupEntity) {
      ent.parentId = top.groupEntity.id;
      top.groupEntity.childIds.push(ent.id);
    } else if (top.instanceMeta) {
      top.collectedChildIds.push(ent.id);
    }
    entities.push(ent);
  };

  const tagRe = /<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)\b([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(svgXml)) !== null) {
    let tok: SvgTokenTag;
    if (m[1]) {
      tok = { kind: 'close', tagName: m[1].toLowerCase(), attrs: '' };
    } else {
      tok = {
        kind: m[4] === '/' ? 'self' : 'open',
        tagName: m[2].toLowerCase(),
        attrs: m[3] ?? '',
      };
    }

    if (tok.tagName === 'svg' || tok.tagName === '?xml') continue;

    if (tok.kind === 'close') {
      if (tok.tagName === 'g' && stack.length > 1) {
        const frame = stack.pop()!;
        if (frame.instanceMeta && frame.collectedChildIds.length > 0) {
          const { sourceId, transform, mirrored, tileRow, tileCol } = frame.instanceMeta;
          const collectedEntities: GeometryEntity[] = [];
          for (const cid of frame.collectedChildIds) {
            const idx = entities.findIndex((e) => e.id === cid);
            if (idx >= 0) {
              collectedEntities.push(entities[idx]);
            }
          }
          if (collectedEntities.length > 0) {
            if (!prototypeMap.has(sourceId)) {
              if (collectedEntities.length === 1) {
                collectedEntities[0].id = sourceId;
                collectedEntities[0].parentId = '__proto__';
                prototypeMap.set(sourceId, collectedEntities[0]);
              } else {
                for (const ce of collectedEntities) ce.parentId = sourceId;
                const grpProto: GroupEntity = {
                  id: sourceId,
                  kind: 'group',
                  layer: frame.layer,
                  parentId: '__proto__',
                  transform: identityMatrix(),
                  childIds: collectedEntities.map((c) => c.id),
                  semantic: { role: 'motif_master' },
                  manufacturing: {
                    layer: frame.layer,
                    operationType: layerToOperationType(frame.layer),
                  },
                };
                entities.push(grpProto);
                prototypeMap.set(sourceId, grpProto);
              }
            } else {
              const removeSet = new Set(frame.collectedChildIds);
              for (let ri = entities.length - 1; ri >= 0; ri--) {
                if (removeSet.has(entities[ri].id)) entities.splice(ri, 1);
              }
            }
            const inst: InstanceEntity = {
              id: genId('inst'),
              kind: 'instance',
              layer: frame.layer,
              sourceId,
              transform,
              mirrored,
              tileRow,
              tileCol,
              semantic: { role: 'motif_instance' },
              manufacturing: {
                layer: frame.layer,
                operationType: layerToOperationType(frame.layer),
              },
            };
            attachToParentOrRoot(inst);
          }
        }
      }
      continue;
    }

    const parent = stack[stack.length - 1];
    const curLayer = parent.layer;

    if (tok.tagName === 'g') {
      const gid = readXmlAttr(tok.attrs, 'id');
      const dataLayer = readXmlAttr(tok.attrs, 'data-vf-layer');
      const nextLayer = gid
        ? normalizeImportedLayer(gid)
        : dataLayer
          ? normalizeImportedLayer(dataLayer)
          : curLayer;
      const fill = readXmlAttr(tok.attrs, 'fill') ?? parent.fill;
      const fillRule =
        (readXmlAttr(tok.attrs, 'fill-rule') as 'evenodd' | 'nonzero' | null) ?? parent.fillRule;
      const stroke = readXmlAttr(tok.attrs, 'stroke') ?? parent.stroke;
      const dashStr = readXmlAttr(tok.attrs, 'stroke-dasharray');
      const dashed = dashStr ? dashStr !== 'none' : parent.dashed;

      if (tok.kind === 'self') continue;

      const vfGroup = readXmlAttr(tok.attrs, 'data-vf-group');
      const vfInstOf = readXmlAttr(tok.attrs, 'data-vf-instance-of');
      const txAttr = readXmlAttr(tok.attrs, 'transform');
      const txMat = parseSvgTransformAttr(txAttr);

      if (vfInstOf) {
        const mirrored = readXmlAttr(tok.attrs, 'data-vf-mirrored') === 'true';
        const tileRaw = readXmlAttr(tok.attrs, 'data-vf-tile');
        const tileParts = tileRaw ? tileRaw.split(',').map(Number) : [];
        stack.push({
          layer: nextLayer,
          fill,
          fillRule,
          stroke,
          dashed,
          instanceMeta: {
            sourceId: vfInstOf,
            transform: txMat,
            mirrored,
            tileRow: Number.isFinite(tileParts[0]) ? tileParts[0] : undefined,
            tileCol: Number.isFinite(tileParts[1]) ? tileParts[1] : undefined,
          },
          collectedChildIds: [],
        });
      } else if (vfGroup || (txAttr && !isIdentityMatrix(txMat))) {
        const groupEnt: GroupEntity = {
          id: genId('grp'),
          kind: 'group',
          name: vfGroup ?? gid ?? undefined,
          layer: nextLayer,
          transform: txMat,
          childIds: [],
          semantic: { role: 'group' },
          manufacturing: {
            layer: nextLayer,
            operationType: layerToOperationType(nextLayer),
          },
        };
        attachToParentOrRoot(groupEnt);
        stack.push({
          layer: nextLayer,
          fill,
          fillRule,
          stroke,
          dashed,
          groupEntity: groupEnt,
          collectedChildIds: [],
        });
      } else {
        stack.push({
          layer: nextLayer,
          fill,
          fillRule,
          stroke,
          dashed,
          collectedChildIds: [],
        });
      }
      continue;
    }

    const fill = readXmlAttr(tok.attrs, 'fill') ?? parent.fill;
    const fillRule =
      (readXmlAttr(tok.attrs, 'fill-rule') as 'evenodd' | 'nonzero' | null) ?? parent.fillRule;
    const stroke = readXmlAttr(tok.attrs, 'stroke') ?? parent.stroke;
    const dashAttr = readXmlAttr(tok.attrs, 'stroke-dasharray');
    const dashed = dashAttr ? dashAttr !== 'none' : Boolean(parent.dashed);
    const isTypography = readXmlAttr(tok.attrs, 'data-vf-typography') === 'true';
    const glyphText = readXmlAttr(tok.attrs, 'data-vf-glyph');
    const confRaw = readXmlAttr(tok.attrs, 'data-vf-confidence');
    const confidence =
      confRaw !== null && Number.isFinite(Number(confRaw)) ? Number(confRaw) : undefined;
    const srcRaw = readXmlAttr(tok.attrs, 'data-vf-src');
    const srcParts = srcRaw ? srcRaw.split(',').map(Number) : [];
    const sourceRegion: SourceRegionRef | undefined =
      srcParts.length >= 4 && srcParts.slice(0, 4).every(Number.isFinite)
        ? {
            xPx: srcParts[0],
            yPx: srcParts[1],
            wPx: srcParts[2],
            hPx: srcParts[3],
            ...(Number.isFinite(srcParts[4]) ? { tileIndex: srcParts[4] } : {}),
          }
        : undefined;
    const txAttr = readXmlAttr(tok.attrs, 'transform');
    const localTx = txAttr ? parseSvgTransformAttr(txAttr) : undefined;
    const baseTx = localTx && !isIdentityMatrix(localTx) ? localTx : undefined;

    const mfg: GeometryManufacturingMetadata = {
      layer: curLayer,
      operationType: layerToOperationType(curLayer),
      ...(fill && fill !== 'none' ? { fill } : {}),
      ...(fillRule ? { fillRule } : {}),
      ...(stroke ? { stroke } : {}),
      ...(dashed ? { dashed: true } : {}),
      kerfSide:
        curLayer === 'outer_perimeter' || curLayer === 'outer_profile'
          ? 'outside'
          : curLayer === 'inner_pockets' || curLayer === 'holes'
            ? 'inside'
            : 'center',
    };

    if (tok.tagName === 'circle') {
      const cx = Number(readXmlAttr(tok.attrs, 'cx') ?? 0);
      const cy = Number(readXmlAttr(tok.attrs, 'cy') ?? 0);
      const r = Number(readXmlAttr(tok.attrs, 'r') ?? 0);
      if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0) {
        const ent: CircleEntity = {
          id: genId('cir'),
          kind: 'circle',
          layer: curLayer,
          cx,
          cy,
          r,
          ...(confidence !== undefined ? { confidence } : {}),
          ...(sourceRegion ? { sourceRegion } : {}),
          ...(baseTx ? { transform: baseTx } : {}),
          semantic: {
            role: curLayer === 'outer_perimeter' ? 'outer_boundary' : 'hole',
            ...(isTypography ? { isTypography: true } : {}),
            ...(dashed ? { dashed: true } : {}),
          },
          manufacturing: mfg,
        };
        attachToParentOrRoot(ent);
      }
    } else if (tok.tagName === 'ellipse') {
      const cx = Number(readXmlAttr(tok.attrs, 'cx') ?? 0);
      const cy = Number(readXmlAttr(tok.attrs, 'cy') ?? 0);
      const rx = Number(readXmlAttr(tok.attrs, 'rx') ?? 0);
      const ry = Number(readXmlAttr(tok.attrs, 'ry') ?? 0);
      if (Number.isFinite(rx) && Number.isFinite(ry) && rx > 0 && ry > 0) {
        if (Math.abs(rx - ry) <= 1e-4) {
          const ent: CircleEntity = {
            id: genId('cir'),
            kind: 'circle',
            layer: curLayer,
            cx,
            cy,
            r: (rx + ry) * 0.5,
            ...(confidence !== undefined ? { confidence } : {}),
            ...(sourceRegion ? { sourceRegion } : {}),
            ...(baseTx ? { transform: baseTx } : {}),
            semantic: { ...(isTypography ? { isTypography: true } : {}) },
            manufacturing: mfg,
          };
          attachToParentOrRoot(ent);
        } else {
          const ent: EllipseEntity = {
            id: genId('ell'),
            kind: 'ellipse',
            layer: curLayer,
            cx,
            cy,
            rx,
            ry,
            rotationRad: 0,
            ...(confidence !== undefined ? { confidence } : {}),
            ...(sourceRegion ? { sourceRegion } : {}),
            ...(baseTx ? { transform: baseTx } : {}),
            semantic: { ...(isTypography ? { isTypography: true } : {}) },
            manufacturing: mfg,
          };
          attachToParentOrRoot(ent);
        }
      }
    } else if (tok.tagName === 'line') {
      const x1 = Number(readXmlAttr(tok.attrs, 'x1') ?? 0);
      const y1 = Number(readXmlAttr(tok.attrs, 'y1') ?? 0);
      const x2 = Number(readXmlAttr(tok.attrs, 'x2') ?? 0);
      const y2 = Number(readXmlAttr(tok.attrs, 'y2') ?? 0);
      if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
        const ent: LineEntity = {
          id: genId('ln'),
          kind: 'line',
          layer: curLayer,
          from: { x: x1, y: y1 },
          to: { x: x2, y: y2 },
          ...(confidence !== undefined ? { confidence } : {}),
          ...(sourceRegion ? { sourceRegion } : {}),
          ...(baseTx ? { transform: baseTx } : {}),
          semantic: { role: 'score', ...(dashed ? { dashed: true } : {}) },
          manufacturing: mfg,
        };
        attachToParentOrRoot(ent);
      }
    } else if (tok.tagName === 'rect') {
      const x = Number(readXmlAttr(tok.attrs, 'x') ?? 0);
      const y = Number(readXmlAttr(tok.attrs, 'y') ?? 0);
      const w = Number(readXmlAttr(tok.attrs, 'width') ?? 0);
      const h = Number(readXmlAttr(tok.attrs, 'height') ?? 0);
      if (w > 0 && h > 0) {
        const contour = buildContourFromPoints({
          id: genId('rect'),
          pts: [
            { x, y },
            { x: x + w, y },
            { x: x + w, y: y + h },
            { x, y: y + h },
          ],
          closed: true,
          layer: curLayer,
          manufacturing: mfg,
        });
        if (contour) {
          if (baseTx) contour.transform = baseTx;
          attachToParentOrRoot(contour);
        }
      }
    } else if (tok.tagName === 'polygon' || tok.tagName === 'polyline') {
      const rawPts = (readXmlAttr(tok.attrs, 'points') ?? '')
        .trim()
        .split(/[\s,]+/)
        .map(Number)
        .filter((v) => Number.isFinite(v));
      const pts: Point[] = [];
      for (let pi = 0; pi + 1 < rawPts.length; pi += 2) {
        pts.push({ x: rawPts[pi], y: rawPts[pi + 1] });
      }
      const contour = buildContourFromPoints({
        id: genId('poly'),
        pts,
        closed: tok.tagName === 'polygon',
        layer: curLayer,
        manufacturing: mfg,
      });
      if (contour) {
        if (baseTx) contour.transform = baseTx;
        attachToParentOrRoot(contour);
      }
    } else if (tok.tagName === 'path') {
      const d = readXmlAttr(tok.attrs, 'd');
      if (!d) continue;
      const subs = svgPathDToSubpaths(d);
      if (subs.length === 0) continue;

      if (subs.length === 1 && glyphText === null && !fillRule) {
        const contour: ContourEntity = {
          id: genId('cnt'),
          kind: 'contour',
          layer: curLayer,
          closed: subs[0].closed,
          segments: subs[0].segments,
          ...(confidence !== undefined ? { confidence } : {}),
          ...(sourceRegion ? { sourceRegion } : {}),
          ...(baseTx ? { transform: baseTx } : {}),
          semantic: {
            role: isTypography
              ? 'typography'
              : curLayer === 'outer_perimeter'
                ? 'outer_boundary'
                : curLayer === 'inner_pockets'
                  ? 'inner_pocket'
                  : dashed
                    ? 'dash_hidden'
                    : 'score',
            ...(isTypography ? { isTypography: true } : {}),
            ...(dashed ? { dashed: true } : {}),
          },
          manufacturing: mfg,
        };
        attachToParentOrRoot(contour);
      } else {
        const parentId = genId(glyphText !== null ? 'glyph' : 'cmp');
        const subEntities: ContourEntity[] = subs.map((sp, idx) => ({
          id: `${parentId}-sp${idx + 1}`,
          kind: 'contour',
          layer: curLayer,
          parentId,
          closed: sp.closed,
          segments: sp.segments,
          semantic: {
            role: idx === 0 ? 'outer_boundary' : 'inner_pocket',
            ...(isTypography ? { isTypography: true } : {}),
            ...(dashed ? { dashed: true } : {}),
          },
          manufacturing: mfg,
        }));
        const ent: CompoundPathEntity | GlyphEntity =
          glyphText !== null
            ? {
                id: parentId,
                kind: 'glyph',
                layer: curLayer,
                fillRule: fillRule ?? 'evenodd',
                subpaths: subEntities,
                ...(glyphText ? { text: glyphText } : {}),
                ...(confidence !== undefined ? { confidence } : {}),
                ...(sourceRegion ? { sourceRegion } : {}),
                ...(baseTx ? { transform: baseTx } : {}),
                semantic: { role: 'typography', isTypography: true },
                manufacturing: mfg,
              }
            : {
                id: parentId,
                kind: 'compound_path',
                layer: curLayer,
                fillRule: fillRule ?? 'evenodd',
                subpaths: subEntities,
                ...(confidence !== undefined ? { confidence } : {}),
                ...(sourceRegion ? { sourceRegion } : {}),
                ...(baseTx ? { transform: baseTx } : {}),
                semantic: { role: 'compound', ...(isTypography ? { isTypography: true } : {}) },
                manufacturing: mfg,
              };
        attachToParentOrRoot(ent);
      }
    }
  }

  return buildVectorDocument({
    widthMm,
    heightMm,
    decimals: 3,
    entities,
    metadata: {},
  });
}

// ============================================================================
// Centerline Deduplication, Symmetry & Tile Repeat on Canonical Entities
// ============================================================================

export function deduplicateCenterlineEntities(
  closedEntities: Array<ContourEntity | CompoundPathEntity | GlyphEntity>,
  centerlineEntities: ContourEntity[],
  tolMm = 0.02,
): { kept: ContourEntity[]; dedupedCount: number } {
  const seenSegs: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
  const pushContourLines = (c: ContourEntity) => {
    for (const seg of c.segments) {
      if (seg.kind === 'line') {
        seenSegs.push({ x1: seg.from.x, y1: seg.from.y, x2: seg.to.x, y2: seg.to.y });
      }
    }
  };
  for (const e of closedEntities) {
    if (e.kind === 'contour') pushContourLines(e);
    else for (const sp of e.subpaths) pushContourLines(sp);
  }

  const segMatch = (
    a: { x1: number; y1: number; x2: number; y2: number },
    b: { x1: number; y1: number; x2: number; y2: number },
  ) =>
    (Math.hypot(a.x1 - b.x1, a.y1 - b.y1) <= tolMm &&
      Math.hypot(a.x2 - b.x2, a.y2 - b.y2) <= tolMm) ||
    (Math.hypot(a.x1 - b.x2, a.y1 - b.y2) <= tolMm &&
      Math.hypot(a.x2 - b.x1, a.y2 - b.y1) <= tolMm);

  const kept: ContourEntity[] = [];
  let dedupedCount = 0;

  for (const cl of centerlineEntities) {
    if (cl.segments.length === 1 && cl.segments[0].kind === 'line') {
      const l = cl.segments[0];
      const seg = { x1: l.from.x, y1: l.from.y, x2: l.to.x, y2: l.to.y };
      if (seenSegs.some((s) => segMatch(s, seg))) {
        dedupedCount++;
        continue;
      }
      seenSegs.push(seg);
    }
    kept.push(cl);
  }

  return { kept, dedupedCount };
}

/**
 * Applies horizontal, vertical, or quad symmetry directly to canonical entities
 * without SVG string parsing, tagging mirrored clones with `symmetryOriginId` for `mirrored` relationships.
 */
export function applySymmetryToEntities(params: {
  symmetryMode: SymmetryMode;
  widthMm: number;
  heightMm: number;
  decimals: number;
  entities: PrimitiveGeometryEntity[];
}): PrimitiveGeometryEntity[] {
  if (params.symmetryMode === 'none') return params.entities;
  const { widthMm, heightMm, decimals } = params;
  const midX = widthMm * 0.5;
  const midY = heightMm * 0.5;
  const mirrorX = params.symmetryMode === 'mirror_x' || params.symmetryMode === 'quad_mirror';
  const mirrorY = params.symmetryMode === 'mirror_y' || params.symmetryMode === 'quad_mirror';
  const seamTol = 0.05;

  const out: PrimitiveGeometryEntity[] = [];
  const seenCircles = new Set<string>();
  const seenSignatures = new Set<string>();

  const signatureFor = (ent: PrimitiveGeometryEntity): string => {
    if (ent.kind === 'circle') {
      return `C:${ent.layer}:${Math.round(ent.cx * 20)}:${Math.round(ent.cy * 20)}:${Math.round(ent.r * 20)}`;
    }
    if (ent.kind === 'contour') {
      return `P:${ent.layer}:${contourSegmentsToSvgD(ent.segments, ent.closed, decimals)}`;
    }
    if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      return `M:${ent.layer}:${ent.subpaths.map((sp) => contourSegmentsToSvgD(sp.segments, sp.closed, decimals)).join('|')}`;
    }
    const b = computePrimitiveBoundsMm(ent);
    return `O:${ent.kind}:${ent.layer}:${formatCoordMm(b.minX, decimals)}:${formatCoordMm(b.minY, decimals)}:${formatCoordMm(b.maxX, decimals)}:${formatCoordMm(b.maxY, decimals)}`;
  };

  const pushUnique = (ent: PrimitiveGeometryEntity) => {
    const sig = signatureFor(ent);
    if (ent.kind === 'circle') {
      if (seenCircles.has(sig)) return;
      seenCircles.add(sig);
    } else {
      if (seenSignatures.has(sig)) return;
      seenSignatures.add(sig);
    }
    out.push(ent);
  };

  for (const ent of params.entities) {
    if (ent.kind === 'circle') {
      if ((mirrorX && ent.cx > midX + seamTol) || (mirrorY && ent.cy > midY + seamTol)) continue;
      const cx = mirrorX && Math.abs(ent.cx - midX) <= seamTol ? midX : ent.cx;
      const cy = mirrorY && Math.abs(ent.cy - midY) <= seamTol ? midY : ent.cy;
      const base: CircleEntity = { ...ent, cx, cy };
      pushUnique(base);
      if (mirrorX && Math.abs(cx - midX) > seamTol) {
        pushUnique({
          ...base,
          id: `${ent.id}-mx`,
          cx: widthMm - cx,
          semantic: { ...base.semantic, symmetryOriginId: ent.id },
        });
      }
      if (mirrorY && Math.abs(cy - midY) > seamTol) {
        pushUnique({
          ...base,
          id: `${ent.id}-my`,
          cy: heightMm - cy,
          semantic: { ...base.semantic, symmetryOriginId: ent.id },
        });
      }
      if (mirrorX && mirrorY && Math.abs(cx - midX) > seamTol && Math.abs(cy - midY) > seamTol) {
        pushUnique({
          ...base,
          id: `${ent.id}-mxy`,
          cx: widthMm - cx,
          cy: heightMm - cy,
          semantic: { ...base.semantic, symmetryOriginId: ent.id },
        });
      }
      continue;
    }

    const b = computePrimitiveBoundsMm(ent);
    const keepSpanning = ent.layer === 'outer_perimeter' || ent.layer === 'outer_profile';
    const spansCenter =
      keepSpanning &&
      (!mirrorX || Math.abs(b.cx - midX) <= widthMm * 0.12) &&
      (!mirrorY || Math.abs(b.cy - midY) <= heightMm * 0.12);
    if (spansCenter) {
      pushUnique(ent);
      continue;
    }

    const inX = !mirrorX || b.cx <= midX + seamTol;
    const inY = !mirrorY || b.cy <= midY + seamTol;
    if (!(inX && inY)) continue;

    pushUnique(ent);
    const nearMidX = Math.abs(b.cx - midX) <= 0.15;
    const nearMidY = Math.abs(b.cy - midY) <= 0.15;

    if (mirrorX && !nearMidX) {
      const m = mirrorAxisMatrix(true, false, widthMm, heightMm);
      const clone = transformPrimitiveEntity(ent, m, `${ent.id}-mx`);
      clone.semantic = { ...clone.semantic, symmetryOriginId: ent.id };
      pushUnique(clone);
    }
    if (mirrorY && !nearMidY) {
      const m = mirrorAxisMatrix(false, true, widthMm, heightMm);
      const clone = transformPrimitiveEntity(ent, m, `${ent.id}-my`);
      clone.semantic = { ...clone.semantic, symmetryOriginId: ent.id };
      pushUnique(clone);
    }
    if (mirrorX && mirrorY && !nearMidX && !nearMidY) {
      const m = mirrorAxisMatrix(true, true, widthMm, heightMm);
      const clone = transformPrimitiveEntity(ent, m, `${ent.id}-mxy`);
      clone.semantic = { ...clone.semantic, symmetryOriginId: ent.id };
      pushUnique(clone);
    }
  }

  return out;
}

/**
 * Canonical Tile / Motif Repeat on typed entities:
 * keeps spanning frames directly, promotes selected master cell entities to reusable prototypes
 * (`parentId = '__proto__'`), and places exact `InstanceEntity` clones with `Matrix2D` transforms
 * and `0.05 mm` seam welding.
 */
export function applyTileRepeatToEntities(params: {
  config?: {
    enabled: boolean;
    cols: number;
    rows: number;
    sourceUnit: 'auto_cleanest' | 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
    mirrorAlternate: boolean;
    weldToleranceMm?: number;
  };
  widthMm: number;
  heightMm: number;
  decimals: number;
  entities: PrimitiveGeometryEntity[];
}): { entities: GeometryEntity[]; applied: boolean } {
  const cfg = params.config;
  if (!cfg || !cfg.enabled) return { entities: params.entities, applied: false };
  const cols = Math.max(1, Math.min(8, Math.round(cfg.cols || 1)));
  const rows = Math.max(1, Math.min(8, Math.round(cfg.rows || 1)));
  if (cols === 1 && rows === 1) return { entities: params.entities, applied: false };

  const weldTol = Math.max(0.005, cfg.weldToleranceMm ?? 0.05);
  const { widthMm, heightMm } = params;

  const isSpanningFrame = (b: EntityBoundsMm) =>
    b.maxX - b.minX >= widthMm * 0.72 && b.maxY - b.minY >= heightMm * 0.72;

  const spanningFrames: PrimitiveGeometryEntity[] = [];
  const candidates: Array<{
    ent: PrimitiveGeometryEntity;
    bounds: EntityBoundsMm;
    score: number;
  }> = [];

  for (const ent of params.entities) {
    const bounds = computePrimitiveBoundsMm(ent);
    const isOuter = ent.layer === 'outer_perimeter' || ent.layer === 'outer_profile';
    if (isOuter && isSpanningFrame(bounds)) {
      spanningFrames.push(ent);
    } else {
      const area = Math.max(0.1, (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY));
      const segCount =
        ent.kind === 'circle'
          ? 2
          : ent.kind === 'contour'
            ? ent.segments.length
            : ent.kind === 'compound_path' || ent.kind === 'glyph'
              ? ent.subpaths.reduce((s, sp) => s + sp.segments.length, 0)
              : 2;
      const hasBeziers =
        ent.kind === 'cubic_bezier' ||
        ent.kind === 'quadratic_bezier' ||
        (ent.kind === 'contour' &&
          ent.segments.some((sg) => sg.kind === 'cubic_bezier' || sg.kind === 'quadratic_bezier'));
      candidates.push({
        ent,
        bounds,
        score: ent.kind === 'circle' ? 100 : (area * (hasBeziers ? 2 : 1)) / Math.max(4, segCount),
      });
    }
  }

  if (candidates.length === 0) return { entities: params.entities, applied: false };

  let domMinX = Infinity;
  let domMinY = Infinity;
  let domMaxX = -Infinity;
  let domMaxY = -Infinity;
  for (const c of candidates) {
    if (c.bounds.minX < domMinX) domMinX = c.bounds.minX;
    if (c.bounds.maxX > domMaxX) domMaxX = c.bounds.maxX;
    if (c.bounds.minY < domMinY) domMinY = c.bounds.minY;
    if (c.bounds.maxY > domMaxY) domMaxY = c.bounds.maxY;
  }

  let frameMinX = Infinity;
  let frameMaxX = -Infinity;
  let frameMinY = Infinity;
  let frameMaxY = -Infinity;
  for (const f of spanningFrames) {
    const fb = computePrimitiveBoundsMm(f);
    frameMinX = Math.min(frameMinX, fb.minX);
    frameMaxX = Math.max(frameMaxX, fb.maxX);
    frameMinY = Math.min(frameMinY, fb.minY);
    frameMaxY = Math.max(frameMaxY, fb.maxY);
  }
  const hasSpanning = spanningFrames.length > 0;
  const domW = Math.max(1e-3, domMaxX - domMinX);
  const domH = Math.max(1e-3, domMaxY - domMinY);
  const frameMidX = Number.isFinite(frameMinX) ? (frameMinX + frameMaxX) * 0.5 : (domMinX + domMaxX) * 0.5;
  const frameMidY = Number.isFinite(frameMinY) ? (frameMinY + frameMaxY) * 0.5 : (domMinY + domMaxY) * 0.5;
  const domMidX =
    hasSpanning && frameMidX > domMinX && frameMidX < domMaxX ? frameMidX : (domMinX + domMaxX) * 0.5;
  const domMidY =
    hasSpanning && frameMidY > domMinY && frameMidY < domMaxY ? frameMidY : (domMinY + domMaxY) * 0.5;

  type QuadrantKey = 'top_left' | 'top_right' | 'bottom_left' | 'bottom_right';
  const quadrants: Record<QuadrantKey, typeof candidates> = {
    top_left: [],
    top_right: [],
    bottom_left: [],
    bottom_right: [],
  };
  for (const c of candidates) {
    const right = c.bounds.cx >= domMidX;
    const bottom = c.bounds.cy >= domMidY;
    const key: QuadrantKey =
      !right && !bottom
        ? 'top_left'
        : right && !bottom
          ? 'top_right'
          : !right && bottom
            ? 'bottom_left'
            : 'bottom_right';
    quadrants[key].push(c);
  }
  const populated = (Object.keys(quadrants) as QuadrantKey[]).filter((k) => quadrants[k].length > 0);
  const isSingleMaster =
    candidates.length === 1 ||
    populated.length <= 1 ||
    (!hasSpanning && domW <= (widthMm / cols) * 1.15 && domH <= (heightMm / rows) * 1.15);

  let selected: typeof candidates;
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

  if (isSingleMaster) {
    selected = candidates;
    const padX = Math.max(0.5, domW * 0.08);
    const padY = Math.max(0.5, domH * 0.08);
    srcX0 = domMinX - padX;
    srcX1 = domMaxX + padX;
    srcY0 = domMinY - padY;
    srcY1 = domMaxY + padY;
    if (hasSpanning) {
      targetX0 = Math.max(0, domMinX - padX * 0.5);
      targetY0 = Math.max(0, domMinY - padY * 0.5);
      targetW = Math.min(widthMm - targetX0, domW + padX);
      targetH = Math.min(heightMm - targetY0, domH + padY);
    } else {
      const mx = widthMm * 0.04;
      const my = heightMm * 0.04;
      targetX0 = mx;
      targetY0 = my;
      targetW = widthMm - mx * 2;
      targetH = heightMm - my * 2;
    }
  } else {
    let chosenKey: QuadrantKey;
    if (cfg.sourceUnit !== 'auto_cleanest' && quadrants[cfg.sourceUnit].length > 0) {
      chosenKey = cfg.sourceUnit;
    } else {
      const counts = populated.map((k) => quadrants[k].length).sort((a, b) => a - b);
      const med = counts[Math.floor(counts.length / 2)] || 1;
      let bestKey = populated[0];
      let bestScore = -Infinity;
      for (const k of populated) {
        const list = quadrants[k];
        const s = list.reduce((acc, item) => acc + item.score, 0) / list.length - Math.abs(list.length - med) * 0.25;
        if (s > bestScore) {
          bestScore = s;
          bestKey = k;
        }
      }
      chosenKey = bestKey;
    }
    selected = quadrants[chosenKey];
    const isRight = chosenKey === 'top_right' || chosenKey === 'bottom_right';
    const isBottom = chosenKey === 'bottom_left' || chosenKey === 'bottom_right';
    srcX0 = isRight ? domMidX : domMinX;
    srcX1 = isRight ? domMaxX : domMidX;
    srcY0 = isBottom ? domMidY : domMinY;
    srcY1 = isBottom ? domMaxY : domMidY;
    if (cfg.mirrorAlternate) {
      normFlipX = isRight;
      normFlipY = isBottom;
    }
    if (hasSpanning) {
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
  const scaleX = cellW / srcW;
  const scaleY = cellH / srcH;

  // Normalize master prototypes into unit-cell local space [0, cellW] x [0, cellH] with seam snapping
  const snapNormPt = (pt: Point): Point => {
    let lx = (pt.x - srcX0) * scaleX;
    let ly = (pt.y - srcY0) * scaleY;
    if (Math.abs(lx) <= weldTol) lx = 0;
    else if (Math.abs(lx - cellW) <= weldTol) lx = cellW;
    if (Math.abs(ly) <= weldTol) ly = 0;
    else if (Math.abs(ly - cellH) <= weldTol) ly = cellH;
    return { x: lx, y: ly };
  };
  const snapNormSeg = (seg: ContourSegment): ContourSegment => {
    if (seg.kind === 'line') {
      return { kind: 'line', from: snapNormPt(seg.from), to: snapNormPt(seg.to) };
    }
    if (seg.kind === 'circular_arc') {
      return buildCircularArcSegment({
        from: snapNormPt(seg.from),
        to: snapNormPt(seg.to),
        r: seg.r * ((scaleX + scaleY) * 0.5),
        largeArc: seg.largeArc,
        sweep: seg.sweep,
        cx: (seg.cx - srcX0) * scaleX,
        cy: (seg.cy - srcY0) * scaleY,
      });
    }
    if (seg.kind === 'quadratic_bezier') {
      return {
        kind: 'quadratic_bezier',
        from: snapNormPt(seg.from),
        cp: snapNormPt(seg.cp),
        to: snapNormPt(seg.to),
      };
    }
    return {
      kind: 'cubic_bezier',
      from: snapNormPt(seg.from),
      cp1: snapNormPt(seg.cp1),
      cp2: snapNormPt(seg.cp2),
      to: snapNormPt(seg.to),
    };
  };

  const prototypes: PrimitiveGeometryEntity[] = selected.map(({ ent }, idx) => {
    const pid = `motif-proto-${idx + 1}`;
    let normEnt: PrimitiveGeometryEntity;
    if (ent.kind === 'contour') {
      normEnt = {
        ...ent,
        id: pid,
        parentId: '__proto__',
        segments: ent.segments.map(snapNormSeg),
        semantic: { ...ent.semantic, role: 'motif_master' },
      };
    } else if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      normEnt = {
        ...ent,
        id: pid,
        parentId: '__proto__',
        subpaths: ent.subpaths.map((sp, spIdx) => ({
          ...sp,
          id: `${pid}-sp${spIdx + 1}`,
          parentId: pid,
          segments: sp.segments.map(snapNormSeg),
        })),
        semantic: { ...ent.semantic, role: 'motif_master' },
      };
    } else {
      const m = multiplyMatrices(
        scaleMatrix(scaleX, scaleY),
        translationMatrix(-srcX0, -srcY0),
      );
      normEnt = transformPrimitiveEntity(ent, m, pid);
      normEnt.parentId = '__proto__';
      normEnt.semantic = { ...normEnt.semantic, role: 'motif_master' };
    }
    return normEnt;
  });

  const outEntities: GeometryEntity[] = [...spanningFrames, ...prototypes];
  let instSeq = 1;

  for (let row = 0; row < rows; row++) {
    const cellY0 = targetY0 + row * cellH;
    const rowFlipY = Boolean(cfg.mirrorAlternate) && row % 2 === 1;
    const flipY = normFlipY !== rowFlipY;
    for (let col = 0; col < cols; col++) {
      const cellX0 = targetX0 + col * cellW;
      const colFlipX = Boolean(cfg.mirrorAlternate) && col % 2 === 1;
      const flipX = normFlipX !== colFlipX;
      const sx = flipX ? -1 : 1;
      const sy = flipY ? -1 : 1;
      const tx = cellX0 + (flipX ? cellW : 0);
      const ty = cellY0 + (flipY ? cellH : 0);
      const mat: Matrix2D = [sx, 0, 0, sy, tx, ty];
      const mirrored = flipX || flipY;

      for (const proto of prototypes) {
        outEntities.push({
          id: `motif-inst-${instSeq++}`,
          kind: 'instance',
          layer: proto.layer,
          sourceId: proto.id,
          transform: mat,
          mirrored,
          tileRow: row,
          tileCol: col,
          semantic: { role: 'motif_instance' },
          manufacturing: {
            layer: proto.layer,
            operationType: layerToOperationType(proto.layer),
          },
        });
      }
    }
  }

  return { entities: outEntities, applied: true };
}

