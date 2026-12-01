import assert from 'node:assert/strict';
import test from 'node:test';
import { preprocessForCnc } from './preprocessor';
import {
  buildGlobalAnalysisProxy,
  computeSourceQualityDiagnostic,
  extractImageFileMetadata,
} from './sourcePipeline';
import { extractAnchorNodesFromPathD } from './svgPostprocess';
import { parseCncSvgGeometry } from './tiledVectorizer';
import { RasterBuffer } from './types';
import { vectorizeCncRaster } from './vectorizer';

function createWhiteRaster(w: number, h: number): RasterBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  data.fill(255);
  return { width: w, height: h, data };
}

function fillRect(
  buf: RasterBuffer,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  gray = 10,
) {
  const rx0 = Math.max(0, Math.floor(x0));
  const ry0 = Math.max(0, Math.floor(y0));
  const rx1 = Math.min(buf.width - 1, Math.ceil(x1));
  const ry1 = Math.min(buf.height - 1, Math.ceil(y1));
  for (let y = ry0; y <= ry1; y++) {
    const row = y * buf.width;
    for (let x = rx0; x <= rx1; x++) {
      const p = (row + x) * 4;
      buf.data[p] = gray;
      buf.data[p + 1] = gray;
      buf.data[p + 2] = gray;
      buf.data[p + 3] = 255;
    }
  }
}

function fillCircle(
  buf: RasterBuffer,
  cx: number,
  cy: number,
  r: number,
  gray = 10,
  softAa = false,
) {
  const x0 = Math.max(0, Math.floor(cx - r - 2));
  const y0 = Math.max(0, Math.floor(cy - r - 2));
  const x1 = Math.min(buf.width - 1, Math.ceil(cx + r + 2));
  const y1 = Math.min(buf.height - 1, Math.ceil(cy + r + 2));
  for (let y = y0; y <= y1; y++) {
    const row = y * buf.width;
    for (let x = x0; x <= x1; x++) {
      const d = Math.hypot(x - cx, y - cy);
      if (softAa) {
        if (d <= r + 0.75) {
          const cov = Math.max(0, Math.min(1, r + 0.5 - d));
          const p = (row + x) * 4;
          const bg = buf.data[p];
          const v = Math.round(bg * (1 - cov) + gray * cov);
          buf.data[p] = v;
          buf.data[p + 1] = v;
          buf.data[p + 2] = v;
          buf.data[p + 3] = 255;
        }
      } else if (d <= r) {
        const p = (row + x) * 4;
        buf.data[p] = gray;
        buf.data[p + 1] = gray;
        buf.data[p + 2] = gray;
        buf.data[p + 3] = 255;
      }
    }
  }
}

function fillDiamond(
  buf: RasterBuffer,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  gray = 255,
) {
  const x0 = Math.max(0, Math.floor(cx - rx - 1));
  const y0 = Math.max(0, Math.floor(cy - ry - 1));
  const x1 = Math.min(buf.width - 1, Math.ceil(cx + rx + 1));
  const y1 = Math.min(buf.height - 1, Math.ceil(cy + ry + 1));
  for (let y = y0; y <= y1; y++) {
    const row = y * buf.width;
    for (let x = x0; x <= x1; x++) {
      if (Math.abs(x - cx) / rx + Math.abs(y - cy) / ry <= 1) {
        const p = (row + x) * 4;
        buf.data[p] = gray;
        buf.data[p + 1] = gray;
        buf.data[p + 2] = gray;
        buf.data[p + 3] = 255;
      }
    }
  }
}

/**
 * Shared parameterized solid plate design used across 1x / 2x / 4x fidelity tests:
 * Solid outer rounded/chamfered plate with 4 corner mounting holes and 2 central cutout pockets.
 */
