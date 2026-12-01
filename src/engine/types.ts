import type { VectorDocument } from './vectorDocument';

export interface RasterBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface Point {
  x: number;
  y: number;
}

export type CncLayerName =
  | 'outer_perimeter'
  | 'inner_pockets'
  | 'centerlines_score'
  | 'outer_profile'
  | 'holes'
  | 'centerlines'
  | 'features';

export type EngineMode =
  | 'auto'
  | 'cad_centerline'
  | 'polygonal_fretwork'
  | 'organic_curve'
  | 'contour_logo';

export type ResolvedMode =
  | 'cad_centerline'
  | 'polygonal_fretwork'
  | 'organic_curve'
  | 'contour_logo';

export type CncPresetId = 'laser' | 'plasma' | 'router' | 'custom';
export type SymmetryMode = 'none' | 'mirror_x' | 'mirror_y' | 'quad_mirror';
export type TileSourceUnit =
  | 'auto_cleanest'
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right';

export interface TileRepeatConfig {
  enabled: boolean;
  cols: number;
  rows: number;
  sourceUnit: TileSourceUnit;
  mirrorAlternate: boolean;
  weldToleranceMm?: number;
}

export interface CncPresetSpec {
  id: CncPresetId;
  label: string;
  shortLabel: string;
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
}

export const CNC_PRESETS: Record<Exclude<CncPresetId, 'custom'>, CncPresetSpec> = {
  laser: {
    id: 'laser',
    label: 'CO2 / Fiber Laser (0.2mm kerf / 1.0mm bridge)',
    shortLabel: 'Laser (0.2 / 1.0 mm)',
    kerfMm: 0.2,
    minBridgeMm: 1.0,
    minHoleMm: 0.8,
  },
  plasma: {
    id: 'plasma',
    label: 'Plasma Cutter (1.5mm kerf / 2.5mm bridge)',
    shortLabel: 'Plasma (1.5 / 2.5 mm)',
    kerfMm: 1.5,
    minBridgeMm: 2.5,
    minHoleMm: 3.0,
  },
  router: {
    id: 'router',
    label: 'CNC Router (3.175mm bit / 3.2mm bridge)',
    shortLabel: 'Router (3.175 / 3.2 mm)',
    kerfMm: 3.175,
    minBridgeMm: 3.2,
    minHoleMm: 3.2,
  },
};

export type DualViewMode = 'split' | 'centerline' | 'contour';
export type ContourFilterMode = 'all' | 'outer_only' | 'inner_only';

export interface DualViewPayload {
  available: boolean;
  defaultView: 'centerline' | 'contour';
  centerlineSvg: string;
  contourSvg: string;
  centerlineDocument?: VectorDocument | null;
  contourDocument?: VectorDocument | null;
}

// Tunable Master Engine thresholds
export const LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD = 18.0;
export const DASH_ASPECT_RATIO_THRESHOLD = 3.5;
export const DASH_MAX_THICKNESS_MM = 1.2;
export const CORNER_ANGLE_DEG_THRESHOLD = 35.0;
export const APEX_MERGE_DIST_MM = 0.4;
export const APEX_MAX_ANGLE_DEG = 110.0;
export const HOLLOW_WALL_MAX_OFFSET_MM = 2.2;
export const HOLLOW_WALL_AREA_RATIO_MIN = 0.45;
export const MIN_MICRO_FEATURE_MM2 = 1.6;
export const MIN_STROKE_MM = 0.35;

export type SourcePixelFormat = 'rgba8' | 'rgb8' | 'grayscale8' | 'indexed' | 'unknown';

export interface SourceRasterMetadata {
  originalWidth: number;
  originalHeight: number;
  pixelFormat: SourcePixelFormat;
  dpiX: number | null;
  dpiY: number | null;
  aspectRatio: number;
  fileSizeBytes?: number;
  fileName?: string;
  mimeType?: string;
}

export interface PreprocessingVersionRecord {
  id: 'native' | 'global_proxy' | 'enhanced' | 'working_grid' | 'tiled_native';
  label: string;
  width: number;
  height: number;
  scaleFactor: number;
  sharpenApplied: boolean;
  sharpenAmount: number;
  smoothingRadiusPx: number;
  purpose: string;
}

