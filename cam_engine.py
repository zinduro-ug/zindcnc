"""Deterministic 2D Sheet CAM Toolpath Engine, Pre-Flight Validator, G-Code & Industrial DXF Generator."""

from __future__ import annotations

import math
import re
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from typing import Any, Literal

try:
    from shapely.geometry import Polygon as ShapelyPolygon

    _HAS_SHAPELY = True
except ImportError:  # pragma: no cover
    _HAS_SHAPELY = False

from presets.sheet_materials import (
    CamPresetConfig,
    LeadInType,
    PostProcessorId,
    resolve_cam_preset,
)
from vector_document import (
    CircleEntity,
    CircularArcEntity,
    CircularArcSegment,
    CompoundPathEntity,
    ContourEntity,
    ContourSegment,
    CubicBezierEntity,
    CubicBezierSegment,
    EllipseEntity,
    GlyphEntity,
    LineEntity,
    LineSegment,
    QuadraticBezierEntity,
    QuadraticBezierSegment,
    VectorDocument,
    get_circular_arc_sweep_rad,
    import_svg_to_vector_document,
    resolve_world_primitives,
    sample_contour_to_points,
    sample_cubic_bezier_points,
    sample_quadratic_bezier_points,
)

SVG_NS = "http://www.w3.org/2000/svg"
Point = tuple[float, float]
PassKind = Literal["centerlines_score", "inner_pockets", "outer_perimeter"]


@dataclass
class ParsedShape:
    id: str
    layer: PassKind
    is_closed: bool
    is_circle: bool
    pts: list[Point]
    nominal_segments: list[ContourSegment] | None = None
    cx: float = 0.0
    cy: float = 0.0
    r: float = 0.0
    nesting_depth: int = 0
    area_mm2: float = 0.0


@dataclass
class ToolpathSegment:
    kind: Literal["rapid", "lead_in", "cut", "arc", "overcut", "lead_out"]
    x1: float
    y1: float
    x2: float
    y2: float
    cx: float | None = None
    cy: float | None = None
    cw: bool | None = None  # True = G2 (CW in Y-up CAD / CCW in SVG), False = G3
    length_mm: float = 0.0


@dataclass
class CamOperation:
    seq: int
    id: str
    layer: PassKind
    operation_type: Literal["score", "cut_inner", "cut_outer"]
    is_circle: bool
    is_closed: bool
    nominal_pts: list[Point]
    kerf_pts: list[Point]
    nominal_circle: tuple[float, float, float] | None
    kerf_circle: tuple[float, float, float] | None
    pierce_pt: Point
    entry_pt: Point
    exit_pt: Point
    lead_in_segments: list[ToolpathSegment]
    cut_segments: list[ToolpathSegment]
    lead_out_segments: list[ToolpathSegment]
    rapid_from_prev: ToolpathSegment | None
    cut_length_mm: float
    rapid_length_mm: float
    tabs_applied: int = 0


@dataclass
class CamCheckItem:
    id: str
    category: Literal[
        "open_contour",
        "self_intersection",
        "duplicate_segment",
        "kerf_fit",
        "min_hole",
        "thin_bridge",
        "sheet_bounds",
    ]
    severity: Literal["pass", "warning", "error"]
    title: str
    detail: str
    x_mm: float | None = None
    y_mm: float | None = None


@dataclass
class CamPlanResult:
    width_mm: float
    height_mm: float
    preset: dict[str, Any]
    post_processor: PostProcessorId
    kerf_mm: float
    feed_rate_mm_min: float
    score_feed_rate_mm_min: float
    rapid_rate_mm_min: float
    pierce_delay_s: float
    lead_in_type: LeadInType
    lead_in_length_mm: float
    tabs_enabled: bool
    tab_width_mm: float
    sheet_width_mm: float
    sheet_height_mm: float
    operations: list[CamOperation]
    checks: list[CamCheckItem]
    status: Literal["ready", "warning", "blocked"]
    status_label: str
    total_cut_length_mm: float
    total_rapid_length_mm: float
    pierce_count: int
    estimated_time_s: float
    gcode: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "width_mm": self.width_mm,
            "height_mm": self.height_mm,
            "preset": self.preset,
            "post_processor": self.post_processor,
            "kerf_mm": self.kerf_mm,
            "feed_rate_mm_min": self.feed_rate_mm_min,
            "score_feed_rate_mm_min": self.score_feed_rate_mm_min,
            "rapid_rate_mm_min": self.rapid_rate_mm_min,
            "pierce_delay_s": self.pierce_delay_s,
            "lead_in_type": self.lead_in_type,
            "lead_in_length_mm": self.lead_in_length_mm,
            "tabs_enabled": self.tabs_enabled,
            "tab_width_mm": self.tab_width_mm,
            "sheet_width_mm": self.sheet_width_mm,
            "sheet_height_mm": self.sheet_height_mm,
            "operations": [asdict(op) for op in self.operations],
            "checks": [asdict(c) for c in self.checks],
            "status": self.status,
            "status_label": self.status_label,
            "total_cut_length_mm": round(self.total_cut_length_mm, 2),
            "total_rapid_length_mm": round(self.total_rapid_length_mm, 2),
            "pierce_count": self.pierce_count,
            "estimated_time_s": round(self.estimated_time_s, 1),
            "gcode": self.gcode,
        }


def _signed_area(pts: list[Point]) -> float:
    if len(pts) < 3:
        return 0.0
    s = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % n]
        s += x1 * y2 - x2 * y1
    return 0.5 * s


def _poly_area(pts: list[Point]) -> float:
    return abs(_signed_area(pts))


def _point_in_polygon(pt: Point, poly: list[Point]) -> bool:
    if len(poly) < 3:
        return False
    x, y = pt
    inside = False
    n = len(poly)
    for i in range(n):
        x1, y1 = poly[i]
        x2, y2 = poly[(i + 1) % n]
        if (y1 > y) != (y2 > y):
            x_inter = (x2 - x1) * (y - y1) / ((y2 - y1) if abs(y2 - y1) > 1e-12 else 1e-12) + x1
            if x < x_inter:
                inside = not inside
    return inside


def _dedupe_consecutive(pts: list[Point], tol: float = 1e-4) -> list[Point]:
    out: list[Point] = []
    for p in pts:
        if not out or math.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) > tol:
            out.append(p)
    if len(out) > 1 and math.hypot(out[0][0] - out[-1][0], out[0][1] - out[-1][1]) <= tol:
        out.pop()
    return out


