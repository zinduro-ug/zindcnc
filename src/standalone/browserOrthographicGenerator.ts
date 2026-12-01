import { RasterBuffer } from '../engine/types';
import { GeometryProfile, NominalDimensions, UnitsType } from '../types';

export interface BrowserOrthographicOutput {
  annotatedDataUrl: string;
  lineworkDataUrl: string;
  annotatedPngBytes: Uint8Array;
  vectorizableRaster: RasterBuffer;
  layoutMeta: Record<string, number[]>;
}

function dataUrlToUint8(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1] || '';
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function drawDashedLine(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  width: number,
  dash: number[] = [12, 8],
) {
  ctx.save();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = width;
  ctx.setLineDash(dash);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.restore();
}

function drawCenterline(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  ctx.save();
  ctx.strokeStyle = '#000000';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([18, 5, 4, 5]);
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();
  ctx.restore();
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  tipX: number,
  tipY: number,
  fromX: number,
  fromY: number,
  len = 11,
) {
  const ang = Math.atan2(tipY - fromY, tipX - fromX);
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - len * Math.cos(ang - 0.32), tipY - len * Math.sin(ang - 0.32));
  ctx.lineTo(tipX - len * Math.cos(ang + 0.32), tipY - len * Math.sin(ang + 0.32));
  ctx.closePath();
  ctx.fill();
}

function drawArrowDim(
  ctx: CanvasRenderingContext2D,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  label: string,
  vertical: boolean,
) {
  ctx.save();
  ctx.strokeStyle = '#000000';
  ctx.fillStyle = '#000000';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.moveTo(x0, y0);
  ctx.lineTo(x1, y1);
  ctx.stroke();

  drawArrowHead(ctx, x0, y0, x1, y1);
  drawArrowHead(ctx, x1, y1, x0, y0);

  ctx.font = '600 19px "JetBrains Mono", monospace';
  const tw = ctx.measureText(label).width;
  const th = 22;
  const mx = (x0 + x1) * 0.5;
  const my = (y0 + y1) * 0.5;

  if (!vertical) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(mx - tw / 2 - 10, my - th / 2 - 4, tw + 20, th + 8);
    ctx.fillStyle = '#000000';
    ctx.fillText(label, mx - tw / 2, my + 7);
  } else {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(mx - tw / 2 - 8, my - th / 2 - 4, tw + 16, th + 8);
    ctx.fillStyle = '#000000';
    ctx.fillText(label, mx - tw / 2, my + 7);
  }
  ctx.restore();
}

