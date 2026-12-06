import * as THREE from "three";
import {
  convertElevation,
  formatElev,
  lonLatToTownXZ,
  statePlaneToTown,
  townToStatePlane,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData } from "../core/types";
import type { LandmarksController } from "../town/landmarks";
import type { RoadsAndCanopyController } from "../town/roadsAndCanopy";
import type { InspectorController } from "../ui/inspector";
import type { LabelManager } from "../ui/labels";
import type { FloodSimulationEngine } from "./floodEngine";

export type UtilitySystemKind =
  | "vacuum_sewer"
  | "pump_station"
  | "storm_trunk"
  | "harbor_outfall"
  | "porous_pavement"
  | "imported_dpw";

export interface TownUtilityRecord {
  id: string;
  name: string;
  system: UtilitySystemKind;
  systemLabel: string;
  diameterMat: string;
  invertNavd88Ft: number;
  depthBelowGradeFt: number;
  groundNavd88Ft: number;
  source: string;
  x: number;
  z: number;
  extraNotes?: string;
}

export interface TownXrayController {
  group: THREE.Group;
  clickableObjects: THREE.Object3D[];
  setVisible: (visible: boolean) => void;
  importGeoJsonText: (
    text: string,
    fileName?: string
  ) => { count: number; crsDetected: string };
  clearImported: () => void;
  getUtilityCount: () => number;
}

function appendPipeSegmentGeo(
  pos: number[],
  pts: Array<[number, number, number]>,
  radiusFt: number,
  sides = 6
): void {
  if (pts.length < 2) return;
  const ringPts: Array<Array<[number, number, number]>> = [];

  for (let i = 0; i < pts.length; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(pts.length - 1, i + 1)];
    let tx = pNext[0] - pPrev[0];
    let ty = pNext[1] - pPrev[1];
    let tz = pNext[2] - pPrev[2];
    const tLen = Math.hypot(tx, ty, tz);
    if (tLen < 1e-4) {
      tx = 1;
      ty = 0;
      tz = 0;
    } else {
      tx /= tLen;
      ty /= tLen;
      tz /= tLen;
    }

    // Build orthonormal frame (N, B) around tangent T
    let upX = 0;
    let upY = 1;
    let upZ = 0;
    if (Math.abs(ty) > 0.92) {
      upX = 1;
      upY = 0;
      upZ = 0;
    }
    // B = normalize(T x Up)
    let bx = ty * upZ - tz * upY;
    let by = tz * upX - tx * upZ;
    let bz = tx * upY - ty * upX;
    const bLen = Math.max(1e-5, Math.hypot(bx, by, bz));
    bx /= bLen;
    by /= bLen;
    bz /= bLen;

    // N = B x T
    const nx = by * tz - bz * ty;
    const ny = bz * tx - bx * tz;
    const nz = bx * ty - by * tx;

    const ring: Array<[number, number, number]> = [];
    for (let s = 0; s < sides; s++) {
      const ang = (s / sides) * Math.PI * 2;
      const c = Math.cos(ang) * radiusFt;
      const sn = Math.sin(ang) * radiusFt;
      ring.push([
        pts[i][0] + nx * c + bx * sn,
        pts[i][1] + ny * c + by * sn,
        pts[i][2] + nz * c + bz * sn,
      ]);
    }
    ringPts.push(ring);
  }

  for (let i = 0; i < ringPts.length - 1; i++) {
    const r0 = ringPts[i];
    const r1 = ringPts[i + 1];
    for (let s = 0; s < sides; s++) {
      const sNext = (s + 1) % sides;
      const a = r0[s];
      const b = r0[sNext];
      const c = r1[sNext];
      const d = r1[s];
      pos.push(
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2],
        a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]
      );
    }
  }
}

