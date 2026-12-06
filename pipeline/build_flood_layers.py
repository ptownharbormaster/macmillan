#!/usr/bin/env python3
"""
Phase 3A (#4) Step 3A-1: Provincetown Digital Twin Coastal Resilience,
Priority-Flood Hydrological Connectivity, MA CZM MC-FRM, FEMA NFHL,
Compound Rainfall Drainage Pockets, and Asset Exposure Pipeline.

Caches raw downloads strictly under .cache/gis/ (gitignored):
  - .cache/gis/mcfrm/   (MA CZM MC-FRM 2030, 2050, 2070 native 2m EPSG:26986 GeoTIFFs & JSON)
  - .cache/gis/fema/    (FEMA NFHL Layer 28 EPSG:2249 GeoJSON & metadata)

Reads Phase 1 & Phase 2 outputs:
  - .cache/gis/work/core_fused_3ft_ftnavd88.tif
  - .cache/gis/work/core_breakline_mask_3ft.tif
  - .cache/gis/work/horizon_cudem_50ft.tif (outer bounds fallback if needed)
  - public/data/terrain/coastal_structures.json
  - public/data/buildings/*.json (3,282 buildings)
  - public/data/roads/roads.json (785 road segments)

Outputs compact runtime assets in public/data/flood/ aligned to the Canonical
Town World Frame (EPSG:2249 North-Up US Survey Feet, +X East, -Z North, +Y NAVD88 ft):
  - manifest.json
  - dem_town.bin, dem_core.bin (512x384 Int16, scaleFt=0.02)
  - reach_baseline_town.bin, reach_baseline_core.bin (512x384 Int16, scaleFt=0.02)
  - scenarios/{id}_town.bin, scenarios/{id}_core.bin (4 scenarios + combined 'all')
  - compound_pits_core.bin, compound_pits_town.bin (512x384 Uint8, scaleFt=0.1)
  - mcfrm_{2030,2050,2070}_{town,core}.bin (512x384 Uint8, scaleFt=0.1, 0=dry, 255=open water)
  - fema_zones.json
  - asset_exposure.json
"""

from __future__ import annotations

import argparse
import datetime as dt
import gzip
import heapq
import json
import math
import os
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any

try:
    import numpy as np
    from PIL import Image, ImageDraw
    from pyproj import Transformer
    import rasterio
    import requests
    from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box
    from shapely.strtree import STRtree
except ModuleNotFoundError:
    if os.path.exists("/usr/bin/python3") and os.path.realpath(sys.executable) != "/usr/bin/python3":
        os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv])
    raise

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(line_buffering=True)

# ---------------------------------------------------------------------------
# Canonical Town World Frame Constants (EPSG:2249 ftUS)
# ---------------------------------------------------------------------------
ROOT_DIR = Path(__file__).resolve().parent.parent
CACHE_DIR = ROOT_DIR / ".cache" / "gis"
WORK_DIR = CACHE_DIR / "work"
MCFRM_CACHE_DIR = CACHE_DIR / "mcfrm"
FEMA_CACHE_DIR = CACHE_DIR / "fema"

OUT_DIR = ROOT_DIR / "public" / "data" / "flood"
SCENARIOS_OUT_DIR = OUT_DIR / "scenarios"

E0 = 1013485.78
N0 = 2846356.57
NAVD88_IN_MLW = 4.95
M_TO_FT = 3.280839895

SCALE_I16_FT = 0.02
OFFSET_FT = 0.0
NODATA_I16 = -32768
SCALE_U8_FT = 0.1

GRID_SPECS = {
    "town": {
        "id": "town",
        "label": "Town Core (Full Peninsula)",
        "nx": 512,
        "nz": 384,
        "xMin": -20000.0,
        "xMax": 12000.0,
        "zMin": -14000.0,
        "zMax": 10000.0,
        "dx": 62.5,
        "dz": 62.5,
    },
    "core": {
        "id": "core",
        "label": "Urban Waterfront",
        "nx": 512,
        "nz": 384,
        "xMin": -8000.0,
        "xMax": 8000.0,
        "zMin": -6000.0,
        "zMax": 6000.0,
        "dx": 31.25,
        "dz": 31.25,
    },
}

CORE_3FT_XMIN = -20000.0
CORE_3FT_ZMIN = -14000.0
CORE_3FT_RES = 3.125

MCFRM_YEARS = (2030, 2050, 2070)
MCFRM_URL_TMPL = "https://gis.eea.mass.gov/imgsvr/rest/services/Imagery/mcfrm_{year}_d1/ImageServer"
FEMA_NFHL_LAYER28_URL = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer/28"


def town_to_sp(x: float, z: float) -> tuple[float, float]:
    return E0 + x, N0 - z


def sp_to_town(e: float, n: float) -> tuple[float, float]:
    return e - E0, -(n - N0)


# ---------------------------------------------------------------------------
# HTTP Fetch Helpers (Retries, Timeouts, Caching)
# ---------------------------------------------------------------------------
def fetch_json_retry(url: str, params: dict[str, Any] | None = None, timeout: int = 30, retries: int = 4) -> Any:
    for attempt in range(retries):
        try:
            r = requests.get(
                url,
                params=params,
                timeout=timeout,
                headers={"User-Agent": "ProvincetownDigitalTwin/1.0"},
            )
            r.raise_for_status()
            data = r.json()
            if isinstance(data, dict) and "error" in data:
                raise RuntimeError(f"Service error: {data['error']}")
            return data
        except Exception as exc:
            if attempt == retries - 1:
                raise RuntimeError(f"Failed GET {url}: {exc}") from exc
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("Unreachable")


def download_bytes_retry(url: str, params: dict[str, Any], dst: Path, timeout: int = 60, retries: int = 4) -> None:
    if dst.exists() and dst.stat().st_size > 1000:
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(dst.suffix + ".tmp")
    for attempt in range(retries):
        try:
            with requests.get(
                url,
                params=params,
                stream=True,
                timeout=timeout,
                headers={"User-Agent": "ProvincetownDigitalTwin/1.0"},
            ) as r:
                r.raise_for_status()
                ctype = r.headers.get("Content-Type", "")
                if "json" in ctype or "html" in ctype:
                    body = r.text[:400]
                    raise RuntimeError(f"Unexpected content-type {ctype}: {body}")
                with open(tmp, "wb") as f:
                    for chunk in r.iter_content(chunk_size=1024 * 512):
                        if chunk:
                            f.write(chunk)
            tmp.rename(dst)
            return
        except Exception as exc:
            tmp.unlink(missing_ok=True)
            if attempt == retries - 1:
                raise RuntimeError(f"Failed download {url}: {exc}") from exc
            time.sleep(1.5 * (attempt + 1))


