import assert from 'node:assert/strict';
import test from 'node:test';
import { exportVectorDocumentToDxf } from './dxfExporter';
import { filterVectorDocumentLayers } from './exportViews';
import { SAMPLE_FIXTURES } from './samples';
import { RasterBuffer } from './types';
import {
  computePrimitiveBoundsMm,
  ContourEntity,
  GroupEntity,
  InstanceEntity,
  resolveWorldPrimitives,
} from './vectorDocument';
import { vectorizeCncRaster } from './vectorizer';

function createBlankCanvas(w: number, h: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255;
    data[i + 1] = 255;
    data[i + 2] = 255;
    data[i + 3] = 255;
  }
  return data;
}

function setInk(data: Uint8ClampedArray, w: number, h: number, x: number, y: number, shade = 18) {
  if (x < 0 || x >= w || y < 0 || y >= h) return;
  const idx = (y * w + x) * 4;
  data[idx] = shade;
  data[idx + 1] = shade;
  data[idx + 2] = shade;
  data[idx + 3] = 255;
}

function fillCircle(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  shade = 18,
) {
  const r2 = r * r;
  for (let y = Math.floor(cy - r - 1); y <= Math.ceil(cy + r + 1); y++) {
    for (let x = Math.floor(cx - r - 1); x <= Math.ceil(cx + r + 1); x++) {
      if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= r2) {
        setInk(data, w, h, x, y, shade);
      }
    }
  }
}

/**
 * Paints a deterministic N-petal flower centered at (cx, cy) with optional center hole,
 * optional missing center hole / petal defect, optional boundary jitter, or soft blur.
 */
function paintFlower(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  outerR: number,
  petals: number,
  rotRad: number,
  opts: {
    holeR?: number;
    omitHole?: boolean;
    dropPetalIdx?: number;
    distortAmp?: number;
    blurBox?: boolean;
    innerPetalHoles?: boolean;
  } = {},
) {
  const pad = Math.ceil(outerR + 6);
  const patchW = pad * 2 + 1;
  const local = new Float32Array(patchW * patchW).fill(255);

  for (let ly = 0; ly < patchW; ly++) {
    const y = Math.round(cy - pad + ly);
    for (let lx = 0; lx < patchW; lx++) {
      const x = Math.round(cx - pad + lx);
      const dx = x - cx;
      const dy = y - cy;
      const dist = Math.hypot(dx, dy);
      const ang = Math.atan2(dy, dx) - rotRad;
      const wave = 0.72 + 0.28 * Math.cos(petals * ang);
      let rLimit = outerR * wave;

      if (opts.dropPetalIdx !== undefined) {
        let diff = Math.abs(Math.atan2(Math.sin(ang - (opts.dropPetalIdx * 2 * Math.PI) / petals), Math.cos(ang - (opts.dropPetalIdx * 2 * Math.PI) / petals)));
        if (diff < (Math.PI / petals) * 0.72) {
          rLimit *= 0.56; // Missing/broken petal detail
        }
      }
      if (opts.distortAmp) {
        rLimit += opts.distortAmp * Math.sin(ang * 9 + 0.7);
      }

      let inside = dist <= rLimit;
      if (inside && opts.holeR && !opts.omitHole && dist <= opts.holeR) {
        inside = false;
      }
      if (inside && opts.innerPetalHoles) {
        for (let p = 0; p < petals; p++) {
          const pAng = rotRad + (p * 2 * Math.PI) / petals;
          const pcx = Math.cos(pAng) * (outerR * 0.54);
          const pcy = Math.sin(pAng) * (outerR * 0.54);
          // Elongated droplet/circle cutout inside each petal
          const u = (dx - pcx) * Math.cos(pAng) + (dy - pcy) * Math.sin(pAng);
          const v = -(dx - pcx) * Math.sin(pAng) + (dy - pcy) * Math.cos(pAng);
          if ((u * u) / ((outerR * 0.16) ** 2) + (v * v) / ((outerR * 0.11) ** 2) <= 1) {
            inside = false;
            break;
          }
        }
      }
      if (inside) local[ly * patchW + lx] = 18;
    }
  }

  for (let ly = 0; ly < patchW; ly++) {
    const y = Math.round(cy - pad + ly);
    for (let lx = 0; lx < patchW; lx++) {
      const x = Math.round(cx - pad + lx);
      let val = local[ly * patchW + lx];
      if (opts.blurBox) {
        let sum = 0;
        let cnt = 0;
        for (let ky = -2; ky <= 2; ky++) {
          for (let kx = -2; kx <= 2; kx++) {
            const nx = Math.max(0, Math.min(patchW - 1, lx + kx));
            const ny = Math.max(0, Math.min(patchW - 1, ly + ky));
            sum += local[ny * patchW + nx];
            cnt++;
          }
        }
        val = sum / cnt;
      }
      if (val < 250) {
        setInk(data, w, h, x, y, Math.round(val));
      }
    }
  }
}

