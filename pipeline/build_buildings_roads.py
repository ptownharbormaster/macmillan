#!/usr/bin/env python3
"""
Phase 2 (#3) Step 2A: Provincetown Digital Twin Buildings, Parcels, Roads, Landmarks & Tree Canopy Pipeline.

Fetches, caches (.cache/gis/vectors/, .cache/gis/osm/), validates, and processes:
  1. MassGIS Building Structures (TOWN_ID=242, ~3,300 footprints)
  2. MassGIS Standardized Assessors' Parcels (TOWN_ID=242, ~4,955 parcel/condo records)
  3. MassDOT Roads (CITY=242) + OSM bike trails (Province Lands Bike Trail), one-ways,
     PVC Airport runway, town boundary, natural wetlands/beaches, and hero landmarks
  4. Reuses cached Phase 1 3.125-ft EPSG:2249 Master DEM (.cache/gis/work/core_fused_3ft_ftnavd88.tif),
     1m USGS clean LiDAR (.cache/gis/work/usgs_clean_mosaic.vrt), and MassGIS 2023 orthos
     (.cache/gis/work/ortho_z16_3857.tif)

Outputs compact runtime assets aligned to the Canonical Town World Frame (EPSG:2249 ftUS):
  - public/data/buildings/manifest.json, landmarks.json, search_index.json,
    and 5 neighborhood chunks (west_end.json, center.json, east_end.json, upland.json, seashore.json)
  - public/data/roads/roads.json
  - public/data/canopy/trees.bin & manifest.json
"""

from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import math
import os
import re
import struct
import subprocess
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

try:
    import numpy as np
    from PIL import Image, ImageDraw
    from pyproj import Transformer
    import rasterio
    import requests
    from scipy.ndimage import binary_dilation, binary_erosion
    from shapely.geometry import LineString, MultiPolygon, Point, Polygon
    from shapely.ops import unary_union
    from shapely.prepared import prep
    from shapely.strtree import STRtree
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
VECTOR_CACHE_DIR = CACHE_DIR / "vectors"
OSM_CACHE_DIR = CACHE_DIR / "osm"
WORK_DIR = CACHE_DIR / "work"

BLDG_OUT_DIR = ROOT_DIR / "public" / "data" / "buildings"
ROADS_OUT_DIR = ROOT_DIR / "public" / "data" / "roads"
CANOPY_OUT_DIR = ROOT_DIR / "public" / "data" / "canopy"

E0 = 1013485.78
N0 = 2846356.57
S0 = 291.05
AZ_DEG = 129.2025
AZ_RAD = math.radians(AZ_DEG)
COS_AZ = math.cos(AZ_RAD)
SIN_AZ = math.sin(AZ_RAD)
NAVD88_IN_MLW = 4.95
M_TO_FT = 3.280839895

CORE_X_MIN = -20000.0
CORE_X_MAX = 12000.0
CORE_Z_MIN = -14000.0
CORE_Z_MAX = 10000.0
CORE_RES_FT = 3.125

# MassGIS / MassDOT Endpoints
MASSGIS_BLDG_URL = (
    "https://services1.arcgis.com/hGdibHYSPO59RG1h/arcgis/rest/services/"
    "Building_Structures/FeatureServer/0/query"
)
MASSGIS_PARCEL_URL = (
    "https://services1.arcgis.com/hGdibHYSPO59RG1h/arcgis/rest/services/"
    "Massachusetts_Property_Tax_Parcels/FeatureServer/0/query"
)
MASSDOT_ROADS_URL = (
    "https://services1.arcgis.com/hGdibHYSPO59RG1h/arcgis/rest/services/"
    "MassDOTRoads_gdb/FeatureServer/0/query"
)

OVERPASS_MIRRORS = [
    "https://overpass.openstreetmap.fr/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
]

# MacMillan Pier hero insert mask in pier-local (east_offset, pier_s)
PIER_MASK_S_MIN = 0.0
PIER_MASK_S_MAX = 1350.0
PIER_MASK_EAST_MIN = -135.0
PIER_MASK_EAST_MAX = 400.0

# Provincetown bounding grid in EPSG:2249 (covers Race Point -> Truro border, Wood End -> North dunes)
TOWN_BBOX_2249 = (986000, 2828000, 1031000, 2867000)


def sp_to_town(e: float, n: float) -> tuple[float, float]:
    return float(e - E0), float(-(n - N0))


def town_to_sp(x: float, z: float) -> tuple[float, float]:
    return float(E0 + x), float(N0 - z)


def town_to_pier_local(x: float, z: float) -> tuple[float, float]:
    return float(-x * COS_AZ - z * SIN_AZ), float(S0 + x * SIN_AZ - z * COS_AZ)


def stable_hash_unit(key: str) -> float:
    digest = hashlib.md5(key.encode("utf-8")).digest()
    val = int.from_bytes(digest[:4], "little")
    return val / 0xFFFFFFFF


def title_street(s: str | None) -> str | None:
    if not s:
        return None
    cleaned = re.sub(r"\s+", " ", s.strip())
    if not cleaned:
        return None
    words = cleaned.split(" ")
    out = []
    for w in words:
        up = w.upper()
        if up in ("USCG", "PVC", "MA", "NE", "NW", "SE", "SW", "N", "S", "E", "W"):
            out.append(up)
        elif re.match(r"^\d+[A-Z]+$", up) and not up.endswith(("ST", "ND", "RD", "TH")):
            out.append(up)
        else:
            out.append(w.capitalize())
    return " ".join(out)


# ---------------------------------------------------------------------------
# Fetch & Cache Helpers (with retries, timeouts, and --skip-download support)
# ---------------------------------------------------------------------------
def _arcgis_query_with_retry(
    session: requests.Session,
    url: str,
    params: dict[str, Any],
    timeout: int = 30,
    retries: int = 3,
) -> dict:
    for attempt in range(retries):
        try:
            r = session.get(url, params=params, timeout=timeout)
            r.raise_for_status()
            data = r.json()
            if "error" in data:
                raise RuntimeError(f"ArcGIS error: {data['error']}")
            return data
        except Exception as exc:
            if attempt == retries - 1:
                raise RuntimeError(f"ArcGIS query failed {url}: {exc}") from exc
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError("Unreachable")


def fetch_arcgis_tiled(
    url: str,
    out_fields: str,
    where: str | None,
    cache_path: Path,
    skip_download: bool,
    grid_n: int = 3,
    force_download: bool = False,
) -> list[dict]:
    if cache_path.exists() and cache_path.stat().st_size > 1000 and not force_download:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        feats = data.get("features", [])
        print(f"  Using cached {cache_path.name} ({len(feats):,} features)")
        return feats

    if skip_download:
        raise FileNotFoundError(f"Missing cached vector file (--skip-download): {cache_path}")

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    x0_all, y0_all, x1_all, y1_all = TOWN_BBOX_2249
    xs = [x0_all + i * (x1_all - x0_all) / grid_n for i in range(grid_n + 1)]
    ys = [y0_all + j * (y1_all - y0_all) / grid_n for j in range(grid_n + 1)]
    bboxes = [(xs[i], ys[j], xs[i + 1], ys[j + 1]) for i in range(grid_n) for j in range(grid_n)]

    session = requests.Session()
    session.headers.update({"User-Agent": "ProvincetownDigitalTwin/1.0"})
    feats_by_oid: dict[int, dict] = {}

    for bx0, by0, bx1, by1 in bboxes:
        offset = 0
        while True:
            params: dict[str, Any] = {
                "geometry": f"{bx0:.1f},{by0:.1f},{bx1:.1f},{by1:.1f}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": "2249",
                "spatialRel": "esriSpatialRelIntersects",
                "outSR": "2249",
                "outFields": out_fields,
                "resultOffset": offset,
                "resultRecordCount": 1000,
                "f": "json",
            }
            if where:
                params["where"] = where
            d = _arcgis_query_with_retry(session, url, params, timeout=30, retries=3)
            batch = d.get("features", [])
            for feat in batch:
                oid = feat["attributes"]["OBJECTID"]
                feats_by_oid[oid] = feat
            if not d.get("exceededTransferLimit") and len(batch) < 1000:
                break
            if not batch:
                break
            offset += len(batch)

    feats = list(feats_by_oid.values())
    tmp = cache_path.with_suffix(".tmp.json")
    tmp.write_text(json.dumps({"features": feats}), encoding="utf-8")
    tmp.rename(cache_path)
    print(f"  Fetched & cached {cache_path.name} ({len(feats):,} features)")
    return feats


def fetch_parcels_direct_or_tiled(
    cache_path: Path,
    skip_download: bool,
    force_download: bool = False,
) -> list[dict]:
    if cache_path.exists() and cache_path.stat().st_size > 1000 and not force_download:
        data = json.loads(cache_path.read_text(encoding="utf-8"))
        feats = data.get("features", [])
        print(f"  Using cached {cache_path.name} ({len(feats):,} features)")
        return feats

    if skip_download:
        raise FileNotFoundError(f"Missing cached vector file (--skip-download): {cache_path}")

    out_fields = (
        "OBJECTID,LOC_ID,MAP_PAR_ID,POLY_TYPE,SITE_ADDR,ADDR_NUM,FULL_STR,"
        "USE_CODE,USE_DESC,ZONING,YEAR_BUILT,STORIES,STYLE,BLD_AREA,UNITS,"
        "BLDG_VAL,LAND_VAL,TOTAL_VAL,LOT_SIZE,TOWN_ID"
    )
    session = requests.Session()
    session.headers.update({"User-Agent": "ProvincetownDigitalTwin/1.0"})
    feats_by_oid: dict[int, dict] = {}
    try:
        offset = 0
        while True:
            params = {
                "where": "TOWN_ID=242",
                "outSR": "2249",
                "outFields": out_fields,
                "resultOffset": offset,
                "resultRecordCount": 1000,
                "f": "json",
            }
            d = _arcgis_query_with_retry(session, MASSGIS_PARCEL_URL, params, timeout=30, retries=3)
            batch = d.get("features", [])
            for feat in batch:
                feats_by_oid[feat["attributes"]["OBJECTID"]] = feat
            if not d.get("exceededTransferLimit") and len(batch) < 1000:
                break
            if not batch:
                break
            offset += len(batch)
        feats = list(feats_by_oid.values())
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp = cache_path.with_suffix(".tmp.json")
        tmp.write_text(json.dumps({"features": feats}), encoding="utf-8")
        tmp.rename(cache_path)
        print(f"  Fetched & cached {cache_path.name} ({len(feats):,} features)")
        return feats
    except Exception:
        print("  Direct parcel query failed, falling back to 3x3 spatial tiles...")
        return fetch_arcgis_tiled(
            MASSGIS_PARCEL_URL,
            out_fields,
            "TOWN_ID=242",
            cache_path,
            skip_download=False,
            grid_n=3,
            force_download=True,
        )


