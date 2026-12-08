import * as THREE from "three";
import {
  DEFAULT_CURVE,
  approxStation,
  convertElevation,
  formatElev,
  pierWestEdge,
  toNavd88,
  townXZToPierLocal,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type {
  ClickableUserData,
  Datum,
  InfraAssetRuntimeState,
  InfraAssetType,
  InfraEventEntry,
  InfraFeedAdapter,
  InfraFeedStatus,
  OperationalStatus,
  PierInfraAsset,
} from "../core/types";
import { formatCoordBlock, type InspectorController } from "../ui/inspector";
import {
  LiveInfraAdapter,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_TOKEN_SESSION_KEY,
  clearSavedRelayConfig,
  getRelayUrlFromQuery,
  loadSavedRelayConfig,
  normalizeRelayBaseUrl,
  saveRelayConfig,
  type RelayClientConfig,
} from "./liveInfraAdapter";
import type { PierInfraController } from "./pierInfra";

export {
  LiveInfraAdapter,
  RELAY_CONFIG_STORAGE_KEY,
  RELAY_TOKEN_SESSION_KEY,
  clearSavedRelayConfig,
  getRelayUrlFromQuery,
  loadSavedRelayConfig,
  normalizeRelayBaseUrl,
  saveRelayConfig,
  type RelayClientConfig,
};

export type FaultScenarioId =
  | "trip_thead_panel"
  | "ice_machine_fault"
  | "water_main_shutoff"
  | "sewer_high_level"
  | "comm_loss_panel"
  | "reset_all";

export interface SurgeRiskInfo {
  assetId: string;
  level: "safe" | "warning" | "submerged";
  freeboardFt: number;
}

export interface AlertsSummary {
  total: number;
  goodCount: number;
  warningCount: number;
  notWorkingCount: number;
  alarmCount: number;
  commLostCount: number;
  cascadeCount: number;
  surgeRiskCount: number;
  unacknowledgedCount: number;
}

export interface InfraAlertsController {
  getState: (assetId: string) => InfraAssetRuntimeState;
  getAllStates: () => InfraAssetRuntimeState[];
  getCascadeParent: (assetId: string) => PierInfraAsset | null;
  getSurgeRisk: (assetId: string) => SurgeRiskInfo | null;
  getAllSurgeRisks: () => SurgeRiskInfo[];
  getSummary: () => AlertsSummary;
  setManualStatus: (assetId: string, status: OperationalStatus, note?: string) => void;
  clearManualOverride: (assetId: string) => void;
  acknowledgeAlarm: (assetId: string, actor?: string) => void;
  setAdapter: (adapter: InfraFeedAdapter) => void;
  getFeedStatus: () => InfraFeedStatus;
  connectLiveRelay: (cfg: RelayClientConfig) => void;
  disconnectLiveRelay: () => void;
  setSimulatedMode: () => void;
  triggerScenario: (scenario: FaultScenarioId) => void;
  onTideChanged: (waterLevelNAVD88: number) => void;
  focusAndInspectAsset: (assetId: string) => boolean;
  openAssetFromUrlParam: () => boolean;
  update: (tSec: number) => void;
  onChange: (cb: () => void) => void;
}

const STORAGE_KEY = "ptown.pierInfraOverrides.v1";
const HEARTBEAT_TIMEOUT_MS = 300_000;
const MAX_HISTORY_ENTRIES = 10;

const STANDARD_INFRA_KEYS = new Set<string>([
  "asset_id",
  "name",
  "system",
  "asset_type",
  "mount",
  "elev_mlw_ft",
  "elev_navd88_ft",
  "width_ft",
  "length_ft",
  "height_ft",
  "bury_depth_ft",
  "diameter_in",
  "heading_deg",
  "float_group",
  "upstream_id",
  "telemetry_mode",
  "sensor_id",
  "as_built_ref",
  "notes",
]);

interface PersistedAssetOverride {
  status?: OperationalStatus;
  manualOverride?: boolean;
  manualNote?: string;
  message?: string;
  acknowledged?: boolean;
  acknowledgedBy?: string;
  updatedAt?: number;
}

interface AnimatedBeaconEntry {
  assetId: string;
  isFloatMounted: boolean;
  isSubsurface: boolean;
  baseWorldY: number;
  columnHeightOffset: number;
  rootGroup: THREE.Group;
  innerRingMat: THREE.MeshBasicMaterial | null;
  outerRingMesh: THREE.Mesh | null;
  outerRingMat: THREE.MeshBasicMaterial | null;
  columnMat: THREE.MeshBasicMaterial | null;
  octaMesh: THREE.Mesh | null;
  octaBaseY: number;
  phase: number;
}

interface BadgeEntry {
  assetId: string;
  el: HTMLButtonElement;
  anchorWorldPos: THREE.Vector3;
  verticalOffset: number;
  isFloatMounted: boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isHardFaultStatus(status: OperationalStatus): boolean {
  return status === "alarm" || status === "not_working" || status === "comm_lost";
}

function getBaselineMetrics(
  assetType: InfraAssetType
): Record<string, string | number | boolean> {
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
  }
}

function getStatusVisualMeta(status: OperationalStatus): {
  label: string;
  bg: string;
  fg: string;
  colorNum: number;
} {
  switch (status) {
    case "good":
      return { label: "GOOD", bg: "#22c55e", fg: "#07111e", colorNum: 0x22c55e };
    case "warning":
      return { label: "WARNING", bg: "#f59e0b", fg: "#07111e", colorNum: 0xf59e0b };
    case "not_working":
      return { label: "NOT WORKING", bg: "#f97316", fg: "#07111e", colorNum: 0xf97316 };
    case "alarm":
      return { label: "ALARM", bg: "#ef4444", fg: "#ffffff", colorNum: 0xef4444 };
    case "comm_lost":
      return { label: "COMM LOST", bg: "#ea580c", fg: "#ffffff", colorNum: 0xf97316 };
    case "unknown":
    default:
      return { label: "UNKNOWN", bg: "#64748b", fg: "#ffffff", colorNum: 0x64748b };
  }
}

function formatStatusLabel(status: OperationalStatus): string {
  return getStatusVisualMeta(status).label;
}

function defaultStatusMessage(status: OperationalStatus): string {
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
      return "Telemetry status unknown";
  }
}

function formatAssetTypeLabel(assetType: InfraAssetType): string {
  return assetType
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function formatMountLabel(mount: PierInfraAsset["mount"]): string {
  switch (mount) {
    case "deck":
      return "Pier / Upland Deck";
    case "under_deck":
      return "Under-Deck Hanger";
    case "buried":
      return "Buried Subsurface";
    case "float":
      return "Tidal Float-Mounted";
    case "building":
      return "Building / Structure";
  }
}

function formatHeartbeatFreshness(
  lastHeartbeatAt: number,
  telemetryMode: PierInfraAsset["telemetryMode"],
  nowMs: number
): { text: string; stale: boolean } {
  if (telemetryMode === "manual") {
    const mins = Math.max(0, Math.floor((nowMs - lastHeartbeatAt) / 60_000));
    return {
      text: mins < 1 ? "Manual Log (Just now)" : `Manual Log (${mins}m ago)`,
      stale: false,
    };
  }
  const ageMs = Math.max(0, nowMs - lastHeartbeatAt);
  if (ageMs > HEARTBEAT_TIMEOUT_MS) {
    return { text: ">5m STALE", stale: true };
  }
  if (ageMs < 60_000) {
    return { text: "Just now", stale: false };
  }
  const mins = Math.floor(ageMs / 60_000);
  return { text: `${mins}m ago`, stale: false };
}

function isPointOnFixedPierXZ(xTown: number, zTown: number): boolean {
  const [xp, zp] = townXZToPierLocal(xTown, zTown);
  // T-Head
  if (xp >= -18 && xp <= 372 && zp >= 1216 && zp <= 1288) return true;
  // North Finger
  if (xp >= 78 && xp <= 358 && zp >= 936 && zp <= 960) return true;
  // South Finger
  if (xp >= 78 && xp <= 296 && zp >= 1096 && zp <= 1120) return true;
  // 16 MacMillan Wharf
  if (xp >= -104 && xp <= 6 && zp >= 894 && zp <= 992) return true;
  // Fixed Pier Shaft (Approach, Bumpout, Main)
  const s = approxStation(xp, zp, DEFAULT_CURVE);
  if (s >= -6 && s <= 1226) {
    const [xw, zw, h] = pierWestEdge(s, DEFAULT_CURVE);
    const eastOffset = (xp - xw) * Math.cos(h) - (zp - zw) * Math.sin(h);
    const width = s >= 558 && s <= 684 ? 76 : s >= 931 ? 81.67 : 56;
    if (eastOffset >= -5 && eastOffset <= width + 5) return true;
  }
  return false;
}

function buildTraceRibbonGeometry(
  pts: Array<[number, number, number]>,
  halfWidthFt: number
): THREE.BufferGeometry | null {
  if (pts.length < 2) return null;
  const n = pts.length;
  const lx = new Float64Array(n);
  const lz = new Float64Array(n);
  const rx = new Float64Array(n);
  const rz = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(n - 1, i + 1)];
    const dx = pNext[0] - pPrev[0];
    const dz = pNext[2] - pPrev[2];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const nx = -dz / len;
    const nz = dx / len;
    lx[i] = pts[i][0] - nx * halfWidthFt;
    lz[i] = pts[i][2] - nz * halfWidthFt;
    rx[i] = pts[i][0] + nx * halfWidthFt;
    rz[i] = pts[i][2] + nz * halfWidthFt;
  }

  const pos: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const y0 = pts[i][1];
    const y1 = pts[i + 1][1];
    pos.push(
      lx[i], y0, lz[i],
      rx[i], y0, rz[i],
      rx[i + 1], y1, rz[i + 1],
      lx[i], y0, lz[i],
      rx[i + 1], y1, rz[i + 1],
      lx[i + 1], y1, lz[i + 1]
    );
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function injectInfraAlertStyles(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById("infra-alerts-styles")) return;
  const style = document.createElement("style");
  style.id = "infra-alerts-styles";
  style.textContent = `
    .infra-alarm-badge .infra-badge-tag {
      font-family: var(--mono, monospace);
      font-size: 9px;
      font-weight: 800;
      padding: 1px 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.2);
      color: #fff;
    }
    .infra-alarm-badge.acked {
      opacity: 0.88;
      border-style: dashed;
    }
    body.board-mode .infra-alarm-badge .infra-badge-tag {
      font-size: 11px;
      padding: 2px 7px;
    }
    .infra-status-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .infra-ack-btn {
      background: rgba(239, 68, 68, 0.24) !important;
      border-color: rgba(248, 113, 113, 0.6) !important;
      color: #fee2e2 !important;
      padding: 3px 8px !important;
    }
    .infra-ack-btn:hover {
      background: rgba(239, 68, 68, 0.42) !important;
    }
    .infra-cascade-banner {
      background: rgba(245, 158, 11, 0.16);
      border: 1px solid rgba(245, 158, 11, 0.5);
      border-radius: 6px;
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      color: #fef3c7;
      font-size: 11px;
    }
    .infra-chip-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .insp-history-meta {
      display: flex;
      justify-content: space-between;
      gap: 6px;
      font-family: var(--mono, monospace);
      font-size: 9px;
      color: var(--muted, #8ca6c4);
      margin-bottom: 1px;
    }
  `;
  document.head.appendChild(style);
}

