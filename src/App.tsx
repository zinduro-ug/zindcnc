import { useMemo, useState } from 'react';
import { ComparisonViewport } from './components/ComparisonViewport';
import { ControlSidebar } from './components/ControlSidebar';
import { PythonEngineView } from './components/PythonEngineView';
import { RunGuideView } from './components/RunGuideView';
import { ActiveTab, TopBar } from './components/TopBar';
import { exportCncSvgToDxf } from './engine/dxfExporter';
import { buildRedDiffRasterBuffer, preprocessForCnc } from './engine/preprocessor';
import { rasterBufferToDataUrl, SAMPLE_FIXTURES } from './engine/samples';
import {
  CNC_PRESETS,
  CncPresetId,
  DualViewMode,
  EngineMode,
  RasterBuffer,
  SymmetryMode,
  TileRepeatConfig,
} from './engine/types';
import { vectorizeCncRaster } from './engine/vectorizer';

async function decodeUploadedImageFile(file: File): Promise<{ buffer: RasterBuffer; dataUrl: string }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode uploaded image. Use PNG, JPG, or WebP.'));
      el.src = objectUrl;
    });
    const maxDim = 1600;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight));
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable.');
    ctx.drawImage(img, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height);
    return {
      buffer: {
        width,
        height,
        data: imgData.data,
      },
      dataUrl: canvas.toDataURL('image/png'),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export default function App() {
  const initialSample = SAMPLE_FIXTURES[0];
  const [activeTab, setActiveTab] = useState<ActiveTab>('workbench');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(false);
  const [activeSampleId, setActiveSampleId] = useState<string | null>(initialSample.id);
  const [uploadedFilename, setUploadedFilename] = useState<string | null>(null);
  const [referencePhotoUrl, setReferencePhotoUrl] = useState<string | null>(null);
  const [referencePhotoName, setReferencePhotoName] = useState<string | null>(null);
  const [targetWidthMm, setTargetWidthMm] = useState<number>(100);
  const [mode, setMode] = useState<EngineMode>('auto');
  const [angleSnap, setAngleSnap] = useState<boolean>(true);
  const [snapHoleDiameters, setSnapHoleDiameters] = useState<boolean>(true);
  const [autoGridSnap, setAutoGridSnap] = useState<boolean>(true);
  const [symmetryMode, setSymmetryMode] = useState<SymmetryMode>('none');
  const [tileRepeat, setTileRepeat] = useState<TileRepeatConfig>({
    enabled: false,
    cols: 2,
    rows: 2,
    sourceUnit: 'auto_cleanest',
    mirrorAlternate: false,
    weldToleranceMm: 0.05,
  });
  const [cncPreset, setCncPreset] = useState<CncPresetId>('laser');
  const [kerfMm, setKerfMm] = useState<number>(CNC_PRESETS.laser.kerfMm);
  const [minBridgeMm, setMinBridgeMm] = useState<number>(CNC_PRESETS.laser.minBridgeMm);
  const [minHoleMm, setMinHoleMm] = useState<number>(CNC_PRESETS.laser.minHoleMm);
  const [hoveredWarningId, setHoveredWarningId] = useState<string | null>(null);
  const [selectedWarningId, setSelectedWarningId] = useState<string | null>(null);
  const [dualViewMode, setDualViewMode] = useState<DualViewMode>('split');
  const [sourceBuffer, setSourceBuffer] = useState<RasterBuffer>(() => initialSample.buildBuffer());
  const [uploadError, setUploadError] = useState<string | null>(null);

  const originalDataUrl = useMemo(() => rasterBufferToDataUrl(sourceBuffer), [sourceBuffer]);
  const redDiffDataUrl = useMemo(
    () => rasterBufferToDataUrl(buildRedDiffRasterBuffer(sourceBuffer)),
    [sourceBuffer],
  );

  const preprocessed = useMemo(
    () => preprocessForCnc(sourceBuffer, 2400, 2600),
    [sourceBuffer],
  );

  const { result, error: vectorError } = useMemo(() => {
    try {
      const output = vectorizeCncRaster(sourceBuffer, targetWidthMm, mode, preprocessed, {
        angleSnap,
        snapHoleDiameters,
        autoGridSnap,
        symmetryMode,
        tileRepeat,
        kerfMm,
        minBridgeMm,
        minHoleMm,
      });
      return { result: output, error: null as string | null };
    } catch (err) {
      return {
        result: null,
        error: err instanceof Error ? err.message : 'CNC vectorization failed.',
      };
    }
  }, [
    sourceBuffer,
    targetWidthMm,
    mode,
    preprocessed,
    angleSnap,
    snapHoleDiameters,
    autoGridSnap,
    symmetryMode,
    tileRepeat,
    kerfMm,
    minBridgeMm,
    minHoleMm,
  ]);

  const error = uploadError ?? vectorError;
  const isProcessing = false;

  const handleSelectSample = (sampleId: string) => {
    const fixture = SAMPLE_FIXTURES.find((s) => s.id === sampleId);
    if (!fixture) return;
    setUploadError(null);
    setHoveredWarningId(null);
    setSelectedWarningId(null);
    setActiveSampleId(fixture.id);
    setUploadedFilename(null);
    setSourceBuffer(fixture.buildBuffer());
  };

  const handleUploadFile = async (file: File) => {
    setUploadError(null);
    setHoveredWarningId(null);
    setSelectedWarningId(null);
    try {
      const { buffer } = await decodeUploadedImageFile(file);
      setActiveSampleId(null);
      setUploadedFilename(file.name);
      setSourceBuffer(buffer);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to load uploaded file.');
    }
  };

  const handleUploadReferencePhoto = async (file: File) => {
    setUploadError(null);
    try {
      const { dataUrl } = await decodeUploadedImageFile(file);
      setReferencePhotoUrl(dataUrl);
      setReferencePhotoName(file.name);
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Failed to load reference photo.');
    }
  };

  const handleClearReferencePhoto = () => {
    setReferencePhotoUrl(null);
    setReferencePhotoName(null);
  };

  const handleChangeCncPreset = (preset: CncPresetId) => {
    setCncPreset(preset);
    if (preset !== 'custom') {
      const spec = CNC_PRESETS[preset];
      setKerfMm(spec.kerfMm);
      setMinBridgeMm(spec.minBridgeMm);
      setMinHoleMm(spec.minHoleMm);
    }
  };

  const getDownloadBaseName = () =>
    uploadedFilename ? uploadedFilename.replace(/\.[^.]+$/, '') : activeSampleId || 'cnc-part';

  const activeExportSvg = useMemo(() => {
    if (!result) return '';
    if (result.dualView?.available) {
      if (dualViewMode === 'centerline') return result.dualView.centerlineSvg;
      if (dualViewMode === 'contour') return result.dualView.contourSvg;
    }
    return result.svg;
  }, [result, dualViewMode]);

  const handleDownloadSvg = () => {
    if (!activeExportSvg) return;
    const blob = new Blob([activeExportSvg], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${getDownloadBaseName()}-${targetWidthMm}mm.svg`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadDxf = () => {
    if (!activeExportSvg) return;
    const dxf = exportCncSvgToDxf(activeExportSvg);
    const blob = new Blob([dxf], { type: 'application/dxf;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${getDownloadBaseName()}-${targetWidthMm}mm.dxf`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen lg:h-screen lg:overflow-hidden flex flex-col bg-slate-50 text-slate-900">
      <TopBar
        activeTab={activeTab}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebar={() => setSidebarCollapsed((c) => !c)}
        onSelectTab={setActiveTab}
        onDownloadSvg={handleDownloadSvg}
        onDownloadDxf={handleDownloadDxf}
        canDownload={Boolean(result?.svg)}
      />

      {activeTab === 'workbench' && (
        <div className="flex-1 flex flex-col lg:flex-row min-h-0">
          <ControlSidebar
            collapsed={sidebarCollapsed}
            activeSampleId={activeSampleId}
            uploadedFilename={uploadedFilename}
            referencePhotoName={referencePhotoName}
            targetWidthMm={targetWidthMm}
            mode={mode}
            angleSnap={angleSnap}
            snapHoleDiameters={snapHoleDiameters}
            autoGridSnap={autoGridSnap}
            symmetryMode={symmetryMode}
            tileRepeat={tileRepeat}
            cncPreset={cncPreset}
            kerfMm={kerfMm}
            minBridgeMm={minBridgeMm}
            minHoleMm={minHoleMm}
            hoveredWarningId={hoveredWarningId}
            selectedWarningId={selectedWarningId}
            result={result}
            onSelectSample={handleSelectSample}
            onUploadFile={handleUploadFile}
            onUploadReferencePhoto={handleUploadReferencePhoto}
            onClearReferencePhoto={handleClearReferencePhoto}
            onChangeTargetWidthMm={setTargetWidthMm}
            onChangeMode={setMode}
            onChangeAngleSnap={setAngleSnap}
            onChangeSnapHoleDiameters={setSnapHoleDiameters}
            onChangeAutoGridSnap={setAutoGridSnap}
            onChangeSymmetryMode={setSymmetryMode}
            onChangeTileRepeat={setTileRepeat}
            onChangeCncPreset={handleChangeCncPreset}
            onChangeKerfMm={(v) => {
              setCncPreset('custom');
              setKerfMm(v);
            }}
            onChangeMinBridgeMm={(v) => {
              setCncPreset('custom');
              setMinBridgeMm(v);
            }}
            onChangeMinHoleMm={(v) => {
              setCncPreset('custom');
              setMinHoleMm(v);
            }}
            onHoverWarning={setHoveredWarningId}
            onSelectWarning={setSelectedWarningId}
          />
          <ComparisonViewport
            originalDataUrl={originalDataUrl}
            redDiffDataUrl={redDiffDataUrl}
            referencePhotoUrl={referencePhotoUrl}
            referencePhotoName={referencePhotoName}
            targetWidthMm={targetWidthMm}
            hoveredWarningId={hoveredWarningId}
            selectedWarningId={selectedWarningId}
            dualViewMode={dualViewMode}
            result={result}
            error={error}
            isProcessing={isProcessing}
            onApplyCalibrationWidthMm={setTargetWidthMm}
            onHoverWarning={setHoveredWarningId}
            onChangeDualViewMode={setDualViewMode}
          />
        </div>
      )}

      {activeTab === 'python' && <PythonEngineView />}
      {activeTab === 'guide' && <RunGuideView />}
    </div>
  );
}
