#!/usr/bin/env python3
"""Normalize the user-supplied AI-Quota-24-v3 provider portraits.

Read-only inputs: 24 original 512x512 RGBA PNGs preserved byte-for-byte under
assets/candidates/ai-quota-24-v3/source (from AI-Quota-24-v3.zip). Outputs are
256x256 transparent WebP sprites integrated into runtime PROVIDER_CHIBI_ART
via tools/embed_chibi_assets.mjs, plus a manifest and a dark preview sheet.
This step never repaints or recolors the supplied artwork.

Native state names stay exactly as supplied by the archive:
  full / healthy / normal / strained / critical / depleted
Runtime maps unified six-tier quota states (healthy/calm/strained/exhausted/
critical/depleted) 1-to-1 in descending order to these native states, with
unknown/insufficient data falling back to desaturated 'normal'.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parent
DEFAULT_ROOT = PLUGIN / "assets" / "candidates" / "ai-quota-24-v3"
CHARS = ("kimi", "grok", "qwen", "deepseek")
STATES = ("full", "healthy", "normal", "strained", "critical", "depleted")
STATE_LABELS = {
    "full": "满额",
    "healthy": "充足",
    "normal": "正常",
    "strained": "吃力",
    "critical": "将耗尽",
    "depleted": "已用完",
}
CHAR_LABELS = {"kimi": "Kimi", "grok": "Grok", "qwen": "千问", "deepseek": "大肥鱼（DeepSeek）"}
ACCENTS = {"kimi": "#B69CFF", "grok": "#FFD166", "qwen": "#6EA8FF", "deepseek": "#57C7E8"}
ARCHIVE = "AI-Quota-24-v3.zip"
ARCHIVE_SHA256 = "7dce69ffd3225de3af4bbb9f078baf6896ca840cb8d044ed2aeb69a657f5376c"
ARCHIVE_BYTES = 9378964
CANVAS = 256
VISIBLE = 248
ALPHA_CUTOFF = 16


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def outline(image: Image.Image) -> tuple[int, int, int, int]:
    a = np.asarray(image.convert("RGBA").getchannel("A"))
    ys, xs = np.nonzero(a >= ALPHA_CUTOFF)
    if not len(xs):
        raise ValueError("empty alpha channel")
    return int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1


def normalize(src: Path, dst: Path) -> dict:
    im = Image.open(src)
    if im.mode != "RGBA" or im.width != 512 or im.height != 512:
        raise ValueError(f"unexpected source format: {src}: {im.mode} {im.size}")
    box = outline(im)
    crop = im.crop(box)
    w, h = crop.size
    scale = VISIBLE / max(w, h)
    nw, nh = round(w * scale), round(h * scale)
    arr = np.asarray(crop, dtype=np.float32) / 255.0
    arr[..., :3] *= arr[..., 3:4]
    channels = [Image.fromarray(arr[..., i], mode="F").resize((nw, nh), Image.Resampling.LANCZOS) for i in range(4)]
    res = np.stack([np.asarray(c) for c in channels], axis=-1)
    alpha = np.clip(res[..., 3:4], 0, 1)
    rgb = np.where(alpha > 1e-5, res[..., :3] / np.maximum(alpha, 1e-5), 0)
    rgba = np.concatenate([np.clip(rgb, 0, 1), alpha], axis=-1)
    rgba8 = np.rint(rgba * 255).astype(np.uint8)
    crop_resized = Image.fromarray(rgba8, "RGBA")
    canvas = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    x, y = (CANVAS - nw) // 2, (CANVAS - nh) // 2
    canvas.alpha_composite(crop_resized, (x, y))
    dst.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dst, "WEBP", quality=93, method=6, alpha_quality=100, exact=True)
    back = Image.open(dst).convert("RGBA")
    bbox = outline(back)
    # Lossy WebP alpha quantization can shrink the visible outline by 1-2px after resampling.
    if abs(max(bbox[2] - bbox[0], bbox[3] - bbox[1]) - VISIBLE) > 2:
        raise ValueError(f"normalized outline mismatch: {dst} {bbox}")
    return {
        "source": {"path": str(src.relative_to(PLUGIN)).replace("\\", "/"), "width": im.width, "height": im.height, "alpha_bbox": list(box), "visible_width": w, "visible_height": h, "bytes": src.stat().st_size, "sha256": sha256(src)},
        "output": {"path": str(dst.relative_to(PLUGIN)).replace("\\", "/"), "width": CANVAS, "height": CANVAS, "visible_bbox": list(bbox), "visible_width": bbox[2] - bbox[0], "visible_height": bbox[3] - bbox[1], "bytes": dst.stat().st_size, "sha256": sha256(dst)},
        "layout": {"slot_css_px": 44, "longest_outline_css_px": round(44 * VISIBLE / CANVAS, 4), "padding_source_px": CANVAS - VISIBLE, "scale": round(scale, 6)},
    }


def font(size: int, bold: bool = False) -> ImageFont.ImageFont:
    candidates = [
        Path(r"C:\Windows\Fonts\msyhbd.ttc" if bold else r"C:\Windows\Fonts\msyh.ttc"),
        Path(r"C:\Windows\Fonts\segoeuib.ttf" if bold else r"C:\Windows\Fonts\segoeui.ttf"),
    ]
    for fp in candidates:
        if fp.exists():
            try:
                return ImageFont.truetype(str(fp), size)
            except OSError:
                pass
    return ImageFont.load_default()


def hex_rgb(value: str) -> tuple[int, int, int]:
    v = value.lstrip("#")
    return int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16)


def build_preview(out_root: Path) -> Path:
    W, H = 1460, 1088
    top, left, pitch_x, pitch_y, card_w, card_h = 142, 190, 208, 222, 190, 202
    # Vertical dark gradient matching the dock's slate/navy palette.
    a, b = np.array([23, 35, 56], dtype=np.float32), np.array([15, 24, 41], dtype=np.float32)
    t = np.linspace(0.0, 1.0, H, dtype=np.float32)[:, None]
    grad = np.rint(a[None, :] * (1 - t) + b[None, :] * t).astype(np.uint8)
    bg = np.repeat(grad[:, None, :], W, axis=1)
    img = Image.fromarray(bg, "RGB").convert("RGBA")
    draw = ImageDraw.Draw(img)
    draw.text((46, 30), "AI-QUOTA 24 · 扩展供应商六档头像 v3", font=font(36, True), fill=(241, 245, 255, 255))
    draw.text((48, 88), "4 家 × 6 档 · 512px 透明原稿 → 256px 透明 WebP · 已接入运行时并内嵌至客户端（按识别供应商选用）", font=font(18), fill=(160, 188, 224, 255))
    for ci, state in enumerate(STATES):
        cx = left + ci * pitch_x + card_w // 2
        label = STATE_LABELS[state]
        f = font(20, True)
        tw = draw.textlength(label, font=f)
        draw.text((cx - tw / 2, top - 38), label, font=f, fill=(224, 234, 250, 255))
    for ri, ch in enumerate(CHARS):
        y = top + ri * pitch_y
        accent = hex_rgb(ACCENTS[ch])
        label = CHAR_LABELS[ch]
        # Left row label, wrapped for the long DeepSeek display name.
        if ch == "deepseek":
            draw.text((46, y + 72), "DeepSeek", font=font(23, True), fill=(241, 245, 255, 255))
            draw.text((46, y + 104), "大肥鱼", font=font(19), fill=accent + (255,))
        else:
            draw.text((46, y + 86), label, font=font(23, True), fill=accent + (255,))
        for ci, state in enumerate(STATES):
            x = left + ci * pitch_x
            draw.rounded_rectangle((x, y, x + card_w, y + card_h), radius=18, fill=(27, 41, 66, 255), outline=(50, 70, 104, 255), width=1)
            # Soft accent bar at card top-left keeps rows scannable without touching the artwork.
            draw.rounded_rectangle((x + 14, y + 12, x + 46, y + 15), radius=1, fill=accent + (255,))
            sprite = Image.open(out_root / ch / f"{state}.webp").convert("RGBA")
            # Show at 168px inside the 190px card to leave breathing room around the outline.
            sprite = sprite.resize((168, 168), Image.Resampling.LANCZOS)
            px, py = x + (card_w - 168) // 2, y + (card_h - 168) // 2 + 3
            img.alpha_composite(sprite, (px, py))
    draw.text((46, H - 46), "来源：用户提供的 AI-Quota-24-v3.zip  ·  原稿逐字节保留  ·  仅做透明轮廓归一化，不重绘、不改色  ·  art-v7 现有 24 枚运行头像未改动", font=font(16), fill=(136, 160, 194, 255))
    dest = out_root / "preview.png"
    img.convert("RGB").save(dest, "PNG", optimize=True)
    return dest


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    args = ap.parse_args()
    root = args.root.resolve()
    src_root, out_root = root / "source", root
    original = json.loads((src_root / "manifest.json").read_text(encoding="utf-8"))
    if tuple(original["characters"].keys()) != CHARS or tuple(original["states"].keys()) != STATES:
        raise ValueError("source manifest order/keys differ from the recorded archive layout")
    if original.get("size") != 512:
        raise ValueError("source manifest size is not 512")
    for ch in CHARS:
        for state in STATES:
            if original["sprites"][ch][state] != f"{ch}/{state}.png":
                raise ValueError(f"unexpected sprite path in source manifest: {ch}/{state}")
    result = {
        "schema": "agent-quota-candidate-art/v1",
        "id": "ai-quota-24-v3",
        "status": "integrated",
        "runtime_integration": True,
        "embedded_in_client": True,
        "archive": ARCHIVE,
        "archive_bytes": ARCHIVE_BYTES,
        "archive_sha256": ARCHIVE_SHA256,
        "source_manifest_sha256": sha256(src_root / "manifest.json"),
        "art_source": "Provided by user, 2026-12-21; pack AI-Quota-24-v3.zip: 24 RGBA PNGs at 512x512 (four characters x six states) plus preview-64.png",
        "candidate_note": "Integrated into runtime PROVIDER_CHIBI_ART (0.15.0+) for Kimi, Grok, Qwen, and DeepSeek. Unified six-tier quota states map 1-to-1 in descending order (healthy->full, calm->healthy, strained->normal, exhausted->strained, critical->critical, depleted->depleted; unknown->normal desaturated). Existing art-v7 four-provider portraits and DeepSeek peak/valley art remain intact.",
        "state_mapping": {
            "healthy": "full",
            "calm": "healthy",
            "strained": "normal",
            "exhausted": "strained",
            "critical": "critical",
            "depleted": "depleted",
            "unknown": "normal",
        },
        "canvas": CANVAS,
        "visible": VISIBLE,
        "alpha_cutoff": ALPHA_CUTOFF,
        "format": "WebP q93, alpha_quality=100, exact, premultiplied resample",
        "states": list(STATES),
        "characters": {
            ch: {"label": original["characters"][ch], "states": {}}
            for ch in CHARS
        },
    }
    total_out = 0
    for ch in CHARS:
        for state in STATES:
            src, dst = src_root / ch / f"{state}.png", out_root / ch / f"{state}.webp"
            info = normalize(src, dst)
            total_out += info["output"]["bytes"]
            result["characters"][ch]["states"][state] = info
            print(ch, state, info["source"]["bytes"], "->", info["output"]["bytes"], info["output"]["visible_width"], "x", info["output"]["visible_height"])
    preview = build_preview(out_root)
    result["preview"] = {"path": str(preview.relative_to(PLUGIN)).replace("\\", "/"), "bytes": preview.stat().st_size, "sha256": sha256(preview)}
    result["totals"] = {"source_images": 24, "normalized_images": 24, "normalized_bytes": total_out}
    (out_root / "manifest.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("normalized_bytes", total_out, "preview_bytes", preview.stat().st_size)


if __name__ == "__main__":
    main()
