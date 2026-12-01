import { Loader2, Play, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  analyzeSamplePart,
  analyzeUploadedFile,
  deleteProject,
  fetchEngineSettings,
  fetchPackageById,
  fetchProjects,
  fetchSamples,
  generateCncPackage,
} from './api';
import { BatchPartsView } from './components/BatchPartsView';
import { EngineSettingsModal } from './components/EngineSettingsModal';
import { ProjectsView } from './components/ProjectsView';
import { ReviewSpecsDrawer } from './components/ReviewSpecsDrawer';
import { Sidebar } from './components/Sidebar';
import { TechnicalSheetCanvas } from './components/TechnicalSheetCanvas';
import { TopActionBar } from './components/TopActionBar';
import { UploadDropzoneCard } from './components/UploadDropzoneCard';
import { VectorForgeWorkbench } from './components/VectorForgeWorkbench';
import { ExportViewId } from './engine/exportViews';
import {
  AnalyzeResponse,
  DualViewMode,
  EngineRuntimeSettings,
  NominalDimensions,
  PackageResponse,
  ProjectSummaryItem,
  SamplePartItem,
  TitleBlockData,
  UnitsType,
  VectorEngineSettings,
  WorkspaceMode,
} from './types';

const DEFAULT_VECTOR_SETTINGS: VectorEngineSettings = {
  mode: 'cad_centerline',
  cnc_preset: 'laser',
  kerf_mm: 0.2,
  min_bridge_mm: 1.0,
  min_hole_mm: 0.8,
  angle_snap: true,
  snap_hole_diameters: true,
  hollow_stroke_detection: false,
  symmetry_mode: 'none',
  include_annotations_in_vector: false,
};

