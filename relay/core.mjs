/**
 * Core protocol-agnostic telemetry relay engine for MacMillan Pier Infrastructure.
 * Built strictly with Web-Standard APIs (Request, Response, ReadableStream,
 * TextEncoder, URL, fetch) so the identical engine runs in Node.js 22 and
 * Cloudflare Workers.
 */

import { MemoryRelayStore } from "./store.mjs";

export const ALLOWED_STATUSES = Object.freeze([
  "good",
  "warning",
  "not_working",
  "alarm",
  "comm_lost",
  "unknown",
]);

const ALLOWED_STATUS_SET = new Set(ALLOWED_STATUSES);
const NOTIFY_FAULT_STATUSES = new Set(["alarm", "comm_lost", "not_working"]);
const MAX_HISTORY_ENTRIES = 20;
const SSE_KEEPALIVE_MS = 25_000;

const textEncoder = new TextEncoder();

/**
 * Baseline operational metrics matching src/sim/infraAlerts.ts defaults.
 * @param {string} assetType
 * @returns {Record<string, string | number | boolean>}
 */
export function getBaselineMetrics(assetType) {
  switch (assetType) {
    case "switchgear":
      return { Voltage: "480 V", Load: "142 A", Breaker: "Closed" };
    case "substation":
      return { Voltage: "480 V", Load: "64 A", Breaker: "Closed" };
    case "panel":
      return { Voltage: "480 V", Load: "38 A", Breaker: "Closed" };
    case "pedestal":
      return { Voltage: "240 V", Load: "18 A", Breaker: "Closed" };
    case "elec_feeder":
      return { Voltage: "480 V", Load: "96 A", Breaker: "Closed" };
    case "ice_machine":
      return { Temp: "18 °F", Bin: "85%", Compressor: "Normal" };
    case "pump_vault":
      return { "Wet Well": "2.1 ft", Pumps: "Standby", Seal: "OK" };
    case "water_main":
      return { Pressure: "62 PSI", Flow: "Normal" };
    case "sewer_main":
      return { Pressure: "18 PSI", Flow: "Normal" };
    case "valve":
      return { Position: "Open", Pressure: "62 PSI" };
    case "crane":
      return { "Load Capacity": "2,000 lb", Hoist: "Ready" };
    case "enclosure":
      return { Status: "Secured", Access: "Locked" };
    default:
      return {};
  }
}

function defaultStatusMessage(status) {
  switch (status) {
    case "good":
      return "Nominal operation";
    case "warning":
      return "Degraded / caution condition";
    case "not_working":
      return "Asset out of service";
    case "alarm":
      return "Critical fault alarm active";
    case "comm_lost":
      return "Heartbeat lost (>5m) — possible power or comm outage";
    case "unknown":
    default:
      return "Telemetry status unknown";
  }
}

/**
 * Constant-time UTF-8 string comparison using XOR byte loop (portable across
 * Node.js and Cloudflare Workers without node:crypto).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = textEncoder.encode(a);
  const bufB = textEncoder.encode(b);
  const maxLen = Math.max(bufA.length, bufB.length);
  let diff = bufA.length ^ bufB.length;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < bufA.length ? bufA[i] : 0;
    const byteB = i < bufB.length ? bufB[i] : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function sanitizeMetrics(rawMetrics) {
  const out = {};
  if (!isPlainObject(rawMetrics)) return out;
  for (const [k, v] of Object.entries(rawMetrics)) {
    const key = String(k).trim();
    if (!key) continue;
    if (typeof v === "string" || typeof v === "boolean") {
      out[key] = v;
    } else if (typeof v === "number" && Number.isFinite(v)) {
      out[key] = v;
    } else if (v !== null && v !== undefined) {
      out[key] = String(v);
    }
  }
  return out;
}

function formatMetricsSummary(metrics) {
  if (!isPlainObject(metrics)) return "";
  const parts = [];
  for (const [k, v] of Object.entries(metrics)) {
    parts.push(`${k}: ${v}`);
  }
  return parts.join(" | ");
}

function extractBearerToken(request) {
  const auth = request.headers.get("authorization");
  if (!auth) return "";
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function normalizeNullableString(val) {
  if (val === undefined || val === null) return null;
  const trimmed = String(val).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function formatHeartbeatTimeoutMessage(timeoutSec) {
  if (timeoutSec % 60 === 0) {
    const mins = Math.max(1, Math.round(timeoutSec / 60));
    return `Heartbeat lost (>${mins}m) — possible power or comm outage`;
  }
  return `Heartbeat lost (>${timeoutSec}s) — possible power or comm outage`;
}

/**
 * Create a MacMillan Pier infrastructure telemetry relay engine.
 * @param {object} options
 */
