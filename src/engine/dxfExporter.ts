import { CncCircle, CncLayerName, CncPath, Point } from './types';

interface ParsedLayerGeometry {
  layerName: 'OUTER_CUT' | 'INNER_POCKET' | 'ETCH_SCORE';
  aciColor: number;
  circles: CncCircle[];
  paths: CncPath[];
}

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

/**
 * Converts SVG elliptical arc endpoint notation (A rx ry xRot largeArc sweep x y)
 * into CAD Y-up circular ARC parameters (cx, cy, r, startDeg, endDeg).
 */
function svgArcToDxfArc(
  x1: number,
  y1: number,
  rIn: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
  heightMm: number,
): { cx: number; cy: number; r: number; startAngle: number; endAngle: number } | null {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return null;
  const r = Math.max(rIn, chord * 0.5);
  const mx = (x1 + x2) * 0.5;
  const my = (y1 + y2) * 0.5;
  const h = Math.sqrt(Math.max(0, r * r - (chord * 0.5) * (chord * 0.5)));

  // Unit perpendicular in SVG Y-down coords
  const nx = -dy / chord;
  const ny = dx / chord;

  // Choose center side matching SVG largeArcFlag & sweepFlag
  const c1 = { x: mx + h * nx, y: my + h * ny };
  const c2 = { x: mx - h * nx, y: my - h * ny };
  const cross1 = (x1 - c1.x) * (y2 - c1.y) - (y1 - c1.y) * (x2 - c1.x);
  // In SVG Y-down, sweepFlag==1 means positive cross product when largeArcFlag==0
  const pickC1 = largeArcFlag === 0 ? (sweepFlag === 1 ? cross1 > 0 : cross1 < 0) : (sweepFlag === 1 ? cross1 < 0 : cross1 > 0);
  const centerSvg = pickC1 ? c1 : c2;

  // Flip Y to CAD Y-up coordinates
  const cx = centerSvg.x;
  const cy = heightMm - centerSvg.y;
  const a1 = (Math.atan2(heightMm - y1 - cy, x1 - cx) * 180) / Math.PI;
  const a2 = (Math.atan2(heightMm - y2 - cy, x2 - cx) * 180) / Math.PI;
  const norm = (deg: number) => ((deg % 360) + 360) % 360;

  // DXF ARC always sweeps CCW from startAngle to endAngle in Y-up coords.
  // SVG sweepFlag=1 (CW in Y-down) maps to CCW in Y-up!
  const startAngle = sweepFlag === 1 ? norm(a1) : norm(a2);
  const endAngle = sweepFlag === 1 ? norm(a2) : norm(a1);
  return { cx, cy, r, startAngle, endAngle };
}

function fmtDxf(val: number): string {
  const rounded = Math.round(val * 10000) / 10000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(4);
}

/**
 * Generates an AutoCAD R2010-compatible ASCII DXF string in millimeters ($INSUNITS = 4)
 * with semantic CAM layers (`OUTER_CUT`, `INNER_POCKET`, `ETCH_SCORE`) and native
 * `CIRCLE`, `ARC`, `LINE`, and closed `LWPOLYLINE` entities.
 */
function readAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = attrs.match(re);
  return m ? m[1] : null;
}

