import { exportCamPlanToSvg, planSheetCamToolpath, SheetCamPlan } from '../engine/camToolpath';
import {
  exportCamPlanToDxf,
  exportCncSvgToDxf,
  exportVectorDocumentToDxf,
} from '../engine/dxfExporter';
import {
  buildExportFilename,
  ExportViewId,
  resolveExportViewPayload,
} from '../engine/exportViews';
import { CncPresetId, CncVectorResult, DualViewMode } from '../engine/types';
import { DetectedFeature, NominalDimensions, TitleBlockData, VectorTelemetry } from '../types';
import {
  buildBrowserMachinistReadme,
  buildBrowserMachinistZip,
  generateBrowserMachinistPdf,
  generateShopJobSheetPdf,
} from './browserBundleBuilder';

export interface VectorForgePackSpecs {
  partTitle?: string;
  drawingNumber: string;
  material: string;
  thicknessMm: number;
  finish: string;
  tolerances: string;
  preset: CncPresetId;
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
  customNotes?: string;
}

export interface VectorForgePackData {
  partSlug: string;
  titleBlock: TitleBlockData;
  dimensions: NominalDimensions;
  telemetry: VectorTelemetry;
  detectedFeatures: DetectedFeature[];
  manufacturingNotes: string[];
  safetyStatus: string;
  readmeTxt: string;
  specsPayload: Record<string, unknown>;
}

export function slugifyVectorForgePartName(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'vectorforge-part').slice(0, 56);
}

