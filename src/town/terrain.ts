import * as THREE from "three";
import { NAVD88_IN_MLW } from "../core/coords";
import type { SceneContext } from "../core/scene";

export type TerrainLodId = "lod0" | "lod1" | "lod2";

export interface TerrainBounds {
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
}

export interface TerrainTileMeta {
  row: number;
  col: number;
  bounds: TerrainBounds;
  heightmap: string;
  texture: string;
  minFt: number;
  maxFt: number;
}

export interface TerrainLodMeta {
  bounds: TerrainBounds;
  cols: number;
  rows: number;
  tileWidthFt: number;
  tileHeightFt: number;
  nx: number;
  nz: number;
  dx: number;
  dz: number;
  texSize: number;
  tiles: TerrainTileMeta[];
}

export interface WaterDepthGridMeta {
  file: string;
  dtype: string;
  endianness: string;
  scaleFt: number;
  offsetFt: number;
  nodata: number;
  nx: number;
  nz: number;
  bounds: TerrainBounds;
  minFt: number;
  maxFt: number;
}

export interface TerrainManifest {
  version: number;
  conventions: {
    crs: string;
    originStatePlaneFtUS: { E0: number; N0: number };
    navd88InMlwFt: number;
    heightmapBinary: {
      scaleFt: number;
      offsetFt: number;
      nodata: number;
    };
  };
  waterDepthGrid: WaterDepthGridMeta;
  lods: {
    lod0: TerrainLodMeta;
    lod1: TerrainLodMeta;
    lod2: TerrainLodMeta;
  };
}

export interface LoadedTileInfo {
  lod: TerrainLodId;
  meta: TerrainTileMeta;
  lodMeta: TerrainLodMeta;
  elevFt: Float32Array;
}

interface TerrainTileState {
  id: string;
  lod: TerrainLodId;
  lodMeta: TerrainLodMeta;
  meta: TerrainTileMeta;
  centerX: number;
  centerZ: number;
  biasY: number;
  loaded: boolean;
  loading: boolean;
  visible: boolean;
  elevFt: Float32Array | null;
  topNormals: Float32Array | null;
  topBathyColors: Float32Array | null;
  orthoTex: THREE.Texture | null;
  orthoMat: THREE.MeshStandardMaterial | null;
  mesh: THREE.Mesh | null;
  lastMaskSignature: string;
}

export interface TownTerrainController {
  manifest: TerrainManifest;
  group: THREE.Group;
  sampleElevationNAVD88: (x: number, z: number) => number | null;
  sampleRenderedSurfaceY: (x: number, z: number) => number | null;
  onSurfaceChanged: (listener: (dirtyBounds: TerrainBounds[] | null) => void) => () => void;
  setBathymetryMode: (enabled: boolean) => void;
  setXrayMode: (enabled: boolean) => void;
  getRaycastTargets: () => THREE.Object3D[];
  isTerrainMesh: (obj: THREE.Object3D) => boolean;
  update: (cameraPos: THREE.Vector3, targetPos: THREE.Vector3) => void;
  getStats: () => {
    lod0Loaded: number;
    lod1Loaded: number;
    lod2Loaded: number;
    visibleTiles: number;
  };
}

const SKIRT_DEPTH_FT = 12.0;
const LOD_BIAS_FT: Record<TerrainLodId, number> = {
  lod0: -0.04,
  lod1: -0.02,
  lod2: 0.0,
};

