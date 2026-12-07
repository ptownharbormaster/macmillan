import { NAVD88_IN_MLW } from "../core/coords";
import type { CorridorEgressStatus, Datum, ImpactScorecardData } from "../core/types";

export interface ImpactScorecardController {
  element: HTMLElement;
  update: (data: ImpactScorecardData, datum: Datum) => void;
  setCollapsed: (collapsed: boolean) => void;
}

function formatMillionsUsd(usd: number): string {
  const m = usd / 1e6;
  return `$${m.toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  })}M`;
}

function computePierStatus(waterNavd88Ft: number): {
  freeboardFt: number;
  slopeText: string;
  adaOk: boolean;
  overtopping: boolean;
  rampWarning: boolean;
} {
  const valMlw = waterNavd88Ft + NAVD88_IN_MLW;
  const freeboardFt = 16.53 - valMlw;
  const dy = Math.abs(16.5 - (valMlw + 4.5));
  const horiz = Math.sqrt(Math.max(100, 55.0 * 55.0 - dy * dy));
  const slopeRatio = dy < 0.2 ? 99 : horiz / dy;
  const adaOk = slopeRatio >= 12.0;
  const slopeText =
    slopeRatio >= 90
      ? "Level"
      : `1:${slopeRatio.toFixed(1)} ${adaOk ? "OK" : "Steep"}`;
  return {
    freeboardFt,
    slopeText,
    adaOk,
    overtopping: valMlw >= 16.5,
    rampWarning: valMlw >= 13.6,
  };
}

