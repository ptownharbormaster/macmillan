import * as THREE from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { E0, N0 } from "../core/coords";
import type { SceneContext } from "../core/scene";
import type { ClickableUserData } from "../core/types";
import type { MacMillanPierBuild } from "../pier/buildMacMillanPier";
import type { TownXrayController } from "../sim/townXray";
import type { PierInfraController } from "../sim/pierInfra";
import type { ViewshedAndMassingController } from "../sim/viewshed";
import type { TownBuildingsController } from "../town/buildings";
import type { CoastalStructuresController } from "../town/coastalStructures";
import type { LandmarksController } from "../town/landmarks";
import type { RoadsAndCanopyController } from "../town/roadsAndCanopy";
import type { TownTerrainController } from "../town/terrain";

export type RoiScopeId =
  | "pier"
  | "camera"
  | "center"
  | "west"
  | "east"
  | "peninsula";

export type RoiExportFormat = "glb" | "obj";

export interface RoiBounds {
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
  circleCenterX?: number;
  circleCenterZ?: number;
  circleRadiusFt?: number;
}

export interface RoiExportResult {
  scope: RoiScopeId;
  format: RoiExportFormat;
  fileName: string;
  byteLength: number;
  triangleCount: number;
  meshCount: number;
}

export interface RoiExporterController {
  exportRoi: (
    scope: RoiScopeId,
    format: RoiExportFormat,
    options?: { includeTerrainRoads?: boolean }
  ) => Promise<RoiExportResult>;
  isPanelOpen: () => boolean;
  setPanelOpen: (open: boolean) => void;
}

function isVisibleInTree(obj: THREE.Object3D): boolean {
  let cur: THREE.Object3D | null = obj;
  while (cur) {
    if (!cur.visible) return false;
    cur = cur.parent;
  }
  return true;
}

function inRoiXZ(x: number, z: number, b: RoiBounds): boolean {
  if (x < b.xMin || x > b.xMax || z < b.zMin || z > b.zMax) return false;
  if (
    b.circleCenterX !== undefined &&
    b.circleCenterZ !== undefined &&
    b.circleRadiusFt !== undefined
  ) {
    return Math.hypot(x - b.circleCenterX, z - b.circleCenterZ) <= b.circleRadiusFt;
  }
  return true;
}

function cloneCleanMaterial(
  srcMat: THREE.Material | THREE.Material[],
  forceVertexColors: boolean,
  stripTexture: boolean
): THREE.MeshStandardMaterial {
  const m = Array.isArray(srcMat) ? srcMat[0] : srcMat;
  const std = m as THREE.MeshStandardMaterial;
  const out = new THREE.MeshStandardMaterial({
    color: std?.color ? std.color.clone() : new THREE.Color(0xcbd5e1),
    roughness: typeof std?.roughness === "number" ? std.roughness : 0.85,
    metalness: typeof std?.metalness === "number" ? std.metalness : 0.05,
    vertexColors: forceVertexColors || Boolean(std?.vertexColors),
    transparent: Boolean(std?.transparent),
    opacity: typeof std?.opacity === "number" ? std.opacity : 1.0,
    side: std?.side ?? THREE.FrontSide,
  });
  if (!stripTexture && std?.map && std.map.image) {
    out.map = std.map;
  }
  return out;
}

/**
 * Extract world-space clipped BufferGeometry (with position, normal, and optional color/uv).
 */
