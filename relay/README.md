# MacMillan Pier Infrastructure Telemetry Relay (Phase 4D)

Zero-dependency telemetry relay, SSE live event broadcaster, heartbeat watchdog, webhook notifier, and live GeoJSON feed server for **MacMillan Pier** (`22` infrastructure assets across `public/data/pier/infra_points.geojson` and `public/data/pier/infra_lines.geojson`).

Built strictly with **Web-Standard APIs** (`Request`, `Response`, `ReadableStream`, `TextEncoder`, `fetch`) and **Node.js 22 built-ins**, allowing the identical engine (`relay/core.mjs`) to run on a local Harbormaster LAN server, in Docker, or at the edge on **Cloudflare Workers**.

---

## 1. Architecture & Files

| File | Purpose |
| --- | --- |
| `relay/core.mjs` | Protocol-agnostic engine (`createRelayEngine`), watchdog (`evaluateWatchdog`), SSE stream, auth checks, debounced webhook alerts, and live GeoJSON feed enrichment |
| `relay/store.mjs` | Storage backends: `MemoryRelayStore`, `JsonFileRelayStore` (atomic temp-file + `rename`), and `CloudflareKvRelayStore` |
| `relay/server.mjs` | Standalone Node.js 22 HTTP + SSE bridge (`startRelayServer`) with periodic watchdog timer |
| `relay/cloudflare/worker.mjs` | Cloudflare Worker entrypoint (`fetch` + `scheduled` cron watchdog) backed by KV |
| `relay/cloudflare/wrangler.toml` | Cloudflare Wrangler configuration (`INFRA_KV`, 5-minute cron trigger, vars) |
| `relay/Dockerfile` | Lightweight `node:22-alpine` container image |
| `relay/.env.example` | Environment variable template |

---

## 2. Security Model

- **`GET /api/health`**: Always public (returns service metadata, `assetCount`, and boolean flags indicating whether auth tokens are configured — never exposes token values).
- **`GET /api/status`, `/api/stream`, `/api/infra_points.geojson`, `/api/infra_lines.geojson`**: Public read-only by default; if `READ_AUTH_TOKEN` is set, requires `Authorization: Bearer <token>` or `?token=<token>`.
- **`POST /api/ingest`**: Requires `INGEST_TOKEN` (`X-Ingest-Token` or `Authorization: Bearer`). Returns `503` if `INGEST_TOKEN` is unconfigured and `401` on mismatch. `STAFF_TOKEN` is **never** accepted on `/api/ingest`.
- **`PATCH /api/assets/:asset_id`**: Requires `STAFF_TOKEN` (`X-Staff-Token` or `Authorization: Bearer`). Returns `503` if `STAFF_TOKEN` is unconfigured and `401` on mismatch. `INGEST_TOKEN` is **never** accepted on `/api/assets/:asset_id`.

---

## 3. Running Locally (Node.js 22 LAN Bridge)

1. Copy the sample environment file and set strong random tokens:

```bash
cp relay/.env.example relay/.env
```

2. Start the relay with Node.js 22 native `--env-file`:

```bash
node --env-file=relay/.env relay/server.mjs
```

Or run inline with environment variables:

```bash
INGEST_TOKEN="my-ingest-secret" STAFF_TOKEN="my-staff-secret" node relay/server.mjs
```

State is persisted atomically to `relay/data/state.json` (ignored by Git via `.gitignore`).

---

## 4. Running with Docker

Build from the **repository root** so `public/data/pier/` and `relay/` are both included in the build context:

```bash
docker build -f relay/Dockerfile -t macmillan-pier-relay .
```

Run with persistent state volume and tokens:

```bash
docker run -d \
  --name macmillan-relay \
  -p 8787:8787 \
  -e INGEST_TOKEN="my-ingest-secret" \
  -e STAFF_TOKEN="my-staff-secret" \
  -e NOTIFY_WEBHOOK_URL="https://hooks.slack.com/services/..." \
  -v "$(pwd)/relay/data:/app/relay/data" \
  macmillan-pier-relay
```

