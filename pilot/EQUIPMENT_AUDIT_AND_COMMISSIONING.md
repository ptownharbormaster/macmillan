# MacMillan Pier Phase 4E — Equipment Audit & Pilot Commissioning Guide

**Audience:** Town of Provincetown Harbormaster Staff, Department of Public Works (DPW), Municipal Electrician, and Town IT  
**Scope:** Physical telemetry onboarding for MacMillan Pier critical infrastructure into the **MacMillan Pier 3D Digital Twin** (Vibe S1 Board & Desktop), **Telemetry Relay**, and **QGIS 3.x**

---

## 1. Physical Field Audit Checklist

Complete this walkdown on the pier with a licensed electrician and DPW utility technician before ordering or mounting telemetry hardware. Record findings directly against each asset's `asset_id` and `sensor_id` in [`public/data/pier/infra_points.geojson`](../public/data/pier/infra_points.geojson).

### A. `elec-panel-thead` — T-Head Electrical Substation (`scada:panel-thead-01`)
- **Location & Elevation:** T-Head berthing pier deck (`TP-090 Sheet E-4`), `+16.75' MLW` (`+11.80' NAVD88`), fed via `elec-panel-south-pier` and `elec-switchgear-approach`. Downstream loads: `ice-machine-thead`, `crane-thead-east`, `elec-feeder-thead-ice`.
- [ ] Inspect NEMA 3R/4X enclosure gaskets, latch corrosion, and salt-spray seals; confirm space for DIN-rail auxiliary relay or Ethernet I/O module (`4" × 6"` footprint) or adjacent junction box.
- [ ] Verify presence of spare **breaker auxiliary contact (1 NO / 1 NC dry contact)** on main breaker or feeder shunt-trip / phase-loss monitor relay.
- [ ] Verify availability of `120 VAC` convenience/control tap (or `24 VDC` control transformer) to power an isolated dry-contact/Modbus bridge + mini-UPS.
- [ ] Confirm safe Cat6/PoE path or strong cellular/Town Wi-Fi signal inside/adjacent to enclosure; do **not** drill into load-side busbars or void UL panel listing.
- [ ] Record normal operating baseline (`480 V` 3-phase, nominal amperage, breaker labeling) and photograph wiring nameplate.

### B. `ice-machine-thead` — T-Head Commercial Ice Plant (`scada:ice-plant-01`)
- **Location & Elevation:** T-Head east deck (`MacMillan T-Head Ice/Tool Facility`), `+16.80' MLW` (`+11.85' NAVD88`), powered by `elec-panel-thead`.
- [ ] Identify refrigeration controller / PLC make and model (e.g., Vogt / North Star / Vilter / Danfoss / Carel) and inspect existing alarm beacon or dialer terminals.
- [ ] Check for **dry alarm output terminals** (High Condenser Head Pressure, Compressor Overload/Fault, Bin Full/Empty switch) or existing RS-485 **Modbus RTU / BACnet** port on controller.
- [ ] Inspect existing bin temperature probe (`°F`) and bin level sensor; confirm whether controller already sends vendor email/SMS alerts that can be routed with **zero pier wiring** via [`pilot/email-parser/`](./email-parser/README.md).
- [ ] Verify indoor/shed mounting location above surge splash zone for Raspberry Pi / RS-485 adapter or dry-contact Ethernet module.

### C. `sewer-vault-headworks` — MacMillan Pier Headworks Pump Vault (`scada:sewer-headworks-01`, Town X-Ray `ps_pier`)
- **Location & Elevation:** Shoreside buried vacuum/grinder headworks vault (`Town Vacuum Sewer Headworks Vault`), buried `7.5 ft` below grade at Town XZ `(-260, 215)`, receiving `sewer-force-main-pier` from `sewer-pump-harbormaster`.
- [ ] Confirm existing telemetry vendor on the headworks control panel (e.g., **Mission Communications**, **High Tide Technologies**, or Town SCADA RTU).
- [ ] Check whether vendor portal already supports **Alarm & Return-to-Normal Email Notifications** — if yes, onboard immediately via `pier-alarms@` Cloudflare Email Routing with zero vault modifications.
- [ ] Verify physical **wet-well high-water float switch**, lag-pump alarm contact, seal-failure indicator, and `4–20 mA` level transducer readouts inside the above-grade pedestal panel (avoid confined-space entry into wet well).
- [ ] Verify backhaul link (cellular antenna elevation / Town fiber / PoE drop) and backup battery health so power/pump outages report before vault backup.

