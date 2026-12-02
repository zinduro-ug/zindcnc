import { computeSourceQualityDiagnostic } from './sourcePipeline';
import {
  CncPreprocessResult,
  PreprocessingVersionRecord,
  RasterBuffer,
  SharpenMode,
  SourceRasterMetadata,
} from './types';

interface CompositeOutput {
  lum: Float32Array;
  rgb: Float32Array | null;
  isColorImage: boolean;
}

function compositeSource(source: RasterBuffer): CompositeOutput {
  const { width, height, data } = source;
  const n = width * height;
  const lum = new Float32Array(n);
  const minRgb = new Float32Array(n);
  let borderBright = 0;
  let borderTotal = 0;
  let chromaticCount = 0;

  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const a = data[p + 3] / 255;
    const r = data[p] * a + 255 * (1 - a);
    const g = data[p + 1] * a + 255 * (1 - a);
    const b = data[p + 2] * a + 255 * (1 - a);

    const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
    const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
    if (maxC - minC > 48) chromaticCount++;

    const l = 0.299 * r + 0.587 * g + 0.114 * b;
    lum[i] = l;
    minRgb[i] = minC;
    const x = i % width;
    const y = (i - x) / width;
    if (y === 0 || y === height - 1 || x === 0 || x === width - 1) {
      borderTotal++;
      if (l > 200) borderBright++;
    }
  }

  if (borderTotal > 0 && borderBright / borderTotal >= 0.5) {
    for (let i = 0; i < n; i++) {
      lum[i] = 0.65 * lum[i] + 0.35 * minRgb[i];
    }
  }

  const isColorImage = chromaticCount / Math.max(1, n) >= 0.0015;
  let rgb: Float32Array | null = null;
  if (isColorImage) {
    rgb = new Float32Array(n * 3);
    for (let i = 0, p = 0, c = 0; i < n; i++, p += 4, c += 3) {
      const a = data[p + 3] / 255;
      rgb[c] = data[p] * a + 255 * (1 - a);
      rgb[c + 1] = data[p + 1] * a + 255 * (1 - a);
      rgb[c + 2] = data[p + 2] * a + 255 * (1 - a);
    }
  }

  return {
    lum,
    rgb,
    isColorImage,
  };
}

/**
 * Edge-preserving bilateral pre-smoothing filter with configurable spatial radius (px).
 * Eliminates single-pixel raster noise while keeping sharp CAD corners crisp.
 */
function bilateralSmoothFloat(
  src: Float32Array,
  width: number,
  height: number,
  radiusPx: number,
  sigmaColor = 32,
): Float32Array {
  if (radiusPx <= 0.05) return new Float32Array(src);
  const kRad = Math.max(1, Math.min(3, Math.ceil(radiusPx * 2)));
  const kSize = kRad * 2 + 1;
  const sigmaSpace = Math.max(0.25, radiusPx);
  const invTwoSigmaS2 = 1 / (2 * sigmaSpace * sigmaSpace);
  const invTwoSigmaC2 = 1 / (2 * sigmaColor * sigmaColor);

  const spaceW = new Float32Array(kSize * kSize);
  let k = 0;
  for (let dy = -kRad; dy <= kRad; dy++) {
    for (let dx = -kRad; dx <= kRad; dx++) {
      spaceW[k++] = Math.exp(-(dx * dx + dy * dy) * invTwoSigmaS2);
    }
  }

  const out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const center = src[row + x];
      if (
        x >= 1 &&
        x < width - 1 &&
        y >= 1 &&
        y < height - 1 &&
        Math.abs(src[row + x - 1] - center) < 0.25 &&
        Math.abs(src[row + x + 1] - center) < 0.25 &&
        Math.abs(src[row - width + x] - center) < 0.25 &&
        Math.abs(src[row + width + x] - center) < 0.25
      ) {
        out[row + x] = center;
        continue;
      }

      let wSum = 0;
      let vSum = 0;
      let idxW = 0;
      for (let dy = -kRad; dy <= kRad; dy++) {
        const ny = y + dy;
        const cy = ny < 0 ? 0 : ny >= height ? height - 1 : ny;
        const nRow = cy * width;
        for (let dx = -kRad; dx <= kRad; dx++) {
          const nx = x + dx;
          const cx = nx < 0 ? 0 : nx >= width ? width - 1 : nx;
          const nv = src[nRow + cx];
          const diff = nv - center;
          const w = spaceW[idxW++] * Math.exp(-(diff * diff) * invTwoSigmaC2);
          wSum += w;
          vSum += w * nv;
        }
      }
      out[row + x] = vSum / wSum;
    }
  }
  return out;
}

