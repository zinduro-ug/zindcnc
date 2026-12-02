import { ArrowRight, Eraser, Loader2, RotateCcw, Sparkles, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_PRE_CLEANUP_OPTIONS,
  PreCleanupOptions,
  PreCleanupResult,
  runPreCleanupPipeline,
} from '../engine/preCleanup';
import { RasterBuffer } from '../engine/types';

export type PreCleanupModalMode = 'handoff' | 'cleanup';

interface PreCleanupModalProps {
  open: boolean;
  mode: PreCleanupModalMode;
  fileName: string;
  rawRaster: RasterBuffer | null;
  rawRasterKey?: string;
  rawPreviewUrl: string;
  runPreCleanupAsync?: (
    rawRaster: RasterBuffer,
    rawRasterKey: string,
    options: PreCleanupOptions,
  ) => Promise<PreCleanupResult>;
  onSendDirect: () => void;
  onSwitchToCleanup: () => void;
  onSendCleaned: (cleanedRaster: RasterBuffer, cleanedPreviewUrl: string) => void;
  onClose: () => void;
}

async function rasterBufferToBlobUrl(buffer: RasterBuffer): Promise<string> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, buffer.width);
  canvas.height = Math.max(1, buffer.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const safeCopy = new Uint8ClampedArray(buffer.data.length);
  safeCopy.set(buffer.data);
  ctx.putImageData(new ImageData(safeCopy, buffer.width, buffer.height), 0, 0);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((b) => resolve(b), 'image/png'),
  );
  return blob ? URL.createObjectURL(blob) : '';
}

