import type {
  InfraAssetRuntimeState,
  InfraConnectionMode,
  InfraEventEntry,
  InfraFeedAdapter,
  InfraFeedStatus,
  OperationalStatus,
} from "../core/types";

export interface RelayClientConfig {
  baseUrl: string;
  staffToken?: string;
  staffActor?: string;
  rememberToken?: boolean;
}

export interface SavedRelayConfig {
  baseUrl: string;
  staffToken: string;
  staffActor: string;
  rememberToken: boolean;
  enabled: boolean;
}

export const RELAY_CONFIG_STORAGE_KEY = "ptown.pierRelayConfig.v1";
export const RELAY_TOKEN_SESSION_KEY = "ptown.pierRelayStaffToken.v1";

const POLL_INTERVAL_MS = 5000;
const SSE_RECONNECT_BACKOFF_MS = [3000, 6000, 15000, 30000] as const;

const VALID_STATUSES = new Set<OperationalStatus>([
  "good",
  "warning",
  "not_working",
  "alarm",
  "comm_lost",
  "unknown",
]);

function isOperationalStatus(val: unknown): val is OperationalStatus {
  return typeof val === "string" && VALID_STATUSES.has(val as OperationalStatus);
}

function toTimestampMs(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim().length > 0) {
    const parsed = Date.parse(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function sanitizeMetrics(
  raw: unknown
): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (
      typeof v === "string" ||
      typeof v === "number" ||
      typeof v === "boolean"
    ) {
      out[k] = v;
    } else if (v !== null && v !== undefined) {
      out[k] = String(v);
    }
  }
  return out;
}

function sanitizeHistory(raw: unknown): InfraEventEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries: InfraEventEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const status = isOperationalStatus(obj.status) ? obj.status : "unknown";
    const timestampIso =
      typeof obj.timestampIso === "string" && obj.timestampIso.trim().length > 0
        ? obj.timestampIso
        : new Date().toISOString();
    const message = typeof obj.message === "string" ? obj.message : "";
    const actor = typeof obj.actor === "string" ? obj.actor : "Relay";
    entries.push({ timestampIso, status, message, actor });
  }
  return entries;
}

export type LiveInfraPatch = Partial<InfraAssetRuntimeState> & {
  assetId: string;
  authoritative?: boolean;
};

function parseServerAssetPatch(
  raw: unknown,
  fallbackAssetId?: string
): LiveInfraPatch | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const assetId =
    typeof obj.assetId === "string" && obj.assetId.trim().length > 0
      ? obj.assetId.trim()
      : fallbackAssetId;
  if (!assetId) return null;

  const patch: LiveInfraPatch = {
    assetId,
    authoritative: true,
  };

  if (isOperationalStatus(obj.status)) {
    patch.status = obj.status;
  }
  const metrics = sanitizeMetrics(obj.metrics);
  if (metrics !== undefined) {
    patch.metrics = metrics;
  }
  if (typeof obj.message === "string") {
    patch.message = obj.message;
  }
  if (typeof obj.acknowledged === "boolean") {
    patch.acknowledged = obj.acknowledged;
  }
  if (typeof obj.acknowledgedBy === "string") {
    patch.acknowledgedBy = obj.acknowledgedBy;
  }
  if (typeof obj.manualOverride === "boolean") {
    patch.manualOverride = obj.manualOverride;
  }
  if ("manualNote" in obj) {
    if (typeof obj.manualNote === "string") {
      patch.manualNote = obj.manualNote;
    } else if (obj.manualNote === null) {
      patch.manualNote = "";
    }
  }
  const hb = toTimestampMs(obj.lastHeartbeatAt);
  if (hb !== undefined) {
    patch.lastHeartbeatAt = hb;
  }
  const updated = toTimestampMs(obj.updatedAt);
  if (updated !== undefined) {
    patch.updatedAt = updated;
  }
  const history = sanitizeHistory(obj.history);
  if (history !== undefined) {
    patch.history = history;
  }

  return patch;
}