export function createImpactScorecard(parent: HTMLElement = document.body): ImpactScorecardController {
  const el = document.createElement("aside");
  el.className = "impact-scorecard";
  el.id = "impact-scorecard";
  el.setAttribute("aria-label", "Town Impact Scorecard");

  el.innerHTML = `
    <div class="sc-head">
      <div class="sc-title-wrap">
        <span class="sc-dot" id="sc-status-dot"></span>
        <span class="sc-title">Town Impact Scorecard</span>
      </div>
      <button type="button" class="icon-btn sc-collapse-btn" id="sc-toggle" title="Collapse / expand scorecard" aria-expanded="true">▾</button>
    </div>
    <div class="sc-body" id="sc-body">
      <div class="sc-mode-row">
        <span class="sc-mode-pill" id="sc-mode-pill">Connected · +4.4' NAVD88</span>
        <span class="sc-rain-pill" id="sc-rain-pill" style="display:none"></span>
      </div>
      <div class="sc-kpi-grid">
        <div class="sc-kpi">
          <div class="sc-kpi-lbl">Structures</div>
          <div class="sc-kpi-val" id="sc-bldgs">0</div>
          <div class="sc-kpi-sub" id="sc-bldgs-sub">0.0% of 3,282</div>
        </div>
        <div class="sc-kpi">
          <div class="sc-kpi-lbl">Exposed Value</div>
          <div class="sc-kpi-val" id="sc-val">$0.0M</div>
          <div class="sc-kpi-sub">Assessed Total</div>
        </div>
        <div class="sc-kpi">
          <div class="sc-kpi-lbl">Flooded Roads</div>
          <div class="sc-kpi-val" id="sc-roads-mi">0.00 mi</div>
          <div class="sc-kpi-sub" id="sc-roads-seg">0 / 785 segs</div>
        </div>
      </div>
      <div class="sc-mit-row" id="sc-mit-row" style="display:none"></div>
      <div class="sc-egress-wrap">
        <div class="sc-egress-lbl">Emergency Egress Corridors (tap for details)</div>
        <div class="sc-egress-grid" id="sc-egress"></div>
        <div class="sc-egress-detail" id="sc-egress-detail" style="display:none"></div>
      </div>
      <div class="sc-depth-legend" id="sc-depth-legend" style="display:none">
        <span class="sc-leg-item"><i style="background:#67e8f9"></i>&lt;1'</span>
        <span class="sc-leg-item"><i style="background:#0ea5e9"></i>1–3'</span>
        <span class="sc-leg-item"><i style="background:#1d4ed8"></i>3–6'</span>
        <span class="sc-leg-item"><i style="background:#6d28d9"></i>&gt;6'</span>
        <span class="sc-leg-item" id="sc-leg-rain" style="display:none"><i style="background:#14b8a6"></i>Ponding</span>
      </div>
      <div class="sc-pier-foot">
        <span>Pier Freeboard: <strong id="sc-pier-fb">+7.2'</strong></span>
        <span>ADA 1:12: <strong id="sc-pier-ada">1:18.2 OK</strong></span>
      </div>
    </div>
  `;

  parent.appendChild(el);

  const toggleBtn = el.querySelector<HTMLButtonElement>("#sc-toggle")!;
  const statusDot = el.querySelector<HTMLElement>("#sc-status-dot")!;
  const modePill = el.querySelector<HTMLElement>("#sc-mode-pill")!;
  const rainPill = el.querySelector<HTMLElement>("#sc-rain-pill")!;
  const bldgsEl = el.querySelector<HTMLElement>("#sc-bldgs")!;
  const bldgsSubEl = el.querySelector<HTMLElement>("#sc-bldgs-sub")!;
  const valEl = el.querySelector<HTMLElement>("#sc-val")!;
  const roadsMiEl = el.querySelector<HTMLElement>("#sc-roads-mi")!;
  const roadsSegEl = el.querySelector<HTMLElement>("#sc-roads-seg")!;
  const mitRowEl = el.querySelector<HTMLElement>("#sc-mit-row")!;
  const egressEl = el.querySelector<HTMLElement>("#sc-egress")!;
  const egressDetailEl = el.querySelector<HTMLElement>("#sc-egress-detail")!;
  const depthLegendEl = el.querySelector<HTMLElement>("#sc-depth-legend")!;
  const rainLegendEl = el.querySelector<HTMLElement>("#sc-leg-rain")!;
  const pierFbEl = el.querySelector<HTMLElement>("#sc-pier-fb")!;
  const pierAdaEl = el.querySelector<HTMLElement>("#sc-pier-ada")!;

  let selectedCorridorKey: string | null = null;
  const latestCorridors = new Map<string, CorridorEgressStatus>();

  const pillMap = new Map<
    string,
    { root: HTMLButtonElement; stateEl: HTMLSpanElement }
  >();
  for (const [key, label] of [
    ["route6", "Route 6"],
    ["commercial", "Commercial St"],
    ["bradford", "Bradford St"],
    ["west_end", "West End"],
    ["east_end", "East End"],
  ]) {
    const root = document.createElement("button");
    root.type = "button";
    root.className = "egress-pill clear";
    root.dataset.corridor = key;
    root.setAttribute("aria-pressed", "false");
    const nameSpan = document.createElement("span");
    nameSpan.className = "egress-name";
    nameSpan.textContent = label;
    const stateSpan = document.createElement("span");
    stateSpan.className = "egress-state";
    stateSpan.textContent = "CLEAR";
    root.append(nameSpan, stateSpan);
    egressEl.appendChild(root);
    pillMap.set(key, { root, stateEl: stateSpan });
  }

  function renderSelectedCorridorDetail(): void {
    for (const [key, ref] of pillMap.entries()) {
      const sel = key === selectedCorridorKey;
      ref.root.classList.toggle("selected", sel);
      ref.root.setAttribute("aria-pressed", sel ? "true" : "false");
    }
    if (!selectedCorridorKey) {
      egressDetailEl.style.display = "none";
      return;
    }
    const c = latestCorridors.get(selectedCorridorKey);
    if (!c) {
      egressDetailEl.style.display = "none";
      return;
    }
    egressDetailEl.style.display = "block";
    egressDetailEl.className = `sc-egress-detail ${c.impassable ? "impassable" : "clear"}`;
    egressDetailEl.textContent = `${c.label}: ${c.impassable ? "IMPASSABLE" : "CLEAR"} — ${c.floodedSegs}/${c.totalSegs} segs flooded (max ${c.maxDepthFt.toFixed(1)}' depth)`;
  }

  egressEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".egress-pill[data-corridor]");
    const key = btn?.dataset.corridor;
    if (!key) return;
    selectedCorridorKey = selectedCorridorKey === key ? null : key;
    renderSelectedCorridorDetail();
  });

  function setCollapsed(collapsed: boolean): void {
    el.classList.toggle("collapsed", collapsed);
    toggleBtn.textContent = collapsed ? "▸" : "▾";
    toggleBtn.setAttribute("aria-expanded", collapsed ? "false" : "true");
  }

  toggleBtn.addEventListener("click", () => {
    setCollapsed(!el.classList.contains("collapsed"));
  });

  function update(data: ImpactScorecardData, datum: Datum): void {
    const isConnected = data.floodMode === "connected";
    const modeTitle = isConnected
      ? `Connected Surge ${data.waterLevelNAVD88 >= 0 ? "+" : ""}${data.waterLevelNAVD88.toFixed(1)}' NAVD88`
      : data.floodMode === "mcfrm2030"
      ? "MC-FRM 2030 1%"
      : data.floodMode === "mcfrm2050"
      ? "MC-FRM 2050 1%"
      : "MC-FRM 2070 1%";
    modePill.textContent = modeTitle;

    if (data.rainfallInHr > 0) {
      rainPill.style.display = "inline-flex";
      const lockPct = Math.round(data.tideLockFactor * 100);
      rainPill.textContent = `${data.rainfallInHr.toFixed(1)}"/hr · ${lockPct}% Lock`;
    } else {
      rainPill.style.display = "none";
    }

    bldgsEl.textContent = data.floodedBuildings.toLocaleString("en-US");
    bldgsSubEl.textContent = `${data.floodedBuildingPct.toFixed(1)}% of ${data.totalBuildings.toLocaleString("en-US")}`;
    valEl.textContent = formatMillionsUsd(data.exposedValUsd);
    roadsMiEl.textContent = `${data.floodedRoadMiles.toFixed(2)} mi`;
    roadsSegEl.textContent = `${data.floodedRoadSegs} / ${data.totalRoads} segs`;

    // Status indicator dot
    statusDot.className = "sc-dot";
    if (data.floodedBuildings >= 400 || data.corridors.some((c) => c.impassable && c.key === "route6")) {
      statusDot.classList.add("danger");
    } else if (data.floodedBuildings > 0 || data.floodedRoadSegs > 0) {
      statusDot.classList.add("warn");
    } else {
      statusDot.classList.add("clear");
    }

    // Mitigation delta row
    if (data.activeScenarios.length > 0) {
      mitRowEl.style.display = "flex";
      if (isConnected) {
        mitRowEl.className = "sc-mit-row";
        mitRowEl.textContent =
          `Mitigated (${data.activeScenarios.length}): -${data.savedBuildings.toLocaleString("en-US")} bldgs · -${formatMillionsUsd(data.savedValUsd)} · -${data.savedRoadMiles.toFixed(2)} mi`;
      } else {
        mitRowEl.className = "sc-mit-row muted";
        mitRowEl.textContent = `Barriers (${data.activeScenarios.length}) apply in Connected Surge mode`;
      }
    } else {
      mitRowEl.style.display = "none";
    }

    // Egress pills
    for (const c of data.corridors) {
      latestCorridors.set(c.key, c);
      const ref = pillMap.get(c.key);
      if (!ref) continue;
      const isSelected = selectedCorridorKey === c.key;
      ref.root.className = `egress-pill ${c.impassable ? "impassable" : "clear"}${isSelected ? " selected" : ""}`;
      ref.stateEl.textContent = c.impassable
        ? `IMPASSABLE ${c.maxDepthFt.toFixed(1)}'`
        : "CLEAR";
      ref.root.title = `${c.label}: ${c.floodedSegs}/${c.totalSegs} segs flooded (max ${c.maxDepthFt.toFixed(1)}' depth)`;
    }
    renderSelectedCorridorDetail();

    // Depth legend visibility
    const showDepthLegend = !isConnected || data.rainfallInHr > 0;
    depthLegendEl.style.display = showDepthLegend ? "flex" : "none";
    rainLegendEl.style.display = data.rainfallInHr > 0 ? "inline-flex" : "none";

    // Pier freeboard & ADA slope
    const pierStat = computePierStatus(data.effectiveCoastalTideNAVD88);
    void datum;
    pierFbEl.textContent = `${pierStat.freeboardFt >= 0 ? "+" : ""}${pierStat.freeboardFt.toFixed(1)}'`;
    pierFbEl.className = pierStat.overtopping
      ? "sc-bad"
      : pierStat.rampWarning
      ? "sc-warn"
      : "sc-good";
    pierAdaEl.textContent = pierStat.slopeText;
    pierAdaEl.className = pierStat.adaOk ? "sc-good" : "sc-warn";
  }

  return {
    element: el,
    update,
    setCollapsed,
  };
}