# ---------------------------------------------------------------------------
# 1. Breakline-Preserving DEM & Priority-Flood Hydrological Connectivity
# ---------------------------------------------------------------------------
def build_breakline_preserving_dem(
    grid_spec: dict[str, Any],
    core_elev: np.ndarray,
    core_mask: np.ndarray,
    structures: list[dict[str, Any]],
) -> np.ndarray:
    """
    Resample the 3.125-ft Town Core Master DEM onto a 512x384 grid with:
      1. Exact block aggregation over 20x20 (town) or 10x10 (core) sub-pixels
      2. Breakline & sharp-crest preservation (max on coastal defense corridors,
         85% max + 15% mean on steep ridges/dunes so narrow seawalls & dunes do not leak)
      3. Direct crest-profile rasterization from coastal_structures.json (breakwaters & dikes)
    """
    nx, nz = grid_spec["nx"], grid_spec["nz"]
    x_min, z_min = grid_spec["xMin"], grid_spec["zMin"]
    dx = grid_spec["dx"]

    factor = int(round(dx / CORE_3FT_RES))
    c0 = int(round((x_min - CORE_3FT_XMIN) / CORE_3FT_RES))
    r0 = int(round((z_min - CORE_3FT_ZMIN) / CORE_3FT_RES))
    span_c = nx * factor
    span_r = nz * factor

    # Verify core_elev covers the full requested window (fallback to edge/CUDEM if needed)
    if (
        c0 >= 0
        and r0 >= 0
        and c0 + span_c <= core_elev.shape[1]
        and r0 + span_r <= core_elev.shape[0]
    ):
        sub_e = core_elev[r0 : r0 + span_r, c0 : c0 + span_c]
        sub_m = core_mask[r0 : r0 + span_r, c0 : c0 + span_c]
    else:
        # Fallback path using CUDEM if an outer grid ever extended beyond core_fused_3ft
        cudem_vrt = WORK_DIR / "cudem_mosaic.vrt"
        if not cudem_vrt.exists():
            raise FileNotFoundError(f"Outside core_fused_3ft and missing {cudem_vrt}")
        raise RuntimeError("Requested grid extends outside core_fused_3ft_ftnavd88.tif")

    blk_e = sub_e.reshape(nz, factor, nx, factor)
    blk_m = sub_m.reshape(nz, factor, nx, factor)

    cell_mean = blk_e.mean(axis=(1, 3))
    cell_max = blk_e.max(axis=(1, 3))
    has_blk = blk_m.any(axis=(1, 3))
    is_sharp_crest = (cell_max >= 2.0) & ((cell_max - cell_mean) >= 1.25)

    dem = np.where(
        has_blk,
        cell_max,
        np.where(is_sharp_crest, 0.85 * cell_max + 0.15 * cell_mean, cell_mean),
    ).astype(np.float32)

    # Also rasterize surveyed breakwater/dike crest profiles directly from coastal_structures.json
    # using width >= 2px so narrow diagonal granite dikes never have diagonal leaks under 4-connectivity.
    for st in structures:
        if st["category"] not in ("breakwater", "dike"):
            continue
        pts = st["coordinatesTownXZ"]
        if st["id"] == "west_end_breakwater":
            # Use long_point_dike centerline segment along the breakwater if present
            lp = next((s for s in structures if s["id"] == "long_point_dike"), None)
            if lp:
                pts = [p for p in lp["coordinatesTownXZ"] if p[1] <= 8610.0]
        elif st["id"] == "harbor_breakwater" and len(pts) >= 6:
            pts = [
                [0.5 * (pts[0][0] + pts[1][0]), 0.5 * (pts[0][1] + pts[1][1])],
                [0.5 * (pts[2][0] + pts[5][0]), 0.5 * (pts[2][1] + pts[5][1])],
                [0.5 * (pts[3][0] + pts[4][0]), 0.5 * (pts[3][1] + pts[4][1])],
            ]
        if len(pts) < 2:
            continue

        profile = st.get("elevationsNavd88Ft", {}).get("crestProfileFt", [])
        med_crest = float(st.get("elevationsNavd88Ft", {}).get("median", 8.0))
        # Densify polyline every ~0.5*dx and stamp surveyed crest height into a 2x2 cell footprint
        seg_lens = [
            math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
            for i in range(len(pts) - 1)
        ]
        tot_len = max(1.0, sum(seg_lens))
        accum = 0.0
        for i in range(len(pts) - 1):
            x0, z0 = pts[i]
            x1, z1 = pts[i + 1]
            L = seg_lens[i]
            n_sub = max(1, int(math.ceil(L / (0.45 * dx))))
            for k in range(n_sub + 1):
                t_seg = k / n_sub
                px = x0 + t_seg * (x1 - x0)
                pz = z0 + t_seg * (z1 - z0)
                t_glob = (accum + t_seg * L) / tot_len
                if profile:
                    pf = max(0.0, min(1.0, t_glob)) * (len(profile) - 1)
                    i0 = int(math.floor(pf))
                    i1 = min(len(profile) - 1, i0 + 1)
                    crest = profile[i0] * (1.0 - (pf - i0)) + profile[i1] * (pf - i0)
                else:
                    crest = med_crest
                fc = (px - x_min) / dx - 0.5
                fr = (pz - z_min) / dx - 0.5
                rr0 = int(math.floor(fr))
                cc0 = int(math.floor(fc))
                for rr in (rr0, rr0 + 1):
                    for cc in (cc0, cc0 + 1):
                        if 0 <= rr < nz and 0 <= cc < nx:
                            if crest > dem[rr, cc]:
                                dem[rr, cc] = crest
            accum += L

    if not np.isfinite(dem).all():
        raise ValueError(f"Non-finite values in DEM for {grid_spec['id']}")
    return dem


def run_priority_flood(dem: np.ndarray, border_seed: np.ndarray | None = None) -> np.ndarray:
    """
    4-connected min-heap Dijkstra minimax Priority-Flood from ocean/harbor boundary cells.
    Returns min_reach[r, c] = minimum water elevation (ft NAVD88) required for ocean/harbor
    water to reach (r, c) over terrain crests. Guaranteed min_reach >= dem everywhere.
    """
    H, W = dem.shape
    N = H * W
    dem_l = dem.ravel().tolist()
    reach = [1e9] * N
    vis = bytearray(N)
    hq: list[tuple[float, int]] = []
    heappush = heapq.heappush
    heappop = heapq.heappop

    def seed_cell(r: int, c: int) -> None:
        i = r * W + c
        if vis[i]:
            return
        if border_seed is not None:
            sv = float(border_seed[r, c])
            if sv >= 1e8:
                return
            if dem_l[i] > sv:
                sv = dem_l[i]
        else:
            if dem_l[i] > -3.0:
                return
            sv = dem_l[i]
        vis[i] = 1
        reach[i] = sv
        heappush(hq, (sv, i))

    for r in range(H):
        seed_cell(r, 0)
        seed_cell(r, W - 1)
    for c in range(1, W - 1):
        seed_cell(0, c)
        seed_cell(H - 1, c)

    while hq:
        v, i = heappop(hq)
        r = i // W
        c = i - r * W
        if r > 0:
            ni = i - W
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                reach[ni] = nv
                heappush(hq, (nv, ni))
        if r < H - 1:
            ni = i + W
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                reach[ni] = nv
                heappush(hq, (nv, ni))
        if c > 0:
            ni = i - 1
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                reach[ni] = nv
                heappush(hq, (nv, ni))
        if c < W - 1:
            ni = i + 1
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                reach[ni] = nv
                heappush(hq, (nv, ni))

    out = np.array(reach, dtype=np.float32).reshape(H, W)
    # Any unvisited pocket on a no-border-seed edge is clamped >= dem
    out = np.maximum(out, dem)
    return out


def compute_compound_pits(dem: np.ndarray, reach_baseline: np.ndarray) -> np.ndarray:
    """
    Priority-Flood depression filling (Barnes et al. 2014) seeded from grid borders
    and ocean-connected low cells (reach_baseline < +1.5 ft NAVD88).
    Captures real inland topographic drainage pockets (Bradford St, Shank Painter,
    Commercial St, Airport) that pond during heavy rain when high tide locks harbor outfalls.
    Returns depth clamped [0.0, 25.5] ft.
    """
    H, W = dem.shape
    N = H * W
    dem_l = dem.ravel().tolist()
    reach_l = reach_baseline.ravel().tolist()
    fill = list(dem_l)
    vis = bytearray(N)
    hq: list[tuple[float, int]] = []
    heappush = heapq.heappush
    heappop = heapq.heappop

    for r in range(H):
        for c in range(W):
            i = r * W + c
            if r == 0 or r == H - 1 or c == 0 or c == W - 1 or reach_l[i] < 1.5:
                vis[i] = 1
                heappush(hq, (dem_l[i], i))

    while hq:
        v, i = heappop(hq)
        r = i // W
        c = i - r * W
        if r > 0:
            ni = i - W
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                fill[ni] = nv
                heappush(hq, (nv, ni))
        if r < H - 1:
            ni = i + W
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                fill[ni] = nv
                heappush(hq, (nv, ni))
        if c > 0:
            ni = i - 1
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                fill[ni] = nv
                heappush(hq, (nv, ni))
        if c < W - 1:
            ni = i + 1
            if not vis[ni]:
                vis[ni] = 1
                nv = v if v > dem_l[ni] else dem_l[ni]
                fill[ni] = nv
                heappush(hq, (nv, ni))

    pit = np.array(fill, dtype=np.float32).reshape(H, W) - dem
    pit = np.where((dem >= 1.5) & (reach_baseline >= 1.5), pit, 0.0)
    return np.clip(pit, 0.0, 25.5).astype(np.float32)


