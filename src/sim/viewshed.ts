import * as THREE from "three";
import {
  convertElevation,
  formatElev,
  pierLocalToTown,
  townToStatePlane,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData, Datum } from "../core/types";
import {
  computeSolarPosition,
  type EnvironmentController,
} from "../env/environment";
import type { TownBuildingsController } from "../town/buildings";
import type { LandmarksController } from "../town/landmarks";
import type { TownTerrainController } from "../town/terrain";
import type { InspectorController } from "../ui/inspector";
import type { FloodSimulationEngine, PointExposureSample } from "./floodEngine";

export type ViewshedPresetId =
  | "pilgrim_from_pier"
  | "high_pole_panorama"
  | "commercial_harbor";

export type MassingId =
  | "workforce_housing"
  | "ryder_pavilion"
  | "bradford_infill"
  | "custom_massing";

export interface ProposedMassingConfig {
  id: MassingId;
  name: string;
  useType: string;
  neighborhood: string;
  x: number;
  z: number;
  widthFt: number;
  depthFt: number;
  heightFt: number;
  rotDeg: number;
  colorHex: number;
  active: boolean;
  isCustom: boolean;
}

export interface ViewshedStats {
  vantageLabel: string;
  origin: [number, number, number];
  totalRays: number;
  visibleRays: number;
  occludedRays: number;
  visiblePct: number;
  occludedPct: number;
  maxUnobstructedFt: number;
  targetSightlineClear?: boolean;
  targetOccluderName?: string;
}

export interface ViewshedAndMassingController {
  viewshedGroup: THREE.Group;
  massingGroup: THREE.Group;
  clickableObjects: THREE.Object3D[];
  isPickMode: () => "viewshed" | "massing" | null;
  setPickMode: (mode: "viewshed" | "massing" | null) => void;
  handleScenePick: (worldPoint: THREE.Vector3) => boolean;
  runViewshedPreset: (id: ViewshedPresetId) => ViewshedStats;
  placeViewshedAt: (
    x: number,
    surfaceY: number,
    z: number,
    label?: string
  ) => ViewshedStats;
  clearViewshed: () => void;
  recomputeViewshed: () => ViewshedStats | null;
  getViewshedStats: () => ViewshedStats | null;
  setMassingActive: (id: MassingId, active: boolean) => void;
  updateCustomMassing: (partial: {
    x?: number;
    z?: number;
    widthFt?: number;
    depthFt?: number;
    heightFt?: number;
    rotDeg?: number;
    active?: boolean;
  }) => void;
  getMassings: () => ProposedMassingConfig[];
  refreshFloodExposure: () => void;
}

const EYE_HEIGHT_FT = 6.0;
const AZIMUTH_RAYS = 72;