function extractClippedGeometry(
  srcMesh: THREE.Mesh,
  bounds: RoiBounds | null,
  includeColors: boolean,
  includeUvs: boolean
): { geo: THREE.BufferGeometry; triCount: number } | null {
  const geo = srcMesh.geometry;
  const posAttr = geo.getAttribute("position");
  if (!posAttr || posAttr.count < 3) return null;

  srcMesh.updateMatrixWorld(true);
  const idxAttr = geo.getIndex();
  const normAttr = geo.getAttribute("normal");
  const colAttr = includeColors ? geo.getAttribute("color") : undefined;
  const uvAttr = includeUvs ? geo.getAttribute("uv") : undefined;

  const imMesh = srcMesh as THREE.InstancedMesh;
  const instCount = imMesh.isInstancedMesh ? imMesh.count : 1;

  if (bounds && !imMesh.isInstancedMesh) {
    if (!geo.boundingBox) geo.computeBoundingBox();
    if (geo.boundingBox) {
      const wb = geo.boundingBox.clone().applyMatrix4(srcMesh.matrixWorld);
      if (
        wb.max.x < bounds.xMin ||
        wb.min.x > bounds.xMax ||
        wb.max.z < bounds.zMin ||
        wb.min.z > bounds.zMax
      ) {
        return null;
      }
    }
  }

  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outCol: number[] = [];
  const outUv: number[] = [];

  const va = new THREE.Vector3();
  const vb = new THREE.Vector3();
  const vc = new THREE.Vector3();
  const na = new THREE.Vector3();
  const nb = new THREE.Vector3();
  const nc = new THREE.Vector3();
  const instMat = new THREE.Matrix4();
  const worldMat = new THREE.Matrix4();
  const normMat = new THREE.Matrix3();

  const triVertexCount = idxAttr ? idxAttr.count : posAttr.count;
  const hasColors = Boolean(colAttr);
  const hasUvs = Boolean(uvAttr);

  for (let inst = 0; inst < instCount; inst++) {
    if (imMesh.isInstancedMesh) {
      imMesh.getMatrixAt(inst, instMat);
      worldMat.multiplyMatrices(srcMesh.matrixWorld, instMat);
      if (bounds) {
        const ox = worldMat.elements[12];
        const oz = worldMat.elements[14];
        if (
          ox < bounds.xMin - 220 ||
          ox > bounds.xMax + 220 ||
          oz < bounds.zMin - 220 ||
          oz > bounds.zMax + 220
        ) {
          continue;
        }
      }
    } else {
      worldMat.copy(srcMesh.matrixWorld);
    }

    normMat.getNormalMatrix(worldMat);
    const e = worldMat.elements;
    const ne = normMat.elements;

    for (let i = 0; i + 2 < triVertexCount; i += 3) {
      const i0 = idxAttr ? idxAttr.getX(i) : i;
      const i1 = idxAttr ? idxAttr.getX(i + 1) : i + 1;
      const i2 = idxAttr ? idxAttr.getX(i + 2) : i + 2;

      const x0 = posAttr.getX(i0);
      const y0 = posAttr.getY(i0);
      const z0 = posAttr.getZ(i0);
      const ax = e[0] * x0 + e[4] * y0 + e[8] * z0 + e[12];
      const ay = e[1] * x0 + e[5] * y0 + e[9] * z0 + e[13];
      const az = e[2] * x0 + e[6] * y0 + e[10] * z0 + e[14];

      const x1 = posAttr.getX(i1);
      const y1 = posAttr.getY(i1);
      const z1 = posAttr.getZ(i1);
      const bx = e[0] * x1 + e[4] * y1 + e[8] * z1 + e[12];
      const by = e[1] * x1 + e[5] * y1 + e[9] * z1 + e[13];
      const bz = e[2] * x1 + e[6] * y1 + e[10] * z1 + e[14];

      const x2 = posAttr.getX(i2);
      const y2 = posAttr.getY(i2);
      const z2 = posAttr.getZ(i2);
      const cx = e[0] * x2 + e[4] * y2 + e[8] * z2 + e[12];
      const cy = e[1] * x2 + e[5] * y2 + e[9] * z2 + e[13];
      const cz = e[2] * x2 + e[6] * y2 + e[10] * z2 + e[14];

      if (bounds) {
        const mx = (ax + bx + cx) / 3;
        const mz = (az + bz + cz) / 3;
        const inside =
          inRoiXZ(mx, mz, bounds) ||
          inRoiXZ(ax, az, bounds) ||
          inRoiXZ(bx, bz, bounds) ||
          inRoiXZ(cx, cz, bounds);
        if (!inside) continue;
      }

      outPos.push(ax, ay, az, bx, by, bz, cx, cy, cz);

      if (normAttr) {
        const nx0 = normAttr.getX(i0);
        const ny0 = normAttr.getY(i0);
        const nz0 = normAttr.getZ(i0);
        na.set(
          ne[0] * nx0 + ne[3] * ny0 + ne[6] * nz0,
          ne[1] * nx0 + ne[4] * ny0 + ne[7] * nz0,
          ne[2] * nx0 + ne[5] * ny0 + ne[8] * nz0
        ).normalize();

        const nx1 = normAttr.getX(i1);
        const ny1 = normAttr.getY(i1);
        const nz1 = normAttr.getZ(i1);
        nb.set(
          ne[0] * nx1 + ne[3] * ny1 + ne[6] * nz1,
          ne[1] * nx1 + ne[4] * ny1 + ne[7] * nz1,
          ne[2] * nx1 + ne[5] * ny1 + ne[8] * nz1
        ).normalize();

        const nx2 = normAttr.getX(i2);
        const ny2 = normAttr.getY(i2);
        const nz2 = normAttr.getZ(i2);
        nc.set(
          ne[0] * nx2 + ne[3] * ny2 + ne[6] * nz2,
          ne[1] * nx2 + ne[4] * ny2 + ne[7] * nz2,
          ne[2] * nx2 + ne[5] * ny2 + ne[8] * nz2
        ).normalize();

        outNorm.push(na.x, na.y, na.z, nb.x, nb.y, nb.z, nc.x, nc.y, nc.z);
      } else {
        va.set(ax, ay, az);
        vb.set(bx, by, bz);
        vc.set(cx, cy, cz);
        vb.sub(va);
        vc.sub(va);
        vb.cross(vc).normalize();
        outNorm.push(vb.x, vb.y, vb.z, vb.x, vb.y, vb.z, vb.x, vb.y, vb.z);
      }

      if (hasColors && colAttr) {
        outCol.push(
          colAttr.getX(i0), colAttr.getY(i0), colAttr.getZ(i0),
          colAttr.getX(i1), colAttr.getY(i1), colAttr.getZ(i1),
          colAttr.getX(i2), colAttr.getY(i2), colAttr.getZ(i2)
        );
      }

      if (hasUvs && uvAttr) {
        outUv.push(
          uvAttr.getX(i0), uvAttr.getY(i0),
          uvAttr.getX(i1), uvAttr.getY(i1),
          uvAttr.getX(i2), uvAttr.getY(i2)
        );
      }
    }
  }

  const triCount = outPos.length / 9;
  if (triCount === 0) return null;

  const outGeo = new THREE.BufferGeometry();
  outGeo.setAttribute("position", new THREE.Float32BufferAttribute(outPos, 3));
  outGeo.setAttribute("normal", new THREE.Float32BufferAttribute(outNorm, 3));
  if (outCol.length === outPos.length) {
    outGeo.setAttribute("color", new THREE.Float32BufferAttribute(outCol, 3));
  }
  if (outUv.length === (outPos.length / 3) * 2) {
    outGeo.setAttribute("uv", new THREE.Float32BufferAttribute(outUv, 2));
  }
  return { geo: outGeo, triCount };
}