def _sample_svg_arc(
    x1: float,
    y1: float,
    rx_in: float,
    ry_in: float,
    phi_deg: float,
    large_arc: int,
    sweep: int,
    x2: float,
    y2: float,
    steps: int = 16,
) -> list[Point]:
    if math.hypot(x2 - x1, y2 - y1) < 1e-6:
        return [(x2, y2)]
    rx = abs(rx_in)
    ry = abs(ry_in)
    if rx < 1e-6 or ry < 1e-6:
        return [(x2, y2)]

    phi = math.radians(phi_deg)
    c_phi, s_phi = math.cos(phi), math.sin(phi)
    dx2 = (x1 - x2) * 0.5
    dy2 = (y1 - y2) * 0.5
    x1p = c_phi * dx2 + s_phi * dy2
    y1p = -s_phi * dx2 + c_phi * dy2

    lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry)
    if lam > 1.0:
        s = math.sqrt(lam)
        rx *= s
        ry *= s

    num = max(0.0, rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p)
    den = rx * rx * y1p * y1p + ry * ry * x1p * x1p
    coef = math.sqrt(num / den) if den > 1e-12 else 0.0
    if large_arc == sweep:
        coef = -coef

    cxp = coef * ((rx * y1p) / ry)
    cyp = coef * (-(ry * x1p) / rx)
    cx = c_phi * cxp - s_phi * cyp + (x1 + x2) * 0.5
    cy = s_phi * cxp + c_phi * cyp + (y1 + y2) * 0.5

    def _ang(ux: float, uy: float, vx: float, vy: float) -> float:
        dot = ux * vx + uy * vy
        mag = math.hypot(ux, uy) * math.hypot(vx, vy)
        c = max(-1.0, min(1.0, dot / max(1e-12, mag)))
        a = math.acos(c)
        return -a if (ux * vy - uy * vx) < 0 else a

    ux, uy = (x1p - cxp) / rx, (y1p - cyp) / ry
    vx, vy = (-x1p - cxp) / rx, (-y1p - cyp) / ry
    theta1 = _ang(1.0, 0.0, ux, uy)
    dtheta = _ang(ux, uy, vx, vy)
    if sweep == 0 and dtheta > 0:
        dtheta -= 2.0 * math.pi
    elif sweep == 1 and dtheta < 0:
        dtheta += 2.0 * math.pi

    pts: list[Point] = []
    for k in range(1, steps + 1):
        t = theta1 + dtheta * (k / float(steps))
        px = cx + c_phi * (rx * math.cos(t)) - s_phi * (ry * math.sin(t))
        py = cy + s_phi * (rx * math.cos(t)) + c_phi * (ry * math.sin(t))
        pts.append((px, py))
    return pts


def _parse_path_subpaths(d: str) -> list[tuple[list[Point], bool]]:
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", str(d))
    if not tokens:
        return []
    out: list[tuple[list[Point], bool]] = []
    cur: list[Point] = []
    i = 0
    cmd = ""
    cx = cy = sx = sy = 0.0

    def _flush(closed: bool) -> None:
        nonlocal cur
        pts = _dedupe_consecutive(cur)
        if (closed and len(pts) >= 3) or (not closed and len(pts) >= 2):
            out.append((pts, closed))
        cur = []

    while i < len(tokens):
        tok = tokens[i]
        if len(tok) == 1 and tok.isalpha():
            cmd = tok
            i += 1
            if cmd in ("Z", "z"):
                cx, cy = sx, sy
                _flush(True)
            continue

        if cmd in ("M", "m"):
            if cur:
                _flush(False)
            nx, ny = float(tokens[i]), float(tokens[i + 1])
            i += 2
            if cmd == "m":
                nx += cx
                ny += cy
            cx = sx = nx
            cy = sy = ny
            cur.append((cx, cy))
            cmd = "L" if cmd == "M" else "l"
        elif cmd in ("L", "l"):
            nx, ny = float(tokens[i]), float(tokens[i + 1])
            i += 2
            if cmd == "l":
                nx += cx
                ny += cy
            cx, cy = nx, ny
            cur.append((cx, cy))
        elif cmd in ("H", "h"):
            nx = float(tokens[i])
            i += 1
            if cmd == "h":
                nx += cx
            cx = nx
            cur.append((cx, cy))
        elif cmd in ("V", "v"):
            ny = float(tokens[i])
            i += 1
            if cmd == "v":
                ny += cy
            cy = ny
            cur.append((cx, cy))
        elif cmd in ("A", "a"):
            rx, ry, rot = float(tokens[i]), float(tokens[i + 1]), float(tokens[i + 2])
            large, sweep = int(float(tokens[i + 3])), int(float(tokens[i + 4]))
            nx, ny = float(tokens[i + 5]), float(tokens[i + 6])
            i += 7
            if cmd == "a":
                nx += cx
                ny += cy
            cur.extend(_sample_svg_arc(cx, cy, rx, ry, rot, large, sweep, nx, ny, steps=14))
            cx, cy = nx, ny
        elif cmd in ("C", "c"):
            x1, y1 = float(tokens[i]), float(tokens[i + 1])
            x2, y2 = float(tokens[i + 2]), float(tokens[i + 3])
            nx, ny = float(tokens[i + 4]), float(tokens[i + 5])
            i += 6
            if cmd == "c":
                x1 += cx
                y1 += cy
                x2 += cx
                y2 += cy
                nx += cx
                ny += cy
            for k in range(1, 13):
                u = k / 12.0
                m = 1.0 - u
                px = (m ** 3) * cx + 3 * (m ** 2) * u * x1 + 3 * m * (u ** 2) * x2 + (u ** 3) * nx
                py = (m ** 3) * cy + 3 * (m ** 2) * u * y1 + 3 * m * (u ** 2) * y2 + (u ** 3) * ny
                cur.append((px, py))
            cx, cy = nx, ny
        else:
            i += 1

    if cur:
        closed_implicit = len(cur) >= 3 and math.hypot(cur[0][0] - cur[-1][0], cur[0][1] - cur[-1][1]) < 0.05
        _flush(closed_implicit)
    return out


def _map_group_layer(gid: str) -> PassKind:
    if gid in ("outer_perimeter", "outer_profile"):
        return "outer_perimeter"
    if gid in ("inner_pockets", "holes"):
        return "inner_pockets"
    return "centerlines_score"


def _circle_to_poly(cx: float, cy: float, r: float, segments: int = 36) -> list[Point]:
    return [
        (cx + r * math.cos(2.0 * math.pi * k / segments), cy + r * math.sin(2.0 * math.pi * k / segments))
        for k in range(segments)
    ]


def _offset_polygon_mm(pts: list[Point], delta_mm: float) -> list[Point] | None:
    """Offset a closed polygon outward (+delta_mm) or inward (-delta_mm) cleanly."""
    clean = _dedupe_consecutive(pts)
    if len(clean) < 3 or abs(delta_mm) < 1e-6:
        return clean

    if _HAS_SHAPELY:
        try:
            poly = ShapelyPolygon(clean)
            if not poly.is_valid:
                poly = poly.buffer(0)
            buffered = poly.buffer(delta_mm, join_style=2, mitre_limit=2.5)
            if buffered.is_empty:
                return None
            if buffered.geom_type == "MultiPolygon":
                buffered = max(buffered.geoms, key=lambda g: g.area)
            coords = list(buffered.exterior.coords)[:-1]
            if len(coords) < 3:
                return None
            return [(float(x), float(y)) for x, y in coords]
        except Exception:
            pass

    # Pure-Python outward/inward normal miter offset verified by point-in-polygon probe
    n = len(clean)
    s_area = _signed_area(clean)
    # In screen coordinates: test edge 0 normal orientation against polygon interior
    p0, p1 = clean[0], clean[1]
    ex, ey = p1[0] - p0[0], p1[1] - p0[1]
    elen = math.hypot(ex, ey) or 1.0
    # Left normal (-ey/elen, ex/elen)
    nx0, ny0 = -ey / elen, ex / elen
    probe = ((p0[0] + p1[0]) * 0.5 + nx0 * 1e-3, (p0[1] + p1[1]) * 0.5 + ny0 * 1e-3)
    left_is_inside = _point_in_polygon(probe, clean)
    if abs(s_area) < 1e-9:
        return None
    # If delta > 0 (outward), we want outward normal; if delta < 0 (inward), inward normal
    inward_sign = 1.0 if left_is_inside else -1.0
    desired_sign = (-inward_sign) if delta_mm > 0 else inward_sign
    mag = abs(delta_mm)

    edge_normals: list[tuple[float, float]] = []
    for i in range(n):
        a = clean[i]
        b = clean[(i + 1) % n]
        dx, dy = b[0] - a[0], b[1] - a[1]
        l = math.hypot(dx, dy) or 1.0
        edge_normals.append(((-dy / l) * desired_sign, (dx / l) * desired_sign))

    offset_pts: list[Point] = []
    miter_limit = 2.5
    for i in range(n):
        n1 = edge_normals[(i - 1) % n]
        n2 = edge_normals[i]
        bx = n1[0] + n2[0]
        by = n1[1] + n2[1]
        blen = math.hypot(bx, by)
        if blen < 1e-5:
            offset_pts.append((clean[i][0] + n2[0] * mag, clean[i][1] + n2[1] * mag))
            continue
        bx /= blen
        by /= blen
        denom = max(0.25, n1[0] * bx + n1[1] * by)
        scale = min(miter_limit, 1.0 / denom) * mag
        offset_pts.append((clean[i][0] + bx * scale, clean[i][1] + by * scale))

    # Guard against inward offset collapse (if orientation inverted or area collapsed)
    new_area = _poly_area(offset_pts)
    old_area = abs(s_area)
    if delta_mm < 0 and (new_area < 1e-4 or new_area >= old_area * 1.02):
        return None
    return _dedupe_consecutive(offset_pts)