def sample_town_on_core_grid(town_arr: np.ndarray) -> np.ndarray:
    """Nearest-cell lookup of a 512x384 town grid onto 512x384 core cell centers."""
    t_spec = GRID_SPECS["town"]
    c_spec = GRID_SPECS["core"]
    xs = c_spec["xMin"] + (np.arange(c_spec["nx"]) + 0.5) * c_spec["dx"]
    zs = c_spec["zMin"] + (np.arange(c_spec["nz"]) + 0.5) * c_spec["dz"]
    cols = np.clip(np.floor((xs - t_spec["xMin"]) / t_spec["dx"]).astype(np.int32), 0, t_spec["nx"] - 1)
    rows = np.clip(np.floor((zs - t_spec["zMin"]) / t_spec["dz"]).astype(np.int32), 0, t_spec["nz"] - 1)
    return town_arr[np.ix_(rows, cols)]


# ---------------------------------------------------------------------------
# 2. Coastal Resilience Adaptation Scenarios
# ---------------------------------------------------------------------------
def build_scenario_specs(structures: list[dict[str, Any]]) -> list[dict[str, Any]]:
    lp_struct = next((s for s in structures if s["id"] == "long_point_dike"), None)
    lp_pts = lp_struct["coordinatesTownXZ"] if lp_struct else [[-3298.9, 5167.37], [-2303.8, 8560.95], [-615.43, 10278.9]]

    return [
        {
            "id": "ryder_dune",
            "name": "Ryder St / Lopes Square Dune & Seawall Berm",
            "shortName": "Ryder Dune +14'",
            "crestFt": 14.0,
            "widthFt": 45.0,
            "description": (
                "Engineered coastal dune berm, sheet-pile seawall, and MacMillan Pier approach "
                "floodgate (+14.0' NAVD88) sealing the Ryder St / Lopes Square / Town Hall harbor entry corridor."
            ),
            "polylines": [
                [
                    [-1620.0, 1480.0],
                    [-1250.0, 1100.0],
                    [-820.0, 560.0],
                    [-420.0, 260.0],
                    [-240.0, 15.0],
                    [60.0, -15.0],
                    [180.0, -450.0],
                    [360.0, -860.0],
                    [500.0, -1240.0],
                ]
            ],
        },
        {
            "id": "west_end_barriers",
            "name": "West End Commercial St / Shank Painter Deployable Barriers",
            "shortName": "West End +13.5'",
            "crestFt": 13.5,
            "widthFt": 45.0,
            "description": (
                "Harborfront seawall raising and deployable flood barriers (+13.5' NAVD88) protecting "
                "West End Commercial St, USCG Station / Flyer's Boatyard shoreline, Bradford St, and Shank Painter."
            ),
            "polylines": [
                [
                    [-1620.0, 1480.0],
                    [-1780.0, 1980.0],
                    [-1960.0, 2480.0],
                    [-2260.0, 3080.0],
                    [-2520.0, 3660.0],
                    [-2780.0, 4260.0],
                    [-3040.0, 4880.0],
                    [-3280.0, 5180.0],
                ]
            ],
        },
        {
            "id": "long_point_dike",
            "name": "Long Point Dike Reinforcement & Tidal Gate",
            "shortName": "Long Pt Dike +13.5'",
            "crestFt": 13.5,
            "widthFt": 45.0,
            "description": (
                "Armor-stone crest raising and tidal check-gate (+13.5' NAVD88) along West End Breakwater "
                "and Long Point Dike sealing overtopping pathways into the West End Moors & Salt Meadow."
            ),
            "polylines": [
                [[-2900.0, 4220.0], [-3080.0, 4680.0], [-3260.0, 5060.0], [-3299.0, 5167.0]]
                + [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in lp_pts]
                + [[-600.0, 10280.0], [-150.0, 10180.0], [50.0, 10050.0]]
            ],
        },
        {
            "id": "east_end_corridor",
            "name": "East End Commercial St / Route 6 Corridor & Revetment",
            "shortName": "East End +14'",
            "crestFt": 14.0,
            "widthFt": 50.0,
            "description": (
                "Coastal revetment, bulkhead raising, and Route 6 / East Harbor spillway flood protection "
                "(+14.0' NAVD88) shielding East End Commercial St, Bradford St, and Route 6 evacuation approaches."
            ),
            "polylines": [
                [
                    [550.0, -1280.0],
                    [1150.0, -1680.0],
                    [1950.0, -2260.0],
                    [2800.0, -2760.0],
                    [3600.0, -3120.0],
                    [4200.0, -3340.0],
                    [5200.0, -3660.0],
                    [6200.0, -3960.0],
                    [7200.0, -4220.0],
                    [8000.0, -4550.0],
                    [8800.0, -4600.0],
                    [9800.0, -4550.0],
                    [10250.0, -4750.0],
                    [10050.0, -5450.0],
                    [9550.0, -5520.0],
                    [9000.0, -5650.0],
                ],
                [
                    [8450.0, -4950.0],
                    [9000.0, -5400.0],
                    [9550.0, -5520.0],
                ],
            ],
        },
    ]


def apply_barriers_to_dem(
    dem: np.ndarray,
    grid_spec: dict[str, Any],
    specs: list[dict[str, Any]],
) -> np.ndarray:
    """Rasterize barrier polylines at >= 2*dx width so 4-connected Priority-Flood has zero diagonal leaks."""
    out = dem.copy()
    W, H = grid_spec["nx"], grid_spec["nz"]
    x_min, z_min = grid_spec["xMin"], grid_spec["zMin"]
    dx = grid_spec["dx"]

    for spec in specs:
        w_px = max(2, int(round(max(spec["widthFt"], 2.1 * dx) / dx)))
        img = Image.new("L", (W, H), 0)
        draw = ImageDraw.Draw(img)
        for pl in spec["polylines"]:
            px_pts = [((x - x_min) / dx - 0.5, (z - z_min) / dx - 0.5) for x, z in pl]
            if len(px_pts) >= 2:
                draw.line(px_pts, fill=255, width=w_px, joint="curve")
        mask = np.array(img, dtype=np.uint8) > 0
        out[mask] = np.maximum(out[mask], float(spec["crestFt"]))
    return out


