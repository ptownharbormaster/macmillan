/**
 * Cloudflare Worker adapter for the MacMillan Pier Infrastructure Telemetry Relay.
 * Uses Cloudflare KV (INFRA_KV binding) via CloudflareKvRelayStore and fetches
 * the static pier GeoJSON asset registry from REGISTRY_BASE_URL (defaulting to
 * GitHub Pages) with isolate-memory and KV caching.
 */

import { createRelayEngine } from "../core.mjs";
import { CloudflareKvRelayStore, MemoryRelayStore } from "../store.mjs";

const DEFAULT_REGISTRY_BASE_URL =
  "https://ptownharbormaster.github.io/macmillan/data/pier";
const KV_STATE_KEY = "pier_infra_state_v1";
const KV_POINTS_CACHE_KEY = "pier_registry_points_v1";
const KV_LINES_CACHE_KEY = "pier_registry_lines_v1";
const DEFAULT_CACHE_TTL_MS = 3_600_000;

/** @type {{ baseUrl: string, loadedAt: number, pointsGeoJson: any, linesGeoJson: any } | null} */
let isolateRegistryCache = null;

function isValidCollection(doc) {
  return (
    Boolean(doc) &&
    typeof doc === "object" &&
    doc.type === "FeatureCollection" &&
    Array.isArray(doc.features)
  );
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { Accept: "application/geo+json, application/json" },
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.json();
}

async function loadRegistryGeoJson(env, ctx) {
  const baseUrl = String(env.REGISTRY_BASE_URL || DEFAULT_REGISTRY_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  const ttlSecRaw = Number(env.REGISTRY_CACHE_TTL_SEC ?? 3600);
  const cacheTtlMs =
    Number.isFinite(ttlSecRaw) && ttlSecRaw >= 0
      ? ttlSecRaw * 1000
      : DEFAULT_CACHE_TTL_MS;
  const now = Date.now();

  if (
    isolateRegistryCache &&
    isolateRegistryCache.baseUrl === baseUrl &&
    now - isolateRegistryCache.loadedAt < cacheTtlMs
  ) {
    return isolateRegistryCache;
  }

  try {
    const [pointsGeoJson, linesGeoJson] = await Promise.all([
      fetchJson(`${baseUrl}/infra_points.geojson`),
      fetchJson(`${baseUrl}/infra_lines.geojson`),
    ]);

    if (!isValidCollection(pointsGeoJson) || !isValidCollection(linesGeoJson)) {
      throw new Error("Fetched registry GeoJSON is not a valid FeatureCollection");
    }

    isolateRegistryCache = {
      baseUrl,
      loadedAt: now,
      pointsGeoJson,
      linesGeoJson,
    };

    if (env.INFRA_KV) {
      const saveCache = Promise.all([
        env.INFRA_KV.put(KV_POINTS_CACHE_KEY, JSON.stringify(pointsGeoJson)),
        env.INFRA_KV.put(KV_LINES_CACHE_KEY, JSON.stringify(linesGeoJson)),
      ]).catch(() => {});
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(saveCache);
      } else {
        await saveCache;
      }
    }

    return isolateRegistryCache;
  } catch (err) {
    if (isolateRegistryCache && isolateRegistryCache.baseUrl === baseUrl) {
      return isolateRegistryCache;
    }

    if (env.INFRA_KV) {
      const [kvPoints, kvLines] = await Promise.all([
        env.INFRA_KV.get(KV_POINTS_CACHE_KEY, "json"),
        env.INFRA_KV.get(KV_LINES_CACHE_KEY, "json"),
      ]);
      if (isValidCollection(kvPoints) && isValidCollection(kvLines)) {
        isolateRegistryCache = {
          baseUrl,
          loadedAt: now,
          pointsGeoJson: kvPoints,
          linesGeoJson: kvLines,
        };
        return isolateRegistryCache;
      }
    }

    throw err;
  }
}

function createWorkerEngine(env, registry) {
  const store = env.INFRA_KV
    ? new CloudflareKvRelayStore(env.INFRA_KV, KV_STATE_KEY)
    : new MemoryRelayStore();

  return createRelayEngine({
    pointsGeoJson: registry.pointsGeoJson,
    linesGeoJson: registry.linesGeoJson,
    store,
    ingestToken: env.INGEST_TOKEN ?? "",
    staffToken: env.STAFF_TOKEN ?? "",
    readToken: env.READ_AUTH_TOKEN ?? "",
    heartbeatTimeoutSec: env.HEARTBEAT_TIMEOUT_SEC ?? 300,
    notifyWebhookUrl: env.NOTIFY_WEBHOOK_URL ?? "",
    notifyDebounceSec: env.NOTIFY_DEBOUNCE_SEC ?? 0,
    corsOrigin: env.CORS_ORIGIN ?? "*",
    publicBaseUrl:
      env.PUBLIC_BASE_URL ?? "https://ptownharbormaster.github.io/macmillan/",
  });
}

export default {
  async fetch(request, env, ctx) {
    if ((request.method || "GET").toUpperCase() === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": String(env.CORS_ORIGIN ?? "*").trim() || "*",
          "Access-Control-Allow-Methods": "GET, POST, PATCH, OPTIONS",
          "Access-Control-Allow-Headers":
            "Content-Type, Authorization, X-Ingest-Token, X-Staff-Token",
          "Cache-Control": "no-store",
        },
      });
    }

    let registry;
    try {
      registry = await loadRegistryGeoJson(env, ctx);
    } catch (err) {
      return new Response(
        JSON.stringify({
          error: "Unable to load pier infrastructure GeoJSON registry",
          detail: err?.message || String(err),
        }),
        {
          status: 503,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Access-Control-Allow-Origin": String(env.CORS_ORIGIN ?? "*").trim() || "*",
            "Cache-Control": "no-store",
          },
        }
      );
    }

    const engine = createWorkerEngine(env, registry);
    const response = await engine.handleRequest(request);

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(engine.flushNotifications());
    }

    return response;
  },

  async scheduled(_event, env, ctx) {
    const registry = await loadRegistryGeoJson(env, ctx);
    const engine = createWorkerEngine(env, registry);
    await engine.evaluateWatchdog();
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(engine.flushNotifications());
    } else {
      await engine.flushNotifications();
    }
  },
};
