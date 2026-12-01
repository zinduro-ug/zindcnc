"""Canonical typed geometric intermediate representation for VectorForge (Python).

Eliminates destructive SVG string round-tripping across vectorization, tile-repeat
instancing, CAM validation, Sheet CAM toolpath planning, and R12/R14/R2010 DXF export.
SVG is treated strictly as an output format (and an external import boundary).
"""

from __future__ import annotations

import io
import math
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from typing import Any, Literal, Union

try:
    import ezdxf  # type: ignore

    _HAS_EZDXF = True
except Exception:  # pragma: no cover
    ezdxf = None  # type: ignore
    _HAS_EZDXF = False

Point2D = tuple[float, float]
Matrix2D = tuple[float, float, float, float, float, float]

LayerName = Literal[
    "outer_perimeter",
    "outer_profile",
    "inner_pockets",
    "holes",
    "centerlines_score",
    "centerlines",
    "features",
]

SemanticRole = Literal[
    "outer_boundary",
    "inner_pocket",
    "hole",
    "score",
    "dash_hidden",
    "typography",
    "motif_master",
    "motif_instance",
    "group",
    "compound",
]

RelationshipType = Literal[
    "coincident",
    "tangent",
    "parallel",
    "perpendicular",
    "concentric",
    "equal_geometry",
    "mirrored",
    "repeated",
    "parent_child",
    "hole_of",
    "instance_of",
]

SVG_NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", SVG_NS)

_LAYER_COLORS: dict[str, str] = {
    "outer_perimeter": "#FF0000",
    "outer_profile": "#FF0000",
    "inner_pockets": "#0000FF",
    "holes": "#0000FF",
    "centerlines_score": "#00AA00",
    "centerlines": "#00AA00",
    "features": "#00AA00",
}


# ============================================================================
# Canonical Segments & Entities
# ============================================================================


@dataclass
class LineSegment:
    from_pt: Point2D
    to_pt: Point2D
    kind: Literal["line"] = "line"


@dataclass
class CircularArcSegment:
    from_pt: Point2D
    to_pt: Point2D
    cx: float
    cy: float
    r: float
    large_arc: bool
    sweep: bool
    start_angle_rad: float
    end_angle_rad: float
    kind: Literal["circular_arc"] = "circular_arc"


@dataclass
class QuadraticBezierSegment:
    from_pt: Point2D
    cp: Point2D
    to_pt: Point2D
    kind: Literal["quadratic_bezier"] = "quadratic_bezier"


@dataclass
class CubicBezierSegment:
    from_pt: Point2D
    cp1: Point2D
    cp2: Point2D
    to_pt: Point2D
    kind: Literal["cubic_bezier"] = "cubic_bezier"


ContourSegment = Union[
    LineSegment,
    CircularArcSegment,
    QuadraticBezierSegment,
    CubicBezierSegment,
]


@dataclass
class SourceRegionRef:
    x_px: int
    y_px: int
    w_px: int
    h_px: int
    x_mm: float | None = None
    y_mm: float | None = None
    w_mm: float | None = None
    h_mm: float | None = None
    tile_index: int | None = None
    region_id: int | None = None
    region_type: str | None = None
    specialist: str | None = None


@dataclass
class GeometrySemanticMetadata:
    role: SemanticRole | None = None
    is_typography: bool = False
    glyph_char: str | None = None
    dashed: bool = False
    winding: Literal["ccw", "cw"] | None = None
    repeated_group_id: str | None = None
    symmetry_origin_id: str | None = None
    source_kind: str | None = None


@dataclass
class GeometryManufacturingMetadata:
    layer: LayerName
    operation_type: Literal["cut_outer", "cut_inner", "score", "none"] | None = None
    fill: str | None = None
    fill_rule: Literal["evenodd", "nonzero"] | None = None
    stroke: str | None = None
    stroke_width: str | None = None
    dashed: bool = False
    diameter_snapped_from_mm: float | None = None
    kerf_side: Literal["outside", "inside", "center", "none"] | None = None


@dataclass
class LineEntity:
    id: str
    layer: LayerName
    from_pt: Point2D
    to_pt: Point2D
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["line"] = "line"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class CircularArcEntity:
    id: str
    layer: LayerName
    from_pt: Point2D
    to_pt: Point2D
    cx: float
    cy: float
    r: float
    large_arc: bool
    sweep: bool
    start_angle_rad: float
    end_angle_rad: float
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["circular_arc"] = "circular_arc"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class CircleEntity:
    id: str
    layer: LayerName
    cx: float
    cy: float
    r: float
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["circle"] = "circle"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class EllipseEntity:
    id: str
    layer: LayerName
    cx: float
    cy: float
    rx: float
    ry: float
    rotation_rad: float
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["ellipse"] = "ellipse"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class QuadraticBezierEntity:
    id: str
    layer: LayerName
    from_pt: Point2D
    cp: Point2D
    to_pt: Point2D
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["quadratic_bezier"] = "quadratic_bezier"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class CubicBezierEntity:
    id: str
    layer: LayerName
    from_pt: Point2D
    cp1: Point2D
    cp2: Point2D
    to_pt: Point2D
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["cubic_bezier"] = "cubic_bezier"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class ContourEntity:
    id: str
    layer: LayerName
    closed: bool
    segments: list[ContourSegment]
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["contour"] = "contour"
    winding: Literal["ccw", "cw"] | None = None
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class CompoundPathEntity:
    id: str
    layer: LayerName
    fill_rule: Literal["evenodd", "nonzero"]
    subpaths: list[ContourEntity]
    manufacturing: GeometryManufacturingMetadata
    kind: Literal["compound_path"] = "compound_path"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class GlyphEntity:
    id: str
    layer: LayerName
    fill_rule: Literal["evenodd", "nonzero"]
    subpaths: list[ContourEntity]
    manufacturing: GeometryManufacturingMetadata
    text: str | None = None
    kind: Literal["glyph"] = "glyph"
    parent_id: str | None = None
    transform: Matrix2D | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class GroupEntity:
    id: str
    layer: LayerName
    transform: Matrix2D
    child_ids: list[str]
    manufacturing: GeometryManufacturingMetadata
    name: str | None = None
    kind: Literal["group"] = "group"
    parent_id: str | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


@dataclass
class InstanceEntity:
    id: str
    layer: LayerName
    source_id: str
    transform: Matrix2D
    manufacturing: GeometryManufacturingMetadata
    mirrored: bool = False
    tile_row: int | None = None
    tile_col: int | None = None
    kind: Literal["instance"] = "instance"
    parent_id: str | None = None
    source_region: SourceRegionRef | None = None
    confidence: float | None = None
    semantic: GeometrySemanticMetadata = field(default_factory=GeometrySemanticMetadata)


PrimitiveGeometryEntity = Union[
    LineEntity,
    CircularArcEntity,
    CircleEntity,
    EllipseEntity,
    QuadraticBezierEntity,
    CubicBezierEntity,
    ContourEntity,
    CompoundPathEntity,
    GlyphEntity,
]

GeometryEntity = Union[PrimitiveGeometryEntity, GroupEntity, InstanceEntity]


@dataclass
class GeometryRelationship:
    id: str
    type: RelationshipType
    source_id: str
    target_id: str
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class GeometryGroupRecord:
    id: str
    transform: Matrix2D
    entity_ids: list[str]
    name: str | None = None
    layer: LayerName | None = None


@dataclass
class VectorDocumentMetadata:
    resolved_mode: str | None = None
    is_line_art: bool = False
    hollow_text_detected: bool = False
    estimated_stroke_width_mm: float = 0.0
    symmetry_mode: str = "none"
    tile_repeat_applied: bool = False
    filtered_noise_count: int = 0
    auto_grid_detected: dict[str, Any] | None = None
    regional_analysis: dict[str, Any] | None = None


@dataclass
class VectorDocument:
    width_mm: float
    height_mm: float
    decimals: int = 3
    solid_contour: bool = False
    entities: list[GeometryEntity] = field(default_factory=list)
    root_ids: list[str] = field(default_factory=list)
    groups: list[GeometryGroupRecord] = field(default_factory=list)
    relationships: list[GeometryRelationship] = field(default_factory=list)
    metadata: VectorDocumentMetadata = field(default_factory=VectorDocumentMetadata)
    version: int = 1
    units: Literal["mm"] = "mm"


# ============================================================================
# Coordinate & Matrix Helpers
# ============================================================================


def format_coord_mm(val: float, decimals: int = 3) -> str:
    rounded = round(float(val), decimals)
    if rounded == 0.0:
        return "0"
    text = f"{rounded:.{decimals}f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def identity_matrix() -> Matrix2D:
    return (1.0, 0.0, 0.0, 1.0, 0.0, 0.0)


def is_identity_matrix(m: Matrix2D | None, eps: float = 1e-7) -> bool:
    if m is None:
        return True
    return (
        abs(m[0] - 1.0) <= eps
        and abs(m[1]) <= eps
        and abs(m[2]) <= eps
        and abs(m[3] - 1.0) <= eps
        and abs(m[4]) <= eps
        and abs(m[5]) <= eps
    )


def multiply_matrices(m1: Matrix2D, m2: Matrix2D) -> Matrix2D:
    return (
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    )


def translation_matrix(tx: float, ty: float) -> Matrix2D:
    return (1.0, 0.0, 0.0, 1.0, float(tx), float(ty))


def rotation_matrix(rad: float, cx: float = 0.0, cy: float = 0.0) -> Matrix2D:
    c = math.cos(rad)
    s = math.sin(rad)
    if cx == 0.0 and cy == 0.0:
        return (c, s, -s, c, 0.0, 0.0)
    return multiply_matrices(
        translation_matrix(cx, cy),
        multiply_matrices((c, s, -s, c, 0.0, 0.0), translation_matrix(-cx, -cy)),
    )


def scale_matrix(sx: float, sy: float | None = None) -> Matrix2D:
    eff_sy = sx if sy is None else sy
    return (float(sx), 0.0, 0.0, float(eff_sy), 0.0, 0.0)


def mirror_axis_matrix(
    flip_x: bool,
    flip_y: bool,
    width_mm: float,
    height_mm: float,
) -> Matrix2D:
    sx = -1.0 if flip_x else 1.0
    sy = -1.0 if flip_y else 1.0
    tx = width_mm if flip_x else 0.0
    ty = height_mm if flip_y else 0.0
    return (sx, 0.0, 0.0, sy, tx, ty)


def apply_matrix_to_point(pt: Point2D, m: Matrix2D) -> Point2D:
    return (
        m[0] * pt[0] + m[2] * pt[1] + m[4],
        m[1] * pt[0] + m[3] * pt[1] + m[5],
    )


def matrix_determinant(m: Matrix2D) -> float:
    return m[0] * m[3] - m[1] * m[2]


def matrix_has_odd_reflection(m: Matrix2D) -> bool:
    return matrix_determinant(m) < 0.0


def matrix_to_svg_transform(m: Matrix2D, decimals: int = 5) -> str:
    return "matrix(" + " ".join(format_coord_mm(v, decimals) for v in m) + ")"


def parse_svg_transform_attr(attr: str | None) -> Matrix2D:
    if not attr:
        return identity_matrix()
    cur = identity_matrix()
    for match in re.finditer(r"(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)", attr, re.IGNORECASE):
        fn = match.group(1).lower()
        nums_raw = [x for x in re.split(r"[\s,]+", match.group(2).strip()) if x]
        try:
            nums = [float(x) for x in nums_raw]
        except ValueError:
            continue
        nxt = identity_matrix()
        if fn == "matrix" and len(nums) >= 6:
            nxt = (nums[0], nums[1], nums[2], nums[3], nums[4], nums[5])
        elif fn == "translate" and len(nums) >= 1:
            nxt = translation_matrix(nums[0], nums[1] if len(nums) >= 2 else 0.0)
        elif fn == "scale" and len(nums) >= 1:
            nxt = scale_matrix(nums[0], nums[1] if len(nums) >= 2 else nums[0])
        elif fn == "rotate" and len(nums) >= 1:
            rad = math.radians(nums[0])
            cx = nums[1] if len(nums) >= 2 else 0.0
            cy = nums[2] if len(nums) >= 3 else 0.0
            nxt = rotation_matrix(rad, cx, cy)
        elif fn == "skewx" and len(nums) >= 1:
            nxt = (1.0, 0.0, math.tan(math.radians(nums[0])), 1.0, 0.0, 0.0)
        elif fn == "skewy" and len(nums) >= 1:
            nxt = (1.0, math.tan(math.radians(nums[0])), 0.0, 1.0, 0.0, 0.0)
        cur = multiply_matrices(cur, nxt)
    return cur


# ============================================================================
# Circular Arc Center & Sampling Geometry
# ============================================================================


