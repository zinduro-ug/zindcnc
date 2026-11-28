import { Download, PanelLeftClose, PanelLeftOpen } from 'lucide-react';

export type ActiveTab = 'workbench' | 'python' | 'guide';

interface TopBarProps {
  activeTab: ActiveTab;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  onSelectTab: (tab: ActiveTab) => void;
  onDownloadSvg: () => void;
  onDownloadDxf: () => void;
  canDownload: boolean;
}

export function TopBar({
  activeTab,
  sidebarCollapsed,
  onToggleSidebar,
  onSelectTab,
  onDownloadSvg,
  onDownloadDxf,
  canDownload,
}: TopBarProps) {
  const navItems: Array<{ id: ActiveTab; label: string }> = [
    { id: 'workbench', label: 'Workbench' },
    { id: 'python', label: 'Python Engine' },
    { id: 'guide', label: 'Run Guide' },
  ];

  return (
    <header className="bg-white border-b border-slate-200 px-3 sm:px-5 min-h-12 flex flex-wrap md:flex-nowrap items-center justify-between gap-x-3 sm:gap-x-6 shrink-0">
      <div className="flex items-center gap-2.5 shrink-0">
        <button
          type="button"
          onClick={() => onSelectTab('workbench')}
          className="h-11 md:h-12 inline-flex items-center text-base font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 rounded"
        >
          VectorForge
        </button>

        {activeTab === 'workbench' && (
          <button
            type="button"
            data-testid="toggle-sidebar-btn"
            aria-expanded={!sidebarCollapsed}
            onClick={onToggleSidebar}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200/80 border border-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            {sidebarCollapsed ? (
              <>
                <PanelLeftOpen className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
                <span>Controls</span>
              </>
            ) : (
              <>
                <PanelLeftClose className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
                <span>Hide Panel</span>
              </>
            )}
          </button>
        )}
      </div>

      <nav
        aria-label="Primary"
        className="order-3 md:order-2 w-full md:w-auto border-t md:border-t-0 border-slate-100 flex items-center justify-around md:justify-start gap-4 sm:gap-6 min-w-0"
      >
        {navItems.map((item) => {
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectTab(item.id)}
              aria-current={isActive ? 'page' : undefined}
              className={`py-2 md:py-3.5 text-xs sm:text-sm font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 ${
                isActive
                  ? 'border-blue-600 text-slate-900'
                  : 'border-transparent text-slate-600 hover:text-slate-900'
              }`}
            >
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="order-2 md:order-3 flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onDownloadDxf}
          disabled={!canDownload}
          data-testid="download-dxf-btn"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Download DXF</span>
          <span className="sm:hidden">DXF</span>
        </button>

        <button
          type="button"
          onClick={onDownloadSvg}
          disabled={!canDownload}
          data-testid="download-svg-btn"
          className="inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          <Download className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Download SVG</span>
          <span className="sm:hidden">SVG</span>
        </button>
      </div>
    </header>
  );
}
