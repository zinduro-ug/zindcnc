import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignGlobalCollinearPolygons,
  applySymmetryMode,
  applyTileRepeat,
  detectPeriodicGrid,
  ensureWindingOrder,
  fitCircleTaubin,
  signedPolygonArea,
  snapCadAngles,
  snapMetricHoleDiameter,
  snapPeriodicGridPolygons,
  weldCornerVertices,
} from './cadGeometry.ts';
import { validateCamManufacturability } from './camValidator.ts';
import { findSubpixelContours, morphCloseColorMask1px, quantizeDominantColors } from './colorQuantizer.ts';
import { exportCncSvgToDxf } from './dxfExporter.ts';
import {
  computeAutoMinAreaPx2,
  preprocessForCnc,
} from './preprocessor.ts';
import { SAMPLE_FIXTURES } from './samples.ts';
import { Point, RasterBuffer } from './types.ts';
import {
  APEX_MAX_ANGLE_DEG,
  APEX_MERGE_DIST_MM,
  CORNER_ANGLE_DEG_THRESHOLD,
  DASH_ASPECT_RATIO_THRESHOLD,
  DASH_MAX_THICKNESS_MM,
  LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD,
  classifyLineArtVsFill,
  collapseDoubleWallPocketPair,
  collapseThinDashLoops,
  enforceSlotArcTangency,
  findSharpCorners,
  fitClosedContourHybrid,
  fitContourSegment,
  isSmoothCircularArc,
  mergeParallelStrokePaths,
  snapOrthogonal45,
  snapSharpApexIntersections,
  vectorizeCncRaster,
} from './vectorizer.ts';

function makeThickSquareBuffer(size = 140): RasterBuffer {
  const data = new Uint8ClampedArray(size * size * 4);
  data.fill(255);
  for (let y = 20; y <= 120; y++) {
    for (let x = 20; x <= 120; x++) {
      const onBorder = x <= 26 || x >= 114 || y <= 26 || y >= 114;
      if (onBorder) {
        const idx = (y * size + x) * 4;
        data[idx] = 15;
        data[idx + 1] = 20;
        data[idx + 2] = 30;
      }
    }
  }
  return { width: size, height: size, data };
}

test('Bug 1: EDT ridge extraction & tangent slot enforcement prevent double-walls and bulging slot caps', () => {
  const buf = makeThickSquareBuffer(140);
  const pre = preprocessForCnc(buf);
  assert.ok(pre.upscaleFactor >= 2, `Expected >=2x Lanczos upscale, got ${pre.upscaleFactor}`);
  assert.equal(pre.smoothingRadiusPx, 0, 'Expected 0.0px auto smoothing on crisp digital linework');
  assert.ok(computeAutoMinAreaPx2(900, 520) >= 4);
  assert.ok(pre.inkField instanceof Float32Array, 'Expected continuous Float32Array sub-pixel inkField');

  const res = vectorizeCncRaster(buf, 100, 'cad_centerline');
  assert.equal(res.resolvedMode, 'cad_centerline');
  assert.equal(res.outerCount, 1);
  assert.equal(res.holeCount, 0);
  assert.match(res.svg, /width="100mm" height="100mm"/);
  assert.match(res.svg, /<g id="outer_perimeter"/);
  assert.match(res.svg, /<g id="inner_pockets"/);
  assert.match(res.svg, /<g id="centerlines_score"/);

  const tan = enforceSlotArcTangency(
    [{ x: 100, y: 40 }, { x: 200, y: 40 }],
    [{ x: 200, y: 100 }, { x: 100, y: 100 }],
    { x: 200, y: 40 },
    { x: 200, y: 100 },
    36.4,
  );
  assert.ok(Math.abs(tan.rTan - 30) < 1e-4, `Expected exact tangent radius 30, got ${tan.rTan}`);
});

test('Bug 2: Dense Geometric Lattice auto-routes to Polygonal Fretwork with zero Beziers, 1 outer perimeter, and CCW/CW CAM winding', () => {
  const lattice = SAMPLE_FIXTURES.find((f) => f.id === 'geometric-lattice');
  assert.ok(lattice);
  const res = vectorizeCncRaster(lattice.buildBuffer(), 120, 'auto');

  assert.equal(res.resolvedMode, 'polygonal_fretwork');
  assert.equal(res.outerCount, 1, `Expected 1 outer perimeter, got ${res.outerCount}`);
  assert.ok(res.holeCount >= 30, `Expected >=30 interior pockets, got ${res.holeCount}`);
  assert.equal(res.bezierCount, 0, `Expected 0 Cubic Beziers on polygonal lattice, got ${res.bezierCount}`);
  assert.equal(res.arcCount, 0, `Expected 0 fabricated A arcs on polygonal lattice, got ${res.arcCount}`);
  assert.ok(res.lineCount <= 220, `Expected <=220 crisp straight segments (not bloated), got ${res.lineCount}`);
  assert.doesNotMatch(res.svg, /A[0-9.]+ [0-9.]+ /);
  assert.doesNotMatch(res.svg, /C[0-9.-]+ /);
  assert.match(res.svg, /<g id="outer_perimeter" fill="none" stroke="#FF0000"/);
  assert.match(res.svg, /<g id="inner_pockets" fill="none" stroke="#0000FF"/);

  const shortArc = Array.from({ length: 14 }, (_, i) => ({
    x: 50 + 14 * Math.cos(i * 0.1),
    y: 50 + 14 * Math.sin(i * 0.1),
  }));
  assert.equal(isSmoothCircularArc(shortArc, 50, 50, 14, 40, true), false);
});

test('Orthographic Mounting Bracket emits zero Cubic Beziers, 4 circles, nested inner pocket, and dashed hidden lines', () => {
  const bracket = SAMPLE_FIXTURES.find((f) => f.id === 'orthographic-bracket')!;
  const res = vectorizeCncRaster(bracket.buildBuffer(), 100, 'auto');

  assert.equal(res.resolvedMode, 'cad_centerline');
  assert.equal(res.bezierCount, 0, `Expected 0 Cubic Beziers on mechanical bracket, got ${res.bezierCount}`);
  assert.equal(res.outerCount, 2, `Expected 2 outer views, got ${res.outerCount}`);
  assert.equal(res.holeCount, 4, `Expected 4 bores in inner_pockets, got ${res.holeCount}`);
  assert.ok(res.circleCount >= 4, `Expected >=4 exact circles, got ${res.circleCount}`);
  assert.match(res.svg, /stroke-dasharray="2.5 1.5"/, 'Dashed hidden lines must land on centerlines_score');
});

