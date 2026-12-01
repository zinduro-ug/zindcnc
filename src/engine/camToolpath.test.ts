import assert from 'node:assert/strict';
import test from 'node:test';
import { exportCamPlanToSvg, offsetPolygonMm, planSheetCamToolpath } from './camToolpath';
import { exportCamPlanToDxf, exportCncSvgToDxf } from './dxfExporter';
import { resolveSheetCamPreset, SHEET_MATERIALS } from './sheetMaterials';

const SAMPLE_PLATE_SVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120mm" height="80mm">
  <g id="outer_perimeter" fill="none" stroke="#FF0000">
    <path d="M10 10 L110 10 L110 70 L10 70 Z" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#0000FF">
    <circle cx="30" cy="40" r="5" />
    <path d="M55 25 L95 25 L95 55 L55 55 Z" />
    <path d="M68 33 L82 33 L82 47 L68 47 Z" />
  </g>
  <g id="centerlines_score" fill="none" stroke="#00AA00">
    <path d="M15 40 L20 40" />
  </g>
</svg>`;

function pointInPoly(x: number, y: number, pts: Array<{ x: number; y: number }>): boolean {
  let inside = false;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    if ((a.y > y) !== (b.y > y)) {
      const xi = ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x;
      if (x < xi) inside = !inside;
    }
  }
  return inside;
}

test('sheet material presets provide default 2.0mm Mild Steel Fiber Laser & Plasma rules', () => {
  assert.equal(Object.keys(SHEET_MATERIALS).length, 6);
  const def = resolveSheetCamPreset();
  assert.equal(def.materialId, 'mild_steel');
  assert.equal(def.thicknessMm, 2.0);
  assert.equal(def.machineId, 'fiber_laser');
  assert.equal(def.kerfMm, 0.15);
  assert.equal(def.feedRateMmMin, 4200);

  const plasma = resolveSheetCamPreset('mild_steel', 3.0, 'cnc_plasma');
  assert.equal(plasma.minHoleMultiplier, 1.5);
  assert.equal(plasma.minHoleMm, 4.5);
  assert.equal(plasma.postProcessor, 'mach3_plasma');
});

test('2D Sheet CAM compensates kerf outward/inward, orders Score -> Inner -> Outer, and places scrap-side lead-ins', () => {
  const plan = planSheetCamToolpath(SAMPLE_PLATE_SVG, {
    materialId: 'mild_steel',
    thicknessMm: 2.0,
    machineId: 'fiber_laser',
    kerfMm: 0.4,
    leadInType: 'arc',
    leadInLengthMm: 2.0,
  });

  assert.equal(plan.status, 'ready');
  assert.equal(plan.operations.length, 5);
  assert.deepEqual(
    plan.operations.map((o) => o.operationType),
    ['score', 'cut_inner', 'cut_inner', 'cut_inner', 'cut_outer'],
  );

  // Nested pocket cuts before enclosing pocket
  const innerOps = plan.operations.filter((o) => o.operationType === 'cut_inner');
  const nestedIdx = innerOps.findIndex(
    (o) => !o.isCircle && Math.abs(o.nominalPts[0].x - 68) < 0.1,
  );
  const parentIdx = innerOps.findIndex(
    (o) => !o.isCircle && Math.abs(o.nominalPts[0].x - 55) < 0.1,
  );
  assert.ok(nestedIdx >= 0 && parentIdx >= 0 && nestedIdx < parentIdx);

  // Inner circle r=5 -> kerf radius = 4.8 mm; scrap pierce inside circle
  const holeOp = innerOps.find((o) => o.isCircle)!;
  assert.ok(holeOp.kerfCircle);
  assert.ok(Math.abs(holeOp.kerfCircle.r - 4.8) < 1e-4);
  assert.ok(holeOp.piercePt.x < holeOp.entryPt.x);

  // Outer 100x60 expands to 100.4 x 60.4 with pierce OUTSIDE contour
  const outerOp = plan.operations[plan.operations.length - 1];
  const xs = outerOp.kerfPts.map((p) => p.x);
  const ys = outerOp.kerfPts.map((p) => p.y);
  assert.ok(Math.abs(Math.max(...xs) - Math.min(...xs) - 100.4) < 0.05);
  assert.ok(Math.abs(Math.max(...ys) - Math.min(...ys) - 60.4) < 0.05);
  assert.equal(pointInPoly(outerOp.piercePt.x, outerOp.piercePt.y, outerOp.kerfPts), false);

  // Inner pocket pierce INSIDE pocket
  const rectInner = innerOps.find((o) => !o.isCircle)!;
  assert.equal(pointInPoly(rectInner.piercePt.x, rectInner.piercePt.y, rectInner.kerfPts), true);

  assert.ok(plan.gcode.includes('G21'));
  assert.ok(plan.gcode.includes('G90'));
  assert.ok(plan.gcode.includes('M4 S1000'));
  assert.ok(plan.gcode.includes('M30'));
});

test('pre-flight checks catch open contours, undersized holes, and micro-tabs + R14/R12 DXF export', () => {
  const openSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100mm" height="100mm">
  <g id="outer_perimeter"><path d="M10 10 L90 10 L90 90" /></g>
  <g id="inner_pockets"><circle cx="50" cy="50" r="1.2" /></g>
</svg>`;
  const blockedPlan = planSheetCamToolpath(openSvg, {
    materialId: 'mild_steel',
    thicknessMm: 3.0,
    machineId: 'cnc_plasma',
  });
  assert.equal(blockedPlan.status, 'blocked');
  assert.ok(blockedPlan.checks.some((c) => c.category === 'open_contour'));
  assert.ok(blockedPlan.checks.some((c) => c.category === 'min_hole'));
  assert.ok(blockedPlan.gcode.includes('M03'));

  const tabbedPlan = planSheetCamToolpath(SAMPLE_PLATE_SVG, { tabsEnabled: true, tabWidthMm: 1.5 });
  const outer = tabbedPlan.operations[tabbedPlan.operations.length - 1];
  assert.ok(outer.tabsApplied >= 1);
  assert.ok(outer.cutSegments.some((s) => s.kind === 'rapid'));

  const dxfR14 = exportCncSvgToDxf(SAMPLE_PLATE_SVG, 'R14');
  assert.ok(dxfR14.includes('AC1014'));
  assert.ok(dxfR14.includes('$INSUNITS\n70\n4'));
  assert.ok(dxfR14.includes('LWPOLYLINE'));
  assert.ok(dxfR14.includes('OUTER_CUT'));

  const dxfR12 = exportCncSvgToDxf(SAMPLE_PLATE_SVG, 'R12');
  assert.ok(dxfR12.includes('AC1009'));
  assert.ok(dxfR12.includes('$INSUNITS\n70\n4'));
  assert.ok(dxfR12.includes('POLYLINE'));
});

