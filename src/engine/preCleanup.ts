import { RasterBuffer } from './types';

export interface PreCleanupOptions {
  removeCheckerboard: boolean;
  checkerboardSensitivity: number; // 0..100
  enhanceContrast: boolean;
  contrastStrength: number; // 0..100
  gapHeal: boolean;
}

export interface PreCleanupStats {
  checkerboardDetected: boolean;
  checkerboardGreyLevel: number | null;
  checkerboardPixelsCleaned: number;
  backgroundPixelsCleaned: number;
  gapsHealedCount: number;
  elapsedMs: number;
}

export interface PreCleanupResult {
  cleaned: RasterBuffer;
  stats: PreCleanupStats;
}

export const DEFAULT_PRE_CLEANUP_OPTIONS: PreCleanupOptions = {
  removeCheckerboard: true,
  checkerboardSensitivity: 55,
  enhanceContrast: true,
  contrastStrength: 60,
  gapHeal: false,
};

function lumAt(data: Uint8ClampedArray, idx: number): number {
  return 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
}

function satAt(data: Uint8ClampedArray, idx: number): number {
  const r = data[idx];
  const g = data[idx + 1];
  const b = data[idx + 2];
  return Math.max(r, g, b) - Math.min(r, g, b);
}

/**
 * Detects whether the raster contains a baked-in fake-transparency checkerboard grid
 * (repeating uniform neutral light-grey blocks paired with near-white blocks).
 */
function detectCheckerboardGreyPlateau(
  width: number,
  height: number,
  data: Uint8ClampedArray,
): { detected: boolean; greyLevel: number | null } {
  const hist = new Uint32Array(256);
  let flatNeutralCount = 0;
  let nearWhiteFlatCount = 0;
  let midGreyFlatCount = 0;

  const stride = Math.max(1, Math.floor(Math.min(width, height) / 220));
  for (let y = 1; y < height - 1; y += stride) {
    for (let x = 1; x < width - 1; x += stride) {
      const i = (y * width + x) * 4;
      if (data[i + 3] < 32) continue;
      if (satAt(data, i) > 20) continue;
      const l = Math.round(lumAt(data, i));
      if (l < 150) continue;

      const lLeft = lumAt(data, i - 4);
      const lRight = lumAt(data, i + 4);
      const lUp = lumAt(data, i - width * 4);
      const lDown = lumAt(data, i + width * 4);
      const maxDiff = Math.max(
        Math.abs(l - lLeft),
        Math.abs(l - lRight),
        Math.abs(l - lUp),
        Math.abs(l - lDown),
      );
      if (maxDiff <= 5) {
        flatNeutralCount++;
        hist[l]++;
        if (l >= 244) nearWhiteFlatCount++;
        else if (l >= 165 && l <= 238) midGreyFlatCount++;
      }
    }
  }

  if (flatNeutralCount < 25 || midGreyFlatCount < 8 || nearWhiteFlatCount < 8) {
    return { detected: false, greyLevel: null };
  }

  // Find dominant neutral mid-light grey plateau peak (typical checkerboard greys: 185..235)
  let bestBin = -1;
  let bestCount = 0;
  for (let b = 165; b <= 238; b++) {
    const win =
      hist[b - 2] + hist[b - 1] + hist[b] + hist[b + 1] + hist[b + 2];
    if (win > bestCount) {
      bestCount = win;
      bestBin = b;
    }
  }

  if (bestBin < 0 || bestCount < Math.max(8, flatNeutralCount * 0.08)) {
    return { detected: false, greyLevel: null };
  }

  // Verify alternating transitions between near-white and grey plateau along sample scanlines
  let transitions = 0;
  const rowsToCheck = [
    Math.floor(height * 0.12),
    Math.floor(height * 0.5),
    Math.floor(height * 0.88),
  ];
  for (const y of rowsToCheck) {
    let prevState = 0; // 1 = white, 2 = checker grey, 0 = other
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const sat = satAt(data, i);
      const l = lumAt(data, i);
      let state = 0;
      if (sat <= 20) {
        if (l >= 242) state = 1;
        else if (Math.abs(l - bestBin) <= 14) state = 2;
      }
      if (state !== 0 && prevState !== 0 && state !== prevState) {
        transitions++;
      }
      if (state !== 0) prevState = state;
    }
  }

  return {
    detected: transitions >= 4,
    greyLevel: transitions >= 4 ? bestBin : null,
  };
}

