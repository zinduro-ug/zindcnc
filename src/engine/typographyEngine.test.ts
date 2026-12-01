import assert from 'node:assert/strict';
import test from 'node:test';
import { planSheetCamToolpath } from './camToolpath.ts';
import { exportVectorDocumentToDxf } from './dxfExporter.ts';
import { SAMPLE_FIXTURES } from './samples.ts';
import { GlyphEntity, resolveWorldPrimitives } from './vectorDocument.ts';
import { vectorizeCncRaster } from './vectorizer.ts';

function mkWhiteCanvas(w: number, h: number): Uint8ClampedArray {
  const d = new Uint8ClampedArray(w * h * 4);
  d.fill(255);
  return d;
}

function paintRect(
  d: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  val = 16,
) {
  for (let y = Math.max(0, Math.round(y0)); y <= Math.min(h - 1, Math.round(y1)); y++) {
    for (let x = Math.max(0, Math.round(x0)); x <= Math.min(w - 1, Math.round(x1)); x++) {
      const i = (y * w + x) * 4;
      d[i] = val;
      d[i + 1] = val;
      d[i + 2] = val;
      d[i + 3] = 255;
    }
  }
}

function paintLine(
  d: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rad = 1.2,
  val = 16,
) {
  const steps = Math.max(2, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 3));
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    for (let y = Math.floor(cy - rad - 1); y <= Math.ceil(cy + rad + 1); y++) {
      for (let x = Math.floor(cx - rad - 1); x <= Math.ceil(cx + rad + 1); x++) {
        if (x >= 0 && x < w && y >= 0 && y < h && Math.hypot(x - cx, y - cy) <= rad) {
          const i = (y * w + x) * 4;
          d[i] = val;
          d[i + 1] = val;
          d[i + 2] = val;
          d[i + 3] = 255;
        }
      }
    }
  }
}

function paintOrganicLeaf(
  d: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  halfLen: number,
  halfWidth: number,
  angleRad: number,
) {
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);
  for (let y = Math.max(0, Math.floor(cy - halfLen - 16)); y <= Math.min(h - 1, Math.ceil(cy + halfLen + 16)); y++) {
    for (let x = Math.max(0, Math.floor(cx - halfLen - 16)); x <= Math.min(w - 1, Math.ceil(cx + halfLen + 16)); x++) {
      const dx = x - cx;
      const dy = y - cy;
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;
      if (Math.abs(u) <= halfLen) {
        const t = u / halfLen;
        const spine = halfWidth * 0.22 * Math.sin(t * Math.PI * 0.5);
        const env = halfWidth * Math.pow(Math.max(0, 1 - t * t), 0.78);
        if (Math.abs(v - spine) <= env) {
          const i = (y * w + x) * 4;
          d[i] = 16;
          d[i + 1] = 18;
          d[i + 2] = 22;
          d[i + 3] = 255;
        }
      }
    }
  }
}

