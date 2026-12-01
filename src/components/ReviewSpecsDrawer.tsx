import { ChevronDown, ChevronRight, Lock, Play, Trash2, Unlock, X } from 'lucide-react';
import { useState } from 'react';
import {
  AnalyzeResponse,
  NominalDimensions,
  TitleBlockData,
  UnitsType,
} from '../types';

interface ReviewSpecsDrawerProps {
  open: boolean;
  analysis: AnalyzeResponse;
  partName: string;
  units: UnitsType;
  titleBlock: TitleBlockData;
  dimensions: NominalDimensions;
  manufacturingNotes: string[];
  questionAnswers: Record<string, string>;
  isGenerating: boolean;
  onClose: () => void;
  onChangePartName: (name: string) => void;
  onChangeUnits: (units: UnitsType) => void;
  onChangeTitleBlock: (patch: Partial<TitleBlockData>) => void;
  onChangeDimensions: (patch: Partial<NominalDimensions>) => void;
  onChangeNotes: (notes: string[]) => void;
  onAnswerQuestion: (qId: string, targetField: string, value: string) => void;
  onGeneratePackage: () => void;
}

const STANDARD_MATERIALS = [
  '6061-T6 Aluminum',
  '5052-H32 Aluminum',
  '304 Stainless Steel',
  '1018 Mild Steel',
  '360 Brass',
  'Delrin / Acetal (POM)',
];

const STANDARD_FINISHES = [
  'As Machined / Deburred',
  'Clear Anodized Type II',
  'Black Anodized',
  'Bead Blasted',
  'Powder Coated Matte Black',
];

const QUICK_THICKNESS_MM = [3.0, 5.0, 6.0, 10.0, 12.0];

