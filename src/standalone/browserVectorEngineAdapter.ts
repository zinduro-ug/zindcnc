import { exportCncSvgToDxf, exportVectorDocumentToDxf } from '../engine/dxfExporter';
import {
  buildExportFilename,
  ExportViewId,
  getAvailableExportViews,
  resolveExportViewPayload,
} from '../engine/exportViews';
import { CncVectorResult, DualViewMode, DualViewPayload, EngineMode, RasterBuffer } from '../engine/types';
import { importSvgToVectorDocument } from '../engine/vectorDocument';
import { vectorizeCncRaster } from '../engine/vectorizer';
import { PackageResponse, VectorEngineSettings, VectorTelemetry } from '../types';

export interface BrowserVectorizeOutput {
  svg: string;
  dxf: string;
  centerlineSvg: string | null;
  contourSvg: string | null;
  dualView: DualViewPayload | null;
  rawResult: CncVectorResult;
  telemetry: VectorTelemetry;
}

export class VectorForgeBrowserAdapter {
  public vectorizeRasterBuffer(
    raster: RasterBuffer,
    targetWidthMm: number,
    settings: VectorEngineSettings,
  ): BrowserVectorizeOutput {
    const requestedMode: EngineMode = settings.mode;

    const res = vectorizeCncRaster(raster, targetWidthMm, requestedMode, undefined, {
      angleSnap: settings.angle_snap,
      snapHoleDiameters: settings.snap_hole_diameters,
      kerfMm: settings.kerf_mm,
      minBridgeMm: settings.min_bridge_mm,
      minHoleMm: settings.min_hole_mm,
      hollowStrokeDetection: settings.hollow_stroke_detection,
      symmetryMode: settings.symmetry_mode,
      _skipDualView: false,
    });

    const dxf = res.document ? exportVectorDocumentToDxf(res.document) : exportCncSvgToDxf(res.svg);
    const dxfBytes = new TextEncoder().encode(dxf).byteLength;

    const telemetry: VectorTelemetry = {
      engine_name: 'VectorForge CAD Engine',
      resolved_mode: res.resolvedMode,
      width_mm: Number(res.widthMm.toFixed(2)),
      height_mm: Number(res.heightMm.toFixed(2)),
      outer_count: res.outerCount,
      hole_count: res.holeCount,
      feature_count: res.featureCount,
      line_count: res.lineCount,
      circle_count: res.circleCount,
      arc_count: res.arcCount,
      bezier_count: res.bezierCount,
      is_line_art: res.isLineArt,
      hollow_text_detected: res.hollowTextDetected,
      elapsed_ms: Number(res.elapsedMs.toFixed(2)),
      svg_bytes: res.svgBytes,
      dxf_bytes: dxfBytes,
      ...(res.regionalAnalysis ? { regional_analysis: res.regionalAnalysis } : {}),
      warnings: res.validation.warnings.map((w) => ({
        id: w.id,
        kind: w.kind,
        severity: w.severity,
        title: w.title,
        detail: w.detail,
      })),
    };

    return {
      svg: res.svg,
      dxf,
      centerlineSvg: res.centerlineSvg,
      contourSvg: res.contourSvg,
      dualView: res.dualView,
      rawResult: res,
      telemetry,
    };
  }
}

export const BROWSER_VECTOR_ENGINE = new VectorForgeBrowserAdapter();