def compute_circular_arc_center(
    x1: float,
    y1: float,
    r_in: float,
    large_arc: bool,
    sweep: bool,
    x2: float,
    y2: float,
) -> tuple[float, float, float, float, float]:
    dx = x2 - x1
    dy = y2 - y1
    chord = math.hypot(dx, dy)
    if chord < 1e-7:
        return x1, y1, max(0.0, r_in), 0.0, 0.0
    r = max(abs(r_in), chord * 0.5)
    mx = (x1 + x2) * 0.5
    my = (y1 + y2) * 0.5
    h = math.sqrt(max(0.0, r * r - chord * chord * 0.25))
    nx = -dy / chord
    ny = dx / chord
    c1 = (mx + h * nx, my + h * ny)
    c2 = (mx - h * nx, my - h * ny)
    cross1 = (x1 - c1[0]) * (y2 - c1[1]) - (y1 - c1[1]) * (x2 - c1[0])
    pick_c1 = (cross1 > 0 if sweep else cross1 < 0) if not large_arc else (cross1 < 0 if sweep else cross1 > 0)
    center = c1 if pick_c1 else c2
    start_ang = math.atan2(y1 - center[1], x1 - center[0])
    end_ang = math.atan2(y2 - center[1], x2 - center[0])
    return center[0], center[1], r, start_ang, end_ang


def build_circular_arc_segment(
    from_pt: Point2D,
    to_pt: Point2D,
    r: float,
    large_arc: bool,
    sweep: bool,
    cx: float | None = None,
    cy: float | None = None,
) -> CircularArcSegment:
    if cx is not None and cy is not None and math.isfinite(cx) and math.isfinite(cy):
        r_est = max(
            r,
            0.5 * (math.hypot(from_pt[0] - cx, from_pt[1] - cy) + math.hypot(to_pt[0] - cx, to_pt[1] - cy)),
        )
        return CircularArcSegment(
            from_pt=from_pt,
            to_pt=to_pt,
            cx=cx,
            cy=cy,
            r=r_est if r_est > 1e-6 else r,
            large_arc=large_arc,
            sweep=sweep,
            start_angle_rad=math.atan2(from_pt[1] - cy, from_pt[0] - cx),
            end_angle_rad=math.atan2(to_pt[1] - cy, to_pt[0] - cx),
        )
    scx, scy, sr, sang, eang = compute_circular_arc_center(
        from_pt[0], from_pt[1], r, large_arc, sweep, to_pt[0], to_pt[1]
    )
    return CircularArcSegment(
        from_pt=from_pt,
        to_pt=to_pt,
        cx=scx,
        cy=scy,
        r=sr,
        large_arc=large_arc,
        sweep=sweep,
        start_angle_rad=sang,
        end_angle_rad=eang,
    )


def get_circular_arc_sweep_rad(seg: CircularArcSegment) -> float:
    d = seg.end_angle_rad - seg.start_angle_rad
    if seg.sweep:
        while d <= 0.0:
            d += math.pi * 2.0
        if not seg.large_arc and d > math.pi + 1e-4:
            d -= math.pi * 2.0
    else:
        while d >= 0.0:
            d -= math.pi * 2.0
        if not seg.large_arc and d < -math.pi - 1e-4:
            d += math.pi * 2.0
    return d


def sample_circular_arc_points(seg: CircularArcSegment, steps: int = 16) -> list[Point2D]:
    sweep_rad = get_circular_arc_sweep_rad(seg)
    count = max(2, min(64, max(steps, math.ceil((abs(sweep_rad) * seg.r) / 0.5))))
    pts: list[Point2D] = []
    for i in range(1, count):
        t = seg.start_angle_rad + sweep_rad * (float(i) / float(count))
        pts.append((seg.cx + seg.r * math.cos(t), seg.cy + seg.r * math.sin(t)))
    pts.append(seg.to_pt)
    return pts


def sample_quadratic_bezier_points(seg: QuadraticBezierSegment, steps: int = 12) -> list[Point2D]:
    pts: list[Point2D] = []
    for i in range(1, steps + 1):
        u = float(i) / float(steps)
        m = 1.0 - u
        pts.append((
            m * m * seg.from_pt[0] + 2.0 * m * u * seg.cp[0] + u * u * seg.to_pt[0],
            m * m * seg.from_pt[1] + 2.0 * m * u * seg.cp[1] + u * u * seg.to_pt[1],
        ))
    return pts


def sample_cubic_bezier_points(seg: CubicBezierSegment, steps: int = 14) -> list[Point2D]:
    pts: list[Point2D] = []
    for i in range(1, steps + 1):
        u = float(i) / float(steps)
        m = 1.0 - u
        pts.append((
            m**3 * seg.from_pt[0]
            + 3.0 * m * m * u * seg.cp1[0]
            + 3.0 * m * u * u * seg.cp2[0]
            + u**3 * seg.to_pt[0],
            m**3 * seg.from_pt[1]
            + 3.0 * m * m * u * seg.cp1[1]
            + 3.0 * m * u * u * seg.cp2[1]
            + u**3 * seg.to_pt[1],
        ))
    return pts


def sample_contour_to_points(contour: ContourEntity, curve_steps: int = 14) -> list[Point2D]:
    if not contour.segments:
        return []
    pts: list[Point2D] = [contour.segments[0].from_pt]
    for seg in contour.segments:
        if isinstance(seg, LineSegment):
            pts.append(seg.to_pt)
        elif isinstance(seg, CircularArcSegment):
            pts.extend(sample_circular_arc_points(seg, curve_steps))
        elif isinstance(seg, QuadraticBezierSegment):
            pts.extend(sample_quadratic_bezier_points(seg, curve_steps))
        else:
            pts.extend(sample_cubic_bezier_points(seg, curve_steps))
    deduped: list[Point2D] = []
    for p in pts:
        if not deduped or math.hypot(p[0] - deduped[-1][0], p[1] - deduped[-1][1]) > 1e-4:
            deduped.append(p)
    if (
        contour.closed
        and len(deduped) > 1
        and math.hypot(deduped[0][0] - deduped[-1][0], deduped[0][1] - deduped[-1][1]) <= 1e-4
    ):
        deduped.pop()
    return deduped


# ============================================================================
# SVG Path `d` <-> Canonical ContourSegment[]
# ============================================================================


def contour_segments_to_svg_d(
    segments: list[ContourSegment],
    closed: bool,
    decimals: int = 3,
) -> str:
    if not segments:
        return ""
    start = segments[0].from_pt
    cur_fx = format_coord_mm(start[0], decimals)
    cur_fy = format_coord_mm(start[1], decimals)
    start_fx, start_fy = cur_fx, cur_fy
    cmds = [f"M{cur_fx} {cur_fy}"]

    for i, seg in enumerate(segments):
        is_final_close = (
            closed
            and i == len(segments) - 1
            and isinstance(seg, LineSegment)
            and format_coord_mm(seg.to_pt[0], decimals) == start_fx
            and format_coord_mm(seg.to_pt[1], decimals) == start_fy
        )
        if is_final_close:
            continue

        if isinstance(seg, LineSegment):
            nx = format_coord_mm(seg.to_pt[0], decimals)
            ny = format_coord_mm(seg.to_pt[1], decimals)
            if nx == cur_fx and ny == cur_fy:
                continue
            if ny == cur_fy:
                cmds.append(f"H{nx}")
            elif nx == cur_fx:
                cmds.append(f"V{ny}")
            else:
                cmds.append(f"L{nx} {ny}")
            cur_fx, cur_fy = nx, ny
        elif isinstance(seg, CircularArcSegment):
            r_str = format_coord_mm(seg.r, decimals)
            ex = format_coord_mm(seg.to_pt[0], decimals)
            ey = format_coord_mm(seg.to_pt[1], decimals)
            large = 1 if seg.large_arc else 0
            sweep = 1 if seg.sweep else 0
            cmds.append(f"A{r_str} {r_str} 0 {large} {sweep} {ex} {ey}")
            cur_fx, cur_fy = ex, ey
        elif isinstance(seg, QuadraticBezierSegment):
            qx = format_coord_mm(seg.cp[0], decimals)
            qy = format_coord_mm(seg.cp[1], decimals)
            ex = format_coord_mm(seg.to_pt[0], decimals)
            ey = format_coord_mm(seg.to_pt[1], decimals)
            cmds.append(f"Q{qx} {qy} {ex} {ey}")
            cur_fx, cur_fy = ex, ey
        else:
            x1 = format_coord_mm(seg.cp1[0], decimals)
            y1 = format_coord_mm(seg.cp1[1], decimals)
            x2 = format_coord_mm(seg.cp2[0], decimals)
            y2 = format_coord_mm(seg.cp2[1], decimals)
            ex = format_coord_mm(seg.to_pt[0], decimals)
            ey = format_coord_mm(seg.to_pt[1], decimals)
            cmds.append(f"C{x1} {y1} {x2} {y2} {ex} {ey}")
            cur_fx, cur_fy = ex, ey

    if closed:
        cmds.append("Z")
    return "".join(cmds)


def svg_path_d_to_subpaths(d: str) -> list[tuple[list[ContourSegment], bool]]:
    tokens = re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?", str(d))
    if not tokens:
        return []
    subpaths: list[tuple[list[ContourSegment], bool]] = []
    segments: list[ContourSegment] = []
    i = 0
    cmd = ""
    cx = cy = sx = sy = 0.0
    last_cubic_cp: Point2D | None = None
    last_quad_cp: Point2D | None = None

    def flush(closed: bool) -> None:
        nonlocal segments
        if segments:
            subpaths.append((segments, closed))
        segments = []

    while i < len(tokens):
        t = tokens[i]
        if len(t) == 1 and t.isalpha():
            cmd = t
            i += 1
            if cmd in ("Z", "z"):
                if math.hypot(sx - cx, sy - cy) > 1e-6:
                    segments.append(LineSegment(from_pt=(cx, cy), to_pt=(sx, sy)))
                cx, cy = sx, sy
                last_cubic_cp = None
                last_quad_cp = None
                flush(True)
            continue

        is_rel = cmd == cmd.lower()
        uc = cmd.upper()

        if uc == "M":
            if segments:
                flush(False)
            nx = float(tokens[i]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            i += 2
            cx = sx = nx
            cy = sy = ny
            last_cubic_cp = None
            last_quad_cp = None
            cmd = "l" if is_rel else "L"
        elif uc == "L":
            nx = float(tokens[i]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            i += 2
            if math.hypot(nx - cx, ny - cy) > 1e-7:
                segments.append(LineSegment(from_pt=(cx, cy), to_pt=(nx, ny)))
            cx, cy = nx, ny
            last_cubic_cp = None
            last_quad_cp = None
        elif uc == "H":
            nx = float(tokens[i]) + (cx if is_rel else 0.0)
            i += 1
            if abs(nx - cx) > 1e-7:
                segments.append(LineSegment(from_pt=(cx, cy), to_pt=(nx, cy)))
            cx = nx
            last_cubic_cp = None
            last_quad_cp = None
        elif uc == "V":
            ny = float(tokens[i]) + (cy if is_rel else 0.0)
            i += 1
            if abs(ny - cy) > 1e-7:
                segments.append(LineSegment(from_pt=(cx, cy), to_pt=(cx, ny)))
            cy = ny
            last_cubic_cp = None
            last_quad_cp = None
        elif uc == "A":
            rx = abs(float(tokens[i]))
            ry = abs(float(tokens[i + 1]))
            _rot = float(tokens[i + 2])
            large = float(tokens[i + 3]) != 0.0
            sweep = float(tokens[i + 4]) != 0.0
            nx = float(tokens[i + 5]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 6]) + (cy if is_rel else 0.0)
            i += 7
            if rx > 1e-6 and ry > 1e-6:
                r = (rx + ry) * 0.5 if abs(rx - ry) <= max(1e-3, rx * 0.02) else max(rx, ry)
                segments.append(
                    build_circular_arc_segment(
                        from_pt=(cx, cy),
                        to_pt=(nx, ny),
                        r=r,
                        large_arc=large,
                        sweep=sweep,
                    )
                )
            elif math.hypot(nx - cx, ny - cy) > 1e-7:
                segments.append(LineSegment(from_pt=(cx, cy), to_pt=(nx, ny)))
            cx, cy = nx, ny
            last_cubic_cp = None
            last_quad_cp = None
        elif uc == "C":
            x1 = float(tokens[i]) + (cx if is_rel else 0.0)
            y1 = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            x2 = float(tokens[i + 2]) + (cx if is_rel else 0.0)
            y2 = float(tokens[i + 3]) + (cy if is_rel else 0.0)
            nx = float(tokens[i + 4]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 5]) + (cy if is_rel else 0.0)
            i += 6
            segments.append(
                CubicBezierSegment(from_pt=(cx, cy), cp1=(x1, y1), cp2=(x2, y2), to_pt=(nx, ny))
            )
            last_cubic_cp = (x2, y2)
            last_quad_cp = None
            cx, cy = nx, ny
        elif uc == "S":
            x1 = (2.0 * cx - last_cubic_cp[0]) if last_cubic_cp else cx
            y1 = (2.0 * cy - last_cubic_cp[1]) if last_cubic_cp else cy
            x2 = float(tokens[i]) + (cx if is_rel else 0.0)
            y2 = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            nx = float(tokens[i + 2]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 3]) + (cy if is_rel else 0.0)
            i += 4
            segments.append(
                CubicBezierSegment(from_pt=(cx, cy), cp1=(x1, y1), cp2=(x2, y2), to_pt=(nx, ny))
            )
            last_cubic_cp = (x2, y2)
            last_quad_cp = None
            cx, cy = nx, ny
        elif uc == "Q":
            qx = float(tokens[i]) + (cx if is_rel else 0.0)
            qy = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            nx = float(tokens[i + 2]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 3]) + (cy if is_rel else 0.0)
            i += 4
            segments.append(QuadraticBezierSegment(from_pt=(cx, cy), cp=(qx, qy), to_pt=(nx, ny)))
            last_quad_cp = (qx, qy)
            last_cubic_cp = None
            cx, cy = nx, ny
        elif uc == "T":
            qx = (2.0 * cx - last_quad_cp[0]) if last_quad_cp else cx
            qy = (2.0 * cy - last_quad_cp[1]) if last_quad_cp else cy
            nx = float(tokens[i]) + (cx if is_rel else 0.0)
            ny = float(tokens[i + 1]) + (cy if is_rel else 0.0)
            i += 2
            segments.append(QuadraticBezierSegment(from_pt=(cx, cy), cp=(qx, qy), to_pt=(nx, ny)))
            last_quad_cp = (qx, qy)
            last_cubic_cp = None
            cx, cy = nx, ny
        else:
            i += 1

    if segments:
        flush(False)
    return subpaths


