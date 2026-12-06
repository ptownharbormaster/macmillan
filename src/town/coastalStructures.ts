import * as THREE from "three";
import { convertElevation } from "../core/coords";
import type { SceneContext } from "../core/scene";
import { makeCanvasTex } from "../core/textures";
import type { ClickableUserData } from "../core/types";
import type { InspectorController } from "../ui/inspector";
import type { LabelManager } from "../ui/labels";
import type { TownTerrainController } from "./terrain";

export interface CoastalStructureRecord {
  id: string;
  name: string;
  altName: string;
  category: "breakwater" | "dike" | "wharf" | "boatyard" | "pier";
  geometryType: "polygon" | "polyline";
  osmWayIds: number[];
  widthFt: number;
  lengthFt: number;
  perimeterFt: number | null;
  areaSqFt: number | null;
  centroidEpsg2249: [number, number];
  centroidTownXZ: [number, number];
  coordinatesEpsg2249: Array<[number, number]>;
  coordinatesTownXZ: Array<[number, number]>;
  inspector: {
    title: string;
    built: string;
    structure: string;
    rating: string;
    ratingColor: string;
    source: string;
    dims: string;
    elev: string;
  };
  elevationsNavd88Ft: {
    min: number;
    median: number;
    p90: number;
    max: number;
    centerMedian: number;
    crestProfileFt: number[];
  };
  elevationsMlwFt: {
    min: number;
    median: number;
    p90: number;
    max: number;
  };
}

interface CoastalStructuresPayload {
  structures: CoastalStructureRecord[];
}

export interface CoastalStructuresController {
  group: THREE.Group;
  structures: CoastalStructureRecord[];
  clickableObjects: THREE.Object3D[];
}

