import * as THREE from "three";
import {
  NAVD88_IN_MLW,
  azDegToTownXZ,
  pierLocalToTown,
} from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { PierTextures } from "../core/textures";
import type { EnvState, WeatherKind } from "../core/types";
import type { MacMillanPierBuild } from "../pier/buildMacMillanPier";

export const PIER_LAT = 42.0497;
export const PIER_LON = -70.1822;

const PVHM3_URL = "https://api.water.noaa.gov/nwps/v1/gauges/PVHM3";
const OPEN_METEO_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=42.0497&longitude=-70.1822" +
  "&current=temperature_2m,apparent_temperature,relative_humidity_2m,is_day,precipitation,rain,showers,snowfall,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility" +
  "&temperature_unit=fahrenheit&wind_speed_unit=kn&timezone=America%2FNew_York";

export const WEATHER_LABELS: Record<WeatherKind, string> = {
  clear: "Clear",
  partly_cloudy: "Partly Cloudy",
  overcast: "Overcast",
  fog: "Harbor Fog",
  rain: "Rain",
  snow: "Snow",
};

export const DEFAULT_WIND_BY_WEATHER: Record<WeatherKind, number> = {
  clear: 6,
  partly_cloudy: 9,
  overcast: 12,
  fog: 5,
  rain: 18,
  snow: 14,
};

export interface SolarPosition {
  altDeg: number;
  azDeg: number;
  sunriseHr: number;
  sunsetHr: number;
  tzAbbr: string;
  doy: number;
}

export interface PtownTimeParts {
  year: number;
  month: number;
  day: number;
  hourFloat: number;
  isoDate: string;
  tzAbbr: string;
}

export function getPtownNowParts(): PtownTimeParts {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || "";
  const y = parseInt(get("year"), 10);
  const m = parseInt(get("month"), 10);
  const d = parseInt(get("day"), 10);
  let hr = parseInt(get("hour"), 10);
  if (hr === 24) hr = 0;
  const min = parseInt(get("minute"), 10);
  const tzAbbr = get("timeZoneName") || "ET";
  return {
    year: y,
    month: m,
    day: d,
    hourFloat: hr + min / 60,
    isoDate: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    tzAbbr,
  };
}

function getEasternOffsetHours(
  y: number,
  m: number,
  d: number
): { offsetHrs: number; tzAbbr: string } {
  const probe = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).formatToParts(probe);
  const hrNy = parseInt(parts.find((p) => p.type === "hour")?.value || "7", 10);
  const tzAbbr = parts.find((p) => p.type === "timeZoneName")?.value || "EST";
  return { offsetHrs: hrNy - 12, tzAbbr };
}

export function dateToDoy(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number);
  const t0 = Date.UTC(y, 0, 0);
  const t1 = Date.UTC(y, m - 1, d);
  return Math.max(1, Math.min(365, Math.round((t1 - t0) / 86400000)));
}

export function doyToIso(year: number, doy: number): string {
  const dt = new Date(Date.UTC(year, 0, doy));
  return dt.toISOString().slice(0, 10);
}

