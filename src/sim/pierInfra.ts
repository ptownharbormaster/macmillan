import * as THREE from "three";
import {
  NAVD88_IN_MLW,
  PIER_ROT_Y,
  convertElevation,
  formatElev,
  toNavd88,
  townXZToPierLocal,
} from "../core/coords";
import {
  detectAndConvertGeoJsonCoord,
  exportFeatureCollection4326,
  parseGeoJsonFeatures,
  resolveFeatureElevationNavd88,
  type GeoJsonCrsKind,
} from "../core/geojson";
import type { SceneContext } from "../core/scene";
import type {
  ClickableUserData,
  InfraAssetType,
  InfraMountKind,
  InfraSystemKind,
  InfraTelemetryMode,
  PierInfraAsset,
} from "../core/types";
import type { MacMillanPierBuild } from "../pier/buildMacMillanPier";
import { formatCoordBlock, type InspectorController } from "../ui/inspector";
import type { FloodSimulationEngine } from "./floodEngine";

export interface PierInfraController {
  group: THREE.Group;
  clickableObjects: THREE.Object3D[];
  getAssets: () => PierInfraAsset[];
  getAssetById: (id: string) => PierInfraAsset | undefined;
  getAssetObject: (id: string) => THREE.Object3D | undefined;
  getAssetWorldPosition: (id: string, out?: THREE.Vector3) => THREE.Vector3 | null;
  getDownstreamIds: (id: string) => string[];
  getUpstreamChain: (id: string) => PierInfraAsset[];
  setVisible: (visible: boolean) => void;
  setSystemFilter: (system: InfraSystemKind | "all") => void;
  importGeoJsonText: (
    text: string,
    fileName?: string
  ) => { count: number; crsDetected: string; kind: "points" | "lines" | "mixed" };
  exportGeoJson: (kind: "points" | "lines" | "all") => string;
  onAssetsChanged: (cb: () => void) => void;
}

interface ManagedInfraEntry {
  asset: PierInfraAsset;
  object: THREE.Group;
  meshes: THREE.Mesh[];
  isFloatMounted: boolean;
}

const VALID_SYSTEMS = new Set<InfraSystemKind>([
  "electrical",
  "water",
  "sewer",
  "ice",
  "mechanical",
]);

const VALID_ASSET_TYPES = new Set<InfraAssetType>([
  "switchgear",
  "panel",
  "substation",
  "pedestal",
  "ice_machine",
  "enclosure",
  "valve",
  "pump_vault",
  "crane",
  "water_main",
  "sewer_main",
  "elec_feeder",
]);

const VALID_MOUNTS = new Set<InfraMountKind>([
  "deck",
  "under_deck",
  "buried",
  "float",
  "building",
]);

const VALID_TELEMETRY_MODES = new Set<InfraTelemetryMode>([
  "auto",
  "manual",
  "hybrid",
]);

const SYSTEM_COLORS: Record<InfraSystemKind, { hex: string; num: number; label: string }> = {
  electrical: { hex: "#facc15", num: 0xfacc15, label: "Electrical" },
  water: { hex: "#38bdf8", num: 0x38bdf8, label: "Potable / Fire Water" },
  sewer: { hex: "#e879f9", num: 0xe879f9, label: "Vacuum / Force Sewer" },
  ice: { hex: "#67e8f9", num: 0x67e8f9, label: "Ice & Refrigeration" },
  mechanical: { hex: "#f59e0b", num: 0xf59e0b, label: "Mechanical / Hoist" },
};

const DEFAULT_POINT_DIMS: Record<
  InfraAssetType,
  { widthFt: number; lengthFt: number; heightFt: number }
