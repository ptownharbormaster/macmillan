#!/usr/bin/env python3
"""
Export authoritative MacMillan Pier GIS Reference GeoJSON (RFC 7946, EPSG:4326)
from public/data/pier/macmillan_pier.json using only the Python 3 standard library.

Mirrors the exact NAD83 / Massachusetts Mainland Lambert Conformal Conic (EPSG:2249
US Survey ft -> EPSG:4326 [lon, lat]) constants and inverse math from src/core/coords.ts.

Output:
  public/data/pier/macmillan_pier_reference.geojson
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
IN_PATH = ROOT_DIR / "public" / "data" / "pier" / "macmillan_pier.json"
OUT_PATH = ROOT_DIR / "public" / "data" / "pier" / "macmillan_pier_reference.geojson"

# ---------------------------------------------------------------------------
# Canonical Town World & MacMillan Pier Frame Constants (match src/core/coords.ts)
# ---------------------------------------------------------------------------
E0 = 1013485.78
N0 = 2846356.57

S0 = 291.05
AZ_DEG = 129.2025
AZ_RAD = math.radians(AZ_DEG)
UX = math.sin(AZ_RAD)
UY = math.cos(AZ_RAD)
EX = -UY
EY = UX

NAVD88_IN_MLW = 4.95

# Exact NAD83 / Massachusetts Mainland (EPSG:2249) Lambert Conformal Conic constants
LCC_DEG = math.pi / 180.0
LCC_A = 6378137.0
LCC_F = 1.0 / 298.257222101
LCC_E = math.sqrt(2.0 * LCC_F - LCC_F * LCC_F)
LCC_PHI1 = (41.0 + 43.0 / 60.0) * LCC_DEG
LCC_PHI2 = (42.0 + 41.0 / 60.0) * LCC_DEG
LCC_PHI0 = 41.0 * LCC_DEG
LCC_LAM0 = -71.5 * LCC_DEG
LCC_FE = 200000.0
LCC_FN = 750000.0
LCC_M_TO_FTUS = 3937.0 / 1200.0


def _lcc_m(phi: float) -> float:
    s = math.sin(phi)
    return math.cos(phi) / math.sqrt(1.0 - LCC_E * LCC_E * s * s)


def _lcc_t(phi: float) -> float:
    s = math.sin(phi)
    return math.tan(math.pi / 4.0 - phi / 2.0) / math.pow(
        (1.0 - LCC_E * s) / (1.0 + LCC_E * s), LCC_E / 2.0
    )


LCC_M1 = _lcc_m(LCC_PHI1)
LCC_M2 = _lcc_m(LCC_PHI2)
LCC_T1 = _lcc_t(LCC_PHI1)
LCC_T2 = _lcc_t(LCC_PHI2)
LCC_T0 = _lcc_t(LCC_PHI0)
LCC_N = (math.log(LCC_M1) - math.log(LCC_M2)) / (math.log(LCC_T1) - math.log(LCC_T2))
LCC_F_CONST = LCC_M1 / (LCC_N * math.pow(LCC_T1, LCC_N))
LCC_RHO0 = LCC_A * LCC_F_CONST * math.pow(LCC_T0, LCC_N)


def state_plane_2249_to_lon_lat(easting: float, northing: float) -> tuple[float, float]:
    """Convert EPSG:2249 (E, N) US Survey ft -> WGS84 (lonDeg, latDeg) EPSG:4326."""
    e_meters = easting / LCC_M_TO_FTUS
    n_meters = northing / LCC_M_TO_FTUS
    de = e_meters - LCC_FE
    dn = LCC_RHO0 - (n_meters - LCC_FN)
    rho = math.copysign(1.0, LCC_N) * math.hypot(de, dn)
    theta = math.atan2(de, dn)
    lam = LCC_LAM0 + theta / LCC_N
    t = math.pow(rho / (LCC_A * LCC_F_CONST), 1.0 / LCC_N)
    phi = math.pi / 2.0 - 2.0 * math.atan(t)
    for _ in range(8):
        sin_phi = math.sin(phi)
        phi = math.pi / 2.0 - 2.0 * math.atan(
            t * math.pow((1.0 - LCC_E * sin_phi) / (1.0 + LCC_E * sin_phi), LCC_E / 2.0)
        )
    return lam / LCC_DEG, phi / LCC_DEG


def pier_local_to_state_plane(xp: float, zp: float) -> tuple[float, float]:
    """Convert MacMillan Pier local (x_p, z_p) ft -> EPSG:2249 (E, N) US Survey ft."""
    dz = zp - S0
    return E0 + dz * UX + xp * EX, N0 + dz * UY + xp * EY


def pier_local_to_lon_lat(xp: float, zp: float) -> list[float]:
    """Convert MacMillan Pier local (x_p, z_p) ft -> RFC 7946 [lon, lat] rounded to 7 decimals."""
    e, n = pier_local_to_state_plane(xp, zp)
    lon, lat = state_plane_2249_to_lon_lat(e, n)
    return [round(lon, 7), round(lat, 7)]


def pier_west_edge(s: float, curve: dict[str, float]) -> tuple[float, float, float]:
    """Return pier-local (x_west, z_pos, heading_rad) for station s (ft from STA 0+00)."""
    r = curve["R"]
    pc = curve["PC"]
    pt = curve["PT"]
    delta = math.radians(curve["deltaDeg"])
    if s >= pt:
        return 0.0, s, 0.0
    if s >= pc:
        th = (pt - s) / r
        return -r * (1.0 - math.cos(th)), pt - r * math.sin(th), th
    xpc = -r * (1.0 - math.cos(delta))
    zpc = pt - r * math.sin(delta)
    d = pc - s
    return xpc - d * math.sin(delta), zpc - d * math.cos(delta), delta


def pier_point(s: float, east_offset: float, curve: dict[str, float]) -> tuple[float, float]:
    """Return pier-local (x_p, z_p) at station s and east_offset (ft) from west edge."""
    xw, zw, h = pier_west_edge(s, curve)
    return xw + east_offset * math.cos(h), zw - east_offset * math.sin(h)


def _signed_area2(ring: list[list[float]]) -> float:
    total = 0.0
    for i in range(len(ring) - 1):
        x0, y0 = ring[i]
        x1, y1 = ring[i + 1]
        total += x0 * y1 - x1 * y0
    return total


def _polygon_feature(
    pier_pts: list[tuple[float, float]],
    properties: dict[str, Any],
) -> dict[str, Any]:
    ring = [pier_local_to_lon_lat(xp, zp) for xp, zp in pier_pts]
    if ring[0] != ring[-1]:
        ring.append(list(ring[0]))
    if len(ring) >= 4 and _signed_area2(ring) < 0.0:
        ring.reverse()
    return {
        "type": "Feature",
        "properties": properties,
        "geometry": {
            "type": "Polygon",
            "coordinates": [ring],
        },
    }


def _linestring_feature(
    pier_pts: list[tuple[float, float]],
    properties: dict[str, Any],
) -> dict[str, Any]:
    coords = [pier_local_to_lon_lat(xp, zp) for xp, zp in pier_pts]
    return {
        "type": "Feature",
        "properties": properties,
        "geometry": {
            "type": "LineString",
            "coordinates": coords,
        },
    }


def _rect_pier_pts(x_min: float, x_max: float, z_min: float, z_max: float) -> list[tuple[float, float]]:
    return [(x_min, z_min), (x_max, z_min), (x_max, z_max), (x_min, z_max)]


def _deck_strip_pier_pts(
    s_start: float,
    s_end: float,
    east_min: float,
    east_max: float,
    curve: dict[str, float],
    curve_step_ft: float = 10.0,
) -> list[tuple[float, float]]:
    stations: list[float] = [s_start]
    pc = curve["PC"]
    pt = curve["PT"]

    # Sample smoothly across the curved zone [PC, PT], preserving exact PC/PT breakpoints
    if s_start < pt and s_end > pc:
        c0 = max(s_start, pc)
        c1 = min(s_end, pt)
        if c0 > s_start + 1e-6:
            stations.append(c0)
        n_sub = max(1, math.ceil((c1 - c0) / curve_step_ft))
        for i in range(1, n_sub):
            stations.append(c0 + (c1 - c0) * (i / n_sub))
        if c1 < s_end - 1e-6:
            stations.append(c1)

    stations.append(s_end)

    west_edge = [pier_point(s, east_min, curve) for s in stations]
    east_edge = [pier_point(s, east_max, curve) for s in reversed(stations)]
    return west_edge + east_edge


def _polyline_buffer_pier_pts(
    pts: list[tuple[float, float]],
    half_width: float,
) -> list[tuple[float, float]]:
    """Build exact mitered polygon ring around a pier-local polyline."""
    assert len(pts) >= 2
    normals: list[tuple[float, float]] = []
    for i in range(len(pts) - 1):
        dx = pts[i + 1][0] - pts[i][0]
        dz = pts[i + 1][1] - pts[i][1]
        length = math.hypot(dx, dz)
        normals.append((-dz / length, dx / length))

    left_side: list[tuple[float, float]] = []
    right_side: list[tuple[float, float]] = []

    for i, (px, pz) in enumerate(pts):
        if i == 0:
            nx, nz = normals[0]
            ox, oz = nx * half_width, nz * half_width
        elif i == len(pts) - 1:
            nx, nz = normals[-1]
            ox, oz = nx * half_width, nz * half_width
        else:
            n0x, n0z = normals[i - 1]
            n1x, n1z = normals[i]
            denom = 1.0 + n0x * n1x + n0z * n1z
            scale = half_width / denom
            ox = (n0x + n1x) * scale
            oz = (n0z + n1z) * scale
        left_side.append((px + ox, pz + oz))
        right_side.append((px - ox, pz - oz))

    return left_side + list(reversed(right_side))


def _format_station(sta_ft: float) -> str:
    clamped = max(0.0, sta_ft)
    hundreds = int(clamped // 100)
    rem = round(clamped % 100)
    if rem == 100:
        return f"{hundreds + 1}+00"
    return f"{hundreds}+{rem:02d}"


def build_reference_geojson(data: dict[str, Any]) -> dict[str, Any]:
    curve = data["meta"]["curve"]
    cp = data["controlPoints"]
    insp = data["inspections"]
    features: list[dict[str, Any]] = []

    # 1. Fixed Pier Deck Polygons (Approach, Bumpout, Main, T-Head)
    features.append(
        _polygon_feature(
            _deck_strip_pier_pts(0.0, 931.0, 0.0, 56.0, curve),
            {
                "name": "Approach Pier Deck (Bents 1-41)",
                "category": "pier_deck",
                "feature_id": "deck_approach_pier",
                "elev_mlw_ft": 16.35,
                "source": insp["approach"]["source"],
                "dims": "931' x 56'-0\" (STA 0+00 to 9+31)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _deck_strip_pier_pts(558.0, 684.0, 56.0, 76.0, curve),
            {
                "name": "Approach Pier East Bumpout (Bents 25-30)",
                "category": "pier_deck",
                "feature_id": "deck_bumpout",
                "elev_mlw_ft": 16.5,
                "source": insp["approach"]["source"],
                "dims": "126' x 20'-0\" east widening (76'-0\" total pier width, STA 5+58 to 6+84)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _deck_strip_pier_pts(931.0, 1221.93, 0.0, 81.67, curve),
            {
                "name": "Main Pier Deck (Bents 42-54)",
                "category": "pier_deck",
                "feature_id": "deck_main_pier",
                "elev_mlw_ft": 16.53,
                "source": insp["main"]["source"],
                "dims": "290.9' x 81'-8\" (STA 9+31 to 12+21.93)",
            },
        )
    )

    t_deck_el = round(
        sum(0.5 * (tb["deckElNorth"] + tb["deckElSouth"]) for tb in data["tBents"])
        / len(data["tBents"]),
        2,
    )
    features.append(
        _polygon_feature(
            _rect_pier_pts(-12.5, 366.5, 1221.93, 1281.93),
            {
                "name": "T-Head Berthing Pier Deck (Bents 55-70)",
                "category": "pier_deck",
                "feature_id": "deck_t_head",
                "elev_mlw_ft": t_deck_el,
                "source": insp["thead"]["source"],
                "dims": "379'-0\" E-W x 60'-0\" N-S",
            },
        )
    )

    # 2. East Fixed Finger Piers (North 270'x14' & South 208'x14')
    features.append(
        _polygon_feature(
            _rect_pier_pts(81.67, 81.67 + 270.0, 948.0 - 7.0, 948.0 + 7.0),
            {
                "name": "North Commercial Finger Pier (270'x14')",
                "category": "finger_pier",
                "feature_id": "finger_north",
                "elev_mlw_ft": 15.55,
                "source": insp["northFinger"]["source"],
                "dims": "270'-0\" x 14'-0\"",
            },
        )
    )

    features.append(
        _polygon_feature(
            _rect_pier_pts(81.67, 81.67 + 208.0, 1108.0 - 7.0, 1108.0 + 7.0),
            {
                "name": "South Commercial Finger Pier (208'x14')",
                "category": "finger_pier",
                "feature_id": "finger_south",
                "elev_mlw_ft": 15.55,
                "source": insp["southFinger"]["source"],
                "dims": "208'-0\" x 14'-0\"",
            },
        )
    )

    # 3. Harbormaster Office, 16 MacMillan Wharf Deck, 40' Ferry Pavilion & Steel Ferry Barges
    features.append(
        _polygon_feature(
            _rect_pier_pts(59.5, 79.5, 967.0, 1017.0),
            {
                "name": "Harbormaster Office & Public Restrooms",
                "category": "building",
                "feature_id": "bldg_harbormaster",
                "elev_mlw_ft": 20.0,
                "source": insp["harbormaster"]["source"],
                "dims": "20'-0\" x 50'-0\"",
            },
        )
    )

    features.append(
        _polygon_feature(
            _rect_pier_pts(-98.0, 0.0, 900.0, 986.0),
            {
                "name": "16 MacMillan Wharf Deck",
                "category": "pier_deck",
                "feature_id": "deck_mac16_wharf",
                "elev_mlw_ft": 15.8,
                "source": insp["mac16"]["source"],
                "dims": "98'-0\" x 86'-0\"",
            },
        )
    )

    pav_cx, pav_cz, pav_r = 10.0, 1254.0, 20.0
    pav_pts = [
        (pav_cx + pav_r * math.cos(i * math.pi / 4.0), pav_cz + pav_r * math.sin(i * math.pi / 4.0))
        for i in range(8)
    ]
    features.append(
        _polygon_feature(
            pav_pts,
            {
                "name": "40' Ferry Terminal Pavilion",
                "category": "building",
                "feature_id": "ferry_pavilion",
                "elev_mlw_ft": 16.5,
                "source": insp["pavilion"]["source"],
                "dims": "40'-0\" diameter octagon",
            },
        )
    )

    features.append(
        _polygon_feature(
            _rect_pier_pts(-56.0, -26.0, 1210.0, 1297.0),
            {
                "name": "Steel Ferry Barge (Main 87'x30')",
                "category": "ferry_barge",
                "feature_id": "ferry_barge_main",
                "elev_mlw_ft": 4.5,
                "source": insp["ferryBarge"]["source"],
                "dims": "30'-0\" x 87'-0\" (4.5' freeboard at MLW)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _rect_pier_pts(-46.0, -30.0, 1169.0, 1209.0),
            {
                "name": "Steel Ferry Barge (North Access Float 40'x16')",
                "category": "ferry_barge",
                "feature_id": "ferry_barge_north",
                "elev_mlw_ft": 3.1,
                "source": insp["ferryBarge"]["source"],
                "dims": "16'-0\" x 40'-0\" (3.1' freeboard at MLW)",
            },
        )
    )

    # 4. East Floating Marina, Concrete Wave Attenuator & West Float Spaces
    features.append(
        _polygon_feature(
            _polyline_buffer_pier_pts(
                [(cp["C"][0], cp["C"][1]), (cp["D"][0], cp["D"][1]), (cp["E"][0], cp["E"][1])],
                6.75,
            ),
            {
                "name": "East Floating Concrete Wave Attenuator (C-D-E)",
                "category": "wave_attenuator",
                "feature_id": "marina_wave_attenuator",
                "elev_mlw_ft": 2.2,
                "source": insp["waveAttenuator"]["source"],
                "dims": "592'-9\" x 13'-6\" (2.2' freeboard at MLW)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _polyline_buffer_pier_pts(
                [(cp["A"][0], cp["A"][1]), (cp["B"][0], cp["B"][1])],
                5.0,
            ),
            {
                "name": "North Floating Marina Main Float (A-B)",
                "category": "marina_float",
                "feature_id": "marina_north_float",
                "elev_mlw_ft": 1.7,
                "source": insp["northDock"]["source"],
                "dims": "250'-11\" x 10'-0\" (1.7' freeboard at MLW)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _polyline_buffer_pier_pts(
                [(cp["H"][0], cp["H"][1]), (cp["I"][0], cp["I"][1])],
                5.0,
            ),
            {
                "name": "South Floating Marina Main Float (H-I)",
                "category": "marina_float",
                "feature_id": "marina_south_float_main",
                "elev_mlw_ft": 1.7,
                "source": insp["southDock"]["source"],
                "dims": "276'-5\" x 10'-0\" (1.7' freeboard at MLW)",
            },
        )
    )

    features.append(
        _polygon_feature(
            _polyline_buffer_pier_pts(
                [(cp["G"][0], cp["G"][1]), (cp["F"][0], cp["F"][1])],
                5.0,
            ),
            {
                "name": "South Floating Marina Return Float (G-F)",
                "category": "marina_float",
                "feature_id": "marina_south_float_return",
                "elev_mlw_ft": 1.7,
                "source": insp["southDock"]["source"],
                "dims": "65'-7\" x 10'-0\" (1.7' freeboard at MLW)",
            },
        )
    )

    for fs in data["westFloats"]:
        space = str(fs["space"])
        features.append(
            _polygon_feature(
                [(float(p[0]), float(p[1])) for p in fs["poly"]],
                {
                    "name": f"West Float Space {space} ({fs['licensee']})",
                    "category": "west_float",
                    "feature_id": f"west_float_{space.lower()}",
                    "elev_mlw_ft": 0.0,
                    "source": "Town of Provincetown Marine Dept / Ch. 91 Watersheet Allocation",
                    "space": space,
                    "licensee": fs["licensee"],
                    "ch_from": fs["ch_from"],
                    "ch_to": fs["ch_to"],
                    "width_ft": fs["width_ft"],
                    "depth_ft": fs["depth_ft"],
                },
            )
        )

    # 5. Bent Centerlines (bents 1-54 & tBents 55-70)
    for b in data["bents"]:
        bnum = int(b["num"])
        s = float(b["s"])
        width = float(b["width"])
        zone = str(b["zone"])
        src = insp["main"]["source"] if zone == "main" else insp["approach"]["source"]
        p_west = pier_point(s, 0.0, curve)
        p_east = pier_point(s, width, curve)
        features.append(
            _linestring_feature(
                [p_west, p_east],
                {
                    "name": f"Bent {bnum} ({zone.capitalize()}, STA {_format_station(s)})",
                    "category": "bent_centerline",
                    "feature_id": f"bent_{bnum:02d}",
                    "elev_mlw_ft": float(b["deckEl"]),
                    "source": src,
                    "bent_num": bnum,
                    "zone": zone,
                    "station_ft": s,
                    "width_ft": width,
                    "cap_bot_mlw_ft": float(b["capBot"]),
                },
            )
        )

    for tb in data["tBents"]:
        bnum = int(tb["num"])
        x = float(tb["x"])
        z0 = float(tb["zStart"])
        z1 = float(tb["zEnd"])
        el_avg = round(0.5 * (float(tb["deckElNorth"]) + float(tb["deckElSouth"])), 2)
        features.append(
            _linestring_feature(
                [(x, z0), (x, z1)],
                {
                    "name": f"T-Head Bent {bnum} (x={x:.1f}')",
                    "category": "bent_centerline",
                    "feature_id": f"bent_{bnum:02d}",
                    "elev_mlw_ft": el_avg,
                    "source": insp["thead"]["source"],
                    "bent_num": bnum,
                    "zone": "thead",
                    "x_pier_ft": x,
                    "cap_bot_north_mlw_ft": float(tb["capBotNorth"]),
                    "cap_bot_south_mlw_ft": float(tb["capBotSouth"]),
                },
            )
        )

    return {
        "type": "FeatureCollection",
        "features": features,
    }


def main() -> None:
    data = json.loads(IN_PATH.read_text(encoding="utf-8"))
    geojson = build_reference_geojson(data)
    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(json.dumps(geojson, indent=2) + "\n", encoding="utf-8")

    cat_counts: dict[str, int] = {}
    for feat in geojson["features"]:
        cat = feat["properties"]["category"]
        cat_counts[cat] = cat_counts.get(cat, 0) + 1

    print(
        f"Generated {OUT_PATH.relative_to(ROOT_DIR)} "
        f"({len(geojson['features'])} features, {OUT_PATH.stat().st_size:,} bytes): "
        f"{cat_counts}"
    )


if __name__ == "__main__":
    main()
