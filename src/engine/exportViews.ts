import { CncVectorResult, DualViewMode } from './types';
import {
  buildVectorDocument,
  GeometryEntity,
  resolveWorldPrimitives,
  serializeVectorDocumentToSvg,
  VectorDocument,
} from './vectorDocument';

export type ExportViewId =
  | 'active'
  | 'centerline_only'
  | 'contour_only'
  | 'outer_only'
  | 'pockets_only'
  | 'score_only';

export interface ExportViewOption {
  id: ExportViewId;
  label: string;
  available: boolean;
}

export interface ResolvedExportPayload {
  svg: string;
  document?: VectorDocument;
  suffix: string;
  label: string;
}

const OUTER_LAYER_IDS = ['outer_perimeter', 'outer_profile'];
const POCKET_LAYER_IDS = ['inner_pockets', 'holes'];
const SCORE_LAYER_IDS = ['centerlines_score', 'centerlines', 'features'];

function readXmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const m = attrs.match(re);
  return m ? m[1] : null;
}

/**
 * Checks whether a canonical `VectorDocument` contains any resolved primitives on the given layers.
 */
export function hasDocumentGeometryInLayers(
  doc: VectorDocument | null | undefined,
  layerIds: string[],
): boolean {
  if (!doc) return false;
  const keepSet = new Set(layerIds);
  return resolveWorldPrimitives(doc).some((ent) => keepSet.has(ent.layer));
}

/**
 * Filters a canonical `VectorDocument` to keep only entities matching `keepLayerIds`
 * (preserving transitive referenced prototypes and hierarchical groups without SVG XML parsing).
 */
export function filterVectorDocumentLayers(
  doc: VectorDocument,
  keepLayerIds: string[],
): VectorDocument {
  const keepSet = new Set(keepLayerIds);
  const entityMap = new Map<string, GeometryEntity>();
  for (const ent of doc.entities) entityMap.set(ent.id, ent);

  const subtreeHasKeptLayer = (id: string, depth = 0, seen = new Set<string>()): boolean => {
    if (depth > 16 || seen.has(id)) return false;
    seen.add(id);
    const ent = entityMap.get(id);
    if (!ent) return false;
    if (ent.kind === 'group') {
      return ent.childIds.some((cid) => subtreeHasKeptLayer(cid, depth + 1, seen));
    }
    if (ent.kind === 'instance') {
      const target = entityMap.get(ent.sourceId);
      if (!target) return false;
      if (target.kind === 'group' || target.kind === 'instance') {
        return subtreeHasKeptLayer(target.id, depth + 1, seen);
      }
      return keepSet.has(ent.layer ?? target.layer);
    }
    return keepSet.has(ent.layer);
  };

  const keptIds = new Set<string>();
  const includeSubtree = (id: string, depth = 0) => {
    if (depth > 16 || keptIds.has(id)) return;
    const ent = entityMap.get(id);
    if (!ent) return;
    if (ent.kind === 'group') {
      const validChildren = ent.childIds.filter((cid) => subtreeHasKeptLayer(cid));
      if (validChildren.length === 0) return;
      keptIds.add(id);
      for (const cid of validChildren) includeSubtree(cid, depth + 1);
      return;
    }
    if (ent.kind === 'instance') {
      if (!subtreeHasKeptLayer(id)) return;
      keptIds.add(id);
      includeSubtree(ent.sourceId, depth + 1);
      return;
    }
    if (keepSet.has(ent.layer) || ent.parentId === '__proto__') {
      keptIds.add(id);
    }
  };

  for (const ent of doc.entities) {
    if (ent.parentId === '__proto__') continue;
    if (subtreeHasKeptLayer(ent.id)) {
      includeSubtree(ent.id);
    }
  }

  const keptEntities: GeometryEntity[] = [];
  for (const ent of doc.entities) {
    if (!keptIds.has(ent.id)) continue;
    if (ent.kind === 'group') {
      keptEntities.push({
        ...ent,
        childIds: ent.childIds.filter((cid) => keptIds.has(cid)),
      });
    } else {
      keptEntities.push(ent);
    }
  }

  return buildVectorDocument({
    widthMm: doc.widthMm,
    heightMm: doc.heightMm,
    decimals: doc.decimals,
    solidContour: doc.solidContour,
    entities: keptEntities,
    metadata: doc.metadata,
  });
}

