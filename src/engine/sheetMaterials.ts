export type SheetMaterialId =
  | 'mild_steel'
  | 'stainless_304'
  | 'aluminum'
  | 'galvanized'
  | 'cast_acrylic'
  | 'plywood_mdf';

export type MachineProfileId =
  | 'fiber_laser'
  | 'co2_laser'
  | 'cnc_plasma'
  | 'waterjet';

export type PostProcessorId = 'grbl_laser' | 'mach3_plasma' | 'fanuc_2d';
export type LeadInType = 'arc' | 'linear';

export interface MachineProfileSpec {
  id: MachineProfileId;
  label: string;
  shortLabel: string;
  defaultPostProcessor: PostProcessorId;
  minHoleThicknessMultiplier: number;
  rapidRateMmMin: number;
  supportsMetal: boolean;
  supportsNonMetal: boolean;
}

export interface MaterialCatalogSpec {
  id: SheetMaterialId;
  name: string;
  category: 'metal' | 'nonmetal';
  thicknessesMm: readonly number[];
  recommendedMachine: MachineProfileId;
  finish: string;
}

export interface SheetCamPresetConfig {
  materialId: SheetMaterialId;
  materialName: string;
  thicknessMm: number;
  machineId: MachineProfileId;
  machineLabel: string;
  presetLabel: string;
  kerfMm: number;
  feedRateMmMin: number;
  scoreFeedRateMmMin: number;
  rapidRateMmMin: number;
  pierceDelayS: number;
  leadInType: LeadInType;
  leadInLengthMm: number;
  leadOutLengthMm: number;
  overcutMm: number;
  minHoleMm: number;
  minBridgeMm: number;
  minHoleMultiplier: number;
  postProcessor: PostProcessorId;
  tabsRecommended: boolean;
  finish: string;
}

export const DEFAULT_SHEET_MATERIAL_ID: SheetMaterialId = 'mild_steel';
export const DEFAULT_SHEET_THICKNESS_MM = 2.0;
export const DEFAULT_MACHINE_ID: MachineProfileId = 'fiber_laser';

export const MACHINE_PROFILES: Record<MachineProfileId, MachineProfileSpec> = {
  fiber_laser: {
    id: 'fiber_laser',
    label: 'Fiber Laser (1kW–3kW Sheet Metal)',
    shortLabel: 'Fiber Laser',
    defaultPostProcessor: 'grbl_laser',
    minHoleThicknessMultiplier: 1.0,
    rapidRateMmMin: 15000,
    supportsMetal: true,
    supportsNonMetal: false,
  },
  co2_laser: {
    id: 'co2_laser',
    label: 'CO₂ Laser (Non-Metal / Acrylic / Wood)',
    shortLabel: 'CO₂ Laser',
    defaultPostProcessor: 'grbl_laser',
    minHoleThicknessMultiplier: 1.0,
    rapidRateMmMin: 12000,
    supportsMetal: false,
    supportsNonMetal: true,
  },
  cnc_plasma: {
    id: 'cnc_plasma',
    label: 'CNC Plasma (Hypertherm / Standard Torch)',
    shortLabel: 'CNC Plasma',
    defaultPostProcessor: 'mach3_plasma',
    minHoleThicknessMultiplier: 1.5,
    rapidRateMmMin: 8000,
    supportsMetal: true,
    supportsNonMetal: false,
  },
  waterjet: {
    id: 'waterjet',
    label: 'Waterjet (Abrasive 2D Sheet)',
    shortLabel: 'Waterjet',
    defaultPostProcessor: 'fanuc_2d',
    minHoleThicknessMultiplier: 1.0,
    rapidRateMmMin: 7500,
    supportsMetal: true,
    supportsNonMetal: true,
  },
};

export const POST_PROCESSOR_OPTIONS: ReadonlyArray<{
  id: PostProcessorId;
  label: string;
}> = [
  { id: 'grbl_laser', label: 'GRBL / Laser (G21 mm, M4/M5)' },
  { id: 'mach3_plasma', label: 'Mach3 / Plasma (G21 mm, M03/M05 + G04)' },
  { id: 'fanuc_2d', label: 'Generic Fanuc / Standard 2D CNC' },
];

