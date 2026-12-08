import type { CameraPreset, Datum, PierCurve } from "./types";

/**
 * Canonical Town World Frame Origin (EPSG:2249 MA State Plane Mainland US Survey Feet):
 *   (0, 0, 0) = (E0 = 1013485.78, 0.0 ft NAVD88, N0 = 2846356.57)
 * Axes:
 *   +X = East, +Y = Up (ft NAVD88), -Z = North (+Z = South)
 */
export const E0 = 1013485.78;
export const N0 = 2846356.57;

/** MacMillan Pier local frame constants (2003 TP-090 & 2018 BCE 33925-01). */
export const S0 = 291.05;
export const AZ_DEG = 129.2025;
export const AZ_RAD = (AZ_DEG * Math.PI) / 180;
export const PIER_ROT_Y = Math.PI - AZ_RAD; // +0.8865836 rad (50.7975 deg)

export const UX = Math.sin(AZ_RAD);
export const UY = Math.cos(AZ_RAD);
export const EX = -UY;
export const EY = UX;

/** Vertical datum offsets (NOAA Station 8446121 & BCE 2018 Sheet 8). */
export const NAVD88_IN_MLW = 4.95; // 0.0 ft NAVD88 = +4.95 ft MLW
export const MLLW_OFFSET_FROM_MLW = 0.33; // elev_MLLW = elev_MLW + 0.33 = elev_NAVD88 + 5.28
export const M_TO_FT = 3.280839895;

export const DEFAULT_CURVE: PierCurve = {
  R: 1200.0,
  PC: 198.18,
  PT: 437.81,
  deltaDeg: 11.0 + 26.0 / 60.0 + 30.0 / 3600.0,
};

/** Convert EPSG:2249 (E, N) US Survey ft -> Town World [X_east, Z_south] ft. */
export function statePlaneToTown(easting: number, northing: number): [number, number] {
  return [easting - E0, -(northing - N0)];
}

/** Convert Town World (X, Z) ft -> EPSG:2249 [Easting, Northing] US Survey ft. */
export function townToStatePlane(x: number, z: number): [number, number] {
  return [E0 + x, N0 - z];
}

// Exact NAD83 / Massachusetts Mainland (EPSG:2249) Lambert Conformal Conic constants
const LCC_DEG = Math.PI / 180;
const LCC_A = 6378137.0;
const LCC_F = 1 / 298.257222101;
const LCC_E = Math.sqrt(2 * LCC_F - LCC_F * LCC_F);
const LCC_PHI1 = (41 + 43 / 60) * LCC_DEG;
const LCC_PHI2 = (42 + 41 / 60) * LCC_DEG;
const LCC_PHI0 = 41.0 * LCC_DEG;
const LCC_LAM0 = -71.5 * LCC_DEG;
const LCC_FE = 200000.0;
const LCC_FN = 750000.0;
const LCC_M_TO_FTUS = 3937 / 1200;

function lccM(phi: number): number {
  const s = Math.sin(phi);
  return Math.cos(phi) / Math.sqrt(1 - LCC_E * LCC_E * s * s);
}

function lccT(phi: number): number {
  const s = Math.sin(phi);
  return Math.tan(Math.PI / 4 - phi / 2) / Math.pow((1 - LCC_E * s) / (1 + LCC_E * s), LCC_E / 2);
}

const LCC_M1 = lccM(LCC_PHI1);
const LCC_M2 = lccM(LCC_PHI2);
const LCC_T1 = lccT(LCC_PHI1);
const LCC_T2 = lccT(LCC_PHI2);
const LCC_T0 = lccT(LCC_PHI0);
const LCC_N = (Math.log(LCC_M1) - Math.log(LCC_M2)) / (Math.log(LCC_T1) - Math.log(LCC_T2));
const LCC_F_CONST = LCC_M1 / (LCC_N * Math.pow(LCC_T1, LCC_N));
const LCC_RHO0 = LCC_A * LCC_F_CONST * Math.pow(LCC_T0, LCC_N);

/** Convert WGS84 (lonDeg, latDeg) EPSG:4326 -> EPSG:2249 [Easting, Northing] US Survey ft. */
export function lonLatToStatePlane2249(lonDeg: number, latDeg: number): [number, number] {
  const phi = latDeg * LCC_DEG;
  const lam = lonDeg * LCC_DEG;
  const rho = LCC_A * LCC_F_CONST * Math.pow(lccT(phi), LCC_N);
  const theta = LCC_N * (lam - LCC_LAM0);
  const eMeters = LCC_FE + rho * Math.sin(theta);
  const nMeters = LCC_FN + LCC_RHO0 - rho * Math.cos(theta);
  return [eMeters * LCC_M_TO_FTUS, nMeters * LCC_M_TO_FTUS];
}

