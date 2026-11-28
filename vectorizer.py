"""3-Stage Deterministic CNC CAD/CAM & Contour Image-to-SVG/DXF Reconstruction Engine.

Supports four automatic or user-selectable modes:
1. ``cad_centerline`` (Single Stroke):
   - Stage 1: Upscale inputs <2400px by up to 2x (``cv2.INTER_LANCZOS4``), auto-detect JPEG/noise
     smoothing (0.0 px for crisp linework), apply unsharp masking, and binarize with Otsu/Sauvola.
   - Stage 2: Extract 1px medial centerlines via ``scipy.ndimage.distance_transform_edt``
     ridge-ordered homotopic thinning with skeleton spur pruning (<1.5 mm).
     Fit exact ``<circle>`` elements via Taubin algebraic fit + metric Ø snapping,
     collapse corner bevels, merge collinear segments (<2.0 deg), globally align collinear edges
     onto shared lines (ax + by + c = 0), snap CAD angles (±1.5 deg), fit tangent-enforced ``A``
     arcs, and classify dashed hidden lines onto ``centerlines_score`` (strictly zero Beziers).
2. ``polygonal_fretwork`` (Polygonal / Architectural Fretwork):
   - Extracts sub-pixel contours, separates 1 ``outer_perimeter`` (CCW, #FF0000)
     from N ``inner_pockets`` (CW, #0000FF), aligns collinear edges globally, and emits crisp
     straight ``L/H/V`` + exact ``A/<circle>`` primitives with strictly zero Cubic Beziers (C == 0).
3. ``contour_logo`` (Graphic / Illustration Fill):
   - Strictly reserved for multi-color artwork (>= 3 distinct non-background colors).
   - Extracts sub-pixel contours via ``skimage.measure.find_contours``, merges
     collinear straight edges with <0.5 deg H/V snapping, splits at >25 deg corners
     into overshoot-clamped G1 Cubic Beziers, and unifies outer + child holes via ``fill-rule="evenodd"``.
4. Stage 3 (CAD/CAM SVG + R2010 DXF + Shapely Manufacturability Validation):
   - Enforces CAM layer hierarchy (``outer_perimeter``, ``inner_pockets``, ``centerlines_score``),
     segment deduplication within 0.02 mm, optional X/Y/Quad symmetry welding (0.05 mm),
     kerf/bridge/sub-kerf hole hazard detection, and R2010 DXF export.
"""

from __future__ import annotations

import heapq
import io
import math
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from typing import Any, Literal

import cv2
import numpy as np
from scipy.ndimage import distance_transform_edt
from skimage.measure import find_contours

try:
    from shapely.geometry import LineString, Polygon
    from shapely.strtree import STRtree

    _HAS_SHAPELY = True
except ImportError:  # pragma: no cover - optional in minimal test envs
    _HAS_SHAPELY = False

try:
    import ezdxf

    _HAS_EZDXF = True
except ImportError:  # pragma: no cover - optional in minimal test envs
    _HAS_EZDXF = False

from preprocessor import ImageSource, PreprocessResult, compute_auto_min_area_px2, preprocess_for_cnc

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

LayerName = Literal["outer_perimeter", "inner_pockets", "centerlines_score"]
EngineMode = Literal["auto", "cad_centerline", "polygonal_fretwork", "organic_curve", "contour_logo"]
ResolvedMode = Literal["cad_centerline", "polygonal_fretwork", "organic_curve", "contour_logo"]
SymmetryMode = Literal["none", "mirror_x", "mirror_y", "quad_mirror"]
TileSourceUnit = Literal["auto_cleanest", "top_left", "top_right", "bottom_left", "bottom_right"]
Point = tuple[float, float]


@dataclass(frozen=True)
class TileRepeatConfig:
    enabled: bool = False
    cols: int = 2
    rows: int = 2
    source_unit: TileSourceUnit = "auto_cleanest"
    mirror_alternate: bool = False
    weld_tolerance_mm: float = 0.05

STANDARD_METRIC_DIAMETERS_MM: tuple[float, ...] = (
    1.0, 1.5, 2.0, 2.5, 3.0, 3.2, 3.5, 4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0, 7.5, 8.0,
    8.5, 9.0, 9.5, 10.0, 11.0, 12.0, 13.0, 14.0, 15.0, 16.0, 18.0, 20.0, 22.0, 24.0,
    25.0, 28.0, 30.0, 32.0, 35.0, 36.0, 40.0, 45.0, 50.0,
)

CAD_SNAP_ANGLES_DEG: tuple[float, ...] = (
    -180.0, -157.5, -150.0, -135.0, -120.0, -112.5, -90.0, -67.5, -60.0, -45.0, -30.0, -22.5,
    0.0, 22.5, 30.0, 45.0, 60.0, 67.5, 90.0, 112.5, 120.0, 135.0, 150.0, 157.5, 180.0,
)

# Tunable Master Engine thresholds
LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD: float = 18.0
DASH_ASPECT_RATIO_THRESHOLD: float = 3.5
DASH_MAX_THICKNESS_MM: float = 1.2
CORNER_ANGLE_DEG_THRESHOLD: float = 35.0
APEX_MERGE_DIST_MM: float = 0.4
APEX_MAX_ANGLE_DEG: float = 110.0
HOLLOW_WALL_MAX_OFFSET_MM: float = 2.2
HOLLOW_WALL_AREA_RATIO_MIN: float = 0.45
MIN_MICRO_FEATURE_MM2: float = 1.6
MIN_STROKE_MM: float = 0.35

_LAYER_COLORS: dict[str, str] = {
    "outer_perimeter": "#FF0000",
    "inner_pockets": "#0000FF",
    "centerlines_score": "#00AA00",
}

_NEIGHBORS_8: tuple[tuple[int, int], ...] = (
    (-1, -1), (0, -1), (1, -1),
    (-1, 0),           (1, 0),
    (-1, 1),  (0, 1),  (1, 1),
)


@dataclass(frozen=True)
class CncCircle:
    cx: float
    cy: float
    r: float
    layer: LayerName
    dashed: bool = False
    fill: str | None = None
    stroke: str | None = None


@dataclass(frozen=True)
class CncPath:
    d: str
    layer: LayerName
    fill: str | None = None
    fill_rule: Literal["evenodd", "nonzero"] | None = None
    stroke: str | None = None
    dashed: bool = False


@dataclass(frozen=True)
class CncWarning:
    id: str
    kind: Literal["thin_bridge", "sub_kerf_hole", "micro_island"]
    severity: Literal["error", "warning"]
    x_mm: float
    y_mm: float
    actual_mm: float
    required_mm: float
    title: str
    detail: str
    p1_mm: Point | None = None
    p2_mm: Point | None = None
    radius_mm: float | None = None


@dataclass(frozen=True)
class CamValidationSummary:
    kerf_mm: float
    min_bridge_mm: float
    min_hole_mm: float
    thin_bridge_count: int
    sub_kerf_hole_count: int
    micro_island_count: int
    warnings: list[CncWarning] = field(default_factory=list)


@dataclass(frozen=True)
class PeriodicGridInfo:
    cols: int
    rows: int
    dx_px: float
    dy_px: float
    dx_mm: float
    dy_mm: float
    x0_px: float
    y0_px: float
    x1_px: float
    y1_px: float


@dataclass(frozen=True)
class CncVectorResult:
    svg: str
    width_mm: float
    height_mm: float
    pixel_width: int
    pixel_height: int
    original_width: int
    original_height: int
    upscale_factor: float
    requested_mode: EngineMode
    resolved_mode: ResolvedMode
    outer_count: int
    hole_count: int
    feature_count: int
    line_count: int
    circle_count: int
    arc_count: int
    bezier_count: int
    deduped_segments: int
    symmetry_mode: SymmetryMode
    validation: CamValidationSummary
    preprocessed: PreprocessResult
    tile_repeat_applied: bool = False
    auto_grid_detected: dict[str, Any] | None = None
    palette_colors: list[str] = field(default_factory=list)
    is_line_art: bool = False
    hollow_text_detected: bool = False
    perimeter_area_ratio: float = 0.0
    estimated_stroke_width_mm: float = 0.0
    centerline_svg: str | None = None
    contour_svg: str | None = None
    dual_view: dict[str, Any] | None = None


def _fmt(val: float, decimals: int = 3) -> str:
    rounded = round(float(val), decimals)
    if rounded == 0.0:
        return "0"
    text = f"{rounded:.{decimals}f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def _signed_polygon_area(pts: list[Point]) -> float:
    if len(pts) < 3:
        return 0.0
    area = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        area += x1 * y2 - x2 * y1
    return area * 0.5


def _polygon_area(pts: list[Point]) -> float:
    return abs(_signed_polygon_area(pts))


def _ensure_winding_order(pts: list[Point], desired: Literal["ccw", "cw"]) -> list[Point]:
    if len(pts) < 3:
        return pts
    s = _signed_polygon_area(pts)
    if abs(s) < 1e-9:
        return pts
    is_ccw = s < 0.0
    if (desired == "ccw" and not is_ccw) or (desired == "cw" and is_ccw):
        return list(reversed(pts))
    return pts


def _perimeter(pts: list[Point], closed: bool) -> float:
    if len(pts) < 2:
        return 0.0
    total = 0.0
    limit = len(pts) if closed else len(pts) - 1
    for i in range(limit):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        total += math.hypot(x2 - x1, y2 - y1)
    return total


def _perpendicular_distance(pt: Point, a: Point, b: Point) -> float:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-8:
        return math.hypot(pt[0] - a[0], pt[1] - a[1])
    return abs(dy * pt[0] - dx * pt[1] + b[0] * a[1] - b[1] * a[0]) / math.sqrt(len_sq)


def _point_to_segment_dist(pt: Point, a: Point, b: Point) -> float:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-8:
        return math.hypot(pt[0] - a[0], pt[1] - a[1])
    t = max(0.0, min(1.0, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len_sq))
    return math.hypot(pt[0] - (a[0] + t * dx), pt[1] - (a[1] + t * dy))


def _max_polyline_deviation(pts: list[Point], poly: list[Point]) -> float:
    if len(poly) < 2:
        return float("inf")
    max_err = 0.0
    for p in pts:
        best = float("inf")
        for idx in range(len(poly) - 1):
            d = _point_to_segment_dist(p, poly[idx], poly[idx + 1])
            if d < best:
                best = d
        if best > max_err:
            max_err = best
    return max_err


def fit_circle_taubin(pts: list[Point]) -> tuple[float, float, float, float] | None:
    """Taubin algebraic circle fit returning (cx, cy, r, max_radial_error)."""
    n = len(pts)
    if n < 5:
        return None
    mean_x = sum(p[0] for p in pts) / float(n)
    mean_y = sum(p[1] for p in pts) / float(n)

    mxx = myy = mxy = mxz = myz = mzz = 0.0
    for px, py in pts:
        xi = px - mean_x
        yi = py - mean_y
        zi = xi * xi + yi * yi
        mxy += xi * yi
        mxx += xi * xi
        myy += yi * yi
        mxz += xi * zi
        myz += yi * zi
        mzz += zi * zi

    mxx /= n
    myy /= n
    mxy /= n
    mxz /= n
    myz /= n
    mzz /= n

    mz = mxx + myy
    cov_xy = mxx * myy - mxy * mxy
    var_z = mzz - mz * mz
    a3 = 4.0 * mz
    a2 = -3.0 * mz * mz - mzz
    a1 = var_z * mz + 4.0 * cov_xy * mz - mxz * mxz - myz * myz
    a0 = mxz * (mxz * myy - myz * mxy) + myz * (myz * mxx - mxz * mxy) - var_z * cov_xy
    a22 = a2 + a2
    a33 = a3 + a3 + a3

    x_new = 0.0
    y_new = a0
    for _ in range(99):
        y_old = y_new
        dy = a1 + x_new * (a22 + a33 * x_new)
        if abs(dy) < 1e-14:
            break
        x_new = x_new - y_old / dy
        y_new = a0 + x_new * (a1 + x_new * (a2 + x_new * a3))
        if abs(y_new - y_old) < 1e-12:
            break

    det = x_new * x_new - x_new * mz + cov_xy
    if abs(det) < 1e-12:
        return None

    ucx = (mxz * (myy - x_new) - myz * mxy) / (2.0 * det)
    ucy = (myz * (mxx - x_new) - mxz * mxy) / (2.0 * det)
    rad_sq = ucx * ucx + ucy * ucy + mz - 2.0 * x_new
    if rad_sq <= 0.0:
        return None

    r = math.sqrt(rad_sq)
    cx = ucx + mean_x
    cy = ucy + mean_y
    max_err = max(abs(math.hypot(p[0] - cx, p[1] - cy) - r) for p in pts)
    return float(cx), float(cy), float(r), float(max_err)


def _circle_rms_error(pts: list[Point], cx: float, cy: float, r: float) -> float:
    if not pts:
        return 0.0
    sq = sum((math.hypot(p[0] - cx, p[1] - cy) - r) ** 2 for p in pts)
    return math.sqrt(sq / float(len(pts)))


def _fit_circle_kasa(pts: list[Point]) -> tuple[float, float, float, float] | None:
    return fit_circle_taubin(pts)


def snap_metric_hole_diameter(radius_mm: float, tolerance_mm: float = 0.15) -> float:
    diam = radius_mm * 2.0
    best_std: float | None = None
    best_diff = tolerance_mm
    for std_d in STANDARD_METRIC_DIAMETERS_MM:
        diff = abs(diam - std_d)
        if diff <= best_diff:
            best_diff = diff
            best_std = std_d
    return (best_std * 0.5) if best_std is not None else radius_mm


def _merge_collinear_segments(
    pts: list[Point],
    closed: bool,
    max_angle_deg: float = 2.0,
    max_dev_px: float = 0.85,
) -> list[Point]:
    if len(pts) < 3:
        return pts
    out = list(pts)
    changed = True
    min_len = 4 if closed else 3
    while changed and len(out) >= min_len:
        changed = False
        n = len(out)
        start_i = 0 if closed else 1
        end_i = n if closed else n - 1
        for i in range(start_i, end_i):
            if len(out) < min_len:
                break
            a = out[(i - 1) % n]
            b = out[i]
            c = out[(i + 1) % n]
            v1x, v1y = b[0] - a[0], b[1] - a[1]
            v2x, v2y = c[0] - b[0], c[1] - b[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 < 1e-5 or l2 < 1e-5:
                out.pop(i)
                changed = True
                break
            cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
            turn_deg = math.degrees(math.acos(cos_t))
            if turn_deg < max_angle_deg and _perpendicular_distance(b, a, c) <= max_dev_px:
                out.pop(i)
                changed = True
                break
    return out


def _collapse_corner_bevels(
    pts: list[Point],
    closed: bool,
    max_bevel_len_px: float,
    min_neighbor_len_px: float,
) -> list[Point]:
    if len(pts) < 4:
        return pts
    out = list(pts)

    def _intersect(a1: Point, a2: Point, b1: Point, b2: Point) -> Point | None:
        d1x, d1y = a2[0] - a1[0], a2[1] - a1[1]
        d2x, d2y = b2[0] - b1[0], b2[1] - b1[1]
        det = d1x * d2y - d1y * d2x
        if abs(det) < 1e-6:
            return None
        rx, ry = b1[0] - a1[0], b1[1] - a1[1]
        t = (rx * d2y - ry * d2x) / det
        return (a1[0] + t * d1x, a1[1] + t * d1y)

    changed = True
    while changed and len(out) >= 4:
        changed = False
        n = len(out)
        start_i = 0 if closed else 1
        end_i = n if closed else n - 2
        for i in range(start_i, end_i):
            i_prev = (i - 1) % n
            i_next = (i + 1) % n
            i_next2 = (i + 2) % n
            p_prev, p0, p1, p_next2 = out[i_prev], out[i], out[i_next], out[i_next2]
            bev_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            if bev_len > max_bevel_len_px:
                continue
            l1 = math.hypot(p0[0] - p_prev[0], p0[1] - p_prev[1])
            l2 = math.hypot(p_next2[0] - p1[0], p_next2[1] - p1[1])
            if l1 < min_neighbor_len_px or l2 < min_neighbor_len_px:
                continue
            dot = max(-1.0, min(1.0, ((p0[0] - p_prev[0]) * (p_next2[0] - p1[0]) + (p0[1] - p_prev[1]) * (p_next2[1] - p1[1])) / (l1 * l2)))
            turn_deg = math.degrees(math.acos(dot))
            if turn_deg < 22.0 or turn_deg > 155.0:
                continue
            inter = _intersect(p_prev, p0, p1, p_next2)
            if inter is None:
                continue
            if (
                math.hypot(inter[0] - p0[0], inter[1] - p0[1]) <= max_bevel_len_px * 1.6
                and math.hypot(inter[0] - p1[0], inter[1] - p1[1]) <= max_bevel_len_px * 1.6
            ):
                out[i] = inter
                out.pop(i_next)
                changed = True
                break
    return out


def _weld_corner_vertices(
    pts: list[Point],
    closed: bool,
    max_micro_len_px: float,
    min_neighbor_len_px: float,
) -> list[Point]:
    """Collapse 1-seg and 2-seg anti-aliased corner stubs between crisp walls to exact intersections."""
    if len(pts) < 4:
        return pts
    out = list(pts)

    def _intersect(a1: Point, a2: Point, b1: Point, b2: Point) -> Point | None:
        d1x, d1y = a2[0] - a1[0], a2[1] - a1[1]
        d2x, d2y = b2[0] - b1[0], b2[1] - b1[1]
        det = d1x * d2y - d1y * d2x
        if abs(det) < 1e-6:
            return None
        rx, ry = b1[0] - a1[0], b1[1] - a1[1]
        t = (rx * d2y - ry * d2x) / det
        return (a1[0] + t * d1x, a1[1] + t * d1y)

    changed = True
    while changed and len(out) >= 4:
        changed = False
        n = len(out)
        start_i = 0 if closed else 1
        end_i = n if closed else n - 2
        for i in range(start_i, end_i):
            i_prev = (i - 1) % n
            i_next = (i + 1) % n
            i_next2 = (i + 2) % n
            if not closed and (i_prev < 0 or i_next2 >= n):
                continue

            p_prev, p0, p1, p_next2 = out[i_prev], out[i], out[i_next], out[i_next2]
            bev_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            if bev_len >= max_micro_len_px:
                continue
            l1 = math.hypot(p0[0] - p_prev[0], p0[1] - p_prev[1])
            l2 = math.hypot(p_next2[0] - p1[0], p_next2[1] - p1[1])

            if l1 > min_neighbor_len_px and l2 > min_neighbor_len_px:
                dot = max(
                    -1.0,
                    min(
                        1.0,
                        ((p0[0] - p_prev[0]) * (p_next2[0] - p1[0]) + (p0[1] - p_prev[1]) * (p_next2[1] - p1[1]))
                        / (l1 * l2),
                    ),
                )
                turn_deg = math.degrees(math.acos(dot))
                if 30.0 <= turn_deg <= 150.0:
                    inter = _intersect(p_prev, p0, p1, p_next2)
                    if inter is not None:
                        max_jump = max(bev_len * 2.5, max_micro_len_px * 2.2)
                        if (
                            math.hypot(inter[0] - p0[0], inter[1] - p0[1]) <= max_jump
                            and math.hypot(inter[0] - p1[0], inter[1] - p1[1]) <= max_jump
                        ):
                            out[i] = inter
                            out.pop(i_next)
                            changed = True
                            break

            if len(out) >= 5 and (closed or i_next2 + 1 < n):
                i_next3 = (i + 3) % n
                p_next3 = out[i_next3]
                l3 = math.hypot(p_next3[0] - p_next2[0], p_next3[1] - p_next2[1])
                span2 = math.hypot(p_next2[0] - p0[0], p_next2[1] - p0[1])
                if (
                    l1 > min_neighbor_len_px
                    and l2 < max_micro_len_px
                    and l3 > min_neighbor_len_px
                    and span2 < max_micro_len_px * 1.5
                ):
                    dot = max(
                        -1.0,
                        min(
                            1.0,
                            ((p0[0] - p_prev[0]) * (p_next3[0] - p_next2[0]) + (p0[1] - p_prev[1]) * (p_next3[1] - p_next2[1]))
                            / (l1 * l3),
                        ),
                    )
                    turn_deg = math.degrees(math.acos(dot))
                    if 30.0 <= turn_deg <= 150.0:
                        inter = _intersect(p_prev, p0, p_next2, p_next3)
                        if inter is not None:
                            max_jump = max(span2 * 2.5, max_micro_len_px * 2.5)
                            if (
                                math.hypot(inter[0] - p0[0], inter[1] - p0[1]) <= max_jump
                                and math.hypot(inter[0] - p_next2[0], inter[1] - p_next2[1]) <= max_jump
                            ):
                                out[i] = inter
                                for r_idx in sorted((i_next, i_next2), reverse=True):
                                    out.pop(r_idx)
                                changed = True
                                break

    return _merge_collinear_segments(out, closed=closed, max_angle_deg=0.5, max_dev_px=0.25)


def snap_sharp_apex_intersections(
    pts: list[Point],
    closed: bool,
    scale_mm: float,
    upscale_factor: float = 1.0,
    max_dist_mm: float = APEX_MERGE_DIST_MM,
    max_angle_deg: float = APEX_MAX_ANGLE_DEG,
) -> list[Point]:
    """Extend flanking edges across narrow (<0.4 mm / <2.5 px) sharp (<110 deg) tips to a single intersection vertex."""
    min_req = 4 if closed else 4
    if len(pts) < min_req:
        return pts
    out = list(pts)
    max_gap_px = max(2.5 * upscale_factor, float(max_dist_mm) / max(1e-5, scale_mm))

    def _intersect(a1: Point, a2: Point, b1: Point, b2: Point) -> Point | None:
        d1x, d1y = a2[0] - a1[0], a2[1] - a1[1]
        d2x, d2y = b2[0] - b1[0], b2[1] - b1[1]
        det = d1x * d2y - d1y * d2x
        if abs(det) < 1e-6:
            return None
        t = ((b1[0] - a1[0]) * d2y - (b1[1] - a1[1]) * d2x) / det
        return (a1[0] + t * d1x, a1[1] + t * d1y)

    changed = True
    while changed and len(out) >= min_req:
        changed = False
        n = len(out)
        start_i = 0 if closed else 1
        end_i = n if closed else n - 2
        for i in range(start_i, end_i):
            i_prev = (i - 1) % n
            i_next = (i + 1) % n
            i_next2 = (i + 2) % n
            if not closed and (i_prev < 0 or i_next2 >= n):
                continue
            p_prev, p0, p1, p_next2 = out[i_prev], out[i], out[i_next], out[i_next2]
            edge_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
            if edge_len > max_gap_px:
                continue
            v1x, v1y = p0[0] - p_prev[0], p0[1] - p_prev[1]
            v2x, v2y = p_next2[0] - p1[0], p_next2[1] - p1[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 < max(2.5, edge_len * 1.4) or l2 < max(2.5, edge_len * 1.4):
                continue
            # Interior apex angle between incoming edge (p_prev->p0) and reversed outgoing edge (p_next2->p1)
            cos_int = max(-1.0, min(1.0, (v1x * (-v2x) + v1y * (-v2y)) / (l1 * l2)))
            interior_deg = math.degrees(math.acos(cos_int))
            if interior_deg >= max_angle_deg or interior_deg < 3.0:
                continue
            inter = _intersect(p_prev, p0, p1, p_next2)
            if inter is None:
                continue
            mid_x = 0.5 * (p0[0] + p1[0])
            mid_y = 0.5 * (p0[1] + p1[1])
            max_reach = max(max_gap_px * 3.5, 6.0 * upscale_factor)
            if math.hypot(inter[0] - mid_x, inter[1] - mid_y) > max_reach:
                continue
            if ((inter[0] - p_prev[0]) * v1x + (inter[1] - p_prev[1]) * v1y) <= 0.0:
                continue
            if ((p_next2[0] - inter[0]) * v2x + (p_next2[1] - inter[1]) * v2y) <= 0.0:
                continue
            out[i] = inter
            out.pop(i_next)
            changed = True
            break
    return out


def collapse_thin_dash_loops(
    closed_loops: list[tuple[list[Point], float]],
    scale_mm: float,
    max_thickness_mm: float = DASH_MAX_THICKNESS_MM,
    min_aspect_ratio: float = DASH_ASPECT_RATIO_THRESHOLD,
) -> tuple[list[tuple[list[Point], float]], list[list[Point]]]:
    """Collapse small narrow high-aspect closed loops into 2-point open centerline segments."""
    kept: list[tuple[list[Point], float]] = []
    collapsed_dashes: list[list[Point]] = []
    for pts, area in closed_loops:
        n = len(pts)
        if n < 4:
            kept.append((pts, area))
            continue
        mx = sum(p[0] for p in pts) / float(n)
        my = sum(p[1] for p in pts) / float(n)
        cxx = cyy = cxy = 0.0
        for px, py in pts:
            dx, dy = px - mx, py - my
            cxx += dx * dx
            cyy += dy * dy
            cxy += dx * dy
        cxx /= float(n)
        cyy /= float(n)
        cxy /= float(n)
        angle = 0.5 * math.atan2(2.0 * cxy, cxx - cyy)
        ux, uy = math.cos(angle), math.sin(angle)
        vx, vy = -uy, ux

        us = [(p[0] - mx) * ux + (p[1] - my) * uy for p in pts]
        vs = [(p[0] - mx) * vx + (p[1] - my) * vy for p in pts]
        min_u, max_u = min(us), max(us)
        min_v, max_v = min(vs), max(vs)
        len_px = max_u - min_u
        thick_px = max_v - min_v
        if thick_px > len_px:
            ux, uy, vx, vy = vx, vy, -ux, uy
            min_u, max_u, min_v, max_v = min_v, max_v, min_u, max_u
            len_px, thick_px = thick_px, len_px

        len_mm = len_px * scale_mm
        thick_mm = thick_px * scale_mm
        aspect = len_px / max(1e-4, thick_px)
        obb_area = max(1e-4, len_px * max(1.0, thick_px))
        fill_ratio = area / obb_area
        if (
            thick_mm < max_thickness_mm
            and aspect > min_aspect_ratio
            and len_mm <= 22.0
            and fill_ratio >= 0.35
        ):
            mid_v = 0.5 * (min_v + max_v)
            p0 = (mx + min_u * ux + mid_v * vx, my + min_u * uy + mid_v * vy)
            p1 = (mx + max_u * ux + mid_v * vx, my + max_u * uy + mid_v * vy)
            collapsed_dashes.append([p0, p1])
        else:
            kept.append((pts, area))
    return kept, collapsed_dashes


def merge_parallel_stroke_paths(
    chains: list[list[Point]],
    estimated_stroke_width_px: float,
    closed: bool = False,
) -> list[list[Point]]:
    """Merge parallel stroke paths closer than 1.5 * estimated_stroke_width_px into single centerlines."""
    if len(chains) < 2 or estimated_stroke_width_px <= 0.0:
        return chains
    max_gap_px = max(2.5, 1.5 * float(estimated_stroke_width_px))
    used = [False] * len(chains)
    merged: list[list[Point]] = []

    def _bbox(pts: list[Point]) -> tuple[float, float, float, float]:
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        return min(xs), max(xs), min(ys), max(ys)

    def _dir(pts: list[Point]) -> tuple[float, float]:
        dx = pts[-1][0] - pts[0][0]
        dy = pts[-1][1] - pts[0][1]
        l = math.hypot(dx, dy)
        return (dx / l, dy / l) if l > 1e-6 else (1.0, 0.0)

    def _closest_on_chain(p: Point, target: list[Point]) -> tuple[float, Point]:
        best_d = float("inf")
        best_pt = target[0]
        m = len(target)
        limit = m if closed else max(0, m - 1)
        for k in range(limit):
            a = target[k]
            b = target[(k + 1) % m]
            dx, dy = b[0] - a[0], b[1] - a[1]
            len_sq = dx * dx + dy * dy
            if len_sq < 1e-8:
                cand = a
            else:
                t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len_sq))
                cand = (a[0] + t * dx, a[1] + t * dy)
            d = math.hypot(p[0] - cand[0], p[1] - cand[1])
            if d < best_d:
                best_d = d
                best_pt = cand
        return best_d, best_pt

    order = sorted(range(len(chains)), key=lambda idx: _perimeter(chains[idx], closed=closed), reverse=True)
    for idx in order:
        if used[idx]:
            continue
        base = chains[idx]
        if len(base) < 2:
            merged.append(base)
            used[idx] = True
            continue
        used[idx] = True
        b0 = _bbox(base)
        u0 = _dir(base)
        base_len = _perimeter(base, closed=closed)

        partners: list[list[Point]] = []
        for j in order:
            if used[j]:
                continue
            cand = chains[j]
            if len(cand) < 2:
                continue
            cand_len = _perimeter(cand, closed=closed)
            if cand_len > base_len * 1.35 or cand_len < base_len * 0.45:
                continue
            b1 = _bbox(cand)
            if (
                b1[1] + max_gap_px < b0[0]
                or b0[1] + max_gap_px < b1[0]
                or b1[3] + max_gap_px < b0[2]
                or b0[3] + max_gap_px < b1[2]
            ):
                continue
            if not closed:
                u1 = _dir(cand)
                if abs(u0[0] * u1[0] + u0[1] * u1[1]) < 0.85:
                    continue
            step = max(1, len(cand) // 16)
            dists = [_closest_on_chain(cand[k], base)[0] for k in range(0, len(cand), step)]
            if not dists:
                continue
            close_frac = sum(1 for d in dists if d <= max_gap_px) / float(len(dists))
            mean_d = sum(dists) / float(len(dists))
            if close_frac >= 0.7 and 0.05 <= mean_d <= max_gap_px:
                used[j] = True
                partners.append(cand)

        if not partners:
            merged.append(base)
        else:
            avg_pts: list[Point] = []
            for p in base:
                hits = [_closest_on_chain(p, pr) for pr in partners]
                close_hits = [pt for d, pt in hits if d <= max_gap_px]
                if close_hits:
                    sx = p[0] + sum(pt[0] for pt in close_hits)
                    sy = p[1] + sum(pt[1] for pt in close_hits)
                    cnt = float(1 + len(close_hits))
                    avg_pts.append((sx / cnt, sy / cnt))
                else:
                    avg_pts.append(p)
            merged.append(avg_pts)
    return merged


def _closest_point_to_loop_group(p: Point, targets: list[list[Point]]) -> tuple[float, Point]:
    best_d_sq = float("inf")
    best_pt = p
    px, py = p
    for target in targets:
        m = len(target)
        for k in range(m):
            ax, ay = target[k]
            bx, by = target[(k + 1) % m]
            dx, dy = bx - ax, by - ay
            len_sq = dx * dx + dy * dy
            if len_sq < 1e-8:
                cx, cy = ax, ay
            else:
                t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / len_sq))
                cx, cy = ax + t * dx, ay + t * dy
            d_sq = (px - cx) ** 2 + (py - cy) ** 2
            if d_sq < best_d_sq:
                best_d_sq = d_sq
                best_pt = (cx, cy)
    return math.sqrt(best_d_sq) if math.isfinite(best_d_sq) else float("inf"), best_pt