export function buildVectorForgePackData(params: {
  sourceName: string;
  result: CncVectorResult;
  specs: VectorForgePackSpecs;
}): VectorForgePackData {
  const { sourceName, result, specs } = params;
  const resolvedTitle = (specs.partTitle || sourceName || 'VectorForge Part').trim();
  const partSlug = slugifyVectorForgePartName(resolvedTitle);
  const thickStr = `${specs.thicknessMm.toFixed(1)} mm`;

  const titleBlock: TitleBlockData = {
    title: resolvedTitle.toUpperCase(),
    drawing_number: (specs.drawingNumber || 'VF-0001').trim(),
    revision: 'A',
    material: (specs.material || '6061-T6 Aluminum').trim(),
    thickness: thickStr,
    finish: (specs.finish || 'As Machined / Deburred').trim(),
    size: 'A3',
    scale: '1:1 VERIFIED REF',
    drawn_by: 'VECTORFORGE ENGINE',
    date: new Date().toISOString().slice(0, 10),
    units: 'mm',
    projection: 'Reference Upload',
    tolerances: (specs.tolerances || 'ISO 2768-mK (±0.10 mm)').trim(),
  };

  const dimensions: NominalDimensions = {
    overall_width: Number(result.widthMm.toFixed(2)),
    overall_height: Number(result.heightMm.toFixed(2)),
    thickness: Number(specs.thicknessMm.toFixed(2)),
    dimensions_confirmed_by_user: true,
  };

  const primaryDxfBytes = (
    result.document ? exportVectorDocumentToDxf(result.document) : exportCncSvgToDxf(result.svg)
  ).length;

  const telemetry: VectorTelemetry = {
    engine_name: 'VectorForge CAD Engine',
    resolved_mode: result.resolvedMode,
    width_mm: Number(result.widthMm.toFixed(2)),
    height_mm: Number(result.heightMm.toFixed(2)),
    outer_count: result.outerCount,
    hole_count: result.holeCount,
    feature_count: result.featureCount,
    line_count: result.lineCount,
    circle_count: result.circleCount,
    arc_count: result.arcCount,
    bezier_count: result.bezierCount,
    is_line_art: result.isLineArt,
    hollow_text_detected: result.hollowTextDetected,
    elapsed_ms: Number(result.elapsedMs.toFixed(1)),
    svg_bytes: result.svgBytes,
    dxf_bytes: primaryDxfBytes,
    ...(result.regionalAnalysis ? { regional_analysis: result.regionalAnalysis } : {}),
    warnings: result.validation.warnings.map((w) => ({
      id: w.id,
      kind: w.kind,
      severity: w.severity,
      title: w.title,
      detail: w.detail,
    })),
  };

  const detectedFeatures: DetectedFeature[] = [
    {
      id: 'feat-outer',
      label: 'Outer Cut Perimeter',
      kind: 'outer_contour',
      quantity: Math.max(1, result.outerCount),
      nominal_spec: `${result.widthMm.toFixed(1)} x ${result.heightMm.toFixed(1)} mm envelope`,
      verification_status: 'verified_from_raster',
    },
  ];
  if (result.holeCount > 0) {
    detectedFeatures.push({
      id: 'feat-pockets',
      label: 'Interior Pockets & Holes',
      kind: 'pocket',
      quantity: result.holeCount,
      nominal_spec: `${result.circleCount} circle(s), ${result.arcCount} arc(s)`,
      verification_status: 'verified_from_raster',
    });
  }
  if (result.featureCount > 0) {
    detectedFeatures.push({
      id: 'feat-score',
      label: 'Centerline / Score Features',
      kind: 'slot',
      quantity: result.featureCount,
      nominal_spec: 'Single-stroke score / internal bend / fold paths',
      verification_status: 'verified_from_raster',
    });
  }
  if (result.hollowTextDetected) {
    detectedFeatures.push({
      id: 'feat-typography',
      label: 'Hollow / Outlined Typography',
      kind: 'cutout',
      quantity: 1,
      nominal_spec: 'Paired wall text geometry detected',
      verification_status: 'verified_from_raster',
    });
  }
  if (result.autoGridDetected) {
    detectedFeatures.push({
      id: 'feat-grid',
      label: 'Periodic Lattice Pattern',
      kind: 'cutout',
      quantity: result.autoGridDetected.cols * result.autoGridDetected.rows,
      nominal_spec: `${result.autoGridDetected.cols}x${result.autoGridDetected.rows} structural grid`,
      verification_status: 'verified_from_raster',
    });
  }

  const hazardCount = result.validation.warnings.length;
  const manufacturingNotes: string[] = [
    `Reference drawing sourced directly from uploaded raster (${result.originalWidth}x${result.originalHeight} px -> ${result.widthMm.toFixed(1)}x${result.heightMm.toFixed(1)} mm).`,
    `CNC Profile: ${specs.preset.toUpperCase()} · Kerf ${specs.kerfMm} mm · Min Bridge ${specs.minBridgeMm} mm · Min Hole ${specs.minHoleMm} mm.`,
    hazardCount > 0
      ? `CAM Validation flagged ${hazardCount} advisory hazard(s) — inspect narrow bridges / small bores prior to cutting.`
      : 'CAM Validation passed cleanly with 0 bridge or bore hazards at active machine thresholds.',
    'Verify 1:1 millimeter bounding box inside CAM software before posting G-code.',
  ];
  if (specs.customNotes && specs.customNotes.trim()) {
    for (const line of specs.customNotes.split('\n').map((s) => s.trim()).filter(Boolean)) {
      manufacturingNotes.push(line);
    }
  }

  const safetyStatus =
    hazardCount > 0
      ? `Direct VectorForge Trace (${specs.preset.toUpperCase()}) — ${hazardCount} CAM Hazard(s) to Review`
      : `Direct VectorForge Trace (${specs.preset.toUpperCase()}) — 0 CAM Hazards Detected`;

  const readmeBase = buildBrowserMachinistReadme({
    partSlug,
    titleBlock,
    dimensions,
    manufacturingNotes,
    detectedFeatures,
    telemetry,
    safetyStatus,
    hasDualView: Boolean(result.dualView?.available),
  });

  const hazardAppendix =
    hazardCount > 0
      ? [
          '',
          '------------------------------------------------------------------------',
          '6. CAM HAZARD ADVISORY LOG',
          '------------------------------------------------------------------------',
          ...result.validation.warnings.map(
            (w, idx) =>
              `  ${idx + 1}. [${w.severity.toUpperCase()}] ${w.title} - ${w.detail} (@ ${w.xMm.toFixed(1)}, ${w.yMm.toFixed(1)} mm)`,
          ),
          '',
        ].join('\n')
      : '';

  const readmeTxt = `${readmeBase}${hazardAppendix}`;

  const specsPayload: Record<string, unknown> = {
    source_name: sourceName,
    part_slug: partSlug,
    drawing_number: titleBlock.drawing_number,
    generated_at: new Date().toISOString(),
    safety_status: safetyStatus,
    reference_mode: 'direct_uploaded_image',
    nominal_dimensions: dimensions,
    title_block: titleBlock,
    cnc_machine_profile: {
      preset: specs.preset,
      kerf_mm: specs.kerfMm,
      min_bridge_mm: specs.minBridgeMm,
      min_hole_mm: specs.minHoleMm,
    },
    vector_engine: telemetry,
    source_diagnostic: result.sourceDiagnostic || null,
    tiling_summary: result.tilingSummary || null,
    regional_analysis: result.regionalAnalysis || null,
    hollow_text_detected: Boolean(result.hollowTextDetected),
    auto_grid_detected: result.autoGridDetected || null,
    cam_warnings: result.validation.warnings,
    manufacturing_notes: manufacturingNotes,
  };

  return {
    partSlug,
    titleBlock,
    dimensions,
    telemetry,
    detectedFeatures,
    manufacturingNotes,
    safetyStatus,
    readmeTxt,
    specsPayload,
  };
}