test('Typography Case 1 & 2: Large outlined title + nested outlined glyphs (O, B, A) preserve all counters and respect hollowStrokeDetection toggle at 500mm', () => {
  const w = 440;
  const h = 220;
  const d = mkWhiteCanvas(w, h);
  // Outlined 'O' (1 counter ring)
  paintRect(d, w, h, 35, 40, 135, 180);
  paintRect(d, w, h, 40, 45, 130, 175, 255);
  paintRect(d, w, h, 60, 65, 110, 155);
  paintRect(d, w, h, 65, 70, 105, 150, 255);

  // Outlined 'B' (2 counter rings)
  paintRect(d, w, h, 170, 40, 270, 180);
  paintRect(d, w, h, 175, 45, 265, 175, 255);
  paintRect(d, w, h, 195, 62, 245, 98);
  paintRect(d, w, h, 200, 67, 240, 93, 255);
  paintRect(d, w, h, 195, 118, 245, 158);
  paintRect(d, w, h, 200, 123, 240, 153, 255);

  // Outlined 'A' (1 counter ring)
  paintRect(d, w, h, 305, 40, 405, 180);
  paintRect(d, w, h, 310, 45, 400, 175, 255);
  paintRect(d, w, h, 330, 65, 380, 105);
  paintRect(d, w, h, 335, 70, 375, 100, 255);

  const snapshot = new Uint8ClampedArray(d);
  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');

  // Must NOT mutate input raster
  assert.deepEqual(d, snapshot, 'Typography analysis must not mutate source raster');
  assert.equal(res.hollowTextDetected, true);
  assert.ok(res.regionalAnalysis?.typographyRegions?.length === 1);
  const tr = res.regionalAnalysis!.typographyRegions![0];
  assert.equal(tr.styleClass, 'outlined');
  assert.equal(tr.isOutlined, true);
  assert.equal(tr.glyphCount, 3);
  assert.equal(tr.counterCount, 4, `Expected all 4 counters (1+2+1) preserved, got ${tr.counterCount}`);
  assert.equal(res.outerCount, 3, 'Collapsed outer bands must yield 3 outer glyphs');
  assert.equal(res.holeCount, 4, 'Collapsed counter rings must yield 4 inner_pockets');
  assert.equal(res.featureCount, 0, 'Nested outlined glyphs must not leak into centerlines_score');

  // Toggle OFF preserves concentric raw cut boundaries (both inner & outer walls of each band)
  const rawRes = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto', undefined, {
    hollowStrokeDetection: false,
  });
  assert.equal(rawRes.hollowTextDetected, false);
  assert.ok(
    rawRes.outerCount + rawRes.holeCount > res.outerCount + res.holeCount,
    'Disabling hollowStrokeDetection must preserve twin concentric walls cleanly',
  );
});

test('Typography Case 3 & 4: Small filled subtitle (with detached i-dot & hyphen) + repeated numeric phone digits', () => {
  const w = 680;
  const h = 320;
  const d = mkWhiteCanvas(w, h);

  // Small subtitle "Oi-BO" (all filled, 4 counters, detached 'i' dot, hyphen '-')
  paintRect(d, w, h, 140, 70, 168, 107);
  paintRect(d, w, h, 147, 77, 161, 100, 255); // O counter
  paintRect(d, w, h, 184, 70, 192, 77); // 'i' dot
  paintRect(d, w, h, 184, 83, 192, 107); // 'i' stem
  paintRect(d, w, h, 208, 87, 224, 93); // '-'
  paintRect(d, w, h, 240, 70, 268, 107);
  paintRect(d, w, h, 247, 76, 261, 86, 255); // B counter 1
  paintRect(d, w, h, 247, 92, 261, 101, 255); // B counter 2
  paintRect(d, w, h, 284, 70, 312, 107);
  paintRect(d, w, h, 291, 77, 305, 100, 255); // O counter

  // Bottom numeric phone row "080-080" (repeated digits 0 and 8 + hyphen)
  const xs = [110, 165, 220, 275, 320, 375, 430];
  for (let idx = 0; idx < xs.length; idx++) {
    const x = xs[idx];
    if (idx === 3) {
      paintRect(d, w, h, x, 206, x + 24, 214);
      continue;
    }
    if (idx === 1 || idx === 5) {
      paintRect(d, w, h, x, 180, x + 36, 240);
      paintRect(d, w, h, x + 9, 188, x + 27, 205, 255);
      paintRect(d, w, h, x + 9, 215, x + 27, 232, 255);
    } else {
      paintRect(d, w, h, x, 180, x + 36, 240);
      paintRect(d, w, h, x + 9, 189, x + 27, 231, 255);
    }
  }

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  assert.ok(res.regionalAnalysis?.typographyRegions);
  const typoRegs = res.regionalAnalysis!.typographyRegions!;
  assert.equal(typoRegs.length, 2, 'Expected 2 distinct text rows (subtitle + phone number)');
  assert.ok(
    res.regionalAnalysis!.regions.every((r) => r.specialist === 'TypographyEngine'),
    'Every component (including i-dot, hyphen, and repeated 0s) must stay inside TypographyEngine',
  );

  const subReg = typoRegs[0];
  assert.equal(subReg.styleClass, 'filled');
  assert.equal(subReg.glyphCount, 5, 'O + i (dot+stem grouped) + - + B + O = 5 glyphs');
  assert.equal(subReg.counterCount, 4, 'Subtitle must preserve all 4 counters');
  assert.ok(subReg.glyphs.some((g) => g.componentCount === 2), 'Detached i-dot + stem must group into 1 glyph');

  const phoneReg = typoRegs[1];
  assert.equal(phoneReg.styleClass, 'filled');
  assert.equal(phoneReg.glyphCount, 7, 'Phone row 080-080 has 7 logical glyph components');
  assert.equal(phoneReg.counterCount, 8, 'Four 0s (4) + two 8s (4) = 8 counters');
  assert.ok(phoneReg.repeatedGlyphClusters >= 2, 'Repeated 0 and 8 digit clusters must be identified');
  assert.ok(phoneReg.reusedExemplarCount >= 4, 'Repeated digits must reuse canonical glyph exemplars');
  assert.ok(
    res.document?.relationships?.some((r) => r.type === 'equal_geometry'),
    'Repeated glyphs must emit equal_geometry relationships',
  );
});

