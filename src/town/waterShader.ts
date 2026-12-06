import * as THREE from "three";
import { azDegToTownXZ } from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { LoadedTileInfo, TerrainBounds, TerrainManifest } from "./terrain";

export interface WaterSurfaceController {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  setWaterLevel: (navd88Ft: number) => void;
  setOpacity: (opacity: number) => void;
  setSun: (dirTowardSun: THREE.Vector3, sunColor: THREE.Color, sunIntensity: number) => void;
  setEnvironment: (params: {
    zenithColor: THREE.Color;
    horizonColor: THREE.Color;
    fogColor: THREE.Color;
    fogDensity: number;
    waterTint: THREE.Color;
    dayFactor: number;
  }) => void;
  setWind: (windDirDeg: number, windKt: number, timeSec: number) => void;
  ingestTerrainTile: (info: LoadedTileInfo) => void;
  setFloodMaskTexture: (tex: THREE.Texture | null) => void;
  setMinReachGrids: (
    townRawI16: Int16Array | null,
    coreRawI16: Int16Array | null,
    gridConfig?: {
      townBounds?: TerrainBounds;
      coreBounds?: TerrainBounds;
      nx?: number;
      nz?: number;
    }
  ) => void;
  setFloodMaskEnabled: (enabled: boolean) => void;
  setWaveShelterGrid: (
    shelter01: Float32Array | Uint8Array | null,
    bounds?: TerrainBounds,
    nx?: number,
    nz?: number
  ) => void;
  getSeabedUniforms: () => Record<string, THREE.IUniform>;
}

const GRID_SEGMENTS = 240;
const FOCUS_X = 0.0;
const FOCUS_Z = 1200.0;
const CONCENTRATION_LINEAR = 0.14;

function packInt16ToRgBytes(rawI16: number, out: Uint8Array, byteOffset: number): void {
  const u16 = (Math.max(-32768, Math.min(32767, Math.round(rawI16))) + 32768) & 0xffff;
  out[byteOffset] = (u16 >> 8) & 0xff;
  out[byteOffset + 1] = u16 & 0xff;
  out[byteOffset + 2] = 255;
  out[byteOffset + 3] = 255;
}

function createPackedDataTexture(
  data: Uint8Array,
  width: number,
  height: number
): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    data,
    width,
    height,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  tex.flipY = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function warpAxisCoord(t: number, minV: number, maxV: number, focus: number): number {
  const a = CONCENTRATION_LINEAR;
  if (t < 0) {
    const u = -t;
    return focus + (minV - focus) * (a * u + (1 - a) * u * u * u);
  }
  return focus + (maxV - focus) * (a * t + (1 - a) * t * t * t);
}

