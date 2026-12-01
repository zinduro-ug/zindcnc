import { RasterBuffer } from './types';

export interface SampleFixture {
  id: string;
  name: string;
  subtitle: string;
  width: number;
  height: number;
  buildBuffer: () => RasterBuffer;
}

function createWhiteCanvas(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return data;
}

function setPixel(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a = 255,
) {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
  const idx = (iy * width + ix) * 4;
  data[idx] = r;
  data[idx + 1] = g;
  data[idx + 2] = b;
  data[idx + 3] = a;
}

function fillRect(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
) {
  for (let y = Math.floor(y0); y < Math.ceil(y0 + rh); y++) {
    for (let x = Math.floor(x0); x < Math.ceil(x0 + rw); x++) {
      setPixel(data, w, h, x, y, r, g, b);
    }
  }
}

function drawThickLine(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  r: number,
  g: number,
  b: number,
) {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) * 2;
  const rad = thickness / 2;
  for (let i = 0; i <= steps; i++) {
    const t = steps === 0 ? 0 : i / steps;
    const cx = x0 + (x1 - x0) * t;
    const cy = y0 + (y1 - y0) * t;
    for (let dy = -Math.ceil(rad); dy <= Math.ceil(rad); dy++) {
      for (let dx = -Math.ceil(rad); dx <= Math.ceil(rad); dx++) {
        if (dx * dx + dy * dy <= rad * rad + 0.25) {
          setPixel(data, w, h, cx + dx, cy + dy, r, g, b);
        }
      }
    }
  }
}

function drawCircleRing(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  strokeWidth: number,
  r: number,
  g: number,
  b: number,
) {
  const outer = radius + strokeWidth / 2;
  const inner = Math.max(0, radius - strokeWidth / 2);
  for (let y = Math.floor(cy - outer - 1); y <= Math.ceil(cy + outer + 1); y++) {
    for (let x = Math.floor(cx - outer - 1); x <= Math.ceil(cx + outer + 1); x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= outer && dist >= inner) {
        setPixel(data, w, h, x, y, r, g, b);
      }
    }
  }
}

function fillCircle(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  radius: number,
  r: number,
  g: number,
  b: number,
) {
  for (let y = Math.floor(cy - radius - 1); y <= Math.ceil(cy + radius + 1); y++) {
    for (let x = Math.floor(cx - radius - 1); x <= Math.ceil(cx + radius + 1); x++) {
      if (Math.hypot(x - cx, y - cy) <= radius) {
        setPixel(data, w, h, x, y, r, g, b);
      }
    }
  }
}

function fillRingSector(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rOuter: number,
  rInner: number,
  aMin: number,
  aMax: number,
  r: number,
  g: number,
  b: number,
) {
  for (let y = Math.floor(cy - rOuter - 1); y <= Math.ceil(cy + rOuter + 1); y++) {
    for (let x = Math.floor(cx - rOuter - 1); x <= Math.ceil(cx + rOuter + 1); x++) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= rOuter && dist >= rInner) {
        const ang = Math.atan2(y - cy, x - cx);
        if (ang >= aMin && ang <= aMax) {
          setPixel(data, w, h, x, y, r, g, b);
        }
      }
    }
  }
}

function drawObroundSlot(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  xLeft: number,
  xRight: number,
  cy: number,
  radius: number,
  strokeWidth: number,
  r: number,
  g: number,
  b: number,
) {
  drawThickLine(data, w, h, xLeft, cy - radius, xRight, cy - radius, strokeWidth, r, g, b);
  drawThickLine(data, w, h, xLeft, cy + radius, xRight, cy + radius, strokeWidth, r, g, b);
  const steps = Math.max(60, Math.round(radius * 4));
  for (let i = 0; i <= steps; i++) {
    const tL = Math.PI / 2 + (Math.PI * i) / steps;
    drawThickLine(
      data,
      w,
      h,
      xLeft + Math.cos(tL) * radius,
      cy + Math.sin(tL) * radius,
      xLeft + Math.cos(tL) * radius,
      cy + Math.sin(tL) * radius,
      strokeWidth,
      r,
      g,
      b,
    );
    const tR = -Math.PI / 2 + (Math.PI * i) / steps;
    drawThickLine(
      data,
      w,
      h,
      xRight + Math.cos(tR) * radius,
      cy + Math.sin(tR) * radius,
      xRight + Math.cos(tR) * radius,
      cy + Math.sin(tR) * radius,
      strokeWidth,
      r,
      g,
      b,
    );
  }
}

