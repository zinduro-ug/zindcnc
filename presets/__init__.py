"""Standard sheet-metal, acrylic, wood, and machine CAM presets for VectorForge."""

from .sheet_materials import (
    DEFAULT_MATERIAL_ID,
    DEFAULT_MACHINE_ID,
    DEFAULT_THICKNESS_MM,
    MACHINE_PROFILES,
    MATERIAL_CATALOG,
    POST_PROCESSORS,
    CamPresetConfig,
    MachineProfileId,
    MaterialId,
    PostProcessorId,
    list_all_presets,
    resolve_cam_preset,
)

__all__ = [
    "DEFAULT_MATERIAL_ID",
    "DEFAULT_MACHINE_ID",
    "DEFAULT_THICKNESS_MM",
    "MACHINE_PROFILES",
    "MATERIAL_CATALOG",
    "POST_PROCESSORS",
    "CamPresetConfig",
    "MachineProfileId",
    "MaterialId",
    "PostProcessorId",
    "list_all_presets",
    "resolve_cam_preset",
]
