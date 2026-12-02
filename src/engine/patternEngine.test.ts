import assert from 'node:assert/strict';
import test from 'node:test';
import { planSheetCamToolpath } from './camToolpath.ts';
import { exportVectorDocumentToDxf } from './dxfExporter.ts';
import { filterVectorDocumentLayers } from './exportViews.ts';
import { SAMPLE_FIXTURES } from './samples.ts';
import { RasterBuffer } from './types.ts';
import {
  CircleEntity,
  GroupEntity,
  InstanceEntity,
  resolveWorldPrimitives,
} from './vectorDocument.ts';
import { vectorizeCncRaster } from './vectorizer.ts';

function createBlank(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return data;
}

function setPx(data: Uint8ClampedArray, w: number, h: number, x: number, y: number, val: number) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= w || iy >= h) return;
  const idx = (iy * w + ix) * 4;
  data[idx] = val;
  data[idx + 1] = val;
  data[idx + 2] = val;
  data[idx + 3] = 255;
}

function fillCircle(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  val = 15,
) {
  const r2 = r * r;
  for (let y = Math.max(0, Math.floor(cy - r - 1)); y <= Math.min(h - 1, Math.ceil(cy + r + 1)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r - 1)); x <= Math.min(w - 1, Math.ceil(cx + r + 1)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        setPx(data, w, h, x, y, val);
      }
    }
  }
}

function eraseRect(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
) {
  for (let y = Math.max(0, Math.floor(y0)); y <= Math.min(h - 1, Math.ceil(y1)); y++) {
    for (let x = Math.max(0, Math.floor(x0)); x <= Math.min(w - 1, Math.ceil(x1)); x++) {
      setPx(data, w, h, x, y, 255);
    }
  }
}

function boxBlurPatch(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  passes = 2,
) {
  const sx = Math.max(1, Math.floor(x0));
  const sy = Math.max(1, Math.floor(y0));
  const ex = Math.min(w - 2, Math.ceil(x1));
  const ey = Math.min(h - 2, Math.ceil(y1));
  for (let p = 0; p < passes; p++) {
    const snap = new Uint8ClampedArray(data);
    for (let y = sy; y <= ey; y++) {
      for (let x = sx; x <= ex; x++) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = Math.max(0, Math.min(w - 1, x + dx));
            const ny = Math.max(0, Math.min(h - 1, y + dy));
            sum += snap[(ny * w + nx) * 4];
            cnt++;
          }
        }
        setPx(data, w, h, x, y, Math.round(sum / cnt));
      }
    }
  }
}

function paintFlowerMotif(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  opts?: {
    petals?: number;
    outerR?: number;
    amp?: number;
    holeR?: number;
    rotRad?: number;
    scale?: number;
    inkVal?: number;
    missingPetalIdx?: number;
    petalInnerPockets?: boolean;
  },
) {
  const petals = opts?.petals ?? 6;
  const sc = opts?.scale ?? 1;
  const outerR = (opts?.outerR ?? 38) * sc;
  const amp = (opts?.amp ?? 11) * sc;
  const holeR = (opts?.holeR ?? 9) * sc;
  const rotRad = opts?.rotRad ?? 0;
  const inkVal = opts?.inkVal ?? 15;
  const missingPetalIdx = opts?.missingPetalIdx ?? -1;

  const pad = Math.ceil(outerR + amp + 4);
  for (let y = Math.max(0, Math.floor(cy - pad)); y <= Math.min(h - 1, Math.ceil(cy + pad)); y++) {
    for (let x = Math.max(0, Math.floor(cx - pad)); x <= Math.min(w - 1, Math.ceil(cx + pad)); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx) - rotRad;
      const rBoundary = outerR + amp * Math.cos(petals * ang);
      if (dist <= rBoundary) {
        if (holeR > 0 && dist <= holeR) continue;
        if (missingPetalIdx >= 0) {
          let normAng = ang % (Math.PI * 2);
          if (normAng < 0) normAng += Math.PI * 2;
          const targetAng = (missingPetalIdx * Math.PI * 2) / petals;
          let diff = Math.abs(normAng - targetAng);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff < (Math.PI / petals) * 0.85 && dist > outerR - amp * 0.4) continue;
        }
        if (opts?.petalInnerPockets) {
          let inPocket = false;
          for (let p = 0; p < petals; p++) {
            const pAng = rotRad + (p * Math.PI * 2) / petals;
            const pcx = cx + Math.cos(pAng) * (outerR * 0.68);
            const pcy = cy + Math.sin(pAng) * (outerR * 0.68);
            // Elongated oval petal cutout oriented radially
            const u = (x - pcx) * Math.cos(pAng) + (y - pcy) * Math.sin(pAng);
            const v = -(x - pcx) * Math.sin(pAng) + (y - pcy) * Math.cos(pAng);
            if ((u / (9.5 * sc)) ** 2 + (v / (5.2 * sc)) ** 2 <= 1) {
              inPocket = true;
              break;
            }
          }
          if (inPocket) continue;
        }
        setPx(data, w, h, x, y, inkVal);
      }
    }
  }
}