function buildScaleTestPlate(scale: number): RasterBuffer {
  const w = Math.round(960 * scale);
  const h = Math.round(720 * scale);
  const buf = createWhiteRaster(w, h);

  // Outer solid bracket body spanning 80% of canvas
  fillRect(buf, 96 * scale, 72 * scale, 864 * scale, 648 * scale, 12);

  // 4 corner mounting bores (white holes inside dark metal)
  const holeR = 24 * scale;
  fillCircle(buf, 168 * scale, 144 * scale, holeR, 255);
  fillCircle(buf, 792 * scale, 144 * scale, holeR, 255);
  fillCircle(buf, 168 * scale, 576 * scale, holeR, 255);
  fillCircle(buf, 792 * scale, 576 * scale, holeR, 255);

  // 2 interior rectangular pockets separated by a clean structural bridge
  fillRect(buf, 270 * scale, 220 * scale, 450 * scale, 500 * scale, 255);
  fillRect(buf, 510 * scale, 220 * scale, 690 * scale, 500 * scale, 255);

  return buf;
}

function countTotalNodes(svg: string): number {
  const geom = parseCncSvgGeometry(svg);
  let count = geom.outerCircles.length + geom.pocketCircles.length;
  for (const p of [...geom.outerPaths, ...geom.pocketPaths, ...geom.centerlinePaths]) {
    count += extractAnchorNodesFromPathD(p.d, 0.04).length;
  }
  return count;
}

test('Container metadata parser extracts PNG IHDR/pHYs DPI and JPEG JFIF DPI accurately', () => {
  // Minimal PNG header + IHDR (1200x800 RGB) + pHYs (300 DPI = 11811 px/m) + IEND
  const pngBytes = new Uint8Array(8 + 25 + 21 + 12);
  pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(pngBytes.buffer);
  // IHDR
  dv.setUint32(8, 13, false);
  pngBytes.set([73, 72, 68, 82], 12);
  dv.setUint32(16, 1200, false);
  dv.setUint32(20, 800, false);
  pngBytes[24] = 8; // bitDepth
  pngBytes[25] = 2; // RGB
  // pHYs
  dv.setUint32(33, 9, false);
  pngBytes.set([112, 72, 89, 115], 37);
  dv.setUint32(41, 11811, false);
  dv.setUint32(45, 11811, false);
  pngBytes[49] = 1; // meters
  // IEND
  dv.setUint32(54, 0, false);
  pngBytes.set([73, 69, 78, 68], 58);

  const pngMeta = extractImageFileMetadata(pngBytes, 'bracket.png', 'image/png');
  assert.equal(pngMeta.originalWidth, 1200);
  assert.equal(pngMeta.originalHeight, 800);
  assert.equal(pngMeta.pixelFormat, 'rgb8');
  assert.equal(pngMeta.dpiX, 300);
  assert.equal(pngMeta.dpiY, 300);

  // Minimal JPEG SOI + APP0 (600 DPI)
  const jpgBytes = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00,
    0x01, 0x02,
    0x01, // DPI units
    0x02, 0x58, // 600
    0x02, 0x58, // 600
    0x00, 0x00,
    0xff, 0xd9,
  ]);
  const jpgMeta = extractImageFileMetadata(jpgBytes, 'cad.jpg', 'image/jpeg');
  assert.equal(jpgMeta.dpiX, 600);
  assert.equal(jpgMeta.dpiY, 600);
});