---

## 5. Deploying to Cloudflare Workers

1. Create the KV namespace from `relay/cloudflare/`:

```bash
cd relay/cloudflare
npx wrangler kv namespace create INFRA_KV
```

2. Uncomment `[[kv_namespaces]]` in `relay/cloudflare/wrangler.toml` and insert the generated `id`.
3. Configure secrets:

```bash
npx wrangler secret put INGEST_TOKEN
npx wrangler secret put STAFF_TOKEN
# Optional:
npx wrangler secret put NOTIFY_WEBHOOK_URL
npx wrangler secret put READ_AUTH_TOKEN
```

4. Deploy the Worker (includes `*/5 * * * *` cron watchdog trigger):

```bash
npx wrangler deploy
```

> **Note:** `worker.mjs` fetches `infra_points.geojson` and `infra_lines.geojson` from `REGISTRY_BASE_URL` (defaulting to GitHub Pages `https://ptownharbormaster.github.io/macmillan/data/pier`) and caches them in isolate memory + KV.

---

## 6. HTTP & SSE API Reference (`curl` Examples)

### Health & Status

```bash
curl -s http://localhost:8787/api/health | jq .
curl -s http://localhost:8787/api/status | jq .summary
```

### Live GeoJSON Feeds (for QGIS & GIS clients)

```bash
curl -s http://localhost:8787/api/infra_points.geojson | jq '.features[0].properties'
curl -s http://localhost:8787/api/infra_lines.geojson | jq '.features[0].properties'
```

### Live SSE Stream

```bash
curl -N http://localhost:8787/api/stream
```

Emits an initial `event: snapshot` followed by real-time `event: update` messages and `: keepalive` comments every 25 seconds.

### Ingest Hardware / SCADA Telemetry (`POST /api/ingest`)

Single sensor update (resolved by `asset_id` or `sensor_id`):

```bash
curl -X POST http://localhost:8787/api/ingest \
  -H "Content-Type: application/json" \
  -H "X-Ingest-Token: $INGEST_TOKEN" \
  -d '{
    "sensor_id": "scada:panel-thead-01",
    "status": "alarm",
    "message": "Main Breaker Tripped — Phase B Ground Fault",
    "metrics": { "Voltage": "0 V", "Load": "0 A", "Breaker": "TRIPPED" }
  }'
```

Batch update:

```bash
curl -X POST http://localhost:8787/api/ingest \
  -H "Content-Type: application/json" \
  -H "X-Ingest-Token: $INGEST_TOKEN" \
  -d '{
    "events": [
      { "asset_id": "elec-switchgear-approach", "status": "good", "metrics": { "Load": "148 A" } },
      { "sensor_id": "scada:ice-plant-01", "status": "warning", "message": "Bin level low", "metrics": { "Bin": "18%" } }
    ]
  }'
```

### Staff Override & Alarm Acknowledgement (`PATCH /api/assets/:asset_id`)

Acknowledge an alarm:

```bash
curl -X PATCH http://localhost:8787/api/assets/elec-panel-thead \
  -H "Content-Type: application/json" \
  -H "X-Staff-Token: $STAFF_TOKEN" \
  -d '{ "acknowledged": true, "acknowledgedBy": "Harbormaster" }'
```

Set a manual override + field note (blocks automated telemetry from overwriting status until `clearOverride: true`):

```bash
curl -X PATCH http://localhost:8787/api/assets/water-valve-approach \
  -H "Content-Type: application/json" \
  -H "X-Staff-Token: $STAFF_TOKEN" \
  -d '{
    "status": "not_working",
    "manualOverride": true,
    "manualNote": "Gate valve closed for pier lateral repair",
    "actor": "Pier Ops"
  }'
```