/** Paints an asymmetric paisley/hook ornament (`mirrorX`/`mirrorY` clearly distinguishable). */
function paintAsymmetricHook(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  scale: number,
  flipX: boolean,
  flipY: boolean,
) {
  const pad = Math.ceil(40 * scale);
  for (let y = Math.floor(cy - pad); y <= Math.ceil(cy + pad); y++) {
    for (let x = Math.floor(cx - pad); x <= Math.ceil(cx + pad); x++) {
      let lx = (x - cx) / scale;
      let ly = (y - cy) / scale;
      if (flipX) lx = -lx;
      if (flipY) ly = -ly;
      // Asymmetric L-hook with bulbous top-right head and long left-bottom tail
      const inSpine = lx >= -22 && lx <= 16 && ly >= -6 && ly <= 10;
      const inHookArm = lx >= 4 && lx <= 20 && ly >= -24 && ly <= 10;
      const inHeadBulb = Math.hypot(lx - 14, ly + 18) <= 10;
      const inTailTip = lx >= -24 && lx <= -8 && ly >= -14 && ly <= 10;
      if (inSpine || inHookArm || inHeadBulb || inTailTip) {
        setInk(data, w, h, x, y, 18);
      }
    }
  }
}

function paintLeaf(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  halfLen: number,
  halfWidth: number,
  angleRad: number,
) {
  const pad = Math.ceil(halfLen + halfWidth + 6);
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  for (let y = Math.floor(cy - pad); y <= Math.ceil(cy + pad); y++) {
    for (let x = Math.floor(cx - pad); x <= Math.ceil(cx + pad); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * c + dy * s;
      const v = -dx * s + dy * c;
      if (Math.abs(u) <= halfLen) {
        const t = u / halfLen;
        const env = halfWidth * Math.pow(Math.max(0, 1 - t * t), 0.78);
        if (Math.abs(v) <= env) {
          setInk(data, w, h, x, y, 18);
        }
      }
    }
  }
}

