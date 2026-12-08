import type * as THREE from "three";

export type Datum = "NAVD88" | "MLW" | "MLLW";

export type VisualizationMode = "realistic" | "xray" | "condition" | "bathy";

export type WeatherKind =
  | "clear"
  | "partly_cloudy"
  | "overcast"
  | "fog"
  | "rain"
  | "snow";

export interface PierCurve {
  R: number;
  PC: number;
  PT: number;
  deltaDeg: number;
}

export interface PierMeta {
  facility: string;
  location: string;
  crs: string;
  verticalDatum: string;
  azimuthDeg: number;
  curve: PierCurve;
  datums: Record<string, number>;
}

export interface BathymetryGrid {
  xMin: number;
  xMax: number;
  dx: number;
  nx: number;
  zMin: number;
  zMax: number;
  dz: number;
  nz: number;
  values: number[];
  source: string;
}

export interface CcsBathymetryGrid {
  xMin: number;
  xMax: number;
  dx: number;
  nx: number;
  zMin: number;
  zMax: number;
  dz: number;
  nz: number;
  scale: number;
  nodata: number;
  validCells: number;
  minMlwFt: number;
  maxMlwFt: number;
  b64: string;
  source: string;
}

export interface CcsTarget {
  name: string;
  uclass: string;
  x: number;
  z: number;
  len_m: number;
  wid_m: number;
  h_m: number;
  date: string;
}

export interface CcsVectors {
  eelgrass: Array<Array<[number, number]>>;
  targets: CcsTarget[];
}

export interface WestFloatSpace {
  space: string;
  licensee: string;
  ch_from: number;
  ch_to: number;
  ch_mid: number;
  width_ft: number;
  depth_ft: number;
  poly: Array<[number, number]>;
  center: [number, number];
}

export type ControlPoints = Record<
  "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I",
  [number, number]
>;

export interface BentInfo {
  num: number;
  s: number;
  xw: number;
  zw: number;
  h: number;
  width: number;
  zone: "approach" | "bumpout" | "main";
  deckEl: number;
  capBot: number;
  pilesEast: number[];
}

export interface TBentInfo {
  num: number;
  x: number;
  zStart: number;
  zEnd: number;
  deckElNorth: number;
  deckElSouth: number;
  capBotNorth: number;
  capBotSouth: number;
  pilesZ: number[];
}

export interface InspectionInfo {
  title: string;
  built: string;
  dims: string;
  elev: string;
  structure: string;
  rating: string;
  ratingColor: string;
  source: string;
}

export interface PierData {
  meta: PierMeta;
  bathymetry: BathymetryGrid;
  ccsBathy: CcsBathymetryGrid;
  ccsVectors: CcsVectors;
  westFloats: WestFloatSpace[];
  controlPoints: ControlPoints;
  bents: BentInfo[];
  tBents: TBentInfo[];
  inspections: Record<string, InspectionInfo>;
}

export type PierLayerKey =
  | "pierDeck"
  | "substructure"
  | "fingers"
  | "marina"
  | "westFloats"
  | "watersheet"
  | "buildings"
  | "ferry"
  | "utilities"
  | "vessels"
  | "ccsBathy"
  | "ccsVectors"
  | "shore"
  | "townBuildings"
  | "landmarks"
  | "roads"
  | "canopy"
  | "modernization"
  | "coastalStructures"
  | "femaZones"
  | "adaptationBarriers"
  | "waveExposure"
  | "ukcOverlay"
  | "moorings"
  | "eelgrass"
  | "navAids"
  | "vesselTraffic"
  | "emergencyRoutes"
  | "townXray"
  | "pierInfra";

export interface LayerRegistry {
  groups: Record<string, THREE.Group>;
  registerLayer: (id: string, group: THREE.Group, visible?: boolean) => THREE.Group;
  getLayer: (id: string) => THREE.Group | undefined;
  setVisible: (id: string, visible: boolean) => void;
  isVisible: (id: string) => boolean;
}