export function exportCncSvgToDxf(svgXml: string): string {
  const svgTagMatch = svgXml.match(/<svg\b([^>]*)>/i);
  if (!svgTagMatch) {
    throw new Error('Cannot export DXF: invalid SVG document.');
  }

  const vbAttr = readAttr(svgTagMatch[1], 'viewBox') || '0 0 100 100';
  const vbParts = vbAttr.trim().split(/\s+/).map(Number);
  const heightMm = vbParts[3] || 100;

  const layersMap = new Map<string, ParsedLayerGeometry>([
    ['OUTER_CUT', { layerName: 'OUTER_CUT', aciColor: 1, circles: [], paths: [] }],
    ['INNER_POCKET', { layerName: 'INNER_POCKET', aciColor: 5, circles: [], paths: [] }],
    ['ETCH_SCORE', { layerName: 'ETCH_SCORE', aciColor: 3, circles: [], paths: [] }],
  ]);

  const groupRe = /<g\b([^>]*)>([\s\S]*?)<\/g>/gi;
  let gMatch: RegExpExecArray | null;
  while ((gMatch = groupRe.exec(svgXml)) !== null) {
    const gAttrs = gMatch[1];
    const gBody = gMatch[2];
    const gid = (readAttr(gAttrs, 'id') || 'outer_perimeter') as CncLayerName;
    const mapped = mapLayerToDxf(gid);
    const bucket = layersMap.get(mapped.layerName)!;

    const circleRe = /<circle\b([^>]*)\/?>/gi;
    let cMatch: RegExpExecArray | null;
    while ((cMatch = circleRe.exec(gBody)) !== null) {
      const attrs = cMatch[1];
      const cx = Number(readAttr(attrs, 'cx'));
      const cy = Number(readAttr(attrs, 'cy'));
      const r = Number(readAttr(attrs, 'r'));
      if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0) {
        bucket.circles.push({ cx, cy, r, layer: gid });
      }
    }

    const pathRe = /<path\b([^>]*)\/?>/gi;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pathRe.exec(gBody)) !== null) {
      const d = readAttr(pMatch[1], 'd');
      if (d) {
        bucket.paths.push({ d, layer: gid });
      }
    }
  }

  const entities: string[] = [];

  const emitLine = (layer: string, x1: number, y1: number, x2: number, y2: number) => {
    entities.push(
      '0', 'LINE',
      '8', layer,
      '10', fmtDxf(x1),
      '20', fmtDxf(heightMm - y1),
      '11', fmtDxf(x2),
      '21', fmtDxf(heightMm - y2),
    );
  };

  const emitLwPolyline = (layer: string, pts: Point[], closed: boolean) => {
    if (pts.length < 2) return;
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

  for (const bucket of layersMap.values()) {
    for (const c of bucket.circles) {
      entities.push(
        '0', 'CIRCLE',
        '8', bucket.layerName,
        '10', fmtDxf(c.cx),
        '20', fmtDxf(heightMm - c.cy),
        '40', fmtDxf(c.r),
      );
    }

    for (const path of bucket.paths) {
      const tokens = path.d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?/g);
      if (!tokens) continue;

      let i = 0;
      let cmd = '';
      let cx = 0;
      let cy = 0;
      let sx = 0;
      let sy = 0;
      let polyPts: Point[] = [];
      let hasCurves = false;
      const nextNum = () => Number(tokens[i++]);

      const flushSubpath = (closed: boolean) => {
        if (polyPts.length >= 2) {
          if (polyPts.length === 2 && !closed) {
            emitLine(bucket.layerName, polyPts[0].x, polyPts[0].y, polyPts[1].x, polyPts[1].y);
          } else {
            emitLwPolyline(bucket.layerName, polyPts, closed);
          }
        }
        polyPts = [];
      };

      while (i < tokens.length) {
        const t = tokens[i];
        if (/^[a-zA-Z]$/.test(t)) {
          cmd = t;
          i++;
          if (cmd === 'Z' || cmd === 'z') {
            if (!hasCurves) {
              flushSubpath(true);
            } else if (Math.hypot(sx - cx, sy - cy) > 1e-4) {
              emitLine(bucket.layerName, cx, cy, sx, sy);
            }
            cx = sx;
            cy = sy;
            hasCurves = false;
          }
          continue;
        }

        switch (cmd) {
          case 'M': {
            if (polyPts.length >= 2) flushSubpath(false);
            cx = nextNum();
            cy = nextNum();
            sx = cx;
            sy = cy;
            polyPts = [{ x: cx, y: cy }];
            hasCurves = false;
            cmd = 'L';
            break;
          }
          case 'L': {
            const nx = nextNum();
            const ny = nextNum();
            if (hasCurves) {
              emitLine(bucket.layerName, cx, cy, nx, ny);
            } else {
              polyPts.push({ x: nx, y: ny });
            }
            cx = nx;
            cy = ny;
            break;
          }
          case 'H': {
            const nx = nextNum();
            if (hasCurves) {
              emitLine(bucket.layerName, cx, cy, nx, cy);
            } else {
              polyPts.push({ x: nx, y: cy });
            }
            cx = nx;
            break;
          }
          case 'V': {
            const ny = nextNum();
            if (hasCurves) {
              emitLine(bucket.layerName, cx, cy, cx, ny);
            } else {
              polyPts.push({ x: cx, y: ny });
            }
            cy = ny;
            break;
          }
          case 'A': {
            if (!hasCurves && polyPts.length >= 2) {
              for (let k = 0; k < polyPts.length - 1; k++) {
                emitLine(bucket.layerName, polyPts[k].x, polyPts[k].y, polyPts[k + 1].x, polyPts[k + 1].y);
              }
              polyPts = [];
            }
            hasCurves = true;
            const rx = nextNum();
            nextNum();
            nextNum();
            const large = nextNum();
            const sweep = nextNum();
            const nx = nextNum();
            const ny = nextNum();
            const arc = svgArcToDxfArc(cx, cy, rx, large, sweep, nx, ny, heightMm);
            if (arc) {
              entities.push(
                '0', 'ARC',
                '8', bucket.layerName,
                '10', fmtDxf(arc.cx),
                '20', fmtDxf(arc.cy),
                '40', fmtDxf(arc.r),
                '50', fmtDxf(arc.startAngle),
                '51', fmtDxf(arc.endAngle),
              );
            } else {
              emitLine(bucket.layerName, cx, cy, nx, ny);
            }
            cx = nx;
            cy = ny;
            break;
          }
          case 'C': {
            if (!hasCurves && polyPts.length >= 2) {
              for (let k = 0; k < polyPts.length - 1; k++) {
                emitLine(bucket.layerName, polyPts[k].x, polyPts[k].y, polyPts[k + 1].x, polyPts[k + 1].y);
              }
              polyPts = [];
            }
            hasCurves = true;
            const x1 = nextNum();
            const y1 = nextNum();
            const x2 = nextNum();
            const y2 = nextNum();
            const nx = nextNum();
            const ny = nextNum();
            let prev = { x: cx, y: cy };
            for (let s = 1; s <= 12; s++) {
              const u = s / 12;
              const m = 1 - u;
              const pt = {
                x: m * m * m * cx + 3 * m * m * u * x1 + 3 * m * u * u * x2 + u * u * u * nx,
                y: m * m * m * cy + 3 * m * m * u * y1 + 3 * m * u * u * y2 + u * u * u * ny,
              };
              emitLine(bucket.layerName, prev.x, prev.y, pt.x, pt.y);
              prev = pt;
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
      if (!hasCurves && polyPts.length >= 2) {
        flushSubpath(false);
      }
    }
  }

  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$ACADVER',
    '1', 'AC1024',
    '9', '$INSUNITS',
    '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'TABLES',
    '0', 'TABLE',
    '2', 'LAYER',
    '70', '3',
  ];

  for (const bucket of layersMap.values()) {
    lines.push(
      '0', 'LAYER',
      '2', bucket.layerName,
      '70', '0',
      '62', String(bucket.aciColor),
      '6', 'CONTINUOUS',
    );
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
