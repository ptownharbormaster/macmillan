#!/usr/bin/env python3
"""
Phase 3B (#5) Verification Suite:
Validates harbor_bathy.bin, MassDEP eelgrass.json, navigation.json (USCG Aids to Navigation,
mooring fields & depths, fairway spline depths), zero NaNs, and public/data/marine/ size <= 500 KB.
"""

from __future__ import annotations

import json
import math
import os
import sys
from collections import Counter
from pathlib import Path

try:
    import numpy as np
except ModuleNotFoundError:
    if os.path.exists("/usr/bin/python3") and os.path.realpath(sys.executable) != "/usr/bin/python3":
        os.execv("/usr/bin/python3", ["/usr/bin/python3", *sys.argv])
    raise

ROOT_DIR = Path(__file__).resolve().parent.parent
MARINE_DIR = ROOT_DIR / "public" / "data" / "marine"

E0 = 1013485.78
N0 = 2846356.57
NAVD88_IN_MLW = 4.95


def load_bathy(manifest: dict) -> np.ndarray:
    hb = manifest["harborBathy"]
    p = MARINE_DIR / hb["file"]
    assert p.exists(), f"Missing {p}"
    raw = p.read_bytes()
    nx, nz = hb["nx"], hb["nz"]
    assert (nx, nz) == (256, 256), f"Expected 256x256, got {nx}x{nz}"
    assert len(raw) == nx * nz * 2, f"Byte size mismatch: {len(raw)} != {nx * nz * 2}"
    arr_i = np.frombuffer(raw, dtype=np.dtype("<i2")).reshape(nz, nx)
    assert int((arr_i == hb["nodata"]).sum()) == 0, "Found nodata cells in harbor_bathy.bin!"
    arr_f = arr_i.astype(np.float64) * hb["scaleFt"] + hb["offsetFt"]
    assert np.isfinite(arr_f).all(), "Found non-finite values in harbor_bathy.bin!"
    return arr_f


def sample_bathy_bilinear(hb: dict, arr: np.ndarray, x: float, z: float) -> float:
    b = hb["bounds"]
    nx, nz = hb["nx"], hb["nz"]
    dx, dz = hb["dx"], hb["dz"]
    fx = max(0.0, min(nx - 1.0001, (x - b["xMin"]) / dx - 0.5))
    fz = max(0.0, min(nz - 1.0001, (z - b["zMin"]) / dz - 0.5))
    ix = min(nx - 2, max(0, int(math.floor(fx))))
    iz = min(nz - 2, max(0, int(math.floor(fz))))
    tx = fx - ix
    tz = fz - iz
    return float(
        (arr[iz, ix] * (1.0 - tx) + arr[iz, ix + 1] * tx) * (1.0 - tz)
        + (arr[iz + 1, ix] * (1.0 - tx) + arr[iz + 1, ix + 1] * tx) * tz
    )


