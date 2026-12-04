#!/usr/bin/env python3
"""
Build script for the MacMillan Pier 3D Digital Twin (Provincetown, MA).

Reads authoritative Town GIS & engineering data:
  - 2025 CCS 50cm Harbor Floor Bathymetry GeoTIFF (EPSG:6348, NAVD88 m)
  - 2026 West Float Spaces GeoPackage (EPSG:2249, US survey ft)
  - 2003 Fay, Spofford & Thorndike As-Built Plans (TP-090, 70 Bents, MLW datum)
  - 2018 Bourne Consulting Engineering Stamped Marina Drawings (33925-01, A-I Control Pts)
  - 2023-2026 Foth Inspections & Phase 1 Modernization Plan

Outputs (never modifying any source files):
  - MacMillan_Pier_3D_Model.obj       (standard 3D mesh, units = ft, Y = elevation ft MLW)
  - MacMillan_Pier_3D_Digital_Twin.html (100% self-contained offline Three.js interactive twin)
  - index.html                          (GitHub Pages entry point, identical copy of Digital Twin HTML)
"""

import base64
import json
import math
import os
import struct
import subprocess
import tempfile
from pathlib import Path

BUILD_DIR = Path(__file__).resolve().parent
TOOL_DIR = BUILD_DIR.parent
REPO_ROOT = TOOL_DIR.parent.parent

CCS_DIR = REPO_ROOT / "Media, Data, and Maps/Pier & Harbor GIS/01 Source Data/CCS 2025 Harbor Survey/2025 CCS Harbor Survey Full Data"
BATHY_TIF = CCS_DIR / "QGIS/Raster/2025_PtownH_bathy_50cm_rev0.tif"
EELGRASS_SHP = CCS_DIR / "QGIS/Vector/2025_Ptown_Eelgrass_rev0.shp"
TARGETS_SHP = CCS_DIR / "QGIS/Vector/Mooring_field_rev0.shp"
WEST_FLOATS_GPKG = REPO_ROOT / "Media, Data, and Maps/Pier & Harbor GIS/02 Working Data/MacMillan Pier/MacMillan West Float Spaces 2026-10-21.gpkg"
THREE_JS_PATH = BUILD_DIR / "vendor/three.min.js"
TEMPLATE_PATH = BUILD_DIR / "viewer_template.html"
OUT_HTML = TOOL_DIR / "MacMillan_Pier_3D_Digital_Twin.html"
OUT_INDEX = TOOL_DIR / "index.html"
OUT_OBJ = TOOL_DIR / "MacMillan_Pier_3D_Model.obj"

# ---------------------------------------------------------------------------
# Coordinate Frame: Massachusetts State Plane Mainland ftUS (EPSG:2249)
# -> Local 3D Frame (x = Eastward ft, y = Up ft MLW, z = Seaward ft along STA)
# ---------------------------------------------------------------------------
E0, N0 = 1013485.78, 2846356.57  # Bulkhead west corner (ch=0), STA ~ 2+91.05
S0 = 291.05
AZ_RAD = math.radians(129.2025)  # S 50d 47m 51s E (straight pier shaft)
UX, UY = math.sin(AZ_RAD), math.cos(AZ_RAD)  # Seaward unit vector (+z)
EX, EY = -UY, UX                             # Eastward unit vector (+x)

NAVD88_IN_MLW = 4.95  # 0.0 ft NAVD88 = +4.95 ft MLW (BCE 2018 Sheet 8)
M_TO_FT = 3.280839895

# Horizontal Curve (TP-090 Sheet 10)
CURVE_R = 1200.0
CURVE_PC = 198.18
CURVE_PT = 437.81
CURVE_DELTA = math.radians(11.0 + 26.0 / 60.0 + 30.0 / 3600.0)


def sp_to_local(easting: float, northing: float):
    """Convert EPSG:2249 (E, N) ftUS -> local (x_east, z_seaward) ft."""
    de = easting - E0
    dn = northing - N0
    x = de * EX + dn * EY
    z = S0 + de * UX + dn * UY
    return (x, z)


def local_to_sp(x: float, z: float):
    """Convert local (x_east, z_seaward) ft -> EPSG:2249 (E, N) ftUS."""
    dz = z - S0
    e = E0 + dz * UX + x * EX
    n = N0 + dz * UY + x * EY
    return (e, n)


def pier_west_edge(s: float):
    """
    Returns (x_west, z_pos, heading_rad) for station s (ft from STA 0+00).
    At s >= PT (437.81): x_west = 0, z_pos = s, heading = 0.
    For s < PT: follows R=1200' circular curve (PC=198.18..PT=437.81) then straight
    tangent (0..PC) deflected -11d26'30" shoreward-westward.
    """
    if s >= CURVE_PT:
        return (0.0, s, 0.0)
    elif s >= CURVE_PC:
        theta = (CURVE_PT - s) / CURVE_R
        x = -CURVE_R * (1.0 - math.cos(theta))
        z = CURVE_PT - CURVE_R * math.sin(theta)
        return (x, z, theta)
    else:
        x_pc = -CURVE_R * (1.0 - math.cos(CURVE_DELTA))
        z_pc = CURVE_PT - CURVE_R * math.sin(CURVE_DELTA)
        d = CURVE_PC - s
        x = x_pc - d * math.sin(CURVE_DELTA)
        z = z_pc - d * math.cos(CURVE_DELTA)
        return (x, z, CURVE_DELTA)


def pier_point(s: float, offset_east: float):
    """Return local (x, z) for a point at station s and offset_east (ft) from west pier edge."""
    xw, zw, h = pier_west_edge(s)
    # Normal pointing Eastward perpendicular to pier heading h:
    # Seaward tangent is (sin(h), cos(h)), so Eastward normal is (cos(h), -sin(h))
    return (xw + offset_east * math.cos(h), zw - offset_east * math.sin(h))


