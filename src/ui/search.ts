import * as THREE from "three";
import type { SceneContext } from "../core/scene";
import type { Datum, SearchIndexEntry } from "../core/types";
import type { TownBuildingsController } from "../town/buildings";
import type { LandmarksController } from "../town/landmarks";
import type { InspectorController } from "./inspector";

export interface DynamicSearchItem {
  entry: SearchIndexEntry;
  onSelect: () => void;
}

export interface SearchController {
  entries: SearchIndexEntry[];
  selectEntry: (entry: SearchIndexEntry) => void;
  selectById: (id: string) => boolean;
  setDynamicEntries: (sourceKey: string, items: DynamicSearchItem[]) => void;
  clearHighlight: () => void;
  update: (tSec: number) => void;
}

interface IndexedItem {
  entry: SearchIndexEntry;
  titleLower: string;
  subLower: string;
  isLandmark: boolean;
  isInfra: boolean;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fuzzySubsequenceScore(needle: string, haystack: string): number {
  let ni = 0;
  let score = 0;
  let prevHit = -2;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi++) {
    if (haystack[hi] === needle[ni]) {
      score += hi === prevHit + 1 ? 3 : 1;
      prevHit = hi;
      ni++;
    }
  }
  return ni === needle.length ? score : -1;
}

interface QuickJumpTarget {
  id: string;
  label: string;
  tag: string;
}

const QUICK_JUMP_DESTINATIONS: QuickJumpTarget[] = [
  { id: "cam:overview", label: "MacMillan Pier", tag: "Pier" },
  { id: "pilgrim_monument", label: "Pilgrim Monument", tag: "Landmark" },
  { id: "town_hall", label: "Town Hall", tag: "Civic" },
  { id: "public_library", label: "Public Library", tag: "Civic" },
  { id: "long_point_light", label: "Long Point Light", tag: "Spit" },
  { id: "wood_end_light", label: "Wood End Light", tag: "Spit" },
  { id: "race_point_light", label: "Race Point Light", tag: "Coast" },
  { id: "uscg_station_provincetown", label: "USCG Station", tag: "West End" },
  { id: "pvc_airport", label: "PVC Airport", tag: "Seashore" },
  { id: "fire_station", label: "Fire Station HQ", tag: "Lifeline" },
  { id: "wastewater_plant", label: "Route 6 WWTP", tag: "Utility" },
];