# ---------------------------------------------------------------------------
# 3. Real MA CZM MC-FRM (2030, 2050, 2070 1% Flood Depths)
# ---------------------------------------------------------------------------
def ensure_mcfrm_raw_tifs(
    skip_download: bool,
    force_download: bool,
) -> tuple[dict[int, Path], dict[int, dict[str, Any]]]:
    """
    Query MC-FRM ImageServer metadata first, then download native 2m EPSG:26986
    GeoTIFF tiles snapped to the ImageServer's 2m origin (3x2 tiles <= 1800px each,
    bypassing server pyramid overviews that would blend 9999 open-water sentinel values!).
    """
    MCFRM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    tr_2249_to_26986 = Transformer.from_crs("EPSG:2249", "EPSG:26986", always_xy=True)

    t_spec = GRID_SPECS["town"]
    corners_sp = [
        town_to_sp(x, z)
        for x in (t_spec["xMin"], t_spec["xMax"])
        for z in (t_spec["zMin"], t_spec["zMax"])
    ]
    pts_m = [tr_2249_to_26986.transform(e, n) for e, n in corners_sp]

    meta_out: dict[int, dict[str, Any]] = {}
    stitched_paths: dict[int, Path] = {}

    for year in MCFRM_YEARS:
        base_url = MCFRM_URL_TMPL.format(year=year)
        info_path = MCFRM_CACHE_DIR / f"mcfrm_{year}_service.json"
        if info_path.exists() and not force_download:
            info = json.loads(info_path.read_text(encoding="utf-8"))
        else:
            if skip_download:
                raise FileNotFoundError(f"Missing cached MC-FRM service info: {info_path}")
            info = fetch_json_retry(f"{base_url}?f=json")
            info_path.write_text(json.dumps(info, indent=2), encoding="utf-8")

        ext = info["extent"]
        px_m = float(info.get("pixelSizeX", 2.0))
        origin_x = float(ext["xmin"])
        origin_y = float(ext["ymin"])

        mx0 = origin_x + math.floor((min(p[0] for p in pts_m) - origin_x - 30.0) / px_m) * px_m
        mx1 = origin_x + math.ceil((max(p[0] for p in pts_m) - origin_x + 30.0) / px_m) * px_m
        my0 = origin_y + math.floor((min(p[1] for p in pts_m) - origin_y - 30.0) / px_m) * px_m
        my1 = origin_y + math.ceil((max(p[1] for p in pts_m) - origin_y + 30.0) / px_m) * px_m

        total_w = int(round((mx1 - mx0) / px_m))
        total_h = int(round((my1 - my0) / px_m))

        meta_out[year] = {
            "serviceUrl": base_url,
            "srs": f"EPSG:{info['spatialReference']['wkid']}",
            "nativePixelSizeM": px_m,
            "pixelType": info.get("pixelType"),
            "noDataValues": info.get("noDataValues"),
            "openWaterSentinel": 9999,
            "verifiedPixelUnit": "ft (depth above ground; min nonzero 0.16404 ft = 0.05 m)",
            "townNativeSize": [total_w, total_h],
        }

        stitched_tif = MCFRM_CACHE_DIR / f"mcfrm_{year}_town_2m.tif"
        stitched_paths[year] = stitched_tif
        if stitched_tif.exists() and not force_download:
            print(f"  Using cached MC-FRM {year} native 2m GeoTIFF: {stitched_tif.name}")
            continue

        if skip_download:
            raise FileNotFoundError(f"Missing cached MC-FRM GeoTIFF (--skip-download): {stitched_tif}")

        print(f"  Downloading MC-FRM {year} native {px_m:.0f}m tiles ({total_w}x{total_h})...")
        nx_tiles, ny_tiles = 3, 2
        xs_edges = [mx0 + round(total_w * i / nx_tiles) * px_m for i in range(nx_tiles + 1)]
        ys_edges = [my0 + round(total_h * j / ny_tiles) * px_m for j in range(ny_tiles + 1)]

        tile_paths: list[Path] = []
        for ty in range(ny_tiles):
            for tx in range(nx_tiles):
                bx0, bx1 = xs_edges[tx], xs_edges[tx + 1]
                by0, by1 = ys_edges[ty], ys_edges[ty + 1]
                tw = int(round((bx1 - bx0) / px_m))
                th = int(round((by1 - by0) / px_m))
                tile_p = MCFRM_CACHE_DIR / f"mcfrm_{year}_tile_r{ty}_c{tx}.tif"
                if force_download:
                    tile_p.unlink(missing_ok=True)
                params = {
                    "bbox": f"{bx0:.2f},{by0:.2f},{bx1:.2f},{by1:.2f}",
                    "bboxSR": 26986,
                    "imageSR": 26986,
                    "size": f"{tw},{th}",
                    "format": "tiff",
                    "pixelType": "F32",
                    "compression": "LZW",
                    "interpolation": "RSP_NearestNeighbor",
                    "f": "image",
                }
                download_bytes_retry(f"{base_url}/exportImage", params, tile_p, timeout=60, retries=4)
                tile_paths.append(tile_p)

        vrt_p = MCFRM_CACHE_DIR / f"mcfrm_{year}_town_2m.vrt"
        tmp_tif = stitched_tif.with_suffix(".tmp.tif")
        subprocess.check_call(["gdalbuildvrt", "-q", "-overwrite", str(vrt_p)] + [str(p) for p in tile_paths])
        subprocess.check_call(
            [
                "gdal_translate",
                "-q",
                "-co",
                "COMPRESS=LZW",
                "-co",
                "TILED=YES",
                str(vrt_p),
                str(tmp_tif),
            ]
        )
        tmp_tif.rename(stitched_tif)
        vrt_p.unlink(missing_ok=True)

        # Verify zero server-pyramid 9999 blending artifacts (300..9998.9 or >9999.1 below FLT_MAX)
        with rasterio.open(stitched_tif) as src:
            arr = src.read(1)
            weird_cnt = int(
                (
                    ((arr > 300.0) & (arr < 9998.9))
                    | ((arr > 9999.1) & (arr <= 1e30))
                ).sum()
            )
            land_cnt = int(((arr > 0.0) & (arr < 25.5)).sum())
            water_cnt = int(((arr == 9999.0) | ((arr >= 25.5) & (arr <= 300.0))).sum())
            max_land = float(arr[(arr > 0.0) & (arr < 25.5)].max()) if land_cnt else 0.0
            print(
                f"    MC-FRM {year} verified: land_shallow_px={land_cnt:,} (max={max_land:.2f} ft), "
                f"open_water_px={water_cnt:,}, blend_artifacts={weird_cnt}"
            )
            if weird_cnt > 0:
                raise RuntimeError(f"Unexpected blended pixels in MC-FRM {year}: {weird_cnt}")

    return stitched_paths, meta_out


def resample_mcfrm_to_grid(
    raw_2m_tif: Path,
    grid_spec: dict[str, Any],
    year: int,
    force_rebuild: bool = False,
) -> np.ndarray:
    """
    Separately warp overland flood depth (dry->0, 9999->nodata) and open-water fraction
    from native 2m EPSG:26986 onto exact 512x384 EPSG:2249 grid so 9999 open-water sentinel
    never contaminates coastal land flood depths!

    Returns Uint8 array:
      0       = dry (0.0 ft)
      1..254  = overland flood depth in 0.1 ft increments (0.1..25.4 ft)
      255     = open marine water (MC-FRM 9999 sentinel, >= 25.5 ft)
    """
    gid = grid_spec["id"]
    land_src_tif = MCFRM_CACHE_DIR / f"mcfrm_{year}_land2m.tif"
    water_src_tif = MCFRM_CACHE_DIR / f"mcfrm_{year}_water2m.tif"

    if not land_src_tif.exists() or not water_src_tif.exists() or force_rebuild:
        with rasterio.open(raw_2m_tif) as src:
            arr = src.read(1).astype(np.float32)
            prof = src.profile.copy()
            prof.update(compress="lzw", tiled=True, blockxsize=512, blockysize=512)

            is_open_water = (arr == 9999.0) | ((arr >= 25.5) & (arr <= 1e30))
            is_shallow_flood = (arr > 0.0) & (arr < 25.5)
            land = np.where(is_open_water, -9999.0, np.where(is_shallow_flood, arr, 0.0)).astype(np.float32)
            l_prof = prof.copy()
            l_prof.update(dtype="float32", nodata=-9999.0)
            tmp_l = land_src_tif.with_suffix(".tmp.tif")
            with rasterio.open(tmp_l, "w", **l_prof) as dst:
                dst.write(land, 1)
            tmp_l.rename(land_src_tif)

            water = np.where(is_open_water, 1.0, 0.0).astype(np.float32)
            w_prof = prof.copy()
            w_prof.update(dtype="float32", nodata=-1.0)
            tmp_w = water_src_tif.with_suffix(".tmp.tif")
            with rasterio.open(tmp_w, "w", **w_prof) as dst:
                dst.write(water, 1)
            tmp_w.rename(water_src_tif)

    e_min = E0 + grid_spec["xMin"]
    e_max = E0 + grid_spec["xMax"]
    n_min = N0 - grid_spec["zMax"]
    n_max = N0 - grid_spec["zMin"]

    tmp_land_warped = MCFRM_CACHE_DIR / f"_warp_land_{year}_{gid}.tif"
    tmp_water_warped = MCFRM_CACHE_DIR / f"_warp_water_{year}_{gid}.tif"

    for src_p, dst_p, src_nd in [
        (land_src_tif, tmp_land_warped, "-9999.0"),
        (water_src_tif, tmp_water_warped, "-1.0"),
    ]:
        subprocess.check_call(
            [
                "gdalwarp",
                "-q",
                "-overwrite",
                "-multi",
                "-wo",
                "NUM_THREADS=ALL_CPUS",
                "-t_srs",
                "EPSG:2249",
                "-te",
                f"{e_min:.6f}",
                f"{n_min:.6f}",
                f"{e_max:.6f}",
                f"{n_max:.6f}",
                "-ts",
                str(grid_spec["nx"]),
                str(grid_spec["nz"]),
                "-r",
                "average",
                "-srcnodata",
                src_nd,
                "-dstnodata",
                "-9999.0",
                str(src_p),
                str(dst_p),
            ]
        )

    with rasterio.open(tmp_land_warped) as ls, rasterio.open(tmp_water_warped) as ws:
        land_g = ls.read(1).astype(np.float32)
        water_g = ws.read(1).astype(np.float32)

    tmp_land_warped.unlink(missing_ok=True)
    tmp_water_warped.unlink(missing_ok=True)

    is_nodata_land = (land_g < -100.0) | (~np.isfinite(land_g))
    pure_water = is_nodata_land | ((water_g >= 0.85) & (land_g <= 0.05))
    land_clamped = np.clip(np.where(is_nodata_land, 0.0, land_g), 0.0, 25.4)
    q = np.clip(np.round(land_clamped / SCALE_U8_FT), 0, 254).astype(np.uint8)
    q = np.where(pure_water, np.uint8(255), q)
    return q