function extractAssetPatches(payload: unknown): LiveInfraPatch[] {
  if (!payload) return [];
  if (Array.isArray(payload)) {
    return payload
      .map((item) => parseServerAssetPatch(item))
      .filter((p): p is LiveInfraPatch => p !== null);
  }
  if (typeof payload !== "object") return [];
  const obj = payload as Record<string, unknown>;

  if (Array.isArray(obj.assetList)) {
    return obj.assetList
      .map((item) => parseServerAssetPatch(item))
      .filter((p): p is LiveInfraPatch => p !== null);
  }
  if (Array.isArray(obj.assets)) {
    return obj.assets
      .map((item) => parseServerAssetPatch(item))
      .filter((p): p is LiveInfraPatch => p !== null);
  }
  if (obj.assets && typeof obj.assets === "object") {
    return Object.entries(obj.assets as Record<string, unknown>)
      .map(([id, item]) => parseServerAssetPatch(item, id))
      .filter((p): p is LiveInfraPatch => p !== null);
  }
  if (Array.isArray(obj.updates)) {
    return obj.updates
      .map((item) => parseServerAssetPatch(item))
      .filter((p): p is LiveInfraPatch => p !== null);
  }
  if (obj.state && typeof obj.state === "object") {
    const fallbackId =
      typeof obj.assetId === "string" ? obj.assetId.trim() : undefined;
    const single = parseServerAssetPatch(obj.state, fallbackId);
    return single ? [single] : [];
  }
  const direct = parseServerAssetPatch(obj);
  return direct ? [direct] : [];
}

export function normalizeRelayBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Relay URL is required.");
  }
  if (/\s/.test(trimmed)) {
    throw new Error("Relay URL must not contain whitespace.");
  }
  if (trimmed.startsWith("//")) {
    throw new Error(
      "Protocol-relative URLs (//...) are not allowed; use http://, https://, or a relative path."
    );
  }

  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
  if (hasScheme) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid relay URL "${trimmed}".`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(
        `Unsupported relay protocol "${parsed.protocol}"; use http://, https://, or a relative URL.`
      );
    }
    if (!parsed.hostname) {
      throw new Error(`Invalid relay URL "${trimmed}": missing host.`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error(
        "Relay base URL must not include query parameters or hash fragments."
      );
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${cleanPath}`;
  }

  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../")
  ) {
    let parsedRel: URL;
    try {
      parsedRel = new URL(trimmed, "https://relay.invalid");
    } catch {
      throw new Error(`Invalid relative relay URL "${trimmed}".`);
    }
    if (parsedRel.origin !== "https://relay.invalid") {
      throw new Error(`Invalid relative relay URL "${trimmed}".`);
    }
    if (parsedRel.search || parsedRel.hash) {
      throw new Error(
        "Relay base URL must not include query parameters or hash fragments."
      );
    }
    const stripped = trimmed.replace(/\/+$/, "");
    return stripped.length > 0 ? stripped : "/";
  }

  throw new Error(
    `Invalid relay URL "${trimmed}": must start with http://, https://, /, ./, or ../.`
  );
}

export function getRelayUrlFromQuery(): string | null {
  if (typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("relay");
  if (!raw || !raw.trim()) return null;
  try {
    return normalizeRelayBaseUrl(raw);
  } catch (err) {
    console.warn("Ignoring invalid ?relay= query parameter:", err);
    return null;
  }
}

export function loadSavedRelayConfig(): SavedRelayConfig {
  const defaults: SavedRelayConfig = {
    baseUrl: "",
    staffToken: "",
    staffActor: "",
    rememberToken: false,
    enabled: false,
  };
  if (typeof window === "undefined") return defaults;

  let baseUrl = "";
  let staffActor = "";
  let rememberToken = false;
  let enabled = false;

  try {
    const raw = window.localStorage.getItem(RELAY_CONFIG_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.baseUrl === "string" && obj.baseUrl.trim()) {
          try {
            baseUrl = normalizeRelayBaseUrl(obj.baseUrl);
          } catch {
            baseUrl = "";
          }
        }
        if (typeof obj.staffActor === "string") {
          staffActor = obj.staffActor.trim();
        }
        if (typeof obj.rememberToken === "boolean") {
          rememberToken = obj.rememberToken;
        }
        if (typeof obj.enabled === "boolean") {
          enabled = obj.enabled;
        }
      }
    }
  } catch {
    // Ignore storage read errors
  }

  let staffToken = "";
  try {
    if (rememberToken) {
      staffToken = window.localStorage.getItem(RELAY_TOKEN_SESSION_KEY)?.trim() ?? "";
    } else {
      staffToken = window.sessionStorage.getItem(RELAY_TOKEN_SESSION_KEY)?.trim() ?? "";
    }
  } catch {
    // Ignore storage read errors
  }

  return {
    baseUrl,
    staffToken,
    staffActor,
    rememberToken,
    enabled: enabled && baseUrl.length > 0,
  };
}

