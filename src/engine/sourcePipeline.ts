import {
  PreprocessingVersionRecord,
  RasterBuffer,
  SourcePixelFormat,
  SourceQualityDiagnostic,
  SourceRasterMetadata,
} from './types';

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  );
}

/**
 * Parses container-level image metadata (PNG IHDR/pHYs DPI & color type, JPEG APP0/SOF)
 * directly from uploaded raw file bytes without decoding/modifying pixel data.
 */
export function extractImageFileMetadata(
  bytes: Uint8Array,
  fileName?: string,
  mimeType?: string,
): Partial<SourceRasterMetadata> {
  const meta: Partial<SourceRasterMetadata> = {
    fileSizeBytes: bytes.byteLength,
    ...(fileName ? { fileName } : {}),
    ...(mimeType ? { mimeType } : {}),
  };

  // Check PNG signature: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 33 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const len = readUint32BE(bytes, offset);
      const type = String.fromCharCode(
        bytes[offset + 4],
        bytes[offset + 5],
        bytes[offset + 6],
        bytes[offset + 7],
      );
      const dataStart = offset + 8;
      if (dataStart + len + 4 > bytes.length) break;

      if (type === 'IHDR' && len >= 13) {
        const w = readUint32BE(bytes, dataStart);
        const h = readUint32BE(bytes, dataStart + 4);
        const colorType = bytes[dataStart + 9];
        const fmt: SourcePixelFormat =
          colorType === 0
            ? 'grayscale8'
            : colorType === 2
              ? 'rgb8'
              : colorType === 3
                ? 'indexed'
                : colorType === 4 || colorType === 6
                  ? 'rgba8'
                  : 'unknown';
        meta.originalWidth = w;
        meta.originalHeight = h;
        meta.aspectRatio = h > 0 ? w / h : 1;
        meta.pixelFormat = fmt;
      } else if (type === 'pHYs' && len >= 9) {
        const ppuX = readUint32BE(bytes, dataStart);
        const ppuY = readUint32BE(bytes, dataStart + 4);
        const unit = bytes[dataStart + 8];
        if (unit === 1 && ppuX > 0 && ppuY > 0) {
          // unit === 1 -> pixels per meter; 1 inch = 0.0254 m
          meta.dpiX = Math.round(ppuX * 0.0254);
          meta.dpiY = Math.round(ppuY * 0.0254);
        }
      } else if (type === 'IEND') {
        break;
      }
      offset += 12 + len;
    }
    return meta;
  }

  // Check JPEG signature: FF D8
  if (bytes.length >= 16 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset++;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segLen = readUint16BE(bytes, offset + 2);
      if (segLen < 2 || offset + 2 + segLen > bytes.length) break;
      const segStart = offset + 4;

      // APP0 JFIF
      if (
        marker === 0xe0 &&
        segLen >= 14 &&
        bytes[segStart] === 0x4a &&
        bytes[segStart + 1] === 0x46 &&
        bytes[segStart + 2] === 0x49 &&
        bytes[segStart + 3] === 0x46
      ) {
        const units = bytes[segStart + 7];
        const xDens = readUint16BE(bytes, segStart + 8);
        const yDens = readUint16BE(bytes, segStart + 10);
        if (units === 1 && xDens > 0 && yDens > 0) {
          meta.dpiX = xDens;
          meta.dpiY = yDens;
        } else if (units === 2 && xDens > 0 && yDens > 0) {
          meta.dpiX = Math.round(xDens * 2.54);
          meta.dpiY = Math.round(yDens * 2.54);
        }
      }

      // SOF0 / SOF1 / SOF2
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (segLen >= 8) {
          const h = readUint16BE(bytes, segStart + 1);
          const w = readUint16BE(bytes, segStart + 3);
          const comps = bytes[segStart + 5];
          meta.originalWidth = w;
          meta.originalHeight = h;
          meta.aspectRatio = h > 0 ? w / h : 1;
          meta.pixelFormat = comps === 1 ? 'grayscale8' : 'rgb8';
        }
      }

      offset += 2 + segLen;
    }
  }

  return meta;
}

export function buildImmutableSourceMetadata(
  source: RasterBuffer,
  override?: Partial<SourceRasterMetadata>,
): SourceRasterMetadata {
  const width = override?.originalWidth && override.originalWidth > 0 ? override.originalWidth : source.width;
  const height = override?.originalHeight && override.originalHeight > 0 ? override.originalHeight : source.height;
  return {
    originalWidth: width,
    originalHeight: height,
    pixelFormat: override?.pixelFormat ?? 'rgba8',
    dpiX: override?.dpiX ?? null,
    dpiY: override?.dpiY ?? null,
    aspectRatio: height > 0 ? Number((width / height).toFixed(6)) : 1,
    ...(override?.fileSizeBytes !== undefined ? { fileSizeBytes: override.fileSizeBytes } : {}),
    ...(override?.fileName ? { fileName: override.fileName } : {}),
    ...(override?.mimeType ? { mimeType: override.mimeType } : {}),
  };
}

