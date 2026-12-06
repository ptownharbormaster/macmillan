# Town of Provincetown & MacMillan Pier 3D Digital Twin

Interactive, survey-accurate 3D digital twin and WebGL coastal engineering, flood-resilience, marine operations, and town planning simulator for the **Town of Provincetown** and **MacMillan Pier** (Provincetown, MA).

**Last Built:** December 6, 2026

---

## Architecture & Key Files

- `index.html` & `src/styles/main.css` — Application shell, top camera/search bar, left engineering drawer, floating Inspector, Town Impact Scorecard HUD, 3D callout labels layer, and compass.
- `src/main.ts` — Parallel async asset loader, Three.js `r174` render loop (`60 fps` target with software-renderer adaptive pacing), and module orchestration.
- `src/core/` — Canonical coordinate & datum transforms (`coords.ts`), Three.js scene/CSM/BVH initialization (`scene.ts`), procedural textures (`textures.ts`), and shared TypeScript contracts (`types.ts`).
- `src/pier/buildMacMillanPier.ts` — Survey-accurate MacMillan Pier & 2019 Marina builder (70 pile bents, wave attenuator, West Float spaces `1W–10W`, `54'` watersheet grid, 16 MacMillan Wharf, ferry barges, CCS 2025 50cm bathymetry & sonar targets, Foth Phase 1 overlay).
- `src/town/` — Streamed LOD0/1/2 terrain tiles (`terrain.ts`), GPU coastal water shader with shoreline foam & hydrological connectivity masking (`waterShader.ts`), 6 coastal structures (`coastalStructures.ts`), `3,282` MassGIS buildings w/ parcel attributes (`buildings.ts`), `11` hero architectural landmarks (`landmarks.ts`), and `785` road/trail/runway ribbons + `7,767` instanced trees (`roadsAndCanopy.ts`).
- `src/sim/` — Coastal flood simulation & MA CZM MC-FRM / rainfall / FEMA engine (`floodEngine.ts`), adaptation barrier scenario manager (`scenarios.ts`), full-harbor wave exposure / UKC / moorings / eelgrass / flashing Nav Aids / dynamic vessels (`marineOps.ts`), solar shadow day-sweep (`solarAnalysis.ts`), 72-ray BVH viewshed & proposed massing sandbox (`viewshed.ts`), flood-aware Dijkstra emergency routing (`routing.ts`), and Town X-Ray underground infrastructure + GeoJSON importer (`townXray.ts`).
- `src/env/environment.ts` — Astronomical solar ephemeris (`42.0497° N, 70.1822° W`), weather/atmosphere/precipitation system, and live NOAA `PVHM3` + `KPVC` METAR + Open-Meteo Weather & Marine feeds.
- `src/ui/` — UI controls & pointer interactions (`controls.ts`), Asset Inspector (`inspector.ts`), Town Impact Scorecard HUD (`impactScorecard.ts`), fuzzy search (`search.ts`), 3D callout labels (`labels.ts`), 3D measure tool (`measure.ts`), and ROI `.glb`/`.obj` exporter (`roiExport.ts`).
- `pipeline/` & `scripts/` — Deterministic Python GIS open-data build pipeline and verification suites producing compact binary/JSON runtime assets under `public/data/`.
- `.github/workflows/deploy-pages.yml` — Automated GitHub Actions build (`tsc --noEmit` + `vite build`) and GitHub Pages deployment.

---

## Published Repository & Live Site

- **GitHub Repository:** `https://github.com/ptownharbormaster/macmillan`
- **Live Public Site (GitHub Pages):** `https://ptownharbormaster.github.io/macmillan/`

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
```

Python verification suite:

```bash
python3 scripts/verify_terrain.py
python3 scripts/verify_buildings_roads.py
python3 scripts/verify_flood.py
python3 scripts/verify_marine.py
```