def _segments_intersect(a1: Point, a2: Point, b1: Point, b2: Point) -> bool:
    def _ccw(p1: Point, p2: Point, p3: Point) -> float:
        return (p2[0] - p1[0]) * (p3[1] - p1[1]) - (p2[1] - p1[1]) * (p3[0] - p1[0])

    d1 = _ccw(b1, b2, a1)
    d2 = _ccw(b1, b2, a2)
    d3 = _ccw(a1, a2, b1)
    d4 = _ccw(a1, a2, b2)
    return ((d1 > 1e-6 and d2 < -1e-6) or (d1 < -1e-6 and d2 > 1e-6)) and (
        (d3 > 1e-6 and d4 < -1e-6) or (d3 < -1e-6 and d4 > 1e-6)
    )


def _has_self_intersection(pts: list[Point], closed: bool) -> bool:
    n = len(pts)
    if n < 4:
        return False
    segs = [(pts[i], pts[(i + 1) % n]) for i in range(n if closed else n - 1)]
    m = len(segs)
    for i in range(m):
        for j in range(i + 2, m):
            if closed and i == 0 and j == m - 1:
                continue
            if _segments_intersect(segs[i][0], segs[i][1], segs[j][0], segs[j][1]):
                return True
    return False


def _pick_scrap_pierce_and_leads(
    pts: list[Point],
    is_outer: bool,
    lead_type: LeadInType,
    lead_len_mm: float,
    lead_out_mm: float,
    overcut_mm: float,
) -> tuple[list[Point], Point, Point, Point, list[ToolpathSegment], list[ToolpathSegment]]:
    """Choose best straight-segment midpoint for pierce on scrap side and reorder polygon to start there."""
    n = len(pts)
    best_idx = 0
    best_score = -1.0

    for i in range(n):
        p_prev = pts[(i - 1) % n]
        p_a = pts[i]
        p_b = pts[(i + 1) % n]
        p_next = pts[(i + 2) % n]
        seg_len = math.hypot(p_b[0] - p_a[0], p_b[1] - p_a[1])
        if seg_len < 1e-5:
            continue

        # Penalize sharp acute corners adjacent to edge
        def _corner_deg(u1: Point, v: Point, u2: Point) -> float:
            ax, ay = u1[0] - v[0], u1[1] - v[1]
            bx, by = u2[0] - v[0], u2[1] - v[1]
            la, lb = math.hypot(ax, ay), math.hypot(bx, by)
            if la < 1e-6 or lb < 1e-6:
                return 90.0
            c = max(-1.0, min(1.0, (ax * bx + ay * by) / (la * lb)))
            return math.degrees(math.acos(c))

        ang_a = _corner_deg(p_prev, p_a, p_b)
        ang_b = _corner_deg(p_a, p_b, p_next)
        corner_factor = 1.0 if (ang_a >= 70.0 and ang_b >= 70.0) else 0.35
        score = seg_len * corner_factor
        if score > best_score:
            best_score = score
            best_idx = i

    a = pts[best_idx]
    b = pts[(best_idx + 1) % n]
    entry: Point = ((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5)
    tx, ty = b[0] - a[0], b[1] - a[1]
    tlen = math.hypot(tx, ty) or 1.0
    tx /= tlen
    ty /= tlen

    # Two candidate unit normals
    n_cand1 = (-ty, tx)
    probe = (entry[0] + n_cand1[0] * 1e-3, entry[1] + n_cand1[1] * 1e-3)
    cand1_inside = _point_in_polygon(probe, pts)
    # Scrap side: OUTSIDE polygon for outer_perimeter, INSIDE polygon for inner_pockets
    want_inside = not is_outer
    if cand1_inside == want_inside:
        nx, ny = n_cand1
    else:
        nx, ny = (ty, -tx)

    # Reorder polygon starting and ending at `entry`
    reordered: list[Point] = [entry]
    for k in range(1, n + 1):
        reordered.append(pts[(best_idx + k) % n])
    reordered.append(entry)

    # Clamp effective lead-in length for tiny inner holes so pierce never crosses opposite wall
    eff_lead = max(0.35, lead_len_mm)
    if not is_outer:
        # Check ray distance to opposite wall inside pocket
        min_opp = eff_lead
        for scale_try in (0.25, 0.5, 0.75, 1.0):
            test_pt = (entry[0] + nx * eff_lead * scale_try, entry[1] + ny * eff_lead * scale_try)
            if not _point_in_polygon(test_pt, pts):
                min_opp = max(0.25, eff_lead * (scale_try - 0.15))
                break
        eff_lead = min(eff_lead, min_opp)

    lead_in_segs: list[ToolpathSegment] = []
    if lead_type == "arc" and eff_lead >= 0.4:
        # Quarter circle arc whose tangent at `entry` aligns with +t (tx, ty)
        r_arc = eff_lead
        arc_cx = entry[0] + nx * r_arc
        arc_cy = entry[1] + ny * r_arc
        pierce = (arc_cx - tx * r_arc, arc_cy - ty * r_arc)
        # Ensure pierce stays on scrap side for pockets
        if not is_outer and not _point_in_polygon(pierce, pts):
            pierce = (entry[0] + nx * eff_lead * 0.6 - tx * eff_lead * 0.4, entry[1] + ny * eff_lead * 0.6 - ty * eff_lead * 0.4)
            lead_in_segs.append(
                ToolpathSegment(
                    kind="lead_in",
                    x1=pierce[0],
                    y1=pierce[1],
                    x2=entry[0],
                    y2=entry[1],
                    length_mm=math.hypot(entry[0] - pierce[0], entry[1] - pierce[1]),
                )
            )
        else:
            cross = (pierce[0] - arc_cx) * (entry[1] - arc_cy) - (pierce[1] - arc_cy) * (entry[0] - arc_cx)
            lead_in_segs.append(
                ToolpathSegment(
                    kind="lead_in",
                    x1=pierce[0],
                    y1=pierce[1],
                    x2=entry[0],
                    y2=entry[1],
                    cx=arc_cx,
                    cy=arc_cy,
                    cw=(cross > 0),  # SVG Y-down positive cross == CAD Y-up CW (G2)
                    length_mm=0.5 * math.pi * r_arc,
                )
            )
    else:
        pierce = (
            entry[0] + nx * eff_lead * 0.75 - tx * eff_lead * 0.5,
            entry[1] + ny * eff_lead * 0.75 - ty * eff_lead * 0.5,
        )
        lead_in_segs.append(
            ToolpathSegment(
                kind="lead_in",
                x1=pierce[0],
                y1=pierce[1],
                x2=entry[0],
                y2=entry[1],
                length_mm=math.hypot(entry[0] - pierce[0], entry[1] - pierce[1]),
            )
        )

    lead_out_segs: list[ToolpathSegment] = []
    cur_exit = entry
    if overcut_mm > 0.05 and tlen > overcut_mm * 2.0:
        ov_pt = (entry[0] + tx * overcut_mm, entry[1] + ty * overcut_mm)
        lead_out_segs.append(
            ToolpathSegment(
                kind="overcut",
                x1=cur_exit[0],
                y1=cur_exit[1],
                x2=ov_pt[0],
                y2=ov_pt[1],
                length_mm=overcut_mm,
            )
        )
        cur_exit = ov_pt

    eff_out = min(lead_out_mm, eff_lead * 0.7)
    if eff_out > 0.1:
        exit_pt = (cur_exit[0] + nx * eff_out + tx * eff_out * 0.35, cur_exit[1] + ny * eff_out + ty * eff_out * 0.35)
        lead_out_segs.append(
            ToolpathSegment(
                kind="lead_out",
                x1=cur_exit[0],
                y1=cur_exit[1],
                x2=exit_pt[0],
                y2=exit_pt[1],
                length_mm=math.hypot(exit_pt[0] - cur_exit[0], exit_pt[1] - cur_exit[1]),
            )
        )
    else:
        exit_pt = cur_exit

    return reordered, pierce, entry, exit_pt, lead_in_segs, lead_out_segs


def _apply_micro_joint_tabs(
    pts: list[Point],
    tab_width_mm: float,
    tab_count: int = 2,
) -> tuple[list[ToolpathSegment], int]:
    """Break a closed contour path at up to `tab_count` midpoints leaving small uncut hold-down bridges."""
    segs: list[ToolpathSegment] = []
    # Find longest candidate edges >= tab_width_mm * 4
    edge_lengths = [
        (i, math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]))
        for i in range(len(pts) - 1)
    ]
    candidates = sorted(
        [(i, l) for i, l in edge_lengths if l >= max(4.0, tab_width_mm * 4.5)],
        key=lambda item: item[1],
        reverse=True,
    )
    tab_indices = {idx for idx, _ in candidates[:tab_count]}
    applied = 0
    for i in range(len(pts) - 1):
        a, b = pts[i], pts[i + 1]
        l = math.hypot(b[0] - a[0], b[1] - a[1])
        if l < 1e-6:
            continue
        if i in tab_indices:
            half_tab = (tab_width_mm * 0.5) / l
            m1 = (a[0] + (b[0] - a[0]) * (0.5 - half_tab), a[1] + (b[1] - a[1]) * (0.5 - half_tab))
            m2 = (a[0] + (b[0] - a[0]) * (0.5 + half_tab), a[1] + (b[1] - a[1]) * (0.5 + half_tab))
            segs.append(ToolpathSegment(kind="cut", x1=a[0], y1=a[1], x2=m1[0], y2=m1[1], length_mm=math.hypot(m1[0] - a[0], m1[1] - a[1])))
            segs.append(ToolpathSegment(kind="rapid", x1=m1[0], y1=m1[1], x2=m2[0], y2=m2[1], length_mm=tab_width_mm))
            segs.append(ToolpathSegment(kind="cut", x1=m2[0], y1=m2[1], x2=b[0], y2=b[1], length_mm=math.hypot(b[0] - m2[0], b[1] - m2[1])))
            applied += 1
        else:
            segs.append(ToolpathSegment(kind="cut", x1=a[0], y1=a[1], x2=b[0], y2=b[1], length_mm=l))
    return segs, applied