function appendBandGeo(
  pos: number[],
  pts: Array<[number, number, number]>,
  halfW: number,
  thicknessFt: number
): void {
  if (pts.length < 2) return;
  const n = pts.length;
  const lx = new Float64Array(n);
  const lz = new Float64Array(n);
  const rx = new Float64Array(n);
  const rz = new Float64Array(n);
  const yt = new Float64Array(n);
  const yb = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    yt[i] = pts[i][1];
    yb[i] = pts[i][1] - thicknessFt;
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(n - 1, i + 1)];
    const dx = pNext[0] - pPrev[0];
    const dz = pNext[2] - pPrev[2];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    const nx = -dz / len;
    const nz = dx / len;
    lx[i] = pts[i][0] - nx * halfW;
    lz[i] = pts[i][2] - nz * halfW;
    rx[i] = pts[i][0] + nx * halfW;
    rz[i] = pts[i][2] + nz * halfW;
  }

  for (let i = 0; i < n - 1; i++) {
    // Top face
    pos.push(
      lx[i], yt[i], lz[i], rx[i], yt[i], rz[i], rx[i + 1], yt[i + 1], rz[i + 1],
      lx[i], yt[i], lz[i], rx[i + 1], yt[i + 1], rz[i + 1], lx[i + 1], yt[i + 1], lz[i + 1]
    );
    // Side edges
    pos.push(
      lx[i], yb[i], lz[i], lx[i], yt[i], lz[i], lx[i + 1], yt[i + 1], lz[i + 1],
      lx[i], yb[i], lz[i], lx[i + 1], yt[i + 1], lz[i + 1], lx[i + 1], yb[i + 1], lz[i + 1],

      rx[i], yt[i], rz[i], rx[i], yb[i], rz[i], rx[i + 1], yb[i + 1], rz[i + 1],
      rx[i], yt[i], rz[i], rx[i + 1], yb[i + 1], rz[i + 1], rx[i + 1], yt[i + 1], rz[i + 1]
    );
  }
}

