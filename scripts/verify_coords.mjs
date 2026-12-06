import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as THREE from "three";
import ts from "typescript";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

// Load actual TypeScript module src/core/coords.ts by transpiling in-memory via TypeScript
const coordsTsPath = path.join(ROOT_DIR, "src", "core", "coords.ts");
const coordsSource = fs.readFileSync(coordsTsPath, "utf-8");
const transpiled = ts.transpileModule(coordsSource, {
  compilerOptions: {
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

const tmpModulePath = path.join(ROOT_DIR, ".tmp_verify_coords.mjs");
fs.writeFileSync(tmpModulePath, transpiled, "utf-8");

let coords;
try {
  coords = await import(pathToFileURL(tmpModulePath).href);
} finally {
  fs.rmSync(tmpModulePath, { force: true });
}

const pierDataPath = path.join(
  ROOT_DIR,
  "public",
  "data",
  "pier",
  "macmillan_pier.json"
);
const pierData = JSON.parse(fs.readFileSync(pierDataPath, "utf-8"));

// Authoritative 2018 BCE Stamped Control Points A-I (EPSG:2249 ftUS) from build_digital_twin.py
const BCE_CONTROL_SP = {
  A: [1013797.11, 2846239.52],
  B: [1013955.7, 2846433.95],
  H: [1013926.67, 2846097.88],
  I: [1014101.37, 2846312.07],
  C: [1014005.97, 2846513.79],
  D: [1014182.99, 2846425.98],
  E: [1014489.2, 2846176.22],
  F: [1013925.19, 2846091.2],
  G: [1013874.35, 2846132.86],
};

console.log("=== 1. BCE Control Points A-I: statePlaneToTown vs pierLocalToTown & Three.js Matrix ===");

// Build actual Three.js pierRoot + pierInner hierarchy to verify 3D scene graph math too
const pierRoot = new THREE.Group();
pierRoot.rotation.y = coords.PIER_ROT_Y;
const pierInner = new THREE.Group();
pierInner.position.set(0, -coords.NAVD88_IN_MLW, -coords.S0);
pierRoot.add(pierInner);
pierRoot.updateMatrixWorld(true);

let maxDiscFt = 0;
for (const [id, [e, n]] of Object.entries(BCE_CONTROL_SP)) {
  const cpLocal = pierData.controlPoints[id];
  assert(cpLocal, `Missing control point ${id} in macmillan_pier.json`);

  const [txSp, tzSp] = coords.statePlaneToTown(e, n);
  const [txLocal, tyLocal, tzLocal] = coords.pierLocalToTown(cpLocal[0], 4.95, cpLocal[1]);

  const dx = txSp - txLocal;
  const dz = tzSp - tzLocal;
  const dist = Math.hypot(dx, dz);
  maxDiscFt = Math.max(maxDiscFt, dist);

  // Verify Three.js Group transform matches pierLocalToTown identically
  const worldVec = new THREE.Vector3(cpLocal[0], 4.95, cpLocal[1]).applyMatrix4(
    pierInner.matrixWorld
  );
  const matrixErr = Math.hypot(
    worldVec.x - txLocal,
    worldVec.y - tyLocal,
    worldVec.z - tzLocal
  );
  assert(
    matrixErr < 1e-6,
    `Three.js pierRoot/pierInner matrix mismatch on ${id}: ${matrixErr}`
  );

  // Verify inverse roundtrips
  const [eBack, nBack] = coords.townToStatePlane(txSp, tzSp);
  assert(
    Math.hypot(eBack - e, nBack - n) < 1e-9,
    `State Plane roundtrip mismatch on ${id}`
  );
  const [xpBack, ypBack, zpBack] = coords.townToPierLocal(txLocal, tyLocal, tzLocal);
  assert(
    Math.hypot(xpBack - cpLocal[0], ypBack - 4.95, zpBack - cpLocal[1]) < 1e-9,
    `Pier-local roundtrip mismatch on ${id}`
  );

  console.log(
    `  ${id}: spTown=(${txSp.toFixed(3)}, ${tzSp.toFixed(3)}) ` +
      `pierTown=(${txLocal.toFixed(3)}, ${tzLocal.toFixed(3)}) ` +
      `diff=${dist.toFixed(4)} ft`
  );
  assert(
    dist < 0.05,
    `Control point ${id} discrepancy ${dist.toFixed(4)} ft exceeds 0.05 ft tolerance`
  );
}
console.log(`  PASS: max control point discrepancy = ${maxDiscFt.toFixed(5)} ft (< 0.05 ft)\n`);

console.log("=== 2. Vertical Datum Offsets & Roundtrips (NAVD88 / MLW / MLLW) ===");
const testElevsNavd88 = [-20.0, -5.28, -4.95, 0.0, 4.35, 11.58, 14.0];
for (const navd of testElevsNavd88) {
  for (const datum of ["NAVD88", "MLW", "MLLW"]) {
    const converted = coords.convertElevation(navd, datum);
    const roundtrip = coords.toNavd88(converted, datum);
    const err = Math.abs(roundtrip - navd);
    assert(err < 1e-12, `Datum ${datum} roundtrip error ${err}`);
  }
}
assert.equal(coords.convertElevation(0, "MLW"), 4.95);
assert.equal(coords.convertElevation(0, "MLLW"), 5.28);
assert(Math.abs(coords.toNavd88(9.3, "MLW") - 4.35) < 1e-12);
assert(Math.abs(coords.toNavd88(5.28, "MLLW") - 0.0) < 1e-12);
console.log("  PASS: 0.0 NAVD88 = +4.95 MLW = +5.28 MLLW; all roundtrips < 1e-12 ft\n");

console.log("=== 3. Azimuth Vectors & Compass Rotation ===");
const [nx, nz] = coords.azDegToTownXZ(0);
const [ex, ez] = coords.azDegToTownXZ(90);
const [sx, sz] = coords.azDegToTownXZ(180);
const [wx, wz] = coords.azDegToTownXZ(270);
assert(Math.hypot(nx - 0, nz - -1) < 1e-12, "0 deg must be North (0, -1)");
assert(Math.hypot(ex - 1, ez - 0) < 1e-12, "90 deg must be East (1, 0)");
assert(Math.hypot(sx - 0, sz - 1) < 1e-12, "180 deg must be South (0, 1)");
assert(Math.hypot(wx - -1, wz - 0) < 1e-12, "270 deg must be West (-1, 0)");

// Pier axis (+z_p) must point along AZ = 129.2025 deg
const [p0x, p0z] = coords.pierLocalXZToTown(0, coords.S0);
const [p1x, p1z] = coords.pierLocalXZToTown(0, coords.S0 + 1);
const [azX, azZ] = coords.azDegToTownXZ(coords.AZ_DEG);
assert(
  Math.hypot(p1x - p0x - azX, p1z - p0z - azZ) < 1e-12,
  "Pier seaward axis must match azDegToTownXZ(129.2025)"
);

// Compass rotation
assert(Math.abs(coords.compassDegFromCamDir(0, -1) - 0) < 1e-12);
assert(Math.abs(coords.compassDegFromCamDir(1, 0) - -90) < 1e-12);
assert(Math.abs(coords.compassDegFromCamDir(-1, 0) - 90) < 1e-12);
console.log("  PASS: North-Up Town azimuths, pier axis 129.2025°, and compass rotation verified.\n");