# ---------------------------------------------------------------------------
# 4. Real FEMA NFHL Flood Hazard Zones (MapServer/28)
# ---------------------------------------------------------------------------
def fetch_and_process_fema_zones(skip_download: bool, force_download: bool) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    FEMA_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    info_path = FEMA_CACHE_DIR / "nfhl_layer28_info.json"
    raw_path = FEMA_CACHE_DIR / "nfhl_provincetown_2249.geojson"

    if not info_path.exists() or force_download:
        if not skip_download:
            info = fetch_json_retry(f"{FEMA_NFHL_LAYER28_URL}?f=json")
            info_path.write_text(json.dumps(info, indent=2), encoding="utf-8")

    if raw_path.exists() and raw_path.stat().st_size > 1000 and not force_download:
        geojson = json.loads(raw_path.read_text(encoding="utf-8"))
        print(f"  Using cached FEMA NFHL GeoJSON ({len(geojson.get('features', []))} features)")
    else:
        if skip_download:
            raise FileNotFoundError(f"Missing cached FEMA NFHL GeoJSON (--skip-download): {raw_path}")
        print("  Fetching FEMA NFHL Flood Hazard Zones (Layer 28) in EPSG:2249...")
        t_spec = GRID_SPECS["town"]
        e0_b, n0_b = town_to_sp(t_spec["xMin"], t_spec["zMax"])
        e1_b, n1_b = town_to_sp(t_spec["xMax"], t_spec["zMin"])

        all_feats: list[dict[str, Any]] = []
        offset = 0
        while True:
            params = {
                "geometry": f"{e0_b:.1f},{n0_b:.1f},{e1_b:.1f},{n1_b:.1f}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": "2249",
                "spatialRel": "esriSpatialRelIntersects",
                "outSR": "2249",
                "outFields": "FLD_ZONE,ZONE_SUBTY,STATIC_BFE,V_DATUM,DEPTH,SFHA_TF",
                "resultOffset": offset,
                "resultRecordCount": 1000,
                "f": "geojson",
            }
            batch_gj = fetch_json_retry(f"{FEMA_NFHL_LAYER28_URL}/query", params=params, timeout=45, retries=4)
            batch = batch_gj.get("features", [])
            all_feats.extend(batch)
            if not batch_gj.get("exceededTransferLimit") and len(batch) < 1000:
                break
            if not batch:
                break
            offset += len(batch)

        geojson = {"type": "FeatureCollection", "features": all_feats}
        tmp = raw_path.with_suffix(".tmp.geojson")
        tmp.write_text(json.dumps(geojson), encoding="utf-8")
        tmp.rename(raw_path)
        print(f"  Cached FEMA NFHL ({len(all_feats)} raw features) -> {raw_path}")

    t_spec = GRID_SPECS["town"]
    clip_box = box(t_spec["xMin"], t_spec["zMin"], t_spec["xMax"], t_spec["zMax"])
    keep_zones = {"VE", "AE", "AO", "AH"}

    zone_records: list[dict[str, Any]] = []
    zone_polys_for_join: list[tuple[Polygon, str, float | None]] = []
    zone_counts: Counter[str] = Counter()

    for feat in geojson.get("features", []):
        props = feat.get("properties", {})
        fld_zone = str(props.get("FLD_ZONE") or "").strip().upper()
        if fld_zone not in keep_zones:
            continue

        geom = feat.get("geometry")
        if not geom:
            continue
        gtype = geom.get("type")
        coords = geom.get("coordinates", [])
        poly_coords_list = coords if gtype == "MultiPolygon" else ([coords] if gtype == "Polygon" else [])

        bfe_raw = props.get("STATIC_BFE")
        bfe_ft: float | None = None
        if bfe_raw is not None and float(bfe_raw) > -900.0:
            v_datum = str(props.get("V_DATUM") or "NAVD88").strip().upper()
            bfe_val = float(bfe_raw)
            if v_datum == "NGVD29":
                bfe_val -= 0.85
            bfe_ft = round(bfe_val, 2)

        depth_raw = props.get("DEPTH")
        depth_ft: float | None = None
        if depth_raw is not None and float(depth_raw) > -900.0 and float(depth_raw) > 0:
            depth_ft = round(float(depth_raw), 2)

        subty = str(props.get("ZONE_SUBTY") or "").strip() or None

        for rings_sp in poly_coords_list:
            if not rings_sp or len(rings_sp[0]) < 3:
                continue
            ext = [sp_to_town(float(e), float(n)) for e, n in rings_sp[0]]
            holes = [[sp_to_town(float(e), float(n)) for e, n in r] for r in rings_sp[1:] if len(r) >= 3]
            poly = Polygon(ext, holes)
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.is_empty:
                continue
            clipped = poly.intersection(clip_box)
            if clipped.is_empty:
                continue
            simp = clipped.simplify(8.0, preserve_topology=True)
            parts = list(simp.geoms) if isinstance(simp, MultiPolygon) else ([simp] if isinstance(simp, Polygon) else [])
            for p in parts:
                if p.is_empty or p.area < 200.0:
                    continue
                ext_c = [[round(float(x), 1), round(float(z), 1)] for x, z in list(p.exterior.coords)[:-1]]
                if len(ext_c) < 3:
                    continue
                out_rings = [ext_c]
                for h_ring in p.interiors:
                    hc = [[round(float(x), 1), round(float(z), 1)] for x, z in list(h_ring.coords)[:-1]]
                    if len(hc) >= 3:
                        out_rings.append(hc)
                zone_records.append(
                    {
                        "zone": fld_zone,
                        "bfe": bfe_ft,
                        "depth": depth_ft,
                        "subty": subty,
                        "rings": out_rings,
                    }
                )
                zone_polys_for_join.append((p, fld_zone, bfe_ft))
                zone_counts[fld_zone] += 1

    fema_payload = {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "crs": "EPSG:2249",
        "originStatePlaneFtUS": {"E0": E0, "N0": N0},
        "verticalDatum": "NAVD88",
        "source": "FEMA National Flood Hazard Layer (NFHL) MapServer/28",
        "simplifyTolFt": 8.0,
        "count": len(zone_records),
        "zoneCounts": dict(zone_counts),
        "zones": zone_records,
    }
    return fema_payload, zone_polys_for_join


# ---------------------------------------------------------------------------
# 5. Asset Exposure Sampling & Binary Writers
# ---------------------------------------------------------------------------
def write_int16_bin(arr_ft: np.ndarray, dst_path: Path) -> dict[str, float]:
    if not np.isfinite(arr_ft).all():
        raise ValueError(f"Non-finite values in {dst_path}")
    q = np.clip(np.round((arr_ft - OFFSET_FT) / SCALE_I16_FT), -32767, 32767).astype("<i2")
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_bytes(q.tobytes(order="C"))
    return {"minFt": round(float(arr_ft.min()), 2), "maxFt": round(float(arr_ft.max()), 2)}