function bilateralSmoothRgbFloat(
  src: Float32Array,
  width: number,
  height: number,
  radiusPx: number,
  sigmaColor = 32,
): Float32Array {
  if (radiusPx <= 0.05) return new Float32Array(src);
  const kRad = Math.max(1, Math.min(3, Math.ceil(radiusPx * 2)));
  const kSize = kRad * 2 + 1;
  const sigmaSpace = Math.max(0.25, radiusPx);
  const invTwoSigmaS2 = 1 / (2 * sigmaSpace * sigmaSpace);
  const invTwoSigmaC2 = 1 / (2 * sigmaColor * sigmaColor * 3);

  const spaceW = new Float32Array(kSize * kSize);
  let k = 0;
  for (let dy = -kRad; dy <= kRad; dy++) {
    for (let dx = -kRad; dx <= kRad; dx++) {
      spaceW[k++] = Math.exp(-(dx * dx + dy * dy) * invTwoSigmaS2);
    }
  }

  const out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const cIdx = (row + x) * 3;
      const cr = src[cIdx];
      const cg = src[cIdx + 1];
      const cb = src[cIdx + 2];

      let wSum = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let idxW = 0;
      for (let dy = -kRad; dy <= kRad; dy++) {
        const ny = y + dy;
        const cy = ny < 0 ? 0 : ny >= height ? height - 1 : ny;
        const nRow = cy * width;
        for (let dx = -kRad; dx <= kRad; dx++) {
          const nx = x + dx;
          const cx = nx < 0 ? 0 : nx >= width ? width - 1 : nx;
          const nIdx = (nRow + cx) * 3;
          const nr = src[nIdx];
          const ng = src[nIdx + 1];
          const nb = src[nIdx + 2];
          const dr = nr - cr;
          const dg = ng - cg;
          const db = nb - cb;
          const w = spaceW[idxW++] * Math.exp(-(dr * dr + dg * dg + db * db) * invTwoSigmaC2);
          wSum += w;
          rSum += w * nr;
          gSum += w * ng;
          bSum += w * nb;
        }
      }
      out[cIdx] = rSum / wSum;
      out[cIdx + 1] = gSum / wSum;
      out[cIdx + 2] = bSum / wSum;
    }
  }
  return out;
}

function lanczosKernel(x: number, a = 3): number {
  const ax = Math.abs(x);
  if (ax < 1e-6) return 1;
  if (ax >= a) return 0;
  const piX = Math.PI * ax;
  return (Math.sin(piX) / piX) * (Math.sin(piX / a) / (piX / a));
}

function resampleSeparableLanczosFloat(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  a = 3,
): Float32Array {
  const horiz = new Float32Array(dstW * srcH);
  const xScale = srcW / dstW;

  for (let x = 0; x < dstW; x++) {
    const sx = (x + 0.5) * xScale - 0.5;
    const ix = Math.floor(sx);
    const weights: number[] = [];
    const indices: number[] = [];
    let wSum = 0;
    for (let k = -a + 1; k <= a; k++) {
      const sampleX = Math.max(0, Math.min(srcW - 1, ix + k));
      const w = lanczosKernel(sx - (ix + k), a);
      weights.push(w);
      indices.push(sampleX);
      wSum += w;
    }
    const invW = wSum > 1e-6 ? 1 / wSum : 1;

    const xA = Math.max(0, Math.min(srcW - 1, ix));
    const xB = Math.max(0, Math.min(srcW - 1, ix + 1));

    for (let y = 0; y < srcH; y++) {
      const row = y * srcW;
      let val = 0;
      for (let k = 0; k < weights.length; k++) {
        val += src[row + indices[k]] * weights[k];
      }
      val *= invW;
      const lo = Math.min(src[row + xA], src[row + xB]);
      const hi = Math.max(src[row + xA], src[row + xB]);
      if (val < lo) val = lo;
      else if (val > hi) val = hi;
      horiz[y * dstW + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }

  const out = new Float32Array(dstW * dstH);
  const yScale = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = (y + 0.5) * yScale - 0.5;
    const iy = Math.floor(sy);
    const weights: number[] = [];
    const rowOffsets: number[] = [];
    let wSum = 0;
    for (let k = -a + 1; k <= a; k++) {
      const sampleY = Math.max(0, Math.min(srcH - 1, iy + k));
      const w = lanczosKernel(sy - (iy + k), a);
      weights.push(w);
      rowOffsets.push(sampleY * dstW);
      wSum += w;
    }
    const invW = wSum > 1e-6 ? 1 / wSum : 1;
    const dstRow = y * dstW;
    const yAOff = Math.max(0, Math.min(srcH - 1, iy)) * dstW;
    const yBOff = Math.max(0, Math.min(srcH - 1, iy + 1)) * dstW;

    for (let x = 0; x < dstW; x++) {
      let val = 0;
      for (let k = 0; k < weights.length; k++) {
        val += horiz[rowOffsets[k] + x] * weights[k];
      }
      val *= invW;
      const lo = Math.min(horiz[yAOff + x], horiz[yBOff + x]);
      const hi = Math.max(horiz[yAOff + x], horiz[yBOff + x]);
      if (val < lo) val = lo;
      else if (val > hi) val = hi;
      out[dstRow + x] = val < 0 ? 0 : val > 255 ? 255 : val;
    }
  }
  return out;
}

/**
 * Computes optimal noise area cutoff automatically from source dimensions.
 */
export function computeAutoMinAreaPx2(origW: number, origH: number): number {
  return Math.max(4, Math.round(origW * origH * 0.000015));
}

/**
 * Detects whether the raster has JPEG 8x8 blockiness or speckle noise vs crisp digital linework.
 * Returns 0.0 px for crisp linework (preserving razor-sharp corners) or 0.6 px for noisy/compressed inputs.
 */
export function detectAutoSmoothingRadiusPx(
  gray: Float32Array,
  width: number,
  height: number,
): number {
  if (width < 24 || height < 24) return 0;

  let flatJumps = 0;
  let flatCount = 0;
  let blockBoundaryDiff = 0;
  let blockBoundaryCount = 0;
  let innerDiff = 0;
  let innerCount = 0;

  const step = Math.max(1, Math.floor(Math.min(width, height) / 160));
  for (let y = 1; y < height - 1; y += step) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += step) {
      const c = gray[row + x];
      const dx = Math.abs(gray[row + x + 1] - c);
      const dy = Math.abs(gray[row + width + x] - c);
      const maxD = Math.max(dx, dy);

      if (maxD > 0.5 && maxD < 14) {
        flatJumps++;
      }
      if (maxD < 20) {
        flatCount++;
      }

      if (x % 8 === 7 && x + 1 < width) {
        blockBoundaryDiff += Math.abs(gray[row + x + 1] - c);
        blockBoundaryCount++;
      } else if (x % 8 === 3 && x + 1 < width) {
        innerDiff += Math.abs(gray[row + x + 1] - c);
        innerCount++;
      }
    }
  }

  const microRippleRatio = flatCount > 0 ? flatJumps / flatCount : 0;
  const meanBlockJump = blockBoundaryCount > 0 ? blockBoundaryDiff / blockBoundaryCount : 0;
  const meanInnerJump = innerCount > 0 ? innerDiff / innerCount : 0;
  const jpegBlockRatio = meanInnerJump > 0.05 ? meanBlockJump / meanInnerJump : 1.0;

  // Crisp digital/synthetic PNGs have microRippleRatio ~0 and jpegBlockRatio ~1.0
  if (microRippleRatio > 0.06 || (jpegBlockRatio > 1.25 && meanBlockJump > 1.5)) {
    return 0.6;
  }
  return 0.0;
}