test('Pattern Engine Case 1: 8-flower panel picks crisp exemplar, recovers missing detail & blurry/warped copies, and supports user toggle off', () => {
  const w = 680;
  const h = 360;
  const d = createBlankCanvas(w, h);

  // 8 copies matching the exact prompt scenario:
  // #1 good (idx 1), #2 blurred/soft (idx 2), #3 good (idx 3), #4 missing center detail + chipped petal (idx 4),
  // #5 warped (idx 5), #6 good (idx 6), #7 noisy edge + blurred (idx 7), #8 good (idx 8)
  const positions = [
    { x: 100, y: 95, opts: {} }, // #1 good
    { x: 260, y: 95, opts: { blurBox: true } }, // #2 blurred
    { x: 420, y: 95, opts: {} }, // #3 good
    { x: 580, y: 95, opts: { omitHole: true } }, // #4 missing inner center hole detail
    { x: 100, y: 260, opts: { distortAmp: 2.6 } }, // #5 distorted
    { x: 260, y: 260, opts: {} }, // #6 good
    { x: 420, y: 260, opts: { distortAmp: 2.2, blurBox: true } }, // #7 distorted + blurred
    { x: 580, y: 260, opts: {} }, // #8 good
  ];

  // Make #1 blurred too? Wait — test that exemplar is NEVER one of degraded #2, #4, #5, #7!
  // Let's also blur #1 slightly so the winning exemplar is forced NOT to be index 0!
  positions[0].opts = { blurBox: true };

  for (const pos of positions) {
    paintFlower(d, w, h, pos.x, pos.y, 44, 6, 0, {
      holeR: 11,
      ...pos.opts,
    });
  }

  const raster: RasterBuffer = { width: w, height: h, data: d };
  const res = vectorizeCncRaster(raster, 200, 'auto');

  assert.ok(res.regionalAnalysis, 'Regional analysis must run on standalone pattern panel');
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const pg = res.regionalAnalysis.patternGroups?.find((g) => g.patternKind === 'motif_family');
  assert.ok(pg, 'PatternGroupDiagnostic must be reported');
  assert.equal(pg.instanceCount, 8, `Expected 8 flower instances, got ${pg.instanceCount}`);
  assert.ok(pg.convergedCount >= 7, `Expected >=7 converged flowers, got ${pg.convergedCount}`);
  assert.ok(pg.recoveredDetailCount >= 1, 'Missing center detail on flower #4 must be recovered');
  assert.ok(
    pg.exemplarInstanceIndex !== 1 &&
      pg.exemplarInstanceIndex !== 2 &&
      pg.exemplarInstanceIndex !== 4 &&
      pg.exemplarInstanceIndex !== 5 &&
      pg.exemplarInstanceIndex !== 7,
    `Must pick a crisp complete exemplar (got Instance #${pg.exemplarInstanceIndex})`,
  );

  const world = resolveWorldPrimitives(res.document!);
  const innerPockets = world.filter((e) => e.layer === 'inner_pockets');
  // Every single one of the 8 flowers (including #4 which lacked center hole in raster) now has the clean center bore!
  assert.equal(
    innerPockets.length,
    8,
    `Expected center hole propagated to all 8 flowers, got ${innerPockets.length}`,
  );

  // Verify user override disables propagation cleanly for Pattern Group 1
  const disabledRes = vectorizeCncRaster(raster, 200, 'auto', undefined, {
    disabledPatternGroupIds: [pg.groupId],
  });
  const pgDisabled = disabledRes.regionalAnalysis?.patternGroups?.find(
    (g) => g.groupId === pg.groupId,
  );
  assert.ok(pgDisabled && pgDisabled.disabledByUser === true);
  const disabledWorld = resolveWorldPrimitives(disabledRes.document!);
  // Without propagation, flower #4 has no center hole -> 7 inner pockets instead of 8!
  assert.equal(
    disabledWorld.filter((e) => e.layer === 'inner_pockets').length,
    7,
    'Disabling pattern normalization must fall back to independent Stage A geometry',
  );
});

test('Pattern Engine Case 2: Repeated circles with 1 chipped/noisy circle pick crisp exemplar CircleEntity & DXF CIRCLE', () => {
  const w = 520;
  const h = 220;
  const d = createBlankCanvas(w, h);
  const centers = [80, 170, 260, 350, 440];
  for (let i = 0; i < centers.length; i++) {
    fillCircle(d, w, h, centers[i], 110, 22, 18);
  }
  // Chip a wedge out of circle #1 so it's noisy/incomplete (forcing exemplar away from index 0)
  for (let y = 98; y <= 122; y++) {
    for (let x = 94; x <= 106; x++) {
      setInk(d, w, h, x, y, 255);
    }
  }

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 160, 'auto');
  const pg = res.regionalAnalysis?.patternGroups?.find((g) => g.patternKind === 'circle_array');
  assert.ok(pg, 'Expected circle_array PatternGroupDiagnostic');
  assert.equal(pg.instanceCount, 5);
  assert.notEqual(pg.exemplarInstanceIndex, 1, 'Chipped circle #1 must not win exemplar');

  const world = resolveWorldPrimitives(res.document!);
  const circles = world.filter((e) => e.kind === 'circle');
  assert.equal(circles.length, 5, 'Must emit exact CircleEntities for all 5 circles');
  const dxf = exportVectorDocumentToDxf(res.document!);
  assert.match(dxf, /CIRCLE/);
});

