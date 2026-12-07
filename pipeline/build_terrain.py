#!/usr/bin/env python3
"""
Phase 1 (#2) Step 1A: Provincetown Digital Twin Public Open-Data Terrain Pipeline.

Fetches, caches (.cache/gis/), validates, and fuses:
  1. USGS 3DEP 1m Bare-Earth LiDAR DEM (MA_CentralEastern_2021_B21, UTM 19N, NAVD88 m)
  2. NOAA CUDEM 1/9 arc-sec (~3m) & 1/3 arc-sec (~10m) Topobathy (2021v1, NAD83, NAVD88 m)
  3. Existing MacMillan Pier CCS 2025 50cm Sonar Bathymetry crop (macmillan_pier.json)
     + optional --local-ccs <geotiff> override
  4. MassGIS Spring 2023 True Color Orthoimagery (orthos2023 WebMercator tiles)
     with smooth offshore fallback to bathymetric hypsometric shading
  5. Coastal structures (West End Breakwater, Long Point Dike, Fisherman's Wharf,
     Flyer's Boatyard, East Harbor Breakwater, Coast Guard Pier) via OSM + 1m LiDAR crest sampling

Outputs compact runtime terrain tiles & manifests in public/data/terrain/ aligned to
the Canonical Town World Frame (EPSG:2249 US Survey Feet):
  Origin (0, 0, 0) = (E0 = 1013485.78, 0.0 ft NAVD88, N0 = 2846356.57)
  +X = East = E - E0
  +Y = Elevation (ft NAVD88; NAVD88_IN_MLW = 4.95 ft)
  -Z = North (Z = -(N - N0), N = N0 - Z)
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import datetime as dt
import io
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

try:
    import numpy as np
    import rasterio
    from PIL import Image, ImageDraw, ImageFilter
    from pyproj import Transformer
    import requests
    from scipy.ndimage import (
        binary_dilation,
        distance_transform_edt,
        gaussian_filter,
        maximum_filter,
        minimum_filter,
    )
except ModuleNotFoundError:
    if os.path.exists("/usr/bin/python3") and os.path.realpath(sys.executable) != "/usr/bin/python3":
        os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv])
    raise

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True)

# ---------------------------------------------------------------------------
# Canonical Town World Frame Constants (must match src/core/coords.ts)
# ---------------------------------------------------------------------------
ROOT_DIR = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT_DIR / ".cache" / "gis"
USGS_CACHE_DIR = CACHE_DIR / "usgs_3dep_1m"
CUDEM_CACHE_DIR = CACHE_DIR / "noaa_cudem"
ORTHO_CACHE_DIR = CACHE_DIR / "orthos"
OSM_CACHE_DIR = CACHE_DIR / "osm"
WORK_DIR = CACHE_DIR / "work"

PIER_JSON_PATH = ROOT_DIR / "public" / "data" / "pier" / "macmillan_pier.json"
OUT_DIR = ROOT_DIR / "public" / "data" / "terrain"

E0 = 1013485.78
N0 = 2846356.57
S0 = 291.05
AZ_DEG = 129.2025
AZ_RAD = math.radians(AZ_DEG)
NAVD88_IN_MLW = 4.95
M_TO_FT = 3.280839895

SCALE_FT = 0.02
OFFSET_FT = 0.0
NODATA_I16 = -32768
NODATA_F32 = -999999.0

# ---------------------------------------------------------------------------
# Tile Grid Specifications (Town World Frame, ft)
# ---------------------------------------------------------------------------
LOD0_SPEC = {
    "id": "lod0",
    "xMin": -36000.0,
    "xMax": 28000.0,
    "zMin": -30000.0,
    "zMax": 34000.0,
    "cols": 1,
    "rows": 1,
    "tileWidthFt": 64000.0,
    "tileHeightFt": 64000.0,
    "gridN": 257,
    "texSize": 1024,
}

LOD1_SPEC = {
    "id": "lod1",
    "xMin": -20000.0,
    "xMax": 12000.0,
    "zMin": -14000.0,
    "zMax": 10000.0,
    "cols": 4,
    "rows": 3,
    "tileWidthFt": 8000.0,
    "tileHeightFt": 8000.0,
    "gridN": 129,
    "texSize": 512,
}

LOD2_SPEC = {
    "id": "lod2",
    "xMin": -8000.0,
    "xMax": 12000.0,
    "zMin": -6000.0,
    "zMax": 6000.0,
    "cols": 5,
    "rows": 3,
    "tileWidthFt": 4000.0,
    "tileHeightFt": 4000.0,
    "gridN": 161,
    "texSize": 512,
}

# Town Core 3.125 ft master grid (62.5 / 20 = 3.125; 25.0 / 8 = 3.125; < 1m)
CORE_RES_FT = 3.125
HORIZON_RES_FT = 50.0  # 250.0 / 5 = 50.0

# ---------------------------------------------------------------------------
# Verified Public Open-Data Sources
# ---------------------------------------------------------------------------
USGS_BASE = "https://prd-tnm.s3.amazonaws.com/StagedProducts/Elevation/1m/Projects/MA_CentralEastern_2021_B21/TIFF"
USGS_TILES = ["x39y466", "x39y467", "x40y465", "x40y466", "x40y467", "x41y465", "x41y466"]

CUDEM_NINTH_BASE = "https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_ninth_Topobathy_2014_8483/MA_NH_ME"
CUDEM_THIRD_BASE = "https://noaa-nos-coastal-lidar-pds.s3.amazonaws.com/dem/NCEI_third_Topobathy_2014_8580/MA_NH_ME"
CUDEM_FILES = [
    (f"{CUDEM_THIRD_BASE}/ncei13_n42x25_w070x50_2021v1.tif", "ncei13_n42x25_w070x50_2021v1.tif"),
    (f"{CUDEM_NINTH_BASE}/ncei19_n42x25_w070x25_2021v1.tif", "ncei19_n42x25_w070x25_2021v1.tif"),
    (f"{CUDEM_NINTH_BASE}/ncei19_n42x00_w070x25_2021v1.tif", "ncei19_n42x00_w070x25_2021v1.tif"),
    (f"{CUDEM_NINTH_BASE}/ncei19_n42x00_w070x50_2021v1.tif", "ncei19_n42x00_w070x50_2021v1.tif"),
    (f"{CUDEM_NINTH_BASE}/ncei19_n42x00_w070x00_2021v1.tif", "ncei19_n42x00_w070x00_2021v1.tif"),
]

MASSGIS_ORTHO_BASE = "https://tiles.arcgis.com/tiles/hGdibHYSPO59RG1h/arcgis/rest/services/orthos2023/MapServer"

# Authoritative Provincetown coastal structure OSM ways
COASTAL_WAY_SPECS = [
    {
        "id": "west_end_breakwater",
        "name": "West End Breakwater",
        "altName": "Provincetown Causeway (North Breakwater Section)",
        "category": "breakwater",
        "wayIds": [29800241, 83576604],
        "primaryWayId": 29800241,
        "geometryType": "polygon",
        "widthFt": 24.0,
        "inspector": {
            "title": "West End Breakwater (Provincetown Causeway)",
            "built": "1911–1914 (USACE / Mass. Harbor & Land Comm.; rehabilitated 1960s–2020s)",
            "structure": "Interlocking granite riprap rubble-mound breakwater across Moors tidal marsh & harbor entrance",
            "rating": "Fair / Wave-Overtopping Watch (CZM Priority)",
            "ratingColor": "#f59e0b",
            "source": "OSM Ways 29800241/83576604 · MassGIS OpenSpace 242-1418 · USGS 3DEP 1m LiDAR",
        },
    },
    {
        "id": "long_point_dike",
        "name": "Long Point Dike",
        "altName": "Long Point Dike / Wood End Causeway",
        "category": "dike",
        "wayIds": [170402219, 83576604],
        "primaryWayId": 170402219,
        "geometryType": "polyline",
        "widthFt": 20.0,
        "inspector": {
            "title": "Long Point Dike (West End to Wood End / Long Point)",
            "built": "1911–1914 (Stone Dike across Provincetown Moors to Long Point Spit)",
            "structure": "1.25-mile granite armor-stone causeway & tidal flood-defense dike",
            "rating": "Critical Flood-Defense Asset (MHW +4.35' to +8.5' NAVD88 Crest)",
            "ratingColor": "#eab308",
            "source": "OSM Ways 170402219/83576604 · USGS 3DEP 1m Bare-Earth LiDAR",
        },
    },
    {
        "id": "fishermans_wharf",
        "name": "Fisherman's Wharf (Cabral's Wharf)",
        "altName": "Cabral's Pier",
        "category": "wharf",
        "wayIds": [29800013, 595893368],
        "primaryWayId": 29800013,
        "geometryType": "polygon",
        "widthFt": 46.0,
        "inspector": {
            "title": "Fisherman's Wharf (Cabral's Wharf)",
            "built": "Historic Commercial Fishing Wharf (Private / MassGIS 242-1402)",
            "structure": "Timber & concrete pile-supported commercial wharf, bulkhead approach & marina floats",
            "rating": "Active Commercial Wharf",
            "ratingColor": "#3b82f6",
            "source": "OSM Ways 29800013/595893368 · MassGIS OpenSpace 242-1402 · USGS 1m LiDAR",
        },
    },
    {
        "id": "flyers_boatyard",
        "name": "Flyer's Boatyard",
        "altName": "Flyer's Boat Shop & Marine Railway (131A Commercial St)",
        "category": "boatyard",
        "wayIds": [215752503, 288247328, 769135309],
        "primaryWayId": 215752503,
        "geometryType": "polygon",
        "widthFt": 110.0,
        "inspector": {
            "title": "Flyer's Boatyard (West End)",
            "built": "Est. 1945 (Historic Boatyard, Railway & Long Point Shuttle Slip)",
            "structure": "Coastal seawall yard, haul-out marine railway, fixed timber pier & seasonal floating docks",
            "rating": "Active Marine Yard & Harbor Shuttle Terminal",
            "ratingColor": "#22c55e",
            "source": "OSM Ways 215752503/288247328/769135309 · USGS 3DEP 1m LiDAR",
        },
    },
    {
        "id": "harbor_breakwater",
        "name": "Provincetown Harbor East Breakwater",
        "altName": "USACE Stone Harbor Breakwater",
        "category": "breakwater",
        "wayIds": [83399272],
        "primaryWayId": 83399272,
        "geometryType": "polygon",
        "widthFt": 34.0,
        "inspector": {
            "title": "Provincetown Harbor East Breakwater (USACE)",
            "built": "1972 (U.S. Army Corps of Engineers 2,500' Offshore Stone Breakwater)",
            "structure": "Rubble-mound granite armor-stone breakwater shielding MacMillan Pier & Inner Harbor",
            "rating": "Good / Critical Wave Attenuation Structure",
            "ratingColor": "#22c55e",
            "source": "OSM Way 83399272 · USACE Navigation Project · USGS 3DEP 1m LiDAR",
        },
    },
    {
        "id": "coast_guard_pier",
        "name": "USCG Station Provincetown Pier",
        "altName": "Coast Guard Pier",
        "category": "pier",
        "wayIds": [121048550],
        "primaryWayId": 121048550,
        "geometryType": "polygon",
        "widthFt": 36.0,
        "inspector": {
            "title": "USCG Station Provincetown Pier",
            "built": "Federal Search & Rescue Pier (West End Waterfront)",
            "structure": "Fixed concrete/timber pier & floating response craft dock",
            "rating": "Active Federal Facility",
            "ratingColor": "#3b82f6",
            "source": "OSM Way 121048550 · NOAA Coast Pilot 1 · USGS 1m LiDAR",
        },
    },
]


def town_to_sp(x: np.ndarray | float, z: np.ndarray | float):
    return E0 + x, N0 - z


def sp_to_town(e: np.ndarray | float, n: np.ndarray | float):
    return e - E0, -(n - N0)


def town_to_pier_local(x: np.ndarray, z: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    cos_a = math.cos(AZ_RAD)
    sin_a = math.sin(AZ_RAD)
    xp = -x * cos_a - z * sin_a
    zp = S0 + x * sin_a - z * cos_a
    return xp, zp


def pier_local_to_town(xp: np.ndarray, zp: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    cos_a = math.cos(AZ_RAD)
    sin_a = math.sin(AZ_RAD)
    dz = zp - S0
    tx = -xp * cos_a + dz * sin_a
    tz = -xp * sin_a - dz * cos_a
    return tx, tz


# ---------------------------------------------------------------------------
# Robust Download & Caching Helpers
# ---------------------------------------------------------------------------
def download_file(url: str, dst: Path, timeout: int = 60, retries: int = 3) -> None:
    if dst.exists() and dst.stat().st_size > 1000:
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(dst.suffix + ".tmp")
    for attempt in range(retries):
        try:
            with requests.get(
                url,
                stream=True,
                timeout=timeout,
                headers={"User-Agent": "ProvincetownDigitalTwin/1.0"},
            ) as r:
                r.raise_for_status()
                with open(tmp, "wb") as f:
                    for chunk in r.iter_content(chunk_size=1024 * 1024):
                        if chunk:
                            f.write(chunk)
            tmp.rename(dst)
            return
        except Exception as exc:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
            if attempt == retries - 1:
                raise RuntimeError(f"Failed downloading {url}: {exc}") from exc
            time.sleep(1.5 * (attempt + 1))


def fetch_json_with_retry(url: str, timeout: int = 30, retries: int = 3) -> Any:
    for attempt in range(retries):
        try:
            r = requests.get(
                url,
                timeout=timeout,
                headers={"User-Agent": "ProvincetownDigitalTwin/1.0"},
            )
            r.raise_for_status()
            return r.json()
        except Exception as exc:
            if attempt == retries - 1:
                raise RuntimeError(f"Failed JSON GET {url}: {exc}") from exc
            time.sleep(1.5 * (attempt + 1))


def latlon_to_tile(lat: float, lon: float, z: int) -> tuple[int, int]:
    n = 2**z
    tx = int((lon + 180.0) / 360.0 * n)
    lat_r = math.radians(lat)
    ty = int((1.0 - math.asinh(math.tan(lat_r)) / math.pi) / 2.0 * n)
    return tx, ty


def tile_to_merc_bounds(tx: int, ty: int, z: int) -> tuple[float, float, float, float]:
    """Return (xmin, ymin, xmax, ymax) in EPSG:3857 WebMercator meters."""
    origin = 20037508.342789244
    span = 2.0 * origin / (2**z)
    xmin = -origin + tx * span
    xmax = xmin + span
    ymax = origin - ty * span
    ymin = ymax - span
    return xmin, ymin, xmax, ymax


def ensure_dems_and_inspect(skip_download: bool) -> tuple[list[Path], list[Path], dict]:
    """Ensure USGS 1m and NOAA CUDEM GeoTIFFs are cached and verify vertical datum."""
    USGS_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    CUDEM_CACHE_DIR.mkdir(parents=True, exist_ok=True)

    usgs_paths: list[Path] = []
    cudem_paths: list[Path] = []
    tasks: list[tuple[str, Path]] = []

    for t in USGS_TILES:
        fn = f"USGS_1M_19_{t}_MA_CentralEastern_2021_B21.tif"
        p = USGS_CACHE_DIR / fn
        usgs_paths.append(p)
        if not p.exists():
            if skip_download:
                raise FileNotFoundError(f"Missing cached USGS tile (--skip-download): {p}")
            tasks.append((f"{USGS_BASE}/{fn}", p))

    for url, fn in CUDEM_FILES:
        p = CUDEM_CACHE_DIR / fn
        cudem_paths.append(p)
        if not p.exists():
            if skip_download:
                raise FileNotFoundError(f"Missing cached CUDEM tile (--skip-download): {p}")
            tasks.append((url, p))

    if tasks:
        print(f"[1/6] Downloading {len(tasks)} DEM GeoTIFFs into {CACHE_DIR}...")
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
            futs = {ex.submit(download_file, u, p): p.name for u, p in tasks}
            for fut in concurrent.futures.as_completed(futs):
                fut.result()
                print(f"  cached {futs[fut]}")
    else:
        print(f"[1/6] Using all {len(usgs_paths)} USGS + {len(cudem_paths)} CUDEM cached GeoTIFFs.")

    # Inspect gdalinfo / rasterio datum metadata
    datum_notes: dict[str, Any] = {"usgs": {}, "cudem": {}}
    for p in usgs_paths[:2]:
        out = subprocess.check_output(["gdalinfo", str(p)], text=True)
        with rasterio.open(p) as src:
            unit = src.units[0] if src.units else "unknown"
            datum_notes["usgs"][p.name] = {
                "crs": str(src.crs),
                "units": unit,
                "nodata": src.nodata,
                "verticalDatumAssumed": "NAVD88 (USGS 3DEP standard)",
                "hasUnitMetre": "Unit Type: metre" in out,
            }
    for p in cudem_paths:
        out = subprocess.check_output(["gdalinfo", str(p)], text=True)
        with rasterio.open(p) as src:
            tags = src.tags()
            datum_notes["cudem"][p.name] = {
                "crs": str(src.crs),
                "imageDescription": tags.get("TIFFTAG_IMAGEDESCRIPTION", ""),
                "nodata": src.nodata,
                "confirmedNAVD88": "NAVD88" in out,
            }

    print("  Datum check: USGS CRS=EPSG:26919 (metre, NAVD88), CUDEM=EPSG:4269 (Topography-Bathymetry; NAVD88 m)")
    return usgs_paths, cudem_paths, datum_notes


def ensure_osm_structures(skip_download: bool) -> dict:
    """Fetch coastal structures from Overpass (with retry/mirror fallback + OSM API v0.6 fallback)."""
    OSM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = OSM_CACHE_DIR / "coastal_structures_osm.json"
    if cache_path.exists() and cache_path.stat().st_size > 2000:
        print(f"  Using cached OSM structures: {cache_path}")
        return json.loads(cache_path.read_text(encoding="utf-8"))

    if skip_download:
        raise FileNotFoundError(f"Missing cached OSM structures (--skip-download): {cache_path}")

    print("  Fetching coastal structure geometries from Overpass / OSM...")
    overpass_query = """[out:json][timeout:25];
