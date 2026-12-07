import * as THREE from "three";
import { townToStatePlane } from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData, RoadSegment } from "../core/types";
import type { RoadsAndCanopyController } from "../town/roadsAndCanopy";
import type { TownTerrainController } from "../town/terrain";
import type { InspectorController } from "../ui/inspector";
import type { LabelManager } from "../ui/labels";
import type { FloodSimulationEngine } from "./floodEngine";

export type LifelineStatus = "CLEAR" | "DETOUR" | "SEVERED";

export interface LifelineResult {
  id: string;
  label: string;
  fromName: string;
  toName: string;
  status: LifelineStatus;
  distanceFt: number | null;
  baselineDistanceFt: number | null;
  etaMin: number | null;
  streetSummary: string;
  floodedBlockName: string | null;
}

export interface EmergencyRoutingController {
  group: THREE.Group;
  clickableObjects: THREE.Object3D[];
  isEmergencyOverride: () => boolean;
  setEmergencyOverride: (override: boolean) => void;
  setVisible: (visible: boolean) => void;
  recompute: () => LifelineResult[];
  conformToTerrain: () => void;
  getLifelines: () => LifelineResult[];
  getAnchorReachability: () => Array<{ name: string; reachableFromFire: boolean; distFt: number | null }>;
}

interface GraphNode {
  id: number;
  x: number;
  z: number;
  elevFt: number;
}

interface GraphEdge {
  id: number;
  u: number;
  v: number;
  seg: RoadSegment;
  pts: Array<[number, number, number]>; // ordered u -> v
  lengthFt: number;
  commercialOneway: boolean;
}

interface AnchorSpec {
  id: string;
  name: string;
  x: number;
  z: number;
  nodeIdx: number;
}

const SNAP_TOL_FT = 35.0;
const ROUTE_ELEV_OFFSET_FT = 2.8;
const ROUTE_HALF_WIDTH_FT = 8.5;
const MAX_ROUTE_SPAN_FT = 20.0;
const RESPONSE_SPEED_FT_PER_MIN = (25 * 5280) / 60; // 25 mph = 2,200 ft/min

function polylineLength(pts: Array<[number, number, number]>): number {
  let tot = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    tot += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  return tot;
}

