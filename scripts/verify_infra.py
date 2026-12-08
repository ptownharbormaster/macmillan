#!/usr/bin/env python3
"""
Phase 4B (#16) & Phase 4D Verification Suite (pure Python 3 standard library):
Validates:
  - public/data/pier/infra_points.geojson
  - public/data/pier/infra_lines.geojson
  - public/data/pier/macmillan_pier_reference.geojson
  - gis/qgis/infra_points.qml, gis/qgis/infra_points_live_status.qml & gis/qgis/infra_lines.qml
"""

from __future__ import annotations

import json
import math
import sys
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
PIER_DIR = ROOT_DIR / "public" / "data" / "pier"
QGIS_DIR = ROOT_DIR / "gis" / "qgis"

POINTS_PATH = PIER_DIR / "infra_points.geojson"
LINES_PATH = PIER_DIR / "infra_lines.geojson"
REF_PATH = PIER_DIR / "macmillan_pier_reference.geojson"

LON_MIN, LON_MAX = -70.26, -70.10
LAT_MIN, LAT_MAX = 42.00, 42.09
NAVD88_IN_MLW = 4.95

REQUIRED_KEYS = (
    "asset_id",
    "name",
    "system",
    "asset_type",
    "mount",
    "elev_mlw_ft",
    "elev_navd88_ft",
    "width_ft",
    "length_ft",
    "height_ft",
    "bury_depth_ft",
    "diameter_in",
    "heading_deg",
    "float_group",
    "upstream_id",
    "telemetry_mode",
    "sensor_id",
    "as_built_ref",
    "notes",
)

VALID_SYSTEMS = {"electrical", "water", "sewer", "ice", "mechanical"}
VALID_POINT_TYPES = {
    "switchgear",
    "panel",
    "substation",
    "pedestal",
    "ice_machine",
    "enclosure",
    "valve",
    "pump_vault",
    "crane",
}
VALID_LINE_TYPES = {"water_main", "sewer_main", "elec_feeder"}
VALID_MOUNTS = {"deck", "under_deck", "buried", "float", "building"}
VALID_TELEMETRY_MODES = {"auto", "manual", "hybrid"}
VALID_FLOAT_GROUPS = {
    "north_marina",
    "south_marina",
    "attenuator",
    "ferry_barge",
    "harbormaster_float",
    "mac16_floats",
    *(f"west_{i}W" for i in range(1, 11)),
}

NUMERIC_NULLABLE_KEYS = (
    "elev_mlw_ft",
    "elev_navd88_ft",
    "width_ft",
    "length_ft",
    "height_ft",
    "bury_depth_ft",
    "diameter_in",
    "heading_deg",
)
STRING_NULLABLE_KEYS = ("float_group", "upstream_id", "sensor_id", "as_built_ref", "notes")

EXPECTED_QML_COLORS = {
    "electrical": "234,179,8,255",
    "water": "56,189,248,255",
    "sewer": "232,121,249,255",
    "ice": "34,211,238,255",
    "mechanical": "148,163,184,255",
}

EXPECTED_LIVE_STATUS_QML_COLORS = {
    "alarm": "239,68,68,255",
    "comm_lost": "234,88,12,255",
    "not_working": "249,115,22,255",
    "warning": "245,158,11,255",
    "good": "34,197,94,255",
    "unknown": "100,116,139,255",
}

LIVE_STATUS_REQUIRED_FIELDS = (
    "live_status",
    "live_alarm_msg",
    "live_last_seen",
    "live_updated_at",
    "live_acknowledged",
    "live_acknowledged_by",
    "live_manual_override",
    "live_manual_note",
    "live_metrics_summary",
)


def _is_finite_number(val: Any) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _assert_primitive_props(props: Any, ctx: str) -> dict[str, Any]:
    assert isinstance(props, dict), f"{ctx}: properties must be a JSON object"
    for k, v in props.items():
        assert isinstance(k, str) and k, f"{ctx}: property key must be non-empty string"
        assert not isinstance(v, (dict, list)), (
            f"{ctx}: property '{k}' must be flat primitive (no nested dict/list), got {type(v).__name__}"
        )
        if isinstance(v, float):
            assert math.isfinite(v), f"{ctx}: property '{k}' must be finite, got {v}"
    return props