export interface Label3D {
  text: string;
  pos: THREE.Vector3;
  el: HTMLDivElement;
  isProposed: boolean;
  layerId?: string;
  minDistFt?: number;
  maxDistFt?: number;
}

export interface TideDynamicItem {
  onTide: (waterNAVD88: number, waterMLW: number) => void;
}

export interface ConditionMeshEntry {
  mesh: THREE.Mesh;
  origMat: THREE.Material | THREE.Material[];
  ratingColor: number;
}

export interface ClickableUserData {
  inspKey?: string;
  customData?: unknown;
  noExport?: boolean;
  condMat?: THREE.MeshStandardMaterial;
}

export interface InspectorPayload {
  inspKey: string;
  customData?: unknown;
  hitPoint?: THREE.Vector3;
  faceIndex?: number | null;
  instanceId?: number | null;
  hitObject?: THREE.Object3D;
}

export type RoofType = "gable" | "hip" | "flat" | "shed";

export interface BuildingRecord {
  id: string;
  ring: Array<[number, number]>;
  holes?: Array<Array<[number, number]>>;
  cx: number;
  cz: number;
  groundNavd88Ft: number;
  groundMinFt: number;
  eaveFt: number;
  ridgeFt: number;
  roofType: RoofType;
  areaSqFt: number;
  locId: string | null;
  addr: string | null;
  useCode: string | null;
  useDesc: string | null;
  zoning: string | null;
  yearBuilt: number | null;
  stories: number | null;
  style: string | null;
  bldgVal: number | null;
  totalVal: number | null;
  neighborhood?: string;
}

export interface NeighborhoodMeta {
  id: string;
  name: string;
  file: string;
  count: number;
  bounds: {
    xMin: number;
    xMax: number;
    zMin: number;
    zMax: number;
  };
}

export interface BuildingsManifest {
  version: number;
  totalBuildings: number;
  parcelJoinCount: number;
  parcelJoinRate: number;
  landmarksFile: string;
  searchIndexFile: string;
  searchIndexCount: number;
  neighborhoods: NeighborhoodMeta[];
}

export interface LandmarkRecord {
  id: string;
  name: string;
  category: string;
  neighborhood: string;
  addr: string;
  locId: string | null;
  maskedStructIds: string[];
  epsg2249: [number, number];
  townXYZ: [number, number, number];
  groundNavd88Ft: number;
  groundMinFt: number;
  heightFt: number;
  topNavd88Ft: number;
  areaSqFt: number;
  footprintXZ: Array<[number, number]>;
  description: string;
  runway?: {
    ref: string;
    widthFt: number;
    lengthFt: number;
    pts: Array<[number, number, number]>;
  };
}

export type RoadClass = "route6" | "arterial" | "commercial" | "local" | "trail" | "runway";

export interface RoadSegment {
  id: string;
  name: string;
  cls: RoadClass;
  oneway: boolean;
  widthFt: number;
  lengthFt: number;
  minElevFt: number;
  maxElevFt: number;
  pts: Array<[number, number, number]>;
}

export type SearchIndexEntry = [
  id: string,
  title: string,
  subtitle: string,
  x: number,
  y: number,
  z: number,
  neighborhood: string,
];

export interface CameraPreset {
  target: [number, number, number];
  radius: number;
  theta: number;
  phi: number;
}

export interface EnvState {
  hour: number;
  isoDate: string;
  weather: WeatherKind;
  windKt: number;
  windDirDeg: number;
  windCustom: boolean;
}

export type FloodMode = "connected" | "mcfrm2030" | "mcfrm2050" | "mcfrm2070";

export type ScenarioId =
  | "ryder_dune"
  | "west_end_barriers"
  | "long_point_dike"
  | "east_end_corridor";

export type EgressCorridorKey =
  | "route6"
  | "commercial"
  | "bradford"
  | "west_end"
  | "east_end";

export interface FloodGridSpec {
  id: "town" | "core";
  label: string;
  nx: number;
  nz: number;
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
  dx: number;
  dz: number;
}