/**
 * Checks whether any `<g id="...">` matching `layerIds` contains drawable vector primitives (fallback for legacy raw SVGs).
 */
export function hasSvgGeometryInLayers(svgXml: string | null | undefined, layerIds: string[]): boolean {
  if (!svgXml) return false;
  const keepSet = new Set(layerIds);
  const groupRe = /<g\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/g>)/gi;
  let match: RegExpExecArray | null;
  while ((match = groupRe.exec(svgXml)) !== null) {
    const gid = readXmlAttr(match[1], 'id');
    const body = match[2] ?? '';
    if (gid && keepSet.has(gid) && /<(?:path|circle|ellipse|line|polyline|polygon|rect)\b/i.test(body)) {
      return true;
    }
  }
  return false;
}

/**
 * Filters a raw SVG document by `<g id="...">` layers (used only when no canonical `VectorDocument` is attached).
 */
export function filterCncSvgLayers(svgXml: string, keepLayerIds: string[]): string {
  if (!svgXml) return '';
  const svgOpenMatch = svgXml.match(/<svg\b[^>]*>/i);
  if (!svgOpenMatch) return svgXml;

  const keepSet = new Set(keepLayerIds);
  const keptGroups: string[] = [];
  const groupRe = /<g\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/g>)/gi;
  let match: RegExpExecArray | null;
  while ((match = groupRe.exec(svgXml)) !== null) {
    const gid = readXmlAttr(match[1], 'id');
    if (gid && keepSet.has(gid)) {
      keptGroups.push(`  ${match[0].trim()}`);
    }
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    svgOpenMatch[0],
    ...keptGroups,
    '</svg>',
    '',
  ].join('\n');
}

export function getAvailableExportViews(
  result: CncVectorResult | null,
  dualViewMode: DualViewMode,
): ExportViewOption[] {
  if (!result) {
    return [
      { id: 'active', label: 'Active View', available: false },
      { id: 'centerline_only', label: 'Centerline View Only', available: false },
      { id: 'contour_only', label: 'Contour View Only', available: false },
      { id: 'outer_only', label: 'Outer Perimeter Only', available: false },
      { id: 'pockets_only', label: 'Inner Pockets Only', available: false },
      { id: 'score_only', label: 'Score / Etch Only', available: false },
    ];
  }

  const activeLabel = result.dualView?.available
    ? dualViewMode === 'centerline'
      ? 'Active (Centerline)'
      : dualViewMode === 'contour'
        ? 'Active (Contour)'
        : `Active (${result.dualView.defaultView === 'centerline' ? 'Centerline' : 'Contour'})`
    : 'Active View (All Layers)';

  const primaryDoc =
    result.dualView?.available && dualViewMode === 'contour'
      ? (result.dualView.contourDocument ?? result.contourDocument)
      : result.dualView?.available && dualViewMode === 'centerline'
        ? (result.dualView.centerlineDocument ?? result.centerlineDocument)
        : result.document;

  const primarySvg =
    result.dualView?.available && dualViewMode === 'contour'
      ? result.dualView.contourSvg
      : result.dualView?.available && dualViewMode === 'centerline'
        ? result.dualView.centerlineSvg
        : result.svg;

  const hasOuter = primaryDoc || result.document
    ? hasDocumentGeometryInLayers(primaryDoc, OUTER_LAYER_IDS) ||
      hasDocumentGeometryInLayers(result.document, OUTER_LAYER_IDS)
    : hasSvgGeometryInLayers(primarySvg, OUTER_LAYER_IDS) ||
      hasSvgGeometryInLayers(result.svg, OUTER_LAYER_IDS);

  const hasPockets = primaryDoc || result.document
    ? hasDocumentGeometryInLayers(primaryDoc, POCKET_LAYER_IDS) ||
      hasDocumentGeometryInLayers(result.dualView?.contourDocument ?? result.contourDocument, POCKET_LAYER_IDS) ||
      hasDocumentGeometryInLayers(result.document, POCKET_LAYER_IDS)
    : hasSvgGeometryInLayers(primarySvg, POCKET_LAYER_IDS) ||
      hasSvgGeometryInLayers(result.dualView?.contourSvg, POCKET_LAYER_IDS) ||
      hasSvgGeometryInLayers(result.svg, POCKET_LAYER_IDS);

  const hasScore = primaryDoc || result.document
    ? hasDocumentGeometryInLayers(result.dualView?.centerlineDocument ?? result.centerlineDocument, SCORE_LAYER_IDS) ||
      hasDocumentGeometryInLayers(result.document, SCORE_LAYER_IDS)
    : hasSvgGeometryInLayers(result.dualView?.centerlineSvg, SCORE_LAYER_IDS) ||
      hasSvgGeometryInLayers(result.centerlineSvg, SCORE_LAYER_IDS) ||
      hasSvgGeometryInLayers(result.svg, SCORE_LAYER_IDS);

  const hasContour =
    Boolean(result.dualView?.available) ||
    Boolean(result.contourSvg) ||
    Boolean(result.contourDocument) ||
    result.resolvedMode !== 'cad_centerline';

  return [
    { id: 'active', label: activeLabel, available: true },
    { id: 'centerline_only', label: 'Centerline View Only', available: true },
    { id: 'contour_only', label: 'Contour View Only', available: hasContour },
    { id: 'outer_only', label: 'Outer Perimeter Only', available: hasOuter },
    { id: 'pockets_only', label: 'Inner Pockets Only', available: hasPockets },
    { id: 'score_only', label: 'Score / Etch Only', available: hasScore },
  ];
}

