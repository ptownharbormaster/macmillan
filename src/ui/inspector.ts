import {
  M_TO_FT,
  NAVD88_IN_MLW,
  approxStationTown,
  convertElevation,
  formatStation,
  townToStatePlane,
} from "../core/coords";
import type {
  Datum,
  InspectorPayload,
  PierData,
  WestFloatSpace,
  CcsTarget,
} from "../core/types";
import { CCS_BATHY_OFFSET_FT, type MacMillanPierBuild } from "../pier/buildMacMillanPier";

export type CustomInspectorHandler = (
  payload: InspectorPayload,
  ctx: { datum: Datum; waterLevelNAVD88: number }
) => { title: string; html: string } | null;

export interface InspectorController {
  open: (
    payload: InspectorPayload,
    ctx: { datum: Datum; waterLevelNAVD88: number }
  ) => void;
  close: () => void;
  registerHandler: (inspKey: string, handler: CustomInspectorHandler) => void;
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

  function close(): void {
    panelEl?.classList.remove("open");
  }

  closeBtn?.addEventListener("click", close);

  function registerHandler(inspKey: string, handler: CustomInspectorHandler): void {
    customHandlers.set(inspKey, handler);
  }

  function open(
    payload: InspectorPayload,
    ctx: { datum: Datum; waterLevelNAVD88: number }
  ): void {
    if (!panelEl || !titleEl || !bodyEl) return;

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

    if (payload.inspKey === "ccsBathy" && payload.hitPoint) {
      const cb = pierData.ccsBathy;
      // hitPoint is in Town World Space: Y = ft NAVD88 (+ 0.20 anti-z-fighting offset)
      const navdFt = payload.hitPoint.y - CCS_BATHY_OFFSET_FT;
      const mlw = convertElevation(navdFt, "MLW");
      const mllw = convertElevation(navdFt, "MLLW");
      const navdM = navdFt / M_TO_FT;
      const depthFt = ctx.waterLevelNAVD88 - navdFt;
      const [spE, spN] = townToStatePlane(payload.hitPoint.x, payload.hitPoint.z);
      const staStr = formatStation(
        approxStationTown(payload.hitPoint.x, payload.hitPoint.z, pierData.meta.curve)
      );
      const tideInDatum = convertElevation(ctx.waterLevelNAVD88, ctx.datum);

      titleEl.textContent = "CCS 2025 Harbor Floor Bathymetry";
      bodyEl.innerHTML = `
        <div class="insp-row"><div class="insp-lbl">Raw Survey Sounding</div><div><strong>${navdM.toFixed(2)} m NAVD88</strong> (50cm Multibeam / Sonar Grid)</div></div>
        <div class="insp-row"><div class="insp-lbl">Converted Elevations</div><div>${navdFt >= 0 ? "+" : ""}${navdFt.toFixed(2)} ft NAVD88 &nbsp;|&nbsp; ${mlw >= 0 ? "+" : ""}${mlw.toFixed(2)} ft MLW &nbsp;|&nbsp; ${mllw >= 0 ? "+" : ""}${mllw.toFixed(2)} ft MLLW</div></div>
        <div class="insp-row"><div class="insp-lbl">Water Depth at Current Tide (${tideInDatum >= 0 ? "+" : ""}${tideInDatum.toFixed(2)}' ${ctx.datum})</div><div><strong>${depthFt > 0 ? depthFt.toFixed(1) + " ft" : "Exposed / Dry"}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Location (EPSG:2249)</div><div>STA ${staStr} &nbsp;|&nbsp; E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</div></div>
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

  return {
    open,
    close,
    registerHandler,
  };
}