# ============================================================================
# Non-Destructive Affine Transform Helpers & Resolution
# ============================================================================


def transform_contour_segment(
    seg: ContourSegment,
    m: Matrix2D,
    odd_reflection: bool | None = None,
) -> ContourSegment:
    odd = matrix_has_odd_reflection(m) if odd_reflection is None else odd_reflection
    if isinstance(seg, LineSegment):
        return LineSegment(
            from_pt=apply_matrix_to_point(seg.from_pt, m),
            to_pt=apply_matrix_to_point(seg.to_pt, m),
        )
    if isinstance(seg, CircularArcSegment):
        from_pt = apply_matrix_to_point(seg.from_pt, m)
        to_pt = apply_matrix_to_point(seg.to_pt, m)
        center = apply_matrix_to_point((seg.cx, seg.cy), m)
        sx = math.hypot(m[0], m[1])
        sy = math.hypot(m[2], m[3])
        return build_circular_arc_segment(
            from_pt=from_pt,
            to_pt=to_pt,
            r=seg.r * ((sx + sy) * 0.5),
            large_arc=seg.large_arc,
            sweep=(not seg.sweep) if odd else seg.sweep,
            cx=center[0],
            cy=center[1],
        )
    if isinstance(seg, QuadraticBezierSegment):
        return QuadraticBezierSegment(
            from_pt=apply_matrix_to_point(seg.from_pt, m),
            cp=apply_matrix_to_point(seg.cp, m),
            to_pt=apply_matrix_to_point(seg.to_pt, m),
        )
    return CubicBezierSegment(
        from_pt=apply_matrix_to_point(seg.from_pt, m),
        cp1=apply_matrix_to_point(seg.cp1, m),
        cp2=apply_matrix_to_point(seg.cp2, m),
        to_pt=apply_matrix_to_point(seg.to_pt, m),
    )