/**
 * Runs an isolated, non-destructive Pre-Cleanup pass on an uploaded RasterBuffer.
 * Never alters core `vectorizeCncRaster` logic; produces a new cleaned RasterBuffer.
 */
export function runPreCleanupPipeline(
  input: RasterBuffer,
  options: PreCleanupOptions = DEFAULT_PRE_CLEANUP_OPTIONS,
): PreCleanupResult {
  const t0 = performance.now();
  const { width, height, data: src } = input;
  const out = new Uint8ClampedArray(src.length);

  // First composite any semi-transparent pixels over pure white (#FFFFFF)
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3] / 255;
    if (a >= 0.999) {
      out[i] = src[i];
      out[i + 1] = src[i + 1];
      out[i + 2] = src[i + 2];
      out[i + 3] = 255;
    } else {
      out[i] = Math.round(src[i] * a + 255 * (1 - a));
      out[i + 1] = Math.round(src[i + 1] * a + 255 * (1 - a));
      out[i + 2] = Math.round(src[i + 2] * a + 255 * (1 - a));
      out[i + 3] = 255;
    }
  }

  let checkerboardDetected = false;
  let checkerboardGreyLevel: number | null = null;
  let checkerboardPixelsCleaned = 0;
  let backgroundPixelsCleaned = 0;

  if (options.removeCheckerboard) {
    const det = detectCheckerboardGreyPlateau(width, height, out);
    checkerboardDetected = det.detected;
    checkerboardGreyLevel = det.greyLevel;

    const sens = Math.max(0, Math.min(100, options.checkerboardSensitivity));
    const maxSat = 22 + Math.round((sens / 100) * 10);
    const greyBandTol = 12 + Math.round((sens / 100) * 16);
    const noiseFloor = Math.max(198, 240 - Math.round((sens / 100) * 32));

    // Precompute luminance map so stroke edge protection inspects untouched neighbors
    const lums = new Float32Array(width * height);
    for (let p = 0; p < width * height; p++) {
      lums[p] = lumAt(out, p * 4);
    }

    const toClear = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const i = p * 4;
        const l = lums[p];
        if (l >= 253) continue;
        if (l < 142) continue; // Strict protection for dark ink / line cores
        const sat = satAt(out, i);
        if (sat > maxSat) continue;

        // Protect anti-aliased edge fringe directly adjacent to very dark stroke pixels
        let touchesDarkCore = false;
        let minNb = l;
        for (let dy = -1; dy <= 1 && !touchesDarkCore; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= width) continue;
            const nl = lums[yy * width + xx];
            if (nl < minNb) minNb = nl;
            if (nl < 105 && Math.abs(l - nl) > 55) {
              touchesDarkCore = true;
              break;
            }
          }
        }
        if (touchesDarkCore) continue;

        const matchesCheckerGrey =
          checkerboardDetected &&
          checkerboardGreyLevel !== null &&
          Math.abs(l - checkerboardGreyLevel) <= greyBandTol;

        // Also clear light off-white / compression smudge patches when flat & neutral
        const isLightNoise = l >= noiseFloor;

        if (matchesCheckerGrey || isLightNoise) {
          toClear[p] = 1;
          if (matchesCheckerGrey) checkerboardPixelsCleaned++;
        }
      }
    }

    for (let p = 0; p < width * height; p++) {
      if (toClear[p] === 1) {
        const i = p * 4;
        out[i] = 255;
        out[i + 1] = 255;
        out[i + 2] = 255;
        out[i + 3] = 255;
      }
    }
  }

  if (options.enhanceContrast) {
    const str = Math.max(0, Math.min(100, options.contrastStrength)) / 100;
    // White cutoff clips light background smudges cleanly without blurring edges
    const whiteCutoff = Math.round(244 - str * 28); // 244 down to 216
    const blackCutoff = Math.round(28 + str * 42); // 28 up to 70
    const gamma = 1 + str * 0.45; // Crisp ink slope

    for (let p = 0; p < width * height; p++) {
      const i = p * 4;
      const r = out[i];
      const g = out[i + 1];
      const b = out[i + 2];
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);

      if (l >= whiteCutoff && sat <= 26) {
        if (r < 255 || g < 255 || b < 255) backgroundPixelsCleaned++;
        out[i] = 255;
        out[i + 1] = 255;
        out[i + 2] = 255;
        continue;
      }

      if (l <= blackCutoff && sat <= 28) {
        const scale = Math.max(0, l / Math.max(1, blackCutoff)) * 0.28;
        out[i] = Math.round(r * scale);
        out[i + 1] = Math.round(g * scale);
        out[i + 2] = Math.round(b * scale);
        continue;
      }

      // Smooth edge-preserving S-curve on anti-aliased transition band (preserves thin single-px strokes!)
      if (sat <= 26) {
        const t = Math.max(0, Math.min(1, (l - blackCutoff) / Math.max(1, whiteCutoff - blackCutoff)));
        const sharpened =
          t < 0.5
            ? 0.5 * Math.pow(2 * t, gamma)
            : 1 - 0.5 * Math.pow(2 * (1 - t), gamma);
        const targetL = sharpened * 255;
        const ratio = l > 1 ? targetL / l : 0;
        out[i] = Math.max(0, Math.min(255, Math.round(r * ratio)));
        out[i + 1] = Math.max(0, Math.min(255, Math.round(g * ratio)));
        out[i + 2] = Math.max(0, Math.min(255, Math.round(b * ratio)));
      }
    }
  }

  let gapsHealedCount = 0;
  if (options.gapHeal) {
    const darkMask = new Uint8Array(width * height);
    for (let p = 0; p < width * height; p++) {
      if (lumAt(out, p * 4) < 145) darkMask[p] = 1;
    }

    const toBridge = new Uint8Array(width * height);
    const isDark = (x: number, y: number) =>
      x >= 0 && x < width && y >= 0 && y < height && darkMask[y * width + x] === 1;

    // 1-px thin-line gap heal (only bridges collinear opposite-side gaps, never thickens walls)
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const p = y * width + x;
        if (darkMask[p] === 1) continue;

        const hBridge = isDark(x - 1, y) && isDark(x + 1, y) && !isDark(x, y - 1) && !isDark(x, y + 1);
        const vBridge = isDark(x, y - 1) && isDark(x, y + 1) && !isDark(x - 1, y) && !isDark(x + 1, y);
        const d1Bridge =
          isDark(x - 1, y - 1) && isDark(x + 1, y + 1) && !isDark(x + 1, y - 1) && !isDark(x - 1, y + 1);
        const d2Bridge =
          isDark(x + 1, y - 1) && isDark(x - 1, y + 1) && !isDark(x - 1, y - 1) && !isDark(x + 1, y + 1);

        if (hBridge || vBridge || d1Bridge || d2Bridge) {
          toBridge[p] = 1;
        }
      }
    }

    // 2-px horizontal / vertical endpoint gap heal
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 3; x++) {
        const p1 = y * width + x;
        const p2 = y * width + (x + 1);
        if (darkMask[p1] === 0 && darkMask[p2] === 0) {
          if (
            isDark(x - 1, y) &&
            isDark(x + 2, y) &&
            !isDark(x, y - 1) &&
            !isDark(x, y + 1) &&
            !isDark(x + 1, y - 1) &&
            !isDark(x + 1, y + 1)
          ) {
            toBridge[p1] = 1;
            toBridge[p2] = 1;
          }
        }
      }
    }
    for (let y = 1; y < height - 3; y++) {
      for (let x = 1; x < width - 1; x++) {
        const p1 = y * width + x;
        const p2 = (y + 1) * width + x;
        if (darkMask[p1] === 0 && darkMask[p2] === 0) {
          if (
            isDark(x, y - 1) &&
            isDark(x, y + 2) &&
            !isDark(x - 1, y) &&
            !isDark(x + 1, y) &&
            !isDark(x - 1, y + 1) &&
            !isDark(x + 1, y + 1)
          ) {
            toBridge[p1] = 1;
            toBridge[p2] = 1;
          }
        }
      }
    }

    for (let p = 0; p < width * height; p++) {
      if (toBridge[p] === 1) {
        const i = p * 4;
        out[i] = 12;
        out[i + 1] = 12;
        out[i + 2] = 12;
        out[i + 3] = 255;
        gapsHealedCount++;
      }
    }
  }

  return {
    cleaned: { width, height, data: out },
    stats: {
      checkerboardDetected,
      checkerboardGreyLevel,
      checkerboardPixelsCleaned,
      backgroundPixelsCleaned,
      gapsHealedCount,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
    },
  };
}
