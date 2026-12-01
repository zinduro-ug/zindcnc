import {
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Download,
  FileCode,
  FileSpreadsheet,
  FileText,
  Moon,
  Plus,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { toDownloadHref, triggerTextDownload } from '../api';
import { ExportViewId } from '../engine/exportViews';
import {
  buildPackageViewExport,
  getPackageExportViews,
} from '../standalone/browserVectorEngineAdapter';
import { AnalyzeResponse, DualViewMode, PackageResponse, WorkspaceMode } from '../types';

interface TopActionBarProps {
  activeMode: WorkspaceMode;
  analysis: AnalyzeResponse | null;
  pkg: PackageResponse | null;
  isBusy: boolean;
  exportView: ExportViewId;
  dualViewMode: DualViewMode;
  theme: 'light' | 'dark';
  onChangeExportView: (next: ExportViewId) => void;
  onNewUpload: () => void;
  onOpenReviewDrawer: () => void;
  onOpenVectorForge: () => void;
  onToggleTheme: () => void;
}

export function TopActionBar({
  activeMode,
  analysis,
  pkg,
  isBusy,
  exportView,
  dualViewMode,
  theme,
  onChangeExportView,
  onNewUpload,
  onOpenReviewDrawer,
  onOpenVectorForge,
  onToggleTheme,
}: TopActionBarProps) {
  const modeTitle =
    activeMode === 'batch'
      ? 'Batch / Parts Queue'
      : activeMode === 'projects'
        ? 'Projects Archive'
        : pkg?.title_block.title || analysis?.part_name_suggestion || 'Photo to Drawing Studio';

  const drawingNumber = pkg?.title_block.drawing_number || analysis?.drawing_number || null;
  const isUserConfirmed = Boolean(pkg?.nominal_dimensions.dimensions_confirmed_by_user);

  const exportOptions = pkg ? getPackageExportViews(pkg, dualViewMode) : [];

  const handleDownloadView = (ext: 'svg' | 'dxf') => {
    if (!pkg) return;
    const out = buildPackageViewExport({
      pkg,
      exportView,
      dualViewMode,
      ext,
    });
    triggerTextDownload(out.content, out.filename, out.mimeType);
  };

  return (
    <header className="h-14 px-4 sm:px-5 bg-[#F7F7F8] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between gap-3 shrink-0">
      {/* Left: Current Mode / Part Title + DWG NO + Safety Guardrail */}
      <div className="flex items-center gap-2.5 min-w-0 flex-1 overflow-hidden">
        <h1 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6] truncate">{modeTitle}</h1>

        {drawingNumber && activeMode === 'drafting' && (
          <span className="font-mono text-[11px] font-medium px-2 py-0.5 rounded bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] shrink-0">
            {drawingNumber}
          </span>
        )}

        {(analysis || pkg) && activeMode === 'drafting' && (
          <span
            title="Engineering Safety Guardrail: Always verify nominal dimensions against physical mating datums before cutting."
            className={`hidden xl:inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-medium border shrink-0 ${
              isUserConfirmed
                ? 'bg-[#FFFFFF] dark:bg-[#1B2230] border-[#D1D5DB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6]'
                : 'bg-[#FFFBEB] dark:bg-amber-950/50 border-[#FDE68A] dark:border-amber-800 text-[#92400E] dark:text-amber-300'
            }`}
          >
            {isUserConfirmed ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
            )}
            <span>{isUserConfirmed ? 'Confirmed' : 'Nominal'}</span>
          </span>
        )}
      </div>

      {/* Right: Action Controls + View-Specific Export + Engine/Theme Toggles */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={onNewUpload}
          disabled={isBusy}
          className="inline-flex items-center gap-1 h-8 px-3 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[12px] font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
        >
          <Plus className="w-3.5 h-3.5" strokeWidth={2} />
          <span>{pkg ? 'New' : 'New upload'}</span>
        </button>

        {analysis && activeMode === 'drafting' && (
          <button
            type="button"
            onClick={onOpenReviewDrawer}
            disabled={isBusy}
            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[12px] font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" strokeWidth={1.8} />
            <span>Edit Specs</span>
          </button>
        )}

        {pkg && activeMode === 'drafting' && (
          <>
            {exportOptions.length > 0 && (
              <select
                aria-label="Export View Selection"
                value={exportView}
                onChange={(e) => onChangeExportView(e.target.value as ExportViewId)}
                title="Choose which vector view or layer to download as SVG or DXF"
                className="hidden md:block h-8 px-2.5 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-mono text-[#111827] dark:text-[#F3F4F6] hover:border-[#9CA3AF] outline-none cursor-pointer"
              >
                {exportOptions.map((opt) => (
                  <option key={opt.id} value={opt.id} disabled={!opt.available}>
                    {opt.label}
                  </option>
                ))}
              </select>
            )}

            <button
              type="button"
              onClick={() => handleDownloadView('svg')}
              title="Download selected view as millimeter CAM SVG"
              className="hidden sm:inline-flex items-center gap-1 h-8 px-2.5 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-mono font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer whitespace-nowrap"
            >
              <FileSpreadsheet className="w-3.5 h-3.5" strokeWidth={1.8} />
              <span>SVG</span>
            </button>

            <button
              type="button"
              onClick={() => handleDownloadView('dxf')}
              title="Download selected view as AutoCAD R2010 DXF"
              className="hidden sm:inline-flex items-center gap-1 h-8 px-2.5 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-mono font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer whitespace-nowrap"
            >
              <FileCode className="w-3.5 h-3.5" strokeWidth={1.8} />
              <span>DXF</span>
            </button>

            <a
              href={toDownloadHref(pkg.pdf_url)}
              download={`${pkg.part_slug}-documentation.pdf`}
              title="Download 2-Sheet Machinist Documentation PDF"
              className="hidden sm:inline-flex items-center gap-1 h-8 px-2.5 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-mono font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors whitespace-nowrap"
            >
              <FileText className="w-3.5 h-3.5" strokeWidth={1.8} />
              <span>PDF</span>
            </a>

            <a
              href={toDownloadHref(pkg.zip_url)}
              download={`${pkg.part_slug}-cnc-package.zip`}
              className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-[#FFFFFF] dark:text-[#111827] text-[12px] font-medium hover:bg-[#1F2937] dark:hover:bg-[#E5E7EB] transition-colors shadow-xs whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5" strokeWidth={2} />
              <span>Download Package</span>
            </a>
          </>
        )}

        <button
          type="button"
          onClick={onOpenVectorForge}
          data-testid="toggle-to-vectorforge"
          title="Open original VectorForge Workbench without TechDraw CNC wrapper"
          className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-mono font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer whitespace-nowrap"
        >
          <Cpu className="w-3.5 h-3.5" strokeWidth={1.8} />
          <span>VectorForge UI</span>
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          data-testid="theme-toggle"
          aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
          title={theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
          className="w-8 h-8 rounded-full bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] flex items-center justify-center text-[#111827] dark:text-[#F3F4F6] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer shrink-0"
        >
          {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
        </button>
      </div>
    </header>
  );
}
