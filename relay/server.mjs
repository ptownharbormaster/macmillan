/**
 * Standalone Node.js 22 HTTP/SSE relay bridge for MacMillan Pier Infrastructure.
 * Zero external dependencies — bridges node:http IncomingMessage/ServerResponse
 * directly to the Web-Standard createRelayEngine() handler.
 */

import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRelayEngine } from "./core.mjs";
import { JsonFileRelayStore, MemoryRelayStore } from "./store.mjs";

const DEFAULT_POINTS_URL = new URL("../public/data/pier/infra_points.geojson", import.meta.url);
const DEFAULT_LINES_URL = new URL("../public/data/pier/infra_lines.geojson", import.meta.url);
const DEFAULT_DATA_FILE = fileURLToPath(new URL("./data/state.json", import.meta.url));

async function loadGeoJsonFile(fileUrl) {
  const raw = await readFile(fileUrl, "utf8");
  return JSON.parse(raw);
}

async function readIncomingBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : null;
}

function buildWebHeaders(nodeHeaders) {
  const headers = new Headers();
  for (const [key, val] of Object.entries(nodeHeaders || {})) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        headers.append(key, String(item));
      }
    } else {
      headers.set(key, String(val));
    }
  }
  return headers;
}

/**
 * Start the HTTP/SSE telemetry relay server.
 * @param {object} [configOverrides]
 */
export async function startRelayServer(configOverrides = {}) {
  const env = process.env;
  const onLog =
    typeof configOverrides.onLog === "function"
      ? configOverrides.onLog
      : (msg) => console.log(`[macmillan-relay] ${msg}`);

  const host = String(configOverrides.host ?? env.HOST ?? "0.0.0.0").trim() || "0.0.0.0";
  const rawPort = configOverrides.port !== undefined ? configOverrides.port : env.PORT ?? 8787;
  const parsedPort = Number(rawPort);
  const listenPort = Number.isFinite(parsedPort) && parsedPort >= 0 ? parsedPort : 8787;

  const watchdogSecRaw = Number(
    configOverrides.watchdogIntervalSec ?? env.WATCHDOG_INTERVAL_SEC ?? 15
  );
  const watchdogIntervalSec =
    Number.isFinite(watchdogSecRaw) && watchdogSecRaw >= 0 ? watchdogSecRaw : 15;

  const pointsGeoJson =
    configOverrides.pointsGeoJson ?? (await loadGeoJsonFile(DEFAULT_POINTS_URL));
  const linesGeoJson =
    configOverrides.linesGeoJson ?? (await loadGeoJsonFile(DEFAULT_LINES_URL));

  let store = configOverrides.store;
  if (!store) {
    const rawDataFile =
      configOverrides.dataFile ??
      configOverrides.relayDataFile ??
      env.RELAY_DATA_FILE;
    if (rawDataFile === "memory" || rawDataFile === ":memory:") {
      store = new MemoryRelayStore();
    } else if (typeof rawDataFile === "string" && rawDataFile.trim().length > 0) {
      store = new JsonFileRelayStore(resolve(rawDataFile.trim()));
    } else {
      store = new JsonFileRelayStore(DEFAULT_DATA_FILE);
    }
  }

  const engine = createRelayEngine({
    pointsGeoJson,
    linesGeoJson,
    store,
    ingestToken: configOverrides.ingestToken ?? env.INGEST_TOKEN ?? "",
    staffToken: configOverrides.staffToken ?? env.STAFF_TOKEN ?? "",
    readToken: configOverrides.readToken ?? env.READ_AUTH_TOKEN ?? "",
    heartbeatTimeoutSec:
      configOverrides.heartbeatTimeoutSec ?? env.HEARTBEAT_TIMEOUT_SEC ?? 300,
    notifyWebhookUrl: configOverrides.notifyWebhookUrl ?? env.NOTIFY_WEBHOOK_URL ?? "",
    notifyDebounceSec:
      configOverrides.notifyDebounceSec ?? env.NOTIFY_DEBOUNCE_SEC ?? 60,
    corsOrigin: configOverrides.corsOrigin ?? env.CORS_ORIGIN ?? "*",
    publicBaseUrl:
      configOverrides.publicBaseUrl ??
      env.PUBLIC_BASE_URL ??
      "https://ptownharbormaster.github.io/macmillan/",
    nowFn: configOverrides.nowFn,
    fetchFn: configOverrides.fetchFn,
    onLog,
  });

  await engine.init();

  let boundPort = listenPort;

  const server = http.createServer(async (req, res) => {
    const abortController = new AbortController();
    const onResClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on("close", onResClose);

    try {
      const method = (req.method || "GET").toUpperCase();
      const proto = req.socket?.encrypted ? "https" : "http";
      const hostHeader = req.headers.host || `127.0.0.1:${boundPort}`;
      const requestUrl = `${proto}://${hostHeader}${req.url || "/"}`;

      let bodyBuffer = null;
      if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
        bodyBuffer = await readIncomingBody(req);
      }

      const webRequest = new Request(requestUrl, {
        method,
        headers: buildWebHeaders(req.headers),
        body: bodyBuffer && bodyBuffer.length > 0 ? bodyBuffer : undefined,
        signal: abortController.signal,
      });

      const webResponse = await engine.handleRequest(webRequest);

      if (res.destroyed || res.writableEnded) return;

      const outHeaders = {};
      for (const [k, v] of webResponse.headers.entries()) {
        outHeaders[k] = v;
      }

      res.writeHead(webResponse.status, outHeaders);
      res.flushHeaders?.();

      if (webResponse.body) {
        const reader = webResponse.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (res.destroyed || res.writableEnded) {
              await reader.cancel().catch(() => {});
              break;
            }
            const ok = res.write(value);
            if (!ok) {
              await new Promise((resolveDrain) => {
                const onDone = () => {
                  res.off("drain", onDone);
                  res.off("close", onDone);
                  resolveDrain();
                };
                res.on("drain", onDone);
                res.on("close", onDone);
              });
            }
          }
        } catch {
          await reader.cancel().catch(() => {});
        }
      }

      if (!res.writableEnded) {
        res.end();
      }
    } catch (err) {
      onLog(`HTTP request error: ${err?.message || err}`);
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end(JSON.stringify({ error: "Internal relay error" }));
      }
    } finally {
      res.off("close", onResClose);
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    const onError = (err) => {
      server.off("listening", onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(listenPort, host);
  });

  const addr = server.address();
  boundPort = typeof addr === "object" && addr ? addr.port : listenPort;

  let watchdogTimer = null;
  if (watchdogIntervalSec > 0) {
    watchdogTimer = setInterval(() => {
      engine.evaluateWatchdog().catch((err) => {
        onLog(`Watchdog tick error: ${err?.message || err}`);
      });
    }, watchdogIntervalSec * 1000);
    watchdogTimer.unref?.();
  }

  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (watchdogTimer !== null) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    engine.dispose();
    server.closeAllConnections?.();
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  return {
    server,
    engine,
    port: boundPort,
    close,
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
    );
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isMain) {
  startRelayServer()
    .then(({ port, close }) => {
      const host = process.env.HOST || "0.0.0.0";
      console.log(`[macmillan-relay] Listening on http://${host}:${port}`);
      const shutdown = async (sig) => {
        console.log(`[macmillan-relay] Received ${sig}, shutting down...`);
        await close();
        process.exit(0);
      };
      process.on("SIGINT", () => void shutdown("SIGINT"));
      process.on("SIGTERM", () => void shutdown("SIGTERM"));
    })
    .catch((err) => {
      console.error("[macmillan-relay] Fatal startup error:", err);
      process.exit(1);
    });
}