export const SHEET_MATERIALS: Record<SheetMaterialId, MaterialCatalogSpec> = {
  mild_steel: {
    id: 'mild_steel',
    name: 'Mild Steel (CR/HR)',
    category: 'metal',
    thicknessesMm: [1.0, 1.5, 2.0, 3.0, 6.0],
    recommendedMachine: 'fiber_laser',
    finish: 'As Cut / Mill Scale',
  },
  stainless_304: {
    id: 'stainless_304',
    name: 'Stainless Steel (304)',
    category: 'metal',
    thicknessesMm: [1.0, 1.5, 2.0, 3.0],
    recommendedMachine: 'fiber_laser',
    finish: '2B / Brushed Stainless',
  },
  aluminum: {
    id: 'aluminum',
    name: 'Aluminum (5052/6061)',
    category: 'metal',
    thicknessesMm: [1.5, 2.0, 3.0],
    recommendedMachine: 'fiber_laser',
    finish: 'Mill Finish / Deburred',
  },
  galvanized: {
    id: 'galvanized',
    name: 'Galvanized Sheet',
    category: 'metal',
    thicknessesMm: [1.2, 1.5, 2.0],
    recommendedMachine: 'fiber_laser',
    finish: 'Zinc Galvanized',
  },
  cast_acrylic: {
    id: 'cast_acrylic',
    name: 'Cast Acrylic (PMMA)',
    category: 'nonmetal',
    thicknessesMm: [3.0, 5.0, 8.0],
    recommendedMachine: 'co2_laser',
    finish: 'Flame-Polished Laser Edge',
  },
  plywood_mdf: {
    id: 'plywood_mdf',
    name: 'Plywood / MDF & Foam Board',
    category: 'nonmetal',
    thicknessesMm: [3.0, 6.0],
    recommendedMachine: 'co2_laser',
    finish: 'Clean Laser Edge',
  },
};

// Exact cut tables: [kerfMm, feedRateMmMin, pierceDelayS, leadInLengthMm]
const EXPLICIT_CUT_TABLES: Record<string, readonly [number, number, number, number]> = {
  'mild_steel|1.0|fiber_laser': [0.12, 6500, 0.08, 1.2],
  'mild_steel|1.5|fiber_laser': [0.14, 5200, 0.12, 1.4],
  'mild_steel|2.0|fiber_laser': [0.15, 4200, 0.15, 1.5],
  'mild_steel|3.0|fiber_laser': [0.18, 2800, 0.25, 2.0],
  'mild_steel|6.0|fiber_laser': [0.25, 1300, 0.55, 3.0],

  'mild_steel|1.0|cnc_plasma': [1.0, 4800, 0.15, 3.0],
  'mild_steel|1.5|cnc_plasma': [1.1, 4200, 0.2, 3.2],
  'mild_steel|2.0|cnc_plasma': [1.15, 3600, 0.25, 3.5],
  'mild_steel|3.0|cnc_plasma': [1.2, 3100, 0.35, 4.0],
  'mild_steel|6.0|cnc_plasma': [1.5, 1900, 0.6, 5.0],

  'stainless_304|1.0|fiber_laser': [0.12, 6200, 0.1, 1.2],
  'stainless_304|1.5|fiber_laser': [0.14, 4800, 0.15, 1.4],
  'stainless_304|2.0|fiber_laser': [0.16, 3600, 0.2, 1.6],
  'stainless_304|3.0|fiber_laser': [0.2, 2200, 0.3, 2.2],

  'stainless_304|1.0|cnc_plasma': [1.1, 4200, 0.2, 3.0],
  'stainless_304|1.5|cnc_plasma': [1.15, 3800, 0.25, 3.2],
  'stainless_304|2.0|cnc_plasma': [1.2, 3300, 0.3, 3.5],
  'stainless_304|3.0|cnc_plasma': [1.3, 2600, 0.4, 4.0],

  'aluminum|1.5|fiber_laser': [0.16, 4600, 0.15, 1.5],
  'aluminum|2.0|fiber_laser': [0.18, 3400, 0.2, 1.8],
  'aluminum|3.0|fiber_laser': [0.22, 2000, 0.35, 2.2],

  'aluminum|1.5|cnc_plasma': [1.15, 4600, 0.2, 3.2],
  'aluminum|2.0|cnc_plasma': [1.25, 4000, 0.25, 3.5],
  'aluminum|3.0|cnc_plasma': [1.35, 3200, 0.35, 4.0],

  'galvanized|1.2|fiber_laser': [0.13, 5600, 0.1, 1.3],
  'galvanized|1.5|fiber_laser': [0.14, 4900, 0.14, 1.5],
  'galvanized|2.0|fiber_laser': [0.16, 3900, 0.18, 1.6],

  'galvanized|1.2|cnc_plasma': [1.1, 4400, 0.18, 3.0],
  'galvanized|1.5|cnc_plasma': [1.15, 4000, 0.22, 3.2],
  'galvanized|2.0|cnc_plasma': [1.2, 3500, 0.26, 3.5],

  'cast_acrylic|3.0|co2_laser': [0.2, 1500, 0.05, 1.2],
  'cast_acrylic|5.0|co2_laser': [0.22, 950, 0.08, 1.5],
  'cast_acrylic|8.0|co2_laser': [0.26, 540, 0.12, 1.8],

  'plywood_mdf|3.0|co2_laser': [0.18, 1800, 0.04, 1.0],
  'plywood_mdf|6.0|co2_laser': [0.24, 850, 0.08, 1.4],
};