function paintAsymmetricHook(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  opts?: { rotRad?: number; scale?: number; mirrorX?: boolean; mirrorY?: boolean; inkVal?: number },
) {
  const sc = opts?.scale ?? 1;
  const rot = opts?.rotRad ?? 0;
  const mx = opts?.mirrorX ? -1 : 1;
  const my = opts?.mirrorY ? -1 : 1;
  const inkVal = opts?.inkVal ?? 15;
  const c = Math.cos(rot);
  const s = Math.sin(rot);

  // Asymmetric curved bracket/leaf shape in local coords
  const spine: Array<{ x: number; y: number; r: number }> = [
    { x: -24, y: 18, r: 9 },
    { x: -18, y: 4, r: 9 },
    { x: -10, y: -12, r: 9.5 },
    { x: 4, y: -20, r: 10 },
    { x: 20, y: -16, r: 8.5 },
    { x: 26, y: -4, r: 7 },
    { x: 18, y: 4, r: 5.5 },
  ];

  for (let i = 0; i < spine.length - 1; i++) {
    const a = spine[i];
    const b = spine[i + 1];
    for (let t = 0; t <= 1; t += 0.08) {
      const lx = (a.x + (b.x - a.x) * t) * sc * mx;
      const ly = (a.y + (b.y - a.y) * t) * sc * my;
      const lr = (a.r + (b.r - a.r) * t) * sc;
      const wx = cx + (lx * c - ly * s);
      const wy = cy + (lx * s + ly * c);
      fillCircle(data, w, h, wx, wy, lr, inkVal);
    }
  }
}

