# MacMillan Pier Infrastructure — QGIS 2D/3D Workflow Guide

This folder provides QGIS 3.x styles and schema conventions for editing **MacMillan Pier** infrastructure assets in 2D GIS and previewing them directly inside the **MacMillan Pier 3D Digital Twin**.

---

## 1. Files in This Bundle

| File | Purpose |
| --- | --- |
| `../../public/data/pier/macmillan_pier_reference.geojson` | Authoritative 2D pier reference layer (decks, fingers, buildings, marinas, west floats, and bents 1–70) in **EPSG:4326 (WGS 84)** |
| `../../public/data/pier/infra_points.geojson` | Pier point assets (switchgear, panels, pedestals, valves, pump vaults, ice plant, cranes, enclosures) |
| `../../public/data/pier/infra_lines.geojson` | Pier utility mains and feeders (water mains, sewer force main, electrical feeders) |
| `infra_points.qml` | QGIS 3.x symbology, `name` labels, and `ValueMap` dropdown forms for `infra_points.geojson` |
| `infra_points_live_status.qml` | QGIS 3.x live operational status symbology categorized by `live_status` for `/api/infra_points.geojson` |
| `infra_lines.qml` | QGIS 3.x symbology, `name` labels, and `ValueMap` dropdown forms for `infra_lines.geojson` |

---

## 2. Opening & Styling Layers in QGIS 3.x

1. Launch **QGIS 3.x** (recommended project CRS: **EPSG:4326** or **EPSG:2249** MA State Plane Mainland ftUS for ft-scale snapping/measurement).
2. Drag and drop the three GeoJSON files from `public/data/pier/` into the QGIS **Layers** panel (load `macmillan_pier_reference.geojson` underneath `infra_lines.geojson` and `infra_points.geojson`):
   - `macmillan_pier_reference.geojson` (reference footprint — do not edit)
   - `infra_lines.geojson`
   - `infra_points.geojson`
3. Attach the companion `.qml` styles:
   - Right-click **`infra_points`** → **Properties…** → **Symbology** → **Style** (bottom-left) → **Load Style…** → select `gis/qgis/infra_points.qml` → **OK**.
   - Right-click **`infra_lines`** → **Properties…** → **Symbology** → **Style** → **Load Style…** → select `gis/qgis/infra_lines.qml` → **OK**.
4. Both layers will render color-coded by `system` (`electrical` yellow `#eab308`, `water` sky `#38bdf8`, `sewer` magenta `#e879f9`, `ice` cyan `#22d3ee`, `mechanical` slate `#94a3b8`) and labeled by `name`.

---

## 3. Editing or Adding Infrastructure Features in 2D

1. Select **`infra_points`** or **`infra_lines`** in the Layers panel and click **Toggle Editing** (pencil icon).
2. Use **Add Point Feature** / **Add Line Feature** (or **Vertex Tool** to adjust an existing route).
   - **Keep `asset_id` strictly unique** across *both* `infra_points.geojson` and `infra_lines.geojson` (use lowercase kebab-case such as `water-valve-south-finger` or `elec-pedestal-ferry-01`). Never leave `asset_id` blank or duplicate an existing ID.
   - Use the **Attribute Form dropdowns** (`ValueMap`) for `system`, `asset_type`, `mount`, and `telemetry_mode`.
   - **Elevations (`elev_mlw_ft` / `elev_navd88_ft`)**:
     - Pier datum conversion: `elev_navd88_ft = elev_mlw_ft - 4.95` (`0.0 ft NAVD88 = +4.95 ft MLW`).
     - For `mount = "float"` assets, leave `elev_mlw_ft` and `elev_navd88_ft` empty (`null`) and set `float_group` (`north_marina`, `south_marina`, `attenuator`, `ferry_barge`, `harbormaster_float`, `mac16_floats`, or `west_1W`…`west_10W`) so the asset rises and falls with the tide in 3D.
     - For `mount = "buried"` assets, set `bury_depth_ft` (depth below finished grade).
   - **Orientation (`heading_deg`)**: True compass azimuth in degrees (`0` = North, `90` = East, `180` = South, `270` = West), or `null` to auto-align to the pier axis.
   - **Dependency links (`upstream_id`)**: Reference another valid, existing `asset_id` (no circular loops).
   - Keep every attribute as a flat primitive value (`string`, `number`, or `null` — no nested JSON objects or arrays).