export function ReviewSpecsDrawer({
  open,
  analysis,
  partName,
  units,
  titleBlock,
  dimensions,
  manufacturingNotes,
  isGenerating,
  onClose,
  onChangePartName,
  onChangeUnits,
  onChangeTitleBlock,
  onChangeDimensions,
  onChangeNotes,
  onGeneratePackage,
}: ReviewSpecsDrawerProps) {
  const [lockAspect, setLockAspect] = useState(true);
  const [showOptionalDetails, setShowOptionalDetails] = useState(false);

  if (!open) return null;

  const ratio = Math.max(0.08, analysis.geometry_profile.aspect_ratio || 1);
  const holeFeature = analysis.detected_features.find((f) => f.kind === 'hole');
  const slotFeature = analysis.detected_features.find((f) => f.kind === 'slot');
  const pocketFeature = analysis.detected_features.find((f) => f.kind === 'pocket');

  const summaryBits: string[] = ['1 Outer Profile'];
  if (holeFeature) summaryBits.push(`${holeFeature.quantity} Hole${holeFeature.quantity > 1 ? 's' : ''}`);
  if (slotFeature) summaryBits.push(`${slotFeature.quantity} Slot${slotFeature.quantity > 1 ? 's' : ''}`);
  if (pocketFeature) summaryBits.push(`${pocketFeature.quantity} Cutout${pocketFeature.quantity > 1 ? 's' : ''}`);

  return (
    <div
      className="fixed inset-0 z-40 flex justify-end bg-black/20 backdrop-blur-[1px]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="review-drawer-title"
    >
      <div className="w-full max-w-[440px] h-full bg-[#FFFFFF] dark:bg-[#121824] border-l border-[#E5E7EB] dark:border-[#232C3B] shadow-2xl flex flex-col">
        {/* Drawer Header */}
        <div className="px-5 py-4 border-b border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between bg-[#F7F7F8] dark:bg-[#0D121B]">
          <div>
            <div className="text-[11px] font-mono uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
              Part Dimensions &amp; Setup
            </div>
            <h2 id="review-drawer-title" className="text-[15px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              Set Size &amp; Thickness
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close review drawer"
            className="w-8 h-8 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] flex items-center justify-center text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5">
          {/* Compact Reference Preview + Part Name */}
          <div className="flex items-center gap-3.5 p-3 rounded-lg bg-[#F7F7F8] dark:bg-[#18202E] border border-[#E5E7EB] dark:border-[#232C3B]">
            <div className="w-20 h-16 rounded bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-1 flex items-center justify-center shrink-0">
              <img
                src={analysis.reference_image_url}
                alt={partName}
                className="max-h-full max-w-full object-contain"
              />
            </div>
            <div className="flex-1 min-w-0">
              <label htmlFor="quick-part-name" className="sr-only">
                Part Name
              </label>
              <input
                id="quick-part-name"
                type="text"
                value={partName}
                onChange={(e) => {
                  onChangePartName(e.target.value);
                  onChangeTitleBlock({ title: e.target.value.toUpperCase() });
                }}
                className="w-full h-8 px-2.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#D1D5DB] dark:border-[#2A3342] text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6] focus:border-[#111827] dark:focus:border-[#9CA3AF] outline-none"
              />
              <div className="mt-1.5 font-mono text-[10.5px] text-[#4B5563] dark:text-[#9CA3AF] truncate">
                Detected: {summaryBits.join(' · ')}
              </div>
            </div>
          </div>

          {/* Essential Scale & Thickness Controls */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <span className="text-[12.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                Target Dimensions
              </span>
              <div className="inline-flex items-center rounded-full bg-[#F7F7F8] dark:bg-[#18202E] border border-[#E5E7EB] dark:border-[#232C3B] p-0.5">
                {(['mm', 'in'] as const).map((u) => (
                  <button
                    key={u}
                    type="button"
                    onClick={() => {
                      onChangeUnits(u);
                      onChangeTitleBlock({
                        units: u,
                        thickness: `${dimensions.thickness.toFixed(1)} ${u}`,
                      });
                    }}
                    className={`px-2.5 py-0.5 rounded-full font-mono text-[11px] font-medium transition-colors cursor-pointer ${
                      units === u ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]' : 'text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6]'
                    }`}
                  >
                    {u}
                  </button>
                ))}
              </div>
            </div>

            {/* Height + Aspect Lock + Width */}
            <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
              <div>
                <label
                  htmlFor="input-part-height"
                  className="block text-[11px] font-mono font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1"
                >
                  HEIGHT ({units})
                </label>
                <input
                  id="input-part-height"
                  type="number"
                  step="0.5"
                  min="1"
                  value={dimensions.overall_height}
                  onChange={(e) => {
                    const h = parseFloat(e.target.value);
                    if (Number.isFinite(h) && h > 0) {
                      const nextW = lockAspect
                        ? Math.round(h * ratio * 10) / 10
                        : dimensions.overall_width;
                      const holePatch =
                        lockAspect && dimensions.primary_hole_diameter && dimensions.overall_height > 0
                          ? {
                              primary_hole_diameter:
                                Math.round(
                                  dimensions.primary_hole_diameter *
                                    (h / dimensions.overall_height) *
                                    10,
                                ) / 10,
                            }
                          : {};
                      onChangeDimensions({
                        overall_height: h,
                        ...(lockAspect ? { overall_width: nextW } : {}),
                        ...holePatch,
                        dimensions_confirmed_by_user: true,
                      });
                    }
                  }}
                  className="w-full h-9 px-2.5 rounded-md bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6] focus:border-[#111827] dark:focus:border-[#9CA3AF] outline-none"
                />
              </div>

              <button
                type="button"
                onClick={() => setLockAspect((v) => !v)}
                aria-label={lockAspect ? 'Unlock aspect ratio' : 'Lock aspect ratio'}
                title={lockAspect ? 'Aspect ratio locked to reference' : 'Aspect ratio unlocked'}
                className={`h-9 w-9 rounded-md border flex items-center justify-center transition-colors cursor-pointer ${
                  lockAspect
                    ? 'bg-[#F7F7F8] dark:bg-[#1B2230] border-[#D1D5DB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6]'
                    : 'bg-[#FFFFFF] dark:bg-[#121824] border-[#E5E7EB] dark:border-[#232C3B] text-[#9CA3AF]'
                }`}
              >
                {lockAspect ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
              </button>

              <div>
                <label
                  htmlFor="input-part-width"
                  className="block text-[11px] font-mono font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1"
                >
                  WIDTH ({units})
                </label>
                <input
                  id="input-part-width"
                  type="number"
                  step="0.5"
                  min="1"
                  value={dimensions.overall_width}
                  onChange={(e) => {
                    const w = parseFloat(e.target.value);
                    if (Number.isFinite(w) && w > 0) {
                      const nextH = lockAspect
                        ? Math.round((w / ratio) * 10) / 10
                        : dimensions.overall_height;
                      const holePatch =
                        lockAspect && dimensions.primary_hole_diameter && dimensions.overall_width > 0
                          ? {
                              primary_hole_diameter:
                                Math.round(
                                  dimensions.primary_hole_diameter *
                                    (w / dimensions.overall_width) *
                                    10,
                                ) / 10,
                            }
                          : {};
                      onChangeDimensions({
                        overall_width: w,
                        ...(lockAspect ? { overall_height: nextH } : {}),
                        ...holePatch,
                        dimensions_confirmed_by_user: true,
                      });
                    }
                  }}
                  className="w-full h-9 px-2.5 rounded-md bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6] focus:border-[#111827] dark:focus:border-[#9CA3AF] outline-none"
                />
              </div>
            </div>

            {/* Thickness (if needed for Top & Left Side Views) */}
            <div className="p-3.5 rounded-lg bg-[#F7F7F8] dark:bg-[#18202E] border border-[#E5E7EB] dark:border-[#232C3B] space-y-2.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="input-part-thickness"
                  className="text-[11px] font-mono font-medium text-[#111827] dark:text-[#F3F4F6]"
                >
                  THICKNESS ({units})
                </label>
                <span className="text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                  Optional · sets Top &amp; Side view depth
                </span>
              </div>

              <input
                id="input-part-thickness"
                type="number"
                step="0.5"
                min="0.2"
                value={dimensions.thickness}
                onChange={(e) => {
                  const t = parseFloat(e.target.value);
                  if (Number.isFinite(t) && t > 0) {
                    onChangeDimensions({ thickness: t, dimensions_confirmed_by_user: true });
                    onChangeTitleBlock({ thickness: `${t.toFixed(1)} ${units}` });
                  }
                }}
                className="w-full h-9 px-2.5 rounded-md bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[13px] font-semibold text-[#111827] dark:text-[#F3F4F6] focus:border-[#111827] dark:focus:border-[#9CA3AF] outline-none"
              />

              {units === 'mm' && (
                <div className="flex flex-wrap gap-1.5">
                  {QUICK_THICKNESS_MM.map((preset) => {
                    const active = Math.abs(dimensions.thickness - preset) < 0.05;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          onChangeDimensions({
                            thickness: preset,
                            dimensions_confirmed_by_user: true,
                          });
                          onChangeTitleBlock({ thickness: `${preset.toFixed(1)} ${units}` });
                        }}
                        className={`px-2.5 py-1 rounded font-mono text-[11px] border transition-colors cursor-pointer ${
                          active
                            ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                            : 'bg-[#FFFFFF] dark:bg-[#1B2230] text-[#374151] dark:text-[#D1D5DB] border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B]'
                        }`}
                      >
                        {preset} mm
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Collapsible Optional Title Block & Machinist Notes */}
          <div className="border-t border-[#E5E7EB] dark:border-[#232C3B] pt-3">
            <button
              type="button"
              onClick={() => setShowOptionalDetails((v) => !v)}
              aria-expanded={showOptionalDetails}
              className="w-full flex items-center justify-between py-1 text-left text-[12px] font-medium text-[#374151] dark:text-[#D1D5DB] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <span>Optional Drawing Details (Material, DWG No, Notes)</span>
              {showOptionalDetails ? (
                <ChevronDown className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF]" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF]" />
              )}
            </button>

            {showOptionalDetails && (
              <div className="mt-3 space-y-3">
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                      Material
                    </label>
                    <input
                      list="cnc-materials-list"
                      value={titleBlock.material}
                      onChange={(e) => onChangeTitleBlock({ material: e.target.value })}
                      className="w-full h-8.5 px-2.5 rounded bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                    />
                    <datalist id="cnc-materials-list">
                      {STANDARD_MATERIALS.map((m) => (
                        <option key={m} value={m} />
                      ))}
                    </datalist>
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                      Surface Finish
                    </label>
                    <input
                      list="cnc-finishes-list"
                      value={titleBlock.finish}
                      onChange={(e) => onChangeTitleBlock({ finish: e.target.value })}
                      className="w-full h-8.5 px-2.5 rounded bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                    />
                    <datalist id="cnc-finishes-list">
                      {STANDARD_FINISHES.map((f) => (
                        <option key={f} value={f} />
                      ))}
                    </datalist>
                  </div>
                </div>

                <div className="grid grid-cols-[120px_1fr] gap-2.5">
                  <div>
                    <label className="block text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                      DWG NO
                    </label>
                    <input
                      type="text"
                      value={titleBlock.drawing_number}
                      onChange={(e) => onChangeTitleBlock({ drawing_number: e.target.value })}
                      className="w-full h-8.5 px-2.5 rounded bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                      Tolerances
                    </label>
                    <input
                      type="text"
                      value={titleBlock.tolerances}
                      onChange={(e) => onChangeTitleBlock({ tolerances: e.target.value })}
                      className="w-full h-8.5 px-2.5 rounded bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF]">
                      Manufacturing Notes
                    </label>
                    {manufacturingNotes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => onChangeNotes([])}
                        className="inline-flex items-center gap-1 text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
                      >
                        <Trash2 className="w-3 h-3" />
                        <span>Clear</span>
                      </button>
                    )}
                  </div>
                  <textarea
                    rows={3}
                    value={manufacturingNotes.join('\n')}
                    onChange={(e) =>
                      onChangeNotes(
                        e.target.value
                          .split('\n')
                          .map((s) => s.trim())
                          .filter(Boolean),
                      )
                    }
                    className="w-full p-2.5 rounded bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[11.5px] text-[#111827] dark:text-[#F3F4F6]"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Footer CTA */}
        <div className="p-4 border-t border-[#E5E7EB] dark:border-[#232C3B] bg-[#F7F7F8] dark:bg-[#0D121B] flex items-center justify-between gap-3">
          <span className="font-mono text-[11px] text-[#6B7280] dark:text-[#9CA3AF] truncate">
            3rd-Angle Ortho · SVG · DXF · PDF
          </span>

          <button
            type="button"
            disabled={isGenerating}
            onClick={onGeneratePackage}
            className="inline-flex items-center gap-2 h-9 px-5 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[13px] font-medium hover:bg-[#1F2937] dark:hover:bg-[#E5E7EB] disabled:opacity-50 transition-colors cursor-pointer shrink-0"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>{isGenerating ? 'Generating...' : 'Generate Package'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