/**
 * Builds a bounded global analysis proxy strictly for layout discovery, coarse mode detection,
 * bounding box localization, and diagnostics. Never overwrites or mutates the native RasterBuffer.
 */
export function buildGlobalAnalysisProxy(
  source: RasterBuffer,
  maxProxyDim = 1024,
): { raster: RasterBuffer; scaleFactor: number } {
  const { width, height, data } = source;
  const longest = Math.max(width, height);
  if (longest <= maxProxyDim) {
    return { raster: source, scaleFactor: 1 };
  }

  const scaleFactor = maxProxyDim / longest;
  const dstW = Math.max(16, Math.round(width * scaleFactor));
  const dstH = Math.max(16, Math.round(height * scaleFactor));
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  const xRatio = width / dstW;
  const yRatio = height / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(height, Math.max(sy0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(width, Math.max(sx0 + 1, Math.ceil((x + 1) * xRatio)));

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let count = 0;
      // Preserve dark thin lines via min-weighted box pooling blended with area average
      let minLum = 255;
      let minR = 255;
      let minG = 255;
      let minB = 255;
      let minA = 255;

      for (let sy = sy0; sy < sy1; sy++) {
        const rowOff = sy * width;
        for (let sx = sx0; sx < sx1; sx++) {
          const p = (rowOff + sx) * 4;
          const r = data[p];
          const g = data[p + 1];
          const b = data[p + 2];
          const a = data[p + 3];
          rSum += r;
          gSum += g;
          bSum += b;
          aSum += a;
          count++;
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          const compLum = lum * (a / 255) + 255 * (1 - a / 255);
          if (compLum < minLum) {
            minLum = compLum;
            minR = r;
            minG = g;
            minB = b;
            minA = a;
          }
        }
      }

      const avgR = rSum / count;
      const avgG = gSum / count;
      const avgB = bSum / count;
      const avgA = aSum / count;
      const avgLum = (0.299 * avgR + 0.587 * avgG + 0.114 * avgB) * (avgA / 255) + 255 * (1 - avgA / 255);
      // If a thin dark stroke fell inside this block, preserve ink visibility in proxy
      const darkWeight = avgLum - minLum > 35 ? 0.55 : 0;
      const d = (y * dstW + x) * 4;
      out[d] = Math.round(avgR * (1 - darkWeight) + minR * darkWeight);
      out[d + 1] = Math.round(avgG * (1 - darkWeight) + minG * darkWeight);
      out[d + 2] = Math.round(avgB * (1 - darkWeight) + minB * darkWeight);
      out[d + 3] = Math.round(avgA * (1 - darkWeight) + minA * darkWeight);
    }
  }

  return {
    raster: { width: dstW, height: dstH, data: out },
    scaleFactor,
  };
}

/**
 * Extracts a rectangular region from the immutable native RasterBuffer without altering pixels.
 */
