import assert from 'node:assert/strict';
import test from 'node:test';
import { RasterBuffer } from '../engine/types';
import { extractGeometryProfileFromRaster } from './referenceContourExtractor';

function createBlankRaster(w: number, h: number, bg = 245): RasterBuffer {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    data[i * 4] = bg;
    data[i * 4 + 1] = bg;
    data[i * 4 + 2] = bg;
    data[i * 4 + 3] = 255;
  }
  return { width: w, height: h, data };
}

function fillCircle(buf: RasterBuffer, cx: number, cy: number, r: number, color: number) {
  const r2 = r * r;
  for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(buf.height - 1, Math.ceil(cy + r)); y++) {
    for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(buf.width - 1, Math.ceil(cx + r)); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r2) {
        const idx = (y * buf.width + x) * 4;
        buf.data[idx] = color;
        buf.data[idx + 1] = color;
        buf.data[idx + 2] = color;
      }
    }
  }
}

function fillRoundRect(
  buf: RasterBuffer,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  color: number,
) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const dx = Math.max(x0 + r - x, 0, x - (x0 + w - 1 - r));
      const dy = Math.max(y0 + r - y, 0, y - (y0 + h - 1 - r));
      if (dx * dx + dy * dy <= r * r) {
        const idx = (y * buf.width + x) * 4;
        buf.data[idx] = color;
        buf.data[idx + 1] = color;
        buf.data[idx + 2] = color;
      }
    }
  }
}

function strokeRect(
  buf: RasterBuffer,
  x0: number,
  y0: number,
  w: number,
  h: number,
  strokePx: number,
  color: number,
) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      if (x < x0 + strokePx || x >= x0 + w - strokePx || y < y0 + strokePx || y >= y0 + h - strokePx) {
        const idx = (y * buf.width + x) * 4;
        buf.data[idx] = color;
        buf.data[idx + 1] = color;
        buf.data[idx + 2] = color;
      }
    }
  }
}

test('extractGeometryProfileFromRaster preserves rounded corners and detects all 5 circles on NEMA plate', () => {
  const buf = createBlankRaster(450, 340, 244);
  fillRoundRect(buf, 85, 48, 280, 245, 18, 42);
  fillCircle(buf, 225, 170, 54, 244);
  fillCircle(buf, 128, 90, 13, 244);
  fillCircle(buf, 322, 90, 13, 244);
  fillCircle(buf, 128, 250, 13, 244);
  fillCircle(buf, 322, 250, 13, 244);

  const geom = extractGeometryProfileFromRaster(buf);
  assert.equal(geom.is_rectangular_outer, false, 'Rounded plate must NOT collapse to sharp rectangle');
  assert.equal(geom.is_circle_outer, false);
  assert.ok(geom.outer_contour_norm.length > 8, 'Rounded corners should keep smooth corner vertices');

  const circles = geom.internal_shapes.filter((s) => s.kind === 'circle');
  assert.equal(circles.length, 5, 'Should detect center bore + 4 mounting holes');
});

test('extractGeometryProfileFromRaster handles thin-stroke line-art sketch without inventing fake giant center hole', () => {
  const buf = createBlankRaster(420, 320, 255);
  // Thin black outline for outer part
  strokeRect(buf, 50, 40, 320, 240, 4, 20);
  // Thin black outline for 1 circular hole and 1 rectangular pocket inside
  for (let y = 70; y <= 190; y++) {
    for (let x = 80; x <= 200; x++) {
      const d = Math.hypot(x - 140, y - 130);
      if (Math.abs(d - 34) <= 2.2) {
        const idx = (y * buf.width + x) * 4;
        buf.data[idx] = 20;
        buf.data[idx + 1] = 20;
        buf.data[idx + 2] = 20;
      }
    }
  }
  strokeRect(buf, 235, 105, 80, 95, 4, 20);

  const geom = extractGeometryProfileFromRaster(buf);
  const circles = geom.internal_shapes.filter((s) => s.kind === 'circle');
  const polygons = geom.internal_shapes.filter((s) => s.kind === 'polygon');

  assert.equal(circles.length, 1, 'Should detect the single drawn circular hole');
  assert.equal(polygons.length, 1, 'Should detect the single drawn rectangular pocket');
  assert.equal(geom.internal_shapes.length, 2, 'Must NOT treat the white interior body as a giant hole');
});

