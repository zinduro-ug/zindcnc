import assert from 'node:assert/strict';
import test from 'node:test';
import { detectPeriodicGrid } from './cadGeometry.ts';
import { findSubpixelContours } from './colorQuantizer.ts';
import { RasterBuffer } from './types.ts';
import { vectorizeCncRaster } from './vectorizer.ts';

function build180StarsRaster(width = 1800, height = 1200): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 18; c++) {
      const cx = 80 + c * 96;
      const cy = 80 + r * 108;
      for (let y = cy - 28; y <= cy + 28; y++) {
        for (let x = cx - 28; x <= cx + 28; x++) {
          const dx = x - cx;
          const dy = y - cy;
          const ang = Math.atan2(dy, dx);
          const rad = Math.hypot(dx, dy);
          const maxR = 24 + 8 * Math.cos(5 * ang);
          if (rad <= maxR) {
            const i = (y * width + x) * 4;
            data[i] = 15;
            data[i + 1] = 15;
            data[i + 2] = 15;
            data[i + 3] = 255;
          }
        }
      }
    }
  }
  return { width, height, data };
}

test('detectPeriodicGrid detects large grid quickly and hits WeakMap memoization', () => {
  const width = 1800;
  const height = 1200;
  const mask = new Uint8Array(width * height);
  for (let r = 0; r < 10; r++) {
    for (let c = 0; c < 15; c++) {
      const x0 = 60 + c * 112;
      const y0 = 60 + r * 108;
      for (let y = y0; y < y0 + 56; y++) {
        for (let x = x0; x < x0 + 64; x++) {
          mask[y * width + x] = 1;
        }
      }
    }
  }

  const t0 = performance.now();
  const grid1 = detectPeriodicGrid(mask, width, height, 400 / width);
  const firstMs = performance.now() - t0;

  assert.ok(grid1, 'Expected periodic grid detection to succeed');
  assert.ok(grid1.cols >= 12 && grid1.rows >= 8);
  assert.ok(firstMs < 1500, `Expected first detectPeriodicGrid < 1500ms, got ${firstMs.toFixed(1)}ms`);

  const t1 = performance.now();
  const grid2 = detectPeriodicGrid(mask, width, height, 400 / width);
  const cachedMs = performance.now() - t1;
  assert.deepEqual(grid2, grid1);
  assert.ok(cachedMs < 25, `Expected cached detectPeriodicGrid < 25ms, got ${cachedMs.toFixed(2)}ms`);
});

test('180-stars 1800x1200 full vectorization completes rapidly and cachedPreprocessed preserves parity', () => {
  const raster = build180StarsRaster(1800, 1200);
  const snapshotBefore = new Uint8ClampedArray(raster.data);

  const t0 = performance.now();
  const resUncached = vectorizeCncRaster(raster, 400, 'auto');
  const uncachedMs = performance.now() - t0;

  // Non-mutating invariant
  assert.deepEqual(raster.data, snapshotBefore);
  assert.equal(resUncached.outerCount, 180);
  assert.ok(
    (resUncached.regionalAnalysis?.patternGroups?.length ?? 0) >= 1,
    'Expected pattern group detection on 180-star array',
  );
  assert.ok(uncachedMs < 20000, `Expected 180-stars < 20000ms even under parallel load, got ${uncachedMs.toFixed(1)}ms`);

  const t1 = performance.now();
  const resCached = vectorizeCncRaster(raster, 400, 'auto', resUncached.preprocessed);
  const cachedMs = performance.now() - t1;

  assert.equal(resCached.resolvedMode, resUncached.resolvedMode);
  assert.equal(resCached.outerCount, resUncached.outerCount);
  assert.equal(resCached.holeCount, resUncached.holeCount);
  assert.equal(resCached.featureCount, resUncached.featureCount);
  assert.ok(cachedMs <= uncachedMs + 250);
});

test('findSubpixelContours WeakMap cache avoids mutating returned array reference', () => {
  const w = 120;
  const h = 120;
  const field = new Float32Array(w * h);
  for (let y = 25; y < 95; y++) {
    for (let x = 25; x < 95; x++) {
      field[y * w + x] = 255;
    }
  }
  const c1 = findSubpixelContours(field, w, h, 128, 0);
  assert.equal(c1.length, 1);
  c1.pop();
  const c2 = findSubpixelContours(field, w, h, 128, 0);
  assert.equal(c2.length, 1, 'Mutating returned contour array must not corrupt cache');
});
