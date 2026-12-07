import * as THREE from "three";
import { pierLocalToTown } from "../core/coords";
import type { Label3D } from "../core/types";

export interface LabelOptions {
  minDistFt?: number;
  maxDistFt?: number;
}

export interface LabelManager {
  addLabelWorld: (
    text: string,
    x: number,
    yNavd88: number,
    z: number,
    cls?: string,
    layerId?: string,
    opts?: LabelOptions
  ) => Label3D;
  addPierLabel: (
    text: string,
    xp: number,
    ypMlw: number,
    zp: number,
    cls?: string,
    layerId?: string,
    opts?: LabelOptions
  ) => Label3D;
  setContainerVisible: (visible: boolean) => void;
  setViewportInsets: (insets: { top?: number; bottom?: number }) => void;
  update: (
    camera: THREE.Camera,
    showLabels: boolean,
    isLayerVisible: (id: string) => boolean
  ) => void;
  getAll: () => Label3D[];
}

export function createLabelManager(container: HTMLElement): LabelManager {
  const labels: Label3D[] = [];
  const projVec = new THREE.Vector3();
  let topInset = 72;
  let bottomInset = 0;

  function addLabelWorld(
    text: string,
    x: number,
    yNavd88: number,
    z: number,
    cls = "",
    layerId?: string,
    opts: LabelOptions = {}
  ): Label3D {
    const el = document.createElement("div");
    el.className = cls ? `lbl3d ${cls}` : "lbl3d";
    el.textContent = text;
    container.appendChild(el);
    const isFloat = cls.includes("float-space");
    const isLandmark = cls.includes("town-landmark");
    const defaultMax = isFloat ? 2400 : isLandmark ? undefined : 4600;
    const entry: Label3D = {
      text,
      pos: new THREE.Vector3(x, yNavd88, z),
      el,
      isProposed: cls.includes("proposed"),
      layerId,
      minDistFt: opts.minDistFt,
      maxDistFt: opts.maxDistFt ?? defaultMax,
    };
    labels.push(entry);
    return entry;
  }

  function addPierLabel(
    text: string,
    xp: number,
    ypMlw: number,
    zp: number,
    cls = "",
    layerId?: string,
    opts?: LabelOptions
  ): Label3D {
    const [wx, wy, wz] = pierLocalToTown(xp, ypMlw, zp);
    return addLabelWorld(text, wx, wy, wz, cls, layerId, opts);
  }

  function setContainerVisible(visible: boolean): void {
    container.style.display = visible ? "block" : "none";
  }

  function setViewportInsets(insets: { top?: number; bottom?: number }): void {
    if (typeof insets.top === "number" && Number.isFinite(insets.top)) {
      topInset = Math.max(0, insets.top);
    }
    if (typeof insets.bottom === "number" && Number.isFinite(insets.bottom)) {
      bottomInset = Math.max(0, insets.bottom);
    }
  }

  function update(
    camera: THREE.Camera,
    showLabels: boolean,
    isLayerVisible: (id: string) => boolean
  ): void {
    if (!showLabels) return;
    const modOn = isLayerVisible("modernization");
    const w = window.innerWidth;
    const h = window.innerHeight;
    for (const lbl of labels) {
      if (lbl.isProposed && !modOn) {
        lbl.el.style.display = "none";
        continue;
      }
      if (lbl.layerId && !isLayerVisible(lbl.layerId)) {
        lbl.el.style.display = "none";
        continue;
      }
      const dist = camera.position.distanceTo(lbl.pos);
      if (
        (lbl.minDistFt !== undefined && dist < lbl.minDistFt) ||
        (lbl.maxDistFt !== undefined && dist > lbl.maxDistFt)
      ) {
        lbl.el.style.display = "none";
        continue;
      }
      projVec.copy(lbl.pos).project(camera);
      if (projVec.z > 1 || projVec.z < -1) {
        lbl.el.style.display = "none";
        continue;
      }
      const sx = (projVec.x * 0.5 + 0.5) * w;
      const sy = (-projVec.y * 0.5 + 0.5) * h;
      if (sx < 0 || sx > w || sy < topInset || sy > h - bottomInset) {
        lbl.el.style.display = "none";
        continue;
      }
      lbl.el.style.display = "block";
      lbl.el.style.left = `${sx.toFixed(1)}px`;
      lbl.el.style.top = `${sy.toFixed(1)}px`;
    }
  }

  return {
    addLabelWorld,
    addPierLabel,
    setContainerVisible,
    setViewportInsets,
    update,
    getAll: () => labels,
  };
}