# ---------------------------------------------------------------------------
# 1. Sample 2025 CCS 50cm Bathymetry GeoTIFF (01 Source Data) into Local Frame
# ---------------------------------------------------------------------------
def build_bathymetry_datasets():
    """
    Reprojects a cropped window of the canonical 01 Source Data raster
    (2025_PtownH_bathy_50cm_rev0.tif, EPSG:6348 NAVD88 m) into EPSG:2249 via gdalwarp.
    Produces:
      1) ccsBathy: high-resolution 6-ft raw sonar grid (base64 Int16, -32768 = nodata)
         preserving exact CCS survey footprint & pier shadow boundaries.
      2) bathymetry: 15-ft blended base terrain for shore/beach/under-pier context.
    """
    x_min, x_max = -480.0, 900.0
    z_min, z_max = -120.0, 1608.0

    # Bounding box in EPSG:2249 covering all four corners of local grid
    corners = [
        local_to_sp(x_min, z_min),
        local_to_sp(x_max, z_min),
        local_to_sp(x_min, z_max),
        local_to_sp(x_max, z_max),
    ]
    e_min = min(c[0] for c in corners) - 40.0
    e_max = max(c[0] for c in corners) + 40.0
    n_min = min(c[1] for c in corners) - 40.0
    n_max = max(c[1] for c in corners) + 40.0

    res_ft = 4.0
    w = int(math.ceil((e_max - e_min) / res_ft))
    h = int(math.ceil((n_max - n_min) / res_ft))

    vals = None
    if BATHY_TIF.exists():
        with tempfile.TemporaryDirectory() as tmpdir:
            bin_path = Path(tmpdir) / "bathy_2249.bin"
            cmd = [
                "gdalwarp", "-q", "-overwrite",
                "-t_srs", "EPSG:2249",
                "-te", f"{e_min:.2f}", f"{n_min:.2f}", f"{e_max:.2f}", f"{n_max:.2f}",
                "-ts", str(w), str(h),
                "-r", "bilinear",
                "-dstnodata", "-99999",
                "-of", "ENVI",
                str(BATHY_TIF), str(bin_path),
            ]
            subprocess.check_call(cmd)
            vals = struct.unpack(f"<{w * h}f", bin_path.read_bytes())

    def sample_local(x, z):
        if vals is None:
            return None
        e, n = local_to_sp(x, z)
        col = int(round((e - e_min) / (e_max - e_min) * (w - 1)))
        row = int(round((n_max - n) / (n_max - n_min) * (h - 1)))
        if 0 <= col < w and 0 <= row < h:
            v = vals[row * w + col]
            if -40.0 < v < 15.0:  # valid meters NAVD88
                return round(v * M_TO_FT + NAVD88_IN_MLW, 2)
        return None

    # --- A) High-res 6-ft raw CCS Bathymetry (Int16 * 100, -32768 = nodata) ---
    dx_hi, dz_hi = 6.0, 6.0
    nx_hi = int(round((x_max - x_min) / dx_hi)) + 1  # 231
    nz_hi = int(round((z_max - z_min) / dz_hi)) + 1  # 289
    nodata_i16 = -32768
    raw_i16 = []
    hi_valid = []
    for iz in range(nz_hi):
        z = z_min + iz * dz_hi
        for ix in range(nx_hi):
            x = x_min + ix * dx_hi
            v = sample_local(x, z)
            if v is not None:
                raw_i16.append(max(-32700, min(32700, int(round(v * 100.0)))))
                hi_valid.append(v)
            else:
                raw_i16.append(nodata_i16)

    b64_hi = base64.b64encode(struct.pack(f"<{len(raw_i16)}h", *raw_i16)).decode("ascii")
    print(f"CCS High-Res Bathymetry (6ft): {len(hi_valid)} / {nx_hi * nz_hi} real sonar cells "
          f"([{min(hi_valid):.2f}, {max(hi_valid):.2f}] ft MLW)")

    ccs_bathy = {
        "xMin": x_min, "xMax": x_max, "dx": dx_hi, "nx": nx_hi,
        "zMin": z_min, "zMax": z_max, "dz": dz_hi, "nz": nz_hi,
        "scale": 0.01, "nodata": nodata_i16,
        "validCells": len(hi_valid),
        "minMlwFt": round(min(hi_valid), 2) if hi_valid else -22.0,
        "maxMlwFt": round(max(hi_valid), 2) if hi_valid else 2.0,
        "b64": b64_hi,
        "source": "01 Source Data/CCS 2025 Harbor Survey/2025 CCS Harbor Survey Full Data/QGIS/Raster/2025_PtownH_bathy_50cm_rev0.tif",
    }

    # --- B) 15-ft blended base terrain (shoreline + under-pier prior) ---
    dx, dz = 15.0, 15.0
    z_max_base = 1605.0
    nx = int(round((x_max - x_min) / dx)) + 1  # 93
    nz = int(round((z_max_base - z_min) / dz)) + 1  # 116
    raw_grid = [[sample_local(x_min + ix * dx, z_min + iz * dz) for ix in range(nx)] for iz in range(nz)]
    valid_count = sum(1 for row in raw_grid for v in row if v is not None)
    print(f"Base Terrain (15ft): sampled {valid_count} / {nx * nz} real CCS 2025 sonar cells")

    # Fill & blend nodata cells (under pier shadow, shore beach, parking lot)
    # First compute baseline analytical shoreline/dredged surface so under-pier areas
    # smoothly reflect as-built dredge contours (Sheets 2 & 7) + beach slope
    def prior_elev(x: float, z: float) -> float:
        # Shore seawall & Lopes Square / Parking Lot
        if z < 0.0:
            return 13.5
        # Beach slope (west parking bulkhead corner extends to ~z=285 for x < -20)
        if x < -15.0 and z < 285.0:
            return 12.8
        # East beach slope from seawall (z=0, +12') down to MLW (z~165, 0')
        if z < 260.0:
            # West shoreward corner slopes more gradually
            shore_z = 215.0 if x < 0 else 155.0
            if z < shore_z:
                t = max(0.0, min(1.0, z / shore_z))
                return 12.5 * (1.0 - t) + (-1.0) * t
        # Dredged basins (from TP-090 Sheet 2 & BCE 2018 Sheet 7):
        # East Marina dredged to -9.0 ft MLW (inshore -3.0 ft MLW)
        if 40.0 <= x <= 440.0 and 450.0 <= z <= 910.0:
            return -9.0
        if 40.0 <= x <= 440.0 and 260.0 <= z < 450.0:
            t = (z - 260.0) / 190.0
            return -2.5 * (1.0 - t) + (-9.0) * t
        # West float basin (-6.0 to -10.0 ft MLW)
        if -180.0 <= x <= 40.0 and 300.0 <= z <= 920.0:
            t = (z - 300.0) / 620.0
            return -6.0 * (1.0 - t) + (-10.5) * t
        # Main area & T-Head & Ferry Barge (-13.0 to -16.5 ft MLW)
        if z >= 920.0:
            t = min(1.0, (z - 920.0) / 450.0)
            return -12.5 * (1.0 - t) + (-17.5) * t
        # General harbor slope
        return max(-18.0, min(12.0, 2.0 - 0.015 * z))

    filled = [[0.0] * nx for _ in range(nz)]
    known = [[False] * nx for _ in range(nz)]
    for iz in range(nz):
        z = z_min + iz * dz
        for ix in range(nx):
            x = x_min + ix * dx
            if raw_grid[iz][ix] is not None:
                filled[iz][ix] = raw_grid[iz][ix]
                known[iz][ix] = True
            else:
                filled[iz][ix] = prior_elev(x, z)

    # Enforce hard seawall / parking bulkhead elevation on landward cells
    for iz in range(nz):
        z = z_min + iz * dz
        for ix in range(nx):
            x = x_min + ix * dx
            if z <= 15.0 or (x <= -20.0 and z <= 275.0):
                filled[iz][ix] = 12.8
                known[iz][ix] = True

    # Smoothly diffuse unknown (pier shadow) cells for seamless transition with real sonar
    for _ in range(18):
        nxt = [row[:] for row in filled]
        for iz in range(1, nz - 1):
            for ix in range(1, nx - 1):
                if not known[iz][ix]:
                    avg = 0.25 * (filled[iz - 1][ix] + filled[iz + 1][ix] + filled[iz][ix - 1] + filled[iz][ix + 1])
                    # Anchor lightly toward engineered dredge prior under pier
                    z = z_min + iz * dz
                    x = x_min + ix * dx
                    nxt[iz][ix] = 0.85 * avg + 0.15 * prior_elev(x, z)
        filled = nxt

    flat = [round(filled[iz][ix], 2) for iz in range(nz) for ix in range(nx)]
    valid_vals = [raw_grid[iz][ix] for iz in range(nz) for ix in range(nx) if raw_grid[iz][ix] is not None]
    print(f"Bathymetry MLW range: real sonar [{min(valid_vals):.2f}, {max(valid_vals):.2f}] ft, "
          f"blended mesh [{min(flat):.2f}, {max(flat):.2f}] ft")

    base_bathy = {
        "xMin": x_min, "xMax": x_max, "dx": dx, "nx": nx,
        "zMin": z_min, "zMax": z_max_base, "dz": dz, "nz": nz,
        "values": flat,
        "source": "CCS 2025 Harbor Survey (50cm Bathymetry, NAVD88 m -> MLW ft)",
    }
    return base_bathy, ccs_bathy