test('Typography Case 5: Multi-level nested counters (even-odd island inside counter) preserve exact Euler genus', () => {
  const w = 480;
  const h = 220;
  const d = mkWhiteCanvas(w, h);
  // Glyph 1: Double-counter 'B' (filled body 40..130, thick walls so filled)
  paintRect(d, w, h, 40, 40, 140, 180);
  paintRect(d, w, h, 65, 58, 115, 92, 255);
  paintRect(d, w, h, 65, 116, 115, 160, 255);

  // Glyph 2: Solid outer with large counter containing a small nested solid island inside it (depth 0 -> 1 -> 2)
  paintRect(d, w, h, 185, 40, 305, 180);
  paintRect(d, w, h, 208, 60, 282, 160, 255);
  paintRect(d, w, h, 228, 85, 262, 135, 16); // solid island inside counter!

  // Glyph 3: Solid 'T'
  paintRect(d, w, h, 340, 40, 440, 68);
  paintRect(d, w, h, 376, 40, 404, 180);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  assert.ok(res.regionalAnalysis?.typographyRegions?.length === 1);
  const tr = res.regionalAnalysis!.typographyRegions![0];
  assert.equal(tr.styleClass, 'filled');
  assert.equal(tr.glyphCount, 3);
  const nestedGlyph = tr.glyphs[1];
  assert.equal(nestedGlyph.outerCount, 1);
  assert.equal(nestedGlyph.counterCount, 1);
  assert.equal(nestedGlyph.subContourCount, 1, 'Depth-2 nested island inside counter must preserve subContourCount=1');
  assert.equal(nestedGlyph.eulerNumber, 1, 'Euler genus = outer(1) - counter(1) + island(1) = 1');
});

test('Typography Case 6: Single-line engraving lettering emits centerlines_score engraving paths without closed cut inflation', () => {
  const w = 520;
  const h = 240;
  const d = mkWhiteCanvas(w, h);
  // Enclosing rectangular plaque frame
  paintRect(d, w, h, 20, 20, 500, 220);
  paintRect(d, w, h, 32, 32, 488, 208, 255);

  // Thin 2.4px single-line engraving letters "TEN"
  paintLine(d, w, h, 100, 80, 160, 80, 1.2);
  paintLine(d, w, h, 130, 80, 130, 160, 1.2);
  paintLine(d, w, h, 210, 80, 210, 160, 1.2);
  paintLine(d, w, h, 210, 80, 265, 80, 1.2);
  paintLine(d, w, h, 210, 120, 255, 120, 1.2);
  paintLine(d, w, h, 210, 160, 265, 160, 1.2);
  paintLine(d, w, h, 315, 160, 315, 80, 1.2);
  paintLine(d, w, h, 315, 80, 375, 160, 1.2);
  paintLine(d, w, h, 375, 160, 375, 80, 1.2);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  assert.ok(res.regionalAnalysis?.typographyRegions?.length === 1);
  const tr = res.regionalAnalysis!.typographyRegions![0];
  assert.equal(tr.styleClass, 'single_line');
  assert.equal(tr.isSingleLine, true);
  assert.equal(res.outerCount, 1, 'Only the plaque frame belongs on outer_perimeter (no inflated letter boundaries)');
  assert.equal(res.holeCount, 1, 'Only the frame inner cutout belongs on inner_pockets');
  assert.ok(res.featureCount >= 3, `Single-line lettering must emit >= 3 centerlines_score strokes, got ${res.featureCount}`);
  const world = resolveWorldPrimitives(res.document!);
  const scoreEngrave = world.filter(
    (e) => e.layer === 'centerlines_score' && e.semantic?.cncSemantic === 'engraving',
  );
  assert.ok(scoreEngrave.length >= 3, 'Engraving typography paths must carry cncSemantic="engraving"');
});

