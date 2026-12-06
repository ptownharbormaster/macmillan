import * as THREE from "three";
import type { SceneContext } from "../core/scene";
import type {
  ClickableUserData,
  FloodManifest,
  FloodScenarioSpec,
  ScenarioId,
} from "../core/types";
import type { LabelManager } from "../ui/labels";

export interface ScenarioReachPair {
  town: Int16Array;
  core: Int16Array;
}

export interface ScenarioVisualStyle {
  colorHex: number;
  emissiveHex: number;
  crestHex: number;
  crestHalfW: number;
  baseHalfW: number;
  labelShort: string;
}

const SCENARIO_STYLES: Record<ScenarioId, ScenarioVisualStyle> = {
  ryder_dune: {
    colorHex: 0x10b981,
    emissiveHex: 0x059669,
    crestHex: 0x6ee7b7,
    crestHalfW: 11,
    baseHalfW: 26,
    labelShort: "PROP: Ryder St Dune (+14.0' NAVD88)",
  },
  west_end_barriers: {
    colorHex: 0x06b6d4,
    emissiveHex: 0x0891b2,
    crestHex: 0x67e8f9,
    crestHalfW: 6,
    baseHalfW: 14,
    labelShort: "PROP: West End Barriers (+13.5' NAVD88)",
  },
  long_point_dike: {
    colorHex: 0xf59e0b,
    emissiveHex: 0xd97706,
    crestHex: 0xfde68a,
    crestHalfW: 11,
    baseHalfW: 26,
    labelShort: "PROP: Long Point Dike (+13.5' NAVD88)",
  },
  east_end_corridor: {
    colorHex: 0x38bdf8,
    emissiveHex: 0x0284c7,
    crestHex: 0xbae6fd,
    crestHalfW: 10,
    baseHalfW: 24,
    labelShort: "PROP: East End / Rt 6 (+14.0' NAVD88)",
  },
};

export interface AdaptationScenarioManager {
  group: THREE.Group;
  specs: FloodScenarioSpec[];
  clickableObjects: THREE.Object3D[];
  getSpecById: (id: ScenarioId) => FloodScenarioSpec | undefined;
  getLengthFt: (id: ScenarioId) => number;
  setActiveScenarios: (activeIds: ScenarioId[]) => Promise<ScenarioReachPair>;
  getActiveScenarios: () => ScenarioId[];
  isFothActive: () => boolean;
  setFothActive: (visible: boolean) => void;
}

const IS_LITTLE_ENDIAN =
  new Uint16Array(new Uint8Array([1, 0]).buffer)[0] === 1;

export async function fetchInt16Grid(url: string): Promise<Int16Array> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  if (IS_LITTLE_ENDIAN && buf.byteLength % 2 === 0) {
    return new Int16Array(buf);
  }
  const n = Math.floor(buf.byteLength / 2);
  const out = new Int16Array(n);
  const dv = new DataView(buf);
  for (let i = 0; i < n; i++) {
    out[i] = dv.getInt16(i * 2, true);
  }
  return out;
}

function densifyPolylineXZ(
  pts: Array<[number, number]>,
  maxSegFt: number
): Array<[number, number]> {
  if (pts.length < 2) return pts;
  const out: Array<[number, number]> = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0] = pts[i];
    const [x1, z1] = pts[i + 1];
    const len = Math.hypot(x1 - x0, z1 - z0);
    const n = Math.max(1, Math.ceil(len / maxSegFt));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      out.push([x0 + (x1 - x0) * t, z0 + (z1 - z0) * t]);
    }
  }
  return out;
}

function polylineLengthFt(polylines: Array<Array<[number, number]>>): number {
  let tot = 0;
  for (const pl of polylines) {
    for (let i = 0; i < pl.length - 1; i++) {
      tot += Math.hypot(pl[i + 1][0] - pl[i][0], pl[i + 1][1] - pl[i][1]);
    }
  }
  return tot;
}