def _nn_2opt_order(ops: list[CamOperation], start_pos: Point) -> list[CamOperation]:
    """Nearest-neighbor + 2-opt tour optimization minimizing rapid G0 travel distance."""
    if len(ops) <= 1:
        return ops

    remaining = list(ops)
    ordered: list[CamOperation] = []
    cur = start_pos
    while remaining:
        best_i = min(
            range(len(remaining)),
            key=lambda idx: math.hypot(remaining[idx].pierce_pt[0] - cur[0], remaining[idx].pierce_pt[1] - cur[1]),
        )
        chosen = remaining.pop(best_i)
        ordered.append(chosen)
        cur = chosen.exit_pt

    if len(ordered) >= 4:
        def _tour_len(seq_ops: list[CamOperation]) -> float:
            d = math.hypot(seq_ops[0].pierce_pt[0] - start_pos[0], seq_ops[0].pierce_pt[1] - start_pos[1])
            for k in range(len(seq_ops) - 1):
                d += math.hypot(seq_ops[k + 1].pierce_pt[0] - seq_ops[k].exit_pt[0], seq_ops[k + 1].pierce_pt[1] - seq_ops[k].exit_pt[1])
            return d

        improved = True
        best_d = _tour_len(ordered)
        while improved:
            improved = False
            for i in range(len(ordered) - 1):
                for j in range(i + 2, len(ordered)):
                    cand = ordered[:i] + list(reversed(ordered[i:j])) + ordered[j:]
                    d = _tour_len(cand)
                    if d + 1e-4 < best_d:
                        ordered = cand
                        best_d = d
                        improved = True
    return ordered


