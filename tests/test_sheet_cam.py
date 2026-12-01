"""Unit tests for presets, 2D Sheet CAM toolpath engine, G-Code post-processors, and R12/R14 DXF export."""

from __future__ import annotations

import math
import re
import unittest

from cam_engine import _point_in_polygon, plan_sheet_cam
from presets import list_all_presets, resolve_cam_preset
from tests.test_python_engine import _install_c_ext_stubs_if_missing

_install_c_ext_stubs_if_missing()
from vectorizer import export_dxf  # noqa: E402


SAMPLE_PLATE_SVG = """<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80" width="120mm" height="80mm">
  <g id="outer_perimeter" fill="none" stroke="#FF0000">
    <path d="M10 10 L110 10 L110 70 L10 70 Z" />
  </g>
  <g id="inner_pockets" fill="none" stroke="#0000FF">
    <circle cx="30" cy="40" r="5" />
    <path d="M55 25 L95 25 L95 55 L55 55 Z" />
    <path d="M68 33 L82 33 L82 47 L68 47 Z" />
  </g>
  <g id="centerlines_score" fill="none" stroke="#00AA00">
    <path d="M15 40 L20 40" />
  </g>
</svg>
"""


class TestSheetCamEngine(unittest.TestCase):
    def test_presets_catalog_and_mild_steel_2mm_default(self) -> None:
        catalog = list_all_presets()
        self.assertEqual(catalog["default"]["material_id"], "mild_steel")
        self.assertEqual(catalog["default"]["thickness_mm"], 2.0)
        self.assertEqual(catalog["default"]["machine_id"], "fiber_laser")
        self.assertGreater(catalog["default"]["kerf_mm"], 0.05)

        material_ids = {m["id"] for m in catalog["materials"]}
        self.assertEqual(
            material_ids,
            {"mild_steel", "stainless_304", "aluminum", "galvanized", "cast_acrylic", "plywood_mdf"},
        )
        plasma = resolve_cam_preset("mild_steel", 3.0, "cnc_plasma")
        self.assertAlmostEqual(plasma.min_hole_multiplier, 1.5)
        self.assertAlmostEqual(plasma.min_hole_mm, 4.5, places=2)
        self.assertEqual(plasma.post_processor, "mach3_plasma")

    def test_kerf_compensation_cut_order_and_scrap_lead_ins(self) -> None:
        plan = plan_sheet_cam(
            SAMPLE_PLATE_SVG,
            material_id="mild_steel",
            thickness_mm=2.0,
            machine_id="fiber_laser",
            kerf_mm=0.4,
            lead_in_type="arc",
            lead_in_length_mm=2.0,
        )
        self.assertEqual(plan.status, "ready")
        self.assertEqual(len(plan.operations), 5)

        # Cut order strictly: score -> inner_pockets (innermost first) -> outer_perimeter
        op_types = [op.operation_type for op in plan.operations]
        self.assertEqual(
            op_types,
            ["score", "cut_inner", "cut_inner", "cut_inner", "cut_outer"],
        )

        # Nested inner pocket (14x14 inside 40x30) must cut BEFORE its parent pocket
        inner_ops = [op for op in plan.operations if op.operation_type == "cut_inner"]
        nested_idx = next(i for i, op in enumerate(inner_ops) if not op.is_circle and len(op.nominal_pts) == 4 and abs(op.nominal_pts[0][0] - 68.0) < 0.1)
        parent_idx = next(i for i, op in enumerate(inner_ops) if not op.is_circle and len(op.nominal_pts) == 4 and abs(op.nominal_pts[0][0] - 55.0) < 0.1)
        self.assertLess(nested_idx, parent_idx)

        # Inner hole radius r=5 -> kerf_r = 5 - 0.2 = 4.8 mm; pierce inside scrap (cx + 4.8 - lead)
        hole_op = next(op for op in inner_ops if op.is_circle)
        self.assertIsNotNone(hole_op.kerf_circle)
        assert hole_op.kerf_circle is not None
        self.assertAlmostEqual(hole_op.kerf_circle[2], 4.8, places=3)
        self.assertLess(hole_op.pierce_pt[0], hole_op.entry_pt[0])  # inside pocket hole

        # Outer 100x60 rectangle expands outward by +0.2 mm on each side -> span 100.4 x 60.4
        outer_op = plan.operations[-1]
        xs = [p[0] for p in outer_op.kerf_pts]
        ys = [p[1] for p in outer_op.kerf_pts]
        self.assertAlmostEqual(max(xs) - min(xs), 100.4, places=2)
        self.assertAlmostEqual(max(ys) - min(ys), 60.4, places=2)
        # Outer pierce point must lie OUTSIDE the kerf-compensated outer contour (scrap side)
        self.assertFalse(_point_in_polygon(outer_op.pierce_pt, outer_op.kerf_pts))

        # Inner pocket rectangular pierce point must lie INSIDE the inner pocket (scrap side)
        rect_inner = next(op for op in inner_ops if not op.is_circle)
        self.assertTrue(_point_in_polygon(rect_inner.pierce_pt, rect_inner.kerf_pts))

        # Valid G21 mm G-Code with zero open contour errors
        self.assertIn("G21", plan.gcode)
        self.assertIn("G90", plan.gcode)
        self.assertIn("M4 S1000", plan.gcode)
        self.assertIn("M30", plan.gcode)
        self.assertFalse(any(c.category == "open_contour" for c in plan.checks))

    def test_preflight_blocks_open_contour_and_flags_undersized_plasma_hole(self) -> None:
        bad_svg = """<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100mm" height="100mm">
  <g id="outer_perimeter">
    <path d="M10 10 L90 10 L90 90" />
  </g>
  <g id="inner_pockets">
    <circle cx="50" cy="50" r="1.5" />
  </g>
</svg>
"""
        plan = plan_sheet_cam(
            bad_svg,
            material_id="mild_steel",
            thickness_mm=3.0,
            machine_id="cnc_plasma",
        )
        self.assertEqual(plan.status, "blocked")
        self.assertTrue(any(c.category == "open_contour" for c in plan.checks))
        self.assertTrue(any(c.category == "min_hole" for c in plan.checks))
        self.assertIn("M03", plan.gcode)
        self.assertIn("G04 P", plan.gcode)

    def test_tabs_and_r14_r12_dxf_insunits(self) -> None:
        plan = plan_sheet_cam(SAMPLE_PLATE_SVG, tabs_enabled=True, tab_width_mm=1.5)
        outer_op = plan.operations[-1]
        self.assertGreaterEqual(outer_op.tabs_applied, 1)
        self.assertTrue(any(s.kind == "rapid" for s in outer_op.cut_segments))

        dxf_r14 = export_dxf(SAMPLE_PLATE_SVG, version="R14").decode("ascii")
        self.assertIn("$INSUNITS\n70\n4", dxf_r14)
        self.assertIn("OUTER_CUT", dxf_r14)
        self.assertIn("INNER_POCKET", dxf_r14)
        self.assertIn("ETCH_SCORE", dxf_r14)
        self.assertIn("LWPOLYLINE", dxf_r14)

        dxf_r12 = export_dxf(SAMPLE_PLATE_SVG, version="R12").decode("ascii")
        self.assertIn("AC1009", dxf_r12)
        self.assertIn("$INSUNITS\n70\n4", dxf_r12)


if __name__ == "__main__":
    unittest.main()
