#!/usr/bin/env node
/**
 * MacMillan Pier Digital Twin — Outbound-Only Edge Telemetry Bridge (Phase 4E)
 *
 * Pure Node.js 22 ES module (zero third-party dependencies).
 * Polls local pier hardware gateways / Modbus-to-JSON adapters / local state files
 * behind the Town firewall and pushes normalized telemetry batches outbound over HTTPS
 * to `${RELAY_URL}/api/ingest` (zero inbound firewall ports required).
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const VALID_STATUSES = new Set([
  "good",
  "warning",
  "not_working",
  "alarm",
  "comm_lost",
  "unknown",
]);

const STATUS_SEVERITY = {
  good: 0,
  unknown: 1,
  warning: 2,
  comm_lost: 3,
  not_working: 4,
  alarm: 5,
};

const RESERVED_RAW_KEYS = new Set([
  "asset_id",
  "assetId",
  "sensor_id",
  "sensorId",
  "status",
  "message",
  "timestamp",
  "ts",
  "actor",
  "metrics",
]);

function getByPath(obj, fieldPath) {
  if (!obj || typeof obj !== "object" || typeof fieldPath !== "string") {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(obj, fieldPath)) {
    return obj[fieldPath];
  }
  const parts = fieldPath.split(".");
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = cur[part];
  }
  return cur;
}

function evaluateRule(rule, rawReading) {
  if (!rule || typeof rule !== "object" || !rule.field) return false;
  const actual = getByPath(rawReading, rule.field);
  const op = String(rule.op ?? "eq").toLowerCase();
  const target = rule.value;

  switch (op) {
    case "truthy":
      return Boolean(actual);
    case "falsy":
      return !actual;
    case "eq":
    case "===":
      return actual === target;
    case "neq":
    case "!==":
      return actual !== target;
    case "gt":
    case ">":
      return typeof actual === "number" && Number.isFinite(actual) && actual > Number(target);
    case "gte":
    case ">=":
      return typeof actual === "number" && Number.isFinite(actual) && actual >= Number(target);
    case "lt":
    case "<":
      return typeof actual === "number" && Number.isFinite(actual) && actual < Number(target);
    case "lte":
    case "<=":
      return typeof actual === "number" && Number.isFinite(actual) && actual <= Number(target);
    case "includes":
      return (
        typeof actual === "string" &&
        typeof target === "string" &&
        actual.toLowerCase().includes(target.toLowerCase())
      );
    case "regex": {
      if (actual === undefined || actual === null || typeof target !== "string") return false;
      try {
        return new RegExp(target, "i").test(String(actual));
      } catch {
        return false;
      }
    }
    default:
      return false;
  }
}

function formatMetricValue(rawVal, spec) {
  if (rawVal === undefined || rawVal === null) return undefined;
  if (typeof spec === "object" && spec !== null) {
    if (typeof rawVal === "number" && Number.isFinite(rawVal)) {
      const formattedNum =
        typeof spec.decimals === "number" && spec.decimals >= 0
          ? rawVal.toFixed(spec.decimals)
          : String(rawVal);
      if (spec.unit) {
        return spec.unit === "%" ? `${formattedNum}%` : `${formattedNum} ${spec.unit}`;
      }
      return formattedNum;
    }
    if (typeof rawVal === "boolean") {
      return rawVal ? "YES" : "NO";
    }
    return String(rawVal);
  }

  if (typeof rawVal === "string" || typeof rawVal === "number" || typeof rawVal === "boolean") {
    return rawVal;
  }
  return String(rawVal);
}

function normalizeTimestampIso(rawTs) {
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    return new Date(rawTs).toISOString();
  }
  if (typeof rawTs === "string" && rawTs.trim()) {
    const parsed = Date.parse(rawTs);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date().toISOString();
}

function defaultMessageForStatus(status, device) {
  switch (status) {
    case "good":
      return device?.nominalMessage || "Nominal operation";
    case "warning":
      return `Warning condition on ${device?.name || device?.asset_id || "device"}`;
    case "not_working":
      return `Asset out of service: ${device?.name || device?.asset_id || "device"}`;
    case "alarm":
      return `Critical alarm active on ${device?.name || device?.asset_id || "device"}`;
    case "comm_lost":
      return `Communication lost with ${device?.name || device?.asset_id || "device"}`;
    default:
      return `Telemetry status unknown for ${device?.name || device?.asset_id || "device"}`;
  }
}

/**
 * Normalize a raw hardware/gateway/file JSON reading against a pilot device definition
 * into the canonical MacMillan Relay event payload.
 *
 * @param {object} device
 * @param {object} rawReading
 * @returns {{
 *   asset_id: string,
 *   sensor_id: string | null,
 *   status: string,
 *   metrics: Record<string, string | number | boolean>,
 *   message: string,
 *   timestamp: string,
 *   actor: string
 * }}
 */