function applyUnsharpMaskFloat(
  src: Float32Array,
  width: number,
  height: number,
  amount = 0.42,
): Float32Array {
  if (width < 3 || height < 3 || amount <= 0) return src;
  const out = new Float32Array(src.length);
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const y2 = y + 1 < height ? y + 1 : height - 1;
    const r0 = y0 * width;
    const r1 = y * width;
    const r2 = y2 * width;
    for (let x = 0; x < width; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      const x2 = x + 1 < width ? x + 1 : width - 1;
      const c = src[r1 + x];
      const blur =
        (src[r0 + x0] +
          2 * src[r0 + x] +
          src[r0 + x2] +
          2 * src[r1 + x0] +
          4 * c +
          2 * src[r1 + x2] +
          src[r2 + x0] +
          2 * src[r2 + x] +
          src[r2 + x2]) /
        16;
      const sharpened = c + amount * (c - blur);
      out[r1 + x] = sharpened < 0 ? 0 : sharpened > 255 ? 255 : sharpened;
    }
  }
  return out;
}

function hasUnevenIllumination(gray: Float32Array, width: number, height: number): boolean {
  if (width < 32 || height < 32) return false;
  let minBg = 255;
  let maxBg = 0;
  const gw = 4;
  const gh = 4;
  const cellW = Math.floor(width / gw);
  const cellH = Math.floor(height / gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let brightSum = 0;
      let brightN = 0;
      const yEnd = (gy + 1) * cellH;
      const xEnd = (gx + 1) * cellW;
      for (let y = gy * cellH; y < yEnd; y += 4) {
        const row = y * width;
        for (let x = gx * cellW; x < xEnd; x += 4) {
          const v = gray[row + x];
          if (v > 140) {
            brightSum += v;
            brightN++;
          }
        }
      }
      if (brightN >= 8) {
        const mean = brightSum / brightN;
        if (mean < minBg) minBg = mean;
        if (mean > maxBg) maxBg = mean;
      }
    }
  }
  return maxBg - minBg > 32;
}

/**
 * Detects soft 3D renders, directional lighting gradients, and blurred drop shadows
 * (broad areas of smooth luminance ramps rather than hard flat-color edges).
 */
function hasSmoothShadingGradient(gray: Float32Array, width: number, height: number): boolean {
  if (width < 40 || height < 40) return false;
  let smoothRampCount = 0;
  let sampledCount = 0;
  const step = Math.max(1, Math.floor(Math.min(width, height) / 220));
  for (let y = 1; y < height - 1; y += step) {
    const row = y * width;
    for (let x = 1; x < width - 1; x += step) {
      const c = gray[row + x];
      const dx = Math.abs(gray[row + x + 1] - c);
      const dy = Math.abs(gray[row + width + x] - c);
      const g = Math.max(dx, dy);
      sampledCount++;
      if (g >= 0.4 && g <= 18.0 && c > 25 && c < 252) {
        smoothRampCount++;
      }
    }
  }
  return sampledCount > 0 && smoothRampCount / sampledCount > 0.04;
}

/**
 * O(W * H) separable monotonic-deque 1D sliding window extremum.
 */
function slidingExtremum1D(
  src: Float32Array,
  dst: Float32Array,
  len: number,
  stride: number,
  offset: number,
  radius: number,
  isMax: boolean,
  deque: Int32Array,
): void {
  let head = 0;
  let tail = 0;
  const win = radius * 2 + 1;

  for (let i = 0; i < len + radius; i++) {
    if (i < len) {
      const val = src[offset + i * stride];
      if (isMax) {
        while (tail > head && src[offset + deque[tail - 1] * stride] <= val) tail--;
      } else {
        while (tail > head && src[offset + deque[tail - 1] * stride] >= val) tail--;
      }
      deque[tail++] = i;
    }
    const outIdx = i - radius;
    if (outIdx >= 0) {
      if (deque[head] <= outIdx - radius - 1 && tail > head) {
        head++;
      }
      while (head < tail && deque[head] < outIdx - radius) {
        head++;
      }
      dst[offset + outIdx * stride] = src[offset + deque[head] * stride];
    }
    if (i - (deque[head] ?? i) >= win && tail > head) {
      head++;
    }
  }
}