test('Typography Case 7: Decorative curved lettering preserves smooth cubic Bezier flourishes & counters', () => {
  const w = 520;
  const h = 220;
  const d = mkWhiteCanvas(w, h);
  const paintRing = (cx: number, cy: number, rxOut: number, ryOut: number, rxIn: number, ryIn: number) => {
    for (let y = Math.floor(cy - ryOut - 2); y <= Math.ceil(cy + ryOut + 2); y++) {
      for (let x = Math.floor(cx - rxOut - 2); x <= Math.ceil(cx + rxOut + 2); x++) {
        const uOut = ((x - cx) / rxOut) ** 2 + ((y - cy) / ryOut) ** 2;
        const uIn = ((x - cx) / rxIn) ** 2 + ((y - cy) / ryIn) ** 2;
        if (uOut <= 1 && uIn >= 1) {
          const i = (y * w + x) * 4;
          d[i] = 16;
          d[i + 1] = 18;
          d[i + 2] = 22;
        }
      }
    }
  };
  // 4 calligraphic wavy oval-swash glyphs
  for (const cx of [100, 205, 310, 415]) {
    paintRing(cx, 110, 38, 56, 17, 30);
    // Decorative calligraphic tail swash
    paintLine(d, w, h, cx + 22, 148, cx + 44, 166, 4.2);
  }

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  assert.ok(res.regionalAnalysis?.typographyRegions?.length === 1);
  const tr = res.regionalAnalysis!.typographyRegions![0];
  assert.equal(tr.styleClass, 'decorative');
  assert.equal(tr.isDecorative, true);
  assert.equal(tr.glyphCount, 4);
  assert.equal(tr.counterCount, 4);
  assert.ok(res.bezierCount > 0, `Decorative curves must emit smooth Cubic Beziers, got ${res.bezierCount}`);
});

test('Typography Case 8: Angled baseline + touching characters + spacing estimation', () => {
  const w = 540;
  const h = 280;
  const d = mkWhiteCanvas(w, h);

  // 4 blocks along a ~10 deg rising/tilted baseline (with first two glyphs kissing via 1px anti-aliased bridge)
  // Pair 1 (touching at x=122..126)
  paintRect(d, w, h, 70, 90, 120, 160);
  paintRect(d, w, h, 86, 108, 104, 142, 255);
  paintRect(d, w, h, 118, 124, 134, 129); // narrow 5px touching bridge at mid-height
  paintRect(d, w, h, 132, 100, 182, 170);
  paintRect(d, w, h, 148, 118, 166, 152, 255);

  // Glyph 3 & 4 continuing along ~10 deg downward baseline slope
  paintRect(d, w, h, 235, 118, 285, 188);
  paintRect(d, w, h, 315, 132, 365, 202);
  paintRect(d, w, h, 331, 150, 349, 184, 255);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  assert.ok(res.regionalAnalysis?.typographyRegions?.length === 1);
  const tr = res.regionalAnalysis!.typographyRegions![0];
  assert.ok(tr.baselineAngleDeg >= 5 && tr.baselineAngleDeg <= 22, `Expected angled baseline ~10°, got ${tr.baselineAngleDeg}`);
  assert.ok(tr.glyphCount >= 4, `Physical touching glyph split must emit >= 4 separated glyphs, got ${tr.glyphCount}`);
  assert.ok(tr.counterCount >= 3, `Touching glyph split must preserve all >= 3 counters, got ${tr.counterCount}`);
  assert.ok(tr.estimatedCharCount >= 4, `Touching glyph split must detect >= 4 chars, got ${tr.estimatedCharCount}`);
  assert.ok(tr.letterSpacingMm > 0 && tr.wordSpacingMm >= tr.letterSpacingMm);
});