test('Requirement 4 & 7: Crisp source images receive ZERO unconditional sharpening & immutable preservation', () => {
  const plate = buildScaleTestPlate(1); // 960x720 crisp binary
  const snapshot = new Uint8ClampedArray(plate.data);

  const pre = preprocessForCnc(plate);
  assert.equal(pre.width, 960, '960px input must run at 1:1 native resolution without resizing');
  assert.equal(pre.height, 720);
  assert.equal(pre.upscaleFactor, 1);
  assert.equal(pre.sharpeningApplied, false, 'Must not apply unconditional unsharp mask');
  assert.equal(pre.sharpeningAmount, 0);
  assert.ok(pre.sourceDiagnostic, 'Preprocessed output must carry sourceDiagnostic');
  assert.ok(pre.sourceDiagnostic.estimatedEdgeSharpness >= 0.85);
  assert.ok(pre.sourceDiagnostic.fgBgContrast >= 0.85);
  assert.equal(pre.sourceDiagnostic.resamplingUsed, false);
  assert.equal(pre.sourceDiagnostic.enhancementApplied.sharpening, false);

  // Verify input raster remained strictly immutable
  assert.deepEqual(plate.data, snapshot, 'Original uploaded RasterBuffer must never be mutated');

  // Verify global analysis proxy bounds very large inputs without modifying source
  const large = createWhiteRaster(3600, 2400);
  fillRect(large, 300, 300, 3300, 2100, 10);
  const proxy = buildGlobalAnalysisProxy(large, 1024);
  assert.ok(Math.max(proxy.raster.width, proxy.raster.height) <= 1024);
  assert.equal(large.width, 3600);

  // Verify adaptive sharpening ONLY engages when image is genuinely blurry and sharpenMode='auto'
  const blurry = createWhiteRaster(1000, 800);
  for (let y = 100; y <= 700; y++) {
    for (let x = 100; x <= 900; x++) {
      // Soft 18-px linear blur ramp border
      const dx = Math.min(x - 100, 900 - x);
      const dy = Math.min(y - 100, 700 - y);
      const distIn = Math.min(dx, dy);
      const lum = Math.max(20, Math.min(255, Math.round(255 - (distIn / 18) * 235)));
      const p = (y * 1000 + x) * 4;
      blurry.data[p] = lum;
      blurry.data[p + 1] = lum;
      blurry.data[p + 2] = lum;
    }
  }
  const blurryOff = preprocessForCnc(blurry, { sharpenMode: 'off' });
  const blurryAuto = preprocessForCnc(blurry, { sharpenMode: 'auto' });
  assert.equal(blurryOff.sharpeningApplied, false);
  assert.ok((blurryAuto.sourceDiagnostic?.estimatedEdgeSharpness ?? 1) < 0.45);
  assert.equal(blurryAuto.sharpeningApplied, true);
  assert.ok((blurryAuto.sharpeningAmount ?? 0) > 0.1);
});

test('Regression Cases 1–4: Low-res, High-res (>2600px tiled), 1x, 2x, and 4x resolution fidelity & invariance', () => {
  // Case 1: Clean low-resolution design (320x240)
  const lowRes = buildScaleTestPlate(1 / 3); // 320x240
  const resLow = vectorizeCncRaster(lowRes, 120, 'polygonal_fretwork');
  assert.equal(resLow.originalWidth, 320);
  assert.equal(resLow.widthMm, 120);
  assert.equal(resLow.outerCount, 1);
  assert.equal(resLow.holeCount, 6);
  assert.equal(resLow.sourceDiagnostic?.resamplingUsed, true);

  // Case 3 (1x: 960x720) & Case 3b (2x: 1920x1440)
  const res1x = vectorizeCncRaster(buildScaleTestPlate(1), 120, 'polygonal_fretwork');
  const res2x = vectorizeCncRaster(buildScaleTestPlate(2), 120, 'polygonal_fretwork');

  assert.equal(res1x.originalWidth, 960);
  assert.equal(res1x.pixelWidth, 960);
  assert.equal(res1x.upscaleFactor, 1);
  assert.equal(res1x.outerCount, 1);
  assert.equal(res1x.holeCount, 6);

  assert.equal(res2x.originalWidth, 1920);
  assert.equal(res2x.pixelWidth, 1920);
  assert.equal(res2x.upscaleFactor, 1, '1920px image must NOT be resampled');
  assert.equal(res2x.outerCount, 1);
  assert.equal(res2x.holeCount, 6);

  // Case 2 & 4: Clean high-res (>2600px old cap) & 4x resolution (3840x2880 via overlapping tiles)
  const plate4x = buildScaleTestPlate(4); // 3840x2880 (> 2800 maxDirectPx triggers tiled native!)
  const res4x = vectorizeCncRaster(plate4x, 120, 'polygonal_fretwork', undefined, {
    tileSizePx: 1400,
    tileOverlapPx: 220,
  });

  assert.equal(res4x.originalWidth, 3840);
  assert.equal(res4x.originalHeight, 2880);
  assert.equal(res4x.pixelWidth, 3840, 'High-res 4x input must preserve native pixel grid');
  assert.equal(res4x.upscaleFactor, 1);
  assert.equal(res4x.widthMm, 120);
  assert.equal(res4x.heightMm, 90);
  assert.equal(res4x.tilingSummary?.used, true, 'Expected overlapping native tiling above 2800px');
  assert.ok((res4x.tilingSummary?.activeTileCount ?? 0) >= 4);
  assert.equal(res4x.outerCount, 1, 'Spanning outer frame must stitch without artificial tile-cut splits');
  assert.equal(res4x.holeCount, 6, 'All 6 interior pockets & corner bores must survive tiling without duplicates');

  // Compare circle centers & radii between 1x, 2x, and 4x tiled
  const geom1x = parseCncSvgGeometry(res1x.svg);
  const geom2x = parseCncSvgGeometry(res2x.svg);
  const geom4x = parseCncSvgGeometry(res4x.svg);
  assert.equal(geom1x.pocketCircles.length, 4);
  assert.equal(geom2x.pocketCircles.length, 4);
  assert.equal(geom4x.pocketCircles.length, 4);

  const sortCircles = (cs: typeof geom1x.pocketCircles) =>
    [...cs].sort((a, b) => a.cx + a.cy * 10 - (b.cx + b.cy * 10));
  const c1 = sortCircles(geom1x.pocketCircles);
  const c4 = sortCircles(geom4x.pocketCircles);
  let maxRadiusDiffMm = 0;
  for (let i = 0; i < 4; i++) {
    maxRadiusDiffMm = Math.max(maxRadiusDiffMm, Math.abs(c1[i].r - c4[i].r));
    assert.ok(Math.hypot(c1[i].cx - c4[i].cx, c1[i].cy - c4[i].cy) < 0.5);
  }
  assert.ok(maxRadiusDiffMm < 0.25, `Circle radius drift 1x vs 4x too high: ${maxRadiusDiffMm}mm`);
  console.log(
    `[Fidelity 1x/2x/4x] 1x nodes=${countTotalNodes(res1x.svg)}, 2x nodes=${countTotalNodes(res2x.svg)}, 4x(tiled) nodes=${countTotalNodes(res4x.svg)}, maxRadiusDiff=${maxRadiusDiffMm.toFixed(4)}mm`,
  );
});

