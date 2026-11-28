# VectorForge — Deterministic CNC & Contour Image-to-SVG Engine

A zero-cost, deterministic raster-to-CAD pipeline built with **OpenCV**, **SciPy**, **scikit-image**, **Pillow**, and **FastAPI** — zero LLM coordinate guessing and exact millimeter SVG output.

## Dual-Mode Reconstruction Architecture

1. **Stage 1 — 3x–4x Cubic Upscaling & Edge-Preserving Thresholding (`preprocessor.py`)**:
   - Upscales any input smaller than `2400px` on its longest side by `3x–4x` using `cv2.INTER_CUBIC` and applies `cv2.bilateralFilter` before automatic Otsu thresholding (`cv2.THRESH_OTSU`) so dense geometric lattices never suffer anti-aliasing blobs.
2. **Stage 2A — `CAD Centerline (Single Stroke)` (`vectorizer.py`)**:
   - Uses `scipy.ndimage.distance_transform_edt` ridge-ordered homotopic thinning instead of naive morphological skeletonization to prevent T-junction flaring and slot pinching.
   - Fits exact `<circle>` primitives where circularity `> 0.90`, snaps straight segments via `cv2.approxPolyDP` + `0°/45°/90°` alignment, enforces G1 tangency between obround slot `A` arcs and parallel `L` walls, and blocks spurious `A` arcs on segments `< 24px` or polylines fitting within `1.2px`.
3. **Stage 2B — `Contour / Logo (Closed Cutout)` (`vectorizer.py`)**:
   - Auto-detected from distance-transform stroke-width variance and filled region ratio (or selected explicitly).
   - Extracts sub-pixel boundaries via `skimage.measure.find_contours`, splits contours at sharp corners (`> 38°`), and fits straight `L` or smooth cubic Bézier `C` curves for crisp typography and logos.
4. **Stage 3 — Millimeter CAD SVG Output**:
   - Separates geometry into `<g id="outer_profile">`, `<g id="holes">`, and `<g id="features">` with `fill="none"`, `stroke="#000000"`, `stroke-width="0.1"`, and exact `mm` units.

## Setup & Run Instructions

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install --upgrade pip
pip install -r requirements.txt
uvicorn app:app --host 127.0.0.1 --port 8000 --reload
```

### Direct `POST /vectorize` API call

```bash
curl -X POST "http://127.0.0.1:8000/vectorize" \
  -F "file=@bracket.png" \
  -F "target_width_mm=100" \
  -F "mode=auto" \
  -F "response_format=svg" \
  --output bracket.svg
```
