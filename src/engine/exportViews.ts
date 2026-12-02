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
 * (preserving referenced prototypes and groups without SVG XML string parsing).
 */
export function filterVectorDocumentLayers(
  doc: VectorDocument,
  keepLayerIds: string[],
): VectorDocument {
  const keepSet = new Set(keepLayerIds);
  const byId = new Map<string, GeometryEntity>(doc.entities.map((e) => [e.id, e]));
  const hasMatchCache = new Map<string, boolean>();

  const hasLayerInSubtree = (id: string, depth = 0): boolean => {
    if (depth > 20) return false;
    const cached = hasMatchCache.get(id);
    if (cached !== undefined) return cached;
    const target = byId.get(id);
    if (!target) {
      hasMatchCache.set(id, false);
      return false;
    }
    let matched = false;
    if (target.kind === 'instance') {
      matched = keepSet.has(target.layer) || hasLayerInSubtree(target.sourceId, depth + 1);
    } else if (target.kind === 'group') {
      matched = target.childIds.some((cid) => hasLayerInSubtree(cid, depth + 1));
    } else {
      matched = keepSet.has(target.layer);
    }
    hasMatchCache.set(id, matched);
    return matched;
  };

  const keptMap = new Map<string, GeometryEntity>();
  const collectDependencyTree = (id: string, depth = 0): void => {
    if (depth > 20 || keptMap.has(id)) return;
    const target = byId.get(id);
    if (!target) return;
    if (!hasLayerInSubtree(id, depth)) return;

    if (target.kind === 'instance') {
      keptMap.set(id, target);
      collectDependencyTree(target.sourceId, depth + 1);
    } else if (target.kind === 'group') {
      const matchingChildren = target.childIds.filter((cid) => hasLayerInSubtree(cid, depth + 1));
      keptMap.set(id, { ...target, childIds: matchingChildren });
      for (const cid of matchingChildren) {
        collectDependencyTree(cid, depth + 1);
      }
    } else if (keepSet.has(target.layer)) {
      keptMap.set(id, target);
    }
  };

  for (const ent of doc.entities) {
    if (ent.parentId === '__proto__') continue;
    if (!ent.parentId && hasLayerInSubtree(ent.id, 0)) {
      collectDependencyTree(ent.id, 0);
    }
  }

  const keptEntities = doc.entities
    .filter((ent) => keptMap.has(ent.id))
    .map((ent) => keptMap.get(ent.id)!);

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