export function createViewshedAndMassing(params: {
  sceneCtx: SceneContext;
  terrain: TownTerrainController;
  townBuildings: TownBuildingsController;
  landmarks: LandmarksController;
  floodEngine: FloodSimulationEngine;
  env: EnvironmentController;
  inspector: InspectorController;
  getCtx: () => { datum: Datum; waterLevelNAVD88: number };
  onPickModeChange?: (mode: "viewshed" | "massing" | null) => void;
}): ViewshedAndMassingController {
  const {
    sceneCtx,
    terrain,
    townBuildings,
    landmarks,
    floodEngine,
    env,
    inspector,
    getCtx,
    onPickModeChange,
  } = params;

  const viewshedGroup = new THREE.Group();
  viewshedGroup.name = "viewshed-sightlines";
  viewshedGroup.userData.noExport = true;
  sceneCtx.scene.add(viewshedGroup);

  const massingGroup = new THREE.Group();
  massingGroup.name = "proposed-development-massings";
  sceneCtx.scene.add(massingGroup);

  // Build 3 sample Provincetown planning massings + 1 custom editable block
  const massings: ProposedMassingConfig[] = [
    {
      id: "workforce_housing",
      name: "Shank Painter Rd Workforce Housing (3-Story)",
      useType: "Multifamily Workforce Housing (3-Story)",
      neighborhood: "West End / Shank Painter",
      x: -2420,
      z: 320,
      widthFt: 96,
      depthFt: 52,
      heightFt: 36,
      rotDeg: 34,
      colorHex: 0x38bdf8,
      active: false,
      isCustom: false,
    },
    {
      id: "ryder_pavilion",
      name: "Ryder St Waterfront Visitor Pavilion",
      useType: "Civic / Harborfront Transit Pavilion",
      neighborhood: "Town Center / MacMillan Approach",
      x: -360,
      z: -20,
      widthFt: 68,
      depthFt: 44,
      heightFt: 24,
      rotDeg: 40,
      colorHex: 0xf59e0b,
      active: false,
      isCustom: false,
    },
    {
      id: "bradford_infill",
      name: "Bradford St Mixed-Use Infill",
      useType: "Mixed-Use Residential / Ground Retail",
      neighborhood: "Town Center / Bradford St",
      x: -580,
      z: -680,
      widthFt: 72,
      depthFt: 46,
      heightFt: 32,
      rotDeg: 42,
      colorHex: 0xa78bfa,
      active: false,
      isCustom: false,
    },
    {
      id: "custom_massing",
      name: "Custom Development Massing Block",
      useType: "Proposed Planning Envelope",
      neighborhood: "Interactive Sandbox",
      x: -440,
      z: 50,
      widthFt: 64,
      depthFt: 44,
      heightFt: 28,
      rotDeg: 40,
      colorHex: 0x22d3ee,
      active: false,
      isCustom: true,
    },
  ];

  interface MassingVisual {
    cfg: ProposedMassingConfig;
    root: THREE.Group;
    mesh: THREE.Mesh;
    parapet: THREE.Mesh;
    edges: THREE.LineSegments;
    groundY: number;
  }

  const visuals = new Map<MassingId, MassingVisual>();
  const clickableObjects: THREE.Object3D[] = [];
  let selectedMassingId: MassingId = "custom_massing";

  function buildMassingVisual(cfg: ProposedMassingConfig): MassingVisual {
    const root = new THREE.Group();
    root.name = `proposed-${cfg.id}`;
    root.visible = cfg.active;

    const mat = new THREE.MeshStandardMaterial({
      color: cfg.colorHex,
      emissive: cfg.colorHex,
      emissiveIntensity: 0.14,
      roughness: 0.55,
      metalness: 0.08,
      transparent: true,
      opacity: 0.86,
    });
    sceneCtx.setupCsmMaterial(mat);

    const parapetMat = new THREE.MeshStandardMaterial({
      color: 0x1e293b,
      roughness: 0.72,
      metalness: 0.15,
    });
    sceneCtx.setupCsmMaterial(parapetMat);

    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.name = `massing-body-${cfg.id}`;
    const ud = mesh.userData as ClickableUserData;
    ud.inspKey = "proposedMassing";
    ud.customData = cfg;
    clickableObjects.push(mesh);

    const parapet = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), parapetMat);
    parapet.castShadow = true;
    parapet.receiveShadow = true;
    (parapet.userData as ClickableUserData).inspKey = "proposedMassing";
    (parapet.userData as ClickableUserData).customData = cfg;
    clickableObjects.push(parapet);

    const edgesMat = new THREE.LineBasicMaterial({
      color: 0xf8fafc,
      transparent: true,
      opacity: 0.9,
    });
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
      edgesMat
    );
    edges.userData.noExport = true;

    root.add(mesh, parapet, edges);
    massingGroup.add(root);

    const vis: MassingVisual = {
      cfg,
      root,
      mesh,
      parapet,
      edges,
      groundY: 0,
    };
    syncMassingGeometry(vis);
    return vis;
  }

  function syncMassingGeometry(vis: MassingVisual): void {
    const { cfg, root, mesh, parapet, edges } = vis;
    const groundY = floodEngine.sampleDemElevationNAVD88(cfg.x, cfg.z);
    vis.groundY = groundY;
    root.visible = cfg.active;

    const w = cfg.widthFt;
    const d = cfg.depthFt;
    const h = cfg.heightFt;
    const rotRad = (cfg.rotDeg * Math.PI) / 180;

    // Replace geometry cleanly so BVH boundsTree matches exact world dimensions
    const skirtDepth = 3.0;
    const bodyH = Math.max(4, h - 1.5);
    const totalBoxH = bodyH + skirtDepth;
    const bodyGeo = new THREE.BoxGeometry(w, totalBoxH, d);
    bodyGeo.translate(0, groundY - skirtDepth + totalBoxH * 0.5, 0);
    bodyGeo.computeBoundsTree();

    const oldBodyGeo = mesh.geometry;
    mesh.geometry = bodyGeo;
    oldBodyGeo.disposeBoundsTree?.();
    oldBodyGeo.dispose();

    const paraGeo = new THREE.BoxGeometry(w + 1.2, 1.5, d + 1.2);
    paraGeo.translate(0, groundY + h - 0.75, 0);
    paraGeo.computeBoundsTree();

    const oldParaGeo = parapet.geometry;
    parapet.geometry = paraGeo;
    oldParaGeo.disposeBoundsTree?.();
    oldParaGeo.dispose();

    const wireBox = new THREE.BoxGeometry(w, h, d);
    wireBox.translate(0, groundY + h * 0.5, 0);
    const edgesGeo = new THREE.EdgesGeometry(wireBox);
    wireBox.dispose();
    edges.geometry.dispose();
    edges.geometry = edgesGeo;

    root.position.set(cfg.x, 0, cfg.z);
    root.rotation.y = rotRad;
    root.updateMatrixWorld(true);
  }

  for (const m of massings) {
    visuals.set(m.id, buildMassingVisual(m));
  }

  // ---------------------------------------------------------------------------
  // Proposed Massing Flood Exposure & Readout + Inspector Card
  // ---------------------------------------------------------------------------
  const massingReadoutEl = document.getElementById("massing-exposure-readout");
  const customChk = document.getElementById("chk-custom-massing") as HTMLInputElement | null;
  const wSlider = document.getElementById("massing-w") as HTMLInputElement | null;
  const dSlider = document.getElementById("massing-d") as HTMLInputElement | null;
  const hSlider = document.getElementById("massing-h") as HTMLInputElement | null;
  const rotSlider = document.getElementById("massing-rot") as HTMLInputElement | null;
  const wLbl = document.getElementById("massing-w-lbl");
  const dLbl = document.getElementById("massing-d-lbl");
  const hLbl = document.getElementById("massing-h-lbl");
  const rotLbl = document.getElementById("massing-rot-lbl");

  function syncCustomSlidersUI(): void {
    const custom = massings.find((m) => m.isCustom)!;
    if (customChk) customChk.checked = custom.active;
    if (wSlider) wSlider.value = String(custom.widthFt);
    if (dSlider) dSlider.value = String(custom.depthFt);
    if (hSlider) hSlider.value = String(custom.heightFt);
    if (rotSlider) rotSlider.value = String(custom.rotDeg);
    if (wLbl) wLbl.textContent = `${custom.widthFt}'`;
    if (dLbl) dLbl.textContent = `${custom.depthFt}'`;
    if (hLbl) hLbl.textContent = `${custom.heightFt}'`;
    if (rotLbl) rotLbl.textContent = `${custom.rotDeg}°`;
  }

  function formatExposureBadge(exp: PointExposureSample, waterLevelNAVD88: number): {
    color: string;
    label: string;
  } {
    if (exp.flooded) {
      const d = Math.max(exp.liveCoastalDepthFt, exp.livePondDepthFt, exp.mcfrmActiveDepthFt);
      return {
        color: d > 2.0 ? "#ef4444" : "#f59e0b",
        label: `FLOOD EXPOSED (+${d.toFixed(1)}' depth)`,
      };
    }
    if (exp.savedByBarrier) {
      return {
        color: "#34d399",
        label: `BARRIER PROTECTED (Reach +${exp.mitigatedMinReachFt.toFixed(1)}')`,
      };
    }
    const freeboard = exp.groundNavd88Ft - waterLevelNAVD88;
    return {
      color: "#22c55e",
      label: `DRY (+${freeboard.toFixed(1)}' freeboard)`,
    };
  }

  function refreshFloodExposure(): void {
    if (!massingReadoutEl) return;
    const activeList = massings.filter((m) => m.active);
    const focus =
      massings.find((m) => m.id === selectedMassingId && m.active) ??
      activeList[0] ??
      massings.find((m) => m.id === "custom_massing")!;
    const ctx = getCtx();
    const exp = floodEngine.samplePointExposure(focus.x, focus.z);
    const femaTxt = exp.femaZone
      ? `FEMA ${exp.femaZone}${exp.femaBfe !== null ? ` (BFE +${exp.femaBfe.toFixed(1)}')` : ""}`
      : "FEMA Zone X";
    const statusTxt = exp.flooded
      ? `FLOODED (+${Math.max(exp.liveCoastalDepthFt, exp.livePondDepthFt).toFixed(1)}')`
      : exp.savedByBarrier
      ? "BARRIER PROTECTED"
      : `DRY (+${(exp.groundNavd88Ft - ctx.waterLevelNAVD88).toFixed(1)}' fb)`;
    const statusCol = exp.flooded ? "#fca5a5" : exp.savedByBarrier ? "#6ee7b7" : "#4ade80";

    const sol = computeSolarPosition(env.state.isoDate, env.state.hour);
    const shadowTxt =
      sol.altDeg > 2
        ? `Shadow ${(focus.heightFt / Math.tan((sol.altDeg * Math.PI) / 180)).toFixed(0)}'`
        : "Night/Twilight";

    massingReadoutEl.innerHTML =
      `<div><strong>${focus.name}</strong>${activeList.length ? "" : " (Inactive)"}</div>` +
      `<div>Grade <strong>${formatElev(exp.groundNavd88Ft, ctx.datum, 1)}</strong> · ${femaTxt}</div>` +
      `<div>Status <strong style="color:${statusCol}">${statusTxt}</strong> · H ${focus.heightFt}' · ${shadowTxt}</div>`;
  }

  inspector.registerHandler("proposedMassing", (payload, ctx) => {
    const cfg = payload.customData as ProposedMassingConfig | undefined;
    if (!cfg) return null;
    selectedMassingId = cfg.id;
    const exp = floodEngine.samplePointExposure(cfg.x, cfg.z);
    const badge = formatExposureBadge(exp, ctx.waterLevelNAVD88);
    const [spE, spN] = townToStatePlane(cfg.x, cfg.z);
    const gMlw = convertElevation(exp.groundNavd88Ft, "MLW");
    const peakNavd = exp.groundNavd88Ft + cfg.heightFt;
    const femaStr = exp.femaZone
      ? `<strong>Zone ${exp.femaZone}</strong>${exp.femaBfe !== null ? ` (BFE +${exp.femaBfe.toFixed(1)}' NAVD88)` : ""}`
      : "Zone X (Outside 1% SFHA)";
    const sol = computeSolarPosition(env.state.isoDate, env.state.hour);
    const shadowLen =
      sol.altDeg > 2
        ? `${(cfg.heightFt / Math.tan((sol.altDeg * Math.PI) / 180)).toFixed(1)} ft (at Sun +${sol.altDeg.toFixed(1)}°)`
        : "Sun below 2° horizon";

    return {
      title: cfg.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">Flood &amp; Surge Exposure</div><span class="rating-pill" style="background:${badge.color}">${badge.label}</span></div>
        <div class="insp-row"><div class="insp-lbl">FEMA NFHL &amp; Surge Reach</div><div>${femaStr}<br>Surge Reach +${exp.mitigatedMinReachFt.toFixed(1)}' NAVD88${exp.mitigatedMinReachFt > exp.baselineMinReachFt ? ` (Base +${exp.baselineMinReachFt.toFixed(1)}')` : ""} · Rain Pit ${exp.pitMaxFt.toFixed(1)}'</div></div>
        <div class="insp-row"><div class="insp-lbl">Planning Program &amp; Envelope</div><div><strong>${cfg.useType}</strong><br>${cfg.widthFt}' W × ${cfg.depthFt}' D × ${cfg.heightFt}' H (${Math.round(cfg.widthFt * cfg.depthFt).toLocaleString()} sq ft footprint · Rot ${cfg.rotDeg}°)</div></div>
        <div class="insp-row"><div class="insp-lbl">Ground &amp; Peak Elevations</div><div>Ground: <strong>${formatElev(exp.groundNavd88Ft, ctx.datum, 2)}</strong> (${exp.groundNavd88Ft.toFixed(2)}' NAVD88 / ${gMlw.toFixed(2)}' MLW)<br>Roof Peak: <strong>${formatElev(peakNavd, ctx.datum, 1)}</strong> · Solar Shadow: ${shadowLen}</div></div>
        <div class="insp-row"><div class="insp-lbl">Location (${cfg.neighborhood})</div><div>EPSG:2249 E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</div></div>
      `,
    };
  });

  // ---------------------------------------------------------------------------
  // 3D BVH Viewshed / Sightline Ray Fan
  // ---------------------------------------------------------------------------
  const viewshedRaycaster = new THREE.Raycaster();
  viewshedRaycaster.firstHitOnly = true;

  let pickMode: "viewshed" | "massing" | null = null;
  let lastVantage: {
    origin: THREE.Vector3;
    label: string;
    pitchDeg: number;
    maxRangeFt: number;
    targetPoint?: THREE.Vector3;
    presetId?: ViewshedPresetId;
  } | null = null;
  let lastStats: ViewshedStats | null = null;

  const viewshedReadoutEl = document.getElementById("viewshed-readout");
  const pickVsBtn = document.getElementById("btn-viewshed-pick");
  const pickMassBtn = document.getElementById("btn-massing-pick");
  const pickBannerEl = document.getElementById("pick-banner");
  const pickBannerTextEl = document.getElementById("pick-banner-text");
  const pickBannerCancelBtn = document.getElementById("pick-banner-cancel");

  function syncPickButtons(): void {
    pickVsBtn?.classList.toggle("active", pickMode === "viewshed");
    pickMassBtn?.classList.toggle("active", pickMode === "massing");
  }

  function clearViewshedVisuals(): void {
    while (viewshedGroup.children.length > 0) {
      const ch = viewshedGroup.children[0];
      viewshedGroup.remove(ch);
      const anyCh = ch as THREE.Mesh;
      anyCh.geometry?.dispose();
      if (anyCh.material) {
        if (Array.isArray(anyCh.material)) anyCh.material.forEach((m) => m.dispose());
        else anyCh.material.dispose();
      }
    }
  }

  function renderViewshedReadout(stats: ViewshedStats | null): void {
    if (!viewshedReadoutEl) return;
    if (!stats) {
      viewshedReadoutEl.textContent =
        "Place vantage or pick preset for 72-ray BVH sightline analysis.";
      return;
    }
    const maxDistTxt =
      stats.maxUnobstructedFt >= 3950
        ? `${Math.round(stats.maxUnobstructedFt).toLocaleString()}+ ft`
        : `${Math.round(stats.maxUnobstructedFt).toLocaleString()} ft`;
    const targetLine =
      stats.targetSightlineClear !== undefined
        ? `<div style="color:${stats.targetSightlineClear ? "#4ade80" : "#fca5a5"}">Target Sightline: ${stats.targetSightlineClear ? "CLEAR" : `OCCLUDED (${stats.targetOccluderName || "Obstruction"})`}</div>`
        : "";
    viewshedReadoutEl.innerHTML =
      `<div><strong>${stats.vantageLabel}</strong> (${stats.totalRays} BVH rays)</div>` +
      `<div>Visible <strong style="color:#4ade80">${stats.visiblePct.toFixed(1)}%</strong> (${stats.visibleRays}) · Occluded <strong style="color:#fca5a5">${stats.occludedPct.toFixed(1)}%</strong> (${stats.occludedRays})</div>` +
      `<div>Max Sight Dist: <strong>${maxDistTxt}</strong></div>` +
      targetLine;
  }

  function collectViewshedTargets(): THREE.Object3D[] {
    const out: THREE.Object3D[] = [
      ...terrain.getRaycastTargets(),
      ...townBuildings.clickableObjects,
    ];
    for (const lmObj of landmarks.clickableObjects) {
      if (lmObj.visible && lmObj.parent?.visible !== false) {
        out.push(lmObj);
      }
    }
    for (const vis of visuals.values()) {
      if (vis.cfg.active) {
        vis.root.updateMatrixWorld(true);
        out.push(vis.mesh, vis.parapet);
      }
    }
    return out;
  }

  function castViewshed(): ViewshedStats | null {
    if (!lastVantage) return null;
    clearViewshedVisuals();

    const { origin, label, pitchDeg, maxRangeFt, targetPoint } = lastVantage;
    const targets = collectViewshedTargets();
    const pitchRad = (pitchDeg * Math.PI) / 180;
    const cosP = Math.cos(pitchRad);
    const sinP = Math.sin(pitchRad);

    const greenVerts: number[] = [];
    const redVerts: number[] = [];
    const hitPoints: THREE.Vector3[] = [];

    let visibleRays = 0;
    let occludedRays = 0;
    let maxUnobstructedFt = 0;

    const dir = new THREE.Vector3();
    viewshedRaycaster.near = 2.0;

    for (let i = 0; i < AZIMUTH_RAYS; i++) {
      const az = (i / AZIMUTH_RAYS) * Math.PI * 2;
      dir.set(Math.sin(az) * cosP, sinP, -Math.cos(az) * cosP).normalize();

      viewshedRaycaster.far = maxRangeFt;
      viewshedRaycaster.set(origin, dir);
      const hits = viewshedRaycaster.intersectObjects(targets, false);

      if (hits.length > 0 && hits[0].distance < maxRangeFt) {
        occludedRays++;
        const hp = hits[0].point;
        const d = hits[0].distance;
        if (d > maxUnobstructedFt) maxUnobstructedFt = d;

        greenVerts.push(origin.x, origin.y, origin.z, hp.x, hp.y, hp.z);
        const endX = origin.x + dir.x * maxRangeFt;
        const endY = origin.y + dir.y * maxRangeFt;
        const endZ = origin.z + dir.z * maxRangeFt;
        redVerts.push(hp.x, hp.y, hp.z, endX, endY, endZ);
        hitPoints.push(hp.clone());
      } else {
        visibleRays++;
        maxUnobstructedFt = maxRangeFt;
        const endX = origin.x + dir.x * maxRangeFt;
        const endY = origin.y + dir.y * maxRangeFt;
        const endZ = origin.z + dir.z * maxRangeFt;
        greenVerts.push(origin.x, origin.y, origin.z, endX, endY, endZ);
      }
    }

    let targetSightlineClear: boolean | undefined;
    let targetOccluderName: string | undefined;

    if (targetPoint) {
      const toTarget = targetPoint.clone().sub(origin);
      const tDist = toTarget.length();
      if (tDist > 5) {
        dir.copy(toTarget).divideScalar(tDist);
        viewshedRaycaster.far = Math.max(5, tDist - 28);
        viewshedRaycaster.set(origin, dir);
        const tHits = viewshedRaycaster.intersectObjects(targets, false);
        if (tHits.length > 0) {
          targetSightlineClear = false;
          const hp = tHits[0].point;
          const ud = tHits[0].object.userData as ClickableUserData | undefined;
          targetOccluderName =
            ud?.inspKey === "proposedMassing"
              ? (ud.customData as ProposedMassingConfig)?.name || "Proposed Massing"
              : ud?.inspKey === "townBuilding"
              ? "Town Building"
              : ud?.inspKey === "townLandmark"
              ? "Landmark"
              : "Terrain";
          greenVerts.push(origin.x, origin.y, origin.z, hp.x, hp.y, hp.z);
          redVerts.push(
            hp.x,
            hp.y,
            hp.z,
            targetPoint.x,
            targetPoint.y,
            targetPoint.z
          );
          hitPoints.push(hp.clone());
        } else {
          targetSightlineClear = true;
          greenVerts.push(
            origin.x,
            origin.y,
            origin.z,
            targetPoint.x,
            targetPoint.y,
            targetPoint.z
          );
        }
      }
    }

    // Vantage Pole + Eye Sphere
    const poleGeo = new THREE.CylinderGeometry(0.6, 0.9, EYE_HEIGHT_FT, 8);
    const poleMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.set(origin.x, origin.y - EYE_HEIGHT_FT * 0.5, origin.z);
    viewshedGroup.add(pole);

    const eyeGeo = new THREE.SphereGeometry(3.5, 14, 10);
    const eyeMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8 });
    const eye = new THREE.Mesh(eyeGeo, eyeMat);
    eye.position.copy(origin);
    viewshedGroup.add(eye);

    if (greenVerts.length > 0) {
      const gGeo = new THREE.BufferGeometry();
      gGeo.setAttribute("position", new THREE.Float32BufferAttribute(greenVerts, 3));
      const gMat = new THREE.LineBasicMaterial({
        color: 0x22c55e,
        transparent: true,
        opacity: 0.76,
      });
      viewshedGroup.add(new THREE.LineSegments(gGeo, gMat));
    }

    if (redVerts.length > 0) {
      const rGeo = new THREE.BufferGeometry();
      rGeo.setAttribute("position", new THREE.Float32BufferAttribute(redVerts, 3));
      const rMat = new THREE.LineBasicMaterial({
        color: 0xef4444,
        transparent: true,
        opacity: 0.68,
      });
      viewshedGroup.add(new THREE.LineSegments(rGeo, rMat));
    }

    if (hitPoints.length > 0) {
      const dotGeo = new THREE.SphereGeometry(2.4, 8, 6);
      const dotMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
      const im = new THREE.InstancedMesh(dotGeo, dotMat, hitPoints.length);
      const m4 = new THREE.Matrix4();
      const q = new THREE.Quaternion();
      const s = new THREE.Vector3(1, 1, 1);
      hitPoints.forEach((p, idx) => {
        m4.compose(p, q, s);
        im.setMatrixAt(idx, m4);
      });
      im.instanceMatrix.needsUpdate = true;
      viewshedGroup.add(im);
    }

    const totalRays = AZIMUTH_RAYS;
    const visiblePct = (visibleRays / totalRays) * 100;
    const stats: ViewshedStats = {
      vantageLabel: label,
      origin: [origin.x, origin.y, origin.z],
      totalRays,
      visibleRays,
      occludedRays,
      visiblePct,
      occludedPct: 100 - visiblePct,
      maxUnobstructedFt,
      targetSightlineClear,
      targetOccluderName,
    };
    lastStats = stats;
    renderViewshedReadout(stats);
    return stats;
  }

  function placeViewshedAt(
    x: number,
    surfaceY: number,
    z: number,
    label = "Custom Vantage (+6' Eye)"
  ): ViewshedStats {
    lastVantage = {
      origin: new THREE.Vector3(x, surfaceY + EYE_HEIGHT_FT, z),
      label,
      pitchDeg: 0.5,
      maxRangeFt: 4500,
    };
    return castViewshed()!;
  }

  function runViewshedPreset(id: ViewshedPresetId): ViewshedStats {
    if (id === "pilgrim_from_pier") {
      const [px, py, pz] = pierLocalToTown(0, 16.5, 480);
      lastVantage = {
        origin: new THREE.Vector3(px, py + EYE_HEIGHT_FT, pz),
        label: "Pilgrim Monument Sightline (From Pier)",
        pitchDeg: 1.5,
        maxRangeFt: 4500,
        targetPoint: new THREE.Vector3(-1189.84, 89.95 + 140, -432.21),
        presetId: id,
      };
      sceneCtx.controls.tTarget.set(-380, 38, -120);
      sceneCtx.controls.tRadius = 2100;
      sceneCtx.controls.tTheta = 0.65;
      sceneCtx.controls.tPhi = 1.08;
    } else if (id === "high_pole_panorama") {
      const gx = -1150;
      const gz = -390;
      const gy = floodEngine.sampleDemElevationNAVD88(gx, gz);
      lastVantage = {
        origin: new THREE.Vector3(gx, gy + EYE_HEIGHT_FT, gz),
        label: "High Pole Hill Panorama",
        pitchDeg: -1.4,
        maxRangeFt: 5500,
        presetId: id,
      };
      sceneCtx.controls.tTarget.set(gx + 220, gy + 20, gz + 180);
      sceneCtx.controls.tRadius = 3200;
      sceneCtx.controls.tTheta = 0.42;
      sceneCtx.controls.tPhi = 1.05;
    } else {
      const gx = -712.5;
      const gz = -86.2;
      const gy = floodEngine.sampleDemElevationNAVD88(gx, gz);
      lastVantage = {
        origin: new THREE.Vector3(gx, gy + EYE_HEIGHT_FT, gz),
        label: "Commercial St Harbor Corridor",
        pitchDeg: 0.2,
        maxRangeFt: 4000,
        presetId: id,
      };
      sceneCtx.controls.tTarget.set(gx + 280, 20, gz + 160);
      sceneCtx.controls.tRadius = 2200;
      sceneCtx.controls.tTheta = 0.55;
      sceneCtx.controls.tPhi = 1.06;
    }
    return castViewshed()!;
  }

  function clearViewshed(): void {
    lastVantage = null;
    lastStats = null;
    clearViewshedVisuals();
    renderViewshedReadout(null);
  }

  function recomputeViewshed(): ViewshedStats | null {
    if (!lastVantage) return null;
    return castViewshed();
  }

  function setPickMode(mode: "viewshed" | "massing" | null): void {
    pickMode = mode;
    syncPickButtons();
    if (pickBannerEl && pickBannerTextEl) {
      if (mode === null) {
        pickBannerEl.classList.remove("open");
      } else {
        const isBoard = document.body.classList.contains("board-mode");
        const verb = isBoard ? "Tap" : "Click";
        pickBannerTextEl.textContent =
          mode === "viewshed"
            ? `Viewshed Vantage: ${verb} anywhere in 3D scene…`
            : `Place Custom Massing: ${verb} anywhere in 3D scene…`;
        pickBannerEl.classList.add("open");
      }
    }
    onPickModeChange?.(mode);
  }

  function handleScenePick(worldPoint: THREE.Vector3): boolean {
    if (pickMode === "viewshed") {
      placeViewshedAt(worldPoint.x, worldPoint.y, worldPoint.z);
      setPickMode(null);
      return true;
    }
    if (pickMode === "massing") {
      updateCustomMassing({
        x: worldPoint.x,
        z: worldPoint.z,
        active: true,
      });
      setPickMode(null);
      return true;
    }
    return false;
  }

  function setMassingActive(id: MassingId, active: boolean): void {
    const cfg = massings.find((m) => m.id === id);
    if (!cfg) return;
    cfg.active = active;
    if (active) selectedMassingId = id;
    const vis = visuals.get(id);
    if (vis) syncMassingGeometry(vis);
    syncCustomSlidersUI();
    refreshFloodExposure();
    recomputeViewshed();
    inspector.refresh(getCtx());
  }

  function updateCustomMassing(partial: {
    x?: number;
    z?: number;
    widthFt?: number;
    depthFt?: number;
    heightFt?: number;
    rotDeg?: number;
    active?: boolean;
  }): void {
    const cfg = massings.find((m) => m.isCustom)!;
    if (partial.x !== undefined) cfg.x = partial.x;
    if (partial.z !== undefined) cfg.z = partial.z;
    if (partial.widthFt !== undefined) cfg.widthFt = partial.widthFt;
    if (partial.depthFt !== undefined) cfg.depthFt = partial.depthFt;
    if (partial.heightFt !== undefined) cfg.heightFt = partial.heightFt;
    if (partial.rotDeg !== undefined) cfg.rotDeg = partial.rotDeg;
    if (partial.active !== undefined) cfg.active = partial.active;

    selectedMassingId = cfg.id;
    const vis = visuals.get(cfg.id);
    if (vis) syncMassingGeometry(vis);
    syncCustomSlidersUI();
    refreshFloodExposure();
    recomputeViewshed();
    inspector.refresh(getCtx());
  }

  // Wire UI Events
  pickVsBtn?.addEventListener("click", () => {
    setPickMode(pickMode === "viewshed" ? null : "viewshed");
  });

  pickBannerCancelBtn?.addEventListener("click", () => {
    setPickMode(null);
  });

  document.getElementById("btn-viewshed-clear")?.addEventListener("click", () => {
    setPickMode(null);
    clearViewshed();
  });

  document.getElementById("viewshed-presets")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-viewshed]");
    const id = btn?.dataset.viewshed as ViewshedPresetId | undefined;
    if (id) {
      setPickMode(null);
      runViewshedPreset(id);
    }
  });

  document.getElementById("massing-sample-list")?.addEventListener("change", (e) => {
    const inp = e.target as HTMLInputElement;
    const id = inp.dataset.massing as MassingId | undefined;
    if (id) {
      setMassingActive(id, inp.checked);
    }
  });

  customChk?.addEventListener("change", () => {
    setMassingActive("custom_massing", customChk.checked);
  });

  document.getElementById("btn-massing-place-cam")?.addEventListener("click", () => {
    const tgt = sceneCtx.controls.target;
    updateCustomMassing({ x: tgt.x, z: tgt.z, active: true });
  });

  pickMassBtn?.addEventListener("click", () => {
    setPickMode(pickMode === "massing" ? null : "massing");
  });

  wSlider?.addEventListener("input", () => {
    updateCustomMassing({ widthFt: parseFloat(wSlider.value), active: true });
  });
  dSlider?.addEventListener("input", () => {
    updateCustomMassing({ depthFt: parseFloat(dSlider.value), active: true });
  });
  hSlider?.addEventListener("input", () => {
    updateCustomMassing({ heightFt: parseFloat(hSlider.value), active: true });
  });
  rotSlider?.addEventListener("input", () => {
    updateCustomMassing({ rotDeg: parseFloat(rotSlider.value), active: true });
  });

  floodEngine.onFloodChange(() => {
    refreshFloodExposure();
  });

  syncCustomSlidersUI();
  syncPickButtons();
  renderViewshedReadout(null);
  refreshFloodExposure();

  return {
    viewshedGroup,
    massingGroup,
    clickableObjects,
    isPickMode: () => pickMode,
    setPickMode,
    handleScenePick,
    runViewshedPreset,
    placeViewshedAt,
    clearViewshed,
    recomputeViewshed,
    getViewshedStats: () => lastStats,
    setMassingActive,
    updateCustomMassing,
    getMassings: () => massings.map((m) => ({ ...m })),
    refreshFloodExposure,
  };
}