def _assert_lon_lat_pos(pos: Any, ctx: str) -> tuple[float, float]:
    assert isinstance(pos, list) and len(pos) in (2, 3), f"{ctx}: position must be [lon, lat(, z)], got {pos!r}"
    lon, lat = pos[0], pos[1]
    assert _is_finite_number(lon) and _is_finite_number(lat), f"{ctx}: non-numeric position {pos!r}"
    assert LON_MIN <= lon <= LON_MAX, f"{ctx}: lon {lon} outside [{LON_MIN}, {LON_MAX}]"
    assert LAT_MIN <= lat <= LAT_MAX, f"{ctx}: lat {lat} outside [{LAT_MIN}, {LAT_MAX}]"
    if len(pos) == 3:
        assert _is_finite_number(pos[2]), f"{ctx}: non-numeric Z elevation {pos[2]!r}"
    return float(lon), float(lat)


def _signed_area2(ring: list[list[float]]) -> float:
    area2 = 0.0
    for i in range(len(ring) - 1):
        x0, y0 = ring[i][0], ring[i][1]
        x1, y1 = ring[i + 1][0], ring[i + 1][1]
        area2 += x0 * y1 - x1 * y0
    return area2


def _load_feature_collection(path: Path) -> list[dict[str, Any]]:
    assert path.exists(), f"Missing GeoJSON file: {path}"
    data = json.loads(path.read_text(encoding="utf-8"))
    assert isinstance(data, dict), f"{path.name}: top-level JSON must be an object"
    assert data.get("type") == "FeatureCollection", f"{path.name}: type must be 'FeatureCollection'"
    assert "crs" not in data, f"{path.name}: RFC 7946 EPSG:4326 GeoJSON must not declare legacy 'crs'"
    features = data.get("features")
    assert isinstance(features, list) and len(features) > 0, f"{path.name}: features must be non-empty list"
    for i, feat in enumerate(features):
        assert isinstance(feat, dict) and feat.get("type") == "Feature", (
            f"{path.name}[{i}]: invalid Feature object"
        )
        assert isinstance(feat.get("geometry"), dict), f"{path.name}[{i}]: missing geometry object"
    return features


def validate_reference_geojson() -> int:
    features = _load_feature_collection(REF_PATH)
    geom_counts: dict[str, int] = {}
    for idx, feat in enumerate(features):
        ctx = f"{REF_PATH.name}[{idx}]"
        props = _assert_primitive_props(feat.get("properties"), ctx)
        assert isinstance(props.get("feature_id"), str) and props["feature_id"].strip(), (
            f"{ctx}: missing non-empty feature_id"
        )
        geom = feat["geometry"]
        gtype = geom.get("type")
        coords = geom.get("coordinates")
        geom_counts[str(gtype)] = geom_counts.get(str(gtype), 0) + 1

        if gtype == "Point":
            _assert_lon_lat_pos(coords, ctx)
        elif gtype == "LineString":
            assert isinstance(coords, list) and len(coords) >= 2, f"{ctx}: LineString needs >= 2 coords"
            for p in coords:
                _assert_lon_lat_pos(p, ctx)
        elif gtype == "Polygon":
            assert isinstance(coords, list) and len(coords) >= 1, f"{ctx}: Polygon needs >= 1 ring"
            for r_idx, ring in enumerate(coords):
                assert isinstance(ring, list) and len(ring) >= 4, f"{ctx}: ring[{r_idx}] needs >= 4 coords"
                for p in ring:
                    _assert_lon_lat_pos(p, ctx)
                assert ring[0][:2] == ring[-1][:2], f"{ctx}: ring[{r_idx}] is not closed"
                area2 = _signed_area2(ring)
                if r_idx == 0:
                    assert area2 > 0, f"{ctx}: exterior ring must be CCW per RFC 7946"
                else:
                    assert area2 < 0, f"{ctx}: hole ring[{r_idx}] must be CW per RFC 7946"
        else:
            raise AssertionError(f"{ctx}: unexpected geometry type {gtype!r}")

    print(f"  {REF_PATH.name}: {len(features)} features ({geom_counts}), RFC 7946 & bounds [PASS]")
    return len(features)


