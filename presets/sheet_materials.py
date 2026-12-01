"""Built-in standard sheet material, thickness, and machine CAM rules."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any, Literal

MaterialId = Literal[
    "mild_steel",
    "stainless_304",
    "aluminum",
    "galvanized",
    "cast_acrylic",
    "plywood_mdf",
]

MachineProfileId = Literal[
    "fiber_laser",
    "co2_laser",
    "cnc_plasma",
    "waterjet",
]

PostProcessorId = Literal["grbl_laser", "mach3_plasma", "fanuc_2d"]
LeadInType = Literal["arc", "linear"]

DEFAULT_MATERIAL_ID: MaterialId = "mild_steel"
DEFAULT_THICKNESS_MM: float = 2.0
DEFAULT_MACHINE_ID: MachineProfileId = "fiber_laser"


@dataclass(frozen=True)
class MachineProfileSpec:
    id: MachineProfileId
    label: str
    short_label: str
    default_post_processor: PostProcessorId
    min_hole_thickness_multiplier: float
    rapid_rate_mm_min: float
    supports_metal: bool
    supports_nonmetal: bool


MACHINE_PROFILES: dict[MachineProfileId, MachineProfileSpec] = {
    "fiber_laser": MachineProfileSpec(
        id="fiber_laser",
        label="Fiber Laser (1kW–3kW Sheet Metal)",
        short_label="Fiber Laser",
        default_post_processor="grbl_laser",
        min_hole_thickness_multiplier=1.0,
        rapid_rate_mm_min=15000.0,
        supports_metal=True,
        supports_nonmetal=False,
    ),
    "co2_laser": MachineProfileSpec(
        id="co2_laser",
        label="CO₂ Laser (Non-Metal / Acrylic / Wood)",
        short_label="CO₂ Laser",
        default_post_processor="grbl_laser",
        min_hole_thickness_multiplier=1.0,
        rapid_rate_mm_min=12000.0,
        supports_metal=False,
        supports_nonmetal=True,
    ),
    "cnc_plasma": MachineProfileSpec(
        id="cnc_plasma",
        label="CNC Plasma (Hypertherm / Standard Torch)",
        short_label="CNC Plasma",
        default_post_processor="mach3_plasma",
        min_hole_thickness_multiplier=1.5,
        rapid_rate_mm_min=8000.0,
        supports_metal=True,
        supports_nonmetal=False,
    ),
    "waterjet": MachineProfileSpec(
        id="waterjet",
        label="Waterjet (Abrasive 2D Sheet)",
        short_label="Waterjet",
        default_post_processor="fanuc_2d",
        min_hole_thickness_multiplier=1.0,
        rapid_rate_mm_min=7500.0,
        supports_metal=True,
        supports_nonmetal=True,
    ),
}

POST_PROCESSORS: dict[PostProcessorId, dict[str, str]] = {
    "grbl_laser": {
        "id": "grbl_laser",
        "label": "GRBL / Laser (G21 mm, M4/M5)",
        "extension": ".nc",
    },
    "mach3_plasma": {
        "id": "mach3_plasma",
        "label": "Mach3 / Plasma (G21 mm, M03/M05 + G04 Pierce)",
        "extension": ".nc",
    },
    "fanuc_2d": {
        "id": "fanuc_2d",
        "label": "Generic Fanuc / Standard 2D CNC",
        "extension": ".nc",
    },
}


@dataclass(frozen=True)
class MaterialSpec:
    id: MaterialId
    name: str
    category: Literal["metal", "nonmetal"]
    thicknesses_mm: tuple[float, ...]
    recommended_machine: MachineProfileId
    finish: str


MATERIAL_CATALOG: dict[MaterialId, MaterialSpec] = {
    "mild_steel": MaterialSpec(
        id="mild_steel",
        name="Mild Steel (CR/HR)",
        category="metal",
        thicknesses_mm=(1.0, 1.5, 2.0, 3.0, 6.0),
        recommended_machine="fiber_laser",
        finish="As Cut / Mill Scale",
    ),
    "stainless_304": MaterialSpec(
        id="stainless_304",
        name="Stainless Steel (304)",
        category="metal",
        thicknesses_mm=(1.0, 1.5, 2.0, 3.0),
        recommended_machine="fiber_laser",
        finish="2B / Brushed Stainless",
    ),
    "aluminum": MaterialSpec(
        id="aluminum",
        name="Aluminum (5052/6061)",
        category="metal",
        thicknesses_mm=(1.5, 2.0, 3.0),
        recommended_machine="fiber_laser",
        finish="Mill Finish / Deburred",
    ),
    "galvanized": MaterialSpec(
        id="galvanized",
        name="Galvanized Sheet",
        category="metal",
        thicknesses_mm=(1.2, 1.5, 2.0),
        recommended_machine="fiber_laser",
        finish="Zinc Galvanized",
    ),
    "cast_acrylic": MaterialSpec(
        id="cast_acrylic",
        name="Cast Acrylic (PMMA)",
        category="nonmetal",
        thicknesses_mm=(3.0, 5.0, 8.0),
        recommended_machine="co2_laser",
        finish="Flame-Polished Laser Edge",
    ),
    "plywood_mdf": MaterialSpec(
        id="plywood_mdf",
        name="Plywood / MDF & Foam Board",
        category="nonmetal",
        thicknesses_mm=(3.0, 6.0),
        recommended_machine="co2_laser",
        finish="Clean Laser Edge",
    ),
}


@dataclass(frozen=True)
class CamPresetConfig:
    material_id: MaterialId
    material_name: str
    thickness_mm: float
    machine_id: MachineProfileId
    machine_label: str
    preset_label: str
    kerf_mm: float
    feed_rate_mm_min: float
    score_feed_rate_mm_min: float
    rapid_rate_mm_min: float
    pierce_delay_s: float
    lead_in_type: LeadInType
    lead_in_length_mm: float
    lead_out_length_mm: float
    overcut_mm: float
    min_hole_mm: float
    min_bridge_mm: float
    min_hole_multiplier: float
    post_processor: PostProcessorId
    tabs_recommended: bool
    finish: str

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


# Industry-standard lookup table: (material_id, thickness_mm, machine_id) -> (kerf_mm, feed_mm_min, pierce_s, lead_len_mm)
_EXPLICIT_CUT_TABLES: dict[tuple[str, float, str], tuple[float, float, float, float]] = {
    # Mild Steel — Fiber Laser
    ("mild_steel", 1.0, "fiber_laser"): (0.12, 6500.0, 0.08, 1.2),
    ("mild_steel", 1.5, "fiber_laser"): (0.14, 5200.0, 0.12, 1.4),
    ("mild_steel", 2.0, "fiber_laser"): (0.15, 4200.0, 0.15, 1.5),
    ("mild_steel", 3.0, "fiber_laser"): (0.18, 2800.0, 0.25, 2.0),
    ("mild_steel", 6.0, "fiber_laser"): (0.25, 1300.0, 0.55, 3.0),
    # Mild Steel — CNC Plasma
    ("mild_steel", 1.0, "cnc_plasma"): (1.00, 4800.0, 0.15, 3.0),
    ("mild_steel", 1.5, "cnc_plasma"): (1.10, 4200.0, 0.20, 3.2),
    ("mild_steel", 2.0, "cnc_plasma"): (1.15, 3600.0, 0.25, 3.5),
    ("mild_steel", 3.0, "cnc_plasma"): (1.20, 3100.0, 0.35, 4.0),
    ("mild_steel", 6.0, "cnc_plasma"): (1.50, 1900.0, 0.60, 5.0),
    # Stainless 304 — Fiber Laser
    ("stainless_304", 1.0, "fiber_laser"): (0.12, 6200.0, 0.10, 1.2),
    ("stainless_304", 1.5, "fiber_laser"): (0.14, 4800.0, 0.15, 1.4),
    ("stainless_304", 2.0, "fiber_laser"): (0.16, 3600.0, 0.20, 1.6),
    ("stainless_304", 3.0, "fiber_laser"): (0.20, 2200.0, 0.30, 2.2),
    # Stainless 304 — CNC Plasma
    ("stainless_304", 1.0, "cnc_plasma"): (1.10, 4200.0, 0.20, 3.0),
    ("stainless_304", 1.5, "cnc_plasma"): (1.15, 3800.0, 0.25, 3.2),
    ("stainless_304", 2.0, "cnc_plasma"): (1.20, 3300.0, 0.30, 3.5),
    ("stainless_304", 3.0, "cnc_plasma"): (1.30, 2600.0, 0.40, 4.0),
    # Aluminum — Fiber Laser
    ("aluminum", 1.5, "fiber_laser"): (0.16, 4600.0, 0.15, 1.5),
    ("aluminum", 2.0, "fiber_laser"): (0.18, 3400.0, 0.20, 1.8),
    ("aluminum", 3.0, "fiber_laser"): (0.22, 2000.0, 0.35, 2.2),
    # Aluminum — CNC Plasma
    ("aluminum", 1.5, "cnc_plasma"): (1.15, 4600.0, 0.20, 3.2),
    ("aluminum", 2.0, "cnc_plasma"): (1.25, 4000.0, 0.25, 3.5),
    ("aluminum", 3.0, "cnc_plasma"): (1.35, 3200.0, 0.35, 4.0),
    # Galvanized — Fiber Laser
    ("galvanized", 1.2, "fiber_laser"): (0.13, 5600.0, 0.10, 1.3),
    ("galvanized", 1.5, "fiber_laser"): (0.14, 4900.0, 0.14, 1.5),
    ("galvanized", 2.0, "fiber_laser"): (0.16, 3900.0, 0.18, 1.6),
    # Galvanized — CNC Plasma
    ("galvanized", 1.2, "cnc_plasma"): (1.10, 4400.0, 0.18, 3.0),
    ("galvanized", 1.5, "cnc_plasma"): (1.15, 4000.0, 0.22, 3.2),
    ("galvanized", 2.0, "cnc_plasma"): (1.20, 3500.0, 0.26, 3.5),
    # Cast Acrylic — CO2 Laser
    ("cast_acrylic", 3.0, "co2_laser"): (0.20, 1500.0, 0.05, 1.2),
    ("cast_acrylic", 5.0, "co2_laser"): (0.22, 950.0, 0.08, 1.5),
    ("cast_acrylic", 8.0, "co2_laser"): (0.26, 540.0, 0.12, 1.8),
    # Plywood / MDF — CO2 Laser
    ("plywood_mdf", 3.0, "co2_laser"): (0.18, 1800.0, 0.04, 1.0),
    ("plywood_mdf", 6.0, "co2_laser"): (0.24, 850.0, 0.08, 1.4),
}


def resolve_cam_preset(
    material_id: MaterialId = DEFAULT_MATERIAL_ID,
    thickness_mm: float = DEFAULT_THICKNESS_MM,
    machine_id: MachineProfileId | None = None,
) -> CamPresetConfig:
    """Resolve deterministic shop-standard CAM parameters for Material + Thickness + Machine."""
    mat = MATERIAL_CATALOG.get(material_id, MATERIAL_CATALOG[DEFAULT_MATERIAL_ID])
    resolved_machine_id = machine_id or mat.recommended_machine
    if resolved_machine_id not in MACHINE_PROFILES:
        resolved_machine_id = mat.recommended_machine
    mach = MACHINE_PROFILES[resolved_machine_id]

    # Snap to nearest supported thickness if an exact match isn't passed, while keeping custom values positive
    thk = max(0.3, float(thickness_mm))
    nearest_thk = min(mat.thicknesses_mm, key=lambda t: abs(t - thk))

    key = (mat.id, round(nearest_thk, 2), mach.id)
    if key in _EXPLICIT_CUT_TABLES:
        kerf_mm, feed_mm_min, pierce_s, lead_len_mm = _EXPLICIT_CUT_TABLES[key]
    elif mach.id == "waterjet":
        kerf_mm = 0.80 if mat.category == "metal" else 0.70
        base_feed = 950.0 if mat.category == "metal" else 1800.0
        feed_mm_min = max(180.0, round(base_feed / max(0.6, thk * 0.55), 0))
        pierce_s = round(0.4 + thk * 0.18, 2)
        lead_len_mm = round(max(2.0, kerf_mm * 3.0), 2)
    elif mach.id == "cnc_plasma":
        kerf_mm = round(1.0 + thk * 0.08, 2)
        feed_mm_min = max(900.0, round(5400.0 / max(1.0, thk * 0.52), 0))
        pierce_s = round(0.15 + thk * 0.07, 2)
        lead_len_mm = round(max(3.0, kerf_mm * 3.0), 2)
    elif mach.id == "co2_laser":
        kerf_mm = round(0.16 + thk * 0.015, 2)
        feed_mm_min = max(350.0, round(3200.0 / max(1.0, thk * 0.72), 0))
        pierce_s = round(0.04 + thk * 0.01, 2)
        lead_len_mm = round(max(1.0, thk * 0.3), 2)
    else:  # fiber_laser
        kerf_mm = round(0.10 + thk * 0.025, 2)
        feed_mm_min = max(600.0, round(6800.0 / max(1.0, thk * 0.85), 0))
        pierce_s = round(0.06 + thk * 0.06, 2)
        lead_len_mm = round(max(1.2, thk * 0.6), 2)

    min_hole_mm = round(max(kerf_mm * 1.35, thk * mach.min_hole_thickness_multiplier), 2)
    min_bridge_mm = round(max(kerf_mm * 2.0, thk * (1.2 if mach.id == "cnc_plasma" else 1.0), 1.0), 2)
    lead_type: LeadInType = "linear" if mach.id == "co2_laser" else "arc"
    lead_out_mm = round(max(0.4, lead_len_mm * 0.35), 2)
    overcut_mm = round(0.15 if mach.id in ("fiber_laser", "co2_laser") else 0.35, 2)
    score_feed = round(min(6000.0, max(1200.0, feed_mm_min * 1.15)), 0)

    return CamPresetConfig(
        material_id=mat.id,
        material_name=mat.name,
        thickness_mm=round(thk, 2),
        machine_id=mach.id,
        machine_label=mach.label,
        preset_label=f"{thk:g}mm {mat.name} — {mach.short_label}",
        kerf_mm=kerf_mm,
        feed_rate_mm_min=feed_mm_min,
        score_feed_rate_mm_min=score_feed,
        rapid_rate_mm_min=mach.rapid_rate_mm_min,
        pierce_delay_s=pierce_s,
        lead_in_type=lead_type,
        lead_in_length_mm=lead_len_mm,
        lead_out_length_mm=lead_out_mm,
        overcut_mm=overcut_mm,
        min_hole_mm=min_hole_mm,
        min_bridge_mm=min_bridge_mm,
        min_hole_multiplier=mach.min_hole_thickness_multiplier,
        post_processor=mach.default_post_processor,
        tabs_recommended=(thk <= 3.0 and mach.id in ("fiber_laser", "cnc_plasma", "waterjet")),
        finish=mat.finish,
    )


def list_all_presets() -> dict[str, Any]:
    """Return full material catalog, machine profiles, post processors, and default preset."""
    return {
        "default": resolve_cam_preset().to_dict(),
        "materials": [
            {
                "id": m.id,
                "name": m.name,
                "category": m.category,
                "thicknesses_mm": list(m.thicknesses_mm),
                "recommended_machine": m.recommended_machine,
                "finish": m.finish,
            }
            for m in MATERIAL_CATALOG.values()
        ],
        "machines": [
            {
                "id": mp.id,
                "label": mp.label,
                "short_label": mp.short_label,
                "default_post_processor": mp.default_post_processor,
                "min_hole_thickness_multiplier": mp.min_hole_thickness_multiplier,
                "supports_metal": mp.supports_metal,
                "supports_nonmetal": mp.supports_nonmetal,
            }
            for mp in MACHINE_PROFILES.values()
        ],
        "post_processors": list(POST_PROCESSORS.values()),
    }
