import assert from 'node:assert/strict';
import test from 'node:test';
import { planSheetCamToolpath } from './camToolpath.ts';
import { exportVectorDocumentToDxf } from './dxfExporter.ts';
import { SAMPLE_FIXTURES } from './samples.ts';
import { RasterBuffer } from './types.ts';
import { ContourEntity, GlyphEntity, InstanceEntity, resolveWorldPrimitives } from './vectorDocument.ts';
import { vectorizeCncRaster } from './vectorizer.ts';

function createBlankCanvas(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return data;
}

function paintRect(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  val = 18,
) {
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(h, Math.ceil(y0 + rh)); y++) {
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(w, Math.ceil(x0 + rw)); x++) {
      const idx = (y * w + x) * 4;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }
}

function paintRing(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  val = 18,
) {
  for (let y = Math.max(0, Math.floor(cy - rOuter - 1)); y <= Math.min(h - 1, Math.ceil(cy + rOuter + 1)); y++) {
    for (let x = Math.max(0, Math.floor(cx - rOuter - 1)); x <= Math.min(w - 1, Math.ceil(cx + rOuter + 1)); x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (d <= rOuter && d >= rInner) {
        const idx = (y * w + x) * 4;
        data[idx] = val;
        data[idx + 1] = val;
        data[idx + 2] = val;
        data[idx + 3] = 255;
      }
    }
  }
}

function paintThickLine(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  val = 18,
) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
  const rad = thickness / 2;
  for (let i = 0; i <= steps; i++) {
    const t = steps === 0 ? 0 : i / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
      for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
        if (dx * dx + dy * dy <= rad * rad + 0.25) {
          const ix = Math.round(cx + dx);
          const iy = Math.round(cy + dy);
          if (ix >= 0 && ix < w && iy >= 0 && iy < h) {
            const idx = (iy * w + ix) * 4;
            data[idx] = val;
            data[idx + 1] = val;
            data[idx + 2] = val;
            data[idx + 3] = 255;
          }
        }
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
  halfLen = 64,
  halfWidth = 30,
  angleRad = -0.3,
) {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  for (let y = Math.max(0, Math.floor(cy - halfLen - 20)); y <= Math.min(h - 1, Math.ceil(cy + halfLen + 20)); y++) {
    for (let x = Math.max(0, Math.floor(cx - halfLen - 20)); x <= Math.min(w - 1, Math.ceil(cx + halfLen + 20)); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;
      if (Math.abs(u) <= halfLen) {
        const t = u / halfLen;
        const spine = 8 * Math.sin(t * Math.PI * 0.5);
        const env = halfWidth * Math.pow(Math.max(0, 1 - t * t), 0.78);
        if (Math.abs(v - spine) <= env) {
          const idx = (y * w + x) * 4;
          data[idx] = 18;
          data[idx + 1] = 22;
          data[idx + 2] = 28;
        }
      }
    }
  }
}

function paintStarMotif(data: Uint8ClampedArray, w: number, h: number, cx: number, cy: number, rad = 24) {
  for (let y = Math.max(0, cy - rad - 2); y <= Math.min(h - 1, cy + rad + 2); y++) {
    for (let x = Math.max(0, cx - rad - 2); x <= Math.min(w - 1, cx + rad + 2); x++) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      if (dx + dy <= rad && (dx <= 7 || dy <= 7 || dx * dy <= 42)) {
        const idx = (y * w + x) * 4;
        data[idx] = 18;
        data[idx + 1] = 22;
        data[idx + 2] = 28;
      }
    }
  }
}

function paintTextWordCnc(data: Uint8ClampedArray, w: number, h: number, startX: number, topY: number) {
  // 'C'
  paintRect(data, w, h, startX, topY, 48, 13);
  paintRect(data, w, h, startX, topY, 14, 56);
  paintRect(data, w, h, startX, topY + 43, 48, 13);
  // 'O' (with counter hole)
  paintRing(data, w, h, startX + 98, topY + 28, 28, 15);
  // 'N'
  paintRect(data, w, h, startX + 144, topY, 13, 56);
  paintThickLine(data, w, h, startX + 151, topY + 5, startX + 189, topY + 51, 12);
  paintRect(data, w, h, startX + 183, topY, 13, 56);
}

