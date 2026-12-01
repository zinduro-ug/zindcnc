import {
  AlertTriangle,
  CheckCircle2,
  Pause,
  Play,
  RotateCcw,
  ShieldAlert,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CamPassLayer, SheetCamPlan, ToolpathSegment } from '../engine/camToolpath';

interface ToolpathSimViewProps {
  plan: SheetCamPlan;
  zoomPct: number;
}

interface TimelineStep {
  index: number;
  opSeq: number;
  layer: CamPassLayer;
  seg: ToolpathSegment;
  cumStartS: number;
  cumEndS: number;
}

interface HeadState {
  x: number;
  y: number;
  dirDeg: number;
  activeKind: ToolpathSegment['kind'];
  activeLayer: CamPassLayer;
  opSeq: number;
  stepIndex: number;
}

const SPEED_OPTIONS = [0.1, 0.25, 0.5, 1, 2, 5] as const;

function segmentToSvgPath(seg: ToolpathSegment, t = 1): string {
  const frac = Math.max(0, Math.min(1, t));
  if (frac <= 1e-4) return '';

  if (seg.cx !== undefined && seg.cy !== undefined) {
    const r = Math.hypot(seg.x1 - seg.cx, seg.y1 - seg.cy);
    if (r < 1e-4) {
      const ex = seg.x1 + (seg.x2 - seg.x1) * frac;
      const ey = seg.y1 + (seg.y2 - seg.y1) * frac;
      return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} L${ex.toFixed(3)} ${ey.toFixed(3)}`;
    }
    const isFullCircle = Math.hypot(seg.x2 - seg.x1, seg.y2 - seg.y1) < 1e-3;
    if (frac >= 0.9999 && isFullCircle) {
      const mx = seg.cx * 2 - seg.x1;
      const my = seg.cy * 2 - seg.y1;
      return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 1 ${seg.cw ? 1 : 0} ${mx.toFixed(3)} ${my.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 1 ${seg.cw ? 1 : 0} ${seg.x2.toFixed(3)} ${seg.y2.toFixed(3)}`;
    }

    const a1 = Math.atan2(seg.y1 - seg.cy, seg.x1 - seg.cx);
    let dTheta: number;
    if (isFullCircle) {
      dTheta = seg.cw ? Math.PI * 2 : -Math.PI * 2;
    } else {
      const a2 = Math.atan2(seg.y2 - seg.cy, seg.x2 - seg.cx);
      dTheta = a2 - a1;
      if (seg.cw && dTheta <= 0) dTheta += Math.PI * 2;
      if (!seg.cw && dTheta >= 0) dTheta -= Math.PI * 2;
    }

    const sweepAngle = dTheta * frac;
    const endA = a1 + sweepAngle;
    const ex = seg.cx + r * Math.cos(endA);
    const ey = seg.cy + r * Math.sin(endA);
    const sweepFlag = seg.cw ? 1 : 0;

    if (Math.abs(sweepAngle) > Math.PI) {
      const midA = a1 + sweepAngle * 0.5;
      const mx = seg.cx + r * Math.cos(midA);
      const my = seg.cy + r * Math.sin(midA);
      return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 0 ${sweepFlag} ${mx.toFixed(3)} ${my.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 0 ${sweepFlag} ${ex.toFixed(3)} ${ey.toFixed(3)}`;
    }
    return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} A${r.toFixed(3)} ${r.toFixed(3)} 0 0 ${sweepFlag} ${ex.toFixed(3)} ${ey.toFixed(3)}`;
  }

  const ex = seg.x1 + (seg.x2 - seg.x1) * frac;
  const ey = seg.y1 + (seg.y2 - seg.y1) * frac;
  return `M${seg.x1.toFixed(3)} ${seg.y1.toFixed(3)} L${ex.toFixed(3)} ${ey.toFixed(3)}`;
}

function interpolateHead(steps: TimelineStep[], timeS: number): HeadState | null {
  if (steps.length === 0) return null;

  const computeDir = (seg: ToolpathSegment, angle?: number): number => {
    if (angle !== undefined) {
      const tx = seg.cw ? -Math.sin(angle) : Math.sin(angle);
      const ty = seg.cw ? Math.cos(angle) : -Math.cos(angle);
      return (Math.atan2(ty, tx) * 180) / Math.PI;
    }
    return (Math.atan2(seg.y2 - seg.y1, seg.x2 - seg.x1) * 180) / Math.PI;
  };

  if (timeS <= 0) {
    const s0 = steps[0];
    return {
      x: s0.seg.x1,
      y: s0.seg.y1,
      dirDeg: computeDir(s0.seg),
      activeKind: s0.seg.kind,
      activeLayer: s0.layer,
      opSeq: s0.opSeq,
      stepIndex: 0,
    };
  }

  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (timeS <= st.cumEndS || i === steps.length - 1) {
      const span = Math.max(1e-5, st.cumEndS - st.cumStartS);
      const t = Math.max(0, Math.min(1, (timeS - st.cumStartS) / span));
      if (st.seg.cx !== undefined && st.seg.cy !== undefined) {
        const r = Math.hypot(st.seg.x1 - st.seg.cx, st.seg.y1 - st.seg.cy);
        const a1 = Math.atan2(st.seg.y1 - st.seg.cy, st.seg.x1 - st.seg.cx);
        let dTheta: number;
        if (Math.hypot(st.seg.x2 - st.seg.x1, st.seg.y2 - st.seg.y1) < 1e-3) {
          dTheta = st.seg.cw ? Math.PI * 2 : -Math.PI * 2;
        } else {
          const a2 = Math.atan2(st.seg.y2 - st.seg.cy, st.seg.x2 - st.seg.cx);
          dTheta = a2 - a1;
          if (st.seg.cw && dTheta <= 0) dTheta += Math.PI * 2;
          if (!st.seg.cw && dTheta >= 0) dTheta -= Math.PI * 2;
        }
        const a = a1 + dTheta * t;
        return {
          x: st.seg.cx + r * Math.cos(a),
          y: st.seg.cy + r * Math.sin(a),
          dirDeg: computeDir(st.seg, a),
          activeKind: st.seg.kind,
          activeLayer: st.layer,
          opSeq: st.opSeq,
          stepIndex: i,
        };
      }
      return {
        x: st.seg.x1 + (st.seg.x2 - st.seg.x1) * t,
        y: st.seg.y1 + (st.seg.y2 - st.seg.y1) * t,
        dirDeg: computeDir(st.seg),
        activeKind: st.seg.kind,
        activeLayer: st.layer,
        opSeq: st.opSeq,
        stepIndex: i,
      };
    }
  }

  const last = steps[steps.length - 1];
  return {
    x: last.seg.x2,
    y: last.seg.y2,
    dirDeg: computeDir(last.seg),
    activeKind: last.seg.kind,
    activeLayer: last.layer,
    opSeq: last.opSeq,
    stepIndex: steps.length - 1,
  };
}

