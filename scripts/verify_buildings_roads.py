#!/usr/bin/env python3
"""
Spatial, datum, schema, masking, and benchmark verification suite for Phase 2 Step 2A:
  - public/data/buildings/
  - public/data/roads/
  - public/data/canopy/
"""

from __future__ import annotations

import json
import math
import os
import struct
import sys
from collections import Counter
from pathlib import Path

try:
    import numpy as np
    from pyproj import Transformer
    import rasterio
    from shapely.geometry import LineString, MultiPolygon, Point, Polygon
    from shapely.ops import unary_union
    from shapely.prepared import prep
    from shapely.strtree import STRtree
except ModuleNotFoundError:
    if os.path.exists("/usr/bin/python3") and os.path.realpath(sys.executable) != "/usr/bin/python3":
        os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv])
    raise

ROOT_DIR = Path(__file__).resolve().parent.parent
BLDG_DIR = ROOT_DIR / "public" / "data" / "buildings"
ROADS_DIR = ROOT_DIR / "public" / "data" / "roads"
CANOPY_DIR = ROOT_DIR / "public" / "data" / "canopy"
TERRAIN_DIR = ROOT_DIR / "public" / "data" / "terrain"
CACHE_DIR = ROOT_DIR / ".cache" / "gis"

E0 = 1013485.78
N0 = 2846356.57
S0 = 291.05
AZ_RAD = math.radians(129.2025)
COS_AZ = math.cos(AZ_RAD)
SIN_AZ = math.sin(AZ_RAD)

CORE_X_MIN = -20000.0
CORE_Z_MIN = -14000.0
CORE_RES_FT = 3.125

MAX_ROAD_SPAN_FT = 20.0
ROAD_Y_OFFSET = {
    "local": 0.35,
    "trail": 0.37,
    "commercial": 0.39,
    "arterial": 0.41,
    "runway": 0.43,
    "route6": 0.45,
}
LOD_BIAS_FT = {"lod2": 0.0, "lod1": -0.02}


def town_to_pier_local(x: float, z: float) -> tuple[float, float]:
    return float(-x * COS_AZ - z * SIN_AZ), float(S0 + x * SIN_AZ - z * COS_AZ)


def sp_to_town(e: float, n: float) -> tuple[float, float]:
    return float(e - E0), float(-(n - N0))


def load_terrain_lod(manifest: dict, lod_id: str) -> tuple[dict, dict[tuple[int, int], tuple[dict, np.ndarray]]]:
    lm = manifest["lods"][lod_id]
    hm_cfg = manifest["conventions"]["heightmapBinary"]
    scale = float(hm_cfg["scaleFt"])
    offset = float(hm_cfg["offsetFt"])
    nx, nz = int(lm["nx"]), int(lm["nz"])
    tiles: dict[tuple[int, int], tuple[dict, np.ndarray]] = {}
    for t in lm["tiles"]:
        raw = (TERRAIN_DIR / t["heightmap"]).read_bytes()
        arr = np.frombuffer(raw, dtype=np.dtype("<i2")).reshape(nz, nx).astype(np.float64) * scale + offset
        tiles[(int(t["row"]), int(t["col"]))] = (t["bounds"], arr)
    return lm, tiles