test('Case 1: 8-flower panel selects non-degraded exemplar, recovers broken/missing/blurry flowers, and toggles Stage A cleanly', () => {
  const w = 720;
  const h = 400;
  const data = createBlank(w, h);
  const centers: Array<{ cx: number; cy: number }> = [];
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 4; c++) {
      centers.push({ cx: 105 + c * 170, cy: 105 + r * 190 });
    }
  }

  // Instance 0 intentionally degraded & low-contrast so exemplar selection MUST NOT blindly pick index 0
  paintFlowerMotif(data, w, h, centers[0].cx, centers[0].cy, { holeR: 9, inkVal: 82 });
  boxBlurPatch(data, w, h, centers[0].cx - 56, centers[0].cy - 56, centers[0].cx + 56, centers[0].cy + 56, 3);

  // Clean crisp flowers 1, 2, 5, 7
  paintFlowerMotif(data, w, h, centers[1].cx, centers[1].cy, { holeR: 9 });
  paintFlowerMotif(data, w, h, centers[2].cx, centers[2].cy, { holeR: 9 });
  // Flower 3: missing center hole
  paintFlowerMotif(data, w, h, centers[3].cx, centers[3].cy, { holeR: 0 });
  // Flower 4: broken/clipped petal
  paintFlowerMotif(data, w, h, centers[4].cx, centers[4].cy, { holeR: 9, missingPetalIdx: 1 });
  paintFlowerMotif(data, w, h, centers[5].cx, centers[5].cy, { holeR: 9 });
  // Flower 6: warped/blurry
  paintFlowerMotif(data, w, h, centers[6].cx, centers[6].cy, { holeR: 9, inkVal: 70 });
  boxBlurPatch(data, w, h, centers[6].cx - 56, centers[6].cy - 56, centers[6].cx + 56, centers[6].cy + 56, 3);
  paintFlowerMotif(data, w, h, centers[7].cx, centers[7].cy, { holeR: 9 });

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 240, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  assert.ok(groups.length >= 1, `Expected pattern group, got ${groups.length}`);

  const pg = groups[0];
  assert.equal(pg.motifKind, 'organic_motif');
  assert.equal(pg.instanceCount, 8);
  assert.ok(pg.recoveredCount >= 2, `Expected >=2 recovered degraded instances, got ${pg.recoveredCount}`);

  // Exemplar must NOT be degraded unit 1 (first painted, lowest quality)
  const exInst = pg.instances.find((inst) => inst.status === 'exemplar');
  assert.ok(exInst, 'Expected exemplar instance diagnostic');
  assert.ok(
    exInst.sourceQualityScore >= 0.72,
    `Expected strong exemplar score, got ${exInst.sourceQualityScore}`,
  );

  // World primitives must include all 8 flower holes + 8 outer boundaries
  const worldPrims = resolveWorldPrimitives(res.document!);
  const innerPrims = worldPrims.filter((p) => p.layer === 'inner_pockets');
  assert.equal(innerPrims.length, 8, `Expected missing flower hole recovered to 8 total holes, got ${innerPrims.length}`);

  const dxf = exportVectorDocumentToDxf(res.document!, 'R14');
  assert.ok(dxf.includes('POLYLINE') || dxf.includes('LWPOLYLINE') || dxf.includes('CIRCLE'));

  // Toggle disabledPatternGroupIds -> falls back to Stage A (7 holes instead of 8!)
  const resDisabled = vectorizeCncRaster(raster, 240, 'auto', undefined, {
    disabledPatternGroupIds: [pg.groupId],
  });
  const pgDisabled = resDisabled.regionalAnalysis?.patternGroups?.find((g) => g.groupId === pg.groupId);
  assert.ok(pgDisabled && pgDisabled.disabledByUser && !pgDisabled.enabled);
  const worldDisabled = resolveWorldPrimitives(resDisabled.document!);
  const innerDisabled = worldDisabled.filter((p) => p.layer === 'inner_pockets');
  assert.equal(innerDisabled.length, 7, 'Stage A fallback must preserve raw 7 holes without canonical propagation');
});

test('Case 2: 5-circle hole array recovers chipped circle into exact CircleEntity and DXF CIRCLE', () => {
  const w = 520;
  const h = 220;
  const data = createBlank(w, h);
  const xs = [90, 175, 260, 345, 430];
  for (const cx of xs) {
    fillCircle(data, w, h, cx, 110, 22, 15);
  }
  // Chip a wedge out of the first circle
  eraseRect(data, w, h, 94, 98, 118, 126);

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 180, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  const arrGroup = groups.find((g) => g.motifKind === 'circle_array');
  assert.ok(arrGroup, 'Expected circle_array pattern group');
  assert.equal(arrGroup.instanceCount, 5);
  assert.ok(arrGroup.recoveredCount >= 1, `Expected chipped circle recovered, got ${arrGroup.recoveredCount}`);

  const world = resolveWorldPrimitives(res.document!);
  const circles = world.filter((p): p is CircleEntity => p.kind === 'circle');
  assert.equal(circles.length, 5, `Expected 5 exact CircleEntity primitives, got ${circles.length}`);

  const dxf = exportVectorDocumentToDxf(res.document!, 'R14');
  const dxfCircleCount = (dxf.match(/\nCIRCLE\n/g) ?? []).length;
  assert.equal(dxfCircleCount, 5, `Expected 5 DXF CIRCLE entities, got ${dxfCircleCount}`);
});