def load_ccs_vectors():
    """Extract 2025 CCS Eelgrass lines and Mooring/Sonar targets inside the pier window."""
    eelgrass = []
    if EELGRASS_SHP.exists():
        out = subprocess.check_output([
            "ogr2ogr", "-f", "GeoJSON", "-t_srs", "EPSG:2249", "/vsistdout/", str(EELGRASS_SHP)
        ])
        gj = json.loads(out)

        def collect_lines(geom):
            if not geom:
                return
            t = geom["type"]
            if t == "LineString":
                yield geom["coordinates"]
            elif t == "MultiLineString":
                for line in geom["coordinates"]:
                    yield line
            elif t == "Polygon":
                for ring in geom["coordinates"]:
                    yield ring

        for feat in gj["features"]:
            for line in collect_lines(feat.get("geometry")):
                local_pts = [sp_to_local(p[0], p[1]) for p in line]
                # Keep segments near the pier window and decimate vertices < 4 ft apart
                clipped = []
                for x, z in local_pts:
                    if -560 <= x <= 980 and -160 <= z <= 1680:
                        if not clipped or math.hypot(x - clipped[-1][0], z - clipped[-1][1]) >= 4.0:
                            clipped.append([round(x, 1), round(z, 1)])
                if len(clipped) >= 2:
                    eelgrass.append(clipped)

    targets = []
    if TARGETS_SHP.exists():
        out = subprocess.check_output([
            "ogr2ogr", "-f", "GeoJSON", "-t_srs", "EPSG:2249", "/vsistdout/", str(TARGETS_SHP)
        ])
        gj = json.loads(out)
        for feat in gj["features"]:
            geom = feat.get("geometry")
            if not geom or geom["type"] != "Point":
                continue
            x, z = sp_to_local(geom["coordinates"][0], geom["coordinates"][1])
            if -480 <= x <= 900 and -120 <= z <= 1608:
                p = feat["properties"]
                targets.append({
                    "name": p.get("Name") or "Target",
                    "uclass": p.get("UClass2") or "sonar target",
                    "x": round(x, 2),
                    "z": round(z, 2),
                    "len_m": round(float(p.get("TLength") or 0), 2),
                    "wid_m": round(float(p.get("TWidth") or 0), 2),
                    "h_m": round(float(p.get("THeight") or 0), 2),
                    "date": str(p.get("SurvDate") or "")[:10],
                })

    print(f"CCS Vectors: {len(eelgrass)} eelgrass polylines, {len(targets)} sonar targets in pier window")
    return {"eelgrass": eelgrass, "targets": targets}