function fmt2(n: number): string {
  return String(Math.round(n * 100) * 0.01);
}

function serializeGroupToObj(root: THREE.Group, scopeLabel: string): string {
  const chunks: string[] = [
    `# Provincetown & MacMillan Pier 3D Digital Twin — ROI Export (${scopeLabel})\n` +
      `# CRS: EPSG:2249 (MA State Plane Mainland US Survey Feet) | Origin: E0=${E0}, N0=${N0}\n` +
      `# Vertical Datum: NAVD88 | Units: US_survey_feet | Axes: +X East, +Y Up (ft NAVD88), -Z North\n`,
  ];
  let vOff = 1;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const pos = mesh.geometry.getAttribute("position");
    const norm = mesh.geometry.getAttribute("normal");
    if (!pos || pos.count === 0) return;

    let buf = `o ${mesh.name || "object"}\n`;
    const posArr = pos.array as Float32Array;
    for (let i = 0, j = 0; i < pos.count; i++, j += 3) {
      buf += `v ${fmt2(posArr[j])} ${fmt2(posArr[j + 1])} ${fmt2(posArr[j + 2])}\n`;
      if ((i & 511) === 511) {
        chunks.push(buf);
        buf = "";
      }
    }
    if (norm) {
      const nArr = norm.array as Float32Array;
      for (let i = 0, j = 0; i < norm.count; i++, j += 3) {
        buf += `vn ${fmt2(nArr[j])} ${fmt2(nArr[j + 1])} ${fmt2(nArr[j + 2])}\n`;
        if ((i & 511) === 511) {
          chunks.push(buf);
          buf = "";
        }
      }
      for (let i = 0; i + 2 < pos.count; i += 3) {
        const a = vOff + i;
        const b = vOff + i + 1;
        const c = vOff + i + 2;
        buf += `f ${a}//${a} ${b}//${b} ${c}//${c}\n`;
        if ((i & 1023) === 1020) {
          chunks.push(buf);
          buf = "";
        }
      }
    } else {
      for (let i = 0; i + 2 < pos.count; i += 3) {
        buf += `f ${vOff + i} ${vOff + i + 1} ${vOff + i + 2}\n`;
        if ((i & 1023) === 1020) {
          chunks.push(buf);
          buf = "";
        }
      }
    }
    if (buf) chunks.push(buf);
    vOff += pos.count;
  });
  return chunks.join("");
}

