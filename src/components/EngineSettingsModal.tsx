import { CheckCircle2, ChevronDown, ChevronRight, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { updateEngineSettings } from '../api';
import { EngineRuntimeSettings, SymmetryMode, VectorEngineSettings } from '../types';

interface EngineSettingsModalProps {
  open: boolean;
  runtimeSettings: EngineRuntimeSettings | null;
  vectorSettings: VectorEngineSettings;
  onClose: () => void;
  onUpdatedRuntimeSettings: (next: EngineRuntimeSettings) => void;
  onChangeVectorSettings: (next: VectorEngineSettings) => void;
}

const PRESET_SPECS: Record<'laser' | 'plasma' | 'router', { kerf: number; bridge: number; hole: number; label: string }> = {
  laser: { kerf: 0.2, bridge: 1.0, hole: 0.8, label: 'Laser' },
  plasma: { kerf: 1.5, bridge: 2.5, hole: 3.0, label: 'Plasma' },
  router: { kerf: 3.175, bridge: 3.2, hole: 3.2, label: 'Router' },
};

export function EngineSettingsModal({
  open,
  vectorSettings,
  onClose,
  onUpdatedRuntimeSettings,
  onChangeVectorSettings,
}: EngineSettingsModalProps) {
  const [saving, setSaving] = useState(false);
  const [savedToast, setSavedToast] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);

  useEffect(() => {
    if (open) {
      setSavedToast(null);
    }
  }, [open]);

  if (!open) return null;

  const handleSave = async () => {
    setSaving(true);
    setSavedToast(null);
    try {
      const presetToPersist =
        vectorSettings.cnc_preset === 'custom' ? 'laser' : vectorSettings.cnc_preset;
      const updated = await updateEngineSettings({
        default_cnc_preset: presetToPersist,
      });
      onUpdatedRuntimeSettings(updated);
      setSavedToast('Settings saved.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="engine-settings-title"
    >
      <div className="w-full max-w-lg bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl shadow-2xl overflow-hidden text-[#111827] dark:text-[#F3F4F6]">
        <div className="px-5 py-4 bg-[#F7F7F8] dark:bg-[#0D121B] border-b border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between">
          <div>
            <div className="text-[10.5px] font-mono uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
              CNC &amp; VECTORFORGE DEFAULTS
            </div>
            <h2 id="engine-settings-title" className="text-[15px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              Engine &amp; CAM Settings
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="w-8 h-8 rounded-full bg-white dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] flex items-center justify-center text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[75vh] overflow-y-auto">
          {/* 1. CNC Process Preset */}
          <div className="space-y-2.5">
            <div className="text-[12.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              CNC Machine Process
            </div>
            <div className="grid grid-cols-4 gap-2">
              {(['laser', 'plasma', 'router', 'custom'] as const).map((preset) => {
                const active = vectorSettings.cnc_preset === preset;
                const label = preset === 'custom' ? 'Custom' : PRESET_SPECS[preset].label;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => {
                      if (preset === 'custom') {
                        onChangeVectorSettings({ ...vectorSettings, cnc_preset: 'custom' });
                        return;
                      }
                      const spec = PRESET_SPECS[preset];
                      onChangeVectorSettings({
                        ...vectorSettings,
                        cnc_preset: preset,
                        kerf_mm: spec.kerf,
                        min_bridge_mm: spec.bridge,
                        min_hole_mm: spec.hole,
                      });
                    }}
                    className={`h-9 rounded-md border text-[12px] font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] border-[#111827] dark:border-[#F3F4F6]'
                        : 'bg-white dark:bg-[#1B2230] text-[#374151] dark:text-[#D1D5DB] border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>

            {vectorSettings.cnc_preset === 'custom' ? (
              <div className="grid grid-cols-3 gap-2.5 pt-1">
                <div>
                  <label className="block text-[10.5px] font-mono text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                    KERF (mm)
                  </label>
                  <input
                    type="number"
                    step="0.05"
                    min="0.05"
                    value={vectorSettings.kerf_mm}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v > 0) {
                        onChangeVectorSettings({ ...vectorSettings, cnc_preset: 'custom', kerf_mm: v });
                      }
                    }}
                    className="w-full h-8.5 px-2.5 rounded bg-white dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                  />
                </div>
                <div>
                  <label className="block text-[10.5px] font-mono text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                    MIN BRIDGE (mm)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.2"
                    value={vectorSettings.min_bridge_mm}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v > 0) {
                        onChangeVectorSettings({ ...vectorSettings, cnc_preset: 'custom', min_bridge_mm: v });
                      }
                    }}
                    className="w-full h-8.5 px-2.5 rounded bg-white dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                  />
                </div>
                <div>
                  <label className="block text-[10.5px] font-mono text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                    MIN HOLE Ø (mm)
                  </label>
                  <input
                    type="number"
                    step="0.1"
                    min="0.2"
                    value={vectorSettings.min_hole_mm}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      if (Number.isFinite(v) && v > 0) {
                        onChangeVectorSettings({ ...vectorSettings, cnc_preset: 'custom', min_hole_mm: v });
                      }
                    }}
                    className="w-full h-8.5 px-2.5 rounded bg-white dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] font-mono text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                  />
                </div>
              </div>
            ) : (
              <div className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF]">
                Active limits: {vectorSettings.kerf_mm} mm kerf · {vectorSettings.min_bridge_mm} mm min bridge ·{' '}
                {vectorSettings.min_hole_mm} mm min hole
              </div>
            )}
          </div>

          {/* 2. Tracing Mode */}
          <div className="space-y-2 pt-3 border-t border-[#E5E7EB] dark:border-[#232C3B]">
            <label htmlFor="vector-mode-select" className="block text-[12.5px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              SVG / DXF Tracing Mode
            </label>
            <select
              id="vector-mode-select"
              value={vectorSettings.mode}
              onChange={(e) =>
                onChangeVectorSettings({
                  ...vectorSettings,
                  mode: e.target.value as VectorEngineSettings['mode'],
                })
              }
              className="w-full h-9 px-2.5 rounded-md bg-white dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] text-[12.5px] text-[#111827] dark:text-[#F3F4F6]"
            >
              <option value="cad_centerline">CAD Centerline (Recommended for Orthographic Sheets)</option>
              <option value="polygonal_fretwork">Polygonal Fretwork (Outer &amp; Pocket Cutouts)</option>
              <option value="auto">Auto (Engine Classifier)</option>
              <option value="organic_curve">Organic Curve (G1 Smooth Splines)</option>
              <option value="contour_logo">Graphic / Illustration Fill (Compound)</option>
            </select>
          </div>

          {/* 3. Collapsible Advanced Engine Options */}
          <div className="pt-3 border-t border-[#E5E7EB] dark:border-[#232C3B]">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              aria-expanded={showAdvanced}
              className="w-full flex items-center justify-between text-left text-[12px] font-medium text-[#374151] dark:text-[#D1D5DB] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <span>Advanced Vector &amp; Typography Options</span>
              {showAdvanced ? (
                <ChevronDown className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF]" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[#6B7280] dark:text-[#9CA3AF]" />
              )}
            </button>

            {showAdvanced && (
              <div className="mt-3 space-y-3">
                <div>
                  <label className="block text-[11px] font-medium text-[#4B5563] dark:text-[#9CA3AF] mb-1">
                    Symmetry Enforcement
                  </label>
                  <select
                    value={vectorSettings.symmetry_mode}
                    onChange={(e) =>
                      onChangeVectorSettings({
                        ...vectorSettings,
                        symmetry_mode: e.target.value as SymmetryMode,
                      })
                    }
                    className="w-full h-8.5 px-2.5 rounded bg-white dark:bg-[#0D121B] border border-[#D1D5DB] dark:border-[#2A3342] text-[12px] text-[#111827] dark:text-[#F3F4F6]"
                  >
                    <option value="none">None (Preserve As-Drawn)</option>
                    <option value="mirror_x">Mirror X (Left-Right Symmetric)</option>
                    <option value="mirror_y">Mirror Y (Top-Bottom Symmetric)</option>
                    <option value="quad_mirror">Quad Mirror (4-Way Symmetric)</option>
                  </select>
                </div>

                <label className="flex items-center gap-2.5 text-[12px] text-[#374151] dark:text-[#D1D5DB] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={vectorSettings.hollow_stroke_detection}
                    onChange={(e) =>
                      onChangeVectorSettings({
                        ...vectorSettings,
                        hollow_stroke_detection: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#60A5FA]"
                  />
                  <span>
                    <strong className="text-[#111827] dark:text-[#F3F4F6]">Hollow / Outlined Text Collapse</strong> — Collapse
                    double-walled typography strokes to single medial paths
                  </span>
                </label>

                <label className="flex items-center gap-2.5 text-[12px] text-[#374151] dark:text-[#D1D5DB] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={vectorSettings.angle_snap}
                    onChange={(e) =>
                      onChangeVectorSettings({
                        ...vectorSettings,
                        angle_snap: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#60A5FA]"
                  />
                  <span>
                    <strong className="text-[#111827] dark:text-[#F3F4F6]">CAD Angle Snap (±1.5°)</strong> — Lock near-orthogonal
                    and 45° chamfer segments cleanly
                  </span>
                </label>

                <label className="flex items-center gap-2.5 text-[12px] text-[#374151] dark:text-[#D1D5DB] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={vectorSettings.snap_hole_diameters}
                    onChange={(e) =>
                      onChangeVectorSettings({
                        ...vectorSettings,
                        snap_hole_diameters: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#60A5FA]"
                  />
                  <span>
                    <strong className="text-[#111827] dark:text-[#F3F4F6]">Snap Standard Metric Holes</strong> — Round bores to
                    standard metric drill diameters
                  </span>
                </label>

                <label className="flex items-center gap-2.5 text-[12px] text-[#374151] dark:text-[#D1D5DB] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={vectorSettings.include_annotations_in_vector}
                    onChange={(e) =>
                      onChangeVectorSettings({
                        ...vectorSettings,
                        include_annotations_in_vector: e.target.checked,
                      })
                    }
                    className="accent-[#111827] dark:accent-[#60A5FA]"
                  />
                  <span>
                    <strong className="text-[#111827] dark:text-[#F3F4F6]">Include Dimension Callouts in SVG/DXF</strong>
                  </span>
                </label>
              </div>
            )}
          </div>

          {savedToast && (
            <div className="inline-flex items-center gap-1.5 text-[12px] text-emerald-800 dark:text-emerald-400">
              <CheckCircle2 className="w-4 h-4" />
              <span>{savedToast}</span>
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 bg-[#F7F7F8] dark:bg-[#0D121B] border-t border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-8.5 px-4 rounded-full bg-white dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[12.5px] font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            Close
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={handleSave}
            className="h-8.5 px-4 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[12.5px] font-medium hover:bg-[#1F2937] dark:hover:bg-[#E5E7EB] disabled:opacity-50 cursor-pointer"
          >
            {saving ? 'Applying...' : 'Apply Settings'}
          </button>
        </div>
      </div>
    </div>
  );
}