export function PreCleanupModal({
  open,
  mode,
  fileName,
  rawRaster,
  rawRasterKey,
  rawPreviewUrl,
  runPreCleanupAsync,
  onSendDirect,
  onSwitchToCleanup,
  onSendCleaned,
  onClose,
}: PreCleanupModalProps) {
  const [options, setOptions] = useState<PreCleanupOptions>(DEFAULT_PRE_CLEANUP_OPTIONS);
  const [cleanupResult, setCleanupResult] = useState<PreCleanupResult | null>(null);
  const [isCleaning, setIsCleaning] = useState<boolean>(false);
  const [afterUrl, setAfterUrl] = useState<string>(rawPreviewUrl);
  const ownedBlobUrlRef = useRef<string | null>(null);
  const runSeqRef = useRef<number>(0);

  const revokeOwnedAfterUrl = () => {
    if (ownedBlobUrlRef.current) {
      URL.revokeObjectURL(ownedBlobUrlRef.current);
      ownedBlobUrlRef.current = null;
    }
  };

  useEffect(() => {
    if (open) {
      setOptions(DEFAULT_PRE_CLEANUP_OPTIONS);
      setCleanupResult(null);
      revokeOwnedAfterUrl();
      setAfterUrl(rawPreviewUrl);
    } else {
      revokeOwnedAfterUrl();
    }
  }, [open, rawRaster, rawPreviewUrl]);

  useEffect(() => {
    return () => {
      revokeOwnedAfterUrl();
    };
  }, []);

  useEffect(() => {
    if (!open || mode !== 'cleanup' || !rawRaster) {
      setIsCleaning(false);
      return;
    }

    let cancelled = false;
    const seq = ++runSeqRef.current;
    const key = rawRasterKey ?? `${fileName}-${rawRaster.width}x${rawRaster.height}`;
    setIsCleaning(true);

    const timer = window.setTimeout(async () => {
      try {
        const res = runPreCleanupAsync
          ? await runPreCleanupAsync(rawRaster, key, options)
          : runPreCleanupPipeline(rawRaster, options);
        if (cancelled || seq !== runSeqRef.current) return;
        const blobUrl = await rasterBufferToBlobUrl(res.cleaned);
        if (cancelled || seq !== runSeqRef.current) {
          if (blobUrl.startsWith('blob:')) URL.revokeObjectURL(blobUrl);
          return;
        }
        revokeOwnedAfterUrl();
        if (blobUrl.startsWith('blob:')) {
          ownedBlobUrlRef.current = blobUrl;
        }
        setCleanupResult(res);
        setAfterUrl(blobUrl || rawPreviewUrl);
      } finally {
        if (!cancelled && seq === runSeqRef.current) {
          setIsCleaning(false);
        }
      }
    }, 45);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, mode, rawRaster, rawRasterKey, fileName, options, rawPreviewUrl, runPreCleanupAsync]);

  if (!open || !rawRaster) return null;

  return (
    <div
      data-testid="vf-precleanup-modal"
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'handoff' ? 'Upload Handoff Choice' : 'Pre-Cleanup Studio'}
    >
      {mode === 'handoff' ? (
        <div
          data-testid="vf-upload-handoff-dialog"
          className="w-full max-w-[540px] bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl shadow-xl overflow-hidden flex flex-col"
        >
          <div className="px-4 py-3 border-b border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between">
            <div>
              <h2 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6]">
                Raster Ready — Choose Input Path
              </h2>
              <p className="text-[11.5px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mt-0.5 tabular-nums">
                {fileName} · {rawRaster.width} × {rawRaster.height} px
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Cancel upload"
              className="w-7 h-7 rounded-md flex items-center justify-center text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="p-4 flex flex-col gap-3">
            <div className="h-[220px] rounded-lg bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-3 flex items-center justify-center">
              <img
                src={rawPreviewUrl}
                alt={fileName}
                className="max-h-full max-w-full object-contain"
              />
            </div>

            <p className="text-[12px] text-[#4B5563] dark:text-[#9CA3AF] leading-relaxed">
              Clean CAD exports can go straight into the core vectorization engine untouched.
              For screenshots, scans, or images with a baked-in grey checkerboard background,
              use Pre-Cleanup first.
            </p>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                data-testid="vf-handoff-direct"
                onClick={onSendDirect}
                className="h-10 px-3 rounded-lg bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[12px] font-medium flex items-center justify-center gap-1.5 hover:opacity-90 cursor-pointer"
              >
                <span>Send Directly to Engine</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>

              <button
                type="button"
                data-testid="vf-handoff-cleanup"
                onClick={onSwitchToCleanup}
                className="h-10 px-3 rounded-lg bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[#111827] dark:text-[#F3F4F6] text-[12px] font-medium flex items-center justify-center gap-1.5 hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
              >
                <Eraser className="w-3.5 h-3.5" />
                <span>Open Pre-Cleanup</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          data-testid="vf-precleanup-studio"
          className="w-full max-w-[1040px] max-h-[92vh] bg-[#FFFFFF] dark:bg-[#121824] border border-[#E5E7EB] dark:border-[#232C3B] rounded-xl shadow-xl overflow-hidden flex flex-col"
        >
          <div className="px-4 py-3 border-b border-[#E5E7EB] dark:border-[#232C3B] flex items-center justify-between shrink-0">
            <div>
              <h2 className="text-[14px] font-semibold text-[#111827] dark:text-[#F3F4F6] flex items-center gap-1.5">
                <Sparkles className="w-4 h-4 text-[#2563EB]" />
                <span>Pre-Cleanup Studio (Non-Destructive)</span>
              </h2>
              <p className="text-[11px] font-mono text-[#6B7280] dark:text-[#9CA3AF] mt-0.5 tabular-nums">
                {fileName} · {rawRaster.width} × {rawRaster.height} px · Preview changes before sending to VectorForge
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Pre-Cleanup"
              className="w-7 h-7 rounded-md flex items-center justify-center text-[#6B7280] hover:text-[#111827] dark:hover:text-[#F3F4F6] hover:bg-[#F7F7F8] dark:hover:bg-[#1B2230] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Targeted Cleanup Controls */}
          <div className="px-4 py-2.5 bg-[#F7F7F8] dark:bg-[#0D121B] border-b border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-3 text-[11.5px] shrink-0">
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#111827] dark:text-[#F3F4F6]">
                  <input
                    type="checkbox"
                    data-testid="vf-cleanup-checkerboard"
                    checked={options.removeCheckerboard}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, removeCheckerboard: e.target.checked }))
                    }
                    className="accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                  <span>Checkerboard Removal</span>
                </label>
                {options.removeCheckerboard && (
                  <input
                    type="range"
                    aria-label="Checkerboard sensitivity"
                    data-testid="vf-cleanup-checker-sens"
                    min="10"
                    max="95"
                    step="5"
                    value={options.checkerboardSensitivity}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        checkerboardSensitivity: parseInt(e.target.value, 10),
                      }))
                    }
                    className="w-20 accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                )}
              </div>

              <div className="flex items-center gap-2">
                <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#111827] dark:text-[#F3F4F6]">
                  <input
                    type="checkbox"
                    data-testid="vf-cleanup-contrast"
                    checked={options.enhanceContrast}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, enhanceContrast: e.target.checked }))
                    }
                    className="accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                  <span>Contrast &amp; Line Clarity</span>
                </label>
                {options.enhanceContrast && (
                  <input
                    type="range"
                    aria-label="Contrast strength"
                    data-testid="vf-cleanup-contrast-str"
                    min="10"
                    max="95"
                    step="5"
                    value={options.contrastStrength}
                    onChange={(e) =>
                      setOptions((prev) => ({
                        ...prev,
                        contrastStrength: parseInt(e.target.value, 10),
                      }))
                    }
                    className="w-20 accent-[#111827] dark:accent-[#F3F4F6]"
                  />
                )}
              </div>

              <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium text-[#111827] dark:text-[#F3F4F6]">
                <input
                  type="checkbox"
                  data-testid="vf-cleanup-gapheal"
                  checked={options.gapHeal}
                  onChange={(e) =>
                    setOptions((prev) => ({ ...prev, gapHeal: e.target.checked }))
                  }
                  className="accent-[#111827] dark:accent-[#F3F4F6]"
                />
                <span>Gap Heal (1–2 px thin lines)</span>
              </label>
            </div>

            <button
              type="button"
              onClick={() => setOptions(DEFAULT_PRE_CLEANUP_OPTIONS)}
              className="inline-flex items-center gap-1 h-7 px-2 rounded-md bg-[#FFFFFF] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] font-mono text-[11px] text-[#4B5563] dark:text-[#9CA3AF] hover:text-[#111827] dark:hover:text-[#F3F4F6] cursor-pointer"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset</span>
            </button>
          </div>

          {/* Before vs. After Side-by-Side Comparison */}
          <div className="p-4 grid grid-cols-1 md:grid-cols-2 gap-4 overflow-auto flex-1">
            <div className="bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] rounded-lg p-3 flex flex-col">
              <div className="flex items-center justify-between mb-2 font-mono text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  BEFORE (ORIGINAL UPLOAD)
                </span>
                <span>UNMODIFIED</span>
              </div>
              <div className="flex-1 min-h-[300px] max-h-[420px] rounded bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-2 flex items-center justify-center overflow-hidden">
                <img
                  data-testid="vf-cleanup-before-img"
                  src={rawPreviewUrl}
                  alt="Original before cleanup"
                  className="max-h-[390px] w-auto max-w-full object-contain"
                />
              </div>
            </div>

            <div className="bg-[#F7F7F8] dark:bg-[#0D121B] border border-[#E5E7EB] dark:border-[#232C3B] rounded-lg p-3 flex flex-col">
              <div className="flex items-center justify-between mb-2 font-mono text-[10.5px] text-[#6B7280] dark:text-[#9CA3AF]">
                <span className="font-semibold text-[#111827] dark:text-[#F3F4F6]">
                  AFTER (CLEANED PREVIEW)
                </span>
                <span className="tabular-nums inline-flex items-center gap-1.5">
                  {isCleaning && <Loader2 className="w-3 h-3 animate-spin" />}
                  {isCleaning
                    ? 'Cleaning...'
                    : cleanupResult
                      ? `${cleanupResult.stats.elapsedMs.toFixed(0)} ms`
                      : '—'}
                </span>
              </div>
              <div className="flex-1 min-h-[300px] max-h-[420px] rounded bg-[#FFFFFF] border border-[#E5E7EB] dark:border-[#232C3B] p-2 flex items-center justify-center overflow-hidden">
                <img
                  data-testid="vf-cleanup-after-img"
                  src={afterUrl}
                  alt="Cleaned preview"
                  className="max-h-[390px] w-auto max-w-full object-contain"
                />
              </div>
            </div>
          </div>

          {/* Footer Stats + Commit Actions */}
          <div className="px-4 py-3 border-t border-[#E5E7EB] dark:border-[#232C3B] flex flex-wrap items-center justify-between gap-3 shrink-0">
            <div
              data-testid="vf-cleanup-stats"
              className="font-mono text-[11px] text-[#4B5563] dark:text-[#9CA3AF] tabular-nums"
            >
              {cleanupResult ? (
                <span>
                  {cleanupResult.stats.checkerboardDetected
                    ? `Checkerboard detected (~#${cleanupResult.stats.checkerboardGreyLevel?.toString(16).repeat(3).toUpperCase()})`
                    : 'No checkerboard grid detected'}{' '}
                  · {cleanupResult.stats.checkerboardPixelsCleaned.toLocaleString()} checker px cleared ·{' '}
                  {cleanupResult.stats.backgroundPixelsCleaned.toLocaleString()} smudge px whitened ·{' '}
                  {cleanupResult.stats.gapsHealedCount} gap px healed
                </span>
              ) : isCleaning ? (
                <span>Running cleanup preview in background...</span>
              ) : (
                <span>Ready</span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onSendDirect}
                className="h-8 px-3 rounded-md bg-[#F7F7F8] dark:bg-[#1B2230] border border-[#E5E7EB] dark:border-[#2A3342] text-[11.5px] font-medium text-[#111827] dark:text-[#F3F4F6] hover:bg-[#EFEFF1] dark:hover:bg-[#232C3B] cursor-pointer"
              >
                Skip &amp; Send Raw
              </button>
              <button
                type="button"
                data-testid="vf-cleanup-send"
                disabled={!cleanupResult || isCleaning}
                onClick={() => {
                  if (!cleanupResult) return;
                  if (ownedBlobUrlRef.current === afterUrl) {
                    ownedBlobUrlRef.current = null;
                  }
                  onSendCleaned(cleanupResult.cleaned, afterUrl);
                }}
                className="h-8 px-4 rounded-md bg-[#111827] dark:bg-[#F3F4F6] text-white dark:text-[#111827] text-[12px] font-medium flex items-center gap-1.5 hover:opacity-90 disabled:opacity-50 cursor-pointer"
              >
                <span>Send to Engine</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
