import {
  ArrowUpRight,
  Download,
  FileCode,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Search,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { toDownloadHref } from '../api';
import { ProjectSummaryItem } from '../types';

interface ProjectsViewProps {
  projects: ProjectSummaryItem[];
  onOpenProject: (packageId: string) => void;
  onDeleteProject: (packageId: string) => void;
  onStartNew: () => void;
}

export function ProjectsView({
  projects,
  onOpenProject,
  onDeleteProject,
  onStartNew,
}: ProjectsViewProps) {
  const [query, setQuery] = useState('');

  const trimmed = query.trim().toLowerCase();
  const filtered = trimmed
    ? projects.filter(
        (p) =>
          p.part_name.toLowerCase().includes(trimmed) ||
          p.drawing_number.toLowerCase().includes(trimmed) ||
          p.material.toLowerCase().includes(trimmed),
      )
    : projects;

  return (
    <div className="flex-1 overflow-auto p-6">
      <div className="max-w-5xl mx-auto">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <div className="text-[11px] font-mono uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
              GENERATED DRAWINGS &amp; HANDOFF BUNDLES
            </div>
            <h2 className="text-[18px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
              Saved CNC Drawing Packages ({projects.length})
            </h2>
          </div>

          {projects.length > 0 && (
            <div className="relative w-full sm:w-72">
              <Search className="w-3.5 h-3.5 text-[#6B7280] dark:text-[#9CA3AF] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter by part, DWG NO, material..."
                aria-label="Filter saved packages"
                className="w-full h-8.5 pl-8 pr-3 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] text-[12px] text-[#111827] dark:text-[#F3F4F6] placeholder:text-[#9CA3AF] focus:border-[#111827] dark:focus:border-[#9CA3AF] outline-none"
              />
            </div>
          )}
        </div>

        {projects.length === 0 ? (
          <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-14 text-center">
            <FolderOpen className="w-8 h-8 text-[#6B7280] dark:text-[#9CA3AF] mx-auto mb-3" strokeWidth={1.6} />
            <div className="text-[14px] font-medium text-[#111827] dark:text-[#F3F4F6]">No generated packages yet</div>
            <p className="text-[12.5px] text-[#6B7280] dark:text-[#9CA3AF] mt-1">
              Upload a part photo or select a sample fixture in Photo to Drawing mode to create your first bundle.
            </p>
            <button
              type="button"
              onClick={onStartNew}
              className="mt-4 inline-flex items-center gap-1.5 h-8.5 px-4 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[12.5px] font-medium cursor-pointer"
            >
              <span>Go to Photo to Drawing</span>
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-12 text-center">
            <div className="text-[13.5px] font-medium text-[#111827] dark:text-[#F3F4F6]">
              No packages match &ldquo;{query}&rdquo;
            </div>
            <button
              type="button"
              onClick={() => setQuery('')}
              className="mt-3 text-[12px] font-mono underline text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
            >
              Clear filter
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {filtered.map((proj) => (
              <div
                key={proj.package_id}
                className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl overflow-hidden flex flex-col justify-between hover:border-[#9CA3AF] transition-colors"
              >
                <div>
                  <button
                    type="button"
                    onClick={() => onOpenProject(proj.package_id)}
                    aria-label={`Open ${proj.part_name} sheet`}
                    className="w-full h-44 bg-[#FFFFFF] border-b border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center cursor-pointer relative group"
                  >
                    <img
                      src={proj.orthographic_image_url}
                      alt={proj.part_name}
                      className="max-h-full max-w-full object-contain group-hover:scale-[1.02] transition-transform"
                    />
                    <span className="absolute top-2.5 left-2.5 font-mono text-[10.5px] px-2 py-0.5 rounded bg-[#F7F7F8] border border-[#E5E7EB] text-[#111827]">
                      {proj.drawing_number}
                    </span>
                  </button>

                  <div className="p-4 flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6] truncate">
                        {proj.part_name}
                      </div>
                      <div className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mt-0.5 truncate">
                        {proj.material} · {proj.thickness}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={`Delete ${proj.part_name}`}
                      onClick={() => onDeleteProject(proj.package_id)}
                      className="p-1.5 rounded text-[#9CA3AF] hover:text-[#DC2626] hover:bg-[#FEF2F2] dark:hover:bg-red-950/40 cursor-pointer shrink-0"
                      title="Remove saved package"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="px-4 py-2.5 bg-[#F7F7F8] dark:bg-[#0D121B] border-t border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => onOpenProject(proj.package_id)}
                    className="inline-flex items-center gap-1 text-[12px] font-medium text-[#111827] dark:text-[#F3F4F6] hover:underline cursor-pointer"
                  >
                    <span>Open Sheet</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>

                  <div className="flex items-center gap-1.5">
                    <a
                      href={toDownloadHref(proj.svg_url)}
                      download={`${proj.part_slug}-drawing.svg`}
                      className="p-1.5 rounded bg-white dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#374151] dark:text-[#D1D5DB] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
                      title="Download SVG"
                      aria-label={`Download ${proj.part_name} SVG`}
                    >
                      <FileSpreadsheet className="w-3.5 h-3.5" />
                    </a>
                    <a
                      href={toDownloadHref(proj.dxf_url)}
                      download={`${proj.part_slug}-drawing.dxf`}
                      className="p-1.5 rounded bg-white dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#374151] dark:text-[#D1D5DB] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
                      title="Download DXF"
                      aria-label={`Download ${proj.part_name} DXF`}
                    >
                      <FileCode className="w-3.5 h-3.5" />
                    </a>
                    <a
                      href={toDownloadHref(proj.pdf_url)}
                      download={`${proj.part_slug}-documentation.pdf`}
                      className="p-1.5 rounded bg-white dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#374151] dark:text-[#D1D5DB] hover:text-[#111827] dark:hover:text-[#F3F4F6]"
                      title="Download PDF"
                      aria-label={`Download ${proj.part_name} PDF`}
                    >
                      <FileText className="w-3.5 h-3.5" />
                    </a>
                    <a
                      href={toDownloadHref(proj.zip_url)}
                      download={`${proj.part_slug}-cnc-package.zip`}
                      className="inline-flex items-center gap-1 h-7 px-2.5 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[11px] font-medium"
                    >
                      <Download className="w-3 h-3" />
                      <span>ZIP</span>
                    </a>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