def _generate_gcode(
    operations: list[CamOperation],
    height_mm: float,
    post_processor: PostProcessorId,
    preset: CamPresetConfig,
    kerf_mm: float,
    feed_rate_mm_min: float,
    score_feed_rate_mm_min: float,
    pierce_delay_s: float,
) -> str:
    def _y(y_svg: float) -> float:
        return height_mm - y_svg

    lines: list[str] = [
        f"( VectorForge 2D Sheet CAM - {preset.preset_label} )",
        f"( Post-Processor: {post_processor.upper()} | Kerf: {kerf_mm:.3f} mm | Feed: {feed_rate_mm_min:.0f} mm/min )",
        f"( Cut Order: Score -> Inner Pockets -> Outer Perimeter | Operations: {len(operations)} )",
        "G21 (Millimeters)",
        "G90 (Absolute Positioning)",
        "G17 (XY Plane)",
        "G0 X0.000 Y0.000",
    ]

    for op in operations:
        is_score = op.operation_type == "score"
        feed = score_feed_rate_mm_min if is_score else feed_rate_mm_min
        px, py = op.pierce_pt[0], _y(op.pierce_pt[1])
        lines.append(f"( --- OP {op.seq}: {op.operation_type.upper()} [{op.layer}] --- )")
        lines.append(f"G0 X{px:.3f} Y{py:.3f}")

        if post_processor == "grbl_laser":
            power = 300 if is_score else 1000
            lines.append(f"M4 S{power}")
        elif post_processor == "mach3_plasma":
            lines.append("M03 (Torch On)")
            if pierce_delay_s > 0 and not is_score:
                lines.append(f"G04 P{pierce_delay_s:.2f}")
        else:  # fanuc_2d
            lines.append("M03 (Cut Head On)")
            if pierce_delay_s > 0 and not is_score:
                lines.append(f"G04 X{pierce_delay_s:.2f}")

        if not is_score and pierce_delay_s > 0 and post_processor == "grbl_laser":
            lines.append(f"G04 P{pierce_delay_s:.2f}")

        all_motion = [*op.lead_in_segments, *op.cut_segments, *op.lead_out_segments]
        active_cut_on = True
        for seg in all_motion:
            x2, y2 = seg.x2, _y(seg.y2)
            if seg.kind == "rapid":
                if active_cut_on:
                    lines.append("M05" if post_processor != "grbl_laser" else "M5")
                    active_cut_on = False
                lines.append(f"G0 X{x2:.3f} Y{y2:.3f}")
                continue

            if not active_cut_on:
                if post_processor == "grbl_laser":
                    lines.append("M4 S1000")
                else:
                    lines.append("M03")
                active_cut_on = True

            if seg.cx is not None and seg.cy is not None and seg.cw is not None:
                ic = seg.cx - seg.x1
                jc = _y(seg.cy) - _y(seg.y1)
                g_arc = "G2" if seg.cw else "G3"
                lines.append(f"{g_arc} X{x2:.3f} Y{y2:.3f} I{ic:.3f} J{jc:.3f} F{feed:.0f}")
            else:
                lines.append(f"G1 X{x2:.3f} Y{y2:.3f} F{feed:.0f}")

        if active_cut_on:
            lines.append("M5" if post_processor == "grbl_laser" else "M05")

    lines.extend([
        "G0 X0.000 Y0.000",
        "M30",
        "",
    ])
    return "\n".join(lines)


def _contour_segments_to_toolpath_segments(segments: list[ContourSegment]) -> list[ToolpathSegment]:
    out: list[ToolpathSegment] = []
    for seg in segments:
        if isinstance(seg, LineSegment):
            length = math.hypot(seg.to_pt[0] - seg.from_pt[0], seg.to_pt[1] - seg.from_pt[1])
            if length > 1e-6:
                out.append(
                    ToolpathSegment(
                        kind="cut",
                        x1=seg.from_pt[0],
                        y1=seg.from_pt[1],
                        x2=seg.to_pt[0],
                        y2=seg.to_pt[1],
                        length_mm=length,
                    )
                )
        elif isinstance(seg, CircularArcSegment):
            sweep_rad = abs(get_circular_arc_sweep_rad(seg))
            out.append(
                ToolpathSegment(
                    kind="arc",
                    x1=seg.from_pt[0],
                    y1=seg.from_pt[1],
                    x2=seg.to_pt[0],
                    y2=seg.to_pt[1],
                    cx=seg.cx,
                    cy=seg.cy,
                    cw=bool(seg.sweep),
                    length_mm=max(1e-4, sweep_rad * seg.r),
                )
            )
        elif isinstance(seg, QuadraticBezierSegment):
            pts = [seg.from_pt, *sample_quadratic_bezier_points(seg, 12)]
            for k in range(len(pts) - 1):
                length = math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
                if length > 1e-6:
                    out.append(
                        ToolpathSegment(
                            kind="cut",
                            x1=pts[k][0],
                            y1=pts[k][1],
                            x2=pts[k + 1][0],
                            y2=pts[k + 1][1],
                            length_mm=length,
                        )
                    )
        else:
            pts = [seg.from_pt, *sample_cubic_bezier_points(seg, 14)]
            for k in range(len(pts) - 1):
                length = math.hypot(pts[k + 1][0] - pts[k][0], pts[k + 1][1] - pts[k][1])
                if length > 1e-6:
                    out.append(
                        ToolpathSegment(
                            kind="cut",
                            x1=pts[k][0],
                            y1=pts[k][1],
                            x2=pts[k + 1][0],
                            y2=pts[k + 1][1],
                            length_mm=length,
                        )
                    )
    return out


def _extract_shapes_from_document(doc: VectorDocument) -> list[ParsedShape]:
    shapes: list[ParsedShape] = []
    idx_counter = 0

    def push_contour(contour: ContourEntity, layer: PassKind) -> None:
        nonlocal idx_counter
        pts = _dedupe_consecutive(sample_contour_to_points(contour, 14))
        if (contour.closed and len(pts) >= 3) or (not contour.closed and len(pts) >= 2):
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=contour.closed,
                    is_circle=False,
                    pts=pts,
                    nominal_segments=list(contour.segments),
                    area_mm2=_poly_area(pts) if contour.closed else 0.0,
                )
            )

    for ent in resolve_world_primitives(doc):
        layer = _map_group_layer(ent.layer)
        if isinstance(ent, CircleEntity):
            if ent.r <= 0:
                continue
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=True,
                    is_circle=True,
                    pts=_circle_to_poly(ent.cx, ent.cy, ent.r, segments=36),
                    cx=ent.cx,
                    cy=ent.cy,
                    r=ent.r,
                    area_mm2=math.pi * ent.r * ent.r,
                )
            )
        elif isinstance(ent, EllipseEntity):
            if ent.rx <= 0 or ent.ry <= 0:
                continue
            pts = []
            for step in range(36):
                ang = (step / 36.0) * math.pi * 2.0
                lx, ly = ent.rx * math.cos(ang), ent.ry * math.sin(ang)
                wx = ent.cx + lx * math.cos(ent.rotation_rad) - ly * math.sin(ent.rotation_rad)
                wy = ent.cy + lx * math.sin(ent.rotation_rad) + ly * math.cos(ent.rotation_rad)
                pts.append((wx, wy))
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=True,
                    is_circle=False,
                    pts=pts,
                    area_mm2=_poly_area(pts),
                )
            )
        elif isinstance(ent, LineEntity):
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=False,
                    is_circle=False,
                    pts=[ent.from_pt, ent.to_pt],
                    nominal_segments=[LineSegment(ent.from_pt, ent.to_pt)],
                    area_mm2=0.0,
                )
            )
        elif isinstance(ent, CircularArcEntity):
            seg = CircularArcSegment(
                ent.from_pt, ent.to_pt, ent.cx, ent.cy, ent.r,
                ent.large_arc, ent.sweep, ent.start_angle_rad, ent.end_angle_rad,
            )
            pts = sample_contour_to_points(
                ContourEntity(
                    id=ent.id, layer=ent.layer, closed=False, segments=[seg], manufacturing=ent.manufacturing
                ),
                14,
            )
            if len(pts) >= 2:
                idx_counter += 1
                shapes.append(
                    ParsedShape(
                        id=f"shape-{idx_counter}",
                        layer=layer,
                        is_closed=False,
                        is_circle=False,
                        pts=pts,
                        nominal_segments=[seg],
                        area_mm2=0.0,
                    )
                )
        elif isinstance(ent, QuadraticBezierEntity):
            seg_q = QuadraticBezierSegment(ent.from_pt, ent.cp, ent.to_pt)
            pts = [ent.from_pt, *sample_quadratic_bezier_points(seg_q, 14)]
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=False,
                    is_circle=False,
                    pts=pts,
                    nominal_segments=[seg_q],
                    area_mm2=0.0,
                )
            )
        elif isinstance(ent, CubicBezierEntity):
            seg_c = CubicBezierSegment(ent.from_pt, ent.cp1, ent.cp2, ent.to_pt)
            pts = [ent.from_pt, *sample_cubic_bezier_points(seg_c, 14)]
            idx_counter += 1
            shapes.append(
                ParsedShape(
                    id=f"shape-{idx_counter}",
                    layer=layer,
                    is_closed=False,
                    is_circle=False,
                    pts=pts,
                    nominal_segments=[seg_c],
                    area_mm2=0.0,
                )
            )
        elif isinstance(ent, ContourEntity):
            push_contour(ent, layer)
        else:
            for sp in ent.subpaths:
                push_contour(sp, layer)

    return shapes


