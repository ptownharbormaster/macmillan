import type * as THREE from "three";
import {
  M_TO_FT,
  NAVD88_IN_MLW,
  approxStationTown,
  convertElevation,
  formatElev,
  formatStation,
  townToStatePlane,
  townXZToLonLat,
} from "../core/coords";
import type {
  BuildingRecord,
  CcsTarget,
  Datum,
  FloodAssetTelemetry,
  InspectorPayload,
  LandmarkRecord,
  PierData,
  WestFloatSpace,
} from "../core/types";
import {
  CCS_BATHY_OFFSET_FT,
  type MacMillanPierBuild,
} from "../pier/buildMacMillanPier";

export type CustomInspectorHandler = (
  payload: InspectorPayload,
  ctx: { datum: Datum; waterLevelNAVD88: number }
) => { title: string; html: string } | null;

export type BuildingResolver = (
  obj: THREE.Object3D | undefined,
  faceIndex: number | null | undefined
) => BuildingRecord | null;

export type FloodTelemetryResolver = (
  id: string,
  kind: "building" | "road"
) => FloodAssetTelemetry | null;

export interface InspectorController {
  open: (
    payload: InspectorPayload,
    ctx: { datum: Datum; waterLevelNAVD88: number }
  ) => void;
  close: () => void;
  refresh: (ctx: { datum: Datum; waterLevelNAVD88: number }) => void;
  registerHandler: (inspKey: string, handler: CustomInspectorHandler) => void;
  setBuildingResolver: (resolver: BuildingResolver) => void;
  setFloodTelemetryResolver: (resolver: FloodTelemetryResolver) => void;
}

const USD_FMT = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatUsd(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return "N/A";
  if (val === 0) return "$0 (Exempt / Public)";
  return USD_FMT.format(val);
}

export function formatCoordBlock(xTown: number, zTown: number): string {
  const [spE, spN] = townToStatePlane(xTown, zTown);
  const [lon, lat] = townXZToLonLat(xTown, zTown);
  const copyStr = `${lat.toFixed(6)}, ${lon.toFixed(6)} | EPSG:2249 E ${spE.toFixed(1)}, N ${spN.toFixed(1)}`;
  return (
    `<div class="insp-coord-block">` +
    `<span style="color:var(--muted)">WGS84 ${lat.toFixed(6)}, ${lon.toFixed(6)}<br>` +
    `EPSG:2249 E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</span> ` +
    `<button type="button" class="mini-btn insp-copy-coords-btn" data-copy-coords="${escapeHtml(copyStr)}">Copy Coords</button>` +
    `</div>`
  );
}

async function copyTextWithFallback(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fall back to execCommand below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand("copy");
  } finally {
    ta.remove();
  }
}