export interface FloodScenarioSpec {
  id: ScenarioId;
  name: string;
  shortName: string;
  crestFt: number;
  widthFt: number;
  description: string;
  polylines: Array<Array<[number, number]>>;
  townBin: string;
  coreBin: string;
}

export interface FloodManifest {
  version: number;
  generatedAt: string;
  conventions: {
    crs: string;
    originStatePlaneFtUS: { E0: number; N0: number };
    navd88InMlwFt: number;
    int16Binary: { scaleFt: number; offsetFt: number; nodata: number };
    uint8DepthBinary: {
      scaleFt: number;
      offsetFt: number;
      dryValue: number;
      maxLandFt: number;
      openWaterSentinelByte: number;
    };
  };
  grids: {
    town: FloodGridSpec;
    core: FloodGridSpec;
  };
  layers: {
    demTown: { file: string };
    demCore: { file: string };
    reachBaselineTown: { file: string };
    reachBaselineCore: { file: string };
    compoundPitsTown: { file: string };
    compoundPitsCore: { file: string };
    mcfrm: {
      years: number[];
      outputs: Record<string, { townFile: string; coreFile: string }>;
    };
    femaZones: { file: string; count: number; zoneCounts: Record<string, number> };
    assetExposure: {
      file: string;
      buildingCount: number;
      roadCount: number;
      totalBldgValUsd: number;
      totalPropValUsd: number;
      totalRoadMiles: number;
    };
  };
  scenarios: FloodScenarioSpec[];
  combinedScenario: {
    id: "all";
    name: string;
    townBin: string;
    coreBin: string;
  };
}

export interface ExposureBuilding {
  id: string;
  neighborhood: string;
  groundNavd88Ft: number;
  bldgVal: number | null;
  totalVal: number | null;
  minReach: number;
  scenarios: Record<ScenarioId | "all", number>;
  mcfrm: [number, number, number];
  pitFt: number;
  femaZone: string | null;
  femaBfe?: number;
}

export interface ExposureRoad {
  id: string;
  name: string;
  cls: RoadClass;
  lengthFt: number;
  minElevFt: number;
  minReach: number;
  scenarios: Record<ScenarioId | "all", number>;
  mcfrm: [number, number, number];
  pitFt: number;
  femaZone: string | null;
  femaBfe?: number;
  tags: EgressCorridorKey[];
}

export interface AssetExposureData {
  version: number;
  summary: {
    buildingCount: number;
    roadCount: number;
    totalBldgValUsd: number;
    totalPropValUsd: number;
    totalRoadMiles: number;
    mcfrmFloodedBuildingCounts: Record<string, number>;
    pitImpactedBuildingCounts: Record<string, number>;
    benchmarksByWaterLevelNavd88: Record<string, unknown>;
  };
  buildings: ExposureBuilding[];
  roads: ExposureRoad[];
}

export interface FemaZoneRecord {
  zone: "VE" | "AE" | "AO" | "AH";
  bfe: number | null;
  depth: number | null;
  subty: string | null;
  rings: Array<Array<[number, number]>>;
}

export interface FemaZonesData {
  version: number;
  count: number;
  zoneCounts: Record<string, number>;
  zones: FemaZoneRecord[];
}

export interface CorridorEgressStatus {
  key: EgressCorridorKey;
  label: string;
  floodedSegs: number;
  totalSegs: number;
  maxDepthFt: number;
  impassable: boolean;
}

export interface ImpactScorecardData {
  floodMode: FloodMode;
  waterLevelNAVD88: number;
  effectiveCoastalTideNAVD88: number;
  rainfallInHr: number;
  tideLockFactor: number;
  totalBuildings: number;
  totalRoads: number;
  floodedBuildings: number;
  floodedBuildingPct: number;
  exposedValUsd: number;
  floodedRoadSegs: number;
  floodedRoadMiles: number;
  baselineFloodedBuildings: number;
  baselineExposedValUsd: number;
  baselineFloodedRoadSegs: number;
  baselineFloodedRoadMiles: number;
  savedBuildings: number;
  savedValUsd: number;
  savedRoadSegs: number;
  savedRoadMiles: number;
  activeScenarios: ScenarioId[];
  corridors: CorridorEgressStatus[];
}

