"""Deterministic CNC image preprocessing using Pillow and OpenCV.

Loads PNG/JPG/WebP inputs, normalizes EXIF orientation, composites alpha onto
white stock, upscales inputs via ``2x`` Lanczos-4 (``cv2.INTER_LANCZOS4``),
auto-detects JPEG/noise smoothing (0.0 px for crisp linework, 0.6 px for compressed inputs),
applies unsharp masking, and runs Otsu / Sauvola adaptive binarization with polarity normalization.
"""

from __future__ import annotations

from dataclasses import dataclass
from io import BytesIO
from pathlib import Path
from typing import Union

import cv2
import numpy as np
from PIL import Image, ImageOps

ImageSource = Union[str, Path, bytes]


@dataclass(frozen=True)
class PreprocessResult:
    """Upscaled, unsharp-masked, and Otsu/Sauvola-binarized raster ready for CAD reconstruction."""

    binary_mask: np.ndarray  # uint8 array of {0, 1} where 1 = foreground stroke/shape
    grayscale: np.ndarray    # uint8 grayscale array after upscale + unsharp mask
    ink_field: np.ndarray    # uint8 array (0=background, 255=foreground ink)
    iso_level: float         # threshold level on ink_field separating background from ink
    png_bytes: bytes         # preview PNG of normalized binary image
    width: int
    height: int
    original_width: int
    original_height: int
    upscale_factor: float
    otsu_threshold: float
    smoothing_radius_px: float = 0.0
    rgb: np.ndarray | None = None
    shading_normalized: bool = False


def compute_auto_min_area_px2(orig_w: int, orig_h: int) -> int:
    """Compute minimum noise area cutoff (px^2) automatically from source dimensions."""
    return max(4, int(round(float(orig_w * orig_h) * 0.000015)))


def _detect_auto_smoothing_radius_px(gray: np.ndarray) -> float:
    """Return 0.0 for crisp digital linework or 0.6 when JPEG blockiness/noise is detected."""
    h, w = gray.shape[:2]
    if w < 24 or h < 24:
        return 0.0
    g = gray.astype(np.float32)
    dx = np.abs(g[:, 1:] - g[:, :-1])
    dy = np.abs(g[1:, :] - g[:-1, :])
    flat = dx < 20.0
    flat_cnt = int(np.count_nonzero(flat))
    ripple_cnt = int(np.count_nonzero((dx > 0.5) & (dx < 14.0)))
    ripple_ratio = float(ripple_cnt) / float(max(1, flat_cnt))

    if w >= 16:
        blk_cols = np.arange(7, w - 1, 8)
        inn_cols = np.arange(3, w - 1, 8)
        mean_blk = float(np.mean(dx[:, blk_cols])) if len(blk_cols) > 0 else 0.0
        mean_inn = float(np.mean(dx[:, inn_cols])) if len(inn_cols) > 0 else 0.0
        blk_ratio = (mean_blk / mean_inn) if mean_inn > 0.05 else 1.0
    else:
        mean_blk = 0.0
        blk_ratio = 1.0

    dy_ripple = float(np.count_nonzero((dy > 0.5) & (dy < 14.0))) / float(max(1, int(np.count_nonzero(dy < 20.0))))
    if max(ripple_ratio, dy_ripple) > 0.06 or (blk_ratio > 1.25 and mean_blk > 1.5):
        return 0.6
    return 0.0


def load_image(source: ImageSource) -> Image.Image:
    """Load a PNG, JPG, or WebP image from a file path or raw bytes."""
    if isinstance(source, (str, Path)):
        path = Path(source)
        if not path.is_file():
            raise FileNotFoundError(f"Input image not found: {path}")
        raw_bytes = path.read_bytes()
    elif isinstance(source, (bytes, bytearray)):
        raw_bytes = bytes(source)
    else:
        raise TypeError(
            f"source must be a file path or bytes, got {type(source).__name__}."
        )

    if not raw_bytes:
        raise ValueError("Input image bytes are empty.")

    with Image.open(BytesIO(raw_bytes)) as img:
        normalized = ImageOps.exif_transpose(img)
        if normalized.mode in ("RGBA", "LA") or (
            normalized.mode == "P" and "transparency" in normalized.info
        ):
            rgba = normalized.convert("RGBA")
            canvas = Image.new("RGB", rgba.size, (255, 255, 255))
            canvas.paste(rgba, mask=rgba.split()[3])
            return canvas
        return normalized.convert("RGB")


