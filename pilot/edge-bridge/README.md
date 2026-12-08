# MacMillan Pier Edge Telemetry Bridge (`pilot/edge-bridge/`)

Zero-dependency **Node.js 22** outbound-only polling agent connecting physical MacMillan Pier hardware (dry-contact relay boxes, Modbus/BACnet gateways, or local PLC JSON exporters) to the MacMillan Digital Twin Telemetry Relay over HTTPS.

---

## 1. Architecture (Zero Inbound Firewall Ports)

```
+------------------------------------+        Outbound HTTPS POST /api/ingest
| Town Pier Telemetry VLAN (Isolated)|        (Authorization: Bearer <INGEST_TOKEN>)
|                                    |        ----------------------------------->  +----------------------+
|  [T-Head Substation Dry Contact]   |                                              | Cloud Telemetry Relay|
|     -> ControlByWeb / HTTP JSON    |---+                                          +----------------------+
|                                    |   |    +-----------------------------+                  |
|  [Ice Plant PLC / Temp Sensors]    |---+--->| Raspberry Pi / Linux Edge   |                  v
|     -> Local JSON / RS-485 Daemon  |   |    | bridge.mjs (Node.js 22)     |       +----------------------+
|                                    |   |    | - Normalizes readings       |       | Vibe S1 Board & QGIS |
|  [Headworks Sewer Pump Vault]      |---+    | - Evaluates faultRules      |       | Live 3D Twin Alerts  |
|     -> Float / Wet-Well HTTP JSON  |        | - Exponential backoff retry |       +----------------------+
+------------------------------------+        +-----------------------------+
```

- **Outbound-only:** No inbound ports, VPN tunnels, or port-forwarding rules are opened on Town IT firewalls.
- **Heartbeat watchdog:** When the edge bridge loses power, internet connectivity, or local sensor comms, heartbeats stop arriving and the Digital Twin automatically marks the asset `comm_lost` after `5` minutes (`300s`).
- **Zero third-party packages:** Uses only Node.js `>= 20` / `22` built-ins (`node:fs/promises`, `node:path`, `node:url`, native `fetch`).

---

## 2. Pilot Hardware & Raspberry Pi Setup

### Recommended Pilot Hardware
- **Edge Compute:** Raspberry Pi 4B / Pi 5 (or industrial DIN-rail Linux SBC) inside a NEMA 4X enclosure inside the Harbormaster Office or T-Head utility closet.
- **Power Protection:** Small 24V / PoE+ UPS hat or mini-UPS so a brief pier breaker trip still allows the bridge to transmit the `alarm` event before battery reserve runs down.
- **Field Interface Modules:**
  - **Dry-Contact Relays (recommended for Phase 4E pilot):** Industrial Ethernet I/O module (e.g., ControlByWeb X-410 / X-400 or Advantech WISE-4060) polling normally-closed/normally-open auxiliary contacts over local `http_json` (`GET http://192.168.50.x/state.json`).
  - **Local Serial/GPIO Adapter:** Small daemon or cron script reading USB RS-485 Modbus RTU or Pi GPIO dry contacts and atomically writing JSON to `/var/run/ptown-pilot/*.json` (`source: "file_json"`).

### Installation on Raspberry Pi OS / Debian / Ubuntu
```bash
# 1. Verify Node.js 22+ is installed
node -v

# 2. Copy repository or pilot/edge-bridge files to /opt/ptown-edge-bridge
sudo mkdir -p /opt/ptown-edge-bridge /etc/ptown-edge-bridge /var/run/ptown-pilot
sudo cp pilot/edge-bridge/bridge.mjs /opt/ptown-edge-bridge/
sudo cp pilot/edge-bridge/pilot_devices.example.json /etc/ptown-edge-bridge/pilot_devices.json

# 3. Create dedicated non-privileged service account
sudo useradd --system --no-create-home --shell /usr/sbin/nologin ptownbridge
sudo chown -R ptownbridge:ptownbridge /opt/ptown-edge-bridge /var/run/ptown-pilot
```

Create `/etc/ptown-edge-bridge/bridge.env` (`chmod 600`):
```bash
RELAY_URL=https://macmillan-relay.<your-subdomain>.workers.dev
INGEST_TOKEN=replace-with-write-only-ingest-token
PILOT_DEVICES_FILE=/etc/ptown-edge-bridge/pilot_devices.json
POLL_INTERVAL_MS=5000
```

---

## 3. `systemd` Service Unit

Save to `/etc/systemd/system/ptown-edge-bridge.service`:

```ini
[Unit]
Description=MacMillan Pier Edge Telemetry Bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ptownbridge
Group=ptownbridge
EnvironmentFile=/etc/ptown-edge-bridge/bridge.env
ExecStart=/usr/bin/node /opt/ptown-edge-bridge/bridge.mjs
Restart=always
RestartSec=5
StandardOutput=journal
StandardError=journal

# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadOnlyPaths=/opt/ptown-edge-bridge /etc/ptown-edge-bridge
ReadWritePaths=/var/run/ptown-pilot

[Install]
WantedBy=multi-user.target
```

Enable and monitor:
```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ptown-edge-bridge
sudo journalctl -u ptown-edge-bridge -f
```

---

## 4. Device Configuration Schema (`pilot_devices.example.json`)

Each entry in `devices[]` maps directly to `public/data/pier/infra_points.geojson` (`asset_id` and `sensor_id`):

| `asset_id` | `sensor_id` | Default Pilot Source | Key Fault Rules |
| --- | --- | --- | --- |
| `elec-panel-thead` | `scada:panel-thead-01` | `http_json` | `breaker_tripped`, `phase_fault`, `voltage_v < 440`, `load_a > 180` |
| `ice-machine-thead` | `scada:ice-plant-01` | `file_json` | `high_head_pressure`, `compressor_fault`, `bin_temp_f > 32`, `bin_level_pct < 25` |
| `sewer-vault-headworks` | `scada:sewer-headworks-01` | `http_json` | `high_water_float`, `wet_well_ft >= 5.5` (`alarm`), `>= 4.2` (`warning`) |
| `elec-switchgear-approach` | `scada:swgr-approach-01` | `simulated` | `breaker_tripped` (live simulation heartbeat) |

Supported `faultRules` operators: `truthy`, `falsy`, `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `includes`, `regex`.

---

## 5. Testing & Verification

### Syntax Check
```bash
node --check pilot/edge-bridge/bridge.mjs
```

### Local Dry-Run (No Relay Required)
```bash
node pilot/edge-bridge/bridge.mjs --once --dry-run
```
*(When run against `pilot_devices.example.json` off-pier, `elec-switchgear-approach` (`simulated`) succeeds while the 3 unattached `http_json`/`file_json` hardware endpoints log clean timeout/`ENOENT` warnings without crashing.)*

### Single Poll Against Live or Local Relay
```bash
RELAY_URL=http://127.0.0.1:8787 \
INGEST_TOKEN=dev-ingest-token \
PILOT_DEVICES_FILE=pilot/edge-bridge/pilot_devices.example.json \
node pilot/edge-bridge/bridge.mjs --once
```

### Simulated Fault Test via `file_json`
Create a temporary `file_json` device config pointing to `/tmp/test_ice.json` and toggle `high_head_pressure` between `true` and `false`:
```bash
echo '{"bin_temp_f": 39, "bin_level_pct": 22, "compressor_state": "FAULT", "high_head_pressure": true}' > /tmp/test_ice.json
```
Within one poll interval (`<= 5s`), the T-Head Commercial Ice Plant transitions to **ALARM** on the Vibe S1 Board; resetting `"high_head_pressure": false` restores **GOOD**.
