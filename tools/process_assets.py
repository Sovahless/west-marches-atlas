"""
West Marches Atlas — Asset Pipeline (Pillow + NumPy)
Produces all 66 WebP assets from the 10 Nano Banana 1024x1024 textures + Foundry core painted icons:
  - 13 seamless 1024x1024 Battlemap ground textures (assets/battlemaps/ground_<biome>.webp)
  - 37 pointy-top 360x416 RGBA Hex tiles (assets/hexes/<biome>_01..03.webp + fog_unexplored.webp)
  - 8 cartographic 256x256 RGBA POI medallion stamps (assets/pois/<poi>.webp)
  - 8 top-down 320x320 RGBA Tactical Battlemap props (assets/props/<prop>.webp)
"""

import math
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageEnhance, ImageOps

MODULE_DIR = Path(r"C:\Users\Sovahless\AppData\Local\FoundryVTT\Data\modules\west-marches-atlas")
RAW_DIR = MODULE_DIR / "tools" / "raw_gen"
FOUNDRY_PUBLIC = Path(r"C:\Program Files\Foundry Virtual Tabletop\resources\app\public")

HEX_DIR = MODULE_DIR / "assets" / "hexes"
BM_DIR = MODULE_DIR / "assets" / "battlemaps"
POI_DIR = MODULE_DIR / "assets" / "pois"
PROP_DIR = MODULE_DIR / "assets" / "props"

for d in (HEX_DIR, BM_DIR, POI_DIR, PROP_DIR):
    d.mkdir(parents=True, exist_ok=True)


def load_rgb_square(name: str, size: int = 1024) -> Image.Image:
    for ext in (".png", ".jpg", ".jpeg", ".webp"):
        p = RAW_DIR / f"{name}{ext}"
        if p.exists():
            im = Image.open(p).convert("RGB")
            if im.size != (size, size):
                im = im.resize((size, size), Image.Resampling.LANCZOS)
            return im
    raise FileNotFoundError(f"Missing raw texture: {name}")


