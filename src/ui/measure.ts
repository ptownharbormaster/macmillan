import * as THREE from "three";
import { convertElevation } from "../core/coords";
import type { Datum } from "../core/types";

export interface MeasureTool {
  isActive: () => boolean;
  setActive: (active: boolean) => void;
  toggle: () => void;
  addPoint: (worldPt: THREE.Vector3, datum: Datum) => void;
  clear: () => void;
  refreshDatum: (datum: Datum) => void;
}

export function createMeasureTool(scene: THREE.Scene): MeasureTool {
  let active = false;
  let measurePts: THREE.Vector3[] = [];
  const measureGroup = new THREE.Group();
  measureGroup.name = "measure-tool-markers";
  measureGroup.userData.noExport = true;
  scene.add(measureGroup);

  const btnMeasure = document.getElementById("btn-measure");
  const hudEl = document.getElementById("measure-hud");
  const textEl = document.getElementById("measure-text");
  const clearBtn = document.getElementById("measure-clear");

  function clear(): void {
    measurePts = [];
    while (measureGroup.children.length) {
      measureGroup.remove(measureGroup.children[0]);
    }
    if (textEl) textEl.textContent = "Click first point in 3D scene…";
  }

  function setActive(next: boolean): void {
    active = next;
    btnMeasure?.classList.toggle("active", active);
    hudEl?.classList.toggle("open", active);
  }

  function toggle(): void {
    setActive(!active);
  }

  function refreshDatum(datum: Datum): void {
    if (!textEl) return;
    if (measurePts.length === 1) {
      const p1Elev = convertElevation(measurePts[0].y, datum);
      textEl.textContent = `P1 (${p1Elev >= 0 ? "+" : ""}${p1Elev.toFixed(1)}' ${datum}) — Click second point…`;
    }
  }

  function addPoint(worldPt: THREE.Vector3, datum: Datum): void {
    if (measurePts.length >= 2) {
      clear();
    }
    measurePts.push(worldPt.clone());
    const dot = new THREE.Mesh(
      new THREE.SphereGeometry(2.2, 12, 10),
      new THREE.MeshBasicMaterial({ color: 0xf59e0b })
    );
    dot.userData.noExport = true;
    dot.position.copy(worldPt);
    measureGroup.add(dot);

    if (measurePts.length === 1) {
      refreshDatum(datum);
    } else {
      const [a, b] = measurePts;
      const lineGeo = new THREE.BufferGeometry().setFromPoints([a, b]);
      const line = new THREE.Line(
        lineGeo,
        new THREE.LineBasicMaterial({ color: 0xfacc15 })
      );
      line.userData.noExport = true;
      measureGroup.add(line);
      const d3 = a.distanceTo(b);
      const dh = Math.hypot(b.x - a.x, b.z - a.z);
      const dv = b.y - a.y;
      if (textEl) {
        textEl.textContent = `3D: ${d3.toFixed(2)} ft  |  Horiz: ${dh.toFixed(2)} ft  |  ΔElev: ${dv >= 0 ? "+" : ""}${dv.toFixed(2)} ft`;
      }
    }
  }

  btnMeasure?.addEventListener("click", toggle);
  clearBtn?.addEventListener("click", clear);

  return {
    isActive: () => active,
    setActive,
    toggle,
    addPoint,
    clear,
    refreshDatum,
  };
}