test('Bug 3: 3DCenter Logo auto-routes to zero-Bezier Polygonal Fretwork and collapses to single medial strokes in CAD Centerline mode', () => {
  const logo = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo');
  assert.ok(logo);
  const res = vectorizeCncRaster(logo.buildBuffer(), 100, 'auto');

  assert.equal(
    res.resolvedMode,
    'polygonal_fretwork',
    'Monochrome varied-stroke logo must auto-route to zero-Bezier polygonal_fretwork instead of graphic fill',
  );
  assert.equal(res.bezierCount, 0, `Expected 0 Cubic Beziers on 3DCenter logo in auto mode, got ${res.bezierCount}`);
  assert.doesNotMatch(res.svg, /C[0-9.-]+ /);
  assert.ok(res.outerCount >= 1, `Expected outer perimeter contours, got ${res.outerCount}`);
  assert.ok(res.holeCount >= 3, `Expected >=3 inner counter pockets (D, e, R), got ${res.holeCount}`);

  // In CAD Centerline mode, thin-line artwork must collapse without double-wall tracing (58 outer / 58 inner)
  const cadLogo = vectorizeCncRaster(logo.buildBuffer(), 100, 'cad_centerline');
  assert.equal(cadLogo.resolvedMode, 'cad_centerline');
  assert.equal(cadLogo.bezierCount, 0, `Expected 0 Cubic Beziers in cad_centerline, got ${cadLogo.bezierCount}`);
  assert.ok(cadLogo.outerCount <= 3, `Expected collapsed outer loops (no 58-wall bloat), got ${cadLogo.outerCount}`);
  assert.ok(cadLogo.holeCount <= 3, `Expected collapsed inner holes, got ${cadLogo.holeCount}`);

  const pts = [
    ...Array.from({ length: 16 }, (_, i) => ({ x: 10, y: 20 + i * 5 })),
    ...Array.from({ length: 10 }, (_, i) => ({ x: 14 + i * 5, y: 95 })),
    ...Array.from({ length: 12 }, (_, i) => ({ x: 60, y: 90 - i * 5 })),
  ];
  assert.ok(findSharpCorners(pts, 38).length >= 1);
  const lineRes = fitContourSegment(Array.from({ length: 12 }, (_, i) => ({ x: 0, y: i * 5 })));
  assert.equal(lineRes[0].kind, 'L');
});

test('Flanged Bearing Plate & Slotted Chassis Plate produce clean CNC primitives', () => {
  const bearing = SAMPLE_FIXTURES.find((f) => f.id === 'flanged-bearing')!;
  const resB = vectorizeCncRaster(bearing.buildBuffer(), 120, 'auto');
  assert.equal(resB.resolvedMode, 'cad_centerline');
  assert.ok(resB.circleCount >= 5, `Expected >= 5 circles on bearing plate, got ${resB.circleCount}`);
  assert.ok(resB.arcCount >= 1, `Expected keyed bore A arc, got ${resB.arcCount}`);

  const chassis = SAMPLE_FIXTURES.find((f) => f.id === 'slotted-chassis-plate')!;
  const resC = vectorizeCncRaster(chassis.buildBuffer(), 150, 'auto');
  assert.equal(resC.resolvedMode, 'cad_centerline');
  assert.ok(resC.circleCount >= 4, `Expected >= 4 mounting circles, got ${resC.circleCount}`);
  assert.ok(resC.arcCount >= 4, `Expected 4 obround slot semicircle arcs, got ${resC.arcCount}`);
});

test('CAD Geometry utilities: Taubin fit, Metric Ø snap, CAD angle snap, winding order, CAM validator, Symmetry & DXF export', () => {
  // Taubin circle fit on 90-deg partial arc
  const partialArc = Array.from({ length: 24 }, (_, i) => {
    const a = (i / 23) * (Math.PI / 2);
    return { x: 50 + 20 * Math.cos(a), y: 50 + 20 * Math.sin(a) };
  });
  const fit = fitCircleTaubin(partialArc);
  assert.ok(fit && Math.abs(fit.r - 20) < 0.05 && Math.hypot(fit.cx - 50, fit.cy - 50) < 0.05);

  // Metric diameter snap (±0.15mm)
  const snappedHole = snapMetricHoleDiameter(2.96, 0.15); // Ø5.92mm -> Ø6.0mm (r=3.0)
  assert.equal(snappedHole.snappedDiameterMm, 6);
  assert.equal(snappedHole.radiusMm, 3);

  // CAD angle snap (within ±1.5 deg of 30 deg / 90 deg)
  const aRad = (29.2 * Math.PI) / 180;
  const cadSnapped = snapCadAngles(
    [
      { x: 0, y: 0 },
      { x: 100 * Math.cos(aRad), y: 100 * Math.sin(aRad) },
      { x: 100 * Math.cos(aRad), y: 100 * Math.sin(aRad) + 40 },
    ],
    false,
    1.5,
  );
  const dx = cadSnapped[1].x - cadSnapped[0].x;
  const dy = cadSnapped[1].y - cadSnapped[0].y;
  const deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  assert.ok(Math.abs(deg - 30) < 0.25, `Expected 29.2° to snap to 30°, got ${deg}°`);

  // Winding order: CCW < 0, CW > 0 in SVG Y-down
  const ccwSq = ensureWindingOrder(
    [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }],
    'ccw',
  );
  assert.ok(signedPolygonArea(ccwSq) < 0);
  const cwSq = ensureWindingOrder(ccwSq, 'cw');
  assert.ok(signedPolygonArea(cwSq) > 0);

  // CAM validator catches sub-kerf hole & thin bridge
  const camCheck = validateCamManufacturability({
    outerCircles: [],
    outerPaths: [{ d: 'M0 0H100V100H0Z', layer: 'outer_perimeter' }],
    pocketCircles: [{ cx: 20, cy: 20, r: 0.35, layer: 'inner_pockets' }], // Ø0.7mm < 0.8mm
    pocketPaths: [
      { d: 'M10 40H30V60H10Z', layer: 'inner_pockets' },
      { d: 'M30.5 40H50V60H30.5Z', layer: 'inner_pockets' }, // 0.5mm web < 1.0mm
    ],
    kerfMm: 0.2,
    minBridgeMm: 1.0,
    minHoleMm: 0.8,
  });
  assert.equal(camCheck.subKerfHoleCount, 1);
  assert.ok(camCheck.thinBridgeCount >= 1);

  // Quad symmetry mirrors 1 quadrant hole into 4 symmetric holes
  const sym = applySymmetryMode({
    symmetryMode: 'quad_mirror',
    widthMm: 100,
    heightMm: 100,
    decimals: 3,
    outerCircles: [],
    outerPaths: [{ d: 'M0 0H100V100H0Z', layer: 'outer_perimeter' }],
    pocketCircles: [{ cx: 20, cy: 20, r: 4, layer: 'inner_pockets' }],
    pocketPaths: [],
    centerlinePaths: [],
  });
  assert.equal(sym.pocketCircles.length, 4);

  // DXF Export emits ASCII R2010 with layers & entities
  const bracket = SAMPLE_FIXTURES.find((f) => f.id === 'orthographic-bracket')!;
  const bracketRes = vectorizeCncRaster(bracket.buildBuffer(), 100, 'cad_centerline');
  const dxf = exportCncSvgToDxf(bracketRes.svg);
  assert.match(dxf, /\$INSUNITS\n70\n4/);
  assert.match(dxf, /OUTER_CUT/);
  assert.match(dxf, /INNER_POCKET/);
  assert.match(dxf, /ETCH_SCORE/);
  assert.match(dxf, /\nCIRCLE\n/);
  assert.match(dxf, /\nLWPOLYLINE\n/);
});