test('Pattern Engine Case 3: Repeated rotated & uniformly scaled leaves match without unwanted mirroring', () => {
  const w = 640;
  const h = 300;
  const d = createBlankCanvas(w, h);
  paintLeaf(d, w, h, 100, 150, 52, 22, 0.0);
  paintLeaf(d, w, h, 260, 145, 52, 22, 0.72); // +41° rotation
  paintLeaf(d, w, h, 420, 155, 52, 22, -1.15); // -66° rotation
  paintLeaf(d, w, h, 555, 145, 39, 16.5, 1.85); // 0.75x uniform scale + rotation

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 180, 'auto');
  const pg = res.regionalAnalysis?.patternGroups?.find((g) => g.patternKind === 'motif_family');
  assert.ok(pg, 'Leaves pattern group must be detected');
  assert.equal(pg.instanceCount, 4);
  assert.equal(pg.convergedCount, 4, `All 4 leaves should converge cleanly (${pg.formattedSummary})`);
  assert.ok(
    pg.instances.every((ins) => ins.mirrored === false),
    'Symmetric leaves must never receive unwanted reflection matrices',
  );
  assert.ok(
    pg.instances.some((ins) => Math.abs(ins.scaleFactor - 0.75) < 0.08),
    'Uniformly scaled leaf must report ~0.75 scaleFactor',
  );
});

test('Pattern Engine Case 4: Mirrored asymmetric ornaments detect mirror_x / mirror_y and emit valid DXF/world geometry', () => {
  const w = 540;
  const h = 360;
  const d = createBlankCanvas(w, h);
  paintAsymmetricHook(d, w, h, 140, 100, 1.35, false, false);
  paintAsymmetricHook(d, w, h, 400, 100, 1.35, true, false); // mirror_x
  paintAsymmetricHook(d, w, h, 140, 260, 1.35, false, true); // mirror_y

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 160, 'auto');
  const pg = res.regionalAnalysis?.patternGroups?.find((g) => g.patternKind === 'motif_family');
  assert.ok(pg, 'Mirrored ornaments must form a pattern group');
  assert.equal(pg.instanceCount, 3);
  assert.equal(pg.convergedCount, 3);
  const mirroredInsts = pg.instances.filter((i) => i.mirrored);
  assert.equal(mirroredInsts.length, 2, 'Two asymmetric counterparts must be reflected');
  assert.ok(res.document!.relationships?.some((r) => r.type === 'mirrored'));
  const dxf = exportVectorDocumentToDxf(res.document!);
  assert.match(dxf, /OUTER_CUT/);
});

test('Pattern Engine Case 5: Hierarchical rotational flower ring emits GroupEntity -> InstanceEntity -> SubMotif & filters layers', () => {
  const w = 520;
  const h = 520;
  const d = createBlankCanvas(w, h);
  const ringCx = 260;
  const ringCy = 260;
  const ringR = 165;
  for (let k = 0; k < 6; k++) {
    const theta = (k * Math.PI * 2) / 6;
    const fx = ringCx + ringR * Math.cos(theta);
    const fy = ringCy + ringR * Math.sin(theta);
    paintFlower(d, w, h, fx, fy, 46, 5, theta, {
      holeR: 8,
      innerPetalHoles: true,
    });
  }

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 200, 'auto');
  const pg = res.regionalAnalysis?.patternGroups?.find((g) => g.patternKind === 'motif_family');
  assert.ok(pg, 'Rotational flower ring must be recognized');
  assert.equal(pg.instanceCount, 6);
  assert.equal(pg.isHierarchical, true, 'Repeated inner petal cutouts must form hierarchical sub-motif instances');
  assert.ok(pg.subMotifCount >= 5);
  assert.ok(pg.rotationalSymmetryCenterMm, 'Rotational symmetry ring center must be identified');

  const doc = res.document!;
  assert.ok(doc.entities.some((e): e is GroupEntity => e.kind === 'group' && e.parentId === '__proto__'));
  assert.ok(doc.entities.some((e): e is InstanceEntity => e.kind === 'instance' && e.parentId === '__proto__'));

  const world = resolveWorldPrimitives(doc);
  // 6 flowers * (1 outer + 1 center hole + 5 inner petal cutouts) = 6 outers + 36 pockets
  assert.equal(world.filter((e) => e.layer === 'outer_perimeter').length, 6);
  assert.equal(world.filter((e) => e.layer === 'inner_pockets').length, 36);

  // Layer filtering on nested hierarchical groups must isolate inner_pockets cleanly!
  const pocketsOnlyDoc = filterVectorDocumentLayers(doc, ['inner_pockets']);
  const pocketsWorld = resolveWorldPrimitives(pocketsOnlyDoc);
  assert.equal(pocketsWorld.length, 36);
  assert.ok(pocketsWorld.every((e) => e.layer === 'inner_pockets'));
});

