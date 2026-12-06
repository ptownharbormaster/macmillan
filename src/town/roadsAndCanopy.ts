import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData, RoadSegment } from "../core/types";
import type { LabelManager } from "../ui/labels";

export interface RoadVertRange {
  segmentIdx: number;
  vStart: number;
  vEnd: number;
}

export type RoadColorFn = (seg: RoadSegment) => THREE.Color | number | null;

export interface RoadsFile {
  version: number;
  segmentCount: number;
  totalLengthFt: number;
  totalMiles: number;
  classCounts: Record<string, number>;
  segments: RoadSegment[];
}

export interface CanopyManifest {
  version: number;
  file: string;
  count: number;
  dtype: string;
  endianness: string;
  strideBytes: number;
  speciesCounts: Record<string, number>;
}

export interface RoadsAndCanopyController {
  roadsGroup: THREE.Group;
  canopyGroup: THREE.Group;
  roadMesh: THREE.Mesh;
  markingsMesh: THREE.Mesh;
  segments: RoadSegment[];
  roadVertRanges: RoadVertRange[];
  treeCount: number;
  setRoadTint: (colorFn: RoadColorFn) => void;
  resetRoadTints: () => void;
  setXrayMode: (enabled: boolean) => void;
  getRoadFromHit: (obj: THREE.Object3D, faceIndex?: number | null) => RoadSegment | null;
}

const ROAD_STYLE: Record<
  RoadSegment["cls"],
  { hex: number; yOffset: number }
> = {
  local: { hex: 0x565c64, yOffset: 0.35 },
  trail: { hex: 0xc6ac82, yOffset: 0.37 },
  commercial: { hex: 0x656b73, yOffset: 0.39 },
  arterial: { hex: 0x454b54, yOffset: 0.41 },
  runway: { hex: 0x262b33, yOffset: 0.43 },
  route6: { hex: 0x393f47, yOffset: 0.45 },
};

function appendDashStrip(
  pos: number[],
  col: number[],
  pts: Array<[number, number, number]>,
  widthFt: number,
  yBias: number,
  dashLen: number,
  gapLen: number,
  color: THREE.Color,
  lateralOffset = 0
): void {
  const halfW = widthFt * 0.5;
  const cycle = dashLen + gapLen;
  let accum = 0;

  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, z0, e0] = pts[i];
    const [x1, z1, e1] = pts[i + 1];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const segLen = Math.hypot(dx, dz);
    if (segLen < 0.5) continue;
    const ux = dx / segLen;
    const uz = dz / segLen;
    const rx = -uz;
    const rz = ux;

    let s = 0;
    while (s < segLen) {
      const mod = (accum + s) % cycle;
      if (mod < dashLen) {
        const take = Math.min(dashLen - mod, segLen - s);
        const sEnd = s + take;
        if (take > 0.5) {
          const t0 = s / segLen;
          const t1 = sEnd / segLen;
          const cx0 = x0 + dx * t0 + rx * lateralOffset;
          const cz0 = z0 + dz * t0 + rz * lateralOffset;
          const cy0 = e0 + (e1 - e0) * t0 + yBias;
          const cx1 = x0 + dx * t1 + rx * lateralOffset;
          const cz1 = z0 + dz * t1 + rz * lateralOffset;
          const cy1 = e0 + (e1 - e0) * t1 + yBias;

          const l0x = cx0 - rx * halfW;
          const l0z = cz0 - rz * halfW;
          const r0x = cx0 + rx * halfW;
          const r0z = cz0 + rz * halfW;
          const l1x = cx1 - rx * halfW;
          const l1z = cz1 - rz * halfW;
          const r1x = cx1 + rx * halfW;
          const r1z = cz1 + rz * halfW;

          pos.push(
            l0x, cy0, l0z, r0x, cy0, r0z, r1x, cy1, r1z,
            l0x, cy0, l0z, r1x, cy1, r1z, l1x, cy1, l1z
          );
          for (let k = 0; k < 6; k++) col.push(color.r, color.g, color.b);
        }
        s = sEnd;
      } else {
        const skip = Math.min(cycle - mod, segLen - s);
        s += skip;
      }
    }
    accum += segLen;
  }
}