function subdivideRoutePolyline(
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

function buildRouteRibbonGeometry(
  polylines: Array<Array<[number, number, number]>>,
  halfW: number,
  yOffset: number,
  terrain: TownTerrainController
): THREE.BufferGeometry {
  const pos: number[] = [];
  const sampleY = (x: number, z: number, fallback: number): number =>
    terrain.sampleRenderedSurfaceY(x, z) ?? fallback;

  for (const rawPts of polylines) {
    if (rawPts.length < 2) continue;
    const pts = subdivideRoutePolyline(rawPts, MAX_ROUTE_SPAN_FT);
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

    for (let i = 0; i < n; i++) {
      const px = pts[i][0];
      const pz = pts[i][1];
      const fb = pts[i][2];
      cx[i] = px;
      cz[i] = pz;
      fallbackY[i] = fb;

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

      ly[i] = sampleY(lx[i], lz[i], fb) + yOffset;
      cy[i] = sampleY(cx[i], cz[i], fb) + yOffset;
      ry[i] = sampleY(rx[i], rz[i], fb) + yOffset;

      // Transverse L-C and C-R midpoint crest clearance
      const targetL = sampleY(0.5 * (lx[i] + cx[i]), 0.5 * (lz[i] + cz[i]), fb) + yOffset;
      const curL = 0.5 * (ly[i] + cy[i]);
      if (targetL > curL) {
        const d = targetL - curL;
        ly[i] += d;
        cy[i] += d;
      }
      const targetR = sampleY(0.5 * (cx[i] + rx[i]), 0.5 * (cz[i] + rz[i]), fb) + yOffset;
      const curR = 0.5 * (cy[i] + ry[i]);
      if (targetR > curR) {
        const d = targetR - curR;
        cy[i] += d;
        ry[i] += d;
      }
    }

    // Longitudinal, diagonal & centroid crest clearance per span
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
        const target = sampleY(0.5 * (x0 + x1), 0.5 * (z0 + z1), fbMid) + yOffset;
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
        const target = sampleY((x0 + x1 + x2) / 3, (z0 + z1 + z2) / 3, fbMid) + yOffset;
        const cur = (aArr[ia] + bArr[ib] + cArr[ic]) / 3;
        if (target > cur) {
          const d = target - cur;
          aArr[ia] += d;
          bArr[ib] += d;
          cArr[ic] += d;
        }
      };

      liftPair(lx[i], lz[i], lx[i + 1], lz[i + 1], ly, i, ly, i + 1);
      liftPair(cx[i], cz[i], cx[i + 1], cz[i + 1], cy, i, cy, i + 1);
      liftPair(rx[i], rz[i], rx[i + 1], rz[i + 1], ry, i, ry, i + 1);
      liftPair(lx[i], lz[i], cx[i + 1], cz[i + 1], ly, i, cy, i + 1);
      liftPair(cx[i], cz[i], rx[i + 1], rz[i + 1], cy, i, ry, i + 1);

      liftTri(lx[i], lz[i], cx[i], cz[i], cx[i + 1], cz[i + 1], ly, i, cy, i, cy, i + 1);
      liftTri(lx[i], lz[i], cx[i + 1], cz[i + 1], lx[i + 1], lz[i + 1], ly, i, cy, i + 1, ly, i + 1);
      liftTri(cx[i], cz[i], rx[i], rz[i], rx[i + 1], rz[i + 1], cy, i, ry, i, ry, i + 1);
      liftTri(cx[i], cz[i], rx[i + 1], rz[i + 1], cx[i + 1], cz[i + 1], cy, i, ry, i + 1, cy, i + 1);
    }

    for (let i = 0; i < n - 1; i++) {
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
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

export function createEmergencyRoutingEngine(params: {
  sceneCtx: SceneContext;
  terrain: TownTerrainController;
  roadsAndCanopy: RoadsAndCanopyController;
  floodEngine: FloodSimulationEngine;
  inspector: InspectorController;
  labels: LabelManager;
}): EmergencyRoutingController {
  const { sceneCtx, terrain, roadsAndCanopy, floodEngine, inspector, labels } = params;

  const group = new THREE.Group();
  group.name = "emergency-routing-corridors";
  sceneCtx.layers.registerLayer("emergencyRoutes", group, true);
  sceneCtx.scene.add(group);

  const routesContainer = new THREE.Group();
  routesContainer.name = "emergency-route-ribbons";
  group.add(routesContainer);

  const anchorsContainer = new THREE.Group();
  anchorsContainer.name = "emergency-anchor-nodes";
  group.add(anchorsContainer);

  // ---------------------------------------------------------------------------
  // 1. Build Snapped Road Graph (<= 35 ft tolerance + intermediate junction splits)
  // ---------------------------------------------------------------------------
  const nodes: GraphNode[] = [];
  function getOrCreateNode(x: number, z: number, elevFt: number): number {
    let bestIdx = -1;
    let bestDist = SNAP_TOL_FT;
    for (let i = 0; i < nodes.length; i++) {
      const d = Math.hypot(x - nodes[i].x, z - nodes[i].z);
      if (d <= bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) return bestIdx;
    const id = nodes.length;
    nodes.push({ id, x, z, elevFt });
    return id;
  }

  const drivableSegs = roadsAndCanopy.segments.filter(
    (s) => s.cls !== "runway" && s.pts.length >= 2
  );

  // Pass 1: Cluster all segment endpoints
  for (const s of drivableSegs) {
    const p0 = s.pts[0];
    const p1 = s.pts[s.pts.length - 1];
    getOrCreateNode(p0[0], p0[1], p0[2]);
    getOrCreateNode(p1[0], p1[1], p1[2]);
  }

  // Pass 2: Split segments at any intermediate vertex within 35 ft of a junction node
  const edges: GraphEdge[] = [];
  for (const s of drivableSegs) {
    const pts = s.pts;
    const splitIdxs: number[] = [0];
    for (let k = 1; k < pts.length - 1; k++) {
      const px = pts[k][0];
      const pz = pts[k][1];
      let hit = false;
      for (let ni = 0; ni < nodes.length; ni++) {
        if (Math.hypot(px - nodes[ni].x, pz - nodes[ni].z) <= SNAP_TOL_FT) {
          hit = true;
          break;
        }
      }
      if (hit) splitIdxs.push(k);
    }
    splitIdxs.push(pts.length - 1);

    const commercialOneway = Boolean(
      s.oneway && (s.cls === "commercial" || s.name.includes("Commercial"))
    );

    for (let a = 0; a < splitIdxs.length - 1; a++) {
      const i0 = splitIdxs[a];
      const i1 = splitIdxs[a + 1];
      if (i0 === i1) continue;
      const u = getOrCreateNode(pts[i0][0], pts[i0][1], pts[i0][2]);
      const v = getOrCreateNode(pts[i1][0], pts[i1][1], pts[i1][2]);
      if (u === v) continue;
      const subPts = pts.slice(i0, i1 + 1);
      const len = polylineLength(subPts);
      edges.push({
        id: edges.length,
        u,
        v,
        seg: s,
        pts: subPts,
        lengthFt: len,
        commercialOneway,
      });
    }
  }

  function nearestNode(x: number, z: number): number {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      const d = Math.hypot(nodes[i].x - x, nodes[i].z - z);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  }

  // Find easternmost Route 6 node near the Truro border
  let truroNodeIdx = 0;
  let maxRt6X = -Infinity;
  for (const e of edges) {
    if (e.seg.cls === "route6") {
      if (nodes[e.v].x > maxRt6X) {
        maxRt6X = nodes[e.v].x;
        truroNodeIdx = e.v;
      }
      if (nodes[e.u].x > maxRt6X) {
        maxRt6X = nodes[e.u].x;
        truroNodeIdx = e.u;
      }
    }
  }

  // Key anchor nodes snapped to nearest road vertices
  // Note: West End Rotary snaps to Commercial St / Provincetown Rotary (-3254.5, 5001.0)
  // inside the West End seawall/barrier protection perimeter.
  const anchors: AnchorSpec[] = [
    {
      id: "fire_hq",
      name: "Fire Station HQ",
      x: -2539.2,
      z: 610.5,
      nodeIdx: nearestNode(-2539.2, 610.5),
    },
    {
      id: "town_hall",
      name: "Town Hall / Center",
      x: -895.5,
      z: -95.1,
      nodeIdx: nearestNode(-895.5, -95.1),
    },
    {
      id: "macmillan_pier",
      name: "MacMillan Pier",
      x: 0,
      z: 0,
      nodeIdx: nearestNode(0, 0),
    },
    {
      id: "west_end_rotary",
      name: "West End Rotary",
      x: -3254.5,
      z: 5001.0,
      nodeIdx: nearestNode(-3254.5, 5001.0),
    },
    {
      id: "east_end",
      name: "East End",
      x: 8800,
      z: -4600,
      nodeIdx: nearestNode(8800, -4600),
    },
    {
      id: "pvc_airport",
      name: "PVC Airport",
      x: -8960,
      z: -9024,
      nodeIdx: nearestNode(-8960, -9024),
    },
    {
      id: "route6_truro",
      name: "Route 6 Truro Egress",
      x: nodes[truroNodeIdx].x,
      z: nodes[truroNodeIdx].z,
      nodeIdx: truroNodeIdx,
    },
  ];

  const anchorById = new Map(anchors.map((a) => [a.id, a]));
  const clickableObjects: THREE.Object3D[] = [];

  // Visual markers for key routing anchor nodes
  const anchorBeaconGeo = new THREE.OctahedronGeometry(12, 0);
  const anchorBeaconMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    emissive: 0x0284c7,
    emissiveIntensity: 0.65,
    roughness: 0.3,
  });
  const anchorBeacons: Array<{
    mesh: THREE.Mesh;
    x: number;
    z: number;
    fallbackY: number;
  }> = [];
  for (const anc of anchors) {
    const nd = nodes[anc.nodeIdx];
    const groundY = terrain.sampleRenderedSurfaceY(nd.x, nd.z) ?? nd.elevFt;
    const beacon = new THREE.Mesh(anchorBeaconGeo, anchorBeaconMat);
    beacon.position.set(nd.x, groundY + 18, nd.z);
    beacon.name = `routing-anchor-${anc.id}`;
    const ud = beacon.userData as ClickableUserData;
    ud.inspKey = "emergencyAnchor";
    ud.customData = anc;
    ud.noExport = true;
    anchorsContainer.add(beacon);
    clickableObjects.push(beacon);
    anchorBeacons.push({ mesh: beacon, x: nd.x, z: nd.z, fallbackY: nd.elevFt });

    labels.addLabelWorld(
      anc.name,
      nd.x,
      groundY + 34,
      nd.z,
      "town-landmark",
      "emergencyRoutes",
      { minDistFt: 250, maxDistFt: 16000 }
    );
  }

  // ---------------------------------------------------------------------------
  // 2. Dijkstra Shortest-Path Engine
  // ---------------------------------------------------------------------------
  let emergencyOverride = false;
  let lastLifelines: LifelineResult[] = [];
  let lastReachability: Array<{
    name: string;
    reachableFromFire: boolean;
    distFt: number | null;
  }> = [];

  function isEdgeFlooded(edge: GraphEdge): boolean {
    const tel = floodEngine.getRoadTelemetry(edge.seg);
    if (!tel || !tel.mitigatedFlooded) return false;
    const d = Math.max(tel.coastalDepthFt, tel.livePondDepthFt);
    return d >= 0.5;
  }

  interface DijkstraOut {
    dist: Float64Array;
    prevNode: Int32Array;
    prevEdge: Int32Array;
    prevRev: Uint8Array;
  }

  function runDijkstra(
    srcIdx: number,
    ignoreFlooding: boolean,
    overrideOneway: boolean
  ): DijkstraOut {
    const n = nodes.length;
    const adj: Array<Array<{ to: number; edgeIdx: number; len: number; rev: number }>> =
      Array.from({ length: n }, () => []);

    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      if (!ignoreFlooding && isEdgeFlooded(e)) continue;
      adj[e.u].push({ to: e.v, edgeIdx: i, len: e.lengthFt, rev: 0 });
      if (overrideOneway || !e.commercialOneway) {
        adj[e.v].push({ to: e.u, edgeIdx: i, len: e.lengthFt, rev: 1 });
      }
    }

    const dist = new Float64Array(n).fill(Infinity);
    const prevNode = new Int32Array(n).fill(-1);
    const prevEdge = new Int32Array(n).fill(-1);
    const prevRev = new Uint8Array(n);
    const visited = new Uint8Array(n);

    dist[srcIdx] = 0;

    // Simple binary min-heap for O((V+E) log V) < 1 ms execution on 679 nodes
    const heapNode: number[] = [srcIdx];
    const heapDist: number[] = [0];

    const push = (nd: number, d: number) => {
      heapNode.push(nd);
      heapDist.push(d);
      let idx = heapNode.length - 1;
      while (idx > 0) {
        const par = (idx - 1) >> 1;
        if (heapDist[par] <= heapDist[idx]) break;
        [heapNode[par], heapNode[idx]] = [heapNode[idx], heapNode[par]];
        [heapDist[par], heapDist[idx]] = [heapDist[idx], heapDist[par]];
        idx = par;
      }
    };

    const pop = (): [number, number] | null => {
      if (heapNode.length === 0) return null;
      const topN = heapNode[0];
      const topD = heapDist[0];
      const lastN = heapNode.pop()!;
      const lastD = heapDist.pop()!;
      if (heapNode.length > 0) {
        heapNode[0] = lastN;
        heapDist[0] = lastD;
        let idx = 0;
        const len = heapNode.length;
        while (true) {
          let smallest = idx;
          const l = idx * 2 + 1;
          const r = l + 1;
          if (l < len && heapDist[l] < heapDist[smallest]) smallest = l;
          if (r < len && heapDist[r] < heapDist[smallest]) smallest = r;
          if (smallest === idx) break;
          [heapNode[idx], heapNode[smallest]] = [heapNode[smallest], heapNode[idx]];
          [heapDist[idx], heapDist[smallest]] = [heapDist[smallest], heapDist[idx]];
          idx = smallest;
        }
      }
      return [topN, topD];
    };

    while (heapNode.length > 0) {
      const item = pop();
      if (!item) break;
      const [u, d] = item;
      if (visited[u]) continue;
      visited[u] = 1;
      const list = adj[u];
      for (let k = 0; k < list.length; k++) {
        const nx = list[k];
        const nd = d + nx.len;
        if (nd < dist[nx.to]) {
          dist[nx.to] = nd;
          prevNode[nx.to] = u;
          prevEdge[nx.to] = nx.edgeIdx;
          prevRev[nx.to] = nx.rev;
          push(nx.to, nd);
        }
      }
    }

    return { dist, prevNode, prevEdge, prevRev };
  }

  function extractPath(
    out: DijkstraOut,
    dstIdx: number
  ): {
    reachable: boolean;
    distanceFt: number | null;
    edgeIndices: number[];
    polylines: Array<Array<[number, number, number]>>;
    streetNames: string[];
  } {
    const d = out.dist[dstIdx];
    if (!Number.isFinite(d)) {
      return {
        reachable: false,
        distanceFt: null,
        edgeIndices: [],
        polylines: [],
        streetNames: [],
      };
    }
    const edgeIndices: number[] = [];
    const polylines: Array<Array<[number, number, number]>> = [];
    const streetNames: string[] = [];
    let cur = dstIdx;
    while (out.prevNode[cur] !== -1) {
      const ei = out.prevEdge[cur];
      const rev = out.prevRev[cur];
      const e = edges[ei];
      edgeIndices.push(ei);
      polylines.push(rev ? [...e.pts].reverse() : e.pts);
      const nm = e.seg.name || e.seg.cls;
      if (!streetNames.length || streetNames[streetNames.length - 1] !== nm) {
        streetNames.push(nm);
      }
      cur = out.prevNode[cur];
    }
    edgeIndices.reverse();
    polylines.reverse();
    streetNames.reverse();
    return {
      reachable: true,
      distanceFt: d,
      edgeIndices,
      polylines,
      streetNames,
    };
  }

  const LIFELINES: Array<{
    id: string;
    label: string;
    fromId: string;
    toId: string;
  }> = [
    {
      id: "fire_west",
      label: "Fire → West End",
      fromId: "fire_hq",
      toId: "west_end_rotary",
    },
    {
      id: "fire_pier",
      label: "Fire → MacMillan Pier",
      fromId: "fire_hq",
      toId: "macmillan_pier",
    },
    {
      id: "fire_east",
      label: "Fire → East End",
      fromId: "fire_hq",
      toId: "east_end",
    },
    {
      id: "center_rt6",
      label: "Town Center → Route 6 (Truro)",
      fromId: "town_hall",
      toId: "route6_truro",
    },
  ];

  const matClear = new THREE.MeshBasicMaterial({
    color: 0x22c55e,
    transparent: true,
    opacity: 0.88,
    side: THREE.DoubleSide,
  });
  const matDetour = new THREE.MeshBasicMaterial({
    color: 0xf59e0b,
    transparent: true,
    opacity: 0.92,
    side: THREE.DoubleSide,
  });
  const matSevered = new THREE.MeshBasicMaterial({
    color: 0xef4444,
    transparent: true,
    opacity: 0.84,
    side: THREE.DoubleSide,
  });
  const matBreakMarker = new THREE.MeshBasicMaterial({ color: 0xef4444 });
  const breakGeo = new THREE.SphereGeometry(14, 12, 10);

  interface RouteRenderSpec {
    lfId: string;
    status: LifelineStatus;
    lfRes: LifelineResult;
    polylines: Array<Array<[number, number, number]>>;
    breakPoint: [number, number, number] | null;
  }
  let lastRenderSpecs: RouteRenderSpec[] = [];

  function clearRouteMeshes(): void {
    while (routesContainer.children.length > 0) {
      const ch = routesContainer.children[0];
      routesContainer.remove(ch);
      const mesh = ch as THREE.Mesh;
      if (mesh.geometry && mesh.geometry !== breakGeo) {
        mesh.geometry.disposeBoundsTree?.();
        mesh.geometry.dispose();
      }
      const idx = clickableObjects.indexOf(ch);
      if (idx !== -1) clickableObjects.splice(idx, 1);
    }
  }

  function renderRouteMeshesFromSpecs(): void {
    clearRouteMeshes();
    for (const spec of lastRenderSpecs) {
      if (spec.breakPoint) {
        const [bx, bz, fb] = spec.breakPoint;
        const groundY = terrain.sampleRenderedSurfaceY(bx, bz) ?? fb;
        const marker = new THREE.Mesh(breakGeo, matBreakMarker);
        marker.position.set(bx, groundY + 9, bz);
        marker.userData.noExport = true;
        routesContainer.add(marker);
      }
      if (spec.polylines.length > 0) {
        const ribbonGeo = buildRouteRibbonGeometry(
          spec.polylines,
          ROUTE_HALF_WIDTH_FT,
          ROUTE_ELEV_OFFSET_FT,
          terrain
        );
        ribbonGeo.computeBoundsTree();
        const mat =
          spec.status === "CLEAR"
            ? matClear
            : spec.status === "DETOUR"
            ? matDetour
            : matSevered;
        const mesh = new THREE.Mesh(ribbonGeo, mat);
        mesh.name = `route-corridor-${spec.lfId}`;
        mesh.renderOrder = spec.status === "SEVERED" ? 5 : 4;
        const ud = mesh.userData as ClickableUserData;
        ud.inspKey = "emergencyRoute";
        ud.customData = spec.lfRes;
        ud.noExport = true;
        routesContainer.add(mesh);
        clickableObjects.push(mesh);
      }
    }
  }

  function conformToTerrain(): void {
    for (const b of anchorBeacons) {
      const groundY = terrain.sampleRenderedSurfaceY(b.x, b.z) ?? b.fallbackY;
      b.mesh.position.y = groundY + 18;
    }
    renderRouteMeshesFromSpecs();
  }

  function renderLifelinesUI(results: LifelineResult[]): void {
    const listEl = document.getElementById("routing-lifelines");
    const badgeEl = document.getElementById("routing-summary-badge");
    if (badgeEl) {
      const severed = results.filter((r) => r.status === "SEVERED").length;
      const detoured = results.filter((r) => r.status === "DETOUR").length;
      badgeEl.textContent =
        severed > 0
          ? `${severed} SEVERED`
          : detoured > 0
          ? `${detoured} DETOUR`
          : "ALL CLEAR";
      badgeEl.style.color =
        severed > 0 ? "#fca5a5" : detoured > 0 ? "#fcd34d" : "#4ade80";
    }
    if (!listEl) return;
    listEl.innerHTML = results
      .map((r) => {
        const cls =
          r.status === "CLEAR"
            ? "clear"
            : r.status === "DETOUR"
            ? "detour"
            : "severed";
        const meta =
          r.distanceFt !== null && r.etaMin !== null
            ? `${(r.distanceFt / 5280).toFixed(2)} mi · ${r.etaMin.toFixed(1)}m`
            : r.floodedBlockName
            ? `Blocked: ${r.floodedBlockName}`
            : "Impassable";
        return `
          <div class="routing-row ${cls}" data-lifeline="${r.id}">
            <div class="routing-row-top">
              <span class="routing-name">${r.label}</span>
              <span class="routing-badge">${r.status}</span>
            </div>
            <div class="routing-meta">${meta}</div>
          </div>
        `;
      })
      .join("");
  }

  function recompute(): LifelineResult[] {
    const fireNode = anchorById.get("fire_hq")!.nodeIdx;
    const thNode = anchorById.get("town_hall")!.nodeIdx;

    const baseFromFire = runDijkstra(fireNode, true, emergencyOverride);
    const liveFromFire = runDijkstra(fireNode, false, emergencyOverride);
    const baseFromTh = runDijkstra(thNode, true, emergencyOverride);
    const liveFromTh = runDijkstra(thNode, false, emergencyOverride);

    lastReachability = anchors.map((anc) => {
      const d = liveFromFire.dist[anc.nodeIdx];
      return {
        name: anc.name,
        reachableFromFire: Number.isFinite(d),
        distFt: Number.isFinite(d) ? d : null,
      };
    });

    const results: LifelineResult[] = [];
    const nextSpecs: RouteRenderSpec[] = [];

    for (const lf of LIFELINES) {
      const fromAnc = anchorById.get(lf.fromId)!;
      const toAnc = anchorById.get(lf.toId)!;
      const baseOut = lf.fromId === "town_hall" ? baseFromTh : baseFromFire;
      const liveOut = lf.fromId === "town_hall" ? liveFromTh : liveFromFire;

      const basePath = extractPath(baseOut, toAnc.nodeIdx);
      const livePath = extractPath(liveOut, toAnc.nodeIdx);

      let status: LifelineStatus;
      let floodedBlockName: string | null = null;
      let renderPolylines: Array<Array<[number, number, number]>>;
      let breakPoint: [number, number, number] | null = null;

      if (!livePath.reachable) {
        status = "SEVERED";
        renderPolylines = basePath.polylines;
        // Identify first flooded segment on baseline route
        for (const ei of basePath.edgeIndices) {
          const e = edges[ei];
          if (isEdgeFlooded(e)) {
            floodedBlockName = e.seg.name || e.seg.id;
            const mid = e.pts[Math.floor(e.pts.length * 0.5)];
            breakPoint = [mid[0], mid[1], mid[2]];
            break;
          }
        }
      } else {
        const sameLen =
          basePath.distanceFt !== null &&
          livePath.distanceFt !== null &&
          livePath.distanceFt <= basePath.distanceFt * 1.015;
        const sameEdges =
          basePath.edgeIndices.length === livePath.edgeIndices.length &&
          basePath.edgeIndices.every((ei, idx) => ei === livePath.edgeIndices[idx]);
        status = sameLen && sameEdges ? "CLEAR" : "DETOUR";
        renderPolylines = livePath.polylines;
      }

      const activeDist = livePath.distanceFt;
      const etaMin =
        activeDist !== null ? activeDist / RESPONSE_SPEED_FT_PER_MIN : null;
      const streets = livePath.reachable
        ? livePath.streetNames.slice(0, 5).join(" → ")
        : basePath.streetNames.slice(0, 5).join(" → ");

      const lfRes: LifelineResult = {
        id: lf.id,
        label: lf.label,
        fromName: fromAnc.name,
        toName: toAnc.name,
        status,
        distanceFt: activeDist,
        baselineDistanceFt: basePath.distanceFt,
        etaMin,
        streetSummary: streets,
        floodedBlockName,
      };
      results.push(lfRes);
      nextSpecs.push({
        lfId: lf.id,
        status,
        lfRes,
        polylines: renderPolylines,
        breakPoint,
      });
    }

    lastRenderSpecs = nextSpecs;
    renderRouteMeshesFromSpecs();
    lastLifelines = results;
    renderLifelinesUI(results);
    return results;
  }

  // Register Inspector handlers
  inspector.registerHandler("emergencyRoute", (payload) => {
    const r = payload.customData as LifelineResult | undefined;
    if (!r) return null;
    const col =
      r.status === "CLEAR"
        ? "#22c55e"
        : r.status === "DETOUR"
        ? "#f59e0b"
        : "#ef4444";
    const distHtml =
      r.distanceFt !== null && r.etaMin !== null
        ? `<strong>${Math.round(r.distanceFt).toLocaleString()} ft</strong> (${(r.distanceFt / 5280).toFixed(2)} mi) · Est. <strong>${r.etaMin.toFixed(1)} min</strong> @ 25 mph`
        : `Impassable${r.floodedBlockName ? ` — Flooded at <strong>${r.floodedBlockName}</strong>` : ""}`;
    const baseHtml =
      r.baselineDistanceFt !== null
        ? `${Math.round(r.baselineDistanceFt).toLocaleString()} ft (${(r.baselineDistanceFt / 5280).toFixed(2)} mi)`
        : "N/A";
    return {
      title: `Lifeline: ${r.label}`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Route Status</div><span class="rating-pill" style="background:${col}">${r.status}</span></div>
        <div class="insp-row"><div class="insp-lbl">Active Route Distance &amp; ETA</div><div>${distHtml}</div></div>
        <div class="insp-row"><div class="insp-lbl">Baseline Dry Route</div><div>${baseHtml} · 1-Way Rule: ${emergencyOverride ? "Fire/EMS Override" : "Civilian (Commercial St 1-Way)"}</div></div>
        <div class="insp-row"><div class="insp-lbl">Corridor Sequence</div><div>${r.streetSummary || "Local network"}</div></div>
      `,
    };
  });

  inspector.registerHandler("emergencyAnchor", (payload) => {
    const anc = payload.customData as AnchorSpec | undefined;
    if (!anc) return null;
    const nd = nodes[anc.nodeIdx];
    const [spE, spN] = townToStatePlane(nd.x, nd.z);
    const reach = lastReachability.find((x) => x.name === anc.name);
    const badgeCol = reach?.reachableFromFire ? "#22c55e" : "#ef4444";
    const badgeTxt = reach?.reachableFromFire
      ? `REACHABLE FROM FIRE HQ (${Math.round(reach.distFt || 0).toLocaleString()} ft)`
      : "ISOLATED FROM FIRE HQ";
    return {
      title: `Emergency Anchor: ${anc.name}`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Fire / EMS Reachability</div><span class="rating-pill" style="background:${badgeCol}">${badgeTxt}</span></div>
        <div class="insp-row"><div class="insp-lbl">Snapped Road Elevation</div><div>+${nd.elevFt.toFixed(2)}' NAVD88</div></div>
        <div class="insp-row"><div class="insp-lbl">Coordinates (EPSG:2249)</div><div>E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</div></div>
      `,
    };
  });

  function syncVisibilityCheckboxes(visible: boolean): void {
    const layerChk = document.querySelector<HTMLInputElement>(
      '#layer-list input[data-layer="emergencyRoutes"]'
    );
    const panelChk = document.getElementById("chk-emergency-routes") as HTMLInputElement | null;
    if (layerChk) layerChk.checked = visible;
    if (panelChk) panelChk.checked = visible;
  }

  function setVisible(visible: boolean): void {
    sceneCtx.layers.setVisible("emergencyRoutes", visible);
    syncVisibilityCheckboxes(visible);
  }

  function setEmergencyOverride(override: boolean): void {
    emergencyOverride = override;
    const chk = document.getElementById("chk-routing-override") as HTMLInputElement | null;
    if (chk) chk.checked = override;
    recompute();
  }

  // Wire UI Events
  document.getElementById("chk-emergency-routes")?.addEventListener("change", (e) => {
    setVisible((e.target as HTMLInputElement).checked);
  });

  document.getElementById("chk-routing-override")?.addEventListener("change", (e) => {
    setEmergencyOverride((e.target as HTMLInputElement).checked);
  });

  floodEngine.onFloodChange(() => {
    recompute();
  });

  // Initial computation
  recompute();
  syncVisibilityCheckboxes(true);

  return {
    group,
    clickableObjects,
    isEmergencyOverride: () => emergencyOverride,
    setEmergencyOverride,
    setVisible,
    recompute,
    conformToTerrain,
    getLifelines: () => [...lastLifelines],
    getAnchorReachability: () => [...lastReachability],
  };
}