export class SimulatedInfraAdapter implements InfraFeedAdapter {
  readonly sourceName = "Simulated Pier SCADA Feed";
  readonly isLive = false;

  private timerId: number | null = null;
  private readonly getAssetsFn: () => PierInfraAsset[];
  private readonly faultedScenarioIds = new Set<string>();
  private readonly silencedIds = new Set<string>();

  constructor(getAssetsFn?: () => PierInfraAsset[]) {
    this.getAssetsFn = getAssetsFn ?? (() => []);
  }

  setScenarioFault(assetId: string, active: boolean): void {
    if (active) this.faultedScenarioIds.add(assetId);
    else this.faultedScenarioIds.delete(assetId);
  }

  setCommSilent(assetId: string, silent: boolean): void {
    if (silent) this.silencedIds.add(assetId);
    else this.silencedIds.delete(assetId);
  }

  clearAllScenarios(): void {
    this.faultedScenarioIds.clear();
    this.silencedIds.clear();
  }

  start(
    onUpdate: (updates: Array<Partial<InfraAssetRuntimeState> & { assetId: string }>) => void
  ): void {
    this.stop();
    if (typeof window === "undefined") return;
    this.timerId = window.setInterval(() => {
      const assets = this.getAssetsFn();
      const now = Date.now();
      const updates: Array<Partial<InfraAssetRuntimeState> & { assetId: string }> = [];

      for (const asset of assets) {
        if (asset.telemetryMode !== "auto" && asset.telemetryMode !== "hybrid") continue;
        if (this.silencedIds.has(asset.assetId)) continue;

        if (this.faultedScenarioIds.has(asset.assetId)) {
          // Keep faulted SCADA devices pulsing their heartbeat unless comm-silenced
          updates.push({
            assetId: asset.assetId,
            lastHeartbeatAt: now,
          });
          continue;
        }

        const jitter = this.sampleJitterMetrics(asset.assetType);
        updates.push({
          assetId: asset.assetId,
          status: "good",
          metrics: jitter,
          lastHeartbeatAt: now,
        });
      }

      if (updates.length > 0) {
        onUpdate(updates);
      }
    }, 6000);
  }

  stop(): void {
    if (this.timerId !== null && typeof window !== "undefined") {
      window.clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  getStatus(): InfraFeedStatus {
    return {
      mode: "simulated",
      sourceName: this.sourceName,
      isLive: false,
      endpointUrl: null,
      hasStaffToken: false,
      lastSyncAt: null,
      lastError: null,
    };
  }

  updateAsset(
    assetId: string,
    patch: Partial<InfraAssetRuntimeState> & { clearOverride?: boolean }
  ): void {
    if (patch.clearOverride || patch.status === "good") {
      this.faultedScenarioIds.delete(assetId);
      this.silencedIds.delete(assetId);
    } else if (patch.status === "comm_lost") {
      this.silencedIds.add(assetId);
    } else if (patch.status) {
      this.faultedScenarioIds.add(assetId);
    }
  }

  private sampleJitterMetrics(
    assetType: InfraAssetType
  ): Record<string, string | number | boolean> {
    const jitterInt = (base: number, span: number) =>
      Math.round(base + (Math.random() - 0.5) * span);
    switch (assetType) {
      case "switchgear":
        return {
          Voltage: `${jitterInt(480, 4)} V`,
          Load: `${jitterInt(142, 10)} A`,
          Breaker: "Closed",
        };
      case "substation":
        return {
          Voltage: `${jitterInt(480, 4)} V`,
          Load: `${jitterInt(64, 8)} A`,
          Breaker: "Closed",
        };
      case "panel":
        return {
          Voltage: `${jitterInt(480, 4)} V`,
          Load: `${jitterInt(38, 6)} A`,
          Breaker: "Closed",
        };
      case "pedestal":
        return {
          Voltage: `${jitterInt(240, 4)} V`,
          Load: `${jitterInt(18, 6)} A`,
          Breaker: "Closed",
        };
      case "elec_feeder":
        return {
          Voltage: `${jitterInt(480, 4)} V`,
          Load: `${jitterInt(96, 8)} A`,
          Breaker: "Closed",
        };
      case "ice_machine":
        return {
          Temp: `${jitterInt(18, 2)} °F`,
          Bin: "85%",
          Compressor: "Normal",
        };
      case "pump_vault": {
        const ww = (2.1 + (Math.random() - 0.5) * 0.2).toFixed(1);
        return {
          "Wet Well": `${ww} ft`,
          Pumps: "Standby",
          Seal: "OK",
        };
      }
      default:
        return getBaselineMetrics(assetType);
    }
  }
}

export function createInfraAlertsController(params: {
  sceneCtx: SceneContext;
  pierInfra: PierInfraController;
  inspector: InspectorController;
  getCtx: () => { datum: Datum; waterLevelNAVD88: number };
  onRequestXray: () => void;
  initialWaterLevelNAVD88?: number;
}): InfraAlertsController {
  const {
    sceneCtx,
    pierInfra,
    inspector,
    getCtx,
    onRequestXray,
    initialWaterLevelNAVD88,
  } = params;

  injectInfraAlertStyles();

  const statesById = new Map<string, InfraAssetRuntimeState>();
  const surgeRiskById = new Map<string, SurgeRiskInfo>();
  const changeListeners = new Set<() => void>();
  const scenarioFaultedIds = new Set<string>();
  let currentWaterLevelNAVD88 = initialWaterLevelNAVD88 ?? getCtx().waterLevelNAVD88;

  // Dedicated 3D overlay group (NO dynamic THREE.PointLights for Vibe S1 GPU safety)
  const alertsOverlayGroup = new THREE.Group();
  alertsOverlayGroup.name = "pier-infra-alerts-overlay";
  (alertsOverlayGroup.userData as ClickableUserData).noExport = true;
  sceneCtx.scene.add(alertsOverlayGroup);

  // Shared unit geometries to avoid buffer churn across rebuilds
  const unitInnerRingGeo = new THREE.RingGeometry(0.76, 1.0, 28);
  const unitOuterRingGeo = new THREE.RingGeometry(1.08, 1.26, 28);
  const unitDiscGeo = new THREE.CircleGeometry(0.72, 24);
  const beaconColumnGeo = new THREE.CylinderGeometry(1.1, 1.8, 34, 10);
  const beaconOctaGeo = new THREE.OctahedronGeometry(3.2, 0);

  const animatedBeacons: AnimatedBeaconEntry[] = [];
  const assetOverlayGroups: Array<{ assetId: string; group: THREE.Group }> = [];
  const customDisposableGeos: THREE.BufferGeometry[] = [];
  const customDisposableMats: THREE.Material[] = [];

  // Ground raycaster helper for buried/off-pier trace elevation
  const groundRaycaster = new THREE.Raycaster();
  const rayOrigin = new THREE.Vector3();
  const rayDown = new THREE.Vector3(0, -1, 0);

  // Dedicated HTML 3D badges overlay
  let badgesContainer: HTMLDivElement | null = null;
  if (typeof document !== "undefined" && document.body) {
    const existing = document.getElementById("infra-alarm-badges");
    if (existing instanceof HTMLDivElement) {
      badgesContainer = existing;
    } else {
      badgesContainer = document.createElement("div");
      badgesContainer.id = "infra-alarm-badges";
      badgesContainer.style.cssText =
        "position: fixed; inset: 0; pointer-events: none; z-index: 9; overflow: hidden;";
      document.body.appendChild(badgesContainer);
    }

    badgesContainer.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>(
        ".infra-alarm-badge"
      );
      const id = btn?.dataset.assetId;
      if (id) {
        focusAndInspectAsset(id);
      }
    });
  }

  const activeBadges: BadgeEntry[] = [];
  const projVec = new THREE.Vector3();
  const worldPosTmp = new THREE.Vector3();

