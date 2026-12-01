import {
  AnalyzeResponse,
  EngineRuntimeSettings,
  GeneratePackageRequest,
  PackageResponse,
  ProjectSummaryItem,
  SamplePartItem,
} from '../types';
import {
  buildBrowserMachinistReadme,
  buildBrowserMachinistZip,
  generateBrowserMachinistPdf,
} from './browserBundleBuilder';
import { generateBrowserOrthographic } from './browserOrthographicGenerator';
import {
  fileToDataUrl,
  getBrowserSampleDataUrl,
  listBrowserSamples,
  runBrowserAnalyze,
  StoredBrowserAnalysis,
} from './browserSamplesAndAnalyzer';
import { BROWSER_VECTOR_ENGINE } from './browserVectorEngineAdapter';

const LS_KEY_PRESET = 'techdraw_cnc_preset';

const analysisMap = new Map<string, StoredBrowserAnalysis>();
const packageMap = new Map<string, PackageResponse>();
let drawingCounter = 1;

function slugifyPartName(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'cnc-part').slice(0, 56);
}

function nextDrawingNumber(): string {
  const num = Math.max(drawingCounter, packageMap.size + 1);
  drawingCounter = num + 1;
  return `CNC-${String(num).padStart(4, '0')}`;
}

export function getBrowserEngineSettings(): EngineRuntimeSettings {
  const savedPreset = localStorage.getItem(LS_KEY_PRESET);
  const defaultPreset: EngineRuntimeSettings['default_cnc_preset'] =
    savedPreset === 'plasma' || savedPreset === 'router' ? savedPreset : 'laser';

  return {
    default_cnc_preset: defaultPreset,
    vector_engine: {
      name: 'VectorForge CAD Engine',
      version: '4.2.0',
      supported_modes: ['auto', 'cad_centerline', 'polygonal_fretwork', 'organic_curve', 'contour_logo'],
      dual_view_supported: true,
      hollow_stroke_detection_supported: true,
      dxf_format: 'AutoCAD R2010 ASCII',
    },
  };
}

export function updateBrowserEngineSettings(payload: {
  default_cnc_preset?: 'laser' | 'plasma' | 'router';
}): EngineRuntimeSettings {
  if (payload.default_cnc_preset) {
    localStorage.setItem(LS_KEY_PRESET, payload.default_cnc_preset);
  }
  return getBrowserEngineSettings();
}

export function getBrowserSamples(): SamplePartItem[] {
  return listBrowserSamples();
}

export async function browserAnalyzeUpload(file: File): Promise<AnalyzeResponse> {
  const dataUrl = await fileToDataUrl(file);
  const stored = await runBrowserAnalyze(dataUrl, file.name, nextDrawingNumber());
  analysisMap.set(stored.analysis.analysis_id, stored);
  return stored.analysis;
}

export async function browserAnalyzeSample(sampleId: string): Promise<AnalyzeResponse> {
  const sample = listBrowserSamples().find((s) => s.id === sampleId);
  const dataUrl = getBrowserSampleDataUrl(sampleId);
  const stored = await runBrowserAnalyze(
    dataUrl,
    sample?.filename || `${sampleId}.png`,
    nextDrawingNumber(),
    sampleId,
  );
  analysisMap.set(stored.analysis.analysis_id, stored);
  return stored.analysis;
}

