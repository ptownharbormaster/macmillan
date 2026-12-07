import * as THREE from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData, RoadSegment } from "../core/types";
import type { LabelManager } from "../ui/labels";
import type { TerrainBounds, TownTerrainController } from "./terrain";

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
  conformToTerrain: (terrain: TownTerrainController, dirtyBounds?: TerrainBounds[] | null) => void;
  getRoadFromHit: (obj: THREE.Object3D, faceIndex?: number | null) => RoadSegment | null;
}

interface SegmentRibbonMeta {
  segIdx: number;
  yOffset: number;
  halfW: number;
  vStart: number;
  bounds: TerrainBounds;
  stationCount: number;
  lx: Float64Array;
  lz: Float64Array;
  cx: Float64Array;
  cz: Float64Array;
  rx: Float64Array;
  rz: Float64Array;
  fallbackY: Float32Array;
  ly: Float32Array;
  cy: Float32Array;
  ry: Float32Array;
}

interface MarkingQuadMeta {
  segIdx: number;
  spanIdx: number;
  t0: number;
  t1: number;
  lateralFrac: number;
  vStart: number;
  yBias: number;
  l0x: number;
  l0z: number;
  r0x: number;
  r0z: number;
  l1x: number;
  l1z: number;
  r1x: number;
  r1z: number;
  fallbackY0: number;
  fallbackY1: number;
}

const MAX_ROAD_SPAN_FT = 20.0;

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

function subdividePolyline(
  pts: Array<[number, number, number]>,
  maxStepFt: number
): Array<[number, number, number]> {
  if (pts.length < 2) return pts;
  const out: Array<[number, number, number]> = [pts[0]];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    const steps = Math.max(1, Math.ceil(len / maxStepFt));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      out.push([
        p0[0] + (p1[0] - p0[0]) * t,
        p0[1] + (p1[1] - p0[1]) * t,
        p0[2] + (p1[2] - p0[2]) * t,
      ]);
    }
  }
  return out;
}

