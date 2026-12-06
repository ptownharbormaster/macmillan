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
  | "modernization";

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
}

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

export interface AppState {
  datum: Datum;
  waterLevelNAVD88: number;
  tideLabel: string;
  mode: VisualizationMode;
  showLabels: boolean;
  waterOpacity: number;
  measureMode: boolean;
  livePinned: boolean;
  env: EnvState;
}
