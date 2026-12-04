# MacMillan Pier 3D Digital Twin

Self-contained, survey-accurate interactive 3D digital twin and `.obj` mesh of **MacMillan Pier** (Provincetown, MA), compiled from the Town's authoritative engineering plans, GIS layers, and condition surveys.

**Last Built:** December 4, 2026

---

## Key Files

- `index.html` — GitHub Pages entry point (identical self-contained copy of `MacMillan_Pier_3D_Digital_Twin.html`).
- `MacMillan_Pier_3D_Digital_Twin.html` — Self-contained interactive Three.js WebGL application (zero external network dependencies; opens directly via `file://` in any modern browser).
- `MacMillan_Pier_3D_Model.obj` — Standard 3D mesh export (US feet, `+Y` up in feet MLW, named object groups for Blender, QGIS 3D, SketchUp, or CAD).
- `README.md` — Public GitHub repository overview and live site link.
- `.nojekyll` — Disables Jekyll processing on GitHub Pages so static assets serve directly.
- `build/build_digital_twin.py` — Deterministic Python build script that samples real GIS/bathymetry sources, generates the `.obj`, and compiles the HTML.
- `build/viewer_template.html` — Source HTML/CSS/Three.js template.
- `build/vendor/three.min.js` — Vendored Three.js r128 UMD bundle for offline execution.

---

## Published Repository & Live Site

- **GitHub Repository:** `https://github.com/ptownharbormaster/macmillan`
- **Live Public Site (GitHub Pages):** `https://ptownharbormaster.github.io/macmillan/`

---

## Authoritative Data Sources & Datums

- **Coordinate Reference Frame:** Locked to Massachusetts State Plane Mainland US Survey Feet (`EPSG:2249`), straight shaft bearing `S 50°47'51" E` (`129.2025°`), with `R = 1,200 ft` horizontal curve (`PC 1+98.18`, `PT 4+37.81`, `Δ = 11°26'30"`).
- **Vertical Datum:** Mean Low Water (`MLW = 0.0 ft`), with NOAA Station `8446121` & BCE tidal offsets: `MLLW -0.33'`, `NGVD29 +4.10'`, `NAVD88 +4.95'`, `MHW +9.30'`, `MHHW +9.75'`, `HTL +11.60'`, `100-Yr Storm Surge +18.95'`.
- **Fixed Pier & Ferry Barge:** Fay, Spofford & Thorndike 2003 As-Built Plans (`TP-090` Sheets 1–4, 10–11, 16–18, 26, 29, 34–35) — all 70 pile bents, concrete pile caps, steel pipe/TaperTube piles with 16" PVC jackets, 4 below-deck stabilizer units, North (`270'`) & South (`208'`) Finger Piers, Harbormaster Building (`30'×20'`), and `87'×30'` + `40'×16'` Steel Ferry Barges.
- **2019 Marina & Wave Attenuator:** Bourne Consulting Engineering / GEI Stamped Drawings (`33925-01` Sheets 7–10, Sept/Dec 2018) — exact State Plane Control Points `A–I` for the `592'-9"` bent concrete Wave Attenuator (`18× 36"` piles @ `+20.0' MLW`), North & South Concrete Main Floats, timber fingers, and `50'`/`80'` gangways.
- **West Side Float Spaces (`1W–10W`):** `Media, Data, and Maps/Pier & Harbor GIS/02 Working Data/MacMillan Pier/MacMillan West Float Spaces 2026-10-21.gpkg` and `MacMillan Pier/Float Spaces/2026.10.21 - West Side Float Space Marking Plan.pdf`.
- **Harbor Floor Bathymetry & Sonar Vectors:** Sourced directly from the unmodified canonical delivery at `Media, Data, and Maps/Pier & Harbor GIS/01 Source Data/CCS 2025 Harbor Survey/2025 CCS Harbor Survey Full Data/QGIS/`:
  - `Raster/2025_PtownH_bathy_50cm_rev0.tif` — CCS 2025 50cm bathymetric grid (`EPSG:6348` UTM 19N, `NAVD88` meters → `MLW` feet), rendered as a dedicated `6 ft` toggleable layer (**CCS 2025 50cm Bathymetry**, `40,385` raw sonar nodes, `-21.62` to `+1.05 ft MLW`) preserving exact sonar footprint and pier shadow boundaries, styled with the CCS QGIS Turbo ramp and 2-ft contours, plus click-to-inspect soundings in `m NAVD88`, `ft MLW`/`MLLW`, and live water depth.
  - `Vector/2025_Ptown_Eelgrass_rev0.shp` & `Vector/Mooring_field_rev0.shp` — Toggleable **CCS Eelgrass & Sonar Targets** layer (`1` eelgrass boundary polyline and `79` clickable sonar contacts draped onto the seabed within the pier window).
- **Condition Ratings, 16 MacMillan Wharf & Modernization Overlay:** 2016 BCE Condition Report, 2022 GEI Memo, Jan 2026 Foth 16 MacMillan Pile Inspection, Zillow listing (`186982575_zpid`) & BluWater architectural floor/dock plans (`~7,872 sq ft` L-shaped mixed-use complex, 3rd-floor cedar penthouse, 4 west dormers, and `121'×92'-6"` private slip basin), and Oct 28, 2026 Foth *MacMillan Pier Enhancement Program — Phase 1*.

---

## Interactive Capabilities

1. **LIVE Conditions Pin (`PVHM3` & Harbor Weather):** Big **LIVE** button pins the twin to current Provincetown date/time (`America/New_York`), live observed water height from NOAA NWPS gauge [`PVHM3`](https://water.noaa.gov/gauges/PVHM3) (MLLW converted dynamically to `MLW` via gauge datum metadata, plus stageflow trend), and live Provincetown Harbor weather & wind (Open-Meteo, with shortcut link to WeatherLink).
2. **Time of Day, Time of Year & Weather Chooser:** NOAA astronomical solar ephemeris (`42.0497° N, -70.1822° W`) driving true sun direction/elevation, sunrise/sunset readouts, night floodlights, and 6 weather presets (`Clear`, `Partly`, `Overcast`, `Fog`, `Rain`, `Snow`) with 3D cloud deck, precipitation particles, fog density, and wind-driven waves.
3. **8 Camera Presets + True North Compass:** Overview, North-Up Top-Down Plan, T-Head & Ferry, East Marina, West Floats, Harbormaster & 16m, Under-Pier Piles, and Approach & Sheds.
4. **Real-Time Tide & Storm Surge Simulator (`-2.0'` to `+19.0' MLW`):** Dynamically adjusts water level, floating docks, ferry barges, vessels, articulating gangway pitch angles, pier freeboard, and ADA 1:12 gangway slope alerts.
5. **4 Visualization Modes:** Realistic, X-Ray Piles (translucent deck exposing all 70 bents & stabilizer units), ASCE Condition Map, and Hypsometric 2025 CCS Bathymetry Contours.
6. **Foth Phase 1 Modernization Overlay:** Toggleable proposed `+190'` Wave Attenuator extension, North/South commercial fishing float systems, and T-Head Catch-Storage & Ice Facility.
7. **Engineering Inspector & 3D Measure Tool:** Click any structure or West Float space (`1W–10W`) for dimensions, elevations, condition ratings, and sources; measure 3D/horizontal/vertical distances directly on the model.

---

## Rebuild Command

```bash
python3 "Interactive Tools/MacMillan Pier 3D Digital Twin/build/build_digital_twin.py"
```