# ---------------------------------------------------------------------------
# 2. Extract Real West Float Spaces (1W-10W) from GeoPackage
# ---------------------------------------------------------------------------
def load_west_float_spaces():
    out = subprocess.check_output([
        "ogr2ogr", "-f", "GeoJSON", "/vsistdout/",
        str(WEST_FLOATS_GPKG), "Vessel areas - 54 ft grid"
    ])
    gj = json.loads(out)
    spaces = []
    for feat in gj["features"]:
        p = feat["properties"]
        ring = feat["geometry"]["coordinates"][0]
        local_poly = [[round(v, 2) for v in sp_to_local(e, n)] for (e, n) in ring[:-1]]
        # Sort or compute center for dock/gangway placement
        cx = sum(pt[0] for pt in local_poly) / len(local_poly)
        cz = sum(pt[1] for pt in local_poly) / len(local_poly)
        ch_mid = 0.5 * (p["ch_from"] + p["ch_to"])
        spaces.append({
            "space": p["space"],
            "licensee": p["licensee"],
            "ch_from": p["ch_from"],
            "ch_to": p["ch_to"],
            "ch_mid": round(ch_mid, 2),
            "width_ft": p["width_ft"],
            "depth_ft": p["depth_ft"],
            "poly": local_poly,
            "center": [round(cx, 2), round(cz, 2)],
        })
    spaces.sort(key=lambda s: s["ch_from"])
    return spaces


# ---------------------------------------------------------------------------
# 3. Exact 2018 BCE Stamped Control Points (A-I) -> Local Coordinates
# ---------------------------------------------------------------------------
def build_marina_control_points():
    ctrl_sp = {
        "A": (1013797.11, 2846239.52),  # North Concrete Main Float West end
        "B": (1013955.70, 2846433.95),  # North Concrete Main Float East end
        "H": (1013926.67, 2846097.88),  # South Concrete Main Float West end
        "I": (1014101.37, 2846312.07),  # South Concrete Main Float East end
        "C": (1014005.97, 2846513.79),  # Wave Attenuator North end
        "D": (1014182.99, 2846425.98),  # Wave Attenuator 167-deg Bend
        "E": (1014489.20, 2846176.22),  # Wave Attenuator South end
        "F": (1013925.19, 2846091.20),  # South Gangway / Return Float South
        "G": (1013874.35, 2846132.86),  # South Gangway / Return Float North
    }
    return {k: [round(v, 2) for v in sp_to_local(e, n)] for k, (e, n) in ctrl_sp.items()}


# ---------------------------------------------------------------------------
# 4. Exact 70 Pile Bents Stationing & Structural Zones (TP-090 Sheets 10 & 11)
# ---------------------------------------------------------------------------
def build_bents():
    # Stations s (ft) verified directly from As-Built Sheet 10 & Sheet 11
    stations = []
    # Bents 1..11: STA 0+08.51, then 10 spaces @ 25'-0" = 250'-0"
    for i in range(11):
        stations.append((i + 1, 8.51 + i * 25.0))
    # Bent 12: +23'-0", Exp Jt 4'-0", Bent 13, Bent 14: +23'-0"
    stations.append((12, 258.51 + 23.0))
    stations.append((13, 281.51 + 4.0))
    stations.append((14, 285.51 + 23.0))
    # Bents 14..23: 9 spaces @ 25'-0" = 225'-0"
    for i in range(1, 10):
        stations.append((14 + i, 308.51 + i * 25.0))
    # Bent 24: +23'-0", Exp Jt 4'-0", Bent 25, Bent 26: +23'-0"
    stations.append((24, 533.51 + 23.0))
    stations.append((25, 556.51 + 4.0))
    stations.append((26, 560.51 + 23.0))
    # Bents 26..29: 3 spaces @ 25'-0" = 75'-0"
    for i in range(1, 4):
        stations.append((26 + i, 583.51 + i * 25.0))
    # Bent 30: +23'-0", Exp Jt 4'-0", Bent 31, Bent 32: +23'-0"
    stations.append((30, 658.51 + 23.0))
    stations.append((31, 681.51 + 4.0))
    stations.append((32, 685.51 + 23.0))
    # Bents 32..38: 6 spaces @ 25'-0" = 150'-0"
    for i in range(1, 7):
        stations.append((32 + i, 708.51 + i * 25.0))
    # Bents 39, 40 (25' spaces), Bent 41 (+20.5' to 929.0), Exp Jt 4.5', Bent 42 (933.5)
    stations.append((39, 883.51))
    stations.append((40, 908.51))
    stations.append((41, 929.01))
    stations.append((42, 933.51))
    # Main Area: Bent 43 (+17.7'), Bent 44 (+22.0'), 9 spaces @ 25' to Bent 53, Bent 54 (+19.3')
    stations.append((43, 951.21))
    stations.append((44, 973.21))
    for i in range(1, 10):
        stations.append((44 + i, 973.21 + i * 25.0))  # Bent 53 = 1198.21
    stations.append((54, 1217.51))

    bents = []
    for num, s in stations:
        if 25 <= num <= 30:
            width = 76.0
            zone = "bumpout"
            deck_el = 16.50
            cap_bot = 12.39
            piles_east = [4.5, 11.5, 18.5, 25.5, 32.5, 42.5, 53.5, 63.5, 71.5]
        elif num >= 42:
            width = 81.67
            zone = "main"
            deck_el = 16.53
            cap_bot = 12.15
            piles_east = [3.75, 15.5, 27.25, 39.0, 50.75, 62.5, 74.25, 78.0]
        else:
            width = 56.0
            zone = "approach"
            deck_el = 16.35
            cap_bot = 12.39
            piles_east = [4.5, 14.5, 25.0, 31.25, 38.75, 45.0, 51.5]

        xw, zw, h = pier_west_edge(s)
        bents.append({
            "num": num,
            "s": round(s, 2),
            "xw": round(xw, 2),
            "zw": round(zw, 2),
            "h": round(h, 5),
            "width": width,
            "zone": zone,
            "deckEl": deck_el,
            "capBot": cap_bot,
            "pilesEast": piles_east,
        })

    # T-Head Bents 55..70 run East-West (x = -12.5 + 2.0 + i*25.0 for i=0..15)
    t_bents = []
    for i in range(16):
        num = 55 + i
        x_pos = -12.5 + 2.0 + i * 25.0  # -10.5 to +364.5
        t_bents.append({
            "num": num,
            "x": round(x_pos, 2),
            "zStart": 1221.93,
            "zEnd": 1281.93,
            "deckElNorth": 16.28,
            "deckElSouth": 17.28,
            "capBotNorth": 12.87,
            "capBotSouth": 11.97,
            # 6 pile rows TA..TF @ 12'-3" O.C. across 60'-0" width
            "pilesZ": [1223.7, 1235.95, 1248.2, 1260.45, 1272.7, 1280.1],
        })

    return bents, t_bents