/**
 * Separable grayscale morphological closing (dilation followed by erosion)
 * used to estimate the smooth illumination/background field beneath foreground reliefs.
 */
function morphCloseGray(
  gray: Float32Array,
  width: number,
  height: number,
  radius: number,
): Float32Array {
  const n = width * height;
  const tmp = new Float32Array(n);
  const dilated = new Float32Array(n);
  const eroded = new Float32Array(n);
  const deque = new Int32Array(Math.max(width, height) + radius * 2 + 4);

  // Dilation (max): horizontal then vertical
  for (let y = 0; y < height; y++) {
    slidingExtremum1D(gray, tmp, width, 1, y * width, radius, true, deque);
  }
  for (let x = 0; x < width; x++) {
    slidingExtremum1D(tmp, dilated, height, width, x, radius, true, deque);
  }

  // Erosion (min): horizontal then vertical
  for (let y = 0; y < height; y++) {
    slidingExtremum1D(dilated, tmp, width, 1, y * width, radius, false, deque);
  }
  for (let x = 0; x < width; x++) {
    slidingExtremum1D(tmp, eroded, height, width, x, radius, false, deque);
  }

  return eroded;
}

function normalizeShadingByMorphClose(
  gray: Float32Array,
  width: number,
  height: number,
): Float32Array {
  const minDim = Math.min(width, height);
  const ds = Math.max(1, Math.floor(minDim / 180));
  const dw = Math.max(16, Math.ceil(width / ds));
  const dh = Math.max(16, Math.ceil(height / ds));

  let smallBg: Float32Array;
  if (ds === 1) {
    const r = Math.max(18, Math.round(minDim * 0.44));
    smallBg = morphCloseGray(gray, width, height, r);
  } else {
    const small = new Float32Array(dw * dh);
    for (let y = 0; y < dh; y++) {
      const sy0 = y * ds;
      const sy1 = Math.min(height, sy0 + ds);
      for (let x = 0; x < dw; x++) {
        const sx0 = x * ds;
        const sx1 = Math.min(width, sx0 + ds);
        let sum = 0;
        let cnt = 0;
        for (let sy = sy0; sy < sy1; sy++) {
          const row = sy * width;
          for (let sx = sx0; sx < sx1; sx++) {
            sum += gray[row + sx];
            cnt++;
          }
        }
        small[y * dw + x] = cnt > 0 ? sum / cnt : 255;
      }
    }
    const r = Math.max(16, Math.round(Math.min(dw, dh) * 0.44));
    smallBg = morphCloseGray(small, dw, dh, r);
  }

  const out = new Float32Array(gray.length);
  for (let y = 0; y < height; y++) {
    const sy = ds === 1 ? y : Math.max(0, Math.min(dh - 1, (y + 0.5) / ds - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(dh - 1, y0 + 1);
    const fy = sy - y0;
    const row = y * width;
    const r0 = y0 * dw;
    const r1 = y1 * dw;
    for (let x = 0; x < width; x++) {
      const sx = ds === 1 ? x : Math.max(0, Math.min(dw - 1, (x + 0.5) / ds - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(dw - 1, x0 + 1);
      const fx = sx - x0;
      const bg =
        smallBg[r0 + x0] * (1 - fx) * (1 - fy) +
        smallBg[r0 + x1] * fx * (1 - fy) +
        smallBg[r1 + x0] * (1 - fx) * fy +
        smallBg[r1 + x1] * fx * fy;
      const denom = Math.max(24, bg);
      const v = (gray[row + x] / denom) * 255;
      out[row + x] = v < 0 ? 0 : v > 255 ? 255 : v;
    }
  }
  return out;
}

function computeSauvolaMask(
  gray: Float32Array,
  width: number,
  height: number,
  otsuThreshold: number,
  windowRadius = 15,
  k = 0.2,
): Uint8Array {
  const n = width * height;
  const stride = width + 1;
  const integ = new Float64Array((height + 1) * stride);
  const integSq = new Float64Array((height + 1) * stride);

  for (let y = 0; y < height; y++) {
    let rowSum = 0;
    let rowSq = 0;
    const srcRow = y * width;
    const dstRow = (y + 1) * stride;
    const prevRow = y * stride;
    for (let x = 0; x < width; x++) {
      const v = gray[srcRow + x];
      rowSum += v;
      rowSq += v * v;
      integ[dstRow + x + 1] = integ[prevRow + x + 1] + rowSum;
      integSq[dstRow + x + 1] = integSq[prevRow + x + 1] + rowSq;
    }
  }

  const mask = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - windowRadius);
    const y1 = Math.min(height - 1, y + windowRadius);
    const r0 = y0 * stride;
    const r1 = (y1 + 1) * stride;
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - windowRadius);
      const x1 = Math.min(width - 1, x + windowRadius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);
      const sum = integ[r1 + x1 + 1] - integ[r0 + x1 + 1] - integ[r1 + x0] + integ[r0 + x0];
      const sq = integSq[r1 + x1 + 1] - integSq[r0 + x1 + 1] - integSq[r1 + x0] + integSq[r0 + x0];
      const mean = sum / area;
      const variance = Math.max(0, sq / area - mean * mean);
      const std = Math.sqrt(variance);
      const val = gray[row + x];
      const thresh = std < 18 ? otsuThreshold : mean * (1 + k * (std / 128 - 1));
      if (val <= thresh) {
        mask[row + x] = 1;
      }
    }
  }
  return mask;
}


