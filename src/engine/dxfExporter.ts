import type { SheetCamPlan, ToolpathSegment } from './camToolpath';
import { CncLayerName, Point } from './types';
import {
  ContourSegment,
  importSvgToVectorDocument,
  resolveWorldPrimitives,
  sampleCubicBezierPoints,
  sampleQuadraticBezierPoints,
  VectorDocument,
} from './vectorDocument';

export type DxfVersion = 'R14' | 'R12' | 'R2010';

function mapLayerToDxf(layer: CncLayerName): {
  layerName: 'OUTER_CUT' | 'INNER_POCKET' | 'ETCH_SCORE';
  aciColor: number;
} {
  if (layer === 'outer_perimeter' || layer === 'outer_profile') {
    return { layerName: 'OUTER_CUT', aciColor: 1 }; // Red
  }
  if (layer === 'inner_pockets' || layer === 'holes') {
    return { layerName: 'INNER_POCKET', aciColor: 5 }; // Blue
  }
  return { layerName: 'ETCH_SCORE', aciColor: 3 }; // Green
}

function fmtDxf(val: number): string {
  const rounded = Math.round(val * 10000) / 10000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(4);
}

const normDeg = (deg: number) => ((deg % 360) + 360) % 360;

/**
 * Exports a canonical `VectorDocument` directly to an industrial AutoCAD R12/R14/R2010 ASCII DXF
 * in millimeters ($INSUNITS = 4) without passing through SVG XML strings.
 * Preserves native `CIRCLE`, exact `ARC` (using canonical centers & angles), `LINE`, and `LWPOLYLINE`/`POLYLINE`,
 * resolving `GroupEntity` & `InstanceEntity` transforms and discretizing Beziers/ellipses strictly at export boundary.
 */
