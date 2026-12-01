"""Unit tests for canonical Python VectorDocument IR, non-destructive instancing, direct DXF, and arc-preserving CAM."""

from __future__ import annotations

import math
import unittest

from cam_engine import plan_sheet_cam
from tests.test_python_engine import _install_c_ext_stubs_if_missing
from vector_document import (
    CircleEntity,
    CircularArcSegment,
    ContourEntity,
    GeometryManufacturingMetadata,
    GeometrySemanticMetadata,
    InstanceEntity,
    LineSegment,
    SourceRegionRef,
    VectorDocumentMetadata,
    apply_tile_repeat_to_entities,
    build_circular_arc_segment,
    build_vector_document,
    count_document_primitives,
    create_circle_entity,
    enrich_primitive_metadata,
    export_vector_document_to_dxf,
    import_svg_to_vector_document,
    resolve_world_primitives,
    serialize_vector_document_to_svg,
)

_install_c_ext_stubs_if_missing()
from vectorizer import export_dxf  # noqa: E402


class TestVectorDocumentCanonicalIR(unittest.TestCase):
    def test_canonical_doc_relationships_confidence_and_direct_arc_cam_dxf(self) -> None:
        # Obround slot on inner_pockets using exact LineSegment + CircularArcSegment
        arc1 = build_circular_arc_segment((30.0, 20.0), (30.0, 30.0), r=5.0, large_arc=False, sweep=True)
        arc2 = build_circular_arc_segment((20.0, 30.0), (20.0, 20.0), r=5.0, large_arc=False, sweep=True)
        slot = ContourEntity(
            id="slot-1",
            layer="inner_pockets",
            closed=True,
            segments=[
                LineSegment((20.0, 20.0), (30.0, 20.0)),
                arc1,
                LineSegment((30.0, 30.0), (20.0, 30.0)),
                arc2,
            ],
            manufacturing=GeometryManufacturingMetadata(
                layer="inner_pockets",
                operation_type="cut_inner",
                kerf_side="inside",
            ),
            semantic=GeometrySemanticMetadata(role="inner_pocket"),
        )
        outer = ContourEntity(
            id="outer-1",
            layer="outer_perimeter",
            closed=True,
            segments=[
                LineSegment((5.0, 5.0), (95.0, 5.0)),
                LineSegment((95.0, 5.0), (95.0, 75.0)),
                LineSegment((95.0, 75.0), (5.0, 75.0)),
                LineSegment((5.0, 75.0), (5.0, 5.0)),
            ],
            manufacturing=GeometryManufacturingMetadata(
                layer="outer_perimeter",
                operation_type="cut_outer",
                kerf_side="outside",
            ),
            semantic=GeometrySemanticMetadata(role="outer_boundary"),
        )
        hole_a = create_circle_entity("hole-a", 65.0, 40.0, 8.0, "inner_pockets", confidence=0.98)
        hole_b = create_circle_entity("hole-b", 65.0, 40.0, 4.0, "inner_pockets", confidence=0.95)

        for ent in (outer, slot, hole_a, hole_b):
            enrich_primitive_metadata(ent, scale_mm=0.25)

        doc = build_vector_document(
            width_mm=100.0,
            height_mm=80.0,
            decimals=3,
            entities=[outer, slot, hole_a, hole_b],
            metadata=VectorDocumentMetadata(resolved_mode="polygonal_fretwork"),
        )

        # Relationships populated deterministically from canonical entities
        rel_types = {r.type for r in doc.relationships}
        self.assertIn("perpendicular", rel_types)
        self.assertIn("tangent", rel_types)
        self.assertIn("concentric", rel_types)
        self.assertIn("hole_of", rel_types)

        # Zero-kerf CAM plan consumes VectorDocument directly without XML parsing & preserves exact G2/G3 arcs
        plan = plan_sheet_cam(doc, kerf_mm=0.0, tabs_enabled=False)
        slot_op = next(op for op in plan.operations if not op.is_circle and op.operation_type == "cut_inner")
        arc_segs = [seg for seg in slot_op.cut_segments if seg.kind == "arc"]
        self.assertEqual(len(arc_segs), 2)
        self.assertTrue("G2 " in plan.gcode or "G3 " in plan.gcode)

        # Direct DXF export emits exact ARC and CIRCLE entities + $INSUNITS=4
        dxf_str = export_dxf(doc, version="R14").decode("ascii")
        self.assertIn("$INSUNITS\n70\n4", dxf_str)
        self.assertIn("\nARC\n", dxf_str)
        self.assertIn("\nCIRCLE\n", dxf_str)
        self.assertIn("\nLWPOLYLINE\n", dxf_str)

    def test_tile_repeat_creates_non_destructive_instances_and_roundtrips_boundary_metadata(self) -> None:
        frame = ContourEntity(
            id="frame-1",
            layer="outer_perimeter",
            closed=True,
            segments=[
                LineSegment((0.0, 0.0), (100.0, 0.0)),
                LineSegment((100.0, 0.0), (100.0, 100.0)),
                LineSegment((100.0, 100.0), (0.0, 100.0)),
                LineSegment((0.0, 100.0), (0.0, 0.0)),
            ],
            manufacturing=GeometryManufacturingMetadata(layer="outer_perimeter", operation_type="cut_outer"),
        )
        motif = create_circle_entity(
            "m-1",
            25.0,
            25.0,
            6.0,
            "inner_pockets",
            confidence=0.97,
            source_region=SourceRegionRef(x_px=10, y_px=10, w_px=24, h_px=24, tile_index=0),
        )
        tiled_entities, applied = apply_tile_repeat_to_entities(
            enabled=True,
            cols=2,
            rows=2,
            source_unit="top_left",
            mirror_alternate=True,
            weld_tolerance_mm=0.05,
            width_mm=100.0,
            height_mm=100.0,
            decimals=3,
            entities=[frame, motif],
        )
        self.assertTrue(applied)
        instances = [e for e in tiled_entities if isinstance(e, InstanceEntity)]
        self.assertEqual(len(instances), 4)

        doc = build_vector_document(
            width_mm=100.0,
            height_mm=100.0,
            entities=tiled_entities,
            metadata=VectorDocumentMetadata(tile_repeat_applied=True),
        )
        counts = count_document_primitives(doc)
        self.assertEqual(counts["outer_count"], 1)
        self.assertEqual(counts["hole_count"], 4)
        self.assertEqual(counts["circle_count"], 4)
        world = resolve_world_primitives(doc)
        world_circles = [e for e in world if isinstance(e, CircleEntity)]
        self.assertEqual(len(world_circles), 4)

        # Boundary SVG serialization + external import preserves confidence, source_region, and exact radii
        svg_out = serialize_vector_document_to_svg(doc)
        self.assertIn("data-vf-instance-of", svg_out)
        imported = import_svg_to_vector_document(svg_out)
        imported_circles = [e for e in resolve_world_primitives(imported) if isinstance(e, CircleEntity)]
        self.assertEqual(len(imported_circles), 4)
        expected_r = world_circles[0].r
        self.assertTrue(all(math.isclose(c.r, expected_r, abs_tol=1e-2) for c in imported_circles))
        self.assertTrue(any(c.confidence is not None and c.confidence >= 0.9 for c in imported_circles))
        self.assertTrue(any(c.source_region is not None and c.source_region.tile_index == 0 for c in imported_circles))


if __name__ == "__main__":
    unittest.main()