> = {
  switchgear: { widthFt: 6, lengthFt: 4, heightFt: 6.5 },
  substation: { widthFt: 5, lengthFt: 5, heightFt: 5.5 },
  panel: { widthFt: 2.8, lengthFt: 1.6, heightFt: 4.5 },
  pedestal: { widthFt: 1.4, lengthFt: 1.4, heightFt: 3.8 },
  ice_machine: { widthFt: 14, lengthFt: 10, heightFt: 9 },
  enclosure: { widthFt: 20, lengthFt: 8, heightFt: 9 },
  valve: { widthFt: 2.4, lengthFt: 2.4, heightFt: 2.6 },
  pump_vault: { widthFt: 7.5, lengthFt: 7.5, heightFt: 5.5 },
  crane: { widthFt: 3, lengthFt: 14, heightFt: 14 },
  water_main: { widthFt: 2, lengthFt: 2, heightFt: 2 },
  sewer_main: { widthFt: 2, lengthFt: 2, heightFt: 2 },
  elec_feeder: { widthFt: 2, lengthFt: 2, heightFt: 2 },
};

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseOptionalFinite(val: unknown): number | null {
  if (val === undefined || val === null || typeof val === "boolean") return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function toNullableString(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s.length > 0 ? s : null;
}

function inferSystemFromAssetType(assetType: InfraAssetType): InfraSystemKind {
  switch (assetType) {
    case "switchgear":
    case "panel":
    case "substation":
    case "pedestal":
    case "elec_feeder":
      return "electrical";
    case "valve":
    case "water_main":
      return "water";
    case "pump_vault":
    case "sewer_main":
      return "sewer";
    case "ice_machine":
      return "ice";
    case "enclosure":
    case "crane":
      return "mechanical";
  }
}

function normalizeAssetType(
  raw: unknown,
  geometryKind: "point" | "line",
  rawSystem: string
): InfraAssetType {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (VALID_ASSET_TYPES.has(s as InfraAssetType)) {
    return s as InfraAssetType;
  }
  if (s === "power_pedestal" || s === "shore_power") return "pedestal";
  if (s === "ice_plant" || s === "refrigeration") return "ice_machine";
  if (s === "conex" || s === "container" || s === "shed") return "enclosure";
  if (s === "hoist" || s === "davit") return "crane";
  if (s === "pump" || s === "pump_station" || s === "lift_station") return "pump_vault";
  if (s === "water" || s === "potable_main" || s === "fire_main") return "water_main";
  if (s === "sewer" || s === "vacuum_main" || s === "force_main") return "sewer_main";
  if (s === "electric" || s === "electrical" || s === "feeder" || s === "conduit") {
    return geometryKind === "line" ? "elec_feeder" : "panel";
  }

  if (geometryKind === "line") {
    if (rawSystem.includes("sewer") || rawSystem.includes("waste")) return "sewer_main";
    if (rawSystem.includes("elec") || rawSystem.includes("power")) return "elec_feeder";
    return "water_main";
  }

  if (rawSystem.includes("elec") || rawSystem.includes("power")) return "panel";
  if (rawSystem.includes("water")) return "valve";
  if (rawSystem.includes("sewer") || rawSystem.includes("waste")) return "pump_vault";
  if (rawSystem.includes("ice")) return "ice_machine";
  return "enclosure";
}

function normalizeSystem(raw: unknown, assetType: InfraAssetType): InfraSystemKind {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (VALID_SYSTEMS.has(s as InfraSystemKind)) {
    return s as InfraSystemKind;
  }
  if (s === "elec" || s === "electric" || s === "power") return "electrical";
  if (s === "potable" || s === "potable_water" || s === "fire" || s === "fire_water") {
    return "water";
  }
  if (s === "wastewater" || s === "vacuum_sewer" || s === "sanitary") return "sewer";
  if (s === "refrigeration" || s === "ice_plant") return "ice";
  if (s === "mech" || s === "crane" || s === "structural") return "mechanical";
  return inferSystemFromAssetType(assetType);
}

function normalizeMount(
  raw: unknown,
  isFloatSurface: boolean,
  hasExplicitBury: boolean,
  geometryKind: "point" | "line",
  onPierSurface: boolean
): InfraMountKind {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (VALID_MOUNTS.has(s as InfraMountKind)) {
    return s as InfraMountKind;
  }
  if (s === "underdeck" || s === "subdeck") return "under_deck";
  if (s === "floating" || s === "pontoon") return "float";
  if (s === "underground" || s === "subsurface") return "buried";
  if (s === "roof" || s === "interior") return "building";
  if (isFloatSurface) return "float";
  if (hasExplicitBury) return "buried";
  if (geometryKind === "line") return onPierSurface ? "under_deck" : "buried";
  return "deck";
}

function normalizeTelemetryMode(raw: unknown, sensorId: string | null): InfraTelemetryMode {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (VALID_TELEMETRY_MODES.has(s as InfraTelemetryMode)) {
    return s as InfraTelemetryMode;
  }
  return sensorId ? "auto" : "manual";
}

function formatAssetTypeLabel(assetType: InfraAssetType): string {
  return assetType
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function formatMountLabel(mount: InfraMountKind): string {
  switch (mount) {
    case "deck":
      return "Pier / Upland Deck";
    case "under_deck":
      return "Under-Deck Hanger";
    case "buried":
      return "Buried Subsurface";
    case "float":
      return "Tidal Float-Mounted";
    case "building":
      return "Building / Structure";
  }
}

function computePolylineLengthAndMidpoint(
  pts: Array<[number, number, number]>
): { lengthFt: number; midpoint: [number, number, number] } {
  if (pts.length === 0) return { lengthFt: 0, midpoint: [0, 0, 0] };
  if (pts.length === 1) return { lengthFt: 0, midpoint: [...pts[0]] };

  const segLens: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = Math.hypot(
      pts[i + 1][0] - pts[i][0],
      pts[i + 1][1] - pts[i][1],
      pts[i + 1][2] - pts[i][2]
    );
    segLens.push(d);
    totalLen += d;
  }

  if (totalLen <= 1e-6) {
    return { lengthFt: 0, midpoint: [...pts[0]] };
  }

  const half = totalLen * 0.5;
  let accum = 0;
  for (let i = 0; i < segLens.length; i++) {
    const segLen = segLens[i];
    if (accum + segLen >= half && segLen > 1e-6) {
      const t = (half - accum) / segLen;
      return {
        lengthFt: totalLen,
        midpoint: [
          pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t,
          pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t,
          pts[i][2] + (pts[i + 1][2] - pts[i][2]) * t,
        ],
      };
    }
    accum += segLen;
  }

  const last = pts[pts.length - 1];
  return { lengthFt: totalLen, midpoint: [last[0], last[1], last[2]] };
}

function buildPipeBufferGeometry(
  rawPts: Array<[number, number, number]>,
  radiusFt: number,
  sides = 8
): THREE.BufferGeometry | null {
  const pts: Array<[number, number, number]> = [];
  for (const p of rawPts) {
    if (pts.length === 0) {
      pts.push(p);
    } else {
      const prev = pts[pts.length - 1];
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > 0.05) {
        pts.push(p);
      }
    }
  }
  if (pts.length < 2) return null;

  const ringPts: Array<Array<[number, number, number]>> = [];
  for (let i = 0; i < pts.length; i++) {
    const pPrev = pts[Math.max(0, i - 1)];
    const pNext = pts[Math.min(pts.length - 1, i + 1)];
    let tx = pNext[0] - pPrev[0];
    let ty = pNext[1] - pPrev[1];
    let tz = pNext[2] - pPrev[2];
    const tLen = Math.hypot(tx, ty, tz);
    if (tLen < 1e-4) {
      tx = 1;
      ty = 0;
      tz = 0;
    } else {
      tx /= tLen;
      ty /= tLen;
      tz /= tLen;
    }

    let upX = 0;
    let upY = 1;
    let upZ = 0;
    if (Math.abs(ty) > 0.92) {
      upX = 1;
      upY = 0;
      upZ = 0;
    }

    // B = normalize(T x Up)
    let bx = ty * upZ - tz * upY;
    let by = tz * upX - tx * upZ;
    let bz = tx * upY - ty * upX;
    const bLen = Math.max(1e-5, Math.hypot(bx, by, bz));
    bx /= bLen;
    by /= bLen;
    bz /= bLen;

    // N = B x T -> (N, B, T) is right-handed with N x B = T
    const nx = by * tz - bz * ty;
    const ny = bz * tx - bx * tz;
    const nz = bx * ty - by * tx;

    const ring: Array<[number, number, number]> = [];
    for (let s = 0; s < sides; s++) {
      const ang = (s / sides) * Math.PI * 2;
      const c = Math.cos(ang) * radiusFt;
      const sn = Math.sin(ang) * radiusFt;
      ring.push([
        pts[i][0] + nx * c + bx * sn,
        pts[i][1] + ny * c + by * sn,
        pts[i][2] + nz * c + bz * sn,
      ]);
    }
    ringPts.push(ring);
  }

  const pos: number[] = [];
  for (let i = 0; i < ringPts.length - 1; i++) {
    const r0 = ringPts[i];
    const r1 = ringPts[i + 1];
    for (let s = 0; s < sides; s++) {
      const sNext = (s + 1) % sides;
      const a = r0[s];
      const b = r0[sNext];
      const c = r1[sNext];
      const d = r1[s];
      pos.push(
        a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2],
        a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2]
      );
    }
  }

  // Start and end caps
  const cStart = pts[0];
  const rStart = ringPts[0];
  const cEnd = pts[pts.length - 1];
  const rEnd = ringPts[ringPts.length - 1];
  for (let s = 0; s < sides; s++) {
    const sNext = (s + 1) % sides;
    const s0 = rStart[s];
    const s1 = rStart[sNext];
    pos.push(
      cStart[0], cStart[1], cStart[2],
      s1[0], s1[1], s1[2],
      s0[0], s0[1], s0[2]
    );

    const e0 = rEnd[s];
    const e1 = rEnd[sNext];
    pos.push(
      cEnd[0], cEnd[1], cEnd[2],
      e0[0], e0[1], e0[2],
      e1[0], e1[1], e1[2]
    );
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

function createMesh(geo: THREE.BufferGeometry, mat: THREE.Material): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function buildPointAssetGroup(asset: PierInfraAsset): THREE.Group {
  const grp = new THREE.Group();
  const w = Math.max(0.8, asset.widthFt);
  const l = Math.max(0.8, asset.lengthFt);
  const h = Math.max(1.0, asset.heightFt);

  switch (asset.assetType) {
    case "switchgear":
    case "substation": {
      const isSub = asset.assetType === "substation";
      const bodyMat = new THREE.MeshStandardMaterial({
        color: isSub ? 0x475569 : 0x64748b,
        metalness: 0.55,
        roughness: 0.35,
      });
      const trimMat = new THREE.MeshStandardMaterial({
        color: 0x1e293b,
        metalness: 0.4,
        roughness: 0.5,
      });
      const stripeMat = new THREE.MeshStandardMaterial({
        color: isSub ? 0xf97316 : 0xfacc15,
        roughness: 0.4,
        metalness: 0.2,
      });
      const beaconMat = new THREE.MeshStandardMaterial({
        color: 0x22c55e,
        emissive: 0x16a34a,
        emissiveIntensity: 0.65,
        roughness: 0.25,
      });

      const body = createMesh(new THREE.BoxGeometry(w, h, l), bodyMat);
      body.position.set(0, h * 0.5, 0);
      grp.add(body);

      const stripeH = Math.min(0.45, h * 0.1);
      const stripe = createMesh(
        new THREE.BoxGeometry(w + 0.14, stripeH, l + 0.14),
        stripeMat
      );
      stripe.position.set(0, h * 0.84, 0);
      grp.add(stripe);

      const door = createMesh(
        new THREE.BoxGeometry(w * 0.78, h * 0.66, 0.14),
        trimMat
      );
      door.position.set(0, h * 0.44, l * 0.5 + 0.04);
      grp.add(door);

      const beaconR = Math.min(0.42, Math.max(0.22, Math.min(w, l) * 0.12));
      const beacon = createMesh(
        new THREE.CylinderGeometry(beaconR * 0.85, beaconR, 0.55, 10),
        beaconMat
      );
      beacon.position.set(0, h + 0.27, 0);
      grp.add(beacon);
      break;
    }

    case "panel": {
      const standH = h * 0.42;
      const boxH = h * 0.58;
      const standMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.5,
        roughness: 0.45,
      });
      const nemaMat = new THREE.MeshStandardMaterial({
        color: 0xcbd5e1,
        metalness: 0.35,
        roughness: 0.4,
      });
      const doorMat = new THREE.MeshStandardMaterial({
        color: 0x94a3b8,
        metalness: 0.3,
        roughness: 0.45,
      });

      const stand = createMesh(
        new THREE.BoxGeometry(Math.max(0.45, w * 0.34), standH, Math.max(0.45, l * 0.45)),
        standMat
      );
      stand.position.set(0, standH * 0.5, 0);
      grp.add(stand);

      const box = createMesh(new THREE.BoxGeometry(w, boxH, l), nemaMat);
      box.position.set(0, standH + boxH * 0.5, 0);
      grp.add(box);

      const door = createMesh(
        new THREE.BoxGeometry(w * 0.84, boxH * 0.82, 0.12),
        doorMat
      );
      door.position.set(0, standH + boxH * 0.5, l * 0.5 + 0.04);
      grp.add(door);
      break;
    }

    case "pedestal": {
      const baseH = Math.min(0.28, h * 0.08);
      const capH = Math.max(0.55, h * 0.24);
      const bodyH = Math.max(0.5, h - baseH - capH);

      const baseMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.45,
        roughness: 0.45,
      });
      const bodyMat = new THREE.MeshStandardMaterial({
        color: 0xf1f5f9,
        roughness: 0.45,
        metalness: 0.15,
      });
      const headMat = new THREE.MeshStandardMaterial({
        color: 0x0284c7,
        emissive: 0x0369a1,
        emissiveIntensity: 0.35,
        roughness: 0.3,
      });
      const amberMat = new THREE.MeshStandardMaterial({
        color: 0xf59e0b,
        emissive: 0xd97706,
        emissiveIntensity: 0.45,
        roughness: 0.25,
      });

      const base = createMesh(
        new THREE.BoxGeometry(w * 1.15, baseH, l * 1.15),
        baseMat
      );
      base.position.set(0, baseH * 0.5, 0);
      grp.add(base);

      const body = createMesh(
        new THREE.BoxGeometry(w * 0.78, bodyH, l * 0.78),
        bodyMat
      );
      body.position.set(0, baseH + bodyH * 0.5, 0);
      grp.add(body);

      const amberBand = createMesh(
        new THREE.BoxGeometry(w * 0.94, capH * 0.32, l * 0.94),
        amberMat
      );
      amberBand.position.set(0, baseH + bodyH + capH * 0.16, 0);
      grp.add(amberBand);

      const head = createMesh(
        new THREE.BoxGeometry(w * 0.92, capH * 0.68, l * 0.92),
        headMat
      );
      head.position.set(0, baseH + bodyH + capH * 0.66, 0);
      grp.add(head);
      break;
    }

    case "ice_machine": {
      const bodyH = h * 0.88;
      const roofH = h * 0.12;
      const bodyMat = new THREE.MeshStandardMaterial({
        color: 0xe2e8f0,
        roughness: 0.55,
        metalness: 0.15,
      });
      const roofMat = new THREE.MeshStandardMaterial({
        color: 0xf8fafc,
        roughness: 0.5,
        metalness: 0.1,
      });
      const grilleMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.5,
        roughness: 0.45,
      });
      const iceStripeMat = new THREE.MeshStandardMaterial({
        color: 0x38bdf8,
        emissive: 0x0284c7,
        emissiveIntensity: 0.22,
        roughness: 0.35,
      });

      const body = createMesh(new THREE.BoxGeometry(w, bodyH, l), bodyMat);
      body.position.set(0, bodyH * 0.5, 0);
      grp.add(body);

      const roof = createMesh(
        new THREE.BoxGeometry(w + 0.6, roofH, l + 0.6),
        roofMat
      );
      roof.position.set(0, bodyH + roofH * 0.5, 0);
      grp.add(roof);

      const stripe = createMesh(
        new THREE.BoxGeometry(w + 0.16, Math.min(0.5, h * 0.07), l + 0.16),
        iceStripeMat
      );
      stripe.position.set(0, bodyH * 0.88, 0);
      grp.add(stripe);

      const grille = createMesh(
        new THREE.BoxGeometry(w * 0.44, bodyH * 0.52, 0.32),
        grilleMat
      );
      grille.position.set(-w * 0.18, bodyH * 0.52, l * 0.5 + 0.14);
      grp.add(grille);

      const condenser = createMesh(
        new THREE.BoxGeometry(w * 0.36, Math.min(1.4, h * 0.18), l * 0.38),
        grilleMat
      );
      condenser.position.set(w * 0.2, h + Math.min(0.7, h * 0.09), 0);
      grp.add(condenser);
      break;
    }

    case "enclosure": {
      const mainMat = new THREE.MeshStandardMaterial({
        color: 0x64748b,
        metalness: 0.45,
        roughness: 0.55,
      });
      const ribMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.5,
        roughness: 0.5,
      });

      const body = createMesh(new THREE.BoxGeometry(w, h, l), mainMat);
      body.position.set(0, h * 0.5, 0);
      grp.add(body);

      const ribAlongX = w >= l;
      const span = ribAlongX ? w : l;
      const ribCount = Math.max(4, Math.min(14, Math.floor(span / 1.8)));
      for (let i = 0; i < ribCount; i++) {
        const t = ribCount === 1 ? 0 : (i / (ribCount - 1) - 0.5) * (span * 0.88);
        const ribGeo = ribAlongX
          ? new THREE.BoxGeometry(0.24, h * 0.9, l + 0.24)
          : new THREE.BoxGeometry(w + 0.24, h * 0.9, 0.24);
        const rib = createMesh(ribGeo, ribMat);
        rib.position.set(ribAlongX ? t : 0, h * 0.5, ribAlongX ? 0 : t);
        grp.add(rib);
      }
      break;
    }

    case "valve": {
      const sysColor = SYSTEM_COLORS[asset.system].num;
      const bodyMat = new THREE.MeshStandardMaterial({
        color: sysColor,
        metalness: 0.45,
        roughness: 0.35,
      });
      const wheelMat = new THREE.MeshStandardMaterial({
        color: asset.system === "electrical" ? 0xfacc15 : 0xef4444,
        metalness: 0.3,
        roughness: 0.4,
      });

      const inlineMount = asset.mount === "under_deck" || asset.mount === "buried";
      const yCenter = inlineMount ? 0 : h * 0.36;
      const bodyR = Math.max(0.42, Math.min(w, l) * 0.28);
      const bodyLen = Math.max(1.2, l * 0.72);

      const pipeBody = createMesh(
        new THREE.CylinderGeometry(bodyR, bodyR, bodyLen, 12),
        bodyMat
      );
      pipeBody.rotation.x = Math.PI / 2;
      pipeBody.position.set(0, yCenter, 0);
      grp.add(pipeBody);

      const stemH = Math.max(0.9, h * 0.55);
      const stem = createMesh(
        new THREE.CylinderGeometry(0.14, 0.16, stemH, 8),
        bodyMat
      );
      stem.position.set(0, yCenter + stemH * 0.5, 0);
      grp.add(stem);

      const wheelR = Math.max(0.55, Math.min(w, l) * 0.42);
      const wheel = createMesh(
        new THREE.TorusGeometry(wheelR, 0.12, 8, 16),
        wheelMat
      );
      wheel.rotation.x = Math.PI / 2;
      wheel.position.set(0, yCenter + stemH, 0);
      grp.add(wheel);

      const spoke = createMesh(
        new THREE.BoxGeometry(wheelR * 1.9, 0.12, 0.14),
        wheelMat
      );
      spoke.position.set(0, yCenter + stemH, 0);
      grp.add(spoke);
      break;
    }

    case "pump_vault": {
      const r = Math.max(0.85, w * 0.48);
      const vaultH = Math.max(1.5, h * 0.88);
      const collarColor = SYSTEM_COLORS[asset.system].num;

      const bodyMat = new THREE.MeshStandardMaterial({
        color: 0x475569,
        metalness: 0.4,
        roughness: 0.55,
      });
      const collarMat = new THREE.MeshStandardMaterial({
        color: collarColor,
        emissive: collarColor,
        emissiveIntensity: 0.18,
        metalness: 0.45,
        roughness: 0.35,
      });
      const hatchMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        metalness: 0.6,
        roughness: 0.35,
      });

      const vault = createMesh(
        new THREE.CylinderGeometry(r, r, vaultH, 16),
        bodyMat
      );
      vault.position.set(0, vaultH * 0.5, 0);
      grp.add(vault);

      const collar = createMesh(
        new THREE.CylinderGeometry(r * 1.1, r * 1.1, 0.4, 16),
        collarMat
      );
      collar.position.set(0, vaultH * 0.92, 0);
      grp.add(collar);

      const hatch = createMesh(
        new THREE.CylinderGeometry(r * 0.72, r * 0.76, 0.38, 14),
        hatchMat
      );
      hatch.position.set(0, vaultH + 0.16, 0);
      grp.add(hatch);

      const stub = createMesh(
        new THREE.CylinderGeometry(0.4, 0.4, r * 0.7, 10),
        collarMat
      );
      stub.rotation.x = Math.PI / 2;
      stub.position.set(0, vaultH * 0.55, r + r * 0.25);
      grp.add(stub);
      break;
    }

    case "crane": {
      const mastH = Math.max(6, h * 0.92);
      const boomLen = Math.max(8, l);
      const mastR = Math.max(0.55, Math.min(1.1, w * 0.26));
      const tiltRad = 0.22;

      const craneMat = new THREE.MeshStandardMaterial({
        color: 0xfacc15,
        roughness: 0.4,
        metalness: 0.35,
      });
      const darkMat = new THREE.MeshStandardMaterial({
        color: 0x334155,
        roughness: 0.5,
        metalness: 0.5,
      });
      const hookMat = new THREE.MeshStandardMaterial({
        color: 0xf97316,
        roughness: 0.4,
        metalness: 0.45,
      });

      const flange = createMesh(
        new THREE.CylinderGeometry(mastR * 1.45, mastR * 1.65, 0.55, 12),
        darkMat
      );
      flange.position.set(0, 0.275, 0);
      grp.add(flange);

      const mast = createMesh(
        new THREE.CylinderGeometry(mastR * 0.82, mastR, mastH, 12),
        craneMat
      );
      mast.position.set(0, mastH * 0.5, 0);
      grp.add(mast);

      const turret = createMesh(
        new THREE.BoxGeometry(mastR * 2.3, 1.5, mastR * 2.6),
        craneMat
      );
      turret.position.set(0, mastH + 0.4, 0);
      grp.add(turret);

      const counterweight = createMesh(
        new THREE.BoxGeometry(mastR * 2.1, 1.45, 2.2),
        darkMat
      );
      counterweight.position.set(0, mastH + 0.45, -1.7);
      grp.add(counterweight);

      const jibPivot = new THREE.Group();
      jibPivot.position.set(0, mastH + 0.8, 0);
      jibPivot.rotation.x = -tiltRad;
      grp.add(jibPivot);

      const jib = createMesh(
        new THREE.BoxGeometry(0.82, 0.88, boomLen),
        craneMat
      );
      jib.position.set(0, 0, boomLen * 0.5);
      jibPivot.add(jib);

      const tipY = mastH + 0.8 + boomLen * Math.sin(tiltRad);
      const tipZ = boomLen * Math.cos(tiltRad);
      const cableLen = Math.min(5.0, Math.max(2.5, mastH * 0.35));
      const cable = createMesh(
        new THREE.CylinderGeometry(0.08, 0.08, cableLen, 6),
        darkMat
      );
      cable.position.set(0, tipY - cableLen * 0.5, tipZ);
      grp.add(cable);

      const hook = createMesh(
        new THREE.BoxGeometry(0.75, 0.95, 0.75),
        hookMat
      );
      hook.position.set(0, tipY - cableLen - 0.35, tipZ);
      grp.add(hook);
      break;
    }

    default: {
      const fallbackMat = new THREE.MeshStandardMaterial({
        color: SYSTEM_COLORS[asset.system].num,
        roughness: 0.45,
        metalness: 0.35,
      });
      const box = createMesh(new THREE.BoxGeometry(w, h, l), fallbackMat);
      box.position.set(0, h * 0.5, 0);
      grp.add(box);
      break;
    }
  }

  return grp;
}