def _rgb_to_ink_gray(rgb: np.ndarray) -> np.ndarray:
    """Convert RGB to grayscale, preserving vivid colored logo strokes on light paper."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    border_samples = np.concatenate([gray[0, :], gray[-1, :], gray[:, 0], gray[:, -1]])
    if float(np.median(border_samples)) > 200.0:
        min_rgb = np.min(rgb, axis=2)
        blended = 0.65 * gray.astype(np.float32) + 0.35 * min_rgb.astype(np.float32)
        return np.clip(np.rint(blended), 0, 255).astype(np.uint8)
    return gray


def _has_uneven_illumination(gray: np.ndarray) -> bool:
    h, w = gray.shape[:2]
    if w < 32 or h < 32:
        return False
    ch, cw = max(1, h // 4), max(1, w // 4)
    bg_means: list[float] = []
    for gy in range(4):
        for gx in range(4):
            patch = gray[gy * ch : (gy + 1) * ch, gx * cw : (gx + 1) * cw]
            bright = patch[patch > 140]
            if len(bright) >= 16:
                bg_means.append(float(np.mean(bright)))
    return (max(bg_means) - min(bg_means) > 32.0) if len(bg_means) >= 2 else False


def _has_smooth_shading_gradient(gray: np.ndarray) -> bool:
    h, w = gray.shape[:2]
    if w < 24 or h < 24:
        return False
    g = gray[::2, ::2].astype(np.float32)
    if g.shape[0] < 4 or g.shape[1] < 4:
        return False
    gx = np.abs(g[:, 1:] - g[:, :-1])
    gy = np.abs(g[1:, :] - g[:-1, :])
    gentle_x = np.count_nonzero((gx > 0.4) & (gx < 18.0))
    gentle_y = np.count_nonzero((gy > 0.4) & (gy < 18.0))
    total = float(g.shape[0] * g.shape[1])
    return float(gentle_x + gentle_y) / (2.0 * max(1.0, total)) > 0.04


def preprocess_for_cnc(
    source: ImageSource,
    target_longest_px: int = 2400,
    max_upscaled_px: int = 2600,
    smoothing_radius_px: float | None = None,
) -> PreprocessResult:
    """Upscale (2x INTER_LANCZOS4), unsharp-mask, and Otsu/Sauvola-binarize."""
    pil_img = load_image(source)
    rgb = np.array(pil_img)

    orig_h, orig_w = rgb.shape[:2]
    src_gray = _rgb_to_ink_gray(rgb)
    resolved_smooth = (
        max(0.0, min(2.0, float(smoothing_radius_px)))
        if smoothing_radius_px is not None
        else _detect_auto_smoothing_radius_px(src_gray)
    )
    if resolved_smooth > 0.05:
        rgb = cv2.bilateralFilter(rgb, d=5, sigmaColor=32, sigmaSpace=32)

    longest = max(orig_w, orig_h)
    upscale_factor = 1.0

    if longest < target_longest_px:
        upscale_factor = max(1.0, min(2.0, float(max_upscaled_px) / float(longest)))
        new_w = max(1, int(round(orig_w * upscale_factor)))
        new_h = max(1, int(round(orig_h * upscale_factor)))
        if upscale_factor > 1.01:
            rgb = cv2.resize(rgb, (new_w, new_h), interpolation=cv2.INTER_LANCZOS4)
    elif longest > max_upscaled_px:
        upscale_factor = float(max_upscaled_px) / float(longest)
        new_w = max(1, int(round(orig_w * upscale_factor)))
        new_h = max(1, int(round(orig_h * upscale_factor)))
        rgb = cv2.resize(rgb, (new_w, new_h), interpolation=cv2.INTER_AREA)

    height, width = rgb.shape[:2]
    gray = _rgb_to_ink_gray(rgb)

    # Unsharp masking to keep edges crisp without rounding corners
    blur = cv2.GaussianBlur(gray, (3, 3), 0.9)
    sharpened = cv2.addWeighted(gray, 1.42, blur, -0.42, 0.0)
    smoothed = cv2.bilateralFilter(sharpened, d=5, sigmaColor=32, sigmaSpace=32) if resolved_smooth > 0.05 else sharpened

    needs_shading_norm = _has_uneven_illumination(smoothed) or _has_smooth_shading_gradient(smoothed)
    working_gray = smoothed
    if needs_shading_norm:
        min_dim = min(width, height)
        ds = max(1, min_dim // 180)
        dw = max(16, (width + ds - 1) // ds)
        dh = max(16, (height + ds - 1) // ds)
        small_gray = smoothed if ds == 1 else cv2.resize(smoothed, (dw, dh), interpolation=cv2.INTER_AREA)
        k_size = max(19, int(round(min(dw, dh) * 0.88)) | 1)
        morph_kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k_size, k_size))
        small_bg = cv2.morphologyEx(small_gray, cv2.MORPH_CLOSE, morph_kernel)
        bg_field = small_bg if ds == 1 else cv2.resize(small_bg, (width, height), interpolation=cv2.INTER_LINEAR)
        working_gray = cv2.divide(smoothed, np.maximum(bg_field, 24).astype(np.uint8), scale=255.0)

    otsu_val, thresh_inv = cv2.threshold(
        working_gray, 0, 255, cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU
    )
    if needs_shading_norm:
        win = max(15, int(round(31 * upscale_factor)) | 1)
        adaptive_mask = cv2.adaptiveThreshold(
            working_gray, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, win, 10
        )
        wg_f = working_gray.astype(np.float32)
        local_mean = cv2.boxFilter(wg_f, -1, (win, win))
        local_sq = cv2.boxFilter(wg_f * wg_f, -1, (win, win))
        local_std = np.sqrt(np.maximum(0.0, local_sq - local_mean * local_mean))
        thresh_inv = np.where(local_std < 18.0, thresh_inv, adaptive_mask).astype(np.uint8)

    # Border-aware polarity normalization: keep dark framed plates surrounded by bright outer margins intact
    border_samples = np.concatenate([
        working_gray[0, :],
        working_gray[-1, :],
        working_gray[:, 0],
        working_gray[:, -1],
    ])
    border_bright_ratio = float(np.count_nonzero(border_samples > 165)) / float(max(1, len(border_samples)))
    fg_ratio = float(np.count_nonzero(thresh_inv)) / float(width * height)
    inverted = fg_ratio > 0.55 and border_bright_ratio < 0.65
    if inverted:
        thresh_inv = cv2.bitwise_not(thresh_inv)
        ink_field = working_gray.copy()
        iso_level = float(otsu_val)
    else:
        ink_field = (255 - working_gray).astype(np.uint8)
        iso_level = float(255.0 - float(otsu_val))

    kernel = np.ones((2, 2), dtype=np.uint8)
    cleaned = cv2.morphologyEx(thresh_inv, cv2.MORPH_CLOSE, kernel, iterations=1)
    binary_mask = (cleaned > 0).astype(np.uint8)

    preview_rgb = cv2.cvtColor(
        np.where(binary_mask > 0, 0, 255).astype(np.uint8), cv2.COLOR_GRAY2RGB
    )
    buf = BytesIO()
    Image.fromarray(preview_rgb, mode="RGB").save(buf, format="PNG", optimize=True)

    return PreprocessResult(
        binary_mask=binary_mask,
        grayscale=working_gray,
        ink_field=ink_field,
        iso_level=iso_level,
        png_bytes=buf.getvalue(),
        width=width,
        height=height,
        original_width=orig_w,
        original_height=orig_h,
        upscale_factor=float(upscale_factor),
        otsu_threshold=float(otsu_val),
        smoothing_radius_px=float(resolved_smooth),
        rgb=rgb,
        shading_normalized=bool(needs_shading_norm),
    )