function createRiprapTexture(): THREE.CanvasTexture {
  let seed = 777;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  return makeCanvasTex(
    256,
    256,
    (ctx, w, h) => {
      ctx.fillStyle = "#5c5952";
      ctx.fillRect(0, 0, w, h);
      for (let i = 0; i < 420; i++) {
        const x = rng() * w;
        const y = rng() * h;
        const rx = 5 + rng() * 14;
        const ry = 4 + rng() * 11;
        const shade = 75 + Math.floor(rng() * 75);
        const warm = Math.floor(rng() * 18);
        ctx.fillStyle = `rgb(${shade + warm}, ${shade + Math.floor(warm * 0.5)}, ${shade - 4})`;
        ctx.beginPath();
        ctx.ellipse(x, y, rx, ry, rng() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = "rgba(22, 20, 18, 0.45)";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      }
    },
    18,
    2
  );
}

function sampleProfile(profile: number[], t: number, fallback: number): number {
  if (!profile.length) return fallback;
  if (profile.length === 1) return profile[0];
  const f = Math.max(0, Math.min(1, t)) * (profile.length - 1);
  const i0 = Math.floor(f);
  const i1 = Math.min(profile.length - 1, i0 + 1);
  const u = f - i0;
  return profile[i0] * (1 - u) + profile[i1] * u;
}

function densifyPolyline(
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

/**
 * Build a trapezoidal granite armor-stone rubble-mound ribbon in Town World Frame
 * (+X East, +Y NAVD88 ft, +Z South) with outward CCW faces.
 */
function buildTrapezoidalRiprapGeometry(
  rawPts: Array<[number, number]>,
  crestHalfW: number,
  baseHalfW: number,
  baseY: number,
  crestProfile: number[],
  medianFallback: number
): THREE.BufferGeometry {
  const pts = densifyPolyline(rawPts, 65.0);
  const n = pts.length;

  const cumDist = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    cumDist[i] =
      cumDist[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  const totalLen = Math.max(1.0, cumDist[n - 1]);

  // Station cross sections: [LB, LT, RT, RB]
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
    // Right-hand perpendicular in XZ (+Y up): left = (+uz, -ux), right = (-uz, +ux)
    const rx = -uz;
    const rz = ux;

    const t = cumDist[i] / totalLen;
    const crestY = sampleProfile(crestProfile, t, medianFallback);
    const [cx, cz] = pts[i];

    lb.push([cx - rx * baseHalfW, baseY, cz - rz * baseHalfW]);
    lt.push([cx - rx * crestHalfW, crestY, cz - rz * crestHalfW]);
    rt.push([cx + rx * crestHalfW, crestY, cz + rz * crestHalfW]);
    rb.push([cx + rx * baseHalfW, baseY, cz + rz * baseHalfW]);
  }

  const pos: number[] = [];
  const uvs: number[] = [];

  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    ua: [number, number],
    ub: [number, number],
    uc: [number, number]
  ) => {
    pos.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
    uvs.push(ua[0], ua[1], ub[0], ub[1], uc[0], uc[1]);
  };

  for (let i = 0; i < n - 1; i++) {
    const v0 = cumDist[i] / 60.0;
    const v1 = cumDist[i + 1] / 60.0;

    // Left slope (outward normal = left + up)
    pushTri(lb[i], lt[i], lt[i + 1], [0, v0], [0.35, v0], [0.35, v1]);
    pushTri(lb[i], lt[i + 1], lb[i + 1], [0, v0], [0.35, v1], [0, v1]);

    // Crest top (outward normal = +Y)
    pushTri(lt[i], rt[i], rt[i + 1], [0.35, v0], [0.65, v0], [0.65, v1]);
    pushTri(lt[i], rt[i + 1], lt[i + 1], [0.35, v0], [0.65, v1], [0.35, v1]);

    // Right slope (outward normal = right + up)
    pushTri(rt[i], rb[i], rb[i + 1], [0.65, v0], [1, v0], [1, v1]);
    pushTri(rt[i], rb[i + 1], rt[i + 1], [0.65, v0], [1, v1], [0.65, v1]);
  }

  // End caps
  pushTri(rt[0], lt[0], lb[0], [0.65, 0], [0.35, 0], [0, 0]);
  pushTri(rt[0], lb[0], rb[0], [0.65, 0], [0, 0], [1, 0]);

  const last = n - 1;
  pushTri(lt[last], rt[last], rb[last], [0.35, 1], [0.65, 1], [1, 1]);
  pushTri(lt[last], rb[last], lb[last], [0.35, 1], [1, 1], [0, 1]);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function pointInPolygonXZ(x: number, z: number, poly: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const zi = poly[i][1];
    const xj = poly[j][0];
    const zj = poly[j][1];
    const intersect = zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function buildExtrudedPolygonSlab(
  polyXZ: Array<[number, number]>,
  yBot: number,
  yTop: number
): THREE.BufferGeometry {
  const pts =
    polyXZ.length > 2 &&
    Math.hypot(
      polyXZ[0][0] - polyXZ[polyXZ.length - 1][0],
      polyXZ[0][1] - polyXZ[polyXZ.length - 1][1]
    ) < 0.01
      ? polyXZ.slice(0, -1)
      : polyXZ;

  const shape = new THREE.Shape();
  shape.moveTo(pts[0][0], -pts[0][1]);
  for (let i = 1; i < pts.length; i++) {
    shape.lineTo(pts[i][0], -pts[i][1]);
  }
  shape.closePath();

  const depth = Math.max(0.5, yTop - yBot);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth,
    bevelEnabled: false,
    curveSegments: 1,
  });
  geo.rotateX(-Math.PI / 2);
  geo.translate(0, yBot, 0);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function createPileInstancedMesh(
  piles: Array<[number, number, number, number]>,
  radius: number,
  color: number,
  roughness = 0.88
): THREE.InstancedMesh | null {
  if (!piles.length) return null;
  const geo = new THREE.CylinderGeometry(radius, radius, 1, 8);
  const mat = new THREE.MeshStandardMaterial({ color, roughness });
  const im = new THREE.InstancedMesh(geo, mat, piles.length);
  im.castShadow = true;
  im.receiveShadow = true;
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  piles.forEach(([x, z, y0, y1], i) => {
    const h = Math.max(1.0, y1 - y0);
    pos.set(x, 0.5 * (y0 + y1), z);
    scl.set(1, h, 1);
    m4.compose(pos, q, scl);
    im.setMatrixAt(i, m4);
  });
  im.instanceMatrix.needsUpdate = true;
  return im;
}

export async function buildCoastalStructures(
  sceneCtx: SceneContext,
  parentGroup: THREE.Group,
  terrain: TownTerrainController,
  inspector: InspectorController,
  labels: LabelManager
): Promise<CoastalStructuresController> {
  const url = `${import.meta.env.BASE_URL}data/terrain/coastal_structures.json`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch coastal_structures.json (${res.status})`);
  }
  const payload = (await res.json()) as CoastalStructuresPayload;
  const structures = payload.structures;

  const group = new THREE.Group();
  group.name = "coastal-structures";
  sceneCtx.layers.registerLayer("coastalStructures", group, true);
  parentGroup.add(group);

  const clickableObjects: THREE.Object3D[] = [];
  const registerClick = (obj: THREE.Object3D, rec: CoastalStructureRecord) => {
    const ud = obj.userData as ClickableUserData;
    ud.inspKey = "coastalStructure";
    ud.customData = rec;
    clickableObjects.push(obj);
  };

  // Register custom inspector card for all 6 surveyed coastal structures
  inspector.registerHandler("coastalStructure", (inspPayload, ctx) => {
    const st = inspPayload.customData as CoastalStructureRecord | undefined;
    if (!st) return null;
    const medD = convertElevation(st.elevationsNavd88Ft.median, ctx.datum);
    const maxD = convertElevation(st.elevationsNavd88Ft.max, ctx.datum);
    const minD = convertElevation(st.elevationsNavd88Ft.min, ctx.datum);
    const tideD = convertElevation(ctx.waterLevelNAVD88, ctx.datum);

    let tideStatusHtml = "";
    if (st.category === "breakwater" || st.category === "dike") {
      const freeboardMed = st.elevationsNavd88Ft.median - ctx.waterLevelNAVD88;
      const freeboardMin = st.elevationsNavd88Ft.min - ctx.waterLevelNAVD88;
      const badgeColor =
        freeboardMed <= 0 ? "#ef4444" : freeboardMin <= 0.5 ? "#f59e0b" : "#22c55e";
      const statusTxt =
        freeboardMed <= 0
          ? `OVERTOPPED by ${Math.abs(freeboardMed).toFixed(1)} ft at median crest`
          : freeboardMin <= 0.5
          ? `LOW-SPOT OVERTOPPING RISK (${freeboardMed.toFixed(1)}' median freeboard)`
          : `+${freeboardMed.toFixed(1)} ft crest freeboard above ${tideD >= 0 ? "+" : ""}${tideD.toFixed(1)}' ${ctx.datum}`;
      tideStatusHtml = `<div class="insp-row"><div class="insp-lbl">Tide / Surge Clearance</div><span class="rating-pill" style="background:${badgeColor}">${statusTxt}</span></div>`;
    } else if (st.category === "wharf" || st.category === "pier") {
      const deckEst = 10.5;
      const freeboard = deckEst - ctx.waterLevelNAVD88;
      const badgeColor = freeboard <= 0 ? "#ef4444" : freeboard <= 2.5 ? "#f59e0b" : "#22c55e";
      tideStatusHtml = `<div class="insp-row"><div class="insp-lbl">Deck Freeboard (Est. +${convertElevation(deckEst, ctx.datum).toFixed(1)}' ${ctx.datum})</div><span class="rating-pill" style="background:${badgeColor}">${freeboard >= 0 ? "+" : ""}${freeboard.toFixed(1)} ft clearance</span></div>`;
    }

    const elevRangeLabel =
      st.category === "wharf" || st.category === "pier"
        ? `Under-pier seabed ${minD.toFixed(1)}' to ${medD >= 0 ? "+" : ""}${medD.toFixed(1)}' ${ctx.datum} · Shore bulkhead ${maxD >= 0 ? "+" : ""}${maxD.toFixed(1)}' ${ctx.datum}`
        : `Crest min ${minD >= 0 ? "+" : ""}${minD.toFixed(1)}' · med ${medD >= 0 ? "+" : ""}${medD.toFixed(1)}' · max ${maxD >= 0 ? "+" : ""}${maxD.toFixed(1)}' ${ctx.datum}`;

    return {
      title: st.inspector.title || st.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">Asset Status</div><span class="rating-pill" style="background:${st.inspector.ratingColor}">${st.inspector.rating}</span></div>
        ${tideStatusHtml}
        <div class="insp-row"><div class="insp-lbl">Built / Classification</div><div>${st.inspector.built}</div></div>
        <div class="insp-row"><div class="insp-lbl">Dimensions</div><div>${st.inspector.dims}${st.areaSqFt ? ` · Footprint ${Math.round(st.areaSqFt).toLocaleString()} sq ft` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Surveyed Elevations (${ctx.datum})</div><div>${elevRangeLabel}</div></div>
        <div class="insp-row"><div class="insp-lbl">Structural System</div><div>${st.inspector.structure}</div></div>
        <div class="insp-row"><div class="insp-lbl">Centroid (EPSG:2249)</div><div>E ${st.centroidEpsg2249[0].toFixed(1)} ft, N ${st.centroidEpsg2249[1].toFixed(1)} ft (Town ${st.centroidTownXZ[0].toFixed(0)}, ${st.centroidTownXZ[1].toFixed(0)})</div></div>
        <div class="insp-row"><div class="insp-lbl">Authoritative Source</div><div>${st.inspector.source}</div></div>
      `,
    };
  });

  const riprapTex = createRiprapTexture();
  const matGranite = new THREE.MeshStandardMaterial({
    map: riprapTex,
    color: 0xb8b2a6,
    roughness: 0.94,
    metalness: 0.03,
  });
  const matTimberDeck = new THREE.MeshStandardMaterial({
    color: 0x877763,
    roughness: 0.88,
    metalness: 0.02,
  });
  const matConcreteDeck = new THREE.MeshStandardMaterial({
    color: 0x9fa6ad,
    roughness: 0.82,
    metalness: 0.04,
  });
  const matBoatyard = new THREE.MeshStandardMaterial({
    color: 0x7c7469,
    roughness: 0.88,
  });
  const matShop = new THREE.MeshStandardMaterial({
    color: 0x7f2626,
    roughness: 0.82,
  });
  const matRoof = new THREE.MeshStandardMaterial({
    color: 0x334155,
    roughness: 0.85,
  });

  const byId = new Map(structures.map((s) => [s.id, s]));
  const longPointRec = byId.get("long_point_dike");

  for (const st of structures) {
    if (st.id === "west_end_breakwater") {
      // Actual stone breakwater centerline passes through the OpenSpace parcel (Z <= 8561)
      const pts = longPointRec
        ? longPointRec.coordinatesTownXZ.filter((p) => p[1] <= 8562)
        : st.coordinatesTownXZ;
      const geo = buildTrapezoidalRiprapGeometry(
        pts,
        12.0,
        24.0,
        -6.0,
        st.elevationsNavd88Ft.crestProfileFt,
        st.elevationsNavd88Ft.median
      );
      const mesh = new THREE.Mesh(geo, matGranite);
      mesh.name = "structure-west-end-breakwater";
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      registerClick(mesh, st);
      group.add(mesh);

      const mid = pts[Math.floor(pts.length * 0.5)] || st.centroidTownXZ;
      labels.addLabelWorld(
        "West End Breakwater",
        mid[0],
        st.elevationsNavd88Ft.max + 10,
        mid[1],
        "town-landmark",
        "coastalStructures"
      );
    } else if (st.id === "long_point_dike") {
      // Southern causeway dike section from the breakwater bend to Long Point spit
      const pts = st.coordinatesTownXZ.filter((p) => p[1] >= 8520);
      const prof = st.elevationsNavd88Ft.crestProfileFt;
      const halfProf = prof.slice(Math.floor(prof.length * 0.52));
      const geo = buildTrapezoidalRiprapGeometry(
        pts,
        10.0,
        22.0,
        -6.0,
        halfProf.length >= 2 ? halfProf : prof,
        st.elevationsNavd88Ft.median
      );
      const mesh = new THREE.Mesh(geo, matGranite);
      mesh.name = "structure-long-point-dike";
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      registerClick(mesh, st);
      group.add(mesh);

      const mid = pts[Math.floor(pts.length * 0.5)] || st.centroidTownXZ;
      labels.addLabelWorld(
        "Long Point Dike",
        mid[0],
        st.elevationsNavd88Ft.max + 10,
        mid[1],
        "town-landmark",
        "coastalStructures"
      );
    } else if (st.id === "harbor_breakwater") {
      // Extract centerline from the 6-vertex USACE breakwater polygon
      const c = st.coordinatesTownXZ;
      const centerPts: Array<[number, number]> =
        c.length >= 6
          ? [
              [0.5 * (c[0][0] + c[1][0]), 0.5 * (c[0][1] + c[1][1])],
              [0.5 * (c[2][0] + c[5][0]), 0.5 * (c[2][1] + c[5][1])],
              [0.5 * (c[3][0] + c[4][0]), 0.5 * (c[3][1] + c[4][1])],
            ]
          : c;
      const geo = buildTrapezoidalRiprapGeometry(
        centerPts,
        16.0,
        34.0,
        -18.0,
        st.elevationsNavd88Ft.crestProfileFt,
        st.elevationsNavd88Ft.median
      );
      const mesh = new THREE.Mesh(geo, matGranite);
      mesh.name = "structure-harbor-east-breakwater";
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      registerClick(mesh, st);
      group.add(mesh);

      labels.addLabelWorld(
        "East Breakwater",
        st.centroidTownXZ[0],
        st.elevationsNavd88Ft.max + 10,
        st.centroidTownXZ[1],
        "town-landmark",
        "coastalStructures"
      );
    } else if (st.id === "fishermans_wharf" || st.id === "coast_guard_pier") {
      const isUscg = st.id === "coast_guard_pier";
      const deckTop = 10.5; // ft NAVD88 (~+15.45 ft MLW)
      const deckBot = 8.9;
      const poly = st.coordinatesTownXZ;

      const deckGeo = buildExtrudedPolygonSlab(poly, deckBot, deckTop);
      const deckMesh = new THREE.Mesh(
        deckGeo,
        isUscg ? matConcreteDeck : matTimberDeck
      );
      deckMesh.name = `structure-${st.id}`;
      deckMesh.castShadow = true;
      deckMesh.receiveShadow = true;
      registerClick(deckMesh, st);
      group.add(deckMesh);

      // Compute AABB and populate timber/concrete pile grid under deck where seabed < +6.5 ft
      let xMin = Infinity;
      let xMax = -Infinity;
      let zMin = Infinity;
      let zMax = -Infinity;
      for (const [x, z] of poly) {
        if (x < xMin) xMin = x;
        if (x > xMax) xMax = x;
        if (z < zMin) zMin = z;
        if (z > zMax) zMax = z;
      }

      const piles: Array<[number, number, number, number]> = [];
      const step = isUscg ? 24 : 26;
      for (let px = xMin + 8; px <= xMax - 8; px += step) {
        for (let pz = zMin + 8; pz <= zMax - 8; pz += step) {
          if (!pointInPolygonXZ(px, pz, poly)) continue;
          const seabed = terrain.sampleElevationNAVD88(px, pz) ?? -10.0;
          if (seabed < 6.5) {
            piles.push([px, pz, Math.min(seabed - 3.0, -8.0), deckBot + 0.2]);
          }
        }
      }
      // Also add perimeter fender piles along offshore segments
      for (let i = 0; i < poly.length - 1; i++) {
        const [x0, z0] = poly[i];
        const [x1, z1] = poly[i + 1];
        const segLen = Math.hypot(x1 - x0, z1 - z0);
        if (segLen < 40) continue;
        const count = Math.floor(segLen / 36);
        for (let k = 1; k < count; k++) {
          const t = k / count;
          const fx = x0 + (x1 - x0) * t;
          const fz = z0 + (z1 - z0) * t;
          const seabed = terrain.sampleElevationNAVD88(fx, fz) ?? -10.0;
          if (seabed < 3.0) {
            piles.push([fx, fz, Math.min(seabed - 3.0, -8.0), deckTop + 2.4]);
          }
        }
      }

      const pileMesh = createPileInstancedMesh(
        piles,
        isUscg ? 0.65 : 0.55,
        isUscg ? 0x64748b : 0x4b3b2c
      );
      if (pileMesh) {
        pileMesh.name = `structure-${st.id}-piles`;
        registerClick(pileMesh, st);
        group.add(pileMesh);
      }

      labels.addLabelWorld(
        isUscg ? "USCG Pier" : "Fisherman's Wharf",
        st.centroidTownXZ[0],
        deckTop + 12,
        st.centroidTownXZ[1],
        "town-landmark",
        "coastalStructures"
      );
    } else if (st.id === "flyers_boatyard") {
      // Coastal seawall yard + marine railway ramp + shop + short timber pier
      const yardTop = st.elevationsNavd88Ft.median; // +10.89 ft NAVD88
      const yardGeo = buildExtrudedPolygonSlab(st.coordinatesTownXZ, -4.0, yardTop);
      const yardMesh = new THREE.Mesh(yardGeo, matBoatyard);
      yardMesh.name = "structure-flyers-boatyard";
      yardMesh.castShadow = true;
      yardMesh.receiveShadow = true;
      registerClick(yardMesh, st);
      group.add(yardMesh);

      const [cx, cz] = st.centroidTownXZ;
      // Red boat-shop building on landward half
      const shopBody = new THREE.Mesh(new THREE.BoxGeometry(58, 11, 36), matShop);
      shopBody.position.set(cx - 18, yardTop + 5.5, cz - 14);
      shopBody.rotation.y = -0.68;
      shopBody.castShadow = true;
      shopBody.receiveShadow = true;
      registerClick(shopBody, st);

      const shopRoof = new THREE.Mesh(new THREE.ConeGeometry(34, 8, 4), matRoof);
      shopRoof.scale.set(1.0, 1.0, 0.72);
      shopRoof.rotation.y = -0.68 + Math.PI / 4;
      shopRoof.position.set(cx - 18, yardTop + 14.5, cz - 14);
      shopRoof.castShadow = true;
      registerClick(shopRoof, st);

      // Sloped haul-out marine railway & timber shuttle pier extending SE into harbor
      const rampGeo = new THREE.BoxGeometry(20, 1.5, 115);
      const ramp = new THREE.Mesh(rampGeo, matTimberDeck);
      ramp.position.set(cx + 48, yardTop - 5.5, cz + 54);
      ramp.rotation.y = 0.68;
      ramp.rotation.x = 0.11;
      ramp.castShadow = true;
      ramp.receiveShadow = true;
      registerClick(ramp, st);

      const pierDeck = new THREE.Mesh(new THREE.BoxGeometry(12, 1.2, 95), matTimberDeck);
      pierDeck.position.set(cx + 70, 9.6, cz + 38);
      pierDeck.rotation.y = 0.68;
      pierDeck.castShadow = true;
      pierDeck.receiveShadow = true;
      registerClick(pierDeck, st);

      const flyerPiles: Array<[number, number, number, number]> = [];
      for (let d = 10; d <= 90; d += 20) {
        const px = cx + 38 + Math.sin(0.68) * d;
        const pz = cz + 12 + Math.cos(0.68) * d;
        const sb = terrain.sampleElevationNAVD88(px, pz) ?? -5.0;
        flyerPiles.push([px - 4, pz + 3, Math.min(sb - 2, -6), 9.4]);
        flyerPiles.push([px + 4, pz - 3, Math.min(sb - 2, -6), 9.4]);
      }
      const flyerPileMesh = createPileInstancedMesh(flyerPiles, 0.48, 0x4b3b2c);
      if (flyerPileMesh) {
        registerClick(flyerPileMesh, st);
        group.add(flyerPileMesh);
      }

      group.add(shopBody, shopRoof, ramp, pierDeck);

      labels.addLabelWorld(
        "Flyer's Boatyard",
        cx,
        yardTop + 20,
        cz,
        "town-landmark",
        "coastalStructures"
      );
    }
  }

  sceneCtx.setupCsmObject(group);
  sceneCtx.computeBvhForObject(group);

  return {
    group,
    structures,
    clickableObjects,
  };
}
