import { validateCamManufacturabilityFromDocument } from './camValidator';
import {
  buildGlobalAnalysisProxy,
  computeSourceQualityDiagnostic,
  cropRasterBuffer,
} from './sourcePipeline';
import { formatCoord } from './svgPostprocess';
import {
  CncCircle,
  CncLayerName,
  CncPath,
  CncPreprocessResult,
  CncVectorResult,
  DualViewPayload,
  EngineMode,
  Point,
  PreprocessingVersionRecord,
  RasterBuffer,
  ResolvedMode,
  SourceQualityDiagnostic,
  TilingSummary,
  VectorizeOptions,
} from './types';
import {
  buildVectorDocument,
  CircleEntity,
  CompoundPathEntity,
  ContourEntity,
  contourSegmentsToSvgD,
  countDocumentPrimitives,
  EntityBoundsMm,
  GlyphEntity,
  importSvgToVectorDocument,
  offsetPrimitiveEntity,
  PrimitiveGeometryEntity,
  resolveWorldPrimitives,
  sampleContourToPoints,
  serializeVectorDocumentToSvg,
  VectorDocument,
  computePrimitiveBoundsMm,
} from './vectorDocument';

export interface TileRectPx {
  index: number;
  x0: number;
  y0: number;
  w: number;
  h: number;
  leftClipped: boolean;
  topClipped: boolean;
  rightClipped: boolean;
  bottomClipped: boolean;
}

export type TileVectorizeRunner = (
  source: RasterBuffer,
  targetWidthMm: number,
  mode: EngineMode,
  cachedPreprocessed: CncPreprocessResult | undefined,
  options: VectorizeOptions,
) => CncVectorResult;

/**
 * Offsets all absolute coordinates in an SVG path `d` string by `(dxMm, dyMm)`.
 * Kept exported for external utilities; internal tiling uses canonical `offsetPrimitiveEntity`.
 */
export function offsetSvgPathD(
  d: string,
  dxMm: number,
  dyMm: number,
  decimals = 3,
): string {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return d;

  const out: string[] = [];
  let i = 0;
  let cmd = '';
  let isFirstMove = true;

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[a-zA-Z]$/.test(t)) {
      cmd = t;
      out.push(cmd);
      i++;
      continue;
    }

    const uc = cmd.toUpperCase();
    const isRel = cmd === cmd.toLowerCase();

    if (uc === 'M' || uc === 'L' || uc === 'T') {
      const x = parseFloat(tokens[i++]);
      const y = parseFloat(tokens[i++]);
      if (!isRel || (uc === 'M' && isFirstMove)) {
        out.push(formatCoord(x + dxMm, decimals), formatCoord(y + dyMm, decimals));
      } else {
        out.push(formatCoord(x, decimals), formatCoord(y, decimals));
      }
      if (uc === 'M') {
        isFirstMove = false;
        cmd = isRel ? 'l' : 'L';
      }
    } else if (uc === 'H') {
      const x = parseFloat(tokens[i++]);
      out.push(formatCoord(isRel ? x : x + dxMm, decimals));
    } else if (uc === 'V') {
      const y = parseFloat(tokens[i++]);
      out.push(formatCoord(isRel ? y : y + dyMm, decimals));
    } else if (uc === 'C') {
      const x1 = parseFloat(tokens[i++]);
      const y1 = parseFloat(tokens[i++]);
      const x2 = parseFloat(tokens[i++]);
      const y2 = parseFloat(tokens[i++]);
      const x = parseFloat(tokens[i++]);
      const y = parseFloat(tokens[i++]);
      if (isRel) {
        out.push(
          formatCoord(x1, decimals),
          formatCoord(y1, decimals),
          formatCoord(x2, decimals),
          formatCoord(y2, decimals),
          formatCoord(x, decimals),
          formatCoord(y, decimals),
        );
      } else {
        out.push(
          formatCoord(x1 + dxMm, decimals),
          formatCoord(y1 + dyMm, decimals),
          formatCoord(x2 + dxMm, decimals),
          formatCoord(y2 + dyMm, decimals),
          formatCoord(x + dxMm, decimals),
          formatCoord(y + dyMm, decimals),
        );
      }
    } else if (uc === 'S' || uc === 'Q') {
      const x1 = parseFloat(tokens[i++]);
      const y1 = parseFloat(tokens[i++]);
      const x = parseFloat(tokens[i++]);
      const y = parseFloat(tokens[i++]);
      if (isRel) {
        out.push(
          formatCoord(x1, decimals),
          formatCoord(y1, decimals),
          formatCoord(x, decimals),
          formatCoord(y, decimals),
        );
      } else {
        out.push(
          formatCoord(x1 + dxMm, decimals),
          formatCoord(y1 + dyMm, decimals),
          formatCoord(x + dxMm, decimals),
          formatCoord(y + dyMm, decimals),
        );
      }
    } else if (uc === 'A') {
      const rx = parseFloat(tokens[i++]);
      const ry = parseFloat(tokens[i++]);
      const rot = parseFloat(tokens[i++]);
      const large = parseFloat(tokens[i++]);
      const sweep = parseFloat(tokens[i++]);
      const x = parseFloat(tokens[i++]);
      const y = parseFloat(tokens[i++]);
      out.push(
        formatCoord(rx, decimals),
        formatCoord(ry, decimals),
        formatCoord(rot, decimals),
        String(large),
        String(sweep),
        formatCoord(isRel ? x : x + dxMm, decimals),
        formatCoord(isRel ? y : y + dyMm, decimals),
      );
    } else {
      out.push(tokens[i++]);
    }
  }

  return out.join(' ');
}

