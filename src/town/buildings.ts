import * as THREE from "three";
import type { SceneContext } from "../core/scene";
import type {
  BuildingRecord,
  BuildingsManifest,
  ClickableUserData,
} from "../core/types";

export interface BuildingVertRange {
  buildingIdx: number;
  vStart: number;
  vEnd: number;
  wallVStart: number;
  roofVStart: number;
}

export interface NeighborhoodMeshChunk {
  id: string;
  name: string;
  mesh: THREE.Mesh;
  buildings: BuildingRecord[];
  buildingVertRanges: BuildingVertRange[];
  triToBuildingIdx: Int32Array;
  baseColors: Float32Array;
  overridden: Uint8Array;
}

export type BuildingColorFn = (
  bldg: BuildingRecord
) => THREE.Color | number | null;

export interface TownBuildingsController {
  manifest: BuildingsManifest;
  group: THREE.Group;
  buildings: BuildingRecord[];
  chunks: NeighborhoodMeshChunk[];
  clickableObjects: THREE.Object3D[];
  getById: (id: string) => BuildingRecord | null;
  getBuildingFromHit: (
    obj: THREE.Object3D,
    faceIndex?: number | null
  ) => BuildingRecord | null;
  setBuildingColors: (
    colorFn: BuildingColorFn,
    options?: { shadeParts?: boolean }
  ) => void;
  resetBuildingColors: () => void;
}

interface NeighborhoodJson {
  neighborhood: string;
  count: number;
  buildings: BuildingRecord[];
}

interface BuildingAxes {
  ux: number;
  uz: number;
  vx: number;
  vz: number;
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
  vMid: number;
  length: number;
  width: number;
}

interface Line2D {
  // Signed function: a * u + b * v + c = 0
  a: number;
  b: number;
  c: number;
}

type Pt2 = [number, number]; // [x, z]
type Tri2 = [Pt2, Pt2, Pt2];

function hashStringUnit(str: string, salt = 0): number {
  let h = (2166136261 ^ salt) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h / 0xffffffff;
}

// Coastal Cape Cod sRGB palettes
const RES_SHINGLE_HEX = [
  0x8b867d, // weathered gray cedar
  0x948e84, // silvered driftwood shingle
  0x7c766d, // dark Cape cedar
  0x918473, // warm cedar tan
  0x847e76, // slate-gray shingle
];
const RES_CLAPBOARD_HEX = [
  0xeae5d9, // warm cream clapboard
  0xedeef0, // classic crisp white
  0xb9c4b8, // coastal sage clapboard
  0xb6c4cc, // sea-mist pale blue
  0xdfd3b4, // muted Cape buttercream
  0x8c3c36, // historic Cape barn red
];
const COMM_WALL_HEX = [
  0x873530, // harbor barn red
  0x2f4860, // maritime navy
  0xe6e1d7, // crisp cream storefront
  0x8a857d, // weathered gray shingle
  0xb2955e, // warm coastal ochre
  0x3f566b, // slate-blue siding
];
const ROOF_PITCHED_HEX = [
  0x363c45, // dark charcoal slate
  0x414852, // weathered slate
  0x534d46, // weathered wood roof
  0x5e564d, // driftwood roof shingle
  0x3d4955, // coastal slate-blue
];
const ROOF_FLAT_HEX = [0x595753, 0x4f4e4a, 0x625f5a];
const FOUNDATION_HEX = [0x635e56, 0x6c665d, 0x59554e];

