import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRelayEngine } from "../relay/core.mjs";
import { startRelayServer } from "../relay/server.mjs";
import { JsonFileRelayStore, MemoryRelayStore } from "../relay/store.mjs";
import { createEdgeBridge, normalizeDeviceReading } from "../pilot/edge-bridge/bridge.mjs";
import { ingestParsedEmail, parseAlarmEmail } from "../pilot/email-parser/parser.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

async function loadStaticRegistry() {
  const [ptsRaw, linesRaw] = await Promise.all([
    readFile(path.join(REPO_ROOT, "public/data/pier/infra_points.geojson"), "utf8"),
    readFile(path.join(REPO_ROOT, "public/data/pier/infra_lines.geojson"), "utf8"),
  ]);
  return {
    pointsGeoJson: JSON.parse(ptsRaw),
    linesGeoJson: JSON.parse(linesRaw),
  };
}

function assertPrimitive(val, fieldName) {
  const ok =
    val === null ||
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean";
  assert(ok, `Expected flat primitive for ${fieldName}, got ${typeof val}`);
}

const { pointsGeoJson, linesGeoJson } = await loadStaticRegistry();
const tmpDir = await mkdtemp(path.join(os.tmpdir(), "macmillan-relay-verify-"));

try {
  console.log("=== 1. Auth Policy (Public Read-Only, Token Write Isolation, Optional Read Token) ===");
  {
    const unconfiguredEngine = createRelayEngine({
      pointsGeoJson,
      linesGeoJson,
      store: new MemoryRelayStore(),
    });
    const r503a = await unconfiguredEngine.handleRequest(
      new Request("http://localhost/api/ingest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ asset_id: "elec-panel-thead", status: "alarm" }),
      })
    );
    assert.equal(r503a.status, 503);

    const r503b = await unconfiguredEngine.handleRequest(
      new Request("http://localhost/api/assets/elec-panel-thead", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: "warning" }),
      })
    );
    assert.equal(r503b.status, 503);
    unconfiguredEngine.dispose();
  }

  const webhookCalls = [];
  let virtualNow = Date.parse("2026-12-08T01:00:00Z");
  const INGEST_TOKEN = "ingest-secret-token";
  const STAFF_TOKEN = "staff-secret-token";

  const srv = await startRelayServer({
    host: "127.0.0.1",
    port: 0,
    pointsGeoJson,
    linesGeoJson,
    store: new MemoryRelayStore(),
    ingestToken: INGEST_TOKEN,
    staffToken: STAFF_TOKEN,
    heartbeatTimeoutSec: 300,
    watchdogIntervalSec: 0,
    notifyWebhookUrl: "https://hooks.example.test/pier-alerts",
    notifyDebounceSec: 60,
    nowFn: () => virtualNow,
    onLog: () => {},
  });

  const baseUrl = `http://127.0.0.1:${srv.port}`;

  try {
    // Public GETs work without tokens
    for (const route of [
      "/api/health",
      "/api/status",
      "/api/infra_points.geojson",
      "/api/infra_lines.geojson",
    ]) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `Expected public GET ${route} -> 200, got ${res.status}`);
    }

    // Write endpoints reject missing or wrong-role tokens
    const ingestNoTok = await fetch(`${baseUrl}/api/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ asset_id: "elec-panel-thead", status: "alarm" }),
    });
    assert.equal(ingestNoTok.status, 401);

    const ingestWrongRole = await fetch(`${baseUrl}/api/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${STAFF_TOKEN}`,
      },
      body: JSON.stringify({ asset_id: "elec-panel-thead", status: "alarm" }),
    });
    assert.equal(ingestWrongRole.status, 401);

    const patchNoTok = await fetch(`${baseUrl}/api/assets/elec-panel-thead`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "warning" }),
    });
    assert.equal(patchNoTok.status, 401);

    const patchWrongRole = await fetch(`${baseUrl}/api/assets/elec-panel-thead`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${INGEST_TOKEN}`,
      },
      body: JSON.stringify({ status: "warning" }),
    });
    assert.equal(patchWrongRole.status, 401);
    console.log("  PASS: Public read endpoints open, write endpoints strictly role-isolated (401/503).");

    console.log("=== 2. Real-Time SSE Stream (< 1s) & Live QGIS GeoJSON Flat-Primitive Merge ===");
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/stream`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    assert(sseRes.headers.get("content-type")?.includes("text/event-stream"));

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = "";
    const events = [];

    async function waitForSseEvent(eventName, timeoutMs = 1500) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const idx = events.findIndex((e) => e.event === eventName);
        if (idx >= 0) {
          return events.splice(idx, 1)[0];
        }
        const remaining = Math.max(50, deadline - Date.now());
        const chunk = await Promise.race([
          reader.read(),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`SSE timeout for ${eventName}`)), remaining)),
        ]);
        if (chunk.done) break;
        sseBuf += decoder.decode(chunk.value, { stream: true });
        let sepIdx;
        while ((sepIdx = sseBuf.indexOf("\n\n")) !== -1) {
          const block = sseBuf.slice(0, sepIdx);
          sseBuf = sseBuf.slice(sepIdx + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          let evName = "message";
          const dataLines = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event:")) evName = line.slice(6).trim();
            else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            events.push({ event: evName, data: JSON.parse(dataLines.join("\n")) });
          }
        }
      }
      throw new Error(`Did not receive SSE event ${eventName}`);
    }

    const snapshotEv = await waitForSseEvent("snapshot");
    assert.equal(snapshotEv.data.summary.total, 22);

    const t0 = Date.now();
    const ingestRes = await fetch(`${baseUrl}/api/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${INGEST_TOKEN}`,
      },
      body: JSON.stringify({
        sensor_id: "scada:panel-thead-01",
        status: "alarm",
        metrics: { Voltage: "0 V", Load: "0 A", Breaker: "TRIPPED" },
        message: "Relay test ground fault trip",
      }),
    });
    assert.equal(ingestRes.status, 200);
    const updateEv = await waitForSseEvent("update");
    const sseLatencyMs = Date.now() - t0;
    assert(sseLatencyMs < 1000, `SSE push took ${sseLatencyMs}ms`);
    assert.equal(updateEv.data.updates[0].assetId, "elec-panel-thead");
    assert.equal(updateEv.data.updates[0].status, "alarm");

    // Staff PATCH ack + manual note
    const patchRes = await fetch(`${baseUrl}/api/assets/elec-panel-thead`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${STAFF_TOKEN}`,
      },
      body: JSON.stringify({
        acknowledged: true,
        acknowledgedBy: "Harbormaster",
        manualOverride: true,
        manualNote: "Electrician en route",
      }),
    });
    assert.equal(patchRes.status, 200);
    await waitForSseEvent("update");

    // Live QGIS GeoJSON feed checks
    const ptsGeo = await fetch(`${baseUrl}/api/infra_points.geojson`).then((r) => r.json());
    const linesGeo = await fetch(`${baseUrl}/api/infra_lines.geojson`).then((r) => r.json());
    assert.equal(ptsGeo.type, "FeatureCollection");
    assert.equal(ptsGeo.features.length, 17);
    assert.equal(linesGeo.type, "FeatureCollection");
    assert.equal(linesGeo.features.length, 5);

    const theadFeat = ptsGeo.features.find((f) => f.properties.asset_id === "elec-panel-thead");
    assert(theadFeat);
    assert.equal(theadFeat.properties.live_status, "alarm");
    assert.equal(theadFeat.properties.live_acknowledged, true);
    assert.equal(theadFeat.properties.live_acknowledged_by, "Harbormaster");
    assert.equal(theadFeat.properties.live_manual_override, true);
    assert.equal(theadFeat.properties.live_manual_note, "Electrician en route");
    for (const feat of [...ptsGeo.features, ...linesGeo.features]) {
      for (const [k, v] of Object.entries(feat.properties)) {
        if (k.startsWith("live_")) assertPrimitive(v, `${feat.properties.asset_id}.${k}`);
      }
    }
    sseAbort.abort();
    await reader.cancel().catch(() => {});
    console.log(`  PASS: SSE update latency ${sseLatencyMs}ms (< 1000ms) & QGIS GeoJSON live properties verified.`);
  } finally {
    await srv.close();
  }

  console.log("=== 3. Optional READ_AUTH_TOKEN Check ===");
  {
    const privEngine = createRelayEngine({
      pointsGeoJson,
      linesGeoJson,
      store: new MemoryRelayStore(),
      ingestToken: INGEST_TOKEN,
      staffToken: STAFF_TOKEN,
      readToken: "town-read-secret",
    });
    const denyRes = await privEngine.handleRequest(new Request("http://localhost/api/status"));
    assert.equal(denyRes.status, 401);
    const okQuery = await privEngine.handleRequest(
      new Request("http://localhost/api/infra_points.geojson?token=town-read-secret")
    );
    assert.equal(okQuery.status, 200);
    privEngine.dispose();
    console.log("  PASS: Optional READ_AUTH_TOKEN enforces 401 without token and 200 with ?token=.");
  }

  console.log("=== 4. Durable Restart Persistence, Watchdog (comm_lost), & Webhook Debounce ===");
  {
    const persistPath = path.join(tmpDir, "relay_state.json");
    let nowClock = Date.parse("2026-12-08T02:00:00Z");

    const engine1 = createRelayEngine({
      pointsGeoJson,
      linesGeoJson,
      store: new JsonFileRelayStore(persistPath),
      ingestToken: INGEST_TOKEN,
      staffToken: STAFF_TOKEN,
      heartbeatTimeoutSec: 300,
      notifyWebhookUrl: "https://hooks.example.test/notify",
      notifyDebounceSec: 60,
      nowFn: () => nowClock,
      fetchFn: async (url, opts) => {
        webhookCalls.push({ url, body: JSON.parse(opts.body) });
        return new Response("ok", { status: 200 });
      },
    });

    await engine1.handleRequest(
      new Request("http://localhost/api/assets/ice-machine-thead", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${STAFF_TOKEN}`,
        },
        body: JSON.stringify({
          status: "warning",
          manualOverride: true,
          manualNote: "Persisted across restart",
        }),
      })
    );
    engine1.dispose();

    // Reopen fresh engine reading the same JsonFileRelayStore
    const engine2 = createRelayEngine({
      pointsGeoJson,
      linesGeoJson,
      store: new JsonFileRelayStore(persistPath),
      ingestToken: INGEST_TOKEN,
      staffToken: STAFF_TOKEN,
      heartbeatTimeoutSec: 300,
      notifyWebhookUrl: "https://hooks.example.test/notify",
      notifyDebounceSec: 60,
      nowFn: () => nowClock,
      fetchFn: async (url, opts) => {
        webhookCalls.push({ url, body: JSON.parse(opts.body) });
        return new Response("ok", { status: 200 });
      },
    });
    const snap2 = await engine2.getStatusSnapshot();
    assert.equal(snap2.assets["ice-machine-thead"].status, "warning");
    assert.equal(snap2.assets["ice-machine-thead"].manualNote, "Persisted across restart");

    // Advance clock past 300s timeout -> auto assets go comm_lost, manual assets stay good
    nowClock += 360_000;
    const wdUpdates = await engine2.evaluateWatchdog();
    assert(wdUpdates.length >= 1);
    const snapAfterWd = await engine2.getStatusSnapshot();
    assert.equal(snapAfterWd.assets["elec-panel-thead"].status, "comm_lost");
    assert.equal(snapAfterWd.assets["water-valve-approach"].status, "good");

    // Debounce + recovery webhook check
    await engine2.flushNotifications();
    const commLostHooks = webhookCalls.filter((c) => c.body.asset_id === "elec-panel-thead" && c.body.status === "comm_lost");
    assert.equal(commLostHooks.length, 1);

    // Clear comm_lost via ingest recovery -> fires infra_recovered webhook
    await engine2.handleRequest(
      new Request("http://localhost/api/ingest", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${INGEST_TOKEN}`,
        },
        body: JSON.stringify({
          asset_id: "elec-panel-thead",
          status: "good",
          message: "Heartbeat restored",
        }),
      })
    );
    await engine2.flushNotifications();
    const recoveredHook = webhookCalls.find(
      (c) => c.body.asset_id === "elec-panel-thead" && c.body.event === "infra_recovered"
    );
    assert(recoveredHook, "Expected recovery webhook for elec-panel-thead");
    engine2.dispose();
    console.log("  PASS: File persistence across restart, >300s comm_lost watchdog, and webhook debounce verified.");
  }

  console.log("=== 5. Phase 4E Edge Bridge & Email-to-Alarm Parser Integration ===");
  {
    const srvPilot = await startRelayServer({
      host: "127.0.0.1",
      port: 0,
      pointsGeoJson,
      linesGeoJson,
      store: new MemoryRelayStore(),
      ingestToken: INGEST_TOKEN,
      staffToken: STAFF_TOKEN,
      watchdogIntervalSec: 0,
      onLog: () => {},
    });
    const pilotBase = `http://127.0.0.1:${srvPilot.port}`;

    try {
      // Edge Bridge unit + HTTP ingest
      const devNorm = normalizeDeviceReading(
        {
          asset_id: "elec-panel-thead",
          sensor_id: "scada:panel-thead-01",
          faultRules: [{ field: "breaker_tripped", op: "eq", value: true, status: "alarm", message: "Breaker tripped" }],
          metricsMap: { Voltage: { field: "voltage_v", unit: "V", decimals: 0 } },
        },
        { breaker_tripped: true, voltage_v: 0 }
      );
      assert.equal(devNorm.status, "alarm");
      assert.equal(devNorm.metrics.Voltage, "0 V");

      const bridge = createEdgeBridge({
        relayUrl: pilotBase,
        ingestToken: INGEST_TOKEN,
        devices: [
          {
            asset_id: "ice-machine-thead",
            sensor_id: "scada:ice-plant-01",
            readFn: async () => ({ head_pressure_psi: 345, temp_f: 38 }),
            faultRules: [{ field: "head_pressure_psi", op: "gte", value: 320, status: "alarm", message: "High Head Pressure" }],
            metricsMap: { Temp: { field: "temp_f", unit: "°F", decimals: 0 } },
          },
        ],
        onLog: () => {},
      });
      const pollRes = await bridge.pollOnce({ forceSend: true });
      assert.equal(pollRes.ok, true);
      assert.equal(pollRes.sentCount, 1);

      // Email parser + HTTP ingest (sewer pump, generic tag, unmatched null)
      assert.equal(parseAlarmEmail({ subject: "Weekly harbor newsletter", text: "Schedule update" }), null);

      const genericEvt = parseAlarmEmail({
        subject: "[ASSET:water-valve-thead] STATUS=warning Pressure low",
        text: "Pressure=41 PSI",
      });
      assert.equal(genericEvt.asset_id, "water-valve-thead");
      assert.equal(genericEvt.status, "warning");

      const emailIngest = await ingestParsedEmail({
        relayUrl: pilotBase,
        ingestToken: INGEST_TOKEN,
        email: {
          subject: "Mission RTU ALARM: Pier Headworks PS High Wet Well",
          text: "Wet Well Level 6.9 ft high water alarm active",
          from: "alerts@missioncomm.example",
        },
      });
      assert.equal(emailIngest.ok, true);
      assert.equal(emailIngest.matched, true);
      assert.equal(emailIngest.events[0].asset_id, "sewer-vault-headworks");
      assert.equal(emailIngest.events[0].status, "alarm");

      const snapPilot = await fetch(`${pilotBase}/api/status`).then((r) => r.json());
      assert.equal(snapPilot.assets["ice-machine-thead"].status, "alarm");
      assert.equal(snapPilot.assets["sewer-vault-headworks"].status, "alarm");
      console.log("  PASS: Phase 4E edge bridge & email parser HTTP ingest updated relay status.");
    } finally {
      await srvPilot.close();
    }
  }

  console.log("\nALL PHASE 4D RELAY & PHASE 4E PILOT VERIFICATION CHECKS PASSED!");
} finally {
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