function getLineColorHex(asset: PierInfraAsset): number {
  if (asset.assetType === "water_main") return 0x38bdf8;
  if (asset.assetType === "sewer_main") return 0xe879f9;
  if (asset.assetType === "elec_feeder") return 0xfacc15;
  return SYSTEM_COLORS[asset.system].num;
}

function buildLineAssetGroup(
  asset: PierInfraAsset,
  isFloatMounted: boolean,
  anchorLocal: [number, number, number]
): THREE.Group {
  const grp = new THREE.Group();
  const radiusFt = Math.max(0.85, (asset.diameterIn / 12) * 0.6);

  let localPts: Array<[number, number, number]>;
  if (isFloatMounted) {
    localPts = asset.townPoints.map(([vx, vyNavd, vz]) => {
      const [vxp, vzp] = townXZToPierLocal(vx, vz);
      const vyMlw = Math.max(1.2, convertElevation(vyNavd, "MLW"));
      return [
        vxp - anchorLocal[0],
        vyMlw - anchorLocal[1],
        vzp - anchorLocal[2],
      ];
    });
  } else {
    localPts = asset.townPoints.map(([vx, vyNavd, vz]) => [
      vx - anchorLocal[0],
      vyNavd - anchorLocal[1],
      vz - anchorLocal[2],
    ]);
  }

  const geo = buildPipeBufferGeometry(localPts, radiusFt, 8);
  if (geo) {
    const col = getLineColorHex(asset);
    const mat = new THREE.MeshStandardMaterial({
      color: col,
      emissive: col,
      emissiveIntensity: 0.25,
      roughness: 0.35,
      metalness: 0.3,
    });
    const mesh = createMesh(geo, mat);
    grp.add(mesh);
  }
  return grp;
}