def make_toroidal_seamless(im: Image.Image, margin: int = 140) -> Image.Image:
    """
    Make a square RGB image seamlessly tileable in X and Y using a raised-cosine edge blend
    against a half-shifted copy, leaving the central ~72% completely crisp.
    """
    arr = np.asarray(im, dtype=np.float32)
    h, w, _ = arr.shape

    def weight_1d(length: int, m: int) -> np.ndarray:
        # 1.0 in center, smooth cosine ramp down to 0.0 at edges (0 and length-1)
        idx = np.arange(length, dtype=np.float32)
        dist_edge = np.minimum(idx, (length - 1) - idx)
        t = np.clip(dist_edge / float(m), 0.0, 1.0)
        return 0.5 - 0.5 * np.cos(np.pi * t)

    wx = weight_1d(w, margin)[None, :, None]
    wy = weight_1d(h, margin)[:, None, None]

    shifted_x = np.roll(arr, w // 2, axis=1)
    blend_x = arr * wx + shifted_x * (1.0 - wx)

    shifted_y = np.roll(blend_x, h // 2, axis=0)
    blend_xy = blend_x * wy + shifted_y * (1.0 - wy)

    return Image.fromarray(np.clip(blend_xy, 0, 255).astype(np.uint8), mode="RGB")


def synthesize_missing_biomes() -> dict[str, Image.Image]:
    """Load the 9 base biome textures + forest_floor and synthesize mountains, desert, badlands, corrupted."""
    base = {
        "deep_ocean": load_rgb_square("biome_deep_ocean"),
        "coast": load_rgb_square("biome_coast"),
        "plains": load_rgb_square("biome_plains"),
        "forest": load_rgb_square("biome_forest"),
        "forest_floor": load_rgb_square("biome_forest_floor"),
        "taiga": load_rgb_square("biome_taiga"),
        "hills": load_rgb_square("biome_hills"),
        "snow_peaks": load_rgb_square("biome_snow_peaks"),
        "swamp": load_rgb_square("biome_swamp"),
    }

    hills_arr = np.asarray(base["hills"], dtype=np.float32)
    snow_arr = np.asarray(base["snow_peaks"].rotate(90), dtype=np.float32)
    snow_raw = np.asarray(base["snow_peaks"], dtype=np.float32)
    coast_arr = np.asarray(base["coast"], dtype=np.float32)
    swamp_arr = np.asarray(base["swamp"], dtype=np.float32)
    floor_arr = np.asarray(base["forest_floor"], dtype=np.float32)

    # 1. Mountains: jagged granite crags & slate scree derived from hills cliffs + snow_peaks crevasses
    if any((RAW_DIR / f"biome_mountains{e}").exists() for e in (".png", ".jpg", ".webp")):
        base["mountains"] = load_rgb_square("biome_mountains")
    else:
        lum_h = hills_arr.mean(axis=2, keepdims=True) / 255.0
        lum_s = snow_arr.mean(axis=2, keepdims=True) / 255.0
        # Combine rocky edge contrast with jagged snow ridges
        lum = np.clip(0.56 * lum_h + 0.44 * lum_s, 0.0, 1.0)
        # Contrast curve for dramatic cliff shadows & sunlit granite peaks
        lum = np.clip((lum - 0.5) * 1.38 + 0.46, 0.06, 0.96)
        granite_dark = np.array([[[48.0, 50.0, 56.0]]])
        granite_mid = np.array([[[118.0, 114.0, 108.0]]])
        granite_light = np.array([[[192.0, 188.0, 180.0]]])
        low_w = np.clip(lum * 2.0, 0.0, 1.0)
        hi_w = np.clip((lum - 0.5) * 2.0, 0.0, 1.0)
        mt = np.where(
            lum < 0.5,
            granite_dark * (1.0 - low_w) + granite_mid * low_w,
            granite_mid * (1.0 - hi_w) + granite_light * hi_w,
        )
        # Keep slight warm mineral tint from hills cliffs where green wasn't dominant
        warmth = np.clip((hills_arr[:, :, 0:1] - hills_arr[:, :, 1:2] + 15.0) / 40.0, 0.0, 1.0)
        mt[:, :, 0:1] += warmth * 12.0
        mt[:, :, 2:3] -= warmth * 8.0
        base["mountains"] = Image.fromarray(np.clip(mt, 0, 255).astype(np.uint8), mode="RGB")

    # 2. Desert: golden-ochre wind-sculpted sand dunes & sandstone outcrops
    if any((RAW_DIR / f"biome_desert{e}").exists() for e in (".png", ".jpg", ".webp")):
        base["desert"] = load_rgb_square("biome_desert")
    else:
        sand_base = np.asarray(base["snow_peaks"], dtype=np.float32)
        ripple = np.roll(coast_arr, 256, axis=0)
        lum_d = np.clip(0.72 * (sand_base.mean(axis=2, keepdims=True) / 255.0) + 0.28 * (ripple.mean(axis=2, keepdims=True) / 255.0), 0.0, 1.0)
        # Detect blue icy crevasses -> turn into sunlit sandstone ledges/dunes shadow
        crevasse = np.clip((sand_base[:, :, 2:3] - sand_base[:, :, 0:1] - 12.0) / 60.0, 0.0, 1.0)
        lum_d = np.clip(lum_d * (1.0 - 0.35 * crevasse), 0.1, 0.98)
        sand_shadow = np.array([[[154.0, 102.0, 52.0]]])
        sand_mid = np.array([[[216.0, 168.0, 96.0]]])
        sand_crest = np.array([[[244.0, 214.0, 146.0]]])
        w1 = np.clip(lum_d * 1.8, 0.0, 1.0)
        w2 = np.clip((lum_d - 0.45) * 1.85, 0.0, 1.0)
        des = np.where(lum_d < 0.45, sand_shadow * (1.0 - w1) + sand_mid * w1, sand_mid * (1.0 - w2) + sand_crest * w2)
        base["desert"] = Image.fromarray(np.clip(des, 0, 255).astype(np.uint8), mode="RGB")

    # 3. Badlands: scorched volcanic basalt & glowing orange ember fissures
    if any((RAW_DIR / f"biome_badlands{e}").exists() for e in (".png", ".jpg", ".webp")):
        base["badlands"] = load_rgb_square("biome_badlands")
    else:
        cracks = snow_raw
        rock_base = 0.55 * (hills_arr.mean(axis=2, keepdims=True) / 255.0) + 0.45 * (cracks.mean(axis=2, keepdims=True) / 255.0)
        rock_dark = np.array([[[34.0, 29.0, 28.0]]])
        rock_ash = np.array([[[96.0, 74.0, 62.0]]])
        basalt = rock_dark * (1.0 - np.clip(rock_base * 1.25, 0, 1)) + rock_ash * np.clip(rock_base * 1.25, 0, 1)
        # Extract blue ice crevasse mask from snow_peaks -> ignite into lava/ember veins!
        blue_mask = np.clip((cracks[:, :, 2:3] - cracks[:, :, 0:1] - 18.0) / 55.0, 0.0, 1.0)
        lava_core = np.clip((blue_mask - 0.35) / 0.65, 0.0, 1.0)
        ember = np.array([[[235.0, 68.0, 16.0]]])
        magma = np.array([[[255.0, 205.0, 78.0]]])
        glow = ember * (1.0 - lava_core) + magma * lava_core
        bad = basalt * (1.0 - blue_mask * 0.92) + glow * (blue_mask * 0.92)
        base["badlands"] = Image.fromarray(np.clip(bad, 0, 255).astype(np.uint8), mode="RGB")

    # 4. Corrupted: Shadowfell blighted earth & glowing violet-magenta arcane rifts
    if any((RAW_DIR / f"biome_corrupted{e}").exists() for e in (".png", ".jpg", ".webp")):
        base["corrupted"] = load_rgb_square("biome_corrupted")
    else:
        mix = 0.62 * swamp_arr + 0.38 * floor_arr
        lum_c = mix.mean(axis=2, keepdims=True) / 255.0
        blight_dark = np.array([[[28.0, 20.0, 38.0]]])
        blight_mid = np.array([[[78.0, 56.0, 88.0]]])
        blight_pale = np.array([[[128.0, 110.0, 136.0]]])
        w = np.clip(lum_c * 1.4, 0.0, 1.0)
        corr = np.where(lum_c < 0.55, blight_dark * (1.0 - w) + blight_mid * w, blight_mid * (1.0 - (w - 0.55)) + blight_pale * (w - 0.55))
        # Arcane purple fissures from snow_peaks crevasse network (rotated 180)
        cracks2 = np.asarray(base["snow_peaks"].rotate(180), dtype=np.float32)
        rift = np.clip((cracks2[:, :, 2:3] - cracks2[:, :, 0:1] - 20.0) / 52.0, 0.0, 1.0)
        arcane_glow = np.array([[[192.0, 72.0, 255.0]]])
        corr = corr * (1.0 - rift * 0.85) + arcane_glow * (rift * 0.85)
        base["corrupted"] = Image.fromarray(np.clip(corr, 0, 255).astype(np.uint8), mode="RGB")

    return base


def build_pointy_hex_mask(w: int = 360, h: int = 416, ss: int = 4) -> Image.Image:
    """Supersampled crisp pointy-top hex mask matching Foundry HEXODDR aspect ratio."""
    mw, mh = w * ss, h * ss
    mask_hi = Image.new("L", (mw, mh), 0)
    draw = ImageDraw.Draw(mask_hi)
    pts = [
        (mw * 0.5, 0),
        (mw - 1, mh * 0.25),
        (mw - 1, mh * 0.75),
        (mw * 0.5, mh - 1),
        (0, mh * 0.75),
        (0, mh * 0.25),
    ]
    draw.polygon(pts, fill=255)
    return mask_hi.resize((w, h), Image.Resampling.LANCZOS)


def make_hex_tile(canvas_1024: Image.Image, crop_box: tuple[int, int, int, int], rotate_deg: int, mask: Image.Image, border_tint=(22, 16, 12, 54)) -> Image.Image:
    patch = canvas_1024.crop(crop_box)
    if rotate_deg:
        patch = patch.rotate(rotate_deg)
    patch = patch.resize(mask.size, Image.Resampling.LANCZOS).convert("RGBA")

    # Subtle inner edge bevel so hex edges softly distinguish themselves on the atlas
    w, h = mask.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    pts = [
        (w * 0.5, 1),
        (w - 2, h * 0.25),
        (w - 2, h * 0.75),
        (w * 0.5, h - 2),
        (1, h * 0.75),
        (1, h * 0.25),
    ]
    od.line(pts + [pts[0]], fill=border_tint, width=3)
    patch = Image.alpha_composite(patch, overlay)
    patch.putalpha(mask)
    return patch


def make_poi_medallion(icon_rel_path: str, ring_rgb: tuple[int, int, int], accent_rgb: tuple[int, int, int]) -> Image.Image:
    """Frame a painted Foundry core environment icon inside a 256x256 RGBA cartographer medallion."""
    size = 256
    src = FOUNDRY_PUBLIC / icon_rel_path
    if not src.exists():
        raise FileNotFoundError(f"Missing core icon: {src}")

    icon = Image.open(src).convert("RGBA").resize((192, 192), Image.Resampling.LANCZOS)
    # Center on dark slate backing
    backing = Image.new("RGBA", (192, 192), (24, 20, 18, 255))
    backing.alpha_composite(icon)

    # Circular mask for inner artwork
    circle_mask = Image.new("L", (192, 192), 0)
    ImageDraw.Draw(circle_mask).ellipse((4, 4, 187, 187), fill=255)
    backing.putalpha(circle_mask)

    # Outer drop shadow
    shadow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).ellipse((26, 30, size - 22, size - 18), fill=(0, 0, 0, 165))
    shadow = shadow.filter(ImageFilter.GaussianBlur(8))

    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.alpha_composite(shadow)

    draw = ImageDraw.Draw(out)
    # Metallic outer ring & inner ring
    draw.ellipse((24, 24, size - 25, size - 25), fill=(36, 28, 22, 255), outline=ring_rgb + (255,), width=7)
    draw.ellipse((32, 32, size - 33, size - 33), outline=accent_rgb + (235,), width=3)

    # Paste clipped painted icon
    out.alpha_composite(backing, (32, 32))

    # Re-stroke inner trim cleanly + 4 cardinal compass studs
    draw.ellipse((31, 31, size - 32, size - 32), outline=ring_rgb + (255,), width=4)
    c = size // 2
    r_dot = 98
    for ang in (0, 90, 180, 270):
        rad = math.radians(ang)
        px = int(round(c + math.cos(rad) * r_dot))
        py = int(round(c + math.sin(rad) * r_dot))
        draw.ellipse((px - 6, py - 6, px + 6, py + 6), fill=accent_rgb + (255,), outline=(28, 20, 16, 255), width=2)

    return out


def add_drop_shadow(sprite_rgba: Image.Image, offset=(5, 7), blur=7, alpha=145) -> Image.Image:
    a = sprite_rgba.split()[3]
    sh_alpha = a.point(lambda p: int(p * (alpha / 255.0)))
    sh = Image.new("RGBA", sprite_rgba.size, (10, 8, 6, 0))
    sh.putalpha(sh_alpha)
    sh = sh.filter(ImageFilter.GaussianBlur(blur))
    canvas = Image.new("RGBA", sprite_rgba.size, (0, 0, 0, 0))
    canvas.alpha_composite(sh, offset)
    canvas.alpha_composite(sprite_rgba)
    return canvas


def build_prop_tree_from_patch(tex: Image.Image, center: tuple[int, int], radius: int, lobes: int = 11, spiky: bool = False) -> Image.Image:
    cx, cy = center
    pad = radius + 16
    crop = tex.crop((cx - pad, cy - pad, cx + pad, cy + pad)).resize((280, 280), Image.Resampling.LANCZOS).convert("RGBA")
    mask = Image.new("L", (280, 280), 0)
    md = ImageDraw.Draw(mask)
    pts = []
    steps = 72
    for s in range(steps):
        ang = (2.0 * math.pi * s) / steps
        if spiky:
            r = 114.0 + 18.0 * math.cos(ang * lobes) + 7.0 * math.sin(ang * 5.0)
        else:
            r = 112.0 + 12.0 * math.sin(ang * lobes) + 6.0 * math.cos(ang * 7.0 + 1.1)
        pts.append((140.0 + r * math.cos(ang), 140.0 + r * math.sin(ang)))
    md.polygon(pts, fill=255)
    mask = mask.filter(ImageFilter.GaussianBlur(1.5))

    # Subtle dark outline on canopy perimeter
    edge_darken = mask.filter(ImageFilter.FIND_EDGES)
    arr = np.asarray(crop, dtype=np.float32)
    ed = (np.asarray(edge_darken, dtype=np.float32)[:, :, None] / 255.0) * 0.45
    arr[:, :, :3] = arr[:, :, :3] * (1.0 - ed)
    crop = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGBA")
    crop.putalpha(mask)

    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    out.alpha_composite(crop, (20, 20))
    return add_drop_shadow(out, offset=(7, 9), blur=8, alpha=160)


def build_boulder_cluster(stone_tex: Image.Image) -> Image.Image:
    s_arr = np.asarray(stone_tex.resize((320, 320), Image.Resampling.LANCZOS), dtype=np.float32)
    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))

    rocks = [
        (118, 128, 72, 7, 0.2),
        (206, 148, 56, 6, 1.4),
        (148, 212, 48, 5, 2.3),
    ]
    for rcx, rcy, rad, sides, phase in rocks:
        mask = Image.new("L", (320, 320), 0)
        pts = []
        for k in range(sides):
            ang = phase + (2.0 * math.pi * k) / sides
            rr = rad * (0.82 + 0.24 * math.sin(k * 2.1 + phase))
            pts.append((rcx + rr * math.cos(ang), rcy + rr * math.sin(ang)))
        ImageDraw.Draw(mask).polygon(pts, fill=255)
        rock_rgba = Image.fromarray(np.clip(s_arr, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")
        # Bevel highlight from top-left
        yy, xx = np.mgrid[0:320, 0:320]
        shade = np.clip(1.12 - ((xx - rcx) + (yy - rcy)) / (rad * 2.6) * 0.35, 0.68, 1.25)[:, :, None]
        ra = np.asarray(rock_rgba, dtype=np.float32)
        ra[:, :, :3] = np.clip(ra[:, :, :3] * shade, 0, 255)
        rock_rgba = Image.fromarray(ra.astype(np.uint8), mode="RGBA")
        rock_rgba.putalpha(mask)
        # Crisp painted outline
        od = ImageDraw.Draw(rock_rgba)
        od.line(pts + [pts[0]], fill=(28, 24, 22, 240), width=4)
        out = Image.alpha_composite(out, add_drop_shadow(rock_rgba, offset=(4, 6), blur=5, alpha=140))
    return out


def build_dead_tree_swamp(bark_tex: Image.Image) -> Image.Image:
    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    mask = Image.new("L", (320, 320), 0)
    d = ImageDraw.Draw(mask)
    c = (160, 160)
    branches = [
        [(160, 160), (118, 114), (72, 92), (44, 68)],
        [(118, 114), (96, 134), (58, 148)],
        [(160, 160), (206, 118), (248, 86), (278, 62)],
        [(206, 118), (242, 136), (274, 132)],
        [(160, 160), (192, 206), (234, 246), (264, 268)],
        [(192, 206), (178, 248), (186, 280)],
        [(160, 160), (114, 202), (76, 236), (48, 252)],
        [(114, 202), (126, 244), (108, 278)],
        [(160, 160), (156, 98), (144, 52)],
    ]
    for br in branches:
        for i in range(len(br) - 1):
            w = max(5, 18 - i * 5)
            d.line([br[i], br[i + 1]], fill=255, width=w)
            x, y = br[i + 1]
            d.ellipse((x - w // 2, y - w // 2, x + w // 2, y + w // 2), fill=255)
    d.ellipse((c[0] - 24, c[1] - 24, c[0] + 24, c[1] + 24), fill=255)

    dark_bark = ImageEnhance.Brightness(bark_tex.resize((320, 320), Image.Resampling.LANCZOS)).enhance(0.68).convert("RGBA")
    dark_bark.putalpha(mask)
    # Dark outline
    outline = mask.filter(ImageFilter.FIND_EDGES)
    arr = np.asarray(dark_bark, dtype=np.float32)
    ed = (np.asarray(outline, dtype=np.float32)[:, :, None] / 255.0) * 0.65
    arr[:, :, :3] *= (1.0 - ed)
    out = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGBA")
    return add_drop_shadow(out, offset=(5, 7), blur=6, alpha=150)


def build_ruined_wall(stone_tex: Image.Image, moss_tex: Image.Image) -> Image.Image:
    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    st = stone_tex.resize((320, 320), Image.Resampling.LANCZOS).convert("RGBA")
    ms = moss_tex.resize((320, 320), Image.Resampling.LANCZOS).convert("RGBA")

    # Individual stone blocks arranged horizontally in center (y = 122..198, x = 22..298)
    blocks = [
        (24, 128, 78, 192), (76, 124, 140, 196), (138, 130, 198, 190),
        (196, 124, 254, 194), (252, 132, 296, 188),
        (52, 146, 108, 174), (168, 142, 224, 176),
    ]
    wall_mask = Image.new("L", (320, 320), 0)
    md = ImageDraw.Draw(wall_mask)
    for x0, y0, x1, y1 in blocks:
        md.rounded_rectangle((x0, y0, x1, y1), radius=8, fill=255)

    # Blend subtle moss patches
    st_arr = np.asarray(st, dtype=np.float32)
    ms_arr = np.asarray(ms, dtype=np.float32)
    moss_w = np.zeros((320, 320, 1), dtype=np.float32)
    moss_w[118:156, 68:145] = 0.55
    moss_w[158:198, 190:268] = 0.50
    blended = st_arr * (1.0 - moss_w) + ms_arr * moss_w
    wall = Image.fromarray(np.clip(blended, 0, 255).astype(np.uint8), mode="RGBA")
    wall.putalpha(wall_mask)

    wd = ImageDraw.Draw(wall)
    for x0, y0, x1, y1 in blocks:
        wd.rounded_rectangle((x0, y0, x1, y1), radius=8, outline=(26, 22, 20, 235), width=3)
    out.alpha_composite(wall)
    return add_drop_shadow(out, offset=(5, 7), blur=6, alpha=155)


def build_stone_pillar(stone_tex: Image.Image) -> Image.Image:
    st = stone_tex.resize((320, 320), Image.Resampling.LANCZOS).convert("RGBA")
    mask = Image.new("L", (320, 320), 0)
    c = 160
    outer_pts = [(c + 86 * math.cos(math.pi / 8 + i * math.pi / 4), c + 86 * math.sin(math.pi / 8 + i * math.pi / 4)) for i in range(8)]
    ImageDraw.Draw(mask).polygon(outer_pts, fill=255)
    pillar = st.copy()
    pillar.putalpha(mask)

    d = ImageDraw.Draw(pillar)
    d.line(outer_pts + [outer_pts[0]], fill=(24, 20, 22, 245), width=5)
    inner_pts = [(c + 56 * math.cos(math.pi / 8 + i * math.pi / 4), c + 56 * math.sin(math.pi / 8 + i * math.pi / 4)) for i in range(8)]
    d.polygon(inner_pts, fill=(138, 134, 140, 255), outline=(34, 30, 36, 245))
    # Glowing arcane rune sigil at center
    d.ellipse((c - 22, c - 22, c + 22, c + 22), outline=(125, 211, 252, 230), width=4)
    d.polygon([(c, c - 16), (c + 14, c + 12), (c - 14, c + 12)], outline=(192, 132, 252, 240))
    return add_drop_shadow(pillar, offset=(6, 8), blur=7, alpha=165)


def build_camp_tent_fire() -> Image.Image:
    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    d = ImageDraw.Draw(out)
    # Canvas expedition tent (left side)
    tent_pts = [(36, 88), (156, 72), (168, 228), (44, 244)]
    d.polygon(tent_pts, fill=(186, 152, 102, 255), outline=(52, 36, 24, 255))
    # Tent shaded right flap & ridge pole
    d.polygon([(96, 80), (156, 72), (168, 228), (106, 236)], fill=(154, 122, 78, 255), outline=(52, 36, 24, 255))
    d.line([(96, 76), (106, 240)], fill=(64, 42, 24, 255), width=6)
    # Warm campfire (right side)
    fx, fy = 236, 168
    for k in range(9):
        ang = (2.0 * math.pi * k) / 9.0
        sx, sy = fx + 34 * math.cos(ang), fy + 34 * math.sin(ang)
        d.ellipse((sx - 10, sy - 10, sx + 10, sy + 10), fill=(112, 108, 104, 255), outline=(34, 30, 28, 255), width=2)
    d.ellipse((fx - 26, fy - 26, fx + 26, fy + 26), fill=(48, 28, 18, 255))
    # Crossed firewood & glowing embers
    d.line([(fx - 20, fy - 12), (fx + 20, fy + 12)], fill=(86, 52, 28, 255), width=7)
    d.line([(fx - 16, fy + 16), (fx + 18, fy - 14)], fill=(74, 44, 24, 255), width=7)
    d.ellipse((fx - 15, fy - 15, fx + 15, fy + 15), fill=(249, 115, 22, 240))
    d.ellipse((fx - 8, fy - 8, fx + 8, fy + 8), fill=(253, 224, 71, 250))
    return add_drop_shadow(out, offset=(5, 7), blur=7, alpha=150)


def build_wooden_bridge() -> Image.Image:
    out = Image.new("RGBA", (320, 320), (0, 0, 0, 0))
    d = ImageDraw.Draw(out)
    # Bridge spans horizontally x=14..306, y=82..238
    # Two bottom support beams
    d.rectangle((14, 96, 306, 112), fill=(84, 54, 30, 255), outline=(36, 22, 12, 255), width=2)
    d.rectangle((14, 208, 306, 224), fill=(84, 54, 30, 255), outline=(36, 22, 12, 255), width=2)
    # 11 individual weathered wood planks
    plank_colors = [
        (152, 106, 64), (138, 94, 56), (160, 114, 70), (144, 100, 60),
    ]
    x = 20
    idx = 0
    while x < 288:
        pw = 22
        col = plank_colors[idx % len(plank_colors)]
        jitter = ((idx * 7) % 5) - 2
        d.rounded_rectangle(
            (x, 86 + jitter, x + pw, 234 + jitter),
            radius=3,
            fill=col + (255,),
            outline=(44, 28, 16, 255),
            width=2,
        )
        # Iron nail heads
        d.ellipse((x + 4, 96 + jitter, x + 8, 100 + jitter), fill=(40, 42, 46, 255))
        d.ellipse((x + 4, 220 + jitter, x + 8, 224 + jitter), fill=(40, 42, 46, 255))
        x += 24
        idx += 1
    # Top and bottom log guard rails
    d.rounded_rectangle((12, 78, 308, 94), radius=6, fill=(116, 76, 42, 255), outline=(34, 20, 10, 255), width=3)
    d.rounded_rectangle((12, 226, 308, 242), radius=6, fill=(116, 76, 42, 255), outline=(34, 20, 10, 255), width=3)
    return add_drop_shadow(out, offset=(4, 8), blur=7, alpha=160)


def main():
    print("=== West Marches Atlas — Asset Pipeline ===")
    biomes = synthesize_missing_biomes()
    fog_raw = load_rgb_square("fog_unexplored")

    # 1. Build 13 seamless 1024x1024 ground textures for tactical battlemaps
    seamless = {}
    for b_id, im in biomes.items():
        sm = make_toroidal_seamless(im, margin=140)
        seamless[b_id] = sm
        out_path = BM_DIR / f"ground_{b_id}.webp"
        sm.save(out_path, "WEBP", quality=88)
    print(f"  [OK] Battlemap grounds: {len(seamless)} seamless 1024x1024 WebPs")

    # 2. Build 37 Pointy-Top Hex Tiles (360x416 RGBA)
    hex_mask = build_pointy_hex_mask(360, 416, ss=4)
    crop_specs = [
        ((60, 40, 540, 594), 0),
        ((480, 120, 960, 674), 0),
        ((240, 420, 720, 974), 180),
    ]
    hex_count = 0
    for b_id, im in seamless.items():
        if b_id == "forest_floor":
            continue
        for idx, (box, rot) in enumerate(crop_specs, start=1):
            hx = make_hex_tile(im, box, rot, hex_mask)
            hx.save(HEX_DIR / f"{b_id}_{idx:02d}.webp", "WEBP", quality=88)
            hex_count += 1

    # Fog of War hex tile (clean muted parchment shroud)
    fog_sm = make_toroidal_seamless(fog_raw, margin=120)
    fog_hex = make_hex_tile(fog_sm, (262, 234, 762, 811), 0, hex_mask, border_tint=(95, 76, 52, 85))
    fog_hex.save(HEX_DIR / "fog_unexplored.webp", "WEBP", quality=88)
    hex_count += 1
    print(f"  [OK] Hex tiles: {hex_count} pointy-top 360x416 RGBA WebPs")

    # 3. Build 8 Cartographer POI Medallions (256x256 RGBA)
    poi_specs = {
        "hub_bastion": ("icons/environment/settlement/castle-gatehouse.webp", (212, 175, 55), (250, 224, 130)),
        "village": ("icons/environment/settlement/house-farmland.webp", (180, 132, 74), (236, 198, 132)),
        "camp": ("icons/environment/wilderness/camp-improvised.webp", (217, 119, 6), (253, 186, 116)),
        "watchtower": ("icons/environment/settlement/watchtower-lit-orange.webp", (148, 163, 184), (226, 232, 240)),
        "ruins": ("icons/environment/wilderness/wall-ruins.webp", (134, 150, 120), (204, 214, 190)),
        "dungeon_cave": ("icons/environment/wilderness/cave-entrance-mountain.webp", (124, 58, 237), (196, 181, 253)),
        "shrine": ("icons/environment/wilderness/carved-standing-stone.webp", (14, 165, 233), (125, 211, 252)),
        "lair": ("icons/commodities/bones/skull-lizard-tan.webp", (185, 28, 28), (248, 113, 113)),
    }
    for poi_id, (rel, ring, acc) in poi_specs.items():
        med = make_poi_medallion(rel, ring, acc)
        med.save(POI_DIR / f"{poi_id}.webp", "WEBP", quality=90)
    print(f"  [OK] POI stamps: {len(poi_specs)} 256x256 RGBA WebPs")

    # 4. Build 8 Top-Down Tactical Props (320x320 RGBA)
    props = {
        "tree_oak": build_prop_tree_from_patch(biomes["forest"], center=(242, 224), radius=128, lobes=11, spiky=False),
        "tree_pine": build_prop_tree_from_patch(biomes["taiga"], center=(670, 366), radius=102, lobes=13, spiky=True),
        "boulder_cluster": build_boulder_cluster(biomes["mountains"]),
        "dead_tree_swamp": build_dead_tree_swamp(biomes["forest_floor"]),
        "ruined_wall": build_ruined_wall(biomes["mountains"], biomes["forest_floor"]),
        "stone_pillar": build_stone_pillar(biomes["mountains"]),
        "camp_tent_fire": build_camp_tent_fire(),
        "wooden_bridge": build_wooden_bridge(),
    }
    for prop_id, p_img in props.items():
        p_img.save(PROP_DIR / f"{prop_id}.webp", "WEBP", quality=90)
    print(f"  [OK] Battlemap props: {len(props)} 320x320 RGBA WebPs")
    print(f"=== Total WebP Assets Generated: {len(seamless) + hex_count + len(poi_specs) + len(props)} ===")


if __name__ == "__main__":
    main()
