import assert from 'node:assert/strict';
import test from 'node:test';
import { RasterBuffer } from '../engine/types';
import { PackageResponse, VectorEngineSettings } from '../types';
import {
  BROWSER_VECTOR_ENGINE,
  buildPackageViewExport,
  getPackageExportViews,
} from './browserVectorEngineAdapter';

function makeBracketRaster(width = 220, height = 160): RasterBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  const drawRectStroke = (x0: number, y0: number, x1: number, y1: number, thickness: number) => {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const onBorder =
          x < x0 + thickness || x > x1 - thickness || y < y0 + thickness || y > y1 - thickness;
        if (onBorder && x >= 0 && x < width && y >= 0 && y < height) {
          const idx = (y * width + x) * 4;
          data[idx] = 0;
          data[idx + 1] = 0;
          data[idx + 2] = 0;
        }
      }
    }
  };
  // Orthographic outer frame + mounting hole + dashed hidden line
  drawRectStroke(24, 24, 196, 136, 4);
  for (let y = 55; y <= 105; y++) {
    for (let x = 85; x <= 135; x++) {
      const dist = Math.hypot(x - 110, y - 80);
      if (Math.abs(dist - 18) <= 2.2) {
        const idx = (y * width + x) * 4;
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
      }
    }
  }
  return { width, height, data };
}

const DEFAULT_SETTINGS: VectorEngineSettings = {
  mode: 'cad_centerline',
  cnc_preset: 'laser',
  kerf_mm: 0.2,
  min_bridge_mm: 1.0,
  min_hole_mm: 0.8,
  angle_snap: true,
  snap_hole_diameters: true,
  hollow_stroke_detection: true,
  symmetry_mode: 'none',
  include_annotations_in_vector: false,
};

test('VectorForgeBrowserAdapter produces Dual-View SVGs, DXF, and accurate telemetry', () => {
  const raster = makeBracketRaster();
  const out = BROWSER_VECTOR_ENGINE.vectorizeRasterBuffer(raster, 297, DEFAULT_SETTINGS);

  assert.equal(out.telemetry.engine_name, 'VectorForge CAD Engine');
  assert.ok(out.svg.includes('<svg'), 'primary SVG is present');
  assert.ok(out.dxf.includes('SECTION') && out.dxf.includes('ENTITIES'), 'R2010 DXF entities present');
  assert.ok(out.dualView?.available, 'dualView should be available on line-art CAD raster');
  assert.ok(out.centerlineSvg && out.centerlineSvg.includes('<svg'));
  assert.ok(out.contourSvg && out.contourSvg.includes('<svg'));
  assert.notEqual(
    out.centerlineSvg,
    out.contourSvg,
    'contourSvg must never simply clone centerlineSvg',
  );
  assert.ok(out.telemetry.circle_count >= 1 || out.telemetry.arc_count >= 1 || out.telemetry.hole_count >= 1);
});

test('buildPackageViewExport exports centerline_only and contour_only SVG and DXF independently', () => {
  const raster = makeBracketRaster();
  const out = BROWSER_VECTOR_ENGINE.vectorizeRasterBuffer(raster, 297, DEFAULT_SETTINGS);

  const mockPkg: PackageResponse = {
    package_id: 'pkg-test',
    analysis_id: 'an-test',
    part_slug: 'test-plate',
    created_at: '2026-11-28T00:00:00Z',
    part_name: 'Test Plate',
    drawing_number: 'CNC-0001',
    units: 'mm',
    safety_status: 'Suggested / Nominal',
    orthographic_image_url: 'data:image/png;base64,AA==',
    vectorizable_linework_url: 'data:image/png;base64,AA==',
    reference_image_url: 'data:image/png;base64,AA==',
    svg_url: 'blob:svg',
    dxf_url: 'blob:dxf',
    pdf_url: 'blob:pdf',
    specs_url: 'blob:specs',
    readme_url: 'blob:readme',
    zip_url: 'blob:zip',
    svg_content: out.svg,
    centerline_svg: out.centerlineSvg,
    contour_svg: out.contourSvg,
    dual_view: out.dualView,
    title_block: {
      title: 'TEST PLATE',
      drawing_number: 'CNC-0001',
      revision: 'A',
      material: '6061-T6 Aluminum',
      thickness: '6.0 mm',
      finish: 'As Machined',
      size: 'A3',
      scale: '1:1 NOMINAL',
      drawn_by: 'TECHDRAW CAD',
      date: '2026-11-28',
      units: 'mm',
      projection: '3rd Angle',
      tolerances: 'ISO 2768-mK',
    },
    nominal_dimensions: {
      overall_width: 120,
      overall_height: 90,
      thickness: 6,
      dimensions_confirmed_by_user: false,
    },
    manufacturing_notes: [],
    detected_features: [],
    vector_telemetry: out.telemetry,
    ortho_meta: {},
    bundle_files: [],
  };

  const options = getPackageExportViews(mockPkg, 'split');
  assert.equal(options.find((o) => o.id === 'centerline_only')?.available, true);
  assert.equal(options.find((o) => o.id === 'contour_only')?.available, true);

  const clSvg = buildPackageViewExport({
    pkg: mockPkg,
    exportView: 'centerline_only',
    dualViewMode: 'split',
    ext: 'svg',
  });
  const ctSvg = buildPackageViewExport({
    pkg: mockPkg,
    exportView: 'contour_only',
    dualViewMode: 'split',
    ext: 'svg',
  });
  const clDxf = buildPackageViewExport({
    pkg: mockPkg,
    exportView: 'centerline_only',
    dualViewMode: 'split',
    ext: 'dxf',
  });

  assert.equal(clSvg.filename, 'test-plate-297mm-centerline.svg');
  assert.equal(ctSvg.filename, 'test-plate-297mm-contour.svg');
  assert.equal(clDxf.filename, 'test-plate-297mm-centerline.dxf');
  assert.notEqual(clSvg.content, ctSvg.content);
  assert.ok(clDxf.content.includes('SECTION') && clDxf.content.includes('ENDSEC'));
});