function toSyntheticVectorResult(pkg: PackageResponse): CncVectorResult {
  const resolvedMode =
    (pkg.vector_telemetry.resolved_mode as CncVectorResult['resolvedMode']) || 'cad_centerline';
  // Parse external SVG payload once at the boundary so downstream layer filtering & DXF export stay canonical.
  const document = pkg.svg_content ? importSvgToVectorDocument(pkg.svg_content) : undefined;
  const centerlineSvg = pkg.dual_view?.centerlineSvg ?? pkg.centerline_svg;
  const contourSvg = pkg.dual_view?.contourSvg ?? pkg.contour_svg;
  const centerlineDocument =
    pkg.dual_view?.centerlineDocument ??
    (centerlineSvg ? importSvgToVectorDocument(centerlineSvg) : null);
  const contourDocument =
    pkg.dual_view?.contourDocument ??
    (contourSvg ? importSvgToVectorDocument(contourSvg) : null);
  const dualView = pkg.dual_view
    ? {
        ...pkg.dual_view,
        centerlineDocument,
        contourDocument,
      }
    : null;

  return {
    svg: pkg.svg_content,
    document,
    widthMm: pkg.vector_telemetry.width_mm,
    heightMm: pkg.vector_telemetry.height_mm,
    pixelWidth: 0,
    pixelHeight: 0,
    originalWidth: 0,
    originalHeight: 0,
    upscaleFactor: 1,
    requestedMode: resolvedMode,
    resolvedMode,
    outerCount: pkg.vector_telemetry.outer_count,
    holeCount: pkg.vector_telemetry.hole_count,
    featureCount: pkg.vector_telemetry.feature_count,
    centerlineCount: pkg.vector_telemetry.feature_count,
    lineCount: pkg.vector_telemetry.line_count,
    circleCount: pkg.vector_telemetry.circle_count,
    arcCount: pkg.vector_telemetry.arc_count,
    bezierCount: pkg.vector_telemetry.bezier_count,
    dedupedSegments: 0,
    filteredNoiseCount: 0,
    paletteColors: [],
    otsuThreshold: 128,
    smoothingRadiusPx: 0.7,
    minAreaPx2: 4,
    symmetryMode: 'none',
    tileRepeatApplied: false,
    autoGridDetected: null,
    validation: {
      kerfMm: 0.2,
      minBridgeMm: 1.0,
      minHoleMm: 0.8,
      thinBridgeCount: 0,
      subKerfHoleCount: 0,
      microIslandCount: 0,
      warnings: [],
    },
    svgBytes: pkg.vector_telemetry.svg_bytes,
    elapsedMs: pkg.vector_telemetry.elapsed_ms,
    preprocessed: {
      binaryMask: new Uint8Array(0),
      edt: new Float32Array(0),
      inkField: new Float32Array(0),
      smoothedRgb: null,
      isColorImage: false,
      shadingNormalized: false,
      isoLevel: 128,
      width: 0,
      height: 0,
      originalWidth: 0,
      originalHeight: 0,
      upscaleFactor: 1,
      otsuThreshold: 128,
      smoothingRadiusPx: 0.7,
    },
    isLineArt: pkg.vector_telemetry.is_line_art,
    hollowTextDetected: pkg.vector_telemetry.hollow_text_detected,
    perimeterAreaRatio: 0,
    estimatedStrokeWidthMm: 0,
    centerlineSvg: pkg.centerline_svg,
    contourSvg: pkg.contour_svg,
    centerlineDocument,
    contourDocument,
    dualView,
  };
}

export function getPackageExportViews(pkg: PackageResponse, dualViewMode: DualViewMode) {
  return getAvailableExportViews(toSyntheticVectorResult(pkg), dualViewMode);
}

export function buildPackageViewExport(params: {
  pkg: PackageResponse;
  exportView: ExportViewId;
  dualViewMode: DualViewMode;
  ext: 'svg' | 'dxf';
}): { content: string; filename: string; mimeType: string } {
  const { pkg, exportView, dualViewMode, ext } = params;
  const result = toSyntheticVectorResult(pkg);
  const resolved = resolveExportViewPayload({
    exportView,
    dualViewMode,
    result,
  });

  const widthRounded = Math.round(pkg.vector_telemetry.width_mm || pkg.nominal_dimensions.overall_width);
  const filename = buildExportFilename(pkg.part_slug, widthRounded, resolved.suffix, ext);

  if (ext === 'dxf') {
    return {
      content: resolved.document
        ? exportVectorDocumentToDxf(resolved.document)
        : exportCncSvgToDxf(resolved.svg),
      filename,
      mimeType: 'application/dxf',
    };
  }
  return {
    content: resolved.svg,
    filename,
    mimeType: 'image/svg+xml',
  };
}