function pickBuildingPalette(b: BuildingRecord): {
  foundationHex: number;
  wallHex: number;
  roofHex: number;
} {
  const h1 = hashStringUnit(b.id, 11);
  const h2 = hashStringUnit(b.id, 37);
  const h3 = hashStringUnit(b.id, 73);

  const foundationHex =
    FOUNDATION_HEX[Math.floor(h3 * FOUNDATION_HEX.length) % FOUNDATION_HEX.length];

  const uc = b.useCode || "";
  const zoning = (b.zoning || "").toUpperCase();
  const isCommercial =
    uc.startsWith("3") ||
    uc.startsWith("4") ||
    uc.startsWith("9") ||
    uc.startsWith("03") ||
    zoning === "TCC" ||
    zoning === "GC";

  let wallHex: number;
  if (isCommercial) {
    wallHex = COMM_WALL_HEX[Math.floor(h1 * COMM_WALL_HEX.length) % COMM_WALL_HEX.length];
  } else if (h1 < 0.58) {
    wallHex =
      RES_SHINGLE_HEX[Math.floor(h2 * RES_SHINGLE_HEX.length) % RES_SHINGLE_HEX.length];
  } else {
    wallHex =
      RES_CLAPBOARD_HEX[
        Math.floor(h2 * RES_CLAPBOARD_HEX.length) % RES_CLAPBOARD_HEX.length
      ];
  }

  const roofHex =
    b.roofType === "flat"
      ? ROOF_FLAT_HEX[Math.floor(h3 * ROOF_FLAT_HEX.length) % ROOF_FLAT_HEX.length]
      : ROOF_PITCHED_HEX[
          Math.floor(h2 * ROOF_PITCHED_HEX.length) % ROOF_PITCHED_HEX.length
        ];

  return { foundationHex, wallHex, roofHex };
}

function cleanRing(pts: Array<[number, number]>): Pt2[] {
  const out: Pt2[] = [];
  for (const [x, z] of pts) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    if (out.length === 0) {
      out.push([x, z]);
    } else {
      const prev = out[out.length - 1];
      if (Math.hypot(x - prev[0], z - prev[1]) > 0.05) {
        out.push([x, z]);
      }
    }
  }
  if (out.length > 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 0.05) {
      out.pop();
    }
  }
  return out;
}

/**
 * Signed area in (x, y_2d = -z) coordinates:
 * > 0 means CCW in (x, -z) (suitable for outer contour & outward walls).
 * < 0 means CW in (x, -z) (suitable for interior holes).
 */
function signedArea2D(ring: Pt2[]): number {
  let sum = 0;
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    sum += x0 * -z1 - x1 * -z0;
  }
  return 0.5 * sum;
}

function computeBuildingAxes(ring: Pt2[]): BuildingAxes {
  let bestArea = Infinity;
  let bestUx = 1;
  let bestUz = 0;

  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % n];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;

    const ux = dx / len;
    const uz = dz / len;
    const vx = -uz;
    const vz = ux;

    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let k = 0; k < n; k++) {
      const u = ring[k][0] * ux + ring[k][1] * uz;
      const v = ring[k][0] * vx + ring[k][1] * vz;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const area = (uMax - uMin) * (vMax - vMin);
    if (area < bestArea) {
      bestArea = area;
      bestUx = ux;
      bestUz = uz;
    }
  }

  let ux = bestUx;
  let uz = bestUz;
  let vx = -uz;
  let vz = ux;

  const projectBounds = () => {
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let k = 0; k < n; k++) {
      const u = ring[k][0] * ux + ring[k][1] * uz;
      const v = ring[k][0] * vx + ring[k][1] * vz;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    return { uMin, uMax, vMin, vMax };
  };

  let b = projectBounds();
  if (b.vMax - b.vMin > b.uMax - b.uMin) {
    const tx = ux;
    const tz = uz;
    ux = vx;
    uz = vz;
    vx = -tz;
    vz = tx;
    b = projectBounds();
  }

  // Canonicalize axis sign for determinism
  if (ux < -1e-6 || (Math.abs(ux) <= 1e-6 && uz < 0)) {
    ux = -ux;
    uz = -uz;
    vx = -uz;
    vz = ux;
    b = projectBounds();
  }

  const length = Math.max(0.5, b.uMax - b.uMin);
  const width = Math.max(0.5, b.vMax - b.vMin);
  return {
    ux,
    uz,
    vx,
    vz,
    uMin: b.uMin,
    uMax: b.uMax,
    vMin: b.vMin,
    vMax: b.vMax,
    vMid: 0.5 * (b.vMin + b.vMax),
    length,
    width,
  };
}

function triAreaXZ(a: Pt2, b: Pt2, c: Pt2): number {
  return 0.5 * Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]));
}