export async function createSearchBar(params: {
  sceneCtx: SceneContext;
  townBuildings: TownBuildingsController;
  landmarks: LandmarksController;
  inspector: InspectorController;
  getInspectorCtx: () => { datum: Datum; waterLevelNAVD88: number };
}): Promise<SearchController> {
  const { sceneCtx, townBuildings, landmarks, inspector, getInspectorCtx } = params;

  const url = `${import.meta.env.BASE_URL}data/buildings/search_index.json`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch search_index.json (${res.status})`);
  }
  const baseEntries = (await res.json()) as SearchIndexEntry[];
  const entries: SearchIndexEntry[] = [...baseEntries];
  const dynamicSources = new Map<string, DynamicSearchItem[]>();
  const dynamicHandlers = new Map<string, () => void>();
  let indexed: IndexedItem[] = [];

  function rebuildIndex(): void {
    entries.length = 0;
    entries.push(...baseEntries);
    dynamicHandlers.clear();
    for (const items of dynamicSources.values()) {
      for (const item of items) {
        entries.push(item.entry);
        dynamicHandlers.set(item.entry[0], item.onSelect);
      }
    }
    indexed = entries.map((entry) => ({
      entry,
      titleLower: entry[1].toLowerCase(),
      subLower: entry[2].toLowerCase(),
      isLandmark: entry[0].startsWith("lm:"),
      isInfra: entry[0].startsWith("infra:"),
    }));
  }

  function setDynamicEntries(sourceKey: string, items: DynamicSearchItem[]): void {
    dynamicSources.set(sourceKey, items);
    rebuildIndex();
  }

  rebuildIndex();

  const inputEl = document.getElementById("town-search-input") as HTMLInputElement | null;
  const clearEl = document.getElementById("town-search-clear") as HTMLButtonElement | null;
  const quickJumpBtn = document.getElementById("btn-quick-jump") as HTMLButtonElement | null;
  const resultsEl = document.getElementById("town-search-results") as HTMLDivElement | null;
  const wrapEl = document.getElementById("town-search-wrap") as HTMLDivElement | null;

  // Subtle temporary highlight marker group (noExport)
  const highlightGroup = new THREE.Group();
  highlightGroup.name = "search-highlight-marker";
  highlightGroup.visible = false;
  sceneCtx.scene.add(highlightGroup);

  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x38bdf8,
    transparent: true,
    opacity: 0.85,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const ringMesh = new THREE.Mesh(new THREE.RingGeometry(0.82, 1.0, 36), ringMat);
  ringMesh.rotation.x = -Math.PI * 0.5;
  ringMesh.userData.noExport = true;

  const beaconMat = new THREE.MeshBasicMaterial({
    color: 0xfacc15,
    transparent: true,
    opacity: 0.9,
    depthWrite: false,
  });
  const beaconMesh = new THREE.Mesh(new THREE.OctahedronGeometry(4.5, 0), beaconMat);
  beaconMesh.userData.noExport = true;

  highlightGroup.add(ringMesh, beaconMesh);

  let highlightStartedSec = -1;
  const HIGHLIGHT_DURATION_SEC = 12.0;
  let beaconBaseY = 20;
  let ringBaseScale = 28;

  let currentMatches: SearchIndexEntry[] = [];
  let activeIndex = -1;
  let showingQuickJump = false;

  function clearHighlight(): void {
    highlightGroup.visible = false;
    highlightStartedSec = -1;
  }

  function placeHighlight(x: number, yGround: number, yTop: number, z: number, radiusFt: number): void {
    ringBaseScale = Math.max(22, radiusFt);
    ringMesh.position.set(x, yGround + 1.4, z);
    ringMesh.scale.set(ringBaseScale, ringBaseScale, 1);

    beaconBaseY = yTop + 14;
    beaconMesh.position.set(x, beaconBaseY, z);

    ringMat.opacity = 0.88;
    beaconMat.opacity = 0.92;
    highlightGroup.visible = true;
    highlightStartedSec = performance.now() * 0.001;
  }

  function closeDropdown(): void {
    if (resultsEl) {
      resultsEl.classList.remove("open");
      resultsEl.innerHTML = "";
    }
    currentMatches = [];
    activeIndex = -1;
    showingQuickJump = false;
    quickJumpBtn?.classList.remove("active");
    quickJumpBtn?.setAttribute("aria-expanded", "false");
  }

  function renderQuickJumpChips(): void {
    if (!resultsEl) return;
    currentMatches = [];
    activeIndex = -1;
    showingQuickJump = true;
    resultsEl.innerHTML = `
      <div class="search-chips-section">
        <div class="search-chips-title">Quick Jump — No Keyboard Needed</div>
        <div class="search-chips-grid">
          ${QUICK_JUMP_DESTINATIONS.map(
            (d) =>
              `<button type="button" class="search-chip" data-quick-id="${escapeHtml(d.id)}">
                <span>${escapeHtml(d.label)}</span>
                <span class="search-tag${d.id === "cam:overview" ? "" : " lm"}">${escapeHtml(d.tag)}</span>
              </button>`
          ).join("")}
        </div>
      </div>
    `;
    resultsEl.classList.add("open");
    quickJumpBtn?.classList.add("active");
    quickJumpBtn?.setAttribute("aria-expanded", "true");
  }

  function findMatches(rawQuery: string): SearchIndexEntry[] {
    const q = rawQuery.trim().toLowerCase();
    if (!q) return [];
    const tokens = q.split(/\s+/).filter(Boolean);

    const scored: Array<{ entry: SearchIndexEntry; score: number }> = [];

    for (const item of indexed) {
      let ok = true;
      for (const tok of tokens) {
        if (!item.titleLower.includes(tok) && !item.subLower.includes(tok)) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;

      let score = 0;
      if (item.titleLower === q) score += 200;
      else if (item.titleLower.startsWith(q)) score += 120;
      else if (item.titleLower.includes(q)) score += 75;
      else if (item.titleLower.startsWith(tokens[0])) score += 55;
      else score += 30;

      if (item.isLandmark || item.isInfra) score += 28;
      // Shorter title gets slight boost (e.g., "1 Commercial St" before "101 Commercial St")
      score -= Math.min(20, item.titleLower.length * 0.25);
      scored.push({ entry: item.entry, score });
    }

    // Fallback fuzzy subsequence if fewer than 8 multi-token substring hits
    if (scored.length < 8 && tokens.length === 1 && q.length >= 3) {
      const seenIds = new Set(scored.map((s) => s.entry[0]));
      for (const item of indexed) {
        if (seenIds.has(item.entry[0])) continue;
        const fz = fuzzySubsequenceScore(q, item.titleLower);
        if (fz > 0) {
          scored.push({
            entry: item.entry,
            score: 10 + fz + (item.isLandmark || item.isInfra ? 12 : 0),
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 8).map((s) => s.entry);
  }

  function renderDropdown(matches: SearchIndexEntry[]): void {
    if (!resultsEl) return;
    showingQuickJump = false;
    quickJumpBtn?.classList.remove("active");
    quickJumpBtn?.setAttribute("aria-expanded", "false");
    currentMatches = matches;
    if (!matches.length) {
      const q = inputEl?.value.trim() || "";
      if (!q) {
        closeDropdown();
        return;
      }
      resultsEl.innerHTML = `<div class="search-empty">No matching address, landmark, or parcel</div>`;
      resultsEl.classList.add("open");
      activeIndex = -1;
      return;
    }

    activeIndex = 0;
    resultsEl.innerHTML = matches
      .map((m, idx) => {
        const isLm = m[0].startsWith("lm:");
        const isInfra = m[0].startsWith("infra:");
        const badge = isLm
          ? `<span class="search-tag lm">Landmark</span>`
          : isInfra
          ? `<span class="search-tag lm">Pier Infra</span>`
          : `<span class="search-tag">${escapeHtml(m[6].replace("_", " "))}</span>`;
        return `
          <button type="button" class="search-item${idx === 0 ? " active" : ""}" data-idx="${idx}">
            <div class="search-item-top">
              <span class="search-item-title">${escapeHtml(m[1])}</span>
              ${badge}
            </div>
            <div class="search-item-sub">${escapeHtml(m[2])}</div>
          </button>
        `;
      })
      .join("");
    resultsEl.classList.add("open");
  }

  function syncActiveRow(): void {
    if (!resultsEl) return;
    resultsEl.querySelectorAll<HTMLElement>(".search-item").forEach((el, idx) => {
      el.classList.toggle("active", idx === activeIndex);
    });
  }

  function selectEntry(entry: SearchIndexEntry): void {
    const [id, title, , x, y, z] = entry;
    const isLm = id.startsWith("lm:");
    const isInfra = id.startsWith("infra:");
    const dynHandler = dynamicHandlers.get(id);

    // Ensure target layer is visible if user toggled it off
    if (isLm && !sceneCtx.layers.isVisible("landmarks")) {
      sceneCtx.layers.setVisible("landmarks", true);
      const chk = document.querySelector<HTMLInputElement>('#layer-list input[data-layer="landmarks"]');
      if (chk) chk.checked = true;
    } else if (isInfra && !sceneCtx.layers.isVisible("pierInfra")) {
      sceneCtx.layers.setVisible("pierInfra", true);
      const chk = document.querySelector<HTMLInputElement>('#layer-list input[data-layer="pierInfra"]');
      if (chk) chk.checked = true;
    } else if (!isLm && !isInfra && !sceneCtx.layers.isVisible("townBuildings")) {
      sceneCtx.layers.setVisible("townBuildings", true);
      const chk = document.querySelector<HTMLInputElement>('#layer-list input[data-layer="townBuildings"]');
      if (chk) chk.checked = true;
    }

    // Fly camera cleanly to target
    const c = sceneCtx.controls;
    c.tTarget.set(x, y, z);
    c.tRadius = isInfra ? 180 : isLm ? 550 : 380;
    if (c.tPhi < 0.35 || c.tPhi > 1.32) {
      c.tPhi = 1.04;
    }
    document
      .querySelectorAll<HTMLElement>("#cam-pills .pill, #board-views-popover [data-cam]")
      .forEach((b) => b.classList.remove("active"));

    const ctx = getInspectorCtx();
    if (dynHandler) {
      dynHandler();
      placeHighlight(x, y - 4, y + 6, z, 22);
    } else if (isLm) {
      const lm = landmarks.getById(id.slice(3));
      if (lm) {
        inspector.open({ inspKey: "townLandmark", customData: lm }, ctx);
        const rad = Math.max(26, Math.sqrt(lm.areaSqFt) * 0.72);
        placeHighlight(lm.townXYZ[0], lm.groundNavd88Ft, lm.topNavd88Ft, lm.townXYZ[2], rad);
      } else {
        placeHighlight(x, y - 15, y + 20, z, 32);
      }
    } else {
      const bldg = townBuildings.getById(id);
      if (bldg) {
        inspector.open({ inspKey: "townBuilding", customData: bldg }, ctx);
        const rad = Math.max(22, Math.sqrt(bldg.areaSqFt) * 0.72);
        placeHighlight(
          bldg.cx,
          bldg.groundNavd88Ft,
          bldg.groundNavd88Ft + bldg.ridgeFt,
          bldg.cz,
          rad
        );
      } else {
        placeHighlight(x, y - 12, y + 12, z, 26);
      }
    }

    if (inputEl) {
      inputEl.value = title;
      inputEl.blur();
    }
    if (clearEl) clearEl.classList.toggle("visible", true);
    closeDropdown();
  }

  function selectById(id: string): boolean {
    const found = entries.find(
      (e) => e[0] === id || e[0] === `lm:${id}` || e[0] === `infra:${id}`
    );
    if (!found) return false;
    selectEntry(found);
    return true;
  }

  if (inputEl) {
    inputEl.addEventListener("input", () => {
      const val = inputEl.value;
      clearEl?.classList.toggle("visible", val.length > 0);
      if (!val.trim()) {
        renderQuickJumpChips();
        return;
      }
      renderDropdown(findMatches(val));
    });

    inputEl.addEventListener("focus", () => {
      if (inputEl.value.trim()) {
        renderDropdown(findMatches(inputEl.value));
      } else {
        renderQuickJumpChips();
      }
    });

    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        e.stopPropagation();
        if (currentMatches.length) {
          activeIndex = (activeIndex + 1) % currentMatches.length;
          syncActiveRow();
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        if (currentMatches.length) {
          activeIndex =
            (activeIndex - 1 + currentMatches.length) % currentMatches.length;
          syncActiveRow();
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const pick =
          currentMatches[activeIndex >= 0 ? activeIndex : 0] ??
          findMatches(inputEl.value)[0];
        if (pick) selectEntry(pick);
      } else if (e.key === "Escape") {
        e.stopPropagation();
        closeDropdown();
        inputEl.blur();
      }
    });
  }

  quickJumpBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (resultsEl?.classList.contains("open") && showingQuickJump) {
      closeDropdown();
    } else {
      renderQuickJumpChips();
    }
  });

  clearEl?.addEventListener("click", () => {
    if (inputEl) {
      inputEl.value = "";
      inputEl.focus();
    }
    clearEl.classList.remove("visible");
    clearHighlight();
  });

  resultsEl?.addEventListener("click", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>(".search-chip[data-quick-id]");
    if (chip?.dataset.quickId) {
      e.preventDefault();
      const qid = chip.dataset.quickId;
      if (qid === "cam:overview") {
        sceneCtx.setCameraPreset("overview");
        closeDropdown();
      } else {
        selectById(qid);
      }
      return;
    }

    const btn = (e.target as HTMLElement).closest<HTMLElement>(".search-item");
    if (!btn) return;
    e.preventDefault();
    const idx = Number(btn.dataset.idx);
    const entry = currentMatches[idx];
    if (entry) selectEntry(entry);
  });

  document.addEventListener("pointerdown", (e) => {
    if (wrapEl && !wrapEl.contains(e.target as Node)) {
      closeDropdown();
    }
  });

  // Quick '/' shortcut to focus search bar when not typing
  window.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    e.preventDefault();
    inputEl?.focus();
    inputEl?.select();
  });

  function update(tSec: number): void {
    if (!highlightGroup.visible || highlightStartedSec < 0) return;
    const elapsed = tSec - highlightStartedSec;
    if (elapsed >= HIGHLIGHT_DURATION_SEC) {
      clearHighlight();
      return;
    }
    const fade =
      elapsed > HIGHLIGHT_DURATION_SEC - 2.0
        ? Math.max(0, (HIGHLIGHT_DURATION_SEC - elapsed) * 0.5)
        : 1.0;
    const pulse = 1.0 + 0.14 * Math.sin(tSec * 4.2);
    ringMesh.scale.set(ringBaseScale * pulse, ringBaseScale * pulse, 1);
    ringMat.opacity = (0.65 + 0.25 * Math.sin(tSec * 4.2)) * fade;

    beaconMesh.position.y = beaconBaseY + Math.sin(tSec * 3.0) * 3.2;
    beaconMesh.rotation.y = tSec * 1.8;
    beaconMat.opacity = 0.92 * fade;
  }

  return {
    entries,
    selectEntry,
    selectById,
    setDynamicEntries,
    clearHighlight,
    update,
  };
}