const TURBO_STOPS: Array<[number, THREE.Color]> = (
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

const LAND_STOPS: Array<[number, THREE.Color]> = (
  [
    [0.0, 0xc8b68e], // intertidal / wrack beach sand
    [6.0, 0xd8cba8], // dry dune toe
    [18.0, 0x8e9d73], // coastal heath / town greenspace
    [45.0, 0x677a54], // pitch pine upland
    [95.0, 0x9c967e], // high pole / dune crest
    [130.0, 0xbab39e],
  ] as Array<[number, number]>
).map(([el, hex]) => [el, new THREE.Color(hex)]);

function sampleTerrainBathyColor(navdFt: number, out: THREE.Color): void {
  if (navdFt <= 0.0) {
    const mlwFt = navdFt + NAVD88_IN_MLW;
    if (mlwFt <= -22.0) {
      // Deep Cape Cod Bay / Atlantic extension below -22' MLW
      const deepT = Math.max(0, Math.min(1, (-22.0 - mlwFt) / 90.0));
      out.setHex(0x30123b).lerp(new THREE.Color(0x0b0a1c), deepT);
    } else {
      const t = Math.max(0, Math.min(1, (mlwFt - -22.0) / 24.0));
      for (let i = 0; i < TURBO_STOPS.length - 1; i++) {
        const [t0, c0] = TURBO_STOPS[i];
        const [t1, c1] = TURBO_STOPS[i + 1];
        if (t >= t0 && t <= t1) {
          out.copy(c0).lerp(c1, (t - t0) / (t1 - t0));
          break;
        }
      }
      if (mlwFt > 2.0) {
        // Intertidal +2' to +4.95' MLW warm amber-sand blend
        const interT = Math.min(1, (mlwFt - 2.0) / 2.95);
        out.lerp(new THREE.Color(0xc8a36a), interT * 0.65);
      }
    }
    const mod = Math.abs(((mlwFt % 2) + 2) % 2);
    if (mod < 0.22 || mod > 1.78) {
      out.multiplyScalar(0.62);
    }
  } else {
    out.copy(LAND_STOPS[LAND_STOPS.length - 1][1]);
    for (let i = 0; i < LAND_STOPS.length - 1; i++) {
      const [e0, c0] = LAND_STOPS[i];
      const [e1, c1] = LAND_STOPS[i + 1];
      if (navdFt >= e0 && navdFt <= e1) {
        out.copy(c0).lerp(c1, (navdFt - e0) / (e1 - e0));
        break;
      }
    }
    // Subtle 10-ft topographic contour lines on land
    const mod10 = Math.abs(((navdFt % 10) + 10) % 10);
    if (mod10 < 0.45 || mod10 > 9.55) {
      out.multiplyScalar(0.84);
    }
  }
}

function distSqToBounds(px: number, pz: number, b: TerrainBounds): number {
  const dx = px < b.xMin ? b.xMin - px : px > b.xMax ? px - b.xMax : 0;
  const dz = pz < b.zMin ? b.zMin - pz : pz > b.zMax ? pz - b.zMax : 0;
  return dx * dx + dz * dz;
}

function pointInBounds(x: number, z: number, b: TerrainBounds): boolean {
  return x >= b.xMin && x <= b.xMax && z >= b.zMin && z <= b.zMax;
}

function sampleGridBilinear(
  elev: Float32Array,
  nx: number,
  nz: number,
  dx: number,
  dz: number,
  b: TerrainBounds,
  x: number,
  z: number
): number {
  const fx = Math.max(0, Math.min(nx - 1.0001, (x - b.xMin) / dx));
  const fz = Math.max(0, Math.min(nz - 1.0001, (z - b.zMin) / dz));
  const ix = Math.min(nx - 2, Math.floor(fx));
  const iz = Math.min(nz - 2, Math.floor(fz));
  const tx = fx - ix;
  const tz = fz - iz;
  const i00 = iz * nx + ix;
  const i10 = i00 + 1;
  const i01 = i00 + nx;
  const i11 = i01 + 1;
  return (
    (elev[i00] * (1 - tx) + elev[i10] * tx) * (1 - tz) +
    (elev[i01] * (1 - tx) + elev[i11] * tx) * tz
  );
}

/**
 * Exact piecewise-linear interpolation on the rendered terrain triangles built in rebuildTileGeometry:
 * quad (a=NW, b=NE, c=SW, d=SE) split along the NW->SE (a->d) diagonal:
 *   triangle 1 (a, c, d) where tz >= tx
 *   triangle 2 (a, d, b) where tx > tz
 */
function sampleGridTriangulated(
  elev: Float32Array,
  nx: number,
  nz: number,
  dx: number,
  dz: number,
  b: TerrainBounds,
  x: number,
  z: number
): number {
  const fx = Math.max(0, Math.min(nx - 1, (x - b.xMin) / dx));
  const fz = Math.max(0, Math.min(nz - 1, (z - b.zMin) / dz));
  const ix = Math.min(nx - 2, Math.floor(fx));
  const iz = Math.min(nz - 2, Math.floor(fz));
  const tx = fx - ix;
  const tz = fz - iz;
  const iA = iz * nx + ix;
  const iB = iA + 1;
  const iC = iA + nx;
  const iD = iC + 1;
  const eA = elev[iA];
  const eD = elev[iD];
  if (tz >= tx) {
    const eC = elev[iC];
    return eA + (eC - eA) * tz + (eD - eC) * tx;
  }
  const eB = elev[iB];
  return eA + (eB - eA) * tx + (eD - eB) * tz;
}

function computeGridTopNormals(
  elev: Float32Array,
  nx: number,
  nz: number,
  dx: number,
  dz: number
): Float32Array {
  const normals = new Float32Array(nx * nz * 3);
  for (let r = 0; r < nz; r++) {
    const r0 = Math.max(0, r - 1);
    const r1 = Math.min(nz - 1, r + 1);
    const spanZ = (r1 - r0) * dz;
    for (let c = 0; c < nx; c++) {
      const c0 = Math.max(0, c - 1);
      const c1 = Math.min(nx - 1, c + 1);
      const spanX = (c1 - c0) * dx;
      const eL = elev[r * nx + c0];
      const eR = elev[r * nx + c1];
      const eN = elev[r0 * nx + c];
      const eS = elev[r1 * nx + c];
      const gx = (eR - eL) / spanX;
      const gz = (eS - eN) / spanZ;
      const nxv = -gx;
      const nyv = 1.0;
      const nzv = -gz;
      const invLen = 1.0 / Math.hypot(nxv, nyv, nzv);
      const o = (r * nx + c) * 3;
      normals[o] = nxv * invLen;
      normals[o + 1] = nyv * invLen;
      normals[o + 2] = nzv * invLen;
    }
  }
  return normals;
}

function computeTileBathyColors(elev: Float32Array): Float32Array {
  const colors = new Float32Array(elev.length * 3);
  const tmp = new THREE.Color();
  for (let i = 0; i < elev.length; i++) {
    sampleTerrainBathyColor(elev[i], tmp);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  return colors;
}

export async function initTownTerrain(
  sceneCtx: SceneContext,
  options: {
    parentGroup: THREE.Group;
    onTileLoaded?: (info: LoadedTileInfo) => void;
    isSoftwareRenderer?: boolean;
  }
): Promise<TownTerrainController> {
  const baseUrl = `${import.meta.env.BASE_URL}data/terrain/`;
  const manifestRes = await fetch(`${baseUrl}manifest.json`);
  if (!manifestRes.ok) {
    throw new Error(`Failed to fetch terrain manifest.json (${manifestRes.status})`);
  }
  const manifest = (await manifestRes.json()) as TerrainManifest;

  const terrainGroup = new THREE.Group();
  terrainGroup.name = "town-terrain-lods";
  options.parentGroup.add(terrainGroup);

  const maxAniso = Math.min(8, sceneCtx.renderer.capabilities.getMaxAnisotropy());
  const texLoader = new THREE.TextureLoader();

  // Shared Bathymetry vertex-color material across all tiles (single shader program!)
  const bathyMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
  sceneCtx.setupCsmMaterial(bathyMat);

  let bathyModeActive = false;
  let xrayModeActive = false;
  const terrainMeshes = new Set<THREE.Object3D>();
  const tilesByLod: Record<TerrainLodId, TerrainTileState[]> = {
    lod0: [],
    lod1: [],
    lod2: [],
  };
  const tileGridByLod: Record<TerrainLodId, Array<TerrainTileState | undefined>> = {
    lod0: new Array(manifest.lods.lod0.cols * manifest.lods.lod0.rows),
    lod1: new Array(manifest.lods.lod1.cols * manifest.lods.lod1.rows),
    lod2: new Array(manifest.lods.lod2.cols * manifest.lods.lod2.rows),
  };

  const prevVisibleByTileId = new Map<string, boolean>();
  const newlyLoadedIds = new Set<string>();
  const surfaceChangeListeners = new Set<(dirtyBounds: TerrainBounds[] | null) => void>();
  let pendingDirtyBounds: TerrainBounds[] = [];
  let dirtyFlushTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleSurfaceNotify(bounds: TerrainBounds[]): void {
    if (!bounds.length || surfaceChangeListeners.size === 0) return;
    pendingDirtyBounds.push(...bounds);
    if (dirtyFlushTimer !== null) return;
    dirtyFlushTimer = setTimeout(() => {
      dirtyFlushTimer = null;
      const batch = pendingDirtyBounds;
      pendingDirtyBounds = [];
      if (!batch.length) return;
      for (const listener of surfaceChangeListeners) {
        listener(batch);
      }
    }, 80);
  }

  const hmScale = manifest.conventions.heightmapBinary.scaleFt;
  const hmOffset = manifest.conventions.heightmapBinary.offsetFt;
  const hmNodata = manifest.conventions.heightmapBinary.nodata;

  for (const lodId of ["lod0", "lod1", "lod2"] as TerrainLodId[]) {
    const lodMeta = manifest.lods[lodId];
    for (const meta of lodMeta.tiles) {
      const state: TerrainTileState = {
        id: `${lodId}_r${meta.row}_c${meta.col}`,
        lod: lodId,
        lodMeta,
        meta,
        centerX: 0.5 * (meta.bounds.xMin + meta.bounds.xMax),
        centerZ: 0.5 * (meta.bounds.zMin + meta.bounds.zMax),
        biasY: LOD_BIAS_FT[lodId],
        loaded: false,
        loading: false,
        visible: false,
        elevFt: null,
        topNormals: null,
        topBathyColors: null,
        orthoTex: null,
        orthoMat: null,
        mesh: null,
        lastMaskSignature: "",
      };
      tilesByLod[lodId].push(state);
      tileGridByLod[lodId][meta.row * lodMeta.cols + meta.col] = state;
      prevVisibleByTileId.set(state.id, false);
    }
  }

  function findTileAt(lod: TerrainLodId, x: number, z: number): TerrainTileState | undefined {
    const lodMeta = manifest.lods[lod];
    const b = lodMeta.bounds;
    if (!pointInBounds(x, z, b)) return undefined;
    const col = Math.min(
      lodMeta.cols - 1,
      Math.max(0, Math.floor((x - b.xMin) / lodMeta.tileWidthFt))
    );
    const row = Math.min(
      lodMeta.rows - 1,
      Math.max(0, Math.floor((z - b.zMin) / lodMeta.tileHeightFt))
    );
    const t = tileGridByLod[lod][row * lodMeta.cols + col];
    if (t && pointInBounds(x, z, t.meta.bounds)) return t;
    for (const cand of tilesByLod[lod]) {
      if (pointInBounds(x, z, cand.meta.bounds)) return cand;
    }
    return undefined;
  }

  function fetchHeightmap(relPath: string, nx: number, nz: number): Promise<Float32Array> {
    return fetch(`${baseUrl}${relPath}`)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status} loading ${relPath}`);
        return res.arrayBuffer();
      })
      .then((buf) => {
        const dv = new DataView(buf);
        const count = nx * nz;
        const out = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          const raw = dv.getInt16(i * 2, true);
          out[i] = raw === hmNodata ? -50.0 : raw * hmScale + hmOffset;
        }
        return out;
      });
  }

  function loadTexture(relPath: string): Promise<THREE.Texture> {
    return new Promise((resolve, reject) => {
      texLoader.load(
        `${baseUrl}${relPath}`,
        (tex) => {
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.flipY = true;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.anisotropy = maxAniso;
          tex.needsUpdate = true;
          resolve(tex);
        },
        undefined,
        (err) => reject(err)
      );
    });
  }

  /**
   * Build or rebuild a tile's BufferGeometry with:
   *  - Exact PlaneGeometry-equivalent UV/vertex layout (row 0 = zMin, col 0 = xMin)
   *  - Hole masking for quads strictly covered by visible higher-LOD tiles (zero z-fighting)
   *  - Vertical -12 ft skirts along all exposed perimeter & hole edges (zero cracks)
   *  - BVH bounds tree for 60 fps hover & 3D measurement
   */
  function rebuildTileGeometry(
    tile: TerrainTileState,
    occluders: TerrainBounds[]
  ): void {
    if (!tile.elevFt || !tile.topNormals || !tile.topBathyColors) return;

    const { nx, nz, dx, dz } = tile.lodMeta;
    const { xMin, zMin } = tile.meta.bounds;
    const colsQ = nx - 1;
    const rowsQ = nz - 1;

    // Mask signature so we don't rebuild if occluder state didn't change
    const sig = occluders
      .map((b) => `${b.xMin},${b.xMax},${b.zMin},${b.zMax}`)
      .join("|");
    if (tile.mesh && sig === tile.lastMaskSignature) return;
    tile.lastMaskSignature = sig;

    const activeQuad = new Uint8Array(colsQ * rowsQ);
    let activeCount = 0;
    for (let r = 0; r < rowsQ; r++) {
      const qz = zMin + (r + 0.5) * dz;
      for (let c = 0; c < colsQ; c++) {
        const qx = xMin + (c + 0.5) * dx;
        let occluded = false;
        for (let k = 0; k < occluders.length; k++) {
          const b = occluders[k];
          if (qx >= b.xMin && qx <= b.xMax && qz >= b.zMin && qz <= b.zMax) {
            occluded = true;
            break;
          }
        }
        const flag = occluded ? 0 : 1;
        activeQuad[r * colsQ + c] = flag;
        activeCount += flag;
      }
    }

    // Collect exposed boundary edges needing a -12 ft vertical skirt
    // Tuple: [v0Idx, v1Idx, windingFlip]:
    //   North exposed edge (col c -> c+1): outward -Z => (T0, T1, B1), (T0, B1, B0)
    //   South exposed edge (col c -> c+1): outward +Z => (T0, B1, T1), (T0, B0, B1)
    //   West exposed edge (row r -> r+1): outward -X => (T0, B1, T1), (T0, B0, B1)
    //   East exposed edge (row r -> r+1): outward +X => (T0, T1, B1), (T0, B1, B0)
    const skirtPairs: Array<[number, number, boolean]> = [];
    for (let r = 0; r < rowsQ; r++) {
      for (let c = 0; c < colsQ; c++) {
        if (!activeQuad[r * colsQ + c]) continue;
        const iNW = r * nx + c;
        const iNE = iNW + 1;
        const iSW = iNW + nx;
        const iSE = iSW + 1;

        if (r === 0 || !activeQuad[(r - 1) * colsQ + c]) {
          skirtPairs.push([iNW, iNE, false]); // North
        }
        if (r === rowsQ - 1 || !activeQuad[(r + 1) * colsQ + c]) {
          skirtPairs.push([iSW, iSE, true]); // South
        }
        if (c === 0 || !activeQuad[r * colsQ + (c - 1)]) {
          skirtPairs.push([iNW, iSW, true]); // West
        }
        if (c === colsQ - 1 || !activeQuad[r * colsQ + (c + 1)]) {
          skirtPairs.push([iNE, iSE, false]); // East
        }
      }
    }

    const topVertCount = nx * nz;
    const skirtVertMap = new Map<number, number>();
    const skirtSrcIndices: number[] = [];
    const getSkirtIdx = (topIdx: number): number => {
      let sIdx = skirtVertMap.get(topIdx);
      if (sIdx === undefined) {
        sIdx = topVertCount + skirtSrcIndices.length;
        skirtVertMap.set(topIdx, sIdx);
        skirtSrcIndices.push(topIdx);
      }
      return sIdx;
    };

    for (let i = 0; i < skirtPairs.length; i++) {
      getSkirtIdx(skirtPairs[i][0]);
      getSkirtIdx(skirtPairs[i][1]);
    }

    const totalVerts = topVertCount + skirtSrcIndices.length;
    const positions = new Float32Array(totalVerts * 3);
    const normals = new Float32Array(totalVerts * 3);
    const uvs = new Float32Array(totalVerts * 2);
    const colors = new Float32Array(totalVerts * 3);

    // Populate top surface vertices (matching PlaneGeometry(W, H, nx-1, nz-1).rotateX(-PI/2))
    for (let r = 0; r < nz; r++) {
      const lz = zMin + r * dz - tile.centerZ;
      const vCoord = 1.0 - r / (nz - 1);
      for (let c = 0; c < nx; c++) {
        const idx = r * nx + c;
        const lx = xMin + c * dx - tile.centerX;
        const uCoord = c / (nx - 1);
        positions[idx * 3] = lx;
        positions[idx * 3 + 1] = tile.elevFt[idx] + tile.biasY;
        positions[idx * 3 + 2] = lz;
        uvs[idx * 2] = uCoord;
        uvs[idx * 2 + 1] = vCoord;
      }
    }
    normals.set(tile.topNormals, 0);
    colors.set(tile.topBathyColors, 0);

    // Populate skirt bottom vertices (-12 ft vertical drop)
    for (let k = 0; k < skirtSrcIndices.length; k++) {
      const src = skirtSrcIndices[k];
      const dst = topVertCount + k;
      positions[dst * 3] = positions[src * 3];
      positions[dst * 3 + 1] = positions[src * 3 + 1] - SKIRT_DEPTH_FT;
      positions[dst * 3 + 2] = positions[src * 3 + 2];
      normals[dst * 3] = normals[src * 3];
      normals[dst * 3 + 1] = normals[src * 3 + 1];
      normals[dst * 3 + 2] = normals[src * 3 + 2];
      uvs[dst * 2] = uvs[src * 2];
      uvs[dst * 2 + 1] = uvs[src * 2 + 1];
      colors[dst * 3] = colors[src * 3];
      colors[dst * 3 + 1] = colors[src * 3 + 1];
      colors[dst * 3 + 2] = colors[src * 3 + 2];
    }

    const totalTris = activeCount * 2 + skirtPairs.length * 2;
    const indices = new Uint32Array(totalTris * 3);
    let ptr = 0;

    for (let r = 0; r < rowsQ; r++) {
      for (let c = 0; c < colsQ; c++) {
        if (!activeQuad[r * colsQ + c]) continue;
        const a = r * nx + c;
        const b = a + 1;
        const cc = a + nx;
        const d = cc + 1;
        indices[ptr++] = a;
        indices[ptr++] = cc;
        indices[ptr++] = d;
        indices[ptr++] = a;
        indices[ptr++] = d;
        indices[ptr++] = b;
      }
    }

    for (let i = 0; i < skirtPairs.length; i++) {
      const [t0, t1, flip] = skirtPairs[i];
      const b0 = skirtVertMap.get(t0)!;
      const b1 = skirtVertMap.get(t1)!;
      if (!flip) {
        indices[ptr++] = t0;
        indices[ptr++] = t1;
        indices[ptr++] = b1;
        indices[ptr++] = t0;
        indices[ptr++] = b1;
        indices[ptr++] = b0;
      } else {
        indices[ptr++] = t0;
        indices[ptr++] = b1;
        indices[ptr++] = t1;
        indices[ptr++] = t0;
        indices[ptr++] = b0;
        indices[ptr++] = b1;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    if (totalTris > 0) {
      geo.computeBoundsTree();
    }

    if (tile.mesh) {
      const oldGeo = tile.mesh.geometry;
      tile.mesh.geometry = geo;
      oldGeo.disposeBoundsTree?.();
      oldGeo.dispose();
    } else {
      const mat = new THREE.MeshStandardMaterial({
        map: tile.orthoTex,
        roughness: 0.92,
        metalness: 0.02,
        transparent: xrayModeActive,
        opacity: xrayModeActive ? 0.44 : 1.0,
        depthWrite: !xrayModeActive,
        polygonOffset: tile.lod !== "lod2",
        polygonOffsetFactor: tile.lod === "lod0" ? 2 : tile.lod === "lod1" ? 1 : 0,
        polygonOffsetUnits: tile.lod === "lod0" ? 2 : tile.lod === "lod1" ? 1 : 0,
      });
      sceneCtx.setupCsmMaterial(mat);
      tile.orthoMat = mat;

      const mesh = new THREE.Mesh(geo, bathyModeActive ? bathyMat : mat);
      mesh.name = `terrain-${tile.id}`;
      mesh.position.set(tile.centerX, 0, tile.centerZ);
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.renderOrder = xrayModeActive ? 1 : 0;
      mesh.userData.noExport = true;
      mesh.userData.isTownTerrain = true;
      tile.mesh = mesh;
      terrainMeshes.add(mesh);
      terrainGroup.add(mesh);
      mesh.updateMatrixWorld(true);
    }
  }

  function syncVisibilityAndMasks(cameraPos: THREE.Vector3): void {
    const lod2ShowDist = options.isSoftwareRenderer ? 12000 : 18500;
    const lod2HideDist = options.isSoftwareRenderer ? 15000 : 22500;

    // 1. Update visibility of loaded LOD2 tiles with hysteresis
    const visibleLod2Bounds: TerrainBounds[] = [];
    for (const t of tilesByLod.lod2) {
      if (!t.loaded || !t.mesh) continue;
      const d = Math.sqrt(distSqToBounds(cameraPos.x, cameraPos.z, t.meta.bounds));
      // Also account for camera height so zooming way out switches cleanly to LOD1
      const effD = Math.hypot(d, Math.max(0, cameraPos.y - 100));
      if (t.visible) {
        if (effD > lod2HideDist) t.visible = false;
      } else {
        if (effD < lod2ShowDist) t.visible = true;
      }
      t.mesh.visible = t.visible;
      if (t.visible) visibleLod2Bounds.push(t.meta.bounds);
    }

    // 2. Keep loaded LOD1 tiles visible and mask out visible LOD2 areas
    const visibleLod1Or2Bounds: TerrainBounds[] = [...visibleLod2Bounds];
    for (const t of tilesByLod.lod1) {
      if (!t.loaded || !t.mesh) continue;
      t.visible = true;
      t.mesh.visible = true;
      visibleLod1Or2Bounds.push(t.meta.bounds);

      // Find any visible LOD2 tiles overlapping this LOD1 tile
      const overlaps: TerrainBounds[] = [];
      for (const b2 of visibleLod2Bounds) {
        if (
          b2.xMin < t.meta.bounds.xMax &&
          b2.xMax > t.meta.bounds.xMin &&
          b2.zMin < t.meta.bounds.zMax &&
          b2.zMax > t.meta.bounds.zMin
        ) {
          overlaps.push(b2);
        }
      }
      rebuildTileGeometry(t, overlaps);
      const idxAttr = t.mesh.geometry.getIndex();
      if (idxAttr && idxAttr.count === 0) {
        t.mesh.visible = false;
        t.visible = false;
      }
    }

    // 3. Keep LOD0 visible around outer perimeter and mask out all visible LOD1/LOD2 tiles
    for (const t of tilesByLod.lod0) {
      if (!t.loaded || !t.mesh) continue;
      t.visible = true;
      t.mesh.visible = true;
      rebuildTileGeometry(t, visibleLod1Or2Bounds);
    }

    const changedBounds: TerrainBounds[] = [];
    for (const lod of ["lod2", "lod1", "lod0"] as TerrainLodId[]) {
      for (const t of tilesByLod[lod]) {
        const prevVis = prevVisibleByTileId.get(t.id) ?? false;
        const isNew = newlyLoadedIds.has(t.id);
        if (t.visible !== prevVis || (t.visible && isNew)) {
          changedBounds.push(t.meta.bounds);
        }
        prevVisibleByTileId.set(t.id, t.visible);
      }
    }
    newlyLoadedIds.clear();
    scheduleSurfaceNotify(changedBounds);
  }

  async function loadTile(tile: TerrainTileState): Promise<void> {
    if (tile.loaded || tile.loading) return;
    tile.loading = true;
    try {
      const [elevFt, orthoTex] = await Promise.all([
        fetchHeightmap(tile.meta.heightmap, tile.lodMeta.nx, tile.lodMeta.nz),
        loadTexture(tile.meta.texture),
      ]);
      tile.elevFt = elevFt;
      tile.topNormals = computeGridTopNormals(
        elevFt,
        tile.lodMeta.nx,
        tile.lodMeta.nz,
        tile.lodMeta.dx,
        tile.lodMeta.dz
      );
      tile.topBathyColors = computeTileBathyColors(elevFt);
      tile.orthoTex = orthoTex;
      tile.loaded = true;
      tile.visible = true;
      newlyLoadedIds.add(tile.id);

      rebuildTileGeometry(tile, []);
      options.onTileLoaded?.({
        lod: tile.lod,
        meta: tile.meta,
        lodMeta: tile.lodMeta,
        elevFt,
      });
    } catch (err) {
      console.warn(`Terrain tile ${tile.id} failed to load:`, err);
    } finally {
      tile.loading = false;
    }
  }

  // Load LOD0 immediately before returning so full 64,000' peninsula is visible on frame 1
  await Promise.all(tilesByLod.lod0.map((t) => loadTile(t)));
  syncVisibilityAndMasks(sceneCtx.camera.position);

  // Stream LOD2 + LOD1 tiles smoothly in background, prioritized by distance to camera target
  const MAX_CONCURRENT = 4;
  let activeFetches = 0;
  let lastTargetX = sceneCtx.controls.tTarget.x;
  let lastTargetZ = sceneCtx.controls.tTarget.z;
  let needsVisibilitySync = false;

  function pumpStreamQueue(): void {
    if (activeFetches >= MAX_CONCURRENT) return;
    const pending: Array<{ tile: TerrainTileState; score: number }> = [];
    for (const lod of ["lod2", "lod1"] as TerrainLodId[]) {
      for (const t of tilesByLod[lod]) {
        if (!t.loaded && !t.loading) {
          const d = Math.sqrt(distSqToBounds(lastTargetX, lastTargetZ, t.meta.bounds));
          // Slightly prefer LOD2 near target so harbor & pier waterfront pop in sharp immediately
          const lodBias = lod === "lod2" ? 0 : 900;
          pending.push({ tile: t, score: d + lodBias });
        }
      }
    }
    if (!pending.length) return;
    pending.sort((a, b) => a.score - b.score);

    while (activeFetches < MAX_CONCURRENT && pending.length > 0) {
      const next = pending.shift()!;
      activeFetches++;
      void loadTile(next.tile).then(() => {
        activeFetches--;
        needsVisibilitySync = true;
        pumpStreamQueue();
      });
    }
  }

  pumpStreamQueue();

  function sampleElevationNAVD88(x: number, z: number): number | null {
    for (const lod of ["lod2", "lod1", "lod0"] as TerrainLodId[]) {
      const t = findTileAt(lod, x, z);
      if (!t || !t.loaded || !t.elevFt) continue;
      return sampleGridBilinear(
        t.elevFt,
        t.lodMeta.nx,
        t.lodMeta.nz,
        t.lodMeta.dx,
        t.lodMeta.dz,
        t.meta.bounds,
        x,
        z
      );
    }
    return null;
  }

  function sampleRenderedSurfaceY(x: number, z: number): number | null {
    for (const lod of ["lod2", "lod1", "lod0"] as TerrainLodId[]) {
      const t = findTileAt(lod, x, z);
      if (t && t.loaded && t.visible && t.elevFt) {
        return (
          sampleGridTriangulated(
            t.elevFt,
            t.lodMeta.nx,
            t.lodMeta.nz,
            t.lodMeta.dx,
            t.lodMeta.dz,
            t.meta.bounds,
            x,
            z
          ) + t.biasY
        );
      }
    }
    for (const lod of ["lod2", "lod1", "lod0"] as TerrainLodId[]) {
      const t = findTileAt(lod, x, z);
      if (t && t.loaded && t.elevFt) {
        return (
          sampleGridTriangulated(
            t.elevFt,
            t.lodMeta.nx,
            t.lodMeta.nz,
            t.lodMeta.dx,
            t.lodMeta.dz,
            t.meta.bounds,
            x,
            z
          ) + t.biasY
        );
      }
    }
    return null;
  }

  function onSurfaceChanged(listener: (dirtyBounds: TerrainBounds[] | null) => void): () => void {
    surfaceChangeListeners.add(listener);
    return () => {
      surfaceChangeListeners.delete(listener);
    };
  }

  function setBathymetryMode(enabled: boolean): void {
    bathyModeActive = enabled;
    for (const lod of ["lod0", "lod1", "lod2"] as TerrainLodId[]) {
      for (const t of tilesByLod[lod]) {
        if (!t.mesh || !t.orthoMat) continue;
        t.mesh.material = enabled ? bathyMat : t.orthoMat;
      }
    }
  }

  function setXrayMode(enabled: boolean): void {
    xrayModeActive = enabled;
    bathyMat.transparent = enabled;
    bathyMat.opacity = enabled ? 0.44 : 1.0;
    bathyMat.depthWrite = !enabled;
    bathyMat.needsUpdate = true;

    for (const lod of ["lod0", "lod1", "lod2"] as TerrainLodId[]) {
      for (const t of tilesByLod[lod]) {
        if (t.orthoMat) {
          t.orthoMat.transparent = enabled;
          t.orthoMat.opacity = enabled ? 0.44 : 1.0;
          t.orthoMat.depthWrite = !enabled;
          t.orthoMat.needsUpdate = true;
        }
        if (t.mesh) {
          t.mesh.renderOrder = enabled ? 1 : 0;
        }
      }
    }
  }

  function getRaycastTargets(): THREE.Object3D[] {
    const out: THREE.Object3D[] = [];
    for (const lod of ["lod2", "lod1", "lod0"] as TerrainLodId[]) {
      for (const t of tilesByLod[lod]) {
        if (t.loaded && t.mesh && t.visible) {
          out.push(t.mesh);
        }
      }
    }
    return out;
  }

  function isTerrainMesh(obj: THREE.Object3D): boolean {
    return terrainMeshes.has(obj);
  }

  let lastCamX = Number.NaN;
  let lastCamY = Number.NaN;
  let lastCamZ = Number.NaN;

  function update(cameraPos: THREE.Vector3, targetPos: THREE.Vector3): void {
    lastTargetX = targetPos.x;
    lastTargetZ = targetPos.z;
    const moved =
      Number.isNaN(lastCamX) ||
      Math.abs(cameraPos.x - lastCamX) > 250 ||
      Math.abs(cameraPos.y - lastCamY) > 250 ||
      Math.abs(cameraPos.z - lastCamZ) > 250;

    if (needsVisibilitySync || moved) {
      needsVisibilitySync = false;
      lastCamX = cameraPos.x;
      lastCamY = cameraPos.y;
      lastCamZ = cameraPos.z;
      syncVisibilityAndMasks(cameraPos);
      pumpStreamQueue();
    }
  }

  function getStats() {
    let visibleTiles = 0;
    const countLoaded = (lod: TerrainLodId) => {
      let n = 0;
      for (const t of tilesByLod[lod]) {
        if (t.loaded) n++;
        if (t.visible) visibleTiles++;
      }
      return n;
    };
    return {
      lod0Loaded: countLoaded("lod0"),
      lod1Loaded: countLoaded("lod1"),
      lod2Loaded: countLoaded("lod2"),
      visibleTiles,
    };
  }

  return {
    manifest,
    group: terrainGroup,
    sampleElevationNAVD88,
    sampleRenderedSurfaceY,
    onSurfaceChanged,
    setBathymetryMode,
    setXrayMode,
    getRaycastTargets,
    isTerrainMesh,
    update,
    getStats,
  };
}
