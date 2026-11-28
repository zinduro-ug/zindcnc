import { useState } from 'react';
import { Check, Copy } from 'lucide-react';

interface CommandBlockProps {
  title: string;
  command: string;
}

function CommandBlock({ title, command }: CommandBlockProps) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    await navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
      <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between text-xs">
        <span className="font-semibold text-slate-900">{title}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1.5 px-2.5 py-1 border border-slate-200 rounded text-xs font-medium text-slate-700 hover:bg-slate-50"
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre className="p-4 text-xs font-mono text-slate-800 bg-slate-50 overflow-x-auto leading-relaxed">
        {command}
      </pre>
    </div>
  );
}

export function RunGuideView() {
  return (
    <main className="flex-1 max-w-4xl w-full mx-auto p-6 flex flex-col gap-6">
      <div>
        <h1 className="text-xl font-bold text-slate-900">CNC Python Setup &amp; API Guide</h1>
        <p className="text-sm text-slate-600 mt-1">
          Run the deterministic 3-stage CNC CAD/CAM SVG &amp; DXF reconstruction server locally.
        </p>
      </div>

      <CommandBlock
        title="01. Create virtual environment and install CAD/CAM dependencies"
        command={`python3 -m venv .venv
source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt`}
      />

      <CommandBlock
        title="02. Start the FastAPI CNC server and inspection UI"
        command={`uvicorn app:app --host 127.0.0.1 --port 8000 --reload`}
      />

      <CommandBlock
        title="03. Reconstruct millimeter SVG or R2010 DXF via POST /vectorize"
        command={`curl -X POST "http://127.0.0.1:8000/vectorize" \\
  -F "file=@bracket.png" \\
  -F "target_width_mm=100" \\
  -F "mode=auto" \\
  -F "kerf_mm=0.2" \\
  -F "min_bridge_mm=1.0" \\
  -F "response_format=dxf" \\
  --output bracket.dxf`}
      />

      <section className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 text-xs font-semibold text-slate-900">
          POST /vectorize &amp; POST /export-dxf Parameters
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
              <tr>
                <th className="py-2.5 px-4 font-semibold">Parameter</th>
                <th className="py-2.5 px-4 font-semibold">Type</th>
                <th className="py-2.5 px-4 font-semibold">Default</th>
                <th className="py-2.5 px-4 font-semibold">Purpose</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 text-slate-700">
              <tr>
                <td className="py-2.5 px-4 font-mono">file</td>
                <td className="py-2.5 px-4 font-mono">UploadFile</td>
                <td className="py-2.5 px-4 font-mono">Required</td>
                <td className="py-2.5 px-4">PNG, JPG, or WebP mechanical drawing, fretwork lattice, or logo.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-mono">target_width_mm</td>
                <td className="py-2.5 px-4 font-mono">float</td>
                <td className="py-2.5 px-4 font-mono tabular-nums">100.0</td>
                <td className="py-2.5 px-4">Physical part width in millimeters applied to SVG viewBox and DXF coordinates.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-mono">mode</td>
                <td className="py-2.5 px-4 font-mono">auto | cad_centerline | polygonal_fretwork | contour_logo</td>
                <td className="py-2.5 px-4 font-mono">auto</td>
                <td className="py-2.5 px-4">Auto-routes CAD single-stroke, zero-Bezier polygonal fretwork, or filled graphic contour mode.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-mono">kerf_mm / min_bridge_mm / min_hole_mm</td>
                <td className="py-2.5 px-4 font-mono">float</td>
                <td className="py-2.5 px-4 font-mono tabular-nums">0.2 / 1.0 / 0.8</td>
                <td className="py-2.5 px-4">CNC machine thresholds used by the Shapely CAM manufacturability validator.</td>
              </tr>
              <tr>
                <td className="py-2.5 px-4 font-mono">response_format</td>
                <td className="py-2.5 px-4 font-mono">json | svg | dxf</td>
                <td className="py-2.5 px-4 font-mono">json</td>
                <td className="py-2.5 px-4">Returns structured CAM metrics, millimeter SVG XML, or ASCII R2010 DXF CAD file.</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </main>
  );
}