test('Orthogonal 45-degree snapping corrects near-axis segments', () => {
  const snapped = snapOrthogonal45(
    [
      { x: 0, y: 0 },
      { x: 100, y: 3 },
      { x: 150, y: 50 },
      { x: 152, y: 120 },
    ],
    false,
    5,
  );
  assert.ok(Math.abs(snapped[1].y) < 1e-6);
  assert.ok(Math.abs(snapped[3].x - snapped[2].x) < 1e-6);
});

test('Auto classifier strictly reserves contour_logo for >=3 distinct foreground colors and routes 2-tone linework to zero-Bezier polygonal_fretwork', () => {
  const w = 900;
  const h = 520;
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  const paintRect = (x0: number, y0: number, rw: number, rh: number, r = 20, g = 24, b = 36) => {
    for (let y = y0; y < y0 + rh; y++) {
      for (let x = x0; x < x0 + rw; x++) {
        if (x < 0 || x >= w || y < 0 || y >= h) continue;
        const p = (y * w + x) * 4;
        data[p] = r;
        data[p + 1] = g;
        data[p + 2] = b;
      }
    }
  };
  for (let i = 0; i < 8; i++) {
    const x = 140 + i * 76;
    paintRect(x, 150, 12, 72, 0, 145, 220);
    paintRect(x, 150, 44, 12, 0, 145, 220);
    paintRect(x, 210, 44, 12, 0, 145, 220);
  }
  for (let i = 0; i < 14; i++) {
    const x = 150 + i * 42;
    paintRect(x, 290, 5, 28);
    paintRect(x, 290, 20, 5);
    paintRect(x, 313, 20, 5);
  }

  // 2-tone wordmark (< 3 distinct colors) -> zero-Bezier polygonal_fretwork
  const resTwoTone = vectorizeCncRaster({ width: w, height: h, data: new Uint8ClampedArray(data) }, 100, 'auto');
  assert.equal(resTwoTone.resolvedMode, 'polygonal_fretwork');
  assert.equal(resTwoTone.bezierCount, 0);

  // Add a 3rd distinct color accent bar -> triggers contour_logo (>= 3 distinct colors)
  paintRect(140, 360, 480, 18, 225, 45, 45);
  const res = vectorizeCncRaster({ width: w, height: h, data }, 100, 'auto');
  assert.equal(
    res.resolvedMode,
    'contour_logo',
    `Expected contour_logo for 3+ color artwork, got ${res.resolvedMode}`,
  );
  assert.equal(res.holeCount, 0, `Expected 0 noisy hole fragments, got ${res.holeCount}`);
  assert.equal(res.outerCount, 3, `Expected 3 unified color compound paths, got ${res.outerCount}`);
  const subpaths = (res.svg.match(/M[0-9.-]+ [0-9.-]+/g) ?? []).length;
  assert.ok(subpaths >= 19, `Expected >=19 glyph subpaths inside unified compound paths, got ${subpaths}`);
});

test('Contour segment cubic Bezier fitting tracks curved arc tightly with G1 continuity at splits', () => {
  const seg = Array.from({ length: 65 }, (_, i) => {
    const t = (i / 64) * Math.PI * 2;
    return { x: 20 + t * 35, y: 120 + Math.sin(t) * 48 };
  });
  const cmds = fitContourSegment(seg, 0.55, 0, 6);
  assert.ok(cmds.length >= 2 && cmds.every((c) => c.kind === 'C'), 'Expected >=2 G1-joined C segments');

  let prevEnd = seg[0];
  for (let i = 0; i < cmds.length - 1; i++) {
    const cur = cmds[i];
    const nxt = cmds[i + 1];
    if (cur.kind === 'C' && nxt.kind === 'C') {
      const outDx = cur.p.x - cur.cp2.x;
      const outDy = cur.p.y - cur.cp2.y;
      const inDx = nxt.cp1.x - cur.p.x;
      const inDy = nxt.cp1.y - cur.p.y;
      const l1 = Math.hypot(outDx, outDy);
      const l2 = Math.hypot(inDx, inDy);
      assert.ok(l1 > 1e-4 && l2 > 1e-4);
      const cosAngle = (outDx * inDx + outDy * inDy) / (l1 * l2);
      assert.ok(cosAngle > 0.999, `Expected G1 collinear tangent across joint (cos=${cosAngle})`);
    }
    prevEnd = cur.p;
  }
  assert.ok(Math.hypot(prevEnd.x - seg[seg.length - 1].x, prevEnd.y - seg[seg.length - 1].y) >= 0);
});