def fetch_overpass_cached(
    query: str,
    cache_path: Path,
    skip_download: bool,
    force_download: bool = False,
) -> dict:
    if cache_path.exists() and cache_path.stat().st_size > 2000 and not force_download:
        print(f"  Using cached {cache_path.name}")
        return json.loads(cache_path.read_text(encoding="utf-8"))

    if skip_download:
        raise FileNotFoundError(f"Missing cached OSM file (--skip-download): {cache_path}")

    cache_path.parent.mkdir(parents=True, exist_ok=True)
    session = requests.Session()
    session.headers.update({"User-Agent": "ProvincetownDigitalTwin/1.0"})

    for mirror in OVERPASS_MIRRORS:
        for attempt in range(2):
            try:
                r = session.post(mirror, data={"data": query}, timeout=35)
                if r.status_code == 200 and r.text.strip().startswith("{"):
                    data = r.json()
                    if data.get("elements"):
                        tmp = cache_path.with_suffix(".tmp.json")
                        tmp.write_text(r.text, encoding="utf-8")
                        tmp.rename(cache_path)
                        print(f"  Fetched & cached {cache_path.name} via {mirror} ({len(data['elements']):,} elements)")
                        return data
            except Exception:
                time.sleep(1.5 * (attempt + 1))

    raise RuntimeError(f"All Overpass mirrors failed for {cache_path.name}")


# ---------------------------------------------------------------------------
# Fast Elevation Sampler (3.125-ft Core Fused DEM + 1m USGS VRT fallback)
# ---------------------------------------------------------------------------
class ElevationSampler:
    def __init__(self) -> None:
        core_tif = WORK_DIR / "core_fused_3ft_ftnavd88.tif"
        usgs_vrt = WORK_DIR / "usgs_clean_mosaic.vrt"
        cudem_vrt = WORK_DIR / "cudem_mosaic.vrt"

        if not core_tif.exists():
            raise FileNotFoundError(
                f"Missing cached master DEM {core_tif}. Run pipeline/build_terrain.py first!"
            )

        with rasterio.open(core_tif) as src:
            self.core_arr = src.read(1).astype(np.float32)
            self.core_nodata = src.nodata if src.nodata is not None else -999999.0
            self.nx = src.width
            self.nz = src.height

        self.usgs_src = rasterio.open(usgs_vrt) if usgs_vrt.exists() else None
        self.cudem_src = rasterio.open(cudem_vrt) if cudem_vrt.exists() else None
        self.tr_2249_to_utm = Transformer.from_crs("EPSG:2249", "EPSG:26919", always_xy=True)
        self.tr_2249_to_nad83 = Transformer.from_crs("EPSG:2249", "EPSG:4269", always_xy=True)

    def close(self) -> None:
        if self.usgs_src is not None:
            self.usgs_src.close()
        if self.cudem_src is not None:
            self.cudem_src.close()

    def sample_points(self, pts_xz: list[tuple[float, float]]) -> list[float]:
        out: list[float] = []
        outside_idx: list[int] = []
        outside_sp: list[tuple[float, float]] = []

        for idx, (x, z) in enumerate(pts_xz):
            fx = (x - CORE_X_MIN) / CORE_RES_FT
            fz = (z - CORE_Z_MIN) / CORE_RES_FT
            if 0.0 <= fx <= self.nx - 1.0001 and 0.0 <= fz <= self.nz - 1.0001:
                ix = int(math.floor(fx))
                iz = int(math.floor(fz))
                tx = fx - ix
                tz = fz - iz
                v00 = float(self.core_arr[iz, ix])
                v10 = float(self.core_arr[iz, ix + 1])
                v01 = float(self.core_arr[iz + 1, ix])
                v11 = float(self.core_arr[iz + 1, ix + 1])
                vals = (v00, v10, v01, v11)
                if all(v != self.core_nodata and math.isfinite(v) for v in vals):
                    v = (v00 * (1.0 - tx) + v10 * tx) * (1.0 - tz) + (v01 * (1.0 - tx) + v11 * tx) * tz
                    out.append(v)
                    continue
            out.append(float("nan"))
            outside_idx.append(idx)
            outside_sp.append(town_to_sp(x, z))

        if outside_idx:
            # Fallback to 1m USGS LiDAR VRT (EPSG:26919, NAVD88 meters) then NOAA CUDEM VRT
            if self.usgs_src is not None:
                utm_pts = [self.tr_2249_to_utm.transform(e, n) for e, n in outside_sp]
                sampled = list(self.usgs_src.sample(utm_pts))
                u_nd = self.usgs_src.nodata
                still_idx = []
                still_sp = []
                for k, val_arr in enumerate(sampled):
                    v = float(val_arr[0])
                    if math.isfinite(v) and (u_nd is None or abs(v - u_nd) > 1e-3) and -500.0 < v < 500.0:
                        out[outside_idx[k]] = v * M_TO_FT
                    else:
                        still_idx.append(outside_idx[k])
                        still_sp.append(outside_sp[k])
                outside_idx, outside_sp = still_idx, still_sp

            if outside_idx and self.cudem_src is not None:
                ll_pts = [self.tr_2249_to_nad83.transform(e, n) for e, n in outside_sp]
                sampled = list(self.cudem_src.sample(ll_pts))
                c_nd = self.cudem_src.nodata
                for k, val_arr in enumerate(sampled):
                    v = float(val_arr[0])
                    if math.isfinite(v) and (c_nd is None or abs(v - c_nd) > 1e-3) and -500.0 < v < 500.0:
                        out[outside_idx[k]] = v * M_TO_FT
                    else:
                        out[outside_idx[k]] = 0.0

        # Final safety clamp (replace any unexpected NaN with 0.0)
        return [0.0 if not math.isfinite(v) else v for v in out]

    def sample_footprint(self, poly: Polygon) -> tuple[float, float]:
        """Return (groundMedianFt, groundMinFt) across footprint boundary & interior."""
        ext = list(poly.exterior.coords)
        pts: list[tuple[float, float]] = [(float(p[0]), float(p[1])) for p in ext[:-1]]
        # Densify long edges every 12 ft for accurate hillslope foundation grounding
        for i in range(len(ext) - 1):
            x0, z0 = ext[i]
            x1, z1 = ext[i + 1]
            L = math.hypot(x1 - x0, z1 - z0)
            if L > 14.0:
                n_sub = min(16, int(math.ceil(L / 12.0)))
                for k in range(1, n_sub):
                    t = k / n_sub
                    pts.append((x0 + t * (x1 - x0), z0 + t * (z1 - z0)))
        rp = poly.representative_point()
        pts.append((float(rp.x), float(rp.y)))
        c = poly.centroid
        pts.append((float(c.x), float(c.y)))
        vals = self.sample_points(pts)
        arr = np.array(vals, dtype=np.float64)
        return float(np.median(arr)), float(np.min(arr))


# ---------------------------------------------------------------------------
# OSM Geometry Reconstruction Helpers
# ---------------------------------------------------------------------------
def parse_osm_elements(osm_data: dict) -> tuple[dict[int, tuple[float, float]], dict[int, dict], list[dict]]:
    nodes: dict[int, tuple[float, float]] = {}
    ways: dict[int, dict] = {}
    rels: list[dict] = []
    for el in osm_data.get("elements", []):
        et = el.get("type")
        if et == "node":
            nodes[el["id"]] = (el["lat"], el["lon"])
        elif et == "way":
            ways[el["id"]] = el
        elif et == "relation":
            rels.append(el)
    return nodes, ways, rels


def build_multipolygon_from_osm_rings(
    rings_ll: list[list[tuple[float, float]]],
    tr_ll_to_2249: Transformer,
) -> Polygon | MultiPolygon | None:
    """Convert outer/inner OSM ring node lists (in lat,lon) into valid Town XZ Shapely geometry."""
    # Stitch open ring segments into closed rings
    unused = [list(r) for r in rings_ll if len(r) >= 2]
    closed_rings: list[list[tuple[float, float]]] = []
    while unused:
        cur = unused.pop(0)
        changed = True
        while changed and len(cur) >= 2 and cur[0] != cur[-1]:
            changed = False
            for idx, seg in enumerate(unused):
                if seg[0] == cur[-1]:
                    cur.extend(seg[1:])
                    unused.pop(idx)
                    changed = True
                    break
                elif seg[-1] == cur[-1]:
                    cur.extend(reversed(seg[:-1]))
                    unused.pop(idx)
                    changed = True
                    break
                elif seg[-1] == cur[0]:
                    cur = seg[:-1] + cur
                    unused.pop(idx)
                    changed = True
                    break
                elif seg[0] == cur[0]:
                    cur = list(reversed(seg[1:])) + cur
                    unused.pop(idx)
                    changed = True
                    break
        if len(cur) >= 3:
            pts_xz = [sp_to_town(*tr_ll_to_2249.transform(lon, lat)) for lat, lon in cur]
            closed_rings.append(pts_xz)

    if not closed_rings:
        return None
    polys = []
    for r in closed_rings:
        if len(r) < 3:
            continue
        p = Polygon(r)
        if not p.is_valid:
            p = p.buffer(0)
        if not p.is_empty:
            polys.append(p)
    if not polys:
        return None
    return unary_union(polys)


def extract_town_boundary_polygon(
    landcover_osm: dict,
    parcels_raw: list[dict],
    tr_ll_to_2249: Transformer,
) -> Polygon | MultiPolygon:
    nodes, ways, rels = parse_osm_elements(landcover_osm)
    for rel in rels:
        tags = rel.get("tags", {})
        if tags.get("boundary") == "administrative" and tags.get("name") == "Provincetown":
            outer_rings = []
            for m in rel.get("members", []):
                if m.get("type") == "way" and m.get("role", "outer") in ("outer", ""):
                    w = ways.get(m["ref"])
                    if w:
                        pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
                        if pts:
                            outer_rings.append(pts)
            geom = build_multipolygon_from_osm_rings(outer_rings, tr_ll_to_2249)
            if geom is not None and not geom.is_empty:
                # Buffer slightly (+25 ft) along shoreline while clipping Truro border strictly
                # Wait: Truro border is eastern edge, shoreline buffer prevents clipping coastal roads/dikes
                print(f"  Loaded Provincetown administrative boundary polygon (area={geom.area / 27878400:.2f} sq mi)")
                return geom

    # Fallback: union of Provincetown parcels + western Federal Seashore envelope
    polys = []
    seen = set()
    for p in parcels_raw:
        loc = p["attributes"]["LOC_ID"]
        if loc in seen:
            continue
        seen.add(loc)
        pts = [sp_to_town(e, n) for e, n in p["geometry"]["rings"][0]]
        if len(pts) >= 3:
            polys.append(Polygon(pts).buffer(0))
    return unary_union(polys).buffer(100.0)


