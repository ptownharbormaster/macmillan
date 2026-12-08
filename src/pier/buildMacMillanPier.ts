import * as THREE from "three";
import {
  NAVD88_IN_MLW,
  PIER_ROT_Y,
  S0,
  approxStation,
  pierPoint,
  pierWestEdge,
  townXZToPierLocal,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { PierTextures } from "../core/textures";
import type {
  ClickableUserData,
  ConditionMeshEntry,
  PierData,
  PierLayerKey,
  TideDynamicItem,
} from "../core/types";
import type { LabelManager } from "../ui/labels";

export const CCS_BATHY_OFFSET_FT = 0.2;

export type PierSurfaceZone =
  | "approach"
  | "bumpout"
  | "main"
  | "thead"
  | "north_finger"
  | "south_finger"
  | "mac16"
  | "attenuator"
  | "north_marina"
  | "south_marina"
  | "ferry_barge"
  | "harbormaster_float"
  | "mac16_floats"
  | "west_float"
  | "off_pier";

export interface PierSurfaceSample {
  onPier: boolean;
  isFloat: boolean;
  zone: PierSurfaceZone;
  deckMlwFt: number;
  underDeckMlwFt: number;
  headingRad: number;
  floatGroupId: string | null;
  pierLocalXZ: [number, number];
}

export interface MacMillanPierBuild {
  pierRoot: THREE.Group;
  pierInner: THREE.Group;
  shoreRoot: THREE.Group;
  ccsBathyMesh: THREE.Mesh | null;
  ccsBathyTurboColors: Float32Array | null;
  ccsBathyNaturalColors: Float32Array | null;
  clickableObjects: THREE.Object3D[];
  deckMaterials: THREE.MeshStandardMaterial[];
  conditionMeshes: ConditionMeshEntry[];
  tideDynamic: TideDynamicItem[];
  nightLights: THREE.PointLight[];
  floatGroups: Record<string, THREE.Group>;
  sampleBathyLocalMlw: (xp: number, zp: number) => number;
  sampleBathyTownNavd88: (xTown: number, zTown: number) => number;
  samplePierSurface: (xTown: number, zTown: number) => PierSurfaceSample;
  updateWaterAndFloats: (waterNAVD88: number) => void;
}

const CCS_TURBO_STOPS: Array<[number, THREE.Color]> = (
  [
    [0.0, 0x30123b],
    [0.1, 0x4455c4],
    [0.22, 0x4390fe],
    [0.35, 0x1fc9dd],
    [0.48, 0x2aefa1],
    [0.6, 0x7eff55],
    [0.72, 0xc2f234],
    [0.82, 0xf2c93a],
    [0.91, 0xfe8f29],
    [0.96, 0xe94d0d],
    [1.0, 0xbd2002],
  ] as Array<[number, number]>
).map(([t, hex]) => [t, new THREE.Color(hex)]);

function sampleTurbo(mlwFt: number, outColor: THREE.Color): THREE.Color {
  const t = Math.max(0, Math.min(1, (mlwFt - -22.0) / 24.0));
  for (let i = 0; i < CCS_TURBO_STOPS.length - 1; i++) {
    const [t0, c0] = CCS_TURBO_STOPS[i];
    const [t1, c1] = CCS_TURBO_STOPS[i + 1];
    if (t >= t0 && t <= t1) {
      const u = (t - t0) / (t1 - t0);
      outColor.copy(c0).lerp(c1, u);
      break;
    }
  }
  const mod = Math.abs(((mlwFt % 2) + 2) % 2);
  if (mod < 0.22 || mod > 1.78) outColor.multiplyScalar(0.62);
  return outColor;
}

function makeQuadPrism(
  pts0: [[number, number], [number, number]],
  pts1: [[number, number], [number, number]],
  yBot: number,
  yTop: number,
  mat: THREE.Material,
  cast = true
): THREE.Mesh {
  let [a0, b0] = pts0;
  let [a1, b1] = pts1;
  const crossY = (a1[1] - a0[1]) * (b1[0] - a0[0]) - (a1[0] - a0[0]) * (b1[1] - a0[1]);
  if (crossY < 0) {
    [a0, b0] = [b0, a0];
    [a1, b1] = [b1, a1];
  }
  const pos = [
    a0[0], yTop, a0[1], a1[0], yTop, a1[1], b1[0], yTop, b1[1],
    a0[0], yTop, a0[1], b1[0], yTop, b1[1], b0[0], yTop, b0[1],

    a0[0], yBot, a0[1], b1[0], yBot, b1[1], a1[0], yBot, a1[1],
    a0[0], yBot, a0[1], b0[0], yBot, b0[1], b1[0], yBot, b1[1],

    a0[0], yBot, a0[1], a1[0], yBot, a1[1], a1[0], yTop, a1[1],
    a0[0], yBot, a0[1], a1[0], yTop, a1[1], a0[0], yTop, a0[1],

    b0[0], yBot, b0[1], b1[0], yTop, b1[1], b1[0], yBot, b1[1],
    b0[0], yBot, b0[1], b0[0], yTop, b0[1], b1[0], yTop, b1[1],

    a0[0], yBot, a0[1], a0[0], yTop, a0[1], b0[0], yTop, b0[1],
    a0[0], yBot, a0[1], b0[0], yTop, b0[1], b0[0], yBot, b0[1],

    a1[0], yBot, a1[1], b1[0], yTop, b1[1], a1[0], yTop, a1[1],
    a1[0], yBot, a1[1], b1[0], yBot, b1[1], b1[0], yTop, b1[1],
  ];
  const len = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]) / 30;
  const uvs: number[] = [];
  for (let i = 0; i < 6; i++) {
    uvs.push(0, 0, 0, len, 1, len, 0, 0, 1, len, 1, 0);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = cast;
  m.receiveShadow = true;
  return m;
}

function addInstancedCyls(
  targetGroup: THREE.Group,
  list: Array<[number, number, number, number]>,
  radius: number,
  color: number,
  roughness = 0.75,
  segs = 10,
  metalness = 0.0
): THREE.InstancedMesh | null {
  if (!list.length) return null;
  const geo = new THREE.CylinderGeometry(radius, radius, 1, segs);
  const mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
  const im = new THREE.InstancedMesh(geo, mat, list.length);
  im.castShadow = true;
  im.receiveShadow = true;
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  list.forEach(([x, z, y0, y1], i) => {
    const h = Math.max(1.0, y1 - y0);
    pos.set(x, 0.5 * (y0 + y1), z);
    scl.set(1, h, 1);
    m4.compose(pos, q, scl);
    im.setMatrixAt(i, m4);
  });
  im.instanceMatrix.needsUpdate = true;
  targetGroup.add(im);
  return im;
}

function addInstancedVariableCyls(
  targetGroup: THREE.Group,
  list: Array<[number, number, number, number, number]>,
  color: number,
  roughness = 0.75,
  metalness = 0.0,
  segs = 12,
  topRadiusRatio = 1.0
): THREE.InstancedMesh | null {
  if (!list.length) return null;
  const geo = new THREE.CylinderGeometry(topRadiusRatio, 1, 1, segs);
  const mat = new THREE.MeshStandardMaterial({ color, roughness, metalness });
  const im = new THREE.InstancedMesh(geo, mat, list.length);
  im.castShadow = true;
  im.receiveShadow = true;
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  list.forEach(([x, z, y0, y1, r], i) => {
    const h = Math.max(1.0, y1 - y0);
    pos.set(x, 0.5 * (y0 + y1), z);
    scl.set(r, h, r);
    m4.compose(pos, q, scl);
    im.setMatrixAt(i, m4);
  });
  im.instanceMatrix.needsUpdate = true;
  targetGroup.add(im);
  return im;
}

function addInstancedDomeCaps(
  targetGroup: THREE.Group,
  list: Array<[number, number, number, number]>, // [x, y, z, radius]
  color: number,
  roughness = 0.4
): THREE.InstancedMesh | null {
  if (!list.length) return null;
  const geo = new THREE.SphereGeometry(1, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.5);
  const mat = new THREE.MeshStandardMaterial({ color, roughness });
  const im = new THREE.InstancedMesh(geo, mat, list.length);
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  list.forEach(([x, y, z, r], i) => {
    pos.set(x, y, z);
    scl.set(r, r, r);
    m4.compose(pos, q, scl);
    im.setMatrixAt(i, m4);
  });
  im.instanceMatrix.needsUpdate = true;
  targetGroup.add(im);
  return im;
}

function makeArticulatedGangway(
  px: number,
  py: number,
  pz: number,
  fx: number,
  fz: number,
  _floatFreeboard: number,
  width = 4.5
): { group: THREE.Group; gangLen: number; horizLen: number; update: (floatTopY: number) => void } {
  const dx = fx - px;
  const dz = fz - pz;
  const horizLen = Math.hypot(dx, dz);
  const yaw = Math.atan2(dx, dz);
  const gangLen = Math.hypot(horizLen, 8.0);

  const group = new THREE.Group();
  group.position.set(px, py, pz);
  group.rotation.y = yaw;

  const pivot = new THREE.Group();
  group.add(pivot);

  const matAlum = new THREE.MeshStandardMaterial({
    color: 0xd1d5db,
    metalness: 0.65,
    roughness: 0.35,
  });
  const matDeck = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    metalness: 0.3,
    roughness: 0.6,
  });

  const deck = new THREE.Mesh(new THREE.BoxGeometry(width, 0.35, gangLen), matDeck);
  deck.position.set(0, 0, gangLen * 0.5);
  deck.castShadow = true;
  pivot.add(deck);

  [-width * 0.48, width * 0.48].forEach((rx) => {
    const topRail = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.25, gangLen), matAlum);
    topRail.position.set(rx, 3.4, gangLen * 0.5);
    pivot.add(topRail);
    for (let s = 2; s < gangLen; s += 5) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.2, 3.4, 0.2), matAlum);
      post.position.set(rx, 1.7, s);
      pivot.add(post);
    }
  });

  return {
    group,
    gangLen,
    horizLen,
    update(floatTopY: number) {
      const dy = floatTopY - py;
      const dist = Math.max(horizLen, 10);
      pivot.rotation.x = Math.atan2(-dy, dist);
    },
  };
}

