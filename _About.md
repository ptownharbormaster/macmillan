# Town of Provincetown & MacMillan Pier 3D Digital Twin

Interactive, survey-accurate 3D digital twin and WebGL coastal engineering, flood-resilience, marine operations, town planning, and pier infrastructure alerting platform for the **Town of Provincetown** and **MacMillan Pier** (Provincetown, MA).

**Last Updated:** December 7, 2026

---

## Architecture & Key Files

- `index.html` & `src/styles/main.css` — Application shell, top camera/search bar, left engineering drawer, floating Inspector, `#pier-alerts-hud`, Town Impact Scorecard HUD, 3D callout labels, and touch Board Mode styling.
- `src/main.ts` — Parallel async asset loader, Three.js `r174` render loop (`60 fps` target with software-renderer adaptive pacing), and module orchestration.
- `src/core/` — Canonical coordinate, inverse LCC (`EPSG:2249 ↔ EPSG:4326`), & datum transforms (`coords.ts`), shared Z-aware RFC 7946 GeoJSON loader/exporter (`geojson.ts`), Three.js scene/CSM/BVH initialization (`scene.ts`), procedural textures (`textures.ts`), and shared TypeScript contracts (`types.ts`).
- `src/pier/buildMacMillanPier.ts` — Survey-accurate MacMillan Pier & 2019 Marina builder (70 pile bents, wave attenuator, West Float spaces `1W–10W`, `54'` watersheet grid, 16 MacMillan Wharf, ferry barges, CCS 2025 50cm bathymetry & sonar targets, Foth Phase 1 overlay, `samplePierSurface()`, and dynamic `floatGroups`).
- `src/town/` — Streamed LOD0/1/2 terrain tiles (`terrain.ts`), GPU coastal water shader with shoreline foam & hydrological connectivity masking (`waterShader.ts`), 6 coastal structures (`coastalStructures.ts`), `3,282` MassGIS buildings w/ parcel attributes (`buildings.ts`), `11` hero architectural landmarks (`landmarks.ts`), and `785` road/trail/runway ribbons + `7,767` instanced trees (`roadsAndCanopy.ts`).
- `src/sim/` — Coastal flood simulation & MA CZM MC-FRM / rainfall / FEMA engine (`floodEngine.ts`), adaptation barrier scenario manager (`scenarios.ts`), full-harbor wave exposure / UKC / moorings / eelgrass / flashing Nav Aids / dynamic vessels (`marineOps.ts`), solar shadow day-sweep (`solarAnalysis.ts`), 72-ray BVH viewshed & proposed massing sandbox (`viewshed.ts`), flood-aware Dijkstra emergency routing (`routing.ts`), Town X-Ray underground infrastructure (`townXray.ts`), GeoJSON pier infrastructure registry (`pierInfra.ts`), 3D operational alerts & cascade engine (`infraAlerts.ts`), and SSE/polling live relay adapter (`liveInfraAdapter.ts`).
- `src/env/environment.ts` — Astronomical solar ephemeris (`42.0497° N, 70.1822° W`), weather/atmosphere/precipitation system, and live NOAA `PVHM3` + `KPVC` METAR + Open-Meteo Weather & Marine feeds.
- `src/ui/` — UI controls & pointer/touch interactions (`controls.ts`), Vibe S1 55″ Board Mode controller (`boardMode.ts`), Pier Alerts HUD (`alertsHud.ts`), Asset Inspector w/ WGS84 + Copy Coords (`inspector.ts`), Town Impact Scorecard HUD (`impactScorecard.ts`), fuzzy search (`search.ts`), 3D callout labels (`labels.ts`), 3D measure tool (`measure.ts`), and georeferenced ROI `.glb`/`.obj` exporter (`roiExport.ts`).
- `gis/qgis/` & `public/data/pier/` — RFC 7946 `EPSG:4326` pier reference footprint (`macmillan_pier_reference.geojson`), split single-geometry infrastructure registries (`infra_points.geojson`, `infra_lines.geojson`), QGIS 3.x `.qml` styles/forms (`infra_points.qml`, `infra_lines.qml`, `infra_points_live_status.qml`), and workflow guide (`gis/qgis/README.md`).
- `relay/`, `Dockerfile` & `.dockerignore` — Zero-dependency Phase 4D telemetry relay engine (`core.mjs`, `store.mjs`), Node.js 22 HTTP/SSE server (`server.mjs`), Cloudflare Worker adapter (`cloudflare/`), Railway deployment container (`Dockerfile`), and setup guide (`relay/README.md`).
- `pilot/` — Phase 4E physical pier pilot integration scaffold: outbound HTTPS edge polling bridge (`pilot/edge-bridge/`), vendor Email-to-Alarm parser (`pilot/email-parser/`), printable SVG QR sticker sheet generator (`pilot/qr/generate_qr_sheet.py`), and commissioning checklist (`pilot/EQUIPMENT_AUDIT_AND_COMMISSIONING.md`).
- `pipeline/` & `scripts/` — Deterministic Python GIS open-data build pipeline and verification suites producing compact binary/JSON runtime assets under `public/data/`.
- `.github/workflows/deploy-pages.yml` — Automated GitHub Actions build (`tsc --noEmit` + `vite build`) and GitHub Pages deployment.