export function createRelayEngine(options = {}) {
  const {
    pointsGeoJson,
    linesGeoJson,
    store = new MemoryRelayStore(),
    onLog = () => {},
  } = options;

  const ingestToken = String(options.ingestToken ?? "").trim();
  const staffToken = String(options.staffToken ?? "").trim();
  const readToken = String(options.readToken ?? "").trim();

  const heartbeatTimeoutSecRaw = Number(options.heartbeatTimeoutSec ?? 300);
  const heartbeatTimeoutSec =
    Number.isFinite(heartbeatTimeoutSecRaw) && heartbeatTimeoutSecRaw > 0
      ? heartbeatTimeoutSecRaw
      : 300;

  const notifyDebounceSecRaw = Number(options.notifyDebounceSec ?? 60);
  const notifyDebounceSec =
    Number.isFinite(notifyDebounceSecRaw) && notifyDebounceSecRaw >= 0
      ? notifyDebounceSecRaw
      : 60;

  const notifyWebhookUrl = String(options.notifyWebhookUrl ?? "").trim();
  const corsOrigin = String(options.corsOrigin ?? "*").trim() || "*";
  const publicBaseUrl =
    String(options.publicBaseUrl ?? "https://ptownharbormaster.github.io/macmillan/").trim() ||
    "https://ptownharbormaster.github.io/macmillan/";
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
  const fetchFn = typeof options.fetchFn === "function" ? options.fetchFn : globalThis.fetch;

  const basePointsGeoJson = isPlainObject(pointsGeoJson)
    ? structuredClone(pointsGeoJson)
    : { type: "FeatureCollection", features: [] };
  const baseLinesGeoJson = isPlainObject(linesGeoJson)
    ? structuredClone(linesGeoJson)
    : { type: "FeatureCollection", features: [] };

  /** @type {Array<object>} */
  const assetRegistry = [];
  /** @type {Map<string, object>} */
  const assetsById = new Map();
  /** @type {Map<string, string>} */
  const assetIdBySensorId = new Map();
  /** @type {Map<string, object>} */
  const statesById = new Map();

  /** @type {Set<{ send: (eventName: string, payload: object) => void, close: () => void }>} */
  const sseSubscribers = new Set();
  /** @type {Map<string, { timer: ReturnType<typeof setTimeout>, payload: object }>} */
  const pendingNotifications = new Map();
  /** @type {Set<Promise<void>>} */
  const inFlightNotifications = new Set();

  let initPromise = null;
  let persistChain = Promise.resolve();

  function indexFeatures(featureCollection, geometryKind) {
    const features = Array.isArray(featureCollection?.features) ? featureCollection.features : [];
    for (const feat of features) {
      const props = isPlainObject(feat?.properties) ? feat.properties : {};
      const assetId = normalizeNullableString(props.asset_id);
      if (!assetId || assetsById.has(assetId)) continue;

      const sensorId = normalizeNullableString(props.sensor_id);
      const meta = {
        assetId,
        name: normalizeNullableString(props.name) || assetId,
        system: normalizeNullableString(props.system) || "mechanical",
        assetType:
          normalizeNullableString(props.asset_type) ||
          (geometryKind === "line" ? "water_main" : "enclosure"),
        mount: normalizeNullableString(props.mount) || "deck",
        telemetryMode: normalizeNullableString(props.telemetry_mode) || "manual",
        sensorId,
        upstreamId: normalizeNullableString(props.upstream_id),
        geometryKind,
      };

      assetRegistry.push(meta);
      assetsById.set(assetId, meta);
      if (sensorId) {
        assetIdBySensorId.set(sensorId, assetId);
      }
    }
  }

  indexFeatures(basePointsGeoJson, "point");
  indexFeatures(baseLinesGeoJson, "line");

  function createBaselineState(meta, now) {
    return {
      assetId: meta.assetId,
      name: meta.name,
      system: meta.system,
      assetType: meta.assetType,
      mount: meta.mount,
      telemetryMode: meta.telemetryMode,
      sensorId: meta.sensorId,
      upstreamId: meta.upstreamId,
      geometryKind: meta.geometryKind,
      status: "good",
      metrics: getBaselineMetrics(meta.assetType),
      message: "Nominal operation",
      acknowledged: false,
      acknowledgedBy: null,
      lastHeartbeatAt: now,
      updatedAt: now,
      manualOverride: false,
      manualNote: null,
      history: [
        {
          timestampIso: new Date(now).toISOString(),
          status: "good",
          message: "Baseline telemetry initialized",
          actor: "System",
        },
      ],
    };
  }

  function normalizeLoadedState(meta, saved, now) {
    const baseline = createBaselineState(meta, now);
    if (!isPlainObject(saved)) return baseline;

    const status =
      typeof saved.status === "string" && ALLOWED_STATUS_SET.has(saved.status)
        ? saved.status
        : "good";
    const metrics = isPlainObject(saved.metrics)
      ? sanitizeMetrics(saved.metrics)
      : baseline.metrics;
    const message =
      typeof saved.message === "string" && saved.message.length > 0
        ? saved.message
        : defaultStatusMessage(status);
    const acknowledged = Boolean(saved.acknowledged);
    const acknowledgedBy = acknowledged ? normalizeNullableString(saved.acknowledgedBy) : null;
    const lastHeartbeatAt =
      typeof saved.lastHeartbeatAt === "number" && Number.isFinite(saved.lastHeartbeatAt)
        ? saved.lastHeartbeatAt
        : now;
    const updatedAt =
      typeof saved.updatedAt === "number" && Number.isFinite(saved.updatedAt)
        ? saved.updatedAt
        : now;
    const manualOverride = Boolean(saved.manualOverride);
    const manualNote = normalizeNullableString(saved.manualNote);

    const history = Array.isArray(saved.history)
      ? saved.history
          .filter((h) => isPlainObject(h) && typeof h.status === "string")
          .slice(0, MAX_HISTORY_ENTRIES)
          .map((h) => ({
            timestampIso:
              typeof h.timestampIso === "string" ? h.timestampIso : new Date(updatedAt).toISOString(),
            status: ALLOWED_STATUS_SET.has(h.status) ? h.status : "unknown",
            message: typeof h.message === "string" ? h.message : "",
            actor: typeof h.actor === "string" ? h.actor : "System",
          }))
      : baseline.history;

    return {
      assetId: meta.assetId,
      name: meta.name,
      system: meta.system,
      assetType: meta.assetType,
      mount: meta.mount,
      telemetryMode: meta.telemetryMode,
      sensorId: meta.sensorId,
      upstreamId: meta.upstreamId,
      geometryKind: meta.geometryKind,
      status,
      metrics: Object.keys(metrics).length > 0 ? metrics : baseline.metrics,
      message,
      acknowledged,
      acknowledgedBy,
      lastHeartbeatAt,
      updatedAt,
      manualOverride,
      manualNote,
      history,
    };
  }

  function cloneState(state) {
    return {
      ...state,
      metrics: { ...(state.metrics || {}) },
      history: (state.history || []).map((h) => ({ ...h })),
    };
  }

  function appendHistory(state, entry) {
    state.history = [entry, ...(state.history || [])].slice(0, MAX_HISTORY_ENTRIES);
  }

  async function init() {
    if (!initPromise) {
      initPromise = (async () => {
        const now = nowFn();
        let loaded = null;
        try {
          loaded = await store.load();
        } catch (err) {
          onLog(`Store load error (initializing baseline state): ${err?.message || err}`);
        }
        const savedAssets = isPlainObject(loaded?.assets) ? loaded.assets : {};
        statesById.clear();
        for (const meta of assetRegistry) {
          statesById.set(meta.assetId, normalizeLoadedState(meta, savedAssets[meta.assetId], now));
        }
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  function buildPersistPayload() {
    const assetsOut = {};
    for (const meta of assetRegistry) {
      const st = statesById.get(meta.assetId);
      if (st) assetsOut[meta.assetId] = cloneState(st);
    }
    return {
      updatedAt: nowFn(),
      assets: assetsOut,
    };
  }

  function persistState() {
    const snapshot = buildPersistPayload();
    const run = persistChain.then(() => store.save(snapshot));
    persistChain = run.catch((err) => {
      onLog(`Store save error: ${err?.message || err}`);
    });
    return run;
  }

  function buildSummary() {
    let goodCount = 0;
    let warningCount = 0;
    let notWorkingCount = 0;
    let alarmCount = 0;
    let commLostCount = 0;
    let unacknowledgedCount = 0;

    for (const meta of assetRegistry) {
      const st = statesById.get(meta.assetId);
      const status = st?.status ?? "good";
      switch (status) {
        case "good":
          goodCount++;
          break;
        case "warning":
          warningCount++;
          break;
        case "not_working":
          notWorkingCount++;
          break;
        case "alarm":
          alarmCount++;
          break;
        case "comm_lost":
          commLostCount++;
          break;
      }
      if ((status === "alarm" || status === "comm_lost") && !st?.acknowledged) {
        unacknowledgedCount++;
      }
    }

    return {
      total: assetRegistry.length,
      goodCount,
      warningCount,
      notWorkingCount,
      alarmCount,
      commLostCount,
      unacknowledgedCount,
    };
  }

  function buildStatusSnapshot(now = nowFn()) {
    const assetsObj = {};
    const assetList = [];
    for (const meta of assetRegistry) {
      const st = statesById.get(meta.assetId);
      if (!st) continue;
      const cloned = cloneState(st);
      assetsObj[meta.assetId] = cloned;
      assetList.push(cloned);
    }
    return {
      generatedAt: new Date(now).toISOString(),
      heartbeatTimeoutSec,
      summary: buildSummary(),
      assets: assetsObj,
      assetList,
    };
  }

  function broadcastSse(eventName, payload) {
    for (const sub of Array.from(sseSubscribers)) {
      sub.send(eventName, payload);
    }
  }

  function trackWebhookSend(payload) {
    if (!notifyWebhookUrl || typeof fetchFn !== "function") return;
    const p = (async () => {
      try {
        const res = await fetchFn(notifyWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          onLog(`Notify webhook returned HTTP ${res.status} for ${payload.asset_id}`);
        }
      } catch (err) {
        onLog(`Notify webhook failed for ${payload.asset_id}: ${err?.message || err}`);
      }
    })();
    inFlightNotifications.add(p);
    p.finally(() => {
      inFlightNotifications.delete(p);
    });
  }

  function buildNotificationPayload(meta, prevStatus, state) {
    const nowIso = new Date(nowFn()).toISOString();
    const sep = publicBaseUrl.includes("?") ? "&" : "?";
    const deepLink = `${publicBaseUrl}${sep}asset=${encodeURIComponent(meta.assetId)}`;
    const tag = state.status === "good" ? "RECOVERED" : state.status.toUpperCase();
    return {
      text: `[MacMillan Pier] ${tag}: ${meta.name} (${meta.assetId}) — ${state.message}`,
      event: state.status === "good" ? "infra_recovered" : "infra_alert",
      asset_id: meta.assetId,
      name: meta.name,
      system: meta.system,
      previous_status: prevStatus,
      status: state.status,
      message: state.message,
      metrics: { ...(state.metrics || {}) },
      deep_link: deepLink,
      timestamp_iso: nowIso,
    };
  }

  function shouldNotifyTransition(prevStatus, nextStatus) {
    if (prevStatus === nextStatus) return false;
    if (NOTIFY_FAULT_STATUSES.has(nextStatus)) return true;
    if (nextStatus === "good" && prevStatus !== "good") return true;
    return false;
  }

  function queueNotification(meta, prevStatus, state) {
    if (!notifyWebhookUrl) return;
    if (!shouldNotifyTransition(prevStatus, state.status)) return;

    const key = `${meta.assetId}:${state.status}`;
    const payload = buildNotificationPayload(meta, prevStatus, state);

    const existing = pendingNotifications.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pendingNotifications.delete(key);
    }

    if (notifyDebounceSec <= 0) {
      trackWebhookSend(payload);
      return;
    }

    const timer = setTimeout(() => {
      pendingNotifications.delete(key);
      trackWebhookSend(payload);
    }, notifyDebounceSec * 1000);
    timer.unref?.();
    pendingNotifications.set(key, { timer, payload });
  }

  async function flushNotifications() {
    const entries = Array.from(pendingNotifications.entries());
    for (const [key, entry] of entries) {
      clearTimeout(entry.timer);
      pendingNotifications.delete(key);
      trackWebhookSend(entry.payload);
    }
    while (inFlightNotifications.size > 0) {
      const pending = Array.from(inFlightNotifications);
      await Promise.allSettled(pending);
    }
  }

  function dispose() {
    for (const entry of pendingNotifications.values()) {
      clearTimeout(entry.timer);
    }
    pendingNotifications.clear();
    for (const sub of Array.from(sseSubscribers)) {
      sub.close();
    }
    sseSubscribers.clear();
  }

  async function evaluateWatchdog() {
    await init();
    const now = nowFn();
    const timeoutMs = heartbeatTimeoutSec * 1000;
    const transitions = [];
    const notifyQueue = [];

    for (const meta of assetRegistry) {
      if (meta.telemetryMode !== "auto" && meta.telemetryMode !== "hybrid") continue;
      const state = statesById.get(meta.assetId);
      if (!state) continue;
      if (state.manualOverride) continue;
      if (state.status === "comm_lost") continue;

      if (now - state.lastHeartbeatAt > timeoutMs) {
        const prevStatus = state.status;
        state.status = "comm_lost";
        state.message = formatHeartbeatTimeoutMessage(heartbeatTimeoutSec);
        state.acknowledged = false;
        state.acknowledgedBy = null;
        state.updatedAt = now;
        appendHistory(state, {
          timestampIso: new Date(now).toISOString(),
          status: "comm_lost",
          message: state.message,
          actor: "Watchdog",
        });
        transitions.push(cloneState(state));
        notifyQueue.push({ meta, prevStatus, state: cloneState(state) });
      }
    }

    if (transitions.length > 0) {
      await persistState();
      broadcastSse("update", {
        type: "update",
        reason: "watchdog",
        updates: transitions,
        summary: buildSummary(),
      });
      for (const item of notifyQueue) {
        queueNotification(item.meta, item.prevStatus, item.state);
      }
    }

    return transitions;
  }

  function buildCorsHeaders(extraHeaders = {}) {
    return {
      "Access-Control-Allow-Origin": corsOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, X-Ingest-Token, X-Staff-Token",
      "Cache-Control": "no-store",
      ...extraHeaders,
    };
  }

  function jsonResponse(status, data, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
      status,
      headers: buildCorsHeaders({
        "Content-Type": "application/json; charset=utf-8",
        ...extraHeaders,
      }),
    });
  }

  function buildLiveGeoJson(baseCollection) {
    const features = (baseCollection.features || []).map((feat) => {
      const clonedFeat = structuredClone(feat);
      const props = isPlainObject(clonedFeat.properties) ? clonedFeat.properties : {};
      const assetId = normalizeNullableString(props.asset_id);
      const state = assetId ? statesById.get(assetId) : null;

      if (state) {
        props.live_status = state.status;
        props.live_alarm_msg = state.message ?? "";
        props.live_last_seen =
          state.lastHeartbeatAt > 0 ? new Date(state.lastHeartbeatAt).toISOString() : null;
        props.live_updated_at =
          state.updatedAt > 0 ? new Date(state.updatedAt).toISOString() : null;
        props.live_acknowledged = Boolean(state.acknowledged);
        props.live_acknowledged_by = state.acknowledgedBy ?? null;
        props.live_manual_override = Boolean(state.manualOverride);
        props.live_manual_note = state.manualNote ?? null;
        props.live_metrics_summary = formatMetricsSummary(state.metrics);
      }

      clonedFeat.properties = props;
      return clonedFeat;
    });

    return {
      type: "FeatureCollection",
      features,
    };
  }

  function checkReadAuth(request, url) {
    if (!readToken) return null;
    const candidate =
      extractBearerToken(request) || (url.searchParams.get("token") ?? "").trim();
    if (!candidate || !constantTimeEqual(candidate, readToken)) {
      return jsonResponse(401, { error: "Unauthorized" });
    }
    return null;
  }

  function checkIngestAuth(request) {
    if (!ingestToken) {
      return jsonResponse(503, { error: "INGEST_TOKEN not configured" });
    }
    const candidate =
      (request.headers.get("x-ingest-token") ?? "").trim() || extractBearerToken(request);
    if (!candidate || !constantTimeEqual(candidate, ingestToken)) {
      return jsonResponse(401, { error: "Unauthorized" });
    }
    return null;
  }

  function checkStaffAuth(request) {
    if (!staffToken) {
      return jsonResponse(503, { error: "STAFF_TOKEN not configured" });
    }
    const candidate =
      (request.headers.get("x-staff-token") ?? "").trim() || extractBearerToken(request);
    if (!candidate || !constantTimeEqual(candidate, staffToken)) {
      return jsonResponse(401, { error: "Unauthorized" });
    }
    return null;
  }

  async function parseJsonBody(request) {
    let rawText = "";
    try {
      rawText = await request.text();
    } catch {
      return { ok: false, error: "Unable to read request body" };
    }
    if (!rawText.trim()) {
      return { ok: false, error: "Empty JSON body" };
    }
    try {
      const parsed = JSON.parse(rawText);
      if (!isPlainObject(parsed)) {
        return { ok: false, error: "Request body must be a JSON object" };
      }
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, error: "Invalid JSON body" };
    }
  }

  function resolveAssetId(targetKey) {
    if (assetsById.has(targetKey)) return targetKey;
    if (assetIdBySensorId.has(targetKey)) return assetIdBySensorId.get(targetKey);
    return null;
  }

  async function handleIngest(request) {
    const authErr = checkIngestAuth(request);
    if (authErr) return authErr;

    await init();
    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return jsonResponse(400, { error: parsed.error });
    }

    const body = parsed.data;
    let rawEvents;
    if ("events" in body) {
      if (!Array.isArray(body.events) || body.events.length === 0) {
        return jsonResponse(400, { error: "events must be a non-empty array" });
      }
      rawEvents = body.events;
    } else {
      rawEvents = [body];
    }

    /** @type {Array<{ ev: object, assetId: string, meta: object }>} */
    const validated = [];
    for (let i = 0; i < rawEvents.length; i++) {
      const ev = rawEvents[i];
      if (!isPlainObject(ev)) {
        return jsonResponse(400, { error: `events[${i}] must be a JSON object` });
      }
      const targetKey = normalizeNullableString(
        ev.asset_id ?? ev.assetId ?? ev.sensor_id ?? ev.sensorId
      );
      if (!targetKey) {
        return jsonResponse(400, { error: `events[${i}] missing asset_id or sensor_id` });
      }
      const resolvedId = resolveAssetId(targetKey);
      if (!resolvedId) {
        return jsonResponse(404, {
          error: "Unknown asset or sensor",
          target: targetKey,
        });
      }
      if (ev.status !== undefined) {
        if (typeof ev.status !== "string" || !ALLOWED_STATUS_SET.has(ev.status)) {
          return jsonResponse(400, { error: `Invalid status: ${String(ev.status)}` });
        }
      }
      if (ev.metrics !== undefined && !isPlainObject(ev.metrics)) {
        return jsonResponse(400, { error: `events[${i}].metrics must be a JSON object` });
      }
      validated.push({
        ev,
        assetId: resolvedId,
        meta: assetsById.get(resolvedId),
      });
    }

    const now = nowFn();
    const updates = [];
    const notifyQueue = [];

    for (const { ev, assetId, meta } of validated) {
      const state = statesById.get(assetId);
      if (!state) continue;

      const tsRaw = ev.timestamp ?? ev.timestampIso;
      const parsedTs = typeof tsRaw === "string" || typeof tsRaw === "number"
        ? typeof tsRaw === "number"
          ? tsRaw
          : Date.parse(tsRaw)
        : NaN;
      const heartbeatAt = Number.isFinite(parsedTs) ? parsedTs : now;

      state.lastHeartbeatAt = heartbeatAt;
      state.updatedAt = now;

      if (ev.metrics !== undefined) {
        const cleanMetrics = sanitizeMetrics(ev.metrics);
        state.metrics = ev.replaceMetrics
          ? cleanMetrics
          : { ...(state.metrics || {}), ...cleanMetrics };
      }

      const actor = normalizeNullableString(ev.actor) || "Hardware/Gateway";
      const clearOverride = Boolean(ev.clearOverride);

      if (state.manualOverride && !clearOverride) {
        // Preserve manualOverride status and message; record note if telemetry differs or has message
        if ((ev.status !== undefined && ev.status !== state.status) || ev.message !== undefined) {
          const noteSuffix = ev.message ? `: ${String(ev.message)}` : "";
          appendHistory(state, {
            timestampIso: new Date(now).toISOString(),
            status: state.status,
            message: `Telemetry noted under manual override (${ev.status ?? "heartbeat"})${noteSuffix}`,
            actor,
          });
        }
      } else {
        const prevStatus = state.status;
        const prevMessage = state.message;
        const nextStatus = ev.status ?? (clearOverride ? "good" : state.status || "good");
        const statusChanged = nextStatus !== prevStatus;

        if (clearOverride) {
          state.manualOverride = false;
          state.manualNote = null;
        }

        state.status = nextStatus;
        if (ev.message !== undefined && ev.message !== null) {
          state.message = String(ev.message);
        } else if (statusChanged || clearOverride) {
          state.message = defaultStatusMessage(nextStatus);
        }

        if (statusChanged) {
          state.acknowledged = false;
          state.acknowledgedBy = null;
        }

        if (
          statusChanged ||
          clearOverride ||
          (ev.message !== undefined && state.message !== prevMessage)
        ) {
          appendHistory(state, {
            timestampIso: new Date(now).toISOString(),
            status: state.status,
            message: state.message,
            actor,
          });
        }

        if (shouldNotifyTransition(prevStatus, state.status)) {
          notifyQueue.push({ meta, prevStatus, state: cloneState(state) });
        }
      }

      updates.push(cloneState(state));
    }

    await persistState();
    broadcastSse("update", {
      type: "update",
      reason: "ingest",
      updates,
      summary: buildSummary(),
    });
    for (const item of notifyQueue) {
      queueNotification(item.meta, item.prevStatus, item.state);
    }

    return jsonResponse(200, {
      ok: true,
      count: updates.length,
      updatedIds: updates.map((u) => u.assetId),
      updates,
    });
  }

  async function handlePatchAsset(request, rawAssetId) {
    const authErr = checkStaffAuth(request);
    if (authErr) return authErr;

    await init();

    let assetId;
    try {
      assetId = decodeURIComponent(rawAssetId);
    } catch {
      return jsonResponse(400, { error: "Invalid asset_id encoding" });
    }

    const meta = assetsById.get(assetId);
    const state = statesById.get(assetId);
    if (!meta || !state) {
      return jsonResponse(404, { error: "Unknown asset", asset_id: assetId });
    }

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) {
      return jsonResponse(400, { error: parsed.error });
    }
    const body = parsed.data;

    if (body.status !== undefined) {
      if (typeof body.status !== "string" || !ALLOWED_STATUS_SET.has(body.status)) {
        return jsonResponse(400, { error: `Invalid status: ${String(body.status)}` });
      }
    }

    const now = nowFn();
    const prevStatus = state.status;
    const clearOverride = Boolean(body.clearOverride);
    const actor =
      normalizeNullableString(body.actor) ||
      normalizeNullableString(body.acknowledgedBy) ||
      "Operator";

    if (clearOverride) {
      state.manualOverride = false;
      state.manualNote = null;
    } else if (typeof body.manualOverride === "boolean") {
      state.manualOverride = body.manualOverride;
    }

    if (body.manualNote !== undefined) {
      state.manualNote = normalizeNullableString(body.manualNote);
    }

    if (body.status !== undefined) {
      state.status = body.status;
      if (state.status !== prevStatus && body.acknowledged === undefined) {
        state.acknowledged = false;
        state.acknowledgedBy = null;
      }
      if (state.status === "good") {
        state.lastHeartbeatAt = now;
      }
      if (body.message === undefined) {
        state.message = state.manualNote ? state.manualNote : defaultStatusMessage(state.status);
      }
    }

    if (body.message !== undefined) {
      state.message =
        body.message === null ? defaultStatusMessage(state.status) : String(body.message);
    }

    if (typeof body.acknowledged === "boolean") {
      state.acknowledged = body.acknowledged;
      if (body.acknowledged) {
        state.acknowledgedBy =
          normalizeNullableString(body.acknowledgedBy) || state.acknowledgedBy || actor;
      } else {
        state.acknowledgedBy = null;
      }
    } else if (body.acknowledgedBy !== undefined && state.acknowledged) {
      state.acknowledgedBy = normalizeNullableString(body.acknowledgedBy);
    }

    state.updatedAt = now;

    let historyMsg = state.message;
    if (body.acknowledged === true && body.status === undefined && body.message === undefined) {
      historyMsg = `Alarm acknowledged by ${state.acknowledgedBy || actor}`;
    } else if (clearOverride && body.message === undefined) {
      historyMsg = `Manual override cleared (${state.status})`;
    } else if (body.manualNote !== undefined && body.status === undefined && body.message === undefined) {
      historyMsg = state.manualNote ? `Field note updated: ${state.manualNote}` : "Field note cleared";
    }

    appendHistory(state, {
      timestampIso: new Date(now).toISOString(),
      status: state.status,
      message: historyMsg,
      actor,
    });

    const clonedState = cloneState(state);
    await persistState();
    broadcastSse("update", {
      type: "update",
      reason: "patch",
      updates: [clonedState],
      summary: buildSummary(),
    });
    queueNotification(meta, prevStatus, clonedState);

    return jsonResponse(200, {
      ok: true,
      state: clonedState,
    });
  }

  async function handleStream(request) {
    await evaluateWatchdog();
    const snapshot = buildStatusSnapshot(nowFn());

    let subscriber = null;
    let keepaliveTimer = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      if (subscriber) {
        sseSubscribers.delete(subscriber);
        subscriber = null;
      }
      if (request.signal) {
        request.signal.removeEventListener("abort", onAbort);
      }
    };

    let streamController = null;
    const onAbort = () => {
      cleanup();
      if (streamController) {
        try {
          streamController.close();
        } catch {
          // Stream may already be closed
        }
      }
    };

    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;

        const enqueueSafe = (text) => {
          if (closed) return;
          try {
            controller.enqueue(textEncoder.encode(text));
          } catch {
            cleanup();
          }
        };

        subscriber = {
          send(eventName, payload) {
            enqueueSafe(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
          },
          close() {
            cleanup();
            try {
              controller.close();
            } catch {
              // Ignore already-closed controller
            }
          },
        };

        sseSubscribers.add(subscriber);
        enqueueSafe(
          `event: snapshot\ndata: ${JSON.stringify({ type: "snapshot", ...snapshot })}\n\n`
        );

        keepaliveTimer = setInterval(() => {
          enqueueSafe(": keepalive\n\n");
        }, SSE_KEEPALIVE_MS);
        keepaliveTimer.unref?.();

        if (request.signal) {
          if (request.signal.aborted) {
            onAbort();
          } else {
            request.signal.addEventListener("abort", onAbort, { once: true });
          }
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: buildCorsHeaders({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      }),
    });
  }

  /**
   * Handle any incoming Web-Standard Request and return a Web-Standard Response.
   * @param {Request} request
   * @returns {Promise<Response>}
   */
  async function handleRequest(request) {
    const method = (request.method || "GET").toUpperCase();
    const url = new URL(request.url, "http://localhost");
    const pathname = url.pathname;

    if (method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(),
      });
    }

    if (method === "GET" && pathname === "/api/health") {
      await init();
      return jsonResponse(200, {
        ok: true,
        service: "macmillan-pier-relay",
        assetCount: assetRegistry.length,
        readAuthRequired: Boolean(readToken),
        ingestConfigured: Boolean(ingestToken),
        staffAuthConfigured: Boolean(staffToken),
        heartbeatTimeoutSec,
        nowIso: new Date(nowFn()).toISOString(),
      });
    }

    if (method === "GET" && pathname === "/api/status") {
      const authErr = checkReadAuth(request, url);
      if (authErr) return authErr;
      await evaluateWatchdog();
      return jsonResponse(200, buildStatusSnapshot(nowFn()));
    }

    if (method === "GET" && pathname === "/api/stream") {
      const authErr = checkReadAuth(request, url);
      if (authErr) return authErr;
      return handleStream(request);
    }

    if (method === "GET" && pathname === "/api/infra_points.geojson") {
      const authErr = checkReadAuth(request, url);
      if (authErr) return authErr;
      await evaluateWatchdog();
      return jsonResponse(200, buildLiveGeoJson(basePointsGeoJson), {
        "Content-Type": "application/geo+json; charset=utf-8",
      });
    }

    if (method === "GET" && pathname === "/api/infra_lines.geojson") {
      const authErr = checkReadAuth(request, url);
      if (authErr) return authErr;
      await evaluateWatchdog();
      return jsonResponse(200, buildLiveGeoJson(baseLinesGeoJson), {
        "Content-Type": "application/geo+json; charset=utf-8",
      });
    }

    if (method === "POST" && pathname === "/api/ingest") {
      return handleIngest(request);
    }

    const assetMatch = pathname.match(/^\/api\/assets\/([^/]+)$/);
    if (method === "PATCH" && assetMatch) {
      return handlePatchAsset(request, assetMatch[1]);
    }

    return jsonResponse(404, { error: "Not found", method, path: pathname });
  }

  return {
    init,
    handleRequest,
    evaluateWatchdog,
    getStatusSnapshot: async () => {
      await init();
      return buildStatusSnapshot(nowFn());
    },
    flushNotifications,
    dispose,
  };
}