function formatMotionLabel(kind: ToolpathSegment['kind'], layer: CamPassLayer): string {
  if (kind === 'rapid') return 'G0 Rapid';
  if (kind === 'lead_in') return 'Lead-In';
  if (kind === 'lead_out') return 'Lead-Out';
  if (kind === 'overcut') return 'Overcut';
  if (layer === 'centerlines_score') return 'G1 Score';
  if (kind === 'arc') return 'G2/G3 Arc Cut';
  return 'G1 Cut';
}

function formatCutOrderLabel(mode: SheetCamPlan['cutOrder']): string {
  if (mode === 'inner_outer_score') return 'Inner → Outer → Score';
  if (mode === 'shortest_path') return 'Shortest Path';
  return 'Score → Inner → Outer';
}

export function ToolpathSimView({ plan, zoomPct }: ToolpathSimViewProps) {
  const [playing, setPlaying] = useState(false);
  const [speedMult, setSpeedMult] = useState<number>(1);
  const [progressPct, setProgressPct] = useState(100);
  const [showNominal, setShowNominal] = useState(true);
  const [showRapids, setShowRapids] = useState(true);
  const [showSeqLabels, setShowSeqLabels] = useState(true);
  const [showGcodeDrawer, setShowGcodeDrawer] = useState(false);

  const { steps, totalSimTimeS, opStepBounds } = useMemo(() => {
    const out: TimelineStep[] = [];
    const bounds = new Map<number, { startS: number; endS: number }>();
    const rapidMmPerS = Math.max(10, plan.rapidRateMmMin / 60);
    const cutMmPerS = Math.max(2, plan.feedRateMmMin / 60);
    const scoreMmPerS = Math.max(2, plan.scoreFeedRateMmMin / 60);

    let accS = 0;
    for (const op of plan.operations) {
      const opStartS = accS;
      if (op.rapidFromPrev && op.rapidFromPrev.lengthMm > 1e-4) {
        const durS = Math.max(0.08, op.rapidFromPrev.lengthMm / rapidMmPerS);
        out.push({
          index: out.length,
          opSeq: op.seq,
          layer: op.layer,
          seg: op.rapidFromPrev,
          cumStartS: accS,
          cumEndS: accS + durS,
        });
        accS += durS;
      }

      const opRate = op.layer === 'centerlines_score' ? scoreMmPerS : cutMmPerS;
      const segs = [...op.leadInSegments, ...op.cutSegments, ...op.leadOutSegments];
      for (const sg of segs) {
        const rate = sg.kind === 'rapid' ? rapidMmPerS : opRate;
        const durS = Math.max(0.05, sg.lengthMm / rate);
        out.push({
          index: out.length,
          opSeq: op.seq,
          layer: op.layer,
          seg: sg,
          cumStartS: accS,
          cumEndS: accS + durS,
        });
        accS += durS;
      }
      bounds.set(op.seq, { startS: opStartS, endS: accS });
    }

    return {
      steps: out,
      totalSimTimeS: Math.max(0.1, accS),
      opStepBounds: bounds,
    };
  }, [plan]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let lastTs = performance.now();
    // Base visual sweep so 1x finishes typical parts smoothly (~10-16s) while preserving exact speed ratios (0.1x is 10x slower than 1x)
    const baseRunSecondsAt1x = Math.min(16, Math.max(5, totalSimTimeS));
    const pctPerSecAt1x = 100 / baseRunSecondsAt1x;

    const tick = (now: number) => {
      const dt = Math.min(0.1, (now - lastTs) / 1000);
      lastTs = now;
      setProgressPct((prev) => {
        const next = prev + dt * pctPerSecAt1x * speedMult;
        if (next >= 100) {
          setPlaying(false);
          return 100;
        }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speedMult, totalSimTimeS]);

  const currentTimeS = (progressPct / 100) * totalSimTimeS;
  const head = useMemo(() => interpolateHead(steps, currentTimeS), [steps, currentTimeS]);

  const handleStepForward = () => {
    if (steps.length === 0) return;
    setPlaying(false);
    const nextStep = steps.find((st) => st.cumEndS > currentTimeS + 1e-4);
    if (!nextStep) {
      setProgressPct(100);
      return;
    }
    setProgressPct(Math.min(100, (nextStep.cumEndS / totalSimTimeS) * 100));
  };

  const handleStepBack = () => {
    if (steps.length === 0) return;
    setPlaying(false);
    let targetTime = 0;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].cumStartS < currentTimeS - 1e-4) {
        targetTime = steps[i].cumStartS;
        break;
      }
    }
    setProgressPct(Math.max(0, (targetTime / totalSimTimeS) * 100));
  };

  const jumpToOperation = (seq: number) => {
    const b = opStepBounds.get(seq);
    if (!b) return;
    setPlaying(false);
    setProgressPct(Math.min(100, (b.endS / totalSimTimeS) * 100));
  };

  const pad = Math.max(6, Math.max(plan.widthMm, plan.heightMm) * 0.08);
  const vbX = -pad;
  const vbY = -pad;
  const vbW = plan.widthMm + pad * 2;
  const vbH = plan.heightMm + pad * 2;
  const strokeBase = Math.max(0.25, Math.max(plan.widthMm, plan.heightMm) * 0.0045);

  const layerColor = (layer: CamPassLayer) => {
    if (layer === 'outer_perimeter') return '#DC2626';
    if (layer === 'inner_pockets') return '#2563EB';
    return '#16A34A';
  };

  const statusClasses =
    plan.status === 'ready'
      ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
      : plan.status === 'warning'
        ? 'bg-amber-50 dark:bg-amber-950/50 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200'
        : 'bg-red-50 dark:bg-red-950/50 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200';

  const headColor =
    head?.activeKind === 'rapid'
      ? '#475569'
      : head?.activeKind === 'lead_in' || head?.activeKind === 'lead_out' || head?.activeKind === 'overcut'
        ? '#D97706'
        : head
          ? layerColor(head.activeLayer)
          : '#EF4444';

  return (
    <div
      data-testid="vf-toolpath-sim-view"
      className="w-full max-w-[1320px] flex flex-col gap-3"
    >
      {/* Pre-Flight Status & Live CAM Telemetry Strip */}
      <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl px-4 py-2.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <span
            data-testid="vf-preflight-badge"
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11.5px] font-medium ${statusClasses}`}
          >
            {plan.status === 'ready' ? (
              <CheckCircle2 className="w-3.5 h-3.5" />
            ) : plan.status === 'warning' ? (
              <AlertTriangle className="w-3.5 h-3.5" />
            ) : (
              <ShieldAlert className="w-3.5 h-3.5" />
            )}
            <span>{plan.statusLabel}</span>
          </span>

          <div className="flex flex-wrap items-center gap-2.5 font-mono text-[11px] text-[#4B5563] dark:text-[#9CA3AF] tabular-nums">
            <span>
              CUT: <strong data-testid="vf-cut-length" className="text-[#111827] dark:text-[#F3F4F6]">{plan.totalCutLengthMm.toFixed(1)} mm</strong>
            </span>
            <span>·</span>
            <span>
              RAPID: <strong className="text-[#111827] dark:text-[#F3F4F6]">{plan.totalRapidLengthMm.toFixed(1)} mm</strong>
            </span>
            <span>·</span>
            <span>
              PIERCES: <strong data-testid="vf-pierce-count" className="text-[#111827] dark:text-[#F3F4F6]">{plan.pierceCount}</strong>
            </span>
            <span>·</span>
            <span>
              EST: <strong data-testid="vf-est-time" className="text-[#111827] dark:text-[#F3F4F6]">{plan.estimatedTimeS.toFixed(1)}s</strong>
            </span>
            <span>·</span>
            <span>
              KERF: <strong data-testid="vf-sim-kerf" className="text-[#111827] dark:text-[#F3F4F6]">{plan.kerfMm.toFixed(2)} mm</strong>
            </span>
            <span>·</span>
            <span>
              ORDER: <strong data-testid="vf-sim-order" className="text-[#111827] dark:text-[#F3F4F6]">{formatCutOrderLabel(plan.cutOrder)}</strong>
            </span>
          </div>
        </div>

        {/* Variable-Speed Simulation Playback & Stepper Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="vf-sim-play"
            onClick={() => {
              if (progressPct >= 99.5) setProgressPct(0);
              setPlaying((p) => !p);
            }}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-mono text-[11px] font-medium cursor-pointer"
          >
            {playing ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
            <span>{playing ? 'Pause' : 'Play Sim'}</span>
          </button>

          <button
            type="button"
            data-testid="vf-sim-step-back"
            onClick={handleStepBack}
            className="inline-flex items-center justify-center h-7 w-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            title="Step Back (previous segment)"
            aria-label="Step Back"
          >
            <SkipBack className="w-3 h-3" />
          </button>

          <button
            type="button"
            data-testid="vf-sim-step-fwd"
            onClick={handleStepForward}
            className="inline-flex items-center justify-center h-7 w-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            title="Step Forward (next segment)"
            aria-label="Step Forward"
          >
            <SkipForward className="w-3 h-3" />
          </button>

          <button
            type="button"
            data-testid="vf-sim-restart"
            onClick={() => {
              setPlaying(false);
              setProgressPct(0);
            }}
            className="inline-flex items-center justify-center h-7 w-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            title="Restart simulation"
            aria-label="Restart simulation"
          >
            <RotateCcw className="w-3 h-3" />
          </button>

          {/* Speed Selector for Slow-Motion Inspection */}
          <div
            data-testid="vf-sim-speed"
            role="group"
            aria-label="Simulation speed"
            className="inline-flex items-center rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] p-0.5"
          >
            {SPEED_OPTIONS.map((spd) => (
              <button
                key={spd}
                type="button"
                data-testid={`vf-sim-speed-${spd}`}
                onClick={() => setSpeedMult(spd)}
                className={`px-1.5 h-6 rounded font-mono text-[10.5px] tabular-nums cursor-pointer transition-colors ${
                  speedMult === spd
                    ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-semibold'
                    : 'text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
                }`}
                title={`Set simulation speed to ${spd}×`}
              >
                {spd}×
              </button>
            ))}
          </div>

          <input
            type="range"
            aria-label="Toolpath scrub slider"
            data-testid="vf-sim-scrub"
            min="0"
            max="100"
            step="0.25"
            value={progressPct}
            onChange={(e) => {
              setPlaying(false);
              setProgressPct(parseFloat(e.target.value));
            }}
            className="w-24 accent-[#111827] dark:accent-[#F3F4F6]"
          />
          <span className="font-mono text-[11px] w-10 text-right tabular-nums text-[#4B5563] dark:text-[#9CA3AF]">
            {Math.round(progressPct)}%
          </span>
        </div>
      </div>

      {/* Main Toolpath Sim Canvas + Layer/Check Legend */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-3 items-start">
        <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
          {/* Legend + Active Head Telemetry */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-[#E5E7EB] dark:border-[#232C3B] text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF]">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-[#16A34A]" /> Score
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-[#2563EB]" /> Inner Pockets
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-0.5 bg-[#DC2626]" /> Outer Kerf
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2 h-2 rounded-full bg-[#F59E0B]" /> Pierce + Lead-In/Out
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="w-2.5 h-0.5 border-t border-dashed border-[#64748B]" /> G0 Rapid
              </span>
            </div>

            <div className="flex items-center gap-2.5">
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showNominal}
                  onChange={(e) => setShowNominal(e.target.checked)}
                />
                <span>Nominal</span>
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showRapids}
                  onChange={(e) => setShowRapids(e.target.checked)}
                />
                <span>G0 Rapids</span>
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={showSeqLabels}
                  onChange={(e) => setShowSeqLabels(e.target.checked)}
                />
                <span>Seq #</span>
              </label>
            </div>
          </div>

          {/* Live Active Tool Head Readout */}
          {head && (
            <div
              data-testid="vf-sim-head-readout"
              className="mb-2 px-2.5 py-1.5 rounded-lg bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] tabular-nums text-[#4B5563] dark:text-[#9CA3AF]"
            >
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  Op #{head.opSeq}
                </span>
                <span>·</span>
                <span>
                  Step {head.stepIndex + 1}/{steps.length}
                </span>
                <span>·</span>
                <span
                  className="font-semibold"
                  style={{ color: headColor }}
                >
                  {formatMotionLabel(head.activeKind, head.activeLayer)}
                </span>
              </div>
              <div className="flex items-center gap-3">
                <span>
                  X <strong className="text-[#111827] dark:text-[#F3F4F6]">{head.x.toFixed(2)}</strong> mm
                </span>
                <span>
                  Y <strong className="text-[#111827] dark:text-[#F3F4F6]">{head.y.toFixed(2)}</strong> mm
                </span>
                <span>
                  Speed <strong className="text-[#111827] dark:text-[#F3F4F6]">{speedMult}×</strong>
                </span>
              </div>
            </div>
          )}

          <div className="min-h-[430px] max-h-[550px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center overflow-auto">
            <svg
              data-testid="vf-toolpath-svg"
              viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
              style={{ transform: `scale(${zoomPct / 100})`, transformOrigin: 'center center' }}
              className="max-h-[500px] w-full h-full transition-transform"
            >
              {/* Part Bounding Envelope */}
              <rect
                x={0}
                y={0}
                width={plan.widthMm}
                height={plan.heightMm}
                fill="none"
                stroke="#E5E7EB"
                strokeWidth={strokeBase * 0.7}
                strokeDasharray={`${strokeBase * 2} ${strokeBase * 2}`}
              />

              {/* Nominal CAD Geometry */}
              {showNominal &&
                plan.operations.map((op) =>
                  op.nominalCircle ? (
                    <circle
                      key={`nom-${op.id}`}
                      cx={op.nominalCircle.cx}
                      cy={op.nominalCircle.cy}
                      r={op.nominalCircle.r}
                      fill="none"
                      stroke="#9CA3AF"
                      strokeWidth={strokeBase * 0.6}
                      strokeDasharray={`${strokeBase * 1.4} ${strokeBase * 1.4}`}
                    />
                  ) : op.nominalPts.length >= 2 ? (
                    op.isClosed ? (
                      <polygon
                        key={`nom-${op.id}`}
                        points={op.nominalPts.map((p) => `${p.x},${p.y}`).join(' ')}
                        fill="none"
                        stroke="#9CA3AF"
                        strokeWidth={strokeBase * 0.6}
                        strokeDasharray={`${strokeBase * 1.4} ${strokeBase * 1.4}`}
                      />
                    ) : (
                      <polyline
                        key={`nom-${op.id}`}
                        points={op.nominalPts.map((p) => `${p.x},${p.y}`).join(' ')}
                        fill="none"
                        stroke="#9CA3AF"
                        strokeWidth={strokeBase * 0.6}
                        strokeDasharray={`${strokeBase * 1.4} ${strokeBase * 1.4}`}
                      />
                    )
                  ) : null,
                )}

              {/* Ghost Full-Preview Layer (upcoming toolpaths in subtle ink) */}
              {steps.map((st) => {
                if (st.seg.kind === 'rapid' && !showRapids) return null;
                const d = segmentToSvgPath(st.seg, 1);
                if (!d) return null;
                const strokeCol =
                  st.seg.kind === 'rapid'
                    ? '#94A3B8'
                    : st.seg.kind === 'lead_in' || st.seg.kind === 'lead_out' || st.seg.kind === 'overcut'
                      ? '#D97706'
                      : layerColor(st.layer);
                return (
                  <path
                    key={`ghost-${st.index}`}
                    d={d}
                    fill="none"
                    stroke={strokeCol}
                    strokeWidth={st.seg.kind === 'rapid' ? strokeBase * 0.55 : strokeBase * 0.9}
                    strokeDasharray={
                      st.seg.kind === 'rapid'
                        ? `${strokeBase * 2} ${strokeBase * 1.6}`
                        : st.seg.kind === 'lead_in' || st.seg.kind === 'lead_out'
                          ? `${strokeBase * 1.1} ${strokeBase * 0.9}`
                          : undefined
                    }
                    opacity={0.2}
                  />
                );
              })}

              {/* Executed / Progressively Interpolated Segments */}
              {steps.map((st) => {
                if (st.seg.kind === 'rapid' && !showRapids) return null;
                if (currentTimeS <= st.cumStartS) return null;

                const span = Math.max(1e-5, st.cumEndS - st.cumStartS);
                const frac = currentTimeS >= st.cumEndS ? 1 : (currentTimeS - st.cumStartS) / span;
                const d = segmentToSvgPath(st.seg, frac);
                if (!d) return null;

                const strokeCol =
                  st.seg.kind === 'rapid'
                    ? '#64748B'
                    : st.seg.kind === 'lead_in' || st.seg.kind === 'lead_out' || st.seg.kind === 'overcut'
                      ? '#D97706'
                      : layerColor(st.layer);

                return (
                  <path
                    key={`exec-${st.index}`}
                    d={d}
                    fill="none"
                    stroke={strokeCol}
                    strokeWidth={st.seg.kind === 'rapid' ? strokeBase * 0.7 : strokeBase * 1.25}
                    strokeDasharray={
                      st.seg.kind === 'rapid'
                        ? `${strokeBase * 2} ${strokeBase * 1.5}`
                        : st.seg.kind === 'lead_in' || st.seg.kind === 'lead_out'
                          ? `${strokeBase * 1.2} ${strokeBase * 0.8}`
                          : undefined
                    }
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    opacity={st.seg.kind === 'rapid' ? 0.88 : 1}
                  />
                );
              })}

              {/* Pierce Markers & Cut Sequence Numbers */}
              {plan.operations.map((op) => {
                const isOpActive = head?.opSeq === op.seq;
                return (
                  <g key={`pierce-${op.id}`}>
                    <circle
                      cx={op.piercePt.x}
                      cy={op.piercePt.y}
                      r={strokeBase * (isOpActive ? 1.85 : 1.35)}
                      fill={isOpActive ? '#EA580C' : '#F59E0B'}
                      stroke="#FFFFFF"
                      strokeWidth={strokeBase * 0.4}
                    />
                    {showSeqLabels && (
                      <text
                        x={op.piercePt.x + strokeBase * 1.9}
                        y={op.piercePt.y - strokeBase * 1.2}
                        fontSize={strokeBase * 3.8}
                        fontFamily="monospace"
                        fontWeight="bold"
                        fill="#111827"
                      >
                        {op.seq}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Active Cutting Head Position + Direction Arrowhead */}
              {head && (
                <g transform={`translate(${head.x}, ${head.y})`}>
                  <circle
                    cx={0}
                    cy={0}
                    r={strokeBase * 2.7}
                    fill={
                      head.activeKind === 'rapid'
                        ? 'rgba(100,116,139,0.18)'
                        : head.activeKind === 'lead_in' || head.activeKind === 'lead_out'
                          ? 'rgba(217,119,6,0.22)'
                          : 'rgba(239,68,68,0.22)'
                    }
                    stroke={headColor}
                    strokeWidth={strokeBase * 0.75}
                  />
                  <g transform={`rotate(${head.dirDeg})`}>
                    <polygon
                      points={`${strokeBase * 2.2},0 ${-strokeBase * 1.1},${-strokeBase * 1.05} ${-strokeBase * 0.5},0 ${-strokeBase * 1.1},${strokeBase * 1.05}`}
                      fill={headColor}
                      stroke="#FFFFFF"
                      strokeWidth={strokeBase * 0.25}
                    />
                  </g>
                </g>
              )}
            </svg>
          </div>
        </div>

        {/* Right Side Checks & Clickable Cut Sequence Summary */}
        <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col gap-3">
          <div>
            <div className="text-[11px] font-mono font-semibold text-[#111827] dark:text-[#F3F4F6] mb-1.5">
              PRE-FLIGHT CAM CHECKS
            </div>
            <div className="flex flex-col gap-1.5 max-h-[200px] overflow-auto">
              {plan.checks.map((chk) => (
                <div
                  key={chk.id}
                  data-testid={`vf-cam-check-${chk.category}`}
                  className={`p-2 rounded-lg border text-[11px] ${
                    chk.severity === 'pass'
                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900'
                      : chk.severity === 'warning'
                        ? 'bg-amber-50/70 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900'
                        : 'bg-red-50/70 dark:bg-red-950/30 border-red-200 dark:border-red-900'
                  }`}
                >
                  <div className="font-semibold text-[#111827] dark:text-[#F3F4F6]">{chk.title}</div>
                  <div className="text-[#4B5563] dark:text-[#9CA3AF] mt-0.5">{chk.detail}</div>
                </div>
              ))}
            </div>
          </div>

          <div className="border-t border-[#E5E7EB] dark:border-[#232C3B] pt-2.5">
            <div className="text-[11px] font-mono font-semibold text-[#111827] dark:text-[#F3F4F6] mb-1.5 flex items-center justify-between">
              <span>CUT SEQUENCE ({plan.operations.length})</span>
              <span className="text-[10px] font-normal text-[#6B7280] dark:text-[#9CA3AF]">
                Click to inspect
              </span>
            </div>
            <div
              data-testid="vf-cut-sequence-list"
              className="flex flex-col gap-1 max-h-[190px] overflow-auto font-mono text-[10.5px]"
            >
              {plan.operations.map((op) => {
                const isActive = head?.opSeq === op.seq;
                return (
                  <button
                    key={op.id}
                    type="button"
                    onClick={() => jumpToOperation(op.seq)}
                    className={`w-full flex items-center justify-between px-2 py-1 rounded text-left cursor-pointer border transition-colors ${
                      isActive
                        ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                        : 'bg-[#F7F7F8] dark:bg-[#1B2230] border-transparent text-[#111827] dark:text-[#F3F4F6] hover:border-[#D1D5DB] dark:hover:border-[#374151]'
                    }`}
                  >
                    <span className="truncate">
                      #{op.seq} · {op.operationType === 'score' ? 'Score' : op.operationType === 'cut_inner' ? 'Inner' : 'Outer'}
                      {op.tabsApplied > 0 ? ` (${op.tabsApplied}T)` : ''}
                    </span>
                    <span
                      className={`tabular-nums ${
                        isActive ? 'opacity-80' : 'text-[#6B7280] dark:text-[#9CA3AF]'
                      }`}
                    >
                      {op.cutLengthMm.toFixed(1)}mm
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowGcodeDrawer((v) => !v)}
            className="w-full h-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] cursor-pointer"
          >
            {showGcodeDrawer ? 'Hide G-Code Preview' : 'Inspect G-Code (.nc)'}
          </button>

          {showGcodeDrawer && (
            <pre
              data-testid="vf-gcode-preview"
              className="max-h-[160px] overflow-auto p-2 rounded-md bg-[#0B0F17] text-[#E5E7EB] font-mono text-[10px] leading-relaxed"
            >
              {plan.gcode}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
}