export interface SourceQualityDiagnostic {
  sourceResolution: {
    width: number;
    height: number;
    megapixels: number;
  };
  effectiveDesignResolution: {
    width: number;
    height: number;
    megapixels: number;
    bboxPx: { x: number; y: number; w: number; h: number };
  };
  estimatedEdgeSharpness: number;
  fgBgContrast: number;
  estimatedStrokeWidthRangePx: {
    min: number;
    median: number;
    max: number;
  };
  smallestMeaningfulGapPx: number;
  compressionArtifacts: number;
  resamplingUsed: boolean;
  resamplingReason: string;
  resamplingFactor: number;
  enhancementApplied: {
    sharpening: boolean;
    sharpeningAmount: number;
    smoothing: boolean;
    smoothingRadiusPx: number;
    shadingNormalized: boolean;
    polarityInverted: boolean;
  };
  tilingUsed: boolean;
  tileCount: number;
  tileOverlapPx: number;
  metadata: SourceRasterMetadata;
  versions: PreprocessingVersionRecord[];
}

export interface TilingSummary {
  used: boolean;
  tileCount: number;
  activeTileCount: number;
  overlapPx: number;
  deduplicatedContours: number;
}

export type RegionType =
  | 'geometric_cad'
  | 'organic_contour'
  | 'centerline_stroke'
  | 'typography'
  | 'repeated_motif'
  | 'circular_arc'
  | 'frame_border'
  | 'unknown_mixed';

export type SpecialistEngineKind =
  | 'CADPrimitiveEngine'
  | 'OrganicEngine'
  | 'CenterlineEngine'
  | 'TypographyEngine'
  | 'PatternEngine'
  | 'CircleArcEngine';

export interface RegionFeatures {
  bboxPx: { x: number; y: number; w: number; h: number };
  bboxMm: { x: number; y: number; w: number; h: number };
  areaPx2: number;
  areaMm2: number;
  perimeterPx: number;
  perimeterMm: number;
  strokeWidthEstimateMm: number;
  contourComplexity: number;
  holeCount: number;
  lineCurveRatio: number;
  circularity: number;
  symmetry: number;
  repeatedInstanceSimilarity: number;
  textLikeness: number;
  localDensity: number;
  connectivity: number;
}

export interface RegionDiagnostic {
  regionId: number;
  label: string;
  regionType: RegionType;
  specialist: SpecialistEngineKind;
  classificationConfidence: number;
  reconstructionConfidence: number;
  geometryConfidence: number;
  overallConfidence: number;
  lowConfidence: boolean;
  runnerUpType: RegionType | null;
  features: RegionFeatures;
  entityCount: number;
  formattedSummary: string;
}

export type TypographyStyleClass =
  | 'filled'
  | 'outlined'
  | 'single_line'
  | 'decorative';

export type TypographyCncSemantic =
  | 'cut'
  | 'engraving'
  | 'outline'
  | 'counter'
  | 'decorative_stroke';

export interface GlyphTopologyDiagnostic {
  glyphId: string;
  regionId: number;
  styleClass: TypographyStyleClass;
  bboxMm: { x: number; y: number; w: number; h: number };
  baselineOffsetMm: number;
  strokeThicknessMm: number;
  outerCount: number;
  counterCount: number;
  subContourCount: number;
  strokePathCount: number;
  componentCount: number;
  eulerNumber: number;
  cncSemantic: TypographyCncSemantic;
  exemplarSourceId?: string;
  repeatedGroupId?: string;
  geometrySource?: 'raster_topology' | 'exemplar_reuse';
  rasterFidelityIoU?: number;
  confidence: number;
}

export interface TextRegionDiagnostic {
  regionId: number;
  bboxPx: { x: number; y: number; w: number; h: number };
  bboxMm: { x: number; y: number; w: number; h: number };
  baselineAngleDeg: number;
  baselineYInterceptMm: number;
  estimatedCharCount: number;
  glyphCount: number;
  strokeThicknessMm: number;
  medianGlyphHeightMm: number;
  letterSpacingMm: number;
  wordSpacingMm: number;
  alignment: 'left' | 'center' | 'right' | 'baseline';
  styleClass: TypographyStyleClass;
  isFilled: boolean;
  isOutlined: boolean;
  isSingleLine: boolean;
  isDecorative: boolean;
  hasCounters: boolean;
  counterCount: number;
  repeatedGlyphClusters: number;
  reusedExemplarCount: number;
  rasterFidelityIoU?: number;
  fontMatchEvaluation?: {
    attempted: boolean;
    accepted: boolean;
    reason: string;
  };
  confidence: number;
  glyphs: GlyphTopologyDiagnostic[];
}

export type PatternTransformKind =
  | 'translation'
  | 'rotation'
  | 'mirror_x'
  | 'mirror_y'
  | 'mirror_diag'
  | 'uniform_scale'
  | 'rotation_and_scale'
  | 'rotational_array'
  | 'grid_repeat';