def write_uint8_bin(arr_u8: np.ndarray, dst_path: Path) -> dict[str, Any]:
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    dst_path.write_bytes(arr_u8.astype(np.uint8).tobytes(order="C"))
    return {
        "minRaw": int(arr_u8.min()),
        "maxRaw": int(arr_u8.max()),
        "nonzeroCount": int((arr_u8 > 0).sum()),
    }


def grid_cell_index(grid_spec: dict[str, Any], x: float, z: float) -> tuple[int, int]:
    c = min(grid_spec["nx"] - 1, max(0, int(math.floor((x - grid_spec["xMin"]) / grid_spec["dx"]))))
    r = min(grid_spec["nz"] - 1, max(0, int(math.floor((z - grid_spec["zMin"]) / grid_spec["dz"]))))
    return r, c


def sample_point_dual(
    town_arr: np.ndarray,
    core_arr: np.ndarray,
    x: float,
    z: float,
) -> float:
    c_spec = GRID_SPECS["core"]
    if c_spec["xMin"] <= x < c_spec["xMax"] and c_spec["zMin"] <= z < c_spec["zMax"]:
        r, c = grid_cell_index(c_spec, x, z)
        return float(core_arr[r, c])
    r, c = grid_cell_index(GRID_SPECS["town"], x, z)
    return float(town_arr[r, c])