export function saveRelayConfig(
  cfg: RelayClientConfig & { enabled: boolean }
): void {
  if (typeof window === "undefined") return;

  const trimmedUrl = cfg.baseUrl.trim();
  const baseUrl = trimmedUrl ? normalizeRelayBaseUrl(trimmedUrl) : "";
  const staffActor = cfg.staffActor?.trim() ?? "";
  const staffToken = cfg.staffToken?.trim() ?? "";
  const rememberToken = Boolean(cfg.rememberToken);
  const enabled = Boolean(cfg.enabled) && baseUrl.length > 0;

  // Store strictly non-secret fields in localStorage config entry
  try {
    window.localStorage.setItem(
      RELAY_CONFIG_STORAGE_KEY,
      JSON.stringify({
        baseUrl,
        staffActor,
        rememberToken,
        enabled,
      })
    );
  } catch {
    // Ignore storage quota / sandbox restrictions
  }

  // Store staffToken ONLY in sessionStorage when rememberToken is false,
  // or ONLY in localStorage when rememberToken is true, clearing the other slot.
  try {
    if (rememberToken) {
      window.sessionStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
      if (staffToken) {
        window.localStorage.setItem(RELAY_TOKEN_SESSION_KEY, staffToken);
      } else {
        window.localStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
      }
    } else {
      window.localStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
      if (staffToken) {
        window.sessionStorage.setItem(RELAY_TOKEN_SESSION_KEY, staffToken);
      } else {
        window.sessionStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
      }
    }
  } catch {
    // Ignore storage quota / sandbox restrictions
  }
}

export function clearSavedRelayConfig(): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(RELAY_CONFIG_STORAGE_KEY);
  } catch {
    // Ignore
  }
  try {
    window.localStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
  } catch {
    // Ignore
  }
  try {
    window.sessionStorage.removeItem(RELAY_TOKEN_SESSION_KEY);
  } catch {
    // Ignore
  }
}

function describeHost(normalizedBaseUrl: string): string {
  try {
    if (/^https?:\/\//i.test(normalizedBaseUrl)) {
      return new URL(normalizedBaseUrl).host;
    }
  } catch {
    // Fallback below
  }
  if (typeof window !== "undefined" && window.location?.host) {
    return normalizedBaseUrl === "/"
      ? window.location.host
      : `${window.location.host}${normalizedBaseUrl}`;
  }
  return normalizedBaseUrl;
}

export class LiveInfraAdapter implements InfraFeedAdapter {
  readonly sourceName: string;
  readonly isLive = true;

  private readonly baseUrl: string;
  private readonly staffToken: string;
  private readonly staffActor: string;

  private statusListeners = new Set<(status: InfraFeedStatus) => void>();
  private onUpdateCb: ((updates: LiveInfraPatch[]) => void) | null = null;
  private eventSource: EventSource | null = null;
  private pollTimerId: number | null = null;
  private reconnectTimerId: number | null = null;
  private sseAttempt = 0;
  private activeRunId = 0;
  private hasSyncedOnce = false;

  private status: InfraFeedStatus;

  constructor(config: RelayClientConfig) {
    this.baseUrl = normalizeRelayBaseUrl(config.baseUrl);
    this.staffToken = config.staffToken?.trim() ?? "";
    this.staffActor = config.staffActor?.trim() || "Harbormaster";
    const host = describeHost(this.baseUrl);
    this.sourceName = `Live Relay (${host})`;
    this.status = {
      mode: "connecting",
      sourceName: this.sourceName,
      isLive: true,
      endpointUrl: this.baseUrl,
      hasStaffToken: this.staffToken.length > 0,
      lastSyncAt: null,
      lastError: null,
    };
  }

  private joinUrl(path: string): string {
    return this.baseUrl === "/" ? path : `${this.baseUrl}${path}`;
  }

  getStatus(): InfraFeedStatus {
    return { ...this.status };
  }

  onStatusChange(cb: (status: InfraFeedStatus) => void): () => void {
    this.statusListeners.add(cb);
    return () => {
      this.statusListeners.delete(cb);
    };
  }

  private notifyStatus(): void {
    const snap = this.getStatus();
    for (const cb of this.statusListeners) {
      try {
        cb(snap);
      } catch (err) {
        console.error("LiveInfraAdapter status listener failed:", err);
      }
    }
  }

  private setStatus(patch: Partial<InfraFeedStatus>): void {
    this.status = { ...this.status, ...patch };
    this.notifyStatus();
  }

