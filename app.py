"""FastAPI service and CAD/CAM inspection UI for deterministic CNC Image-to-SVG/DXF reconstruction."""

from __future__ import annotations

import base64
import time
from dataclasses import asdict
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, Response

from cam_engine import plan_sheet_cam
from presets import LeadInType, PostProcessorId, list_all_presets
from vectorizer import (
    EngineMode,
    SymmetryMode,
    TileRepeatConfig,
    TileSourceUnit,
    export_dxf,
    vectorize_cnc,
)

app = FastAPI(
    title="VectorForge CNC CAD/CAM Reconstruction Engine",
    description="Deterministic CNC CAD Centerline, Polygonal Fretwork, Organic Curve, Graphic Contour, Shapely CAM Validator, and R2010 DXF exporter.",
    version="4.1.0",
)

ALLOWED_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}


@app.get("/health")
def health() -> dict[str, str]:
    """Health check endpoint."""
    return {"status": "ok"}


@app.post("/vectorize")
async def vectorize_endpoint(
    file: UploadFile = File(...),
    target_width_mm: float = Form(100.0),
    mode: EngineMode = Form("auto"),
    kerf_mm: float = Form(0.2),
    min_bridge_mm: float = Form(1.0),
    min_hole_mm: float = Form(0.8),
    symmetry_mode: SymmetryMode = Form("none"),
    angle_snap: bool = Form(True),
    snap_hole_diameters: bool = Form(True),
    auto_grid_snap: bool = Form(True),
    tile_repeat_enabled: bool = Form(False),
    tile_cols: int = Form(2),
    tile_rows: int = Form(2),
    tile_source_unit: TileSourceUnit = Form("auto_cleanest"),
    tile_mirror_alternate: bool = Form(False),
    hollow_stroke_detection: bool = Form(True),
    response_format: Literal["json", "svg", "dxf"] = Form("json"),
) -> Response:
    """Reconstruct CAD/CAM SVG or R2010 DXF geometry in millimeters with manufacturability checks."""
    filename = file.filename or "upload.png"
    suffix = Path(filename).suffix.lower()
    if suffix and suffix not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"Unsupported file format '{suffix}'. Allowed: PNG, JPG, WebP.",
        )

    if target_width_mm <= 0 or target_width_mm > 10000:
        raise HTTPException(
            status_code=422,
            detail="target_width_mm must be between 0 and 10000 mm.",
        )

    raw_bytes = await file.read()
    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    started = time.perf_counter()
    try:
        tile_cfg = TileRepeatConfig(
            enabled=tile_repeat_enabled,
            cols=tile_cols,
            rows=tile_rows,
            source_unit=tile_source_unit,
            mirror_alternate=tile_mirror_alternate,
            weld_tolerance_mm=0.05,
        )
        result = vectorize_cnc(
            raw_bytes,
            target_width_mm=target_width_mm,
            mode=mode,
            kerf_mm=kerf_mm,
            min_bridge_mm=min_bridge_mm,
            min_hole_mm=min_hole_mm,
            symmetry_mode=symmetry_mode,
            angle_snap=angle_snap,
            snap_hole_diameters=snap_hole_diameters,
            tile_repeat=tile_cfg,
            auto_grid_snap=auto_grid_snap,
            hollow_stroke_detection=hollow_stroke_detection,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Vectorization failed: {exc}") from exc

    elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
    stem = Path(filename).stem or "cnc-part"

    if response_format == "svg":
        return Response(
            content=result.svg,
            media_type="image/svg+xml",
            headers={"Content-Disposition": f'attachment; filename="{stem}.svg"'},
        )
    if response_format == "dxf":
        dxf_bytes = export_dxf(result.document or result.svg)
        return Response(
            content=dxf_bytes,
            media_type="application/dxf",
            headers={"Content-Disposition": f'attachment; filename="{stem}.dxf"'},
        )

    preprocessed_b64 = base64.b64encode(result.preprocessed.png_bytes).decode("ascii")
    return JSONResponse(
        content={
            "filename": f"{stem}.svg",
            "svg": result.svg,
            "width_mm": result.width_mm,
            "height_mm": result.height_mm,
            "pixel_width": result.pixel_width,
            "pixel_height": result.pixel_height,
            "original_width": result.original_width,
            "original_height": result.original_height,
            "upscale_factor": result.upscale_factor,
            "requested_mode": result.requested_mode,
            "resolved_mode": result.resolved_mode,
            "outer_count": result.outer_count,
            "hole_count": result.hole_count,
            "feature_count": result.feature_count,
            "line_count": result.line_count,
            "circle_count": result.circle_count,
            "arc_count": result.arc_count,
            "bezier_count": result.bezier_count,
            "deduped_segments": result.deduped_segments,
            "symmetry_mode": result.symmetry_mode,
            "tile_repeat_applied": result.tile_repeat_applied,
            "auto_grid_detected": result.auto_grid_detected,
            "palette_colors": result.palette_colors,
            "shading_normalized": result.preprocessed.shading_normalized,
            "validation": asdict(result.validation),
            "otsu_threshold": result.preprocessed.otsu_threshold,
            "svg_bytes": len(result.svg.encode("utf-8")),
            "elapsed_ms": elapsed_ms,
            "preprocessed_data_url": f"data:image/png;base64,{preprocessed_b64}",
            "is_line_art": result.is_line_art,
            "hollow_text_detected": result.hollow_text_detected,
            "perimeter_area_ratio": result.perimeter_area_ratio,
            "estimated_stroke_width_mm": result.estimated_stroke_width_mm,
            "centerline_svg": result.centerline_svg,
            "contour_svg": result.contour_svg,
            "dual_view": result.dual_view,
            "document_stats": (
                {
                    "entity_count": len(result.document.entities),
                    "group_count": len(result.document.groups),
                    "relationship_count": len(result.document.relationships),
                }
                if result.document is not None
                else None
            ),
        }
    )


@app.get("/presets")
def get_presets_endpoint() -> dict[str, object]:
    """Return built-in sheet material, thickness, and machine CAM presets."""
    return list_all_presets()


@app.post("/generate-cam")
async def generate_cam_endpoint(
    svg: str = Form(...),
    material_id: str = Form("mild_steel"),
    thickness_mm: float = Form(2.0),
    machine_id: str = Form("fiber_laser"),
    kerf_mm: float | None = Form(None),
    feed_rate_mm_min: float | None = Form(None),
    pierce_delay_s: float | None = Form(None),
    lead_in_type: LeadInType | None = Form(None),
    lead_in_length_mm: float | None = Form(None),
    post_processor: PostProcessorId | None = Form(None),
    tabs_enabled: bool = Form(False),
    tab_width_mm: float = Form(1.0),
    sheet_width_mm: float = Form(1250.0),
    sheet_height_mm: float = Form(2500.0),
) -> JSONResponse:
    """Generate deterministic 2D Sheet CAM toolpaths, pre-flight checks, and G-Code from a VectorForge SVG."""
    if not svg.strip():
        raise HTTPException(status_code=400, detail="SVG payload is empty.")
    try:
        plan = plan_sheet_cam(
            svg,
            material_id=material_id,
            thickness_mm=thickness_mm,
            machine_id=machine_id,
            kerf_mm=kerf_mm,
            feed_rate_mm_min=feed_rate_mm_min,
            pierce_delay_s=pierce_delay_s,
            lead_in_type=lead_in_type,
            lead_in_length_mm=lead_in_length_mm,
            post_processor=post_processor,
            tabs_enabled=tabs_enabled,
            tab_width_mm=tab_width_mm,
            sheet_width_mm=sheet_width_mm,
            sheet_height_mm=sheet_height_mm,
        )
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"CAM planning failed: {exc}") from exc
    return JSONResponse(content=plan.to_dict())


