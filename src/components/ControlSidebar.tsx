import React, { useRef } from 'react';
import { AlertTriangle, CheckCircle2, ImagePlus, Upload, X } from 'lucide-react';
import { SAMPLE_FIXTURES } from '../engine/samples';
import {
  CNC_PRESETS,
  CncPresetId,
  CncVectorResult,
  EngineMode,
  SymmetryMode,
  TileRepeatConfig,
  TileSourceUnit,
} from '../engine/types';

interface ControlSidebarProps {
  collapsed: boolean;
  activeSampleId: string | null;
  uploadedFilename: string | null;
  referencePhotoName: string | null;
  targetWidthMm: number;
  mode: EngineMode;
  angleSnap: boolean;
  snapHoleDiameters: boolean;
  autoGridSnap: boolean;
  symmetryMode: SymmetryMode;
  tileRepeat: TileRepeatConfig;
  cncPreset: CncPresetId;
  kerfMm: number;
  minBridgeMm: number;
  minHoleMm: number;
  hoveredWarningId: string | null;
  selectedWarningId: string | null;
  result: CncVectorResult | null;
  onSelectSample: (sampleId: string) => void;
  onUploadFile: (file: File) => void;
  onUploadReferencePhoto: (file: File) => void;
  onClearReferencePhoto: () => void;
  onChangeTargetWidthMm: (widthMm: number) => void;
  onChangeMode: (mode: EngineMode) => void;
  onChangeAngleSnap: (enabled: boolean) => void;
  onChangeSnapHoleDiameters: (enabled: boolean) => void;
  onChangeAutoGridSnap: (enabled: boolean) => void;
  onChangeSymmetryMode: (sym: SymmetryMode) => void;
  onChangeTileRepeat: (config: TileRepeatConfig) => void;
  onChangeCncPreset: (preset: CncPresetId) => void;
  onChangeKerfMm: (kerf: number) => void;
  onChangeMinBridgeMm: (bridge: number) => void;
  onChangeMinHoleMm: (hole: number) => void;
  onHoverWarning: (id: string | null) => void;
  onSelectWarning: (id: string | null) => void;
}

const MODE_OPTIONS: Array<{ id: EngineMode; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: 'cad_centerline', label: 'Centerline' },
  { id: 'polygonal_fretwork', label: 'Polygonal' },
  { id: 'organic_curve', label: 'Organic Curve' },
  { id: 'contour_logo', label: 'Graphic Fill' },
];

const SYMMETRY_OPTIONS: Array<{ id: SymmetryMode; label: string }> = [
  { id: 'none', label: 'Off' },
  { id: 'mirror_x', label: 'X' },
  { id: 'mirror_y', label: 'Y' },
  { id: 'quad_mirror', label: 'Quad' },
];