export function normalizeDeviceReading(device, rawReading = {}) {
  if (!device || typeof device !== "object") {
    throw new TypeError("normalizeDeviceReading requires a device definition object");
  }
  const assetId = String(device.asset_id ?? device.assetId ?? "").trim();
  if (!assetId) {
    throw new Error("Device configuration is missing required 'asset_id'");
  }
  const sensorIdRaw = device.sensor_id ?? device.sensorId ?? rawReading?.sensor_id ?? null;
  const sensorId = sensorIdRaw ? String(sensorIdRaw).trim() : null;
  const reading = rawReading && typeof rawReading === "object" ? rawReading : {};

  // 1. Evaluate explicit fault rules / threshold checks (highest severity wins)
  const rules = Array.isArray(device.faultRules)
    ? device.faultRules
    : Array.isArray(device.thresholds)
    ? device.thresholds
    : [];

  let matchedRule = null;
  for (const rule of rules) {
    if (!evaluateRule(rule, reading)) continue;
    const candidateStatus = VALID_STATUSES.has(rule.status) ? rule.status : "alarm";
    if (
      !matchedRule ||
      (STATUS_SEVERITY[candidateStatus] ?? 0) > (STATUS_SEVERITY[matchedRule.status] ?? 0)
    ) {
      matchedRule = {
        status: candidateStatus,
        message: rule.message || defaultMessageForStatus(candidateStatus, device),
      };
    }
  }

  const rawStatusCandidate =
    typeof reading.status === "string" ? reading.status.trim().toLowerCase() : "";
  const hasValidRawStatus = VALID_STATUSES.has(rawStatusCandidate);

  let status = "good";
  if (matchedRule && hasValidRawStatus) {
    status =
      (STATUS_SEVERITY[matchedRule.status] ?? 0) >= (STATUS_SEVERITY[rawStatusCandidate] ?? 0)
        ? matchedRule.status
        : rawStatusCandidate;
  } else if (matchedRule) {
    status = matchedRule.status;
  } else if (hasValidRawStatus) {
    status = rawStatusCandidate;
  } else if (reading.alarm === true) {
    status = "alarm";
  } else if (reading.fault === true) {
    status = "alarm";
  } else if (reading.warning === true) {
    status = "warning";
  }

  // 2. Build flat metrics dictionary for Digital Twin Inspector cards
  const metrics = {};
  if (device.metricsMap && typeof device.metricsMap === "object") {
    for (const [label, spec] of Object.entries(device.metricsMap)) {
      const fieldName = typeof spec === "string" ? spec : spec?.field;
      if (!fieldName) continue;
      const val = getByPath(reading, fieldName);
      const formatted = formatMetricValue(val, spec);
      if (formatted !== undefined) {
        metrics[label] = formatted;
      }
    }
  }

  if (reading.metrics && typeof reading.metrics === "object" && !Array.isArray(reading.metrics)) {
    for (const [k, v] of Object.entries(reading.metrics)) {
      if (
        !(k in metrics) &&
        (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
      ) {
        metrics[k] = v;
      }
    }
  }

  if (Object.keys(metrics).length === 0) {
    for (const [k, v] of Object.entries(reading)) {
      if (RESERVED_RAW_KEYS.has(k)) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        metrics[k] = v;
      }
    }
  }

  // 3. Resolve human-readable message, timestamp, and actor
  let message;
  if (matchedRule && matchedRule.status === status) {
    message = matchedRule.message;
  } else if (typeof reading.message === "string" && reading.message.trim()) {
    message = reading.message.trim();
  } else {
    message = defaultMessageForStatus(status, device);
  }

  const timestamp = normalizeTimestampIso(reading.timestamp ?? reading.ts);
  const actor = String(reading.actor || device.actor || "Edge Bridge").trim();

  return {
    asset_id: assetId,
    sensor_id: sensorId,
    status,
    metrics,
    message,
    timestamp,
    actor,
  };
}

