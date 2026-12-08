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
| `Dockerfile` / `relay/Dockerfile` | Lightweight `node:22-alpine` container image (auto-detected by Railway at repo root) |
| `.dockerignore` | Limits Docker/Railway build context to `relay/` and static pier GeoJSON registries |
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

Build from the **repository root** (`.dockerignore` shrinks build context to `relay/` and the two `infra_*.geojson` files):

```bash
docker build -t macmillan-pier-relay .
# Or equivalently using relay/Dockerfile:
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

## 5. Deploying to Railway

The repository includes a root [`Dockerfile`](../Dockerfile) and [`.dockerignore`](../.dockerignore) so **Railway** automatically detects and builds the relay service cleanly instead of trying to run the static Vite frontend build (which stays on GitHub Pages via `.github/workflows/deploy-pages.yml`).

> **Live Production Railway Instance:**
> - **Relay Base URL:** `https://macmillan-production.up.railway.app`
> - **Health Check:** `https://macmillan-production.up.railway.app/api/health`
> - **Digital Twin (Live SSE):** `https://ptownharbormaster.github.io/macmillan/?relay=https://macmillan-production.up.railway.app`
> - **QGIS Live Feeds:** `https://macmillan-production.up.railway.app/api/infra_points.geojson` and `.../api/infra_lines.geojson`

> **Why there is no `railway.json`:** Railway deprecated legacy Config as Code (`railway.json` / `railway.toml`) for new services (hard cutoff `2027-01-01`). New Railway services use the auto-detected root `Dockerfile` configured in the Railway Dashboard (Option A) or Railway Infrastructure as Code `.railway/railway.ts` (Option B).

### Option A — Railway Dashboard (Zero CLI)

1. In Railway, choose **New Project → Deploy from GitHub Repo** and select `ptownharbormaster/macmillan` (Railway auto-detects the root `Dockerfile`).
2. Under **Service → Settings → Build → Watch Paths**, set:
   - `relay/**`
   - `public/data/pier/infra_points.geojson`
   - `public/data/pier/infra_lines.geojson`
   - `Dockerfile`
   *(Prevents frontend/UI commits from redeploying the relay.)*
3. Under **Service → Settings → Deploy → Healthcheck Path**, set `/api/health`.
4. Under **Service → Volumes → Add Volume**, set mount path to `/app/relay/data` (matches `RELAY_DATA_FILE=/app/relay/data/state.json` so staff overrides, notes, and audit history persist across redeploys).
5. Under **Service → Variables**, generate and set strong random tokens (`openssl rand -hex 24`):
   - `INGEST_TOKEN` — used by `pilot/edge-bridge` and hardware webhooks
   - `STAFF_TOKEN` — entered by Harbormaster staff in the 3D Digital Twin to acknowledge alarms or save manual overrides
   - Optional: `NOTIFY_WEBHOOK_URL`, `READ_AUTH_TOKEN`
   *(Note: Railway injects `PORT` automatically and `relay/server.mjs` binds `0.0.0.0:$PORT`.)*
6. Under **Service → Settings → Networking → Generate Domain**, copy `https://<your-service>.up.railway.app`:
   - Connect from the Digital Twin (**Tools → Pier Infrastructure & Alerts → Live Telemetry Relay**) or open `?relay=https://<your-service>.up.railway.app`.
   - Load live QGIS feeds from `https://<your-service>.up.railway.app/api/infra_points.geojson` and `.../api/infra_lines.geojson`.

### Option B — Railway Infrastructure as Code (`.railway/railway.ts`)

If managing the Railway project via `railway` CLI (`npm install railway` + `railway config apply`), use:

```ts
import { defineRailway, preserve, project, service, volume } from "railway/iac";

export default defineRailway(() => {
  const relayData = volume("macmillan-relay-data", { sizeMB: 512 });
  const relay = service("macmillan-relay", {
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
      watchPatterns: [
        "relay/**",
        "public/data/pier/infra_points.geojson",
        "public/data/pier/infra_lines.geojson",
        "Dockerfile",
      ],
    },
    deploy: { healthcheckPath: "/api/health" },
    env: {
      INGEST_TOKEN: preserve(),
      STAFF_TOKEN: preserve(),
    },
    volumeMounts: { "/app/relay/data": relayData },
  });

  return project("macmillan-pier-relay", { resources: [relay, relayData] });
});
```

---

## 6. Deploying to Cloudflare Workers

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

## 7. HTTP & SSE API Reference (`curl` Examples)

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