export function resolveExportViewPayload(params: {
  exportView: ExportViewId;
  dualViewMode: DualViewMode;
  result: CncVectorResult;
  getFallbackCenterlineSvg?: () => string | null;
  getFallbackContourSvg?: () => string | null;
}): ResolvedExportPayload {
  const { exportView, dualViewMode, result, getFallbackCenterlineSvg, getFallbackContourSvg } = params;

  const activeBaseDoc =
    result.dualView?.available && dualViewMode === 'centerline'
      ? (result.dualView.centerlineDocument ?? result.centerlineDocument ?? result.document)
      : result.dualView?.available && dualViewMode === 'contour'
        ? (result.dualView.contourDocument ?? result.contourDocument ?? result.document)
        : result.document;

  const activeBaseSvg =
    result.dualView?.available && dualViewMode === 'centerline'
      ? result.dualView.centerlineSvg
      : result.dualView?.available && dualViewMode === 'contour'
        ? result.dualView.contourSvg
        : result.svg;

  if (exportView === 'active') {
    const suffix =
      result.dualView?.available && dualViewMode !== 'split'
        ? dualViewMode
        : result.dualView?.available
          ? result.dualView.defaultView
          : '';
    return {
      svg: activeBaseSvg,
      document: activeBaseDoc,
      suffix,
      label: 'Active View',
    };
  }

  if (exportView === 'centerline_only') {
    const clDoc =
      result.dualView?.centerlineDocument ??
      result.centerlineDocument ??
      (result.resolvedMode === 'cad_centerline' ? result.document : undefined);
    const clSvg =
      result.dualView?.centerlineSvg ??
      result.centerlineSvg ??
      (result.resolvedMode === 'cad_centerline' ? result.svg : getFallbackCenterlineSvg?.()) ??
      result.svg;
    return {
      svg: clSvg,
      document: clDoc ?? undefined,
      suffix: 'centerline',
      label: 'Centerline View Only',
    };
  }

  if (exportView === 'contour_only') {
    const ctDoc =
      result.dualView?.contourDocument ??
      result.contourDocument ??
      (result.document
        ? filterVectorDocumentLayers(result.document, [...OUTER_LAYER_IDS, ...POCKET_LAYER_IDS])
        : undefined);
    const ctSvg =
      result.dualView?.contourSvg ??
      result.contourSvg ??
      (result.resolvedMode === 'cad_centerline' ? getFallbackContourSvg?.() : null) ??
      (ctDoc ? serializeVectorDocumentToSvg(ctDoc) : filterCncSvgLayers(result.svg, [...OUTER_LAYER_IDS, ...POCKET_LAYER_IDS]));
    return {
      svg: ctSvg,
      document: ctDoc ?? undefined,
      suffix: 'contour',
      label: 'Contour View Only',
    };
  }

  if (exportView === 'outer_only') {
    if (activeBaseDoc || result.document) {
      const sourceDoc = hasDocumentGeometryInLayers(activeBaseDoc, OUTER_LAYER_IDS)
        ? activeBaseDoc!
        : result.document!;
      const filteredDoc = filterVectorDocumentLayers(sourceDoc, OUTER_LAYER_IDS);
      return {
        svg: serializeVectorDocumentToSvg(filteredDoc),
        document: filteredDoc,
        suffix: 'outer-perimeter',
        label: 'Outer Perimeter Only',
      };
    }
    const sourceSvg = hasSvgGeometryInLayers(activeBaseSvg, OUTER_LAYER_IDS)
      ? activeBaseSvg
      : result.svg;
    return {
      svg: filterCncSvgLayers(sourceSvg, OUTER_LAYER_IDS),
      suffix: 'outer-perimeter',
      label: 'Outer Perimeter Only',
    };
  }

  if (exportView === 'pockets_only') {
    if (activeBaseDoc || result.document) {
      const contourDoc = result.dualView?.contourDocument ?? result.contourDocument;
      const sourceDoc = hasDocumentGeometryInLayers(activeBaseDoc, POCKET_LAYER_IDS)
        ? activeBaseDoc!
        : hasDocumentGeometryInLayers(contourDoc, POCKET_LAYER_IDS)
          ? contourDoc!
          : result.document!;
      const filteredDoc = filterVectorDocumentLayers(sourceDoc, POCKET_LAYER_IDS);
      return {
        svg: serializeVectorDocumentToSvg(filteredDoc),
        document: filteredDoc,
        suffix: 'inner-pockets',
        label: 'Inner Pockets Only',
      };
    }
    const sourceSvg = hasSvgGeometryInLayers(activeBaseSvg, POCKET_LAYER_IDS)
      ? activeBaseSvg
      : hasSvgGeometryInLayers(result.dualView?.contourSvg, POCKET_LAYER_IDS)
        ? result.dualView!.contourSvg
        : result.svg;
    return {
      svg: filterCncSvgLayers(sourceSvg, POCKET_LAYER_IDS),
      suffix: 'inner-pockets',
      label: 'Inner Pockets Only',
    };
  }

  if (activeBaseDoc || result.document) {
    const clDoc = result.dualView?.centerlineDocument ?? result.centerlineDocument;
    const sourceDoc = hasDocumentGeometryInLayers(activeBaseDoc, SCORE_LAYER_IDS)
      ? activeBaseDoc!
      : hasDocumentGeometryInLayers(clDoc, SCORE_LAYER_IDS)
        ? clDoc!
        : result.document!;
    const filteredDoc = filterVectorDocumentLayers(sourceDoc, SCORE_LAYER_IDS);
    return {
      svg: serializeVectorDocumentToSvg(filteredDoc),
      document: filteredDoc,
      suffix: 'score',
      label: 'Score / Etch Only',
    };
  }

  const scoreSourceSvg = hasSvgGeometryInLayers(activeBaseSvg, SCORE_LAYER_IDS)
    ? activeBaseSvg
    : hasSvgGeometryInLayers(result.dualView?.centerlineSvg, SCORE_LAYER_IDS)
      ? result.dualView!.centerlineSvg
      : result.centerlineSvg && hasSvgGeometryInLayers(result.centerlineSvg, SCORE_LAYER_IDS)
        ? result.centerlineSvg
        : result.svg;

  return {
    svg: filterCncSvgLayers(scoreSourceSvg, SCORE_LAYER_IDS),
    suffix: 'score',
    label: 'Score / Etch Only',
  };
}

export function buildExportFilename(
  baseName: string,
  targetWidthMm: number,
  suffix: string,
  ext: 'svg' | 'dxf',
): string {
  const safeBase = baseName.trim() || 'cnc-part';
  const viewPart = suffix ? `-${suffix}` : '';
  return `${safeBase}-${targetWidthMm}mm${viewPart}.${ext}`;
}