test('Pattern Engine Case 6: Signage repeated letters/numbers expose typography_repeat pattern diagnostics', () => {
  const fixture = SAMPLE_FIXTURES.find((f) => f.id === 'signage-typography-plaque')!;
  assert.ok(fixture);
  const res = vectorizeCncRaster(fixture.buildBuffer(), 500, 'auto');
  assert.ok(res.regionalAnalysis);
  const typoRepeat = res.regionalAnalysis.patternGroups?.filter(
    (g) => g.patternKind === 'typography_repeat',
  );
  assert.ok(
    typoRepeat && typoRepeat.length >= 1,
    'Repeated numeric digits (080-080) should surface typography_repeat pattern group diagnostics',
  );
});

test('Pattern Engine Case 7: Intentionally non-identical similar ornaments are preserved cleanly without false overwrites', () => {
  const w = 640;
  const h = 300;
  const d = createBlankCanvas(w, h);
  // Three identical 6-petal crisp flowers with hole
  paintFlower(d, w, h, 95, 150, 44, 6, 0, { holeR: 11 });
  paintFlower(d, w, h, 235, 150, 44, 6, 0.4, { holeR: 11 });
  paintFlower(d, w, h, 375, 150, 44, 6, 0.8, { holeR: 11 });
  // One crisp 5-petal variant with larger center star/diamond hole at x=525
  paintFlower(d, w, h, 525, 150, 44, 5, 0.2, { holeR: 16 });

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 180, 'auto');
  const world = resolveWorldPrimitives(res.document!);
  const pg = res.regionalAnalysis?.patternGroups?.find((g) => g.patternKind === 'motif_family');
  assert.ok(pg, 'Three identical 6-petal flowers must converge');

  // If the 5-petal ornament stayed outside the group OR was marked variant_preserved,
  // its reconstructed world geometry MUST accurately retain its larger inner hole (~16px -> ~4.5mm radius, vs ~11px -> ~3.1mm)!
  const rightmostPocket = world
    .filter((e): e is ContourEntity => e.kind === 'contour' && e.layer === 'inner_pockets')
    .map((e) => {
      let minX = Infinity;
      let maxX = -Infinity;
      for (const s of e.segments) {
        if (s.kind === 'line' || s.kind === 'circular_arc' || s.kind === 'cubic_bezier' || s.kind === 'quadratic_bezier') {
          minX = Math.min(minX, s.from.x, s.to.x);
          maxX = Math.max(maxX, s.from.x, s.to.x);
        }
      }
      return { cx: (minX + maxX) * 0.5, widthMm: maxX - minX };
    })
    .concat(
      world
        .filter((e) => e.kind === 'circle' && e.layer === 'inner_pockets')
        .map((c) => ({ cx: (c as { cx: number }).cx, widthMm: (c as { r: number }).r * 2 })),
    )
    .sort((a, b) => b.cx - a.cx)[0];

  assert.ok(rightmostPocket, 'Must have inner hole on crisp 5-petal variant');
  assert.ok(
    rightmostPocket.widthMm > 7.8,
    `Crisp 5-petal variant hole width (${rightmostPocket.widthMm.toFixed(2)}mm) must NOT be overwritten by smaller 6-petal exemplar hole`,
  );
  if (pg.instanceCount === 4) {
    assert.ok(
      pg.preservedVariantCount >= 1,
      'If clustered together, crisp 5-petal variant must be preserved as variant_preserved',
    );
  }
});