export function App() {
  const hiddenUploadRef = useRef<HTMLInputElement | null>(null);

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    try {
      return localStorage.getItem('techdraw_theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });
  const [uiSurface, setUiSurface] = useState<'techdraw' | 'vectorforge'>('vectorforge');

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [activeMode, setActiveMode] = useState<WorkspaceMode>('drafting');
  const [samples, setSamples] = useState<SamplePartItem[]>([]);
  const [projects, setProjects] = useState<ProjectSummaryItem[]>([]);
  const [runtimeSettings, setRuntimeSettings] = useState<EngineRuntimeSettings | null>(null);
  const [vectorSettings, setVectorSettings] = useState<VectorEngineSettings>(DEFAULT_VECTOR_SETTINGS);
  const [settingsModalOpen, setSettingsModalOpen] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem('techdraw_theme', theme);
    } catch {
      // ignore storage errors
    }
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((t) => (t === 'dark' ? 'light' : 'dark'));
  }, []);

  // Active part workflow state
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [pkg, setPkg] = useState<PackageResponse | null>(null);
  const [reviewDrawerOpen, setReviewDrawerOpen] = useState(false);
  const [dualViewMode, setDualViewMode] = useState<DualViewMode>('centerline');
  const [exportView, setExportView] = useState<ExportViewId>('active');

  // Editable specs state
  const [partName, setPartName] = useState('');
  const [units, setUnits] = useState<UnitsType>('mm');
  const [titleBlock, setTitleBlock] = useState<TitleBlockData | null>(null);
  const [dimensions, setDimensions] = useState<NominalDimensions | null>(null);
  const [manufacturingNotes, setManufacturingNotes] = useState<string[]>([]);
  const [questionAnswers, setQuestionAnswers] = useState<Record<string, string>>({});
  const [hasUnsyncedEdits, setHasUnsyncedEdits] = useState(false);

  // Status / loading state
  const [busyStage, setBusyStage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const refreshProjects = useCallback(async () => {
    try {
      const list = await fetchProjects();
      setProjects(list);
    } catch {
      // ignore initial project load error
    }
  }, []);

  useEffect(() => {
    fetchSamples()
      .then(setSamples)
      .catch(() => {});
    refreshProjects();
    fetchEngineSettings()
      .then(setRuntimeSettings)
      .catch(() => {});
  }, [refreshProjects]);

  const hydrateFromAnalysis = (res: AnalyzeResponse) => {
    setAnalysis(res);
    setPkg(null);
    setPartName(res.part_name_suggestion);
    setUnits(res.units);
    setTitleBlock(res.title_block);
    setDimensions(res.nominal_dimensions);
    setManufacturingNotes(res.manufacturing_notes);
    setExportView('active');

    const defaults: Record<string, string> = {};
    for (const q of res.questions_for_user) {
      defaults[q.id] = q.default_value;
    }
    setQuestionAnswers(defaults);
    setHasUnsyncedEdits(false);
    setActiveMode('drafting');
    setReviewDrawerOpen(true);
  };

  const hydrateFromPackage = (loaded: PackageResponse) => {
    setPkg(loaded);
    setPartName(loaded.part_name);
    setUnits(loaded.units);
    setTitleBlock(loaded.title_block);
    setDimensions(loaded.nominal_dimensions);
    setManufacturingNotes(loaded.manufacturing_notes);
    setDualViewMode(loaded.dual_view?.defaultView ?? 'centerline');
    setExportView('active');
    setHasUnsyncedEdits(false);
    setActiveMode('drafting');
  };

  const hydrateAndGenerateInitialSheet = async (res: AnalyzeResponse) => {
    hydrateFromAnalysis(res);
    setReviewDrawerOpen(false);
    setBusyStage('Rendering 3rd-angle orthographic sheet & extracting full CAD vector geometry...');

    const defaultAnswers: Record<string, string> = {};
    for (const q of res.questions_for_user) {
      defaultAnswers[q.id] = q.default_value;
    }

    const generated = await generateCncPackage({
      analysis_id: res.analysis_id,
      part_name: res.part_name_suggestion,
      drawing_number: res.title_block.drawing_number,
      units: res.units,
      material: res.title_block.material,
      thickness: res.title_block.thickness,
      tolerances: res.title_block.tolerances,
      finish: res.title_block.finish,
      manufacturing_notes: res.manufacturing_notes,
      nominal_dimensions: res.nominal_dimensions,
      title_block: res.title_block,
      detected_features: res.detected_features,
      question_answers: defaultAnswers,
      orthographic_prompt: res.orthographic_prompt,
      geometry_profile: res.geometry_profile,
      vector_settings: vectorSettings,
    });

    hydrateFromPackage(generated);
    await refreshProjects();
  };

  const handleUploadFile = async (file: File) => {
    setErrorMessage(null);
    setBusyStage('Analyzing uploaded part geometry & generating 3rd-angle sheet...');
    try {
      const res = await analyzeUploadedFile(file);
      await hydrateAndGenerateInitialSheet(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze uploaded image.');
    } finally {
      setBusyStage(null);
    }
  };

  const handleSelectSample = async (sampleId: string) => {
    setErrorMessage(null);
    setBusyStage('Analyzing sample part raster & generating 3rd-angle sheet...');
    try {
      const res = await analyzeSamplePart(sampleId);
      await hydrateAndGenerateInitialSheet(res);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Failed to analyze sample part.');
    } finally {
      setBusyStage(null);
    }
  };

  const handleAnswerQuestion = (qId: string, targetField: string, value: string) => {
    setQuestionAnswers((prev) => ({ ...prev, [qId]: value }));
    const numMatch = value.match(/(\d+(?:\.\d+)?)/);
    const numVal = numMatch ? parseFloat(numMatch[1]) : null;

    if (targetField === 'thickness') {
      setTitleBlock((prev) => (prev ? { ...prev, thickness: value } : prev));
      if (numVal && numVal > 0) {
        setDimensions((prev) =>
          prev ? { ...prev, thickness: numVal, dimensions_confirmed_by_user: true } : prev,
        );
      }
    } else if (targetField === 'overall_width' && numVal && numVal > 0 && analysis) {
      const ratio = analysis.geometry_profile.aspect_ratio || 1.5;
      setDimensions((prev) =>
        prev
          ? {
              ...prev,
              overall_width: numVal,
              overall_height: Math.round((numVal / ratio) * 10) / 10,
              dimensions_confirmed_by_user: true,
            }
          : prev,
      );
    } else if (targetField === 'primary_hole_diameter' && numVal && numVal > 0) {
      setDimensions((prev) =>
        prev
          ? { ...prev, primary_hole_diameter: numVal, dimensions_confirmed_by_user: true }
          : prev,
      );
    } else if (targetField === 'flange_depth' && numVal && numVal > 0) {
      setDimensions((prev) =>
        prev ? { ...prev, flange_depth: numVal, dimensions_confirmed_by_user: true } : prev,
      );
    }
  };

  const handleGeneratePackage = async () => {
    const activeAnalysisId = analysis?.analysis_id || pkg?.analysis_id;
    if (!activeAnalysisId || !titleBlock || !dimensions) return;

    setErrorMessage(null);
    setBusyStage(
      'Rendering 3rd-angle orthographic sheet -> Tracing SVG & DXF -> Packaging PDF & ZIP...',
    );
    try {
      const generated = await generateCncPackage({
        analysis_id: activeAnalysisId,
        part_name: partName || titleBlock.title,
        drawing_number: titleBlock.drawing_number,
        units,
        material: titleBlock.material,
        thickness: titleBlock.thickness,
        tolerances: titleBlock.tolerances,
        finish: titleBlock.finish,
        manufacturing_notes: manufacturingNotes,
        nominal_dimensions: dimensions,
        title_block: titleBlock,
        detected_features: analysis?.detected_features || pkg?.detected_features || [],
        question_answers: questionAnswers,
        orthographic_prompt: analysis?.orthographic_prompt || '',
        geometry_profile: analysis?.geometry_profile || null,
        vector_settings: vectorSettings,
      });

      hydrateFromPackage(generated);
      setReviewDrawerOpen(false);
      await refreshProjects();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Package generation failed.');
    } finally {
      setBusyStage(null);
    }
  };

  const handleLoadSavedProject = async (packageId: string) => {
    setErrorMessage(null);
    setBusyStage('Loading saved technical drawing & machinist bundle...');
    try {
      const loaded = await fetchPackageById(packageId);
      setAnalysis(null);
      hydrateFromPackage(loaded);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not load saved project.');
    } finally {
      setBusyStage(null);
    }
  };

  const handleDeleteProject = async (packageId: string) => {
    await deleteProject(packageId);
    if (pkg?.package_id === packageId) {
      setPkg(null);
    }
    await refreshProjects();
  };

  const handleResetToNewUpload = () => {
    setAnalysis(null);
    setPkg(null);
    setReviewDrawerOpen(false);
    setHasUnsyncedEdits(false);
    setErrorMessage(null);
    setActiveMode('drafting');
  };

  if (uiSurface === 'vectorforge') {
    return (
      <VectorForgeWorkbench
        theme={theme}
        onToggleTheme={toggleTheme}
        onExitToTechDraw={() => setUiSurface('techdraw')}
      />
    );
  }

  return (
    <div className="h-screen w-screen overflow-hidden flex bg-[#F7F7F8] dark:bg-[#0B0F17] text-[#111827] dark:text-[#F3F4F6]">
      <input
        ref={hiddenUploadRef}
        type="file"
        accept=".png,.jpg,.jpeg,.webp"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) handleUploadFile(f);
          e.target.value = '';
        }}
      />

      {/* Left Collapsible Sidebar */}
      <Sidebar
        collapsed={sidebarCollapsed}
        activeMode={activeMode}
        projects={projects}
        activePackageId={pkg?.package_id || null}
        theme={theme}
        onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
        onSelectMode={setActiveMode}
        onSelectProject={handleLoadSavedProject}
        onOpenEngineSettings={() => setSettingsModalOpen(true)}
        onOpenVectorForge={() => setUiSurface('vectorforge')}
        onToggleTheme={toggleTheme}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        <TopActionBar
          activeMode={activeMode}
          analysis={analysis}
          pkg={pkg}
          isBusy={Boolean(busyStage)}
          exportView={exportView}
          dualViewMode={dualViewMode}
          theme={theme}
          onChangeExportView={setExportView}
          onNewUpload={() => {
            if (analysis || pkg) {
              handleResetToNewUpload();
            } else {
              hiddenUploadRef.current?.click();
            }
          }}
          onOpenReviewDrawer={() => setReviewDrawerOpen(true)}
          onOpenVectorForge={() => setUiSurface('vectorforge')}
          onToggleTheme={toggleTheme}
        />

        {/* Non-blocking Busy Progress Strip */}
        {busyStage && (
          <div className="px-5 py-2 bg-[#111827] dark:bg-[#1B2230] text-white text-[12px] font-mono flex items-center gap-2.5 shrink-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span className="truncate">{busyStage}</span>
          </div>
        )}

        {errorMessage && (analysis || pkg) && (
          <div className="px-5 py-2 bg-red-50 dark:bg-red-950/60 border-b border-red-200 dark:border-red-900 text-red-800 dark:text-red-200 text-[12.5px] flex items-center justify-between shrink-0">
            <span>{errorMessage}</span>
            <button
              type="button"
              onClick={() => setErrorMessage(null)}
              className="text-[11px] font-mono underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}

        {/* Workspace Views */}
        {activeMode === 'batch' && (
          <BatchPartsView
            samples={samples}
            vectorSettings={vectorSettings}
            onOpenPackageInStudio={(generatedPkg) => {
              setAnalysis(null);
              hydrateFromPackage(generatedPkg);
            }}
            onPackagesGenerated={refreshProjects}
          />
        )}

        {activeMode === 'projects' && (
          <ProjectsView
            projects={projects}
            onOpenProject={handleLoadSavedProject}
            onDeleteProject={handleDeleteProject}
            onStartNew={handleResetToNewUpload}
          />
        )}

        {activeMode === 'drafting' && (
          <>
            {/* Empty / Upload State */}
            {!analysis && !pkg && (
              <div className="flex-1 overflow-auto cad-stage-grid flex items-start sm:items-center justify-center">
                <UploadDropzoneCard
                  samples={samples}
                  isBusy={Boolean(busyStage)}
                  statusMessage={busyStage}
                  errorMessage={errorMessage}
                  onSelectFile={handleUploadFile}
                  onSelectSample={handleSelectSample}
                />
              </div>
            )}

            {/* Analyzed Staging Card (before first Generate Package click if user closes Review Drawer) */}
            {analysis && !pkg && titleBlock && dimensions && (
              <div className="flex-1 overflow-auto cad-stage-grid p-6 flex items-center justify-center">
                <div className="w-full max-w-2xl bg-[#FFFFFF] border border-[#E5E7EB] rounded-xl p-6 shadow-xs">
                  <div className="flex items-start gap-5">
                    <div className="w-36 h-28 rounded-lg bg-[#F7F7F8] border border-[#E5E7EB] p-2 flex items-center justify-center shrink-0">
                      <img
                        src={analysis.reference_image_url}
                        alt={analysis.part_name_suggestion}
                        className="max-h-full max-w-full object-contain"
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-mono text-[11px] text-[#6B7280]">
                        {titleBlock.drawing_number} · STEP 2 READY
                      </div>
                      <h2 className="text-[18px] font-semibold text-[#111827] mt-0.5">
                        {partName}
                      </h2>
                      <p className="text-[12.5px] text-[#4B5563] mt-1">
                        {titleBlock.material} · Stock {titleBlock.thickness} · Envelope{' '}
                        <span className="font-mono">
                          {dimensions.overall_width.toFixed(1)} × {dimensions.overall_height.toFixed(1)}{' '}
                          {units}
                        </span>
                      </p>

                      <div className="mt-4 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setReviewDrawerOpen(true)}
                          className="inline-flex items-center gap-1.5 h-9 px-4 rounded-full bg-[#FFFFFF] border border-[#E5E7EB] text-[12.5px] font-medium text-[#111827] hover:bg-[#F3F4F6] cursor-pointer"
                        >
                          <SlidersHorizontal className="w-3.5 h-3.5" />
                          <span>Set Size &amp; Thickness</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(busyStage)}
                          onClick={handleGeneratePackage}
                          className="inline-flex items-center gap-2 h-9 px-5 rounded-full bg-[#111827] text-white text-[12.5px] font-medium hover:bg-[#1F2937] disabled:opacity-50 cursor-pointer"
                        >
                          <Play className="w-3.5 h-3.5 fill-current" />
                          <span>Generate Package</span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Hero Technical Drawing Sheet Canvas */}
            {pkg && titleBlock && dimensions && (
              <TechnicalSheetCanvas
                pkg={pkg}
                titleBlock={titleBlock}
                dimensions={dimensions}
                manufacturingNotes={manufacturingNotes}
                hasUnsyncedEdits={hasUnsyncedEdits}
                isRegenerating={Boolean(busyStage)}
                dualViewMode={dualViewMode}
                onChangeDualViewMode={setDualViewMode}
                onChangeTitleBlock={(patch) => {
                  setTitleBlock((prev) => (prev ? { ...prev, ...patch } : prev));
                  if (patch.units) setUnits(patch.units);
                  setHasUnsyncedEdits(true);
                }}
                onChangeDimensions={(patch) => {
                  setDimensions((prev) => (prev ? { ...prev, ...patch } : prev));
                  setHasUnsyncedEdits(true);
                }}
                onChangeNotes={(notes) => {
                  setManufacturingNotes(notes);
                  setHasUnsyncedEdits(true);
                }}
                onRegenerateBundle={handleGeneratePackage}
              />
            )}
          </>
        )}
      </div>

      {/* Step 2: Quick Smart Review & Inline Editing Drawer */}
      {analysis && titleBlock && dimensions && (
        <ReviewSpecsDrawer
          open={reviewDrawerOpen}
          analysis={analysis}
          partName={partName}
          units={units}
          titleBlock={titleBlock}
          dimensions={dimensions}
          manufacturingNotes={manufacturingNotes}
          questionAnswers={questionAnswers}
          isGenerating={Boolean(busyStage)}
          onClose={() => setReviewDrawerOpen(false)}
          onChangePartName={(n) => {
            setPartName(n);
            setHasUnsyncedEdits(true);
          }}
          onChangeUnits={(u) => {
            setUnits(u);
            setHasUnsyncedEdits(true);
          }}
          onChangeTitleBlock={(patch) => {
            setTitleBlock((prev) => (prev ? { ...prev, ...patch } : prev));
            setHasUnsyncedEdits(true);
          }}
          onChangeDimensions={(patch) => {
            setDimensions((prev) => (prev ? { ...prev, ...patch } : prev));
            setHasUnsyncedEdits(true);
          }}
          onChangeNotes={(notes) => {
            setManufacturingNotes(notes);
            setHasUnsyncedEdits(true);
          }}
          onAnswerQuestion={handleAnswerQuestion}
          onGeneratePackage={handleGeneratePackage}
        />
      )}

      {/* Engine & CAM Settings Modal */}
      <EngineSettingsModal
        open={settingsModalOpen}
        runtimeSettings={runtimeSettings}
        vectorSettings={vectorSettings}
        onClose={() => setSettingsModalOpen(false)}
        onUpdatedRuntimeSettings={setRuntimeSettings}
        onChangeVectorSettings={(next) => {
          setVectorSettings(next);
          if (pkg) setHasUnsyncedEdits(true);
        }}
      />
    </div>
  );
}

export default App;
