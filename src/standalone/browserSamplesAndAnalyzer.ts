import { RasterBuffer } from '../engine/types';
import {
  AnalyzeResponse,
  DetectedFeature,
  GeometryProfile,
  QuestionForUser,
  SamplePartItem,
  TitleBlockData,
} from '../types';
import { extractGeometryProfileFromRaster } from './referenceContourExtractor';

export interface StoredBrowserAnalysis {
  analysis: AnalyzeResponse;
  referenceDataUrl: string;
  referenceBytes: Uint8Array;
}

const SAMPLE_DEFS: Omit<SamplePartItem, 'preview_url'>[] = [
  {
    id: 'nema-motor-plate',
    name: 'NEMA 17 Stepper Mounting Plate',
    filename: 'nema23-motor-mount-plate.png',
    category: 'Flat CNC Plate',
    subtitle: '6061-T6 aluminum motor adapter plate with central pilot bore and 4x mounting holes.',
  },
  {
    id: 'slotted-sensor-bracket',
    name: 'Slotted Optical Sensor Bracket',
    filename: 'slotted-sensor-bracket.png',
    category: 'Adjustment Plate',
    subtitle: 'Precision adjustment plate with obround adjustment slot and twin dowel holes.',
  },
  {
    id: 'formed-l-bracket-sketch',
    name: '90° Formed L-Bracket (Hand Sketch)',
    filename: 'formed-l-bracket-sketch.png',
    category: 'Shop Sketch',
    subtitle: 'Hand-drawn shop sketch of an L-shaped structural gusset with 3 fastener holes.',
  },
  {
    id: 'circular-bearing-flange',
    name: '4-Bolt Circular Bearing Flange',
    filename: 'circular-bearing-flange.png',
    category: 'Turned / Milled Flange',
    subtitle: 'Circular bearing housing flange with central shaft bore and 4-bolt circle pattern.',
  },
];

function slugify(name: string): string {
  const s = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (s || 'cnc-part').slice(0, 56);
}

function dataUrlToBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1] || '';
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedSamples: Map<string, string> | null = null;

export function getBrowserSampleDataUrl(sampleId: string): string {
  if (!cachedSamples) {
    cachedSamples = new Map();
    for (const item of SAMPLE_DEFS) {
      cachedSamples.set(item.id, renderSampleDataUrl(item.id));
    }
  }
  return cachedSamples.get(sampleId) || renderSampleDataUrl('nema-motor-plate');
}

export function listBrowserSamples(): SamplePartItem[] {
  return SAMPLE_DEFS.map((item) => ({
    ...item,
    preview_url: getBrowserSampleDataUrl(item.id),
  }));
}