function buildBarrierPrismGeometry(
  rawPts: Array<[number, number]>,
  crestFt: number,
  crestHalfW: number,
  baseHalfW: number,
  sampleGroundNavd88: (x: number, z: number) => number
): { solidGeo: THREE.BufferGeometry; crestLineGeo: THREE.BufferGeometry } {
  const pts = densifyPolylineXZ(rawPts, 60.0);
  const n = pts.length;

  const lb: Array<[number, number, number]> = [];
  const lt: Array<[number, number, number]> = [];
  const rt: Array<[number, number, number]> = [];
  const rb: Array<[number, number, number]> = [];

  for (let i = 0; i < n; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(n - 1, i + 1)];
    const tx = pNext[0] - pPrev[0];
    const tz = pNext[1] - pPrev[1];
    const tLen = Math.max(1e-5, Math.hypot(tx, tz));
    const ux = tx / tLen;
    const uz = tz / tLen;
    const rx = -uz;
    const rz = ux;

    const [cx, cz] = pts[i];
    const groundY = sampleGroundNavd88(cx, cz);
    const baseY = Math.min(groundY - 3.5, crestFt - 3.0);
    const topY = crestFt;

    lb.push([cx - rx * baseHalfW, baseY, cz - rz * baseHalfW]);
    lt.push([cx - rx * crestHalfW, topY, cz - rz * crestHalfW]);
    rt.push([cx + rx * crestHalfW, topY, cz + rz * crestHalfW]);
    rb.push([cx + rx * baseHalfW, baseY, cz + rz * baseHalfW]);
  }

  const pos: number[] = [];
  const linePos: number[] = [];

  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number]
  ) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  };

  for (let i = 0; i < n - 1; i++) {
    // Left slope
    pushTri(lb[i], lt[i], lt[i + 1]);
    pushTri(lb[i], lt[i + 1], lb[i + 1]);

    // Crest top
    pushTri(lt[i], rt[i], rt[i + 1]);
    pushTri(lt[i], rt[i + 1], lt[i + 1]);

    // Right slope
    pushTri(rt[i], rb[i], rb[i + 1]);
    pushTri(rt[i], rb[i + 1], rt[i + 1]);

    // Crest edge highlight lines (+0.20 ft above crest)
    linePos.push(
      lt[i][0],
      lt[i][1] + 0.2,
      lt[i][2],
      lt[i + 1][0],
      lt[i + 1][1] + 0.2,
      lt[i + 1][2],
      rt[i][0],
      rt[i][1] + 0.2,
      rt[i][2],
      rt[i + 1][0],
      rt[i + 1][1] + 0.2,
      rt[i + 1][2]
    );
  }

  // End caps
  pushTri(rt[0], lt[0], lb[0]);
  pushTri(rt[0], lb[0], rb[0]);
  const last = n - 1;
  pushTri(lt[last], rt[last], rb[last]);
  pushTri(lt[last], rb[last], lb[last]);

  const solidGeo = new THREE.BufferGeometry();
  solidGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  solidGeo.computeVertexNormals();
  solidGeo.computeBoundingBox();
  solidGeo.computeBoundingSphere();

  const crestLineGeo = new THREE.BufferGeometry();
  crestLineGeo.setAttribute("position", new THREE.Float32BufferAttribute(linePos, 3));
  crestLineGeo.computeBoundingSphere();

  return { solidGeo, crestLineGeo };
}