export function createInspector(
  pierData: PierData,
  pier: MacMillanPierBuild
): InspectorController {
  const panelEl = document.getElementById("inspector");
  const titleEl = document.getElementById("insp-title");
  const bodyEl = document.getElementById("insp-body");
  const closeBtn = document.getElementById("insp-close");

  const customHandlers = new Map<string, CustomInspectorHandler>();
  let buildingResolver: BuildingResolver | null = null;
  let floodResolver: FloodTelemetryResolver | null = null;
  let lastPayload: InspectorPayload | null = null;

  function close(): void {
    lastPayload = null;
    panelEl?.classList.remove("open");
  }

  closeBtn?.addEventListener("click", close);

  bodyEl?.addEventListener("click", (e) => {
    const copyBtn = (e.target as HTMLElement).closest<HTMLButtonElement>(
      ".insp-copy-coords-btn"
    );
    if (!copyBtn?.dataset.copyCoords) return;
    const text = copyBtn.dataset.copyCoords;
    void copyTextWithFallback(text).then(() => {
      const prev = copyBtn.textContent || "Copy Coords";
      copyBtn.textContent = "Copied ✓";
      window.setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = prev;
      }, 1600);
    });
  });

  function registerHandler(inspKey: string, handler: CustomInspectorHandler): void {
    customHandlers.set(inspKey, handler);
  }

  function setBuildingResolver(resolver: BuildingResolver): void {
    buildingResolver = resolver;
  }

  function setFloodTelemetryResolver(resolver: FloodTelemetryResolver): void {
    floodResolver = resolver;
  }

  function open(
    payload: InspectorPayload,
    ctx: { datum: Datum; waterLevelNAVD88: number }
  ): void {
    if (!panelEl || !titleEl || !bodyEl) return;
    lastPayload = payload;

    const custom = customHandlers.get(payload.inspKey);
    if (custom) {
      const res = custom(payload, ctx);
      if (res) {
        titleEl.textContent = res.title;
        bodyEl.innerHTML = res.html;
        panelEl.classList.add("open");
        return;
      }
    }

    if (payload.inspKey === "townBuilding") {
      const b =
        (payload.customData as BuildingRecord | undefined) ??
        buildingResolver?.(payload.hitObject, payload.faceIndex) ??
        null;
      if (!b) return;
      if (!payload.customData) lastPayload = { ...payload, customData: b };

      const navd = b.groundNavd88Ft;
      const mlw = convertElevation(navd, "MLW");
      const activeGround = formatElev(navd, ctx.datum, 2);
      const peakElev = formatElev(navd + b.ridgeFt, ctx.datum, 1);

      const tel = floodResolver?.(b.id, "building") ?? null;
      const freeboard = navd - ctx.waterLevelNAVD88;

      let tideBadgeColor = "#22c55e";
      let tideBadgeText = `+${freeboard.toFixed(1)} ft dry freeboard`;

      if (tel) {
        if (tel.mitigatedFlooded) {
          const d = Math.max(tel.coastalDepthFt, tel.livePondDepthFt);
          tideBadgeColor = d > 2.0 ? "#ef4444" : "#f59e0b";
          if (tel.floodMode !== "connected") {
            const yr = tel.floodMode.replace("mcfrm", "");
            tideBadgeText = `MC-FRM ${yr} FLOOD (+${d.toFixed(1)}' depth)`;
          } else if (tel.livePondDepthFt >= 0.5 && tel.coastalDepthFt <= 0) {
            tideBadgeText = `RAIN PONDING (+${tel.livePondDepthFt.toFixed(1)}' depth)`;
          } else {
            tideBadgeText =
              ctx.waterLevelNAVD88 >= navd + b.eaveFt
                ? `INUNDATED ABOVE EAVE (+${d.toFixed(1)}' depth)`
                : `FLOODING (+${d.toFixed(1)}' above grade)`;
          }
        } else if (tel.savedByBarrier) {
          tideBadgeColor = "#34d399";
          tideBadgeText = `PROTECTED BY BARRIER (Reach +${tel.baselineMinReach.toFixed(1)}' → +${tel.mitigatedMinReach.toFixed(1)}')`;
        } else if (tel.floodMode === "connected" && ctx.waterLevelNAVD88 >= navd) {
          const barrierMargin = tel.mitigatedMinReach - ctx.waterLevelNAVD88;
          tideBadgeColor = "#22c55e";
          tideBadgeText = `HYDROLOGICALLY DRY (Protected to +${tel.mitigatedMinReach.toFixed(1)}' NAVD88, +${barrierMargin.toFixed(1)}' margin)`;
        }
      } else {
        tideBadgeColor =
          ctx.waterLevelNAVD88 >= navd
            ? "#ef4444"
            : ctx.waterLevelNAVD88 >= b.groundMinFt
            ? "#f59e0b"
            : "#22c55e";
        tideBadgeText =
          ctx.waterLevelNAVD88 >= navd + b.eaveFt
            ? `INUNDATED ABOVE EAVE (+${(ctx.waterLevelNAVD88 - navd).toFixed(1)}' over ground)`
            : ctx.waterLevelNAVD88 >= navd
            ? `GROUND FLOOR FLOODING (+${(ctx.waterLevelNAVD88 - navd).toFixed(1)}' above grade)`
            : ctx.waterLevelNAVD88 >= b.groundMinFt
            ? `LOW-GRADE EXPOSURE (${freeboard >= 0 ? "+" : ""}${freeboard.toFixed(1)}' above median grade)`
            : `+${freeboard.toFixed(1)} ft dry freeboard`;
      }

      const femaHtml = tel
        ? tel.femaZone
          ? `<strong>Zone ${escapeHtml(tel.femaZone)}</strong>${tel.femaBfe !== undefined ? ` (BFE +${tel.femaBfe.toFixed(1)}' NAVD88)` : ""}`
          : "Zone X (Outside 1% SFHA)"
        : "Loading…";
      const mcfrmHtml = tel
        ? `2030: <strong>${tel.mcfrm[0].toFixed(1)}'</strong> &nbsp;·&nbsp; 2050: <strong>${tel.mcfrm[1].toFixed(1)}'</strong> &nbsp;·&nbsp; 2070: <strong>${tel.mcfrm[2].toFixed(1)}'</strong>`
        : "Loading…";
      const hydroHtml = tel
        ? `Surge Reach +${tel.mitigatedMinReach.toFixed(1)}' NAVD88${tel.activeScenarios.length > 0 && tel.mitigatedMinReach > tel.baselineMinReach ? ` (base +${tel.baselineMinReach.toFixed(1)}')` : ""} &nbsp;·&nbsp; Rain Pit ${tel.pitFt.toFixed(1)}'${tel.livePondDepthFt > 0 ? ` (Live ${tel.livePondDepthFt.toFixed(1)}')` : ""}`
        : "";

      const roofLabel = b.roofType.charAt(0).toUpperCase() + b.roofType.slice(1);
      titleEl.textContent = b.addr || `Unaddressed Structure · ${b.id}`;
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Tide / Surge Exposure</div><span class="rating-pill" style="background:${tideBadgeColor}">${tideBadgeText}</span></div>
        <div class="insp-row"><div class="insp-lbl">FEMA NFHL &amp; MC-FRM 1% Flood Depth</div><div>${femaHtml}<br>${mcfrmHtml}${hydroHtml ? `<br><span style="color:var(--muted)">${hydroHtml}</span>` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Land Use</div><div><strong>${escapeHtml(b.useDesc || "Unclassified")}</strong>${b.useCode ? ` <span style="color:var(--muted)">(${escapeHtml(b.useCode)})</span>` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Zoning &amp; Neighborhood</div><div>${escapeHtml(b.zoning || "Unzoned / Seashore")}${b.neighborhood ? ` &nbsp;·&nbsp; ${escapeHtml(b.neighborhood)}` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Stories &amp; Architectural Style</div><div>${b.stories !== null ? `${b.stories} stories` : "Unspecified"} &nbsp;·&nbsp; ${escapeHtml(b.style || "Cape Cod")} &nbsp;·&nbsp; ${Math.round(b.areaSqFt).toLocaleString()} sq ft footprint</div></div>
        <div class="insp-row"><div class="insp-lbl">Year Built</div><div>${b.yearBuilt ?? "N/A"}</div></div>
        <div class="insp-row"><div class="insp-lbl">Ground Elevation</div><div><strong>${activeGround}</strong> &nbsp;(${navd >= 0 ? "+" : ""}${navd.toFixed(2)} ft NAVD88 &nbsp;/&nbsp; ${mlw >= 0 ? "+" : ""}${mlw.toFixed(2)} ft MLW)</div></div>
        <div class="insp-row"><div class="insp-lbl">Eave &amp; Roof Peak</div><div>+${b.eaveFt.toFixed(1)}' eave &nbsp;·&nbsp; +${b.ridgeFt.toFixed(1)}' peak (${roofLabel} roof) &nbsp;·&nbsp; Peak ${peakElev}</div></div>
        <div class="insp-row"><div class="insp-lbl">Assessed Value (MassGIS)</div><div>Bldg ${formatUsd(b.bldgVal)} &nbsp;·&nbsp; Total <strong>${formatUsd(b.totalVal)}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Parcel LOC_ID &amp; Coordinates</div><div>${escapeHtml(b.locId || "Unparceled")} &nbsp;·&nbsp; Struct ${escapeHtml(b.id)}${formatCoordBlock(b.cx, b.cz)}</div></div>
      `;
    } else if (payload.inspKey === "townLandmark" && payload.customData) {
      const lm = payload.customData as LandmarkRecord;
      const navd = lm.groundNavd88Ft;
      const mlw = convertElevation(navd, "MLW");
      const freeboard = navd - ctx.waterLevelNAVD88;
      const tideColor =
        freeboard <= 0 ? "#ef4444" : freeboard <= 2.5 ? "#f59e0b" : "#22c55e";
      const tideText =
        freeboard <= 0
          ? `SITE FLOODING (+${Math.abs(freeboard).toFixed(1)}' over grade)`
          : `+${freeboard.toFixed(1)} ft site freeboard`;

      titleEl.textContent = lm.name;
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Landmark Category &amp; Status</div><span class="rating-pill" style="background:#38bdf8">${escapeHtml(lm.category.toUpperCase())}</span> &nbsp;<span class="rating-pill" style="background:${tideColor}">${tideText}</span></div>
        <div class="insp-row"><div class="insp-lbl">Overview</div><div>${escapeHtml(lm.description)}</div></div>
        <div class="insp-row"><div class="insp-lbl">Street Address</div><div>${escapeHtml(lm.addr)}</div></div>
        <div class="insp-row"><div class="insp-lbl">Structure Height &amp; Peak</div><div><strong>${lm.heightFt.toFixed(1)} ft</strong> above grade &nbsp;·&nbsp; Top ${formatElev(lm.topNavd88Ft, ctx.datum, 1)}</div></div>
        <div class="insp-row"><div class="insp-lbl">Ground Elevation</div><div><strong>${formatElev(navd, ctx.datum, 2)}</strong> &nbsp;(${navd >= 0 ? "+" : ""}${navd.toFixed(2)} ft NAVD88 &nbsp;/&nbsp; ${mlw >= 0 ? "+" : ""}${mlw.toFixed(2)} ft MLW)</div></div>
        <div class="insp-row"><div class="insp-lbl">Footprint &amp; Coordinates</div><div>${Math.round(lm.areaSqFt).toLocaleString()} sq ft &nbsp;·&nbsp; Town (${lm.townXYZ[0].toFixed(0)}, ${lm.townXYZ[2].toFixed(0)})${formatCoordBlock(lm.townXYZ[0], lm.townXYZ[2])}</div></div>
        <div class="insp-row"><div class="insp-lbl">Parcel LOC_ID</div><div>${escapeHtml(lm.locId || "Federal / Municipal Reserve")}</div></div>
      `;
    } else if (payload.inspKey === "ccsBathy" && payload.hitPoint) {
      const cb = pierData.ccsBathy;
      // hitPoint is in Town World Space: Y = ft NAVD88 (+ 0.20 anti-z-fighting offset)
      const navdFt = payload.hitPoint.y - CCS_BATHY_OFFSET_FT;
      const mlw = convertElevation(navdFt, "MLW");
      const mllw = convertElevation(navdFt, "MLLW");
      const navdM = navdFt / M_TO_FT;
      const depthFt = ctx.waterLevelNAVD88 - navdFt;
      const staStr = formatStation(
        approxStationTown(payload.hitPoint.x, payload.hitPoint.z, pierData.meta.curve)
      );
      const tideInDatum = convertElevation(ctx.waterLevelNAVD88, ctx.datum);

      titleEl.textContent = "CCS 2025 Harbor Floor Bathymetry";
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Raw Survey Sounding</div><div><strong>${navdM.toFixed(2)} m NAVD88</strong> (50cm Multibeam / Sonar Grid)</div></div>
        <div class="insp-row"><div class="insp-lbl">Converted Elevations</div><div>${navdFt >= 0 ? "+" : ""}${navdFt.toFixed(2)} ft NAVD88 &nbsp;|&nbsp; ${mlw >= 0 ? "+" : ""}${mlw.toFixed(2)} ft MLW &nbsp;|&nbsp; ${mllw >= 0 ? "+" : ""}${mllw.toFixed(2)} ft MLLW</div></div>
        <div class="insp-row"><div class="insp-lbl">Water Depth at Current Tide (${tideInDatum >= 0 ? "+" : ""}${tideInDatum.toFixed(2)}' ${ctx.datum})</div><div><strong>${depthFt > 0 ? depthFt.toFixed(1) + " ft" : "Exposed / Dry"}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Location</div><div>STA ${staStr}${formatCoordBlock(payload.hitPoint.x, payload.hitPoint.z)}</div></div>
        <div class="insp-row"><div class="insp-lbl">Survey Metadata</div><div>Center for Coastal Studies (Oct 7 &amp; 10, 2025 · 232 lines · 2.6 km² · ${cb.validCells.toLocaleString()} grid nodes in pier window)</div></div>
        <div class="insp-row"><div class="insp-lbl">Authoritative Source</div><div>${cb.source}</div></div>
      `;
    } else if (payload.inspKey === "ccsTarget" && payload.customData) {
      const tg = payload.customData as CcsTarget;
      const yBedMlw = pier.sampleBathyLocalMlw(tg.x, tg.z);
      const yBedNavd = yBedMlw - NAVD88_IN_MLW;
      const yBedDatum = convertElevation(yBedNavd, ctx.datum);
      const depthFt = ctx.waterLevelNAVD88 - yBedNavd;
      titleEl.textContent = `Sonar Contact: ${tg.name}`;
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Classification</div><div>${tg.uclass}</div></div>
        <div class="insp-row"><div class="insp-lbl">Target Dimensions (Sonar)</div><div>${tg.len_m} m L × ${tg.wid_m} m W × ${tg.h_m} m H</div></div>
        <div class="insp-row"><div class="insp-lbl">Seabed &amp; Depth</div><div>${yBedDatum >= 0 ? "+" : ""}${yBedDatum.toFixed(2)} ft ${ctx.datum} (${yBedMlw.toFixed(2)} ft MLW / ${yBedNavd.toFixed(2)} ft NAVD88 · ${depthFt > 0 ? depthFt.toFixed(1) + " ft water depth" : "Dry"})</div></div>
        <div class="insp-row"><div class="insp-lbl">Survey Date &amp; Source</div><div>${tg.date || "2025-10"} · CCS 2025 Harbor Survey (Mooring_field_rev0.shp)</div></div>
      `;
    } else if (payload.inspKey === "westFloat" && payload.customData) {
      const fs = payload.customData as WestFloatSpace;
      titleEl.textContent = `Float Space ${fs.space} (West Side)`;
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Licensee</div><div>${fs.licensee}</div></div>
        <div class="insp-row"><div class="insp-lbl">Watersheet Footprint</div><div>${fs.width_ft} ft usable × ${fs.depth_ft} ft depth (54' grid w/ 5' side margins = 10' buffer)</div></div>
        <div class="insp-row"><div class="insp-lbl">Pier Chainage</div><div>ch ${fs.ch_from.toFixed(2)} – ${fs.ch_to.toFixed(2)} ft from parking bulkhead</div></div>
        <div class="insp-row"><div class="insp-lbl">Source</div><div>MacMillan West Float Spaces 2026-10-21.gpkg &amp; 2026.10.21 Marking Plan</div></div>
      `;
    } else {
      const info = pierData.inspections[payload.inspKey];
      if (!info) return;
      titleEl.textContent = info.title;
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Condition Rating</div><span class="rating-pill" style="background:${info.ratingColor}">${info.rating}</span></div>
        <div class="insp-row"><div class="insp-lbl">Built / Modified</div><div>${info.built}</div></div>
        <div class="insp-row"><div class="insp-lbl">Dimensions</div><div>${info.dims}</div></div>
        <div class="insp-row"><div class="insp-lbl">Elevations</div><div>${info.elev}</div></div>
        <div class="insp-row"><div class="insp-lbl">Structural System</div><div>${info.structure}</div></div>
        <div class="insp-row"><div class="insp-lbl">Authoritative Source</div><div>${info.source}</div></div>
      `;
    }

    panelEl.classList.add("open");
  }

  function refresh(ctx: { datum: Datum; waterLevelNAVD88: number }): void {
    if (lastPayload && panelEl?.classList.contains("open")) {
      open(lastPayload, ctx);
    }
  }

  return {
    open,
    close,
    refresh,
    registerHandler,
    setBuildingResolver,
    setFloodTelemetryResolver,
  };
}