  start(onUpdate: (updates: LiveInfraPatch[]) => void): void {
    this.stop();
    const runId = ++this.activeRunId;
    this.onUpdateCb = onUpdate;
    this.sseAttempt = 0;
    this.hasSyncedOnce = false;

    this.setStatus({
      mode: "connecting",
      lastError: null,
    });

    void this.fetchStatus(runId, true);
    this.connectSse(runId);
  }

  stop(): void {
    this.activeRunId++;
    this.onUpdateCb = null;
    this.closeEventSource();
    this.stopPolling();
    this.clearReconnectTimer();
  }

  private closeEventSource(): void {
    if (this.eventSource) {
      this.eventSource.onopen = null;
      this.eventSource.onerror = null;
      this.eventSource.onmessage = null;
      this.eventSource.close();
      this.eventSource = null;
    }
  }

  private stopPolling(): void {
    if (this.pollTimerId !== null && typeof window !== "undefined") {
      window.clearInterval(this.pollTimerId);
      this.pollTimerId = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimerId !== null && typeof window !== "undefined") {
      window.clearTimeout(this.reconnectTimerId);
      this.reconnectTimerId = null;
    }
  }

  private async fetchStatus(
    runId: number,
    isInitialFetch: boolean
  ): Promise<boolean> {
    if (typeof fetch === "undefined") return false;
    try {
      const res = await fetch(this.joinUrl("/api/status"), {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
      });
      if (runId !== this.activeRunId) return false;
      if (!res.ok) {
        const msg = `Relay status HTTP ${res.status}`;
        this.setStatus({
          mode: this.status.mode === "live_sse" ? "live_sse" : "error",
          lastError: msg,
        });
        return false;
      }

      const data = (await res.json()) as unknown;
      if (runId !== this.activeRunId) return false;

      const patches = extractAssetPatches(data);
      this.hasSyncedOnce = true;
      const now = Date.now();
      const nextMode: InfraConnectionMode =
        this.status.mode === "live_sse"
          ? "live_sse"
          : isInitialFetch && this.eventSource !== null
          ? this.status.mode === "connecting"
            ? "connecting"
            : "live_poll"
          : "live_poll";

      this.setStatus({
        mode: nextMode,
        lastSyncAt: now,
        lastError: null,
      });

      if (patches.length > 0) {
        this.onUpdateCb?.(patches);
      }
      return true;
    } catch (err) {
      if (runId !== this.activeRunId) return false;
      const msg = `Relay unreachable: ${
        err instanceof Error ? err.message : String(err)
      }`;
      this.setStatus({
        mode: this.status.mode === "live_sse" ? "live_sse" : "error",
        lastError: msg,
      });
      return false;
    }
  }