export function exportVectorDocumentToDxf(
  doc: VectorDocument,
  version: DxfVersion = 'R14',
): string {
  const heightMm = doc.heightMm || 100;
  const acadVer = version === 'R12' ? 'AC1009' : version === 'R2010' ? 'AC1024' : 'AC1014';

  const entities: string[] = [];
  const seenSegs = new Set<string>();
  const seenCircles = new Set<string>();

  const isDupSeg = (layer: string, x1: number, y1: number, x2: number, y2: number): boolean => {
    const ax = Math.round(x1 * 100);
    const ay = Math.round(y1 * 100);
    const bx = Math.round(x2 * 100);
    const by = Math.round(y2 * 100);
    const key =
      ax < bx || (ax === bx && ay <= by)
        ? `${layer}:${ax}:${ay}-${bx}:${by}`
        : `${layer}:${bx}:${by}-${ax}:${ay}`;
    if (seenSegs.has(key)) return true;
    seenSegs.add(key);
    return false;
  };

  const emitLine = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-5) return;
    if (isDupSeg(layer, x1, y1, x2, y2)) return;
    entities.push(
      '0', 'LINE',
      '8', layer,
      '10', fmtDxf(x1),
      '20', fmtDxf(heightMm - y1),
      '11', fmtDxf(x2),
      '21', fmtDxf(heightMm - y2),
    );
  };

  const emitPolyline = (layer: string, pts: Point[], closed: boolean) => {
    if (pts.length < 2) return;
    if (version === 'R12') {
      entities.push('0', 'POLYLINE', '8', layer, '66', '1', '70', closed ? '1' : '0');
      for (const pt of pts) {
        entities.push('0', 'VERTEX', '8', layer, '10', fmtDxf(pt.x), '20', fmtDxf(heightMm - pt.y));
      }
      entities.push('0', 'SEQEND');
      return;
    }
    entities.push(
      '0', 'LWPOLYLINE',
      '8', layer,
      '90', String(pts.length),
      '70', closed ? '1' : '0',
    );
    for (const pt of pts) {
      entities.push('10', fmtDxf(pt.x), '20', fmtDxf(heightMm - pt.y));
    }
  };

  const emitCircle = (layer: string, cx: number, cy: number, r: number) => {
    const cKey = `${layer}:${Math.round(cx * 100)}:${Math.round(cy * 100)}:${Math.round(r * 100)}`;
    if (seenCircles.has(cKey)) return;
    seenCircles.add(cKey);
    entities.push(
      '0', 'CIRCLE',
      '8', layer,
      '10', fmtDxf(cx),
      '20', fmtDxf(heightMm - cy),
      '40', fmtDxf(r),
    );
  };

  const emitCircularArc = (
    layer: string,
    seg: {
      from: Point;
      to: Point;
      cx: number;
      cy: number;
      r: number;
      sweep: boolean;
      startAngleRad: number;
      endAngleRad: number;
    },
  ) => {
    if (Math.hypot(seg.to.x - seg.from.x, seg.to.y - seg.from.y) < 1e-6) return;
    const cyCad = heightMm - seg.cy;
    const a1 = normDeg((-seg.startAngleRad * 180) / Math.PI);
    const a2 = normDeg((-seg.endAngleRad * 180) / Math.PI);
    const startAngle = seg.sweep ? a2 : a1;
    const endAngle = seg.sweep ? a1 : a2;
    entities.push(
      '0', 'ARC',
      '8', layer,
      '10', fmtDxf(seg.cx),
      '20', fmtDxf(cyCad),
      '40', fmtDxf(seg.r),
      '50', fmtDxf(startAngle),
      '51', fmtDxf(endAngle),
    );
  };

  const emitSegments = (layer: string, segments: ContourSegment[], closed: boolean) => {
    if (segments.length === 0) return;
    const isAllLines = segments.every((s) => s.kind === 'line');
    if (isAllLines) {
      const pts: Point[] = [{ ...segments[0].from }];
      for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        const isLastClosing =
          closed &&
          i === segments.length - 1 &&
          Math.hypot(s.to.x - pts[0].x, s.to.y - pts[0].y) < 1e-4;
        if (!isLastClosing) {
          pts.push({ ...s.to });
        }
      }
      if (pts.length === 2 && !closed) {
        emitLine(layer, pts[0].x, pts[0].y, pts[1].x, pts[1].y);
      } else {
        emitPolyline(layer, pts, closed);
      }
      return;
    }

    for (const seg of segments) {
      if (seg.kind === 'line') {
        emitLine(layer, seg.from.x, seg.from.y, seg.to.x, seg.to.y);
      } else if (seg.kind === 'circular_arc') {
        emitCircularArc(layer, seg);
      } else if (seg.kind === 'quadratic_bezier') {
        const pts = sampleQuadraticBezierPoints(seg, 12);
        let prev = seg.from;
        for (const pt of pts) {
          emitLine(layer, prev.x, prev.y, pt.x, pt.y);
          prev = pt;
        }
      } else {
        const pts = sampleCubicBezierPoints(seg, 12);
        let prev = seg.from;
        for (const pt of pts) {
          emitLine(layer, prev.x, prev.y, pt.x, pt.y);
          prev = pt;
        }
      }
    }
    if (closed && segments.length > 0) {
      const first = segments[0].from;
      const last = segments[segments.length - 1].to;
      if (Math.hypot(first.x - last.x, first.y - last.y) > 1e-4) {
        emitLine(layer, last.x, last.y, first.x, first.y);
      }
    }
  };

  for (const ent of resolveWorldPrimitives(doc)) {
    const mapped = mapLayerToDxf(ent.layer);
    const layer = mapped.layerName;

    if (ent.kind === 'circle') {
      emitCircle(layer, ent.cx, ent.cy, ent.r);
    } else if (ent.kind === 'ellipse') {
      const pts: Point[] = [];
      const cosR = Math.cos(ent.rotationRad);
      const sinR = Math.sin(ent.rotationRad);
      for (let k = 0; k < 36; k++) {
        const t = (k / 36) * Math.PI * 2;
        const lx = ent.rx * Math.cos(t);
        const ly = ent.ry * Math.sin(t);
        pts.push({
          x: ent.cx + lx * cosR - ly * sinR,
          y: ent.cy + lx * sinR + ly * cosR,
        });
      }
      emitPolyline(layer, pts, true);
    } else if (ent.kind === 'line') {
      emitLine(layer, ent.from.x, ent.from.y, ent.to.x, ent.to.y);
    } else if (ent.kind === 'circular_arc') {
      emitCircularArc(layer, ent);
    } else if (ent.kind === 'quadratic_bezier') {
      const pts = sampleQuadraticBezierPoints(ent, 12);
      let prev = ent.from;
      for (const pt of pts) {
        emitLine(layer, prev.x, prev.y, pt.x, pt.y);
        prev = pt;
      }
    } else if (ent.kind === 'cubic_bezier') {
      const pts = sampleCubicBezierPoints(ent, 12);
      let prev = ent.from;
      for (const pt of pts) {
        emitLine(layer, prev.x, prev.y, pt.x, pt.y);
        prev = pt;
      }
    } else if (ent.kind === 'contour') {
      emitSegments(layer, ent.segments, ent.closed);
    } else {
      for (const sp of ent.subpaths) {
        emitSegments(layer, sp.segments, sp.closed);
      }
    }
  }

  const layerDefs: Array<[string, number]> = [
    ['OUTER_CUT', 1],
    ['INNER_POCKET', 5],
    ['ETCH_SCORE', 3],
  ];

  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$ACADVER',
    '1', acadVer,
    '9', '$INSUNITS',
    '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'TABLES',
    '0', 'TABLE',
    '2', 'LAYER',
    '70', String(layerDefs.length),
  ];

  for (const [name, color] of layerDefs) {
    lines.push('0', 'LAYER', '2', name, '70', '0', '62', String(color), '6', 'CONTINUOUS');
  }

  lines.push(
    '0', 'ENDTAB',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',
    ...entities,
    '0', 'ENDSEC',
    '0', 'EOF',
    '',
  );

  return lines.join('\n');
}