# ---------------------------------------------------------------------------
# Parcel Aggregation & Spatial Join
# ---------------------------------------------------------------------------
def aggregate_parcels(parcels_raw: list[dict]) -> tuple[list[Polygon | MultiPolygon], list[dict]]:
    by_loc: dict[str, list[dict]] = defaultdict(list)
    for feat in parcels_raw:
        loc_id = feat["attributes"].get("LOC_ID") or f"OID_{feat['attributes']['OBJECTID']}"
        by_loc[loc_id].append(feat)

    geoms: list[Polygon | MultiPolygon] = []
    meta_list: list[dict] = []

    for loc_id, grp in by_loc.items():
        rings = grp[0].get("geometry", {}).get("rings", [])
        if not rings or len(rings[0]) < 3:
            continue
        ext = [sp_to_town(e, n) for e, n in rings[0]]
        holes = [[sp_to_town(e, n) for e, n in r] for r in rings[1:] if len(r) >= 3]
        poly = Polygon(ext, holes)
        if not poly.is_valid:
            poly = poly.buffer(0)
        if poly.is_empty:
            continue

        attrs = [g["attributes"] for g in grp]
        # Prefer improved building records over parking/vacant accessory rows when condo stack exists
        improved = [a for a in attrs if (a.get("BLD_AREA") or 0) > 0 and str(a.get("STORIES") or "0") != "0"]
        primary_pool = improved if improved else attrs

        # Pick primary record with largest BLD_AREA (tie-break: highest TOTAL_VAL)
        primary = max(
            primary_pool,
            key=lambda a: ((a.get("BLD_AREA") or 0), (a.get("TOTAL_VAL") or 0)),
        )

        # Clean address: if multiple condo units share ADDR_NUM + FULL_STR, build base building address
        addr_num = (primary.get("ADDR_NUM") or "").strip()
        full_str = (primary.get("FULL_STR") or "").strip()
        if len(attrs) > 1 and addr_num and full_str:
            addr = title_street(f"{addr_num} {full_str}")
        else:
            raw_addr = primary.get("SITE_ADDR") or (f"{addr_num} {full_str}".strip() if (addr_num or full_str) else None)
            addr = title_street(raw_addr)

        # Sum valuations across condo stack (filtering None)
        bldg_val = sum(int(a["BLDG_VAL"]) for a in attrs if a.get("BLDG_VAL") is not None)
        total_val = sum(int(a["TOTAL_VAL"]) for a in attrs if a.get("TOTAL_VAL") is not None)
        if not any(a.get("BLDG_VAL") is not None for a in attrs):
            bldg_val_out = None
        else:
            bldg_val_out = bldg_val
        if not any(a.get("TOTAL_VAL") is not None for a in attrs):
            total_val_out = None
        else:
            total_val_out = total_val

        # Clean use description (drop trailing ellipsis noise if any)
        use_desc = primary.get("USE_DESC")
        if use_desc:
            use_desc = use_desc.strip()

        # Sanitize stories
        st_raw = primary.get("STORIES")
        stories_val: float | None = None
        if st_raw is not None:
            try:
                sv = float(str(st_raw).strip())
                if sv > 0:
                    if sv >= 10.0:
                        # Handle known assessor typo like '25' for 2.5 (1 High Pole Hill Rd is masked anyway)
                        sv = sv / 10.0 if sv <= 45.0 else 2.5
                    stories_val = round(min(4.5, max(0.75, sv)), 2)
            except ValueError:
                stories_val = None

        yb_raw = primary.get("YEAR_BUILT")
        year_built = int(yb_raw) if yb_raw and 1650 <= int(yb_raw) <= 2030 else None

        units = len(improved) if len(attrs) > 1 and improved else (primary.get("UNITS") or None)

        geoms.append(poly)
        meta_list.append(
            {
                "locId": loc_id,
                "addr": addr,
                "useCode": str(primary.get("USE_CODE")).strip() if primary.get("USE_CODE") else None,
                "useDesc": use_desc,
                "zoning": str(primary.get("ZONING")).strip() if primary.get("ZONING") else None,
                "yearBuilt": year_built,
                "stories": stories_val,
                "style": str(primary.get("STYLE")).strip() if primary.get("STYLE") else None,
                "bldgVal": bldg_val_out,
                "totalVal": total_val_out,
                "units": int(units) if units else None,
            }
        )

    return geoms, meta_list


# ---------------------------------------------------------------------------
# Building Height & Roof Type Calibration
# ---------------------------------------------------------------------------
FLAT_STYLES = {
    "WAREHOUSE",
    "SUPERMARKET",
    "MINI-STORAGE",
    "COLD STORAGE",
    "TELEPHONE BLDG",
    "TRATMENT PLANT",
    "SERVICE GARAGE",
    "BATT ENCL BLDG",
    "STORAGE GARAGE",
    "BANK",
    "PROF. BUILDING",
    "OFFICE BUILDING",
    "SCHOOLS",
}
HIP_STYLES = {
    "RANCH",
    "RAISED RANCH",
    "SPLIT LEVEL",
    "HOTEL/MOTEL",
    "APARTMENTS",
    "CONDO C/I/M",
    "GOV BLDG",
    "ELDERLY HOUSING",
    "NURSING HOME",
    "CLUB/LODGE/HALL",
}


def calibrate_building_geometry(
    struct_id: str,
    area_sqft: float,
    poly: Polygon,
    parcel: dict | None,
) -> tuple[float, float, str]:
    """Derive realistic (eaveFt, ridgeFt, roofType) calibrated from STORIES, STYLE, USE_CODE, AREA_SQ_FT."""
    jitter = (stable_hash_unit(struct_id) - 0.5) * 0.8  # ±0.4 ft organic variation

    # Small accessory sheds & garages (< 300 sq ft) regardless of main parcel stories
    if area_sqft < 300.0:
        eave = 8.6 + min(0.9, area_sqft / 320.0) + jitter * 0.4
        eave = max(8.2, eave)
        roof_type = "shed" if area_sqft < 185.0 else "gable"
        ridge = eave + (2.4 if roof_type == "shed" else 3.4)
        return round(eave, 2), round(ridge, 2), roof_type

    style = (parcel.get("style") or "").upper() if parcel else ""
    use_code = (parcel.get("useCode") or "") if parcel else ""
    stories = parcel.get("stories") if parcel else None

    if not stories or stories <= 0:
        if area_sqft < 650.0:
            stories = 1.0
        elif area_sqft < 1400.0:
            stories = 1.5
        elif area_sqft < 3500.0:
            stories = 2.0
        else:
            stories = 2.5

    # If a small outbuilding (300..500 sq ft) sits on a 2.5-story lot, cap its effective stories
    if area_sqft < 480.0 and stories > 1.5:
        stories = 1.25

    # Determine roof type
    minx, minz, maxx, maxz = poly.bounds
    bw = max(1.0, maxx - minx)
    bh = max(1.0, maxz - minz)
    aspect = max(bw, bh) / min(bw, bh)

    if style in FLAT_STYLES or (
        use_code[:2] in ("31", "32", "33", "34", "39", "42", "45")
        and area_sqft > 2400.0
        and style not in ("ANTIQUE", "CAPE", "COLONIAL", "MU-ANTIQUE", "GUEST HSE/INN", "RESTAURANT", "CONDO")
    ):
        roof_type = "flat"
    elif style == "CONTEMPORARY" and area_sqft > 1600.0 and stories <= 2.2:
        roof_type = "shed" if aspect > 1.4 else "flat"
    elif style in HIP_STYLES or (style in ("COLONIAL", "CONDO") and aspect < 1.32 and area_sqft > 1900.0):
        roof_type = "hip"
    else:
        roof_type = "gable"

    # Calibrate eave height from stories
    # 1.0 -> ~11', 1.5 -> ~13', 2.0 -> ~19', 2.5 -> ~23', 3.0 -> ~27.5', 4.0 -> ~36'
    s = float(stories)
    if s <= 1.15:
        eave = 10.2 if "COTTAGE" in style else 11.0
    elif s <= 1.85:
        t = (s - 1.15) / 0.70
        eave = 11.5 + t * 3.2  # s=1.5 -> 13.1 ft
    elif s <= 2.25:
        t = (s - 1.85) / 0.40
        eave = 17.8 + t * 1.6  # s=2.0 -> 18.4..19.0 ft
    elif s <= 2.85:
        t = (s - 2.25) / 0.60
        eave = 21.2 + t * 3.6  # s=2.5 -> 22.7..23.3 ft
    else:
        eave = 27.5 + (min(4.0, s) - 3.0) * 8.5

    if roof_type == "flat" and s <= 1.5 and area_sqft > 2000.0:
        eave = max(eave, 13.5)

    eave = max(8.2, eave + jitter)

    # Calibrate ridge rise above eave
    span_est = min(bw, bh, math.sqrt(area_sqft))
    if roof_type == "flat":
        rise = 1.6 + min(1.4, span_est * 0.03)  # Parapet / roof crown (strictly ridgeFt > eaveFt)
    elif roof_type == "shed":
        rise = 3.2 + min(4.2, span_est * 0.14)
    elif roof_type == "hip":
        rise = 4.6 + min(4.5, span_est * 0.17)
    else:
        # Gable: Cape Cod 1-story (~6' rise -> 17'), 1.5-story (~8' -> 21'), 2-story (~8' -> 27'), 2.5-story (~9' -> 32')
        base_rise = 5.8 if s <= 1.15 else (7.8 if s <= 2.25 else 8.8)
        rise = base_rise + min(3.5, max(-0.8, (span_est - 22.0) * 0.12))

    ridge = eave + max(1.6, rise)
    return round(eave, 2), round(ridge, 2), roof_type


