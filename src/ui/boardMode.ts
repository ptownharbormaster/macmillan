import type { PerfProfile, SceneContext, TouchDragMode } from "../core/scene";
import type { ImpactScorecardController } from "./impactScorecard";
import type { LabelManager } from "./labels";

export type UiMode = "desktop" | "board";
export type UiModePreference = "auto" | "board" | "desktop";
export type PerfPreference = "auto" | "high" | "balanced";
export type DrawerTabId = "tide" | "marine" | "plan" | "layers" | "tools";

export interface PreBoardConfig {
  initialBoardMode: boolean;
  uiPreference: UiModePreference;
  perfPreference: PerfPreference;
  urlModeOverride: UiMode | null;
  urlPerfOverride: PerfProfile | null;
  autoDetectedBoard: boolean;
  detectionReason: string;
}

export interface BoardModeState {
  uiMode: UiMode;
  uiPreference: UiModePreference;
  perfProfile: PerfProfile;
  perfPreference: PerfPreference;
  annotateMode: boolean;
  activeTab: DrawerTabId;
  autoDetectedBoard: boolean;
  detectionReason: string;
}

export interface BoardModeController {
  state: BoardModeState;
  setUiPreference: (pref: UiModePreference) => void;
  setPerfPreference: (pref: PerfPreference) => void;
  toggleBoardMode: () => void;
  setAnnotateMode: (enabled: boolean) => void;
  setActiveDrawerTab: (tab: DrawerTabId) => void;
  syncCamActive: (camName: string | null) => void;
  refreshStatusReadout: () => void;
  syncDrawerButtonState: () => void;
}

const STORAGE_UI_KEY = "ptown.uiMode";
const STORAGE_PERF_KEY = "ptown.perfMode";

function safeReadStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, val: string): void {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // Ignore restricted storage contexts
  }
}

function detectTouchSignals(): {
  hasTouch: boolean;
  isChromeOS: boolean;
  isCoarse: boolean;
  hasFineHover: boolean;
  isLargeScreen: boolean;
  autoDetected: boolean;
  reason: string;
} {
  const hasTouch =
    (navigator.maxTouchPoints ?? 0) > 0 || "ontouchstart" in window;
  const isChromeOS = /\bCrOS\b/i.test(navigator.userAgent || "");
  const isCoarse = Boolean(
    window.matchMedia?.("(pointer: coarse)").matches ||
      window.matchMedia?.("(any-pointer: coarse)").matches
  );
  const hasFineHover = Boolean(
    window.matchMedia?.("(hover: hover) and (pointer: fine)").matches
  );
  const isLargeScreen =
    Math.max(
      window.screen?.width || 0,
      window.screen?.height || 0,
      window.innerWidth || 0
    ) >= 1280;

  let autoDetected = false;
  let reason = "Desktop";
  if (hasTouch && isChromeOS) {
    autoDetected = true;
    reason = "ChromeOS Touch (VibeOS)";
  } else if (hasTouch && isCoarse && isLargeScreen && !hasFineHover) {
    autoDetected = true;
    reason = "Large Coarse Touchscreen";
  }

  return {
    hasTouch,
    isChromeOS,
    isCoarse,
    hasFineHover,
    isLargeScreen,
    autoDetected,
    reason,
  };
}

export function preDetectBoardConfig(): PreBoardConfig {
  const params = new URLSearchParams(window.location.search);
  const modeParam = params.get("mode")?.toLowerCase();
  const perfParam = params.get("perf")?.toLowerCase();

  const urlModeOverride: UiMode | null =
    modeParam === "board"
      ? "board"
      : modeParam === "desktop"
      ? "desktop"
      : null;

  const urlPerfOverride: PerfProfile | null =
    perfParam === "balanced"
      ? "balanced"
      : perfParam === "high"
      ? "high"
      : null;

  const storedUi = safeReadStorage(STORAGE_UI_KEY);
  const uiPreference: UiModePreference =
    storedUi === "board" || storedUi === "desktop" || storedUi === "auto"
      ? storedUi
      : "auto";

  const storedPerf = safeReadStorage(STORAGE_PERF_KEY);
  const perfPreference: PerfPreference =
    storedPerf === "balanced" || storedPerf === "high" || storedPerf === "auto"
      ? storedPerf
      : "auto";

  const sig = detectTouchSignals();
  let initialBoardMode = sig.autoDetected;
  let detectionReason = sig.reason;

  if (urlModeOverride !== null) {
    initialBoardMode = urlModeOverride === "board";
    detectionReason = `URL ?mode=${urlModeOverride}`;
  } else if (uiPreference !== "auto") {
    initialBoardMode = uiPreference === "board";
    detectionReason = `Saved preference (${uiPreference})`;
  }

  return {
    initialBoardMode,
    uiPreference,
    perfPreference,
    urlModeOverride,
    urlPerfOverride,
    autoDetectedBoard: sig.autoDetected,
    detectionReason,
  };
}

