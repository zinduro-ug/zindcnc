import { PreCleanupOptions, PreCleanupResult, runPreCleanupPipeline } from '../engine/preCleanup';
import {
  CncPreprocessResult,
  CncVectorResult,
  EngineMode,
  RasterBuffer,
  VectorizeOptions,
} from '../engine/types';
import { vectorizeCncRaster } from '../engine/vectorizer';

export type WorkerRequest =
  | {
      type: 'vectorize';
      reqId: number;
      rasterKey: string;
      source: RasterBuffer | null;
      targetWidthMm: number;
      mode: EngineMode;
      options: VectorizeOptions;
    }
  | {
      type: 'precleanup';
      reqId: number;
      rawRasterKey: string;
      rawRaster: RasterBuffer | null;
      options: PreCleanupOptions;
    };

export type WorkerResponse =
  | {
      type: 'vectorize_result';
      reqId: number;
      result: CncVectorResult;
    }
  | {
      type: 'vectorize_error';
      reqId: number;
      error: string;
      missingRasterCache?: boolean;
    }
  | {
      type: 'precleanup_result';
      reqId: number;
      result: PreCleanupResult;
    }
  | {
      type: 'precleanup_error';
      reqId: number;
      error: string;
      missingRasterCache?: boolean;
    };

let cachedRasterKey: string | null = null;
let cachedSourceRaster: RasterBuffer | null = null;

let cachedPreprocessKey: string | null = null;
let cachedPreprocessed: CncPreprocessResult | undefined = undefined;

let cachedCleanupKey: string | null = null;
let cachedCleanupRaster: RasterBuffer | null = null;

function buildPreprocessCacheKey(rasterKey: string, options: VectorizeOptions): string {
  return [
    rasterKey,
    options.smoothingRadiusPx ?? 'auto',
    options.sharpenMode ?? 'off',
    options.sharpenAmount ?? 'auto',
    options.preserveNativeResolution ?? true,
    options.skipResampling ?? false,
  ].join('|');
}

function stripHeavyPreprocessBuffers(prep: CncPreprocessResult): CncPreprocessResult {
  return {
    ...prep,
    binaryMask: new Uint8Array(0),
    edt: new Float32Array(0),
    inkField: new Float32Array(0),
    smoothedRgb: null,
  };
}

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage: (msg: WorkerResponse, transfer?: Transferable[]) => void;
};

workerScope.onmessage = (ev: MessageEvent<WorkerRequest>) => {
  const msg = ev.data;
  if (!msg) return;

  if (msg.type === 'vectorize') {
    try {
      if (msg.source) {
        if (cachedRasterKey !== msg.rasterKey) {
          cachedRasterKey = msg.rasterKey;
          cachedSourceRaster = msg.source;
          cachedPreprocessKey = null;
          cachedPreprocessed = undefined;
        } else if (!cachedSourceRaster) {
          cachedSourceRaster = msg.source;
        }
      }

      if (!cachedSourceRaster || cachedRasterKey !== msg.rasterKey) {
        workerScope.postMessage({
          type: 'vectorize_error',
          reqId: msg.reqId,
          error: 'Worker raster cache miss.',
          missingRasterCache: true,
        });
        return;
      }

      const prepKey = buildPreprocessCacheKey(msg.rasterKey, msg.options);
      const useCachedPrep =
        cachedPreprocessKey === prepKey &&
        cachedPreprocessed &&
        cachedPreprocessed.binaryMask.length > 0
          ? cachedPreprocessed
          : undefined;

      const res = vectorizeCncRaster(
        cachedSourceRaster,
        msg.targetWidthMm,
        msg.mode,
        useCachedPrep,
        msg.options,
      );

      if (res.preprocessed && res.preprocessed.binaryMask.length > 0) {
        cachedPreprocessKey = prepKey;
        cachedPreprocessed = res.preprocessed;
      }

      const lightweightResult: CncVectorResult = {
        ...res,
        preprocessed: stripHeavyPreprocessBuffers(res.preprocessed),
      };

      workerScope.postMessage({
        type: 'vectorize_result',
        reqId: msg.reqId,
        result: lightweightResult,
      });
    } catch (err) {
      workerScope.postMessage({
        type: 'vectorize_error',
        reqId: msg.reqId,
        error: err instanceof Error ? err.message : 'Vectorization error',
      });
    }
    return;
  }

  if (msg.type === 'precleanup') {
    try {
      if (msg.rawRaster) {
        cachedCleanupKey = msg.rawRasterKey;
        cachedCleanupRaster = msg.rawRaster;
      }
      if (!cachedCleanupRaster || cachedCleanupKey !== msg.rawRasterKey) {
        workerScope.postMessage({
          type: 'precleanup_error',
          reqId: msg.reqId,
          error: 'Worker pre-cleanup raster cache miss.',
          missingRasterCache: true,
        });
        return;
      }
      const res = runPreCleanupPipeline(cachedCleanupRaster, msg.options);
      workerScope.postMessage(
        {
          type: 'precleanup_result',
          reqId: msg.reqId,
          result: res,
        },
        [res.cleaned.data.buffer],
      );
    } catch (err) {
      workerScope.postMessage({
        type: 'precleanup_error',
        reqId: msg.reqId,
        error: err instanceof Error ? err.message : 'Pre-cleanup error',
      });
    }
  }
};