# ---------------------------------------------------------------------------
# Hero Landmarks Extraction & Verification
# ---------------------------------------------------------------------------
def build_hero_landmarks(
    osm_roads_lm: dict,
    bldg_feats: list[dict],
    parcel_geoms: list[Polygon | MultiPolygon],
    parcel_metas: list[dict],
    parcel_tree: STRtree,
    elev_sampler: ElevationSampler,
    tr_ll_to_2249: Transformer,
) -> tuple[list[dict], set[str]]:
    nodes, ways, _ = parse_osm_elements(osm_roads_lm)

    def way_town_poly(wid: int) -> list[list[float]] | None:
        w = ways.get(wid)
        if not w:
            return None
        pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in w.get("nodes", []) if nid in nodes]
        if len(pts) < 3:
            return None
        if pts[0] == pts[-1]:
            pts = pts[:-1]
        return [[round(x, 2), round(z, 2)] for x, z in pts]

    def way_town_line(wid: int) -> list[list[float]] | None:
        w = ways.get(wid)
        if not w:
            return None
        pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in w.get("nodes", []) if nid in nodes]
        return [[round(x, 2), round(z, 2)] for x, z in pts] if len(pts) >= 2 else None

    bldg_by_sid: dict[str, tuple[Polygon, dict]] = {}
    for feat in bldg_feats:
        sid = feat["attributes"]["STRUCT_ID"]
        ext = [sp_to_town(e, n) for e, n in feat["geometry"]["rings"][0]]
        poly = Polygon(ext).buffer(0)
        if not poly.is_empty:
            bldg_by_sid[sid] = (poly, feat["attributes"])

    def find_parcel_at(x: float, z: float) -> dict | None:
        pt = Point(x, z)
        for idx in parcel_tree.query(pt):
            if parcel_geoms[idx].contains(pt):
                return parcel_metas[idx]
        return None

    specs = [
        {
            "id": "pilgrim_monument",
            "name": "Pilgrim Monument",
            "category": "monument",
            "neighborhood": "center",
            "addr": "1 High Pole Hill Rd",
            "osmWayId": 164024699,
            "maskedStructIds": ["308548_867703"],
            "heightFt": 252.0,
            "description": "252-ft all-granite tower atop High Pole Hill (+90 ft NAVD88), tallest all-granite structure in the United States (1907–1910).",
        },
        {
            "id": "town_hall",
            "name": "Provincetown Town Hall",
            "category": "municipal",
            "neighborhood": "center",
            "addr": "260 Commercial St",
            "osmWayId": 164023890,
            "maskedStructIds": ["308638_867600"],
            "heightFt": 105.0,
            "description": "Historic Second Empire municipal hall & clock tower overlooking Ryder St & MacMillan Pier (built 1886).",
        },
        {
            "id": "public_library",
            "name": "Provincetown Public Library",
            "category": "municipal",
            "neighborhood": "center",
            "addr": "356 Commercial St",
            "osmWayId": 170530742,
            "maskedStructIds": ["308897_867853"],
            "heightFt": 72.0,
            "description": "Former Center Methodist Church (1860) housing a half-scale model of the schooner Rose Dorothea.",
        },
        {
            "id": "long_point_light",
            "name": "Long Point Light",
            "category": "lighthouse",
            "neighborhood": "seashore",
            "addr": "Long Point Spit",
            "osmWayId": 215750957,
            "maskedStructIds": ["310240_865610"],
            "heightFt": 39.4,
            "description": "Historic 1875 square brick lighthouse guarding the entrance to Provincetown Harbor (12 m focal height).",
        },
        {
            "id": "wood_end_light",
            "name": "Wood End Light",
            "category": "lighthouse",
            "neighborhood": "seashore",
            "addr": "Wood End Spit",
            "osmWayId": 713404902,
            "maskedStructIds": ["308206_864255"],
            "heightFt": 39.4,
            "description": "1872 square brick beacon at the southwest elbow of Long Point & Wood End Dike.",
        },
        {
            "id": "race_point_light",
            "name": "Race Point Light",
            "category": "lighthouse",
            "neighborhood": "seashore",
            "addr": "Race Point",
            "osmWayId": 161377452,
            "maskedStructIds": ["304026_868758"],
            "heightFt": 45.9,
            "description": "Cast-iron 1876 coastal tower at the northwestern tip of Cape Cod.",
        },
        {
            "id": "uscg_station_provincetown",
            "name": "USCG Station Provincetown",
            "category": "uscg",
            "neighborhood": "west_end",
            "addr": "125 Commercial St",
            "osmWayId": 215752631,
            "maskedStructIds": ["308301_866889"],
            "heightFt": 32.0,
            "description": "Active U.S. Coast Guard Search & Rescue Station behind USCG Pier in West End.",
        },
        {
            "id": "uscg_race_point",
            "name": "Race Point Coast Guard / Ranger Station",
            "category": "uscg",
            "neighborhood": "seashore",
            "addr": "200 Race Point Rd (Coast Guard Station Rd)",
            "osmWayId": 215754321,
            "maskedStructIds": ["305887_870619"],
            "heightFt": 24.0,
            "description": "Cape Cod National Seashore Race Point facility at Coast Guard Station Rd near historic USCG Race Point Life-Saving Station.",
        },
        {
            "id": "pvc_airport",
            "name": "Provincetown Municipal Airport (PVC)",
            "category": "airport",
            "neighborhood": "seashore",
            "addr": "176 Race Point Rd",
            "osmWayId": 106147541,
            "maskedStructIds": ["306180_870322"],
            "heightFt": 22.0,
            "runwayWayId": 32562604,
            "description": "Provincetown Municipal Airport (KPVC) Cape Air terminal and 3,500' x 100' Runway 07/25 surrounded by Province Lands.",
        },
        {
            "id": "wastewater_plant",
            "name": "Provincetown Wastewater Treatment Plant",
            "category": "utility",
            "neighborhood": "upland",
            "addr": "200 Route 6",
            "osmWayId": 1299618405,
            "maskedStructIds": ["307544_867793"],
            "heightFt": 26.0,
            "description": "Town of Provincetown municipal wastewater treatment facility off Route 6 / Shank Painter.",
        },
        {
            "id": "fire_station",
            "name": "Provincetown Fire Station HQ",
            "category": "safety",
            "neighborhood": "west_end",
            "addr": "25 Shank Painter Rd",
            "osmWayId": 192430580,
            "maskedStructIds": ["308137_867385"],
            "heightFt": 30.0,
            "description": "Provincetown Fire Department & EMS Headquarters at 25 Shank Painter Rd.",
        },
    ]

    landmarks: list[dict] = []
    all_masked_sids: set[str] = set()

    for sp in specs:
        primary_sid = sp["maskedStructIds"][0]
        if primary_sid in bldg_by_sid:
            bpoly, battr = bldg_by_sid[primary_sid]
            ground_med, ground_min = elev_sampler.sample_footprint(bpoly)
            c = bpoly.centroid
            cx, cz = float(c.x), float(c.y)
            footprint = [[round(float(p[0]), 2), round(float(p[1]), 2)] for p in list(bpoly.exterior.coords)[:-1]]
            area_sqft = float(battr.get("AREA_SQ_FT") or bpoly.area)
        else:
            fp = way_town_poly(sp["osmWayId"])
            if not fp:
                raise RuntimeError(f"Could not resolve geometry for landmark {sp['id']}")
            bpoly = Polygon(fp)
            ground_med, ground_min = elev_sampler.sample_footprint(bpoly)
            c = bpoly.centroid
            cx, cz = float(c.x), float(c.y)
            footprint = fp
            area_sqft = float(bpoly.area)

        for sid in sp["maskedStructIds"]:
            all_masked_sids.add(sid)

        e, n = town_to_sp(cx, cz)
        p_meta = find_parcel_at(cx, cz)

        rec: dict[str, Any] = {
            "id": sp["id"],
            "name": sp["name"],
            "category": sp["category"],
            "neighborhood": sp["neighborhood"],
            "addr": p_meta["addr"] if (p_meta and p_meta.get("addr")) else sp["addr"],
            "locId": p_meta["locId"] if p_meta else None,
            "maskedStructIds": sp["maskedStructIds"],
            "epsg2249": [round(e, 2), round(n, 2)],
            "townXYZ": [round(cx, 2), round(ground_med, 2), round(cz, 2)],
            "groundNavd88Ft": round(ground_med, 2),
            "groundMinFt": round(ground_min, 2),
            "heightFt": sp["heightFt"],
            "topNavd88Ft": round(ground_med + sp["heightFt"], 2),
            "areaSqFt": round(area_sqft, 1),
            "footprintXZ": footprint,
            "description": sp["description"],
        }

        if "runwayWayId" in sp:
            rw_pts = way_town_line(sp["runwayWayId"])
            if rw_pts:
                rw_elevs = elev_sampler.sample_points([(p[0], p[1]) for p in rw_pts])
                rw_3d = [[p[0], p[1], round(el, 2)] for p, el in zip(rw_pts, rw_elevs)]
                rec["runway"] = {
                    "ref": "07/25",
                    "widthFt": 100.0,
                    "lengthFt": round(
                        sum(
                            math.hypot(rw_pts[i + 1][0] - rw_pts[i][0], rw_pts[i + 1][1] - rw_pts[i][1])
                            for i in range(len(rw_pts) - 1)
                        ),
                        1,
                    ),
                    "pts": rw_3d,
                }

        landmarks.append(rec)

    return landmarks, all_masked_sids


# ---------------------------------------------------------------------------
# Neighborhood Partitioning
# ---------------------------------------------------------------------------
def build_route6_curve(roads_raw: list[dict]) -> tuple[np.ndarray, np.ndarray]:
    pts = []
    for r in roads_raw:
        if (r["attributes"].get("STREETNAME") or "") == "ROUTE 6":
            for e, n in r["geometry"]["paths"][0]:
                pts.append(sp_to_town(e, n))
    pts.sort(key=lambda p: p[0])
    by_x: dict[float, list[float]] = defaultdict(list)
    for x, z in pts:
        by_x[round(x, 1)].append(z)
    xs = sorted(by_x.keys())
    zs = [sum(by_x[x]) / len(by_x[x]) for x in xs]
    return np.array(xs, dtype=np.float64), np.array(zs, dtype=np.float64)


