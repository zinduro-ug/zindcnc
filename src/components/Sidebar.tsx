import {
  ChevronLeft,
  ChevronRight,
  Compass,
  Cpu,
  FileCode2,
  FolderKanban,
  Layers,
  Moon,
  Settings2,
  Sun,
} from 'lucide-react';
import { ProjectSummaryItem, WorkspaceMode } from '../types';

interface SidebarProps {
  collapsed: boolean;
  activeMode: WorkspaceMode;
  projects: ProjectSummaryItem[];
  activePackageId: string | null;
  theme: 'light' | 'dark';
  onToggleCollapse: () => void;
  onSelectMode: (mode: WorkspaceMode) => void;
  onSelectProject: (packageId: string) => void;
  onOpenEngineSettings: () => void;
  onOpenVectorForge: () => void;
  onToggleTheme: () => void;
}

export function Sidebar({
  collapsed,
  activeMode,
  projects,
  activePackageId,
  theme,
  onToggleCollapse,
  onSelectMode,
  onSelectProject,
  onOpenEngineSettings,
  onOpenVectorForge,
  onToggleTheme,
}: SidebarProps) {
  const navItems: Array<{ id: WorkspaceMode; label: string; icon: typeof Compass; count?: number }> = [
    { id: 'drafting', label: 'Photo to Drawing', icon: Compass },
    { id: 'batch', label: 'Batch / Parts', icon: Layers },
    { id: 'projects', label: 'Projects', icon: FolderKanban, count: projects.length },
  ];

  return (
    <aside
      className={`${
        collapsed ? 'w-[60px]' : 'w-[224px]'
      } shrink-0 bg-[#F7F7F8] dark:bg-[#121824] border-r border-[#E5E7EB] dark:border-[#232C3B] flex flex-col justify-between transition-all duration-150 select-none`}
    >
      <div className="flex flex-col min-h-0">
        {/* Brand Header */}
        <div className="h-14 px-3.5 flex items-center justify-between border-b border-[#E5E7EB] dark:border-[#232C3B]">
          <div className="flex items-center gap-2.5 overflow-hidden">
            <div className="w-7 h-7 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] flex items-center justify-center shrink-0">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2" width="7" height="7" stroke="currentColor" strokeWidth="1.4" />
                <rect x="7" y="7" width="7" height="7" stroke="currentColor" strokeWidth="1.4" />
                <circle cx="5.5" cy="5.5" r="1.3" fill="currentColor" />
              </svg>
            </div>
            {!collapsed && (
              <div className="min-w-0">
                <div className="text-[13px] font-semibold tracking-tight text-[#111827] dark:text-[#F3F4F6] truncate">
                  TechDraw CNC
                </div>
                <div className="text-[10px] font-mono text-[#6B7280] dark:text-[#9CA3AF] truncate">
                  VectorForge Engine
                </div>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            className="w-6 h-6 rounded flex items-center justify-center text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#EAECEF] dark:hover:bg-[#1B2230] transition-colors shrink-0 cursor-pointer"
          >
            {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronLeft className="w-3.5 h-3.5" />}
          </button>
        </div>

        {/* Workspace Modes */}
        <nav aria-label="Workspace navigation" className="p-2.5 space-y-1">
          {!collapsed && (
            <div className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
              Workspace
            </div>
          )}
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeMode === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => onSelectMode(item.id)}
                title={collapsed ? item.label : undefined}
                aria-label={item.label}
                aria-current={active ? 'page' : undefined}
                className={`w-full flex items-center justify-between gap-2 px-2.5 py-2 rounded-md text-[13px] font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-[#FFFFFF] dark:bg-[#1B2230] text-[#111827] dark:text-[#F3F4F6] border border-[#E5E7EB] dark:border-[#2A3342] shadow-[0_1px_2px_rgba(0,0,0,0.03)]'
                    : 'text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#18202E] border border-transparent'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0 text-[#111827] dark:text-[#F3F4F6]" strokeWidth={1.75} />
                  {!collapsed && <span className="truncate">{item.label}</span>}
                </span>
                {!collapsed && typeof item.count === 'number' && item.count > 0 && (
                  <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[#F3F4F6] dark:bg-[#232C3B] text-[#4B5563] dark:text-[#D1D5DB]">
                    {item.count}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Recent Drawings Quick-List */}
        {!collapsed && projects.length > 0 && (
          <div className="px-2.5 pt-2 pb-3 flex-1 overflow-y-auto min-h-0">
            <div className="px-2 py-1 text-[10px] font-mono uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF] flex items-center justify-between">
              <span>Recent Sheets</span>
              <span>{projects.length}</span>
            </div>
            <div className="mt-1 space-y-0.5">
              {projects.slice(0, 8).map((proj) => {
                const isSelected = proj.package_id === activePackageId && activeMode === 'drafting';
                return (
                  <button
                    key={proj.package_id}
                    type="button"
                    onClick={() => onSelectProject(proj.package_id)}
                    className={`w-full text-left px-2.5 py-1.5 rounded-md transition-colors flex items-center gap-2 cursor-pointer ${
                      isSelected
                        ? 'bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6]'
                        : 'hover:bg-[#EFEFF1] dark:hover:bg-[#18202E] text-[#4B5563] dark:text-[#9CA3AF] border border-transparent'
                    }`}
                  >
                    <FileCode2 className="w-3.5 h-3.5 shrink-0 text-[#6B7280] dark:text-[#9CA3AF]" strokeWidth={1.7} />
                    <div className="min-w-0 flex-1">
                      <div className="text-[12px] font-medium truncate text-[#111827] dark:text-[#F3F4F6]">
                        {proj.part_name}
                      </div>
                      <div className="text-[10px] font-mono text-[#6B7280] dark:text-[#9CA3AF] truncate">
                        {proj.drawing_number} · {proj.thickness}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Bottom Engine Switcher + Theme Toggle + CAM Settings */}
      <div className="p-2.5 border-t border-[#E5E7EB] dark:border-[#232C3B] space-y-1.5">
        <button
          type="button"
          onClick={onOpenVectorForge}
          title="Switch to VectorForge Original UI (without TechDraw CNC layer)"
          aria-label="VectorForge Original UI"
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-[12px] font-medium text-[#111827] dark:text-[#F3F4F6] bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer"
        >
          <Cpu className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          {!collapsed && <span className="truncate">VectorForge UI</span>}
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          aria-label={theme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-[12px] font-medium text-[#374151] dark:text-[#D1D5DB] bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer"
        >
          {theme === 'dark' ? (
            <Sun className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          ) : (
            <Moon className="w-4 h-4 shrink-0" strokeWidth={1.75} />
          )}
          {!collapsed && <span className="truncate">{theme === 'dark' ? 'Light Mode' : 'Dark Mode'}</span>}
        </button>

        <button
          type="button"
          onClick={onOpenEngineSettings}
          title="Engine & CAM Settings"
          aria-label="Engine & CAM Settings"
          className="w-full flex items-center gap-2 px-2.5 py-2 rounded-md text-[12px] font-medium text-[#374151] dark:text-[#D1D5DB] bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] hover:bg-[#F3F4F6] dark:hover:bg-[#232C3B] transition-colors cursor-pointer"
        >
          <Settings2 className="w-4 h-4 shrink-0 text-[#111827] dark:text-[#F3F4F6]" strokeWidth={1.75} />
          {!collapsed && <span className="truncate">Engine &amp; CAM Settings</span>}
        </button>
      </div>
    </aside>
  );
}