export type PatternInstanceStatus =
  | 'exemplar'
  | 'propagated'
  | 'recovered_detail'
  | 'variant_preserved';

export interface PatternInstanceDiagnostic {
  instanceId: string;
  instanceIndex: number;
  sourceUnitId: number;
  status: PatternInstanceStatus;
  exemplarScore: number;
  edgeClarity: number;
  completeness: number;
  topologyStability: number;
  ambiguityPenalty: number;
  consensusAgreement: number;
  prePropagationSimilarity: number;
  postPropagationIoU: number;
  postPropagationContourScore: number;
  transformKind: PatternTransformKind;
  rotationDeg: number;
  scaleFactor: number;
  mirrored: boolean;
  mirrorAxis?: 'x' | 'y' | 'diag';
  bboxMm: { x: number; y: number; w: number; h: number };
  reason?: string;
}

export interface PatternGroupDiagnostic {
  groupId: string;
  regionId: number;
  patternKind: 'motif_family' | 'circle_array' | 'typography_repeat';
  instanceCount: number;
  convergedCount: number;
  preservedVariantCount: number;
  recoveredDetailCount: number;
  dominantTransform: PatternTransformKind;
  transformLabel: string;
  exemplarInstanceIndex: number;
  exemplarUnitId: number;
  exemplarScore: number;
  confidence: number;
  isHierarchical: boolean;
  subMotifCount: number;
  disabledByUser: boolean;
  gridDetected?: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  rotationalSymmetryCenterMm?: Point;
  formattedSummary: string;
  instances: PatternInstanceDiagnostic[];
}

export interface RegionalAnalysisSummary {
  enabled: boolean;
  usedMixedPipeline: boolean;
  globalPrior: ResolvedMode;
  regionCount: number;
  distinctTypes: RegionType[];
  lowConfidenceCount: number;
  regions: RegionDiagnostic[];
  summaryLines: string[];
  typographyRegions?: TextRegionDiagnostic[];
  patternGroups?: PatternGroupDiagnostic[];
}

export type SharpenMode = 'off' | 'auto' | 'force';

export interface VectorizeOptions {
  /** Edge-preserving pre-smoothing radius in source pixels (recommended 0.5–1.2px). */
  smoothingRadiusPx?: number;
  /** Minimum enclosed area in source px² below which closed contours are discarded as noise. */
  minAreaPx2?: number;
  /** Maximum quantized colors in Graphic / Illustration Fill mode. */
  maxColors?: number;
  /** Snap straight CAD/Polygonal lines within ±1.5° of 0/22.5/30/45/60/67.5/90°. */
  angleSnap?: boolean;
  /** Snap circular hole diameters within ±0.15 mm to standard metric diameters. */
  snapHoleDiameters?: boolean;
  /** Physical RDP simplification tolerance in mm for polygonal/fretwork reconstruction. */
  polygonalToleranceMm?: number;
  /** Symmetry enforcement across X, Y, or both axes with 0.05 mm vertex welding. */
  symmetryMode?: SymmetryMode;
  /** Optional Master Motif / Tile Repeat tool configuration. */
  tileRepeat?: TileRepeatConfig;
  /** Automatic periodic repeating-grid detection & canonical motif snap in Polygonal Fretwork mode (default true). */
  autoGridSnap?: boolean;
  /** Physical CNC machine validation thresholds (mm). */
  kerfMm?: number;
  minBridgeMm?: number;
  minHoleMm?: number;
  /** Detect hollow/double-walled typography and collapse double walls in Centerline View (default true). */
  hollowStrokeDetection?: boolean;
  /** Skip Contour View generation when input is purely centerline/score geometry. */
  skipContourView?: boolean;
  /** Optional inner/outer contour stripping filter ('all' | 'outer_only' | 'inner_only'). */
  contourFilter?: ContourFilterMode;
  /** Optional guarded similarity-clustering pass for rotated/translated repeated motifs. */
  normalizeRepeatedShapes?: boolean;
  /** Optional source file metadata captured during image ingestion. */
  sourceMetadata?: Partial<SourceRasterMetadata>;
  /** Preserve native high-resolution pixels without downsampling (default true). */
  preserveNativeResolution?: boolean;
  /** Skip low-res upscaling entirely and run strictly at 1:1 native resolution. */
  skipResampling?: boolean;
  /** Sharpening policy: 'off' (default), 'auto' (blur-gated), or 'force'. */
  sharpenMode?: SharpenMode;
  /** Explicit sharpen amount (0..1) when sharpenMode is 'auto' or 'force'. */
  sharpenAmount?: number;
  /** Single-pass native max longest edge before tiled processing engages (default 2800). */
  maxDirectPx?: number;
  /** Enable overlapping tiled extraction for images above maxDirectPx (default true). */
  enableTiling?: boolean;
  /** Tile width/height in native pixels when tiling is active (default 1500). */
  tileSizePx?: number;
  /** Overlap margin in native pixels between adjacent tiles (default 200). */
  tileOverlapPx?: number;
  /** Enable deterministic region-level segmentation & specialist routing (default true in auto mode). */
  regionalAnalysis?: boolean;
  /** Force multi-specialist regional reconstruction merge even when only one specialist dominates. */
  forceRegionalMerge?: boolean;
  /** Enable evidence-based Pattern Reconstruction Engine (default true). */
  enablePatternEngine?: boolean;
  /** Group IDs whose pattern propagation is disabled by user override (retains Stage A geometry). */
  disabledPatternGroupIds?: string[];
  /** Internal recursion guard when generating synchronized Dual-View SVGs. */
  _skipDualView?: boolean;
  /** Internal recursion guard for tile sub-runs. */
  _insideTileRun?: boolean;
}

