import * as THREE from "three";
import { CSM } from "three/addons/csm/CSM.js";
import {
  acceleratedRaycast,
  computeBoundsTree,
  disposeBoundsTree,
} from "three-mesh-bvh";
import {
  compassDegFromCamDir,
  pierLocalToTown,
  pierPresetToTown,
} from "./coords";
import type { CameraPreset, LayerRegistry } from "./types";

// Enable three-mesh-bvh accelerated raycasting globally
THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const PIER_CAM_PRESETS_LOCAL: Record<string, CameraPreset> = {
  overview: { target: [140, 12, 790], radius: 1120, theta: -0.78, phi: 1.02 },
  ortho: { target: [145, 10, 690], radius: 1760, theta: -0.8866, phi: 0.04 },
  thead: { target: [130, 18, 1245], radius: 360, theta: -0.45, phi: 1.05 },
  marina: { target: [260, 12, 710], radius: 460, theta: 0.72, phi: 1.02 },
  west: { target: [-55, 14, 620], radius: 480, theta: -1.35, phi: 1.08 },
  main: { target: [-12, 26, 955], radius: 295, theta: -0.95, phi: 1.08 },
  under: { target: [45, 7, 1050], radius: 210, theta: -1.15, phi: 1.48 },
  approach: { target: [-15, 18, 190], radius: 340, theta: -0.95, phi: 1.1 },
};

const TOWN_CAM_PRESETS: Record<string, CameraPreset> = {
  townOverview: { target: [-3500, 30, 1200], radius: 19500, theta: 0.24, phi: 1.04 },
  waterfront: { target: [-250, 15, 700], radius: 4800, theta: 0.36, phi: 1.06 },
  westEnd: { target: [-2100, 15, 3900], radius: 4200, theta: 0.48, phi: 1.06 },
  longPoint: { target: [-800, 12, 8500], radius: 5400, theta: 0.32, phi: 1.06 },
  racePoint: { target: [-10800, 35, -4800], radius: 9200, theta: -0.58, phi: 1.08 },
  eastEnd: { target: [5500, 20, -2200], radius: 6000, theta: 0.42, phi: 1.06 },
};

export const CAM_PRESETS: Record<string, CameraPreset> = {
  ...Object.fromEntries(
    Object.entries(PIER_CAM_PRESETS_LOCAL).map(([k, p]) => [k, pierPresetToTown(p)])
  ),
  ...TOWN_CAM_PRESETS,
};

export interface SunProxy {
  position: THREE.Vector3;
  targetPosition: THREE.Vector3;
  color: THREE.Color;
  intensity: number;
}

export interface OrbitControlsState {
  target: THREE.Vector3;
  radius: number;
  theta: number;
  phi: number;
  tTarget: THREE.Vector3;
  tRadius: number;
  tTheta: number;
  tPhi: number;
  updateCamera: () => void;
}

export interface SceneContext {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  hemiLight: THREE.HemisphereLight;
  csm: CSM;
  sunLight: SunProxy;
  raycaster: THREE.Raycaster;
  controls: OrbitControlsState;
  layers: LayerRegistry;
  isSoftwareRenderer: boolean;
  setupCsmMaterial: (mat: THREE.Material) => void;
  setupCsmObject: (obj: THREE.Object3D) => void;
  computeBvhForObject: (obj: THREE.Object3D) => void;
  setSun: (
    dirTowardSun: THREE.Vector3,
    color: THREE.Color,
    intensity: number,
    sunDistance?: number
  ) => void;
  setCameraPreset: (name: string) => void;
  registerCameraPreset: (name: string, preset: CameraPreset) => void;
  setPointerHandlers: (handlers: {
    onClick?: (e: PointerEvent) => void;
    onHover?: (e: PointerEvent) => void;
  }) => void;
  handleResize: () => void;
}

export function createLayerRegistry(): LayerRegistry {
  const groups: Record<string, THREE.Group> = {};
  return {
    groups,
    registerLayer(id: string, group: THREE.Group, visible = true): THREE.Group {
      group.name = id;
      group.visible = visible;
      groups[id] = group;
      return group;
    },
    getLayer(id: string): THREE.Group | undefined {
      return groups[id];
    },
    setVisible(id: string, visible: boolean): void {
      if (groups[id]) groups[id].visible = visible;
    },
    isVisible(id: string): boolean {
      let cur: THREE.Object3D | null = groups[id] ?? null;
      if (!cur) return false;
      while (cur) {
        if (!cur.visible) return false;
        cur = cur.parent;
      }
      return true;
    },
  };
}