function buildRadiallyConcentratedWaterGeometry(bounds: TerrainBounds): THREE.BufferGeometry {
  const nx = GRID_SEGMENTS + 1;
  const nz = GRID_SEGMENTS + 1;
  const positions = new Float32Array(nx * nz * 3);
  const uvs = new Float32Array(nx * nz * 2);
  const indices = new Uint32Array(GRID_SEGMENTS * GRID_SEGMENTS * 6);

  const xs = new Float32Array(nx);
  const zs = new Float32Array(nz);
  for (let i = 0; i < nx; i++) {
    const t = (i / GRID_SEGMENTS) * 2 - 1;
    xs[i] = warpAxisCoord(t, bounds.xMin, bounds.xMax, FOCUS_X);
  }
  for (let j = 0; j < nz; j++) {
    const t = (j / GRID_SEGMENTS) * 2 - 1;
    zs[j] = warpAxisCoord(t, bounds.zMin, bounds.zMax, FOCUS_Z);
  }

  const width = bounds.xMax - bounds.xMin;
  const height = bounds.zMax - bounds.zMin;
  for (let r = 0; r < nz; r++) {
    const z = zs[r];
    const v = (z - bounds.zMin) / height;
    for (let c = 0; c < nx; c++) {
      const x = xs[c];
      const u = (x - bounds.xMin) / width;
      const idx = r * nx + c;
      positions[idx * 3] = x;
      positions[idx * 3 + 1] = 0;
      positions[idx * 3 + 2] = z;
      uvs[idx * 2] = u;
      uvs[idx * 2 + 1] = v;
    }
  }

  let ptr = 0;
  for (let r = 0; r < GRID_SEGMENTS; r++) {
    for (let c = 0; c < GRID_SEGMENTS; c++) {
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

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geo.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

export const SHARED_DEPTH_GLSL = /* glsl */ `
uniform sampler2D uDepthTex;
uniform vec2 uDepthTexSize;
uniform vec2 uDepthMin;
uniform vec2 uDepthSize;

uniform sampler2D uLod1DepthTex;
uniform vec2 uLod1TexSize;
uniform vec2 uLod1Min;
uniform vec2 uLod1Max;
uniform vec2 uLod1Size;
uniform float uHasLod1;

uniform sampler2D uLod2DepthTex;
uniform vec2 uLod2TexSize;
uniform vec2 uLod2Min;
uniform vec2 uLod2Max;
uniform vec2 uLod2Size;
uniform float uHasLod2;

float decodeElev(vec4 s) {
  float hi = floor(s.r * 255.0 + 0.5);
  float lo = floor(s.g * 255.0 + 0.5);
  float u16 = hi * 256.0 + lo;
  return (u16 - 32768.0) * 0.02;
}

float samplePackedGrid(sampler2D tex, vec2 texSize, vec2 gridMin, vec2 gridSize, vec2 xz) {
  vec2 uv = clamp((xz - gridMin) / gridSize, 0.0, 1.0);
  vec2 f = uv * (texSize - 1.0);
  vec2 i0 = floor(f);
  vec2 t = f - i0;
  vec2 i1 = min(i0 + 1.0, texSize - 1.0);
  float e00 = decodeElev(texture2D(tex, (i0 + 0.5) / texSize));
  float e10 = decodeElev(texture2D(tex, (vec2(i1.x, i0.y) + 0.5) / texSize));
  float e01 = decodeElev(texture2D(tex, (vec2(i0.x, i1.y) + 0.5) / texSize));
  float e11 = decodeElev(texture2D(tex, (i1 + 0.5) / texSize));
  return mix(mix(e00, e10, t.x), mix(e01, e11, t.x), t.y);
}

float sampleSeabedElev(vec2 xz) {
  if (uHasLod2 > 0.5 && xz.x >= uLod2Min.x && xz.x <= uLod2Max.x && xz.y >= uLod2Min.y && xz.y <= uLod2Max.y) {
    return samplePackedGrid(uLod2DepthTex, uLod2TexSize, uLod2Min, uLod2Size, xz);
  }
  if (uHasLod1 > 0.5 && xz.x >= uLod1Min.x && xz.x <= uLod1Max.x && xz.y >= uLod1Min.y && xz.y <= uLod1Max.y) {
    return samplePackedGrid(uLod1DepthTex, uLod1TexSize, uLod1Min, uLod1Size, xz);
  }
  return samplePackedGrid(uDepthTex, uDepthTexSize, uDepthMin, uDepthSize, xz);
}
`;

const WATER_VERTEX_SHADER = /* glsl */ `
uniform float uTime;
uniform float uWaterLevel;
uniform vec2 uWindDir;
uniform float uWindSpeed;

uniform sampler2D uWaveShelterTex;
uniform vec2 uWaveShelterMin;
uniform vec2 uWaveShelterSize;
uniform float uHasWaveShelter;

${SHARED_DEPTH_GLSL}

float sampleWaveShelter(vec2 xz) {
  if (uHasWaveShelter < 0.5) return 1.0;
  if (
    xz.x < uWaveShelterMin.x || xz.x > uWaveShelterMin.x + uWaveShelterSize.x ||
    xz.y < uWaveShelterMin.y || xz.y > uWaveShelterMin.y + uWaveShelterSize.y
  ) {
    return 1.0;
  }
  vec2 uv = (xz - uWaveShelterMin) / uWaveShelterSize;
  return clamp(texture2D(uWaveShelterTex, uv).r, 0.05, 1.0);
}

varying vec3 vWorldPos;
varying vec3 vWaveNormal;
varying float vWavePhase;

void main() {
  vec3 worldBase = (modelMatrix * vec4(position, 1.0)).xyz;
  vec2 xz = worldBase.xz;
  float seabed = sampleSeabedElev(xz);
  float rawDepth = uWaterLevel - seabed;

  float shallowAtten = smoothstep(0.0, 4.5, max(0.0, rawDepth));
  float camDist = length(cameraPosition - worldBase);
  float vertexDistAtten = 1.0 / (1.0 + camDist * 0.00022);
  float windFactor = clamp(uWindSpeed / 14.0, 0.25, 2.1);
  float shelter = sampleWaveShelter(xz);
  float baseAmp = (0.04 + min(0.48, uWindSpeed * 0.018)) * shallowAtten * vertexDistAtten * mix(0.14, 1.0, shelter);

  vec2 d1 = normalize(uWindDir);
  vec2 d2 = normalize(vec2(d1.x * 0.91 - d1.y * 0.41, d1.x * 0.41 + d1.y * 0.91));
  vec2 d3 = normalize(vec2(d1.x * 0.85 + d1.y * 0.52, -d1.x * 0.52 + d1.y * 0.85));
  vec2 d4 = vec2(-d1.y, d1.x);

  // Smooth long-wavelength swells in vertex shader (>= 90 ft) to prevent vertex aliasing
  float k1 = 0.045;
  float k2 = 0.068;
  float k3 = 0.032;
  float k4 = 0.025;

  float p1 = dot(xz, d1) * k1 - uTime * (1.25 + windFactor * 0.8);
  float p2 = dot(xz, d2) * k2 - uTime * (1.65 + windFactor * 0.9);
  float p3 = dot(xz, d3) * k3 - uTime * (1.05 + windFactor * 0.6);
  float p4 = dot(xz, d4) * k4 + uTime * 0.75;

  float a1 = baseAmp * 0.54;
  float a2 = baseAmp * 0.28;
  float a3 = baseAmp * 0.16;
  float a4 = baseAmp * 0.14;

  // Mild Gerstner horizontal squeeze + vertical crest
  vec2 horizDisp =
    -d1 * (a1 * 0.55 * cos(p1))
    -d2 * (a2 * 0.45 * cos(p2))
    -d3 * (a3 * 0.40 * cos(p3));

  float yDisp = a1 * sin(p1) + a2 * sin(p2) + a3 * sin(p3) + a4 * cos(p4);

  // Analytical slope for smooth lighting without screen derivatives
  vec2 grad =
    d1 * (a1 * k1 * cos(p1)) +
    d2 * (a2 * k2 * cos(p2)) +
    d3 * (a3 * k3 * cos(p3)) -
    d4 * (a4 * k4 * sin(p4));

  vec3 displacedWorld = vec3(xz.x + horizDisp.x, uWaterLevel + yDisp, xz.y + horizDisp.y);
  vWorldPos = displacedWorld;
  vWaveNormal = normalize(vec3(-grad.x, 1.0, -grad.y));
  vWavePhase = sin(p1) * 0.6 + cos(p2) * 0.4;

  gl_Position = projectionMatrix * viewMatrix * vec4(displacedWorld, 1.0);
}
`;

const WATER_FRAGMENT_SHADER = /* glsl */ `
uniform float uTime;
uniform float uWaterLevel;
uniform float uOpacity;
uniform vec2 uWindDir;
uniform float uWindSpeed;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;

uniform vec3 uZenithColor;
uniform vec3 uHorizonColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uWaterTint;
uniform float uDayFactor;

uniform sampler2D uFloodMaskTex;
uniform float uUseFloodMask;

uniform sampler2D uReachTownTex;
uniform vec2 uReachTownSize;
uniform vec2 uReachTownMin;
uniform vec2 uReachTownMax;
uniform vec2 uReachTownSpan;

uniform sampler2D uReachCoreTex;
uniform vec2 uReachCoreSize;
uniform vec2 uReachCoreMin;
uniform vec2 uReachCoreMax;
uniform vec2 uReachCoreSpan;
uniform float uHasReachGrids;

uniform sampler2D uWaveShelterTex;
uniform vec2 uWaveShelterMin;
uniform vec2 uWaveShelterSize;
uniform float uHasWaveShelter;

${SHARED_DEPTH_GLSL}

float sampleWaveShelterFrag(vec2 xz) {
  if (uHasWaveShelter < 0.5) return 1.0;
  if (
    xz.x < uWaveShelterMin.x || xz.x > uWaveShelterMin.x + uWaveShelterSize.x ||
    xz.y < uWaveShelterMin.y || xz.y > uWaveShelterMin.y + uWaveShelterSize.y
  ) {
    return 1.0;
  }
  vec2 uv = (xz - uWaveShelterMin) / uWaveShelterSize;
  return clamp(texture2D(uWaveShelterTex, uv).r, 0.05, 1.0);
}

varying vec3 vWorldPos;
varying vec3 vWaveNormal;
varying float vWavePhase;

float sampleCellPacked(sampler2D tex, vec2 texSize, vec2 gridMin, vec2 gridSpan, vec2 xz) {
  vec2 uv = clamp((xz - gridMin) / gridSpan, vec2(0.0), vec2(1.0));
  vec2 cell = clamp(floor(uv * texSize), vec2(0.0), texSize - 1.0);
  return decodeElev(texture2D(tex, (cell + 0.5) / texSize));
}

float sampleMinReach(vec2 xz) {
  if (
    xz.x >= uReachCoreMin.x && xz.x <= uReachCoreMax.x &&
    xz.y >= uReachCoreMin.y && xz.y <= uReachCoreMax.y
  ) {
    return sampleCellPacked(uReachCoreTex, uReachCoreSize, uReachCoreMin, uReachCoreSpan, xz);
  }
  return sampleCellPacked(uReachTownTex, uReachTownSize, uReachTownMin, uReachTownSpan, xz);
}

void main() {
  if (uUseFloodMask > 0.5) {
    if (uHasReachGrids > 0.5) {
      if (
        vWorldPos.x >= uReachTownMin.x && vWorldPos.x <= uReachTownMax.x &&
        vWorldPos.z >= uReachTownMin.y && vWorldPos.z <= uReachTownMax.y
      ) {
        float minReach = sampleMinReach(vWorldPos.xz);
        if (uWaterLevel < minReach - 0.03) {
          discard;
        }
      }
    } else {
      vec2 maskUV = clamp((vWorldPos.xz - uDepthMin) / uDepthSize, 0.0, 1.0);
      if (texture2D(uFloodMaskTex, maskUV).r < 0.5) {
        discard;
      }
    }
  }

  float seabed = sampleSeabedElev(vWorldPos.xz);
  float depth = uWaterLevel - seabed;

  // Never z-fight or bleed over dry land
  if (depth <= 0.02) {
    discard;
  }

  vec3 toCam = cameraPosition - vWorldPos;
  float viewDist = length(toCam);
  vec3 V = toCam / max(viewDist, 0.0001);

  // High-frequency normal ripple detail (attenuated with distance and harbor shelter)
  float shelter = sampleWaveShelterFrag(vWorldPos.xz);
  float detailFade = 1.0 - smoothstep(450.0, 2600.0, viewDist);
  float rippleScale = (0.035 + min(0.11, uWindSpeed * 0.0055)) * detailFade * smoothstep(0.05, 1.2, depth) * mix(0.22, 1.0, shelter);
  vec2 wDir = normalize(uWindDir);
  vec2 wPerp = vec2(-wDir.y, wDir.x);
  vec2 r1Dir = wDir * 0.19 + wPerp * 0.11;
  vec2 r2Dir = wDir * 0.12 - wPerp * 0.24;
  float r1 = dot(vWorldPos.xz, r1Dir) - uTime * 2.4;
  float r2 = dot(vWorldPos.xz, r2Dir) + uTime * 1.8;
  vec3 rippleN = vec3(
    -r1Dir.x * cos(r1) - r2Dir.x * cos(r2),
    0.0,
    -r1Dir.y * cos(r1) - r2Dir.y * cos(r2)
  ) * (rippleScale * 3.2);

  vec3 N = normalize(vWaveNormal + rippleN);
  if (V.y < 0.0) {
    N = -N;
  }

  // Depth-based watercolor palette (linear RGB calibrated to Provincetown Harbor & Cape Cod Bay)
  vec3 shallowCol = vec3(0.055, 0.32, 0.30);
  vec3 midHarborCol = vec3(0.015, 0.14, 0.19);
  vec3 deepBayCol = vec3(0.005, 0.036, 0.088);

  float tMid = smoothstep(0.2, 5.5, depth);
  float tDeep = smoothstep(5.5, 28.0, depth);
  vec3 waterBody = mix(shallowCol, midHarborCol, tMid);
  waterBody = mix(waterBody, deepBayCol, tDeep);
  waterBody *= uWaterTint;

  // Fresnel sky reflection (Schlick, F0 = 0.02 for water)
  float cosTheta = max(dot(N, V), 0.0);
  float fresnel = 0.02 + 0.98 * pow(1.0 - cosTheta, 4.5);
  vec3 R = reflect(-V, N);
  vec3 skyRefl = mix(uHorizonColor, uZenithColor, smoothstep(0.0, 0.52, max(R.y, 0.0)));

  vec3 color = mix(waterBody, skyRefl, clamp(fresnel * 0.78, 0.0, 0.85));

  // Solar specular highlight + sun-path glitter
  vec3 L = normalize(uSunDir);
  vec3 H = normalize(L + V);
  float ndh = max(dot(N, H), 0.0);
  float sunVis = smoothstep(-0.02, 0.18, L.y);
  float specTight = pow(ndh, 210.0) * 1.4;
  float specBroad = pow(ndh, 26.0) * 0.11;
  color += uSunColor * (specTight + specBroad) * clamp(uSunIntensity * 0.38, 0.0, 1.4) * sunVis;

  // Animated shoreline surf / foam band (0.02 < depth < 1.8 ft)
  float surfZone = smoothstep(1.85, 0.06, depth) * smoothstep(0.01, 0.14, depth);
  float surfWave = 0.5 + 0.5 * sin(depth * 9.0 - uTime * 2.4 + vWavePhase * 2.4);
  float surfFoam = surfZone * smoothstep(0.32, 0.88, surfWave + 0.25 * surfZone) * mix(0.35, 1.0, shelter);
  vec3 foamColor = mix(vec3(0.18, 0.22, 0.26), vec3(0.86, 0.92, 0.96), uDayFactor);
  color = mix(color, foamColor, clamp(surfFoam * 0.72, 0.0, 0.82));

  // Exponential horizon fog matching scene.fog (THREE.FogExp2)
  float fogDist = viewDist;
  float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * fogDist * fogDist);
  color = mix(color, uFogColor, clamp(fogFactor, 0.0, 1.0));

  float shoreAlpha = smoothstep(0.02, 0.36, depth);
  float fresnelBoost = smoothstep(0.24, 0.65, uOpacity) * fresnel * 0.24;
  float alpha = clamp((uOpacity + fresnelBoost) * shoreAlpha + surfFoam * 0.32, 0.0, 0.98);

  gl_FragColor = vec4(color, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export async function createWaterSurface(
  sceneCtx: SceneContext,
  manifest: TerrainManifest
): Promise<WaterSurfaceController> {
  const wd = manifest.waterDepthGrid;
  const baseUrl = `${import.meta.env.BASE_URL}data/terrain/`;
  const res = await fetch(`${baseUrl}${wd.file}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch ${wd.file} (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const dv = new DataView(buf);
  const wdCount = wd.nx * wd.nz;
  const wdRaw = new Int16Array(wdCount);
  const wdPacked = new Uint8Array(wdCount * 4);
  for (let i = 0; i < wdCount; i++) {
    const raw = dv.getInt16(i * 2, true);
    wdRaw[i] = raw;
    packInt16ToRgBytes(raw, wdPacked, i * 4);
  }
  const depthTex = createPackedDataTexture(wdPacked, wd.nx, wd.nz);

  // Helper to pre-seed higher-LOD packed seabed textures from water_depth_grid.bin
  // so shoreline precision is immediately coherent while LOD1/LOD2 stream in.
  function sampleFallbackRaw(x: number, z: number): number {
    const u = Math.max(0, Math.min(1, (x - wd.bounds.xMin) / (wd.bounds.xMax - wd.bounds.xMin)));
    const v = Math.max(0, Math.min(1, (z - wd.bounds.zMin) / (wd.bounds.zMax - wd.bounds.zMin)));
    const fx = u * (wd.nx - 1);
    const fz = v * (wd.nz - 1);
    const ix = Math.min(wd.nx - 2, Math.floor(fx));
    const iz = Math.min(wd.nz - 2, Math.floor(fz));
    const tx = fx - ix;
    const tz = fz - iz;
    const i00 = wdRaw[iz * wd.nx + ix];
    const i10 = wdRaw[iz * wd.nx + ix + 1];
    const i01 = wdRaw[(iz + 1) * wd.nx + ix];
    const i11 = wdRaw[(iz + 1) * wd.nx + ix + 1];
    return (i00 * (1 - tx) + i10 * tx) * (1 - tz) + (i01 * (1 - tx) + i11 * tx) * tz;
  }

  const l1 = manifest.lods.lod1;
  const l1W = (l1.nx - 1) * l1.cols + 1; // 513
  const l1H = (l1.nz - 1) * l1.rows + 1; // 385
  const l1Data = new Uint8Array(l1W * l1H * 4);
  for (let r = 0; r < l1H; r++) {
    const z = l1.bounds.zMin + r * l1.dz;
    for (let c = 0; c < l1W; c++) {
      const x = l1.bounds.xMin + c * l1.dx;
      packInt16ToRgBytes(sampleFallbackRaw(x, z), l1Data, (r * l1W + c) * 4);
    }
  }
  const lod1DepthTex = createPackedDataTexture(l1Data, l1W, l1H);

  const l2 = manifest.lods.lod2;
  const l2W = (l2.nx - 1) * l2.cols + 1; // 641
  const l2H = (l2.nz - 1) * l2.rows + 1; // 481
  const l2Data = new Uint8Array(l2W * l2H * 4);
  for (let r = 0; r < l2H; r++) {
    const z = l2.bounds.zMin + r * l2.dz;
    for (let c = 0; c < l2W; c++) {
      const x = l2.bounds.xMin + c * l2.dx;
      packInt16ToRgBytes(sampleFallbackRaw(x, z), l2Data, (r * l2W + c) * 4);
    }
  }
  const lod2DepthTex = createPackedDataTexture(l2Data, l2W, l2H);

  // Default 1x1 white flood mask + 512x384 dual-grid minReach textures
  const defaultFloodTex = new THREE.DataTexture(
    new Uint8Array([255, 255, 255, 255]),
    1,
    1,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  defaultFloodTex.needsUpdate = true;

  const REACH_W = 512;
  const REACH_H = 384;
  const reachTownBytes = new Uint8Array(REACH_W * REACH_H * 4);
  const reachCoreBytes = new Uint8Array(REACH_W * REACH_H * 4);
  const reachTownTex = createPackedDataTexture(reachTownBytes, REACH_W, REACH_H);
  const reachCoreTex = createPackedDataTexture(reachCoreBytes, REACH_W, REACH_H);

  let shelterW = 256;
  let shelterH = 256;
  let shelterBytes = new Uint8Array(shelterW * shelterH * 4);
  shelterBytes.fill(255);
  let waveShelterTex = new THREE.DataTexture(
    shelterBytes,
    shelterW,
    shelterH,
    THREE.RGBAFormat,
    THREE.UnsignedByteType
  );
  waveShelterTex.flipY = false;
  waveShelterTex.wrapS = THREE.ClampToEdgeWrapping;
  waveShelterTex.wrapT = THREE.ClampToEdgeWrapping;
  waveShelterTex.minFilter = THREE.LinearFilter;
  waveShelterTex.magFilter = THREE.LinearFilter;
  waveShelterTex.generateMipmaps = false;
  waveShelterTex.needsUpdate = true;

  const uniforms = {
    uTime: { value: 0 },
    uWaterLevel: { value: 4.35 },
    uOpacity: { value: 0.72 },
    uWindDir: { value: new THREE.Vector2(0.707, 0.707) },
    uWindSpeed: { value: 6.0 },
    uSunDir: { value: new THREE.Vector3(0.4, 0.7, 0.5).normalize() },
    uSunColor: { value: new THREE.Color(0xfff7ed) },
    uSunIntensity: { value: 3.1 },
    uZenithColor: { value: new THREE.Color(0x38bdf8) },
    uHorizonColor: { value: new THREE.Color(0x8ecbf7) },
    uFogColor: { value: new THREE.Color(0x8ecbf7) },
    uFogDensity: { value: 0.000022 },
    uWaterTint: { value: new THREE.Color(0xffffff) },
    uDayFactor: { value: 1.0 },
    uFloodMaskTex: { value: defaultFloodTex as THREE.Texture },
    uUseFloodMask: { value: 0.0 },

    uReachTownTex: { value: reachTownTex },
    uReachTownSize: { value: new THREE.Vector2(REACH_W, REACH_H) },
    uReachTownMin: { value: new THREE.Vector2(-20000, -14000) },
    uReachTownMax: { value: new THREE.Vector2(12000, 10000) },
    uReachTownSpan: { value: new THREE.Vector2(32000, 24000) },

    uReachCoreTex: { value: reachCoreTex },
    uReachCoreSize: { value: new THREE.Vector2(REACH_W, REACH_H) },
    uReachCoreMin: { value: new THREE.Vector2(-8000, -6000) },
    uReachCoreMax: { value: new THREE.Vector2(8000, 6000) },
    uReachCoreSpan: { value: new THREE.Vector2(16000, 12000) },
    uHasReachGrids: { value: 0.0 },

    uWaveShelterTex: { value: waveShelterTex },
    uWaveShelterMin: { value: new THREE.Vector2(-10000, -4000) },
    uWaveShelterSize: { value: new THREE.Vector2(18000, 18000) },
    uHasWaveShelter: { value: 0.0 },

    uDepthTex: { value: depthTex },
    uDepthTexSize: { value: new THREE.Vector2(wd.nx, wd.nz) },
    uDepthMin: { value: new THREE.Vector2(wd.bounds.xMin, wd.bounds.zMin) },
    uDepthSize: {
      value: new THREE.Vector2(
        wd.bounds.xMax - wd.bounds.xMin,
        wd.bounds.zMax - wd.bounds.zMin
      ),
    },

    uLod1DepthTex: { value: lod1DepthTex },
    uLod1TexSize: { value: new THREE.Vector2(l1W, l1H) },
    uLod1Min: { value: new THREE.Vector2(l1.bounds.xMin, l1.bounds.zMin) },
    uLod1Max: { value: new THREE.Vector2(l1.bounds.xMax, l1.bounds.zMax) },
    uLod1Size: {
      value: new THREE.Vector2(
        l1.bounds.xMax - l1.bounds.xMin,
        l1.bounds.zMax - l1.bounds.zMin
      ),
    },
    uHasLod1: { value: 1.0 },

    uLod2DepthTex: { value: lod2DepthTex },
    uLod2TexSize: { value: new THREE.Vector2(l2W, l2H) },
    uLod2Min: { value: new THREE.Vector2(l2.bounds.xMin, l2.bounds.zMin) },
    uLod2Max: { value: new THREE.Vector2(l2.bounds.xMax, l2.bounds.zMax) },
    uLod2Size: {
      value: new THREE.Vector2(
        l2.bounds.xMax - l2.bounds.xMin,
        l2.bounds.zMax - l2.bounds.zMin
      ),
    },
    uHasLod2: { value: 1.0 },
  };

  const material = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: WATER_FRAGMENT_SHADER,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    side: THREE.DoubleSide,
    toneMapped: true,
  });

  const geo = buildRadiallyConcentratedWaterGeometry(wd.bounds);
  const mesh = new THREE.Mesh(geo, material);
  mesh.name = "provincetown-ocean-water";
  mesh.renderOrder = 1;
  mesh.frustumCulled = false;
  mesh.userData.noExport = true;
  sceneCtx.scene.add(mesh);

  const scaleInv = 1.0 / manifest.conventions.heightmapBinary.scaleFt;
  const offsetFt = manifest.conventions.heightmapBinary.offsetFt;

  function ingestTerrainTile(info: LoadedTileInfo): void {
    if (info.lod === "lod0") return;
    const isL2 = info.lod === "lod2";
    const targetData = isL2 ? l2Data : l1Data;
    const targetTex = isL2 ? lod2DepthTex : lod1DepthTex;
    const totalW = isL2 ? l2W : l1W;
    const nx = info.lodMeta.nx;
    const nz = info.lodMeta.nz;
    const colOff = info.meta.col * (nx - 1);
    const rowOff = info.meta.row * (nz - 1);

    for (let r = 0; r < nz; r++) {
      const dstRow = rowOff + r;
      for (let c = 0; c < nx; c++) {
        const dstCol = colOff + c;
        const elev = info.elevFt[r * nx + c];
        const raw = (elev - offsetFt) * scaleInv;
        packInt16ToRgBytes(raw, targetData, (dstRow * totalW + dstCol) * 4);
      }
    }
    targetTex.needsUpdate = true;
  }

  return {
    mesh,
    material,
    setWaterLevel(navd88Ft: number) {
      uniforms.uWaterLevel.value = navd88Ft;
    },
    setOpacity(opacity: number) {
      uniforms.uOpacity.value = opacity;
    },
    setSun(dirTowardSun: THREE.Vector3, sunColor: THREE.Color, sunIntensity: number) {
      uniforms.uSunDir.value.copy(dirTowardSun).normalize();
      uniforms.uSunColor.value.copy(sunColor);
      uniforms.uSunIntensity.value = sunIntensity;
    },
    setEnvironment(params) {
      uniforms.uZenithColor.value.copy(params.zenithColor);
      uniforms.uHorizonColor.value.copy(params.horizonColor);
      uniforms.uFogColor.value.copy(params.fogColor);
      uniforms.uFogDensity.value = params.fogDensity;
      uniforms.uWaterTint.value.copy(params.waterTint);
      uniforms.uDayFactor.value = params.dayFactor;
    },
    setWind(windDirDeg: number, windKt: number, timeSec: number) {
      const [wx, wz] = azDegToTownXZ(windDirDeg + 180);
      uniforms.uWindDir.value.set(wx, wz);
      uniforms.uWindSpeed.value = windKt;
      uniforms.uTime.value = timeSec;
    },
    ingestTerrainTile,
    setFloodMaskTexture(tex: THREE.Texture | null) {
      if (tex) {
        uniforms.uFloodMaskTex.value = tex;
        uniforms.uHasReachGrids.value = 0.0;
        uniforms.uUseFloodMask.value = 1.0;
      } else {
        uniforms.uFloodMaskTex.value = defaultFloodTex;
        if (uniforms.uHasReachGrids.value < 0.5) {
          uniforms.uUseFloodMask.value = 0.0;
        }
      }
    },
    setMinReachGrids(
      townRawI16: Int16Array | null,
      coreRawI16: Int16Array | null,
      gridConfig?: {
        townBounds?: TerrainBounds;
        coreBounds?: TerrainBounds;
        nx?: number;
        nz?: number;
      }
    ) {
      if (!townRawI16 || !coreRawI16) {
        uniforms.uHasReachGrids.value = 0.0;
        uniforms.uUseFloodMask.value = 0.0;
        return;
      }
      if (gridConfig?.townBounds) {
        const tb = gridConfig.townBounds;
        uniforms.uReachTownMin.value.set(tb.xMin, tb.zMin);
        uniforms.uReachTownMax.value.set(tb.xMax, tb.zMax);
        uniforms.uReachTownSpan.value.set(tb.xMax - tb.xMin, tb.zMax - tb.zMin);
      }
      if (gridConfig?.coreBounds) {
        const cb = gridConfig.coreBounds;
        uniforms.uReachCoreMin.value.set(cb.xMin, cb.zMin);
        uniforms.uReachCoreMax.value.set(cb.xMax, cb.zMax);
        uniforms.uReachCoreSpan.value.set(cb.xMax - cb.xMin, cb.zMax - cb.zMin);
      }
      const expected = REACH_W * REACH_H;
      const n = Math.min(expected, townRawI16.length, coreRawI16.length);
      for (let i = 0; i < n; i++) {
        const rT = townRawI16[i];
        const uT = ((rT < -32768 ? -32768 : rT > 32767 ? 32767 : rT) + 32768) & 0xffff;
        const o = i * 4;
        reachTownBytes[o] = (uT >> 8) & 0xff;
        reachTownBytes[o + 1] = uT & 0xff;
        reachTownBytes[o + 2] = 255;
        reachTownBytes[o + 3] = 255;

        const rC = coreRawI16[i];
        const uC = ((rC < -32768 ? -32768 : rC > 32767 ? 32767 : rC) + 32768) & 0xffff;
        reachCoreBytes[o] = (uC >> 8) & 0xff;
        reachCoreBytes[o + 1] = uC & 0xff;
        reachCoreBytes[o + 2] = 255;
        reachCoreBytes[o + 3] = 255;
      }
      reachTownTex.needsUpdate = true;
      reachCoreTex.needsUpdate = true;
      uniforms.uHasReachGrids.value = 1.0;
      uniforms.uUseFloodMask.value = 1.0;
    },
    setFloodMaskEnabled(enabled: boolean) {
      uniforms.uUseFloodMask.value = enabled ? 1.0 : 0.0;
    },
    setWaveShelterGrid(
      shelter01: Float32Array | Uint8Array | null,
      bounds?: TerrainBounds,
      nx = 256,
      nz = 256
    ) {
      if (!shelter01) {
        uniforms.uHasWaveShelter.value = 0.0;
        return;
      }
      if (nx !== shelterW || nz !== shelterH) {
        shelterW = nx;
        shelterH = nz;
        shelterBytes = new Uint8Array(nx * nz * 4);
        waveShelterTex.dispose();
        waveShelterTex = new THREE.DataTexture(
          shelterBytes,
          nx,
          nz,
          THREE.RGBAFormat,
          THREE.UnsignedByteType
        );
        waveShelterTex.flipY = false;
        waveShelterTex.wrapS = THREE.ClampToEdgeWrapping;
        waveShelterTex.wrapT = THREE.ClampToEdgeWrapping;
        waveShelterTex.minFilter = THREE.LinearFilter;
        waveShelterTex.magFilter = THREE.LinearFilter;
        waveShelterTex.generateMipmaps = false;
        uniforms.uWaveShelterTex.value = waveShelterTex;
      }
      if (bounds) {
        uniforms.uWaveShelterMin.value.set(bounds.xMin, bounds.zMin);
        uniforms.uWaveShelterSize.value.set(
          bounds.xMax - bounds.xMin,
          bounds.zMax - bounds.zMin
        );
      }
      const isFloat = shelter01 instanceof Float32Array;
      const count = Math.min(shelterW * shelterH, shelter01.length);
      for (let i = 0; i < count; i++) {
        const v = isFloat
          ? Math.max(0, Math.min(255, Math.round(shelter01[i] * 255)))
          : shelter01[i];
        const o = i * 4;
        shelterBytes[o] = v;
        shelterBytes[o + 1] = v;
        shelterBytes[o + 2] = v;
        shelterBytes[o + 3] = 255;
      }
      waveShelterTex.needsUpdate = true;
      uniforms.uHasWaveShelter.value = 1.0;
    },
    getSeabedUniforms() {
      return {
        uDepthTex: uniforms.uDepthTex,
        uDepthTexSize: uniforms.uDepthTexSize,
        uDepthMin: uniforms.uDepthMin,
        uDepthSize: uniforms.uDepthSize,
        uLod1DepthTex: uniforms.uLod1DepthTex,
        uLod1TexSize: uniforms.uLod1TexSize,
        uLod1Min: uniforms.uLod1Min,
        uLod1Max: uniforms.uLod1Max,
        uLod1Size: uniforms.uLod1Size,
        uHasLod1: uniforms.uHasLod1,
        uLod2DepthTex: uniforms.uLod2DepthTex,
        uLod2TexSize: uniforms.uLod2TexSize,
        uLod2Min: uniforms.uLod2Min,
        uLod2Max: uniforms.uLod2Max,
        uLod2Size: uniforms.uLod2Size,
        uHasLod2: uniforms.uHasLod2,
        uFogColor: uniforms.uFogColor,
        uFogDensity: uniforms.uFogDensity,
      };
    },
  };
}