function makeRoadRibbons(segments: RoadSegment[]): {
  roadMesh: THREE.Mesh;
  markingsMesh: THREE.Mesh;
  roadVertRanges: RoadVertRange[];
  triToSegmentIdx: Int32Array;
  baseColors: Float32Array;
} {
  const pos: number[] = [];
  const col: number[] = [];
  const triToSegmentIdx: number[] = [];
  const roadVertRanges: RoadVertRange[] = [];

  const markPos: number[] = [];
  const markCol: number[] = [];

  const tmpCol = new THREE.Color();
  const cCenterYellow = new THREE.Color(0xeab308);
  const cRunwayWhite = new THREE.Color(0xf1f5f9);

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    const pts = seg.pts;
    if (pts.length < 2) {
      const vNow = pos.length / 3;
      roadVertRanges.push({ segmentIdx: sIdx, vStart: vNow, vEnd: vNow });
      continue;
    }

    const style = ROAD_STYLE[seg.cls] || ROAD_STYLE.local;
    tmpCol.setHex(style.hex);
    const halfW = Math.max(3.5, seg.widthFt * 0.5);
    const yOff = style.yOffset;

    const vStart = pos.length / 3;

    // Compute mitered left/right ribbon stations along polyline
    const n = pts.length;
    const lx = new Float64Array(n);
    const lz = new Float64Array(n);
    const rx = new Float64Array(n);
    const rz = new Float64Array(n);
    const py = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      py[i] = pts[i][2] + yOff;

      let nx = 0;
      let nz = 0;
      if (i === 0) {
        const dx = pts[1][0] - pts[0][0];
        const dz = pts[1][1] - pts[0][1];
        const len = Math.max(1e-4, Math.hypot(dx, dz));
        nx = -dz / len;
        nz = dx / len;
      } else if (i === n - 1) {
        const dx = pts[n - 1][0] - pts[n - 2][0];
        const dz = pts[n - 1][1] - pts[n - 2][1];
        const len = Math.max(1e-4, Math.hypot(dx, dz));
        nx = -dz / len;
        nz = dx / len;
      } else {
        const dx0 = pts[i][0] - pts[i - 1][0];
        const dz0 = pts[i][1] - pts[i - 1][1];
        const l0 = Math.max(1e-4, Math.hypot(dx0, dz0));
        const n0x = -dz0 / l0;
        const n0z = dx0 / l0;

        const dx1 = pts[i + 1][0] - pts[i][0];
        const dz1 = pts[i + 1][1] - pts[i][1];
        const l1 = Math.max(1e-4, Math.hypot(dx1, dz1));
        const n1x = -dz1 / l1;
        const n1z = dx1 / l1;

        const bx = n0x + n1x;
        const bz = n0z + n1z;
        const bLen = Math.hypot(bx, bz);
        if (bLen < 1e-3) {
          nx = n0x;
          nz = n0z;
        } else {
          const ux = bx / bLen;
          const uz = bz / bLen;
          const dot = Math.max(0.45, ux * n0x + uz * n0z);
          const scale = Math.min(1.6, 1 / dot);
          nx = ux * scale;
          nz = uz * scale;
        }
      }

      lx[i] = pts[i][0] - nx * halfW;
      lz[i] = pts[i][1] - nz * halfW;
      rx[i] = pts[i][0] + nx * halfW;
      rz[i] = pts[i][1] + nz * halfW;
    }

    for (let i = 0; i < n - 1; i++) {
      // +Y upward winding: (L_i, R_i, R_{i+1}) and (L_i, R_{i+1}, L_{i+1})
      pos.push(
        lx[i], py[i], lz[i],
        rx[i], py[i], rz[i],
        rx[i + 1], py[i + 1], rz[i + 1],

        lx[i], py[i], lz[i],
        rx[i + 1], py[i + 1], rz[i + 1],
        lx[i + 1], py[i + 1], lz[i + 1]
      );
      for (let k = 0; k < 6; k++) {
        col.push(tmpCol.r, tmpCol.g, tmpCol.b);
      }
      triToSegmentIdx.push(sIdx, sIdx);
    }

    const vEnd = pos.length / 3;
    roadVertRanges.push({ segmentIdx: sIdx, vStart, vEnd });

    // Subtle dashed centerline on Route 6 & crisp centerline + edge markings on PVC Runway 07/25
    if (seg.cls === "route6") {
      appendDashStrip(markPos, markCol, pts, 1.0, 0.51, 20, 22, cCenterYellow, 0);
    } else if (seg.cls === "runway" && seg.name.includes("Runway")) {
      appendDashStrip(markPos, markCol, pts, 3.0, 0.51, 90, 70, cRunwayWhite, 0);
      appendDashStrip(markPos, markCol, pts, 1.4, 0.50, 500, 0, cRunwayWhite, -46);
      appendDashStrip(markPos, markCol, pts, 1.4, 0.50, 500, 0, cRunwayWhite, 46);
    }
  }

  const baseColors = new Float32Array(col);
  const roadGeo = new THREE.BufferGeometry();
  roadGeo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  roadGeo.setAttribute(
    "color",
    new THREE.BufferAttribute(new Float32Array(baseColors), 3)
  );
  roadGeo.computeVertexNormals();
  roadGeo.computeBoundingBox();
  roadGeo.computeBoundingSphere();

  const roadMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const roadMesh = new THREE.Mesh(roadGeo, roadMat);
  roadMesh.name = "town-roads-ribbons";
  roadMesh.receiveShadow = true;
  roadMesh.geometry.computeBoundsTree(
    { indirect: true } as unknown as Parameters<THREE.BufferGeometry["computeBoundsTree"]>[0]
  );
  const roadUd = roadMesh.userData as ClickableUserData;
  roadUd.inspKey = "townRoad";
  roadUd.noExport = true;

  const markGeo = new THREE.BufferGeometry();
  markGeo.setAttribute("position", new THREE.Float32BufferAttribute(markPos, 3));
  markGeo.setAttribute("color", new THREE.Float32BufferAttribute(markCol, 3));
  markGeo.computeVertexNormals();
  markGeo.computeBoundingBox();
  markGeo.computeBoundingSphere();

  const markMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.78,
    metalness: 0.02,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  const markingsMesh = new THREE.Mesh(markGeo, markMat);
  markingsMesh.name = "town-road-markings";
  markingsMesh.receiveShadow = true;
  (markingsMesh.userData as ClickableUserData).noExport = true;

  return {
    roadMesh,
    markingsMesh,
    roadVertRanges,
    triToSegmentIdx: new Int32Array(triToSegmentIdx),
    baseColors,
  };
}