3. Click **Save Layer Edits** and toggle editing off.
   - If exporting via **Export → Save Features As…**, choose **GeoJSON**, set CRS to **EPSG:4326 (WGS 84)**, and set `COORDINATE_PRECISION` to `7`.

---

## 4. Previewing in the 3D Digital Twin & Verifying

1. Open the **MacMillan Pier 3D Digital Twin** in your browser.
2. Open the **Pier Infrastructure / Utilities** control panel and click **Load Infra GeoJSON**.
3. Select your updated `infra_points.geojson` or `infra_lines.geojson` file to immediately preview the assets in 3D at their exact pier deck, under-deck, buried, or floating dock positions.
4. Before committing changes to Git, run the schema & topology validator from the repository root:

```bash
python3 scripts/verify_infra.py
```

The script verifies RFC 7946 geometry, unique `asset_id` values across both files, flat primitive properties, valid enum values, acyclic `upstream_id` links, Provincetown / MacMillan Pier geographic bounds, and QGIS `.qml` integrity.

---

## 5. Live Status GeoJSON Feed & Auto-Refresh (Phase 4D)

When the **MacMillan Pier Telemetry Relay** (`relay/server.mjs` or `relay/cloudflare/worker.mjs`) is running, QGIS can stream live operational telemetry directly onto the map without manually re-importing files:

1. In QGIS, open **Layer → Data Source Manager… → Vector**.
2. Set **Source Type** to **Protocol (HTTP(S), Cloud, etc.)** and set **Protocol Type** to **GeoJSON**.
3. Enter your relay endpoint URLs (if `READ_AUTH_TOKEN` is configured, append `?token=<READ_AUTH_TOKEN>`):
   - Points (Production Railway): `https://macmillan-production.up.railway.app/api/infra_points.geojson` *(or local `http://<relay-host>:8787/api/infra_points.geojson` / Cloudflare `https://<worker-subdomain>.workers.dev/api/infra_points.geojson`)*
   - Lines (Production Railway): `https://macmillan-production.up.railway.app/api/infra_lines.geojson` *(or local `http://<relay-host>:8787/api/infra_lines.geojson` / Cloudflare `https://<worker-subdomain>.workers.dev/api/infra_lines.geojson`)*
4. Click **Add** to mount both live layers above `macmillan_pier_reference.geojson`.
5. Apply the live status symbology to the live points layer:
   - Right-click **`infra_points`** (live protocol layer) → **Properties…** → **Symbology** → **Style** → **Load Style…** → select `gis/qgis/infra_points_live_status.qml` → **OK**.
   - Points render color-coded by `live_status` (`alarm` red `#ef4444`, `comm_lost` orange-red `#ea580c`, `not_working` orange `#f97316`, `warning` amber `#f59e0b`, `good` green `#22c55e`, `unknown` slate `#64748b`) and expose flat telemetry attributes (`live_alarm_msg`, `live_last_seen`, `live_updated_at`, `live_acknowledged`, `live_acknowledged_by`, `live_manual_override`, `live_manual_note`, `live_metrics_summary`).
   - Style the live lines layer with `gis/qgis/infra_lines.qml` (or inspect its `live_status` attribute in the Attribute Table / Identify Features panel).
6. Enable automatic live polling in QGIS:
   - Right-click each live GeoJSON layer → **Properties…** → **Rendering** → enable **Refresh layer at interval** and set **Interval** to **`15`** seconds (`15s`).
   - QGIS will automatically re-fetch the live GeoJSON feeds and re-color assets as SCADA events, watchdog `comm_lost` transitions, and Harbormaster acknowledgements occur.

