import {
  computeSolarPosition,
  degToCompass,
  fmtClockHr,
  type EnvironmentController,
} from "../env/environment";

export type SolarPresetMmDd = "06-21" | "12-21" | "03-20";
export type SolarSweepSpeed = 1 | 2 | 4;

export interface SolarAnalysisController {
  isPlaying: () => boolean;
  getSpeed: () => SolarSweepSpeed;
  setSpeed: (speed: SolarSweepSpeed) => void;
  play: () => void;
  pause: () => void;
  toggle: () => void;
  applySolarPreset: (mmdd: SolarPresetMmDd) => void;
  refreshReadout: () => void;
  update: (dt: number) => void;
}

function fmtDurationHours(hours: number): string {
  const clamped = Math.max(0, hours);
  const h = Math.floor(clamped);
  const m = Math.round((clamped - h) * 60);
  if (m === 60) return `${h + 1}h 00m`;
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function createSolarAnalysis(params: {
  env: EnvironmentController;
  onStopLive?: () => void;
}): SolarAnalysisController {
  const { env, onStopLive } = params;

  let playing = false;
  let speed: SolarSweepSpeed = 1;
  let lastSweepTickMs = 0;
  // Base sweep rate at 1x: 0.90 solar hours per real second (~14–17 sec full daylight sweep)
  const BASE_HOURS_PER_SEC = 0.9;

  const presetsWrap = document.getElementById("solar-presets");
  const playBtn = document.getElementById("btn-solar-sweep");
  const speedWrap = document.getElementById("solar-speed-grid");
  const readoutEl = document.getElementById("solar-study-readout");

  function syncPlayBtnUI(): void {
    if (!playBtn) return;
    playBtn.classList.toggle("active", playing);
    playBtn.textContent = playing ? "⏸ Pause Sweep" : "▶ Play Day Sweep";
    playBtn.setAttribute("aria-pressed", playing ? "true" : "false");
  }

  function syncPresetHighlight(): void {
    const mmdd = env.state.isoDate.slice(5);
    presetsWrap
      ?.querySelectorAll<HTMLElement>("[data-solar-preset]")
      .forEach((b) => b.classList.toggle("active", b.dataset.solarPreset === mmdd));
  }

  function syncSpeedHighlight(): void {
    speedWrap
      ?.querySelectorAll<HTMLElement>("[data-solar-speed]")
      .forEach((b) => b.classList.toggle("active", Number(b.dataset.solarSpeed) === speed));
  }

  function refreshReadout(): void {
    syncPresetHighlight();
    if (!readoutEl) return;
    const sol = computeSolarPosition(env.state.isoDate, env.state.hour);
    const daylightHrs = Math.max(0, sol.sunsetHr - sol.sunriseHr);
    const compass = degToCompass(sol.azDeg);
    const altStr = `${sol.altDeg >= 0 ? "+" : ""}${sol.altDeg.toFixed(1)}°`;
    const azStr = `${sol.azDeg.toFixed(0)}° ${compass}`;

    let shadowTxt: string;
    if (sol.altDeg > 2.0) {
      const mult = 1.0 / Math.tan((sol.altDeg * Math.PI) / 180);
      const roof25 = mult * 25.0;
      shadowTxt = `Shadow ×${mult.toFixed(2)} (25' roof casts ${roof25.toFixed(1)}' shadow)`;
    } else if (sol.altDeg > -0.8) {
      shadowTxt = "Grazing horizon (<2° · extreme long shadow)";
    } else {
      shadowTxt = "Sun below horizon (twilight / night)";
    }

    readoutEl.innerHTML =
      `<div>Alt <strong>${altStr}</strong> · Az <strong>${azStr}</strong> · Day <strong>${fmtDurationHours(daylightHrs)}</strong></div>` +
      `<div>${shadowTxt}</div>` +
      `<div style="color:var(--muted)">${env.state.isoDate} · ${fmtClockHr(env.state.hour)} ${sol.tzAbbr} (${fmtClockHr(sol.sunriseHr)}–${fmtClockHr(sol.sunsetHr)})</div>`;
  }

  function play(): void {
    onStopLive?.();
    const sol = computeSolarPosition(env.state.isoDate, env.state.hour);
    if (env.state.hour < sol.sunriseHr + 0.05 || env.state.hour >= sol.sunsetHr - 0.1) {
      env.applySun(Math.min(23.5, sol.sunriseHr + 0.15));
    }
    playing = true;
    lastSweepTickMs = performance.now();
    syncPlayBtnUI();
    refreshReadout();
  }

  function pause(): void {
    if (!playing) return;
    playing = false;
    syncPlayBtnUI();
  }

  function toggle(): void {
    if (playing) pause();
    else play();
  }

  function setSpeed(next: SolarSweepSpeed): void {
    speed = next;
    syncSpeedHighlight();
  }

  function applySolarPreset(mmdd: SolarPresetMmDd): void {
    onStopLive?.();
    const yr = parseInt(env.state.isoDate.slice(0, 4), 10) || 2026;
    const iso = `${yr}-${mmdd}`;
    env.applyDateIso(iso);

    // Keep main Season preset buttons in sync
    const seasonMap: Record<SolarPresetMmDd, string> = {
      "06-21": "summer",
      "12-21": "winter",
      "03-20": "spring",
    };
    const seasonKey = seasonMap[mmdd];
    document
      .querySelectorAll<HTMLElement>("#season-presets .mini-btn")
      .forEach((b) => b.classList.toggle("active", b.dataset.season === seasonKey));

    refreshReadout();
  }

  function update(dt: number): void {
    if (!playing) return;
    const nowMs = performance.now();
    const realDt =
      lastSweepTickMs > 0
        ? Math.min(0.25, Math.max(dt, (nowMs - lastSweepTickMs) * 0.001))
        : dt;
    lastSweepTickMs = nowMs;

    const sol = computeSolarPosition(env.state.isoDate, env.state.hour);
    const startHr = Math.max(0.25, sol.sunriseHr + 0.05);
    const endHr = Math.min(23.5, sol.sunsetHr - 0.05);
    let nextHr = env.state.hour + realDt * BASE_HOURS_PER_SEC * speed;
    if (nextHr > endHr || nextHr < startHr) {
      nextHr = startHr;
    }
    document
      .querySelectorAll("#tod-presets .mini-btn")
      .forEach((b) => b.classList.remove("active"));
    env.applySun(nextHr);
    refreshReadout();
  }

  // Wire UI Events
  presetsWrap?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-solar-preset]");
    const p = btn?.dataset.solarPreset as SolarPresetMmDd | undefined;
    if (p === "06-21" || p === "12-21" || p === "03-20") {
      applySolarPreset(p);
    }
  });

  playBtn?.addEventListener("click", toggle);

  speedWrap?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-solar-speed]");
    const spd = Number(btn?.dataset.solarSpeed);
    if (spd === 1 || spd === 2 || spd === 4) {
      setSpeed(spd);
    }
  });

  syncPlayBtnUI();
  syncSpeedHighlight();
  refreshReadout();

  return {
    isPlaying: () => playing,
    getSpeed: () => speed,
    setSpeed,
    play,
    pause,
    toggle,
    applySolarPreset,
    refreshReadout,
    update,
  };
}
