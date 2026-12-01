"""Unit tests for CNC CAD/CAM EDT ridge extraction, Taubin/metric snap, CAM validation, and DXF export."""

from __future__ import annotations

import math
import sys
import types
import unittest
import xml.etree.ElementTree as ET


def _install_c_ext_stubs_if_missing() -> None:
    """Provide minimal stdlib fallbacks when C-extensions aren't installed."""
    for mod_name in (
        "cv2",
        "numpy",
        "scipy",
        "scipy.ndimage",
        "skimage",
        "skimage.measure",
        "PIL",
        "PIL.Image",
        "PIL.ImageOps",
    ):
        if mod_name in sys.modules:
            continue
        try:
            __import__(mod_name)
        except ImportError:
            stub = types.ModuleType(mod_name)
            if mod_name == "numpy":
                class _FakeCoords:
                    def __init__(self, vals: list[int]) -> None:
                        self._vals = vals

                    def __len__(self) -> int:
                        return len(self._vals)

                    def tolist(self) -> list[int]:
                        return list(self._vals)

                class _FakeArray:
                    def __init__(self, rows: list[list[int]]) -> None:
                        self._rows = rows
                        self.shape = (len(rows), len(rows[0]) if rows else 0)

                def _where(cond):  # type: ignore[no-untyped-def]
                    ys: list[int] = []
                    xs: list[int] = []
                    for y, row in enumerate(cond._rows):
                        for x, v in enumerate(row):
                            if v:
                                ys.append(y)
                                xs.append(x)
                    return _FakeCoords(ys), _FakeCoords(xs)

                class _FakeReshaped:
                    def __init__(self, pts: list[list[list[float]]]) -> None:
                        self._pts = pts

                    def __iter__(self):  # type: ignore[no-untyped-def]
                        return iter(self._pts)

                    def __len__(self) -> int:
                        return len(self._pts)

                class _FakePointsArray:
                    def __init__(self, pts: list[tuple[float, float]]) -> None:
                        self._pts = pts

                    def reshape(self, _shape):  # type: ignore[no-untyped-def]
                        return _FakeReshaped([[[float(p[0]), float(p[1])]] for p in self._pts])

                stub.ndarray = _FakeArray  # type: ignore[attr-defined]
                stub.uint8 = int  # type: ignore[attr-defined]
                stub.float32 = float  # type: ignore[attr-defined]
                stub.float64 = float  # type: ignore[attr-defined]
                stub.where = _where  # type: ignore[attr-defined]
                stub.asarray = lambda data, dtype=None: _FakePointsArray(list(data))  # type: ignore[attr-defined]
            elif mod_name == "cv2":
                def _fallback_approx(contour, epsilon, closed):  # type: ignore[no-untyped-def]
                    pts = [(float(p[0][0]), float(p[0][1])) for p in contour]
                    if len(pts) <= 2:
                        return [[[p[0], p[1]]] for p in pts]
                    if closed:
                        n = len(pts)
                        best_d = -1.0
                        split_a, split_b = 0, n // 2
                        for i in range(n):
                            opp = (i + n // 2) % n
                            d = math.hypot(pts[opp][0] - pts[i][0], pts[opp][1] - pts[i][1])
                            if d > best_d:
                                best_d, split_a, split_b = d, i, opp
                        rotated = pts[split_a:] + pts[:split_a]
                        b_idx = (split_b - split_a) % n
                        half1 = _fallback_approx([[[p[0], p[1]]] for p in rotated[: b_idx + 1]], epsilon, False)
                        half2 = _fallback_approx([[[p[0], p[1]]] for p in (rotated[b_idx:] + [rotated[0]])], epsilon, False)
                        combined = half1[:-1] + half2[:-1]
                        return combined if len(combined) >= 3 else [[[p[0], p[1]]] for p in pts[:3]]
                    first, last = pts[0], pts[-1]
                    dx, dy = last[0] - first[0], last[1] - first[1]
                    l2 = dx * dx + dy * dy
                    best_i, best_d = 0, -1.0
                    for i in range(1, len(pts) - 1):
                        d = (
                            math.hypot(pts[i][0] - first[0], pts[i][1] - first[1])
                            if l2 < 1e-8
                            else abs(dy * pts[i][0] - dx * pts[i][1] + last[0] * first[1] - last[1] * first[0]) / math.sqrt(l2)
                        )
                        if d > best_d:
                            best_d, best_i = d, i
                    if best_d > epsilon:
                        left = _fallback_approx([[[p[0], p[1]]] for p in pts[: best_i + 1]], epsilon, False)
                        right = _fallback_approx([[[p[0], p[1]]] for p in pts[best_i:]], epsilon, False)
                        return left[:-1] + right
                    return [[[first[0], first[1]]], [[last[0], last[1]]]]

                stub.approxPolyDP = _fallback_approx  # type: ignore[attr-defined]
                stub.CC_STAT_LEFT = 0  # type: ignore[attr-defined]
                stub.CC_STAT_TOP = 1  # type: ignore[attr-defined]
                stub.CC_STAT_WIDTH = 2  # type: ignore[attr-defined]
                stub.CC_STAT_HEIGHT = 3  # type: ignore[attr-defined]
                stub.CC_STAT_AREA = 4  # type: ignore[attr-defined]
                stub.connectedComponentsWithStats = lambda m, connectivity=8: (1, m, [[0, 0, 0, 0, 0]], [[0.0, 0.0]])  # type: ignore[attr-defined]
            elif mod_name == "scipy":
                stub.ndimage = types.ModuleType("scipy.ndimage")  # type: ignore[attr-defined]
            elif mod_name == "scipy.ndimage":
                stub.distance_transform_edt = lambda m: m  # type: ignore[attr-defined]
            elif mod_name == "skimage":
                stub.measure = types.ModuleType("skimage.measure")  # type: ignore[attr-defined]
            elif mod_name == "skimage.measure":
                stub.find_contours = lambda m, level=0.5: []  # type: ignore[attr-defined]
            elif mod_name == "PIL":
                stub.Image = types.ModuleType("PIL.Image")  # type: ignore[attr-defined]
                stub.ImageOps = types.ModuleType("PIL.ImageOps")  # type: ignore[attr-defined]
            elif mod_name == "PIL.Image":
                stub.Image = type("Image", (), {})  # type: ignore[attr-defined]
            sys.modules[mod_name] = stub


_install_c_ext_stubs_if_missing()

import numpy as np  # noqa: E402
from preprocessor import compute_auto_min_area_px2  # noqa: E402
from vectorizer import (  # noqa: E402
    APEX_MAX_ANGLE_DEG,
    APEX_MERGE_DIST_MM,
    CORNER_ANGLE_DEG_THRESHOLD,
    DASH_ASPECT_RATIO_THRESHOLD,
    DASH_MAX_THICKNESS_MM,
    LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD,
    SVG_NS,
    CncCircle,
    CncPath,
    PeriodicGridInfo,
    TileRepeatConfig,
    _align_global_collinear_polygons,
    _apply_tile_repeat,
    _build_path_with_arcs,
    _classify_containment_loops,
    _collapse_ortho_corner_antialiasing,
    _detect_horizontal_text_row_indices,
    _enforce_slot_arc_tangency,
    _ensure_winding_order,
    _extract_skeleton_chains,
    _find_sharp_corners,
    _fit_cad_non_arc_span,
    _fit_closed_contour_hybrid,
    _fit_closed_contour_hybrid_with_stats,
    _fit_contour_segment,
    _fit_open_arc_between_corners,
    _fit_organic_closed_loop,
    _fmt,
    _is_canvas_border_artifact,
    _is_smooth_circular_arc,
    _morph_close_color_mask_1px,
    _signed_polygon_area,
    _snap_orthogonal_45,
    _vectorize_single_color_contours,
    _weld_corner_vertices,
    classify_line_art_vs_fill,
    collapse_double_wall_pocket_pair,
    collapse_hollow_skeleton_loops,
    collapse_line_art_double_wall_loops,
    collapse_thin_dash_loops,
    detect_engine_mode,
    detect_hollow_outlined_strokes,
    detect_periodic_grid,
    export_dxf,
    fit_circle_taubin,
    is_micro_feature_loop,
    merge_parallel_stroke_paths,
    snap_metric_hole_diameter,
    snap_periodic_grid_polygons,
    snap_sharp_apex_intersections,
    validate_cam_manufacturability,
    vectorize_cnc,
)


class _MaskWrapper:
    def __init__(self, rows: list[list[int]]) -> None:
        self._rows = rows
        self.shape = (len(rows), len(rows[0]))

    def __gt__(self, other: int) -> "_MaskWrapper":
        return _MaskWrapper([[1 if v > other else 0 for v in r] for r in self._rows])


class TestCncUpgrades(unittest.TestCase):
    def test_fmt_and_orthogonal_snap(self) -> None:
        self.assertEqual(_fmt(-0.0001), "0")
        snapped = _snap_orthogonal_45([(0.0, 0.0), (100.0, 2.0), (100.5, 90.0)], closed=False)
        self.assertAlmostEqual(snapped[1][1], 0.0, places=4)
        self.assertAlmostEqual(snapped[2][0], snapped[1][0], places=4)

    def test_arc_gate_rejects_short_segments_under_24px(self) -> None:
        short_arc = [
            (50.0 + 14.0 * math.cos(t), 50.0 + 14.0 * math.sin(t))
            for t in [i * 0.1 for i in range(14)]
        ]
        self.assertFalse(_is_smooth_circular_arc(short_arc, 50.0, 50.0, 14.0, 40.0, True))

    def test_slot_arc_tangency_matches_parallel_wall_radius(self) -> None:
        in_seg = [(100.0, 40.0), (200.0, 40.0)]
        out_seg = [(200.0, 100.0), (100.0, 100.0)]
        p_s, p_e, r_tan = _enforce_slot_arc_tangency(
            in_seg, out_seg, (200.0, 40.0), (200.0, 100.0), 34.5
        )
        self.assertAlmostEqual(r_tan, 30.0, places=4)
        self.assertAlmostEqual(math.hypot(p_e[0] - p_s[0], p_e[1] - p_s[1]), 60.0, places=4)

    def test_find_sharp_corners_splits_at_over_38_degrees(self) -> None:
        pts = (
            [(10.0, float(y)) for y in range(20, 100, 4)]
            + [(float(x), 100.0) for x in range(14, 50, 4)]
            + [(50.0 + 40.0 * math.cos(t), 60.0 + 40.0 * math.sin(t)) for t in [math.pi / 2 - i * 0.15 for i in range(1, 21)]]
            + [(float(x), 20.0) for x in range(46, 10, -4)]
        )
        corners = _find_sharp_corners(pts, angle_threshold_deg=38.0)
        self.assertGreaterEqual(len(corners), 2)

    def test_fit_contour_segment_emits_L_for_straight_and_C_for_curve(self) -> None:
        straight = [(0.0, float(y)) for y in range(0, 60, 5)]
        res_line = _fit_contour_segment(straight)
        self.assertEqual(len(res_line), 1)
        self.assertEqual(res_line[0][0], "L")

        curve = [(40.0 * math.cos(t), 40.0 * math.sin(t)) for t in [i * 0.08 for i in range(20)]]
        res_curve = _fit_contour_segment(curve)
        self.assertGreaterEqual(len(res_curve), 1)
        self.assertEqual(res_curve[0][0], "C")

    def test_extract_skeleton_chains_closed_rect(self) -> None:
        grid = [[0 for _ in range(8)] for _ in range(8)]
        for x in range(1, 7):
            grid[1][x] = 1
            grid[6][x] = 1
        for y in range(1, 7):
            grid[y][1] = 1
            grid[y][6] = 1
        arr = np.array(grid) if hasattr(np, "array") else _MaskWrapper(grid)
        chains = _extract_skeleton_chains(arr)  # type: ignore[arg-type]
        self.assertEqual(len(chains), 1)
        self.assertTrue(chains[0][1])

    def test_vectorize_cnc_rejects_non_positive_width(self) -> None:
        with self.assertRaises(ValueError):
            vectorize_cnc(b"fake", target_width_mm=-5.0)

    def test_svg_namespace_clean(self) -> None:
        root = ET.Element(f"{{{SVG_NS}}}svg", {"width": "100mm", "height": "50mm", "viewBox": "0 0 100 50"})
        xml = ET.tostring(root, encoding="unicode")
        self.assertIn('width="100mm"', xml)

    def test_hybrid_contour_merges_collinear_edges_and_snaps_tilted_rect(self) -> None:
        tilt = math.tan(math.radians(0.3))
        rect_pts = (
            [(100.0 + (i / 40.0) * 800.0, 100.0 + (i / 40.0) * 800.0 * tilt) for i in range(40)]
            + [(900.0 - (i / 30.0) * 400.0 * tilt, 104.0 + (i / 30.0) * 400.0) for i in range(30)]
            + [(898.0 - (i / 40.0) * 800.0, 504.0 - (i / 40.0) * 800.0 * tilt) for i in range(40)]
            + [(98.0 + (i / 30.0) * 400.0 * tilt, 500.0 - (i / 30.0) * 400.0) for i in range(30)]
        )
        d_str, b_cnt = _fit_closed_contour_hybrid(rect_pts, scale_mm=0.1)
        self.assertEqual(b_cnt, 0)
        self.assertNotIn("C", d_str)
        hv_count = sum(1 for ch in d_str if ch in ("H", "V", "L"))
        self.assertGreaterEqual(hv_count, 3)
        self.assertLessEqual(hv_count, 4)

    def test_hybrid_contour_preserves_smooth_circle_beziers(self) -> None:
        circle_pts = [
            (300.0 + 200.0 * math.cos(2.0 * math.pi * i / 120.0), 300.0 + 200.0 * math.sin(2.0 * math.pi * i / 120.0))
            for i in range(120)
        ]
        d_circ, b_circ, a_circ, l_circ = _fit_closed_contour_hybrid_with_stats(circle_pts, scale_mm=0.1)
        self.assertEqual(a_circ, 2)
        self.assertEqual(b_circ, 0)
        self.assertEqual(l_circ, 0)
        self.assertIn("A", d_circ)

        ellipse_pts = [
            (300.0 + 240.0 * math.cos(2.0 * math.pi * i / 120.0), 300.0 + 130.0 * math.sin(2.0 * math.pi * i / 120.0))
            for i in range(120)
        ]
        d_str, b_cnt = _fit_closed_contour_hybrid(ellipse_pts, scale_mm=0.1)
        self.assertGreaterEqual(b_cnt, 2)
        self.assertIn("C", d_str)

    def test_taubin_metric_snap_winding_validator_and_dxf_export(self) -> None:
        arc = [(50.0 + 25.0 * math.cos(i * 0.1), 50.0 + 25.0 * math.sin(i * 0.1)) for i in range(16)]
        fit = fit_circle_taubin(arc)
        self.assertIsNotNone(fit)
        assert fit is not None
        self.assertAlmostEqual(fit[2], 25.0, places=2)
        self.assertAlmostEqual(snap_metric_hole_diameter(2.95, 0.15), 3.0, places=4)

        ccw = _ensure_winding_order([(0.0, 0.0), (10.0, 0.0), (10.0, 10.0), (0.0, 10.0)], "ccw")
        self.assertLess(_signed_polygon_area(ccw), 0.0)

        cam = validate_cam_manufacturability(
            [], [CncPath(d="M0 0H100V100H0Z", layer="outer_perimeter")],
            [CncCircle(cx=20.0, cy=20.0, r=0.35, layer="inner_pockets")],
            [CncPath(d="M10 40H30V60H10Z", layer="inner_pockets"), CncPath(d="M30.5 40H50V60H30.5Z", layer="inner_pockets")],
            kerf_mm=0.2, min_bridge_mm=1.0, min_hole_mm=0.8,
        )
        self.assertEqual(cam.sub_kerf_hole_count, 1)
        self.assertGreaterEqual(cam.thin_bridge_count, 1)

        sample_svg = (
            '<?xml version="1.0" encoding="UTF-8"?>\n'
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" width="100mm" height="50mm">'
            '<g id="outer_perimeter"><path d="M5 5H95V45H5Z" /></g>'
            '<g id="inner_pockets"><circle cx="25" cy="25" r="5" /></g>'
            '<g id="centerlines_score"><path d="M10 25H90" /></g>'
            '</svg>'
        )
        dxf_text = export_dxf(sample_svg).decode("ascii")
        self.assertIn("OUTER_CUT", dxf_text)
        self.assertIn("INNER_POCKET", dxf_text)
        self.assertIn("ETCH_SCORE", dxf_text)
        self.assertIn("CIRCLE", dxf_text)

    def test_global_collinear_alignment_and_auto_mode_rules(self) -> None:
        aligned = _align_global_collinear_polygons(
            [
                ([(100.0, 100.0), (300.0, 100.4), (300.3, 200.0), (100.1, 199.7)], True),
                ([(400.0, 100.6), (600.0, 100.2), (599.8, 200.1), (400.2, 199.9)], True),
            ],
            scale_mm=0.1,
            angle_snap=True,
        )
        self.assertAlmostEqual(aligned[0][0][1], aligned[0][1][1], places=5)
        self.assertAlmostEqual(aligned[1][0][1], aligned[1][1][1], places=5)
        self.assertAlmostEqual(aligned[0][0][1], aligned[1][0][1], places=5)
        self.assertAlmostEqual(aligned[0][1][0], aligned[0][2][0], places=5)

        self.assertGreaterEqual(compute_auto_min_area_px2(900, 520), 4)
        if hasattr(np, "zeros"):
            mask = np.zeros((40, 40), dtype=np.uint8)
            mask[5:35, 5:35] = 1
            edt = np.ones((40, 40), dtype=np.float32) * 3.0
            self.assertEqual(
                detect_engine_mode(mask, edt, distinct_color_count=3),
                "contour_logo",
            )
            self.assertEqual(
                detect_engine_mode(mask, edt, distinct_color_count=1),
                "polygonal_fretwork",
            )

    def test_organic_curve_containment_and_tile_repeat(self) -> None:
        self.assertTrue(_is_canvas_border_artifact(1.0, 99.0, 1.0, 99.0, 100, 100))
        self.assertFalse(_is_canvas_border_artifact(5.0, 95.0, 5.0, 95.0, 100, 100))

        # Framed panel: 1 outer border + 2 inner cutouts (never inverted!)
        cand_loops = [
            ([(2.0, 2.0), (98.0, 2.0), (98.0, 98.0), (2.0, 98.0)], 9216.0, 9216.0, (2.0, 98.0, 2.0, 98.0)),
            ([(12.0, 12.0), (42.0, 12.0), (42.0, 42.0), (12.0, 42.0)], 900.0, 900.0, (12.0, 42.0, 12.0, 42.0)),
            ([(56.0, 12.0), (88.0, 12.0), (88.0, 42.0), (56.0, 42.0)], 960.0, 960.0, (56.0, 88.0, 12.0, 42.0)),
        ]
        ordered = _classify_containment_loops(cand_loops, 100, 100)
        outers = [item for item in ordered if item[2]]
        pockets = [item for item in ordered if not item[2]]
        self.assertEqual(len(outers), 1)
        self.assertEqual(len(pockets), 2)

        # Pointed botanical leaf contour: sharp >45° tips + smooth G1 Beziers between them
        leaf_pts: list[tuple[float, float]] = []
        for i in range(25):
            t = i / 25.0
            x = 20.0 + t * 80.0
            y = 50.0 - 22.0 * math.sin(math.pi * t)
            leaf_pts.append((x, y))
        for i in range(25):
            t = 1.0 - (i / 25.0)
            x = 20.0 + t * 80.0
            y = 50.0 + 22.0 * math.sin(math.pi * t)
            leaf_pts.append((x, y))
        d_str, b_cnt, _l_cnt = _fit_organic_closed_loop(
            leaf_pts, scale_mm=0.2, upscale_factor=1.0, angle_snap=False, desired_winding="cw", error_tolerance_mm=0.08
        )
        self.assertGreaterEqual(b_cnt, 2)
        self.assertIn("C", d_str)

        # Tile repeat: 2x2 grid with mirror_alternate preserves spanning frame & welds edges
        _oc, out_p, _pc, pock_p, _cp, applied = _apply_tile_repeat(
            TileRepeatConfig(
                enabled=True,
                cols=2,
                rows=2,
                source_unit="top_left",
                mirror_alternate=True,
                weld_tolerance_mm=0.05,
            ),
            width_mm=100.0,
            height_mm=100.0,
            decimals=3,
            outer_circles=[],
            outer_paths=[CncPath(d="M0 0H100V100H0Z", layer="outer_perimeter")],
            pocket_circles=[],
            pocket_paths=[
                CncPath(d="M10 10L49.98 25L10 40Z", layer="inner_pockets"),
                CncPath(d="M60 12L88 26L60 38Z", layer="inner_pockets"),
            ],
            centerline_paths=[],
        )
        self.assertTrue(applied)
        self.assertEqual(len(out_p), 1)
        self.assertEqual(len(pock_p), 4)
        self.assertIn("50", pock_p[0].d)

    def test_upgrade1_micro_chamfer_weld_and_corner_intersection(self) -> None:
        # 1-segment micro-chamfer (1.4px < 4px) between long (>20px) 90-deg walls welds to exact (100, 0)
        welded = _weld_corner_vertices(
            [(0.0, 0.0), (99.0, 0.0), (100.0, 1.0), (100.0, 100.0), (0.0, 100.0)],
            closed=True,
            max_micro_len_px=4.0,
            min_neighbor_len_px=20.0,
        )
        self.assertEqual(len(welded), 4)
        self.assertAlmostEqual(welded[1][0], 100.0, places=4)
        self.assertAlmostEqual(welded[1][1], 0.0, places=4)

        # Intentional 10px chamfer (> max_micro_len_px) stays preserved
        chamfered = _weld_corner_vertices(
            [(0.0, 0.0), (90.0, 0.0), (100.0, 10.0), (100.0, 100.0), (0.0, 100.0)],
            closed=True,
            max_micro_len_px=4.0,
            min_neighbor_len_px=20.0,
        )
        self.assertEqual(len(chamfered), 5)

    def test_upgrade2_corner_segmented_keyway_bore_and_obround_slot_arcs(self) -> None:
        # Keyway bore: circular radius 40 centered at (100, 100) interrupted by top rectangular keyway
        cx, cy, r = 100.0, 100.0, 40.0
        half_kw = 8.0
        a_right = math.asin(half_kw / r) - math.pi * 0.5  # top-right intersection (~ -78.5 deg)
        a_left = -math.pi * 0.5 - math.asin(half_kw / r)  # top-left intersection (~ -101.5 deg)
        kw_top_y = 50.0
        kw_y_hit = cy - math.sqrt(r * r - half_kw * half_kw)
        arc_sweep = (2.0 * math.pi + a_left) - a_right  # ~337 deg clockwise in Y-down
        keyway_pts: list[tuple[float, float]] = []
        # 1. Right wall going up to keyway roof, across roof, down left wall
        for k in range(8):
            t = k / 7.0
            keyway_pts.append((cx + half_kw, kw_y_hit + t * (kw_top_y - kw_y_hit)))
        for k in range(1, 8):
            t = k / 7.0
            keyway_pts.append((cx + half_kw - t * (2.0 * half_kw), kw_top_y))
        for k in range(1, 8):
            t = k / 7.0
            keyway_pts.append((cx - half_kw, kw_top_y + t * (kw_y_hit - kw_top_y)))
        # 2. Main circular bore from a_left CW down/around to a_right
        arc_steps = 64
        for k in range(1, arc_steps):
            ang = a_left - (k / float(arc_steps)) * arc_sweep
            keyway_pts.append((cx + r * math.cos(ang), cy + r * math.sin(ang)))

        d_kw, arcs_kw, bez_kw, lines_kw, poly_kw = _build_path_with_arcs(
            keyway_pts,
            closed=True,
            scale_mm=0.25,
            epsilon_px=1.0,
            upscale_factor=1.0,
            angle_snap=True,
            desired_winding="cw",
            allow_beziers=False,
        )
        self.assertIsNone(poly_kw)
        self.assertEqual(bez_kw, 0)
        self.assertEqual(arcs_kw, 1, f"Expected single A arc on keyway bore, got {arcs_kw}: {d_kw}")
        self.assertGreaterEqual(lines_kw, 3)
        self.assertIn("A", d_kw)

        # Obround slot (2x-upscaled): 2 parallel horizontal walls + 2 semicircular ends (r=60px)
        slot_pts: list[tuple[float, float]] = []
        for k in range(40):
            slot_pts.append((200.0 + (k / 40.0) * 200.0, 80.0))
        for k in range(48):
            ang = -math.pi * 0.5 + (k / 48.0) * math.pi
            slot_pts.append((400.0 + 60.0 * math.cos(ang), 140.0 + 60.0 * math.sin(ang)))
        for k in range(40):
            slot_pts.append((400.0 - (k / 40.0) * 200.0, 200.0))
        for k in range(48):
            ang = math.pi * 0.5 + (k / 48.0) * math.pi
            slot_pts.append((200.0 + 60.0 * math.cos(ang), 140.0 + 60.0 * math.sin(ang)))

        d_slot, arcs_slot, bez_slot, lines_slot, _poly_slot = _build_path_with_arcs(
            slot_pts,
            closed=True,
            scale_mm=0.125,
            epsilon_px=1.0,
            upscale_factor=2.0,
            angle_snap=True,
            desired_winding="cw",
            allow_beziers=False,
        )
        self.assertEqual(bez_slot, 0)
        self.assertEqual(arcs_slot, 2, f"Expected 2 semicircular A arcs on obround slot, got {arcs_slot}: {d_slot}")
        self.assertEqual(lines_slot, 2, f"Expected 2 straight walls with zero closing stub, got {lines_slot}: {d_slot}")
        self.assertEqual(d_slot.count("A"), 2)

    def test_upgrade3_graphic_fill_primitives_and_single_color_contours(self) -> None:
        # Isolated circular dot -> emits native filled CncCircle
        dot_loop = [
            (200.0 + 30.0 * math.cos(2.0 * math.pi * i / 48.0), 200.0 + 30.0 * math.sin(2.0 * math.pi * i / 48.0))
            for i in range(48)
        ]
        # Concentric ring (outer + inner circular loops) -> emits compound path with 4 A arcs, 0 C Beziers
        ring_outer = [
            (500.0 + 90.0 * math.cos(2.0 * math.pi * i / 80.0), 200.0 + 90.0 * math.sin(2.0 * math.pi * i / 80.0))
            for i in range(80)
        ]
        ring_inner = [
            (500.0 + 55.0 * math.cos(2.0 * math.pi * i / 80.0), 200.0 + 55.0 * math.sin(2.0 * math.pi * i / 80.0))
            for i in range(80)
        ]
        circles, compound, b_cnt, a_cnt, _l_cnt, h_cnt = _vectorize_single_color_contours(
            [dot_loop, ring_outer, ring_inner],
            fill_hex="#ef4444",
            scale_mm=0.1,
            min_area=16.0,
            min_perim=14.0,
            upscale_factor=1.0,
            decimals=2,
        )
        self.assertEqual(len(circles), 1)
        self.assertEqual(circles[0].fill, "#ef4444")
        self.assertEqual(circles[0].stroke, "none")
        self.assertIsNotNone(compound)
        assert compound is not None
        self.assertEqual(compound.fill_rule, "evenodd")
        self.assertEqual(a_cnt, 4)
        self.assertEqual(b_cnt, 0)
        self.assertEqual(h_cnt, 1)

        # Mixed contour: 3 straight walls meeting a crisp-cornered dome arch -> emits >=3 H/V/L and A/C primitives
        mixed_pts = (
            [(50.0 + i * 5.0, 200.0) for i in range(40)]
            + [(250.0, 200.0 - i * 4.0) for i in range(21)]
            + [(250.0 - i * 5.0, 120.0 - 50.0 * math.sin(math.pi * (i / 40.0))) for i in range(1, 40)]
            + [(50.0, 120.0 + i * 4.0) for i in range(20)]
        )
        d_mix, b_mix, a_mix, l_mix = _fit_closed_contour_hybrid_with_stats(mixed_pts, scale_mm=0.1, decimals=2, upscale_factor=1.0)
        self.assertGreaterEqual(l_mix, 3)
        self.assertGreaterEqual(b_mix + a_mix, 1)
        self.assertIn("Z", d_mix)

    def test_upgrade4_double_wall_pocket_collapse(self) -> None:
        outer_sq = [(100.0, 100.0), (200.0, 100.0), (200.0, 200.0), (100.0, 200.0)]
        inner_sq = [(102.0, 102.0), (198.0, 102.0), (198.0, 198.0), (102.0, 198.0)]
        mid = collapse_double_wall_pocket_pair(outer_sq, inner_sq, 10000.0, 9216.0, scale_mm=0.1)
        self.assertIsNotNone(mid)
        assert mid is not None
        self.assertEqual(len(mid), 4)
        self.assertAlmostEqual(mid[0][0], 101.0, places=4)
        self.assertAlmostEqual(mid[0][1], 101.0, places=4)

        # Offset >= 0.45 mm (5 px * 0.1 = 0.5 mm) must NOT collapse
        wide_inner = [(105.0, 105.0), (195.0, 105.0), (195.0, 195.0), (105.0, 195.0)]
        self.assertIsNone(collapse_double_wall_pocket_pair(outer_sq, wide_inner, 10000.0, 8100.0, scale_mm=0.1))

    def test_upgrade5_periodic_grid_detection_and_canonical_snap(self) -> None:
        # Construct 4x1 periodic grid mask (cols=4, dx=48px, span_w=192px, span_h=60px)
        w, h = 240, 90
        rows = [[0] * w for _ in range(h)]
        for y in range(15, 75):
            for x in range(20, 212):
                # Solid frame with 4 identical interior pockets (period 48px)
                rows[y][x] = 1
        for k in range(4):
            px0 = 20 + k * 48 + 10
            for y in range(25, 65):
                for x in range(px0, px0 + 28):
                    rows[y][x] = 0

        grid = detect_periodic_grid(_MaskWrapper(rows), w, h, scale_mm=0.5)
        self.assertIsNotNone(grid)
        assert grid is not None
        self.assertEqual(grid.cols, 4)
        self.assertEqual(grid.rows, 1)
        self.assertAlmostEqual(grid.dx_px, 48.0, delta=1.5)

        # Jittered triangles + circles snap to identical canonical median geometry
        raw_tris = [
            [
                (30.0 + k * grid.dx_px + (1.4 if k == 2 else 0.0), 65.0),
                (44.0 + k * grid.dx_px, 25.0 + (-1.2 if k == 1 else 0.0)),
                (58.0 + k * grid.dx_px, 65.0),
            ]
            for k in range(4)
        ]
        raw_circles = [
            CncCircle(
                cx=(44.0 + k * grid.dx_px) * 0.5 + (0.6 if k == 3 else 0.0),
                cy=45.0 * 0.5,
                r=5.0 + (0.2 if k == 0 else 0.0),
                layer="inner_pockets",
            )
            for k in range(4)
        ]
        snapped_polys, snapped_circles = snap_periodic_grid_polygons(grid, raw_tris, raw_circles)
        widths = {round(pts[2][0] - pts[0][0], 4) for pts in snapped_polys}
        self.assertEqual(len(widths), 1, f"Expected identical triangle base widths, got {widths}")
        radii = {round(c.r, 4) for c in snapped_circles}
        self.assertEqual(len(radii), 1, f"Expected identical median circle radii, got {radii}")
        spacings = {round(snapped_circles[k + 1].cx - snapped_circles[k].cx, 4) for k in range(3)}
        self.assertEqual(len(spacings), 1, f"Expected uniform circle spacing, got {spacings}")

    def test_master_engine_spec_line_art_dashes_apex_and_mask_close(self) -> None:
        # 1. Verify tunable thresholds
        self.assertEqual(LINE_ART_PERIMETER_AREA_RATIO_THRESHOLD, 18.0)
        self.assertEqual(DASH_ASPECT_RATIO_THRESHOLD, 3.5)
        self.assertEqual(DASH_MAX_THICKNESS_MM, 1.2)
        self.assertEqual(CORNER_ANGLE_DEG_THRESHOLD, 35.0)
        self.assertEqual(APEX_MERGE_DIST_MM, 0.4)
        self.assertEqual(APEX_MAX_ANGLE_DEG, 110.0)

        # 2. Line-Art vs Fill Classifier (thin frame vs solid square)
        w, h = 80, 80
        thin_rows = [[0] * w for _ in range(h)]
        thin_edt = [[0.0] * w for _ in range(h)]
        for y in range(10, 70):
            for x in range(10, 70):
                if x < 12 or x >= 68 or y < 12 or y >= 68:
                    thin_rows[y][x] = 1
                    thin_edt[y][x] = 1.0
        la_res = classify_line_art_vs_fill(_MaskWrapper(thin_rows), thin_edt, scale_mm=0.25)
        self.assertTrue(la_res["is_line_art"])
        self.assertEqual(la_res["kind"], "line_art")
        self.assertGreater(la_res["perimeter_area_ratio"], 18.0)

        solid_rows = [[0] * w for _ in range(h)]
        solid_edt = [[0.0] * w for _ in range(h)]
        for y in range(15, 65):
            for x in range(15, 65):
                solid_rows[y][x] = 1
                solid_edt[y][x] = float(min(x - 14, 65 - x, y - 14, 65 - y))
        fill_res = classify_line_art_vs_fill(_MaskWrapper(solid_rows), solid_edt, scale_mm=0.25)
        self.assertFalse(fill_res["is_line_art"])
        self.assertEqual(fill_res["kind"], "fill")

        # 3. Parallel stroke merge (< 1.5 * stroke_width)
        merged = merge_parallel_stroke_paths(
            [
                [(10.0, 48.5), (50.0, 48.5), (90.0, 48.5)],
                [(10.0, 51.5), (50.0, 51.5), (90.0, 51.5)],
            ],
            estimated_stroke_width_px=4.0,
            closed=False,
        )
        self.assertEqual(len(merged), 1)
        self.assertAlmostEqual(merged[0][1][1], 50.0, places=3)

        # 4. Thin-Dash Collapse: narrow dash collapses, solid square stays
        dash_loop = ([(10.0, 10.0), (50.0, 10.0), (50.0, 16.0), (10.0, 16.0)], 240.0)
        square_loop = ([(10.0, 30.0), (40.0, 30.0), (40.0, 60.0), (10.0, 60.0)], 900.0)
        kept, dashes = collapse_thin_dash_loops([dash_loop, square_loop], scale_mm=0.1)
        self.assertEqual(len(kept), 1)
        self.assertEqual(len(dashes), 1)
        self.assertEqual(len(dashes[0]), 2)
        self.assertAlmostEqual(dashes[0][0][1], 13.0, places=3)
        self.assertAlmostEqual(dashes[0][1][1], 13.0, places=3)

        # 5. 1px morphological closing seals a pinhole
        mask_with_hole = [
            [0, 0, 0, 0, 0, 0, 0],
            [0, 1, 1, 1, 1, 1, 0],
            [0, 1, 1, 1, 1, 1, 0],
            [0, 1, 1, 0, 1, 1, 0],
            [0, 1, 1, 1, 1, 1, 0],
            [0, 1, 1, 1, 1, 1, 0],
            [0, 0, 0, 0, 0, 0, 0],
        ]
        closed_mask = _morph_close_color_mask_1px(_MaskWrapper(mask_with_hole))
        closed_rows = closed_mask._rows if hasattr(closed_mask, "_rows") else closed_mask
        self.assertEqual(closed_rows[3][3], 1)

        # 6. Sharp-Apex Intersection Snap merges truncated sharp triangle tip (<0.4mm, <110 deg)
        # Left edge passes through (20, 80)->(49, 22), right edge through (51, 22)->(80, 80) -> exact apex (50, 20)
        truncated_tri = [(20.0, 80.0), (49.0, 22.0), (51.0, 22.0), (80.0, 80.0)]
        snapped_tri = snap_sharp_apex_intersections(truncated_tri, closed=True, scale_mm=0.1)
        self.assertEqual(len(snapped_tri), 3)
        self.assertAlmostEqual(snapped_tri[1][0], 50.0, places=3)
        self.assertAlmostEqual(snapped_tri[1][1], 20.0, places=3)

        # Wide chamfer (> 110 deg interior angle) must NOT snap into a sharp apex
        wide_chamfer = [(0.0, 20.0), (19.0, 20.0), (20.0, 19.0), (20.0, 0.0), (0.0, 0.0)]
        # Wait: 90 deg is < 110 deg; test an obtuse 135-deg chamfer where interior angle = 135 >= 110
        obtuse_poly = [(0.0, 0.0), (20.0, 0.0), (21.5, 1.5), (30.0, 10.0), (0.0, 30.0)]
        snapped_obtuse = snap_sharp_apex_intersections(obtuse_poly, closed=True, scale_mm=0.1)
        self.assertEqual(len(snapped_obtuse), 5)

    def test_hollow_double_wall_cube_counters_and_line_art_collapse(self) -> None:
        def sq(x0: float, y0: float, x1: float, y1: float) -> list[tuple[float, float]]:
            return [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]

        # 1. Hollow 'O' 4-level nesting (0->1->2->3) + 3-face isometric cube (4->5->[6,7,8])
        loops = [
            (sq(40.0, 40.0, 140.0, 160.0), 12000.0, True, -1),   # 0: outer wall outside
            (sq(46.0, 46.0, 134.0, 154.0), 9504.0, False, 0),    # 1: outer wall inside
            (sq(70.0, 70.0, 110.0, 130.0), 2400.0, False, 1),    # 2: counter outside
            (sq(76.0, 76.0, 104.0, 124.0), 1344.0, False, 2),    # 3: counter inside
            (sq(200.0, 40.0, 320.0, 160.0), 14400.0, True, -1),  # 4: cube outer
            (sq(206.0, 46.0, 314.0, 154.0), 11664.0, False, 4),  # 5: cube inner cavity enclosing 3 faces
            (sq(214.0, 54.0, 258.0, 98.0), 1936.0, False, 5),    # 6: cube face 1
            (sq(262.0, 54.0, 306.0, 98.0), 1936.0, False, 5),    # 7: cube face 2
            (sq(214.0, 102.0, 306.0, 146.0), 4048.0, False, 5),  # 8: cube face 3
        ]
        res = detect_hollow_outlined_strokes(loops, scale_mm=0.2)
        self.assertTrue(res["is_hollow_outlined"])
        # Inner counter (2,3) and all 3 cube faces (6,7,8) must NOT be wiped out
        for keep_idx in (0, 2, 4, 6, 7, 8):
            self.assertNotIn(keep_idx, res["suppressed_indices"])
        for drop_idx in (1, 3, 5):
            self.assertIn(drop_idx, res["suppressed_indices"])

        # 2. collapse_hollow_skeleton_loops merges twin skeleton rings within HOLLOW_WALL_MAX_OFFSET_MM
        collapsed_sk = collapse_hollow_skeleton_loops(
            [(sq(10.0, 10.0, 110.0, 110.0), 10000.0), (sq(16.0, 16.0, 104.0, 104.0), 7744.0)],
            scale_mm=0.1,
        )
        self.assertEqual(len(collapsed_sk), 1)

        # 3. collapse_line_art_double_wall_loops preserves deep concentric inner bore (r=44 enclosing r=22)
        la_loops = [
            (sq(10.0, 10.0, 110.0, 110.0), 10000.0, True, -1),  # outer frame outside
            (sq(16.0, 16.0, 104.0, 104.0), 7744.0, False, 0),   # outer frame inside (0.6mm stroke)
            (sq(20.0, 20.0, 100.0, 100.0), 6400.0, False, 1),   # r=44 outer wall
            (sq(25.0, 25.0, 95.0, 95.0), 4900.0, False, 2),     # r=44 inner wall (0.5mm stroke)
            (sq(45.0, 45.0, 75.0, 75.0), 900.0, False, 3),      # r=22 outer wall (2.0mm away from r=44)
            (sq(49.0, 49.0, 71.0, 71.0), 484.0, False, 4),      # r=22 inner wall (0.4mm stroke)
        ]
        sup, mids = collapse_line_art_double_wall_loops(la_loops, scale_mm=0.1, stroke_width_mm=0.6)
        self.assertIn(1, sup)
        self.assertIn(3, sup)
        self.assertIn(5, sup)
        self.assertNotIn(4, sup)
        self.assertIn(0, mids)
        self.assertIn(2, mids)
        self.assertIn(4, mids)

    def test_precision_bugfixes_1_to_4_and_typography_cam(self) -> None:
        # 1. Fix #2: Ortho AA corner bevel collapse (<1.2mm -> crisp 90 deg; >=1.5mm chamfer preserved)
        aa_stub = [(0.0, 0.0), (96.0, 0.0), (100.0, 4.0), (100.0, 100.0), (0.0, 100.0)]
        debeveled = _collapse_ortho_corner_antialiasing(aa_stub, closed=True, scale_mm=0.15, upscale_factor=1.0)
        self.assertEqual(len(debeveled), 4)
        self.assertAlmostEqual(debeveled[1][0], 100.0, places=4)
        self.assertAlmostEqual(debeveled[1][1], 0.0, places=4)

        intentional_chamfer = [(0.0, 0.0), (80.0, 0.0), (100.0, 20.0), (100.0, 100.0), (0.0, 100.0)]
        kept_chamfer = _collapse_ortho_corner_antialiasing(intentional_chamfer, closed=True, scale_mm=0.25, upscale_factor=1.0)
        self.assertEqual(len(kept_chamfer), 5)

        # 2. Fix #3: Curved non-circular profile with allow_beziers=True emits Cubic Beziers (C)
        bowl_pts = (
            [(50.0, 50.0), (250.0, 50.0)]
            + [(150.0 + 100.0 * (1.0 - (t / 24.0) ** 1.4), 50.0 + (t / 24.0) * 140.0) for t in range(1, 25)]
            + [(150.0 - 100.0 * (1.0 - (t / 24.0) ** 1.4), 190.0 - (t / 24.0) * 140.0) for t in range(0, 24)]
        )
        d_curv, _arcs, b_cnt, _lines, poly_curv = _build_path_with_arcs(
            bowl_pts,
            closed=True,
            scale_mm=0.25,
            epsilon_px=1.0,
            upscale_factor=1.0,
            angle_snap=True,
            desired_winding="cw",
            allow_beziers=True,
        )
        self.assertIsNone(poly_curv)
        self.assertGreater(b_cnt, 0)
        self.assertIn("C", d_curv)

        # 3. Fix #4: Horizontal text row protection + tiny pinhole suppression + typography CAM exemption
        row_bboxes = [
            (20.0, 30.0, 100.0, 118.0, True),
            (35.0, 45.0, 100.0, 118.0, True),
            (50.0, 60.0, 100.0, 118.0, True),
            (200.0, 204.0, 10.0, 14.0, True),
        ]
        prot = _detect_horizontal_text_row_indices(row_bboxes, scale_mm=0.25, upscale_factor=1.0)
        self.assertIn(0, prot)
        self.assertIn(2, prot)
        self.assertNotIn(3, prot)

        sub_glyph = [(0.0, 0.0), (8.0, 0.0), (8.0, 12.0), (0.0, 12.0)]
        self.assertFalse(is_micro_feature_loop(sub_glyph, 96.0, 0.1, True, True, is_protected_text=True))
        tiny_pinhole = [(0.0, 0.0), (2.0, 0.0), (2.0, 2.0), (0.0, 2.0)]
        self.assertTrue(
            is_micro_feature_loop(tiny_pinhole, 4.0, 0.1, False, True, is_protected_text=True, parent_stroke_mm=0.45)
        )
        valid_counter = [(0.0, 0.0), (6.0, 0.0), (6.0, 8.0), (0.0, 8.0)]
        self.assertFalse(
            is_micro_feature_loop(valid_counter, 48.0, 0.1, False, False, is_protected_text=True, parent_stroke_mm=0.45)
        )

        cam_typ = validate_cam_manufacturability(
            outer_circles=[],
            outer_paths=[CncPath(d="M10 10H14V18H10Z", layer="outer_perimeter", is_typography=True)],
            pocket_circles=[CncCircle(cx=12.0, cy=14.0, r=0.2, layer="inner_pockets", is_typography=True)],
            pocket_paths=[CncPath(d="M15 10H19V18H15Z", layer="inner_pockets", is_typography=True)],
            kerf_mm=0.2,
            min_bridge_mm=1.0,
            min_hole_mm=0.8,
        )
        self.assertEqual(cam_typ.thin_bridge_count, 0)
        self.assertEqual(cam_typ.sub_kerf_hole_count, 0)
        self.assertEqual(cam_typ.micro_island_count, 0)
        self.assertEqual(len(cam_typ.warnings), 0)


if __name__ == "__main__":
    unittest.main()