test('cutOrder modes reorder operations and custom minHoleMm/minBridgeMm trigger live warnings', () => {
  const innerFirst = planSheetCamToolpath(SAMPLE_PLATE_SVG, {
    cutOrder: 'inner_outer_score',
    minHoleMm: 12, // r=5 circle has diameter 10mm < 12mm -> warning
    minBridgeMm: 6, // gap between outer edge (x=10) & circle (x=25) is 15mm, gap between outer (x=110) and pocket (x=95) is 15mm, gap between nested pockets (68-55=13), circle (x=35) to rect (x=55) is 20
  });
  assert.deepEqual(
    innerFirst.operations.map((o) => o.operationType),
    ['cut_inner', 'cut_inner', 'cut_inner', 'cut_outer', 'score'],
  );
  assert.ok(innerFirst.checks.some((c) => c.category === 'min_hole' && c.title.includes('10.00')));

  const narrowBridgeSvg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100mm" height="100mm">
  <g id="outer_perimeter"><path d="M5 5 L95 5 L95 95 L5 95 Z" /></g>
  <g id="inner_pockets">
    <circle cx="30" cy="50" r="10" />
    <circle cx="42" cy="50" r="10" />
  </g>
</svg>`;
  // Wall gap between circles at (30,r=10) and (42,r=10) is 12 - 20? Wait: dist=12, gap=|12-20| -> overlapping! Let's place at 30 (r=10 -> right edge 40) and 51.5 (r=10 -> left edge 41.5): gap = 1.5mm
  const bridgeSvg = narrowBridgeSvg.replace('cx="42"', 'cx="51.5"');
  const bridgePlan = planSheetCamToolpath(bridgeSvg, { minBridgeMm: 2.5 });
  assert.ok(bridgePlan.checks.some((c) => c.category === 'thin_bridge'));
});

test('offsetPolygonMm repairs concave bowtie spikes and exportCamPlanToSvg/Dxf match SheetCamPlan', () => {
  // Concave U-shape with a narrow pinch where large inward offset would cross itself
  const uShape = [
    { x: 0, y: 0 },
    { x: 40, y: 0 },
    { x: 40, y: 40 },
    { x: 25, y: 40 },
    { x: 24, y: 12 },
    { x: 16, y: 12 },
    { x: 15, y: 40 },
    { x: 0, y: 40 },
  ];
  const offset = offsetPolygonMm(uShape, -3.5);
  assert.ok(offset === null || offset.length >= 3);
  if (offset) {
    // Check no self-intersection remains
    const segCross = (a1: any, a2: any, b1: any, b2: any) => {
      const ccw = (p1: any, p2: any, p3: any) =>
        (p2.x - p1.x) * (p3.y - p1.y) - (p2.y - p1.y) * (p3.x - p1.x);
      const d1 = ccw(b1, b2, a1);
      const d2 = ccw(b1, b2, a2);
      const d3 = ccw(a1, a2, b1);
      const d4 = ccw(a1, a2, b2);
      return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
        ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
    };
    let crosses = false;
    for (let i = 0; i < offset.length; i++) {
      for (let j = i + 2; j < offset.length; j++) {
        if (i === 0 && j === offset.length - 1) continue;
        if (segCross(offset[i], offset[(i + 1) % offset.length], offset[j], offset[(j + 1) % offset.length])) {
          crosses = true;
        }
      }
    }
    assert.equal(crosses, false);
  }

  const plan = planSheetCamToolpath(SAMPLE_PLATE_SVG, { kerfMm: 0.6, leadInLengthMm: 2.0 });
  const camSvg = exportCamPlanToSvg(plan);
  assert.ok(camSvg.includes('id="lead_paths"'));
  assert.ok(camSvg.includes('r="4.700"')); // 5.0 - 0.3 kerf radius

  const camDxf = exportCamPlanToDxf(plan, 'R14');
  assert.ok(camDxf.includes('LEAD_PATHS'));
  assert.ok(camDxf.includes('INNER_POCKET'));
  assert.ok(camDxf.includes('OUTER_CUT'));
  assert.ok(camDxf.includes('4.7')); // kerf-compensated circle radius
});

test('planSheetCamToolpath consumes canonical VectorDocument directly and preserves exact G2/G3 circular_arc moves', async () => {
  const { buildCircularArcSegment, buildVectorDocument } = await import('./vectorDocument');
  const outer = {
    id: 'outer-plate',
    kind: 'contour' as const,
    layer: 'outer_perimeter' as const,
    closed: true,
    segments: [
      { kind: 'line' as const, from: { x: 0, y: 0 }, to: { x: 100, y: 0 } },
      { kind: 'line' as const, from: { x: 100, y: 0 }, to: { x: 100, y: 60 } },
      { kind: 'line' as const, from: { x: 100, y: 60 }, to: { x: 0, y: 60 } },
      { kind: 'line' as const, from: { x: 0, y: 60 }, to: { x: 0, y: 0 } },
    ],
    manufacturing: { layer: 'outer_perimeter' as const, operationType: 'cut_outer' as const, kerfSide: 'outside' as const },
    semantic: { role: 'outer_boundary' as const },
  };
  const slot = {
    id: 'obround-slot',
    kind: 'contour' as const,
    layer: 'inner_pockets' as const,
    closed: true,
    segments: [
      { kind: 'line' as const, from: { x: 25, y: 25 }, to: { x: 55, y: 25 } },
      buildCircularArcSegment({ from: { x: 55, y: 25 }, to: { x: 55, y: 35 }, r: 5, largeArc: false, sweep: true }),
      { kind: 'line' as const, from: { x: 55, y: 35 }, to: { x: 25, y: 35 } },
      buildCircularArcSegment({ from: { x: 25, y: 35 }, to: { x: 25, y: 25 }, r: 5, largeArc: false, sweep: true }),
    ],
    manufacturing: { layer: 'inner_pockets' as const, operationType: 'cut_inner' as const, kerfSide: 'inside' as const },
    semantic: { role: 'inner_pocket' as const },
  };
  const doc = buildVectorDocument({
    widthMm: 100,
    heightMm: 60,
    decimals: 3,
    entities: [outer, slot],
  });
  const plan = planSheetCamToolpath(doc, { kerfMm: 0, tabsEnabled: false });
  const slotOp = plan.operations.find((o) => o.operationType === 'cut_inner' && !o.isCircle)!;
  assert.ok(slotOp);
  const arcSegs = slotOp.cutSegments.filter((s) => s.kind === 'arc');
  assert.equal(arcSegs.length, 2);
  assert.ok(plan.gcode.includes('G2 ') || plan.gcode.includes('G3 '));
});