@app.post("/export-gcode")
async def export_gcode_endpoint(
    svg: str = Form(...),
    filename: str = Form("cnc-part.nc"),
    material_id: str = Form("mild_steel"),
    thickness_mm: float = Form(2.0),
    machine_id: str = Form("fiber_laser"),
    kerf_mm: float | None = Form(None),
    feed_rate_mm_min: float | None = Form(None),
    pierce_delay_s: float | None = Form(None),
    lead_in_type: LeadInType | None = Form(None),
    lead_in_length_mm: float | None = Form(None),
    post_processor: PostProcessorId | None = Form(None),
    tabs_enabled: bool = Form(False),
) -> Response:
    """Generate and download machine-ready G21 mm G-Code (.nc) from a VectorForge SVG."""
    if not svg.strip():
        raise HTTPException(status_code=400, detail="SVG payload is empty.")
    try:
        plan = plan_sheet_cam(
            svg,
            material_id=material_id,
            thickness_mm=thickness_mm,
            machine_id=machine_id,
            kerf_mm=kerf_mm,
            feed_rate_mm_min=feed_rate_mm_min,
            pierce_delay_s=pierce_delay_s,
            lead_in_type=lead_in_type,
            lead_in_length_mm=lead_in_length_mm,
            post_processor=post_processor,
            tabs_enabled=tabs_enabled,
        )
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"G-Code export failed: {exc}") from exc
    safe_name = Path(filename).stem or "cnc-part"
    return Response(
        content=plan.gcode.encode("ascii", errors="replace"),
        media_type="text/plain; charset=ascii",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}.nc"'},
    )