interface ParsedSvgGeometry {
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
}

/**
 * Legacy SVG inspection helper retained for compatibility with external callers/tests.
 * Delegates cleanly through `importSvgToVectorDocument`; never called inside the raster-to-vector pipeline.
 */
export function parseCncSvgGeometry(svgXml: string): ParsedSvgGeometry {
  const doc = importSvgToVectorDocument(svgXml);
  const out: ParsedSvgGeometry = {
    outerCircles: [],
    outerPaths: [],
    pocketCircles: [],
    pocketPaths: [],
    centerlinePaths: [],
  };
  for (const ent of resolveWorldPrimitives(doc)) {
    const gid = ent.layer;
    if (ent.kind === 'circle') {
      const c: CncCircle = {
        cx: ent.cx,
        cy: ent.cy,
        r: ent.r,
        layer: gid,
        ...(ent.manufacturing.fill ? { fill: ent.manufacturing.fill } : {}),
        ...(ent.manufacturing.dashed ? { dashed: true } : {}),
      };
      if (gid === 'inner_pockets' || gid === 'holes') out.pocketCircles.push(c);
      else out.outerCircles.push(c);
      continue;
    }

    let d = '';
    if (ent.kind === 'contour') {
      d = contourSegmentsToSvgD(ent.segments, ent.closed, doc.decimals);
    } else if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
      d = ent.subpaths
        .map((sp) => contourSegmentsToSvgD(sp.segments, sp.closed, doc.decimals))
        .filter(Boolean)
        .join(' ');
    } else if (ent.kind === 'line') {
      d = contourSegmentsToSvgD([{ kind: 'line', from: ent.from, to: ent.to }], false, doc.decimals);
    } else if (ent.kind === 'circular_arc') {
      d = contourSegmentsToSvgD(
        [
          {
            kind: 'circular_arc',
            from: ent.from,
            to: ent.to,
            cx: ent.cx,
            cy: ent.cy,
            r: ent.r,
            largeArc: ent.largeArc,
            sweep: ent.sweep,
            startAngleRad: ent.startAngleRad,
            endAngleRad: ent.endAngleRad,
          },
        ],
        false,
        doc.decimals,
      );
    }
    if (!d) continue;
    const p: CncPath = {
      d,
      layer: gid,
      ...(ent.manufacturing.fill ? { fill: ent.manufacturing.fill } : {}),
      ...(ent.manufacturing.fillRule ? { fillRule: ent.manufacturing.fillRule } : {}),
      ...(ent.manufacturing.dashed ? { dashed: true } : {}),
    };
    if (gid === 'centerlines_score' || gid === 'centerlines' || gid === 'features') {
      out.centerlinePaths.push(p);
    } else if (gid === 'inner_pockets' || gid === 'holes') {
      out.pocketPaths.push(p);
    } else {
      out.outerPaths.push(p);
    }
  }
  return out;
}

/**
 * Generates overlapping tile grid covering active design bounds inside native image dimensions.
 */