/** Convert WGS84 (lonDeg, latDeg) EPSG:4326 -> Town Canonical World [X_east, Z_south] ft. */
export function lonLatToTownXZ(lonDeg: number, latDeg: number): [number, number] {
  const [e, n] = lonLatToStatePlane2249(lonDeg, latDeg);
  return statePlaneToTown(e, n);
}

/** Convert EPSG:2249 (E, N) US Survey ft -> WGS84 [lonDeg, latDeg] EPSG:4326. */
export function statePlane2249ToLonLat(easting: number, northing: number): [number, number] {
  const eMeters = easting / LCC_M_TO_FTUS;
  const nMeters = northing / LCC_M_TO_FTUS;
  const de = eMeters - LCC_FE;
  const dn = LCC_RHO0 - (nMeters - LCC_FN);
  const rho = Math.sign(LCC_N) * Math.hypot(de, dn);
  const theta = Math.atan2(de, dn);
  const lam = LCC_LAM0 + theta / LCC_N;
  const t = Math.pow(rho / (LCC_A * LCC_F_CONST), 1 / LCC_N);
  let phi = Math.PI / 2 - 2 * Math.atan(t);
  for (let i = 0; i < 8; i++) {
    const sinPhi = Math.sin(phi);
    phi =
      Math.PI / 2 -
      2 *
        Math.atan(
          t * Math.pow((1 - LCC_E * sinPhi) / (1 + LCC_E * sinPhi), LCC_E / 2)
        );
  }
  return [lam / LCC_DEG, phi / LCC_DEG];
}

/** Convert Town Canonical World (X_east, Z_south) ft -> WGS84 [lonDeg, latDeg] EPSG:4326. */
export function townXZToLonLat(x: number, z: number): [number, number] {
  const [e, n] = townToStatePlane(x, z);
  return statePlane2249ToLonLat(e, n);
}

/** Convert MacMillan Pier local (x_p, z_p) ft -> WGS84 [lonDeg, latDeg] EPSG:4326. */
export function pierLocalToLonLat(xp: number, zp: number): [number, number] {
  const [e, n] = pierLocalToStatePlane(xp, zp);
  return statePlane2249ToLonLat(e, n);
}

/** Convert MacMillan Pier local (x_p, y_mlw, z_p) -> Town World [X, Y_navd88, Z] ft. */
export function pierLocalToTown(xp: number, ypMlw: number, zp: number): [number, number, number] {
  const dz = zp - S0;
  return [
    -xp * Math.cos(AZ_RAD) + dz * Math.sin(AZ_RAD),
    ypMlw - NAVD88_IN_MLW,
    -xp * Math.sin(AZ_RAD) - dz * Math.cos(AZ_RAD),
  ];
}

/** Convert MacMillan Pier local 2D (x_p, z_p) -> Town World [X, Z] ft. */
export function pierLocalXZToTown(xp: number, zp: number): [number, number] {
  const dz = zp - S0;
  return [
    -xp * Math.cos(AZ_RAD) + dz * Math.sin(AZ_RAD),
    -xp * Math.sin(AZ_RAD) - dz * Math.cos(AZ_RAD),
  ];
}

/** Convert Town World (X, Y_navd88, Z) -> MacMillan Pier local [x_p, y_mlw, z_p] ft. */
export function townToPierLocal(x: number, yNavd88: number, z: number): [number, number, number] {
  return [
    -x * Math.cos(AZ_RAD) - z * Math.sin(AZ_RAD),
    yNavd88 + NAVD88_IN_MLW,
    S0 + x * Math.sin(AZ_RAD) - z * Math.cos(AZ_RAD),
  ];
}

/** Convert Town World 2D (X, Z) -> MacMillan Pier local [x_p, z_p] ft. */
export function townXZToPierLocal(x: number, z: number): [number, number] {
  return [
    -x * Math.cos(AZ_RAD) - z * Math.sin(AZ_RAD),
    S0 + x * Math.sin(AZ_RAD) - z * Math.cos(AZ_RAD),
  ];
}

/** Convert MacMillan Pier local (x_p, z_p) -> EPSG:2249 [E, N] US Survey ft. */
export function pierLocalToStatePlane(xp: number, zp: number): [number, number] {
  const dz = zp - S0;
  return [E0 + dz * UX + xp * EX, N0 + dz * UY + xp * EY];
}

/** Convert EPSG:2249 (E, N) US Survey ft -> MacMillan Pier local [x_p, z_p] ft. */
export function statePlaneToPierLocal(easting: number, northing: number): [number, number] {
  const de = easting - E0;
  const dn = northing - N0;
  return [de * EX + dn * EY, S0 + de * UX + dn * UY];
}