def plan_sheet_cam(
    svg_or_doc: str | VectorDocument,
    *,
    material_id: str = "mild_steel",
    thickness_mm: float = 2.0,
    machine_id: str = "fiber_laser",
    kerf_mm: float | None = None,
    feed_rate_mm_min: float | None = None,
    pierce_delay_s: float | None = None,
    lead_in_type: LeadInType | None = None,
    lead_in_length_mm: float | None = None,
    post_processor: PostProcessorId | None = None,
    tabs_enabled: bool = False,
    tab_width_mm: float = 1.0,
    sheet_width_mm: float = 1250.0,
    sheet_height_mm: float = 2500.0,
) -> CamPlanResult:
    """Run complete deterministic 2D Sheet CAM toolpath planning & G-Code generation on a VectorDocument or SVG."""
    preset = resolve_cam_preset(
        material_id=material_id,  # type: ignore[arg-type]
        thickness_mm=thickness_mm,
        machine_id=machine_id,  # type: ignore[arg-type]
    )
    eff_kerf = float(kerf_mm) if kerf_mm is not None and kerf_mm >= 0 else preset.kerf_mm
    eff_feed = float(feed_rate_mm_min) if feed_rate_mm_min is not None and feed_rate_mm_min > 0 else preset.feed_rate_mm_min
    eff_pierce = float(pierce_delay_s) if pierce_delay_s is not None and pierce_delay_s >= 0 else preset.pierce_delay_s
    eff_lead_type: LeadInType = lead_in_type or preset.lead_in_type
    eff_lead_len = float(lead_in_length_mm) if lead_in_length_mm is not None and lead_in_length_mm >= 0 else preset.lead_in_length_mm
    eff_post: PostProcessorId = post_processor or preset.post_processor

    doc = svg_or_doc if isinstance(svg_or_doc, VectorDocument) else import_svg_to_vector_document(svg_or_doc)
    width_mm = doc.width_mm
    height_mm = doc.height_mm
    shapes = _extract_shapes_from_document(doc)

    # Compute nesting depth among inner pockets (innermost-to-outermost)
    inner_shapes = [s for s in shapes if s.layer == "inner_pockets"]
    for s in inner_shapes:
        if s.pts:
            probe = s.pts[0]
            s.nesting_depth = sum(
                1 for other in inner_shapes if other is not s and other.area_mm2 > s.area_mm2 and _point_in_polygon(probe, other.pts)
            )

    checks: list[CamCheckItem] = []
    seen_segs: set[tuple[int, int, int, int]] = set()
    duplicate_seg_count = 0

    def _record_segments(pts: list[Point], closed: bool) -> None:
        nonlocal duplicate_seg_count
        limit = len(pts) if closed else max(0, len(pts) - 1)
        for i in range(limit):
            a = pts[i]
            b = pts[(i + 1) % len(pts)]
            if math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-3:
                continue
            p1 = (round(a[0] * 50), round(a[1] * 50))
            p2 = (round(b[0] * 50), round(b[1] * 50))
            key = (p1[0], p1[1], p2[0], p2[1]) if p1 <= p2 else (p2[0], p2[1], p1[0], p1[1])
            if key in seen_segs:
                duplicate_seg_count += 1
            else:
                seen_segs.add(key)

    score_ops: list[CamOperation] = []
    inner_ops: list[CamOperation] = []
    outer_ops: list[CamOperation] = []

    half_kerf = eff_kerf * 0.5
    open_cut_count = 0
    self_intersect_count = 0
    kerf_collapsed_count = 0
    undersized_hole_count = 0

    for s in shapes:
        _record_segments(s.pts, s.is_closed)

        if s.layer == "centerlines_score":
            segs = (
                _contour_segments_to_toolpath_segments(s.nominal_segments)
                if s.nominal_segments
                else [
                    ToolpathSegment(
                        kind="cut",
                        x1=s.pts[i][0],
                        y1=s.pts[i][1],
                        x2=s.pts[(i + 1) % len(s.pts)][0],
                        y2=s.pts[(i + 1) % len(s.pts)][1],
                        length_mm=math.hypot(s.pts[(i + 1) % len(s.pts)][0] - s.pts[i][0], s.pts[(i + 1) % len(s.pts)][1] - s.pts[i][1]),
                    )
                    for i in range(len(s.pts) if s.is_closed else len(s.pts) - 1)
                ]
            )
            clen = sum(sg.length_mm for sg in segs)
            score_ops.append(
                CamOperation(
                    seq=0,
                    id=s.id,
                    layer="centerlines_score",
                    operation_type="score",
                    is_circle=s.is_circle,
                    is_closed=s.is_closed,
                    nominal_pts=s.pts,
                    kerf_pts=s.pts,
                    nominal_circle=(s.cx, s.cy, s.r) if s.is_circle else None,
                    kerf_circle=(s.cx, s.cy, s.r) if s.is_circle else None,
                    pierce_pt=s.pts[0],
                    entry_pt=s.pts[0],
                    exit_pt=s.pts[0] if s.is_closed else s.pts[-1],
                    lead_in_segments=[],
                    cut_segments=segs,
                    lead_out_segments=[],
                    rapid_from_prev=None,
                    cut_length_mm=clen,
                    rapid_length_mm=0.0,
                )
            )
            continue

        is_outer = s.layer == "outer_perimeter"
        if not s.is_closed:
            open_cut_count += 1
            checks.append(
                CamCheckItem(
                    id=f"open-{s.id}",
                    category="open_contour",
                    severity="error",
                    title="Open cut contour detected",
                    detail=f"{s.layer} path is not closed; close loop before cutting.",
                    x_mm=s.pts[0][0] if s.pts else None,
                    y_mm=s.pts[0][1] if s.pts else None,
                )
            )

        if _has_self_intersection(s.pts, s.is_closed):
            self_intersect_count += 1
            checks.append(
                CamCheckItem(
                    id=f"self-{s.id}",
                    category="self_intersection",
                    severity="error",
                    title="Self-intersecting contour",
                    detail=f"{s.layer} contour crosses itself.",
                    x_mm=s.pts[0][0] if s.pts else None,
                    y_mm=s.pts[0][1] if s.pts else None,
                )
            )

        if s.is_circle:
            diam = s.r * 2.0
            if not is_outer and diam < preset.min_hole_mm:
                undersized_hole_count += 1
                checks.append(
                    CamCheckItem(
                        id=f"hole-{s.id}",
                        category="min_hole",
                        severity="warning" if diam >= eff_kerf else "error",
                        title=f"Undersized hole Ø {diam:.2f} mm",
                        detail=f"Rule requires >= {preset.min_hole_mm:.2f} mm ({preset.min_hole_multiplier:.1f}x {preset.thickness_mm:g}mm {preset.machine_id}).",
                        x_mm=s.cx,
                        y_mm=s.cy,
                    )
                )
            new_r = (s.r + half_kerf) if is_outer else (s.r - half_kerf)
            if new_r <= 0.05:
                kerf_collapsed_count += 1
                checks.append(
                    CamCheckItem(
                        id=f"kerf-{s.id}",
                        category="kerf_fit",
                        severity="error",
                        title="Hole smaller than kerf width",
                        detail=f"Ø {diam:.2f} mm cannot fit {eff_kerf:.2f} mm kerf.",
                        x_mm=s.cx,
                        y_mm=s.cy,
                    )
                )
                continue

            entry = (s.cx + new_r, s.cy)
            # Scrap side for inner circle: toward center (-1, 0); for outer circle: away from center (+1, 0)
            scrap_dir = 1.0 if is_outer else -1.0
            eff_lead = min(eff_lead_len, new_r * 0.65) if not is_outer else eff_lead_len
            pierce = (entry[0] + scrap_dir * eff_lead, entry[1])
            lead_in_segs = [
                ToolpathSegment(
                    kind="lead_in",
                    x1=pierce[0],
                    y1=pierce[1],
                    x2=entry[0],
                    y2=entry[1],
                    length_mm=abs(eff_lead),
                )
            ]
            # Full circle cut via G2/G3 (two 180-deg arcs or single full-turn I/J arc)
            cut_segs = [
                ToolpathSegment(
                    kind="arc",
                    x1=entry[0],
                    y1=entry[1],
                    x2=entry[0],
                    y2=entry[1],
                    cx=s.cx,
                    cy=s.cy,
                    cw=is_outer,
                    length_mm=2.0 * math.pi * new_r,
                )
            ]
            kerf_poly = _circle_to_poly(s.cx, s.cy, new_r, segments=36)
            op = CamOperation(
                seq=0,
                id=s.id,
                layer=s.layer,
                operation_type="cut_outer" if is_outer else "cut_inner",
                is_circle=True,
                is_closed=True,
                nominal_pts=s.pts,
                kerf_pts=kerf_poly,
                nominal_circle=(s.cx, s.cy, s.r),
                kerf_circle=(s.cx, s.cy, new_r),
                pierce_pt=pierce,
                entry_pt=entry,
                exit_pt=entry,
                lead_in_segments=lead_in_segs,
                cut_segments=cut_segs,
                lead_out_segments=[],
                rapid_from_prev=None,
                cut_length_mm=2.0 * math.pi * new_r + abs(eff_lead),
                rapid_length_mm=0.0,
            )
        else:
            xs = [p[0] for p in s.pts]
            ys = [p[1] for p in s.pts]
            min_span = min(max(xs) - min(xs), max(ys) - min(ys))
            if not is_outer and min_span < preset.min_hole_mm:
                undersized_hole_count += 1
                checks.append(
                    CamCheckItem(
                        id=f"hole-{s.id}",
                        category="min_hole",
                        severity="warning" if min_span >= eff_kerf else "error",
                        title=f"Narrow pocket ({min_span:.2f} mm)",
                        detail=f"Pocket span < {preset.min_hole_mm:.2f} mm min feature rule.",
                        x_mm=(min(xs) + max(xs)) * 0.5,
                        y_mm=(min(ys) + max(ys)) * 0.5,
                    )
                )

            offset_delta = half_kerf if is_outer else -half_kerf
            kerf_poly = _offset_polygon_mm(s.pts, offset_delta) if s.is_closed else list(s.pts)
            if kerf_poly is None or len(kerf_poly) < 3:
                kerf_collapsed_count += 1
                checks.append(
                    CamCheckItem(
                        id=f"kerf-{s.id}",
                        category="kerf_fit",
                        severity="error",
                        title="Contour collapsed under kerf compensation",
                        detail=f"Inward offset by {half_kerf:.3f} mm collapsed tight pocket.",
                        x_mm=(min(xs) + max(xs)) * 0.5,
                        y_mm=(min(ys) + max(ys)) * 0.5,
                    )
                )
                continue

            preserve_exact_arcs = (
                eff_kerf <= 1e-6
                and not (is_outer and tabs_enabled)
                and bool(s.nominal_segments)
                and any(isinstance(seg, CircularArcSegment) for seg in (s.nominal_segments or []))
            )
            if preserve_exact_arcs and s.nominal_segments:
                first_seg = s.nominal_segments[0]
                entry = first_seg.from_pt
                last_seg = s.nominal_segments[-1]
                exit_anchor = entry if s.is_closed else last_seg.to_pt
                cut_segs = _contour_segments_to_toolpath_segments(s.nominal_segments)
                tabs_applied = 0

                if isinstance(first_seg, LineSegment):
                    dx = first_seg.to_pt[0] - first_seg.from_pt[0]
                    dy = first_seg.to_pt[1] - first_seg.from_pt[1]
                elif isinstance(first_seg, CircularArcSegment):
                    rx0 = first_seg.from_pt[0] - first_seg.cx
                    ry0 = first_seg.from_pt[1] - first_seg.cy
                    sdir = 1.0 if first_seg.sweep else -1.0
                    dx = -sdir * ry0
                    dy = sdir * rx0
                elif isinstance(first_seg, QuadraticBezierSegment):
                    dx = first_seg.cp[0] - first_seg.from_pt[0]
                    dy = first_seg.cp[1] - first_seg.from_pt[1]
                else:
                    dx = first_seg.cp1[0] - first_seg.from_pt[0]
                    dy = first_seg.cp1[1] - first_seg.from_pt[1]
                tlen = math.hypot(dx, dy) or 1.0
                tx, ty = dx / tlen, dy / tlen
                cand1 = (-ty, tx)
                probe = (entry[0] + cand1[0] * 1e-3, entry[1] + cand1[1] * 1e-3)
                cand1_inside = _point_in_polygon(probe, kerf_poly)
                want_inside = not is_outer
                nx, ny = cand1 if cand1_inside == want_inside else (ty, -tx)
                eff_lead = max(0.35, min(eff_lead_len, 1.5))
                pierce = (
                    entry[0] + nx * eff_lead * 0.75 - tx * eff_lead * 0.5,
                    entry[1] + ny * eff_lead * 0.75 - ty * eff_lead * 0.5,
                )
                lead_in_segs = [
                    ToolpathSegment(
                        kind="lead_in",
                        x1=pierce[0],
                        y1=pierce[1],
                        x2=entry[0],
                        y2=entry[1],
                        length_mm=math.hypot(entry[0] - pierce[0], entry[1] - pierce[1]),
                    )
                ]
                eff_out = min(preset.lead_out_length_mm, eff_lead * 0.7)
                if eff_out > 0.1:
                    exit_pt = (
                        exit_anchor[0] + nx * eff_out + tx * eff_out * 0.35,
                        exit_anchor[1] + ny * eff_out + ty * eff_out * 0.35,
                    )
                    lead_out_segs = [
                        ToolpathSegment(
                            kind="lead_out",
                            x1=exit_anchor[0],
                            y1=exit_anchor[1],
                            x2=exit_pt[0],
                            y2=exit_pt[1],
                            length_mm=math.hypot(exit_pt[0] - exit_anchor[0], exit_pt[1] - exit_anchor[1]),
                        )
                    ]
                else:
                    exit_pt = exit_anchor
                    lead_out_segs = []
            else:
                reordered, pierce, entry, exit_pt, lead_in_segs, lead_out_segs = _pick_scrap_pierce_and_leads(
                    kerf_poly,
                    is_outer=is_outer,
                    lead_type=eff_lead_type,
                    lead_len_mm=eff_lead_len,
                    lead_out_mm=preset.lead_out_length_mm,
                    overcut_mm=preset.overcut_mm,
                )
                tabs_applied = 0
                if is_outer and tabs_enabled:
                    cut_segs, tabs_applied = _apply_micro_joint_tabs(reordered, tab_width_mm=max(0.4, tab_width_mm))
                else:
                    cut_segs = [
                        ToolpathSegment(
                            kind="cut",
                            x1=reordered[k][0],
                            y1=reordered[k][1],
                            x2=reordered[k + 1][0],
                            y2=reordered[k + 1][1],
                            length_mm=math.hypot(reordered[k + 1][0] - reordered[k][0], reordered[k + 1][1] - reordered[k][1]),
                        )
                        for k in range(len(reordered) - 1)
                    ]

            clen = sum(sg.length_mm for sg in (*lead_in_segs, *cut_segs, *lead_out_segs) if sg.kind != "rapid")
            op = CamOperation(
                seq=0,
                id=s.id,
                layer=s.layer,
                operation_type="cut_outer" if is_outer else "cut_inner",
                is_circle=False,
                is_closed=s.is_closed,
                nominal_pts=s.pts,
                kerf_pts=kerf_poly,
                nominal_circle=None,
                kerf_circle=None,
                pierce_pt=pierce,
                entry_pt=entry,
                exit_pt=exit_pt,
                lead_in_segments=lead_in_segs,
                cut_segments=cut_segs,
                lead_out_segments=lead_out_segs,
                rapid_from_prev=None,
                cut_length_mm=clen,
                rapid_length_mm=0.0,
                tabs_applied=tabs_applied,
            )

        if is_outer:
            outer_ops.append(op)
        else:
            inner_ops.append((s.nesting_depth, s.area_mm2, op))  # type: ignore[arg-type]

    # Sort inner pockets innermost-to-outermost by nesting depth, then nearest-neighbor + 2-opt within each depth level
    depth_groups: dict[int, list[CamOperation]] = {}
    for depth, _area, op in inner_ops:  # type: ignore[misc]
        depth_groups.setdefault(depth, []).append(op)

    ordered_score = _nn_2opt_order(score_ops, (0.0, height_mm))
    cur_pos: Point = ordered_score[-1].exit_pt if ordered_score else (0.0, height_mm)

    ordered_inner: list[CamOperation] = []
    for depth in sorted(depth_groups.keys(), reverse=True):
        grp_ordered = _nn_2opt_order(depth_groups[depth], cur_pos)
        ordered_inner.extend(grp_ordered)
        if grp_ordered:
            cur_pos = grp_ordered[-1].exit_pt

    ordered_outer = _nn_2opt_order(outer_ops, cur_pos)
    all_ops = [*ordered_score, *ordered_inner, *ordered_outer]

    # Compute final G0 rapids and sequence numbers
    prev_pt: Point = (0.0, height_mm)
    total_cut_mm = 0.0
    total_rapid_mm = 0.0
    pierce_count = len(all_ops)
    for seq_i, op in enumerate(all_ops, start=1):
        op.seq = seq_i
        r_dist = math.hypot(op.pierce_pt[0] - prev_pt[0], op.pierce_pt[1] - prev_pt[1])
        op.rapid_from_prev = ToolpathSegment(
            kind="rapid",
            x1=prev_pt[0],
            y1=prev_pt[1],
            x2=op.pierce_pt[0],
            y2=op.pierce_pt[1],
            length_mm=r_dist,
        )
        op.rapid_length_mm = r_dist
        total_rapid_mm += r_dist + sum(sg.length_mm for sg in op.cut_segments if sg.kind == "rapid")
        total_cut_mm += op.cut_length_mm
        prev_pt = op.exit_pt

    # Add sheet bounds and duplicate checks
    if duplicate_seg_count > 0:
        checks.append(
            CamCheckItem(
                id="dup-segs",
                category="duplicate_segment",
                severity="warning",
                title=f"{duplicate_seg_count} duplicate overlapping segment(s)",
                detail="Overlapping segments will double-cut unless cleaned.",
            )
        )
    if width_mm > sheet_width_mm or height_mm > sheet_height_mm:
        checks.append(
            CamCheckItem(
                id="sheet-bounds",
                category="sheet_bounds",
                severity="error",
                title="Part exceeds sheet stock dimensions",
                detail=f"Part {width_mm:.1f}x{height_mm:.1f} mm > sheet {sheet_width_mm:.0f}x{sheet_height_mm:.0f} mm.",
            )
        )

    if not checks:
        checks.append(
            CamCheckItem(
                id="preflight-ok",
                category="sheet_bounds",
                severity="pass",
                title="All 2D Sheet CAM Pre-Flight Checks Passed",
                detail=f"Closed contours verified, kerf {eff_kerf:.2f} mm applied, scrap-side lead-ins generated, fits {sheet_width_mm:.0f}x{sheet_height_mm:.0f} mm sheet.",
            )
        )

    has_error = any(c.severity == "error" for c in checks)
    has_warn = any(c.severity == "warning" for c in checks)
    status: Literal["ready", "warning", "blocked"] = "blocked" if has_error else ("warning" if has_warn else "ready")
    status_label = (
        "Blocked — Fix CAM Errors"
        if status == "blocked"
        else ("Ready with Warnings" if status == "warning" else "Ready for Machine")
    )

    cut_time_s = (total_cut_mm / max(1.0, eff_feed)) * 60.0
    rapid_time_s = (total_rapid_mm / max(1.0, preset.rapid_rate_mm_min)) * 60.0
    pierce_time_s = pierce_count * eff_pierce
    est_time_s = cut_time_s + rapid_time_s + pierce_time_s

    gcode = _generate_gcode(
        all_ops,
        height_mm=height_mm,
        post_processor=eff_post,
        preset=preset,
        kerf_mm=eff_kerf,
        feed_rate_mm_min=eff_feed,
        score_feed_rate_mm_min=preset.score_feed_rate_mm_min,
        pierce_delay_s=eff_pierce,
    )

    return CamPlanResult(
        width_mm=round(width_mm, 3),
        height_mm=round(height_mm, 3),
        preset=preset.to_dict(),
        post_processor=eff_post,
        kerf_mm=eff_kerf,
        feed_rate_mm_min=eff_feed,
        score_feed_rate_mm_min=preset.score_feed_rate_mm_min,
        rapid_rate_mm_min=preset.rapid_rate_mm_min,
        pierce_delay_s=eff_pierce,
        lead_in_type=eff_lead_type,
        lead_in_length_mm=eff_lead_len,
        tabs_enabled=tabs_enabled,
        tab_width_mm=tab_width_mm,
        sheet_width_mm=sheet_width_mm,
        sheet_height_mm=sheet_height_mm,
        operations=all_ops,
        checks=checks,
        status=status,
        status_label=status_label,
        total_cut_length_mm=total_cut_mm,
        total_rapid_length_mm=total_rapid_mm,
        pierce_count=pierce_count,
        estimated_time_s=est_time_s,
        gcode=gcode,
    )
