import { CncCircle, CncLayerName, CncPath, Point } from './types';
export { serializeVectorDocumentToSvg } from './vectorDocument';

export function formatCoord(val: number, decimals = 3): string {
  const factor = 10 ** decimals;
  const rounded = Math.round(val * factor) / factor;
  if (Object.is(rounded, -0) || rounded === 0) return '0';
  return Number(rounded.toFixed(decimals)).toString();
}

/**
 * Extracts true anchor/endpoint vertices from an SVG path `d` string without
 * generating sub-stepped sample dots along `A` (elliptical arc) or `C`/`Q` curve commands.
 * Tracks subpath start indices across compound `M`/`m` subpaths to deduplicate closing seams cleanly.
 */
export function extractAnchorNodesFromPathD(d: string, dedupeTolMm = 0.04): Point[] {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];

  const nodes: Point[] = [];
  let i = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let subpathStartIdx = 0;

  const pushNode = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    for (let k = nodes.length - 1; k >= Math.max(subpathStartIdx, nodes.length - 6); k--) {
      if (Math.hypot(nodes[k].x - x, nodes[k].y - y) < dedupeTolMm) return;
    }
    if (
      nodes.length > subpathStartIdx &&
      Math.hypot(nodes[subpathStartIdx].x - x, nodes[subpathStartIdx].y - y) < dedupeTolMm
    ) {
      return;
    }
    nodes.push({ x, y });
  };

  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++];
      if (cmd === 'Z' || cmd === 'z') {
        cx = sx;
        cy = sy;
      }
      continue;
    }
    const isRel = cmd === cmd.toLowerCase();
    const uc = cmd.toUpperCase();
    if (uc === 'M' || uc === 'L' || uc === 'T') {
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cx = x;
      cy = y;
      if (uc === 'M') {
        sx = x;
        sy = y;
        subpathStartIdx = nodes.length;
        cmd = isRel ? 'l' : 'L';
      }
      pushNode(x, y);
    } else if (uc === 'H') {
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      cx = x;
      pushNode(cx, cy);
    } else if (uc === 'V') {
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cy = y;
      pushNode(cx, cy);
    } else if (uc === 'C') {
      i += 4;
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cx = x;
      cy = y;
      pushNode(x, y);
    } else if (uc === 'S' || uc === 'Q') {
      i += 2;
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cx = x;
      cy = y;
      pushNode(x, y);
    } else if (uc === 'A') {
      i += 5;
      const x = parseFloat(tokens[i++]) + (isRel ? cx : 0);
      const y = parseFloat(tokens[i++]) + (isRel ? cy : 0);
      cx = x;
      cy = y;
      pushNode(x, y);
    } else {
      i++;
    }
  }

  return nodes;
}

const LAYER_COLORS: Record<string, string> = {
  outer_perimeter: '#FF0000',
  outer_profile: '#FF0000',
  inner_pockets: '#0000FF',
  holes: '#0000FF',
  centerlines_score: '#00AA00',
  centerlines: '#00AA00',
  features: '#00AA00',
};

function serializeLayer(
  layerId: CncLayerName,
  circles: CncCircle[],
  paths: CncPath[],
  decimals: number,
  isFilledContourLayer = false,
  solidContour = false,
): string {
  let attrs: string;
  if (isFilledContourLayer) {
    const firstFill = paths[0]?.fill ?? circles[0]?.fill ?? '#000000';
    const singleFill =
      paths.length + circles.length > 0 &&
      paths.every((p) => p.fill === firstFill) &&
      circles.every((c) => c.fill === firstFill);
    attrs = singleFill
      ? `id="${layerId}" fill-rule="evenodd" fill="${firstFill}" stroke="none"`
      : `id="${layerId}" fill-rule="evenodd" stroke="none"`;
  } else {
    const stroke = LAYER_COLORS[layerId] ?? '#000000';
    const dashAttr = solidContour ? ' stroke-dasharray="none"' : '';
    attrs = `id="${layerId}" fill="none" stroke="${stroke}" stroke-width="0.1" stroke-linecap="round" stroke-linejoin="round"${dashAttr}`;
  }

  if (circles.length === 0 && paths.length === 0) {
    return `  <g ${attrs} />`;
  }
  const lines: string[] = [`  <g ${attrs}>`];
  for (const c of circles) {
    if (c.fill && c.fill !== 'none') {
      const stroke = c.stroke ?? 'none';
      lines.push(
        `    <circle cx="${formatCoord(c.cx, decimals)}" cy="${formatCoord(c.cy, decimals)}" r="${formatCoord(c.r, decimals)}" fill="${c.fill}" stroke="${stroke}" />`,
      );
    } else {
      const dashAttr = solidContour ? ' stroke-dasharray="none"' : c.dashed ? ' stroke-dasharray="2.5 1.5"' : '';
      lines.push(
        `    <circle cx="${formatCoord(c.cx, decimals)}" cy="${formatCoord(c.cy, decimals)}" r="${formatCoord(c.r, decimals)}"${dashAttr} />`,
      );
    }
  }
  for (const p of paths) {
    if (p.fill && p.fill !== 'none') {
      const rule = p.fillRule ? ` fill-rule="${p.fillRule}"` : '';
      const stroke = p.stroke ?? 'none';
      lines.push(`    <path${rule} fill="${p.fill}" stroke="${stroke}" d="${p.d}" />`);
    } else {
      const dashAttr = solidContour ? ' stroke-dasharray="none"' : p.dashed ? ' stroke-dasharray="2.5 1.5"' : '';
      lines.push(`    <path${dashAttr} d="${p.d}" />`);
    }
  }
  lines.push('  </g>');
  return lines.join('\n');
}

export function serializeCncSvg(params: {
  widthMm: number;
  heightMm: number;
  outerCircles: CncCircle[];
  outerPaths: CncPath[];
  pocketCircles: CncCircle[];
  pocketPaths: CncPath[];
  centerlinePaths: CncPath[];
  decimals?: number;
  solidContour?: boolean;
}): string {
  const decimals = params.decimals ?? 3;
  const solidContour = Boolean(params.solidContour);
  const wStr = formatCoord(params.widthMm, decimals);
  const hStr = formatCoord(params.heightMm, decimals);
  const isContourFilled =
    params.outerPaths.length + params.outerCircles.length > 0 &&
    params.outerPaths.every((p) => Boolean(p.fill && p.fill !== 'none')) &&
    params.outerCircles.every((c) => Boolean(c.fill && c.fill !== 'none'));

  const layers = [
    serializeLayer(
      'outer_perimeter',
      params.outerCircles,
      params.outerPaths,
      decimals,
      isContourFilled,
      solidContour,
    ),
    serializeLayer('inner_pockets', params.pocketCircles, params.pocketPaths, decimals, false, solidContour),
    serializeLayer('centerlines_score', [], params.centerlinePaths, decimals, false, solidContour),
  ].join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${wStr} ${hStr}" width="${wStr}mm" height="${hStr}mm">`,
    layers,
    '</svg>',
    '',
  ].join('\n');
}
