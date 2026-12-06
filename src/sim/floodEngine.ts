import * as THREE from "three";
import { convertElevation, townToStatePlane } from "../core/coords";
import type { SceneContext } from "../core/scene";
import type {
  AssetExposureData,
  BuildingRecord,
  ClickableUserData,
  CorridorEgressStatus,
  EgressCorridorKey,
  ExposureBuilding,
  ExposureRoad,
  FemaZoneRecord,
  FemaZonesData,
  FloodAssetTelemetry,
  FloodGridSpec,
  FloodManifest,
  FloodMode,
  FloodScenarioSpec,
  ImpactScorecardData,
  RoadSegment,
  ScenarioId,
} from "../core/types";
import type { TownBuildingsController } from "../town/buildings";
import type { RoadsAndCanopyController } from "../town/roadsAndCanopy";
import type { TownTerrainController } from "../town/terrain";
import { SHARED_DEPTH_GLSL, type WaterSurfaceController } from "../town/waterShader";
import type { InspectorController } from "../ui/inspector";
import type { LabelManager } from "../ui/labels";
import {
  createAdaptationScenarioManager,
  fetchInt16Grid,
  type AdaptationScenarioManager,
  type ScenarioReachPair,
} from "./scenarios";

export const MCFRM_OPEN_SEA_LEVEL_NAVD88: Record<
  Exclude<FloodMode, "connected">,
  number
> = {
  mcfrm2030: 6.5,
  mcfrm2050: 7.5,
  mcfrm2070: 9.0,
};

const CORRIDOR_META: Array<{ key: EgressCorridorKey; label: string }> = [
  { key: "route6", label: "Route 6" },
  { key: "commercial", label: "Commercial St" },
  { key: "bradford", label: "Bradford St" },
  { key: "west_end", label: "West End" },
  { key: "east_end", label: "East End" },
];

const POND_IMPACT_THRESHOLD_FT = 0.5;
const EGRESS_IMPASSABLE_DEPTH_FT = 0.5;

async function fetchUint8Grid(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url} (${res.status})`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function sampleDemBilinear(
  grid: Int16Array,
  spec: FloodGridSpec,
  scaleFt: number,
  x: number,
  z: number
): number {
  const fx = Math.max(0, Math.min(spec.nx - 1.0001, (x - spec.xMin) / spec.dx - 0.5));
  const fz = Math.max(0, Math.min(spec.nz - 1.0001, (z - spec.zMin) / spec.dz - 0.5));
  const ix = Math.min(spec.nx - 2, Math.floor(fx));
  const iz = Math.min(spec.nz - 2, Math.floor(fz));
  const tx = fx - ix;
  const tz = fz - iz;
  const i00 = iz * spec.nx + ix;
  const i10 = i00 + 1;
  const i01 = i00 + spec.nx;
  const i11 = i01 + 1;
  const e00 = grid[i00] * scaleFt;
  const e10 = grid[i10] * scaleFt;
  const e01 = grid[i01] * scaleFt;
  const e11 = grid[i11] * scaleFt;
  return (e00 * (1 - tx) + e10 * tx) * (1 - tz) + (e01 * (1 - tx) + e11 * tx) * tz;
}

const OVERLAY_VERTEX_SHADER = /* glsl */ `
${SHARED_DEPTH_GLSL}

uniform float uYOffset;
varying vec3 vWorldPos;
varying float vTerrY;

