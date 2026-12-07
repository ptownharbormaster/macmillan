#!/usr/bin/env python3
"""
Phase 3A (#4) Step 3A-1 Verification Suite:
Validates spatial alignment, Priority-Flood monotonicity & connectivity physics,
barrier scenario protection deltas, compound drainage pockets, MA CZM MC-FRM
monotonicity, FEMA NFHL polygons, asset exposure sidecar (3,282 buildings &
785 roads), and directory sizes in public/data/flood/.
"""

from __future__ import annotations

import gzip
import json
import math
import os
import sys
from collections import Counter
from pathlib import Path

try:
    import numpy as np
    from pyproj import Transformer
except ModuleNotFoundError:
    if os.path.exists("/usr/bin/python3") and os.path.realpath(sys.executable) != "/usr/bin/python3":
        os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv])
    raise

ROOT_DIR = Path(__file__).resolve().parent.parent
FLOOD_DIR = ROOT_DIR / "public" / "data" / "flood"

E0 = 1013485.78
N0 = 2846356.57
NAVD88_IN_MLW = 4.95
NX = 512
NZ = 384


def ll_to_town(lat: float, lon: float) -> tuple[float, float]:
    tr = Transformer.from_crs("EPSG:4326", "EPSG:2249", always_xy=True)
    e, n = tr.transform(lon, lat)
    return float(e - E0), float(-(n - N0))


def load_i16(path: Path, scale_ft: float = 0.02, offset_ft: float = 0.0, nodata: int = -32768) -> np.ndarray:
    assert path.exists(), f"Missing {path}"
    raw = path.read_bytes()
    expected = NX * NZ * 2
    assert len(raw) == expected, f"{path}: byte size {len(raw)} != {expected}"
    arr_i = np.frombuffer(raw, dtype=np.dtype("<i2")).reshape(NZ, NX)
    assert int((arr_i == nodata).sum()) == 0, f"{path}: contains nodata cells"
    arr_f = arr_i.astype(np.float64) * scale_ft + offset_ft
    assert np.isfinite(arr_f).all(), f"{path}: contains non-finite values"
    return arr_f


def load_u8(path: Path) -> np.ndarray:
    assert path.exists(), f"Missing {path}"
    raw = path.read_bytes()
    expected = NX * NZ
    assert len(raw) == expected, f"{path}: byte size {len(raw)} != {expected}"
    return np.frombuffer(raw, dtype=np.uint8).reshape(NZ, NX)


def sample_cell(grid_meta: dict, arr: np.ndarray, x: float, z: float) -> float:
    c = min(grid_meta["nx"] - 1, max(0, int(math.floor((x - grid_meta["xMin"]) / grid_meta["dx"]))))
    r = min(grid_meta["nz"] - 1, max(0, int(math.floor((z - grid_meta["zMin"]) / grid_meta["dz"]))))
    return float(arr[r, c])


