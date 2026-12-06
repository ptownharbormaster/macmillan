import * as THREE from "three";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData, LandmarkRecord } from "../core/types";
import type { LabelManager } from "../ui/labels";

export interface LandmarksController {
  group: THREE.Group;
  landmarks: LandmarkRecord[];
  clickableObjects: THREE.Object3D[];
  getById: (id: string) => LandmarkRecord | null;
  updateLandmarks: (tSec: number, nightBoost: number) => void;
}

interface LandmarksFile {
  version: number;
  count: number;
  landmarks: LandmarkRecord[];
}

interface AnimatedBeacon {
  pivot: THREE.Group;
  lensMat: THREE.MeshStandardMaterial;
  beamMat: THREE.MeshBasicMaterial;
  haloMat: THREE.MeshBasicMaterial;
  pointLight: THREE.PointLight | null;
  speedRad: number;
  phase: number;
  maxLightIntensity: number;
}

type Pt2 = [number, number];

function signedArea2D(ring: Pt2[]): number {
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % ring.length];
    sum += x0 * -z1 - x1 * -z0;
  }
  return 0.5 * sum;
}

function normalizeFootprint(raw: Array<[number, number]>): Pt2[] {
  const out: Pt2[] = [];
  for (const [x, z] of raw) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) continue;
    if (out.length === 0 || Math.hypot(x - out[out.length - 1][0], z - out[out.length - 1][1]) > 0.05) {
      out.push([x, z]);
    }
  }
  if (out.length > 2 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) < 0.05) {
    out.pop();
  }
  if (out.length >= 3 && signedArea2D(out) < 0) {
    out.reverse();
  }
  return out;
}