test('Typography Case 9: Mixed organic ornament + text preserves both regions without interference', () => {
  const w = 560;
  const h = 300;
  const d = mkWhiteCanvas(w, h);
  paintOrganicLeaf(d, w, h, 145, 150, 82, 38, -0.35);

  // Crisp filled "CNC" row on right
  paintRect(d, w, h, 265, 110, 315, 125);
  paintRect(d, w, h, 265, 110, 280, 180);
  paintRect(d, w, h, 265, 165, 315, 180);
  paintRect(d, w, h, 340, 110, 395, 180);
  paintRect(d, w, h, 355, 125, 380, 165, 255);
  paintRect(d, w, h, 420, 110, 470, 125);
  paintRect(d, w, h, 420, 110, 435, 180);
  paintRect(d, w, h, 420, 165, 470, 180);

  const res = vectorizeCncRaster({ width: w, height: h, data: d }, 500, 'auto');
  const types = new Set(res.regionalAnalysis?.regions.map((r) => r.regionType));
  assert.ok(types.has('organic_contour'));
  assert.ok(types.has('typography'));
  assert.equal(res.regionalAnalysis?.typographyRegions?.length, 1);
  assert.equal(res.regionalAnalysis!.typographyRegions![0].glyphCount, 3);
  assert.equal(res.featureCount, 0);
});

test('Typography Case 10: Screenshot-style composite framed plaque (signage-typography-plaque at 500mm) exports valid DXF and CAM toolpaths', () => {
  const fixture = SAMPLE_FIXTURES.find((f) => f.id === 'signage-typography-plaque')!;
  assert.ok(fixture);

  const res = vectorizeCncRaster(fixture.buildBuffer(), 500, 'auto');
  assert.equal(res.widthMm, 500);
  assert.ok(res.regionalAnalysis);
  assert.equal(res.regionalAnalysis.usedMixedPipeline, true);

  const regions = res.regionalAnalysis.regions;
  assert.equal(regions.filter((r) => r.regionType === 'frame_border').length, 1, 'Expected 1 plaque border frame');
  assert.equal(regions.filter((r) => r.specialist === 'TypographyEngine').length, 3, 'Expected all 3 text lines routed cleanly to TypographyEngine');
  assert.equal(regions.filter((r) => r.specialist === 'PatternEngine').length, 0, 'Repeated digits/letters inside text rows must not be hijacked by PatternEngine');

  const typoRegs = res.regionalAnalysis.typographyRegions!;
  assert.equal(typoRegs.length, 3);
  assert.equal(typoRegs[0].styleClass, 'outlined');
  assert.equal(typoRegs[0].counterCount, 4, 'Large outlined title DO8 must preserve all 4 counters');
  assert.equal(typoRegs[1].styleClass, 'filled');
  assert.equal(typoRegs[1].glyphCount, 5, 'Small subtitle Oi-BO must preserve all 5 glyphs');
  assert.equal(typoRegs[2].styleClass, 'filled');
  assert.equal(typoRegs[2].glyphCount, 7, 'Phone digits 080-080 must preserve all 7 glyph groups');
  assert.ok(typoRegs[2].reusedExemplarCount >= 4, 'Phone digits must reuse exemplars across repeated 0s and 8s');

  const glyphs = res.document!.entities.filter((e): e is GlyphEntity => e.kind === 'glyph');
  assert.equal(glyphs.length, 15, '3 title + 5 subtitle + 7 phone glyphs = 15 GlyphEntities');

  // Verify DXF and CAM toolpath ordering cleanly handles all layers
  const dxf = exportVectorDocumentToDxf(res.document!);
  assert.match(dxf, /OUTER_CUT/);
  assert.match(dxf, /INNER_POCKET/);

  const cam = planSheetCamToolpath(res.document!, { thicknessMm: 2, kerfMm: 0.2 });
  assert.ok(cam.pierceCount >= 30);
  const innerIdx = cam.operations.findIndex((o) => o.layer === 'inner_pockets');
  const outerIdx = cam.operations.findIndex((o) => o.layer === 'outer_perimeter');
  assert.ok(innerIdx >= 0 && outerIdx > innerIdx, 'CAM toolpath must cut inner counters/pockets before outer glyphs and plaque border');

  assert.equal(res.outerCount, 16, '1 frame + 15 glyphs = 16 outer_perimeter entities');
  assert.equal(res.holeCount, 17, '1 frame inner + 16 glyph counters = 17 inner_pockets entities');
  assert.ok(res.dualView && res.dualView.centerlineSvg.includes('<svg') && res.dualView.contourSvg.includes('<svg'));
});

