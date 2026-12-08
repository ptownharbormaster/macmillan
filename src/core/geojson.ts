import {
  M_TO_FT,
  lonLatToTownXZ,
  statePlaneToTown,
  toNavd88,
  townXZToLonLat,
} from "./coords";

export type GeoJsonCrsKind = "EPSG:4326" | "EPSG:2249" | "TOWN_LOCAL";

export type NormalizedCoord = {
  x: number;
  z: number;
  zElevMeters: number | null;
  crs: GeoJsonCrsKind;
};

export type GeoJsonFeatureLike = {
  type?: string;
  id?: string | number;
  properties?: Record<string, unknown> | null;
  geometry?: { type?: string; coordinates?: unknown } | null;
};

export type GeoJsonCollectionLike = {
  type?: string;
  crs?: { properties?: { name?: string } };
  features?: GeoJsonFeatureLike[];
  geometry?: { type?: string; coordinates?: unknown } | null;
  properties?: Record<string, unknown> | null;
  coordinates?: unknown;
};

function parseOptionalFinite(val: unknown): number | null {
  if (val === undefined || val === null || typeof val === "boolean") return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/** Inspect optional legacy GeoJSON `crs.properties.name` header to force EPSG:4326 or EPSG:2249. */
export function detectCollectionCrs(parsed: GeoJsonCollectionLike): "4326" | "2249" | undefined {
  const crsName = String(parsed?.crs?.properties?.name ?? "").toUpperCase();
  if (!crsName) return undefined;
  if (crsName.includes("2249")) return "2249";
  if (
    crsName.includes("4326") ||
    crsName.includes("CRS84") ||
    crsName.includes("WGS84") ||
    crsName.includes("WGS 84")
  ) {
    return "4326";
  }
  return undefined;
}

/**
 * Normalize a GeoJSON coordinate `[x, y, z?]` from EPSG:4326, EPSG:2249 ftUS, or Town Local ft
 * into Town Canonical World `[x, z]` ft plus optional 3D Z elevation in meters.
 */
export function detectAndConvertGeoJsonCoord(
  coord: number[],
  forceCrs?: "4326" | "2249"
): NormalizedCoord {
  const xRaw = Number(coord[0]);
  const yRaw = Number(coord[1]);
  const zElevMeters = coord.length >= 3 ? parseOptionalFinite(coord[2]) : null;

  if (
    forceCrs === "4326" ||
    (!forceCrs && Math.abs(xRaw) <= 180 && Math.abs(yRaw) <= 90 && xRaw < 0 && yRaw > 0)
  ) {
    const [x, z] = lonLatToTownXZ(xRaw, yRaw);
    return { x, z, zElevMeters, crs: "EPSG:4326" };
  }

  if (forceCrs === "2249" || (!forceCrs && xRaw > 500000 && yRaw > 1500000)) {
    const [x, z] = statePlaneToTown(xRaw, yRaw);
    return { x, z, zElevMeters, crs: "EPSG:2249" };
  }

  return { x: xRaw, z: yRaw, zElevMeters, crs: "TOWN_LOCAL" };
}

/**
 * Parse a GeoJSON FeatureCollection, Feature, or bare Geometry string into normalized feature entries
 * along with any collection-level CRS hint.
 */
export function parseGeoJsonFeatures(text: string): {
  features: GeoJsonFeatureLike[];
  forceCrs?: "4326" | "2249";
} {
  const parsed = JSON.parse(text) as GeoJsonCollectionLike | null;
  if (!parsed || typeof parsed !== "object") {
    return { features: [], forceCrs: undefined };
  }

  const forceCrs = detectCollectionCrs(parsed);
  let features: GeoJsonFeatureLike[];

  if (parsed.type === "FeatureCollection" && Array.isArray(parsed.features)) {
    features = parsed.features.filter(
      (f): f is GeoJsonFeatureLike => Boolean(f && typeof f === "object")
    );
  } else if (parsed.type === "Feature") {
    const maybeId = (parsed as { id?: unknown }).id;
    const feat: GeoJsonFeatureLike = {
      type: "Feature",
      properties: parsed.properties ?? {},
      geometry: parsed.geometry ?? null,
    };
    if (typeof maybeId === "string" || typeof maybeId === "number") {
      feat.id = maybeId;
    }
    features = [feat];
  } else if (parsed.type && parsed.coordinates !== undefined) {
    features = [
      {
        type: "Feature",
        properties: {},
        geometry: { type: parsed.type, coordinates: parsed.coordinates },
      },
    ];
  } else {
    features = [];
  }

  return { features, forceCrs };
}

/**
 * Resolve canonical ft NAVD88 elevation from feature properties or GeoJSON Z coordinate.
 * Priority: elev_navd88_ft -> elev_mlw_ft -> elev_mllw_ft -> invert_ft -> zElevMeters * M_TO_FT -> fallbackNavd88Ft.
 */
export function resolveFeatureElevationNavd88(
  props: Record<string, unknown>,
  zElevMeters: number | null,
  fallbackNavd88Ft: number
): number {
  const elevNavd88 = parseOptionalFinite(props.elev_navd88_ft);
  if (elevNavd88 !== null) return elevNavd88;

  const elevMlw = parseOptionalFinite(props.elev_mlw_ft);
  if (elevMlw !== null) return toNavd88(elevMlw, "MLW");

  const elevMllw = parseOptionalFinite(props.elev_mllw_ft);
  if (elevMllw !== null) return toNavd88(elevMllw, "MLLW");

  const invertFt = parseOptionalFinite(props.invert_ft);
  if (invertFt !== null) return invertFt;

  if (zElevMeters !== null && Number.isFinite(zElevMeters)) {
    return zElevMeters * M_TO_FT;
  }

  return fallbackNavd88Ft;
}

function round7(n: number): number {
  const r = Math.round(n * 1e7) / 1e7;
  return r === 0 ? 0 : r;
}

function round3(n: number): number {
  const r = Math.round(n * 1e3) / 1e3;
  return r === 0 ? 0 : r;
}

function isNestedRings(
  pts: Array<[number, number]> | Array<Array<[number, number]>>
): pts is Array<Array<[number, number]>> {
  return pts.length > 0 && Array.isArray(pts[0][0]);
}

function toPosition4326(
  townPt: [number, number],
  elevNavd88Ft: number | undefined,
  includeZ: boolean
): number[] {
  const [lon, lat] = townXZToLonLat(townPt[0], townPt[1]);
  if (includeZ && elevNavd88Ft !== undefined && Number.isFinite(elevNavd88Ft)) {
    return [round7(lon), round7(lat), round3(elevNavd88Ft / M_TO_FT)];
  }
  return [round7(lon), round7(lat)];
}

function signedArea2(closedRing: number[][]): number {
  let area2 = 0;
  for (let i = 0; i < closedRing.length - 1; i++) {
    const [x0, y0] = closedRing[i];
    const [x1, y1] = closedRing[i + 1];
    area2 += x0 * y1 - x1 * y0;
  }
  return area2;
}

function cleanProperties(props: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(props)) {
    if (val === undefined) continue;
    if (typeof val === "number" && !Number.isFinite(val)) continue;
    out[key] = val;
  }
  return out;
}