function resampleRgbBilinear(
  src: Float32Array,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
): Uint8Array {
  if (srcW === dstW && srcH === dstH) {
    const out = new Uint8Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const v = src[i];
      out[i] = v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
    }
    return out;
  }

  const out = new Uint8Array(dstW * dstH * 3);
  const xScale = srcW / dstW;
  const yScale = srcH / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy = Math.max(0, Math.min(srcH - 1, (y + 0.5) * yScale - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    const dstRow = y * dstW;

    for (let x = 0; x < dstW; x++) {
      const sx = Math.max(0, Math.min(srcW - 1, (x + 0.5) * xScale - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;

      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (row0 + x0) * 3;
      const i10 = (row0 + x1) * 3;
      const i01 = (row1 + x0) * 3;
      const i11 = (row1 + x1) * 3;
      const dst = (dstRow + x) * 3;

      out[dst] = Math.round(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11);
      out[dst + 1] = Math.round(
        src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
      );
      out[dst + 2] = Math.round(
        src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
      );
    }
  }
  return out;
}

export function computeOtsuThreshold(gray: Float32Array | Uint8Array): number {
  const hist = new Uint32Array(256);
  const total = gray.length;
  for (let i = 0; i < total; i++) {
    const v = Math.max(0, Math.min(255, Math.round(gray[i])));
    hist[v]++;
  }

  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];

  let sumBg = 0;
  let weightBg = 0;
  let maxVar = -1;
  let bestThreshold = 128;

  for (let t = 0; t < 256; t++) {
    weightBg += hist[t];
    if (weightBg === 0) continue;
    const weightFg = total - weightBg;
    if (weightFg === 0) break;

    sumBg += t * hist[t];
    const meanBg = sumBg / weightBg;
    const meanFg = (sumAll - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const betweenVar = weightBg * weightFg * diff * diff;
    if (betweenVar > maxVar) {
      maxVar = betweenVar;
      bestThreshold = t;
    }
  }
  return bestThreshold;
}

function morphClose2x2(mask: Uint8Array, width: number, height: number): Uint8Array {
  const dilated = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y1 = Math.min(height - 1, y + 1);
    const row = y * width;
    const row1 = y1 * width;
    for (let x = 0; x < width; x++) {
      const x1 = x + 1 < width ? x + 1 : x;
      dilated[row + x] = mask[row + x] | mask[row + x1] | mask[row1 + x] | mask[row1 + x1];
    }
  }

  const eroded = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = y > 0 ? y - 1 : 0;
    const row = y * width;
    const row0 = y0 * width;
    for (let x = 0; x < width; x++) {
      const x0 = x > 0 ? x - 1 : 0;
      eroded[row + x] =
        dilated[row + x] & dilated[row + x0] & dilated[row0 + x] & dilated[row0 + x0];
    }
  }
  return eroded;
}

function edt1d(
  f: Float32Array,
  n: number,
  v: Int32Array,
  z: Float32Array,
  out: Float32Array,
): void {
  let k = 0;
  v[0] = 0;
  z[0] = -1e20;
  z[1] = 1e20;

  for (let q = 1; q < n; q++) {
    const fq = f[q] + q * q;
    let s = (fq - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = (fq - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = 1e20;
  }

  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const diff = q - v[k];
    out[q] = diff * diff + f[v[k]];
  }
}

export function computeEuclideanDistanceTransform(
  binaryMask: Uint8Array,
  width: number,
  height: number,
): Float32Array {
  const INF = 1e12;
  const distSq = new Float32Array(width * height);
  const maxDim = Math.max(width, height);
  const f = new Float32Array(maxDim);
  const out = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      f[y] = binaryMask[y * width + x] > 0 ? INF : 0;
    }
    edt1d(f, height, v, z, out);
    for (let y = 0; y < height; y++) {
      distSq[y * width + x] = out[y];
    }
  }

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      f[x] = distSq[row + x];
    }
    edt1d(f, width, v, z, out);
    for (let x = 0; x < width; x++) {
      distSq[row + x] = binaryMask[row + x] > 0 ? Math.sqrt(out[x]) : 0;
    }
  }

  return distSq;
}

function isSimple8Pixel(skel: Uint8Array, idx: number, width: number): boolean {
  const p2 = skel[idx - width];
  const p3 = skel[idx - width + 1];
  const p4 = skel[idx + 1];
  const p5 = skel[idx + width + 1];
  const p6 = skel[idx + width];
  const p7 = skel[idx + width - 1];
  const p8 = skel[idx - 1];
  const p9 = skel[idx - width - 1];

  const fg = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
  if (fg < 2 || fg > 6) return false;

  const trans =
    (p2 === 0 && p3 === 1 ? 1 : 0) +
    (p3 === 0 && p4 === 1 ? 1 : 0) +
    (p4 === 0 && p5 === 1 ? 1 : 0) +
    (p5 === 0 && p6 === 1 ? 1 : 0) +
    (p6 === 0 && p7 === 1 ? 1 : 0) +
    (p7 === 0 && p8 === 1 ? 1 : 0) +
    (p8 === 0 && p9 === 1 ? 1 : 0) +
    (p9 === 0 && p2 === 1 ? 1 : 0);

  return trans === 1;
}

