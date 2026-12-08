import type {
  InfraAssetRuntimeState,
  InfraMountKind,
  InfraSystemKind,
  PierInfraAsset,
} from "../core/types";
import type { InfraAlertsController } from "../sim/infraAlerts";
import type { PierInfraController } from "../sim/pierInfra";

export interface AlertsHudController {
  element: HTMLElement;
  setCollapsed: (collapsed: boolean) => void;
  render: () => void;
}

type AlertFilter = "all" | "alerts" | "electrical" | "water" | "sewer" | "ice";

type RowSeverity =
  | "alarm"
  | "comm_lost"
  | "not_working"
  | "warning"
  | "cascade"
  | "surge"
  | "unknown"
  | "good";

type SurgeRiskInfo = NonNullable<ReturnType<InfraAlertsController["getSurgeRisk"]>>;

interface ClassifiedAssetRow {
  asset: PierInfraAsset;
  state: InfraAssetRuntimeState;
  cascadeParent: PierInfraAsset | null;
  surgeRisk: SurgeRiskInfo | null;
  hasSurgeRisk: boolean;
  isIssue: boolean;
  severity: RowSeverity;
  pillLabel: string;
  priority: number;
}

const FILTER_DEFS: Array<{ key: AlertFilter; label: string }> = [
  { key: "all", label: "All" },
  { key: "alerts", label: "Alerts" },
  { key: "electrical", label: "Elec" },
  { key: "water", label: "Water" },
  { key: "sewer", label: "Sewer" },
  { key: "ice", label: "Ice" },
];

function formatFreshness(updatedAt: number, nowMs: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return "--";
  const diffSec = Math.max(0, Math.floor((nowMs - updatedAt) / 1000));
  if (diffSec < 45) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d ago`;
}

function formatSystemShort(system: InfraSystemKind): string {
  switch (system) {
    case "electrical":
      return "Elec";
    case "water":
      return "Water";
    case "sewer":
      return "Sewer";
    case "ice":
      return "Ice";
    case "mechanical":
      return "Mech";
  }
}

function formatMountShort(mount: InfraMountKind): string {
  switch (mount) {
    case "deck":
      return "Deck";
    case "under_deck":
      return "Under-Deck";
    case "buried":
      return "Buried";
    case "float":
      return "Float";
    case "building":
      return "Building";
  }
}

function classifyAsset(
  asset: PierInfraAsset,
  alerts: InfraAlertsController
): ClassifiedAssetRow {
  const state = alerts.getState(asset.assetId);
  const cascadeParent = alerts.getCascadeParent(asset.assetId);
  const surgeRisk = alerts.getSurgeRisk(asset.assetId);
  const hasSurgeRisk =
    surgeRisk !== null &&
    (surgeRisk.level === "warning" || surgeRisk.level === "submerged");
  const isCascade = cascadeParent !== null;

  let severity: RowSeverity;
  let pillLabel: string;
  let priority: number;

  if (state.status === "alarm") {
    severity = "alarm";
    pillLabel = "ALARM";
    priority = 0;
  } else if (state.status === "comm_lost") {
    severity = "comm_lost";
    pillLabel = "COMM LOST";
    priority = 1;
  } else if (state.status === "not_working" && (!isCascade || state.manualOverride)) {
    severity = "not_working";
    pillLabel = "DOWN";
    priority = 2;
  } else if (state.status === "warning" && (!isCascade || state.manualOverride)) {
    severity = "warning";
    pillLabel = "WARN";
    priority = 3;
  } else if (isCascade) {
    severity = "cascade";
    pillLabel = "CASCADE";
    priority = 4;
  } else if (hasSurgeRisk) {
    severity = "surge";
    pillLabel = "SURGE";
    priority = 5;
  } else if (state.status === "unknown") {
    severity = "unknown";
    pillLabel = "UNKNOWN";
    priority = 6;
  } else {
    severity = "good";
    pillLabel = "OK";
    priority = 7;
  }

  const isIssue = state.status !== "good" || isCascade || hasSurgeRisk;

  return {
    asset,
    state,
    cascadeParent,
    surgeRisk,
    hasSurgeRisk,
    isIssue,
    severity,
    pillLabel,
    priority,
  };
}

function buildRowDetails(row: ClassifiedAssetRow): string {
  const parts: string[] = [];
  if (row.cascadeParent) {
    parts.push(`Upstream: ${row.cascadeParent.name}`);
  }
  if (row.hasSurgeRisk && row.surgeRisk) {
    const fb = row.surgeRisk.freeboardFt;
    const fbText = `${fb >= 0 ? "+" : ""}${fb.toFixed(1)}'`;
    parts.push(
      row.surgeRisk.level === "submerged"
        ? `Freeboard: ${fbText} (Submerged)`
        : `Freeboard: ${fbText}`
    );
  }

  const msg = row.state.message.trim();
  const redundantWithParent =
    row.cascadeParent !== null &&
    msg.toLowerCase().includes(row.cascadeParent.name.toLowerCase());

  if (msg.length > 0 && !redundantWithParent) {
    parts.push(msg);
  }

  if (
    (row.state.status === "alarm" || row.state.status === "comm_lost") &&
    row.state.acknowledged
  ) {
    parts.push(
      row.state.acknowledgedBy ? `Acked (${row.state.acknowledgedBy})` : "Acked"
    );
  }

  if (parts.length === 0) {
    return `${formatSystemShort(row.asset.system)} · ${formatMountShort(row.asset.mount)}`;
  }

  return parts.join(" · ");
}