function drawNormContour(
  ctx: CanvasRenderingContext2D,
  ptsNorm: [number, number][],
  x0: number,
  y0: number,
  w: number,
  h: number,
) {
  if (ptsNorm.length < 3) return;
  ctx.beginPath();
  ptsNorm.forEach(([nx, ny], idx) => {
    const px = x0 + nx * w;
    const py = y0 + ny * h;
    if (idx === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.stroke();
}

/**
 * Finds interior crisp step/shoulder coordinates along X (for Top View projection)
 * and along Y (for Left Side View projection) from the normalized outer contour.
 */
function findInteriorStepEdges(ptsNorm: [number, number][]): {
  stepXs: number[];
  stepYs: number[];
} {
  const stepXs: number[] = [];
  const stepYs: number[] = [];
  if (ptsNorm.length < 4) return { stepXs, stepYs };

  for (let i = 0; i < ptsNorm.length; i++) {
    const [x1, y1] = ptsNorm[i];
    const [x2, y2] = ptsNorm[(i + 1) % ptsNorm.length];
    const dx = Math.abs(x2 - x1);
    const dy = Math.abs(y2 - y1);

    // Significant interior vertical edge -> visible edge in Top View
    if (dx < 0.015 && dy >= 0.08) {
      const mx = (x1 + x2) * 0.5;
      if (mx > 0.03 && mx < 0.97 && !stepXs.some((s) => Math.abs(s - mx) < 0.025)) {
        stepXs.push(mx);
      }
    }
    // Significant interior horizontal edge -> visible edge in Left Side View
    if (dy < 0.015 && dx >= 0.08) {
      const my = (y1 + y2) * 0.5;
      if (my > 0.03 && my < 0.97 && !stepYs.some((s) => Math.abs(s - my) < 0.025)) {
        stepYs.push(my);
      }
    }
  }
  return { stepXs, stepYs };
}

export function generateBrowserOrthographic(
  units: UnitsType,
  dimensions: NominalDimensions,
  geometry: GeometryProfile,
  includeAnnotationsInVector: boolean,
): BrowserOrthographicOutput {
  const W = 2200;
  const H = 1540;

  const geomCanvas = document.createElement('canvas');
  geomCanvas.width = W;
  geomCanvas.height = H;
  const g = geomCanvas.getContext('2d')!;
  g.fillStyle = '#FFFFFF';
  g.fillRect(0, 0, W, H);
  g.strokeStyle = '#000000';
  g.lineJoin = 'round';
  g.lineCap = 'round';

  const nomW = Math.max(1, dimensions.overall_width);
  const nomH = Math.max(1, dimensions.overall_height);
  const nomT = Math.max(0.5, dimensions.thickness);
  const nomDepth =
    dimensions.flange_depth && dimensions.flange_depth > nomT ? dimensions.flange_depth : nomT;

  const pxPerUnit = Math.min(900 / nomW, 620 / nomH);
  const frontW = Math.max(90, Math.round(nomW * pxPerUnit));
  const frontH = Math.max(90, Math.round(nomH * pxPerUnit));
  const depthPx = Math.max(38, Math.min(220, Math.round(nomDepth * pxPerUnit)));

  const gapLeft = 185;
  const gapTop = 175;
  const totalW = depthPx + gapLeft + frontW;
  const totalH = depthPx + gapTop + frontH;

  const originX = Math.max(160, Math.round((W - totalW) / 2) + 10);
  const originY = Math.max(115, Math.round((H - totalH) / 2) - 20);

  const leftX0 = originX;
  const leftX1 = leftX0 + depthPx;
  const frontX0 = leftX1 + gapLeft;
  const frontX1 = frontX0 + frontW;

  const topY0 = originY;
  const topY1 = topY0 + depthPx;
  const frontY0 = topY1 + gapTop;
  const frontY1 = frontY0 + frontH;

  const vf = geometry.vector_front_view;
  const canUsePath2D =
    Boolean(vf) && typeof Path2D !== 'undefined' && typeof DOMMatrix !== 'undefined';

  // Collect all internal X/Y spans for faithful 3rd-angle hidden projections & callouts
  const holeCentersPx: Array<[number, number, number]> = [];
  const hiddenXSpans: Array<{ x0: number; x1: number; cx: number }> = [];
  const hiddenYSpans: Array<{ y0: number; y1: number; cy: number }> = [];

  if (canUsePath2D && vf) {
    const sx = frontW / Math.max(1e-3, vf.view_width);
    const sy = frontH / Math.max(1e-3, vf.view_height);
    const isoScale = Math.min(sx, sy);
    const xform = new DOMMatrix()
      .translate(frontX0 - vf.view_min_x * sx, frontY0 - vf.view_min_y * sy)
      .scale(sx, sy);

    // 1A. Outer perimeter (full vectorized path or clean fallback rectangle)
    g.save();
    g.strokeStyle = '#000000';
    if (vf.outer_paths.length > 0 || vf.outer_circles.length > 0) {
      const hasCompoundCutouts =
        vf.resolved_mode === 'contour_logo' && vf.outer_paths.some((p) => Boolean(p.fillRule));
      g.lineWidth = hasCompoundCutouts ? 2.4 : 4;
      for (const op of vf.outer_paths) {
        const p2d = new Path2D();
        p2d.addPath(new Path2D(op.d), xform);
        g.stroke(p2d);
      }
      for (const oc of vf.outer_circles) {
        const cx = frontX0 + (oc.cx - vf.view_min_x) * sx;
        const cy = frontY0 + (oc.cy - vf.view_min_y) * sy;
        const rad = Math.max(4, oc.r * isoScale);
        g.beginPath();
        g.arc(cx, cy, rad, 0, Math.PI * 2);
        g.stroke();
      }
    } else if (geometry.is_circle_outer) {
      const cx = (frontX0 + frontX1) * 0.5;
      const cy = (frontY0 + frontY1) * 0.5;
      const rad = Math.min(frontW, frontH) * 0.5;
      g.lineWidth = 4;
      g.beginPath();
      g.arc(cx, cy, rad, 0, Math.PI * 2);
      g.stroke();
    } else if (geometry.is_rectangular_outer || geometry.outer_contour_norm.length < 3) {
      g.lineWidth = 4;
      g.lineJoin = 'miter';
      g.strokeRect(frontX0, frontY0, frontW, frontH);
    } else {
      g.lineWidth = 4;
      drawNormContour(g, geometry.outer_contour_norm, frontX0, frontY0, frontW, frontH);
    }
    g.restore();

    // 1B. ALL interior pockets, decorative filigree, lattice cutouts, and holes
    const densePockets = vf.pocket_paths.length > 20;
    g.save();
    g.strokeStyle = '#000000';
    g.lineWidth = densePockets ? 2.0 : 3.2;
    for (const pp of vf.pocket_paths) {
      g.setLineDash(pp.dashed ? [10, 6] : []);
      const p2d = new Path2D();
      p2d.addPath(new Path2D(pp.d), xform);
      g.stroke(p2d);
    }
    g.setLineDash([]);
    for (const pc of vf.pocket_circles) {
      const cx = frontX0 + (pc.cx - vf.view_min_x) * sx;
      const cy = frontY0 + (pc.cy - vf.view_min_y) * sy;
      const rad = Math.max(3, pc.r * isoScale);
      g.beginPath();
      g.arc(cx, cy, rad, 0, Math.PI * 2);
      g.stroke();
      holeCentersPx.push([cx, cy, rad]);
    }
    g.restore();

    // 1C. ALL single-stroke / score / hairline lattice paths
    if (vf.centerline_paths.length > 0) {
      g.save();
      g.strokeStyle = '#000000';
      g.lineWidth = vf.centerline_paths.length > 24 ? 1.6 : 2.2;
      for (const cp of vf.centerline_paths) {
        g.setLineDash(cp.dashed ? [10, 6] : []);
        const p2d = new Path2D();
        p2d.addPath(new Path2D(cp.d), xform);
        g.stroke(p2d);
      }
      g.restore();
    }

    // Preserve discrete circle metadata for callouts if compound mode absorbed circles
    if (holeCentersPx.length === 0) {
      for (const shape of geometry.internal_shapes) {
        if (shape.kind === 'circle') {
          const hcx = frontX0 + Number(shape.cx ?? 0.5) * frontW;
          const hcy = frontY0 + Number(shape.cy ?? 0.5) * frontH;
          const hr = Math.max(6, Number(shape.r_norm ?? 0.04) * Math.max(frontW, frontH));
          holeCentersPx.push([hcx, hcy, hr]);
        }
      }
    }
  } else {
    // 1. FRONT VIEW outer contour fallback (non-Path2D environments / unit test fallback)
    g.lineWidth = 4;
    if (geometry.is_circle_outer) {
      const cx = (frontX0 + frontX1) * 0.5;
      const cy = (frontY0 + frontY1) * 0.5;
      const rad = Math.min(frontW, frontH) * 0.5;
      g.beginPath();
      g.arc(cx, cy, rad, 0, Math.PI * 2);
      g.stroke();
    } else if (geometry.is_rectangular_outer || geometry.outer_contour_norm.length < 3) {
      g.lineJoin = 'miter';
      g.strokeRect(frontX0, frontY0, frontW, frontH);
    } else {
      drawNormContour(g, geometry.outer_contour_norm, frontX0, frontY0, frontW, frontH);
    }

    for (const shape of geometry.internal_shapes) {
      if (shape.kind === 'circle') {
        const hcx = frontX0 + Number(shape.cx ?? 0.5) * frontW;
        const hcy = frontY0 + Number(shape.cy ?? 0.5) * frontH;
        const hr = Math.max(6, Number(shape.r_norm ?? 0.04) * Math.max(frontW, frontH));
        g.beginPath();
        g.arc(hcx, hcy, hr, 0, Math.PI * 2);
        g.stroke();
        holeCentersPx.push([hcx, hcy, hr]);
        hiddenXSpans.push({ x0: hcx - hr, x1: hcx + hr, cx: hcx });
        hiddenYSpans.push({ y0: hcy - hr, y1: hcy + hr, cy: hcy });
      } else if (shape.kind === 'slot') {
        const ptsNorm = Array.isArray(shape.points_norm)
          ? (shape.points_norm as [number, number][])
          : null;
        const scx = frontX0 + Number(shape.cx ?? 0.5) * frontW;
        const scy = frontY0 + Number(shape.cy ?? 0.5) * frontH;
        const sw = Math.max(16, Number(shape.w_norm ?? 0.2) * frontW);
        const sh = Math.max(10, Number(shape.h_norm ?? 0.08) * frontH);

        if (ptsNorm && ptsNorm.length >= 6) {
          drawNormContour(g, ptsNorm, frontX0, frontY0, frontW, frontH);
          let minPx = Infinity;
          let maxPx = -Infinity;
          let minPy = Infinity;
          let maxPy = -Infinity;
          for (const [nx, ny] of ptsNorm) {
            const px = frontX0 + nx * frontW;
            const py = frontY0 + ny * frontH;
            if (px < minPx) minPx = px;
            if (px > maxPx) maxPx = px;
            if (py < minPy) minPy = py;
            if (py > maxPy) maxPy = py;
          }
          hiddenXSpans.push({ x0: minPx, x1: maxPx, cx: scx });
          hiddenYSpans.push({ y0: minPy, y1: maxPy, cy: scy });
        } else {
          const angRad = ((Number(shape.angle_deg) || 0) * Math.PI) / 180;
          const maj = Math.max(16, Number(shape.major_norm ?? shape.w_norm ?? 0.2) * Math.max(frontW, frontH));
          const min = Math.max(10, Number(shape.minor_norm ?? shape.h_norm ?? 0.08) * Math.max(frontW, frontH));
          const rad = min * 0.5;
          g.save();
          g.translate(scx, scy);
          g.rotate(angRad);
          g.beginPath();
          g.roundRect(-maj / 2, -min / 2, maj, min, rad);
          g.stroke();
          g.restore();
          hiddenXSpans.push({ x0: scx - sw / 2, x1: scx + sw / 2, cx: scx });
          hiddenYSpans.push({ y0: scy - sh / 2, y1: scy + sh / 2, cy: scy });
        }
      } else if (shape.kind === 'polygon' && Array.isArray(shape.points_norm)) {
        const ptsNorm = shape.points_norm as [number, number][];
        drawNormContour(g, ptsNorm, frontX0, frontY0, frontW, frontH);
        let minPx = Infinity;
        let maxPx = -Infinity;
        let minPy = Infinity;
        let maxPy = -Infinity;
        for (const [nx, ny] of ptsNorm) {
          const px = frontX0 + nx * frontW;
          const py = frontY0 + ny * frontH;
          if (px < minPx) minPx = px;
          if (px > maxPx) maxPx = px;
          if (py < minPy) minPy = py;
          if (py > maxPy) maxPy = py;
        }
        hiddenXSpans.push({ x0: minPx, x1: maxPx, cx: (minPx + maxPx) * 0.5 });
        hiddenYSpans.push({ y0: minPy, y1: maxPy, cy: (minPy + maxPy) * 0.5 });
      }
    }
  }

  // Compute interior visible step/shoulder lines from non-rectangular outer contour
  const { stepXs, stepYs } =
    geometry.is_rectangular_outer || geometry.is_circle_outer
      ? { stepXs: [], stepYs: [] }
      : findInteriorStepEdges(geometry.outer_contour_norm);

  // 2. TOP VIEW + visible step edges + hidden feature projections
  g.lineJoin = 'miter';
  g.lineWidth = 4;
  g.strokeRect(frontX0, topY0, frontW, depthPx);
  for (const sx of stepXs) {
    const px = frontX0 + sx * frontW;
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(px, topY0);
    g.lineTo(px, topY1);
    g.stroke();
  }
  const seenTopLines: number[] = [];
  if (vf && vf.hidden_x_edges_norm.length > 0) {
    for (const nx of vf.hidden_x_edges_norm) {
      const xEdge = frontX0 + nx * frontW;
      if (xEdge <= frontX0 + 4 || xEdge >= frontX1 - 4) continue;
      if (seenTopLines.some((sx) => Math.abs(sx - xEdge) < 5)) continue;
      seenTopLines.push(xEdge);
      drawDashedLine(g, xEdge, topY0 + 3, xEdge, topY1 - 3, 2, [9, 5]);
    }
  } else {
    for (const span of hiddenXSpans) {
      for (const xEdge of [span.x0, span.x1]) {
        if (xEdge <= frontX0 + 4 || xEdge >= frontX1 - 4) continue;
        if (seenTopLines.some((sx) => Math.abs(sx - xEdge) < 5)) continue;
        seenTopLines.push(xEdge);
        drawDashedLine(g, xEdge, topY0 + 3, xEdge, topY1 - 3, 2, [9, 5]);
      }
    }
  }

  // 3. LEFT SIDE VIEW + visible step edges + hidden feature projections
  g.lineWidth = 4;
  g.strokeRect(leftX0, frontY0, depthPx, frontH);
  for (const sy of stepYs) {
    const py = frontY0 + sy * frontH;
    g.lineWidth = 3;
    g.beginPath();
    g.moveTo(leftX0, py);
    g.lineTo(leftX1, py);
    g.stroke();
  }
  const seenLeftLines: number[] = [];
  if (vf && vf.hidden_y_edges_norm.length > 0) {
    for (const ny of vf.hidden_y_edges_norm) {
      const yEdge = frontY0 + ny * frontH;
      if (yEdge <= frontY0 + 4 || yEdge >= frontY1 - 4) continue;
      if (seenLeftLines.some((sy) => Math.abs(sy - yEdge) < 5)) continue;
      seenLeftLines.push(yEdge);
      drawDashedLine(g, leftX0 + 3, yEdge, leftX1 - 3, yEdge, 2, [9, 5]);
    }
  } else {
    for (const span of hiddenYSpans) {
      for (const yEdge of [span.y0, span.y1]) {
        if (yEdge <= frontY0 + 4 || yEdge >= frontY1 - 4) continue;
        if (seenLeftLines.some((sy) => Math.abs(sy - yEdge) < 5)) continue;
        seenLeftLines.push(yEdge);
        drawDashedLine(g, leftX0 + 3, yEdge, leftX1 - 3, yEdge, 2, [9, 5]);
      }
    }
  }

  const extractBinaryRaster = (canvas: HTMLCanvasElement): RasterBuffer => {
    const raw = canvas.getContext('2d')!.getImageData(0, 0, W, H);
    const bin = new Uint8ClampedArray(raw.data.length);
    for (let i = 0; i < raw.data.length; i += 4) {
      const lum = 0.299 * raw.data[i] + 0.587 * raw.data[i + 1] + 0.114 * raw.data[i + 2];
      const v = lum < 180 ? 0 : 255;
      bin[i] = v;
      bin[i + 1] = v;
      bin[i + 2] = v;
      bin[i + 3] = 255;
    }
    return { width: W, height: H, data: bin };
  };

  const lineworkDataUrl = geomCanvas.toDataURL('image/png');
  let vectorizableRaster = extractBinaryRaster(geomCanvas);

  // 4. Annotated CAD Sheet (`orthographic.png`)
  const annCanvas = document.createElement('canvas');
  annCanvas.width = W;
  annCanvas.height = H;
  const a = annCanvas.getContext('2d')!;
  a.drawImage(geomCanvas, 0, 0);

  // Circular centerlines in Front View, Top View, and Left Side View (for discrete fastener bores)
  if (geometry.is_circle_outer) {
    const cx = (frontX0 + frontX1) * 0.5;
    const cy = (frontY0 + frontY1) * 0.5;
    drawCenterline(a, frontX0 - 16, cy, frontX1 + 16, cy);
    drawCenterline(a, cx, frontY0 - 16, cx, frontY1 + 16);
  }
  if (holeCentersPx.length <= 12) {
    for (const [hcx, hcy, hr] of holeCentersPx) {
      const ext = hr + 12;
      drawCenterline(a, hcx - ext, hcy, hcx + ext, hcy);
      drawCenterline(a, hcx, hcy - ext, hcx, hcy + ext);
    }
    const seenTopCx: number[] = [];
    for (const [hcx] of holeCentersPx) {
      if (seenTopCx.some((x) => Math.abs(x - hcx) < 8)) continue;
      seenTopCx.push(hcx);
      drawCenterline(a, hcx, topY0 - 10, hcx, topY1 + 10);
    }
    const seenLeftCy: number[] = [];
    for (const [, hcy] of holeCentersPx) {
      if (seenLeftCy.some((y) => Math.abs(y - hcy) < 8)) continue;
      seenLeftCy.push(hcy);
      drawCenterline(a, leftX0 - 10, hcy, leftX1 + 10, hcy);
    }
  }

  const nomTag = dimensions.dimensions_confirmed_by_user ? '' : ' NOM';

  // Overall WIDTH dimension (below Front View)
  const dimY = frontY1 + 66;
  a.strokeStyle = '#000000';
  a.lineWidth = 1.4;
  a.beginPath();
  a.moveTo(frontX0, frontY1 + 12);
  a.lineTo(frontX0, dimY + 14);
  a.moveTo(frontX1, frontY1 + 12);
  a.lineTo(frontX1, dimY + 14);
  a.stroke();
  drawArrowDim(a, frontX0, dimY, frontX1, dimY, `${nomW.toFixed(1)} ${units}${nomTag}`, false);

  // Overall HEIGHT dimension (right of Front View)
  const dimX = frontX1 + 96;
  a.lineWidth = 1.4;
  a.beginPath();
  a.moveTo(frontX1 + 12, frontY0);
  a.lineTo(dimX + 14, frontY0);
  a.moveTo(frontX1 + 12, frontY1);
  a.lineTo(dimX + 14, frontY1);
  a.stroke();
  drawArrowDim(a, dimX, frontY0, dimX, frontY1, `${nomH.toFixed(1)} ${units}${nomTag}`, true);

  // Stock THICKNESS dimension (cleanly centered above Left Side View with extension lines)
  const thkY = frontY0 - 46;
  a.strokeStyle = '#000000';
  a.fillStyle = '#000000';
  a.lineWidth = 1.4;
  a.beginPath();
  a.moveTo(leftX0, frontY0 - 10);
  a.lineTo(leftX0, thkY - 12);
  a.moveTo(leftX1, frontY0 - 10);
  a.lineTo(leftX1, thkY - 12);
  if (depthPx >= 75) {
    a.moveTo(leftX0, thkY);
    a.lineTo(leftX1, thkY);
    a.stroke();
    drawArrowHead(a, leftX0, thkY, leftX1, thkY, 9);
    drawArrowHead(a, leftX1, thkY, leftX0, thkY, 9);
  } else {
    a.moveTo(leftX0 - 26, thkY);
    a.lineTo(leftX1 + 26, thkY);
    a.stroke();
    drawArrowHead(a, leftX0, thkY, leftX0 - 26, thkY, 9);
    drawArrowHead(a, leftX1, thkY, leftX1 + 26, thkY, 9);
  }
  const thkLabel = `THK ${nomDepth.toFixed(1)} ${units}${nomTag}`;
  a.font = '600 18px "JetBrains Mono", monospace';
  const thkTw = a.measureText(thkLabel).width;
  const thkMidX = (leftX0 + leftX1) * 0.5;
  a.fillStyle = '#FFFFFF';
  a.fillRect(thkMidX - thkTw / 2 - 6, thkY - 34, thkTw + 12, 22);
  a.fillStyle = '#000000';
  a.fillText(thkLabel, thkMidX - thkTw / 2, thkY - 16);

  // Outward, non-overlapping Feature / Hole Callouts
  const patternCount =
    holeCentersPx.length > 16
      ? holeCentersPx.length
      : vf && vf.pocket_paths.length >= 6 && holeCentersPx.length === 0
        ? vf.pocket_paths.length
        : 0;

  if (patternCount > 0) {
    const calloutText = `${patternCount}X THRU CUTOUTS`;
    a.font = '600 17px "JetBrains Mono", monospace';
    const labelW = a.measureText(calloutText).width;
    const edgeX = frontX1 - Math.min(24, frontW * 0.08);
    const edgeY = frontY0 + 6;
    const kneeX = frontX1 + 18;
    const kneeY = frontY0 - 36;
    const shelfEndX = kneeX + labelW + 18;

    a.strokeStyle = '#000000';
    a.fillStyle = '#000000';
    a.lineWidth = 1.6;
    a.beginPath();
    a.moveTo(edgeX, edgeY);
    a.lineTo(kneeX, kneeY);
    a.lineTo(shelfEndX, kneeY);
    a.stroke();
    drawArrowHead(a, edgeX, edgeY, kneeX, kneeY, 10);

    a.fillStyle = '#FFFFFF';
    a.fillRect(kneeX + 4, kneeY - 24, labelW + 8, 20);
    a.fillStyle = '#000000';
    a.fillText(calloutText, kneeX + 8, kneeY - 8);
  } else if (holeCentersPx.length > 0) {
    const groups: Array<Array<[number, number, number]>> = [];
    for (const h of holeCentersPx) {
      const match = groups.find((grp) => Math.abs(grp[0][2] - h[2]) <= 4);
      if (match) match.push(h);
      else groups.push([h]);
    }
    // Sort largest radius first for primary bore priority, then group size
    groups.sort((x, y) => y[0][2] - x[0][2] || y.length - x.length);

    groups.slice(0, 2).forEach((grp, idx) => {
      const goRight = idx === 0 ? 1 : -1;
      // Pick the topmost hole biased toward the callout side so leaders point cleanly into open margin
      const bestHole = [...grp].sort(
        (u, v) => u[1] - v[1] || (goRight > 0 ? v[0] - u[0] : u[0] - v[0]),
      )[0];
      const [hx, hy, hr] = bestHole;

      let dVal = (hr * 2) / pxPerUnit;
      if (idx === 0 && dimensions.primary_hole_diameter && dimensions.primary_hole_diameter > 0) {
        dVal = dimensions.primary_hole_diameter;
      }

      const qtyPrefix = grp.length > 1 ? `${grp.length}X ` : '';
      const calloutText = `${qtyPrefix}Ø${dVal.toFixed(1)} THRU`;
      a.font = '600 17px "JetBrains Mono", monospace';
      const labelW = a.measureText(calloutText).width;

      const angRad = goRight > 0 ? (-38 * Math.PI) / 180 : (-142 * Math.PI) / 180;
      const edgeX = hx + hr * Math.cos(angRad);
      const edgeY = hy + hr * Math.sin(angRad);

      const kneeY = Math.max(topY1 + 72, Math.min(frontY0 - 26, edgeY - 34));
      const kneeX = edgeX + goRight * 34;
      const shelfEndX = goRight > 0 ? kneeX + labelW + 18 : kneeX - labelW - 18;

      a.strokeStyle = '#000000';
      a.fillStyle = '#000000';
      a.lineWidth = 1.6;
      a.beginPath();
      a.moveTo(edgeX, edgeY);
      a.lineTo(kneeX, kneeY);
      a.lineTo(shelfEndX, kneeY);
      a.stroke();

      drawArrowHead(a, edgeX, edgeY, kneeX, kneeY, 10);

      const textX = goRight > 0 ? kneeX + 8 : shelfEndX + 8;
      a.fillStyle = '#FFFFFF';
      a.fillRect(textX - 4, kneeY - 24, labelW + 8, 20);
      a.fillStyle = '#000000';
      a.fillText(calloutText, textX, kneeY - 8);
    });
  }

  // View Title Labels (cleanly separated from dimension lines)
  a.font = '700 21px "JetBrains Mono", monospace';
  a.fillStyle = '#000000';
  const topLabel = 'TOP VIEW';
  const leftLabel = 'LEFT SIDE VIEW';
  const frontLabel = 'FRONT VIEW';
  a.fillText(topLabel, (frontX0 + frontX1 - a.measureText(topLabel).width) * 0.5, topY1 + 36);
  a.fillText(leftLabel, (leftX0 + leftX1 - a.measureText(leftLabel).width) * 0.5, frontY1 + 42);
  a.fillText(frontLabel, (frontX0 + frontX1 - a.measureText(frontLabel).width) * 0.5, dimY + 52);

  if (includeAnnotationsInVector) {
    vectorizableRaster = extractBinaryRaster(annCanvas);
  }

  const annotatedDataUrl = annCanvas.toDataURL('image/png');
  return {
    annotatedDataUrl,
    lineworkDataUrl,
    annotatedPngBytes: dataUrlToUint8(annotatedDataUrl),
    vectorizableRaster,
    layoutMeta: {
      front_view_norm: [frontX0 / W, frontY0 / H, frontW / W, frontH / H],
      top_view_norm: [frontX0 / W, topY0 / H, frontW / W, depthPx / H],
      left_side_view_norm: [leftX0 / W, frontY0 / H, depthPx / W, frontH / H],
    },
  };
}