export async function browserGeneratePackage(req: GeneratePackageRequest): Promise<PackageResponse> {
  let stored = analysisMap.get(req.analysis_id);
  if (!stored) {
    const fallbackUrl = getBrowserSampleDataUrl('nema-motor-plate');
    stored = await runBrowserAnalyze(fallbackUrl, `${req.part_name}.png`, req.drawing_number);
    analysisMap.set(req.analysis_id, stored);
  }

  const partSlug = slugifyPartName(req.part_name);
  const packageId = `pkg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const createdAt = new Date().toISOString();

  const tb = {
    ...req.title_block,
    title: req.title_block.title || req.part_name.toUpperCase(),
    drawing_number: req.drawing_number || req.title_block.drawing_number,
    material: req.material || req.title_block.material,
    thickness: req.thickness || req.title_block.thickness,
    finish: req.finish || req.title_block.finish,
    tolerances: req.tolerances || req.title_block.tolerances,
    units: req.units,
  };

  const geometry = req.geometry_profile || stored.analysis.geometry_profile;

  const orthoOut = generateBrowserOrthographic(
    req.units,
    req.nominal_dimensions,
    geometry,
    req.vector_settings.include_annotations_in_vector,
  );

  const targetWidthMm = req.units === 'mm' ? 297.0 : Number((11.69 * 25.4).toFixed(2));
  const vecOut = BROWSER_VECTOR_ENGINE.vectorizeRasterBuffer(
    orthoOut.vectorizableRaster,
    targetWidthMm,
    req.vector_settings,
  );

  const safetyStatus = req.nominal_dimensions.dimensions_confirmed_by_user
    ? 'User Reviewed Nominal Specs — Verify Critical Datums on Shop Floor Before CNC Cutting'
    : 'Suggested / Nominal — Verify before CNC cutting';

  const pdfBytes = await generateBrowserMachinistPdf({
    orthographicPngBytes: orthoOut.annotatedPngBytes,
    referencePngBytes: stored.referenceBytes,
    titleBlock: tb,
    dimensions: req.nominal_dimensions,
    manufacturingNotes: req.manufacturing_notes,
    detectedFeatures: req.detected_features,
    telemetry: vecOut.telemetry,
    safetyStatus,
  });

  const specsPayload: Record<string, unknown> = {
    package_id: packageId,
    part_slug: partSlug,
    part_name: req.part_name,
    drawing_number: tb.drawing_number,
    created_at: createdAt,
    safety_status: safetyStatus,
    units: req.units,
    nominal_dimensions: req.nominal_dimensions,
    title_block: tb,
    manufacturing_notes: req.manufacturing_notes,
    detected_features: req.detected_features,
    question_answers: req.question_answers,
    vector_engine: vecOut.telemetry,
  };

  const readmeTxt = buildBrowserMachinistReadme({
    partSlug,
    titleBlock: tb,
    dimensions: req.nominal_dimensions,
    manufacturingNotes: req.manufacturing_notes,
    detectedFeatures: req.detected_features,
    telemetry: vecOut.telemetry,
    safetyStatus,
    hasDualView: Boolean(vecOut.dualView?.available),
  });

  const { zipBlob, bundleFiles } = await buildBrowserMachinistZip({
    partSlug,
    svgContent: vecOut.svg,
    dxfContent: vecOut.dxf,
    centerlineSvg: vecOut.centerlineSvg,
    contourSvg: vecOut.contourSvg,
    pdfBytes,
    specsPayload,
    readmeTxt,
  });

  const svgUrl = URL.createObjectURL(new Blob([vecOut.svg], { type: 'image/svg+xml' }));
  const dxfUrl = URL.createObjectURL(new Blob([vecOut.dxf], { type: 'application/dxf' }));
  const pdfUrl = URL.createObjectURL(
    new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
  );
  const specsUrl = URL.createObjectURL(
    new Blob([JSON.stringify(specsPayload, null, 2)], { type: 'application/json' }),
  );
  const readmeUrl = URL.createObjectURL(new Blob([readmeTxt], { type: 'text/plain' }));
  const zipUrl = URL.createObjectURL(zipBlob);

  const pkg: PackageResponse = {
    package_id: packageId,
    analysis_id: req.analysis_id,
    part_slug: partSlug,
    part_name: req.part_name,
    drawing_number: tb.drawing_number,
    created_at: createdAt,
    units: req.units,
    title_block: tb,
    nominal_dimensions: req.nominal_dimensions,
    manufacturing_notes: req.manufacturing_notes,
    detected_features: req.detected_features,
    safety_status: safetyStatus,
    orthographic_image_url: orthoOut.annotatedDataUrl,
    vectorizable_linework_url: orthoOut.lineworkDataUrl,
    reference_image_url: stored.referenceDataUrl,
    svg_url: svgUrl,
    dxf_url: dxfUrl,
    pdf_url: pdfUrl,
    specs_url: specsUrl,
    readme_url: readmeUrl,
    zip_url: zipUrl,
    svg_content: vecOut.svg,
    centerline_svg: vecOut.centerlineSvg,
    contour_svg: vecOut.contourSvg,
    dual_view: vecOut.dualView,
    ortho_meta: {
      provider_used: 'deterministic_cad_canvas',
      notice: 'Generated 3rd-angle orthographic sheet and traced via VectorForge CAD Engine.',
      layout_meta: orthoOut.layoutMeta,
    },
    vector_telemetry: vecOut.telemetry,
    bundle_files: bundleFiles,
  };

  for (const [existingId, existingPkg] of packageMap.entries()) {
    if (existingPkg.analysis_id === req.analysis_id) {
      deleteBrowserProjectById(existingId);
    }
  }
  packageMap.set(packageId, pkg);
  return pkg;
}

export function listBrowserProjects(): ProjectSummaryItem[] {
  return Array.from(packageMap.values())
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .map((p) => ({
      package_id: p.package_id,
      analysis_id: p.analysis_id,
      part_slug: p.part_slug,
      part_name: p.part_name,
      drawing_number: p.drawing_number,
      material: p.title_block.material,
      thickness: p.title_block.thickness,
      units: p.units,
      created_at: p.created_at,
      orthographic_image_url: p.orthographic_image_url,
      reference_image_url: p.reference_image_url,
      zip_url: p.zip_url,
      pdf_url: p.pdf_url,
      svg_url: p.svg_url,
      dxf_url: p.dxf_url,
    }));
}

export function getBrowserPackageById(packageId: string): PackageResponse {
  const pkg = packageMap.get(packageId);
  if (!pkg) throw new Error(`Package '${packageId}' not found.`);
  return pkg;
}

export function deleteBrowserProjectById(packageId: string): void {
  const pkg = packageMap.get(packageId);
  if (pkg) {
    for (const u of [pkg.svg_url, pkg.dxf_url, pkg.pdf_url, pkg.specs_url, pkg.readme_url, pkg.zip_url]) {
      if (u.startsWith('blob:')) {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      }
    }
    packageMap.delete(packageId);
  }
}