test('Typography Case 11: 3DCenter geometric CAD typography, non-forced font fidelity IoU, and Before/After legacy comparison', () => {
  // 1. 3DCenter geometric CAD typography must classify as filled with zero Cubic Beziers and clean circular arcs
  const logo3d = SAMPLE_FIXTURES.find((f) => f.id === '3dcenter-logo')!;
  const logoRes = vectorizeCncRaster(logo3d.buildBuffer(), 120, 'auto');
  assert.ok(logoRes.regionalAnalysis?.typographyRegions?.length);
  const logoTypo = logoRes.regionalAnalysis!.typographyRegions![0];
  assert.equal(logoTypo.styleClass, 'filled');
  assert.equal(logoRes.bezierCount, 0, `Expected 0 Beziers on 3DCenter CAD logo, got ${logoRes.bezierCount}`);
  assert.ok(logoRes.arcCount >= 4, `Expected crisp circular arcs on 3DCenter logo, got ${logoRes.arcCount}`);

  // 2. Decorative / custom glyphs never force font substitution and report high raster fidelity IoU
  const w = 380;
  const h = 180;
  const deco = mkWhiteCanvas(w, h);
  for (const cx of [90, 190, 290]) {
    for (let y = 35; y <= 145; y++) {
      for (let x = cx - 40; x <= cx + 40; x++) {
        const uOut = ((x - cx) / 36) ** 2 + ((y - 90) / 50) ** 2;
        const uIn = ((x - cx) / 16) ** 2 + ((y - 90) / 28) ** 2;
        if (uOut <= 1 && uIn >= 1) {
          const idx = (y * w + x) * 4;
          deco[idx] = 18;
          deco[idx + 1] = 20;
          deco[idx + 2] = 24;
        }
      }
    }
    paintLine(deco, w, h, cx + 18, 126, cx + 38, 146, 3.8);
  }
  const decoRes = vectorizeCncRaster({ width: w, height: h, data: deco }, 400, 'auto');
  const decoTypo = decoRes.regionalAnalysis?.typographyRegions?.[0];
  assert.ok(decoTypo);
  assert.equal(decoTypo.styleClass, 'decorative');
  assert.equal(decoTypo.fontMatchEvaluation?.accepted, false, 'Custom/decorative typography must never force font substitution');
  assert.ok((decoTypo.rasterFidelityIoU ?? 0) >= 0.85, `Expected high raster fidelity IoU, got ${decoTypo.rasterFidelityIoU}`);
  assert.ok(decoTypo.glyphs.every((g) => g.geometrySource === 'raster_topology' || g.geometrySource === 'exemplar_reuse'));

  // 3. Direct Before (legacy regionalAnalysis: false) vs After (TypographyEngine) regression comparison
  const plaque = SAMPLE_FIXTURES.find((f) => f.id === 'signage-typography-plaque')!;
  const beforePlaque = vectorizeCncRaster(plaque.buildBuffer(), 500, 'auto', undefined, { regionalAnalysis: false });
  const afterPlaque = vectorizeCncRaster(plaque.buildBuffer(), 500, 'auto', undefined, { regionalAnalysis: true });
  assert.ok(
    beforePlaque.holeCount > afterPlaque.holeCount,
    `Legacy path merges enclosed text into pockets (${beforePlaque.holeCount}) whereas TypographyEngine resolves cleanly (${afterPlaque.holeCount})`,
  );
  assert.equal(beforePlaque.regionalAnalysis, undefined);
  assert.equal(afterPlaque.outerCount, 16);
  assert.equal(afterPlaque.holeCount, 17);
});