test('Case 3: Translated, rotated, and 0.75x scaled asymmetric leaves use proper transforms with zero unwanted mirroring', () => {
  const w = 660;
  const h = 240;
  const data = createBlank(w, h);
  paintAsymmetricHook(data, w, h, 100, 120, { rotRad: 0, scale: 1 });
  paintAsymmetricHook(data, w, h, 240, 120, { rotRad: 0.75, scale: 1 });
  paintAsymmetricHook(data, w, h, 385, 120, { rotRad: 1.65, scale: 0.75 });
  paintAsymmetricHook(data, w, h, 530, 120, { rotRad: -0.9, scale: 0.75 });

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 220, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  assert.ok(groups.length >= 1, 'Expected pattern group for rotated & scaled asymmetric leaves');
  const pg = groups[0];
  assert.equal(pg.instanceCount, 4);
  assert.ok(
    pg.instances.every((inst) => !inst.mirrored),
    `Expected zero unwanted reflections on rotated/scaled asymmetric instances, got ${pg.instances.map((i) => `${i.transformKind}:mir=${i.mirrored}`).join(', ')}`,
  );
  assert.ok(
    pg.instances.some((inst) => inst.transformKind === 'scale' || inst.transformKind === 'similarity' || inst.transformKind === 'rotation'),
    'Expected rotation/scale/similarity transform kind diagnostics',
  );
});

test('Case 4: Asymmetric mirror symmetry pairs detect mirror_x / mirror_y without invalidating CAM or world winding', () => {
  const w = 520;
  const h = 360;
  const data = createBlank(w, h);
  paintAsymmetricHook(data, w, h, 150, 95, { scale: 1.05 });
  paintAsymmetricHook(data, w, h, 370, 95, { scale: 1.05, mirrorX: true });
  paintAsymmetricHook(data, w, h, 150, 265, { scale: 1.05, mirrorY: true });
  paintAsymmetricHook(data, w, h, 370, 265, { scale: 1.05, mirrorX: true, mirrorY: true });

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 200, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  assert.ok(groups.length >= 1, 'Expected mirrored pattern group');
  const pg = groups[0];
  assert.equal(pg.instanceCount, 4);
  assert.ok(
    pg.instances.some((inst) => inst.mirrored && (inst.transformKind === 'mirror_x' || inst.transformKind === 'mirror_y')),
    `Expected mirror_x or mirror_y transform kind, got ${pg.instances.map((i) => i.transformKind).join(', ')}`,
  );

  const cam = planSheetCamToolpath(res.document!, { kerfMm: 0.15 });
  assert.ok(cam.operations.length >= 4, 'Expected CAM operations generated cleanly for mirrored instances');
});

