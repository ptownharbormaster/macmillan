# MacMillan Pier 3D Digital Twin

Interactive, survey-accurate 3D digital twin and WebGL viewer of **MacMillan Pier** in Provincetown, Massachusetts.

**[Launch Live 3D Digital Twin](https://ptownharbormaster.github.io/macmillan/)**

## Features

- **LIVE Pier Conditions (`PVHM3` + Weather):** Big **LIVE** toggle pins the simulation to current Provincetown date & time (`America/New_York`), live observed water height from the NOAA NWPS tide gauge at MacMillan Pier ([`PVHM3`](https://water.noaa.gov/gauges/PVHM3), MLLW converted dynamically to MLW), and real-time Provincetown Harbor weather & wind conditions (Open-Meteo, with direct shortcut to WeatherLink).
- **Time of Day, Time of Year & Weather Chooser:** Astronomical solar ephemeris for `42.0497° N, 70.1822° W` (sunrise/sunset, solar altitude/azimuth, seasonal angle, EST/EDT daylight saving) plus 6 weather presets (`Clear`, `Partly`, `Overcast`, `Fog`, `Rain`, `Snow`) driving 3D clouds, fog, rain/snow particles, night floodlights, and wind-aligned harbor waves.
- **8 Camera Presets & True North Compass:** Overview, North-Up Top-Down Plan, T-Head & Ferry, East Marina, West Floats, Harbormaster & 16m, Under-Pier Piles, and Approach & Sheds.
- **Real-Time Tide & Storm Surge Simulator (`-2.0'` to `+19.0'` MLW):** Adjusts harbor water level, floating docks, ferry barges, vessels, articulating gangway pitch angles, pier freeboard, and ADA `1:12` gangway slope alerts.
- **CCS 2025 50cm Bathymetry & Sonar Vectors:** Toggleable `6 ft` high-resolution sonar layer (`40,385` real sonar nodes, `-21.62` to `+1.05 ft MLW`) with 2-ft contours, click-to-inspect soundings (`m NAVD88`, `ft MLW`/`MLLW`, live water depth), eelgrass boundary polyline, and sonar targets.
- **Visualization Modes:** Realistic, X-Ray Piles (exposing all 70 pile bents and stabilizer units), ASCE Condition Map, and Hypsometric 2025 CCS Bathymetry Contours.
- **Foth Phase 1 Modernization Overlay:** Toggleable proposed `+190'` Wave Attenuator extension, North/South commercial fishing float systems, and T-Head Catch-Storage & Ice Facility.
- **Engineering Inspector & 3D Measure Tool:** Click structures or West Float spaces (`1W–10W`) for dimensions, elevations, condition ratings, and engineering sources, or measure 3D/horizontal/vertical distances directly on the model.
- **Standard 3D Mesh:** Includes `MacMillan_Pier_3D_Model.obj` (US feet, `+Y` up in feet MLW, named object groups for Blender, QGIS 3D, SketchUp, or CAD).

## Authoritative Data Sources & Datums

- **Horizontal Frame:** Massachusetts State Plane Mainland US Survey Feet (`EPSG:2249`), straight shaft bearing `S 50°47'51" E` (`129.2025°`), `R = 1,200 ft` horizontal curve (`PC 1+98.18`, `PT 4+37.81`, `Δ = 11°26'30"`).
- **Vertical Datum:** Mean Low Water (`MLW = 0.0 ft`), with NOAA Station `8446121` & BCE tidal offsets (`MLLW -0.33'`, `NGVD29 +4.10'`, `NAVD88 +4.95'`, `MHW +9.30'`, `MHHW +9.75'`, `HTL +11.60'`, `100-Yr Storm Surge +18.95'`).
- **Engineering & GIS Sources:**
  - 2003 Fay, Spofford & Thorndike As-Built Plans (`TP-090`)
  - 2018 Bourne Consulting Engineering / GEI Stamped Marina & Wave Attenuator Drawings (`33925-01`)
  - 2025 Center for Coastal Studies (CCS) 50cm Harbor Bathymetry, Eelgrass & Sonar Surveys
  - 2026 Town West Side Float Space Marking Plan & GIS Layer (`1W–10W`)
  - 2016 BCE, 2022 GEI, and 2023–2026 Foth Inspection Reports, 16 MacMillan Wharf architectural/pile data, and Foth *MacMillan Pier Enhancement Program — Phase 1*

## Rebuilding Locally

`index.html` and `MacMillan_Pier_3D_Digital_Twin.html` are 100% self-contained bundles (Three.js r128 is vendored inline in `build/vendor/three.min.js`). To rebuild from source inside the Town workspace:

```bash
python3 build/build_digital_twin.py
```