export interface FloodAssetTelemetry {
  floodMode: FloodMode;
  waterLevelNAVD88: number;
  rainfallInHr: number;
  baselineMinReach: number;
  mitigatedMinReach: number;
  activeScenarios: ScenarioId[];
  coastalDepthFt: number;
  baselineFlooded: boolean;
  mitigatedFlooded: boolean;
  savedByBarrier: boolean;
  mcfrm: [number, number, number];
  pitFt: number;
  livePondDepthFt: number;
  femaZone: string | null;
  femaBfe?: number;
}

export type MarineWindPresetId = "live" | "sw20" | "se28" | "ne30";

export interface MarineBounds {
  xMin: number;
  xMax: number;
  zMin: number;
  zMax: number;
}

export interface MarineManifest {
  version: number;
  generatedAt: string;
  conventions: {
    crs: string;
    originStatePlaneFtUS: { E0: number; N0: number };
    navd88InMlwFt: number;
    mToFt: number;
  };
  harborBathy: {
    file: string;
    dtype: string;
    endianness: string;
    scaleFt: number;
    offsetFt: number;
    nodata: number;
    nx: number;
    nz: number;
    dx: number;
    dz: number;
    bounds: MarineBounds;
    minFt: number;
    maxFt: number;
  };
  layers: {
    eelgrass: { file: string; count: number; totalAcres: number };
    navigation: {
      file: string;
      navAidCount: number;
      mooringFieldCount: number;
      mooringCount: number;
      fairwayCount: number;
    };
  };
}

export interface EelgrassBed {
  id: string;
  objectId: number | null;
  areaSqFt: number;
  acres: number;
  centroidXZ: [number, number];
  rings: Array<Array<[number, number]>>;
}

export interface EelgrassData {
  version: number;
  source: string;
  count: number;
  totalAcres: number;
  beds: EelgrassBed[];
}

export interface NavAidRecord {
  id: string;
  name: string;
  shortLabel?: string;
  kind: "lighthouse" | "breakwater_light" | "beacon" | "buoy_green" | "buoy_red";
  characteristic: string;
  color: "green" | "red" | "white";
  colorHex: string;
  periodSec: number;
  flashPattern: Array<[number, number]>;
  x: number;
  z: number;
  focalNavd88Ft: number;
  seabedNavd88Ft: number;
  floating: boolean;
  hasExistingLandmark: boolean;
  uscgLlNr: string;
  note: string;
}

export interface MooringFieldRecord {
  id: string;
  name: string;
  colorHex: string;
  xRange: [number, number];
  zRange: [number, number];
  spacingFt: number;
  swingRadiusFt: number;
  maxDraftFt: number;
  mooringCount: number;
  description: string;
}

export interface MooringRecord {
  id: string;
  code: string;
  fieldId: string;
  fieldName: string;
  x: number;
  z: number;
  seabedNavd88Ft: number;
  swingRadiusFt: number;
  maxDraftFt: number;
  status: string;
  vesselType: string;
}

export interface FairwayRecord {
  id: string;
  name: string;
  vesselId: string;
  vesselName: string;
  vesselType: "catamaran_ferry" | "whale_watch" | "trawler" | "harbor_launch";
  role: string;
  draftFt: number;
  lengthFt: number;
  beamFt: number;
  cruiseKt: number;
  harborKt: number;
  minRequiredNavd88Ft: number;
  minSeabedNavd88Ft: number;
  maxSeabedNavd88Ft: number;
  waypoints: Array<[number, number]>;
}

export interface NavigationData {
  version: number;
  crs: string;
  navd88InMlwFt: number;
  navAids: NavAidRecord[];
  mooringFields: MooringFieldRecord[];
  moorings: MooringRecord[];
  fairways: FairwayRecord[];
}