test('Case 5: 6-flower rotational ring builds hierarchical GroupEntity -> InstanceEntity -> SubMotif and survives layer filtering', () => {
  const w = 680;
  const h = 680;
  const data = createBlank(w, h);
  const ringCx = 340;
  const ringCy = 340;
  const ringR = 200;

  for (let i = 0; i < 6; i++) {
    const a = (i * Math.PI * 2) / 6;
    const fx = ringCx + ringR * Math.cos(a);
    const fy = ringCy + ringR * Math.sin(a);
    paintFlowerMotif(data, w, h, fx, fy, {
      petals: 6,
      outerR: 48,
      amp: 12,
      holeR: 8,
      rotRad: a,
      petalInnerPockets: true,
    });
  }

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 260, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  assert.ok(groups.length >= 1, 'Expected rotational pattern group');
  const pg = groups[0];
  assert.equal(pg.rotationalSymmetryOrder, 6, `Expected rotationalSymmetryOrder === 6, got ${pg.rotationalSymmetryOrder}`);
  assert.ok(pg.hasNestedSubMotifs && pg.nestedSubMotifCount >= 6, 'Expected hierarchical nested petal sub-motifs');

  const doc = res.document!;
  const groupEnts = doc.entities.filter((e): e is GroupEntity => e.kind === 'group');
  const instEnts = doc.entities.filter((e): e is InstanceEntity => e.kind === 'instance');
  assert.ok(groupEnts.length >= 1, 'Expected canonical GroupEntity prototype');
  assert.ok(instEnts.length >= 12, `Expected outer + nested sub-motif instances, got ${instEnts.length}`);

  const pocketsDoc = filterVectorDocumentLayers(doc, ['inner_pockets']);
  const pocketsWorld = resolveWorldPrimitives(pocketsDoc);
  assert.ok(pocketsWorld.length >= 6, 'Filtered inner_pockets document must resolve nested sub-motif world geometry cleanly');
});

test('Case 6: Signage fixture surfaces typography_repeat pattern diagnostics alongside repeated structural geometry', () => {
  const mixedFix = SAMPLE_FIXTURES.find((f) => f.id === 'mixed-architectural-sign');
  assert.ok(mixedFix, 'mixed-architectural-sign fixture missing');
  const res = vectorizeCncRaster(mixedFix.buildBuffer(), 360, 'auto');
  const groups = res.regionalAnalysis?.patternGroups ?? [];
  const typoRepeat = groups.find((g) => g.motifKind === 'typography_repeat');
  assert.ok(typoRepeat, 'Expected typography_repeat pattern diagnostics on mixed-architectural-sign');
  assert.ok(typoRepeat.instanceCount >= 2);
});

test('Case 7: Intentionally non-identical 5-petal crisp flower with larger hole is NEVER overwritten by 6-petal family', () => {
  const w = 640;
  const h = 240;
  const data = createBlank(w, h);
  // Three crisp 6-petal flowers with small center hole (r=11)
  paintFlowerMotif(data, w, h, 90, 120, { petals: 6, outerR: 40, amp: 12, holeR: 11 });
  paintFlowerMotif(data, w, h, 240, 120, { petals: 6, outerR: 40, amp: 12, holeR: 11 });
  paintFlowerMotif(data, w, h, 390, 120, { petals: 6, outerR: 40, amp: 12, holeR: 11 });
  // One genuinely different crisp 5-petal flower with noticeably larger center hole (r=16)
  paintFlowerMotif(data, w, h, 540, 120, { petals: 5, outerR: 40, amp: 12, holeR: 16 });

  const raster: RasterBuffer = { width: w, height: h, data };
  const res = vectorizeCncRaster(raster, 180, 'auto', undefined, { snapHoleDiameters: false });
  const world = resolveWorldPrimitives(res.document!);
  const scaleMm = 180 / w;
  const expectedLargeDiamMm = 16 * 2 * scaleMm;

  const rightmostHoles = world.filter(
    (p) =>
      p.layer === 'inner_pockets' &&
      p.kind === 'circle' &&
      p.cx > 500 * scaleMm,
  ) as CircleEntity[];

  assert.equal(rightmostHoles.length, 1, 'Expected exact CircleEntity for the 5-petal flower inner hole');
  assert.ok(
    Math.abs(rightmostHoles[0].r * 2 - expectedLargeDiamMm) <= 1.2,
    `Expected large center hole (~${expectedLargeDiamMm.toFixed(2)}mm) preserved, got ${(rightmostHoles[0].r * 2).toFixed(2)}mm`,
  );
});