test('Regression Cases 5 & 6: Small holes & narrow bridges remain intact at native resolution without sharpening distortion', () => {
  // Case 5: Small holes inside 1400x900 plate (120mm wide => 11.67 px/mm)
  // Include 4 corner small holes (r=7px => Ø1.2mm) and 4 micro fastener holes (r=5px => Ø0.86mm)
  const smallHolePlate = createWhiteRaster(1400, 900);
  fillRect(smallHolePlate, 100, 80, 1300, 820, 10);
  const smallHoles = [
    { x: 200, y: 180, r: 9 },
    { x: 1200, y: 180, r: 9 },
    { x: 200, y: 720, r: 9 },
    { x: 1200, y: 720, r: 9 },
    { x: 500, y: 450, r: 6 },
    { x: 700, y: 450, r: 6 },
    { x: 900, y: 450, r: 6 },
  ];
  for (const h of smallHoles) {
    fillCircle(smallHolePlate, h.x, h.y, h.r, 255, true);
  }

  const resHoles = vectorizeCncRaster(smallHolePlate, 120, 'polygonal_fretwork', undefined, {
    minHoleMm: 0.7,
    minAreaPx2: 18,
  });
  assert.equal(resHoles.upscaleFactor, 1);
  assert.equal(resHoles.outerCount, 1);
  assert.equal(resHoles.holeCount, smallHoles.length, 'All 7 small/micro holes must be extracted cleanly');
  assert.ok(resHoles.circleCount >= smallHoles.length);

  // Case 6: Narrow bridge separating two rectangular pockets inside 1600x900 sheet
  // Gap width between pockets = 6 px (~0.45mm at 120mm wide, ~1.5mm at 400mm wide)
  const bridgePlate = createWhiteRaster(1600, 900);
  fillRect(bridgePlate, 120, 100, 1480, 800, 10);
  fillRect(bridgePlate, 260, 220, 796, 680, 255); // left pocket
  fillRect(bridgePlate, 804, 220, 1340, 680, 255); // right pocket -> 8px narrow web bridge!
  const resBridge = vectorizeCncRaster(bridgePlate, 160, 'polygonal_fretwork');
  assert.equal(resBridge.upscaleFactor, 1);
  assert.equal(resBridge.outerCount, 1);
  assert.equal(resBridge.holeCount, 2, 'Twin pockets separated by 8px narrow bridge must NOT merge');
  assert.ok((resBridge.sourceDiagnostic?.estimatedStrokeWidthRangePx.min ?? 999) <= 10);
});