def assign_neighborhood(cx: float, cz: float, rt6_x: np.ndarray, rt6_z: np.ndarray) -> str:
    # Seashore: West of Race Point / Province Lands border, Long Point / Wood End spits, or NW dunes
    if cx < -4200.0 or cz > 5600.0 or (cx < -1000.0 and cz < -4500.0):
        return "seashore"
    z_rt6 = float(np.interp(cx, rt6_x, rt6_z))
    if cz < z_rt6 + 900.0:
        return "upland"
    if cx < -1200.0:
        return "west_end"
    if cx < 1800.0:
        return "center"
    return "east_end"


# ---------------------------------------------------------------------------
# Roads & Trails Processing
# ---------------------------------------------------------------------------
def densify_and_sample_line(
    pts_xz: list[tuple[float, float]],
    elev_sampler: ElevationSampler,
    max_step_ft: float = 45.0,
) -> tuple[list[list[float]], float, float, float]:
    """Densify polyline so terrain slopes are followed smoothly, and sample 1m DEM elevations."""
    dense: list[tuple[float, float]] = [pts_xz[0]]
    total_len = 0.0
    for i in range(len(pts_xz) - 1):
        x0, z0 = pts_xz[i]
        x1, z1 = pts_xz[i + 1]
        seg_len = math.hypot(x1 - x0, z1 - z0)
        if seg_len < 0.05:
            continue
        total_len += seg_len
        n_sub = max(1, int(math.ceil(seg_len / max_step_ft)))
        for k in range(1, n_sub + 1):
            t = k / n_sub
            dense.append((x0 + t * (x1 - x0), z0 + t * (z1 - z0)))

    if len(dense) < 2:
        dense = [pts_xz[0], pts_xz[-1]]
        total_len = math.hypot(pts_xz[-1][0] - pts_xz[0][0], pts_xz[-1][1] - pts_xz[0][1])

    elevs = elev_sampler.sample_points(dense)
    pts_3d = [[round(x, 1), round(z, 1), round(el, 2)] for (x, z), el in zip(dense, elevs)]
    return pts_3d, round(min(elevs), 2), round(max(elevs), 2), round(total_len, 1)


def process_roads(
    roads_raw: list[dict],
    osm_roads_lm: dict,
    town_poly: Polygon | MultiPolygon,
    elev_sampler: ElevationSampler,
    tr_ll_to_2249: Transformer,
) -> tuple[dict, list[tuple[LineString, float]]]:
    print("[3/5] Processing MassDOT roads + OSM bike trails + PVC Airport runway...")
    nodes, ways, _ = parse_osm_elements(osm_roads_lm)
    town_prep = prep(town_poly.buffer(30.0))

    # Build OSM one-way spatial index so we cross-verify oneway segments
    osm_oneway_lines: list[LineString] = []
    for wid, w in ways.items():
        tags = w.get("tags", {})
        if tags.get("oneway") in ("yes", "1", "-1") and "highway" in tags:
            pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in w.get("nodes", []) if nid in nodes]
            if len(pts) >= 2:
                osm_oneway_lines.append(LineString(pts))
    oneway_tree = STRtree(osm_oneway_lines) if osm_oneway_lines else None

    segments: list[dict] = []
    mask_lines: list[tuple[LineString, float]] = []

    # 1. MassDOT Roads (CITY=242)
    for feat in roads_raw:
        a = feat["attributes"]
        paths = feat.get("geometry", {}).get("paths", [])
        if not paths:
            continue
        raw_st = a.get("STREETNAME") or a.get("STREET_NAME")
        cls_code = a.get("CLASS")
        f_f_class = a.get("F_F_CLASS")
        facility = a.get("FACILITY")
        rt_num = a.get("RT_NUMBER")

        for path_idx, path in enumerate(paths):
            pts = [sp_to_town(e, n) for e, n in path]
            if len(pts) < 2:
                continue
            ls = LineString(pts)
            if ls.length < 4.0:
                continue

            # Exclude outer unpaved Seashore ORV beach/sand tracks (unnamed, FACILITY=None, outside town core)
            mid_pt = ls.interpolate(0.5, normalized=True)
            in_core = -5500.0 <= mid_pt.x <= 7500.0 and -3800.0 <= mid_pt.y <= 3800.0
            if not raw_st and facility is None and not in_core:
                continue

            # Exclude MacMillan Wharf roadway overlapping our 3D modeled pierDeck
            xp, zp = town_to_pier_local(mid_pt.x, mid_pt.y)
            if (raw_st or "").upper() == "MACMILLAN WHARF" or (
                15.0 <= zp <= 1350.0 and -90.0 <= xp <= 380.0
            ):
                continue

            if not town_prep.intersects(ls):
                continue

            # Classify segment
            st_upper = (raw_st or "").upper()
            if rt_num == "6" or st_upper == "ROUTE 6":
                cls = "route6"
            elif st_upper == "COMMERCIAL STREET":
                cls = "commercial"
            elif cls_code in (2, 3, 4) or f_f_class in (3, 4, 5) or rt_num == "6A":
                cls = "arterial"
            else:
                cls = "local"

            oneway = a.get("OPERATION") == 1
            if not oneway and oneway_tree is not None and raw_st:
                for cand_idx in oneway_tree.query(ls.buffer(15.0)):
                    ol = osm_oneway_lines[cand_idx]
                    if ol.distance(mid_pt) < 12.0 and ol.intersection(ls.buffer(14.0)).length > 0.55 * ls.length:
                        oneway = True
                        break

            surf_w = a.get("SURFACE_WD")
            if surf_w and float(surf_w) > 4.0:
                width_ft = float(surf_w)
            else:
                width_ft = {"route6": 34.0, "arterial": 24.0, "commercial": 22.0, "local": 16.0}[cls]

            pts_3d, min_el, max_el, length_ft = densify_and_sample_line(pts, elev_sampler, max_step_ft=45.0)
            seg_name = title_street(raw_st) or ("Local Lane" if in_core else "Seashore Access Road")
            segments.append(
                {
                    "id": f"md_{a['OBJECTID']}_{path_idx}" if path_idx else f"md_{a['OBJECTID']}",
                    "name": seg_name,
                    "cls": cls,
                    "oneway": bool(oneway),
                    "widthFt": round(width_ft, 1),
                    "lengthFt": length_ft,
                    "minElevFt": min_el,
                    "maxElevFt": max_el,
                    "pts": pts_3d,
                }
            )
            mask_lines.append((ls, width_ft))

    # 2. OSM Paved Bike Trails + PVC Airport Runway & Taxiways
    for wid, w in ways.items():
        tags = w.get("tags", {})
        hw = tags.get("highway", "")
        aw = tags.get("aeroway", "")
        name_raw = tags.get("name") or ""
        name_l = name_raw.lower()

        is_trail = (
            hw == "cycleway"
            or "bike trail" in name_l
            or "nature trail" in name_l
            or "beech forest" in name_l
        )
        is_runway = aw in ("runway", "taxiway")
        if not is_trail and not is_runway:
            continue

        pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in w.get("nodes", []) if nid in nodes]
        if len(pts) < 2:
            continue
        ls = LineString(pts)
        if ls.length < 15.0 or not town_prep.intersects(ls):
            continue

        if is_runway:
            cls = "runway"
            width_ft = 100.0 if aw == "runway" else 35.0
            seg_name = "PVC Runway 07/25" if aw == "runway" else "PVC Taxiway"
            oneway = False
        else:
            # Exclude boardwalks/walkways on the MacMillan Pier hero insert zone
            pier_hit = False
            for px_t, pz_t in pts:
                xp_t, zp_t = town_to_pier_local(px_t, pz_t)
                if 15.0 <= zp_t <= 1350.0 and -135.0 <= xp_t <= 400.0:
                    pier_hit = True
                    break
            if pier_hit:
                continue
            cls = "trail"
            width_ft = 10.0
            seg_name = name_raw if name_raw else ("Paved Bike Path" if tags.get("surface") in ("asphalt", "paved") else "Trail / Path")
            oneway = tags.get("oneway") in ("yes", "1")
            if tags.get("oneway") == "-1":
                pts = list(reversed(pts))
                oneway = True

        pts_3d, min_el, max_el, length_ft = densify_and_sample_line(pts, elev_sampler, max_step_ft=45.0)
        if not is_runway and min_el < 1.5 and not name_raw:
            continue
        segments.append(
            {
                "id": f"osm_{wid}",
                "name": seg_name,
                "cls": cls,
                "oneway": oneway,
                "widthFt": width_ft,
                "lengthFt": length_ft,
                "minElevFt": min_el,
                "maxElevFt": max_el,
                "pts": pts_3d,
            }
        )
        mask_lines.append((ls, width_ft * (1.8 if is_runway else 1.0)))

    total_len_ft = sum(s["lengthFt"] for s in segments)
    cls_counts = dict(Counter(s["cls"] for s in segments))
    payload = {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "crs": "EPSG:2249",
        "originStatePlaneFtUS": {"E0": E0, "N0": N0},
        "verticalDatum": "NAVD88",
        "segmentCount": len(segments),
        "totalLengthFt": round(total_len_ft, 1),
        "totalMiles": round(total_len_ft / 5280.0, 2),
        "classCounts": cls_counts,
        "segments": segments,
    }
    return payload, mask_lines