const ridgeSkeletonCache = new WeakMap<
  Uint8Array,
  Array<{ edt: Float32Array; width: number; height: number; skel: Uint8Array }>
>();

/**
 * Distance-transform ridge-ordered homotopic thinning (bucketed priority queue).
 */
export function extractEdtRidgeSkeleton(
  binaryMask: Uint8Array,
  edt: Float32Array,
  width: number,
  height: number,
): Uint8Array {
  const cached = ridgeSkeletonCache.get(binaryMask);
  if (cached) {
    for (const entry of cached) {
      if (entry.edt === edt && entry.width === width && entry.height === height) {
        return entry.skel;
      }
    }
  }

  const skel = new Uint8Array(binaryMask.length);
  skel.set(binaryMask);
  if (width < 3 || height < 3) {
    const entries = ridgeSkeletonCache.get(binaryMask) ?? [];
    entries.push({ edt, width, height, skel });
    ridgeSkeletonCache.set(binaryMask, entries);
    return skel;
  }

  for (let x = 0; x < width; x++) {
    skel[x] = 0;
    skel[(height - 1) * width + x] = 0;
  }
  for (let y = 0; y < height; y++) {
    skel[y * width] = 0;
    skel[y * width + (width - 1)] = 0;
  }

  const smoothEdt = new Float32Array(width * height);
  let maxEdt = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (skel[idx] === 0) continue;
      const val =
        (edt[idx - width - 1] +
          2 * edt[idx - width] +
          edt[idx - width + 1] +
          2 * edt[idx - 1] +
          4 * edt[idx] +
          2 * edt[idx + 1] +
          edt[idx + width - 1] +
          2 * edt[idx + width] +
          edt[idx + width + 1]) /
        16;
      smoothEdt[idx] = val;
      if (val > maxEdt) maxEdt = val;
    }
  }

  const MAX_BUCKET = 512;
  const scaleBucket = maxEdt > 0 ? (MAX_BUCKET - 1) / maxEdt : 1;
  const bucketHead = new Int32Array(MAX_BUCKET).fill(-1);
  const nextNode = new Int32Array(width * height).fill(-1);
  const inQueue = new Uint8Array(width * height);

  const enqueue = (idx: number) => {
    inQueue[idx] = 1;
    let b = Math.floor(smoothEdt[idx] * scaleBucket);
    if (b < 0) b = 0;
    if (b >= MAX_BUCKET) b = MAX_BUCKET - 1;
    nextNode[idx] = bucketHead[b];
    bucketHead[b] = idx;
  };

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      if (
        skel[idx] === 1 &&
        (skel[idx - width] === 0 ||
          skel[idx + width] === 0 ||
          skel[idx - 1] === 0 ||
          skel[idx + 1] === 0)
      ) {
        enqueue(idx);
      }
    }
  }

  let curBucket = 0;
  while (curBucket < MAX_BUCKET) {
    const idx = bucketHead[curBucket];
    if (idx === -1) {
      curBucket++;
      continue;
    }
    bucketHead[curBucket] = nextNode[idx];
    inQueue[idx] = 0;
    if (skel[idx] === 0) continue;
    if (!isSimple8Pixel(skel, idx, width)) continue;

    skel[idx] = 0;
    const nbrs = [idx - width, idx + 1, idx + width, idx - 1];
    for (let k = 0; k < 4; k++) {
      const nIdx = nbrs[k];
      const nx = nIdx % width;
      const ny = (nIdx - nx) / width;
      if (nx >= 1 && nx < width - 1 && ny >= 1 && ny < height - 1) {
        if (skel[nIdx] === 1 && inQueue[nIdx] === 0) {
          enqueue(nIdx);
          const nb = Math.min(
            MAX_BUCKET - 1,
            Math.max(0, Math.floor(smoothEdt[nIdx] * scaleBucket)),
          );
          if (nb < curBucket) curBucket = nb;
        }
      }
    }
  }

  const entries = ridgeSkeletonCache.get(binaryMask) ?? [];
  entries.push({ edt, width, height, skel });
  ridgeSkeletonCache.set(binaryMask, entries);
  return skel;
}

export interface PreprocessCncOptions {
  targetLongestPx?: number;
  maxUpscaledPx?: number;
  smoothingRadiusPx?: number;
  preserveNativeResolution?: boolean;
  skipResampling?: boolean;
  sharpenMode?: SharpenMode;
  sharpenAmount?: number;
  sourceMetadata?: Partial<SourceRasterMetadata>;
  tilingUsed?: boolean;
  tileCount?: number;
  tileOverlapPx?: number;
}