test('extractGeometryProfileFromRaster detects circular outer flange and L-bracket with rectangular pocket', () => {
  const flange = createBlankRaster(400, 400, 245);
  fillCircle(flange, 200, 200, 140, 35);
  fillCircle(flange, 200, 200, 52, 245);
  fillCircle(flange, 200, 100, 14, 245);
  fillCircle(flange, 300, 200, 14, 245);
  fillCircle(flange, 200, 300, 14, 245);
  fillCircle(flange, 100, 200, 14, 245);

  const flangeGeom = extractGeometryProfileFromRaster(flange);
  assert.equal(flangeGeom.is_circle_outer, true, 'Circular flange should be flagged is_circle_outer');
  assert.equal(flangeGeom.internal_shapes.filter((s) => s.kind === 'circle').length, 5);

  // L-bracket with a rectangular cutout pocket inside
  const lbr = createBlankRaster(430, 380, 250);
  // Vertical leg: x 80..195, y 55..325
  for (let y = 55; y < 325; y++) {
    for (let x = 80; x < 195; x++) {
      const idx = (y * lbr.width + x) * 4;
      lbr.data[idx] = 36;
      lbr.data[idx + 1] = 36;
      lbr.data[idx + 2] = 36;
    }
  }
  // Horizontal leg: x 80..355, y 220..325
  for (let y = 220; y < 325; y++) {
    for (let x = 80; x < 355; x++) {
      const idx = (y * lbr.width + x) * 4;
      lbr.data[idx] = 36;
      lbr.data[idx + 1] = 36;
      lbr.data[idx + 2] = 36;
    }
  }
  // Rectangular pocket inside horizontal leg
  for (let y = 250; y < 295; y++) {
    for (let x = 225; x < 310; x++) {
      const idx = (y * lbr.width + x) * 4;
      lbr.data[idx] = 250;
      lbr.data[idx + 1] = 250;
      lbr.data[idx + 2] = 250;
    }
  }
  // Mounting hole on vertical leg
  fillCircle(lbr, 138, 120, 16, 250);

  const lGeom = extractGeometryProfileFromRaster(lbr);
  assert.equal(lGeom.is_rectangular_outer, false);
  assert.equal(lGeom.has_bend, true);
  assert.equal(lGeom.internal_shapes.filter((s) => s.kind === 'circle').length, 1);
  assert.equal(lGeom.internal_shapes.filter((s) => s.kind === 'polygon').length, 1);
});

test('extractGeometryProfileFromRaster preserves full interior lattice and hidden projections on tight-cropped decorative screen panel', () => {
  // Tall 1199.3 x 2280 aspect (~0.526) tight-cropped dark decorative screen panel
  const w = 420;
  const h = 798;
  const screen = createBlankRaster(w, h, 28); // solid dark outer panel touching edges

  // Carve out a 4x8 grid of bright diamond/rectangular lattice cutouts inside the 26px frame margin
  const marginX = 28;
  const marginY = 30;
  const cols = 4;
  const rows = 8;
  const cellW = (w - marginX * 2) / cols;
  const cellH = (h - marginY * 2) / rows;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const cx = marginX + (c + 0.5) * cellW;
      const cy = marginY + (r + 0.5) * cellH;
      const rx = cellW * 0.34;
      const ry = cellH * 0.34;
      for (let y = Math.floor(cy - ry); y <= Math.ceil(cy + ry); y++) {
        for (let x = Math.floor(cx - rx); x <= Math.ceil(cx + rx); x++) {
          if (Math.abs(x - cx) / rx + Math.abs(y - cy) / ry <= 1.0) {
            const idx = (y * w + x) * 4;
            screen.data[idx] = 248;
            screen.data[idx + 1] = 248;
            screen.data[idx + 2] = 248;
          }
        }
      }
    }
  }

  const geom = extractGeometryProfileFromRaster(screen);
  assert.ok(geom.aspect_ratio > 0.48 && geom.aspect_ratio < 0.58, `Expected ~0.526 aspect, got ${geom.aspect_ratio}`);
  assert.ok(geom.vector_front_view, 'vector_front_view must be populated for full interior Front View rendering');
  const vf = geom.vector_front_view!;
  assert.ok(vf.outer_paths.length >= 1, 'Outer panel perimeter path must be preserved even when edge-to-edge');
  assert.ok(
    vf.pocket_paths.length >= 24,
    `Expected >= 24 interior lattice cutouts, got ${vf.pocket_paths.length}`,
  );
  assert.ok(
    vf.hidden_x_edges_norm.length >= 4,
    `Expected TOP VIEW hidden X edges >= 4, got ${vf.hidden_x_edges_norm.length}`,
  );
  assert.ok(
    vf.hidden_y_edges_norm.length >= 4,
    `Expected LEFT SIDE VIEW hidden Y edges >= 4, got ${vf.hidden_y_edges_norm.length}`,
  );
});
