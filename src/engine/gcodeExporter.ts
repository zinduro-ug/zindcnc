import type { CamOperation } from './camToolpath';
import type { PostProcessorId, SheetCamPresetConfig } from './sheetMaterials';

export interface CamPresetOverride {
  preset: SheetCamPresetConfig;
  postProcessor: PostProcessorId;
  kerfMm: number;
  feedRateMmMin: number;
  scoreFeedRateMmMin: number;
  pierceDelayS: number;
  heightMm: number;
}

export function generateGcodeFromPlan(
  operations: CamOperation[],
  cfg: CamPresetOverride,
): string {
  const { preset, postProcessor, kerfMm, feedRateMmMin, scoreFeedRateMmMin, pierceDelayS, heightMm } = cfg;
  const toY = (ySvg: number) => heightMm - ySvg;

  const lines: string[] = [
    `( VectorForge 2D Sheet CAM - ${preset.presetLabel} )`,
    `( Post-Processor: ${postProcessor.toUpperCase()} | Kerf: ${kerfMm.toFixed(3)} mm | Feed: ${feedRateMmMin.toFixed(0)} mm/min )`,
    `( Cut Order: Score -> Inner Pockets -> Outer Perimeter | Operations: ${operations.length} )`,
    'G21 (Millimeters)',
    'G90 (Absolute Positioning)',
    'G17 (XY Plane)',
    'G0 X0.000 Y0.000',
  ];

  for (const op of operations) {
    const isScore = op.operationType === 'score';
    const feed = isScore ? scoreFeedRateMmMin : feedRateMmMin;
    const px = op.piercePt.x;
    const py = toY(op.piercePt.y);

    lines.push(`( --- OP ${op.seq}: ${op.operationType.toUpperCase()} [${op.layer}] --- )`);
    lines.push(`G0 X${px.toFixed(3)} Y${py.toFixed(3)}`);

    if (postProcessor === 'grbl_laser') {
      lines.push(`M4 S${isScore ? 300 : 1000}`);
      if (!isScore && pierceDelayS > 0) {
        lines.push(`G04 P${pierceDelayS.toFixed(2)}`);
      }
    } else if (postProcessor === 'mach3_plasma') {
      lines.push('M03 (Torch On)');
      if (!isScore && pierceDelayS > 0) {
        lines.push(`G04 P${pierceDelayS.toFixed(2)}`);
      }
    } else {
      lines.push('M03 (Cut Head On)');
      if (!isScore && pierceDelayS > 0) {
        lines.push(`G04 X${pierceDelayS.toFixed(2)}`);
      }
    }

    const motion = [...op.leadInSegments, ...op.cutSegments, ...op.leadOutSegments];
    let activeCutOn = true;
    for (const seg of motion) {
      const x2 = seg.x2;
      const y2 = toY(seg.y2);

      if (seg.kind === 'rapid') {
        if (activeCutOn) {
          lines.push(postProcessor === 'grbl_laser' ? 'M5' : 'M05');
          activeCutOn = false;
        }
        lines.push(`G0 X${x2.toFixed(3)} Y${y2.toFixed(3)}`);
        continue;
      }

      if (!activeCutOn) {
        lines.push(postProcessor === 'grbl_laser' ? 'M4 S1000' : 'M03');
        activeCutOn = true;
      }

      if (seg.cx !== undefined && seg.cy !== undefined && seg.cw !== undefined) {
        const ic = seg.cx - seg.x1;
        const jc = toY(seg.cy) - toY(seg.y1);
        const gArc = seg.cw ? 'G2' : 'G3';
        lines.push(`${gArc} X${x2.toFixed(3)} Y${y2.toFixed(3)} I${ic.toFixed(3)} J${jc.toFixed(3)} F${feed.toFixed(0)}`);
      } else {
        lines.push(`G1 X${x2.toFixed(3)} Y${y2.toFixed(3)} F${feed.toFixed(0)}`);
      }
    }

    if (activeCutOn) {
      lines.push(postProcessor === 'grbl_laser' ? 'M5' : 'M05');
    }
  }

  lines.push('G0 X0.000 Y0.000', 'M30', '');
  return lines.join('\n');
}