export function ControlSidebar({
  collapsed,
  activeSampleId,
  uploadedFilename,
  referencePhotoName,
  targetWidthMm,
  mode,
  angleSnap,
  snapHoleDiameters,
  autoGridSnap,
  symmetryMode,
  tileRepeat,
  cncPreset,
  kerfMm,
  minBridgeMm,
  minHoleMm,
  hoveredWarningId,
  selectedWarningId,
  result,
  onSelectSample,
  onUploadFile,
  onUploadReferencePhoto,
  onClearReferencePhoto,
  onChangeTargetWidthMm,
  onChangeMode,
  onChangeAngleSnap,
  onChangeSnapHoleDiameters,
  onChangeAutoGridSnap,
  onChangeSymmetryMode,
  onChangeTileRepeat,
  onChangeCncPreset,
  onChangeKerfMm,
  onChangeMinBridgeMm,
  onChangeMinHoleMm,
  onHoverWarning,
  onSelectWarning,
}: ControlSidebarProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const refPhotoInputRef = useRef<HTMLInputElement>(null);

  if (collapsed) {
    return null;
  }

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadFile(file);
      e.target.value = '';
    }
  };

  const handleRefPhotoChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onUploadReferencePhoto(file);
      e.target.value = '';
    }
  };

  const handleWidthInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const parsed = Number(e.target.value);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeTargetWidthMm(Math.min(5000, Math.max(1, parsed)));
    }
  };

  const isGraphicMode = result?.resolvedMode === 'contour_logo';
  const isFretworkMode = result?.resolvedMode === 'polygonal_fretwork';
  const isOrganicMode = result?.resolvedMode === 'organic_curve';
  const resolvedLabel = isGraphicMode
    ? 'Graphic Fill'
    : isFretworkMode
      ? 'Polygonal Fretwork'
      : isOrganicMode
        ? 'Organic Curve'
        : 'CAD Centerline';

  const warnings = result?.validation.warnings ?? [];
  const selectValue = uploadedFilename ? '' : activeSampleId ?? '';

  return (
    <aside
      aria-label="CNC Reconstruction Controls"
      data-testid="control-sidebar"
      className="w-full lg:w-[260px] bg-white border-b lg:border-b-0 lg:border-r border-slate-200 p-3 flex flex-col gap-3 shrink-0 overflow-y-auto"
    >
      {/* Source & Fixture Dropdown */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-slate-900">Source</h2>
          {uploadedFilename && (
            <span className="text-[11px] text-slate-500 truncate max-w-[140px]" title={uploadedFilename}>
              {uploadedFilename}
            </span>
          )}
        </div>

        <input
          ref={fileInputRef}
          id="raster-upload"
          type="file"
          accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
          onChange={handleFileChange}
          className="hidden"
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-50 border border-slate-300 border-dashed rounded-md hover:bg-slate-100 hover:border-slate-400 transition-colors focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Upload className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
          Upload PNG / JPG / WebP
        </button>

        <div className="flex flex-col gap-1">
          <label htmlFor="sample-fixture-select" className="text-[11px] text-slate-500">
            Load Sample Fixture
          </label>
          <select
            id="sample-fixture-select"
            data-testid="sample-fixture-select"
            value={selectValue}
            onChange={(e) => {
              if (e.target.value) onSelectSample(e.target.value);
            }}
            className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            {uploadedFilename && (
              <option value="" disabled>
                Custom: {uploadedFilename}
              </option>
            )}
            {SAMPLE_FIXTURES.map((fixture) => (
              <option key={fixture.id} value={fixture.id}>
                {fixture.name}
              </option>
            ))}
          </select>
        </div>

        <input
          ref={refPhotoInputRef}
          id="reference-photo-upload"
          type="file"
          accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
          onChange={handleRefPhotoChange}
          className="hidden"
        />
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="upload-reference-btn"
            onClick={() => refPhotoInputRef.current?.click()}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2 py-1 text-[11px] font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 transition-colors truncate"
            title="Upload original raw client photo for Overlay Diff anti-drift verification"
          >
            <ImagePlus className="w-3 h-3 text-slate-500 shrink-0" aria-hidden="true" />
            <span className="truncate">
              {referencePhotoName ? `Ref: ${referencePhotoName}` : 'Reference Photo (Anti-Drift)'}
            </span>
          </button>
          {referencePhotoName && (
            <button
              type="button"
              onClick={onClearReferencePhoto}
              aria-label="Clear reference photo"
              className="p-1 text-slate-500 hover:text-slate-900 border border-slate-200 rounded-md hover:bg-slate-50"
            >
              <X className="w-3 h-3" aria-hidden="true" />
            </button>
          )}
        </div>
      </section>

      <div className="h-px bg-slate-200" />

      {/* Target Width (mm) */}
      <section className="flex items-center justify-between gap-2">
        <label htmlFor="target-width-mm" className="text-xs font-semibold text-slate-900 whitespace-nowrap">
          Target Width
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id="target-width-mm"
            type="number"
            min={1}
            max={5000}
            step={1}
            value={targetWidthMm}
            onChange={handleWidthInput}
            className="w-20 px-2 py-1 text-xs font-mono tabular-nums text-right bg-white border border-slate-200 rounded text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
          />
          <span className="text-xs font-mono text-slate-500">mm</span>
        </div>
      </section>

      <div className="h-px bg-slate-200" />

      {/* Reconstruction Mode */}
      <section className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-slate-900">Mode</h2>
          {result && (
            <span className="text-[11px] font-medium text-blue-700 truncate" data-testid="resolved-mode-label">
              {resolvedLabel}
            </span>
          )}
        </div>
        <div
          role="group"
          aria-label="Reconstruction Mode"
          className="grid grid-cols-2 gap-1"
        >
          {MODE_OPTIONS.map((opt) => {
            const active = mode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`mode-${opt.id}`}
                onClick={() => onChangeMode(opt.id)}
                className={`${opt.id === 'auto' ? 'col-span-2 ' : ''}px-2 py-1 rounded border text-[11px] font-medium transition-colors text-center truncate ${
                  active
                    ? 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {isGraphicMode && result && result.paletteColors.length > 0 && (
          <div className="pt-0.5 flex flex-wrap gap-1" data-testid="palette-swatches">
            {result.paletteColors.map((hex) => (
              <span
                key={hex}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 border border-slate-200 rounded text-[10px] font-mono text-slate-700 bg-slate-50"
              >
                <span
                  className="w-2 h-2 rounded-xs border border-slate-300/80 inline-block"
                  style={{ backgroundColor: hex }}
                  aria-hidden="true"
                />
                {hex}
              </span>
            ))}
          </div>
        )}
      </section>

      <div className="h-px bg-slate-200" />

      {/* CAD Snapping & Symmetry */}
      <section className="flex flex-col gap-2">
        <h2 className="text-xs font-semibold text-slate-900">CAD Snapping &amp; Symmetry</h2>
        <div className="flex flex-col gap-1.5 text-[11px]">
          <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={angleSnap}
              onChange={(e) => onChangeAngleSnap(e.target.checked)}
              data-testid="toggle-angle-snap"
              className="accent-blue-600 rounded"
            />
            <span>Angle snap ±1.5°</span>
          </label>
          <label className="inline-flex items-center gap-1.5 text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={snapHoleDiameters}
              onChange={(e) => onChangeSnapHoleDiameters(e.target.checked)}
              data-testid="toggle-hole-snap"
              className="accent-blue-600 rounded"
            />
            <span>Metric Ø snap</span>
          </label>
          <label className="inline-flex items-center justify-between gap-2 text-slate-700 cursor-pointer">
            <span className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={autoGridSnap}
                onChange={(e) => onChangeAutoGridSnap(e.target.checked)}
                data-testid="toggle-auto-grid-snap"
                className="accent-blue-600 rounded"
              />
              <span>Auto-Grid Snap</span>
            </span>
            {result?.autoGridDetected && (
              <span
                data-testid="auto-grid-badge"
                className="text-[10px] font-mono text-blue-700 bg-blue-50 border border-blue-200 rounded px-1 py-0"
              >
                {result.autoGridDetected.cols}×{result.autoGridDetected.rows}
              </span>
            )}
          </label>
        </div>

        <div className="grid grid-cols-4 gap-1" role="group" aria-label="Symmetry Mode">
          {SYMMETRY_OPTIONS.map((opt) => {
            const active = symmetryMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                aria-pressed={active}
                data-testid={`symmetry-${opt.id}`}
                onClick={() => onChangeSymmetryMode(opt.id)}
                className={`py-1 px-1 text-[11px] font-medium rounded border transition-colors ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        {/* Master Motif / Tile Repeat */}
        <div className="pt-1 border-t border-slate-100 flex flex-col gap-1.5">
          <label className="inline-flex items-center justify-between gap-2 text-[11px] text-slate-800 font-medium cursor-pointer">
            <span className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={tileRepeat.enabled}
                onChange={(e) => onChangeTileRepeat({ ...tileRepeat, enabled: e.target.checked })}
                data-testid="toggle-tile-repeat"
                className="accent-blue-600 rounded"
              />
              <span>Tile / Motif Repeat</span>
            </span>
            {result?.tileRepeatApplied && (
              <span className="text-[10px] font-mono text-blue-700">
                {tileRepeat.cols}×{tileRepeat.rows}
              </span>
            )}
          </label>
          {tileRepeat.enabled && (
            <div className="bg-slate-50 border border-slate-200 rounded p-2 flex flex-col gap-1.5 text-[10px]">
              <div className="grid grid-cols-2 gap-1.5">
                <label className="flex items-center justify-between gap-1 text-slate-600">
                  <span>Cols</span>
                  <input
                    type="number"
                    min={1}
                    max={12}
                    step={1}
                    value={tileRepeat.cols}
                    data-testid="tile-cols-input"
                    onChange={(e) => {
                      const v = Math.max(1, Math.min(12, Math.round(Number(e.target.value) || 1)));
                      onChangeTileRepeat({ ...tileRepeat, cols: v });
                    }}
                    className="w-12 px-1 py-0.5 font-mono tabular-nums bg-white border border-slate-200 rounded text-slate-900 text-right"
                  />
                </label>
                <label className="flex items-center justify-between gap-1 text-slate-600">
                  <span>Rows</span>
                  <input
                    type="number"
                    min={1}
                    max={12}
                    step={1}
                    value={tileRepeat.rows}
                    data-testid="tile-rows-input"
                    onChange={(e) => {
                      const v = Math.max(1, Math.min(12, Math.round(Number(e.target.value) || 1)));
                      onChangeTileRepeat({ ...tileRepeat, rows: v });
                    }}
                    className="w-12 px-1 py-0.5 font-mono tabular-nums bg-white border border-slate-200 rounded text-slate-900 text-right"
                  />
                </label>
              </div>
              <select
                value={tileRepeat.sourceUnit}
                data-testid="tile-unit-select"
                onChange={(e) =>
                  onChangeTileRepeat({
                    ...tileRepeat,
                    sourceUnit: e.target.value as TileSourceUnit,
                  })
                }
                className="w-full px-1.5 py-1 text-[11px] bg-white border border-slate-200 rounded text-slate-900"
              >
                <option value="auto_cleanest">Unit: Cleanest Auto</option>
                <option value="top_left">Unit: Top-Left</option>
                <option value="top_right">Unit: Top-Right</option>
                <option value="bottom_left">Unit: Bottom-Left</option>
                <option value="bottom_right">Unit: Bottom-Right</option>
              </select>
              <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tileRepeat.mirrorAlternate}
                  onChange={(e) =>
                    onChangeTileRepeat({ ...tileRepeat, mirrorAlternate: e.target.checked })
                  }
                  data-testid="tile-mirror-alt"
                  className="accent-blue-600 rounded"
                />
                <span>Mirror alternating units</span>
              </label>
            </div>
          )}
        </div>
      </section>

      <div className="h-px bg-slate-200" />

      {/* CNC Machine & CAM Validator */}
      <section className="flex flex-col gap-2">
        <label htmlFor="cnc-preset-select" className="text-xs font-semibold text-slate-900">
          CNC Machine &amp; CAM Validator
        </label>
        <select
          id="cnc-preset-select"
          data-testid="cnc-preset-select"
          value={cncPreset}
          onChange={(e) => onChangeCncPreset(e.target.value as CncPresetId)}
          className="w-full px-2 py-1.5 text-xs bg-white border border-slate-200 rounded-md text-slate-900 focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <option value="laser">{CNC_PRESETS.laser.label}</option>
          <option value="plasma">{CNC_PRESETS.plasma.label}</option>
          <option value="router">{CNC_PRESETS.router.label}</option>
          <option value="custom">Custom Machine Tolerances</option>
        </select>

        <div className="grid grid-cols-3 gap-1 text-[10px]">
          <label className="flex flex-col gap-0.5 text-slate-600">
            <span>Kerf</span>
            <input
              type="number"
              min={0.05}
              max={20}
              step={0.05}
              value={kerfMm}
              data-testid="input-kerf-mm"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onChangeKerfMm(v);
              }}
              className="px-1.5 py-1 font-mono tabular-nums bg-white border border-slate-200 rounded text-slate-900"
            />
          </label>
          <label className="flex flex-col gap-0.5 text-slate-600">
            <span>Bridge</span>
            <input
              type="number"
              min={0.1}
              max={50}
              step={0.1}
              value={minBridgeMm}
              data-testid="input-min-bridge-mm"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onChangeMinBridgeMm(v);
              }}
              className="px-1.5 py-1 font-mono tabular-nums bg-white border border-slate-200 rounded text-slate-900"
            />
          </label>
          <label className="flex flex-col gap-0.5 text-slate-600">
            <span>Min Ø</span>
            <input
              type="number"
              min={0.1}
              max={50}
              step={0.1}
              value={minHoleMm}
              data-testid="input-min-hole-mm"
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v > 0) onChangeMinHoleMm(v);
              }}
              className="px-1.5 py-1 font-mono tabular-nums bg-white border border-slate-200 rounded text-slate-900"
            />
          </label>
        </div>

        <div
          data-testid="cnc-warnings-panel"
          className={`rounded-md border p-2 flex flex-col gap-1.5 ${
            warnings.length === 0
              ? 'bg-emerald-50/60 border-emerald-200 text-emerald-900'
              : 'bg-amber-50/70 border-amber-200 text-amber-950'
          }`}
        >
          <div className="flex items-center justify-between text-[11px] font-semibold">
            <span className="inline-flex items-center gap-1.5">
              {warnings.length === 0 ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-hidden="true" />
              )}
              {warnings.length === 0
                ? 'CAM Check Passed (0 hazards)'
                : `${warnings.length} CAM Hazard${warnings.length > 1 ? 's' : ''}`}
            </span>
          </div>
          {warnings.length > 0 && (
            <div className="flex flex-col gap-1 max-h-40 overflow-y-auto pr-0.5">
              {warnings.map((w) => {
                const isActive = hoveredWarningId === w.id || selectedWarningId === w.id;
                return (
                  <button
                    key={w.id}
                    type="button"
                    data-testid={`warning-item-${w.id}`}
                    onMouseEnter={() => onHoverWarning(w.id)}
                    onMouseLeave={() => onHoverWarning(null)}
                    onFocus={() => onHoverWarning(w.id)}
                    onBlur={() => onHoverWarning(null)}
                    onClick={() => onSelectWarning(selectedWarningId === w.id ? null : w.id)}
                    className={`text-left px-2 py-1 rounded border text-[11px] transition-colors ${
                      isActive
                        ? 'bg-white border-red-400 shadow-xs'
                        : 'bg-white/80 border-amber-200/80 hover:bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-1 font-medium text-slate-900">
                      <span className="leading-snug">{w.title}</span>
                      <span
                        className={`font-mono text-[10px] shrink-0 pt-0.5 ${
                          w.severity === 'error' ? 'text-red-600' : 'text-amber-700'
                        }`}
                      >
                        {w.actualMm.toFixed(2)}mm
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </aside>
  );
}
