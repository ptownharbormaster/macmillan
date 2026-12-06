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


def town_to_pier_local(x: float, z: float) -> tuple[float, float]:
    return float(-x * COS_AZ - z * SIN_AZ), float(S0 + x * SIN_AZ - z * COS_AZ)


def sp_to_town(e: float, n: float) -> tuple[float, float]:
    return float(e - E0), float(-(n - N0))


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
    with rasterio.open(core_tif) as src:
        dem = src.read(1)
        cols = np.clip(np.round((tx - CORE_X_MIN) / CORE_RES_FT).astype(np.int32), 0, src.width - 1)
        rows = np.clip(np.round((tz - CORE_Z_MIN) / CORE_RES_FT).astype(np.int32), 0, src.height - 1)
        dem_vals = dem[rows, cols]
        bad_dem = int((dem_vals < 5.2).sum())
        assert bad_dem == 0, f"Found {bad_dem} trees in water / intertidal (< 5.2 ft NAVD88)!"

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
    osm_lc = json.loads((CACHE_DIR / "osm" / "provincetown_landcover_osm.json").read_text(encoding="utf-8"))
    nodes = {e["id"]: (e["lat"], e["lon"]) for e in osm_lc["elements"] if e["type"] == "node"}
    ways = {e["id"]: e for e in osm_lc["elements"] if e["type"] == "way"}
    rels = [e for e in osm_lc["elements"] if e["type"] == "relation"]
    tr = Transformer.from_crs("EPSG:4326", "EPSG:2249", always_xy=True)

    excl_polys = []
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