def main() -> int:
    manifest_path = MARINE_DIR / "manifest.json"
    assert manifest_path.exists(), f"Missing {manifest_path}"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    print("=== 1. Harbor Bathymetry (256x256 Int16) & Bounds ===")
    conv = manifest["conventions"]
    assert conv["crs"] == "EPSG:2249"
    assert abs(conv["originStatePlaneFtUS"]["E0"] - E0) < 1e-6
    assert abs(conv["originStatePlaneFtUS"]["N0"] - N0) < 1e-6
    assert abs(conv["navd88InMlwFt"] - NAVD88_IN_MLW) < 1e-6

    hb = manifest["harborBathy"]
    assert hb["bounds"] == {"xMin": -10000.0, "xMax": 8000.0, "zMin": -4000.0, "zMax": 14000.0}
    bathy = load_bathy(manifest)
    print(f"  harbor_bathy.bin: 256x256 Int16, 0 NaNs, range=[{bathy.min():.2f}, {bathy.max():.2f}] ft NAVD88 [PASS]")

    # Verify key bathymetric features
    harbor_ctr = sample_bathy_bilinear(hb, bathy, 1500.0, 1500.0)
    ferry_basin = sample_bathy_bilinear(hb, bathy, 650.0, 750.0)
    long_pt = sample_bathy_bilinear(hb, bathy, 4358.44, 6436.07)
    outer_bay = sample_bathy_bilinear(hb, bathy, 5500.0, 11500.0)
    print(
        f"  Spot checks: Harbor(1500,1500)={harbor_ctr:+.2f}' | FerryBasin(650,750)={ferry_basin:+.2f}' | "
        f"LongPt={long_pt:+.2f}' | OuterBay(5500,11500)={outer_bay:+.2f}' NAVD88"
    )
    assert harbor_ctr < -15.0 and ferry_basin < -12.0, "Harbor / Ferry basin too shallow!"
    assert long_pt > 2.0, "Long Point Spit should be above +2 ft NAVD88!"
    assert outer_bay < -60.0, "Outer bay south of Long Point should be deep water!"

    print("\n=== 2. Navigation Aids, Moorings & Fairway Splines ===")
    nav = json.loads((MARINE_DIR / "navigation.json").read_text(encoding="utf-8"))
    aids = nav["navAids"]
    aid_ids = {a["id"] for a in aids}
    for req in (
        "long_point_light",
        "wood_end_light",
        "race_point_light",
        "east_brk_west_light",
        "east_brk_east_light",
        "west_end_brk_beacon",
        "buoy_g1",
        "buoy_r2",
        "buoy_g3",
        "buoy_r4",
    ):
        assert req in aid_ids, f"Missing required navAid: {req}"

    for a in aids:
        if a["kind"].startswith("buoy_"):
            d = sample_bathy_bilinear(hb, bathy, a["x"], a["z"])
            assert d <= -14.0, f"Channel buoy {a['id']} at ({a['x']},{a['z']}) depth {d:.2f} >= -14 ft!"
            print(f"  Buoy {a['shortLabel']:5s} ({a['characteristic']:9s}): depth={d:.1f}' NAVD88 [PASS]")

    moorings = nav["moorings"]
    fields = nav["mooringFields"]
    assert 80 <= len(moorings) <= 120, f"Mooring count {len(moorings)} outside [80, 120]"
    assert len(fields) == 4, f"Expected 4 mooring fields, got {len(fields)}"
    field_counts = Counter(m["fieldId"] for m in moorings)
    for m in moorings:
        d = sample_bathy_bilinear(hb, bathy, m["x"], m["z"])
        assert d <= -2.5, f"Mooring {m['id']} too shallow: {d:.2f}' > -2.5' NAVD88!"
        assert 35.0 <= m["swingRadiusFt"] <= 55.0, f"Mooring {m['id']} swing radius {m['swingRadiusFt']} out of range!"
        assert math.isfinite(m["x"]) and math.isfinite(m["z"])
    print(f"  Moorings: {len(moorings)} valid moorings across 4 fields ({dict(field_counts)}), all <= -2.5' NAVD88 [PASS]")

    fairways = nav["fairways"]
    assert len(fairways) >= 5, f"Expected >= 5 fairways, got {len(fairways)}"
    for fw in fairways:
        wps = fw["waypoints"]
        assert len(wps) >= 4
        max_d = -999.0
        for i in range(len(wps) - 1):
            x0, z0 = wps[i]
            x1, z1 = wps[i + 1]
            steps = max(2, int(math.ceil(math.hypot(x1 - x0, z1 - z0) / 40.0)))
            for k in range(steps + 1):
                t = k / steps
                d = sample_bathy_bilinear(hb, bathy, x0 + (x1 - x0) * t, z0 + (z1 - z0) * t)
                max_d = max(max_d, d)
        limit = -3.0 if fw["id"] == "harbor_launch" else -10.5
        assert max_d <= limit, f"Fairway {fw['id']} max seabed {max_d:.2f}' > limit {limit:.2f}'!"
        print(f"  Fairway {fw['id']:15s}: max seabed along spline={max_d:+.2f}' NAVD88 [PASS]")

    print("\n=== 3. MassDEP Eelgrass Polygons ===")
    eel = json.loads((MARINE_DIR / "eelgrass.json").read_text(encoding="utf-8"))
    beds = eel["beds"]
    assert len(beds) >= 2, f"Expected >= 2 eelgrass beds, got {len(beds)}"
    for b in beds:
        assert len(b["rings"]) >= 1 and len(b["rings"][0]) >= 3
        for ring in b["rings"]:
            for x, z in ring:
                assert -11000.0 <= x <= 9000.0 and -5000.0 <= z <= 15000.0
    print(f"  eelgrass.json: {len(beds)} polygons, {eel['totalAcres']:.2f} acres in harbor [PASS]")

    print("\n=== 4. Directory Size Check (<= 500 KB) ===")
    files = [p for p in MARINE_DIR.rglob("*") if p.is_file()]
    total_bytes = sum(p.stat().st_size for p in files)
    total_kb = total_bytes / 1024.0
    for p in sorted(files):
        print(f"  - {p.name:20s}: {p.stat().st_size / 1024.0:6.1f} KB")
    print(f"  TOTAL public/data/marine/ = {total_kb:.1f} KB (limit <= 500.0 KB)")
    assert total_kb <= 500.0, f"public/data/marine/ size {total_kb:.1f} KB exceeds 500 KB!"

    print("\nALL PHASE 3B MARINE VERIFICATION CHECKS PASSED!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
