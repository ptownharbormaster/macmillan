# MacMillan Pier Email-to-Alarm Parser (`pilot/email-parser/`)

Zero-wiring **Email-to-Alarm** telemetry ingestion for MacMillan Pier systems that already send cloud/SCADA notification emails (Mission Communications, High Tide Technologies, Eaton power monitors, commercial ice plant controllers, or custom relay emails).

---

## 1. Architecture (Zero Pier Wiring)

```
+----------------------------+       SMTP Email        +------------------------------+
| Vendor Cloud / RTU Alerts  |  -------------------->  | Cloudflare Email Routing     |
| - Mission Communications   |  pier-alarms@<domain>   | cloudflare-email-worker.mjs  |
| - High Tide Technologies   |                         |   -> parseAlarmEmail(...)    |
| - Eaton / Panel Alerts     |                         +------------------------------+
| - Ice Plant Controller     |                                        |
+----------------------------+                         HTTPS POST /api/ingest
                                                       (Bearer INGEST_TOKEN)
                                                                      v
                                                       +------------------------------+
                                                       | Telemetry Relay -> 3D Twin   |
                                                       | Vibe S1 Board & QGIS Refresh |
                                                       +------------------------------+
```

---

## 2. Supported Built-In Rules (`parser.mjs`)

1. **Structured Tag Rule (Highest Priority — Testing & Custom Relays)**
   Any subject or body line containing:
   ```text
   [ASSET:<asset_id>] STATUS=<good|warning|alarm|not_working>
   ```
   Optional inline fields: `SENSOR=<sensor_id>` and `MSG="Custom alert text"`.
   - Example: `[ASSET:water-valve-approach] STATUS=not_working MSG="Main shutoff closed for leak isolation"`
   - Automatically maps `sensor_id` from the authoritative GeoJSON registry (`public/data/pier/infra_points.geojson` and `infra_lines.geojson`).

2. **Sewer Headworks Pump Vault (`sewer-vault-headworks` / `scada:sewer-headworks-01`)**
   - Matches Mission Communications / High Tide wet-well high-water float switches, lag pump alarms, sewer vault pump faults (`alarm`), seal moisture alerts (`warning`), and recovery/clear notices (`good`).

3. **T-Head Commercial Ice Plant (`ice-machine-thead` / `scada:ice-plant-01`)**
   - Matches high condenser head pressure, compressor fault, bin fault, over-temp (`alarm`), low bin / caution notices (`warning`), and normal/cleared alerts (`good`).

4. **T-Head Electrical Substation (`elec-panel-thead` / `scada:panel-thead-01`)**
   - Matches T-Head panel/substation breaker trips, phase faults, ground faults, under-voltage (`alarm`), high load (`warning`), and breaker closed / power restored (`good`).

Unmatched emails (e.g., general correspondence or newsletters) return `null` and do not trigger relay updates.

---

## 3. Cloudflare Email Routing Setup

1. **Create Worker (`wrangler.toml`):**
   ```toml
   name = "ptown-pier-email-alarm"
   main = "cloudflare-email-worker.mjs"
   compatibility_date = "2026-01-01"
   ```
2. **Deploy Secrets (write-only token):**
   ```bash
   npx wrangler secret put RELAY_URL
   # Enter: https://macmillan-relay.<your-subdomain>.workers.dev

   npx wrangler secret put INGEST_TOKEN
   # Enter: <your-write-only-ingest-token>
   ```
   *(Optional)* Set `FORWARD_UNMATCHED_TO` or `FORWARD_ALL_TO` to a verified Harbormaster/DPW inbox in the Cloudflare dashboard so staff still receive copies in Gmail/Outlook.
3. **Bind Email Routing Address:**
   In Cloudflare Dashboard -> **Email -> Email Routing -> Routing Rules**, create a dedicated address such as `pier-alarms@alerts.provincetown-harbor.org` and set **Action = Send to a Worker -> `ptown-pier-email-alarm`**.

---

## 4. Vendor Alert Configuration Templates

- **Mission Communications / High Tide Technologies:** Add `pier-alarms@alerts.provincetown-harbor.org` as an Alarm & Return-to-Normal recipient on the **MacMillan Pier Headworks** RTU (`Wet Well High Level`, `Pump Fault`, `Power Fail`, `Return to Normal`).
- **Eaton / Electrical Substation Monitor:** Configure alarm/recovery email recipients with `[T-Head Substation]` in the site name, or use the structured subject tag `[ASSET:elec-panel-thead] STATUS=alarm`.
- **Ice Plant Controller / Thermostat Gateway:** Configure condenser high-pressure and bin temperature alert emails to include `T-Head Ice Plant`, or `[ASSET:ice-machine-thead] STATUS=alarm` / `STATUS=warning` / `STATUS=good`.

---

## 5. Local Verification (Node.js 22)

```bash
# Syntax check both modules
node --check pilot/email-parser/parser.mjs
node --check pilot/email-parser/cloudflare-email-worker.mjs

# Quick parse smoke check
node --input-type=module -e '
import { parseAlarmEmail } from "./pilot/email-parser/parser.mjs";
console.log(parseAlarmEmail({
  from: "alerts@missioncomm.com",
  subject: "ALARM: MacMillan Headworks Wet Well High-Water Float Switch Active (6.8 ft)",
  text: "Wet Well: 6.8 ft. Lag pump alarm active."
}));
console.log(parseAlarmEmail({
  from: "harbormaster@provincetown-ma.gov",
  subject: "[ASSET:water-valve-approach] STATUS=not_working MSG=\"Valve closed for repair\"",
  text: ""
}));
'
```