function makeGablePrism(
  wx: number,
  hy: number,
  dz: number,
  ridgeAlongZ: boolean,
  roofMat: THREE.Material,
  gableMat: THREE.Material
): THREE.Group {
  const a = ridgeAlongZ ? wx : dz;
  const b = ridgeAlongZ ? dz : wx;
  const hx = a * 0.5;
  const hz = b * 0.5;
  const slopePos = [
    -hx, 0, -hz, -hx, 0, hz, 0, hy, hz,
    -hx, 0, -hz, 0, hy, hz, 0, hy, -hz,
    hx, 0, hz, hx, 0, -hz, 0, hy, -hz,
    hx, 0, hz, 0, hy, -hz, 0, hy, hz,
    -hx, 0, -hz, hx, 0, -hz, hx, 0, hz,
    -hx, 0, -hz, hx, 0, hz, -hx, 0, hz,
  ];
  const gablePos = [
    -hx, 0, hz, hx, 0, hz, 0, hy, hz,
    hx, 0, -hz, -hx, 0, -hz, 0, hy, -hz,
  ];
  const slopeUvs = [
    0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1,
  ];
  const gableUvs = [0, 0, 1, 0, 0.5, 1, 0, 0, 1, 0, 0.5, 1];
  const grp = new THREE.Group();

  const gSlope = new THREE.BufferGeometry();
  gSlope.setAttribute("position", new THREE.Float32BufferAttribute(slopePos, 3));
  gSlope.setAttribute("uv", new THREE.Float32BufferAttribute(slopeUvs, 2));
  gSlope.computeVertexNormals();
  const mSlope = new THREE.Mesh(gSlope, roofMat);
  mSlope.castShadow = true;
  mSlope.receiveShadow = true;
  grp.add(mSlope);

  const gGable = new THREE.BufferGeometry();
  gGable.setAttribute("position", new THREE.Float32BufferAttribute(gablePos, 3));
  gGable.setAttribute("uv", new THREE.Float32BufferAttribute(gableUvs, 2));
  gGable.computeVertexNormals();
  const mGable = new THREE.Mesh(gGable, gableMat);
  mGable.castShadow = true;
  mGable.receiveShadow = true;
  grp.add(mGable);

  if (!ridgeAlongZ) grp.rotation.y = Math.PI / 2;
  return grp;
}

function distToSegment2D(
  px: number,
  pz: number,
  a: [number, number],
  b: [number, number]
): number {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= 1e-9) return Math.hypot(px - a[0], pz - a[1]);
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (pz - a[1]) * dz) / lenSq));
  const cx = a[0] + t * dx;
  const cz = a[1] + t * dz;
  return Math.hypot(px - cx, pz - cz);
}