void main() {
  vec3 worldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  float terrY = sampleSeabedElev(worldPos.xz);
  worldPos.y = terrY + uYOffset;
  vWorldPos = worldPos;
  vTerrY = terrY;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const OVERLAY_FRAGMENT_SHADER = /* glsl */ `
uniform sampler2D uOverlayTex;
uniform vec2 uGridSize;
uniform vec2 uGridMin;
uniform vec2 uGridSpan;
uniform float uIsOuterTown;
uniform vec2 uCoreMin;
uniform vec2 uCoreMax;

uniform float uShowMcfrm;
uniform float uRainScale;
uniform float uWaterLevel;
uniform vec3 uFogColor;
uniform float uFogDensity;

varying vec3 vWorldPos;
varying float vTerrY;

vec3 mcfrmRampColor(float d) {
  // Linear RGB stops calibrated to pale cyan (<1'), sky blue (1-3'), cobalt (3-6'), deep indigo (>6')
  vec3 cCyan = vec3(0.145, 0.820, 0.955);
  vec3 cSky = vec3(0.010, 0.390, 0.840);
  vec3 cCobalt = vec3(0.015, 0.095, 0.720);
  vec3 cIndigo = vec3(0.145, 0.025, 0.560);

  if (d < 1.0) {
    return mix(cCyan * 1.08, cSky, smoothstep(0.35, 1.0, d));
  } else if (d < 3.0) {
    return mix(cSky, cCobalt, smoothstep(1.0, 3.0, d));
  } else if (d < 6.0) {
    return mix(cCobalt, cIndigo, smoothstep(3.0, 6.0, d));
  }
  return mix(cIndigo, vec3(0.240, 0.020, 0.650), smoothstep(6.0, 12.0, d));
}

vec3 pondRampColor(float d) {
  // Distinct teal/aqua stormwater ponding palette
  vec3 cShallow = vec3(0.080, 0.720, 0.620);
  vec3 cMid = vec3(0.010, 0.380, 0.420);
  vec3 cDeep = vec3(0.008, 0.160, 0.380);
  if (d < 2.0) {
    return mix(cShallow, cMid, smoothstep(0.2, 2.0, d));
  }
  return mix(cMid, cDeep, smoothstep(2.0, 6.0, d));
}

void main() {
  if (
    uIsOuterTown > 0.5 &&
    vWorldPos.x >= uCoreMin.x && vWorldPos.x <= uCoreMax.x &&
    vWorldPos.z >= uCoreMin.y && vWorldPos.z <= uCoreMax.y
  ) {
    discard;
  }

  vec2 uv = clamp((vWorldPos.xz - uGridMin) / uGridSpan, vec2(0.0), vec2(1.0));
  vec2 cell = clamp(floor(uv * uGridSize), vec2(0.0), uGridSize - 1.0);
  vec4 samp = texture2D(uOverlayTex, (cell + 0.5) / uGridSize);

  float mcLandFt = floor(samp.r * 255.0 + 0.5) * 0.1;
  bool isOpenWater = samp.g > 0.5;
  float pitFt = floor(samp.b * 255.0 + 0.5) * 0.1;
  float pondFt = pitFt * uRainScale;

  float effectiveMcFt = 0.0;
  if (uShowMcfrm > 0.5) {
    if (isOpenWater) {
      // Only fill foreshore gaps near/above animated ocean surface
      if (vTerrY > uWaterLevel - 0.25) {
        effectiveMcFt = max(4.0, 11.0 - vTerrY);
      }
    } else if (mcLandFt > 0.05) {
      effectiveMcFt = mcLandFt;
    }
  }

  bool hasMc = effectiveMcFt > 0.05;
  bool hasPond = pondFt >= 0.15;

  if (!hasMc && !hasPond) {
    discard;
  }

  vec3 col;
  float alpha;
  if (hasMc && (!hasPond || effectiveMcFt >= pondFt)) {
    col = mcfrmRampColor(effectiveMcFt);
    alpha = clamp(0.48 + smoothstep(0.1, 6.0, effectiveMcFt) * 0.30, 0.48, 0.82);
  } else {
    col = pondRampColor(pondFt);
    alpha = clamp(0.44 + smoothstep(0.15, 4.5, pondFt) * 0.34, 0.44, 0.80);
  }

  float viewDist = length(cameraPosition - vWorldPos);
  float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist);
  col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const FEMA_VERTEX_SHADER = /* glsl */ `
${SHARED_DEPTH_GLSL}

uniform float uYOffset;
varying vec3 vWorldPos;

void main() {
  vec3 worldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  float terrY = sampleSeabedElev(worldPos.xz);
  worldPos.y = terrY + uYOffset;
  vWorldPos = worldPos;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const FEMA_FRAGMENT_SHADER = /* glsl */ `
uniform vec3 uColor;
uniform float uOpacity;
uniform vec3 uFogColor;
uniform float uFogDensity;

varying vec3 vWorldPos;

void main() {
  float viewDist = length(cameraPosition - vWorldPos);
  float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist);
  vec3 col = mix(uColor, uFogColor, clamp(fogFactor, 0.0, 1.0));
  gl_FragColor = vec4(col, uOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

function signedAreaXZ(ring: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % ring.length];
    sum += x0 * -z1 - x1 * -z0;
  }
  return 0.5 * sum;
}

function subdivideTriXZ(
  a: [number, number],
  b: [number, number],
  c: [number, number],
  maxEdgeFt: number,
  depth: number,
  out: number[]
): void {
  const lab = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const lbc = Math.hypot(c[0] - b[0], c[1] - b[1]);
  const lca = Math.hypot(a[0] - c[0], a[1] - c[1]);
  const maxL = Math.max(lab, lbc, lca);

  if (maxL <= maxEdgeFt || depth >= 5) {
    // Ensure upward +Y winding in XZ
    const ny = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
    if (ny >= 0) {
      out.push(a[0], 0, a[1], b[0], 0, b[1], c[0], 0, c[1]);
    } else {
      out.push(a[0], 0, a[1], c[0], 0, c[1], b[0], 0, b[1]);
    }
    return;
  }

  const ab: [number, number] = [0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])];
  const bc: [number, number] = [0.5 * (b[0] + c[0]), 0.5 * (b[1] + c[1])];
  const ca: [number, number] = [0.5 * (c[0] + a[0]), 0.5 * (c[1] + a[1])];
  subdivideTriXZ(a, ab, ca, maxEdgeFt, depth + 1, out);
  subdivideTriXZ(ab, b, bc, maxEdgeFt, depth + 1, out);
  subdivideTriXZ(ca, bc, c, maxEdgeFt, depth + 1, out);
  subdivideTriXZ(ab, bc, ca, maxEdgeFt, depth + 1, out);
}

function appendSubdividedEdge(
  ring: Array<[number, number]>,
  maxSegFt: number,
  out: number[]
): void {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const p0 = ring[i];
    const p1 = ring[(i + 1) % n];
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const steps = Math.max(1, Math.min(32, Math.ceil(len / maxSegFt)));
    for (let k = 0; k < steps; k++) {
      const t0 = k / steps;
      const t1 = (k + 1) / steps;
      out.push(
        p0[0] + (p1[0] - p0[0]) * t0,
        0,
        p0[1] + (p1[1] - p0[1]) * t0,
        p0[0] + (p1[0] - p0[0]) * t1,
        0,
        p0[1] + (p1[1] - p0[1]) * t1
      );
    }
  }
}

export interface PointExposureSample {
  groundNavd88Ft: number;
  baselineMinReachFt: number;
  mitigatedMinReachFt: number;
  liveCoastalDepthFt: number;
  livePondDepthFt: number;
  flooded: boolean;
  savedByBarrier: boolean;
  femaZone: string | null;
  femaBfe: number | null;
  mcfrmActiveDepthFt: number;
  pitMaxFt: number;
}

export interface FloodSimulationEngine {
  manifest: FloodManifest;
  exposure: AssetExposureData;
  scenarios: AdaptationScenarioManager;
  femaGroup: THREE.Group;
  overlayGroup: THREE.Group;
  getState: () => {
    floodMode: FloodMode;
    waterLevelNAVD88: number;
    rainfallInHr: number;
    activeScenarios: ScenarioId[];
  };
  getLastScorecard: () => ImpactScorecardData;
  setFloodState: (params: {
    floodMode?: FloodMode;
    waterLevelNAVD88?: number;
    rainfallInHr?: number;
    activeScenarios?: ScenarioId[];
  }) => Promise<ImpactScorecardData>;
  setFemaZonesVisible: (visible: boolean) => Promise<void>;
  ensureFemaZonesLoaded: () => Promise<void>;
  getAssetTelemetry: (
    id: string,
    kind: "building" | "road"
  ) => FloodAssetTelemetry | null;
  getBuildingTelemetry: (b: BuildingRecord) => FloodAssetTelemetry | null;
  getRoadTelemetry: (r: RoadSegment) => FloodAssetTelemetry | null;
  sampleDemElevationNAVD88: (x: number, z: number) => number;
  samplePointExposure: (x: number, z: number) => PointExposureSample;
  onFloodChange: (cb: (data: ImpactScorecardData) => void) => () => void;
}

export async function createFloodEngine(params: {
  sceneCtx: SceneContext;
  terrain: TownTerrainController;
  water: WaterSurfaceController;
  townBuildings: TownBuildingsController;
  roadsAndCanopy: RoadsAndCanopyController;
  labels: LabelManager;
  inspector: InspectorController;
  initialWaterLevelNAVD88: number;
  onScorecardUpdate?: (data: ImpactScorecardData) => void;
}): Promise<FloodSimulationEngine> {
  const {
    sceneCtx,
    terrain,
    water,
    townBuildings,
    roadsAndCanopy,
    labels,
    inspector,
    initialWaterLevelNAVD88,
    onScorecardUpdate,
  } = params;

  const baseUrl = `${import.meta.env.BASE_URL}data/flood/`;

  const [manifest, exposure] = await Promise.all([
    fetch(`${baseUrl}manifest.json`).then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch flood/manifest.json (${r.status})`);
      return r.json() as Promise<FloodManifest>;
    }),
    fetch(`${baseUrl}asset_exposure.json`).then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch asset_exposure.json (${r.status})`);
      return r.json() as Promise<AssetExposureData>;
    }),
  ]);

  const [
    demTown,
    demCore,
    reachBaseTown,
    reachBaseCore,
    pitsTown,
    pitsCore,
  ] = await Promise.all([
    fetchInt16Grid(`${baseUrl}${manifest.layers.demTown.file}`),
    fetchInt16Grid(`${baseUrl}${manifest.layers.demCore.file}`),
    fetchInt16Grid(`${baseUrl}${manifest.layers.reachBaselineTown.file}`),
    fetchInt16Grid(`${baseUrl}${manifest.layers.reachBaselineCore.file}`),
    fetchUint8Grid(`${baseUrl}${manifest.layers.compoundPitsTown.file}`),
    fetchUint8Grid(`${baseUrl}${manifest.layers.compoundPitsCore.file}`),
  ]);

  const coreSpec = manifest.grids.core;
  const townSpec = manifest.grids.town;
  const scaleI16 = manifest.conventions.int16Binary.scaleFt;

  function sampleDemElevationNAVD88(x: number, z: number): number {
    const tSample = terrain.sampleElevationNAVD88(x, z);
    if (tSample !== null) return tSample;
    if (
      x >= coreSpec.xMin &&
      x <= coreSpec.xMax &&
      z >= coreSpec.zMin &&
      z <= coreSpec.zMax
    ) {
      return sampleDemBilinear(demCore, coreSpec, scaleI16, x, z);
    }
    return sampleDemBilinear(demTown, townSpec, scaleI16, x, z);
  }

  // Upload baseline hydrological connectivity grids to water shader immediately
  water.setMinReachGrids(reachBaseTown, reachBaseCore, {
    townBounds: {
      xMin: townSpec.xMin,
      xMax: townSpec.xMax,
      zMin: townSpec.zMin,
      zMax: townSpec.zMax,
    },
    coreBounds: {
      xMin: coreSpec.xMin,
      xMax: coreSpec.xMax,
      zMin: coreSpec.zMin,
      zMax: coreSpec.zMax,
    },
    nx: townSpec.nx,
    nz: townSpec.nz,
  });

  const scenarios = createAdaptationScenarioManager({
    sceneCtx,
    manifest,
    baselineReach: { town: reachBaseTown, core: reachBaseCore },
    sampleDemNavd88: sampleDemElevationNAVD88,
    labels,
  });

  // Fast O(1) lookup structures for 3,282 buildings & 785 roads
  const bldgExpById = new Map<string, ExposureBuilding>();
  for (const b of exposure.buildings) bldgExpById.set(b.id, b);

  const roadExpById = new Map<string, ExposureRoad>();
  for (const r of exposure.roads) roadExpById.set(r.id, r);

  const corridorIndices: Record<EgressCorridorKey, number[]> = {
    route6: [],
    commercial: [],
    bradford: [],
    west_end: [],
    east_end: [],
  };
  for (let i = 0; i < exposure.roads.length; i++) {
    for (const tg of exposure.roads[i].tags) {
      if (corridorIndices[tg]) corridorIndices[tg].push(i);
    }
  }

  // ---------------------------------------------------------------------------
  // Terrain-Draped MC-FRM & Compound Rainfall Overlay Meshes
  // ---------------------------------------------------------------------------
  const gridCount = townSpec.nx * townSpec.nz;
  const overlayTownBytes = new Uint8Array(gridCount * 4);
  const overlayCoreBytes = new Uint8Array(gridCount * 4);
  for (let i = 0; i < gridCount; i++) {
    const o = i * 4;
    overlayTownBytes[o + 2] = pitsTown[i];
    overlayTownBytes[o + 3] = 255;
    overlayCoreBytes[o + 2] = pitsCore[i];
    overlayCoreBytes[o + 3] = 255;
  }

  function makeOverlayTex(bytes: Uint8Array): THREE.DataTexture {
    const tex = new THREE.DataTexture(
      bytes,
      townSpec.nx,
      townSpec.nz,
      THREE.RGBAFormat,
      THREE.UnsignedByteType
    );
    tex.flipY = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    return tex;
  }

  const overlayTownTex = makeOverlayTex(overlayTownBytes);
  const overlayCoreTex = makeOverlayTex(overlayCoreBytes);

  const sharedSeabedUniforms = water.getSeabedUniforms();

  const uShowMcfrm = { value: 0.0 };
  const uRainScale = { value: 0.0 };
  const uWaterLevelOverlay = { value: initialWaterLevelNAVD88 };

  const coreOverlayMat = new THREE.ShaderMaterial({
    uniforms: {
      ...sharedSeabedUniforms,
      uYOffset: { value: 0.35 },
      uOverlayTex: { value: overlayCoreTex },
      uGridSize: { value: new THREE.Vector2(coreSpec.nx, coreSpec.nz) },
      uGridMin: { value: new THREE.Vector2(coreSpec.xMin, coreSpec.zMin) },
      uGridSpan: {
        value: new THREE.Vector2(
          coreSpec.xMax - coreSpec.xMin,
          coreSpec.zMax - coreSpec.zMin
        ),
      },
      uIsOuterTown: { value: 0.0 },
      uCoreMin: { value: new THREE.Vector2(coreSpec.xMin, coreSpec.zMin) },
      uCoreMax: { value: new THREE.Vector2(coreSpec.xMax, coreSpec.zMax) },
      uShowMcfrm,
      uRainScale,
      uWaterLevel: uWaterLevelOverlay,
    },
    vertexShader: OVERLAY_VERTEX_SHADER,
    fragmentShader: OVERLAY_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    side: THREE.DoubleSide,
    toneMapped: true,
  });

  const townOverlayMat = new THREE.ShaderMaterial({
    uniforms: {
      ...sharedSeabedUniforms,
      uYOffset: { value: 0.42 },
      uOverlayTex: { value: overlayTownTex },
      uGridSize: { value: new THREE.Vector2(townSpec.nx, townSpec.nz) },
      uGridMin: { value: new THREE.Vector2(townSpec.xMin, townSpec.zMin) },
      uGridSpan: {
        value: new THREE.Vector2(
          townSpec.xMax - townSpec.xMin,
          townSpec.zMax - townSpec.zMin
        ),
      },
      uIsOuterTown: { value: 1.0 },
      uCoreMin: { value: new THREE.Vector2(coreSpec.xMin, coreSpec.zMin) },
      uCoreMax: { value: new THREE.Vector2(coreSpec.xMax, coreSpec.zMax) },
      uShowMcfrm,
      uRainScale,
      uWaterLevel: uWaterLevelOverlay,
    },
    vertexShader: OVERLAY_VERTEX_SHADER,
    fragmentShader: OVERLAY_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    side: THREE.DoubleSide,
    toneMapped: true,
  });

  const coreGeo = new THREE.PlaneGeometry(
    coreSpec.xMax - coreSpec.xMin,
    coreSpec.zMax - coreSpec.zMin,
    320,
    240
  );
  coreGeo.rotateX(-Math.PI / 2);
  coreGeo.translate(
    0.5 * (coreSpec.xMin + coreSpec.xMax),
    0,
    0.5 * (coreSpec.zMin + coreSpec.zMax)
  );
  const coreOverlayMesh = new THREE.Mesh(coreGeo, coreOverlayMat);
  coreOverlayMesh.name = "flood-overlay-core";
  coreOverlayMesh.renderOrder = 2;
  coreOverlayMesh.frustumCulled = false;
  (coreOverlayMesh.userData as ClickableUserData).noExport = true;

  const townGeo = new THREE.PlaneGeometry(
    townSpec.xMax - townSpec.xMin,
    townSpec.zMax - townSpec.zMin,
    192,
    144
  );
  townGeo.rotateX(-Math.PI / 2);
  townGeo.translate(
    0.5 * (townSpec.xMin + townSpec.xMax),
    0,
    0.5 * (townSpec.zMin + townSpec.zMax)
  );
  const townOverlayMesh = new THREE.Mesh(townGeo, townOverlayMat);
  townOverlayMesh.name = "flood-overlay-town";
  townOverlayMesh.renderOrder = 2;
  townOverlayMesh.frustumCulled = false;
  (townOverlayMesh.userData as ClickableUserData).noExport = true;

  const overlayGroup = new THREE.Group();
  overlayGroup.name = "flood-depth-overlays";
  overlayGroup.visible = false;
  overlayGroup.add(coreOverlayMesh, townOverlayMesh);
  sceneCtx.scene.add(overlayGroup);

  // ---------------------------------------------------------------------------
  // Lazy-Load MC-FRM (2030, 2050, 2070) Grids
  // ---------------------------------------------------------------------------
  const mcfrmCache = new Map<
    Exclude<FloodMode, "connected">,
    Promise<{ town: Uint8Array; core: Uint8Array }>
  >();

  function loadMcfrmPair(
    mode: Exclude<FloodMode, "connected">
  ): Promise<{ town: Uint8Array; core: Uint8Array }> {
    let p = mcfrmCache.get(mode);
    if (!p) {
      const yrKey = mode.replace("mcfrm", "");
      const files = manifest.layers.mcfrm.outputs[yrKey];
      p = Promise.all([
        fetchUint8Grid(`${baseUrl}${files.townFile}`),
        fetchUint8Grid(`${baseUrl}${files.coreFile}`),
      ]).then(([town, core]) => ({ town, core }));
      mcfrmCache.set(mode, p);
    }
    return p;
  }

  let packedOverlayMode: FloodMode = "connected";

  async function syncOverlayTextures(mode: FloodMode): Promise<void> {
    if (mode === "connected") {
      uShowMcfrm.value = 0.0;
      if (packedOverlayMode !== "connected") {
        for (let i = 0; i < gridCount; i++) {
          const o = i * 4;
          overlayTownBytes[o] = 0;
          overlayTownBytes[o + 1] = 0;
          overlayCoreBytes[o] = 0;
          overlayCoreBytes[o + 1] = 0;
        }
        overlayTownTex.needsUpdate = true;
        overlayCoreTex.needsUpdate = true;
        packedOverlayMode = "connected";
      }
      return;
    }

    const { town, core } = await loadMcfrmPair(mode);
    if (packedOverlayMode !== mode) {
      for (let i = 0; i < gridCount; i++) {
        const o = i * 4;
        const vt = town[i];
        overlayTownBytes[o] = vt === 255 ? 0 : vt;
        overlayTownBytes[o + 1] = vt === 255 ? 255 : 0;

        const vc = core[i];
        overlayCoreBytes[o] = vc === 255 ? 0 : vc;
        overlayCoreBytes[o + 1] = vc === 255 ? 255 : 0;
      }
      overlayTownTex.needsUpdate = true;
      overlayCoreTex.needsUpdate = true;
      packedOverlayMode = mode;
    }
    uShowMcfrm.value = 1.0;
  }

  // ---------------------------------------------------------------------------
  // Lazy-Load FEMA NFHL Flood Hazard Zones Layer
  // ---------------------------------------------------------------------------
  const femaGroup = new THREE.Group();
  femaGroup.name = "fema-flood-zones";
  sceneCtx.layers.registerLayer("femaZones", femaGroup, false);
  sceneCtx.scene.add(femaGroup);

  let femaLoadPromise: Promise<void> | null = null;

  function buildFemaZoneMeshes(data: FemaZonesData): void {
    const zoneStyles: Record<
      "VE" | "AE" | "AO",
      { hex: number; yOffset: number; fillAlpha: number }
    > = {
      VE: { hex: 0xf97316, yOffset: 0.65, fillAlpha: 0.42 },
      AE: { hex: 0x38bdf8, yOffset: 0.50, fillAlpha: 0.36 },
      AO: { hex: 0xf59e0b, yOffset: 0.58, fillAlpha: 0.40 },
    };

    const buckets: Record<"VE" | "AE" | "AO", { triPos: number[]; linePos: number[] }> = {
      VE: { triPos: [], linePos: [] },
      AE: { triPos: [], linePos: [] },
      AO: { triPos: [], linePos: [] },
    };

    for (const zRec of data.zones as FemaZoneRecord[]) {
      const bucketKey: "VE" | "AE" | "AO" =
        zRec.zone === "VE" ? "VE" : zRec.zone === "AE" ? "AE" : "AO";
      const bucket = buckets[bucketKey];
      if (!zRec.rings.length || zRec.rings[0].length < 3) continue;

      const outer = [...zRec.rings[0]];
      if (signedAreaXZ(outer) < 0) outer.reverse();

      const holes: Array<Array<[number, number]>> = [];
      for (let h = 1; h < zRec.rings.length; h++) {
        if (zRec.rings[h].length < 3) continue;
        const hr = [...zRec.rings[h]];
        if (signedAreaXZ(hr) > 0) hr.reverse();
        holes.push(hr);
      }

      const contour2 = outer.map(([x, z]) => new THREE.Vector2(x, -z));
      const holes2 = holes.map((hr) => hr.map(([x, z]) => new THREE.Vector2(x, -z)));
      const allPts: Array<[number, number]> = [...outer];
      for (const hr of holes) allPts.push(...hr);

      const triIndices = THREE.ShapeUtils.triangulateShape(contour2, holes2);
      for (const [ia, ib, ic] of triIndices) {
        const pa = allPts[ia];
        const pb = allPts[ib];
        const pc = allPts[ic];
        if (!pa || !pb || !pc) continue;
        subdivideTriXZ(pa, pb, pc, 220.0, 0, bucket.triPos);
      }

      appendSubdividedEdge(outer, 160.0, bucket.linePos);
      for (const hr of holes) {
        appendSubdividedEdge(hr, 160.0, bucket.linePos);
      }
    }

    (["AE", "AO", "VE"] as const).forEach((zk) => {
      const style = zoneStyles[zk];
      const b = buckets[zk];
      const linearCol = new THREE.Color(style.hex);

      if (b.triPos.length > 0) {
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(b.triPos, 3));
        geo.computeBoundingSphere();
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            ...sharedSeabedUniforms,
            uYOffset: { value: style.yOffset },
            uColor: { value: linearCol },
            uOpacity: { value: style.fillAlpha },
          },
          vertexShader: FEMA_VERTEX_SHADER,
          fragmentShader: FEMA_FRAGMENT_SHADER,
          transparent: true,
          depthWrite: false,
          depthTest: true,
          polygonOffset: true,
          polygonOffsetFactor: -4,
          polygonOffsetUnits: -4,
          side: THREE.DoubleSide,
          toneMapped: true,
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `fema-zone-${zk}`;
        mesh.renderOrder = 2;
        mesh.frustumCulled = false;
        (mesh.userData as ClickableUserData).noExport = true;
        femaGroup.add(mesh);
      }

      if (b.linePos.length > 0) {
        const lGeo = new THREE.BufferGeometry();
        lGeo.setAttribute("position", new THREE.Float32BufferAttribute(b.linePos, 3));
        lGeo.computeBoundingSphere();
        const lMat = new THREE.ShaderMaterial({
          uniforms: {
            ...sharedSeabedUniforms,
            uYOffset: { value: style.yOffset + 0.16 },
            uColor: { value: linearCol.clone().multiplyScalar(1.25) },
            uOpacity: { value: 0.88 },
          },
          vertexShader: FEMA_VERTEX_SHADER,
          fragmentShader: FEMA_FRAGMENT_SHADER,
          transparent: true,
          depthWrite: false,
          depthTest: true,
          toneMapped: true,
        });
        const lines = new THREE.LineSegments(lGeo, lMat);
        lines.name = `fema-outline-${zk}`;
        lines.renderOrder = 3;
        lines.frustumCulled = false;
        (lines.userData as ClickableUserData).noExport = true;
        femaGroup.add(lines);
      }
    });
  }

  interface IndexedFemaZone {
    zone: string;
    bfe: number | null;
    xMin: number;
    xMax: number;
    zMin: number;
    zMax: number;
    rings: Array<Array<[number, number]>>;
  }
  const indexedFemaZones: IndexedFemaZone[] = [];
  let femaDataBuilt = false;

  function pointInRingXZ(x: number, z: number, ring: Array<[number, number]>): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const zi = ring[i][1];
      const xj = ring[j][0];
      const zj = ring[j][1];
      const hit = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
      if (hit) inside = !inside;
    }
    return inside;
  }

  function indexFemaData(data: FemaZonesData): void {
    if (indexedFemaZones.length > 0) return;
    for (const zRec of data.zones) {
      if (!zRec.rings.length || zRec.rings[0].length < 3) continue;
      let xMin = Infinity;
      let xMax = -Infinity;
      let zMin = Infinity;
      let zMax = -Infinity;
      for (const [px, pz] of zRec.rings[0]) {
        if (px < xMin) xMin = px;
        if (px > xMax) xMax = px;
        if (pz < zMin) zMin = pz;
        if (pz > zMax) zMax = pz;
      }
      indexedFemaZones.push({
        zone: zRec.zone,
        bfe: zRec.bfe,
        xMin,
        xMax,
        zMin,
        zMax,
        rings: zRec.rings,
      });
    }
  }

  let femaJsonPromise: Promise<FemaZonesData> | null = null;
  async function fetchFemaJson(): Promise<FemaZonesData> {
    if (!femaJsonPromise) {
      femaJsonPromise = fetch(`${baseUrl}${manifest.layers.femaZones.file}`)
        .then((r) => {
          if (!r.ok) throw new Error(`Failed to fetch fema_zones.json (${r.status})`);
          return r.json() as Promise<FemaZonesData>;
        })
        .then((data) => {
          indexFemaData(data);
          return data;
        });
    }
    return femaJsonPromise;
  }

  async function ensureFemaZonesLoaded(): Promise<void> {
    await fetchFemaJson();
  }

  async function setFemaZonesVisible(visible: boolean): Promise<void> {
    sceneCtx.layers.setVisible("femaZones", visible);
    if (!visible) return;
    if (!femaLoadPromise) {
      femaLoadPromise = fetchFemaJson().then((data) => {
        if (!femaDataBuilt) {
          femaDataBuilt = true;
          buildFemaZoneMeshes(data);
        }
      });
    }
    await femaLoadPromise;
  }

  // ---------------------------------------------------------------------------
  // Simulation State, Fast Exposure Evaluation & 3D Asset Tinting
  // ---------------------------------------------------------------------------
  let currentFloodMode: FloodMode = "connected";
  let currentWaterLevel = initialWaterLevelNAVD88;
  let currentRainfall = 0.0;
  let currentActiveScenarios: ScenarioId[] = [];
  let currentRainScale = 0.0;
  let activeReachTown: Int16Array = reachBaseTown;
  let activeReachCore: Int16Array = reachBaseCore;
  const floodChangeListeners = new Set<(data: ImpactScorecardData) => void>();

  const bldgFloodedDepth = new Map<string, number>();
  const bldgSavedSet = new Set<string>();
  const roadFloodedDepth = new Map<string, number>();

  let lastScorecard: ImpactScorecardData = {
    floodMode: "connected",
    waterLevelNAVD88: initialWaterLevelNAVD88,
    effectiveCoastalTideNAVD88: initialWaterLevelNAVD88,
    rainfallInHr: 0,
    tideLockFactor: 1,
    totalBuildings: exposure.buildings.length,
    totalRoads: exposure.roads.length,
    floodedBuildings: 0,
    floodedBuildingPct: 0,
    exposedValUsd: 0,
    floodedRoadSegs: 0,
    floodedRoadMiles: 0,
    baselineFloodedBuildings: 0,
    baselineExposedValUsd: 0,
    baselineFloodedRoadSegs: 0,
    baselineFloodedRoadMiles: 0,
    savedBuildings: 0,
    savedValUsd: 0,
    savedRoadSegs: 0,
    savedRoadMiles: 0,
    activeScenarios: [],
    corridors: CORRIDOR_META.map((c) => ({
      key: c.key,
      label: c.label,
      floodedSegs: 0,
      totalSegs: corridorIndices[c.key].length,
      maxDepthFt: 0,
      impassable: false,
    })),
  };

  function getEffectiveMinReach(
    baseReach: number,
    scMap: Record<ScenarioId | "all", number>,
    active: ScenarioId[]
  ): number {
    if (active.length === 0) return baseReach;
    if (active.length === 1) return scMap[active[0]];
    if (active.length === manifest.scenarios.length) return scMap.all;
    let best = baseReach;
    for (let i = 0; i < active.length; i++) {
      const v = scMap[active[i]];
      if (v > best) best = v;
    }
    return best;
  }

  function recomputeImpactAndTint(): ImpactScorecardData {
    const mode = currentFloodMode;
    const W = currentWaterLevel;
    const rain = currentRainfall;
    const active = currentActiveScenarios;
    const isConnected = mode === "connected";
    const mcIdx = mode === "mcfrm2030" ? 0 : mode === "mcfrm2050" ? 1 : 2;

    const effTide = isConnected ? W : MCFRM_OPEN_SEA_LEVEL_NAVD88[mode];
    const rainFactor = Math.max(0, Math.min(1, rain / 6.0));
    const tideLockT = Math.max(0, Math.min(1, (effTide - 1.5) / 3.0));
    const tideLockFactor = 0.2 + 0.8 * tideLockT;
    const rainScale = rain > 0 ? rainFactor * tideLockFactor : 0.0;

    currentRainScale = rainScale;
    uRainScale.value = rainScale;
    uWaterLevelOverlay.value = effTide;
    overlayGroup.visible = !isConnected || rain > 0;

    bldgFloodedDepth.clear();
    bldgSavedSet.clear();
    roadFloodedDepth.clear();

    let baseBldgs = 0;
    let baseVal = 0;
    let mitBldgs = 0;
    let mitVal = 0;

    const bs = exposure.buildings;
    for (let i = 0; i < bs.length; i++) {
      const b = bs[i];
      const pondDepth = rainScale > 0 ? b.pitFt * rainScale : 0;
      const pondFlooded = pondDepth >= POND_IMPACT_THRESHOLD_FT;

      let baseFlooded = false;
      let mitFlooded = false;
      let depthFt = 0;

      if (isConnected) {
        const baseCoastal = b.minReach <= W;
        const mitReach = getEffectiveMinReach(b.minReach, b.scenarios, active);
        const mitCoastal = mitReach <= W;
        baseFlooded = baseCoastal || pondFlooded;
        mitFlooded = mitCoastal || pondFlooded;
        if (mitFlooded) {
          const coastalDepth = mitCoastal ? Math.max(0, W - b.groundNavd88Ft) : 0;
          depthFt = Math.max(coastalDepth, pondFlooded ? pondDepth : 0);
        }
      } else {
        const mcD = b.mcfrm[mcIdx];
        baseFlooded = mcD > 0 || pondFlooded;
        mitFlooded = baseFlooded;
        if (mitFlooded) {
          depthFt = Math.max(mcD, pondFlooded ? pondDepth : 0);
        }
      }

      const tv = b.totalVal || 0;
      if (baseFlooded) {
        baseBldgs++;
        baseVal += tv;
      }
      if (mitFlooded) {
        mitBldgs++;
        mitVal += tv;
        bldgFloodedDepth.set(b.id, depthFt);
      } else if (isConnected && active.length > 0 && baseFlooded) {
        bldgSavedSet.add(b.id);
      }
    }

    let baseRoads = 0;
    let baseRoadFt = 0;
    let mitRoads = 0;
    let mitRoadFt = 0;

    const rs = exposure.roads;
    const roadMitDepth = new Float32Array(rs.length);
    const roadMitFlooded = new Uint8Array(rs.length);

    for (let i = 0; i < rs.length; i++) {
      const r = rs[i];
      const pondDepth = rainScale > 0 ? r.pitFt * rainScale : 0;
      const pondFlooded = pondDepth >= POND_IMPACT_THRESHOLD_FT;

      let baseFlooded = false;
      let mitFlooded = false;
      let depthFt = 0;

      if (isConnected) {
        const baseCoastal = r.minReach <= W;
        const mitReach = getEffectiveMinReach(r.minReach, r.scenarios, active);
        const mitCoastal = mitReach <= W;
        baseFlooded = baseCoastal || pondFlooded;
        mitFlooded = mitCoastal || pondFlooded;
        if (mitFlooded) {
          const coastalDepth = mitCoastal ? Math.max(0, W - r.minElevFt) : 0;
          depthFt = Math.max(coastalDepth, pondFlooded ? pondDepth : 0);
        }
      } else {
        const mcD = r.mcfrm[mcIdx];
        baseFlooded = mcD > 0 || pondFlooded;
        mitFlooded = baseFlooded;
        if (mitFlooded) {
          depthFt = Math.max(mcD, pondFlooded ? pondDepth : 0);
        }
      }

      if (baseFlooded) {
        baseRoads++;
        baseRoadFt += r.lengthFt;
      }
      if (mitFlooded) {
        mitRoads++;
        mitRoadFt += r.lengthFt;
        roadMitFlooded[i] = 1;
        roadMitDepth[i] = depthFt;
        roadFloodedDepth.set(r.id, depthFt);
      }
    }

    const corridors: CorridorEgressStatus[] = CORRIDOR_META.map((c) => {
      const idxs = corridorIndices[c.key];
      let floodedSegs = 0;
      let maxDepth = 0;
      for (let k = 0; k < idxs.length; k++) {
        const rIdx = idxs[k];
        if (roadMitFlooded[rIdx]) {
          floodedSegs++;
          if (roadMitDepth[rIdx] > maxDepth) maxDepth = roadMitDepth[rIdx];
        }
      }
      return {
        key: c.key,
        label: c.label,
        floodedSegs,
        totalSegs: idxs.length,
        maxDepthFt: maxDepth,
        impassable: floodedSegs > 0 && maxDepth >= EGRESS_IMPASSABLE_DEPTH_FT,
      };
    });

    // Apply fast dynamic vertex colors to all 3,282 buildings & 785 roads
    townBuildings.setBuildingColors(
      (b) => {
        const d = bldgFloodedDepth.get(b.id);
        if (d !== undefined) {
          return d > 2.0 ? 0xef4444 : 0xf59e0b;
        }
        if (bldgSavedSet.has(b.id)) {
          return 0x34d399;
        }
        return null;
      },
      { shadeParts: true }
    );

    roadsAndCanopy.setRoadTint((seg) => {
      const d = roadFloodedDepth.get(seg.id);
      if (d !== undefined) {
        return d > 2.0 ? 0xef4444 : 0xfb7185;
      }
      return null;
    });

    const baseMiles = baseRoadFt / 5280.0;
    const mitMiles = mitRoadFt / 5280.0;

    const scorecard: ImpactScorecardData = {
      floodMode: mode,
      waterLevelNAVD88: W,
      effectiveCoastalTideNAVD88: effTide,
      rainfallInHr: rain,
      tideLockFactor,
      totalBuildings: bs.length,
      totalRoads: rs.length,
      floodedBuildings: mitBldgs,
      floodedBuildingPct: (mitBldgs / Math.max(1, bs.length)) * 100,
      exposedValUsd: mitVal,
      floodedRoadSegs: mitRoads,
      floodedRoadMiles: mitMiles,
      baselineFloodedBuildings: baseBldgs,
      baselineExposedValUsd: baseVal,
      baselineFloodedRoadSegs: baseRoads,
      baselineFloodedRoadMiles: baseMiles,
      savedBuildings: isConnected ? Math.max(0, baseBldgs - mitBldgs) : 0,
      savedValUsd: isConnected ? Math.max(0, baseVal - mitVal) : 0,
      savedRoadSegs: isConnected ? Math.max(0, baseRoads - mitRoads) : 0,
      savedRoadMiles: isConnected ? Math.max(0, baseMiles - mitMiles) : 0,
      activeScenarios: [...active],
      corridors,
    };

    lastScorecard = scorecard;
    onScorecardUpdate?.(scorecard);
    for (const cb of floodChangeListeners) cb(scorecard);
    return scorecard;
  }

  let latestUpdateSeq = 0;

  async function setFloodState(next: {
    floodMode?: FloodMode;
    waterLevelNAVD88?: number;
    rainfallInHr?: number;
    activeScenarios?: ScenarioId[];
  }): Promise<ImpactScorecardData> {
    const seq = ++latestUpdateSeq;
    const prevMode = currentFloodMode;
    const prevScenarios = currentActiveScenarios;

    if (next.floodMode !== undefined) currentFloodMode = next.floodMode;
    if (next.waterLevelNAVD88 !== undefined) currentWaterLevel = next.waterLevelNAVD88;
    if (next.rainfallInHr !== undefined) currentRainfall = next.rainfallInHr;
    if (next.activeScenarios !== undefined) currentActiveScenarios = [...next.activeScenarios];

    const scenariosChanged =
      next.activeScenarios !== undefined &&
      (prevScenarios.length !== currentActiveScenarios.length ||
        prevScenarios.some((s, idx) => s !== currentActiveScenarios[idx]));
    const modeChanged = prevMode !== currentFloodMode;

    const immediateScorecard = recomputeImpactAndTint();

    if (scenariosChanged || modeChanged) {
      let reachPair: ScenarioReachPair;
      if (currentFloodMode === "connected") {
        reachPair = await scenarios.setActiveScenarios(currentActiveScenarios);
        activeReachTown = reachPair.town;
        activeReachCore = reachPair.core;
      } else {
        // In MC-FRM mode keep marine sea surface masked to baseline coastal edge while showing MC-FRM overland depths
        const scReach = await scenarios.setActiveScenarios(currentActiveScenarios);
        activeReachTown = scReach.town;
        activeReachCore = scReach.core;
        reachPair = { town: reachBaseTown, core: reachBaseCore };
      }
      if (seq !== latestUpdateSeq) return lastScorecard;

      water.setMinReachGrids(reachPair.town, reachPair.core);
      water.setFloodMaskEnabled(true);
    }

    if (modeChanged || currentFloodMode !== "connected") {
      await syncOverlayTextures(currentFloodMode);
      if (seq !== latestUpdateSeq) return lastScorecard;
    }

    return immediateScorecard;
  }

  function buildTelemetry(
    baseReach: number,
    scMap: Record<ScenarioId | "all", number>,
    groundOrMinElev: number,
    mcfrm: [number, number, number],
    pitFt: number,
    femaZone: string | null,
    femaBfe?: number
  ): FloodAssetTelemetry {
    const isConnected = currentFloodMode === "connected";
    const W = currentWaterLevel;
    const mitReach = getEffectiveMinReach(baseReach, scMap, currentActiveScenarios);
    const livePondDepthFt =
      currentRainScale > 0 ? Number((pitFt * currentRainScale).toFixed(2)) : 0;
    const pondFlooded = livePondDepthFt >= POND_IMPACT_THRESHOLD_FT;

    let baselineFlooded = false;
    let mitigatedFlooded = false;
    let coastalDepthFt = 0;

    if (isConnected) {
      const baseC = baseReach <= W;
      const mitC = mitReach <= W;
      baselineFlooded = baseC || pondFlooded;
      mitigatedFlooded = mitC || pondFlooded;
      coastalDepthFt = mitC ? Math.max(0, W - groundOrMinElev) : 0;
    } else {
      const mcIdx =
        currentFloodMode === "mcfrm2030"
          ? 0
          : currentFloodMode === "mcfrm2050"
          ? 1
          : 2;
      coastalDepthFt = mcfrm[mcIdx];
      baselineFlooded = coastalDepthFt > 0 || pondFlooded;
      mitigatedFlooded = baselineFlooded;
    }

    return {
      floodMode: currentFloodMode,
      waterLevelNAVD88: W,
      rainfallInHr: currentRainfall,
      baselineMinReach: baseReach,
      mitigatedMinReach: mitReach,
      activeScenarios: [...currentActiveScenarios],
      coastalDepthFt,
      baselineFlooded,
      mitigatedFlooded,
      savedByBarrier:
        isConnected &&
        currentActiveScenarios.length > 0 &&
        baselineFlooded &&
        !mitigatedFlooded,
      mcfrm,
      pitFt,
      livePondDepthFt,
      femaZone,
      femaBfe,
    };
  }

  function getAssetTelemetry(
    id: string,
    kind: "building" | "road"
  ): FloodAssetTelemetry | null {
    if (kind === "building") {
      const b = bldgExpById.get(id);
      if (!b) return null;
      return buildTelemetry(
        b.minReach,
        b.scenarios,
        b.groundNavd88Ft,
        b.mcfrm,
        b.pitFt,
        b.femaZone,
        b.femaBfe
      );
    }
    const r = roadExpById.get(id);
    if (!r) return null;
    return buildTelemetry(
      r.minReach,
      r.scenarios,
      r.minElevFt,
      r.mcfrm,
      r.pitFt,
      r.femaZone,
      r.femaBfe
    );
  }

  // Register Inspector handlers for Adaptation Barriers & Town Roads
  inspector.registerHandler("adaptationBarrier", (payload, ctx) => {
    const spec = payload.customData as FloodScenarioSpec | undefined;
    if (!spec) return null;
    const lenFt = scenarios.getLengthFt(spec.id);
    const crestActive = convertElevation(spec.crestFt, ctx.datum);
    const crestMlw = convertElevation(spec.crestFt, "MLW");
    const isActive = currentActiveScenarios.includes(spec.id);

    // Compute live protection delta for this specific barrier at current connected surge
    const W = ctx.waterLevelNAVD88;
    let baseB = 0;
    let scB = 0;
    let baseV = 0;
    let scV = 0;
    for (const b of exposure.buildings) {
      if (b.minReach <= W) {
        baseB++;
        baseV += b.totalVal || 0;
      }
      if (b.scenarios[spec.id] <= W) {
        scB++;
        scV += b.totalVal || 0;
      }
    }
    let baseR = 0;
    let scR = 0;
    for (const r of exposure.roads) {
      if (r.minReach <= W) baseR += r.lengthFt;
      if (r.scenarios[spec.id] <= W) scR += r.lengthFt;
    }
    const savedB = Math.max(0, baseB - scB);
    const savedValM = Math.max(0, baseV - scV) / 1e6;
    const savedMi = Math.max(0, baseR - scR) / 5280.0;

    return {
      title: spec.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">Adaptation Project Status</div><span class="rating-pill" style="background:${isActive ? "#10b981" : "#64748b"}">${isActive ? "ACTIVE IN SIMULATION" : "INACTIVE"}</span></div>
        <div class="insp-row"><div class="insp-lbl">Design Crest Elevation</div><div><strong>${crestActive >= 0 ? "+" : ""}${crestActive.toFixed(1)} ft ${ctx.datum}</strong> &nbsp;(+${spec.crestFt.toFixed(1)} ft NAVD88 / +${crestMlw.toFixed(1)} ft MLW)</div></div>
        <div class="insp-row"><div class="insp-lbl">Alignment Length &amp; Footprint</div><div>${Math.round(lenFt).toLocaleString()} linear ft &nbsp;·&nbsp; ${spec.widthFt.toFixed(0)} ft berm/barrier width</div></div>
        <div class="insp-row"><div class="insp-lbl">Protection at Current Tide (+${W.toFixed(1)}' NAVD88)</div><div>Saves <strong>${savedB.toLocaleString()} buildings</strong> &nbsp;·&nbsp; <strong>$${savedValM.toFixed(1)}M</strong> value &nbsp;·&nbsp; <strong>${savedMi.toFixed(2)} mi</strong> roads</div></div>
        <div class="insp-row"><div class="insp-lbl">Engineering Scope</div><div>${spec.description}</div></div>
      `,
    };
  });

  inspector.registerHandler("townRoad", (payload, ctx) => {
    const seg =
      (payload.customData as RoadSegment | undefined) ??
      roadsAndCanopy.getRoadFromHit(payload.hitObject!, payload.faceIndex) ??
      null;
    if (!seg) return null;

    const tel = getAssetTelemetry(seg.id, "road");
    const minActive = convertElevation(seg.minElevFt, ctx.datum);
    const maxActive = convertElevation(seg.maxElevFt, ctx.datum);
    const [spE, spN] = payload.hitPoint
      ? townToStatePlane(payload.hitPoint.x, payload.hitPoint.z)
      : [0, 0];

    let statusHtml = `<span class="rating-pill" style="background:#22c55e">PASSABLE / DRY</span>`;
    if (tel?.mitigatedFlooded) {
      const d = Math.max(tel.coastalDepthFt, tel.livePondDepthFt);
      const col = d > 2.0 ? "#ef4444" : "#fb7185";
      statusHtml = `<span class="rating-pill" style="background:${col}">${d >= EGRESS_IMPASSABLE_DEPTH_FT ? "IMPASSABLE" : "SHALLOW WATER"} (${d.toFixed(1)}' depth)</span>`;
    } else if (tel?.savedByBarrier) {
      statusHtml = `<span class="rating-pill" style="background:#34d399">PROTECTED BY BARRIER (Baseline Reach +${tel.baselineMinReach.toFixed(1)}' → +${tel.mitigatedMinReach.toFixed(1)}')</span>`;
    }

    const expRow = exposure.roads.find((r) => r.id === seg.id);
    const femaTxt = tel?.femaZone
      ? `Zone ${tel.femaZone}${tel.femaBfe !== undefined ? ` (BFE +${tel.femaBfe.toFixed(1)}' NAVD88)` : ""}`
      : "Zone X (Outside 1% SFHA)";
    const tagTxt = expRow?.tags.length
      ? expRow.tags.map((t) => t.replace("_", " ").toUpperCase()).join(" · ")
      : "Local Street";

    return {
      title: seg.name || `Road Segment ${seg.id}`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Corridor Flood Status</div>${statusHtml}</div>
        <div class="insp-row"><div class="insp-lbl">Road Class &amp; Egress Corridor</div><div><strong>${seg.cls.toUpperCase()}</strong> &nbsp;·&nbsp; ${tagTxt}</div></div>
        <div class="insp-row"><div class="insp-lbl">Geometry &amp; Grade</div><div>${Math.round(seg.lengthFt).toLocaleString()} ft length · ${seg.widthFt.toFixed(0)}' width<br>Grade ${minActive >= 0 ? "+" : ""}${minActive.toFixed(1)}' to ${maxActive >= 0 ? "+" : ""}${maxActive.toFixed(1)}' ${ctx.datum} (${seg.minElevFt.toFixed(1)}'–${seg.maxElevFt.toFixed(1)}' NAVD88)</div></div>
        <div class="insp-row"><div class="insp-lbl">MC-FRM 1% Flood Depths</div><div>2030: <strong>${tel ? tel.mcfrm[0].toFixed(1) : "0.0"}'</strong> &nbsp;·&nbsp; 2050: <strong>${tel ? tel.mcfrm[1].toFixed(1) : "0.0"}'</strong> &nbsp;·&nbsp; 2070: <strong>${tel ? tel.mcfrm[2].toFixed(1) : "0.0"}'</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">FEMA NFHL Zone &amp; Drainage</div><div><strong>${femaTxt}</strong><br>Compound Pit Max: ${tel ? tel.pitFt.toFixed(1) : "0.0"}' ${tel && tel.livePondDepthFt > 0 ? `(Live Ponding ${tel.livePondDepthFt.toFixed(1)}')` : ""}</div></div>
        ${payload.hitPoint ? `<div class="insp-row"><div class="insp-lbl">Coordinates (EPSG:2249)</div><div>E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</div></div>` : ""}
      `,
    };
  });

  function samplePointExposure(x: number, z: number): PointExposureSample {
    const groundNavd88Ft = sampleDemElevationNAVD88(x, z);
    const inCore =
      x >= coreSpec.xMin &&
      x <= coreSpec.xMax &&
      z >= coreSpec.zMin &&
      z <= coreSpec.zMax;
    const spec = inCore ? coreSpec : townSpec;
    const ix = Math.max(0, Math.min(spec.nx - 1, Math.floor((x - spec.xMin) / spec.dx)));
    const iz = Math.max(0, Math.min(spec.nz - 1, Math.floor((z - spec.zMin) / spec.dz)));
    const cellIdx = iz * spec.nx + ix;

    const baseGrid = inCore ? reachBaseCore : reachBaseTown;
    const mitGrid = inCore ? activeReachCore : activeReachTown;
    const pitGrid = inCore ? pitsCore : pitsTown;
    const overlayBytes = inCore ? overlayCoreBytes : overlayTownBytes;

    const baselineMinReachFt = baseGrid[cellIdx] * scaleI16;
    const mitigatedMinReachFt = mitGrid[cellIdx] * scaleI16;
    const pitMaxFt = pitGrid[cellIdx] * 0.1;
    const livePondDepthFt = currentRainScale > 0 ? pitMaxFt * currentRainScale : 0;
    const isConnected = currentFloodMode === "connected";
    const W = currentWaterLevel;

    const mcByte = overlayBytes[cellIdx * 4];
    const mcOpen = overlayBytes[cellIdx * 4 + 1] > 128;
    const mcfrmActiveDepthFt =
      currentFloodMode === "connected"
        ? 0
        : mcOpen
        ? Math.max(0, MCFRM_OPEN_SEA_LEVEL_NAVD88[currentFloodMode] - groundNavd88Ft)
        : mcByte * 0.1;

    const liveCoastalDepthFt = isConnected
      ? mitigatedMinReachFt <= W
        ? Math.max(0, W - groundNavd88Ft)
        : 0
      : mcfrmActiveDepthFt;

    const baseFlooded = isConnected
      ? baselineMinReachFt <= W || livePondDepthFt >= POND_IMPACT_THRESHOLD_FT
      : mcfrmActiveDepthFt > 0 || livePondDepthFt >= POND_IMPACT_THRESHOLD_FT;
    const flooded = isConnected
      ? mitigatedMinReachFt <= W || livePondDepthFt >= POND_IMPACT_THRESHOLD_FT
      : mcfrmActiveDepthFt > 0 || livePondDepthFt >= POND_IMPACT_THRESHOLD_FT;

    let femaZone: string | null = null;
    let femaBfe: number | null = null;
    if (indexedFemaZones.length > 0) {
      const pri: Record<string, number> = { VE: 3, AO: 2, AH: 2, AE: 1 };
      let bestP = 0;
      for (let i = 0; i < indexedFemaZones.length; i++) {
        const fz = indexedFemaZones[i];
        if (x < fz.xMin || x > fz.xMax || z < fz.zMin || z > fz.zMax) continue;
        if (!pointInRingXZ(x, z, fz.rings[0])) continue;
        let inHole = false;
        for (let h = 1; h < fz.rings.length; h++) {
          if (pointInRingXZ(x, z, fz.rings[h])) {
            inHole = true;
            break;
          }
        }
        if (inHole) continue;
        const p = pri[fz.zone] || 1;
        if (p > bestP || (p === bestP && (fz.bfe ?? -999) > (femaBfe ?? -999))) {
          bestP = p;
          femaZone = fz.zone;
          femaBfe = fz.bfe;
        }
      }
    } else {
      void ensureFemaZonesLoaded();
    }

    return {
      groundNavd88Ft,
      baselineMinReachFt,
      mitigatedMinReachFt,
      liveCoastalDepthFt,
      livePondDepthFt,
      flooded,
      savedByBarrier:
        isConnected && currentActiveScenarios.length > 0 && baseFlooded && !flooded,
      femaZone,
      femaBfe,
      mcfrmActiveDepthFt,
      pitMaxFt,
    };
  }

  function onFloodChange(cb: (data: ImpactScorecardData) => void): () => void {
    floodChangeListeners.add(cb);
    return () => floodChangeListeners.delete(cb);
  }

  // Initial computation at startup water level
  recomputeImpactAndTint();

  return {
    manifest,
    exposure,
    scenarios,
    femaGroup,
    overlayGroup,
    getState: () => ({
      floodMode: currentFloodMode,
      waterLevelNAVD88: currentWaterLevel,
      rainfallInHr: currentRainfall,
      activeScenarios: [...currentActiveScenarios],
    }),
    getLastScorecard: () => lastScorecard,
    setFloodState,
    setFemaZonesVisible,
    ensureFemaZonesLoaded,
    getAssetTelemetry,
    getBuildingTelemetry: (b) => getAssetTelemetry(b.id, "building"),
    getRoadTelemetry: (r) => getAssetTelemetry(r.id, "road"),
    sampleDemElevationNAVD88,
    samplePointExposure,
    onFloodChange,
  };
}