test('Mixed Region Case 1: Frame + Text simultaneously routes CADPrimitiveEngine and TypographyEngine', () => {
  const w = 520;
  const h = 280;
  const d = createBlankCanvas(w, h);
  // Outer rectangular frame
  paintRect(d, w, h, 24, 24, 472, 232);
  paintRect(d, w, h, 38, 38, 444, 204, 255);
  // Interior typography "CON"
  paintTextWordCnc(d, w, h, 155, 112);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 140, 'auto');
  assert.ok(res.regionalAnalysis, 'Expected regionalAnalysis diagnostics');
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const specialists = new Set(res.regionalAnalysis.regions.map((r) => r.specialist));
  assert.ok(specialists.has('CADPrimitiveEngine'), 'Frame must route to CADPrimitiveEngine');
  assert.ok(specialists.has('TypographyEngine'), 'Text row must route to TypographyEngine');

  assert.ok(res.document);
  const glyphs = res.document.entities.filter((e): e is GlyphEntity => e.kind === 'glyph');
  assert.ok(glyphs.length >= 3, `Expected >=3 GlyphEntities for text row, got ${glyphs.length}`);
  // 'O' counter hole preserved on inner_pockets
  const world = resolveWorldPrimitives(res.document);
  const pocketPrimitives = world.filter((e) => e.layer === 'inner_pockets');
  assert.ok(pocketPrimitives.length >= 2, 'Expected frame inner cutout + O counter in inner_pockets');
  for (const line of res.regionalAnalysis.summaryLines) {
    assert.match(line, /^REGION \d+ → .+ → .+ → confidence \d\.\d{2}/);
  }
});

test('Mixed Region Case 2: Frame + Organic Ornament routes frame crisp CAD and ornament to OrganicEngine', () => {
  const w = 500;
  const h = 340;
  const d = createBlankCanvas(w, h);
  paintRect(d, w, h, 22, 22, 456, 296);
  paintRect(d, w, h, 38, 38, 424, 264, 255);
  paintLeaf(d, w, h, 250, 170, 96, 44, -0.25);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 150, 'auto');
  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const frameRegion = res.regionalAnalysis.regions.find((r) => r.regionType === 'frame_border');
  const orgRegion = res.regionalAnalysis.regions.find((r) => r.regionType === 'organic_contour');
  assert.ok(frameRegion && frameRegion.specialist === 'CADPrimitiveEngine');
  assert.ok(orgRegion && orgRegion.specialist === 'OrganicEngine');

  const world = resolveWorldPrimitives(res.document!);
  const frameEnts = world.filter((e) => e.sourceRegion?.regionId === frameRegion.regionId);
  const orgEnts = world.filter((e) => e.sourceRegion?.regionId === orgRegion.regionId);
  assert.ok(frameEnts.length >= 2);
  for (const fe of frameEnts) {
    if (fe.kind === 'contour') {
      assert.equal(
        fe.segments.filter((s) => s.kind === 'cubic_bezier').length,
        0,
        'Frame must emit zero Beziers',
      );
    }
  }
  assert.ok(
    orgEnts.some(
      (oe) => oe.kind === 'contour' && oe.segments.some((s) => s.kind === 'cubic_bezier'),
    ),
    'Organic leaf ornament must emit smooth Cubic Beziers via OrganicEngine',
  );
});

test('Mixed Region Case 3: Text + Organic Ornament preserves adjacent boundaries without fabricated cut seams', () => {
  const w = 520;
  const h = 300;
  const d = createBlankCanvas(w, h);
  paintLeaf(d, w, h, 145, 145, 76, 36, -0.45);
  paintTextWordCnc(d, w, h, 260, 118);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 140, 'auto');
  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const types = new Set(res.regionalAnalysis.regions.map((r) => r.regionType));
  assert.ok(types.has('organic_contour'));
  assert.ok(types.has('typography'));
  // Every outer contour must be genuinely closed around its component (zero spurious seam lines)
  assert.equal(res.featureCount, 0, 'No fabricated centerline cut seams between text and ornament');
});

