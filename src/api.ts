import {
  browserAnalyzeSample,
  browserAnalyzeUpload,
  browserGeneratePackage,
  deleteBrowserProjectById,
  getBrowserEngineSettings,
  getBrowserPackageById,
  getBrowserSamples,
  listBrowserProjects,
  updateBrowserEngineSettings,
} from './standalone/browserRuntime';
import {
  AnalyzeResponse,
  EngineRuntimeSettings,
  GeneratePackageRequest,
  PackageResponse,
  ProjectSummaryItem,
  SamplePartItem,
} from './types';

export function toDownloadHref(url: string): string {
  if (!url) return '#';
  if (url.startsWith('blob:') || url.startsWith('data:')) return url;
  return url.includes('?') ? `${url}&download=true` : `${url}?download=true`;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function triggerTextDownload(content: string, filename: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  triggerBlobDownload(blob, filename);
}

export async function fetchSamples(): Promise<SamplePartItem[]> {
  return getBrowserSamples();
}

export async function fetchProjects(): Promise<ProjectSummaryItem[]> {
  return listBrowserProjects();
}

export async function fetchPackageById(packageId: string): Promise<PackageResponse> {
  return getBrowserPackageById(packageId);
}

export async function deleteProject(packageId: string): Promise<void> {
  deleteBrowserProjectById(packageId);
}

export async function analyzeUploadedFile(file: File): Promise<AnalyzeResponse> {
  return browserAnalyzeUpload(file);
}

export async function analyzeSamplePart(sampleId: string): Promise<AnalyzeResponse> {
  return browserAnalyzeSample(sampleId);
}

export async function generateCncPackage(req: GeneratePackageRequest): Promise<PackageResponse> {
  return browserGeneratePackage(req);
}

export async function fetchEngineSettings(): Promise<EngineRuntimeSettings> {
  return getBrowserEngineSettings();
}

export async function updateEngineSettings(payload: {
  default_cnc_preset?: 'laser' | 'plasma' | 'router';
}): Promise<EngineRuntimeSettings> {
  return updateBrowserEngineSettings(payload);
}
