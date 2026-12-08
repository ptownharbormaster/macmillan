import "./styles/main.css";
import { NAVD88_IN_MLW } from "./core/coords";
import { initScene } from "./core/scene";
import { createPierTextures } from "./core/textures";
import type { PierData } from "./core/types";
import { createEnvironment } from "./env/environment";
import { buildMacMillanPier } from "./pier/buildMacMillanPier";
import { createFloodEngine } from "./sim/floodEngine";
import { createInfraAlertsController } from "./sim/infraAlerts";
import { createMarineOps, type MarineOpsController } from "./sim/marineOps";
import { createEmergencyRoutingEngine } from "./sim/routing";
import { createPierInfraController } from "./sim/pierInfra";
import { createSolarAnalysis } from "./sim/solarAnalysis";
import { createTownXrayController } from "./sim/townXray";
import {
  createViewshedAndMassing,
  type ViewshedAndMassingController,
} from "./sim/viewshed";
import { buildTownBuildings } from "./town/buildings";
import { buildCoastalStructures } from "./town/coastalStructures";
import { buildLandmarks } from "./town/landmarks";
import { buildRoadsAndCanopy } from "./town/roadsAndCanopy";
import { initTownTerrain, type LoadedTileInfo } from "./town/terrain";
import { createWaterSurface, type WaterSurfaceController } from "./town/waterShader";
import { createAlertsHud } from "./ui/alertsHud";
import { wireUIAndInteractions, type AppController } from "./ui/controls";
import { preDetectBoardConfig } from "./ui/boardMode";
import { createImpactScorecard } from "./ui/impactScorecard";
import { createInspector } from "./ui/inspector";
import { createLabelManager } from "./ui/labels";
import { createMeasureTool } from "./ui/measure";
import { createRoiExporter } from "./ui/roiExport";
import { createSearchBar } from "./ui/search";