function buildSimulatedReading(device) {
  const base =
    device.simulatedBaseline && typeof device.simulatedBaseline === "object"
      ? { ...device.simulatedBaseline }
      : {};

  // Add subtle realistic jitter so simulated devices demonstrate live telemetry updates
  if (typeof base.voltage_v === "number") {
    base.voltage_v = Math.round(base.voltage_v + (Math.random() - 0.5) * 4);
  }
  if (typeof base.load_a === "number") {
    base.load_a = Math.max(0, Math.round(base.load_a + (Math.random() - 0.5) * 8));
  }
  if (typeof base.bin_temp_f === "number") {
    base.bin_temp_f = Math.round(base.bin_temp_f + (Math.random() - 0.5) * 2);
  }
  if (typeof base.wet_well_ft === "number") {
    base.wet_well_ft = Number((base.wet_well_ft + (Math.random() - 0.5) * 0.2).toFixed(1));
  }

  if (Object.keys(base).length === 0) {
    return {
      status: "good",
      metrics: { Heartbeat: "OK", Mode: "Simulated" },
      timestamp: new Date().toISOString(),
    };
  }
  base.timestamp = new Date().toISOString();
  return base;
}

async function readLocalDevice(device, fetchFn) {
  if (typeof device.readFn === "function") {
    return await device.readFn(device);
  }

  const source = String(device.source || "").toLowerCase();
  if (source === "http_json") {
    if (!device.url) {
      throw new Error(`Device ${device.asset_id} (http_json) is missing 'url'`);
    }
    const timeoutMs = Number(device.timeoutMs ?? 4000);
    const fetchOpts = {
      method: "GET",
      headers: { Accept: "application/json", ...(device.headers || {}) },
    };
    if (typeof AbortSignal?.timeout === "function" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      fetchOpts.signal = AbortSignal.timeout(timeoutMs);
    }
    const res = await fetchFn(device.url, fetchOpts);
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res?.status ?? "ERR"} polling ${device.url}`);
    }
    if (typeof res.json === "function") {
      return await res.json();
    }
    const text = typeof res.text === "function" ? await res.text() : "";
    return JSON.parse(text);
  }

  if (source === "file_json") {
    const filePath = device.filePath || device.path;
    if (!filePath) {
      throw new Error(`Device ${device.asset_id} (file_json) is missing 'filePath'`);
    }
    const rawText = await readFile(filePath, "utf8");
    return JSON.parse(rawText);
  }

  if (source === "simulated") {
    return buildSimulatedReading(device);
  }

  throw new Error(`Unsupported device source '${device.source}' for ${device.asset_id}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeDeviceList(devicesInput) {
  if (Array.isArray(devicesInput)) return devicesInput;
  if (devicesInput && typeof devicesInput === "object" && Array.isArray(devicesInput.devices)) {
    return devicesInput.devices;
  }
  throw new TypeError("createEdgeBridge requires 'devices' as an array or { devices: [...] }");
}

/**
 * Create an outbound-only HTTPS polling bridge agent.
 *
 * @param {{
 *   relayUrl: string,
 *   ingestToken?: string,
 *   devices: Array<object> | { devices: Array<object> },
 *   fetchFn?: typeof fetch,
 *   onLog?: (level: string, msg: string, meta?: object) => void,
 *   maxRetries?: number,
 *   retryBaseMs?: number,
 *   defaultIntervalMs?: number,
 *   dryRun?: boolean
 * }} config
 */
export function createEdgeBridge(config) {
  const {
    relayUrl = "",
    ingestToken = "",
    devices: rawDevices,
    fetchFn = globalThis.fetch,
    onLog = (level, msg, meta) => {
      const suffix = meta ? ` ${JSON.stringify(meta)}` : "";
      const line = `[edge-bridge] [${level.toUpperCase()}] ${msg}${suffix}`;
      if (level === "error" || level === "warn") {
        console.error(line);
      } else {
        console.log(line);
      }
    },
    maxRetries = 2,
    retryBaseMs = 400,
    defaultIntervalMs = 5000,
    dryRun = false,
  } = config || {};

  const devices = normalizeDeviceList(rawDevices);
  const cleanRelayUrl = String(relayUrl || "").replace(/\/+$/, "");
  const lastSentByAsset = new Map();

  let timerId = null;
  let running = false;
  let inFlightPromise = null;

  async function postBatchWithRetry(events) {
    if (dryRun) {
      onLog("info", `Dry-run batch (${events.length} event(s))`, { events });
      return { ok: true, status: 200, attempts: 1 };
    }

    if (!cleanRelayUrl) {
      throw new Error("relayUrl is required to send telemetry");
    }
    if (typeof fetchFn !== "function") {
      throw new Error("No fetch implementation available");
    }

    const endpoint = `${cleanRelayUrl}/api/ingest`;
    const headers = {
      "Content-Type": "application/json",
    };
    if (ingestToken) {
      headers.Authorization = `Bearer ${ingestToken}`;
    }

    const body = JSON.stringify({ events });
    const totalAttempts = Math.max(1, Number(maxRetries) + 1);
    let lastErr = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt++) {
      try {
        const fetchOpts = { method: "POST", headers, body };
        if (typeof AbortSignal?.timeout === "function") {
          fetchOpts.signal = AbortSignal.timeout(8000);
        }
        const res = await fetchFn(endpoint, fetchOpts);
        if (res && res.ok) {
          return { ok: true, status: res.status ?? 200, attempts: attempt };
        }

        const statusCode = res?.status ?? 0;
        let errBody = "";
        try {
          if (typeof res?.text === "function") {
            errBody = (await res.text()).slice(0, 200);
          }
        } catch {
          // Ignore body read error
        }

        const errMsg = `Relay HTTP ${statusCode}${errBody ? `: ${errBody}` : ""}`;
        lastErr = new Error(errMsg);

        // Fail fast on non-retryable 4xx client/auth errors (except 408 / 429)
        if (statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
          break;
        }
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
      }

      if (attempt < totalAttempts) {
        const base = Math.max(0, Number(retryBaseMs));
        const delayMs = Math.min(5000, base * 2 ** (attempt - 1));
        if (delayMs > 0) {
          await sleep(delayMs);
        }
      }
    }

    throw lastErr || new Error("Relay ingest failed");
  }

  /**
   * Poll all configured devices once and push changed or heartbeat-due events to the relay.
   * Never throws on device or relay network failure.
   *
   * @param {{ forceSend?: boolean }} [opts]
   */
  async function pollOnce(opts = {}) {
    const forceSend = Boolean(opts?.forceSend);
    const nowMs = Date.now();
    const results = [];
    const pendingEvents = [];
    let errorCount = 0;

    for (const device of devices) {
      if (device?.enabled === false) continue;
      const assetId = String(device?.asset_id ?? device?.assetId ?? "").trim();

      try {
        const raw = await readLocalDevice(device, fetchFn);
        const event = normalizeDeviceReading(device, raw);
        const prev = lastSentByAsset.get(event.asset_id);
        const hbMs = Math.max(0, Number(device.heartbeatIntervalSec ?? 30) * 1000);

        const shouldSend =
          forceSend ||
          !prev ||
          event.status !== prev.status ||
          event.status !== "good" ||
          nowMs - prev.sentAtMs >= hbMs;

        if (shouldSend) {
          pendingEvents.push(event);
          results.push({
            asset_id: event.asset_id,
            ok: true,
            queued: true,
            status: event.status,
            message: event.message,
          });
        } else {
          results.push({
            asset_id: event.asset_id,
            ok: true,
            queued: false,
            skipped: "heartbeat_not_due",
            status: event.status,
          });
        }
      } catch (err) {
        errorCount++;
        const errMsg = err instanceof Error ? err.message : String(err);
        onLog("warn", `Device poll failed for ${assetId || "unknown"}`, { error: errMsg });
        results.push({
          asset_id: assetId || "unknown",
          ok: false,
          queued: false,
          error: errMsg,
        });
      }
    }

    let sentCount = 0;
    if (pendingEvents.length > 0) {
      try {
        const postRes = await postBatchWithRetry(pendingEvents);
        sentCount = pendingEvents.length;
        const sentAt = Date.now();
        for (const ev of pendingEvents) {
          lastSentByAsset.set(ev.asset_id, { status: ev.status, sentAtMs: sentAt });
        }
        onLog("info", `Ingested ${sentCount} event(s) to relay`, {
          status: postRes.status,
          attempts: postRes.attempts,
        });
      } catch (err) {
        errorCount++;
        const errMsg = err instanceof Error ? err.message : String(err);
        onLog("error", `Relay ingest failed; retaining state for retry`, {
          pendingCount: pendingEvents.length,
          error: errMsg,
        });
        for (const r of results) {
          if (r.queued) {
            r.ok = false;
            r.queued = false;
            r.error = errMsg;
          }
        }
      }
    }

    return {
      ok: errorCount === 0,
      sentCount,
      errorCount,
      results,
    };
  }

  function start(intervalMs = defaultIntervalMs) {
    stop();
    const safeInterval = Math.max(500, Number(intervalMs) || defaultIntervalMs);
    running = true;

    const runTick = async () => {
      if (!running) return;
      inFlightPromise = pollOnce();
      try {
        await inFlightPromise;
      } finally {
        inFlightPromise = null;
      }
      if (running) {
        timerId = setTimeout(runTick, safeInterval);
        if (typeof timerId.unref === "function") {
          timerId.unref();
        }
      }
    };

    void runTick();
    onLog("info", `Edge bridge started (interval ${safeInterval} ms, devices ${devices.length})`);
  }

  function stop() {
    running = false;
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  }

  return {
    pollOnce,
    start,
    stop,
    isRunning: () => running,
    getInFlight: () => inFlightPromise,
  };
}