function triggerDownload(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 5000);
}

export function createRoiExporter(params: {
  sceneCtx: SceneContext;
  pier: MacMillanPierBuild;
  terrain: TownTerrainController;
  townBuildings: TownBuildingsController;
  landmarks: LandmarksController;
  coastalStructures: CoastalStructuresController;
  roadsAndCanopy: RoadsAndCanopyController;
  viewshed: ViewshedAndMassingController;
  townXray: TownXrayController;
  pierInfra?: PierInfraController;
}): RoiExporterController {
  const {
    sceneCtx,
    pier,
    terrain,
    townBuildings,
    landmarks,
    coastalStructures,
    roadsAndCanopy,
    viewshed,
    townXray,
    pierInfra,
  } = params;

  const panelEl = document.getElementById("roi-export-panel");
  const toggleBtn = document.getElementById("btn-export-roi");
  const scopeSelect = document.getElementById("roi-scope") as HTMLSelectElement | null;
  const terrainChk = document.getElementById("chk-roi-terrain") as HTMLInputElement | null;
  const statusEl = document.getElementById("roi-export-status");

  function computeScopeBounds(scope: RoiScopeId): {
    bounds: RoiBounds | null;
    label: string;
  } {
    if (scope === "pier") {
      return {
        bounds: { xMin: -500, xMax: 1200, zMin: -500, zMax: 1150 },
        label: "MacMillan_Pier_Hero",
      };
    }
    if (scope === "camera") {
      const t = sceneCtx.controls.target;
      return {
        bounds: {
          xMin: t.x - 1020,
          xMax: t.x + 1020,
          zMin: t.z - 1020,
          zMax: t.z + 1020,
          circleCenterX: t.x,
          circleCenterZ: t.z,
          circleRadiusFt: 1000,
        },
        label: "Camera_View_1000ft",
      };
    }
    if (scope === "center") {
      return {
        bounds: { xMin: -1650, xMax: 650, zMin: -1450, zMax: 450 },
        label: "Town_Center",
      };
    }
    if (scope === "west") {
      return {
        bounds: { xMin: -4800, xMax: -1350, zMin: 550, zMax: 5400 },
        label: "West_End",
      };
    }
    if (scope === "east") {
      return {
        bounds: { xMin: 600, xMax: 10400, zMin: -5800, zMax: -850 },
        label: "East_End",
      };
    }
    return {
      bounds: null,
      label: "Whole_Peninsula",
    };
  }

  async function exportRoi(
    scope: RoiScopeId,
    format: RoiExportFormat,
    options?: { includeTerrainRoads?: boolean }
  ): Promise<RoiExportResult> {
    const { bounds, label } = computeScopeBounds(scope);
    const includeTerrainRoads =
      options?.includeTerrainRoads ??
      (scope !== "peninsula" && Boolean(terrainChk?.checked));

    if (statusEl) statusEl.textContent = `Building ${label} ${format.toUpperCase()}…`;
    // Yield one paint frame so UI click & status update commit cleanly before geometry extraction
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => setTimeout(resolve, 0))
    );

    // Group geometries by clean material signature so 900+ pier/town meshes merge into ~15 clean glTF meshes
    interface Bucket {
      mat: THREE.MeshStandardMaterial;
      geos: THREE.BufferGeometry[];
      label: string;
      hasColor: boolean;
      hasUv: boolean;
    }
    const buckets = new Map<string, Bucket>();
    let totalTris = 0;

    const pushMeshToBucket = (
      srcMesh: THREE.Mesh,
      bucketName: string,
      opts: { forceVertexColors?: boolean; stripTexture?: boolean } = {}
    ) => {
      const m = Array.isArray(srcMesh.material) ? srcMesh.material[0] : srcMesh.material;
      const std = m as THREE.MeshStandardMaterial;
      const stripTex = Boolean(opts.stripTexture || format === "obj");
      const hasColAttr = Boolean(srcMesh.geometry.getAttribute("color"));
      const useVertCol = Boolean((opts.forceVertexColors || std?.vertexColors) && hasColAttr);
      const useTex = Boolean(!stripTex && std?.map && std.map.image);

      const colHex = std?.color ? std.color.getHexString() : "cbd5e1";
      const mapId = useTex && std?.map ? std.map.uuid : "nomap";
      const key = `${bucketName}|${colHex}|${useVertCol ? 1 : 0}|${mapId}|${std?.opacity ?? 1}`;

      const ext = extractClippedGeometry(srcMesh, bounds, useVertCol, useTex);
      if (!ext) return;

      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          mat: cloneCleanMaterial(srcMesh.material, useVertCol, !useTex),
          geos: [],
          label: bucketName,
          hasColor: Boolean(ext.geo.getAttribute("color")),
          hasUv: Boolean(ext.geo.getAttribute("uv")),
        };
        buckets.set(key, bucket);
      }

      // Normalize attributes within bucket so mergeGeometries never fails
      if (bucket.hasColor && !ext.geo.getAttribute("color")) {
        const cnt = ext.geo.getAttribute("position").count;
        const fill = new Float32Array(cnt * 3).fill(1);
        ext.geo.setAttribute("color", new THREE.BufferAttribute(fill, 3));
      } else if (!bucket.hasColor && ext.geo.getAttribute("color")) {
        ext.geo.deleteAttribute("color");
      }
      if (bucket.hasUv && !ext.geo.getAttribute("uv")) {
        const cnt = ext.geo.getAttribute("position").count;
        ext.geo.setAttribute("uv", new THREE.BufferAttribute(new Float32Array(cnt * 2), 2));
      } else if (!bucket.hasUv && ext.geo.getAttribute("uv")) {
        ext.geo.deleteAttribute("uv");
      }

      bucket.geos.push(ext.geo);
      totalTris += ext.triCount;
    };

    const addFromContainer = (
      container: THREE.Object3D,
      bucketName: string,
      opts: { forceVertexColors?: boolean; stripTexture?: boolean } = {}
    ) => {
      container.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh || !isVisibleInTree(mesh)) return;
        if (mesh === pier.ccsBathyMesh) return;
        const ud = mesh.userData as ClickableUserData | undefined;
        if (ud?.noExport && !opts.forceVertexColors) return;
        pushMeshToBucket(mesh, bucketName, opts);
      });
    };

    // 1. MacMillan Pier Hero Structures
    if (scope === "pier" || scope === "center" || scope === "camera" || scope === "peninsula") {
      addFromContainer(pier.pierInner, "MacMillan_Pier", {
        stripTexture: true,
      });
    }

    // 2. Town Buildings (3,282)
    if (isVisibleInTree(townBuildings.group)) {
      for (const ch of townBuildings.chunks) {
        if (!isVisibleInTree(ch.mesh)) continue;
        pushMeshToBucket(ch.mesh, `Town_Buildings_${ch.id}`, {
          forceVertexColors: true,
          stripTexture: true,
        });
      }
    }

    // 3. Hero Landmarks (11)
    if (isVisibleInTree(landmarks.group)) {
      addFromContainer(landmarks.group, "Town_Landmarks", { stripTexture: true });
    }

    // 4. Coastal Structures
    if (isVisibleInTree(coastalStructures.group)) {
      addFromContainer(coastalStructures.group, "Coastal_Structures", {
        stripTexture: true,
      });
    }

    // 5. Active Proposed Development Massings
    if (isVisibleInTree(viewshed.massingGroup)) {
      addFromContainer(viewshed.massingGroup, "Proposed_Massings", {
        stripTexture: true,
      });
    }

    // 6. Underground X-Ray Utilities (when visible)
    if (isVisibleInTree(townXray.group)) {
      addFromContainer(townXray.group, "Town_Underground_XRay", {
        stripTexture: true,
      });
    }

    // 6b. GeoJSON Pier Infrastructure (when visible)
    if (pierInfra && isVisibleInTree(pierInfra.group)) {
      addFromContainer(pierInfra.group, "MacMillan_Pier_Infra", {
        stripTexture: true,
      });
    }

    // 7. Optional Terrain & Roads (for localized ROIs)
    if (includeTerrainRoads && bounds) {
      if (isVisibleInTree(roadsAndCanopy.roadsGroup)) {
        pushMeshToBucket(roadsAndCanopy.roadMesh, "Town_Roads", {
          forceVertexColors: true,
          stripTexture: true,
        });
      }
      if (isVisibleInTree(terrain.group)) {
        for (const tMesh of terrain.getRaycastTargets()) {
          const m = tMesh as THREE.Mesh;
          if (!isVisibleInTree(m)) continue;
          pushMeshToBucket(m, "Town_Terrain", {
            forceVertexColors: true,
            stripTexture: true,
          });
        }
      }
    }

    const exportRoot = new THREE.Group();
    exportRoot.name = `Provincetown_${label}`;
    exportRoot.userData.georeference = {
      crs: "EPSG:2249",
      originStatePlaneFtUS: { E0, N0 },
      verticalDatum: "NAVD88",
      units: "US_survey_feet",
      axes: "+X East, +Y Up (ft NAVD88), -Z North",
      scope,
    };
    let meshCount = 0;

    let bIdx = 0;
    for (const bucket of buckets.values()) {
      if (!bucket.geos.length) continue;
      const merged =
        bucket.geos.length === 1
          ? bucket.geos[0]
          : mergeGeometries(bucket.geos, false);
      if (bucket.geos.length > 1) {
        for (const g of bucket.geos) g.dispose();
      }
      if (!merged) continue;
      merged.computeBoundingBox();
      merged.computeBoundingSphere();
      const outMesh = new THREE.Mesh(merged, bucket.mat);
      outMesh.name = `${bucket.label}_${bIdx++}`;
      exportRoot.add(outMesh);
      meshCount++;
    }

    const fileName = `Provincetown_${label}_ROI.${format}`;
    let byteLength = 0;

    try {
      if (format === "glb") {
        const exporter = new GLTFExporter();
        const res = await exporter.parseAsync(exportRoot, {
          binary: true,
          onlyVisible: true,
          embedImages: true,
          maxTextureSize: 256,
        });
        const buf = res as ArrayBuffer;
        byteLength = buf.byteLength;
        triggerDownload(new Blob([buf], { type: "model/gltf-binary" }), fileName);
      } else {
        const objText = serializeGroupToObj(exportRoot, label);
        const blob = new Blob([objText], { type: "text/plain" });
        byteLength = blob.size;
        triggerDownload(blob, fileName);
      }
    } finally {
      exportRoot.traverse((obj) => {
        const m = obj as THREE.Mesh;
        if (m.isMesh) {
          m.geometry?.dispose();
          if (Array.isArray(m.material)) m.material.forEach((mt) => mt.dispose());
          else m.material?.dispose();
        }
      });
    }

    const sizeTxt =
      byteLength >= 1024 * 1024
        ? `${(byteLength / (1024 * 1024)).toFixed(2)} MB`
        : `${Math.max(1, Math.round(byteLength / 1024))} KB`;
    if (statusEl) {
      statusEl.textContent = `Exported ${fileName} (${totalTris.toLocaleString()} tris · ${sizeTxt})`;
    }

    return {
      scope,
      format,
      fileName,
      byteLength,
      triangleCount: totalTris,
      meshCount,
    };
  }

  function setPanelOpen(open: boolean): void {
    panelEl?.classList.toggle("open", open);
    toggleBtn?.classList.toggle("active", open);
  }

  toggleBtn?.addEventListener("click", () => {
    setPanelOpen(!panelEl?.classList.contains("open"));
  });

  scopeSelect?.addEventListener("change", () => {
    if (terrainChk && scopeSelect.value === "peninsula") {
      terrainChk.checked = false;
    }
  });

  document.getElementById("btn-roi-glb")?.addEventListener("click", () => {
    const scope = (scopeSelect?.value as RoiScopeId) || "pier";
    void exportRoi(scope, "glb");
  });

  document.getElementById("btn-roi-obj")?.addEventListener("click", () => {
    const scope = (scopeSelect?.value as RoiScopeId) || "pier";
    void exportRoi(scope, "obj");
  });

  return {
    exportRoi,
    isPanelOpen: () => Boolean(panelEl?.classList.contains("open")),
    setPanelOpen,
  };
}