async function loadPierData(): Promise<PierData> {
  const url = `${import.meta.env.BASE_URL}data/pier/macmillan_pier.json`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load MacMillan Pier fixture (${res.status}) from ${url}`);
  }
  return (await res.json()) as PierData;
}

async function bootstrap(): Promise<AppController> {
  const wrap = document.getElementById("canvas-wrap");
  const labelsLayer = document.getElementById("labels-layer");
  if (!wrap || !labelsLayer) {
    throw new Error("Missing #canvas-wrap or #labels-layer mount points");
  }

  const preBoard = preDetectBoardConfig();
  const pierData = await loadPierData();
  const sceneCtx = initScene(wrap, {
    initialBoardMode: preBoard.initialBoardMode,
    initialPerfPref: preBoard.urlPerfOverride ?? preBoard.perfPreference,
  });
  const textures = createPierTextures();
  const labels = createLabelManager(labelsLayer);
  const pier = buildMacMillanPier(sceneCtx, pierData, textures, labels);
  const inspector = createInspector(pierData, pier);
  let viewshedRef: ViewshedAndMassingController | null = null;
  const measure = createMeasureTool(sceneCtx.scene, {
    onActiveChange(active) {
      if (active) viewshedRef?.setPickMode(null);
    },
  });

  let waterRef: WaterSurfaceController | null = null;
  const earlyLoadedTiles: LoadedTileInfo[] = [];

  // Kick off independent Phase 2 Town GIS builds in parallel with terrain
  const townBuildingsPromise = buildTownBuildings(sceneCtx);
  const landmarksPromise = buildLandmarks(sceneCtx, labels);
  const roadsAndCanopyPromise = buildRoadsAndCanopy(sceneCtx, labels);

  const terrain = await initTownTerrain(sceneCtx, {
    parentGroup: pier.shoreRoot,
    isSoftwareRenderer: sceneCtx.isSoftwareRenderer,
    onTileLoaded(info) {
      if (waterRef) {
        waterRef.ingestTerrainTile(info);
      } else {
        earlyLoadedTiles.push(info);
      }
    },
  });

  const [water, coastalStructures, townBuildings, landmarks, roadsAndCanopy] =
    await Promise.all([
      createWaterSurface(sceneCtx, terrain.manifest),
      buildCoastalStructures(sceneCtx, pier.shoreRoot, terrain, inspector, labels),
      townBuildingsPromise,
      landmarksPromise,
      roadsAndCanopyPromise,
    ]);
  waterRef = water;
  for (const info of earlyLoadedTiles) {
    water.ingestTerrainTile(info);
  }
  earlyLoadedTiles.length = 0;
  roadsAndCanopy.conformToTerrain(terrain);

  const impactScorecard = createImpactScorecard();

  let app!: AppController;
  let marineOpsRef: MarineOpsController | null = null;
  const env = createEnvironment(sceneCtx, pier, water, textures, {
    onLiveTideNAVD88(waterLevelNAVD88, labelName) {
      app.applyTideNAVD88(waterLevelNAVD88, labelName);
    },
    onWindChange(windDirDeg, windKt) {
      if (marineOpsRef) {
        marineOpsRef.setEnvWind(windDirDeg, windKt);
        app?.refreshMarineOpsUI();
      }
    },
  });

  const [search, floodEngine, marineOps] = await Promise.all([
    createSearchBar({
      sceneCtx,
      townBuildings,
      landmarks,
      inspector,
      getInspectorCtx: () =>
        app
          ? {
              datum: app.state.datum,
              waterLevelNAVD88: app.state.waterLevelNAVD88,
            }
          : {
              datum: "MLW",
              waterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
            },
    }),
    createFloodEngine({
      sceneCtx,
      terrain,
      water,
      townBuildings,
      roadsAndCanopy,
      labels,
      inspector,
      initialWaterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
      onScorecardUpdate(data) {
        impactScorecard.update(data, app ? app.state.datum : "MLW");
      },
    }),
    createMarineOps({
      sceneCtx,
      water,
      terrain,
      pierData,
      coastalStructures: coastalStructures.structures,
      labels,
      inspector,
      initialWaterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
      initialWindDirDeg: env.state.windDirDeg,
      initialWindKt: env.state.windKt,
    }),
  ]);
  marineOpsRef = marineOps;

  const getAppCtx = () =>
    app
      ? {
          datum: app.state.datum,
          waterLevelNAVD88: app.state.waterLevelNAVD88,
        }
      : {
          datum: "MLW" as const,
          waterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
        };

  const solarAnalysis = createSolarAnalysis({
    env,
    onStopLive() {
      if (env.isLivePinned()) {
        if (app) app.state.livePinned = false;
        env.setLivePinned(false);
      }
    },
  });

  const viewshed = createViewshedAndMassing({
    sceneCtx,
    terrain,
    townBuildings,
    landmarks,
    floodEngine,
    env,
    inspector,
    getCtx: getAppCtx,
    onPickModeChange(mode) {
      if (mode !== null) measure.setActive(false);
    },
  });
  viewshedRef = viewshed;

  const routing = createEmergencyRoutingEngine({
    sceneCtx,
    terrain,
    roadsAndCanopy,
    floodEngine,
    inspector,
    labels,
  });

  terrain.onSurfaceChanged((dirtyBounds) => {
    roadsAndCanopy.conformToTerrain(terrain, dirtyBounds);
    routing.conformToTerrain();
  });

  const townXray = createTownXrayController({
    sceneCtx,
    roadsAndCanopy,
    floodEngine,
    landmarks,
    inspector,
    labels,
  });

  const pierInfra = await createPierInfraController({
    sceneCtx,
    pier,
    floodEngine,
    inspector,
  });

  const infraAlerts = createInfraAlertsController({
    sceneCtx,
    pierInfra,
    inspector,
    getCtx: getAppCtx,
    onRequestXray: () => {
      app?.applyMode("xray");
    },
    initialWaterLevelNAVD88: 9.3 - NAVD88_IN_MLW,
  });

  createAlertsHud({
    alerts: infraAlerts,
    pierInfra,
    onToggleXray: () => {
      app?.applyMode("xray");
    },
  });

  const syncInfraSearch = () => {
    search.setDynamicEntries(
      "pierInfra",
      pierInfra.getAssets().map((asset) => {
        const pos = pierInfra.getAssetWorldPosition(asset.assetId);
        const x = pos ? pos.x : asset.centerTown[0];
        const y = pos ? pos.y : asset.centerTown[1];
        const z = pos ? pos.z : asset.centerTown[2];
        return {
          entry: [
            `infra:${asset.assetId}`,
            asset.name,
            `${asset.system.toUpperCase()} · ${asset.assetType.replace(/_/g, " ")} · ${asset.mount.replace(/_/g, " ")}`,
            x,
            y,
            z,
            "MacMillan Pier",
          ],
          onSelect: () => {
            const cur = pierInfra.getAssetById(asset.assetId);
            if (cur) {
              inspector.open({ inspKey: "pierInfra", customData: cur }, getAppCtx());
            }
          },
        };
      })
    );
  };
  syncInfraSearch();
  pierInfra.onAssetsChanged(syncInfraSearch);

  const roiExport = createRoiExporter({
    sceneCtx,
    pier,
    terrain,
    townBuildings,
    landmarks,
    coastalStructures,
    roadsAndCanopy,
    viewshed,
    townXray,
    pierInfra,
  });

  app = wireUIAndInteractions({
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
  });

  infraAlerts.openAssetFromUrlParam();

  // Expose app context cleanly for modular Phases 1-4C extensions & debugging
  (window as unknown as { __PTOWN_APP__?: AppController }).__PTOWN_APP__ = app;

  let lastFrameMs = performance.now();
  function animate(nowMs: number): void {
    const curMs = nowMs || performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (curMs - lastFrameMs) * 0.001));
    lastFrameMs = curMs;
    const tSec = curMs * 0.001;

    const t0 = performance.now();
    solarAnalysis.update(dt);
    env.updateFrame(dt, tSec);
    const nightBoost = env.getNightBoost();
    landmarks.updateLandmarks(tSec, nightBoost);
    marineOps.updateMarineOps(tSec, nightBoost);
    infraAlerts.update(tSec);
    search.update(tSec);
    sceneCtx.controls.updateCamera(dt);
    terrain.update(sceneCtx.camera.position, sceneCtx.controls.target);
    sceneCtx.renderer.render(sceneCtx.scene, sceneCtx.camera);
    labels.update(
      sceneCtx.camera,
      app.state.showLabels,
      (id) => sceneCtx.layers.isVisible(id)
    );
    const frameCost = performance.now() - t0;
    const interacting = sceneCtx.controls.isInteracting();
    if (sceneCtx.isSoftwareRenderer && frameCost > 35) {
      const delayMs = Math.min(220, Math.round(frameCost * 0.25) + 45);
      setTimeout(() => requestAnimationFrame(animate), delayMs);
    } else if (!interacting && frameCost > 90) {
      setTimeout(() => requestAnimationFrame(animate), 16);
    } else {
      requestAnimationFrame(animate);
    }
  }

  requestAnimationFrame(animate);
  return app;
}

bootstrap().catch((err) => {
  console.error("MacMillan Pier Digital Twin failed to initialize:", err);
  const readout = document.getElementById("hover-readout");
  if (readout) {
    readout.textContent = `Load error: ${err instanceof Error ? err.message : String(err)}`;
  }
});