export function preprocessForCnc(
  source: RasterBuffer,
  targetLongestPxOrOptions: number | PreprocessCncOptions = 900,
  maxUpscaledPxArg = 2000,
  smoothingRadiusPxArg?: number,
): CncPreprocessResult {
  const opts: PreprocessCncOptions =
    typeof targetLongestPxOrOptions === 'object'
      ? targetLongestPxOrOptions
      : {
          targetLongestPx: targetLongestPxOrOptions,
          maxUpscaledPx: maxUpscaledPxArg,
          smoothingRadiusPx: smoothingRadiusPxArg,
        };

  const targetLongestPx = opts.targetLongestPx ?? 900;
  const maxUpscaledPx = opts.maxUpscaledPx ?? 2000;
  const preserveNativeResolution = opts.preserveNativeResolution ?? true;
  const skipResampling = opts.skipResampling ?? false;
  const sharpenMode: SharpenMode = opts.sharpenMode ?? 'off';

  const origW = source.width;
  const origH = source.height;
  const longest = Math.max(origW, origH);

  // Measure pre-enhancement source quality directly on untouched native pixels
  const preDiagnostic = computeSourceQualityDiagnostic(source, {
    metadataOverride: opts.sourceMetadata,
    tilingUsed: opts.tilingUsed,
    tileCount: opts.tileCount,
    tileOverlapPx: opts.tileOverlapPx,
  });

  const { lum: rawGray, rgb: rawRgb, isColorImage } = compositeSource(source);

  const resolvedSmooth =
    opts.smoothingRadiusPx !== undefined
      ? Math.max(0, Math.min(2.0, opts.smoothingRadiusPx))
      : detectAutoSmoothingRadiusPx(rawGray, origW, origH);

  // Apply light edge-preserving filter ONLY when block/JPEG noise is detected (0.0 for crisp linework)
  const smoothedOrigGray =
    resolvedSmooth > 0.05
      ? bilateralSmoothFloat(rawGray, origW, origH, resolvedSmooth, 32)
      : rawGray;
  const smoothedOrigRgb =
    isColorImage && rawRgb !== null
      ? resolvedSmooth > 0.05
        ? bilateralSmoothRgbFloat(rawRgb, origW, origH, resolvedSmooth, 32)
        : rawRgb
      : null;

  let upscaleFactor = 1;
  let width = origW;
  let height = origH;
  let upscaledGray: Float32Array;
  let resamplingUsed = false;
  let resamplingReason = 'none (1:1 native resolution preserved)';

  if (!skipResampling && longest < targetLongestPx) {
    const maxAllowedUpscale = longest < 450 ? Math.min(4, 1000 / Math.max(1, longest)) : 2;
    upscaleFactor = Math.max(1, Math.min(maxAllowedUpscale, maxUpscaledPx / Math.max(1, longest)));
    if (upscaleFactor > 1.01) {
      width = Math.max(1, Math.round(origW * upscaleFactor));
      height = Math.max(1, Math.round(origH * upscaleFactor));
      upscaledGray = resampleSeparableLanczosFloat(smoothedOrigGray, origW, origH, width, height);
      resamplingUsed = true;
      resamplingReason = `low-res upscaling (${longest}px < ${targetLongestPx}px) for sub-pixel ridge stability`;
    } else {
      upscaledGray = smoothedOrigGray;
    }
  } else if (!preserveNativeResolution && !skipResampling && longest > maxUpscaledPx) {
    upscaleFactor = maxUpscaledPx / longest;
    width = Math.max(1, Math.round(origW * upscaleFactor));
    height = Math.max(1, Math.round(origH * upscaleFactor));
    upscaledGray = resampleSeparableLanczosFloat(smoothedOrigGray, origW, origH, width, height);
    resamplingUsed = true;
    resamplingReason = `legacy explicit cap downsample (${longest}px -> ${maxUpscaledPx}px)`;
  } else {
    upscaledGray = smoothedOrigGray;
  }

  // Strictly conditional, optional, measurable sharpening (disabled by default for crisp CAD inputs)
  let sharpeningApplied = false;
  let sharpeningAmount = 0;
  let sharpenedGray = upscaledGray;

  const isBlurry =
    preDiagnostic.estimatedEdgeSharpness < 0.45 &&
    preDiagnostic.fgBgContrast > 0.25 &&
    preDiagnostic.compressionArtifacts < 0.35;

  if (sharpenMode === 'force') {
    const reqAmt = Math.max(0, Math.min(0.8, opts.sharpenAmount ?? 0.35));
    if (reqAmt > 0.01) {
      sharpenedGray = applyUnsharpMaskFloat(upscaledGray, width, height, reqAmt);
      sharpeningApplied = true;
      sharpeningAmount = reqAmt;
    }
  } else if (sharpenMode === 'auto' && isBlurry) {
    const adaptiveAmt = Number(
      Math.max(0.15, Math.min(0.38, (0.5 - preDiagnostic.estimatedEdgeSharpness) * 0.9)).toFixed(3),
    );
    sharpenedGray = applyUnsharpMaskFloat(upscaledGray, width, height, adaptiveAmt);
    sharpeningApplied = true;
    sharpeningAmount = adaptiveAmt;
  }

  const polishedGray =
    resolvedSmooth > 0.05
      ? bilateralSmoothFloat(sharpenedGray, width, height, Math.min(1.1, resolvedSmooth * 1.4), 32)
      : sharpenedGray;

  let smoothedRgb: Uint8Array | null = null;
  if (smoothedOrigRgb !== null) {
    if (width === origW && height === origH) {
      smoothedRgb = new Uint8Array(smoothedOrigRgb.length);
      for (let i = 0; i < smoothedOrigRgb.length; i++) {
        smoothedRgb[i] = Math.max(0, Math.min(255, Math.round(smoothedOrigRgb[i])));
      }
    } else {
      smoothedRgb = resampleRgbBilinear(smoothedOrigRgb, origW, origH, width, height);
    }
  }

  // Detect 3D lighting / drop shadows / uneven shading and divide by morphological closing background
  const needsShadingNorm =
    hasUnevenIllumination(polishedGray, width, height) ||
    hasSmoothShadingGradient(polishedGray, width, height);

  const workGray = needsShadingNorm
    ? normalizeShadingByMorphClose(polishedGray, width, height)
    : polishedGray;

  const otsuThreshold = computeOtsuThreshold(workGray);
  const rawMask = needsShadingNorm
    ? computeSauvolaMask(
        workGray,
        width,
        height,
        otsuThreshold,
        Math.max(15, Math.round(17 * upscaleFactor)),
        0.2,
      )
    : new Uint8Array(width * height);

  let fgCount = 0;
  if (needsShadingNorm) {
    for (let i = 0; i < rawMask.length; i++) {
      if (rawMask[i] > 0) fgCount++;
    }
  } else {
    for (let i = 0; i < workGray.length; i++) {
      if (workGray[i] <= otsuThreshold) {
        rawMask[i] = 1;
        fgCount++;
      }
    }
  }

  // Border-aware polarity check: dark solid fretwork panels inside a bright outer margin (>65% bright border)
  // must never flip foreground and background even if dark panel coverage exceeds 55%.
  let borderBright = 0;
  let borderTotal = 0;
  const padB = Math.max(1, Math.min(3, Math.round(upscaleFactor)));
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (y < padB || y >= height - padB || x < padB || x >= width - padB) {
        borderTotal++;
        if (workGray[row + x] >= 180) borderBright++;
      }
    }
  }
  const borderBrightRatio = borderTotal > 0 ? borderBright / borderTotal : 1;

  const inverted = fgCount / rawMask.length > 0.55 && borderBrightRatio < 0.65;
  const inkField = new Float32Array(workGray.length);
  let isoLevel: number;
  if (inverted) {
    for (let i = 0; i < rawMask.length; i++) {
      rawMask[i] = rawMask[i] === 1 ? 0 : 1;
      inkField[i] = workGray[i];
    }
    isoLevel = otsuThreshold;
  } else {
    for (let i = 0; i < workGray.length; i++) {
      inkField[i] = 255 - workGray[i];
    }
    isoLevel = 255 - otsuThreshold;
  }

  // Preserve crisp 1-px native gaps on high-res clean inputs without blind closing distortion
  const shouldCloseMask =
    resolvedSmooth > 0.05 || needsShadingNorm || upscaleFactor > 1.05 || longest < 900;
  const binaryMask = shouldCloseMask ? morphClose2x2(rawMask, width, height) : rawMask;
  const edt = computeEuclideanDistanceTransform(binaryMask, width, height);

  const versions: PreprocessingVersionRecord[] = [
    ...preDiagnostic.versions,
    {
      id: sharpeningApplied ? 'enhanced' : 'working_grid',
      label: sharpeningApplied ? 'Conditionally Enhanced Working Field' : 'Clean Subpixel Working Field',
      width,
      height,
      scaleFactor: Number(upscaleFactor.toFixed(4)),
      sharpenApplied: sharpeningApplied,
      sharpenAmount: sharpeningAmount,
      smoothingRadiusPx: resolvedSmooth,
      purpose: 'Sub-pixel Marching Squares inkField & topological EDT grid',
    },
  ];

  const sourceDiagnostic = {
    ...preDiagnostic,
    resamplingUsed,
    resamplingReason,
    resamplingFactor: Number(upscaleFactor.toFixed(4)),
    enhancementApplied: {
      sharpening: sharpeningApplied,
      sharpeningAmount,
      smoothing: resolvedSmooth > 0.05,
      smoothingRadiusPx: resolvedSmooth,
      shadingNormalized: needsShadingNorm,
      polarityInverted: inverted,
    },
    versions,
  };

  return {
    binaryMask,
    edt,
    inkField,
    smoothedRgb,
    isColorImage,
    shadingNormalized: needsShadingNorm,
    isoLevel,
    width,
    height,
    originalWidth: origW,
    originalHeight: origH,
    upscaleFactor,
    otsuThreshold,
    smoothingRadiusPx: resolvedSmooth,
    sharpeningApplied,
    sharpeningAmount,
    polarityInverted: inverted,
    sourceDiagnostic,
  };
}

export function buildRedDiffRasterBuffer(source: RasterBuffer): RasterBuffer {
  const out = new Uint8ClampedArray(source.data.length);
  for (let i = 0; i < source.data.length; i += 4) {
    const a = source.data[i + 3] / 255;
    const r = source.data[i] * a + 255 * (1 - a);
    const g = source.data[i + 1] * a + 255 * (1 - a);
    const b = source.data[i + 2] * a + 255 * (1 - a);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const ink = Math.max(0, 255 - lum) / 255;
    out[i] = Math.round(15 + ink * 235);
    out[i + 1] = Math.round(23 + ink * 40);
    out[i + 2] = Math.round(42 + ink * 25);
    out[i + 3] = 255;
  }
  return {
    width: source.width,
    height: source.height,
    data: out,
  };
}