export function initScene(container: HTMLElement): SceneContext {
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    powerPreference: "high-performance",
  });
  const gl = renderer.getContext();
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  const rendererStr = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || "") : "";
  const isSoftwareRenderer = /swiftshader|llvmpipe|softpipe/i.test(rendererStr);

  renderer.setPixelRatio(isSoftwareRenderer ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = isSoftwareRenderer ? THREE.BasicShadowMap : THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9bd0f5);
  scene.fog = new THREE.FogExp2(0x9bd0f5, 0.000022);

  const camera = new THREE.PerspectiveCamera(
    46,
    window.innerWidth / window.innerHeight,
    2,
    115000
  );

  // Hemispherical sky/water ambient fill (Three r174 physical units)
  const hemiLight = new THREE.HemisphereLight(0xdbeafe, 0x1e3a5f, 1.7);
  scene.add(hemiLight);

  // Cascaded Shadow Maps covering close pier walkways (240 ft) to broad vistas (6000 ft)
  const cascades = isSoftwareRenderer ? 2 : 3;
  const csm = new CSM({
    camera,
    parent: scene,
    cascades,
    maxFar: 6000,
    mode: "custom",
    customSplitsCallback: (cnt, _near, _far, target) => {
      if (cnt === 3) {
        target.push(0.08, 0.32, 1.0);
      } else if (cnt === 2) {
        target.push(0.22, 1.0);
      } else {
        for (let i = 1; i <= cnt; i++) target.push(i / cnt);
      }
    },
    shadowMapSize: isSoftwareRenderer ? 1024 : 2048,
    shadowBias: -0.0002,
    lightDirection: new THREE.Vector3(-0.35, -0.75, -0.56).normalize(),
    lightIntensity: 3.1,
    lightNear: 1,
    lightFar: 9000,
    lightMargin: 450,
  });
  csm.fade = !isSoftwareRenderer;
  csm.updateFrustums();
  for (const light of csm.lights) {
    light.shadow.normalBias = 0.06;
  }

  const pierCenterTown = pierLocalToTown(140, 10, 750);
  const sunLight: SunProxy = {
    position: new THREE.Vector3(
      pierCenterTown[0] + 600,
      pierCenterTown[1] + 900,
      pierCenterTown[2] + 500
    ),
    targetPosition: new THREE.Vector3(...pierCenterTown),
    color: new THREE.Color(0xfff7ed),
    intensity: 3.1,
  };

  const csmSetupSet = new WeakSet<THREE.Material>();

  function isLitStandardMaterial(mat: THREE.Material): boolean {
    const anyMat = mat as unknown as Record<string, unknown>;
    return Boolean(
      anyMat.isMeshStandardMaterial ||
        anyMat.isMeshPhysicalMaterial ||
        anyMat.isMeshLambertMaterial ||
        anyMat.isMeshPhongMaterial
    );
  }

  function setupCsmMaterial(mat: THREE.Material): void {
    if (!mat || csmSetupSet.has(mat) || !isLitStandardMaterial(mat)) return;
    csmSetupSet.add(mat);
    csm.setupMaterial(mat);
  }

  function setupCsmObject(obj: THREE.Object3D): void {
    obj.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.material) return;
      if (Array.isArray(mesh.material)) {
        for (const m of mesh.material) setupCsmMaterial(m);
      } else {
        setupCsmMaterial(mesh.material);
      }
    });
  }

  function computeBvhForObject(obj: THREE.Object3D): void {
    obj.traverse((node) => {
      const mesh = node as THREE.Mesh;
      if (!mesh.isMesh || !mesh.geometry) return;
      const pos = mesh.geometry.getAttribute("position");
      if (pos && pos.count > 0 && !mesh.geometry.boundsTree) {
        mesh.geometry.computeBoundsTree();
      }
    });
  }

  function setSun(
    dirTowardSun: THREE.Vector3,
    color: THREE.Color,
    intensity: number,
    sunDistance = 1400
  ): void {
    sunLight.color.copy(color);
    sunLight.intensity = intensity;
    sunLight.position
      .copy(sunLight.targetPosition)
      .addScaledVector(dirTowardSun, sunDistance);

    // CSM lightDirection points FROM light TOWARD scene (-dirTowardSun)
    csm.lightDirection.copy(dirTowardSun).negate().normalize();
    csm.lightIntensity = intensity;
    for (const light of csm.lights) {
      light.color.copy(color);
      light.intensity = intensity;
    }
  }

  const raycaster = new THREE.Raycaster();
  raycaster.firstHitOnly = true;

  const initPreset = CAM_PRESETS.overview;
  let dragging = false;
  let dragBtn = 0;
  let lastX = 0;
  let lastY = 0;
  let pointerDownPos = { x: 0, y: 0 };
  const keys: Record<string, boolean> = {};
  let pointerClickCb: ((e: PointerEvent) => void) | undefined;
  let pointerHoverCb: ((e: PointerEvent) => void) | undefined;

  const controls: OrbitControlsState = {
    target: new THREE.Vector3(...initPreset.target),
    radius: initPreset.radius,
    theta: initPreset.theta,
    phi: initPreset.phi,
    tTarget: new THREE.Vector3(...initPreset.target),
    tRadius: initPreset.radius,
    tTheta: initPreset.theta,
    tPhi: initPreset.phi,
    updateCamera() {
      const k = 0.14;
      this.theta += (this.tTheta - this.theta) * k;
      this.phi += (this.tPhi - this.phi) * k;
      this.radius += (this.tRadius - this.radius) * k;
      this.target.lerp(this.tTarget, k);

      const panSpd = Math.max(1.5, this.radius * 0.015);
      const fwd = new THREE.Vector3(-Math.sin(this.theta), 0, -Math.cos(this.theta));
      const right = new THREE.Vector3(Math.cos(this.theta), 0, -Math.sin(this.theta));
      if (keys["KeyW"] || keys["ArrowUp"]) this.tTarget.addScaledVector(fwd, panSpd);
      if (keys["KeyS"] || keys["ArrowDown"]) this.tTarget.addScaledVector(fwd, -panSpd);
      if (keys["KeyD"] || keys["ArrowRight"]) this.tTarget.addScaledVector(right, panSpd);
      if (keys["KeyA"] || keys["ArrowLeft"]) this.tTarget.addScaledVector(right, -panSpd);

      const sp = Math.sin(this.phi);
      const cp = Math.cos(this.phi);
      camera.position.set(
        this.target.x + this.radius * sp * Math.sin(this.theta),
        this.target.y + this.radius * cp,
        this.target.z + this.radius * sp * Math.cos(this.theta)
      );
      camera.lookAt(this.target);
      camera.updateMatrixWorld(true);

      const desiredNear = Math.max(2, Math.min(45, this.radius * 0.002));
      if (Math.abs(desiredNear - camera.near) > 0.5) {
        camera.near = desiredNear;
        camera.updateProjectionMatrix();
        csm.updateFrustums();
      }

      const camDirX = this.target.x - camera.position.x;
      const camDirZ = this.target.z - camera.position.z;
      const compassDeg = compassDegFromCamDir(camDirX, camDirZ);
      const compassSvg = document.getElementById("compass-svg");
      if (compassSvg) {
        compassSvg.style.transform = `rotate(${compassDeg.toFixed(1)}deg)`;
      }

      csm.update();
    },
  };

  renderer.domElement.addEventListener("pointerdown", (e) => {
    dragging = true;
    dragBtn = e.button === 2 || e.shiftKey ? 2 : 0;
    lastX = e.clientX;
    lastY = e.clientY;
    pointerDownPos = { x: e.clientX, y: e.clientY };
  });

  window.addEventListener("pointerup", (e) => {
    const moved = Math.hypot(e.clientX - pointerDownPos.x, e.clientY - pointerDownPos.y);
    if (dragging && moved < 5 && e.target === renderer.domElement && e.button === 0) {
      pointerClickCb?.(e);
    }
    dragging = false;
  });

  window.addEventListener("pointermove", (e) => {
    if (e.target === renderer.domElement && !dragging) {
      pointerHoverCb?.(e);
    }
    if (!dragging) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (dragBtn === 0) {
      controls.tTheta -= dx * 0.0055;
      controls.tPhi = Math.max(
        0.03,
        Math.min(Math.PI * 0.495, controls.tPhi - dy * 0.0055)
      );
    } else {
      const scale = controls.radius * 0.0014;
      const right = new THREE.Vector3(Math.cos(controls.theta), 0, -Math.sin(controls.theta));
      const fwd = new THREE.Vector3(-Math.sin(controls.theta), 0, -Math.cos(controls.theta));
      controls.tTarget.addScaledVector(right, -dx * scale);
      controls.tTarget.addScaledVector(fwd, dy * scale);
    }
  });

  renderer.domElement.addEventListener("contextmenu", (e) => e.preventDefault());
  renderer.domElement.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = 1 + e.deltaY * 0.0011;
      controls.tRadius = Math.max(35, Math.min(36000, controls.tRadius * factor));
    },
    { passive: false }
  );

  window.addEventListener("keydown", (e) => {
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    keys[e.code] = true;
  });
  window.addEventListener("keyup", (e) => {
    keys[e.code] = false;
  });

  function setCameraPreset(name: string): void {
    const p = CAM_PRESETS[name];
    if (!p) return;
    controls.tTarget.set(...p.target);
    controls.tRadius = p.radius;
    controls.tTheta = p.theta;
    controls.tPhi = p.phi;
    document
      .querySelectorAll<HTMLElement>("#cam-pills .pill")
      .forEach((b) => b.classList.toggle("active", b.dataset.cam === name));
  }

  function registerCameraPreset(name: string, preset: CameraPreset): void {
    CAM_PRESETS[name] = preset;
  }

  function handleResize(): void {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    csm.updateFrustums();
  }

  const layers = createLayerRegistry();

  return {
    renderer,
    scene,
    camera,
    hemiLight,
    csm,
    sunLight,
    raycaster,
    controls,
    layers,
    isSoftwareRenderer,
    setupCsmMaterial,
    setupCsmObject,
    computeBvhForObject,
    setSun,
    setCameraPreset,
    registerCameraPreset,
    setPointerHandlers(handlers) {
      pointerClickCb = handlers.onClick;
      pointerHoverCb = handlers.onHover;
    },
    handleResize,
  };
}
