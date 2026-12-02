import {
  Archive,
  ChevronDown,
  ChevronUp,
  Code2,
  Cpu,
  Download,
  FileSpreadsheet,
  FileText,
  Layers,
  Loader2,
  Moon,
  PlayCircle,
  ScrollText,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Upload,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { triggerBlobDownload, triggerTextDownload } from '../api';
import { CutOrderMode, exportCamPlanToSvg, planSheetCamToolpath } from '../engine/camToolpath';
import { DxfVersion, exportCamPlanToDxf, exportCncSvgToDxf, exportVectorDocumentToDxf } from '../engine/dxfExporter';
import {
  buildExportFilename,
  ExportViewId,
  getAvailableExportViews,
  resolveExportViewPayload,
} from '../engine/exportViews';
import { rasterBufferToDataUrl, SAMPLE_FIXTURES } from '../engine/samples';
import {
  DEFAULT_MACHINE_ID,
  DEFAULT_SHEET_MATERIAL_ID,
  DEFAULT_SHEET_THICKNESS_MM,
  LeadInType,
  MACHINE_PROFILES,
  MachineProfileId,
  POST_PROCESSOR_OPTIONS,
  PostProcessorId,
  resolveSheetCamPreset,
  SHEET_MATERIALS,
  SheetMaterialId,
} from '../engine/sheetMaterials';
import { extractImageFileMetadata } from '../engine/sourcePipeline';
import {
  CncVectorResult,
  ContourFilterMode,
  DualViewMode,
  EngineMode,
  RasterBuffer,
  SharpenMode,
  SourceRasterMetadata,
  SymmetryMode,
  VectorizeOptions,
} from '../engine/types';
import {
  extractAnchorNodesFromDocument,
  importSvgToVectorDocument,
  VectorDocument,
} from '../engine/vectorDocument';
import { vectorizeCncRaster } from '../engine/vectorizer';
import {
  DEFAULT_PRE_CLEANUP_OPTIONS,
  PreCleanupOptions,
  PreCleanupResult,
  runPreCleanupPipeline,
} from '../engine/preCleanup';
import {
  buildVectorForgePackData,
  generateVectorForgeFullPack,
  generateVectorForgeJobSheetPdfBytes,
  generateVectorForgePdfBytes,
  VectorForgePackSpecs,
} from '../standalone/vectorForgePackBuilder';
import type { WorkerRequest, WorkerResponse } from '../workers/vectorizeWorker';
import { PreCleanupModal, PreCleanupModalMode } from './PreCleanupModal';
import { ToolpathSimView } from './ToolpathSimView';

const STANDARD_FINISHES = [
  'As Cut / Mill Scale',
  '2B / Brushed Stainless',
  'As Machined / Deburred',
  'Powder Coated Matte Black',
  'Flame-Polished Laser Edge',
];

const MAX_UI_WORKING_RASTER_PX = 2200;

interface VectorForgeWorkbenchProps {
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onExitToTechDraw: () => void;
}

async function fileToRasterBuffer(file: File): Promise<{
  raster: RasterBuffer;
  previewUrl: string;
  metadata: Partial<SourceRasterMetadata>;
}> {
  const headerSlice = await file.slice(0, 65536).arrayBuffer();
  const metadata = extractImageFileMetadata(new Uint8Array(headerSlice), file.name, file.type);
  metadata.fileSizeBytes = file.size;

  const previewUrl = URL.createObjectURL(file);

  let natW = 1;
  let natH = 1;
  let drawSource: CanvasImageSource;
  let bitmapToClose: ImageBitmap | null = null;

  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(file);
    natW = Math.max(1, bitmap.width);
    natH = Math.max(1, bitmap.height);
    drawSource = bitmap;
    bitmapToClose = bitmap;
  } else {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode uploaded image.'));
      el.src = previewUrl;
    });
    natW = Math.max(1, img.naturalWidth || img.width);
    natH = Math.max(1, img.naturalHeight || img.height);
    drawSource = img;
  }

  try {
    const longest = Math.max(natW, natH);
    const scale = longest > MAX_UI_WORKING_RASTER_PX ? MAX_UI_WORKING_RASTER_PX / longest : 1;
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not allocate 2D canvas context for raster decode.');
    }
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    if (scale < 1) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.drawImage(drawSource, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return {
      raster: { width: w, height: h, data: imgData.data },
      previewUrl,
      metadata: {
        ...metadata,
        originalWidth: natW,
        originalHeight: natH,
        aspectRatio: natH > 0 ? natW / natH : 1,
      },
    };
  } catch (err) {
    URL.revokeObjectURL(previewUrl);
    throw err;
  } finally {
    bitmapToClose?.close?.();
  }
}

async function rasterBufferToPngBlob(raster: RasterBuffer): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, raster.width);
  canvas.height = Math.max(1, raster.height);
  const ctx = canvas.getContext('2d')!;
  const safeCopy = new Uint8ClampedArray(raster.data.length);
  safeCopy.set(raster.data);
  const imgData = new ImageData(safeCopy, raster.width, raster.height);
  ctx.putImageData(imgData, 0, 0);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('PNG export failed.'));
    }, 'image/png');
  });
}

async function rasterBufferToPngBytes(raster: RasterBuffer): Promise<Uint8Array> {
  const blob = await rasterBufferToPngBlob(raster);
  return new Uint8Array(await blob.arrayBuffer());
}