export async function createPierInfraController(params: {
  sceneCtx: SceneContext;
  pier: MacMillanPierBuild;
  floodEngine: FloodSimulationEngine;
  inspector: InspectorController;
}): Promise<PierInfraController> {
  const { sceneCtx, pier, floodEngine, inspector } = params;

  const group = new THREE.Group();
  group.name = "pier-infrastructure";
  sceneCtx.layers.registerLayer("pierInfra", group, true);
  sceneCtx.scene.add(group);

  let layerVisible = true;
  let activeSystemFilter: InfraSystemKind | "all" = "all";

  const entries: ManagedInfraEntry[] = [];
  const assetById = new Map<string, PierInfraAsset>();
  const entryById = new Map<string, ManagedInfraEntry>();
  const childrenByUpstream = new Map<string, string[]>();
  const clickableObjects: THREE.Object3D[] = [];
  const changeListeners = new Set<() => void>();

  function syncEntryVisibility(entry: ManagedInfraEntry): void {
    const matchesSystem =
      activeSystemFilter === "all" || entry.asset.system === activeSystemFilter;
    if (entry.isFloatMounted) {
      entry.object.visible = layerVisible && matchesSystem;
    } else {
      entry.object.visible = matchesSystem;
    }
  }

  function syncAllVisibility(): void {
    for (const entry of entries) {
      syncEntryVisibility(entry);
    }
  }

  // Intercept group.visible so both controller.setVisible() and sceneCtx.layers.setVisible("pierInfra", ...)
  // toggle float-mounted child groups seamlessly.
  Object.defineProperty(group, "visible", {
    configurable: true,
    enumerable: true,
    get() {
      return layerVisible;
    },
    set(v: boolean) {
      layerVisible = Boolean(v);
      syncAllVisibility();
    },
  });

  function rebuildIndices(): void {
    assetById.clear();
    entryById.clear();
    childrenByUpstream.clear();
    clickableObjects.length = 0;

    for (const entry of entries) {
      const id = entry.asset.assetId;
      assetById.set(id, entry.asset);
      entryById.set(id, entry);
      if (entry.asset.upstreamId) {
        const list = childrenByUpstream.get(entry.asset.upstreamId);
        if (list) {
          list.push(id);
        } else {
          childrenByUpstream.set(entry.asset.upstreamId, [id]);
        }
      }
      for (const m of entry.meshes) {
        clickableObjects.push(m);
      }
    }
  }

  function disposeEntry(entry: ManagedInfraEntry): void {
    entry.object.parent?.remove(entry.object);
    for (const m of entry.meshes) {
      m.geometry?.disposeBoundsTree?.();
      m.geometry?.dispose();
      if (Array.isArray(m.material)) {
        for (const mat of m.material) mat.dispose();
      } else {
        m.material?.dispose();
      }
    }
  }

  function clearByKind(kind: "points" | "lines" | "mixed"): void {
    for (let i = entries.length - 1; i >= 0; i--) {
      const gKind = entries[i].asset.geometryKind;
      const shouldRemove =
        kind === "mixed" ||
        (kind === "points" && gKind === "point") ||
        (kind === "lines" && gKind === "line");
      if (shouldRemove) {
        disposeEntry(entries[i]);
        entries.splice(i, 1);
      }
    }
  }

  function resolveVertexNavd88(
    x: number,
    z: number,
    zElevMeters: number | null,
    props: Record<string, unknown>,
    mount: InfraMountKind,
    buryDepthFt: number
  ): {
    elevNavd88Ft: number;
    surf: ReturnType<MacMillanPierBuild["samplePierSurface"]>;
  } {
    const surf = pier.samplePierSurface(x, z);
    const demNavd = floodEngine.sampleDemElevationNAVD88(x, z);

    let fallbackNavd: number;
    if (mount === "float") {
      fallbackNavd = toNavd88(surf.onPier || surf.isFloat ? surf.deckMlwFt : 1.7, "MLW");
    } else if (mount === "under_deck") {
      fallbackNavd = toNavd88(surf.onPier ? surf.underDeckMlwFt : 14.0, "MLW");
    } else if (mount === "buried") {
      fallbackNavd = demNavd - buryDepthFt;
    } else {
      fallbackNavd = surf.onPier ? toNavd88(surf.deckMlwFt, "MLW") : demNavd;
    }

    const elevNavd88Ft = resolveFeatureElevationNavd88(props, zElevMeters, fallbackNavd);
    return { elevNavd88Ft, surf };
  }

  function mountAssetObject(asset: PierInfraAsset): ManagedInfraEntry {
    const floatGrp =
      asset.mount === "float" && asset.floatGroupId
        ? pier.floatGroups[asset.floatGroupId]
        : undefined;
    const isFloatMounted = Boolean(floatGrp);

    let anchorLocal: [number, number, number];
    if (isFloatMounted) {
      const [xp, zp] = townXZToPierLocal(asset.centerTown[0], asset.centerTown[2]);
      const freeboardMlw = Math.max(1.2, asset.elevMlwFt);
      anchorLocal = [xp, freeboardMlw, zp];
    } else {
      anchorLocal = [
        asset.centerTown[0],
        asset.centerTown[1],
        asset.centerTown[2],
      ];
    }

    const assetObj =
      asset.geometryKind === "line"
        ? buildLineAssetGroup(asset, isFloatMounted, anchorLocal)
        : buildPointAssetGroup(asset);

    assetObj.name = `pier-infra-${asset.assetId}`;
    assetObj.position.set(anchorLocal[0], anchorLocal[1], anchorLocal[2]);
    if (asset.geometryKind === "line") {
      assetObj.rotation.y = 0;
    } else {
      assetObj.rotation.y = isFloatMounted
        ? asset.headingRad - PIER_ROT_Y
        : asset.headingRad;
    }

    const udRoot = assetObj.userData as ClickableUserData;
    udRoot.inspKey = "pierInfra";
    udRoot.customData = asset;

    const meshes: THREE.Mesh[] = [];
    assetObj.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh) return;
      const ud = mesh.userData as ClickableUserData;
      ud.inspKey = "pierInfra";
      ud.customData = asset;
      meshes.push(mesh);
    });

    sceneCtx.setupCsmObject(assetObj);
    sceneCtx.computeBvhForObject(assetObj);

    if (floatGrp) {
      floatGrp.add(assetObj);
    } else {
      group.add(assetObj);
    }

    const entry: ManagedInfraEntry = {
      asset,
      object: assetObj,
      meshes,
      isFloatMounted,
    };
    syncEntryVisibility(entry);
    return entry;
  }

  function parseGeoJsonToAssets(
    text: string,
    defaultSource: string,
    existingIds: Set<string>
  ): {
    assets: PierInfraAsset[];
    crsDetected: string;
    kind: "points" | "lines" | "mixed";
  } {
    const { features, forceCrs } = parseGeoJsonFeatures(text);
    const crsSet = new Set<GeoJsonCrsKind>();
    const assets: PierInfraAsset[] = [];
    let ptCount = 0;
    let lineCount = 0;

    function claimUniqueId(candidate: string): string {
      if (!existingIds.has(candidate)) {
        existingIds.add(candidate);
        return candidate;
      }
      let n = 2;
      while (existingIds.has(`${candidate}_${n}`)) n++;
      const unique = `${candidate}_${n}`;
      existingIds.add(unique);
      return unique;
    }

    function createPointAssetFromTown(
      xTown: number,
      zTown: number,
      zElevMeters: number | null,
      crs: GeoJsonCrsKind,
      props: Record<string, unknown>,
      fallbackId: string,
      overrideDims?: { widthFt?: number; lengthFt?: number }
    ): void {
      if (!Number.isFinite(xTown) || !Number.isFinite(zTown)) return;
      crsSet.add(crs);

      const rawSys = String(props.system ?? "").trim().toLowerCase();
      const assetType = normalizeAssetType(
        props.asset_type ?? props.assetType ?? props.type,
        "point",
        rawSys
      );
      const system = normalizeSystem(props.system, assetType);
      const surfPre = pier.samplePierSurface(xTown, zTown);
      const hasExplicitBury =
        parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt) !== null;
      const mount = normalizeMount(
        props.mount,
        surfPre.isFloat,
        hasExplicitBury,
        "point",
        surfPre.onPier
      );

      const defaults = DEFAULT_POINT_DIMS[assetType] ?? {
        widthFt: 4,
        lengthFt: 4,
        heightFt: 4,
      };
      const widthFt =
        parseOptionalFinite(props.width_ft ?? props.widthFt) ??
        overrideDims?.widthFt ??
        defaults.widthFt;
      const lengthFt =
        mount === "buried"
          ? parseOptionalFinite(props.length_ft ?? props.lengthFt) ??
            overrideDims?.lengthFt ??
            defaults.lengthFt
          : parseOptionalFinite(props.length_ft ?? props.lengthFt ?? props.depth_ft) ??
            overrideDims?.lengthFt ??
            defaults.lengthFt;
      const heightFt =
        parseOptionalFinite(props.height_ft ?? props.heightFt) ?? defaults.heightFt;
      const buryDepthFt =
        mount === "buried"
          ? parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt ?? props.depth_ft) ?? 4.0
          : parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt) ?? 0;
      const diameterIn =
        parseOptionalFinite(props.diameter_in ?? props.diameterIn ?? props.diameter) ?? 0;

      const { elevNavd88Ft, surf } = resolveVertexNavd88(
        xTown,
        zTown,
        zElevMeters,
        props,
        mount,
        buryDepthFt
      );
      const elevMlwFt = elevNavd88Ft + NAVD88_IN_MLW;

      const headingDeg = parseOptionalFinite(props.heading_deg ?? props.headingDeg);
      const headingRad =
        headingDeg !== null
          ? Math.PI - (headingDeg * Math.PI) / 180
          : surf.onPier || surf.isFloat
          ? surf.headingRad
          : PIER_ROT_Y;

      const floatGroupId =
        toNullableString(
          props.float_group_id ?? props.float_group ?? props.floatGroupId ?? props.floatGroup
        ) ?? (mount === "float" ? surf.floatGroupId : null);

      const rawId =
        toNullableString(props.asset_id ?? props.assetId ?? props.id) ?? fallbackId;
      const assetId = claimUniqueId(rawId);
      const name =
        toNullableString(props.name ?? props.label ?? props.title) ?? assetId;
      const sensorId = toNullableString(props.sensor_id ?? props.sensorId);

      const asset: PierInfraAsset = {
        assetId,
        name,
        system,
        assetType,
        mount,
        geometryKind: "point",
        townPoints: [[xTown, elevNavd88Ft, zTown]],
        centerTown: [xTown, elevNavd88Ft, zTown],
        elevNavd88Ft,
        elevMlwFt,
        widthFt,
        lengthFt,
        heightFt,
        buryDepthFt,
        diameterIn,
        headingDeg,
        headingRad,
        floatGroupId,
        upstreamId: toNullableString(props.upstream_id ?? props.upstreamId),
        telemetryMode: normalizeTelemetryMode(
          props.telemetry_mode ?? props.telemetryMode,
          sensorId
        ),
        sensorId,
        asBuiltRef: toNullableString(props.as_built_ref ?? props.asBuiltRef),
        notes: toNullableString(props.notes ?? props.note),
        source: toNullableString(props.source) ?? defaultSource,
        rawProperties: { ...props },
      };

      assets.push(asset);
      ptCount++;
    }

    function createPointAsset(
      coord: number[],
      props: Record<string, unknown>,
      fallbackId: string
    ): void {
      if (!Array.isArray(coord) || coord.length < 2) return;
      const conv = detectAndConvertGeoJsonCoord(coord, forceCrs);
      createPointAssetFromTown(
        conv.x,
        conv.z,
        conv.zElevMeters,
        conv.crs,
        props,
        fallbackId
      );
    }

    function createLineAsset(
      coordsList: number[][],
      props: Record<string, unknown>,
      fallbackId: string
    ): void {
      if (!Array.isArray(coordsList) || coordsList.length < 2) return;
      const convPts = coordsList
        .filter((c) => Array.isArray(c) && c.length >= 2)
        .map((c) => detectAndConvertGeoJsonCoord(c, forceCrs))
        .filter((c) => Number.isFinite(c.x) && Number.isFinite(c.z));
      if (convPts.length < 2) return;

      for (const c of convPts) crsSet.add(c.crs);

      const rawSys = String(props.system ?? "").trim().toLowerCase();
      const assetType = normalizeAssetType(
        props.asset_type ?? props.assetType ?? props.type,
        "line",
        rawSys
      );
      const system = normalizeSystem(props.system, assetType);
      const firstSurf = pier.samplePierSurface(convPts[0].x, convPts[0].z);
      const hasExplicitBury =
        parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt) !== null;
      const mount = normalizeMount(
        props.mount,
        firstSurf.isFloat,
        hasExplicitBury,
        "line",
        firstSurf.onPier
      );

      const buryDepthFt =
        mount === "buried"
          ? parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt ?? props.depth_ft) ?? 4.5
          : parseOptionalFinite(props.bury_depth_ft ?? props.buryDepthFt) ?? 0;

      const townPoints: Array<[number, number, number]> = convPts.map((c) => {
        const { elevNavd88Ft } = resolveVertexNavd88(
          c.x,
          c.z,
          c.zElevMeters,
          props,
          mount,
          buryDepthFt
        );
        return [c.x, elevNavd88Ft, c.z];
      });

      const { lengthFt: computedLenFt, midpoint } =
        computePolylineLengthAndMidpoint(townPoints);
      const midSurf = pier.samplePierSurface(midpoint[0], midpoint[2]);
      const elevNavd88Ft = midpoint[1];
      const elevMlwFt = elevNavd88Ft + NAVD88_IN_MLW;

      const lengthFt =
        (mount === "buried"
          ? parseOptionalFinite(props.length_ft ?? props.lengthFt)
          : parseOptionalFinite(props.length_ft ?? props.lengthFt ?? props.depth_ft)) ??
        computedLenFt;
      const widthFt = parseOptionalFinite(props.width_ft ?? props.widthFt) ?? 0;
      const heightFt = parseOptionalFinite(props.height_ft ?? props.heightFt) ?? 0;
      const diameterIn =
        parseOptionalFinite(props.diameter_in ?? props.diameterIn ?? props.diameter) ??
        (assetType === "elec_feeder" ? 4 : 6);

      const headingDeg = parseOptionalFinite(props.heading_deg ?? props.headingDeg);
      const headingRad =
        headingDeg !== null
          ? Math.PI - (headingDeg * Math.PI) / 180
          : midSurf.onPier || midSurf.isFloat
          ? midSurf.headingRad
          : PIER_ROT_Y;

      const floatGroupId =
        toNullableString(
          props.float_group_id ?? props.float_group ?? props.floatGroupId ?? props.floatGroup
        ) ?? (mount === "float" ? midSurf.floatGroupId : null);

      const rawId =
        toNullableString(props.asset_id ?? props.assetId ?? props.id) ?? fallbackId;
      const assetId = claimUniqueId(rawId);
      const name =
        toNullableString(props.name ?? props.label ?? props.title) ?? assetId;
      const sensorId = toNullableString(props.sensor_id ?? props.sensorId);

      const asset: PierInfraAsset = {
        assetId,
        name,
        system,
        assetType,
        mount,
        geometryKind: "line",
        townPoints,
        centerTown: midpoint,
        elevNavd88Ft,
        elevMlwFt,
        widthFt,
        lengthFt,
        heightFt,
        buryDepthFt,
        diameterIn,
        headingDeg,
        headingRad,
        floatGroupId,
        upstreamId: toNullableString(props.upstream_id ?? props.upstreamId),
        telemetryMode: normalizeTelemetryMode(
          props.telemetry_mode ?? props.telemetryMode,
          sensorId
        ),
        sensorId,
        asBuiltRef: toNullableString(props.as_built_ref ?? props.asBuiltRef),
        notes: toNullableString(props.notes ?? props.note),
        source: toNullableString(props.source) ?? defaultSource,
        rawProperties: { ...props },
      };

      assets.push(asset);
      lineCount++;
    }

    function createPolygonPointFallback(
      outerRing: number[][],
      props: Record<string, unknown>,
      fallbackId: string
    ): void {
      if (!Array.isArray(outerRing) || outerRing.length < 3) return;
      const firstPt = outerRing[0];
      const lastPt = outerRing[outerRing.length - 1];
      const ringLen =
        outerRing.length > 3 &&
        firstPt &&
        lastPt &&
        firstPt[0] === lastPt[0] &&
        firstPt[1] === lastPt[1]
          ? outerRing.length - 1
          : outerRing.length;

      let sumX = 0;
      let sumZ = 0;
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      let zSample: number | null = null;
      let crsSample: GeoJsonCrsKind = "EPSG:4326";
      let valid = 0;

      for (let i = 0; i < ringLen; i++) {
        const c = outerRing[i];
        if (!Array.isArray(c) || c.length < 2) continue;
        const conv = detectAndConvertGeoJsonCoord(c, forceCrs);
        if (!Number.isFinite(conv.x) || !Number.isFinite(conv.z)) continue;
        sumX += conv.x;
        sumZ += conv.z;
        minX = Math.min(minX, conv.x);
        maxX = Math.max(maxX, conv.x);
        minZ = Math.min(minZ, conv.z);
        maxZ = Math.max(maxZ, conv.z);
        if (zSample === null && conv.zElevMeters !== null) {
          zSample = conv.zElevMeters;
        }
        crsSample = conv.crs;
        valid++;
      }
      if (valid < 3) return;

      createPointAssetFromTown(
        sumX / valid,
        sumZ / valid,
        zSample,
        crsSample,
        props,
        fallbackId,
        {
          widthFt: Math.max(2, maxX - minX),
          lengthFt: Math.max(2, maxZ - minZ),
        }
      );
    }

    features.forEach((f, idx) => {
      if (!f.geometry || !f.geometry.type) return;
      const props = { ...(f.properties ?? {}) };
      if (props.asset_id === undefined && props.id === undefined && f.id !== undefined) {
        props.id = f.id;
      }
      const gType = f.geometry.type;
      const coords = f.geometry.coordinates;

      if (gType === "Point" && Array.isArray(coords)) {
        createPointAsset(coords as number[], props, `pier_pt_${idx + 1}`);
      } else if (gType === "MultiPoint" && Array.isArray(coords)) {
        const list = coords as number[][];
        list.forEach((pt, sub) => {
          const subProps =
            list.length > 1 && props.asset_id
              ? { ...props, asset_id: `${String(props.asset_id)}_${sub + 1}` }
              : props;
          createPointAsset(pt, subProps, `pier_pt_${idx + 1}_${sub + 1}`);
        });
      } else if (gType === "LineString" && Array.isArray(coords)) {
        createLineAsset(coords as number[][], props, `pier_line_${idx + 1}`);
      } else if (gType === "MultiLineString" && Array.isArray(coords)) {
        const list = coords as number[][][];
        list.forEach((ls, sub) => {
          const subProps =
            list.length > 1 && props.asset_id
              ? { ...props, asset_id: `${String(props.asset_id)}_${sub + 1}` }
              : props;
          createLineAsset(ls, subProps, `pier_line_${idx + 1}_${sub + 1}`);
        });
      } else if (gType === "Polygon" && Array.isArray(coords) && Array.isArray(coords[0])) {
        createPolygonPointFallback(coords[0] as number[][], props, `pier_poly_${idx + 1}`);
      } else if (gType === "MultiPolygon" && Array.isArray(coords)) {
        (coords as number[][][][]).forEach((poly, sub) => {
          if (poly[0]) {
            createPolygonPointFallback(poly[0], props, `pier_poly_${idx + 1}_${sub + 1}`);
          }
        });
      }
    });

    const kind: "points" | "lines" | "mixed" =
      ptCount > 0 && lineCount > 0
        ? "mixed"
        : lineCount > 0
        ? "lines"
        : "points";
    const crsDetected =
      crsSet.size === 0
        ? forceCrs === "2249"
          ? "EPSG:2249"
          : "EPSG:4326"
        : crsSet.size === 1
        ? Array.from(crsSet)[0]
        : Array.from(crsSet).join("+");

    return { assets, crsDetected, kind };
  }

  function applyParsedAssets(
    parsedAssets: PierInfraAsset[],
    replaceKind: "points" | "lines" | "mixed"
  ): void {
    clearByKind(replaceKind);
    for (const asset of parsedAssets) {
      entries.push(mountAssetObject(asset));
    }
    rebuildIndices();
  }

  function importGeoJsonText(
    text: string,
    fileName = "pier_infra.geojson"
  ): { count: number; crsDetected: string; kind: "points" | "lines" | "mixed" } {
    // Parse with an initially empty ID set so re-imported files keep their exact asset_ids,
    // except colliding with surviving opposite-kind IDs if any.
    const { features } = parseGeoJsonFeatures(text);
    let hasPt = false;
    let hasLine = false;
    for (const f of features) {
      const t = f.geometry?.type;
      if (t === "Point" || t === "MultiPoint" || t === "Polygon" || t === "MultiPolygon") {
        hasPt = true;
      } else if (t === "LineString" || t === "MultiLineString") {
        hasLine = true;
      }
    }
    const replaceKind: "points" | "lines" | "mixed" =
      hasPt && hasLine ? "mixed" : hasLine ? "lines" : "points";

    const survivingIds = new Set<string>();
    for (const entry of entries) {
      const gKind = entry.asset.geometryKind;
      const willKeep =
        replaceKind !== "mixed" &&
        ((replaceKind === "points" && gKind === "line") ||
          (replaceKind === "lines" && gKind === "point"));
      if (willKeep) survivingIds.add(entry.asset.assetId);
    }

    const parsed = parseGeoJsonToAssets(
      text,
      `Imported GeoJSON (${fileName})`,
      survivingIds
    );
    if (parsed.assets.length === 0) {
      return { count: 0, crsDetected: parsed.crsDetected, kind: parsed.kind };
    }

    applyParsedAssets(parsed.assets, parsed.kind);
    for (const cb of changeListeners) cb();
    return {
      count: parsed.assets.length,
      crsDetected: parsed.crsDetected,
      kind: parsed.kind,
    };
  }

  function exportGeoJson(kind: "points" | "lines" | "all"): string {
    const selected = entries
      .map((e) => e.asset)
      .filter((a) => {
        if (kind === "all") return true;
        if (kind === "points") return a.geometryKind === "point";
        return a.geometryKind === "line";
      });

    return exportFeatureCollection4326(
      selected.map((asset) => {
        const props: Record<string, unknown> = {
          ...asset.rawProperties,
          asset_id: asset.assetId,
          name: asset.name,
          system: asset.system,
          asset_type: asset.assetType,
          mount: asset.mount,
        };
        if (asset.upstreamId !== null && props.upstream_id === undefined) {
          props.upstream_id = asset.upstreamId;
        }
        return {
          geometryType: asset.geometryKind === "point" ? "Point" : "LineString",
          townPoints: asset.townPoints.map(([x, _y, z]) => [x, z] as [number, number]),
          townElevNavd88:
            asset.geometryKind === "point"
              ? asset.elevNavd88Ft
              : asset.townPoints.map(([_x, y, _z]) => y),
          includeZ: true,
          properties: props,
        };
      })
    );
  }

  function getAssets(): PierInfraAsset[] {
    return entries.map((e) => e.asset);
  }

  function getAssetById(id: string): PierInfraAsset | undefined {
    return assetById.get(id);
  }

  function getAssetObject(id: string): THREE.Object3D | undefined {
    return entryById.get(id)?.object;
  }

  function getAssetWorldPosition(id: string, out?: THREE.Vector3): THREE.Vector3 | null {
    const entry = entryById.get(id);
    if (!entry) return null;
    entry.object.updateWorldMatrix(true, false);
    const target = out ?? new THREE.Vector3();
    return entry.object.getWorldPosition(target);
  }

  function getDownstreamIds(id: string): string[] {
    const result: string[] = [];
    const visited = new Set<string>([id]);
    const queue: string[] = [id];
    let head = 0;

    while (head < queue.length) {
      const cur = queue[head++];
      const children = childrenByUpstream.get(cur);
      if (!children) continue;
      for (const childId of children) {
        if (visited.has(childId)) continue;
        visited.add(childId);
        result.push(childId);
        queue.push(childId);
      }
    }
    return result;
  }

  function getUpstreamChain(id: string): PierInfraAsset[] {
    const chain: PierInfraAsset[] = [];
    const visited = new Set<string>([id]);
    let cur = assetById.get(id);

    while (cur?.upstreamId) {
      const parentId = cur.upstreamId;
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const parent = assetById.get(parentId);
      if (!parent) break;
      chain.push(parent);
      cur = parent;
    }
    return chain;
  }

  function setVisible(visible: boolean): void {
    sceneCtx.layers.setVisible("pierInfra", visible);
    const layerChk = document.querySelector<HTMLInputElement>(
      '#layer-list input[data-layer="pierInfra"]'
    );
    if (layerChk) layerChk.checked = visible;
  }

  function setSystemFilter(system: InfraSystemKind | "all"): void {
    activeSystemFilter = system;
    syncAllVisibility();
  }

  function onAssetsChanged(cb: () => void): void {
    changeListeners.add(cb);
  }

  // Register default Inspector handler (Phase 4C infraAlerts.ts may enhance/override)
  inspector.registerHandler("pierInfra", (payload, ctx) => {
    const asset = payload.customData as PierInfraAsset | undefined;
    if (!asset) return null;

    const sysMeta = SYSTEM_COLORS[asset.system];
    const typeLabel = formatAssetTypeLabel(asset.assetType);
    const mountLabel = formatMountLabel(asset.mount);

    const activeElev = formatElev(asset.elevNavd88Ft, ctx.datum, 2);
    const mlwElev = convertElevation(asset.elevNavd88Ft, "MLW");
    const waterMlw = ctx.waterLevelNAVD88 + NAVD88_IN_MLW;
    const freeboardFt = asset.elevMlwFt - waterMlw;

    const upstreamAsset = asset.upstreamId ? assetById.get(asset.upstreamId) : undefined;
    const upstreamChain = getUpstreamChain(asset.assetId);
    const downstreamIds = getDownstreamIds(asset.assetId);

    const upstreamHtml = asset.upstreamId
      ? upstreamAsset
        ? `<strong>${escapeHtml(upstreamAsset.name)}</strong> <span style="color:var(--muted)">(${escapeHtml(asset.upstreamId)})</span>` +
          (upstreamChain.length > 1
            ? `<br><span style="color:var(--muted)">Path: ${upstreamChain
                .map((u) => escapeHtml(u.assetId))
                .join(" → ")}</span>`
            : "")
        : `<span style="color:var(--muted)">${escapeHtml(asset.upstreamId)} (Unlinked)</span>`
      : `<span style="color:var(--muted)">Root Source (No Upstream)</span>`;

    const dimsHtml =
      asset.geometryKind === "line"
        ? `${Math.round(asset.lengthFt).toLocaleString()} ft length · ${asset.diameterIn}" diameter`
        : `${asset.widthFt.toFixed(1)}' W × ${asset.lengthFt.toFixed(1)}' L × ${asset.heightFt.toFixed(1)}' H`;

    const telemetryHtml =
      `${escapeHtml(asset.telemetryMode.toUpperCase())}` +
      (asset.sensorId ? ` · Sensor <code>${escapeHtml(asset.sensorId)}</code>` : "");

    const freeboardBadge =
      asset.mount === "float"
        ? `Float (+${Math.max(1.2, asset.elevMlwFt).toFixed(1)}' above WL)`
        : freeboardFt >= 0
        ? `+${freeboardFt.toFixed(1)}' above tide`
        : `${freeboardFt.toFixed(1)}' below tide`;

    return {
      title: asset.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">System &amp; Asset Type</div><div><span class="rating-pill" style="background:${sysMeta.hex};color:#07111e">${escapeHtml(sysMeta.label)}</span> &nbsp;<strong>${escapeHtml(typeLabel)}</strong> <span style="color:var(--muted)">(${escapeHtml(asset.assetId)})</span></div></div>
        <div class="insp-row"><div class="insp-lbl">Mount &amp; Geometry</div><div><strong>${escapeHtml(mountLabel)}</strong>${asset.floatGroupId ? ` <span style="color:var(--muted)">(${escapeHtml(asset.floatGroupId)})</span>` : ""}<br>${dimsHtml}${asset.mount === "buried" ? ` · Bury ${asset.buryDepthFt.toFixed(1)} ft` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Elevation</div><div><strong>${activeElev}</strong> (${asset.elevNavd88Ft >= 0 ? "+" : ""}${asset.elevNavd88Ft.toFixed(2)}' NAVD88 / ${mlwElev >= 0 ? "+" : ""}${mlwElev.toFixed(2)}' MLW)<br><span style="color:var(--muted)">${freeboardBadge}</span></div></div>
        <div class="insp-row"><div class="insp-lbl">Upstream Link</div><div>${upstreamHtml}${downstreamIds.length > 0 ? `<br><span style="color:var(--muted)">Feeds ${downstreamIds.length} downstream asset${downstreamIds.length === 1 ? "" : "s"}</span>` : ""}</div></div>
        <div class="insp-row"><div class="insp-lbl">Telemetry Mode</div><div>${telemetryHtml}</div></div>
        <div class="insp-row"><div class="insp-lbl">As-Built Reference</div><div>${escapeHtml(asset.asBuiltRef || "N/A")}</div></div>
        ${asset.notes ? `<div class="insp-row"><div class="insp-lbl">Notes</div><div>${escapeHtml(asset.notes)}</div></div>` : ""}
        <div class="insp-row"><div class="insp-lbl">Source &amp; Coordinates</div><div>${escapeHtml(asset.source)}${formatCoordBlock(asset.centerTown[0], asset.centerTown[2])}</div></div>
      `,
    };
  });

  // Fetch initial GeoJSON layers in parallel
  const baseUrl = `${import.meta.env.BASE_URL}data/pier/`;
  const [pointsText, linesText] = await Promise.all([
    fetch(`${baseUrl}infra_points.geojson`)
      .then(async (res) => {
        if (!res.ok) {
          console.warn(`Failed to fetch infra_points.geojson (${res.status})`);
          return null;
        }
        return res.text();
      })
      .catch((err) => {
        console.warn("Error fetching infra_points.geojson:", err);
        return null;
      }),
    fetch(`${baseUrl}infra_lines.geojson`)
      .then(async (res) => {
        if (!res.ok) {
          console.warn(`Failed to fetch infra_lines.geojson (${res.status})`);
          return null;
        }
        return res.text();
      })
      .catch((err) => {
        console.warn("Error fetching infra_lines.geojson:", err);
        return null;
      }),
  ]);

  const initialIds = new Set<string>();
  const initialAssets: PierInfraAsset[] = [];

  if (pointsText) {
    try {
      const parsedPts = parseGeoJsonToAssets(
        pointsText,
        "MacMillan Pier Infrastructure GIS (Points)",
        initialIds
      );
      initialAssets.push(...parsedPts.assets);
    } catch (err) {
      console.warn("Failed to parse infra_points.geojson:", err);
    }
  }

  if (linesText) {
    try {
      const parsedLines = parseGeoJsonToAssets(
        linesText,
        "MacMillan Pier Infrastructure GIS (Lines)",
        initialIds
      );
      initialAssets.push(...parsedLines.assets);
    } catch (err) {
      console.warn("Failed to parse infra_lines.geojson:", err);
    }
  }

  if (initialAssets.length > 0) {
    applyParsedAssets(initialAssets, "mixed");
  }

  return {
    group,
    clickableObjects,
    getAssets,
    getAssetById,
    getAssetObject,
    getAssetWorldPosition,
    getDownstreamIds,
    getUpstreamChain,
    setVisible,
    setSystemFilter,
    importGeoJsonText,
    exportGeoJson,
    onAssetsChanged,
  };
}