function splitTrianglesByLine(
  tris: Tri2[],
  line: Line2D,
  axes: BuildingAxes
): Tri2[] {
  const EPS = 1e-4;
  const evalLine = (p: Pt2): number => {
    const u = p[0] * axes.ux + p[1] * axes.uz;
    const v = p[0] * axes.vx + p[1] * axes.vz;
    const d = line.a * u + line.b * v + line.c;
    return Math.abs(d) < EPS ? 0 : d;
  };

  const out: Tri2[] = [];
  for (const tri of tris) {
    const [p0, p1, p2] = tri;
    const d0 = evalLine(p0);
    const d1 = evalLine(p1);
    const d2 = evalLine(p2);
    const hasPos = d0 > 0 || d1 > 0 || d2 > 0;
    const hasNeg = d0 < 0 || d1 < 0 || d2 < 0;

    if (!hasPos || !hasNeg) {
      out.push(tri);
      continue;
    }

    const pts: Pt2[] = [p0, p1, p2];
    const ds = [d0, d1, d2];
    const zeroIdx = ds.findIndex((d) => d === 0);

    if (zeroIdx !== -1) {
      // Rotate so zero vertex is B (index 1)
      const iA = (zeroIdx + 2) % 3;
      const iB = zeroIdx;
      const iC = (zeroIdx + 1) % 3;
      const A = pts[iA];
      const B = pts[iB];
      const C = pts[iC];
      const dA = ds[iA];
      const dC = ds[iC];
      const t = dA / (dA - dC);
      const M: Pt2 = [A[0] + (C[0] - A[0]) * t, A[1] + (C[1] - A[1]) * t];
      if (triAreaXZ(A, B, M) > 1e-4) out.push([A, B, M]);
      if (triAreaXZ(B, C, M) > 1e-4) out.push([B, C, M]);
    } else {
      // Strictly 1 vertex on one side, 2 on the other
      const posCount = (d0 > 0 ? 1 : 0) + (d1 > 0 ? 1 : 0) + (d2 > 0 ? 1 : 0);
      const loneSign = posCount === 1 ? 1 : -1;
      const loneIdx = ds.findIndex((d) => (loneSign > 0 ? d > 0 : d < 0));
      const A = pts[loneIdx];
      const B = pts[(loneIdx + 1) % 3];
      const C = pts[(loneIdx + 2) % 3];
      const dA = ds[loneIdx];
      const dB = ds[(loneIdx + 1) % 3];
      const dC = ds[(loneIdx + 2) % 3];
      const t1 = dA / (dA - dB);
      const t2 = dA / (dA - dC);
      const M1: Pt2 = [A[0] + (B[0] - A[0]) * t1, A[1] + (B[1] - A[1]) * t1];
      const M2: Pt2 = [A[0] + (C[0] - A[0]) * t2, A[1] + (C[1] - A[1]) * t2];
      if (triAreaXZ(A, M1, M2) > 1e-4) out.push([A, M1, M2]);
      if (triAreaXZ(M1, B, C) > 1e-4) out.push([M1, B, C]);
      if (triAreaXZ(M1, C, M2) > 1e-4) out.push([M1, C, M2]);
    }
  }
  return out;
}