export interface LiveVesselTelemetry {
  id: string;
  name: string;
  callsign: string;
  vesselType: "catamaran_ferry" | "whale_watch" | "trawler" | "harbor_launch";
  role: string;
  draftFt: number;
  lengthFt: number;
  beamFt: number;
  speedKt: number;
  headingDeg: number;
  x: number;
  z: number;
  routeId: string;
  routeName: string;
  status: string;
}

export interface VesselFeedAdapter {
  readonly sourceName: string;
  sampleVessels: (tSec: number) => LiveVesselTelemetry[];
}

export interface MarineOpsState {
  waveExposureVisible: boolean;
  windPreset: MarineWindPresetId;
  activeWindDirDeg: number;
  activeWindKt: number;
  ukcDraftFt: number;
  maxHarborHsFt: number;
  pierHsFt: number;
  groundingCount: number;
  marginalCount: number;
}

export interface AppState {
  datum: Datum;
  waterLevelNAVD88: number;
  tideLabel: string;
  mode: VisualizationMode;
  floodMode: FloodMode;
  rainfallInHr: number;
  activeScenarios: ScenarioId[];
  showLabels: boolean;
  waterOpacity: number;
  measureMode: boolean;
  livePinned: boolean;
  env: EnvState;
}

export type InfraSystemKind = "electrical" | "water" | "sewer" | "ice" | "mechanical";

export type InfraAssetType =
  | "switchgear"
  | "panel"
  | "substation"
  | "pedestal"
  | "ice_machine"
  | "enclosure"
  | "valve"
  | "pump_vault"
  | "crane"
  | "water_main"
  | "sewer_main"
  | "elec_feeder";

export type InfraMountKind = "deck" | "under_deck" | "buried" | "float" | "building";

export type InfraTelemetryMode = "auto" | "manual" | "hybrid";

export type OperationalStatus =
  | "good"
  | "warning"
  | "not_working"
  | "alarm"
  | "comm_lost"
  | "unknown";

export interface PierInfraAsset {
  assetId: string;
  name: string;
  system: InfraSystemKind;
  assetType: InfraAssetType;
  mount: InfraMountKind;
  geometryKind: "point" | "line";
  townPoints: Array<[number, number, number]>;
  centerTown: [number, number, number];
  elevNavd88Ft: number;
  elevMlwFt: number;
  widthFt: number;
  lengthFt: number;
  heightFt: number;
  buryDepthFt: number;
  diameterIn: number;
  headingDeg: number | null;
  headingRad: number;
  floatGroupId: string | null;
  upstreamId: string | null;
  telemetryMode: InfraTelemetryMode;
  sensorId: string | null;
  asBuiltRef: string | null;
  notes: string | null;
  source: string;
  rawProperties: Record<string, unknown>;
}

export interface InfraEventEntry {
  timestampIso: string;
  status: OperationalStatus;
  message: string;
  actor: string;
}

export interface InfraAssetRuntimeState {
  assetId: string;
  status: OperationalStatus;
  metrics: Record<string, string | number | boolean>;
  message: string;
  acknowledged: boolean;
  acknowledgedBy?: string;
  lastHeartbeatAt: number;
  updatedAt: number;
  manualOverride: boolean;
  manualNote?: string;
  history: InfraEventEntry[];
}

export type InfraConnectionMode =
  | "simulated"
  | "connecting"
  | "live_sse"
  | "live_poll"
  | "error";

export interface InfraFeedStatus {
  mode: InfraConnectionMode;
  sourceName: string;
  isLive: boolean;
  endpointUrl: string | null;
  hasStaffToken: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
}

export interface InfraFeedAdapter {
  readonly sourceName: string;
  readonly isLive: boolean;
  start?: (
    onUpdate: (
      updates: Array<
        Partial<InfraAssetRuntimeState> & {
          assetId: string;
          authoritative?: boolean;
        }
      >
    ) => void
  ) => void;
  stop?: () => void;
  updateAsset?: (
    assetId: string,
    patch: Partial<InfraAssetRuntimeState> & { clearOverride?: boolean }
  ) => Promise<void> | void;
  getStatus?: () => InfraFeedStatus;
  onStatusChange?: (cb: (status: InfraFeedStatus) => void) => () => void;
}