function addCorridorLabels(
  segments: RoadSegment[],
  labels: LabelManager
): void {
  const pickRepPoint = (
    pred: (s: RoadSegment) => boolean,
    targetX?: number
  ): [number, number, number] | null => {
    const matches = segments.filter(pred);
    if (!matches.length) return null;
    let best = matches[0];
    if (targetX !== undefined) {
      let bestDist = Infinity;
      for (const s of matches) {
        const mid = s.pts[Math.floor(s.pts.length * 0.5)];
        const d = Math.abs(mid[0] - targetX);
        if (d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
    } else {
      best = matches.reduce((a, b) => (b.lengthFt > a.lengthFt ? b : a));
    }
    const p = best.pts[Math.floor(best.pts.length * 0.5)];
    return [p[0], p[2] + 8, p[1]];
  };

  const rt6West = pickRepPoint((s) => s.cls === "route6", -2200);
  if (rt6West) {
    labels.addLabelWorld("Route 6", rt6West[0], rt6West[1], rt6West[2], "", "roads", {
      minDistFt: 1600,
      maxDistFt: 24000,
    });
  }
  const rt6East = pickRepPoint((s) => s.cls === "route6", 4500);
  if (rt6East) {
    labels.addLabelWorld("Route 6", rt6East[0], rt6East[1], rt6East[2], "", "roads", {
      minDistFt: 2200,
      maxDistFt: 24000,
    });
  }

  const bradford = pickRepPoint(
    (s) => s.cls === "arterial" && s.name === "Bradford Street",
    -150
  );
  if (bradford) {
    labels.addLabelWorld("Bradford St", bradford[0], bradford[1], bradford[2], "", "roads", {
      minDistFt: 850,
      maxDistFt: 10500,
    });
  }

  const commercial = pickRepPoint(
    (s) => s.cls === "commercial" && s.name === "Commercial Street",
    -450
  );
  if (commercial) {
    labels.addLabelWorld(
      "Commercial St",
      commercial[0],
      commercial[1],
      commercial[2],
      "",
      "roads",
      { minDistFt: 650, maxDistFt: 9000 }
    );
  }

  const runway = pickRepPoint(
    (s) => s.cls === "runway" && s.name.includes("Runway")
  );
  if (runway) {
    labels.addLabelWorld(
      "PVC Runway 07/25",
      runway[0],
      runway[1] + 4,
      runway[2],
      "town-landmark",
      "roads",
      { minDistFt: 900, maxDistFt: 22000 }
    );
  }

  const bikeTrail = pickRepPoint(
    (s) => s.cls === "trail" && s.name.includes("Province Lands")
  );
  if (bikeTrail) {
    labels.addLabelWorld(
      "Province Lands Bike Trail",
      bikeTrail[0],
      bikeTrail[1],
      bikeTrail[2],
      "",
      "roads",
      { minDistFt: 1200, maxDistFt: 14000 }
    );
  }
}

function buildEvergreenCrownGeometry(): THREE.BufferGeometry {
  // Normalized unit height (0.28..1.0 above tree base), radius ~0.32
  const lower = new THREE.ConeGeometry(0.32, 0.46, 6, 1, true);
  lower.translate(0, 0.51, 0);
  const upper = new THREE.ConeGeometry(0.24, 0.46, 6, 1, true);
  upper.translate(0, 0.77, 0);
  const merged = mergeGeometries([lower, upper], false);
  lower.dispose();
  upper.dispose();
  merged.computeVertexNormals();
  return merged;
}

function buildDeciduousCrownGeometry(): THREE.BufferGeometry {
  // Multi-lobe stylized Cape coastal canopy (0.30..1.0 above tree base)
  const mainLobe = new THREE.IcosahedronGeometry(0.36, 0);
  mainLobe.scale(1.08, 0.86, 1.08);
  mainLobe.translate(0, 0.68, 0);

  const sideA = new THREE.IcosahedronGeometry(0.24, 0);
  sideA.translate(0.16, 0.58, 0.11);

  const merged = mergeGeometries([mainLobe, sideA], false);
  mainLobe.dispose();
  sideA.dispose();
  merged.computeVertexNormals();
  return merged;
}

export async function buildRoadsAndCanopy(
  sceneCtx: SceneContext,
  labels: LabelManager
): Promise<RoadsAndCanopyController> {
  const base = import.meta.env.BASE_URL;
  const [roadsRes, canopyManifestRes, treesBinRes] = await Promise.all([
    fetch(`${base}data/roads/roads.json`),
    fetch(`${base}data/canopy/manifest.json`),
    fetch(`${base}data/canopy/trees.bin`),
  ]);

  if (!roadsRes.ok) throw new Error(`Failed to fetch roads.json (${roadsRes.status})`);
  if (!canopyManifestRes.ok) {
    throw new Error(`Failed to fetch canopy/manifest.json (${canopyManifestRes.status})`);
  }
  if (!treesBinRes.ok) throw new Error(`Failed to fetch canopy/trees.bin (${treesBinRes.status})`);

  const [roadsData, canopyManifest, treesBuf] = await Promise.all([
    roadsRes.json() as Promise<RoadsFile>,
    canopyManifestRes.json() as Promise<CanopyManifest>,
    treesBinRes.arrayBuffer(),
  ]);

  // 1. Roads Layer
  const roadsGroup = new THREE.Group();
  roadsGroup.name = "town-roads";
  sceneCtx.layers.registerLayer("roads", roadsGroup, true);
  sceneCtx.scene.add(roadsGroup);

  const { roadMesh, markingsMesh, roadVertRanges, triToSegmentIdx, baseColors } = makeRoadRibbons(
    roadsData.segments
  );
  roadsGroup.add(roadMesh, markingsMesh);
  addCorridorLabels(roadsData.segments, labels);
  sceneCtx.setupCsmObject(roadsGroup);

  const tmpRoadCol = new THREE.Color();
  const roadHexCache = new Map<number, [number, number, number]>();
  function setRoadTint(colorFn: RoadColorFn): void {
    const attr = roadMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    const arr = attr.array as Float32Array;
    arr.set(baseColors);

    const segs = roadsData.segments;
    for (let i = 0; i < roadVertRanges.length; i++) {
      const rng = roadVertRanges[i];
      const res = colorFn(segs[rng.segmentIdx]);
      if (res === null) continue;

      let r: number;
      let g: number;
      let b: number;
      if (typeof res === "number") {
        let cached = roadHexCache.get(res);
        if (!cached) {
          tmpRoadCol.setHex(res);
          cached = [tmpRoadCol.r, tmpRoadCol.g, tmpRoadCol.b];
          roadHexCache.set(res, cached);
        }
        r = cached[0];
        g = cached[1];
        b = cached[2];
      } else {
        r = res.r;
        g = res.g;
        b = res.b;
      }

      for (let o = rng.vStart * 3, end = rng.vEnd * 3; o < end; o += 3) {
        arr[o] = r;
        arr[o + 1] = g;
        arr[o + 2] = b;
      }
    }
    attr.needsUpdate = true;
  }

  function resetRoadTints(): void {
    const attr = roadMesh.geometry.getAttribute("color") as THREE.BufferAttribute;
    (attr.array as Float32Array).set(baseColors);
    attr.needsUpdate = true;
  }

  // 2. Tree Canopy Layer (7,767 Int16 records: [x, y_navd88, z, height_ft, species_code])
  const canopyGroup = new THREE.Group();
  canopyGroup.name = "town-canopy";
  sceneCtx.layers.registerLayer("canopy", canopyGroup, true);
  sceneCtx.scene.add(canopyGroup);

  const dv = new DataView(treesBuf);
  const stride = canopyManifest.strideBytes || 10;
  const count = Math.min(canopyManifest.count, Math.floor(treesBuf.byteLength / stride));

  let evergreenCount = 0;
  let deciduousCount = 0;
  for (let i = 0; i < count; i++) {
    const sp = dv.getInt16(i * stride + 8, true);
    if (sp === 1 || sp === 3) deciduousCount++;
    else evergreenCount++;
  }

  const trunkGeo = new THREE.CylinderGeometry(0.32, 0.52, 1.0, 5, 1, true);
  trunkGeo.translate(0, 0.4, 0);
  const trunkMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.94,
    flatShading: true,
  });

  const evergreenGeo = buildEvergreenCrownGeometry();
  const deciduousGeo = buildDeciduousCrownGeometry();
  const foliageMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.88,
    metalness: 0.01,
    flatShading: true,
  });

  const trunkIm = new THREE.InstancedMesh(trunkGeo, trunkMat, count);
  trunkIm.name = "canopy-trunks";
  trunkIm.receiveShadow = true;
  (trunkIm.userData as ClickableUserData).noExport = true;

  const everIm = new THREE.InstancedMesh(evergreenGeo, foliageMat, Math.max(1, evergreenCount));
  everIm.name = "canopy-evergreen";
  everIm.castShadow = !sceneCtx.isSoftwareRenderer;
  everIm.receiveShadow = true;
  everIm.count = evergreenCount;
  (everIm.userData as ClickableUserData).noExport = true;

  const decIm = new THREE.InstancedMesh(deciduousGeo, foliageMat, Math.max(1, deciduousCount));
  decIm.name = "canopy-deciduous";
  decIm.castShadow = !sceneCtx.isSoftwareRenderer;
  decIm.receiveShadow = true;
  decIm.count = deciduousCount;
  (decIm.userData as ClickableUserData).noExport = true;

  const m4 = new THREE.Matrix4();
  const posVec = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const euler = new THREE.Euler();
  const sclVec = new THREE.Vector3();
  const colTmp = new THREE.Color();

  // Species palettes
  const PINE_PALETTE = [0x2b4e31, 0x335937, 0x3b633d, 0x26462b];
  const BEECH_PALETTE = [0x546e3b, 0x627c42, 0x6c8648, 0x4b6435];
  const SCRUB_PALETTE = [0x4c613e, 0x586b45, 0x61734b, 0x445638];
  const SHADE_PALETTE = [0x3e6d37, 0x49793f, 0x538446, 0x376131];
  const BARK_PALETTE = [0x4e3e30, 0x5a4838, 0x45372b];

  let eIdx = 0;
  let dIdx = 0;

  for (let i = 0; i < count; i++) {
    const off = i * stride;
    const tx = dv.getInt16(off, true);
    const ty = dv.getInt16(off + 2, true);
    const tz = dv.getInt16(off + 4, true);
    const th = Math.max(8, dv.getInt16(off + 6, true));
    const sp = dv.getInt16(off + 8, true);

    // Deterministic yaw & width jitter from integer position
    const seed = ((tx * 73856093) ^ (tz * 19349663) ^ (i * 83492791)) >>> 0;
    const u0 = (seed & 0xff) / 255;
    const u1 = ((seed >> 8) & 0xff) / 255;
    const yaw = u0 * Math.PI * 2;
    const spread = 0.88 + u1 * 0.28;

    // Trunk placement (sink base slightly into ground so zero float on slopes)
    const trunkH = th * 0.42;
    const trunkRad = Math.max(0.55, th * 0.032);
    posVec.set(tx, ty - 1.0, tz);
    euler.set(0, yaw, 0);
    quat.setFromEuler(euler);
    sclVec.set(trunkRad, trunkH, trunkRad);
    m4.compose(posVec, quat, sclVec);
    trunkIm.setMatrixAt(i, m4);
    colTmp.setHex(BARK_PALETTE[seed % BARK_PALETTE.length]);
    trunkIm.setColorAt(i, colTmp);

    // Crown placement
    posVec.set(tx, ty - 0.8, tz);
    sclVec.set(th * spread, th, th * spread);
    m4.compose(posVec, quat, sclVec);

    if (sp === 1 || sp === 3) {
      decIm.setMatrixAt(dIdx, m4);
      const pal = sp === 1 ? BEECH_PALETTE : SHADE_PALETTE;
      colTmp.setHex(pal[(seed >> 4) % pal.length]);
      decIm.setColorAt(dIdx, colTmp);
      dIdx++;
    } else {
      everIm.setMatrixAt(eIdx, m4);
      const pal = sp === 0 ? PINE_PALETTE : SCRUB_PALETTE;
      colTmp.setHex(pal[(seed >> 4) % pal.length]);
      everIm.setColorAt(eIdx, colTmp);
      eIdx++;
    }
  }

  trunkIm.instanceMatrix.needsUpdate = true;
  if (trunkIm.instanceColor) trunkIm.instanceColor.needsUpdate = true;
  trunkIm.computeBoundingBox();
  trunkIm.computeBoundingSphere();

  everIm.instanceMatrix.needsUpdate = true;
  if (everIm.instanceColor) everIm.instanceColor.needsUpdate = true;
  everIm.computeBoundingBox();
  everIm.computeBoundingSphere();

  decIm.instanceMatrix.needsUpdate = true;
  if (decIm.instanceColor) decIm.instanceColor.needsUpdate = true;
  decIm.computeBoundingBox();
  decIm.computeBoundingSphere();

  canopyGroup.add(trunkIm);
  if (evergreenCount > 0) canopyGroup.add(everIm);
  if (deciduousCount > 0) canopyGroup.add(decIm);
  sceneCtx.setupCsmObject(canopyGroup);

  function getRoadFromHit(
    obj: THREE.Object3D,
    faceIndex?: number | null
  ): RoadSegment | null {
    if (obj !== roadMesh || faceIndex === undefined || faceIndex === null || faceIndex < 0) {
      return null;
    }
    const geomIndex = roadMesh.geometry.index;
    const origTriIdx = geomIndex
      ? Math.floor(geomIndex.getX(faceIndex * 3) / 3)
      : faceIndex;
    if (origTriIdx < 0 || origTriIdx >= triToSegmentIdx.length) return null;
    const idx = triToSegmentIdx[origTriIdx];
    return roadsData.segments[idx] ?? null;
  }

  function setXrayMode(enabled: boolean): void {
    const rMat = roadMesh.material as THREE.MeshStandardMaterial;
    const mMat = markingsMesh.material as THREE.MeshStandardMaterial;
    rMat.transparent = enabled;
    rMat.opacity = enabled ? 0.45 : 1.0;
    rMat.depthWrite = !enabled;
    rMat.needsUpdate = true;

    mMat.transparent = enabled;
    mMat.opacity = enabled ? 0.45 : 1.0;
    mMat.depthWrite = !enabled;
    mMat.needsUpdate = true;

    roadMesh.renderOrder = enabled ? 1 : 0;
    markingsMesh.renderOrder = enabled ? 1 : 0;
  }

  return {
    roadsGroup,
    canopyGroup,
    roadMesh,
    markingsMesh,
    segments: roadsData.segments,
    roadVertRanges,
    treeCount: count,
    setRoadTint,
    resetRoadTints,
    setXrayMode,
    getRoadFromHit,
  };
}