export const SAMPLE_FIXTURES: SampleFixture[] = [
  {
    id: 'orthographic-bracket',
    name: 'Orthographic Mounting Bracket',
    subtitle: '45° chamfers, bores & hidden lines · 640×420',
    width: 640,
    height: 420,
    buildBuffer: () => {
      const w = 640;
      const h = 420;
      const d = createWhiteCanvas(w, h);
      const ink = [18, 24, 38] as const;

      drawThickLine(d, w, h, 70, 340, 350, 340, 6, ...ink);
      drawThickLine(d, w, h, 350, 340, 350, 270, 6, ...ink);
      drawThickLine(d, w, h, 350, 270, 275, 270, 6, ...ink);
      drawThickLine(d, w, h, 275, 270, 275, 115, 6, ...ink);
      drawThickLine(d, w, h, 275, 115, 235, 75, 6, ...ink);
      drawThickLine(d, w, h, 235, 75, 110, 75, 6, ...ink);
      drawThickLine(d, w, h, 110, 75, 70, 115, 6, ...ink);
      drawThickLine(d, w, h, 70, 115, 70, 340, 6, ...ink);

      drawCircleRing(d, w, h, 172, 175, 44, 6, ...ink);
      drawCircleRing(d, w, h, 172, 175, 22, 4, ...ink);
      drawCircleRing(d, w, h, 110, 304, 13, 5, ...ink);
      drawCircleRing(d, w, h, 308, 304, 13, 5, ...ink);
      drawThickLine(d, w, h, 145, 304, 275, 304, 4, ...ink);

      drawThickLine(d, w, h, 430, 75, 495, 75, 6, ...ink);
      drawThickLine(d, w, h, 495, 75, 495, 270, 6, ...ink);
      drawThickLine(d, w, h, 495, 270, 575, 270, 6, ...ink);
      drawThickLine(d, w, h, 575, 270, 575, 340, 6, ...ink);
      drawThickLine(d, w, h, 575, 340, 430, 340, 6, ...ink);
      drawThickLine(d, w, h, 430, 340, 430, 75, 6, ...ink);

      for (let x = 440; x < 484; x += 17) {
        drawThickLine(d, w, h, x, 131, x + 10, 131, 4, ...ink);
        drawThickLine(d, w, h, x, 219, x + 10, 219, 4, ...ink);
      }
      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'flanged-bearing',
    name: 'Flanged Bearing Plate',
    subtitle: 'Bolt circle & keyed bore arc · 520×400',
    width: 520,
    height: 400,
    buildBuffer: () => {
      const w = 520;
      const h = 400;
      const d = createWhiteCanvas(w, h);
      const ink = [20, 20, 25] as const;
      const cx = 260;
      const cy = 200;

      drawCircleRing(d, w, h, cx, cy, 142, 7, ...ink);
      drawCircleRing(d, w, h, cx, cy, 48, 6, ...ink);

      for (let k = 0; k < 4; k++) {
        const angle = (k * Math.PI) / 2 + Math.PI / 4;
        const bx = cx + Math.cos(angle) * 102;
        const by = cy + Math.sin(angle) * 102;
        drawCircleRing(d, w, h, bx, by, 16, 5, ...ink);
      }

      fillRect(d, w, h, cx - 12, cy - 64, 24, 20, 255, 255, 255);
      drawThickLine(d, w, h, cx - 12, cy - 46, cx - 12, cy - 64, 5, ...ink);
      drawThickLine(d, w, h, cx - 12, cy - 64, cx + 12, cy - 64, 5, ...ink);
      drawThickLine(d, w, h, cx + 12, cy - 64, cx + 12, cy - 46, 5, ...ink);

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'slotted-chassis-plate',
    name: 'Slotted Chassis Plate',
    subtitle: 'Tangent obround slots & chamfers · 560×380',
    width: 560,
    height: 380,
    buildBuffer: () => {
      const w = 560;
      const h = 380;
      const d = createWhiteCanvas(w, h);
      const ink = [15, 23, 42] as const;

      drawThickLine(d, w, h, 80, 48, 480, 48, 6, ...ink);
      drawThickLine(d, w, h, 480, 48, 512, 80, 6, ...ink);
      drawThickLine(d, w, h, 512, 80, 512, 300, 6, ...ink);
      drawThickLine(d, w, h, 512, 300, 480, 332, 6, ...ink);
      drawThickLine(d, w, h, 480, 332, 80, 332, 6, ...ink);
      drawThickLine(d, w, h, 80, 332, 48, 300, 6, ...ink);
      drawThickLine(d, w, h, 48, 300, 48, 80, 6, ...ink);
      drawThickLine(d, w, h, 48, 80, 80, 48, 6, ...ink);

      drawCircleRing(d, w, h, 96, 92, 13, 5, ...ink);
      drawCircleRing(d, w, h, 464, 92, 13, 5, ...ink);
      drawCircleRing(d, w, h, 96, 288, 13, 5, ...ink);
      drawCircleRing(d, w, h, 464, 288, 13, 5, ...ink);

      drawObroundSlot(d, w, h, 165, 395, 138, 20, 5, ...ink);
      drawObroundSlot(d, w, h, 165, 395, 242, 20, 5, ...ink);
      drawThickLine(d, w, h, 150, 190, 410, 190, 4, ...ink);

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'geometric-lattice',
    name: 'Dense Geometric Lattice',
    subtitle: 'Crisp polygonal truss (zero arc blobs) · 560×380',
    width: 560,
    height: 380,
    buildBuffer: () => {
      const w = 560;
      const h = 380;
      const d = createWhiteCanvas(w, h);
      const ink = [15, 23, 42] as const;

      // Outer truss frame
      drawThickLine(d, w, h, 50, 60, 510, 60, 4, ...ink);
      drawThickLine(d, w, h, 510, 60, 510, 320, 4, ...ink);
      drawThickLine(d, w, h, 510, 320, 50, 320, 4, ...ink);
      drawThickLine(d, w, h, 50, 320, 50, 60, 4, ...ink);

      // Horizontal middle chord + dense triangular Warren truss diagonals
      drawThickLine(d, w, h, 50, 190, 510, 190, 3, ...ink);
      const cols = 8;
      const dx = (510 - 50) / cols;
      for (let i = 0; i < cols; i++) {
        const x0 = 50 + i * dx;
        const x1 = x0 + dx;
        const xm = (x0 + x1) * 0.5;
        drawThickLine(d, w, h, x0, 190, xm, 60, 3, ...ink);
        drawThickLine(d, w, h, xm, 60, x1, 190, 3, ...ink);
        drawThickLine(d, w, h, x0, 190, xm, 320, 3, ...ink);
        drawThickLine(d, w, h, xm, 320, x1, 190, 3, ...ink);
      }

      return { width: w, height: h, data: d };
    },
  },
  {
    id: '3dcenter-logo',
    name: '3DCenter Typography Logo',
    subtitle: 'Filled glyphs & curves (Contour mode) · 580×320',
    width: 580,
    height: 320,
    buildBuffer: () => {
      const w = 580;
      const h = 320;
      const d = createWhiteCanvas(w, h);
      const ink = [15, 23, 42] as const;

      // Bold "3" (top bar + angled diagonal + rounded lower bowl)
      fillRect(d, w, h, 55, 65, 92, 26, ...ink);
      drawThickLine(d, w, h, 140, 78, 96, 138, 24, ...ink);
      fillRingSector(d, w, h, 102, 188, 58, 30, -Math.PI * 0.55, Math.PI * 0.78, ...ink);

      // Bold "D" with crisp vertical stem + counter hole + smooth outer/inner curves
      fillRect(d, w, h, 185, 65, 32, 182, ...ink);
      fillRingSector(d, w, h, 217, 156, 91, 60, -Math.PI / 2, Math.PI / 2, ...ink);

      // Bold "e" (outer ring with horizontal crossbar + open mouth)
      fillCircle(d, w, h, 382, 174, 68, ...ink);
      fillCircle(d, w, h, 382, 174, 38, 255, 255, 255);
      fillRect(d, w, h, 344, 162, 98, 22, ...ink);
      // Carve lower-right opening of 'e'
      fillRect(d, w, h, 396, 184, 62, 24, 255, 255, 255);

      // Bold "R" (stem + upper bowl + diagonal leg)
      fillRect(d, w, h, 472, 92, 24, 155, ...ink);
      fillRingSector(d, w, h, 496, 134, 42, 18, -Math.PI / 2, Math.PI / 2, ...ink);
      drawThickLine(d, w, h, 498, 166, 538, 236, 22, ...ink);

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'multicolor-emblem',
    name: 'Multi-Color Studio Emblem',
    subtitle: 'Quantized palette & organic curves · 560×340',
    width: 560,
    height: 340,
    buildBuffer: () => {
      const w = 560;
      const h = 340;
      const d = createWhiteCanvas(w, h);
      const navy = [15, 23, 42] as const;
      const cyan = [14, 165, 233] as const;
      const coral = [239, 68, 68] as const;

      // Smooth outer rounded-organic shield/wave silhouette in navy with inner hollow ring
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const dx = x - 180;
          const dy = y - 170;
          const dist = Math.hypot(dx * 0.92, dy * 1.05);
          if (dist <= 112 && dist >= 74) {
            setPixel(d, w, h, x, y, ...navy);
          }
          // Smooth organic S-wave ribbon in cyan
          const waveY = 170 + Math.sin((x - 120) * 0.022) * 52;
          if (x >= 110 && x <= 470 && Math.abs(y - waveY) <= 22) {
            setPixel(d, w, h, x, y, ...cyan);
          }
        }
      }

      // Coral circular accent badge + cutout ring
      fillCircle(d, w, h, 425, 118, 48, ...coral);
      fillCircle(d, w, h, 425, 118, 20, 255, 255, 255);

      // Navy vertical accent bar + small circular dot
      fillRect(d, w, h, 315, 65, 22, 68, ...navy);
      fillCircle(d, w, h, 180, 170, 28, ...coral);

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'leaf-botanical-fretwork',
    name: 'Leaf Botanical Fretwork',
    subtitle: 'Framed curved botanical leaves (Organic Curve) · 520×520',
    width: 520,
    height: 520,
    buildBuffer: () => {
      const w = 520;
      const h = 520;
      const d = createWhiteCanvas(w, h);
      const plateInk = [18, 22, 28] as const;

      // Solid dark fretwork panel inside crisp white outer margin (28px margin)
      fillRect(d, w, h, 28, 28, w - 56, h - 56, ...plateInk);

      // Carve 2x2 symmetric curved botanical leaf cutouts in the 4 quadrants
      const leaves: Array<{ cx: number; cy: number; angle: number }> = [
        { cx: 158, cy: 158, angle: -Math.PI * 0.25 },
        { cx: 362, cy: 158, angle: Math.PI * 0.25 },
        { cx: 158, cy: 362, angle: -Math.PI * 0.75 },
        { cx: 362, cy: 362, angle: Math.PI * 0.75 },
      ];

      const halfLen = 84;
      const halfWidth = 38;
      for (const leaf of leaves) {
        const cosA = Math.cos(leaf.angle);
        const sinA = Math.sin(leaf.angle);
        for (let y = Math.floor(leaf.cy - 105); y <= Math.ceil(leaf.cy + 105); y++) {
          for (let x = Math.floor(leaf.cx - 105); x <= Math.ceil(leaf.cx + 105); x++) {
            const dx = x - leaf.cx;
            const dy = y - leaf.cy;
            const u = dx * cosA + dy * sinA;
            const v = -dx * sinA + dy * cosA;
            if (Math.abs(u) <= halfLen) {
              const t = u / halfLen;
              const midCurve = 7 * Math.sin(t * Math.PI * 0.5);
              const envelope = halfWidth * Math.pow(Math.max(0, 1 - t * t), 0.78);
              if (Math.abs(v - midCurve) <= envelope) {
                setPixel(d, w, h, x, y, 255, 255, 255);
              }
            }
          }
        }
      }

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'barware-3d-relief',
    name: 'Custom Barware 3D Relief',
    subtitle: '3D shaded render & soft gradient normalization · 560×380',
    width: 560,
    height: 380,
    buildBuffer: () => {
      const w = 560;
      const h = 380;
      const d = new Uint8ClampedArray(w * h * 4);

      // Directional 3D studio lighting ramp + soft ambient vignette across background
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const ramp = 248 - (x / w) * 62 - (y / h) * 44;
          const idx = (y * w + x) * 4;
          const v = Math.max(130, Math.min(252, Math.round(ramp)));
          d[idx] = v;
          d[idx + 1] = v;
          d[idx + 2] = Math.min(255, v + 3);
          d[idx + 3] = 255;
        }
      }

      // Apply soft drop shadow & beveled 3D recessed dark barware plate + coupe silhouette
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = (y * w + x) * 4;
          const bg = d[idx];

          // Tray outer plate (36..524, 34..346)
          const inTray = x >= 36 && x <= 524 && y >= 34 && y <= 346;
          // Soft 18px ambient drop shadow offset (+10, +12)
          const shadowDistX = Math.max(0, 46 - x, x - 534);
          const shadowDistY = Math.max(0, 46 - y, y - 358);
          const shadowDist = Math.hypot(shadowDistX, shadowDistY);
          if (!inTray && shadowDist < 20) {
            const shadowWeight = (1 - shadowDist / 20) * 0.24;
            const sv = Math.round(bg * (1 - shadowWeight));
            d[idx] = sv;
            d[idx + 1] = sv;
            d[idx + 2] = sv;
          }

          if (inTray) {
            const edgeDist = Math.min(x - 36, 524 - x, y - 34, 346 - y);
            // Smooth 3D lighting across the milled dark walnut tray face
            const specular = 28 * (1 - (x / w) * 0.7 - (y / h) * 0.3);
            const trayVal = Math.max(18, Math.round(36 + specular + (edgeDist < 6 ? (6 - edgeDist) * 4 : 0)));
            d[idx] = trayVal;
            d[idx + 1] = trayVal;
            d[idx + 2] = trayVal;
          }
        }
      }

      // Carve uniform bright barware pockets (coupe glass silhouette + circular coaster + stirrer slot)
      const carveLight = (x: number, y: number, depth = 1) => {
        if (x < 0 || x >= w || y < 0 || y >= h) return;
        const idx = (y * w + x) * 4;
        const localLight = 232 - (x / w) * 45 - (y / h) * 32;
        const val = Math.round(localLight * depth);
        d[idx] = val;
        d[idx + 1] = val;
        d[idx + 2] = val;
      };

      // Left pocket: Circular coaster recess
      for (let y = 110; y <= 270; y++) {
        for (let x = 76; x <= 236; x++) {
          const r = Math.hypot(x - 156, y - 190);
          if (r <= 68) carveLight(x, y);
        }
      }

      // Center pocket: Curved cocktail coupe bowl + stem + base
      for (let y = 76; y <= 304; y++) {
        for (let x = 250; x <= 410; x++) {
          const cx = 330;
          const inBowl = y >= 86 && y <= 178 && Math.abs(x - cx) <= 68 * Math.sqrt(Math.max(0, 1 - Math.pow((y - 86) / 96, 1.4)));
          const inStem = y > 175 && y <= 272 && Math.abs(x - cx) <= 9;
          const inBase = y > 268 && y <= 292 && Math.abs(x - cx) <= 44 * Math.sqrt(Math.max(0, 1 - Math.pow((292 - y) / 28, 2)));
          if (inBowl || inStem || inBase) carveLight(x, y);
        }
      }

      // Right pocket: Rounded stirrer barware slot
      for (let y = 92; y <= 288; y++) {
        for (let x = 438; x <= 486; x++) {
          const dy = y < 116 ? 116 - y : y > 264 ? y - 264 : 0;
          if (Math.hypot(x - 462, dy) <= 18) carveLight(x, y);
        }
      }

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'mixed-architectural-sign',
    name: 'Mixed Architectural Plaque',
    subtitle: 'Frame + organic crest + CAD cutout + CNC text + stars + bores · 640×440',
    width: 640,
    height: 440,
    buildBuffer: () => {
      const w = 640;
      const h = 440;
      const d = createWhiteCanvas(w, h);
      const ink = [18, 22, 28] as const;

      // 1. Outer architectural frame border (CADPrimitiveEngine)
      fillRect(d, w, h, 24, 24, 592, 392, ...ink);
      fillRect(d, w, h, 40, 40, 560, 360, 255, 255, 255);

      // 2. Four corner circular mounting holes (CircleArcEngine)
      for (const [cx, cy] of [
        [68, 68],
        [572, 68],
        [68, 372],
        [572, 372],
      ]) {
        fillCircle(d, w, h, cx, cy, 12, ...ink);
      }

      // 3. Upper-left smooth curved organic leaf crest (OrganicEngine)
      const leafCx = 195;
      const leafCy = 128;
      for (let y = 72; y <= 184; y++) {
        for (let x = 115; x <= 275; x++) {
          const dx = x - leafCx;
          const dy = y - leafCy;
          const u = dx * 0.94 + dy * 0.34;
          const v = -dx * 0.34 + dy * 0.94;
          const halfL = 68;
          if (Math.abs(u) <= halfL) {
            const t = u / halfL;
            const spine = 9 * Math.sin(t * Math.PI * 0.5);
            const env = 34 * Math.pow(Math.max(0, 1 - t * t), 0.78);
            if (Math.abs(v - spine) <= env) {
              setPixel(d, w, h, x, y, ...ink);
            }
          }
        }
      }

      // 4. Upper-right sharp geometric CAD chamfered L-bracket shape (CADPrimitiveEngine)
      for (let y = 78; y <= 176; y++) {
        for (let x = 385; x <= 515; x++) {
          const inHoriz = y >= 134 && y <= 176 && x >= 385 && x <= 515;
          const inVert = x >= 385 && x <= 434 && y >= 78 && y <= 176;
          const chamferCut = x + y < 480;
          if ((inHoriz || inVert) && !chamferCut) {
            setPixel(d, w, h, x, y, ...ink);
          }
        }
      }

      // 5. Center typography "CNC" (TypographyEngine)
      // 'C' at x=212..268, y=206..268
      fillRect(d, w, h, 212, 206, 54, 15, ...ink);
      fillRect(d, w, h, 212, 206, 16, 62, ...ink);
      fillRect(d, w, h, 212, 253, 54, 15, ...ink);
      // 'N' at x=292..348, y=206..268
      fillRect(d, w, h, 292, 206, 15, 62, ...ink);
      drawThickLine(d, w, h, 300, 212, 340, 262, 14, ...ink);
      fillRect(d, w, h, 333, 206, 15, 62, ...ink);
      // 'C' at x=372..428, y=206..268
      fillRect(d, w, h, 372, 206, 54, 15, ...ink);
      fillRect(d, w, h, 372, 206, 16, 62, ...ink);
      fillRect(d, w, h, 372, 253, 54, 15, ...ink);

      // 6. Thin single-line engraving score strokes flanking the text (CenterlineEngine)
      drawThickLine(d, w, h, 88, 237, 178, 237, 3, ...ink);
      drawThickLine(d, w, h, 462, 237, 552, 237, 3, ...ink);

      // 7. Bottom horizontal row of 4 identical 4-point star motifs (PatternEngine)
      for (const scx of [165, 268, 372, 475]) {
        const scy = 342;
        for (let y = scy - 26; y <= scy + 26; y++) {
          for (let x = scx - 26; x <= scx + 26; x++) {
            const dx = Math.abs(x - scx);
            const dy = Math.abs(y - scy);
            // 4-point concave diamond star
            if (dx + dy <= 24 && (dx <= 7 || dy <= 7 || dx * dy <= 42)) {
              setPixel(d, w, h, x, y, ...ink);
            }
          }
        }
      }

      return { width: w, height: h, data: d };
    },
  },
  {
    id: 'signage-typography-plaque',
    name: 'Signage Typography Plaque (500mm)',
    subtitle:
      'Framed signage benchmark: outlined DO8, subtitle Oi-BO & phone 080-080 · 720×420',
    width: 720,
    height: 420,
    buildBuffer: () => {
      const w = 720;
      const h = 420;
      const d = createWhiteCanvas(w, h);
      const ink = [16, 18, 22] as const;

      // Outer rectangular sign border
      fillRect(d, w, h, 20, 20, 680, 380, ...ink);
      fillRect(d, w, h, 34, 34, 652, 352, 255, 255, 255);

      // Large outlined display lettering "DO8" (nested double-wall outer + counter rings)
      // Outlined 'D'
      fillRect(d, w, h, 120, 62, 100, 116, ...ink);
      fillRect(d, w, h, 127, 69, 86, 102, 255, 255, 255);
      fillRect(d, w, h, 148, 90, 44, 60, ...ink);
      fillRect(d, w, h, 154, 96, 32, 48, 255, 255, 255);
      // Outlined 'O'
      fillRect(d, w, h, 250, 62, 100, 116, ...ink);
      fillRect(d, w, h, 257, 69, 86, 102, 255, 255, 255);
      fillRect(d, w, h, 278, 90, 44, 60, ...ink);
      fillRect(d, w, h, 284, 96, 32, 48, 255, 255, 255);
      // Outlined '8' (2 nested counter rings)
      fillRect(d, w, h, 380, 62, 100, 116, ...ink);
      fillRect(d, w, h, 387, 69, 86, 102, 255, 255, 255);
      fillRect(d, w, h, 408, 84, 44, 28, ...ink);
      fillRect(d, w, h, 414, 90, 32, 16, 255, 255, 255);
      fillRect(d, w, h, 408, 126, 44, 30, ...ink);
      fillRect(d, w, h, 414, 132, 32, 18, 255, 255, 255);

      // Small subtitle filled glyphs "Oi-BO" (detached 'i' dot, hyphen '-', double counter 'B', 'O')
      fillRect(d, w, h, 170, 215, 28, 37, ...ink);
      fillRect(d, w, h, 177, 222, 14, 23, 255, 255, 255);
      // 'i' dot + stem
      fillRect(d, w, h, 214, 215, 8, 7, ...ink);
      fillRect(d, w, h, 214, 228, 8, 24, ...ink);
      // '-'
      fillRect(d, w, h, 238, 232, 16, 6, ...ink);
      // 'B'
      fillRect(d, w, h, 270, 215, 28, 37, ...ink);
      fillRect(d, w, h, 277, 221, 14, 10, 255, 255, 255);
      fillRect(d, w, h, 277, 237, 14, 9, 255, 255, 255);
      // 'O'
      fillRect(d, w, h, 314, 215, 28, 37, ...ink);
      fillRect(d, w, h, 321, 222, 14, 23, 255, 255, 255);

      // Numeric phone row "080-080" (repeated digits '0' & '8' + hyphen)
      const xs = [130, 185, 240, 295, 340, 395, 450];
      for (let idx = 0; idx < xs.length; idx++) {
        const x = xs[idx];
        if (idx === 3) {
          fillRect(d, w, h, x, 318, 24, 8, ...ink);
          continue;
        }
        if (idx === 1 || idx === 5) {
          fillRect(d, w, h, x, 292, 36, 60, ...ink);
          fillRect(d, w, h, x + 9, 300, 18, 17, 255, 255, 255);
          fillRect(d, w, h, x + 9, 327, 18, 17, 255, 255, 255);
        } else {
          fillRect(d, w, h, x, 292, 36, 60, ...ink);
          fillRect(d, w, h, x + 9, 301, 18, 42, 255, 255, 255);
        }
      }

      return { width: w, height: h, data: d };
    },
  },
];

export function rasterBufferToDataUrl(buffer: RasterBuffer): string {
  const canvas = document.createElement('canvas');
  canvas.width = buffer.width;
  canvas.height = buffer.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const safeCopy = new Uint8ClampedArray(buffer.data.length);
  safeCopy.set(buffer.data);
  const imgData = new ImageData(safeCopy, buffer.width, buffer.height);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}