export function buildMacMillanPier(
  sceneCtx: SceneContext,
  pierData: PierData,
  textures: PierTextures,
  labels: LabelManager
): MacMillanPierBuild {
  const { scene, layers } = sceneCtx;
  const curve = pierData.meta.curve;

  // Canonical Hero Insert Transform:
  // pierRoot @ (0, 0, 0), rotation.y = Math.PI - AZ_RAD (+0.8865836 rad)
  // pierInner @ (0, -4.95, -291.05), meshes inside pierInner in pier-local (x_p, y_mlw, z_p)
  const pierRoot = new THREE.Group();
  pierRoot.name = "macmillan-pier-root";
  pierRoot.rotation.y = PIER_ROT_Y;

  const pierInner = new THREE.Group();
  pierInner.name = "macmillan-pier-inner";
  pierInner.position.set(0, -NAVD88_IN_MLW, -S0);
  pierRoot.add(pierInner);
  scene.add(pierRoot);

  const layerOrder: Array<[PierLayerKey, boolean]> = [
    ["pierDeck", true],
    ["substructure", true],
    ["fingers", true],
    ["marina", true],
    ["westFloats", true],
    ["watersheet", true],
    ["buildings", true],
    ["ferry", true],
    ["utilities", true],
    ["vessels", true],
    ["ccsBathy", true],
    ["ccsVectors", false],
    ["modernization", false],
  ];

  const layerGroups = {} as Record<PierLayerKey, THREE.Group>;
  for (const [key, defaultVisible] of layerOrder) {
    const grp = new THREE.Group();
    layers.registerLayer(key, grp, defaultVisible);
    pierInner.add(grp);
    layerGroups[key] = grp;
  }

  // Mount Town Terrain & Coastal Context in Canonical Town World Space
  const shoreRoot = new THREE.Group();
  shoreRoot.name = "town-shore-context";
  layers.registerLayer("shore", shoreRoot, true);
  scene.add(shoreRoot);
  layerGroups.shore = shoreRoot;

  const clickableObjects: THREE.Object3D[] = [];
  const deckMaterials: THREE.MeshStandardMaterial[] = [];
  const conditionMeshes: ConditionMeshEntry[] = [];
  const tideDynamic: TideDynamicItem[] = [];
  const nightLights: THREE.PointLight[] = [];
  const floatGroups: Record<string, THREE.Group> = {};
  const westFloatBounds: Array<{
    space: string;
    pxFloat: number;
    pzFloat: number;
    halfLen: number;
    halfWid: number;
    heading: number;
  }> = [];

  function registerClick(obj: THREE.Object3D, inspKey: string, customData: unknown = null): void {
    const ud = obj.userData as ClickableUserData;
    ud.inspKey = inspKey;
    if (customData !== null) ud.customData = customData;
    clickableObjects.push(obj);
  }

  function registerCondition(mesh: THREE.Mesh, ratingColor: number): void {
    conditionMeshes.push({ mesh, origMat: mesh.material, ratingColor });
  }

  // Decode high-res 6-ft CCS 2025 raw sonar grid (Int16 * 0.01 ft MLW, -32768 = nodata)
  const ccsRawGrid: Int16Array | null = (() => {
    const cb = pierData.ccsBathy;
    if (!cb || !cb.b64) return null;
    const bin = atob(cb.b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dv = new DataView(bytes.buffer);
    const arr = new Int16Array(cb.nx * cb.nz);
    for (let i = 0; i < arr.length; i++) arr[i] = dv.getInt16(i * 2, true);
    return arr;
  })();

  function sampleBathyLocalMlw(xp: number, zp: number): number {
    const cb = pierData.ccsBathy;
    if (
      ccsRawGrid &&
      cb &&
      xp >= cb.xMin &&
      xp <= cb.xMax &&
      zp >= cb.zMin &&
      zp <= cb.zMax
    ) {
      const fx = (xp - cb.xMin) / cb.dx;
      const fz = (zp - cb.zMin) / cb.dz;
      const ix = Math.max(0, Math.min(cb.nx - 2, Math.floor(fx)));
      const iz = Math.max(0, Math.min(cb.nz - 2, Math.floor(fz)));
      const i00 = ccsRawGrid[iz * cb.nx + ix];
      const i10 = ccsRawGrid[iz * cb.nx + ix + 1];
      const i01 = ccsRawGrid[(iz + 1) * cb.nx + ix];
      const i11 = ccsRawGrid[(iz + 1) * cb.nx + ix + 1];
      if (
        i00 !== cb.nodata &&
        i10 !== cb.nodata &&
        i01 !== cb.nodata &&
        i11 !== cb.nodata
      ) {
        const tx = fx - ix;
        const tz = fz - iz;
        const v =
          (i00 * (1 - tx) + i10 * tx) * (1 - tz) +
          (i01 * (1 - tx) + i11 * tx) * tz;
        return v * cb.scale;
      }
    }
    const b = pierData.bathymetry;
    const fx = (xp - b.xMin) / b.dx;
    const fz = (zp - b.zMin) / b.dz;
    const ix = Math.max(0, Math.min(b.nx - 2, Math.floor(fx)));
    const iz = Math.max(0, Math.min(b.nz - 2, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - ix));
    const tz = Math.max(0, Math.min(1, fz - iz));
    const v00 = b.values[iz * b.nx + ix];
    const v10 = b.values[iz * b.nx + ix + 1];
    const v01 = b.values[(iz + 1) * b.nx + ix];
    const v11 = b.values[(iz + 1) * b.nx + ix + 1];
    return (v00 * (1 - tx) + v10 * tx) * (1 - tz) + (v01 * (1 - tx) + v11 * tx) * tz;
  }

  function sampleBathyTownNavd88(xTown: number, zTown: number): number {
    const [xp, zp] = townXZToPierLocal(xTown, zTown);
    return sampleBathyLocalMlw(xp, zp) - NAVD88_IN_MLW;
  }

  // -------------------------------------------------------------------------
  // 1. High-Res CCS 2025 50cm Bathymetry + Vectors (Placeholder Phase 0 shore
  //    geometry removed; Town Terrain & Coastal Structures stream into `shore`)
  // -------------------------------------------------------------------------
  let ccsBathyMesh: THREE.Mesh | null = null;
  let ccsBathyTurboColors: Float32Array | null = null;
  let ccsBathyNaturalColors: Float32Array | null = null;

  {
    // CCS 2025 50cm High-Res Bathymetry Layer
    const cb = pierData.ccsBathy;
    if (cb && ccsRawGrid) {
      const cnx = cb.nx;
      const cnz = cb.nz;
      const cPos = new Float32Array(cnx * cnz * 3);
      ccsBathyTurboColors = new Float32Array(cnx * cnz * 3);
      ccsBathyNaturalColors = new Float32Array(cnx * cnz * 3);
      const cIdx: number[] = [];
      const colTmp = new THREE.Color();

      for (let iz = 0; iz < cnz; iz++) {
        const z = cb.zMin + iz * cb.dz;
        for (let ix = 0; ix < cnx; ix++) {
          const x = cb.xMin + ix * cb.dx;
          const k = iz * cnx + ix;
          const raw = ccsRawGrid[k];
          const y = raw === cb.nodata ? -10.0 : raw * cb.scale + CCS_BATHY_OFFSET_FT;
          cPos[k * 3] = x;
          cPos[k * 3 + 1] = y;
          cPos[k * 3 + 2] = z;

          if (raw !== cb.nodata) {
            const yTrue = raw * cb.scale;
            sampleTurbo(yTrue, colTmp);
            ccsBathyTurboColors[k * 3] = colTmp.r;
            ccsBathyTurboColors[k * 3 + 1] = colTmp.g;
            ccsBathyTurboColors[k * 3 + 2] = colTmp.b;

            const cNat = new THREE.Color();
            if (yTrue > -2.0) cNat.setHex(0x9a8f6a);
            else if (yTrue > -6.0) cNat.setHex(0x2d7a72);
            else if (yTrue > -11.0) cNat.setHex(0x165e6f);
            else if (yTrue > -16.0) cNat.setHex(0x0f4057);
            else cNat.setHex(0x0a283c);
            const mod = Math.abs(((yTrue % 2) + 2) % 2);
            if (mod < 0.18 || mod > 1.82) cNat.multiplyScalar(0.84);
            ccsBathyNaturalColors[k * 3] = cNat.r;
            ccsBathyNaturalColors[k * 3 + 1] = cNat.g;
            ccsBathyNaturalColors[k * 3 + 2] = cNat.b;
          }
        }
      }

      for (let iz = 0; iz < cnz - 1; iz++) {
        for (let ix = 0; ix < cnx - 1; ix++) {
          const a = iz * cnx + ix;
          const bb = a + 1;
          const c = a + cnx;
          const d = c + 1;
          if (
            ccsRawGrid[a] !== cb.nodata &&
            ccsRawGrid[bb] !== cb.nodata &&
            ccsRawGrid[c] !== cb.nodata &&
            ccsRawGrid[d] !== cb.nodata
          ) {
            cIdx.push(a, c, d, a, d, bb);
          }
        }
      }

      const cGeo = new THREE.BufferGeometry();
      cGeo.setAttribute("position", new THREE.BufferAttribute(cPos, 3));
      cGeo.setAttribute(
        "color",
        new THREE.BufferAttribute(ccsBathyNaturalColors.slice(), 3)
      );
      cGeo.setIndex(cIdx);
      cGeo.computeVertexNormals();

      const cMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.85,
        metalness: 0.03,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      ccsBathyMesh = new THREE.Mesh(cGeo, cMat);
      ccsBathyMesh.receiveShadow = true;
      registerClick(ccsBathyMesh, "ccsBathy");
      layerGroups.ccsBathy.add(ccsBathyMesh);
    }

    // CCS 2025 Eelgrass Lines & Mooring/Sonar Targets
    const vecs = pierData.ccsVectors;
    if (vecs) {
      const eelMat = new THREE.LineBasicMaterial({ color: 0x22c55e, linewidth: 2 });
      (vecs.eelgrass || []).forEach((line) => {
        const pts = line.map(
          ([x, z]) => new THREE.Vector3(x, sampleBathyLocalMlw(x, z) + 0.45, z)
        );
        const lGeo = new THREE.BufferGeometry().setFromPoints(pts);
        layerGroups.ccsVectors.add(new THREE.Line(lGeo, eelMat));
      });

      const tGeo = new THREE.ConeGeometry(2.2, 4.5, 6);
      tGeo.rotateX(Math.PI);
      (vecs.targets || []).forEach((tg) => {
        const yBed = sampleBathyLocalMlw(tg.x, tg.z);
        const ucl = tg.uclass.toLowerCase();
        const col = ucl.includes("moor")
          ? 0xf59e0b
          : ucl.includes("wreck")
          ? 0xef4444
          : 0x38bdf8;
        const m = new THREE.Mesh(
          tGeo,
          new THREE.MeshStandardMaterial({ color: col, roughness: 0.5 })
        );
        m.position.set(tg.x, yBed + 2.8, tg.z);
        registerClick(m, "ccsTarget", tg);
        layerGroups.ccsVectors.add(m);
      });
    }
  }

  // -------------------------------------------------------------------------
  // 2. Fixed Pier Deck, Walkways, Roadway, Pile Caps & 70-Bent Substructure
  // -------------------------------------------------------------------------
  {
    const bents = pierData.bents;
    const matRoad = new THREE.MeshStandardMaterial({
      map: textures.asphalt,
      roughness: 0.85,
      transparent: true,
      opacity: 1,
    });
    const matConcDeck = new THREE.MeshStandardMaterial({
      map: textures.concrete,
      roughness: 0.82,
      transparent: true,
      opacity: 1,
    });
    const matWalkWood = new THREE.MeshStandardMaterial({
      map: textures.timber,
      roughness: 0.88,
      transparent: true,
      opacity: 1,
    });
    const matWalkZebra = new THREE.MeshStandardMaterial({
      map: textures.zebra,
      roughness: 0.82,
      transparent: true,
      opacity: 1,
    });
    const matCurb = new THREE.MeshStandardMaterial({ color: 0x5c4a38, roughness: 0.9 });
    const matCap = new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.85 });
    deckMaterials.push(matRoad, matConcDeck, matWalkWood, matWalkZebra);

    const segs: number[] = [];
    for (let s = 0; s < 1221.93; s += 20) segs.push(s);
    segs.push(1221.93);

    const zoneAt = (s: number) => {
      if (s >= 558 && s <= 684)
        return { w: 76, eastExtra: 20, el: 16.5, type: "bumpout", insp: "approach" };
      if (s >= 931)
        return { w: 81.67, eastExtra: 25.67, el: 16.53, type: "main", insp: "main" };
      return { w: 56, eastExtra: 0, el: 16.35, type: "approach", insp: "approach" };
    };

    for (let i = 0; i < segs.length - 1; i++) {
      const s0 = segs[i];
      const s1 = segs[i + 1];
      const sm = 0.5 * (s0 + s1);
      const zinfo = zoneAt(sm);

      const wwEnd = zinfo.type === "main" ? 14.0 : 23.0;
      const wwMat = zinfo.type === "main" && sm > 1005 ? matWalkZebra : matWalkWood;
      const mWW = makeQuadPrism(
        [pierPoint(s0, 0, curve), pierPoint(s0, wwEnd, curve)],
        [pierPoint(s1, 0, curve), pierPoint(s1, wwEnd, curve)],
        zinfo.el - 1.5,
        zinfo.el + 0.15,
        wwMat
      );
      registerClick(mWW, zinfo.insp);
      registerCondition(mWW, zinfo.type === "main" ? 0xeab308 : 0x22c55e);
      layerGroups.pierDeck.add(mWW);

      const r0 = zinfo.type === "main" ? (sm < 1015 ? 25 : 22) : 23.0;
      const r1 = r0 + 24.0;
      const mRd = makeQuadPrism(
        [pierPoint(s0, r0, curve), pierPoint(s0, r1, curve)],
        [pierPoint(s1, r0, curve), pierPoint(s1, r1, curve)],
        zinfo.el - 1.5,
        zinfo.el,
        matRoad
      );
      registerClick(mRd, zinfo.insp);
      registerCondition(mRd, zinfo.type === "main" ? 0xeab308 : 0x22c55e);
      layerGroups.pierDeck.add(mRd);

      const eStart = r1;
      const eEnd = zinfo.w;
      const eMat = zinfo.type === "approach" ? matWalkWood : matConcDeck;
      const mE = makeQuadPrism(
        [pierPoint(s0, eStart, curve), pierPoint(s0, eEnd, curve)],
        [pierPoint(s1, eStart, curve), pierPoint(s1, eEnd, curve)],
        zinfo.el - 1.5,
        zinfo.el + (zinfo.type === "approach" ? 0.15 : 0.05),
        eMat
      );
      registerClick(mE, zinfo.insp);
      registerCondition(mE, zinfo.type === "main" ? 0xeab308 : 0x22c55e);
      layerGroups.pierDeck.add(mE);

      const cW = makeQuadPrism(
        [pierPoint(s0, 0.2, curve), pierPoint(s0, 1.0, curve)],
        [pierPoint(s1, 0.2, curve), pierPoint(s1, 1.0, curve)],
        zinfo.el,
        zinfo.el + 0.85,
        matCurb,
        false
      );
      layerGroups.pierDeck.add(cW);
    }

    const tHead = new THREE.Mesh(new THREE.BoxGeometry(379.0, 2.0, 60.0), matConcDeck);
    tHead.position.set(177.0, 15.75, 1251.93);
    tHead.castShadow = true;
    tHead.receiveShadow = true;
    registerClick(tHead, "thead");
    registerCondition(tHead, 0xeab308);
    layerGroups.pierDeck.add(tHead);

    const ringGeo = new THREE.RingGeometry(24, 25.5, 48);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMesh = new THREE.Mesh(
      ringGeo,
      new THREE.MeshBasicMaterial({ color: 0xf1f5f9 })
    );
    ringMesh.position.set(42, 16.82, 1252);
    layerGroups.pierDeck.add(ringMesh);
    const centerDot = new THREE.Mesh(
      new THREE.CircleGeometry(7.5, 32),
      new THREE.MeshBasicMaterial({ color: 0xe2e8f0 })
    );
    centerDot.rotation.x = -Math.PI / 2;
    centerDot.position.set(42, 16.82, 1252);
    layerGroups.pierDeck.add(centerDot);

    const stripeMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
    for (let z = 1045; z <= 1185; z += 10) {
      const st = new THREE.Mesh(new THREE.BoxGeometry(16, 0.08, 0.4), stripeMat);
      st.position.set(72, 16.6, z);
      layerGroups.pierDeck.add(st);
    }

    const matYellowCurb = new THREE.MeshStandardMaterial({ color: 0xeab308, roughness: 0.7 });
    const tCurbS = new THREE.Mesh(new THREE.BoxGeometry(379, 0.9, 1.0), matYellowCurb);
    tCurbS.position.set(177, 17.2, 1281.4);
    layerGroups.pierDeck.add(tCurbS);
    const tCurbN = new THREE.Mesh(new THREE.BoxGeometry(285, 0.9, 1.0), matYellowCurb);
    tCurbN.position.set(224, 17.2, 1222.4);
    layerGroups.pierDeck.add(tCurbN);
    const tCurbE = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.9, 60), matYellowCurb);
    tCurbE.position.set(366.0, 17.2, 1251.93);
    layerGroups.pierDeck.add(tCurbE);

    const steelPositions: Array<[number, number, number, number]> = [];
    const jacketPositions: Array<[number, number, number, number]> = [];
    const fenderWoodPositions: Array<[number, number, number, number]> = [];
    const fenderUhmxPositions: Array<[number, number, number, number]> = [];

    for (const b of bents) {
      const [cx, cz] = pierPoint(b.s, b.width * 0.5, curve);
      const capH = b.deckEl - 1.5 - b.capBot;
      const cap = new THREE.Mesh(new THREE.BoxGeometry(b.width - 1.2, capH, 2.8), matCap);
      cap.position.set(cx, b.capBot + capH * 0.5, cz);
      cap.rotation.y = b.h;
      cap.castShadow = true;
      layerGroups.substructure.add(cap);

      for (const pe of b.pilesEast) {
        const [px, pz] = pierPoint(b.s, pe, curve);
        const sb = sampleBathyLocalMlw(px, pz);
        steelPositions.push([px, pz, sb - 2.0, b.capBot]);
        jacketPositions.push([px, pz, -2.0, b.capBot]);
      }

      if (b.s >= 300) {
        const [fwx, fwz] = pierPoint(b.s, -1.2, curve);
        fenderWoodPositions.push([
          fwx,
          fwz,
          sampleBathyLocalMlw(fwx, fwz) - 2,
          b.deckEl + 2.2,
        ]);
        if (b.zone === "main" || b.zone === "bumpout") {
          const [fex, fez] = pierPoint(b.s, b.width + 1.2, curve);
          fenderWoodPositions.push([
            fex,
            fez,
            sampleBathyLocalMlw(fex, fez) - 2,
            b.deckEl + 2.2,
          ]);
        }
      }
    }

    for (const tb of pierData.tBents) {
      const cap = new THREE.Mesh(new THREE.BoxGeometry(2.8, 2.8, 58.8), matCap);
      cap.position.set(tb.x, 13.7, 1251.93);
      cap.castShadow = true;
      layerGroups.substructure.add(cap);

      for (const pz of tb.pilesZ) {
        const sb = sampleBathyLocalMlw(tb.x, pz);
        steelPositions.push([tb.x, pz, sb - 2.0, 12.3]);
        jacketPositions.push([tb.x, pz, -2.0, 12.3]);
      }
    }

    for (let x = -8; x <= 362; x += 12) {
      fenderUhmxPositions.push([x - 1.0, 1283.4, -18.0, 19.5]);
      fenderUhmxPositions.push([x + 1.0, 1283.4, -18.0, 19.5]);
    }
    for (let x = 92; x <= 362; x += 12) {
      fenderWoodPositions.push([x - 0.8, 1220.6, -16.0, 19.2]);
      fenderWoodPositions.push([x + 0.8, 1220.6, -16.0, 19.2]);
    }

    [985, 1035, 1090, 1145].forEach((sz, idx) => {
      const sx = idx % 2 === 0 ? 22 : 58;
      const stabCap = new THREE.Mesh(new THREE.BoxGeometry(11, 2.6, 11), matCap);
      stabCap.position.set(sx, 10.6, sz);
      layerGroups.substructure.add(stabCap);
      for (let dx = -4; dx <= 4; dx += 4) {
        for (let dz = -4; dz <= 4; dz += 8) {
          steelPositions.push([sx + dx, sz + dz, -18.0, 9.5]);
        }
      }
    });

    addInstancedCyls(layerGroups.substructure, steelPositions, 0.56, 0x334155, 0.6);
    addInstancedCyls(layerGroups.substructure, jacketPositions, 0.72, 0x64748b, 0.85);
    addInstancedCyls(layerGroups.substructure, fenderWoodPositions, 0.55, 0x4b3b2c, 0.92);
    addInstancedCyls(layerGroups.substructure, fenderUhmxPositions, 0.62, 0x1e293b, 0.55);
  }

  // -------------------------------------------------------------------------
  // 3. East Fixed Finger Piers (North 270' & South 208') + Harbormaster Float
  //    (ALL bearing & fender piles converted to InstancedMesh)
  // -------------------------------------------------------------------------
  {
    const matFingerDeck = new THREE.MeshStandardMaterial({
      map: textures.concrete,
      roughness: 0.85,
    });
    const matCap = new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.85 });
    const matCurb = new THREE.MeshStandardMaterial({ color: 0x5c4a38, roughness: 0.9 });
    const fingerPilePositions: Array<[number, number, number, number]> = [];

    const makeFinger = (zCenter: number, lengthFt: number, inspKey: string) => {
      const grp = new THREE.Group();
      const xStart = 81.67;
      const deck = new THREE.Mesh(
        new THREE.BoxGeometry(lengthFt, 1.4, 14.0),
        matFingerDeck
      );
      deck.position.set(xStart + lengthFt * 0.5, 14.85, zCenter);
      deck.castShadow = true;
      deck.receiveShadow = true;
      registerClick(deck, inspKey);
      registerCondition(deck, 0xf97316);
      grp.add(deck);

      [-6.5, 6.5].forEach((dz) => {
        const cb = new THREE.Mesh(
          new THREE.BoxGeometry(lengthFt, 0.85, 0.85),
          matCurb
        );
        cb.position.set(xStart + lengthFt * 0.5, 15.9, zCenter + dz);
        grp.add(cb);
      });

      for (let dx = 12; dx <= lengthFt - 4; dx += 14) {
        const px = xStart + dx;
        const cap = new THREE.Mesh(new THREE.BoxGeometry(2.0, 2.2, 13.6), matCap);
        cap.position.set(px, 13.1, zCenter);
        grp.add(cap);
        [-5, 0, 5].forEach((dz) => {
          fingerPilePositions.push([px, zCenter + dz, -18.0, 14.0]);
        });
        [-7.8, 7.8].forEach((dz) => {
          fingerPilePositions.push([px, zCenter + dz, -14.0, 18.0]);
        });
      }
      layerGroups.fingers.add(grp);
    };

    makeFinger(948.0, 270.0, "northFinger");
    makeFinger(1108.0, 208.0, "southFinger");
    addInstancedCyls(layerGroups.fingers, fingerPilePositions, 0.5, 0x4b3b2c, 0.92, 8);

    const hmFloat = new THREE.Mesh(
      new THREE.BoxGeometry(45, 2.6, 10),
      new THREE.MeshStandardMaterial({ color: 0xa89f91, roughness: 0.85 })
    );
    hmFloat.position.set(100, 0.4, 895);
    hmFloat.castShadow = true;
    const hmFloatGrp = new THREE.Group();
    hmFloatGrp.add(hmFloat);
    layerGroups.fingers.add(hmFloatGrp);
    floatGroups.harbormaster_float = hmFloatGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        hmFloatGrp.position.y = wyMlw;
      },
    });
    const hmGW = makeArticulatedGangway(56, 16.4, 895, 79, 895, 1.4, 3.6);
    layerGroups.fingers.add(hmGW.group);
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        hmGW.update(wyMlw + 1.5);
      },
    });
  }

  // -------------------------------------------------------------------------
  // 4. 2019 East Floating Marina & 595' Bent Concrete Wave Attenuator
  //    (ALL mooring piles & caps converted to InstancedMesh)
  // -------------------------------------------------------------------------
  {
    const cp = pierData.controlPoints;
    const matConcFloat = new THREE.MeshStandardMaterial({
      map: textures.concrete,
      color: 0xcbd5e1,
      roughness: 0.78,
    });
    const matFingerWood = new THREE.MeshStandardMaterial({
      map: textures.timber,
      color: 0xb09e88,
      roughness: 0.85,
    });
    const matGantry = new THREE.MeshStandardMaterial({
      color: 0x9ca3af,
      metalness: 0.5,
      roughness: 0.4,
    });

    const marinaPileList: Array<[number, number, number, number, number]> = [];
    const marinaCapList: Array<[number, number, number, number]> = [];

    const addMooringPile = (x: number, z: number, r: number, cutoffY = 20.0) => {
      const botY = sampleBathyLocalMlw(x, z) - 4.0;
      marinaPileList.push([x, z, botY, cutoffY, r]);
      marinaCapList.push([x, cutoffY, z, r * 1.04]);
    };

    const offsetPt = (
      p0: [number, number],
      p1: [number, number],
      perpOffset: number,
      t: number
    ): [number, number] => {
      const dx = p1[0] - p0[0];
      const dz = p1[1] - p0[1];
      const L = Math.hypot(dx, dz);
      const nx = -dz / L;
      const nz = dx / L;
      return [p0[0] + dx * t + nx * perpOffset, p0[1] + dz * t + nz * perpOffset];
    };

    // Wave Attenuator (C -> D -> E)
    const attenFloatGrp = new THREE.Group();
    const a1 = makeQuadPrism(
      [offsetPt(cp.C, cp.D, -6.75, 0), offsetPt(cp.C, cp.D, 6.75, 0)],
      [offsetPt(cp.C, cp.D, -6.75, 1), offsetPt(cp.C, cp.D, 6.75, 1)],
      -3.8,
      2.2,
      matConcFloat
    );
    const a2 = makeQuadPrism(
      [offsetPt(cp.D, cp.E, -6.75, 0), offsetPt(cp.D, cp.E, 6.75, 0)],
      [offsetPt(cp.D, cp.E, -6.75, 1), offsetPt(cp.D, cp.E, 6.75, 1)],
      -3.8,
      2.2,
      matConcFloat
    );
    registerClick(a1, "waveAttenuator");
    registerCondition(a1, 0x22c55e);
    registerClick(a2, "waveAttenuator");
    registerCondition(a2, 0x22c55e);
    attenFloatGrp.add(a1, a2);
    layerGroups.marina.add(attenFloatGrp);
    floatGroups.attenuator = attenFloatGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        attenFloatGrp.position.y = wyMlw;
      },
    });

    for (let i = 0; i <= 5; i++) {
      const t = i / 5;
      addMooringPile(
        cp.C[0] + (cp.D[0] - cp.C[0]) * t,
        cp.C[1] + (cp.D[1] - cp.C[1]) * t,
        1.5,
        20.0
      );
    }
    for (let i = 1; i <= 12; i++) {
      const t = i / 12;
      addMooringPile(
        cp.D[0] + (cp.E[0] - cp.D[0]) * t,
        cp.D[1] + (cp.E[1] - cp.D[1]) * t,
        1.5,
        20.0
      );
    }

    // North Concrete Main Float (A -> B)
    const northFloatGrp = new THREE.Group();
    const nMain = makeQuadPrism(
      [offsetPt(cp.A, cp.B, -5, 0), offsetPt(cp.A, cp.B, 5, 0)],
      [offsetPt(cp.A, cp.B, -5, 1), offsetPt(cp.A, cp.B, 5, 1)],
      -2.3,
      1.7,
      matConcFloat
    );
    registerClick(nMain, "northDock");
    registerCondition(nMain, 0xeab308);
    northFloatGrp.add(nMain);

    const nDx = cp.B[0] - cp.A[0];
    const nDz = cp.B[1] - cp.A[1];
    const nLen = Math.hypot(nDx, nDz);
    const nUx = nDx / nLen;
    const nUz = nDz / nLen;
    const sPx = nUz;
    const sPz = -nUx;

    [56, 94, 132, 170, 208, 248].forEach((d) => {
      const bx = cp.A[0] + nUx * d;
      const bz = cp.A[1] + nUz * d;
      const f = makeQuadPrism(
        [
          [bx - nUx * 3, bz - nUz * 3],
          [bx + nUx * 3, bz + nUz * 3],
        ],
        [
          [bx - nUx * 3 + sPx * 40, bz - nUz * 3 + sPz * 40],
          [bx + nUx * 3 + sPx * 40, bz + nUz * 3 + sPz * 40],
        ],
        -1.5,
        1.3,
        matFingerWood
      );
      registerClick(f, "northDock");
      registerCondition(f, 0xeab308);
      northFloatGrp.add(f);
      addMooringPile(bx + sPx * 40, bz + sPz * 40, 0.67, 20.0);
    });

    [42, 106, 170, 234].forEach((d) => {
      const bx = cp.A[0] + nUx * d;
      const bz = cp.A[1] + nUz * d;
      const f = makeQuadPrism(
        [
          [bx - nUx * 2.5, bz - nUz * 2.5],
          [bx + nUx * 2.5, bz + nUz * 2.5],
        ],
        [
          [bx - nUx * 2.5 - sPx * 30, bz - nUz * 2.5 - sPz * 30],
          [bx + nUx * 2.5 - sPx * 30, bz + nUz * 2.5 - sPz * 30],
        ],
        -1.5,
        1.3,
        matFingerWood
      );
      registerClick(f, "northDock");
      registerCondition(f, 0xeab308);
      northFloatGrp.add(f);
      addMooringPile(bx - sPx * 30, bz - sPz * 30, 0.55, 20.0);
    });
    for (let d = 15; d <= 245; d += 34) {
      addMooringPile(cp.A[0] + nUx * d, cp.A[1] + nUz * d, 0.75, 20.0);
    }

    layers.getLayer("marina")!.add(northFloatGrp);
    floatGroups.north_marina = northFloatGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        northFloatGrp.position.y = wyMlw;
      },
    });

    const nGW = makeArticulatedGangway(
      76,
      16.5,
      598,
      cp.A[0] + nUx * 16,
      cp.A[1] + nUz * 16,
      1.7,
      5.0
    );
    layerGroups.marina.add(nGW.group);
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        nGW.update(wyMlw + 1.7);
      },
    });

    // South Concrete Main Float (H -> I) + Return Float (G -> F)
    const southFloatGrp = new THREE.Group();
    const sMain = makeQuadPrism(
      [offsetPt(cp.H, cp.I, -5, 0), offsetPt(cp.H, cp.I, 5, 0)],
      [offsetPt(cp.H, cp.I, -5, 1), offsetPt(cp.H, cp.I, 5, 1)],
      -2.3,
      1.7,
      matConcFloat
    );
    const sRet = makeQuadPrism(
      [offsetPt(cp.G, cp.F, -5, 0), offsetPt(cp.G, cp.F, 5, 0)],
      [offsetPt(cp.G, cp.F, -5, 1), offsetPt(cp.G, cp.F, 5, 1)],
      -2.3,
      1.7,
      matConcFloat
    );
    registerClick(sMain, "southDock");
    registerCondition(sMain, 0xeab308);
    registerClick(sRet, "southDock");
    registerCondition(sRet, 0xeab308);
    southFloatGrp.add(sMain, sRet);

    const sDx = cp.I[0] - cp.H[0];
    const sDz = cp.I[1] - cp.H[1];
    const sLen = Math.hypot(sDx, sDz);
    const sUx = sDx / sLen;
    const sUz = sDz / sLen;
    const ssPx = sUz;
    const ssPz = -sUx;

    [42, 82, 122, 162, 204, 248].forEach((d) => {
      const bx = cp.H[0] + sUx * d;
      const bz = cp.H[1] + sUz * d;
      const fn = makeQuadPrism(
        [
          [bx - sUx * 3, bz - sUz * 3],
          [bx + sUx * 3, bz + sUz * 3],
        ],
        [
          [bx - sUx * 3 - ssPx * 40, bz - sUz * 3 - ssPz * 40],
          [bx + sUx * 3 - ssPx * 40, bz + sUz * 3 - ssPz * 40],
        ],
        -1.5,
        1.3,
        matFingerWood
      );
      const fs = makeQuadPrism(
        [
          [bx - sUx * 3, bz - sUz * 3],
          [bx + sUx * 3, bz + sUz * 3],
        ],
        [
          [bx - sUx * 3 + ssPx * 40, bz - sUz * 3 + ssPz * 40],
          [bx + sUx * 3 + ssPx * 40, bz + sUz * 3 + ssPz * 40],
        ],
        -1.5,
        1.3,
        matFingerWood
      );
      registerClick(fn, "southDock");
      registerCondition(fn, 0xeab308);
      registerClick(fs, "southDock");
      registerCondition(fs, 0xeab308);
      southFloatGrp.add(fn, fs);
      addMooringPile(bx - ssPx * 40, bz - ssPz * 40, 0.67, 20.0);
      addMooringPile(bx + ssPx * 40, bz + ssPz * 40, 0.67, 20.0);
    });
    for (let d = 10; d <= 270; d += 35) {
      addMooringPile(cp.H[0] + sUx * d, cp.H[1] + sUz * d, 0.75, 20.0);
    }

    layerGroups.marina.add(southFloatGrp);
    floatGroups.south_marina = southFloatGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        southFloatGrp.position.y = wyMlw;
      },
    });

    const sGW = makeArticulatedGangway(64, 16.5, 682, cp.G[0], cp.G[1], 1.7, 5.0);
    layerGroups.marina.add(sGW.group);
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        sGW.update(wyMlw + 1.7);
      },
    });

    // Instanced seafoam green mooring piles & white hemispherical caps
    addInstancedVariableCyls(
      layerGroups.marina,
      marinaPileList,
      0x6ee7b7,
      0.42,
      0.22,
      12
    );
    addInstancedDomeCaps(layerGroups.marina, marinaCapList, 0xf8fafc, 0.4);

    // Gangway Gantry Frames
    [
      [76, 598],
      [64, 682],
    ].forEach(([gx, gz]) => {
      const p1 = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 28, 8), matGantry);
      p1.position.set(gx, 9, gz - 4);
      const p2 = p1.clone();
      p2.position.set(gx, 9, gz + 4);
      const beam = new THREE.Mesh(new THREE.BoxGeometry(2, 1.5, 10), matGantry);
      beam.position.set(gx, 22.5, gz);
      layerGroups.marina.add(p1, p2, beam);
    });
  }

  // -------------------------------------------------------------------------
  // 5. West Float Spaces (1W–10W) + 54' Watersheet & 10' Buffers
  // -------------------------------------------------------------------------
  {
    const matFloatWood = new THREE.MeshStandardMaterial({
      map: textures.timber,
      color: 0xa6947e,
      roughness: 0.88,
    });
    const matShack = new THREE.MeshStandardMaterial({ color: 0x78716c, roughness: 0.85 });
    const matBooth = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.7 });
    const matStripe = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
    const westPilePositions: Array<[number, number, number, number]> = [];

    pierData.westFloats.forEach((fs, idx) => {
      const pts = fs.poly;
      const shape = new THREE.Shape();
      shape.moveTo(pts[0][0], -pts[0][1]);
      for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], -pts[i][1]);
      shape.closePath();
      const sheetGeo = new THREE.ShapeGeometry(shape);
      sheetGeo.rotateX(-Math.PI / 2);
      const sheetMat = new THREE.MeshBasicMaterial({
        color: idx % 2 === 0 ? 0xfacc15 : 0x38bdf8,
        transparent: true,
        opacity: 0.14,
        side: THREE.DoubleSide,
        depthWrite: false,
      });
      const sheetMesh = new THREE.Mesh(sheetGeo, sheetMat);
      sheetMesh.renderOrder = 2;
      layerGroups.watersheet.add(sheetMesh);
      tideDynamic.push({
        onTide(_wyNavd, wyMlw) {
          sheetMesh.position.y = wyMlw + 0.18;
        },
      });

      const sFrom = S0 + fs.ch_from;
      const sTo = S0 + fs.ch_to;
      const sMid = S0 + fs.ch_mid;

      [sFrom, sTo].forEach((sStripe) => {
        const [sx0, sz0] = pierPoint(sStripe, 0.5, curve);
        const [sx1, sz1] = pierPoint(sStripe, 6.5, curve);
        const bar = makeQuadPrism(
          [
            [sx0, sz0 - 0.5],
            [sx0, sz0 + 0.5],
          ],
          [
            [sx1, sz1 - 0.5],
            [sx1, sz1 + 0.5],
          ],
          16.45,
          16.56,
          matStripe,
          false
        );
        layerGroups.watersheet.add(bar);
      });

      const fLen =
        fs.space === "8W"
          ? 56
          : ["4W", "5W", "6W", "7W"].includes(fs.space)
          ? 65
          : 52;
      const fWid = fs.space === "8W" ? 22 : 12;
      const [pxEdge, pzEdge] = pierPoint(sMid, 0, curve);
      const [pxFloat, pzFloat] = pierPoint(sMid, -(28 + fLen * 0.5), curve);
      const [, , heading] = pierWestEdge(sMid, curve);

      const fGrp = new THREE.Group();
      const dockMesh = new THREE.Mesh(
        new THREE.BoxGeometry(fLen, 2.2, fWid),
        matFloatWood
      );
      dockMesh.position.set(pxFloat, 0.4, pzFloat);
      dockMesh.rotation.y = heading;
      dockMesh.castShadow = true;
      dockMesh.receiveShadow = true;

      registerClick(dockMesh, "westFloat", fs);
      registerCondition(dockMesh, 0xeab308);
      fGrp.add(dockMesh);

      if (fs.space === "8W") {
        [-10, 10].forEach((dx) => {
          const sh = new THREE.Mesh(new THREE.BoxGeometry(14, 9, 10), matShack);
          sh.position.set(pxFloat + dx, 6.0, pzFloat);
          sh.castShadow = true;
          fGrp.add(sh);
        });
      }

      layerGroups.westFloats.add(fGrp);
      floatGroups[`west_${fs.space}`] = fGrp;
      westFloatBounds.push({
        space: fs.space,
        pxFloat,
        pzFloat,
        halfLen: fLen * 0.5 + 3,
        halfWid: fWid * 0.5 + 3,
        heading,
      });
      tideDynamic.push({
        onTide(_wyNavd, wyMlw) {
          fGrp.position.y = wyMlw;
        },
      });

      [-fLen * 0.42, fLen * 0.42].forEach((off) => {
        const mx = pxFloat + off * Math.cos(heading);
        const mz = pzFloat - off * Math.sin(heading);
        westPilePositions.push([mx, mz, -14.0, 20.0]);
      });

      const [gxEnd, gzEnd] = pierPoint(sMid, -28, curve);
      const gw = makeArticulatedGangway(pxEdge, 16.4, pzEdge, gxEnd, gzEnd, 1.4, 4.0);
      layerGroups.westFloats.add(gw.group);
      tideDynamic.push({
        onTide(_wyNavd, wyMlw) {
          gw.update(wyMlw + 1.4);
        },
      });

      if (idx < 9) {
        const [bx, bz] = pierPoint(sMid - 14, 15.5, curve);
        const booth = new THREE.Mesh(new THREE.BoxGeometry(7, 8.5, 6), matBooth);
        booth.position.set(bx, 20.7, bz);
        booth.rotation.y = heading;
        booth.castShadow = true;
        layerGroups.buildings.add(booth);
      }

      labels.addPierLabel(`${fs.space}`, pxFloat, 8, pzFloat, "float-space");
    });

    addInstancedCyls(layerGroups.westFloats, westPilePositions, 0.55, 0x3f3428, 0.9, 8);
  }

  // -------------------------------------------------------------------------
  // 6. Buildings: Harbormaster, 16 MacMillan Wharf (Instanced Piles!), Pavilion, Shelters & Sheds
  // -------------------------------------------------------------------------
  {
    const matTrim = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.7 });
    const matRed = new THREE.MeshStandardMaterial({
      map: textures.redSiding,
      roughness: 0.8,
    });
    const matCedar = new THREE.MeshStandardMaterial({
      map: textures.cedar,
      roughness: 0.88,
    });
    const matRoof = new THREE.MeshStandardMaterial({
      map: textures.roof,
      roughness: 0.85,
    });
    const matBlueRoof = new THREE.MeshStandardMaterial({
      color: 0x2563eb,
      roughness: 0.45,
      metalness: 0.25,
    });
    const matWhiteTent = new THREE.MeshStandardMaterial({
      color: 0xf8fafc,
      roughness: 0.65,
    });

    // Harbormaster Office & Public Restrooms
    const hmGrp = new THREE.Group();
    const hmFoundation = new THREE.Mesh(
      new THREE.BoxGeometry(22, 4.0, 52),
      new THREE.MeshStandardMaterial({ color: 0x9ca3af })
    );
    hmFoundation.position.set(69.5, 18.0, 992);
    const hmBody = new THREE.Mesh(new THREE.BoxGeometry(20, 10.5, 50), matRed);
    hmBody.position.set(69.5, 25.0, 992);
    hmBody.castShadow = true;
    const roofGeo = new THREE.ConeGeometry(16, 8.5, 4);
    roofGeo.rotateY(Math.PI / 4);
    const hmRoof = new THREE.Mesh(roofGeo, matRoof);
    hmRoof.scale.set(1.05, 1.0, 2.45);
    hmRoof.position.set(69.5, 34.4, 992);
    hmRoof.castShadow = true;
    hmGrp.add(hmFoundation, hmBody, hmRoof);
    registerClick(hmBody, "harbormaster");
    registerClick(hmRoof, "harbormaster");
    registerCondition(hmBody, 0xf97316);
    layerGroups.buildings.add(hmGrp);

    // 16 MacMillan Wharf Complex
    const m16Grp = new THREE.Group();
    const matM16Timber = new THREE.MeshStandardMaterial({
      map: textures.timber,
      roughness: 0.9,
    });
    const matM16Court = new THREE.MeshStandardMaterial({ color: 0xb5bcc4, roughness: 0.85 });
    const matM16East = new THREE.MeshStandardMaterial({
      map: textures.eastFacade16m,
      roughness: 0.78,
    });
    const matM16RedWall = new THREE.MeshStandardMaterial({
      map: textures.redSiding,
      roughness: 0.8,
    });
    const matM16CedarWin = new THREE.MeshStandardMaterial({
      map: textures.cedarWindows16m,
      roughness: 0.85,
    });
    const matM16Epdm = new THREE.MeshStandardMaterial({ color: 0x3b424c, roughness: 0.9 });
    const matM16Rail = new THREE.MeshStandardMaterial({ color: 0x7c7062, roughness: 0.9 });
    const matBollard = new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.5 });

    const m16Deck = new THREE.Mesh(new THREE.BoxGeometry(98, 2.0, 86), matM16Timber);
    m16Deck.position.set(-49, 14.8, 943);
    m16Deck.castShadow = true;
    m16Deck.receiveShadow = true;
    const m16Court = new THREE.Mesh(new THREE.BoxGeometry(44, 0.3, 28), matM16Court);
    m16Court.position.set(-22, 15.95, 972);
    m16Court.receiveShadow = true;
    m16Grp.add(m16Deck, m16Court);

    // Instanced 9x7 timber bearing pile forest beneath 16m wharf
    const m16BearingPiles: Array<[number, number, number, number, number]> = [];
    for (let x = -94; x <= -4; x += 11.2) {
      for (let z = 904; z <= 982; z += 13) {
        m16BearingPiles.push([x, z, -16.0, 15.0, 0.45]);
      }
    }
    addInstancedVariableCyls(
      m16Grp,
      m16BearingPiles,
      0x3d3226,
      0.92,
      0.0,
      8,
      0.42 / 0.45
    );

    const rWest = new THREE.Mesh(new THREE.BoxGeometry(0.6, 3.5, 86), matM16Rail);
    rWest.position.set(-97.7, 17.55, 943);
    const rNorth = new THREE.Mesh(new THREE.BoxGeometry(90, 3.5, 0.6), matM16Rail);
    rNorth.position.set(-53, 17.55, 900.3);
    const rSouth = new THREE.Mesh(new THREE.BoxGeometry(54, 3.5, 0.6), matM16Rail);
    rSouth.position.set(-71, 17.55, 985.7);
    m16Grp.add(rWest, rNorth, rSouth);
    [926, 940].forEach((bz) => {
      const bol = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 3.5, 8), matBollard);
      bol.position.set(1.5, 18.2, bz);
      m16Grp.add(bol);
    });

    const eastMats = [
      matM16East,
      matM16RedWall,
      matM16Epdm,
      matM16RedWall,
      matM16East,
      matM16CedarWin,
    ];
    const m16EastWing = new THREE.Mesh(new THREE.BoxGeometry(44, 21.4, 50), eastMats);
    m16EastWing.position.set(-22, 26.5, 933);
    m16EastWing.castShadow = true;
    m16EastWing.receiveShadow = true;
    m16Grp.add(m16EastWing);

    const pentWall = new THREE.Mesh(new THREE.BoxGeometry(22, 8.0, 16), matM16CedarWin);
    pentWall.position.set(-27, 41.2, 917);
    pentWall.castShadow = true;
    const pentRoof = makeGablePrism(24, 10.2, 18, false, matRoof, matCedar);
    pentRoof.position.set(-27, 45.2, 917);
    const skylight = new THREE.Mesh(
      new THREE.BoxGeometry(4.5, 0.5, 3.2),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.2 })
    );
    skylight.position.set(-27, 50.6, 921);
    skylight.rotation.x = 0.78;
    m16Grp.add(pentWall, pentRoof, skylight);

    const m16WestWing = new THREE.Mesh(new THREE.BoxGeometry(46, 21.0, 72), matM16CedarWin);
    m16WestWing.position.set(-67, 26.3, 944);
    m16WestWing.castShadow = true;
    m16WestWing.receiveShadow = true;
    const westRoof = makeGablePrism(48, 12.2, 74, true, matRoof, matCedar);
    westRoof.position.set(-67, 36.8, 944);
    m16Grp.add(m16WestWing, westRoof);

    [918, 935, 952, 969].forEach((dz) => {
      const dBody = new THREE.Mesh(new THREE.BoxGeometry(10, 5.2, 10), matM16CedarWin);
      dBody.position.set(-81, 41.5, dz);
      const dRoof = makeGablePrism(10, 4.2, 11, false, matRoof, matM16RedWall);
      dRoof.position.set(-81, 44.1, dz);
      m16Grp.add(dBody, dRoof);
    });

    const blcFloor = new THREE.Mesh(new THREE.BoxGeometry(16, 0.8, 6.5), matM16Timber);
    blcFloor.position.set(-68, 26.5, 983.2);
    const blcRail = new THREE.Mesh(new THREE.BoxGeometry(16, 3.2, 0.5), matM16Rail);
    blcRail.position.set(-68, 28.5, 986.2);
    m16Grp.add(blcFloor, blcRail);

    registerClick(m16Deck, "mac16");
    registerClick(m16EastWing, "mac16");
    registerClick(m16WestWing, "mac16");
    registerClick(pentWall, "mac16");
    registerCondition(m16Deck, 0xef4444);
    registerCondition(m16EastWing, 0xef4444);
    registerCondition(m16WestWing, 0xef4444);
    layerGroups.buildings.add(m16Grp);

    // 16m Private Floating Docks & Slips
    const m16FloatGrp = new THREE.Group();
    const m16NorthFloat = new THREE.Mesh(new THREE.BoxGeometry(76, 2.2, 10), matM16Timber);
    m16NorthFloat.position.set(-48, 0.5, 895);
    m16NorthFloat.castShadow = true;
    m16NorthFloat.receiveShadow = true;

    const m16WestSpine = new THREE.Mesh(new THREE.BoxGeometry(12, 2.2, 148), matM16Timber);
    m16WestSpine.position.set(-98, 0.5, 992);
    m16WestSpine.castShadow = true;
    m16WestSpine.receiveShadow = true;

    const m16SouthCross = new THREE.Mesh(new THREE.BoxGeometry(80, 2.2, 12), matM16Timber);
    m16SouthCross.position.set(-52, 0.5, 1010);
    m16SouthCross.castShadow = true;
    m16SouthCross.receiveShadow = true;

    const m16Fin1 = new THREE.Mesh(new THREE.BoxGeometry(10, 2.0, 44), matM16Timber);
    m16Fin1.position.set(-53, 0.4, 1038);
    const m16Fin2 = m16Fin1.clone();
    m16Fin2.position.set(-17, 0.4, 1038);

    [m16NorthFloat, m16WestSpine, m16SouthCross, m16Fin1, m16Fin2].forEach((fl) => {
      registerClick(fl, "mac16");
      registerCondition(fl, 0xef4444);
      m16FloatGrp.add(fl);
    });
    layerGroups.buildings.add(m16FloatGrp);
    floatGroups.mac16_floats = m16FloatGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        m16FloatGrp.position.y = wyMlw;
      },
    });

    // Instanced mooring piles for 16m private floats (cutoff +20' MLW)
    const m16MooringPiles: Array<[number, number, number, number]> = [
      [-85, 895, -16.0, 20.0],
      [-12, 895, -16.0, 20.0],
      [-104, 922, -16.0, 20.0],
      [-104, 1004, -16.0, 20.0],
      [-104, 1062, -16.0, 20.0],
      [-53, 1058, -16.0, 20.0],
      [-17, 1058, -16.0, 20.0],
    ];
    addInstancedCyls(layerGroups.buildings, m16MooringPiles, 0.65, 0x7c3f23, 0.85, 8);

    const m16GwN = makeArticulatedGangway(-8, 15.8, 902, -20, 895, 1.5, 4.0);
    const m16GwS = makeArticulatedGangway(-8, 15.8, 985, -38, 1004, 1.5, 4.5);
    layerGroups.buildings.add(m16GwN.group, m16GwS.group);
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        m16GwN.update(wyMlw + 1.5);
        m16GwS.update(wyMlw + 1.5);
      },
    });

    // 40' Octagonal Ferry Terminal Pavilion
    const pavGrp = new THREE.Group();
    const px = 10;
    const pz = 1254;
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.45, 11, 8), matTrim);
      col.position.set(px + 18 * Math.cos(a), 22.3, pz + 18 * Math.sin(a));
      pavGrp.add(col);
    }
    const pavRoof = new THREE.Mesh(new THREE.ConeGeometry(22.5, 10.5, 8), matBlueRoof);
    pavRoof.position.set(px, 32.8, pz);
    pavRoof.castShadow = true;
    registerClick(pavRoof, "pavilion");
    registerCondition(pavRoof, 0xeab308);
    pavGrp.add(pavRoof);
    layerGroups.ferry.add(pavGrp);

    // 3 Ferry Transit Shade Shelters
    [1035, 1095, 1155].forEach((sz) => {
      const sh = new THREE.Mesh(new THREE.BoxGeometry(8, 8.5, 46), matWhiteTent);
      sh.position.set(5, 20.8, sz);
      sh.castShadow = true;
      registerClick(sh, "pavilion");
      layerGroups.buildings.add(sh);
    });

    // 10 Artist Trap Sheds along Curved West Walkway
    const shedColors = [
      0x0284c7, 0xb91c1c, 0xd97706, 0x0f766e, 0x7c2d12,
      0x475569, 0xca8a04, 0x1d4ed8, 0x15803d, 0x9f1239,
    ];
    for (let i = 0; i < 10; i++) {
      const s = 38 + i * 31;
      const [sx, sz] = pierPoint(s, 11.5, curve);
      const [, , h] = pierWestEdge(s, curve);
      const smat = new THREE.MeshStandardMaterial({ color: shedColors[i], roughness: 0.78 });
      const shed = new THREE.Mesh(new THREE.BoxGeometry(10, 8.5, 14), smat);
      shed.position.set(sx, 20.7, sz);
      shed.rotation.y = h;
      shed.castShadow = true;
      const sroof = new THREE.Mesh(new THREE.ConeGeometry(9.5, 4.2, 4), matRoof);
      sroof.rotation.y = h + Math.PI / 4;
      sroof.scale.set(0.9, 1.0, 1.25);
      sroof.position.set(sx, 27.0, sz);
      layerGroups.buildings.add(shed, sroof);
    }

    // T-Head East End Storage Containers & Ice/Tool Shed
    const matConex = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.7 });
    [
      [295, 1235, 20, 9, 8],
      [322, 1235, 20, 9, 8],
      [260, 1234, 14, 9, 10],
    ].forEach(([cx, cz, w, h, d]) => {
      const bx = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), matConex);
      bx.position.set(cx, 16.8 + h * 0.5, cz);
      bx.castShadow = true;
      layerGroups.buildings.add(bx);
    });
  }

  // -------------------------------------------------------------------------
  // 7. Steel Ferry Barge / Handicapped Access Floats & Twin Gangways
  // -------------------------------------------------------------------------
  {
    const matHull = new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.75 });
    const matDeck = new THREE.MeshStandardMaterial({ color: 0x94a3b8, roughness: 0.8 });
    const matStripe = new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.6 });

    const bGrp = new THREE.Group();
    const hull = new THREE.Mesh(new THREE.BoxGeometry(30, 8.5, 87), matHull);
    hull.position.set(-41, 0.2, 1253.5);
    hull.castShadow = true;
    hull.receiveShadow = true;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(29.4, 0.4, 86.4), matDeck);
    deck.position.set(-41, 4.5, 1253.5);
    const yBorder = new THREE.Mesh(new THREE.BoxGeometry(30.2, 0.5, 87.2), matStripe);
    yBorder.position.set(-41, 4.3, 1253.5);

    const nHull = new THREE.Mesh(new THREE.BoxGeometry(16, 6.5, 40), matHull);
    nHull.position.set(-38, -0.2, 1189);
    nHull.castShadow = true;
    const nDeck = new THREE.Mesh(new THREE.BoxGeometry(15.4, 0.4, 39.4), matDeck);
    nDeck.position.set(-38, 3.1, 1189);

    registerClick(hull, "ferryBarge");
    registerClick(deck, "ferryBarge");
    registerCondition(hull, 0xeab308);
    bGrp.add(hull, yBorder, deck, nHull, nDeck);
    layerGroups.ferry.add(bGrp);
    floatGroups.ferry_barge = bGrp;
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        bGrp.position.y = wyMlw;
      },
    });

    const guidePiles: Array<[number, number, number, number]> = [];
    const guideCaps: Array<[number, number, number, number]> = [];
    [
      [-57.5, 1218],
      [-57.5, 1253],
      [-57.5, 1290],
      [-24.5, 1218],
      [-24.5, 1290],
      [-47.5, 1173],
      [-47.5, 1205],
    ].forEach(([px, pz]) => {
      guidePiles.push([px, pz, -19.0, 23.0]);
      guideCaps.push([px, 23.0, pz, 1.05]);
    });
    addInstancedCyls(layerGroups.ferry, guidePiles, 1.0, 0x475569, 0.6, 10);
    addInstancedDomeCaps(layerGroups.ferry, guideCaps, 0xf8fafc, 0.4);

    const fg1 = makeArticulatedGangway(0, 16.5, 1212, -26, 1230, 4.5, 6.0);
    const fg2 = makeArticulatedGangway(0, 16.5, 1226, -26, 1244, 4.5, 5.5);
    layerGroups.ferry.add(fg1.group, fg2.group);
    tideDynamic.push({
      onTide(_wyNavd, wyMlw) {
        fg1.update(wyMlw + 4.5);
        fg2.update(wyMlw + 4.5);
      },
    });
  }

  // -------------------------------------------------------------------------
  // 8. Cranes, Light Poles, Substations & Night Illumination
  // -------------------------------------------------------------------------
  {
    const matYellow = new THREE.MeshStandardMaterial({
      color: 0xfacc15,
      roughness: 0.45,
      metalness: 0.35,
    });
    const matPole = new THREE.MeshStandardMaterial({
      color: 0x475569,
      metalness: 0.5,
      roughness: 0.5,
    });
    const matBulb = new THREE.MeshBasicMaterial({ color: 0xfffbeb });

    [
      [74, 16.6, 665, 0.3],
      [79, 16.6, 1036, 0.0],
      [275, 16.8, 1224, -Math.PI / 2],
    ].forEach(([x, y, z, rot]) => {
      const cg = new THREE.Group();
      cg.position.set(x, y, z);
      cg.rotation.y = rot;
      const mast = new THREE.Mesh(
        new THREE.CylinderGeometry(0.65, 0.8, 14, 10),
        matYellow
      );
      mast.position.y = 7;
      mast.castShadow = true;
      const jib = new THREE.Mesh(new THREE.BoxGeometry(14, 0.8, 0.8), matYellow);
      jib.position.set(6, 13.8, 0);
      jib.rotation.z = 0.14;
      jib.castShadow = true;
      cg.add(mast, jib);
      layerGroups.utilities.add(cg);
    });

    [
      [78, 1055],
      [84, 1224],
    ].forEach(([x, z]) => {
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.45, 0.7, 50, 8),
        matPole
      );
      pole.position.set(x, 16.5 + 25, z);
      const head = new THREE.Mesh(new THREE.BoxGeometry(4, 1.5, 2.5), matBulb);
      head.position.set(x, 66.5, z);
      const pt = new THREE.PointLight(0xffedd5, 0, 320, 1.5);
      pt.position.set(x, 64, z);
      nightLights.push(pt);
      layerGroups.utilities.add(pole, head, pt);
    });

    for (let s = 60; s <= 1200; s += 60) {
      const [lx, lz] = pierPoint(s, 18.0, curve);
      const p = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.32, 18, 6), matPole);
      p.position.set(lx, 16.5 + 9, lz);
      const b = new THREE.Mesh(new THREE.SphereGeometry(0.6, 8, 6), matBulb);
      b.position.set(lx, 34.8, lz);
      layerGroups.utilities.add(p, b);
    }

    [
      [55, 580],
      [74, 1015],
      [74, 1140],
      [180, 1245],
    ].forEach(([x, z]) => {
      const sub = new THREE.Mesh(
        new THREE.BoxGeometry(4, 5, 4),
        new THREE.MeshStandardMaterial({ color: 0x64748b })
      );
      sub.position.set(x, 19.0, z);
      layerGroups.utilities.add(sub);
    });
  }

  // -------------------------------------------------------------------------
  // 9. Representative Vessels (Floating dynamically with Tide)
  // -------------------------------------------------------------------------
  {
    const makeBoat = (
      len: number,
      beam: number,
      hullColor: number,
      cabinColor: number,
      type: "trawler" | "ferry" | "schooner"
    ) => {
      const g = new THREE.Group();
      const matH = new THREE.MeshStandardMaterial({ color: hullColor, roughness: 0.65 });
      const matC = new THREE.MeshStandardMaterial({ color: cabinColor, roughness: 0.6 });
      const hull = new THREE.Mesh(new THREE.BoxGeometry(beam, 6, len * 0.85), matH);
      hull.position.set(0, 1.5, 0);
      hull.castShadow = true;
      const bow = new THREE.Mesh(
        new THREE.ConeGeometry(beam * 0.52, len * 0.22, 4),
        matH
      );
      bow.rotation.x = Math.PI / 2;
      bow.rotation.y = Math.PI / 4;
      bow.scale.set(1.0, 1.0, 0.7);
      bow.position.set(0, 1.8, len * 0.48);
      const cabin = new THREE.Mesh(
        new THREE.BoxGeometry(beam * 0.72, 7.5, len * 0.34),
        matC
      );
      cabin.position.set(0, 7.2, len * 0.1);
      cabin.castShadow = true;
      g.add(hull, bow, cabin);

      if (type === "trawler") {
        const mast = new THREE.Mesh(
          new THREE.CylinderGeometry(0.35, 0.45, 22, 6),
          matC
        );
        mast.position.set(0, 14, -len * 0.05);
        g.add(mast);
      } else if (type === "schooner") {
        [-12, 12].forEach((mz) => {
          const mast = new THREE.Mesh(
            new THREE.CylinderGeometry(0.35, 0.45, 46, 6),
            new THREE.MeshStandardMaterial({ color: 0x92400e })
          );
          mast.position.set(0, 25, mz);
          g.add(mast);
        });
      }
      return g;
    };

    const fleet: Array<{
      len: number;
      beam: number;
      hc: number;
      cc: number;
      type: "trawler" | "ferry" | "schooner";
      x: number;
      z: number;
      rot: number;
    }> = [
      { len: 56, beam: 16, hc: 0x1e3a8a, cc: 0xf8fafc, type: "trawler", x: 185, z: 930, rot: Math.PI / 2 },
      { len: 52, beam: 15, hc: 0x7f1d1d, cc: 0xf8fafc, type: "trawler", x: 280, z: 966, rot: -Math.PI / 2 },
      { len: 58, beam: 16, hc: 0x064e3b, cc: 0xf8fafc, type: "trawler", x: 215, z: 1090, rot: Math.PI / 2 },
      { len: 62, beam: 17, hc: 0x1e293b, cc: 0xe2e8f0, type: "trawler", x: 145, z: 1205, rot: -Math.PI / 2 },
      { len: 64, beam: 18, hc: 0x991b1b, cc: 0xf8fafc, type: "trawler", x: 235, z: 1296, rot: Math.PI / 2 },
      { len: 88, beam: 24, hc: 0xffffff, cc: 0x0284c7, type: "ferry", x: -68, z: 598, rot: Math.PI / 2 },
      { len: 64, beam: 15, hc: 0x14532d, cc: 0xfef3c7, type: "schooner", x: -68, z: 842, rot: Math.PI / 2 },
      { len: 54, beam: 14, hc: 0xf8fafc, cc: 0x334155, type: "trawler", x: -50, z: 883, rot: -Math.PI / 2 },
      { len: 125, beam: 34, hc: 0xf8fafc, cc: 0x1d4ed8, type: "ferry", x: -78, z: 1255, rot: Math.PI },
    ];
    fleet.forEach((v) => {
      const b = makeBoat(v.len, v.beam, v.hc, v.cc, v.type);
      b.position.set(v.x, 0, v.z);
      b.rotation.y = v.rot;
      layerGroups.vessels.add(b);
      tideDynamic.push({
        onTide(_wyNavd, wyMlw) {
          b.position.y = wyMlw;
        },
      });
    });
  }

  // -------------------------------------------------------------------------
  // 10. Foth Phase 1 Modernization Proposal Overlay
  // -------------------------------------------------------------------------
  {
    const cp = pierData.controlPoints;
    const matGhost = new THREE.MeshStandardMaterial({
      color: 0x06b6d4,
      emissive: 0x0891b2,
      emissiveIntensity: 0.35,
      transparent: true,
      opacity: 0.45,
      roughness: 0.3,
    });
    const matWire = new THREE.MeshBasicMaterial({ color: 0x67e8f9, wireframe: true });

    const addGhostBox = (
      x: number,
      y: number,
      z: number,
      w: number,
      h: number,
      d: number,
      lbl: string | null = null
    ) => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), matGhost);
      m.position.set(x, y, z);
      const wire = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), matWire);
      m.add(wire);
      layerGroups.modernization.add(m);
      if (lbl) labels.addPierLabel(lbl, x, y + h + 4, z, "proposed");
    };

    addGhostBox(cp.E[0], 10.5, cp.E[1] + 95, 14, 6, 190, "PROP: +190' Wave Attenuator");
    addGhostBox(225, 10.5, 948, 290, 3.5, 12, "PROP: North Fishing Floats");
    addGhostBox(215, 10.5, 1108, 265, 3.5, 12, "PROP: South Fishing Floats");
    addGhostBox(250, 26, 1252, 50, 18, 20, "PROP: Catch-Storage & Ice Bldg");
  }

  // Structural 3D Callout Labels (transformed into Town World Space via addPierLabel)
  labels.addPierLabel("T-Head (379'×60')", 210, 26, 1252);
  labels.addPierLabel("Steel Ferry Barge", -42, 26, 1254);
  labels.addPierLabel("40' Ferry Pavilion", 10, 42, 1254);
  labels.addPierLabel("Harbormaster Office", 70, 42, 992);
  labels.addPierLabel("16 MacMillan Wharf", -31, 50, 945);
  labels.addPierLabel("North Finger Pier (270')", 220, 24, 948);
  labels.addPierLabel("South Finger Pier (208')", 190, 24, 1108);
  labels.addPierLabel("595' Wave Attenuator", 495, 26, 690);
  labels.addPierLabel("North Floating Dock", 230, 22, 606);
  labels.addPierLabel("South Floating Dock", 215, 22, 796);
  labels.addPierLabel("Artist Trap Sheds", 10, 34, 180);
  labels.addPierLabel("MacMillan Pier", 140, 120, 1080, "town-landmark", "pierDeck", {
    minDistFt: 4600,
  });

  // Finalize CSM & three-mesh-bvh across pier meshes
  sceneCtx.setupCsmObject(pierRoot);
  sceneCtx.computeBvhForObject(pierRoot);

  const cp = pierData.controlPoints;

  function samplePierSurface(xTown: number, zTown: number): PierSurfaceSample {
    const [xp, zp] = townXZToPierLocal(xTown, zTown);

    // 1. T-Head
    if (xp >= -14 && xp <= 368 && zp >= 1220 && zp <= 1284) {
      return {
        onPier: true,
        isFloat: false,
        zone: "thead",
        deckMlwFt: 16.75,
        underDeckMlwFt: 14.0,
        headingRad: PIER_ROT_Y,
        floatGroupId: null,
        pierLocalXZ: [xp, zp],
      };
    }

    // 2. North Finger Pier
    if (xp >= 81 && xp <= 354 && zp >= 939 && zp <= 957) {
      return {
        onPier: true,
        isFloat: false,
        zone: "north_finger",
        deckMlwFt: 15.55,
        underDeckMlwFt: 13.4,
        headingRad: PIER_ROT_Y,
        floatGroupId: null,
        pierLocalXZ: [xp, zp],
      };
    }

    // 3. South Finger Pier
    if (xp >= 81 && xp <= 292 && zp >= 1099 && zp <= 1117) {
      return {
        onPier: true,
        isFloat: false,
        zone: "south_finger",
        deckMlwFt: 15.55,
        underDeckMlwFt: 13.4,
        headingRad: PIER_ROT_Y,
        floatGroupId: null,
        pierLocalXZ: [xp, zp],
      };
    }

    // 4. 16 MacMillan Wharf
    if (xp >= -100 && xp <= 2 && zp >= 898 && zp <= 988) {
      return {
        onPier: true,
        isFloat: false,
        zone: "mac16",
        deckMlwFt: 15.8,
        underDeckMlwFt: 13.6,
        headingRad: PIER_ROT_Y,
        floatGroupId: null,
        pierLocalXZ: [xp, zp],
      };
    }

    // 5. Fixed Pier Shaft (Approach, Bumpout, Main)
    const s = approxStation(xp, zp, curve);
    if (s >= -4 && s <= 1223) {
      const [xw, zw, h] = pierWestEdge(s, curve);
      const eastOffset = (xp - xw) * Math.cos(h) - (zp - zw) * Math.sin(h);
      const width = s >= 558 && s <= 684 ? 76 : s >= 931 ? 81.67 : 56;
      if (eastOffset >= -3 && eastOffset <= width + 3) {
        const zone: PierSurfaceZone =
          s >= 558 && s <= 684 ? "bumpout" : s >= 931 ? "main" : "approach";
        const deckMlwFt =
          zone === "bumpout" ? 16.5 : zone === "main" ? 16.53 : 16.35;
        return {
          onPier: true,
          isFloat: false,
          zone,
          deckMlwFt,
          underDeckMlwFt: 14.0,
          headingRad: PIER_ROT_Y + h,
          floatGroupId: null,
          pierLocalXZ: [xp, zp],
        };
      }
    }

    // 6. Ferry Barge (main + north float)
    if (
      (xp >= -58 && xp <= -24 && zp >= 1208 && zp <= 1299) ||
      (xp >= -48 && xp <= -28 && zp >= 1167 && zp <= 1211)
    ) {
      return {
        onPier: true,
        isFloat: true,
        zone: "ferry_barge",
        deckMlwFt: 4.5,
        underDeckMlwFt: 0.5,
        headingRad: PIER_ROT_Y,
        floatGroupId: "ferry_barge",
        pierLocalXZ: [xp, zp],
      };
    }

    // 7. Harbormaster Float
    if (xp >= 75 && xp <= 125 && zp >= 888 && zp <= 902) {
      return {
        onPier: true,
        isFloat: true,
        zone: "harbormaster_float",
        deckMlwFt: 1.7,
        underDeckMlwFt: 0.2,
        headingRad: PIER_ROT_Y,
        floatGroupId: "harbormaster_float",
        pierLocalXZ: [xp, zp],
      };
    }

    // 8. 16m Private Floats
    if (xp >= -106 && xp <= -8 && zp >= 888 && zp <= 1064) {
      return {
        onPier: true,
        isFloat: true,
        zone: "mac16_floats",
        deckMlwFt: 1.5,
        underDeckMlwFt: 0.2,
        headingRad: PIER_ROT_Y,
        floatGroupId: "mac16_floats",
        pierLocalXZ: [xp, zp],
      };
    }

    // 9. Wave Attenuator
    if (
      distToSegment2D(xp, zp, cp.C, cp.D) <= 10 ||
      distToSegment2D(xp, zp, cp.D, cp.E) <= 10
    ) {
      return {
        onPier: true,
        isFloat: true,
        zone: "attenuator",
        deckMlwFt: 2.2,
        underDeckMlwFt: 0.2,
        headingRad: PIER_ROT_Y,
        floatGroupId: "attenuator",
        pierLocalXZ: [xp, zp],
      };
    }

    // 10. North Marina
    if (distToSegment2D(xp, zp, cp.A, cp.B) <= 48) {
      return {
        onPier: true,
        isFloat: true,
        zone: "north_marina",
        deckMlwFt: 1.7,
        underDeckMlwFt: 0.2,
        headingRad: PIER_ROT_Y,
        floatGroupId: "north_marina",
        pierLocalXZ: [xp, zp],
      };
    }

    // 11. South Marina
    if (
      distToSegment2D(xp, zp, cp.H, cp.I) <= 48 ||
      distToSegment2D(xp, zp, cp.G, cp.F) <= 48
    ) {
      return {
        onPier: true,
        isFloat: true,
        zone: "south_marina",
        deckMlwFt: 1.7,
        underDeckMlwFt: 0.2,
        headingRad: PIER_ROT_Y,
        floatGroupId: "south_marina",
        pierLocalXZ: [xp, zp],
      };
    }

    // 12. West Floats
    for (const wf of westFloatBounds) {
      const dx = xp - wf.pxFloat;
      const dz = zp - wf.pzFloat;
      const lx = dx * Math.cos(wf.heading) - dz * Math.sin(wf.heading);
      const lz = dx * Math.sin(wf.heading) + dz * Math.cos(wf.heading);
      if (Math.abs(lx) <= wf.halfLen && Math.abs(lz) <= wf.halfWid) {
        return {
          onPier: true,
          isFloat: true,
          zone: "west_float",
          deckMlwFt: 1.4,
          underDeckMlwFt: 0.2,
          headingRad: PIER_ROT_Y + wf.heading,
          floatGroupId: `west_${wf.space}`,
          pierLocalXZ: [xp, zp],
        };
      }
    }

    return {
      onPier: false,
      isFloat: false,
      zone: "off_pier",
      deckMlwFt: 0,
      underDeckMlwFt: 0,
      headingRad: PIER_ROT_Y,
      floatGroupId: null,
      pierLocalXZ: [xp, zp],
    };
  }

  function updateWaterAndFloats(waterNAVD88: number): void {
    const waterMLW = waterNAVD88 + NAVD88_IN_MLW;
    for (const item of tideDynamic) {
      item.onTide(waterNAVD88, waterMLW);
    }
  }

  return {
    pierRoot,
    pierInner,
    shoreRoot,
    ccsBathyMesh,
    ccsBathyTurboColors,
    ccsBathyNaturalColors,
    clickableObjects,
    deckMaterials,
    conditionMeshes,
    tideDynamic,
    nightLights,
    floatGroups,
    sampleBathyLocalMlw,
    sampleBathyTownNavd88,
    samplePierSurface,
    updateWaterAndFloats,
  };
}
