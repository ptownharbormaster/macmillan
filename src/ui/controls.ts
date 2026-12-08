import * as THREE from "three";
import {
  NAVD88_IN_MLW,
  approxStationTown,
  convertElevation,
  formatStation,
  toNavd88,
  townXZToPierLocal,
  townToStatePlane,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type {
  AppState,
  ClickableUserData,
  Datum,
  FloodMode,
  LandmarkRecord,
  MarineWindPresetId,
  PierData,
  PierInfraAsset,
  ScenarioId,
  VisualizationMode,
  WeatherKind,
} from "../core/types";
import {
  computeSolarPosition,
  degToCompass,
  doyToIso,
  type EnvironmentController,
} from "../env/environment";
import { CCS_BATHY_OFFSET_FT, type MacMillanPierBuild } from "../pier/buildMacMillanPier";
import type { FloodSimulationEngine } from "../sim/floodEngine";
import {
  MCFRM_OPEN_SEA_LEVEL_NAVD88,
} from "../sim/floodEngine";
import {
  MARINE_WIND_PRESETS,
  type MarineOpsController,
} from "../sim/marineOps";
import type { EmergencyRoutingController } from "../sim/routing";
import {
  clearSavedRelayConfig,
  getRelayUrlFromQuery,
  loadSavedRelayConfig,
  normalizeRelayBaseUrl,
  saveRelayConfig,
  type FaultScenarioId,
  type InfraAlertsController,
} from "../sim/infraAlerts";
import type { PierInfraController } from "../sim/pierInfra";
import type { SolarAnalysisController } from "../sim/solarAnalysis";
import type { TownXrayController } from "../sim/townXray";
import type { ViewshedAndMassingController } from "../sim/viewshed";
import type { TownBuildingsController } from "../town/buildings";
import type { CoastalStructuresController } from "../town/coastalStructures";
import type { LandmarksController } from "../town/landmarks";
import type { RoadsAndCanopyController } from "../town/roadsAndCanopy";
import type { TownTerrainController } from "../town/terrain";
import type { WaterSurfaceController } from "../town/waterShader";
import type { ImpactScorecardController } from "./impactScorecard";
import type { InspectorController } from "./inspector";
import {
  createBoardModeController,
  type BoardModeController,
  type PreBoardConfig,
} from "./boardMode";
import type { LabelManager } from "./labels";
import type { MeasureTool } from "./measure";
import type { RoiExporterController } from "./roiExport";
import type { SearchController } from "./search";

const PRESET_DISPLAY_NAMES: Record<string, string> = {
  MLLW: "MLLW",
  MLW: "MLW",
  NAVD88: "NAVD88",
  MHW: "MHW",
  MHHW: "MHHW",
  HTL: "HTL",
  "King+Surge": "King",
  "Deck Edge": "Deck",
  "100-Yr Surge": "100-Yr",
};

export interface AppController {
  state: AppState;
  sceneCtx: SceneContext;
  pier: MacMillanPierBuild;
  terrain: TownTerrainController;
  water: WaterSurfaceController;
  coastalStructures: CoastalStructuresController;
  townBuildings: TownBuildingsController;
  landmarks: LandmarksController;
  roadsAndCanopy: RoadsAndCanopyController;
  env: EnvironmentController;
  labels: LabelManager;
  inspector: InspectorController;
  measure: MeasureTool;
  search: SearchController;
  floodEngine: FloodSimulationEngine;
  marineOps: MarineOpsController;
  impactScorecard: ImpactScorecardController;
  solarAnalysis: SolarAnalysisController;
  viewshed: ViewshedAndMassingController;
  routing: EmergencyRoutingController;
  townXray: TownXrayController;
  pierInfra: PierInfraController;
  infraAlerts: InfraAlertsController;
  roiExport: RoiExporterController;
  boardMode: BoardModeController;
  applyTideNAVD88: (valNAVD88: number, labelName?: string | null) => void;
  setDatum: (datum: Datum) => void;
  applyMode: (mode: VisualizationMode) => void;
  applyFloodMode: (mode: FloodMode) => Promise<void>;
  applyRainfall: (inHr: number) => Promise<void>;
  applyScenarios: (ids: ScenarioId[]) => Promise<void>;
  refreshMarineOpsUI: () => void;
  registerRaycastTarget: (obj: THREE.Object3D) => void;
}

export function wireUIAndInteractions(params: {
  pierData: PierData;
  sceneCtx: SceneContext;
  pier: MacMillanPierBuild;
  terrain: TownTerrainController;
  water: WaterSurfaceController;
  coastalStructures: CoastalStructuresController;
  townBuildings: TownBuildingsController;
  landmarks: LandmarksController;
  roadsAndCanopy: RoadsAndCanopyController;
  env: EnvironmentController;
  labels: LabelManager;
  inspector: InspectorController;
  measure: MeasureTool;
  search: SearchController;
  floodEngine: FloodSimulationEngine;
  marineOps: MarineOpsController;
  impactScorecard: ImpactScorecardController;
  solarAnalysis: SolarAnalysisController;
  viewshed: ViewshedAndMassingController;
  routing: EmergencyRoutingController;
  townXray: TownXrayController;
  pierInfra: PierInfraController;
  infraAlerts: InfraAlertsController;
  roiExport: RoiExporterController;
  preBoard: PreBoardConfig;
}): AppController {
  const {
    pierData,
    sceneCtx,
    pier,
    terrain,
    water,
    coastalStructures,
    townBuildings,
    landmarks,
    roadsAndCanopy,
    env,
    labels,
    inspector,
    measure,
    search,
    floodEngine,
    marineOps,
    impactScorecard,
    solarAnalysis,
    viewshed,
    routing,
    townXray,
    pierInfra,
    infraAlerts,
    roiExport,
    preBoard,
  } = params;

  inspector.setBuildingResolver((obj, faceIndex) =>
    obj ? townBuildings.getBuildingFromHit(obj, faceIndex) : null
  );
  inspector.setFloodTelemetryResolver((id, kind) =>
    floodEngine.getAssetTelemetry(id, kind)
  );

  const state: AppState = {
    datum: "MLW",
    waterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
    tideLabel: "MHW",
    mode: "realistic",
    floodMode: "connected",
    rainfallInHr: 0.0,
    activeScenarios: [],
    showLabels: true,
    waterOpacity: 0.72,
    measureMode: false,
    livePinned: false,
    env: env.state,
  };

  let savedConnectedWaterLevel = state.waterLevelNAVD88;
  let savedConnectedTideLabel = state.tideLabel;

  const extraRaycastTargets: THREE.Object3D[] = [
    ...floodEngine.scenarios.clickableObjects,
    ...marineOps.clickableObjects,
    roadsAndCanopy.roadMesh,
  ];
  const mouse = new THREE.Vector2();

  // Start adaptationBarriers hidden until user toggles a scenario or checks the layer box
  sceneCtx.layers.setVisible("adaptationBarriers", false);

  function registerRaycastTarget(obj: THREE.Object3D): void {
    extraRaycastTargets.push(obj);
  }

  function isVisibleInHierarchy(o: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = o;
    while (cur) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  function getHit(e: PointerEvent): THREE.Intersection[] {
    mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
    mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
    sceneCtx.raycaster.setFromCamera(mouse, sceneCtx.camera);
    const targets = [
      ...pier.clickableObjects,
      ...pierInfra.clickableObjects,
      ...coastalStructures.clickableObjects,
      ...landmarks.clickableObjects,
      ...townBuildings.clickableObjects,
      ...viewshed.clickableObjects,
      ...routing.clickableObjects,
      ...townXray.clickableObjects,
      ...extraRaycastTargets,
      ...terrain.getRaycastTargets(),
    ].filter(isVisibleInHierarchy);
    return sceneCtx.raycaster.intersectObjects(targets, false);
  }

  let hasTelemetryReading = false;

  function updateTelemetryFromHits(hits: THREE.Intersection[]): void {
    if (!hits.length) return;
    const h0 = hits[0];
    const pt = h0.point; // Town World Space: X=East, Y=ft NAVD88, Z=South
    const isCcs = h0.object === pier.ccsBathyMesh;
    const isTerrain = terrain.isTerrainMesh(h0.object);
    const elevNavd = isCcs ? pt.y - CCS_BATHY_OFFSET_FT : pt.y;
    const elevMlw = convertElevation(elevNavd, "MLW");
    const elevActive = convertElevation(elevNavd, state.datum);
    const [spE, spN] = townToStatePlane(pt.x, pt.z);
    const [xp, zp] = townXZToPierLocal(pt.x, pt.z);
    const isNearPier = xp >= -250 && xp <= 600 && zp >= -80 && zp <= 1400;

    const hitBldg = townBuildings.getBuildingFromHit(h0.object, h0.faceIndex);
    const hitRoad = roadsAndCanopy.getRoadFromHit(h0.object, h0.faceIndex);
    const hitUd = h0.object.userData as ClickableUserData | undefined;
    const hitLm =
      hitUd?.inspKey === "townLandmark"
        ? (hitUd.customData as LandmarkRecord | undefined)
        : undefined;
    const hitInfra =
      hitUd?.inspKey === "pierInfra"
        ? (hitUd.customData as PierInfraAsset | undefined)
        : undefined;

    const locPrefix = hitInfra
      ? hitInfra.name
      : hitLm
      ? hitLm.name
      : hitBldg
      ? hitBldg.addr || `Struct ${hitBldg.id}`
      : hitRoad
      ? hitRoad.name || `Road ${hitRoad.id}`
      : isNearPier
      ? `STA ${formatStation(approxStationTown(pt.x, pt.z, pierData.meta.curve))}`
      : `Town (${pt.x >= 0 ? "+" : ""}${pt.x.toFixed(0)}, ${pt.z >= 0 ? "+" : ""}${pt.z.toFixed(0)})`;

    const depth = state.waterLevelNAVD88 - elevNavd;
    const depthTxt =
      isTerrain || isCcs
        ? depth > 0
          ? ` | Depth ${depth.toFixed(1)}'`
          : " | Dry"
        : "";

    let marineTxt = "";
    if ((isTerrain || isCcs) && depth > 0) {
      const mSamp = marineOps.sampleLocation(pt.x, pt.z);
      if (mSamp.inBounds) {
        marineTxt = ` | Hs ${mSamp.waveHsFt.toFixed(1)}'`;
        if (mSamp.ukcFt !== null) {
          marineTxt += mSamp.ukcFt <= 0
            ? ` | UKC ${mSamp.ukcFt.toFixed(1)}' GROUND`
            : ` | UKC +${mSamp.ukcFt.toFixed(1)}'`;
        }
      }
    }

    let elevDetail: string;
    if (state.datum === "NAVD88") {
      elevDetail = `${elevNavd >= 0 ? "+" : ""}${elevNavd.toFixed(1)}' NAVD88 (${elevMlw >= 0 ? "+" : ""}${elevMlw.toFixed(1)}' MLW)`;
    } else if (state.datum === "MLW") {
      elevDetail = `${elevMlw >= 0 ? "+" : ""}${elevMlw.toFixed(1)}' MLW (${elevNavd >= 0 ? "+" : ""}${elevNavd.toFixed(1)}' NAVD88)`;
    } else {
      elevDetail = `${elevActive >= 0 ? "+" : ""}${elevActive.toFixed(1)}' MLLW (${elevNavd >= 0 ? "+" : ""}${elevNavd.toFixed(1)}' NAVD88 / ${elevMlw >= 0 ? "+" : ""}${elevMlw.toFixed(1)}' MLW)`;
    }

    const hoverEl = document.getElementById("hover-readout");
    if (hoverEl) {
      hoverEl.textContent = `${locPrefix} | El ${elevDetail}${depthTxt}${marineTxt} | E ${spE.toFixed(0)} N ${spN.toFixed(0)}`;
      hasTelemetryReading = true;
    }
  }

  function handleHover(e: PointerEvent): void {
    const hits = getHit(e);
    if (!hits.length) return;
    updateTelemetryFromHits(hits);
  }

  function handleSceneClick(e: PointerEvent): void {
    const hits = getHit(e);
    if (!hits.length) return;
    updateTelemetryFromHits(hits);
    if (viewshed.handleScenePick(hits[0].point)) {
      return;
    }
    if (measure.isActive()) {
      measure.addPoint(hits[0].point, state.datum);
      return;
    }
    if (
      state.mode === "xray" &&
      (sceneCtx.layers.isVisible("townXray") || sceneCtx.layers.isVisible("pierInfra"))
    ) {
      const xrayHit = hits.find((h) => {
        const k = (h.object.userData as ClickableUserData | undefined)?.inspKey;
        return k === "townUtility" || k === "pierInfra";
      });
      if (xrayHit && xrayHit.distance - hits[0].distance < 85) {
        const ud = xrayHit.object.userData as ClickableUserData;
        inspector.open(
          {
            inspKey: ud.inspKey!,
            customData: ud.customData,
            hitPoint: xrayHit.point,
            faceIndex: xrayHit.faceIndex,
            instanceId: xrayHit.instanceId ?? null,
            hitObject: xrayHit.object,
          },
          { datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 }
        );
        return;
      }
    }
    const hitObj = hits.find(
      (h) => (h.object.userData as ClickableUserData | undefined)?.inspKey
    );
    if (hitObj) {
      const ud = hitObj.object.userData as ClickableUserData;
      inspector.open(
        {
          inspKey: ud.inspKey!,
          customData: ud.customData,
          hitPoint: hitObj.point,
          faceIndex: hitObj.faceIndex,
          instanceId: hitObj.instanceId ?? null,
          hitObject: hitObj.object,
        },
        { datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 }
      );
      return;
    }
    const h0 = hits[0];
    if (
      terrain.isTerrainMesh(h0.object) &&
      h0.point.y <= Math.max(state.waterLevelNAVD88 + 4.5, 6.0)
    ) {
      const mSamp = marineOps.sampleLocation(h0.point.x, h0.point.z);
      if (mSamp.inBounds) {
        inspector.open(
          {
            inspKey: "harborSpot",
            hitPoint: h0.point,
            hitObject: h0.object,
          },
          { datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 }
        );
      }
    }
  }

  let boardMode!: BoardModeController;

  function handleDoubleTap(e: PointerEvent): void {
    if (measure.isActive() || viewshed.isPickMode()) return;
    const hits = getHit(e);
    if (!hits.length) return;
    const h0 = hits[0];
    sceneCtx.controls.tTarget.copy(h0.point);
    sceneCtx.controls.tRadius = Math.max(
      120,
      Math.min(36000, sceneCtx.controls.tRadius * 0.55)
    );
    boardMode.syncCamActive(null);
    updateTelemetryFromHits(hits);
  }

  sceneCtx.setPointerHandlers({
    onClick: handleSceneClick,
    onHover: handleHover,
    onDoubleTap: handleDoubleTap,
  });

  const tideSlider = document.getElementById("tide-slider") as HTMLInputElement | null;

  function renderTideUI(): void {
    const valNAVD88 = state.waterLevelNAVD88;
    const valMLW = convertElevation(valNAVD88, "MLW");
    const valMLLW = convertElevation(valNAVD88, "MLLW");
    const valPrimary = convertElevation(valNAVD88, state.datum);

    const primaryEl = document.getElementById("tide-primary");
    const secondaryEl = document.getElementById("tide-secondary");
    const labelEl = document.getElementById("tide-label");

    if (primaryEl) {
      primaryEl.textContent = `${valPrimary >= 0 ? "+" : ""}${valPrimary.toFixed(2)} ft ${state.datum}`;
    }
    if (secondaryEl) {
      if (state.datum === "MLW") {
        secondaryEl.textContent = `${valNAVD88 >= 0 ? "+" : ""}${valNAVD88.toFixed(2)} NAVD88 · ${valMLLW >= 0 ? "+" : ""}${valMLLW.toFixed(2)} MLLW`;
      } else if (state.datum === "NAVD88") {
        secondaryEl.textContent = `${valMLW >= 0 ? "+" : ""}${valMLW.toFixed(2)} MLW · ${valMLLW >= 0 ? "+" : ""}${valMLLW.toFixed(2)} MLLW`;
      } else {
        secondaryEl.textContent = `${valNAVD88 >= 0 ? "+" : ""}${valNAVD88.toFixed(2)} NAVD88 · ${valMLW >= 0 ? "+" : ""}${valMLW.toFixed(2)} MLW`;
      }
    }
    if (labelEl) {
      labelEl.textContent = state.tideLabel;
    }

    if (tideSlider) {
      const minVal = convertElevation(-2.0 - NAVD88_IN_MLW, state.datum);
      const maxVal = convertElevation(19.0 - NAVD88_IN_MLW, state.datum);
      tideSlider.min = minVal.toFixed(2);
      tideSlider.max = maxVal.toFixed(2);
      tideSlider.value = Math.max(minVal, Math.min(maxVal, valPrimary)).toFixed(2);
    }

    const freeboard = 16.53 - valMLW;
    const fbEl = document.getElementById("metric-freeboard");
    if (fbEl) {
      fbEl.textContent = `${freeboard >= 0 ? "+" : ""}${freeboard.toFixed(1)} ft`;
    }

    const dy = Math.abs(16.5 - (valMLW + 4.5));
    const horiz = Math.sqrt(Math.max(100, 55.0 * 55.0 - dy * dy));
    const slopeRatio = dy < 0.2 ? 99 : horiz / dy;
    const adaOk = slopeRatio >= 12.0;
    const slopeEl = document.getElementById("metric-slope");
    if (slopeEl) {
      slopeEl.textContent =
        slopeRatio >= 90
          ? "Level"
          : `1 : ${slopeRatio.toFixed(1)} (${adaOk ? "ADA OK" : "Steep"})`;
    }

    const alertEl = document.getElementById("tide-alert");
    if (alertEl) {
      alertEl.className = "alert-badge";
      if (valMLW >= 16.5) {
        alertEl.classList.add("danger");
        alertEl.textContent =
          "OVERTOPPING: Water exceeds Main Pier deck (+16.5' MLW)!";
      } else if (valMLW >= 13.6) {
        alertEl.classList.add("warn");
        alertEl.textContent =
          "CAUTION: Above +13.6' MLW — Sheet 35 requires raising Ramp Rider.";
      } else if (!adaOk) {
        alertEl.classList.add("warn");
        alertEl.textContent =
          "Low-water ferry gangway steeper than 1:12 ADA limit.";
      } else {
        alertEl.textContent = "";
      }
    }
  }

  function renderFloodModeUI(): void {
    document
      .querySelectorAll<HTMLElement>("#flood-mode-grid .mini-btn")
      .forEach((b) =>
        b.classList.toggle("active", b.dataset.floodMode === state.floodMode)
      );
    const badge = document.getElementById("flood-mode-badge");
    if (badge) {
      badge.textContent =
        state.floodMode === "connected"
          ? "CONNECTED"
          : state.floodMode === "mcfrm2030"
          ? "MC-FRM 2030"
          : state.floodMode === "mcfrm2050"
          ? "MC-FRM 2050"
          : "MC-FRM 2070";
    }
  }

  function renderRainfallUI(): void {
    const slider = document.getElementById("rain-slider") as HTMLInputElement | null;
    if (slider) slider.value = state.rainfallInHr.toFixed(1);
    const lbl = document.getElementById("rain-label");
    if (lbl) {
      if (state.rainfallInHr <= 0) {
        lbl.textContent = "0.0 in/hr · Dry";
      } else {
        const sc = floodEngine.getLastScorecard();
        const pct = Math.round(sc.tideLockFactor * 100);
        lbl.textContent = `${state.rainfallInHr.toFixed(1)} in/hr · ${pct}% Tide-Lock`;
      }
    }
  }

  function renderScenarioUI(): void {
    const activeSet = new Set<ScenarioId>(state.activeScenarios);
    document
      .querySelectorAll<HTMLInputElement>("#scenario-list input[data-scenario]")
      .forEach((chk) => {
        const sid = chk.dataset.scenario as ScenarioId | undefined;
        if (sid) chk.checked = activeSet.has(sid);
      });
    const cntLbl = document.getElementById("scenario-count-lbl");
    if (cntLbl) {
      cntLbl.textContent =
        state.activeScenarios.length === 0
          ? "Baseline"
          : state.activeScenarios.length === 4
          ? "All 4 Active"
          : `${state.activeScenarios.length} Active`;
    }
  }

  function syncFothCheckboxes(visible: boolean): void {
    const layerChk = document.querySelector<HTMLInputElement>(
      '#layer-list input[data-layer="modernization"]'
    );
    const syncChk = document.getElementById("chk-foth-sync") as HTMLInputElement | null;
    if (layerChk) layerChk.checked = visible;
    if (syncChk) syncChk.checked = visible;
  }

  function renderMarineOpsUI(): void {
    const ms = marineOps.state;
    const badge = document.getElementById("marine-ops-badge");
    if (badge) {
      badge.textContent = `${degToCompass(ms.activeWindDirDeg)} ${Math.round(ms.activeWindKt)} kt`;
    }
    const hsLbl = document.getElementById("marine-hs-lbl");
    if (hsLbl) {
      hsLbl.textContent = `Pier ${ms.pierHsFt.toFixed(1)}' · Max ${ms.maxHarborHsFt.toFixed(1)}'`;
    }
    const windLbl = document.getElementById("marine-wind-lbl");
    if (windLbl) {
      windLbl.textContent =
        ms.windPreset === "live"
          ? "Live/Wx"
          : MARINE_WIND_PRESETS[ms.windPreset].label;
    }
    document
      .querySelectorAll<HTMLElement>("#marine-wind-presets .mini-btn")
      .forEach((b) =>
        b.classList.toggle("active", b.dataset.windPreset === ms.windPreset)
      );
    const waveChk = document.getElementById("chk-wave-exposure") as HTMLInputElement | null;
    if (waveChk) waveChk.checked = ms.waveExposureVisible;

    const waveLegend = document.getElementById("marine-wave-legend");
    if (waveLegend) {
      waveLegend.style.display = ms.waveExposureVisible ? "flex" : "none";
    }
    const waveMaxLbl = document.getElementById("marine-wave-max-lbl");
    if (waveMaxLbl) {
      waveMaxLbl.textContent = `${ms.maxHarborHsFt.toFixed(1)}'`;
    }

    const ukcLbl = document.getElementById("ukc-status-lbl");
    if (ukcLbl) {
      ukcLbl.textContent = ms.ukcDraftFt <= 0 ? "Off" : `${ms.ukcDraftFt}' Draft`;
    }
    const ukcLegend = document.getElementById("marine-ukc-legend");
    if (ukcLegend) {
      ukcLegend.style.display = ms.ukcDraftFt > 0 ? "flex" : "none";
    }
    const ukcSummary = document.getElementById("marine-ukc-summary");
    if (ukcSummary && ms.ukcDraftFt > 0) {
      const cellAreaAcres = (70.3125 * 70.3125) / 43560;
      const warnAcres = Math.round(ms.marginalCount * cellAreaAcres);
      const grndAcres = Math.round(ms.groundingCount * cellAreaAcres);
      ukcSummary.textContent = `UKC = depth − ${ms.ukcDraftFt}' draft · Shoals: ${warnAcres} ac warn · ${grndAcres} ac grnd`;
    }
    document
      .querySelectorAll<HTMLElement>("#ukc-draft-grid .mini-btn")
      .forEach((b) =>
        b.classList.toggle("active", Number(b.dataset.draft) === ms.ukcDraftFt)
      );
  }

  function applyTideNAVD88(valNAVD88: number, labelName: string | null = null): void {
    if (state.floodMode !== "connected") {
      state.floodMode = "connected";
      renderFloodModeUI();
    }
    state.waterLevelNAVD88 = valNAVD88;
    savedConnectedWaterLevel = valNAVD88;
    if (labelName) {
      state.tideLabel = labelName;
      savedConnectedTideLabel = labelName;
    }
    pier.updateWaterAndFloats(valNAVD88);
    water.setWaterLevel(valNAVD88);
    marineOps.setWaterLevel(valNAVD88);
    infraAlerts.onTideChanged(valNAVD88);
    renderTideUI();
    renderMarineOpsUI();
    void floodEngine
      .setFloodState({ floodMode: "connected", waterLevelNAVD88: valNAVD88 })
      .then((sc) => {
        impactScorecard.update(sc, state.datum);
        renderRainfallUI();
        inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
      });
  }

  async function applyFloodMode(mode: FloodMode): Promise<void> {
    if (state.floodMode === "connected" && mode !== "connected") {
      savedConnectedWaterLevel = state.waterLevelNAVD88;
      savedConnectedTideLabel = state.tideLabel;
    }
    state.floodMode = mode;
    renderFloodModeUI();

    let nextWater = savedConnectedWaterLevel;
    if (mode !== "connected") {
      nextWater = MCFRM_OPEN_SEA_LEVEL_NAVD88[mode];
      state.tideLabel =
        mode === "mcfrm2030"
          ? "MC-FRM 2030"
          : mode === "mcfrm2050"
          ? "MC-FRM 2050"
          : "MC-FRM 2070";
    } else {
      state.tideLabel = savedConnectedTideLabel;
    }

    state.waterLevelNAVD88 = nextWater;
    pier.updateWaterAndFloats(nextWater);
    water.setWaterLevel(nextWater);
    marineOps.setWaterLevel(nextWater);
    infraAlerts.onTideChanged(nextWater);
    renderTideUI();
    renderMarineOpsUI();

    const sc = await floodEngine.setFloodState({
      floodMode: mode,
      waterLevelNAVD88: nextWater,
    });
    impactScorecard.update(sc, state.datum);
    renderRainfallUI();
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  }

  async function applyRainfall(inHr: number): Promise<void> {
    state.rainfallInHr = Math.max(0, Math.min(6, inHr));
    const sc = await floodEngine.setFloodState({ rainfallInHr: state.rainfallInHr });
    impactScorecard.update(sc, state.datum);
    renderRainfallUI();
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  }

  async function applyScenarios(ids: ScenarioId[]): Promise<void> {
    const prevCount = state.activeScenarios.length;
    state.activeScenarios = [...ids];
    renderScenarioUI();
    if (ids.length > 0 && prevCount === 0) {
      sceneCtx.layers.setVisible("adaptationBarriers", true);
      const barChk = document.querySelector<HTMLInputElement>(
        '#layer-list input[data-layer="adaptationBarriers"]'
      );
      if (barChk) barChk.checked = true;
    }
    const sc = await floodEngine.setFloodState({ activeScenarios: ids });
    impactScorecard.update(sc, state.datum);
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  }

  function updateDatumPresetButtons(): void {
    document.querySelectorAll<HTMLElement>(".tide-presets .mini-btn").forEach((btn) => {
      const mlwRaw = Number(btn.dataset.tideMlw);
      const name = btn.dataset.name || "";
      if (!Number.isFinite(mlwRaw)) return;
      const valInDatum = convertElevation(mlwRaw - NAVD88_IN_MLW, state.datum);
      const shortName = PRESET_DISPLAY_NAMES[name] || name;
      btn.textContent = `${shortName} ${valInDatum >= 0 ? "+" : ""}${valInDatum.toFixed(1)}'`;
    });

    const legTitle = document.getElementById("legend-title");
    const legRange = document.getElementById("legend-range");
    if (legTitle) legTitle.textContent = `Topobathy (ft ${state.datum}):`;
    if (legRange) {
      const minV = convertElevation(-22.0 - NAVD88_IN_MLW, state.datum);
      const maxV = convertElevation(2.0 - NAVD88_IN_MLW, state.datum);
      legRange.textContent = `${minV >= 0 ? "+" : ""}${minV.toFixed(0)}' … ${maxV >= 0 ? "+" : ""}${maxV.toFixed(0)}'`;
    }
  }

  function setDatum(datum: Datum): void {
    state.datum = datum;
    document
      .querySelectorAll<HTMLElement>("#datum-switch .mini-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset.datum === datum));
    updateDatumPresetButtons();
    renderTideUI();
    impactScorecard.update(floodEngine.getLastScorecard(), state.datum);
    viewshed.refreshFloodExposure();
    measure.refreshDatum(datum);
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  }

  function applyMode(mode: VisualizationMode): void {
    state.mode = mode;
    document
      .querySelectorAll<HTMLElement>("#mode-grid .mini-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset.mode === mode));

    const isXray = mode === "xray";
    pier.deckMaterials.forEach((m) => {
      m.opacity = isXray ? 0.26 : 1.0;
      m.depthWrite = !isXray;
    });
    terrain.setXrayMode(isXray);
    roadsAndCanopy.setXrayMode(isXray);
    if (isXray) {
      townXray.setVisible(true);
    }

    const isCond = mode === "condition";
    pier.conditionMeshes.forEach(({ mesh, origMat, ratingColor }) => {
      if (isCond) {
        const ud = mesh.userData as ClickableUserData;
        if (!ud.condMat) {
          ud.condMat = new THREE.MeshStandardMaterial({
            color: ratingColor,
            roughness: 0.6,
          });
          sceneCtx.setupCsmMaterial(ud.condMat);
        }
        mesh.material = ud.condMat;
      } else {
        mesh.material = origMat;
      }
    });

    const isBathy = mode === "bathy";
    const ccsGroup = sceneCtx.layers.getLayer("ccsBathy");
    if (isBathy && ccsGroup && !ccsGroup.visible) {
      sceneCtx.layers.setVisible("ccsBathy", true);
      const chk = document.querySelector<HTMLInputElement>(
        '#layer-list input[data-layer="ccsBathy"]'
      );
      if (chk) chk.checked = true;
    }

    terrain.setBathymetryMode(isBathy);

    if (
      pier.ccsBathyMesh &&
      pier.ccsBathyTurboColors &&
      pier.ccsBathyNaturalColors
    ) {
      const cAttr = pier.ccsBathyMesh.geometry.getAttribute(
        "color"
      ) as THREE.BufferAttribute;
      (cAttr.array as Float32Array).set(
        isBathy ? pier.ccsBathyTurboColors : pier.ccsBathyNaturalColors
      );
      cAttr.needsUpdate = true;
    }

    const waterOpInput = document.getElementById("water-op") as HTMLInputElement | null;
    water.setOpacity(
      isBathy ? 0.18 : parseFloat(waterOpInput?.value || "0.72")
    );

    const showLegend =
      isBathy && (sceneCtx.layers.isVisible("ccsBathy") || sceneCtx.layers.isVisible("shore"));
    document.getElementById("legend-bar")?.classList.toggle("open", showLegend);
  }

  // Wire UI Events
  document.getElementById("btn-live")?.addEventListener("click", () => {
    const next = !env.isLivePinned();
    if (next) solarAnalysis.pause();
    state.livePinned = next;
    env.setLivePinned(next);
    solarAnalysis.refreshReadout();
  });
  document.getElementById("btn-live-refresh")?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (env.isLivePinned()) {
      env.syncLiveClockOnly();
      void env.refreshLiveConditions();
    }
  });

  document.getElementById("cam-pills")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-cam]");
    if (btn?.dataset.cam) sceneCtx.setCameraPreset(btn.dataset.cam);
  });

  document.getElementById("datum-switch")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-datum]");
    const d = btn?.dataset.datum as Datum | undefined;
    if (d === "NAVD88" || d === "MLW" || d === "MLLW") {
      setDatum(d);
    }
  });

  tideSlider?.addEventListener("input", () => {
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll(".tide-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    const sliderVal = parseFloat(tideSlider.value);
    applyTideNAVD88(toNavd88(sliderVal, state.datum), "Custom Tide");
  });

  document.querySelectorAll<HTMLElement>(".tide-presets .mini-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (env.isLivePinned()) {
        state.livePinned = false;
        env.setLivePinned(false);
      }
      document
        .querySelectorAll(".tide-presets .mini-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mlwVal = parseFloat(btn.dataset.tideMlw || "9.3");
      applyTideNAVD88(mlwVal - NAVD88_IN_MLW, btn.dataset.name || "Custom");
    });
  });

  document.getElementById("sun-slider")?.addEventListener("input", (e) => {
    solarAnalysis.pause();
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll("#tod-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    env.applySun(parseFloat((e.target as HTMLInputElement).value));
    solarAnalysis.refreshReadout();
    viewshed.refreshFloodExposure();
  });

  document.getElementById("tod-presets")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-tod]");
    if (!btn?.dataset.tod) return;
    solarAnalysis.pause();
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll<HTMLElement>("#tod-presets .mini-btn")
      .forEach((b) => b.classList.toggle("active", b === btn));
    const sol = computeSolarPosition(env.state.isoDate, 12);
    const hrs: Record<string, number> = {
      dawn: Math.max(4.5, sol.sunriseHr + 0.25),
      noon: 12.0,
      sunset: Math.min(21.5, sol.sunsetHr - 0.25),
      night: 22.0,
    };
    env.applySun(hrs[btn.dataset.tod] ?? 12.0);
    solarAnalysis.refreshReadout();
    viewshed.refreshFloodExposure();
  });

  document.getElementById("doy-slider")?.addEventListener("input", (e) => {
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll("#season-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    const yr = parseInt(env.state.isoDate.slice(0, 4), 10) || 2026;
    env.applyDateIso(
      doyToIso(yr, parseInt((e.target as HTMLInputElement).value, 10))
    );
    solarAnalysis.refreshReadout();
    viewshed.refreshFloodExposure();
  });

  document.getElementById("date-picker")?.addEventListener("change", (e) => {
    const val = (e.target as HTMLInputElement).value;
    if (!val) return;
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll("#season-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    env.applyDateIso(val);
    solarAnalysis.refreshReadout();
    viewshed.refreshFloodExposure();
  });

  document.getElementById("season-presets")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-doy]");
    if (!btn?.dataset.doy) return;
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    document
      .querySelectorAll<HTMLElement>("#season-presets .mini-btn")
      .forEach((b) => b.classList.toggle("active", b === btn));
    const yr = parseInt(env.state.isoDate.slice(0, 4), 10) || 2026;
    env.applyDateIso(doyToIso(yr, parseInt(btn.dataset.doy, 10)));
    solarAnalysis.refreshReadout();
    viewshed.refreshFloodExposure();
  });

  document.getElementById("weather-grid")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-weather]");
    if (!btn?.dataset.weather) return;
    if (env.isLivePinned()) {
      state.livePinned = false;
      env.setLivePinned(false);
    }
    env.state.windCustom = false;
    env.applyWeather(btn.dataset.weather as WeatherKind);
  });

  document.getElementById("flood-mode-grid")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-flood-mode]");
    const mode = btn?.dataset.floodMode as FloodMode | undefined;
    if (mode) void applyFloodMode(mode);
  });

  document.getElementById("rain-slider")?.addEventListener("input", (e) => {
    const val = parseFloat((e.target as HTMLInputElement).value);
    if (Number.isFinite(val)) void applyRainfall(val);
  });

  document.getElementById("scenario-list")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    if (inp.dataset.syncLayer === "modernization") {
      sceneCtx.layers.setVisible("modernization", inp.checked);
      syncFothCheckboxes(inp.checked);
      return;
    }
    if (inp.dataset.scenario) {
      const checked: ScenarioId[] = [];
      document
        .querySelectorAll<HTMLInputElement>("#scenario-list input[data-scenario]")
        .forEach((el) => {
          if (el.checked && el.dataset.scenario) {
            checked.push(el.dataset.scenario as ScenarioId);
          }
        });
      void applyScenarios(checked);
    }
  });

  document.getElementById("chk-wave-exposure")?.addEventListener("change", (e) => {
    marineOps.setWaveExposureVisible((e.target as HTMLInputElement).checked);
    renderMarineOpsUI();
  });

  document.getElementById("marine-wind-presets")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-wind-preset]");
    const preset = btn?.dataset.windPreset as MarineWindPresetId | undefined;
    if (!preset) return;
    if (preset === "live") {
      marineOps.setWindPreset("live");
      env.state.windCustom = false;
      env.applyWeather(env.state.weather, null, 225);
      if (env.isLivePinned()) {
        void env.refreshLiveConditions();
      }
    } else {
      const cfg = MARINE_WIND_PRESETS[preset];
      marineOps.setWindPreset(preset);
      env.applyWeather(env.state.weather, cfg.kt, cfg.dirDeg);
    }
    renderMarineOpsUI();
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  });

  document.getElementById("ukc-draft-grid")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-draft]");
    if (!btn?.dataset.draft) return;
    const draft = parseFloat(btn.dataset.draft);
    if (!Number.isFinite(draft)) return;
    marineOps.setUkcDraftFt(draft);
    renderMarineOpsUI();
    inspector.refresh({ datum: state.datum, waterLevelNAVD88: state.waterLevelNAVD88 });
  });

  document.getElementById("mode-grid")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-mode]");
    if (btn?.dataset.mode) applyMode(btn.dataset.mode as VisualizationMode);
  });

  document.getElementById("layer-list")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const layerId = inp.dataset.layer;
    if (!layerId) return;
    if (layerId === "labels") {
      state.showLabels = inp.checked;
      labels.setContainerVisible(state.showLabels);
    } else if (layerId === "femaZones") {
      void floodEngine.setFemaZonesVisible(inp.checked);
    } else if (layerId === "modernization") {
      sceneCtx.layers.setVisible("modernization", inp.checked);
      syncFothCheckboxes(inp.checked);
    } else if (layerId === "emergencyRoutes") {
      routing.setVisible(inp.checked);
    } else if (layerId === "townXray") {
      townXray.setVisible(inp.checked);
    } else if (layerId === "pierInfra") {
      pierInfra.setVisible(inp.checked);
    } else if (sceneCtx.layers.getLayer(layerId)) {
      sceneCtx.layers.setVisible(layerId, inp.checked);
      if (layerId === "ccsBathy" || layerId === "shore") {
        const showLegend =
          state.mode === "bathy" &&
          (sceneCtx.layers.isVisible("ccsBathy") || sceneCtx.layers.isVisible("shore"));
        document.getElementById("legend-bar")?.classList.toggle("open", showLegend);
      }
    }
  });

  document.getElementById("input-xray-geojson")?.addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      townXray.importGeoJsonText(text, file.name);
      townXray.setVisible(true);
      applyMode("xray");
    } catch (err) {
      const statusEl = document.getElementById("xray-import-status");
      if (statusEl) {
        statusEl.textContent = `GeoJSON error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      input.value = "";
    }
  });

  const infraStatusEl = document.getElementById("infra-geojson-status");
  if (infraStatusEl) {
    infraStatusEl.textContent = `${pierInfra.getAssets().length} pier assets loaded (EPSG:4326)`;
  }

  function downloadTextFile(text: string, fileName: string, mime = "application/geo+json"): void {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    window.setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 5000);
  }

  document.getElementById("input-infra-geojson")?.addEventListener("change", async (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const res = pierInfra.importGeoJsonText(text, file.name);
      pierInfra.setVisible(true);
      if (infraStatusEl) {
        infraStatusEl.textContent = `Loaded ${res.count} ${res.kind} asset${res.count === 1 ? "" : "s"} (${res.crsDetected}) · ${file.name}`;
      }
    } catch (err) {
      if (infraStatusEl) {
        infraStatusEl.textContent = `GeoJSON error: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      input.value = "";
    }
  });

  document.getElementById("btn-infra-export-pts")?.addEventListener("click", () => {
    const json = pierInfra.exportGeoJson("points");
    downloadTextFile(json, "infra_points.geojson");
    if (infraStatusEl) {
      infraStatusEl.textContent = "Exported infra_points.geojson (RFC 7946 EPSG:4326)";
    }
  });

  document.getElementById("btn-infra-export-lines")?.addEventListener("click", () => {
    const json = pierInfra.exportGeoJson("lines");
    downloadTextFile(json, "infra_lines.geojson");
    if (infraStatusEl) {
      infraStatusEl.textContent = "Exported infra_lines.geojson (RFC 7946 EPSG:4326)";
    }
  });

  document.getElementById("fault-sim-grid")?.addEventListener("click", (e) => {
    if (infraAlerts.getFeedStatus().isLive) return;
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-fault-scenario]");
    const scenario = btn?.dataset.faultScenario as FaultScenarioId | undefined;
    if (!scenario) return;
    infraAlerts.triggerScenario(scenario);
    document
      .querySelectorAll<HTMLElement>("#fault-sim-grid [data-fault-scenario]")
      .forEach((b) =>
        b.classList.toggle("active", scenario !== "reset_all" && b === btn)
      );
  });

  const relayUrlInput = document.getElementById("relay-url-input") as HTMLInputElement | null;
  const relayTokenInput = document.getElementById("relay-staff-token") as HTMLInputElement | null;
  const relayActorInput = document.getElementById("relay-staff-actor") as HTMLInputElement | null;
  const relayRememberChk = document.getElementById("relay-remember-token") as HTMLInputElement | null;
  const relayConnectBtn = document.getElementById("btn-relay-connect") as HTMLButtonElement | null;
  const relayDisconnectBtn = document.getElementById("btn-relay-disconnect") as HTMLButtonElement | null;
  const relayStatusReadout = document.getElementById("relay-status-readout");

  const savedRelayConfig = loadSavedRelayConfig();
  const queryRelayUrl = getRelayUrlFromQuery();
  if (relayUrlInput) {
    relayUrlInput.value = queryRelayUrl ?? savedRelayConfig.baseUrl;
  }
  if (relayTokenInput) {
    relayTokenInput.value = savedRelayConfig.staffToken;
  }
  if (relayActorInput) {
    relayActorInput.value = savedRelayConfig.staffActor;
  }
  if (relayRememberChk) {
    relayRememberChk.checked = savedRelayConfig.rememberToken;
  }

  let relayFormError: string | null = null;

  function syncRelayUI(): void {
    const feed = infraAlerts.getFeedStatus();
    relayConnectBtn?.classList.toggle("active", feed.isLive);
    relayDisconnectBtn?.classList.toggle("active", !feed.isLive);

    document
      .querySelectorAll<HTMLButtonElement>("#fault-sim-grid [data-fault-scenario]")
      .forEach((btn) => {
        btn.disabled = feed.isLive;
        if (feed.isLive) {
          btn.classList.remove("active");
          btn.title = "Disabled while connected to Live Telemetry Relay";
        } else {
          btn.removeAttribute("title");
        }
      });

    if (relayStatusReadout) {
      if (relayFormError) {
        relayStatusReadout.textContent = relayFormError;
        relayStatusReadout.classList.add("error");
        return;
      }
      if (!feed.isLive) {
        relayStatusReadout.textContent = "Simulated Mode · Fault Sim active";
        relayStatusReadout.classList.remove("error");
        return;
      }

      const modeLabel =
        feed.mode === "live_sse"
          ? "Live SSE"
          : feed.mode === "live_poll"
          ? "Live Polling (5s)"
          : feed.mode === "connecting"
          ? "Connecting…"
          : "Relay Error";
      const authLabel = feed.hasStaffToken ? "Staff Write" : "Read-Only";
      const syncText = feed.lastSyncAt
        ? ` · Synced ${new Date(feed.lastSyncAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
          })}`
        : "";
      const errText = feed.lastError ? ` · ${feed.lastError}` : "";
      relayStatusReadout.textContent = `${modeLabel} · ${authLabel}${syncText}${errText}`;
      relayStatusReadout.classList.toggle(
        "error",
        feed.mode === "error" || Boolean(feed.lastError)
      );
    }
  }

  relayConnectBtn?.addEventListener("click", () => {
    const rawUrl = relayUrlInput?.value ?? "";
    const staffToken = relayTokenInput?.value.trim() ?? "";
    const staffActor = relayActorInput?.value.trim() ?? "";
    const rememberToken = relayRememberChk?.checked ?? false;
    try {
      const baseUrl = normalizeRelayBaseUrl(rawUrl);
      if (relayUrlInput) relayUrlInput.value = baseUrl;
      relayFormError = null;
      saveRelayConfig({
        baseUrl,
        staffToken,
        staffActor,
        rememberToken,
        enabled: true,
      });
      infraAlerts.connectLiveRelay({
        baseUrl,
        staffToken,
        staffActor,
        rememberToken,
      });
    } catch (err) {
      relayFormError = err instanceof Error ? err.message : String(err);
    }
    syncRelayUI();
  });

  relayDisconnectBtn?.addEventListener("click", () => {
    relayFormError = null;
    const rawUrl = relayUrlInput?.value.trim() ?? "";
    const staffToken = relayTokenInput?.value.trim() ?? "";
    const staffActor = relayActorInput?.value.trim() ?? "";
    const rememberToken = relayRememberChk?.checked ?? false;
    if (rawUrl) {
      try {
        const baseUrl = normalizeRelayBaseUrl(rawUrl);
        saveRelayConfig({
          baseUrl,
          staffToken,
          staffActor,
          rememberToken,
          enabled: false,
        });
      } catch {
        clearSavedRelayConfig();
      }
    } else {
      clearSavedRelayConfig();
    }
    infraAlerts.disconnectLiveRelay();
    syncRelayUI();
  });

  infraAlerts.onChange(syncRelayUI);

  document.getElementById("water-op")?.addEventListener("input", (e) => {
    const v = parseFloat((e.target as HTMLInputElement).value);
    state.waterOpacity = v;
    const lbl = document.getElementById("water-op-lbl");
    if (lbl) lbl.textContent = `${Math.round(v * 100)}%`;
    if (state.mode !== "bathy") water.setOpacity(v);
  });

  document.getElementById("btn-collapse")?.addEventListener("click", () => {
    document.getElementById("drawer")?.classList.add("collapsed");
  });
  document.getElementById("btn-expand")?.addEventListener("click", () => {
    document.getElementById("drawer")?.classList.remove("collapsed");
  });

  let layoutObserversAttached = false;
  function attachLayoutObservers(): void {
    if (layoutObserversAttached) return;
    layoutObserversAttached = true;
    const tb = document.querySelector(".topbar");
    const dr = document.getElementById("drawer");
    const sc = document.getElementById("impact-scorecard");
    const inspEl = document.getElementById("inspector");
    const dockEl = document.getElementById("board-nav-dock");
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        syncLayoutOffsets();
      });
      if (tb) ro.observe(tb);
      if (dr) ro.observe(dr);
      if (sc) ro.observe(sc);
      if (inspEl) ro.observe(inspEl);
      if (dockEl) ro.observe(dockEl);
    }
    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(() => {
        syncLayoutOffsets();
      });
      if (dr) mo.observe(dr, { attributes: true, attributeFilter: ["class"] });
      if (sc) mo.observe(sc, { attributes: true, attributeFilter: ["class", "style"] });
      if (inspEl) mo.observe(inspEl, { attributes: true, attributeFilter: ["class"] });
    }
    if (document.fonts && typeof document.fonts.ready?.then === "function") {
      document.fonts.ready.then(() => syncLayoutOffsets()).catch(() => {});
    }
  }

  function syncLayoutOffsets(): void {
    attachLayoutObservers();
    const isBoard = document.body.classList.contains("board-mode");
    const isAnnotate = document.body.classList.contains("annotate-mode");
    if (isAnnotate) {
      labels.setViewportInsets({ top: 16, bottom: 16 });
      return;
    }

    const tb = document.querySelector(".topbar");
    const topOffset = tb ? tb.getBoundingClientRect().bottom + 8 : 66;
    const drawer = document.getElementById("drawer");
    const insp = document.getElementById("inspector");
    const expand = document.getElementById("btn-expand");
    const pickBanner = document.getElementById("pick-banner");
    const measureHud = document.getElementById("measure-hud");
    const dock = document.getElementById("board-nav-dock");
    const viewsPopover = document.getElementById("board-views-popover");
    const alertsHudEl = document.getElementById("pier-alerts-hud");

    if (drawer) drawer.style.top = `${topOffset}px`;
    if (insp) {
      insp.style.top = `${topOffset}px`;
      insp.style.maxHeight = `calc(100vh - ${topOffset + (isBoard ? 144 : 82)}px)`;
    }
    if (expand) expand.style.top = `${topOffset + 4}px`;
    if (pickBanner) pickBanner.style.top = `${topOffset + 6}px`;
    if (measureHud) {
      if (isBoard) {
        measureHud.style.top = `${topOffset + 6}px`;
        measureHud.style.bottom = "auto";
      } else {
        measureHud.style.top = "";
        measureHud.style.bottom = "";
      }
    }

    if (alertsHudEl) {
      const drawerCollapsed = drawer?.classList.contains("collapsed") ?? false;
      const drawerW = drawer ? drawer.getBoundingClientRect().width : isBoard ? 392 : 288;
      const hudLeft = drawerCollapsed
        ? isBoard
          ? 24
          : 14
        : Math.round((isBoard ? 24 : 10) + drawerW + 12);
      const hudTop = drawerCollapsed ? topOffset + (isBoard ? 52 : 44) : topOffset;
      const inspOpen = Boolean(insp && insp.classList.contains("open"));
      const inspRect = inspOpen && insp ? insp.getBoundingClientRect() : null;
      const rightLimit =
        inspRect && inspRect.width > 0
          ? inspRect.left - 12
          : window.innerWidth - (isBoard ? 436 : 344);
      const maxW = Math.min(
        isBoard ? 368 : 326,
        Math.max(220, Math.round(rightLimit - hudLeft))
      );
      const scEl = document.getElementById("impact-scorecard");
      const bottomCandidates: number[] = [];
      for (const el of [scEl, dock]) {
        if (!el) continue;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") continue;
        const r = el.getBoundingClientRect();
        if (r.height > 0 && r.top > hudTop + 100) {
          bottomCandidates.push(r.top);
        }
      }
      const bottomLimit =
        bottomCandidates.length > 0
          ? Math.min(...bottomCandidates)
          : window.innerHeight - (isBoard ? 160 : 100);
      const maxH = Math.max(120, Math.round(bottomLimit - hudTop - 10));

      alertsHudEl.style.top = `${hudTop}px`;
      alertsHudEl.style.left = `${hudLeft}px`;
      alertsHudEl.style.maxWidth = `${maxW}px`;
      alertsHudEl.style.maxHeight = `${maxH}px`;
    }

    if (dock) {
      if (isBoard) {
        const drawerCollapsed = drawer?.classList.contains("collapsed") ?? false;
        const dockRect = dock.getBoundingClientRect();
        const dockW = dockRect.width > 0 ? dockRect.width : 680;
        const drawerW = drawer ? drawer.getBoundingClientRect().width : 392;
        const minLeft = drawerCollapsed ? 24 : Math.round(24 + drawerW + 14);
        const maxRight = window.innerWidth - 112;
        const centeredLeft = (window.innerWidth - dockW) * 0.5;
        const clampedLeft = Math.max(
          minLeft,
          Math.min(centeredLeft, Math.max(minLeft, maxRight - dockW))
        );
        const centerX = clampedLeft + dockW * 0.5;
        dock.style.left = `${centerX.toFixed(0)}px`;
        dock.style.transform = "translateX(-50%)";
        if (viewsPopover) {
          const popW = Math.min(540, window.innerWidth - 48);
          const popCenter = Math.max(
            popW * 0.5 + 24,
            Math.min(centerX, window.innerWidth - popW * 0.5 - 24)
          );
          viewsPopover.style.left = `${popCenter.toFixed(0)}px`;
          viewsPopover.style.transform = "translateX(-50%)";
        }
      } else {
        dock.style.left = "";
        dock.style.transform = "";
        if (viewsPopover) {
          viewsPopover.style.left = "";
          viewsPopover.style.transform = "";
        }
      }
    }

    labels.setViewportInsets({
      top: topOffset + (isBoard ? 36 : 26),
      bottom: isBoard ? 96 : 8,
    });
  }

  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if (viewshed.isPickMode()) {
      viewshed.setPickMode(null);
      return;
    }
    if (measure.isActive()) {
      measure.setActive(false);
      return;
    }
    const viewsPop = document.getElementById("board-views-popover");
    if (viewsPop?.classList.contains("open")) {
      viewsPop.classList.remove("open");
      const viewsBtn = document.getElementById("btn-dock-views");
      viewsBtn?.classList.remove("active");
      viewsBtn?.setAttribute("aria-expanded", "false");
    }
  });

  boardMode = createBoardModeController({
    sceneCtx,
    labels,
    impactScorecard,
    preConfig: preBoard,
    onLayoutChange: syncLayoutOffsets,
    onUiModeChange: (uiMode) => {
      if (!hasTelemetryReading) {
        const hoverEl = document.getElementById("hover-readout");
        if (hoverEl) {
          hoverEl.textContent =
            uiMode === "board"
              ? "Tap town / pier / harbor"
              : "Move cursor over town / pier / harbor";
        }
      }
      measure.refreshPrompt();
    },
  });

  syncLayoutOffsets();

  window.addEventListener("resize", () => {
    sceneCtx.handleResize();
    syncLayoutOffsets();
    boardMode.refreshStatusReadout();
  });

  // Initial sync
  updateDatumPresetButtons();
  renderFloodModeUI();
  renderRainfallUI();
  renderScenarioUI();
  renderMarineOpsUI();
  syncFothCheckboxes(sceneCtx.layers.isVisible("modernization"));
  applyTideNAVD88(9.3 - NAVD88_IN_MLW, "MHW");
  env.applyDateIso(env.state.isoDate);
  env.applySun(10.5);
  env.applyWeather("clear");
  solarAnalysis.refreshReadout();
  viewshed.refreshFloodExposure();
  if (queryRelayUrl) {
    infraAlerts.connectLiveRelay({
      baseUrl: queryRelayUrl,
      staffToken: savedRelayConfig.staffToken,
      staffActor: savedRelayConfig.staffActor,
      rememberToken: savedRelayConfig.rememberToken,
    });
  } else if (savedRelayConfig.enabled && savedRelayConfig.baseUrl) {
    try {
      const normalized = normalizeRelayBaseUrl(savedRelayConfig.baseUrl);
      infraAlerts.connectLiveRelay({
        baseUrl: normalized,
        staffToken: savedRelayConfig.staffToken,
        staffActor: savedRelayConfig.staffActor,
        rememberToken: savedRelayConfig.rememberToken,
      });
    } catch {
      clearSavedRelayConfig();
    }
  }
  syncRelayUI();

  return {
    state,
    sceneCtx,
    pier,
    terrain,
    water,
    coastalStructures,
    townBuildings,
    landmarks,
    roadsAndCanopy,
    env,
    labels,
    inspector,
    measure,
    search,
    floodEngine,
    marineOps,
    impactScorecard,
    solarAnalysis,
    viewshed,
    routing,
    townXray,
    pierInfra,
    infraAlerts,
    roiExport,
    boardMode,
    applyTideNAVD88,
    setDatum,
    applyMode,
    applyFloodMode,
    applyRainfall,
    applyScenarios,
    refreshMarineOpsUI: renderMarineOpsUI,
    registerRaycastTarget,
  };
}