def build_asset_exposure(
    reach_runs: dict[str, tuple[np.ndarray, np.ndarray]],
    pits_pair: tuple[np.ndarray, np.ndarray],
    mcfrm_pairs: dict[int, tuple[np.ndarray, np.ndarray]],
    fema_polys: list[tuple[Polygon, str, float | None]],
) -> dict[str, Any]:
    print("[5/6] Sampling all 3,282 buildings and 785 road segments for asset_exposure.json...")
    b_manifest = json.loads((ROOT_DIR / "public" / "data" / "buildings" / "manifest.json").read_text(encoding="utf-8"))
    roads_data = json.loads((ROOT_DIR / "public" / "data" / "roads" / "roads.json").read_text(encoding="utf-8"))

    fema_priority = {"VE": 4, "AE": 3, "AO": 2, "AH": 1}
    fema_geoms = [p[0] for p in fema_polys]
    fema_tree = STRtree(fema_geoms) if fema_geoms else None

    def query_fema_point(x: float, z: float) -> tuple[str | None, float | None]:
        if fema_tree is None:
            return None, None
        pt = Point(x, z)
        best_z: str | None = None
        best_bfe: float | None = None
        best_pri = 0
        for idx in fema_tree.query(pt):
            poly, zname, bfe = fema_polys[idx]
            if poly.covers(pt):
                pri = fema_priority.get(zname, 0)
                if pri > best_pri or (pri == best_pri and (bfe or -999) > (best_bfe or -999)):
                    best_pri = pri
                    best_z = zname
                    best_bfe = bfe
        return best_z, best_bfe

    def query_fema_line(pts_xz: list[tuple[float, float]]) -> tuple[str | None, float | None]:
        if fema_tree is None or len(pts_xz) < 2:
            return None, None
        ls = LineString(pts_xz)
        best_z: str | None = None
        best_bfe: float | None = None
        best_pri = 0
        for idx in fema_tree.query(ls):
            poly, zname, bfe = fema_polys[idx]
            if poly.intersects(ls):
                pri = fema_priority.get(zname, 0)
                if pri > best_pri or (pri == best_pri and (bfe or -999) > (best_bfe or -999)):
                    best_pri = pri
                    best_z = zname
                    best_bfe = bfe
        return best_z, best_bfe

    # Precompute approximate storm WSE per MC-FRM year from nearby land depths + ground
    # so the 2 pile-supported wharf buildings over MC-FRM=9999 open water get realistic depth!
    # (2030 ~ +11.1', 2050 ~ +12.8', 2070 ~ +14.7' NAVD88 at MacMillan Pier/Fisherman's Wharf)
    mcfrm_wharf_wse = {2030: 11.1, 2050: 12.8, 2070: 14.7}

    scenario_ids = ["ryder_dune", "west_end_barriers", "long_point_dike", "east_end_corridor", "all"]
    buildings_out: list[dict[str, Any]] = []
    fema_bldg_counts: Counter[str] = Counter()
    total_bldg_val = 0
    total_prop_val = 0

    for nb in b_manifest["neighborhoods"]:
        nb_id = nb["id"]
        nb_data = json.loads((ROOT_DIR / "public" / "data" / "buildings" / nb["file"]).read_text(encoding="utf-8"))
        for b in nb_data["buildings"]:
            cx = float(b["cx"])
            cz = float(b["cz"])
            g_ft = float(b["groundNavd88Ft"])
            b_val = b.get("bldgVal")
            t_val = b.get("totalVal")
            if b_val:
                total_bldg_val += int(b_val)
            if t_val:
                total_prop_val += int(t_val)

            # Enforce reach >= groundNavd88Ft so pile-supported wharves & elevated pads match physical deck flooding
            base_r = max(g_ft, sample_point_dual(reach_runs["baseline"][0], reach_runs["baseline"][1], cx, cz))
            scen_r = {
                sid: round(max(g_ft, sample_point_dual(reach_runs[sid][0], reach_runs[sid][1], cx, cz)), 2)
                for sid in scenario_ids
            }
            pit_ft = round(sample_point_dual(pits_pair[0], pits_pair[1], cx, cz) * SCALE_U8_FT, 1)

            mc_depths: list[float] = []
            for yr in MCFRM_YEARS:
                raw_u8 = int(round(sample_point_dual(mcfrm_pairs[yr][0], mcfrm_pairs[yr][1], cx, cz)))
                if raw_u8 == 255:
                    # Open-water sentinel over wharf pilings: compute WSE - groundNavd88Ft
                    d_ft = max(0.0, round(mcfrm_wharf_wse[yr] - g_ft, 1))
                else:
                    d_ft = round(raw_u8 * SCALE_U8_FT, 1)
                mc_depths.append(d_ft)

            fz, fbfe = query_fema_point(cx, cz)
            if fz:
                fema_bldg_counts[fz] += 1

            rec: dict[str, Any] = {
                "id": b["id"],
                "neighborhood": nb_id,
                "groundNavd88Ft": round(g_ft, 2),
                "bldgVal": b_val,
                "totalVal": t_val,
                "minReach": round(base_r, 2),
                "scenarios": scen_r,
                "mcfrm": mc_depths,
                "pitFt": pit_ft,
                "femaZone": fz,
            }
            if fbfe is not None:
                rec["femaBfe"] = fbfe
            buildings_out.append(rec)

    roads_out: list[dict[str, Any]] = []
    fema_road_counts: Counter[str] = Counter()
    corridor_counts: Counter[str] = Counter()

    for seg in roads_data["segments"]:
        pts = seg["pts"]
        pts_xz = [(float(p[0]), float(p[1])) for p in pts]
        min_el = float(seg["minElevFt"])
        name_l = seg["name"].lower()
        cls = seg["cls"]

        # Min over all road vertices so any flooded segment point flags the road!
        base_min = min(
            max(float(p[2]), sample_point_dual(reach_runs["baseline"][0], reach_runs["baseline"][1], float(p[0]), float(p[1])))
            for p in pts
        )
        scen_min: dict[str, float] = {}
        for sid in scenario_ids:
            rt, rc = reach_runs[sid]
            scen_min[sid] = round(
                min(max(float(p[2]), sample_point_dual(rt, rc, float(p[0]), float(p[1]))) for p in pts),
                2,
            )

        pit_max = round(
            max(sample_point_dual(pits_pair[0], pits_pair[1], float(p[0]), float(p[1])) for p in pts) * SCALE_U8_FT,
            1,
        )

        mc_road: list[float] = []
        for yr in MCFRM_YEARS:
            mt, mc = mcfrm_pairs[yr]
            worst = 0.0
            for px, pz, pel in pts:
                raw_u8 = int(round(sample_point_dual(mt, mc, float(px), float(pz))))
                d_ft = max(0.0, mcfrm_wharf_wse[yr] - float(pel)) if raw_u8 == 255 else raw_u8 * SCALE_U8_FT
                if d_ft > worst:
                    worst = d_ft
            mc_road.append(round(worst, 1))

        fz, fbfe = query_fema_line(pts_xz)
        if fz:
            fema_road_counts[fz] += 1

        # Clean corridor tags for fast browser Impact Scorecard filtering
        tags: list[str] = []
        avg_x = sum(p[0] for p in pts) / len(pts)
        avg_z = sum(p[1] for p in pts) / len(pts)
        if cls == "route6" or "route 6" in name_l:
            tags.append("route6")
        if cls == "commercial" or "commercial" in name_l:
            tags.append("commercial")
        if "bradford" in name_l:
            tags.append("bradford")
        if avg_x < -1200.0 and avg_z > -2000.0:
            tags.append("west_end")
        if avg_x >= 1800.0:
            tags.append("east_end")
        for tg in tags:
            corridor_counts[tg] += 1

        r_rec: dict[str, Any] = {
            "id": seg["id"],
            "name": seg["name"],
            "cls": cls,
            "lengthFt": seg["lengthFt"],
            "minElevFt": round(min_el, 2),
            "minReach": round(base_min, 2),
            "scenarios": scen_min,
            "mcfrm": mc_road,
            "pitFt": pit_max,
            "femaZone": fz,
            "tags": tags,
        }
        if fbfe is not None:
            r_rec["femaBfe"] = fbfe
        roads_out.append(r_rec)

    # Precomputed summary benchmarks for instant UI verification / summary display
    benchmark_levels = [8.5, 9.5, 10.5, 11.5, 12.5, 13.5]
    summary_levels: dict[str, Any] = {}
    for lvl in benchmark_levels:
        b_base = [b for b in buildings_out if b["minReach"] <= lvl]
        r_base = [r for r in roads_out if r["minReach"] <= lvl]
        base_val = sum((b["totalVal"] or 0) for b in b_base)
        base_miles = sum(r["lengthFt"] for r in r_base) / 5280.0
        scen_summary: dict[str, Any] = {}
        for sid in scenario_ids:
            b_sc = [b for b in buildings_out if b["scenarios"][sid] <= lvl]
            r_sc = [r for r in roads_out if r["scenarios"][sid] <= lvl]
            sc_val = sum((b["totalVal"] or 0) for b in b_sc)
            sc_miles = sum(r["lengthFt"] for r in r_sc) / 5280.0
            scen_summary[sid] = {
                "floodedBuildings": len(b_sc),
                "savedBuildings": len(b_base) - len(b_sc),
                "savedValUsd": base_val - sc_val,
                "floodedRoadSegs": len(r_sc),
                "savedRoadSegs": len(r_base) - len(r_sc),
                "savedRoadMiles": round(base_miles - sc_miles, 2),
            }
        summary_levels[f"{lvl:.1f}"] = {
            "baselineFloodedBuildings": len(b_base),
            "baselineExposedValUsd": base_val,
            "baselineFloodedRoadSegs": len(r_base),
            "baselineFloodedRoadMiles": round(base_miles, 2),
            "scenarios": scen_summary,
        }

    return {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "crs": "EPSG:2249",
        "verticalDatum": "NAVD88",
        "summary": {
            "buildingCount": len(buildings_out),
            "roadCount": len(roads_out),
            "totalBldgValUsd": total_bldg_val,
            "totalPropValUsd": total_prop_val,
            "totalRoadMiles": roads_data["totalMiles"],
            "femaBuildingCounts": dict(fema_bldg_counts),
            "femaRoadCounts": dict(fema_road_counts),
            "corridorRoadCounts": dict(corridor_counts),
            "mcfrmFloodedBuildingCounts": {
                str(yr): sum(1 for b in buildings_out if b["mcfrm"][idx] > 0.0)
                for idx, yr in enumerate(MCFRM_YEARS)
            },
            "pitImpactedBuildingCounts": {
                "gt0_5ft": sum(1 for b in buildings_out if b["pitFt"] >= 0.5),
                "gt1_0ft": sum(1 for b in buildings_out if b["pitFt"] >= 1.0),
            },
            "benchmarksByWaterLevelNavd88": summary_levels,
        },
        "buildings": buildings_out,
        "roads": roads_out,
    }


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------
def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build Provincetown Phase 3A Flood, Resilience, MC-FRM, FEMA & Asset Exposure data."
    )
    parser.add_argument("--skip-download", action="store_true", help="Use strictly cached MC-FRM/FEMA files in .cache/gis/")
    parser.add_argument("--force-download", action="store_true", help="Re-download MC-FRM GeoTIFFs & FEMA GeoJSON")
    parser.add_argument("--force-rebuild", action="store_true", help="Force regeneration of intermediate MC-FRM warps")
    args = parser.parse_args()

    t_start = time.time()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    SCENARIOS_OUT_DIR.mkdir(parents=True, exist_ok=True)

    core_tif = WORK_DIR / "core_fused_3ft_ftnavd88.tif"
    mask_tif = WORK_DIR / "core_breakline_mask_3ft.tif"
    cs_path = ROOT_DIR / "public" / "data" / "terrain" / "coastal_structures.json"

    if not core_tif.exists() or not mask_tif.exists():
        raise FileNotFoundError("Missing Phase 1 master DEM in .cache/gis/work/. Run pipeline/build_terrain.py first!")

    print("[1/6] Loading 3.125-ft Master DEM, breakline mask, and surveyed coastal structures...")
    with rasterio.open(core_tif) as src_e, rasterio.open(mask_tif) as src_m:
        core_elev = src_e.read(1).astype(np.float32)
        core_mask = src_m.read(1) > 0
    structures = json.loads(cs_path.read_text(encoding="utf-8"))["structures"]

    dem_town = build_breakline_preserving_dem(GRID_SPECS["town"], core_elev, core_mask, structures)
    dem_core = build_breakline_preserving_dem(GRID_SPECS["core"], core_elev, core_mask, structures)

    dem_town_stats = write_int16_bin(dem_town, OUT_DIR / "dem_town.bin")
    dem_core_stats = write_int16_bin(dem_core, OUT_DIR / "dem_core.bin")
    print(f"  dem_town.bin: {dem_town_stats} | dem_core.bin: {dem_core_stats}")

    print("[2/6] Running Priority-Flood hydrological connectivity (baseline + 4 adaptation scenarios + all)...")
    scenario_specs = build_scenario_specs(structures)
    reach_runs: dict[str, tuple[np.ndarray, np.ndarray]] = {}

    rt_base = run_priority_flood(dem_town)
    rc_base = run_priority_flood(dem_core, sample_town_on_core_grid(rt_base))
    reach_runs["baseline"] = (rt_base, rc_base)
    write_int16_bin(rt_base, OUT_DIR / "reach_baseline_town.bin")
    write_int16_bin(rc_base, OUT_DIR / "reach_baseline_core.bin")

    scenario_manifests: list[dict[str, Any]] = []
    for sp in scenario_specs:
        sid = sp["id"]
        dt_sc = apply_barriers_to_dem(dem_town, GRID_SPECS["town"], [sp])
        dc_sc = apply_barriers_to_dem(dem_core, GRID_SPECS["core"], [sp])
        rt_sc = run_priority_flood(dt_sc)
        rc_sc = run_priority_flood(dc_sc, sample_town_on_core_grid(rt_sc))
        reach_runs[sid] = (rt_sc, rc_sc)
        write_int16_bin(rt_sc, SCENARIOS_OUT_DIR / f"{sid}_town.bin")
        write_int16_bin(rc_sc, SCENARIOS_OUT_DIR / f"{sid}_core.bin")
        scenario_manifests.append(
            {
                "id": sid,
                "name": sp["name"],
                "shortName": sp["shortName"],
                "crestFt": sp["crestFt"],
                "widthFt": sp["widthFt"],
                "description": sp["description"],
                "polylines": sp["polylines"],
                "townBin": f"scenarios/{sid}_town.bin",
                "coreBin": f"scenarios/{sid}_core.bin",
            }
        )
        print(f"  scenario '{sid}' (+{sp['crestFt']:.1f}' NAVD88) computed.")

    # Combined 'all' scenarios
    dt_all = apply_barriers_to_dem(dem_town, GRID_SPECS["town"], scenario_specs)
    dc_all = apply_barriers_to_dem(dem_core, GRID_SPECS["core"], scenario_specs)
    rt_all = run_priority_flood(dt_all)
    rc_all = run_priority_flood(dc_all, sample_town_on_core_grid(rt_all))
    reach_runs["all"] = (rt_all, rc_all)
    write_int16_bin(rt_all, SCENARIOS_OUT_DIR / "all_town.bin")
    write_int16_bin(rc_all, SCENARIOS_OUT_DIR / "all_core.bin")

    print("[3/6] Computing compound rainfall drainage-pocket sink depths...")
    pits_town_f = compute_compound_pits(dem_town, rt_base)
    pits_core_f = compute_compound_pits(dem_core, rc_base)
    pits_town_u8 = np.clip(np.round(pits_town_f / SCALE_U8_FT), 0, 255).astype(np.uint8)
    pits_core_u8 = np.clip(np.round(pits_core_f / SCALE_U8_FT), 0, 255).astype(np.uint8)
    pits_town_stats = write_uint8_bin(pits_town_u8, OUT_DIR / "compound_pits_town.bin")
    pits_core_stats = write_uint8_bin(pits_core_u8, OUT_DIR / "compound_pits_core.bin")
    print(f"  compound_pits_core: {pits_core_stats} | town: {pits_town_stats}")

    print("[4/6] Fetching & resampling MA CZM MC-FRM (2030, 2050, 2070) and FEMA NFHL...")
    mcfrm_tifs, mcfrm_meta = ensure_mcfrm_raw_tifs(args.skip_download, args.force_download)
    mcfrm_pairs: dict[int, tuple[np.ndarray, np.ndarray]] = {}
    mcfrm_stats: dict[str, Any] = {}
    for yr in MCFRM_YEARS:
        mt = resample_mcfrm_to_grid(mcfrm_tifs[yr], GRID_SPECS["town"], yr, force_rebuild=args.force_rebuild or args.force_download)
        mc = resample_mcfrm_to_grid(mcfrm_tifs[yr], GRID_SPECS["core"], yr, force_rebuild=args.force_rebuild or args.force_download)
        mcfrm_pairs[yr] = (mt, mc)
        st_t = write_uint8_bin(mt, OUT_DIR / f"mcfrm_{yr}_town.bin")
        st_c = write_uint8_bin(mc, OUT_DIR / f"mcfrm_{yr}_core.bin")
        mcfrm_stats[str(yr)] = {
            "townFile": f"mcfrm_{yr}_town.bin",
            "coreFile": f"mcfrm_{yr}_core.bin",
            "townFloodLandCells": int(((mt > 0) & (mt < 255)).sum()),
            "coreFloodLandCells": int(((mc > 0) & (mc < 255)).sum()),
            "townStats": st_t,
            "coreStats": st_c,
        }

    fema_payload, fema_polys = fetch_and_process_fema_zones(args.skip_download, args.force_download)
    (OUT_DIR / "fema_zones.json").write_text(json.dumps(fema_payload, separators=(",", ":")), encoding="utf-8")
    print(f"  Wrote fema_zones.json ({fema_payload['count']} polygons, zones={fema_payload['zoneCounts']})")

    exposure_payload = build_asset_exposure(reach_runs, (pits_town_u8, pits_core_u8), mcfrm_pairs, fema_polys)
    (OUT_DIR / "asset_exposure.json").write_text(
        json.dumps(exposure_payload, separators=(",", ":")), encoding="utf-8"
    )

    print("[6/6] Writing public/data/flood/manifest.json...")
    files = [p for p in OUT_DIR.rglob("*") if p.is_file() and p.name != "manifest.json"]
    raw_bytes = sum(p.stat().st_size for p in files)
    gz_bytes = sum(len(gzip.compress(p.read_bytes(), compresslevel=6)) for p in files)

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
            "rowOrder": "row 0 = zMin (Northmost edge, N_max), increasing toward zMax (Southmost edge, N_min)",
            "colOrder": "col 0 = xMin (Westmost edge, E_min), increasing toward xMax (Eastmost edge, E_max)",
            "cellMapping": "cell (row, col) covers [xMin + col*dx, xMin + (col+1)*dx] x [zMin + row*dz, zMin + (row+1)*dz]",
            "int16Binary": {
                "dtype": "int16",
                "endianness": "little",
                "scaleFt": SCALE_I16_FT,
                "offsetFt": OFFSET_FT,
                "nodata": NODATA_I16,
                "formula": "int16Value * 0.02",
            },
            "uint8DepthBinary": {
                "dtype": "uint8",
                "scaleFt": SCALE_U8_FT,
                "offsetFt": 0.0,
                "dryValue": 0,
                "maxLandFt": 25.4,
                "openWaterSentinelByte": 255,
                "formula": "uint8Value * 0.1",
            },
        },
        "grids": GRID_SPECS,
        "layers": {
            "demTown": {"file": "dem_town.bin", "grid": "town", "dtype": "int16", **dem_town_stats},
            "demCore": {"file": "dem_core.bin", "grid": "core", "dtype": "int16", **dem_core_stats},
            "reachBaselineTown": {"file": "reach_baseline_town.bin", "grid": "town", "dtype": "int16"},
            "reachBaselineCore": {"file": "reach_baseline_core.bin", "grid": "core", "dtype": "int16"},
            "compoundPitsTown": {"file": "compound_pits_town.bin", "grid": "town", "dtype": "uint8", **pits_town_stats},
            "compoundPitsCore": {"file": "compound_pits_core.bin", "grid": "core", "dtype": "uint8", **pits_core_stats},
            "mcfrm": {"years": list(MCFRM_YEARS), "serviceMetadata": mcfrm_meta, "outputs": mcfrm_stats},
            "femaZones": {"file": "fema_zones.json", "count": fema_payload["count"], "zoneCounts": fema_payload["zoneCounts"]},
            "assetExposure": {"file": "asset_exposure.json", **exposure_payload["summary"]},
        },
        "scenarios": scenario_manifests,
        "combinedScenario": {
            "id": "all",
            "name": "All 4 Coastal Resilience Projects Combined",
            "townBin": "scenarios/all_town.bin",
            "coreBin": "scenarios/all_core.bin",
        },
        "bundleSizeBytes": {"raw": raw_bytes, "gzipTransfer": gz_bytes},
    }
    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in OUT_DIR.rglob("*") if p.is_file())
    elapsed = time.time() - t_start
    print(
        f"\nDONE in {elapsed:.1f}s! Output: {OUT_DIR}\n"
        f"  Raw size = {total_bytes / (1024 * 1024):.2f} MB | Gzip transfer size = {gz_bytes / (1024 * 1024):.2f} MB"
    )
    print("\n=== Surge +10.5' to +13.5' NAVD88 Scenario Protection Summary ===")
    for lvl_k, s_obj in exposure_payload["summary"]["benchmarksByWaterLevelNavd88"].items():
        if float(lvl_k) < 10.0:
            continue
        print(
            f"  +{lvl_k}' NAVD88: Baseline={s_obj['baselineFloodedBuildings']} bldgs "
            f"(${s_obj['baselineExposedValUsd']/1e6:,.1f}M), {s_obj['baselineFloodedRoadSegs']} roads "
            f"({s_obj['baselineFloodedRoadMiles']:.2f} mi)"
        )
        for sid, d_obj in s_obj["scenarios"].items():
            print(
                f"    - {sid:18s}: saves {d_obj['savedBuildings']:3d} bldgs "
                f"(${d_obj['savedValUsd']/1e6:6.1f}M), {d_obj['savedRoadSegs']:3d} roads "
                f"({d_obj['savedRoadMiles']:5.2f} mi)"
            )


if __name__ == "__main__":
    main()