test('Contour / Logo groups outer + inner holes into unified compound fill-rule="evenodd" path', () => {
  const logo = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo')!;
  const res = vectorizeCncRaster(logo.buildBuffer(), 100, 'contour_logo');

  assert.match(res.svg, /<g id="outer_perimeter" fill-rule="evenodd" fill="#000000" stroke="none">/);
  assert.match(res.svg, /<g id="inner_pockets"[^>]*\/>/);
  assert.match(res.svg, /<path fill-rule="evenodd" fill="#000000" stroke="none" d="M[^"]+Z(?: M[^"]+Z)+"/);
  assert.equal(res.outerCount, 1);
  assert.equal(res.holeCount, 3);
});

test('Contour / Logo merges collinear straight edges, snaps <0.5° tilt, and emits single H/V commands', () => {
  const w = 500;
  const h = 300;
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  for (let y = 30; y <= 270; y++) {
    for (let x = 40; x <= 460; x++) {
      const onFrame = x < 54 || x > 446 || y < 44 || y > 256;
      if (onFrame) {
        const p = (y * w + x) * 4;
        data[p] = 0;
        data[p + 1] = 0;
        data[p + 2] = 0;
      }
    }
  }
  const res = vectorizeCncRaster({ width: w, height: h, data }, 100, 'contour_logo');
  assert.equal(res.outerCount, 1, 'Outer + inner rectangle border must merge into 1 compound evenodd path');
  assert.equal(res.holeCount, 1);
  assert.equal(res.bezierCount, 0, 'Straight rectangle frame must emit 0 cubic Bezier C micro-segments');
  assert.match(res.svg, /<g id="inner_pockets"[^>]*\/>/);
  assert.match(res.svg, /[HV][0-9.]+/);

  const tiltRad = (0.3 * Math.PI) / 180;
  const rectPts = [
    ...Array.from({ length: 40 }, (_, i) => {
      const t = i / 40;
      return { x: 100 + t * 800, y: 100 + t * 800 * Math.tan(tiltRad) };
    }),
    ...Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      return { x: 900 - t * 400 * Math.tan(tiltRad), y: 104 + t * 400 };
    }),
    ...Array.from({ length: 40 }, (_, i) => {
      const t = i / 40;
      return { x: 898 - t * 800, y: 504 - t * 800 * Math.tan(tiltRad) };
    }),
    ...Array.from({ length: 30 }, (_, i) => {
      const t = i / 30;
      return { x: 98 + t * 400 * Math.tan(tiltRad), y: 500 - t * 400 };
    }),
  ];
  const hybrid = fitClosedContourHybrid(rectPts, 0.1, 2, 1);
  assert.equal(hybrid.bezierCount, 0);
  const cmdCount = (hybrid.d.match(/[HVL]/g) ?? []).length;
  assert.ok(cmdCount <= 4 && cmdCount >= 3, `Expected <=4 H/V/L edges for tilted rectangle, got ${cmdCount} (${hybrid.d})`);
});

test('Upgrade 1 & 2: Sub-pixel Marching Squares + bilateral smoothing + minAreaPx2 noise filter discard micro-fragments', () => {
  const field = new Float32Array([
    0, 0, 0, 0, 0,
    0, 40, 160, 40, 0,
    0, 160, 255, 160, 0,
    0, 40, 160, 40, 0,
    0, 0, 0, 0, 0,
  ]);
  const loops = findSubpixelContours(field, 5, 5, 100, 0);
  assert.equal(loops.length, 1);
  const hasFractional = loops[0].some(
    (p) => Math.abs((p.x - 0.5) - Math.round(p.x - 0.5)) > 0.05,
  );
  assert.ok(hasFractional, 'Marching Squares should emit interpolated sub-pixel coordinates');

  const w = 160;
  const h = 160;
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  for (let y = 25; y <= 135; y++) {
    for (let x = 25; x <= 135; x++) {
      const p = (y * w + x) * 4;
      data[p] = 10;
      data[p + 1] = 15;
      data[p + 2] = 20;
    }
  }
  for (let i = 0; i < 12; i++) {
    const sx = 38 + (i % 4) * 24;
    const sy = 40 + Math.floor(i / 4) * 28;
    const p = (sy * w + sx) * 4;
    data[p] = 255;
    data[p + 1] = 255;
    data[p + 2] = 255;
  }

  const cleanRes = vectorizeCncRaster({ width: w, height: h, data }, 100, 'contour_logo', undefined, {
    smoothingRadiusPx: 0.9,
    minAreaPx2: 4,
  });
  assert.equal(cleanRes.holeCount, 0, `Noise specks (<4 px²) must be eliminated from holes, got ${cleanRes.holeCount}`);
});

test('Upgrade 3 & 4: CAD Centerline bans Cubic Beziers & Multi-Color Graphic mode unifies compound color paths', () => {
  const w = 320;
  const h = 180;
  const waveData = new Uint8ClampedArray(w * h * 4);
  waveData.fill(255);
  for (let i = 0; i <= 400; i++) {
    const x = 30 + (i / 400) * 260;
    const y = 90 + Math.sin((i / 400) * Math.PI * 2) * 48;
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (dx * dx + dy * dy <= 5) {
          const px = Math.round(x + dx);
          const py = Math.round(y + dy);
          if (px >= 0 && px < w && py >= 0 && py < h) {
            const p = (py * w + px) * 4;
            waveData[p] = 15;
            waveData[p + 1] = 23;
            waveData[p + 2] = 42;
          }
        }
      }
    }
  }
  const cadWave = vectorizeCncRaster({ width: w, height: h, data: waveData }, 100, 'cad_centerline');
  assert.equal(cadWave.resolvedMode, 'cad_centerline');
  assert.equal(cadWave.bezierCount, 0, `CAD Centerline must emit 0 Cubic Beziers, got ${cadWave.bezierCount}`);
  assert.ok(cadWave.lineCount > 0, 'Expected crisp straight L/A primitives on CAD centerline wave');
  assert.match(cadWave.svg, /<g id="centerlines_score" fill="none" stroke="#00AA00" stroke-width="0.1"/);

  const emblem = SAMPLE_FIXTURES.find((f) => f.id === 'multicolor-emblem')!;
  const resE = vectorizeCncRaster(emblem.buildBuffer(), 100, 'auto');
  assert.equal(resE.resolvedMode, 'contour_logo');
  assert.equal(resE.paletteColors.length, 3, `Expected 3 quantized colors, got ${resE.paletteColors.join(', ')}`);
  assert.equal(resE.outerCount, 4, 'Expected 1 native <circle> + 3 color compound <path>s');
  assert.ok(resE.circleCount >= 1, `Expected >=1 native <circle> in Graphic Fill, got ${resE.circleCount}`);
  assert.ok(resE.arcCount >= 2, `Expected >=2 circular A arcs in Graphic Fill, got ${resE.arcCount}`);
  assert.ok(resE.bezierCount > 0, `Expected smooth Cubic Beziers on organic wave, got ${resE.bezierCount}`);
  assert.doesNotMatch(resE.svg, /<image\b/);
  assert.doesNotMatch(resE.svg, /data:image\//);

  const emblemNodes = countSvgPathAnchorNodes(resE.svg);
  assert.ok(emblemNodes <= 55, `Expected <=55 compact path anchor nodes on multicolor-emblem, got ${emblemNodes}`);

  // Pure circular outer ring + coral dot + smooth wave emblem -> native <circle>, A half-arcs, and <22 path nodes
  const mw = 480;
  const mh = 300;
  const mData = new Uint8ClampedArray(mw * mh * 4);
  mData.fill(255);
  for (let y = 0; y < mh; y++) {
    for (let x = 0; x < mw; x++) {
      const p = (y * mw + x) * 4;
      const dRing = Math.hypot(x - 140, y - 150);
      if (dRing >= 58 && dRing <= 90) {
        mData[p] = 15;
        mData[p + 1] = 23;
        mData[p + 2] = 42;
      }
      const dDot = Math.hypot(x - 140, y - 150);
      if (dDot <= 26) {
        mData[p] = 239;
        mData[p + 1] = 68;
        mData[p + 2] = 68;
      }
      const wy = 150 + Math.sin((x - 270) * 0.03) * 38;
      if (x >= 270 && x <= 440 && Math.abs(y - wy) <= 14) {
        mData[p] = 14;
        mData[p + 1] = 165;
        mData[p + 2] = 233;
      }
    }
  }
  const cleanEmblem = vectorizeCncRaster({ width: mw, height: mh, data: mData }, 100, 'auto');
  assert.equal(cleanEmblem.resolvedMode, 'contour_logo');
  assert.ok(cleanEmblem.circleCount >= 1, 'Expected native <circle> on coral dot');
  assert.ok(cleanEmblem.arcCount >= 4, 'Expected circular A half-arcs on navy ring');
  const cleanNodes = countSvgPathAnchorNodes(cleanEmblem.svg);
  assert.ok(cleanNodes < 25, `Expected <25 path anchor nodes on circular-ring + wave emblem, got ${cleanNodes}`);

  const coords = resE.svg.match(/\b\d+\.\d+\b/g) ?? [];
  assert.ok(coords.every((c) => c.split('.')[1].length <= 2), 'Graphic mode coordinates must be rounded to <=2 decimals');
  const quantCheck = quantizeDominantColors(resE.preprocessed.smoothedRgb!, resE.pixelWidth, resE.pixelHeight, 6, 4, resE.upscaleFactor);
  assert.equal(quantCheck.clusters.length, 3);
});