### D. Secondary Pilot Check — `elec-switchgear-approach` (`scada:swgr-approach-01`)
- **Location:** Approach Bumpout deck (`STA 5+80`, `+16.50' MLW` / `+11.55' NAVD88`), root electrical source for the entire pier.
- [ ] Inspect main switchgear relay/Eaton meter module for dry-contact auxiliary alarm or vendor email alerting; validate that tripping `elec-switchgear-approach` triggers downstream **Cascade** indicators across `elec-panel-harbormaster`, `elec-panel-south-pier`, `elec-panel-thead`, `ice-machine-thead`, and both marina pedestals.

---

## 2. Telemetry Interface Selection Decision Matrix

| Criteria | Dry-Contact Relay + HTTP JSON (`bridge.mjs`) | Modbus TCP / RTU or BACnet Gateway | Vendor Email-to-Alarm (`parser.mjs`) |
| --- | --- | --- | --- |
| **Pier Wiring Effort** | Low (2-wire dry contact to ControlByWeb / Pi GPIO) | Medium (RS-485 twisted pair / protocol mapping) | **Zero pier wiring** (cloud email rule only) |
| **Typical Retrofit Cost** | \$150 – \$450 / asset | \$400 – \$1,200 / asset | **\$0** (uses existing vendor RTU) |
| **Time to Deploy** | 1 – 2 hours | Half-day + register validation | **15 minutes** |
| **Data Richness** | Binary (`good` / `alarm`) + heartbeat | Rich analog (`Voltage`, `Load`, `Temp`, `Wet Well ft`) | Event-based (`alarm` / `warning` / `good` + parsed text metrics) |
| **Failure / Outage Detection** | **Continuous 30s heartbeat** -> triggers `comm_lost` in 5m if power/link fails | **Continuous 30s heartbeat** -> triggers `comm_lost` in 5m | Event-driven only (requires periodic test email or paired heartbeat for `comm_lost`) |
| **Recommended Pilot Fit** | **`elec-panel-thead`**, **`elec-switchgear-approach`** (auxiliary breaker contact) | **`ice-machine-thead`** (if refrigeration PLC exposes Modbus RTU) | **`sewer-vault-headworks` (`ps_pier`)** & vendor-monitored panels |

---

## 3. Town IT & Network Security Checklist

### A. Outbound-Only Edge Topology
- [ ] Place pier Ethernet I/O modules and Raspberry Pi edge bridge (`pilot/edge-bridge/bridge.mjs`) on an **isolated Pier Telemetry VLAN** with **no inbound ports opened** on Town firewalls (`0` port forwards, `0` inbound SSH/HTTP from internet).
- [ ] Permit outbound `TCP 443` (HTTPS) strictly from the edge bridge host to the Telemetry Relay hostname (`RELAY_URL`) and NTP time sync (`UDP 123`) for accurate ISO timestamps.
- [ ] Run `bridge.mjs` under a non-privileged systemd user (`ptownbridge`) with read-only code paths and `chmod 600` environment secrets (`/etc/ptown-edge-bridge/bridge.env`).

### B. Read / Write Token Separation
- [ ] **Write-Only `INGEST_TOKEN`:** Issued exclusively to trusted telemetry writers (`bridge.mjs` on the pier Pi and `cloudflare-email-worker.mjs` on Cloudflare). Never embed `INGEST_TOKEN` in client-side browser JavaScript, Vite env vars, or QGIS `.qml` files.
- [ ] **Read-Only Access (`READ_TOKEN` / Public State Feed):** Vibe S1 Board (`?mode=board`), Harbormaster desktops, and QGIS live refresh consume read-only endpoints (`GET /api/status`, `GET /api/stream`, `GET /api/infra_points.geojson`, `GET /api/infra_lines.geojson`) with zero ability to inject fake sensor telemetry.
- [ ] **Manual Operator Overrides (`STAFF_TOKEN`):** Field overrides and alarm acknowledgements (`PATCH /api/assets/:id`) require staff authorization and are logged separately with `actor: "Operator"` / `"Harbormaster"` and persisted/audited with timestamps.