---

## Published Repository & Live Services

- **GitHub Repository:** `https://github.com/ptownharbormaster/macmillan`
- **Live Public Site (GitHub Pages — Simulated Mode default):** `https://ptownharbormaster.github.io/macmillan/`
- **Live Railway Telemetry Relay:** `https://macmillan-production.up.railway.app` (`/api/health`, `/api/status`, `/api/stream`, `/api/infra_points.geojson`, `/api/infra_lines.geojson`)
- **Live Digital Twin + Railway Relay:** `https://ptownharbormaster.github.io/macmillan/?relay=https://macmillan-production.up.railway.app`

---

## Authoritative Data Sources & Datums

- **Canonical Coordinate Frame:** Massachusetts State Plane Mainland US Survey Feet (`EPSG:2249`), origin `(E0 = 1013485.78, 0.0 ft NAVD88, N0 = 2846356.57)`. Pier straight shaft bearing `S 50°47'51" E` (`129.2025°`), `R = 1,200 ft` horizontal curve (`PC 1+98.18`, `PT 4+37.81`, `Δ = 11°26'30"`).
- **Vertical Datums:** `NAVD88 = 0.0 ft` canonical internally, with NOAA Station `8446121` & BCE tidal offsets (`MLW = NAVD88 + 4.95'`, `MLLW = NAVD88 + 5.28'`, `MHW +9.30' MLW`, `MHHW +9.75' MLW`, `HTL +11.60' MLW`, `100-Yr Storm Surge +18.95' MLW`).
- **MacMillan Pier & Harbor Survey Sources:** 2003 FST As-Built Plans (`TP-090`), 2018 BCE/GEI Marina & Wave Attenuator Drawings (`33925-01`), 2025 CCS 50cm Harbor Bathymetry, Eelgrass & Sonar Surveys, 2026 Town West Float Marking Plan (`1W–10W`), 2016 BCE / 2022 GEI / 2023–2026 Foth inspection reports, and Foth *MacMillan Pier Enhancement Program — Phase 1*.
- **Town & Regional Open-Data GIS Sources:** USGS 3DEP 1m LiDAR (`MA_CentralEastern_2021_B21`), NOAA CUDEM 1/9 & 1/3 arc-sec topobathy, MassGIS 2023 Orthoimagery, MassGIS Building Structures (`3,282`) & Standardized Assessors' Parcels, MassDOT Roads & OSM trails, MA CZM MC-FRM (`2030/2050/2070`), FEMA NFHL Flood Hazard Zones (`VE/AE/AO`), MassDEP Eelgrass (`592.85 acres`), and USCG Light List Aids to Navigation.

---

## Build & Verification Commands

```bash
npm install
npm run dev
npx tsc --noEmit && npm run build
npm run preview
npm run verify:coords
npm run verify:relay
```

Python verification suite:

```bash
python3 scripts/verify_terrain.py
python3 scripts/verify_buildings_roads.py
python3 scripts/verify_flood.py
python3 scripts/verify_marine.py
python3 scripts/verify_infra.py
python3 pilot/qr/generate_qr_sheet.py --verify
```