test('Global Collinear Line Alignment snaps wobbly polygons onto shared mathematical lines and recomputes exact corners', () => {
  const aligned = alignGlobalCollinearPolygons(
    [
      {
        closed: true,
        pts: [
          { x: 100, y: 100.0 },
          { x: 300, y: 100.4 }, // 0.08 deg off horizontal
          { x: 300.3, y: 200 },
          { x: 100.1, y: 199.7 },
        ],
      },
      {
        closed: true,
        pts: [
          { x: 400, y: 100.6 }, // slightly offset from top edge of rect 1 (< 0.12mm at 0.1mm/px)
          { x: 600, y: 100.2 },
          { x: 599.8, y: 200.1 },
          { x: 400.2, y: 199.9 },
        ],
      },
    ],
    0.1,
    true,
  );
  // Both top edges must share the exact same y coordinate; right edge of rect 1 shares exact x
  assert.ok(Math.abs(aligned[0][0].y - aligned[0][1].y) < 1e-6, 'Top edge of rect 1 must be strictly horizontal');
  assert.ok(Math.abs(aligned[1][0].y - aligned[1][1].y) < 1e-6, 'Top edge of rect 2 must be strictly horizontal');
  assert.ok(Math.abs(aligned[0][0].y - aligned[1][0].y) < 1e-6, 'Collinear top edges across drawing must share exact line');
  assert.ok(Math.abs(aligned[0][1].x - aligned[0][2].x) < 1e-6, 'Right edge must be strictly vertical');
});

test('Leaf Botanical Fretwork auto-routes to Organic Curve, fixes inverted perimeter/pocket order, and fits G1 Beziers between >45° tips', () => {
  const leaf = SAMPLE_FIXTURES.find((f) => f.id === 'leaf-botanical-fretwork');
  assert.ok(leaf, 'Expected leaf-botanical-fretwork fixture');
  const res = vectorizeCncRaster(leaf.buildBuffer(), 120, 'auto');

  assert.equal(res.resolvedMode, 'organic_curve', `Expected auto mode to select organic_curve, got ${res.resolvedMode}`);
  assert.equal(res.outerCount, 1, `Expected 1 true outer perimeter (not inverted), got ${res.outerCount}`);
  assert.equal(res.holeCount, 4, `Expected 4 botanical leaf cutouts as inner_pockets, got ${res.holeCount}`);
  assert.ok(res.bezierCount >= 4, `Expected G1 smooth Cubic Beziers along leaf edges, got ${res.bezierCount}`);
  assert.ok(res.bezierCount <= 40, `Expected compact Beziers (not noisy micro-segments), got ${res.bezierCount}`);
  assert.match(res.svg, /<g id="outer_perimeter" fill="none" stroke="#FF0000"/);
  assert.match(res.svg, /<g id="inner_pockets" fill="none" stroke="#0000FF"/);
});

test('3D-Shaded Barware Relief triggers morphological-closing shading normalization and recovers symmetric outer/pockets', () => {
  const barware = SAMPLE_FIXTURES.find((f) => f.id === 'barware-3d-relief');
  assert.ok(barware, 'Expected barware-3d-relief fixture');
  const res = vectorizeCncRaster(barware.buildBuffer(), 140, 'auto');

  assert.equal(res.preprocessed.shadingNormalized, true, 'Expected shadingNormalized=true on 3D-shaded gradient raster');
  assert.equal(res.outerCount, 1, `Expected 1 clean outer tray perimeter, got ${res.outerCount}`);
  assert.ok(res.holeCount >= 3, `Expected >=3 symmetric recessed barware pockets, got ${res.holeCount}`);
});

