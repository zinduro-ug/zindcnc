import assert from 'node:assert/strict';
import test from 'node:test';
import { runPreCleanupPipeline } from './preCleanup';
import { RasterBuffer } from './types';

function makeCheckerboardLineArt(width = 96, height = 96, withGap = false): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const isGreyTile = ((Math.floor(x / 8) + Math.floor(y / 8)) & 1) === 1;
      const bg = isGreyTile ? 204 : 255;
      data[idx] = bg;
      data[idx + 1] = bg;
      data[idx + 2] = bg;
      data[idx + 3] = 255;
    }
  }

  // Draw crisp 2px dark frame at [20..76] x [20..76]
  for (let y = 20; y <= 76; y++) {
    for (let x = 20; x <= 76; x++) {
      const onBorder = x <= 21 || x >= 75 || y <= 21 || y >= 75;
      if (!onBorder) continue;
      if (withGap && y <= 21 && (x === 48 || x === 49)) continue;
      const idx = (y * width + x) * 4;
      data[idx] = 10;
      data[idx + 1] = 10;
      data[idx + 2] = 10;
    }
  }
  return { width, height, data };
}

test('Pre-Cleanup strips fake-transparency checkerboard to pure white without mutating input or erasing thin strokes', () => {
  const raw = makeCheckerboardLineArt(96, 96, false);
  const snapshotBefore = new Uint8ClampedArray(raw.data);

  const out = runPreCleanupPipeline(raw, {
    removeCheckerboard: true,
    checkerboardSensitivity: 55,
    enhanceContrast: true,
    contrastStrength: 60,
    gapHeal: false,
  });

  // Never mutates source raster
  assert.deepEqual(raw.data, snapshotBefore);
  assert.equal(out.stats.checkerboardDetected, true);
  assert.ok(out.stats.checkerboardPixelsCleaned > 500);

  // Exterior checkerboard tile (4,4 and 12,4) and interior hole checkerboard tile (44,44) are pure white
  const checkWhite = (x: number, y: number) => {
    const i = (y * 96 + x) * 4;
    assert.equal(out.cleaned.data[i], 255);
    assert.equal(out.cleaned.data[i + 1], 255);
    assert.equal(out.cleaned.data[i + 2], 255);
  };
  checkWhite(4, 4);
  checkWhite(12, 4);
  checkWhite(44, 44);
  checkWhite(52, 44);

  // Dark frame strokes stay dark and intact (never hollowed or erased)
  const strokeIdx = (20 * 96 + 40) * 4;
  assert.ok(out.cleaned.data[strokeIdx] < 35);
});

test('Pre-Cleanup Gap Heal bridges 2px breaks only when explicitly enabled', () => {
  const gapped = makeCheckerboardLineArt(96, 96, true);

  const noHeal = runPreCleanupPipeline(gapped, {
    removeCheckerboard: true,
    checkerboardSensitivity: 55,
    enhanceContrast: true,
    contrastStrength: 60,
    gapHeal: false,
  });
  assert.equal(noHeal.stats.gapsHealedCount, 0);
  assert.equal(noHeal.cleaned.data[(20 * 96 + 48) * 4], 255);

  const healed = runPreCleanupPipeline(gapped, {
    removeCheckerboard: true,
    checkerboardSensitivity: 55,
    enhanceContrast: true,
    contrastStrength: 60,
    gapHeal: true,
  });
  assert.ok(healed.stats.gapsHealedCount >= 2);
  assert.ok(healed.cleaned.data[(20 * 96 + 48) * 4] < 40);
  assert.ok(healed.cleaned.data[(20 * 96 + 49) * 4] < 40);
});