  private connectSse(runId: number): void {
    if (runId !== this.activeRunId) return;
    this.closeEventSource();

    if (typeof EventSource === "undefined") {
      this.startPollingFallback(runId);
      return;
    }

    const streamUrl = this.joinUrl("/api/stream");
    let es: EventSource;
    try {
      es = new EventSource(streamUrl);
    } catch (err) {
      this.setStatus({
        mode: this.hasSyncedOnce ? "live_poll" : "error",
        lastError: `SSE init failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
      this.startPollingFallback(runId);
      this.scheduleSseReconnect(runId);
      return;
    }

    this.eventSource = es;

    const handleStreamPayload = (ev: Event): void => {
      if (runId !== this.activeRunId) return;
      const msgEv = ev as MessageEvent<string>;
      if (typeof msgEv.data !== "string" || !msgEv.data.trim()) return;
      try {
        const parsed = JSON.parse(msgEv.data) as unknown;
        const patches = extractAssetPatches(parsed);
        this.hasSyncedOnce = true;
        this.sseAttempt = 0;
        this.stopPolling();
        this.clearReconnectTimer();
        this.setStatus({
          mode: "live_sse",
          lastSyncAt: Date.now(),
          lastError: null,
        });
        if (patches.length > 0) {
          this.onUpdateCb?.(patches);
        }
      } catch (err) {
        console.warn("Ignoring malformed SSE telemetry event:", err);
      }
    };

    es.onopen = () => {
      if (runId !== this.activeRunId) return;
      this.sseAttempt = 0;
      this.stopPolling();
      this.clearReconnectTimer();
      this.setStatus({
        mode: "live_sse",
        lastError: null,
      });
    };

    es.addEventListener("snapshot", handleStreamPayload);
    es.addEventListener("update", handleStreamPayload);
    es.onmessage = handleStreamPayload;

    es.onerror = () => {
      if (runId !== this.activeRunId) return;
      this.closeEventSource();
      this.setStatus({
        mode: this.hasSyncedOnce ? "live_poll" : "error",
        lastError: this.hasSyncedOnce
          ? "SSE stream interrupted — falling back to 5s HTTP polling"
          : this.status.lastError ?? "SSE stream connection failed",
      });
      this.startPollingFallback(runId);
      this.scheduleSseReconnect(runId);
    };
  }

  private startPollingFallback(runId: number): void {
    if (runId !== this.activeRunId || typeof window === "undefined") return;
    if (this.pollTimerId !== null) return;
    this.pollTimerId = window.setInterval(() => {
      if (runId !== this.activeRunId) return;
      void this.fetchStatus(runId, false);
    }, POLL_INTERVAL_MS);
  }

  private scheduleSseReconnect(runId: number): void {
    if (runId !== this.activeRunId || typeof window === "undefined") return;
    if (this.reconnectTimerId !== null) return;
    const idx = Math.min(this.sseAttempt, SSE_RECONNECT_BACKOFF_MS.length - 1);
    const delayMs = SSE_RECONNECT_BACKOFF_MS[idx];
    this.sseAttempt++;
    this.reconnectTimerId = window.setTimeout(() => {
      this.reconnectTimerId = null;
      if (runId !== this.activeRunId) return;
      this.connectSse(runId);
    }, delayMs);
  }

  async updateAsset(
    assetId: string,
    patch: Partial<InfraAssetRuntimeState> & { clearOverride?: boolean }
  ): Promise<void> {
    const token = this.staffToken.trim();
    if (!token) {
      this.setStatus({
        lastError:
          "Read-only connection: enter a Staff Token to persist status/ack changes to relay",
      });
      return;
    }

    const body: Record<string, unknown> = {
      actor: patch.acknowledgedBy?.trim() || this.staffActor,
    };
    if (patch.status !== undefined) body.status = patch.status;
    if (patch.manualOverride !== undefined) {
      body.manualOverride = patch.manualOverride;
    }
    if (patch.clearOverride || patch.manualOverride === false) {
      body.clearOverride = true;
      body.manualOverride = false;
    }
    if (patch.manualNote !== undefined) {
      body.manualNote = patch.manualNote;
    }
    if (patch.message !== undefined) body.message = patch.message;
    if (patch.acknowledged !== undefined) body.acknowledged = patch.acknowledged;
    if (patch.acknowledgedBy !== undefined) {
      body.acknowledgedBy = patch.acknowledgedBy;
    }
    if (patch.updatedAt !== undefined) body.updatedAt = patch.updatedAt;

    const runId = this.activeRunId;
    try {
      const res = await fetch(
        this.joinUrl(`/api/assets/${encodeURIComponent(assetId)}`),
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(body),
        }
      );

      let data: unknown = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }

      if (!res.ok) {
        const serverDetail =
          data &&
          typeof data === "object" &&
          typeof (data as Record<string, unknown>).error === "string"
            ? ((data as Record<string, unknown>).error as string)
            : data &&
              typeof data === "object" &&
              typeof (data as Record<string, unknown>).message === "string"
            ? ((data as Record<string, unknown>).message as string)
            : "";

        let msg: string;
        if (res.status === 401) {
          msg = serverDetail
            ? `Unauthorized (401): ${serverDetail}`
            : "Unauthorized (401): invalid Staff Token";
        } else if (res.status === 403) {
          msg = serverDetail
            ? `Forbidden (403): ${serverDetail}`
            : "Forbidden (403): Staff Token does not allow writes";
        } else if (res.status === 503) {
          msg = serverDetail
            ? `Relay unavailable (503): ${serverDetail}`
            : "Relay unavailable (503): write service temporarily unavailable";
        } else {
          msg = serverDetail
            ? `Relay write failed (${res.status}): ${serverDetail}`
            : `Relay write failed (HTTP ${res.status})`;
        }

        if (runId === this.activeRunId) {
          this.setStatus({ lastError: msg });
        }
        return;
      }

      if (runId !== this.activeRunId) return;
      this.hasSyncedOnce = true;
      this.setStatus({
        lastError: null,
        lastSyncAt: Date.now(),
      });

      const obj =
        data && typeof data === "object" ? (data as Record<string, unknown>) : null;
      const statePayload = obj?.state ?? data;
      const singlePatch = parseServerAssetPatch(statePayload, assetId);
      if (singlePatch) {
        this.onUpdateCb?.([singlePatch]);
      }
    } catch (err) {
      if (runId !== this.activeRunId) return;
      this.setStatus({
        lastError: `Relay write failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    }
  }
}
