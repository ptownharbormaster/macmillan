#!/usr/bin/env python3
"""
Phase 3B (#5): Full-Harbor Marine & Waterfront Operations Open-Data Pipeline.

Caches raw downloads strictly under .cache/gis/marine/ (gitignored).

Reads:
  - .cache/gis/work/core_fused_3ft_ftnavd88.tif (3.125-ft USGS 3DEP + NOAA CUDEM + MacMillan CCS 2025)
  - .cache/gis/work/horizon_cudem_50ft.tif (NOAA CUDEM horizon extension in meters NAVD88 for Z > 10000 ft)
  - public/data/terrain/coastal_structures.json
  - public/data/buildings/landmarks.json
  - public/data/pier/macmillan_pier.json

Fetches & caches:
  - MassDEP Eelgrass Polygon Layer (ArcGIS REST FeatureServer/0, outSR=2249)

Generates compact runtime marine assets in public/data/marine/ aligned to the
Canonical Town World Frame (EPSG:2249 US Survey ft, +X East, +Y NAVD88 ft, -Z North):
  - harbor_bathy.bin  (256x256 little-endian Int16, scaleFt=0.02, X in [-10000, +8000], Z in [-4000, +14000])
  - manifest.json
  - eelgrass.json
  - navigation.json   (Aids to Navigation, 4 Mooring Fields w/ ~100 verified moorings, Harbor Fairway Splines)
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import sys
import time
from pathlib import Path
from typing import Any

try:
    import numpy as np
    import rasterio
    import requests
    from shapely.geometry import LineString, MultiPolygon, Point, Polygon, box, shape
    from shapely.ops import unary_union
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
MARINE_CACHE_DIR = CACHE_DIR / "marine"
OUT_DIR = ROOT_DIR / "public" / "data" / "marine"

E0 = 1013485.78
N0 = 2846356.57
S0 = 291.05
AZ_DEG = 129.2025
AZ_RAD = math.radians(AZ_DEG)
NAVD88_IN_MLW = 4.95
M_TO_FT = 3.280839895

GRID_NX = 256
GRID_NZ = 256
X_MIN = -10000.0
X_MAX = 8000.0
Z_MIN = -4000.0
Z_MAX = 14000.0
DX = (X_MAX - X_MIN) / GRID_NX  # 70.3125 ft
DZ = (Z_MAX - Z_MIN) / GRID_NZ  # 70.3125 ft
SCALE_FT = 0.02
OFFSET_FT = 0.0
NODATA_I16 = -32768

CORE_3FT_XMIN = -20000.0
CORE_3FT_ZMIN = -14000.0
CORE_3FT_RES = 3.125

EELGRASS_QUERY_URL = (
    "https://services1.arcgis.com/hGdibHYSPO59RG1h/arcgis/rest/services/Eelgrass_Pub3/FeatureServer/0/query"
)


def town_to_sp(x: float, z: float) -> tuple[float, float]:
    return E0 + x, N0 - z


def sp_to_town(e: float, n: float) -> tuple[float, float]:
    return e - E0, -(n - N0)


def pier_local_to_town(xp: float, zp: float) -> tuple[float, float]:
    dz = zp - S0
    return (
        -xp * math.cos(AZ_RAD) + dz * math.sin(AZ_RAD),
        -xp * math.sin(AZ_RAD) - dz * math.cos(AZ_RAD),
    )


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


# ---------------------------------------------------------------------------
# 1. Harbor Bathymetry Grid (256x256 Int16, scaleFt=0.02, NAVD88 ft)
# ---------------------------------------------------------------------------
def build_harbor_bathy() -> tuple[np.ndarray, dict[str, Any]]:
    core_tif = WORK_DIR / "core_fused_3ft_ftnavd88.tif"
    horizon_tif = WORK_DIR / "horizon_cudem_50ft.tif"
    if not core_tif.exists():
        raise FileNotFoundError(f"Missing {core_tif}. Run pipeline/build_terrain.py first.")
    if not horizon_tif.exists():
        raise FileNotFoundError(f"Missing {horizon_tif}. Run pipeline/build_terrain.py first.")

    print("[1/4] Sampling 256x256 harbor bathymetry from core_fused_3ft_ftnavd88.tif + CUDEM...")
    # Cell-centered coordinates x(col) = X_MIN + (col + 0.5)*DX, z(row) = Z_MIN + (row + 0.5)*DZ
    xs = X_MIN + (np.arange(GRID_NX, dtype=np.float64) + 0.5) * DX
    zs = Z_MIN + (np.arange(GRID_NZ, dtype=np.float64) + 0.5) * DZ

    elev_ft = np.zeros((GRID_NZ, GRID_NX), dtype=np.float32)

    with rasterio.open(core_tif) as src_core, rasterio.open(horizon_tif) as src_hor:
        # Read core window covering X in [-10050, +8050], Z in [-4050, +10000]
        c_win_c0 = max(0, int(math.floor((X_MIN - 50.0 - CORE_3FT_XMIN) / CORE_3FT_RES)))
        c_win_c1 = min(src_core.width, int(math.ceil((X_MAX + 50.0 - CORE_3FT_XMIN) / CORE_3FT_RES)) + 1)
        c_win_r0 = max(0, int(math.floor((Z_MIN - 50.0 - CORE_3FT_ZMIN) / CORE_3FT_RES)))
        c_win_r1 = src_core.height

        sub_core = src_core.read(
            1, window=rasterio.windows.Window(c_win_c0, c_win_r0, c_win_c1 - c_win_c0, c_win_r1 - c_win_r0)
        ).astype(np.float32)
        sub_core = np.where((sub_core == src_core.nodata) | (~np.isfinite(sub_core)), np.nan, sub_core)

        # Read horizon CUDEM (meters NAVD88) as full grid for Z > 9980 or fallback
        hor_m = src_hor.read(1).astype(np.float32)
        hor_valid = (hor_m != src_hor.nodata) & np.isfinite(hor_m)
        hor_ft = np.where(hor_valid, hor_m * M_TO_FT, -40.0).astype(np.float32)
        hor_x0 = src_hor.bounds.left - E0 + 25.0  # pixel center 0
        hor_z0 = -(src_hor.bounds.top - N0) + 25.0
        hor_res = 50.0

        def sample_horizon_bilinear(x: float, z: float) -> float:
            fx = max(0.0, min(src_hor.width - 1.0001, (x - hor_x0) / hor_res))
            fz = max(0.0, min(src_hor.height - 1.0001, (z - hor_z0) / hor_res))
            ix = min(src_hor.width - 2, int(math.floor(fx)))
            iz = min(src_hor.height - 2, int(math.floor(fz)))
            tx = fx - ix
            tz = fz - iz
            v = (
                (hor_ft[iz, ix] * (1.0 - tx) + hor_ft[iz, ix + 1] * tx) * (1.0 - tz)
                + (hor_ft[iz + 1, ix] * (1.0 - tx) + hor_ft[iz + 1, ix + 1] * tx) * tz
            )
            return float(v)

        half_span_px = int(round((0.45 * DX) / CORE_3FT_RES))  # ~10 px (~31 ft half-window)
        for r in range(GRID_NZ):
            z = float(zs[r])
            if z <= 9975.0:
                rc = int(round((z - CORE_3FT_ZMIN) / CORE_3FT_RES)) - c_win_r0
                rr0 = max(0, rc - half_span_px)
                rr1 = min(sub_core.shape[0], rc + half_span_px + 1)
                for c in range(GRID_NX):
                    x = float(xs[c])
                    cc = int(round((x - CORE_3FT_XMIN) / CORE_3FT_RES)) - c_win_c0
                    cc0 = max(0, cc - half_span_px)
                    cc1 = min(sub_core.shape[1], cc + half_span_px + 1)
                    patch = sub_core[rr0:rr1, cc0:cc1]
                    if np.isfinite(patch).any():
                        elev_ft[r, c] = float(np.nanmean(patch))
                    else:
                        elev_ft[r, c] = sample_horizon_bilinear(x, z)
            else:
                for c in range(GRID_NX):
                    elev_ft[r, c] = sample_horizon_bilinear(float(xs[c]), z)

    assert np.isfinite(elev_ft).all(), "Non-finite values in harbor_bathy!"

    q = np.clip(np.round((elev_ft - OFFSET_FT) / SCALE_FT), -32767, 32767).astype("<i2")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    bathy_path = OUT_DIR / "harbor_bathy.bin"
    bathy_path.write_bytes(q.tobytes(order="C"))

    stats = {
        "minFt": round(float(elev_ft.min()), 2),
        "maxFt": round(float(elev_ft.max()), 2),
        "bathyBytes": bathy_path.stat().st_size,
    }
    print(
        f"  Wrote {bathy_path.name}: {GRID_NX}x{GRID_NZ} Int16 ({stats['bathyBytes']:,} B), "
        f"range [{stats['minFt']}, {stats['maxFt']}] ft NAVD88"
    )
    return elev_ft, stats


def sample_bathy_bilinear(elev: np.ndarray, x: float, z: float) -> float:
    fx = max(0.0, min(GRID_NX - 1.0001, (x - X_MIN) / DX - 0.5))
    fz = max(0.0, min(GRID_NZ - 1.0001, (z - Z_MIN) / DZ - 0.5))
    ix = min(GRID_NX - 2, max(0, int(math.floor(fx))))
    iz = min(GRID_NZ - 2, max(0, int(math.floor(fz))))
    tx = fx - ix
    tz = fz - iz
    return float(
        (elev[iz, ix] * (1.0 - tx) + elev[iz, ix + 1] * tx) * (1.0 - tz)
        + (elev[iz + 1, ix] * (1.0 - tx) + elev[iz + 1, ix + 1] * tx) * tz
    )


def sample_bathy_min_neighborhood(elev: np.ndarray, x: float, z: float, radius_ft: float = 45.0) -> tuple[float, float]:
    """Return (min_elev, max_elev) in a small neighborhood around (x, z) to avoid shoal edge surprises."""
    vals = []
    for ox in (-radius_ft, 0.0, radius_ft):
        for oz in (-radius_ft, 0.0, radius_ft):
            vals.append(sample_bathy_bilinear(elev, x + ox, z + oz))
    return min(vals), max(vals)


# ---------------------------------------------------------------------------
# 2. MassDEP Eelgrass Layer (ArcGIS REST -> Simplified Town [X, Z] Polygons)
# ---------------------------------------------------------------------------
def build_eelgrass(skip_download: bool) -> dict[str, Any]:
    MARINE_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cache_path = MARINE_CACHE_DIR / "massdep_eelgrass_2249.geojson"

    if cache_path.exists() and cache_path.stat().st_size > 500:
        print(f"[2/4] Using cached MassDEP Eelgrass: {cache_path}")
        raw_gj = json.loads(cache_path.read_text(encoding="utf-8"))
    else:
        if skip_download:
            raise FileNotFoundError(f"Missing cached MassDEP Eelgrass (--skip-download): {cache_path}")
        print("[2/4] Fetching MassDEP Eelgrass polygons (EPSG:2249)...")
        e_min, n_min = town_to_sp(-16000.0, 14000.0)
        e_max, n_max = town_to_sp(10000.0, -10000.0)
        raw_gj = fetch_json_retry(
            EELGRASS_QUERY_URL,
            params={
                "where": "1=1",
                "geometry": f"{e_min:.1f},{n_min:.1f},{e_max:.1f},{n_max:.1f}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": "2249",
                "outSR": "2249",
                "spatialRel": "esriSpatialRelIntersects",
                "outFields": "OBJECTID,Shape__Area,Shape__Length",
                "f": "geojson",
            },
            timeout=30,
        )
        cache_path.write_text(json.dumps(raw_gj), encoding="utf-8")

    # Clip strictly to harbor & approaches domain with slight margin so Truro beds trim cleanly
    clip_box_town = box(X_MIN - 500.0, Z_MIN - 500.0, X_MAX + 500.0, Z_MAX + 500.0)

    def sp_geom_to_town(geom):
        if isinstance(geom, Polygon):
            ext = [sp_to_town(e, n) for e, n in geom.exterior.coords]
            holes = [[sp_to_town(e, n) for e, n in r.coords] for r in geom.interiors]
            return Polygon(ext, holes)
        if isinstance(geom, MultiPolygon):
            return MultiPolygon([sp_geom_to_town(g) for g in geom.geoms])
        return geom

    beds: list[dict[str, Any]] = []
    bed_idx = 0
    for feat in raw_gj.get("features", []):
        props = feat.get("properties") or {}
        oid = props.get("OBJECTID")
        g_sp = shape(feat["geometry"])
        g_town = sp_geom_to_town(g_sp).buffer(0)
        clipped = g_town.intersection(clip_box_town)
        if clipped.is_empty:
            continue
        geoms = list(clipped.geoms) if hasattr(clipped, "geoms") else [clipped]
        for poly in geoms:
            if not isinstance(poly, Polygon) or poly.area < 40000.0:
                continue
            simp = poly.simplify(14.0, preserve_topology=True)
            if simp.is_empty or simp.area < 40000.0:
                continue
            parts = list(simp.geoms) if hasattr(simp, "geoms") else [simp]
            for p in parts:
                if not isinstance(p, Polygon) or p.area < 40000.0:
                    continue
                ext_pts = [[round(float(x), 1), round(float(z), 1)] for x, z in list(p.exterior.coords)[:-1]]
                if len(ext_pts) < 3:
                    continue
                rings = [ext_pts]
                for hr in p.interiors:
                    h_pts = [[round(float(x), 1), round(float(z), 1)] for x, z in list(hr.coords)[:-1]]
                    if len(h_pts) >= 3:
                        rings.append(h_pts)
                c = p.representative_point()
                bed_idx += 1
                beds.append(
                    {
                        "id": f"eelgrass_{bed_idx}",
                        "objectId": oid,
                        "areaSqFt": round(float(p.area), 0),
                        "acres": round(float(p.area) / 43560.0, 2),
                        "centroidXZ": [round(float(c.x), 1), round(float(c.y), 1)],
                        "rings": rings,
                    }
                )

    total_acres = round(sum(b["acres"] for b in beds), 2)
    payload = {
        "version": 1,
        "source": "MassDEP Eelgrass Mapping (Eelgrass_Pub3 FeatureServer/0)",
        "crs": "EPSG:2249",
        "originStatePlaneFtUS": {"E0": E0, "N0": N0},
        "count": len(beds),
        "totalAcres": total_acres,
        "beds": beds,
    }
    out_path = OUT_DIR / "eelgrass.json"
    out_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print(f"  Wrote {out_path.name}: {len(beds)} polygons ({total_acres:.1f} acres), {out_path.stat().st_size:,} B")
    return payload


# ---------------------------------------------------------------------------
# 3. Navigation Aids, Mooring Fields & Fairway Splines
# ---------------------------------------------------------------------------
def build_navigation(elev_ft: np.ndarray) -> dict[str, Any]:
    print("[3/4] Generating verified Aids to Navigation, Mooring Fields & Fairway Splines...")
    cs_data = json.loads((ROOT_DIR / "public" / "data" / "terrain" / "coastal_structures.json").read_text(encoding="utf-8"))
    lm_data = json.loads((ROOT_DIR / "public" / "data" / "buildings" / "landmarks.json").read_text(encoding="utf-8"))
    pier_data = json.loads((ROOT_DIR / "public" / "data" / "pier" / "macmillan_pier.json").read_text(encoding="utf-8"))

    cs_by_id = {s["id"]: s for s in cs_data["structures"]}
    lm_by_id = {l["id"]: l for l in lm_data["landmarks"]}

    # Coastal structure endpoints in Town World XZ
    eb_pts = cs_by_id["harbor_breakwater"]["coordinatesTownXZ"]
    eb_west_tip = [round(0.5 * (eb_pts[0][0] + eb_pts[1][0]), 1), round(0.5 * (eb_pts[0][1] + eb_pts[1][1]), 1)]
    eb_east_tip = [round(0.5 * (eb_pts[3][0] + eb_pts[4][0]), 1), round(0.5 * (eb_pts[3][1] + eb_pts[4][1]), 1)]
    wb_pts = cs_by_id["west_end_breakwater"]["coordinatesTownXZ"]
    wb_north_tip = [round(wb_pts[0][0], 1), round(wb_pts[0][1], 1)]

    lp_lm = lm_by_id["long_point_light"]
    we_lm = lm_by_id["wood_end_light"]
    rp_lm = lm_by_id["race_point_light"]

    # Helper to compute light characteristic parameters
    def aid_bathy(x: float, z: float) -> float:
        return round(sample_bathy_bilinear(elev_ft, x, z), 2)

    nav_aids = [
        {
            "id": "long_point_light",
            "name": "Long Point Light",
            "kind": "lighthouse",
            "characteristic": "Fl G 4s",
            "color": "green",
            "colorHex": "#22c55e",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": round(lp_lm["townXYZ"][0], 2),
            "z": round(lp_lm["townXYZ"][2], 2),
            "focalNavd88Ft": round(lp_lm["groundNavd88Ft"] + 32.6, 2),
            "seabedNavd88Ft": round(lp_lm["groundNavd88Ft"], 2),
            "floating": False,
            "hasExistingLandmark": True,
            "uscgLlNr": "13140",
            "note": "Historic 1875 brick lighthouse at NE tip of Long Point Spit marking harbor entrance.",
        },
        {
            "id": "wood_end_light",
            "name": "Wood End Light",
            "kind": "lighthouse",
            "characteristic": "Fl R 10s",
            "color": "red",
            "colorHex": "#ef4444",
            "periodSec": 10.0,
            "flashPattern": [[0.0, 1.0]],
            "x": round(we_lm["townXYZ"][0], 2),
            "z": round(we_lm["townXYZ"][2], 2),
            "focalNavd88Ft": round(we_lm["groundNavd88Ft"] + 32.6, 2),
            "seabedNavd88Ft": round(we_lm["groundNavd88Ft"], 2),
            "floating": False,
            "hasExistingLandmark": True,
            "uscgLlNr": "13135",
            "note": "1872 square brick tower at southwest elbow of Long Point & Wood End Dike.",
        },
        {
            "id": "race_point_light",
            "name": "Race Point Light",
            "kind": "lighthouse",
            "characteristic": "Fl W 10s",
            "color": "white",
            "colorHex": "#fef9c3",
            "periodSec": 10.0,
            "flashPattern": [[0.0, 0.9]],
            "x": round(rp_lm["townXYZ"][0], 2),
            "z": round(rp_lm["townXYZ"][2], 2),
            "focalNavd88Ft": round(rp_lm["groundNavd88Ft"] + 37.9, 2),
            "seabedNavd88Ft": round(rp_lm["groundNavd88Ft"], 2),
            "floating": False,
            "hasExistingLandmark": True,
            "uscgLlNr": "13125",
            "note": "1876 cast-iron coastal tower on northwestern tip of Cape Cod.",
        },
        {
            "id": "east_brk_west_light",
            "name": "East Breakwater West Light",
            "kind": "breakwater_light",
            "characteristic": "Fl(2) R 5s",
            "color": "red",
            "colorHex": "#ef4444",
            "periodSec": 5.0,
            "flashPattern": [[0.0, 0.4], [1.0, 1.4]],
            "x": eb_west_tip[0],
            "z": eb_west_tip[1],
            "focalNavd88Ft": 24.5,
            "seabedNavd88Ft": 9.4,
            "floating": False,
            "hasExistingLandmark": False,
            "uscgLlNr": "13160",
            "note": "USACE Stone Breakwater West End Light (TR dayboard) guarding MacMillan Pier West Approach.",
        },
        {
            "id": "east_brk_east_light",
            "name": "East Breakwater East Light",
            "kind": "breakwater_light",
            "characteristic": "Fl G 2.5s",
            "color": "green",
            "colorHex": "#22c55e",
            "periodSec": 2.5,
            "flashPattern": [[0.0, 0.4]],
            "x": eb_east_tip[0],
            "z": eb_east_tip[1],
            "focalNavd88Ft": 24.5,
            "seabedNavd88Ft": 9.4,
            "floating": False,
            "hasExistingLandmark": False,
            "uscgLlNr": "13165",
            "note": "USACE Stone Breakwater East End Light (SG dayboard) marking East Entrance & East Basin.",
        },
        {
            "id": "west_end_brk_beacon",
            "name": "West End Breakwater Beacon",
            "kind": "beacon",
            "characteristic": "Fl W 4s",
            "color": "white",
            "colorHex": "#f8fafc",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": wb_north_tip[0],
            "z": wb_north_tip[1],
            "focalNavd88Ft": 21.5,
            "seabedNavd88Ft": 8.4,
            "floating": False,
            "hasExistingLandmark": False,
            "uscgLlNr": "13152",
            "note": "Granite causeway north head daybeacon & flashing white marker at West End Moors.",
        },
        # Verified Deep Channel Buoys (< -14 ft NAVD88)
        {
            "id": "buoy_g1",
            "name": "Provincetown Harbor Lighted Buoy G \"1\"",
            "shortLabel": "G \"1\"",
            "kind": "buoy_green",
            "characteristic": "Fl G 4s",
            "color": "green",
            "colorHex": "#22c55e",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": 5020.0,
            "z": 7320.0,
            "focalNavd88Ft": 11.5,
            "seabedNavd88Ft": aid_bathy(5020.0, 7320.0),
            "floating": True,
            "hasExistingLandmark": False,
            "uscgLlNr": "13142",
            "note": "Port-hand approach buoy off Long Point Shoal (Fl G 4s).",
        },
        {
            "id": "buoy_r2",
            "name": "Provincetown Harbor Lighted Buoy R \"2\"",
            "shortLabel": "R \"2\"",
            "kind": "buoy_red",
            "characteristic": "Fl R 4s",
            "color": "red",
            "colorHex": "#ef4444",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": 5650.0,
            "z": 6250.0,
            "focalNavd88Ft": 11.5,
            "seabedNavd88Ft": aid_bathy(5650.0, 6250.0),
            "floating": True,
            "hasExistingLandmark": False,
            "uscgLlNr": "13145",
            "note": "Starboard-hand channel entrance buoy off Long Point Light (Fl R 4s).",
        },
        {
            "id": "buoy_g3",
            "name": "Provincetown Harbor Lighted Buoy G \"3\"",
            "shortLabel": "G \"3\"",
            "kind": "buoy_green",
            "characteristic": "Fl G 4s",
            "color": "green",
            "colorHex": "#22c55e",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": 2820.0,
            "z": 3650.0,
            "focalNavd88Ft": 11.5,
            "seabedNavd88Ft": aid_bathy(2820.0, 3650.0),
            "floating": True,
            "hasExistingLandmark": False,
            "uscgLlNr": "13150",
            "note": "Port-hand inner harbor fairway buoy guiding toward MacMillan Pier (Fl G 4s).",
        },
        {
            "id": "buoy_r4",
            "name": "Provincetown Harbor Lighted Buoy R \"4\"",
            "shortLabel": "R \"4\"",
            "kind": "buoy_red",
            "characteristic": "Fl R 4s",
            "color": "red",
            "colorHex": "#ef4444",
            "periodSec": 4.0,
            "flashPattern": [[0.0, 0.45]],
            "x": 1180.0,
            "z": 2180.0,
            "focalNavd88Ft": 11.5,
            "seabedNavd88Ft": aid_bathy(1180.0, 2180.0),
            "floating": True,
            "hasExistingLandmark": False,
            "uscgLlNr": "13155",
            "note": "Starboard-hand fairway buoy south of East Breakwater West Light (Fl R 4s).",
        },
    ]

    for aid in nav_aids:
        if aid["kind"].startswith("buoy_"):
            assert aid["seabedNavd88Ft"] <= -14.0, (
                f"Channel buoy {aid['id']} at ({aid['x']}, {aid['z']}) depth {aid['seabedNavd88Ft']} >= -14 ft!"
            )

    # -----------------------------------------------------------------------
    # Harbor Fairway Splines (verified against harbor_bathy!)
    # -----------------------------------------------------------------------
    ferry_x, ferry_z = pier_local_to_town(-72.0, 1255.0)
    ww_x, ww_z = pier_local_to_town(-110.0, 585.0)
    tn_x, tn_z = pier_local_to_town(390.0, 948.0)
    ts_x, ts_z = pier_local_to_town(340.0, 1108.0)

    fairways = [
        {
            "id": "boston_ferry",
            "name": "Boston Fast Catamaran Ferry Fairway",
            "vesselId": "mv_provincetown_iv",
            "vesselName": "M/V Provincetown IV",
            "vesselType": "catamaran_ferry",
            "role": "High-Speed Boston – MacMillan Pier Ferry",
            "draftFt": 6.5,
            "lengthFt": 115.0,
            "beamFt": 32.0,
            "cruiseKt": 22.0,
            "harborKt": 9.5,
            "minRequiredNavd88Ft": -13.5,
            "waypoints": [
                [6900.0, 9200.0],
                [5850.0, 7100.0],
                [5380.0, 5550.0],
                [3400.0, 3800.0],
                [1550.0, 2400.0],
                [820.0, 2080.0],
                [580.0, 1450.0],
                [630.0, 860.0],
                [round(ferry_x, 1), round(ferry_z, 1)],
            ],
        },
        {
            "id": "whale_watch",
            "name": "Dolphin Fleet Whale Watch Route (5W)",
            "vesselId": "mv_dolphin_x",
            "vesselName": "M/V Dolphin X",
            "vesselType": "whale_watch",
            "role": "Stellwagen Bank Whale Watch Excursion",
            "draftFt": 7.0,
            "lengthFt": 105.0,
            "beamFt": 28.0,
            "cruiseKt": 16.5,
            "harborKt": 8.0,
            "minRequiredNavd88Ft": -13.5,
            "waypoints": [
                [240.0, 320.0],
                [430.0, 560.0],
                [600.0, 820.0],
                [620.0, 1320.0],
                [680.0, 1880.0],
                [1080.0, 2240.0],
                [2950.0, 3550.0],
                [5100.0, 5650.0],
                [5950.0, 7250.0],
                [7200.0, 9600.0],
            ],
        },
        {
            "id": "trawler_north",
            "name": "Commercial Trawler East Approach (North Finger)",
            "vesselId": "fv_cape_cod",
            "vesselName": "F/V Cape Cod",
            "vesselType": "trawler",
            "role": "Commercial Groundfish / Scallop Trawler",
            "draftFt": 10.5,
            "lengthFt": 68.0,
            "beamFt": 20.0,
            "cruiseKt": 10.5,
            "harborKt": 6.0,
            "minRequiredNavd88Ft": -12.0,
            "waypoints": [
                [4600.0, 800.0],
                [3300.0, -50.0],
                [2650.0, -360.0],
                [2380.0, -450.0],
                [2080.0, -310.0],
                [1740.0, 130.0],
                [1240.0, 310.0],
                [880.0, 210.0],
                [round(tn_x + 40.0, 1), round(tn_z - 20.0, 1)],
            ],
        },
        {
            "id": "trawler_south",
            "name": "Commercial Trawler West Approach (South Finger / T-Head)",
            "vesselId": "fv_pilgrim",
            "vesselName": "F/V Pilgrim",
            "vesselType": "trawler",
            "role": "Commercial Lobster & Dayboat Dragger",
            "draftFt": 9.5,
            "lengthFt": 62.0,
            "beamFt": 18.0,
            "cruiseKt": 10.0,
            "harborKt": 5.5,
            "minRequiredNavd88Ft": -13.5,
            "waypoints": [
                [4200.0, 4400.0],
                [2100.0, 2750.0],
                [1150.0, 2250.0],
                [740.0, 1750.0],
                [750.0, 950.0],
                [860.0, 480.0],
                [round(ts_x + 60.0, 1), round(ts_z + 20.0, 1)],
            ],
        },
        {
            "id": "harbor_launch",
            "name": "Harbor Launch & Flyer's Long Point Shuttle",
            "vesselId": "flyers_shuttle",
            "vesselName": "Flyer's Harbor Shuttle",
            "vesselType": "harbor_launch",
            "role": "Flyer's – Moorings – MacMillan – Long Point Launch",
            "draftFt": 3.5,
            "lengthFt": 30.0,
            "beamFt": 10.0,
            "cruiseKt": 11.0,
            "harborKt": 6.5,
            "minRequiredNavd88Ft": -3.5,
            "waypoints": [
                [-1620.0, 2150.0],
                [-1280.0, 2450.0],
                [-820.0, 2900.0],
                [-180.0, 1750.0],
                [340.0, 460.0],
                [590.0, 940.0],
                [690.0, 1720.0],
                [1180.0, 2250.0],
                [2850.0, 3850.0],
                [3920.0, 5650.0],
                [4120.0, 5940.0],
            ],
        },
    ]

    # Verify fairway spline depths and compute min seabed along each route
    fairway_lines: list[LineString] = []
    for fw in fairways:
        wps = fw["waypoints"]
        min_bed = 999.0
        max_bed = -999.0
        for i in range(len(wps) - 1):
            x0, z0 = wps[i]
            x1, z1 = wps[i + 1]
            dist = math.hypot(x1 - x0, z1 - z0)
            steps = max(2, int(math.ceil(dist / 40.0)))
            for k in range(steps + 1):
                t = k / steps
                px = x0 + (x1 - x0) * t
                pz = z0 + (z1 - z0) * t
                d = sample_bathy_bilinear(elev_ft, px, pz)
                min_bed = min(min_bed, d)
                max_bed = max(max_bed, d)
        fw["minSeabedNavd88Ft"] = round(min_bed, 2)
        fw["maxSeabedNavd88Ft"] = round(max_bed, 2)
        assert max_bed <= fw["minRequiredNavd88Ft"], (
            f"Fairway {fw['id']} hits shallow seabed {max_bed:.2f} ft > limit {fw['minRequiredNavd88Ft']:.2f} ft!"
        )
        fairway_lines.append(LineString(wps))
        print(f"  Fairway {fw['id']:15s}: seabed range [{min_bed:.1f}, {max_bed:.1f}] ft NAVD88 [OK]")

    # -----------------------------------------------------------------------
    # Coastal Structure & Pier Exclusion Geometry for Moorings
    # -----------------------------------------------------------------------
    exclusion_geoms: list[Any] = []
    for st in cs_data["structures"]:
        pts = st["coordinatesTownXZ"]
        if st["geometryType"] == "polygon" and len(pts) >= 3:
            exclusion_geoms.append(Polygon(pts).buffer(130.0))
        elif len(pts) >= 2:
            exclusion_geoms.append(LineString(pts).buffer(130.0))

    # Exclude MacMillan Pier & Marina & Wave Attenuator envelope
    pier_pts_local = [
        (-130.0, 0.0),
        (130.0, 0.0),
        (560.0, 580.0),
        (560.0, 1290.0),
        (-130.0, 1320.0),
    ]
    pier_poly_town = Polygon([pier_local_to_town(xp, zp) for xp, zp in pier_pts_local]).buffer(115.0)
    exclusion_geoms.append(pier_poly_town)

    # Exclude all fairways (150-ft half-width clearance)
    for fl in fairway_lines:
        exclusion_geoms.append(fl.buffer(150.0))

    exclusion_union = unary_union(exclusion_geoms)

    # -----------------------------------------------------------------------
    # 4 Harbor Mooring Fields (~95–110 individual moorings in -4 to -22 ft)
    # -----------------------------------------------------------------------
    mooring_fields = [
        {
            "id": "west_end_basin",
            "name": "West End Mooring Basin",
            "colorHex": "#38bdf8",
            "xRange": [-1650.0, -520.0],
            "zRange": [2650.0, 4450.0],
            "spacingFt": 152.0,
            "swingRadiusFt": 44.0,
            "maxDraftFt": 7.5,
            "targetCount": 28,
            "description": "Sheltered West End mooring field south of USCG Pier behind Long Point & West End Breakwater.",
        },
        {
            "id": "flyers_basin",
            "name": "Flyer's Mooring Basin",
            "colorHex": "#22d3ee",
            "xRange": [-1780.0, -780.0],
            "zRange": [1680.0, 2600.0],
            "spacingFt": 135.0,
            "swingRadiusFt": 38.0,
            "maxDraftFt": 5.5,
            "targetCount": 22,
            "description": "Nearshore shallow-draft recreational moorings off Flyer's Boatyard & Marine Railway.",
        },
        {
            "id": "macmillan_east_basin",
            "name": "MacMillan East Mooring Basin",
            "colorHex": "#2dd4bf",
            "xRange": [950.0, 2120.0],
            "zRange": [-620.0, 1180.0],
            "spacingFt": 165.0,
            "swingRadiusFt": 48.0,
            "maxDraftFt": 10.0,
            "targetCount": 28,
            "description": "Protected town & transient moorings inside the USACE East Breakwater & MacMillan Wave Attenuator.",
        },
        {
            "id": "east_end_basin",
            "name": "East End Harbor Basin",
            "colorHex": "#a78bfa",
            "xRange": [2420.0, 4250.0],
            "zRange": [-1950.0, -150.0],
            "spacingFt": 175.0,
            "swingRadiusFt": 50.0,
            "maxDraftFt": 9.5,
            "targetCount": 26,
            "description": "East End waterfront mooring field east of the USACE Harbor Breakwater.",
        },
    ]

    rng = np.random.default_rng(4205)
    moorings: list[dict[str, Any]] = []
    vessel_mix = [
        "Sailboat 32'",
        "Sloop 38'",
        "Center Console 26'",
        "Lobster Boat 36'",
        "Catboat 24'",
        "Downeast Cruiser 34'",
        "Ketch 42'",
        "Tuna Skiff 28'",
    ]
    statuses = ["Town Permit", "Town Permit", "Town Permit", "Transient / Guest"]

    for f_idx, fld in enumerate(mooring_fields):
        x0, x1 = fld["xRange"]
        z0, z1 = fld["zRange"]
        sp = fld["spacingFt"]
        candidates: list[tuple[float, float, float]] = []

        row_i = 0
        z = z0
        while z <= z1:
            x_off = (0.5 * sp) if (row_i % 2 == 1) else 0.0
            x = x0 + x_off
            while x <= x1:
                jx = float(x + rng.uniform(-14.0, 14.0))
                jz = float(z + rng.uniform(-14.0, 14.0))
                pt = Point(jx, jz)
                if not exclusion_union.contains(pt):
                    bed = sample_bathy_bilinear(elev_ft, jx, jz)
                    min_n, max_n = sample_bathy_min_neighborhood(elev_ft, jx, jz, fld["swingRadiusFt"])
                    # Strict navigable depth filter: [-22, -4] ft NAVD88 and neighborhood max <= -3.0 ft
                    if -22.0 <= bed <= -4.0 and max_n <= -3.0 and min_n >= -23.5:
                        # Ensure no overlap with previously accepted moorings
                        if all(math.hypot(jx - m["x"], jz - m["z"]) >= sp * 0.85 for m in moorings):
                            candidates.append((jx, jz, bed))
                x += sp
            z += sp * 0.88
            row_i += 1

        # Select up to targetCount evenly spaced across candidates
        if len(candidates) > fld["targetCount"]:
            idxs = np.linspace(0, len(candidates) - 1, fld["targetCount"], dtype=int)
            selected = [candidates[int(k)] for k in idxs]
        else:
            selected = candidates

        prefix = ["WE", "FB", "ME", "EE"][f_idx]
        fld_count = 0
        for m_i, (mx, mz, mbed) in enumerate(selected, start=1):
            sw = round(float(fld["swingRadiusFt"] + rng.uniform(-4.0, 5.0)), 1)
            sw = max(35.0, min(55.0, sw))
            max_draft = round(min(fld["maxDraftFt"], max(3.5, abs(mbed) * 0.65)), 1)
            moorings.append(
                {
                    "id": f"{fld['id']}_{m_i:02d}",
                    "code": f"{prefix}-{m_i:02d}",
                    "fieldId": fld["id"],
                    "fieldName": fld["name"],
                    "x": round(mx, 1),
                    "z": round(mz, 1),
                    "seabedNavd88Ft": round(mbed, 2),
                    "swingRadiusFt": sw,
                    "maxDraftFt": max_draft,
                    "status": statuses[(m_i + f_idx) % len(statuses)],
                    "vesselType": vessel_mix[(m_i * 3 + f_idx) % len(vessel_mix)],
                }
            )
            fld_count += 1
        fld["mooringCount"] = fld_count
        print(f"  Mooring Field {fld['name']:28s}: {fld_count} moorings placed")

    assert 80 <= len(moorings) <= 120, f"Mooring count {len(moorings)} outside target 80..120!"

    payload = {
        "version": 1,
        "crs": "EPSG:2249",
        "originStatePlaneFtUS": {"E0": E0, "N0": N0},
        "navd88InMlwFt": NAVD88_IN_MLW,
        "navAids": nav_aids,
        "mooringFields": mooring_fields,
        "moorings": moorings,
        "fairways": fairways,
    }
    out_path = OUT_DIR / "navigation.json"
    out_path.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
    print(
        f"  Wrote {out_path.name}: {len(nav_aids)} navAids, {len(moorings)} moorings, "
        f"{len(fairways)} fairways ({out_path.stat().st_size:,} B)"
    )
    return payload


# ---------------------------------------------------------------------------
# 4. Marine Manifest
# ---------------------------------------------------------------------------
def write_manifest(
    bathy_stats: dict[str, Any],
    eelgrass_data: dict[str, Any],
    nav_data: dict[str, Any],
) -> None:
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
            "rowOrder": "row 0 = zMin (Northmost edge), increasing toward zMax (Southmost edge)",
            "colOrder": "col 0 = xMin (Westmost edge), increasing toward xMax (Eastmost edge)",
            "cellSampling": "cell-centered: x(col) = xMin + (col + 0.5)*dx, z(row) = zMin + (row + 0.5)*dz",
        },
        "harborBathy": {
            "file": "harbor_bathy.bin",
            "dtype": "int16",
            "endianness": "little",
            "scaleFt": SCALE_FT,
            "offsetFt": OFFSET_FT,
            "nodata": NODATA_I16,
            "nx": GRID_NX,
            "nz": GRID_NZ,
            "dx": DX,
            "dz": DZ,
            "bounds": {
                "xMin": X_MIN,
                "xMax": X_MAX,
                "zMin": Z_MIN,
                "zMax": Z_MAX,
            },
            "minFt": bathy_stats["minFt"],
            "maxFt": bathy_stats["maxFt"],
        },
        "layers": {
            "eelgrass": {
                "file": "eelgrass.json",
                "count": eelgrass_data["count"],
                "totalAcres": eelgrass_data["totalAcres"],
            },
            "navigation": {
                "file": "navigation.json",
                "navAidCount": len(nav_data["navAids"]),
                "mooringFieldCount": len(nav_data["mooringFields"]),
                "mooringCount": len(nav_data["moorings"]),
                "fairwayCount": len(nav_data["fairways"]),
            },
        },
    }
    m_path = OUT_DIR / "manifest.json"
    m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in OUT_DIR.rglob("*") if p.is_file())
    print(f"[4/4] Wrote {m_path.name}. Total public/data/marine/ = {total_bytes / 1024.0:.1f} KB")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Phase 3B Marine Layers")
    parser.add_argument("--skip-download", action="store_true", help="Require cached MassDEP Eelgrass GeoJSON")
    args = parser.parse_args()

    elev_ft, bathy_stats = build_harbor_bathy()
    eelgrass_data = build_eelgrass(skip_download=args.skip_download)
    nav_data = build_navigation(elev_ft)
    write_manifest(bathy_stats, eelgrass_data, nav_data)
    return 0


if __name__ == "__main__":
    sys.exit(main())