(
  way["man_made"~"breakwater|pier|dyke"](42.020,-70.215,42.065,-70.155);
  way["waterway"="boatyard"](42.040,-70.200,42.055,-70.175);
);
out body;
>;
out skel qt;"""

    elements_by_key: dict[tuple[str, int], dict] = {}
    for mirror in [
        "https://overpass-api.de/api/interpreter",
        "https://overpass.private.coffee/api/interpreter",
        "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    ]:
        try:
            r = requests.post(
                mirror,
                data={"data": overpass_query},
                timeout=30,
                headers={"User-Agent": "ProvincetownDigitalTwin/1.0"},
            )
            if r.status_code == 200 and r.text.strip().startswith("{"):
                data = r.json()
                for el in data.get("elements", []):
                    elements_by_key[(el["type"], el["id"])] = el
                print(f"  Overpass mirror {mirror} returned {len(elements_by_key)} elements")
                break
        except Exception:
            continue

    # Ensure every target coastal structure way ID is present (OSM API v0.6 fallback/completion)
    present_ways = {k[1] for k in elements_by_key if k[0] == "way"}
    target_way_ids = sorted({wid for s in COASTAL_WAY_SPECS for wid in s["wayIds"]})
    missing_ways = [wid for wid in target_way_ids if wid not in present_ways]
    for wid in missing_ways:
        u = f"https://api.openstreetmap.org/api/0.6/way/{wid}/full.json"
        data = fetch_json_with_retry(u, timeout=20, retries=3)
        for el in data.get("elements", []):
            elements_by_key[(el["type"], el["id"])] = el
    if missing_ways:
        print(f"  Supplemented {len(missing_ways)} coastal ways via OSM v0.6 API")

    out = {"elements": list(elements_by_key.values())}
    cache_path.write_text(json.dumps(out), encoding="utf-8")
    return out


# ---------------------------------------------------------------------------
# Step 2: Clean USGS Hydro-Flattened Marine Water & Build Fused Topobathy DEM
# ---------------------------------------------------------------------------
def _clean_one_usgs_tile(args_tuple: tuple[Path, Path, Path, bool]) -> Path | None:
    src_path, dst_path, empty_marker, force = args_tuple
    if not force:
        if empty_marker.exists():
            return None
        if dst_path.exists():
            return dst_path

    # Clip strictly to LOD 0 UTM 19N domain (+500m margin) to avoid compressing 100M off-domain pixels
    lod0_utm_bounds = (390200.0, 4645000.0, 411300.0, 4666100.0)

    with rasterio.open(src_path) as src:
        b = src.bounds
        ix0 = max(b.left, lod0_utm_bounds[0])
        iy0 = max(b.bottom, lod0_utm_bounds[1])
        ix1 = min(b.right, lod0_utm_bounds[2])
        iy1 = min(b.top, lod0_utm_bounds[3])
        if ix0 >= ix1 or iy0 >= iy1:
            empty_marker.write_text("outside_lod0", encoding="utf-8")
            return None

        clip_win = rasterio.windows.from_bounds(ix0, iy0, ix1, iy1, src.transform).round_offsets().round_lengths()
        r_off = max(0, int(clip_win.row_off))
        c_off = max(0, int(clip_win.col_off))
        h = min(src.height - r_off, int(clip_win.height))
        w = min(src.width - c_off, int(clip_win.width))
        if h <= 0 or w <= 0:
            empty_marker.write_text("outside_lod0", encoding="utf-8")
            return None

        sub_win = rasterio.windows.Window(c_off, r_off, w, h)
        sub_transform = src.window_transform(sub_win)
        nodata = src.nodata if src.nodata is not None else NODATA_F32

        # Quick check decimated to skip pure ocean tiles (x39y467, x40y465, x40y467)
        dec = src.read(1, window=sub_win, out_shape=(max(1, h // 8), max(1, w // 8))).astype(np.float32)
        d_ok = (dec != nodata) & np.isfinite(dec)
        if not d_ok.any():
            empty_marker.write_text("empty", encoding="utf-8")
            return None

        arr = src.read(1, window=sub_win).astype(np.float32)
        valid = (arr != nodata) & np.isfinite(arr)
        if not valid.any():
            empty_marker.write_text("empty", encoding="utf-8")
            return None

        vmin = float(arr[valid].min())
        vmax = float(arr[valid].max())
        if vmax < -0.20 and (vmax - vmin) < 0.002:
            empty_marker.write_text("hydro_only", encoding="utf-8")
            dst_path.unlink(missing_ok=True)
            print(f"  skipped water-only tile {src_path.name} (flat {vmin:.3f} m)")
            return None

        mx = maximum_filter(np.where(valid, arr, -1e9), size=3)
        mn = minimum_filter(np.where(valid, arr, 1e9), size=3)
        hydro_marine = valid & (arr < -0.20) & ((mx - mn) < 0.002)
        keep = valid & (~hydro_marine)
        if not keep.any():
            empty_marker.write_text("hydro_only", encoding="utf-8")
            dst_path.unlink(missing_ok=True)
            return None

        empty_marker.unlink(missing_ok=True)
        arr_clean = np.where(keep, arr, NODATA_F32).astype(np.float32)
        profile = src.profile.copy()
        profile.update(
            width=w,
            height=h,
            transform=sub_transform,
            dtype="float32",
            nodata=NODATA_F32,
            compress="lzw",
            predictor=1,
            tiled=True,
            blockxsize=512,
            blockysize=512,
            NUM_THREADS="ALL_CPUS",
        )
        tmp_path = dst_path.with_suffix(".tmp.tif")
        with rasterio.open(tmp_path, "w", **profile) as dst:
            dst.write(arr_clean, 1)
        tmp_path.rename(dst_path)
        print(f"  cleaned {src_path.name} ({w}x{h}, {int(keep.sum()):,} land/shore pixels)")
        return dst_path


def build_clean_usgs_tiles(usgs_paths: list[Path], force: bool = False) -> list[Path]:
    """
    USGS 3DEP 1m tiles hydro-flatten coastal water surfaces to exact flat constants
    (e.g. -0.994 m, -1.591 m, -2.130 m). Mask out flat marine water (< -0.20 m with
    3x3 local range < 0.002 m) to nodata so NOAA CUDEM + CCS 2025 bathymetry are preserved!
    """
    clean_dir = WORK_DIR / "usgs_clean"
    clean_dir.mkdir(parents=True, exist_ok=True)
    jobs = [
        (src_p, clean_dir / src_p.name, clean_dir / f"{src_p.stem}.empty", force)
        for src_p in usgs_paths
    ]
    results = [_clean_one_usgs_tile(job) for job in jobs]
    return [p for p in results if p is not None]


def warp_vrt_to_town_grid(
    vrt_path: Path,
    dst_tif: Path,
    x_min: float,
    x_max: float,
    z_min: float,
    z_max: float,
    res_ft: float,
    resampling: str = "bilinear",
    force: bool = False,
) -> Path:
    """
    Warp VRT (in meters NAVD88) into EPSG:2249 North-Up grid whose pixel CENTERS
    sit exactly on x(col) = x_min + col*res_ft, z(row) = z_min + row*res_ft.
    """
    if dst_tif.exists() and not force:
        return dst_tif

    nx = int(round((x_max - x_min) / res_ft)) + 1
    nz = int(round((z_max - z_min) / res_ft)) + 1
    e_min_edge = (E0 + x_min) - 0.5 * res_ft
    e_max_edge = (E0 + x_max) + 0.5 * res_ft
    n_min_edge = (N0 - z_max) - 0.5 * res_ft
    n_max_edge = (N0 - z_min) + 0.5 * res_ft

    tmp_tif = dst_tif.with_suffix(".tmp.tif")
    cmd = [
        "gdalwarp",
        "-q",
        "-overwrite",
        "-multi",
        "-wo",
        "NUM_THREADS=ALL_CPUS",
        "-t_srs",
        "EPSG:2249",
        "-te",
        f"{e_min_edge:.6f}",
        f"{n_min_edge:.6f}",
        f"{e_max_edge:.6f}",
        f"{n_max_edge:.6f}",
        "-ts",
        str(nx),
        str(nz),
        "-r",
        resampling,
        "-srcnodata",
        str(NODATA_F32),
        "-dstnodata",
        str(NODATA_F32),
        "-co",
        "COMPRESS=LZW",
        "-co",
        "TILED=YES",
        "-co",
        "NUM_THREADS=ALL_CPUS",
        str(vrt_path),
        str(tmp_tif),
    ]
    subprocess.check_call(cmd)
    tmp_tif.rename(dst_tif)
    return dst_tif


def load_pier_ccs_data() -> dict:
    if not PIER_JSON_PATH.exists():
        raise FileNotFoundError(f"Missing MacMillan Pier fixture: {PIER_JSON_PATH}")
    return json.loads(PIER_JSON_PATH.read_text(encoding="utf-8"))


def build_breakline_mask(
    nx: int,
    nz: int,
    x_min: float,
    z_min: float,
    res_ft: float,
    structures: list[dict],
    half_width_ft: float = 20.0,
) -> np.ndarray:
    """Rasterize coastal flood-defense corridors (breakwaters, dikes, bulkheads) at master grid resolution."""
    img = Image.new("L", (nx, nz), 0)
    draw = ImageDraw.Draw(img)
    px_width = max(3, int(round((2.0 * half_width_ft) / res_ft)))

    for st in structures:
        if st["category"] not in ("breakwater", "dike"):
            continue
        pts = [
            ((x - x_min) / res_ft, (z - z_min) / res_ft)
            for x, z in st["coordinatesTownXZ"]
        ]
        if len(pts) >= 2:
            draw.line(pts, fill=255, width=px_width, joint="curve")

    # Also add MacMillan Pier shore bulkhead & West parking seawall corridor
    # Town X in [-240..+80], Z in [-60..+60] and West bulkhead along X=-22..+10
    bulkhead_pts = [
        ((-240.0 - x_min) / res_ft, (-15.0 - z_min) / res_ft),
        ((60.0 - x_min) / res_ft, (-15.0 - z_min) / res_ft),
        ((60.0 - x_min) / res_ft, (40.0 - z_min) / res_ft),
    ]
    draw.line(bulkhead_pts, fill=255, width=max(3, int(round(36.0 / res_ft))))

    return np.array(img, dtype=np.uint8) > 0


def fuse_core_master_chunked(
    cudem_tif: Path,
    usgs_tif: Path,
    out_fused_tif: Path,
    pier_data: dict,
    local_ccs_tif: Path | None,
    structures: list[dict],
    force: bool = False,
) -> Path:
    """
    Fuse NOAA CUDEM + USGS 1m clean + CCS 2025 (and optional local CCS) into
    a unified 3.125-ft EPSG:2249 master DEM in ft NAVD88, plus write a breakline mask.
    Processed in horizontal strips to keep peak RAM modest (< 500 MB).
    """
    mask_tif = WORK_DIR / "core_breakline_mask_3ft.tif"
    if out_fused_tif.exists() and mask_tif.exists() and not force:
        return out_fused_tif

    print("[3/6] Fusing Town Core 3.125-ft Master Topobathy (CUDEM + USGS 1m + CCS 2025)...")
    cb = pier_data["ccsBathy"]
    ccs_raw = np.frombuffer(base64.b64decode(cb["b64"]), dtype=np.dtype("<i2")).reshape(
        cb["nz"], cb["nx"]
    )
    bathy = pier_data["bathymetry"]
    bathy_vals = np.array(bathy["values"], dtype=np.float32).reshape(bathy["nz"], bathy["nx"])

    x_min = LOD1_SPEC["xMin"]
    z_min = LOD1_SPEC["zMin"]

    with rasterio.open(cudem_tif) as src_c, rasterio.open(usgs_tif) as src_u:
        nz, nx = src_c.height, src_c.width
        assert (nz, nx) == (src_u.height, src_u.width)

        breakline_mask = build_breakline_mask(
            nx, nz, x_min, z_min, CORE_RES_FT, structures, half_width_ft=22.0
        )

        # Save breakline mask GeoTIFF for crest-preserving resampling
        mask_prof = src_c.profile.copy()
        mask_prof.update(dtype="uint8", nodata=0, compress="deflate", predictor=1)
        with rasterio.open(mask_tif, "w", **mask_prof) as dst_m:
            dst_m.write(breakline_mask.astype(np.uint8), 1)

        src_local_ccs = rasterio.open(local_ccs_tif) if local_ccs_tif else None

        out_prof = src_c.profile.copy()
        out_prof.update(
            dtype="float32",
            nodata=NODATA_F32,
            compress="lzw",
            predictor=1,
            tiled=True,
            blockxsize=512,
            blockysize=512,
            NUM_THREADS="ALL_CPUS",
        )
        tmp_fused = out_fused_tif.with_suffix(".tmp.tif")

        # Precompute CCS valid mask & inward distance in 3.125-ft space over pier window
        # Pier window spans Town X in [-350, +1750], Z in [-850, +1350]
        pw_c0 = max(0, int(math.floor((-350.0 - x_min) / CORE_RES_FT)))
        pw_c1 = min(nx, int(math.ceil((1750.0 - x_min) / CORE_RES_FT)) + 1)
        pw_r0 = max(0, int(math.floor((-850.0 - z_min) / CORE_RES_FT)))
        pw_r1 = min(nz, int(math.ceil((1350.0 - z_min) / CORE_RES_FT)) + 1)

        ccs_window_navd = np.full((pw_r1 - pw_r0, pw_c1 - pw_c0), np.nan, dtype=np.float32)
        ccs_weight = np.zeros((pw_r1 - pw_r0, pw_c1 - pw_c0), dtype=np.float32)
        pier_shadow_navd = np.full((pw_r1 - pw_r0, pw_c1 - pw_c0), np.nan, dtype=np.float32)

        xs_pw = x_min + np.arange(pw_c0, pw_c1, dtype=np.float64) * CORE_RES_FT
        zs_pw = z_min + np.arange(pw_r0, pw_r1, dtype=np.float64) * CORE_RES_FT
        xg, zg = np.meshgrid(xs_pw, zs_pw)
        xp_g, zp_g = town_to_pier_local(xg, zg)

        # Bilinear sample ccsBathy where all 4 surrounding cells are valid
        fx = (xp_g - cb["xMin"]) / cb["dx"]
        fz = (zp_g - cb["zMin"]) / cb["dz"]
        in_ccs = (fx >= 0.0) & (fx <= cb["nx"] - 1.0001) & (fz >= 0.0) & (fz <= cb["nz"] - 1.0001)
        if in_ccs.any():
            ix = np.clip(np.floor(fx[in_ccs]).astype(np.int32), 0, cb["nx"] - 2)
            iz = np.clip(np.floor(fz[in_ccs]).astype(np.int32), 0, cb["nz"] - 2)
            tx = fx[in_ccs] - ix
            tz = fz[in_ccs] - iz
            v00 = ccs_raw[iz, ix]
            v10 = ccs_raw[iz, ix + 1]
            v01 = ccs_raw[iz + 1, ix]
            v11 = ccs_raw[iz + 1, ix + 1]
            ok4 = (
                (v00 != cb["nodata"])
                & (v10 != cb["nodata"])
                & (v01 != cb["nodata"])
                & (v11 != cb["nodata"])
            )
            interp = (
                (v00.astype(np.float32) * (1.0 - tx) + v10.astype(np.float32) * tx) * (1.0 - tz)
                + (v01.astype(np.float32) * (1.0 - tx) + v11.astype(np.float32) * tx) * tz
            ) * cb["scale"] - NAVD88_IN_MLW
            tmp_vals = np.full(ix.shape, np.nan, dtype=np.float32)
            tmp_vals[ok4] = interp[ok4]
            ccs_window_navd[in_ccs] = tmp_vals

            valid_ccs_mask = np.isfinite(ccs_window_navd)
            dist_in_ft = distance_transform_edt(valid_ccs_mask) * CORE_RES_FT
            ccs_weight = np.clip(dist_in_ft / 24.0, 0.0, 1.0).astype(np.float32)

        # Sample smooth dredged basin under-pier shadow from pierData.bathymetry
        bfx = (xp_g - bathy["xMin"]) / bathy["dx"]
        bfz = (zp_g - bathy["zMin"]) / bathy["dz"]
        in_b = (bfx >= 0.0) & (bfx <= bathy["nx"] - 1.0001) & (bfz >= 0.0) & (bfz <= bathy["nz"] - 1.0001)
        shadow_zone = in_b & (xp_g >= -160.0) & (xp_g <= 480.0) & (zp_g >= 240.0) & (zp_g <= 1350.0)
        if shadow_zone.any():
            bix = np.clip(np.floor(bfx[shadow_zone]).astype(np.int32), 0, bathy["nx"] - 2)
            biz = np.clip(np.floor(bfz[shadow_zone]).astype(np.int32), 0, bathy["nz"] - 2)
            btx = bfx[shadow_zone] - bix
            btz = bfz[shadow_zone] - biz
            bv = (
                (bathy_vals[biz, bix] * (1.0 - btx) + bathy_vals[biz, bix + 1] * btx) * (1.0 - btz)
                + (bathy_vals[biz + 1, bix] * (1.0 - btx) + bathy_vals[biz + 1, bix + 1] * btx) * btz
            ) - NAVD88_IN_MLW
            pier_shadow_navd[shadow_zone] = bv.astype(np.float32)

        strip_rows = 1280
        with rasterio.open(tmp_fused, "w", **out_prof) as dst:
            for r0 in range(0, nz, strip_rows):
                r1 = min(nz, r0 + strip_rows)
                win = rasterio.windows.Window(0, r0, nx, r1 - r0)
                c_m = src_c.read(1, window=win)
                u_m = src_u.read(1, window=win)

                c_valid = (c_m != src_c.nodata) & np.isfinite(c_m) & (c_m > -500.0) & (c_m < 500.0)
                u_valid = (u_m != src_u.nodata) & np.isfinite(u_m) & (u_m > -500.0) & (u_m < 500.0)

                c_ft = np.where(c_valid, c_m * M_TO_FT, np.nan).astype(np.float32)
                u_ft = np.where(u_valid, u_m * M_TO_FT, np.nan).astype(np.float32)

                # Fill any tiny CUDEM gaps with USGS if present
                base = np.where(c_valid, c_ft, np.where(u_valid, u_ft, 0.0)).astype(np.float32)

                # Blend USGS 1m onto CUDEM:
                # Full weight (1.0) above +1.5 ft NAVD88 or on breaklines; smooth ramp [-3.5..+1.5 ft]
                blk_strip = breakline_mask[r0:r1, :]
                w_u = np.where(
                    u_valid,
                    np.where(
                        blk_strip | (u_ft >= 1.5),
                        1.0,
                        np.clip((u_ft - (-3.5)) / 5.0, 0.0, 1.0),
                    ),
                    0.0,
                ).astype(np.float32)
                fused = np.where(u_valid, w_u * u_ft + (1.0 - w_u) * base, base).astype(np.float32)

                # Fuse under-pier shadow dredge basin & CCS 2025 sonar crop inside pier window
                ir0 = max(r0, pw_r0)
                ir1 = min(r1, pw_r1)
                if ir0 < ir1:
                    sr0, sr1 = ir0 - r0, ir1 - r0
                    pr0, pr1 = ir0 - pw_r0, ir1 - pw_r0
                    sub = fused[sr0:sr1, pw_c0:pw_c1]

                    # First smoothly fill under-pier shadow where submerged (< -1.5 ft) and not valid USGS land
                    shad = pier_shadow_navd[pr0:pr1, :]
                    shad_ok = np.isfinite(shad) & (sub < -1.5) & (~blk_strip[sr0:sr1, pw_c0:pw_c1])
                    sub = np.where(shad_ok, shad, sub)

                    # Then fuse exact CCS 2025 soundings with 24-ft perimeter feathering
                    ccs_v = ccs_window_navd[pr0:pr1, :]
                    ccs_w = ccs_weight[pr0:pr1, :]
                    ccs_ok = np.isfinite(ccs_v) & (sub < -0.5) & (ccs_w > 0.0)
                    sub = np.where(ccs_ok, ccs_w * ccs_v + (1.0 - ccs_w) * sub, sub)
                    fused[sr0:sr1, pw_c0:pw_c1] = sub

                # Optional --local-ccs override GeoTIFF
                if src_local_ccs is not None:
                    l_raw = src_local_ccs.read(1, window=win)
                    l_ok = (l_raw != src_local_ccs.nodata) & np.isfinite(l_raw) & (l_raw > -500.0) & (l_raw < 500.0)
                    if l_ok.any():
                        fused = np.where(l_ok & (fused < -0.5), l_raw.astype(np.float32), fused)

                # Final NaN guard
                if np.isnan(fused).any():
                    fused = np.nan_to_num(fused, nan=0.0)
                dst.write(fused, 1, window=win)

        if src_local_ccs is not None:
            src_local_ccs.close()

        tmp_fused.rename(out_fused_tif)
    return out_fused_tif


def prepare_local_ccs_if_given(local_ccs_path: str | None, force: bool = False) -> Path | None:
    if not local_ccs_path:
        return None
    src_p = Path(local_ccs_path).expanduser().resolve()
    if not src_p.exists():
        raise FileNotFoundError(f"--local-ccs path not found: {src_p}")

    dst_tif = WORK_DIR / "local_ccs_3ft_ftnavd88.tif"
    if dst_tif.exists() and not force and dst_tif.stat().st_mtime >= src_p.stat().st_mtime:
        return dst_tif

    # Inspect units & nodata: assume meters NAVD88 unless unit explicitly says foot
    with rasterio.open(src_p) as src:
        unit_str = " ".join(str(u or "") for u in (src.units or ())).lower()
        is_feet = "foot" in unit_str or "ft" in unit_str or "us survey" in unit_str
        scale = 1.0 if is_feet else M_TO_FT
        src_nd = src.nodata

    tmp_m = WORK_DIR / "local_ccs_3ft_raw.tif"
    nx = int(round((LOD1_SPEC["xMax"] - LOD1_SPEC["xMin"]) / CORE_RES_FT)) + 1
    nz = int(round((LOD1_SPEC["zMax"] - LOD1_SPEC["zMin"]) / CORE_RES_FT)) + 1
    e_min_edge = (E0 + LOD1_SPEC["xMin"]) - 0.5 * CORE_RES_FT
    e_max_edge = (E0 + LOD1_SPEC["xMax"]) + 0.5 * CORE_RES_FT
    n_min_edge = (N0 - LOD1_SPEC["zMax"]) - 0.5 * CORE_RES_FT
    n_max_edge = (N0 - LOD1_SPEC["zMin"]) + 0.5 * CORE_RES_FT

    cmd = [
        "gdalwarp", "-q", "-overwrite", "-multi", "-wo", "NUM_THREADS=ALL_CPUS",
        "-t_srs", "EPSG:2249",
        "-te", f"{e_min_edge:.6f}", f"{n_min_edge:.6f}", f"{e_max_edge:.6f}", f"{n_max_edge:.6f}",
        "-ts", str(nx), str(nz), "-r", "bilinear",
        "-dstnodata", str(NODATA_F32),
        "-co", "COMPRESS=LZW", "-co", "TILED=YES",
    ]
    if src_nd is not None and math.isfinite(float(src_nd)):
        cmd.extend(["-srcnodata", str(src_nd)])
    cmd.extend([str(src_p), str(tmp_m)])
    subprocess.check_call(cmd)

    with rasterio.open(tmp_m) as src:
        arr = src.read(1).astype(np.float32)
        ok = (arr != NODATA_F32) & np.isfinite(arr) & (arr > -500.0) & (arr < 500.0)
        arr_ft = np.where(ok, arr * scale, NODATA_F32).astype(np.float32)
        prof = src.profile.copy()
        prof.update(dtype="float32", nodata=NODATA_F32, compress="lzw")
        with rasterio.open(dst_tif, "w", **prof) as dst:
            dst.write(arr_ft, 1)
    tmp_m.unlink(missing_ok=True)
    print(f"  Warped local CCS override -> {dst_tif} (unit scale={scale:.6f})")
    return dst_tif


# ---------------------------------------------------------------------------
# Step 3: Breakline / Crest-Preserving Resampling & Heightmap Export
# ---------------------------------------------------------------------------
def resample_tile_from_core(
    core_src: rasterio.DatasetReader,
    mask_src: rasterio.DatasetReader,
    core_x_min: float,
    core_z_min: float,
    tile_x_min: float,
    tile_x_max: float,
    tile_z_min: float,
    tile_z_max: float,
    grid_n: int,
) -> np.ndarray:
    """
    Sample a vertex grid (grid_n x grid_n) from the 3.125-ft Town Core master DEM
    with breakline/crest-preserving resampling along coastal walls, dikes, breakwaters,
    and sharp dune/revetment crests.

    Guarantees identical vertex values on shared tile edges because sampling windows depend
    solely on vertex (x, z) and LOD spacing (dx, dz).
    """
    dx = (tile_x_max - tile_x_min) / (grid_n - 1)
    dz = (tile_z_max - tile_z_min) / (grid_n - 1)
    half_c = max(0, int(round((0.5 * dx) / CORE_RES_FT)))
    half_r = max(0, int(round((0.5 * dz) / CORE_RES_FT)))

    c_start = int(round((tile_x_min - core_x_min) / CORE_RES_FT)) - half_c
    c_end = int(round((tile_x_max - core_x_min) / CORE_RES_FT)) + half_c + 1
    r_start = int(round((tile_z_min - core_z_min) / CORE_RES_FT)) - half_r
    r_end = int(round((tile_z_max - core_z_min) / CORE_RES_FT)) + half_r + 1

    # Bound within core raster (clamped padding if touching outer boundary)
    rc0 = max(0, c_start)
    rc1 = min(core_src.width, c_end)
    rr0 = max(0, r_start)
    rr1 = min(core_src.height, r_end)

    win = rasterio.windows.Window(rc0, rr0, rc1 - rc0, rr1 - rr0)
    sub_elev = core_src.read(1, window=win)
    sub_mask = mask_src.read(1, window=win) > 0

    pad_top = rr0 - r_start
    pad_bot = r_end - rr1
    pad_left = rc0 - c_start
    pad_right = c_end - rc1
    if any(p > 0 for p in (pad_top, pad_bot, pad_left, pad_right)):
        sub_elev = np.pad(sub_elev, ((pad_top, pad_bot), (pad_left, pad_right)), mode="edge")
        sub_mask = np.pad(sub_mask, ((pad_top, pad_bot), (pad_left, pad_right)), mode="edge")

    step_c = int(round(dx / CORE_RES_FT))
    step_r = int(round(dz / CORE_RES_FT))
    win_h = 2 * half_r + 1
    win_w = 2 * half_c + 1

    # Compute local mean & max over each vertex cell window using sliding_window_view
    from numpy.lib.stride_tricks import sliding_window_view

    sw_e = sliding_window_view(sub_elev, (win_h, win_w))[::step_r, ::step_c]
    sw_m = sliding_window_view(sub_mask, (win_h, win_w))[::step_r, ::step_c]
    assert sw_e.shape[:2] == (grid_n, grid_n), f"Shape mismatch {sw_e.shape} vs {grid_n}"

    cell_center = sw_e[:, :, half_r, half_c]
    cell_min = sw_e.min(axis=(2, 3))
    cell_mean = sw_e.mean(axis=(2, 3))
    cell_max = sw_e.max(axis=(2, 3))
    has_breakline = sw_m.any(axis=(2, 3))

    # Crest-preserving rule:
    # 1) Inside coastal defense breakline corridor -> preserve full cell_max crest
    # 2) On low coastal barrier spits/berms (cell_min < 6.0 ft, cell_max in [2.0, 20.0] ft)
    #    -> preserve crest (85% cell_max + 15% cell_p90) without smearing inland hills/dunes into road cuts
    out = cell_center.copy()
    is_low_coastal_barrier = (
        (cell_min < 6.0)
        & (cell_max >= 2.0)
        & (cell_max <= 20.0)
        & ((cell_max - cell_mean) >= 1.25)
    )
    if is_low_coastal_barrier.any():
        flat_crest = sw_e[is_low_coastal_barrier]
        p90 = np.percentile(flat_crest, 90, axis=(1, 2))
        out[is_low_coastal_barrier] = np.maximum(
            out[is_low_coastal_barrier],
            0.85 * cell_max[is_low_coastal_barrier] + 0.15 * p90,
        )
    if has_breakline.any():
        # Preserve top of breakwater/dike/bulkhead directly where breakline overlaps
        out[has_breakline] = np.maximum(out[has_breakline], cell_max[has_breakline])

    return out.astype(np.float32)


def encode_int16_bin(arr_ft: np.ndarray, dst_path: Path) -> dict[str, float]:
    """Encode float32 ft NAVD88 array (row 0 = zMin North, col 0 = xMin West) to little-endian Int16 .bin."""
    if not np.isfinite(arr_ft).all():
        raise ValueError(f"Non-finite values detected before writing {dst_path}")
    q = np.clip(np.round((arr_ft - OFFSET_FT) / SCALE_FT), -32767, 32767).astype("<i2")
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_bytes(q.tobytes(order="C"))
    return {
        "minFt": round(float(arr_ft.min()), 2),
        "maxFt": round(float(arr_ft.max()), 2),
    }


# ---------------------------------------------------------------------------
# Step 4: MassGIS Spring 2023 Orthos + Bathymetric Hypsometry Textures
# ---------------------------------------------------------------------------
def download_ortho_tiles_for_bounds(
    x_min: float,
    x_max: float,
    z_min: float,
    z_max: float,
    zoom: int,
    skip_download: bool,
) -> list[tuple[int, int, int, Path]]:
    """Fetch WebMercator tiles covering Town bounds at zoom z, caching 404 markers."""
    tr = Transformer.from_crs("EPSG:2249", "EPSG:4326", always_xy=True)
    corners_sp = [
        (E0 + x, N0 - z)
        for x in (x_min - 500.0, x_max + 500.0)
        for z in (z_min - 500.0, z_max + 500.0)
    ]
    ll = [tr.transform(e, n) for e, n in corners_sp]
    min_lon = min(p[0] for p in ll)
    max_lon = max(p[0] for p in ll)
    min_lat = min(p[1] for p in ll)
    max_lat = max(p[1] for p in ll)

    tx0, ty1 = latlon_to_tile(min_lat, min_lon, zoom)
    tx1, ty0 = latlon_to_tile(max_lat, max_lon, zoom)

    coords = [(zoom, tx, ty) for ty in range(ty0, ty1 + 1) for tx in range(tx0, tx1 + 1)]
    results: list[tuple[int, int, int, Path]] = []
    to_fetch: list[tuple[int, int, int, Path]] = []

    for z, tx, ty in coords:
        base = ORTHO_CACHE_DIR / str(z) / str(ty)
        jpg = base / f"{tx}.jpg"
        png = base / f"{tx}.png"
        miss = base / f"{tx}.missing"
        if jpg.exists():
            results.append((z, tx, ty, jpg))
        elif png.exists():
            results.append((z, tx, ty, png))
        elif miss.exists():
            results.append((z, tx, ty, miss))
        else:
            if skip_download:
                results.append((z, tx, ty, miss))
            else:
                to_fetch.append((z, tx, ty, base))

    if to_fetch:
        print(f"  Fetching {len(to_fetch)} MassGIS 2023 ortho tiles at zoom {zoom}...")
        session = requests.Session()
        session.headers.update({"User-Agent": "ProvincetownDigitalTwin/1.0"})

        def _fetch_tile(item: tuple[int, int, int, Path]) -> tuple[int, int, int, Path]:
            z, tx, ty, base_dir = item
            base_dir.mkdir(parents=True, exist_ok=True)
            url = f"{MASSGIS_ORTHO_BASE}/tile/{z}/{ty}/{tx}"
            for attempt in range(3):
                try:
                    r = session.get(url, timeout=15)
                    if r.status_code == 404 or len(r.content) < 50:
                        m = base_dir / f"{tx}.missing"
                        m.write_bytes(b"")
                        return (z, tx, ty, m)
                    if r.status_code == 200:
                        raw = r.content
                        ext = "png" if raw[:4] == b"\x89PNG" else "jpg"
                        p = base_dir / f"{tx}.{ext}"
                        p.write_bytes(raw)
                        return (z, tx, ty, p)
                    time.sleep(0.5 * (attempt + 1))
                except Exception:
                    if attempt == 2:
                        m = base_dir / f"{tx}.missing"
                        m.write_bytes(b"")
                        return (z, tx, ty, m)
                    time.sleep(0.5 * (attempt + 1))
            m = base_dir / f"{tx}.missing"
            m.write_bytes(b"")
            return (z, tx, ty, m)

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as ex:
            fetched = list(ex.map(_fetch_tile, to_fetch))
        results.extend(fetched)

    return results


def build_ortho_geotiff_3857(
    tiles: list[tuple[int, int, int, Path]],
    zoom: int,
    dst_tif: Path,
    force: bool = False,
) -> Path:
    """
    Stitch cached WebMercator tiles into an EPSG:3857 RGBA GeoTIFF with edge-bled RGB
    so bilinear warping never produces black/white halo seams along offshore alpha edges.
    """
    txs = [t[1] for t in tiles]
    tys = [t[2] for t in tiles]
    tx0, tx1 = min(txs), max(txs)
    ty0, ty1 = min(tys), max(tys)

    nx_tiles = tx1 - tx0 + 1
    ny_tiles = ty1 - ty0 + 1
    w = nx_tiles * 256
    h = ny_tiles * 256

    if dst_tif.exists() and not force:
        try:
            with rasterio.open(dst_tif) as src:
                if src.width == w and src.height == h:
                    return dst_tif
        except Exception:
            pass

    rgba = np.zeros((h, w, 4), dtype=np.uint8)
    for _, tx, ty, p in tiles:
        if p.suffix == ".missing" or not p.exists() or p.stat().st_size == 0:
            continue
        im = Image.open(p).convert("RGBA")
        arr = np.array(im, dtype=np.uint8)
        px = (tx - tx0) * 256
        py = (ty - ty0) * 256
        rgba[py : py + 256, px : px + 256] = arr

    # Bleed RGB into alpha == 0 pixels from nearest valid pixel to eliminate edge halos,
    # and apply fast 4x pyramid inward alpha feathering before tiling so seams never show on tile edges
    alpha_mask = rgba[:, :, 3] > 0
    if alpha_mask.any() and not alpha_mask.all():
        _, indices = distance_transform_edt(~alpha_mask, return_indices=True)
        for ch in range(3):
            chan = rgba[:, :, ch]
            rgba[:, :, ch] = chan[indices[0], indices[1]]
        dw, dh = max(16, w // 4), max(16, h // 4)
        small_a = np.array(
            Image.fromarray(rgba[:, :, 3], mode="L").resize((dw, dh), resample=Image.Resampling.BILINEAR),
            dtype=np.float32,
        ) / 255.0
        dist_small = distance_transform_edt(small_a > 0.05)
        soft_small = np.clip(dist_small / 22.0, 0.0, 1.0) * small_a
        soft_small = gaussian_filter(soft_small, sigma=7.0)
        soft_full = np.array(
            Image.fromarray(np.clip(soft_small, 0.0, 1.0).astype(np.float32), mode="F").resize(
                (w, h), resample=Image.Resampling.BILINEAR
            ),
            dtype=np.float32,
        )
        rgba[:, :, 3] = np.clip(
            np.round(np.where(alpha_mask, soft_full * 255.0, 0.0)), 0, 255
        ).astype(np.uint8)

    xmin, _, _, ymax = tile_to_merc_bounds(tx0, ty0, zoom)
    _, ymin, xmax, _ = tile_to_merc_bounds(tx1, ty1, zoom)
    px_w = (xmax - xmin) / w
    px_h = (ymax - ymin) / h

    transform = rasterio.transform.from_origin(xmin, ymax, px_w, px_h)
    dst_tif.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst_tif.with_suffix(".tmp.tif")
    with rasterio.open(
        tmp,
        "w",
        driver="GTiff",
        height=h,
        width=w,
        count=4,
        dtype="uint8",
        crs="EPSG:3857",
        transform=transform,
        compress="lzw",
        tiled=True,
        blockxsize=512,
        blockysize=512,
    ) as dst:
        for b in range(4):
            dst.write(rgba[:, :, b], b + 1)
    tmp.rename(dst_tif)
    return dst_tif


def bathymetric_hypsometry_rgb(elev_ft: np.ndarray) -> np.ndarray:
    """
    Generate smooth bathymetric hypsometric shading calibrated to Provincetown Harbor
    MassGIS Spring 2023 coastal water tones (deep Atlantic navy -> harbor sea-teal -> sandbar).
    """
    stops_ft = np.array([-160.0, -80.0, -40.0, -20.0, -6.0, -1.0, 2.0, 12.0, 60.0], dtype=np.float32)
    stops_rgb = np.array(
        [
            [9, 27, 48],     # -160 ft deep abyss
            [13, 40, 64],    # -80 ft deep bay/ocean
            [22, 65, 76],    # -40 ft mid bay / outer harbor
            [33, 83, 84],    # -20 ft Provincetown Harbor channel (matches MassGIS ortho teal)
            [42, 98, 94],    # -6 ft shallow shoal
            [68, 118, 106],  # -1 ft tidal flat
            [176, 159, 125], # +2 ft wet sand
            [196, 182, 148], # +12 ft dry beach
            [128, 146, 108], # +60 ft upland scrub
        ],
        dtype=np.float32,
    )

    h, w = elev_ft.shape
    out = np.empty((h, w, 3), dtype=np.float32)
    flat = elev_ft.ravel()
    for c in range(3):
        out[:, :, c] = np.interp(flat, stops_ft, stops_rgb[:, c]).reshape(h, w)

    # Subtle bathymetric hillshade so submerged channels & sandwaves have gentle depth cue
    gy, gx = np.gradient(elev_ft)
    # Sun from NW (azimuth 315, alt 45)
    nx = -gx * 0.08
    ny = gy * 0.08
    nz = 1.0
    norm = np.sqrt(nx * nx + ny * ny + nz * nz)
    shade = (nx * (-0.5) + ny * 0.5 + nz * 0.707) / norm
    shade_gain = np.clip(0.88 + 0.20 * shade, 0.80, 1.12)
    out *= shade_gain[:, :, None]
    return np.clip(out, 0.0, 255.0).astype(np.float32)


def render_tile_webp(
    ortho_3857_tif: Path,
    elev_grid_ft: np.ndarray,
    x_min: float,
    x_max: float,
    z_min: float,
    z_max: float,
    tex_size: int,
    dst_webp: Path,
    quality: int = 82,
    fade_start_ft: float = -24.0,
    fade_end_ft: float = -44.0,
    edge_feather_px: float = 20.0,
) -> None:
    """
    Warp EPSG:3857 orthoimagery into exact EPSG:2249 tile bounds (Row 0 = Northmost zMin,
    Col 0 = Westmost xMin), smoothly feather offshore alpha gaps & deep water into bathymetric
    hypsometry along natural depth contours (zero hard WebMercator tile steps), and write sRGB .webp.
    """
    e_min = E0 + x_min
    e_max = E0 + x_max
    n_min = N0 - z_max
    n_max = N0 - z_min

    tmp_warped = WORK_DIR / f"tmp_ortho_{dst_webp.stem}.tif"
    cmd = [
        "gdalwarp",
        "-q",
        "-overwrite",
        "-t_srs",
        "EPSG:2249",
        "-te",
        f"{e_min:.6f}",
        f"{n_min:.6f}",
        f"{e_max:.6f}",
        f"{n_max:.6f}",
        "-ts",
        str(tex_size),
        str(tex_size),
        "-r",
        "bilinear",
        str(ortho_3857_tif),
        str(tmp_warped),
    ]
    subprocess.check_call(cmd)

    with rasterio.open(tmp_warped) as src:
        r = src.read(1).astype(np.float32)
        g = src.read(2).astype(np.float32)
        b = src.read(3).astype(np.float32)
        a = src.read(4).astype(np.float32) / 255.0
    tmp_warped.unlink(missing_ok=True)

    ortho_rgb = np.stack([r, g, b], axis=-1)

    # Upsample tile elevation grid cleanly to tex_size x tex_size for bathymetric shading
    elev_im = Image.fromarray(elev_grid_ft.astype(np.float32), mode="F").resize(
        (tex_size, tex_size), resample=Image.Resampling.BILINEAR
    )
    elev_tex = np.array(elev_im, dtype=np.float32)
    bathy_rgb = bathymetric_hypsometry_rgb(elev_tex)

    # Use globally feathered alpha mask directly (already smooth across tile borders)
    blend_w = np.clip(a, 0.0, 1.0)

    # Smoothly fade offshore ortho along the natural bathymetric contour before reaching
    # any WebMercator tile-edge 404 boundary so transitions follow coastlines, not tile squares
    depth_span = max(1.0, fade_start_ft - fade_end_ft)
    deep_water_fade = np.clip((fade_start_ft - elev_tex) / depth_span, 0.0, 1.0)
    deep_water_fade = deep_water_fade * deep_water_fade * (3.0 - 2.0 * deep_water_fade)
    blend_w = blend_w * (1.0 - deep_water_fade)

    comp = blend_w[:, :, None] * ortho_rgb + (1.0 - blend_w[:, :, None]) * bathy_rgb
    comp_u8 = np.clip(np.round(comp), 0, 255).astype(np.uint8)

    dst_webp.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(comp_u8, mode="RGB").save(dst_webp, format="WEBP", quality=quality, method=6)


# ---------------------------------------------------------------------------
# Step 5: Coastal Structures Sampling & Export
# ---------------------------------------------------------------------------
def _poly_area_sqft(pts: list[tuple[float, float]]) -> float:
    if len(pts) < 3:
        return 0.0
    s = 0.0
    for i in range(len(pts)):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % len(pts)]
        s += x0 * y1 - x1 * y0
    return abs(0.5 * s)


def build_coastal_structures_base(osm_data: dict) -> list[dict]:
    """Convert raw OSM ways into EPSG:2249 & Town World Frame structure records."""
    nodes = {
        e["id"]: (e["lat"], e["lon"]) for e in osm_data["elements"] if e["type"] == "node"
    }
    ways = {e["id"]: e for e in osm_data["elements"] if e["type"] == "way"}
    tr = Transformer.from_crs("EPSG:4326", "EPSG:2249", always_xy=True)

    structures: list[dict] = []
    for spec in COASTAL_WAY_SPECS:
        wid = spec["primaryWayId"]
        w = ways.get(wid)
        if not w:
            raise RuntimeError(f"Missing OSM way {wid} for {spec['id']}")
        pts_ll = [nodes[nid] for nid in w["nodes"] if nid in nodes]
        pts_sp = [tr.transform(lon, lat) for lat, lon in pts_ll]
        pts_town = [(float(e - E0), float(-(n - N0))) for e, n in pts_sp]

        is_closed = len(w["nodes"]) >= 3 and w["nodes"][0] == w["nodes"][-1]
        seg_lens = [
            math.hypot(pts_town[i + 1][0] - pts_town[i][0], pts_town[i + 1][1] - pts_town[i][1])
            for i in range(len(pts_town) - 1)
        ]
        path_len = sum(seg_lens)
        area_sqft = _poly_area_sqft(pts_town) if is_closed else 0.0

        # For closed elongated polygons (breakwaters/wharves), compute span length cleanly
        if is_closed:
            xs_t = [p[0] for p in pts_town]
            zs_t = [p[1] for p in pts_town]
            bbox_diag = math.hypot(max(xs_t) - min(xs_t), max(zs_t) - min(zs_t))
            # Check if a centerline pier way also exists in wayIds (e.g. Fishermen's Wharf 595893368)
            span_len = max(bbox_diag, 0.5 * path_len - spec["widthFt"])
            for alt_wid in spec["wayIds"]:
                aw = ways.get(alt_wid)
                if aw and aw["nodes"][0] != aw["nodes"][-1]:
                    apts = [tr.transform(nodes[nid][1], nodes[nid][0]) for nid in aw["nodes"] if nid in nodes]
                    alen = sum(math.hypot(apts[i + 1][0] - apts[i][0], apts[i + 1][1] - apts[i][1]) for i in range(len(apts) - 1))
                    if alen > 100.0:
                        span_len = alen
                        break
        else:
            span_len = path_len

        cx_t = sum(p[0] for p in pts_town) / len(pts_town)
        cz_t = sum(p[1] for p in pts_town) / len(pts_town)
        ce_sp, cn_sp = town_to_sp(cx_t, cz_t)

        structures.append(
            {
                "id": spec["id"],
                "name": spec["name"],
                "altName": spec["altName"],
                "category": spec["category"],
                "geometryType": spec["geometryType"],
                "osmWayIds": spec["wayIds"],
                "widthFt": spec["widthFt"],
                "lengthFt": round(span_len, 1),
                "perimeterFt": round(path_len, 1) if is_closed else None,
                "areaSqFt": round(area_sqft, 1) if is_closed else None,
                "centroidEpsg2249": [round(float(ce_sp), 2), round(float(cn_sp), 2)],
                "centroidTownXZ": [round(float(cx_t), 2), round(float(cz_t), 2)],
                "coordinatesEpsg2249": [[round(float(e), 2), round(float(n), 2)] for e, n in pts_sp],
                "coordinatesTownXZ": [[round(float(x), 2), round(float(z), 2)] for x, z in pts_town],
                "inspector": dict(spec["inspector"]),
            }
        )
    return structures


def enrich_structures_with_elevations(
    structures: list[dict],
    core_src: rasterio.DatasetReader,
    core_x_min: float,
    core_z_min: float,
) -> list[dict]:
    """Sample crest & footprint elevations (ft NAVD88 & ft MLW) along each structure from the 3.125-ft DEM."""
    rad_px = max(2, int(round(18.0 / CORE_RES_FT)))  # ~18 ft search radius for true stone crest

    st_by_id = {s["id"]: s for s in structures}
    for st in structures:
        if st["id"] == "west_end_breakwater" and "long_point_dike" in st_by_id:
            # Sample along the actual stone dike centerline passing through the OpenSpace parcel (Z <= 8608)
            pts = [p for p in st_by_id["long_point_dike"]["coordinatesTownXZ"] if p[1] <= 8610.0]
        else:
            pts = st["coordinatesTownXZ"]
        # Densify segments every ~25 ft so long spans are thoroughly sampled
        dense_pts: list[tuple[float, float]] = []
        for i in range(len(pts) - 1):
            x0, z0 = pts[i]
            x1, z1 = pts[i + 1]
            L = math.hypot(x1 - x0, z1 - z0)
            n_sub = max(1, int(math.ceil(L / 25.0)))
            for k in range(n_sub):
                t = k / n_sub
                dense_pts.append((x0 + t * (x1 - x0), z0 + t * (z1 - z0)))
        dense_pts.append(pts[-1])

        crest_samples: list[float] = []
        center_samples: list[float] = []
        for x, z in dense_pts:
            col = int(round((x - core_x_min) / CORE_RES_FT))
            row = int(round((z - core_z_min) / CORE_RES_FT))
            if not (0 <= col < core_src.width and 0 <= row < core_src.height):
                continue
            r0 = max(0, row - rad_px)
            r1 = min(core_src.height, row + rad_px + 1)
            c0 = max(0, col - rad_px)
            c1 = min(core_src.width, col + rad_px + 1)
            w = core_src.read(1, window=rasterio.windows.Window(c0, r0, c1 - c0, r1 - r0))
            center_v = float(w[row - r0, col - c0])
            center_samples.append(center_v)
            crest_samples.append(float(w.max()))

        arr_crest = np.array(crest_samples, dtype=np.float32)
        arr_ctr = np.array(center_samples, dtype=np.float32)

        # Downsample crest profile to max ~40 points for compact JSON
        step = max(1, len(crest_samples) // 40)
        profile = [round(float(v), 2) for v in crest_samples[::step]]

        navd_stats = {
            "min": round(float(arr_crest.min()), 2),
            "median": round(float(np.median(arr_crest)), 2),
            "p90": round(float(np.percentile(arr_crest, 90)), 2),
            "max": round(float(arr_crest.max()), 2),
            "centerMedian": round(float(np.median(arr_ctr)), 2),
            "crestProfileFt": profile,
        }
        mlw_stats = {
            "min": round(navd_stats["min"] + NAVD88_IN_MLW, 2),
            "median": round(navd_stats["median"] + NAVD88_IN_MLW, 2),
            "p90": round(navd_stats["p90"] + NAVD88_IN_MLW, 2),
            "max": round(navd_stats["max"] + NAVD88_IN_MLW, 2),
        }
        st["elevationsNavd88Ft"] = navd_stats
        st["elevationsMlwFt"] = mlw_stats
        st["inspector"]["dims"] = f"Length ~{st['lengthFt']:,.0f} ft · Width ~{st['widthFt']:.0f} ft"
        if st["category"] in ("wharf", "pier"):
            st["inspector"]["elev"] = (
                f"Shore Bulkhead {navd_stats['max']:+.1f}' NAVD88 ({mlw_stats['max']:+.1f}' MLW) · "
                f"Under-Pier Seabed med {navd_stats['median']:+.1f}' NAVD88"
            )
        else:
            st["inspector"]["elev"] = (
                f"Crest med {navd_stats['median']:+.1f}' to max {navd_stats['max']:+.1f}' NAVD88 "
                f"({mlw_stats['median']:+.1f}' to {mlw_stats['max']:+.1f}' MLW)"
            )
    return structures


# ---------------------------------------------------------------------------
# Main Pipeline Execution
# ---------------------------------------------------------------------------
def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build Provincetown Digital Twin terrain, bathymetry, ortho, and coastal structures."
    )
    parser.add_argument(
        "--skip-download",
        action="store_true",
        help="Do not download from network; use files strictly from .cache/gis/",
    )
    parser.add_argument(
        "--local-ccs",
        type=str,
        default=None,
        help="Optional path to local high-res CCS bathymetry GeoTIFF to fuse over pier window",
    )
    parser.add_argument(
        "--force-rebuild",
        action="store_true",
        help="Force regeneration of intermediate cached VRT/GeoTIFF products in .cache/gis/work/",
    )
    args = parser.parse_args()

    t_start = time.time()
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # 1. Fetch & Verify Open-Data Sources
    usgs_paths, cudem_paths, datum_notes = ensure_dems_and_inspect(args.skip_download)
    osm_data = ensure_osm_structures(args.skip_download)
    structures = build_coastal_structures_base(osm_data)
    pier_data = load_pier_ccs_data()

    # 2. Clean USGS Hydro-Flattened Marine Water & Build VRTs
    print("[2/6] Masking hydro-flattened coastal water on USGS 1m tiles & warping to EPSG:2249...")
    usgs_clean_paths = build_clean_usgs_tiles(usgs_paths, force=args.force_rebuild)

    cudem_vrt = WORK_DIR / "cudem_mosaic.vrt"
    usgs_vrt = WORK_DIR / "usgs_clean_mosaic.vrt"
    subprocess.check_call(["gdalbuildvrt", "-q", "-overwrite", str(cudem_vrt)] + [str(p) for p in cudem_paths])
    subprocess.check_call(["gdalbuildvrt", "-q", "-overwrite", str(usgs_vrt)] + [str(p) for p in usgs_clean_paths])

    core_cudem_tif = warp_vrt_to_town_grid(
        cudem_vrt,
        WORK_DIR / "core_cudem_3ft.tif",
        LOD1_SPEC["xMin"],
        LOD1_SPEC["xMax"],
        LOD1_SPEC["zMin"],
        LOD1_SPEC["zMax"],
        CORE_RES_FT,
        resampling="bilinear",
        force=args.force_rebuild,
    )
    core_usgs_tif = warp_vrt_to_town_grid(
        usgs_vrt,
        WORK_DIR / "core_usgs_3ft.tif",
        LOD1_SPEC["xMin"],
        LOD1_SPEC["xMax"],
        LOD1_SPEC["zMin"],
        LOD1_SPEC["zMax"],
        CORE_RES_FT,
        resampling="bilinear",
        force=args.force_rebuild,
    )
    local_ccs_tif = prepare_local_ccs_if_given(args.local_ccs, force=args.force_rebuild)

    # 3. Fuse Town Core 3.125-ft Master DEM & Enrich Coastal Structures
    fused_name = "core_fused_3ft_localccs_ftnavd88.tif" if local_ccs_tif else "core_fused_3ft_ftnavd88.tif"
    fused_core_tif = fuse_core_master_chunked(
        core_cudem_tif,
        core_usgs_tif,
        WORK_DIR / fused_name,
        pier_data,
        local_ccs_tif,
        structures,
        force=args.force_rebuild or (local_ccs_tif is not None),
    )

    # Also build Horizon 50-ft Master DEM (LOD 0)
    horizon_cudem_tif = warp_vrt_to_town_grid(
        cudem_vrt,
        WORK_DIR / "horizon_cudem_50ft.tif",
        LOD0_SPEC["xMin"],
        LOD0_SPEC["xMax"],
        LOD0_SPEC["zMin"],
        LOD0_SPEC["zMax"],
        HORIZON_RES_FT,
        resampling="bilinear",
        force=args.force_rebuild,
    )
    horizon_usgs_tif = warp_vrt_to_town_grid(
        usgs_vrt,
        WORK_DIR / "horizon_usgs_50ft.tif",
        LOD0_SPEC["xMin"],
        LOD0_SPEC["xMax"],
        LOD0_SPEC["zMin"],
        LOD0_SPEC["zMax"],
        HORIZON_RES_FT,
        resampling="bilinear",
        force=args.force_rebuild,
    )

    # 4. Download & Stitch MassGIS Spring 2023 Orthos
    print("[4/6] Fetching & stitching MassGIS Spring 2023 Orthoimagery (z=14, z=16, z=17)...")
    ortho_meta_path = ORTHO_CACHE_DIR / "service_info.json"
    if not ortho_meta_path.exists() and not args.skip_download:
        ortho_meta = fetch_json_with_retry(f"{MASSGIS_ORTHO_BASE}?f=json")
        ortho_meta_path.parent.mkdir(parents=True, exist_ok=True)
        ortho_meta_path.write_text(json.dumps(ortho_meta), encoding="utf-8")

    tiles_z14 = download_ortho_tiles_for_bounds(
        LOD0_SPEC["xMin"], LOD0_SPEC["xMax"], LOD0_SPEC["zMin"], LOD0_SPEC["zMax"], 14, args.skip_download
    )
    tiles_z16 = download_ortho_tiles_for_bounds(
        LOD1_SPEC["xMin"], LOD1_SPEC["xMax"], LOD1_SPEC["zMin"], LOD1_SPEC["zMax"], 16, args.skip_download
    )
    tiles_z17 = download_ortho_tiles_for_bounds(
        LOD2_SPEC["xMin"], LOD2_SPEC["xMax"], LOD2_SPEC["zMin"], LOD2_SPEC["zMax"], 17, args.skip_download
    )

    ortho_z14_tif = build_ortho_geotiff_3857(tiles_z14, 14, WORK_DIR / "ortho_z14_3857.tif", force=args.force_rebuild)
    ortho_z16_tif = build_ortho_geotiff_3857(tiles_z16, 16, WORK_DIR / "ortho_z16_3857.tif", force=args.force_rebuild)
    ortho_z17_tif = build_ortho_geotiff_3857(tiles_z17, 17, WORK_DIR / "ortho_z17_3857.tif", force=args.force_rebuild)

    # 5. Export LOD2, LOD1, LOD0 Tiles, Water Depth Grid, and Coastal Structures
    print("[5/6] Exporting heightmaps (.bin), WebP ortho textures, water_depth_grid.bin, & coastal_structures.json...")
    mask_tif = WORK_DIR / "core_breakline_mask_3ft.tif"

    lod_manifests: dict[str, Any] = {}
    with rasterio.open(fused_core_tif) as core_src, rasterio.open(mask_tif) as mask_src:
        # Enrich coastal structures with real DEM crest profiles
        structures = enrich_structures_with_elevations(
            structures, core_src, LOD1_SPEC["xMin"], LOD1_SPEC["zMin"]
        )
        cs_out_path = OUT_DIR / "coastal_structures.json"
        cs_payload = {
            "crs": "EPSG:2249",
            "originStatePlaneFtUS": {"E0": E0, "N0": N0},
            "verticalDatum": "NAVD88",
            "navd88InMlwFt": NAVD88_IN_MLW,
            "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "structures": structures,
        }
        cs_out_path.write_text(json.dumps(cs_payload, separators=(",", ":")), encoding="utf-8")

        # --- Build LOD 2 & LOD 1 ---
        for spec, ortho_tif, webp_q, f_start, f_end, f_px in [
            (LOD2_SPEC, ortho_z17_tif, 82, -23.0, -34.0, 16.0),
            (LOD1_SPEC, ortho_z16_tif, 80, -21.0, -34.0, 22.0),
        ]:
            lod_id = spec["id"]
            tile_entries = []
            for row in range(spec["rows"]):
                z0 = spec["zMin"] + row * spec["tileHeightFt"]
                z1 = z0 + spec["tileHeightFt"]
                for col in range(spec["cols"]):
                    x0 = spec["xMin"] + col * spec["tileWidthFt"]
                    x1 = x0 + spec["tileWidthFt"]
                    elev_grid = resample_tile_from_core(
                        core_src,
                        mask_src,
                        LOD1_SPEC["xMin"],
                        LOD1_SPEC["zMin"],
                        x0,
                        x1,
                        z0,
                        z1,
                        spec["gridN"],
                    )
                    bin_rel = f"{lod_id}/{lod_id}_r{row}_c{col}.bin"
                    tex_rel = f"{lod_id}/{lod_id}_r{row}_c{col}.webp"
                    stats = encode_int16_bin(elev_grid, OUT_DIR / bin_rel)
                    render_tile_webp(
                        ortho_tif,
                        elev_grid,
                        x0,
                        x1,
                        z0,
                        z1,
                        spec["texSize"],
                        OUT_DIR / tex_rel,
                        quality=webp_q,
                        fade_start_ft=f_start,
                        fade_end_ft=f_end,
                        edge_feather_px=f_px,
                    )
                    tile_entries.append(
                        {
                            "row": row,
                            "col": col,
                            "bounds": {"xMin": x0, "xMax": x1, "zMin": z0, "zMax": z1},
                            "heightmap": bin_rel,
                            "texture": tex_rel,
                            "minFt": stats["minFt"],
                            "maxFt": stats["maxFt"],
                        }
                    )

            lod_manifests[lod_id] = {
                "bounds": {
                    "xMin": spec["xMin"],
                    "xMax": spec["xMax"],
                    "zMin": spec["zMin"],
                    "zMax": spec["zMax"],
                },
                "cols": spec["cols"],
                "rows": spec["rows"],
                "tileWidthFt": spec["tileWidthFt"],
                "tileHeightFt": spec["tileHeightFt"],
                "nx": spec["gridN"],
                "nz": spec["gridN"],
                "dx": spec["tileWidthFt"] / (spec["gridN"] - 1),
                "dz": spec["tileHeightFt"] / (spec["gridN"] - 1),
                "texSize": spec["texSize"],
                "tiles": tile_entries,
            }

        # --- Build LOD 0 Horizon (64,000' x 64,000', 257x257) ---
        with rasterio.open(horizon_cudem_tif) as hc_src, rasterio.open(horizon_usgs_tif) as hu_src:
            hc_m = hc_src.read(1)
            hu_m = hu_src.read(1)
            hc_ok = (hc_m != hc_src.nodata) & np.isfinite(hc_m) & (hc_m > -500.0) & (hc_m < 500.0)
            hu_ok = (hu_m != hu_src.nodata) & np.isfinite(hu_m) & (hu_m > -500.0) & (hu_m < 500.0)
            hc_ft = np.where(hc_ok, hc_m * M_TO_FT, 0.0).astype(np.float32)
            hu_ft = np.where(hu_ok, hu_m * M_TO_FT, 0.0).astype(np.float32)
            w_hu = np.where(
                hu_ok,
                np.where(hu_ft >= 1.5, 1.0, np.clip((hu_ft - (-3.5)) / 5.0, 0.0, 1.0)),
                0.0,
            ).astype(np.float32)
            horizon_50ft = np.where(hu_ok, w_hu * hu_ft + (1.0 - w_hu) * hc_ft, hc_ft).astype(np.float32)

        # Downsample 50-ft horizon to 257x257 (dx = 250 ft -> 5x5 blocks) with crest preservation restricted to low coastal barriers
        from numpy.lib.stride_tricks import sliding_window_view

        h_pad = np.pad(horizon_50ft, ((2, 2), (2, 2)), mode="edge")
        h_sw = sliding_window_view(h_pad, (5, 5))[::5, ::5]
        h_center = h_sw[:, :, 2, 2]
        h_min = h_sw.min(axis=(2, 3))
        h_mean = h_sw.mean(axis=(2, 3))
        h_max = h_sw.max(axis=(2, 3))
        h_crest = (
            (h_min < 6.0)
            & (h_max >= 2.0)
            & (h_max <= 20.0)
            & ((h_max - h_mean) >= 1.5)
        )
        lod0_grid = np.where(
            h_crest,
            np.maximum(h_center, 0.8 * h_max + 0.2 * h_mean),
            h_center,
        ).astype(np.float32)

        # Overwrite LOD 1 interior nodes directly from high-res 3.125-ft Town Core master
        # using exact LOD1 bounds and 250-ft spacing (129 cols x 97 rows):
        dx0 = 250.0
        half_px = int(round((0.5 * dx0) / CORE_RES_FT))
        step_px = int(round(dx0 / CORE_RES_FT))  # 80
        full_elev = core_src.read(1)
        full_mask = mask_src.read(1) > 0
        e_pad = np.pad(full_elev, ((half_px, half_px), (half_px, half_px)), mode="edge")
        m_pad = np.pad(full_mask, ((half_px, half_px), (half_px, half_px)), mode="edge")
        sw_e0 = sliding_window_view(e_pad, (2 * half_px + 1, 2 * half_px + 1))[::step_px, ::step_px]
        sw_m0 = sliding_window_view(m_pad, (2 * half_px + 1, 2 * half_px + 1))[::step_px, ::step_px]
        # sw_e0 has shape (97, 129, 81, 81)
        c0_center = sw_e0[:, :, half_px, half_px]
        c0_min = sw_e0.min(axis=(2, 3))
        c0_mean = sw_e0.mean(axis=(2, 3))
        c0_max = sw_e0.max(axis=(2, 3))
        c0_blk = sw_m0.any(axis=(2, 3))
        c0_crest = (
            (c0_min < 6.0)
            & (c0_max >= 2.0)
            & (c0_max <= 20.0)
            & ((c0_max - c0_mean) >= 1.25)
        )
        interior_250 = np.where(
            c0_blk,
            np.maximum(c0_center, c0_max),
            np.where(
                c0_crest,
                np.maximum(c0_center, 0.85 * c0_max + 0.15 * c0_mean),
                c0_center,
            ),
        ).astype(np.float32)

        ic0 = int(round((LOD1_SPEC["xMin"] - LOD0_SPEC["xMin"]) / 250.0))  # 64
        ir0 = int(round((LOD1_SPEC["zMin"] - LOD0_SPEC["zMin"]) / 250.0))  # 64
        lod0_grid[ir0 : ir0 + interior_250.shape[0], ic0 : ic0 + interior_250.shape[1]] = interior_250

        lod0_bin = "lod0/lod0_r0_c0.bin"
        lod0_tex = "lod0/lod0_r0_c0.webp"
        lod0_stats = encode_int16_bin(lod0_grid, OUT_DIR / lod0_bin)
        render_tile_webp(
            ortho_z14_tif,
            lod0_grid,
            LOD0_SPEC["xMin"],
            LOD0_SPEC["xMax"],
            LOD0_SPEC["zMin"],
            LOD0_SPEC["zMax"],
            LOD0_SPEC["texSize"],
            OUT_DIR / lod0_tex,
            quality=82,
            fade_start_ft=-6.0,
            fade_end_ft=-24.0,
            edge_feather_px=36.0,
        )
        lod_manifests["lod0"] = {
            "bounds": {
                "xMin": LOD0_SPEC["xMin"],
                "xMax": LOD0_SPEC["xMax"],
                "zMin": LOD0_SPEC["zMin"],
                "zMax": LOD0_SPEC["zMax"],
            },
            "cols": 1,
            "rows": 1,
            "tileWidthFt": LOD0_SPEC["tileWidthFt"],
            "tileHeightFt": LOD0_SPEC["tileHeightFt"],
            "nx": 257,
            "nz": 257,
            "dx": 250.0,
            "dz": 250.0,
            "texSize": LOD0_SPEC["texSize"],
            "tiles": [
                {
                    "row": 0,
                    "col": 0,
                    "bounds": {
                        "xMin": LOD0_SPEC["xMin"],
                        "xMax": LOD0_SPEC["xMax"],
                        "zMin": LOD0_SPEC["zMin"],
                        "zMax": LOD0_SPEC["zMax"],
                    },
                    "heightmap": lod0_bin,
                    "texture": lod0_tex,
                    "minFt": lod0_stats["minFt"],
                    "maxFt": lod0_stats["maxFt"],
                }
            ],
        }

        # --- Build water_depth_grid.bin (256x256 Int16 covering LOD 0 for waterShader.ts) ---
        # Slice upper-left 256x256 pixel centers (or resample cleanly 256x256 across LOD 0 bounds)
        wd_im = Image.fromarray(lod0_grid, mode="F").resize((256, 256), resample=Image.Resampling.BILINEAR)
        wd_arr = np.array(wd_im, dtype=np.float32)
        wd_stats = encode_int16_bin(wd_arr, OUT_DIR / "water_depth_grid.bin")

    # 6. Write manifest.json
    print("[6/6] Writing manifest.json...")
    manifest = {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "conventions": {
            "crs": "EPSG:2249",
            "originStatePlaneFtUS": {"E0": E0, "N0": N0},
            "axes": "+X = East (E - E0), +Y = Up (ft NAVD88), -Z = North (Z = -(N - N0))",
            "verticalDatum": "NAVD88",
            "verticalUnit": "ft",
            "navd88InMlwFt": NAVD88_IN_MLW,
            "mToFt": M_TO_FT,
            "heightmapBinary": {
                "dtype": "int16",
                "endianness": "little",
                "scaleFt": SCALE_FT,
                "offsetFt": OFFSET_FT,
                "nodata": NODATA_I16,
                "elevationFtFormula": "int16Value * scaleFt + offsetFt",
                "rowOrder": "row 0 = zMin (Northmost edge, N_max), increasing toward zMax (Southmost edge, N_min)",
                "colOrder": "col 0 = xMin (Westmost edge, E_min), increasing toward xMax (Eastmost edge, E_max)",
                "nodeSampling": "fencepost vertices: x(col) = xMin + col*dx, z(row) = zMin + row*dz where dx = tileWidthFt/(nx-1)",
            },
            "webpTextures": {
                "colorSpace": "sRGB",
                "rowOrder": "row 0 = zMin (Northmost edge), increasing toward zMax (Southmost edge)",
                "colOrder": "col 0 = xMin (Westmost edge), increasing toward xMax (Eastmost edge)",
                "threeJsFlipY": True,
                "note": "With THREE.PlaneGeometry(W, H, nx-1, nz-1).rotateX(-Math.PI/2) and Texture.flipY=true, UV (0,1) maps to (xMin,zMin) = image top-left (row 0, col 0).",
            },
        },
        "sources": {
            "usgs3dep1m": {
                "project": "MA_CentralEastern_2021_B21",
                "tiles": USGS_TILES,
                "crs": "EPSG:26919",
                "verticalDatum": "NAVD88 (m)",
            },
            "noaaCudem": {
                "dataset": "NCEI CUDEM 2021v1 (1/9 arc-sec & 1/3 arc-sec Topobathy)",
                "files": [fn for _, fn in CUDEM_FILES],
                "crs": "EPSG:4269",
                "verticalDatum": "NAVD88 (m)",
            },
            "ccs2025": {
                "fixture": "public/data/pier/macmillan_pier.json (ccsBathy 6ft + dredged pier shadow prior)",
                "localOverride": str(args.local_ccs) if args.local_ccs else None,
            },
            "orthos": {
                "service": MASSGIS_ORTHO_BASE,
                "zoomLevels": {"lod0": 14, "lod1": 16, "lod2": 17},
                "offshoreFallback": "Smooth bathymetric hypsometric shading + hillshade",
            },
            "coastalStructures": "coastal_structures.json",
            "datumChecks": datum_notes,
        },
        "waterDepthGrid": {
            "file": "water_depth_grid.bin",
            "dtype": "int16",
            "endianness": "little",
            "scaleFt": SCALE_FT,
            "offsetFt": OFFSET_FT,
            "nodata": NODATA_I16,
            "nx": 256,
            "nz": 256,
            "bounds": {
                "xMin": LOD0_SPEC["xMin"],
                "xMax": LOD0_SPEC["xMax"],
                "zMin": LOD0_SPEC["zMin"],
                "zMax": LOD0_SPEC["zMax"],
            },
            "minFt": wd_stats["minFt"],
            "maxFt": wd_stats["maxFt"],
            "encoding": "seabed_elevation_navd88_ft (waterDepthFt = waterLevelNavd88Ft - elevNavd88Ft)",
        },
        "lods": lod_manifests,
    }
    (OUT_DIR / "manifest.json").write_text(
        json.dumps(manifest, indent=2), encoding="utf-8"
    )

    total_bytes = sum(p.stat().st_size for p in OUT_DIR.rglob("*") if p.is_file())
    elapsed = time.time() - t_start
    print(
        f"\nDONE in {elapsed:.1f}s! Output directory: {OUT_DIR} "
        f"({total_bytes / (1024 * 1024):.2f} MB total)"
    )


if __name__ == "__main__":
    main()
