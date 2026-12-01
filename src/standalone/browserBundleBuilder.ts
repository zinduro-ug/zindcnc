import JSZip from 'jszip';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { DetectedFeature, NominalDimensions, TitleBlockData, VectorTelemetry } from '../types';

function asciiSafe(text: string): string {
  return text
    .replace(/Ø/g, 'DIA ')
    .replace(/±/g, '+/-')
    .replace(/°/g, ' deg')
    .replace(/×/g, 'x')
    .replace(/—|–/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ');
}

export async function generateBrowserMachinistPdf(params: {
  orthographicPngBytes: Uint8Array;
  referencePngBytes: Uint8Array;
  titleBlock: TitleBlockData;
  dimensions: NominalDimensions;
  manufacturingNotes: string[];
  detectedFeatures: DetectedFeature[];
  telemetry: VectorTelemetry;
  safetyStatus: string;
  sheet1Label?: string;
}): Promise<Uint8Array> {
  const {
    orthographicPngBytes,
    referencePngBytes,
    titleBlock,
    dimensions,
    manufacturingNotes,
    detectedFeatures,
    telemetry,
    safetyStatus,
    sheet1Label,
  } = params;

  const pdfDoc = await PDFDocument.create();
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);
  const fontMonoBold = await pdfDoc.embedFont(StandardFonts.CourierBold);
  const fontSans = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontSansBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // A3 Landscape in points (420mm x 297mm)
  const pageW = 1190.55;
  const pageH = 841.89;
  const margin = 24;
  const innerPad = 14;
  const frameX = margin + innerPad;
  const frameY = margin + innerPad;
  const frameW = pageW - 2 * (margin + innerPad);
  const frameH = pageH - 2 * (margin + innerPad);

  const black = rgb(0.067, 0.094, 0.153);
  const gray = rgb(0.42, 0.45, 0.5);
  const lightBg = rgb(0.968, 0.968, 0.973);

  const drawEngineeringFrame = (page: ReturnType<typeof pdfDoc.addPage>, sheetLabel: string) => {
    page.drawRectangle({
      x: margin,
      y: margin,
      width: pageW - 2 * margin,
      height: pageH - 2 * margin,
      borderColor: black,
      borderWidth: 0.8,
    });
    page.drawRectangle({
      x: frameX,
      y: frameY,
      width: frameW,
      height: frameH,
      borderColor: black,
      borderWidth: 1.5,
    });
    const cols = ['1', '2', '3', '4', '5', '6'];
    cols.forEach((lbl, i) => {
      const zx = frameX + ((i + 0.5) * frameW) / cols.length - 3;
      page.drawText(lbl, { x: zx, y: pageH - margin - 10, size: 7, font: fontMono, color: gray });
      page.drawText(lbl, { x: zx, y: margin + 4, size: 7, font: fontMono, color: gray });
    });
    page.drawText(asciiSafe(sheetLabel), {
      x: frameX + 8,
      y: pageH - margin - 10,
      size: 7.5,
      font: fontMonoBold,
      color: black,
    });
  };

  // ---------------- SHEET 1: REFERENCE / ORTHOGRAPHIC DRAWING + ISO/ANSI TITLE BLOCK ----------------
  const p1 = pdfDoc.addPage([pageW, pageH]);
  drawEngineeringFrame(
    p1,
    sheet1Label || 'SHEET 1 OF 2  |  3RD-ANGLE ORTHOGRAPHIC CNC DRAWING',
  );

  p1.drawRectangle({
    x: frameX + 12,
    y: frameY + frameH - 32,
    width: 470,
    height: 20,
    color: lightBg,
    borderColor: black,
    borderWidth: 0.7,
  });
  p1.drawText(asciiSafe(`SAFETY STATUS: ${safetyStatus}`), {
    x: frameX + 20,
    y: frameY + frameH - 25,
    size: 7.5,
    font: fontMonoBold,
    color: black,
  });

  let orthoImg;
  try {
    orthoImg = await pdfDoc.embedPng(orthographicPngBytes);
  } catch {
    orthoImg = await pdfDoc.embedJpg(orthographicPngBytes);
  }
  const drawAreaW = frameW - 360;
  const drawAreaH = frameH - 64;
  const scale = Math.min(drawAreaW / orthoImg.width, drawAreaH / orthoImg.height);
  const iw = orthoImg.width * scale;
  const ih = orthoImg.height * scale;
  p1.drawImage(orthoImg, {
    x: frameX + 14 + (drawAreaW - iw) / 2,
    y: frameY + 18 + (drawAreaH - ih) / 2,
    width: iw,
    height: ih,
  });

  const tbW = 330;
  const tbH = 176;
  const tbX = frameX + frameW - tbW;
  const tbY = frameY;

  let noteY = frameY + frameH - 30;
  p1.drawText('GENERAL MANUFACTURING NOTES:', {
    x: tbX + 6,
    y: noteY,
    size: 8.5,
    font: fontSansBold,
    color: black,
  });
  noteY -= 14;
  const noteItems = [
    `1. INTERPRET DRAWING PER ASME Y14.5 / ISO 128 (${titleBlock.projection.toUpperCase()}).`,
    `2. MATERIAL: ${titleBlock.material}`,
    `3. STOCK THICKNESS: ${titleBlock.thickness}`,
    `4. TOLERANCES: ${titleBlock.tolerances}`,
    `5. FINISH: ${titleBlock.finish}`,
    ...manufacturingNotes.slice(0, 5).map((n, idx) => `${idx + 6}. ${n}`),
  ];
  for (const rawLine of noteItems) {
    const clean = asciiSafe(rawLine).slice(0, 58);
    p1.drawText(clean, { x: tbX + 6, y: noteY, size: 7.2, font: fontMono, color: black });
    noteY -= 12;
  }

  p1.drawRectangle({
    x: tbX,
    y: tbY,
    width: tbW,
    height: tbH,
    color: rgb(1, 1, 1),
    borderColor: black,
    borderWidth: 1.4,
  });
  const rows = [34, 34, 34, 36, 38];
  const rY = [tbY];
  for (const h of rows) rY.push(rY[rY.length - 1] + h);
  for (let i = 1; i < rY.length - 1; i++) {
    p1.drawLine({
      start: { x: tbX, y: rY[i] },
      end: { x: tbX + tbW, y: rY[i] },
      thickness: 0.8,
      color: black,
    });
  }

  const drawCell = (
    x0: number,
    y0: number,
    w: number,
    h: number,
    label: string,
    val: string,
    bold = false,
  ) => {
    p1.drawText(asciiSafe(label), {
      x: x0 + 5,
      y: y0 + h - 10,
      size: 6.2,
      font: fontSans,
      color: gray,
    });
    p1.drawText(asciiSafe(val).slice(0, Math.max(8, Math.floor(w / 5.4))), {
      x: x0 + 5,
      y: y0 + 8,
      size: bold ? 9.5 : 8,
      font: bold ? fontMonoBold : fontMono,
      color: black,
    });
  };

  drawCell(tbX, rY[4], tbW * 0.68, rows[4], 'TITLE / PART DESCRIPTION', titleBlock.title, true);
  p1.drawLine({
    start: { x: tbX + tbW * 0.68, y: rY[4] },
    end: { x: tbX + tbW * 0.68, y: rY[5] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.68, rY[4], tbW * 0.32, rows[4], 'DWG NO', titleBlock.drawing_number, true);

  drawCell(tbX, rY[3], tbW * 0.56, rows[3], 'MATERIAL', titleBlock.material);
  p1.drawLine({
    start: { x: tbX + tbW * 0.56, y: rY[3] },
    end: { x: tbX + tbW * 0.56, y: rY[4] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.56, rY[3], tbW * 0.26, rows[3], 'THICKNESS', titleBlock.thickness);
  p1.drawLine({
    start: { x: tbX + tbW * 0.82, y: rY[3] },
    end: { x: tbX + tbW * 0.82, y: rY[4] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.82, rY[3], tbW * 0.18, rows[3], 'REV', titleBlock.revision, true);

  drawCell(tbX, rY[2], tbW * 0.62, rows[2], 'FINISH', titleBlock.finish);
  p1.drawLine({
    start: { x: tbX + tbW * 0.62, y: rY[2] },
    end: { x: tbX + tbW * 0.62, y: rY[3] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.62, rY[2], tbW * 0.18, rows[2], 'UNITS', titleBlock.units.toUpperCase());
  p1.drawLine({
    start: { x: tbX + tbW * 0.8, y: rY[2] },
    end: { x: tbX + tbW * 0.8, y: rY[3] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.8, rY[2], tbW * 0.2, rows[2], 'SIZE', titleBlock.size);

  drawCell(tbX, rY[1], tbW * 0.62, rows[1], 'TOLERANCES', titleBlock.tolerances);
  p1.drawLine({
    start: { x: tbX + tbW * 0.62, y: rY[1] },
    end: { x: tbX + tbW * 0.62, y: rY[2] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.62, rY[1], tbW * 0.38, rows[1], 'PROJ', '3RD ANGLE');

  drawCell(tbX, rY[0], tbW * 0.36, rows[0], 'SCALE', titleBlock.scale);
  p1.drawLine({
    start: { x: tbX + tbW * 0.36, y: rY[0] },
    end: { x: tbX + tbW * 0.36, y: rY[1] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.36, rY[0], tbW * 0.34, rows[0], 'DRAWN BY', titleBlock.drawn_by);
  p1.drawLine({
    start: { x: tbX + tbW * 0.7, y: rY[0] },
    end: { x: tbX + tbW * 0.7, y: rY[1] },
    thickness: 0.8,
    color: black,
  });
  drawCell(tbX + tbW * 0.7, rY[0], tbW * 0.3, rows[0], 'DATE', titleBlock.date);

  // ---------------- SHEET 2: CNC MACHINIST HANDOFF SPECIFICATION SCHEDULE ----------------
  const p2 = pdfDoc.addPage([pageW, pageH]);
  drawEngineeringFrame(p2, 'SHEET 2 OF 2  |  CNC MACHINIST HANDOFF SPECIFICATION SCHEDULE');

  let y = frameY + frameH - 36;
  p2.drawText(asciiSafe(`${titleBlock.drawing_number} - ${titleBlock.title} (REV ${titleBlock.revision})`), {
    x: frameX + 20,
    y,
    size: 14,
    font: fontSansBold,
    color: black,
  });
  y -= 18;
  p2.drawText(asciiSafe(`Dimension Verification Status: ${safetyStatus}`), {
    x: frameX + 20,
    y,
    size: 9,
    font: fontMono,
    color: gray,
  });

  y -= 30;
  const specLines = [
    `OVERALL ENVELOPE : ${dimensions.overall_width.toFixed(2)} x ${dimensions.overall_height.toFixed(2)} ${titleBlock.units}`,
    `STOCK THICKNESS  : ${dimensions.thickness.toFixed(2)} ${titleBlock.units} (${titleBlock.thickness})`,
    `MATERIAL         : ${titleBlock.material}`,
    `SURFACE FINISH   : ${titleBlock.finish}`,
    `TOLERANCES       : ${titleBlock.tolerances}`,
    `VECTOR ENGINE    : ${telemetry.engine_name} (${telemetry.resolved_mode})`,
    `GEOMETRY SUMMARY : ${telemetry.outer_count} Outer | ${telemetry.hole_count} Pockets/Holes | ${telemetry.line_count} Lines | ${telemetry.arc_count} Arcs | ${telemetry.bezier_count} Curves`,
  ];
  for (const line of specLines) {
    p2.drawText(asciiSafe(line), { x: frameX + 20, y, size: 9.5, font: fontMono, color: black });
    y -= 16;
  }

  y -= 16;
  p2.drawText('DETECTED GEOMETRIC FEATURES:', {
    x: frameX + 20,
    y,
    size: 10.5,
    font: fontSansBold,
    color: black,
  });
  y -= 16;
  for (const feat of detectedFeatures.slice(0, 10)) {
    p2.drawText(
      asciiSafe(`- [${feat.kind.toUpperCase()}] ${feat.label} (QTY ${feat.quantity}): ${feat.nominal_spec}`),
      { x: frameX + 24, y, size: 8.8, font: fontMono, color: black },
    );
    y -= 14;
  }

  try {
    const refImg = await pdfDoc.embedPng(referencePngBytes);
    const maxRefW = 280;
    const maxRefH = 220;
    const rs = Math.min(maxRefW / refImg.width, maxRefH / refImg.height);
    p2.drawImage(refImg, {
      x: frameX + frameW - 310,
      y: frameY + frameH - 280,
      width: refImg.width * rs,
      height: refImg.height * rs,
    });
  } catch {
    try {
      const refJpg = await pdfDoc.embedJpg(referencePngBytes);
      const rs = Math.min(280 / refJpg.width, 220 / refJpg.height);
      p2.drawImage(refJpg, {
        x: frameX + frameW - 310,
        y: frameY + frameH - 280,
        width: refJpg.width * rs,
        height: refJpg.height * rs,
      });
    } catch {
      // ignore thumbnail embed error
    }
  }

  return pdfDoc.save();
}

export function buildBrowserMachinistReadme(params: {
  partSlug: string;
  titleBlock: TitleBlockData;
  dimensions: NominalDimensions;
  manufacturingNotes: string[];
  detectedFeatures: DetectedFeature[];
  telemetry: VectorTelemetry;
  safetyStatus: string;
  hasDualView: boolean;
}): string {
  const {
    partSlug,
    titleBlock,
    dimensions,
    manufacturingNotes,
    detectedFeatures,
    telemetry,
    safetyStatus,
    hasDualView,
  } = params;

  const viewArtifacts = hasDualView
    ? [
        `- ${partSlug}-centerline.svg     : Single-stroke centerline CAD geometry`,
        `- ${partSlug}-contour.svg        : Outer & inner boundary contour geometry`,
      ]
    : [];

  return [
    '========================================================================',
    'CNC TECHNICAL DRAWING & MACHINIST HANDOFF PACKAGE',
    '========================================================================',
    `Part Title      : ${titleBlock.title}`,
    `Drawing Number  : ${titleBlock.drawing_number} (Rev ${titleBlock.revision})`,
    `Date            : ${titleBlock.date}`,
    `Projection      : ${titleBlock.projection} (ISO 128 / ASME Y14.3)`,
    `Units           : ${titleBlock.units}`,
    '',
    '------------------------------------------------------------------------',
    'IMPORTANT ENGINEERING SAFETY NOTICE',
    '------------------------------------------------------------------------',
    `Status: ${safetyStatus}`,
    'Unconfirmed raster-derived dimensions are nominal estimates ONLY.',
    'Always verify critical mating datums, hole/thread specs, stock thickness,',
    'and 1:1 physical DXF/SVG bounding scale prior to releasing G-code.',
    '',
    '------------------------------------------------------------------------',
    '1. CONFIRMED / NOMINAL CNC PARAMETERS',
    '------------------------------------------------------------------------',
    `- Material          : ${titleBlock.material}`,
    `- Stock Thickness   : ${titleBlock.thickness}`,
    `- Overall Envelope  : ${dimensions.overall_width.toFixed(2)} x ${dimensions.overall_height.toFixed(2)} ${titleBlock.units}`,
    `- Surface Finish    : ${titleBlock.finish}`,
    `- General Tolerance : ${titleBlock.tolerances}`,
    '',
    '------------------------------------------------------------------------',
    '2. DETECTED GEOMETRIC FEATURES',
    '------------------------------------------------------------------------',
    ...detectedFeatures.map(
      (f, i) => `  ${i + 1}. [${f.kind.toUpperCase()}] ${f.label} (Qty: ${f.quantity}) - ${f.nominal_spec}`,
    ),
    '',
    '------------------------------------------------------------------------',
    '3. SHOP-FLOOR MANUFACTURING NOTES',
    '------------------------------------------------------------------------',
    ...manufacturingNotes.map((n, i) => `  ${i + 1}. ${n}`),
    '',
    '------------------------------------------------------------------------',
    '4. VECTORIZATION SUMMARY (VectorForge CAD Engine)',
    '------------------------------------------------------------------------',
    `- Resolved Mode     : ${telemetry.resolved_mode}`,
    `- Outer Contours    : ${telemetry.outer_count}`,
    `- Pockets / Holes   : ${telemetry.hole_count}`,
    `- Line / Arc / Bez  : ${telemetry.line_count} lines / ${telemetry.arc_count} arcs / ${telemetry.bezier_count} curves`,
    '',
    '------------------------------------------------------------------------',
    '5. INCLUDED BUNDLE ARTIFACTS',
    '------------------------------------------------------------------------',
    `- ${partSlug}-drawing.svg        : Primary CAM-ready vector geometry`,
    `- ${partSlug}-drawing.dxf        : AutoCAD R2010 ASCII DXF toolpath geometry`,
    ...viewArtifacts,
    `- ${partSlug}-documentation.pdf  : 2-Sheet A3 engineering drawing & title block`,
    `- ${partSlug}-specs.json         : Structured machine-readable CNC parameters`,
    '- README-MACHINIST.txt           : This shop-floor summary',
    '',
  ].join('\n');
}

export async function buildBrowserMachinistZip(params: {
  partSlug: string;
  svgContent: string;
  dxfContent: string;
  centerlineSvg?: string | null;
  contourSvg?: string | null;
  centerlineDxf?: string | null;
  contourDxf?: string | null;
  gcodeContent?: string | null;
  jobSheetPdfBytes?: Uint8Array | null;
  pdfBytes: Uint8Array;
  specsPayload: Record<string, unknown>;
  readmeTxt: string;
}): Promise<{ zipBlob: Blob; bundleFiles: string[] }> {
  const {
    partSlug,
    svgContent,
    dxfContent,
    centerlineSvg,
    contourSvg,
    centerlineDxf,
    contourDxf,
    pdfBytes,
    specsPayload,
    readmeTxt,
  } = params;
  const zip = new JSZip();

  const svgName = `${partSlug}-drawing.svg`;
  const dxfName = `${partSlug}-drawing.dxf`;
  const pdfName = `${partSlug}-documentation.pdf`;
  const specsName = `${partSlug}-specs.json`;
  const readmeName = 'README-MACHINIST.txt';

  zip.file(svgName, svgContent);
  zip.file(dxfName, dxfContent);

  const bundleFiles = [svgName, dxfName];

  if (centerlineSvg) {
    const clName = `${partSlug}-centerline.svg`;
    zip.file(clName, centerlineSvg);
    bundleFiles.push(clName);
  }
  if (centerlineDxf) {
    const clDxfName = `${partSlug}-centerline.dxf`;
    zip.file(clDxfName, centerlineDxf);
    bundleFiles.push(clDxfName);
  }
  if (contourSvg) {
    const ctName = `${partSlug}-contour.svg`;
    zip.file(ctName, contourSvg);
    bundleFiles.push(ctName);
  }
  if (contourDxf) {
    const ctDxfName = `${partSlug}-contour.dxf`;
    zip.file(ctDxfName, contourDxf);
    bundleFiles.push(ctDxfName);
  }
  if (params.gcodeContent) {
    const ncName = `${partSlug}-toolpath.nc`;
    zip.file(ncName, params.gcodeContent);
    bundleFiles.push(ncName);
  }
  if (params.jobSheetPdfBytes) {
    const jobPdfName = `${partSlug}-shop-job-sheet.pdf`;
    zip.file(jobPdfName, params.jobSheetPdfBytes);
    bundleFiles.push(jobPdfName);
  }

  zip.file(pdfName, pdfBytes);
  zip.file(specsName, JSON.stringify(specsPayload, null, 2));
  zip.file(readmeName, readmeTxt);
  bundleFiles.push(pdfName, specsName, readmeName);

  const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  return {
    zipBlob,
    bundleFiles,
  };
}

export async function generateShopJobSheetPdf(params: {
  partTitle: string;
  drawingNumber: string;
  materialPresetLabel: string;
  thicknessMm: number;
  widthMm: number;
  heightMm: number;
  kerfMm: number;
  feedRateMmMin: number;
  pierceDelayS: number;
  leadInType: string;
  leadInLengthMm: number;
  postProcessor: string;
  pierceCount: number;
  totalCutLengthMm: number;
  totalRapidLengthMm: number;
  estimatedTimeS: number;
  camStatusLabel: string;
  camChecks: Array<{ severity: string; title: string; detail: string }>;
  referencePngBytes?: Uint8Array;
}): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const fontMono = await pdfDoc.embedFont(StandardFonts.Courier);
  const fontMonoBold = await pdfDoc.embedFont(StandardFonts.CourierBold);
  const fontSans = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontSansBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  // A4 Portrait (595.28 x 841.89 pt)
  const pageW = 595.28;
  const pageH = 841.89;
  const page = pdfDoc.addPage([pageW, pageH]);

  const black = rgb(0.067, 0.094, 0.153);
  const muted = rgb(0.4, 0.44, 0.5);
  const border = rgb(0.85, 0.87, 0.9);
  const cardBg = rgb(0.97, 0.975, 0.985);

  page.drawRectangle({
    x: 28,
    y: 28,
    width: pageW - 56,
    height: pageH - 56,
    borderColor: black,
    borderWidth: 1.2,
  });

  let y = pageH - 64;
  page.drawText('VECTORFORGE 2D SHEET CAM — OPERATOR JOB SHEET', {
    x: 44,
    y,
    size: 13,
    font: fontSansBold,
    color: black,
  });
  y -= 18;
  page.drawText(
    asciiSafe(`${params.drawingNumber}  |  ${params.partTitle.toUpperCase()}  |  STATUS: ${params.camStatusLabel}`),
    { x: 44, y, size: 9, font: fontMonoBold, color: black },
  );

  y -= 24;
  page.drawRectangle({
    x: 44,
    y: y - 134,
    width: pageW - 88,
    height: 138,
    color: cardBg,
    borderColor: border,
    borderWidth: 1,
  });

  const rows = [
    ['MATERIAL & MACHINE', params.materialPresetLabel],
    ['PART ENVELOPE', `${params.widthMm.toFixed(1)} x ${params.heightMm.toFixed(1)} x ${params.thicknessMm.toFixed(2)} mm`],
    ['KERF COMPENSATION', `${params.kerfMm.toFixed(3)} mm (Outer +kerf/2, Inner -kerf/2)`],
    ['FEED / PIERCE DELAY', `${params.feedRateMmMin.toFixed(0)} mm/min  |  ${params.pierceDelayS.toFixed(2)} s pierce`],
    ['LEAD-IN / POST', `${params.leadInType.toUpperCase()} ${params.leadInLengthMm.toFixed(2)} mm  |  ${params.postProcessor.toUpperCase()}`],
    ['TOOLPATH TOTALS', `${params.pierceCount} Pierces  |  Cut ${params.totalCutLengthMm.toFixed(1)} mm  |  Rapid ${params.totalRapidLengthMm.toFixed(1)} mm`],
    ['EST. MACHINE TIME', `${params.estimatedTimeS.toFixed(1)} sec`],
  ];

  let ry = y - 16;
  for (const [k, v] of rows) {
    page.drawText(asciiSafe(k), { x: 56, y: ry, size: 8, font: fontMonoBold, color: muted });
    page.drawText(asciiSafe(v).slice(0, 62), { x: 196, y: ry, size: 8.5, font: fontMono, color: black });
    ry -= 17;
  }

  y -= 158;
  page.drawText('PRE-FLIGHT CAM CHECKS & WARNINGS:', {
    x: 44,
    y,
    size: 10,
    font: fontSansBold,
    color: black,
  });
  y -= 16;
  for (const chk of params.camChecks.slice(0, 12)) {
    const tag = `[${chk.severity.toUpperCase()}]`;
    page.drawText(asciiSafe(`${tag} ${chk.title}: ${chk.detail}`).slice(0, 86), {
      x: 48,
      y,
      size: 8.2,
      font: fontMono,
      color: black,
    });
    y -= 13;
  }

  if (params.referencePngBytes && params.referencePngBytes.length > 0 && y > 180) {
    try {
      let refImg;
      try {
        refImg = await pdfDoc.embedPng(params.referencePngBytes);
      } catch {
        refImg = await pdfDoc.embedJpg(params.referencePngBytes);
      }
      const maxW = pageW - 96;
      const maxH = Math.max(120, y - 64);
      const scale = Math.min(maxW / refImg.width, maxH / refImg.height);
      const dw = refImg.width * scale;
      const dh = refImg.height * scale;
      page.drawImage(refImg, {
        x: (pageW - dw) * 0.5,
        y: 44 + (maxH - dh) * 0.5,
        width: dw,
        height: dh,
      });
    } catch {
      // ignore image embed error
    }
  }

  page.drawText('Generated by VectorForge 2D Sheet CAM — Verify 1:1 mm scale & stock clamping before Cycle Start.', {
    x: 44,
    y: 36,
    size: 7.5,
    font: fontSans,
    color: muted,
  });

  return pdfDoc.save();
}