test('Master Motif / Tile Repeat replicates cleanest unit across grid with mirror alternating and 0.05mm border welding', () => {
  const tiled = applyTileRepeat({
    config: {
      enabled: true,
      cols: 2,
      rows: 2,
      sourceUnit: 'top_left',
      mirrorAlternate: true,
      weldToleranceMm: 0.05,
    },
    widthMm: 100,
    heightMm: 100,
    decimals: 3,
    outerCircles: [],
    outerPaths: [{ d: 'M0 0H100V100H0Z', layer: 'outer_perimeter' }],
    pocketCircles: [],
    pocketPaths: [
      { d: 'M10 10L49.98 25L10 40Z', layer: 'inner_pockets' },
      { d: 'M60 12L88 26L60 38Z', layer: 'inner_pockets' },
    ],
    centerlinePaths: [],
  });

  assert.equal(tiled.applied, true);
  assert.equal(tiled.outerPaths.length, 1, 'Spanning outer frame must be preserved');
  assert.equal(tiled.pocketPaths.length, 4, 'Must replicate single top-left unit across 2x2 grid');
  // Edge at x=49.98 is within 0.05mm of cell boundary x=50.0 -> welded cleanly to 50
  assert.match(tiled.pocketPaths[0].d, /50/);

  const leaf = SAMPLE_FIXTURES.find((f) => f.id === 'leaf-botanical-fretwork')!;
  const leafTiled = vectorizeCncRaster(leaf.buildBuffer(), 120, 'organic_curve', undefined, {
    tileRepeat: {
      enabled: true,
      cols: 2,
      rows: 2,
      sourceUnit: 'auto_cleanest',
      mirrorAlternate: true,
      weldToleranceMm: 0.05,
    },
  });
  assert.equal(leafTiled.tileRepeatApplied, true);
  assert.equal(leafTiled.outerCount, 1);
  assert.equal(leafTiled.holeCount, 4);
});

function extractAnchorNodesFromD(d: string): Point[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  const nodes: Point[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  const push = (x: number, y: number) => {
    for (let k = nodes.length - 1; k >= Math.max(0, nodes.length - 6); k--) {
      if (Math.hypot(nodes[k].x - x, nodes[k].y - y) < 0.015) return;
    }
    if (nodes.length > 0 && Math.hypot(nodes[0].x - x, nodes[0].y - y) < 0.015) return;
    nodes.push({ x, y });
  };
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
      }
      continue;
    }
    const uc = cmd.toUpperCase();
    if (uc === 'M' || uc === 'L') {
      cx = parseFloat(tokens[i++]);
      cy = parseFloat(tokens[i++]);
      if (uc === 'M') {
        sx = cx;
        sy = cy;
        cmd = 'L';
      }
      push(cx, cy);
    } else if (uc === 'H') {
      cx = parseFloat(tokens[i++]);
      push(cx, cy);
    } else if (uc === 'V') {
      cy = parseFloat(tokens[i++]);
      push(cx, cy);
    } else if (uc === 'C') {
      i += 4;
      cx = parseFloat(tokens[i++]);
      cy = parseFloat(tokens[i++]);
      push(cx, cy);
    } else if (uc === 'A') {
      i += 5;
      cx = parseFloat(tokens[i++]);
      cy = parseFloat(tokens[i++]);
      push(cx, cy);
    } else {
      i++;
    }
  }
  return nodes;
}

function countSvgPathAnchorNodes(svg: string): number {
  let total = 0;
  const matches = svg.matchAll(/<path[^>]*\bd="([^"]+)"/g);
  for (const m of matches) {
    total += extractAnchorNodesFromD(m[1]).length;
  }
  return total;
}

test('Precision Upgrades 1 & 2: Single-node corners, single-span keyway bore arc, and 4-node obround slots with zero closing stub', () => {
  // Micro-chamfer unit check (< 0.35mm between > 1.5mm walls collapses to 1 vertex; 8mm chamfer remains untouched)
  const welded = weldCornerVertices(
    [
      { x: 0, y: 0 },
      { x: 99, y: 0 },
      { x: 100, y: 1 }, // tiny 1.4px bevel
      { x: 100, y: 100 },
      { x: 0, y: 100 },
    ],
    true,
    4,
    20,
  );
  assert.equal(welded.length, 4);
  assert.ok(Math.hypot(welded[1].x - 100, welded[1].y - 0) < 1e-4);

  const bracket = SAMPLE_FIXTURES.find((f) => f.id === 'orthographic-bracket')!;
  const resBracket = vectorizeCncRaster(bracket.buildBuffer(), 100, 'auto');
  const outerGroup = resBracket.svg.match(/<g id="outer_perimeter"[^>]*>([\s\S]*?)<\/g>/)?.[1] ?? '';
  const outerPaths = Array.from(outerGroup.matchAll(/<path[^>]*\bd="([^"]+)"/g)).map((m) => m[1]);
  assert.equal(outerPaths.length, 2);
  for (const d of outerPaths) {
    const nodes = extractAnchorNodesFromD(d);
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      const b = nodes[(i + 1) % nodes.length];
      assert.ok(
        Math.hypot(b.x - a.x, b.y - a.y) > 0.65,
        `Unexpected micro-chamfer double node on bracket (${d})`,
      );
    }
  }

  // Flanged Bearing Plate: center keyway bore emits 1 single A arc + 3 crisp straight walls
  const bearing = SAMPLE_FIXTURES.find((f) => f.id === 'flanged-bearing')!;
  const resBearing = vectorizeCncRaster(bearing.buildBuffer(), 120, 'auto');
  const pocketGroupB = resBearing.svg.match(/<g id="inner_pockets"[^>]*>([\s\S]*?)<\/g>/)?.[1] ?? '';
  const borePaths = Array.from(pocketGroupB.matchAll(/<path[^>]*\bd="([^"]+)"/g)).map((m) => m[1]);
  assert.equal(borePaths.length, 1, 'Expected 1 keyed center bore path');
  const boreD = borePaths[0];
  assert.equal((boreD.match(/A/g) ?? []).length, 1, `Expected 1 single A arc on keyway bore (${boreD})`);
  assert.equal(extractAnchorNodesFromD(boreD).length, 4, `Expected 4 crisp nodes on keyway bore (${boreD})`);

  // Slotted Chassis Plate: each obround slot has strictly 4 nodes (2 walls + 2 A arcs) & zero closing L stub
  const chassis = SAMPLE_FIXTURES.find((f) => f.id === 'slotted-chassis-plate')!;
  const resChassis = vectorizeCncRaster(chassis.buildBuffer(), 150, 'auto');
  const pocketGroupC = resChassis.svg.match(/<g id="inner_pockets"[^>]*>([\s\S]*?)<\/g>/)?.[1] ?? '';
  const slotPaths = Array.from(pocketGroupC.matchAll(/<path[^>]*\bd="([^"]+)"/g)).map((m) => m[1]);
  assert.equal(slotPaths.length, 2, 'Expected 2 obround slot paths');
  for (const slotD of slotPaths) {
    assert.equal((slotD.match(/A/g) ?? []).length, 2, `Expected 2 180-deg A arcs per slot (${slotD})`);
    assert.equal(
      extractAnchorNodesFromD(slotD).length,
      4,
      `Expected strictly 4 nodes per slot with zero closing L stub (${slotD})`,
    );
  }
});