function buildFootprintExtrusionGeo(
  footprint: Pt2[],
  yBot: number,
  yTop: number
): THREE.BufferGeometry {
  const pos: number[] = [];
  const uvs: number[] = [];
  const n = footprint.length;

  for (let i = 0; i < n; i++) {
    const [x0, z0] = footprint[i];
    const [x1, z1] = footprint[(i + 1) % n];
    const len = Math.hypot(x1 - x0, z1 - z0) * 0.04;
    const h = (yTop - yBot) * 0.04;
    pos.push(
      x0, yBot, z0, x1, yBot, z1, x1, yTop, z1,
      x0, yBot, z0, x1, yTop, z1, x0, yTop, z0
    );
    uvs.push(0, 0, len, 0, len, h, 0, 0, len, h, 0, h);
  }

  const contour2 = footprint.map(([x, z]) => new THREE.Vector2(x, -z));
  const tris = THREE.ShapeUtils.triangulateShape(contour2, []);
  for (const [ia, ib, ic] of tris) {
    const a = footprint[ia];
    const b = footprint[ib];
    const c = footprint[ic];
    const ny = (b[1] - a[1]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[1] - a[1]);
    const pb = ny >= 0 ? b : c;
    const pc = ny >= 0 ? c : b;
    pos.push(a[0], yTop, a[1], pb[0], yTop, pb[1], pc[0], yTop, pc[1]);
    uvs.push(a[0] * 0.03, a[1] * 0.03, pb[0] * 0.03, pb[1] * 0.03, pc[0] * 0.03, pc[1] * 0.03);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function buildFootprintPitchedRoofGeo(
  footprint: Pt2[],
  yEave: number,
  yRidge: number,
  mode: "hip" | "gable"
): THREE.BufferGeometry {
  const axes = computeAxes(footprint);
  const pos: number[] = [];
  const uvs: number[] = [];
  const halfW = Math.max(0.5, 0.5 * axes.width);
  const inset = Math.min(0.42 * axes.length, halfW);
  const rise = Math.max(0.5, yRidge - yEave);

  const evalY = (p: Pt2): number => {
    const u = p[0] * axes.ux + p[1] * axes.uz;
    const v = p[0] * axes.vx + p[1] * axes.vz;
    if (mode === "gable") {
      const t = Math.max(0, Math.min(1, 1 - Math.abs(v - axes.vMid) / halfW));
      return yEave + t * rise;
    }
    const d1 = (v - axes.vMin) / halfW;
    const d2 = (axes.vMax - v) / halfW;
    const d3 = (u - axes.uMin) / Math.max(0.5, inset);
    const d4 = (axes.uMax - u) / Math.max(0.5, inset);
    return yEave + Math.max(0, Math.min(1, Math.min(d1, d2, d3, d4))) * rise;
  };

  // Centroid ridge / split triangulation along axes.vMid
  const contour2 = footprint.map(([x, z]) => new THREE.Vector2(x, -z));
  const tris = THREE.ShapeUtils.triangulateShape(contour2, []);

  // Split triangles along v = vMid for clean pitch
  const splitByRidge = (tList: Array<[Pt2, Pt2, Pt2]>): Array<[Pt2, Pt2, Pt2]> => {
    const out: Array<[Pt2, Pt2, Pt2]> = [];
    const evalV = (p: Pt2) => p[0] * axes.vx + p[1] * axes.vz - axes.vMid;
    for (const tri of tList) {
      const d = tri.map((p) => {
        const val = evalV(p);
        return Math.abs(val) < 1e-3 ? 0 : val;
      });
      const hasPos = d[0] > 0 || d[1] > 0 || d[2] > 0;
      const hasNeg = d[0] < 0 || d[1] < 0 || d[2] < 0;
      if (!hasPos || !hasNeg) {
        out.push(tri);
        continue;
      }
      const zIdx = d.findIndex((v) => v === 0);
      if (zIdx !== -1) {
        const A = tri[(zIdx + 2) % 3];
        const B = tri[zIdx];
        const C = tri[(zIdx + 1) % 3];
        const dA = d[(zIdx + 2) % 3];
        const dC = d[(zIdx + 1) % 3];
        const t = dA / (dA - dC);
        const M: Pt2 = [A[0] + (C[0] - A[0]) * t, A[1] + (C[1] - A[1]) * t];
        out.push([A, B, M], [B, C, M]);
      } else {
        const posCnt = (d[0] > 0 ? 1 : 0) + (d[1] > 0 ? 1 : 0) + (d[2] > 0 ? 1 : 0);
        const loneIdx = d.findIndex((v) => (posCnt === 1 ? v > 0 : v < 0));
        const A = tri[loneIdx];
        const B = tri[(loneIdx + 1) % 3];
        const C = tri[(loneIdx + 2) % 3];
        const dA = d[loneIdx];
        const dB = d[(loneIdx + 1) % 3];
        const dC = d[(loneIdx + 2) % 3];
        const t1 = dA / (dA - dB);
        const t2 = dA / (dA - dC);
        const M1: Pt2 = [A[0] + (B[0] - A[0]) * t1, A[1] + (B[1] - A[1]) * t1];
        const M2: Pt2 = [A[0] + (C[0] - A[0]) * t2, A[1] + (C[1] - A[1]) * t2];
        out.push([A, M1, M2], [M1, B, C], [M1, C, M2]);
      }
    }
    return out;
  };

  let roofTris: Array<[Pt2, Pt2, Pt2]> = tris.map(([ia, ib, ic]) => [
    footprint[ia],
    footprint[ib],
    footprint[ic],
  ]);
  roofTris = splitByRidge(roofTris);

  for (const [pa, pb, pc] of roofTris) {
    const ny = (pb[1] - pa[1]) * (pc[0] - pa[0]) - (pb[0] - pa[0]) * (pc[1] - pa[1]);
    const a = pa;
    const b = ny >= 0 ? pb : pc;
    const c = ny >= 0 ? pc : pb;
    pos.push(
      a[0], evalY(a), a[1],
      b[0], evalY(b), b[1],
      c[0], evalY(c), c[1]
    );
    uvs.push(a[0] * 0.04, a[1] * 0.04, b[0] * 0.04, b[1] * 0.04, c[0] * 0.04, c[1] * 0.04);
  }

  // Gable / slope perimeter fill from yEave up to evalY
  for (let i = 0; i < footprint.length; i++) {
    const p0 = footprint[i];
    const p1 = footprint[(i + 1) % footprint.length];
    const v0 = p0[0] * axes.vx + p0[1] * axes.vz - axes.vMid;
    const v1 = p1[0] * axes.vx + p1[1] * axes.vz - axes.vMid;
    if ((v0 > 1e-3 && v1 < -1e-3) || (v0 < -1e-3 && v1 > 1e-3)) {
      const t = v0 / (v0 - v1);
      const m: Pt2 = [p0[0] + (p1[0] - p0[0]) * t, p0[1] + (p1[1] - p0[1]) * t];
      const y0 = evalY(p0);
      const ym = evalY(m);
      const y1 = evalY(p1);
      pos.push(
        p0[0], yEave, p0[1], m[0], yEave, m[1], m[0], ym, m[1],
        p0[0], yEave, p0[1], m[0], ym, m[1], p0[0], y0, p0[1],
        m[0], yEave, m[1], p1[0], yEave, p1[1], p1[0], y1, p1[1],
        m[0], yEave, m[1], p1[0], y1, p1[1], m[0], ym, m[1]
      );
      for (let k = 0; k < 12; k++) uvs.push(0, 0);
    } else {
      const y0 = evalY(p0);
      const y1 = evalY(p1);
      if (y0 > yEave + 0.05 || y1 > yEave + 0.05) {
        pos.push(
          p0[0], yEave, p0[1], p1[0], yEave, p1[1], p1[0], y1, p1[1],
          p0[0], yEave, p0[1], p1[0], y1, p1[1], p0[0], y0, p0[1]
        );
        for (let k = 0; k < 6; k++) uvs.push(0, 0);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function computeAxes(ring: Pt2[]): {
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
} {
  let bestArea = Infinity;
  let bestUx = 1;
  let bestUz = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x0, z0] = ring[i];
    const [x1, z1] = ring[(i + 1) % ring.length];
    const dx = x1 - x0;
    const dz = z1 - z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.25) continue;
    const ux = dx / len;
    const uz = dz / len;
    const vx = -uz;
    const vz = ux;
    let uMin = Infinity,
      uMax = -Infinity,
      vMin = Infinity,
      vMax = -Infinity;
    for (const [x, z] of ring) {
      const u = x * ux + z * uz;
      const v = x * vx + z * vz;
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
  const proj = () => {
    let uMin = Infinity,
      uMax = -Infinity,
      vMin = Infinity,
      vMax = -Infinity;
    for (const [x, z] of ring) {
      const u = x * ux + z * uz;
      const v = x * vx + z * vz;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    return { uMin, uMax, vMin, vMax };
  };
  let b = proj();
  if (b.vMax - b.vMin > b.uMax - b.uMin) {
    const tx = ux;
    const tz = uz;
    ux = vx;
    uz = vz;
    vx = -tz;
    vz = tx;
    b = proj();
  }
  return {
    ux,
    uz,
    vx,
    vz,
    ...b,
    vMid: 0.5 * (b.vMin + b.vMax),
    length: Math.max(1, b.uMax - b.uMin),
    width: Math.max(1, b.vMax - b.vMin),
  };
}

function getFootprintYaw(fp: Pt2[]): number {
  if (fp.length < 2) return 0;
  const dx = fp[1][0] - fp[0][0];
  const dz = fp[1][1] - fp[0][1];
  return Math.atan2(dx, dz);
}

export async function buildLandmarks(
  sceneCtx: SceneContext,
  labels: LabelManager
): Promise<LandmarksController> {
  const url = `${import.meta.env.BASE_URL}data/buildings/landmarks.json`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch landmarks.json (${res.status})`);
  }
  const data = (await res.json()) as LandmarksFile;
  const landmarks = data.landmarks;

  const group = new THREE.Group();
  group.name = "town-landmarks";
  sceneCtx.layers.registerLayer("landmarks", group, true);
  sceneCtx.scene.add(group);

  const clickableObjects: THREE.Object3D[] = [];
  const animatedBeacons: AnimatedBeacon[] = [];
  const byId = new Map<string, LandmarkRecord>();

  const registerLandmarkGroup = (lmGroup: THREE.Group, lm: LandmarkRecord) => {
    lmGroup.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      if ((mesh.userData as ClickableUserData).noExport) return;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      const ud = mesh.userData as ClickableUserData;
      ud.inspKey = "townLandmark";
      ud.customData = lm;
      clickableObjects.push(mesh);
    });
  };

  // Shared materials
  const matGranite = new THREE.MeshStandardMaterial({ color: 0xa69f93, roughness: 0.88, metalness: 0.04 });
  const matGraniteDark = new THREE.MeshStandardMaterial({ color: 0x7b756c, roughness: 0.9, metalness: 0.05 });
  const matWhiteClap = new THREE.MeshStandardMaterial({ color: 0xf1efe9, roughness: 0.82 });
  const matCreamClap = new THREE.MeshStandardMaterial({ color: 0xeae4d6, roughness: 0.82 });
  const matCedar = new THREE.MeshStandardMaterial({ color: 0x94836e, roughness: 0.88 });
  const matBrick = new THREE.MeshStandardMaterial({ color: 0x8f2e28, roughness: 0.86 });
  const matSlate = new THREE.MeshStandardMaterial({ color: 0x333c47, roughness: 0.84 });
  const matBlackIron = new THREE.MeshStandardMaterial({ color: 0x1e242b, roughness: 0.48, metalness: 0.55 });
  const matRedAccent = new THREE.MeshStandardMaterial({ color: 0xb91c1c, roughness: 0.65 });
  const matConcrete = new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.9 });
  const matGlass = new THREE.MeshStandardMaterial({
    color: 0x1e3a5f,
    roughness: 0.18,
    metalness: 0.5,
  });
  const matClockFace = new THREE.MeshStandardMaterial({ color: 0xfef9c3, roughness: 0.5 });
  const matGoldTrim = new THREE.MeshStandardMaterial({ color: 0xd97706, roughness: 0.35, metalness: 0.7 });

  // Soft radial/axial fade texture so lighthouse beams dissolve smoothly into night sky
  const beamFadeCanvas = document.createElement("canvas");
  beamFadeCanvas.width = 16;
  beamFadeCanvas.height = 64;
  const bCtx = beamFadeCanvas.getContext("2d");
  if (bCtx) {
    bCtx.fillStyle = "#000000";
    bCtx.fillRect(0, 0, 16, 64);
    const grad = bCtx.createLinearGradient(0, 0, 0, 64);
    grad.addColorStop(0.0, "#f2f2f2");
    grad.addColorStop(0.25, "#999999");
    grad.addColorStop(0.65, "#333333");
    grad.addColorStop(1.0, "#000000");
    bCtx.fillStyle = grad;
    bCtx.fillRect(0, 0, 16, 64);
  }
  const beamFadeTex = new THREE.CanvasTexture(beamFadeCanvas);

  // Helper to attach animated rotating beacon + volumetric cones + night halo glow
  const addLighthouseBeacon = (
    parent: THREE.Group,
    x: number,
    yLantern: number,
    z: number,
    beamColor: number,
    speedRad: number,
    phase: number
  ) => {
    const lensMat = new THREE.MeshStandardMaterial({
      color: beamColor,
      emissive: beamColor,
      emissiveIntensity: 1.6,
      roughness: 0.15,
    });
    const lens = new THREE.Mesh(new THREE.CylinderGeometry(1.5, 1.5, 3.2, 10), lensMat);
    lens.position.set(x, yLantern, z);
    lens.userData.noExport = true;
    parent.add(lens);

    const haloMat = new THREE.MeshBasicMaterial({
      color: beamColor,
      transparent: true,
      opacity: 0.18,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const halo = new THREE.Mesh(new THREE.SphereGeometry(7.5, 12, 10), haloMat);
    halo.position.set(x, yLantern, z);
    halo.userData.noExport = true;
    parent.add(halo);

    const pivot = new THREE.Group();
    pivot.position.set(x, yLantern, z);
    parent.add(pivot);

    const beamMat = new THREE.MeshBasicMaterial({
      color: beamColor,
      alphaMap: beamFadeTex,
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    const beamLen = 210;
    const beamGeo = new THREE.ConeGeometry(28, beamLen, 14, 1, true);
    for (const dir of [-1, 1]) {
      const cone = new THREE.Mesh(beamGeo, beamMat);
      cone.rotation.z = dir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      cone.position.set(dir * (beamLen * 0.5), 0, 0);
      cone.userData.noExport = true;
      pivot.add(cone);
    }

    let ptLight: THREE.PointLight | null = null;
    if (!sceneCtx.isSoftwareRenderer) {
      ptLight = new THREE.PointLight(beamColor, 0, 520, 1.6);
      ptLight.position.set(x, yLantern, z);
      parent.add(ptLight);
    }

    animatedBeacons.push({
      pivot,
      lensMat,
      beamMat,
      haloMat,
      pointLight: ptLight,
      speedRad,
      phase,
      maxLightIntensity: 260,
    });
  };

  for (const lm of landmarks) {
    byId.set(lm.id, lm);
    const lmGroup = new THREE.Group();
    lmGroup.name = `landmark-${lm.id}`;

    const [cx, yGround, cz] = lm.townXYZ;
    const ySkirt = Math.min(lm.groundMinFt, yGround) - 3.0;
    const h = lm.heightFt;
    const fp = normalizeFootprint(lm.footprintXZ);
    const yaw = getFootprintYaw(fp);

    if (lm.id === "pilgrim_monument") {
      // 252-ft tapered Italianate granite tower (Torre del Mangia) + plaza plinth + base museum
      const plinth = new THREE.Mesh(new THREE.BoxGeometry(50, yGround - ySkirt + 5, 50), matGraniteDark);
      plinth.position.set(cx, 0.5 * (ySkirt + yGround + 5), cz);
      plinth.rotation.y = yaw;
      lmGroup.add(plinth);

      // Tapered shaft: y = yGround + 4 to yGround + 198 (height 194)
      const shaft = new THREE.Mesh(
        new THREE.CylinderGeometry(12.2, 19.6, 194, 4),
        matGranite
      );
      shaft.position.set(cx, yGround + 4 + 97, cz);
      shaft.rotation.y = yaw + Math.PI * 0.25;
      lmGroup.add(shaft);

      // Vertical pilaster ribs & stringcourse bands
      for (const bandY of [55, 110, 165, 196]) {
        const t = bandY / 194;
        const w = 27.6 * (1 - t) + 17.3 * t + 1.1;
        const band = new THREE.Mesh(new THREE.BoxGeometry(w, 2.2, w), matGraniteDark);
        band.position.set(cx, yGround + 4 + bandY, cz);
        band.rotation.y = yaw;
        lmGroup.add(band);
      }

      // Corbeled Italianate observation parapet gallery (198..216 ft)
      const corbel = new THREE.Mesh(new THREE.CylinderGeometry(16.2, 12.2, 10, 4), matGraniteDark);
      corbel.position.set(cx, yGround + 203, cz);
      corbel.rotation.y = yaw + Math.PI * 0.25;
      lmGroup.add(corbel);

      const parapet = new THREE.Mesh(new THREE.BoxGeometry(23.2, 8, 23.2), matGranite);
      parapet.position.set(cx, yGround + 212, cz);
      parapet.rotation.y = yaw;
      lmGroup.add(parapet);

      // Corner crenellated battlements
      for (const sx of [-9.5, 0, 9.5]) {
        for (const sz of [-9.5, 0, 9.5]) {
          if (sx === 0 && sz === 0) continue;
          const merlon = new THREE.Mesh(new THREE.BoxGeometry(3.2, 5.5, 3.2), matGraniteDark);
          const rx = sx * Math.cos(yaw) + sz * Math.sin(yaw);
          const rz = -sx * Math.sin(yaw) + sz * Math.cos(yaw);
          merlon.position.set(cx + rx, yGround + 218.7, cz + rz);
          merlon.rotation.y = yaw;
          lmGroup.add(merlon);
        }
      }

      // Recessed upper belfry / lantern chamber (216..240) + pyramidal spire cap (240..252)
      const lantern = new THREE.Mesh(new THREE.BoxGeometry(11.5, 24, 11.5), matGranite);
      lantern.position.set(cx, yGround + 228, cz);
      lantern.rotation.y = yaw;
      lmGroup.add(lantern);

      const archWin = new THREE.Mesh(new THREE.BoxGeometry(12.0, 10, 5.5), matGlass);
      archWin.position.set(cx, yGround + 229, cz);
      archWin.rotation.y = yaw;
      lmGroup.add(archWin);

      const archWin2 = new THREE.Mesh(new THREE.BoxGeometry(5.5, 10, 12.0), matGlass);
      archWin2.position.set(cx, yGround + 229, cz);
      archWin2.rotation.y = yaw;
      lmGroup.add(archWin2);

      const spire = new THREE.Mesh(new THREE.ConeGeometry(8.5, 12.0, 4), matGraniteDark);
      spire.position.set(cx, yGround + 246, cz);
      spire.rotation.y = yaw + Math.PI * 0.25;
      lmGroup.add(spire);

      // Base museum vestibule tucked onto NE side of granite plinth
      const museumWing = new THREE.Mesh(new THREE.BoxGeometry(28, 16, 18), matGraniteDark);
      museumWing.position.set(
        cx + Math.cos(yaw) * 26,
        yGround + 8,
        cz - Math.sin(yaw) * 26
      );
      museumWing.rotation.y = yaw;
      lmGroup.add(museumWing);

      // Subtle pinnacle night lantern glow on High Pole Hill
      const monGlowMat = new THREE.MeshStandardMaterial({
        color: 0xfef3c7,
        emissive: 0xfbbf24,
        emissiveIntensity: 1.2,
      });
      const monBeacon = new THREE.Mesh(new THREE.SphereGeometry(1.6, 8, 8), monGlowMat);
      monBeacon.position.set(cx, yGround + 252.2, cz);
      monBeacon.userData.noExport = true;
      lmGroup.add(monBeacon);

      const monHaloMat = new THREE.MeshBasicMaterial({
        color: 0xfde68a,
        transparent: true,
        opacity: 0.1,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      });
      const monHalo = new THREE.Mesh(new THREE.SphereGeometry(5.5, 10, 8), monHaloMat);
      monHalo.position.set(cx, yGround + 252.2, cz);
      monHalo.userData.noExport = true;
      lmGroup.add(monHalo);

      animatedBeacons.push({
        pivot: new THREE.Group(),
        lensMat: monGlowMat,
        beamMat: new THREE.MeshBasicMaterial({ visible: false }),
        haloMat: monHaloMat,
        pointLight: null,
        speedRad: 0.2,
        phase: 0,
        maxLightIntensity: 0,
      });
    } else if (lm.id === "town_hall") {
      // Second Empire Victorian civic hall + clock/bell tower up to 105 ft
      const yEave = yGround + 38;
      const yRoofTop = yGround + 52;
      const bodyGeo = buildFootprintExtrusionGeo(fp, ySkirt, yEave);
      const roofGeo = buildFootprintPitchedRoofGeo(fp, yEave, yRoofTop, "hip");
      lmGroup.add(new THREE.Mesh(bodyGeo, matCreamClap));
      lmGroup.add(new THREE.Mesh(roofGeo, matSlate));

      // Clock/bell tower rising above central harborfront ridge to yGround + 105
      const axes = computeAxes(fp);
      const tx = cx + axes.vx * 8;
      const tz = cz + axes.vz * 8;
      const towerShaft = new THREE.Mesh(new THREE.BoxGeometry(17, 26, 17), matWhiteClap);
      towerShaft.position.set(tx, yGround + 60, tz);
      towerShaft.rotation.y = Math.atan2(axes.ux, axes.uz);
      lmGroup.add(towerShaft);

      // 4 clock faces
      const clockGeo = new THREE.CircleGeometry(3.2, 16);
      const bezelGeo = new THREE.RingGeometry(3.1, 3.6, 16);
      for (let side = 0; side < 4; side++) {
        const ang = Math.atan2(axes.ux, axes.uz) + side * (Math.PI * 0.5);
        const face = new THREE.Mesh(clockGeo, matClockFace);
        face.position.set(tx + Math.sin(ang) * 8.65, yGround + 65, tz + Math.cos(ang) * 8.65);
        face.rotation.y = ang;
        const bezel = new THREE.Mesh(bezelGeo, matGoldTrim);
        bezel.position.set(tx + Math.sin(ang) * 8.7, yGround + 65, tz + Math.cos(ang) * 8.7);
        bezel.rotation.y = ang;
        lmGroup.add(face, bezel);
      }

      const belfry = new THREE.Mesh(new THREE.BoxGeometry(13.5, 14, 13.5), matSlate);
      belfry.position.set(tx, yGround + 80, tz);
      belfry.rotation.y = Math.atan2(axes.ux, axes.uz);
      lmGroup.add(belfry);

      const spire = new THREE.Mesh(new THREE.ConeGeometry(9.6, 18, 4), matSlate);
      spire.position.set(tx, yGround + 96, tz);
      spire.rotation.y = Math.atan2(axes.ux, axes.uz) + Math.PI * 0.25;
      lmGroup.add(spire);
    } else if (lm.id === "public_library") {
      // Former Center Methodist Church (1860): white clapboard hall + slate gable + steeple to 72 ft
      const yEave = yGround + 30;
      const yRidge = yGround + 46;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yEave), matWhiteClap));
      lmGroup.add(new THREE.Mesh(buildFootprintPitchedRoofGeo(fp, yEave, yRidge, "gable"), matSlate));

      const axes = computeAxes(fp);
      // Place steeple toward Commercial St (+Z / harbor end of the major axis)
      const sign = axes.uz > 0 ? 1 : -1;
      const sx = cx + sign * axes.ux * (0.32 * axes.length);
      const sz = cz + sign * axes.uz * (0.32 * axes.length);
      const tYaw = Math.atan2(axes.ux, axes.uz);

      const base = new THREE.Mesh(new THREE.BoxGeometry(15, 16, 15), matWhiteClap);
      base.position.set(sx, yGround + 44, sz);
      base.rotation.y = tYaw;
      const belfry = new THREE.Mesh(new THREE.BoxGeometry(11.5, 10, 11.5), matCreamClap);
      belfry.position.set(sx, yGround + 55, sz);
      belfry.rotation.y = tYaw;
      const spire = new THREE.Mesh(new THREE.ConeGeometry(7.2, 13, 8), matSlate);
      spire.position.set(sx, yGround + 65.5, sz);
      lmGroup.add(base, belfry, spire);
    } else if (lm.id === "long_point_light" || lm.id === "wood_end_light") {
      // Square brick whitewashed lighthouse + black lantern gallery + rotating/flashing beacon
      const isLong = lm.id === "long_point_light";
      const wBase = isLong ? 18 : 15;
      const yTowerTop = yGround + 28;
      const tower = new THREE.Mesh(
        new THREE.CylinderGeometry(wBase * 0.54, wBase * 0.68, yTowerTop - ySkirt, 4),
        matWhiteClap
      );
      tower.position.set(cx, 0.5 * (ySkirt + yTowerTop), cz);
      tower.rotation.y = yaw + Math.PI * 0.25;
      lmGroup.add(tower);

      const gallery = new THREE.Mesh(new THREE.CylinderGeometry(7.6, 7.6, 2.0, 8), matBlackIron);
      gallery.position.set(cx, yTowerTop + 1.0, cz);
      lmGroup.add(gallery);

      const lanternCage = new THREE.Mesh(new THREE.CylinderGeometry(4.6, 4.6, 5.2, 8), matGlass);
      lanternCage.position.set(cx, yTowerTop + 4.6, cz);
      lmGroup.add(lanternCage);

      const dome = new THREE.Mesh(
        new THREE.ConeGeometry(5.2, yGround + h - (yTowerTop + 7.2), 8),
        isLong ? matRedAccent : matBlackIron
      );
      dome.position.set(cx, 0.5 * (yTowerTop + 7.2 + yGround + h), cz);
      lmGroup.add(dome);

      addLighthouseBeacon(
        lmGroup,
        cx,
        yTowerTop + 4.6,
        cz,
        isLong ? 0x6ee7b7 : 0xf87171,
        isLong ? 1.05 : 0.78,
        isLong ? 0.5 : 2.1
      );
    } else if (lm.id === "race_point_light") {
      // Cylindrical 1876 cast-iron white tower + black gallery + flashing white beacon + oil house
      const yTowerTop = yGround + 33;
      const basePad = new THREE.Mesh(new THREE.CylinderGeometry(9.2, 9.8, yGround - ySkirt + 2, 16), matConcrete);
      basePad.position.set(cx, 0.5 * (ySkirt + yGround + 2), cz);
      lmGroup.add(basePad);

      const tower = new THREE.Mesh(new THREE.CylinderGeometry(6.2, 8.1, 32, 20), matWhiteClap);
      tower.position.set(cx, yGround + 17, cz);
      lmGroup.add(tower);

      const gallery = new THREE.Mesh(new THREE.CylinderGeometry(8.4, 7.2, 2.0, 16), matBlackIron);
      gallery.position.set(cx, yTowerTop + 1.0, cz);
      lmGroup.add(gallery);

      const lantern = new THREE.Mesh(new THREE.CylinderGeometry(4.8, 4.8, 5.8, 12), matGlass);
      lantern.position.set(cx, yTowerTop + 4.9, cz);
      lmGroup.add(lantern);

      const dome = new THREE.Mesh(new THREE.ConeGeometry(5.4, h - 38.8, 12), matBlackIron);
      dome.position.set(cx, yTowerTop + 7.8 + 0.5 * (h - 38.8), cz);
      lmGroup.add(dome);

      const oilHouse = new THREE.Mesh(new THREE.BoxGeometry(14, 9, 10), matWhiteClap);
      oilHouse.position.set(cx + 15, yGround + 4.5, cz + 6);
      lmGroup.add(oilHouse);

      addLighthouseBeacon(lmGroup, cx, yTowerTop + 4.9, cz, 0xfffbeb, 0.68, 0.0);
    } else if (lm.id === "uscg_station_provincetown") {
      const yEave = yGround + 20;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yEave), matWhiteClap));
      lmGroup.add(new THREE.Mesh(buildFootprintPitchedRoofGeo(fp, yEave, yGround + 27, "hip"), matSlate));

      // Coast Guard red stripe trim & watch cupola
      const cupola = new THREE.Mesh(new THREE.BoxGeometry(16, 6.5, 16), matWhiteClap);
      cupola.position.set(cx, yGround + 28, cz);
      const cupolaRoof = new THREE.Mesh(new THREE.ConeGeometry(12, 5.0, 4), matRedAccent);
      cupolaRoof.position.set(cx, yGround + 33.5, cz);
      cupolaRoof.rotation.y = Math.PI * 0.25;
      lmGroup.add(cupola, cupolaRoof);
    } else if (lm.id === "uscg_race_point") {
      const yEave = yGround + 14;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yEave), matCreamClap));
      lmGroup.add(new THREE.Mesh(buildFootprintPitchedRoofGeo(fp, yEave, yGround + h, "gable"), matRedAccent));
    } else if (lm.id === "pvc_airport") {
      // Cape Cod timber-shingled PVC airport terminal + concourse glass + small beacon cupola
      const yEave = yGround + 13;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yEave), matCedar));
      lmGroup.add(new THREE.Mesh(buildFootprintPitchedRoofGeo(fp, yEave, yGround + h, "hip"), matSlate));

      const cupola = new THREE.Mesh(new THREE.BoxGeometry(18, 6, 18), matGlass);
      cupola.position.set(cx, yGround + 22, cz);
      const cupolaCap = new THREE.Mesh(new THREE.ConeGeometry(14, 4.5, 4), matCedar);
      cupolaCap.position.set(cx, yGround + 27, cz);
      cupolaCap.rotation.y = Math.PI * 0.25;
      lmGroup.add(cupola, cupolaCap);
    } else if (lm.id === "wastewater_plant") {
      // 64-vertex circular concrete clarifier tank + treatment basin + central bio-dome & radial bridge
      const yTank = yGround + 14;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yTank), matConcrete));
      const basin = new THREE.Mesh(
        new THREE.CylinderGeometry(29.5, 29.5, 1.0, 28),
        new THREE.MeshStandardMaterial({ color: 0x1e3a4c, roughness: 0.35 })
      );
      basin.position.set(cx, yTank + 0.15, cz);
      const bridge = new THREE.Mesh(new THREE.BoxGeometry(64, 2.5, 5), matSlate);
      bridge.position.set(cx, yTank + 1.8, cz);
      const dome = new THREE.Mesh(
        new THREE.CylinderGeometry(9, 12, 11, 16),
        matConcrete
      );
      dome.position.set(cx, yTank + 6.5, cz);
      lmGroup.add(basin, bridge, dome);
    } else if (lm.id === "fire_station") {
      // Provincetown Fire HQ red brick apparatus building + white cornice + hose tower
      const yBody = yGround + 21;
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, ySkirt, yBody), matBrick));
      lmGroup.add(new THREE.Mesh(buildFootprintExtrusionGeo(fp, yBody, yBody + 1.8), matWhiteClap));

      const hoseTower = new THREE.Mesh(new THREE.BoxGeometry(16, 12, 16), matBrick);
      hoseTower.position.set(cx + 12, yGround + 24, cz - 10);
      hoseTower.rotation.y = yaw;
      const towerCap = new THREE.Mesh(new THREE.BoxGeometry(17.5, 2.0, 17.5), matWhiteClap);
      towerCap.position.set(cx + 12, yGround + 30.5, cz - 10);
      towerCap.rotation.y = yaw;
      lmGroup.add(hoseTower, towerCap);
    }

    registerLandmarkGroup(lmGroup, lm);
    group.add(lmGroup);

    // Zoom-adaptive 3D callout labels
    const isMajorBeacon =
      lm.id === "pilgrim_monument" ||
      lm.id === "long_point_light" ||
      lm.id === "wood_end_light" ||
      lm.id === "race_point_light" ||
      lm.id === "pvc_airport";
    const isOutlying = lm.id === "uscg_race_point" || lm.id === "wastewater_plant";

    labels.addLabelWorld(
      lm.name,
      cx,
      lm.topNavd88Ft + (lm.id === "pilgrim_monument" ? 16 : 12),
      cz,
      "town-landmark",
      "landmarks",
      {
        minDistFt: isMajorBeacon ? 180 : 120,
        maxDistFt: isMajorBeacon ? undefined : isOutlying ? 22000 : 14000,
      }
    );
  }

  sceneCtx.setupCsmObject(group);
  sceneCtx.computeBvhForObject(group);

  function updateLandmarks(tSec: number, nightBoost: number): void {
    for (const b of animatedBeacons) {
      b.pivot.rotation.y = tSec * b.speedRad + b.phase;
      const pulse = 0.65 + 0.35 * Math.sin(tSec * 2.2 + b.phase);
      b.lensMat.emissiveIntensity = 0.7 + nightBoost * 2.8 * pulse;
      b.beamMat.opacity = 0.04 + nightBoost * 0.38 * pulse;
      b.haloMat.opacity = 0.06 + nightBoost * 0.36 * pulse;
      if (b.pointLight) {
        b.pointLight.intensity = nightBoost * b.maxLightIntensity * (0.75 + 0.25 * pulse);
      }
    }
  }

  return {
    group,
    landmarks,
    clickableObjects,
    getById: (id: string) => byId.get(id) ?? null,
    updateLandmarks,
  };
}