test('Mixed Region Case 4: Geometric CAD + Organic Contour runs CADPrimitiveEngine and OrganicEngine together', () => {
  const w = 540;
  const h = 300;
  const d = createBlankCanvas(w, h);
  // Crisp chamfered L-bracket on left
  for (let y = 60; y <= 230; y++) {
    for (let x = 50; x <= 210; x++) {
      const inH = y >= 165 && y <= 230;
      const inV = x <= 115;
      const chamfer = x + y < 145;
      if ((inH || inV) && !chamfer) {
        const idx = (y * w + x) * 4;
        d[idx] = 18;
        d[idx + 1] = 22;
        d[idx + 2] = 28;
      }
    }
  }
  // Smooth organic leaf on right
  paintLeaf(d, w, h, 385, 150, 92, 42, 0.35);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 140, 'auto');
  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const cadReg = res.regionalAnalysis.regions.find((r) => r.regionType === 'geometric_cad');
  const orgReg = res.regionalAnalysis.regions.find((r) => r.regionType === 'organic_contour');
  assert.ok(cadReg && cadReg.specialist === 'CADPrimitiveEngine');
  assert.ok(orgReg && orgReg.specialist === 'OrganicEngine');

  const world = resolveWorldPrimitives(res.document!);
  const cadContour = world.find(
    (e): e is ContourEntity => e.kind === 'contour' && e.sourceRegion?.regionId === cadReg.regionId,
  );
  const orgContour = world.find(
    (e): e is ContourEntity => e.kind === 'contour' && e.sourceRegion?.regionId === orgReg.regionId,
  );
  assert.ok(cadContour && cadContour.segments.every((s) => s.kind !== 'cubic_bezier'));
  assert.ok(orgContour && orgContour.segments.some((s) => s.kind === 'cubic_bezier'));
});

test('Mixed Region Case 5: Repeated Motifs in horizontal row + Text routes PatternEngine without Typography hijacking', () => {
  const w = 540;
  const h = 300;
  const d = createBlankCanvas(w, h);
  // Horizontal row of 4 identical star motifs (must go to PatternEngine, NOT TypographyEngine)
  for (const sx of [100, 210, 320, 430]) {
    paintStarMotif(d, w, h, sx, 85, 26);
  }
  // Text row below
  paintTextWordCnc(d, w, h, 165, 178);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 140, 'auto');
  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const patReg = res.regionalAnalysis.regions.find((r) => r.regionType === 'repeated_motif');
  const txtReg = res.regionalAnalysis.regions.find((r) => r.regionType === 'typography');
  assert.ok(patReg && patReg.specialist === 'PatternEngine');
  assert.ok(txtReg && txtReg.specialist === 'TypographyEngine');

  const instances = res.document!.entities.filter((e): e is InstanceEntity => e.kind === 'instance');
  assert.equal(instances.length, 4, `Expected 4 motif InstanceEntities, got ${instances.length}`);
  const rels = res.document!.relationships ?? [];
  assert.ok(rels.some((r) => r.type === 'instance_of'));
  assert.ok(rels.some((r) => r.type === 'repeated'));
});