/**
 * Export Town Canonical World features to a clean RFC 7946 EPSG:4326 GeoJSON FeatureCollection string.
 * `[lon, lat]` coordinates are rounded to 7 decimals; optional Z in meters (`navd88Ft / M_TO_FT`) to 3 decimals.
 */
export function exportFeatureCollection4326(
  features: Array<{
    geometryType: "Point" | "LineString" | "Polygon";
    townPoints: Array<[number, number]> | Array<Array<[number, number]>>;
    townElevNavd88?: number | number[];
    includeZ?: boolean;
    properties: Record<string, unknown>;
  }>
): string {
  const geoFeatures: Array<{
    type: "Feature";
    properties: Record<string, unknown>;
    geometry: {
      type: "Point" | "LineString" | "Polygon";
      coordinates: unknown;
    };
  }> = [];

  for (const feat of features) {
    const includeZ = Boolean(feat.includeZ);
    const elevSpec = feat.townElevNavd88;
    const props = cleanProperties(feat.properties ?? {});

    const getElevAt = (idx: number): number | undefined => {
      if (typeof elevSpec === "number") return elevSpec;
      if (Array.isArray(elevSpec)) return elevSpec[idx];
      return undefined;
    };

    if (feat.geometryType === "Point") {
      const pt = isNestedRings(feat.townPoints) ? feat.townPoints[0]?.[0] : feat.townPoints[0];
      if (!pt) continue;
      geoFeatures.push({
        type: "Feature",
        properties: props,
        geometry: {
          type: "Point",
          coordinates: toPosition4326(pt, getElevAt(0), includeZ),
        },
      });
    } else if (feat.geometryType === "LineString") {
      const linePts = isNestedRings(feat.townPoints)
        ? (feat.townPoints[0] ?? [])
        : feat.townPoints;
      if (linePts.length < 2) continue;
      const coords = linePts.map((pt, i) => toPosition4326(pt, getElevAt(i), includeZ));
      geoFeatures.push({
        type: "Feature",
        properties: props,
        geometry: {
          type: "LineString",
          coordinates: coords,
        },
      });
    } else if (feat.geometryType === "Polygon") {
      const rings = isNestedRings(feat.townPoints) ? feat.townPoints : [feat.townPoints];
      const outRings: number[][][] = [];
      for (let rIdx = 0; rIdx < rings.length; rIdx++) {
        const ring = rings[rIdx];
        if (ring.length < 3) continue;
        const coords = ring.map((pt, i) =>
          toPosition4326(pt, rIdx === 0 ? getElevAt(i) : typeof elevSpec === "number" ? elevSpec : undefined, includeZ)
        );
        const first = coords[0];
        const last = coords[coords.length - 1];
        if (first[0] !== last[0] || first[1] !== last[1]) {
          coords.push([...first]);
        }
        if (coords.length >= 4) {
          const area2 = signedArea2(coords);
          if (rIdx === 0 && area2 < 0) coords.reverse();
          else if (rIdx > 0 && area2 > 0) coords.reverse();
        }
        outRings.push(coords);
      }
      if (outRings.length === 0) continue;
      geoFeatures.push({
        type: "Feature",
        properties: props,
        geometry: {
          type: "Polygon",
          coordinates: outRings,
        },
      });
    }
  }

  return JSON.stringify(
    {
      type: "FeatureCollection",
      features: geoFeatures,
    },
    null,
    2
  );
}