function renderSampleDataUrl(sampleId: string): string {
  const canvas = document.createElement('canvas');
  if (sampleId === 'nema-motor-plate') {
    canvas.width = 900;
    canvas.height = 680;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#F2F3F5';
    ctx.fillRect(0, 0, 900, 680);
    ctx.fillStyle = '#2A2F36';
    ctx.beginPath();
    ctx.roundRect(170, 95, 560, 490, 28);
    ctx.fill();
    ctx.fillStyle = '#F2F3F5';
    for (const [cx, cy, r] of [
      [450, 340, 108],
      [255, 180, 26],
      [645, 180, 26],
      [255, 500, 26],
      [645, 500, 26],
    ]) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (sampleId === 'slotted-sensor-bracket') {
    canvas.width = 960;
    canvas.height = 560;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#F5F6F7';
    ctx.fillRect(0, 0, 960, 560);
    ctx.fillStyle = '#22262B';
    ctx.fillRect(120, 130, 720, 300);
    ctx.fillStyle = '#F5F6F7';
    ctx.beginPath();
    ctx.roundRect(350, 244, 340, 72, 36);
    ctx.fill();
    for (const [cx, cy] of [
      [215, 210],
      [215, 350],
    ]) {
      ctx.beginPath();
      ctx.arc(cx, cy, 28, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (sampleId === 'formed-l-bracket-sketch') {
    canvas.width = 860;
    canvas.height = 760;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#FAF8F5';
    ctx.fillRect(0, 0, 860, 760);
    ctx.fillStyle = '#24272B';
    ctx.beginPath();
    ctx.moveTo(160, 110);
    ctx.lineTo(390, 110);
    ctx.lineTo(390, 445);
    ctx.lineTo(710, 445);
    ctx.lineTo(710, 650);
    ctx.lineTo(160, 650);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#FAF8F5';
    for (const [cx, cy] of [
      [275, 220],
      [275, 545],
      [575, 545],
    ]) {
      ctx.beginPath();
      ctx.arc(cx, cy, 32, 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    canvas.width = 800;
    canvas.height = 800;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#F4F5F6';
    ctx.fillRect(0, 0, 800, 800);
    ctx.fillStyle = '#232830';
    ctx.beginPath();
    ctx.arc(400, 400, 280, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#F4F5F6';
    for (const [cx, cy, r] of [
      [400, 400, 105],
      [400, 200, 28],
      [600, 400, 28],
      [400, 600, 28],
      [200, 400, 28],
    ]) {
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  return canvas.toDataURL('image/png');
}

async function loadImageFromDataUrl(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to decode uploaded raster image.'));
    img.src = dataUrl;
  });
}

export async function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('Failed to read uploaded file.'));
    reader.readAsDataURL(file);
  });
}

function extractGeometryOnCanvas(img: HTMLImageElement, sampleHint?: string): GeometryProfile {
  const maxDim = 1080;
  const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
  const w = Math.max(48, Math.round(img.width * scale));
  const h = Math.max(48, Math.round(img.height * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  const imgData = ctx.getImageData(0, 0, w, h);
  const raster: RasterBuffer = {
    width: w,
    height: h,
    data: imgData.data,
  };

  return extractGeometryProfileFromRaster(raster, {
    isFormedLBracketHint: sampleHint === 'formed-l-bracket-sketch',
  });
}

export async function runBrowserAnalyze(
  dataUrl: string,
  filename: string,
  drawingNumber: string,
  sampleId?: string,
): Promise<StoredBrowserAnalysis> {
  const img = await loadImageFromDataUrl(dataUrl);
  const geom = extractGeometryOnCanvas(img, sampleId);

  const nomW = 120.0;
  const nomH = Math.max(25.0, Math.round((nomW / Math.max(0.08, geom.aspect_ratio)) * 2) / 2);
  const nomT = 6.0;
  const maxEnv = Math.max(nomW, nomH);

  const circles = geom.internal_shapes.filter((s) => s.kind === 'circle');
  const slots = geom.internal_shapes.filter((s) => s.kind === 'slot');
  const pockets = geom.internal_shapes.filter((s) => s.kind === 'polygon');

  let primaryHoleMm: number | null = null;
  if (circles.length > 0) {
    const largestR = Math.max(...circles.map((c) => Number(c.r_norm || 0.04)));
    const rawD = largestR * 2 * maxEnv;
    const stdMetric = [3.2, 4.2, 5.5, 6.6, 8.5, 10.5, 12.0, 16.0, 20.0, 22.0, 25.0, 32.0, 38.0, 45.0];
    primaryHoleMm = stdMetric.reduce((best, cur) =>
      Math.abs(cur - rawD) < Math.abs(best - rawD) ? cur : best,
    );
  }

  const sampleDef = sampleId ? SAMPLE_DEFS.find((s) => s.id === sampleId) : undefined;
  const stem = filename
    .replace(/\.[^.]+$/, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  const partName =
    sampleDef?.name ||
    (stem && !['image', 'upload', 'photo', 'sketch'].includes(stem.toLowerCase())
      ? stem.replace(/\b\w/g, (c) => c.toUpperCase())
      : geom.has_bend
        ? 'Formed Angle L-Bracket'
        : geom.is_rectangular_outer
          ? 'Machined Mounting Plate'
          : 'Contoured Flange / Bracket');

  const features: DetectedFeature[] = [
    {
      id: 'feat-envelope',
      kind: 'outer_contour',
      label: geom.is_circle_outer
        ? 'Outer Circular Profile'
        : geom.is_rectangular_outer
          ? 'Outer Prismatic Envelope'
          : 'Outer Contoured Profile',
      quantity: 1,
      nominal_spec: `${nomW.toFixed(1)} x ${nomH.toFixed(1)} mm nominal envelope`,
      verification_status: 'Suggested / Nominal — Verify before CNC cutting',
    },
  ];
  if (circles.length > 0 && primaryHoleMm) {
    features.push({
      id: 'feat-holes',
      kind: 'hole',
      label: 'Internal Cylindrical Thru-Hole(s)',
      quantity: circles.length,
      nominal_spec: `${circles.length}x thru-holes (primary Ø${primaryHoleMm.toFixed(1)} mm nominal)`,
      verification_status: 'Suggested / Nominal — Verify before CNC cutting',
    });
  }
  if (slots.length > 0) {
    const s0 = slots[0];
    features.push({
      id: 'feat-slots',
      kind: 'slot',
      label: 'Elongated Mounting Slot(s)',
      quantity: slots.length,
      nominal_spec: `${slots.length}x obround slot (${(Number(s0.w_norm || 0.2) * nomW).toFixed(1)} x ${(Number(s0.h_norm || 0.08) * nomH).toFixed(1)} mm nominal)`,
      verification_status: 'Suggested / Nominal — Verify before CNC cutting',
    });
  }
  const vfPocketCount = geom.vector_front_view?.pocket_paths.length ?? 0;
  const effectivePocketCount = Math.max(
    pockets.length,
    vfPocketCount > circles.length + slots.length ? vfPocketCount : 0,
  );
  if (effectivePocketCount > 0) {
    features.push({
      id: 'feat-pockets',
      kind: 'pocket',
      label: 'Internal Contoured Cutout(s)',
      quantity: effectivePocketCount,
      nominal_spec: `${effectivePocketCount}x internal pocket / cutout matching reference`,
      verification_status: 'Suggested / Nominal — Verify before CNC cutting',
    });
  }

  const material = '6061-T6 Aluminum';
  const thickness = `${nomT.toFixed(1)} mm`;
  const tolerances = 'ISO 2768-mK (±0.10 mm linear, ±0.5° angular)';
  const finish = 'As Machined / Deburred';
  const notes = [
    'Break all sharp edges and deburr 0.2 mm x 45° max unless otherwise specified.',
    'All dimensions are nominal / suggested from 2D reference — verify critical datums prior to CNC cutting.',
    'Thru-holes perpendicular to primary datum A within 0.05 mm.',
  ];
  const questions: QuestionForUser[] = [
    {
      id: 'q_thickness',
      target_field: 'thickness',
      question: 'Stock plate thickness is not visible in a single 2D view. Confirm thickness:',
      reason: '2D photo/sketch shows planar profile without edge depth scale.',
      default_value: '6.0 mm',
      suggested_options: ['3.0 mm', '5.0 mm', '6.0 mm', '10.0 mm', '12.0 mm'],
      unit: 'mm',
    },
    {
      id: 'q_scale',
      target_field: 'overall_width',
      question: 'Confirm overall part width (X-datum) to lock physical 1:1 CAM scale:',
      reason: 'No calibrated physical ruler detected in reference image.',
      default_value: `${nomW.toFixed(1)} mm`,
      suggested_options: ['80.0 mm', '100.0 mm', '120.0 mm', '150.0 mm', '200.0 mm'],
      unit: 'mm',
    },
  ];
  if (primaryHoleMm) {
    questions.push({
      id: 'q_hole_spec',
      target_field: 'primary_hole_diameter',
      question: `Are the detected circular holes (${circles.length}x) plain thru-holes or tapped threads?`,
      reason: 'Top-down contour cannot distinguish smooth clearance bores from internal threads.',
      default_value: `Ø${primaryHoleMm.toFixed(1)} mm Thru Clearance`,
      suggested_options: [
        `Ø${primaryHoleMm.toFixed(1)} mm Thru Clearance`,
        'M6 x 1.0 Tapped Thru',
        'M8 x 1.25 Tapped Thru',
        'Countersunk 90° Flat Head',
      ],
    });
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const titleBlock: TitleBlockData = {
    title: partName.toUpperCase(),
    drawing_number: drawingNumber,
    revision: 'A',
    material,
    thickness,
    finish,
    tolerances,
    units: 'mm',
    projection: '3rd Angle',
    scale: '1:1 NOMINAL',
    size: 'A3',
    drawn_by: 'TECHDRAW CAD',
    date: todayIso,
  };

  const analysisId = `br-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const analysis: AnalyzeResponse = {
    analysis_id: analysisId,
    part_slug: slugify(partName),
    original_filename: filename,
    reference_image_url: dataUrl,
    part_name_suggestion: partName,
    drawing_number: drawingNumber,
    units: 'mm',
    suggested_material: material,
    suggested_thickness: thickness,
    thickness_confidence: 'low',
    suggested_tolerances: tolerances,
    suggested_finish: finish,
    manufacturing_notes: notes,
    detected_features: features,
    questions_for_user: questions,
    orthographic_prompt: `Pure #FFFFFF background, crisp #000000 3rd-angle orthographic technical drawing (FRONT VIEW, TOP VIEW, LEFT SIDE VIEW) of ${partName}`,
    nominal_dimensions: {
      overall_width: nomW,
      overall_height: nomH,
      thickness: nomT,
      flange_depth: geom.has_bend ? Math.round(nomT * 5 * 10) / 10 : null,
      primary_hole_diameter: primaryHoleMm,
      dimensions_confirmed_by_user: false,
    },
    title_block: titleBlock,
    geometry_profile: geom,
    safety_banner: 'Suggested / Nominal — Verify before CNC cutting',
    ai_meta: {
      provider_used: 'deterministic_cv',
      notice:
        'Extracted outer contour, mounting holes, slots, and nominal envelope locally using deterministic CAD raster inspection.',
    },
  };

  return {
    analysis,
    referenceDataUrl: dataUrl,
    referenceBytes: dataUrlToBytes(dataUrl),
  };
}
