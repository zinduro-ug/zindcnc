import { Point } from './types';

export interface QuantizedColorCluster {
  r: number;
  g: number;
  b: number;
  hex: string;
  count: number;
}

export interface ColorQuantizationResult {
  bgColor: [number, number, number] | null;
  clusters: QuantizedColorCluster[];
}

function toHexByte(v: number): string {
  const clamped = Math.max(0, Math.min(255, Math.round(v)));
  return clamped.toString(16).padStart(2, '0');
}

export function rgbToHex(r: number, g: number, b: number): string {
  return `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
}

function rgbDist(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number,
): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Deterministic background + dominant foreground color quantization.
 * Samples low-gradient interior pixels so anti-aliased transition halos do not
 * create spurious intermediate fringe colors.
 */
export function quantizeDominantColors(
  smoothedRgb: Uint8Array,
  width: number,
  height: number,
  maxColors = 6,
  minAreaPx2 = 4,
  upscaleFactor = 1,
): ColorQuantizationResult {
  const totalPixels = width * height;
  const clampedMaxColors = Math.max(1, Math.min(12, Math.round(maxColors)));

  // 1. Detect uniform perimeter background color
  const borderBins = new Map<number, { sr: number; sg: number; sb: number; n: number }>();
  let borderTotal = 0;
  const addBorder = (idx: number) => {
    const p = idx * 3;
    const r = smoothedRgb[p];
    const g = smoothedRgb[p + 1];
    const b = smoothedRgb[p + 2];
    const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
    const cur = borderBins.get(key);
    if (cur) {
      cur.sr += r;
      cur.sg += g;
      cur.sb += b;
      cur.n++;
    } else {
      borderBins.set(key, { sr: r, sg: g, sb: b, n: 1 });
    }
    borderTotal++;
  };

  for (let x = 0; x < width; x++) {
    addBorder(x);
    if (height > 1) addBorder((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    addBorder(y * width);
    if (width > 1) addBorder(y * width + (width - 1));
  }

  let bestBgBin: { sr: number; sg: number; sb: number; n: number } | null = null;
  for (const bin of borderBins.values()) {
    if (!bestBgBin || bin.n > bestBgBin.n) bestBgBin = bin;
  }

  let bgColor: [number, number, number] | null = null;
  if (bestBgBin && borderTotal > 0 && bestBgBin.n / borderTotal >= 0.4) {
    bgColor = [
      bestBgBin.sr / bestBgBin.n,
      bestBgBin.sg / bestBgBin.n,
      bestBgBin.sb / bestBgBin.n,
    ];
  }

  // 2. Histogram flat interior foreground pixels (excluding anti-aliased edge ramps across ±upscaleFactor)
  const stride = Math.max(1, Math.floor(Math.sqrt(totalPixels / 120000)));
  const gradStep = Math.max(1, Math.round(upscaleFactor));
  const bgGateDist = bgColor ? 34 : 0;
  const flatBins = new Map<number, { sr: number; sg: number; sb: number; n: number }>();
  const allFgBins = new Map<number, { sr: number; sg: number; sb: number; n: number }>();
  let flatCount = 0;
  let fgCount = 0;

  for (let y = 0; y < height; y += stride) {
    const row = y * width;
    for (let x = 0; x < width; x += stride) {
      const idx = row + x;
      const p = idx * 3;
      const r = smoothedRgb[p];
      const g = smoothedRgb[p + 1];
      const b = smoothedRgb[p + 2];

      if (bgColor && rgbDist(r, g, b, bgColor[0], bgColor[1], bgColor[2]) < bgGateDist) {
        continue;
      }

      const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
      const curAll = allFgBins.get(key);
      if (curAll) {
        curAll.sr += r;
        curAll.sg += g;
        curAll.sb += b;
        curAll.n++;
      } else {
        allFgBins.set(key, { sr: r, sg: g, sb: b, n: 1 });
      }
      fgCount++;

      // Check local gradient across ±gradStep to exclude anti-aliasing edge ramps
      let maxDiff = 0;
      if (
        x >= gradStep &&
        x < width - gradStep &&
        y >= gradStep &&
        y < height - gradStep
      ) {
        const nbrs = [
          (idx - gradStep) * 3,
          (idx + gradStep) * 3,
          (idx - gradStep * width) * 3,
          (idx + gradStep * width) * 3,
        ];
        for (let k = 0; k < 4; k++) {
          const np = nbrs[k];
          const d = Math.max(
            Math.abs(smoothedRgb[np] - r),
            Math.abs(smoothedRgb[np + 1] - g),
            Math.abs(smoothedRgb[np + 2] - b),
          );
          if (d > maxDiff) maxDiff = d;
        }
      }

      if (maxDiff < 18) {
        const curFlat = flatBins.get(key);
        if (curFlat) {
          curFlat.sr += r;
          curFlat.sg += g;
          curFlat.sb += b;
          curFlat.n++;
        } else {
          flatBins.set(key, { sr: r, sg: g, sb: b, n: 1 });
        }
        flatCount++;
      }
    }
  }

  const chosenBins = flatCount >= 60 ? flatBins : allFgBins;
  const chosenTotal = flatCount >= 60 ? flatCount : fgCount;

  if (chosenBins.size === 0 || chosenTotal === 0) {
    return {
      bgColor,
      clusters: [{ r: 0, g: 0, b: 0, hex: '#000000', count: 0 }],
    };
  }

  const binList = Array.from(chosenBins.values())
    .map((b) => ({
      r: b.sr / b.n,
      g: b.sg / b.n,
      b: b.sb / b.n,
      n: b.n,
    }))
    .sort((a, b) => b.n - a.n);

  // 3. Greedy well-separated seed selection + deterministic weighted K-Means refinement
  const seeds: Array<{ r: number; g: number; b: number }> = [];
  const minSeedDist = 42;
  for (const bin of binList) {
    if (seeds.length >= clampedMaxColors) break;
    const tooClose = seeds.some((s) => rgbDist(s.r, s.g, s.b, bin.r, bin.g, bin.b) < minSeedDist);
    if (!tooClose) {
      seeds.push({ r: bin.r, g: bin.g, b: bin.b });
    }
  }
  if (seeds.length === 0) {
    seeds.push({ r: binList[0].r, g: binList[0].g, b: binList[0].b });
  }

  let centroids = seeds.map((s) => ({ r: s.r, g: s.g, b: s.b, count: 0 }));
  for (let iter = 0; iter < 5; iter++) {
    const acc = centroids.map(() => ({ sr: 0, sg: 0, sb: 0, n: 0 }));
    for (const bin of binList) {
      let bestIdx = 0;
      let bestD = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = rgbDist(bin.r, bin.g, bin.b, centroids[c].r, centroids[c].g, centroids[c].b);
        if (d < bestD) {
          bestD = d;
          bestIdx = c;
        }
      }
      acc[bestIdx].sr += bin.r * bin.n;
      acc[bestIdx].sg += bin.g * bin.n;
      acc[bestIdx].sb += bin.b * bin.n;
      acc[bestIdx].n += bin.n;
    }
    centroids = acc
      .filter((a) => a.n > 0)
      .map((a) => ({
        r: a.sr / a.n,
        g: a.sg / a.n,
        b: a.sb / a.n,
        count: a.n,
      }));
  }

  // 4. Merge near-duplicate clusters & prune noise clusters
  centroids.sort((a, b) => b.count - a.count);
  const merged: Array<{ r: number; g: number; b: number; count: number }> = [];
  for (const c of centroids) {
    const target = merged.find((m) => rgbDist(m.r, m.g, m.b, c.r, c.g, c.b) < 34);
    if (target) {
      const totalN = target.count + c.count;
      target.r = (target.r * target.count + c.r * c.count) / totalN;
      target.g = (target.g * target.count + c.g * c.count) / totalN;
      target.b = (target.b * target.count + c.b * c.count) / totalN;
      target.count = totalN;
    } else {
      merged.push({ ...c });
    }
  }

  const minClusterSamples = Math.max(
    4,
    Math.min(chosenTotal * 0.004, (minAreaPx2 * upscaleFactor * upscaleFactor) / (stride * stride)),
  );
  let filtered = merged.filter((c) => c.count >= minClusterSamples);
  if (filtered.length === 0) filtered = [merged[0]];

  // Sort largest color area first (back-to-front painter order)
  filtered.sort((a, b) => b.count - a.count);

  const clusters: QuantizedColorCluster[] = filtered.map((c) => {
    const isNearBlack =
      filtered.length === 1 && c.r < 34 && c.g < 34 && c.b < 34;
    return {
      r: Math.round(c.r),
      g: Math.round(c.g),
      b: Math.round(c.b),
      hex: isNearBlack ? '#000000' : rgbToHex(c.r, c.g, c.b),
      count: c.count,
    };
  });

  return { bgColor, clusters };
}

/**
 * Counts truly distinct non-background foreground color clusters (separated by >= 48 RGB units
 * and each representing >= 0.8% of sampled foreground pixels) so monochrome/2-tone line art
 * is never misrouted into Graphic / Illustration Fill mode.
 */
export function countDistinctForegroundColors(
  smoothedRgb: Uint8Array | null,
  width: number,
  height: number,
  upscaleFactor = 1,
): number {
  if (!smoothedRgb || width < 4 || height < 4) return 1;
  const quant = quantizeDominantColors(smoothedRgb, width, height, 6, 4, upscaleFactor);
  const totalCount = quant.clusters.reduce((s, c) => s + c.count, 0);
  if (totalCount === 0) return 1;

  const distinct: QuantizedColorCluster[] = [];
  for (const c of quant.clusters) {
    if (c.count < totalCount * 0.008) continue;
    const tooClose = distinct.some((d) => rgbDist(d.r, d.g, d.b, c.r, c.g, c.b) < 48);
    if (!tooClose) distinct.push(c);
  }
  return Math.max(1, distinct.length);
}

/**
 * Applies a 3x3 (1px radius) morphological closing to a binary color mask
 * so overlapping shapes and anti-aliased seams do not pinch or erode.
 */
export function morphCloseColorMask1px(
  mask: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const n = width * height;
  const dilated = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let hit = 0;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        const ny = y + dy < 0 ? 0 : y + dy >= height ? height - 1 : y + dy;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx < 0 ? 0 : x + dx >= width ? width - 1 : x + dx;
          if (mask[nRow + nx] > 0) {
            hit = 1;
            break;
          }
        }
      }
      dilated[row + x] = hit;
    }
  }

  const closed = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let keep = 1;
      for (let dy = -1; dy <= 1 && keep; dy++) {
        const ny = y + dy < 0 ? 0 : y + dy >= height ? height - 1 : y + dy;
        const nRow = ny * width;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx < 0 ? 0 : x + dx >= width ? width - 1 : x + dx;
          if (dilated[nRow + nx] === 0) {
            keep = 0;
            break;
          }
        }
      }
      closed[row + x] = keep;
    }
  }
  return closed;
}

/**
 * Builds a continuous signed color-distance scalar field for `targetCluster`
 * with 1px morphological closing to prevent anti-aliased edge bleed/pinching.
 */
export function buildColorDistanceField(
  smoothedRgb: Uint8Array,
  width: number,
  height: number,
  targetIdx: number,
  clusters: QuantizedColorCluster[],
  bgColor: [number, number, number] | null,
): Float32Array {
  const n = width * height;
  const field = new Float32Array(n);
  const rawMask = new Uint8Array(n);
  const target = clusters[targetIdx];

  for (let i = 0, p = 0; i < n; i++, p += 3) {
    const r = smoothedRgb[p];
    const g = smoothedRgb[p + 1];
    const b = smoothedRgb[p + 2];

    const dTarget = rgbDist(r, g, b, target.r, target.g, target.b);
    let dOther = bgColor ? rgbDist(r, g, b, bgColor[0], bgColor[1], bgColor[2]) : Infinity;

    for (let c = 0; c < clusters.length; c++) {
      if (c === targetIdx) continue;
      const cl = clusters[c];
      const d = rgbDist(r, g, b, cl.r, cl.g, cl.b);
      if (d < dOther) dOther = d;
    }

    const diff = dOther - dTarget;
    field[i] = diff;
    if (diff >= 0) rawMask[i] = 1;
  }

  const closedMask = morphCloseColorMask1px(rawMask, width, height);
  for (let i = 0; i < n; i++) {
    if (closedMask[i] > 0 && field[i] < 0) {
      field[i] = Math.max(12.0, -field[i]);
    }
  }

  // Smooth the signed scalar distance field slightly (~0.35 source px) to remove
  // bilinear 8-bit facet stairsteps and isolated single-pixel edge noise before Marching Squares.
  const passes = width >= 320 && height >= 320 ? 2 : 1;
  const tmp = new Float32Array(n);
  for (let pass = 0; pass < passes; pass++) {
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        const xm2 = x >= 2 ? x - 2 : 0;
        const xm1 = x >= 1 ? x - 1 : 0;
        const xp1 = x + 1 < width ? x + 1 : width - 1;
        const xp2 = x + 2 < width ? x + 2 : width - 1;
        tmp[row + x] =
          (field[row + xm2] +
            4 * field[row + xm1] +
            6 * field[row + x] +
            4 * field[row + xp1] +
            field[row + xp2]) *
          0.0625;
      }
    }
    for (let y = 0; y < height; y++) {
      const ym2 = (y >= 2 ? y - 2 : 0) * width;
      const ym1 = (y >= 1 ? y - 1 : 0) * width;
      const y0 = y * width;
      const yp1 = (y + 1 < height ? y + 1 : height - 1) * width;
      const yp2 = (y + 2 < height ? y + 2 : height - 1) * width;
      for (let x = 0; x < width; x++) {
        field[y0 + x] =
          (tmp[ym2 + x] +
            4 * tmp[ym1 + x] +
            6 * tmp[y0 + x] +
            4 * tmp[yp1 + x] +
            tmp[yp2 + x]) *
          0.0625;
      }
    }
  }

  return field;
}

function dedupeContour(pts: Point[], minStep = 0.28): Point[] {
  if (pts.length <= 4) return pts;
  const cleaned: Point[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const prev = cleaned[cleaned.length - 1];
    if (Math.hypot(pts[i].x - prev.x, pts[i].y - prev.y) >= minStep) {
      cleaned.push(pts[i]);
    }
  }
  if (cleaned.length > 3) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(first.x - last.x, first.y - last.y) < minStep) {
      cleaned.pop();
    }
  }
  return cleaned;
}

const subpixelContoursCache = new WeakMap<
  Float32Array | Uint8Array,
  Array<{ width: number; height: number; isoLevel: number; outsideValue: number; contours: Point[][] }>
>();

/**
 * Continuous sub-pixel Marching Squares contour tracer using linear interpolation
 * along anti-aliased edge gradients and zero-allocation integer edge keys.
 */
export function findSubpixelContours(
  scalarField: Float32Array | Uint8Array,
  width: number,
  height: number,
  isoLevel: number,
  outsideValue = 0,
): Point[][] {
  const cachedEntries = subpixelContoursCache.get(scalarField);
  if (cachedEntries) {
    for (const entry of cachedEntries) {
      if (
        entry.width === width &&
        entry.height === height &&
        Math.abs(entry.isoLevel - isoLevel) < 1e-6 &&
        Math.abs(entry.outsideValue - outsideValue) < 1e-6
      ) {
        return entry.contours.slice();
      }
    }
  }

  const val = (x: number, y: number): number => {
    if (x < 0 || x >= width || y < 0 || y >= height) return outsideValue;
    return scalarField[y * width + x];
  };

  const interp = (v0: number, v1: number): number => {
    const dv = v1 - v0;
    if (Math.abs(dv) < 1e-6) return 0.5;
    const t = (isoLevel - v0) / dv;
    return t < 0.01 ? 0.01 : t > 0.99 ? 0.99 : t;
  };

  const stride = width + 2;
  const outMap = new Map<number, { toKey: number; pt: Point }>();
  const emit = (kA: number, kB: number, ptB: Point) => {
    outMap.set(kA, { toKey: kB, pt: ptB });
  };

  for (let y = -1; y < height; y++) {
    const gy = y + 1;
    const gy1 = gy + 1;
    for (let x = -1; x < width; x++) {
      const tl = val(x, y);
      const tr = val(x + 1, y);
      const br = val(x + 1, y + 1);
      const bl = val(x, y + 1);

      const code =
        ((tl >= isoLevel ? 1 : 0) << 3) |
        ((tr >= isoLevel ? 1 : 0) << 2) |
        ((br >= isoLevel ? 1 : 0) << 1) |
        (bl >= isoLevel ? 1 : 0);

      if (code === 0 || code === 15) continue;

      const gx = x + 1;
      const gx1 = gx + 1;
      const kTop = (gy * stride + gx) * 2;
      const kRight = (gy * stride + gx1) * 2 + 1;
      const kBottom = (gy1 * stride + gx) * 2;
      const kLeft = (gy * stride + gx) * 2 + 1;

      const ptTop = (): Point => ({ x: x + interp(tl, tr) + 0.5, y: y + 0.5 });
      const ptRight = (): Point => ({ x: x + 1.5, y: y + interp(tr, br) + 0.5 });
      const ptBottom = (): Point => ({ x: x + interp(bl, br) + 0.5, y: y + 1.5 });
      const ptLeft = (): Point => ({ x: x + 0.5, y: y + interp(tl, bl) + 0.5 });

      switch (code) {
        case 1:
          emit(kLeft, kBottom, ptBottom());
          break;
        case 2:
          emit(kBottom, kRight, ptRight());
          break;
        case 3:
          emit(kLeft, kRight, ptRight());
          break;
        case 4:
          emit(kRight, kTop, ptTop());
          break;
        case 5: {
          const center = (tl + tr + br + bl) * 0.25;
          if (center >= isoLevel) {
            emit(kLeft, kTop, ptTop());
            emit(kRight, kBottom, ptBottom());
          } else {
            emit(kLeft, kBottom, ptBottom());
            emit(kRight, kTop, ptTop());
          }
          break;
        }
        case 6:
          emit(kBottom, kTop, ptTop());
          break;
        case 7:
          emit(kLeft, kTop, ptTop());
          break;
        case 8:
          emit(kTop, kLeft, ptLeft());
          break;
        case 9:
          emit(kTop, kBottom, ptBottom());
          break;
        case 10: {
          const center = (tl + tr + br + bl) * 0.25;
          if (center >= isoLevel) {
            emit(kTop, kRight, ptRight());
            emit(kBottom, kLeft, ptLeft());
          } else {
            emit(kTop, kLeft, ptLeft());
            emit(kBottom, kRight, ptRight());
          }
          break;
        }
        case 11:
          emit(kTop, kRight, ptRight());
          break;
        case 12:
          emit(kRight, kLeft, ptLeft());
          break;
        case 13:
          emit(kRight, kBottom, ptBottom());
          break;
        case 14:
          emit(kBottom, kLeft, ptLeft());
          break;
      }
    }
  }

  const visited = new Set<number>();
  const contours: Point[][] = [];

  for (const startKey of outMap.keys()) {
    if (visited.has(startKey)) continue;
    const loop: Point[] = [];
    let currKey = startKey;
    while (!visited.has(currKey)) {
      const edge = outMap.get(currKey);
      if (!edge) break;
      visited.add(currKey);
      loop.push(edge.pt);
      currKey = edge.toKey;
    }
    if (currKey === startKey && loop.length >= 4) {
      contours.push(dedupeContour(loop));
    }
  }

  const entries = subpixelContoursCache.get(scalarField) ?? [];
  entries.push({ width, height, isoLevel, outsideValue, contours });
  subpixelContoursCache.set(scalarField, entries);
  return contours.slice();
}