export function fmtClockHr(hrFloat: number): string {
  const wrapped = ((hrFloat % 24) + 24) % 24;
  let h = Math.floor(wrapped);
  let m = Math.round((wrapped - h) * 60);
  if (m === 60) {
    m = 0;
    h = (h + 1) % 24;
  }
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function degToCompass(deg: number): string {
  const dirs = [
    "N",
    "NNE",
    "NE",
    "ENE",
    "E",
    "ESE",
    "SE",
    "SSE",
    "S",
    "SSW",
    "SW",
    "WSW",
    "W",
    "WNW",
    "NW",
    "NNW",
  ];
  return dirs[Math.round((((deg % 360) + 360) % 360) / 22.5) % 16];
}

export function computeSolarPosition(isoDate: string, clockHour: number): SolarPosition {
  const [y, m, d] = isoDate.split("-").map(Number);
  const doy = dateToDoy(isoDate);
  const { offsetHrs, tzAbbr } = getEasternOffsetHours(y, m, d);
  const gamma = ((2 * Math.PI) / 365) * (doy - 1 + (clockHour - 12) / 24);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  const lat = (PIER_LAT * Math.PI) / 180;
  const tst =
    (((clockHour * 60 + eqTime + 4 * PIER_LON - 60 * offsetHrs) % 1440) + 1440) %
    1440;
  const ha = ((tst / 4 - 180) * Math.PI) / 180;
  const cosZen = Math.max(
    -1,
    Math.min(
      1,
      Math.sin(lat) * Math.sin(decl) +
        Math.cos(lat) * Math.cos(decl) * Math.cos(ha)
    )
  );
  const zen = Math.acos(cosZen);
  const altDeg = 90 - (zen * 180) / Math.PI;
  const q =
    (Math.acos(
      Math.max(
        -1,
        Math.min(
          1,
          (Math.sin(lat) * cosZen - Math.sin(decl)) /
            (Math.cos(lat) * Math.sin(zen) + 1e-9)
        )
      )
    ) *
      180) /
    Math.PI;
  const azDeg = ha > 0 ? (180 + q) % 360 : (180 - q + 360) % 360;

  const cosHa0 = Math.max(
    -1,
    Math.min(
      1,
      Math.cos((90.833 * Math.PI) / 180) / (Math.cos(lat) * Math.cos(decl)) -
        Math.tan(lat) * Math.tan(decl)
    )
  );
  const ha0Deg = (Math.acos(cosHa0) * 180) / Math.PI;
  const noonMin = 720 - 4 * PIER_LON - eqTime + 60 * offsetHrs;
  const sunriseHr = (noonMin - 4 * ha0Deg) / 60;
  const sunsetHr = (noonMin + 4 * ha0Deg) / 60;

  return { altDeg, azDeg, sunriseHr, sunsetHr, tzAbbr, doy };
}

function markNoExport<T extends THREE.Object3D>(obj: T): T {
  obj.traverse((node) => {
    node.userData.noExport = true;
  });
  return obj;
}

async function fetchJsonWithTimeout(url: string, ms = 12000): Promise<unknown> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

function mapWmoToWeather(
  code: number,
  rainMm: number,
  snowCm: number,
  cloudPct: number,
  visM: number
): WeatherKind {
  if ((snowCm && snowCm > 0) || [71, 73, 75, 77, 85, 86].includes(code)) return "snow";
  if (
    (rainMm && rainMm > 0) ||
    [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99].includes(code)
  )
    return "rain";
  if ([45, 48].includes(code) || (Number.isFinite(visM) && visM < 1800)) return "fog";
  if (code === 3 || cloudPct >= 80) return "overcast";
  if (code === 2 || code === 1 || cloudPct >= 28) return "partly_cloudy";
  return "clear";
}

function wmoDescription(code: number): string {
  const map: Record<number, string> = {
    0: "Clear",
    1: "Mainly Clear",
    2: "Partly Cloudy",
    3: "Overcast",
    45: "Fog",
    48: "Rime Fog",
    51: "Light Drizzle",
    53: "Drizzle",
    55: "Dense Drizzle",
    61: "Light Rain",
    63: "Rain",
    65: "Heavy Rain",
    71: "Light Snow",
    73: "Snow",
    75: "Heavy Snow",
    80: "Rain Showers",
    81: "Showers",
    85: "Snow Showers",
    95: "Thunderstorm",
  };
  return (
    map[code] ||
    WEATHER_LABELS[mapWmoToWeather(code, 0, 0, 50, 10000)] ||
    "Clear"
  );
}

function fmtEasternStamp(isoStr: string): string {
  const t = Date.parse(isoStr);
  if (!Number.isFinite(t)) return "--";
  return new Date(t).toLocaleString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

export interface EnvironmentController {
  state: EnvState;
  applyEnvironment: () => void;
  applySun: (hour: number) => void;
  applyDateIso: (iso: string) => void;
  applyWeather: (
    wx: WeatherKind,
    customWindKt?: number | null,
    customWindDeg?: number | null
  ) => void;
  setLivePinned: (pin: boolean) => void;
  refreshLiveConditions: () => Promise<void>;
  syncLiveClockOnly: () => void;
  isLivePinned: () => boolean;
  updateFrame: (dt: number, tSec: number) => void;
}

export interface EnvironmentCallbacks {
  onLiveTideNAVD88: (waterLevelNAVD88: number, labelName: string) => void;
}

export function createEnvironment(
  sceneCtx: SceneContext,
  pier: MacMillanPierBuild,
  textures: PierTextures,
  callbacks: EnvironmentCallbacks
): EnvironmentController {
  const { scene, hemiLight } = sceneCtx;
  const initPtown = getPtownNowParts();

  const state: EnvState = {
    hour: 10.5,
    isoDate: initPtown.isoDate,
    weather: "clear",
    windKt: 6,
    windDirDeg: 225,
    windCustom: false,
  };

  // Sun / Moon sky sphere
  const skyDiscMat = new THREE.MeshBasicMaterial({ color: 0xfffbeb, fog: false });
  const skyDiscMesh = markNoExport(
    new THREE.Mesh(new THREE.SphereGeometry(42, 16, 12), skyDiscMat)
  );
  scene.add(skyDiscMesh);

  // Soft procedural cloud deck centered around Town/Pier harbor frame
  const cloudGroup = new THREE.Group();
  const cloudMat = new THREE.MeshBasicMaterial({
    map: textures.cloud,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: THREE.DoubleSide,
    fog: false,
  });
  const cloudPlanes: Array<{ mesh: THREE.Mesh; speed: number }> = [];
  for (let i = 0; i < 22; i++) {
    const cw = 360 + (i % 4) * 140;
    const cm = new THREE.Mesh(new THREE.PlaneGeometry(cw, cw * 0.72), cloudMat);
    cm.rotation.x = Math.PI / 2;
    const baseX = -850 + ((i * 237) % 2500);
    const baseZ = -1050 + ((i * 389) % 2400);
    const baseY = 660 + (i % 5) * 45;
    cm.position.set(baseX, baseY, baseZ);
    cloudPlanes.push({ mesh: cm, speed: 0.4 + (i % 3) * 0.25 });
    cloudGroup.add(cm);
  }
  markNoExport(cloudGroup);
  scene.add(cloudGroup);

  // 3D Rain / Snow precipitation particle system
  const PRECIP_COUNT = 1800;
  const precipPos = new Float32Array(PRECIP_COUNT * 3);
  const precipVel = new Float32Array(PRECIP_COUNT);
  for (let i = 0; i < PRECIP_COUNT; i++) {
    precipPos[i * 3] = -800 + Math.random() * 2500;
    precipPos[i * 3 + 1] = Math.random() * 480;
    precipPos[i * 3 + 2] = -1100 + Math.random() * 2450;
    precipVel[i] = 0.75 + Math.random() * 0.5;
  }
  const precipGeo = new THREE.BufferGeometry();
  precipGeo.setAttribute("position", new THREE.BufferAttribute(precipPos, 3));
  const precipMat = new THREE.PointsMaterial({
    color: 0xcbe7ff,
    size: 3.0,
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
  });
  const precipPoints = markNoExport(new THREE.Points(precipGeo, precipMat));
  precipPoints.visible = false;
  scene.add(precipPoints);

  const pierCenterTown = new THREE.Vector3(...pierLocalToTown(140, 10, 750));
  const sunDirVec = new THREE.Vector3();
  const sunColor = new THREE.Color();

  function applyEnvironment(): void {
    const sol = computeSolarPosition(state.isoDate, state.hour);
    const alt = sol.altDeg;
    const [dx, dz] = azDegToTownXZ(sol.azDeg);
    const altClampedRad = (Math.max(4, alt) * Math.PI) / 180;

    sunDirVec
      .set(
        Math.cos(altClampedRad) * dx,
        Math.sin(altClampedRad),
        Math.cos(altClampedRad) * dz
      )
      .normalize();

    const sunLabelEl = document.getElementById("sun-label");
    if (sunLabelEl) sunLabelEl.textContent = `${fmtClockHr(state.hour)} ${sol.tzAbbr}`;
    const solarInfoEl = document.getElementById("solar-info");
    if (solarInfoEl) {
      solarInfoEl.textContent = `Sun ${alt >= 0 ? "+" : ""}${alt.toFixed(0)}° · Rise ${fmtClockHr(sol.sunriseHr)} · Set ${fmtClockHr(sol.sunsetHr)}`;
    }
    let phaseTxt = "Daylight";
    if (alt < -6) phaseTxt = "Night";
    else if (alt < 2) phaseTxt = state.hour < 12 ? "Dawn Twilight" : "Dusk Twilight";
    else if (alt < 16) phaseTxt = state.hour < 12 ? "Golden Morning" : "Golden Hour";
    else if (Math.abs(state.hour - 12) < 1.5) phaseTxt = "Solar Noon";

    const todEl = document.getElementById("tod-phase");
    if (todEl) todEl.textContent = phaseTxt;
    const windEl = document.getElementById("wind-label");
    if (windEl) {
      windEl.textContent = `${WEATHER_LABELS[state.weather] || "Clear"} · ${Math.round(state.windKt)} kt ${degToCompass(state.windDirDeg)}`;
    }

    const dayF = Math.max(0, Math.min(1, (alt + 5) / 35));
    const goldenF = Math.max(0, 1 - Math.abs(alt - 5) / 11);

    const sky = new THREE.Color(0x071120);
    const daySky = new THREE.Color(0x8ecbf7).lerp(
      new THREE.Color(0x38bdf8),
      dayF * 0.25
    );
    sky.lerp(daySky, dayF);
    if (
      goldenF > 0 &&
      (state.weather === "clear" || state.weather === "partly_cloudy")
    ) {
      sky.lerp(new THREE.Color(0xf97316), goldenF * 0.38);
    }

    let fogDensity = 0.00016;
    let sunGain = 1.0;
    let hemiGain = 1.0;
    let cloudOp = 0.0;
    let cloudTint = 0xffffff;
    let waterHex = 0x0b4f6c;

    switch (state.weather) {
      case "partly_cloudy":
        sky.lerp(new THREE.Color(0x94a3b8), 0.16 * dayF);
        fogDensity = 0.0002;
        sunGain = 0.85;
        hemiGain = 0.96;
        cloudOp = 0.34;
        break;
      case "overcast":
        sky.lerp(new THREE.Color(dayF > 0.15 ? 0x64748b : 0x0f172a), 0.62);
        fogDensity = 0.0003;
        sunGain = 0.42;
        hemiGain = 0.85;
        cloudOp = 0.78;
        cloudTint = 0xcbd5e1;
        waterHex = 0x164254;
        break;
      case "fog":
        sky.lerp(new THREE.Color(dayF > 0.15 ? 0xb4c2ce : 0x1e293b), 0.82);
        fogDensity = 0.00095;
        sunGain = 0.3;
        hemiGain = 0.82;
        cloudOp = 0.55;
        cloudTint = 0xdde5ed;
        waterHex = 0x2b5563;
        break;
      case "rain":
        sky.lerp(new THREE.Color(dayF > 0.15 ? 0x475569 : 0x0b1322), 0.76);
        fogDensity = 0.00046;
        sunGain = 0.3;
        hemiGain = 0.72;
        cloudOp = 0.86;
        cloudTint = 0x94a3b8;
        waterHex = 0x0d3647;
        break;
      case "snow":
        sky.lerp(new THREE.Color(dayF > 0.15 ? 0x94a3b8 : 0x162033), 0.74);
        fogDensity = 0.00055;
        sunGain = 0.36;
        hemiGain = 0.88;
        cloudOp = 0.82;
        cloudTint = 0xe2e8f0;
        waterHex = 0x144156;
        break;
    }

    if (scene.background instanceof THREE.Color) {
      scene.background.copy(sky);
    }
    if (scene.fog instanceof THREE.FogExp2) {
      scene.fog.color.copy(sky);
      scene.fog.density = fogDensity;
    }

    // Three r174 physically-based irradiance scaling (PI factor vs legacy r128)
    const baseSun = (0.22 + Math.pow(dayF, 0.75) * 1.28) * 2.4;
    const sunIntensity = baseSun * sunGain;
    sunColor.setHex(0xfff7ed).lerp(new THREE.Color(0xfdba74), goldenF * 0.55);
    sceneCtx.setSun(sunDirVec, sunColor, sunIntensity, 1400);

    hemiLight.intensity = (0.34 + dayF * 0.46) * hemiGain * 2.2;
    pier.waterMat.color.setHex(waterHex).multiplyScalar(0.35 + 0.65 * dayF);

    // Night high-mast floodlights
    const nightBoost = Math.max(0, Math.min(1, (2 - alt) / 6));
    pier.nightLights.forEach((l) => {
      l.intensity = nightBoost * 1400;
    });

    if (
      alt > -1 &&
      (state.weather === "clear" || state.weather === "partly_cloudy")
    ) {
      skyDiscMesh.visible = true;
      const dDist = 3100;
      const altDiscRad = (Math.max(1, alt) * Math.PI) / 180;
      skyDiscMesh.position.set(
        pierCenterTown.x + dDist * Math.cos(altDiscRad) * dx,
        pierCenterTown.y + dDist * Math.sin(altDiscRad),
        pierCenterTown.z + dDist * Math.cos(altDiscRad) * dz
      );
      skyDiscMat.color
        .setHex(0xfffbeb)
        .lerp(new THREE.Color(0xfb923c), goldenF * 0.65);
    } else {
      skyDiscMesh.visible = false;
    }

    cloudMat.opacity = cloudOp * (0.35 + 0.65 * dayF);
    cloudMat.color.setHex(cloudTint);
    cloudGroup.visible = cloudOp > 0.01;

    if (state.weather === "rain") {
      precipPoints.visible = true;
      precipMat.color.setHex(0xcbe7ff);
      precipMat.size = 2.6;
      precipMat.opacity = 0.72;
    } else if (state.weather === "snow") {
      precipPoints.visible = true;
      precipMat.color.setHex(0xf8fafc);
      precipMat.size = 4.6;
      precipMat.opacity = 0.88;
    } else {
      precipPoints.visible = false;
    }
  }

  function applySun(hour: number): void {
    state.hour = Math.max(0, Math.min(23.75, hour));
    const slider = document.getElementById("sun-slider") as HTMLInputElement | null;
    if (slider) slider.value = String(state.hour);
    applyEnvironment();
  }

  function applyDateIso(iso: string): void {
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
    state.isoDate = iso;
    const picker = document.getElementById("date-picker") as HTMLInputElement | null;
    if (picker) picker.value = iso;
    const doySlider = document.getElementById("doy-slider") as HTMLInputElement | null;
    if (doySlider) doySlider.value = String(dateToDoy(iso));
    applyEnvironment();
  }

  function applyWeather(
    wx: WeatherKind,
    customWindKt: number | null = null,
    customWindDeg: number | null = null
  ): void {
    state.weather = wx;
    if (customWindKt !== null && Number.isFinite(customWindKt)) {
      state.windKt = customWindKt;
      state.windCustom = true;
    } else if (!state.windCustom) {
      state.windKt = DEFAULT_WIND_BY_WEATHER[wx] || 8;
    }
    if (customWindDeg !== null && Number.isFinite(customWindDeg)) {
      state.windDirDeg = customWindDeg;
    }
    document
      .querySelectorAll<HTMLElement>("#weather-grid .mini-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset.weather === wx));
    applyEnvironment();
  }

  let livePinned = false;
  let liveRefreshTimer: number | null = null;
  let liveClockTimer: number | null = null;
  let liveFetchSeq = 0;

  function syncLiveClockOnly(): void {
    const pt = getPtownNowParts();
    applyDateIso(pt.isoDate);
    applySun(pt.hourFloat);
    document
      .querySelectorAll<HTMLElement>("#tod-presets .mini-btn, #season-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    const liveClock = document.getElementById("live-clock");
    if (liveClock) {
      liveClock.textContent = `${pt.isoDate} ${fmtClockHr(pt.hourFloat)} ${pt.tzAbbr}`;
    }
  }

  async function refreshLiveConditions(): Promise<void> {
    const seq = ++liveFetchSeq;
    const tideOut = document.getElementById("live-tide-readout");
    const wxOut = document.getElementById("live-wx-readout");
    if (tideOut) tideOut.textContent = "Querying PVHM3…";
    if (wxOut) wxOut.textContent = "Querying harbor wx…";

    const [gaugeRes, stageRes, wxRes] = await Promise.allSettled([
      fetchJsonWithTimeout(PVHM3_URL),
      fetchJsonWithTimeout(`${PVHM3_URL}/stageflow`, 7000),
      fetchJsonWithTimeout(OPEN_METEO_URL),
    ]);
    if (!livePinned || seq !== liveFetchSeq) return;

    interface GaugeResponse {
      status?: { observed?: { primary?: unknown; validTime?: string } };
      datums?: { vertical?: { value?: Array<{ abbrev?: string; value?: unknown }> } };
    }
    interface StageResponse {
      observed?: { data?: Array<{ primary?: unknown }> };
    }
    interface OpenMeteoResponse {
      current?: {
        weather_code: number;
        rain: number;
        snowfall: number;
        cloud_cover: number;
        visibility: number;
        wind_speed_10m: number;
        wind_gusts_10m: number;
        wind_direction_10m: number;
        temperature_2m: number;
      };
    }

    if (
      gaugeRes.status === "fulfilled" &&
      (gaugeRes.value as GaugeResponse)?.status?.observed
    ) {
      const g = gaugeRes.value as GaugeResponse;
      const obs = g.status!.observed!;
      const mllwVal = Number(obs.primary);
      const datums = g.datums?.vertical?.value || [];
      const mlwEntry = datums.find(
        (d) => String(d.abbrev || "").replace("*", "") === "MLW"
      );
      const mlwOffset =
        mlwEntry && Number.isFinite(Number(mlwEntry.value))
          ? Number(mlwEntry.value)
          : -0.328;

      if (Number.isFinite(mllwVal) && mllwVal > -50) {
        // Canonical NAVD88 conversion: mllw + mlwOffset - 4.95 (= mllw - 5.28)
        const valNAVD88 = mllwVal + mlwOffset - NAVD88_IN_MLW;
        let trendTxt = "";
        if (
          stageRes.status === "fulfilled" &&
          Array.isArray((stageRes.value as StageResponse)?.observed?.data)
        ) {
          const validPts = (stageRes.value as StageResponse).observed!.data!.filter(
            (p) => Number.isFinite(Number(p.primary)) && Number(p.primary) > -50
          );
          if (validPts.length >= 6) {
            const pLast = Number(validPts[validPts.length - 1].primary);
            const pPrev = Number(
              validPts[Math.max(0, validPts.length - 6)].primary
            );
            const diff = pLast - pPrev;
            trendTxt = diff > 0.06 ? " ↗" : diff < -0.06 ? " ↘" : " →";
          }
        }
        document
          .querySelectorAll(".tide-presets .mini-btn")
          .forEach((b) => b.classList.remove("active"));
        callbacks.onLiveTideNAVD88(valNAVD88, "LIVE · PVHM3");
        if (tideOut) {
          tideOut.textContent = `${mllwVal >= 0 ? "+" : ""}${mllwVal.toFixed(2)}' MLLW${trendTxt} (${fmtEasternStamp(obs.validTime || "")})`;
        }
      } else if (tideOut) {
        tideOut.textContent = "PVHM3 value invalid";
      }
    } else if (tideOut) {
      tideOut.textContent = "PVHM3 unavailable";
    }

    if (
      wxRes.status === "fulfilled" &&
      (wxRes.value as OpenMeteoResponse)?.current
    ) {
      const c = (wxRes.value as OpenMeteoResponse).current!;
      const wxMode = mapWmoToWeather(
        c.weather_code,
        c.rain,
        c.snowfall,
        c.cloud_cover,
        c.visibility
      );
      const wspd = Number(c.wind_speed_10m);
      const wgust = Number(c.wind_gusts_10m);
      const wdir = Number(c.wind_direction_10m);
      applyWeather(
        wxMode,
        Number.isFinite(wspd) ? wspd : 6,
        Number.isFinite(wdir) ? wdir : 225
      );
      const gustStr =
        Number.isFinite(wgust) && wgust > wspd + 3 ? ` G${Math.round(wgust)}` : "";
      const tempStr = Number.isFinite(Number(c.temperature_2m))
        ? `${Math.round(c.temperature_2m)}°F`
        : "";
      if (wxOut) {
        wxOut.textContent = `${wmoDescription(c.weather_code)} ${tempStr} · ${Math.round(wspd)} kt${gustStr} ${degToCompass(wdir)}`.trim();
      }
    } else if (wxOut) {
      wxOut.textContent = "Weather feed unavailable";
    }
  }

  function setLivePinned(pin: boolean): void {
    livePinned = !!pin;
    const btn = document.getElementById("btn-live");
    const sub = document.getElementById("live-btn-sub");
    const pill = document.getElementById("live-pill");
    const statusBox = document.getElementById("live-status");

    btn?.classList.toggle("active", livePinned);
    statusBox?.classList.toggle("open", livePinned);
    if (pill) pill.textContent = livePinned ? "ON" : "OFF";
    if (sub) {
      sub.textContent = livePinned
        ? "Pinned to MacMillan Pier now"
        : "Pin to MacMillan Pier now";
    }

    if (liveRefreshTimer !== null) {
      clearInterval(liveRefreshTimer);
      liveRefreshTimer = null;
    }
    if (liveClockTimer !== null) {
      clearInterval(liveClockTimer);
      liveClockTimer = null;
    }

    if (livePinned) {
      state.windCustom = false;
      syncLiveClockOnly();
      void refreshLiveConditions();
      liveClockTimer = window.setInterval(() => {
        if (livePinned && !document.hidden) syncLiveClockOnly();
      }, 30000);
      liveRefreshTimer = window.setInterval(() => {
        if (livePinned && !document.hidden) {
          syncLiveClockOnly();
          void refreshLiveConditions();
        }
      }, 300000);
    }
  }

  function updateFrame(dt: number, tSec: number): void {
    const wPos = pier.waterGeo.attributes.position.array as Float32Array;
    const waveAmp = 0.06 + Math.min(0.45, state.windKt * 0.016);
    const [wxDir, wzDir] = azDegToTownXZ(state.windDirDeg + 180);
    for (let i = 0; i < wPos.length; i += 3) {
      const bx = pier.waterBasePos[i];
      const bz = pier.waterBasePos[i + 2];
      const phase1 =
        (bx * wxDir + bz * wzDir) * 0.045 - tSec * (1.2 + state.windKt * 0.04);
      const phase2 = (bx * -wzDir + bz * wxDir) * 0.032 + tSec * 0.9;
      wPos[i + 1] = waveAmp * (Math.sin(phase1) * 0.65 + Math.cos(phase2) * 0.35);
    }
    pier.waterGeo.attributes.position.needsUpdate = true;

    if (cloudGroup.visible) {
      const driftSpd = (3 + state.windKt * 0.7) * dt;
      for (const c of cloudPlanes) {
        c.mesh.position.x += wxDir * driftSpd * c.speed;
        c.mesh.position.z += wzDir * driftSpd * c.speed;
        if (c.mesh.position.x > 1850) c.mesh.position.x -= 2850;
        if (c.mesh.position.x < -1000) c.mesh.position.x += 2850;
        if (c.mesh.position.z > 1550) c.mesh.position.z -= 2750;
        if (c.mesh.position.z < -1200) c.mesh.position.z += 2750;
      }
    }

    if (precipPoints.visible) {
      const isSnow = state.weather === "snow";
      const fallBase = isSnow ? 24 : 185;
      const windPush = (isSnow ? 0.55 : 0.85) * state.windKt;
      const arr = precipGeo.attributes.position.array as Float32Array;
      for (let i = 0; i < PRECIP_COUNT; i++) {
        const j = i * 3;
        const v = precipVel[i];
        arr[j] +=
          wxDir * windPush * dt + (isSnow ? Math.sin(tSec * 1.8 + i) * 4 * dt : 0);
        arr[j + 1] -= fallBase * v * dt;
        arr[j + 2] +=
          wzDir * windPush * dt + (isSnow ? Math.cos(tSec * 1.4 + i) * 4 * dt : 0);
        if (arr[j + 1] < -20) {
          arr[j + 1] = 460 + Math.random() * 40;
          arr[j] = -800 + Math.random() * 2500;
          arr[j + 2] = -1100 + Math.random() * 2450;
        }
      }
      precipGeo.attributes.position.needsUpdate = true;
    }
  }

  return {
    state,
    applyEnvironment,
    applySun,
    applyDateIso,
    applyWeather,
    setLivePinned,
    refreshLiveConditions,
    syncLiveClockOnly,
    isLivePinned: () => livePinned,
    updateFrame,
  };
}