def validate_infra_geojson() -> tuple[int, int]:
    pt_features = _load_feature_collection(POINTS_PATH)
    ln_features = _load_feature_collection(LINES_PATH)

    assets: dict[str, dict[str, Any]] = {}
    coord_count = 0

    def check_common(feat: dict[str, Any], expected_geom: str, valid_types: set[str], idx: int, fname: str) -> str:
        nonlocal coord_count
        ctx = f"{fname}[{idx}]"
        props = _assert_primitive_props(feat.get("properties"), ctx)

        for key in REQUIRED_KEYS:
            assert key in props, f"{ctx}: missing required property '{key}'"

        aid = props["asset_id"]
        assert isinstance(aid, str) and aid.strip() == aid and len(aid) > 0, (
            f"{ctx}: asset_id must be a trimmed non-empty string, got {aid!r}"
        )
        assert aid not in assets, f"{ctx}: duplicate asset_id {aid!r} across infra GeoJSON files"

        name = props["name"]
        assert isinstance(name, str) and len(name.strip()) > 0, f"{ctx}: name must be non-empty string"

        system = props["system"]
        assert system in VALID_SYSTEMS, f"{ctx} ({aid}): invalid system {system!r}"

        atype = props["asset_type"]
        assert atype in valid_types, f"{ctx} ({aid}): invalid asset_type {atype!r} for {expected_geom}"

        mount = props["mount"]
        assert mount in VALID_MOUNTS, f"{ctx} ({aid}): invalid mount {mount!r}"

        tmode = props["telemetry_mode"]
        assert tmode in VALID_TELEMETRY_MODES, f"{ctx} ({aid}): invalid telemetry_mode {tmode!r}"

        for nk in NUMERIC_NULLABLE_KEYS:
            val = props[nk]
            assert val is None or _is_finite_number(val), (
                f"{ctx} ({aid}): '{nk}' must be number or null, got {val!r}"
            )

        for sk in STRING_NULLABLE_KEYS:
            val = props[sk]
            assert val is None or isinstance(val, str), (
                f"{ctx} ({aid}): '{sk}' must be string or null, got {val!r}"
            )

        if props["elev_mlw_ft"] is not None and props["elev_navd88_ft"] is not None:
            expected_navd = props["elev_mlw_ft"] - NAVD88_IN_MLW
            assert abs(expected_navd - props["elev_navd88_ft"]) < 0.02, (
                f"{ctx} ({aid}): elev_navd88_ft={props['elev_navd88_ft']} inconsistent with "
                f"elev_mlw_ft={props['elev_mlw_ft']} (expected ~{expected_navd:.2f})"
            )

        if props["heading_deg"] is not None:
            assert 0.0 <= props["heading_deg"] <= 360.0, (
                f"{ctx} ({aid}): heading_deg {props['heading_deg']} out of [0, 360]"
            )

        if props["float_group"] is not None:
            assert props["float_group"] in VALID_FLOAT_GROUPS, (
                f"{ctx} ({aid}): invalid float_group {props['float_group']!r}"
            )

        if mount == "float":
            assert props["float_group"] in VALID_FLOAT_GROUPS, (
                f"{ctx} ({aid}): mount='float' requires valid float_group"
            )

        if mount == "buried":
            assert props["bury_depth_ft"] is not None and props["bury_depth_ft"] > 0, (
                f"{ctx} ({aid}): mount='buried' requires positive bury_depth_ft"
            )

        geom = feat["geometry"]
        gtype = geom.get("type")
        coords = geom.get("coordinates")
        assert gtype == expected_geom, f"{ctx} ({aid}): expected geometry '{expected_geom}', got {gtype!r}"

        if expected_geom == "Point":
            _assert_lon_lat_pos(coords, f"{ctx} ({aid})")
            coord_count += 1
        elif expected_geom == "LineString":
            assert isinstance(coords, list) and len(coords) >= 2, (
                f"{ctx} ({aid}): LineString must have >= 2 vertices"
            )
            for v_idx, pos in enumerate(coords):
                _assert_lon_lat_pos(pos, f"{ctx} ({aid}) vertex[{v_idx}]")
                coord_count += 1

        assets[aid] = props
        return aid

    for i, f in enumerate(pt_features):
        check_common(f, "Point", VALID_POINT_TYPES, i, POINTS_PATH.name)

    for i, f in enumerate(ln_features):
        check_common(f, "LineString", VALID_LINE_TYPES, i, LINES_PATH.name)

    # Validate upstream_id existence & acyclicity across combined asset graph
    upstream_edges: dict[str, str | None] = {}
    for aid, props in assets.items():
        up = props["upstream_id"]
        if up is not None:
            assert up.strip() != "", f"{aid}: upstream_id must be non-empty string or null"
            assert up in assets, f"{aid}: upstream_id {up!r} does not reference any existing asset_id"
            assert up != aid, f"{aid}: upstream_id cannot reference itself"
        upstream_edges[aid] = up

    # 3-color cycle detection: 0 = unvisited, 1 = visiting, 2 = visited
    state: dict[str, int] = {aid: 0 for aid in assets}
    for start in assets:
        if state[start] != 0:
            continue
        path: list[str] = []
        cur: str | None = start
        while cur is not None:
            if state[cur] == 2:
                break
            if state[cur] == 1:
                cycle = " -> ".join([*path, cur])
                raise AssertionError(f"Cycle detected in upstream_id graph: {cycle}")
            state[cur] = 1
            path.append(cur)
            cur = upstream_edges[cur]
        for node in path:
            state[node] = 2

    print(
        f"  {POINTS_PATH.name}: {len(pt_features)} Point features, "
        f"{LINES_PATH.name}: {len(ln_features)} LineString features "
        f"({len(assets)} unique asset_ids, {coord_count} vertices, acyclic DAG) [PASS]"
    )
    return len(pt_features), len(ln_features)