function countDecimals(numStr: string): number {
  const idx = numStr.indexOf(".");
  return idx >= 0 ? numStr.length - idx - 1 : 0;
}

export function createBoardModeController(params: {
  sceneCtx: SceneContext;
  labels: LabelManager;
  impactScorecard: ImpactScorecardController;
  preConfig: PreBoardConfig;
  onLayoutChange: () => void;
  onUiModeChange?: (mode: UiMode) => void;
}): BoardModeController {
  const {
    sceneCtx,
    labels,
    impactScorecard,
    preConfig,
    onLayoutChange,
    onUiModeChange,
  } = params;

  let activeUrlModeOverride = preConfig.urlModeOverride;
  let activeUrlPerfOverride = preConfig.urlPerfOverride;
  let didCollapseScorecardForBoard = false;

  const sig = detectTouchSignals();
  let autoDetectedBoard = preConfig.autoDetectedBoard;
  let detectionReason = preConfig.detectionReason;

  // Check ARM/Mali GPU touch heuristic once WebGL context exists
  if (
    !autoDetectedBoard &&
    sig.hasTouch &&
    sceneCtx.isArmMobileGpu &&
    sig.isLargeScreen
  ) {
    autoDetectedBoard = true;
    if (activeUrlModeOverride === null && preConfig.uiPreference === "auto") {
      detectionReason = "ARM/Mali Touch Display";
    }
  }

  function resolveUiMode(pref: UiModePreference): UiMode {
    if (activeUrlModeOverride !== null) return activeUrlModeOverride;
    if (pref === "board") return "board";
    if (pref === "desktop") return "desktop";
    return autoDetectedBoard ? "board" : "desktop";
  }

  function resolvePerfProfile(pref: PerfPreference, uiMode: UiMode): PerfProfile {
    if (sceneCtx.isSoftwareRenderer) return "balanced";
    if (activeUrlPerfOverride !== null) return activeUrlPerfOverride;
    if (pref === "balanced") return "balanced";
    if (pref === "high") return "high";
    return sceneCtx.isLowPowerGpu || uiMode === "board" ? "balanced" : "high";
  }

  const initialUiMode = resolveUiMode(preConfig.uiPreference);
  const initialPerfProfile = resolvePerfProfile(
    preConfig.perfPreference,
    initialUiMode
  );

  const state: BoardModeState = {
    uiMode: initialUiMode,
    uiPreference: preConfig.uiPreference,
    perfProfile: initialPerfProfile,
    perfPreference: preConfig.perfPreference,
    annotateMode: false,
    activeTab: "tide",
    autoDetectedBoard,
    detectionReason,
  };

  const drawerEl = document.getElementById("drawer");
  const drawerBodyEl = drawerEl?.querySelector<HTMLElement>(".drawer-body") ?? null;
  const topbarModeBtn = document.getElementById("btn-board-mode");
  const viewsPopoverEl = document.getElementById("board-views-popover");
  const viewsDockBtn = document.getElementById("btn-dock-views");
  const drawerDockBtn = document.getElementById("btn-dock-drawer");
  const annotateDockBtn = document.getElementById("btn-dock-annotate");
  const exitAnnotateBtn = document.getElementById("btn-exit-annotate");
  const perfStatusEl = document.getElementById("perf-status-readout");

  function syncDrawerButtonState(): void {
    const isOpen = !drawerEl?.classList.contains("collapsed");
    if (drawerDockBtn) {
      drawerDockBtn.classList.toggle("active", isOpen);
      drawerDockBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
    }
  }

  function closeViewsPopover(): void {
    viewsPopoverEl?.classList.remove("open");
    viewsDockBtn?.classList.remove("active");
    viewsDockBtn?.setAttribute("aria-expanded", "false");
  }

  function refreshStatusReadout(): void {
    if (!perfStatusEl) return;
    const info = sceneCtx.getRenderInfo();
    const shortGpu = info.gpuRenderer
      ? info.gpuRenderer
          .replace(/^ANGLE\s*\([^,]*,\s*/i, "")
          .replace(/\)\s*$/, "")
          .slice(0, 34)
      : "WebGL";
    const uiLabel = state.uiMode === "board" ? "Board 55″" : "Desktop";
    const perfLabel =
      info.perfProfile === "balanced" ? "Balanced" : "High Quality";
    perfStatusEl.textContent = `${uiLabel} (${state.detectionReason}) · ${perfLabel} · ${info.width}×${info.height} @ ${info.dpr.toFixed(2)}× · ${info.cascades}×${info.shadowMapSize} CSM · ${shortGpu}`;
  }

  function syncButtonsUI(): void {
    if (topbarModeBtn) {
      const isBoard = state.uiMode === "board";
      topbarModeBtn.classList.toggle("active", isBoard);
      topbarModeBtn.setAttribute("aria-pressed", isBoard ? "true" : "false");
      topbarModeBtn.textContent = isBoard ? "Board ON" : "Board";
    }

    document
      .querySelectorAll<HTMLElement>("#board-mode-pref-grid [data-ui-pref]")
      .forEach((btn) =>
        btn.classList.toggle("active", btn.dataset.uiPref === state.uiPreference)
      );

    document
      .querySelectorAll<HTMLElement>("#perf-profile-grid [data-perf-pref]")
      .forEach((btn) =>
        btn.classList.toggle("active", btn.dataset.perfPref === state.perfPreference)
      );

    const curDragMode = sceneCtx.controls.getTouchDragMode();
    document
      .querySelectorAll<HTMLElement>("#board-nav-dock [data-drag-mode]")
      .forEach((btn) => {
        const active = btn.dataset.dragMode === curDragMode;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", active ? "true" : "false");
      });

    if (annotateDockBtn) {
      annotateDockBtn.classList.toggle("active", state.annotateMode);
      annotateDockBtn.setAttribute(
        "aria-pressed",
        state.annotateMode ? "true" : "false"
      );
    }

    syncDrawerButtonState();
    refreshStatusReadout();
  }

  function applyDomAndPerf(): void {
    const isBoard = state.uiMode === "board";
    if (!isBoard && state.annotateMode) {
      state.annotateMode = false;
    }
    if (!isBoard) {
      closeViewsPopover();
    }

    document.body.classList.toggle("board-mode", isBoard);
    document.body.classList.toggle(
      "perf-balanced",
      state.perfProfile === "balanced"
    );
    document.body.classList.toggle("annotate-mode", state.annotateMode);

    sceneCtx.setPerfProfile(state.perfProfile);

    if (isBoard && !didCollapseScorecardForBoard) {
      impactScorecard.setCollapsed(true);
      didCollapseScorecardForBoard = true;
    }

    // Ensure labels container visibility stays synced with showLabels when not annotating
    if (!state.annotateMode) {
      const labelsChk = document.querySelector<HTMLInputElement>(
        '#layer-list input[data-layer="labels"]'
      );
      if (labelsChk) {
        labels.setContainerVisible(labelsChk.checked);
      }
    }

    syncButtonsUI();
    onUiModeChange?.(state.uiMode);
    requestAnimationFrame(() => {
      onLayoutChange();
      refreshStatusReadout();
    });
  }

  function setUiPreference(pref: UiModePreference): void {
    activeUrlModeOverride = null;
    state.uiPreference = pref;
    safeWriteStorage(STORAGE_UI_KEY, pref);
    state.detectionReason =
      pref === "auto"
        ? autoDetectedBoard
          ? detectionReason.startsWith("URL") || detectionReason.startsWith("Saved")
            ? "Auto Touch Display"
            : detectionReason
          : "Desktop"
        : `Manual (${pref})`;
    state.uiMode = resolveUiMode(pref);
    state.perfProfile = resolvePerfProfile(state.perfPreference, state.uiMode);
    applyDomAndPerf();
  }

  function setPerfPreference(pref: PerfPreference): void {
    activeUrlPerfOverride = null;
    state.perfPreference = pref;
    safeWriteStorage(STORAGE_PERF_KEY, pref);
    state.perfProfile = resolvePerfProfile(pref, state.uiMode);
    applyDomAndPerf();
  }

  function toggleBoardMode(): void {
    setUiPreference(state.uiMode === "board" ? "desktop" : "board");
  }

  function setAnnotateMode(enabled: boolean): void {
    state.annotateMode = enabled;
    if (enabled) closeViewsPopover();
    document.body.classList.toggle("annotate-mode", enabled);
    syncButtonsUI();
    requestAnimationFrame(() => onLayoutChange());
  }

  function setActiveDrawerTab(tab: DrawerTabId): void {
    state.activeTab = tab;
    document
      .querySelectorAll<HTMLElement>("#drawer-tabs [data-tab-btn]")
      .forEach((btn) => {
        const active = btn.dataset.tabBtn === tab;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
      });

    document
      .querySelectorAll<HTMLElement>(".drawer-body [data-drawer-tab]")
      .forEach((sec) => {
        sec.classList.toggle("tab-active", sec.dataset.drawerTab === tab);
      });

    if (drawerBodyEl) {
      drawerBodyEl.scrollTop = 0;
    }
  }

  function syncCamActive(camName: string | null): void {
    document
      .querySelectorAll<HTMLElement>(
        "#cam-pills .pill, #board-views-popover [data-cam]"
      )
      .forEach((b) =>
        b.classList.toggle("active", camName !== null && b.dataset.cam === camName)
      );
  }

  // ---------------------------------------------------------------------------
  // Wire UI Events
  // ---------------------------------------------------------------------------

  topbarModeBtn?.addEventListener("click", () => {
    toggleBoardMode();
  });

  document
    .getElementById("board-mode-pref-grid")
    ?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-ui-pref]"
      );
      const pref = btn?.dataset.uiPref as UiModePreference | undefined;
      if (pref === "auto" || pref === "desktop" || pref === "board") {
        setUiPreference(pref);
      }
    });

  document
    .getElementById("perf-profile-grid")
    ?.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-perf-pref]"
      );
      const pref = btn?.dataset.perfPref as PerfPreference | undefined;
      if (pref === "auto" || pref === "balanced" || pref === "high") {
        setPerfPreference(pref);
      }
    });

  // Floating Bottom Nav Dock
  document
    .getElementById("board-nav-dock")
    ?.addEventListener("click", (e) => {
      const dragBtn = (e.target as HTMLElement).closest<HTMLElement>(
        "[data-drag-mode]"
      );
      if (dragBtn?.dataset.dragMode) {
        const mode = dragBtn.dataset.dragMode as TouchDragMode;
        sceneCtx.controls.setTouchDragMode(mode);
        syncButtonsUI();
      }
    });

  function wireHoldZoomButton(btnId: string, factor: number): void {
    const btn = document.getElementById(btnId);
    if (!btn) return;
    let holdTimer: number | null = null;
    const stopHold = () => {
      if (holdTimer !== null) {
        window.clearInterval(holdTimer);
        holdTimer = null;
      }
    };
    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      stopHold();
      sceneCtx.controls.zoomBy(factor);
      holdTimer = window.setInterval(() => {
        sceneCtx.controls.zoomBy(factor);
      }, 160);
    });
    btn.addEventListener("pointerup", stopHold);
    btn.addEventListener("pointercancel", stopHold);
    btn.addEventListener("pointerleave", stopHold);
    window.addEventListener("blur", stopHold);
    btn.addEventListener("click", (e) => {
      // Keyboard Enter/Space activation (pointer taps handled via pointerdown)
      if ((e as MouseEvent).detail === 0) {
        sceneCtx.controls.zoomBy(factor);
      }
    });
  }

  wireHoldZoomButton("btn-dock-zoom-in", 0.72);
  wireHoldZoomButton("btn-dock-zoom-out", 1.38);

  document.getElementById("btn-dock-tilt")?.addEventListener("click", () => {
    sceneCtx.controls.togglePlanView();
  });

  document.getElementById("btn-dock-north")?.addEventListener("click", () => {
    sceneCtx.controls.resetNorth();
  });

  viewsDockBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const nextOpen = !viewsPopoverEl?.classList.contains("open");
    viewsPopoverEl?.classList.toggle("open", nextOpen);
    viewsDockBtn.classList.toggle("active", nextOpen);
    viewsDockBtn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
  });

  viewsPopoverEl?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-cam]");
    if (btn?.dataset.cam) {
      sceneCtx.setCameraPreset(btn.dataset.cam);
      closeViewsPopover();
    }
  });

  document.addEventListener("pointerdown", (e) => {
    if (!viewsPopoverEl?.classList.contains("open")) return;
    const tgt = e.target as Node;
    if (
      !viewsPopoverEl.contains(tgt) &&
      !viewsDockBtn?.contains(tgt)
    ) {
      closeViewsPopover();
    }
  });

  drawerDockBtn?.addEventListener("click", () => {
    if (!drawerEl) return;
    drawerEl.classList.toggle("collapsed");
    syncDrawerButtonState();
    requestAnimationFrame(() => onLayoutChange());
  });

  document.getElementById("btn-collapse")?.addEventListener("click", () => {
    requestAnimationFrame(() => {
      syncDrawerButtonState();
      onLayoutChange();
    });
  });

  document.getElementById("btn-expand")?.addEventListener("click", () => {
    requestAnimationFrame(() => {
      syncDrawerButtonState();
      onLayoutChange();
    });
  });

  annotateDockBtn?.addEventListener("click", () => {
    setAnnotateMode(!state.annotateMode);
  });

  exitAnnotateBtn?.addEventListener("click", () => {
    setAnnotateMode(false);
  });

  // Drawer Category Tabs
  document.getElementById("drawer-tabs")?.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-tab-btn]");
    const tab = btn?.dataset.tabBtn as DrawerTabId | undefined;
    if (
      tab === "tide" ||
      tab === "marine" ||
      tab === "plan" ||
      tab === "layers" ||
      tab === "tools"
    ) {
      setActiveDrawerTab(tab);
    }
  });

  // Accordion Subpanels inside #town-planning-section (collapsed state only hidden in board-mode CSS)
  const openInBoardSubpanels = new Set(["solar-study-subpanel", "routing-subpanel"]);
  document
    .querySelectorAll<HTMLElement>("#town-planning-section .subpanel")
    .forEach((sub) => {
      if (!openInBoardSubpanels.has(sub.id)) {
        sub.classList.add("subpanel-collapsed");
      }
      const head = sub.querySelector<HTMLElement>(".subpanel-head");
      if (!head) return;
      head.setAttribute("role", "button");
      head.setAttribute("tabindex", "0");
      head.setAttribute(
        "aria-expanded",
        sub.classList.contains("subpanel-collapsed") ? "false" : "true"
      );
      const toggleSub = () => {
        if (!document.body.classList.contains("board-mode")) return;
        const collapsed = sub.classList.toggle("subpanel-collapsed");
        head.setAttribute("aria-expanded", collapsed ? "false" : "true");
      };
      head.addEventListener("click", toggleSub);
      head.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          toggleSub();
        }
      });
    });

  // Delegated Range Stepper '-' / '+' Buttons
  drawerEl?.addEventListener("click", (e) => {
    const stepBtn = (e.target as HTMLElement).closest<HTMLElement>(
      ".step-btn[data-step-for]"
    );
    if (!stepBtn) return;
    const targetId = stepBtn.dataset.stepFor;
    if (!targetId) return;
    const slider = document.getElementById(targetId) as HTMLInputElement | null;
    if (!slider) return;

    const dir = Number(stepBtn.dataset.stepDir || "1") < 0 ? -1 : 1;
    const deltaRaw = stepBtn.dataset.stepDelta || slider.step || "1";
    const delta = parseFloat(deltaRaw);
    const min = parseFloat(slider.min || "0");
    const max = parseFloat(slider.max || "100");
    const cur = parseFloat(slider.value || "0");
    if (!Number.isFinite(delta) || !Number.isFinite(cur)) return;

    const decimals = Math.max(
      countDecimals(deltaRaw),
      countDecimals(slider.step || "0")
    );
    const clamped = Math.max(min, Math.min(max, cur + dir * delta));
    slider.value = decimals > 0 ? clamped.toFixed(decimals) : String(Math.round(clamped));
    slider.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Initial state application
  setActiveDrawerTab(state.activeTab);
  applyDomAndPerf();

  return {
    state,
    setUiPreference,
    setPerfPreference,
    toggleBoardMode,
    setAnnotateMode,
    setActiveDrawerTab,
    syncCamActive,
    refreshStatusReadout,
    syncDrawerButtonState,
  };
}