def main() -> int:
    manifest_path = FLOOD_DIR / "manifest.json"
    assert manifest_path.exists(), f"Missing {manifest_path}"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    print("=== 1. Manifest & Coordinate Conventions ===")
    conv = manifest["conventions"]
    assert conv["crs"] == "EPSG:2249"
    assert abs(conv["originStatePlaneFtUS"]["E0"] - E0) < 1e-6
    assert abs(conv["originStatePlaneFtUS"]["N0"] - N0) < 1e-6
    assert abs(conv["navd88InMlwFt"] - NAVD88_IN_MLW) < 1e-6
    assert "row 0 = zMin" in conv["rowOrder"]
    assert "col 0 = xMin" in conv["colOrder"]

    t_meta = manifest["grids"]["town"]
    c_meta = manifest["grids"]["core"]
    assert (t_meta["nx"], t_meta["nz"], t_meta["dx"]) == (512, 384, 62.5)
    assert (t_meta["xMin"], t_meta["xMax"], t_meta["zMin"], t_meta["zMax"]) == (-20000.0, 12000.0, -14000.0, 10000.0)
    assert (c_meta["nx"], c_meta["nz"], c_meta["dx"]) == (512, 384, 31.25)
    assert (c_meta["xMin"], c_meta["xMax"], c_meta["zMin"], c_meta["zMax"]) == (-8000.0, 8000.0, -6000.0, 6000.0)
    print("  Grid dimensions, bounds, and EPSG:2249 origin conventions verified [PASS]")

    print("\n=== 2. DEM Benchmarks & Priority-Flood Monotonicity ===")
    dem_town = load_i16(FLOOD_DIR / "dem_town.bin")
    dem_core = load_i16(FLOOD_DIR / "dem_core.bin")
    reach_base_town = load_i16(FLOOD_DIR / "reach_baseline_town.bin")
    reach_base_core = load_i16(FLOOD_DIR / "reach_baseline_core.bin")

    # Geographic benchmarks
    pm_x, pm_z = ll_to_town(42.0525, -70.1886)
    pm_elev = max(
        sample_cell(c_meta, dem_core, pm_x + dx, pm_z + dz)
        for dx in (-50, 0, 50)
        for dz in (-50, 0, 50)
    )
    bh_elev = max(
        sample_cell(c_meta, dem_core, dx, dz)
        for dx in (-35, 0, 35)
        for dz in (-35, 0, 35)
    )
    harbor_elev = sample_cell(c_meta, dem_core, 1500.0, 1500.0)
    harbor_reach = sample_cell(c_meta, reach_base_core, 1500.0, 1500.0)
    town_hall_dem = sample_cell(c_meta, dem_core, -895.0, -95.0)
    town_hall_reach = sample_cell(c_meta, reach_base_core, -895.0, -95.0)
    moors_dem = sample_cell(c_meta, dem_core, -3600.0, 4500.0)
    moors_reach = sample_cell(c_meta, reach_base_core, -3600.0, 4500.0)

    print(f"  MacMillan Pier Bulkhead: DEM={bh_elev:+.2f}' NAVD88")
    print(f"  Pilgrim Monument Hill:   DEM={pm_elev:+.2f}' NAVD88")
    print(f"  Provincetown Harbor:     DEM={harbor_elev:+.2f}', Reach={harbor_reach:+.2f}' NAVD88")
    print(f"  Town Hall (-895,-95):    DEM={town_hall_dem:+.2f}', Baseline Reach={town_hall_reach:+.2f}' NAVD88")
    print(f"  Moors (-3600, 4500):     DEM={moors_dem:+.2f}', Baseline Reach={moors_reach:+.2f}' NAVD88")

    assert 5.5 <= bh_elev <= 12.5, f"Unexpected bulkhead elev: {bh_elev}"
    assert 80.0 <= pm_elev <= 112.0, f"Unexpected Pilgrim Monument hill elev: {pm_elev}"
    assert harbor_elev < -10.0 and harbor_reach < -3.0, "Harbor should be submerged open water"
    # Physics check: at +6.5 ft NAVD88 (above MHW +4.35'), harbor is wet while protected low inland basins stay DRY!
    assert town_hall_reach > 6.5 and moors_reach > 6.5, (
        f"Inland basins behind seawalls/dikes leaked below +6.5' NAVD88! TH={town_hall_reach}, Moors={moors_reach}"
    )

    # Monotonicity: minReach >= dem EVERYWHERE
    viol_bt = int((reach_base_town < dem_town - 1e-6).sum())
    viol_bc = int((reach_base_core < dem_core - 1e-6).sum())
    assert viol_bt == 0 and viol_bc == 0, f"Baseline monotonicity violations: town={viol_bt}, core={viol_bc}"
    print(f"  Monotonicity (minReach >= dem): 0 violations on town & core [PASS]")

    # Verify all scenarios
    scen_ids = [s["id"] for s in manifest["scenarios"]]
    assert set(scen_ids) == {"ryder_dune", "west_end_barriers", "long_point_dike", "east_end_corridor"}
    for sid in scen_ids + ["all"]:
        rt = load_i16(FLOOD_DIR / "scenarios" / f"{sid}_town.bin")
        rc = load_i16(FLOOD_DIR / "scenarios" / f"{sid}_core.bin")
        assert int((rt < dem_town - 1e-6).sum()) == 0, f"{sid}_town: reach < dem!"
        assert int((rc < dem_core - 1e-6).sum()) == 0, f"{sid}_core: reach < dem!"
        assert int((rt < reach_base_town - 1e-6).sum()) == 0, f"{sid}_town: reach < baseline!"
        assert int((rc < reach_base_core - 1e-6).sum()) == 0, f"{sid}_core: reach < baseline!"
        if sid == "long_point_dike":
            moors_dike_core = sample_cell(c_meta, rc, -3600.0, 4500.0)
            moors_dike_town = sample_cell(t_meta, rt, -3600.0, 4500.0)
            print(
                f"  Long Point Dike protects Moors (-3600,4500): "
                f"core {moors_reach:+.2f}' -> {moors_dike_core:+.2f}' | "
                f"town -> {moors_dike_town:+.2f}' NAVD88 [PASS]"
            )
            assert moors_dike_core >= moors_reach + 2.0 and moors_dike_core >= 11.5, (
                f"Long Point Dike failed to protect Moors core: {moors_dike_core}"
            )
            assert moors_dike_town >= 12.5, f"Long Point Dike failed to protect Moors town: {moors_dike_town}"
    print("  All 4 resilience scenarios + combined 'all' passed barrier monotonicity checks [PASS]")

    print("\n=== 3. Compound Rainfall Drainage-Pocket Grids ===")
    pits_town = load_u8(FLOOD_DIR / "compound_pits_town.bin").astype(np.float64) * 0.1
    pits_core = load_u8(FLOOD_DIR / "compound_pits_core.bin").astype(np.float64) * 0.1
    nz_core = int((pits_core >= 0.5).sum())
    nz_town = int((pits_town >= 0.5).sum())
    assert nz_core > 5000 and nz_town > 5000, f"Too few compound pit cells: core={nz_core}, town={nz_town}"
    print(f"  compound_pits_core: {nz_core:,} cells >= 0.5 ft (max={pits_core.max():.1f} ft)")
    print(f"  compound_pits_town: {nz_town:,} cells >= 0.5 ft (max={pits_town.max():.1f} ft) [PASS]")

    print("\n=== 4. MA CZM MC-FRM (2030, 2050, 2070) Grids ===")
    for grid_lbl in ("town", "core"):
        areas_land = []
        areas_tot = []
        for yr in (2030, 2050, 2070):
            arr = load_u8(FLOOD_DIR / f"mcfrm_{yr}_{grid_lbl}.bin")
            land_cnt = int(((arr > 0) & (arr < 255)).sum())
            tot_cnt = int((arr > 0).sum())
            assert land_cnt > 1000, f"MC-FRM {yr} {grid_lbl} land flood cells too low: {land_cnt}"
            areas_land.append(land_cnt)
            areas_tot.append(tot_cnt)
        assert areas_land[2] >= areas_land[1] >= areas_land[0], f"MC-FRM {grid_lbl} overland not monotonic: {areas_land}"
        assert areas_tot[2] >= areas_tot[1] >= areas_tot[0], f"MC-FRM {grid_lbl} total not monotonic: {areas_tot}"
        print(f"  MC-FRM {grid_lbl:4s} flooded land cells (2030/2050/2070): {areas_land[0]:,} <= {areas_land[1]:,} <= {areas_land[2]:,} [PASS]")

    print("\n=== 5. FEMA NFHL Flood Hazard Zones ===")
    fema = json.loads((FLOOD_DIR / "fema_zones.json").read_text(encoding="utf-8"))
    zc = Counter(z["zone"] for z in fema["zones"])
    assert zc["VE"] > 0 and zc["AE"] > 0, f"Missing VE or AE FEMA polygons: {zc}"
    for z in fema["zones"]:
        for ring in z["rings"]:
            assert len(ring) >= 3
            for x, zz in ring:
                assert -20001.0 <= x <= 12001.0 and -14001.0 <= zz <= 10001.0
    print(f"  fema_zones.json: {len(fema['zones'])} polygons -> {dict(zc)} [PASS]")

    print("\n=== 6. Asset Exposure Sidecar (3,282 Buildings & 785 Roads) & Scenario Deltas ===")
    exp = json.loads((FLOOD_DIR / "asset_exposure.json").read_text(encoding="utf-8"))
    bldgs = exp["buildings"]
    roads = exp["roads"]
    assert len(bldgs) == 3282, f"Expected 3282 buildings, got {len(bldgs)}"
    assert len(roads) == 785, f"Expected 785 roads, got {len(roads)}"

    for b in bldgs:
        assert math.isfinite(b["minReach"]) and b["minReach"] >= b["groundNavd88Ft"] - 1e-6
        assert len(b["mcfrm"]) == 3 and all(math.isfinite(v) for v in b["mcfrm"])
        assert math.isfinite(b["pitFt"]) and 0.0 <= b["pitFt"] <= 25.5
        for sid in scen_ids + ["all"]:
            assert b["scenarios"][sid] >= b["minReach"] - 1e-6

    tag_counts = Counter()
    for r in roads:
        assert math.isfinite(r["minReach"]) and r["minReach"] >= r["minElevFt"] - 1e-6
        assert len(r["mcfrm"]) == 3 and all(math.isfinite(v) for v in r["mcfrm"])
        for tg in r.get("tags", []):
            tag_counts[tg] += 1
        for sid in scen_ids + ["all"]:
            assert r["scenarios"][sid] >= r["minReach"] - 1e-6

    for req_tag in ("route6", "commercial", "bradford", "west_end", "east_end"):
        assert tag_counts[req_tag] > 0, f"Missing road corridor tag: {req_tag}"
    print(f"  Verified {len(bldgs):,} buildings & {len(roads):,} roads | road tags={dict(tag_counts)} [PASS]")

    # Verify EVERY scenario saves measurable buildings, property value, and roads at +11.5 ft NAVD88!
    test_lvl = 11.5
    base_b = [b for b in bldgs if b["minReach"] <= test_lvl]
    base_r = [r for r in roads if r["minReach"] <= test_lvl]
    base_val = sum((b["totalVal"] or 0) for b in base_b)
    base_miles = sum(r["lengthFt"] for r in base_r) / 5280.0
    print(f"  Scenario Deltas at +{test_lvl:.1f}' NAVD88 (Baseline={len(base_b)} bldgs, ${base_val/1e6:,.1f}M, {len(base_r)} roads / {base_miles:.2f} mi):")
    for sid in scen_ids + ["all"]:
        sc_b = [b for b in bldgs if b["scenarios"][sid] <= test_lvl]
        sc_r = [r for r in roads if r["scenarios"][sid] <= test_lvl]
        saved_b = len(base_b) - len(sc_b)
        saved_val = base_val - sum((b["totalVal"] or 0) for b in sc_b)
        saved_r = len(base_r) - len(sc_r)
        saved_mi = base_miles - sum(r["lengthFt"] for r in sc_r) / 5280.0
        print(f"    - {sid:18s}: saves {saved_b:3d} bldgs (${saved_val/1e6:6.1f}M), {saved_r:3d} roads ({saved_mi:5.2f} mi)")
        assert saved_b > 0 and saved_val > 0, f"Scenario {sid} saved 0 buildings/value at +{test_lvl}'!"

    print("\n=== 7. Directory & Dataset Sizes ===")
    flood_files = [p for p in FLOOD_DIR.rglob("*") if p.is_file()]
    flood_bytes = sum(p.stat().st_size for p in flood_files)
    flood_gz_bytes = sum(len(gzip.compress(p.read_bytes(), compresslevel=6)) for p in flood_files)
    flood_mb = flood_bytes / (1024 * 1024)
    flood_gz_mb = flood_gz_bytes / (1024 * 1024)

    all_public_bytes = sum(p.stat().st_size for p in (ROOT_DIR / "public" / "data").rglob("*") if p.is_file())
    all_public_mb = all_public_bytes / (1024 * 1024)

    print(f"  public/data/flood/ files={len(flood_files)}, raw={flood_mb:.2f} MB, gzip={flood_gz_mb:.2f} MB")
    print(f"  ALL public/data/ TOTAL = {all_public_mb:.2f} MB (limit <= 15.00 MB)")
    assert flood_mb <= 8.5, f"public/data/flood/ raw {flood_mb:.2f} MB exceeds 8.50 MB!"
    assert flood_gz_mb <= 4.0, f"public/data/flood/ gzip {flood_gz_mb:.2f} MB exceeds 4.00 MB!"
    assert all_public_mb <= 15.0, f"Total public/data/ {all_public_mb:.2f} MB exceeds 15.00 MB!"

    print("\nALL PHASE 3A FLOOD & RESILIENCE VERIFICATION CHECKS PASSED!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