def _extract_valuemap_values(field_el: ET.Element) -> set[str]:
    vals: set[str] = set()
    for opt in field_el.findall(".//editWidget[@type='ValueMap']//Option[@type='Map']/Option"):
        v = opt.attrib.get("value")
        if v is not None:
            vals.add(v)
    return vals


def validate_qml(path: Path, expected_geom_type: str, expected_asset_types: set[str]) -> None:
    assert path.exists(), f"Missing QML file: {path}"
    root = ET.fromstring(path.read_text(encoding="utf-8"))
    assert root.tag == "qgis", f"{path.name}: root tag must be <qgis>, got <{root.tag}>"
    assert root.attrib.get("labelsEnabled") == "1", f"{path.name}: labelsEnabled must be '1'"

    geom_el = root.find("./layerGeometryType")
    assert geom_el is not None and geom_el.text == expected_geom_type, (
        f"{path.name}: expected <layerGeometryType>{expected_geom_type}</layerGeometryType>"
    )

    renderer = root.find("./renderer-v2")
    assert renderer is not None, f"{path.name}: missing <renderer-v2>"
    assert renderer.attrib.get("type") == "categorizedSymbol", (
        f"{path.name}: renderer-v2 type must be 'categorizedSymbol'"
    )
    assert renderer.attrib.get("attr") == "system", (
        f"{path.name}: renderer-v2 attr must be 'system'"
    )

    cat_symbols: dict[str, str] = {}
    for cat in renderer.findall("./categories/category"):
        val = cat.attrib.get("value", "")
        sym = cat.attrib.get("symbol", "")
        if val:
            cat_symbols[val] = sym

    sym_colors: dict[str, str] = {}
    for sym in renderer.findall("./symbols/symbol"):
        sname = sym.attrib.get("name", "")
        for opt in sym.findall("./layer/Option/Option"):
            if opt.attrib.get("name") in ("color", "line_color"):
                sym_colors[sname] = opt.attrib.get("value", "")

    for sys_name, expected_rgba in EXPECTED_QML_COLORS.items():
        assert sys_name in cat_symbols, f"{path.name}: missing category for system='{sys_name}'"
        sym_name = cat_symbols[sys_name]
        assert sym_colors.get(sym_name) == expected_rgba, (
            f"{path.name}: system '{sys_name}' color={sym_colors.get(sym_name)!r} != {expected_rgba!r}"
        )

    text_style = root.find("./labeling/settings/text-style")
    assert text_style is not None and text_style.attrib.get("fieldName") == "name", (
        f"{path.name}: labeling text-style must have fieldName='name'"
    )

    fields_by_name: dict[str, ET.Element] = {}
    for field_el in root.findall("./fieldConfiguration/field"):
        fname = field_el.attrib.get("name", "")
        if fname:
            fields_by_name[fname] = field_el

    expected_valuemaps = {
        "system": VALID_SYSTEMS,
        "asset_type": expected_asset_types,
        "mount": VALID_MOUNTS,
        "telemetry_mode": VALID_TELEMETRY_MODES,
    }
    for fname, expected_vals in expected_valuemaps.items():
        assert fname in fields_by_name, f"{path.name}: missing <field name='{fname}'>"
        ew = fields_by_name[fname].find("./editWidget")
        assert ew is not None and ew.attrib.get("type") == "ValueMap", (
            f"{path.name}: field '{fname}' must use <editWidget type='ValueMap'>"
        )
        found_vals = _extract_valuemap_values(fields_by_name[fname])
        assert found_vals == expected_vals, (
            f"{path.name}: ValueMap for '{fname}' mismatch: {found_vals} != {expected_vals}"
        )

    print(f"  {path.name}: valid QGIS 3.x XML, categorized colors, 'name' label & 4 ValueMaps [PASS]")