export function createAdaptationScenarioManager(params: {
  sceneCtx: SceneContext;
  manifest: FloodManifest;
  baselineReach: ScenarioReachPair;
  sampleDemNavd88: (x: number, z: number) => number;
  labels: LabelManager;
}): AdaptationScenarioManager {
  const { sceneCtx, manifest, baselineReach, sampleDemNavd88, labels } = params;
  const baseUrl = `${import.meta.env.BASE_URL}data/flood/`;

  const group = new THREE.Group();
  group.name = "adaptation-barriers";
  // Registered in sceneCtx.layers so layer checkbox controls overall visibility
  sceneCtx.layers.registerLayer("adaptationBarriers", group, true);
  sceneCtx.scene.add(group);

  const clickableObjects: THREE.Object3D[] = [];
  const scenarioGroups = new Map<ScenarioId, THREE.Group>();
  const specById = new Map<ScenarioId, FloodScenarioSpec>();
  const lengthById = new Map<ScenarioId, number>();

  for (const spec of manifest.scenarios) {
    specById.set(spec.id, spec);
    lengthById.set(spec.id, polylineLengthFt(spec.polylines));

    const style = SCENARIO_STYLES[spec.id];
    const scGroup = new THREE.Group();
    scGroup.name = `adaptation-${spec.id}`;
    sceneCtx.layers.registerLayer(`scenario:${spec.id}`, scGroup, false);
    group.add(scGroup);
    scenarioGroups.set(spec.id, scGroup);

    const solidMat = new THREE.MeshStandardMaterial({
      color: style.colorHex,
      emissive: style.emissiveHex,
      emissiveIntensity: 0.36,
      transparent: true,
      opacity: 0.68,
      roughness: 0.42,
      metalness: 0.08,
      side: THREE.DoubleSide,
    });
    sceneCtx.setupCsmMaterial(solidMat);

    const lineMat = new THREE.LineBasicMaterial({
      color: style.crestHex,
      transparent: true,
      opacity: 0.95,
    });

    for (const pl of spec.polylines) {
      if (pl.length < 2) continue;
      const { solidGeo, crestLineGeo } = buildBarrierPrismGeometry(
        pl,
        spec.crestFt,
        style.crestHalfW,
        style.baseHalfW,
        sampleDemNavd88
      );
      solidGeo.computeBoundsTree();

      const mesh = new THREE.Mesh(solidGeo, solidMat);
      mesh.name = `barrier-${spec.id}`;
      mesh.renderOrder = 3;
      const ud = mesh.userData as ClickableUserData;
      ud.inspKey = "adaptationBarrier";
      ud.customData = spec;
      ud.noExport = true;
      scGroup.add(mesh);
      clickableObjects.push(mesh);

      const line = new THREE.LineSegments(crestLineGeo, lineMat);
      line.renderOrder = 4;
      (line.userData as ClickableUserData).noExport = true;
      scGroup.add(line);
    }

    // Place a 3D floating proposed callout label at the midpoint of the primary polyline
    const mainPl = spec.polylines[0];
    if (mainPl && mainPl.length > 0) {
      const midPt = mainPl[Math.floor(mainPl.length * 0.5)];
      labels.addLabelWorld(
        style.labelShort,
        midPt[0],
        spec.crestFt + 14,
        midPt[1],
        "town-landmark",
        `scenario:${spec.id}`,
        { minDistFt: 250, maxDistFt: 18000 }
      );
    }
  }

  const reachCache = new Map<string, Promise<ScenarioReachPair>>();
  const gridCount = manifest.grids.town.nx * manifest.grids.town.nz;
  const combinedTown = new Int16Array(gridCount);
  const combinedCore = new Int16Array(gridCount);
  let activeScenarios: ScenarioId[] = [];

  function loadScenarioPair(key: string): Promise<ScenarioReachPair> {
    let p = reachCache.get(key);
    if (!p) {
      if (key === "all") {
        p = Promise.all([
          fetchInt16Grid(`${baseUrl}${manifest.combinedScenario.townBin}`),
          fetchInt16Grid(`${baseUrl}${manifest.combinedScenario.coreBin}`),
        ]).then(([town, core]) => ({ town, core }));
      } else {
        const spec = specById.get(key as ScenarioId);
        if (!spec) {
          return Promise.resolve(baselineReach);
        }
        p = Promise.all([
          fetchInt16Grid(`${baseUrl}${spec.townBin}`),
          fetchInt16Grid(`${baseUrl}${spec.coreBin}`),
        ]).then(([town, core]) => ({ town, core }));
      }
      reachCache.set(key, p);
    }
    return p;
  }

  async function setActiveScenarios(activeIds: ScenarioId[]): Promise<ScenarioReachPair> {
    const validIds = activeIds.filter((id) => specById.has(id));
    activeScenarios = [...validIds];
    const activeSet = new Set<ScenarioId>(validIds);

    for (const [id, grp] of scenarioGroups.entries()) {
      grp.visible = activeSet.has(id);
    }

    if (validIds.length === 0) {
      return baselineReach;
    }
    if (validIds.length === 1) {
      return loadScenarioPair(validIds[0]);
    }
    if (validIds.length === manifest.scenarios.length) {
      return loadScenarioPair("all");
    }

    const pairs = await Promise.all(validIds.map((id) => loadScenarioPair(id)));
    combinedTown.set(baselineReach.town);
    combinedCore.set(baselineReach.core);
    for (const pair of pairs) {
      const tSrc = pair.town;
      const cSrc = pair.core;
      for (let i = 0; i < gridCount; i++) {
        if (tSrc[i] > combinedTown[i]) combinedTown[i] = tSrc[i];
        if (cSrc[i] > combinedCore[i]) combinedCore[i] = cSrc[i];
      }
    }
    return { town: combinedTown, core: combinedCore };
  }

  return {
    group,
    specs: manifest.scenarios,
    clickableObjects,
    getSpecById: (id) => specById.get(id),
    getLengthFt: (id) => lengthById.get(id) ?? 0,
    setActiveScenarios,
    getActiveScenarios: () => [...activeScenarios],
    isFothActive: () => sceneCtx.layers.isVisible("modernization"),
    setFothActive: (visible: boolean) => {
      sceneCtx.layers.setVisible("modernization", visible);
    },
  };
}