# ---------------------------------------------------------------------------
# Tree Canopy Generation (MassGIS 2023 Ortho Greenness + Landcover Masking)
# ---------------------------------------------------------------------------
def build_tree_canopy(
    town_poly: Polygon | MultiPolygon,
    landcover_osm: dict,
    bldg_polys: list[Polygon],
    road_mask_lines: list[tuple[LineString, float]],
    elev_sampler: ElevationSampler,
    tr_ll_to_2249: Transformer,
    force_rebuild: bool = False,
) -> dict:
    print("[4/5] Sampling woodland & village shade tree canopy from MassGIS 2023 orthos...")
    ortho_z16_tif = WORK_DIR / "ortho_z16_3857.tif"
    if not ortho_z16_tif.exists():
        raise FileNotFoundError(
            f"Missing cached MassGIS ortho {ortho_z16_tif}. Run pipeline/build_terrain.py first!"
        )

    # 12.5-ft EPSG:2249 Town grid aligned 4:1 with core_fused_3ft_ftnavd88.tif (1921 rows x 2561 cols)
    res_ft = CORE_RES_FT * 4.0  # 12.5 ft
    nx = (elev_sampler.nx - 1) // 4 + 1  # 2561
    nz = (elev_sampler.nz - 1) // 4 + 1  # 1921
    dem_12ft = elev_sampler.core_arr[::4, ::4]

    ortho_12ft_tif = WORK_DIR / "ortho_z16_town_12ft.tif"
    if not ortho_12ft_tif.exists() or force_rebuild:
        e_min = (E0 + CORE_X_MIN) - 0.5 * res_ft
        e_max = (E0 + CORE_X_MAX) + 0.5 * res_ft
        n_min = (N0 - CORE_Z_MAX) - 0.5 * res_ft
        n_max = (N0 - CORE_Z_MIN) + 0.5 * res_ft
        tmp = ortho_12ft_tif.with_suffix(".tmp.tif")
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
                f"{e_min:.4f}",
                f"{n_min:.4f}",
                f"{e_max:.4f}",
                f"{n_max:.4f}",
                "-ts",
                str(nx),
                str(nz),
                "-r",
                "bilinear",
                "-co",
                "COMPRESS=LZW",
                "-co",
                "TILED=YES",
                str(ortho_z16_tif),
                str(tmp),
            ]
        )
        tmp.rename(ortho_12ft_tif)

    with rasterio.open(ortho_12ft_tif) as osrc:
        r = osrc.read(1).astype(np.int16)
        g = osrc.read(2).astype(np.int16)
        b = osrc.read(3).astype(np.int16)
        a = osrc.read(4)

    # 1. Rasterize Town administrative boundary mask (strictly excludes Truro!)
    town_img = Image.new("L", (nx, nz), 0)
    town_draw = ImageDraw.Draw(town_img)

    def to_px(x: float, z: float) -> tuple[float, float]:
        return (x - CORE_X_MIN) / res_ft, (z - CORE_Z_MIN) / res_ft

    town_geoms = list(town_poly.geoms) if isinstance(town_poly, MultiPolygon) else [town_poly]
    for poly in town_geoms:
        pts = [to_px(x, z) for x, z in poly.exterior.coords]
        if len(pts) >= 3:
            town_draw.polygon(pts, fill=255)
    town_mask = np.array(town_img, dtype=np.uint8) > 0

    # 2. Rasterize exclusion masks: OSM beaches, wetlands, sand dunes + buildings + roads/runways + pier
    excl_img = Image.new("L", (nx, nz), 0)
    excl_draw = ImageDraw.Draw(excl_img)

    nodes, ways, rels = parse_osm_elements(landcover_osm)
    wood_img = Image.new("L", (nx, nz), 0)
    wood_draw = ImageDraw.Draw(wood_img)

    def draw_osm_poly(geom: Polygon | MultiPolygon | None, target_draw: ImageDraw.ImageDraw) -> None:
        if geom is None or geom.is_empty:
            return
        plist = list(geom.geoms) if isinstance(geom, MultiPolygon) else [geom]
        for p in plist:
            pts = [to_px(x, z) for x, z in p.exterior.coords]
            if len(pts) >= 3:
                target_draw.polygon(pts, fill=255)

    for wid, w in ways.items():
        tags = w.get("tags", {})
        nat = tags.get("natural")
        if nat in ("beach", "wetland", "sand") or tags.get("landuse") == "industrial":
            nds = w.get("nodes", [])
            if len(nds) >= 3 and nds[0] == nds[-1]:
                pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in nds if nid in nodes]
                if len(pts) >= 3:
                    excl_draw.polygon([to_px(x, z) for x, z in pts], fill=255)
        elif nat in ("wood", "scrub"):
            nds = w.get("nodes", [])
            if len(nds) >= 3 and nds[0] == nds[-1]:
                pts = [sp_to_town(*tr_ll_to_2249.transform(nodes[nid][1], nodes[nid][0])) for nid in nds if nid in nodes]
                if len(pts) >= 3:
                    wood_draw.polygon([to_px(x, z) for x, z in pts], fill=255)

    for rel in rels:
        tags = rel.get("tags", {})
        nat = tags.get("natural")
        if nat in ("beach", "wetland", "sand", "wood", "scrub"):
            outer_rings = []
            for m in rel.get("members", []):
                if m.get("type") == "way" and m.get("role", "outer") in ("outer", ""):
                    w = ways.get(m["ref"])
                    if w:
                        pts = [nodes[nid] for nid in w.get("nodes", []) if nid in nodes]
                        if pts:
                            outer_rings.append(pts)
            geom = build_multipolygon_from_osm_rings(outer_rings, tr_ll_to_2249)
            draw_osm_poly(geom, wood_draw if nat in ("wood", "scrub") else excl_draw)

    # Rasterize all building footprints (+ 1 px outline buffer)
    for bpoly in bldg_polys:
        pts = [to_px(x, z) for x, z in bpoly.exterior.coords]
        if len(pts) >= 3:
            excl_draw.polygon(pts, fill=255, outline=255)

    # Rasterize all roads, bike trails, and PVC Airport runway (+ safety buffer)
    for ls, w_ft in road_mask_lines:
        px_w = max(3, int(round((w_ft + 20.0) / res_ft)))
        pts = [to_px(x, z) for x, z in ls.coords]
        if len(pts) >= 2:
            excl_draw.line(pts, fill=255, width=px_w, joint="curve")

    excl_mask = np.array(excl_img, dtype=np.uint8) > 0
    # Dilate exclusions by 1 pixel (~12.5 ft) so zero trees touch roofs, roads, beaches, or marshes
    excl_mask = binary_dilation(excl_mask, iterations=1)
    osm_wood_mask = np.array(wood_img, dtype=np.uint8) > 0

    # Land mask: ground >= +6.0 ft NAVD88 and buffered 1 pixel inland from low coastal flats (< +5.5 ft)
    land_ge6 = (dem_12ft >= 6.0) & (a > 220) & town_mask
    dry_inland = binary_erosion(dem_12ft >= 5.2, iterations=1)
    eligible = land_ge6 & dry_inland & (~excl_mask)

    # 3. Ortho greenness & woodland score
    gr = g - r
    gb = g - b
    lum = (r + g + b) / 3.0

    # MassGIS Spring 2023 ortho signature for Pitch Pine, Cedar, and Woodland Canopy:
    # Darker olive/green canopy (lum < 148) with positive G-R and strong G-B;
    # exclude bright open sand (lum >= 152 or G-R < 0).
    # In OSM mapped wood polygons (Beech Forest deciduous leaf-off pockets), allow slightly softer threshold (gr >= -1, lum < 152).
    green_core = (gr >= 1) & (gb >= 6) & (lum < 146)
    green_wood = osm_wood_mask & (gr >= -1) & (gb >= 5) & (lum < 154)
    canopy_mask = eligible & (green_core | green_wood)

    # Build vector spatial indexes for strict zero-overlap enforcement on sampled tree centers
    bldg_tree = STRtree(bldg_polys) if bldg_polys else None
    road_lines_only = [ls for ls, _ in road_mask_lines]
    road_widths_only = [w for _, w in road_mask_lines]
    road_tree = STRtree(road_lines_only) if road_lines_only else None

    # Exclude OSM beach/wetland/sand polygons strictly in vector space too
    rows_idx, cols_idx = np.nonzero(canopy_mask)
    cand_count = len(rows_idx)
    print(f"  Candidate 12.5-ft canopy cells: {cand_count:,}")

    # Deterministic stratified sampling targeting ~7,500 trees (well inside 6,000..9,000)
    rng = np.random.default_rng(20260242)
    target_trees = 7800
    # Weight score so stronger green pixels in woods & yards are prioritized cleanly
    scores = (
        2.0 * (gr[rows_idx, cols_idx] + 2.0)
        + (gb[rows_idx, cols_idx] - 4.0)
        + 0.18 * (150.0 - lum[rows_idx, cols_idx])
        + np.where(osm_wood_mask[rows_idx, cols_idx], 4.0, 0.0)
    )
    probs = np.clip(scores, 0.5, 40.0)
    probs /= probs.sum()

    n_draw = min(cand_count, int(target_trees * 1.18))
    chosen = rng.choice(cand_count, size=n_draw, replace=False, p=probs)

    trees_x: list[int] = []
    trees_y: list[int] = []
    trees_z: list[int] = []
    trees_h: list[int] = []
    trees_sp: list[int] = []

    raw_pts_xz: list[tuple[float, float]] = []
    raw_meta: list[tuple[float, float]] = []

    for c_idx in chosen:
        rr = int(rows_idx[c_idx])
        cc = int(cols_idx[c_idx])
        jx = float(rng.uniform(-4.5, 4.5))
        jz = float(rng.uniform(-4.5, 4.5))
        tx = CORE_X_MIN + cc * res_ft + jx
        tz = CORE_Z_MIN + rr * res_ft + jz

        pt = Point(tx, tz)
        if bldg_tree is not None:
            hit_b = False
            for bi in bldg_tree.query(pt.buffer(6.0)):
                if bldg_polys[bi].distance(pt) < 5.0:
                    hit_b = True
                    break
            if hit_b:
                continue
        if road_tree is not None:
            hit_r = False
            for ri in road_tree.query(pt.buffer(60.0)):
                min_dist = max(10.0, 0.5 * road_widths_only[ri] + 4.0)
                if road_lines_only[ri].distance(pt) < min_dist:
                    hit_r = True
                    break
            if hit_r:
                continue

        raw_pts_xz.append((tx, tz))
        raw_meta.append((float(gr[rr, cc]), float(lum[rr, cc])))
        if len(raw_pts_xz) >= target_trees:
            break

    # Sample exact DEM elevation at each final jittered tree position
    elevs = elev_sampler.sample_points(raw_pts_xz)
    for (tx, tz), el, (gr_v, lum_v) in zip(raw_pts_xz, elevs, raw_meta):
        if el < 6.0:
            continue
        # Assign realistic Cape Cod tree species_code & height_ft
        # 0: Pitch Pine (Pinus rigida), 1: American Beech / Oak, 2: Coastal Scrub Oak / Red Cedar, 3: Village Shade Tree
        in_beech = -6500.0 <= tx <= -2800.0 and -6500.0 <= tz <= -3200.0
        in_town = -3400.0 <= tx <= 6500.0 and -4500.0 <= tz <= 3800.0
        in_exposed_dunes = tx < -6500.0 or tz > 4500.0

        u = float(rng.random())
        if in_beech:
            sp_code = 1 if u < 0.62 else 0
            h_ft = int(round(rng.uniform(24, 44) if sp_code == 1 else rng.uniform(20, 36)))
        elif in_town:
            sp_code = 3 if u < 0.58 else (1 if u < 0.80 else 0)
            h_ft = int(round(rng.uniform(24, 46) if sp_code != 0 else rng.uniform(20, 35)))
        elif in_exposed_dunes or el < 10.0:
            sp_code = 2 if u < 0.65 else 0
            h_ft = int(round(rng.uniform(10, 20) if sp_code == 2 else rng.uniform(15, 26)))
        else:
            sp_code = 0 if u < 0.68 else (1 if u < 0.88 else 2)
            h_ft = int(round(rng.uniform(18, 35) if sp_code == 0 else rng.uniform(22, 38)))

        trees_x.append(int(round(tx)))
        trees_y.append(int(round(el)))
        trees_z.append(int(round(tz)))
        trees_h.append(h_ft)
        trees_sp.append(sp_code)

    CANOPY_OUT_DIR.mkdir(parents=True, exist_ok=True)
    bin_path = CANOPY_OUT_DIR / "trees.bin"
    buf = bytearray(len(trees_x) * 10)
    for i in range(len(trees_x)):
        struct.pack_into("<5h", buf, i * 10, trees_x[i], trees_y[i], trees_z[i], trees_h[i], trees_sp[i])
    bin_path.write_bytes(bytes(buf))

    sp_counts = Counter(trees_sp)
    manifest = {
        "version": 1,
        "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
        "crs": "EPSG:2249",
        "originStatePlaneFtUS": {"E0": E0, "N0": N0},
        "verticalDatum": "NAVD88",
        "file": "trees.bin",
        "count": len(trees_x),
        "dtype": "int16",
        "endianness": "little",
        "strideBytes": 10,
        "fields": ["x", "y_navd88", "z", "height_ft", "species_code"],
        "yUnits": "ft NAVD88 (integer feet, scale=1.0)",
        "bounds": {
            "xMin": min(trees_x),
            "xMax": max(trees_x),
            "zMin": min(trees_z),
            "zMax": max(trees_z),
        },
        "elevRangeNavd88Ft": [min(trees_y), max(trees_y)],
        "heightRangeFt": [min(trees_h), max(trees_h)],
        "speciesCounts": {str(k): int(v) for k, v in sorted(sp_counts.items())},
        "speciesLegend": {
            "0": {"name": "Pitch Pine", "latin": "Pinus rigida", "foliage": "evergreen"},
            "1": {"name": "American Beech / White Oak", "latin": "Fagus grandifolia", "foliage": "deciduous"},
            "2": {"name": "Coastal Scrub Oak / Red Cedar", "latin": "Quercus ilicifolia", "foliage": "scrub"},
            "3": {"name": "Village Shade Tree", "latin": "Acer / Ulmus", "foliage": "deciduous"},
        },
    }
    (CANOPY_OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"  Wrote {len(trees_x):,} trees -> {bin_path} ({bin_path.stat().st_size:,} bytes)")
    return manifest