async function runCli() {
  const args = new Set(process.argv.slice(2));
  const onceOnly = args.has("--once");
  const dryRun = args.has("--dry-run");

  const relayUrl = process.env.RELAY_URL || "";
  const ingestToken = process.env.INGEST_TOKEN || "";
  const defaultDevicesPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "pilot_devices.example.json"
  );
  const devicesFile = process.env.PILOT_DEVICES_FILE || defaultDevicesPath;

  if (!relayUrl && !dryRun) {
    console.error(
      "[edge-bridge] Missing RELAY_URL environment variable (pass --dry-run to test locally without relay)."
    );
    process.exitCode = 1;
    return;
  }

  const rawCfg = await readFile(devicesFile, "utf8");
  const parsedCfg = JSON.parse(rawCfg);
  const intervalMs = Number(
    process.env.POLL_INTERVAL_MS || (parsedCfg.pollIntervalSec ? parsedCfg.pollIntervalSec * 1000 : 5000)
  );

  const bridge = createEdgeBridge({
    relayUrl,
    ingestToken,
    devices: parsedCfg,
    defaultIntervalMs: intervalMs,
    dryRun,
  });

  if (onceOnly) {
    const summary = await bridge.pollOnce({ forceSend: true });
    console.log(JSON.stringify(summary, null, 2));
    if (!summary.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const handleSignal = (sig) => {
    console.log(`[edge-bridge] Received ${sig}, shutting down cleanly...`);
    bridge.stop();
    process.exit(0);
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  bridge.start(intervalMs);
  // Keep event loop alive until SIGINT/SIGTERM
  setInterval(() => {}, 60_000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error("[edge-bridge] Fatal startup error:", err);
    process.exitCode = 1;
  });
}