export function VectorForgeWorkbench({
  theme,
  onToggleTheme,
  onExitToTechDraw,
}: VectorForgeWorkbenchProps) {
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const initialSampleRef = useRef<{ buffer: RasterBuffer; url: string } | null>(null);
  if (!initialSampleRef.current) {
    const buf = SAMPLE_FIXTURES[0].buildBuffer();
    initialSampleRef.current = {
      buffer: buf,
      url: rasterBufferToDataUrl(buf),
    };
  }

  const [selectedSampleId, setSelectedSampleId] = useState<string>(SAMPLE_FIXTURES[0].id);
  const [sourceName, setSourceName] = useState<string>(SAMPLE_FIXTURES[0].name);
  const [sourceRaster, setSourceRaster] = useState<RasterBuffer>(() => initialSampleRef.current!.buffer);
  const [rasterKey, setRasterKey] = useState<string>(() => `sample:${SAMPLE_FIXTURES[0].id}`);
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string>(() => initialSampleRef.current!.url);
  const [rawUneditedRaster, setRawUneditedRaster] = useState<RasterBuffer>(
    () => initialSampleRef.current!.buffer,
  );
  const [rawRasterKey, setRawRasterKey] = useState<string>(() => `sample:${SAMPLE_FIXTURES[0].id}`);
  const [rawUneditedPreviewUrl, setRawUneditedPreviewUrl] = useState<string>(
    () => initialSampleRef.current!.url,
  );

  // Decoupled Pre-Cleanup Upload Handoff / Studio modal state
  const [cleanupModalOpen, setCleanupModalOpen] = useState<boolean>(false);
  const [cleanupModalMode, setCleanupModalMode] = useState<PreCleanupModalMode>('handoff');
  const [sourceMetadata, setSourceMetadata] = useState<Partial<SourceRasterMetadata> | undefined>(
    undefined,
  );
  const [pendingUpload, setPendingUpload] = useState<{
    fileName: string;
    rasterKey: string;
    raster: RasterBuffer;
    previewUrl: string;
    metadata?: Partial<SourceRasterMetadata>;
  } | null>(null);

  // Zero-guesswork Material + Thickness + Machine Preset (Default: 2.0mm Mild Steel — Fiber Laser)
  const initialCamPreset = useMemo(
    () =>
      resolveSheetCamPreset(
        DEFAULT_SHEET_MATERIAL_ID,
        DEFAULT_SHEET_THICKNESS_MM,
        DEFAULT_MACHINE_ID,
      ),
    [],
  );

  const [materialId, setMaterialId] = useState<SheetMaterialId>(DEFAULT_SHEET_MATERIAL_ID);
  const [thicknessMm, setThicknessMm] = useState<number>(DEFAULT_SHEET_THICKNESS_MM);
  const [machineId, setMachineId] = useState<MachineProfileId>(DEFAULT_MACHINE_ID);

  // Vectorizer & CAM parameters (auto-populated from Material+Thickness+Machine, editable in Advanced CAM Tuning)
  const [mode, setMode] = useState<EngineMode>('auto');
  const [targetWidthMm, setTargetWidthMm] = useState<number>(500);
  const [kerfMm, setKerfMm] = useState<number>(initialCamPreset.kerfMm);
  const [feedRateMmMin, setFeedRateMmMin] = useState<number>(initialCamPreset.feedRateMmMin);
  const [pierceDelayS, setPierceDelayS] = useState<number>(initialCamPreset.pierceDelayS);
  const [leadInType, setLeadInType] = useState<LeadInType>(initialCamPreset.leadInType);
  const [leadInLengthMm, setLeadInLengthMm] = useState<number>(initialCamPreset.leadInLengthMm);
  const [leadOutLengthMm, setLeadOutLengthMm] = useState<number>(initialCamPreset.leadOutLengthMm);
  const [cutOrder, setCutOrder] = useState<CutOrderMode>('score_inner_outer');
  const [postProcessor, setPostProcessor] = useState<PostProcessorId>(initialCamPreset.postProcessor);
  const [minBridgeMm, setMinBridgeMm] = useState<number>(initialCamPreset.minBridgeMm);
  const [minHoleMm, setMinHoleMm] = useState<number>(initialCamPreset.minHoleMm);
  const [tabsEnabled, setTabsEnabled] = useState<boolean>(false);
  const [tabWidthMm, setTabWidthMm] = useState<number>(1.0);
  const [dxfVersion, setDxfVersion] = useState<DxfVersion>('R14');
  const [sheetWidthMm, setSheetWidthMm] = useState<number>(1250);
  const [sheetHeightMm, setSheetHeightMm] = useState<number>(2500);

  const [angleSnap, setAngleSnap] = useState<boolean>(true);
  const [snapHoleDiameters, setSnapHoleDiameters] = useState<boolean>(true);
  const [autoGridSnap, setAutoGridSnap] = useState<boolean>(true);
  const [hollowStrokeDetection, setHollowStrokeDetection] = useState<boolean>(true);
  const [contourFilter, setContourFilter] = useState<ContourFilterMode>('all');
  const [skipContourView, setSkipContourView] = useState<boolean>(false);
  const [normalizeRepeatedShapes, setNormalizeRepeatedShapes] = useState<boolean>(false);
  const [enablePatternEngine, setEnablePatternEngine] = useState<boolean>(true);
  const [disabledPatternGroupIds, setDisabledPatternGroupIds] = useState<string[]>([]);
  const [symmetryMode, setSymmetryMode] = useState<SymmetryMode>('none');
  const [sharpenMode, setSharpenMode] = useState<SharpenMode>('off');

  // Inspection & export UI state (Advanced drawer closed by default)
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [inspectTab, setInspectTab] = useState<'side_by_side' | 'overlay' | 'toolpath_sim' | 'svg_xml'>(
    'side_by_side',
  );
  const [dualViewMode, setDualViewMode] = useState<DualViewMode>('centerline');
  const [overlayOpacity, setOverlayOpacity] = useState<number>(0.85);
  const [showOuter, setShowOuter] = useState<boolean>(true);
  const [showPockets, setShowPockets] = useState<boolean>(true);
  const [showScore, setShowScore] = useState<boolean>(true);
  const [showHazards, setShowHazards] = useState<boolean>(true);
  const [showNodes, setShowNodes] = useState<boolean>(false);
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [exportView, setExportView] = useState<ExportViewId>('active');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Pack & Job Sheet Metadata
  const [packTitle, setPackTitle] = useState<string>('');
  const [drawingNumber, setDrawingNumber] = useState<string>('VF-0001');
  const [finish, setFinish] = useState<string>(initialCamPreset.finish);
  const [tolerances, setTolerances] = useState<string>('ISO 2768-mK (±0.10 mm)');
  const [customNotes, setCustomNotes] = useState<string>('');
  const [packingStatus, setPackingStatus] = useState<'idle' | 'pdf' | 'job' | 'zip'>('idle');

  const applyMaterialMachinePreset = useCallback(
    (nextMat: SheetMaterialId, nextThk: number, nextMach?: MachineProfileId) => {
      const matSpec = SHEET_MATERIALS[nextMat];
      const validThk = matSpec.thicknessesMm.includes(nextThk)
        ? nextThk
        : matSpec.thicknessesMm.includes(2.0)
          ? 2.0
          : matSpec.thicknessesMm[0];
      const resolvedMach = nextMach ?? matSpec.recommendedMachine;
      const cfg = resolveSheetCamPreset(nextMat, validThk, resolvedMach);

      setMaterialId(cfg.materialId);
      setThicknessMm(cfg.thicknessMm);
      setMachineId(cfg.machineId);
      setKerfMm(cfg.kerfMm);
      setFeedRateMmMin(cfg.feedRateMmMin);
      setPierceDelayS(cfg.pierceDelayS);
      setLeadInType(cfg.leadInType);
      setLeadInLengthMm(cfg.leadInLengthMm);
      setLeadOutLengthMm(cfg.leadOutLengthMm);
      setPostProcessor(cfg.postProcessor);
      setMinBridgeMm(cfg.minBridgeMm);
      setMinHoleMm(cfg.minHoleMm);
      setFinish(cfg.finish);
    },
    [],
  );

  const [result, setResult] = useState<CncVectorResult | null>(null);
  const [isVectorizing, setIsVectorizing] = useState<boolean>(true);

  const workerRef = useRef<Worker | null>(null);
  const nextReqIdRef = useRef<number>(1);
  const latestVecReqIdRef = useRef<number>(0);
  const lastSentRasterKeyRef = useRef<string | null>(null);
  const lastPreCleanupSentKeyRef = useRef<string | null>(null);
  const lastWidthTriggeredRef = useRef<number>(targetWidthMm);
  const pendingVecRetryRef = useRef<{
    reqId: number;
    rasterKey: string;
    source: RasterBuffer;
    targetWidthMm: number;
    mode: EngineMode;
    options: VectorizeOptions;
  } | null>(null);
  const precleanupPendingsRef = useRef<
    Map<
      number,
      {
        resolve: (res: PreCleanupResult) => void;
        reject: (err: Error) => void;
        rawRaster: RasterBuffer;
        rawRasterKey: string;
        options: PreCleanupOptions;
      }
    >
  >(new Map());
  const ownedBlobUrlsRef = useRef<Set<string>>(new Set());
  const uploadSeqRef = useRef<number>(1);

  const registerOwnedBlobUrl = useCallback((url: string) => {
    if (url.startsWith('blob:')) {
      ownedBlobUrlsRef.current.add(url);
    }
  }, []);

  useEffect(() => {
    const activeSet = new Set<string>([
      sourcePreviewUrl,
      rawUneditedPreviewUrl,
      pendingUpload?.previewUrl ?? '',
    ]);
    for (const url of Array.from(ownedBlobUrlsRef.current)) {
      if (!activeSet.has(url)) {
        URL.revokeObjectURL(url);
        ownedBlobUrlsRef.current.delete(url);
      }
    }
  }, [sourcePreviewUrl, rawUneditedPreviewUrl, pendingUpload]);

  useEffect(() => {
    return () => {
      for (const url of ownedBlobUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      ownedBlobUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (typeof Worker === 'undefined') return;
    const worker = new Worker(new URL('../workers/vectorizeWorker.ts', import.meta.url), {
      type: 'module',
    });
    workerRef.current = worker;

    worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const msg = ev.data;
      if (!msg) return;

      if (msg.type === 'vectorize_result') {
        if (msg.reqId !== latestVecReqIdRef.current) return;
        pendingVecRetryRef.current = null;
        setResult(msg.result);
        setErrorMsg(null);
        setIsVectorizing(false);
        return;
      }

      if (msg.type === 'vectorize_error') {
        if (msg.reqId !== latestVecReqIdRef.current) return;
        if (msg.missingRasterCache && pendingVecRetryRef.current?.reqId === msg.reqId) {
          const retry = pendingVecRetryRef.current;
          pendingVecRetryRef.current = null;
          lastSentRasterKeyRef.current = retry.rasterKey;
          const retryPayload: WorkerRequest = {
            type: 'vectorize',
            reqId: retry.reqId,
            rasterKey: retry.rasterKey,
            source: retry.source,
            targetWidthMm: retry.targetWidthMm,
            mode: retry.mode,
            options: retry.options,
          };
          worker.postMessage(retryPayload);
          return;
        }
        pendingVecRetryRef.current = null;
        setErrorMsg(msg.error || 'Vectorization error');
        setIsVectorizing(false);
        return;
      }

      if (msg.type === 'precleanup_result') {
        const entry = precleanupPendingsRef.current.get(msg.reqId);
        if (!entry) return;
        precleanupPendingsRef.current.delete(msg.reqId);
        entry.resolve(msg.result);
        return;
      }

      if (msg.type === 'precleanup_error') {
        const entry = precleanupPendingsRef.current.get(msg.reqId);
        if (!entry) return;
        if (msg.missingRasterCache) {
          const retryReq: WorkerRequest = {
            type: 'precleanup',
            reqId: msg.reqId,
            rawRasterKey: entry.rawRasterKey,
            rawRaster: entry.rawRaster,
            options: entry.options,
          };
          worker.postMessage(retryReq);
          return;
        }
        precleanupPendingsRef.current.delete(msg.reqId);
        entry.reject(new Error(msg.error || 'Pre-cleanup error'));
      }
    };

    worker.onerror = (err) => {
      setErrorMsg(err.message || 'Background vectorization worker failed.');
      setIsVectorizing(false);
    };

    return () => {
      for (const [, pending] of precleanupPendingsRef.current) {
        pending.reject(new Error('Worker terminated'));
      }
      precleanupPendingsRef.current.clear();
      worker.terminate();
      workerRef.current = null;
      lastSentRasterKeyRef.current = null;
      lastPreCleanupSentKeyRef.current = null;
    };
  }, []);

  const vectorizeOptions = useMemo<VectorizeOptions>(
    () => ({
      angleSnap,
      snapHoleDiameters,
      autoGridSnap,
      hollowStrokeDetection,
      contourFilter,
      skipContourView,
      normalizeRepeatedShapes,
      enablePatternEngine,
      disabledPatternGroupIds,
      symmetryMode,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      preserveNativeResolution: true,
      sharpenMode,
      sourceMetadata,
    }),
    [
      angleSnap,
      snapHoleDiameters,
      autoGridSnap,
      hollowStrokeDetection,
      contourFilter,
      skipContourView,
      normalizeRepeatedShapes,
      enablePatternEngine,
      disabledPatternGroupIds,
      symmetryMode,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      sharpenMode,
      sourceMetadata,
    ],
  );

  useEffect(() => {
    const safeWidth = Math.max(5, targetWidthMm);
    const widthChangedOnly = lastWidthTriggeredRef.current !== safeWidth;
    lastWidthTriggeredRef.current = safeWidth;
    const debounceMs = widthChangedOnly && result ? 80 : 0;

    setIsVectorizing(true);
    const timer = window.setTimeout(() => {
      const worker = workerRef.current;
      if (!worker) {
        try {
          setErrorMsg(null);
          const syncRes = vectorizeCncRaster(sourceRaster, safeWidth, mode, undefined, vectorizeOptions);
          setResult(syncRes);
        } catch (err) {
          setErrorMsg(err instanceof Error ? err.message : 'Vectorization error');
        } finally {
          setIsVectorizing(false);
        }
        return;
      }

      const reqId = nextReqIdRef.current++;
      latestVecReqIdRef.current = reqId;
      const needsSourceTransfer = lastSentRasterKeyRef.current !== rasterKey;
      if (needsSourceTransfer) {
        lastSentRasterKeyRef.current = rasterKey;
      }
      pendingVecRetryRef.current = {
        reqId,
        rasterKey,
        source: sourceRaster,
        targetWidthMm: safeWidth,
        mode,
        options: vectorizeOptions,
      };
      const payload: WorkerRequest = {
        type: 'vectorize',
        reqId,
        rasterKey,
        source: needsSourceTransfer ? sourceRaster : null,
        targetWidthMm: safeWidth,
        mode,
        options: vectorizeOptions,
      };
      worker.postMessage(payload);
    }, debounceMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [sourceRaster, rasterKey, targetWidthMm, mode, vectorizeOptions]);

  const runPreCleanupAsync = useCallback(
    (
      rawRaster: RasterBuffer,
      rawKey: string,
      options: PreCleanupOptions = DEFAULT_PRE_CLEANUP_OPTIONS,
    ): Promise<PreCleanupResult> => {
      const worker = workerRef.current;
      if (!worker) {
        return Promise.resolve(runPreCleanupPipeline(rawRaster, options));
      }
      const reqId = nextReqIdRef.current++;
      const needsSource = lastPreCleanupSentKeyRef.current !== rawKey;
      if (needsSource) {
        lastPreCleanupSentKeyRef.current = rawKey;
      }
      return new Promise<PreCleanupResult>((resolve, reject) => {
        precleanupPendingsRef.current.set(reqId, {
          resolve,
          reject,
          rawRaster,
          rawRasterKey: rawKey,
          options,
        });
        const payload: WorkerRequest = {
          type: 'precleanup',
          reqId,
          rawRasterKey: rawKey,
          rawRaster: needsSource ? rawRaster : null,
          options,
        };
        worker.postMessage(payload);
      });
    },
    [],
  );

  useEffect(() => {
    if (result) {
      (window as unknown as Record<string, unknown>).__VECTORFORGE_DEBUG__ = {
        sourceDiagnostic: result.sourceDiagnostic ?? null,
        tilingSummary: result.tilingSummary ?? null,
        regionalAnalysis: result.regionalAnalysis ?? null,
        resolvedMode: result.resolvedMode,
        widthMm: result.widthMm,
        heightMm: result.heightMm,
        outerCount: result.outerCount,
        holeCount: result.holeCount,
        featureCount: result.featureCount,
        lineCount: result.lineCount,
        circleCount: result.circleCount,
        arcCount: result.arcCount,
        bezierCount: result.bezierCount,
      };
    }
  }, [result]);

  useEffect(() => {
    if (result?.dualView?.available) {
      setDualViewMode(result.dualView.defaultView);
    }
  }, [result?.resolvedMode, sourceName, skipContourView]);

  const exportOptions = useMemo(
    () => getAvailableExportViews(result, dualViewMode),
    [result, dualViewMode],
  );

  useEffect(() => {
    const activeOpt = exportOptions.find((opt) => opt.id === exportView);
    if (activeOpt && !activeOpt.available) {
      setExportView('active');
    }
  }, [exportOptions, exportView]);

  const activeSvg = useMemo(() => {
    if (!result) return '';
    if (result.dualView?.available) {
      if (dualViewMode === 'centerline') return result.dualView.centerlineSvg;
      if (dualViewMode === 'contour') return result.dualView.contourSvg;
    }
    return result.svg;
  }, [result, dualViewMode]);

  const activeDocument = useMemo(() => {
    if (!result) return null;
    if (result.dualView?.available) {
      if (dualViewMode === 'centerline') {
        return result.dualView.centerlineDocument ?? result.centerlineDocument ?? result.document ?? null;
      }
      if (dualViewMode === 'contour') {
        return result.dualView.contourDocument ?? result.contourDocument ?? result.document ?? null;
      }
    }
    return result.document ?? null;
  }, [result, dualViewMode]);

  const resolvedExport = useMemo(() => {
    if (!result) return null;
    return resolveExportViewPayload({
      exportView,
      dualViewMode,
      result,
    });
  }, [exportView, dualViewMode, result]);

  const camPlan = useMemo(() => {
    if (!resolvedExport) return null;
    return planSheetCamToolpath(resolvedExport.document ?? resolvedExport.svg, {
      materialId,
      thicknessMm,
      machineId,
      kerfMm,
      feedRateMmMin,
      pierceDelayS,
      leadInType,
      leadInLengthMm,
      leadOutLengthMm,
      cutOrder,
      minHoleMm,
      minBridgeMm,
      postProcessor,
      tabsEnabled,
      tabWidthMm,
      sheetWidthMm,
      sheetHeightMm,
    });
  }, [
    resolvedExport,
    materialId,
    thicknessMm,
    machineId,
    kerfMm,
    feedRateMmMin,
    pierceDelayS,
    leadInType,
    leadInLengthMm,
    leadOutLengthMm,
    cutOrder,
    minHoleMm,
    minBridgeMm,
    postProcessor,
    tabsEnabled,
    tabWidthMm,
    sheetWidthMm,
    sheetHeightMm,
  ]);

  const camSvgOutput = useMemo(() => {
    if (camPlan) return exportCamPlanToSvg(camPlan);
    return resolvedExport?.svg ?? '';
  }, [camPlan, resolvedExport]);

  const handleSampleChange = (id: string) => {
    const sample = SAMPLE_FIXTURES.find((s) => s.id === id);
    if (!sample) return;
    setSelectedSampleId(sample.id);
    setSourceName(sample.name);
    const buf = sample.buildBuffer();
    const url = rasterBufferToDataUrl(buf);
    const key = `sample:${sample.id}`;
    setSourceRaster(buf);
    setRasterKey(key);
    setSourcePreviewUrl(url);
    setRawUneditedRaster(buf);
    setRawRasterKey(key);
    setRawUneditedPreviewUrl(url);
    setSourceMetadata(undefined);
    setDisabledPatternGroupIds([]);
    setExportView('active');
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const { raster, previewUrl, metadata } = await fileToRasterBuffer(file);
      registerOwnedBlobUrl(previewUrl);
      const nextKey = `upload:${uploadSeqRef.current++}:${file.name}:${raster.width}x${raster.height}`;
      setPendingUpload({
        fileName: file.name.replace(/\.[^.]+$/, ''),
        rasterKey: nextKey,
        raster,
        previewUrl,
        metadata,
      });
      setCleanupModalMode('handoff');
      setCleanupModalOpen(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not read image');
    }
  };

  const handleSendDirectFromModal = () => {
    if (pendingUpload) {
      setSelectedSampleId('');
      setSourceName(pendingUpload.fileName);
      setSourceRaster(pendingUpload.raster);
      setRasterKey(pendingUpload.rasterKey);
      setSourcePreviewUrl(pendingUpload.previewUrl);
      setRawUneditedRaster(pendingUpload.raster);
      setRawRasterKey(pendingUpload.rasterKey);
      setRawUneditedPreviewUrl(pendingUpload.previewUrl);
      setSourceMetadata(pendingUpload.metadata);
      setPendingUpload(null);
    } else {
      setSourceRaster(rawUneditedRaster);
      setRasterKey(rawRasterKey);
      setSourcePreviewUrl(rawUneditedPreviewUrl);
    }
    setDisabledPatternGroupIds([]);
    setExportView('active');
    setCleanupModalOpen(false);
  };

  const handleSendCleanedFromModal = (cleanedRaster: RasterBuffer, cleanedPreviewUrl: string) => {
    registerOwnedBlobUrl(cleanedPreviewUrl);
    const cleanedKey = `cleaned:${uploadSeqRef.current++}:${cleanedRaster.width}x${cleanedRaster.height}`;
    if (pendingUpload) {
      setSelectedSampleId('');
      setSourceName(pendingUpload.fileName);
      setRawUneditedRaster(pendingUpload.raster);
      setRawRasterKey(pendingUpload.rasterKey);
      setRawUneditedPreviewUrl(pendingUpload.previewUrl);
      setSourceMetadata(pendingUpload.metadata);
      setPendingUpload(null);
    }
    setSourceRaster(cleanedRaster);
    setRasterKey(cleanedKey);
    setSourcePreviewUrl(cleanedPreviewUrl);
    setDisabledPatternGroupIds([]);
    setExportView('active');
    setCleanupModalOpen(false);
  };

  const legacyPresetId =
    machineId === 'cnc_plasma' ? 'plasma' : machineId === 'waterjet' ? 'custom' : 'laser';

  const currentPackSpecs = useMemo<VectorForgePackSpecs>(
    () => ({
      partTitle: packTitle.trim() || sourceName,
      drawingNumber,
      material: SHEET_MATERIALS[materialId].name,
      thicknessMm,
      finish,
      tolerances,
      preset: legacyPresetId,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      customNotes,
    }),
    [
      packTitle,
      sourceName,
      drawingNumber,
      materialId,
      thicknessMm,
      finish,
      tolerances,
      legacyPresetId,
      kerfMm,
      minBridgeMm,
      minHoleMm,
      customNotes,
    ],
  );

  const handleDownload = (ext: 'svg' | 'dxf' | 'nc') => {
    if (!result || !resolvedExport) return;
    const baseTitle = packTitle.trim() || sourceName;
    if (ext === 'nc') {
      if (!camPlan) return;
      const ncName = `${baseTitle}-${Math.round(result.widthMm)}mm-${machineId}.nc`;
      triggerTextDownload(camPlan.gcode, ncName, 'text/plain');
      return;
    }
    const filename = buildExportFilename(baseTitle, result.widthMm, resolvedExport.suffix, ext);
    if (ext === 'svg') {
      const svgOut = camPlan ? exportCamPlanToSvg(camPlan) : resolvedExport.svg;
      triggerTextDownload(svgOut, filename, 'image/svg+xml');
    } else {
      const dxf = camPlan
        ? exportCamPlanToDxf(camPlan, dxfVersion)
        : resolvedExport.document
          ? exportVectorDocumentToDxf(resolvedExport.document, dxfVersion)
          : exportCncSvgToDxf(resolvedExport.svg, dxfVersion);
      triggerTextDownload(dxf, filename, 'application/dxf');
    }
  };

  const handleDownloadBoxSvgOrDxf = (
    svgXml: string,
    suffix: string,
    ext: 'svg' | 'dxf',
    doc?: VectorDocument | null,
  ) => {
    if (!result || !svgXml) return;
    const baseTitle = packTitle.trim() || sourceName;
    const filename = buildExportFilename(baseTitle, result.widthMm, suffix, ext);
    if (ext === 'svg') {
      triggerTextDownload(svgXml, filename, 'image/svg+xml');
    } else {
      const dxf = doc
        ? exportVectorDocumentToDxf(doc, dxfVersion)
        : exportCncSvgToDxf(svgXml, dxfVersion);
      triggerTextDownload(dxf, filename, 'application/dxf');
    }
  };

  const handleDownloadSourceRasterPng = async () => {
    try {
      const pngBlob = await rasterBufferToPngBlob(sourceRaster);
      const baseTitle = (packTitle.trim() || sourceName || 'source-raster').replace(/\s+/g, '-');
      triggerBlobDownload(
        pngBlob,
        `${baseTitle}-${sourceRaster.width}x${sourceRaster.height}px.png`,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Source raster download failed.');
    }
  };

  const handleDownloadSummary = () => {
    if (!result) return;
    const packData = buildVectorForgePackData({
      sourceName,
      result,
      specs: currentPackSpecs,
    });
    triggerTextDownload(
      packData.readmeTxt,
      `${packData.partSlug}-${Math.round(result.widthMm)}mm-machinist-summary.txt`,
      'text/plain',
    );
  };

  const handleDownloadJobSheetPdf = async () => {
    if (!result || !camPlan || packingStatus !== 'idle') return;
    setPackingStatus('job');
    setErrorMsg(null);
    try {
      const refBytes = await rasterBufferToPngBytes(sourceRaster);
      const { pdfBytes, filename } = await generateVectorForgeJobSheetPdfBytes({
        sourceName,
        result,
        specs: currentPackSpecs,
        camPlan,
        referencePngBytes: refBytes,
      });
      triggerBlobDownload(
        new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        filename,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Job Sheet PDF generation failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const handleDownloadPdf = async () => {
    if (!result || packingStatus !== 'idle') return;
    setPackingStatus('pdf');
    setErrorMsg(null);
    try {
      const refBytes = await rasterBufferToPngBytes(sourceRaster);
      const { pdfBytes, filename } = await generateVectorForgePdfBytes({
        sourceName,
        result,
        specs: currentPackSpecs,
        referencePngBytes: refBytes,
      });
      triggerBlobDownload(
        new Blob([pdfBytes.buffer as ArrayBuffer], { type: 'application/pdf' }),
        filename,
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'PDF generation failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const handleDownloadFullPack = async () => {
    if (!result || packingStatus !== 'idle') return;
    setPackingStatus('zip');
    setErrorMsg(null);
    try {
      const refBytes = await rasterBufferToPngBytes(sourceRaster);
      const { zipBlob, zipFilename } = await generateVectorForgeFullPack({
        sourceName,
        result,
        specs: currentPackSpecs,
        referencePngBytes: refBytes,
        exportView,
        dualViewMode,
        camPlan: camPlan ?? undefined,
      });
      triggerBlobDownload(zipBlob, zipFilename);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Pack export failed.');
    } finally {
      setPackingStatus('idle');
    }
  };

  const anchorNodes = useMemo(() => {
    if (!showNodes || !activeSvg) return [];
    const doc = activeDocument ?? importSvgToVectorDocument(activeSvg);
    return extractAnchorNodesFromDocument(doc, 0.04, 1200);
  }, [showNodes, activeSvg, activeDocument]);

  const layerToggleClasses = [
    !showOuter ? 'vf-hide-outer' : '',
    !showPockets ? 'vf-hide-pockets' : '',
    !showScore ? 'vf-hide-score' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const currentMaterialSpec = SHEET_MATERIALS[materialId];

  return (
    <div
      data-testid="vectorforge-original-workbench"
      className="h-screen w-screen overflow-hidden flex flex-col bg-[#F7F7F8] dark:bg-[#0B0F17] text-[#111827] dark:text-[#F3F4F6]"
    >
      <input
        ref={uploadRef}
        type="file"
        accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Minimal Top Workbench Bar */}
      <header className="min-h-12 px-3 py-1.5 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap xl:flex-nowrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 shrink-0">
          <div className="flex items-center gap-1.5">
            <span className="font-semibold text-[13.5px] tracking-tight">VectorForge</span>
          </div>

          <button
            type="button"
            onClick={onExitToTechDraw}
            data-testid="toggle-to-techdraw"
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-transparent border border-[#E5E7EB] dark:border-[#2A3342] text-[11px] font-medium text-[#6B7280] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] cursor-pointer whitespace-nowrap"
            title="Open shelved TechDraw CNC workspace"
          >
            <span>TechDraw</span>
          </button>
        </div>

        {/* Center: Source + Material/Thickness/Machine Preset + Width + Advanced Drawer Toggle */}
        <div className="flex flex-wrap xl:flex-nowrap items-center gap-1.5 min-w-0">
          <select
            aria-label="VectorForge sample fixture"
            value={selectedSampleId}
            onChange={(e) => handleSampleChange(e.target.value)}
            className="h-7 max-w-[128px] px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer truncate"
          >
            <option value="" disabled>
              {selectedSampleId ? 'Select sample...' : `Uploaded: ${sourceName}`}
            </option>
            {SAMPLE_FIXTURES.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={() => uploadRef.current?.click()}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[11.5px] font-medium hover:opacity-90 cursor-pointer whitespace-nowrap"
          >
            <Upload className="w-3 h-3" />
            <span>Upload</span>
          </button>

          {/* One-Click Material + Thickness + Machine Presets */}
          <div className="inline-flex items-center rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] h-7 overflow-hidden">
            <select
              aria-label="Sheet material"
              data-testid="vf-material-select"
              value={materialId}
              onChange={(e) =>
                applyMaterialMachinePreset(e.target.value as SheetMaterialId, thicknessMm)
              }
              className="h-full max-w-[132px] px-1.5 bg-transparent text-[11.5px] font-medium text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer border-r border-[#E5E7EB] dark:border-[#2A3342] truncate"
            >
              {Object.values(SHEET_MATERIALS).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <select
              aria-label="Sheet thickness"
              data-testid="vf-thickness-select"
              value={thicknessMm}
              onChange={(e) =>
                applyMaterialMachinePreset(materialId, parseFloat(e.target.value), machineId)
              }
              className="h-full px-1.5 bg-transparent font-mono text-[11px] font-semibold text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer border-r border-[#E5E7EB] dark:border-[#2A3342]"
            >
              {currentMaterialSpec.thicknessesMm.map((t) => (
                <option key={t} value={t}>
                  {t.toFixed(1)}mm
                </option>
              ))}
            </select>
            <select
              aria-label="Cutting machine profile"
              data-testid="vf-machine-select"
              value={machineId}
              onChange={(e) =>
                applyMaterialMachinePreset(
                  materialId,
                  thicknessMm,
                  e.target.value as MachineProfileId,
                )
              }
              className="h-full px-1.5 bg-transparent text-[11.5px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer"
            >
              {Object.values(MACHINE_PROFILES).map((mp) => (
                <option key={mp.id} value={mp.id}>
                  {mp.shortLabel}
                </option>
              ))}
            </select>
          </div>

          <label className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px]">
            <span className="text-[#6B7280] dark:text-[#9CA3AF]">W:</span>
            <input
              type="number"
              min="5"
              step="5"
              value={targetWidthMm}
              onChange={(e) => {
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v) && v > 0) setTargetWidthMm(v);
              }}
              aria-label="Target width in millimeters"
              className="w-14 bg-transparent text-[#111827] dark:text-[#F3F4F6] font-semibold outline-none"
            />
            <span className="text-[#6B7280] dark:text-[#9CA3AF]">mm</span>
          </label>

          <button
            type="button"
            data-testid="vf-options-toggle"
            onClick={() => setSettingsOpen((v) => !v)}
            aria-expanded={settingsOpen}
            aria-label="Advanced CAM Tuning"
            title="Advanced CAM Tuning"
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer whitespace-nowrap"
          >
            <SlidersHorizontal className="w-3.5 h-3.5" />
            <span>CAM Tuning</span>
            {settingsOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>

        {/* Right: Direct Machine Exports + Dark Mode */}
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => handleDownload('svg')}
            disabled={!result}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            <FileSpreadsheet className="w-3 h-3" />
            <span>SVG</span>
          </button>

          <button
            type="button"
            onClick={() => handleDownload('dxf')}
            disabled={!result}
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            <Download className="w-3 h-3" />
            <span>DXF</span>
          </button>

          <button
            type="button"
            data-testid="vf-download-gcode"
            onClick={() => handleDownload('nc')}
            disabled={!camPlan}
            title="Download G21 mm G-Code (.nc) with kerf compensation and scrap-side lead-ins"
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer whitespace-nowrap"
          >
            <Cpu className="w-3 h-3" />
            <span>G-Code</span>
          </button>

          <button
            type="button"
            data-testid="vf-download-job-pdf"
            onClick={handleDownloadJobSheetPdf}
            disabled={!camPlan || packingStatus !== 'idle'}
            title="Download 1-page printable Operator Shop Setup & Job Sheet PDF"
            className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {packingStatus === 'job' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <FileText className="w-3 h-3" />
            )}
            <span>Job PDF</span>
          </button>

          <button
            type="button"
            data-testid="vf-download-pack"
            onClick={handleDownloadFullPack}
            disabled={!result || packingStatus !== 'idle'}
            title="Download complete Operator Job Pack ZIP (DXF, G-Code .nc, SVG, Job Sheet PDF, Drawing PDF & Summary)"
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] font-mono text-[11px] font-medium hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {packingStatus === 'zip' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Archive className="w-3 h-3" />
            )}
            <span>Full Pack</span>
          </button>

          <button
            type="button"
            data-testid="vf-theme-toggle"
            onClick={onToggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            title={theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
            className="w-7 h-7 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] flex items-center justify-center text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
          >
            {theme === 'dark' ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          </button>
        </div>
      </header>

      {/* Collapsible Advanced CAM Tuning Drawer (Closed by Default) */}
      {settingsOpen && (
        <div
          data-testid="vf-advanced-cam-drawer"
          className="px-4 py-3 bg-[#FFFFFF] dark:bg-[#121824] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-2.5 text-[12px] shrink-0"
        >
          {/* Row 1: CAM Cutting & Lead-In Tuning */}
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <span className="text-[#6B7280] dark:text-[#9CA3AF] font-semibold">CAM RULES:</span>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Kerf</span>
                <input
                  type="number"
                  data-testid="vf-cam-kerf"
                  step="0.01"
                  min="0"
                  value={kerfMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v >= 0) setKerfMm(v);
                  }}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Feed</span>
                <input
                  type="number"
                  data-testid="vf-cam-feed"
                  step="100"
                  min="50"
                  value={feedRateMmMin}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v > 0) setFeedRateMmMin(v);
                  }}
                  className="w-20 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm/m</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Pierce</span>
                <input
                  type="number"
                  data-testid="vf-cam-pierce"
                  step="0.05"
                  min="0"
                  value={pierceDelayS}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v >= 0) setPierceDelayS(v);
                  }}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">s</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Lead-In</span>
                <select
                  data-testid="vf-cam-leadin-type"
                  value={leadInType}
                  onChange={(e) => setLeadInType(e.target.value as LeadInType)}
                  className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                >
                  <option value="arc">Arc</option>
                  <option value="linear">Linear</option>
                </select>
                <input
                  type="number"
                  data-testid="vf-cam-leadin-len"
                  step="0.2"
                  min="0.2"
                  value={leadInLengthMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v >= 0) setLeadInLengthMm(v);
                  }}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Lead-Out</span>
                <input
                  type="number"
                  data-testid="vf-cam-leadout-len"
                  step="0.2"
                  min="0"
                  value={leadOutLengthMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v >= 0) setLeadOutLengthMm(v);
                  }}
                  className="w-16 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
                <span className="text-[#6B7280]">mm</span>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Order</span>
                <select
                  aria-label="Cut order"
                  data-testid="vf-cam-cut-order"
                  value={cutOrder}
                  onChange={(e) => setCutOrder(e.target.value as CutOrderMode)}
                  className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                >
                  <option value="score_inner_outer">Score → Inner → Outer</option>
                  <option value="inner_outer_score">Inner → Outer → Score</option>
                  <option value="shortest_path">Shortest Path</option>
                </select>
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">Bridge</span>
                <input
                  type="number"
                  data-testid="vf-cam-bridge"
                  step="0.1"
                  min="0.1"
                  value={minBridgeMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v > 0) setMinBridgeMm(v);
                  }}
                  className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
              </label>
              <label className="flex items-center gap-1">
                <span className="text-[#6B7280] dark:text-[#9CA3AF]">MinØ</span>
                <input
                  type="number"
                  data-testid="vf-cam-minhole"
                  step="0.1"
                  min="0.1"
                  value={minHoleMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v > 0) setMinHoleMm(v);
                  }}
                  className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] tabular-nums"
                />
              </label>
              <label className="inline-flex items-center gap-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={tabsEnabled}
                  onChange={(e) => setTabsEnabled(e.target.checked)}
                  className="accent-[#111827] dark:accent-[#F3F4F6]"
                />
                <span>Tabs</span>
              </label>
              {tabsEnabled && (
                <input
                  type="number"
                  step="0.2"
                  min="0.4"
                  value={tabWidthMm}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v) && v > 0.2) setTabWidthMm(v);
                  }}
                  aria-label="Tab width mm"
                  className="w-11 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                />
              )}
              <select
                aria-label="Post-processor"
                value={postProcessor}
                onChange={(e) => setPostProcessor(e.target.value as PostProcessorId)}
                className="max-w-[190px] px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] truncate"
              >
                {POST_PROCESSOR_OPTIONS.map((pp) => (
                  <option key={pp.id} value={pp.id}>
                    {pp.label}
                  </option>
                ))}
              </select>
              <select
                aria-label="DXF Version"
                value={dxfVersion}
                onChange={(e) => setDxfVersion(e.target.value as DxfVersion)}
                className="px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              >
                <option value="R14">DXF R14</option>
                <option value="R12">DXF R12</option>
                <option value="R2010">DXF R2010</option>
              </select>
            </div>

          {/* Row 2: Vectorizer Engine Modes & Sheet Bounds */}
          <div className="flex flex-wrap items-center gap-2 text-[11px] pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B]">
            <select
              aria-label="VectorForge tracing mode"
              value={mode}
              onChange={(e) => setMode(e.target.value as EngineMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px]"
            >
              <option value="auto">Mode: Auto</option>
              <option value="cad_centerline">Mode: CAD Centerline</option>
              <option value="polygonal_fretwork">Mode: Polygonal Fretwork</option>
              <option value="organic_curve">Mode: Organic Curve</option>
              <option value="contour_logo">Mode: Contour / Fill</option>
            </select>
            <label className="inline-flex items-center gap-1 font-mono text-[11px]">
              <span className="text-[#6B7280]">Sheet:</span>
              <input
                type="number"
                value={sheetWidthMm}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v > 10) setSheetWidthMm(v);
                }}
                className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              />
              <span>×</span>
              <input
                type="number"
                value={sheetHeightMm}
                onChange={(e) => {
                  const v = parseFloat(e.target.value);
                  if (Number.isFinite(v) && v > 10) setSheetHeightMm(v);
                }}
                className="w-14 px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
              />
              <span className="text-[#6B7280]">mm</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={hollowStrokeDetection}
                onChange={(e) => setHollowStrokeDetection(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Hollow Text Collapse</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={angleSnap}
                onChange={(e) => setAngleSnap(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>CAD Angle Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={snapHoleDiameters}
                onChange={(e) => setSnapHoleDiameters(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Metric Hole Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={autoGridSnap}
                onChange={(e) => setAutoGridSnap(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Auto-Grid Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-skip-contour-toggle"
                checked={skipContourView}
                onChange={(e) => setSkipContourView(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Skip Contour View</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-repeat-shape-toggle"
                checked={normalizeRepeatedShapes}
                onChange={(e) => setNormalizeRepeatedShapes(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Repeat Shape Snap</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                data-testid="vf-pattern-engine-toggle"
                checked={enablePatternEngine}
                onChange={(e) => setEnablePatternEngine(e.target.checked)}
                className="accent-[#111827] dark:accent-[#F3F4F6]"
              />
              <span>Pattern Engine</span>
            </label>
            <select
              aria-label="Contour filter"
              data-testid="vf-contour-filter"
              value={contourFilter}
              onChange={(e) => setContourFilter(e.target.value as ContourFilterMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="all">Contours: All</option>
              <option value="outer_only">Contours: Outer Only</option>
              <option value="inner_only">Contours: Inner Pockets Only</option>
            </select>
            <select
              aria-label="Symmetry enforcement"
              value={symmetryMode}
              onChange={(e) => setSymmetryMode(e.target.value as SymmetryMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="none">Symmetry: None</option>
              <option value="mirror_x">Symmetry: Mirror X</option>
              <option value="mirror_y">Symmetry: Mirror Y</option>
              <option value="quad_mirror">Symmetry: Quad</option>
            </select>
            <select
              aria-label="Edge sharpening mode"
              data-testid="vf-sharpen-mode"
              value={sharpenMode}
              onChange={(e) => setSharpenMode(e.target.value as SharpenMode)}
              className="px-2 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11px]"
            >
              <option value="off">Sharpen: Off (Native)</option>
              <option value="auto">Sharpen: Auto (Blur-Only)</option>
              <option value="force">Sharpen: Force</option>
            </select>
            {result?.regionalAnalysis?.patternGroups &&
              result.regionalAnalysis.patternGroups.length > 0 && (
                <div
                  data-testid="vf-pattern-groups-controls"
                  className="w-full flex flex-wrap items-center gap-2 pt-1.5 mt-1 border-t border-dashed border-[#E5E7EB] dark:border-[#232C3B]"
                >
                  <span className="font-mono text-[10px] text-[#6B7280] dark:text-[#9CA3AF]">
                    PATTERN GROUPS:
                  </span>
                  {result.regionalAnalysis.patternGroups.map((pg) => {
                    const isEnabled = !disabledPatternGroupIds.includes(pg.groupId);
                    return (
                      <label
                        key={pg.groupId}
                        className="inline-flex items-center gap-1.5 cursor-pointer px-1.5 py-0.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342]"
                      >
                        <input
                          type="checkbox"
                          data-testid={`vf-pattern-group-toggle-${pg.groupId}`}
                          checked={isEnabled}
                          onChange={(e) => {
                            const nextChecked = e.target.checked;
                            setDisabledPatternGroupIds((prev) =>
                              nextChecked
                                ? prev.filter((id) => id !== pg.groupId)
                                : prev.includes(pg.groupId)
                                  ? prev
                                  : [...prev, pg.groupId],
                            );
                          }}
                          className="accent-[#111827] dark:accent-[#F3F4F6]"
                        />
                        <span className="font-mono text-[10.5px]">
                          {pg.label} ({pg.instanceCount})
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}
          </div>

          {/* Row 3: Operator Job Pack & Reference PDF Metadata */}
          <div className="w-full pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center gap-2 text-[11.5px]">
            <span className="font-mono text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
              PACK &amp; PDF SPECS:
            </span>
            <input
              type="text"
              value={packTitle}
              onChange={(e) => setPackTitle(e.target.value)}
              placeholder={sourceName}
              aria-label="Part title"
              className="w-40 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <input
              type="text"
              value={drawingNumber}
              onChange={(e) => setDrawingNumber(e.target.value)}
              aria-label="Drawing number"
              className="w-24 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11.5px]"
            />
            <input
              list="vf-finishes-list"
              value={finish}
              onChange={(e) => setFinish(e.target.value)}
              aria-label="Surface finish"
              className="w-40 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <datalist id="vf-finishes-list">
              {STANDARD_FINISHES.map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
            <input
              type="text"
              value={tolerances}
              onChange={(e) => setTolerances(e.target.value)}
              aria-label="Tolerances"
              className="w-36 h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11.5px]"
            />
            <input
              type="text"
              value={customNotes}
              onChange={(e) => setCustomNotes(e.target.value)}
              placeholder="Optional shop notes for PDF & summary..."
              aria-label="Machinist notes"
              className="flex-1 min-w-[180px] h-7 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px]"
            />
            <button
              type="button"
              data-testid="vf-download-pdf"
              onClick={handleDownloadPdf}
              disabled={!result || packingStatus !== 'idle'}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <FileText className="w-3 h-3" />
              <span>2-Sheet PDF</span>
            </button>
            <button
              type="button"
              data-testid="vf-download-summary"
              onClick={handleDownloadSummary}
              disabled={!result}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] font-medium hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
            >
              <ScrollText className="w-3 h-3" />
              <span>Summary (.txt)</span>
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="px-4 py-2 bg-red-50 dark:bg-red-950/60 border-b border-red-200 dark:border-red-900 text-red-800 dark:text-red-200 text-[12px]">
          {errorMsg}
        </div>
      )}

      {/* Inspection Sub-Toolbar */}
      <div className="px-4 py-2 bg-[#F7F7F8] dark:bg-[#0D121B] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-0.5 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B]">
            <button
              type="button"
              onClick={() => setInspectTab('side_by_side')}
              className={`px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'side_by_side'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Side-by-Side
            </button>
            <button
              type="button"
              onClick={() => setInspectTab('overlay')}
              className={`px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'overlay'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              Overlay Diff
            </button>
            <button
              type="button"
              data-testid="vf-tab-toolpath-sim"
              onClick={() => setInspectTab('toolpath_sim')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'toolpath_sim'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              <PlayCircle className="w-3.5 h-3.5" />
              <span>Toolpath Sim</span>
            </button>
            <button
              type="button"
              data-testid="vf-tab-svg-xml"
              onClick={() => setInspectTab('svg_xml')}
              className={`inline-flex items-center gap-1 px-3 py-1 rounded-full text-[11.5px] font-medium cursor-pointer ${
                inspectTab === 'svg_xml'
                  ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                  : 'text-[#4B5563] dark:text-[#9CA3AF]'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>SVG XML</span>
            </button>
          </div>

          {result?.dualView?.available &&
            (inspectTab === 'side_by_side' || inspectTab === 'overlay') && (
              <div className="inline-flex p-0.5 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B]">
                {(['centerline', 'contour', 'split'] as const).map((dv) => (
                  <button
                    key={dv}
                    type="button"
                    onClick={() => setDualViewMode(dv)}
                    className={`px-2.5 py-1 rounded-full font-mono text-[11px] capitalize cursor-pointer ${
                      dualViewMode === dv
                        ? 'bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827]'
                        : 'text-[#4B5563] dark:text-[#9CA3AF]'
                    }`}
                  >
                    {dv === 'split' ? 'Split View' : `${dv} View`}
                  </button>
                ))}
              </div>
            )}

          {inspectTab === 'overlay' && (
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ['Outer', showOuter, () => setShowOuter((v) => !v), '#DC2626'],
                  ['Pockets', showPockets, () => setShowPockets((v) => !v), '#2563EB'],
                  ['Score', showScore, () => setShowScore((v) => !v), '#16A34A'],
                  ['Hazards', showHazards, () => setShowHazards((v) => !v), '#D97706'],
                  ['Nodes', showNodes, () => setShowNodes((v) => !v), '#111827'],
                ] as const
              ).map(([label, active, toggle, dotColor]) => (
                <button
                  key={label}
                  type="button"
                  onClick={toggle}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full font-mono text-[11px] border cursor-pointer ${
                    active
                      ? 'bg-[#FFFFFF] dark:bg-[#1B2230] border-[#111827] dark:border-[#9CA3AF] text-[#111827] dark:text-[#F3F4F6]'
                      : 'bg-transparent border-[#E5E7EB] dark:border-[#232C3B] text-[#9CA3AF]'
                  }`}
                >
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ backgroundColor: dotColor }}
                  />
                  <span>{label}</span>
                </button>
              ))}

              <label className="inline-flex items-center gap-1.5 ml-1 font-mono text-[11px] text-[#4B5563] dark:text-[#9CA3AF]">
                <span>Opacity</span>
                <input
                  type="range"
                  min="0.1"
                  max="1"
                  step="0.05"
                  value={overlayOpacity}
                  onChange={(e) => setOverlayOpacity(parseFloat(e.target.value))}
                  className="w-20 accent-[#111827] dark:accent-[#F3F4F6]"
                />
              </label>
            </div>
          )}
        </div>

        {/* Export View Filter + Zoom Controls */}
        <div className="flex items-center gap-2">
          <select
            aria-label="Export view"
            value={exportView}
            onChange={(e) => setExportView(e.target.value as ExportViewId)}
            className="h-7 max-w-[148px] px-2 rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] font-mono text-[11px] text-[#111827] dark:text-[#F3F4F6] outline-none cursor-pointer truncate"
          >
            {exportOptions.map((opt) => (
              <option key={opt.id} value={opt.id} disabled={!opt.available}>
                {opt.label}
              </option>
            ))}
          </select>

          <div className="inline-flex items-center rounded-full bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] px-1.5 h-7">
            <button
              type="button"
              aria-label="Zoom out"
              onClick={() => setZoomPct((z) => Math.max(50, z - 25))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setZoomPct(100)}
              className="px-2 font-mono text-[11px] cursor-pointer"
            >
              {zoomPct}%
            </button>
            <button
              type="button"
              aria-label="Zoom in"
              onClick={() => setZoomPct((z) => Math.min(300, z + 25))}
              className="p-1 text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-white cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Main Workspace */}
      <main className="relative flex-1 overflow-auto cad-stage-grid p-4 flex items-start justify-center">
        {isVectorizing && (
          <div
            data-testid="vf-vectorizing-indicator"
            className="fixed bottom-12 right-5 z-30 inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] shadow-lg font-mono text-[11px] font-medium pointer-events-none"
          >
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Vectorizing in background...</span>
          </div>
        )}

        {!result && isVectorizing && (
          <div className="w-full max-w-[1380px] grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
              <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                <span className="truncate">SOURCE RASTER · {sourceName}</span>
                <span className="tabular-nums">
                  {sourceRaster.width}×{sourceRaster.height} px
                </span>
              </div>
              <div className="flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center">
                <img
                  src={sourcePreviewUrl}
                  alt={sourceName}
                  className="max-h-[460px] w-auto max-w-full object-contain"
                />
              </div>
            </div>
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
              <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                <span>VECTOR OUTPUT · TRACING</span>
              </div>
              <div className="flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex flex-col items-center justify-center gap-2 text-[#6B7280] dark:text-[#9CA3AF] font-mono text-[12px]">
                <Loader2 className="w-5 h-5 animate-spin" />
                <span>Extracting precision CAD geometry...</span>
              </div>
            </div>
          </div>
        )}

        {result && inspectTab === 'side_by_side' && (
          <div
            style={{ transform: `scale(${zoomPct / 100})`, transformOrigin: 'center center' }}
            className={`w-full max-w-[1380px] grid gap-4 transition-transform ${
              dualViewMode === 'split' && result.dualView?.available
                ? 'grid-cols-1 lg:grid-cols-3'
                : 'grid-cols-1 md:grid-cols-2'
            }`}
          >
            {/* Source Raster Panel */}
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
              <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                <span className="truncate">SOURCE RASTER · {sourceName}</span>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    data-testid="vf-open-precleanup"
                    onClick={() => {
                      setPendingUpload(null);
                      setCleanupModalMode('cleanup');
                      setCleanupModalOpen(true);
                    }}
                    className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                    title="Inspect and clean checkerboard or light artifacts before vectorizing"
                  >
                    <Sparkles className="w-3 h-3" />
                    <span>Pre-Cleanup</span>
                  </button>
                  <button
                    type="button"
                    data-testid="vf-box-download-source-png"
                    onClick={handleDownloadSourceRasterPng}
                    className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                    title="Download preserved native-resolution source raster as PNG"
                  >
                    <Download className="w-3 h-3" />
                    <span>PNG</span>
                  </button>
                  <span className="tabular-nums">
                    {result.originalWidth}×{result.originalHeight} px
                  </span>
                </div>
              </div>
              <div className="flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center">
                <img
                  src={sourcePreviewUrl}
                  alt={sourceName}
                  className="max-h-[460px] w-auto max-w-full object-contain"
                />
              </div>
            </div>

            {dualViewMode === 'split' && result.dualView?.available ? (
              <>
                <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                  <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                    <span className="truncate">CENTERLINE VIEW · SINGLE-PATH</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="vf-box-download-centerline-svg"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.centerlineSvg,
                            'centerline',
                            'svg',
                            result.dualView!.centerlineDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Centerline View SVG"
                      >
                        <Download className="w-3 h-3" />
                        <span>SVG</span>
                      </button>
                      <button
                        type="button"
                        data-testid="vf-box-download-centerline-dxf"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.centerlineSvg,
                            'centerline',
                            'dxf',
                            result.dualView!.centerlineDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Centerline View DXF"
                      >
                        <Download className="w-3 h-3" />
                        <span>DXF</span>
                      </button>
                    </div>
                  </div>
                  <div
                    className="rauf-svg-container rauf-svg-monochrome flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center"
                    dangerouslySetInnerHTML={{ __html: result.dualView.centerlineSvg }}
                  />
                </div>
                <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                  <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                    <span className="truncate">CONTOUR VIEW · BOUNDARY WALLS</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid="vf-box-download-contour-svg"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.contourSvg,
                            'contour',
                            'svg',
                            result.dualView!.contourDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Contour View SVG"
                      >
                        <Download className="w-3 h-3" />
                        <span>SVG</span>
                      </button>
                      <button
                        type="button"
                        data-testid="vf-box-download-contour-dxf"
                        onClick={() =>
                          handleDownloadBoxSvgOrDxf(
                            result.dualView!.contourSvg,
                            'contour',
                            'dxf',
                            result.dualView!.contourDocument,
                          )
                        }
                        className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                        title="Download Contour View DXF"
                      >
                        <Download className="w-3 h-3" />
                        <span>DXF</span>
                      </button>
                    </div>
                  </div>
                  <div
                    className="rauf-svg-container rauf-svg-monochrome flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center"
                    dangerouslySetInnerHTML={{ __html: result.dualView.contourSvg }}
                  />
                </div>
              </>
            ) : (
              <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 flex flex-col">
                <div className="text-[10.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mb-2 flex items-center justify-between gap-2">
                  <span className="truncate">
                    VECTOR OUTPUT ·{' '}
                    {result.dualView?.available
                      ? `${dualViewMode.toUpperCase()} (0.5px B&W)`
                      : 'HAIRLINE B&W'}
                  </span>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      data-testid="vf-box-download-vector-svg"
                      onClick={() =>
                        handleDownloadBoxSvgOrDxf(
                          activeSvg,
                          result.dualView?.available ? dualViewMode : 'vector',
                          'svg',
                          activeDocument,
                        )
                      }
                      className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                      title="Download this Vector Output as SVG"
                    >
                      <Download className="w-3 h-3" />
                      <span>SVG</span>
                    </button>
                    <button
                      type="button"
                      data-testid="vf-box-download-vector-dxf"
                      onClick={() =>
                        handleDownloadBoxSvgOrDxf(
                          activeSvg,
                          result.dualView?.available ? dualViewMode : 'vector',
                          'dxf',
                          activeDocument,
                        )
                      }
                      className="inline-flex items-center gap-1 h-6 px-2 rounded bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[10.5px] text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
                      title="Download this Vector Output as DXF"
                    >
                      <Download className="w-3 h-3" />
                      <span>DXF</span>
                    </button>
                    <span className="tabular-nums">
                      {result.widthMm.toFixed(1)} × {result.heightMm.toFixed(1)} mm
                    </span>
                  </div>
                </div>
                <div
                  data-testid="vf-direct-svg-preview"
                  className="rauf-svg-container rauf-svg-monochrome flex-1 min-h-[420px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center"
                  dangerouslySetInnerHTML={{ __html: activeSvg }}
                />
              </div>
            )}
          </div>
        )}

        {result && inspectTab === 'overlay' && (
          <div
            style={{ transform: `scale(${zoomPct / 100})`, transformOrigin: 'center center' }}
            className="w-full max-w-[920px] bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-4 flex flex-col"
          >
            <div className="relative w-full aspect-[4/3] max-h-[540px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] overflow-hidden flex items-center justify-center">
              <div
                className="relative"
                style={{
                  aspectRatio: `${result.widthMm} / ${result.heightMm}`,
                  maxWidth: '100%',
                  maxHeight: '100%',
                  height: '100%',
                }}
              >
                <img
                  src={sourcePreviewUrl}
                  alt={sourceName}
                  className="w-full h-full object-contain opacity-45"
                />
                <div
                  style={{ opacity: overlayOpacity }}
                  className={`rauf-svg-container rauf-svg-cam absolute inset-0 ${layerToggleClasses}`}
                  dangerouslySetInnerHTML={{ __html: activeSvg }}
                />

                {(showHazards || showNodes) && (
                  <svg
                    viewBox={`0 0 ${result.widthMm} ${result.heightMm}`}
                    className="absolute inset-0 w-full h-full pointer-events-none"
                  >
                    {showHazards &&
                      result.validation.warnings.map((w) => (
                        <circle
                          key={w.id}
                          cx={w.xMm}
                          cy={w.yMm}
                          r={Math.max(1.8, result.widthMm * 0.015)}
                          fill="rgba(245, 158, 11, 0.25)"
                          stroke="#D97706"
                          strokeWidth={Math.max(0.3, result.widthMm * 0.003)}
                        />
                      ))}
                    {showNodes &&
                      anchorNodes.map((n, idx) => (
                        <circle
                          key={`nd-${idx}`}
                          cx={n.x}
                          cy={n.y}
                          r={Math.max(0.4, result.widthMm * 0.0035)}
                          fill="#111827"
                        />
                      ))}
                  </svg>
                )}
              </div>
            </div>
          </div>
        )}

        {camPlan && inspectTab === 'toolpath_sim' && (
          <ToolpathSimView plan={camPlan} zoomPct={zoomPct} />
        )}

        {resolvedExport && inspectTab === 'svg_xml' && (
          <div
            data-testid="vf-svg-xml-panel"
            className="w-full max-w-[1100px] flex flex-col gap-3 max-h-[680px]"
          >
            {result?.regionalAnalysis && result.regionalAnalysis.regionCount > 0 && (
              <details
                open={result.regionalAnalysis.usedMixedPipeline}
                data-testid="vf-regional-analysis-debug"
                className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 font-mono text-[11px]"
              >
                <summary className="cursor-pointer select-none flex flex-wrap items-center justify-between gap-2 font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  <span>
                    Region Analysis & Specialist Routing · {result.regionalAnalysis.regionCount}{' '}
                    region{result.regionalAnalysis.regionCount === 1 ? '' : 's'} ·{' '}
                    {result.regionalAnalysis.usedMixedPipeline
                      ? 'Multi-Specialist Merge'
                      : `Unified Prior (${result.regionalAnalysis.globalPrior})`}
                  </span>
                  {result.regionalAnalysis.lowConfidenceCount > 0 && (
                    <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px]">
                      {result.regionalAnalysis.lowConfidenceCount} review
                    </span>
                  )}
                </summary>
                <div className="mt-2.5 flex flex-col gap-1.5 max-h-56 overflow-auto">
                  {result.regionalAnalysis.regions.map((reg) => (
                    <div
                      key={reg.regionId}
                      className={`flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[10.5px] ${
                        reg.lowConfidence
                          ? 'bg-amber-50/70 dark:bg-amber-950/25 border-amber-300 dark:border-amber-800/70'
                          : 'bg-[#F7F7F8] dark:bg-[#0B0F17] border-[#E5E7EB] dark:border-[#232C3B]'
                      }`}
                    >
                      <span className="text-[#111827] dark:text-[#F3F4F6] font-medium">
                        {reg.formattedSummary}
                      </span>
                      <span className="text-[#6B7280] dark:text-[#9CA3AF] tabular-nums">
                        cls {reg.classificationConfidence.toFixed(2)} · recon{' '}
                        {reg.reconstructionConfidence.toFixed(2)} · geom{' '}
                        {reg.geometryConfidence.toFixed(2)} · {reg.entityCount} ent
                      </span>
                    </div>
                  ))}
                </div>
                {result.regionalAnalysis.typographyRegions &&
                  result.regionalAnalysis.typographyRegions.length > 0 && (
                    <div
                      data-testid="vf-typography-regions-debug"
                      className="mt-2.5 pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-1"
                    >
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
                        Typography Subsystem ({result.regionalAnalysis.typographyRegions.length} region
                        {result.regionalAnalysis.typographyRegions.length === 1 ? '' : 's'})
                      </div>
                      {result.regionalAnalysis.typographyRegions.map((tr) => (
                        <div
                          key={`typo-${tr.regionId}`}
                          className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded bg-[#F7F7F8] dark:bg-[#0B0F17] border border-[#E5E7EB] dark:border-[#232C3B] text-[10.5px]"
                        >
                          <span className="text-[#111827] dark:text-[#F3F4F6]">
                            R{tr.regionId} · <strong>{tr.styleClass}</strong> · {tr.glyphCount} glyphs (est{' '}
                            {tr.estimatedCharCount}) · counters {tr.counterCount} · baseline{' '}
                            {tr.baselineAngleDeg.toFixed(1)}°
                          </span>
                          <span className="text-[#6B7280] dark:text-[#9CA3AF] tabular-nums">
                            stroke {tr.strokeThicknessMm.toFixed(2)}mm · gap {tr.letterSpacingMm.toFixed(2)}/
                            {tr.wordSpacingMm.toFixed(2)}mm · exemplars {tr.reusedExemplarCount}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                {result.regionalAnalysis.patternGroups &&
                  result.regionalAnalysis.patternGroups.length > 0 && (
                    <div
                      data-testid="vf-pattern-groups-debug"
                      className="mt-2.5 pt-2 border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-col gap-1"
                    >
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-[#6B7280] dark:text-[#9CA3AF]">
                        Pattern Reconstruction ({result.regionalAnalysis.patternGroups.length} group
                        {result.regionalAnalysis.patternGroups.length === 1 ? '' : 's'})
                      </div>
                      {result.regionalAnalysis.patternGroups.map((pg) => (
                        <div
                          key={pg.groupId}
                          className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded bg-[#F7F7F8] dark:bg-[#0B0F17] border border-[#E5E7EB] dark:border-[#232C3B] text-[10.5px]"
                        >
                          <span className="text-[#111827] dark:text-[#F3F4F6]">
                            <strong>{pg.label}</strong> · {pg.motifKind} · ex{' '}
                            {pg.exemplarUnitId} ({pg.exemplarScore.toFixed(2)}) ·{' '}
                            {pg.enabled ? 'Canonical Active' : 'Stage A Only'}
                          </span>
                          <span className="text-[#6B7280] dark:text-[#9CA3AF] tabular-nums">
                            verified {pg.verifiedCount} · recovered {pg.recoveredCount} · variants{' '}
                            {pg.variantCount}
                            {pg.rotationalSymmetryOrder >= 4
                              ? ` · rot-${pg.rotationalSymmetryOrder}`
                              : ''}
                            {pg.hasNestedSubMotifs ? ` · ${pg.nestedSubMotifCount} sub-motifs` : ''}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
              </details>
            )}
            {result?.sourceDiagnostic && (
              <details
                data-testid="vf-source-diagnostic-debug"
                className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-3 font-mono text-[11px]"
              >
                <summary className="cursor-pointer select-none font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  Source Quality Diagnostic · {result.sourceDiagnostic.sourceResolution.width}×
                  {result.sourceDiagnostic.sourceResolution.height}px · Resample:{' '}
                  {result.sourceDiagnostic.resamplingUsed
                    ? `${result.sourceDiagnostic.resamplingFactor}x`
                    : '1:1 Native'}
                  {result.sourceDiagnostic.tilingUsed
                    ? ` · Tiled (${result.sourceDiagnostic.tileCount} active)`
                    : ''}
                </summary>
                <pre className="mt-2 overflow-auto max-h-56 p-2.5 rounded-lg bg-[#F7F7F8] dark:bg-[#0B0F17] text-[10.5px] leading-relaxed text-[#111827] dark:text-[#E5E7EB]">
                  {JSON.stringify(result.sourceDiagnostic, null, 2)}
                </pre>
              </details>
            )}
            <div className="bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl p-4 flex flex-col flex-1 min-h-0 max-h-[560px]">
              <div className="flex items-center justify-between pb-2 mb-2 border-b border-[#E5E7EB] dark:border-[#232C3B] font-mono text-[11px] text-[#6B7280] dark:text-[#9CA3AF]">
                <span>
                  CAM SVG XML (KERF-COMPENSATED) · {resolvedExport.label}
                </span>
                <span className="tabular-nums">{(camSvgOutput.length / 1024).toFixed(1)} KB</span>
              </div>
              <pre className="flex-1 overflow-auto p-3 rounded-lg bg-[#F7F7F8] dark:bg-[#0B0F17] font-mono text-[11px] leading-relaxed text-[#111827] dark:text-[#E5E7EB]">
                {camSvgOutput}
              </pre>
            </div>
          </div>
        )}
      </main>

      <PreCleanupModal
        open={cleanupModalOpen}
        mode={cleanupModalMode}
        fileName={pendingUpload ? pendingUpload.fileName : sourceName}
        rawRaster={pendingUpload ? pendingUpload.raster : rawUneditedRaster}
        rawRasterKey={pendingUpload ? pendingUpload.rasterKey : rawRasterKey}
        rawPreviewUrl={pendingUpload ? pendingUpload.previewUrl : rawUneditedPreviewUrl}
        runPreCleanupAsync={runPreCleanupAsync}
        onSendDirect={handleSendDirectFromModal}
        onSwitchToCleanup={() => setCleanupModalMode('cleanup')}
        onSendCleaned={handleSendCleanedFromModal}
        onClose={() => {
          setPendingUpload(null);
          setCleanupModalOpen(false);
        }}
      />

      {/* Bottom Engine & CAM Diagnostics Bar */}
      {result && (
        <footer className="px-4 py-2 bg-[#FFFFFF] dark:bg-[#121824] border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-3 text-[11px] font-mono shrink-0">
          <div className="flex flex-wrap items-center gap-3 text-[#4B5563] dark:text-[#9CA3AF]">
            <span>
              PRESET:{' '}
              <strong className="text-[#111827] dark:text-[#F3F4F6]">
                {camPlan?.preset.presetLabel ?? `${thicknessMm}mm ${currentMaterialSpec.name}`}
              </strong>
            </span>
            <span>
              MODE: <strong className="text-[#111827] dark:text-[#F3F4F6]">{result.resolvedMode}</strong>
            </span>
            <span>
              LAYERS:{' '}
              <strong className="text-[#111827] dark:text-[#F3F4F6]">
                Outer {result.outerCount} · Pockets {result.holeCount} · Score {result.featureCount}
              </strong>
            </span>
            {result.regionalAnalysis && result.regionalAnalysis.regionCount > 0 && (
              <span data-testid="vf-footer-regions">
                REGIONS:{' '}
                <strong className="text-[#111827] dark:text-[#F3F4F6]">
                  {result.regionalAnalysis.regionCount}
                  {result.regionalAnalysis.usedMixedPipeline ? ' (mixed)' : ''}
                </strong>
                {result.regionalAnalysis.lowConfidenceCount > 0 && (
                  <span className="ml-1 text-amber-700 dark:text-amber-400">
                    [{result.regionalAnalysis.lowConfidenceCount} review]
                  </span>
                )}
              </span>
            )}
            {camPlan && (
              <span>
                CAM:{' '}
                <strong className="text-[#111827] dark:text-[#F3F4F6]">
                  {camPlan.pierceCount} pierces · {camPlan.estimatedTimeS.toFixed(1)}s
                </strong>
              </span>
            )}
          </div>

          <div className="flex items-center gap-3">
            {camPlan && camPlan.status !== 'ready' && (
              <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                <ShieldAlert className="w-3.5 h-3.5" />
                <span>{camPlan.statusLabel}</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1 text-[#6B7280] dark:text-[#9CA3AF]">
              <Layers className="w-3.5 h-3.5" />
              <span>{result.elapsedMs.toFixed(0)} ms</span>
            </span>
            <span className="inline-flex items-center gap-1 text-[#6B7280] dark:text-[#9CA3AF]">
              <Download className="w-3.5 h-3.5" />
              <span>{(result.svgBytes / 1024).toFixed(1)} KB</span>
            </span>
          </div>
        </footer>
      )}
    </div>
  );
}