export function cropRasterBuffer(
  source: RasterBuffer,
  x0: number,
  y0: number,
  cropW: number,
  cropH: number,
): RasterBuffer {
  const rx0 = Math.max(0, Math.min(source.width - 1, Math.floor(x0)));
  const ry0 = Math.max(0, Math.min(source.height - 1, Math.floor(y0)));
  const rx1 = Math.max(rx0 + 1, Math.min(source.width, Math.floor(x0 + cropW)));
  const ry1 = Math.max(ry0 + 1, Math.min(source.height, Math.floor(y0 + cropH)));
  const w = rx1 - rx0;
  const h = ry1 - ry0;
  const data = new Uint8ClampedArray(w * h * 4);

  for (let y = 0; y < h; y++) {
    const srcStart = ((ry0 + y) * source.width + rx0) * 4;
    const srcEnd = srcStart + w * 4;
    data.set(source.data.subarray(srcStart, srcEnd), y * w * 4);
  }

  return { width: w, height: h, data };
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Computes comprehensive source-quality diagnostics directly on the native raster
 * BEFORE thresholding, resampling, or enhancement.
 */
export function computeSourceQualityDiagnostic(
  source: RasterBuffer,
  options?: {
    metadataOverride?: Partial<SourceRasterMetadata>;
    resamplingUsed?: boolean;
    resamplingReason?: string;
    resamplingFactor?: number;
    sharpening?: boolean;
    sharpeningAmount?: number;
    smoothing?: boolean;
    smoothingRadiusPx?: number;
    shadingNormalized?: boolean;
    polarityInverted?: boolean;
    tilingUsed?: boolean;
    tileCount?: number;
    tileOverlapPx?: number;
    versions?: PreprocessingVersionRecord[];
  },
): SourceQualityDiagnostic {
  const { width, height, data } = source;
  const meta = buildImmutableSourceMetadata(source, options?.metadataOverride);
  const totalPixels = width * height;

  // Compute composited luminance efficiently; for massive rasters use bounded stride for histogram & bbox,
  // while measuring stroke runs on native scanlines.
  const stride = totalPixels > 2_500_000 ? Math.ceil(Math.sqrt(totalPixels / 1_600_000)) : 1;
  const hist = new Uint32Array(256);
  let histCount = 0;

  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  const lumAt = (x: number, y: number): number => {
    const p = (y * width + x) * 4;
    const a = data[p + 3] / 255;
    const r = data[p] * a + 255 * (1 - a);
    const g = data[p + 1] * a + 255 * (1 - a);
    const b = data[p + 2] * a + 255 * (1 - a);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  };

  for (let y = 0; y < height; y += stride) {
    for (let x = 0; x < width; x += stride) {
      const l = lumAt(x, y);
      const bin = Math.max(0, Math.min(255, Math.round(l)));
      hist[bin]++;
      histCount++;
      if (l < 215) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Fallback if bright-on-dark inverted input or almost empty canvas
  if (maxX < minX || maxY < minY) {
    minX = 0;
    minY = 0;
    maxX = width - 1;
    maxY = height - 1;
  } else if (stride > 1) {
    minX = Math.max(0, minX - stride);
    minY = Math.max(0, minY - stride);
    maxX = Math.min(width - 1, maxX + stride);
    maxY = Math.min(height - 1, maxY + stride);
  }

  const bboxW = Math.max(1, maxX - minX + 1);
  const bboxH = Math.max(1, maxY - minY + 1);

  // p05 and p95 percentiles for foreground/background contrast
  let p05 = 0;
  let p95 = 255;
  const t05 = Math.floor(histCount * 0.05);
  const t95 = Math.floor(histCount * 0.95);
  let acc = 0;
  let found05 = false;
  for (let b = 0; b < 256; b++) {
    acc += hist[b];
    if (!found05 && acc >= t05) {
      p05 = b;
      found05 = true;
    }
    if (acc >= t95) {
      p95 = b;
      break;
    }
  }
  const fgBgContrast = Number(clamp01((p95 - p05) / 255).toFixed(4));
  const midThresh = (p05 + p95) * 0.5;

  // Scan native-resolution rows/cols inside bbox to measure edge sharpness, compression ringing,
  // stroke widths, and smallest meaningful foreground-to-foreground gaps.
  const scanRows = Math.min(48, bboxH);
  const rowStep = Math.max(1, Math.floor(bboxH / scanRows));
  const strokeRuns: number[] = [];
  const gapRuns: number[] = [];

  let edgeSharpnessSum = 0;
  let edgeCount = 0;
  let ringSum = 0;
  let ringSamples = 0;

  for (let y = minY + 1; y < maxY; y += rowStep) {
    let runState: 'fg' | 'bg' | null = null;
    let runLen = 0;
    let sawFirstFg = false;

    for (let x = minX; x <= maxX; x++) {
      const l = lumAt(x, y);
      const isFg = l <= midThresh;

      if (x > minX && x < maxX) {
        const lPrev = lumAt(x - 1, y);
        const lNext = lumAt(x + 1, y);
        const grad = Math.abs(lNext - lPrev) * 0.5;
        if (grad > 12) {
          // Sharp step edge transitions have high |Δ| relative to local 5-px span contrast
          const lPrev2 = x >= minX + 2 ? lumAt(x - 2, y) : lPrev;
          const lNext2 = x <= maxX - 2 ? lumAt(x + 2, y) : lNext;
          const spanContrast = Math.max(25, Math.abs(lNext2 - lPrev2), Math.max(lPrev, lNext) - Math.min(lPrev, lNext));
          const stepGrad = Math.max(Math.abs(l - lPrev), Math.abs(lNext - l));
          edgeSharpnessSum += clamp01(stepGrad / spanContrast);
          edgeCount++;
        } else if (l >= 210 && l <= 253) {
          // Near-white subtle ringing / JPEG block noise
          const lap = Math.abs(2 * l - lPrev - lNext);
          if (lap >= 3) {
            ringSum += Math.min(1, lap / 32);
          }
          ringSamples++;
        } else if (l >= 253) {
          ringSamples++;
        }
      }

      const curState: 'fg' | 'bg' = isFg ? 'fg' : 'bg';
      if (runState === null) {
        runState = curState;
        runLen = 1;
        if (isFg) sawFirstFg = true;
      } else if (runState === curState) {
        runLen++;
      } else {
        if (runState === 'fg' && runLen >= 1 && runLen <= bboxW * 0.45) {
          strokeRuns.push(runLen);
        } else if (runState === 'bg' && sawFirstFg && runLen >= 1 && runLen <= bboxW * 0.45) {
          gapRuns.push(runLen);
        }
        runState = curState;
        runLen = 1;
        if (isFg) sawFirstFg = true;
      }
    }
  }

  // Also scan vertical columns so horizontal strokes/bridges are captured accurately
  const scanCols = Math.min(48, bboxW);
  const colStep = Math.max(1, Math.floor(bboxW / scanCols));
  for (let x = minX + 1; x < maxX; x += colStep) {
    let runState: 'fg' | 'bg' | null = null;
    let runLen = 0;
    let sawFirstFg = false;

    for (let y = minY; y <= maxY; y++) {
      const l = lumAt(x, y);
      const curState: 'fg' | 'bg' = l <= midThresh ? 'fg' : 'bg';
      if (runState === null) {
        runState = curState;
        runLen = 1;
        if (curState === 'fg') sawFirstFg = true;
      } else if (runState === curState) {
        runLen++;
      } else {
        if (runState === 'fg' && runLen >= 1 && runLen <= bboxH * 0.45) {
          strokeRuns.push(runLen);
        } else if (runState === 'bg' && sawFirstFg && runLen >= 1 && runLen <= bboxH * 0.45) {
          gapRuns.push(runLen);
        }
        runState = curState;
        runLen = 1;
        if (curState === 'fg') sawFirstFg = true;
      }
    }
  }

  strokeRuns.sort((a, b) => a - b);
  gapRuns.sort((a, b) => a - b);

  const strokeMin = strokeRuns.length > 0 ? strokeRuns[0] : 0;
  const strokeMed = strokeRuns.length > 0 ? strokeRuns[Math.floor(strokeRuns.length * 0.5)] : 0;
  const strokeMax =
    strokeRuns.length > 0 ? strokeRuns[Math.min(strokeRuns.length - 1, Math.floor(strokeRuns.length * 0.9))] : 0;

  // Filter out 1px isolated anti-aliasing speckles when estimating smallest meaningful gap if rich gaps exist
  const filteredGaps = gapRuns.filter((g) => g >= 2);
  const smallestMeaningfulGapPx =
    filteredGaps.length > 0 ? filteredGaps[0] : gapRuns.length > 0 ? gapRuns[0] : 0;

  const estimatedEdgeSharpness =
    edgeCount > 0 ? Number(clamp01(edgeSharpnessSum / edgeCount).toFixed(4)) : 1;
  const compressionArtifacts =
    ringSamples > 0 ? Number(clamp01((ringSum / ringSamples) * 3.5).toFixed(4)) : 0;

  const versions: PreprocessingVersionRecord[] = options?.versions ?? [
    {
      id: 'native',
      label: 'Original Native Raster (Immutable)',
      width,
      height,
      scaleFactor: 1,
      sharpenApplied: false,
      sharpenAmount: 0,
      smoothingRadiusPx: 0,
      purpose: 'Reference pixels preserved losslessly for geometry extraction & tiling',
    },
  ];

  return {
    sourceResolution: {
      width,
      height,
      megapixels: Number(((width * height) / 1_000_000).toFixed(3)),
    },
    effectiveDesignResolution: {
      width: bboxW,
      height: bboxH,
      megapixels: Number(((bboxW * bboxH) / 1_000_000).toFixed(3)),
      bboxPx: { x: minX, y: minY, w: bboxW, h: bboxH },
    },
    estimatedEdgeSharpness,
    fgBgContrast,
    estimatedStrokeWidthRangePx: {
      min: strokeMin,
      median: strokeMed,
      max: strokeMax,
    },
    smallestMeaningfulGapPx,
    compressionArtifacts,
    resamplingUsed: options?.resamplingUsed ?? false,
    resamplingReason: options?.resamplingReason ?? 'none (1:1 native resolution preserved)',
    resamplingFactor: options?.resamplingFactor ?? 1,
    enhancementApplied: {
      sharpening: options?.sharpening ?? false,
      sharpeningAmount: options?.sharpeningAmount ?? 0,
      smoothing: options?.smoothing ?? false,
      smoothingRadiusPx: options?.smoothingRadiusPx ?? 0,
      shadingNormalized: options?.shadingNormalized ?? false,
      polarityInverted: options?.polarityInverted ?? false,
    },
    tilingUsed: options?.tilingUsed ?? false,
    tileCount: options?.tileCount ?? 1,
    tileOverlapPx: options?.tileOverlapPx ?? 0,
    metadata: meta,
    versions,
  };
}