test('Precision Upgrades 4 & 5: Double-wall fretwork collapse & Auto-Grid Snap', () => {
  // Double-wall collapse unit check (< 0.45mm offset, > 0.72 area ratio)
  const outerSq: Point[] = [
    { x: 100, y: 100 },
    { x: 200, y: 100 },
    { x: 200, y: 200 },
    { x: 100, y: 200 },
  ];
  const innerSq: Point[] = [
    { x: 102, y: 102 },
    { x: 198, y: 102 },
    { x: 198, y: 198 },
    { x: 102, y: 198 },
  ];
  const mid = collapseDoubleWallPocketPair(outerSq, innerSq, 10000, 9216, 0.1);
  assert.ok(mid && mid.length === 4);
  assert.ok(Math.abs(mid[0].x - 101) < 1e-4 && Math.abs(mid[0].y - 101) < 1e-4);

  // Full raster double-wall outline fretwork panel: thin 1px outlines around 2 white pockets -> collapses to 2 pockets (not 4!)
  const w = 400;
  const h = 240;
  const dwData = new Uint8ClampedArray(w * h * 4);
  dwData.fill(255);
  for (let y = 20; y <= 220; y++) {
    for (let x = 20; x <= 380; x++) {
      const p = (y * w + x) * 4;
      dwData[p] = 15;
      dwData[p + 1] = 20;
      dwData[p + 2] = 25;
    }
  }
  const carveOutlinedPocket = (x0: number, y0: number, x1: number, y1: number) => {
    // 1px (~0.25mm) white double-wall groove outlining each dark pocket island inside the solid panel
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const onGroove = x === x0 || x === x1 || y === y0 || y === y1;
        if (onGroove) {
          const p = (y * w + x) * 4;
          dwData[p] = 255;
          dwData[p + 1] = 255;
          dwData[p + 2] = 255;
        }
      }
    }
  };
  carveOutlinedPocket(46, 46, 182, 194);
  carveOutlinedPocket(218, 46, 354, 194);
  const dwRes = vectorizeCncRaster({ width: w, height: h, data: dwData }, 100, 'polygonal_fretwork');
  assert.equal(dwRes.outerCount, 1);
  assert.equal(dwRes.holeCount, 2, `Double-wall outlined pockets must collapse to 2 pockets, got ${dwRes.holeCount}`);

  // Dense Geometric Lattice: Auto-Grid Snap detects 8x1 periodic truss and snaps repeating triangles identically
  const lattice = SAMPLE_FIXTURES.find((f) => f.id === 'geometric-lattice')!;
  const resL = vectorizeCncRaster(lattice.buildBuffer(), 120, 'auto', undefined, { autoGridSnap: true });
  assert.ok(resL.autoGridDetected, 'Expected periodic grid detection on geometric-lattice');
  assert.equal(resL.autoGridDetected.cols, 8);
  assert.equal(resL.autoGridDetected.rows, 1);

  const grid = detectPeriodicGrid(resL.preprocessed.binaryMask, resL.pixelWidth, resL.pixelHeight, 120 / resL.pixelWidth);
  assert.ok(grid);
  const rawTris = Array.from({ length: 8 }, (_, k) => [
    { x: 100 + k * grid.dxPx + (k === 3 ? 1.8 : 0), y: 200 },
    { x: 100 + (k + 0.5) * grid.dxPx, y: 100 + (k === 5 ? -1.4 : 0) },
    { x: 100 + (k + 1) * grid.dxPx, y: 200 },
  ]);
  const snappedGrid = snapPeriodicGridPolygons(grid, rawTris, []);
  const widths = snappedGrid.pocketPolys.map((pts) => Math.round((pts[2].x - pts[0].x) * 1000) / 1000);
  assert.ok(new Set(widths).size === 1, `Expected identical canonical width across grid columns, got ${widths.join(',')}`);
});