export async function generateVectorForgePdfBytes(params: {
  sourceName: string;
  result: CncVectorResult;
  specs: VectorForgePackSpecs;
  referencePngBytes: Uint8Array;
}): Promise<{ pdfBytes: Uint8Array; filename: string; packData: VectorForgePackData }> {
  const { sourceName, result, specs, referencePngBytes } = params;
  const packData = buildVectorForgePackData({ sourceName, result, specs });
  const pdfBytes = await generateBrowserMachinistPdf({
    orthographicPngBytes: referencePngBytes,
    referencePngBytes,
    titleBlock: packData.titleBlock,
    dimensions: packData.dimensions,
    manufacturingNotes: packData.manufacturingNotes,
    detectedFeatures: packData.detectedFeatures,
    telemetry: packData.telemetry,
    safetyStatus: packData.safetyStatus,
    sheet1Label: 'SHEET 1 OF 2  |  VECTORFORGE UPLOADED REFERENCE DRAWING & CNC SHEET',
  });
  return {
    pdfBytes,
    filename: `${packData.partSlug}-${Math.round(result.widthMm)}mm-documentation.pdf`,
    packData,
  };
}

export async function generateVectorForgeJobSheetPdfBytes(params: {
  sourceName: string;
  result: CncVectorResult;
  specs: VectorForgePackSpecs;
  camPlan: SheetCamPlan;
  referencePngBytes?: Uint8Array;
}): Promise<{ pdfBytes: Uint8Array; filename: string; packData: VectorForgePackData }> {
  const { sourceName, result, specs, camPlan, referencePngBytes } = params;
  const packData = buildVectorForgePackData({ sourceName, result, specs });
  const pdfBytes = await generateShopJobSheetPdf({
    partTitle: packData.titleBlock.title,
    drawingNumber: packData.titleBlock.drawing_number,
    materialPresetLabel: camPlan.preset.presetLabel,
    thicknessMm: camPlan.preset.thicknessMm,
    widthMm: result.widthMm,
    heightMm: result.heightMm,
    kerfMm: camPlan.kerfMm,
    feedRateMmMin: camPlan.feedRateMmMin,
    pierceDelayS: camPlan.pierceDelayS,
    leadInType: camPlan.leadInType,
    leadInLengthMm: camPlan.leadInLengthMm,
    postProcessor: camPlan.postProcessor,
    pierceCount: camPlan.pierceCount,
    totalCutLengthMm: camPlan.totalCutLengthMm,
    totalRapidLengthMm: camPlan.totalRapidLengthMm,
    estimatedTimeS: camPlan.estimatedTimeS,
    camStatusLabel: camPlan.statusLabel,
    camChecks: camPlan.checks,
    referencePngBytes,
  });
  return {
    pdfBytes,
    filename: `${packData.partSlug}-${Math.round(result.widthMm)}mm-job-sheet.pdf`,
    packData,
  };
}