function appendDashStrip(
  pos: number[],
  col: number[],
  markingMetas: MarkingQuadMeta[],
  segIdx: number,
  halfRoadW: number,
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
  const lateralFrac = Math.max(-1, Math.min(1, lateralOffset / Math.max(1e-3, halfRoadW)));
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
        const take = Math.min(dashLen - mod, segLen - s, MAX_ROAD_SPAN_FT);
        const sEnd = s + take;
        if (take > 0.5) {
          const t0 = s / segLen;
          const t1 = sEnd / segLen;
          const cx0 = x0 + dx * t0 + rx * lateralOffset;
          const cz0 = z0 + dz * t0 + rz * lateralOffset;
          const fy0 = e0 + (e1 - e0) * t0;
          const cy0 = fy0 + yBias;
          const cx1 = x0 + dx * t1 + rx * lateralOffset;
          const cz1 = z0 + dz * t1 + rz * lateralOffset;
          const fy1 = e0 + (e1 - e0) * t1;
          const cy1 = fy1 + yBias;

          const l0x = cx0 - rx * halfW;
          const l0z = cz0 - rz * halfW;
          const r0x = cx0 + rx * halfW;
          const r0z = cz0 + rz * halfW;
          const l1x = cx1 - rx * halfW;
          const l1z = cz1 - rz * halfW;
          const r1x = cx1 + rx * halfW;
          const r1z = cz1 + rz * halfW;

          const vStart = pos.length / 3;
          markingMetas.push({
            segIdx,
            spanIdx: i,
            t0,
            t1,
            lateralFrac,
            vStart,
            yBias,
            l0x,
            l0z,
            r0x,
            r0z,
            l1x,
            l1z,
            r1x,
            r1z,
            fallbackY0: fy0,
            fallbackY1: fy1,
          });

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
  segmentMetas: SegmentRibbonMeta[];
  markingMetas: MarkingQuadMeta[];
} {
  const pos: number[] = [];
  const col: number[] = [];
  const triToSegmentIdx: number[] = [];
  const roadVertRanges: RoadVertRange[] = [];
  const segmentMetas: SegmentRibbonMeta[] = [];

  const markPos: number[] = [];
  const markCol: number[] = [];
  const markingMetas: MarkingQuadMeta[] = [];

  const tmpCol = new THREE.Color();
  const cCenterYellow = new THREE.Color(0xeab308);
  const cRunwayWhite = new THREE.Color(0xf1f5f9);

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    if (seg.pts.length < 2) {
      const vNow = pos.length / 3;
      roadVertRanges.push({ segmentIdx: sIdx, vStart: vNow, vEnd: vNow });
      continue;
    }

    const pts = subdividePolyline(seg.pts, MAX_ROAD_SPAN_FT);
    const style = ROAD_STYLE[seg.cls] || ROAD_STYLE.local;
    tmpCol.setHex(style.hex);
    const halfW = Math.max(3.5, seg.widthFt * 0.5);
    const yOff = style.yOffset;

    const vStart = pos.length / 3;

    // Compute mitered left/center/right ribbon stations along subdivided polyline
    const n = pts.length;
    const lx = new Float64Array(n);
    const lz = new Float64Array(n);
    const cx = new Float64Array(n);
    const cz = new Float64Array(n);
    const rx = new Float64Array(n);
    const rz = new Float64Array(n);
    const fallbackY = new Float32Array(n);
    const ly = new Float32Array(n);
    const cy = new Float32Array(n);
    const ry = new Float32Array(n);

    let xMin = Infinity;
    let xMax = -Infinity;
    let zMin = Infinity;
    let zMax = -Infinity;

    for (let i = 0; i < n; i++) {
      const px = pts[i][0];
      const pz = pts[i][1];
      const pyVal = pts[i][2] + yOff;
      cx[i] = px;
      cz[i] = pz;
      fallbackY[i] = pts[i][2];
      ly[i] = pyVal;
      cy[i] = pyVal;
      ry[i] = pyVal;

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

      lx[i] = px - nx * halfW;
      lz[i] = pz - nz * halfW;
      rx[i] = px + nx * halfW;
      rz[i] = pz + nz * halfW;

      xMin = Math.min(xMin, lx[i], rx[i]);
      xMax = Math.max(xMax, lx[i], rx[i]);
      zMin = Math.min(zMin, lz[i], rz[i]);
      zMax = Math.max(zMax, lz[i], rz[i]);
    }

    for (let i = 0; i < n - 1; i++) {
      // 3-vertex L-C-R cross-section (+Y upward winding):
      // Left half: (L_i, C_i, C_{i+1}), (L_i, C_{i+1}, L_{i+1})
      // Right half: (C_i, R_i, R_{i+1}), (C_i, R_{i+1}, C_{i+1})
      pos.push(
        lx[i], ly[i], lz[i],
        cx[i], cy[i], cz[i],
        cx[i + 1], cy[i + 1], cz[i + 1],

        lx[i], ly[i], lz[i],
        cx[i + 1], cy[i + 1], cz[i + 1],
        lx[i + 1], ly[i + 1], lz[i + 1],

        cx[i], cy[i], cz[i],
        rx[i], ry[i], rz[i],
        rx[i + 1], ry[i + 1], rz[i + 1],

        cx[i], cy[i], cz[i],
        rx[i + 1], ry[i + 1], rz[i + 1],
        cx[i + 1], cy[i + 1], cz[i + 1]
      );
      for (let k = 0; k < 12; k++) {
        col.push(tmpCol.r, tmpCol.g, tmpCol.b);
      }
      triToSegmentIdx.push(sIdx, sIdx, sIdx, sIdx);
    }

    const vEnd = pos.length / 3;
    roadVertRanges.push({ segmentIdx: sIdx, vStart, vEnd });
    segmentMetas.push({
      segIdx: sIdx,
      yOffset: yOff,
      halfW,
      vStart,
      bounds: {
        xMin: xMin - 10.0,
        xMax: xMax + 10.0,
        zMin: zMin - 10.0,
        zMax: zMax + 10.0,
      },
      stationCount: n,
      lx,
      lz,
      cx,
      cz,
      rx,
      rz,
      fallbackY,
      ly,
      cy,
      ry,
    });

    // Subtle dashed centerline on Route 6 & crisp centerline + edge markings on PVC Runway 07/25
    if (seg.cls === "route6") {
      appendDashStrip(markPos, markCol, markingMetas, sIdx, halfW, pts, 1.0, 0.51, 20, 22, cCenterYellow, 0);
    } else if (seg.cls === "runway" && seg.name.includes("Runway")) {
      appendDashStrip(markPos, markCol, markingMetas, sIdx, halfW, pts, 3.0, 0.51, 90, 70, cRunwayWhite, 0);
      appendDashStrip(markPos, markCol, markingMetas, sIdx, halfW, pts, 1.4, 0.50, 500, 0, cRunwayWhite, -46);
      appendDashStrip(markPos, markCol, markingMetas, sIdx, halfW, pts, 1.4, 0.50, 500, 0, cRunwayWhite, 46);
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
    segmentMetas,
    markingMetas,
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

  const {
    roadMesh,
    markingsMesh,
    roadVertRanges,
    triToSegmentIdx,
    baseColors,
    segmentMetas,
    markingMetas,
  } = makeRoadRibbons(roadsData.segments);
  const markingMetasBySeg = new Map<number, MarkingQuadMeta[]>();
  for (const mq of markingMetas) {
    let list = markingMetasBySeg.get(mq.segIdx);
    if (!list) {
      list = [];
      markingMetasBySeg.set(mq.segIdx, list);
    }
    list.push(mq);
  }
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

  function boundsOverlap(a: TerrainBounds, b: TerrainBounds): boolean {
    return a.xMin <= b.xMax && a.xMax >= b.xMin && a.zMin <= b.zMax && a.zMax >= b.zMin;
  }

  function interpRoadY(
    meta: SegmentRibbonMeta,
    spanIdx: number,
    t: number,
    lateralFrac: number
  ): number {
    let y0: number;
    let y1: number;
    if (lateralFrac <= 0) {
      const u = lateralFrac + 1;
      y0 = meta.ly[spanIdx] * (1 - u) + meta.cy[spanIdx] * u;
      y1 = meta.ly[spanIdx + 1] * (1 - u) + meta.cy[spanIdx + 1] * u;
    } else {
      const u = lateralFrac;
      y0 = meta.cy[spanIdx] * (1 - u) + meta.ry[spanIdx] * u;
      y1 = meta.cy[spanIdx + 1] * (1 - u) + meta.ry[spanIdx + 1] * u;
    }
    return y0 + (y1 - y0) * t;
  }

  function conformToTerrain(
    terrain: TownTerrainController,
    dirtyBounds?: TerrainBounds[] | null
  ): void {
    if (dirtyBounds !== undefined && dirtyBounds !== null && dirtyBounds.length === 0) {
      return;
    }

    const roadGeo = roadMesh.geometry;
    const roadPosAttr = roadGeo.getAttribute("position") as THREE.BufferAttribute;
    const rArr = roadPosAttr.array as Float32Array;
    const markGeo = markingsMesh.geometry;
    const markPosAttr = markGeo.getAttribute("position") as THREE.BufferAttribute;
    const mArr = markPosAttr.array as Float32Array;

    const sampleY = (x: number, z: number, fallback: number): number =>
      terrain.sampleRenderedSurfaceY(x, z) ?? fallback;

    let anyRoadUpdated = false;
    let anyMarkUpdated = false;

    for (let mIdx = 0; mIdx < segmentMetas.length; mIdx++) {
      const meta = segmentMetas[mIdx];
      if (dirtyBounds && !dirtyBounds.some((b) => boundsOverlap(meta.bounds, b))) {
        continue;
      }

      anyRoadUpdated = true;
      const n = meta.stationCount;
      const yOff = meta.yOffset;
      const { lx, lz, cx, cz, rx, rz, fallbackY, ly, cy, ry } = meta;

      // 1. Sample L, C, R independently at each station
      for (let i = 0; i < n; i++) {
        const fb = fallbackY[i];
        ly[i] = sampleY(lx[i], lz[i], fb) + yOff;
        cy[i] = sampleY(cx[i], cz[i], fb) + yOff;
        ry[i] = sampleY(rx[i], rz[i], fb) + yOff;
      }

      // 2. Transverse crest-clearance pass across L-C and C-R at each station
      const tSteps = Math.max(2, Math.ceil(meta.halfW / 10.0));
      for (let i = 0; i < n; i++) {
        const fb = fallbackY[i];
        for (let k = 1; k < tSteps; k++) {
          const t = k / tSteps;
          const qLx = lx[i] + (cx[i] - lx[i]) * t;
          const qLz = lz[i] + (cz[i] - lz[i]) * t;
          const targetL = sampleY(qLx, qLz, fb) + yOff;
          const curL = ly[i] + (cy[i] - ly[i]) * t;
          if (targetL > curL) {
            const d = targetL - curL;
            ly[i] += d;
            cy[i] += d;
          }

          const qRx = cx[i] + (rx[i] - cx[i]) * t;
          const qRz = cz[i] + (rz[i] - cz[i]) * t;
          const targetR = sampleY(qRx, qRz, fb) + yOff;
          const curR = cy[i] + (ry[i] - cy[i]) * t;
          if (targetR > curR) {
            const d = targetR - curR;
            cy[i] += d;
            ry[i] += d;
          }
        }
      }

      // 3. Longitudinal, diagonal & triangle-interior convex-crest clearance per span
      for (let i = 0; i < n - 1; i++) {
        const fbMid = 0.5 * (fallbackY[i] + fallbackY[i + 1]);

        const liftPair = (
          x0: number,
          z0: number,
          x1: number,
          z1: number,
          aArr: Float32Array,
          ia: number,
          bArr: Float32Array,
          ib: number
        ) => {
          const target = sampleY(0.5 * (x0 + x1), 0.5 * (z0 + z1), fbMid) + yOff;
          const cur = 0.5 * (aArr[ia] + bArr[ib]);
          if (target > cur) {
            const d = target - cur;
            aArr[ia] += d;
            bArr[ib] += d;
          }
        };

        const liftTri = (
          x0: number,
          z0: number,
          x1: number,
          z1: number,
          x2: number,
          z2: number,
          aArr: Float32Array,
          ia: number,
          bArr: Float32Array,
          ib: number,
          cArr: Float32Array,
          ic: number
        ) => {
          const target = sampleY((x0 + x1 + x2) / 3, (z0 + z1 + z2) / 3, fbMid) + yOff;
          const cur = (aArr[ia] + bArr[ib] + cArr[ic]) / 3;
          if (target > cur) {
            const d = target - cur;
            aArr[ia] += d;
            bArr[ib] += d;
            cArr[ic] += d;
          }
        };

        // Longitudinal edges & triangle diagonals
        liftPair(lx[i], lz[i], lx[i + 1], lz[i + 1], ly, i, ly, i + 1);
        liftPair(cx[i], cz[i], cx[i + 1], cz[i + 1], cy, i, cy, i + 1);
        liftPair(rx[i], rz[i], rx[i + 1], rz[i + 1], ry, i, ry, i + 1);
        liftPair(lx[i], lz[i], cx[i + 1], cz[i + 1], ly, i, cy, i + 1);
        liftPair(cx[i], cz[i], rx[i + 1], rz[i + 1], cy, i, ry, i + 1);

        // Triangle centroids
        liftTri(lx[i], lz[i], cx[i], cz[i], cx[i + 1], cz[i + 1], ly, i, cy, i, cy, i + 1);
        liftTri(lx[i], lz[i], cx[i + 1], cz[i + 1], lx[i + 1], lz[i + 1], ly, i, cy, i + 1, ly, i + 1);
        liftTri(cx[i], cz[i], rx[i], rz[i], rx[i + 1], rz[i + 1], cy, i, ry, i, ry, i + 1);
        liftTri(cx[i], cz[i], rx[i + 1], rz[i + 1], cx[i + 1], cz[i + 1], cy, i, ry, i + 1, cy, i + 1);

        // Extra mid-span transverse checks for wide ribbons (e.g., 100-ft runway)
        if (meta.halfW > 18.0) {
          const lmx = 0.5 * (lx[i] + lx[i + 1]);
          const lmz = 0.5 * (lz[i] + lz[i + 1]);
          const cmx = 0.5 * (cx[i] + cx[i + 1]);
          const cmz = 0.5 * (cz[i] + cz[i + 1]);
          const rmx = 0.5 * (rx[i] + rx[i + 1]);
          const rmz = 0.5 * (rz[i] + rz[i + 1]);
          for (const t of [0.25, 0.5, 0.75]) {
            const targetL = sampleY(lmx + (cmx - lmx) * t, lmz + (cmz - lmz) * t, fbMid) + yOff;
            const curL =
              0.5 * ((ly[i] + (cy[i] - ly[i]) * t) + (ly[i + 1] + (cy[i + 1] - ly[i + 1]) * t));
            if (targetL > curL) {
              const d = targetL - curL;
              ly[i] += d;
              ly[i + 1] += d;
              cy[i] += d;
              cy[i + 1] += d;
            }
            const targetR = sampleY(cmx + (rmx - cmx) * t, cmz + (rmz - cmz) * t, fbMid) + yOff;
            const curR =
              0.5 * ((cy[i] + (ry[i] - cy[i]) * t) + (cy[i + 1] + (ry[i + 1] - cy[i + 1]) * t));
            if (targetR > curR) {
              const d = targetR - curR;
              cy[i] += d;
              cy[i + 1] += d;
              ry[i] += d;
              ry[i + 1] += d;
            }
          }
        }
      }

      // 4. Write conformed Y elevations into roadMesh positions in place
      for (let i = 0; i < n - 1; i++) {
        const base = (meta.vStart + i * 12) * 3;
        const l0 = ly[i];
        const c0 = cy[i];
        const r0 = ry[i];
        const l1 = ly[i + 1];
        const c1 = cy[i + 1];
        const r1 = ry[i + 1];

        rArr[base + 1] = l0;
        rArr[base + 4] = c0;
        rArr[base + 7] = c1;

        rArr[base + 10] = l0;
        rArr[base + 13] = c1;
        rArr[base + 16] = l1;

        rArr[base + 19] = c0;
        rArr[base + 22] = r0;
        rArr[base + 25] = r1;

        rArr[base + 28] = c0;
        rArr[base + 31] = r1;
        rArr[base + 34] = c1;
      }

      // 5. Conform dash/edge markings belonging to this segment
      const segMarkings = markingMetasBySeg.get(meta.segIdx);
      if (segMarkings) {
        anyMarkUpdated = true;
        for (let k = 0; k < segMarkings.length; k++) {
          const mq = segMarkings[k];
          const roadY0 = interpRoadY(meta, mq.spanIdx, mq.t0, mq.lateralFrac);
          const roadY1 = interpRoadY(meta, mq.spanIdx, mq.t1, mq.lateralFrac);
          let yL0 = Math.max(roadY0 + 0.08, sampleY(mq.l0x, mq.l0z, mq.fallbackY0) + mq.yBias);
          let yR0 = Math.max(roadY0 + 0.08, sampleY(mq.r0x, mq.r0z, mq.fallbackY0) + mq.yBias);
          let yL1 = Math.max(roadY1 + 0.08, sampleY(mq.l1x, mq.l1z, mq.fallbackY1) + mq.yBias);
          let yR1 = Math.max(roadY1 + 0.08, sampleY(mq.r1x, mq.r1z, mq.fallbackY1) + mq.yBias);

          const mx = 0.25 * (mq.l0x + mq.r0x + mq.l1x + mq.r1x);
          const mz = 0.25 * (mq.l0z + mq.r0z + mq.l1z + mq.r1z);
          const mTarget = Math.max(
            0.5 * (roadY0 + roadY1) + 0.08,
            sampleY(mx, mz, 0.5 * (mq.fallbackY0 + mq.fallbackY1)) + mq.yBias
          );
          const mCur = 0.25 * (yL0 + yR0 + yL1 + yR1);
          if (mTarget > mCur) {
            const lift = mTarget - mCur;
            yL0 += lift;
            yR0 += lift;
            yL1 += lift;
            yR1 += lift;
          }

          const mBase = mq.vStart * 3;
          mArr[mBase + 1] = yL0;
          mArr[mBase + 4] = yR0;
          mArr[mBase + 7] = yR1;
          mArr[mBase + 10] = yL0;
          mArr[mBase + 13] = yR1;
          mArr[mBase + 16] = yL1;
        }
      }
    }

    if (anyRoadUpdated) {
      roadPosAttr.needsUpdate = true;
      roadGeo.computeVertexNormals();
      roadGeo.computeBoundingBox();
      roadGeo.computeBoundingSphere();
      const bvh = roadGeo.boundsTree as { refit?: () => void } | undefined;
      if (bvh?.refit) {
        bvh.refit();
      } else {
        roadGeo.disposeBoundsTree?.();
        roadGeo.computeBoundsTree(
          { indirect: true } as unknown as Parameters<THREE.BufferGeometry["computeBoundsTree"]>[0]
        );
      }
    }

    if (anyMarkUpdated) {
      markPosAttr.needsUpdate = true;
      markGeo.computeVertexNormals();
      markGeo.computeBoundingBox();
      markGeo.computeBoundingSphere();
    }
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
    conformToTerrain,
    getRoadFromHit,
  };
}
