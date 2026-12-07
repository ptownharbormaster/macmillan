# Town of Provincetown & MacMillan Pier 3D Digital Twin

Interactive, survey-accurate 3D digital twin and WebGL simulation platform covering the **Town of Provincetown** and **MacMillan Pier**, Massachusetts — built with TypeScript, Vite, Three.js (`r174`), `three-mesh-bvh`, Cascaded Shadow Maps (CSM), and a reproducible Python open-data GIS pipeline.

**[Launch Live 3D Digital Twin](https://ptownharbormaster.github.io/macmillan/)**

## Key Capabilities

- **Town-Wide Streamed Topobathy & Orthoimagery:** 3-tier LOD (`LOD0/1/2`) terrain (`64,000' × 48,000'` peninsula + Cape Cod Bay) fusing `1m` USGS 3DEP LiDAR, NOAA CUDEM topobathy, CCS 2025 50cm harbor sonar, and MassGIS 2023 orthoimagery, plus 6 coastal structures (West End Breakwater, Long Point Dike, Fisherman's Wharf, Flyer's Boatyard, East Harbor Breakwater, USCG Pier).
- **Survey-Accurate MacMillan Pier & 2019 Marina:** All 70 pile bents, concrete caps, 16" PVC jackets, stabilizers, North/South fingers, Wave Attenuator, West Float Spaces (`1W–10W`), `54'` watersheet grid, 16 MacMillan Wharf, ferry barges, CCS 2025 sonar contacts, and Foth Phase 1 Modernization overlay.
- **3,282 Buildings, 11 Hero Landmarks, Roads & Tree Canopy:** MassGIS building footprints joined to Assessors' parcels (`97%+` join rate) with procedural gable/hip/flat/shed roofs, 11 custom architectural landmarks (Pilgrim Monument, Town Hall, Library, Long Point / Wood End / Race Point Lighthouses with rotating beacons, USCG Stations, PVC Airport, Route 6 WWTP, Fire HQ), `785` road/trail/runway segments (`61.38 mi`), `7,767` species-coded trees, and instant fuzzy search (`address`, `landmark`, `LOC_ID`).
- **Coastal Resilience, Flood Simulation & Impact Scorecard:** Priority-Flood connected storm-surge inundation (`-2.0'` to `+19.0'` MLW), MA CZM MC-FRM 2030/2050/2070 1% flood layers, compound rainfall & tide-locked ponding (`0–6 in/hr`), 4 interactive coastal adaptation barrier scenarios, FEMA NFHL (`VE`/`AE`/`AO`) flood zones, and a live Town Impact Scorecard HUD.
- **Harbor Marine & Waterfront Operations:** Directional fetch/shoaling wave model (`Hs` heatmap), vessel draft Under-Keel Clearance (`UKC` `4'–18'`), `4` mooring fields (`104` swinging moorings), MassDEP eelgrass beds (`592.85 acres`), USCG flashing Aids to Navigation, animated harbor traffic (`VesselFeedAdapter`), and LIVE telemetry from NOAA `PVHM3`, `KPVC` METAR, and Open-Meteo Weather & Marine.
- **Town Planning, Emergency Routing, X-Ray & ROI 3D Export:**
  - **Solar Shadow Sweep:** Solstice/equinox presets (`Jun 21`, `Dec 21`, `Mar 20`), smooth sunrise-to-sunset day sweep (`1x`, `2x`, `4x`) updating CSM shadows, solar altitude/azimuth, shadow-length multiplier, and daylight hours.
  - **3D BVH Viewshed & Proposed Development Massing Sandbox:** 72-ray `three-mesh-bvh` sightline fan (click-to-place `+6'` eye height or 3 presets) + 3 toggleable Provincetown sample massings and a live editable custom massing block (`Width`, `Depth`, `Height`, `Rotation`) with real CSM shadows, BVH occlusion, and FEMA/flood telemetry.
  - **Flood-Aware Emergency & Evacuation Routing:** Directed road graph (`<= 35'` vertex snap, Commercial St 1-way + Fire/EMS Override) running real-time Dijkstra across 4 critical lifelines (*Fire → West End*, *Fire → MacMillan Pier*, *Fire → East End*, *Town Center → Route 6 Truro*) with color-coded 3D corridors (`CLEAR`, `DETOUR`, `SEVERED`).
  - **Town X-Ray Underground Infrastructure:** Translucent terrain mode (`opacity: 0.44`) revealing open-schema Vacuum Sewer Spine & 6 Pump Stations (`→ Route 6 WWTP`), Bradford St Drainage Trunk, 25 Harbor Stormwater Outfalls, Porous Pavement corridors, plus client-side **Load Utilities GeoJSON** (`EPSG:4326` LCC & `EPSG:2249`) and clickable Inspector cards.
  - **Scoped ROI 3D Exporter:** Export `MacMillan Pier Hero`, `Camera View (1,000' Radius)`, `Town Center`, `West End`, `East End`, or `Whole Peninsula` as binary `.glb` (glTF) or scoped `.obj`.
- **Touchscreen & Vibe S1 Board Mode:** Full 1–2 finger navigation (1-finger orbit or pan, simultaneous 2-finger pinch-zoom + ground-plane pan, double-tap focus/zoom) with auto-detected 55″ **Board Mode** (`?mode=board` / `?mode=desktop` overrides), floating bottom Nav Dock, tabbed/accordion drawer with `−`/`+` slider steppers, keyboard-free Quick Jump chips, Clean/Annotate view, and 4K ARM/Mali balanced performance profile.

## Canonical Coordinate & Datum Frame

- **Town Canonical World Frame (Right-Handed Three.js North-Up):**
  - Origin `(0, 0, 0)` = `(E0 = 1013485.78, 0.0 ft NAVD88, N0 = 2846356.57)` in **EPSG:2249** (MA State Plane Mainland US Survey Feet).
  - `+X` = East, `+Y` = Up (`ft NAVD88`), `-Z` = North (`+Z` = South).
- **Vertical Datums:** `NAVD88` canonical internally (`0.0 ft NAVD88 = +4.95 ft MLW = +5.28 ft MLLW`), with live UI switching across `NAVD88`, `MLW`, and `MLLW`.

## Local Development, Build & Verification

### Prerequisites
- Node.js `>= 20` & npm
- Python `>= 3.10` (`numpy`, `rasterio`, `pyproj`, `shapely`, `requests`, `pillow`, `scipy`) if regenerating GIS assets from source

### App Commands
```bash
npm install
npm run dev           # Start Vite dev server
npx tsc --noEmit      # TypeScript strict typecheck
npm run build         # Production build -> dist/
npm run preview       # Serve dist/ locally for preview/E2E verification
npm run verify:coords # Verify EPSG:2249, pier-local, datum & compass math
```

### GIS Open-Data Pipeline & Verification (`pipeline/` & `scripts/`)
Runtime GIS assets are pre-built under `public/data/`. To regenerate or verify individual layers:

```bash
python3 pipeline/extract_pier_fixture.py
python3 pipeline/build_terrain.py
python3 pipeline/build_buildings_roads.py
python3 pipeline/build_flood_layers.py
python3 pipeline/build_marine_layers.py

python3 scripts/verify_terrain.py
python3 scripts/verify_buildings_roads.py
python3 scripts/verify_flood.py
python3 scripts/verify_marine.py
```

### Deployment
GitHub Actions workflow [`.github/workflows/deploy-pages.yml`](.github/workflows/deploy-pages.yml) automatically typechecks (`npx tsc --noEmit`), builds (`npm run build`), and deploys `./dist` to GitHub Pages on push.