export async function generateVectorForgeFullPack(params: {
  sourceName: string;
  result: CncVectorResult;
  specs: VectorForgePackSpecs;
  referencePngBytes: Uint8Array;
  exportView: ExportViewId;
  dualViewMode: DualViewMode;
  camPlan?: SheetCamPlan;
}): Promise<{
  zipBlob: Blob;
  zipFilename: string;
  bundleFiles: string[];
  pdfBytes: Uint8Array;
  packData: VectorForgePackData;
}> {
  const { sourceName, result, specs, referencePngBytes, exportView, dualViewMode } = params;
  const { pdfBytes, packData } = await generateVectorForgePdfBytes({
    sourceName,
    result,
    specs,
    referencePngBytes,
  });

  const resolved = resolveExportViewPayload({ exportView, dualViewMode, result });

  const centerlineSvg = result.dualView?.available ? result.dualView.centerlineSvg : null;
  const contourSvg = result.dualView?.available ? result.dualView.contourSvg : null;
  const centerlineDxf = result.dualView?.available
    ? result.dualView.centerlineDocument
      ? exportVectorDocumentToDxf(result.dualView.centerlineDocument)
      : centerlineSvg
        ? exportCncSvgToDxf(centerlineSvg)
        : null
    : null;
  const contourDxf = result.dualView?.available
    ? result.dualView.contourDocument
      ? exportVectorDocumentToDxf(result.dualView.contourDocument)
      : contourSvg
        ? exportCncSvgToDxf(contourSvg)
        : null
    : null;

  const effectiveCamPlan =
    params.camPlan ??
    planSheetCamToolpath(resolved.document ?? resolved.svg, {
      thicknessMm: specs.thicknessMm,
      kerfMm: specs.kerfMm,
    });

  const svgContent = exportCamPlanToSvg(effectiveCamPlan);
  const dxfContent = exportCamPlanToDxf(effectiveCamPlan);

  const { pdfBytes: jobSheetPdfBytes } = await generateVectorForgeJobSheetPdfBytes({
    sourceName,
    result,
    specs,
    camPlan: effectiveCamPlan,
    referencePngBytes,
  });

  const { zipBlob, bundleFiles } = await buildBrowserMachinistZip({
    partSlug: packData.partSlug,
    svgContent,
    dxfContent,
    centerlineSvg,
    contourSvg,
    centerlineDxf,
    contourDxf,
    gcodeContent: effectiveCamPlan.gcode,
    jobSheetPdfBytes,
    pdfBytes,
    specsPayload: {
      ...packData.specsPayload,
      cam_toolpath: {
        preset: effectiveCamPlan.preset.presetLabel,
        post_processor: effectiveCamPlan.postProcessor,
        kerf_mm: effectiveCamPlan.kerfMm,
        feed_rate_mm_min: effectiveCamPlan.feedRateMmMin,
        pierce_delay_s: effectiveCamPlan.pierceDelayS,
        pierce_count: effectiveCamPlan.pierceCount,
        total_cut_length_mm: effectiveCamPlan.totalCutLengthMm,
        total_rapid_length_mm: effectiveCamPlan.totalRapidLengthMm,
        estimated_time_s: effectiveCamPlan.estimatedTimeS,
        status: effectiveCamPlan.statusLabel,
        checks: effectiveCamPlan.checks,
      },
    },
    readmeTxt: packData.readmeTxt,
  });

  return {
    zipBlob,
    zipFilename: `${packData.partSlug}-${Math.round(result.widthMm)}mm-cnc-pack.zip`,
    bundleFiles,
    pdfBytes,
    packData,
  };
}