def sample_lod_tri(
    lm: dict,
    tiles: dict[tuple[int, int], tuple[dict, np.ndarray]],
    x: float,
    z: float,
    bias_y: float,
) -> float | None:
    b = lm["bounds"]
    if not (b["xMin"] <= x <= b["xMax"] and b["zMin"] <= z <= b["zMax"]):
        return None
    col = min(int(lm["cols"]) - 1, max(0, int((x - b["xMin"]) // lm["tileWidthFt"])))
    row = min(int(lm["rows"]) - 1, max(0, int((z - b["zMin"]) // lm["tileHeightFt"])))
    tb, grid = tiles[(row, col)]
    nx, nz = int(lm["nx"]), int(lm["nz"])
    fx = max(0.0, min(nx - 1.0, (x - tb["xMin"]) / lm["dx"]))
    fz = max(0.0, min(nz - 1.0, (z - tb["zMin"]) / lm["dz"]))
    ix = min(nx - 2, int(math.floor(fx)))
    iz = min(nz - 2, int(math.floor(fz)))
    tx = fx - ix
    tz = fz - iz
    eA = float(grid[iz, ix])
    eD = float(grid[iz + 1, ix + 1])
    if tz >= tx:
        eC = float(grid[iz + 1, ix])
        return eA + (eC - eA) * tz + (eD - eC) * tx + bias_y
    eB = float(grid[iz, ix + 1])
    return eA + (eB - eA) * tx + (eD - eB) * tz + bias_y


def subdivide_polyline(pts: list[list[float]], max_step_ft: float) -> list[tuple[float, float, float]]:
    if len(pts) < 2:
        return [(float(p[0]), float(p[1]), float(p[2])) for p in pts]
    out: list[tuple[float, float, float]] = [(float(pts[0][0]), float(pts[0][1]), float(pts[0][2]))]
    for i in range(len(pts) - 1):
        p0 = pts[i]
        p1 = pts[i + 1]
        seg_len = math.hypot(p1[0] - p0[0], p1[1] - p0[1])
        steps = max(1, int(math.ceil(seg_len / max_step_ft)))
        for k in range(1, steps + 1):
            t = k / steps
            out.append((
                float(p0[0] + (p1[0] - p0[0]) * t),
                float(p0[1] + (p1[1] - p0[1]) * t),
                float(p0[2] + (p1[2] - p0[2]) * t),
            ))
    return out


def build_conformed_ribbon_stations(
    seg: dict,
    sample_surface_y,
) -> tuple[list[tuple[float, float]], list[tuple[float, float]], list[tuple[float, float]], list[float], list[float], list[float], float]:
    pts = subdivide_polyline(seg["pts"], MAX_ROAD_SPAN_FT)
    n = len(pts)
    half_w = max(3.5, float(seg["widthFt"]) * 0.5)
    y_off = ROAD_Y_OFFSET.get(seg["cls"], 0.35)

    l_xz: list[tuple[float, float]] = []
    c_xz: list[tuple[float, float]] = []
    r_xz: list[tuple[float, float]] = []
    ly = [0.0] * n
    cy = [0.0] * n
    ry = [0.0] * n

    for i in range(n):
        px, pz, fb = pts[i]
        if i == 0:
            dx, dz = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
            ln = max(1e-4, math.hypot(dx, dz))
            nx, nz = -dz / ln, dx / ln
        elif i == n - 1:
            dx, dz = pts[n - 1][0] - pts[n - 2][0], pts[n - 1][1] - pts[n - 2][1]
            ln = max(1e-4, math.hypot(dx, dz))
            nx, nz = -dz / ln, dx / ln
        else:
            dx0, dz0 = pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]
            l0 = max(1e-4, math.hypot(dx0, dz0))
            n0x, n0z = -dz0 / l0, dx0 / l0
            dx1, dz1 = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            l1 = max(1e-4, math.hypot(dx1, dz1))
            n1x, n1z = -dz1 / l1, dx1 / l1
            bx, bz = n0x + n1x, n0z + n1z
            b_len = math.hypot(bx, bz)
            if b_len < 1e-3:
                nx, nz = n0x, n0z
            else:
                ux, uz = bx / b_len, bz / b_len
                dot = max(0.45, ux * n0x + uz * n0z)
                scale = min(1.6, 1.0 / dot)
                nx, nz = ux * scale, uz * scale

        lx_i, lz_i = px - nx * half_w, pz - nz * half_w
        rx_i, rz_i = px + nx * half_w, pz + nz * half_w
        l_xz.append((lx_i, lz_i))
        c_xz.append((px, pz))
        r_xz.append((rx_i, rz_i))

        ly[i] = sample_surface_y(lx_i, lz_i, fb) + y_off
        cy[i] = sample_surface_y(px, pz, fb) + y_off
        ry[i] = sample_surface_y(rx_i, rz_i, fb) + y_off

    t_steps = max(2, int(math.ceil(half_w / 10.0)))
    for i in range(n):
        fb = pts[i][2]
        lx_i, lz_i = l_xz[i]
        cx_i, cz_i = c_xz[i]
        rx_i, rz_i = r_xz[i]
        for k in range(1, t_steps):
            t = k / t_steps
            target_l = sample_surface_y(lx_i + (cx_i - lx_i) * t, lz_i + (cz_i - lz_i) * t, fb) + y_off
            cur_l = ly[i] + (cy[i] - ly[i]) * t
            if target_l > cur_l:
                d = target_l - cur_l
                ly[i] += d
                cy[i] += d
            target_r = sample_surface_y(cx_i + (rx_i - cx_i) * t, cz_i + (rz_i - cz_i) * t, fb) + y_off
            cur_r = cy[i] + (ry[i] - cy[i]) * t
            if target_r > cur_r:
                d = target_r - cur_r
                cy[i] += d
                ry[i] += d

    for i in range(n - 1):
        fb_mid = 0.5 * (pts[i][2] + pts[i + 1][2])
        lx0, lz0 = l_xz[i]
        lx1, lz1 = l_xz[i + 1]
        cx0, cz0 = c_xz[i]
        cx1, cz1 = c_xz[i + 1]
        rx0, rz0 = r_xz[i]
        rx1, rz1 = r_xz[i + 1]

        def lift_pair(x0: float, z0: float, x1: float, z1: float, a: list[float], ia: int, b: list[float], ib: int) -> None:
            target = sample_surface_y(0.5 * (x0 + x1), 0.5 * (z0 + z1), fb_mid) + y_off
            cur = 0.5 * (a[ia] + b[ib])
            if target > cur:
                d = target - cur
                a[ia] += d
                b[ib] += d

        def lift_tri(x0: float, z0: float, x1: float, z1: float, x2: float, z2: float,
                     a: list[float], ia: int, b: list[float], ib: int, c: list[float], ic: int) -> None:
            target = sample_surface_y((x0 + x1 + x2) / 3.0, (z0 + z1 + z2) / 3.0, fb_mid) + y_off
            cur = (a[ia] + b[ib] + c[ic]) / 3.0
            if target > cur:
                d = target - cur
                a[ia] += d
                b[ib] += d
                c[ic] += d

        lift_pair(lx0, lz0, lx1, lz1, ly, i, ly, i + 1)
        lift_pair(cx0, cz0, cx1, cz1, cy, i, cy, i + 1)
        lift_pair(rx0, rz0, rx1, rz1, ry, i, ry, i + 1)
        lift_pair(lx0, lz0, cx1, cz1, ly, i, cy, i + 1)
        lift_pair(cx0, cz0, rx1, rz1, cy, i, ry, i + 1)

        lift_tri(lx0, lz0, cx0, cz0, cx1, cz1, ly, i, cy, i, cy, i + 1)
        lift_tri(lx0, lz0, cx1, cz1, lx1, lz1, ly, i, cy, i + 1, ly, i + 1)
        lift_tri(cx0, cz0, rx0, rz0, rx1, rz1, cy, i, ry, i, ry, i + 1)
        lift_tri(cx0, cz0, rx1, rz1, cx1, cz1, cy, i, ry, i + 1, cy, i + 1)

        if half_w > 18.0:
            lmx, lmz = 0.5 * (lx0 + lx1), 0.5 * (lz0 + lz1)
            cmx, cmz = 0.5 * (cx0 + cx1), 0.5 * (cz0 + cz1)
            rmx, rmz = 0.5 * (rx0 + rx1), 0.5 * (rz0 + rz1)
            for t in (0.25, 0.5, 0.75):
                target_l = sample_surface_y(lmx + (cmx - lmx) * t, lmz + (cmz - lmz) * t, fb_mid) + y_off
                cur_l = 0.5 * ((ly[i] + (cy[i] - ly[i]) * t) + (ly[i + 1] + (cy[i + 1] - ly[i + 1]) * t))
                if target_l > cur_l:
                    d = target_l - cur_l
                    ly[i] += d
                    ly[i + 1] += d
                    cy[i] += d
                    cy[i + 1] += d
                target_r = sample_surface_y(cmx + (rmx - cmx) * t, cmz + (rmz - cmz) * t, fb_mid) + y_off
                cur_r = 0.5 * ((cy[i] + (ry[i] - cy[i]) * t) + (cy[i + 1] + (ry[i + 1] - cy[i + 1]) * t))
                if target_r > cur_r:
                    d = target_r - cur_r
                    cy[i] += d
                    cy[i + 1] += d
                    ry[i] += d
                    ry[i + 1] += d

    return l_xz, c_xz, r_xz, ly, cy, ry, half_w



def main() -> int:
    print("=== 1. Verifying Buildings, Landmarks & Search Index ===")
    manifest_path = BLDG_DIR / "manifest.json"
    landmarks_path = BLDG_DIR / "landmarks.json"
    search_path = BLDG_DIR / "search_index.json"
    assert manifest_path.exists(), f"Missing {manifest_path}"
    assert landmarks_path.exists(), f"Missing {landmarks_path}"
    assert search_path.exists(), f"Missing {search_path}"

    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    landmarks_data = json.loads(landmarks_path.read_text(encoding="utf-8"))
    search_index = json.loads(search_path.read_text(encoding="utf-8"))

    assert manifest["conventions"]["crs"] == "EPSG:2249"
    assert abs(manifest["conventions"]["originStatePlaneFtUS"]["E0"] - E0) < 1e-6
    assert abs(manifest["conventions"]["originStatePlaneFtUS"]["N0"] - N0) < 1e-6

    expected_nbs = {"west_end", "center", "east_end", "upland", "seashore"}
    found_nbs = {n["id"] for n in manifest["neighborhoods"]}
    assert found_nbs == expected_nbs, f"Neighborhood mismatch: {found_nbs} vs {expected_nbs}"

    lm_masked_ids = set(manifest["heroMasking"]["heroLandmarksExcludedStructIds"])
    all_buildings: list[dict] = []
    all_bldg_polys: list[Polygon] = []

    for nb in manifest["neighborhoods"]:
        nb_file = BLDG_DIR / nb["file"]
        assert nb_file.exists(), f"Missing neighborhood file {nb_file}"
        nb_data = json.loads(nb_file.read_text(encoding="utf-8"))
        assert len(nb_data["buildings"]) == nb["count"]
        for b in nb_data["buildings"]:
            all_buildings.append(b)
            ring = b["ring"]
            assert len(ring) >= 3, f"Invalid ring len on {b['id']}"
            for x, z in ring:
                assert math.isfinite(x) and math.isfinite(z), f"Non-finite coord on {b['id']}"
            assert math.isfinite(b["groundNavd88Ft"]) and 2.0 <= b["groundNavd88Ft"] <= 130.0, (
                f"Invalid groundNavd88Ft on {b['id']}: {b['groundNavd88Ft']}"
            )
            assert math.isfinite(b["eaveFt"]) and math.isfinite(b["ridgeFt"]), f"Non-finite height on {b['id']}"
            assert b["eaveFt"] >= 8.0, f"eaveFt < 8 ft on {b['id']}: {b['eaveFt']}"
            assert b["ridgeFt"] > b["eaveFt"], f"ridgeFt <= eaveFt on {b['id']}: {b['ridgeFt']} vs {b['eaveFt']}"
            assert b["roofType"] in ("gable", "hip", "flat", "shed"), f"Bad roofType {b['roofType']}"

            # Check MacMillan Pier Hero Masking (zero duplicate pier footprints)
            xp, zp = town_to_pier_local(b["cx"], b["cz"])
            assert not (0.0 <= zp <= 1350.0 and -130.0 <= xp <= 400.0), (
                f"Unmasked building inside MacMillan Pier hero zone: {b['id']} (xp={xp:.1f}, s={zp:.1f})"
            )
            assert b["id"] not in lm_masked_ids, f"Hero landmark footprint leaked into buildings: {b['id']}"
            poly = Polygon(ring)
            if not poly.is_valid:
                poly = poly.buffer(0)
            all_bldg_polys.append(poly)

    total_bldgs = len(all_buildings)
    assert 3000 <= total_bldgs <= 3300, f"Building count {total_bldgs} outside [3000, 3300]"
    joined = sum(1 for b in all_buildings if b.get("locId"))
    join_rate = joined / total_bldgs
    assert join_rate >= 0.85, f"Parcel join rate {join_rate:.3f} < 0.85"

    roof_counts = Counter(b["roofType"] for b in all_buildings)
    print(
        f"  Buildings: {total_bldgs:,} across 5 neighborhoods, parcel join={joined:,}/{total_bldgs:,} ({100*join_rate:.1f}%)"
    )
    print(f"  Roof types: {dict(roof_counts)} | Pier & Landmark hero masking=0 duplicates [PASS]")

    # Verify landmarks
    lms = {lm["id"]: lm for lm in landmarks_data["landmarks"]}
    required_lms = [
        "pilgrim_monument",
        "town_hall",
        "public_library",
        "long_point_light",
        "wood_end_light",
        "race_point_light",
        "uscg_station_provincetown",
        "uscg_race_point",
        "pvc_airport",
        "wastewater_plant",
        "fire_station",
    ]
    for req in required_lms:
        assert req in lms, f"Missing hero landmark: {req}"
        lm = lms[req]
        assert all(math.isfinite(v) for v in lm["townXYZ"])
        assert all(math.isfinite(v) for v in lm["epsg2249"])
    pm = lms["pilgrim_monument"]
    assert 80.0 <= pm["groundNavd88Ft"] <= 105.0, f"Pilgrim Monument ground {pm['groundNavd88Ft']} unexpected"
    assert "runway" in lms["pvc_airport"] and lms["pvc_airport"]["runway"]["lengthFt"] > 3000.0
    print(
        f"  Landmarks: {len(lms)} verified (Pilgrim Monument ground={pm['groundNavd88Ft']:+.2f}' NAVD88, "
        f"PVC Runway={lms['pvc_airport']['runway']['lengthFt']:,.0f} ft) [PASS]"
    )

    # Verify search index
    assert len(search_index) >= 1800, f"Search index too small: {len(search_index)}"
    for item in search_index:
        assert len(item) == 7, f"Bad search item len: {item}"
        assert isinstance(item[0], str) and isinstance(item[1], str) and isinstance(item[2], str)
        assert all(math.isfinite(float(item[k])) for k in (3, 4, 5))
        assert item[6] in expected_nbs
    labels_txt = " ".join(x[1] for x in search_index)
    assert "Pilgrim Monument" in labels_txt and "Commercial St" in labels_txt
    print(f"  Search index: {len(search_index):,} entries [PASS]")

    print("\n=== 2. Verifying Roads, Trails & PVC Runway ===")
    roads_path = ROADS_DIR / "roads.json"
    assert roads_path.exists(), f"Missing {roads_path}"
    roads_data = json.loads(roads_path.read_text(encoding="utf-8"))
    segs = roads_data["segments"]
    assert len(segs) >= 600, f"Road segment count {len(segs)} < 600"
    total_miles = float(roads_data["totalMiles"])
    assert 40.0 <= total_miles <= 65.0, f"Road totalMiles {total_miles:.2f} outside [40, 65]"

    cls_counts = Counter(s["cls"] for s in segs)
    for req_cls in ("route6", "commercial", "arterial", "local", "trail", "runway"):
        assert cls_counts[req_cls] > 0, f"Missing road class: {req_cls}"

    rt6_segs = [s for s in segs if s["cls"] == "route6"]
    comm_segs = [s for s in segs if s["cls"] == "commercial"]
    trail_segs = [s for s in segs if s["cls"] == "trail"]
    assert any(s["oneway"] for s in comm_segs), "Commercial St missing oneway=True segments"
    assert any("Province Lands" in s["name"] for s in trail_segs), "Missing Province Lands Bike Trail"

    road_mask_lines: list[tuple[LineString, float]] = []
    for s in segs:
        pts = s["pts"]
        assert len(pts) >= 2
        for x, z, el in pts:
            assert math.isfinite(x) and math.isfinite(z) and math.isfinite(el)
            assert 2.0 <= el <= 150.0, f"Unreasonable road elev {el} on {s['name']}"
        assert math.isfinite(s["minElevFt"]) and s["lengthFt"] > 0
        road_mask_lines.append((LineString([(p[0], p[1]) for p in pts]), float(s["widthFt"])))

    print(
        f"  Roads: {len(segs):,} segments, {total_miles:.2f} mi | classes={dict(cls_counts)} | "
        f"Route 6={len(rt6_segs)} segs, Commercial St={len(comm_segs)} segs "
        f"({sum(1 for s in comm_segs if s['oneway'])} oneway) [PASS]"
    )

    print("\n=== 2B. Road-vs-Terrain 10-ft Zero-Clip Regression Check ===")
    terrain_manifest_path = TERRAIN_DIR / "manifest.json"
    assert terrain_manifest_path.exists(), f"Missing {terrain_manifest_path}"
    t_manifest = json.loads(terrain_manifest_path.read_text(encoding="utf-8"))
    lod2_meta, lod2_tiles = load_terrain_lod(t_manifest, "lod2")
    lod1_meta, lod1_tiles = load_terrain_lod(t_manifest, "lod1")

    assert int(lod2_meta["cols"]) == 5, f"Expected LOD2 cols == 5, got {lod2_meta['cols']}"
    assert float(lod2_meta["bounds"]["xMax"]) == 12000.0, (
        f"Expected LOD2 xMax == 12000.0, got {lod2_meta['bounds']['xMax']}"
    )

    def sample_rendered_terrain(x: float, z: float, fallback: float | None = None) -> float:
        val = sample_lod_tri(lod2_meta, lod2_tiles, x, z, LOD_BIAS_FT["lod2"])
        if val is not None:
            return val
        val = sample_lod_tri(lod1_meta, lod1_tiles, x, z, LOD_BIAS_FT["lod1"])
        if val is not None:
            return val
        if fallback is not None:
            return fallback
        raise AssertionError(f"Point ({x}, {z}) outside both LOD2 and LOD1 terrain bounds!")

    # Verify all East End Route 6 points (X >= -8000) are covered by LOD 2
    lod2_b = lod2_meta["bounds"]
    for s in rt6_segs:
        for px, pz, _ in s["pts"]:
            if px >= -8000.0:
                assert (
                    lod2_b["xMin"] <= px <= lod2_b["xMax"]
                    and lod2_b["zMin"] <= pz <= lod2_b["zMax"]
                ), f"Route 6 East/Town point ({px}, {pz}) on {s['id']} not covered by LOD2!"

    # Check raw terrain error at former East End Route 6 bulge site (X in [8800, 9100], Z in [-5550, -5350])
    east_end_raw_max = -999.0
    east_end_checked = 0
    for s in rt6_segs:
        for px, pz, el in s["pts"]:
            if 8800.0 <= px <= 9100.0 and -5550.0 <= pz <= -5350.0:
                terr_y = sample_rendered_terrain(px, pz)
                east_end_raw_max = max(east_end_raw_max, terr_y - (el + ROAD_Y_OFFSET["route6"]))
                east_end_checked += 1
    assert east_end_checked > 0, "No Route 6 points found in East End benchmark zone!"
    assert east_end_raw_max <= 4.0, (
        f"East End Route 6 raw terrain still elevated ({east_end_raw_max:+.2f} ft > 4.0 ft)!"
    )

    class_stats: dict[str, dict[str, object]] = {}
    rt6_clipped = 0
    total_clipped = 0
    total_samples = 0
    global_min_clearance = float("inf")

    for s in segs:
        cls = s["cls"]
        st = class_stats.setdefault(
            cls,
            {
                "segs": 0,
                "samples": 0,
                "raw_errs": [],
                "clipped": 0,
                "min_clear": float("inf"),
            },
        )
        st["segs"] = int(st["segs"]) + 1
        y_off = ROAD_Y_OFFSET.get(cls, 0.35)

        l_xz, c_xz, r_xz, ly, cy, ry, _ = build_conformed_ribbon_stations(s, sample_rendered_terrain)
        raw_pts = subdivide_polyline(s["pts"], MAX_ROAD_SPAN_FT)

        for i in range(len(c_xz) - 1):
            cx0, cz0 = c_xz[i]
            cx1, cz1 = c_xz[i + 1]
            lx0, lz0 = l_xz[i]
            lx1, lz1 = l_xz[i + 1]
            rx0, rz0 = r_xz[i]
            rx1, rz1 = r_xz[i + 1]
            span_len = math.hypot(cx1 - cx0, cz1 - cz0)
            steps = max(1, int(math.ceil(span_len / 10.0)))
            e0 = raw_pts[i][2]
            e1 = raw_pts[i + 1][2]

            for k in range(steps + 1):
                if i > 0 and k == 0:
                    continue
                t = k / steps
                dem_y = e0 + (e1 - e0) * t
                for (px, pz, rib_y) in (
                    (lx0 + (lx1 - lx0) * t, lz0 + (lz1 - lz0) * t, ly[i] + (ly[i + 1] - ly[i]) * t),
                    (cx0 + (cx1 - cx0) * t, cz0 + (cz1 - cz0) * t, cy[i] + (cy[i + 1] - cy[i]) * t),
                    (rx0 + (rx1 - rx0) * t, rz0 + (rz1 - rz0) * t, ry[i] + (ry[i + 1] - ry[i]) * t),
                ):
                    terr_y = sample_rendered_terrain(px, pz)
                    raw_err = terr_y - (dem_y + y_off)
                    st["raw_errs"].append(raw_err)
                    clearance = rib_y - terr_y
                    st["samples"] = int(st["samples"]) + 1
                    total_samples += 1
                    if clearance < float(st["min_clear"]):
                        st["min_clear"] = clearance
                    if clearance < global_min_clearance:
                        global_min_clearance = clearance
                    if clearance < -1e-4:
                        st["clipped"] = int(st["clipped"]) + 1
                        total_clipped += 1
                        if cls == "route6":
                            rt6_clipped += 1

    for cls in ("route6", "arterial", "commercial", "local", "trail", "runway"):
        if cls not in class_stats:
            continue
        st = class_stats[cls]
        errs = np.array(st["raw_errs"], dtype=np.float64)
        p95 = float(np.percentile(errs, 95))
        mx = float(errs.max())
        print(
            f"  {cls:10s}: segs={int(st['segs']):3d} | 10ft L/C/R samples={int(st['samples']):6d} | "
            f"raw_terr_diff max={mx:+5.2f}' p95={p95:+5.2f}' | "
            f"conformed clipped={int(st['clipped'])}, min_clear={float(st['min_clear']):+.3f}'"
        )

    print(
        f"  East End Route 6 raw max diff={east_end_raw_max:+.2f}' (<= 4.00' PASS) | "
        f"Total 10-ft samples={total_samples:,}, clipped={total_clipped}, "
        f"min_clearance={global_min_clearance:+.4f}' [PASS]"
    )
    assert rt6_clipped == 0, f"Route 6 has {rt6_clipped} clipped 10-ft samples!"
    assert total_clipped == 0, f"Town roads/trails have {total_clipped} clipped 10-ft samples!"

    print("\n=== 3. Verifying Tree Canopy (trees.bin + Spatial Masks) ===")
    canopy_bin_path = CANOPY_DIR / "trees.bin"
    canopy_manifest_path = CANOPY_DIR / "manifest.json"
    assert canopy_bin_path.exists(), f"Missing {canopy_bin_path}"
    assert canopy_manifest_path.exists(), f"Missing {canopy_manifest_path}"

    cm = json.loads(canopy_manifest_path.read_text(encoding="utf-8"))
    raw = canopy_bin_path.read_bytes()
    n_trees = cm["count"]
    assert 4000 <= n_trees <= 12000, f"Tree count {n_trees} outside [4000, 12000]"
    assert len(raw) == n_trees * 10, f"trees.bin byte size {len(raw)} != {n_trees * 10}"

    arr = np.frombuffer(raw, dtype=np.dtype("<i2")).reshape(n_trees, 5)
    tx = arr[:, 0].astype(np.float64)
    ty = arr[:, 1].astype(np.float64)
    tz = arr[:, 2].astype(np.float64)
    th = arr[:, 3].astype(np.float64)
    tsp = arr[:, 4]

    assert np.all(ty >= 6.0), f"Found trees below +6 ft NAVD88: min={ty.min()}"
    assert np.all((th >= 8.0) & (th <= 65.0)), f"Tree height out of [8, 65]: [{th.min()}, {th.max()}]"
    assert np.all((tsp >= 0) & (tsp <= 3)), "Invalid species_code"

    # Verify against 3.125-ft DEM (land >= 5.5 ft allowing +/-0.5 ft Int16 rounding)
    core_tif = CACHE_DIR / "work" / "core_fused_3ft_ftnavd88.tif"
    if core_tif.exists():
        with rasterio.open(core_tif) as src:
            dem = src.read(1)
            cols = np.clip(np.round((tx - CORE_X_MIN) / CORE_RES_FT).astype(np.int32), 0, src.width - 1)
            rows = np.clip(np.round((tz - CORE_Z_MIN) / CORE_RES_FT).astype(np.int32), 0, src.height - 1)
            dem_vals = dem[rows, cols]
            bad_dem = int((dem_vals < 5.2).sum())
            assert bad_dem == 0, f"Found {bad_dem} trees in water / intertidal (< 5.2 ft NAVD88)!"
    else:
        print(f"  [SKIP] Optional .cache DEM check ({core_tif} not present)")

    # Also include landmark footprints in building exclusion test
    for lm in lms.values():
        fp = lm.get("footprintXZ")
        if fp and len(fp) >= 3:
            p = Polygon(fp).buffer(0)
            if not p.is_empty:
                all_bldg_polys.append(p)

    # Verify zero trees inside building footprints or roads
    bldg_tree = STRtree(all_bldg_polys)
    r_lines = [ls for ls, _ in road_mask_lines]
    r_widths = [w for _, w in road_mask_lines]
    road_tree = STRtree(r_lines)

    # Also verify against OSM beaches / wetlands / town boundary (ways & multipolygon relations)
    osm_lc_path = CACHE_DIR / "osm" / "provincetown_landcover_osm.json"
    excl_tree = None
    excl_polys: list[Polygon] = []
    if osm_lc_path.exists():
        osm_lc = json.loads(osm_lc_path.read_text(encoding="utf-8"))
        nodes = {e["id"]: (e["lat"], e["lon"]) for e in osm_lc["elements"] if e["type"] == "node"}
        ways = {e["id"]: e for e in osm_lc["elements"] if e["type"] == "way"}
        rels = [e for e in osm_lc["elements"] if e["type"] == "relation"]
        tr = Transformer.from_crs("EPSG:4326", "EPSG:2249", always_xy=True)

        for w in ways.values():
            tags = w.get("tags", {})
            if tags.get("natural") in ("beach", "wetland", "sand"):
                nds = w.get("nodes", [])
                if len(nds) >= 3 and nds[0] == nds[-1]:
                    pts = [sp_to_town(*tr.transform(nodes[nid][1], nodes[nid][0])) for nid in nds if nid in nodes]
                    if len(pts) >= 3:
                        p = Polygon(pts).buffer(0)
                        if not p.is_empty:
                            excl_polys.append(p)
        for rel in rels:
            tags = rel.get("tags", {})
            if tags.get("natural") in ("beach", "wetland", "sand"):
                unused = []
                for m in rel.get("members", []):
                    if m.get("type") == "way" and m.get("role", "outer") in ("outer", "") and m["ref"] in ways:
                        pts = [nodes[nid] for nid in ways[m["ref"]].get("nodes", []) if nid in nodes]
                        if len(pts) >= 2:
                            unused.append(pts)
                while unused:
                    cur = list(unused.pop(0))
                    changed = True
                    while changed and cur[0] != cur[-1]:
                        changed = False
                        for idx, seg in enumerate(unused):
                            if seg[0] == cur[-1]:
                                cur.extend(seg[1:]); unused.pop(idx); changed = True; break
                            elif seg[-1] == cur[-1]:
                                cur.extend(reversed(seg[:-1])); unused.pop(idx); changed = True; break
                            elif seg[-1] == cur[0]:
                                cur = list(seg[:-1]) + cur; unused.pop(idx); changed = True; break
                            elif seg[0] == cur[0]:
                                cur = list(reversed(seg[1:])) + cur; unused.pop(idx); changed = True; break
                    if len(cur) >= 3:
                        p = Polygon([sp_to_town(*tr.transform(lon, lat)) for lat, lon in cur]).buffer(0)
                        if not p.is_empty:
                            excl_polys.append(p)
        excl_tree = STRtree(excl_polys) if excl_polys else None
    else:
        print(f"  [SKIP] Optional .cache OSM landcover exclusion check ({osm_lc_path} not present)")

    bldg_hits = 0
    road_hits = 0
    beach_wet_hits = 0
    for i in range(n_trees):
        pt = Point(float(tx[i]), float(tz[i]))
        for bi in bldg_tree.query(pt):
            if all_bldg_polys[bi].contains(pt):
                bldg_hits += 1
                break
        for ri in road_tree.query(pt.buffer(55.0)):
            if r_lines[ri].distance(pt) < 0.5 * r_widths[ri]:
                road_hits += 1
                break
        if excl_tree is not None:
            for ei in excl_tree.query(pt):
                if excl_polys[ei].contains(pt):
                    beach_wet_hits += 1
                    break

    assert bldg_hits == 0, f"Found {bldg_hits} trees inside building footprints!"
    assert road_hits == 0, f"Found {road_hits} trees inside roads/trails/runway!"
    assert beach_wet_hits == 0, f"Found {beach_wet_hits} trees inside OSM beaches/wetlands!"

    print(
        f"  Canopy: {n_trees:,} trees ({canopy_bin_path.stat().st_size / 1024:.1f} KB), "
        f"elev=[{ty.min():.0f}, {ty.max():.0f}] ft NAVD88, "
        f"bldg_hits=0, road_hits=0, beach_wetland_hits=0 [PASS]"
    )

    print("\n=== 4. Directory Sizes ===")
    b_bytes = sum(p.stat().st_size for p in BLDG_DIR.rglob("*") if p.is_file())
    r_bytes = sum(p.stat().st_size for p in ROADS_DIR.rglob("*") if p.is_file())
    c_bytes = sum(p.stat().st_size for p in CANOPY_DIR.rglob("*") if p.is_file())
    phase2_bytes = b_bytes + r_bytes + c_bytes
    phase2_mb = phase2_bytes / (1024 * 1024)

    all_public_bytes = sum(p.stat().st_size for p in (ROOT_DIR / "public" / "data").rglob("*") if p.is_file())
    all_public_mb = all_public_bytes / (1024 * 1024)

    print(f"  public/data/buildings/ = {b_bytes / 1024:7.1f} KB")
    print(f"  public/data/roads/     = {r_bytes / 1024:7.1f} KB")
    print(f"  public/data/canopy/    = {c_bytes / 1024:7.1f} KB")
    print(f"  PHASE 2 TOTAL          = {phase2_mb:7.2f} MB (limit <= 3.50 MB)")
    print(f"  ALL public/data/ TOTAL = {all_public_mb:7.2f} MB (limit <= 15.00 MB)")

    assert phase2_mb <= 3.5, f"Phase 2 runtime data {phase2_mb:.2f} MB exceeds 3.50 MB!"
    assert all_public_mb <= 15.0, f"All public/data/ {all_public_mb:.2f} MB exceeds 15.00 MB!"

    print("\nALL BUILDINGS, LANDMARKS, ROADS & CANOPY VERIFICATION CHECKS PASSED!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