test('Regression Cases 7 & 8: Typography-heavy design & intricate ornamental fretwork retain full topology & clean node parity', () => {
  // Case 7: Crisp hollow/outlined CAD typography ("E", "H", "O", "A" across 1500x600 sheet)
  const typo = createWhiteRaster(1500, 600);
  const sw = 12; // stroke width in px
  // Block outlined "H"
  fillRect(typo, 120, 120, 280, 480, 12);
  fillRect(typo, 120 + sw, 120 + sw, 190 - sw, 280 - sw, 255);
  // Let's draw clean stroked outlines directly: E, H, O, L
  const drawStrokeRect = (x0: number, y0: number, x1: number, y1: number) => {
    fillRect(typo, x0, y0, x1, y1, 12);
    fillRect(typo, x0 + sw, y0 + sw, x1 - sw, y1 - sw, 255);
  };
  typo.data.fill(255);
  // Outlined "O" with outer + inner counter
  drawStrokeRect(120, 120, 320, 480);
  drawStrokeRect(175, 180, 265, 420);
  // Outlined "L"
  fillRect(typo, 400, 120, 400 + sw, 480, 12);
  fillRect(typo, 400, 480 - sw, 560, 480, 12);
  // Outlined "H"
  fillRect(typo, 640, 120, 640 + sw, 480, 12);
  fillRect(typo, 780, 120, 780 + sw, 480, 12);
  fillRect(typo, 640, 294, 780 + sw, 306, 12);
  // Small dimension label bars / crisp rectangles simulating CAD notes
  for (let i = 0; i < 6; i++) {
    fillRect(typo, 920 + i * 75, 220, 965 + i * 75, 340, 12);
    fillRect(typo, 920 + i * 75 + 8, 228, 965 + i * 75 - 8, 332, 255);
  }

  const resTypo = vectorizeCncRaster(typo, 150, 'cad_centerline');
  assert.equal(resTypo.upscaleFactor, 1);
  assert.equal(resTypo.sourceDiagnostic?.enhancementApplied.sharpening, false);
  assert.equal(resTypo.bezierCount, 0);
  assert.ok(resTypo.outerCount + resTypo.featureCount >= 7, 'CAD centerline glyphs preserved cleanly');

  const resTypoContour = vectorizeCncRaster(typo, 150, 'polygonal_fretwork');
  assert.equal(resTypoContour.upscaleFactor, 1);
  assert.equal(
    resTypoContour.outerCount + resTypoContour.holeCount,
    10,
    'All typography glyphs (O+counter, L, H, and 6 small hollow boxes) preserved cleanly',
  );

  // Case 8: Intricate ornamental multi-pocket geometric lattice (1800x1200)
  const orn = createWhiteRaster(1800, 1200);
  fillRect(orn, 80, 80, 1720, 1120, 10);
  const cols = 4;
  const rows = 3;
  const cellW = 1480 / cols;
  const cellH = 920 / rows;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cx = 160 + (c + 0.5) * cellW;
      const cy = 140 + (r + 0.5) * cellH;
      fillDiamond(orn, cx, cy, cellW * 0.36, cellH * 0.36, 255);
    }
  }
  const resOrn = vectorizeCncRaster(orn, 200, 'polygonal_fretwork');
  assert.equal(resOrn.upscaleFactor, 1);
  assert.equal(resOrn.outerCount, 1);
  assert.equal(resOrn.holeCount, cols * rows, `All ${cols * rows} ornamental diamond pockets extracted cleanly`);
  const diag = computeSourceQualityDiagnostic(orn);
  assert.ok(diag.effectiveDesignResolution.width >= 1600);
  console.log(
    `[Fidelity Orn/Typo] Typo outers+features=${resTypo.outerCount + resTypo.featureCount}, Ornamental pockets=${resOrn.holeCount}, nodes=${countTotalNodes(resOrn.svg)}`,
  );
});