# ---------------------------------------------------------------------------
# 5. Standard .OBJ Mesh Exporter (Named Groups, Units = US ft, Y = ft MLW)
# ---------------------------------------------------------------------------
class ObjWriter:
    def __init__(self):
        self.verts = []
        self.groups = []  # list of (name, list of face tuples (1-based indices))

    def _add_v(self, x, y, z):
        self.verts.append((round(x, 3), round(y, 3), round(z, 3)))
        return len(self.verts)

    def add_box(self, grp, cx, cy, cz, wx, hy, dz, rot_y=0.0):
        c, s = math.cos(rot_y), math.sin(rot_y)
        hx, hhy, hz = wx * 0.5, hy * 0.5, dz * 0.5
        corners = [
            (-hx, -hhy, -hz), (hx, -hhy, -hz), (hx, -hhy, hz), (-hx, -hhy, hz),
            (-hx,  hhy, -hz), (hx,  hhy, -hz), (hx,  hhy, hz), (-hx,  hhy, hz),
        ]
        idx = [self._add_v(cx + px * c + pz * s, cy + py, cz - px * s + pz * c) for (px, py, pz) in corners]
        faces = [
            (idx[0], idx[3], idx[2], idx[1]),  # bottom
            (idx[4], idx[5], idx[6], idx[7]),  # top
            (idx[0], idx[1], idx[5], idx[4]),  # -z
            (idx[2], idx[3], idx[7], idx[6]),  # +z
            (idx[0], idx[4], idx[7], idx[3]),  # -x
            (idx[1], idx[2], idx[6], idx[5]),  # +x
        ]
        grp.extend(faces)

    def add_cyl(self, grp, cx, y0, y1, cz, radius, segs=10):
        bot = [self._add_v(cx + radius * math.cos(2 * math.pi * i / segs), y0,
                           cz + radius * math.sin(2 * math.pi * i / segs)) for i in range(segs)]
        top = [self._add_v(cx + radius * math.cos(2 * math.pi * i / segs), y1,
                           cz + radius * math.sin(2 * math.pi * i / segs)) for i in range(segs)]
        for i in range(segs):
            j = (i + 1) % segs
            grp.append((bot[i], bot[j], top[j], top[i]))
        grp.append(tuple(reversed(bot)))
        grp.append(tuple(top))

    def add_prism_seg(self, grp, p0, p1, width, y0, y1):
        """Extrude rectangular beam from 2D centerline p0=(x0,z0) to p1=(x1,z1) with width."""
        dx, dz = p1[0] - p0[0], p1[1] - p0[1]
        L = math.hypot(dx, dz)
        if L < 1e-4:
            return
        nx, nz = -dz / L * (width * 0.5), dx / L * (width * 0.5)
        pts = [
            (p0[0] - nx, p0[1] - nz),
            (p0[0] + nx, p0[1] + nz),
            (p1[0] + nx, p1[1] + nz),
            (p1[0] - nx, p1[1] - nz),
        ]
        bot = [self._add_v(px, y0, pz) for (px, pz) in pts]
        top = [self._add_v(px, y1, pz) for (px, pz) in pts]
        for i in range(4):
            j = (i + 1) % 4
            grp.append((bot[i], bot[j], top[j], top[i]))
        grp.append(tuple(reversed(bot)))
        grp.append(tuple(top))

    def new_group(self, name):
        g = []
        self.groups.append((name, g))
        return g

    def write(self, path: Path):
        lines = [
            "# MacMillan Pier 3D Digital Twin (Provincetown, MA)",
            "# Units: US Feet | Vertical Datum: MLW = 0.0 ft (+Y up)",
            "# Coordinates: Local Pier Frame locked to EPSG:2249 (MA State Plane Mainland ftUS)",
            f"# Vertices: {len(self.verts)}",
            "",
        ]
        for x, y, z in self.verts:
            lines.append(f"v {x:.3f} {y:.3f} {z:.3f}")
        for name, faces in self.groups:
            lines.append(f"\no {name}")
            for f in faces:
                lines.append("f " + " ".join(str(i) for i in f))
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def generate_obj(data):
    obj = ObjWriter()

    # 1. Seabed 2025 CCS Bathymetry mesh
    g_sea = obj.new_group("Seabed_CCS_2025_Bathymetry")
    b = data["bathymetry"]
    nx, nz = b["nx"], b["nz"]
    vgrid = [[0] * nx for _ in range(nz)]
    for iz in range(nz):
        z = b["zMin"] + iz * b["dz"]
        for ix in range(nx):
            x = b["xMin"] + ix * b["dx"]
            y = b["values"][iz * nx + ix]
            vgrid[iz][ix] = obj._add_v(x, y, z)
    for iz in range(nz - 1):
        for ix in range(nx - 1):
            v00 = vgrid[iz][ix]
            v10 = vgrid[iz][ix + 1]
            v11 = vgrid[iz + 1][ix + 1]
            v01 = vgrid[iz + 1][ix]
            g_sea.append((v00, v01, v11, v10))

    # 2. Fixed Pier Deck, Walkways, Pile Caps & Bearing Piles (70 bents)
    g_deck = obj.new_group("Fixed_Pier_Deck")
    g_caps = obj.new_group("Fixed_Pier_PileCaps")
    g_piles = obj.new_group("Bearing_Piles_70_Bents")

    bents = data["bents"]
    for i in range(len(bents) - 1):
        b0, b1 = bents[i], bents[i + 1]
        # Skip only physical expansion joint gaps? Keep continuous visual deck across 4' joints
        w = min(b0["width"], b1["width"])
        p0 = pier_point(b0["s"], w * 0.5)
        p1 = pier_point(b1["s"], w * 0.5)
        obj.add_prism_seg(g_deck, p0, p1, w, b0["deckEl"] - 1.5, b0["deckEl"])

    # T-Head deck (379' x 60')
    obj.add_box(g_deck, 177.0, 15.8, 1251.93, 379.0, 2.0, 60.0)

    for b in bents:
        cx, cz = pier_point(b["s"], b["width"] * 0.5)
        obj.add_box(g_caps, cx, 0.5 * (b["capBot"] + b["deckEl"] - 1.5), cz,
                    b["width"] - 1.0, (b["deckEl"] - 1.5) - b["capBot"], 3.0, rot_y=b["h"])
        for pe in b["pilesEast"]:
            px, pz = pier_point(b["s"], pe)
            obj.add_cyl(g_piles, px, -18.0, b["capBot"], pz, 0.55, segs=8)

    for tb in data["tBents"]:
        obj.add_box(g_caps, tb["x"], 13.7, 1251.93, 3.0, 2.6, 59.0)
        for pz in tb["pilesZ"]:
            obj.add_cyl(g_piles, tb["x"], -20.0, 12.2, pz, 0.60, segs=8)

    # 3. East Fixed Finger Piers (North 270' & South 208')
    g_fingers = obj.new_group("Finger_Piers")
    obj.add_box(g_fingers, 81.67 + 135.0, 14.8, 948.0, 270.0, 1.5, 14.0)
    obj.add_box(g_fingers, 81.67 + 104.0, 14.8, 1108.0, 208.0, 1.5, 14.0)

    # 4. 2019 Wave Attenuator & North/South Concrete Floats (Control Points A-I)
    g_atten = obj.new_group("Wave_Attenuator_2019")
    cp = data["controlPoints"]
    obj.add_prism_seg(g_atten, cp["C"], cp["D"], 13.5, 7.2, 13.2)
    obj.add_prism_seg(g_atten, cp["D"], cp["E"], 13.5, 7.2, 13.2)

    g_marina = obj.new_group("Floating_Marina_2019")
    obj.add_prism_seg(g_marina, cp["A"], cp["B"], 10.0, 7.2, 11.2)
    obj.add_prism_seg(g_marina, cp["H"], cp["I"], 10.0, 7.2, 11.2)
    obj.add_prism_seg(g_marina, cp["G"], cp["F"], 10.0, 7.2, 11.2)

    # 5. West Float Spaces (1W-10W)
    g_west = obj.new_group("West_Float_Spaces_1W_10W")
    for fs in data["westFloats"]:
        p = pier_point(S0 + fs["ch_mid"], -22.0)
        obj.add_box(g_west, p[0], 9.8, p[1], 14.0, 2.5, 36.0)

    # 6. Ferry Barge & Buildings
    g_barge = obj.new_group("Ferry_Barge_and_Gangways")
    obj.add_box(g_barge, -41.0, 10.0, 1253.5, 30.0, 7.5, 87.0)
    obj.add_box(g_barge, -38.0, 9.5, 1189.0, 16.0, 6.0, 40.0)

    g_bldg = obj.new_group("Buildings_and_Pavilion")
    obj.add_box(g_bldg, 69.0, 24.5, 990.0, 20.0, 16.0, 52.0)     # Harbormaster & Restrooms
    # 16 MacMillan Wharf: timber wharf deck, East Wing, West Wing, 3rd-fl penthouse & private slips
    obj.add_box(g_bldg, -49.0, 14.8, 943.0, 98.0, 2.0, 86.0)
    obj.add_box(g_bldg, -22.0, 26.5, 933.0, 44.0, 21.4, 50.0)
    obj.add_box(g_bldg, -27.0, 43.0, 917.0, 22.0, 11.6, 16.0)
    obj.add_box(g_bldg, -67.0, 26.3, 944.0, 46.0, 21.0, 72.0)
    obj.add_box(g_bldg, -48.0, 9.8, 895.0, 76.0, 2.2, 10.0)
    obj.add_box(g_bldg, -98.0, 9.8, 992.0, 12.0, 2.2, 148.0)
    obj.add_box(g_bldg, -52.0, 9.8, 1010.0, 80.0, 2.2, 12.0)
    obj.add_box(g_bldg, -53.0, 9.7, 1038.0, 10.0, 2.0, 44.0)
    obj.add_box(g_bldg, -17.0, 9.7, 1038.0, 10.0, 2.0, 44.0)
    obj.add_cyl(g_bldg, 12.0, 16.5, 34.5, 1252.0, 20.0, segs=8)  # 40' Ferry Pavilion

    obj.write(OUT_OBJ)
    print(f"Wrote OBJ mesh: {OUT_OBJ} ({len(obj.verts)} vertices)")


