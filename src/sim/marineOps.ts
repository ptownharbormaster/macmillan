import * as THREE from "three";
import {
  NAVD88_IN_MLW,
  azDegToTownXZ,
  convertElevation,
  pierLocalXZToTown,
  townToStatePlane,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type {
  ClickableUserData,
  Datum,
  EelgrassBed,
  EelgrassData,
  FairwayRecord,
  LiveVesselTelemetry,
  MarineManifest,
  MarineOpsState,
  MarineWindPresetId,
  MooringFieldRecord,
  MooringRecord,
  NavAidRecord,
  NavigationData,
  PierData,
  VesselFeedAdapter,
} from "../core/types";
import type { CoastalStructureRecord } from "../town/coastalStructures";
import type { TownTerrainController } from "../town/terrain";
import { SHARED_DEPTH_GLSL, type WaterSurfaceController } from "../town/waterShader";
import type { InspectorController } from "../ui/inspector";
import type { LabelManager } from "../ui/labels";

export interface MarineLocationSample {
  x: number;
  z: number;
  inBounds: boolean;
  seabedNavd88Ft: number;
  waterDepthFt: number;
  waveHsFt: number;
  shelterFactor: number;
  ukcFt: number | null;
  draftFt: number;
}

export interface MarineOpsController {
  manifest: MarineManifest;
  navigation: NavigationData;
  eelgrass: EelgrassData;
  state: MarineOpsState;
  groups: {
    waveExposure: THREE.Group;
    ukcOverlay: THREE.Group;
    moorings: THREE.Group;
    eelgrass: THREE.Group;
    navAids: THREE.Group;
    vesselTraffic: THREE.Group;
  };
  clickableObjects: THREE.Object3D[];
  setWaterLevel: (waterLevelNAVD88: number) => void;
  setEnvWind: (windDirDeg: number, windKt: number) => void;
  setWindPreset: (preset: MarineWindPresetId) => void;
  setWaveExposureVisible: (visible: boolean) => void;
  setUkcDraftFt: (draftFt: number) => void;
  setVesselFeedAdapter: (adapter: VesselFeedAdapter) => void;
  sampleLocation: (x: number, z: number) => MarineLocationSample;
  getDynamicVessels: () => LiveVesselTelemetry[];
  updateMarineOps: (tSec: number, nightBoost: number) => void;
}

export const MARINE_WIND_PRESETS: Record<
  Exclude<MarineWindPresetId, "live">,
  { label: string; dirDeg: number; kt: number }
> = {
  sw20: { label: "SW 20kt", dirDeg: 225, kt: 20 },
  se28: { label: "SE 28kt Gale", dirDeg: 135, kt: 28 },
  ne30: { label: "NE 30kt Nor'easter", dirDeg: 45, kt: 30 },
};

const M_TO_FT = 3.280839895;
const FT_TO_M = 0.3048;

const WAVE_HEATMAP_VERTEX = /* glsl */ `
uniform float uWaterLevel;
varying vec3 vWorldPos;

void main() {
  vec3 worldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  worldPos.y = uWaterLevel + 0.42;
  vWorldPos = worldPos;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const WAVE_HEATMAP_FRAGMENT = /* glsl */ `
${SHARED_DEPTH_GLSL}

uniform sampler2D uWaveTex;
uniform vec2 uGridMin;
uniform vec2 uGridSpan;
uniform float uWaterLevel;
uniform float uMaxScaleHs;
uniform vec3 uFogColor;
uniform float uFogDensity;

varying vec3 vWorldPos;

vec3 waveRampColor(float hsFt) {
  float t = clamp(hsFt / max(1.0, uMaxScaleHs), 0.0, 1.0);
  vec3 cCalm = vec3(0.06, 0.22, 0.56);   // Deep sheltered blue
  vec3 cLow = vec3(0.04, 0.68, 0.72);    // Cyan sheltered basin
  vec3 cMod = vec3(0.45, 0.85, 0.24);    // Chartreuse moderate chop
  vec3 cHigh = vec3(0.96, 0.58, 0.08);   // Amber exposed fetch
  vec3 cGale = vec3(0.92, 0.14, 0.14);   // Crimson heavy seas

  if (t < 0.22) return mix(cCalm, cLow, t / 0.22);
  if (t < 0.48) return mix(cLow, cMod, (t - 0.22) / 0.26);
  if (t < 0.75) return mix(cMod, cHigh, (t - 0.48) / 0.27);
  return mix(cHigh, cGale, (t - 0.75) / 0.25);
}

void main() {
  float seabed = sampleSeabedElev(vWorldPos.xz);
  float waterDepth = uWaterLevel - seabed;
  if (waterDepth <= 0.05) {
    discard;
  }

  vec2 uv = clamp((vWorldPos.xz - uGridMin) / uGridSpan, vec2(0.0), vec2(1.0));
  vec4 samp = texture2D(uWaveTex, uv);
  if (samp.b < 0.25) {
    discard;
  }
  float hsFt = clamp((samp.r / max(samp.b, 0.25)) * 10.0, 0.0, 10.0);
  vec3 col = waveRampColor(hsFt);

  float shoreAlpha = smoothstep(0.05, 0.25, waterDepth);
  float edgeDistX = min(vWorldPos.x - uGridMin.x, (uGridMin.x + uGridSpan.x) - vWorldPos.x);
  float edgeDistZ = min(vWorldPos.z - uGridMin.y, (uGridMin.y + uGridSpan.y) - vWorldPos.z);
  float edgeFade = smoothstep(0.0, 280.0, min(edgeDistX, edgeDistZ));
  float alpha = clamp(0.38 + smoothstep(0.3, 4.5, hsFt) * 0.36, 0.38, 0.74) * shoreAlpha * edgeFade;

  float viewDist = length(cameraPosition - vWorldPos);
  float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist);
  col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const UKC_OVERLAY_VERTEX = /* glsl */ `
uniform float uWaterLevel;
varying vec3 vWorldPos;

void main() {
  vec3 worldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  worldPos.y = uWaterLevel + 0.32;
  vWorldPos = worldPos;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const UKC_OVERLAY_FRAGMENT = /* glsl */ `
${SHARED_DEPTH_GLSL}

uniform sampler2D uUkcTex;
uniform vec2 uGridMin;
uniform vec2 uGridSpan;
uniform float uWaterLevel;
uniform float uDraftFt;
uniform vec3 uFogColor;
uniform float uFogDensity;

varying vec3 vWorldPos;

void main() {
  if (uDraftFt <= 0.0) {
    discard;
  }

  float seabed = sampleSeabedElev(vWorldPos.xz);
  float waterDepth = uWaterLevel - seabed;
  if (waterDepth <= 0.05) {
    discard;
  }

  vec2 uv = clamp((vWorldPos.xz - uGridMin) / uGridSpan, vec2(0.0), vec2(1.0));
  if (texture2D(uUkcTex, uv).r < 0.25) {
    discard;
  }

  float ukc = waterDepth - uDraftFt;
  vec3 cSafe = vec3(0.018, 0.500, 0.115);
  vec3 cWarn = vec3(0.880, 0.340, 0.008);
  vec3 cGrnd = vec3(0.840, 0.055, 0.055);

  float tWarn = smoothstep(-0.15, 0.15, ukc);
  float tSafe = smoothstep(1.85, 2.15, ukc);

  vec3 col = mix(cGrnd, cWarn, tWarn);
  col = mix(col, cSafe, tSafe);

  float alpha = mix(0.68, 0.58, tWarn);
  alpha = mix(alpha, 0.36, tSafe);

  float shoreAlpha = smoothstep(0.05, 0.25, waterDepth);
  float edgeDistX = min(vWorldPos.x - uGridMin.x, (uGridMin.x + uGridSpan.x) - vWorldPos.x);
  float edgeDistZ = min(vWorldPos.z - uGridMin.y, (uGridMin.y + uGridSpan.y) - vWorldPos.z);
  float edgeFade = smoothstep(0.0, 280.0, min(edgeDistX, edgeDistZ));
  alpha *= shoreAlpha * edgeFade;

  float viewDist = length(cameraPosition - vWorldPos);
  float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * viewDist * viewDist);
  col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const EELGRASS_VERTEX = /* glsl */ `
varying vec3 vWorldPos;

void main() {
  vec3 worldPos = (modelMatrix * vec4(position, 1.0)).xyz;
  vWorldPos = worldPos;
  gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
}
`;

const EELGRASS_FRAGMENT = /* glsl */ `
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
  if (Math.max(lab, lbc, lca) <= maxEdgeFt || depth >= 5) {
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

function evalLightCharacteristic(
  pattern: Array<[number, number]>,
  periodSec: number,
  tSec: number,
  phaseSec: number
): number {
  const t = (((tSec + phaseSec) % periodSec) + periodSec) % periodSec;
  let peak = 0;
  for (let i = 0; i < pattern.length; i++) {
    const [tOn, tOff] = pattern[i];
    const ramp = 0.08;
    if (t >= tOn - ramp && t <= tOff + ramp) {
      if (t < tOn) {
        peak = Math.max(peak, (t - (tOn - ramp)) / ramp);
      } else if (t > tOff) {
        peak = Math.max(peak, 1 - (t - tOff) / ramp);
      } else {
        peak = 1.0;
      }
    }
  }
  return Math.max(0, Math.min(1, peak));
}

function headingDegFromXZ(dx: number, dz: number): number {
  const deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
  return ((deg % 360) + 360) % 360;
}

function compassLabel(deg: number): string {
  const dirs = [
    "N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE",
    "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW",
  ];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

// ---------------------------------------------------------------------------
// Pluggable VesselFeedAdapter & Built-In SimulatedScheduleAdapter
// ---------------------------------------------------------------------------
interface PreparedFairway {
  fw: FairwayRecord;
  pts: Array<{ x: number; z: number; s: number }>;
  totalLenFt: number;
  cycleSec: number;
  transitSec: number;
  dwellStartSec: number;
  dwellEndSec: number;
  phaseOffsetSec: number;
  callsign: string;
}

export class SimulatedScheduleAdapter implements VesselFeedAdapter {
  public readonly sourceName = "SimulatedScheduleAdapter (Pluggable AIS Ready)";
  private readonly routes: PreparedFairway[];

  constructor(fairways: FairwayRecord[]) {
    const callsigns: Record<string, string> = {
      boston_ferry: "WDF-4821",
      whale_watch: "WCY-7310",
      trawler_north: "WDB-2904",
      trawler_south: "WDC-5518",
      harbor_launch: "PT-SHL1",
    };
    const phaseOffsets: Record<string, number> = {
      boston_ferry: 32.0,
      whale_watch: 18.0,
      trawler_north: 12.0,
      trawler_south: 48.0,
      harbor_launch: 6.0,
    };

    this.routes = fairways.map((fw) => {
      // Build smooth Catmull-Rom spline in XZ
      const ctrl = fw.waypoints.map(([x, z]) => new THREE.Vector3(x, 0, z));
      const curve = new THREE.CatmullRomCurve3(ctrl, false, "centripetal", 0.35);
      const samples = curve.getSpacedPoints(180);
      const pts: Array<{ x: number; z: number; s: number }> = [];
      let totalLenFt = 0;
      for (let i = 0; i < samples.length; i++) {
        if (i > 0) {
          totalLenFt += Math.hypot(
            samples[i].x - samples[i - 1].x,
            samples[i].z - samples[i - 1].z
          );
        }
        pts.push({ x: samples[i].x, z: samples[i].z, s: totalLenFt });
      }
      const avgSpeedFps = ((fw.cruiseKt + fw.harborKt) * 0.5) * 1.68781;
      // Compressed simulation clock (~3.5x real-time speed so harbor movement is visibly dynamic)
      const simScale = 3.5;
      const transitSec = Math.max(45, totalLenFt / Math.max(4, avgSpeedFps * simScale));
      const dwellStartSec = 6.0;
      const dwellEndSec = 6.0;
      const cycleSec = 2 * transitSec + dwellStartSec + dwellEndSec;
      return {
        fw,
        pts,
        totalLenFt,
        cycleSec,
        transitSec,
        dwellStartSec,
        dwellEndSec,
        phaseOffsetSec: phaseOffsets[fw.id] ?? 0,
        callsign: callsigns[fw.id] ?? "PT-AIS",
      };
    });
  }

  private sampleAlongRoute(
    r: PreparedFairway,
    uRaw: number
  ): { x: number; z: number; dx: number; dz: number } {
    const u = Math.max(0, Math.min(1, uRaw));
    const targetS = u * r.totalLenFt;
    const pts = r.pts;
    let lo = 0;
    let hi = pts.length - 1;
    while (lo < hi - 1) {
      const mid = (lo + hi) >> 1;
      if (pts[mid].s <= targetS) lo = mid;
      else hi = mid;
    }
    const p0 = pts[lo];
    const p1 = pts[hi];
    const segLen = Math.max(1e-4, p1.s - p0.s);
    const t = (targetS - p0.s) / segLen;
    return {
      x: p0.x + (p1.x - p0.x) * t,
      z: p0.z + (p1.z - p0.z) * t,
      dx: p1.x - p0.x,
      dz: p1.z - p0.z,
    };
  }

  public sampleVessels(tSec: number): LiveVesselTelemetry[] {
    const out: LiveVesselTelemetry[] = [];
    for (const r of this.routes) {
      const { fw, transitSec, dwellStartSec, dwellEndSec, cycleSec, phaseOffsetSec } = r;
      const tc = (((tSec + phaseOffsetSec) % cycleSec) + cycleSec) % cycleSec;

      let u = 0;
      let forward = true;
      let moving = true;
      let speedFactor = 0;

      if (tc < dwellStartSec) {
        u = 0;
        forward = true;
        moving = false;
      } else if (tc < dwellStartSec + transitSec) {
        const p = (tc - dwellStartSec) / transitSec;
        u = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        speedFactor = Math.sin(p * Math.PI);
        forward = true;
      } else if (tc < dwellStartSec + transitSec + dwellEndSec) {
        u = 1;
        forward = false;
        moving = false;
      } else {
        const p = (tc - dwellStartSec - transitSec - dwellEndSec) / transitSec;
        const eased = p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2;
        u = 1 - eased;
        speedFactor = Math.sin(p * Math.PI);
        forward = false;
      }

      const pos = this.sampleAlongRoute(r, u);
      const dirSign = forward ? 1 : -1;
      const hx = pos.dx * dirSign;
      const hz = pos.dz * dirSign;
      const headingDeg = headingDegFromXZ(hx, hz);

      const inInnerHarbor = Math.hypot(pos.x - 500, pos.z - 800) < 2200;
      const baseKt = inInnerHarbor ? fw.harborKt : fw.cruiseKt;
      const speedKt = moving ? Math.max(2.2, baseKt * (0.45 + 0.55 * speedFactor)) : 0.0;

      let status = "Underway";
      if (!moving) {
        status = u < 0.5 ? "At Berth / Waypoint" : "Loading / Turnaround";
      } else if (fw.id === "boston_ferry") {
        status = forward ? "Inbound to MacMillan Barge" : "Outbound for Boston";
      } else if (fw.id === "whale_watch") {
        status = forward ? "Outbound to Stellwagen Bank" : "Inbound to Float 5W";
      } else if (fw.id === "harbor_launch") {
        status = forward ? "Shuttle Run to Long Point" : "Shuttle Run to Flyer's / Pier";
      } else {
        status = forward ? "Inbound with Catch" : "Outbound to Fishing Grounds";
      }

      out.push({
        id: fw.vesselId,
        name: fw.vesselName,
        callsign: r.callsign,
        vesselType: fw.vesselType,
        role: fw.role,
        draftFt: fw.draftFt,
        lengthFt: fw.lengthFt,
        beamFt: fw.beamFt,
        speedKt: Math.round(speedKt * 10) / 10,
        headingDeg: Math.round(headingDeg),
        x: pos.x,
        z: pos.z,
        routeId: fw.id,
        routeName: fw.name,
        status,
      });
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Detailed 3D Vessel Builders
// ---------------------------------------------------------------------------
interface AnimatedVesselHandle {
  id: string;
  group: THREE.Group;
  wakeMesh: THREE.Mesh;
  wakeMat: THREE.MeshBasicMaterial;
  navLightMats: THREE.MeshStandardMaterial[];
  telemetry: LiveVesselTelemetry;
}

function buildDetailedVesselMesh(
  fw: FairwayRecord,
  registerClick: (obj: THREE.Object3D, key: string, data: unknown) => void,
  initialTelemetry: LiveVesselTelemetry
): AnimatedVesselHandle {
  const g = new THREE.Group();
  g.name = `dynamic-vessel-${fw.vesselId}`;

  const L = fw.lengthFt;
  const B = fw.beamFt;
  const navLightMats: THREE.MeshStandardMaterial[] = [];

  const addNavLights = (mastY: number, beamOffset: number, zPos: number) => {
    const portMat = new THREE.MeshStandardMaterial({
      color: 0xef4444,
      emissive: 0xef4444,
      emissiveIntensity: 0.8,
      roughness: 0.2,
    });
    const stbdMat = new THREE.MeshStandardMaterial({
      color: 0x22c55e,
      emissive: 0x22c55e,
      emissiveIntensity: 0.8,
      roughness: 0.2,
    });
    const mastMat = new THREE.MeshStandardMaterial({
      color: 0xfffbeb,
      emissive: 0xfef08a,
      emissiveIntensity: 0.8,
      roughness: 0.2,
    });
    const bulbGeo = new THREE.SphereGeometry(Math.max(0.45, L * 0.008), 8, 6);
    const port = new THREE.Mesh(bulbGeo, portMat);
    port.position.set(-beamOffset, mastY * 0.55, zPos);
    port.userData.noExport = true;
    const stbd = new THREE.Mesh(bulbGeo, stbdMat);
    stbd.position.set(beamOffset, mastY * 0.55, zPos);
    stbd.userData.noExport = true;
    const mastL = new THREE.Mesh(bulbGeo, mastMat);
    mastL.position.set(0, mastY, zPos);
    mastL.userData.noExport = true;
    g.add(port, stbd, mastL);
    navLightMats.push(portMat, stbdMat, mastMat);
  };

  if (fw.vesselType === "catamaran_ferry") {
    const matHull = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.45 });
    const matStripe = new THREE.MeshStandardMaterial({ color: 0x0284c7, roughness: 0.4 });
    const matNavy = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.35 });
    const matGlass = new THREE.MeshStandardMaterial({
      color: 0x0f172a,
      roughness: 0.15,
      metalness: 0.6,
    });
    // Twin demi-hulls (+Z forward in local space before heading rotation)
    for (const sx of [-B * 0.34, B * 0.34]) {
      const demi = new THREE.Mesh(new THREE.BoxGeometry(B * 0.26, 6.5, L * 0.88), matHull);
      demi.position.set(sx, 1.4, 0);
      demi.castShadow = true;
      const bow = new THREE.Mesh(
        new THREE.ConeGeometry(B * 0.16, L * 0.18, 4),
        matHull
      );
      bow.rotation.x = Math.PI / 2;
      bow.rotation.y = Math.PI / 4;
      bow.position.set(sx, 1.5, L * 0.51);
      g.add(demi, bow);
    }
    const bridgeDeck = new THREE.Mesh(new THREE.BoxGeometry(B * 0.96, 2.5, L * 0.84), matStripe);
    bridgeDeck.position.set(0, 4.8, -L * 0.02);
    const mainCabin = new THREE.Mesh(new THREE.BoxGeometry(B * 0.86, 8.2, L * 0.64), matHull);
    mainCabin.position.set(0, 10.0, -L * 0.03);
    mainCabin.castShadow = true;
    const winBand = new THREE.Mesh(new THREE.BoxGeometry(B * 0.88, 3.0, L * 0.56), matGlass);
    winBand.position.set(0, 10.5, -L * 0.02);
    const upperDeck = new THREE.Mesh(new THREE.BoxGeometry(B * 0.68, 6.2, L * 0.42), matHull);
    upperDeck.position.set(0, 17.0, L * 0.04);
    upperDeck.castShadow = true;
    const bridgeWin = new THREE.Mesh(new THREE.BoxGeometry(B * 0.7, 2.5, L * 0.16), matGlass);
    bridgeWin.position.set(0, 17.5, L * 0.18);
    const arch = new THREE.Mesh(new THREE.BoxGeometry(B * 0.52, 1.4, 2.5), matNavy);
    arch.position.set(0, 22.8, L * 0.02);
    g.add(bridgeDeck, mainCabin, winBand, upperDeck, bridgeWin, arch);
    addNavLights(24.5, B * 0.46, L * 0.16);
  } else if (fw.vesselType === "whale_watch") {
    const matHull = new THREE.MeshStandardMaterial({ color: 0xf8fafc, roughness: 0.5 });
    const matTeal = new THREE.MeshStandardMaterial({ color: 0x0f766e, roughness: 0.45 });
    const matGlass = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.2, metalness: 0.5 });
    const hull = new THREE.Mesh(new THREE.BoxGeometry(B, 7.0, L * 0.82), matHull);
    hull.position.set(0, 1.5, -L * 0.04);
    hull.castShadow = true;
    const stripe = new THREE.Mesh(new THREE.BoxGeometry(B * 1.01, 1.8, L * 0.82), matTeal);
    stripe.position.set(0, 4.5, -L * 0.04);
    const bow = new THREE.Mesh(new THREE.ConeGeometry(B * 0.52, L * 0.24, 4), matHull);
    bow.rotation.x = Math.PI / 2;
    bow.rotation.y = Math.PI / 4;
    bow.scale.set(1.0, 1.0, 0.72);
    bow.position.set(0, 2.2, L * 0.48);
    const cabin = new THREE.Mesh(new THREE.BoxGeometry(B * 0.78, 7.6, L * 0.52), matHull);
    cabin.position.set(0, 8.6, -L * 0.05);
    cabin.castShadow = true;
    const bridge = new THREE.Mesh(new THREE.BoxGeometry(B * 0.56, 6.0, L * 0.28), matHull);
    bridge.position.set(0, 15.0, L * 0.06);
    const bWin = new THREE.Mesh(new THREE.BoxGeometry(B * 0.58, 2.4, L * 0.14), matGlass);
    bWin.position.set(0, 15.6, L * 0.14);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.55, 11, 8), matTeal);
    mast.position.set(0, 21.5, L * 0.05);
    g.add(hull, stripe, bow, cabin, bridge, bWin, mast);
    addNavLights(27.0, B * 0.42, L * 0.12);
  } else if (fw.vesselType === "trawler") {
    const isCapeCod = fw.vesselId === "fv_cape_cod";
    const matHull = new THREE.MeshStandardMaterial({
      color: isCapeCod ? 0x1d4ed8 : 0x991b1b,
      roughness: 0.72,
    });
    const matCabin = new THREE.MeshStandardMaterial({ color: 0xf1f5f9, roughness: 0.65 });
    const matSteel = new THREE.MeshStandardMaterial({ color: 0x475569, roughness: 0.6, metalness: 0.35 });
    const hull = new THREE.Mesh(new THREE.BoxGeometry(B, 6.2, L * 0.8), matHull);
    hull.position.set(0, 1.2, -L * 0.04);
    hull.castShadow = true;
    const bow = new THREE.Mesh(new THREE.ConeGeometry(B * 0.52, L * 0.24, 4), matHull);
    bow.rotation.x = Math.PI / 2;
    bow.rotation.y = Math.PI / 4;
    bow.scale.set(1.0, 1.0, 0.78);
    bow.position.set(0, 1.8, L * 0.46);
    const house = new THREE.Mesh(new THREE.BoxGeometry(B * 0.66, 8.0, L * 0.28), matCabin);
    house.position.set(0, 7.6, L * 0.16);
    house.castShadow = true;
    const gantryL = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.45, 16, 6), matSteel);
    gantryL.position.set(-B * 0.34, 9.5, -L * 0.3);
    const gantryR = gantryL.clone();
    gantryR.position.x = B * 0.34;
    const gantryTop = new THREE.Mesh(new THREE.BoxGeometry(B * 0.78, 1.0, 1.2), matSteel);
    gantryTop.position.set(0, 17.5, -L * 0.3);
    const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.45, 18, 6), matSteel);
    mast.position.set(0, 15.0, L * 0.08);
    g.add(hull, bow, house, gantryL, gantryR, gantryTop, mast);
    addNavLights(24.0, B * 0.38, L * 0.16);
  } else {
    // Harbor Launch / Flyer's Shuttle
    const matHull = new THREE.MeshStandardMaterial({ color: 0x065f46, roughness: 0.55 });
    const matTrim = new THREE.MeshStandardMaterial({ color: 0xfef3c7, roughness: 0.6 });
    const hull = new THREE.Mesh(new THREE.BoxGeometry(B, 3.6, L * 0.8), matHull);
    hull.position.set(0, 0.8, -L * 0.03);
    hull.castShadow = true;
    const bow = new THREE.Mesh(new THREE.ConeGeometry(B * 0.52, L * 0.25, 4), matHull);
    bow.rotation.x = Math.PI / 2;
    bow.rotation.y = Math.PI / 4;
    bow.scale.set(1.0, 1.0, 0.72);
    bow.position.set(0, 1.0, L * 0.45);
    const canopy = new THREE.Mesh(new THREE.BoxGeometry(B * 0.82, 0.5, L * 0.48), matTrim);
    canopy.position.set(0, 7.0, 0);
    const house = new THREE.Mesh(new THREE.BoxGeometry(B * 0.76, 3.5, L * 0.22), matTrim);
    house.position.set(0, 4.2, L * 0.14);
    g.add(hull, bow, canopy, house);
    addNavLights(8.2, B * 0.44, L * 0.12);
  }

  // Subtle V-shaped trailing wake plane
  const wakeGeo = new THREE.PlaneGeometry(B * 1.8, L * 1.4);
  wakeGeo.rotateX(-Math.PI / 2);
  wakeGeo.translate(0, 0.18, -L * 0.95);
  const wakeMat = new THREE.MeshBasicMaterial({
    color: 0xe0f2fe,
    transparent: true,
    opacity: 0.26,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const wakeMesh = new THREE.Mesh(wakeGeo, wakeMat);
  wakeMesh.renderOrder = 2;
  wakeMesh.userData.noExport = true;
  g.add(wakeMesh);

  g.traverse((node) => {
    const m = node as THREE.Mesh;
    if (m.isMesh && !m.userData.noExport) {
      registerClick(m, "dynamicVessel", initialTelemetry);
    }
  });

  return {
    id: fw.vesselId,
    group: g,
    wakeMesh,
    wakeMat,
    navLightMats,
    telemetry: initialTelemetry,
  };
}

// ---------------------------------------------------------------------------
// Main Marine Operations Engine Factory
// ---------------------------------------------------------------------------
export async function createMarineOps(params: {
  sceneCtx: SceneContext;
  water: WaterSurfaceController;
  terrain?: TownTerrainController;
  pierData: PierData;
  coastalStructures: CoastalStructureRecord[];
  labels: LabelManager;
  inspector: InspectorController;
  initialWaterLevelNAVD88: number;
  initialWindDirDeg: number;
  initialWindKt: number;
}): Promise<MarineOpsController> {
  const {
    sceneCtx,
    water,
    terrain,
    pierData,
    coastalStructures,
    labels,
    inspector,
    initialWaterLevelNAVD88,
    initialWindDirDeg,
    initialWindKt,
  } = params;

  const baseUrl = `${import.meta.env.BASE_URL}data/marine/`;
  const [manifest, navigation, eelgrass] = await Promise.all([
    fetch(`${baseUrl}manifest.json`).then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch marine/manifest.json (${r.status})`);
      return r.json() as Promise<MarineManifest>;
    }),
    fetch(`${baseUrl}navigation.json`).then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch marine/navigation.json (${r.status})`);
      return r.json() as Promise<NavigationData>;
    }),
    fetch(`${baseUrl}eelgrass.json`).then((r) => {
      if (!r.ok) throw new Error(`Failed to fetch marine/eelgrass.json (${r.status})`);
      return r.json() as Promise<EelgrassData>;
    }),
  ]);

  const bathyBuf = await fetch(`${baseUrl}${manifest.harborBathy.file}`).then((r) => {
    if (!r.ok) throw new Error(`Failed to fetch ${manifest.harborBathy.file} (${r.status})`);
    return r.arrayBuffer();
  });

  const hb = manifest.harborBathy;
  const nx = hb.nx;
  const nz = hb.nz;
  const count = nx * nz;
  const dv = new DataView(bathyBuf);
  const bathyNavd88 = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    bathyNavd88[i] = dv.getInt16(i * 2, true) * hb.scaleFt + hb.offsetFt;
  }

  const { xMin, xMax, zMin, zMax } = hb.bounds;
  const dx = hb.dx;
  const dz = hb.dz;

  function sampleHarborBathyNAVD88(x: number, z: number): number | null {
    if (x < xMin || x > xMax || z < zMin || z > zMax) return null;
    const fx = Math.max(0, Math.min(nx - 1.0001, (x - xMin) / dx - 0.5));
    const fz = Math.max(0, Math.min(nz - 1.0001, (z - zMin) / dz - 0.5));
    const ix = Math.min(nx - 2, Math.floor(fx));
    const iz = Math.min(nz - 2, Math.floor(fz));
    const tx = fx - ix;
    const tz = fz - iz;
    const i00 = iz * nx + ix;
    return (
      (bathyNavd88[i00] * (1 - tx) + bathyNavd88[i00 + 1] * tx) * (1 - tz) +
      (bathyNavd88[i00 + nx] * (1 - tx) + bathyNavd88[i00 + nx + 1] * tx) * tz
    );
  }

  // -------------------------------------------------------------------------
  // Rasterize Breakwaters, Dikes & Floating Wave Attenuator onto 256x256 Barrier Grid
  // -------------------------------------------------------------------------
  const barrierCrestFt = new Float32Array(count).fill(-999.0);
  const floatingAttenuatorMask = new Uint8Array(count);
  const pierPileMask = new Uint8Array(count);

  const stampSegment = (
    x0: number,
    z0: number,
    x1: number,
    z1: number,
    halfWidthFt: number,
    cb: (idx: number) => void
  ) => {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const steps = Math.max(1, Math.ceil(len / (dx * 0.4)));
    const radCells = Math.max(0, Math.round(halfWidthFt / dx));
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const px = x0 + (x1 - x0) * t;
      const pz = z0 + (z1 - z0) * t;
      const cx = Math.floor((px - xMin) / dx);
      const cz = Math.floor((pz - zMin) / dz);
      for (let rz = -radCells; rz <= radCells; rz++) {
        const rr = cz + rz;
        if (rr < 0 || rr >= nz) continue;
        for (let rx = -radCells; rx <= radCells; rx++) {
          const cc = cx + rx;
          if (cc < 0 || cc >= nx) continue;
          cb(rr * nx + cc);
        }
      }
    }
  };

  for (const st of coastalStructures) {
    if (st.category === "breakwater" || st.category === "dike") {
      let pts = st.coordinatesTownXZ;
      if (st.id === "harbor_breakwater" && pts.length >= 6) {
        pts = [
          [0.5 * (pts[0][0] + pts[1][0]), 0.5 * (pts[0][1] + pts[1][1])],
          [0.5 * (pts[2][0] + pts[5][0]), 0.5 * (pts[2][1] + pts[5][1])],
          [0.5 * (pts[3][0] + pts[4][0]), 0.5 * (pts[3][1] + pts[4][1])],
        ];
      }
      const crest = st.elevationsNavd88Ft.median;
      for (let i = 0; i < pts.length - 1; i++) {
        stampSegment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], 45, (idx) => {
          barrierCrestFt[idx] = Math.max(barrierCrestFt[idx], crest);
        });
      }
    } else if (st.category === "wharf" || st.category === "pier") {
      const pts = st.coordinatesTownXZ;
      for (let i = 0; i < pts.length - 1; i++) {
        stampSegment(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], 36, (idx) => {
          pierPileMask[idx] = 1;
        });
      }
    }
  }

  // MacMillan Wave Attenuator (C -> D -> E) + Main Pier & T-Head
  const cp = pierData.controlPoints;
  const cT = pierLocalXZToTown(cp.C[0], cp.C[1]);
  const dT = pierLocalXZToTown(cp.D[0], cp.D[1]);
  const eT = pierLocalXZToTown(cp.E[0], cp.E[1]);
  stampSegment(cT[0], cT[1], dT[0], dT[1], 45, (idx) => {
    floatingAttenuatorMask[idx] = 1;
  });
  stampSegment(dT[0], dT[1], eT[0], eT[1], 45, (idx) => {
    floatingAttenuatorMask[idx] = 1;
  });
  const pierStem0 = pierLocalXZToTown(40, 0);
  const pierStem1 = pierLocalXZToTown(40, 1252);
  stampSegment(pierStem0[0], pierStem0[1], pierStem1[0], pierStem1[1], 45, (idx) => {
    pierPileMask[idx] = 1;
  });
  const tHead0 = pierLocalXZToTown(-15, 1252);
  const tHead1 = pierLocalXZToTown(365, 1252);
  stampSegment(tHead0[0], tHead0[1], tHead1[0], tHead1[1], 40, (idx) => {
    pierPileMask[idx] = 1;
  });
  const barge0 = pierLocalXZToTown(-41, 1210);
  const barge1 = pierLocalXZToTown(-41, 1297);
  stampSegment(barge0[0], barge0[1], barge1[0], barge1[1], 36, (idx) => {
    floatingAttenuatorMask[idx] = 1;
  });

  // -------------------------------------------------------------------------
  // State & Wave Exposure / UKC Buffers
  // -------------------------------------------------------------------------
  let currentWaterLevel = initialWaterLevelNAVD88;
  let envWindDirDeg = initialWindDirDeg;
  let envWindKt = initialWindKt;

  const state: MarineOpsState = {
    waveExposureVisible: false,
    windPreset: "live",
    activeWindDirDeg: initialWindDirDeg,
    activeWindKt: initialWindKt,
    ukcDraftFt: 0,
    maxHarborHsFt: 0,
    pierHsFt: 0,
    groundingCount: 0,
    marginalCount: 0,
  };

  const hsGridFt = new Float32Array(count);
  const shelterGrid01 = new Float32Array(count).fill(1.0);
  const fetchScratch = new Float32Array(count);
  const fetchAccum = new Float32Array(count);
  const cellTrans = new Float32Array(count);
  const cellDepthFt = new Float32Array(count);
  const marineConnectedMask = new Uint8Array(count);
  const marineGpuMask = new Uint8Array(count);
  const bfsQueue = new Int32Array(count);

  const waveTexBytes = new Uint8Array(count * 4);
  const waveTex = new THREE.DataTexture(
    waveTexBytes,
    nx,
    nz,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  waveTex.flipY = false;
  waveTex.wrapS = THREE.ClampToEdgeWrapping;
  waveTex.wrapT = THREE.ClampToEdgeWrapping;
  waveTex.minFilter = THREE.LinearFilter;
  waveTex.magFilter = THREE.LinearFilter;
  waveTex.generateMipmaps = false;

  const ukcTexBytes = new Uint8Array(count * 4);
  const ukcTex = new THREE.DataTexture(
    ukcTexBytes,
    nx,
    nz,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  ukcTex.flipY = false;
  ukcTex.wrapS = THREE.ClampToEdgeWrapping;
  ukcTex.wrapT = THREE.ClampToEdgeWrapping;
  ukcTex.minFilter = THREE.LinearFilter;
  ukcTex.magFilter = THREE.LinearFilter;
  ukcTex.generateMipmaps = false;

  const sharedSeabedUniforms = water.getSeabedUniforms();

  // -------------------------------------------------------------------------
  // Hydrological Ocean Connectivity Mask (excludes disconnected inland ponds)
  // -------------------------------------------------------------------------
  function recomputeMarineConnectedMask(W: number): void {
    marineConnectedMask.fill(0);
    let head = 0;
    let tail = 0;

    const trySeed = (r: number, c: number) => {
      const idx = r * nx + c;
      if (!marineConnectedMask[idx] && bathyNavd88[idx] <= -4.0 && bathyNavd88[idx] < W - 0.05) {
        marineConnectedMask[idx] = 1;
        bfsQueue[tail++] = idx;
      }
    };

    for (let c = 0; c < nx; c++) {
      trySeed(0, c);
      trySeed(nz - 1, c);
    }
    for (let r = 0; r < nz; r++) {
      trySeed(r, 0);
      trySeed(r, nx - 1);
    }

    while (head < tail) {
      const idx = bfsQueue[head++];
      const r = (idx / nx) | 0;
      const c = idx - r * nx;

      if (r > 0) {
        const nidx = idx - nx;
        if (!marineConnectedMask[nidx] && bathyNavd88[nidx] < W - 0.05) {
          marineConnectedMask[nidx] = 1;
          bfsQueue[tail++] = nidx;
        }
      }
      if (r + 1 < nz) {
        const nidx = idx + nx;
        if (!marineConnectedMask[nidx] && bathyNavd88[nidx] < W - 0.05) {
          marineConnectedMask[nidx] = 1;
          bfsQueue[tail++] = nidx;
        }
      }
      if (c > 0) {
        const nidx = idx - 1;
        if (!marineConnectedMask[nidx] && bathyNavd88[nidx] < W - 0.05) {
          marineConnectedMask[nidx] = 1;
          bfsQueue[tail++] = nidx;
        }
      }
      if (c + 1 < nx) {
        const nidx = idx + 1;
        if (!marineConnectedMask[nidx] && bathyNavd88[nidx] < W - 0.05) {
          marineConnectedMask[nidx] = 1;
          bfsQueue[tail++] = nidx;
        }
      }
    }

    marineGpuMask.set(marineConnectedMask);
    for (let r = 0; r < nz; r++) {
      for (let c = 0; c < nx; c++) {
        const idx = r * nx + c;
        if (marineConnectedMask[idx] || bathyNavd88[idx] < W - 0.05) {
          continue;
        }
        let adj = false;
        for (let dr = -1; dr <= 1 && !adj; dr++) {
          const nr = r + dr;
          if (nr < 0 || nr >= nz) continue;
          for (let dc = -1; dc <= 1; dc++) {
            const nc = c + dc;
            if (nc >= 0 && nc < nx && marineConnectedMask[nr * nx + nc]) {
              adj = true;
              break;
            }
          }
        }
        if (adj) {
          marineGpuMask[idx] = 1;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Directional Fetch Raycast Wave Exposure Computation (< 5 ms)
  // -------------------------------------------------------------------------
  function recomputeWaveExposure(): void {
    const W = currentWaterLevel;
    const windDir = state.activeWindDirDeg;
    const windKt = Math.max(2.0, state.activeWindKt);

    for (let i = 0; i < count; i++) {
      const d = W - bathyNavd88[i];
      cellDepthFt[i] = d;
      if (d <= 0.15 || !marineConnectedMask[i]) {
        cellTrans[i] = 0.0;
        continue;
      }
      let tr = 1.0;
      const crest = barrierCrestFt[i];
      if (crest > -900.0) {
        const fb = crest - W;
        if (fb >= 1.0) tr = 0.04;
        else if (fb > -2.5) tr = 0.04 + ((1.0 - fb) / 3.5) * 0.68;
        else tr = 0.78;
      }
      if (floatingAttenuatorMask[i]) {
        tr = Math.min(tr, 0.22);
      } else if (pierPileMask[i]) {
        tr = Math.min(tr, 0.65);
      }
      cellTrans[i] = tr;
    }

    fetchAccum.fill(0);
    const fanOffsets = [-24, -12, 0, 12, 24];
    const fanWeights = [0.12, 0.22, 0.32, 0.22, 0.12];

    for (let fIdx = 0; fIdx < fanOffsets.length; fIdx++) {
      const ang = windDir + fanOffsets[fIdx];
      const wFan = fanWeights[fIdx];
      // Upwind unit vector in Town XZ (+X East, -Z North)
      const [ux, uz] = azDegToTownXZ(ang);
      const sx = ux >= 0 ? 1 : -1;
      const sz = uz >= 0 ? 1 : -1;
      const absX = Math.abs(ux);
      const absZ = Math.abs(uz);

      const cStart = sx > 0 ? nx - 1 : 0;
      const cEnd = sx > 0 ? -1 : nx;
      const cStep = -sx;

      const rStart = sz > 0 ? nz - 1 : 0;
      const rEnd = sz > 0 ? -1 : nz;
      const rStep = -sz;

      const majorX = absX >= absZ;
      const tFrac = majorX ? absZ / Math.max(1e-6, absX) : absX / Math.max(1e-6, absZ);
      const stepDistFt = dx * Math.hypot(1, tFrac);

      const edgeOpenFetch = (r: number, c: number): number => {
        const idx = r * nx + c;
        if (cellDepthFt[idx] <= 0.15 || !marineConnectedMask[idx]) return 0.0;
        const x = xMin + (c + 0.5) * dx;
        const z = zMin + (r + 0.5) * dz;
        // South / East open Atlantic & outer Cape Cod Bay vs West Bay
        if (z > 4000 || x > 3500) return 65000.0;
        if (x < -4000 && z > 2000) return 42000.0;
        return 25000.0;
      };

      for (let r = rStart; r !== rEnd; r += rStep) {
        for (let c = cStart; c !== cEnd; c += cStep) {
          const i = r * nx + c;
          const tr = cellTrans[i];
          if (tr <= 0.001) {
            fetchScratch[i] = 0.0;
            continue;
          }

          let upFetch = 0.0;
          if (majorX) {
            const c1 = c + sx;
            const r2 = r + sz;
            const f1 =
              c1 >= 0 && c1 < nx ? fetchScratch[r * nx + c1] : edgeOpenFetch(r, c);
            const f2 =
              c1 >= 0 && c1 < nx && r2 >= 0 && r2 < nz
                ? fetchScratch[r2 * nx + c1]
                : edgeOpenFetch(r, c);
            upFetch = f1 * (1 - tFrac) + f2 * tFrac;
          } else {
            const r1 = r + sz;
            const c2 = c + sx;
            const f1 =
              r1 >= 0 && r1 < nz ? fetchScratch[r1 * nx + c] : edgeOpenFetch(r, c);
            const f2 =
              r1 >= 0 && r1 < nz && c2 >= 0 && c2 < nx
                ? fetchScratch[r1 * nx + c2]
                : edgeOpenFetch(r, c);
            upFetch = f1 * (1 - tFrac) + f2 * tFrac;
          }

          const localF = Math.min(85000.0, (upFetch + stepDistFt) * tr);
          fetchScratch[i] = localF;
          fetchAccum[i] += localF * wFan;
        }
      }
    }

    // USACE Shore Protection Manual (SMB) shallow-water fetch-limited Hs
    const U = Math.max(0.8, windKt * 0.514444);
    const U2 = U * U;
    const g = 9.81;

    const fHatOpen = (g * (65000.0 * FT_TO_M)) / U2;
    const hsOpenFt = Math.max(
      0.35,
      (U2 / g) * 0.283 * Math.tanh(0.0125 * Math.pow(fHatOpen, 0.42)) * M_TO_FT
    );

    let maxHs = 0;
    for (let i = 0; i < count; i++) {
      const dFt = cellDepthFt[i];
      if (dFt <= 0.15 || !marineConnectedMask[i]) {
        hsGridFt[i] = 0;
        shelterGrid01[i] = 0.05;
        continue;
      }

      const fM = Math.max(10.0, fetchAccum[i] * FT_TO_M);
      const dM = Math.max(0.15, dFt * FT_TO_M);
      const fHat = (g * fM) / U2;
      const dHat = (g * dM) / U2;
      const tanhD = Math.tanh(0.53 * Math.pow(dHat, 0.75));
      const hsM =
        (U2 / g) *
        0.283 *
        tanhD *
        Math.tanh((0.0125 * Math.pow(fHat, 0.42)) / Math.max(1e-4, tanhD));
      const hsFt = Math.min(dFt * 0.58, hsM * M_TO_FT);
      const shelter = Math.max(0.05, Math.min(1.0, hsFt / hsOpenFt));

      hsGridFt[i] = hsFt;
      shelterGrid01[i] = shelter;
      if (hsFt > maxHs) maxHs = hsFt;
    }

    for (let r = 0; r < nz; r++) {
      for (let c = 0; c < nx; c++) {
        const i = r * nx + c;
        const o = i * 4;
        if (marineConnectedMask[i] && cellDepthFt[i] > 0.15) {
          waveTexBytes[o] = Math.max(0, Math.min(255, Math.round((hsGridFt[i] / 10.0) * 255)));
          waveTexBytes[o + 1] = Math.max(12, Math.min(255, Math.round(shelterGrid01[i] * 255)));
          waveTexBytes[o + 2] = 255;
          waveTexBytes[o + 3] = 255;
        } else if (marineGpuMask[i]) {
          let sumHs = 0;
          let sumSh = 0;
          let nWet = 0;
          for (let dr = -1; dr <= 1; dr++) {
            const nr = r + dr;
            if (nr < 0 || nr >= nz) continue;
            for (let dc = -1; dc <= 1; dc++) {
              const nc = c + dc;
              if (nc < 0 || nc >= nx) continue;
              const nidx = nr * nx + nc;
              if (marineConnectedMask[nidx] && cellDepthFt[nidx] > 0.15) {
                sumHs += hsGridFt[nidx];
                sumSh += shelterGrid01[nidx];
                nWet++;
              }
            }
          }
          if (nWet > 0) {
            const avgHs = sumHs / nWet;
            const avgSh = sumSh / nWet;
            waveTexBytes[o] = Math.max(0, Math.min(255, Math.round((avgHs / 10.0) * 255)));
            waveTexBytes[o + 1] = Math.max(12, Math.min(255, Math.round(avgSh * 255)));
            waveTexBytes[o + 2] = 255;
            waveTexBytes[o + 3] = 255;
          } else {
            waveTexBytes[o] = 0;
            waveTexBytes[o + 1] = 13;
            waveTexBytes[o + 2] = 0;
            waveTexBytes[o + 3] = 255;
          }
        } else {
          waveTexBytes[o] = 0;
          waveTexBytes[o + 1] = 13;
          waveTexBytes[o + 2] = 0;
          waveTexBytes[o + 3] = 255;
        }
      }
    }

    waveTex.needsUpdate = true;
    waveHeatMat.uniforms.uMaxScaleHs.value = Math.max(2.2, Math.min(6.5, hsOpenFt));
    water.setWaveShelterGrid(shelterGrid01, hb.bounds, nx, nz);

    state.maxHarborHsFt = Math.round(maxHs * 100) / 100;
    const pierSamp = sampleHarborGrid(720, 640);
    state.pierHsFt = Math.round(pierSamp.hs * 100) / 100;
  }

  function sampleHarborGrid(x: number, z: number): { hs: number; shelter: number } {
    if (x < xMin || x > xMax || z < zMin || z > zMax) {
      return { hs: 0.5, shelter: 1.0 };
    }
    const fx = Math.max(0, Math.min(nx - 1.0001, (x - xMin) / dx - 0.5));
    const fz = Math.max(0, Math.min(nz - 1.0001, (z - zMin) / dz - 0.5));
    const ix = Math.min(nx - 2, Math.floor(fx));
    const iz = Math.min(nz - 2, Math.floor(fz));
    const tx = fx - ix;
    const tz = fz - iz;
    const i00 = iz * nx + ix;
    const hs =
      (hsGridFt[i00] * (1 - tx) + hsGridFt[i00 + 1] * tx) * (1 - tz) +
      (hsGridFt[i00 + nx] * (1 - tx) + hsGridFt[i00 + nx + 1] * tx) * tz;
    const shelter =
      (shelterGrid01[i00] * (1 - tx) + shelterGrid01[i00 + 1] * tx) * (1 - tz) +
      (shelterGrid01[i00 + nx] * (1 - tx) + shelterGrid01[i00 + nx + 1] * tx) * tz;
    return { hs, shelter };
  }

  // -------------------------------------------------------------------------
  // Harbor-Wide UKC / Vessel Draft Grounding Checker (< 2 ms)
  // -------------------------------------------------------------------------
  function recomputeUkcOverlay(): void {
    const draft = state.ukcDraftFt;
    const W = currentWaterLevel;
    ukcMat.uniforms.uDraftFt.value = draft;
    ukcOverlayGroup.visible = draft > 0;
    sceneCtx.layers.setVisible("ukcOverlay", draft > 0);
    if (draft <= 0) {
      state.groundingCount = 0;
      state.marginalCount = 0;
      return;
    }

    let grounds = 0;
    let marginals = 0;

    for (let i = 0; i < count; i++) {
      const o = i * 4;
      ukcTexBytes[o] = marineGpuMask[i] ? 255 : 0;
      ukcTexBytes[o + 1] = marineConnectedMask[i] ? 255 : 0;
      ukcTexBytes[o + 2] = 0;
      ukcTexBytes[o + 3] = 255;

      if (!marineConnectedMask[i]) {
        continue;
      }
      const depth = W - bathyNavd88[i];
      const ukc = depth - draft;
      if (ukc >= 2.0) {
        // Safe
      } else if (ukc > 0.0) {
        marginals++;
      } else {
        grounds++;
      }
    }

    state.groundingCount = grounds;
    state.marginalCount = marginals;
    ukcTex.needsUpdate = true;
  }

  // -------------------------------------------------------------------------
  // Scene Layer Groups
  // -------------------------------------------------------------------------
  const waveExposureGroup = new THREE.Group();
  const ukcOverlayGroup = new THREE.Group();
  const mooringsGroup = new THREE.Group();
  const eelgrassGroup = new THREE.Group();
  const navAidsGroup = new THREE.Group();
  const vesselTrafficGroup = new THREE.Group();

  sceneCtx.layers.registerLayer("waveExposure", waveExposureGroup, false);
  sceneCtx.layers.registerLayer("ukcOverlay", ukcOverlayGroup, false);
  sceneCtx.layers.registerLayer("moorings", mooringsGroup, true);
  sceneCtx.layers.registerLayer("eelgrass", eelgrassGroup, false);
  sceneCtx.layers.registerLayer("navAids", navAidsGroup, true);
  sceneCtx.layers.registerLayer("vesselTraffic", vesselTrafficGroup, true);

  sceneCtx.scene.add(
    waveExposureGroup,
    ukcOverlayGroup,
    mooringsGroup,
    eelgrassGroup,
    navAidsGroup,
    vesselTrafficGroup
  );

  const clickableObjects: THREE.Object3D[] = [];
  const registerClick = (obj: THREE.Object3D, inspKey: string, customData: unknown) => {
    const ud = obj.userData as ClickableUserData;
    ud.inspKey = inspKey;
    ud.customData = customData;
    clickableObjects.push(obj);
  };

  // 1. Wave Exposure Heatmap Mesh
  const planeW = xMax - xMin;
  const planeH = zMax - zMin;
  const planeCx = 0.5 * (xMin + xMax);
  const planeCz = 0.5 * (zMin + zMax);

  const wavePlaneGeo = new THREE.PlaneGeometry(planeW, planeH, 16, 16);
  wavePlaneGeo.rotateX(-Math.PI / 2);
  wavePlaneGeo.translate(planeCx, 0, planeCz);

  const waveHeatMat = new THREE.ShaderMaterial({
    uniforms: {
      ...sharedSeabedUniforms,
      uWaveTex: { value: waveTex },
      uGridMin: { value: new THREE.Vector2(xMin, zMin) },
      uGridSpan: { value: new THREE.Vector2(planeW, planeH) },
      uWaterLevel: { value: initialWaterLevelNAVD88 },
      uMaxScaleHs: { value: 4.0 },
    },
    vertexShader: WAVE_HEATMAP_VERTEX,
    fragmentShader: WAVE_HEATMAP_FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
  const waveHeatMesh = new THREE.Mesh(wavePlaneGeo, waveHeatMat);
  waveHeatMesh.name = "marine-wave-exposure-heatmap";
  waveHeatMesh.renderOrder = 3;
  waveHeatMesh.frustumCulled = false;
  (waveHeatMesh.userData as ClickableUserData).noExport = true;
  waveExposureGroup.add(waveHeatMesh);

  // 2. UKC Grounding Overlay Mesh (world-XZ LOD2/LOD1 seabed evaluation + marine mask)
  const ukcPlaneGeo = new THREE.PlaneGeometry(planeW, planeH, 16, 16);
  ukcPlaneGeo.rotateX(-Math.PI / 2);
  ukcPlaneGeo.translate(planeCx, 0, planeCz);
  const ukcMat = new THREE.ShaderMaterial({
    uniforms: {
      ...sharedSeabedUniforms,
      uUkcTex: { value: ukcTex },
      uGridMin: { value: new THREE.Vector2(xMin, zMin) },
      uGridSpan: { value: new THREE.Vector2(planeW, planeH) },
      uWaterLevel: { value: initialWaterLevelNAVD88 },
      uDraftFt: { value: 0 },
    },
    vertexShader: UKC_OVERLAY_VERTEX,
    fragmentShader: UKC_OVERLAY_FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    side: THREE.DoubleSide,
    toneMapped: true,
  });
  const ukcMesh = new THREE.Mesh(ukcPlaneGeo, ukcMat);
  ukcMesh.name = "marine-ukc-grounding-overlay";
  ukcMesh.renderOrder = 2;
  ukcMesh.frustumCulled = false;
  (ukcMesh.userData as ClickableUserData).noExport = true;
  ukcOverlayGroup.add(ukcMesh);

  // -------------------------------------------------------------------------
  // 3. Mooring Fields (Instanced Buoys, Spars & Swing Circles)
  // -------------------------------------------------------------------------
  const moorings = navigation.moorings;
  const fieldById = new Map<string, MooringFieldRecord>(
    navigation.mooringFields.map((f) => [f.id, f])
  );

  const buoyGeo = new THREE.SphereGeometry(2.6, 12, 10);
  const buoyMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.42,
    metalness: 0.08,
  });
  const buoyIM = new THREE.InstancedMesh(buoyGeo, buoyMat, moorings.length);
  buoyIM.name = "marine-mooring-buoys";
  buoyIM.castShadow = false;

  const bandGeo = new THREE.CylinderGeometry(2.72, 2.72, 1.1, 12);
  const bandMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.45 });
  const bandIM = new THREE.InstancedMesh(bandGeo, bandMat, moorings.length);
  bandIM.name = "marine-mooring-bands";

  const swingGeo = new THREE.RingGeometry(0.92, 1.0, 28);
  swingGeo.rotateX(-Math.PI / 2);
  const swingMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const swingIM = new THREE.InstancedMesh(swingGeo, swingMat, moorings.length);
  swingIM.name = "marine-mooring-swing-circles";
  swingIM.renderOrder = 2;

  const swingFillGeo = new THREE.CircleGeometry(0.92, 24);
  swingFillGeo.rotateX(-Math.PI / 2);
  const swingFillMat = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    transparent: true,
    opacity: 0.08,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const swingFillIM = new THREE.InstancedMesh(swingFillGeo, swingFillMat, moorings.length);
  swingFillIM.name = "marine-mooring-swing-discs";
  swingFillIM.renderOrder = 2;

  const tmpColor = new THREE.Color();
  const m4 = new THREE.Matrix4();
  const qIdentity = new THREE.Quaternion();
  const posV = new THREE.Vector3();
  const sclV = new THREE.Vector3();

  for (let i = 0; i < moorings.length; i++) {
    const m = moorings[i];
    const fld = fieldById.get(m.fieldId);
    tmpColor.set(fld?.colorHex || "#38bdf8");
    bandIM.setColorAt(i, tmpColor);
    swingIM.setColorAt(i, tmpColor);
    swingFillIM.setColorAt(i, tmpColor);
    buoyIM.setColorAt(i, new THREE.Color(0xf8fafc));
  }
  if (bandIM.instanceColor) bandIM.instanceColor.needsUpdate = true;
  if (swingIM.instanceColor) swingIM.instanceColor.needsUpdate = true;
  if (swingFillIM.instanceColor) swingFillIM.instanceColor.needsUpdate = true;
  if (buoyIM.instanceColor) buoyIM.instanceColor.needsUpdate = true;

  function syncMooringsVertical(tSec: number): void {
    const W = currentWaterLevel;
    for (let i = 0; i < moorings.length; i++) {
      const m = moorings[i];
      const s = sampleHarborGrid(m.x, m.z);
      const bob = Math.sin(tSec * 1.9 + i * 0.7) * Math.min(0.45, s.hs * 0.14);
      const yBuoy = W + 0.5 + bob;

      posV.set(m.x, yBuoy, m.z);
      sclV.set(1, 1, 1);
      m4.compose(posV, qIdentity, sclV);
      buoyIM.setMatrixAt(i, m4);
      bandIM.setMatrixAt(i, m4);

      posV.set(m.x, W + 0.16, m.z);
      sclV.set(m.swingRadiusFt, 1, m.swingRadiusFt);
      m4.compose(posV, qIdentity, sclV);
      swingIM.setMatrixAt(i, m4);
      swingFillIM.setMatrixAt(i, m4);
    }
    buoyIM.instanceMatrix.needsUpdate = true;
    bandIM.instanceMatrix.needsUpdate = true;
    swingIM.instanceMatrix.needsUpdate = true;
    swingFillIM.instanceMatrix.needsUpdate = true;
  }

  registerClick(buoyIM, "mooring", moorings);
  registerClick(bandIM, "mooring", moorings);
  mooringsGroup.add(buoyIM, bandIM, swingIM, swingFillIM);

  for (const fld of navigation.mooringFields) {
    const cx = 0.5 * (fld.xRange[0] + fld.xRange[1]);
    const cz = 0.5 * (fld.zRange[0] + fld.zRange[1]);
    labels.addLabelWorld(
      `${fld.name} (${fld.mooringCount})`,
      cx,
      14,
      cz,
      "town-landmark",
      "moorings",
      { minDistFt: 500, maxDistFt: 12000 }
    );
  }

  // -------------------------------------------------------------------------
  // 4. MassDEP Eelgrass Beds (Draped Translucent Polygons)
  // -------------------------------------------------------------------------
  {
    const eelColor = new THREE.Color(0x10b981);
    const eelEdgeColor = new THREE.Color(0x34d399);

    for (const bed of eelgrass.beds) {
      if (!bed.rings.length || bed.rings[0].length < 3) continue;
      const outer = [...bed.rings[0]];
      if (signedAreaXZ(outer) < 0) outer.reverse();

      const holes: Array<Array<[number, number]>> = [];
      for (let h = 1; h < bed.rings.length; h++) {
        if (bed.rings[h].length < 3) continue;
        const hr = [...bed.rings[h]];
        if (signedAreaXZ(hr) > 0) hr.reverse();
        holes.push(hr);
      }

      const contour2 = outer.map(([x, z]) => new THREE.Vector2(x, -z));
      const holes2 = holes.map((hr) => hr.map(([x, z]) => new THREE.Vector2(x, -z)));
      const allPts: Array<[number, number]> = [...outer];
      for (const hr of holes) allPts.push(...hr);

      const triIndices = THREE.ShapeUtils.triangulateShape(contour2, holes2);
      const triPos: number[] = [];
      for (const [ia, ib, ic] of triIndices) {
        const pa = allPts[ia];
        const pb = allPts[ib];
        const pc = allPts[ic];
        if (!pa || !pb || !pc) continue;
        subdivideTriXZ(pa, pb, pc, 220.0, 0, triPos);
      }

      if (triPos.length > 0) {
        for (let i = 0; i < triPos.length; i += 3) {
          triPos[i + 1] = (sampleHarborBathyNAVD88(triPos[i], triPos[i + 2]) ?? -6.0) + 0.45;
        }
        const geo = new THREE.BufferGeometry();
        geo.setAttribute("position", new THREE.Float32BufferAttribute(triPos, 3));
        geo.computeBoundingSphere();
        geo.computeBoundsTree();
        const mat = new THREE.ShaderMaterial({
          uniforms: {
            uColor: { value: eelColor },
            uOpacity: { value: 0.44 },
            uFogColor: sharedSeabedUniforms.uFogColor,
            uFogDensity: sharedSeabedUniforms.uFogDensity,
          },
          vertexShader: EELGRASS_VERTEX,
          fragmentShader: EELGRASS_FRAGMENT,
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
        mesh.name = `eelgrass-${bed.id}`;
        mesh.renderOrder = 2;
        mesh.frustumCulled = false;
        (mesh.userData as ClickableUserData).noExport = true;
        registerClick(mesh, "eelgrassBed", bed);
        eelgrassGroup.add(mesh);
      }

      const edgePos: number[] = [];
      appendSubdividedEdge(outer, 140.0, edgePos);
      for (const hr of holes) appendSubdividedEdge(hr, 140.0, edgePos);
      if (edgePos.length > 0) {
        for (let i = 0; i < edgePos.length; i += 3) {
          edgePos[i + 1] = (sampleHarborBathyNAVD88(edgePos[i], edgePos[i + 2]) ?? -6.0) + 0.6;
        }
        const lGeo = new THREE.BufferGeometry();
        lGeo.setAttribute("position", new THREE.Float32BufferAttribute(edgePos, 3));
        lGeo.computeBoundingSphere();
        const lMat = new THREE.ShaderMaterial({
          uniforms: {
            uColor: { value: eelEdgeColor },
            uOpacity: { value: 0.9 },
            uFogColor: sharedSeabedUniforms.uFogColor,
            uFogDensity: sharedSeabedUniforms.uFogDensity,
          },
          vertexShader: EELGRASS_VERTEX,
          fragmentShader: EELGRASS_FRAGMENT,
          transparent: true,
          depthWrite: false,
          depthTest: true,
          toneMapped: true,
        });
        const lines = new THREE.LineSegments(lGeo, lMat);
        lines.name = `eelgrass-outline-${bed.id}`;
        lines.renderOrder = 3;
        lines.frustumCulled = false;
        (lines.userData as ClickableUserData).noExport = true;
        eelgrassGroup.add(lines);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Aids to Navigation (Lighthouses, Breakwater Towers & Floating Buoys)
  // -------------------------------------------------------------------------
  interface AnimatedNavAid {
    aid: NavAidRecord;
    root: THREE.Group;
    lensMat: THREE.MeshStandardMaterial;
    haloMesh: THREE.Mesh;
    haloMat: THREE.MeshBasicMaterial;
    ptLight: THREE.PointLight | null;
    phaseSec: number;
  }

  const animatedAids: AnimatedNavAid[] = [];
  const matIronDark = new THREE.MeshStandardMaterial({
    color: 0x1e293b,
    roughness: 0.48,
    metalness: 0.55,
  });
  const matTowerWhite = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.55 });

  navigation.navAids.forEach((aid, idx) => {
    const colorHex = new THREE.Color(aid.colorHex);
    const root = new THREE.Group();
    root.name = `navaid-${aid.id}`;
    const yBase = aid.floating ? currentWaterLevel : aid.seabedNavd88Ft;
    root.position.set(aid.x, yBase, aid.z);

    const lensMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 1.5,
      roughness: 0.15,
    });
    const haloMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.25,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    let lanternLocalY = 10.0;
    if (aid.hasExistingLandmark) {
      // Attach characteristic lantern pulse & clickable beacon atop existing landmark tower
      lanternLocalY = aid.focalNavd88Ft - aid.seabedNavd88Ft;
      const optic = new THREE.Mesh(new THREE.SphereGeometry(2.5, 10, 8), lensMat);
      optic.position.y = lanternLocalY;
      optic.userData.noExport = true;
      registerClick(optic, "navAid", aid);
      root.add(optic);
    } else if (aid.kind === "breakwater_light" || aid.kind === "beacon") {
      const towerH = aid.focalNavd88Ft - aid.seabedNavd88Ft - 1.5;
      const base = new THREE.Mesh(
        new THREE.CylinderGeometry(3.2, 4.2, 2.5, 8),
        matIronDark
      );
      base.position.y = 0.5;
      base.castShadow = true;
      const mast = new THREE.Mesh(
        new THREE.CylinderGeometry(1.1, 2.2, Math.max(8, towerH), 6),
        matTowerWhite
      );
      mast.position.y = Math.max(8, towerH) * 0.5 + 1.0;
      mast.castShadow = true;
      const dayboardMat = new THREE.MeshStandardMaterial({
        color: aid.color === "red" ? 0xdc2626 : aid.color === "green" ? 0x16a34a : 0xf8fafc,
        roughness: 0.5,
      });
      const dayboard = new THREE.Mesh(
        aid.color === "red"
          ? new THREE.ConeGeometry(3.4, 5.2, 3)
          : new THREE.BoxGeometry(4.4, 4.4, 0.7),
        dayboardMat
      );
      dayboard.position.y = towerH * 0.72;
      lanternLocalY = towerH + 2.2;
      const optic = new THREE.Mesh(new THREE.CylinderGeometry(1.3, 1.3, 2.2, 10), lensMat);
      optic.position.y = lanternLocalY;
      optic.userData.noExport = true;
      root.add(base, mast, dayboard, optic);
      registerClick(base, "navAid", aid);
      registerClick(mast, "navAid", aid);
      registerClick(dayboard, "navAid", aid);
      registerClick(optic, "navAid", aid);
    } else {
      // Floating USCG lighted channel buoy (G "1", R "2", G "3", R "4")
      const hullColor = aid.color === "green" ? 0x15803d : 0xb91c1c;
      const hullMat = new THREE.MeshStandardMaterial({ color: hullColor, roughness: 0.45 });
      const skirt = new THREE.Mesh(new THREE.CylinderGeometry(4.4, 4.8, 3.2, 12), hullMat);
      skirt.position.y = 0.8;
      skirt.castShadow = true;
      const tower = new THREE.Mesh(new THREE.CylinderGeometry(1.4, 3.2, 8.2, 4), hullMat);
      tower.position.y = 6.2;
      tower.castShadow = true;
      const topPlate = new THREE.Mesh(new THREE.BoxGeometry(3.4, 2.6, 3.4), hullMat);
      topPlate.position.y = 8.4;
      lanternLocalY = 11.2;
      const optic = new THREE.Mesh(new THREE.CylinderGeometry(1.1, 1.1, 2.0, 10), lensMat);
      optic.position.y = lanternLocalY;
      optic.userData.noExport = true;
      root.add(skirt, tower, topPlate, optic);
      registerClick(skirt, "navAid", aid);
      registerClick(tower, "navAid", aid);
      registerClick(topPlate, "navAid", aid);
      registerClick(optic, "navAid", aid);
    }

    const haloMesh = new THREE.Mesh(
      new THREE.SphereGeometry(aid.hasExistingLandmark ? 10.5 : 8.5, 12, 10),
      haloMat
    );
    haloMesh.position.y = lanternLocalY;
    haloMesh.userData.noExport = true;
    root.add(haloMesh);

    let ptLight: THREE.PointLight | null = null;
    if (!sceneCtx.isSoftwareRenderer && !aid.hasExistingLandmark) {
      ptLight = new THREE.PointLight(colorHex, 0, 260, 1.8);
      ptLight.position.y = lanternLocalY;
      root.add(ptLight);
    }

    navAidsGroup.add(root);
    animatedAids.push({
      aid,
      root,
      lensMat,
      haloMesh,
      haloMat,
      ptLight,
      phaseSec: idx * 0.65,
    });

    if (!aid.hasExistingLandmark) {
      labels.addLabelWorld(
        `${aid.shortLabel || aid.name} (${aid.characteristic})`,
        aid.x,
        aid.focalNavd88Ft + 8,
        aid.z,
        "town-landmark",
        "navAids",
        { minDistFt: 250, maxDistFt: 16000 }
      );
    }
  });

  // -------------------------------------------------------------------------
  // 6. Dynamic Harbor Vessel Traffic (Pluggable VesselFeedAdapter)
  // -------------------------------------------------------------------------
  let feedAdapter: VesselFeedAdapter = new SimulatedScheduleAdapter(navigation.fairways);
  const initialVessels = feedAdapter.sampleVessels(0);
  const initialMap = new Map(initialVessels.map((v) => [v.id, v]));

  const vesselHandles: AnimatedVesselHandle[] = [];
  for (const fw of navigation.fairways) {
    const initTel = initialMap.get(fw.vesselId) ?? {
      id: fw.vesselId,
      name: fw.vesselName,
      callsign: "PT-AIS",
      vesselType: fw.vesselType,
      role: fw.role,
      draftFt: fw.draftFt,
      lengthFt: fw.lengthFt,
      beamFt: fw.beamFt,
      speedKt: fw.cruiseKt,
      headingDeg: 0,
      x: fw.waypoints[0][0],
      z: fw.waypoints[0][1],
      routeId: fw.id,
      routeName: fw.name,
      status: "Underway",
    };
    const handle = buildDetailedVesselMesh(fw, registerClick, initTel);
    vesselTrafficGroup.add(handle.group);
    vesselHandles.push(handle);

    labels.addLabelWorld(
      fw.vesselName,
      initTel.x,
      currentWaterLevel + 28,
      initTel.z,
      "town-landmark",
      "vesselTraffic",
      { minDistFt: 180, maxDistFt: 11000 }
    );
  }
  const vesselLabels = labels
    .getAll()
    .filter((l) => l.layerId === "vesselTraffic");

  sceneCtx.setupCsmObject(mooringsGroup);
  sceneCtx.setupCsmObject(navAidsGroup);
  sceneCtx.setupCsmObject(vesselTrafficGroup);
  sceneCtx.computeBvhForObject(mooringsGroup);
  sceneCtx.computeBvhForObject(navAidsGroup);
  sceneCtx.computeBvhForObject(vesselTrafficGroup);

  // -------------------------------------------------------------------------
  // Sample Location Helper & Inspector Registrations
  // -------------------------------------------------------------------------
  function sampleLocation(x: number, z: number): MarineLocationSample {
    const bed = sampleHarborBathyNAVD88(x, z);
    const inBounds = bed !== null;
    const terrainBed = inBounds ? terrain?.sampleElevationNAVD88(x, z) ?? null : null;
    const seabedNavd88Ft = terrainBed ?? bed ?? -30.0;
    const waterDepthFt = currentWaterLevel - seabedNavd88Ft;
    const { hs, shelter } = sampleHarborGrid(x, z);
    const draftFt = state.ukcDraftFt;
    const ukcFt = draftFt > 0 ? waterDepthFt - draftFt : null;
    return {
      x,
      z,
      inBounds,
      seabedNavd88Ft,
      waterDepthFt,
      waveHsFt: hs,
      shelterFactor: shelter,
      ukcFt,
      draftFt,
    };
  }

  function ukcBadge(ukcFt: number, draftFt: number): { color: string; label: string } {
    if (ukcFt >= 2.0) {
      return { color: "#22c55e", label: `SAFE UKC +${ukcFt.toFixed(1)}' (${draftFt.toFixed(1)}' draft)` };
    }
    if (ukcFt > 0.0) {
      return { color: "#f59e0b", label: `MARGINAL UKC +${ukcFt.toFixed(1)}' (${draftFt.toFixed(1)}' draft)` };
    }
    return { color: "#ef4444", label: `GROUNDING ${ukcFt.toFixed(1)}' (${draftFt.toFixed(1)}' draft)` };
  }

  function formatBedRow(bedNavd: number, datum: Datum): string {
    const dVal = convertElevation(bedNavd, datum);
    const mlw = bedNavd + NAVD88_IN_MLW;
    return `<strong>${dVal >= 0 ? "+" : ""}${dVal.toFixed(2)}' ${datum}</strong> (${bedNavd >= 0 ? "+" : ""}${bedNavd.toFixed(2)}' NAVD88 / ${mlw >= 0 ? "+" : ""}${mlw.toFixed(2)}' MLW)`;
  }

  // Register Marine Ops Inspector Cards
  inspector.registerHandler("mooring", (payload, ctx) => {
    const idx = payload.instanceId ?? -1;
    const m: MooringRecord | undefined =
      idx >= 0 && idx < moorings.length ? moorings[idx] : undefined;
    if (!m) return null;
    const samp = sampleLocation(m.x, m.z);
    const checkDraft = state.ukcDraftFt > 0 ? state.ukcDraftFt : m.maxDraftFt;
    const ukc = samp.waterDepthFt - checkDraft;
    const badge = ukcBadge(ukc, checkDraft);
    const [spE, spN] = townToStatePlane(m.x, m.z);
    const shelterPct = Math.round((1 - samp.shelterFactor) * 100);
    return {
      title: `Mooring ${m.code} · ${m.fieldName}`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Under-Keel Clearance (Live Tide)</div><span class="rating-pill" style="background:${badge.color}">${badge.label}</span></div>
        <div class="insp-row"><div class="insp-lbl">Assignment &amp; Swing Circle</div><div><strong>${m.status}</strong> · ${m.vesselType}<br>Swing Radius <strong>${m.swingRadiusFt.toFixed(0)} ft</strong> · Max Assigned Draft ${m.maxDraftFt.toFixed(1)}'</div></div>
        <div class="insp-row"><div class="insp-lbl">Seabed &amp; Live Water Depth</div><div>${formatBedRow(samp.seabedNavd88Ft, ctx.datum)}<br>Water Depth: <strong>${samp.waterDepthFt > 0 ? `${samp.waterDepthFt.toFixed(1)} ft` : "Exposed / Dry"}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Wind-Fetch Wave Exposure (${Math.round(state.activeWindKt)} kt ${compassLabel(state.activeWindDirDeg)})</div><div>Local Wave Hs: <strong>${samp.waveHsFt.toFixed(2)} ft</strong> &nbsp;·&nbsp; Basin Shelter: <strong>${shelterPct}% attenuated</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Coordinates (EPSG:2249)</div><div>E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft (Town ${m.x.toFixed(0)}, ${m.z.toFixed(0)})</div></div>
      `,
    };
  });

  inspector.registerHandler("navAid", (payload, ctx) => {
    const aid = payload.customData as NavAidRecord | undefined;
    if (!aid) return null;
    const samp = sampleLocation(aid.x, aid.z);
    const [spE, spN] = townToStatePlane(aid.x, aid.z);
    return {
      title: aid.name,
      html: `
        <div class="insp-row"><div class="insp-lbl">USCG Light Characteristic</div><span class="rating-pill" style="background:${aid.colorHex}">${aid.characteristic} · LLNR ${aid.uscgLlNr}</span></div>
        <div class="insp-row"><div class="insp-lbl">Aid Description</div><div>${aid.note}</div></div>
        <div class="insp-row"><div class="insp-lbl">Focal Height &amp; Mounting</div><div>Focal El: <strong>+${convertElevation(aid.focalNavd88Ft, ctx.datum).toFixed(1)}' ${ctx.datum}</strong> · ${aid.floating ? "Floating Buoy (Tide-Dynamic)" : "Fixed Structure"}</div></div>
        <div class="insp-row"><div class="insp-lbl">Station Bathymetry &amp; Wave Hs</div><div>${formatBedRow(samp.seabedNavd88Ft, ctx.datum)}<br>Water Depth ${samp.waterDepthFt > 0 ? `${samp.waterDepthFt.toFixed(1)}'` : "Crest / Dry"} · Wave Hs <strong>${samp.waveHsFt.toFixed(2)} ft</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Coordinates (EPSG:2249)</div><div>E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft</div></div>
      `,
    };
  });

  inspector.registerHandler("eelgrassBed", (payload, ctx) => {
    const bed = payload.customData as EelgrassBed | undefined;
    if (!bed) return null;
    const samp = sampleLocation(bed.centroidXZ[0], bed.centroidXZ[1]);
    return {
      title: `MassDEP Eelgrass Meadow (${bed.id})`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Habitat Protection Status</div><span class="rating-pill" style="background:#10b981">Protected Submerged Aquatic Vegetation (SAV)</span></div>
        <div class="insp-row"><div class="insp-lbl">Mapped Area</div><div><strong>${bed.acres.toFixed(2)} acres</strong> (${Math.round(bed.areaSqFt).toLocaleString()} sq ft)</div></div>
        <div class="insp-row"><div class="insp-lbl">Centroid Depth</div><div>${formatBedRow(samp.seabedNavd88Ft, ctx.datum)} · Water Depth ${samp.waterDepthFt > 0 ? `${samp.waterDepthFt.toFixed(1)} ft` : "Intertidal"}</div></div>
        <div class="insp-row"><div class="insp-lbl">Marine Operations Guidance</div><div>Avoid anchoring or prop-scour inside mapped Zostera marina beds (MassDEP / DMF conservation zone).</div></div>
        <div class="insp-row"><div class="insp-lbl">Source</div><div>${eelgrass.source} (OBJECTID ${bed.objectId ?? "N/A"})</div></div>
      `,
    };
  });

  inspector.registerHandler("dynamicVessel", (payload, ctx) => {
    const rawTel = payload.customData as LiveVesselTelemetry | undefined;
    if (!rawTel) return null;
    const liveTel =
      vesselHandles.find((h) => h.id === rawTel.id)?.telemetry ?? rawTel;
    const samp = sampleLocation(liveTel.x, liveTel.z);
    const ukc = samp.waterDepthFt - liveTel.draftFt;
    const badge = ukcBadge(ukc, liveTel.draftFt);
    const [spE, spN] = townToStatePlane(liveTel.x, liveTel.z);
    const shelterPct = Math.round((1 - samp.shelterFactor) * 100);
    return {
      title: `${liveTel.name}`,
      html: `
        <div class="insp-row"><div class="insp-lbl">Vessel Under-Keel Clearance (UKC)</div><span class="rating-pill" style="background:${badge.color}">${badge.label}</span></div>
        <div class="insp-row"><div class="insp-lbl">Status &amp; Navigation</div><div><strong>${liveTel.status}</strong><br>Speed <strong>${liveTel.speedKt.toFixed(1)} kt</strong> · Heading <strong>${String(liveTel.headingDeg).padStart(3, "0")}°T (${compassLabel(liveTel.headingDeg)})</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Vessel Particulars</div><div>${liveTel.role}<br>${liveTel.lengthFt.toFixed(0)}' LOA × ${liveTel.beamFt.toFixed(0)}' Beam × <strong>${liveTel.draftFt.toFixed(1)}' Draft</strong> · Callsign ${liveTel.callsign}</div></div>
        <div class="insp-row"><div class="insp-lbl">Live Seabed &amp; Water Depth</div><div>${formatBedRow(samp.seabedNavd88Ft, ctx.datum)}<br>Live Water Depth: <strong>${samp.waterDepthFt.toFixed(1)} ft</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Wave Exposure &amp; Fairway</div><div>Local Wave Hs: <strong>${samp.waveHsFt.toFixed(2)} ft</strong> (${shelterPct}% shelter)<br>Route: ${liveTel.routeName}</div></div>
        <div class="insp-row"><div class="insp-lbl">Feed Adapter &amp; Position</div><div>${feedAdapter.sourceName}<br><span style="color:var(--muted)">EPSG:2249 E ${spE.toFixed(0)}, N ${spN.toFixed(0)}</span></div></div>
      `,
    };
  });

  inspector.registerHandler("harborSpot", (payload, ctx) => {
    const pt = payload.hitPoint;
    if (!pt) return null;
    const samp = sampleLocation(pt.x, pt.z);
    const [spE, spN] = townToStatePlane(pt.x, pt.z);
    const shelterPct = Math.round((1 - samp.shelterFactor) * 100);
    const checkDraft = state.ukcDraftFt > 0 ? state.ukcDraftFt : 10;
    const ukc = samp.waterDepthFt - checkDraft;
    const badge =
      samp.waterDepthFt <= 0
        ? { color: "#ef4444", label: "EXPOSED / DRY AT CURRENT TIDE" }
        : ukcBadge(ukc, checkDraft);

    const draftTable = [4, 6, 10, 14, 18]
      .map((d) => {
        const u = samp.waterDepthFt - d;
        const c = u >= 2 ? "#4ade80" : u > 0 ? "#fcd34d" : "#fca5a5";
        return `<span style="color:${c}">${d}': ${u >= 0 ? "+" : ""}${u.toFixed(1)}'</span>`;
      })
      .join(" &nbsp;·&nbsp; ");

    return {
      title: "Harbor Sounding & Marine Ops",
      html: `
        <div class="insp-row"><div class="insp-lbl">UKC Clearance Check</div><span class="rating-pill" style="background:${badge.color}">${badge.label}</span></div>
        <div class="insp-row"><div class="insp-lbl">Seabed Elevation</div><div>${formatBedRow(samp.seabedNavd88Ft, ctx.datum)}</div></div>
        <div class="insp-row"><div class="insp-lbl">Water Depth at Current Tide</div><div><strong>${samp.waterDepthFt > 0 ? `${samp.waterDepthFt.toFixed(2)} ft` : "Dry / Intertidal"}</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">UKC Matrix by Vessel Draft</div><div style="font-family:var(--mono);font-size:10.5px">${draftTable}</div></div>
        <div class="insp-row"><div class="insp-lbl">Directional Wave Exposure (${Math.round(state.activeWindKt)} kt ${compassLabel(state.activeWindDirDeg)})</div><div>Significant Wave Hs: <strong>${samp.waveHsFt.toFixed(2)} ft</strong> &nbsp;·&nbsp; Shelter: <strong>${shelterPct}%</strong></div></div>
        <div class="insp-row"><div class="insp-lbl">Coordinates (EPSG:2249)</div><div>E ${spE.toFixed(1)} ft, N ${spN.toFixed(1)} ft (Town ${pt.x.toFixed(0)}, ${pt.z.toFixed(0)})</div></div>
      `,
    };
  });

  // -------------------------------------------------------------------------
  // Public Control API & Per-Frame Update
  // -------------------------------------------------------------------------
  function applyActiveWindFromState(): void {
    if (state.windPreset === "live") {
      state.activeWindDirDeg = envWindDirDeg;
      state.activeWindKt = envWindKt;
    } else {
      const p = MARINE_WIND_PRESETS[state.windPreset];
      state.activeWindDirDeg = p.dirDeg;
      state.activeWindKt = p.kt;
    }
    recomputeWaveExposure();
  }

  function setWaterLevel(waterLevelNAVD88: number): void {
    currentWaterLevel = waterLevelNAVD88;
    waveHeatMat.uniforms.uWaterLevel.value = waterLevelNAVD88;
    ukcMat.uniforms.uWaterLevel.value = waterLevelNAVD88;
    recomputeMarineConnectedMask(waterLevelNAVD88);
    recomputeWaveExposure();
    recomputeUkcOverlay();
    syncMooringsVertical(performance.now() * 0.001);
  }

  function setEnvWind(windDirDeg: number, windKt: number): void {
    envWindDirDeg = windDirDeg;
    envWindKt = windKt;
    if (state.windPreset === "live") {
      applyActiveWindFromState();
    }
  }

  function setWindPreset(preset: MarineWindPresetId): void {
    state.windPreset = preset;
    applyActiveWindFromState();
  }

  function setWaveExposureVisible(visible: boolean): void {
    state.waveExposureVisible = visible;
    sceneCtx.layers.setVisible("waveExposure", visible);
  }

  function setUkcDraftFt(draftFt: number): void {
    state.ukcDraftFt = draftFt;
    recomputeUkcOverlay();
  }

  function setVesselFeedAdapter(adapter: VesselFeedAdapter): void {
    feedAdapter = adapter;
  }

  let lastMooringSyncSec = -999;

  function updateMarineOps(tSec: number, nightBoost: number): void {
    const W = currentWaterLevel;

    // 1. Update Moorings bobbing (~15 Hz throttle when visible so InstancedMesh stays lightweight)
    if (mooringsGroup.visible && Math.abs(tSec - lastMooringSyncSec) > 0.065) {
      lastMooringSyncSec = tSec;
      syncMooringsVertical(tSec);
    }

    // 2. Update USCG Flashing Aids to Navigation
    if (navAidsGroup.visible) {
      for (const item of animatedAids) {
        const { aid, root, lensMat, haloMesh, haloMat, ptLight, phaseSec } = item;
        const flash = evalLightCharacteristic(aid.flashPattern, aid.periodSec, tSec, phaseSec);
        const dayVis = 0.28 + 0.72 * nightBoost;
        lensMat.emissiveIntensity = 0.25 + flash * (1.2 + nightBoost * 3.4);
        haloMat.opacity = (0.04 + flash * (0.28 + nightBoost * 0.52)) * dayVis;
        const haloScale = 0.55 + flash * (0.65 + nightBoost * 0.55);
        haloMesh.scale.setScalar(haloScale);
        if (ptLight) {
          ptLight.intensity = flash * nightBoost * 220;
        }
        if (aid.floating) {
          const s = sampleHarborGrid(aid.x, aid.z);
          const waveBob = Math.sin(tSec * 2.1 + phaseSec) * Math.min(0.65, s.hs * 0.18);
          const tiltAmp = Math.min(0.11, s.hs * 0.025);
          root.position.y = W + waveBob;
          root.rotation.x = Math.sin(tSec * 1.8 + phaseSec) * tiltAmp;
          root.rotation.z = Math.cos(tSec * 1.5 + phaseSec) * tiltAmp;
        }
      }
    }

    // 3. Update Dynamic Harbor Vessels from pluggable VesselFeedAdapter
    if (vesselTrafficGroup.visible) {
      const liveList = feedAdapter.sampleVessels(tSec);
      const byId = new Map(liveList.map((v) => [v.id, v]));
      for (let i = 0; i < vesselHandles.length; i++) {
        const h = vesselHandles[i];
        const tel = byId.get(h.id);
        if (!tel) continue;
        h.telemetry = tel;
        const s = sampleHarborGrid(tel.x, tel.z);
        const waveAmp = Math.min(0.55, s.hs * 0.14);
        const bob = Math.sin(tSec * 2.0 + i * 1.3) * waveAmp;
        h.group.position.set(tel.x, W + bob, tel.z);
        // +Z forward in local vessel model -> headingDeg (0 = North = -Z -> rotY = Math.PI - headingRad)
        h.group.rotation.y = Math.PI - (tel.headingDeg * Math.PI) / 180;
        const motionAmp = Math.min(0.055, s.hs * 0.014);
        h.group.rotation.x = Math.sin(tSec * 1.65 + i) * motionAmp;
        h.group.rotation.z = Math.cos(tSec * 1.35 + i) * motionAmp * 1.3;

        const isMoving = tel.speedKt > 0.8;
        h.wakeMesh.visible = isMoving;
        if (isMoving) {
          h.wakeMat.opacity = Math.min(0.38, 0.08 + (tel.speedKt / 22) * 0.28);
          const wakeStretch = 0.75 + Math.min(0.8, tel.speedKt / 24);
          h.wakeMesh.scale.set(1.0, 1.0, wakeStretch);
        }

        const navInt = 0.45 + nightBoost * 2.2;
        for (const nm of h.navLightMats) {
          nm.emissiveIntensity = navInt;
        }

        const lbl = vesselLabels[i];
        if (lbl) {
          lbl.pos.set(tel.x, W + 28, tel.z);
        }
      }
    }
  }

  // Initial computation
  recomputeMarineConnectedMask(currentWaterLevel);
  recomputeWaveExposure();
  recomputeUkcOverlay();
  syncMooringsVertical(0);

  return {
    manifest,
    navigation,
    eelgrass,
    state,
    groups: {
      waveExposure: waveExposureGroup,
      ukcOverlay: ukcOverlayGroup,
      moorings: mooringsGroup,
      eelgrass: eelgrassGroup,
      navAids: navAidsGroup,
      vesselTraffic: vesselTrafficGroup,
    },
    clickableObjects,
    setWaterLevel,
    setEnvWind,
    setWindPreset,
    setWaveExposureVisible,
    setUkcDraftFt,
    setVesselFeedAdapter,
    sampleLocation,
    getDynamicVessels: () => vesselHandles.map((h) => h.telemetry),
    updateMarineOps,
  };
}