@app.post("/export-dxf")
async def export_dxf_endpoint(
    svg: str = Form(...),
    filename: str = Form("cnc-part.dxf"),
    version: Literal["R14", "R12", "R2010"] = Form("R14"),
) -> Response:
    """Convert a VectorForge millimeter SVG into an ASCII R12/R14 DXF file ($INSUNITS=4)."""
    if not svg.strip():
        raise HTTPException(status_code=400, detail="SVG payload is empty.")
    try:
        dxf_bytes = export_dxf(svg, version=version)
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"DXF export failed: {exc}") from exc
    safe_name = Path(filename).stem or "cnc-part"
    return Response(
        content=dxf_bytes,
        media_type="application/dxf",
        headers={"Content-Disposition": f'attachment; filename="{safe_name}.dxf"'},
    )


_INDEX_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>VectorForge — CNC CAD/CAM Vectorizer</title>
  <style>
    :root { --bg: #f8fafc; --surface: #ffffff; --border: #e2e8f0; --ink: #0f172a; --muted: #475569; --accent: #2563eb; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--ink); }
    header { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; background: var(--surface); border-bottom: 1px solid var(--border); gap: 12px; }
    header h1 { margin: 0; font-size: 17px; font-weight: 600; }
    .actions { display: flex; gap: 8px; }
    .layout { display: grid; grid-template-columns: 310px 1fr; min-height: calc(100vh - 55px); }
    aside { background: var(--surface); border-right: 1px solid var(--border); padding: 20px; display: flex; flex-direction: column; gap: 14px; }
    label { display: block; font-size: 12px; font-weight: 600; margin-bottom: 5px; }
    input[type="file"], input[type="number"], select { width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; background: var(--surface); font-variant-numeric: tabular-nums; }
    .row3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .btn { padding: 9px 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); font-size: 13px; font-weight: 600; cursor: pointer; }
    .btn-primary { background: var(--accent); color: #fff; border-color: transparent; }
    .btn:disabled { opacity: 0.45; cursor: not-allowed; }
    main { padding: 20px 24px; display: flex; flex-direction: column; gap: 14px; }
    .tabs { display: inline-flex; gap: 4px; background: #e2e8f0; padding: 4px; border-radius: 6px; align-self: flex-start; }
    .tab-btn { border: none; background: transparent; padding: 6px 12px; font-size: 12px; font-weight: 600; color: var(--muted); border-radius: 4px; cursor: pointer; }
    .tab-btn.active { background: var(--surface); color: var(--ink); }
    .metrics { display: flex; flex-wrap: wrap; gap: 16px; font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; background: var(--surface); border: 1px solid var(--border); border-radius: 8px; padding: 10px 16px; }
    .metrics strong { color: var(--ink); }
    .compare { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; flex: 1; }
    .pane { background: var(--surface); border: 1px solid var(--border); border-radius: 8px; display: flex; flex-direction: column; overflow: hidden; min-height: 460px; }
    .pane-head { padding: 10px 14px; border-bottom: 1px solid var(--border); font-size: 12px; font-weight: 600; display: flex; justify-content: space-between; }
    .pane-body { flex: 1; display: flex; align-items: center; justify-content: center; padding: 16px; background: #ffffff; overflow: auto; }
    .pane-body img, .pane-body svg { max-width: 100%; max-height: 64vh; height: auto; background: #fff; border: 1px solid var(--border); }
    pre { margin: 0; padding: 16px; font-size: 12px; font-family: ui-monospace, monospace; background: #f8fafc; overflow: auto; flex: 1; white-space: pre-wrap; word-break: break-all; }
    .warn-box { font-size: 12px; padding: 10px; border-radius: 6px; background: #fffbeb; border: 1px solid #fde68a; color: #78350f; }
    .hidden { display: none !important; }
  </style>
</head>
<body>
  <header>
    <h1>VectorForge CNC CAD/CAM Engine</h1>
    <div class="actions">
      <select id="exportViewSelect" class="btn" disabled aria-label="Export View">
        <option value="active">Active View</option>
        <option value="centerline_only">Centerline View Only</option>
        <option value="contour_only">Contour View Only</option>
        <option value="outer_only">Outer Perimeter Only</option>
        <option value="pockets_only">Inner Pockets Only</option>
        <option value="score_only">Score / Etch Only</option>
      </select>
      <button id="downloadDxfBtn" class="btn" disabled>Download DXF</button>
      <button id="downloadGcodeBtn" class="btn" disabled>Download G-Code (.nc)</button>
      <button id="downloadBtn" class="btn btn-primary" disabled>Download SVG</button>
    </div>
  </header>
  <div class="layout">
    <aside>
      <div>
        <label for="fileInput">Source Drawing / Fretwork / Logo</label>
        <input id="fileInput" type="file" accept=".png,.jpg,.jpeg,.webp" />
      </div>
      <div>
        <label for="modeSelect">Reconstruction Mode</label>
        <select id="modeSelect">
          <option value="auto" selected>Auto (CAD / Fretwork / Organic / Graphic)</option>
          <option value="cad_centerline">CAD Centerline (Technical)</option>
          <option value="polygonal_fretwork">Polygonal / Fretwork (Straight + Arcs)</option>
          <option value="organic_curve">Organic / Botanical Curves</option>
          <option value="contour_logo">Graphic / Illustration Fill</option>
        </select>
      </div>
      <div>
        <label for="widthMmInput">Target Physical Width (mm)</label>
        <input id="widthMmInput" type="number" min="1" max="5000" step="1" value="100" />
      </div>
      <div>
        <label for="presetSelect">Material + Machine Preset</label>
        <select id="presetSelect">
          <option value="mild_steel|2.0|fiber_laser" selected>2.0mm Mild Steel — Fiber Laser</option>
          <option value="mild_steel|3.0|cnc_plasma">3.0mm Mild Steel — CNC Plasma</option>
          <option value="stainless_304|1.5|fiber_laser">1.5mm Stainless 304 — Fiber Laser</option>
          <option value="aluminum|2.0|fiber_laser">2.0mm Aluminum — Fiber Laser</option>
          <option value="cast_acrylic|3.0|co2_laser">3.0mm Cast Acrylic — CO2 Laser</option>
          <option value="plywood_mdf|3.0|co2_laser">3.0mm Plywood / MDF — CO2 Laser</option>
        </select>
      </div>
      <div class="row3">
        <div><label>Kerf</label><input id="kerfInput" type="number" step="0.01" value="0.15" /></div>
        <div><label>Bridge</label><input id="bridgeInput" type="number" step="0.1" value="2.0" /></div>
        <div><label>Min Ø</label><input id="holeInput" type="number" step="0.1" value="2.0" /></div>
      </div>
      <label style="display:flex;align-items:center;gap:8px;font-weight:500;margin-bottom:0;cursor:pointer;">
        <input id="autoGridSnapInput" type="checkbox" checked />
        <span>Auto-Grid Snap (Fretwork)</span>
      </label>
      <label style="display:flex;align-items:center;gap:8px;font-weight:500;margin-bottom:0;cursor:pointer;">
        <input id="hollowStrokeDetectionInput" type="checkbox" checked />
        <span>Hollow / Outlined Text</span>
      </label>
      <button id="runBtn" class="btn btn-primary" disabled>Reconstruct CAM Vector</button>
      <div id="warnBox" class="warn-box hidden"></div>
    </aside>
    <main>
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
        <div class="tabs" role="tablist">
          <button class="tab-btn active" data-view="side-by-side" type="button">Side-by-Side</button>
          <button class="tab-btn" data-view="toolpath-sim" type="button">Toolpath Sim</button>
          <button class="tab-btn" data-view="xml" type="button">SVG XML</button>
        </div>
        <div id="dualToggle" class="tabs hidden" role="group" aria-label="Dual View Mode">
          <button class="tab-btn dual-btn active" data-dual="split" type="button">Split View</button>
          <button class="tab-btn dual-btn" data-dual="centerline" type="button">Centerline</button>
          <button class="tab-btn dual-btn" data-dual="contour" type="button">Contour</button>
        </div>
      </div>
      <div class="metrics" id="metricsBar">
        <span>Mode: <strong>—</strong></span>
        <span>Size: <strong>—</strong></span>
        <span>Outer / Pockets / Score: <strong>—</strong></span>
        <span>L / ◯ / A / C: <strong>—</strong></span>
        <span>Hazards: <strong>—</strong></span>
      </div>
      <div id="sideView" class="compare">
        <div class="pane" id="origPaneWrap"><div class="pane-head"><span>Original Raster</span></div><div class="pane-body" id="origPane">Upload an image to begin.</div></div>
        <div class="pane"><div class="pane-head"><span id="svgPaneTitle">CAM SVG (mm)</span><span id="svgMeta"></span></div><div class="pane-body" id="svgPane">No SVG yet.</div></div>
        <div class="pane hidden" id="svgAltPaneWrap"><div class="pane-head"><span>Contour / Cutout View</span><span id="svgAltMeta"></span></div><div class="pane-body" id="svgAltPane">No SVG yet.</div></div>
      </div>
      <div id="toolpathView" class="pane hidden">
        <div class="pane-head"><span>2D Sheet CAM Toolpath Simulation</span><span id="camSummaryMeta">—</span></div>
        <div class="pane-body" id="toolpathCanvasWrap">Run reconstruction to simulate toolpaths.</div>
      </div>
      <div id="xmlView" class="pane hidden"><div class="pane-head"><span>CAM-Ready SVG XML</span></div><pre id="xmlCode"></pre></div>
    </main>
  </div>
  <script>
    const fileInput = document.getElementById("fileInput");
    const modeSelect = document.getElementById("modeSelect");
    const widthMmInput = document.getElementById("widthMmInput");
    const presetSelect = document.getElementById("presetSelect");
    const kerfInput = document.getElementById("kerfInput");
    const bridgeInput = document.getElementById("bridgeInput");
    const holeInput = document.getElementById("holeInput");
    const autoGridSnapInput = document.getElementById("autoGridSnapInput");
    const hollowStrokeDetectionInput = document.getElementById("hollowStrokeDetectionInput");
    const runBtn = document.getElementById("runBtn");
    const downloadBtn = document.getElementById("downloadBtn");
    const downloadDxfBtn = document.getElementById("downloadDxfBtn");
    const downloadGcodeBtn = document.getElementById("downloadGcodeBtn");
    const exportViewSelect = document.getElementById("exportViewSelect");
    const warnBox = document.getElementById("warnBox");
    const dualToggle = document.getElementById("dualToggle");
    const sideView = document.getElementById("sideView");
    const origPaneWrap = document.getElementById("origPaneWrap");
    const svgAltPaneWrap = document.getElementById("svgAltPaneWrap");
    let currentSvg = "";
    let currentFilename = "cnc-part.svg";
    let lastPayload = null;
    let activeDual = "split";
    function getSelectedPresetParts() {
      const [material_id, thickness_mm, machine_id] = (presetSelect.value || "mild_steel|2.0|fiber_laser").split("|");
      return { material_id, thickness_mm, machine_id };
    }
    function filterSvgLayers(svgXml, keepIds) {
      if (!svgXml) return "";
      const m = svgXml.match(/<svg\\b[^>]*>/i);
      if (!m) return svgXml;
      const keep = new Set(keepIds);
      const groups = [];
      const re = /<g\\b([^>]*)(?:\\/>|>([\\s\\S]*?)<\\/g>)/gi;
      let gm;
      while ((gm = re.exec(svgXml)) !== null) {
        const idm = gm[1].match(/\\bid\\s*=\\s*"([^"]*)"/i);
        if (idm && keep.has(idm[1])) groups.push("  " + gm[0].trim());
      }
      return '<?xml version="1.0" encoding="UTF-8"?>\\n' + m[0] + "\\n" + groups.join("\\n") + "\\n</svg>\\n";
    }
    function resolveExportPayload() {
      if (!lastPayload) return { svg: currentSvg, filename: currentFilename };
      const stem = currentFilename.replace(/\\.svg$/i, "");
      const view = exportViewSelect.value;
      const dv = lastPayload.dual_view;
      const clSvg = (dv && dv.centerline_svg) || lastPayload.centerline_svg || lastPayload.svg;
      const ctSvg = (dv && dv.contour_svg) || lastPayload.contour_svg || filterSvgLayers(lastPayload.svg, ["outer_perimeter", "outer_profile", "inner_pockets", "holes"]);
      if (view === "centerline_only") return { svg: clSvg, filename: `${stem}-centerline.svg` };
      if (view === "contour_only") return { svg: ctSvg, filename: `${stem}-contour.svg` };
      if (view === "outer_only") return { svg: filterSvgLayers(currentSvg, ["outer_perimeter", "outer_profile"]), filename: `${stem}-outer-perimeter.svg` };
      if (view === "pockets_only") return { svg: filterSvgLayers(currentSvg, ["inner_pockets", "holes"]), filename: `${stem}-inner-pockets.svg` };
      if (view === "score_only") return { svg: filterSvgLayers(clSvg, ["centerlines_score", "centerlines", "features"]), filename: `${stem}-score.svg` };
      return { svg: currentSvg, filename: currentFilename };
    }
    presetSelect.onchange = () => {
      const m = {
        "mild_steel|2.0|fiber_laser": [0.15, 2.0, 2.0],
        "mild_steel|3.0|cnc_plasma": [1.20, 3.6, 4.5],
        "stainless_304|1.5|fiber_laser": [0.14, 1.5, 1.5],
        "aluminum|2.0|fiber_laser": [0.18, 2.0, 2.0],
        "cast_acrylic|3.0|co2_laser": [0.20, 3.0, 3.0],
        "plywood_mdf|3.0|co2_laser": [0.18, 3.0, 3.0]
      }[presetSelect.value] || [0.15, 2.0, 2.0];
      kerfInput.value = m[0]; bridgeInput.value = m[1]; holeInput.value = m[2];
    };
    async function refreshToolpathPreview() {
      if (!lastPayload) return;
      const exp = resolveExportPayload();
      const parts = getSelectedPresetParts();
      const form = new FormData();
      form.append("svg", exp.svg);
      form.append("material_id", parts.material_id);
      form.append("thickness_mm", parts.thickness_mm);
      form.append("machine_id", parts.machine_id);
      form.append("kerf_mm", kerfInput.value);
      const res = await fetch("/generate-cam", { method: "POST", body: form });
      if (!res.ok) return;
      const plan = await res.json();
      document.getElementById("camSummaryMeta").textContent = `${plan.status_label} | Cut ${plan.total_cut_length_mm} mm | Pierces ${plan.pierce_count} | Est ${plan.estimated_time_s}s`;
      const opsHtml = (plan.operations || []).map((op) => {
        const color = op.layer === "outer_perimeter" ? "#dc2626" : (op.layer === "inner_pockets" ? "#2563eb" : "#16a34a");
        const r = op.rapid_from_prev ? `<line x1="${op.rapid_from_prev.x1}" y1="${op.rapid_from_prev.y1}" x2="${op.rapid_from_prev.x2}" y2="${op.rapid_from_prev.y2}" stroke="#94a3b8" stroke-width="0.35" stroke-dasharray="1.5 1.5" />` : "";
        const nom = op.nominal_pts.length ? `<polygon points="${op.nominal_pts.map((p) => p.join(",")).join(" ")}" fill="none" stroke="#cbd5e1" stroke-width="0.3" stroke-dasharray="0.8 0.8" />` : "";
        const kerf = op.kerf_pts.length ? `<polygon points="${op.kerf_pts.map((p) => p.join(",")).join(" ")}" fill="none" stroke="${color}" stroke-width="0.55" />` : "";
        const pDot = `<circle cx="${op.pierce_pt[0]}" cy="${op.pierce_pt[1]}" r="0.9" fill="#f59e0b" />`;
        return r + nom + kerf + pDot;
      }).join("");
      document.getElementById("toolpathCanvasWrap").innerHTML = `<svg viewBox="0 0 ${plan.width_mm} ${plan.height_mm}" width="${plan.width_mm}mm" height="${plan.height_mm}mm">${opsHtml}</svg>`;
    }
    function renderActiveSvg() {
      if (!lastPayload) return;
      const dv = lastPayload.dual_view;
      const hasDual = !!(dv && dv.available && dv.centerline_svg && dv.contour_svg);
      dualToggle.classList.toggle("hidden", !hasDual);
      if (hasDual && activeDual === "split") {
        sideView.style.gridTemplateColumns = "1fr 1fr 1fr";
        origPaneWrap.classList.remove("hidden");
        svgAltPaneWrap.classList.remove("hidden");
        document.getElementById("svgPaneTitle").textContent = "Centerline View (Single Path)";
        document.getElementById("svgPane").innerHTML = dv.centerline_svg;
        document.getElementById("svgAltPane").innerHTML = dv.contour_svg;
        document.getElementById("svgAltMeta").textContent = `${lastPayload.width_mm} x ${lastPayload.height_mm} mm`;
        currentSvg = dv.default_view === "centerline" ? dv.centerline_svg : dv.contour_svg;
      } else if (hasDual) {
        sideView.style.gridTemplateColumns = "1fr 1fr";
        origPaneWrap.classList.remove("hidden");
        svgAltPaneWrap.classList.add("hidden");
        const isCl = activeDual === "centerline";
        currentSvg = isCl ? dv.centerline_svg : dv.contour_svg;
        document.getElementById("svgPaneTitle").textContent = isCl ? "Centerline View" : "Contour / Cutout View";
        document.getElementById("svgPane").innerHTML = currentSvg;
      } else {
        sideView.style.gridTemplateColumns = "1fr 1fr";
        origPaneWrap.classList.remove("hidden");
        svgAltPaneWrap.classList.add("hidden");
        document.getElementById("svgPaneTitle").textContent = "CAM SVG (mm)";
        currentSvg = lastPayload.svg;
        document.getElementById("svgPane").innerHTML = currentSvg;
      }
      document.getElementById("xmlCode").textContent = resolveExportPayload().svg;
      document.getElementById("svgMeta").textContent = `${lastPayload.width_mm} x ${lastPayload.height_mm} mm`;
      refreshToolpathPreview();
    }
    exportViewSelect.onchange = () => {
      if (lastPayload) {
        document.getElementById("xmlCode").textContent = resolveExportPayload().svg;
        refreshToolpathPreview();
      }
    };
    document.querySelectorAll(".tab-btn[data-view]").forEach((b) => b.onclick = () => {
      document.querySelectorAll(".tab-btn[data-view]").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      document.getElementById("sideView").classList.toggle("hidden", b.dataset.view !== "side-by-side");
      document.getElementById("toolpathView").classList.toggle("hidden", b.dataset.view !== "toolpath-sim");
      document.getElementById("xmlView").classList.toggle("hidden", b.dataset.view !== "xml");
    });
    document.querySelectorAll(".dual-btn").forEach((b) => b.onclick = () => {
      document.querySelectorAll(".dual-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      activeDual = b.dataset.dual;
      renderActiveSvg();
    });
    fileInput.onchange = () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      runBtn.disabled = false;
      document.getElementById("origPane").innerHTML = `<img src="${URL.createObjectURL(f)}" />`;
      runVectorize();
    };
    async function runVectorize() {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      const form = new FormData();
      form.append("file", f);
      form.append("target_width_mm", widthMmInput.value || "100");
      form.append("mode", modeSelect.value);
      form.append("kerf_mm", kerfInput.value);
      form.append("min_bridge_mm", bridgeInput.value);
      form.append("min_hole_mm", holeInput.value);
      form.append("auto_grid_snap", autoGridSnapInput.checked ? "true" : "false");
      form.append("hollow_stroke_detection", hollowStrokeDetectionInput.checked ? "true" : "false");
      form.append("response_format", "json");
      const res = await fetch("/vectorize", { method: "POST", body: form });
      const data = await res.json();
      if (!res.ok) return;
      lastPayload = data;
      currentFilename = data.filename;
      downloadBtn.disabled = false; downloadDxfBtn.disabled = false; downloadGcodeBtn.disabled = false; exportViewSelect.disabled = false;
      renderActiveSvg();
      const warns = (data.validation && data.validation.warnings) || [];
      warnBox.classList.toggle("hidden", warns.length === 0);
      warnBox.textContent = warns.length ? `${warns.length} CAM hazard(s): ${warns[0].title}` : "";
      document.getElementById("metricsBar").innerHTML = `
        <span>Mode: <strong>${data.resolved_mode}</strong></span>
        <span>Size: <strong>${data.width_mm} x ${data.height_mm} mm</strong></span>
        <span>Outer / Pockets / Score: <strong>${data.outer_count} / ${data.hole_count} / ${data.feature_count}</strong></span>
        <span>L / ◯ / A / C: <strong>${data.line_count} / ${data.circle_count} / ${data.arc_count} / ${data.bezier_count}</strong></span>
        <span>Hazards: <strong>${warns.length}</strong></span>
        ${data.hollow_text_detected ? '<span>Type: <strong>Hollow / Outlined Text</strong></span>' : ''}
      `;
    }
    runBtn.onclick = runVectorize;
    downloadBtn.onclick = () => {
      const exp = resolveExportPayload();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([exp.svg], { type: "image/svg+xml" }));
      a.download = exp.filename; a.click();
    };
    downloadDxfBtn.onclick = async () => {
      const exp = resolveExportPayload();
      const dxfName = exp.filename.replace(/\\.svg$/, ".dxf");
      const form = new FormData();
      form.append("svg", exp.svg);
      form.append("filename", dxfName);
      const res = await fetch("/export-dxf", { method: "POST", body: form });
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = dxfName; a.click();
    };
    downloadGcodeBtn.onclick = async () => {
      const exp = resolveExportPayload();
      const ncName = exp.filename.replace(/\\.svg$/, ".nc");
      const parts = getSelectedPresetParts();
      const form = new FormData();
      form.append("svg", exp.svg);
      form.append("filename", ncName);
      form.append("material_id", parts.material_id);
      form.append("thickness_mm", parts.thickness_mm);
      form.append("machine_id", parts.machine_id);
      form.append("kerf_mm", kerfInput.value);
      const res = await fetch("/export-gcode", { method: "POST", body: form });
      const blob = await res.blob();
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = ncName; a.click();
    };
  </script>
</body>
</html>
"""


@app.get("/", response_class=HTMLResponse)
def index() -> HTMLResponse:
    """Serve the CNC CAD/CAM inspection web interface."""
    return HTMLResponse(content=_INDEX_HTML)