### C. QR Code Field Workflow (`pilot/qr/generate_qr_sheet.py`)
- [ ] Generate verified QR labels using:
  ```bash
  python3 pilot/qr/generate_qr_sheet.py --verify --out pilot/qr/pier_qr_stickers.html
  ```
- [ ] Print on UV- and salt-spray-resistant polyester/vinyl adhesive stock (or laminate inside clear outdoor sleeves) and affix inside/adjacent to each cabinet door, valve hatch, and pump pedestal.
- [ ] **Field Scan Workflow:** Scanning a sticker with any phone camera opens `https://ptownharbormaster.github.io/macmillan/?asset=<asset_id>`, automatically turning on the Pier Infrastructure layer, zooming to the exact 3D asset, and opening its **Inspector** card to view live telemetry, surge freeboard, upstream/downstream dependencies, acknowledge alarms, or save a manual condition note.

---

## 4. Five-Step Pilot Commissioning Acceptance Test

Run these five acceptance tests end-to-end with the Harbormaster, DPW technician, and Town Electrician present before signing off Phase 4E:

| Step | Test Action | Pass Criteria |
| --- | --- | --- |
| **1. Live Alarm < 10s on Vibe S1 Board** | Open `https://ptownharbormaster.github.io/macmillan/?mode=board` on the 55″ Vibe S1 Board. Trigger a real dry-contact test trip on `elec-panel-thead` (or set `high_head_pressure: true` in `ice-machine-thead` / send test `[ASSET:elec-panel-thead] STATUS=alarm`). | Within **< 10 seconds**, the Alerts HUD auto-expands showing `1 ALARM`, the pulsing red 3D beacon column & floating badge appear over `T-Head Electrical Substation`, and downstream `ice-machine-thead` / `crane-thead-east` display the **Upstream Outage Cascade** banner. |
| **2. Fault Clear -> `good`** | Restore the dry contact / breaker auxiliary state to normal (or send recovery email / reset JSON flag). | Within one poll cycle (**<= 10 seconds**), `elec-panel-thead` automatically transitions back to `GOOD` (`Nominal operation`), the red beacon clears, and the Alerts HUD returns to `Pier Systems: All Normal`. |
| **3. Unplugged Gateway -> `comm_lost`** | Unplug Ethernet or power from the Raspberry Pi edge bridge (or silence a monitored sensor feed for `> 5 minutes`). | After the `5-minute` (`300s`) heartbeat watchdog expires, monitored auto-telemetry assets transition to **`COMM LOST`** (orange pulsing beacon + `Heartbeat: >5m STALE`), alerting staff to a pier power or comms outage. Reconnecting restores `GOOD` on next heartbeat. |
| **4. Email-to-Alarm Pipeline** | Send a formatted vendor test email (e.g., `[ASSET:sewer-vault-headworks] STATUS=alarm MSG="Commissioning high wet-well drill"` or a Mission Communications wet-well email) to the Cloudflare Email Routing address. | Cloudflare Worker parses the event via `parser.mjs`, `POST`s to `/api/ingest`, and `sewer-vault-headworks` displays `ALARM` in the 3D Digital Twin (and elevates the subsurface trace disc in X-Ray / normal view). Follow with `STATUS=good` to verify recovery. |
| **5. QGIS Live Refresh Match** | Load `/api/infra_points.geojson` and `/api/infra_lines.geojson` (or local `public/data/pier/infra_*.geojson`) in **QGIS 3.x** (styled with `gis/qgis/infra_points_live_status.qml` / `infra_points.qml`), refresh live status/attributes from the relay feed, and run `python3 scripts/verify_infra.py`. | Asset IDs, `sensor_id`s, operational statuses, and coordinates match 1:1 between QGIS, the Relay API, and the MacMillan Pier 3D Digital Twin (`verify_infra.py` exits `0`). |