function splitRingSegmentsByLines(
  ring: Pt2[],
  lines: Line2D[],
  axes: BuildingAxes
): Array<[Pt2, Pt2]> {
  const EPS = 1e-4;
  const segs: Array<[Pt2, Pt2]> = [];
  const n = ring.length;

  const evalLine = (p: Pt2, ln: Line2D): number => {
    const u = p[0] * axes.ux + p[1] * axes.uz;
    const v = p[0] * axes.vx + p[1] * axes.vz;
    return ln.a * u + ln.b * v + ln.c;
  };

  for (let i = 0; i < n; i++) {
    const p0 = ring[i];
    const p1 = ring[(i + 1) % n];
    const ts = [0, 1];
    for (const ln of lines) {
      const d0 = evalLine(p0, ln);
      const d1 = evalLine(p1, ln);
      if ((d0 > EPS && d1 < -EPS) || (d0 < -EPS && d1 > EPS)) {
        const t = d0 / (d0 - d1);
        if (t > 1e-4 && t < 1 - 1e-4) {
          ts.push(t);
        }
      }
    }
    ts.sort((a, b) => a - b);
    let prevT = 0;
    let prevPt: Pt2 = p0;
    for (let k = 1; k < ts.length; k++) {
      const t = ts[k];
      if (t - prevT < 1e-4 && k < ts.length - 1) continue;
      const nextPt: Pt2 =
        k === ts.length - 1
          ? p1
          : [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
      if (Math.hypot(nextPt[0] - prevPt[0], nextPt[1] - prevPt[1]) > 1e-3) {
        segs.push([prevPt, nextPt]);
        prevPt = nextPt;
        prevT = t;
      }
    }
  }
  return segs;
}

function buildNeighborhoodMesh(
  meta: { id: string; name: string },
  buildings: BuildingRecord[],
  mat: THREE.MeshStandardMaterial
): NeighborhoodMeshChunk {
  const pos: number[] = [];
  const col: number[] = [];
  const triToBldg: number[] = [];
  const buildingVertRanges: BuildingVertRange[] = [];

  const cFound = new THREE.Color();
  const cWall = new THREE.Color();
  const cRoof = new THREE.Color();

  const pushTri3D = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
    c: THREE.Color,
    bIdx: number
  ) => {
    pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    col.push(c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b);
    triToBldg.push(bIdx);
  };

  const pushWallQuad = (
    p0: Pt2,
    p1: Pt2,
    y0Bot: number,
    y1Bot: number,
    y0Top: number,
    y1Top: number,
    c: THREE.Color,
    bIdx: number
  ) => {
    const [x0, z0] = p0;
    const [x1, z1] = p1;
    // Outward normal for CCW outer ring in (x, -z) (and CW hole rings):
    // tri1 = (A_bot, B_bot, B_top), tri2 = (A_bot, B_top, A_top)
    pushTri3D(x0, y0Bot, z0, x1, y1Bot, z1, x1, y1Top, z1, c, bIdx);
    pushTri3D(x0, y0Bot, z0, x1, y1Top, z1, x0, y0Top, z0, c, bIdx);
  };

  for (let bIdx = 0; bIdx < buildings.length; bIdx++) {
    const b = buildings[bIdx];
    const outerRaw = cleanRing(b.ring);
    if (outerRaw.length < 3) {
      const vNow = pos.length / 3;
      buildingVertRanges.push({
        buildingIdx: bIdx,
        vStart: vNow,
        vEnd: vNow,
        wallVStart: vNow,
        roofVStart: vNow,
      });
      continue;
    }

    if (signedArea2D(outerRaw) < 0) outerRaw.reverse();

    const holeRings: Pt2[][] = [];
    if (b.holes?.length) {
      for (const h of b.holes) {
        const hc = cleanRing(h);
        if (hc.length >= 3) {
          if (signedArea2D(hc) > 0) hc.reverse();
          holeRings.push(hc);
        }
      }
    }

    const axes = computeBuildingAxes(outerRaw);
    const ySkirtBot = Math.min(b.groundMinFt, b.groundNavd88Ft) - 3.0;
    const yGround = b.groundNavd88Ft;
    const yEave = b.groundNavd88Ft + b.eaveFt;
    const yRidge = b.groundNavd88Ft + b.ridgeFt;
    const rise = Math.max(0.5, yRidge - yEave);

    const pal = pickBuildingPalette(b);
    cFound.setHex(pal.foundationHex);
    cWall.setHex(pal.wallHex);
    cRoof.setHex(pal.roofHex);

    const vStart = pos.length / 3;

    // 1. Foundation Skirt (ySkirtBot -> yGround)
    const allLoopRings = [outerRaw, ...holeRings];
    for (const loop of allLoopRings) {
      for (let i = 0; i < loop.length; i++) {
        const p0 = loop[i];
        const p1 = loop[(i + 1) % loop.length];
        pushWallQuad(p0, p1, ySkirtBot, ySkirtBot, yGround, yGround, cFound, bIdx);
      }
    }

    const wallVStart = pos.length / 3;

    // 2. Determine roof height function & crease lines for walls + roof
    let roofType = b.roofType;
    const halfW = 0.5 * axes.width;
    const inset = Math.min(0.42 * axes.length, halfW);
    if (roofType === "hip" && (inset < 0.25 || axes.width < 1.0)) {
      roofType = "gable";
    }

    const shedHighMax = hashStringUnit(b.id, 91) > 0.5;
    const u0 = axes.uMin + inset;
    const u1 = axes.uMax - inset;

    const evalRoofY = (p: Pt2): number => {
      if (roofType === "flat") return yRidge;
      const u = p[0] * axes.ux + p[1] * axes.uz;
      const v = p[0] * axes.vx + p[1] * axes.vz;
      if (roofType === "shed") {
        const tRaw = (v - axes.vMin) / Math.max(1e-3, axes.width);
        const t = Math.max(0, Math.min(1, shedHighMax ? tRaw : 1 - tRaw));
        return yEave + t * rise;
      }
      if (roofType === "gable") {
        const distFromRidge = Math.abs(v - axes.vMid);
        const t = Math.max(0, Math.min(1, 1 - distFromRidge / Math.max(1e-3, halfW)));
        return yEave + t * rise;
      }
      // hip
      const d1 = (v - axes.vMin) / Math.max(1e-3, halfW);
      const d2 = (axes.vMax - v) / Math.max(1e-3, halfW);
      const d3 = (u - axes.uMin) / Math.max(1e-3, inset);
      const d4 = (axes.uMax - u) / Math.max(1e-3, inset);
      const t = Math.max(0, Math.min(1, Math.min(d1, d2, d3, d4)));
      return yEave + t * rise;
    };

    const creaseLines: Line2D[] = [];
    if (roofType === "gable") {
      creaseLines.push({ a: 0, b: 1, c: -axes.vMid });
    } else if (roofType === "hip") {
      const invHalfW = 1 / Math.max(1e-3, halfW);
      const invInset = 1 / Math.max(1e-3, inset);
      // d1 = d2 -> v - vMid = 0
      creaseLines.push({ a: 0, b: 1, c: -axes.vMid });
      // d1 = d3 -> (v - vMin)/halfW - (u - uMin)/inset = 0
      creaseLines.push({
        a: -invInset,
        b: invHalfW,
        c: axes.uMin * invInset - axes.vMin * invHalfW,
      });
      // d2 = d3 -> (vMax - v)/halfW - (u - uMin)/inset = 0
      creaseLines.push({
        a: -invInset,
        b: -invHalfW,
        c: axes.uMin * invInset + axes.vMax * invHalfW,
      });
      // d1 = d4 -> (v - vMin)/halfW - (uMax - u)/inset = 0
      creaseLines.push({
        a: invInset,
        b: invHalfW,
        c: -axes.uMax * invInset - axes.vMin * invHalfW,
      });
      // d2 = d4 -> (vMax - v)/halfW - (uMax - u)/inset = 0
      creaseLines.push({
        a: invInset,
        b: -invHalfW,
        c: -axes.uMax * invInset + axes.vMax * invHalfW,
      });
    }

    // Emit Walls (yGround -> yEave for flat, or yGround -> evalRoofY for pitched/shed)
    for (const loop of allLoopRings) {
      if (roofType === "flat") {
        for (let i = 0; i < loop.length; i++) {
          const p0 = loop[i];
          const p1 = loop[(i + 1) % loop.length];
          pushWallQuad(p0, p1, yGround, yGround, yEave, yEave, cWall, bIdx);
        }
      } else {
        const segs =
          creaseLines.length > 0
            ? splitRingSegmentsByLines(loop, creaseLines, axes)
            : loop.map((p, idx): [Pt2, Pt2] => [p, loop[(idx + 1) % loop.length]]);
        for (const [p0, p1] of segs) {
          pushWallQuad(
            p0,
            p1,
            yGround,
            yGround,
            evalRoofY(p0),
            evalRoofY(p1),
            cWall,
            bIdx
          );
        }
      }
    }

    const roofVStart = pos.length / 3;

    // 3. Emit Roof (flat parapet fascia + top cap, or triangulated pitched/shed faces)
    if (roofType === "flat") {
      for (const loop of allLoopRings) {
        for (let i = 0; i < loop.length; i++) {
          const p0 = loop[i];
          const p1 = loop[(i + 1) % loop.length];
          pushWallQuad(p0, p1, yEave, yEave, yRidge, yRidge, cRoof, bIdx);
        }
      }
    }

    // Triangulate 2D footprint with ShapeUtils.triangulateShape
    const contour2 = outerRaw.map(([x, z]) => new THREE.Vector2(x, -z));
    const holes2 = holeRings.map((hr) => hr.map(([x, z]) => new THREE.Vector2(x, -z)));
    const allPts: Pt2[] = [...outerRaw];
    for (const hr of holeRings) allPts.push(...hr);

    const triIndices = THREE.ShapeUtils.triangulateShape(contour2, holes2);
    let roofTris: Tri2[] = triIndices.map(([ia, ib, ic]) => [
      allPts[ia],
      allPts[ib],
      allPts[ic],
    ]);

    if (creaseLines.length > 0) {
      for (const ln of creaseLines) {
        // Avoid unnecessary split check when u0 ~ u1 (still harmless, fast)
        void u0;
        void u1;
        roofTris = splitTrianglesByLine(roofTris, ln, axes);
      }
    }

    for (const [pa, pb, pc] of roofTris) {
      // Ensure +Y upward winding in XZ: (B.z - A.z)*(C.x - A.x) - (B.x - A.x)*(C.z - A.z) > 0
      const ny =
        (pb[1] - pa[1]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[1] - pa[1]);
      const a = pa;
      const bPt = ny >= 0 ? pb : pc;
      const cPt = ny >= 0 ? pc : pb;
      pushTri3D(
        a[0],
        evalRoofY(a),
        a[1],
        bPt[0],
        evalRoofY(bPt),
        bPt[1],
        cPt[0],
        evalRoofY(cPt),
        cPt[1],
        cRoof,
        bIdx
      );
    }

    const vEnd = pos.length / 3;
    buildingVertRanges.push({
      buildingIdx: bIdx,
      vStart,
      vEnd,
      wallVStart,
      roofVStart,
    });
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  const baseColors = new Float32Array(col);
  geo.setAttribute(
    "color",
    new THREE.BufferAttribute(new Float32Array(baseColors), 3)
  );
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = `town-buildings-${meta.id}`;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  const ud = mesh.userData as ClickableUserData;
  ud.inspKey = "townBuilding";
  ud.noExport = true;

  return {
    id: meta.id,
    name: meta.name,
    mesh,
    buildings,
    buildingVertRanges,
    triToBuildingIdx: new Int32Array(triToBldg),
    baseColors,
    overridden: new Uint8Array(buildings.length),
  };
}

export async function buildTownBuildings(
  sceneCtx: SceneContext
): Promise<TownBuildingsController> {
  const base = `${import.meta.env.BASE_URL}data/buildings/`;
  const manifestRes = await fetch(`${base}manifest.json`);
  if (!manifestRes.ok) {
    throw new Error(`Failed to fetch buildings/manifest.json (${manifestRes.status})`);
  }
  const manifest = (await manifestRes.json()) as BuildingsManifest;

  const chunkPayloads = await Promise.all(
    manifest.neighborhoods.map(async (nb) => {
      const r = await fetch(`${base}${nb.file}`);
      if (!r.ok) {
        throw new Error(`Failed to fetch buildings/${nb.file} (${r.status})`);
      }
      const data = (await r.json()) as NeighborhoodJson;
      for (const b of data.buildings) {
        b.neighborhood = nb.name;
      }
      return { meta: nb, data };
    })
  );

  const group = new THREE.Group();
  group.name = "town-buildings";
  sceneCtx.layers.registerLayer("townBuildings", group, true);
  sceneCtx.scene.add(group);

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.03,
  });

  const chunks: NeighborhoodMeshChunk[] = [];
  const allBuildings: BuildingRecord[] = [];
  const clickableObjects: THREE.Object3D[] = [];
  const byId = new Map<string, BuildingRecord>();
  const chunkByMesh = new Map<THREE.Object3D, NeighborhoodMeshChunk>();

  for (const { meta, data } of chunkPayloads) {
    const chunk = buildNeighborhoodMesh(meta, data.buildings, mat);
    // Preserve exact non-indexed triangle indices so hit.faceIndex maps O(1) to triToBuildingIdx
    chunk.mesh.geometry.computeBoundsTree(
      { indirect: true } as unknown as Parameters<THREE.BufferGeometry["computeBoundsTree"]>[0]
    );
    chunks.push(chunk);
    group.add(chunk.mesh);
    clickableObjects.push(chunk.mesh);
    chunkByMesh.set(chunk.mesh, chunk);
    for (const b of data.buildings) {
      allBuildings.push(b);
      byId.set(b.id, b);
    }
  }

  sceneCtx.setupCsmObject(group);
  sceneCtx.computeBvhForObject(group);

  const tmpCol = new THREE.Color();
  const hexCache = new Map<number, [number, number, number]>();

  function setBuildingColors(
    colorFn: BuildingColorFn,
    options: { shadeParts?: boolean } = {}
  ): void {
    const shadeParts = options.shadeParts !== false;
    for (const ch of chunks) {
      const attr = ch.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      const baseArr = ch.baseColors;
      const ovr = ch.overridden;

      const ranges = ch.buildingVertRanges;
      const bldgs = ch.buildings;
      for (let i = 0; i < ranges.length; i++) {
        const rng = ranges[i];
        const res = colorFn(bldgs[rng.buildingIdx]);
        if (res === null) {
          if (ovr[i] === 1) {
            for (let o = rng.vStart * 3, end = rng.vEnd * 3; o < end; o++) {
              arr[o] = baseArr[o];
            }
            ovr[i] = 0;
          }
          continue;
        }
        ovr[i] = 1;

        let r: number;
        let g: number;
        let bl: number;
        if (typeof res === "number") {
          let cached = hexCache.get(res);
          if (!cached) {
            tmpCol.setHex(res);
            cached = [tmpCol.r, tmpCol.g, tmpCol.b];
            hexCache.set(res, cached);
          }
          r = cached[0];
          g = cached[1];
          bl = cached[2];
        } else {
          r = res.r;
          g = res.g;
          bl = res.b;
        }

        if (!shadeParts) {
          for (let o = rng.vStart * 3, end = rng.vEnd * 3; o < end; o += 3) {
            arr[o] = r;
            arr[o + 1] = g;
            arr[o + 2] = bl;
          }
        } else {
          const rf = r * 0.72;
          const gf = g * 0.72;
          const bf = bl * 0.72;
          for (let o = rng.vStart * 3, end = rng.wallVStart * 3; o < end; o += 3) {
            arr[o] = rf;
            arr[o + 1] = gf;
            arr[o + 2] = bf;
          }
          for (let o = rng.wallVStart * 3, end = rng.roofVStart * 3; o < end; o += 3) {
            arr[o] = r;
            arr[o + 1] = g;
            arr[o + 2] = bl;
          }
          const rr = r * 0.84;
          const gr = g * 0.84;
          const br = bl * 0.84;
          for (let o = rng.roofVStart * 3, end = rng.vEnd * 3; o < end; o += 3) {
            arr[o] = rr;
            arr[o + 1] = gr;
            arr[o + 2] = br;
          }
        }
      }
      attr.needsUpdate = true;
    }
  }

  function resetBuildingColors(): void {
    for (const ch of chunks) {
      const attr = ch.mesh.geometry.getAttribute("color") as THREE.BufferAttribute;
      (attr.array as Float32Array).set(ch.baseColors);
      ch.overridden.fill(0);
      attr.needsUpdate = true;
    }
  }

  function getBuildingFromHit(
    obj: THREE.Object3D,
    faceIndex?: number | null
  ): BuildingRecord | null {
    if (faceIndex === undefined || faceIndex === null || faceIndex < 0) return null;
    const ch = chunkByMesh.get(obj);
    if (!ch) return null;
    const geomIndex = ch.mesh.geometry.index;
    const origTriIdx = geomIndex
      ? Math.floor(geomIndex.getX(faceIndex * 3) / 3)
      : faceIndex;
    if (origTriIdx < 0 || origTriIdx >= ch.triToBuildingIdx.length) return null;
    const idx = ch.triToBuildingIdx[origTriIdx];
    return ch.buildings[idx] ?? null;
  }

  return {
    manifest,
    group,
    buildings: allBuildings,
    chunks,
    clickableObjects,
    getById: (id: string) => byId.get(id) ?? null,
    getBuildingFromHit,
    setBuildingColors,
    resetBuildingColors,
  };
}