# ---------------------------------------------------------------------------
# 6. Build Data Payload & Self-Contained HTML
# ---------------------------------------------------------------------------
def build_pier_data():
    bathy, ccs_bathy = build_bathymetry_datasets()
    ccs_vectors = load_ccs_vectors()
    west_floats = load_west_float_spaces()
    control_points = build_marina_control_points()
    bents, t_bents = build_bents()

    # Exact West Side sidewalk buffer stripes from 2026.10.21 Marking Plan
    # Station 0 = 16 MacMillan north float edge (~s = 886.8 - 10 = 876.8)
    # 10W..1W 54-ft grid from ch_from / ch_to

    data = {
        "meta": {
            "facility": "MacMillan Pier — Town of Provincetown Marine Department",
            "location": "Provincetown Harbor, MA (42°02'58.8\"N, 70°10'57.4\"W)",
            "crs": "EPSG:2249 (MA State Plane Mainland ftUS) -> Local Pier Frame (ft)",
            "verticalDatum": "MLW = 0.0 ft (NAVD88 = +4.95 ft MLW, MLLW = -0.33 ft MLW, MHHW = +9.75 ft MLW)",
            "azimuthDeg": 129.2025,
            "curve": {"R": CURVE_R, "PC": CURVE_PC, "PT": CURVE_PT, "deltaDeg": math.degrees(CURVE_DELTA)},
            "datums": {
                "Extreme Low": -2.00,
                "MLLW": -0.33,
                "MLW": 0.00,
                "NGVD29": 4.10,
                "NAVD88": 4.95,
                "MHW": 9.30,
                "MHHW": 9.75,
                "HTL": 11.60,
                "100-Yr Surge": 18.95,
            },
        },
        "bathymetry": bathy,
        "ccsBathy": ccs_bathy,
        "ccsVectors": ccs_vectors,
        "westFloats": west_floats,
        "controlPoints": control_points,
        "bents": bents,
        "tBents": t_bents,
        "inspections": {
            "approach": {
                "title": "Approach Pier (Bents 1–41)",
                "built": "2003 (Fay, Spofford & Thorndike TP-090)",
                "dims": "932' long × 56'-0\" wide (76'-0\" at Bents 25–30 bump-out)",
                "elev": "Roadway +16.0' MLW | Walkways +16.20'–+17.06' MLW | Pile Caps +12.39' MLW",
                "structure": "Precast prestressed concrete deck beams on CIP pile caps, 12.75\" OD steel pipe piles w/ 16\" concrete-filled PVC jackets to -2.0' MLW",
                "rating": "Good / Satisfactory (B)",
                "ratingColor": "#22c55e",
                "source": "2003 As-Built TP-090 Sheets 3,4,10,17; 2016 BCE Report; 2024 Foth FS",
            },
            "main": {
                "title": "Main Pier Area (Bents 42–54)",
                "built": "2003 (with 2016–2026 upgrades)",
                "dims": "289' long × 81'-8\" wide",
                "elev": "Deck +16.0'–+16.53' MLW | Pile Caps +12.15' MLW | Seabed -13' to -16' MLW",
                "structure": "14\" OD TaperTube steel piles (vertical & 12:3 batter) + 4 below-deck concrete stabilizer units (6 steel + 1 timber pile each)",
                "rating": "Fair (C) — Deck/caps sound; fender piles & switchgear under 2026 rehab",
                "ratingColor": "#eab308",
                "source": "2003 As-Built TP-090 Sheets 3,4,11,18; 2024 Foth Feasibility Study",
            },
            "thead": {
                "title": "T-Head Berthing Pier (Bents 55–70)",
                "built": "2003 (UHMW composite fenders 2016)",
                "dims": "379'-0\" E–W × 60'-0\" N–S",
                "elev": "Deck +16.28' North to +17.28' South MLW | Cap Bot +11.97'–+12.87' MLW",
                "structure": "Heavy-duty 700 PSF live load (Bents 68–70), 300 PSF typical; 14\" TaperTube piles (tip el. -44' to -57' MLW); UHMW composite fender piles on outshore face",
                "rating": "Fair (C) — Foth Phase 1 proposes Catch-Storage & Ice Facility here",
                "ratingColor": "#eab308",
                "source": "2003 As-Built TP-090 Sheets 4,11,18; 2016 BCE Report; Oct 2026 Foth Phase 1",
            },
            "northFinger": {
                "title": "North Commercial Finger Pier",
                "built": "Pre-2003 core + 2003 35'-6\" extension (Bents F25–F28)",
                "dims": "270' long × 14'-0\" wide",
                "elev": "Deck +15.55' MLW | Seabed -12' to -15' MLW",
                "structure": "CCA-treated timber plumb & 4.5:12 batter bearing piles, CIP concrete pile caps & deck, oak/greenheart timber fender piles in pairs",
                "rating": "Fair / Poor (C/D) — Spalled edge beams; Foth Phase 1 replaces w/ floating docks",
                "ratingColor": "#f97316",
                "source": "2003 As-Built Sheet 26; 2022 GEI Inspection Memo; 2024 Foth FS",
            },
            "southFinger": {
                "title": "South Commercial Finger Pier",
                "built": "Pre-2003 structure incorporated into 2003 Pier",
                "dims": "208' long × 14'-0\" wide",
                "elev": "Deck +15.55' MLW | Seabed -14' to -16' MLW",
                "structure": "CCA timber piles, concrete pile caps, concrete deck slab, timber curbs and twin fender piles",
                "rating": "Fair / Poor (C/D) — Targeted for Phase 1 removal & floating berth upgrade",
                "ratingColor": "#f97316",
                "source": "2016 BCE Report; 2024 Foth FS; Oct 2026 Foth Phase 1",
            },
            "waveAttenuator": {
                "title": "East Floating Concrete Wave Attenuator",
                "built": "2019 (ACK Marine / Bourne Consulting Eng. 33925-01)",
                "dims": "592'-9\" total (197'-7\" North C→D + 395'-2\" South D→E) × 13'-6\" wide × 6'-0\" deep",
                "elev": "2.2' freeboard | 18 internal 36\"×0.5\" steel piles (cutoff +20.0' MLW, tip -44.0' MLW)",
                "structure": "Monolithic post-tensioned foam-filled concrete units (30T shear / 80T tension couplings); Phase 1 proposes +190' south extension",
                "rating": "Good (A) — Foth 2023/2024 Inspection",
                "ratingColor": "#22c55e",
                "source": "2018 BCE Stamped Drawing Sheet 8; 2024 Foth FS; Oct 2026 Foth Phase 1",
            },
            "northDock": {
                "title": "North Floating Marina Dock (2019)",
                "built": "2019 (ACK Marine / BCE 33925-01)",
                "dims": "250'-11\" × 10'-0\" concrete main float + 6× 40'×6' & 4× 30'×5' timber fingers + 80' aluminum gangway",
                "elev": "20\" freeboard | 18\"×0.5\" main piles & 16\"×0.5\" finger piles (cutoff +20.0' MLW)",
                "structure": "Monolithic concrete main floats (15T shear / 30T tension couplings) with timber finger floats & overhead gangway gantry (+22.5' MLW)",
                "rating": "Fair (C) — Foth 2023/2024 Inspection",
                "ratingColor": "#eab308",
                "source": "2018 BCE Stamped Drawings Sheets 7,9,10",
            },
            "southDock": {
                "title": "South Floating Marina Dock (2019)",
                "built": "2019 (ACK Marine / BCE 33925-01)",
                "dims": "276'-5\" × 10'-0\" main float + 65'-7\" return float + 12× 40'×6' timber fingers + 50' gangway",
                "elev": "20\" freeboard | 18\"×0.5\" main & 16\"×0.5\" finger piles (cutoff +20.0' MLW)",
                "structure": "Concrete main floats with dual-sided 40'×6' timber finger slips and 50' gangway from South Gantry",
                "rating": "Fair (C) — Foth 2023/2024 Inspection",
                "ratingColor": "#eab308",
                "source": "2018 BCE Stamped Drawings Sheets 7,8,9,10",
            },
            "ferryBarge": {
                "title": "Handicapped Access Floats (Steel Ferry Barge)",
                "built": "2003 (TP-090 Sheet 35)",
                "dims": "Main Barge 87'-0\" × 30'-0\" (4' to 5' stepped freeboard) + North Barge 40'-0\" × 16'-0\" (3' freeboard)",
                "elev": "24\"×0.5\" concrete-filled steel guide piles (cutoff +23.0' MLW, tip -36.0' MLW)",
                "structure": "6-compartment coal-tar epoxy coated steel hull, 1:12 transition ramp, twin 55'/56' aluminum gangways",
                "rating": "Fair (C) — Foth 2024; Phase 1 plans new 3-season Ferry Terminal on attenuator",
                "ratingColor": "#eab308",
                "source": "2003 As-Built TP-090 Sheet 35; 2016 BCE Report; 2024 Foth FS",
            },
            "harbormaster": {
                "title": "Harbormaster Office & Public Restrooms",
                "built": "Relocated & expanded 2003 / 2006 (TP-090 Sheet 29 & 2006 Restrooms)",
                "dims": "Harbormaster 30'-0\" × 20'-0\" (1.5 story w/ storage loft) + Public Restrooms wing",
                "elev": "Finished Floor +20.0' MLW (on 8\" CMU foundation over +16.6' pier curb)",
                "structure": "2×6 wood frame, red clapboard/shingle siding, 7:12 asphalt shingle roof, ADA ramp",
                "rating": "Poor (D) — Foth 2024 Inspection; Phase 1 proposes elevated 360° Harbormaster facility",
                "ratingColor": "#f97316",
                "source": "2003 As-Built Sheet 29; 2006 Alessi Sheet 2; 2024 Foth FS",
            },
            "mac16": {
                "title": "16 MacMillan Wharf (Private Pier & Mixed-Use Complex)",
                "built": "Historic timber wharf (~1970s/1980s, Ch. 91 License #5795)",
                "dims": "~7,872 sq ft building (~4,516 sq ft footprint): 1st-fl commercial (~2,500 sq ft) + 2nd-fl residence & 3-office suite (~2,850 sq ft) + 3rd-fl cedar penthouse + 98'×86' wrap wharf & 121'×92'-6\" private slip basin",
                "elev": "Wharf deck +15.8' MLW | East flat roof +37.2' | West gable ridge +49.0' | Penthouse peak +55.4' MLW",
                "structure": "119 timber bearing piles, 24 timber columns, 10 steel piles, 15 timber & 5 steel fender piles; North & South E-shaped private floats w/ twin gangways",
                "rating": "Fair / Serious (piles) — Active Town acquisition evaluation (Jan 2026 Foth inspection)",
                "ratingColor": "#ef4444",
                "source": "Zillow 186982575_zpid & BluWater Plans; Jan 2026 Foth Pile Inspection; Ch. 91 #5795",
            },
            "pavilion": {
                "title": "Ferry Terminal Pavilion (40' Gazebo) & Shelters",
                "built": "2007 (Alison Alessi Architect Sheet 2 of 11)",
                "dims": "40' diameter octagonal pavilion + three 8' × 48' ferry transit shelters",
                "elev": "Pavilion floor +16.5' MLW | Blue standing-seam pyramidal roof peak ~+34.5' MLW",
                "structure": "8-sided heavy timber/steel frame open-air terminal shelter with adjacent ticket kiosks & flagpole",
                "rating": "Fair / Aging — Scheduled for replacement in Phase 4 Modernization",
                "ratingColor": "#eab308",
                "source": "2006–2007 Pier Plan Sheet 2; 2013 Deck Plan Exhibit 2",
            },
        },
    }
    return data


def compile():
    assert THREE_JS_PATH.exists(), f"Missing {THREE_JS_PATH}"
    assert TEMPLATE_PATH.exists(), f"Missing {TEMPLATE_PATH}"

    data = build_pier_data()
    generate_obj(data)

    three_js = THREE_JS_PATH.read_text(encoding="utf-8")
    template = TEMPLATE_PATH.read_text(encoding="utf-8")
    data_json = json.dumps(data, separators=(",", ":"))

    html = (
        template
        .replace("__THREE_JS_INLINE__", three_js)
        .replace("__PIER_DATA_JSON__", data_json)
    )
    OUT_HTML.write_text(html, encoding="utf-8")
    OUT_INDEX.write_text(html, encoding="utf-8")
    print(f"Built self-contained Digital Twin HTML: {OUT_HTML} ({len(html) / 1024:.1f} KB)")
    print(f"Built GitHub Pages entry point: {OUT_INDEX} ({len(html) / 1024:.1f} KB)")


if __name__ == "__main__":
    compile()