def validate_live_status_qml(path: Path) -> None:
    assert path.exists(), f"Missing live status QML file: {path}"
    raw_text = path.read_text(encoding="utf-8")
    assert "<!DOCTYPE qgis PUBLIC 'http://mrcc.com/qgis.dtd' 'SYSTEM'>" in raw_text, (
        f"{path.name}: missing standard QGIS DOCTYPE header"
    )
    root = ET.fromstring(raw_text)
    assert root.tag == "qgis", f"{path.name}: root tag must be <qgis>, got <{root.tag}>"
    assert root.attrib.get("labelsEnabled") == "1", f"{path.name}: labelsEnabled must be '1'"

    geom_el = root.find("./layerGeometryType")
    assert geom_el is not None and geom_el.text == "0", (
        f"{path.name}: expected <layerGeometryType>0</layerGeometryType>"
    )

    renderer = root.find("./renderer-v2")
    assert renderer is not None, f"{path.name}: missing <renderer-v2>"
    assert renderer.attrib.get("type") == "categorizedSymbol", (
        f"{path.name}: renderer-v2 type must be 'categorizedSymbol'"
    )
    assert renderer.attrib.get("attr") == "live_status", (
        f"{path.name}: renderer-v2 attr must be 'live_status'"
    )

    cat_symbols: dict[str, str] = {}
    has_fallback_cat = False
    for cat in renderer.findall("./categories/category"):
        val = cat.attrib.get("value", "")
        sym = cat.attrib.get("symbol", "")
        if val == "":
            has_fallback_cat = True
            cat_symbols["__fallback__"] = sym
        else:
            cat_symbols[val] = sym

    assert has_fallback_cat, f"{path.name}: missing fallback empty category value=''"

    sym_colors: dict[str, str] = {}
    for sym in renderer.findall("./symbols/symbol"):
        sname = sym.attrib.get("name", "")
        for opt in sym.findall("./layer/Option/Option"):
            if opt.attrib.get("name") in ("color", "line_color"):
                sym_colors[sname] = opt.attrib.get("value", "")

    assert cat_symbols.get("__fallback__") in sym_colors, (
        f"{path.name}: fallback category symbol missing in <symbols>"
    )

    for status_name, expected_rgba in EXPECTED_LIVE_STATUS_QML_COLORS.items():
        assert status_name in cat_symbols, (
            f"{path.name}: missing category for live_status='{status_name}'"
        )
        sym_name = cat_symbols[status_name]
        assert sym_colors.get(sym_name) == expected_rgba, (
            f"{path.name}: live_status '{status_name}' color={sym_colors.get(sym_name)!r} != {expected_rgba!r}"
        )

    text_style = root.find("./labeling/settings/text-style")
    assert text_style is not None and text_style.attrib.get("fieldName") == "name", (
        f"{path.name}: labeling text-style must have fieldName='name'"
    )

    fields_by_name: dict[str, ET.Element] = {}
    for field_el in root.findall("./fieldConfiguration/field"):
        fname = field_el.attrib.get("name", "")
        if fname:
            fields_by_name[fname] = field_el

    for req_live in LIVE_STATUS_REQUIRED_FIELDS:
        assert req_live in fields_by_name, f"{path.name}: missing <field name='{req_live}'>"

    live_status_vals = _extract_valuemap_values(fields_by_name["live_status"])
    assert live_status_vals == set(EXPECTED_LIVE_STATUS_QML_COLORS.keys()), (
        f"{path.name}: ValueMap for 'live_status' mismatch: {live_status_vals}"
    )

    print(
        f"  {path.name}: valid QGIS 3.x XML, categorized live_status colors (6 + fallback), 'name' label & 9 live fields [PASS]"
    )


def main() -> int:
    print("=== 1. MacMillan Pier Reference GeoJSON ===")
    validate_reference_geojson()

    print("\n=== 2. Pier Infrastructure GeoJSON (Points & Lines) ===")
    validate_infra_geojson()

    print("\n=== 3. QGIS 3.x Style Companion Bundle (.qml & README) ===")
    validate_qml(QGIS_DIR / "infra_points.qml", "0", VALID_POINT_TYPES)
    validate_qml(QGIS_DIR / "infra_lines.qml", "1", VALID_LINE_TYPES)
    validate_live_status_qml(QGIS_DIR / "infra_points_live_status.qml")
    readme_path = QGIS_DIR / "README.md"
    assert readme_path.exists() and readme_path.stat().st_size > 200, "Missing or empty gis/qgis/README.md"
    readme_txt = readme_path.read_text(encoding="utf-8")
    assert "infra_points_live_status.qml" in readme_txt and "api/infra_points.geojson" in readme_txt, (
        "gis/qgis/README.md missing live GeoJSON feed instructions"
    )
    print(f"  {readme_path.name}: {readme_path.stat().st_size:,} bytes [PASS]")

    print("\nALL PHASE 4B & PHASE 4D PIER INFRASTRUCTURE GIS VERIFICATION CHECKS PASSED!")
    return 0


if __name__ == "__main__":
    sys.exit(main())