def _measure_loop_group_offset(
    pts: list[Point],
    targets: list[list[Point]],
    sample_count: int = 48,
) -> tuple[float, float, float]:
    if not pts or not targets:
        return float("inf"), float("inf"), float("inf")
    step = max(1, len(pts) // sample_count)
    dists: list[float] = []
    for i in range(0, len(pts), step):
        d, _ = _closest_point_to_loop_group(pts[i], targets)
        dists.append(d)
    if not dists:
        return float("inf"), float("inf"), float("inf")
    mean_px = sum(dists) / float(len(dists))
    var_px = sum((v - mean_px) ** 2 for v in dists) / float(len(dists))
    return mean_px, math.sqrt(var_px), max(dists)


def _loop_circularity_pts(pts: list[Point], area: float) -> float:
    if len(pts) < 3 or area <= 0.0:
        return 0.0
    perim = 0.0
    n = len(pts)
    for i in range(n):
        a, b = pts[i], pts[(i + 1) % n]
        perim += math.hypot(b[0] - a[0], b[1] - a[1])
    return min(1.0, (4.0 * math.pi * area) / (perim * perim)) if perim > 1e-6 else 0.0


def detect_hollow_outlined_strokes(
    loops: list[tuple[list[Point], float, bool, int]],
    scale_mm: float,
) -> dict[str, Any]:
    """Detect hollow double-wall typography & wireframe bands before skeletonization."""
    children_of: list[list[int]] = [[] for _ in range(len(loops))]
    depth_of: list[int] = [0] * len(loops)
    for i, (_pts, _area, _is_outer, parent_idx) in enumerate(loops):
        if 0 <= parent_idx < len(loops):
            children_of[parent_idx].append(i)
            depth_of[i] = depth_of[parent_idx] + 1

    hollow_outer_indices: list[int] = []
    hollow_root_set: set[int] = set()
    suppressed_indices: set[int] = set()
    collapsed_midlines: dict[int, list[Point]] = {}
    matched_offsets_mm: list[float] = []
    non_circular_count = 0
    leaf_hollow_matches = 0

    def _try_match_hollow_band(i: int) -> bool:
        nonlocal non_circular_count, leaf_hollow_matches
        if i in suppressed_indices:
            return False
        outer_pts, outer_area, _is_outer, _parent_idx = loops[i]
        c_list = children_of[i]
        if not c_list or len(c_list) > 4:
            return False

        # Pattern B: nested concentric double-wall shell (0 -> 1 -> 2 where off12 <= 2.2mm)
        if len(c_list) == 1 and len(children_of[c_list[0]]) == 1:
            c1 = c_list[0]
            c2 = children_of[c1][0]
            ratio01 = loops[c1][1] / max(1e-6, outer_area)
            ratio12 = loops[c2][1] / max(1e-6, loops[c1][1])
            if ratio01 >= HOLLOW_WALL_AREA_RATIO_MIN and ratio12 >= HOLLOW_WALL_AREA_RATIO_MIN:
                m01, s01, _ = _measure_loop_group_offset(outer_pts, [loops[c1][0]])
                m12, _s12, _ = _measure_loop_group_offset(loops[c1][0], [loops[c2][0]])
                off01_mm = m01 * scale_mm
                off12_mm = m12 * scale_mm
                if (
                    0.08 <= off01_mm <= HOLLOW_WALL_MAX_OFFSET_MM
                    and 0.08 <= off12_mm <= HOLLOW_WALL_MAX_OFFSET_MM
                    and (s01 / max(1e-5, m01)) <= 0.60
                ):
                    hollow_outer_indices.append(i)
                    matched_offsets_mm.append(off01_mm)
                    non_circular_count += 1
                    leaf_hollow_matches += 1
                    target = loops[c2][0]
                    mid_pts: list[Point] = []
                    for p in outer_pts:
                        _, hit = _closest_point_to_loop_group(p, [target])
                        mid_pts.append(((p[0] + hit[0]) * 0.5, (p[1] + hit[1]) * 0.5))
                    collapsed_midlines[i] = mid_pts
                    stack = list(c_list)
                    while stack:
                        idx = stack.pop()
                        suppressed_indices.add(idx)
                        stack.extend(children_of[idx])
                    return True

        # Pattern A: outer hollow wall enclosing 1..4 leaf cavities, or single inner cavity with <=2 nested islands
        all_leaf = all(len(children_of[c_idx]) == 0 for c_idx in c_list)
        single_nested_wireframe = (
            len(c_list) == 1
            and 1 <= len(children_of[c_list[0]]) <= 2
            and all(len(children_of[sub]) <= 1 for sub in children_of[c_list[0]])
        )
        if not all_leaf and not single_nested_wireframe:
            return False
        child_area_sum = sum(loops[c_idx][1] for c_idx in c_list)
        if (child_area_sum / max(1e-6, outer_area)) < HOLLOW_WALL_AREA_RATIO_MIN:
            return False

        child_pts_list = [loops[c_idx][0] for c_idx in c_list]
        mean_px, std_px, max_px = _measure_loop_group_offset(outer_pts, child_pts_list)
        mean_mm = mean_px * scale_mm
        rel_std = std_px / max(1e-5, mean_px)
        if mean_mm < 0.08 or mean_mm > HOLLOW_WALL_MAX_OFFSET_MM or rel_std > 0.55:
            return False
        if len(c_list) == 1:
            rev_mean_px, _, _ = _measure_loop_group_offset(loops[c_list[0]][0], [outer_pts])
            rev_mm = rev_mean_px * scale_mm
            if rev_mm < 0.08 or rev_mm > HOLLOW_WALL_MAX_OFFSET_MM:
                return False
        elif max_px * scale_mm > HOLLOW_WALL_MAX_OFFSET_MM * 2.2:
            return False

        outer_circ = _loop_circularity_pts(outer_pts, outer_area)
        inner_circ = _loop_circularity_pts(loops[c_list[0]][0], loops[c_list[0]][1]) if len(c_list) == 1 else 0.0
        if not (len(c_list) == 1 and outer_circ > 0.92 and inner_circ > 0.92):
            non_circular_count += 1
        if all_leaf:
            leaf_hollow_matches += 1

        hollow_outer_indices.append(i)
        matched_offsets_mm.append(mean_mm)
        if len(c_list) == 1:
            inner_pts = loops[c_list[0]][0]
            mid_pts = []
            for p in outer_pts:
                _, hit = _closest_point_to_loop_group(p, [inner_pts])
                mid_pts.append(((p[0] + hit[0]) * 0.5, (p[1] + hit[1]) * 0.5))
            collapsed_midlines[i] = mid_pts
            suppressed_indices.add(c_list[0])
        else:
            max_px_thresh = (HOLLOW_WALL_MAX_OFFSET_MM / max(1e-5, scale_mm)) * 1.4
            mid_pts = []
            for p in outer_pts:
                dist, hit = _closest_point_to_loop_group(p, child_pts_list)
                if dist <= max_px_thresh:
                    mid_pts.append(((p[0] + hit[0]) * 0.5, (p[1] + hit[1]) * 0.5))
                else:
                    mid_pts.append(p)
            collapsed_midlines[i] = mid_pts
            for c_idx in c_list:
                suppressed_indices.add(c_idx)
        return True

    for i, (_pts, _area, is_outer, _parent_idx) in enumerate(loops):
        if not is_outer:
            continue
        if _try_match_hollow_band(i):
            hollow_root_set.add(i)

    outer_count_total = sum(1 for item in loops if item[2])
    is_hollow = len(hollow_outer_indices) >= 2 or (
        len(hollow_outer_indices) == 1
        and leaf_hollow_matches >= 1
        and (non_circular_count >= 1 or outer_count_total >= 2)
    )
    if is_hollow:
        for i in range(len(loops)):
            if depth_of[i] != 2:
                continue
            ancestor = loops[i][3]
            while ancestor >= 0 and loops[ancestor][3] >= 0:
                ancestor = loops[ancestor][3]
            if ancestor >= 0 and ancestor in hollow_root_set:
                _try_match_hollow_band(i)

    mean_wall_mm = (
        round(sum(matched_offsets_mm) / float(len(matched_offsets_mm)), 3)
        if is_hollow and matched_offsets_mm
        else 0.0
    )
    return {
        "is_hollow_outlined": is_hollow,
        "hollow_outer_indices": hollow_outer_indices if is_hollow else [],
        "suppressed_indices": suppressed_indices if is_hollow else set(),
        "collapsed_midlines": collapsed_midlines if is_hollow else {},
        "mean_wall_offset_mm": mean_wall_mm,
    }


def is_micro_feature_loop(
    pts: list[Point],
    area: float,
    scale_mm: float,
    is_outer: bool,
    has_larger_outer: bool = False,
) -> bool:
    """Small-Glyph / Micro-Feature Guard filtering micro-fragments below MIN_MICRO_FEATURE_MM2 or MIN_STROKE_MM."""
    if len(pts) < 3 or scale_mm <= 0.0:
        return True
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    perim_px = sum(
        math.hypot(pts[(k + 1) % len(pts)][0] - pts[k][0], pts[(k + 1) % len(pts)][1] - pts[k][1])
        for k in range(len(pts))
    )
    area_mm2 = area * scale_mm * scale_mm
    bw_mm = (max(xs) - min(xs)) * scale_mm
    bh_mm = (max(ys) - min(ys)) * scale_mm
    perim_mm = perim_px * scale_mm
    stroke_thick_mm = (2.0 * area_mm2) / perim_mm if perim_mm > 1e-6 else 0.0

    if not is_outer:
        if (
            area_mm2 < MIN_MICRO_FEATURE_MM2
            or min(bw_mm, bh_mm) < MIN_STROKE_MM * 1.6
            or stroke_thick_mm < MIN_STROKE_MM * 0.5
        ):
            return True
        if has_larger_outer and max(bw_mm, bh_mm) <= 3.6 and min(bw_mm, bh_mm) <= 2.2 and area_mm2 < 3.6:
            return True
        return False
    if has_larger_outer:
        return (
            area_mm2 < MIN_MICRO_FEATURE_MM2 * 0.45
            or max(bw_mm, bh_mm) < MIN_STROKE_MM * 1.4
        )
    return False


def simplify_small_glyph_eps(
    pts: list[Point],
    area: float,
    scale_mm: float,
    base_eps_px: float,
) -> float:
    if len(pts) < 3 or scale_mm <= 0.0:
        return base_eps_px
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    area_mm2 = area * scale_mm * scale_mm
    max_dim_mm = max(max(xs) - min(xs), max(ys) - min(ys)) * scale_mm
    if area_mm2 < 16.0 or max_dim_mm < 6.0:
        return max(base_eps_px, 0.14 / max(1e-5, scale_mm))
    return base_eps_px


def classify_line_art_vs_fill(
    binary_mask: Any,
    edt: Any,
    scale_mm: float = 1.0,
    resolved_mode: ResolvedMode | None = None,
    is_multi_color: bool = False,
) -> dict[str, Any]:
    """Classify input geometry as line-art/stroke vs solid fill via perimeter^2/area and EDT stroke width."""
    is_real_np = hasattr(binary_mask, "shape") and hasattr(np, "pad") and hasattr(np, "count_nonzero")
    if is_real_np:
        h, w = int(binary_mask.shape[0]), int(binary_mask.shape[1])
        fg_area = float(np.count_nonzero(binary_mask))
        if fg_area <= 0.0:
            return {
                "is_line_art": False,
                "kind": "fill",
                "perimeter_area_ratio": 0.0,
                "estimated_stroke_width_px": 0.0,
                "estimated_stroke_width_mm": 0.0,
                "max_edt_ratio": 0.0,
            }
        fg = (binary_mask > 0).astype(np.uint8)
        padded = np.pad(fg, pad_width=1, mode="constant", constant_values=0)
        perim_edges = int(
            np.count_nonzero(fg != padded[:-2, 1:-1])
            + np.count_nonzero(fg != padded[2:, 1:-1])
            + np.count_nonzero(fg != padded[1:-1, :-2])
            + np.count_nonzero(fg != padded[1:-1, 2:])
        ) * 0.5 + 0.5 * float(
            np.count_nonzero(fg[0, :]) + np.count_nonzero(fg[-1, :]) + np.count_nonzero(fg[:, 0]) + np.count_nonzero(fg[:, -1])
        )
        edt_arr = edt.astype(np.float32) if hasattr(edt, "astype") else fg.astype(np.float32)
        n_up = np.roll(edt_arr, 1, axis=0)
        s_dn = np.roll(edt_arr, -1, axis=0)
        w_lt = np.roll(edt_arr, 1, axis=1)
        e_rt = np.roll(edt_arr, -1, axis=1)
        ridge = (fg > 0) & (
            ((edt_arr > n_up) & (edt_arr >= s_dn))
            | ((edt_arr >= n_up) & (edt_arr > s_dn))
            | ((edt_arr > w_lt) & (edt_arr >= e_rt))
            | ((edt_arr >= w_lt) & (edt_arr > e_rt))
        )
        ridge_vals = edt_arr[ridge]
        if len(ridge_vals) < 6:
            ridge_vals = edt_arr[fg > 0]
        stroke_px = float(np.median(ridge_vals)) * 2.0 if len(ridge_vals) > 0 else 1.0
        max_edt = float(np.max(edt_arr))
    else:
        rows = binary_mask._rows if hasattr(binary_mask, "_rows") else [list(r) for r in binary_mask]
        edt_rows = edt._rows if hasattr(edt, "_rows") else (
            [list(r) for r in edt] if edt is not None else rows
        )
        h = len(rows)
        w = len(rows[0]) if h else 0
        fg_area = 0.0
        perim_edges = 0.0
        fg_edts: list[float] = []
        max_edt = 0.0
        for y in range(h):
            for x in range(w):
                if rows[y][x] > 0:
                    fg_area += 1.0
                    ev = float(edt_rows[y][x]) if y < len(edt_rows) and x < len(edt_rows[y]) else 1.0
                    fg_edts.append(ev)
                    if ev > max_edt:
                        max_edt = ev
                    for nx, ny in ((x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)):
                        if nx < 0 or nx >= w or ny < 0 or ny >= h or rows[ny][nx] == 0:
                            perim_edges += 1.0
        if fg_area <= 0.0:
            return {
                "is_line_art": False,
                "kind": "fill",
                "perimeter_area_ratio": 0.0,
                "estimated_stroke_width_px": 0.0,
                "estimated_stroke_width_mm": 0.0,
                "max_edt_ratio": 0.0,
            }
        fg_edts.sort()
        stroke_px = (fg_edts[len(fg_edts) // 2] * 2.0) if fg_edts else 1.0

    min_dim = float(max(1, min(h, w)))
    perim_area_ratio = (float(perim_edges) ** 2) / max(1.0, fg_area)
    stroke_mm = stroke_px * scale_mm
    max_edt_ratio = max_edt / min_dim
    stroke_ratio = stroke_px / min_dim
    is_line_art = (
        not is_multi_color
        and perim_area_ratio >= LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD
        and (resolved_mode == "cad_centerline" or (stroke_ratio <= 0.055 and max_edt_ratio <= 0.038))
    )
    return {
        "is_line_art": bool(is_line_art),
        "kind": "line_art" if is_line_art else "fill",
        "perimeter_area_ratio": round(perim_area_ratio, 3),
        "estimated_stroke_width_px": round(stroke_px, 3),
        "estimated_stroke_width_mm": round(stroke_mm, 3),
        "max_edt_ratio": round(max_edt_ratio, 4),
    }


def _snap_cad_angles(pts: list[Point], closed: bool, tol_deg: float = 1.5) -> list[Point]:
    if len(pts) < 2:
        return pts
    n = len(pts)
    seg_count = n if closed else n - 1
    dirs: list[Point] = []
    mids: list[Point] = []

    for i in range(seg_count):
        p0 = pts[i]
        p1 = pts[(i + 1) % n]
        dx, dy = p1[0] - p0[0], p1[1] - p0[1]
        length = math.hypot(dx, dy)
        ang_deg = math.degrees(math.atan2(dy, dx))
        best_target = ang_deg
        best_diff = tol_deg
        for target in CAD_SNAP_ANGLES_DEG:
            diff = abs(ang_deg - target)
            if diff <= best_diff:
                best_diff = diff
                best_target = target
        rad = math.radians(best_target)
        dirs.append((1.0, 0.0) if length < 1e-6 else (math.cos(rad), math.sin(rad)))
        mids.append(((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5))

    def _intersect(m1: Point, d1: Point, m2: Point, d2: Point) -> Point | None:
        det = d1[0] * d2[1] - d1[1] * d2[0]
        if abs(det) < 1e-4:
            return None
        rx, ry = m2[0] - m1[0], m2[1] - m1[1]
        t = (rx * d2[1] - ry * d2[0]) / det
        return (m1[0] + t * d1[0], m1[1] + t * d1[1])

    out: list[Point] = []
    for i in range(n):
        if not closed and i == 0:
            d, m = dirs[0], mids[0]
            half_l = math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]) * 0.5
            out.append((m[0] - d[0] * half_l, m[1] - d[1] * half_l))
            continue
        if not closed and i == n - 1:
            d, m = dirs[seg_count - 1], mids[seg_count - 1]
            half_l = math.hypot(pts[n - 1][0] - pts[n - 2][0], pts[n - 1][1] - pts[n - 2][1]) * 0.5
            out.append((m[0] + d[0] * half_l, m[1] + d[1] * half_l))
            continue
        prev_i = (i - 1) % seg_count
        next_i = i % seg_count
        inter = _intersect(mids[prev_i], dirs[prev_i], mids[next_i], dirs[next_i])
        if inter is not None and math.hypot(inter[0] - pts[i][0], inter[1] - pts[i][1]) <= 4.0:
            out.append(inter)
        else:
            out.append(pts[i])
    return out


def _align_global_collinear_polygons(
    items: list[tuple[list[Point], bool]],
    scale_mm: float,
    angle_snap: bool = True,
    min_edge_len_px: float = 4.0,
) -> list[list[Point]]:
    """Snap near-collinear edges (<1.8 deg, <0.12 mm) globally onto shared lines ax+by+c=0."""
    if not items:
        return []
    offset_tol_px = max(0.8, 0.12 / max(1e-5, scale_mm))
    cos_max_diff = math.cos(math.radians(1.8))
    sin_min_cross = math.sin(math.radians(3.0))

    def _canon_normal(ux: float, uy: float) -> tuple[float, float]:
        nx, ny = -uy, ux
        if nx < -1e-6 or (abs(nx) <= 1e-6 and ny < 0.0):
            nx, ny = -nx, -ny
        return nx, ny

    def _snap_dir(dx: float, dy: float) -> tuple[float, float]:
        ang = math.degrees(math.atan2(dy, dx))
        best_target = ang
        best_diff = float("inf")
        for axis in (-180.0, -90.0, 0.0, 90.0, 180.0):
            d = abs(ang - axis)
            if d <= 2.0 and d < best_diff:
                best_diff = d
                best_target = axis
        if best_diff > 2.0 and angle_snap:
            cad_diff = 1.5
            for target in CAD_SNAP_ANGLES_DEG:
                d = abs(ang - target)
                if d <= cad_diff:
                    cad_diff = d
                    best_target = target
        rad = math.radians(best_target)
        return math.cos(rad), math.sin(rad)

    all_segs: list[dict[str, Any]] = []
    item_refs: list[list[dict[str, Any] | None]] = []
    for item_idx, (pts, closed) in enumerate(items):
        n = len(pts)
        seg_count = n if closed else max(0, n - 1)
        refs: list[dict[str, Any] | None] = [None] * seg_count
        for seg_idx in range(seg_count):
            p0, p1 = pts[seg_idx], pts[(seg_idx + 1) % n]
            dx, dy = p1[0] - p0[0], p1[1] - p0[1]
            length = math.hypot(dx, dy)
            if length < min_edge_len_px:
                continue
            ux, uy = _snap_dir(dx, dy)
            nx, ny = _canon_normal(ux, uy)
            rec: dict[str, Any] = {
                "p0": p0,
                "p1": p1,
                "mid": ((p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5),
                "len": length,
                "nx": nx,
                "ny": ny,
                "line": None,
            }
            all_segs.append(rec)
            refs[seg_idx] = rec
        item_refs.append(refs)

    by_len = sorted(all_segs, key=lambda r: r["len"], reverse=True)
    for idx, seed in enumerate(by_len):
        if seed["line"] is not None:
            continue
        cluster = [seed]
        snx, sny = seed["nx"], seed["ny"]
        smx, smy = seed["mid"]
        seed_c = -(snx * smx + sny * smy)
        for cand in by_len[idx + 1 :]:
            if cand["line"] is not None:
                continue
            if abs(snx * cand["nx"] + sny * cand["ny"]) < cos_max_diff:
                continue
            cmx, cmy = cand["mid"]
            if abs(snx * cmx + sny * cmy + seed_c) > offset_tol_px:
                continue
            e0 = abs(snx * cand["p0"][0] + sny * cand["p0"][1] + seed_c)
            e1 = abs(snx * cand["p1"][0] + sny * cand["p1"][1] + seed_c)
            if max(e0, e1) > offset_tol_px * 2.2:
                continue
            cluster.append(cand)

        w_sum = nx_sum = ny_sum = mx_sum = my_sum = 0.0
        for seg in cluster:
            sign = 1.0 if (snx * seg["nx"] + sny * seg["ny"]) >= 0.0 else -1.0
            l = seg["len"]
            w_sum += l
            nx_sum += l * seg["nx"] * sign
            ny_sum += l * seg["ny"] * sign
            mx_sum += l * seg["mid"][0]
            my_sum += l * seg["mid"][1]
        n_mag = math.hypot(nx_sum, ny_sum)
        nx_g = (nx_sum / n_mag) if n_mag > 1e-8 else snx
        ny_g = (ny_sum / n_mag) if n_mag > 1e-8 else sny
        sux, suy = _snap_dir(ny_g, -nx_g)
        nx_g, ny_g = _canon_normal(sux, suy)
        mean_mx = mx_sum / max(1e-8, w_sum)
        mean_my = my_sum / max(1e-8, w_sum)
        line_eq = (nx_g, ny_g, -(nx_g * mean_mx + ny_g * mean_my))
        for seg in cluster:
            seg["line"] = line_eq

    max_jump = max(8.0, offset_tol_px * 4.0)

    def _proj(pt: Point, eq: tuple[float, float, float]) -> Point:
        signed = eq[0] * pt[0] + eq[1] * pt[1] + eq[2]
        return (pt[0] - signed * eq[0], pt[1] - signed * eq[1])

    results: list[list[Point]] = []
    for item_idx, (pts, closed) in enumerate(items):
        n = len(pts)
        if n < 2:
            results.append(pts)
            continue
        refs = item_refs[item_idx]
        seg_count = len(refs)
        out: list[Point] = []
        for i in range(n):
            orig = pts[i]
            if not closed and i == 0:
                eq = refs[0]["line"] if refs[0] is not None else None
                out.append(_proj(orig, eq) if eq is not None else orig)
                continue
            if not closed and i == n - 1:
                eq = refs[-1]["line"] if refs[-1] is not None else None
                out.append(_proj(orig, eq) if eq is not None else orig)
                continue
            prev_rec = refs[(i - 1) % seg_count]
            next_rec = refs[i % seg_count]
            prev_eq = prev_rec["line"] if prev_rec is not None else None
            next_eq = next_rec["line"] if next_rec is not None else None
            if prev_eq is not None and next_eq is not None:
                det = prev_eq[0] * next_eq[1] - prev_eq[1] * next_eq[0]
                if abs(det) >= sin_min_cross:
                    ix = (prev_eq[1] * next_eq[2] - next_eq[1] * prev_eq[2]) / det
                    iy = (next_eq[0] * prev_eq[2] - prev_eq[0] * next_eq[2]) / det
                    if math.hypot(ix - orig[0], iy - orig[1]) <= max_jump:
                        out.append((ix, iy))
                        continue
                out.append(_proj(orig, prev_eq))
            elif prev_eq is not None:
                out.append(_proj(orig, prev_eq))
            elif next_eq is not None:
                out.append(_proj(orig, next_eq))
            else:
                out.append(orig)
        cleaned = _merge_collinear_segments(out, closed=closed, max_angle_deg=0.5, max_dev_px=0.25)
        if closed and len(cleaned) >= 3:
            orig_sign = _signed_polygon_area(pts)
            if abs(orig_sign) > 1e-6:
                cleaned = _ensure_winding_order(cleaned, "ccw" if orig_sign < 0 else "cw")
        results.append(cleaned)
    return results


def _remove_self_intersections(pts: list[Point]) -> list[Point]:
    n = len(pts)
    if n < 4:
        return pts
    out = list(pts)

    def _ccw(p1: Point, p2: Point, p3: Point) -> bool:
        return (p3[1] - p1[1]) * (p2[0] - p1[0]) > (p2[1] - p1[1]) * (p3[0] - p1[0])

    def _intersect(a: Point, b: Point, c: Point, d: Point) -> bool:
        return (_ccw(a, c, d) != _ccw(b, c, d)) and (_ccw(a, b, c) != _ccw(a, b, d))

    fixed = True
    guard = 0
    while fixed and guard < 32:
        fixed = False
        guard += 1
        for i in range(n):
            i_next = (i + 1) % n
            for j in range(i + 2, n):
                j_next = (j + 1) % n
                if j_next == i:
                    continue
                if _intersect(out[i], out[i_next], out[j], out[j_next]):
                    out[i_next : j + 1] = list(reversed(out[i_next : j + 1]))
                    fixed = True
                    break
            if fixed:
                break
    return out


def _is_simple_8_pixel(mask: np.ndarray, x: int, y: int) -> bool:
    p2 = int(mask[y - 1, x])
    p3 = int(mask[y - 1, x + 1])
    p4 = int(mask[y, x + 1])
    p5 = int(mask[y + 1, x + 1])
    p6 = int(mask[y + 1, x])
    p7 = int(mask[y + 1, x - 1])
    p8 = int(mask[y, x - 1])
    p9 = int(mask[y - 1, x - 1])

    fg_nbrs = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9
    if fg_nbrs < 2 or fg_nbrs > 6:
        return False

    transitions = (
        (p2 == 0 and p3 == 1)
        + (p3 == 0 and p4 == 1)
        + (p4 == 0 and p5 == 1)
        + (p5 == 0 and p6 == 1)
        + (p6 == 0 and p7 == 1)
        + (p7 == 0 and p8 == 1)
        + (p8 == 0 and p9 == 1)
        + (p9 == 0 and p2 == 1)
    )
    return transitions == 1


def _extract_edt_ridge_skeleton(binary_mask: np.ndarray, edt: np.ndarray) -> np.ndarray:
    h, w = binary_mask.shape
    skel = (binary_mask > 0).astype(np.uint8).copy()
    if h < 3 or w < 3:
        return skel

    skel[0, :] = 0
    skel[-1, :] = 0
    skel[:, 0] = 0
    skel[:, -1] = 0

    smooth_edt = cv2.GaussianBlur(edt.astype(np.float32), (3, 3), 0.5)
    interior = skel[1:-1, 1:-1]
    boundary_mask = (interior == 1) & (
        (skel[:-2, 1:-1] == 0)
        | (skel[2:, 1:-1] == 0)
        | (skel[1:-1, :-2] == 0)
        | (skel[1:-1, 2:] == 0)
    )
    by, bx = np.where(boundary_mask)
    if len(bx) == 0:
        return skel

    in_queue = np.zeros_like(skel, dtype=np.uint8)
    heap: list[tuple[float, int, int]] = []
    for yy, xx in zip((by + 1).tolist(), (bx + 1).tolist()):
        in_queue[yy, xx] = 1
        heap.append((float(smooth_edt[yy, xx]), xx, yy))
    heapq.heapify(heap)

    while heap:
        _, x, y = heapq.heappop(heap)
        in_queue[y, x] = 0
        if skel[y, x] == 0 or not _is_simple_8_pixel(skel, x, y):
            continue
        skel[y, x] = 0
        for dx, dy in ((0, -1), (1, 0), (0, 1), (-1, 0)):
            nx, ny = x + dx, y + dy
            if 1 <= nx < w - 1 and 1 <= ny < h - 1:
                if skel[ny, nx] == 1 and in_queue[ny, nx] == 0:
                    in_queue[ny, nx] = 1
                    heapq.heappush(heap, (float(smooth_edt[ny, nx]), nx, ny))
    return skel


def _count_enclosed_polygonal_pockets(binary_mask: np.ndarray) -> tuple[int, float]:
    bg = (binary_mask == 0).astype(np.uint8)
    num_labels, _labels, stats, _ = cv2.connectedComponentsWithStats(bg, connectivity=4)
    h, w = binary_mask.shape
    pockets = 0
    circ_sum = 0.0
    for lbl in range(1, num_labels):
        left = int(stats[lbl, cv2.CC_STAT_LEFT])
        top = int(stats[lbl, cv2.CC_STAT_TOP])
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        if left == 0 or top == 0 or left + bw >= w or top + bh >= h:
            continue
        if area < 80:
            continue
        pockets += 1
        perim_est = 2.0 * (bw + bh)
        circ_sum += min(1.0, (4.0 * math.pi * area) / max(1.0, perim_est * perim_est))
    return pockets, (circ_sum / pockets if pockets > 0 else 1.0)


def _count_distinct_foreground_colors(rgb: np.ndarray | None) -> int:
    """Count truly distinct non-background RGB clusters (>= 48 RGB units apart)."""
    if rgb is None or not hasattr(rgb, "shape") or len(rgb.shape) < 3:
        return 1
    h, w = int(rgb.shape[0]), int(rgb.shape[1])
    if h < 4 or w < 4:
        return 1
    border = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]], axis=0).astype(np.float32)
    bg = np.median(border, axis=0)
    stride = max(1, int(math.sqrt((w * h) / 60000.0)))
    sub = rgb[::stride, ::stride].reshape(-1, 3).astype(np.float32)
    d_bg = np.linalg.norm(sub - bg, axis=1)
    fg = sub[d_bg >= 34.0]
    if len(fg) < 20:
        return 1
    quant = (fg.astype(np.int32) >> 4)
    keys = (quant[:, 0] << 8) | (quant[:, 1] << 4) | quant[:, 2]
    uniq, counts = np.unique(keys, return_counts=True)
    order = np.argsort(-counts)
    total = float(len(fg))
    distinct: list[np.ndarray] = []
    for idx in order:
        if float(counts[idx]) < total * 0.008:
            break
        k = int(uniq[idx])
        c = np.array([((k >> 8) & 15) * 16 + 8, ((k >> 4) & 15) * 16 + 8, (k & 15) * 16 + 8], dtype=np.float32)
        if not any(float(np.linalg.norm(c - d)) < 48.0 for d in distinct):
            distinct.append(c)
            if len(distinct) >= 6:
                break
    return max(1, len(distinct))


def _is_canvas_border_artifact(
    min_x: float,
    max_x: float,
    min_y: float,
    max_y: float,
    width: int,
    height: int,
) -> bool:
    return (max_x - min_x) >= width * 0.97 and (max_y - min_y) >= height * 0.97