/** Returns pier-local [x_west, z_pos, heading_rad] for station s (ft from STA 0+00). */
export function pierWestEdge(s: number, curve: PierCurve = DEFAULT_CURVE): [number, number, number] {
  const { R, PC, PT, deltaDeg } = curve;
  const delta = (deltaDeg * Math.PI) / 180;
  if (s >= PT) return [0, s, 0];
  if (s >= PC) {
    const th = (PT - s) / R;
    return [-R * (1 - Math.cos(th)), PT - R * Math.sin(th), th];
  }
  const xpc = -R * (1 - Math.cos(delta));
  const zpc = PT - R * Math.sin(delta);
  const d = PC - s;
  return [xpc - d * Math.sin(delta), zpc - d * Math.cos(delta), delta];
}

/** Returns pier-local [x_p, z_p] at station s and eastOffset (ft) from west pier edge. */
export function pierPoint(
  s: number,
  eastOffset: number,
  curve: PierCurve = DEFAULT_CURVE
): [number, number] {
  const [xw, zw, h] = pierWestEdge(s, curve);
  return [xw + eastOffset * Math.cos(h), zw - eastOffset * Math.sin(h)];
}

/** Approximate inverse station (ft from STA 0+00) given pier-local (x_p, z_p). */
export function approxStation(xp: number, zp: number, curve: PierCurve = DEFAULT_CURVE): number {
  if (zp >= curve.PT) return zp;
  const th = Math.atan2(curve.PT - zp, xp + curve.R);
  const delta = (curve.deltaDeg * Math.PI) / 180;
  if (th <= delta) return curve.PT - curve.R * th;
  const xpc = -curve.R * (1 - Math.cos(delta));
  const zpc = curve.PT - curve.R * Math.sin(delta);
  const d = (xpc - xp) * Math.sin(delta) + (zpc - zp) * Math.cos(delta);
  return curve.PC - d;
}

/** Approximate station (ft from STA 0+00) given Town World (X, Z). */
export function approxStationTown(x: number, z: number, curve: PierCurve = DEFAULT_CURVE): number {
  const [xp, zp] = townXZToPierLocal(x, z);
  return approxStation(xp, zp, curve);
}

/** Compass azimuth (0=N, 90=E, 180=S, 270=W) -> unit Town World XZ vector [sin, -cos]. */
export function azDegToTownXZ(azDeg: number): [number, number] {
  const azRad = (azDeg * Math.PI) / 180;
  return [Math.sin(azRad), -Math.cos(azRad)];
}

/** Compass SVG rotation (deg) from camera forward XZ vector in Town World Frame. */
export function compassDegFromCamDir(camDirX: number, camDirZ: number): number {
  return (-Math.atan2(camDirX, -camDirZ) * 180) / Math.PI;
}

/** Convert canonical ft NAVD88 elevation -> target vertical datum (ft). */
export function convertElevation(navd88Ft: number, toDatum: Datum): number {
  switch (toDatum) {
    case "NAVD88":
      return navd88Ft;
    case "MLW":
      return navd88Ft + NAVD88_IN_MLW;
    case "MLLW":
      return navd88Ft + NAVD88_IN_MLW + MLLW_OFFSET_FROM_MLW;
  }
}

/** Convert elevation in `fromDatum` -> canonical ft NAVD88. */
export function toNavd88(val: number, fromDatum: Datum): number {
  switch (fromDatum) {
    case "NAVD88":
      return val;
    case "MLW":
      return val - NAVD88_IN_MLW;
    case "MLLW":
      return val - (NAVD88_IN_MLW + MLLW_OFFSET_FROM_MLW);
  }
}

/** Format elevation in the selected datum with explicit sign. */
export function formatElev(navd88Ft: number, datum: Datum, decimals = 2): string {
  const v = convertElevation(navd88Ft, datum);
  return `${v >= 0 ? "+" : ""}${v.toFixed(decimals)} ft ${datum}`;
}

/** Format stationing as `XX+YY`. */
export function formatStation(staFt: number): string {
  const clamped = Math.max(0, staFt);
  const hundreds = Math.floor(clamped / 100);
  const rem = Math.round(clamped % 100);
  if (rem === 100) return `${hundreds + 1}+00`;
  return `${hundreds}+${String(rem).padStart(2, "0")}`;
}

/** Transform a pier-local camera preset into the canonical North-Up Town World Frame. */
export function pierPresetToTown(preset: CameraPreset): CameraPreset {
  const [tx, ty, tz] = pierLocalToTown(preset.target[0], preset.target[1], preset.target[2]);
  return {
    target: [tx, ty, tz],
    radius: preset.radius,
    theta: preset.theta + PIER_ROT_Y,
    phi: preset.phi,
  };
}
