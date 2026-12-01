import {
  AlertTriangle,
  Check,
  Download,
  Eye,
  FileCode,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { KeyboardEvent, useEffect, useState } from 'react';
import { toDownloadHref, triggerTextDownload } from '../api';
import { buildPackageViewExport } from '../standalone/browserVectorEngineAdapter';
import { DualViewMode, NominalDimensions, PackageResponse, TitleBlockData } from '../types';

interface InlineEditableCellProps {
  label?: string;
  value: string;
  onChange: (nextVal: string) => void;
  mono?: boolean;
  className?: string;
  valueClassName?: string;
}

function InlineEditableCell({
  label,
  value,
  onChange,
  mono = true,
  className = '',
  valueClassName = '',
}: InlineEditableCellProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    if (!editing) {
      setDraft(value);
    }
  }, [value, editing]);

  const commit = () => {
    setEditing(false);
    const trimmed = draft.trim();
    if (trimmed && trimmed !== value) {
      onChange(trimmed);
    } else {
      setDraft(value);
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      commit();
    } else if (e.key === 'Escape') {
      setDraft(value);
      setEditing(false);
    }
  };

  if (editing) {
    return (
      <div className={`relative ${className}`}>
        {label && (
          <div className="flex items-center justify-between gap-1 text-[9px] uppercase tracking-wider text-[#6B7280] leading-none mb-1 select-none">
            <span>{label}</span>
          </div>
        )}
        <input
          autoFocus
          aria-label={label || 'Edit field'}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={handleKeyDown}
          className={`w-full bg-[#FFFFFF] border border-[#111827] rounded px-1 py-0.5 text-[#111827] outline-none ${
            mono ? 'font-mono' : ''
          } ${valueClassName || 'text-[11.5px] font-semibold'}`}
        />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => {
        setDraft(value);
        setEditing(true);
      }}
      title={`Click to edit ${label || 'field'}`}
      className={`group relative w-full text-left cursor-pointer transition-colors hover:bg-[#F7F7F8] ${className}`}
    >
      {label && (
        <div className="flex items-center justify-between gap-1 text-[9px] uppercase tracking-wider text-[#6B7280] leading-none mb-1 select-none">
          <span>{label}</span>
          <Pencil className="w-2.5 h-2.5 opacity-0 group-hover:opacity-70 transition-opacity text-[#4B5563]" />
        </div>
      )}
      <div
        className={`truncate text-[#111827] ${mono ? 'font-mono' : ''} ${
          valueClassName || 'text-[11.5px] font-semibold'
        }`}
      >
        {value || '—'}
      </div>
    </button>
  );
}

function ThirdAngleProjectionSymbol() {
  return (
    <svg width="44" height="20" viewBox="0 0 44 20" fill="none" aria-label="3rd Angle Projection Symbol">
      <line x1="2" y1="10" x2="42" y2="10" stroke="#4B5563" strokeWidth="0.8" strokeDasharray="3 1.5" />
      <line x1="11" y1="2" x2="11" y2="18" stroke="#4B5563" strokeWidth="0.8" strokeDasharray="3 1.5" />
      <circle cx="11" cy="10" r="6.5" stroke="#111827" strokeWidth="1.2" />
      <circle cx="11" cy="10" r="3.2" stroke="#111827" strokeWidth="1.2" />
      <polygon points="24,6.8 38,3.5 38,16.5 24,13.2" stroke="#111827" strokeWidth="1.2" fill="none" />
    </svg>
  );
}

function safeImageSrc(url: string, cacheBuster: string): string {
  if (!url || url.startsWith('data:') || url.startsWith('blob:')) {
    return url;
  }
  return url.includes('?') ? `${url}&v=${cacheBuster}` : `${url}?v=${cacheBuster}`;
}

interface TechnicalSheetCanvasProps {
  pkg: PackageResponse;
  titleBlock: TitleBlockData;
  dimensions: NominalDimensions;
  manufacturingNotes: string[];
  hasUnsyncedEdits: boolean;
  isRegenerating: boolean;
  dualViewMode: DualViewMode;
  onChangeDualViewMode: (next: DualViewMode) => void;
  onChangeTitleBlock: (patch: Partial<TitleBlockData>) => void;
  onChangeDimensions: (patch: Partial<NominalDimensions>) => void;
  onChangeNotes: (notes: string[]) => void;
  onRegenerateBundle: () => void;
}