/**
 * Converts an external SVG string into a DXF via canonical `importSvgToVectorDocument` -> `exportVectorDocumentToDxf`.
 * Internal VectorForge pipelines should call `exportVectorDocumentToDxf` directly.
 */
export function exportCncSvgToDxf(svgXml: string, version: DxfVersion = 'R14'): string {
  if (!/<svg\b/i.test(svgXml)) {
    throw new Error('Cannot export DXF: invalid SVG document.');
  }
  const doc = importSvgToVectorDocument(svgXml);
  return exportVectorDocumentToDxf(doc, version);
}

/**
 * Exports a kerf-compensated AutoCAD DXF directly from an active `SheetCamPlan`
 * so Toolpath Sim, SVG, DXF, and G-Code share one single source of truth.
 */
export function exportCamPlanToDxf(
  plan: SheetCamPlan,
  version: DxfVersion = 'R14',
  opts: { includeLeads?: boolean } = {},
): string {
  const includeLeads = opts.includeLeads ?? true;
  const acadVer = version === 'R12' ? 'AC1009' : version === 'R2010' ? 'AC1024' : 'AC1014';
  const heightMm = plan.heightMm || 100;

  const entities: string[] = [];
  const seenSegs = new Set<string>();
  const seenCircles = new Set<string>();

  const toDxfLayer = (layer: string) =>
    layer === 'outer_perimeter'
      ? 'OUTER_CUT'
      : layer === 'inner_pockets'
        ? 'INNER_POCKET'
        : 'ETCH_SCORE';

  const emitLine = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-5) return;
    const ax = Math.round(x1 * 100);
    const ay = Math.round(y1 * 100);
    const bx = Math.round(x2 * 100);
    const by = Math.round(y2 * 100);
    const key =
      ax < bx || (ax === bx && ay <= by)
        ? `${layer}:${ax}:${ay}-${bx}:${by}`
        : `${layer}:${bx}:${by}-${ax}:${ay}`;
    if (seenSegs.has(key)) return;
    seenSegs.add(key);
    entities.push(
      '0', 'LINE',
      '8', layer,
      '10', fmtDxf(x1),
      '20', fmtDxf(heightMm - y1),
      '11', fmtDxf(x2),
      '21', fmtDxf(heightMm - y2),
    );
  };

  const emitSeg = (layer: string, seg: ToolpathSegment) => {
    if (seg.kind === 'rapid') return;
    if (seg.cx !== undefined && seg.cy !== undefined) {
      const r = Math.hypot(seg.x1 - seg.cx, seg.y1 - seg.cy);
      if (Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1) < 1e-3 && r > 1e-3) {
        entities.push(
          '0', 'CIRCLE',
          '8', layer,
          '10', fmtDxf(seg.cx),
          '20', fmtDxf(heightMm - seg.cy),
          '40', fmtDxf(r),
        );
        return;
      }
      const cyCad = heightMm - seg.cy;
      const a1 = normDeg((Math.atan2(heightMm - seg.y1 - cyCad, seg.x1 - seg.cx) * 180) / Math.PI);
      const a2 = normDeg((Math.atan2(heightMm - seg.y2 - cyCad, seg.x2 - seg.cx) * 180) / Math.PI);
      const startAngle = seg.cw ? a2 : a1;
      const endAngle = seg.cw ? a1 : a2;
      entities.push(
        '0', 'ARC',
        '8', layer,
        '10', fmtDxf(seg.cx),
        '20', fmtDxf(cyCad),
        '40', fmtDxf(r),
        '50', fmtDxf(startAngle),
        '51', fmtDxf(endAngle),
      );
      return;
    }
    emitLine(layer, seg.x1, seg.y1, seg.x2, seg.y2);
  };

  const emitPolyline = (layer: string, pts: Point[], closed: boolean) => {
    if (pts.length < 2) return;
    if (version === 'R12') {
      entities.push('0', 'POLYLINE', '8', layer, '66', '1', '70', closed ? '1' : '0');
      for (const pt of pts) {
        entities.push('0', 'VERTEX', '8', layer, '10', fmtDxf(pt.x), '20', fmtDxf(heightMm - pt.y));
      }
      entities.push('0', 'SEQEND');
      return;
    }
    entities.push('0', 'LWPOLYLINE', '8', layer, '90', String(pts.length), '70', closed ? '1' : '0');
    for (const pt of pts) {
      entities.push('10', fmtDxf(pt.x), '20', fmtDxf(heightMm - pt.y));
    }
  };

  for (const op of plan.operations) {
    const layer = toDxfLayer(op.layer);
    const hasCutArcs = op.cutSegments.some((s) => s.cx !== undefined && s.cy !== undefined);
    if (op.isCircle && op.kerfCircle && op.tabsApplied === 0) {
      const cKey = `${layer}:${Math.round(op.kerfCircle.cx * 100)}:${Math.round(op.kerfCircle.cy * 100)}:${Math.round(op.kerfCircle.r * 100)}`;
      if (!seenCircles.has(cKey)) {
        seenCircles.add(cKey);
        entities.push(
          '0', 'CIRCLE',
          '8', layer,
          '10', fmtDxf(op.kerfCircle.cx),
          '20', fmtDxf(heightMm - op.kerfCircle.cy),
          '40', fmtDxf(op.kerfCircle.r),
        );
      }
    } else if (op.tabsApplied > 0 || !op.isClosed || hasCutArcs) {
      for (const seg of op.cutSegments) {
        emitSeg(layer, seg);
      }
    } else if (op.kerfPts.length >= 2) {
      emitPolyline(layer, op.kerfPts, op.isClosed);
    }

    if (includeLeads) {
      for (const seg of [...op.leadInSegments, ...op.leadOutSegments]) {
        emitSeg('LEAD_PATHS', seg);
      }
    }
  }

  const layerDefs: Array<[string, number]> = [
    ['OUTER_CUT', 1],
    ['INNER_POCKET', 5],
    ['ETCH_SCORE', 3],
    ...(includeLeads ? [['LEAD_PATHS', 4] as [string, number]] : []),
  ];

  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$ACADVER',
    '1', acadVer,
    '9', '$INSUNITS',
    '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'TABLES',
    '0', 'TABLE',
    '2', 'LAYER',
    '70', String(layerDefs.length),
  ];

  for (const [name, color] of layerDefs) {
    lines.push('0', 'LAYER', '2', name, '70', '0', '62', String(color), '6', 'CONTINUOUS');
  }

  lines.push(
    '0', 'ENDTAB',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',
    ...entities,
    '0', 'ENDSEC',
    '0', 'EOF',
    '',
  );

  return lines.join('\n');
}