export function buildOverlappingTiles(
  width: number,
  height: number,
  bboxPx: { x: number; y: number; w: number; h: number },
  tileSizePx = 1500,
  overlapPx = 200,
): TileRectPx[] {
  const pad = 32;
  const rx0 = Math.max(0, bboxPx.x - pad);
  const ry0 = Math.max(0, bboxPx.y - pad);
  const rx1 = Math.min(width, bboxPx.x + bboxPx.w + pad);
  const ry1 = Math.min(height, bboxPx.y + bboxPx.h + pad);

  const safeTile = Math.max(384, tileSizePx);
  const safeOverlap = Math.max(64, Math.min(Math.floor(safeTile * 0.35), overlapPx));
  const step = Math.max(128, safeTile - safeOverlap);

  const xs: number[] = [];
  for (let x = rx0; x < rx1; x += step) {
    const clampedX = Math.max(0, Math.min(x, Math.max(0, width - safeTile)));
    if (xs.length === 0 || xs[xs.length - 1] !== clampedX) xs.push(clampedX);
    if (clampedX + safeTile >= rx1) break;
  }
  const ys: number[] = [];
  for (let y = ry0; y < ry1; y += step) {
    const clampedY = Math.max(0, Math.min(y, Math.max(0, height - safeTile)));
    if (ys.length === 0 || ys[ys.length - 1] !== clampedY) ys.push(clampedY);
    if (clampedY + safeTile >= ry1) break;
  }

  const tiles: TileRectPx[] = [];
  let idx = 0;
  for (const y0 of ys) {
    const h = Math.min(safeTile, height - y0);
    for (const x0 of xs) {
      const w = Math.min(safeTile, width - x0);
      tiles.push({
        index: idx++,
        x0,
        y0,
        w,
        h,
        leftClipped: x0 > 0,
        topClipped: y0 > 0,
        rightClipped: x0 + w < width,
        bottomClipped: y0 + h < height,
      });
    }
  }
  return tiles;
}

function tileHasForegroundActivity(source: RasterBuffer, tile: TileRectPx): boolean {
  const { width, data } = source;
  const xEnd = tile.x0 + tile.w;
  const yEnd = tile.y0 + tile.h;
  let minLum = 255;
  let maxLum = 0;
  for (let y = tile.y0; y < yEnd; y += 6) {
    const row = y * width;
    for (let x = tile.x0; x < xEnd; x += 6) {
      const p = (row + x) * 4;
      const a = data[p + 3] / 255;
      const r = data[p] * a + 255 * (1 - a);
      const g = data[p + 1] * a + 255 * (1 - a);
      const b = data[p + 2] * a + 255 * (1 - a);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < minLum) minLum = lum;
      if (lum > maxLum) maxLum = lum;
      if (maxLum - minLum > 35) return true;
    }
  }
  return maxLum - minLum > 25;
}

function touchesClippedTileBorderMm(
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  tile: TileRectPx,
  scaleMm: number,
  tolMm: number,
): boolean {
  const tMinX = tile.x0 * scaleMm;
  const tMinY = tile.y0 * scaleMm;
  const tMaxX = (tile.x0 + tile.w) * scaleMm;
  const tMaxY = (tile.y0 + tile.h) * scaleMm;
  if (tile.leftClipped && bounds.minX <= tMinX + tolMm) return true;
  if (tile.topClipped && bounds.minY <= tMinY + tolMm) return true;
  if (tile.rightClipped && bounds.maxX >= tMaxX - tolMm) return true;
  if (tile.bottomClipped && bounds.maxY >= tMaxY - tolMm) return true;
  return false;
}

function isCenterlineLayer(layer: CncLayerName): boolean {
  return layer === 'centerlines_score' || layer === 'centerlines' || layer === 'features';
}

function sampleEntityPolyPoints(ent: PrimitiveGeometryEntity): Point[] {
  if (ent.kind === 'contour') {
    return sampleContourToPoints(ent, 12);
  }
  if (ent.kind === 'compound_path' || ent.kind === 'glyph') {
    return ent.subpaths.length > 0 ? sampleContourToPoints(ent.subpaths[0], 12) : [];
  }
  if (ent.kind === 'line') {
    return [ent.from, ent.to];
  }
  if (ent.kind === 'circle') {
    return [
      { x: ent.cx, y: ent.cy },
      { x: ent.cx + ent.r * 0.5, y: ent.cy },
    ];
  }
  return [];
}

function withEntityLayer(
  ent: PrimitiveGeometryEntity,
  layer: CncLayerName,
): PrimitiveGeometryEntity {
  const opType =
    layer === 'outer_perimeter' || layer === 'outer_profile'
      ? 'cut_outer'
      : layer === 'inner_pockets' || layer === 'holes'
        ? 'cut_inner'
        : 'score';
  const kerfSide = opType === 'cut_outer' ? 'outside' : opType === 'cut_inner' ? 'inside' : 'center';
  const role =
    ent.semantic?.isTypography
      ? 'typography'
      : layer === 'outer_perimeter' || layer === 'outer_profile'
        ? 'outer_boundary'
        : layer === 'inner_pockets' || layer === 'holes'
          ? ent.kind === 'circle'
            ? 'hole'
            : 'inner_pocket'
          : 'score';
  return {
    ...ent,
    layer,
    semantic: {
      ...ent.semantic,
      role,
    },
    manufacturing: {
      ...ent.manufacturing,
      layer,
      operationType: opType,
      kerfSide,
    },
  };
}