def transform_primitive_entity(
    ent: PrimitiveGeometryEntity,
    m: Matrix2D,
    new_id: str | None = None,
) -> PrimitiveGeometryEntity:
    odd = matrix_has_odd_reflection(m)
    eid = new_id if new_id is not None else ent.id
    if isinstance(ent, LineEntity):
        return LineEntity(
            id=eid,
            layer=ent.layer,
            from_pt=apply_matrix_to_point(ent.from_pt, m),
            to_pt=apply_matrix_to_point(ent.to_pt, m),
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, CircularArcEntity):
        tr = transform_contour_segment(
            CircularArcSegment(
                from_pt=ent.from_pt,
                to_pt=ent.to_pt,
                cx=ent.cx,
                cy=ent.cy,
                r=ent.r,
                large_arc=ent.large_arc,
                sweep=ent.sweep,
                start_angle_rad=ent.start_angle_rad,
                end_angle_rad=ent.end_angle_rad,
            ),
            m,
            odd,
        )
        assert isinstance(tr, CircularArcSegment)
        return CircularArcEntity(
            id=eid,
            layer=ent.layer,
            from_pt=tr.from_pt,
            to_pt=tr.to_pt,
            cx=tr.cx,
            cy=tr.cy,
            r=tr.r,
            large_arc=tr.large_arc,
            sweep=tr.sweep,
            start_angle_rad=tr.start_angle_rad,
            end_angle_rad=tr.end_angle_rad,
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, CircleEntity):
        c = apply_matrix_to_point((ent.cx, ent.cy), m)
        sx = math.hypot(m[0], m[1])
        sy = math.hypot(m[2], m[3])
        return CircleEntity(
            id=eid,
            layer=ent.layer,
            cx=c[0],
            cy=c[1],
            r=ent.r * ((sx + sy) * 0.5),
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, EllipseEntity):
        c = apply_matrix_to_point((ent.cx, ent.cy), m)
        sx = math.hypot(m[0], m[1])
        sy = math.hypot(m[2], m[3])
        rot_delta = math.atan2(m[1], m[0])
        return EllipseEntity(
            id=eid,
            layer=ent.layer,
            cx=c[0],
            cy=c[1],
            rx=ent.rx * sx,
            ry=ent.ry * sy,
            rotation_rad=(-ent.rotation_rad if odd else ent.rotation_rad) + rot_delta,
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, QuadraticBezierEntity):
        return QuadraticBezierEntity(
            id=eid,
            layer=ent.layer,
            from_pt=apply_matrix_to_point(ent.from_pt, m),
            cp=apply_matrix_to_point(ent.cp, m),
            to_pt=apply_matrix_to_point(ent.to_pt, m),
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, CubicBezierEntity):
        return CubicBezierEntity(
            id=eid,
            layer=ent.layer,
            from_pt=apply_matrix_to_point(ent.from_pt, m),
            cp1=apply_matrix_to_point(ent.cp1, m),
            cp2=apply_matrix_to_point(ent.cp2, m),
            to_pt=apply_matrix_to_point(ent.to_pt, m),
            manufacturing=ent.manufacturing,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, ContourEntity):
        winding = ("cw" if ent.winding == "ccw" else "ccw") if (odd and ent.winding) else ent.winding
        return ContourEntity(
            id=eid,
            layer=ent.layer,
            closed=ent.closed,
            segments=[transform_contour_segment(s, m, odd) for s in ent.segments],
            manufacturing=ent.manufacturing,
            winding=winding,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    if isinstance(ent, GlyphEntity):
        return GlyphEntity(
            id=eid,
            layer=ent.layer,
            fill_rule=ent.fill_rule,
            subpaths=[
                transform_primitive_entity(sp, m, f"{eid}-sp{idx + 1}")  # type: ignore[misc]
                for idx, sp in enumerate(ent.subpaths)
            ],
            manufacturing=ent.manufacturing,
            text=ent.text,
            parent_id=ent.parent_id,
            source_region=ent.source_region,
            confidence=ent.confidence,
            semantic=ent.semantic,
        )
    return CompoundPathEntity(
        id=eid,
        layer=ent.layer,
        fill_rule=ent.fill_rule,
        subpaths=[
            transform_primitive_entity(sp, m, f"{eid}-sp{idx + 1}")  # type: ignore[misc]
            for idx, sp in enumerate(ent.subpaths)
        ],
        manufacturing=ent.manufacturing,
        parent_id=ent.parent_id,
        source_region=ent.source_region,
        confidence=ent.confidence,
        semantic=ent.semantic,
    )


def resolve_world_primitives(doc: VectorDocument) -> list[PrimitiveGeometryEntity]:
    entity_map: dict[str, GeometryEntity] = {e.id: e for e in doc.entities}
    out: list[PrimitiveGeometryEntity] = []

    def visit(
        ent: GeometryEntity,
        acc_m: Matrix2D,
        inherited_layer: LayerName | None = None,
        depth: int = 0,
        suffix: str = "",
    ) -> None:
        if depth > 16:
            return
        local_m = ent.transform if ent.transform is not None else identity_matrix()
        world_m = multiply_matrices(acc_m, local_m)

        if isinstance(ent, GroupEntity):
            for cid in ent.child_ids:
                child = entity_map.get(cid)
                if child is not None:
                    visit(child, world_m, child.layer or inherited_layer, depth + 1, suffix)
            return

        if isinstance(ent, InstanceEntity):
            target = entity_map.get(ent.source_id)
            if target is not None:
                visit(
                    target,
                    world_m,
                    ent.layer or target.layer or inherited_layer,
                    depth + 1,
                    f"{suffix}__inst_{ent.id}",
                )
            return

        eff_layer: LayerName = inherited_layer or ent.layer
        nid = f"{ent.id}{suffix}" if suffix else ent.id
        if is_identity_matrix(world_m):
            if suffix or eff_layer != ent.layer:
                cloned = transform_primitive_entity(ent, identity_matrix(), nid)
                cloned.layer = eff_layer
                out.append(cloned)
            else:
                out.append(ent)
        else:
            cloned = transform_primitive_entity(ent, world_m, nid)
            cloned.layer = eff_layer
            out.append(cloned)

    if doc.root_ids:
        for rid in doc.root_ids:
            root_ent = entity_map.get(rid)
            if root_ent is not None:
                visit(root_ent, identity_matrix())
    else:
        for ent in doc.entities:
            if not ent.parent_id:
                visit(ent, identity_matrix())

    return out


# ============================================================================
# Bounds, Statistics & Relationship Discovery
# ============================================================================


def _expand_arc_bounds(seg: CircularArcSegment, record: Any) -> None:
    record(seg.from_pt[0], seg.from_pt[1])
    record(seg.to_pt[0], seg.to_pt[1])
    sweep = get_circular_arc_sweep_rad(seg)
    for ang in (0.0, math.pi * 0.5, math.pi, math.pi * 1.5):
        diff = ang - seg.start_angle_rad
        if sweep >= 0.0:
            while diff < 0.0:
                diff += math.pi * 2.0
            if diff <= sweep + 1e-6:
                record(seg.cx + seg.r * math.cos(ang), seg.cy + seg.r * math.sin(ang))
        else:
            while diff > 0.0:
                diff -= math.pi * 2.0
            if diff >= sweep - 1e-6:
                record(seg.cx + seg.r * math.cos(ang), seg.cy + seg.r * math.sin(ang))


def compute_contour_bounds_mm(contour: ContourEntity) -> tuple[float, float, float, float, float, float, float]:
    """Returns (min_x, min_y, max_x, max_y, cx, cy, area_approx)."""
    min_x = min_y = float("inf")
    max_x = max_y = float("-inf")

    def rec(x: float, y: float) -> None:
        nonlocal min_x, min_y, max_x, max_y
        if not (math.isfinite(x) and math.isfinite(y)):
            return
        min_x = min(min_x, x)
        max_x = max(max_x, x)
        min_y = min(min_y, y)
        max_y = max(max_y, y)

    for seg in contour.segments:
        rec(seg.from_pt[0], seg.from_pt[1])
        rec(seg.to_pt[0], seg.to_pt[1])
        if isinstance(seg, CircularArcSegment):
            _expand_arc_bounds(seg, rec)
        elif isinstance(seg, QuadraticBezierSegment):
            for p in sample_quadratic_bezier_points(seg, 8):
                rec(p[0], p[1])
        elif isinstance(seg, CubicBezierSegment):
            for p in sample_cubic_bezier_points(seg, 8):
                rec(p[0], p[1])

    if not math.isfinite(min_x):
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    pts = sample_contour_to_points(contour, 8)
    area = 0.0
    if len(pts) >= 3 and contour.closed:
        for i in range(len(pts)):
            a = pts[i]
            b = pts[(i + 1) % len(pts)]
            area += a[0] * b[1] - b[0] * a[1]
    return min_x, min_y, max_x, max_y, (min_x + max_x) * 0.5, (min_y + max_y) * 0.5, abs(area) * 0.5


def compute_primitive_bounds_mm(ent: PrimitiveGeometryEntity) -> tuple[float, float, float, float, float, float, float]:
    if isinstance(ent, CircleEntity):
        return (
            ent.cx - ent.r,
            ent.cy - ent.r,
            ent.cx + ent.r,
            ent.cy + ent.r,
            ent.cx,
            ent.cy,
            math.pi * ent.r * ent.r,
        )
    if isinstance(ent, EllipseEntity):
        ux, uy = ent.rx * math.cos(ent.rotation_rad), ent.rx * math.sin(ent.rotation_rad)
        vx, vy = -ent.ry * math.sin(ent.rotation_rad), ent.ry * math.cos(ent.rotation_rad)
        hx, hy = math.hypot(ux, vx), math.hypot(uy, vy)
        return (
            ent.cx - hx,
            ent.cy - hy,
            ent.cx + hx,
            ent.cy + hy,
            ent.cx,
            ent.cy,
            math.pi * ent.rx * ent.ry,
        )
    if isinstance(ent, LineEntity):
        x0, x1 = min(ent.from_pt[0], ent.to_pt[0]), max(ent.from_pt[0], ent.to_pt[0])
        y0, y1 = min(ent.from_pt[1], ent.to_pt[1]), max(ent.from_pt[1], ent.to_pt[1])
        return x0, y0, x1, y1, (x0 + x1) * 0.5, (y0 + y1) * 0.5, 0.0
    if isinstance(ent, CircularArcEntity):
        min_x = min_y = float("inf")
        max_x = max_y = float("-inf")

        def rec(x: float, y: float) -> None:
            nonlocal min_x, min_y, max_x, max_y
            min_x, max_x = min(min_x, x), max(max_x, x)
            min_y, max_y = min(min_y, y), max(max_y, y)

        _expand_arc_bounds(
            CircularArcSegment(
                from_pt=ent.from_pt,
                to_pt=ent.to_pt,
                cx=ent.cx,
                cy=ent.cy,
                r=ent.r,
                large_arc=ent.large_arc,
                sweep=ent.sweep,
                start_angle_rad=ent.start_angle_rad,
                end_angle_rad=ent.end_angle_rad,
            ),
            rec,
        )
        return min_x, min_y, max_x, max_y, (min_x + max_x) * 0.5, (min_y + max_y) * 0.5, 0.0
    if isinstance(ent, (QuadraticBezierEntity, CubicBezierEntity)):
        pts = (
            [ent.from_pt, *sample_quadratic_bezier_points(QuadraticBezierSegment(ent.from_pt, ent.cp, ent.to_pt), 10)]
            if isinstance(ent, QuadraticBezierEntity)
            else [ent.from_pt, *sample_cubic_bezier_points(CubicBezierSegment(ent.from_pt, ent.cp1, ent.cp2, ent.to_pt), 12)]
        )
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        x0, x1, y0, y1 = min(xs), max(xs), min(ys), max(ys)
        return x0, y0, x1, y1, (x0 + x1) * 0.5, (y0 + y1) * 0.5, 0.0
    if isinstance(ent, ContourEntity):
        return compute_contour_bounds_mm(ent)

    min_x = min_y = float("inf")
    max_x = max_y = float("-inf")
    area_approx = 0.0
    for sp in ent.subpaths:
        b = compute_contour_bounds_mm(sp)
        min_x, min_y = min(min_x, b[0]), min(min_y, b[1])
        max_x, max_y = max(max_x, b[2]), max(max_y, b[3])
        area_approx = max(area_approx, b[6])
    if not math.isfinite(min_x):
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    return min_x, min_y, max_x, max_y, (min_x + max_x) * 0.5, (min_y + max_y) * 0.5, area_approx


def count_document_primitives(doc: VectorDocument) -> dict[str, int]:
    outer_count = hole_count = feature_count = 0
    line_count = circle_count = arc_count = bezier_count = 0

    def count_contour(c: ContourEntity) -> None:
        nonlocal line_count, arc_count, bezier_count
        for seg in c.segments:
            if isinstance(seg, LineSegment):
                line_count += 1
            elif isinstance(seg, CircularArcSegment):
                arc_count += 1
            else:
                bezier_count += 1

    for ent in resolve_world_primitives(doc):
        if ent.layer in ("outer_perimeter", "outer_profile"):
            outer_count += 1
        elif ent.layer in ("inner_pockets", "holes"):
            hole_count += 1
        else:
            feature_count += 1

        if isinstance(ent, (CircleEntity, EllipseEntity)):
            circle_count += 1
        elif isinstance(ent, LineEntity):
            line_count += 1
        elif isinstance(ent, CircularArcEntity):
            arc_count += 1
        elif isinstance(ent, (QuadraticBezierEntity, CubicBezierEntity)):
            bezier_count += 1
        elif isinstance(ent, ContourEntity):
            count_contour(ent)
        else:
            for si, sp in enumerate(ent.subpaths):
                if si > 0 and ent.fill_rule == "evenodd":
                    hole_count += 1
                count_contour(sp)

    return {
        "outer_count": outer_count,
        "hole_count": hole_count,
        "feature_count": feature_count,
        "line_count": line_count,
        "circle_count": circle_count,
        "arc_count": arc_count,
        "bezier_count": bezier_count,
    }


def populate_document_relationships(
    doc: VectorDocument,
    existing: list[GeometryRelationship] | None = None,
) -> list[GeometryRelationship]:
    rels: list[GeometryRelationship] = list(existing or [])
    seen: set[str] = {f"{r.type}:{r.source_id}->{r.target_id}" for r in rels}
    seq = len(rels) + 1

    def push_rel(
        rtype: RelationshipType,
        src_id: str,
        tgt_id: str,
        meta: dict[str, Any] | None = None,
    ) -> None:
        nonlocal seq
        if src_id == tgt_id and rtype not in ("perpendicular", "tangent"):
            return
        seg_key = f":{meta.get('seg_a')}-{meta.get('seg_b')}" if meta and "seg_a" in meta else ""
        key = f"{rtype}:{src_id}->{tgt_id}{seg_key}"
        if key in seen:
            return
        seen.add(key)
        rels.append(GeometryRelationship(id=f"rel-{seq}", type=rtype, source_id=src_id, target_id=tgt_id, metadata=meta or {}))
        seq += 1

    for ent in doc.entities:
        if ent.parent_id:
            push_rel("parent_child", ent.parent_id, ent.id)
        if isinstance(ent, GroupEntity):
            for cid in ent.child_ids:
                push_rel("parent_child", ent.id, cid)
        elif isinstance(ent, InstanceEntity):
            inst_meta: dict[str, Any] = {}
            if ent.mirrored:
                inst_meta["mirrored"] = True
            if ent.tile_row is not None:
                inst_meta["tile_row"] = ent.tile_row
            if ent.tile_col is not None:
                inst_meta["tile_col"] = ent.tile_col
            push_rel("instance_of", ent.id, ent.source_id, inst_meta)
            push_rel("mirrored" if ent.mirrored else "repeated", ent.id, ent.source_id)
        elif isinstance(ent, (CompoundPathEntity, GlyphEntity)) and len(ent.subpaths) > 1:
            parent_sp = ent.subpaths[0]
            for sp in ent.subpaths[1:]:
                push_rel("hole_of", sp.id, parent_sp.id)
        if ent.semantic.symmetry_origin_id:
            push_rel("mirrored", ent.id, ent.semantic.symmetry_origin_id)
        if ent.semantic.repeated_group_id:
            push_rel("equal_geometry", ent.id, ent.semantic.repeated_group_id)

    prims = resolve_world_primitives(doc)
    for ent in prims:
        if not isinstance(ent, ContourEntity) or len(ent.segments) < 2:
            continue
        segs = ent.segments
        for i in range(len(segs)):
            if not ent.closed and i == len(segs) - 1:
                continue
            a = segs[i]
            b = segs[(i + 1) % len(segs)]
            if math.hypot(a.to_pt[0] - b.from_pt[0], a.to_pt[1] - b.from_pt[1]) <= 0.05:
                if isinstance(a, LineSegment) and isinstance(b, LineSegment):
                    la = math.hypot(a.to_pt[0] - a.from_pt[0], a.to_pt[1] - a.from_pt[1])
                    lb = math.hypot(b.to_pt[0] - b.from_pt[0], b.to_pt[1] - b.from_pt[1])
                    if la > 1e-4 and lb > 1e-4:
                        dot = (
                            (a.to_pt[0] - a.from_pt[0]) * (b.to_pt[0] - b.from_pt[0])
                            + (a.to_pt[1] - a.from_pt[1]) * (b.to_pt[1] - b.from_pt[1])
                        ) / (la * lb)
                        if abs(dot) <= 0.03:
                            push_rel("perpendicular", ent.id, ent.id, {"seg_a": i, "seg_b": (i + 1) % len(segs)})
                elif (isinstance(a, LineSegment) and isinstance(b, CircularArcSegment)) or (
                    isinstance(a, CircularArcSegment) and isinstance(b, LineSegment)
                ):
                    line_seg = a if isinstance(a, LineSegment) else b
                    arc_seg = a if isinstance(a, CircularArcSegment) else b
                    assert isinstance(line_seg, LineSegment) and isinstance(arc_seg, CircularArcSegment)
                    line_len = math.hypot(line_seg.to_pt[0] - line_seg.from_pt[0], line_seg.to_pt[1] - line_seg.from_pt[1])
                    if line_len > 1e-4 and arc_seg.r > 1e-4:
                        lx = (line_seg.to_pt[0] - line_seg.from_pt[0]) / line_len
                        ly = (line_seg.to_pt[1] - line_seg.from_pt[1]) / line_len
                        touch = arc_seg.from_pt if isinstance(a, LineSegment) else arc_seg.to_pt
                        sdir = 1.0 if arc_seg.sweep else -1.0
                        rx = touch[0] - arc_seg.cx
                        ry = touch[1] - arc_seg.cy
                        r_len = math.hypot(rx, ry) or 1.0
                        tx = (-sdir * ry) / r_len
                        ty = (sdir * rx) / r_len
                        if abs(lx * tx + ly * ty) >= 0.94:
                            push_rel("tangent", ent.id, ent.id, {"seg_a": i, "seg_b": (i + 1) % len(segs)})

    circles = [e for e in prims if isinstance(e, CircleEntity)][:64]
    for i in range(len(circles)):
        for j in range(i + 1, len(circles)):
            c1, c2 = circles[i], circles[j]
            if math.hypot(c1.cx - c2.cx, c1.cy - c2.cy) <= 0.08:
                push_rel("concentric", c1.id, c2.id)
            if abs(c1.r - c2.r) <= 0.04:
                push_rel("equal_geometry", c1.id, c2.id)

    closed_bounds = [
        (e, compute_primitive_bounds_mm(e))
        for e in prims
        if e.layer in ("outer_perimeter", "outer_profile", "inner_pockets", "holes")
    ][:128]
    closed_bounds.sort(key=lambda item: item[1][6], reverse=True)
    for i, (inner_ent, ib) in enumerate(closed_bounds):
        if inner_ent.layer not in ("inner_pockets", "holes"):
            continue
        for j in range(i - 1, -1, -1):
            outer_ent, ob = closed_bounds[j]
            if (
                ib[0] >= ob[0] - 0.1
                and ib[2] <= ob[2] + 0.1
                and ib[1] >= ob[1] - 0.1
                and ib[3] <= ob[3] + 0.1
                and ob[6] > ib[6] * 1.05
            ):
                push_rel("hole_of", inner_ent.id, outer_ent.id)
                break

    return rels


# ============================================================================
# Document Builders & CncCircle/CncPath Conversion
# ============================================================================


def layer_to_operation_type(layer: LayerName) -> Literal["cut_outer", "cut_inner", "score"]:
    if layer in ("outer_perimeter", "outer_profile"):
        return "cut_outer"
    if layer in ("inner_pockets", "holes"):
        return "cut_inner"
    return "score"


def create_circle_entity(
    eid: str,
    cx: float,
    cy: float,
    r: float,
    layer: LayerName,
    *,
    fill: str | None = None,
    stroke: str | None = None,
    dashed: bool = False,
    is_typography: bool = False,
    confidence: float | None = None,
    source_region: SourceRegionRef | None = None,
) -> CircleEntity:
    op_type = layer_to_operation_type(layer)
    role: SemanticRole = (
        "outer_boundary" if op_type == "cut_outer" else "hole" if op_type == "cut_inner" else "score"
    )
    return CircleEntity(
        id=eid,
        layer=layer,
        cx=cx,
        cy=cy,
        r=r,
        confidence=confidence,
        source_region=source_region,
        semantic=GeometrySemanticMetadata(role=role, is_typography=is_typography, dashed=dashed),
        manufacturing=GeometryManufacturingMetadata(
            layer=layer,
            operation_type=op_type,
            fill=fill,
            stroke=stroke,
            dashed=dashed,
            kerf_side="outside" if op_type == "cut_outer" else "inside" if op_type == "cut_inner" else "center",
        ),
    )


def create_contour_or_compound_from_d(
    eid: str,
    d: str,
    layer: LayerName,
    *,
    fill: str | None = None,
    fill_rule: Literal["evenodd", "nonzero"] | None = None,
    stroke: str | None = None,
    stroke_width: str | None = None,
    dashed: bool = False,
    is_typography: bool = False,
    confidence: float | None = None,
    source_region: SourceRegionRef | None = None,
) -> ContourEntity | CompoundPathEntity | GlyphEntity | None:
    subs = svg_path_d_to_subpaths(d)
    if not subs:
        return None
    op_type = layer_to_operation_type(layer)
    role: SemanticRole = (
        "typography"
        if is_typography
        else "outer_boundary"
        if op_type == "cut_outer"
        else "inner_pocket"
        if op_type == "cut_inner"
        else "dash_hidden"
        if dashed
        else "score"
    )
    mfg = GeometryManufacturingMetadata(
        layer=layer,
        operation_type=op_type,
        fill=fill,
        fill_rule=fill_rule,
        stroke=stroke,
        stroke_width=stroke_width,
        dashed=dashed,
        kerf_side="outside" if op_type == "cut_outer" else "inside" if op_type == "cut_inner" else "center",
    )
    if len(subs) == 1 and fill_rule is None:
        return ContourEntity(
            id=eid,
            layer=layer,
            closed=subs[0][1],
            segments=subs[0][0],
            confidence=confidence,
            source_region=source_region,
            semantic=GeometrySemanticMetadata(role=role, is_typography=is_typography, dashed=dashed),
            manufacturing=mfg,
        )

    sub_entities = [
        ContourEntity(
            id=f"{eid}-sp{idx + 1}",
            layer=layer,
            parent_id=eid,
            closed=sp_closed,
            segments=sp_segs,
            semantic=GeometrySemanticMetadata(
                role=role if idx == 0 else "inner_pocket",
                is_typography=is_typography,
                dashed=dashed,
            ),
            manufacturing=mfg,
        )
        for idx, (sp_segs, sp_closed) in enumerate(subs)
    ]
    if is_typography:
        return GlyphEntity(
            id=eid,
            layer=layer,
            fill_rule=fill_rule or "evenodd",
            subpaths=sub_entities,
            confidence=confidence,
            source_region=source_region,
            semantic=GeometrySemanticMetadata(role="typography", is_typography=True),
            manufacturing=mfg,
        )
    return CompoundPathEntity(
        id=eid,
        layer=layer,
        fill_rule=fill_rule or "evenodd",
        subpaths=sub_entities,
        confidence=confidence,
        source_region=source_region,
        semantic=GeometrySemanticMetadata(role="compound", is_typography=is_typography),
        manufacturing=mfg,
    )


def enrich_primitive_metadata(ent: PrimitiveGeometryEntity, scale_mm: float) -> PrimitiveGeometryEntity:
    b = compute_primitive_bounds_mm(ent)
    safe_scale = max(1e-6, scale_mm)
    w_mm = max(0.0, b[2] - b[0])
    h_mm = max(0.0, b[3] - b[1])
    if ent.source_region is None:
        ent.source_region = SourceRegionRef(
            x_px=max(0, round(b[0] / safe_scale)),
            y_px=max(0, round(b[1] / safe_scale)),
            w_px=max(1, round(w_mm / safe_scale)),
            h_px=max(1, round(h_mm / safe_scale)),
            x_mm=round(b[0], 3),
            y_mm=round(b[1], 3),
            w_mm=round(w_mm, 3),
            h_mm=round(h_mm, 3),
        )
    if ent.confidence is None:
        if isinstance(ent, CircleEntity):
            ent.confidence = 0.96
        elif isinstance(ent, ContourEntity):
            has_curves = any(
                isinstance(s, (CircularArcSegment, CubicBezierSegment, QuadraticBezierSegment))
                for s in ent.segments
            )
            ent.confidence = (0.94 if has_curves else 0.92) if ent.closed else 0.90
        else:
            ent.confidence = 0.92
    if isinstance(ent, (CompoundPathEntity, GlyphEntity)):
        for sp in ent.subpaths:
            enrich_primitive_metadata(sp, scale_mm)
    return ent


def build_vector_document(
    *,
    width_mm: float,
    height_mm: float,
    decimals: int = 3,
    solid_contour: bool = False,
    entities: list[GeometryEntity],
    groups: list[GeometryGroupRecord] | None = None,
    relationships: list[GeometryRelationship] | None = None,
    metadata: VectorDocumentMetadata | None = None,
) -> VectorDocument:
    root_ids = [e.id for e in entities if not e.parent_id]
    eff_groups = (
        groups
        if groups is not None
        else [
            GeometryGroupRecord(id=g.id, name=g.name, layer=g.layer, transform=g.transform, entity_ids=list(g.child_ids))
            for g in entities
            if isinstance(g, GroupEntity)
        ]
    )
    doc = VectorDocument(
        width_mm=width_mm,
        height_mm=height_mm,
        decimals=decimals,
        solid_contour=solid_contour,
        entities=entities,
        root_ids=root_ids,
        groups=eff_groups,
        relationships=[],
        metadata=metadata or VectorDocumentMetadata(),
    )
    doc.relationships = populate_document_relationships(doc, relationships)
    return doc


def apply_tile_repeat_to_entities(
    *,
    enabled: bool,
    cols: int,
    rows: int,
    source_unit: Literal["auto_cleanest", "top_left", "top_right", "bottom_left", "bottom_right"],
    mirror_alternate: bool,
    weld_tolerance_mm: float,
    width_mm: float,
    height_mm: float,
    decimals: int,
    entities: list[PrimitiveGeometryEntity],
) -> tuple[list[GeometryEntity], bool]:
    if not enabled:
        return list(entities), False
    c_cols = max(1, min(8, int(cols or 1)))
    c_rows = max(1, min(8, int(rows or 1)))
    if c_cols == 1 and c_rows == 1:
        return list(entities), False

    weld_tol = max(0.005, float(weld_tolerance_mm))

    def is_spanning(b: tuple[float, float, float, float, float, float, float]) -> bool:
        return (b[2] - b[0]) >= width_mm * 0.72 and (b[3] - b[1]) >= height_mm * 0.72

    spanning: list[PrimitiveGeometryEntity] = []
    candidates: list[tuple[PrimitiveGeometryEntity, tuple[float, float, float, float, float, float, float], float]] = []
    for ent in entities:
        b = compute_primitive_bounds_mm(ent)
        if ent.layer in ("outer_perimeter", "outer_profile") and is_spanning(b):
            spanning.append(ent)
        else:
            area = max(0.1, (b[2] - b[0]) * (b[3] - b[1]))
            if isinstance(ent, CircleEntity):
                score = 100.0
            elif isinstance(ent, ContourEntity):
                has_bez = any(isinstance(s, (CubicBezierSegment, QuadraticBezierSegment)) for s in ent.segments)
                score = (area * (2.0 if has_bez else 1.0)) / max(4, len(ent.segments))
            else:
                score = area / 4.0
            candidates.append((ent, b, score))

    if not candidates:
        return list(entities), False

    dom_min_x = min(c[1][0] for c in candidates)
    dom_min_y = min(c[1][1] for c in candidates)
    dom_max_x = max(c[1][2] for c in candidates)
    dom_max_y = max(c[1][3] for c in candidates)
    dom_w = max(1e-3, dom_max_x - dom_min_x)
    dom_h = max(1e-3, dom_max_y - dom_min_y)

    has_frame = bool(spanning)
    if spanning:
        f_boxes = [compute_primitive_bounds_mm(f) for f in spanning]
        f_mid_x = (min(fb[0] for fb in f_boxes) + max(fb[2] for fb in f_boxes)) * 0.5
        f_mid_y = (min(fb[1] for fb in f_boxes) + max(fb[3] for fb in f_boxes)) * 0.5
    else:
        f_mid_x = (dom_min_x + dom_max_x) * 0.5
        f_mid_y = (dom_min_y + dom_max_y) * 0.5

    dom_mid_x = f_mid_x if (has_frame and dom_min_x < f_mid_x < dom_max_x) else (dom_min_x + dom_max_x) * 0.5
    dom_mid_y = f_mid_y if (has_frame and dom_min_y < f_mid_y < dom_max_y) else (dom_min_y + dom_max_y) * 0.5

    quads: dict[str, list[Any]] = {"top_left": [], "top_right": [], "bottom_left": [], "bottom_right": []}
    for item in candidates:
        b = item[1]
        qk = ("bottom_" if b[5] >= dom_mid_y else "top_") + ("right" if b[4] >= dom_mid_x else "left")
        quads[qk].append(item)

    pop = [k for k, v in quads.items() if v]
    is_single = (
        len(candidates) == 1
        or len(pop) <= 1
        or (not has_frame and dom_w <= (width_mm / c_cols) * 1.15 and dom_h <= (height_mm / c_rows) * 1.15)
    )
    norm_flip_x = norm_flip_y = False

    if is_single:
        selected = candidates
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
        if source_unit != "auto_cleanest" and quads[source_unit]:
            chosen = source_unit
        else:
            counts = sorted(len(quads[k]) for k in pop)
            med = counts[len(counts) // 2]
            chosen = max(pop, key=lambda k: (sum(x[2] for x in quads[k]) / len(quads[k])) - abs(len(quads[k]) - med) * 0.25)
        selected = quads[chosen]
        is_right = chosen in ("top_right", "bottom_right")
        is_bottom = chosen in ("bottom_left", "bottom_right")
        src_x0, src_x1 = (dom_mid_x, dom_max_x) if is_right else (dom_min_x, dom_mid_x)
        src_y0, src_y1 = (dom_mid_y, dom_max_y) if is_bottom else (dom_min_y, dom_mid_y)
        if mirror_alternate:
            norm_flip_x, norm_flip_y = is_right, is_bottom
        if has_frame:
            hx = max(dom_mid_x - dom_min_x, dom_max_x - dom_mid_x)
            hy = max(dom_mid_y - dom_min_y, dom_max_y - dom_mid_y)
            target_x0, target_y0, target_w, target_h = dom_mid_x - hx, dom_mid_y - hy, hx * 2.0, hy * 2.0
        else:
            target_x0, target_y0, target_w, target_h = dom_min_x, dom_min_y, dom_w, dom_h

    src_w = max(1e-3, src_x1 - src_x0)
    src_h = max(1e-3, src_y1 - src_y0)
    cell_w = target_w / float(c_cols)
    cell_h = target_h / float(c_rows)
    scale_x = cell_w / src_w
    scale_y = cell_h / src_h

    def snap_pt(pt: Point2D) -> Point2D:
        lx = (pt[0] - src_x0) * scale_x
        ly = (pt[1] - src_y0) * scale_y
        if abs(lx) <= weld_tol:
            lx = 0.0
        elif abs(lx - cell_w) <= weld_tol:
            lx = cell_w
        if abs(ly) <= weld_tol:
            ly = 0.0
        elif abs(ly - cell_h) <= weld_tol:
            ly = cell_h
        return lx, ly

    def snap_seg(seg: ContourSegment) -> ContourSegment:
        if isinstance(seg, LineSegment):
            return LineSegment(from_pt=snap_pt(seg.from_pt), to_pt=snap_pt(seg.to_pt))
        if isinstance(seg, CircularArcSegment):
            return build_circular_arc_segment(
                from_pt=snap_pt(seg.from_pt),
                to_pt=snap_pt(seg.to_pt),
                r=seg.r * ((scale_x + scale_y) * 0.5),
                large_arc=seg.large_arc,
                sweep=seg.sweep,
                cx=(seg.cx - src_x0) * scale_x,
                cy=(seg.cy - src_y0) * scale_y,
            )
        if isinstance(seg, QuadraticBezierSegment):
            return QuadraticBezierSegment(from_pt=snap_pt(seg.from_pt), cp=snap_pt(seg.cp), to_pt=snap_pt(seg.to_pt))
        return CubicBezierSegment(
            from_pt=snap_pt(seg.from_pt), cp1=snap_pt(seg.cp1), cp2=snap_pt(seg.cp2), to_pt=snap_pt(seg.to_pt)
        )

    prototypes: list[PrimitiveGeometryEntity] = []
    for idx, (ent, _, _) in enumerate(selected):
        pid = f"motif-proto-{idx + 1}"
        if isinstance(ent, ContourEntity):
            proto = ContourEntity(
                id=pid,
                layer=ent.layer,
                closed=ent.closed,
                segments=[snap_seg(s) for s in ent.segments],
                manufacturing=ent.manufacturing,
                winding=ent.winding,
                parent_id="__proto__",
                source_region=ent.source_region,
                confidence=ent.confidence,
                semantic=GeometrySemanticMetadata(role="motif_master", is_typography=ent.semantic.is_typography, dashed=ent.semantic.dashed),
            )
        elif isinstance(ent, (CompoundPathEntity, GlyphEntity)):
            subs = [
                ContourEntity(
                    id=f"{pid}-sp{si + 1}",
                    layer=sp.layer,
                    closed=sp.closed,
                    segments=[snap_seg(s) for s in sp.segments],
                    manufacturing=sp.manufacturing,
                    parent_id=pid,
                )
                for si, sp in enumerate(ent.subpaths)
            ]
            proto = (
                GlyphEntity(
                    id=pid,
                    layer=ent.layer,
                    fill_rule=ent.fill_rule,
                    subpaths=subs,
                    manufacturing=ent.manufacturing,
                    text=ent.text,
                    parent_id="__proto__",
                    source_region=ent.source_region,
                    confidence=ent.confidence,
                    semantic=GeometrySemanticMetadata(role="motif_master", is_typography=True),
                )
                if isinstance(ent, GlyphEntity)
                else CompoundPathEntity(
                    id=pid,
                    layer=ent.layer,
                    fill_rule=ent.fill_rule,
                    subpaths=subs,
                    manufacturing=ent.manufacturing,
                    parent_id="__proto__",
                    source_region=ent.source_region,
                    confidence=ent.confidence,
                    semantic=GeometrySemanticMetadata(role="motif_master", is_typography=ent.semantic.is_typography),
                )
            )
        else:
            m_norm = multiply_matrices(scale_matrix(scale_x, scale_y), translation_matrix(-src_x0, -src_y0))
            proto = transform_primitive_entity(ent, m_norm, pid)
            proto.parent_id = "__proto__"
            proto.semantic = GeometrySemanticMetadata(role="motif_master", is_typography=ent.semantic.is_typography)
        prototypes.append(proto)

    instances: list[InstanceEntity] = []
    seen_world: set[str] = set()
    inst_seq = 1
    for row in range(c_rows):
        cy0 = target_y0 + row * cell_h
        flip_y = norm_flip_y != (bool(mirror_alternate) and (row % 2 == 1))
        for col in range(c_cols):
            cx0 = target_x0 + col * cell_w
            flip_x = norm_flip_x != (bool(mirror_alternate) and (col % 2 == 1))
            cell_m = (
                -1.0 if flip_x else 1.0,
                0.0,
                0.0,
                -1.0 if flip_y else 1.0,
                cx0 + (cell_w if flip_x else 0.0),
                cy0 + (cell_h if flip_y else 0.0),
            )
            for proto in prototypes:
                preview = transform_primitive_entity(proto, cell_m)
                if isinstance(preview, CircleEntity):
                    sig = f"C:{proto.layer}:{format_coord_mm(preview.cx, decimals)}:{format_coord_mm(preview.cy, decimals)}:{format_coord_mm(preview.r, decimals)}"
                elif isinstance(preview, ContourEntity):
                    sig = f"P:{proto.layer}:{contour_segments_to_svg_d(preview.segments, preview.closed, decimals)}"
                else:
                    b = compute_primitive_bounds_mm(preview)
                    sig = f"B:{proto.layer}:{format_coord_mm(b[0], decimals)}:{format_coord_mm(b[1], decimals)}:{format_coord_mm(b[2], decimals)}:{format_coord_mm(b[3], decimals)}"
                if sig in seen_world:
                    continue
                seen_world.add(sig)
                instances.append(
                    InstanceEntity(
                        id=f"motif-inst-{inst_seq}",
                        layer=proto.layer,
                        source_id=proto.id,
                        transform=cell_m,
                        manufacturing=proto.manufacturing,
                        mirrored=(flip_x != flip_y),
                        tile_row=row,
                        tile_col=col,
                        semantic=GeometrySemanticMetadata(role="motif_instance", is_typography=proto.semantic.is_typography),
                    )
                )
                inst_seq += 1

    return [*spanning, *prototypes, *instances], True


# ============================================================================
# SVG Serialization (Output Format) & External Import Boundary
# ============================================================================


def _norm_layer_group(layer: LayerName) -> Literal["outer_perimeter", "inner_pockets", "centerlines_score"]:
    if layer in ("outer_perimeter", "outer_profile"):
        return "outer_perimeter"
    if layer in ("inner_pockets", "holes"):
        return "inner_pockets"
    return "centerlines_score"


def _serialize_primitive_svg(
    ent: PrimitiveGeometryEntity,
    decimals: int,
    solid_contour: bool,
    is_filled_layer: bool,
) -> tuple[str, dict[str, str]] | None:
    """Returns (tag, attrs) for a primitive entity."""
    attrs: dict[str, str] = {}
    mfg = ent.manufacturing
    is_filled = bool(mfg.fill and mfg.fill != "none")
    dash_val: str | None = None
    if not is_filled:
        if solid_contour:
            dash_val = "none"
        elif mfg.dashed:
            dash_val = "2.5 1.5"

    if isinstance(ent, CircleEntity):
        attrs["cx"] = format_coord_mm(ent.cx, decimals)
        attrs["cy"] = format_coord_mm(ent.cy, decimals)
        attrs["r"] = format_coord_mm(ent.r, decimals)
        if is_filled:
            attrs["fill"] = str(mfg.fill)
            attrs["stroke"] = mfg.stroke or "none"
        elif dash_val:
            attrs["stroke-dasharray"] = dash_val
        tag = "circle"
    elif isinstance(ent, EllipseEntity):
        attrs["cx"] = format_coord_mm(ent.cx, decimals)
        attrs["cy"] = format_coord_mm(ent.cy, decimals)
        attrs["rx"] = format_coord_mm(ent.rx, decimals)
        attrs["ry"] = format_coord_mm(ent.ry, decimals)
        if abs(ent.rotation_rad) > 1e-5:
            m = multiply_matrices(
                ent.transform or identity_matrix(),
                rotation_matrix(ent.rotation_rad, ent.cx, ent.cy),
            )
            attrs["transform"] = matrix_to_svg_transform(m, 5)
        elif ent.transform and not is_identity_matrix(ent.transform):
            attrs["transform"] = matrix_to_svg_transform(ent.transform, 5)
        if is_filled:
            attrs["fill"] = str(mfg.fill)
            attrs["stroke"] = mfg.stroke or "none"
        elif dash_val:
            attrs["stroke-dasharray"] = dash_val
        tag = "ellipse"
    else:
        tag = "path"
        if isinstance(ent, LineEntity):
            d = contour_segments_to_svg_d([LineSegment(ent.from_pt, ent.to_pt)], False, decimals)
        elif isinstance(ent, CircularArcEntity):
            d = contour_segments_to_svg_d(
                [
                    CircularArcSegment(
                        ent.from_pt,
                        ent.to_pt,
                        ent.cx,
                        ent.cy,
                        ent.r,
                        ent.large_arc,
                        ent.sweep,
                        ent.start_angle_rad,
                        ent.end_angle_rad,
                    )
                ],
                False,
                decimals,
            )
        elif isinstance(ent, QuadraticBezierEntity):
            d = contour_segments_to_svg_d([QuadraticBezierSegment(ent.from_pt, ent.cp, ent.to_pt)], False, decimals)
        elif isinstance(ent, CubicBezierEntity):
            d = contour_segments_to_svg_d(
                [CubicBezierSegment(ent.from_pt, ent.cp1, ent.cp2, ent.to_pt)], False, decimals
            )
        elif isinstance(ent, ContourEntity):
            d = contour_segments_to_svg_d(ent.segments, ent.closed, decimals)
        else:
            d = " ".join(
                contour_segments_to_svg_d(sp.segments, sp.closed, decimals) for sp in ent.subpaths if sp.segments
            )
            if ent.fill_rule:
                attrs["fill-rule"] = ent.fill_rule
            if isinstance(ent, GlyphEntity):
                attrs["data-vf-glyph"] = ent.text or ""
        if not d:
            return None
        if is_filled or is_filled_layer:
            attrs["fill"] = mfg.fill or "#000000"
            attrs["stroke"] = mfg.stroke or "none"
        elif dash_val:
            attrs["stroke-dasharray"] = dash_val
        if ent.transform and not is_identity_matrix(ent.transform):
            attrs["transform"] = matrix_to_svg_transform(ent.transform, 5)
        attrs["d"] = d

    if ent.transform and not is_identity_matrix(ent.transform) and "transform" not in attrs:
        attrs["transform"] = matrix_to_svg_transform(ent.transform, 5)
    if ent.semantic.is_typography:
        attrs["data-vf-typography"] = "true"
    if ent.confidence is not None and math.isfinite(ent.confidence):
        attrs["data-vf-confidence"] = format_coord_mm(max(0.0, min(1.0, ent.confidence)), min(2, decimals))
    if ent.source_region is not None:
        sr = ent.source_region
        src_val = f"{round(sr.x_px)},{round(sr.y_px)},{round(sr.w_px)},{round(sr.h_px)}"
        if sr.tile_index is not None:
            src_val += f",{sr.tile_index}"
        attrs["data-vf-src"] = src_val
        if sr.region_id is not None:
            attrs["data-vf-region"] = f"{sr.region_id}:{sr.region_type or 'unknown'}"
    return tag, attrs


def serialize_vector_document_to_svg(doc: VectorDocument) -> str:
    decimals = doc.decimals
    w_str = format_coord_mm(doc.width_mm, decimals)
    h_str = format_coord_mm(doc.height_mm, decimals)
    root = ET.Element(
        f"{{{SVG_NS}}}svg",
        {"viewBox": f"0 0 {w_str} {h_str}", "width": f"{w_str}mm", "height": f"{h_str}mm"},
    )

    entity_map: dict[str, GeometryEntity] = {e.id: e for e in doc.entities}
    outer_prims: list[PrimitiveGeometryEntity] = [
        e for e in resolve_world_primitives(doc) if _norm_layer_group(e.layer) == "outer_perimeter"
    ]
    is_contour_filled = bool(outer_prims) and all(
        e.manufacturing.fill is not None and e.manufacturing.fill != "none" for e in outer_prims
    )

    buckets: dict[str, list[ET.Element]] = {
        "outer_perimeter": [],
        "inner_pockets": [],
        "centerlines_score": [],
    }

    def render_node(
        ent: GeometryEntity,
        override_layer: LayerName | None = None,
        depth: int = 0,
    ) -> list[tuple[str, ET.Element]]:
        if depth > 16:
            return []
        target_layer = _norm_layer_group(override_layer or ent.layer)
        filled = target_layer == "outer_perimeter" and is_contour_filled

        if isinstance(ent, GroupEntity):
            grouped: dict[str, list[ET.Element]] = {}
            for cid in ent.child_ids:
                ch = entity_map.get(cid)
                if ch is None:
                    continue
                for b, elem in render_node(ch, None, depth + 1):
                    grouped.setdefault(b, []).append(elem)
            out: list[tuple[str, ET.Element]] = []
            for b, elems in grouped.items():
                g_attrs: dict[str, str] = {"data-vf-group": ent.name or ent.id}
                if not is_identity_matrix(ent.transform):
                    g_attrs["transform"] = matrix_to_svg_transform(ent.transform, 5)
                g_el = ET.Element(f"{{{SVG_NS}}}g", g_attrs)
                g_el.extend(elems)
                out.append((b, g_el))
            return out

        if isinstance(ent, InstanceEntity):
            src = entity_map.get(ent.source_id)
            if src is None:
                return []
            child_nodes = render_node(src, ent.layer or src.layer, depth + 1)
            out = []
            for b, elem in child_nodes:
                g_attrs: dict[str, str] = {
                    "data-vf-instance-of": ent.source_id,
                    "transform": matrix_to_svg_transform(ent.transform, 5),
                }
                if ent.mirrored:
                    g_attrs["data-vf-mirrored"] = "true"
                if ent.tile_row is not None and ent.tile_col is not None:
                    g_attrs["data-vf-tile"] = f"{ent.tile_row},{ent.tile_col}"
                g_el = ET.Element(f"{{{SVG_NS}}}g", g_attrs)
                g_el.append(elem)
                out.append((b, g_el))
            return out

        rendered = _serialize_primitive_svg(ent, decimals, doc.solid_contour, filled)
        if rendered is None:
            return []
        tag, attrs = rendered
        return [(target_layer, ET.Element(f"{{{SVG_NS}}}{tag}", attrs))]

    roots = (
        [entity_map[rid] for rid in doc.root_ids if rid in entity_map]
        if doc.root_ids
        else [e for e in doc.entities if not e.parent_id]
    )
    for r in roots:
        for b, elem in render_node(r):
            buckets[b].append(elem)

    for layer_id in ("outer_perimeter", "inner_pockets", "centerlines_score"):
        if layer_id == "outer_perimeter" and is_contour_filled:
            fills = [e.manufacturing.fill or "#000000" for e in outer_prims]
            single_fill = bool(fills) and all(f == fills[0] for f in fills)
            g_attrs: dict[str, str] = {"id": layer_id, "fill-rule": "evenodd", "stroke": "none"}
            if single_fill:
                g_attrs["fill"] = fills[0]
        else:
            g_attrs = {
                "id": layer_id,
                "fill": "none",
                "stroke": _LAYER_COLORS.get(layer_id, "#000000"),
                "stroke-width": "0.1",
                "stroke-linecap": "round",
                "stroke-linejoin": "round",
            }
            if doc.solid_contour:
                g_attrs["stroke-dasharray"] = "none"
        grp = ET.SubElement(root, f"{{{SVG_NS}}}g", g_attrs)
        grp.extend(buckets[layer_id])

    ET.indent(root, space="  ")
    return f'<?xml version="1.0" encoding="UTF-8"?>\n{ET.tostring(root, encoding="unicode")}\n'


def _normalize_imported_layer(gid: str | None) -> LayerName:
    raw = (gid or "").strip().lower()
    if "outer" in raw:
        return "outer_perimeter"
    if "pocket" in raw or "hole" in raw or "inner" in raw:
        return "inner_pockets"
    if "center" in raw or "score" in raw or "feature" in raw:
        return "centerlines_score"
    return "outer_perimeter"


def import_svg_to_vector_document(svg_xml: str) -> VectorDocument:
    """External SVG import boundary parser -> canonical `VectorDocument`."""
    root = ET.fromstring(svg_xml)
    vb = (root.attrib.get("viewBox") or "0 0 100 100").split()
    width_mm = float(vb[2]) if len(vb) >= 4 else 100.0
    height_mm = float(vb[3]) if len(vb) >= 4 else 100.0
    entities: list[GeometryEntity] = []
    seq = 1

    def gen_id(prefix: str) -> str:
        nonlocal seq
        val = f"{prefix}-{seq}"
        seq += 1
        return val

    def _tag_local(elem: ET.Element) -> str:
        return elem.tag.split("}")[-1].lower()

    def walk(
        elem: ET.Element,
        cur_layer: LayerName,
        parent_fill: str | None,
        parent_fill_rule: Literal["evenodd", "nonzero"] | None,
        parent_stroke: str | None,
        parent_dashed: bool,
        parent_id: str | None = None,
    ) -> list[str]:
        tag = _tag_local(elem)
        created_ids: list[str] = []

        if tag == "svg":
            for ch in elem:
                created_ids.extend(walk(ch, cur_layer, parent_fill, parent_fill_rule, parent_stroke, parent_dashed, None))
            return created_ids

        if tag == "g":
            gid = elem.attrib.get("id")
            next_layer = _normalize_imported_layer(gid) if gid else cur_layer
            fill = elem.attrib.get("fill", parent_fill)
            fr = elem.attrib.get("fill-rule", parent_fill_rule)
            stroke = elem.attrib.get("stroke", parent_stroke)
            dash_attr = elem.attrib.get("stroke-dasharray")
            dashed = (dash_attr != "none") if dash_attr is not None else parent_dashed
            vf_group = elem.attrib.get("data-vf-group")
            vf_inst = elem.attrib.get("data-vf-instance-of")
            tx_attr = elem.attrib.get("transform")
            tx_mat = parse_svg_transform_attr(tx_attr)

            if vf_inst:
                mirrored = elem.attrib.get("data-vf-mirrored") == "true"
                tile_raw = elem.attrib.get("data-vf-tile", "")
                t_parts = [int(x) for x in tile_raw.split(",") if x.strip().lstrip("-").isdigit()]
                child_ids: list[str] = []
                for ch in elem:
                    child_ids.extend(walk(ch, next_layer, fill, fr, stroke, dashed, "__inst_tmp__"))
                remove_set = set(child_ids)
                child_ents = [e for e in entities if e.id in remove_set]
                entities[:] = [e for e in entities if e.id not in remove_set]
                if not any(e.id == vf_inst for e in entities) and child_ents:
                    if len(child_ents) == 1:
                        proto = child_ents[0]
                        proto.id = vf_inst
                        proto.parent_id = "__proto__"
                        entities.append(proto)
                    else:
                        for ce in child_ents:
                            ce.parent_id = vf_inst
                            entities.append(ce)
                        grp_proto = GroupEntity(
                            id=vf_inst,
                            layer=next_layer,
                            transform=identity_matrix(),
                            child_ids=[ce.id for ce in child_ents],
                            parent_id="__proto__",
                            semantic=GeometrySemanticMetadata(role="motif_master"),
                            manufacturing=GeometryManufacturingMetadata(
                                layer=next_layer, operation_type=layer_to_operation_type(next_layer)
                            ),
                        )
                        entities.append(grp_proto)
                inst = InstanceEntity(
                    id=gen_id("inst"),
                    layer=next_layer,
                    source_id=vf_inst,
                    transform=tx_mat,
                    mirrored=mirrored,
                    tile_row=t_parts[0] if len(t_parts) >= 2 else None,
                    tile_col=t_parts[1] if len(t_parts) >= 2 else None,
                    parent_id=parent_id,
                    semantic=GeometrySemanticMetadata(role="motif_instance"),
                    manufacturing=GeometryManufacturingMetadata(
                        layer=next_layer, operation_type=layer_to_operation_type(next_layer)
                    ),
                )
                entities.append(inst)
                created_ids.append(inst.id)
                return created_ids

            if vf_group or (tx_attr and not is_identity_matrix(tx_mat)):
                grp_id = gen_id("grp")
                grp = GroupEntity(
                    id=grp_id,
                    layer=next_layer,
                    name=vf_group or gid,
                    transform=tx_mat,
                    child_ids=[],
                    parent_id=parent_id,
                    semantic=GeometrySemanticMetadata(role="group"),
                    manufacturing=GeometryManufacturingMetadata(
                        layer=next_layer, operation_type=layer_to_operation_type(next_layer)
                    ),
                )
                entities.append(grp)
                for ch in elem:
                    grp.child_ids.extend(walk(ch, next_layer, fill, fr, stroke, dashed, grp_id))
                created_ids.append(grp_id)
                return created_ids

            for ch in elem:
                created_ids.extend(walk(ch, next_layer, fill, fr, stroke, dashed, parent_id))
            return created_ids

        fill = elem.attrib.get("fill", parent_fill)
        fr = elem.attrib.get("fill-rule", parent_fill_rule)
        stroke = elem.attrib.get("stroke", parent_stroke)
        dash_attr = elem.attrib.get("stroke-dasharray")
        dashed = (dash_attr != "none") if dash_attr is not None else parent_dashed
        is_typ = elem.attrib.get("data-vf-typography") == "true"
        glyph_text = elem.attrib.get("data-vf-glyph")
        conf_raw = elem.attrib.get("data-vf-confidence")
        confidence = float(conf_raw) if conf_raw is not None else None
        src_raw = elem.attrib.get("data-vf-src")
        src_ref: SourceRegionRef | None = None
        if src_raw:
            parts = [int(float(x)) for x in src_raw.split(",") if x.strip()]
            if len(parts) >= 4:
                src_ref = SourceRegionRef(
                    x_px=parts[0],
                    y_px=parts[1],
                    w_px=parts[2],
                    h_px=parts[3],
                    tile_index=parts[4] if len(parts) >= 5 else None,
                )
        tx_attr = elem.attrib.get("transform")
        tx_mat = parse_svg_transform_attr(tx_attr) if tx_attr else None
        base_tx = tx_mat if (tx_mat and not is_identity_matrix(tx_mat)) else None

        mfg = GeometryManufacturingMetadata(
            layer=cur_layer,
            operation_type=layer_to_operation_type(cur_layer),
            fill=fill if fill and fill != "none" else None,
            fill_rule=fr if fr in ("evenodd", "nonzero") else None,
            stroke=stroke,
            dashed=dashed,
            kerf_side=(
                "outside"
                if cur_layer in ("outer_perimeter", "outer_profile")
                else "inside"
                if cur_layer in ("inner_pockets", "holes")
                else "center"
            ),
        )

        if tag == "circle":
            cx = float(elem.attrib.get("cx", "0"))
            cy = float(elem.attrib.get("cy", "0"))
            r = float(elem.attrib.get("r", "0"))
            if r > 0:
                ent = create_circle_entity(
                    gen_id("cir"), cx, cy, r, cur_layer,
                    fill=mfg.fill, stroke=mfg.stroke, dashed=dashed, is_typography=is_typ,
                    confidence=confidence, source_region=src_ref,
                )
                ent.parent_id = parent_id
                ent.transform = base_tx
                entities.append(ent)
                created_ids.append(ent.id)
        elif tag == "ellipse":
            cx = float(elem.attrib.get("cx", "0"))
            cy = float(elem.attrib.get("cy", "0"))
            rx = float(elem.attrib.get("rx", "0"))
            ry = float(elem.attrib.get("ry", "0"))
            if rx > 0 and ry > 0:
                if abs(rx - ry) <= 1e-4:
                    ent_c = create_circle_entity(
                        gen_id("cir"), cx, cy, (rx + ry) * 0.5, cur_layer,
                        fill=mfg.fill, stroke=mfg.stroke, dashed=dashed, is_typography=is_typ,
                        confidence=confidence, source_region=src_ref,
                    )
                    ent_c.parent_id = parent_id
                    ent_c.transform = base_tx
                    entities.append(ent_c)
                    created_ids.append(ent_c.id)
                else:
                    ent_e = EllipseEntity(
                        id=gen_id("ell"),
                        layer=cur_layer,
                        cx=cx,
                        cy=cy,
                        rx=rx,
                        ry=ry,
                        rotation_rad=0.0,
                        manufacturing=mfg,
                        parent_id=parent_id,
                        transform=base_tx,
                        source_region=src_ref,
                        confidence=confidence,
                        semantic=GeometrySemanticMetadata(is_typography=is_typ),
                    )
                    entities.append(ent_e)
                    created_ids.append(ent_e.id)
        elif tag == "line":
            x1 = float(elem.attrib.get("x1", "0"))
            y1 = float(elem.attrib.get("y1", "0"))
            x2 = float(elem.attrib.get("x2", "0"))
            y2 = float(elem.attrib.get("y2", "0"))
            ent_l = LineEntity(
                id=gen_id("ln"),
                layer=cur_layer,
                from_pt=(x1, y1),
                to_pt=(x2, y2),
                manufacturing=mfg,
                parent_id=parent_id,
                transform=base_tx,
                source_region=src_ref,
                confidence=confidence,
                semantic=GeometrySemanticMetadata(role="score", dashed=dashed),
            )
            entities.append(ent_l)
            created_ids.append(ent_l.id)
        elif tag == "path":
            d_str = elem.attrib.get("d", "")
            if d_str:
                eid = gen_id("glyph" if glyph_text is not None else "cnt")
                ent_p = create_contour_or_compound_from_d(
                    eid,
                    d_str,
                    cur_layer,
                    fill=mfg.fill,
                    fill_rule=mfg.fill_rule,
                    stroke=mfg.stroke,
                    dashed=dashed,
                    is_typography=is_typ or (glyph_text is not None),
                    confidence=confidence,
                    source_region=src_ref,
                )
                if ent_p is not None:
                    ent_p.parent_id = parent_id
                    ent_p.transform = base_tx
                    if isinstance(ent_p, GlyphEntity) and glyph_text is not None:
                        ent_p.text = glyph_text
                    entities.append(ent_p)
                    created_ids.append(ent_p.id)
        return created_ids

    walk(root, "outer_perimeter", None, None, None, False, None)
    return build_vector_document(width_mm=width_mm, height_mm=height_mm, decimals=3, entities=entities)


# ============================================================================
# Direct Canonical VectorDocument -> R12 / R14 / R2010 DXF Exporter
# ============================================================================


def export_vector_document_to_dxf(
    doc: VectorDocument,
    version: Literal["R14", "R12", "R2010"] = "R14",
) -> bytes:
    """Export a canonical `VectorDocument` directly to ASCII DXF in mm ($INSUNITS=4) without SVG parsing."""
    vb_h = doc.height_mm
    layer_map = {
        "outer_perimeter": ("OUTER_CUT", 1),
        "outer_profile": ("OUTER_CUT", 1),
        "inner_pockets": ("INNER_POCKET", 5),
        "holes": ("INNER_POCKET", 5),
        "centerlines_score": ("ETCH_SCORE", 3),
        "centerlines": ("ETCH_SCORE", 3),
        "features": ("ETCH_SCORE", 3),
    }
    acad_ver_map = {"R12": "AC1009", "R14": "AC1014", "R2010": "AC1024"}
    acad_ver = acad_ver_map.get(version, "AC1014")
    ezdxf_ver = version if version in ("R12", "R14", "R2010") else "R14"

    seen_segments: set[tuple[str, int, int, int, int]] = set()
    seen_circles: set[tuple[str, int, int, int]] = set()

    def is_dup_seg(layer: str, x1: float, y1: float, x2: float, y2: float) -> bool:
        p1 = (round(x1 * 100), round(y1 * 100))
        p2 = (round(x2 * 100), round(y2 * 100))
        key = (layer, p1[0], p1[1], p2[0], p2[1]) if p1 <= p2 else (layer, p2[0], p2[1], p1[0], p1[1])
        if key in seen_segments:
            return True
        seen_segments.add(key)
        return False

    def is_dup_circle(layer: str, cx: float, cy: float, r: float) -> bool:
        key = (layer, round(cx * 100), round(cy * 100), round(r * 100))
        if key in seen_circles:
            return True
        seen_circles.add(key)
        return False

    def norm_deg(d: float) -> float:
        out = d % 360.0
        return out + 360.0 if out < 0.0 else out

    def arc_angles_dxf(seg: CircularArcSegment) -> tuple[float, float, float, float]:
        cy_up = vb_h - seg.cy
        a1 = norm_deg(-math.degrees(seg.start_angle_rad))
        a2 = norm_deg(-math.degrees(seg.end_angle_rad))
        start_deg = a2 if seg.sweep else a1
        end_deg = a1 if seg.sweep else a2
        return seg.cx, cy_up, start_deg, end_deg

    prims = resolve_world_primitives(doc)

    if _HAS_EZDXF:
        dxf_doc = ezdxf.new(ezdxf_ver)
        dxf_doc.units = ezdxf.units.MM
        if "$INSUNITS" in dxf_doc.header:
            dxf_doc.header["$INSUNITS"] = 4
        msp = dxf_doc.modelspace()
        for layer_name, color in (("OUTER_CUT", 1), ("INNER_POCKET", 5), ("ETCH_SCORE", 3)):
            if layer_name not in dxf_doc.layers:
                dxf_doc.layers.add(layer_name, color=color)

        def emit_ez_contour(c: ContourEntity, dxf_layer: str) -> None:
            all_lines = bool(c.segments) and all(isinstance(s, LineSegment) for s in c.segments)
            if c.closed and all_lines and len(c.segments) >= 2:
                pts = [(s.from_pt[0], vb_h - s.from_pt[1]) for s in c.segments]
                if ezdxf_ver == "R12":
                    msp.add_polyline2d(pts, close=True, dxfattribs={"layer": dxf_layer})
                else:
                    msp.add_lwpolyline(pts, close=True, dxfattribs={"layer": dxf_layer})
                return
            for seg in c.segments:
                if isinstance(seg, LineSegment):
                    x1, y1, x2, y2 = seg.from_pt[0], vb_h - seg.from_pt[1], seg.to_pt[0], vb_h - seg.to_pt[1]
                    if not is_dup_seg(dxf_layer, x1, y1, x2, y2):
                        msp.add_line((x1, y1), (x2, y2), dxfattribs={"layer": dxf_layer})
                elif isinstance(seg, CircularArcSegment):
                    cx, cy_up, s_deg, e_deg = arc_angles_dxf(seg)
                    msp.add_arc((cx, cy_up), radius=seg.r, start_angle=s_deg, end_angle=e_deg, dxfattribs={"layer": dxf_layer})
                elif isinstance(seg, QuadraticBezierSegment):
                    pts = [seg.from_pt, *sample_quadratic_bezier_points(seg, 12)]
                    for k in range(len(pts) - 1):
                        msp.add_line((pts[k][0], vb_h - pts[k][1]), (pts[k + 1][0], vb_h - pts[k + 1][1]), dxfattribs={"layer": dxf_layer})
                else:
                    pts = [seg.from_pt, *sample_cubic_bezier_points(seg, 14)]
                    for k in range(len(pts) - 1):
                        msp.add_line((pts[k][0], vb_h - pts[k][1]), (pts[k + 1][0], vb_h - pts[k + 1][1]), dxfattribs={"layer": dxf_layer})

        for ent in prims:
            dxf_layer, _ = layer_map.get(ent.layer, ("OUTER_CUT", 7))
            if isinstance(ent, CircleEntity):
                cy_up = vb_h - ent.cy
                if not is_dup_circle(dxf_layer, ent.cx, cy_up, ent.r):
                    msp.add_circle((ent.cx, cy_up), radius=ent.r, dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, EllipseEntity):
                pts = []
                for step in range(48):
                    ang = (step / 48.0) * math.pi * 2.0
                    lx, ly = ent.rx * math.cos(ang), ent.ry * math.sin(ang)
                    wx = ent.cx + lx * math.cos(ent.rotation_rad) - ly * math.sin(ent.rotation_rad)
                    wy = ent.cy + lx * math.sin(ent.rotation_rad) + ly * math.cos(ent.rotation_rad)
                    pts.append((wx, vb_h - wy))
                if ezdxf_ver == "R12":
                    msp.add_polyline2d(pts, close=True, dxfattribs={"layer": dxf_layer})
                else:
                    msp.add_lwpolyline(pts, close=True, dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, LineEntity):
                if not is_dup_seg(dxf_layer, ent.from_pt[0], vb_h - ent.from_pt[1], ent.to_pt[0], vb_h - ent.to_pt[1]):
                    msp.add_line((ent.from_pt[0], vb_h - ent.from_pt[1]), (ent.to_pt[0], vb_h - ent.to_pt[1]), dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, CircularArcEntity):
                arc_seg = CircularArcSegment(
                    ent.from_pt, ent.to_pt, ent.cx, ent.cy, ent.r,
                    ent.large_arc, ent.sweep, ent.start_angle_rad, ent.end_angle_rad,
                )
                cx, cy_up, s_deg, e_deg = arc_angles_dxf(arc_seg)
                msp.add_arc((cx, cy_up), radius=ent.r, start_angle=s_deg, end_angle=e_deg, dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, QuadraticBezierEntity):
                pts = [ent.from_pt, *sample_quadratic_bezier_points(QuadraticBezierSegment(ent.from_pt, ent.cp, ent.to_pt), 12)]
                for k in range(len(pts) - 1):
                    msp.add_line((pts[k][0], vb_h - pts[k][1]), (pts[k + 1][0], vb_h - pts[k + 1][1]), dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, CubicBezierEntity):
                pts = [ent.from_pt, *sample_cubic_bezier_points(CubicBezierSegment(ent.from_pt, ent.cp1, ent.cp2, ent.to_pt), 14)]
                for k in range(len(pts) - 1):
                    msp.add_line((pts[k][0], vb_h - pts[k][1]), (pts[k + 1][0], vb_h - pts[k + 1][1]), dxfattribs={"layer": dxf_layer})
            elif isinstance(ent, ContourEntity):
                emit_ez_contour(ent, dxf_layer)
            else:
                for sp in ent.subpaths:
                    emit_ez_contour(sp, dxf_layer)

        stream = io.StringIO()
        dxf_doc.write(stream)
        return stream.getvalue().encode("ascii", errors="replace")

    lines = [
        "0", "SECTION",
        "2", "HEADER",
        "9", "$ACADVER", "1", acad_ver,
        "9", "$INSUNITS", "70", "4",
        "0", "ENDSEC",
        "0", "SECTION",
        "2", "TABLES",
        "0", "TABLE",
        "2", "LAYER",
        "70", "3",
        "0", "LAYER", "2", "OUTER_CUT", "70", "0", "62", "1", "6", "CONTINUOUS",
        "0", "LAYER", "2", "INNER_POCKET", "70", "0", "62", "5", "6", "CONTINUOUS",
        "0", "LAYER", "2", "ETCH_SCORE", "70", "0", "62", "3", "6", "CONTINUOUS",
        "0", "ENDTAB",
        "0", "ENDSEC",
        "0", "SECTION",
        "2", "ENTITIES",
    ]

    def emit_ascii_contour(c: ContourEntity, dxf_layer: str) -> None:
        all_lines = bool(c.segments) and all(isinstance(s, LineSegment) for s in c.segments)
        if c.closed and all_lines and len(c.segments) >= 2:
            pts = [(s.from_pt[0], vb_h - s.from_pt[1]) for s in c.segments]
            if version == "R12":
                lines.extend(["0", "POLYLINE", "8", dxf_layer, "66", "1", "70", "1"])
                for px, py in pts:
                    lines.extend(["0", "VERTEX", "8", dxf_layer, "10", f"{px:.4f}", "20", f"{py:.4f}"])
                lines.extend(["0", "SEQEND"])
            else:
                lines.extend(["0", "LWPOLYLINE", "8", dxf_layer, "90", str(len(pts)), "70", "1"])
                for px, py in pts:
                    lines.extend(["10", f"{px:.4f}", "20", f"{py:.4f}"])
            return
        for seg in c.segments:
            if isinstance(seg, LineSegment):
                x1, y1, x2, y2 = seg.from_pt[0], vb_h - seg.from_pt[1], seg.to_pt[0], vb_h - seg.to_pt[1]
                if not is_dup_seg(dxf_layer, x1, y1, x2, y2):
                    lines.extend([
                        "0", "LINE", "8", dxf_layer,
                        "10", f"{x1:.4f}", "20", f"{y1:.4f}",
                        "11", f"{x2:.4f}", "21", f"{y2:.4f}",
                    ])
            elif isinstance(seg, CircularArcSegment):
                cx, cy_up, s_deg, e_deg = arc_angles_dxf(seg)
                lines.extend([
                    "0", "ARC", "8", dxf_layer,
                    "10", f"{cx:.4f}", "20", f"{cy_up:.4f}",
                    "40", f"{seg.r:.4f}",
                    "50", f"{s_deg:.4f}",
                    "51", f"{e_deg:.4f}",
                ])
            elif isinstance(seg, QuadraticBezierSegment):
                pts = [seg.from_pt, *sample_quadratic_bezier_points(seg, 12)]
                for k in range(len(pts) - 1):
                    lines.extend([
                        "0", "LINE", "8", dxf_layer,
                        "10", f"{pts[k][0]:.4f}", "20", f"{vb_h - pts[k][1]:.4f}",
                        "11", f"{pts[k + 1][0]:.4f}", "21", f"{vb_h - pts[k + 1][1]:.4f}",
                    ])
            else:
                pts = [seg.from_pt, *sample_cubic_bezier_points(seg, 14)]
                for k in range(len(pts) - 1):
                    lines.extend([
                        "0", "LINE", "8", dxf_layer,
                        "10", f"{pts[k][0]:.4f}", "20", f"{vb_h - pts[k][1]:.4f}",
                        "11", f"{pts[k + 1][0]:.4f}", "21", f"{vb_h - pts[k + 1][1]:.4f}",
                    ])

    for ent in prims:
        dxf_layer, _ = layer_map.get(ent.layer, ("OUTER_CUT", 7))
        if isinstance(ent, CircleEntity):
            cy_up = vb_h - ent.cy
            if not is_dup_circle(dxf_layer, ent.cx, cy_up, ent.r):
                lines.extend([
                    "0", "CIRCLE", "8", dxf_layer,
                    "10", f"{ent.cx:.4f}", "20", f"{cy_up:.4f}", "40", f"{ent.r:.4f}",
                ])
        elif isinstance(ent, EllipseEntity):
            pts = []
            for step in range(48):
                ang = (step / 48.0) * math.pi * 2.0
                lx, ly = ent.rx * math.cos(ang), ent.ry * math.sin(ang)
                wx = ent.cx + lx * math.cos(ent.rotation_rad) - ly * math.sin(ent.rotation_rad)
                wy = ent.cy + lx * math.sin(ent.rotation_rad) + ly * math.cos(ent.rotation_rad)
                pts.append((wx, vb_h - wy))
            if version == "R12":
                lines.extend(["0", "POLYLINE", "8", dxf_layer, "66", "1", "70", "1"])
                for px, py in pts:
                    lines.extend(["0", "VERTEX", "8", dxf_layer, "10", f"{px:.4f}", "20", f"{py:.4f}"])
                lines.extend(["0", "SEQEND"])
            else:
                lines.extend(["0", "LWPOLYLINE", "8", dxf_layer, "90", str(len(pts)), "70", "1"])
                for px, py in pts:
                    lines.extend(["10", f"{px:.4f}", "20", f"{py:.4f}"])
        elif isinstance(ent, LineEntity):
            if not is_dup_seg(dxf_layer, ent.from_pt[0], vb_h - ent.from_pt[1], ent.to_pt[0], vb_h - ent.to_pt[1]):
                lines.extend([
                    "0", "LINE", "8", dxf_layer,
                    "10", f"{ent.from_pt[0]:.4f}", "20", f"{vb_h - ent.from_pt[1]:.4f}",
                    "11", f"{ent.to_pt[0]:.4f}", "21", f"{vb_h - ent.to_pt[1]:.4f}",
                ])
        elif isinstance(ent, CircularArcEntity):
            arc_seg = CircularArcSegment(
                ent.from_pt, ent.to_pt, ent.cx, ent.cy, ent.r,
                ent.large_arc, ent.sweep, ent.start_angle_rad, ent.end_angle_rad,
            )
            cx, cy_up, s_deg, e_deg = arc_angles_dxf(arc_seg)
            lines.extend([
                "0", "ARC", "8", dxf_layer,
                "10", f"{cx:.4f}", "20", f"{cy_up:.4f}",
                "40", f"{ent.r:.4f}",
                "50", f"{s_deg:.4f}",
                "51", f"{e_deg:.4f}",
            ])
        elif isinstance(ent, QuadraticBezierEntity):
            pts = [ent.from_pt, *sample_quadratic_bezier_points(QuadraticBezierSegment(ent.from_pt, ent.cp, ent.to_pt), 12)]
            for k in range(len(pts) - 1):
                lines.extend([
                    "0", "LINE", "8", dxf_layer,
                    "10", f"{pts[k][0]:.4f}", "20", f"{vb_h - pts[k][1]:.4f}",
                    "11", f"{pts[k + 1][0]:.4f}", "21", f"{vb_h - pts[k + 1][1]:.4f}",
                ])
        elif isinstance(ent, CubicBezierEntity):
            pts = [ent.from_pt, *sample_cubic_bezier_points(CubicBezierSegment(ent.from_pt, ent.cp1, ent.cp2, ent.to_pt), 14)]
            for k in range(len(pts) - 1):
                lines.extend([
                    "0", "LINE", "8", dxf_layer,
                    "10", f"{pts[k][0]:.4f}", "20", f"{vb_h - pts[k][1]:.4f}",
                    "11", f"{pts[k + 1][0]:.4f}", "21", f"{vb_h - pts[k + 1][1]:.4f}",
                ])
        elif isinstance(ent, ContourEntity):
            emit_ascii_contour(ent, dxf_layer)
        else:
            for sp in ent.subpaths:
                emit_ascii_contour(sp, dxf_layer)

    lines.extend(["0", "ENDSEC", "0", "EOF", ""])
    return "\n".join(lines).encode("ascii")