# ---------------------------------------------------------------------------
# Main Pipeline
# ---------------------------------------------------------------------------
def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build Provincetown buildings, parcels, landmarks, roads, and tree canopy assets."
    )
    parser.add_argument(
        "--skip-download",
        action="store_true",
        help="Use strictly cached vectors/OSM/rasters from .cache/gis/",
    )
    parser.add_argument(
        "--force-download",
        action="store_true",
        help="Re-fetch vector and OSM sources even if already cached.",
    )
    parser.add_argument(
        "--force-rebuild",
        action="store_true",
        help="Force regeneration of intermediate ortho warp in .cache/gis/work/",
    )
    args = parser.parse_args()

    t_start = time.time()
    VECTOR_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    OSM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    BLDG_OUT_DIR.mkdir(parents=True, exist_ok=True)
    ROADS_OUT_DIR.mkdir(parents=True, exist_ok=True)
    CANOPY_OUT_DIR.mkdir(parents=True, exist_ok=True)

    print("[1/5] Fetching & caching MassGIS Buildings, Parcels, MassDOT Roads, and OSM...")
    bldg_feats = fetch_arcgis_tiled(
        MASSGIS_BLDG_URL,
        "OBJECTID,STRUCT_ID,SOURCE,SOURCETYPE,SOURCEDATE,AREA_SQ_FT,TOWN_ID,LOCAL_ID",
        "TOWN_ID=242",
        VECTOR_CACHE_DIR / "massgis_buildings_242.json",
        args.skip_download,
        grid_n=3,
        force_download=args.force_download,
    )
    parcel_feats = fetch_parcels_direct_or_tiled(
        VECTOR_CACHE_DIR / "massgis_parcels_242.json",
        args.skip_download,
        force_download=args.force_download,
    )
    roads_feats = fetch_arcgis_tiled(
        MASSDOT_ROADS_URL,
        "OBJECTID,STREETNAME,STREET_NAME,CLASS,RDTYPE,ADMIN_TYPE,RT_NUMBER,ROUTE_NUMBER,FACILITY,F_CLASS,F_F_CLASS,OPERATION,NUM_LANES,SURFACE_TP,SURFACE_WD,SPEED_LIM,MGIS_TOWN,CITY,LENGTH_FT",
        "CITY=242",
        VECTOR_CACHE_DIR / "massdot_roads_242.json",
        args.skip_download,
        grid_n=2,
        force_download=args.force_download,
    )

    osm_roads_q = """[out:json][timeout:30];
(
  way["highway"](42.015,-70.260,42.095,-70.115);
  way["aeroway"](42.015,-70.260,42.095,-70.115);
  nwr["man_made"="lighthouse"](42.015,-70.260,42.095,-70.115);
  nwr["man_made"="wastewater_plant"](42.015,-70.260,42.095,-70.115);
  nwr["amenity"~"townhall|library|fire_station"](42.015,-70.260,42.095,-70.115);
  nwr["name"~"Pilgrim Monument|Town Hall|Public Library|Coast Guard|Race Point|Long Point|Wood End|Fire Station|Wastewater|Airport|Terminal",i](42.015,-70.260,42.095,-70.115);
);
out body;
>;
out skel qt;"""
    osm_roads_lm = fetch_overpass_cached(
        osm_roads_q,
        OSM_CACHE_DIR / "provincetown_roads_landmarks_osm.json",
        args.skip_download,
        force_download=args.force_download,
    )

    osm_lc_q = """[out:json][timeout:30];
(
  way["natural"~"beach|wetland|sand|wood|scrub"](42.015,-70.260,42.095,-70.115);
  relation["natural"~"beach|wetland|sand|wood|scrub"](42.015,-70.260,42.095,-70.115);
  way["landuse"~"forest|conservation|industrial"](42.015,-70.260,42.095,-70.115);
  relation["landuse"~"forest|conservation|industrial"](42.015,-70.260,42.095,-70.115);
  relation["boundary"="administrative"]["name"="Provincetown"](42.00,-70.30,42.12,-70.10);
);
out body;
>;
out skel qt;"""
    osm_landcover = fetch_overpass_cached(
        osm_lc_q,
        OSM_CACHE_DIR / "provincetown_landcover_osm.json",
        args.skip_download,
        force_download=args.force_download,
    )

    tr_ll_to_2249 = Transformer.from_crs("EPSG:4326", "EPSG:2249", always_xy=True)
    elev_sampler = ElevationSampler()

    try:
        town_poly = extract_town_boundary_polygon(osm_landcover, parcel_feats, tr_ll_to_2249)

        print("[2/5] Joining buildings to parcels, sampling 1m DEM, calibrating roofs, and hero masking...")
        parcel_geoms, parcel_metas = aggregate_parcels(parcel_feats)
        parcel_tree = STRtree(parcel_geoms)

        landmarks, landmark_mask_sids = build_hero_landmarks(
            osm_roads_lm,
            bldg_feats,
            parcel_geoms,
            parcel_metas,
            parcel_tree,
            elev_sampler,
            tr_ll_to_2249,
        )

        rt6_x, rt6_z = build_route6_curve(roads_feats)
        coastal_deck_zones: list[tuple[Any, float]] = []
        cs_json_path = ROOT_DIR / "public" / "data" / "terrain" / "coastal_structures.json"
        if cs_json_path.exists():
            cs_data = json.loads(cs_json_path.read_text(encoding="utf-8"))
            for st in cs_data.get("structures", []):
                if st["id"] == "fishermans_wharf":
                    coastal_deck_zones.append((prep(Polygon(st["coordinatesTownXZ"]).buffer(4.0)), 10.5))
                elif st["id"] == "flyers_boatyard":
                    yard_top = float(st["elevationsNavd88Ft"]["median"])
                    coastal_deck_zones.append((prep(Polygon(st["coordinatesTownXZ"]).buffer(2.0)), yard_top))

        neighborhood_buckets: dict[str, list[dict]] = {
            "west_end": [],
            "center": [],
            "east_end": [],
            "upland": [],
            "seashore": [],
        }

        all_bldg_polys_for_canopy: list[Polygon] = []
        pier_masked_sids: list[str] = []
        hero_lm_masked_sids: list[str] = []
        joined_count = 0
        total_processed = 0

        # Also deduplicate search index by (addr or locId)
        search_entries: list[list[Any]] = []
        seen_search_keys: set[str] = set()

        for lm in landmarks:
            lx, ly, lz = lm["townXYZ"]
            search_entries.append(
                [
                    f"lm:{lm['id']}",
                    lm["name"],
                    f"{lm['addr']} · Landmark ({lm['neighborhood'].replace('_', ' ').title()})",
                    round(lx, 1),
                    round(ly + 0.5 * lm["heightFt"], 1),
                    round(lz, 1),
                    lm["neighborhood"],
                ]
            )
            seen_search_keys.add(f"LM:{lm['id']}")
            if lm.get("locId"):
                seen_search_keys.add(f"LOC:{lm['locId']}")

        for feat in bldg_feats:
            a = feat["attributes"]
            sid = str(a["STRUCT_ID"])
            rings = feat.get("geometry", {}).get("rings", [])
            if not rings or len(rings[0]) < 3:
                continue

            ext_pts = [sp_to_town(e, n) for e, n in rings[0]]
            hole_pts = [[sp_to_town(e, n) for e, n in r] for r in rings[1:] if len(r) >= 3]
            poly = Polygon(ext_pts, hole_pts)
            if not poly.is_valid:
                poly = poly.buffer(0)
            if poly.is_empty:
                continue
            if isinstance(poly, MultiPolygon):
                poly = max(poly.geoms, key=lambda g: g.area)

            all_bldg_polys_for_canopy.append(poly)

            rep = poly.representative_point()
            cx, cz = float(rep.x), float(rep.y)

            # Hero Masking 1: MacMillan Pier Hero Insert Zone
            xp, zp = town_to_pier_local(cx, cz)
            if (
                PIER_MASK_S_MIN <= zp <= PIER_MASK_S_MAX
                and PIER_MASK_EAST_MIN <= xp <= PIER_MASK_EAST_MAX
            ):
                pier_masked_sids.append(sid)
                continue

            # Hero Masking 2: Modeled Hero Landmarks
            if sid in landmark_mask_sids:
                hero_lm_masked_sids.append(sid)
                continue

            # Simplify footprint ring while keeping rectilinear geometry sharp
            simp = poly.simplify(0.8, preserve_topology=True)
            if isinstance(simp, MultiPolygon):
                simp = max(simp.geoms, key=lambda g: g.area)
            simp_coords = list(simp.exterior.coords)[:-1]
            if len(simp_coords) < 3:
                simp_coords = list(poly.exterior.coords)[:-1]
            ring_out = [[round(float(x), 1), round(float(z), 1)] for x, z in simp_coords]

            holes_out = []
            for h_ring in simp.interiors:
                hc = list(h_ring.coords)[:-1]
                if len(hc) >= 3:
                    holes_out.append([[round(float(x), 1), round(float(z), 1)] for x, z in hc])

            # Spatial join against enclosing parcel via STRtree
            best_parcel: dict | None = None
            best_inter = 0.0
            for idx in parcel_tree.query(poly):
                pg = parcel_geoms[idx]
                if pg.intersects(poly):
                    inter_area = pg.intersection(poly).area
                    if inter_area > best_inter:
                        best_inter = inter_area
                        best_parcel = parcel_metas[idx]

            if best_parcel is not None and best_inter > 0.1 * poly.area:
                joined_count += 1
            else:
                best_parcel = None

            ground_med, ground_min = elev_sampler.sample_footprint(poly)
            # Elevate pile-supported buildings on modeled wharves (Fisherman's Wharf, Flyer's Boatyard)
            # or unparceled intertidal boathouses/decks above harbor water so zero buildings sit underwater
            for deck_prep, deck_el in coastal_deck_zones:
                if deck_prep.contains(rep):
                    ground_med = max(ground_med, deck_el)
                    ground_min = max(ground_min, deck_el - 1.6)
                    break
            else:
                if ground_med < 4.5 and (best_parcel is None or ground_min < 0.0):
                    ground_med = max(ground_med, 7.5)
                    ground_min = max(ground_min, 6.0)

            area_sqft = float(a.get("AREA_SQ_FT") or poly.area)
            eave_ft, ridge_ft, roof_type = calibrate_building_geometry(sid, area_sqft, poly, best_parcel)
            nb = assign_neighborhood(cx, cz, rt6_x, rt6_z)

            rec: dict[str, Any] = {
                "id": sid,
                "ring": ring_out,
                "cx": round(cx, 1),
                "cz": round(cz, 1),
                "groundNavd88Ft": round(ground_med, 2),
                "groundMinFt": round(ground_min, 2),
                "eaveFt": eave_ft,
                "ridgeFt": ridge_ft,
                "roofType": roof_type,
                "areaSqFt": round(area_sqft, 1),
                "locId": best_parcel["locId"] if best_parcel else None,
                "addr": best_parcel["addr"] if best_parcel else None,
                "useCode": best_parcel["useCode"] if best_parcel else None,
                "useDesc": best_parcel["useDesc"] if best_parcel else None,
                "zoning": best_parcel["zoning"] if best_parcel else None,
                "yearBuilt": best_parcel["yearBuilt"] if best_parcel else None,
                "stories": best_parcel["stories"] if best_parcel else None,
                "style": best_parcel["style"] if best_parcel else None,
                "bldgVal": best_parcel["bldgVal"] if best_parcel else None,
                "totalVal": best_parcel["totalVal"] if best_parcel else None,
            }
            if holes_out:
                rec["holes"] = holes_out

            neighborhood_buckets[nb].append(rec)
            total_processed += 1

            # Deduplicated search index entry (only primary/largest building per parcel locId)
            if best_parcel and best_parcel.get("addr"):
                sk = f"LOC:{best_parcel['locId']}"
                if sk not in seen_search_keys:
                    seen_search_keys.add(sk)
                    sub_parts = []
                    if best_parcel.get("useDesc"):
                        sub_parts.append(best_parcel["useDesc"].split(" - ")[0][:36])
                    if best_parcel.get("units") and best_parcel["units"] > 1:
                        sub_parts.append(f"{best_parcel['units']} units")
                    elif best_parcel.get("yearBuilt"):
                        sub_parts.append(f"Built {best_parcel['yearBuilt']}")
                    sub_parts.append(best_parcel["locId"])
                    search_entries.append(
                        [
                            sid,
                            best_parcel["addr"],
                            " · ".join(sub_parts),
                            round(cx, 1),
                            round(ground_med + 0.5 * ridge_ft, 1),
                            round(cz, 1),
                            nb,
                        ]
                    )

        join_rate = joined_count / max(1, total_processed)
        print(
            f"  Buildings processed: {total_processed:,} "
            f"(masked pier={len(pier_masked_sids)}, landmarks={len(hero_lm_masked_sids)}), "
            f"parcel join={joined_count:,}/{total_processed:,} ({100.0 * join_rate:.1f}%)"
        )

        # Write neighborhood chunks
        nb_labels = {
            "west_end": "West End",
            "center": "Town Center & Harborfront",
            "east_end": "East End",
            "upland": "Upland & Route 6 Corridor",
            "seashore": "Province Lands & Spits",
        }
        nb_manifests = []
        for nb_id, recs in neighborhood_buckets.items():
            fname = f"{nb_id}.json"
            payload = {"neighborhood": nb_id, "count": len(recs), "buildings": recs}
            (BLDG_OUT_DIR / fname).write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
            if recs:
                xs = [r["cx"] for r in recs]
                zs = [r["cz"] for r in recs]
                bounds = {
                    "xMin": round(min(xs), 1),
                    "xMax": round(max(xs), 1),
                    "zMin": round(min(zs), 1),
                    "zMax": round(max(zs), 1),
                }
            else:
                bounds = {"xMin": 0.0, "xMax": 0.0, "zMin": 0.0, "zMax": 0.0}
            nb_manifests.append(
                {
                    "id": nb_id,
                    "name": nb_labels[nb_id],
                    "file": fname,
                    "count": len(recs),
                    "bounds": bounds,
                }
            )
            print(f"    {fname:14s}: {len(recs):4d} buildings ({(BLDG_OUT_DIR / fname).stat().st_size / 1024:.1f} KB)")

        # Write landmarks.json, search_index.json, and buildings/manifest.json
        lm_payload = {
            "version": 1,
            "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "crs": "EPSG:2249",
            "originStatePlaneFtUS": {"E0": E0, "N0": N0},
            "verticalDatum": "NAVD88",
            "count": len(landmarks),
            "landmarks": landmarks,
        }
        (BLDG_OUT_DIR / "landmarks.json").write_text(
            json.dumps(lm_payload, indent=2), encoding="utf-8"
        )
        (BLDG_OUT_DIR / "search_index.json").write_text(
            json.dumps(search_entries, separators=(",", ":")), encoding="utf-8"
        )

        bldg_manifest = {
            "version": 1,
            "generatedAt": dt.datetime.now(dt.timezone.utc).isoformat(),
            "conventions": {
                "crs": "EPSG:2249",
                "originStatePlaneFtUS": {"E0": E0, "N0": N0},
                "axes": "+X = East (E - E0), +Y = Up (ft NAVD88), -Z = North (Z = -(N - N0))",
                "verticalDatum": "NAVD88",
                "verticalUnit": "ft",
                "navd88InMlwFt": NAVD88_IN_MLW,
            },
            "totalBuildings": total_processed,
            "rawMassGisBuildings": len(bldg_feats),
            "parcelJoinCount": joined_count,
            "parcelJoinRate": round(join_rate, 4),
            "heroMasking": {
                "macMillanPierZone": {
                    "pierS": [PIER_MASK_S_MIN, PIER_MASK_S_MAX],
                    "eastOffset": [PIER_MASK_EAST_MIN, PIER_MASK_EAST_MAX],
                    "excludedStructIds": sorted(pier_masked_sids),
                },
                "heroLandmarksExcludedStructIds": sorted(hero_lm_masked_sids),
            },
            "landmarksFile": "landmarks.json",
            "searchIndexFile": "search_index.json",
            "searchIndexCount": len(search_entries),
            "neighborhoods": nb_manifests,
        }
        (BLDG_OUT_DIR / "manifest.json").write_text(
            json.dumps(bldg_manifest, indent=2), encoding="utf-8"
        )

        # 3. Roads
        roads_payload, road_mask_lines = process_roads(
            roads_feats, osm_roads_lm, town_poly, elev_sampler, tr_ll_to_2249
        )
        (ROADS_OUT_DIR / "roads.json").write_text(
            json.dumps(roads_payload, separators=(",", ":")), encoding="utf-8"
        )
        print(
            f"  Wrote {roads_payload['segmentCount']:,} road/trail/runway segments "
            f"({roads_payload['totalMiles']:.2f} mi, "
            f"{(ROADS_OUT_DIR / 'roads.json').stat().st_size / 1024:.1f} KB)"
        )

        # 4. Tree Canopy
        build_tree_canopy(
            town_poly,
            osm_landcover,
            all_bldg_polys_for_canopy,
            road_mask_lines,
            elev_sampler,
            tr_ll_to_2249,
            force_rebuild=args.force_rebuild,
        )

        print("[5/5] Summary of generated runtime sizes:")
        total_bytes = 0
        for d in (BLDG_OUT_DIR, ROADS_OUT_DIR, CANOPY_OUT_DIR):
            d_bytes = sum(p.stat().st_size for p in d.rglob("*") if p.is_file())
            total_bytes += d_bytes
            print(f"  {d.relative_to(ROOT_DIR)}: {d_bytes / 1024:.1f} KB")
        print(f"\nDONE in {time.time() - t_start:.1f}s! Total buildings+roads+canopy = {total_bytes / (1024 * 1024):.2f} MB")

    finally:
        elev_sampler.close()


if __name__ == "__main__":
    main()