  function loadPersistedOverrides(): Record<string, PersistedAssetOverride> {
    if (typeof window === "undefined") return {};
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed as Record<string, PersistedAssetOverride>;
    } catch {
      return {};
    }
  }

  function savePersistedOverrides(): void {
    if (typeof window === "undefined") return;
    try {
      const out: Record<string, PersistedAssetOverride> = {};
      for (const [assetId, st] of statesById.entries()) {
        if (st.manualOverride || st.manualNote || st.acknowledged) {
          out[assetId] = {
            status: st.status,
            manualOverride: st.manualOverride,
            manualNote: st.manualNote,
            message: st.message,
            acknowledged: st.acknowledged,
            acknowledgedBy: st.acknowledgedBy,
            updatedAt: st.updatedAt,
          };
        }
      }
      if (Object.keys(out).length === 0) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(out));
      }
    } catch {
      // Ignore storage quota / sandbox restrictions
    }
  }

  function clearPersistedOverrides(): void {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore storage restrictions
    }
  }

  function recordHistory(state: InfraAssetRuntimeState, entry: InfraEventEntry): void {
    state.history = [entry, ...state.history].slice(0, MAX_HISTORY_ENTRIES);
  }

  function createBaselineState(
    asset: PierInfraAsset,
    now: number,
    persisted?: PersistedAssetOverride
  ): InfraAssetRuntimeState {
    const base: InfraAssetRuntimeState = {
      assetId: asset.assetId,
      status: "good",
      metrics: getBaselineMetrics(asset.assetType),
      message: "Nominal operation",
      acknowledged: false,
      lastHeartbeatAt: now,
      updatedAt: now,
      manualOverride: false,
      history: [
        {
          timestampIso: new Date(now).toISOString(),
          status: "good",
          message: "Baseline telemetry initialized",
          actor: "System",
        },
      ],
    };

    if (persisted) {
      if (persisted.manualNote) base.manualNote = persisted.manualNote;
      if (typeof persisted.updatedAt === "number" && Number.isFinite(persisted.updatedAt)) {
        base.updatedAt = persisted.updatedAt;
      }
      if (persisted.manualOverride) {
        base.manualOverride = true;
        if (persisted.status) base.status = persisted.status;
        if (persisted.message) base.message = persisted.message;
        if (persisted.acknowledged) {
          base.acknowledged = true;
          base.acknowledgedBy = persisted.acknowledgedBy || "Harbormaster";
        }
        recordHistory(base, {
          timestampIso: new Date(base.updatedAt).toISOString(),
          status: base.status,
          message: base.manualNote
            ? `Restored override (${base.manualNote})`
            : `Restored persisted status: ${formatStatusLabel(base.status)}`,
          actor: "Operator",
        });
      }
    }

    return base;
  }

  function syncStatesWithAssets(): void {
    const assets = pierInfra.getAssets();
    const persisted = loadPersistedOverrides();
    const now = Date.now();
    const validIds = new Set<string>();

    for (const asset of assets) {
      validIds.add(asset.assetId);
      const existing = statesById.get(asset.assetId);
      if (!existing) {
        statesById.set(
          asset.assetId,
          createBaselineState(asset, now, persisted[asset.assetId])
        );
      } else if (existing.status === "good" && !existing.manualOverride) {
        // Refresh baseline metric shape in case assetType changed on re-import
        const baseKeys = Object.keys(getBaselineMetrics(asset.assetType));
        const hasAll = baseKeys.every((k) => k in existing.metrics);
        if (!hasAll) {
          existing.metrics = getBaselineMetrics(asset.assetType);
        }
      }
    }

    for (const oldId of Array.from(statesById.keys())) {
      if (!validIds.has(oldId)) {
        statesById.delete(oldId);
        surgeRiskById.delete(oldId);
        scenarioFaultedIds.delete(oldId);
      }
    }
  }

  function evaluateSurgeRisks(waterLevelNAVD88: number): void {
    currentWaterLevelNAVD88 = waterLevelNAVD88;
    surgeRiskById.clear();

    for (const asset of pierInfra.getAssets()) {
      if (asset.geometryKind !== "point") continue;
      if (asset.mount === "float") continue;
      if (
        asset.system !== "electrical" &&
        asset.system !== "ice" &&
        asset.system !== "mechanical"
      ) {
        continue;
      }

      const freeboardFt = asset.elevNavd88Ft - waterLevelNAVD88;
      const level: SurgeRiskInfo["level"] =
        freeboardFt <= 0 ? "submerged" : freeboardFt <= 2.0 ? "warning" : "safe";
      surgeRiskById.set(asset.assetId, {
        assetId: asset.assetId,
        level,
        freeboardFt,
      });
    }
  }

  function getCascadeParent(assetId: string): PierInfraAsset | null {
    const chain = pierInfra.getUpstreamChain(assetId);
    for (const ancestor of chain) {
      const st = statesById.get(ancestor.assetId);
      if (st && isHardFaultStatus(st.status)) {
        return ancestor;
      }
    }
    return null;
  }

  function getElevatedTraceY(
    x: number,
    yNavd88: number,
    z: number,
    asset: PierInfraAsset
  ): number {
    if (isPointOnFixedPierXZ(x, z)) {
      return toNavd88(17.2, "MLW");
    }

    const shoreGroup = sceneCtx.layers.getLayer("shore");
    if (shoreGroup && shoreGroup.children.length > 0) {
      rayOrigin.set(x, 450, z);
      groundRaycaster.set(rayOrigin, rayDown);
      const hits = groundRaycaster.intersectObjects(shoreGroup.children, true);
      if (hits.length > 0 && Number.isFinite(hits[0].point.y)) {
        return Math.max(hits[0].point.y + 1.2, yNavd88 + 1.2);
      }
    }

    const fallbackGround =
      asset.mount === "buried"
        ? yNavd88 + (asset.buryDepthFt > 0 ? asset.buryDepthFt : 4.5)
        : Math.max(yNavd88, toNavd88(16.0, "MLW"));
    return fallbackGround + 1.2;
  }

  function disposeOverlayVisuals(): void {
    while (alertsOverlayGroup.children.length > 0) {
      alertsOverlayGroup.remove(alertsOverlayGroup.children[0]);
    }
    for (const g of customDisposableGeos) {
      g.dispose();
    }
    for (const m of customDisposableMats) {
      m.dispose();
    }
    customDisposableGeos.length = 0;
    customDisposableMats.length = 0;
    animatedBeacons.length = 0;
    assetOverlayGroups.length = 0;

    if (badgesContainer) {
      badgesContainer.innerHTML = "";
    }
    activeBadges.length = 0;
  }

  function trackNoExport(obj: THREE.Object3D): void {
    (obj.userData as ClickableUserData).noExport = true;
  }

  function rebuildVisuals(): void {
    disposeOverlayVisuals();

    const layerVisible = sceneCtx.layers.isVisible("pierInfra");
    alertsOverlayGroup.visible = layerVisible;
    if (badgesContainer) {
      badgesContainer.style.display = layerVisible ? "block" : "none";
    }

    const assets = pierInfra.getAssets();
    const pierDeckTopNavd = toNavd88(17.2, "MLW");

    assets.forEach((asset, idx) => {
      const state = statesById.get(asset.assetId);
      if (!state) return;

      const cascadeParent = getCascadeParent(asset.assetId);
      const surgeRisk = surgeRiskById.get(asset.assetId) ?? null;

      const isAlarmOrComm = state.status === "alarm" || state.status === "comm_lost";
      const isNotWorking = state.status === "not_working";
      const isWarning = state.status === "warning";
      const isCascade = state.status === "good" && cascadeParent !== null;
      const isSurgeRisk =
        surgeRisk !== null &&
        (surgeRisk.level === "warning" || surgeRisk.level === "submerged");
      const isSubsurface = asset.mount === "under_deck" || asset.mount === "buried";

      // Clean healthy assets without surge risk or cascade get zero pulsing clutter
      if (state.status === "good" && !isCascade && !isSurgeRisk) {
        return;
      }

      const assetGroup = new THREE.Group();
      assetGroup.name = `infra-alert-${asset.assetId}`;
      trackNoExport(assetGroup);
      const assetObj = pierInfra.getAssetObject(asset.assetId);
      if (assetObj) {
        assetGroup.visible = assetObj.visible;
      }
      alertsOverlayGroup.add(assetGroup);
      assetOverlayGroups.push({ assetId: asset.assetId, group: assetGroup });

      const worldPos =
        pierInfra.getAssetWorldPosition(asset.assetId, new THREE.Vector3()) ??
        new THREE.Vector3(...asset.centerTown);

      const isFloatMounted = asset.mount === "float";
      const elevatedPointY = isSubsurface
        ? getElevatedTraceY(worldPos.x, worldPos.y, worldPos.z, asset)
        : worldPos.y + 0.35;
      const ringCenterY = isSubsurface ? elevatedPointY + 0.08 : worldPos.y + 0.35;

      // Determine primary highlight color
      let ringColor = 0xf59e0b;
      if (state.status === "alarm") ringColor = 0xef4444;
      else if (state.status === "comm_lost") ringColor = 0xf97316;
      else if (isNotWorking) ringColor = 0xf97316;
      else if (isWarning || isCascade) ringColor = 0xf59e0b;
      else if (isSurgeRisk && surgeRisk) {
        ringColor = surgeRisk.level === "submerged" ? 0xef4444 : 0xf59e0b;
      }

      // 1. Under-deck / buried elevated trace ribbons & risers
      if (isSubsurface && (state.status !== "good" || isCascade)) {
        const traceColor =
          state.status === "alarm"
            ? 0xef4444
            : isNotWorking || state.status === "comm_lost"
            ? 0xf97316
            : 0xf59e0b;

        if (asset.geometryKind === "line" && asset.townPoints.length >= 2) {
          const elevatedPts: Array<[number, number, number]> = asset.townPoints.map(
            ([px, py, pz]) => [px, getElevatedTraceY(px, py, pz, asset), pz]
          );
          const ribbonGeo = buildTraceRibbonGeometry(elevatedPts, 1.6);
          if (ribbonGeo) {
            const ribbonMat = new THREE.MeshBasicMaterial({
              color: traceColor,
              transparent: true,
              opacity: 0.72,
              side: THREE.DoubleSide,
              depthWrite: false,
            });
            const ribbonMesh = new THREE.Mesh(ribbonGeo, ribbonMat);
            ribbonMesh.renderOrder = 3;
            trackNoExport(ribbonMesh);
            assetGroup.add(ribbonMesh);
            customDisposableGeos.push(ribbonGeo);
            customDisposableMats.push(ribbonMat);
          }

          const linePts = elevatedPts.map(
            ([px, py, pz]) => new THREE.Vector3(px, py + 0.08, pz)
          );
          const centerLineGeo = new THREE.BufferGeometry().setFromPoints(linePts);
          const centerLineMat = new THREE.LineBasicMaterial({
            color: 0xffffff,
            transparent: true,
            opacity: 0.88,
          });
          const centerLine = new THREE.Line(centerLineGeo, centerLineMat);
          centerLine.renderOrder = 4;
          trackNoExport(centerLine);
          assetGroup.add(centerLine);
          customDisposableGeos.push(centerLineGeo);
          customDisposableMats.push(centerLineMat);
        } else if (asset.geometryKind === "point") {
          const surfY = isPointOnFixedPierXZ(worldPos.x, worldPos.z)
            ? pierDeckTopNavd
            : elevatedPointY;
          const riserPts = [
            new THREE.Vector3(worldPos.x, worldPos.y, worldPos.z),
            new THREE.Vector3(worldPos.x, surfY, worldPos.z),
          ];
          const riserGeo = new THREE.BufferGeometry().setFromPoints(riserPts);
          const riserMat = new THREE.LineBasicMaterial({
            color: traceColor,
            transparent: true,
            opacity: 0.9,
          });
          const riserLine = new THREE.Line(riserGeo, riserMat);
          trackNoExport(riserLine);
          assetGroup.add(riserLine);
          customDisposableGeos.push(riserGeo);
          customDisposableMats.push(riserMat);

          const discMat = new THREE.MeshBasicMaterial({
            color: traceColor,
            transparent: true,
            opacity: 0.36,
            side: THREE.DoubleSide,
            depthWrite: false,
          });
          const discRadius = Math.max(
            4.2,
            Math.max(asset.widthFt, asset.lengthFt) * 0.52
          );
          const discMesh = new THREE.Mesh(unitDiscGeo, discMat);
          discMesh.rotation.x = -Math.PI * 0.5;
          discMesh.position.set(worldPos.x, surfY + 0.04, worldPos.z);
          discMesh.scale.set(discRadius, discRadius, 1);
          discMesh.renderOrder = 3;
          trackNoExport(discMesh);
          assetGroup.add(discMesh);
          customDisposableMats.push(discMat);
        }
      }

      // 2. Per-asset marker group anchored at XZ (and Y for static, synced for floats)
      const markerGroup = new THREE.Group();
      markerGroup.position.set(worldPos.x, ringCenterY, worldPos.z);
      trackNoExport(markerGroup);
      assetGroup.add(markerGroup);

      const baseFootprintRadius =
        asset.geometryKind === "line"
          ? 7.5
          : Math.max(5.0, Math.max(asset.widthFt, asset.lengthFt) * 0.72);

      // Inner status / surge / cascade ring
      const innerRingMat = new THREE.MeshBasicMaterial({
        color: ringColor,
        transparent: true,
        opacity: isAlarmOrComm ? 0.9 : 0.8,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const innerRing = new THREE.Mesh(unitInnerRingGeo, innerRingMat);
      innerRing.rotation.x = -Math.PI * 0.5;
      innerRing.scale.set(baseFootprintRadius, baseFootprintRadius, 1);
      innerRing.renderOrder = 4;
      trackNoExport(innerRing);
      markerGroup.add(innerRing);
      customDisposableMats.push(innerRingMat);

      let outerRingMesh: THREE.Mesh | null = null;
      let outerRingMat: THREE.MeshBasicMaterial | null = null;
      let columnMat: THREE.MeshBasicMaterial | null = null;
      let octaMesh: THREE.Mesh | null = null;
      let octaBaseY = 0;

      // Secondary red/slate outer ring for not_working or submerged surge combo
      if (isNotWorking) {
        const slateRedMat = new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.75,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const outer = new THREE.Mesh(unitOuterRingGeo, slateRedMat);
        outer.rotation.x = -Math.PI * 0.5;
        outer.scale.set(baseFootprintRadius, baseFootprintRadius, 1);
        outer.renderOrder = 4;
        trackNoExport(outer);
        markerGroup.add(outer);
        customDisposableMats.push(slateRedMat);
      } else if (isSurgeRisk && surgeRisk?.level === "submerged" && (isWarning || isCascade)) {
        const surgeOuterMat = new THREE.MeshBasicMaterial({
          color: 0xef4444,
          transparent: true,
          opacity: 0.85,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const outer = new THREE.Mesh(unitOuterRingGeo, surgeOuterMat);
        outer.rotation.x = -Math.PI * 0.5;
        outer.scale.set(baseFootprintRadius * 1.15, baseFootprintRadius * 1.15, 1);
        outer.renderOrder = 4;
        trackNoExport(outer);
        markerGroup.add(outer);
        customDisposableMats.push(surgeOuterMat);
      }

      // 3. Alarm / Comm Lost vertical beacon column + pulsing outer ring + bobbing octahedron + HTML badge
      if (isAlarmOrComm) {
        outerRingMat = new THREE.MeshBasicMaterial({
          color: state.status === "comm_lost" ? 0xfb923c : 0xf87171,
          transparent: true,
          opacity: 0.82,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        outerRingMesh = new THREE.Mesh(unitOuterRingGeo, outerRingMat);
        outerRingMesh.rotation.x = -Math.PI * 0.5;
        outerRingMesh.scale.set(baseFootprintRadius * 1.2, baseFootprintRadius * 1.2, 1);
        outerRingMesh.renderOrder = 4;
        trackNoExport(outerRingMesh);
        markerGroup.add(outerRingMesh);
        customDisposableMats.push(outerRingMat);

        const colColor = state.status === "comm_lost" ? 0xf97316 : 0xef4444;
        columnMat = new THREE.MeshBasicMaterial({
          color: colColor,
          transparent: true,
          opacity: 0.28,
          side: THREE.DoubleSide,
          depthWrite: false,
        });
        const columnMesh = new THREE.Mesh(beaconColumnGeo, columnMat);
        // CylinderGeometry(1.1, 1.8, 34, 10) sits from y=0 to y=34 relative to markerGroup
        columnMesh.position.set(0, 17, 0);
        columnMesh.renderOrder = 5;
        trackNoExport(columnMesh);
        markerGroup.add(columnMesh);
        customDisposableMats.push(columnMat);

        const octaMat = new THREE.MeshBasicMaterial({
          color: state.status === "comm_lost" ? 0xfdba74 : 0xfca5a5,
          transparent: true,
          opacity: 0.94,
        });
        octaMesh = new THREE.Mesh(beaconOctaGeo, octaMat);
        octaBaseY = Math.max(38, asset.heightFt + 23);
        octaMesh.position.set(0, octaBaseY, 0);
        octaMesh.renderOrder = 6;
        trackNoExport(octaMesh);
        markerGroup.add(octaMesh);
        customDisposableMats.push(octaMat);

        animatedBeacons.push({
          assetId: asset.assetId,
          isFloatMounted,
          isSubsurface,
          baseWorldY: ringCenterY,
          columnHeightOffset: baseFootprintRadius,
          rootGroup: markerGroup,
          innerRingMat,
          outerRingMesh,
          outerRingMat,
          columnMat,
          octaMesh,
          octaBaseY,
          phase: idx * 0.85,
        });

        // HTML badge inside #infra-alarm-badges
        if (badgesContainer) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className =
            "infra-alarm-badge" +
            (state.status === "comm_lost" ? " comm-lost" : "") +
            (state.acknowledged ? " acked" : "");
          btn.dataset.assetId = asset.assetId;
          const tagLabel =
            state.status === "comm_lost"
              ? state.acknowledged
                ? "COMM ACK"
                : "COMM LOST"
              : state.acknowledged
              ? "ALARM ACK"
              : "ALARM";
          btn.innerHTML =
            `<span class="infra-badge-tag">${escapeHtml(tagLabel)}</span>` +
            `<span>${escapeHtml(asset.name)}</span>`;
          btn.style.display = "none";
          badgesContainer.appendChild(btn);

          activeBadges.push({
            assetId: asset.assetId,
            el: btn,
            anchorWorldPos: worldPos.clone(),
            verticalOffset: isSubsurface
              ? ringCenterY - worldPos.y + octaBaseY + 4
              : octaBaseY + 4,
            isFloatMounted,
          });
        }
      } else if (isFloatMounted) {
        // Still track float-mounted non-alarm markers so rings track tide smoothly
        animatedBeacons.push({
          assetId: asset.assetId,
          isFloatMounted: true,
          isSubsurface: false,
          baseWorldY: ringCenterY,
          columnHeightOffset: baseFootprintRadius,
          rootGroup: markerGroup,
          innerRingMat: null,
          outerRingMesh: null,
          outerRingMat: null,
          columnMat: null,
          octaMesh: null,
          octaBaseY: 0,
          phase: 0,
        });
      }
    });
  }

  function isInspectorEditing(): boolean {
    if (typeof document === "undefined") return false;
    const active = document.activeElement;
    const inspBody = document.getElementById("insp-body");
    if (!active || !inspBody || !inspBody.contains(active)) return false;
    return active.tagName === "INPUT" || active.tagName === "TEXTAREA";
  }

  function refreshInspectorIfInfraOpen(skipIfEditing = false): void {
    if (typeof document === "undefined") return;
    const panelEl = document.getElementById("inspector");
    if (!panelEl?.classList.contains("open")) return;
    const bodyEl = document.getElementById("insp-body");
    if (!bodyEl?.querySelector("[data-infra-asset-id]")) return;
    if (skipIfEditing && isInspectorEditing()) return;
    inspector.refresh(getCtx());
  }

  function emitChange(): void {
    for (const cb of changeListeners) {
      try {
        cb();
      } catch (err) {
        console.error("infraAlerts onChange listener failed:", err);
      }
    }
  }

  function evaluateWatchdog(nowMs = Date.now()): boolean {
    if (activeAdapter?.isLive) return false;

    let changed = false;
    for (const asset of pierInfra.getAssets()) {
      if (asset.telemetryMode !== "auto" && asset.telemetryMode !== "hybrid") continue;
      const state = statesById.get(asset.assetId);
      if (!state) continue;
      if (state.manualOverride) continue;
      if (state.status === "comm_lost") continue;

      if (nowMs - state.lastHeartbeatAt > HEARTBEAT_TIMEOUT_MS) {
        state.status = "comm_lost";
        state.message = "Heartbeat lost (>5m) — possible power or comm outage";
        state.acknowledged = false;
        state.acknowledgedBy = undefined;
        state.updatedAt = nowMs;
        recordHistory(state, {
          timestampIso: new Date(nowMs).toISOString(),
          status: "comm_lost",
          message: state.message,
          actor: "Watchdog",
        });
        changed = true;
      }
    }

    if (changed) {
      rebuildVisuals();
      refreshInspectorIfInfraOpen(true);
      emitChange();
    }
    return changed;
  }

  // Register Inspector handler for "pierInfra"
  inspector.registerHandler("pierInfra", (payload, ctx) => {
    const rawAsset = payload.customData as PierInfraAsset | undefined;
    if (!rawAsset) return null;
    const asset = pierInfra.getAssetById(rawAsset.assetId) ?? rawAsset;
    const state = getState(asset.assetId);
    const meta = getStatusVisualMeta(state.status);
    const cascadeParent = getCascadeParent(asset.assetId);
    const nowMs = Date.now();
    const feed = getFeedStatus();

    let feedBadgeLabel = "Simulated";
    let feedBadgeClass = "sim";
    if (feed.isLive) {
      if (feed.mode === "live_sse") {
        feedBadgeLabel = "Live Relay SSE";
        feedBadgeClass = "live";
      } else if (feed.mode === "live_poll") {
        feedBadgeLabel = "Live Polling";
        feedBadgeClass = "poll";
      } else if (feed.mode === "connecting") {
        feedBadgeLabel = "Relay Connecting";
        feedBadgeClass = "poll";
      } else {
        feedBadgeLabel = "Relay Error";
        feedBadgeClass = "err";
      }
    }

    const ackBtnHtml =
      (state.status === "alarm" || state.status === "comm_lost") && !state.acknowledged
        ? `<button type="button" class="mini-btn infra-ack-btn" data-infra-ack="${escapeHtml(asset.assetId)}">Acknowledge</button>`
        : state.acknowledged
        ? `<span style="font-size:10px;color:#86efac;font-family:var(--mono)">✓ ACK (${escapeHtml(state.acknowledgedBy || "Harbormaster")})</span>`
        : "";

    const overrideTagHtml = state.manualOverride
      ? ` <span style="font-size:9.5px;color:#fcd34d;font-family:var(--mono)">[MANUAL]</span>`
      : "";

    const clearOverrideBtnHtml = state.manualOverride
      ? `<button type="button" class="mini-btn" data-infra-clear-override="${escapeHtml(asset.assetId)}">Clear Override</button>`
      : "";

    let cascadeHtml = "";
    if (cascadeParent) {
      const parentState = getState(cascadeParent.assetId);
      const pLabel = formatStatusLabel(parentState.status);
      cascadeHtml = `
        <div class="infra-cascade-banner">
          <div><strong>Upstream Outage Cascade:</strong> ${escapeHtml(cascadeParent.name)} is <strong>${escapeHtml(pLabel)}</strong></div>
          <div class="insp-dep-chips"><button type="button" class="insp-dep-chip" data-infra-focus="${escapeHtml(cascadeParent.assetId)}">↗ Jump to ${escapeHtml(cascadeParent.name)}</button></div>
        </div>
      `;
    }

    // Tide / Surge Freeboard badge
    let surgeBadgeHtml: string;
    const activeElev = formatElev(asset.elevNavd88Ft, ctx.datum, 2);
    const mlwElev = convertElevation(asset.elevNavd88Ft, "MLW");
    const activeWater = formatElev(ctx.waterLevelNAVD88, ctx.datum, 2);

    if (asset.mount === "float") {
      const floatFb = Math.max(1.2, asset.elevMlwFt);
      surgeBadgeHtml =
        `<span class="rating-pill" style="background:#22c55e;color:#07111e">FLOAT (+${floatFb.toFixed(1)}' above WL)</span>` +
        `<div style="color:var(--muted);margin-top:3px">Rides dynamically with tide (Tide ${activeWater})</div>`;
    } else {
      const freeboardFt = asset.elevNavd88Ft - ctx.waterLevelNAVD88;
      let sBg = "#22c55e";
      let sFg = "#07111e";
      let sTxt = `SAFE (+${freeboardFt.toFixed(1)} ft freeboard)`;
      if (freeboardFt <= 0) {
        sBg = "#ef4444";
        sFg = "#ffffff";
        sTxt = `SUBMERGED (${freeboardFt.toFixed(1)} ft vs tide)`;
      } else if (freeboardFt <= 2.0) {
        sBg = "#f59e0b";
        sFg = "#07111e";
        sTxt = `SURGE WARNING (+${freeboardFt.toFixed(1)} ft freeboard)`;
      }
      surgeBadgeHtml =
        `<span class="rating-pill" style="background:${sBg};color:${sFg}">${sTxt}</span>` +
        `<div style="margin-top:3px"><strong>${activeElev}</strong> (${asset.elevNavd88Ft >= 0 ? "+" : ""}${asset.elevNavd88Ft.toFixed(2)}' NAVD88 / ${mlwElev >= 0 ? "+" : ""}${mlwElev.toFixed(2)}' MLW) vs Tide ${activeWater}</div>`;
    }

    // Live Metrics Grid + Heartbeat Freshness
    const metricEntries = Object.entries(state.metrics);
    const metricsGridHtml =
      metricEntries.length > 0
        ? `<div class="insp-metrics-grid">${metricEntries
            .map(
              ([k, v]) =>
                `<div class="insp-metric-card"><span class="insp-metric-lbl">${escapeHtml(k)}</span><strong class="insp-metric-val">${escapeHtml(String(v))}</strong></div>`
            )
            .join("")}</div>`
        : `<div style="color:var(--muted)">No live telemetry points</div>`;

    const hb = formatHeartbeatFreshness(
      state.lastHeartbeatAt,
      asset.telemetryMode,
      nowMs
    );
    const hbHtml = `<div style="margin-top:4px;font-family:var(--mono);font-size:10px;color:${
      hb.stale ? "#fca5a5" : "var(--muted)"
    }">Heartbeat: <strong>${escapeHtml(hb.text)}</strong> · Mode ${escapeHtml(
      asset.telemetryMode.toUpperCase()
    )}${asset.sensorId ? ` · <code>${escapeHtml(asset.sensorId)}</code>` : ""}</div>`;

    // Upstream & Downstream Dependency Chips
    const upstreamChain = pierInfra.getUpstreamChain(asset.assetId);
    const downstreamIds = pierInfra.getDownstreamIds(asset.assetId);

    const makeChipHtml = (target: PierInfraAsset): string => {
      const st = getState(target.assetId);
      const dotColor = getStatusVisualMeta(st.status).bg;
      return `<button type="button" class="insp-dep-chip" data-infra-focus="${escapeHtml(target.assetId)}"><span class="infra-chip-dot" style="background:${dotColor}"></span>${escapeHtml(target.name)}</button>`;
    };

    const upstreamChipsHtml =
      upstreamChain.length > 0
        ? `<div class="insp-dep-chips">${upstreamChain.map(makeChipHtml).join("")}</div>`
        : asset.upstreamId
        ? `<div style="color:var(--muted)">${escapeHtml(asset.upstreamId)} (Unlinked)</div>`
        : `<div style="color:var(--muted)">Root Source (No Upstream)</div>`;

    const downstreamChipsHtml =
      downstreamIds.length > 0
        ? `<div class="insp-dep-chips">${downstreamIds
            .map((id) => pierInfra.getAssetById(id))
            .filter((a): a is PierInfraAsset => Boolean(a))
            .map(makeChipHtml)
            .join("")}</div>`
        : `<div style="color:var(--muted)">Terminal Endpoint (No Downstream)</div>`;

    // Quick Manual Override + Note form + X-Ray button
    const xrayBtnHtml =
      asset.mount === "under_deck" || asset.mount === "buried"
        ? `<button type="button" class="action-btn" style="width:100%;margin-top:6px" data-infra-xray="${escapeHtml(asset.assetId)}">Inspect in X-Ray</button>`
        : "";

    // Custom extra keys outside the standard 19 keys
    const extraPropEntries = Object.entries(asset.rawProperties).filter(
      ([k, v]) =>
        !STANDARD_INFRA_KEYS.has(k) &&
        v !== undefined &&
        v !== null &&
        String(v).trim() !== ""
    );
    const extraSpecsHtml =
      extraPropEntries.length > 0
        ? `<div style="margin-top:4px;font-size:10.5px;color:var(--muted)">${extraPropEntries
            .map(
              ([k, v]) =>
                `<div><code>${escapeHtml(k)}</code>: ${escapeHtml(String(v))}</div>`
            )
            .join("")}</div>`
        : "";

    const dimsHtml =
      asset.geometryKind === "line"
        ? `${Math.round(asset.lengthFt).toLocaleString()} ft length · ${asset.diameterIn}" diameter`
        : `${asset.widthFt.toFixed(1)}' W × ${asset.lengthFt.toFixed(1)}' L × ${asset.heightFt.toFixed(1)}' H`;

    // Event Log
    const historyHtml =
      state.history.length > 0
        ? `<div class="insp-history-list">${state.history
            .map((ev) => {
              const evColor = getStatusVisualMeta(ev.status).bg;
              const tLabel = new Date(ev.timestampIso).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
                second: "2-digit",
              });
              return `
                <div class="insp-history-item" style="border-left:2.5px solid ${evColor}">
                  <div class="insp-history-meta"><span>${escapeHtml(formatStatusLabel(ev.status))} · ${escapeHtml(ev.actor)}</span><span>${escapeHtml(tLabel)}</span></div>
                  <div>${escapeHtml(ev.message)}</div>
                </div>
              `;
            })
            .join("")}</div>`
        : `<div style="color:var(--muted)">No events recorded</div>`;

    return {
      title: asset.name,
      html: `
        <div class="infra-insp-root" data-infra-asset-id="${escapeHtml(asset.assetId)}" style="display:flex;flex-direction:column;gap:8px">
          <div class="insp-row">
            <div class="insp-lbl" style="display:flex;align-items:center;justify-content:space-between;gap:6px">
              <span>Operational Status</span>
              <span class="infra-feed-badge ${feedBadgeClass}" title="${escapeHtml(feed.sourceName)}">${escapeHtml(feedBadgeLabel)}</span>
            </div>
            <div class="infra-status-bar">
              <span><span class="rating-pill" style="background:${meta.bg};color:${meta.fg}">${escapeHtml(meta.label)}</span>${overrideTagHtml}</span>
              ${ackBtnHtml}
            </div>
            <div style="margin-top:4px;color:var(--text)">${escapeHtml(state.message)}</div>
            ${state.manualNote ? `<div style="margin-top:3px;color:#fde68a;font-size:10.5px">Note: ${escapeHtml(state.manualNote)}</div>` : ""}
          </div>

          ${cascadeHtml}

          <div class="insp-row">
            <div class="insp-lbl">Tide / Surge Freeboard</div>
            <div>${surgeBadgeHtml}</div>
          </div>

          <div class="insp-row">
            <div class="insp-lbl">Live Metrics &amp; Telemetry</div>
            ${metricsGridHtml}
            ${hbHtml}
          </div>

          <div class="insp-row">
            <div class="insp-lbl">Upstream Dependencies</div>
            ${upstreamChipsHtml}
            <div class="insp-lbl" style="margin-top:6px">Downstream Dependencies (${downstreamIds.length})</div>
            ${downstreamChipsHtml}
          </div>

          <div class="insp-row">
            <div class="insp-lbl" style="display:flex;align-items:center;justify-content:space-between;gap:6px">
              <span>Manual Override &amp; Field Note</span>
              ${clearOverrideBtnHtml}
            </div>
            <div class="insp-status-btns">
              <button type="button" class="${state.status === "good" ? "active" : ""}" data-infra-set-status="good" data-asset-id="${escapeHtml(asset.assetId)}">Good</button>
              <button type="button" class="${state.status === "warning" ? "active" : ""}" data-infra-set-status="warning" data-asset-id="${escapeHtml(asset.assetId)}">Warning</button>
              <button type="button" class="${state.status === "not_working" ? "active" : ""}" data-infra-set-status="not_working" data-asset-id="${escapeHtml(asset.assetId)}">Not Working</button>
              <button type="button" class="${state.status === "alarm" ? "active" : ""}" data-infra-set-status="alarm" data-asset-id="${escapeHtml(asset.assetId)}">Alarm</button>
            </div>
            <form class="insp-note-row" data-infra-note-form="${escapeHtml(asset.assetId)}">
              <input type="text" name="note" value="${escapeHtml(state.manualNote ?? "")}" placeholder="Field inspection note…">
              <button type="submit" class="mini-btn">Save</button>
            </form>
            ${xrayBtnHtml}
          </div>

          <div class="insp-row">
            <div class="insp-lbl">GIS &amp; Engineering Specs</div>
            <div><code>${escapeHtml(asset.assetId)}</code> · <strong>${escapeHtml(asset.system.toUpperCase())}</strong> (${escapeHtml(formatAssetTypeLabel(asset.assetType))})</div>
            <div>Mount: <strong>${escapeHtml(formatMountLabel(asset.mount))}</strong>${asset.floatGroupId ? ` (${escapeHtml(asset.floatGroupId)})` : ""}${asset.mount === "buried" ? ` · Bury ${asset.buryDepthFt.toFixed(1)} ft` : ""}</div>
            <div>Dims: ${dimsHtml} · As-Built: <strong>${escapeHtml(asset.asBuiltRef || "N/A")}</strong></div>
            ${asset.notes ? `<div style="margin-top:2px;color:var(--muted)">${escapeHtml(asset.notes)}</div>` : ""}
            ${extraSpecsHtml}
            <div style="margin-top:3px;color:var(--muted)">${escapeHtml(asset.source)}</div>
            ${formatCoordBlock(asset.centerTown[0], asset.centerTown[2])}
          </div>

          <div class="insp-row" style="border-bottom:none;padding-bottom:0">
            <div class="insp-lbl">Recent Event Log (${state.history.length})</div>
            ${historyHtml}
          </div>
        </div>
      `,
    };
  });

  // Attach ONE delegated click + submit listener on #insp-body
  if (typeof document !== "undefined") {
    const inspBody = document.getElementById("insp-body");
    if (inspBody) {
      inspBody.addEventListener("click", (e) => {
        const target = e.target as HTMLElement | null;
        if (!target) return;

        const rootEl = target.closest<HTMLElement>("[data-infra-asset-id]");
        const fallbackAssetId = rootEl?.dataset.infraAssetId;

        const statusBtn = target.closest<HTMLElement>("[data-infra-set-status]");
        if (statusBtn) {
          const status = statusBtn.dataset.infraSetStatus as OperationalStatus | undefined;
          const assetId = statusBtn.dataset.assetId || fallbackAssetId;
          if (status && assetId) {
            setManualStatus(assetId, status);
          }
          return;
        }

        const clearBtn = target.closest<HTMLElement>("[data-infra-clear-override]");
        if (clearBtn) {
          const assetId = clearBtn.dataset.infraClearOverride || fallbackAssetId;
          if (assetId) {
            clearManualOverride(assetId);
          }
          return;
        }

        const ackBtn = target.closest<HTMLElement>("[data-infra-ack]");
        if (ackBtn) {
          const assetId = ackBtn.dataset.infraAck || fallbackAssetId;
          if (assetId) {
            acknowledgeAlarm(assetId);
          }
          return;
        }

        const focusBtn = target.closest<HTMLElement>("[data-infra-focus]");
        if (focusBtn) {
          const targetId = focusBtn.dataset.infraFocus;
          if (targetId) {
            focusAndInspectAsset(targetId);
          }
          return;
        }

        const xrayBtn = target.closest<HTMLElement>("[data-infra-xray]");
        if (xrayBtn) {
          onRequestXray();
        }
      });

      inspBody.addEventListener("submit", (e) => {
        const form = (e.target as HTMLElement | null)?.closest<HTMLFormElement>(
          "[data-infra-note-form]"
        );
        if (!form) return;
        e.preventDefault();
        const rootEl = form.closest<HTMLElement>("[data-infra-asset-id]");
        const assetId = form.dataset.infraNoteForm || rootEl?.dataset.infraAssetId;
        if (!assetId) return;
        const input = form.querySelector<HTMLInputElement>('input[name="note"]');
        const noteText = input ? input.value.trim() : "";
        const cur = getState(assetId);
        setManualStatus(assetId, cur.status, noteText);
      });
    }
  }

  let activeAdapter: InfraFeedAdapter | null = null;
  let activeStatusUnsub: (() => void) | null = null;
  let activeStaffActor = "Harbormaster";
  const defaultSimAdapter = new SimulatedInfraAdapter(() => pierInfra.getAssets());

  function areMetricsEqual(
    a: Record<string, string | number | boolean>,
    b: Record<string, string | number | boolean>
  ): boolean {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (a[k] !== b[k]) return false;
    }
    return true;
  }

  function handleAdapterUpdates(
    updates: Array<
      Partial<InfraAssetRuntimeState> & {
        assetId: string;
        authoritative?: boolean;
      }
    >
  ): void {
    const now = Date.now();
    let visualChanged = false;
    let stateChanged = false;

    for (const patch of updates) {
      const state = statesById.get(patch.assetId);
      const asset = pierInfra.getAssetById(patch.assetId);
      if (!state || !asset) continue;

      const isAuthoritative = Boolean(patch.authoritative || activeAdapter?.isLive);
      if (!isAuthoritative && state.manualOverride) continue;

      if (patch.lastHeartbeatAt !== undefined) {
        if (patch.lastHeartbeatAt !== state.lastHeartbeatAt) {
          state.lastHeartbeatAt = patch.lastHeartbeatAt;
          stateChanged = true;
        }
      } else if (patch.status !== "comm_lost") {
        state.lastHeartbeatAt = now;
      }

      if (isAuthoritative) {
        if (
          patch.manualOverride !== undefined &&
          patch.manualOverride !== state.manualOverride
        ) {
          state.manualOverride = patch.manualOverride;
          stateChanged = true;
        }

        if ("manualNote" in patch) {
          const nextNote =
            typeof patch.manualNote === "string" && patch.manualNote.trim().length > 0
              ? patch.manualNote.trim()
              : undefined;
          if (nextNote !== state.manualNote) {
            state.manualNote = nextNote;
            stateChanged = true;
          }
        } else if (patch.manualOverride === false && state.manualNote !== undefined) {
          state.manualNote = undefined;
          stateChanged = true;
        }
      }

      // Prevent non-live simulated jitter ticks from clearing active scenario faults
      const isSimHealthyTick =
        activeAdapter &&
        !activeAdapter.isLive &&
        scenarioFaultedIds.has(patch.assetId) &&
        (patch.status === undefined || patch.status === "good");

      if (!isSimHealthyTick) {
        if (patch.metrics) {
          const mergedMetrics = { ...state.metrics, ...patch.metrics };
          if (!areMetricsEqual(state.metrics, mergedMetrics)) {
            state.metrics = mergedMetrics;
            stateChanged = true;
          }
        }

        if (patch.status !== undefined && patch.status !== state.status) {
          state.status = patch.status;
          state.acknowledged = patch.acknowledged ?? false;
          if (!state.acknowledged) {
            state.acknowledgedBy = undefined;
          } else if (patch.acknowledgedBy) {
            state.acknowledgedBy = patch.acknowledgedBy;
          } else if (isAuthoritative) {
            state.acknowledgedBy = state.acknowledgedBy || "Harbormaster";
          }
          state.message = patch.message ?? defaultStatusMessage(patch.status);
          if (!isAuthoritative || !Array.isArray(patch.history)) {
            recordHistory(state, {
              timestampIso: new Date(now).toISOString(),
              status: patch.status,
              message: state.message,
              actor: activeAdapter?.sourceName ?? "Telemetry",
            });
          }
          visualChanged = true;
          stateChanged = true;
        } else {
          if (
            isAuthoritative &&
            patch.acknowledged !== undefined &&
            patch.acknowledged !== state.acknowledged
          ) {
            state.acknowledged = patch.acknowledged;
            state.acknowledgedBy = state.acknowledged
              ? patch.acknowledgedBy || state.acknowledgedBy || "Harbormaster"
              : undefined;
            visualChanged = true;
            stateChanged = true;
          } else if (
            isAuthoritative &&
            state.acknowledged &&
            patch.acknowledgedBy !== undefined &&
            patch.acknowledgedBy !== state.acknowledgedBy
          ) {
            state.acknowledgedBy = patch.acknowledgedBy || undefined;
            stateChanged = true;
          }

          if (patch.message !== undefined && patch.message !== state.message) {
            state.message = patch.message;
            stateChanged = true;
          }
        }

        if (isAuthoritative && Array.isArray(patch.history)) {
          const nextHistory = patch.history
            .slice(0, MAX_HISTORY_ENTRIES)
            .map((h) => ({ ...h }));
          const changedHistory =
            nextHistory.length !== state.history.length ||
            nextHistory.some(
              (h, idx) =>
                h.timestampIso !== state.history[idx]?.timestampIso ||
                h.status !== state.history[idx]?.status ||
                h.message !== state.history[idx]?.message ||
                h.actor !== state.history[idx]?.actor
            );
          if (changedHistory) {
            state.history = nextHistory;
            stateChanged = true;
          }
        }
      } else {
        stateChanged = true;
      }

      if (patch.updatedAt !== undefined) {
        if (patch.updatedAt !== state.updatedAt) {
          state.updatedAt = patch.updatedAt;
          stateChanged = true;
        }
      } else if (!isAuthoritative || stateChanged) {
        state.updatedAt = now;
      }
    }

    if (visualChanged) {
      rebuildVisuals();
    }
    if (visualChanged || stateChanged) {
      refreshInspectorIfInfraOpen(true);
      emitChange();
    }
  }

  function getFeedStatus(): InfraFeedStatus {
    if (activeAdapter?.getStatus) {
      return { ...activeAdapter.getStatus() };
    }
    if (activeAdapter) {
      return {
        mode: activeAdapter.isLive ? "live_sse" : "simulated",
        sourceName: activeAdapter.sourceName,
        isLive: activeAdapter.isLive,
        endpointUrl: null,
        hasStaffToken: false,
        lastSyncAt: null,
        lastError: null,
      };
    }
    return defaultSimAdapter.getStatus();
  }

  function setAdapter(adapter: InfraFeedAdapter): void {
    activeStatusUnsub?.();
    activeStatusUnsub = null;
    activeAdapter?.stop?.();
    activeAdapter = adapter;
    if (adapter.onStatusChange) {
      activeStatusUnsub = adapter.onStatusChange(() => {
        refreshInspectorIfInfraOpen(true);
        emitChange();
      });
    }
    activeAdapter.start?.(handleAdapterUpdates);
    refreshInspectorIfInfraOpen(true);
    emitChange();
  }

  function getState(assetId: string): InfraAssetRuntimeState {
    const found = statesById.get(assetId);
    if (!found) {
      return {
        assetId,
        status: "unknown",
        metrics: {},
        message: "Asset not found in registry",
        acknowledged: false,
        lastHeartbeatAt: 0,
        updatedAt: 0,
        manualOverride: false,
        history: [],
      };
    }
    return {
      ...found,
      metrics: { ...found.metrics },
      history: found.history.map((h) => ({ ...h })),
    };
  }

  function getAllStates(): InfraAssetRuntimeState[] {
    return pierInfra.getAssets().map((a) => getState(a.assetId));
  }

  function getSurgeRisk(assetId: string): SurgeRiskInfo | null {
    const info = surgeRiskById.get(assetId);
    return info ? { ...info } : null;
  }

  function getAllSurgeRisks(): SurgeRiskInfo[] {
    return Array.from(surgeRiskById.values()).map((r) => ({ ...r }));
  }

  function getSummary(): AlertsSummary {
    const assets = pierInfra.getAssets();
    let goodCount = 0;
    let warningCount = 0;
    let notWorkingCount = 0;
    let alarmCount = 0;
    let commLostCount = 0;
    let cascadeCount = 0;
    let surgeRiskCount = 0;
    let unacknowledgedCount = 0;

    for (const asset of assets) {
      const state = statesById.get(asset.assetId);
      const status = state?.status ?? "good";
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

      if (status === "good" && getCascadeParent(asset.assetId) !== null) {
        cascadeCount++;
      }

      const sr = surgeRiskById.get(asset.assetId);
      if (sr && (sr.level === "warning" || sr.level === "submerged")) {
        surgeRiskCount++;
      }

      if ((status === "alarm" || status === "comm_lost") && !state?.acknowledged) {
        unacknowledgedCount++;
      }
    }

    return {
      total: assets.length,
      goodCount,
      warningCount,
      notWorkingCount,
      alarmCount,
      commLostCount,
      cascadeCount,
      surgeRiskCount,
      unacknowledgedCount,
    };
  }

  function setManualStatus(
    assetId: string,
    status: OperationalStatus,
    note?: string
  ): void {
    const asset = pierInfra.getAssetById(assetId);
    const state = statesById.get(assetId);
    if (!asset || !state) return;

    const now = Date.now();
    const prevStatus = state.status;
    state.status = status;
    state.manualOverride = true;

    if (note !== undefined) {
      const trimmed = note.trim();
      state.manualNote = trimmed.length > 0 ? trimmed : undefined;
    }

    if (status === "good") {
      state.acknowledged = false;
      state.acknowledgedBy = undefined;
      state.lastHeartbeatAt = now;
      state.metrics = getBaselineMetrics(asset.assetType);
      scenarioFaultedIds.delete(assetId);
      defaultSimAdapter.setScenarioFault(assetId, false);
      defaultSimAdapter.setCommSilent(assetId, false);
      state.message = state.manualNote
        ? `Nominal (${state.manualNote})`
        : "Manual override: Nominal operation";
    } else {
      if (status !== prevStatus) {
        state.acknowledged = false;
        state.acknowledgedBy = undefined;
      }
      state.message = state.manualNote
        ? state.manualNote
        : `Manual override: ${formatStatusLabel(status)}`;
    }

    state.updatedAt = now;
    recordHistory(state, {
      timestampIso: new Date(now).toISOString(),
      status,
      message: state.message,
      actor: activeAdapter?.isLive ? activeStaffActor : "Operator",
    });

    if (!activeAdapter?.isLive) {
      savePersistedOverrides();
    }
    try {
      void Promise.resolve(
        activeAdapter?.updateAsset?.(assetId, {
          status: state.status,
          manualOverride: state.manualOverride,
          manualNote: note !== undefined ? (state.manualNote ?? "") : state.manualNote,
          message: state.message,
          acknowledged: state.acknowledged,
          acknowledgedBy: state.acknowledgedBy,
          updatedAt: now,
        })
      ).catch(() => {});
    } catch {
      // Ignore adapter writeback errors
    }

    rebuildVisuals();
    refreshInspectorIfInfraOpen(false);
    emitChange();
  }

  function clearManualOverride(assetId: string): void {
    const asset = pierInfra.getAssetById(assetId);
    const state = statesById.get(assetId);
    if (!asset || !state) return;

    const now = Date.now();
    state.manualOverride = false;
    state.manualNote = undefined;
    state.updatedAt = now;

    if (!activeAdapter?.isLive) {
      state.status = "good";
      state.acknowledged = false;
      state.acknowledgedBy = undefined;
      state.lastHeartbeatAt = now;
      state.metrics = getBaselineMetrics(asset.assetType);
      state.message = "Nominal operation";
      scenarioFaultedIds.delete(assetId);
      defaultSimAdapter.setScenarioFault(assetId, false);
      defaultSimAdapter.setCommSilent(assetId, false);
      recordHistory(state, {
        timestampIso: new Date(now).toISOString(),
        status: "good",
        message: "Manual override cleared — returned to simulated telemetry",
        actor: "Operator",
      });
      savePersistedOverrides();
    } else {
      recordHistory(state, {
        timestampIso: new Date(now).toISOString(),
        status: state.status,
        message: "Manual override cleared — returning to live telemetry",
        actor: activeStaffActor,
      });
    }

    try {
      void Promise.resolve(
        activeAdapter?.updateAsset?.(assetId, {
          clearOverride: true,
          manualOverride: false,
          manualNote: undefined,
          updatedAt: now,
        })
      ).catch(() => {});
    } catch {
      // Ignore adapter writeback errors
    }

    rebuildVisuals();
    refreshInspectorIfInfraOpen(false);
    emitChange();
  }

  function acknowledgeAlarm(assetId: string, actor?: string): void {
    const state = statesById.get(assetId);
    if (!state) return;

    const now = Date.now();
    const cleanActor = (actor ?? activeStaffActor).trim() || "Harbormaster";
    state.acknowledged = true;
    state.acknowledgedBy = cleanActor;
    state.updatedAt = now;

    recordHistory(state, {
      timestampIso: new Date(now).toISOString(),
      status: state.status,
      message: `Alarm acknowledged by ${cleanActor}`,
      actor: cleanActor,
    });

    if (!activeAdapter?.isLive) {
      savePersistedOverrides();
    }
    try {
      void Promise.resolve(
        activeAdapter?.updateAsset?.(assetId, {
          acknowledged: true,
          acknowledgedBy: cleanActor,
          updatedAt: now,
        })
      ).catch(() => {});
    } catch {
      // Ignore adapter writeback errors
    }

    rebuildVisuals();
    refreshInspectorIfInfraOpen(false);
    emitChange();
  }

  function connectLiveRelay(cfg: RelayClientConfig): void {
    activeStaffActor = cfg.staffActor?.trim() || "Harbormaster";
    scenarioFaultedIds.clear();
    defaultSimAdapter.clearAllScenarios();
    const liveAdapter = new LiveInfraAdapter(cfg);
    setAdapter(liveAdapter);
  }

  function disconnectLiveRelay(): void {
    activeStaffActor = "Harbormaster";
    scenarioFaultedIds.clear();
    defaultSimAdapter.clearAllScenarios();

    const persisted = loadPersistedOverrides();
    const now = Date.now();
    statesById.clear();
    for (const asset of pierInfra.getAssets()) {
      statesById.set(
        asset.assetId,
        createBaselineState(asset, now, persisted[asset.assetId])
      );
    }

    rebuildVisuals();
    setAdapter(defaultSimAdapter);
  }

  function setSimulatedMode(): void {
    disconnectLiveRelay();
  }

  function applyScenarioFault(
    assetId: string,
    status: OperationalStatus,
    message: string,
    metrics: Record<string, string | number | boolean>
  ): void {
    const state = statesById.get(assetId);
    if (!state) return;
    const now = Date.now();
    state.status = status;
    state.message = message;
    state.metrics = { ...metrics };
    state.acknowledged = false;
    state.acknowledgedBy = undefined;
    state.manualOverride = false;
    state.lastHeartbeatAt = now;
    state.updatedAt = now;

    scenarioFaultedIds.add(assetId);
    defaultSimAdapter.setCommSilent(assetId, false);
    defaultSimAdapter.setScenarioFault(assetId, true);

    recordHistory(state, {
      timestampIso: new Date(now).toISOString(),
      status,
      message,
      actor: "Fault Simulator",
    });
  }

  function triggerScenario(scenario: FaultScenarioId): void {
    const now = Date.now();

    switch (scenario) {
      case "trip_thead_panel":
        applyScenarioFault(
          "elec-panel-thead",
          "alarm",
          "Main Breaker Tripped — Phase B Ground Fault",
          { Voltage: "0 V", Load: "0 A", Breaker: "TRIPPED" }
        );
        break;

      case "ice_machine_fault":
        applyScenarioFault(
          "ice-machine-thead",
          "alarm",
          "High Condenser Head Pressure — Ice Production Halted",
          { Temp: "39 °F", Bin: "22%", Compressor: "FAULT" }
        );
        break;

      case "water_main_shutoff":
        applyScenarioFault(
          "water-valve-approach",
          "not_working",
          "Main Approach Shutoff Closed for Leak Isolation",
          { Position: "CLOSED", Downstream: "ISOLATED" }
        );
        break;

      case "sewer_high_level":
        applyScenarioFault(
          "sewer-vault-headworks",
          "alarm",
          "Wet Well High-Water Float Switch Active",
          { "Wet Well": "6.8 ft", Pumps: "LAG ALARM", Seal: "CHECK" }
        );
        break;

      case "comm_loss_panel": {
        const st = statesById.get("elec-switchgear-approach");
        if (st) {
          st.manualOverride = false;
          st.acknowledged = false;
          st.acknowledgedBy = undefined;
          st.status = "good";
          st.lastHeartbeatAt = now - 360_000;
          st.updatedAt = now;
          scenarioFaultedIds.add("elec-switchgear-approach");
          defaultSimAdapter.setCommSilent("elec-switchgear-approach", true);
          evaluateWatchdog(now);
          return;
        }
        break;
      }

      case "reset_all": {
        clearPersistedOverrides();
        scenarioFaultedIds.clear();
        defaultSimAdapter.clearAllScenarios();
        for (const asset of pierInfra.getAssets()) {
          const st = statesById.get(asset.assetId);
          if (!st) continue;
          st.status = "good";
          st.metrics = getBaselineMetrics(asset.assetType);
          st.message = "Nominal operation";
          st.acknowledged = false;
          st.acknowledgedBy = undefined;
          st.lastHeartbeatAt = now;
          st.updatedAt = now;
          st.manualOverride = false;
          st.manualNote = undefined;
          st.history = [
            {
              timestampIso: new Date(now).toISOString(),
              status: "good",
              message: "All systems reset to baseline nominal state",
              actor: "Operator",
            },
          ];
        }
        break;
      }
    }

    rebuildVisuals();
    refreshInspectorIfInfraOpen(false);
    emitChange();
  }

  function onTideChanged(waterLevelNAVD88: number): void {
    evaluateSurgeRisks(waterLevelNAVD88);
    rebuildVisuals();
    refreshInspectorIfInfraOpen(true);
    emitChange();
  }

  function focusAndInspectAsset(assetId: string): boolean {
    const asset = pierInfra.getAssetById(assetId);
    if (!asset) return false;

    pierInfra.setVisible(true);
    const pos =
      pierInfra.getAssetWorldPosition(assetId, new THREE.Vector3()) ??
      new THREE.Vector3(...asset.centerTown);

    sceneCtx.controls.tTarget.copy(pos);
    sceneCtx.controls.tRadius = asset.geometryKind === "line" ? 260 : 175;
    if (sceneCtx.controls.tPhi < 0.35 || sceneCtx.controls.tPhi > 1.32) {
      sceneCtx.controls.tPhi = 1.04;
    }

    if (typeof document !== "undefined") {
      document
        .querySelectorAll<HTMLElement>("#cam-pills .pill, #board-views-popover [data-cam]")
        .forEach((b) => b.classList.remove("active"));
    }

    inspector.open({ inspKey: "pierInfra", customData: asset }, getCtx());
    return true;
  }

  function openAssetFromUrlParam(): boolean {
    if (typeof window === "undefined") return false;
    const raw = new URLSearchParams(window.location.search).get("asset");
    const assetId = raw?.trim();
    if (!assetId) return false;
    return focusAndInspectAsset(assetId);
  }

  function update(tSec: number): void {
    evaluateWatchdog(Date.now());

    const layerVisible = sceneCtx.layers.isVisible("pierInfra");
    alertsOverlayGroup.visible = layerVisible;
    if (badgesContainer) {
      badgesContainer.style.display = layerVisible ? "block" : "none";
    }
    if (!layerVisible) return;

    for (const entry of assetOverlayGroups) {
      const obj = pierInfra.getAssetObject(entry.assetId);
      if (obj) {
        entry.group.visible = obj.visible;
      }
    }

    // Animate 3D rings, beacon columns, octahedra, and float positions
    for (const b of animatedBeacons) {
      if (b.isFloatMounted) {
        const wPos = pierInfra.getAssetWorldPosition(b.assetId, worldPosTmp);
        if (wPos) {
          b.rootGroup.position.set(wPos.x, wPos.y + 0.35, wPos.z);
        }
      }

      const pulse = 0.5 + 0.5 * Math.sin(tSec * 4.4 + b.phase);
      if (b.innerRingMat) {
        b.innerRingMat.opacity = 0.65 + 0.3 * pulse;
      }
      if (b.outerRingMesh && b.outerRingMat) {
        const s = b.columnHeightOffset * (1.12 + 0.32 * pulse);
        b.outerRingMesh.scale.set(s, s, 1);
        b.outerRingMat.opacity = 0.85 * (1 - 0.55 * pulse);
      }
      if (b.columnMat) {
        b.columnMat.opacity = 0.18 + 0.16 * pulse;
      }
      if (b.octaMesh) {
        b.octaMesh.position.y = b.octaBaseY + Math.sin(tSec * 3.2 + b.phase) * 1.6;
        b.octaMesh.rotation.y = tSec * 1.6;
      }
    }

    // Project HTML alarm badges to viewport coordinates
    if (badgesContainer && activeBadges.length > 0 && typeof window !== "undefined") {
      const w = window.innerWidth;
      const h = window.innerHeight;
      for (const badge of activeBadges) {
        const obj = pierInfra.getAssetObject(badge.assetId);
        if (obj && !obj.visible) {
          badge.el.style.display = "none";
          continue;
        }

        const curPos =
          pierInfra.getAssetWorldPosition(badge.assetId, worldPosTmp) ??
          badge.anchorWorldPos;
        projVec.set(curPos.x, curPos.y + badge.verticalOffset, curPos.z);
        projVec.project(sceneCtx.camera);

        if (projVec.z > 1 || projVec.z < -1) {
          badge.el.style.display = "none";
          continue;
        }

        const sx = (projVec.x * 0.5 + 0.5) * w;
        const sy = (-projVec.y * 0.5 + 0.5) * h;
        if (sx < 0 || sx > w || sy < 48 || sy > h - 12) {
          badge.el.style.display = "none";
          continue;
        }

        badge.el.style.display = "inline-flex";
        badge.el.style.left = `${sx.toFixed(1)}px`;
        badge.el.style.top = `${sy.toFixed(1)}px`;
      }
    }
  }

  function onChange(cb: () => void): void {
    changeListeners.add(cb);
  }

  // Initial sync & adapter startup
  syncStatesWithAssets();
  evaluateSurgeRisks(currentWaterLevelNAVD88);
  rebuildVisuals();
  setAdapter(defaultSimAdapter);

  pierInfra.onAssetsChanged(() => {
    syncStatesWithAssets();
    evaluateSurgeRisks(currentWaterLevelNAVD88);
    rebuildVisuals();
    refreshInspectorIfInfraOpen(false);
    emitChange();
  });

  return {
    getState,
    getAllStates,
    getCascadeParent,
    getSurgeRisk,
    getAllSurgeRisks,
    getSummary,
    setManualStatus,
    clearManualOverride,
    acknowledgeAlarm,
    setAdapter,
    getFeedStatus,
    connectLiveRelay,
    disconnectLiveRelay,
    setSimulatedMode,
    triggerScenario,
    onTideChanged,
    focusAndInspectAsset,
    openAssetFromUrlParam,
    update,
    onChange,
  };
}