export interface CncCircle {
  cx: number;
  cy: number;
  r: number;
  layer: CncLayerName;
  fill?: string;
  stroke?: string;
  dashed?: boolean;
  isTypography?: boolean;
}

export interface CncPath {
  d: string;
  layer: CncLayerName;
  fill?: string;
  fillRule?: 'evenodd' | 'nonzero';
  stroke?: string;
  strokeWidth?: string;
  dashed?: boolean;
  isTypography?: boolean;
}

export type CncWarningKind = 'thin_bridge' | 'sub_kerf_hole' | 'micro_island';

export interface CncWarning {
  id: string;
  kind: CncWarningKind;
  severity: 'error' | 'warning';
  xMm: number;
  yMm: number;
  p1Mm?: Point;
  p2Mm?: Point;
  radiusMm?: number;
  actualMm: number;
  requiredMm: number;
  title: string;
  detail: string;
}

export interface CamValidationSummary {
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
  thinBridgeCount: number;
  subKerfHoleCount: number;
  microIslandCount: number;
  warnings: CncWarning[];
}

export interface CncPreprocessResult {
  binaryMask: Uint8Array;
  edt: Float32Array;
  /** Continuous sub-pixel grayscale ink intensity field (0..255). */
  inkField: Float32Array;
  /** Optional edge-preserving RGB buffer (3 bytes/px) for multi-color graphic mode. */
  smoothedRgb: Uint8Array | null;
  isColorImage: boolean;
  shadingNormalized: boolean;
  isoLevel: number;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  upscaleFactor: number;
  otsuThreshold: number;
  smoothingRadiusPx: number;
  sharpeningApplied?: boolean;
  sharpeningAmount?: number;
  polarityInverted?: boolean;
  sourceDiagnostic?: SourceQualityDiagnostic;
}

export interface CncVectorResult {
  svg: string;
  widthMm: number;
  heightMm: number;
  pixelWidth: number;
  pixelHeight: number;
  originalWidth: number;
  originalHeight: number;
  upscaleFactor: number;
  requestedMode: EngineMode;
  resolvedMode: ResolvedMode;
  outerCount: number;
  holeCount: number;
  featureCount: number;
  centerlineCount: number;
  lineCount: number;
  circleCount: number;
  arcCount: number;
  bezierCount: number;
  dedupedSegments: number;
  filteredNoiseCount: number;
  paletteColors: string[];
  otsuThreshold: number;
  smoothingRadiusPx: number;
  minAreaPx2: number;
  symmetryMode: SymmetryMode;
  tileRepeatApplied: boolean;
  autoGridDetected: { cols: number; rows: number; dxMm: number; dyMm: number } | null;
  validation: CamValidationSummary;
  svgBytes: number;
  elapsedMs: number;
  preprocessed: CncPreprocessResult;
  isLineArt: boolean;
  hollowTextDetected: boolean;
  perimeterAreaRatio: number;
  estimatedStrokeWidthMm: number;
  centerlineSvg: string | null;
  contourSvg: string | null;
  dualView: DualViewPayload | null;
  document?: VectorDocument;
  centerlineDocument?: VectorDocument | null;
  contourDocument?: VectorDocument | null;
  sourceDiagnostic?: SourceQualityDiagnostic;
  tilingSummary?: TilingSummary;
  regionalAnalysis?: RegionalAnalysisSummary;
}