/**
 * Processes oversized native rasters (> maxDirectPx) via overlapping native-resolution tiles
 * guided by a fast global analysis proxy, keeping canonical `VectorDocument` coordinates in mm,
 * eliminating tile-cut artifacts, deduplicating overlap geometry, and retaining spanning perimeters seamlessly.
 */
export function vectorizeTiledNative(params: {
  source: RasterBuffer;
  targetWidthMm: number;
  mode: EngineMode;
  options: VectorizeOptions;
  vectorizeTileFn: TileVectorizeRunner;
}): CncVectorResult {
  const t0 = performance.now();
  const { source, targetWidthMm, mode, options, vectorizeTileFn } = params;
  const W = source.width;
  const H = source.height;
  const globalScaleMm = targetWidthMm / W;
  const heightMm = H * globalScaleMm;

  const preDiagnostic = computeSourceQualityDiagnostic(source, {
    metadataOverride: options.sourceMetadata,
  });

  const tileSizePx = Math.max(384, options.tileSizePx ?? 1500);
  const tileOverlapPx = Math.max(80, options.tileOverlapPx ?? 200);
  const kerfMm = Math.max(0.05, options.kerfMm ?? 0.2);
  const minBridgeMm = Math.max(0.1, options.minBridgeMm ?? 1.0);
  const minHoleMm = Math.max(0.1, options.minHoleMm ?? 0.8);

  // 1. Bounded low-res proxy strictly for global mode routing, coarse bounds & spanning perimeter continuity
  const proxy = buildGlobalAnalysisProxy(source, 1024);
  const proxyResult = vectorizeTileFn(proxy.raster, targetWidthMm, mode, undefined, {
    ...options,
    preserveNativeResolution: false,
    skipResampling: true,
    maxDirectPx: 99999,
    enableTiling: false,
    _insideTileRun: true,
    _skipDualView: true,
  });
  const resolvedMode: ResolvedMode = proxyResult.resolvedMode;
  const decimals = resolvedMode === 'contour_logo' ? 2 : 3;

  // 2. Partition active design region into overlapping native-resolution tiles
  const allTiles = buildOverlappingTiles(
    W,
    H,
    preDiagnostic.effectiveDesignResolution.bboxPx,
    tileSizePx,
    tileOverlapPx,
  );
  const activeTiles = allTiles.filter((t) => tileHasForegroundActivity(source, t));
  const tilesToRun = activeTiles.length > 0 ? activeTiles : allTiles;

  const borderTolMm = Math.max(0.2, 2.5 * globalScaleMm);
  const tileSafeCenterDist = (tile: TileRectPx, xMm: number, yMm: number) => {
    const cxMm = (tile.x0 + tile.w * 0.5) * globalScaleMm;
    const cyMm = (tile.y0 + tile.h * 0.5) * globalScaleMm;
    return Math.hypot(xMm - cxMm, yMm - cyMm);
  };

  interface RankedCircle {
    entity: CircleEntity;
    distToTileCenter: number;
  }
  interface RankedClosed {
    entity: ContourEntity | CompoundPathEntity | GlyphEntity;
    bounds: EntityBoundsMm;
    pts: Point[];
    distToTileCenter: number;
    fromProxySpan: boolean;
  }
  interface RankedCenterline {
    entity: PrimitiveGeometryEntity;
    bounds: EntityBoundsMm;
    distToTileCenter: number;
  }

  const candidateCircles: RankedCircle[] = [];
  const candidateClosedPaths: RankedClosed[] = [];
  const candidateCenterlines: RankedCenterline[] = [];

  let tileNoiseSum = 0;
  let lastPreprocessed: CncPreprocessResult = proxyResult.preprocessed;

  for (let tileIdx = 0; tileIdx < tilesToRun.length; tileIdx++) {
    const tile = tilesToRun[tileIdx];
    const tileBuf = cropRasterBuffer(source, tile.x0, tile.y0, tile.w, tile.h);
    const tileWidthMm = tile.w * globalScaleMm;
    const dxMm = tile.x0 * globalScaleMm;
    const dyMm = tile.y0 * globalScaleMm;

    const tileRes = vectorizeTileFn(tileBuf, tileWidthMm, resolvedMode, undefined, {
      ...options,
      preserveNativeResolution: true,
      skipResampling: true,
      enableTiling: false,
      _insideTileRun: true,
      _skipDualView: true,
    });
    lastPreprocessed = tileRes.preprocessed;
    tileNoiseSum += tileRes.filteredNoiseCount;

    const tileDoc = tileRes.document ?? importSvgToVectorDocument(tileRes.svg);
    const tilePrimitives = resolveWorldPrimitives(tileDoc);

    for (const ent of tilePrimitives) {
      const shiftedEnt = offsetPrimitiveEntity(ent, dxMm, dyMm);
      const bounds = computePrimitiveBoundsMm(shiftedEnt);
      const globalEnt = {
        ...shiftedEnt,
        sourceRegion: {
          xPx: ent.sourceRegion ? tile.x0 + ent.sourceRegion.xPx : Math.max(0, Math.round(bounds.minX / Math.max(1e-6, globalScaleMm))),
          yPx: ent.sourceRegion ? tile.y0 + ent.sourceRegion.yPx : Math.max(0, Math.round(bounds.minY / Math.max(1e-6, globalScaleMm))),
          wPx: ent.sourceRegion ? ent.sourceRegion.wPx : Math.max(1, Math.round((bounds.maxX - bounds.minX) / Math.max(1e-6, globalScaleMm))),
          hPx: ent.sourceRegion ? ent.sourceRegion.hPx : Math.max(1, Math.round((bounds.maxY - bounds.minY) / Math.max(1e-6, globalScaleMm))),
          xMm: Number(bounds.minX.toFixed(3)),
          yMm: Number(bounds.minY.toFixed(3)),
          wMm: Number(Math.max(0, bounds.maxX - bounds.minX).toFixed(3)),
          hMm: Number(Math.max(0, bounds.maxY - bounds.minY).toFixed(3)),
          tileIndex: tileIdx,
        },
      };

      if (globalEnt.kind === 'circle') {
        if (touchesClippedTileBorderMm(bounds, tile, globalScaleMm, borderTolMm)) {
          continue;
        }
        candidateCircles.push({
          entity: globalEnt,
          distToTileCenter: tileSafeCenterDist(tile, globalEnt.cx, globalEnt.cy),
        });
        continue;
      }

      if (isCenterlineLayer(globalEnt.layer)) {
        if (
          touchesClippedTileBorderMm(bounds, tile, globalScaleMm, borderTolMm) &&
          Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY) <
            tileOverlapPx * globalScaleMm * 0.45
        ) {
          continue;
        }
        candidateCenterlines.push({
          entity: globalEnt,
          bounds,
          distToTileCenter: tileSafeCenterDist(tile, bounds.cx, bounds.cy),
        });
        continue;
      }

      if (
        globalEnt.kind === 'contour' ||
        globalEnt.kind === 'compound_path' ||
        globalEnt.kind === 'glyph'
      ) {
        if (touchesClippedTileBorderMm(bounds, tile, globalScaleMm, borderTolMm)) {
          continue;
        }
        candidateClosedPaths.push({
          entity: globalEnt,
          bounds,
          pts: sampleEntityPolyPoints(globalEnt),
          distToTileCenter: tileSafeCenterDist(tile, bounds.cx, bounds.cy),
          fromProxySpan: false,
        });
      }
    }
  }

  // 3. Recover any spanning outer/large contours that exceeded single-tile dimensions from global proxy
  const proxyDoc = proxyResult.document ?? importSvgToVectorDocument(proxyResult.svg);
  const proxyPrimitives = resolveWorldPrimitives(proxyDoc);
  const spanThresholdMm = (tileSizePx - tileOverlapPx * 1.1) * globalScaleMm;

  for (const ent of proxyPrimitives) {
    if (ent.kind === 'circle') {
      if (ent.r * 2 >= spanThresholdMm * 0.85) {
        candidateCircles.push({ entity: ent, distToTileCenter: Infinity });
      }
    } else if (
      !isCenterlineLayer(ent.layer) &&
      (ent.kind === 'contour' || ent.kind === 'compound_path' || ent.kind === 'glyph')
    ) {
      const b = computePrimitiveBoundsMm(ent);
      const span = Math.max(b.maxX - b.minX, b.maxY - b.minY);
      if (span >= spanThresholdMm * 0.72 || b.areaApprox >= targetWidthMm * heightMm * 0.25) {
        candidateClosedPaths.push({
          entity: ent,
          bounds: b,
          pts: sampleEntityPolyPoints(ent),
          distToTileCenter: Infinity,
          fromProxySpan: true,
        });
      }
    }
  }

  // 4. Overlap Deduplication (prioritize features closest to native tile center, then proxy spans)
  candidateCircles.sort((a, b) => a.distToTileCenter - b.distToTileCenter);
  candidateClosedPaths.sort((a, b) => a.distToTileCenter - b.distToTileCenter);
  candidateCenterlines.sort((a, b) => a.distToTileCenter - b.distToTileCenter);

  const dedupeTolMm = Math.max(0.25, 3.0 * globalScaleMm);
  let deduplicatedContours = 0;

  const finalCircles: CircleEntity[] = [];
  for (const item of candidateCircles) {
    const dup = finalCircles.some(
      (existing) =>
        Math.hypot(existing.cx - item.entity.cx, existing.cy - item.entity.cy) <= dedupeTolMm &&
        Math.abs(existing.r - item.entity.r) <= dedupeTolMm,
    );
    if (dup) {
      deduplicatedContours++;
      continue;
    }
    finalCircles.push(item.entity);
  }

  const finalClosed: Array<{
    entity: ContourEntity | CompoundPathEntity | GlyphEntity;
    bounds: EntityBoundsMm;
    pts: Point[];
  }> = [];
  for (const item of candidateClosedPaths) {
    const bw = item.bounds.maxX - item.bounds.minX;
    const bh = item.bounds.maxY - item.bounds.minY;
    const dup = finalClosed.some((existing) => {
      const ew = existing.bounds.maxX - existing.bounds.minX;
      const eh = existing.bounds.maxY - existing.bounds.minY;
      return (
        Math.hypot(existing.bounds.cx - item.bounds.cx, existing.bounds.cy - item.bounds.cy) <=
          Math.max(dedupeTolMm, Math.min(bw, bh) * 0.08) &&
        Math.abs(ew - bw) <= Math.max(dedupeTolMm, bw * 0.08) &&
        Math.abs(eh - bh) <= Math.max(dedupeTolMm, bh * 0.08)
      );
    });
    if (dup) {
      deduplicatedContours++;
      continue;
    }
    finalClosed.push({ entity: item.entity, bounds: item.bounds, pts: item.pts });
  }

  const finalCenterlines: PrimitiveGeometryEntity[] = [];
  const seenCl = new Set<string>();
  for (const item of candidateCenterlines) {
    const key = `${Math.round(item.bounds.cx * 4)}:${Math.round(item.bounds.cy * 4)}:${Math.round((item.bounds.maxX - item.bounds.minX) * 4)}:${Math.round((item.bounds.maxY - item.bounds.minY) * 4)}`;
    if (seenCl.has(key)) {
      deduplicatedContours++;
      continue;
    }
    seenCl.add(key);
    finalCenterlines.push(item.entity);
  }

  // 5. Recompute Global Containment Hierarchy across merged circles & closed paths
  type ClosedHolder =
    | {
        kind: 'circle';
        entity: CircleEntity;
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        cx: number;
        cy: number;
        areaMm2: number;
        pts: Point[];
      }
    | {
        kind: 'path';
        entity: ContourEntity | CompoundPathEntity | GlyphEntity;
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        cx: number;
        cy: number;
        areaMm2: number;
        pts: Point[];
      };

  const closedEntities: ClosedHolder[] = [
    ...finalCircles.map((c): ClosedHolder => ({
      kind: 'circle',
      entity: c,
      minX: c.cx - c.r,
      minY: c.cy - c.r,
      maxX: c.cx + c.r,
      maxY: c.cy + c.r,
      cx: c.cx,
      cy: c.cy,
      areaMm2: Math.PI * c.r * c.r,
      pts: [
        { x: c.cx, y: c.cy },
        { x: c.cx + c.r * 0.5, y: c.cy },
      ],
    })),
    ...finalClosed.map(({ entity, bounds, pts }): ClosedHolder => ({
      kind: 'path',
      entity,
      minX: bounds.minX,
      minY: bounds.minY,
      maxX: bounds.maxX,
      maxY: bounds.maxY,
      cx: bounds.cx,
      cy: bounds.cy,
      areaMm2: Math.max(bounds.areaApprox, (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY) * 0.25),
      pts,
    })),
  ];

  closedEntities.sort((a, b) => b.areaMm2 - a.areaMm2);
  const bboxEps = Math.max(0.15, 1.5 * globalScaleMm);

  const entityEnclosedBy = (inner: ClosedHolder, outer: ClosedHolder): boolean => {
    if (
      inner.minX < outer.minX - bboxEps ||
      inner.maxX > outer.maxX + bboxEps ||
      inner.minY < outer.minY - bboxEps ||
      inner.maxY > outer.maxY + bboxEps
    ) {
      return false;
    }
    const outerSpan = (outer.maxX - outer.minX) * (outer.maxY - outer.minY);
    const innerSpan = (inner.maxX - inner.minX) * (inner.maxY - inner.minY);
    if (outerSpan <= innerSpan * 1.01) return false;

    const probes: Point[] = [];
    if (inner.pts.length > 0) {
      probes.push(inner.pts[0]);
      if (inner.pts.length >= 3) probes.push(inner.pts[Math.floor(inner.pts.length * 0.5)]);
    }
    probes.push({ x: inner.cx, y: inner.cy });

    if (outer.kind === 'circle') {
      return probes.some(
        (p) => Math.hypot(p.x - outer.entity.cx, p.y - outer.entity.cy) < outer.entity.r,
      );
    }
    if (outer.pts.length < 3) return false;
    const pointInPoly = (pt: Point, poly: Point[]): boolean => {
      let inside = false;
      for (let pi = 0, pj = poly.length - 1; pi < poly.length; pj = pi++) {
        const xi = poly[pi].x;
        const yi = poly[pi].y;
        const xj = poly[pj].x;
        const yj = poly[pj].y;
        const intersect = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-12) + xi;
        if (intersect) inside = !inside;
      }
      return inside;
    };
    return probes.some((p) => pointInPoly(p, outer.pts));
  };

  let outerEntities: PrimitiveGeometryEntity[] = [];
  let pocketEntities: PrimitiveGeometryEntity[] = [];

  for (let i = 0; i < closedEntities.length; i++) {
    const item = closedEntities[i];
    let depth = 0;
    for (let j = 0; j < i; j++) {
      if (entityEnclosedBy(item, closedEntities[j])) {
        depth++;
      }
    }
    const layer: CncLayerName = depth % 2 === 0 ? 'outer_perimeter' : 'inner_pockets';
    const updated = withEntityLayer(item.entity, layer);
    if (layer === 'outer_perimeter') outerEntities.push(updated);
    else pocketEntities.push(updated);
  }

  const contourFilter = options.contourFilter ?? 'all';
  if (contourFilter === 'outer_only') {
    pocketEntities = [];
  } else if (contourFilter === 'inner_only') {
    outerEntities = [];
  }

  const mergedEntities: PrimitiveGeometryEntity[] = [
    ...outerEntities.map((e, idx) => ({ ...e, id: `tile-outer-${idx + 1}` })),
    ...pocketEntities.map((e, idx) => ({ ...e, id: `tile-pocket-${idx + 1}` })),
    ...finalCenterlines.map((e, idx) => ({ ...withEntityLayer(e, 'centerlines_score'), id: `tile-cl-${idx + 1}` })),
  ];

  const widthMmRounded = Number(formatCoord(targetWidthMm, decimals));
  const heightMmRounded = Number(formatCoord(heightMm, decimals));

  const document: VectorDocument = buildVectorDocument({
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    decimals,
    solidContour: proxyDoc.solidContour,
    entities: mergedEntities,
    metadata: {
      resolvedMode,
      isLineArt: proxyResult.isLineArt,
      hollowTextDetected: proxyResult.hollowTextDetected,
      symmetryMode: options.symmetryMode ?? 'none',
      tileRepeatApplied: false,
      filteredNoiseCount: tileNoiseSum,
      autoGridDetected: null,
    },
  });

  const svg = serializeVectorDocumentToSvg(document);
  const counts = countDocumentPrimitives(document);

  const validation = validateCamManufacturabilityFromDocument({
    document,
    kerfMm,
    minBridgeMm,
    minHoleMm,
    isFilledGraphicMode: resolvedMode === 'contour_logo',
  });

  const versions: PreprocessingVersionRecord[] = [
    ...preDiagnostic.versions,
    {
      id: 'global_proxy',
      label: 'Bounded Global Analysis Proxy',
      width: proxy.raster.width,
      height: proxy.raster.height,
      scaleFactor: Number(proxy.scaleFactor.toFixed(4)),
      sharpenApplied: false,
      sharpenAmount: 0,
      smoothingRadiusPx: 0,
      purpose: 'Global mode classification, design bounding box & spanning outer frame continuity',
    },
    {
      id: 'tiled_native',
      label: `Overlapping Native Tiles (${tilesToRun.length} active of ${allTiles.length})`,
      width: W,
      height: H,
      scaleFactor: 1,
      sharpenApplied: Boolean(lastPreprocessed.sharpeningApplied),
      sharpenAmount: lastPreprocessed.sharpeningAmount ?? 0,
      smoothingRadiusPx: lastPreprocessed.smoothingRadiusPx,
      purpose: `1:1 native detail extraction with ${tileOverlapPx}px overlap merging`,
    },
  ];

  const sourceDiagnostic: SourceQualityDiagnostic = {
    ...preDiagnostic,
    resamplingUsed: false,
    resamplingReason: `none (native 1:1 overlapping tiles: ${tilesToRun.length} active @ ${tileSizePx}px / ${tileOverlapPx}px overlap)`,
    resamplingFactor: 1,
    enhancementApplied: {
      sharpening: Boolean(lastPreprocessed.sharpeningApplied),
      sharpeningAmount: lastPreprocessed.sharpeningAmount ?? 0,
      smoothing: lastPreprocessed.smoothingRadiusPx > 0.05,
      smoothingRadiusPx: lastPreprocessed.smoothingRadiusPx,
      shadingNormalized: lastPreprocessed.shadingNormalized,
      polarityInverted: Boolean(lastPreprocessed.polarityInverted),
    },
    tilingUsed: true,
    tileCount: tilesToRun.length,
    tileOverlapPx,
    versions,
  };

  const tilingSummary: TilingSummary = {
    used: true,
    tileCount: allTiles.length,
    activeTileCount: tilesToRun.length,
    overlapPx: tileOverlapPx,
    deduplicatedContours,
  };

  let centerlineSvg: string | null = null;
  let contourSvg: string | null = null;
  let centerlineDocument: VectorDocument | null = null;
  let contourDocument: VectorDocument | null = null;
  let dualView: DualViewPayload | null = null;

  if (!options._skipDualView && !options.skipContourView && proxyResult.isLineArt && resolvedMode !== 'contour_logo') {
    if (resolvedMode === 'cad_centerline') {
      centerlineSvg = svg;
      centerlineDocument = document;
      const contourRes = vectorizeTiledNative({
        source,
        targetWidthMm,
        mode: 'polygonal_fretwork',
        options: { ...options, _skipDualView: true },
        vectorizeTileFn,
      });
      contourSvg = contourRes.svg;
      contourDocument = contourRes.document ?? null;
    } else {
      contourSvg = svg;
      contourDocument = document;
      const clRes = vectorizeTiledNative({
        source,
        targetWidthMm,
        mode: 'cad_centerline',
        options: { ...options, _skipDualView: true },
        vectorizeTileFn,
      });
      centerlineSvg = clRes.svg;
      centerlineDocument = clRes.document ?? null;
    }
    dualView = {
      available: true,
      defaultView: resolvedMode === 'cad_centerline' ? 'centerline' : 'contour',
      centerlineSvg,
      contourSvg,
      centerlineDocument,
      contourDocument,
    };
  }

  const elapsedMs = performance.now() - t0;

  return {
    svg,
    document,
    widthMm: widthMmRounded,
    heightMm: heightMmRounded,
    pixelWidth: W,
    pixelHeight: H,
    originalWidth: W,
    originalHeight: H,
    upscaleFactor: 1,
    requestedMode: mode,
    resolvedMode,
    outerCount: counts.outerCount,
    holeCount: counts.holeCount,
    featureCount: counts.featureCount,
    centerlineCount: counts.centerlineCount,
    lineCount: counts.lineCount,
    circleCount: counts.circleCount,
    arcCount: counts.arcCount,
    bezierCount: counts.bezierCount,
    dedupedSegments: deduplicatedContours,
    filteredNoiseCount: tileNoiseSum,
    paletteColors: proxyResult.paletteColors,
    otsuThreshold: lastPreprocessed.otsuThreshold,
    smoothingRadiusPx: lastPreprocessed.smoothingRadiusPx,
    minAreaPx2: options.minAreaPx2 ?? proxyResult.minAreaPx2,
    symmetryMode: options.symmetryMode ?? 'none',
    tileRepeatApplied: false,
    autoGridDetected: null,
    validation,
    svgBytes: new TextEncoder().encode(svg).length,
    elapsedMs,
    preprocessed: {
      ...lastPreprocessed,
      width: W,
      height: H,
      originalWidth: W,
      originalHeight: H,
      upscaleFactor: 1,
      sourceDiagnostic,
    },
    isLineArt: proxyResult.isLineArt,
    hollowTextDetected: proxyResult.hollowTextDetected,
    perimeterAreaRatio: proxyResult.perimeterAreaRatio,
    estimatedStrokeWidthMm: proxyResult.estimatedStrokeWidthMm,
    centerlineSvg,
    contourSvg,
    centerlineDocument,
    contourDocument,
    dualView,
    sourceDiagnostic,
    tilingSummary,
  };
}