export function resolveSheetCamPreset(
  materialId: SheetMaterialId = DEFAULT_SHEET_MATERIAL_ID,
  thicknessMm: number = DEFAULT_SHEET_THICKNESS_MM,
  machineId?: MachineProfileId,
): SheetCamPresetConfig {
  const mat = SHEET_MATERIALS[materialId] ?? SHEET_MATERIALS[DEFAULT_SHEET_MATERIAL_ID];
  const resolvedMachineId =
    machineId && MACHINE_PROFILES[machineId] ? machineId : mat.recommendedMachine;
  const mach = MACHINE_PROFILES[resolvedMachineId];

  const thk = Math.max(0.3, Number.isFinite(thicknessMm) ? thicknessMm : mat.thicknessesMm[0]);
  let nearestThk = mat.thicknessesMm[0];
  let bestDiff = Infinity;
  for (const cand of mat.thicknessesMm) {
    const d = Math.abs(cand - thk);
    if (d < bestDiff) {
      bestDiff = d;
      nearestThk = cand;
    }
  }

  const key = `${mat.id}|${nearestThk.toFixed(1)}|${mach.id}`;
  let kerfMm: number;
  let feedRateMmMin: number;
  let pierceDelayS: number;
  let leadInLengthMm: number;

  const exact = EXPLICIT_CUT_TABLES[key];
  if (exact) {
    [kerfMm, feedRateMmMin, pierceDelayS, leadInLengthMm] = exact;
  } else if (mach.id === 'waterjet') {
    kerfMm = mat.category === 'metal' ? 0.8 : 0.7;
    const baseFeed = mat.category === 'metal' ? 950 : 1800;
    feedRateMmMin = Math.max(180, Math.round(baseFeed / Math.max(0.6, thk * 0.55)));
    pierceDelayS = Number((0.4 + thk * 0.18).toFixed(2));
    leadInLengthMm = Number(Math.max(2.0, kerfMm * 3.0).toFixed(2));
  } else if (mach.id === 'cnc_plasma') {
    kerfMm = Number((1.0 + thk * 0.08).toFixed(2));
    feedRateMmMin = Math.max(900, Math.round(5400 / Math.max(1.0, thk * 0.52)));
    pierceDelayS = Number((0.15 + thk * 0.07).toFixed(2));
    leadInLengthMm = Number(Math.max(3.0, kerfMm * 3.0).toFixed(2));
  } else if (mach.id === 'co2_laser') {
    kerfMm = Number((0.16 + thk * 0.015).toFixed(2));
    feedRateMmMin = Math.max(350, Math.round(3200 / Math.max(1.0, thk * 0.72)));
    pierceDelayS = Number((0.04 + thk * 0.01).toFixed(2));
    leadInLengthMm = Number(Math.max(1.0, thk * 0.3).toFixed(2));
  } else {
    kerfMm = Number((0.1 + thk * 0.025).toFixed(2));
    feedRateMmMin = Math.max(600, Math.round(6800 / Math.max(1.0, thk * 0.85)));
    pierceDelayS = Number((0.06 + thk * 0.06).toFixed(2));
    leadInLengthMm = Number(Math.max(1.2, thk * 0.6).toFixed(2));
  }

  const minHoleMm = Number(
    Math.max(kerfMm * 1.35, thk * mach.minHoleThicknessMultiplier).toFixed(2),
  );
  const minBridgeMm = Number(
    Math.max(kerfMm * 2.0, thk * (mach.id === 'cnc_plasma' ? 1.2 : 1.0), 1.0).toFixed(2),
  );
  const leadInType: LeadInType = mach.id === 'co2_laser' ? 'linear' : 'arc';
  const leadOutLengthMm = Number(Math.max(0.4, leadInLengthMm * 0.35).toFixed(2));
  const overcutMm = mach.id === 'fiber_laser' || mach.id === 'co2_laser' ? 0.15 : 0.35;
  const scoreFeedRateMmMin = Math.min(6000, Math.max(1200, Math.round(feedRateMmMin * 1.15)));

  return {
    materialId: mat.id,
    materialName: mat.name,
    thicknessMm: Number(thk.toFixed(2)),
    machineId: mach.id,
    machineLabel: mach.label,
    presetLabel: `${thk}mm ${mat.name} — ${mach.shortLabel}`,
    kerfMm,
    feedRateMmMin,
    scoreFeedRateMmMin,
    rapidRateMmMin: mach.rapidRateMmMin,
    pierceDelayS,
    leadInType,
    leadInLengthMm,
    leadOutLengthMm,
    overcutMm,
    minHoleMm,
    minBridgeMm,
    minHoleMultiplier: mach.minHoleThicknessMultiplier,
    postProcessor: mach.defaultPostProcessor,
    tabsRecommended: thk <= 3.0 && mach.id !== 'co2_laser',
    finish: mat.finish,
  };
}