def _has_organic_curvature_dominance(
    binary_mask: np.ndarray,
    ink_field: np.ndarray | None = None,
    iso_level: float = 127.5,
) -> bool:
    if not hasattr(binary_mask, "shape"):
        return False
    h, w = int(binary_mask.shape[0]), int(binary_mask.shape[1])
    if h < 16 or w < 16:
        return False
    if ink_field is not None and hasattr(ink_field, "astype"):
        field = ink_field.astype(np.float32)
    else:
        field = ((binary_mask > 0).astype(np.float32)) * 255.0
    padded = np.pad(field, pad_width=1, mode="constant", constant_values=0.0)
    raw_contours = find_contours(padded, level=iso_level)
    if not raw_contours:
        return False

    min_dim = float(max(1, min(h, w)))
    min_area = max(64.0, float(w * h) * 0.0012)
    eps_coarse = max(1.5, min_dim * 0.0042)

    valid_loops: list[list[Point]] = []
    for rc in raw_contours:
        pts = _dedupe_contour([(float(c[1]) - 0.5, float(c[0]) - 0.5) for c in rc])
        if len(pts) < 10:
            continue
        area = _polygon_area(pts)
        if area < min_area:
            continue
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        if len(raw_contours) > 1 and _is_canvas_border_artifact(min(xs), max(xs), min(ys), max(ys), w, h):
            continue
        valid_loops.append(pts)

    if not valid_loops:
        return False

    smooth_curved = 0
    inspected = 0
    for pts in valid_loops:
        poly = _approx_poly_dp(pts, closed=True, epsilon=eps_coarse)
        poly_perim = _perimeter(poly, closed=True)
        if poly_perim < 24.0:
            continue
        inspected += 1

        ortho_len = 0.0
        straight_edge_len = 0.0
        for idx in range(len(poly)):
            a, b = poly[idx], poly[(idx + 1) % len(poly)]
            seg_l = math.hypot(b[0] - a[0], b[1] - a[1])
            deg = (math.degrees(math.atan2(b[1] - a[1], b[0] - a[0])) + 360.0) % 45.0
            if min(deg, 45.0 - deg) <= 4.0:
                ortho_len += seg_l
            if seg_l >= min_dim * 0.08:
                straight_edge_len += seg_l
        ortho_frac = ortho_len / max(1e-4, poly_perim)
        long_straight_frac = straight_edge_len / max(1e-4, poly_perim)

        corners = _find_sharp_corners(pts, angle_threshold_deg=45.0)
        anchors = corners if len(corners) >= 2 else [0, len(pts) // 2]

        curved_perim = total_span_perim = 0.0
        for s_idx in range(len(anchors)):
            a_i = anchors[s_idx]
            b_i = anchors[(s_idx + 1) % len(anchors)]
            sub = (pts[a_i:] + pts[: b_i + 1]) if b_i <= a_i else pts[a_i : b_i + 1]
            if len(sub) < 4:
                continue
            chord = math.hypot(sub[-1][0] - sub[0][0], sub[-1][1] - sub[0][1])
            span_len = _perimeter(sub, closed=False)
            total_span_perim += span_len
            if chord < 8.0:
                continue
            max_dev = max((_perpendicular_distance(p, sub[0], sub[-1]) for p in sub[1:-1]), default=0.0)
            if max_dev >= max(2.0, chord * 0.055):
                curved_perim += span_len

        loop_perim = _perimeter(pts, closed=True)
        loop_area = _polygon_area(pts)
        circularity = (4.0 * math.pi * loop_area) / (loop_perim * loop_perim) if loop_perim > 0 else 0.0
        is_circle_primitive = circularity >= 0.84
        curved_ratio = curved_perim / total_span_perim if total_span_perim > 0 else 0.0
        if not is_circle_primitive and curved_ratio >= 0.45 and ortho_frac < 0.45 and long_straight_frac < 0.45 and len(poly) >= 7:
            smooth_curved += 1

    return inspected > 0 and (float(smooth_curved) / float(inspected)) > 0.30


def detect_engine_mode(
    binary_mask: np.ndarray,
    edt: np.ndarray,
    distinct_color_count: int = 1,
    ink_field: np.ndarray | None = None,
    iso_level: float = 127.5,
) -> ResolvedMode:
    """Detect uniform CAD, Organic Curve, Polygonal Fretwork, or multi-color Graphic Fill."""
    h, w = binary_mask.shape
    min_dim = float(max(1, min(h, w)))
    fg_count = int(np.count_nonzero(binary_mask))
    if fg_count == 0:
        return "cad_centerline"

    if distinct_color_count >= 3:
        return "contour_logo"

    fg_ratio = float(fg_count) / float(h * w)
    max_edt = float(np.max(edt))
    max_edt_ratio = max_edt / min_dim

    n_up = np.roll(edt, 1, axis=0)
    s_dn = np.roll(edt, -1, axis=0)
    w_lt = np.roll(edt, 1, axis=1)
    e_rt = np.roll(edt, -1, axis=1)
    ridge = (binary_mask > 0) & (
        ((edt > n_up) & (edt >= s_dn))
        | ((edt >= n_up) & (edt > s_dn))
        | ((edt > w_lt) & (edt >= e_rt))
        | ((edt >= w_lt) & (edt > e_rt))
    )
    ridge_vals = edt[ridge]
    filtered_ridge = ridge_vals[ridge_vals >= 2.2]
    if len(filtered_ridge) >= 12:
        ridge_vals = filtered_ridge
    elif len(ridge_vals) < 12:
        ridge_vals = edt[binary_mask > 0]

    mean_w = float(np.mean(ridge_vals))
    std_w = float(np.std(ridge_vals))
    cv_w = std_w / max(1e-4, mean_w)
    p25 = float(np.percentile(ridge_vals, 25))
    p90 = float(np.percentile(ridge_vals, 90))
    ratio_90_25 = p90 / max(1.0, p25)

    total_comps = non_dash_comps = non_ring_glyph_comps = solid_large_comps = 0
    num_labels, _labels, stats, _centroids = cv2.connectedComponentsWithStats(
        (binary_mask > 0).astype(np.uint8), connectivity=8
    )
    img_area = float(h * w)
    for lbl in range(1, num_labels):
        bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
        bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
        area = int(stats[lbl, cv2.CC_STAT_AREA])
        if area < 16:
            continue
        total_comps += 1
        fill = float(area) / float(max(1, bw * bh))
        is_tiny_dash = min(bw, bh) <= 0.02 * min_dim and max(bw, bh) <= 0.05 * min_dim and fill >= 0.70
        is_hollow_frame = max(bw, bh) >= 0.25 * min_dim and fill < 0.22
        is_small_ring = (
            bw <= 0.14 * min_dim
            and bh <= 0.14 * min_dim
            and abs(bw - bh) <= 0.2 * max(bw, bh)
            and 0.28 <= fill <= 0.58
        )
        if not is_tiny_dash:
            non_dash_comps += 1
        if not is_tiny_dash and not is_hollow_frame and (area >= 48 or max(bw, bh) >= 14) and not is_small_ring:
            non_ring_glyph_comps += 1
        if not is_tiny_dash and not is_small_ring and area >= 0.003 * img_area and fill >= 0.42:
            solid_large_comps += 1

    if non_dash_comps <= 2 and max_edt_ratio <= 0.0145:
        pockets, avg_circ = _count_enclosed_polygonal_pockets(binary_mask)
        if pockets >= 7 and avg_circ < 0.85:
            return "polygonal_fretwork"

    if (
        max_edt_ratio > 0.0145
        or fg_ratio > 0.135
        or (cv_w > 0.44 and ratio_90_25 > 2.4)
        or solid_large_comps >= 2
        or non_ring_glyph_comps >= 8
        or (total_comps >= 18 and non_dash_comps >= 10)
    ):
        if _has_organic_curvature_dominance(binary_mask, ink_field, iso_level):
            return "organic_curve"
        return "polygonal_fretwork"

    return "cad_centerline"


def _extract_skeleton_chains(skel: np.ndarray) -> list[tuple[list[Point], bool]]:
    height, width = skel.shape
    ys, xs = np.where(skel > 0)
    if len(xs) == 0:
        return []

    fg = set(zip(xs.tolist(), ys.tolist()))
    adj: dict[tuple[int, int], set[tuple[int, int]]] = {}
    for x, y in fg:
        nbrs: set[tuple[int, int]] = set()
        for dx, dy in _NEIGHBORS_8:
            nx, ny = x + dx, y + dy
            if 0 <= nx < width and 0 <= ny < height and (nx, ny) in fg:
                nbrs.add((nx, ny))
        adj[(x, y)] = nbrs

    for x, y in fg:
        has_n = (x, y - 1) in fg
        has_s = (x, y + 1) in fg
        has_w = (x - 1, y) in fg
        has_e = (x + 1, y) in fg
        for cond, a, b in (
            (has_n and has_e, (x, y - 1), (x + 1, y)),
            (has_n and has_w, (x, y - 1), (x - 1, y)),
            (has_s and has_e, (x, y + 1), (x + 1, y)),
            (has_s and has_w, (x, y + 1), (x - 1, y)),
        ):
            if cond and b in adj[a]:
                adj[a].discard(b)
                adj[b].discard(a)

    adj_list: dict[tuple[int, int], list[tuple[int, int]]] = {k: sorted(v) for k, v in adj.items()}
    visited_edges: set[tuple[tuple[int, int], tuple[int, int]]] = set()

    def edge_key(a: tuple[int, int], b: tuple[int, int]) -> tuple[tuple[int, int], tuple[int, int]]:
        return (a, b) if a <= b else (b, a)

    chains: list[tuple[list[Point], bool]] = []
    nodes = [p for p, nbrs in adj_list.items() if len(nbrs) != 2]
    for start in nodes:
        for nxt in adj_list[start]:
            ek = edge_key(start, nxt)
            if ek in visited_edges:
                continue
            visited_edges.add(ek)
            chain: list[Point] = [(float(start[0]), float(start[1])), (float(nxt[0]), float(nxt[1]))]
            prev, curr = start, nxt
            while len(adj_list[curr]) == 2:
                n0, n1 = adj_list[curr]
                cand = n1 if n0 == prev else n0
                ek2 = edge_key(curr, cand)
                if ek2 in visited_edges:
                    break
                visited_edges.add(ek2)
                chain.append((float(cand[0]), float(cand[1])))
                prev, curr = curr, cand
            is_closed = curr == start and len(chain) >= 4
            if is_closed:
                chain.pop()
            if len(chain) >= 3:
                chains.append((chain, is_closed))

    for start, nbrs in adj_list.items():
        if len(nbrs) != 2:
            continue
        for nxt in nbrs:
            ek = edge_key(start, nxt)
            if ek in visited_edges:
                continue
            visited_edges.add(ek)
            chain = [(float(start[0]), float(start[1])), (float(nxt[0]), float(nxt[1]))]
            prev, curr = start, nxt
            while True:
                if len(adj_list[curr]) != 2:
                    break
                n0, n1 = adj_list[curr]
                cand = n1 if n0 == prev else n0
                if cand == start:
                    visited_edges.add(edge_key(curr, cand))
                    break
                ek2 = edge_key(curr, cand)
                if ek2 in visited_edges:
                    break
                visited_edges.add(ek2)
                chain.append((float(cand[0]), float(cand[1])))
                prev, curr = curr, cand
            if len(chain) >= 4:
                chains.append((chain, True))

    return chains


def _prune_skeleton_spurs(
    chains: list[tuple[list[Point], bool]],
    min_spur_len_px: float,
) -> list[tuple[list[Point], bool]]:
    if min_spur_len_px <= 0 or len(chains) <= 1:
        return chains

    def key_of(pt: Point) -> tuple[int, int]:
        return (round(pt[0] * 2.0), round(pt[1] * 2.0))

    degree: dict[tuple[int, int], int] = {}
    for pts, is_closed in chains:
        if is_closed or len(pts) < 2:
            continue
        k0, k1 = key_of(pts[0]), key_of(pts[-1])
        degree[k0] = degree.get(k0, 0) + 1
        degree[k1] = degree.get(k1, 0) + 1

    kept: list[tuple[list[Point], bool]] = []
    for pts, is_closed in chains:
        if is_closed or len(pts) < 2:
            kept.append((pts, is_closed))
            continue
        if _perimeter(pts, closed=False) >= min_spur_len_px:
            kept.append((pts, is_closed))
            continue
        d0 = degree.get(key_of(pts[0]), 1)
        d1 = degree.get(key_of(pts[-1]), 1)
        if (d0 >= 2 and d1 == 1) or (d1 >= 2 and d0 == 1):
            continue
        kept.append((pts, is_closed))
    return kept


def _classify_dashed_hidden_chains(open_chains: list[list[Point]], scale_mm: float) -> list[bool]:
    meta: list[tuple[Point, Point, float, float] | None] = []
    for pts in open_chains:
        if len(pts) < 2:
            meta.append(None)
            continue
        p0, p1 = pts[0], pts[-1]
        chord_px = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
        meta.append((
            (p0[0] * scale_mm, p0[1] * scale_mm),
            (p1[0] * scale_mm, p1[1] * scale_mm),
            (p1[0] - p0[0]) / max(1e-6, chord_px),
            (p1[1] - p0[1]) / max(1e-6, chord_px),
        ))

    cands: list[tuple[int, Point, float, float, float]] = []
    for i, pts in enumerate(open_chains):
        if len(pts) < 2 or meta[i] is None:
            continue
        p0, p1 = pts[0], pts[-1]
        path_len_px = _perimeter(pts, closed=False)
        chord_px = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
        len_mm = chord_px * scale_mm
        if 0.8 <= len_mm <= 12.0 and chord_px >= 0.9 * path_len_px:
            e0, e1, ux, uy = meta[i]  # type: ignore[misc]
            touched_junction = False
            for ep in (e0, e1):
                for k, om in enumerate(meta):
                    if k == i or om is None:
                        continue
                    oe0, oe1, oux, ouy = om
                    d_end = min(math.hypot(ep[0] - oe0[0], ep[1] - oe0[1]), math.hypot(ep[0] - oe1[0], ep[1] - oe1[1]))
                    if d_end <= 0.75 and abs(ux * oux + uy * ouy) < 0.88:
                        touched_junction = True
                        break
                if touched_junction:
                    break
            if touched_junction:
                continue
            mid = ((p0[0] + p1[0]) * 0.5 * scale_mm, (p0[1] + p1[1]) * 0.5 * scale_mm)
            cands.append((i, mid, ux, uy, len_mm))
    dashed_flags = [False] * len(open_chains)
    for i, m1, ux1, uy1, l1 in cands:
        neighbors = 0
        for j, m2, ux2, uy2, l2 in cands:
            if i == j:
                continue
            if abs(ux1 * ux2 + uy1 * uy2) < 0.996:
                continue
            dx, dy = m2[0] - m1[0], m2[1] - m1[1]
            perp_mm = abs(-uy1 * dx + ux1 * dy)
            along_mm = abs(ux1 * dx + uy1 * dy)
            gap_mm = along_mm - (l1 + l2) * 0.5
            if perp_mm <= 0.65 and gap_mm >= 0.15 and along_mm <= max(l1, l2) * 4.5:
                neighbors += 1
        if neighbors >= 1:
            dashed_flags[i] = True
    return dashed_flags


def _snap_orthogonal_45(pts: list[Point], closed: bool, tol_deg: float = 5.0) -> list[Point]:
    if len(pts) < 2:
        return pts
    snapped = [list(p) for p in pts]
    n = len(snapped)
    seg_count = n if closed else n - 1
    for i in range(seg_count):
        j = (i + 1) % n
        x0, y0 = snapped[i]
        x1, y1 = snapped[j]
        dx, dy = x1 - x0, y1 - y0
        length = math.hypot(dx, dy)
        if length < 1e-4:
            continue
        angle_deg = math.degrees(math.atan2(dy, dx))
        nearest_45 = round(angle_deg / 45.0) * 45.0
        if abs(angle_deg - nearest_45) <= tol_deg:
            rad = math.radians(nearest_45)
            if not (closed and j == 0):
                snapped[j][0] = x0 + length * math.cos(rad)
                snapped[j][1] = y0 + length * math.sin(rad)
    return [(p[0], p[1]) for p in snapped]


def _approx_poly_dp(pts: list[Point], closed: bool, epsilon: float) -> list[Point]:
    if len(pts) < 3:
        return pts
    n = len(pts)
    corners = _find_sharp_corners(pts, angle_threshold_deg=25.0, closed=closed) if n >= 8 else []
    if not closed and corners:
        anchors = sorted({0, *corners, n - 1})
        out: list[Point] = []
        for idx in range(len(anchors) - 1):
            span = pts[anchors[idx] : anchors[idx + 1] + 1]
            contour = np.asarray(span, dtype=np.float32).reshape((-1, 1, 2))
            approx = cv2.approxPolyDP(contour, epsilon, False)
            seg = [(float(p[0][0]), float(p[0][1])) for p in approx]
            out.extend(seg if idx == 0 else seg[1:])
        if len(out) >= 2:
            return out
    if closed and len(corners) >= 1:
        anchor_set = set(corners)
        if len(anchor_set) < 3:
            c0 = corners[0]
            far_idx = max((i for i in range(n) if i not in anchor_set), key=lambda i: math.hypot(pts[i][0] - pts[c0][0], pts[i][1] - pts[c0][1]), default=(c0 + n // 2) % n)
            anchor_set.add(far_idx)
            if len(anchor_set) < 3:
                anchor_set.add((c0 + n // 3) % n)
        anchors = sorted(anchor_set)
        if len(anchors) >= 3:
            combined: list[Point] = []
            for idx in range(len(anchors)):
                a = anchors[idx]
                b = anchors[(idx + 1) % len(anchors)]
                span = pts[a : b + 1] if b > a else (pts[a:] + pts[: b + 1])
                contour = np.asarray(span, dtype=np.float32).reshape((-1, 1, 2))
                approx = cv2.approxPolyDP(contour, epsilon, False)
                combined.extend([(float(p[0][0]), float(p[0][1])) for p in approx][:-1])
            if len(combined) >= 3:
                return combined
    contour = np.asarray(pts, dtype=np.float32).reshape((-1, 1, 2))
    approx = cv2.approxPolyDP(contour, epsilon, closed)
    return [(float(p[0][0]), float(p[0][1])) for p in approx]


def _rotate_closed_for_arcs(pts: list[Point]) -> list[Point]:
    n = len(pts)
    if n < 8:
        return pts
    step = max(3, min(18, n // 18))
    sharpest_idx, sharpest_dot = 0, 2.0
    dots = [1.0] * n
    for i in range(n):
        p_prev, p_curr, p_next = pts[(i - step) % n], pts[i], pts[(i + step) % n]
        v1x, v1y = p_curr[0] - p_prev[0], p_curr[1] - p_prev[1]
        v2x, v2y = p_next[0] - p_curr[0], p_next[1] - p_curr[1]
        l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
        if l1 < 1e-4 or l2 < 1e-4:
            continue
        dot = (v1x * v2x + v1y * v2y) / (l1 * l2)
        dots[i] = dot
        if dot < sharpest_dot:
            sharpest_dot, sharpest_idx = dot, i
    if sharpest_dot < 0.72:
        return pts[sharpest_idx:] + pts[:sharpest_idx]
    best_run_len = best_mid_idx = cur_len = cur_start = 0
    for p_idx in range(n * 2):
        idx = p_idx % n
        if dots[idx] >= 0.996:
            if cur_len == 0:
                cur_start = p_idx
            cur_len += 1
            if cur_len > best_run_len and cur_len <= n:
                best_run_len = cur_len
                best_mid_idx = (cur_start + cur_len // 2) % n
        else:
            cur_len = 0
    return pts[best_mid_idx:] + pts[:best_mid_idx]


def _is_smooth_circular_arc(
    segment: list[Point],
    cx: float,
    cy: float,
    r: float,
    min_sweep_deg: float = 40.0,
    check_poly_gate: bool = True,
    min_radius_px: float = 12.0,
) -> bool:
    seg_len = _perimeter(segment, closed=False)
    if len(segment) < 12 or r < min_radius_px:
        return False
    if check_poly_gate and seg_len < 24.0:
        return False

    p0, p1 = segment[0], segment[-1]
    chord_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
    max_sagitta = max((_perpendicular_distance(p, p0, p1) for p in segment[1:-1]), default=0.0)
    if max_sagitta < (3.0 if min_sweep_deg >= 35.0 else 0.35):
        return False

    angles = [math.atan2(p[1] - cy, p[0] - cx) for p in segment]
    total_sweep = 0.0
    pos_steps = neg_steps = 0
    for idx in range(1, len(angles)):
        da = angles[idx] - angles[idx - 1]
        while da > math.pi:
            da -= 2.0 * math.pi
        while da < -math.pi:
            da += 2.0 * math.pi
        total_sweep += da
        if da > 0.004:
            pos_steps += 1
        elif da < -0.004:
            neg_steps += 1

    abs_sweep_deg = math.degrees(abs(total_sweep))
    if abs_sweep_deg < min_sweep_deg:
        return False
    if pos_steps > 0 and neg_steps > 0 and min(pos_steps, neg_steps) > 3:
        return False

    if check_poly_gate:
        eps = max(0.4, 0.008 * seg_len)
        poly = _approx_poly_dp(segment, closed=False, epsilon=eps)
        if len(poly) < 4 and _max_polyline_deviation(segment, poly) <= 1.2:
            return False

    if len(segment) >= 16:
        step = max(4, min(12, len(segment) // 8))
        for k in range(step, len(segment) - step):
            a, b, c = segment[k - step], segment[k], segment[k + step]
            v1x, v1y = b[0] - a[0], b[1] - a[1]
            v2x, v2y = c[0] - b[0], c[1] - b[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 > 2.0 and l2 > 2.0:
                cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
                if math.degrees(math.acos(cos_t)) > 34.0:
                    return False

    if min_sweep_deg >= 35.0:
        if check_poly_gate and seg_len < min_radius_px * 2.4 and abs_sweep_deg < 75.0:
            return False
        if len(segment) >= 24:
            q1, q3 = len(segment) // 4, (3 * len(segment) + 3) // 4
            mid50_sagitta = max(
                (_perpendicular_distance(segment[idx], segment[q1], segment[q3]) for idx in range(q1 + 1, min(q3, len(segment)))),
                default=0.0,
            )
            if mid50_sagitta < max(1.2, r * 0.015):
                return False
        mid_idx = len(segment) // 2
        left_bulge = max((_perpendicular_distance(p, p0, segment[mid_idx]) for p in segment[1:mid_idx]), default=0.0)
        right_bulge = max((_perpendicular_distance(p, segment[mid_idx], p1) for p in segment[mid_idx + 1 : -1]), default=0.0)
        if chord_len > 4.0 and (left_bulge < max(1.0, r * 0.012) or right_bulge < max(1.0, r * 0.012)):
            return False

    return True


def _enforce_slot_arc_tangency(
    in_seg: list[Point] | None,
    out_seg: list[Point] | None,
    p_start: Point,
    p_end: Point,
    r: float,
    arc_len: float | None = None,
) -> tuple[Point, Point, float]:
    if in_seg and len(in_seg) >= 2 and out_seg and len(out_seg) >= 2:
        p_in0, p_in1 = in_seg[-2], in_seg[-1]
        p_out0, p_out1 = out_seg[0], out_seg[1]
        ux1, uy1 = p_in1[0] - p_in0[0], p_in1[1] - p_in0[1]
        ux2, uy2 = p_out1[0] - p_out0[0], p_out1[1] - p_out0[1]
        l1, l2 = math.hypot(ux1, uy1), math.hypot(ux2, uy2)
        if l1 > 2.0 and l2 > 2.0:
            ux1, uy1 = ux1 / l1, uy1 / l1
            ux2, uy2 = ux2 / l2, uy2 / l2
            if ux1 * ux2 + uy1 * uy2 < -0.92:
                nx, ny = -uy1, ux1
                signed_gap = (p_out0[0] - p_in1[0]) * nx + (p_out0[1] - p_in1[1]) * ny
                wall_gap = abs(signed_gap)
                half_gap = wall_gap * 0.5
                is_slot_semicircle = (
                    wall_gap > 4.0
                    and abs(r - half_gap) <= wall_gap * 0.35
                    and (arc_len is None or arc_len <= 1.25 * math.pi * r)
                )
                if is_slot_semicircle:
                    r_tan = half_gap
                    t_proj = ((p_out0[0] - p_in1[0]) * ux1 + (p_out0[1] - p_in1[1]) * uy1) * 0.5
                    new_start = (p_in1[0] + t_proj * ux1, p_in1[1] + t_proj * uy1)
                    sign_n = 1.0 if signed_gap >= 0 else -1.0
                    new_end = (new_start[0] + sign_n * wall_gap * nx, new_start[1] + sign_n * wall_gap * ny)
                    return new_start, new_end, r_tan
    chord = math.hypot(p_end[0] - p_start[0], p_end[1] - p_start[1])
    return p_start, p_end, max(r, chord * 0.5 + 1e-4)


def _polygon_to_path_d(
    pts_px: list[Point],
    scale_mm: float,
    closed: bool,
    decimals: int = 3,
) -> tuple[str, int]:
    if len(pts_px) < 2:
        return "", 0
    cur_fx = _fmt(pts_px[0][0] * scale_mm, decimals)
    cur_fy = _fmt(pts_px[0][1] * scale_mm, decimals)
    cmds = [f"M{cur_fx} {cur_fy}"]
    line_count = 0
    for px, py in pts_px[1:]:
        nx = _fmt(px * scale_mm, decimals)
        ny = _fmt(py * scale_mm, decimals)
        if nx == cur_fx and ny == cur_fy:
            continue
        if ny == cur_fy:
            cmds.append(f"H{nx}")
        elif nx == cur_fx:
            cmds.append(f"V{ny}")
        else:
            cmds.append(f"L{nx} {ny}")
        cur_fx, cur_fy = nx, ny
        line_count += 1
    if closed:
        cmds.append("Z")
        line_count += 1
    return "".join(cmds), line_count


def _fit_open_arc_between_corners(
    pts: list[Point],
    start_idx: int,
    end_idx: int,
    min_radius_px: float,
    max_err_px: float,
    upscale_factor: float,
) -> tuple[int, int, float, float, float, float] | None:
    span_count = end_idx - start_idx + 1
    if span_count < 5:
        return None
    max_trim = min(3, int((end_idx - start_idx) * 0.08))

    for trim in range(max_trim + 1):
        s = start_idx + trim
        e = end_idx - trim
        if e - s + 1 < 5:
            break
        sub = pts[s : e + 1]
        fit = fit_circle_taubin(sub)
        if fit is None or fit[2] < min_radius_px or fit[3] > max_err_px:
            continue

        cx, cy, r, _err = fit
        total_sweep = 0.0
        pos_steps = neg_steps = 0
        prev_ang = math.atan2(sub[0][1] - cy, sub[0][0] - cx)
        for pt in sub[1:]:
            ang = math.atan2(pt[1] - cy, pt[0] - cx)
            da = ang - prev_ang
            while da > math.pi:
                da -= 2.0 * math.pi
            while da < -math.pi:
                da += 2.0 * math.pi
            total_sweep += da
            if da > 0.004:
                pos_steps += 1
            elif da < -0.004:
                neg_steps += 1
            prev_ang = ang

        abs_sweep_deg = math.degrees(abs(total_sweep))
        if abs_sweep_deg < 25.0:
            continue
        if pos_steps > 0 and neg_steps > 0 and min(pos_steps, neg_steps) > max(1, int(len(sub) * 0.12)):
            continue

        p0, p1 = sub[0], sub[-1]
        max_sagitta = max((_perpendicular_distance(p, p0, p1) for p in sub[1:-1]), default=0.0)
        min_sag = 0.8 if abs_sweep_deg >= 180.0 else max(0.8, r * 0.01)
        if abs_sweep_deg < 180.0 and max_sagitta < min_sag:
            continue

        poly = _approx_poly_dp(sub, closed=False, epsilon=max(0.4, 0.008 * _perimeter(sub, closed=False)))
        if abs_sweep_deg < 120.0 and _max_polyline_deviation(sub, poly) <= max(0.85, 0.4 * upscale_factor):
            continue

        return s, e, cx, cy, r, total_sweep
    return None


def _snap_endpoint_to_circle(
    pt: Point,
    dir_seg: list[Point] | None,
    from_end: bool,
    cx: float,
    cy: float,
    r: float,
    max_dist_px: float,
) -> Point:
    if dir_seg and len(dir_seg) >= 2:
        p_a = dir_seg[-2] if from_end else dir_seg[1]
        p_b = dir_seg[-1] if from_end else dir_seg[0]
        dx, dy = p_b[0] - p_a[0], p_b[1] - p_a[1]
        length = math.hypot(dx, dy)
        if length > 1e-4:
            ux, uy = dx / length, dy / length
            fx, fy = p_b[0] - cx, p_b[1] - cy
            b = 2.0 * (fx * ux + fy * uy)
            c = fx * fx + fy * fy - r * r
            disc = b * b - 4.0 * c
            if disc >= 0.0:
                sq = math.sqrt(disc)
                t1 = (-b - sq) * 0.5
                t2 = (-b + sq) * 0.5
                t_best = t1 if abs(t1) <= abs(t2) else t2
                if abs(t_best) <= max_dist_px:
                    return (p_b[0] + t_best * ux, p_b[1] + t_best * uy)
    d = math.hypot(pt[0] - cx, pt[1] - cy)
    if d > 1e-5 and abs(d - r) <= max_dist_px:
        return (cx + ((pt[0] - cx) / d) * r, cy + ((pt[1] - cy) / d) * r)
    return pt


def _build_path_with_arcs(
    raw_pts: list[Point],
    closed: bool,
    scale_mm: float,
    epsilon_px: float,
    upscale_factor: float = 1.0,
    angle_snap: bool = True,
    desired_winding: Literal["ccw", "cw"] | None = None,
    allow_beziers: bool = True,
) -> tuple[str, int, int, int, list[Point] | None]:
    """Simplify chain into straight L/H/V + tangent-enforced A arcs (+ optional G1 Beziers)."""
    oriented_raw = _ensure_winding_order(raw_pts, desired_winding) if (closed and desired_winding) else raw_pts
    sharp_win = max(4.0, min(18.0, 4.0 * upscale_factor))
    raw_sharp_corners = (
        _find_sharp_corners(oriented_raw, angle_threshold_deg=35.0, closed=closed, window_px_override=sharp_win)
        if len(oriented_raw) >= 8
        else []
    )

    corner_bounds: list[int] = []
    if closed and raw_sharp_corners:
        c0 = raw_sharp_corners[0]
        rot = oriented_raw[c0:] + oriented_raw[:c0]
        pts_work = [*rot, rot[0]]
        orig_n = len(oriented_raw)
        corner_bounds = [*sorted((c - c0) % orig_n for c in raw_sharp_corners), orig_n]
    else:
        pts_work = _rotate_closed_for_arcs(oriented_raw) if closed else oriented_raw
        if closed and len(pts_work) >= 3:
            pts_work = [*pts_work, pts_work[0]]
        if not closed and raw_sharp_corners:
            corner_bounds = sorted({0, *raw_sharp_corners, len(pts_work) - 1})

    n = len(pts_work)
    if n < 2:
        return "", 0, 0, 0, None

    min_radius_px = max(12.0, 5.0 * upscale_factor)
    corner_arc_err_px = min(2.8 * upscale_factor, max(0.95 * upscale_factor, 0.08 / max(1e-5, scale_mm)))
    arc_spans: list[tuple[int, int, float, float, float, float | None]] = []

    if len(corner_bounds) >= 2:
        for cb in range(len(corner_bounds) - 1):
            a, b = corner_bounds[cb], corner_bounds[cb + 1]
            hit = _fit_open_arc_between_corners(pts_work, a, b, min_radius_px, corner_arc_err_px, upscale_factor)
            if hit is not None:
                arc_spans.append((hit[0], hit[1], hit[2], hit[3], hit[4], hit[5]))

    if not arc_spans:
        base_seed = max(24, round(12.0 * upscale_factor))
        seed_spans = (base_seed * 3, base_seed * 2, base_seed)
        i = 0
        while i < n - 14:
            probe_end = min(n - 1, i + base_seed)
            pa, pb = pts_work[i], pts_work[probe_end]
            probe_sagitta = max((_perpendicular_distance(pts_work[k], pa, pb) for k in range(i + 1, probe_end)), default=0.0)
            if probe_sagitta < 0.45 and i + base_seed * 2 < n:
                pc = pts_work[i + base_seed * 2]
                wide_sagitta = max((_perpendicular_distance(pts_work[k], pa, pc) for k in range(i + 1, i + base_seed * 2, 2)), default=0.0)
                if wide_sagitta < 0.7:
                    i += base_seed
                    continue

            wide_end = min(n, i + base_seed)
            init_fit: tuple[float, float, float, float] | None = None
            for span_len in seed_spans:
                if i + span_len > n and span_len > base_seed:
                    continue
                cand_end = min(n, i + span_len)
                seg_cand = pts_work[i:cand_end]
                if len(seg_cand) < 14:
                    continue
                fit = fit_circle_taubin(seg_cand)
                if (
                    fit is not None
                    and fit[2] >= min_radius_px
                    and fit[3] <= min(2.2, max(1.3, fit[2] * 0.02))
                    and (probe_sagitta >= 0.45 or len(seg_cand) >= 24)
                    and _is_smooth_circular_arc(seg_cand, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
                ):
                    wide_end, init_fit = cand_end, fit
                    break

            if init_fit is None:
                i += 8 if probe_sagitta < 0.45 else 3
                continue

            def _expand_arc_from(start_at: int, initial_end: int, initial_fit: tuple[float, float, float, float]):
                cur_end = initial_end
                cur_fit = initial_fit
                step_end = cur_end + 12
                while step_end <= n:
                    seg = pts_work[start_at:step_end]
                    fit = fit_circle_taubin(seg)
                    if (
                        fit is not None
                        and fit[2] >= min_radius_px
                        and fit[3] <= min(3.5, max(2.0, fit[2] * 0.018))
                        and _is_smooth_circular_arc(seg, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
                    ):
                        cur_end, cur_fit = step_end, fit
                        if step_end == n:
                            break
                        step_end = min(n, step_end + 12)
                    else:
                        break
                while cur_end < n:
                    seg = pts_work[start_at : cur_end + 1]
                    fit = fit_circle_taubin(seg)
                    if (
                        fit is not None
                        and fit[2] >= min_radius_px
                        and fit[3] <= min(3.5, max(2.0, fit[2] * 0.018))
                        and _is_smooth_circular_arc(seg, fit[0], fit[1], fit[2], 5.0, False, min_radius_px)
                    ):
                        cur_end += 1
                        cur_fit = fit
                    else:
                        break
                return cur_end, cur_fit

            best_start = i
            best_end, best_fit = _expand_arc_from(i, wide_end, init_fit)
            if best_end < n:
                max_shift = min(round(14.0 * upscale_factor), int((best_end - i) * 0.45))
                for shift in range(4, max_shift + 1, 4):
                    cand_start = i + shift
                    if best_end - cand_start < 14:
                        break
                    seed_end = min(n, max(best_end, cand_start + base_seed))
                    seed_seg = pts_work[cand_start:seed_end]
                    seed_fit = fit_circle_taubin(seed_seg)
                    if (
                        seed_fit is not None
                        and seed_fit[2] >= min_radius_px
                        and seed_fit[3] <= min(2.4, max(1.35, seed_fit[2] * 0.02))
                        and _is_smooth_circular_arc(seed_seg, seed_fit[0], seed_fit[1], seed_fit[2], 5.0, False, min_radius_px)
                    ):
                        cand_end, cand_fit = _expand_arc_from(cand_start, seed_end, seed_fit)
                        if cand_end > best_end + max(8, round(6.0 * upscale_factor)):
                            best_start, best_end, best_fit = cand_start, cand_end, cand_fit

            final_seg = pts_work[best_start:best_end]
            p0_f, p1_f = final_seg[0], final_seg[-1]
            sweep_approx = (
                math.degrees(2.0 * math.asin(min(1.0, math.hypot(p1_f[0] - p0_f[0], p1_f[1] - p0_f[1]) / (2.0 * best_fit[2]))))
                if best_fit[2] > 1.0
                else 0.0
            )
            tight_enough = sweep_approx >= 85.0 or best_fit[3] <= min(1.65, best_fit[2] * 0.011)
            if tight_enough and _is_smooth_circular_arc(final_seg, best_fit[0], best_fit[1], best_fit[2], 40.0, True, min_radius_px):
                arc_spans.append((best_start, best_end - 1, best_fit[0], best_fit[1], best_fit[2], None))
                i = best_end - 1
            else:
                i += 3

        if len(arc_spans) >= 2:
            m = 0
            while m < len(arc_spans) - 1:
                s1 = arc_spans[m]
                s2 = arc_spans[m + 1]
                if s2[0] - s1[1] <= 4:
                    max_trim = min(round(8.0 * upscale_factor), int((s1[1] - s1[0]) * 0.2))
                    trim_opts = []
                    for t in (0, 4, 8, max_trim):
                        if t <= max_trim and t not in trim_opts:
                            trim_opts.append(t)
                    merged_fit = None
                    for t_a in trim_opts:
                        for t_b in trim_opts:
                            cs = s1[0] + t_a
                            ce = s2[1] - t_b
                            if ce - cs < 16:
                                continue
                            seg = pts_work[cs : ce + 1]
                            fit = fit_circle_taubin(seg)
                            if (
                                fit is not None
                                and fit[2] >= min_radius_px
                                and fit[3] <= min(3.5, max(2.0, fit[2] * 0.022))
                                and _is_smooth_circular_arc(seg, fit[0], fit[1], fit[2], 40.0, True, min_radius_px)
                            ):
                                merged_fit = (cs, ce, fit[0], fit[1], fit[2], None)
                                break
                        if merged_fit is not None:
                            break
                    if merged_fit is not None:
                        arc_spans[m : m + 2] = [merged_fit]
                        continue
                m += 1

    max_micro_len_px = max(
        0.35 / max(1e-5, scale_mm),
        min(0.85 / max(1e-5, scale_mm), 5.2 * upscale_factor),
    )
    min_neighbor_len_px = max(6.0 * upscale_factor, 1.5 / max(1e-5, scale_mm))

    if not arc_spans:
        poly = _approx_poly_dp(oriented_raw, closed=closed, epsilon=epsilon_px)
        poly = _merge_collinear_segments(
            poly,
            closed=closed,
            max_angle_deg=4.5 if not allow_beziers else 3.0,
            max_dev_px=max(2.0, 1.0 * upscale_factor) if not allow_beziers else max(1.6, 0.9 * upscale_factor),
        )
        poly = _collapse_corner_bevels(
            poly,
            closed=closed,
            max_bevel_len_px=max(5.0, 3.0 * upscale_factor),
            min_neighbor_len_px=max(10.0, 5.0 * upscale_factor),
        )
        if angle_snap:
            poly = _snap_cad_angles(poly, closed=closed, tol_deg=1.5)
            poly = _merge_collinear_segments(poly, closed=closed, max_angle_deg=2.0, max_dev_px=max(1.2, 0.5 * upscale_factor))
        poly = _weld_corner_vertices(poly, closed=closed, max_micro_len_px=max_micro_len_px, min_neighbor_len_px=min_neighbor_len_px)
        poly = snap_sharp_apex_intersections(poly, closed=closed, scale_mm=scale_mm, upscale_factor=upscale_factor)
        if closed:
            poly = _remove_self_intersections(poly)
            if desired_winding:
                poly = _ensure_winding_order(poly, desired_winding)

        if not allow_beziers:
            d_poly, l_cnt = _polygon_to_path_d(poly, scale_mm, closed, decimals=3)
            return d_poly, 0, 0, l_cnt, poly

        poly_closed = [*poly, poly[0]] if (closed and len(poly) >= 3) else poly
        poly_err = _max_polyline_deviation(oriented_raw, poly_closed)
        corners = _find_sharp_corners(oriented_raw, angle_threshold_deg=25.0) if closed else []
        if len(poly) <= 2 or (poly_err <= max(4.4, 1.45 * upscale_factor) and (corners or not closed)):
            d_poly, l_cnt = _polygon_to_path_d(poly, scale_mm, closed, decimals=3)
            return d_poly, 0, 0, l_cnt, poly

        ops = _fit_contour_segment(oriented_raw, max_error_px=max(0.7, 0.3 * upscale_factor), depth=0, max_depth=6)
        cur_fx, cur_fy = _fmt(oriented_raw[0][0] * scale_mm), _fmt(oriented_raw[0][1] * scale_mm)
        cmds = [f"M{cur_fx} {cur_fy}"]
        b_cnt = l_cnt = 0
        for kind, args in ops:
            if kind == "L":
                nx, ny = _fmt(args[0][0] * scale_mm), _fmt(args[0][1] * scale_mm)
                if nx == cur_fx and ny == cur_fy:
                    continue
                cmds.append(f"L{nx} {ny}")
                cur_fx, cur_fy = nx, ny
                l_cnt += 1
            else:
                c1, c2, p = args
                nx, ny = _fmt(p[0] * scale_mm), _fmt(p[1] * scale_mm)
                cmds.append(f"C{_fmt(c1[0] * scale_mm)} {_fmt(c1[1] * scale_mm)} {_fmt(c2[0] * scale_mm)} {_fmt(c2[1] * scale_mm)} {nx} {ny}")
                cur_fx, cur_fy = nx, ny
                b_cnt += 1
        if closed:
            cmds.append("Z")
            l_cnt += 1
        return "".join(cmds), 0, b_cnt, l_cnt, None

    straight_pieces: list[list[Point]] = []
    cursor = 0
    for start_idx, end_idx, _cx, _cy, _r, _sw in arc_spans:
        if start_idx > cursor:
            seg_poly = _approx_poly_dp(pts_work[cursor : start_idx + 1], closed=False, epsilon=epsilon_px)
            seg_poly = _merge_collinear_segments(seg_poly, closed=False, max_angle_deg=2.0, max_dev_px=max(0.85, 0.35 * upscale_factor))
            if angle_snap:
                seg_poly = _snap_cad_angles(_snap_orthogonal_45(seg_poly, closed=False), closed=False, tol_deg=1.5)
            seg_poly = _weld_corner_vertices(seg_poly, closed=False, max_micro_len_px=max_micro_len_px, min_neighbor_len_px=min_neighbor_len_px)
            seg_poly = snap_sharp_apex_intersections(seg_poly, closed=False, scale_mm=scale_mm, upscale_factor=upscale_factor)
        else:
            seg_poly = [pts_work[cursor]]
        straight_pieces.append(seg_poly)
        cursor = end_idx

    if cursor < n - 1:
        tail_poly = _approx_poly_dp(pts_work[cursor:], closed=False, epsilon=epsilon_px)
        tail_poly = _merge_collinear_segments(tail_poly, closed=False, max_angle_deg=2.0, max_dev_px=max(0.85, 0.35 * upscale_factor))
        if angle_snap and len(tail_poly) >= 2:
            tail_poly = _snap_cad_angles(_snap_orthogonal_45(tail_poly, closed=False), closed=False, tol_deg=1.5)
        if len(tail_poly) >= 4:
            tail_poly = _weld_corner_vertices(tail_poly, closed=False, max_micro_len_px=max_micro_len_px, min_neighbor_len_px=min_neighbor_len_px)
            tail_poly = snap_sharp_apex_intersections(tail_poly, closed=False, scale_mm=scale_mm, upscale_factor=upscale_factor)
    else:
        tail_poly = [pts_work[-1]]

    if (
        closed
        and len(arc_spans) >= 1
        and len(tail_poly) >= 2
        and len(straight_pieces[0]) >= 2
        and math.hypot(tail_poly[-1][0] - straight_pieces[0][0][0], tail_poly[-1][1] - straight_pieces[0][0][1]) <= max(1.5, 0.8 * upscale_factor)
    ):
        joined = [*tail_poly[:-1], *straight_pieces[0]]
        joined = _merge_collinear_segments(joined, closed=False, max_angle_deg=3.0, max_dev_px=max(1.2, 0.5 * upscale_factor))
        if angle_snap and len(joined) >= 2:
            joined = _snap_cad_angles(_snap_orthogonal_45(joined, closed=False), closed=False, tol_deg=1.5)
            joined = _merge_collinear_segments(joined, closed=False, max_angle_deg=2.0, max_dev_px=max(0.85, 0.35 * upscale_factor))
        if len(joined) >= 4:
            joined = _weld_corner_vertices(joined, closed=False, max_micro_len_px=max_micro_len_px, min_neighbor_len_px=min_neighbor_len_px)
            joined = snap_sharp_apex_intersections(joined, closed=False, scale_mm=scale_mm, upscale_factor=upscale_factor)
        straight_pieces[0] = joined
        tail_poly = [joined[0]]

    adj_arcs: list[tuple[Point, Point, float, float, float, int, int]] = []
    for idx, (start_idx, end_idx, cx_arc, cy_arc, r, total_sweep) in enumerate(arc_spans):
        in_seg = straight_pieces[idx]
        out_seg = straight_pieces[idx + 1] if idx + 1 < len(straight_pieces) else tail_poly
        eff_in = in_seg if len(in_seg) >= 2 else (tail_poly if (closed and idx == 0 and len(tail_poly) >= 2) else None)
        eff_out = out_seg if len(out_seg) >= 2 else (straight_pieces[0] if (closed and idx == len(arc_spans) - 1 and len(straight_pieces[0]) >= 2) else None)
        arc_len = _perimeter(pts_work[start_idx : end_idx + 1], closed=False)
        p_start_raw = pts_work[start_idx]
        p_end_raw = pts_work[end_idx]
        p_s, p_e, r_tan = _enforce_slot_arc_tangency(
            eff_in,
            eff_out,
            p_start_raw,
            p_end_raw,
            r,
            arc_len,
        )
        slot_applied = (
            math.hypot(p_s[0] - p_start_raw[0], p_s[1] - p_start_raw[1]) > 1e-4
            or math.hypot(p_e[0] - p_end_raw[0], p_e[1] - p_end_raw[1]) > 1e-4
            or abs(r_tan - r) > 1e-3
        )
        if not slot_applied and total_sweep is not None:
            snap_limit = max(4.0, 2.5 * upscale_factor)
            p_s = _snap_endpoint_to_circle(p_start_raw, eff_in, True, cx_arc, cy_arc, r, snap_limit)
            p_e = _snap_endpoint_to_circle(p_end_raw, eff_out, False, cx_arc, cy_arc, r, snap_limit)
            chord = math.hypot(p_e[0] - p_s[0], p_e[1] - p_s[1])
            r_tan = max(r, chord * 0.5 + 1e-4)

        if len(in_seg) >= 2:
            in_seg[-1] = p_s
        elif closed and idx == 0 and len(tail_poly) >= 2:
            tail_poly[-1] = p_s
        if len(out_seg) >= 2:
            out_seg[0] = p_e
        elif closed and idx == len(arc_spans) - 1 and len(straight_pieces[0]) >= 2:
            straight_pieces[0][0] = p_e

        if total_sweep is not None:
            sweep_flag = 1 if total_sweep > 0.0 else 0
            large_arc_flag = 1 if abs(total_sweep) > math.pi else 0
        else:
            p_mid = pts_work[(start_idx + end_idx) // 2]
            v1x, v1y = p_mid[0] - p_s[0], p_mid[1] - p_s[1]
            v2x, v2y = p_e[0] - p_mid[0], p_e[1] - p_mid[1]
            sweep_flag = 1 if (v1x * v2y - v1y * v2x) > 0 else 0
            large_arc_flag = 1 if arc_len > math.pi * r_tan else 0
        adj_arcs.append((p_s, p_e, cx_arc, cy_arc, r_tan, large_arc_flag, sweep_flag))

    first_pt = straight_pieces[0][0] if straight_pieces[0] else pts_work[0]
    cur_fx = _fmt(first_pt[0] * scale_mm)
    cur_fy = _fmt(first_pt[1] * scale_mm)
    start_fx, start_fy = cur_fx, cur_fy
    cmds = [f"M{cur_fx} {cur_fy}"]
    line_count = 0
    arc_count = 0

    def _push_pt(pt: Point) -> None:
        nonlocal cur_fx, cur_fy, line_count
        nx, ny = _fmt(pt[0] * scale_mm), _fmt(pt[1] * scale_mm)
        if nx == cur_fx and ny == cur_fy:
            return
        if ny == cur_fy:
            cmds.append(f"H{nx}")
        elif nx == cur_fx:
            cmds.append(f"V{ny}")
        else:
            cmds.append(f"L{nx} {ny}")
        cur_fx, cur_fy = nx, ny
        line_count += 1

    for idx, (p_s, p_e, cx_arc, cy_arc, r_tan, large_flag, sweep_flag) in enumerate(adj_arcs):
        for pt in straight_pieces[idx][1:]:
            _push_pt(pt)
        r_mm = _fmt(r_tan * scale_mm)
        chord_mm = math.hypot(p_e[0] - p_s[0], p_e[1] - p_s[1]) * scale_mm
        if chord_mm < 0.02 and large_flag == 1:
            opp_x = 2.0 * cx_arc - p_s[0]
            opp_y = 2.0 * cy_arc - p_s[1]
            ox, oy = _fmt(opp_x * scale_mm), _fmt(opp_y * scale_mm)
            ex, ey = _fmt(p_e[0] * scale_mm), _fmt(p_e[1] * scale_mm)
            cmds.append(f"A{r_mm} {r_mm} 0 0 {sweep_flag} {ox} {oy}")
            cmds.append(f"A{r_mm} {r_mm} 0 0 {sweep_flag} {ex} {ey}")
            cur_fx, cur_fy = ex, ey
            arc_count += 2
        else:
            ex, ey = _fmt(p_e[0] * scale_mm), _fmt(p_e[1] * scale_mm)
            cmds.append(f"A{r_mm} {r_mm} 0 {large_flag} {sweep_flag} {ex} {ey}")
            cur_fx, cur_fy = ex, ey
            arc_count += 1

    if len(tail_poly) >= 2:
        closes_to_start = closed and math.hypot(tail_poly[-1][0] - first_pt[0], tail_poly[-1][1] - first_pt[1]) <= max(1.5, 0.8 * upscale_factor)
        tail_end = tail_poly[1:-1] if closes_to_start else tail_poly[1:]
        for pt in tail_end:
            _push_pt(pt)

    if closed:
        cmds.append("Z")
        if cur_fx != start_fx or cur_fy != start_fy:
            line_count += 1
    return "".join(cmds), arc_count, 0, line_count, None


# ==============================================================================
# Contour / Logo & Schneider Cubic Bezier Helpers
# ==============================================================================

def _point_in_polygon(pt: Point, poly: list[Point]) -> bool:
    x, y = pt
    inside = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if ((y1 > y) != (y2 > y)) and (x < (x2 - x1) * (y - y1) / ((y2 - y1) + 1e-12) + x1):
            inside = not inside
    return inside


def _dedupe_contour(pts: list[Point], min_step: float = 0.28) -> list[Point]:
    if len(pts) <= 4:
        return pts
    cleaned: list[Point] = [pts[0]]
    for pt in pts[1:]:
        if math.hypot(pt[0] - cleaned[-1][0], pt[1] - cleaned[-1][1]) >= min_step:
            cleaned.append(pt)
    if len(cleaned) > 3 and math.hypot(cleaned[0][0] - cleaned[-1][0], cleaned[0][1] - cleaned[-1][1]) < min_step:
        cleaned.pop()
    return cleaned


def _find_sharp_corners(
    pts: list[Point],
    angle_threshold_deg: float = 38.0,
    closed: bool = True,
    window_px_override: float | None = None,
) -> list[int]:
    n = len(pts)
    if n < 8:
        return []
    total_perim = _perimeter(pts, closed=closed)
    window_px = window_px_override if window_px_override is not None else max(3.5, min(10.0, total_perim * 0.045))
    angles = [0.0] * n

    for i in range(n):
        if not closed and (i == 0 or i == n - 1):
            continue
        acc, idx_b, steps = 0.0, i, 0
        while acc < window_px and steps < n // 3:
            if not closed and idx_b == 0:
                break
            nxt_b = (idx_b - 1) % n
            acc += math.hypot(pts[idx_b][0] - pts[nxt_b][0], pts[idx_b][1] - pts[nxt_b][1])
            idx_b = nxt_b
            steps += 1
        acc, idx_f, steps = 0.0, i, 0
        while acc < window_px and steps < n // 3:
            if not closed and idx_f == n - 1:
                break
            nxt_f = (idx_f + 1) % n
            acc += math.hypot(pts[nxt_f][0] - pts[idx_f][0], pts[nxt_f][1] - pts[idx_f][1])
            idx_f = nxt_f
            steps += 1
        v1x, v1y = pts[i][0] - pts[idx_b][0], pts[i][1] - pts[idx_b][1]
        v2x, v2y = pts[idx_f][0] - pts[i][0], pts[idx_f][1] - pts[i][1]
        l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
        if l1 > 1e-4 and l2 > 1e-4:
            cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
            angles[i] = math.degrees(math.acos(cos_t))

    corners: list[int] = []
    nms_px = window_px * 0.65
    for i in range(n):
        if angles[i] <= angle_threshold_deg:
            continue
        is_peak = True
        for direction in (-1, 1):
            acc, j, steps = 0.0, i, 0
            while acc < nms_px and steps < n // 3:
                if not closed and ((direction < 0 and j == 0) or (direction > 0 and j == n - 1)):
                    break
                nj = (j + direction) % n
                acc += math.hypot(pts[nj][0] - pts[j][0], pts[nj][1] - pts[j][1])
                j = nj
                steps += 1
                if j == i:
                    break
                if angles[j] > angles[i] or (angles[j] == angles[i] and direction < 0):
                    is_peak = False
                    break
            if not is_peak:
                break
        if is_peak:
            corners.append(i)
    return corners


def _unit_vec(dx: float, dy: float) -> Point:
    mag = math.hypot(dx, dy)
    return (1.0, 0.0) if mag < 1e-8 else (dx / mag, dy / mag)


def _eval_cubic(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    mt2, t2 = mt * mt, t * t
    return (
        mt2 * mt * p0[0] + 3.0 * mt2 * t * p1[0] + 3.0 * mt * t2 * p2[0] + t2 * t * p3[0],
        mt2 * mt * p0[1] + 3.0 * mt2 * t * p1[1] + 3.0 * mt * t2 * p2[1] + t2 * t * p3[1],
    )


def _eval_cubic_d1(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    return (
        3.0 * mt * mt * (p1[0] - p0[0]) + 6.0 * mt * t * (p2[0] - p1[0]) + 3.0 * t * t * (p3[0] - p2[0]),
        3.0 * mt * mt * (p1[1] - p0[1]) + 6.0 * mt * t * (p2[1] - p1[1]) + 3.0 * t * t * (p3[1] - p2[1]),
    )


def _eval_cubic_d2(p0: Point, p1: Point, p2: Point, p3: Point, t: float) -> Point:
    mt = 1.0 - t
    return (
        6.0 * mt * (p2[0] - 2.0 * p1[0] + p0[0]) + 6.0 * t * (p3[0] - 2.0 * p2[0] + p1[0]),
        6.0 * mt * (p2[1] - 2.0 * p1[1] + p0[1]) + 6.0 * t * (p3[1] - 2.0 * p2[1] + p1[1]),
    )


def _chord_params(seg: list[Point]) -> list[float]:
    n = len(seg)
    u = [0.0] * n
    for i in range(1, n):
        u[i] = u[i - 1] + math.hypot(seg[i][0] - seg[i - 1][0], seg[i][1] - seg[i - 1][1])
    total = u[-1]
    if total < 1e-6:
        return [float(i) / float(max(1, n - 1)) for i in range(n)]
    return [val / total for val in u]


def _estimate_endpoint_tangents(seg: list[Point]) -> tuple[Point, Point]:
    n = len(seg)
    p0, p1 = seg[0], seg[-1]
    span = max(1, min(10, n // 3))
    dx1 = dy1 = dx2 = dy2 = 0.0
    for k in range(1, span + 1):
        w = float(k)
        dx1 += w * (seg[k][0] - p0[0])
        dy1 += w * (seg[k][1] - p0[1])
        dx2 += w * (seg[n - 1 - k][0] - p1[0])
        dy2 += w * (seg[n - 1 - k][1] - p1[1])
    return _unit_vec(dx1, dy1), _unit_vec(dx2, dy2)


def _fit_cubic_bezier_single(
    seg: list[Point],
    t_hat1: Point,
    t_hat2: Point,
    u: list[float] | None = None,
) -> tuple[Point, Point, Point, Point]:
    p0, p3 = seg[0], seg[-1]
    n = len(seg)
    if n <= 3:
        chord = math.hypot(p3[0] - p0[0], p3[1] - p0[1]) / 3.0
        return (
            p0,
            (p0[0] + t_hat1[0] * chord, p0[1] + t_hat1[1] * chord),
            (p3[0] + t_hat2[0] * chord, p3[1] + t_hat2[1] * chord),
            p3,
        )

    params = u if u is not None else _chord_params(seg)
    c = [[0.0, 0.0], [0.0, 0.0]]
    x = [0.0, 0.0]
    for i in range(n):
        ti = params[i]
        mt = 1.0 - ti
        b0, b1, b2, b3 = mt * mt * mt, 3.0 * mt * mt * ti, 3.0 * mt * ti * ti, ti * ti * ti
        a1 = (t_hat1[0] * b1, t_hat1[1] * b1)
        a2 = (t_hat2[0] * b2, t_hat2[1] * b2)
        c[0][0] += a1[0] * a1[0] + a1[1] * a1[1]
        c[0][1] += a1[0] * a2[0] + a1[1] * a2[1]
        c[1][0] = c[0][1]
        c[1][1] += a2[0] * a2[0] + a2[1] * a2[1]
        tmp_x = seg[i][0] - (p0[0] * (b0 + b1) + p3[0] * (b2 + b3))
        tmp_y = seg[i][1] - (p0[1] * (b0 + b1) + p3[1] * (b2 + b3))
        x[0] += a1[0] * tmp_x + a1[1] * tmp_y
        x[1] += a2[0] * tmp_x + a2[1] * tmp_y

    det = c[0][0] * c[1][1] - c[0][1] * c[1][0]
    alpha1 = alpha2 = 0.0
    if abs(det) > 1e-8:
        alpha1 = (x[0] * c[1][1] - x[1] * c[0][1]) / det
        alpha2 = (c[0][0] * x[1] - c[1][0] * x[0]) / det

    chord = math.hypot(p3[0] - p0[0], p3[1] - p0[1])
    eps = 1e-6 * chord
    if alpha1 < eps or alpha2 < eps or alpha1 > chord * 1.4 or alpha2 > chord * 1.4:
        alpha1 = alpha2 = chord / 3.0

    cp1 = (p0[0] + t_hat1[0] * alpha1, p0[1] + t_hat1[1] * alpha1)
    cp2 = (p3[0] + t_hat2[0] * alpha2, p3[1] + t_hat2[1] * alpha2)
    max_seg_dev = max((_perpendicular_distance(p, p0, p3) for p in seg[1:-1]), default=0.0)
    cp1_dev = _perpendicular_distance(cp1, p0, p3)
    cp2_dev = _perpendicular_distance(cp2, p0, p3)
    if max(cp1_dev, cp2_dev) > max_seg_dev * 2.5 + 2.0:
        c1 = min(alpha1, chord * 0.65)
        c2 = min(alpha2, chord * 0.65)
        cp1 = (p0[0] + t_hat1[0] * c1, p0[1] + t_hat1[1] * c1)
        cp2 = (p3[0] + t_hat2[0] * c2, p3[1] + t_hat2[1] * c2)

    return p0, cp1, cp2, p3


def _reparameterize_cubic(seg: list[Point], b0: Point, b1: Point, b2: Point, b3: Point, u: list[float]) -> list[float]:
    out = list(u)
    for i in range(1, len(seg) - 1):
        ui = out[i]
        q = _eval_cubic(b0, b1, b2, b3, ui)
        q1 = _eval_cubic_d1(b0, b1, b2, b3, ui)
        q2 = _eval_cubic_d2(b0, b1, b2, b3, ui)
        dx, dy = q[0] - seg[i][0], q[1] - seg[i][1]
        num = dx * q1[0] + dy * q1[1]
        den = q1[0] * q1[0] + q1[1] * q1[1] + dx * q2[0] + dy * q2[1]
        if abs(den) > 1e-8:
            out[i] = max(0.0, min(1.0, ui - num / den))
    return out


def _fit_cubic_schneider_g1(
    seg: list[Point],
    t_hat1: Point,
    t_hat2: Point,
    max_error_px: float,
    depth: int,
    max_depth: int,
) -> list[tuple[Literal["L", "C", "A"], list[Any]]]:
    if len(seg) < 2:
        return []
    if len(seg) == 2:
        return [("L", [seg[1]])]

    u = _chord_params(seg)
    b0, b1, b2, b3 = _fit_cubic_bezier_single(seg, t_hat1, t_hat2, u)

    def max_dev(c0: Point, c1: Point, c2: Point, c3: Point, params: list[float]) -> tuple[float, int]:
        best_e, best_i = 0.0, len(seg) // 2
        for idx in range(1, len(seg) - 1):
            ep = _eval_cubic(c0, c1, c2, c3, params[idx])
            err = math.hypot(seg[idx][0] - ep[0], seg[idx][1] - ep[1])
            if err > best_e:
                best_e, best_i = err, idx
        return best_e, best_i

    max_err, split_idx = max_dev(b0, b1, b2, b3, u)
    if max_err > max_error_px and len(seg) >= 6:
        for _ in range(4):
            u_next = _reparameterize_cubic(seg, b0, b1, b2, b3, u)
            c0, c1, c2, c3 = _fit_cubic_bezier_single(seg, t_hat1, t_hat2, u_next)
            err_next, idx_next = max_dev(c0, c1, c2, c3, u_next)
            if err_next < max_err:
                u, b0, b1, b2, b3 = u_next, c0, c1, c2, c3
                max_err, split_idx = err_next, idx_next
                if max_err <= max_error_px:
                    break
            else:
                break

    if max_err <= max_error_px or depth >= max_depth or len(seg) < 5:
        return [("C", [b1, b2, b3])]

    split_idx = max(2, min(len(seg) - 3, split_idx))
    k_span = min(6, split_idx, len(seg) - 1 - split_idx)
    t_center = _unit_vec(
        seg[split_idx + k_span][0] - seg[split_idx - k_span][0],
        seg[split_idx + k_span][1] - seg[split_idx - k_span][1],
    )
    t_center_neg = (-t_center[0], -t_center[1])
    return (
        _fit_cubic_schneider_g1(seg[: split_idx + 1], t_hat1, t_center_neg, max_error_px, depth + 1, max_depth)
        + _fit_cubic_schneider_g1(seg[split_idx:], t_center, t_hat2, max_error_px, depth + 1, max_depth)
    )


def _fit_contour_segment(
    seg: list[Point],
    max_error_px: float = 0.65,
    depth: int = 0,
    max_depth: int = 6,
    override_tangents: tuple[Point, Point] | None = None,
) -> list[tuple[Literal["L", "C", "A"], list[Any]]]:
    if len(seg) < 2:
        return []
    p0, p1 = seg[0], seg[-1]
    chord = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
    max_line_err = max((_perpendicular_distance(p, p0, p1) for p in seg[1:-1]), default=0.0)
    if len(seg) <= 2 or max_line_err <= max(0.35, min(0.55, max_error_px * 0.3)) or (chord >= 8.0 and max_line_err <= 0.55):
        return [("L", [p1])]

    if len(seg) > 10:
        clean_seg = _approx_poly_dp(seg, closed=False, epsilon=min(0.22, max_error_px * 0.3))
        work_seg = clean_seg if len(clean_seg) >= 4 else seg
    else:
        work_seg = seg

    t_hat1, t_hat2 = override_tangents if override_tangents is not None else _estimate_endpoint_tangents(work_seg)
    return _fit_cubic_schneider_g1(work_seg, t_hat1, t_hat2, max_error_px, depth, max_depth)


def _slice_cyclic(pts: list[Point], start_idx: int, end_idx: int) -> list[Point]:
    if not pts:
        return []
    return pts[start_idx : end_idx + 1] if end_idx > start_idx else (pts[start_idx:] + pts[: end_idx + 1])


def _match_dp_indices(pts: list[Point], poly: list[Point]) -> list[int]:
    n = len(pts)
    used: set[int] = set()
    matched: list[int] = []
    for vx, vy in poly:
        best_idx, best_d2 = -1, float("inf")
        for idx, (px, py) in enumerate(pts):
            if idx in used:
                continue
            d2 = (px - vx) ** 2 + (py - vy) ** 2
            if d2 < best_d2:
                best_d2, best_idx = d2, idx
                if d2 < 1e-8:
                    break
        if best_idx >= 0:
            used.add(best_idx)
            matched.append(best_idx)
    matched.sort()
    return [0, n // 3, (2 * n) // 3] if (len(matched) < 3 and n >= 3) else matched


def _to_hex_byte(v: float) -> str:
    clamped = max(0, min(255, int(round(v))))
    return f"{clamped:02x}"


def _rgb_to_hex(r: float, g: float, b: float) -> str:
    return f"#{_to_hex_byte(r)}{_to_hex_byte(g)}{_to_hex_byte(b)}"


def _rgb_dist(r1: float, g1: float, b1: float, r2: float, g2: float, b2: float) -> float:
    return math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2)


def _quantize_dominant_colors(
    smoothed_rgb: np.ndarray,
    max_colors: int = 6,
    min_area_px2: int = 4,
    upscale_factor: float = 1.0,
) -> tuple[tuple[float, float, float] | None, list[dict[str, Any]]]:
    """Deterministic background + dominant foreground color quantization."""
    h, w = int(smoothed_rgb.shape[0]), int(smoothed_rgb.shape[1])
    total_pixels = h * w
    clamped_max = max(1, min(12, int(round(max_colors))))

    # 1. Detect uniform perimeter background color
    border_pixels = np.concatenate(
        [
            smoothed_rgb[0, :],
            smoothed_rgb[-1, :] if h > 1 else smoothed_rgb[0:0, :],
            smoothed_rgb[1:-1, 0] if h > 2 else smoothed_rgb[0:0, :],
            smoothed_rgb[1:-1, -1] if (h > 2 and w > 1) else smoothed_rgb[0:0, :],
        ],
        axis=0,
    ).astype(np.float64)
    bg_color: tuple[float, float, float] | None = None
    if len(border_pixels) > 0:
        b_int = border_pixels.astype(np.int32)
        b_keys = ((b_int[:, 0] >> 4) << 8) | ((b_int[:, 1] >> 4) << 4) | (b_int[:, 2] >> 4)
        uniq_k, inv, counts_k = np.unique(b_keys, return_inverse=True, return_counts=True)
        best_pos = int(np.argmax(counts_k))
        if float(counts_k[best_pos]) / float(len(border_pixels)) >= 0.4:
            mask_bg = inv == best_pos
            bg_mean = np.mean(border_pixels[mask_bg], axis=0)
            bg_color = (float(bg_mean[0]), float(bg_mean[1]), float(bg_mean[2]))

    # 2. Sample flat interior foreground pixels (excluding anti-aliased edge ramps)
    stride = max(1, int(math.floor(math.sqrt(float(total_pixels) / 120000.0))))
    grad_step = max(1, int(round(upscale_factor)))
    rgb_f = smoothed_rgb.astype(np.float32)

    ys = np.arange(0, h, stride)
    xs = np.arange(0, w, stride)
    sub = rgb_f[np.ix_(ys, xs)]  # (sy, sx, 3)

    if bg_color is not None:
        bg_arr = np.array(bg_color, dtype=np.float32)
        fg_mask = np.linalg.norm(sub - bg_arr, axis=2) >= 34.0
    else:
        fg_mask = np.ones((len(ys), len(xs)), dtype=bool)

    fg_pts = sub[fg_mask]
    fg_count = int(len(fg_pts))
    if fg_count == 0:
        return bg_color, [{"r": 0, "g": 0, "b": 0, "hex": "#000000", "count": 0}]

    # Compute local gradient across +-grad_step for interior samples
    interior_mask = fg_mask.copy()
    valid_y = (ys >= grad_step) & (ys < h - grad_step)
    valid_x = (xs >= grad_step) & (xs < w - grad_step)
    iy = ys[valid_y]
    ix = xs[valid_x]
    flat_mask = np.zeros_like(fg_mask)
    if len(iy) > 0 and len(ix) > 0:
        center = rgb_f[np.ix_(iy, ix)]
        d_l = np.max(np.abs(rgb_f[np.ix_(iy, ix - grad_step)] - center), axis=2)
        d_r = np.max(np.abs(rgb_f[np.ix_(iy, ix + grad_step)] - center), axis=2)
        d_u = np.max(np.abs(rgb_f[np.ix_(iy - grad_step, ix)] - center), axis=2)
        d_d = np.max(np.abs(rgb_f[np.ix_(iy + grad_step, ix)] - center), axis=2)
        max_diff = np.maximum(np.maximum(d_l, d_r), np.maximum(d_u, d_d))
        sub_flat = max_diff < 18.0
        flat_mask[np.ix_(valid_y, valid_x)] = fg_mask[np.ix_(valid_y, valid_x)] & sub_flat
    # Border-margin points where gradient wasn't computed default to flat if foreground
    out_bounds_y = ~valid_y
    out_bounds_x = ~valid_x
    if np.any(out_bounds_y):
        flat_mask[out_bounds_y, :] = fg_mask[out_bounds_y, :]
    if np.any(out_bounds_x):
        flat_mask[:, out_bounds_x] = fg_mask[:, out_bounds_x]

    flat_pts = sub[flat_mask]
    flat_count = int(len(flat_pts))
    chosen_pts = flat_pts if flat_count >= 60 else fg_pts
    chosen_total = flat_count if flat_count >= 60 else fg_count
    if chosen_total == 0:
        return bg_color, [{"r": 0, "g": 0, "b": 0, "hex": "#000000", "count": 0}]

    c_int = chosen_pts.astype(np.int32)
    c_keys = ((c_int[:, 0] >> 4) << 8) | ((c_int[:, 1] >> 4) << 4) | (c_int[:, 2] >> 4)
    uniq_k, inv, counts_k = np.unique(c_keys, return_inverse=True, return_counts=True)
    bin_list: list[dict[str, float]] = []
    for bi in range(len(uniq_k)):
        cnt = int(counts_k[bi])
        m_rgb = np.mean(chosen_pts[inv == bi], axis=0)
        bin_list.append({"r": float(m_rgb[0]), "g": float(m_rgb[1]), "b": float(m_rgb[2]), "n": float(cnt)})
    bin_list.sort(key=lambda b: b["n"], reverse=True)

    # 3. Greedy well-separated seed selection + deterministic weighted K-Means refinement
    seeds: list[tuple[float, float, float]] = []
    for b in bin_list:
        if len(seeds) >= clamped_max:
            break
        if not any(_rgb_dist(s[0], s[1], s[2], b["r"], b["g"], b["b"]) < 42.0 for s in seeds):
            seeds.append((b["r"], b["g"], b["b"]))
    if not seeds:
        seeds.append((bin_list[0]["r"], bin_list[0]["g"], bin_list[0]["b"]))

    centroids = [[s[0], s[1], s[2], 0.0] for s in seeds]
    for _ in range(5):
        acc = [[0.0, 0.0, 0.0, 0.0] for _ in range(len(centroids))]
        for b in bin_list:
            best_idx = 0
            best_d = float("inf")
            for ci, c in enumerate(centroids):
                d = _rgb_dist(b["r"], b["g"], b["b"], c[0], c[1], c[2])
                if d < best_d:
                    best_d = d
                    best_idx = ci
            acc[best_idx][0] += b["r"] * b["n"]
            acc[best_idx][1] += b["g"] * b["n"]
            acc[best_idx][2] += b["b"] * b["n"]
            acc[best_idx][3] += b["n"]
        centroids = [
            [a[0] / a[3], a[1] / a[3], a[2] / a[3], a[3]]
            for a in acc
            if a[3] > 0.0
        ]

    # 4. Merge near-duplicate clusters & prune noise clusters
    centroids.sort(key=lambda c: c[3], reverse=True)
    merged: list[list[float]] = []
    for c in centroids:
        target = next((m for m in merged if _rgb_dist(m[0], m[1], m[2], c[0], c[1], c[2]) < 34.0), None)
        if target is not None:
            tot = target[3] + c[3]
            target[0] = (target[0] * target[3] + c[0] * c[3]) / tot
            target[1] = (target[1] * target[3] + c[1] * c[3]) / tot
            target[2] = (target[2] * target[3] + c[2] * c[3]) / tot
            target[3] = tot
        else:
            merged.append(list(c))

    min_cluster_samples = max(
        4.0,
        min(float(chosen_total) * 0.004, (float(min_area_px2) * upscale_factor * upscale_factor) / float(stride * stride)),
    )
    filtered = [c for c in merged if c[3] >= min_cluster_samples]
    if not filtered:
        filtered = [merged[0]]
    filtered.sort(key=lambda c: c[3], reverse=True)

    clusters: list[dict[str, Any]] = []
    for c in filtered:
        is_near_black = len(filtered) == 1 and c[0] < 34.0 and c[1] < 34.0 and c[2] < 34.0
        clusters.append(
            {
                "r": int(round(c[0])),
                "g": int(round(c[1])),
                "b": int(round(c[2])),
                "hex": "#000000" if is_near_black else _rgb_to_hex(c[0], c[1], c[2]),
                "count": int(round(c[3])),
            }
        )
    return bg_color, clusters


def _morph_close_color_mask_1px(mask: Any) -> Any:
    """Apply a 3x3 (1px radius) morphological closing to seal micro-gaps in per-color masks."""
    if hasattr(mask, "shape") and hasattr(np, "pad"):
        m = (mask > 0).astype(np.uint8)
        p1 = np.pad(m, pad_width=1, mode="edge")
        dilated = np.maximum.reduce([
            p1[:-2, :-2], p1[:-2, 1:-1], p1[:-2, 2:],
            p1[1:-1, :-2], p1[1:-1, 1:-1], p1[1:-1, 2:],
            p1[2:, :-2], p1[2:, 1:-1], p1[2:, 2:],
        ])
        p2 = np.pad(dilated, pad_width=1, mode="edge")
        eroded = np.minimum.reduce([
            p2[:-2, :-2], p2[:-2, 1:-1], p2[:-2, 2:],
            p2[1:-1, :-2], p2[1:-1, 1:-1], p2[1:-1, 2:],
            p2[2:, :-2], p2[2:, 1:-1], p2[2:, 2:],
        ])
        return eroded
    rows = mask._rows if hasattr(mask, "_rows") else [list(r) for r in mask]
    h = len(rows)
    w = len(rows[0]) if h else 0
    dil = [[0] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            v = 0
            for dy in (-1, 0, 1):
                ny = min(h - 1, max(0, y + dy))
                for dx in (-1, 0, 1):
                    nx = min(w - 1, max(0, x + dx))
                    if rows[ny][nx] > 0:
                        v = 1
                        break
                if v:
                    break
            dil[y][x] = v
    ero = [[0] * w for _ in range(h)]
    for y in range(h):
        for x in range(w):
            v = 1
            for dy in (-1, 0, 1):
                ny = min(h - 1, max(0, y + dy))
                for dx in (-1, 0, 1):
                    nx = min(w - 1, max(0, x + dx))
                    if dil[ny][nx] == 0:
                        v = 0
                        break
                if not v:
                    break
            ero[y][x] = v
    return ero


def _build_color_distance_field(
    smoothed_rgb: np.ndarray,
    target_idx: int,
    clusters: list[dict[str, Any]],
    bg_color: tuple[float, float, float] | None,
) -> np.ndarray:
    """Continuous signed color-distance scalar field with 1px morphological closing per color mask."""
    h, w = int(smoothed_rgb.shape[0]), int(smoothed_rgb.shape[1])
    rgb_f = smoothed_rgb.astype(np.float32)
    t_cl = clusters[target_idx]
    t_vec = np.array([float(t_cl["r"]), float(t_cl["g"]), float(t_cl["b"])], dtype=np.float32)
    d_target = np.linalg.norm(rgb_f - t_vec, axis=2)

    if bg_color is not None:
        bg_vec = np.array([float(bg_color[0]), float(bg_color[1]), float(bg_color[2])], dtype=np.float32)
        d_other = np.linalg.norm(rgb_f - bg_vec, axis=2)
    else:
        d_other = np.full((h, w), np.inf, dtype=np.float32)

    for ci, cl in enumerate(clusters):
        if ci == target_idx:
            continue
        c_vec = np.array([float(cl["r"]), float(cl["g"]), float(cl["b"])], dtype=np.float32)
        d_other = np.minimum(d_other, np.linalg.norm(rgb_f - c_vec, axis=2))

    field = (d_other - d_target).astype(np.float32)
    closed_mask = _morph_close_color_mask_1px(field >= 0.0)
    field = np.where((closed_mask > 0) & (field < 0.0), np.maximum(12.0, np.abs(field)), field).astype(np.float32)

    passes = 2 if (w >= 320 and h >= 320) else 1
    for _ in range(passes):
        px = np.pad(field, ((0, 0), (2, 2)), mode="edge")
        tmp = (px[:, :-4] + 4.0 * px[:, 1:-3] + 6.0 * px[:, 2:-2] + 4.0 * px[:, 3:-1] + px[:, 4:]) * 0.0625
        py = np.pad(tmp, ((2, 2), (0, 0)), mode="edge")
        field = (py[:-4, :] + 4.0 * py[1:-3, :] + 6.0 * py[2:-2, :] + 4.0 * py[3:-1, :] + py[4:, :]) * 0.0625
    return field


def _fit_hybrid_curve_span_ops(
    sub_span: list[Point],
    curve_fit_tol: float,
    upscale_factor: float,
    scale_mm: float,
) -> list[tuple[Literal["L", "C", "A"], list[Any]]]:
    if len(sub_span) < 2:
        return []
    span_len_mm = _perimeter(sub_span, closed=False) * scale_mm
    if span_len_mm < 0.45 and len(sub_span) <= 10:
        return [("L", [sub_span[-1]])]
    min_arc_radius_px = max(10.0, 4.5 * upscale_factor)
    arc_max_err_px = min(
        2.4 * upscale_factor,
        max(0.95 * upscale_factor, 0.06 / max(1e-5, scale_mm)),
    )
    if len(sub_span) >= 5:
        arc_hit = _fit_open_arc_between_corners(
            sub_span,
            0,
            len(sub_span) - 1,
            min_arc_radius_px,
            arc_max_err_px,
            upscale_factor,
        )
        if arc_hit is not None and arc_hit[0] == 0 and arc_hit[1] == len(sub_span) - 1:
            r = arc_hit[4]
            total_sweep = arc_hit[5]
            sweep_flag = 1 if total_sweep > 0.0 else 0
            large_flag = 1 if abs(total_sweep) > math.pi else 0
            return [("A", [r, large_flag, sweep_flag, sub_span[-1]])]
    smoothed = _smooth_open_span_preserving_endpoints(sub_span, 5)
    return _fit_contour_segment(smoothed, max_error_px=curve_fit_tol, depth=0, max_depth=4)


def _fit_closed_contour_hybrid_with_stats(
    pts: list[Point],
    scale_mm: float,
    decimals: int = 2,
    upscale_factor: float = 1.0,
) -> tuple[str, int, int, int]:
    """Fit circular rings/holes to exact 2-A half-arcs, and mixed contours to L/H/V + A + 0.06mm G1 C curves."""
    n = len(pts)
    if n < 3:
        return "", 0, 0, 0

    smooth_poly = _approx_poly_dp(pts, closed=True, epsilon=max(0.65, 0.35 * upscale_factor))
    smooth_area = _polygon_area(smooth_poly)
    smooth_perim = _perimeter(smooth_poly, closed=True)
    circularity = (4.0 * math.pi * smooth_area) / (smooth_perim * smooth_perim) if smooth_perim > 0 else 0.0

    if circularity > 0.88 and len(_find_sharp_corners(pts, angle_threshold_deg=35.0, closed=True)) == 0:
        fit = fit_circle_taubin(pts)
        if (
            fit is not None
            and fit[2] >= 4.0
            and fit[3] <= max(1.4, fit[2] * 0.025)
            and _circle_rms_error(pts, fit[0], fit[1], fit[2]) <= max(0.85, fit[2] * 0.015)
        ):
            cx = fit[0] * scale_mm
            cy = fit[1] * scale_mm
            r = fit[2] * scale_mm
            x_left = _fmt(cx - r, decimals)
            x_right = _fmt(cx + r, decimals)
            y_str = _fmt(cy, decimals)
            r_str = _fmt(r, decimals)
            return f"M{x_left} {y_str}A{r_str} {r_str} 0 1 0 {x_right} {y_str}A{r_str} {r_str} 0 1 0 {x_left} {y_str}Z", 0, 2, 0

    dp_tol = max(0.5, 0.2 * upscale_factor)
    straight_max_dev = max(0.55, 0.25 * upscale_factor)
    straight_chord_min = max(12.0, 1.0 / max(1e-5, scale_mm))
    curve_fit_tol = max(1.5 * upscale_factor, 0.06 / max(1e-5, scale_mm))

    dp_poly = _approx_poly_dp(pts, closed=True, epsilon=dp_tol)
    indices = _match_dp_indices(pts, dp_poly)

    changed = True
    while changed and len(indices) > 3:
        changed = False
        m = len(indices)
        for k in range(m):
            if len(indices) <= 3:
                break
            prev_idx, curr_idx, next_idx = indices[(k - 1) % m], indices[k], indices[(k + 1) % m]
            pa, pb, pc = pts[prev_idx], pts[curr_idx], pts[next_idx]
            v1x, v1y = pb[0] - pa[0], pb[1] - pa[1]
            v2x, v2y = pc[0] - pb[0], pc[1] - pb[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 < 1e-4 or l2 < 1e-4:
                indices.pop(k)
                changed = True
                break
            cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
            if math.degrees(math.acos(cos_t)) < 4.0:
                sub = _slice_cyclic(pts, prev_idx, next_idx)
                if max((_perpendicular_distance(p, pa, pc) for p in sub[1:-1]), default=0.0) <= straight_max_dev:
                    indices.pop(k)
                    changed = True
                    break

    m = len(indices)
    chord_dirs: list[tuple[float, float, float]] = []
    for k in range(m):
        pa, pb = pts[indices[k]], pts[indices[(k + 1) % m]]
        dx, dy = pb[0] - pa[0], pb[1] - pa[1]
        length = math.hypot(dx, dy)
        chord_dirs.append((1.0, 0.0, 0.0) if length < 1e-6 else (dx / length, dy / length, length))

    def _turn_between(c_a: int, c_b: int) -> float:
        ux1, uy1, l1 = chord_dirs[c_a % m]
        ux2, uy2, l2 = chord_dirs[c_b % m]
        if l1 < 1e-4 or l2 < 1e-4:
            return 0.0
        return math.degrees(math.acos(max(-1.0, min(1.0, ux1 * ux2 + uy1 * uy2))))

    is_straight = [False] * m
    for k in range(m):
        ux, uy, chord_len = chord_dirs[k]
        if chord_len < straight_chord_min:
            continue
        pa = pts[indices[k]]
        sub = _slice_cyclic(pts, indices[k], indices[(k + 1) % m])
        interior = sub[1:-1]
        max_dev = sum_signed = 0.0
        for px, py in interior:
            signed = (px - pa[0]) * (-uy) + (py - pa[1]) * ux
            max_dev = max(max_dev, abs(signed))
            sum_signed += signed
        mean_signed = abs(sum_signed / float(len(interior))) if interior else 0.0
        in_turn = _turn_between(k - 1, k)
        out_turn = _turn_between(k, k + 1)
        has_corner_ends = in_turn >= 25.0 and out_turn >= 25.0
        if (
            max_dev <= straight_max_dev
            and mean_signed <= max(0.12, 0.06 * upscale_factor)
            and (has_corner_ends or (chord_len >= max(45.0, 3.5 / max(1e-5, scale_mm)) and in_turn >= 15.0 and out_turn >= 15.0))
        ):
            is_straight[k] = True

    adj_corners: list[list[float]] = [list(pts[idx]) for idx in indices]

    def _line_intersection(a1: Point, a2: Point, b1: Point, b2: Point) -> Point | None:
        d1x, d1y, d2x, d2y = a2[0] - a1[0], a2[1] - a1[1], b2[0] - b1[0], b2[1] - b1[1]
        det = d1x * d2y - d1y * d2x
        if abs(det) < 1e-6:
            return None
        t = ((b1[0] - a1[0]) * d2y - (b1[1] - a1[1]) * d2x) / det
        return (a1[0] + t * d1x, a1[1] + t * d1y)

    collapsed = True
    while collapsed and len(indices) >= 4:
        collapsed = False
        cm = len(indices)
        for k in range(cm):
            if is_straight[k]:
                continue
            prev_k = (k - 1) % cm
            if not is_straight[prev_k]:
                continue
            run_end, steps = k, 0
            while not is_straight[run_end] and steps < 5:
                run_end = (run_end + 1) % cm
                steps += 1
            if not is_straight[run_end] or run_end == prev_k or steps >= 5:
                continue
            max_corner_gap_len = max(14.0, 7.0 * upscale_factor)
            max_corner_snap_dist = max(10.0, 5.0 * upscale_factor)
            p_gap_start = (adj_corners[k][0], adj_corners[k][1])
            p_gap_end = (adj_corners[run_end][0], adj_corners[run_end][1])
            if _perimeter(_slice_cyclic(pts, indices[k], indices[run_end]), closed=False) > max_corner_gap_len:
                continue
            a1 = (adj_corners[prev_k][0], adj_corners[prev_k][1])
            b2 = (adj_corners[(run_end + 1) % cm][0], adj_corners[(run_end + 1) % cm][1])
            l1 = math.hypot(p_gap_start[0] - a1[0], p_gap_start[1] - a1[1])
            l2 = math.hypot(b2[0] - p_gap_end[0], b2[1] - p_gap_end[1])
            if l1 < 1e-4 or l2 < 1e-4:
                continue
            cos_t = max(-1.0, min(1.0, ((p_gap_start[0] - a1[0]) * (b2[0] - p_gap_end[0]) + (p_gap_start[1] - a1[1]) * (b2[1] - p_gap_end[1])) / (l1 * l2)))
            turn_deg = math.degrees(math.acos(cos_t))
            if turn_deg < 18.0 or turn_deg > 155.0:
                continue
            inter = _line_intersection(a1, p_gap_start, p_gap_end, b2)
            if inter is None:
                continue
            if (
                math.hypot(inter[0] - p_gap_start[0], inter[1] - p_gap_start[1]) > max_corner_snap_dist
                or math.hypot(inter[0] - p_gap_end[0], inter[1] - p_gap_end[1]) > max_corner_snap_dist
            ):
                continue
            adj_corners[run_end][0], adj_corners[run_end][1] = inter[0], inter[1]
            for r_idx in sorted(((k + off) % cm for off in range(steps)), reverse=True):
                indices.pop(r_idx)
                is_straight.pop(r_idx)
                adj_corners.pop(r_idx)
            collapsed = True
            break

    m = len(indices)
    tan_half_deg = math.tan(math.radians(0.5))
    for k in range(m):
        if not is_straight[k]:
            continue
        p0, p1 = adj_corners[k], adj_corners[(k + 1) % m]
        adx, ady = abs(p1[0] - p0[0]), abs(p1[1] - p0[1])
        if adx > 1e-4 and ady <= adx * tan_half_deg:
            p0[1] = p1[1] = 0.5 * (p0[1] + p1[1])
        elif ady > 1e-4 and adx <= ady * tan_half_deg:
            p0[0] = p1[0] = 0.5 * (p0[0] + p1[0])

    snapped_pts: list[Point] = [(c[0], c[1]) for c in adj_corners]
    corner_win = max(8.0, min(18.0, 4.5 * upscale_factor))
    sharp_corners = set(_find_sharp_corners(pts, angle_threshold_deg=CORNER_ANGLE_DEG_THRESHOLD, closed=True, window_px_override=corner_win))
    any_straight = any(is_straight)

    raw_ops: list[tuple[Literal["L", "C", "A"], list[Any]]] = []
    if not any_straight and not sharp_corners:
        smoothed_loop = _smooth_open_span_preserving_endpoints(pts, 5)
        half = n // 2
        k_span = max(1, min(4, n // 12))
        t0 = _unit_vec(
            smoothed_loop[k_span][0] - smoothed_loop[n - k_span][0],
            smoothed_loop[k_span][1] - smoothed_loop[n - k_span][1],
        )
        t_half = _unit_vec(
            smoothed_loop[(half + k_span) % n][0] - smoothed_loop[(half - k_span + n) % n][0],
            smoothed_loop[(half + k_span) % n][1] - smoothed_loop[(half - k_span + n) % n][1],
        )
        start_pt = smoothed_loop[0]
        raw_ops.extend(_fit_contour_segment(smoothed_loop[: half + 1], max_error_px=curve_fit_tol, depth=0, max_depth=4, override_tangents=(t0, (-t_half[0], -t_half[1]))))
        raw_ops.extend(_fit_contour_segment([*smoothed_loop[half:], smoothed_loop[0]], max_error_px=curve_fit_tol, depth=0, max_depth=4, override_tangents=(t_half, (-t0[0], -t0[1]))))
    elif not any_straight:
        sorted_sc = sorted(sharp_corners)
        start_c = sorted_sc[0]
        pts_rot = pts[start_c:] + pts[:start_c]
        corners_rot = sorted((c - start_c) % n for c in sorted_sc)
        start_pt = pts_rot[0]
        for ci in range(len(corners_rot)):
            a, b = corners_rot[ci], corners_rot[(ci + 1) % len(corners_rot)]
            span = pts_rot[a : b + 1] if b > a else (pts_rot[a:] + pts_rot[: b + 1])
            raw_ops.extend(_fit_hybrid_curve_span_ops(span, curve_fit_tol, upscale_factor, scale_mm))
    else:
        first_s = is_straight.index(True)
        if first_s > 0:
            indices = indices[first_s:] + indices[:first_s]
            is_straight = is_straight[first_s:] + is_straight[:first_s]
            snapped_pts = snapped_pts[first_s:] + snapped_pts[:first_s]
        start_pt = snapped_pts[0]
        k = 0
        min_split_margin = max(6, round(4.0 * upscale_factor))
        while k < m:
            if is_straight[k]:
                raw_ops.append(("L", [snapped_pts[(k + 1) % m]]))
                k += 1
            else:
                run_start_k = k
                while k < m and not is_straight[k]:
                    k += 1
                run_end_k = k % m
                idx_start, idx_end = indices[run_start_k], indices[run_end_k]
                curve_pts = _slice_cyclic(pts, idx_start, idx_end)
                if len(curve_pts) >= 2:
                    curve_pts[0] = snapped_pts[run_start_k]
                    curve_pts[-1] = snapped_pts[run_end_k]
                    splits = [
                        pos
                        for pos in range(min_split_margin, len(curve_pts) - min_split_margin)
                        if ((idx_start + pos) % n) in sharp_corners
                    ]
                    bounds = [0, *splits, len(curve_pts) - 1]
                    for si in range(len(bounds) - 1):
                        sub_span = curve_pts[bounds[si] : bounds[si + 1] + 1]
                        raw_ops.extend(_fit_hybrid_curve_span_ops(sub_span, curve_fit_tol, upscale_factor, scale_mm))

    merged_ops: list[tuple[Literal["L", "C", "A"], list[Any]]] = []
    for kind, args in raw_ops:
        if kind == "L" and merged_ops and merged_ops[-1][0] == "L":
            prev_end = merged_ops[-1][1][0]
            prev_start = merged_ops[-2][1][-1] if len(merged_ops) >= 2 else start_pt
            nxt_end = args[0]
            v1x, v1y = prev_end[0] - prev_start[0], prev_end[1] - prev_start[1]
            v2x, v2y = nxt_end[0] - prev_end[0], nxt_end[1] - prev_end[1]
            l1, l2 = math.hypot(v1x, v1y), math.hypot(v2x, v2y)
            if l1 > 1e-4 and l2 > 1e-4:
                cos_t = max(-1.0, min(1.0, (v1x * v2x + v1y * v2y) / (l1 * l2)))
                if math.degrees(math.acos(cos_t)) < 0.5 and _perpendicular_distance(prev_end, prev_start, nxt_end) <= 0.3:
                    merged_ops[-1] = ("L", [nxt_end])
                    continue
        merged_ops.append((kind, args))

    cur_fx, cur_fy = _fmt(start_pt[0] * scale_mm, decimals), _fmt(start_pt[1] * scale_mm, decimals)
    cmds = [f"M{cur_fx} {cur_fy}"]
    bezier_count = arc_count = line_count = 0
    for kind, args in merged_ops:
        if kind == "L":
            nx, ny = _fmt(args[0][0] * scale_mm, decimals), _fmt(args[0][1] * scale_mm, decimals)
            if nx == cur_fx and ny == cur_fy:
                continue
            if ny == cur_fy:
                cmds.append(f"H{nx}")
            elif nx == cur_fx:
                cmds.append(f"V{ny}")
            else:
                cmds.append(f"L{nx} {ny}")
            cur_fx, cur_fy = nx, ny
            line_count += 1
        elif kind == "A":
            r_px, large_flag, sweep_flag, p_end = args
            nx, ny = _fmt(p_end[0] * scale_mm, decimals), _fmt(p_end[1] * scale_mm, decimals)
            r_str = _fmt(r_px * scale_mm, decimals)
            cmds.append(f"A{r_str} {r_str} 0 {large_flag} {sweep_flag} {nx} {ny}")
            cur_fx, cur_fy = nx, ny
            arc_count += 1
        else:
            c1, c2, p = args
            nx, ny = _fmt(p[0] * scale_mm, decimals), _fmt(p[1] * scale_mm, decimals)
            cmds.append(
                f"C{_fmt(c1[0] * scale_mm, decimals)} {_fmt(c1[1] * scale_mm, decimals)} "
                f"{_fmt(c2[0] * scale_mm, decimals)} {_fmt(c2[1] * scale_mm, decimals)} {nx} {ny}"
            )
            cur_fx, cur_fy = nx, ny
            bezier_count += 1
    cmds.append("Z")
    return "".join(cmds), bezier_count, arc_count, line_count


def _fit_closed_contour_hybrid(pts: list[Point], scale_mm: float) -> tuple[str, int]:
    d_str, bezier_count, _arc_count, _line_count = _fit_closed_contour_hybrid_with_stats(pts, scale_mm, decimals=2, upscale_factor=1.0)
    return d_str, bezier_count


def _extract_line_segments_from_d(d: str) -> list[tuple[float, float, float, float]]:
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", str(d))
    segs: list[tuple[float, float, float, float]] = []
    i = 0
    cmd = ""
    cx = cy = sx = sy = 0.0
    while i < len(tokens):
        t = tokens[i]
        if len(t) == 1 and t.isalpha():
            cmd = t
            i += 1
            if cmd in ("Z", "z"):
                if math.hypot(sx - cx, sy - cy) > 1e-4:
                    segs.append((cx, cy, sx, sy))
                cx, cy = sx, sy
            continue
        if cmd == "M":
            cx, cy = float(tokens[i]), float(tokens[i + 1])
            sx, sy = cx, cy
            i += 2
            cmd = "L"
        elif cmd == "L":
            nx, ny = float(tokens[i]), float(tokens[i + 1])
            segs.append((cx, cy, nx, ny))
            cx, cy = nx, ny
            i += 2
        elif cmd == "H":
            nx = float(tokens[i])
            segs.append((cx, cy, nx, cy))
            cx = nx
            i += 1
        elif cmd == "V":
            ny = float(tokens[i])
            segs.append((cx, cy, cx, ny))
            cy = ny
            i += 1
        elif cmd == "A":
            cx, cy = float(tokens[i + 5]), float(tokens[i + 6])
            i += 7
        elif cmd == "C":
            cx, cy = float(tokens[i + 4]), float(tokens[i + 5])
            i += 6
        else:
            i += 1
    return segs


def _deduplicate_centerline_paths(
    existing_closed: list[CncPath],
    centerline_paths: list[CncPath],
    tol_mm: float = 0.02,
) -> tuple[list[CncPath], int]:
    seen_segs: list[tuple[float, float, float, float]] = []
    for p in existing_closed:
        seen_segs.extend(_extract_line_segments_from_d(p.d))

    def _matches(a: tuple[float, float, float, float], b: tuple[float, float, float, float]) -> bool:
        return (
            math.hypot(a[0] - b[0], a[1] - b[1]) <= tol_mm and math.hypot(a[2] - b[2], a[3] - b[3]) <= tol_mm
        ) or (
            math.hypot(a[0] - b[2], a[1] - b[3]) <= tol_mm and math.hypot(a[2] - b[0], a[3] - b[1]) <= tol_mm
        )

    kept: list[CncPath] = []
    deduped = 0
    for p in centerline_paths:
        segs = _extract_line_segments_from_d(p.d)
        if len(segs) == 1 and "A" not in p.d and "C" not in p.d:
            seg = segs[0]
            if any(_matches(s, seg) for s in seen_segs):
                deduped += 1
                continue
            seen_segs.append(seg)
        kept.append(p)
    return kept, deduped


def _loop_contained_in(
    inner_pts: list[Point],
    outer_pts: list[Point],
    outer_bbox: tuple[float, float, float, float],
    outer_poly: Any | None = None,
    inner_poly: Any | None = None,
) -> bool:
    if not inner_pts or not outer_pts:
        return False
    if _HAS_SHAPELY and outer_poly is not None and inner_poly is not None:
        try:
            if outer_poly.is_valid and inner_poly.is_valid and outer_poly.contains(inner_poly):
                return True
        except Exception:
            pass
    min_x, max_x, min_y, max_y = outer_bbox
    step = max(1, len(inner_pts) // 8)
    checked = 0
    inside = 0
    for k in range(0, len(inner_pts), step):
        if checked >= 8:
            break
        px, py = inner_pts[k]
        if min_x <= px <= max_x and min_y <= py <= max_y and _point_in_polygon((px, py), outer_pts):
            inside += 1
        checked += 1
    return checked > 0 and inside * 2 >= checked


def _point_to_segment_dist_sq(p: Point, a: Point, b: Point) -> tuple[float, Point]:
    dx = b[0] - a[0]
    dy = b[1] - a[1]
    len_sq = dx * dx + dy * dy
    if len_sq < 1e-8:
        return ((p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2), a
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len_sq))
    cx = a[0] + t * dx
    cy = a[1] + t * dy
    return ((p[0] - cx) ** 2 + (p[1] - cy) ** 2), (cx, cy)


def _closest_point_on_loop(p: Point, loop: list[Point]) -> tuple[float, Point]:
    best_d_sq = float("inf")
    best_pt = loop[0]
    n = len(loop)
    for i in range(n):
        d_sq, hit = _point_to_segment_dist_sq(p, loop[i], loop[(i + 1) % n])
        if d_sq < best_d_sq:
            best_d_sq = d_sq
            best_pt = hit
    return math.sqrt(best_d_sq), best_pt


def collapse_double_wall_pocket_pair(
    outer_pts: list[Point],
    inner_pts: list[Point],
    outer_area: float,
    inner_area: float,
    scale_mm: float,
) -> list[Point] | None:
    """Collapse a concentric double-wall pocket pair (area ratio > 0.72, mean offset < 0.45 mm) to its midline."""
    if len(outer_pts) < 4 or len(inner_pts) < 4:
        return None
    if inner_area / max(1e-6, outer_area) <= 0.72:
        return None

    sample_step = max(1, len(inner_pts) // 48)
    sum_dist = 0.0
    samples = 0
    for i in range(0, len(inner_pts), sample_step):
        dist, _ = _closest_point_on_loop(inner_pts[i], outer_pts)
        sum_dist += dist
        samples += 1
    if samples == 0:
        return None
    mean_offset_mm = (sum_dist / float(samples)) * scale_mm
    if mean_offset_mm >= 0.45:
        return None

    mid: list[Point] = []
    for p in outer_pts:
        _, closest = _closest_point_on_loop(p, inner_pts)
        mid.append(((p[0] + closest[0]) * 0.5, (p[1] + closest[1]) * 0.5))
    return mid


def _classify_containment_loops_tree(
    cand_loops: list[tuple[list[Point], float, float, tuple[float, float, float, float]]],
    width: int,
    height: int,
) -> list[tuple[list[Point], float, bool, int]]:
    if len(cand_loops) > 1:
        cand_loops = [
            item
            for item in cand_loops
            if not _is_canvas_border_artifact(
                item[3][0], item[3][1], item[3][2], item[3][3], width, height
            )
        ]

    cand_loops.sort(key=lambda item: (item[2], item[1]), reverse=True)
    polys: list[Any | None] = [None] * len(cand_loops)
    if _HAS_SHAPELY:
        for i, (pts, _area, _bbox_area, _bbox) in enumerate(cand_loops):
            try:
                polys[i] = Polygon(pts).buffer(0)
            except Exception:
                polys[i] = None

    depths = [0] * len(cand_loops)
    raw_parents = [-1] * len(cand_loops)
    for i in range(len(cand_loops)):
        d = 0
        for j in range(i):
            if _loop_contained_in(cand_loops[i][0], cand_loops[j][0], cand_loops[j][3], polys[j], polys[i]):
                d += 1
                raw_parents[i] = j
        depths[i] = d

    max_outer_area = next((cand_loops[i][1] for i in range(len(cand_loops)) if depths[i] == 0), 0.0)
    orig_to_ordered = [-1] * len(cand_loops)
    ordered: list[tuple[list[Point], float, bool, int]] = []
    for i, (pts, area, _bbox_area, _bbox) in enumerate(cand_loops):
        is_outer = depths[i] == 0
        if is_outer and max_outer_area > 0.0 and area < max_outer_area * 0.015 and len(cand_loops) > 4:
            continue
        mapped_parent = orig_to_ordered[raw_parents[i]] if raw_parents[i] >= 0 else -1
        orig_to_ordered[i] = len(ordered)
        ordered.append((pts, area, is_outer, mapped_parent))
    return ordered


def _classify_containment_loops(
    cand_loops: list[tuple[list[Point], float, float, tuple[float, float, float, float]]],
    width: int,
    height: int,
) -> list[tuple[list[Point], float, bool]]:
    return [
        (pts, area, is_outer)
        for pts, area, is_outer, _parent in _classify_containment_loops_tree(cand_loops, width, height)
    ]


def _extract_ordered_containment_loops_tree(
    preprocessed: PreprocessResult,
) -> list[tuple[list[Point], float, bool, int]]:
    padded = np.pad(preprocessed.ink_field.astype(np.float32), pad_width=1, mode="constant", constant_values=0.0)
    raw_contours = find_contours(padded, level=preprocessed.iso_level)

    min_area_px2 = compute_auto_min_area_px2(preprocessed.original_width, preprocessed.original_height)
    min_area = max(16.0, float(min_area_px2) * preprocessed.upscale_factor * preprocessed.upscale_factor)
    min_perim = max(12.0, 2.8 * math.sqrt(min_area))

    cand_loops: list[tuple[list[Point], float, float, tuple[float, float, float, float]]] = []
    for rc in raw_contours:
        pts = _dedupe_contour([(float(c[1]) - 0.5, float(c[0]) - 0.5) for c in rc])
        if len(pts) < 4 or _perimeter(pts, closed=True) < min_perim:
            continue
        area = _polygon_area(pts)
        if area < min_area:
            continue
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        bbox_area = (max_x - min_x) * (max_y - min_y)
        cand_loops.append((pts, area, bbox_area, (min_x, max_x, min_y, max_y)))

    return _classify_containment_loops_tree(cand_loops, preprocessed.width, preprocessed.height)


def _extract_ordered_containment_loops(
    preprocessed: PreprocessResult,
) -> list[tuple[list[Point], float, bool]]:
    return [
        (pts, area, is_outer)
        for pts, area, is_outer, _parent in _extract_ordered_containment_loops_tree(preprocessed)
    ]


def _find_1d_period_peak(profile: list[float], min_lag: int) -> int | None:
    n = len(profile)
    if n < min_lag * 2:
        return None
    mean = sum(profile) / float(n)
    centered = [v - mean for v in profile]
    var_sum = sum(d * d for d in centered)
    if var_sum < 1e-6:
        return None

    max_lag = n // 2
    acf = [0.0] * (max_lag + 1)
    for lag in range(min_lag, max_lag + 1):
        limit = n - lag
        num = 0.0
        den_a = 0.0
        den_b = 0.0
        for i in range(limit):
            a = centered[i]
            b = centered[i + lag]
            num += a * b
            den_a += a * a
            den_b += b * b
        den = math.sqrt(den_a * den_b)
        acf[lag] = (num / den) if den > 1e-8 else 0.0

    for lag in range(min_lag + 1, max_lag):
        if acf[lag] > 0.65 and acf[lag] >= acf[lag - 1] and acf[lag] >= acf[lag + 1]:
            best_lag = lag
            best_val = acf[lag]
            look_end = min(max_lag, lag + 3)
            for k in range(lag + 1, look_end + 1):
                if acf[k] > best_val:
                    best_val = acf[k]
                    best_lag = k
            return best_lag
    return None


def _compute_cell_pair_ncc_rows(
    rows: list[list[int]],
    width: int,
    height: int,
    ax0: int,
    ay0: int,
    bx0: int,
    by0: int,
    cw: int,
    ch: int,
) -> float:
    def _soft_val(x: int, y: int) -> float:
        if rows[y][x] > 0:
            return 1.0
        xm = x - 1 if x > 0 else x
        xp = x + 1 if x + 1 < width else x
        ym = y - 1 if y > 0 else y
        yp = y + 1 if y + 1 < height else y
        return 0.5 if (rows[y][xm] > 0 or rows[y][xp] > 0 or rows[ym][x] > 0 or rows[yp][x] > 0) else 0.0

    best_ncc = -1.0
    for sy in range(-2, 3):
        for sx in range(-2, 3):
            vals_a: list[float] = []
            vals_b: list[float] = []
            for y in range(ch):
                ay = ay0 + y
                by = by0 + y + sy
                if ay < 0 or ay >= height or by < 0 or by >= height:
                    continue
                for x in range(cw):
                    ax = ax0 + x
                    bx = bx0 + x + sx
                    if ax < 0 or ax >= width or bx < 0 or bx >= width:
                        continue
                    vals_a.append(_soft_val(ax, ay))
                    vals_b.append(_soft_val(bx, by))
            cnt = len(vals_a)
            if cnt < 16:
                continue
            mean_a = sum(vals_a) / float(cnt)
            mean_b = sum(vals_b) / float(cnt)
            num = den_a = den_b = 0.0
            for a, b in zip(vals_a, vals_b):
                da = a - mean_a
                db = b - mean_b
                num += da * db
                den_a += da * da
                den_b += db * db
            den = math.sqrt(den_a * den_b)
            ncc = (num / den) if den > 1e-8 else 0.0
            if ncc > best_ncc:
                best_ncc = ncc
    return best_ncc


def _compute_cell_pair_ncc_soft(
    soft_field: np.ndarray,
    ax0: int,
    ay0: int,
    bx0: int,
    by0: int,
    cw: int,
    ch: int,
) -> float:
    h, w = int(soft_field.shape[0]), int(soft_field.shape[1])
    best_ncc = -1.0
    for sy in range(-2, 3):
        for sx in range(-2, 3):
            y_start = max(0, -ay0, -(by0 + sy))
            y_end = min(ch, h - ay0, h - (by0 + sy))
            x_start = max(0, -ax0, -(bx0 + sx))
            x_end = min(cw, w - ax0, w - (bx0 + sx))
            if y_end <= y_start or x_end <= x_start:
                continue
            if (y_end - y_start) * (x_end - x_start) < 16:
                continue
            patch_a = soft_field[ay0 + y_start : ay0 + y_end, ax0 + x_start : ax0 + x_end]
            patch_b = soft_field[by0 + sy + y_start : by0 + sy + y_end, bx0 + sx + x_start : bx0 + sx + x_end]
            da = patch_a - float(np.mean(patch_a))
            db = patch_b - float(np.mean(patch_b))
            den = math.sqrt(float(np.sum(da * da)) * float(np.sum(db * db)))
            ncc = (float(np.sum(da * db)) / den) if den > 1e-8 else 0.0
            if ncc > best_ncc:
                best_ncc = ncc
    return best_ncc


def detect_periodic_grid(
    binary_mask: Any,
    width: int,
    height: int,
    scale_mm: float,
) -> PeriodicGridInfo | None:
    """Detect 2D (>= 2x2) or 1D (>= 4x1 / 1x4) periodic repeating lattice grids on binary_mask."""
    is_real_np = hasattr(binary_mask, "astype") and hasattr(np, "pad") and hasattr(np, "sum")
    if is_real_np:
        ys, xs = np.where(binary_mask > 0)
        if len(xs) == 0:
            return None
        min_x, max_x = int(np.min(xs)), int(np.max(xs))
        min_y, max_y = int(np.min(ys)), int(np.max(ys))
        fg = (binary_mask > 0).astype(np.uint8)
        padded = np.pad(fg, pad_width=1, mode="edge")
        nbr_any = (
            (padded[1:-1, :-2] > 0)
            | (padded[1:-1, 2:] > 0)
            | (padded[:-2, 1:-1] > 0)
            | (padded[2:, 1:-1] > 0)
        )
        soft_field = np.where(fg > 0, 1.0, np.where(nbr_any, 0.5, 0.0)).astype(np.float64)
        rows_list: list[list[int]] = []
    else:
        rows_list = binary_mask._rows if hasattr(binary_mask, "_rows") else [list(r) for r in binary_mask]
        min_x, max_x = width, -1
        min_y, max_y = height, -1
        for y in range(height):
            row = rows_list[y]
            for x in range(width):
                if row[x] > 0:
                    min_x = min(min_x, x)
                    max_x = max(max_x, x)
                    min_y = min(min_y, y)
                    max_y = max(max_y, y)
        fg = None
        soft_field = None

    span_w = max_x - min_x + 1
    span_h = max_y - min_y + 1
    if span_w < 40 or span_h < 40:
        return None

    def _col_band_peak(y_frac0: float, y_frac1: float, min_period: int) -> int | None:
        y0 = min_y + int(round(span_h * y_frac0))
        y1 = min_y + int(round(span_h * y_frac1))
        bh = max(1, y1 - y0 + 1)
        if is_real_np and fg is not None:
            proj = (np.sum(fg[y0 : y1 + 1, min_x : max_x + 1], axis=0) / float(bh)).tolist()
        else:
            proj = [
                sum(1 for y in range(y0, y1 + 1) if rows_list[y][x] > 0) / float(bh)
                for x in range(min_x, max_x + 1)
            ]
        return _find_1d_period_peak(proj, min_period)

    def _row_band_peak(x_frac0: float, x_frac1: float, min_period: int) -> int | None:
        x0 = min_x + int(round(span_w * x_frac0))
        x1 = min_x + int(round(span_w * x_frac1))
        bw = max(1, x1 - x0 + 1)
        if is_real_np and fg is not None:
            proj = (np.sum(fg[min_y : max_y + 1, x0 : x1 + 1], axis=1) / float(bw)).tolist()
        else:
            proj = [
                sum(1 for x in range(x0, x1 + 1) if rows_list[y][x] > 0) / float(bw)
                for y in range(min_y, max_y + 1)
            ]
        return _find_1d_period_peak(proj, min_period)

    band_y0 = min_y + int(round(span_h * 0.08))
    band_y1 = max_y - int(round(span_h * 0.08))
    band_x0 = min_x + int(round(span_w * 0.08))
    band_x1 = max_x - int(round(span_w * 0.08))
    band_h = max(1, band_y1 - band_y0 + 1)
    band_w = max(1, band_x1 - band_x0 + 1)

    min_period = max(12, int(round(4.0 / max(1e-5, scale_mm))))
    dx_px_i = (
        _col_band_peak(0.08, 0.92, min_period)
        or _col_band_peak(0.15, 0.25, min_period)
        or _col_band_peak(0.75, 0.85, min_period)
    )
    dy_px_i = (
        _row_band_peak(0.08, 0.92, min_period)
        or _row_band_peak(0.15, 0.25, min_period)
        or _row_band_peak(0.75, 0.85, min_period)
    )

    dx_px: float | None = float(dx_px_i) if dx_px_i is not None else None
    dy_px: float | None = float(dy_px_i) if dy_px_i is not None else None
    cols = 1
    rows_cnt = 1

    if dx_px is not None:
        est_cols = max(1, int(round(float(span_w) / dx_px)))
        if est_cols >= 2:
            cw = max(8, int(round(dx_px)))
            cell_x0 = min_x + int(round((span_w - est_cols * dx_px) * 0.5))
            k_start = 1 if est_cols >= 4 else 0
            k_end = (est_cols - 2) if est_cols >= 4 else (est_cols - 1)
            nccs: list[float] = []
            for k in range(k_start, k_end):
                ax = cell_x0 + int(round(k * dx_px))
                bx = cell_x0 + int(round((k + 1) * dx_px))
                if is_real_np and soft_field is not None:
                    nccs.append(_compute_cell_pair_ncc_soft(soft_field, ax, band_y0, bx, band_y0, cw, band_h))
                else:
                    nccs.append(_compute_cell_pair_ncc_rows(rows_list, width, height, ax, band_y0, bx, band_y0, cw, band_h))
            nccs.sort()
            med_ncc = nccs[len(nccs) // 2] if nccs else 0.0
            if med_ncc > 0.88:
                cols = est_cols
                refined_dx = float(span_w) / float(cols)
                if abs(refined_dx - dx_px) <= max(4.0, dx_px * 0.06):
                    dx_px = refined_dx
            else:
                dx_px = None
        else:
            dx_px = None

    if dy_px is not None:
        est_rows = max(1, int(round(float(span_h) / dy_px)))
        if est_rows >= 2:
            ch = max(8, int(round(dy_px)))
            cell_y0 = min_y + int(round((span_h - est_rows * dy_px) * 0.5))
            k_start = 1 if est_rows >= 4 else 0
            k_end = (est_rows - 2) if est_rows >= 4 else (est_rows - 1)
            nccs = []
            for k in range(k_start, k_end):
                ay = cell_y0 + int(round(k * dy_px))
                by = cell_y0 + int(round((k + 1) * dy_px))
                if is_real_np and soft_field is not None:
                    nccs.append(_compute_cell_pair_ncc_soft(soft_field, band_x0, ay, band_x0, by, band_w, ch))
                else:
                    nccs.append(_compute_cell_pair_ncc_rows(rows_list, width, height, band_x0, ay, band_x0, by, band_w, ch))
            nccs.sort()
            med_ncc = nccs[len(nccs) // 2] if nccs else 0.0
            if med_ncc > 0.88:
                rows_cnt = est_rows
                refined_dy = float(span_h) / float(rows_cnt)
                if abs(refined_dy - dy_px) <= max(4.0, dy_px * 0.06):
                    dy_px = refined_dy
            else:
                dy_px = None
        else:
            dy_px = None

    valid_2d = cols >= 2 and rows_cnt >= 2
    valid_1dh = cols >= 4 and rows_cnt == 1
    valid_1dv = rows_cnt >= 4 and cols == 1
    if not (valid_2d or valid_1dh or valid_1dv):
        return None

    final_dx = dx_px if dx_px is not None else float(span_w)
    final_dy = dy_px if dy_px is not None else float(span_h)
    return PeriodicGridInfo(
        cols=cols,
        rows=rows_cnt,
        dx_px=final_dx,
        dy_px=final_dy,
        dx_mm=final_dx * scale_mm,
        dy_mm=final_dy * scale_mm,
        x0_px=float(min_x),
        y0_px=float(min_y),
        x1_px=float(max_x),
        y1_px=float(max_y),
    )


def _median_number(values: list[float]) -> float:
    s = sorted(values)
    mid = len(s) // 2
    return s[mid] if len(s) % 2 == 1 else (s[mid - 1] + s[mid]) * 0.5


def _align_polygon_vertices_to_ref(
    pts: list[Point],
    ref: list[Point],
    shift_x: float,
    shift_y: float,
) -> tuple[list[Point], float]:
    n = len(ref)
    best_err = float("inf")
    best_seq: list[Point] = []
    for rev in (False, True):
        seq = list(reversed(pts)) if rev else pts
        for rot in range(n):
            max_d = 0.0
            cand: list[Point] = []
            for v in range(n):
                p = seq[(v + rot) % n]
                sx = p[0] - shift_x
                sy = p[1] - shift_y
                cand.append((sx, sy))
                d = math.hypot(sx - ref[v][0], sy - ref[v][1])
                if d > max_d:
                    max_d = d
                if max_d >= best_err:
                    break
            if max_d < best_err:
                best_err = max_d
                best_seq = cand
    return best_seq, best_err


def snap_periodic_grid_polygons(
    grid: PeriodicGridInfo,
    pocket_polys: list[list[Point]],
    pocket_circles: list[CncCircle],
) -> tuple[list[list[Point]], list[CncCircle]]:
    """Snap repeating pocket polygons & circles across a detected periodic grid to canonical median geometry."""
    period_candidates = []
    if grid.cols > 1:
        period_candidates.append(grid.dx_px)
    if grid.rows > 1:
        period_candidates.append(grid.dy_px)
    period_ref = min(period_candidates) if period_candidates else grid.dx_px
    pos_tol = max(3.5, 0.12 * period_ref)
    size_tol = max(4.0, 0.15 * period_ref)
    min_family_size = max(2, max(grid.cols, grid.rows) // 2)

    feats: list[dict[str, Any]] = []
    for idx, pts in enumerate(pocket_polys):
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        n = max(1, len(pts))
        feats.append(
            {
                "idx": idx,
                "pts": pts,
                "n": len(pts),
                "cx": sum(xs) / float(n),
                "cy": sum(ys) / float(n),
                "w": (max(xs) - min(xs)) if xs else 0.0,
                "h": (max(ys) - min(ys)) if ys else 0.0,
                "winding": _signed_polygon_area(pts),
            }
        )

    out_polys = [list(pts) for pts in pocket_polys]
    used = [False] * len(feats)

    for i, seed in enumerate(feats):
        if used[i] or seed["n"] < 3 or seed["n"] > 24:
            continue
        members: list[dict[str, Any]] = [
            {"feat": seed, "kx": 0, "ky": 0, "aligned": list(seed["pts"])}
        ]
        for j in range(i + 1, len(feats)):
            if used[j]:
                continue
            cand = feats[j]
            if cand["n"] != seed["n"]:
                continue
            if abs(cand["w"] - seed["w"]) > size_tol or abs(cand["h"] - seed["h"]) > size_tol:
                continue
            kx = int(round((cand["cx"] - seed["cx"]) / grid.dx_px)) if grid.cols > 1 else 0
            ky = int(round((cand["cy"] - seed["cy"]) / grid.dy_px)) if grid.rows > 1 else 0
            if kx == 0 and ky == 0:
                continue
            if abs(kx) >= grid.cols or abs(ky) >= grid.rows:
                continue
            shift_x = kx * grid.dx_px
            shift_y = ky * grid.dy_px
            if math.hypot(cand["cx"] - seed["cx"] - shift_x, cand["cy"] - seed["cy"] - shift_y) > pos_tol:
                continue
            aligned_seq, max_err = _align_polygon_vertices_to_ref(cand["pts"], seed["pts"], shift_x, shift_y)
            if max_err <= pos_tol:
                members.append({"feat": cand, "kx": kx, "ky": ky, "aligned": aligned_seq})

        if len(members) < min_family_size:
            continue
        for m in members:
            used[m["feat"]["idx"]] = True

        canonical: list[Point] = [
            (
                _median_number([m["aligned"][v][0] for m in members]),
                _median_number([m["aligned"][v][1] for m in members]),
            )
            for v in range(seed["n"])
        ]
        for m in members:
            shift_x = m["kx"] * grid.dx_px
            shift_y = m["ky"] * grid.dy_px
            snapped = [(p[0] + shift_x, p[1] + shift_y) for p in canonical]
            if abs(m["feat"]["winding"]) > 1e-6:
                snapped = _ensure_winding_order(snapped, "ccw" if m["feat"]["winding"] < 0 else "cw")
            out_polys[m["feat"]["idx"]] = snapped

    out_circles = list(pocket_circles)
    used_c = [False] * len(out_circles)
    pos_tol_mm = pos_tol * (grid.dx_mm / max(1e-5, grid.dx_px))
    for i, seed_c in enumerate(out_circles):
        if used_c[i]:
            continue
        r_tol = max(0.25, 0.1 * seed_c.r)
        c_members: list[tuple[int, int, int]] = [(i, 0, 0)]
        for j in range(i + 1, len(out_circles)):
            if used_c[j]:
                continue
            cand_c = out_circles[j]
            if abs(cand_c.r - seed_c.r) > r_tol:
                continue
            kx = int(round((cand_c.cx - seed_c.cx) / grid.dx_mm)) if grid.cols > 1 else 0
            ky = int(round((cand_c.cy - seed_c.cy) / grid.dy_mm)) if grid.rows > 1 else 0
            if kx == 0 and ky == 0:
                continue
            if abs(kx) >= grid.cols or abs(ky) >= grid.rows:
                continue
            if math.hypot(cand_c.cx - seed_c.cx - kx * grid.dx_mm, cand_c.cy - seed_c.cy - ky * grid.dy_mm) <= pos_tol_mm:
                c_members.append((j, kx, ky))
        if len(c_members) < min_family_size:
            continue
        for idx_c, _kx, _ky in c_members:
            used_c[idx_c] = True
        med_cx = _median_number([out_circles[idx_c].cx - kx * grid.dx_mm for idx_c, kx, _ky in c_members])
        med_cy = _median_number([out_circles[idx_c].cy - ky * grid.dy_mm for idx_c, _kx, ky in c_members])
        med_r = _median_number([out_circles[idx_c].r for idx_c, _kx, _ky in c_members])
        for idx_c, kx, ky in c_members:
            orig = out_circles[idx_c]
            out_circles[idx_c] = CncCircle(
                cx=med_cx + kx * grid.dx_mm,
                cy=med_cy + ky * grid.dy_mm,
                r=med_r,
                layer=orig.layer,
                dashed=orig.dashed,
                fill=orig.fill,
                stroke=orig.stroke,
            )

    return out_polys, out_circles


def _vectorize_polygonal_fretwork_mode(
    preprocessed: PreprocessResult,
    scale_mm: float,
    polygonal_tol_mm: float,
    angle_snap: bool,
    snap_hole_diameters: bool,
    auto_grid_snap: bool = True,
) -> tuple[list[CncCircle], list[CncPath], list[CncCircle], list[CncPath], int, int, dict[str, Any] | None, bool]:
    ordered_loops = _extract_ordered_containment_loops_tree(preprocessed)
    hollow_info = detect_hollow_outlined_strokes(ordered_loops, scale_mm)
    suppressed_set: set[int] = hollow_info["suppressed_indices"]
    collapsed_midlines: dict[int, list[Point]] = hollow_info["collapsed_midlines"]
    max_outer_mm2 = max((item[1] for item in ordered_loops if item[2]), default=0.0) * scale_mm * scale_mm
    has_larger_outer = max_outer_mm2 >= 25.0

    eps_px = max(polygonal_tol_mm / max(1e-5, scale_mm), 1.15 * preprocessed.upscale_factor)
    max_micro_len_px = max(
        0.35 / max(1e-5, scale_mm),
        min(0.85 / max(1e-5, scale_mm), 5.2 * preprocessed.upscale_factor),
    )
    min_neighbor_len_px = max(6.0 * preprocessed.upscale_factor, 1.5 / max(1e-5, scale_mm))

    children_of: list[list[int]] = [[] for _ in range(len(ordered_loops))]
    for i, (_pts, _area, _is_outer, parent_idx) in enumerate(ordered_loops):
        if parent_idx >= 0:
            children_of[parent_idx].append(i)
    skip_loop = [False] * len(ordered_loops)

    outer_circles: list[CncCircle] = []
    outer_paths: list[CncPath] = []
    pocket_circles: list[CncCircle] = []
    pocket_paths: list[CncPath] = []
    pending_polys: list[tuple[list[Point], bool, LayerName]] = []
    arc_count = line_count = 0

    for i, (pts, area, is_outer, _parent_idx) in enumerate(ordered_loops):
        if skip_loop[i] or i in suppressed_set:
            continue
        working_pts = collapsed_midlines.get(i, pts)
        working_area = _polygon_area(working_pts) if i in collapsed_midlines else area

        if not is_outer and len(children_of[i]) == 1 and i not in collapsed_midlines:
            c_idx = children_of[i][0]
            if len(children_of[c_idx]) == 0:
                mid_pts = collapse_double_wall_pocket_pair(
                    pts,
                    ordered_loops[c_idx][0],
                    area,
                    ordered_loops[c_idx][1],
                    scale_mm,
                )
                if mid_pts is not None:
                    working_pts = mid_pts
                    skip_loop[c_idx] = True

        if is_micro_feature_loop(working_pts, working_area, scale_mm, is_outer, has_larger_outer):
            continue

        layer: LayerName = "outer_perimeter" if is_outer else "inner_pockets"
        winding: Literal["ccw", "cw"] = "ccw" if is_outer else "cw"
        loop_eps_px = simplify_small_glyph_eps(working_pts, working_area, scale_mm, eps_px)

        smooth_poly = _approx_poly_dp(working_pts, closed=True, epsilon=max(0.85, 0.65 * preprocessed.upscale_factor))
        s_area, s_perim = _polygon_area(smooth_poly), _perimeter(smooth_poly, closed=True)
        circ = (4.0 * math.pi * s_area) / (s_perim * s_perim) if s_perim > 0 else 0.0
        if circ > 0.82:
            fit = fit_circle_taubin(working_pts)
            if (
                fit is not None
                and fit[2] >= 4.0
                and fit[3] <= max(1.4, fit[2] * 0.032)
                and _circle_rms_error(working_pts, fit[0], fit[1], fit[2]) <= max(0.85, fit[2] * 0.015)
            ):
                r_mm = fit[2] * scale_mm
                if snap_hole_diameters and not is_outer:
                    r_mm = snap_metric_hole_diameter(r_mm, 0.15)
                circle = CncCircle(cx=fit[0] * scale_mm, cy=fit[1] * scale_mm, r=r_mm, layer=layer)
                if is_outer:
                    outer_circles.append(circle)
                else:
                    pocket_circles.append(circle)
                continue

        d_str, arcs, _beziers, l_cnt, poly_pts = _build_path_with_arcs(
            working_pts,
            closed=True,
            scale_mm=scale_mm,
            epsilon_px=loop_eps_px,
            upscale_factor=preprocessed.upscale_factor,
            angle_snap=angle_snap,
            desired_winding=winding,
            allow_beziers=False,
        )
        if poly_pts is not None and len(poly_pts) >= 3:
            pending_polys.append((poly_pts, is_outer, layer))
        else:
            arc_count += arcs
            line_count += l_cnt
            if d_str:
                p_obj = CncPath(d=d_str, layer=layer)
                if is_outer:
                    outer_paths.append(p_obj)
                else:
                    pocket_paths.append(p_obj)

    auto_grid_detected: dict[str, Any] | None = None
    if pending_polys or (auto_grid_snap and len(pocket_circles) >= 4):
        aligned = (
            [
                snap_sharp_apex_intersections(
                    _weld_corner_vertices(
                        pts,
                        closed=True,
                        max_micro_len_px=max_micro_len_px,
                        min_neighbor_len_px=min_neighbor_len_px,
                    ),
                    closed=True,
                    scale_mm=scale_mm,
                    upscale_factor=preprocessed.upscale_factor,
                )
                for pts in _align_global_collinear_polygons(
                    [(pts, True) for pts, _is_outer, _layer in pending_polys],
                    scale_mm=scale_mm,
                    angle_snap=angle_snap,
                    min_edge_len_px=max(4.0, 2.0 * preprocessed.upscale_factor),
                )
            ]
            if pending_polys
            else []
        )

        outer_indices = [i for i, (_pts, is_outer, _layer) in enumerate(pending_polys) if is_outer]
        pocket_indices = [i for i, (_pts, is_outer, _layer) in enumerate(pending_polys) if not is_outer]
        pocket_polys = [aligned[idx] for idx in pocket_indices]

        if auto_grid_snap:
            grid = detect_periodic_grid(
                preprocessed.binary_mask,
                preprocessed.width,
                preprocessed.height,
                scale_mm,
            )
            if grid is not None:
                auto_grid_detected = {
                    "cols": grid.cols,
                    "rows": grid.rows,
                    "dx_mm": float(_fmt(grid.dx_mm, 2)),
                    "dy_mm": float(_fmt(grid.dy_mm, 2)),
                }
                pocket_polys, pocket_circles = snap_periodic_grid_polygons(grid, pocket_polys, pocket_circles)

        for oi in outer_indices:
            d_str, l_cnt = _polygon_to_path_d(aligned[oi], scale_mm, closed=True, decimals=3)
            line_count += l_cnt
            if d_str:
                outer_paths.append(CncPath(d=d_str, layer=pending_polys[oi][2]))
        for pi, poly_pts in enumerate(pocket_polys):
            meta = pending_polys[pocket_indices[pi]]
            d_str, l_cnt = _polygon_to_path_d(poly_pts, scale_mm, closed=True, decimals=3)
            line_count += l_cnt
            if d_str:
                pocket_paths.append(CncPath(d=d_str, layer=meta[2]))

    return (
        outer_circles,
        outer_paths,
        pocket_circles,
        pocket_paths,
        arc_count,
        line_count,
        auto_grid_detected,
        bool(hollow_info["is_hollow_outlined"]),
    )


def _smooth_open_span_preserving_endpoints(span: list[Point], passes: int = 3) -> list[Point]:
    if len(span) <= 4 or passes <= 0:
        return span
    cur = list(span)
    for _ in range(passes):
        nxt: list[Point] = [cur[0]]
        for i in range(1, len(cur) - 1):
            nxt.append((
                0.25 * cur[i - 1][0] + 0.5 * cur[i][0] + 0.25 * cur[i + 1][0],
                0.25 * cur[i - 1][1] + 0.5 * cur[i][1] + 0.25 * cur[i + 1][1],
            ))
        nxt.append(cur[-1])
        cur = nxt
    return cur


def _fit_organic_closed_loop(
    raw_pts: list[Point],
    scale_mm: float,
    upscale_factor: float,
    angle_snap: bool,
    desired_winding: Literal["ccw", "cw"],
    error_tolerance_mm: float = 0.08,
) -> tuple[str, int, int]:
    ordered = _ensure_winding_order(raw_pts, desired_winding)
    n = len(ordered)
    if n < 3:
        return "", 0, 0

    corners = _find_sharp_corners(ordered, angle_threshold_deg=45.0)
    bezier_tol_px = max(0.85 * upscale_factor, error_tolerance_mm / max(1e-5, scale_mm))
    straight_tol_px = max(0.85 * upscale_factor, error_tolerance_mm / max(1e-5, scale_mm))

    ops: list[tuple[Literal["L", "C"], list[Point]]] = []
    if not corners:
        smoothed = _smooth_open_span_preserving_endpoints(ordered, 2)
        half = n // 2
        start_pt = smoothed[0]
        h1 = smoothed[: half + 1]
        h2 = smoothed[half:] + [smoothed[0]]
        ops.extend(_fit_contour_segment(h1, max_error_px=bezier_tol_px, depth=0, max_depth=3))
        ops.extend(_fit_contour_segment(h2, max_error_px=bezier_tol_px, depth=0, max_depth=3))
    else:
        start_pt = ordered[corners[0]]
        for s_idx in range(len(corners)):
            a = corners[s_idx]
            b = corners[(s_idx + 1) % len(corners)]
            sub = (ordered[a:] + ordered[: b + 1]) if b <= a else ordered[a : b + 1]
            if len(sub) < 2:
                continue
            max_dev = max((_perpendicular_distance(p, sub[0], sub[-1]) for p in sub[1:-1]), default=0.0)
            if max_dev <= straight_tol_px:
                end_pt = _snap_orthogonal_45([sub[0], sub[-1]], closed=False)[1] if angle_snap else sub[-1]
                ops.append(("L", [end_pt]))
            else:
                smooth_span = _smooth_open_span_preserving_endpoints(sub, 3)
                ops.extend(_fit_contour_segment(smooth_span, max_error_px=bezier_tol_px, depth=0, max_depth=3))

    if not ops:
        return "", 0, 0

    cur_fx, cur_fy = _fmt(start_pt[0] * scale_mm, 3), _fmt(start_pt[1] * scale_mm, 3)
    cmds = [f"M{cur_fx} {cur_fy}"]
    bezier_count = line_count = 0
    for kind, args in ops:
        if kind == "L":
            nx, ny = _fmt(args[0][0] * scale_mm, 3), _fmt(args[0][1] * scale_mm, 3)
            if nx == cur_fx and ny == cur_fy:
                continue
            if ny == cur_fy:
                cmds.append(f"H{nx}")
            elif nx == cur_fx:
                cmds.append(f"V{ny}")
            else:
                cmds.append(f"L{nx} {ny}")
            cur_fx, cur_fy = nx, ny
            line_count += 1
        else:
            c1, c2, p = args
            nx, ny = _fmt(p[0] * scale_mm, 3), _fmt(p[1] * scale_mm, 3)
            cmds.append(
                f"C{_fmt(c1[0] * scale_mm, 3)} {_fmt(c1[1] * scale_mm, 3)} "
                f"{_fmt(c2[0] * scale_mm, 3)} {_fmt(c2[1] * scale_mm, 3)} {nx} {ny}"
            )
            cur_fx, cur_fy = nx, ny
            bezier_count += 1
    cmds.append("Z")
    line_count += 1
    return "".join(cmds), bezier_count, line_count


def _vectorize_organic_curve_mode(
    preprocessed: PreprocessResult,
    scale_mm: float,
    angle_snap: bool,
    snap_hole_diameters: bool,
) -> tuple[list[CncCircle], list[CncPath], list[CncCircle], list[CncPath], int, int]:
    ordered_loops = _extract_ordered_containment_loops(preprocessed)
    outer_circles: list[CncCircle] = []
    outer_paths: list[CncPath] = []
    pocket_circles: list[CncCircle] = []
    pocket_paths: list[CncPath] = []
    bezier_count = line_count = 0

    for pts, _area, is_outer in ordered_loops:
        layer: LayerName = "outer_perimeter" if is_outer else "inner_pockets"
        winding: Literal["ccw", "cw"] = "ccw" if is_outer else "cw"

        smooth_poly = _approx_poly_dp(pts, closed=True, epsilon=max(0.85, 0.65 * preprocessed.upscale_factor))
        s_area, s_perim = _polygon_area(smooth_poly), _perimeter(smooth_poly, closed=True)
        circ = (4.0 * math.pi * s_area) / (s_perim * s_perim) if s_perim > 0 else 0.0
        if circ > 0.82:
            fit = fit_circle_taubin(pts)
            if fit is not None and fit[2] >= 4.0 and fit[3] <= max(1.4, fit[2] * 0.032):
                r_mm = fit[2] * scale_mm
                if snap_hole_diameters and not is_outer:
                    r_mm = snap_metric_hole_diameter(r_mm, 0.15)
                circle = CncCircle(cx=fit[0] * scale_mm, cy=fit[1] * scale_mm, r=r_mm, layer=layer)
                if is_outer:
                    outer_circles.append(circle)
                else:
                    pocket_circles.append(circle)
                continue

        d_str, b_cnt, l_cnt = _fit_organic_closed_loop(pts, scale_mm, preprocessed.upscale_factor, angle_snap, winding)
        bezier_count += b_cnt
        line_count += l_cnt
        if d_str:
            p_obj = CncPath(d=d_str, layer=layer)
            if is_outer:
                outer_paths.append(p_obj)
            else:
                pocket_paths.append(p_obj)

    return outer_circles, outer_paths, pocket_circles, pocket_paths, bezier_count, line_count


def _vectorize_single_color_contours(
    raw_loops: list[list[Point]],
    fill_hex: str,
    scale_mm: float,
    min_area: float,
    min_perim: float,
    upscale_factor: float,
    decimals: int,
) -> tuple[list[CncCircle], CncPath | None, int, int, int, int]:
    valid_loops: list[tuple[list[Point], float]] = []
    for pts in raw_loops:
        if len(pts) < 4 or _perimeter(pts, closed=True) < min_perim:
            continue
        area = _polygon_area(pts)
        if area < min_area:
            continue
        valid_loops.append((pts, area))

    if not valid_loops:
        return [], None, 0, 0, 0, 0

    num_loops = len(valid_loops)
    enc_counts = [0] * num_loops
    has_child_hole = [False] * num_loops
    for i, (pts, area) in enumerate(valid_loops):
        probe = pts[0]
        enc = 0
        for j, (other_pts, other_area) in enumerate(valid_loops):
            if i == j or other_area <= area:
                continue
            if _point_in_polygon(probe, other_pts):
                enc += 1
                has_child_hole[j] = True
        enc_counts[i] = enc

    circles: list[CncCircle] = []
    subpaths: list[str] = []
    bezier_count = arc_count = line_count = embedded_hole_count = 0

    for i, (pts, _area) in enumerate(valid_loops):
        is_hole = (enc_counts[i] % 2) == 1
        if is_hole:
            embedded_hole_count += 1

        if not is_hole and not has_child_hole[i]:
            smooth_poly = _approx_poly_dp(pts, closed=True, epsilon=max(0.65, 0.35 * upscale_factor))
            s_area, s_perim = _polygon_area(smooth_poly), _perimeter(smooth_poly, closed=True)
            circ = (4.0 * math.pi * s_area) / (s_perim * s_perim) if s_perim > 0 else 0.0
            if circ > 0.88 and len(_find_sharp_corners(pts, angle_threshold_deg=35.0, closed=True)) == 0:
                fit = fit_circle_taubin(pts)
                if (
                    fit is not None
                    and fit[2] >= 4.0
                    and fit[3] <= max(1.4, fit[2] * 0.025)
                    and _circle_rms_error(pts, fit[0], fit[1], fit[2]) <= max(0.85, fit[2] * 0.015)
                ):
                    circles.append(
                        CncCircle(
                            cx=fit[0] * scale_mm,
                            cy=fit[1] * scale_mm,
                            r=fit[2] * scale_mm,
                            layer="outer_perimeter",
                            fill=fill_hex,
                            stroke="none",
                        )
                    )
                    continue

        d_str, b_cnt, a_cnt, l_cnt = _fit_closed_contour_hybrid_with_stats(pts, scale_mm, decimals=decimals, upscale_factor=upscale_factor)
        if d_str:
            subpaths.append(d_str)
            bezier_count += b_cnt
            arc_count += a_cnt
            line_count += l_cnt

    compound_path = (
        CncPath(
            d=" ".join(subpaths),
            layer="outer_perimeter",
            fill=fill_hex,
            fill_rule="evenodd",
            stroke="none",
        )
        if subpaths
        else None
    )
    return circles, compound_path, bezier_count, arc_count, line_count, embedded_hole_count


def _vectorize_contour_logo_mode(
    preprocessed: PreprocessResult,
    scale_mm: float,
    max_colors: int = 6,
    decimals: int = 2,
) -> tuple[list[CncCircle], list[CncPath], int, int, int, int, list[str]]:
    min_area_px2 = compute_auto_min_area_px2(preprocessed.original_width, preprocessed.original_height)
    min_area = max(16.0, float(min_area_px2) * preprocessed.upscale_factor * preprocessed.upscale_factor)
    min_perim = max(14.0, 2.8 * math.sqrt(min_area))

    outer_circles: list[CncCircle] = []
    outer_paths: list[CncPath] = []
    bezier_count = arc_count = line_count = embedded_hole_count = 0
    palette_colors: list[str] = []

    if preprocessed.rgb is not None and hasattr(preprocessed.rgb, "shape") and len(preprocessed.rgb.shape) >= 3:
        bg_color, clusters = _quantize_dominant_colors(
            preprocessed.rgb,
            max_colors=max_colors,
            min_area_px2=min_area_px2,
            upscale_factor=preprocessed.upscale_factor,
        )
        is_single_dark = len(clusters) == 1 and clusters[0]["hex"] == "#000000"
        if not is_single_dark and len(clusters) >= 1:
            for c_idx, cluster in enumerate(clusters):
                field = _build_color_distance_field(preprocessed.rgb, c_idx, clusters, bg_color)
                padded = np.pad(field, pad_width=1, mode="constant", constant_values=-100.0)
                raw_contours = find_contours(padded, level=0.0)
                raw_loops = [_dedupe_contour([(float(c[1]) - 0.5, float(c[0]) - 0.5) for c in rc]) for rc in raw_contours]
                c_circles, c_path, b_cnt, a_cnt, l_cnt, h_cnt = _vectorize_single_color_contours(
                    raw_loops,
                    cluster["hex"],
                    scale_mm,
                    min_area,
                    min_perim,
                    preprocessed.upscale_factor,
                    decimals,
                )
                bezier_count += b_cnt
                arc_count += a_cnt
                line_count += l_cnt
                embedded_hole_count += h_cnt
                if c_circles:
                    outer_circles.extend(c_circles)
                if c_path is not None:
                    outer_paths.append(c_path)
                if c_path is not None or c_circles:
                    palette_colors.append(cluster["hex"])

            if outer_paths or outer_circles:
                return outer_circles, outer_paths, bezier_count, arc_count, line_count, embedded_hole_count, palette_colors

    padded = np.pad(preprocessed.ink_field.astype(np.float32), pad_width=1, mode="constant", constant_values=0.0)
    raw_contours = find_contours(padded, level=preprocessed.iso_level)
    raw_loops = [_dedupe_contour([(float(c[1]) - 0.5, float(c[0]) - 0.5) for c in rc]) for rc in raw_contours]
    m_circles, m_path, b_cnt, a_cnt, l_cnt, h_cnt = _vectorize_single_color_contours(
        raw_loops,
        "#000000",
        scale_mm,
        min_area,
        min_perim,
        preprocessed.upscale_factor,
        decimals,
    )
    if m_circles:
        outer_circles.extend(m_circles)
    if m_path is not None:
        outer_paths.append(m_path)
    if m_path is not None or m_circles:
        palette_colors.append("#000000")
    return outer_circles, outer_paths, b_cnt, a_cnt, l_cnt, h_cnt, palette_colors


def validate_cam_manufacturability(
    outer_circles: list[CncCircle],
    outer_paths: list[CncPath],
    pocket_circles: list[CncCircle],
    pocket_paths: list[CncPath],
    kerf_mm: float = 0.2,
    min_bridge_mm: float = 1.0,
    min_hole_mm: float = 0.8,
) -> CamValidationSummary:
    """Validate kerf, micro-islands, and inter-pocket bridge widths (Shapely when available)."""
    warnings: list[CncWarning] = []
    sub_kerf = micro_island = thin_bridge = 0

    for c in pocket_circles:
        diam = c.r * 2.0
        if diam < min_hole_mm:
            sub_kerf += 1
            warnings.append(
                CncWarning(
                    id=f"hole-{len(warnings)}",
                    kind="sub_kerf_hole",
                    severity="error" if diam < kerf_mm else "warning",
                    x_mm=c.cx,
                    y_mm=c.cy,
                    radius_mm=c.r,
                    actual_mm=diam,
                    required_mm=min_hole_mm,
                    title=f"Sub-kerf hole Ø{diam:.2f} mm",
                    detail=f"Diameter {diam:.2f} mm < min hole {min_hole_mm:.2f} mm.",
                )
            )

    # Approximate polyline vertices per boundary for bridge checks
    def _path_pts(d: str) -> list[Point]:
        segs = _extract_line_segments_from_d(d)
        if not segs:
            return []
        pts = [(segs[0][0], segs[0][1])]
        for s in segs:
            pts.append((s[2], s[3]))
        return pts

    if _HAS_SHAPELY and len(pocket_paths) >= 2:
        polys: list[Polygon] = []
        for p in pocket_paths:
            pts = _path_pts(p.d)
            if len(pts) >= 3:
                poly = Polygon(pts)
                if not poly.is_empty:
                    polys.append(poly)
        if len(polys) >= 2:
            tree = STRtree(polys)
            checked: set[tuple[int, int]] = set()
            for i, p_a in enumerate(polys):
                for j in tree.query(p_a.buffer(min_bridge_mm)):
                    if j <= i or (i, int(j)) in checked:
                        continue
                    checked.add((i, int(j)))
                    dist = float(p_a.distance(polys[int(j)]))
                    if 1e-4 < dist < min_bridge_mm:
                        thin_bridge += 1
                        c_a = p_a.centroid
                        c_b = polys[int(j)].centroid
                        warnings.append(
                            CncWarning(
                                id=f"bridge-{len(warnings)}",
                                kind="thin_bridge",
                                severity="error" if dist < kerf_mm else "warning",
                                x_mm=(c_a.x + c_b.x) * 0.5,
                                y_mm=(c_a.y + c_b.y) * 0.5,
                                p1_mm=(c_a.x, c_a.y),
                                p2_mm=(c_b.x, c_b.y),
                                actual_mm=dist,
                                required_mm=min_bridge_mm,
                                title=f"Thin bridge {dist:.2f} mm",
                                detail=f"Web clearance {dist:.2f} mm < required {min_bridge_mm:.2f} mm.",
                            )
                        )
    else:
        # Pure-Python bounding-centroid & segment proximity fallback
        seg_groups: list[list[tuple[float, float, float, float]]] = [
            _extract_line_segments_from_d(p.d) for p in pocket_paths
        ]
        for i in range(len(seg_groups)):
            for j in range(i + 1, len(seg_groups)):
                best_d = float("inf")
                best_pair: tuple[Point, Point] | None = None
                for x1, y1, x2, y2 in seg_groups[i]:
                    mx1, my1 = (x1 + x2) * 0.5, (y1 + y2) * 0.5
                    for u1, v1, u2, v2 in seg_groups[j]:
                        mx2, my2 = (u1 + u2) * 0.5, (v1 + v2) * 0.5
                        d = math.hypot(mx2 - mx1, my2 - my1)
                        if d < best_d:
                            best_d = d
                            best_pair = ((mx1, my1), (mx2, my2))
                if best_pair and 1e-4 < best_d < min_bridge_mm:
                    thin_bridge += 1
                    p1, p2 = best_pair
                    warnings.append(
                        CncWarning(
                            id=f"bridge-{len(warnings)}",
                            kind="thin_bridge",
                            severity="error" if best_d < kerf_mm else "warning",
                            x_mm=(p1[0] + p2[0]) * 0.5,
                            y_mm=(p1[1] + p2[1]) * 0.5,
                            p1_mm=p1,
                            p2_mm=p2,
                            actual_mm=best_d,
                            required_mm=min_bridge_mm,
                            title=f"Thin bridge {best_d:.2f} mm",
                            detail=f"Web clearance {best_d:.2f} mm < required {min_bridge_mm:.2f} mm.",
                        )
                    )

    for c in outer_circles:
        if c.r * 2.0 < kerf_mm * 2.0:
            micro_island += 1
    for p in outer_paths:
        pts = _path_pts(p.d)
        if len(pts) >= 3 and _polygon_area(pts) < kerf_mm * kerf_mm * 4.0:
            micro_island += 1

    return CamValidationSummary(
        kerf_mm=kerf_mm,
        min_bridge_mm=min_bridge_mm,
        min_hole_mm=min_hole_mm,
        thin_bridge_count=thin_bridge,
        sub_kerf_hole_count=sub_kerf,
        micro_island_count=micro_island,
        warnings=warnings[:48],
    )


def export_dxf(svg_xml: str) -> bytes:
    """Export CAM SVG layers (`outer_perimeter`, `inner_pockets`, `centerlines_score`) to ASCII R2010 DXF in mm."""
    root = ET.fromstring(svg_xml)
    vb = (root.attrib.get("viewBox") or "0 0 100 100").split()
    vb_h = float(vb[3]) if len(vb) >= 4 else 100.0

    layer_map = {
        "outer_perimeter": ("OUTER_CUT", 1),
        "outer_profile": ("OUTER_CUT", 1),
        "inner_pockets": ("INNER_POCKET", 5),
        "holes": ("INNER_POCKET", 5),
        "centerlines_score": ("ETCH_SCORE", 3),
        "centerlines": ("ETCH_SCORE", 3),
        "features": ("ETCH_SCORE", 3),
    }

    if _HAS_EZDXF:
        doc = ezdxf.new("R2010")
        doc.units = ezdxf.units.MM
        doc.header["$INSUNITS"] = 4
        msp = doc.modelspace()
        for layer_name, color in {("OUTER_CUT", 1), ("INNER_POCKET", 5), ("ETCH_SCORE", 3)}:
            if layer_name not in doc.layers:
                doc.layers.add(layer_name, color=color)

        for grp in root.findall(f"{{{SVG_NS}}}g"):
            gid = grp.attrib.get("id", "")
            dxf_layer, _ = layer_map.get(gid, ("OUTER_CUT", 7))
            for circ in grp.findall(f"{{{SVG_NS}}}circle"):
                cx = float(circ.attrib["cx"])
                cy = vb_h - float(circ.attrib["cy"])
                r = float(circ.attrib["r"])
                msp.add_circle((cx, cy), radius=r, dxfattribs={"layer": dxf_layer})
            for p_el in grp.findall(f"{{{SVG_NS}}}path"):
                d_str = p_el.attrib.get("d", "")
                segs = _extract_line_segments_from_d(d_str)
                if not segs:
                    continue
                if "Z" in d_str or "z" in d_str:
                    pts = [(segs[0][0], vb_h - segs[0][1])] + [(s[2], vb_h - s[3]) for s in segs[:-1]]
                    if len(pts) >= 2:
                        msp.add_lwpolyline(pts, close=True, dxfattribs={"layer": dxf_layer})
                else:
                    for x1, y1, x2, y2 in segs:
                        msp.add_line((x1, vb_h - y1), (x2, vb_h - y2), dxfattribs={"layer": dxf_layer})

        stream = io.StringIO()
        doc.write(stream)
        return stream.getvalue().encode("ascii", errors="replace")

    # Pure-Python ASCII R2010 DXF fallback
    lines = ["0", "SECTION", "2", "HEADER", "9", "$ACADVER", "1", "AC1024", "9", "$INSUNITS", "70", "4", "0", "ENDSEC"]
    lines += ["0", "SECTION", "2", "ENTITIES"]
    for grp in root.findall(f"{{{SVG_NS}}}g"):
        gid = grp.attrib.get("id", "")
        dxf_layer, _ = layer_map.get(gid, ("OUTER_CUT", 7))
        for circ in grp.findall(f"{{{SVG_NS}}}circle"):
            cx = float(circ.attrib["cx"])
            cy = vb_h - float(circ.attrib["cy"])
            r = float(circ.attrib["r"])
            lines += ["0", "CIRCLE", "8", dxf_layer, "10", f"{cx:.4f}", "20", f"{cy:.4f}", "40", f"{r:.4f}"]
        for p_el in grp.findall(f"{{{SVG_NS}}}path"):
            for x1, y1, x2, y2 in _extract_line_segments_from_d(p_el.attrib.get("d", "")):
                lines += [
                    "0", "LINE", "8", dxf_layer,
                    "10", f"{x1:.4f}", "20", f"{vb_h - y1:.4f}",
                    "11", f"{x2:.4f}", "21", f"{vb_h - y2:.4f}",
                ]
    lines += ["0", "ENDSEC", "0", "EOF", ""]
    return "\n".join(lines).encode("ascii")


def _measure_svg_path_stats(d: str) -> tuple[float, float, float, float, float, float, int, bool] | None:
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", str(d))
    if not tokens:
        return None
    i = 0
    cmd = ""
    cx = cy = 0.0
    min_x = min_y = float("inf")
    max_x = max_y = float("-inf")
    cmd_cnt = 0
    has_beziers = False

    def rec(x: float, y: float) -> None:
        nonlocal min_x, min_y, max_x, max_y
        min_x = min(min_x, x)
        max_x = max(max_x, x)
        min_y = min(min_y, y)
        max_y = max(max_y, y)

    while i < len(tokens):
        t = tokens[i]
        if len(t) == 1 and t.isalpha():
            cmd = t
            i += 1
            if cmd in ("Z", "z"):
                cmd_cnt += 1
            continue
        if cmd == "M":
            cx, cy = float(tokens[i]), float(tokens[i + 1])
            rec(cx, cy)
            cmd_cnt += 1
            i += 2
            cmd = "L"
        elif cmd == "L":
            cx, cy = float(tokens[i]), float(tokens[i + 1])
            rec(cx, cy)
            cmd_cnt += 1
            i += 2
        elif cmd == "H":
            cx = float(tokens[i])
            rec(cx, cy)
            cmd_cnt += 1
            i += 1
        elif cmd == "V":
            cy = float(tokens[i])
            rec(cx, cy)
            cmd_cnt += 1
            i += 1
        elif cmd == "A":
            cx, cy = float(tokens[i + 5]), float(tokens[i + 6])
            rec(cx, cy)
            cmd_cnt += 1
            i += 7
        elif cmd == "C":
            has_beziers = True
            x1, y1, x2, y2 = float(tokens[i]), float(tokens[i + 1]), float(tokens[i + 2]), float(tokens[i + 3])
            cx, cy = float(tokens[i + 4]), float(tokens[i + 5])
            rec(x1, y1)
            rec(x2, y2)
            rec(cx, cy)
            cmd_cnt += 1
            i += 6
        else:
            i += 1
    if not math.isfinite(min_x):
        return None
    return min_x, min_y, max_x, max_y, (min_x + max_x) * 0.5, (min_y + max_y) * 0.5, cmd_cnt, has_beziers


def _transform_svg_path_d(
    d: str,
    map_x: Any,
    map_y: Any,
    scale_rx: float,
    scale_ry: float,
    odd_reflection: bool,
    decimals: int,
) -> str:
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", str(d))
    if not tokens:
        return d
    i = 0
    cmd = ""
    out: list[str] = []
    while i < len(tokens):
        t = tokens[i]
        if len(t) == 1 and t.isalpha():
            cmd = t
            i += 1
            if cmd in ("Z", "z"):
                out.append("Z")
            continue
        if cmd == "M":
            out.append(f"M{_fmt(map_x(float(tokens[i])), decimals)} {_fmt(map_y(float(tokens[i + 1])), decimals)}")
            i += 2
            cmd = "L"
        elif cmd == "L":
            out.append(f"L{_fmt(map_x(float(tokens[i])), decimals)} {_fmt(map_y(float(tokens[i + 1])), decimals)}")
            i += 2
        elif cmd == "H":
            out.append(f"H{_fmt(map_x(float(tokens[i])), decimals)}")
            i += 1
        elif cmd == "V":
            out.append(f"V{_fmt(map_y(float(tokens[i])), decimals)}")
            i += 1
        elif cmd == "A":
            rx = abs(float(tokens[i]) * scale_rx)
            ry = abs(float(tokens[i + 1]) * scale_ry)
            rot = -float(tokens[i + 2]) if odd_reflection else float(tokens[i + 2])
            large = int(float(tokens[i + 3]))
            sweep = int(float(tokens[i + 4]))
            if odd_reflection:
                sweep = 0 if sweep == 1 else 1
            x, y = map_x(float(tokens[i + 5])), map_y(float(tokens[i + 6]))
            out.append(f"A{_fmt(rx, decimals)} {_fmt(ry, decimals)} {_fmt(rot, decimals)} {large} {sweep} {_fmt(x, decimals)} {_fmt(y, decimals)}")
            i += 7
        elif cmd == "C":
            x1, y1 = map_x(float(tokens[i])), map_y(float(tokens[i + 1]))
            x2, y2 = map_x(float(tokens[i + 2])), map_y(float(tokens[i + 3]))
            x, y = map_x(float(tokens[i + 4])), map_y(float(tokens[i + 5]))
            out.append(f"C{_fmt(x1, decimals)} {_fmt(y1, decimals)} {_fmt(x2, decimals)} {_fmt(y2, decimals)} {_fmt(x, decimals)} {_fmt(y, decimals)}")
            i += 6
        else:
            i += 1
    return "".join(out)


def _apply_tile_repeat(
    tile_repeat: TileRepeatConfig | None,
    width_mm: float,
    height_mm: float,
    decimals: int,
    outer_circles: list[CncCircle],
    outer_paths: list[CncPath],
    pocket_circles: list[CncCircle],
    pocket_paths: list[CncPath],
    centerline_paths: list[CncPath],
) -> tuple[list[CncCircle], list[CncPath], list[CncCircle], list[CncPath], list[CncPath], bool]:
    if tile_repeat is None or not tile_repeat.enabled:
        return outer_circles, outer_paths, pocket_circles, pocket_paths, centerline_paths, False
    cols = max(1, min(8, int(tile_repeat.cols)))
    rows = max(1, min(8, int(tile_repeat.rows)))
    if cols == 1 and rows == 1:
        return outer_circles, outer_paths, pocket_circles, pocket_paths, centerline_paths, False

    weld_tol = max(0.005, float(tile_repeat.weld_tolerance_mm))
    kept_outer_circles: list[CncCircle] = []
    kept_outer_paths: list[CncPath] = []
    # Each entry: (kind, bucket, item, min_x, min_y, max_x, max_y, cx, cy, score)
    feats: list[tuple[str, str, Any, float, float, float, float, float, float, float]] = []

    def is_spanning(x0: float, y0: float, x1: float, y1: float) -> bool:
        return (x1 - x0) >= width_mm * 0.72 and (y1 - y0) >= height_mm * 0.72

    for c in outer_circles:
        if is_spanning(c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r):
            kept_outer_circles.append(c)
        else:
            feats.append(("circle", "outer", c, c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r, c.cx, c.cy, 100.0))
    for p in outer_paths:
        st = _measure_svg_path_stats(p.d)
        if st is None:
            continue
        if is_spanning(st[0], st[1], st[2], st[3]):
            kept_outer_paths.append(p)
        else:
            area = (st[2] - st[0]) * (st[3] - st[1])
            feats.append(("path", "outer", p, st[0], st[1], st[2], st[3], st[4], st[5], (area * (2.0 if st[7] else 1.0)) / max(4, st[6])))
    for c in pocket_circles:
        feats.append(("circle", "pocket", c, c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r, c.cx, c.cy, 100.0))
    for p in pocket_paths:
        st = _measure_svg_path_stats(p.d)
        if st is None:
            continue
        area = (st[2] - st[0]) * (st[3] - st[1])
        feats.append(("path", "pocket", p, st[0], st[1], st[2], st[3], st[4], st[5], (area * (2.0 if st[7] else 1.0)) / max(4, st[6])))
    for p in centerline_paths:
        st = _measure_svg_path_stats(p.d)
        if st is None:
            continue
        feats.append(("path", "centerline", p, st[0], st[1], st[2], st[3], st[4], st[5], 50.0 / max(2, st[6])))

    if not feats:
        return outer_circles, outer_paths, pocket_circles, pocket_paths, centerline_paths, False

    dom_min_x = min(f[3] for f in feats)
    dom_min_y = min(f[4] for f in feats)
    dom_max_x = max(f[5] for f in feats)
    dom_max_y = max(f[6] for f in feats)
    frame_boxes: list[tuple[float, float, float, float]] = []
    for c in kept_outer_circles:
        frame_boxes.append((c.cx - c.r, c.cy - c.r, c.cx + c.r, c.cy + c.r))
    for p in kept_outer_paths:
        st = _measure_svg_path_stats(p.d)
        if st is not None:
            frame_boxes.append((st[0], st[1], st[2], st[3]))
    has_frame = bool(frame_boxes)
    dom_w = max(1e-3, dom_max_x - dom_min_x)
    dom_h = max(1e-3, dom_max_y - dom_min_y)
    frame_mid_x = (
        (min(b[0] for b in frame_boxes) + max(b[2] for b in frame_boxes)) * 0.5
        if frame_boxes
        else (dom_min_x + dom_max_x) * 0.5
    )
    frame_mid_y = (
        (min(b[1] for b in frame_boxes) + max(b[3] for b in frame_boxes)) * 0.5
        if frame_boxes
        else (dom_min_y + dom_max_y) * 0.5
    )
    dom_mid_x = frame_mid_x if (has_frame and dom_min_x < frame_mid_x < dom_max_x) else (dom_min_x + dom_max_x) * 0.5
    dom_mid_y = frame_mid_y if (has_frame and dom_min_y < frame_mid_y < dom_max_y) else (dom_min_y + dom_max_y) * 0.5

    quads: dict[str, list[Any]] = {"top_left": [], "top_right": [], "bottom_left": [], "bottom_right": []}
    for f in feats:
        right = f[7] >= dom_mid_x
        bottom = f[8] >= dom_mid_y
        qk = ("bottom_" if bottom else "top_") + ("right" if right else "left")
        quads[qk].append(f)

    pop = [k for k, v in quads.items() if v]
    is_single = len(feats) == 1 or len(pop) <= 1 or (not has_frame and dom_w <= (width_mm / cols) * 1.15 and dom_h <= (height_mm / rows) * 1.15)
    norm_flip_x = norm_flip_y = False

    if is_single:
        selected = feats
        pad_x, pad_y = max(0.5, dom_w * 0.08), max(0.5, dom_h * 0.08)
        src_x0, src_x1 = dom_min_x - pad_x, dom_max_x + pad_x
        src_y0, src_y1 = dom_min_y - pad_y, dom_max_y + pad_y
        if has_frame:
            target_x0 = max(0.0, dom_min_x - pad_x * 0.5)
            target_y0 = max(0.0, dom_min_y - pad_y * 0.5)
            target_w = min(width_mm - target_x0, dom_w + pad_x)
            target_h = min(height_mm - target_y0, dom_h + pad_y)
        else:
            mx, my = width_mm * 0.04, height_mm * 0.04
            target_x0, target_y0, target_w, target_h = mx, my, width_mm - 2.0 * mx, height_mm - 2.0 * my
    else:
        if tile_repeat.source_unit != "auto_cleanest" and quads[tile_repeat.source_unit]:
            chosen = tile_repeat.source_unit
        else:
            counts = sorted(len(quads[k]) for k in pop)
            med = counts[len(counts) // 2]
            chosen = max(pop, key=lambda k: (sum(x[9] for x in quads[k]) / len(quads[k])) - abs(len(quads[k]) - med) * 0.25)
        selected = quads[chosen]
        is_right = chosen in ("top_right", "bottom_right")
        is_bottom = chosen in ("bottom_left", "bottom_right")
        src_x0, src_x1 = (dom_mid_x, dom_max_x) if is_right else (dom_min_x, dom_mid_x)
        src_y0, src_y1 = (dom_mid_y, dom_max_y) if is_bottom else (dom_min_y, dom_mid_y)
        if tile_repeat.mirror_alternate:
            norm_flip_x, norm_flip_y = is_right, is_bottom
        if has_frame:
            hx = max(dom_mid_x - dom_min_x, dom_max_x - dom_mid_x)
            hy = max(dom_mid_y - dom_min_y, dom_max_y - dom_mid_y)
            target_x0, target_y0, target_w, target_h = dom_mid_x - hx, dom_mid_y - hy, hx * 2.0, hy * 2.0
        else:
            target_x0, target_y0, target_w, target_h = dom_min_x, dom_min_y, dom_w, dom_h

    src_w = max(1e-3, src_x1 - src_x0)
    src_h = max(1e-3, src_y1 - src_y0)
    cell_w = target_w / float(cols)
    cell_h = target_h / float(rows)
    scale_rx = cell_w / src_w
    scale_ry = cell_h / src_h

    out_outer_circles = list(kept_outer_circles)
    out_outer_paths = list(kept_outer_paths)
    out_pocket_circles: list[CncCircle] = []
    out_pocket_paths: list[CncPath] = []
    out_centerlines: list[CncPath] = []
    seen_paths: set[tuple[str, str]] = set()
    seen_circles: set[tuple[str, str, str, str]] = set()

    def snap_seam(val: float, c0: float, c1: float) -> float:
        if abs(val - c0) <= weld_tol:
            return c0
        if abs(val - c1) <= weld_tol:
            return c1
        return val

    for row in range(rows):
        cy0 = target_y0 + row * cell_h
        cy1 = cy0 + cell_h
        flip_y = norm_flip_y != (bool(tile_repeat.mirror_alternate) and (row % 2 == 1))
        for col in range(cols):
            cx0 = target_x0 + col * cell_w
            cx1 = cx0 + cell_w
            flip_x = norm_flip_x != (bool(tile_repeat.mirror_alternate) and (col % 2 == 1))
            odd_ref = flip_x != flip_y

            def map_x(xv: float, cx0: float = cx0, cx1: float = cx1, fx: bool = flip_x) -> float:
                u = (xv - src_x0) / src_w
                u_al = (1.0 - u) if fx else u
                return snap_seam(cx0 + u_al * cell_w, cx0, cx1)

            def map_y(yv: float, cy0: float = cy0, cy1: float = cy1, fy: bool = flip_y) -> float:
                v = (yv - src_y0) / src_h
                v_al = (1.0 - v) if fy else v
                return snap_seam(cy0 + v_al * cell_h, cy0, cy1)

            for kind, bucket, item, *_rest in selected:
                if kind == "circle":
                    cx = map_x(item.cx)
                    cy = map_y(item.cy)
                    r = item.r * ((scale_rx + scale_ry) * 0.5)
                    ck = (bucket, _fmt(cx, decimals), _fmt(cy, decimals), _fmt(r, decimals))
                    if ck in seen_circles:
                        continue
                    seen_circles.add(ck)
                    nc = CncCircle(cx=cx, cy=cy, r=r, layer=item.layer, dashed=item.dashed, fill=item.fill, stroke=item.stroke)
                    if bucket == "outer":
                        out_outer_circles.append(nc)
                    else:
                        out_pocket_circles.append(nc)
                else:
                    md = _transform_svg_path_d(item.d, map_x, map_y, scale_rx, scale_ry, odd_ref, decimals)
                    if not md:
                        continue
                    pk = (bucket, md)
                    if pk in seen_paths:
                        continue
                    seen_paths.add(pk)
                    np_obj = CncPath(d=md, layer=item.layer, fill=item.fill, fill_rule=item.fill_rule, stroke=item.stroke, dashed=item.dashed)
                    if bucket == "outer":
                        out_outer_paths.append(np_obj)
                    elif bucket == "pocket":
                        out_pocket_paths.append(np_obj)
                    else:
                        out_centerlines.append(np_obj)

    return out_outer_circles, out_outer_paths, out_pocket_circles, out_pocket_paths, out_centerlines, True


def vectorize_cnc(
    source: ImageSource,
    target_width_mm: float = 100.0,
    mode: EngineMode = "auto",
    kerf_mm: float = 0.2,
    min_bridge_mm: float = 1.0,
    min_hole_mm: float = 0.8,
    symmetry_mode: SymmetryMode = "none",
    angle_snap: bool = True,
    snap_hole_diameters: bool = True,
    polygonal_tolerance_mm: float = 0.05,
    tile_repeat: TileRepeatConfig | None = None,
    auto_grid_snap: bool = True,
    _preprocessed: PreprocessResult | None = None,
    _edt: Any | None = None,
    _generate_dual: bool = True,
) -> CncVectorResult:
    """Run the 3-stage deterministic CNC CAD/CAM & Contour vectorization pipeline."""
    if target_width_mm <= 0:
        raise ValueError("target_width_mm must be > 0.")

    preprocessed = _preprocessed if _preprocessed is not None else preprocess_for_cnc(source)
    edt = _edt if _edt is not None else distance_transform_edt(preprocessed.binary_mask > 0)
    distinct_colors = _count_distinct_foreground_colors(preprocessed.rgb) if mode == "auto" else 1
    resolved_mode: ResolvedMode = (
        detect_engine_mode(preprocessed.binary_mask, edt, distinct_colors, preprocessed.ink_field, preprocessed.iso_level)
        if mode == "auto"
        else mode
    )

    scale_mm = float(target_width_mm) / float(preprocessed.width)
    height_mm = float(preprocessed.height) * scale_mm
    line_art_info = classify_line_art_vs_fill(
        preprocessed.binary_mask,
        edt,
        scale_mm=scale_mm,
        resolved_mode=resolved_mode,
        is_multi_color=(resolved_mode == "contour_logo" or distinct_colors >= 3),
    )

    outer_circles: list[CncCircle] = []
    outer_paths: list[CncPath] = []
    pocket_circles: list[CncCircle] = []
    pocket_paths: list[CncPath] = []
    centerline_paths: list[CncPath] = []
    arc_count = bezier_count = line_count = deduped_segments = embedded_hole_count = 0
    auto_grid_detected: dict[str, Any] | None = None
    palette_colors: list[str] = []
    hollow_text_detected = False

    if resolved_mode == "contour_logo":
        outer_circles, outer_paths, bezier_count, arc_count, line_count, embedded_hole_count, palette_colors = _vectorize_contour_logo_mode(
            preprocessed, scale_mm, max_colors=6, decimals=2
        )
    elif resolved_mode == "organic_curve":
        outer_circles, outer_paths, pocket_circles, pocket_paths, bezier_count, line_count = _vectorize_organic_curve_mode(
            preprocessed, scale_mm, angle_snap, snap_hole_diameters
        )
    elif resolved_mode == "polygonal_fretwork":
        outer_circles, outer_paths, pocket_circles, pocket_paths, arc_count, line_count, auto_grid_detected, hollow_text_detected = _vectorize_polygonal_fretwork_mode(
            preprocessed, scale_mm, polygonal_tolerance_mm, angle_snap, snap_hole_diameters, auto_grid_snap=auto_grid_snap
        )
    else:
        pre_loops = _extract_ordered_containment_loops_tree(preprocessed)
        hollow_info = detect_hollow_outlined_strokes(pre_loops, scale_mm)
        hollow_text_detected = bool(hollow_info["is_hollow_outlined"])

        eps_closed = max(1.4, 0.9 * preprocessed.upscale_factor)
        eps_open = max(1.2, 0.8 * preprocessed.upscale_factor)
        pending_cad: list[tuple[str, list[Point], bool, LayerName, bool]] = []
        closed_loops: list[tuple[list[Point], float]] = []
        open_chains: list[list[Point]] = []
        collapsed_dashes: list[list[Point]] = []

        if hollow_text_detected:
            suppressed_set: set[int] = hollow_info["suppressed_indices"]
            collapsed_midlines: dict[int, list[Point]] = hollow_info["collapsed_midlines"]
            max_outer_mm2 = max((item[1] for item in pre_loops if item[2]), default=0.0) * scale_mm * scale_mm
            has_larger_outer = max_outer_mm2 >= 25.0

            for idx, (pts, area, is_outer, _parent_idx) in enumerate(pre_loops):
                if idx in suppressed_set:
                    continue
                working_pts = collapsed_midlines.get(idx, pts)
                working_area = _polygon_area(working_pts) if idx in collapsed_midlines else area
                if is_micro_feature_loop(working_pts, working_area, scale_mm, is_outer, has_larger_outer):
                    continue
                target_layer: LayerName = "outer_perimeter" if is_outer else "inner_pockets"
                winding: Literal["ccw", "cw"] = "ccw" if is_outer else "cw"
                loop_eps = simplify_small_glyph_eps(working_pts, working_area, scale_mm, eps_closed)

                smooth_poly = _approx_poly_dp(working_pts, closed=True, epsilon=max(0.75, 0.45 * preprocessed.upscale_factor))
                s_area, s_perim = _polygon_area(smooth_poly), _perimeter(smooth_poly, closed=True)
                circ = (4.0 * math.pi * s_area) / (s_perim * s_perim) if s_perim > 0 else 0.0
                if circ > 0.90:
                    fit = fit_circle_taubin(working_pts)
                    if fit is not None and fit[3] <= max(2.2, fit[2] * 0.05):
                        r_mm = fit[2] * scale_mm
                        if snap_hole_diameters and not is_outer:
                            r_mm = snap_metric_hole_diameter(r_mm, 0.15)
                        circle = CncCircle(cx=fit[0] * scale_mm, cy=fit[1] * scale_mm, r=r_mm, layer=target_layer)
                        if is_outer:
                            outer_circles.append(circle)
                        else:
                            pocket_circles.append(circle)
                        continue

                d_str, arcs, b_cnt, l_cnt, poly_pts = _build_path_with_arcs(
                    working_pts,
                    closed=True,
                    scale_mm=scale_mm,
                    epsilon_px=loop_eps,
                    upscale_factor=preprocessed.upscale_factor,
                    angle_snap=angle_snap,
                    desired_winding=winding,
                    allow_beziers=False,
                )
                if poly_pts is not None and len(poly_pts) >= 3:
                    pending_cad.append(("closed", poly_pts, is_outer, target_layer, False))
                else:
                    arc_count += arcs
                    bezier_count += b_cnt
                    line_count += l_cnt
                    if d_str:
                        path_obj = CncPath(d=d_str, layer=target_layer)
                        if is_outer:
                            outer_paths.append(path_obj)
                        else:
                            pocket_paths.append(path_obj)
        else:
            skel = _extract_edt_ridge_skeleton(preprocessed.binary_mask, edt)
            raw_chains = _extract_skeleton_chains(skel)
            min_spur_px = min(12.0 * preprocessed.upscale_factor, 1.5 / max(1e-5, scale_mm))
            chains = _prune_skeleton_spurs(raw_chains, min_spur_px)

            min_len_px = max(6.0, 4.0 * preprocessed.upscale_factor)
            for pts, is_closed in chains:
                if _perimeter(pts, closed=is_closed) < min_len_px:
                    continue
                if is_closed:
                    closed_loops.append((pts, _polygon_area(pts)))
                else:
                    open_chains.append(pts)

            closed_loops, collapsed_dashes = collapse_thin_dash_loops(closed_loops, scale_mm)
            open_chains = merge_parallel_stroke_paths(
                open_chains,
                line_art_info["estimated_stroke_width_px"],
                closed=False,
            )

            closed_loops.sort(key=lambda item: item[1], reverse=True)
            loop_depths = [
                sum(1 for j in range(i) if _point_in_polygon(closed_loops[i][0][0], closed_loops[j][0]))
                for i in range(len(closed_loops))
            ]
            max_cad_outer_mm2 = (
                max((closed_loops[i][1] for i in range(len(closed_loops)) if loop_depths[i] == 0), default=0.0)
                * scale_mm
                * scale_mm
            )
            has_larger_cad_outer = max_cad_outer_mm2 >= 25.0

            for idx, (pts, area) in enumerate(closed_loops):
                is_outer = loop_depths[idx] == 0
                if is_micro_feature_loop(pts, area, scale_mm, is_outer, has_larger_cad_outer):
                    continue
                target_layer: LayerName = "outer_perimeter" if is_outer else "inner_pockets"
                winding: Literal["ccw", "cw"] = "ccw" if is_outer else "cw"
                loop_eps = simplify_small_glyph_eps(pts, area, scale_mm, eps_closed)

                smooth_poly = _approx_poly_dp(pts, closed=True, epsilon=max(0.75, 0.45 * preprocessed.upscale_factor))
                s_area, s_perim = _polygon_area(smooth_poly), _perimeter(smooth_poly, closed=True)
                circ = (4.0 * math.pi * s_area) / (s_perim * s_perim) if s_perim > 0 else 0.0
                if circ > 0.90:
                    fit = fit_circle_taubin(pts)
                    if fit is not None and fit[3] <= max(2.2, fit[2] * 0.05):
                        r_mm = fit[2] * scale_mm
                        if snap_hole_diameters and not is_outer:
                            r_mm = snap_metric_hole_diameter(r_mm, 0.15)
                        circle = CncCircle(cx=fit[0] * scale_mm, cy=fit[1] * scale_mm, r=r_mm, layer=target_layer)
                        if is_outer:
                            outer_circles.append(circle)
                        else:
                            pocket_circles.append(circle)
                        continue

                d_str, arcs, b_cnt, l_cnt, poly_pts = _build_path_with_arcs(
                    pts,
                    closed=True,
                    scale_mm=scale_mm,
                    epsilon_px=loop_eps,
                    upscale_factor=preprocessed.upscale_factor,
                    angle_snap=angle_snap,
                    desired_winding=winding,
                    allow_beziers=False,
                )
                if poly_pts is not None and len(poly_pts) >= 3:
                    pending_cad.append(("closed", poly_pts, is_outer, target_layer, False))
                else:
                    arc_count += arcs
                    bezier_count += b_cnt
                    line_count += l_cnt
                    if d_str:
                        path_obj = CncPath(d=d_str, layer=target_layer)
                        if is_outer:
                            outer_paths.append(path_obj)
                        else:
                            pocket_paths.append(path_obj)

        dashed_flags = _classify_dashed_hidden_chains(open_chains, scale_mm)
        raw_centerlines: list[CncPath] = []
        for pts, is_dashed in zip(open_chains, dashed_flags):
            d_str, arcs, b_cnt, l_cnt, poly_pts = _build_path_with_arcs(
                pts,
                closed=False,
                scale_mm=scale_mm,
                epsilon_px=eps_open,
                upscale_factor=preprocessed.upscale_factor,
                angle_snap=angle_snap,
                allow_beziers=False,
            )
            if poly_pts is not None and len(poly_pts) >= 2:
                pending_cad.append(("open", poly_pts, False, "centerlines_score", is_dashed))
            else:
                arc_count += arcs
                bezier_count += b_cnt
                line_count += l_cnt
                if d_str:
                    raw_centerlines.append(CncPath(d=d_str, layer="centerlines_score", dashed=is_dashed))

        if pending_cad:
            max_micro_len_px = max(
                0.35 / max(1e-5, scale_mm),
                min(0.85 / max(1e-5, scale_mm), 5.2 * preprocessed.upscale_factor),
            )
            min_neighbor_len_px = max(6.0 * preprocessed.upscale_factor, 1.5 / max(1e-5, scale_mm))
            aligned = _align_global_collinear_polygons(
                [(pts, kind == "closed") for kind, pts, _io, _lyr, _d in pending_cad],
                scale_mm=scale_mm,
                angle_snap=angle_snap,
                min_edge_len_px=max(4.0, 2.0 * preprocessed.upscale_factor),
            )
            for (kind, _pts, is_outer, lyr, is_dashed), aligned_pts in zip(pending_cad, aligned):
                welded_pts = _weld_corner_vertices(
                    aligned_pts,
                    closed=(kind == "closed"),
                    max_micro_len_px=max_micro_len_px,
                    min_neighbor_len_px=min_neighbor_len_px,
                )
                welded_pts = snap_sharp_apex_intersections(
                    welded_pts,
                    closed=(kind == "closed"),
                    scale_mm=scale_mm,
                    upscale_factor=preprocessed.upscale_factor,
                )
                d_str, l_cnt = _polygon_to_path_d(welded_pts, scale_mm, closed=(kind == "closed"), decimals=3)
                line_count += l_cnt
                if d_str:
                    if kind == "closed":
                        p_obj = CncPath(d=d_str, layer=lyr)
                        if is_outer:
                            outer_paths.append(p_obj)
                        else:
                            pocket_paths.append(p_obj)
                    else:
                        raw_centerlines.append(CncPath(d=d_str, layer=lyr, dashed=is_dashed))

        for dash_pts in collapsed_dashes:
            d_str, l_cnt = _polygon_to_path_d(dash_pts, scale_mm, closed=False, decimals=3)
            if d_str:
                line_count += l_cnt
                raw_centerlines.append(CncPath(d=d_str, layer="centerlines_score", dashed=True))

        centerline_paths, deduped_segments = _deduplicate_centerline_paths(
            [*outer_paths, *pocket_paths], raw_centerlines, tol_mm=0.02
        )

    decimals = 2 if resolved_mode == "contour_logo" else 3
    tile_repeat_applied = False
    if tile_repeat is not None and tile_repeat.enabled and resolved_mode != "contour_logo":
        outer_circles, outer_paths, pocket_circles, pocket_paths, centerline_paths, tile_repeat_applied = _apply_tile_repeat(
            tile_repeat,
            float(_fmt(target_width_mm, decimals)),
            float(_fmt(height_mm, decimals)),
            decimals,
            outer_circles,
            outer_paths,
            pocket_circles,
            pocket_paths,
            centerline_paths,
        )
        if tile_repeat_applied:
            all_p = [*outer_paths, *pocket_paths, *centerline_paths]
            line_count = sum(len(re.findall(r"[LHVZ]", p.d)) for p in all_p)
            arc_count = sum(p.d.count("A") for p in all_p)
            bezier_count = sum(p.d.count("C") for p in all_p)

    validation = validate_cam_manufacturability(
        outer_circles, outer_paths, pocket_circles, pocket_paths,
        kerf_mm=kerf_mm, min_bridge_mm=min_bridge_mm, min_hole_mm=min_hole_mm,
    )

    w_str = _fmt(target_width_mm, decimals)
    h_str = _fmt(height_mm, decimals)
    root = ET.Element(
        f"{{{SVG_NS}}}svg",
        {"viewBox": f"0 0 {w_str} {h_str}", "width": f"{w_str}mm", "height": f"{h_str}mm"},
    )
    is_contour_filled = (
        (len(outer_paths) + len(outer_circles) > 0)
        and all(p.fill is not None and p.fill != "none" for p in outer_paths)
        and all(c.fill is not None and c.fill != "none" for c in outer_circles)
    )

    def append_layer(layer_id: LayerName, circles: list[CncCircle], paths: list[CncPath], filled: bool = False) -> int:
        if filled:
            first_fill = (paths[0].fill if paths else (circles[0].fill if circles else "#000000")) or "#000000"
            single_fill = (
                (len(paths) + len(circles) > 0)
                and all(p.fill == first_fill for p in paths)
                and all(c.fill == first_fill for c in circles)
            )
            attrs = (
                {"id": layer_id, "fill-rule": "evenodd", "fill": first_fill, "stroke": "none"}
                if single_fill
                else {"id": layer_id, "fill-rule": "evenodd", "stroke": "none"}
            )
        else:
            attrs = {
                "id": layer_id,
                "fill": "none",
                "stroke": _LAYER_COLORS.get(layer_id, "#000000"),
                "stroke-width": "0.1",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
            }
        group = ET.SubElement(root, f"{{{SVG_NS}}}g", attrs)
        for c in circles:
            if c.fill is not None and c.fill != "none":
                c_attrs = {
                    "cx": _fmt(c.cx, decimals),
                    "cy": _fmt(c.cy, decimals),
                    "r": _fmt(c.r, decimals),
                    "fill": c.fill,
                    "stroke": c.stroke or "none",
                }
            else:
                c_attrs = {"cx": _fmt(c.cx, decimals), "cy": _fmt(c.cy, decimals), "r": _fmt(c.r, decimals)}
                if c.dashed:
                    c_attrs["stroke-dasharray"] = "2.5 1.5"
            ET.SubElement(group, f"{{{SVG_NS}}}circle", c_attrs)
        for p in paths:
            if p.fill is not None and p.fill != "none":
                p_attrs: dict[str, str] = {}
                if p.fill_rule:
                    p_attrs["fill-rule"] = p.fill_rule
                p_attrs["fill"] = p.fill
                p_attrs["stroke"] = p.stroke or "none"
                p_attrs["d"] = p.d
                ET.SubElement(group, f"{{{SVG_NS}}}path", p_attrs)
            else:
                p_attrs = {"d": p.d}
                if p.dashed:
                    p_attrs["stroke-dasharray"] = "2.5 1.5"
                ET.SubElement(group, f"{{{SVG_NS}}}path", p_attrs)
        return len(circles) + len(paths)

    outer_count = append_layer("outer_perimeter", outer_circles, outer_paths, filled=is_contour_filled)
    hole_svg_count = append_layer("inner_pockets", pocket_circles, pocket_paths)
    hole_count = embedded_hole_count if resolved_mode == "contour_logo" else hole_svg_count
    feature_count = append_layer("centerlines_score", [], centerline_paths)

    ET.indent(root, space="  ")
    svg_xml = f'<?xml version="1.0" encoding="UTF-8"?>\n{ET.tostring(root, encoding="unicode")}\n'

    centerline_svg: str | None = None
    contour_svg: str | None = None
    dual_view_payload: dict[str, Any] | None = None
    if _generate_dual and line_art_info["is_line_art"] and resolved_mode != "contour_logo":
        if resolved_mode == "cad_centerline":
            centerline_svg = svg_xml
            alt_mode: ResolvedMode = (
                "organic_curve"
                if _has_organic_curvature_dominance(preprocessed.binary_mask, preprocessed.ink_field, preprocessed.iso_level)
                else "polygonal_fretwork"
            )
            contour_res = vectorize_cnc(
                source=source,
                target_width_mm=target_width_mm,
                mode=alt_mode,
                kerf_mm=kerf_mm,
                min_bridge_mm=min_bridge_mm,
                min_hole_mm=min_hole_mm,
                symmetry_mode=symmetry_mode,
                angle_snap=angle_snap,
                snap_hole_diameters=snap_hole_diameters,
                polygonal_tolerance_mm=polygonal_tolerance_mm,
                tile_repeat=tile_repeat,
                auto_grid_snap=auto_grid_snap,
                _preprocessed=preprocessed,
                _edt=edt,
                _generate_dual=False,
            )
            contour_svg = contour_res.svg
        else:
            contour_svg = svg_xml
            cl_res = vectorize_cnc(
                source=source,
                target_width_mm=target_width_mm,
                mode="cad_centerline",
                kerf_mm=kerf_mm,
                min_bridge_mm=min_bridge_mm,
                min_hole_mm=min_hole_mm,
                symmetry_mode=symmetry_mode,
                angle_snap=angle_snap,
                snap_hole_diameters=snap_hole_diameters,
                polygonal_tolerance_mm=polygonal_tolerance_mm,
                tile_repeat=tile_repeat,
                auto_grid_snap=auto_grid_snap,
                _preprocessed=preprocessed,
                _edt=edt,
                _generate_dual=False,
            )
            centerline_svg = cl_res.svg
        dual_view_payload = {
            "available": True,
            "default_view": "centerline" if resolved_mode == "cad_centerline" else "contour",
            "centerline_svg": centerline_svg,
            "contour_svg": contour_svg,
        }

    return CncVectorResult(
        svg=svg_xml,
        width_mm=float(w_str),
        height_mm=float(h_str),
        pixel_width=preprocessed.width,
        pixel_height=preprocessed.height,
        original_width=preprocessed.original_width,
        original_height=preprocessed.original_height,
        upscale_factor=preprocessed.upscale_factor,
        requested_mode=mode,
        resolved_mode=resolved_mode,
        outer_count=outer_count,
        hole_count=hole_count,
        feature_count=feature_count,
        line_count=line_count,
        circle_count=len(outer_circles) + len(pocket_circles),
        arc_count=arc_count,
        bezier_count=bezier_count,
        deduped_segments=deduped_segments,
        symmetry_mode=symmetry_mode,
        validation=validation,
        preprocessed=preprocessed,
        tile_repeat_applied=tile_repeat_applied,
        auto_grid_detected=auto_grid_detected,
        palette_colors=palette_colors,
        is_line_art=bool(line_art_info["is_line_art"]),
        hollow_text_detected=hollow_text_detected,
        perimeter_area_ratio=float(line_art_info["perimeter_area_ratio"]),
        estimated_stroke_width_mm=float(line_art_info["estimated_stroke_width_mm"]),
        centerline_svg=centerline_svg,
        contour_svg=contour_svg,
        dual_view=dual_view_payload,
    )