export function TechnicalSheetCanvas({
  pkg,
  titleBlock,
  dimensions,
  manufacturingNotes,
  hasUnsyncedEdits,
  isRegenerating,
  dualViewMode,
  onChangeDualViewMode,
  onChangeTitleBlock,
  onChangeDimensions,
  onChangeNotes,
  onRegenerateBundle,
}: TechnicalSheetCanvasProps) {
  const [canvasView, setCanvasView] = useState<'ortho' | 'svg' | 'split'>('ortho');
  const [splitRightTarget, setSplitRightTarget] = useState<'ortho' | 'svg'>('ortho');
  const [svgColorStyle, setSvgColorStyle] = useState<'monochrome' | 'cam'>('cam');
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [refExpanded, setRefExpanded] = useState<boolean>(false);
  const [showWarnings, setShowWarnings] = useState<boolean>(false);

  const cols = ['1', '2', '3', '4', '5', '6', '7', '8'];
  const rows = ['A', 'B', 'C', 'D', 'E', 'F'];

  const handleNumericDimensionEdit = (
    field: 'overall_width' | 'overall_height' | 'thickness' | 'primary_hole_diameter',
    raw: string,
  ) => {
    const match = raw.match(/(\d+(?:\.\d+)?)/);
    if (!match) return;
    const parsed = parseFloat(match[1]);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    if (field === 'thickness') {
      onChangeDimensions({ thickness: parsed, dimensions_confirmed_by_user: true });
      onChangeTitleBlock({ thickness: `${parsed.toFixed(1)} ${titleBlock.units}` });
    } else {
      onChangeDimensions({ [field]: parsed, dimensions_confirmed_by_user: true });
    }
  };

  const cacheBuster = encodeURIComponent(pkg.package_id);
  const orthoSrc = safeImageSrc(pkg.orthographic_image_url, cacheBuster);

  const activeSvgMarkup =
    pkg.dual_view?.available && dualViewMode === 'centerline'
      ? pkg.dual_view.centerlineSvg
      : pkg.dual_view?.available && dualViewMode === 'contour'
        ? pkg.dual_view.contourSvg
        : pkg.svg_content;

  const warnings = pkg.vector_telemetry.warnings || [];

  const handleQuickDxfDownload = () => {
    const out = buildPackageViewExport({
      pkg,
      exportView:
        pkg.dual_view?.available && dualViewMode === 'centerline'
          ? 'centerline_only'
          : pkg.dual_view?.available && dualViewMode === 'contour'
            ? 'contour_only'
            : 'active',
      dualViewMode,
      ext: 'dxf',
    });
    triggerTextDownload(out.content, out.filename, out.mimeType);
  };

  return (
    <div className="flex-1 overflow-auto cad-stage-grid px-4 sm:px-6 py-5 flex flex-col items-center">
      {/* Floating Canvas Control Strip above Sheet */}
      <div className="w-full max-w-[1260px] mb-3 flex flex-wrap items-center justify-between gap-2">
        {/* View Mode Switcher */}
        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex items-center gap-1 p-1 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] shadow-2xs">
            {(
              [
                ['ortho', '3rd-Angle Sheet (B&W)'],
                ['svg', 'VectorForge SVG'],
                ['split', 'Split Compare'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setCanvasView(id)}
                className={`px-3 py-1 rounded-full text-[11.5px] font-medium transition-colors cursor-pointer ${
                  canvasView === id
                    ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                    : 'text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#1B2230]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {(canvasView === 'svg' || canvasView === 'split') && pkg.dual_view?.available && (
            <div className="inline-flex items-center gap-0.5 p-1 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B]">
              {(
                [
                  ['centerline', 'Centerline'],
                  ['contour', 'Contour'],
                ] as const
              ).map(([modeId, label]) => {
                const effectiveActive =
                  dualViewMode === modeId ||
                  (dualViewMode === 'split' && pkg.dual_view?.defaultView === modeId);
                return (
                  <button
                    key={modeId}
                    type="button"
                    onClick={() => onChangeDualViewMode(modeId)}
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-mono transition-colors cursor-pointer ${
                      effectiveActive
                        ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                        : 'text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#1B2230]'
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          )}

          {(canvasView === 'svg' || canvasView === 'split') && (
            <button
              type="button"
              onClick={() => setSvgColorStyle((s) => (s === 'cam' ? 'monochrome' : 'cam'))}
              className="px-2.5 py-1.5 rounded-full bg-[#FFFFFF] dark:bg-[#121824] text-[11px] font-mono border border-[#E5E7EB] dark:border-[#232C3B] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#1B2230] cursor-pointer"
              title="Switch between CAM Layer Colors and Monochrome Drafting Black"
            >
              {svgColorStyle === 'cam' ? 'Layers: CAM RGB' : 'Layers: Mono Ink'}
            </button>
          )}
        </div>

        {/* Right Controls: Sync Edits + CAM Check + Zoom + Artifacts */}
        <div className="flex flex-wrap items-center gap-2">
          {hasUnsyncedEdits && (
            <button
              type="button"
              onClick={onRegenerateBundle}
              disabled={isRegenerating}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[12px] font-medium hover:bg-[#1F2937] dark:hover:bg-[#E5E7EB] disabled:opacity-50 shadow-xs cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isRegenerating ? 'animate-spin' : ''}`} />
              <span>{isRegenerating ? 'Updating SVG & PDF...' : 'Update SVG + PDF Bundle'}</span>
            </button>
          )}

          {warnings.length > 0 && (
            <button
              type="button"
              onClick={() => setShowWarnings((v) => !v)}
              className="inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#FFFBEB] dark:bg-amber-950/60 border border-[#FDE68A] dark:border-amber-800 text-[11.5px] font-mono text-[#92400E] dark:text-amber-300 hover:bg-[#FEF3C7] cursor-pointer"
              title="Inspect CAM manufacturability alerts"
            >
              <ShieldAlert className="w-3.5 h-3.5" />
              <span>{warnings.length} CAM Alert{warnings.length > 1 ? 's' : ''}</span>
            </button>
          )}

          <div className="inline-flex items-center rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] px-1.5 h-8">
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoomPct((z) => Math.max(80, z - 10))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
              title="Zoom out"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomPct(100)}
              className="px-2 font-mono text-[11px] text-[#111827] dark:text-[#F3F4F6] cursor-pointer"
              title="Reset zoom to 100%"
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoomPct((z) => Math.min(130, z + 10))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
              title="Zoom in"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <button
            type="button"
            onClick={handleQuickDxfDownload}
            className="inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] text-[11.5px] font-mono text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#1B2230] cursor-pointer"
            title="Download active view as AutoCAD R2010 DXF"
          >
            <Download className="w-3 h-3" />
            <span>DXF</span>
          </button>

          <a
            href={toDownloadHref(pkg.specs_url)}
            download={`${pkg.part_slug}-specs.json`}
            className="hidden md:inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] text-[11.5px] font-mono text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#1B2230]"
            title="Download machine-readable specs.json"
          >
            <FileCode className="w-3 h-3" />
            <span>specs.json</span>
          </a>
        </div>
      </div>

      {/* Expandable CAM Warnings Strip (when warnings exist and toggled) */}
      {showWarnings && warnings.length > 0 && (
        <div className="w-full max-w-[1260px] mb-3 bg-[#FFFFFF] dark:bg-[#121824] border border-[#FDE68A] dark:border-amber-800 rounded-lg p-3 text-[12px]">
          <div className="flex items-center justify-between mb-1.5">
            <span className="font-mono text-[11px] font-semibold text-[#92400E] dark:text-amber-300 uppercase">
              CAM Manufacturability Alerts ({warnings.length})
            </span>
            <button
              type="button"
              onClick={() => setShowWarnings(false)}
              className="text-[11px] font-mono text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
            >
              Hide
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
            {warnings.slice(0, 6).map((w) => (
              <div key={w.id} className="px-2.5 py-1.5 rounded bg-[#FFFBEB] dark:bg-amber-950/50 border border-[#FDE68A]/70 dark:border-amber-800/70">
                <div className="font-semibold text-[#92400E] dark:text-amber-300 text-[11.5px]">{w.title}</div>
                <div className="text-[#78350F] dark:text-amber-200/80 text-[11px]">{w.detail}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* FRAMED A3/A4 LANDSCAPE TECHNICAL DRAWING SHEET (HERO CANVAS)          */}
      {/* ===================================================================== */}
      <div
        style={{
          width: `${Math.min(100, zoomPct)}%`,
          maxWidth: `${Math.round(1260 * (zoomPct / 100))}px`,
        }}
        className="bg-[#FFFFFF] border border-[#D1D5DB] shadow-[0_6px_24px_rgba(17,24,39,0.06)] p-2.5 sm:p-3.5 transition-all"
      >
        {/* Outer Engineering Frame w/ Coordinate Zone Markers */}
        <div className="border border-[#111827] p-1.5 relative">
          {/* Top Coordinate Numbers 1..8 */}
          <div className="grid grid-cols-8 text-center font-mono text-[9px] text-[#4B5563] pb-1 select-none">
            {cols.map((c) => (
              <span key={`top-${c}`}>{c}</span>
            ))}
          </div>

          <div className="flex">
            {/* Left Coordinate Letters A..F */}
            <div className="w-3.5 flex flex-col justify-around text-center font-mono text-[9px] text-[#4B5563] pr-1 select-none">
              {rows.map((r) => (
                <span key={`left-${r}`}>{r}</span>
              ))}
            </div>

            {/* Inner Heavy Engineering Drawing Border */}
            <div className="flex-1 border-[1.5px] border-[#111827] grid grid-cols-1 xl:grid-cols-[1fr_340px] min-h-[620px]">
              {/* ============================================================= */}
              {/* LEFT / MAIN VIEWPORT: 3RD-ANGLE ORTHOGRAPHIC VIEWS + CALLOUTS */}
              {/* ============================================================= */}
              <div className="relative flex flex-col justify-between bg-[#FFFFFF] border-b xl:border-b-0 xl:border-r border-[#111827] p-3 sm:p-4">
                {/* Top Inline Editable Nominal Dimension Strip */}
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#E5E7EB]">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] whitespace-nowrap">
                      <span className="text-[10px] font-mono text-[#6B7280] shrink-0">W</span>
                      <InlineEditableCell
                        value={`${dimensions.overall_width.toFixed(1)} ${titleBlock.units}`}
                        onChange={(v) => handleNumericDimensionEdit('overall_width', v)}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>
                    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] whitespace-nowrap">
                      <span className="text-[10px] font-mono text-[#6B7280] shrink-0">H</span>
                      <InlineEditableCell
                        value={`${dimensions.overall_height.toFixed(1)} ${titleBlock.units}`}
                        onChange={(v) => handleNumericDimensionEdit('overall_height', v)}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>
                    <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] whitespace-nowrap">
                      <span className="text-[10px] font-mono text-[#6B7280] shrink-0">THK</span>
                      <InlineEditableCell
                        value={`${dimensions.thickness.toFixed(1)} ${titleBlock.units}`}
                        onChange={(v) => handleNumericDimensionEdit('thickness', v)}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>

                    {dimensions.primary_hole_diameter != null && (
                      <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] whitespace-nowrap">
                        <span className="text-[10px] font-mono text-[#6B7280] shrink-0">HOLE Ø</span>
                        <InlineEditableCell
                          value={`${dimensions.primary_hole_diameter.toFixed(1)} ${titleBlock.units}`}
                          onChange={(v) => handleNumericDimensionEdit('primary_hole_diameter', v)}
                          valueClassName="text-[11px] font-semibold"
                        />
                      </div>
                    )}
                  </div>

                  <span className="text-[10px] font-mono text-[#6B7280]">
                    PROJ: 3RD ANGLE · TOP / LEFT SIDE / FRONT
                  </span>
                </div>

                {/* Center Orthographic / Vector SVG Canvas */}
                <div className="flex-1 flex items-center justify-center py-3 min-h-[460px]">
                  {canvasView === 'ortho' && (
                    <img
                      src={orthoSrc}
                      alt={`${titleBlock.title} 3rd-Angle Orthographic Views`}
                      className="max-h-[500px] w-auto max-w-full object-contain select-none"
                    />
                  )}

                  {canvasView === 'svg' && (
                    <div className="w-full h-full flex flex-col items-center justify-center">
                      <div
                        data-testid="vectorforge-svg-preview"
                        className={`rauf-svg-container w-full h-[460px] flex items-center justify-center p-2 ${
                          svgColorStyle === 'monochrome' ? 'rauf-svg-monochrome' : 'rauf-svg-cam'
                        }`}
                        dangerouslySetInnerHTML={{ __html: activeSvgMarkup }}
                      />
                      {svgColorStyle === 'cam' && (
                        <div className="mt-2 flex flex-wrap items-center justify-center gap-4 text-[10.5px] font-mono text-[#4B5563]">
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-0.5 bg-[#FF0000]" />
                            outer_perimeter ({pkg.vector_telemetry.outer_count})
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-0.5 bg-[#0000FF]" />
                            inner_pockets ({pkg.vector_telemetry.hole_count})
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className="w-2.5 h-0.5 bg-[#00AA00]" />
                            centerlines_score ({pkg.vector_telemetry.feature_count})
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {canvasView === 'split' && (
                    <div className="w-full grid grid-cols-1 md:grid-cols-2 gap-3 items-center">
                      <div className="border border-[#E5E7EB] rounded p-2.5 flex flex-col items-center bg-[#FFFFFF]">
                        <div className="w-full text-[10px] font-mono text-[#6B7280] mb-1.5 flex justify-between">
                          <span>INPUT · REFERENCE PHOTO</span>
                          <span>SOURCE PART</span>
                        </div>
                        <img
                          src={pkg.reference_image_url}
                          alt="Original reference part"
                          className="h-[360px] w-auto max-w-full object-contain"
                        />
                      </div>
                      <div className="border border-[#E5E7EB] rounded p-2.5 flex flex-col items-center bg-[#FFFFFF]">
                        <div className="w-full text-[10px] font-mono text-[#6B7280] mb-1.5 flex items-center justify-between gap-2">
                          <span>
                            {splitRightTarget === 'ortho'
                              ? 'OUTPUT · 3RD-ANGLE ORTHO'
                              : `OUTPUT · VECTORFORGE ${
                                  dualViewMode === 'contour'
                                    ? 'CONTOUR'
                                    : dualViewMode === 'centerline'
                                      ? 'CENTERLINE'
                                      : 'SVG'
                                }`}
                          </span>
                          <div className="inline-flex items-center gap-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] p-0.5">
                            <button
                              type="button"
                              onClick={() => setSplitRightTarget('ortho')}
                              className={`px-1.5 py-0.5 rounded text-[9.5px] cursor-pointer ${
                                splitRightTarget === 'ortho'
                                  ? 'bg-[#111827] text-white'
                                  : 'text-[#6B7280] hover:text-[#111827]'
                              }`}
                            >
                              Ortho
                            </button>
                            <button
                              type="button"
                              onClick={() => setSplitRightTarget('svg')}
                              className={`px-1.5 py-0.5 rounded text-[9.5px] cursor-pointer ${
                                splitRightTarget === 'svg'
                                  ? 'bg-[#111827] text-white'
                                  : 'text-[#6B7280] hover:text-[#111827]'
                              }`}
                            >
                              SVG
                            </button>
                          </div>
                        </div>
                        {splitRightTarget === 'ortho' ? (
                          <img
                            src={orthoSrc}
                            alt="3rd-Angle Orthographic Output"
                            className="h-[360px] w-auto max-w-full object-contain"
                          />
                        ) : (
                          <div
                            data-testid="vectorforge-svg-split-preview"
                            className={`rauf-svg-container w-full h-[360px] flex items-center justify-center ${
                              svgColorStyle === 'monochrome' ? 'rauf-svg-monochrome' : 'rauf-svg-cam'
                            }`}
                            dangerouslySetInnerHTML={{ __html: activeSvgMarkup }}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Bottom-Left Floating Reference Photo Thumbnail Badge */}
                <div className="flex items-end justify-between gap-3 pt-1">
                  {canvasView !== 'split' ? (
                    <div
                      className={`bg-[#FFFFFF] border border-[#E5E7EB] rounded-lg shadow-sm overflow-hidden transition-all ${
                        refExpanded ? 'w-56' : 'w-36'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setRefExpanded((v) => !v)}
                        className="w-full px-2 py-1 bg-[#F7F7F8] border-b border-[#E5E7EB] flex items-center justify-between text-[10px] font-mono text-[#4B5563] hover:text-[#111827] cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-1 truncate">
                          <Eye className="w-3 h-3 shrink-0" />
                          <span>Reference Photo</span>
                        </span>
                        {refExpanded ? (
                          <Minimize2 className="w-2.5 h-2.5 shrink-0" />
                        ) : (
                          <Maximize2 className="w-2.5 h-2.5 shrink-0" />
                        )}
                      </button>
                      <div className={`${refExpanded ? 'h-40' : 'h-20'} p-1.5 flex items-center justify-center bg-white`}>
                        <img
                          src={pkg.reference_image_url}
                          alt="Original uploaded reference"
                          className="max-h-full max-w-full object-contain rounded-xs"
                        />
                      </div>
                    </div>
                  ) : (
                    <div />
                  )}

                  {/* Subtle Geometry Stamp */}
                  <div className="text-right font-mono text-[10px] text-[#6B7280]">
                    <div>
                      ENGINE: <span className="text-[#111827]">{pkg.vector_telemetry.engine_name}</span>
                      {pkg.vector_telemetry.hollow_text_detected && (
                        <span className="ml-1.5 px-1.5 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] text-[#111827]">
                          HOLLOW TEXT
                        </span>
                      )}
                    </div>
                    <div>
                      MODE: {pkg.vector_telemetry.resolved_mode} · {pkg.vector_telemetry.line_count} LINES ·{' '}
                      {pkg.vector_telemetry.circle_count} CIR · {pkg.vector_telemetry.arc_count} ARCS
                    </div>
                  </div>
                </div>
              </div>

              {/* ============================================================= */}
              {/* RIGHT COLUMN: ENGINEERING NOTES + INTERACTIVE TITLE BLOCK     */}
              {/* ============================================================= */}
              <div className="flex flex-col justify-between bg-[#FFFFFF]">
                {/* Top-Right Specifications & Manufacturing Notes Block */}
                <div className="p-3.5 space-y-3 flex-1">
                  <div>
                    <div className="text-[10.5px] font-mono font-semibold uppercase tracking-wider text-[#111827] pb-1 border-b border-[#111827]">
                      Engineering Specifications
                    </div>
                    <div className="grid grid-cols-2 gap-1.5 mt-2">
                      <InlineEditableCell
                        label="Material"
                        value={titleBlock.material}
                        mono={false}
                        onChange={(material) => onChangeTitleBlock({ material })}
                        className="p-1.5 rounded border border-[#E5E7EB]"
                        valueClassName="text-[11.5px] font-medium"
                      />
                      <InlineEditableCell
                        label="Stock Thickness"
                        value={titleBlock.thickness}
                        onChange={(thickness) => {
                          onChangeTitleBlock({ thickness });
                          handleNumericDimensionEdit('thickness', thickness);
                        }}
                        className="p-1.5 rounded border border-[#E5E7EB]"
                        valueClassName="text-[11.5px] font-semibold"
                      />
                      <InlineEditableCell
                        label="Surface Finish"
                        value={titleBlock.finish}
                        mono={false}
                        onChange={(finish) => onChangeTitleBlock({ finish })}
                        className="p-1.5 rounded border border-[#E5E7EB]"
                        valueClassName="text-[11.5px] font-medium"
                      />
                      <InlineEditableCell
                        label="Tolerances"
                        value={titleBlock.tolerances}
                        onChange={(tolerances) => onChangeTitleBlock({ tolerances })}
                        className="p-1.5 rounded border border-[#E5E7EB]"
                        valueClassName="text-[11.5px] font-semibold"
                      />
                    </div>
                  </div>

                  {/* Dimensions Nominal Engineering Guardrail Callout */}
                  <div className="p-2 rounded bg-[#F7F7F8] border border-[#E5E7EB]">
                    <div className="flex items-center justify-between gap-1">
                      <span className="inline-flex items-center gap-1 text-[10px] font-mono font-semibold uppercase text-[#111827]">
                        {dimensions.dimensions_confirmed_by_user ? (
                          <Check className="w-3 h-3 text-emerald-700" />
                        ) : (
                          <AlertTriangle className="w-3 h-3 text-amber-600" />
                        )}
                        <span>DIMENSIONS NOMINAL</span>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          onChangeDimensions({
                            dimensions_confirmed_by_user: !dimensions.dimensions_confirmed_by_user,
                          })
                        }
                        className="text-[9.5px] font-mono underline text-[#4B5563] hover:text-[#111827] cursor-pointer"
                      >
                        {dimensions.dimensions_confirmed_by_user ? 'Mark unverified' : 'Mark verified'}
                      </button>
                    </div>
                    <p className="text-[10.5px] text-[#4B5563] leading-snug mt-0.5">
                      {dimensions.dimensions_confirmed_by_user
                        ? 'Nominal values reviewed by operator. Verify physical tool offsets & datums before cutting.'
                        : 'Suggested / Nominal — Verify before CNC cutting. Click any datum or title cell to edit.'}
                    </p>
                  </div>

                  {/* Shop-Floor Manufacturing Notes (Inline Editable) */}
                  <div>
                    <div className="flex items-center justify-between pb-1 border-b border-[#E5E7EB]">
                      <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[#111827]">
                        Shop Manufacturing Notes
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          onChangeNotes([
                            ...manufacturingNotes,
                            'VERIFY CRITICAL DATUM A & HOLE TOLERANCES PRIOR TO POST-PROCESSING.',
                          ])
                        }
                        className="inline-flex items-center gap-0.5 text-[10px] font-mono text-[#4B5563] hover:text-[#111827] cursor-pointer"
                      >
                        <Plus className="w-3 h-3" />
                        <span>Add</span>
                      </button>
                    </div>
                    <div className="mt-1.5 space-y-1 max-h-[145px] overflow-y-auto pr-0.5">
                      {manufacturingNotes.map((note, idx) => (
                        <div key={`note-${idx}`} className="flex items-start gap-1.5 text-[10.5px] group/note">
                          <span className="font-mono text-[#6B7280] pt-0.5 select-none">{idx + 1}.</span>
                          <InlineEditableCell
                            value={note}
                            mono={true}
                            onChange={(updated) => {
                              const next = [...manufacturingNotes];
                              next[idx] = updated;
                              onChangeNotes(next);
                            }}
                            className="flex-1 px-1 py-0.5 rounded"
                            valueClassName="text-[10.5px] font-normal whitespace-normal leading-snug"
                          />
                          <button
                            type="button"
                            aria-label={`Remove note ${idx + 1}`}
                            onClick={() => onChangeNotes(manufacturingNotes.filter((_, i) => i !== idx))}
                            className="opacity-0 group-hover/note:opacity-100 text-[#9CA3AF] hover:text-[#DC2626] pt-0.5 cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>

                {/* =========================================================== */}
                {/* INTERACTIVE BOTTOM-RIGHT ISO/ANSI ENGINEERING TITLE BLOCK    */}
                {/* =========================================================== */}
                <div className="border-t-[1.5px] border-[#111827] bg-[#FFFFFF] select-none">
                  {/* Row 1: TITLE */}
                  <div className="border-b border-[#111827] px-2.5 py-1.5">
                    <InlineEditableCell
                      label="TITLE"
                      value={titleBlock.title}
                      onChange={(title) => onChangeTitleBlock({ title })}
                      valueClassName="text-[13px] font-bold tracking-tight"
                    />
                  </div>

                  {/* Row 2: DWG NO | REV | SIZE */}
                  <div className="grid grid-cols-[1fr_58px_66px] border-b border-[#111827]">
                    <div className="border-r border-[#111827] px-2.5 py-1.5">
                      <InlineEditableCell
                        label="DWG NO"
                        value={titleBlock.drawing_number}
                        onChange={(drawing_number) => onChangeTitleBlock({ drawing_number })}
                        valueClassName="text-[12px] font-bold"
                      />
                    </div>
                    <div className="border-r border-[#111827] px-2 py-1.5">
                      <InlineEditableCell
                        label="REV"
                        value={titleBlock.revision}
                        onChange={(revision) => onChangeTitleBlock({ revision })}
                        valueClassName="text-[12px] font-semibold"
                      />
                    </div>
                    <div className="px-2 py-1.5">
                      <InlineEditableCell
                        label="SIZE"
                        value={titleBlock.size}
                        onChange={(size) => onChangeTitleBlock({ size })}
                        valueClassName="text-[12px] font-semibold"
                      />
                    </div>
                  </div>

                  {/* Row 3: MATERIAL | FINISH */}
                  <div className="grid grid-cols-2 border-b border-[#111827]">
                    <div className="border-r border-[#111827] px-2.5 py-1.5">
                      <InlineEditableCell
                        label="MATERIAL"
                        value={titleBlock.material}
                        mono={false}
                        onChange={(material) => onChangeTitleBlock({ material })}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>
                    <div className="px-2.5 py-1.5">
                      <InlineEditableCell
                        label="FINISH"
                        value={titleBlock.finish}
                        mono={false}
                        onChange={(finish) => onChangeTitleBlock({ finish })}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>
                  </div>

                  {/* Row 4: SCALE | DRAWN BY | DATE */}
                  <div className="grid grid-cols-[92px_1fr_98px] border-b border-[#111827]">
                    <div className="border-r border-[#111827] px-2 py-1.5">
                      <InlineEditableCell
                        label="SCALE"
                        value={titleBlock.scale}
                        onChange={(scale) => onChangeTitleBlock({ scale })}
                        valueClassName="text-[10.5px] font-semibold"
                      />
                    </div>
                    <div className="border-r border-[#111827] px-2 py-1.5">
                      <InlineEditableCell
                        label="DRAWN BY"
                        value={titleBlock.drawn_by}
                        mono={false}
                        onChange={(drawn_by) => onChangeTitleBlock({ drawn_by })}
                        valueClassName="text-[10.5px] font-semibold"
                      />
                    </div>
                    <div className="px-2 py-1.5">
                      <InlineEditableCell
                        label="DATE"
                        value={titleBlock.date}
                        onChange={(date) => onChangeTitleBlock({ date })}
                        valueClassName="text-[10.5px] font-semibold"
                      />
                    </div>
                  </div>

                  {/* Row 5: UNITS | THICKNESS | PROJ (3RD ANGLE + SYMBOL) */}
                  <div className="grid grid-cols-[64px_96px_1fr]">
                    <div className="border-r border-[#111827] px-2 py-1.5">
                      <div className="text-[9px] uppercase tracking-wider text-[#6B7280] leading-none mb-1">
                        UNITS
                      </div>
                      <button
                        type="button"
                        onClick={() =>
                          onChangeTitleBlock({ units: titleBlock.units === 'mm' ? 'in' : 'mm' })
                        }
                        className="font-mono text-[11.5px] font-bold text-[#111827] hover:underline uppercase cursor-pointer"
                        title="Click to toggle mm / in"
                      >
                        {titleBlock.units}
                      </button>
                    </div>
                    <div className="border-r border-[#111827] px-2 py-1.5">
                      <InlineEditableCell
                        label="THICKNESS"
                        value={titleBlock.thickness}
                        onChange={(thickness) => {
                          onChangeTitleBlock({ thickness });
                          handleNumericDimensionEdit('thickness', thickness);
                        }}
                        valueClassName="text-[11px] font-semibold"
                      />
                    </div>
                    <div className="px-2.5 py-1 flex items-center justify-between">
                      <div>
                        <div className="text-[8.5px] uppercase tracking-wider text-[#6B7280] leading-none">
                          PROJ
                        </div>
                        <div className="font-mono text-[10px] font-semibold text-[#111827] mt-0.5">
                          3RD ANGLE
                        </div>
                      </div>
                      <ThirdAngleProjectionSymbol />
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {/* Right Coordinate Letters A..F */}
            <div className="w-3.5 flex flex-col justify-around text-center font-mono text-[9px] text-[#4B5563] pl-1 select-none">
              {rows.map((r) => (
                <span key={`right-${r}`}>{r}</span>
              ))}
            </div>
          </div>

          {/* Bottom Coordinate Numbers 1..8 */}
          <div className="grid grid-cols-8 text-center font-mono text-[9px] text-[#4B5563] pt-1 select-none">
            {cols.map((c) => (
              <span key={`bot-${c}`}>{c}</span>
            ))}
          </div>
        </div>
      </div>

      {/* Helper Footer Caption */}
      <p className="mt-3 text-center text-[12px] text-[#6B7280]">
        Click the title block or any spec field to edit before exporting your SVG, DXF, or PDF machinist bundle.
      </p>
    </div>
  );
}