export function createAlertsHud(params: {
  alerts: InfraAlertsController;
  pierInfra: PierInfraController;
  onToggleXray: () => void;
  parent?: HTMLElement;
}): AlertsHudController {
  const { alerts, pierInfra, onToggleXray, parent = document.body } = params;

  const el = document.createElement("aside");
  el.id = "pier-alerts-hud";
  el.className = "pier-alerts-hud collapsed";
  el.setAttribute("aria-label", "Pier Infrastructure Alerts");

  el.innerHTML = `
    <div class="ah-head" id="ah-head">
      <div class="ah-title-wrap">
        <span class="ah-dot" id="ah-dot"></span>
        <span class="ah-title" id="ah-title">Pier Systems: All Normal</span>
        <span class="ah-feed-pill" id="ah-feed-pill" style="display:none"></span>
        <span class="ah-badge ok" id="ah-badge">(0/0)</span>
      </div>
      <button type="button" class="icon-btn ah-toggle-btn" id="ah-toggle" title="Collapse / expand pier alerts" aria-expanded="false">▸</button>
    </div>
    <div class="ah-body" id="ah-body">
      <div class="ah-filters" id="ah-filters" role="group" aria-label="Filter pier assets"></div>
      <div class="ah-healthy" id="ah-healthy" style="display:none"></div>
      <div class="ah-list" id="ah-list"></div>
    </div>
  `;

  parent.appendChild(el);

  const headEl = el.querySelector<HTMLElement>("#ah-head")!;
  const dotEl = el.querySelector<HTMLElement>("#ah-dot")!;
  const titleEl = el.querySelector<HTMLElement>("#ah-title")!;
  const feedPillEl = el.querySelector<HTMLElement>("#ah-feed-pill")!;
  const badgeEl = el.querySelector<HTMLElement>("#ah-badge")!;
  const toggleBtn = el.querySelector<HTMLButtonElement>("#ah-toggle")!;
  const filtersEl = el.querySelector<HTMLElement>("#ah-filters")!;
  const healthyEl = el.querySelector<HTMLElement>("#ah-healthy")!;
  const listEl = el.querySelector<HTMLElement>("#ah-list")!;

  let activeFilter: AlertFilter = "all";
  let prevCriticalCount = 0;
  let prevUnackedCount = 0;

  const filterButtons = new Map<AlertFilter, HTMLButtonElement>();
  for (const def of FILTER_DEFS) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `ah-filter-btn${def.key === activeFilter ? " active" : ""}`;
    btn.dataset.filter = def.key;
    btn.textContent = def.label;
    btn.setAttribute("aria-pressed", def.key === activeFilter ? "true" : "false");
    filtersEl.appendChild(btn);
    filterButtons.set(def.key, btn);
  }

  function setCollapsed(collapsed: boolean): void {
    el.classList.toggle("collapsed", collapsed);
    toggleBtn.textContent = collapsed ? "▸" : "▾";
    toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }

  headEl.addEventListener("click", () => {
    const nextCollapsed = !el.classList.contains("collapsed");
    setCollapsed(nextCollapsed);
    if (!nextCollapsed) {
      render();
    }
  });

  filtersEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      ".ah-filter-btn[data-filter]"
    );
    const key = btn?.dataset.filter as AlertFilter | undefined;
    if (!key || !filterButtons.has(key)) return;
    activeFilter = key;
    render();
  });

  function render(): void {
    const summary = alerts.getSummary();
    const feed = alerts.getFeedStatus();
    if (!feed.isLive) {
      feedPillEl.style.display = "none";
      feedPillEl.textContent = "";
      feedPillEl.className = "ah-feed-pill";
      feedPillEl.removeAttribute("title");
    } else {
      feedPillEl.style.display = "inline-flex";
      if (feed.mode === "live_sse") {
        feedPillEl.textContent = "LIVE";
        feedPillEl.className = "ah-feed-pill live";
      } else if (feed.mode === "live_poll") {
        feedPillEl.textContent = "POLL";
        feedPillEl.className = "ah-feed-pill poll";
      } else if (feed.mode === "connecting") {
        feedPillEl.textContent = "CONN";
        feedPillEl.className = "ah-feed-pill poll";
      } else {
        feedPillEl.textContent = "ERR";
        feedPillEl.className = "ah-feed-pill err";
      }
      feedPillEl.title = feed.lastError
        ? `${feed.sourceName}: ${feed.lastError}`
        : feed.sourceName;
    }

    const criticalCount =
      summary.alarmCount + summary.commLostCount + summary.notWorkingCount;
    const unackedCount = summary.unacknowledgedCount;

    if (
      (prevCriticalCount === 0 && criticalCount > 0) ||
      (prevUnackedCount === 0 && unackedCount > 0)
    ) {
      setCollapsed(false);
    }
    prevCriticalCount = criticalCount;
    prevUnackedCount = unackedCount;

    const hasAlarmOrComm = summary.alarmCount > 0 || summary.commLostCount > 0;
    const hasDown = summary.notWorkingCount > 0;
    const hasWarnOrCascadeOrSurge =
      summary.warningCount > 0 ||
      summary.cascadeCount > 0 ||
      summary.surgeRiskCount > 0;
    const hasUnknown =
      summary.total > 0 &&
      summary.goodCount < summary.total &&
      !hasAlarmOrComm &&
      !hasDown &&
      !hasWarnOrCascadeOrSurge;

    if (hasAlarmOrComm) {
      dotEl.className = "ah-dot alarm";
    } else if (hasDown) {
      dotEl.className = "ah-dot danger";
    } else if (hasWarnOrCascadeOrSurge || hasUnknown) {
      dotEl.className = "ah-dot warn";
    } else {
      dotEl.className = "ah-dot";
    }

    const allNormal =
      !hasAlarmOrComm && !hasDown && !hasWarnOrCascadeOrSurge && !hasUnknown;

    if (allNormal) {
      titleEl.textContent = "Pier Systems: All Normal";
      badgeEl.textContent = `(${summary.goodCount}/${summary.total})`;
      badgeEl.className = "ah-badge ok";
      headEl.title = `Pier Systems: All Normal (${summary.goodCount}/${summary.total})`;
    } else {
      const summaryParts: string[] = [];
      if (summary.alarmCount > 0) summaryParts.push(`${summary.alarmCount} ALARM`);
      if (summary.commLostCount > 0) {
        summaryParts.push(`${summary.commLostCount} COMM LOST`);
      }
      if (summary.notWorkingCount > 0) {
        summaryParts.push(`${summary.notWorkingCount} DOWN`);
      }
      if (summary.warningCount > 0) summaryParts.push(`${summary.warningCount} WARN`);
      if (summary.cascadeCount > 0) {
        summaryParts.push(`${summary.cascadeCount} CASCADE`);
      }
      if (summary.surgeRiskCount > 0) {
        summaryParts.push(`${summary.surgeRiskCount} SURGE`);
      }
      if (summaryParts.length === 0 && hasUnknown) {
        summaryParts.push(`${summary.total - summary.goodCount} UNKNOWN`);
      }
      const badgeText = summaryParts.join(" · ");
      titleEl.textContent = "Pier Systems";
      badgeEl.textContent = badgeText;
      badgeEl.className =
        hasAlarmOrComm || hasDown ? "ah-badge alarm" : "ah-badge warn";
      headEl.title = `Pier Systems: ${badgeText}`;
    }

    const nowMs = Date.now();
    const assets = pierInfra.getAssets();
    const classified = assets.map((asset) => classifyAsset(asset, alerts));
    const issueRowsCount = classified.filter((r) => r.isIssue).length;

    for (const def of FILTER_DEFS) {
      const btn = filterButtons.get(def.key);
      if (!btn) continue;
      const isActive = def.key === activeFilter;
      btn.classList.toggle("active", isActive);
      btn.setAttribute("aria-pressed", isActive ? "true" : "false");
      if (def.key === "alerts") {
        btn.textContent = issueRowsCount > 0 ? `Alerts (${issueRowsCount})` : "Alerts";
        btn.classList.toggle("has-alerts", issueRowsCount > 0 && !isActive);
      }
    }

    const filtered = classified.filter((row) => {
      if (activeFilter === "all") return true;
      if (activeFilter === "alerts") return row.isIssue;
      return row.asset.system === activeFilter;
    });

    filtered.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (
        (a.severity === "alarm" || a.severity === "comm_lost") &&
        a.state.acknowledged !== b.state.acknowledged
      ) {
        return a.state.acknowledged ? 1 : -1;
      }
      return a.asset.name.localeCompare(b.asset.name);
    });

    if (activeFilter === "all" && allNormal && summary.total > 0) {
      healthyEl.style.display = "block";
      healthyEl.textContent = `All ${summary.total} pier infrastructure assets normal · No surge exposure`;
    } else {
      healthyEl.style.display = "none";
    }

    listEl.replaceChildren();

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "ah-empty";
      empty.textContent =
        activeFilter === "alerts"
          ? "No active alerts, cascades, or surge risks."
          : "No pier assets match this filter.";
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();

    for (const item of filtered) {
      const { asset, state } = item;
      const row = document.createElement("div");
      row.className = `ah-row ${item.severity}`;
      row.dataset.assetId = asset.assetId;
      row.setAttribute("role", "button");
      row.tabIndex = 0;

      const main = document.createElement("div");
      main.className = "ah-row-main";

      const top = document.createElement("div");
      top.className = "ah-row-top";

      const pill = document.createElement("span");
      pill.className = `ah-pill ${item.severity}`;
      pill.textContent = item.pillLabel;

      const name = document.createElement("span");
      name.className = "ah-name";
      name.textContent = asset.name;
      name.title = asset.name;

      const time = document.createElement("span");
      time.className = "ah-time";
      time.textContent = formatFreshness(state.updatedAt, nowMs);

      top.append(pill, name, time);

      const meta = document.createElement("div");
      meta.className = "ah-meta";
      const detailText = buildRowDetails(item);
      meta.textContent = detailText;
      meta.title = detailText;

      main.append(top, meta);
      row.appendChild(main);

      const needsAck =
        (state.status === "alarm" || state.status === "comm_lost") &&
        !state.acknowledged;
      const needsXray =
        asset.mount === "under_deck" || asset.mount === "buried";

      if (needsAck || needsXray) {
        const actions = document.createElement("div");
        actions.className = "ah-actions";

        if (needsAck) {
          const ackBtn = document.createElement("button");
          ackBtn.type = "button";
          ackBtn.className = "ah-mini-btn ack";
          ackBtn.textContent = "Ack";
          ackBtn.title = "Acknowledge alarm";
          ackBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            alerts.acknowledgeAlarm(asset.assetId);
          });
          actions.appendChild(ackBtn);
        }

        if (needsXray) {
          const xrayBtn = document.createElement("button");
          xrayBtn.type = "button";
          xrayBtn.className = "ah-mini-btn xray";
          xrayBtn.textContent = "X-Ray";
          xrayBtn.title = "Enable X-Ray view and focus asset";
          xrayBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            onToggleXray();
            alerts.focusAndInspectAsset(asset.assetId);
          });
          actions.appendChild(xrayBtn);
        }

        row.appendChild(actions);
      }

      row.addEventListener("click", () => {
        alerts.focusAndInspectAsset(asset.assetId);
      });

      row.addEventListener("keydown", (e) => {
        if (e.target !== row) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          alerts.focusAndInspectAsset(asset.assetId);
        }
      });

      frag.appendChild(row);
    }

    listEl.appendChild(frag);
  }

  alerts.onChange(render);
  pierInfra.onAssetsChanged(render);
  window.setInterval(() => {
    if (!el.classList.contains("collapsed")) {
      render();
    }
  }, 30000);

  render();

  return {
    element: el,
    setCollapsed,
    render,
  };
}