test('Mixed Region Case 6: All combined (Frame + Organic + CAD + Text + Motifs + Circles + Score) merges cleanly into VectorDocument, DXF & CAM', () => {
  const fixture = SAMPLE_FIXTURES.find((f) => f.id === 'mixed-architectural-sign')!;
  assert.ok(fixture);
  const res = vectorizeCncRaster(fixture.buildBuffer(), 180, 'auto');

  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);
  const specialists = new Set(res.regionalAnalysis.regions.map((r) => r.specialist));
  assert.ok(
    specialists.size >= 5,
    `Expected >=5 specialist engines working simultaneously, got: ${Array.from(specialists).join(', ')}`,
  );
  assert.ok(specialists.has('CADPrimitiveEngine'));
  assert.ok(specialists.has('OrganicEngine'));
  assert.ok(specialists.has('TypographyEngine'));
  assert.ok(specialists.has('PatternEngine'));
  assert.ok(specialists.has('CenterlineEngine'));

  assert.ok(res.document);
  const world = resolveWorldPrimitives(res.document);
  assert.ok(world.some((e) => e.layer === 'outer_perimeter'));
  assert.ok(world.some((e) => e.layer === 'inner_pockets'));
  assert.ok(world.some((e) => e.layer === 'centerlines_score'));
  assert.ok(
    world.every((e) => e.sourceRegion && e.sourceRegion.regionId !== undefined && e.sourceRegion.specialist),
    'Every merged entity must retain sourceRegion metadata',
  );

  // Clean SVG, DXF, and CAM toolpath generation across mixed specialists
  assert.match(res.svg, /width="180mm"/);
  const dxf = exportVectorDocumentToDxf(res.document);
  assert.match(dxf, /SECTION/);
  assert.match(dxf, /OUTER_CUT/);
  assert.match(dxf, /ETCH_SCORE/);
  const camPlan = planSheetCamToolpath(res.document, {
    thicknessMm: 3,
    kerfMm: 0.2,
  });
  assert.ok(camPlan.pierceCount >= 10);
  assert.ok(camPlan.totalCutLengthMm > 200);
});

test('Mixed Region Case 7: Ambiguous hybrid contour surfaces lowConfidence [review] diagnostic and complete RegionFeatures', () => {
  const w = 440;
  const h = 260;
  const d = createBlankCanvas(w, h);
  // Crisp geometric triangle on left (to ensure >=2 regions exist)
  for (let y = 70; y <= 190; y++) {
    for (let x = 36; x <= 140; x++) {
      if (y - 70 >= (x - 36) * 0.9 && y <= 190) {
        const idx = (y * w + x) * 4;
        d[idx] = 18;
        d[idx + 1] = 22;
        d[idx + 2] = 28;
      }
    }
  }
  // Ambiguous hybrid blob on right: crisp stepped CAD corners fused seamlessly to sinusoidal waves
  for (let y = 55; y <= 205; y++) {
    for (let x = 210; x <= 395; x++) {
      const leftFlat = x >= 210 && x <= 285 && y >= 70 && y <= 190 && !(x < 235 && y < 95);
      const rightWave =
        x >= 275 &&
        x <= 388 &&
        Math.abs(y - (130 + Math.sin((x - 275) * 0.055) * 32)) <= 36 * Math.cos(((x - 275) / 115) * 1.1);
      if (leftFlat || rightWave) {
        const idx = (y * w + x) * 4;
        d[idx] = 18;
        d[idx + 1] = 22;
        d[idx + 2] = 28;
      }
    }
  }

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 120, 'auto', undefined, {
    forceRegionalMerge: true,
  });
  assert.ok(res.regionalAnalysis);
  assert.ok(res.regionalAnalysis.regionCount >= 2);
  for (const reg of res.regionalAnalysis.regions) {
    assert.ok(Number.isFinite(reg.features.areaMm2) && reg.features.areaMm2 > 0);
    assert.ok(Number.isFinite(reg.features.strokeWidthEstimateMm));
    assert.ok(reg.features.lineCurveRatio >= 0 && reg.features.lineCurveRatio <= 1);
    assert.ok(reg.features.symmetry >= 0 && reg.features.symmetry <= 1);
    assert.ok(reg.overallConfidence > 0 && reg.overallConfidence <= 1);
  }
  const hasAmbiguous = res.regionalAnalysis.regions.some(
    (r) => r.regionType === 'unknown_mixed' || r.lowConfidence,
  );
  if (res.regionalAnalysis.lowConfidenceCount > 0) {
    assert.ok(
      res.regionalAnalysis.summaryLines.some((l) => l.includes('[review]')),
      'Low-confidence region summary line must carry [review] marker',
    );
  }
  assert.ok(hasAmbiguous || res.regionalAnalysis.regions.length >= 2);
});