export function createTownXrayController(params: {
  sceneCtx: SceneContext;
  roadsAndCanopy: RoadsAndCanopyController;
  floodEngine: FloodSimulationEngine;
  landmarks: LandmarksController;
  inspector: InspectorController;
  labels: LabelManager;
}): TownXrayController {
  const {
    sceneCtx,
    roadsAndCanopy,
    floodEngine,
    landmarks,
    inspector,
    labels,
  } = params;

  const group = new THREE.Group();
  group.name = "town-underground-xray";
  sceneCtx.layers.registerLayer("townXray", group, false);
  sceneCtx.scene.add(group);

  const baselineGroup = new THREE.Group();
  baselineGroup.name = "town-xray-open-schema";
  group.add(baselineGroup);

  const importedGroup = new THREE.Group();
  importedGroup.name = "town-xray-imported-geojson";
  group.add(importedGroup);

  const clickableObjects: THREE.Object3D[] = [];
  let baselineCount = 0;
  let importedCount = 0;

  function registerUtilityMesh(
    mesh: THREE.Mesh,
    rec: TownUtilityRecord,
    targetGroup: THREE.Group
  ): void {
    mesh.geometry.computeBoundsTree();
    mesh.renderOrder = 0;
    const ud = mesh.userData as ClickableUserData;
    ud.inspKey = "townUtility";
    ud.customData = rec;
    targetGroup.add(mesh);
    clickableObjects.push(mesh);
  }

  // Materials
  const sewerMat = new THREE.MeshStandardMaterial({
    color: 0xe879f9,
    emissive: 0xa21caf,
    emissiveIntensity: 0.48,
    roughness: 0.35,
    metalness: 0.25,
  });
  const pumpMat = new THREE.MeshStandardMaterial({
    color: 0xf472b6,
    emissive: 0xbe185d,
    emissiveIntensity: 0.55,
    roughness: 0.3,
    metalness: 0.35,
  });
  const stormMat = new THREE.MeshStandardMaterial({
    color: 0x22d3ee,
    emissive: 0x0e7490,
    emissiveIntensity: 0.45,
    roughness: 0.38,
    metalness: 0.2,
  });
  const outfallMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0369a1,
    emissiveIntensity: 0.55,
    roughness: 0.32,
    metalness: 0.3,
  });
  const porousMat = new THREE.MeshStandardMaterial({
    color: 0x14b8a6,
    emissive: 0x0f766e,
    emissiveIntensity: 0.38,
    transparent: true,
    opacity: 0.78,
    roughness: 0.55,
    side: THREE.DoubleSide,
  });
  const importedMat = new THREE.MeshStandardMaterial({
    color: 0xfacc15,
    emissive: 0xca8a04,
    emissiveIntensity: 0.5,
    roughness: 0.35,
    metalness: 0.2,
  });

  sceneCtx.setupCsmMaterial(sewerMat);
  sceneCtx.setupCsmMaterial(pumpMat);
  sceneCtx.setupCsmMaterial(stormMat);
  sceneCtx.setupCsmMaterial(outfallMat);
  sceneCtx.setupCsmMaterial(porousMat);
  sceneCtx.setupCsmMaterial(importedMat);

  const sampleGround = (x: number, z: number) =>
    floodEngine.sampleDemElevationNAVD88(x, z);

  // ---------------------------------------------------------------------------
  // 1. Vacuum Sewer Spine & Pump Stations (Commercial / Bradford / Shank Painter -> WWTP)
  // ---------------------------------------------------------------------------
  const segs = roadsAndCanopy.segments;
  const commSegs = segs.filter((s) => s.name === "Commercial Street");
  const bradfordSegs = segs.filter((s) => s.name === "Bradford Street");
  const shankSegs = segs.filter((s) => s.name === "Shank Painter Road");
  const ryderSegs = segs.filter(
    (s) => s.name === "Ryder Street" || s.name === "Ryder Street Extension"
  );

  function buildStreetPipeMesh(
    id: string,
    name: string,
    system: UtilitySystemKind,
    systemLabel: string,
    diameterMat: string,
    depthFt: number,
    radiusFt: number,
    roadSubset: typeof segs,
    mat: THREE.Material,
    extraPts?: Array<Array<[number, number, number]>>
  ): void {
    const pos: number[] = [];
    let sumX = 0;
    let sumZ = 0;
    let sumElev = 0;
    let count = 0;

    for (const s of roadSubset) {
      const pts3d: Array<[number, number, number]> = s.pts.map(([x, z, e]) => {
        const g = Number.isFinite(e) ? e : sampleGround(x, z);
        sumX += x;
        sumZ += z;
        sumElev += g;
        count++;
        return [x, g - depthFt, z];
      });
      appendPipeSegmentGeo(pos, pts3d, radiusFt, 6);
    }

    if (extraPts) {
      for (const pl of extraPts) {
        appendPipeSegmentGeo(pos, pl, radiusFt, 6);
        for (const p of pl) {
          sumX += p[0];
          sumZ += p[2];
          sumElev += p[1] + depthFt;
          count++;
        }
      }
    }

    if (!pos.length || count === 0) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();

    const avgGround = sumElev / count;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = id;
    registerUtilityMesh(
      mesh,
      {
        id,
        name,
        system,
        systemLabel,
        diameterMat,
        invertNavd88Ft: avgGround - depthFt,
        depthBelowGradeFt: depthFt,
        groundNavd88Ft: avgGround,
        source: "Open Schema / Provincetown Municipal Baseline",
        x: sumX / count,
        z: sumZ / count,
      },
      baselineGroup
    );
    baselineCount++;
  }

  // Tie-in connector from Shank Painter Rd north end [-3238, -1341] to Route 6 WWTP [-4484.7, -728.7]
  const wwtpLm = landmarks.getById("wastewater_plant");
  const wwtpX = wwtpLm ? wwtpLm.townXYZ[0] : -4484.73;
  const wwtpZ = wwtpLm ? wwtpLm.townXYZ[2] : -728.71;
  const wwtpConnectorPts: Array<[number, number, number]> = [
    [-3193.8, sampleGround(-3193.8, -1285.8) - 7.0, -1285.8],
    [-3650.0, sampleGround(-3650.0, -1080.0) - 7.0, -1080.0],
    [-4080.0, sampleGround(-4080.0, -900.0) - 7.0, -900.0],
    [wwtpX, sampleGround(wwtpX, wwtpZ) - 7.0, wwtpZ],
  ];

  buildStreetPipeMesh(
    "xray-sewer-commercial",
    "Commercial St Vacuum Sewer Spine",
    "vacuum_sewer",
    "Vacuum Sewer Spine",
    '10"–12" HDPE SDR-11 Vacuum Main',
    6.2,
    2.4,
    commSegs,
    sewerMat
  );

  buildStreetPipeMesh(
    "xray-sewer-bradford-shank",
    "Bradford / Shank Painter Sewer Force Main → Route 6 WWTP",
    "vacuum_sewer",
    "Vacuum Sewer Spine",
    '12"–14" HDPE Force Main (to WWTP)',
    6.8,
    2.7,
    [...bradfordSegs, ...shankSegs],
    sewerMat,
    [wwtpConnectorPts]
  );

  // 6 Municipal Vacuum Pump Stations & Chambers
  const pumpStations: Array<{
    id: string;
    name: string;
    x: number;
    z: number;
    specs: string;
  }> = [
    {
      id: "ps_central",
      name: "Central Vacuum Station (Ryder St / Lopes Sq)",
      x: -545,
      z: -45,
      specs: "Duplex Vacuum Skid · 2× 50 HP Pumps · Standby Gen",
    },
    {
      id: "ps_pier",
      name: "MacMillan Pier Headworks Pump Vault",
      x: -260,
      z: 215,
      specs: "Marine Grinder Lift Vault · 6\" Force Main",
    },
    {
      id: "ps_west_end",
      name: "West End Vacuum Lift Station",
      x: -2320,
      z: 2980,
      specs: "Submersible Vacuum Collection Chamber",
    },
    {
      id: "ps_shank",
      name: "Shank Painter Rd Booster Chamber",
      x: -2720,
      z: 590,
      specs: "12\" Force Main Booster Vault (Near Fire HQ)",
    },
    {
      id: "ps_east_end",
      name: "East End Commercial St Vacuum Station",
      x: 3650,
      z: -3270,
      specs: "East End Low-Pressure Collection Vault",
    },
    {
      id: "ps_wwtp_inlet",
      name: "Route 6 WWTP Headworks Tie-In",
      x: wwtpX,
      z: wwtpZ,
      specs: "Municipal Sequencing Batch Reactor Headworks",
    },
  ];

  const pumpGeo = new THREE.CylinderGeometry(11, 11, 8, 16);
  for (const ps of pumpStations) {
    const gElev = sampleGround(ps.x, ps.z);
    const inv = gElev - 7.5;
    const mesh = new THREE.Mesh(pumpGeo, pumpMat);
    mesh.position.set(ps.x, inv + 3.5, ps.z);
    mesh.name = `xray-${ps.id}`;
    registerUtilityMesh(
      mesh,
      {
        id: ps.id,
        name: ps.name,
        system: "pump_station",
        systemLabel: "Vacuum Sewer Pump Station",
        diameterMat: ps.specs,
        invertNavd88Ft: inv,
        depthBelowGradeFt: 7.5,
        groundNavd88Ft: gElev,
        source: "Open Schema / Provincetown Municipal Baseline",
        x: ps.x,
        z: ps.z,
      },
      baselineGroup
    );
    labels.addLabelWorld(
      ps.name.split("(")[0].trim(),
      ps.x,
      gElev + 8,
      ps.z,
      "town-landmark",
      "townXray",
      { minDistFt: 140, maxDistFt: 6500 }
    );
    baselineCount++;
  }

  // ---------------------------------------------------------------------------
  // 2. Bradford St Drainage Trunk & 25 Harbor Stormwater Outfalls
  // ---------------------------------------------------------------------------
  buildStreetPipeMesh(
    "xray-storm-bradford-trunk",
    "Bradford St & Ryder St Stormwater Drainage Trunk",
    "storm_trunk",
    "Stormwater Drainage Trunk",
    '24"–36" Reinforced Concrete Pipe (RCP)',
    5.0,
    2.6,
    [...bradfordSegs, ...ryderSegs],
    stormMat
  );

  // Build 25 Harbor Stormwater Outfalls along Commercial St / Ryder St / MacMillan Lot
  const commSamples: Array<{ x: number; z: number; elev: number; nx: number; nz: number }> = [];
  for (const s of commSegs) {
    const p0 = s.pts[0];
    const p1 = s.pts[s.pts.length - 1];
    const mid = s.pts[Math.floor(s.pts.length * 0.5)];
    const dx = p1[0] - p0[0];
    const dz = p1[1] - p0[1];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    // Two candidate normals; pick the one pointing seaward (+X, +Z into Provincetown Harbor)
    let nx = -dz / len;
    let nz = dx / len;
    if (nx * 0.65 + nz * 0.76 < 0) {
      nx = -nx;
      nz = -nz;
    }
    commSamples.push({ x: mid[0], z: mid[1], elev: mid[2], nx, nz });
  }
  commSamples.sort((a, b) => a.x - b.x);

  const targetOutfallX = [
    -2850, -2540, -2260, -1950, -1720, -1470, -1210, -1010, -830, -680,
    -540, -405, -280, -160, 40, 290, 620, 960, 1450, 1880,
    2380, 3180, 3720, 4780, 5350,
  ];

  const outfallHeadGeo = new THREE.CylinderGeometry(4.2, 4.8, 5.5, 10);
  const usedIdx = new Set<number>();

  targetOutfallX.forEach((tx, idx) => {
    let bestI = 0;
    let bestD = Infinity;
    for (let i = 0; i < commSamples.length; i++) {
      if (usedIdx.has(i)) continue;
      const d = Math.abs(commSamples[i].x - tx);
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    usedIdx.add(bestI);
    const st = commSamples[bestI];
    if (!st) return;

    // March seaward until foreshore/bulkhead toe (elev <= 2.5 ft NAVD88)
    let hx = st.x + st.nx * 160;
    let hz = st.z + st.nz * 160;
    let hElev = sampleGround(hx, hz);
    for (let dist = 40; dist <= 460; dist += 25) {
      const cx = st.x + st.nx * dist;
      const cz = st.z + st.nz * dist;
      const ce = sampleGround(cx, cz);
      hx = cx;
      hz = cz;
      hElev = ce;
      if (ce <= 2.4) break;
    }

    const streetInv = st.elev - 4.6;
    const outInv = Math.min(streetInv - 0.6, Math.max(-2.5, hElev - 1.2));
    const pipePos: number[] = [];
    appendPipeSegmentGeo(
      pipePos,
      [
        [st.x, streetInv, st.z],
        [0.5 * (st.x + hx), 0.5 * (streetInv + outInv), 0.5 * (st.z + hz)],
        [hx, outInv, hz],
      ],
      1.9,
      6
    );
    const pipeGeo = new THREE.BufferGeometry();
    pipeGeo.setAttribute("position", new THREE.Float32BufferAttribute(pipePos, 3));
    pipeGeo.computeVertexNormals();
    pipeGeo.computeBoundingSphere();

    const ofId = `OF-${String(idx + 1).padStart(2, "0")}`;
    const ofRec: TownUtilityRecord = {
      id: `xray-outfall-${idx + 1}`,
      name: `Harbor Stormwater Outfall ${ofId}`,
      system: "harbor_outfall",
      systemLabel: "Harbor Stormwater Outfall",
      diameterMat: '18"–24" HDPE w/ Tideflex Check Valve',
      invertNavd88Ft: outInv,
      depthBelowGradeFt: Math.max(1.2, hElev - outInv),
      groundNavd88Ft: hElev,
      source: "Open Schema / Provincetown Municipal Baseline",
      x: hx,
      z: hz,
      extraNotes: `Drains Commercial St / Bradford sub-catchment to Provincetown Harbor (${Math.round(Math.hypot(hx - st.x, hz - st.z))} ft lateral).`,
    };

    const pMesh = new THREE.Mesh(pipeGeo, stormMat);
    pMesh.name = `xray-outfall-pipe-${idx + 1}`;
    registerUtilityMesh(pMesh, ofRec, baselineGroup);

    const hMesh = new THREE.Mesh(outfallHeadGeo, outfallMat);
    hMesh.position.set(hx, outInv + 1.5, hz);
    hMesh.name = `xray-outfall-head-${idx + 1}`;
    registerUtilityMesh(hMesh, ofRec, baselineGroup);
    baselineCount++;
  });

  // ---------------------------------------------------------------------------
  // 3. Porous Pavement Coastal Resilience Corridors (Ryder / Commercial / Bradford)
  // ---------------------------------------------------------------------------
  const porousSegs = segs.filter(
    (s) =>
      s.name === "Ryder Street" ||
      s.name === "Ryder Street Extension" ||
      ((s.name === "Commercial Street" || s.name === "Bradford Street") &&
        s.minElevFt <= 10.2)
  );
  {
    const pPos: number[] = [];
    for (const s of porousSegs) {
      const pts3: Array<[number, number, number]> = s.pts.map(([x, z, e]) => [
        x,
        (Number.isFinite(e) ? e : sampleGround(x, z)) - 1.6,
        z,
      ]);
      appendBandGeo(pPos, pts3, Math.max(7.5, s.widthFt * 0.48), 1.4);
    }
    if (pPos.length > 0) {
      const pGeo = new THREE.BufferGeometry();
      pGeo.setAttribute("position", new THREE.Float32BufferAttribute(pPos, 3));
      pGeo.computeVertexNormals();
      pGeo.computeBoundingSphere();
      const pMesh = new THREE.Mesh(pGeo, porousMat);
      pMesh.name = "xray-porous-pavement-corridors";
      registerUtilityMesh(
        pMesh,
        {
          id: "porous_corridors",
          name: "Porous Pavement Coastal Resilience Sub-Base",
          system: "porous_pavement",
          systemLabel: "Porous Pavement Infiltration Corridor",
          diameterMat: 'Permeable Asphalt / 24" Open-Graded Crushed Stone Reservoir',
          invertNavd88Ft: 5.8,
          depthBelowGradeFt: 2.2,
          groundNavd88Ft: 8.0,
          source: "Open Schema / Provincetown Coastal Resilience Plan",
          x: -620,
          z: -140,
          extraNotes: `Covers ${porousSegs.length} low-lying segments along Ryder St, Commercial St & Bradford St.`,
        },
        baselineGroup
      );
      baselineCount++;
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Client-Side Custom Utilities GeoJSON Loader (EPSG:4326 or EPSG:2249)
  // ---------------------------------------------------------------------------
  function clearImported(): void {
    while (importedGroup.children.length > 0) {
      const ch = importedGroup.children[0];
      importedGroup.remove(ch);
      const m = ch as THREE.Mesh;
      m.geometry?.disposeBoundsTree?.();
      m.geometry?.dispose();
      const idx = clickableObjects.indexOf(ch);
      if (idx !== -1) clickableObjects.splice(idx, 1);
    }
    importedCount = 0;
  }

  function detectAndConvertCoord(
    c: number[],
    forceCrs?: string
  ): { x: number; z: number; crs: string } {
    const xRaw = Number(c[0]);
    const yRaw = Number(c[1]);
    if (
      forceCrs === "4326" ||
      (Math.abs(xRaw) <= 180 && Math.abs(yRaw) <= 90 && xRaw < 0 && yRaw > 0)
    ) {
      const [tx, tz] = lonLatToTownXZ(xRaw, yRaw);
      return { x: tx, z: tz, crs: "EPSG:4326 (WGS84)" };
    }
    if (forceCrs === "2249" || (xRaw > 500000 && yRaw > 1500000)) {
      const [tx, tz] = statePlaneToTown(xRaw, yRaw);
      return { x: tx, z: tz, crs: "EPSG:2249 (MA State Plane)" };
    }
    return { x: xRaw, z: yRaw, crs: "Town Local Frame" };
  }

  function importGeoJsonText(
    text: string,
    fileName = "custom_utilities.geojson"
  ): { count: number; crsDetected: string } {
    const parsed = JSON.parse(text) as {
      type?: string;
      crs?: { properties?: { name?: string } };
      features?: Array<{
        type?: string;
        properties?: Record<string, unknown>;
        geometry?: { type?: string; coordinates?: unknown } | null;
      }>;
      geometry?: { type?: string; coordinates?: unknown };
      properties?: Record<string, unknown>;
      coordinates?: unknown;
    };

    const crsName = String(parsed.crs?.properties?.name || "");
    const forceCrs = crsName.includes("2249")
      ? "2249"
      : crsName.includes("4326") || crsName.includes("CRS84")
      ? "4326"
      : undefined;

    const features =
      parsed.type === "FeatureCollection" && Array.isArray(parsed.features)
        ? parsed.features
        : parsed.type === "Feature"
        ? [{ properties: parsed.properties || {}, geometry: parsed.geometry || null }]
        : parsed.type && parsed.coordinates
        ? [{ properties: {}, geometry: { type: parsed.type, coordinates: parsed.coordinates } }]
        : [];

    clearImported();
    let count = 0;
    let detected = "EPSG:4326";

    const addFeaturePoint = (
      coord: number[],
      props: Record<string, unknown>,
      idx: number
    ) => {
      const conv = detectAndConvertCoord(coord, forceCrs);
      detected = conv.crs;
      const g = sampleGround(conv.x, conv.z);
      const depth = Number(props.depth_ft ?? props.depth ?? 5.0) || 5.0;
      const inv = Number.isFinite(Number(props.invert_ft))
        ? Number(props.invert_ft)
        : g - depth;

      const geo = new THREE.CylinderGeometry(6.5, 6.5, 5.0, 12);
      const mesh = new THREE.Mesh(geo, importedMat);
      mesh.position.set(conv.x, inv + 2.0, conv.z);
      mesh.name = `dpw-pt-${idx}`;
      registerUtilityMesh(
        mesh,
        {
          id: `dpw_pt_${idx}`,
          name: String(props.name || props.id || props.asset_id || `DPW Node #${idx + 1}`),
          system: "imported_dpw",
          systemLabel: String(props.system || props.type || "Imported DPW Utility Node"),
          diameterMat: String(props.diameter || props.material || "Custom DPW Asset"),
          invertNavd88Ft: inv,
          depthBelowGradeFt: g - inv,
          groundNavd88Ft: g,
          source: `Town DPW Import (${fileName})`,
          x: conv.x,
          z: conv.z,
          extraNotes: Object.entries(props)
            .slice(0, 6)
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join(" · "),
        },
        importedGroup
      );
      count++;
    };

    const addFeatureLine = (
      coordsList: number[][],
      props: Record<string, unknown>,
      idx: number
    ) => {
      if (coordsList.length < 2) return;
      const depth = Number(props.depth_ft ?? props.depth ?? 5.2) || 5.2;
      const pts3: Array<[number, number, number]> = [];
      let sumX = 0;
      let sumZ = 0;
      let sumG = 0;
      for (const c of coordsList) {
        const conv = detectAndConvertCoord(c, forceCrs);
        detected = conv.crs;
        const g = sampleGround(conv.x, conv.z);
        const inv = Number.isFinite(Number(props.invert_ft))
          ? Number(props.invert_ft)
          : g - depth;
        pts3.push([conv.x, inv, conv.z]);
        sumX += conv.x;
        sumZ += conv.z;
        sumG += g;
      }
      const pos: number[] = [];
      appendPipeSegmentGeo(pos, pts3, 2.5, 6);
      if (!pos.length) return;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      geo.computeVertexNormals();
      geo.computeBoundingSphere();

      const avgG = sumG / pts3.length;
      const avgInv = pts3.reduce((acc, p) => acc + p[1], 0) / pts3.length;
      const mesh = new THREE.Mesh(geo, importedMat);
      mesh.name = `dpw-line-${idx}`;
      registerUtilityMesh(
        mesh,
        {
          id: `dpw_line_${idx}`,
          name: String(props.name || props.street || props.id || `DPW Line #${idx + 1}`),
          system: "imported_dpw",
          systemLabel: String(props.system || props.utility || "Imported DPW Utility Main"),
          diameterMat: String(
            props.diameter || props.material || '12" Municipal Utility Line'
          ),
          invertNavd88Ft: avgInv,
          depthBelowGradeFt: avgG - avgInv,
          groundNavd88Ft: avgG,
          source: `Town DPW Import (${fileName})`,
          x: sumX / pts3.length,
          z: sumZ / pts3.length,
          extraNotes: Object.entries(props)
            .slice(0, 6)
            .map(([k, v]) => `${k}: ${String(v)}`)
            .join(" · "),
        },
        importedGroup
      );
      count++;
    };

    features.forEach((f, idx) => {
      if (!f.geometry || !f.geometry.type) return;
      const props = f.properties || {};
      const gType = f.geometry.type;
      const coords = f.geometry.coordinates;
      if (gType === "Point" && Array.isArray(coords)) {
        addFeaturePoint(coords as number[], props, idx);
      } else if (gType === "MultiPoint" && Array.isArray(coords)) {
        (coords as number[][]).forEach((pt, sub) => addFeaturePoint(pt, props, idx * 100 + sub));
      } else if (gType === "LineString" && Array.isArray(coords)) {
        addFeatureLine(coords as number[][], props, idx);
      } else if (gType === "MultiLineString" && Array.isArray(coords)) {
        (coords as number[][][]).forEach((ls, sub) =>
          addFeatureLine(ls, props, idx * 100 + sub)
        );
      } else if (gType === "Polygon" && Array.isArray(coords) && Array.isArray(coords[0])) {
        addFeatureLine(coords[0] as number[][], props, idx);
      } else if (gType === "MultiPolygon" && Array.isArray(coords)) {
        (coords as number[][][][]).forEach((poly, sub) => {
          if (poly[0]) addFeatureLine(poly[0], props, idx * 100 + sub);
        });
      }
    });

    importedCount = count;
    const statusEl = document.getElementById("xray-import-status");
    if (statusEl) {
      statusEl.textContent =
        count > 0
          ? `Imported ${count} feature${count === 1 ? "" : "s"} (${detected})`
          : "No valid Point/Line/Polygon features found";
    }
    return { count, crsDetected: detected };
  }

  // ---------------------------------------------------------------------------
  // 5. Inspector Card (`townUtility`)
  // ---------------------------------------------------------------------------
  inspector.registerHandler("townUtility", (payload, ctx) => {
    const u = payload.customData as TownUtilityRecord | undefined;
    if (!u) return null;
    const [spE, spN] = townToStatePlane(u.x, u.z);
    const invMlw = convertElevation(u.invertNavd88Ft, "MLW");
    const surcharged = ctx.waterLevelNAVD88 > u.invertNavd88Ft;
    const diff = ctx.waterLevelNAVD88 - u.invertNavd88Ft;

    const statusBadge =
      u.system === "vacuum_sewer" || u.system === "pump_station"
        ? {
            color: surcharged ? "#f59e0b" : "#22c55e",
            text: surcharged
              ? `SEALED VACUUM (${diff.toFixed(1)}' GW/TIDE HEAD)`
              : "VACUUM OPERATIONAL",
          }
        : surcharged
        ? {
            color: "#ef4444",
            text: `TIDE-LOCKED / SUBMERGED (+${diff.toFixed(1)}' above invert)`,
          }
        : {
            color: "#22c55e",
            text: `FREE DISCHARGE (${Math.abs(diff).toFixed(1)}' clearance)`,
          };

    return {
      title: u.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">Hydraulic / Tide-Lock Status</div><span class="rating-pill" style="background:${statusBadge.color}">${statusBadge.text}</span></div>
        <div class="insp-row"><div class="insp-lbl">Municipal System</div><div><strong>${u.systemLabel}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Diameter &amp; Material</div><div>${u.diameterMat}</div></div>
        <div class="insp-row"><div class="insp-lbl">Invert &amp; Ground Elevation</div><div>Invert: <strong>${formatElev(u.invertNavd88Ft, ctx.datum, 2)}</strong> (${u.invertNavd88Ft.toFixed(2)}' NAVD88 / ${invMlw.toFixed(2)}' MLW)<br>Depth Below Grade: <strong>${u.depthBelowGradeFt.toFixed(1)} ft</strong> (Ground ${formatElev(u.groundNavd88Ft, ctx.datum, 1)})</div></div>
        ${u.extraNotes ? `<div class="insp-row"><div class="insp-lbl">Engineering Notes</div><div>${u.extraNotes}</div></div>` : ""}
        <div class="insp-row"><div class="insp-lbl">Data Source &amp; Coordinates</div><div>${u.source}<br><span style="color:var(--muted)">EPSG:2249 E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</span></div></div>
      `,
    };
  });

  function setVisible(visible: boolean): void {
    sceneCtx.layers.setVisible("townXray", visible);
    const layerChk = document.querySelector<HTMLInputElement>(
      '#layer-list input[data-layer="townXray"]'
    );
    const panelChk = document.getElementById("chk-town-xray") as HTMLInputElement | null;
    if (layerChk) layerChk.checked = visible;
    if (panelChk) panelChk.checked = visible;
  }

  // Wire UI Events
  document.getElementById("chk-town-xray")?.addEventListener("change", (e) => {
    setVisible((e.target as HTMLInputElement).checked);
  });

  return {
    group,
    clickableObjects,
    setVisible,
    importGeoJsonText,
    clearImported,
    getUtilityCount: () => baselineCount + importedCount,
  };
}