test('Master Engine Spec: Line-Art Classifier, Thin-Dash Collapse, Sharp Apex Snap, Mask Close & Dual-View Mode', () => {
  // 1. Threshold constants
  assert.equal(LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD, 18);
  assert.equal(DASH_ASPECT_RATIO_THRESHOLD, 3.5);
  assert.equal(DASH_MAX_THICKNESS_MM, 1.2);
  assert.equal(CORNER_ANGLE_DEG_THRESHOLD, 35);
  assert.equal(APEX_MERGE_DIST_MM, 0.4);
  assert.equal(APEX_MAX_ANGLE_DEG, 110);

  // 2. Line-Art vs. Fill Classifier
  const sz = 80;
  const thinMask = new Uint8Array(sz * sz);
  const thinEdt = new Float32Array(sz * sz);
  for (let y = 10; y < 70; y++) {
    for (let x = 10; x < 70; x++) {
      if (x < 12 || x >= 68 || y < 12 || y >= 68) {
        thinMask[y * sz + x] = 1;
        thinEdt[y * sz + x] = 1;
      }
    }
  }
  const lineRes = classifyLineArtVsFill(thinMask, thinEdt, sz, sz, 0.25);
  assert.equal(lineRes.isLineArt, true);
  assert.equal(lineRes.kind, 'line_art');
  assert.ok(lineRes.perimeterAreaRatio > 18);

  const solidMask = new Uint8Array(sz * sz);
  const solidEdt = new Float32Array(sz * sz);
  for (let y = 15; y < 65; y++) {
    for (let x = 15; x < 65; x++) {
      solidMask[y * sz + x] = 1;
      solidEdt[y * sz + x] = Math.min(x - 14, 65 - x, y - 14, 65 - y);
    }
  }
  const fillRes = classifyLineArtVsFill(solidMask, solidEdt, sz, sz, 0.25);
  assert.equal(fillRes.isLineArt, false);
  assert.equal(fillRes.kind, 'fill');

  // 3. Merge Parallel Stroke Paths (< 1.5 * strokeWidth)
  const mergedParallel = mergeParallelStrokePaths(
    [
      [{ x: 10, y: 48.5 }, { x: 50, y: 48.5 }, { x: 90, y: 48.5 }],
      [{ x: 10, y: 51.5 }, { x: 50, y: 51.5 }, { x: 90, y: 51.5 }],
    ],
    4.0,
    false,
  );
  assert.equal(mergedParallel.length, 1);
  assert.ok(Math.abs(mergedParallel[0][1].y - 50.0) < 1e-4);

  // 4. Thin-Dash Collapse
  const { remainingLoops, collapsedDashes } = collapseThinDashLoops(
    [
      {
        points: [
          { x: 10, y: 10 },
          { x: 50, y: 10 },
          { x: 50, y: 16 },
          { x: 10, y: 16 },
        ],
        area: 240,
      },
      {
        points: [
          { x: 10, y: 30 },
          { x: 40, y: 30 },
          { x: 40, y: 60 },
          { x: 10, y: 60 },
        ],
        area: 900,
      },
    ],
    0.1,
  );
  assert.equal(remainingLoops.length, 1);
  assert.equal(collapsedDashes.length, 1);
  assert.equal(collapsedDashes[0].length, 2);
  assert.ok(Math.abs(collapsedDashes[0][0].y - 13) < 1e-4);

  // 5. 1px morphological closing seals a pinhole in color masks
  const pinhole = new Uint8Array([
    0, 0, 0, 0, 0, 0, 0,
    0, 1, 1, 1, 1, 1, 0,
    0, 1, 1, 1, 1, 1, 0,
    0, 1, 1, 0, 1, 1, 0,
    0, 1, 1, 1, 1, 1, 0,
    0, 1, 1, 1, 1, 1, 0,
    0, 0, 0, 0, 0, 0, 0,
  ]);
  const sealed = morphCloseColorMask1px(pinhole, 7, 7);
  assert.equal(sealed[3 * 7 + 3], 1);

  // 6. Sharp-Apex Intersection Snap merges truncated sharp tip (<0.4mm, <110 deg)
  const truncatedTri: Point[] = [
    { x: 20, y: 80 },
    { x: 49, y: 22 },
    { x: 51, y: 22 },
    { x: 80, y: 80 },
  ];
  const snappedTri = snapSharpApexIntersections(truncatedTri, true, 0.1);
  assert.equal(snappedTri.length, 3);
  assert.ok(Math.abs(snappedTri[1].x - 50) < 1e-4 && Math.abs(snappedTri[1].y - 20) < 1e-4);

  // Wide obtuse chamfer (>= 110 deg) stays intact
  const obtuseChamfer: Point[] = [
    { x: 0, y: 0 },
    { x: 20, y: 0 },
    { x: 21.5, y: 1.5 },
    { x: 30, y: 10 },
    { x: 0, y: 30 },
  ];
  assert.equal(snapSharpApexIntersections(obtuseChamfer, true, 0.1).length, 5);

  // 7. End-to-end Dual-View verification on built-in fixtures
  const bracket = SAMPLE_FIXTURES.find((f) => f.id === 'orthographic-bracket')!;
  const bracketRes = vectorizeCncRaster(bracket.buildBuffer(), 100, 'auto');
  assert.equal(bracketRes.isLineArt, true);
  assert.ok(bracketRes.dualView, 'Expected dualView payload on orthographic-bracket');
  assert.ok(bracketRes.dualView.centerlineSvg.includes('<svg'));
  assert.ok(bracketRes.dualView.contourSvg.includes('<svg'));

  const lattice = SAMPLE_FIXTURES.find((f) => f.id === 'geometric-lattice')!;
  const latticeRes = vectorizeCncRaster(lattice.buildBuffer(), 120, 'auto');
  assert.equal(latticeRes.resolvedMode, 'polygonal_fretwork');
  assert.equal(latticeRes.isLineArt, true);
  assert.ok(latticeRes.dualView, 'Expected dualView payload on line-art geometric-lattice');
  assert.ok(latticeRes.dualView.centerlineSvg.includes('<path'));
  assert.ok(latticeRes.dualView.contourSvg.includes('<path'));

  const leaf = SAMPLE_FIXTURES.find((f) => f.id === 'leaf-botanical-fretwork')!;
  const leafRes = vectorizeCncRaster(leaf.buildBuffer(), 140, 'auto');
  assert.equal(leafRes.isLineArt, false);
  assert.equal(leafRes.dualView, null);

  const logo3d = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo')!;
  const logoRes = vectorizeCncRaster(logo3d.buildBuffer(), 120, 'auto');
  assert.equal(logoRes.resolvedMode, 'polygonal_fretwork');
  assert.equal(logoRes.isLineArt, false);
  assert.equal(logoRes.dualView, null);

  const emblem = SAMPLE_FIXTURES.find((f) => f.id === 'multicolor-emblem')!;
  const emblemRes = vectorizeCncRaster(emblem.buildBuffer(), 120, 'auto');
  assert.equal(emblemRes.resolvedMode, 'contour_logo');
  assert.equal(emblemRes.isLineArt, false);
  assert.equal(emblemRes.dualView, null);

  // 8. End-to-end raster dashed bracket line -> collapses dashes to open score lines (zero pill polygons)
  const dw = 240;
  const dh = 140;
  const dashBuf = new Uint8ClampedArray(dw * dh * 4);
  dashBuf.fill(255);
  const paintRect = (x0: number, y0: number, x1: number, y1: number) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const p = (y * dw + x) * 4;
        dashBuf[p] = 15;
        dashBuf[p + 1] = 20;
        dashBuf[p + 2] = 25;
      }
    }
  };
  // Outer bracket outline (3px thick)
  paintRect(20, 20, 220, 22);
  paintRect(20, 118, 220, 120);
  paintRect(20, 20, 22, 120);
  paintRect(218, 20, 220, 120);
  // Row of 3 thin dashes across middle (18px x 3px at scale ~0.417 -> ~1.25px/0.5mm thick)
  paintRect(45, 69, 65, 71);
  paintRect(95, 69, 115, 71);
  paintRect(145, 69, 165, 71);
  const dashRes = vectorizeCncRaster({ width: dw, height: dh, data: dashBuf }, 100, 'cad_centerline');
  const scoreGroup = dashRes.svg.match(/<g id="centerlines_score"[^>]*>([\s\S]*?)<\/g>/)?.[1] ?? '';
  const scorePaths = Array.from(scoreGroup.matchAll(/<path[^>]*\bd="([^"]+)"/g)).map((m) => m[1]);
  assert.ok(scorePaths.length >= 3, `Expected >=3 collapsed score dashes, got ${scorePaths.length}`);
  for (const sp of scorePaths) {
    assert.ok(!sp.includes('Z'), `Collapsed dash must be open segment, not closed pill (${sp})`);
  }
});



