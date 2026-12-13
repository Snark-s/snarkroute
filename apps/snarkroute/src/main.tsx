import "./styles.css";
import { TechRadar } from "../../studio/src/features/tech-radar/TechRadar";
import { ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clipboard, Cog, Copy, Crop, Download, Expand, ExternalLink, FileDown, FileUp, Folder, FolderPlus, ImageIcon, ImagePlus, Layers3, Maximize2, Minimize2, Moon, Music, PanelRight, RefreshCw, Save, Scissors, Sun, Trash2, Video, Wallpaper, Wrench } from "lucide-react";
import { Aperture, Archive, ArrowDown, ArrowLeft, ArrowRight, Bell, Bookmark, Bot, Box, Brain, Brush, Calendar, Camera, Check, ChevronsDown, ChevronsUp, Clapperboard, Clock3, Compass, Cpu, Database, Eraser, Eye, EyeOff, FileAudio, FileImage, FileJson, FileText, FileVideo, Film, Filter, Flag, FlipHorizontal, FlipVertical, FolderOpen, Globe, Grid3X3, Headphones, Heart, Link, List, Mail, Map as MapIcon, MapPin, MessageSquare, Mic, Minus, Move, Navigation, Network, Package, Palette, Pause, PenTool, Pin, Play, Plus, Radio, Repeat, RotateCcw, RotateCw, Route, Search, Send, Settings, Share2, Shuffle, SlidersHorizontal, Sparkles, Square, Star, Table, Type, Upload, Volume2, Wand2, X, Zap, ZoomIn, ZoomOut } from "lucide-react";
import JSZip from "jszip";
import { Panorama360Viewer, SplatViewer, type CameraPose } from "@snarkroute/media-viewers";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { canvasActionNeedsDialog } from "./canvasActionDialog";
import { collapseCanvasFolder, createCanvasFolder, expandCanvasFolder, folderAwareEdgeVisible, hiddenCanvasNodeIds, placeNodesInFolder, type CanvasFolder } from "./canvasFolders";
import { useClampedMenuPosition } from "@snarkroute/media-viewers";
import { readTextDialogueDraft, writeTextDialogueDraft } from "./dialogueDraft";
import { edgePath, pinnedNodeEdgePath, setConnectionPinnedSource, togglePinnedNodeState } from "./pinnedNodes";
import { createRoot } from "react-dom/client";
import {
  generationParameterSummary,
  loadModelCatalog,
  mergeModelsForDisplay,
  mergeProviderAndUserDefinedPickerModels,
  modelAspectRatioLockedToInput,
  modelDurationGuidance,
  modelDisplayId,
  modelMatchesCatalogGroup,
  modelGenerationParameters,
  modelImageInputLimit,
  modelParameterEnabled,
  modelRouteSelectionForProvider,
  modelSelectionId,
  modelsCompatibleWithNodeInputs,
  modelsForContentKind,
  modelsForPickerContentKind,
  normalizeGenerationParameterDefinitions,
  pickerContentKind,
  providerDisplayName,
  type ContentKind,
  type GenerationParameterValue,
  type ImageGenerationParameters,
  type ModelOption,
  type ModelParameterDefinition,
  type ModelRole,
  type ModelRouteSelection,
  type ProviderSettings
} from "./modelCatalog";
import { modelLogoForCatalogOption, unknownModelLogoSrc, type ModelLogo } from "./modelLogos";
import { activeProviderFunds, clearProviderFundsOnSuccess, DEFAULT_PROVIDER_FUNDS_TTL_MS, markProviderFundsError, providerFundsWarning, resolveProviderRoute, type ProviderFunds } from "./providerFunds";
import { isProviderConnectionTest, providerConnectionViewStatus, type ProviderConnectionTest, type ProviderConnectionTestState } from "./providerConnections";

const providerFundsTtlMs = (() => {
  const hours = Number(import.meta.env.VITE_PROVIDER_FUNDS_TTL_HOURS ?? 6);
  return Number.isFinite(hours) && hours > 0 ? hours * 60 * 60 * 1000 : DEFAULT_PROVIDER_FUNDS_TTL_MS;
})();

type ThemeName = "day" | "night";
type BackgroundName = "plain" | "dots" | "grid" | "gears";
type LibraryViewMode = "media-folder" | "image-stack" | "text-library" | "prompt-library" | "board" | "workflow";

interface LibrarySnapshot {
  manifest: LibraryManifest;
  path: string;
  nestedLibraries: NestedLibrary[];
  canvas: CanvasDocument | null;
  nodes: NodeView[];
}

interface ProjectSummary {
  id: string;
  title: string;
  path: string;
  coverUrl: string | null;
  current: boolean;
}

interface ProjectListResponse {
  projects: ProjectSummary[];
}

interface ProjectMutationResponse {
  projects: ProjectSummary[];
  current: LibrarySnapshot;
}

interface ProjectImageSummary {
  id: string;
  title: string;
  url: string;
}

interface ProjectImagesResponse {
  images: ProjectImageSummary[];
}

interface LibraryManifest {
  id: string;
  title: string;
  libraryKind: string;
  contentKind: string;
  defaultView: string;
  canvas?: string;
}

interface NestedLibrary {
  id: string;
  title: string;
  path: string;
  libraryKind: string;
  contentKind: string;
  defaultView: string;
  hasCanvas: boolean;
}

interface CanvasDocument {
  nodes: CanvasNode[];
  edges?: CanvasEdge[];
  pinnedNodeIds?: string[];
}

interface CanvasNode {
  id: string;
  type: string;
  nodePath: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CanvasEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kind?: "representation" | "crop" | "imageCorrection" | "drawing" | "videoFrame" | "canvasAction" | "collectionItem";
  fromPinned?: boolean;
  actionId?: string;
  correction?: CorrectionSettings;
  drawingSourceStackItemId?: string;
  note?: string;
}

interface ImageNodeView {
  canvas: CanvasNode;
  manifest: ImageNodeManifest;
  activeStackItem: ImageStackItem | null;
  previewUrl: string | null;
}

interface ImageNodeManifest {
  id: string;
  type: "image";
  title: string;
  currentPrompt?: string;
  modelId?: string;
  executionProvider?: string;
  fallbackAllowed?: boolean;
  crop?: CropMetadata;
  stack: ImageStackItem[];
  activeStackIndex: number;
  selectedStackItemIds?: string[];
}

interface VideoNodeManifest {
  id: string;
  type: "video";
  title: string;
  currentPrompt?: string;
  modelId?: string;
  executionProvider?: string;
  fallbackAllowed?: boolean;
  stack: ImageStackItem[];
  activeStackIndex: number;
  selectedStackItemIds?: string[];
}

interface AudioNodeManifest {
  id: string;
  type: "audio";
  title: string;
  currentPrompt?: string;
  modelId?: string;
  executionProvider?: string;
  fallbackAllowed?: boolean;
  stack: ImageStackItem[];
  activeStackIndex: number;
  selectedStackItemIds?: string[];
}

interface TextNodeManifest {
  id: string;
  type: "text";
  variant?: "note";
  title: string;
  text: string;
  inputMode?: "text" | "dialogue";
  stackPath?: string;
  selectedStackItemId?: string;
  selectedStackItemIds?: string[];
  modelId?: string;
  executionProvider?: string;
  fallbackAllowed?: boolean;
  color?: string;
}

interface ImageStackItem {
  id: string;
  file?: string;
  externalUrl?: string;
  coverUrl?: string;
  source: string;
  width: number;
  height: number;
}

interface TextStackItem {
  id: string;
  file: string;
  title: string;
  text: string;
  source: "prompt" | "text";
  mimeType: string;
  previewFile?: string;
}

type TextNodeConversationPart =
  | { type: "text"; text: string }
  | { type: "image"; file: string; alt?: string };

interface TextNodeConversationMessage {
  id: string;
  role: "user" | "assistant" | "system";
  createdAt: string;
  content: TextNodeConversationPart[];
  model?: { modelId: string; providerId?: string };
}

interface TextNodeConversation {
  version: 1;
  conversationId: string;
  messages: TextNodeConversationMessage[];
}

interface VideoNodeView {
  canvas: CanvasNode;
  manifest: VideoNodeManifest;
  activeStackItem: ImageStackItem | null;
  previewUrl: string | null;
}

interface AudioNodeView {
  canvas: CanvasNode;
  manifest: AudioNodeManifest;
  activeStackItem: ImageStackItem | null;
  previewUrl: string | null;
}

interface ContentContextMenu {
  x: number;
  y: number;
  nodeId: string;
  kind: "text" | "image" | "video" | "audio";
}

interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CropDraft {
  sourceNodeId: string;
  cropNodeId?: string;
  title: string;
  src: string;
  rect: CropRect;
  aspectRatio: number | null;
}

interface CropMetadata {
  sourceNodeId: string;
  rect: CropRect;
  aspectRatio?: number | null;
}

interface DrawingDraft {
  sourceNodeId: string;
  targetNodeId?: string;
  title: string;
  src: string;
  originalSrc: string;
}

interface LocalLibraryAsset {
  id: string;
  relativePath: string;
  title: string;
  kind: "image" | "video" | "audio" | "text" | "prompt" | "file";
  mimeType: string;
  embeddedPrompt?: {
    title: string;
    category: string;
    text: string;
    negativePrompt?: string;
    tags?: string[];
    source?: Record<string, unknown>;
    modelHints?: string[];
  };
}

interface LocalLibraryScanResult {
  sourcePath: string;
  title: string;
  description?: string;
  availableViews: LibraryViewMode[];
  assets: LocalLibraryAsset[];
  prompts: LocalLibraryAsset["embeddedPrompt"][];
  entryBoard?: string;
  entryWorkflow?: string;
  error?: string;
}

interface LibraryNodeManifest {
  id: string;
  type: "library";
  title: string;
  sourcePath: string;
  viewMode: LibraryViewMode;
}

interface LibraryNodeView {
  canvas: CanvasNode;
  manifest: LibraryNodeManifest;
  scan: LocalLibraryScanResult;
  activeStackItem: null;
  previewUrl: string | null;
}

interface CollectionItemMenu {
  x: number;
  y: number;
  nodeId: string;
  itemId: string;
}

interface CollectionNodeManifest {
  id: string;
  type: "collection";
  title: string;
}

interface CollectionNodeItem {
  id: string;
  type: "image" | "video" | "audio" | "text";
  sourceNodeId: string;
  stackItemId?: string;
  title: string;
  file: string;
  mimeType: string;
  previewUrl?: string;
  text?: string;
  manual?: boolean;
}

interface CollectionNodeView {
  canvas: CanvasNode;
  manifest: CollectionNodeManifest;
  items: CollectionNodeItem[];
  activeStackItem: null;
  previewUrl: null;
}

type NodeView = ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView | LibraryNodeView | CollectionNodeView;
type EditableNodeView = ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView;
type EditableNodeType = EditableNodeView["manifest"]["type"];
type BuiltInNodeToolbarActionId = "download" | "crop" | "adjust" | "draw" | "expand" | "captureFrame" | "upload" | "stack" | "collapse" | "collectSelected" | "keepSelected" | "delete";
type NodeToolbarActionId = string;
type NodeToolbarConfig = Record<EditableNodeType, NodeToolbarActionId[]>;

interface CanvasNodeAction {
  id: string;
  title: string;
  description: string;
  inputType: EditableNodeType;
  outputs: Array<{ id: string; type: EditableNodeType; label: string }>;
  params?: Array<{ id: string; type: string; label?: string; description?: string; default?: unknown; options?: Array<{ value: unknown; label?: string }>; min?: number; max?: number; step?: number; poseManaged?: boolean }>;
  dialog?: { enabled: boolean; params: string[]; preview?: Array<{ kind: "image" | "video" | "audio" | "panorama360" | "splat"; source: "input" | { output: string } }> };
  poseBindings?: Partial<Record<"yaw" | "pitch" | "roll" | "fov" | "positionX" | "positionY" | "positionZ" | "cameraPose", string>>;
  icon?: { kind: "preset"; name: string } | { kind: "custom"; svg?: string; dataUrl?: string };
}

interface CanvasNodeActionsResponse {
  actions: CanvasNodeAction[];
}

interface NodePackageExportResponse {
  ok: boolean;
  filename?: string;
  contentType?: string;
  text?: string;
  dataBase64?: string;
  error?: string;
}

interface CanvasSettingsPackageEntry {
  path: string;
  filename: string;
  contentType?: string;
}

interface CanvasSettingsManifestFile {
  format: "snarkroute.settings";
  version: "0.1";
  exportedAt: string;
  product: "snarkroute";
  sections: string[];
}

interface LivingCanvasSettingsFile {
  nodeToolbarConfig: NodeToolbarConfig;
  canvasActionSettings: Record<string, CanvasActionButtonSettings>;
  buttonPackages: CanvasSettingsPackageEntry[];
}

interface LegacyCanvasButtonSetupFile {
  format: "snarkroute.livingCanvasButtonSetup";
  version: "0.1";
  exportedAt: string;
  nodeToolbarConfig: NodeToolbarConfig;
  canvasActionSettings: Record<string, CanvasActionButtonSettings>;
  packages: Array<{ filename: string; contentType?: string; text?: string; dataBase64?: string }>;
}

interface NodeToolbarAction {
  id: NodeToolbarActionId;
  label: string;
  type?: EditableNodeType;
  canvasAction?: CanvasNodeAction;
}

type NodeActionContextMenu = {
  x: number;
  y: number;
  actionId: NodeToolbarActionId;
  type?: EditableNodeType;
};

type CanvasActionButtonSettings = {
  title?: string;
  icon?: CanvasNodeAction["icon"];
};

type CanvasActionSettingsDraft = {
  actionId: string;
  title: string;
  iconName: string;
  customIconDataUrl?: string;
  error?: string;
};

type CanvasActionRunDialog = {
  nodeId: string;
  action: CanvasNodeAction;
  point: { x: number; y: number };
  params: Record<string, unknown>;
  continuationId?: string;
  targetNodeId?: string;
  preparedPreviews?: Array<{ kind: "panorama360" | "splat"; src: string }>;
  pose?: { yaw?: number; pitch?: number; roll?: number; fov?: number; positionX?: number; positionY?: number; positionZ?: number; cameraPose?: CameraPose };
  resultNodes?: NodeView[];
  error?: string;
  continuationExpired?: boolean;
};

class ApiResponseError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
    readonly providerId?: string
  ) {
    super(message);
    this.name = "ApiResponseError";
  }
}

interface TextNodeView {
  canvas: CanvasNode;
  manifest: TextNodeManifest;
  stack: TextStackItem[];
  conversation: TextNodeConversation;
  activeStackItem: TextStackItem | null;
  outputText: string;
  previewUrl: string | null;
}

interface CanvasViewport {
  x: number;
  y: number;
  scale: number;
}

interface CanvasSize {
  width: number;
  height: number;
}

type DragState =
  | {
      kind: "canvas";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startPanX: number;
      startPanY: number;
      startScale: number;
    }
  | {
      kind: "node";
      pointerId: number;
      nodeId: string;
      startClientX: number;
      startClientY: number;
      startX: number;
      startY: number;
      groupStartPositions?: { id: string; x: number; y: number }[];
    }
  | {
      kind: "folder";
      pointerId: number;
      folderId: string;
      startClientX: number;
      startClientY: number;
      startX: number;
      startY: number;
      nodeStartPositions: { id: string; x: number; y: number }[];
      collapsed: boolean;
      nodeOffsets?: CanvasFolder["nodeOffsets"];
    }
  | {
      kind: "connection";
      pointerId: number;
      direction: "fromOutput" | "fromInput";
      fromNodeId: string;
      toNodeId?: string;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
      fromPinned?: boolean;
    }
  | {
      kind: "stackItem";
      pointerId: number;
      nodeId: string;
      stackItemId: string;
      startClientX: number;
      startClientY: number;
      currentX: number;
      currentY: number;
    }
  | {
      kind: "collectionItem";
      pointerId: number;
      nodeId: string;
      itemId: string;
      startClientX: number;
      startClientY: number;
      currentX: number;
      currentY: number;
    }
  | {
      kind: "selection";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      currentClientX: number;
      currentClientY: number;
      startX: number;
      startY: number;
      currentX: number;
      currentY: number;
    };

interface NodeCreateMenu {
  x: number;
  y: number;
  worldX: number;
  worldY: number;
  fromNodeId?: string;
  fromPinned?: boolean;
}

interface InputNodeChip {
  id: string;
  title: string;
  type: string;
  text?: string;
  previewUrl: string | null;
  width?: number;
  height?: number;
  color?: string;
  activeStackIndex?: number;
}

interface StackItemMenu {
  x: number;
  y: number;
  nodeId: string;
  stackItemId: string;
  missing: boolean;
}

interface LibraryAssetMenu {
  x: number;
  y: number;
  nodeId: string;
  assetId: string;
}

interface ProjectMenu {
  x: number;
  y: number;
  project: ProjectSummary;
}

interface CoverPickerState {
  project: ProjectSummary;
  images: ProjectImageSummary[];
}

interface SelectionMenu {
  x: number;
  y: number;
  nodeId: string;
}

interface SaveFilePickerOptions {
  suggestedName?: string;
  types?: Array<{ description: string; accept: Record<string, string[]> }>;
}

interface FileSystemWritableFileStream {
  write(data: Blob): Promise<void>;
  close(): Promise<void>;
}

interface FileSystemFileHandle {
  createWritable(): Promise<FileSystemWritableFileStream>;
}

interface GenerationFeedback {
  busy: boolean;
  message: string;
  error?: boolean;
}

type ProviderId = "experiential" | "polza" | "kie" | "rutronix" | "openrouter" | "gemini" | "replicate" | "tripo" | "seedance" | "openai";
type NodeRepresentationType = "image" | "video" | "audio" | "text";

interface ProviderDefinition {
  id: ProviderId;
  title: string;
  capabilityText: string;
  settingsEndpoint: string;
  keyField: string;
  refreshModels?: boolean;
}

interface LocalProviderConnection {
  id: string;
  title: string;
  endpointUrl: string;
  providerType: string;
  status: "saved" | "connected" | "error";
  statusReason?: string;
  models?: Array<{ id?: string; title?: string; modelName?: string }>;
}

const providerDefinitions: ProviderDefinition[] = [
  { id: "experiential", title: "Experiential Labs", capabilityText: "Text models via Experiential gateway", settingsEndpoint: "/api/settings/experiential-token", keyField: "experientialApiKey", refreshModels: true },
  { id: "polza", title: "Polza", capabilityText: "Image generation catalog", settingsEndpoint: "/api/settings/polza-token", keyField: "polzaAiApiKey", refreshModels: true },
  { id: "kie", title: "KIE.ai", capabilityText: "Image, video, and text models", settingsEndpoint: "/api/settings/kie-token", keyField: "kieApiKey" },
  { id: "rutronix", title: "RuTronix", capabilityText: "Text models with RUB token billing", settingsEndpoint: "/api/settings/rutronix-token", keyField: "rutronixApiKey", refreshModels: true },
  { id: "openrouter", title: "OpenRouter", capabilityText: "Text and multimodal routed models", settingsEndpoint: "/api/settings/openrouter", keyField: "openRouterApiKey", refreshModels: true },
  { id: "gemini", title: "Gemini", capabilityText: "Image generation / multimodal", settingsEndpoint: "/api/settings/gemini-token", keyField: "geminiApiKey" },
  { id: "replicate", title: "Replicate", capabilityText: "Hosted model endpoints", settingsEndpoint: "/api/settings/replicate-token", keyField: "replicateApiToken" },
  { id: "tripo", title: "Tripo", capabilityText: "3D generation from text or image, mesh processing and rigging", settingsEndpoint: "/api/settings/tripo-token", keyField: "tripoApiKey" },
  { id: "seedance", title: "Seedance", capabilityText: "Video generation endpoints", settingsEndpoint: "/api/settings/seedance-token", keyField: "seedanceApiKey" },
  { id: "openai", title: "OpenAI", capabilityText: "Model API connection", settingsEndpoint: "/api/settings/openai-token", keyField: "openAiApiKey" }
];

declare global {
  interface Window {
    showSaveFilePicker?: (options?: SaveFilePickerOptions) => Promise<FileSystemFileHandle>;
  }
}

const apiBase = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:4317";
const brandeshmygBase = import.meta.env.VITE_BRANDESHMYG_URL || "http://127.0.0.1:5175";
const localJsonUploadLimitBytes = 180 * 1024 * 1024;
const boojumRouteLabUrl = import.meta.env.VITE_BOOJUM_URL || "http://127.0.0.1:5173";
const themeStorageKey = "snarkroute.theme";
const backgroundStorageKey = "snarkroute.canvasBackground";
const nodeToolbarConfigStorageKey = "snarkroute.nodeToolbarConfig";
const canvasActionSettingsStorageKey = "snarkroute.canvasActionSettings";
const canvasActionParamsStorageKey = "snarkroute.canvasActionParams";
const imageNodeWidth = 320;
const imageNodeHeight = 240;
const nodeTitleHeight = 24;
const collapsedNodeWidth = 240;
const collapsedNodeHeight = 38;
const collapsedAudioNodeHeight = 48;
const textNodeBaseHeight = 180;
const activePromptHeight = 250;
const passiveFooterHeight = 42;
const minCanvasScale = 0.35;
const maxCanvasScale = 2.5;
const busyFaviconFrames = Array.from({ length: 8 }, (_, index) => busyFavicon(index * 45));
const backgroundOptions: { value: BackgroundName; label: string }[] = [
  { value: "plain", label: "Plain" },
  { value: "dots", label: "Dots" },
  { value: "grid", label: "Grid" },
  { value: "gears", label: "Gears" }
];
const nodeRepresentationOptions: Array<{ type: NodeRepresentationType; label: string }> = [
  { type: "image", label: "Image" },
  { type: "video", label: "Video" },
  { type: "audio", label: "Audio" },
  { type: "text", label: "Text" }
];
const builtInNodeToolbarActions: Array<{ id: BuiltInNodeToolbarActionId; label: string }> = [
  { id: "download", label: "Download" },
  { id: "crop", label: "Crop" },
  { id: "adjust", label: "Adjust" },
  { id: "draw", label: "Draw" },
  { id: "expand", label: "Expand" },
  { id: "captureFrame", label: "Create frame" },
  { id: "upload", label: "Upload" },
  { id: "stack", label: "Stack" },
  { id: "collapse", label: "Collapse" },
  { id: "collectSelected", label: "Create node with selected" },
  { id: "keepSelected", label: "Keep only selected" },
  { id: "delete", label: "Delete node" }
];
const defaultNodeToolbarConfig: NodeToolbarConfig = {
  image: ["download", "crop", "draw", "expand"],
  video: ["download", "expand", "captureFrame"],
  audio: ["download"],
  text: ["stack", "collapse"]
};
function App() {
  const [theme, setTheme] = useStoredSetting<ThemeName>(themeStorageKey, "night", ["day", "night"]);
  const [background, setBackground] = useStoredSetting<BackgroundName>(backgroundStorageKey, "gears", backgroundOptions.map((option) => option.value));
  const [library, setLibrary] = useState<LibrarySnapshot | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState("Opening local library...");
  const [isDragging, setIsDragging] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [viewport, setViewport] = useStoredJsonSetting<CanvasViewport>("snarkroute.canvasViewport", { x: 0, y: 0, scale: 1 });
  const [miniMapCollapsed, setMiniMapCollapsed] = useStoredJsonSetting<boolean>("snarkroute.miniMapCollapsed", false);
  const [collectionDockOpen, setCollectionDockOpen] = useStoredJsonSetting<boolean>("snarkroute.collectionDockOpen", true);
  const [dockedCollectionIds, setDockedCollectionIds] = useStoredJsonSetting<string[]>("snarkroute.dockedCollectionIds", []);
  const [canvasFoldersByLibrary, setCanvasFoldersByLibrary] = useStoredJsonSetting<Record<string, CanvasFolder[]>>("snarkroute.canvasFolders.v1", {});
  const [dragState, setDragState] = useState<DragState | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [collapsedNodeIds, setCollapsedNodeIds] = useStoredJsonSetting<string[]>("snarkroute.collapsedNodes", []);
  const [nodeToolbarConfig, setNodeToolbarConfig] = useStoredJsonSetting<NodeToolbarConfig>(nodeToolbarConfigStorageKey, defaultNodeToolbarConfig);
  const [canvasActionSettings, setCanvasActionSettings] = useStoredJsonSetting<Record<string, CanvasActionButtonSettings>>(canvasActionSettingsStorageKey, {});
  const [canvasActionParamValues, setCanvasActionParamValues] = useStoredJsonSetting<Record<string, Record<string, unknown>>>(canvasActionParamsStorageKey, {});
  const [nodeActionPanelOpen, setNodeActionPanelOpen] = useState(false);
  const [nodeActionContextMenu, setNodeActionContextMenu] = useState<NodeActionContextMenu | null>(null);
  const [canvasActionSettingsDraft, setCanvasActionSettingsDraft] = useState<CanvasActionSettingsDraft | null>(null);
  const [canvasActionRunDialog, setCanvasActionRunDialog] = useState<CanvasActionRunDialog | null>(null);
  const [canvasNodeActions, setCanvasNodeActions] = useState<CanvasNodeAction[]>([]);
  const [nodeCreateMenu, setNodeCreateMenu] = useState<NodeCreateMenu | null>(null);
  const [previewImage, setPreviewImage] = useState<{ nodeId: string; title: string; index: number } | null>(null);
  const [imageCorrection, setImageCorrection] = useState<ImageCorrectionDraft | null>(null);
  const [cropDraft, setCropDraft] = useState<CropDraft | null>(null);
  const [drawingDraft, setDrawingDraft] = useState<DrawingDraft | null>(null);
  const [openStackNodeId, setOpenStackNodeId] = useState<string | null>(null);
  const [stackItemMenu, setStackItemMenu] = useState<StackItemMenu | null>(null);
  const [missingStackItems, setMissingStackItems] = useState<Record<string, true>>({});
  const [contentMenu, setContentMenu] = useState<ContentContextMenu | null>(null);
  const [collectionItemMenu, setCollectionItemMenu] = useState<CollectionItemMenu | null>(null);
  const [collectionPreview, setCollectionPreview] = useState<CollectionNodeItem | null>(null);
  const [libraryAssetMenu, setLibraryAssetMenu] = useState<LibraryAssetMenu | null>(null);
  const [projectMenu, setProjectMenu] = useState<ProjectMenu | null>(null);
  const [coverPicker, setCoverPicker] = useState<CoverPickerState | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<SelectionMenu | null>(null);
  const nodeCreateMenuPosition = useClampedMenuPosition(nodeCreateMenu);
  const nodeActionMenuPosition = useClampedMenuPosition(nodeActionContextMenu);
  const stackItemMenuPosition = useClampedMenuPosition(stackItemMenu);
  const contentMenuPosition = useClampedMenuPosition(contentMenu);
  const collectionItemMenuPosition = useClampedMenuPosition(collectionItemMenu);
  const projectMenuPosition = useClampedMenuPosition(projectMenu);
  const libraryAssetMenuPosition = useClampedMenuPosition(libraryAssetMenu);
  const selectionMenuPosition = useClampedMenuPosition(selectionMenu);
  const [copiedNodeId, setCopiedNodeId] = useState<string | null>(null);
  const [availableModels, setAvailableModels] = useState<ModelOption[]>([]);
  const [providerSettings, setProviderSettings] = useState<ProviderSettings | null>(null);
  const [providerErrors, setProviderErrors] = useState<Partial<Record<string, string>>>({});
  const [providerNotice, setProviderNotice] = useState<Partial<Record<string, string>>>({});
  const [providerConnectionTests, setProviderConnectionTests] = useState<Partial<Record<ProviderId, ProviderConnectionTestState>>>({});
  const [orphanCleanupBusy, setOrphanCleanupBusy] = useState(false);
  const [orphanCleanupMessage, setOrphanCleanupMessage] = useState("");
  const [customModels, setCustomModels] = useStoredJsonSetting<ModelOption[]>("snarkroute.customModels", []);
  const [localProviders, setLocalProviders] = useStoredJsonSetting<LocalProviderConnection[]>("snarkroute.localProviders", []);
  const [modelSearchNodeId, setModelSearchNodeId] = useState<string | null>(null);
  const [modelSelections, setModelSelections] = useStoredJsonSetting<Record<string, string | ModelRouteSelection>>("snarkroute.nodeModels", {});
  const [providerFunds, setProviderFunds] = useStoredJsonSetting<ProviderFunds>("snarkroute.providerFunds", {});
  const [generationFeedback, setGenerationFeedback] = useState<Record<string, GenerationFeedback>>({});
  const [canvasActionRunning, setCanvasActionRunning] = useState<Record<string, string>>({});
  const [videoFrameCaptureBusyKey, setVideoFrameCaptureBusyKey] = useState<string | null>(null);
  const [edgeNoteDraft, setEdgeNoteDraft] = useState("");
  const generationRunning = Object.values(generationFeedback).some((feedback) => feedback.busy) || Object.keys(canvasActionRunning).length > 0;
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const interactionMovedRef = useRef(false);
  const undoStackRef = useRef<CanvasDocument[]>([]);
  const libraryMutationSeqRef = useRef(0);
  const canvasButtonSetupInputRef = useRef<HTMLInputElement | null>(null);
  const videoElementsRef = useRef(new Map<string, HTMLVideoElement>());
  const registerVideoElement = React.useCallback((nodeId: string, element: HTMLVideoElement | null) => {
    if (element) videoElementsRef.current.set(nodeId, element);
    else videoElementsRef.current.delete(nodeId);
  }, []);
  const [canvasSize, setCanvasSize] = useState<CanvasSize>({ width: 0, height: 0 });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    void refreshCanvasNodeActions();
  }, []);

  useEffect(() => {
    const edge = (library?.canvas?.edges ?? []).find((candidate) => candidate.id === selectedEdgeId);
    setEdgeNoteDraft(edge?.note ?? "");
  }, [library?.canvas?.edges, selectedEdgeId]);

  async function refreshCanvasNodeActions() {
    try {
      const response = await apiGet<CanvasNodeActionsResponse>("/api/nodes/canvas-actions?surface=livingCanvas");
      setCanvasNodeActions(response.actions.filter((action) => nodeRepresentationOptions.some((option) => option.type === action.inputType)));
    } catch {
      setCanvasNodeActions([]);
    }
  }

  useEffect(() => {
    void refreshLibrary();
  }, []);

  useEffect(() => {
    function refreshAfterExternalChange() {
      if (document.visibilityState === "visible") void refreshLibraryContents();
    }
    window.addEventListener("focus", refreshAfterExternalChange);
    document.addEventListener("visibilitychange", refreshAfterExternalChange);
    return () => {
      window.removeEventListener("focus", refreshAfterExternalChange);
      document.removeEventListener("visibilitychange", refreshAfterExternalChange);
    };
  }, []);

  useEffect(() => {
    void refreshModelsAndProviders(true);
  }, []);

  useEffect(() => {
    void refreshSavedLocalModelCatalogs();
  }, []);

  useEffect(() => {
    const active = activeProviderFunds(providerFunds, Date.now(), providerFundsTtlMs);
    if (Object.keys(active).length !== Object.keys(providerFunds).length) setProviderFunds(active);
  }, [providerFunds]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const updateCanvasSize = () => {
      const bounds = canvas.getBoundingClientRect();
      setCanvasSize({ width: bounds.width, height: bounds.height });
    };
    updateCanvasSize();
    const observer = new ResizeObserver(updateCanvasSize);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [libraryOpen, inspectorOpen]);

  useEffect(() => {
    function handlePaste(event: ClipboardEvent) {
      if (pasteTargetIgnoresImageFiles(event.target)) return;
      const file = clipboardImageFile(event.clipboardData);
      if (!file) return;
      event.preventDefault();
      const selectedImageNode = selectedNodeIds.length === 1
        ? library?.nodes.find((node) => node.canvas.id === selectedNodeId && node.manifest.type === "image")
        : null;
      if (selectedImageNode) void addFileToNodeStack(selectedImageNode.canvas.id, file);
      else void importImageFileAt(file, viewportCenterWorldPoint());
    }

    window.addEventListener("paste", handlePaste);
    return () => window.removeEventListener("paste", handlePaste);
  }, [library, selectedNodeId, selectedNodeIds, viewport]);

  const nodes = useMemo(() => library?.nodes ?? [], [library]);
  const edges = library?.canvas?.edges ?? [];
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.canvas.id, node])), [nodes]);
  const canvasFolderLibraryKey = library?.path ?? library?.manifest.id ?? "";
  const canvasFolders = (canvasFoldersByLibrary[canvasFolderLibraryKey] ?? [])
    .map((folder) => ({ ...folder, nodeIds: folder.nodeIds.filter((nodeId) => nodeById.has(nodeId)) }))
    .filter((folder) => folder.nodeIds.length > 0);
  const hiddenFolderNodeIdSet = hiddenCanvasNodeIds(canvasFolders);
  const availableCatalogModels = useMemo(() => availableModels.map((model) => ({
    ...model,
    fundsWarning: providerFundsWarning(providerFunds, model.providerId, Date.now(), providerFundsTtlMs)
  })), [availableModels, providerFunds]);
  const pickerCatalogModels = useMemo(() => mergeProviderAndUserDefinedPickerModels(availableCatalogModels, customModels.map((model) => ({
    ...model,
    fundsWarning: providerFundsWarning(providerFunds, model.providerId, Date.now(), providerFundsTtlMs)
  }))), [availableCatalogModels, customModels, providerFunds]);
  const collapsedNodeIdSet = useMemo(() => new Set(collapsedNodeIds), [collapsedNodeIds]);
  const viewportScale = viewport.scale ?? 1;

  function beginLibraryMutation(): number {
    libraryMutationSeqRef.current += 1;
    return libraryMutationSeqRef.current;
  }

  function applyLibrarySnapshot(snapshot: LibrarySnapshot, mutationSeq?: number): boolean {
    if (mutationSeq !== undefined && mutationSeq < libraryMutationSeqRef.current) return false;
    setLibrary(snapshot);
    return true;
  }

  function updateCanvasFolders(next: CanvasFolder[]) {
    if (!canvasFolderLibraryKey) return;
    setCanvasFoldersByLibrary({ ...canvasFoldersByLibrary, [canvasFolderLibraryKey]: next });
  }

  useEffect(() => {
    if (!dragState) return;
    const activeDrag = dragState;

    function handlePointerMove(event: PointerEvent) {
      if (event.pointerId !== activeDrag.pointerId) return;
      if (activeDrag.kind === "stackItem" || activeDrag.kind === "collectionItem") {
        const moved = Math.hypot(event.clientX - activeDrag.startClientX, event.clientY - activeDrag.startClientY) > 6;
        if (moved) interactionMovedRef.current = true;
        const point = screenToWorld(event.clientX, event.clientY);
        setDragState({ ...activeDrag, currentX: point.x, currentY: point.y });
        return;
      }
      if (activeDrag.kind === "selection") {
        interactionMovedRef.current = true;
        const point = screenToWorld(event.clientX, event.clientY);
        setDragState({
          ...activeDrag,
          currentClientX: event.clientX,
          currentClientY: event.clientY,
          currentX: point.x,
          currentY: point.y
        });
        return;
      }
      if (activeDrag.kind === "connection") {
        interactionMovedRef.current = true;
        const point = screenToWorld(event.clientX, event.clientY);
        setDragState({ ...activeDrag, currentX: point.x, currentY: point.y });
        return;
      }
      if (activeDrag.kind === "canvas") {
        interactionMovedRef.current = true;
        setViewport({
          x: activeDrag.startPanX + event.clientX - activeDrag.startClientX,
          y: activeDrag.startPanY + event.clientY - activeDrag.startClientY,
          scale: activeDrag.startScale
        });
        return;
      }
      if (activeDrag.kind === "folder") {
        interactionMovedRef.current = true;
        const dx = (event.clientX - activeDrag.startClientX) / viewportScale;
        const dy = (event.clientY - activeDrag.startClientY) / viewportScale;
        if (!activeDrag.collapsed) {
          updateNodePositions(activeDrag.nodeStartPositions.map((node) => ({
            id: node.id,
            x: Math.round(node.x + dx),
            y: Math.round(node.y + dy)
          })));
        }
        updateCanvasFolders(canvasFolders.map((folder) => folder.id === activeDrag.folderId ? {
          ...folder,
          x: Math.round(activeDrag.startX + dx),
          y: Math.round(activeDrag.startY + dy),
          nodeOffsets: activeDrag.nodeOffsets
        } : folder));
        return;
      }

      interactionMovedRef.current = true;
      const dx = (event.clientX - activeDrag.startClientX) / viewportScale;
      const dy = (event.clientY - activeDrag.startClientY) / viewportScale;
      if (activeDrag.groupStartPositions?.length) {
        updateNodePositions(activeDrag.groupStartPositions.map((node) => ({
          id: node.id,
          x: Math.round(node.x + dx),
          y: Math.round(node.y + dy)
        })));
      } else {
        updateNodePosition(
          activeDrag.nodeId,
          Math.round(activeDrag.startX + dx),
          Math.round(activeDrag.startY + dy)
        );
      }
    }

    function handlePointerUp(event: PointerEvent) {
      if (event.pointerId !== activeDrag.pointerId) return;
      if (activeDrag.kind === "node") {
        const dx = (event.clientX - activeDrag.startClientX) / viewportScale;
        const dy = (event.clientY - activeDrag.startClientY) / viewportScale;
        if (activeDrag.groupStartPositions?.length) {
          void persistNodePositions(activeDrag.groupStartPositions.map((node) => ({
            id: node.id,
            x: Math.round(node.x + dx),
            y: Math.round(node.y + dy)
          })));
        } else {
          void persistNodePosition(
            activeDrag.nodeId,
            Math.round(activeDrag.startX + dx),
            Math.round(activeDrag.startY + dy)
          );
        }
        const draggedNode = nodeById.get(activeDrag.nodeId);
        if (draggedNode?.manifest.type === "collection" && !activeDrag.groupStartPositions?.length) {
          const canvasBounds = canvasRef.current?.getBoundingClientRect();
          const overDock = Boolean(canvasBounds
            && event.clientX >= canvasBounds.left + 64
            && event.clientX <= canvasBounds.right - 64
            && event.clientY >= canvasBounds.top
            && event.clientY <= canvasBounds.top + (collectionDockOpen ? 140 : 24));
          setDockedCollectionIds(overDock
            ? [...new Set([...dockedCollectionIds, activeDrag.nodeId])]
            : dockedCollectionIds.filter((id) => id !== activeDrag.nodeId));
        }
      }
      if (activeDrag.kind === "connection") {
        const target = document.elementFromPoint(event.clientX, event.clientY);
        const input = target instanceof HTMLElement ? target.closest<HTMLElement>("[data-node-input-id]") : null;
        const output = target instanceof HTMLElement ? target.closest<HTMLElement>("[data-node-output-id]") : null;
        const toNodeId = input?.dataset.nodeInputId;
        const fromNodeId = output?.dataset.nodeOutputId;
        const fromPinned = output?.dataset.pinnedOutput === "true" || activeDrag.fromPinned === true;
        if (activeDrag.direction === "fromOutput" && toNodeId && toNodeId !== activeDrag.fromNodeId) {
          void addCanvasEdge(activeDrag.fromNodeId, toNodeId, { fromPinned });
        } else if (activeDrag.direction === "fromInput" && fromNodeId && fromNodeId !== activeDrag.toNodeId) {
          void addCanvasEdge(fromNodeId, activeDrag.toNodeId ?? activeDrag.fromNodeId, { fromPinned });
        } else {
          const point = screenToWorld(event.clientX, event.clientY);
          if (activeDrag.direction === "fromOutput") {
            setNodeCreateMenu({
              x: event.clientX,
              y: event.clientY,
              worldX: point.x,
              worldY: point.y,
              fromNodeId: activeDrag.fromNodeId,
              fromPinned: activeDrag.fromPinned
            });
          }
        }
      }
      if (activeDrag.kind === "stackItem") {
        const point = screenToWorld(event.clientX, event.clientY);
        if (interactionMovedRef.current && isPointInsideCanvas(event.clientX, event.clientY)) {
          void duplicateStackItemNode(activeDrag.nodeId, activeDrag.stackItemId, point);
        }
      }
      if (activeDrag.kind === "folder") {
        if (!activeDrag.collapsed) {
          const dx = (event.clientX - activeDrag.startClientX) / viewportScale;
          const dy = (event.clientY - activeDrag.startClientY) / viewportScale;
          void persistNodePositions(activeDrag.nodeStartPositions.map((node) => ({
            id: node.id,
            x: Math.round(node.x + dx),
            y: Math.round(node.y + dy)
          })));
        }
      }
      if (activeDrag.kind === "collectionItem") {
        const point = screenToWorld(event.clientX, event.clientY);
        const moved = Math.hypot(event.clientX - activeDrag.startClientX, event.clientY - activeDrag.startClientY) > 6;
        if (moved && isPointInsideCanvas(event.clientX, event.clientY)) {
          void duplicateCollectionItemNode(activeDrag.nodeId, activeDrag.itemId, point);
        }
      }
      if (activeDrag.kind === "selection") {
        const bounds = normalizedRect(activeDrag.startX, activeDrag.startY, activeDrag.currentX, activeDrag.currentY);
        const selected = nodes.filter((node) => rectIntersects(bounds, node.canvas)).map((node) => node.canvas.id);
        setSelectedNodeIds(selected);
        setSelectedNodeId(selected[selected.length - 1] ?? null);
      }
      setDragState(null);
    }

    function handlePointerCancel(event: PointerEvent) {
      if (event.pointerId !== activeDrag.pointerId) return;
      interactionMovedRef.current = false;
      setDragState(null);
    }

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerCancel);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerCancel);
    };
  }, [dragState, library, viewport, viewportScale, nodes, nodeById, collectionDockOpen, dockedCollectionIds, canvasFolders, canvasFoldersByLibrary]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.code === "KeyZ") {
        if (isTextEditingTarget(event.target)) return;
        event.preventDefault();
        void undoCanvas();
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      if (isTextEditingTarget(event.target)) return;
      if (selectedNodeId) {
        event.preventDefault();
        void deleteSelectedNodes(selectedNodeIds.length ? selectedNodeIds : [selectedNodeId]);
        return;
      }
      if (selectedEdgeId) {
        event.preventDefault();
        void deleteSelectedEdge(selectedEdgeId);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedNodeId, selectedNodeIds, selectedEdgeId]);

  useEffect(() => {
    function closeFloatingMenus(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.closest(".stackItemMenu, .contentMenu, .collectionItemMenu, .nodeCreateMenu, .selectionMenu, .projectMenu, .stackBoard, .modelMenu, .nodeActionContextMenu, .canvasActionParamsDialog")) return;
      setStackItemMenu(null);
      setContentMenu(null);
      setCollectionItemMenu(null);
      setSelectionMenu(null);
      setProjectMenu(null);
      setNodeActionContextMenu(null);
    }

    window.addEventListener("pointerdown", closeFloatingMenus);
    return () => window.removeEventListener("pointerdown", closeFloatingMenus);
  }, []);

  useEffect(() => {
    if (!contentMenu) return;
    const animationFrame = window.requestAnimationFrame(() => contentMenuPosition.ref.current?.focus());
    function closeOnFocusOutside(event: FocusEvent) {
      const target = event.target;
      if (target instanceof Node && contentMenuPosition.ref.current?.contains(target)) return;
      setContentMenu(null);
    }

    window.addEventListener("focusin", closeOnFocusOutside, true);
    return () => {
      window.cancelAnimationFrame(animationFrame);
      window.removeEventListener("focusin", closeOnFocusOutside, true);
    };
  }, [contentMenu]);

  useEffect(() => {
    const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
    if (!icon) return;
    const initialHref = icon.getAttribute("href") ?? "/snarkroute-icon.png";
    const initialType = icon.getAttribute("type");
    const initialTitle = document.title;
    if (!generationRunning) {
      icon.href = initialHref;
      if (initialType) icon.type = initialType;
      return;
    }

    let frame = 0;
    document.title = `⚙ ${initialTitle}`;
    icon.type = "image/svg+xml";
    icon.href = busyFaviconFrames[frame];
    const timer = window.setInterval(() => {
      frame = (frame + 1) % busyFaviconFrames.length;
      icon.href = busyFaviconFrames[frame];
    }, 120);
    return () => {
      window.clearInterval(timer);
      icon.href = initialHref;
      if (initialType) icon.type = initialType;
      document.title = initialTitle;
    };
  }, [generationRunning]);

  const connectionPreview = dragState?.kind === "connection" ? dragState : null;

  async function refreshLibrary() {
    try {
      setLoading(true);
      const [snapshotResult, projectListResult] = await Promise.allSettled([
        apiGet<LibrarySnapshot>("/api/libraries/current"),
        apiGet<ProjectListResponse>("/api/libraries/projects")
      ]);

      if (snapshotResult.status === "fulfilled") {
        applyLibrarySnapshot(snapshotResult.value);
      }
      if (projectListResult.status === "fulfilled") {
        setProjects(projectListResult.value.projects);
      }

      if (snapshotResult.status === "rejected") throw snapshotResult.reason;
      if (projectListResult.status === "rejected") throw projectListResult.reason;
      setStatus(snapshotResult.value.canvas ? "Canvas ready" : "Library has no canvas");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open local library.");
    } finally {
      setLoading(false);
    }
  }

  async function refreshModelsAndProviders(refreshConnectedCatalogs = false) {
    try {
      const settings = await apiGet<ProviderSettings>("/api/settings");
      setProviderSettings(settings);
      const refreshErrors: Partial<Record<string, string>> = {};
      if (refreshConnectedCatalogs && settings.openrouter?.configured) {
        try {
          await apiPost("/api/providers/openrouter/refresh-model-catalog", {});
        } catch (error) {
          refreshErrors.openrouter = error instanceof Error ? error.message : "Catalog refresh failed.";
        }
      }
      const catalog = await loadModelCatalog(apiGet, settings);
      setAvailableModels(catalog.availableModels);
      setProviderErrors({ ...catalog.errors, ...refreshErrors });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not load model sources.";
      setProviderErrors({ settings: message });
      setAvailableModels([]);
    }
  }

  async function saveProviderToken(providerId: ProviderId, key: string, extras?: Record<string, string>) {
    const config = providerDefinitions.find((provider) => provider.id === providerId);
    if (!config || !key.trim()) return;
    setProviderConnectionTests((current) => ({ ...current, [providerId]: undefined }));
    try {
      await apiPost(config.settingsEndpoint, { [config.keyField]: key.trim(), ...(extras ?? {}) });
      let refreshWarning = "";
      if (providerId === "openrouter") {
        try {
          await apiPost("/api/providers/openrouter/refresh-model-catalog", {});
        } catch (error) {
          refreshWarning = error instanceof Error ? ` Catalog refresh failed: ${error.message}` : " Catalog refresh failed.";
        }
      }
      setProviderNotice((current) => ({ ...current, [providerId]: `Connection saved locally.${refreshWarning}` }));
      await refreshModelsAndProviders();
    } catch (error) {
      setProviderErrors((current) => ({ ...current, [providerId]: error instanceof Error ? error.message : "Connection failed." }));
    }
  }

  async function testProvider(providerId: ProviderId) {
    setProviderConnectionTests((current) => ({ ...current, [providerId]: { loading: true, result: current[providerId]?.result } }));
    setProviderErrors((current) => ({ ...current, [providerId]: undefined }));
    try {
      const response = await fetchApi(`/api/providers/${encodeURIComponent(providerId)}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(15_000)
      });
      const body: unknown = await response.json();
      if (!isProviderConnectionTest(body)) throw new Error("Server returned an invalid connection-test response.");
      setProviderConnectionTests((current) => ({ ...current, [providerId]: { loading: false, result: body } }));
      setProviderNotice((current) => ({ ...current, [providerId]: body.message }));
    } catch (error) {
      const result: ProviderConnectionTest = {
        status: "failed",
        ok: false,
        message: error instanceof Error && error.name === "TimeoutError" ? "Connection test timed out." : error instanceof Error ? error.message : "Connection test failed.",
        details: { reason: "network" }
      };
      setProviderConnectionTests((current) => ({ ...current, [providerId]: { loading: false, result } }));
      setProviderNotice((current) => ({ ...current, [providerId]: result.message }));
    }
  }

  async function refreshProviderModels(providerId: ProviderId) {
    try {
      if (providerId === "openrouter") await apiPost("/api/providers/openrouter/refresh-model-catalog", {});
      await refreshModelsAndProviders();
      setProviderNotice((current) => ({ ...current, [providerId]: "Model catalog refreshed." }));
    } catch (error) {
      setProviderErrors((current) => ({ ...current, [providerId]: error instanceof Error ? error.message : "Refresh failed." }));
    }
  }

  function addCustomModel(profile: Omit<ModelOption, "isAvailable" | "statusReason">) {
    setCustomModels([
      ...customModels.filter((model) => model.id !== profile.id || model.providerId !== profile.providerId),
      { ...profile, isAvailable: true, statusReason: "User-defined model profile." }
    ]);
  }

  async function testAndSaveLocalProvider(profile: Omit<LocalProviderConnection, "status" | "statusReason">) {
    let result: Pick<LocalProviderConnection, "status" | "statusReason">;
    try {
      const response = await fetch(profile.endpointUrl, { method: "GET" });
      result = response.ok
        ? { status: "connected" }
        : { status: "error", statusReason: `Endpoint returned HTTP ${response.status}.` };
    } catch {
      result = { status: "error", statusReason: "Endpoint is unreachable from the browser or blocks CORS." };
    }
    let discoveredModels: LocalProviderConnection["models"];
    if (result.status === "connected" && supportsLocalModelDiscovery(profile.providerType)) {
      try {
        discoveredModels = await discoverLocalModels(profile.endpointUrl, profile.providerType);
      } catch (error) {
        result = { status: "error", statusReason: error instanceof Error ? error.message : "Could not discover local models." };
      }
    }
    setLocalProviders([...localProviders.filter((provider) => provider.id !== profile.id), { ...profile, ...result, models: discoveredModels }]);
  }

  async function refreshSavedLocalModelCatalogs() {
    const refreshable = localProviders.filter((provider) => provider.status === "connected" && supportsLocalModelDiscovery(provider.providerType));
    if (refreshable.length === 0) return;
    const refreshed = await Promise.all(localProviders.map(async (provider) => {
      if (provider.status !== "connected" || !supportsLocalModelDiscovery(provider.providerType)) return provider;
      try {
        return { ...provider, models: await discoverLocalModels(provider.endpointUrl, provider.providerType) };
      } catch {
        return provider;
      }
    }));
    setLocalProviders(refreshed);
  }

  async function openNestedLibrary(path: string) {
    try {
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/open", { path });
      applyLibrarySnapshot(snapshot);
      setStatus(snapshot.canvas ? "Opened nested canvas" : "Opened collection library");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open nested library.");
    }
  }

  async function handleDrop(event: React.DragEvent<HTMLElement>) {
    event.preventDefault();
    setIsDragging(false);
    if (!library) {
      setStatus(apiUnavailableMessage);
      return;
    }
    const files = [...event.dataTransfer.files];
    const setupFile = files.find((item) => canImportCanvasSettingsFilename(item.name));
    if (setupFile) {
      await importCanvasSettingsFile(setupFile);
      return;
    }
    const packageFile = files.find((item) => canImportNodePackageFilename(item.name));
    if (packageFile) {
      await importNodePackageFile(packageFile);
      return;
    }
    const file = files.find((item) => isImageFile(item) || isVideoFile(item) || isAudioFile(item) || isTextFile(item));
    const canvas = canvasRef.current;
    if (!file || !canvas) {
      setStatus("Drop an image, text file, video, or audio. Folders use Add Folder so SnarkRoute can ask what typed node to create.");
      return;
    }

    const bounds = canvas.getBoundingClientRect();
    const dropX = (event.clientX - bounds.left + canvas.scrollLeft - viewport.x) / viewportScale;
    const dropY = (event.clientY - bounds.top + canvas.scrollTop - viewport.y) / viewportScale;
    if (isImageFile(file)) await importImageFileAt(file, { x: dropX, y: dropY });
    else if (isTextFile(file)) await importTextFileAt(file, { x: dropX, y: dropY });
    else if (isAudioFile(file)) await importAudioFileAt(file, { x: dropX, y: dropY });
    else await importVideoFileAt(file, { x: dropX, y: dropY });
  }

  async function importImageFileAt(file: File, point: { x: number; y: number }) {
    if (!library) {
      setStatus(apiUnavailableMessage);
      return;
    }
    setStatus(`Importing ${file.name || "clipboard image"}...`);
    try {
      const dataBase64 = await fileToBase64(file);
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-image", {
        filename: file.name || `clipboard-${Date.now()}.png`,
        dataBase64,
        dropX: point.x,
        dropY: point.y,
        width: imageNodeWidth,
        height: imageNodeHeight
      });
      applyLibrarySnapshot(snapshot);
      void refreshProjects();
      setStatus("Image node imported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Image import failed.");
    }
  }

  function handleCanvasPointerDown(event: React.PointerEvent<HTMLElement>) {
    if ((event.button !== 0 && event.button !== 1) || event.target !== event.currentTarget) return;
    if (event.button === 1) event.preventDefault();
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setNodeCreateMenu(null);
    setSelectionMenu(null);
    setStackItemMenu(null);
    interactionMovedRef.current = false;
    if (event.button === 0) {
      const point = screenToWorld(event.clientX, event.clientY);
      setDragState({
        kind: "selection",
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        currentClientX: event.clientX,
        currentClientY: event.clientY,
        startX: point.x,
        startY: point.y,
        currentX: point.x,
        currentY: point.y
      });
      return;
    }
    setDragState({
      kind: "canvas",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startPanX: viewport.x,
      startPanY: viewport.y,
      startScale: viewportScale
    });
  }

  function handleCanvasWheel(event: React.WheelEvent<HTMLElement>) {
    if (isScrollableWheelTarget(event.target, event.currentTarget)) {
      event.stopPropagation();
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.scrollLeft = 0;
    canvas.scrollTop = 0;

    const bounds = canvas.getBoundingClientRect();
    const pointerX = event.clientX - bounds.left;
    const pointerY = event.clientY - bounds.top;
    const worldX = (pointerX - viewport.x) / viewportScale;
    const worldY = (pointerY - viewport.y) / viewportScale;
    const nextScale = clamp(viewportScale * Math.exp(-event.deltaY * 0.0012), minCanvasScale, maxCanvasScale);

    setViewport({
      x: Math.round(pointerX - worldX * nextScale),
      y: Math.round(pointerY - worldY * nextScale),
      scale: Number(nextScale.toFixed(3))
    });
  }

  function handleCanvasContextMenu(event: React.MouseEvent<HTMLElement>) {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    const point = screenToWorld(event.clientX, event.clientY);
    setContentMenu(null);
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setNodeCreateMenu({
      x: event.clientX,
      y: event.clientY,
      worldX: point.x,
      worldY: point.y
    });
  }

  function handleNodePointerDown(event: React.PointerEvent<HTMLElement>, node: NodeView) {
    if (event.button === 1) {
      event.preventDefault();
      setSelectedNodeId(null);
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      setNodeCreateMenu(null);
      interactionMovedRef.current = false;
      setDragState({
        kind: "canvas",
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startPanX: viewport.x,
        startPanY: viewport.y,
        startScale: viewportScale
      });
      return;
    }
    if (event.button !== 0) return;
    event.stopPropagation();
    setNodeCreateMenu(null);
    setSelectedEdgeId(null);
    interactionMovedRef.current = false;
    const groupIds = selectedNodeIds.includes(node.canvas.id) && selectedNodeIds.length > 1 ? selectedNodeIds : [];
    const groupStartPositions = groupIds
      .map((id) => nodes.find((entry) => entry.canvas.id === id)?.canvas)
      .filter((entry): entry is CanvasNode => Boolean(entry))
      .map((entry) => ({ id: entry.id, x: entry.x, y: entry.y }));
    setDragState({
      kind: "node",
      pointerId: event.pointerId,
      nodeId: node.canvas.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: node.canvas.x,
      startY: node.canvas.y,
      groupStartPositions: groupStartPositions.length > 1 ? groupStartPositions : undefined
    });
  }

  function createFolderFromSelection() {
    const selectedNodes = selectedNodeIds
      .map((nodeId) => nodeById.get(nodeId)?.canvas)
      .filter((node): node is CanvasNode => Boolean(node));
    if (selectedNodes.length < 2) {
      setStatus("Select at least two nodes to create a folder.");
      return;
    }
    const title = window.prompt("Folder name", "Folder")?.trim();
    if (!title) return;
    const folder = createCanvasFolder(`folder_${Date.now().toString(36)}`, title, selectedNodes);
    updateCanvasFolders(placeNodesInFolder(canvasFolders, folder));
    setSelectionMenu(null);
    setStatus(`Created folder “${title}” with ${selectedNodes.length} nodes`);
  }

  function handleFolderPointerDown(event: React.PointerEvent<HTMLElement>, folder: CanvasFolder) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    interactionMovedRef.current = false;
    setSelectedEdgeId(null);
    setSelectionMenu(null);
    const memberNodes = folder.nodeIds.flatMap((nodeId) => {
      const node = nodeById.get(nodeId)?.canvas;
      return node ? [node] : [];
    });
    const collapsedFolder = folder.collapsed && !folder.nodeOffsets
      ? collapseCanvasFolder(folder, memberNodes)
      : folder;
    setDragState({
      kind: "folder",
      pointerId: event.pointerId,
      folderId: folder.id,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startX: folder.x,
      startY: folder.y,
      nodeStartPositions: memberNodes.map((node) => ({ id: node.id, x: node.x, y: node.y })),
      collapsed: folder.collapsed,
      nodeOffsets: collapsedFolder.nodeOffsets
    });
  }

  function updateCanvasFolder(folderId: string, patch: Pick<CanvasFolder, "title">) {
    updateCanvasFolders(canvasFolders.map((folder) => folder.id === folderId ? { ...folder, ...patch } : folder));
  }

  function toggleCanvasFolder(folder: CanvasFolder) {
    if (!folder.collapsed) {
      const memberNodes = folder.nodeIds.flatMap((nodeId) => {
        const node = nodeById.get(nodeId)?.canvas;
        return node ? [node] : [];
      });
      const collapsedFolder = collapseCanvasFolder(folder, memberNodes);
      updateCanvasFolders(canvasFolders.map((entry) => entry.id === folder.id ? collapsedFolder : entry));
      return;
    }

    const expanded = expandCanvasFolder(folder);
    updateCanvasFolders(canvasFolders.map((entry) => entry.id === folder.id ? expanded.folder : entry));
    if (expanded.nodePositions.length > 0) void persistNodePositions(expanded.nodePositions);
  }

  function removeCanvasFolder(folderId: string) {
    const folder = canvasFolders.find((entry) => entry.id === folderId);
    if (folder?.collapsed) {
      const expanded = expandCanvasFolder(folder);
      if (expanded.nodePositions.length > 0) void persistNodePositions(expanded.nodePositions);
    }
    updateCanvasFolders(canvasFolders.filter((folder) => folder.id !== folderId));
    setStatus("Folder removed; its nodes remain on the canvas.");
  }

  function handleOutputPointerDown(event: React.PointerEvent<HTMLElement>, node: NodeView, pointOverride?: { x: number; y: number }) {
    if (event.button !== 0) return;
    event.stopPropagation();
    setNodeCreateMenu(null);
    setSelectedEdgeId(null);
    interactionMovedRef.current = false;
    const start = pointOverride ?? nodeOutputPoint(node.canvas);
    setDragState({
      kind: "connection",
      pointerId: event.pointerId,
      direction: "fromOutput",
      fromNodeId: node.canvas.id,
      startX: start.x,
      startY: start.y,
      currentX: start.x,
      currentY: start.y,
      fromPinned: Boolean(pointOverride)
    });
  }

  function handleInputPointerDown(event: React.PointerEvent<HTMLElement>, node: NodeView, pointOverride?: { x: number; y: number }) {
    if (event.button !== 0) return;
    event.stopPropagation();
    setNodeCreateMenu(null);
    setSelectedEdgeId(null);
    interactionMovedRef.current = false;
    const start = pointOverride ?? nodeInputPoint(node.canvas);
    setDragState({
      kind: "connection",
      pointerId: event.pointerId,
      direction: "fromInput",
      fromNodeId: node.canvas.id,
      toNodeId: node.canvas.id,
      startX: start.x,
      startY: start.y,
      currentX: start.x,
      currentY: start.y
    });
  }

  function handleNodeClick(event: React.MouseEvent<HTMLElement>, node: NodeView) {
    event.stopPropagation();
    if (interactionMovedRef.current) {
      interactionMovedRef.current = false;
      return;
    }
    if (event.ctrlKey || event.metaKey || event.shiftKey) {
      setSelectedNodeIds((current) => {
        const next = current.includes(node.canvas.id) ? current.filter((id) => id !== node.canvas.id) : [...current, node.canvas.id];
        setSelectedNodeId(next[next.length - 1] ?? null);
        return next;
      });
    } else {
      setSelectedNodeId(node.canvas.id);
      setSelectedNodeIds([node.canvas.id]);
    }
    setSelectedEdgeId(null);
  }

  function handleNodeContextMenu(event: React.MouseEvent<HTMLElement>, node: NodeView) {
    event.preventDefault();
    event.stopPropagation();
    setContentMenu(null);
    const selection = selectedNodeIds.includes(node.canvas.id) ? selectedNodeIds : [node.canvas.id];
    setSelectedNodeId(node.canvas.id);
    setSelectedNodeIds(selection);
    setSelectedEdgeId(null);
    setSelectionMenu({ x: event.clientX, y: event.clientY, nodeId: node.canvas.id });
  }

  function updateNodePosition(nodeId: string, x: number, y: number) {
    setLibrary((current) => current ? mapLibraryNode(current, nodeId, x, y) : current);
  }

  function updateNodePositions(positions: { id: string; x: number; y: number }[]) {
    setLibrary((current) => current ? mapLibraryNodes(current, positions) : current);
  }

  function pushUndoSnapshot() {
    if (!library?.canvas) return;
    undoStackRef.current = [...undoStackRef.current.slice(-29), structuredClone(library.canvas)];
  }

  async function undoCanvas() {
    const previous = undoStackRef.current.pop();
    if (!previous) return;
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", previous);
      await refreshLibrary();
      setSelectedNodeId(null);
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      setStatus("Undo");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not undo.");
    }
  }

  async function persistNodePosition(nodeId: string, x: number, y: number) {
    if (!library?.canvas) return;
    pushUndoSnapshot();
    const canvas = {
      ...library.canvas,
      nodes: library.canvas.nodes.map((node) => node.id === nodeId ? { ...node, x, y } : node)
    };
    updateNodePosition(nodeId, x, y);
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      setStatus("Canvas saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save canvas position.");
    }
  }

  async function persistNodePositions(positions: { id: string; x: number; y: number }[]) {
    if (!library?.canvas) return;
    pushUndoSnapshot();
    const byId = new Map(positions.map((position) => [position.id, position]));
    const canvas = {
      ...library.canvas,
      nodes: library.canvas.nodes.map((node) => {
        const position = byId.get(node.id);
        return position ? { ...node, x: position.x, y: position.y } : node;
      })
    };
    updateNodePositions(positions);
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      setStatus("Canvas saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save canvas position.");
    }
  }

  async function addCanvasEdge(fromNodeId: string, toNodeId: string, options?: { fromPinned?: boolean }) {
    if (!library?.canvas) return;
    const existing = (library.canvas.edges ?? []).find((edge) => edge.fromNodeId === fromNodeId && edge.toNodeId === toNodeId);
    if (existing && Boolean(existing.fromPinned) === Boolean(options?.fromPinned)) return;
    pushUndoSnapshot();
    const edges = existing
      ? (library.canvas.edges ?? []).map((edge) => edge.id === existing.id
        ? { ...edge, fromPinned: options?.fromPinned || undefined }
        : edge)
      : [...(library.canvas.edges ?? []), {
          id: `edge_${Date.now().toString(36)}`,
          fromNodeId,
          toNodeId,
          fromPinned: options?.fromPinned || undefined
        } as CanvasEdge];
    const canvas = { ...library.canvas, edges };
    setLibrary((current) => current ? { ...current, canvas } : current);
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      applyLibrarySnapshot(await apiGet<LibrarySnapshot>("/api/libraries/current"));
      setStatus("Connection saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save connection.");
    }
  }

  async function toggleNodePinned(nodeId: string) {
    if (!library?.canvas) return;
    const next = togglePinnedNodeState(
      library.canvas.pinnedNodeIds ?? [],
      library.canvas.edges ?? [],
      nodeId,
      nodeById.get(nodeId)?.manifest.type
    );
    if (next.blocked) {
      setStatus("Collections are pinned by dragging them into the dock.");
      return;
    }
    pushUndoSnapshot();
    const canvas = { ...library.canvas, pinnedNodeIds: next.pinnedNodeIds, edges: next.edges };
    setLibrary((current) => current ? { ...current, canvas } : current);
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      applyLibrarySnapshot(await apiGet<LibrarySnapshot>("/api/libraries/current"));
      setStatus(next.pinnedNodeIds.includes(nodeId) ? "Node pinned to top bar" : "Node unpinned from top bar");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not update pinned node.");
    }
  }

  async function syncRepresentationEdge(edgeId: string) {
    try {
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/edges/${encodeURIComponent(edgeId)}/sync-representation`, {});
      applyLibrarySnapshot(snapshot);
      setStatus("Representation refreshed");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not refresh representation.");
    }
  }

  async function saveEdgeNote(edgeId: string, note: string) {
    if (!library?.canvas) return;
    const normalizedNote = note.trim();
    const canvas: CanvasDocument = {
      ...library.canvas,
      edges: (library.canvas.edges ?? []).map((edge) => edge.id === edgeId ? {
        ...edge,
        note: normalizedNote || undefined
      } : edge)
    };
    setLibrary((current) => current ? { ...current, canvas } : current);
    try {
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      setStatus(normalizedNote ? "Edge note saved" : "Edge note cleared");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save edge note.");
    }
  }

  async function createConnectedNode(type: "image" | "video" | "audio" | "text" | "collection", variant?: "note") {
    if (!nodeCreateMenu) return;
    const createMenu = nodeCreateMenu;
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    setNodeCreateMenu(null);
    try {
      pushUndoSnapshot();
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/nodes", {
        type,
        variant,
        x: createMenu.worldX,
        y: createMenu.worldY,
        width: variant === "note" ? 280 : imageNodeWidth,
        height: variant === "note" ? 220 : type === "text" ? 180 : type === "collection" ? 280 : imageNodeHeight,
        connectFromNodeId: variant === "note" ? undefined : createMenu.fromNodeId
      });
      const createdNodeId = snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      const finalSnapshot = createMenu.fromPinned && createMenu.fromNodeId && createdNodeId && snapshot.canvas
        ? {
            ...snapshot,
            canvas: await apiPut<CanvasDocument>("/api/libraries/current/canvas", {
              ...snapshot.canvas,
              edges: setConnectionPinnedSource(snapshot.canvas.edges ?? [], createMenu.fromNodeId, createdNodeId)
            })
          }
        : snapshot;
      if (!applyLibrarySnapshot(finalSnapshot, mutationSeq)) return;
      setSelectedNodeId(createdNodeId);
      setSelectedNodeIds(createdNodeId ? [createdNodeId] : []);
      setStatus(`${variant === "note" ? "Note" : type === "image" ? "Image" : type === "video" ? "Video" : type === "audio" ? "Audio" : type === "collection" ? "Collection" : "Text"} node created`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create node.");
    }
  }

  async function createConnectedRepresentation(type: NodeRepresentationType) {
    if (!nodeCreateMenu?.fromNodeId) return;
    const createMenu = nodeCreateMenu;
    const fromNodeId = nodeCreateMenu.fromNodeId;
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    setNodeCreateMenu(null);
    try {
      pushUndoSnapshot();
      const width = imageNodeWidth;
      const height = type === "text" ? 180 : imageNodeHeight;
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(fromNodeId)}/duplicate-as`, {
        type,
        x: Math.round(createMenu.worldX - width / 2),
        y: Math.round(createMenu.worldY - height / 2),
        width,
        height,
        connectFromNodeId: fromNodeId
      });
      const createdNodeId = snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      const finalSnapshot = createMenu.fromPinned && createdNodeId && snapshot.canvas
        ? {
            ...snapshot,
            canvas: await apiPut<CanvasDocument>("/api/libraries/current/canvas", {
              ...snapshot.canvas,
              edges: setConnectionPinnedSource(snapshot.canvas.edges ?? [], fromNodeId, createdNodeId)
            })
          }
        : snapshot;
      if (!applyLibrarySnapshot(finalSnapshot, mutationSeq)) return;
      setSelectedNodeId(createdNodeId);
      setSelectedNodeIds(createdNodeId ? [createdNodeId] : []);
      setStatus(`${representationLabel(type)} representation created`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create representation.");
    }
  }

  async function saveTextNode(nodeId: string, text: string) {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { text });
      applyLibrarySnapshot(snapshot);
      setStatus("Text saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save text.");
    }
  }

  async function saveTextNodeColor(nodeId: string, color: string) {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { color });
      applyLibrarySnapshot(snapshot);
      setStatus("Text color saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save text color.");
    }
  }

  async function captureVideoFrame(sourceNodeId: string, targetNodeId?: string, busyKey = sourceNodeId) {
    const sourceNode = nodes.find((candidate) => candidate.canvas.id === sourceNodeId && candidate.manifest.type === "video") as VideoNodeView | undefined;
    const video = videoElementsRef.current.get(sourceNodeId);
    if (!sourceNode || !video) {
      setStatus("Video preview is not ready.");
      return;
    }
    setVideoFrameCaptureBusyKey(busyKey);
    setStatus("Capturing current video frame...");
    try {
      const frame = await captureVideoElementFrame(video);
      const filename = `${safeDownloadName(sourceNode.manifest.title || "video")} frame ${formatVideoFrameTimestamp(frame.currentTime)}.png`;
      pushUndoSnapshot();
      const mutationSeq = beginLibraryMutation();
      const previousStackLength = targetNodeId
        ? (nodes.find((candidate) => candidate.canvas.id === targetNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined)?.manifest.stack.length
        : undefined;
      const snapshot = targetNodeId
        ? await apiPost<LibrarySnapshot>(`/api/libraries/current/image-nodes/${encodeURIComponent(targetNodeId)}/stack`, {
            filename,
            dataBase64: frame.dataBase64,
            skipDuplicate: true
          })
        : await apiPost<LibrarySnapshot>("/api/libraries/current/import-image", {
            filename,
            dataBase64: frame.dataBase64,
            dropX: sourceNode.canvas.x + sourceNode.canvas.width + imageNodeWidth / 2 + 80,
            dropY: sourceNode.canvas.y + imageNodeHeight / 2,
            width: imageNodeWidth,
            height: imageNodeHeight,
            connectFromNodeId: sourceNodeId,
            connectionKind: "videoFrame"
          });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      const capturedNode = targetNodeId
        ? snapshot.nodes.find((candidate) => candidate.canvas.id === targetNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined
        : snapshot.nodes.find((candidate) => candidate.manifest.type === "image" && candidate.canvas.id !== sourceNodeId && !nodes.some((existing) => existing.canvas.id === candidate.canvas.id)) as ImageNodeView | undefined;
      if (capturedNode) {
        setSelectedNodeId(capturedNode.canvas.id);
        setSelectedNodeIds([capturedNode.canvas.id]);
      }
      const duplicate = targetNodeId !== undefined && capturedNode?.manifest.stack.length === previousStackLength;
      setStatus(duplicate ? "Current frame is already in the image stack" : targetNodeId ? "Current frame added to image stack" : "Image node created from current frame");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not capture current video frame.");
    } finally {
      setVideoFrameCaptureBusyKey((current) => current === busyKey ? null : current);
    }
  }

  async function saveTextNodeInputMode(nodeId: string, inputMode: "text" | "dialogue") {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { inputMode });
      applyLibrarySnapshot(snapshot);
      setStatus(inputMode === "dialogue" ? "Dialogue mode enabled" : "Text mode enabled");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not switch input mode.");
    }
  }

  async function refreshProjects() {
    try {
      const projectList = await apiGet<ProjectListResponse>("/api/libraries/projects");
      setProjects(projectList.projects);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not load projects.");
    }
  }

  function applyProjectMutation(result: ProjectMutationResponse, message: string) {
    setLibrary(result.current);
    setProjects(result.projects);
    setSelectedNodeId(null);
    setSelectedNodeIds([]);
    setSelectedEdgeId(null);
    setProjectMenu(null);
    setStatus(message);
  }

  async function addProject() {
    try {
      setStatus("Selecting project folder...");
      const picked = await apiPost<{ path: string | null }>("/api/libraries/projects/pick-folder", {});
      if (!picked.path) {
        setStatus("Project selection canceled.");
        return;
      }
      const result = await apiPost<ProjectMutationResponse>("/api/libraries/projects/add", { path: picked.path });
      applyProjectMutation(result, "Project added.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not add project.");
    }
  }

  async function openProject(project: ProjectSummary) {
    try {
      const result = await apiPost<ProjectMutationResponse>("/api/libraries/projects/open", { path: project.path });
      applyProjectMutation(result, `Opened ${project.title}.`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open project.");
    }
  }

  async function copyProject(project: ProjectSummary) {
    try {
      await navigator.clipboard.writeText(project.path);
      setProjectMenu(null);
      setStatus("Project path copied.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not copy project.");
    }
  }

  async function pasteProject() {
    try {
      const path = (await navigator.clipboard.readText()).trim();
      if (!path) {
        setStatus("Clipboard does not contain a project path.");
        return;
      }
      const result = await apiPost<ProjectMutationResponse>("/api/libraries/projects/add", { path });
      applyProjectMutation(result, "Project pasted.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not paste project.");
    }
  }

  async function removeProject(project: ProjectSummary) {
    if (!window.confirm(`Remove "${project.title}" from the project list? Files on disk will stay in place.`)) return;
    try {
      const result = await apiPost<ProjectMutationResponse>("/api/libraries/projects/remove", { path: project.path });
      applyProjectMutation(result, "Project removed from the list.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not remove project.");
    }
  }

  async function openProjectInExplorer(project: ProjectSummary) {
    try {
      await apiPost("/api/libraries/projects/open-folder", { path: project.path });
      setProjectMenu(null);
      setStatus("Project opened in Explorer.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open project folder.");
    }
  }

  async function importProject(project: ProjectSummary) {
    await openProject(project);
  }

  function exportProject(project: ProjectSummary) {
    const data = new Blob([`${JSON.stringify(project, null, 2)}\n`], { type: "application/json" });
    downloadBlob(data, `${safeDownloadName(project.title)}.snarkproject.json`);
    setProjectMenu(null);
    setStatus("Project descriptor exported.");
  }

  async function openCoverPicker(project: ProjectSummary) {
    try {
      const result = await apiGet<ProjectImagesResponse>(`/api/libraries/projects/${encodeURIComponent(project.id)}/images`);
      setProjectMenu(null);
      setCoverPicker({ project, images: result.images });
      setStatus(result.images.length ? "Choose a project cover." : "No images found in this project.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not load project images.");
    }
  }

  async function chooseProjectCover(project: ProjectSummary, image: ProjectImageSummary) {
    try {
      const result = await apiPost<ProjectListResponse>(`/api/libraries/projects/${encodeURIComponent(project.id)}/cover`, { imageId: image.id });
      setProjects(result.projects);
      setCoverPicker(null);
      setStatus("Project cover updated.");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not update project cover.");
    }
  }

  async function importTextFileAt(file: File, point: { x: number; y: number }) {
    if (!library) {
      setStatus(apiUnavailableMessage);
      return;
    }
    setStatus(`Importing ${file.name || "text"}...`);
    try {
      const text = await file.text();
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-text", {
        filename: file.name || `text-${Date.now()}.txt`,
        text,
        dropX: point.x,
        dropY: point.y,
        width: imageNodeWidth,
        height: 180
      });
      applyLibrarySnapshot(snapshot);
      setStatus("Text node imported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Text import failed.");
    }
  }

  async function refreshLibraryContents() {
    try {
      applyLibrarySnapshot(await apiGet<LibrarySnapshot>("/api/libraries/current"));
    } catch {
      // Keep the current canvas visible when an external refresh is transiently unavailable.
    }
  }

  async function addTextToStack(nodeId: string, text: string) {
    try {
      await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { text });
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}/stack`, { text });
      applyLibrarySnapshot(snapshot);
      setStatus("Text added to stack");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not add text to stack.");
    }
  }

  async function setActiveTextStackItem(nodeId: string, selectedStackItemId: string | null) {
    const mutationSeq = beginLibraryMutation();
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}/stack/active`, { selectedStackItemId });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setStatus(selectedStackItemId ? "Stack text selected" : "Draft text selected");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not select text.");
    }
  }

  async function saveTextRouteSettings(nodeId: string, selection: ModelRouteSelection) {
    setModelSelections({ ...modelSelections, [nodeId]: selection });
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, selection);
      applyLibrarySnapshot(snapshot);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save text generation route.");
    }
  }

  async function runTextGeneration(nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string) {
    setModelSearchNodeId(null);
    setOpenStackNodeId(null);
    setStackItemMenu(null);
    setSelectionMenu(null);
    setNodeCreateMenu(null);
    try {
      setStatus("Generating text...");
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: true, message: "Generating..." } }));
      await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { text: prompt });
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}/generate`, {
        modelId: selection.modelId,
        routingPolicy: explicitModelPermission(selection),
        prompt,
        executionProvider: selection.executionProvider,
        fallbackAllowed: selection.fallbackAllowed,
        availableExecutionProviders,
        inputNodeIds,
        maxImageInputs,
        imageReferenceSyntax
      });
      applyLibrarySnapshot(snapshot);
      setProviderFunds(clearProviderFundsOnSuccess(providerFunds, successfulProviderId(selection, availableExecutionProviders)));
      setStatus("Generated text added to stack");
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message: "Added to stack" } }));
    } catch (error) {
      setProviderFunds(markProviderFundsError(providerFunds, apiErrorDetails(error)));
      const message = error instanceof Error ? error.message : "Could not generate text.";
      setStatus(message);
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message, error: true } }));
    }
  }

  async function saveMediaPrompt(nodeId: string, prompt: string) {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${mediaNodeRoute(nodeId)}/${encodeURIComponent(nodeId)}/prompt`, { prompt });
      applyLibrarySnapshot(snapshot);
      setStatus("Prompt saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save prompt.");
    }
  }

  async function saveMediaRouteSettings(type: "image" | "video" | "audio", nodeId: string, selection: ModelRouteSelection) {
    setModelSelections({ ...modelSelections, [nodeId]: selection });
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${type}-nodes/${encodeURIComponent(nodeId)}/route-settings`, selection);
      applyLibrarySnapshot(snapshot);
      setStatus("Execution route saved");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save execution route.");
    }
  }
  async function addLocalLibraryFolder() {
    const sourcePath = window.prompt("Add local library folder path");
    if (!sourcePath?.trim()) return;
    const mutationSeq = beginLibraryMutation();
    try {
      const point = viewportCenterWorldPoint();
      const scan = await apiPost<LocalLibraryScanResult>("/api/libraries/scan-local-library", { sourcePath: sourcePath.trim() });
      const action = chooseLocalFolderAction(scan);
      if (!action) return;
      if (action === "open") {
        const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-local-library", {
          sourcePath: sourcePath.trim(),
          viewMode: "media-folder",
          dropX: point.x,
          dropY: point.y
        });
        if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
        setStatus("Folder opened as library");
        return;
      }
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-local-folder-stack", {
        sourcePath: sourcePath.trim(),
        stackKind: action,
        dropX: point.x,
        dropY: point.y,
        width: imageNodeWidth,
        height: action === "text" ? 180 : imageNodeHeight
      });
      const createdNodeId = snapshot.nodes.find((node) => !nodes.some((currentNode) => currentNode.canvas.id === node.canvas.id))?.canvas.id ?? null;
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setSelectedNodeId(createdNodeId);
      setSelectedNodeIds(createdNodeId ? [createdNodeId] : []);
      setStatus(`${action === "image" ? "Image" : action === "video" ? "Video" : action === "audio" ? "Audio" : "Text"} stack node created`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not add local library folder.");
    }
  }

  async function setLibraryViewMode(nodeId: string, viewMode: LibraryViewMode) {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/library-nodes/${encodeURIComponent(nodeId)}/view-mode`, { viewMode });
      applyLibrarySnapshot(snapshot);
      setStatus(`Opened library as ${libraryViewLabel(viewMode)}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not change library view.");
    }
  }

  async function importVideoFileAt(file: File, point: { x: number; y: number }) {
    if (!library) {
      setStatus(apiUnavailableMessage);
      return;
    }
    setStatus(`Importing ${file.name || "video"}...`);
    try {
      const dataBase64 = await fileToBase64(file);
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-video", {
        filename: file.name || `video-${Date.now()}.mp4`,
        dataBase64,
        dropX: point.x,
        dropY: point.y,
        width: imageNodeWidth,
        height: imageNodeHeight
      });
      applyLibrarySnapshot(snapshot);
      setStatus("Video node imported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Video import failed.");
    }
  }

  async function importAudioFileAt(file: File, point: { x: number; y: number }) {
    if (!library) {
      setStatus(apiUnavailableMessage);
      return;
    }
    setStatus(`Importing ${file.name || "audio"}...`);
    try {
      const dataBase64 = await fileToBase64(file);
      const snapshot = await apiPost<LibrarySnapshot>("/api/libraries/current/import-audio", {
        filename: file.name || `audio-${Date.now()}.mp3`,
        dataBase64,
        dropX: point.x,
        dropY: point.y,
        width: imageNodeWidth,
        height: imageNodeHeight
      });
      applyLibrarySnapshot(snapshot);
      setStatus("Audio node imported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Audio import failed.");
    }
  }

  async function renameNode(nodeId: string, title: string) {
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/title`, { title });
      applyLibrarySnapshot(snapshot);
      setStatus("Node renamed");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not rename node.");
    }
  }

  function mediaNodeRoute(nodeId: string): "image-nodes" | "video-nodes" | "audio-nodes" {
    const type = nodes.find((node) => node.canvas.id === nodeId)?.manifest.type;
    if (type === "video") return "video-nodes";
    if (type === "audio") return "audio-nodes";
    return "image-nodes";
  }

  function stackNodeRoute(node: ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView): "image-nodes" | "video-nodes" | "audio-nodes" | "text-nodes" {
    if (node.manifest.type === "text") return "text-nodes";
    if (node.manifest.type === "video") return "video-nodes";
    if (node.manifest.type === "audio") return "audio-nodes";
    return "image-nodes";
  }

  function stackItemsForNode(node: ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView): Array<ImageStackItem | TextStackItem> {
    if (node.manifest.type === "text") return (node as TextNodeView).stack;
    return (node as ImageNodeView | VideoNodeView | AudioNodeView).manifest.stack;
  }

  async function addFileToNodeStack(nodeId: string, file: File) {
    const route = mediaNodeRoute(nodeId);
    const kind = route === "video-nodes" ? "video" : route === "audio-nodes" ? "audio" : "image";
    try {
      setStatus(`Adding ${file.name || kind} to stack...`);
      const dataBase64 = await fileToBase64(file);
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack`, {
        filename: file.name || `pasted-${kind}`,
        dataBase64
      });
      applyLibrarySnapshot(snapshot);
      setSelectedNodeId(nodeId);
      setSelectedNodeIds([nodeId]);
      setStatus(`${kind === "image" ? "Image" : kind === "video" ? "Video" : "Audio"} added to stack`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : `Could not add ${kind} to stack.`);
    }
  }

  async function uploadImageToNodeStack(nodeId: string) {
    const route = mediaNodeRoute(nodeId);
    const input = document.createElement("input");
    input.type = "file";
    input.accept = route === "video-nodes"
      ? ".mp4,.webm,.mov,video/mp4,video/webm,video/quicktime"
      : route === "audio-nodes"
        ? ".mp3,.wav,.ogg,.m4a,.flac,audio/mpeg,audio/wav,audio/ogg,audio/mp4,audio/flac"
        : ".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      await addFileToNodeStack(nodeId, file);
    };
    input.click();
  }

  function toggleNodeCollapsed(nodeId: string) {
    setCollapsedNodeIds(collapsedNodeIds.includes(nodeId)
      ? collapsedNodeIds.filter((id) => id !== nodeId)
      : [...collapsedNodeIds, nodeId]
    );
    setOpenStackNodeId((current) => current === nodeId ? null : current);
    setModelSearchNodeId((current) => current === nodeId ? null : current);
  }

  async function openCropEditor(requestedSourceNodeId: string, cropNodeId?: string) {
    const requestedNode = nodes.find((candidate) => candidate.canvas.id === requestedSourceNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined;
    const implicitCropNode = !cropNodeId && requestedNode?.manifest.crop?.sourceNodeId
      ? requestedNode
      : undefined;
    const resolvedCropNodeId = cropNodeId ?? implicitCropNode?.canvas.id;
    const sourceNodeId = implicitCropNode?.manifest.crop?.sourceNodeId ?? requestedSourceNodeId;
    const sourceNode = nodes.find((candidate) => candidate.canvas.id === sourceNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined;
    const cropNode = resolvedCropNodeId ? nodes.find((candidate) => candidate.canvas.id === resolvedCropNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined : undefined;
    if (!sourceNode?.previewUrl) {
      setStatus("Image node has no image to crop.");
      return;
    }
    const src = `${apiBase}${sourceNode.previewUrl}?v=${encodeURIComponent(sourceNode.activeStackItem?.id ?? sourceNode.manifest.id)}`;
    const response = await fetch(src);
    if (!response.ok) {
      setStatus("Could not load image for crop.");
      return;
    }
    const savedCrop = cropNode?.manifest.crop?.sourceNodeId === sourceNodeId ? cropNode.manifest.crop : undefined;
    setCropDraft({
      sourceNodeId,
      cropNodeId: resolvedCropNodeId,
      title: cropNode?.manifest.title || sourceNode.manifest.title || "Image",
      src: URL.createObjectURL(await response.blob()),
      rect: savedCrop?.rect ?? { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      aspectRatio: savedCrop?.aspectRatio ?? null
    });
  }

  async function applyCropResult(draft: CropDraft, dataUrl: string) {
    const sourceNode = nodes.find((node) => node.canvas.id === draft.sourceNodeId);
    if (!sourceNode) return;
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      const base64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
      const crop = { sourceNodeId: draft.sourceNodeId, rect: draft.rect, aspectRatio: draft.aspectRatio };
      const snapshot = draft.cropNodeId
        ? await apiPost<LibrarySnapshot>(`/api/libraries/current/image-nodes/${encodeURIComponent(draft.cropNodeId)}/stack`, {
          filename: `${safeDownloadName(draft.title)} crop.png`,
          dataBase64: base64,
          crop
        })
        : await apiPost<LibrarySnapshot>("/api/libraries/current/import-image", {
          filename: `${safeDownloadName(draft.title)} crop.png`,
          dataBase64: base64,
          dropX: sourceNode.canvas.x + sourceNode.canvas.width + imageNodeWidth / 2 + 80,
          dropY: sourceNode.canvas.y + imageNodeHeight / 2,
          width: imageNodeWidth,
          height: imageNodeHeight,
          connectFromNodeId: draft.sourceNodeId,
          crop
        });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      const cropNodeId = draft.cropNodeId ?? snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      setSelectedNodeId(cropNodeId);
      setSelectedNodeIds(cropNodeId ? [cropNodeId] : []);
      setCropDraft(null);
      setStatus(draft.cropNodeId ? "Crop added to stack" : "Crop created");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not crop image.");
    }
  }

  function openImageCorrection(sourceNodeId: string, targetNodeId?: string, settings?: CorrectionSettings) {
    const sourceNode = nodes.find((candidate) => candidate.canvas.id === sourceNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined;
    if (!sourceNode?.previewUrl) {
      setStatus("Image node has no active image to adjust.");
      return;
    }
    setImageCorrection({
      sourceNodeId,
      targetNodeId,
      src: `${apiBase}${sourceNode.previewUrl}?v=${encodeURIComponent(sourceNode.activeStackItem?.id ?? sourceNode.manifest.id)}`,
      title: sourceNode.manifest.title || "Image",
      filename: `${safeDownloadName(sourceNode.manifest.title || "image")} adjusted.png`,
      settings: settings ?? defaultCorrectionSettings
    });
  }

  function openDrawingEditor(sourceNodeId: string, targetNodeId?: string, drawingSourceStackItemId?: string) {
    const sourceNode = nodes.find((candidate) => candidate.canvas.id === sourceNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined;
    const targetNode = targetNodeId
      ? nodes.find((candidate) => candidate.canvas.id === targetNodeId && candidate.manifest.type === "image") as ImageNodeView | undefined
      : undefined;
    const sourceImageChanged = Boolean(targetNode && drawingSourceStackItemId !== sourceNode?.activeStackItem?.id);
    const baseNode = sourceImageChanged ? sourceNode : targetNode ?? sourceNode;
    if (!sourceNode || !baseNode?.previewUrl) {
      setStatus("Image node has no active image to draw on.");
      return;
    }
    setDrawingDraft({
      sourceNodeId,
      targetNodeId,
      title: baseNode.manifest.title || sourceNode.manifest.title || "Image",
      src: `${apiBase}${baseNode.previewUrl}?v=${encodeURIComponent(baseNode.activeStackItem?.id ?? baseNode.manifest.id)}`,
      originalSrc: `${apiBase}${sourceNode.previewUrl}?v=${encodeURIComponent(sourceNode.activeStackItem?.id ?? sourceNode.manifest.id)}`
    });
  }

  async function applyDrawingResult(draft: DrawingDraft, dataUrl: string) {
    const sourceNode = nodes.find((node) => node.canvas.id === draft.sourceNodeId && node.manifest.type === "image") as ImageNodeView | undefined;
    if (!sourceNode || !library?.canvas) return;
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      const dataBase64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
      const filename = `${safeDownloadName(draft.title)} drawing.png`;
      const snapshot = draft.targetNodeId
        ? await apiPost<LibrarySnapshot>(`/api/libraries/current/image-nodes/${encodeURIComponent(draft.targetNodeId)}/stack`, { filename, dataBase64 })
        : await apiPost<LibrarySnapshot>("/api/libraries/current/import-image", {
          filename,
          dataBase64,
          dropX: sourceNode.canvas.x + sourceNode.canvas.width + imageNodeWidth / 2 + 80,
          dropY: sourceNode.canvas.y + imageNodeHeight / 2,
          width: imageNodeWidth,
          height: imageNodeHeight,
          connectFromNodeId: draft.sourceNodeId
        });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      const targetNodeId = draft.targetNodeId ?? snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      if (!targetNodeId || !snapshot.canvas) return;
      const canvas = withDrawingEdge(snapshot.canvas, draft.sourceNodeId, targetNodeId, sourceNode.activeStackItem?.id);
      setLibrary((current) => current ? { ...current, canvas } : current);
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      applyLibrarySnapshot(await apiGet<LibrarySnapshot>("/api/libraries/current"));
      setSelectedNodeId(targetNodeId);
      setSelectedNodeIds([targetNodeId]);
      setDrawingDraft(null);
      setStatus(draft.targetNodeId ? "Drawing added to stack" : "Drawing created");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save drawing.");
    }
  }

  async function applyImageCorrectionResult(draft: ImageCorrectionDraft, dataUrl: string, settings: CorrectionSettings) {
    const sourceNode = nodes.find((node) => node.canvas.id === draft.sourceNodeId && node.manifest.type === "image") as ImageNodeView | undefined;
    if (!sourceNode || !library?.canvas) return;
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      const dataBase64 = dataUrl.replace(/^data:image\/\w+;base64,/, "");
      const snapshot = draft.targetNodeId
        ? await apiPost<LibrarySnapshot>(`/api/libraries/current/image-nodes/${encodeURIComponent(draft.targetNodeId)}/stack`, {
          filename: draft.filename,
          dataBase64
        })
        : await apiPost<LibrarySnapshot>("/api/libraries/current/import-image", {
          filename: draft.filename,
          dataBase64,
          dropX: sourceNode.canvas.x + sourceNode.canvas.width + imageNodeWidth / 2 + 80,
          dropY: sourceNode.canvas.y + imageNodeHeight / 2,
          width: imageNodeWidth,
          height: imageNodeHeight,
          connectFromNodeId: draft.sourceNodeId
        });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      const targetNodeId = draft.targetNodeId ?? snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      if (!targetNodeId || !snapshot.canvas) return;
      const canvas = withImageCorrectionEdge(snapshot.canvas, draft.sourceNodeId, targetNodeId, settings);
      setLibrary((current) => current ? { ...current, canvas } : current);
      await apiPut<CanvasDocument>("/api/libraries/current/canvas", canvas);
      applyLibrarySnapshot(await apiGet<LibrarySnapshot>("/api/libraries/current"));
      setSelectedNodeId(targetNodeId);
      setSelectedNodeIds([targetNodeId]);
      setImageCorrection(null);
      setStatus(draft.targetNodeId ? "Adjustment added to stack" : "Adjustment created");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not apply image adjustment.");
    }
  }

  async function setActiveStackImage(nodeId: string, activeStackIndex: number) {
    const mutationSeq = beginLibraryMutation();
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${mediaNodeRoute(nodeId)}/${encodeURIComponent(nodeId)}/stack/active`, { activeStackIndex });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setSelectedNodeId(nodeId);
      setSelectedNodeIds([nodeId]);
      setStatus("Stack item selected");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not select stack item.");
    }
  }

  async function runMediaGeneration(type: "image" | "video" | "audio", nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string, parameters?: ImageGenerationParameters) {
    setModelSearchNodeId(null);
    setOpenStackNodeId(null);
    setStackItemMenu(null);
    setSelectionMenu(null);
    setNodeCreateMenu(null);
    try {
      setStatus(`Generating ${type}...`);
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: true, message: "Generating..." } }));
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/${type}-nodes/${encodeURIComponent(nodeId)}/generate`, {
        modelId: selection.modelId,
        routingPolicy: explicitModelPermission(selection),
        prompt,
        executionProvider: selection.executionProvider,
        fallbackAllowed: selection.fallbackAllowed,
        availableExecutionProviders,
        inputNodeIds,
        maxImageInputs,
        imageReferenceSyntax,
        parameters
      });
      applyLibrarySnapshot(snapshot);
      setProviderFunds(clearProviderFundsOnSuccess(providerFunds, successfulProviderId(selection, availableExecutionProviders)));
      if (type === "image") void refreshProjects();
      setSelectedNodeId(nodeId);
      setSelectedNodeIds([nodeId]);
      setStatus("Generation added to stack");
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message: "Added to stack" } }));
    } catch (error) {
      setProviderFunds(markProviderFundsError(providerFunds, apiErrorDetails(error)));
      const message = error instanceof Error ? error.message : "Could not run generation.";
      setStatus(message);
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message, error: true } }));
    }
  }

  async function duplicateStackItemNode(nodeId: string, stackItemId: string, point: { x: number; y: number }) {
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    setStackItemMenu(null);
    try {
      pushUndoSnapshot();
      const nodeType = nodes.find((node) => node.canvas.id === nodeId)?.manifest.type;
      const route = nodeType === "text" ? "text-nodes" : mediaNodeRoute(nodeId);
      const snapshot = await apiPost<LibrarySnapshot>(
        `/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(stackItemId)}/duplicate-node`,
        { x: point.x, y: point.y, width: imageNodeWidth, height: imageNodeHeight }
      );
      const createdNodeId = snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setOpenStackNodeId(null);
      setSelectedNodeId(createdNodeId);
      setSelectedNodeIds(createdNodeId ? [createdNodeId] : []);
      setStatus("Stack item pulled into a new node");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create node from stack item.");
    }
  }

  async function deleteStackItem(nodeId: string, stackItemId: string) {
    setStackItemMenu(null);
    try {
      const nodeType = nodes.find((node) => node.canvas.id === nodeId)?.manifest.type;
      const route = nodeType === "text" ? "text-nodes" : mediaNodeRoute(nodeId);
      const snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(stackItemId)}`);
      applyLibrarySnapshot(snapshot);
      markStackItemMissing(nodeId, stackItemId, false);
      setStatus("Stack item deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete stack item.");
    }
  }

  async function duplicateCollectionItemNode(nodeId: string, itemId: string, point: { x: number; y: number }) {
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      const snapshot = await apiPost<LibrarySnapshot>(
        `/api/libraries/current/collection-nodes/${encodeURIComponent(nodeId)}/items/${encodeURIComponent(itemId)}/duplicate-node`,
        { x: point.x, y: point.y, width: imageNodeWidth }
      );
      const createdNodeId = snapshot.nodes.find((node) => !existingNodeIds.has(node.canvas.id))?.canvas.id ?? null;
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setSelectedNodeId(createdNodeId);
      setSelectedNodeIds(createdNodeId ? [createdNodeId] : []);
      setStatus("Collection item pulled into a new node");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create node from collection item.");
    }
  }

  async function toggleStackImageSelection(nodeId: string, stackItemId: string) {
    const node = nodes.find((candidate): candidate is ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView =>
      candidate.canvas.id === nodeId && (candidate.manifest.type === "image" || candidate.manifest.type === "video" || candidate.manifest.type === "audio" || candidate.manifest.type === "text")
    );
    if (!node) return;
    const selectedIds = new Set(node.manifest.selectedStackItemIds ?? []);
    if (selectedIds.has(stackItemId)) selectedIds.delete(stackItemId);
    else selectedIds.add(stackItemId);
    const mutationSeq = beginLibraryMutation();
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${stackNodeRoute(node)}/${encodeURIComponent(nodeId)}/stack/selected`, {
        selectedStackItemIds: [...selectedIds]
      });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      const kind = node.manifest.type.charAt(0).toUpperCase() + node.manifest.type.slice(1);
      setStatus(selectedIds.has(stackItemId) ? `${kind} item marked as selected` : `${kind} item selection removed`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not update stack selection.");
    }
  }

  async function deleteMissingStackItems(nodeId: string) {
    setStackItemMenu(null);
    const node = nodes.find((candidate) => candidate.canvas.id === nodeId);
    const stack = node?.manifest.type === "text" || node?.manifest.type === "library" || node?.manifest.type === "collection" ? [] : node?.manifest.stack ?? [];
    const missingItems = stack.filter((item) => missingStackItems[stackItemMissingKey(nodeId, item.id)] === true);
    if (!node || missingItems.length === 0) {
      setStatus("No missing stack items found");
      return;
    }
    try {
      const route = mediaNodeRoute(nodeId);
      let latestSnapshot: LibrarySnapshot | null = null;
      for (const item of missingItems) {
        latestSnapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(item.id)}`);
      }
      if (latestSnapshot) applyLibrarySnapshot(latestSnapshot);
      setMissingStackItems((current) => {
        const next = { ...current };
        for (const item of missingItems) delete next[stackItemMissingKey(nodeId, item.id)];
        return next;
      });
      setStatus(`Deleted ${missingItems.length} missing stack item${missingItems.length === 1 ? "" : "s"}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete missing stack items.");
    }
  }

  function markStackItemMissing(nodeId: string, stackItemId: string, missing: boolean) {
    const key = stackItemMissingKey(nodeId, stackItemId);
    setMissingStackItems((current) => {
      if (missing) return current[key] ? current : { ...current, [key]: true };
      if (!current[key]) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function deleteLibraryAsset(nodeId: string, assetId: string) {
    setLibraryAssetMenu(null);
    try {
      const snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/library-nodes/${encodeURIComponent(nodeId)}/assets/${encodeURIComponent(assetId)}`);
      applyLibrarySnapshot(snapshot);
      setStatus("Library asset deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete library asset.");
    }
  }

  async function saveStackItem(nodeId: string, stackItemId: string) {
    setStackItemMenu(null);
    await downloadPreview(`${apiBase}/api/libraries/current/${mediaNodeRoute(nodeId)}/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(stackItemId)}`, "stack-item");
  }

  async function copyContent(menu: ContentContextMenu) {
    setContentMenu(null);
    const node = nodes.find((candidate) => candidate.canvas.id === menu.nodeId);
    try {
      if (menu.kind === "text") {
        const text = node?.manifest.type === "text" ? textNodeDisplayText(node as TextNodeView) : "";
        await navigator.clipboard.writeText(text);
        setStatus("Text copied");
        return;
      }
      const src = contentPreviewUrl(node);
      if (!src || menu.kind !== "image") return;
      await copyImageToClipboard(src);
      setStatus("Image copied");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not copy content.");
    }
  }

  async function saveContent(menu: ContentContextMenu) {
    setContentMenu(null);
    const node = nodes.find((candidate) => candidate.canvas.id === menu.nodeId);
    try {
      if (menu.kind === "text") {
        const text = node?.manifest.type === "text" ? textNodeDisplayText(node as TextNodeView) : "";
        downloadBlob(new Blob([text], { type: "text/plain;charset=utf-8" }), `${safeDownloadName(node?.manifest.title ?? "text")}.txt`);
        setStatus("Text saved");
        return;
      }
      await downloadPreview(contentPreviewUrl(node), node?.manifest.title ?? menu.kind);
      setStatus(`${menu.kind === "video" ? "Video" : menu.kind === "audio" ? "Audio" : "Image"} saved`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not save content.");
    }
  }

  async function useTextStackItemAsDraft(nodeId: string, stackItemId: string) {
    setStackItemMenu(null);
    const node = nodes.find((candidate): candidate is TextNodeView => candidate.canvas.id === nodeId && candidate.manifest.type === "text");
    const item = node?.stack.find((candidate) => candidate.id === stackItemId);
    if (!item) {
      setStatus("Could not find text stack item.");
      return;
    }
    try {
      const snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}`, { text: item.text });
      applyLibrarySnapshot(snapshot);
      setSelectedNodeId(nodeId);
      setSelectedNodeIds([nodeId]);
      setStatus("Text copied into input field");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not place text into input field.");
    }
  }

  async function duplicateNode(nodeId: string, targetNodeId = nodeId, action = "duplicated") {
    setSelectionMenu(null);
    const targetNode = nodes.find((node) => node.canvas.id === targetNodeId);
    if (!targetNode) {
      setStatus("Could not find node to paste beside.");
      return;
    }
    try {
      pushUndoSnapshot();
      const existingIds = new Set(nodes.map((node) => node.canvas.id));
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/duplicate`, {
        x: targetNode.canvas.x + 28,
        y: targetNode.canvas.y + 28
      });
      const created = snapshot.nodes.find((node) => !existingIds.has(node.canvas.id));
      applyLibrarySnapshot(snapshot);
      setSelectedNodeId(created?.canvas.id ?? null);
      setSelectedNodeIds(created ? [created.canvas.id] : []);
      setStatus(`Node ${action}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not duplicate node.");
    }
  }

  async function duplicateNodeAsRepresentation(nodeId: string, type: NodeRepresentationType) {
    setSelectionMenu(null);
    const sourceNode = nodes.find((node) => node.canvas.id === nodeId);
    if (!sourceNode) {
      setStatus("Could not find node to represent.");
      return;
    }
    try {
      pushUndoSnapshot();
      const existingIds = new Set(nodes.map((node) => node.canvas.id));
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/duplicate-as`, {
        type,
        x: sourceNode.canvas.x + 28,
        y: sourceNode.canvas.y + 28,
        width: imageNodeWidth,
        height: type === "text" ? 180 : imageNodeHeight
      });
      const created = snapshot.nodes.find((node) => !existingIds.has(node.canvas.id));
      applyLibrarySnapshot(snapshot);
      setSelectedNodeId(created?.canvas.id ?? null);
      setSelectedNodeIds(created ? [created.canvas.id] : []);
      setStatus(`${representationLabel(type)} representation created`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create representation.");
    }
  }

  async function openNodeAsFolder(nodeId: string) {
    setSelectionMenu(null);
    try {
      await apiPost(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/open-folder`, {});
      setStatus("Node folder opened");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not open node folder.");
    }
  }

  function copyNode(nodeId: string) {
    setCopiedNodeId(nodeId);
    setSelectionMenu(null);
    setStatus("Node copied");
  }

  async function deleteSelectedNode(nodeId: string) {
    try {
      pushUndoSnapshot();
      const snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}`);
      applyLibrarySnapshot(snapshot);
      setSelectedNodeId(null);
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      setSelectionMenu(null);
      setStatus("Node deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete node.");
    }
  }

  async function deleteSelectedNodes(nodeIds: string[]) {
    setSelectionMenu(null);
    try {
      pushUndoSnapshot();
      let snapshot: LibrarySnapshot | null = null;
      for (const nodeId of nodeIds) {
        snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}`);
      }
      if (snapshot) applyLibrarySnapshot(snapshot);
      setSelectedNodeId(null);
      setSelectedNodeIds([]);
      setSelectedEdgeId(null);
      setStatus(nodeIds.length > 1 ? "Nodes deleted" : "Node deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete nodes.");
    }
  }

  async function createNodeWithSelectedElements(nodeId: string) {
    setSelectionMenu(null);
    const sourceNode = nodes.find((node): node is ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView =>
      node.canvas.id === nodeId && (node.manifest.type === "image" || node.manifest.type === "video" || node.manifest.type === "audio" || node.manifest.type === "text")
    );
    if (!sourceNode) {
      setStatus("Selected elements are available for stack nodes.");
      return;
    }
    const stack = stackItemsForNode(sourceNode);
    const selectedIds = sourceNode.manifest.selectedStackItemIds?.filter((id) => stack.some((item) => item.id === id)) ?? [];
    if (selectedIds.length === 0) {
      setStatus("Select stack elements first.");
      return;
    }
    const existingNodeIds = new Set(nodes.map((node) => node.canvas.id));
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      let snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/duplicate`, {
        x: sourceNode.canvas.x + 28,
        y: sourceNode.canvas.y + 28
      });
      const createdNode = snapshot.nodes.find((node): node is ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView => !existingNodeIds.has(node.canvas.id) && node.manifest.type === sourceNode.manifest.type);
      if (!createdNode) throw new Error(`Could not create ${sourceNode.manifest.type} node.`);
      const createdStack = stackItemsForNode(createdNode);
      const selectedIdSet = new Set(selectedIds);
      const route = stackNodeRoute(createdNode);
      for (const item of createdStack.filter((item) => !selectedIdSet.has(item.id))) {
        snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(createdNode.canvas.id)}/stack/${encodeURIComponent(item.id)}`);
      }
      snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(createdNode.canvas.id)}/stack/selected`, { selectedStackItemIds: [] });
      if (createdNode.manifest.type !== "text") {
        snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(createdNode.canvas.id)}/prompt`, { prompt: "" });
      }
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setSelectedNodeId(createdNode.canvas.id);
      setSelectedNodeIds([createdNode.canvas.id]);
      setSelectedEdgeId(null);
      setStatus(`${sourceNode.manifest.type.charAt(0).toUpperCase() + sourceNode.manifest.type.slice(1)} node created with ${selectedIds.length} selected item${selectedIds.length === 1 ? "" : "s"}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not create node with selected elements.");
    }
  }

  async function keepOnlySelectedNodes(nodeId: string) {
    setSelectionMenu(null);
    const sourceNode = nodes.find((node): node is ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView =>
      node.canvas.id === nodeId && (node.manifest.type === "image" || node.manifest.type === "video" || node.manifest.type === "audio" || node.manifest.type === "text")
    );
    if (!sourceNode) {
      setStatus("Selected elements are available for stack nodes.");
      return;
    }
    const stack = stackItemsForNode(sourceNode);
    const selectedIds = sourceNode.manifest.selectedStackItemIds?.filter((id) => stack.some((item) => item.id === id)) ?? [];
    if (selectedIds.length === 0) {
      setStatus("Select stack elements first.");
      return;
    }
    const selectedIdSet = new Set(selectedIds);
    const itemIdsToDelete = stack.map((item) => item.id).filter((itemId) => !selectedIdSet.has(itemId));
    const route = stackNodeRoute(sourceNode);
    const mutationSeq = beginLibraryMutation();
    try {
      pushUndoSnapshot();
      let snapshot: LibrarySnapshot | null = null;
      for (const itemId of itemIdsToDelete) {
        snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(itemId)}`);
      }
      snapshot = await apiPut<LibrarySnapshot>(`/api/libraries/current/${route}/${encodeURIComponent(nodeId)}/stack/selected`, { selectedStackItemIds: [] });
      if (!applyLibrarySnapshot(snapshot, mutationSeq)) return;
      setStatus(`Kept ${selectedIds.length} selected item${selectedIds.length === 1 ? "" : "s"}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not keep only selected nodes.");
    }
  }

  function collectionMenuItem(menu: CollectionItemMenu) {
    const node = nodes.find((candidate) => candidate.canvas.id === menu.nodeId);
    return node?.manifest.type === "collection" ? (node as CollectionNodeView).items.find((item) => item.id === menu.itemId) : undefined;
  }

  async function copyCollectionItem(menu: CollectionItemMenu) {
    const item = collectionMenuItem(menu);
    setCollectionItemMenu(null);
    if (!item) return;
    try {
      if (item.type === "text") await navigator.clipboard.writeText(item.text ?? "");
      else if (item.type === "image" && item.previewUrl) await copyImageToClipboard(`${apiBase}${item.previewUrl}`);
      else if (item.previewUrl) await navigator.clipboard.writeText(`${apiBase}${item.previewUrl}`);
      setStatus("Collection item copied");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not copy collection item.");
    }
  }

  async function deleteCollectionItem(menu: CollectionItemMenu) {
    setCollectionItemMenu(null);
    try {
      const snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/collection-nodes/${encodeURIComponent(menu.nodeId)}/items/${encodeURIComponent(menu.itemId)}`);
      applyLibrarySnapshot(snapshot);
      setStatus("Collection item deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete collection item.");
    }
  }

  async function runTextDialogueTurn(nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string) {
    setModelSearchNodeId(null);
    setOpenStackNodeId(null);
    setStackItemMenu(null);
    setSelectionMenu(null);
    setNodeCreateMenu(null);
    try {
      setStatus("Sending dialogue turn...");
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: true, message: "Thinking..." } }));
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}/conversation/turn`, {
        modelId: selection.modelId,
        routingPolicy: explicitModelPermission(selection),
        prompt,
        executionProvider: selection.executionProvider,
        fallbackAllowed: selection.fallbackAllowed,
        availableExecutionProviders,
        inputNodeIds,
        maxImageInputs,
        imageReferenceSyntax,
        attachments: inputNodeIds?.map((inputNodeId) => ({ nodeId: inputNodeId }))
      });
      applyLibrarySnapshot(snapshot);
      setProviderFunds(clearProviderFundsOnSuccess(providerFunds, successfulProviderId(selection, availableExecutionProviders)));
      setStatus("Dialogue updated");
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message: "Answered" } }));
      return true;
    } catch (error) {
      setProviderFunds(markProviderFundsError(providerFunds, apiErrorDetails(error)));
      const message = error instanceof Error ? error.message : "Could not send dialogue turn.";
      setStatus(message);
      setGenerationFeedback((current) => ({ ...current, [nodeId]: { busy: false, message, error: true } }));
      return false;
    }
  }

  async function addTextDialogueMessage(nodeId: string, content: string, inputNodeIds?: string[]) {
    try {
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/text-nodes/${encodeURIComponent(nodeId)}/conversation/message`, {
        role: "user",
        content,
        attachments: inputNodeIds?.map((inputNodeId) => ({ nodeId: inputNodeId }))
      });
      applyLibrarySnapshot(snapshot);
      setStatus("Dialogue note added");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not add dialogue note.");
    }
  }

  async function trashOrphanNodeFolders() {
    if (orphanCleanupBusy) return;
    setOrphanCleanupBusy(true);
    setOrphanCleanupMessage("Scanning node folders...");
    setStatus("Scanning orphan node folders...");
    try {
      const result = await apiPost<{ snapshot: LibrarySnapshot; movedCount: number; movedNodePaths: string[]; failedCount?: number; failedNodePaths?: Array<{ nodePath: string; error: string }> }>("/api/libraries/current/nodes/trash-orphans", {});
      applyLibrarySnapshot(result.snapshot);
      const failedCount = result.failedCount ?? 0;
      const firstFailure = result.failedNodePaths?.[0];
      const message = failedCount > 0
        ? `Moved ${result.movedCount}; ${failedCount} folder(s) blocked${firstFailure ? `: ${firstFailure.nodePath}` : ""}`
        : result.movedCount === 0 ? "No orphan node folders found" : `Moved ${result.movedCount} orphan node folder(s) to .trash`;
      setOrphanCleanupMessage(message);
      setStatus(message);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not clean orphan node folders.";
      setOrphanCleanupMessage(message);
      setStatus(message);
    } finally {
      setOrphanCleanupBusy(false);
    }
  }

  async function deleteSelectedEdge(edgeId: string) {
    try {
      pushUndoSnapshot();
      const snapshot = await apiDelete<LibrarySnapshot>(`/api/libraries/current/edges/${encodeURIComponent(edgeId)}`);
      applyLibrarySnapshot(snapshot);
      setSelectedEdgeId(null);
      setStatus("Connection deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete connection.");
    }
  }

  function screenToWorld(clientX: number, clientY: number) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (clientX - bounds.left + canvas.scrollLeft - viewport.x) / viewportScale,
      y: (clientY - bounds.top + canvas.scrollTop - viewport.y) / viewportScale
    };
  }

  function isPointInsideCanvas(clientX: number, clientY: number): boolean {
    const canvas = canvasRef.current;
    if (!canvas) return false;
    const bounds = canvas.getBoundingClientRect();
    return clientX >= bounds.left && clientX <= bounds.right && clientY >= bounds.top && clientY <= bounds.bottom;
  }

  function viewportCenterWorldPoint() {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const bounds = canvas.getBoundingClientRect();
    return screenToWorld(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
  }

  function centerViewportOnWorldPoint(point: { x: number; y: number }) {
    if (!canvasSize.width || !canvasSize.height) return;
    setViewport({
      x: Math.round(canvasSize.width / 2 - point.x * viewportScale),
      y: Math.round(canvasSize.height / 2 - point.y * viewportScale),
      scale: viewportScale
    });
  }

  const availableNodeToolbarActions = useMemo<NodeToolbarAction[]>(() => [
    ...builtInNodeToolbarActions,
    ...canvasNodeActions.map((action) => {
      const settings = canvasActionSettings[action.id];
      const title = settings?.title?.trim() || action.title;
      const icon = settings?.icon ?? action.icon;
      return {
        id: canvasActionToolbarId(action.id),
        label: title,
        type: action.inputType,
        canvasAction: { ...action, title, icon }
      };
    })
  ], [canvasNodeActions, canvasActionSettings]);
  const effectiveNodeToolbarConfig = normalizeNodeToolbarConfig(nodeToolbarConfig, availableNodeToolbarActions);

  function addNodeToolbarAction(type: EditableNodeType, actionId: NodeToolbarActionId) {
    setNodeToolbarConfig({
      ...effectiveNodeToolbarConfig,
      [type]: [...effectiveNodeToolbarConfig[type].filter((id) => id !== actionId), actionId]
    });
  }

  function removeNodeToolbarAction(type: EditableNodeType, actionId: NodeToolbarActionId) {
    setNodeToolbarConfig({
      ...effectiveNodeToolbarConfig,
      [type]: effectiveNodeToolbarConfig[type].filter((id) => id !== actionId)
    });
  }

  function removeNodeToolbarActionEverywhere(actionId: NodeToolbarActionId) {
    setNodeToolbarConfig(Object.fromEntries(nodeRepresentationOptions.map((option) => {
      const type = option.type as EditableNodeType;
      return [type, effectiveNodeToolbarConfig[type].filter((id) => id !== actionId)];
    })) as NodeToolbarConfig);
  }

  function openNodeActionContextMenu(event: React.MouseEvent<HTMLElement>, actionId: NodeToolbarActionId, type?: EditableNodeType) {
    event.preventDefault();
    event.stopPropagation();
    setNodeActionContextMenu({ x: event.clientX, y: event.clientY, actionId, type });
  }

  async function deleteNodeToolbarAction(actionId: NodeToolbarActionId, type?: EditableNodeType) {
    setNodeActionContextMenu(null);
    if (type) {
      removeNodeToolbarAction(type, actionId);
      return;
    }
    removeNodeToolbarActionEverywhere(actionId);
    const canvasActionId = canvasActionIdFromToolbarId(actionId);
    if (!canvasActionId) return;
    try {
      await apiDelete(`/api/canvas-actions/${encodeURIComponent(canvasActionId)}`);
      const { [canvasActionId]: _removed, ...rest } = canvasActionSettings;
      setCanvasActionSettings(rest);
      await refreshCanvasNodeActions();
      setStatus("Canvas action deleted");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not delete canvas action package.");
    }
  }

  async function exportCanvasActionPackage(actionId: NodeToolbarActionId) {
    setNodeActionContextMenu(null);
    const canvasActionId = canvasActionIdFromToolbarId(actionId);
    const action = availableNodeToolbarActions.find((candidate) => candidate.id === actionId)?.canvasAction;
    if (!canvasActionId || !action) return;
    const settings = canvasActionSettings[canvasActionId];
    const icon = settings?.icon ?? action.icon;
    try {
      const result = await apiPost<NodePackageExportResponse>(`/api/node-packages/${encodeURIComponent(canvasActionId)}/export`, {
        canvasAction: {
          title: settings?.title?.trim() || action.title,
          ...(icon ? { icon } : {})
        }
      });
      if (!result.ok) throw new Error(result.error ?? "Export failed.");
      const bytes = result.dataBase64 ? Uint8Array.from(atob(result.dataBase64), (char) => char.charCodeAt(0)) : String(result.text ?? "");
      downloadBlob(new Blob([bytes], { type: result.contentType ?? "application/octet-stream" }), result.filename ?? `${canvasActionId}.snarknode`);
      setStatus("Canvas action exported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not export canvas action.");
    }
  }

  async function importNodePackageFile(file: File) {
    try {
      const isArchive = /\.snarknode$/i.test(file.name);
      const payload = {
        filename: file.name,
        fileName: file.name,
        text: isArchive ? "" : await file.text(),
        dataBase64: isArchive ? await fileToBase64(file) : undefined,
        source: file.name
      };
      const result = await apiPost<{ ok: boolean; manifest?: { id?: string; title?: string }; error?: string; issues?: unknown }>("/api/node-packages/install", payload);
      if (!result.ok) throw new Error(result.error ?? "Could not install node package.");
      await refreshCanvasNodeActions();
      setStatus(`Installed ${result.manifest?.title ?? result.manifest?.id ?? file.name}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not install dropped node package.");
    }
  }

  async function exportCanvasSettingsArchive() {
    try {
      const zip = new JSZip();
      const packages: CanvasSettingsPackageEntry[] = [];
      for (const action of canvasNodeActions) {
        const settings = canvasActionSettings[action.id];
        const icon = settings?.icon ?? action.icon;
        const result = await apiPost<NodePackageExportResponse>(`/api/node-packages/${encodeURIComponent(action.id)}/export`, {
          canvasAction: {
            title: settings?.title?.trim() || action.title,
            ...(icon ? { icon } : {})
          }
        });
        if (!result.ok) throw new Error(result.error ?? `Could not export ${action.id}.`);
        const filename = result.filename ?? `${action.id}.snarknode`;
        const path = `buttons/${safeArchivePathSegment(filename)}`;
        const content = result.dataBase64 ? Uint8Array.from(atob(result.dataBase64), (char) => char.charCodeAt(0)) : String(result.text ?? "");
        zip.file(path, content);
        packages.push({
          path,
          filename,
          contentType: result.contentType
        });
      }
      const exportedAt = new Date().toISOString();
      const manifest: CanvasSettingsManifestFile = {
        format: "snarkroute.settings",
        version: "0.1",
        exportedAt,
        product: "snarkroute",
        sections: ["livingCanvas"]
      };
      const livingCanvasSettings: LivingCanvasSettingsFile = {
        nodeToolbarConfig: effectiveNodeToolbarConfig,
        canvasActionSettings,
        buttonPackages: packages
      };
      zip.file("settings/manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);
      zip.file("settings/living-canvas.json", `${JSON.stringify(livingCanvasSettings, null, 2)}\n`);
      zip.file("README.txt", [
        "SnarkRoute settings archive.",
        "Drop this archive onto Living Canvas or import it from the right settings panel.",
        "buttons/ contains portable Living Canvas action node packages."
      ].join("\n"));
      const blob = await zip.generateAsync({ type: "blob", compression: "DEFLATE", compressionOptions: { level: 9 } });
      downloadBlob(blob, "snarkroute-settings.snarksettings.zip");
      setStatus("Settings exported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not export settings.");
    }
  }

  async function importCanvasSettingsFile(file: File) {
    try {
      if (/\.snarkbuttons\.json$/i.test(file.name)) {
        await importLegacyCanvasButtonSetupFile(file);
        return;
      }
      const zip = await JSZip.loadAsync(await file.arrayBuffer());
      const manifestEntry = zip.file("settings/manifest.json");
      const livingCanvasEntry = zip.file("settings/living-canvas.json");
      if (!manifestEntry || !livingCanvasEntry) throw new Error("Unsupported settings archive.");
      const manifest = JSON.parse(await manifestEntry.async("text")) as Partial<CanvasSettingsManifestFile>;
      const settings = JSON.parse(await livingCanvasEntry.async("text")) as Partial<LivingCanvasSettingsFile>;
      if (manifest.format !== "snarkroute.settings" || !Array.isArray(settings.buttonPackages)) throw new Error("Unsupported settings archive.");
      for (const entry of settings.buttonPackages) {
        const packageEntry = zip.file(entry.path);
        if (!packageEntry) throw new Error(`Settings archive is missing ${entry.path}.`);
        const isArchive = /\.snarknode$/i.test(entry.filename);
        const data = await packageEntry.async(isArchive ? "uint8array" : "text");
        await apiPost("/api/node-packages/install", {
          filename: entry.filename,
          fileName: entry.filename,
          text: isArchive ? "" : data,
          dataBase64: isArchive ? uint8ArrayToBase64(data as Uint8Array) : undefined,
          source: entry.filename
        });
      }
      if (settings.nodeToolbarConfig) setNodeToolbarConfig(settings.nodeToolbarConfig);
      if (settings.canvasActionSettings) setCanvasActionSettings(settings.canvasActionSettings);
      await refreshCanvasNodeActions();
      setStatus("Settings imported");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not import settings.");
    }
  }

  async function importLegacyCanvasButtonSetupFile(file: File) {
    const setup = JSON.parse(await file.text()) as Partial<LegacyCanvasButtonSetupFile>;
    if (setup.format !== "snarkroute.livingCanvasButtonSetup" || !Array.isArray(setup.packages)) throw new Error("Unsupported button setup file.");
    for (const entry of setup.packages) {
      await apiPost("/api/node-packages/install", {
        filename: entry.filename,
        fileName: entry.filename,
        text: entry.text ?? "",
        dataBase64: entry.dataBase64,
        source: entry.filename
      });
    }
    if (setup.nodeToolbarConfig) setNodeToolbarConfig(setup.nodeToolbarConfig);
    if (setup.canvasActionSettings) setCanvasActionSettings(setup.canvasActionSettings);
    await refreshCanvasNodeActions();
    setStatus("Legacy button setup imported");
  }

  async function openBoojumRouteLab() {
    try {
      const result = await apiPost<{ ok: boolean; url?: string; started?: boolean }>("/api/system/open-boojum", { studioPort: new URL(boojumRouteLabUrl).port || "5173" });
      const opened = window.open(result.url ?? boojumRouteLabUrl, "boojumroute-lab");
      opened?.focus();
      setStatus(result.started ? "Starting BoojumRoute Lab..." : "Opening BoojumRoute Lab");
    } catch (error) {
      const opened = window.open(boojumRouteLabUrl, "boojumroute-lab");
      opened?.focus();
      setStatus(error instanceof Error ? error.message : "Opening BoojumRoute Lab");
    }
  }

  async function openH3Studio() {
    try {
      const result = await apiPost<{ ok: boolean; url?: string; started?: boolean }>("/api/system/open-boojum", { studioPort: new URL(boojumRouteLabUrl).port || "5173" });
      const h3Url = new URL("/h3", result.url ?? boojumRouteLabUrl).toString();
      const opened = window.open(h3Url, "h3-studio");
      opened?.focus();
      setStatus(result.started ? "Starting H3 Studio..." : "Opening H3 Studio");
    } catch (error) {
      const opened = window.open(new URL("/h3", boojumRouteLabUrl).toString(), "h3-studio");
      opened?.focus();
      setStatus(error instanceof Error ? error.message : "Opening H3 Studio");
    }
  }

  async function openBrandeshmyg() {
    try {
      const result = await apiPost<{ ok: boolean; url?: string; started?: boolean }>("/api/system/open-brandeshmyg", { brandeshmygPort: new URL(brandeshmygBase).port || "5175" });
      const opened = window.open(result.url ?? brandeshmygBase, "brandeshmyg-tools");
      opened?.focus();
      setStatus(result.started ? "Starting Brandeshmyg..." : "Opening Brandeshmyg");
    } catch (error) {
      const opened = window.open(brandeshmygBase, "brandeshmyg-tools");
      opened?.focus();
      setStatus(error instanceof Error ? error.message : "Opening Brandeshmyg");
    }
  }

  async function openLauncher() {
    try {
      const result = await apiPost<{ url?: string }>("/api/system/apps/launcher/open", {});
      window.open(result.url ?? "http://127.0.0.1:5172", "snarkroute-launcher")?.focus();
    } catch {
      window.open("http://127.0.0.1:5172", "snarkroute-launcher")?.focus();
    }
  }

  function openCanvasActionSettings(actionId: NodeToolbarActionId) {
    const canvasActionId = canvasActionIdFromToolbarId(actionId);
    const action = availableNodeToolbarActions.find((candidate) => candidate.id === actionId)?.canvasAction;
    if (!canvasActionId || !action) return;
    const current = canvasActionSettings[canvasActionId];
    const icon = current?.icon ?? action.icon;
    setNodeActionContextMenu(null);
    setCanvasActionSettingsDraft({
      actionId: canvasActionId,
      title: current?.title ?? action.title,
      iconName: icon?.kind === "preset" ? icon.name : "wrench",
      customIconDataUrl: icon?.kind === "custom" ? icon.dataUrl : undefined
    });
  }

  function saveCanvasActionSettingsDraft() {
    if (!canvasActionSettingsDraft) return;
    const icon = canvasActionSettingsDraft.customIconDataUrl
      ? { kind: "custom" as const, dataUrl: canvasActionSettingsDraft.customIconDataUrl }
      : { kind: "preset" as const, name: canvasActionSettingsDraft.iconName };
    setCanvasActionSettings({
      ...canvasActionSettings,
      [canvasActionSettingsDraft.actionId]: {
        title: canvasActionSettingsDraft.title.trim() || undefined,
        icon
      }
    });
    setCanvasActionSettingsDraft(null);
  }

  function selectCanvasActionSettingsPresetIcon(iconName: string) {
    setCanvasActionSettingsDraft((draft) => draft ? { ...draft, iconName, customIconDataUrl: undefined } : draft);
  }

  function selectCanvasActionSettingsCustomIcon(file: File | null) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setCanvasActionSettingsDraft((draft) => draft ? { ...draft, error: "Choose an image file." } : draft);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === "string" ? reader.result : "";
      if (!dataUrl) {
        setCanvasActionSettingsDraft((draft) => draft ? { ...draft, error: "Could not read image." } : draft);
        return;
      }
      setCanvasActionSettingsDraft((draft) => draft ? { ...draft, customIconDataUrl: dataUrl, error: undefined } : draft);
    };
    reader.onerror = () => setCanvasActionSettingsDraft((draft) => draft ? { ...draft, error: "Could not read image." } : draft);
    reader.readAsDataURL(file);
  }

  function requestRunNodeCanvasAction(nodeId: string, actionId: string, point: { x: number; y: number }) {
    const action = canvasNodeActions.find((candidate) => candidate.id === actionId);
    const dialogParamIds = canvasActionNeedsDialog(action) ? action!.dialog!.params : [];
    if (action && Object.keys(action.poseBindings ?? {}).length > 0) {
      void prepareNodeCanvasAction(nodeId, action, point);
      return;
    }
    if (action && canvasActionNeedsDialog(action)) {
      const saved = canvasActionParamValues[actionId] ?? {};
      const defaults = Object.fromEntries((action.params ?? []).filter((param) => dialogParamIds.includes(param.id)).map((param) => [param.id, saved[param.id] ?? param.default ?? defaultCanvasActionParamValue(param.type)]));
      setCanvasActionRunDialog({ nodeId, action, point, params: defaults });
      return;
    }
    void runNodeCanvasAction(nodeId, actionId, point);
  }

  async function prepareNodeCanvasAction(nodeId: string, action: CanvasNodeAction, point: { x: number; y: number }, targetNodeId?: string, preservedParams?: Record<string, unknown>) {
    const key = `${nodeId}:${action.id}`;
    try {
      setCanvasActionRunning((current) => ({ ...current, [key]: action.id }));
      setStatus("Preparing interactive canvas action...");
      const prepared = await apiPost<{ continuationId: string; previews: Array<{ kind: "panorama360" | "splat"; src: string }> }>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/canvas-actions/${encodeURIComponent(action.id)}/run`, { phase: "prepare", reuse: Boolean(targetNodeId), ...point });
      const paramIds = action.dialog?.params ?? [];
      const saved = canvasActionParamValues[action.id] ?? {};
      const params = preservedParams ?? Object.fromEntries((action.params ?? []).filter((param) => paramIds.includes(param.id)).map((param) => [param.id, saved[param.id] ?? param.default ?? defaultCanvasActionParamValue(param.type)]));
      setCanvasActionRunDialog({ nodeId, action, point, params, pose: canvasActionPoseFromParams(action, params), targetNodeId, continuationId: prepared.continuationId, preparedPreviews: prepared.previews });
      setStatus("Choose a view, then run the action");
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not prepare canvas action.";
      setStatus(message);
      setCanvasActionRunDialog((current) => current?.nodeId === nodeId && current.action.id === action.id ? { ...current, error: message } : current);
    } finally {
      setCanvasActionRunning((current) => { const { [key]: _done, ...rest } = current; return rest; });
    }
  }

  async function runNodeCanvasAction(nodeId: string, actionId: string, point: { x: number; y: number }, params?: Record<string, unknown>, completion?: { continuationId: string; targetNodeId?: string }): Promise<LibrarySnapshot | null> {
    const key = `${nodeId}:${actionId}`;
    try {
      setCanvasActionRunning((current) => ({ ...current, [key]: actionId }));
      setStatus("Running canvas action...");
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(nodeId)}/canvas-actions/${encodeURIComponent(actionId)}/run`, { ...point, ...(params ? { params } : {}), ...(completion ? { phase: "complete", continuationId: completion.continuationId, targetNodeId: completion.targetNodeId } : {}) });
      applyLibrarySnapshot(snapshot);
      setStatus("Canvas action completed");
      return snapshot;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not run canvas action.";
      setStatus(message);
      setCanvasActionRunDialog((current) => current?.nodeId === nodeId && current.action.id === actionId ? { ...current, error: message, continuationExpired: Boolean(completion && error instanceof ApiResponseError && error.status === 410) } : current);
      return null;
    } finally {
      setCanvasActionRunning((current) => {
        const { [key]: _done, ...rest } = current;
        return rest;
      });
    }
  }

  async function rerunCanvasActionEdge(edge: CanvasEdge) {
    if (edge.kind !== "canvasAction" || !edge.actionId) return;
    const action = canvasNodeActions.find((candidate) => candidate.id === edge.actionId);
    if (action && Object.keys(action.poseBindings ?? {}).length > 0) {
      const target = nodes.find((node) => node.canvas.id === edge.toNodeId)?.canvas;
      await prepareNodeCanvasAction(edge.fromNodeId, action, target ? { x: target.x + target.width / 2, y: target.y + target.height / 2 } : { x: 0, y: 0 }, edge.toNodeId);
      return;
    }
    const key = `edge:${edge.id}:${edge.actionId}`;
    try {
      setCanvasActionRunning((current) => ({ ...current, [key]: edge.actionId! }));
      setStatus("Refreshing action connection...");
      const snapshot = await apiPost<LibrarySnapshot>(`/api/libraries/current/nodes/${encodeURIComponent(edge.fromNodeId)}/canvas-actions/${encodeURIComponent(edge.actionId)}/run`, {
        targetNodeId: edge.toNodeId
      });
      applyLibrarySnapshot(snapshot);
      setStatus("Action result added to stack");
    } catch (error) {
      setStatus(error instanceof Error ? error.message : "Could not refresh action connection.");
    } finally {
      setCanvasActionRunning((current) => {
        const { [key]: _done, ...rest } = current;
        return rest;
      });
    }
  }

  const selectedEdge = edges.find((edge) => edge.id === selectedEdgeId);
  const selectedEdgeNotePosition = selectedEdge ? edgeMidpoint(selectedEdge, new Map(nodes.map((node) => [node.canvas.id, node.canvas]))) : null;
  const collectionNodes = nodes.filter((node): node is CollectionNodeView => node.manifest.type === "collection" && dockedCollectionIds.includes(node.canvas.id));
  const pinnedNodeIds = library?.canvas?.pinnedNodeIds ?? [];
  const pinnedNodes = pinnedNodeIds
    .map((id) => nodeById.get(id))
    .filter((node): node is NodeView => Boolean(node) && node!.manifest.type !== "collection");
  const hiddenCanvasNodeIdSet = hiddenFolderNodeIdSet;
  const pinnedNodeIdSet = new Set(pinnedNodeIds);
  const dockedCollectionIdSet = new Set(dockedCollectionIds);
  const visibleCanvasEdges = edges.filter((edge) => folderAwareEdgeVisible(
    edge,
    hiddenCanvasNodeIdSet,
    pinnedNodeIdSet,
    dockedCollectionIdSet
  ));
  const collectionDockPoint = (nodeId: string) => {
    const index = Math.max(0, collectionNodes.findIndex((node) => node.canvas.id === nodeId));
    const slotWidths = collectionNodes.map((node) => Math.max(180, node.canvas.width / 2));
    const slotStart = slotWidths.slice(0, index).reduce((sum, width) => sum + width, 0) + index * 8;
    const screenPoint = { x: 64 + slotStart + (slotWidths[index] ?? 180) / 2, y: collectionDockOpen ? 154 : 21 };
    return { x: (screenPoint.x - viewport.x) / viewportScale, y: (screenPoint.y - viewport.y) / viewportScale };
  };
  const pinnedDockPoint = (nodeId: string) => {
    const handle = [...(canvasRef.current?.querySelectorAll<HTMLElement>("[data-pinned-output='true']") ?? [])]
      .find((element) => element.dataset.nodeOutputId === nodeId);
    if (handle) {
      const bounds = handle.getBoundingClientRect();
      return screenToWorld(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2);
    }
    const index = Math.max(0, pinnedNodes.findIndex((node) => node.canvas.id === nodeId));
    const collectionWidth = collectionNodes.reduce((sum, node) => sum + Math.max(180, node.canvas.width / 2) + 8, 0);
    const slotStart = collectionWidth + index * (180 + 8);
    const screenPoint = { x: 64 + slotStart + 90, y: collectionDockOpen ? 154 : 21 };
    return { x: (screenPoint.x - viewport.x) / viewportScale, y: (screenPoint.y - viewport.y) / viewportScale };
  };

  return (
    <main className={`livingCanvasShell${libraryOpen ? "" : " libraryCollapsed"}${inspectorOpen ? " inspectorOpen" : ""}`}>
      {libraryOpen && (
        <aside className="libraryRail" data-canvas-wheel-scroll onWheelCapture={(event) => event.stopPropagation()}>
          <div className="brand panelBrand">
            <img src="/snarkroute-icon.png" alt="" />
            <div>
              <h1>SnarkRoute</h1>
              <span>Living Canvas</span>
            </div>
          </div>
          <a className="addLibraryButton" href="/tech-radar"><Radio size={15} /> Технорадар</a>
          <div className="panelTitle">
            <Folder size={17} />
            <h2>Projects</h2>
            <button className="panelCollapseButton" type="button" onClick={() => setLibraryOpen(false)} title="Collapse library">
              <PanelRight size={16} />
            </button>
          </div>
          <button className="addLibraryButton" type="button" onClick={() => void addProject()}>
            <FolderPlus size={15} />
            Add Project
          </button>
          {projects.length ? (
          <div className="projectList">
            {projects.map((project) => (
              <button
                key={`${project.id}-${project.path}`}
                className={`projectItem${project.current ? " isCurrent" : ""}`}
                type="button"
                onClick={() => void openProject(project)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setProjectMenu({ x: event.clientX, y: event.clientY, project });
                }}
                title={project.title}
              >
                <span className="projectThumb">
                  {project.coverUrl ? <img src={`${apiBase}${project.coverUrl}`} alt="" /> : <Folder size={42} />}
                </span>
                <span>{project.title}</span>
              </button>
            ))}
          </div>
          ) : null}
        </aside>
      )}
      {!libraryOpen && (
        <>
          <img className="collapsedBrandIcon" src="/snarkroute-icon.png" alt="SnarkRoute" />
          <button className="libraryReopenButton" type="button" onClick={() => setLibraryOpen(true)} title="Open library">
            <PanelRight size={16} />
          </button>
        </>
      )}

      <section
        ref={canvasRef}
        className={`canvas canvasBackground-${background}${isDragging ? " isDragging" : ""}${dragState?.kind === "canvas" ? " isPanning" : ""}${dragState?.kind === "node" && nodeById.get(dragState.nodeId)?.manifest.type === "collection" ? " isDraggingCollection" : ""}`}
        style={canvasStyle(background, viewport)}
        onPointerDown={handleCanvasPointerDown}
        onContextMenu={handleCanvasContextMenu}
        onWheelCapture={handleCanvasWheel}
        onWheel={handleCanvasWheel}
        onDragOver={(event) => {
          event.preventDefault();
          setIsDragging(true);
        }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={(event) => void handleDrop(event)}
      >
        <div className="canvasWorld" style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewportScale})` }}>
          {canvasFolders.map((folder) => (
            <CanvasFolderFrame
              key={folder.id}
              folder={folder}
              onPointerDown={handleFolderPointerDown}
              onRename={(title) => updateCanvasFolder(folder.id, { title })}
              onToggleCollapsed={() => toggleCanvasFolder(folder)}
              onRemove={() => removeCanvasFolder(folder.id)}
            />
          ))}
          <CanvasEdges
            nodes={nodes}
            edges={visibleCanvasEdges}
            collectionInputPoint={(nodeId) => dockedCollectionIds.includes(nodeId) ? collectionDockPoint(nodeId) : null}
            pinnedOutputPoint={(nodeId) => (library?.canvas?.pinnedNodeIds ?? []).includes(nodeId) ? pinnedDockPoint(nodeId) : null}
            isDockedCollection={(nodeId) => dockedCollectionIds.includes(nodeId)}
            preview={connectionPreview}
            selectedEdgeId={selectedEdgeId}
            actions={availableNodeToolbarActions}
            runningEdgeActionKey={Object.keys(canvasActionRunning).find((key) => key.startsWith("edge:")) ?? null}
            runningVideoFrameEdgeId={videoFrameCaptureBusyKey?.startsWith("edge_") ? videoFrameCaptureBusyKey : null}
            onSyncRepresentation={(edgeId) => void syncRepresentationEdge(edgeId)}
            onCaptureVideoFrame={(edge) => void captureVideoFrame(edge.fromNodeId, edge.toNodeId, edge.id)}
            onOpenCrop={(nodeId, cropNodeId) => void openCropEditor(nodeId, cropNodeId)}
            onOpenCorrection={(edge) => openImageCorrection(edge.fromNodeId, edge.toNodeId, edge.correction)}
            onOpenDrawing={(edge) => openDrawingEditor(edge.fromNodeId, edge.toNodeId, edge.drawingSourceStackItemId)}
            onRunCanvasActionEdge={(edge) => void rerunCanvasActionEdge(edge)}
            onSelectEdge={(edgeId) => {
              setSelectedEdgeId(edgeId);
              setSelectedNodeId(null);
              setSelectedNodeIds([]);
            }}
          />
          {nodes.filter((node) =>
            !hiddenCanvasNodeIdSet.has(node.canvas.id)
            && (node.manifest.type !== "collection" || !dockedCollectionIds.includes(node.canvas.id))
          ).map((node) => {
            if (node.manifest.type === "collection") {
              return (
                <CollectionCardNode
                  key={node.manifest.id}
                  node={node as CollectionNodeView}
                  active={selectedNodeIds.length === 1 && selectedNodeId === node.canvas.id}
                  selected={selectedNodeIds.includes(node.canvas.id)}
                  collapsed={collapsedNodeIdSet.has(node.canvas.id)}
                  onPointerDown={handleNodePointerDown}
                  onClick={handleNodeClick}
                  onContextMenu={handleNodeContextMenu}
                  onInputPointerDown={handleInputPointerDown}
                  onToggleCollapsed={toggleNodeCollapsed}
                  onRenameNode={(nodeId, title) => void renameNode(nodeId, title)}
                  onItemContextMenu={(event, itemId) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setCollectionItemMenu({ x: event.clientX, y: event.clientY, nodeId: node.canvas.id, itemId });
                  }}
                  onItemPointerDown={(event, itemId) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    event.stopPropagation();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    interactionMovedRef.current = false;
                    const point = screenToWorld(event.clientX, event.clientY);
                    setDragState({
                      kind: "collectionItem",
                      pointerId: event.pointerId,
                      nodeId: node.canvas.id,
                      itemId,
                      startClientX: event.clientX,
                      startClientY: event.clientY,
                      currentX: point.x,
                      currentY: point.y
                    });
                  }}
                />
              );
            }
            if (node.manifest.type === "library") {
              return (
                <LibraryCardNode
                  key={node.manifest.id}
                  node={node as LibraryNodeView}
                  active={selectedNodeIds.length === 1 && selectedNodeId === node.canvas.id}
                  selected={selectedNodeIds.includes(node.canvas.id)}
                  onPointerDown={handleNodePointerDown}
                  onClick={handleNodeClick}
                  onContextMenu={handleNodeContextMenu}
                  onViewModeChange={(viewMode) => void setLibraryViewMode(node.manifest.id, viewMode)}
                  onAssetContextMenu={(event, nodeId, assetId) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setLibraryAssetMenu({ x: event.clientX, y: event.clientY, nodeId, assetId });
                  }}
                />
              );
            }
            const nodeKind = pickerContentKind(node.manifest.type) ?? pickerContentKind(node.canvas.type);
            const nodeModels = modelsForPickerContentKind(pickerCatalogModels, nodeKind);
            return (
              <ImageNode
              key={node.manifest.id}
              node={node as ImageNodeView | VideoNodeView | AudioNodeView | TextNodeView}
              active={selectedNodeIds.length === 1 && selectedNodeId === node.canvas.id}
              selected={selectedNodeIds.includes(node.canvas.id)}
              collapsed={collapsedNodeIdSet.has(node.canvas.id)}
              inputNodes={inputChipsForNode(node.canvas.id, edges, nodeById)}
              onPointerDown={handleNodePointerDown}
              onClick={handleNodeClick}
              onContextMenu={handleNodeContextMenu}
              onContentContextMenu={(event, targetNode, kind) => {
                event.preventDefault();
                event.stopPropagation();
                setSelectionMenu(null);
                setStackItemMenu(null);
                setContentMenu({ x: event.clientX, y: event.clientY, nodeId: targetNode.canvas.id, kind });
              }}
              onInputPointerDown={handleInputPointerDown}
              onOutputPointerDown={handleOutputPointerDown}
              onOpenPreview={(nodeId, index, title) => setPreviewImage({ nodeId, index, title })}
              onOpenCorrection={(nodeId) => openImageCorrection(nodeId)}
              onOpenCrop={openCropEditor}
              onOpenDrawing={(nodeId) => openDrawingEditor(nodeId)}
              onUploadStackImage={(nodeId) => void uploadImageToNodeStack(nodeId)}
              onCaptureVideoFrame={(nodeId) => void captureVideoFrame(nodeId)}
              videoFrameCaptureBusy={videoFrameCaptureBusyKey === node.canvas.id}
              onVideoElement={registerVideoElement}
              onToggleCollapsed={toggleNodeCollapsed}
              onDeleteNode={(nodeId) => void deleteSelectedNodes([nodeId])}
              openStack={openStackNodeId === node.canvas.id}
              onToggleStack={(nodeId) => setOpenStackNodeId((current) => current === nodeId ? null : nodeId)}
              onSelectStackImage={(nodeId, index) => {
                if (interactionMovedRef.current) {
                  interactionMovedRef.current = false;
                  return;
                }
                void setActiveStackImage(nodeId, index);
              }}
              onToggleStackImageSelection={(nodeId, stackItemId) => void toggleStackImageSelection(nodeId, stackItemId)}
              onDragStackImage={(event, nodeId, stackItemId) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.setPointerCapture(event.pointerId);
                interactionMovedRef.current = false;
                const point = screenToWorld(event.clientX, event.clientY);
                setDragState({
                  kind: "stackItem",
                  pointerId: event.pointerId,
                  nodeId,
                  stackItemId,
                  startClientX: event.clientX,
                  startClientY: event.clientY,
                  currentX: point.x,
                  currentY: point.y
                });
              }}
              onStackItemContextMenu={(event, nodeId, stackItemId) => {
                event.preventDefault();
                event.stopPropagation();
                setStackItemMenu({
                  x: event.clientX,
                  y: event.clientY,
                  nodeId,
                  stackItemId,
                  missing: missingStackItems[stackItemMissingKey(nodeId, stackItemId)] === true
                });
              }}
              onStackItemMissingChange={markStackItemMissing}
              models={nodeModels}
              providerFunds={providerFunds}
              modelSelection={normalizedModelRouteSelection("modelId" in node.manifest && node.manifest.modelId ? {
                modelId: node.manifest.modelId,
                executionProvider: node.manifest.executionProvider ?? "auto",
                fallbackAllowed: node.manifest.fallbackAllowed !== false
              } : modelSelections[node.canvas.id], nodeModels[0])}
              generationFeedback={generationFeedback[node.canvas.id]}
              modelSearchOpen={modelSearchNodeId === node.canvas.id}
              onToggleModelSearch={(nodeId) => setModelSearchNodeId((current) => current === nodeId ? null : nodeId)}
              onOpenModels={() => setInspectorOpen(true)}
              onSelectModel={(nodeId, selection) => {
                if (node.manifest.type === "text") void saveTextRouteSettings(nodeId, selection);
                else void saveMediaRouteSettings(node.manifest.type as "image" | "video" | "audio", nodeId, selection);
                setModelSearchNodeId(null);
              }}
              onChangeRouteSettings={(nodeId, selection) => {
                if (node.manifest.type === "text") void saveTextRouteSettings(nodeId, selection);
                else void saveMediaRouteSettings(node.manifest.type as "image" | "video" | "audio", nodeId, selection);
              }}
              onRunGeneration={(nodeId, selection, availableExecutionProviders, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax, parameters) => void runMediaGeneration(node.manifest.type as "image" | "video" | "audio", nodeId, selection, availableExecutionProviders, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax, parameters)}
              onSavePrompt={(nodeId, prompt) => void saveMediaPrompt(nodeId, prompt)}
              onSaveText={saveTextNode}
              onSaveTextColor={saveTextNodeColor}
              onSaveTextInputMode={(nodeId, inputMode) => void saveTextNodeInputMode(nodeId, inputMode)}
              onAddTextToStack={(nodeId, text) => void addTextToStack(nodeId, text)}
              onSelectTextStackItem={(nodeId, stackItemId) => {
                if (interactionMovedRef.current) {
                  interactionMovedRef.current = false;
                  return;
                }
                setOpenStackNodeId(null);
                void setActiveTextStackItem(nodeId, stackItemId);
              }}
              onRunTextGeneration={(nodeId, selection, providers, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax) => void runTextGeneration(nodeId, selection, providers, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax)}
              onRunTextDialogueTurn={(nodeId, selection, providers, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax) => runTextDialogueTurn(nodeId, selection, providers, prompt, inputNodeIds, maxImageInputs, imageReferenceSyntax)}
              onAddTextDialogueMessage={(nodeId, content, inputNodeIds) => void addTextDialogueMessage(nodeId, content, inputNodeIds)}
              onRenameNode={(nodeId, title) => void renameNode(nodeId, title)}
              toolbarActions={effectiveNodeToolbarConfig[node.manifest.type as EditableNodeType]}
              availableToolbarActions={availableNodeToolbarActions}
              runningCanvasActionId={Object.entries(canvasActionRunning).find(([key]) => key.startsWith(`${node.manifest.id}:`))?.[1] ?? null}
              onRunCanvasAction={requestRunNodeCanvasAction}
              onCreateNodeWithSelectedElements={() => void createNodeWithSelectedElements(node.canvas.id)}
              onKeepOnlySelectedNodes={() => void keepOnlySelectedNodes(node.canvas.id)}
            />
            );
          })}
          {selectedEdge && selectedEdgeNotePosition ? (
            <div
              className="edgeNoteEditor"
              style={{ transform: `translate(${selectedEdgeNotePosition.x - 118}px, ${selectedEdgeNotePosition.y + 24}px)` }}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <div className="edgeActionToolbar" aria-label="Connection actions">
                <button
                  type="button"
                  title="Разорвать связь"
                  aria-label="Разорвать связь"
                  onClick={() => void deleteSelectedEdge(selectedEdge.id)}
                >
                  <Scissors size={15} />
                </button>
              </div>
              <textarea
                value={edgeNoteDraft}
                placeholder="Заметка"
                autoFocus
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setEdgeNoteDraft(value);
                  void saveEdgeNote(selectedEdge.id, value);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") setSelectedEdgeId(null);
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") setSelectedEdgeId(null);
                }}
              />
            </div>
          ) : null}
          {(dragState?.kind === "stackItem" || dragState?.kind === "collectionItem") && interactionMovedRef.current ? (
            <div
              className="stackItemDragPreview"
              style={{
                transform: `translate(${dragState.currentX - imageNodeWidth / 2}px, ${dragState.currentY - imageNodeHeight / 2}px)`,
                width: imageNodeWidth,
                height: imageNodeHeight
              }}
            >
              <span>Drop to create node</span>
            </div>
          ) : null}
        </div>
        <CollectionDock
          nodes={collectionNodes}
          pinnedNodes={pinnedNodes}
          open={collectionDockOpen}
          selectedNodeIds={selectedNodeIds}
          onToggle={() => setCollectionDockOpen(!collectionDockOpen)}
          onSelect={handleNodeClick}
          onNodePointerDown={(event, node) => {
            if (event.button === 0) setDockedCollectionIds(dockedCollectionIds.filter((id) => id !== node.canvas.id));
            handleNodePointerDown(event, node);
          }}
          onNodeContextMenu={handleNodeContextMenu}
          onItemContextMenu={(event, node, itemId) => {
            event.preventDefault();
            event.stopPropagation();
            setCollectionItemMenu({ x: event.clientX, y: event.clientY, nodeId: node.canvas.id, itemId });
          }}
          onItemPointerDown={(event, node, itemId) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            event.currentTarget.setPointerCapture(event.pointerId);
            interactionMovedRef.current = false;
            const point = screenToWorld(event.clientX, event.clientY);
            setDragState({
              kind: "collectionItem",
              pointerId: event.pointerId,
              nodeId: node.canvas.id,
              itemId,
              startClientX: event.clientX,
              startClientY: event.clientY,
              currentX: point.x,
              currentY: point.y
            });
          }}
          onInputPointerDown={(event, node) => handleInputPointerDown(event, node, collectionDockPoint(node.canvas.id))}
          onOutputPointerDown={(event, node) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            handleOutputPointerDown(
              event,
              node,
              screenToWorld(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
            );
          }}
          onRenameNode={(nodeId, title) => void renameNode(nodeId, title)}
        />
        {nodeCreateMenu && (
          <div ref={nodeCreateMenuPosition.ref} className="nodeCreateMenu" data-menu-flipped-x={nodeCreateMenuPosition.flippedX || undefined} style={nodeCreateMenuPosition.style} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
            <button type="button" onClick={() => void createConnectedNode("image")}>Create image node</button>
            <button type="button" onClick={() => void createConnectedNode("video")}>Create video node</button>
            <button type="button" onClick={() => void createConnectedNode("audio")}>Create audio node</button>
            <button type="button" onClick={() => void createConnectedNode("text")}>Create text node</button>
            {!nodeCreateMenu.fromNodeId ? <button type="button" onClick={() => void createConnectedNode("text", "note")}>Create note</button> : null}
            <button type="button" onClick={() => void createConnectedNode("collection")}>Create collection node</button>
            {!nodeCreateMenu.fromNodeId ? (
              <button
                type="button"
                disabled={selectedNodeIds.length < 2}
                title={selectedNodeIds.length < 2 ? "Select at least two nodes first" : "Group selected nodes in a folder"}
                onClick={createFolderFromSelection}
              >
                Group selected in folder
              </button>
            ) : null}
            {(() => {
              const sourceNode = nodeCreateMenu.fromNodeId ? nodes.find((node) => node.canvas.id === nodeCreateMenu.fromNodeId) : null;
              if (!sourceNode || sourceNode.manifest.type === "text") return null;
              return (
                <div className="nodeCreateSubmenu">
                  <button type="button" className="nodeCreateSubmenuTrigger">Change representation to...</button>
                  <div className="nodeCreateSubmenuPanel">
                    {nodeRepresentationOptions
                      .filter((option) => option.type !== sourceNode.manifest.type)
                      .map((option) => (
                        <button key={option.type} type="button" onClick={() => void createConnectedRepresentation(option.type)}>
                          {option.label}
                        </button>
                      ))}
                  </div>
                </div>
              );
            })()}
          </div>
        )}
        {dragState?.kind === "selection" && (
          <div
            className="selectionRect"
            style={selectionRectStyle(dragState.startClientX, dragState.startClientY, dragState.currentClientX, dragState.currentClientY)}
          />
        )}
        <button
          className={`canvasMiniMapToggle${miniMapCollapsed ? " isCollapsed" : ""}`}
          type="button"
          onClick={() => setMiniMapCollapsed(!miniMapCollapsed)}
          onPointerDown={(event) => event.stopPropagation()}
          title={miniMapCollapsed ? "Show mini map" : "Hide mini map"}
        >
          {miniMapCollapsed ? "Map" : "Hide"}
        </button>
        {!miniMapCollapsed ? (
          <CanvasMiniMap
            nodes={nodes.filter((node) => !hiddenCanvasNodeIdSet.has(node.canvas.id))}
            folders={canvasFolders}
            selectedNodeIds={selectedNodeIds}
            viewport={viewport}
            canvasSize={canvasSize}
            onCenter={centerViewportOnWorldPoint}
          />
        ) : null}
        <NodeActionPanel
          open={nodeActionPanelOpen}
          config={effectiveNodeToolbarConfig}
          actions={availableNodeToolbarActions}
          onToggle={() => setNodeActionPanelOpen((current) => !current)}
          onAddAction={addNodeToolbarAction}
          onRemoveAction={removeNodeToolbarAction}
          onActionContextMenu={openNodeActionContextMenu}
        />
      </section>
      {nodeActionContextMenu ? (
        <div ref={nodeActionMenuPosition.ref} className="nodeActionContextMenu" style={nodeActionMenuPosition.style} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
          {availableNodeToolbarActions.find((action) => action.id === nodeActionContextMenu.actionId)?.canvasAction ? (
            <>
              <button type="button" onClick={() => openCanvasActionSettings(nodeActionContextMenu.actionId)}>
                <Cog size={14} /> Edit button
              </button>
              <button type="button" onClick={() => void exportCanvasActionPackage(nodeActionContextMenu.actionId)}>
                <Download size={14} /> Export
              </button>
              <button type="button" onClick={() => {
                const actionId = canvasActionIdFromToolbarId(nodeActionContextMenu.actionId);
                if (actionId) window.open(`${brandeshmygBase}/?action=${encodeURIComponent(actionId)}`, "_blank", "noopener,noreferrer");
                setNodeActionContextMenu(null);
              }}>
                <ExternalLink size={14} /> Open in Brandeshmyg
              </button>
            </>
          ) : null}
          <button type="button" onClick={() => void deleteNodeToolbarAction(nodeActionContextMenu.actionId, nodeActionContextMenu.type)}>
            <Trash2 size={14} /> {nodeActionContextMenu.type ? "Remove from type" : "Delete"}
          </button>
        </div>
      ) : null}
      {canvasActionSettingsDraft ? (
        <div
          className="canvasActionParamsOverlay"
          role="dialog"
          aria-modal="true"
          onClick={() => setCanvasActionSettingsDraft(null)}
          onDragOver={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onDrop={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <div
            className="canvasActionParamsDialog"
            onClick={(event) => event.stopPropagation()}
            onDragOver={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
            onDrop={(event) => {
              event.preventDefault();
              event.stopPropagation();
            }}
          >
            <header>
              <strong>Edit button</strong>
              <button type="button" onClick={() => setCanvasActionSettingsDraft(null)}>Close</button>
            </header>
            <label className="canvasActionSettingsField">
              <span>Name</span>
              <input
                value={canvasActionSettingsDraft.title}
                onChange={(event) => setCanvasActionSettingsDraft({ ...canvasActionSettingsDraft, title: event.target.value })}
              />
            </label>
            <label className="canvasActionCustomIcon">
              {canvasActionSettingsDraft.customIconDataUrl ? <img src={canvasActionSettingsDraft.customIconDataUrl} alt="" /> : <ImageIcon size={16} />}
              Upload custom icon
              <input
                type="file"
                accept="image/*"
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => {
                  event.stopPropagation();
                  selectCanvasActionSettingsCustomIcon(event.currentTarget.files?.[0] ?? null);
                  event.currentTarget.value = "";
                }}
              />
            </label>
            <div className="canvasActionSettingsIconGrid">
              {canvasActionSettingsIconNames.map((iconName) => (
                <button
                  key={iconName}
                  type="button"
                  title={iconName}
                  aria-label={iconName}
                  className={!canvasActionSettingsDraft.customIconDataUrl && canvasActionSettingsDraft.iconName === iconName ? "selected" : ""}
                  onClick={() => selectCanvasActionSettingsPresetIcon(iconName)}
                >
                  {canvasActionPresetIcon(iconName, 18)}
                </button>
              ))}
            </div>
            {canvasActionSettingsDraft.error ? <p>{canvasActionSettingsDraft.error}</p> : null}
            <footer>
              <button type="button" onClick={() => setCanvasActionSettingsDraft(null)}>Cancel</button>
              <button type="button" onClick={saveCanvasActionSettingsDraft}>Save</button>
            </footer>
          </div>
        </div>
      ) : null}
      {canvasActionRunDialog ? (
        <div className="canvasActionParamsOverlay" role="dialog" aria-modal="true" onClick={() => setCanvasActionRunDialog(null)}>
          <form
            className="canvasActionParamsDialog"
            onClick={(event) => event.stopPropagation()}
            onSubmit={async (event) => {
              event.preventDefault();
              setCanvasActionRunDialog((current) => current ? { ...current, error: undefined, continuationExpired: false } : current);
              const { nodeId, action, point, params, continuationId, targetNodeId } = canvasActionRunDialog;
              const runParams = params;
              setCanvasActionParamValues({ ...canvasActionParamValues, [action.id]: params });
              const previousIds = new Set(nodes.map((node) => node.canvas.id));
              const snapshot = await runNodeCanvasAction(nodeId, action.id, point, runParams, continuationId ? { continuationId, targetNodeId } : undefined);
              if (snapshot) setCanvasActionRunDialog((current) => continuationId ? null : current ? { ...current, resultNodes: snapshot.nodes.filter((node) => !previousIds.has(node.canvas.id)) } : current);
            }}
          >
            <header><strong>{canvasActionRunDialog.action.title}</strong><button type="button" onClick={() => setCanvasActionRunDialog(null)}>Close</button></header>
            <div className="canvasActionParamsContent">
            {canvasActionRunDialog.error ? (
              <div className="canvasActionErrorBanner" role="alert">
                <span>{canvasActionRunDialog.continuationExpired ? "The prepared preview expired. Prepare it again to continue." : canvasActionRunDialog.error}</span>
                {canvasActionRunDialog.continuationExpired ? <button type="button" onClick={() => void prepareNodeCanvasAction(canvasActionRunDialog.nodeId, canvasActionRunDialog.action, canvasActionRunDialog.point, canvasActionRunDialog.targetNodeId, canvasActionRunDialog.params)}>Prepare again</button> : null}
              </div>
            ) : null}
            {canvasActionRunDialog.preparedPreviews?.map((preview, index) => (
              <CanvasActionPosePreview
                key={`${preview.kind}-${index}`}
                kind={preview.kind}
                src={absoluteApiUrl(preview.src)}
                pose={canvasActionRunDialog.pose}
                onPoseChange={(pose) => setCanvasActionRunDialog((current) => current ? syncCanvasActionPose(current, pose) : current)}
              />
            ))}
            {canvasActionRunDialog.action.dialog?.preview?.filter((preview) => preview.source === "input").map((preview, index) => (() => {
              const sourceNode = nodes.find((node) => node.canvas.id === canvasActionRunDialog.nodeId);
              const src = sourceNode?.previewUrl;
              if (!src) return null;
              return <CanvasActionMediaPreview key={index} kind={preview.kind} src={`${apiBase}${src}`} title="Action input preview" />;
            })())}
            {(canvasActionRunDialog.action.params ?? []).filter((param) => {
              if (!canvasActionRunDialog.action.dialog?.params.includes(param.id)) return false;
              const axis = canvasActionPoseAxis(canvasActionRunDialog.action, param.id);
              return !param.poseManaged || axis === "fov";
            }).map((param) => (
              <label className="canvasActionSettingsField" key={param.id}>
                <span>{param.label ?? param.id}</span>
                {param.type === "boolean" ? (
                  <input type="checkbox" checked={Boolean(canvasActionRunDialog.params[param.id])} onChange={(event) => setCanvasActionRunDialog({ ...canvasActionRunDialog, params: { ...canvasActionRunDialog.params, [param.id]: event.target.checked } })} />
                ) : param.options?.length ? (
                  <select value={String(canvasActionRunDialog.params[param.id] ?? "")} onChange={(event) => {
                    const option = param.options?.find((candidate) => String(candidate.value) === event.target.value);
                    setCanvasActionRunDialog({ ...canvasActionRunDialog, params: { ...canvasActionRunDialog.params, [param.id]: option?.value ?? event.target.value } });
                  }}>{param.options.map((option) => <option key={String(option.value)} value={String(option.value)}>{option.label ?? String(option.value)}</option>)}</select>
                ) : (
                  <input
                    type={param.type === "number" ? "number" : "text"}
                    min={param.min} max={param.max} step={param.step}
                    value={canvasActionParamInputValue(canvasActionRunDialog, param)}
                    onChange={(event) => {
                      const axis = canvasActionPoseAxis(canvasActionRunDialog.action, param.id);
                      const rawValue = event.target.value;
                      const numberValue = Number(rawValue);
                      const parameterValue = param.type === "number" && Number.isFinite(numberValue) ? clampCanvasActionNumberParam(numberValue, param) : rawValue;
                      setCanvasActionRunDialog(axis === "fov" && typeof parameterValue === "number" ? syncCanvasActionPose(canvasActionRunDialog, { fov: parameterValue }) : { ...canvasActionRunDialog, params: { ...canvasActionRunDialog.params, [param.id]: parameterValue } });
                    }}
                  />
                )}
              </label>
            ))}
            {canvasActionRunDialog.resultNodes?.length ? (
              <div className="canvasActionResultPreviews">
                {canvasActionRunDialog.action.dialog?.preview?.filter((preview) => preview.source !== "input").map((preview, index) => {
                  const outputId = typeof preview.source === "object" ? preview.source.output : "";
                  const outputType = canvasActionRunDialog.action.outputs.find((output) => output.id === outputId)?.type;
                  const resultNode = canvasActionRunDialog.resultNodes?.find((node) => node.manifest.type === outputType);
                  const src = resultNode?.previewUrl;
                  if (!src) return null;
                  return <CanvasActionMediaPreview key={index} kind={preview.kind} src={`${apiBase}${src}`} title={`${preview.kind} result`} />;
                })}
              </div>
            ) : null}
            </div>
            <footer>
              <button type="button" onClick={() => setCanvasActionRunDialog(null)}>Cancel</button>
              <button type="submit" disabled={Boolean(canvasActionRunning[`${canvasActionRunDialog.nodeId}:${canvasActionRunDialog.action.id}`])}>{canvasActionRunning[`${canvasActionRunDialog.nodeId}:${canvasActionRunDialog.action.id}`] ? <><BusyGears /> Running...</> : "Run"}</button>
            </footer>
          </form>
        </div>
      ) : null}
      {previewImage && (
        <div className="previewOverlay" role="dialog" aria-modal="true" onClick={() => setPreviewImage(null)}>
          <div className="previewDialog" onClick={(event) => event.stopPropagation()}>
            <button type="button" className="previewClose" onClick={() => setPreviewImage(null)}>×</button>
            <StackPreview
              preview={previewImage}
              node={nodes.find((node) => node.canvas.id === previewImage.nodeId && (node.manifest.type === "image" || node.manifest.type === "video" || node.manifest.type === "audio")) as ImageNodeView | VideoNodeView | AudioNodeView | undefined}
              onChangeIndex={(index) => setPreviewImage({ ...previewImage, index })}
              onMakeMain={(nodeId, index) => void setActiveStackImage(nodeId, index)}
              onToggleSelected={(nodeId, stackItemId) => void toggleStackImageSelection(nodeId, stackItemId)}
            />
          </div>
        </div>
      )}
      {imageCorrection ? (
        <div className="previewOverlay" role="dialog" aria-modal="true" onClick={() => setImageCorrection(null)}>
          <div className="previewDialog correctionDialog" onClick={(event) => event.stopPropagation()}>
            <button type="button" className="previewClose" onClick={() => setImageCorrection(null)}>×</button>
            <ImageCorrectionPanel image={imageCorrection} onApply={(dataUrl, settings) => void applyImageCorrectionResult(imageCorrection, dataUrl, settings)} />
          </div>
        </div>
      ) : null}
      {collectionPreview ? (
        <div className="previewOverlay" role="dialog" aria-modal="true" onClick={() => setCollectionPreview(null)}>
          <div className="previewDialog collectionPreviewDialog" onClick={(event) => event.stopPropagation()}>
            <button type="button" className="previewClose" onClick={() => setCollectionPreview(null)}>×</button>
            {collectionPreview.type === "image" && collectionPreview.previewUrl ? <img src={`${apiBase}${collectionPreview.previewUrl}`} alt={collectionPreview.title} /> : null}
            {collectionPreview.type === "video" && collectionPreview.previewUrl ? <video src={`${apiBase}${collectionPreview.previewUrl}`} controls autoPlay /> : null}
            {collectionPreview.type === "audio" && collectionPreview.previewUrl ? <audio src={`${apiBase}${collectionPreview.previewUrl}`} controls autoPlay /> : null}
            {collectionPreview.type === "text" ? <pre>{collectionPreview.text}</pre> : null}
          </div>
        </div>
      ) : null}
      {cropDraft ? (
        <CropEditor
          draft={cropDraft}
          onClose={() => setCropDraft(null)}
          onApply={(draft, dataUrl) => void applyCropResult(draft, dataUrl)}
        />
      ) : null}
      {stackItemMenu && (
        <div ref={stackItemMenuPosition.ref} className="stackItemMenu" style={stackItemMenuPosition.style}>
          <button type="button" onClick={() => void duplicateStackItemNode(stackItemMenu.nodeId, stackItemMenu.stackItemId, screenToWorld(stackItemMenu.x, stackItemMenu.y))}>
            {nodes.find((node) => node.canvas.id === stackItemMenu.nodeId)?.manifest.type === "text" ? "Create text node" : "Transform to node"}
          </button>
          {nodes.find((node) => node.canvas.id === stackItemMenu.nodeId)?.manifest.type === "text" ? (
            <button type="button" onClick={() => void useTextStackItemAsDraft(stackItemMenu.nodeId, stackItemMenu.stackItemId)}>Use in text field</button>
          ) : null}
          {stackItemMenu.missing ? (
            <button type="button" onClick={() => void deleteMissingStackItems(stackItemMenu.nodeId)}>Delete missing</button>
          ) : null}
          <button type="button" onClick={() => void deleteStackItem(stackItemMenu.nodeId, stackItemMenu.stackItemId)}>Delete</button>
          {nodes.find((node) => node.canvas.id === stackItemMenu.nodeId)?.manifest.type !== "text" ? (
            <button type="button" onClick={() => void saveStackItem(stackItemMenu.nodeId, stackItemMenu.stackItemId)}>Save</button>
          ) : null}
        </div>
      )}
      {contentMenu && (
        <div ref={contentMenuPosition.ref} className="contentMenu" style={contentMenuPosition.style} tabIndex={-1}>
          {contentMenu.kind !== "video" && contentMenu.kind !== "audio" ? (
            <button type="button" onClick={() => void copyContent(contentMenu)}><Copy size={14} /> Copy</button>
          ) : null}
          <button type="button" onClick={() => void saveContent(contentMenu)}><Save size={14} /> Save</button>
        </div>
      )}
      {collectionItemMenu ? (
        <div ref={collectionItemMenuPosition.ref} className="collectionItemMenu contentMenu" style={collectionItemMenuPosition.style}>
          <button type="button" onClick={() => void copyCollectionItem(collectionItemMenu)}><Copy size={14} /> Copy</button>
          <button type="button" onClick={() => {
            const item = collectionMenuItem(collectionItemMenu);
            setCollectionItemMenu(null);
            if (item) setCollectionPreview(item);
          }}><Expand size={14} /> Expand</button>
          <button type="button" onClick={() => void deleteCollectionItem(collectionItemMenu)}><Trash2 size={14} /> Delete</button>
        </div>
      ) : null}
      {drawingDraft ? (
        <DrawingEditor
          draft={drawingDraft}
          onClose={() => setDrawingDraft(null)}
          onApply={(dataUrl) => void applyDrawingResult(drawingDraft, dataUrl)}
        />
      ) : null}
      {projectMenu && (
        <div ref={projectMenuPosition.ref} className="projectMenu" style={projectMenuPosition.style}>
          <button type="button" onClick={() => void copyProject(projectMenu.project)}><Copy size={14} /> Copy</button>
          <button type="button" onClick={() => void pasteProject()}><Clipboard size={14} /> Paste</button>
          <button type="button" onClick={() => void openCoverPicker(projectMenu.project)}><ImageIcon size={14} /> Choose Cover</button>
          <button type="button" onClick={() => void removeProject(projectMenu.project)}><Trash2 size={14} /> Delete</button>
          <button type="button" onClick={() => void openProjectInExplorer(projectMenu.project)}><ExternalLink size={14} /> Open in Explorer</button>
          <button type="button" onClick={() => void importProject(projectMenu.project)}><FileUp size={14} /> Import</button>
          <button type="button" onClick={() => exportProject(projectMenu.project)}><FileDown size={14} /> Export</button>
        </div>
      )}
      {coverPicker && (
        <div className="coverPickerOverlay" role="dialog" aria-modal="true" onClick={() => setCoverPicker(null)}>
          <div className="coverPickerDialog" onClick={(event) => event.stopPropagation()}>
            <header>
              <strong>{coverPicker.project.title}</strong>
              <button type="button" onClick={() => setCoverPicker(null)}>Close</button>
            </header>
            <div className="coverPickerGrid">
              {coverPicker.images.map((image) => (
                <button key={image.id} type="button" onClick={() => void chooseProjectCover(coverPicker.project, image)} title={image.title}>
                  <img src={`${apiBase}${image.url}`} alt="" />
                  <span>{image.title}</span>
                </button>
              ))}
              {coverPicker.images.length === 0 ? <p>No images found in this project.</p> : null}
            </div>
          </div>
        </div>
      )}
      {libraryAssetMenu && (
        <div ref={libraryAssetMenuPosition.ref} className="stackItemMenu" style={libraryAssetMenuPosition.style}>
          <button type="button" onClick={() => void deleteLibraryAsset(libraryAssetMenu.nodeId, libraryAssetMenu.assetId)}>Delete from library</button>
        </div>
      )}
      {selectionMenu && selectedNodeIds.length > 0 && (
        <div ref={selectionMenuPosition.ref} className="selectionMenu" data-menu-flipped-x={selectionMenuPosition.flippedX || undefined} style={selectionMenuPosition.style}>
          {nodes.find((node) => node.canvas.id === selectionMenu.nodeId)?.manifest.type !== "collection" ? (
            <button type="button" onClick={() => {
              setSelectionMenu(null);
              void toggleNodePinned(selectionMenu.nodeId);
            }}>
              {(library?.canvas?.pinnedNodeIds ?? []).includes(selectionMenu.nodeId) ? "Unpin from top bar" : "Pin to top bar"}
            </button>
          ) : null}
          <button type="button" onClick={() => void duplicateNode(selectionMenu.nodeId)}>Duplicate node</button>
          {selectedNodeIds.length > 1 ? (
            <button type="button" onClick={createFolderFromSelection}>Group in folder</button>
          ) : null}
          {(() => {
            const sourceNode = nodes.find((node) => node.canvas.id === selectionMenu.nodeId);
            if (!sourceNode || sourceNode.manifest.type === "text") return null;
            return (
              <div className="nodeCreateSubmenu">
                <button type="button" className="nodeCreateSubmenuTrigger">Change representation to...</button>
                <div className="nodeCreateSubmenuPanel">
                  {nodeRepresentationOptions
                    .filter((option) => option.type !== sourceNode.manifest.type)
                    .map((option) => (
                      <button key={option.type} type="button" onClick={() => void duplicateNodeAsRepresentation(selectionMenu.nodeId, option.type)}>
                        {option.label}
                      </button>
                    ))}
                </div>
              </div>
            );
          })()}
          <button type="button" onClick={() => copyNode(selectionMenu.nodeId)}>Copy node</button>
          <button type="button" disabled={!copiedNodeId} onClick={() => copiedNodeId && void duplicateNode(copiedNodeId, selectionMenu.nodeId, "pasted")}>Paste node</button>
          <button type="button" onClick={() => void createNodeWithSelectedElements(selectionMenu.nodeId)}>
            Create node with selected
          </button>
          <button type="button" onClick={() => void keepOnlySelectedNodes(selectionMenu.nodeId)}>
            Keep only selected
          </button>
          <button type="button" onClick={() => void openNodeAsFolder(selectionMenu.nodeId)}>Open folder</button>
          <button type="button" onClick={() => void deleteSelectedNodes(selectedNodeIds)}>
            Delete {selectedNodeIds.length > 1 ? `${selectedNodeIds.length} nodes` : "node"}
          </button>
        </div>
      )}

      {inspectorOpen && (
        <aside className="inspector" data-canvas-wheel-scroll onWheelCapture={(event) => event.stopPropagation()}>
          <div className="toolbar panelToolbar" aria-label="Canvas controls">
            <button className="iconButton" type="button" onClick={() => setTheme(theme === "night" ? "day" : "night")} title={theme === "night" ? "Switch to day" : "Switch to night"}>
              {theme === "night" ? <Sun size={17} /> : <Moon size={17} />}
            </button>
            <label className="sceneSelect" title="Canvas background">
              <Wallpaper size={17} />
              <select value={background} onChange={(event) => setBackground(event.target.value as BackgroundName)} aria-label="Canvas background">
                {backgroundOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </label>
            <button className="iconButton" type="button" onClick={() => setInspectorOpen(false)} title="Close context">
              <PanelRight size={18} />
            </button>
          </div>
          <section className="buttonSetupPanel" aria-label="Settings">
            <header>
              <strong>Settings</strong>
              <span>{canvasNodeActions.length} actions</span>
            </header>
            <div className="buttonSetupActions">
              <div className="appLaunchActions">
                <button type="button" onClick={() => void openLauncher()} title="Open launcher">
                  <Grid3X3 size={18} />
                  Launcher
                </button>
                <button type="button" onClick={() => void openBoojumRouteLab()} title="Open BoojumRoute Lab">
                  <img className="appButtonIcon" src="/boojumroute-icon.png" alt="" />
                  Boojum
                </button>
                <button type="button" onClick={() => void openH3Studio()} title="Open H3 Studio">
                  <img className="appButtonIcon" src="/h3-studio-icon.png" alt="" />
                  H3 Studio
                </button>
                <button type="button" onClick={() => void openBrandeshmyg()} title="Open Brandeshmyg tools">
                  <img className="appButtonIcon" src="/brandeshmyg-icon.png" alt="" />
                  Brandeshmyg
                </button>
              </div>
              <button type="button" onClick={() => void exportCanvasSettingsArchive()} title="Export settings archive">
                <FileDown size={14} />
                Export
              </button>
              <button type="button" onClick={() => canvasButtonSetupInputRef.current?.click()} title="Import settings archive">
                <FileUp size={14} />
                Import
              </button>
              <button type="button" disabled={orphanCleanupBusy} onClick={() => void trashOrphanNodeFolders()} title="Move node folders not referenced by visible canvas nodes to .trash">
                {orphanCleanupBusy ? <RefreshCw size={14} /> : <Trash2 size={14} />}
                {orphanCleanupBusy ? "Cleaning..." : "Trash orphans"}
              </button>
              <input
                ref={canvasButtonSetupInputRef}
                type="file"
                accept=".snarksettings.zip,.snarkbuttons.json,application/zip,application/json"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void importCanvasSettingsFile(file);
                }}
              />
            </div>
            {orphanCleanupMessage ? <p className="buttonSetupMessage">{orphanCleanupMessage}</p> : null}
          </section>
          <ModelsPanel
            settings={providerSettings}
            errors={providerErrors}
            notices={providerNotice}
            connectionTests={providerConnectionTests}
            models={availableCatalogModels}
            localProviders={localProviders}
            onConnect={saveProviderToken}
            onTest={testProvider}
            onRefresh={refreshProviderModels}
            onAddCustomModel={addCustomModel}
            onSaveLocalProvider={(profile) => void testAndSaveLocalProvider(profile)}
          />
        </aside>
      )}
      {!inspectorOpen && (
        <button className="inspectorReopenButton" type="button" onClick={() => setInspectorOpen(true)} title="Open context">
          <PanelRight size={18} />
        </button>
      )}
    </main>
  );
}

function NodeActionPanel({
  open,
  config,
  actions,
  onToggle,
  onAddAction,
  onRemoveAction,
  onActionContextMenu
}: {
  open: boolean;
  config: NodeToolbarConfig;
  actions: NodeToolbarAction[];
  onToggle: () => void;
  onAddAction: (type: EditableNodeType, actionId: NodeToolbarActionId) => void;
  onRemoveAction: (type: EditableNodeType, actionId: NodeToolbarActionId) => void;
  onActionContextMenu: (event: React.MouseEvent<HTMLElement>, actionId: NodeToolbarActionId, type?: EditableNodeType) => void;
}) {
  const builtInActions = actions.filter((action) => !action.canvasAction);
  const canvasActions = actions.filter((action) => action.canvasAction);
  const [pointerDrag, setPointerDrag] = useState<{ actionId: NodeToolbarActionId; startX: number; startY: number; x: number; y: number; active: boolean } | null>(null);
  const suppressTokenClickRef = useRef(false);

  function actionFromDrop(event: React.DragEvent<HTMLElement>): NodeToolbarActionId | null {
    const actionId = (event.dataTransfer.getData("text/snarkroute-toolbar-action") || event.dataTransfer.getData("text/plain")) as NodeToolbarActionId;
    return actions.some((action) => action.id === actionId) ? actionId : null;
  }

  function beginActionDrag(event: React.DragEvent<HTMLElement>, actionId: NodeToolbarActionId) {
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("text/snarkroute-toolbar-action", actionId);
    event.dataTransfer.setData("text/plain", actionId);
  }

  function supportedActionFromDrop(event: React.DragEvent<HTMLElement>, type: EditableNodeType): NodeToolbarActionId | null {
    const actionId = actionFromDrop(event);
    return actionId && nodeToolbarActionSupported(actionId, type, actions) ? actionId : null;
  }

  function beginPointerActionDrag(event: React.PointerEvent<HTMLElement>, actionId: NodeToolbarActionId) {
    if (event.button !== 0) return;
    event.preventDefault();
    setPointerDrag({ actionId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, active: false });
  }

  useEffect(() => {
    if (!pointerDrag) return;

    function handlePointerMove(event: PointerEvent) {
      setPointerDrag((current) => {
        if (!current) return current;
        const moved = Math.hypot(event.clientX - current.startX, event.clientY - current.startY) > 4;
        return { ...current, x: event.clientX, y: event.clientY, active: current.active || moved };
      });
    }

    function handlePointerUp(event: PointerEvent) {
      setPointerDrag((current) => {
        if (!current) return null;
        if (current.active) {
          suppressTokenClickRef.current = true;
          const targetElement = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
          const target = targetElement?.closest<HTMLElement>("[data-node-action-target-type]");
          const type = target?.dataset.nodeActionTargetType as EditableNodeType | undefined;
          if (type && nodeToolbarActionSupported(current.actionId, type, actions)) onAddAction(type, current.actionId);
          window.setTimeout(() => {
            suppressTokenClickRef.current = false;
          }, 0);
        }
        return null;
      });
    }

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp, { once: true });
    window.addEventListener("pointercancel", handlePointerUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [actions, onAddAction, pointerDrag]);

  return (
    <div className={`nodeActionPanel${open ? " isOpen" : ""}`} data-canvas-wheel-scroll onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <button className="nodeActionPanelToggle" type="button" onClick={onToggle} aria-expanded={open} title={open ? "Hide node actions" : "Show node actions"}>
        {open ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
      </button>
      {open ? (
        <div className="nodeActionPanelBody">
          <div className="nodeActionBank" aria-label="Available node toolbar actions">
            {builtInActions.map((action) => (
              <button
                key={action.id}
                type="button"
                className="nodeActionToken"
                draggable={false}
                title={action.label}
                aria-label={action.label}
                onPointerDown={(event) => beginPointerActionDrag(event, action.id)}
                onDragStart={(event) => beginActionDrag(event, action.id)}
              >
                <NodeToolbarActionIcon action={action} />
              </button>
            ))}
          </div>
          <div className="nodeActionBank nodeActionCanvasBank" aria-label="Living Canvas actions">
            {canvasActions.length ? canvasActions.map((action) => (
              <button
                key={action.id}
                type="button"
                className={`nodeActionToken ${nodeActionTypeClass(action.type)}`}
                draggable={false}
                title={`${action.label} · ${action.type}`}
                aria-label={`${action.label} ${action.type}`}
                onPointerDown={(event) => beginPointerActionDrag(event, action.id)}
                onDragStart={(event) => beginActionDrag(event, action.id)}
                onContextMenu={(event) => onActionContextMenu(event, action.id)}
              >
                <NodeToolbarActionIcon action={action} />
              </button>
            )) : <span>No Living Canvas actions</span>}
          </div>
          <div className="nodeActionTargets">
            {nodeRepresentationOptions.map((option) => {
              const type = option.type as EditableNodeType;
              const targetActions = config[type].filter((actionId) => nodeToolbarActionSupported(actionId, type, actions));
              return (
                <section
                  key={type}
                  className={`nodeActionTarget ${nodeActionTypeClass(type)}`}
                  data-node-action-target-type={type}
                  onDragOver={(event) => {
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "copy";
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const actionId = supportedActionFromDrop(event, type);
                    if (actionId) onAddAction(type, actionId);
                  }}
                >
                  <strong>{option.label}</strong>
                  <div className="nodeActionSet">
                    {targetActions.length ? targetActions.map((actionId) => (
                      <button
                        key={actionId}
                        type="button"
                        className={`nodeActionToken ${nodeActionTypeClass(actions.find((action) => action.id === actionId)?.type)}`}
                        draggable={false}
                        title={`Remove ${nodeToolbarActionLabel(actionId, actions)}`}
                        aria-label={`Remove ${nodeToolbarActionLabel(actionId, actions)} from ${option.label}`}
                        onPointerDown={(event) => beginPointerActionDrag(event, actionId)}
                        onDragStart={(event) => beginActionDrag(event, actionId)}
                        onDragOver={(event) => {
                          event.preventDefault();
                          event.dataTransfer.dropEffect = "copy";
                        }}
                        onDrop={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          const droppedActionId = supportedActionFromDrop(event, type);
                          if (droppedActionId) onAddAction(type, droppedActionId);
                        }}
                        onContextMenu={(event) => onActionContextMenu(event, actionId, type)}
                        onClick={() => {
                          if (suppressTokenClickRef.current) return;
                          onRemoveAction(type, actionId);
                        }}
                      >
                        <NodeToolbarActionIcon action={actions.find((action) => action.id === actionId) ?? { id: actionId, label: actionId }} />
                      </button>
                    )) : <span>Drop buttons here</span>}
                  </div>
                </section>
              );
            })}
          </div>
          {pointerDrag?.active ? (
            <div className="nodeActionDragGhost" style={{ left: pointerDrag.x, top: pointerDrag.y }}>
              <NodeToolbarActionIcon action={actions.find((action) => action.id === pointerDrag.actionId) ?? { id: pointerDrag.actionId, label: pointerDrag.actionId }} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

const canvasActionIconAliases: Record<string, string> = {
  audio: "Music",
  image: "ImageIcon",
  magic: "Wand2",
  layers: "Layers3",
  maximize: "Maximize2",
  minimize: "Minimize2",
  settings: "Settings",
  sliders: "SlidersHorizontal",
  close: "X",
  volume: "Volume2"
};

const canvasActionSettingsIconNames = [
  "wrench", "image", "video", "audio", "crop", "expand", "copy", "save", "download", "upload",
  "magic", "sparkles", "layers", "maximize", "minimize", "scissors", "clipboard", "cog", "settings", "sliders",
  "palette", "brush", "pen-tool", "eraser", "type", "file-text", "file-json", "folder", "folder-open", "folder-plus",
  "archive", "box", "package", "database", "table", "list", "grid3-x3", "search", "filter", "eye",
  "eye-off", "zoom-in", "zoom-out", "move", "rotate-ccw", "rotate-cw", "flip-horizontal", "flip-vertical", "play", "pause",
  "square", "refresh-cw", "repeat", "shuffle", "arrow-up", "arrow-down", "arrow-left", "arrow-right", "chevrons-up", "chevrons-down",
  "plus", "minus", "x", "check", "star", "heart", "bookmark", "flag", "pin", "link",
  "share2", "send", "mail", "message-square", "bell", "clock3", "calendar", "map", "map-pin", "globe",
  "compass", "navigation", "camera", "aperture", "film", "clapperboard", "mic", "volume", "headphones", "radio",
  "file-audio", "file-video", "file-image", "cpu", "brain", "bot", "network", "route", "zap", "github"
];

const lucideIconRegistry = {
  Aperture,
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bell,
  Bookmark,
  Bot,
  Box,
  Brain,
  Brush,
  Calendar,
  Camera,
  Check,
  ChevronsDown,
  ChevronsUp,
  Clapperboard,
  Clipboard,
  Clock3,
  Cog,
  Compass,
  Copy,
  Cpu,
  Crop,
  Database,
  Download,
  Eraser,
  Expand,
  Eye,
  EyeOff,
  FileAudio,
  FileImage,
  FileJson,
  FileText,
  FileVideo,
  Film,
  Filter,
  Flag,
  FlipHorizontal,
  FlipVertical,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Grid3X3,
  Headphones,
  Heart,
  ImageIcon,
  Layers3,
  Link,
  List,
  Mail,
  Map: MapIcon,
  MapPin,
  Maximize2,
  MessageSquare,
  Mic,
  Minimize2,
  Minus,
  Move,
  Music,
  Navigation,
  Network,
  Package,
  Palette,
  Pause,
  PenTool,
  Pin,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Route,
  Save,
  Scissors,
  Search,
  Send,
  Settings,
  Share2,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  Square,
  Star,
  Table,
  Type,
  Upload,
  Video,
  Volume2,
  Wand2,
  Wrench,
  X,
  Zap,
  ZoomIn,
  ZoomOut
} as Record<string, React.ComponentType<{ size?: number }>>;

function canvasActionPresetIcon(name: string, size = 16) {
  const iconKey = canvasActionIconAliases[name] ?? name.split("-").map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`).join("");
  const Icon = lucideIconRegistry[iconKey] ?? Wrench;
  return <Icon size={size} />;
}

function NodeToolbarActionIcon({ action }: { action: NodeToolbarAction }) {
  const actionId = action.id;
  const icon = action.canvasAction?.icon;
  if (icon?.kind === "custom" && icon.dataUrl) return <img src={icon.dataUrl} alt="" draggable={false} />;
  if (icon?.kind === "custom" && icon.svg) return <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(icon.svg)}`} alt="" draggable={false} />;
  const preset = icon?.kind === "preset" ? icon.name : "";
  if (preset) return canvasActionPresetIcon(preset, 16);
  if (actionId === "download") return <Download size={16} />;
  if (actionId === "crop") return <Crop size={16} />;
  if (actionId === "adjust") return <SlidersHorizontal size={16} />;
  if (actionId === "draw") return <Brush size={16} />;
  if (actionId === "expand") return <Expand size={16} />;
  if (actionId === "captureFrame") return <Camera size={16} />;
  if (actionId === "upload") return <ImagePlus size={16} />;
  if (actionId === "stack") return <Layers3 size={16} />;
  if (actionId === "collectSelected") return <Package size={16} />;
  if (actionId === "keepSelected") return <Filter size={16} />;
  if (actionId === "delete") return <Trash2 size={16} />;
  if (action.canvasAction) return <Wrench size={16} />;
  return <Minimize2 size={16} />;
}

function nodeToolbarActionLabel(actionId: NodeToolbarActionId, actions: NodeToolbarAction[]): string {
  return actions.find((action) => action.id === actionId)?.label ?? actionId;
}

function nodeToolbarActionSupported(actionId: NodeToolbarActionId, type: EditableNodeType, actions: NodeToolbarAction[]): boolean {
  const action = actions.find((candidate) => candidate.id === actionId);
  if (action?.canvasAction) return action.canvasAction.inputType === type;
  if (actionId === "collectSelected" || actionId === "keepSelected") return true;
  if (type === "text") return actionId === "stack" || actionId === "collapse" || actionId === "delete";
  if (actionId === "crop") return type === "image";
  if (actionId === "adjust") return type === "image";
  if (actionId === "draw") return type === "image";
  if (actionId === "expand") return type === "image" || type === "video";
  if (actionId === "captureFrame") return type === "video";
  return true;
}

function normalizeNodeToolbarConfig(value: NodeToolbarConfig, actions: NodeToolbarAction[]): NodeToolbarConfig {
  const validActionIds = new Set(actions.map((action) => action.id));
  const next = { ...defaultNodeToolbarConfig };
  for (const option of nodeRepresentationOptions) {
    const type = option.type as EditableNodeType;
    const configured = Array.isArray(value?.[type]) ? value[type] : defaultNodeToolbarConfig[type];
    next[type] = configured.filter((actionId, index, list) =>
      validActionIds.has(actionId) && list.indexOf(actionId) === index && nodeToolbarActionSupported(actionId, type, actions)
    );
  }
  return next;
}

function canvasActionToolbarId(actionId: string): string {
  return `canvas:${actionId}`;
}

function canvasActionIdFromToolbarId(actionId: string): string | null {
  return actionId.startsWith("canvas:") ? actionId.slice("canvas:".length) : null;
}

function nodeActionTypeClass(type: EditableNodeType | undefined): string {
  return type ? `nodeActionType-${type}` : "";
}

function ModelsPanel({
  settings,
  errors,
  notices,
  connectionTests,
  models,
  localProviders,
  onConnect,
  onTest,
  onRefresh,
  onAddCustomModel,
  onSaveLocalProvider
}: {
  settings: ProviderSettings | null;
  errors: Partial<Record<string, string>>;
  notices: Partial<Record<string, string>>;
  connectionTests: Partial<Record<ProviderId, ProviderConnectionTestState>>;
  models: ModelOption[];
  localProviders: LocalProviderConnection[];
  onConnect: (providerId: ProviderId, key: string, extras?: Record<string, string>) => Promise<void>;
  onTest: (providerId: ProviderId) => Promise<void>;
  onRefresh: (providerId: ProviderId) => Promise<void>;
  onAddCustomModel: (profile: Omit<ModelOption, "isAvailable" | "statusReason">) => void;
  onSaveLocalProvider: (profile: Omit<LocalProviderConnection, "status" | "statusReason">) => void;
}) {
  return (
    <div className="modelsPanel">
      <div className="panelTitle">
        <Cog size={17} />
        <h2>Модели</h2>
      </div>
      <section className="modelsSection">
        <h3>Connected sources</h3>
        {providerDefinitions.map((definition) => (
          <ProviderConnectionCard
            key={definition.id}
            definition={definition}
            configured={Boolean(settings?.[definition.id]?.configured)}
            offline={Boolean(errors.settings)}
            error={errors[definition.id]}
            notice={notices[definition.id]}
            testState={connectionTests[definition.id]}
            modelCounts={providerModelCounts(models, definition.id)}
            onConnect={onConnect}
            onTest={onTest}
            onRefresh={onRefresh}
          />
        ))}
        {localProviders.map((provider) => (
          <article className="providerCard" key={provider.id}>
            <div className="providerHeading">
              <strong>{provider.title}</strong>
              <span className={`providerStatus is-${provider.status}`}>{provider.status}</span>
            </div>
            <p>{provider.providerType} / {provider.endpointUrl}</p>
            {provider.statusReason ? <small className="providerMessage isError">{provider.statusReason}</small> : null}
          </article>
        ))}
      </section>
      <AvailableModels models={models} />
      <CustomModelForm onAdd={onAddCustomModel} />
      <LocalProviderForm onSave={onSaveLocalProvider} />
    </div>
  );
}

function ProviderConnectionCard({
  definition,
  configured,
  offline,
  error,
  notice,
  testState,
  modelCounts,
  onConnect,
  onTest,
  onRefresh
}: {
  definition: ProviderDefinition;
  configured: boolean;
  offline: boolean;
  error?: string;
  notice?: string;
  testState?: ProviderConnectionTestState;
  modelCounts: string[];
  onConnect: (providerId: ProviderId, key: string, extras?: Record<string, string>) => Promise<void>;
  onTest: (providerId: ProviderId) => Promise<void>;
  onRefresh: (providerId: ProviderId) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [key, setKey] = useState("");
  const [seedanceBackend, setSeedanceBackend] = useState("seedance-compatible");
  const status = providerConnectionViewStatus({ configured, offline, testState });
  const testMessage = testState?.result?.message ?? notice;
  const testFailed = testState?.result?.status === "failed";

  async function connect() {
    if (!key.trim()) return;
    await onConnect(definition.id, key, definition.id === "seedance" ? { backend: seedanceBackend } : undefined);
    setKey("");
    setEditing(false);
  }

  return (
    <article className="providerCard">
      <div className="providerHeading">
        <strong>{definition.title}</strong>
        <span className={`providerStatus is-${status.replace(" ", "-")}`}>{status}</span>
      </div>
      <p>{definition.capabilityText}</p>
      {modelCounts.length > 0 ? <small>{modelCounts.join(" / ")}</small> : null}
      {testMessage ? <small className={`providerMessage ${testFailed ? "isError" : ""}`}>{testMessage}</small> : null}
      {error ? <small className="providerMessage isError">{error}</small> : null}
      {editing && (
        <div className="providerConnectForm">
          <input
            type="password"
            autoComplete="off"
            value={key}
            placeholder={`${definition.title} API key`}
            onChange={(event) => setKey(event.currentTarget.value)}
          />
          {definition.id === "seedance" ? (
            <select value={seedanceBackend} onChange={(event) => setSeedanceBackend(event.currentTarget.value)}>
              <option value="seedance-compatible">Compatible endpoint</option>
              <option value="byteplus-modelark">BytePlus ModelArk</option>
              <option value="volcengine-las">Volcengine LAS</option>
            </select>
          ) : null}
          <button type="button" disabled={!key.trim()} onClick={() => void connect()}>Save key</button>
        </div>
      )}
      <div className="providerActions">
        <button type="button" onClick={() => setEditing((value) => !value)}>{configured ? "Edit" : "Подключить"}</button>
        <button type="button" disabled={!configured || testState?.loading} onClick={() => void onTest(definition.id)}>{testState?.loading ? "Testing…" : "Test"}</button>
        {definition.refreshModels ? <button type="button" onClick={() => void onRefresh(definition.id)}>Refresh models</button> : null}
      </div>
    </article>
  );
}

function AvailableModels({ models }: { models: ModelOption[] }) {
  const groups: Array<{ label: string; includes: (model: ModelOption) => boolean }> = [
    { label: "Image", includes: (model) => modelMatchesAvailableGroup(model, "image") },
    { label: "Video", includes: (model) => modelMatchesAvailableGroup(model, "video") },
    { label: "Text", includes: (model) => modelMatchesAvailableGroup(model, "text") },
    { label: "Audio", includes: (model) => modelMatchesAvailableGroup(model, "audio") },
    { label: "Image upscalers", includes: (model) => modelMatchesAvailableGroup(model, "image-upscaler") },
    { label: "Video upscalers", includes: (model) => modelMatchesAvailableGroup(model, "video-upscaler") }
  ];
  return (
    <section className="modelsSection availableModels">
      <h3>Available models</h3>
      {groups.map(({ label, includes }) => {
        const entries = mergeModelsForDisplay(models.filter(includes));
        if (entries.length === 0) return null;
        return (
          <details className="modelGroup" key={label}>
            <summary>
              <strong>{label}</strong>
              <small>{entries.length}</small>
            </summary>
            <div className="modelGroupList">
              {entries.map(({ model, providers }) => {
                const source = providers.map(providerDisplayName).join(", ");
                return (
                <span className={model.isAvailable ? "" : "isUnavailable"} key={modelSelectionId(model)}>
                  {model.title} <small title={model.statusReason}>{source}</small>
                </span>
                );
              })}
            </div>
          </details>
        );
      })}
    </section>
  );
}

function modelMatchesAvailableGroup(model: ModelOption, group: ContentKind | ModelRole): boolean {
  return modelMatchesCatalogGroup(model, group);
}

function CustomModelForm({ onAdd }: { onAdd: (profile: Omit<ModelOption, "isAvailable" | "statusReason">) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [url, setUrl] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const [title, setTitle] = useState("");
  const [providerType, setProviderType] = useState("custom");
  const [inputKinds, setInputKinds] = useState("text");
  const [outputKinds, setOutputKinds] = useState("image");
  const [capabilities, setCapabilities] = useState("image.generate");

  function revealManualProfile() {
    setExpanded(true);
    setUnsupported(true);
  }

  function addProfile() {
    if (!title.trim() || !url.trim()) return;
    const accepts = parseKinds(inputKinds);
    const produces = parseKinds(outputKinds);
    if (produces.length === 0) return;
    onAdd({
      id: `custom:${url.trim()}`,
      title: title.trim(),
      providerId: providerType.trim() || "custom",
      source: "custom-link",
      contentKinds: produces,
      accepts,
      produces,
      capabilities: capabilities.split(",").map((value) => value.trim()).filter(Boolean)
    });
    setTitle("");
  }

  return (
    <section className="modelsSection addModelForm">
      <button className="modelsAddButton" type="button" onClick={() => setExpanded((value) => !value)}>+ Add model by link</button>
      {expanded && (
        <>
          <label>Model URL<input value={url} onChange={(event) => setUrl(event.currentTarget.value)} placeholder="https://..." /></label>
          <button type="button" disabled={!url.trim()} onClick={revealManualProfile}>Add</button>
          {unsupported && (
            <div className="manualProfile">
              <p>Автоматическое распознавание этой ссылки пока не поддерживается. Опишите модель вручную.</p>
              <label>Title<input value={title} onChange={(event) => setTitle(event.currentTarget.value)} /></label>
              <label>Provider type<input value={providerType} onChange={(event) => setProviderType(event.currentTarget.value)} /></label>
              <label>Endpoint URL<input value={url} onChange={(event) => setUrl(event.currentTarget.value)} /></label>
              <label>Input kinds<input value={inputKinds} onChange={(event) => setInputKinds(event.currentTarget.value)} /></label>
              <label>Output kinds<input value={outputKinds} onChange={(event) => setOutputKinds(event.currentTarget.value)} /></label>
              <label>Capabilities<input value={capabilities} onChange={(event) => setCapabilities(event.currentTarget.value)} /></label>
              <button type="button" disabled={!title.trim() || parseKinds(outputKinds).length === 0} onClick={addProfile}>Save custom profile</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function LocalProviderForm({ onSave }: { onSave: (profile: Omit<LocalProviderConnection, "status" | "statusReason">) => void }) {
  const [expanded, setExpanded] = useState(false);
  const [title, setTitle] = useState("Local ComfyUI");
  const [providerType, setProviderType] = useState("ComfyUI");
  const [endpointUrl, setEndpointUrl] = useState("http://127.0.0.1:8188");
  return (
    <section className="modelsSection addModelForm">
      <button className="modelsAddButton" type="button" onClick={() => setExpanded((value) => !value)}>+ Add local model</button>
      {expanded && (
        <>
          <label>Title<input value={title} onChange={(event) => setTitle(event.currentTarget.value)} /></label>
          <label>Provider type<input value={providerType} onChange={(event) => setProviderType(event.currentTarget.value)} /></label>
          <label>Local endpoint URL<input value={endpointUrl} onChange={(event) => setEndpointUrl(event.currentTarget.value)} /></label>
          <button type="button" disabled={!endpointUrl.trim()} onClick={() => onSave({ id: `local:${endpointUrl.trim()}`, title, providerType, endpointUrl: endpointUrl.trim() })}>
            Test connection and save
          </button>
          <p>Workflow discovery and execution adapter will be added separately.</p>
        </>
      )}
    </section>
  );
}

function parseKinds(value: string): ContentKind[] {
  return value.split(",").map((kind) => kind.trim().toLowerCase()).filter((kind): kind is ContentKind => kind === "image" || kind === "video" || kind === "text" || kind === "audio");
}

function supportsLocalModelDiscovery(providerType: string): boolean {
  return /comfy|stable diffusion|a1111|automatic1111/i.test(providerType);
}

async function discoverLocalModels(endpointUrl: string, providerType: string): Promise<LocalProviderConnection["models"]> {
  const catalog = await apiGet<{ models?: LocalProviderConnection["models"] }>(`/api/local-stable-diffusion/models?endpoint=${encodeURIComponent(endpointUrl)}&providerType=${encodeURIComponent(providerType)}`);
  return catalog.models ?? [];
}

function providerModelCounts(models: ModelOption[], providerId: string): string[] {
  return (["image", "video", "text", "audio"] as ContentKind[]).flatMap((kind) => {
    const count = models.filter((model) => model.providerId === providerId && modelMatchesAvailableGroup(model, kind)).length;
    return count ? [`${kind}: ${count}`] : [];
  }).concat(
    models.some((model) => model.providerId === providerId && modelMatchesAvailableGroup(model, "image-upscaler")) ? ["image upscalers"] : [],
    models.some((model) => model.providerId === providerId && modelMatchesAvailableGroup(model, "video-upscaler")) ? ["video upscalers"] : []
  );
}

function CanvasFolderFrame({
  folder,
  onPointerDown,
  onRename,
  onToggleCollapsed,
  onRemove
}: {
  folder: CanvasFolder;
  onPointerDown: (event: React.PointerEvent<HTMLElement>, folder: CanvasFolder) => void;
  onRename: (title: string) => void;
  onToggleCollapsed: () => void;
  onRemove: () => void;
}) {
  return (
    <section
      className={`canvasFolder${folder.collapsed ? " isCollapsed" : ""}`}
      style={{
        transform: `translate(${folder.x}px, ${folder.y}px)`,
        width: folder.collapsed ? collapsedNodeWidth : folder.width,
        height: folder.collapsed ? collapsedNodeHeight : folder.height
      }}
    >
      <header className="canvasFolderHeader" onPointerDown={(event) => onPointerDown(event, folder)}>
        <Folder size={15} />
        <input
          value={folder.title}
          aria-label="Folder name"
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => onRename(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
          }}
        />
        <span>{folder.nodeIds.length}</span>
        <button
          type="button"
          title={folder.collapsed ? "Expand folder" : "Collapse folder"}
          aria-label={folder.collapsed ? "Expand folder" : "Collapse folder"}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onToggleCollapsed}
        >
          {folder.collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
        </button>
        <button
          type="button"
          title="Remove folder and keep nodes"
          aria-label="Remove folder and keep nodes"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onRemove}
        >
          <X size={14} />
        </button>
      </header>
    </section>
  );
}

function CollectionDock({
  nodes,
  pinnedNodes,
  open,
  selectedNodeIds,
  onToggle,
  onSelect,
  onNodePointerDown,
  onNodeContextMenu,
  onItemContextMenu,
  onItemPointerDown,
  onInputPointerDown,
  onOutputPointerDown,
  onRenameNode
}: {
  nodes: CollectionNodeView[];
  pinnedNodes: NodeView[];
  open: boolean;
  selectedNodeIds: string[];
  onToggle: () => void;
  onSelect: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onNodePointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onNodeContextMenu: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onItemContextMenu: (event: React.MouseEvent<HTMLElement>, node: CollectionNodeView, itemId: string) => void;
  onItemPointerDown: (event: React.PointerEvent<HTMLButtonElement>, node: CollectionNodeView, itemId: string) => void;
  onInputPointerDown: (event: React.PointerEvent<HTMLElement>, node: CollectionNodeView) => void;
  onOutputPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onRenameNode: (nodeId: string, title: string) => void;
}) {
  const gridColumns = [
    ...nodes.map((node) => `${Math.max(180, node.canvas.width / 2)}px`),
    ...pinnedNodes.map(() => "180px")
  ];
  return (
    <aside className={`collectionDock${open ? " isOpen" : " isCollapsed"}`} onPointerDown={(event) => event.stopPropagation()}>
      <button
        className="collectionDockToggle"
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        title={open ? "Collapse collections" : "Expand collections"}
      >
        {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
      </button>
      <div
        className="collectionDockCells"
        style={{ gridTemplateColumns: gridColumns.length
          ? gridColumns.join(" ")
          : "minmax(180px, 1fr)" }}
      >
        {open && gridColumns.length === 0 ? <div className="collectionDockEmpty">Drag collection nodes here or pin a node</div> : null}
        {nodes.map((node) => (
          <article
            key={node.canvas.id}
            className={`collectionDockCell${selectedNodeIds.includes(node.canvas.id) ? " isSelected" : ""}`}
            onPointerDown={(event) => onNodePointerDown(event, node)}
            onClick={(event) => onSelect(event, node)}
            onContextMenu={(event) => onNodeContextMenu(event, node)}
          >
            <div
              className="collectionDockInput nodeHandle nodeHandleInput"
              title={`Connect resource to ${node.manifest.title}`}
              data-node-input-id={node.canvas.id}
              onPointerDown={(event) => onInputPointerDown(event, node)}
            />
            {open ? (
              <>
                <header>
                  <Package size={14} />
                  <CollectionTitleInput nodeId={node.manifest.id} title={node.manifest.title} onRenameNode={onRenameNode} />
                  <span>{node.items.length}</span>
                </header>
                <div className="collectionDockGrid" data-canvas-wheel-scroll>
                  {node.items.map((item) => (
                    <button
                      type="button"
                      className={`collectionDockItem is-${item.type}`}
                      key={item.id}
                      title={item.title}
                      onPointerDown={(event) => onItemPointerDown(event, node, item.id)}
                      onClick={(event) => event.stopPropagation()}
                      onContextMenu={(event) => onItemContextMenu(event, node, item.id)}
                    >
                      {item.previewUrl ? item.type === "video"
                        ? <video src={`${apiBase}${item.previewUrl}`} preload="metadata" />
                        : <img src={`${apiBase}${item.previewUrl}`} alt="" />
                        : item.type === "audio" ? <Music size={20} /> : item.type === "text" ? <FileText size={20} /> : <ImageIcon size={20} />}
                      <span>{item.title}</span>
                    </button>
                  ))}
                  {!node.items.length ? <p>Connect resources to this collection.</p> : null}
                </div>
              </>
            ) : <span className="collectionDockMarker" title={node.manifest.title}><Package size={12} /><strong>{node.manifest.title}</strong><small>{node.items.length}</small></span>}
          </article>
        ))}
        {pinnedNodes.map((node) => (
          <PinnedNodeDockCell
            key={node.canvas.id}
            node={node}
            isCollapsed={!open}
            isSelected={selectedNodeIds.includes(node.canvas.id)}
            onSelect={onSelect}
            onNodeContextMenu={onNodeContextMenu}
            onOutputPointerDown={onOutputPointerDown}
          />
        ))}
      </div>
    </aside>
  );
}

function PinnedNodeDockCell({
  node,
  isCollapsed,
  isSelected,
  onSelect,
  onNodeContextMenu,
  onOutputPointerDown
}: {
  node: NodeView;
  isCollapsed: boolean;
  isSelected: boolean;
  onSelect: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onNodeContextMenu: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onOutputPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
}) {
  const type = node.manifest.type;
  let preview: React.ReactNode;
  if (!isCollapsed && node.previewUrl && (type === "image" || type === "video")) {
    preview = type === "video"
      ? <video src={`${apiBase}${node.previewUrl}`} muted preload="metadata" />
      : <img src={`${apiBase}${node.previewUrl}`} alt="" />;
  } else if (type === "text") {
    preview = (
      <div className="pinnedDockText" data-canvas-wheel-scroll>
        {textNodeDisplayText(node as TextNodeView) || "No text selected"}
      </div>
    );
  } else if (type === "audio") {
    preview = <Music size={24} />;
  } else if (type === "video") {
    preview = <Video size={24} />;
  } else {
    preview = <ImageIcon size={24} />;
  }

  return (
    <article
      className={`pinnedDockCell is-${type}${isSelected ? " isSelected" : ""}`}
      style={{ "--node-color": nodeTypeWireColor(node) } as React.CSSProperties}
      onClick={(event) => onSelect(event, node)}
      onContextMenu={(event) => onNodeContextMenu(event, node)}
    >
      <div
        className="pinnedDockOutput nodeHandle nodeHandleOutput"
        title={`Connect ${node.manifest.title} output`}
        data-node-output-id={node.canvas.id}
        data-pinned-output="true"
        onPointerDown={(event) => onOutputPointerDown(event, node)}
      />
      {isCollapsed ? (
        <span className="collectionDockMarker pinnedDockMarker" title={node.manifest.title}>
          <Pin size={12} />
          <strong>{node.manifest.title}</strong>
        </span>
      ) : (
        <>
          <header><Pin size={14} /><strong>{node.manifest.title}</strong></header>
          <div className="pinnedDockPreview">{preview}</div>
        </>
      )}
    </article>
  );
}

function CollectionCardNode({
  node,
  active,
  selected,
  collapsed,
  onPointerDown,
  onClick,
  onContextMenu,
  onInputPointerDown,
  onToggleCollapsed,
  onRenameNode,
  onItemPointerDown,
  onItemContextMenu
}: {
  node: CollectionNodeView;
  active: boolean;
  selected: boolean;
  collapsed: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onClick: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onInputPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onToggleCollapsed: (nodeId: string) => void;
  onRenameNode: (nodeId: string, title: string) => void;
  onItemPointerDown: (event: React.PointerEvent<HTMLButtonElement>, itemId: string) => void;
  onItemContextMenu: (event: React.MouseEvent<HTMLButtonElement>, itemId: string) => void;
}) {
  const displayHeight = collapsed ? collapsedNodeHeight : node.canvas.height;
  const displayY = collapsed ? node.canvas.y + node.canvas.height / 2 - displayHeight / 2 : node.canvas.y;
  return (
    <article
      className={`collectionNode${active ? " isActive" : ""}${selected ? " isSelected" : ""}${collapsed ? " isCollapsed" : ""}`}
      style={{ transform: `translate(${node.canvas.x}px, ${displayY}px)`, width: node.canvas.width, height: displayHeight }}
      onPointerDown={(event) => onPointerDown(event, node)}
      onClick={(event) => onClick(event, node)}
      onContextMenu={(event) => onContextMenu(event, node)}
    >
      <header className="collectionNodeHeader">
        <Package size={15} />
        {active ? (
          <CollectionTitleInput nodeId={node.manifest.id} title={node.manifest.title} onRenameNode={onRenameNode} />
        ) : <strong>{node.manifest.title}</strong>}
        <span>{node.items.length}</span>
        <button
          className="nodeCollapseButton"
          type="button"
          aria-label={collapsed ? "Expand collection" : "Collapse collection"}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onToggleCollapsed(node.manifest.id);
          }}
        >
          {collapsed ? <Maximize2 size={13} /> : <Minimize2 size={13} />}
        </button>
      </header>
      <div className="nodeHandleLine nodeHandleLineInput" />
      <div className="nodeHandle nodeHandleInput" title="Input" data-node-input-id={node.canvas.id} onPointerDown={(event) => onInputPointerDown(event, node)} />
      {collapsed ? <div className="collectionCollapsedBody"><Package size={16} /><span>{node.items.length} items</span></div> : <div className="collectionGrid">
        {node.items.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`collectionItem is-${item.type}${item.manual ? " isManual" : ""}`}
            title={`${item.title} · drag to canvas`}
            onPointerDown={(event) => onItemPointerDown(event, item.id)}
            onContextMenu={(event) => onItemContextMenu(event, item.id)}
          >
            <span className="collectionItemPreview">
              {item.previewUrl ? item.type === "video"
                ? <video src={`${apiBase}${item.previewUrl}`} preload="metadata" draggable={false} />
                : <img src={`${apiBase}${item.previewUrl}`} alt="" draggable={false} />
                : item.type === "audio" ? <Music size={22} /> : item.type === "text" ? <FileText size={22} /> : <ImageIcon size={22} />}
            </span>
            <strong>{item.title}</strong>
            <small>{item.manual ? `Folder · ${item.type}` : item.type === "text" ? item.text || "Text" : item.type}</small>
          </button>
        ))}
        {node.items.length === 0 ? <p className="collectionEmpty">Connect nodes to collect their selected outputs.</p> : null}
      </div>}
    </article>
  );
}

function CollectionTitleInput({
  nodeId,
  title,
  onRenameNode
}: {
  nodeId: string;
  title: string;
  onRenameNode: (nodeId: string, title: string) => void;
}) {
  const [draft, setDraft] = useState(title);

  useEffect(() => {
    setDraft(title);
  }, [nodeId, title]);

  function commit() {
    if (draft === title) return;
    onRenameNode(nodeId, draft);
  }

  return (
    <input
      value={draft}
      aria-label="Collection title"
      onChange={(event) => setDraft(event.currentTarget.value)}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        event.stopPropagation();
        commit();
        event.currentTarget.blur();
      }}
    />
  );
}

function defaultCanvasActionParamValue(type: string): unknown {
  if (type === "number") return 0;
  if (type === "boolean") return false;
  return "";
}

function canvasActionPoseAxis(action: CanvasNodeAction, paramId: string): keyof NonNullable<CanvasActionRunDialog["pose"]> | undefined {
  return Object.entries(action.poseBindings ?? {}).find(([, boundParamId]) => boundParamId === paramId)?.[0] as keyof NonNullable<CanvasActionRunDialog["pose"]> | undefined;
}

function canvasActionPoseFromParams(action: CanvasNodeAction, params: Record<string, unknown>): CanvasActionRunDialog["pose"] {
  return Object.fromEntries(Object.entries(action.poseBindings ?? {}).flatMap(([axis, paramId]) => paramId && params[paramId] !== undefined ? [[axis, params[paramId]]] : [])) as CanvasActionRunDialog["pose"];
}

function syncCanvasActionPose(dialog: CanvasActionRunDialog, update: CanvasActionRunDialog["pose"]): CanvasActionRunDialog {
  const pose = { ...dialog.pose, ...update };
  const params = { ...dialog.params };
  for (const [axis, paramId] of Object.entries(dialog.action.poseBindings ?? {})) {
    const value = pose[axis as keyof typeof pose];
    if (paramId && value !== undefined) params[paramId] = value;
  }
  return { ...dialog, pose, params };
}

function canvasActionParamInputValue(dialog: CanvasActionRunDialog, param: NonNullable<CanvasNodeAction["params"]>[number]): string {
  const paramValue = dialog.params[param.id];
  if (param.type === "number" && typeof paramValue === "string") return paramValue;
  if (canvasActionPoseAxis(dialog.action, param.id) === "fov") return String(dialog.pose?.fov ?? paramValue ?? "");
  return String(paramValue ?? "");
}

function clampCanvasActionNumberParam(value: number, param: NonNullable<CanvasNodeAction["params"]>[number]): number {
  const min = Number.isFinite(param.min) ? param.min! : -Infinity;
  const max = Number.isFinite(param.max) ? param.max! : Infinity;
  return clamp(value, min, max);
}

function CanvasActionPosePreview({ kind, src, pose, onPoseChange }: { kind: "panorama360" | "splat"; src: string; pose: CanvasActionRunDialog["pose"]; onPoseChange: (pose: CanvasActionRunDialog["pose"]) => void }) {
  if (kind === "splat") {
    return <SplatViewer splatUrl={src} className="canvasActionSplatViewer" mountClassName="canvasActionSplatMount" canvasClassName="canvasActionSplatCanvas" onPoseChange={(cameraPose: CameraPose) => onPoseChange({ yaw: cameraPose.rotation.yaw, pitch: cameraPose.rotation.pitch, roll: cameraPose.rotation.roll, fov: cameraPose.fov, positionX: cameraPose.position.x, positionY: cameraPose.position.y, positionZ: cameraPose.position.z, cameraPose })} />;
  }
  return <Panorama360Viewer src={src} title="Interactive action panorama" className="panoramaViewer canvasActionPanoramaViewer" canvasClassName="panoramaCanvas">
    {({ view, setFov }) => <>
      <PanoramaPoseReporter view={view} requestedFov={pose?.fov} setFov={setFov} onPoseChange={onPoseChange} />
      <div className="canvasActionPoseReadout">yaw {Math.round(view.yaw * 180 / Math.PI)}° · pitch {Math.round(view.pitch * 180 / Math.PI)}° · fov {Math.round(view.fov)}°</div>
      <label className="canvasActionSettingsField"><span>Field of view</span><input type="range" min={1} max={120} value={pose?.fov ?? view.fov} onChange={(event) => onPoseChange({ fov: clamp(event.target.valueAsNumber, 1, 120) })} /></label>
    </>}
  </Panorama360Viewer>;
}

function PanoramaPoseReporter({ view, requestedFov, setFov, onPoseChange }: { view: { yaw: number; pitch: number; fov: number }; requestedFov?: number; setFov: (fov: number) => void; onPoseChange: (pose: CanvasActionRunDialog["pose"]) => void }) {
  useEffect(() => {
    if (requestedFov !== undefined && Math.abs(requestedFov - view.fov) > 0.01) setFov(clamp(requestedFov, 1, 120));
  }, [requestedFov, setFov]);
  useEffect(() => onPoseChange({ yaw: view.yaw * 180 / Math.PI, pitch: view.pitch * 180 / Math.PI, fov: requestedFov !== undefined && Math.abs(requestedFov - view.fov) > 0.01 ? requestedFov : view.fov }), [view.yaw, view.pitch, view.fov]);
  return null;
}

function absoluteApiUrl(src: string): string {
  return /^(?:https?:|data:|blob:)/i.test(src) ? src : `${apiBase}${src}`;
}

function CanvasActionMediaPreview({ kind, src, title }: { kind: "image" | "video" | "audio" | "panorama360" | "splat"; src: string; title: string }) {
  if (kind === "video") return <video src={src} controls autoPlay />;
  if (kind === "audio") return <audio src={src} controls autoPlay />;
  if (kind === "panorama360") return <Panorama360Viewer src={src} title={title} className="panoramaViewer canvasActionPanoramaViewer" canvasClassName="panoramaCanvas" />;
  if (kind === "splat") return <SplatViewer splatUrl={src} className="canvasActionSplatViewer" mountClassName="canvasActionSplatMount" canvasClassName="canvasActionSplatCanvas" />;
  return <img src={src} alt={title} />;
}

function LibraryCardNode({
  node,
  active,
  selected,
  onPointerDown,
  onClick,
  onContextMenu,
  onViewModeChange,
  onAssetContextMenu
}: {
  node: LibraryNodeView;
  active: boolean;
  selected: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onClick: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onViewModeChange: (viewMode: LibraryViewMode) => void;
  onAssetContextMenu: (event: React.MouseEvent<HTMLElement>, nodeId: string, assetId: string) => void;
}) {
  const images = node.scan.assets.filter((asset) => asset.kind === "image");
  const texts = node.scan.assets.filter((asset) => asset.kind === "text");
  const prompts = node.scan.assets.filter((asset) => asset.kind === "prompt" || asset.embeddedPrompt);
  const displayAssets = node.manifest.viewMode === "image-stack"
    ? images
    : node.manifest.viewMode === "text-library"
      ? texts
      : node.manifest.viewMode === "prompt-library"
        ? prompts
        : node.scan.assets;
  return (
    <article
      className={`libraryNode${active ? " isActive" : ""}${selected ? " isSelected" : ""}`}
      style={{ transform: `translate(${node.canvas.x}px, ${node.canvas.y}px)`, width: node.canvas.width, minHeight: node.canvas.height }}
      onPointerDown={(event) => onPointerDown(event, node)}
      onClick={(event) => onClick(event, node)}
      onContextMenu={(event) => onContextMenu(event, node)}
    >
      <header className="libraryNodeHeader">
        <Folder size={15} />
        <strong>{node.manifest.title}</strong>
      </header>
      <span className="libraryNodePath">{node.scan.sourcePath}</span>
      {node.scan.error ? <p className="libraryPlaceholder">Source unavailable: {node.scan.error}</p> : null}
      <label className="libraryModeSelect" onPointerDown={(event) => event.stopPropagation()}>
        <span>Open as</span>
        <select value={node.manifest.viewMode} onChange={(event) => onViewModeChange(event.target.value as LibraryViewMode)}>
          {node.scan.availableViews.map((mode) => <option key={mode} value={mode}>{libraryViewLabel(mode)}</option>)}
        </select>
      </label>
      <div className="libraryAssetGrid">
        {displayAssets.slice(0, 6).map((asset) => (
          <div key={asset.id} className="libraryAsset" title={asset.relativePath} onContextMenu={(event) => onAssetContextMenu(event, node.manifest.id, asset.id)}>
            {asset.kind === "image" ? <img src={libraryAssetUrl(node.manifest.id, asset.id)} alt="" /> : <span>{asset.kind === "prompt" || asset.embeddedPrompt ? "Prompt" : asset.kind}</span>}
            {asset.embeddedPrompt ? <small>Prompt inside</small> : null}
          </div>
        ))}
        {displayAssets.length === 0 ? <p className="libraryEmpty">No assets for this view.</p> : null}
      </div>
      {(node.manifest.viewMode === "board" || node.manifest.viewMode === "workflow") && (
        <p className="libraryPlaceholder">{node.manifest.viewMode === "board" ? "Board opening is reserved for the next canvas step." : "Workflow is available as an action source; execution wiring comes next."}</p>
      )}
    </article>
  );
}

function libraryViewLabel(mode: LibraryViewMode): string {
  const labels: Record<LibraryViewMode, string> = {
    "media-folder": "Media Folder",
    "image-stack": "Image Stack",
    "text-library": "Text Library",
    "prompt-library": "Prompt Library",
    board: "Board",
    workflow: "Workflow / Action Source"
  };
  return labels[mode];
}

function libraryAssetUrl(nodeId: string, assetId: string): string {
  return `${apiBase}/api/libraries/current/library-nodes/${encodeURIComponent(nodeId)}/assets/${encodeURIComponent(assetId)}`;
}

function CanvasMiniMap({
  nodes,
  folders,
  selectedNodeIds,
  viewport,
  canvasSize,
  onCenter
}: {
  nodes: NodeView[];
  folders: CanvasFolder[];
  selectedNodeIds: string[];
  viewport: CanvasViewport;
  canvasSize: CanvasSize;
  onCenter: (point: { x: number; y: number }) => void;
}) {
  const selected = new Set(selectedNodeIds);
  const draggingViewportRef = useRef(false);
  const dragMovedRef = useRef(false);
  const viewportScale = viewport.scale || 1;
  const visibleRect = {
    x: -viewport.x / viewportScale,
    y: -viewport.y / viewportScale,
    width: canvasSize.width / viewportScale,
    height: canvasSize.height / viewportScale
  };
  const folderRects = folders.map((folder) => ({
    x: folder.x,
    y: folder.y,
    width: folder.collapsed ? collapsedNodeWidth : folder.width,
    height: folder.collapsed ? collapsedNodeHeight : folder.height
  }));
  const bounds = canvasMiniMapBounds(nodes, visibleRect, folderRects);
  const mapWidth = 180;
  const mapHeight = 128;
  const padding = 10;
  const scale = Math.min((mapWidth - padding * 2) / bounds.width, (mapHeight - padding * 2) / bounds.height);
  const offsetX = (mapWidth - bounds.width * scale) / 2;
  const offsetY = (mapHeight - bounds.height * scale) / 2;
  const project = (rect: { x: number; y: number; width: number; height: number }) => ({
    x: offsetX + (rect.x - bounds.x) * scale,
    y: offsetY + (rect.y - bounds.y) * scale,
    width: Math.max(2, rect.width * scale),
    height: Math.max(2, rect.height * scale)
  });
  const viewportRect = project(visibleRect);

  function worldPointFromMiniMapEvent(event: Pick<React.PointerEvent<SVGRectElement>, "clientX" | "clientY" | "currentTarget">) {
    const svg = event.currentTarget.ownerSVGElement;
    const rect = svg?.getBoundingClientRect();
    if (!rect) return null;
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    return {
      x: bounds.x + (x - offsetX) / scale,
      y: bounds.y + (y - offsetY) / scale
    };
  }

  function handleClick(event: React.MouseEvent<HTMLButtonElement>) {
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    onCenter({
      x: bounds.x + (x - offsetX) / scale,
      y: bounds.y + (y - offsetY) / scale
    });
  }

  function handleViewportPointerDown(event: React.PointerEvent<SVGRectElement>) {
    event.preventDefault();
    event.stopPropagation();
    draggingViewportRef.current = true;
    dragMovedRef.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleViewportPointerMove(event: React.PointerEvent<SVGRectElement>) {
    if (!draggingViewportRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    dragMovedRef.current = true;
    const point = worldPointFromMiniMapEvent(event);
    if (point) onCenter(point);
  }

  function handleViewportPointerUp(event: React.PointerEvent<SVGRectElement>) {
    if (!draggingViewportRef.current) return;
    event.preventDefault();
    event.stopPropagation();
    draggingViewportRef.current = false;
    event.currentTarget.releasePointerCapture(event.pointerId);
  }

  return (
    <button
      className="canvasMiniMap"
      type="button"
      aria-label="Canvas mini map"
      title="Canvas mini map"
      onClick={handleClick}
      onPointerDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <svg viewBox={`0 0 ${mapWidth} ${mapHeight}`} aria-hidden="true">
        <rect className="canvasMiniMapSurface" x="0" y="0" width={mapWidth} height={mapHeight} rx="8" />
        {nodes.map((node) => {
          const nodeRect = project(canvasMiniMapNodeRect(node.canvas));
          return (
            <rect
              key={node.canvas.id}
              className={`canvasMiniMapNode${selected.has(node.canvas.id) ? " isSelected" : ""}`}
              x={nodeRect.x}
              y={nodeRect.y}
              width={nodeRect.width}
              height={nodeRect.height}
              rx="2"
            />
          );
        })}
        {folders.map((folder, index) => {
          const folderRect = project(folderRects[index]);
          return (
            <rect
              key={folder.id}
              className={`canvasMiniMapFolder${folder.collapsed ? " isCollapsed" : ""}`}
              x={folderRect.x}
              y={folderRect.y}
              width={folderRect.width}
              height={folderRect.height}
              rx="2"
            />
          );
        })}
        <rect
          className="canvasMiniMapViewport"
          x={viewportRect.x}
          y={viewportRect.y}
          width={viewportRect.width}
          height={viewportRect.height}
          rx="3"
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={handleViewportPointerUp}
          onPointerCancel={handleViewportPointerUp}
        />
      </svg>
    </button>
  );
}

function CanvasEdges({
  nodes,
  edges,
  collectionInputPoint,
  pinnedOutputPoint,
  isDockedCollection,
  preview,
  selectedEdgeId,
  actions,
  runningEdgeActionKey,
  runningVideoFrameEdgeId,
  onSyncRepresentation,
  onCaptureVideoFrame,
  onOpenCrop,
  onOpenCorrection,
  onOpenDrawing,
  onRunCanvasActionEdge,
  onSelectEdge
}: {
  nodes: NodeView[];
  edges: CanvasEdge[];
  collectionInputPoint: (nodeId: string) => { x: number; y: number } | null;
  pinnedOutputPoint: (nodeId: string) => { x: number; y: number } | null;
  isDockedCollection: (nodeId: string) => boolean;
  preview: Extract<DragState, { kind: "connection" }> | null;
  selectedEdgeId: string | null;
  actions: NodeToolbarAction[];
  runningEdgeActionKey: string | null;
  runningVideoFrameEdgeId: string | null;
  onSyncRepresentation: (edgeId: string) => void;
  onCaptureVideoFrame: (edge: CanvasEdge) => void;
  onOpenCrop: (nodeId: string, cropNodeId?: string) => void;
  onOpenCorrection: (edge: CanvasEdge) => void;
  onOpenDrawing: (edge: CanvasEdge) => void;
  onRunCanvasActionEdge: (edge: CanvasEdge) => void;
  onSelectEdge: (edgeId: string) => void;
}) {
  const nodeById = new Map(nodes.map((node) => [node.canvas.id, node.canvas]));
  const viewById = new Map(nodes.map((node) => [node.canvas.id, node]));
  const previewSourceNode = preview ? viewById.get(preview.direction === "fromOutput" ? preview.fromNodeId : preview.toNodeId ?? preview.fromNodeId) : undefined;
  return (
    <svg className="canvasEdges">
      {edges.map((edge) => {
        const from = nodeById.get(edge.fromNodeId);
        const to = nodeById.get(edge.toNodeId);
        const sourceNode = viewById.get(edge.fromNodeId);
        const targetNode = viewById.get(edge.toNodeId);
        if (!from || !to) return null;
        if (sourceNode?.manifest.type === "collection" && isDockedCollection(edge.fromNodeId)) return null;
        const pinnedStart = edge.fromPinned ? pinnedOutputPoint(edge.fromNodeId) : null;
        const start = pinnedStart ?? nodeOutputPoint(from);
        const dockedCollectionPoint = targetNode?.manifest.type === "collection" ? collectionInputPoint(edge.toNodeId) : null;
        const end = dockedCollectionPoint ?? nodeInputPoint(to);
        const midpoint = { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
        const isCollectionInput = targetNode?.manifest.type === "collection";
        const isRealCrop = edge.kind === "crop"
          && sourceNode?.manifest.type === "image"
          && targetNode?.manifest.type === "image"
          && targetNode.manifest.crop?.sourceNodeId === edge.fromNodeId;
        return (
          <React.Fragment key={edge.id}>
            <path
              className={`${selectedEdgeId === edge.id ? "isSelected" : ""}${edge.kind === "collectionItem" ? " isCollectionReference" : ""}${isCollectionInput ? " isCollectionInput" : ""}${pinnedStart ? " isPinnedSource" : ""}`}
              d={pinnedStart
                ? pinnedNodeEdgePath(start, end)
                : dockedCollectionPoint
                  ? dockedCollectionEdgePath(start, end)
                  : edge.kind === "collectionItem"
                    ? `M ${start.x} ${start.y} L ${end.x} ${end.y}`
                    : edgePath(start, end)}
              style={{ "--edge-color": nodeTypeWireColor(sourceNode) } as React.CSSProperties}
              onClick={edge.kind === "collectionItem" ? undefined : (event) => { event.stopPropagation(); onSelectEdge(edge.id); }}
            />
            {edge.kind === "representation" ? (
              <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                <button
                  className="edgeSyncButton"
                  type="button"
                  title="Refresh representation"
                  onClick={(event) => {
                    event.stopPropagation();
                    onSyncRepresentation(edge.id);
                  }}
                >
                  <RefreshCw size={13} />
                </button>
              </foreignObject>
            ) : null}
            {edge.kind === "videoFrame" ? (
              <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                <button
                  className="edgeSyncButton"
                  type="button"
                  title="Save current video frame to image stack"
                  aria-label="Save current video frame to image stack"
                  disabled={runningVideoFrameEdgeId === edge.id}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCaptureVideoFrame(edge);
                  }}
                >
                  {runningVideoFrameEdgeId === edge.id ? <BusyGears /> : <Camera size={13} />}
                </button>
              </foreignObject>
            ) : null}
            {isRealCrop ? (
              <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                <button
                  className="edgeSyncButton"
                  type="button"
                  title="Crop again"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenCrop(edge.fromNodeId, edge.toNodeId);
                  }}
                >
                  <Crop size={13} />
                </button>
              </foreignObject>
            ) : null}
            {edge.kind === "imageCorrection" ? (
              <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                <button
                  className="edgeSyncButton"
                  type="button"
                  title="Adjust again"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenCorrection(edge);
                  }}
                >
                  <SlidersHorizontal size={13} />
                </button>
              </foreignObject>
            ) : null}
            {edge.kind === "drawing" ? (
              <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                <button
                  className="edgeSyncButton"
                  type="button"
                  title="Modify drawing"
                  aria-label="Modify drawing"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenDrawing(edge);
                  }}
                >
                  <Brush size={13} />
                </button>
              </foreignObject>
            ) : null}
            {edge.kind === "canvasAction" && edge.actionId ? (() => {
              const action = actions.find((candidate) => candidate.id === canvasActionToolbarId(edge.actionId!));
              if (!action?.canvasAction) {
                return (
                  <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                    <button
                      className="edgeSyncButton edgeMissingActionButton"
                      type="button"
                      title={`Action "${edge.actionId}" is no longer available. This connection was created by that action.`}
                      aria-label={`Missing action ${edge.actionId}`}
                      onClick={(event) => event.stopPropagation()}
                    >
                      ?
                    </button>
                  </foreignObject>
                );
              }
              const running = runningEdgeActionKey === `edge:${edge.id}:${edge.actionId}`;
              return (
                <foreignObject x={midpoint.x - 14} y={midpoint.y - 14} width={28} height={28}>
                  <button
                    className="edgeSyncButton"
                    type="button"
                    title={action.label}
                    disabled={running}
                    onClick={(event) => {
                      event.stopPropagation();
                      onRunCanvasActionEdge(edge);
                    }}
                  >
                    {running ? <BusyGears /> : <NodeToolbarActionIcon action={action} />}
                  </button>
                </foreignObject>
              );
            })() : null}
            {edge.note ? (
              <foreignObject x={midpoint.x - 12} y={midpoint.y + 12} width={24} height={24}>
                <button
                  type="button"
                  className={`edgeNoteBadge${selectedEdgeId === edge.id ? " isSelected" : ""}`}
                  title={edge.note}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectEdge(edge.id);
                  }}
                />
              </foreignObject>
            ) : null}
          </React.Fragment>
        );
      })}
      {preview && (
        <path
          className={`edgePreview${preview.fromPinned ? " isPinnedSource" : ""}`}
          d={(preview.fromPinned ? pinnedNodeEdgePath : edgePath)(
            { x: preview.startX, y: preview.startY },
            { x: preview.currentX, y: preview.currentY }
          )}
          style={{ "--edge-color": nodeTypeWireColor(previewSourceNode) } as React.CSSProperties}
        />
      )}
    </svg>
  );
}

type DrawingTool = "brush" | "eraser" | "text";

function DrawingEditor({ draft, onClose, onApply }: { draft: DrawingDraft; onClose: () => void; onApply: (dataUrl: string) => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const originalImageRef = useRef<HTMLImageElement | null>(null);
  const targetImageRef = useRef<HTMLImageElement | null>(null);
  const drawingRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const [tool, setTool] = useState<DrawingTool>("brush");
  const [color, setColor] = useState("#ff3b30");
  const [diameter, setDiameter] = useState(18);
  const [textValue, setTextValue] = useState("");
  const [ready, setReady] = useState(false);
  const [brushCursor, setBrushCursor] = useState({ x: 0, y: 0, scale: 1, visible: false });

  function resetCanvas() {
    const canvas = canvasRef.current;
    const target = targetImageRef.current;
    if (!canvas || !target?.naturalWidth || !target.naturalHeight) return;
    canvas.width = target.naturalWidth;
    canvas.height = target.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(target, 0, 0, canvas.width, canvas.height);
    setReady(true);
  }

  useEffect(() => {
    setReady(false);
    const original = new Image();
    const target = new Image();
    original.crossOrigin = "anonymous";
    target.crossOrigin = "anonymous";
    originalImageRef.current = original;
    targetImageRef.current = target;
    let loaded = 0;
    const markLoaded = () => {
      loaded += 1;
      if (loaded === 2) resetCanvas();
    };
    original.onload = markLoaded;
    target.onload = markLoaded;
    original.src = draft.originalSrc;
    target.src = draft.src;
    return () => {
      original.onload = null;
      target.onload = null;
    };
  }, [draft.originalSrc, draft.src]);

  useEffect(() => {
    const changeDiameter = (event: KeyboardEvent) => {
      if (event.code !== "BracketLeft" && event.code !== "BracketRight") return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || (target instanceof HTMLElement && target.isContentEditable)) return;
      event.preventDefault();
      setDiameter((current) => clamp(current + (event.code === "BracketLeft" ? -5 : 5), 2, 120));
    };
    window.addEventListener("keydown", changeDiameter);
    return () => window.removeEventListener("keydown", changeDiameter);
  }, []);

  function updateBrushCursor(event: React.PointerEvent<HTMLCanvasElement>, visible = true) {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    if (!canvas || !stage) return;
    const canvasBounds = canvas.getBoundingClientRect();
    const stageBounds = stage.getBoundingClientRect();
    setBrushCursor({
      x: event.clientX - stageBounds.left,
      y: event.clientY - stageBounds.top,
      scale: canvasBounds.width / Math.max(canvas.width, 1),
      visible
    });
  }

  function canvasPoint(event: React.PointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const bounds = canvas.getBoundingClientRect();
    return {
      x: (event.clientX - bounds.left) * canvas.width / Math.max(bounds.width, 1),
      y: (event.clientY - bounds.top) * canvas.height / Math.max(bounds.height, 1)
    };
  }

  function drawLine(from: { x: number; y: number }, to: { x: number; y: number }) {
    const context = canvasRef.current?.getContext("2d");
    if (!context) return;
    context.save();
    context.globalCompositeOperation = tool === "eraser" ? "destination-out" : "source-over";
    context.strokeStyle = color;
    context.lineWidth = diameter;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();
    context.moveTo(from.x, from.y);
    context.lineTo(to.x, to.y);
    context.stroke();
    context.restore();
  }

  function placeText(point: { x: number; y: number }) {
    if (!textValue.trim()) return;
    const context = canvasRef.current?.getContext("2d");
    if (!context) return;
    context.save();
    context.globalCompositeOperation = "source-over";
    context.fillStyle = color;
    context.font = `600 ${Math.max(14, diameter * 2)}px sans-serif`;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(textValue.trim(), point.x, point.y);
    context.restore();
  }

  function saveDrawing() {
    const canvas = canvasRef.current;
    const original = originalImageRef.current;
    if (!canvas || !original || !ready) return;
    const output = document.createElement("canvas");
    output.width = canvas.width;
    output.height = canvas.height;
    const context = output.getContext("2d");
    if (!context) return;
    context.drawImage(original, 0, 0, output.width, output.height);
    context.drawImage(canvas, 0, 0);
    onApply(output.toDataURL("image/png"));
  }

  return (
    <div className="cropOverlay" role="dialog" aria-modal="true" aria-label="Draw on image" onClick={onClose}>
      <div className="cropWindow drawingWindow" onClick={(event) => event.stopPropagation()}>
        <header>
          <strong>Draw on {draft.title}</strong>
          <button type="button" aria-label="Close drawing editor" onClick={onClose}>×</button>
        </header>
        <div className="drawingBody">
          <div ref={stageRef} className="drawingStage">
            <img src={draft.originalSrc} alt="" draggable={false} />
            <canvas
              ref={canvasRef}
              className={`drawingCanvas is-${tool}`}
              onPointerDown={(event) => {
                updateBrushCursor(event);
                const point = canvasPoint(event);
                if (!point) return;
                if (tool === "text") {
                  placeText(point);
                  return;
                }
                event.currentTarget.setPointerCapture(event.pointerId);
                drawingRef.current = { pointerId: event.pointerId, ...point };
                drawLine(point, { x: point.x + 0.01, y: point.y + 0.01 });
              }}
              onPointerMove={(event) => {
                updateBrushCursor(event);
                const previous = drawingRef.current;
                const point = canvasPoint(event);
                if (!previous || previous.pointerId !== event.pointerId || !point) return;
                drawLine(previous, point);
                drawingRef.current = { pointerId: event.pointerId, ...point };
              }}
              onPointerUp={(event) => {
                if (drawingRef.current?.pointerId === event.pointerId) drawingRef.current = null;
              }}
              onPointerEnter={(event) => updateBrushCursor(event)}
              onPointerLeave={(event) => updateBrushCursor(event, false)}
              onPointerCancel={() => { drawingRef.current = null; }}
            />
            {tool !== "text" && brushCursor.visible ? (
              <span
                className={`drawingBrushCursor is-${tool}`}
                style={{
                  left: brushCursor.x,
                  top: brushCursor.y,
                  width: Math.max(2, diameter * brushCursor.scale),
                  height: Math.max(2, diameter * brushCursor.scale),
                  "--drawing-cursor-color": tool === "brush" ? color : "#ffffff"
                } as React.CSSProperties}
              />
            ) : null}
          </div>
          <aside className="drawingControls">
            <div className="drawingToolGrid">
              <button type="button" className={tool === "brush" ? "isSelected" : ""} onClick={() => setTool("brush")}><Brush size={16} /> Brush</button>
              <button type="button" className={tool === "eraser" ? "isSelected" : ""} onClick={() => setTool("eraser")}><Eraser size={16} /> Eraser</button>
              <button type="button" className={tool === "text" ? "isSelected" : ""} onClick={() => setTool("text")}><Type size={16} /> Text</button>
            </div>
            <label className="drawingColorControl">Color<input type="color" value={color} onChange={(event) => setColor(event.currentTarget.value)} /></label>
            <label className="drawingDiameterControl"><span>Diameter <strong>{diameter}px</strong></span><input type="range" min="2" max="120" value={diameter} onChange={(event) => setDiameter(Number(event.currentTarget.value))} /><small>[ / ]</small></label>
            <label className="drawingTextControl">Text<textarea value={textValue} placeholder="Enter text, then click the image" onChange={(event) => setTextValue(event.currentTarget.value)} /></label>
            <button type="button" onClick={resetCanvas}><RotateCcw size={15} /> Reset</button>
            <button type="button" className="drawingApply" disabled={!ready} onClick={saveDrawing}><Check size={15} /> Create image</button>
          </aside>
        </div>
      </div>
    </div>
  );
}

const cropAspectOptions: Array<{ label: string; ratio: number | null }> = [
  { label: "Free", ratio: null },
  { label: "1:1", ratio: 1 },
  { label: "4:3", ratio: 4 / 3 },
  { label: "3:4", ratio: 3 / 4 },
  { label: "16:9", ratio: 16 / 9 },
  { label: "9:16", ratio: 9 / 16 },
  { label: "3:2", ratio: 3 / 2 },
  { label: "2:3", ratio: 2 / 3 }
];

type CropCorner = "nw" | "ne" | "sw" | "se";

type CropDragState =
  | { kind: "move"; start: { x: number; y: number }; startRect: CropRect }
  | { kind: "resize"; corner: CropCorner; startRect: CropRect };

function CropEditor({
  draft,
  onClose,
  onApply
}: {
  draft: CropDraft;
  onClose: () => void;
  onApply: (draft: CropDraft, dataUrl: string) => void;
}) {
  const imageRef = useRef<HTMLImageElement | null>(null);
  const dragStateRef = useRef<CropDragState | null>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const [rect, setRect] = useState(draft.rect);
  const [aspectRatio, setAspectRatio] = useState<number | null>(draft.aspectRatio);

  useEffect(() => {
    setRect(draft.rect);
    setAspectRatio(draft.aspectRatio);
  }, [draft]);

  function pointerPoint(event: React.PointerEvent<HTMLDivElement>) {
    const image = imageRef.current;
    if (!image) return null;
    const bounds = image.getBoundingClientRect();
    return {
      x: clamp((event.clientX - bounds.left) / bounds.width, 0, 1),
      y: clamp((event.clientY - bounds.top) / bounds.height, 0, 1)
    };
  }

  function pointInRect(point: { x: number; y: number }, target: CropRect) {
    return point.x >= target.x && point.x <= target.x + target.width && point.y >= target.y && point.y <= target.y + target.height;
  }

  function cornerAt(point: { x: number; y: number }): CropCorner | null {
    const image = imageRef.current;
    if (!image) return null;
    const bounds = image.getBoundingClientRect();
    const thresholdX = Math.max(14 / Math.max(bounds.width, 1), 0.018);
    const thresholdY = Math.max(14 / Math.max(bounds.height, 1), 0.018);
    const corners: Array<{ corner: CropCorner; x: number; y: number }> = [
      { corner: "nw", x: rect.x, y: rect.y },
      { corner: "ne", x: rect.x + rect.width, y: rect.y },
      { corner: "sw", x: rect.x, y: rect.y + rect.height },
      { corner: "se", x: rect.x + rect.width, y: rect.y + rect.height }
    ];
    return corners.find((candidate) => Math.abs(point.x - candidate.x) <= thresholdX && Math.abs(point.y - candidate.y) <= thresholdY)?.corner ?? null;
  }

  function moveRect(state: Extract<CropDragState, { kind: "move" }>, point: { x: number; y: number }): CropRect {
    const dx = point.x - state.start.x;
    const dy = point.y - state.start.y;
    return {
      ...state.startRect,
      x: clamp(state.startRect.x + dx, 0, Math.max(0, 1 - state.startRect.width)),
      y: clamp(state.startRect.y + dy, 0, Math.max(0, 1 - state.startRect.height))
    };
  }

  function resizeRect(state: Extract<CropDragState, { kind: "resize" }>, point: { x: number; y: number }): CropRect {
    const minSize = 0.02;
    const start = state.startRect;
    const growsRight = state.corner === "ne" || state.corner === "se";
    const growsDown = state.corner === "sw" || state.corner === "se";
    const anchor = {
      x: growsRight ? start.x : start.x + start.width,
      y: growsDown ? start.y : start.y + start.height
    };
    const maxWidth = growsRight ? 1 - anchor.x : anchor.x;
    const maxHeight = growsDown ? 1 - anchor.y : anchor.y;
    let width = clamp(Math.abs(point.x - anchor.x), minSize, Math.max(minSize, maxWidth));
    let height = clamp(Math.abs(point.y - anchor.y), minSize, Math.max(minSize, maxHeight));

    if (aspectRatio && naturalSize.width > 0 && naturalSize.height > 0) {
      const normalizedRatio = aspectRatio * naturalSize.height / naturalSize.width;
      if (width / Math.max(height, 0.001) > normalizedRatio) width = height * normalizedRatio;
      else height = width / normalizedRatio;
      if (width > maxWidth) {
        width = Math.max(minSize, maxWidth);
        height = width / normalizedRatio;
      }
      if (height > maxHeight) {
        height = Math.max(minSize, maxHeight);
        width = height * normalizedRatio;
      }
    }

    return {
      x: growsRight ? anchor.x : anchor.x - width,
      y: growsDown ? anchor.y : anchor.y - height,
      width,
      height
    };
  }

  function applyAspect(ratio: number | null) {
    setAspectRatio(ratio);
    if (!ratio || naturalSize.width <= 0 || naturalSize.height <= 0) return;
    const normalizedRatio = ratio * naturalSize.height / naturalSize.width;
    let width = rect.width;
    let height = width / normalizedRatio;
    if (height > 1) {
      height = rect.height;
      width = height * normalizedRatio;
    }
    setRect({
      x: clamp(rect.x + rect.width / 2 - width / 2, 0, Math.max(0, 1 - width)),
      y: clamp(rect.y + rect.height / 2 - height / 2, 0, Math.max(0, 1 - height)),
      width: clamp(width, 0.02, 1),
      height: clamp(height, 0.02, 1)
    });
  }

  function crop() {
    const image = imageRef.current;
    if (!image || naturalSize.width <= 0 || naturalSize.height <= 0) return;
    const sourceX = Math.round(rect.x * naturalSize.width);
    const sourceY = Math.round(rect.y * naturalSize.height);
    const sourceWidth = Math.max(1, Math.round(rect.width * naturalSize.width));
    const sourceHeight = Math.max(1, Math.round(rect.height * naturalSize.height));
    const canvas = document.createElement("canvas");
    canvas.width = sourceWidth;
    canvas.height = sourceHeight;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(image, sourceX, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight);
    onApply({ ...draft, rect, aspectRatio }, canvas.toDataURL("image/png"));
  }

  return (
    <div className="cropOverlay" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="cropWindow" onClick={(event) => event.stopPropagation()}>
        <header>
          <strong>{draft.title}</strong>
          <button type="button" onClick={onClose}>×</button>
        </header>
        <div className="cropBody">
          <div className="cropStage">
            <div
              className="cropFrame"
              onPointerDown={(event) => {
                const point = pointerPoint(event);
                if (!point) return;
                const corner = cornerAt(point);
                if (corner) dragStateRef.current = { kind: "resize", corner, startRect: rect };
                else if (pointInRect(point, rect)) dragStateRef.current = { kind: "move", start: point, startRect: rect };
                else return;
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                const state = dragStateRef.current;
                const point = pointerPoint(event);
                if (!state || !point) return;
                setRect(state.kind === "move" ? moveRect(state, point) : resizeRect(state, point));
              }}
              onPointerUp={() => { dragStateRef.current = null; }}
              onPointerCancel={() => { dragStateRef.current = null; }}
            >
              <img
                ref={imageRef}
                src={draft.src}
                alt=""
                draggable={false}
                onLoad={(event) => setNaturalSize({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
              />
              <div className="cropShade" style={{ clipPath: `polygon(0 0, 100% 0, 100% 100%, 0 100%, 0 ${rect.y * 100}%, ${rect.x * 100}% ${rect.y * 100}%, ${rect.x * 100}% ${(rect.y + rect.height) * 100}%, ${(rect.x + rect.width) * 100}% ${(rect.y + rect.height) * 100}%, ${(rect.x + rect.width) * 100}% ${rect.y * 100}%, 0 ${rect.y * 100}%)` }} />
              <div className="cropBox" style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }}>
                <span className="cropHandle isNorthWest" />
                <span className="cropHandle isNorthEast" />
                <span className="cropHandle isSouthWest" />
                <span className="cropHandle isSouthEast" />
              </div>
            </div>
          </div>
          <aside>
            <span>Format</span>
            <div className="cropAspectGrid">
              {cropAspectOptions.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className={option.ratio === aspectRatio ? "isSelected" : ""}
                  onClick={() => applyAspect(option.ratio)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <div className="cropReadout">
              <span>x {Math.round(rect.x * naturalSize.width)}</span>
              <span>y {Math.round(rect.y * naturalSize.height)}</span>
              <span>w {Math.round(rect.width * naturalSize.width)}</span>
              <span>h {Math.round(rect.height * naturalSize.height)}</span>
            </div>
            <button type="button" className="cropApply" onClick={crop}><Crop size={16} /> Crop</button>
          </aside>
        </div>
      </div>
    </div>
  );
}

function ImageNode({
  node,
  active,
  selected,
  collapsed,
  inputNodes,
  onPointerDown,
  onClick,
  onContextMenu,
  onContentContextMenu,
  onInputPointerDown,
  onOutputPointerDown,
  onOpenPreview,
  onOpenCorrection,
  onOpenCrop,
  onOpenDrawing,
  onUploadStackImage,
  onCaptureVideoFrame,
  videoFrameCaptureBusy,
  onVideoElement,
  onToggleCollapsed,
  onDeleteNode,
  openStack,
  onToggleStack,
  onSelectStackImage,
  onToggleStackImageSelection,
  onDragStackImage,
  onStackItemContextMenu,
  onStackItemMissingChange,
  models,
  providerFunds,
  modelSelection,
  generationFeedback,
  modelSearchOpen,
  onToggleModelSearch,
  onOpenModels,
  onSelectModel,
  onChangeRouteSettings,
  onRunGeneration,
  onSavePrompt,
  onSaveText,
  onSaveTextColor,
  onSaveTextInputMode,
  onAddTextToStack,
  onSelectTextStackItem,
  onRunTextGeneration,
  onRunTextDialogueTurn,
  onAddTextDialogueMessage,
  onRenameNode,
  toolbarActions,
  availableToolbarActions,
  runningCanvasActionId,
  onRunCanvasAction,
  onCreateNodeWithSelectedElements,
  onKeepOnlySelectedNodes
}: {
  node: EditableNodeView;
  active: boolean;
  selected: boolean;
  collapsed: boolean;
  inputNodes: InputNodeChip[];
  onPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onClick: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onContextMenu: (event: React.MouseEvent<HTMLElement>, node: NodeView) => void;
  onContentContextMenu: (event: React.MouseEvent<HTMLElement>, node: EditableNodeView, kind: "text" | "image" | "video" | "audio") => void;
  onInputPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onOutputPointerDown: (event: React.PointerEvent<HTMLElement>, node: NodeView) => void;
  onOpenPreview: (nodeId: string, index: number, title: string) => void;
  onOpenCorrection: (nodeId: string) => void;
  onOpenCrop: (nodeId: string) => void;
  onOpenDrawing: (nodeId: string) => void;
  onUploadStackImage: (nodeId: string) => void;
  onCaptureVideoFrame: (nodeId: string) => void;
  videoFrameCaptureBusy: boolean;
  onVideoElement: (nodeId: string, element: HTMLVideoElement | null) => void;
  onToggleCollapsed: (nodeId: string) => void;
  onDeleteNode: (nodeId: string) => void;
  openStack: boolean;
  onToggleStack: (nodeId: string) => void;
  onSelectStackImage: (nodeId: string, index: number) => void;
  onToggleStackImageSelection: (nodeId: string, stackItemId: string) => void;
  onDragStackImage: (event: React.PointerEvent<HTMLElement>, nodeId: string, stackItemId: string) => void;
  onStackItemContextMenu: (event: React.MouseEvent<HTMLElement>, nodeId: string, stackItemId: string) => void;
  onStackItemMissingChange: (nodeId: string, stackItemId: string, missing: boolean) => void;
  models: ModelOption[];
  providerFunds: ProviderFunds;
  modelSelection: ModelRouteSelection;
  generationFeedback?: GenerationFeedback;
  modelSearchOpen: boolean;
  onToggleModelSearch: (nodeId: string) => void;
  onOpenModels: () => void;
  onSelectModel: (nodeId: string, selection: ModelRouteSelection) => void;
  onChangeRouteSettings: (nodeId: string, selection: ModelRouteSelection) => void;
  onRunGeneration: (nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string, parameters?: ImageGenerationParameters) => void;
  onSavePrompt: (nodeId: string, prompt: string) => void;
  onSaveText: (nodeId: string, text: string) => void;
  onSaveTextColor: (nodeId: string, color: string) => void;
  onSaveTextInputMode: (nodeId: string, inputMode: "text" | "dialogue") => void;
  onAddTextToStack: (nodeId: string, text: string) => void;
  onSelectTextStackItem: (nodeId: string, stackItemId: string | null) => void;
  onRunTextGeneration: (nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string) => void;
  onRunTextDialogueTurn: (nodeId: string, selection: ModelRouteSelection, availableExecutionProviders: string[], prompt: string, inputNodeIds?: string[], maxImageInputs?: number, imageReferenceSyntax?: string) => Promise<boolean>;
  onAddTextDialogueMessage: (nodeId: string, content: string, inputNodeIds?: string[]) => void;
  onRenameNode: (nodeId: string, title: string) => void;
  toolbarActions: NodeToolbarActionId[];
  availableToolbarActions: NodeToolbarAction[];
  runningCanvasActionId: string | null;
  onRunCanvasAction: (nodeId: string, actionId: string, point: { x: number; y: number; width: number; height: number }) => void;
  onCreateNodeWithSelectedElements: () => void;
  onKeepOnlySelectedNodes: () => void;
}) {
  const previewUrl = node.previewUrl ? `${apiBase}${node.previewUrl}?v=${encodeURIComponent(node.activeStackItem?.id ?? node.manifest.id)}` : "";
  const isVideoNode = node.manifest.type === "video";
  const isAudioNode = node.manifest.type === "audio";
  const mediaLabel = isVideoNode ? "Video" : isAudioNode ? "Audio" : "Image";
  const mediaKind = isVideoNode ? "video" : isAudioNode ? "audio" : "image";
  const stackCount = node.manifest.type === "text" ? (node as TextNodeView).stack.length : node.manifest.stack.length;
  const activeIndex = node.manifest.type !== "text" && stackCount ? node.manifest.activeStackIndex + 1 : 0;
  const [prompt, setPrompt] = useState(node.manifest.type === "text" ? "" : node.manifest.currentPrompt ?? "");
  const [draftText, setDraftText] = useState(node.manifest.type === "text" ? node.manifest.text : "");
  const wasActive = useRef(active);
  const [modelQuery, setModelQuery] = useState("");
  const [orderedInputNodes, setOrderedInputNodes] = useState(inputNodes);
  const [parametersOpen, setParametersOpen] = useState(false);
  const generationParametersRef = useRef<HTMLDivElement | null>(null);
  const [routeSettingsOpen, setRouteSettingsOpen] = useState(false);
  const [promptInsertRequest, setPromptInsertRequest] = useState<{ token: string; sequence: number } | null>(null);
  const promptInsertSequence = useRef(0);
  const textBaseHeight = node.manifest.type === "text" ? Math.min(node.canvas.height, textNodeBaseHeight) : node.canvas.height;
  const canvasActionBusy = Boolean(runningCanvasActionId);
  const hasImageInput = inputNodes.some((input) => input.type === "image") || (node.manifest.type === "image" && node.manifest.stack.length > 0);
  const compatibleModels = modelsCompatibleWithNodeInputs(models, node.manifest.type as ContentKind, hasImageInput);
  const displayModels = mergeModelsForDisplay(compatibleModels);
  const selectedDisplayModel = displayModels.find((entry) =>
    entry.routes.some((route) => route.id === modelSelection.modelId && (modelSelection.executionProvider === "auto" || route.providerId === modelSelection.executionProvider))
  ) ?? displayModels.find((entry) => modelDisplayId(entry.model) === modelSelection.modelId);
  const selectedRoutes = selectedDisplayModel?.routes ?? [];
  const selectedModel: ModelOption = resolveProviderRoute(selectedRoutes, modelSelection.executionProvider, providerFunds, Date.now(), providerFundsTtlMs) ?? compatibleModels[0] ?? {
    id: "",
    title: "Select model",
    providerId: "none",
    contentKinds: [node.manifest.type === "text" ? "text" : isVideoNode ? "video" : isAudioNode ? "audio" : "image"],
    accepts: ["text"],
    produces: [node.manifest.type === "text" ? "text" : isVideoNode ? "video" : isAudioNode ? "audio" : "image"],
    capabilities: [],
    isAvailable: false
  };
  const effectiveSelection: ModelRouteSelection = selectedModel.id && selectedModel.id !== modelSelection.modelId
    ? selectedDisplayModel
      ? { ...modelSelection, modelId: selectedModel.id }
      : { modelId: selectedModel.id, executionProvider: "auto", fallbackAllowed: true }
    : modelSelection;
  const normalizedModelQuery = modelQuery.toLowerCase();
  const visibleModels = displayModels.filter(({ model, providers, routes }) =>
    model.title.toLowerCase().includes(normalizedModelQuery)
    || model.id.toLowerCase().includes(normalizedModelQuery)
    || modelDisplayId(model).toLowerCase().includes(normalizedModelQuery)
    || providers.some((provider) => provider.toLowerCase().includes(normalizedModelQuery) || providerDisplayName(provider).toLowerCase().includes(normalizedModelQuery))
    || routes.some((route) => route.title.toLowerCase().includes(normalizedModelQuery) || route.id.toLowerCase().includes(normalizedModelQuery))
  );
  const selectedModelLogo = modelLogoForOption(selectedModel);
  const orderedExecutionProviders = [selectedModel.providerId, ...selectedRoutes.map((route) => route.providerId).filter((providerId) => providerId !== selectedModel.providerId)];
  const selectedModelKey = `${selectedModel.id}:${effectiveSelection.executionProvider}`;
  const parameterDefinitions = normalizeGenerationParameterDefinitions(selectedModel.generationParameters ?? []);
  const basicParameterDefinitions = parameterDefinitions.filter((definition) => !definition.advanced);
  const advancedParameterDefinitions = parameterDefinitions.filter((definition) => definition.advanced);
  const imageInputs = orderedInputNodes.filter((input) => input.type === "image");
  const inputAspectRatio = node.manifest.type === "text" ? undefined : aspectRatioFromInputs(orderedInputNodes) ?? "16:9";
  const [generationParameters, setGenerationParameters] = useState<ImageGenerationParameters>(() => defaultGenerationParametersForNode(selectedModel, parameterDefinitions, inputAspectRatio));
  const parameterSummary = generationParameterSummary(parameterDefinitions, generationParameters);
  const durationGuidance = modelDurationGuidance(selectedModel, generationParameters);
  const maxImageInputs = modelImageInputLimit(selectedModel);
  const activeInputNodes = orderedInputNodes.filter((input) => !inputChipInactive(input, imageInputs, maxImageInputs));
  const aspectRatioLockedToInput = modelAspectRatioLockedToInput(selectedModel, activeInputNodes.some((input) => input.type === "image"));
  useEffect(() => {
    setOrderedInputNodes((current) => {
      const byId = new Map(inputNodes.map((input) => [input.id, input]));
      return [...current.filter((input) => byId.has(input.id)).map((input) => byId.get(input.id)!), ...inputNodes.filter((input) => !current.some((existing) => existing.id === input.id))];
    });
  }, [inputNodes]);
  useEffect(() => {
    setGenerationParameters(defaultGenerationParametersForNode(selectedModel, parameterDefinitions, inputAspectRatio));
    setParametersOpen(false);
  }, [selectedModelKey, inputAspectRatio]);
  useEffect(() => {
    if (!parametersOpen) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && generationParametersRef.current?.contains(target)) return;
      setParametersOpen(false);
    };
    window.addEventListener("pointerdown", closeOnOutsidePointerDown, true);
    return () => window.removeEventListener("pointerdown", closeOnOutsidePointerDown, true);
  }, [parametersOpen]);
  useEffect(() => {
    if (node.manifest.type === "text") setDraftText(node.manifest.text);
  }, [node.manifest.id, node.manifest.type === "text" ? node.manifest.text : ""]);
  useEffect(() => {
    const textNode = node.manifest.type === "text" ? node as TextNodeView : null;
    if (wasActive.current && !active && textNode?.manifest.variant === "note" && draftText !== textNode.manifest.text) {
      onSaveText(textNode.manifest.id, draftText);
    }
    wasActive.current = active;
  }, [active]);

  function insertInputToken(input: InputNodeChip) {
    if (inputChipInactive(input, imageInputs, maxImageInputs)) return;
    const token = `[[${input.type === "text" ? "text" : input.type === "video" ? "video" : input.type === "audio" ? "audio" : "image"}:${input.id}]]`;
    promptInsertSequence.current += 1;
    setPromptInsertRequest({ token, sequence: promptInsertSequence.current });
  }

  function moveInputChip(draggedId: string, beforeId: string) {
    if (draggedId === beforeId) return;
    setOrderedInputNodes((current) => {
      const dragged = current.find((input) => input.id === draggedId);
      if (!dragged) return current;
      const rest = current.filter((input) => input.id !== draggedId);
      const targetIndex = rest.findIndex((input) => input.id === beforeId);
      if (targetIndex < 0) return [...rest, dragged];
      return [...rest.slice(0, targetIndex), dragged, ...rest.slice(targetIndex)];
    });
  }

  const configuredToolbarActions = node.manifest.type === "video" && !toolbarActions.includes("captureFrame")
    ? [...toolbarActions, "captureFrame"]
    : toolbarActions;
  const visibleToolbarActions = configuredToolbarActions
    .filter((actionId, index, list) => list.indexOf(actionId) === index)
    .filter((actionId) => nodeToolbarActionSupported(actionId, node.manifest.type, availableToolbarActions));

  function toolbarActionButton(actionId: NodeToolbarActionId) {
    const canvasActionId = canvasActionIdFromToolbarId(actionId);
    if (canvasActionId) {
      const action = availableToolbarActions.find((candidate) => candidate.id === actionId);
      if (!action?.canvasAction) return null;
      const running = runningCanvasActionId === canvasActionId;
      return (
        <button
          key={actionId}
          type="button"
          aria-label={action.label}
          title={action.label}
          disabled={running}
          onClick={() => onRunCanvasAction(node.manifest.id, canvasActionId, {
            x: node.canvas.x + node.canvas.width + imageNodeWidth / 2 + 84,
            y: node.canvas.y + nodeTitleHeight + node.canvas.height / 2,
            width: imageNodeWidth,
            height: imageNodeHeight
          })}
        >
          {running ? <BusyGears /> : <NodeToolbarActionIcon action={action} />}
        </button>
      );
    }
    if (actionId === "download") {
      if (!previewUrl || node.manifest.type === "text") return null;
      return <button key={actionId} type="button" aria-label={`Download ${mediaKind}`} title="Download" onClick={() => void downloadPreview(previewUrl, node.manifest.title)}><Download size={16} /></button>;
    }
    if (actionId === "crop") {
      if (!previewUrl || node.manifest.type !== "image") return null;
      return <button key={actionId} type="button" aria-label="Crop image" title="Crop" onClick={() => void onOpenCrop(node.manifest.id)}><Crop size={16} /></button>;
    }
    if (actionId === "adjust") {
      if (!previewUrl || node.manifest.type !== "image") return null;
      return <button key={actionId} type="button" aria-label="Adjust image" title="Adjust" onClick={() => onOpenCorrection(node.manifest.id)}><SlidersHorizontal size={16} /></button>;
    }
    if (actionId === "draw") {
      if (!previewUrl || node.manifest.type !== "image") return null;
      return <button key={actionId} type="button" aria-label="Draw on image" title="Draw" onClick={() => onOpenDrawing(node.manifest.id)}><Brush size={16} /></button>;
    }
    if (actionId === "expand") {
      if (!previewUrl || node.manifest.type === "text" || node.manifest.type === "audio") return null;
      const mediaNodeForToolbar = node as ImageNodeView | VideoNodeView;
      return <button key={actionId} type="button" aria-label={`Expand ${mediaKind}`} title="Expand" onClick={() => onOpenPreview(mediaNodeForToolbar.manifest.id, mediaNodeForToolbar.manifest.activeStackIndex, mediaNodeForToolbar.manifest.title)}><Expand size={16} /></button>;
    }
    if (actionId === "upload") {
      if (node.manifest.type === "text") return null;
      return <button key={actionId} type="button" aria-label={`Upload ${mediaKind} to stack`} title="Upload" onClick={() => onUploadStackImage(node.manifest.id)}><ImagePlus size={16} /></button>;
    }
    if (actionId === "stack") {
      return (
        <button key={actionId} type="button" aria-label="Stack" title="Stack" onClick={() => onToggleStack(node.manifest.id)}>
          <Layers3 size={15} />
          <span className="nodeToolbarBadge">{stackCount || 0}</span>
        </button>
      );
    }
    if (actionId === "captureFrame") {
      if (!previewUrl || node.manifest.type !== "video") return null;
      return (
        <button key={actionId} type="button" aria-label="Create frame" title="Create frame" disabled={videoFrameCaptureBusy} onClick={() => onCaptureVideoFrame(node.manifest.id)}>
          {videoFrameCaptureBusy ? <BusyGears /> : <Camera size={16} />}
        </button>
      );
    }
    if (actionId === "collectSelected") {
      return <button key={actionId} type="button" aria-label="Create node with selected" title="Create node with selected" onClick={onCreateNodeWithSelectedElements}><Package size={16} /></button>;
    }
    if (actionId === "keepSelected") {
      return <button key={actionId} type="button" aria-label="Keep only selected" title="Keep only selected" onClick={onKeepOnlySelectedNodes}><Filter size={16} /></button>;
    }
    if (actionId === "delete") {
      return <button key={actionId} type="button" aria-label="Delete node" title="Delete node" onClick={() => onDeleteNode(node.manifest.id)}><Trash2 size={16} /></button>;
    }
    return <button key={actionId} type="button" aria-label="Collapse node" title="Collapse" onClick={() => onToggleCollapsed(node.manifest.id)}><Minimize2 size={16} /></button>;
  }

  function activeNodeToolbar() {
    const buttons = visibleToolbarActions.map((actionId) => toolbarActionButton(actionId)).filter(Boolean);
    return buttons.length ? <div className="nodeToolbar" onPointerDown={(event) => event.stopPropagation()}>{buttons}</div> : null;
  }

  if (collapsed) {
    const isTextNode = node.manifest.type === "text";
    const isNoteNode = isTextNode && (node as TextNodeView).manifest.variant === "note";
    const collapsedStackLabel = stackCount ? (isTextNode ? `${stackCount}` : `${activeIndex || 1}/${stackCount}`) : "0";
    const portCenterY = node.canvas.y + nodeTitleHeight + (isTextNode ? textBaseHeight : node.canvas.height) / 2;
    const collapsedHeight = isAudioNode && previewUrl ? collapsedAudioNodeHeight : collapsedNodeHeight;
    const collapsedAudioStackItem = isAudioNode ? (node as AudioNodeView).activeStackItem : null;
    return (
      <article
        className={`${isTextNode ? "textNode" : "imageNode"} isCollapsed${isNoteNode ? " collapsedNoteNode" : ""}${active ? " isActive" : ""}${selected ? " isSelected" : ""}`}
        style={{
          "--image-height": `${collapsedHeight}px`,
          transform: `translate(${node.canvas.x}px, ${portCenterY - collapsedHeight / 2}px)`,
          width: Math.max(node.canvas.width, collapsedNodeWidth),
          height: collapsedHeight
        } as React.CSSProperties}
        onPointerDown={(event) => onPointerDown(event, node)}
        onClick={(event) => onClick(event, node)}
        onContextMenu={(event) => onContextMenu(event, node)}
      >
        <div
          className={`collapsedNodeStrip${isNoteNode ? " collapsedNoteStrip" : ""}${isAudioNode && previewUrl ? ` collapsedAudioStrip${collapsedAudioStackItem?.coverUrl ? " hasCover" : ""}` : ""}`}
          style={isAudioNode && previewUrl ? audioCoverStyle(collapsedAudioStackItem) : undefined}
        >
          {generationFeedback?.busy || canvasActionBusy ? (
            <span className="nodeBusyGears" aria-label="Generating">
              <Cog size={12} className="nodeBusyGearLarge" />
              <Cog size={9} className="nodeBusyGearSmall" />
            </span>
          ) : isAudioNode && previewUrl ? (
            <audio
              className="collapsedAudioPlayer"
              src={previewUrl}
              controls
              preload="metadata"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            />
          ) : (
            <span className="collapsedNodeThumb">
              {previewUrl ? isVideoNode ? (
                <video src={previewUrl} muted preload="metadata" />
              ) : isAudioNode ? (
                <Music size={15} />
              ) : (
                <img src={previewUrl} alt="" />
              ) : isNoteNode ? <FileText size={15} /> : isTextNode ? <span className="collapsedNodeTextIcon">T</span> : isVideoNode ? <Video size={15} /> : isAudioNode ? <Music size={15} /> : <ImageIcon size={15} />}
            </span>
          )}
          {!(isAudioNode && previewUrl) && (
            <>
              <span className="collapsedNodeTitle">{node.manifest.title || (isTextNode ? "Text" : mediaLabel)}</span>
              {!isNoteNode ? <span className="collapsedNodeCount">{collapsedStackLabel}</span> : null}
            </>
          )}
          <button
            className="nodeCollapseButton"
            type="button"
            aria-label="Expand node"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapsed(node.manifest.id);
            }}
          >
            <Maximize2 size={13} />
          </button>
        </div>
        {!isNoteNode ? (
          <>
            <div className="nodeHandleLine nodeHandleLineInput" />
            <div className="nodeHandleLine nodeHandleLineOutput" />
            <div className="nodeHandle nodeHandleInput" title="Input" data-node-input-id={node.canvas.id} onPointerDown={(event) => onInputPointerDown(event, node)} />
            <div className="nodeHandle nodeHandleOutput" title="Output" data-node-output-id={node.canvas.id} onPointerDown={(event) => onOutputPointerDown(event, node)} />
          </>
        ) : null}
      </article>
    );
  }
  if (node.manifest.type === "text") {
    const textNode = node as TextNodeView;
    if (textNode.manifest.variant === "note") {
      return (
        <article
          className={`textNode noteNode${active ? " isActive" : ""}${selected ? " isSelected" : ""}`}
          style={{
            "--image-height": `${textBaseHeight}px`,
            transform: `translate(${node.canvas.x}px, ${node.canvas.y}px)`,
            width: node.canvas.width,
            height: textBaseHeight + nodeTitleHeight
          } as React.CSSProperties}
          onPointerDown={(event) => onPointerDown(event, node)}
          onClick={(event) => onClick(event, node)}
          onContextMenu={(event) => onContextMenu(event, node)}
        >
          {active ? activeNodeToolbar() : null}
          <div className="nodeTitle noteNodeTitle">
            {active ? (
              <input
                defaultValue={node.manifest.title}
                aria-label="Note title"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onBlur={(event) => onRenameNode(node.manifest.id, event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }}
              />
            ) : <span>{node.manifest.title || "Note"}</span>}
            <button
              className="nodeCollapseButton"
              type="button"
              aria-label="Collapse note"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onToggleCollapsed(node.manifest.id);
              }}
            >
              <Minimize2 size={13} />
            </button>
          </div>
          <div className="noteNodePaper">
            {active ? (
              <textarea
                autoFocus
                value={draftText}
                aria-label="Note text"
                placeholder="Write a note..."
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                onChange={(event) => setDraftText(event.currentTarget.value)}
                onBlur={() => onSaveText(node.manifest.id, draftText)}
              />
            ) : (
              <div className="noteNodeText" data-canvas-wheel-scroll>
                {draftText ? renderNoteLinks(draftText) : <span className="noteNodePlaceholder">Empty note</span>}
              </div>
            )}
          </div>
        </article>
      );
    }
    const inputMode = textNode.manifest.inputMode ?? "text";
    const textStackIsEmpty = textNode.stack.length === 0;
    const unsavedDraftText = draftText.trim();
    const outputText = textStackIsEmpty ? draftText : textNode.outputText;
    return (
      <article
        className={`textNode${active ? " isActive" : ""}${selected ? " isSelected" : ""}`}
        style={{
          "--image-height": `${textBaseHeight}px`,
          transform: `translate(${node.canvas.x}px, ${node.canvas.y}px)`,
          width: node.canvas.width,
          height: textBaseHeight + nodeTitleHeight
        } as React.CSSProperties}
        onPointerDown={(event) => onPointerDown(event, node)}
        onClick={(event) => onClick(event, node)}
        onContextMenu={(event) => onContextMenu(event, node)}
      >
        {active ? activeNodeToolbar() : null}
        <div className="nodeTitle textNodeTitle">
          {active ? (
            <input
              defaultValue={node.manifest.title}
              aria-label="Node title"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
              onBlur={(event) => onRenameNode(node.manifest.id, event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
            />
          ) : <span>{node.manifest.title || "Text"}</span>}
          {active ? (
            <div className="textInputModeSwitch" style={{ display: "inline-flex", gap: 2, padding: 2, border: "1px solid var(--line)", borderRadius: 7, pointerEvents: "auto" }} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
              <button type="button" className={inputMode === "text" ? "isSelected" : ""} style={{ width: 24, height: 22, color: inputMode === "text" ? "var(--accent)" : "var(--muted)" }} aria-label="Text input mode" onClick={() => onSaveTextInputMode(node.manifest.id, "text")}><Type size={13} /></button>
              <button type="button" className={inputMode === "dialogue" ? "isSelected" : ""} style={{ width: 24, height: 22, color: inputMode === "dialogue" ? "var(--accent)" : "var(--muted)" }} aria-label="Dialogue input mode" onClick={() => onSaveTextInputMode(node.manifest.id, "dialogue")}><MessageSquare size={13} /></button>
            </div>
          ) : null}
          <button
            className="nodeCollapseButton"
            type="button"
            aria-label="Collapse node"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onToggleCollapsed(node.manifest.id);
            }}
          >
            <Minimize2 size={13} />
          </button>
        </div>
        <div className="nodeHandleLine nodeHandleLineInput" />
        <div className="nodeHandleLine nodeHandleLineOutput" />
        <div className="nodeHandle nodeHandleInput" title="Input" data-node-input-id={node.canvas.id} onPointerDown={(event) => onInputPointerDown(event, node)} />
        <div className="nodeHandle nodeHandleOutput" title="Output" data-node-output-id={node.canvas.id} onPointerDown={(event) => onOutputPointerDown(event, node)} />
        <div className={`textNodePreview textColor-${node.manifest.color ?? "mint"}`} onContextMenu={(event) => onContentContextMenu(event, node, "text")}>
          <small className="textOutputLabel">Output text</small>
          <div className="textNodeOutput" data-canvas-wheel-scroll>{outputText || "No text selected"}</div>
          {textStackIsEmpty && unsavedDraftText ? <small className="textStackDraftNotice">Input field, not saved in stack</small> : null}
          {active ? (
            <>
              <button
                className="stackMenu textStackMenu"
                type="button"
                aria-label="Text stack"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleStack(node.manifest.id);
                }}
              >
                {stackCount || 0}
              </button>
              {openStack ? (
                <div className="textStackBoard" data-canvas-wheel-scroll onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
                  {textNode.stack.length ? textNode.stack.map((item) => {
                    const isMarked = textNode.manifest.selectedStackItemIds?.includes(item.id);
                    return (
                      <div key={item.id} className={`textStackBoardItem${isMarked ? " isMarked" : ""}`}>
                        <button
                          type="button"
                          className={item.id === textNode.manifest.selectedStackItemId ? "isActive" : ""}
                          onPointerDown={(event) => onDragStackImage(event, node.manifest.id, item.id)}
                          onClick={() => onSelectTextStackItem(node.manifest.id, item.id)}
                          onContextMenu={(event) => onStackItemContextMenu(event, node.manifest.id, item.id)}
                        >
                          {item.previewFile ? <img src={`${apiBase}/api/libraries/current/text-nodes/${encodeURIComponent(node.manifest.id)}/stack/${encodeURIComponent(item.id)}/preview`} alt="" /> : null}
                          <strong>{item.title}</strong>
                          <span>{item.text}</span>
                        </button>
                        <button
                          type="button"
                          className="stackSelectionToggle"
                          aria-label={isMarked ? "Remove text selection" : "Mark text as selected"}
                          aria-pressed={Boolean(isMarked)}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            onToggleStackImageSelection(node.manifest.id, item.id);
                          }}
                        >
                          {isMarked ? <Check size={12} strokeWidth={3} /> : null}
                        </button>
                      </div>
                    );
                  }) : (
                    <div className="textStackDraftFallback">
                      <strong>Input field</strong>
                      <span>{unsavedDraftText || "Empty stack"}</span>
                      {unsavedDraftText ? <small>Not saved in stack</small> : null}
                    </div>
                  )}
                </div>
              ) : null}
              <div className="textColorSwatches" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
                {["mint", "violet", "amber", "rose"].map((color) => (
                  <button
                    key={color}
                    type="button"
                    className={`textSwatch textSwatch-${color}${textNode.manifest.color === color ? " isSelected" : ""}`}
                    aria-label={`Set ${color} color`}
                    onClick={() => onSaveTextColor(node.manifest.id, color)}
                  />
                ))}
              </div>
            </>
          ) : null}
        </div>
        {active ? inputMode === "dialogue" ? (
          <DialogueEditor
            node={textNode}
            inputNodes={orderedInputNodes}
            imageInputs={imageInputs}
            maxImageInputs={maxImageInputs}
            selectedModel={selectedModel}
            selectedModelLogo={selectedModelLogo}
            selectedRoutes={selectedRoutes}
            effectiveSelection={effectiveSelection}
            visibleModels={visibleModels}
            modelQuery={modelQuery}
            setModelQuery={setModelQuery}
            modelSearchOpen={modelSearchOpen}
            generationFeedback={generationFeedback}
            promptInsertRequest={promptInsertRequest}
            onInsertRequestHandled={() => setPromptInsertRequest(null)}
            onInsertInput={insertInputToken}
            onMoveInputChip={moveInputChip}
            onOpenInputPreview={(input) => input.type === "image" && onOpenPreview(input.id, input.activeStackIndex ?? 0, input.title)}
            onToggleModelSearch={onToggleModelSearch}
            onOpenModels={onOpenModels}
            onSelectModel={onSelectModel}
            onChangeRouteSettings={onChangeRouteSettings}
            onRunTurn={(promptValue) => onRunTextDialogueTurn(node.manifest.id, effectiveSelection, orderedExecutionProviders, promptValue, activeInputNodes.map((input) => input.id), maxImageInputs, selectedModel.imageReferenceSyntax)}
            onAddNote={(promptValue) => onAddTextDialogueMessage(node.manifest.id, promptValue, activeInputNodes.map((input) => input.id))}
            onAddTextToStack={(text) => onAddTextToStack(node.manifest.id, text)}
          />
        ) : (
          <footer className="promptPanel textPromptPanel" onPointerDown={(event) => event.stopPropagation()}>
            <div className="inputChips">
              {orderedInputNodes.length ? orderedInputNodes.map((input) => {
                const inactive = inputChipInactive(input, imageInputs, maxImageInputs);
                return (
                  <button
                    type="button"
                    className={`inputChip${input.type === "text" ? ` textColor-${input.color ?? "mint"}` : ""}${inactive ? " isInactive" : ""}`}
                    style={input.type === "text" ? inputTextChipStyle(input) : undefined}
                    key={input.id}
                    draggable
                    title={inactive ? "Model image input limit exceeded" : `Insert ${input.title} into prompt`}
                    onDragStart={(event) => event.dataTransfer.setData("text/snarkroute-input-node", input.id)}
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault();
                      moveInputChip(event.dataTransfer.getData("text/snarkroute-input-node"), input.id);
                    }}
                    onClick={() => insertInputToken(input)}
                  >
                    <InputChipThumb input={input} />
                  </button>
                );
              }) : <span className="inputChip isEmpty">No inputs</span>}
            </div>
            <div className="textPromptEditor">
              <PromptComposer
                value={draftText}
                inputNodes={orderedInputNodes}
                maxImageInputs={maxImageInputs}
                insertRequest={promptInsertRequest}
                onInsertRequestHandled={() => setPromptInsertRequest(null)}
                onOpenInputPreview={(input) => input.type === "image" && onOpenPreview(input.id, input.activeStackIndex ?? 0, input.title)}
                onChange={setDraftText}
                onBlur={() => onSaveText(node.manifest.id, draftText)}
              />
              <button
                type="button"
                className="textAddStackButton"
                aria-label="Add text to stack"
                disabled={!draftText.trim()}
                onClick={() => onAddTextToStack(node.manifest.id, draftText)}
              >
                <Save size={16} />
              </button>
            </div>
            <div className="promptMeta">
              <div className="modelPicker">
                <button
                  type="button"
                  className="modelPickerButton"
                  aria-label={`Choose text model: ${selectedModel.title}`}
                  title={selectedModel.title}
                  disabled={!selectedModel.id}
                  onClick={() => onToggleModelSearch(node.manifest.id)}
                >
                  <ModelLogoImage logo={selectedModelLogo} />
                </button>
                {modelSearchOpen ? (
                  <div className="modelMenu" onPointerDown={(event) => event.stopPropagation()}>
                    <input value={modelQuery} placeholder="Search model" onChange={(event) => setModelQuery(event.currentTarget.value)} />
                    <div className="modelMenuList" data-canvas-wheel-scroll>
                      {visibleModels.map(({ model, providers }) => (
                        <button key={model.id} type="button" onClick={() => onSelectModel(node.manifest.id, { modelId: model.id, executionProvider: model.providerId, fallbackAllowed: true })}>
                          <ModelLogoImage logo={modelLogoForOption(model)} />
                          <span><strong>{model.title}</strong><small>{modelDisplayId(model)}{providers.length > 1 ? ` - ${providers.map(providerDisplayName).join(", ")}` : ""}</small>{model.fundsWarning ? <small className="fundsWarning">{model.fundsWarning}</small> : null}</span>
                        </button>
                      ))}
                      {visibleModels.length === 0 ? (
                        <div className="modelMenuEmpty">
                          <span>Нет подключённых текстовых моделей</span>
                          <button type="button" onClick={onOpenModels}>Открыть панель моделей</button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>
              <div className="routeSettings">
                <button type="button" className="routeSettingsButton" aria-label={`Execution route for ${selectedModel.title}`} aria-expanded={routeSettingsOpen} disabled={!selectedModel.id} onClick={() => setRouteSettingsOpen((current) => !current)}>
                  <Wrench size={13} />
                </button>
                {routeSettingsOpen ? (
                  <div className="routeSettingsMenu" onPointerDown={(event) => event.stopPropagation()}>
                    <strong>{selectedModel.title}</strong>
                    <small className="routeModelId">{modelDisplayId(selectedModel)}</small>
                    <label>
                      Run via
                      <select value={effectiveSelection.executionProvider} onChange={(event) => onChangeRouteSettings(node.manifest.id, modelRouteSelectionForProvider(effectiveSelection, selectedRoutes, event.currentTarget.value))}>
                        <option value="auto">Auto</option>
                        {selectedRoutes.map((route) => <option key={route.providerId} value={route.providerId}>{executionRouteDisplayName(route.providerId)}</option>)}
                      </select>
                    </label>
                    <label className="fallbackSetting">
                      <input type="checkbox" checked={effectiveSelection.fallbackAllowed} onChange={(event) => onChangeRouteSettings(node.manifest.id, { ...effectiveSelection, fallbackAllowed: event.currentTarget.checked })} />
                      Fallback allowed
                    </label>
                  </div>
                ) : null}
              </div>
              {selectedModel.fundsWarning ? <span className="fundsWarning" title={selectedModel.fundsWarning}>{selectedModel.fundsWarning}</span> : null}
              {generationFeedback ? <span className={generationFeedback.error ? "generationStatus isError" : "generationStatus"} title={generationFeedback.message}>{generationFeedback.message}</span> : null}
              <button
                type="button"
                aria-label="Run"
                disabled={!draftText.trim() || !selectedModel.id || generationFeedback?.busy}
                onClick={() => {
                  setRouteSettingsOpen(false);
                  onRunTextGeneration(node.manifest.id, effectiveSelection, orderedExecutionProviders, draftText, activeInputNodes.map((input) => input.id), maxImageInputs, selectedModel.imageReferenceSyntax);
                }}
              >
                {generationFeedback?.busy ? <BusyGears /> : <ArrowUp size={16} />}
              </button>
            </div>
          </footer>
        ) : null}
      </article>
    );
  }
  const mediaNode = node as ImageNodeView | VideoNodeView | AudioNodeView;
  return (
    <article
      className={`imageNode${isVideoNode ? " videoNode" : ""}${isAudioNode ? " audioNode" : ""}${active ? " isActive" : ""}${selected ? " isSelected" : ""}`}
      style={{
        "--image-height": `${node.canvas.height}px`,
        transform: `translate(${node.canvas.x}px, ${node.canvas.y}px)`,
        width: node.canvas.width,
        height: active ? node.canvas.height + nodeTitleHeight + activePromptHeight : node.canvas.height + nodeTitleHeight + passiveFooterHeight
      } as React.CSSProperties}
      onPointerDown={(event) => onPointerDown(event, node)}
      onClick={(event) => onClick(event, node)}
      onContextMenu={(event) => onContextMenu(event, node)}
    >
      {active ? activeNodeToolbar() : null}
      <div className="nodeTitle">
        {generationFeedback?.busy || canvasActionBusy ? (
          <span className="nodeBusyGears" aria-label="Generating">
            <Cog size={12} className="nodeBusyGearLarge" />
            <Cog size={9} className="nodeBusyGearSmall" />
          </span>
        ) : isVideoNode ? <Video size={15} /> : isAudioNode ? <Music size={15} /> : <ImageIcon size={15} />}
        {active ? (
          <input
            defaultValue={node.manifest.title}
            aria-label="Node title"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            onBlur={(event) => onRenameNode(node.manifest.id, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
          />
        ) : <span>{node.manifest.title || mediaLabel}</span>}
        <button
          className="nodeCollapseButton"
          type="button"
          aria-label="Collapse node"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            onToggleCollapsed(node.manifest.id);
          }}
        >
          <Minimize2 size={13} />
        </button>
      </div>
      <div className="nodeHandleLine nodeHandleLineInput" />
      <div className="nodeHandleLine nodeHandleLineOutput" />
      <div className="nodeHandle nodeHandleInput" title="Input" data-node-input-id={node.canvas.id} onPointerDown={(event) => onInputPointerDown(event, node)} />
      <div className="nodeHandle nodeHandleOutput" title="Output" data-node-output-id={node.canvas.id} onPointerDown={(event) => onOutputPointerDown(event, node)} />
      <div className="imagePreview" onContextMenu={(event) => onContentContextMenu(event, node, mediaKind)}>
        {previewUrl ? isVideoNode ? <VideoNodePlayer src={previewUrl} nodeId={node.manifest.id} onVideoElement={onVideoElement} /> : isAudioNode ? <div className={`audioPreview${mediaNode.activeStackItem?.coverUrl ? " hasCover" : ""}`} style={audioCoverStyle(mediaNode.activeStackItem)}><Music size={42} /><audio src={previewUrl} controls preload="metadata" onPointerDown={(event) => event.stopPropagation()} /></div> : <img src={previewUrl} alt={node.manifest.title} draggable={false} /> : (
          <div className="emptyNodePreview">
            {isVideoNode ? <Video size={32} /> : isAudioNode ? <Music size={32} /> : <ImageIcon size={32} />}
          </div>
        )}
        {previewUrl && !isVideoNode ? (
          <button
            className="imagePreviewExpandHotspot"
            type="button"
            aria-label="Expand image"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onOpenPreview(mediaNode.manifest.id, mediaNode.manifest.activeStackIndex, mediaNode.manifest.title);
            }}
          >
            <Expand size={18} />
          </button>
        ) : null}
        {active && (
          <button
            className="uploadStackButton"
            type="button"
            aria-label={`Upload ${mediaKind} to stack`}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation();
              onUploadStackImage(node.manifest.id);
            }}
          >
            <ImagePlus size={16} />
          </button>
        )}
        {active && (
          <>
            <button
              className="stackMenu"
              type="button"
              aria-label="Stack"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                onToggleStack(node.manifest.id);
              }}
            >
              {stackCount || 0}
            </button>
            {openStack && (
              <div className="stackBoard" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
                {mediaNode.manifest.stack.length ? mediaNode.manifest.stack.map((item, index) => {
                  const isMarked = mediaNode.manifest.selectedStackItemIds?.includes(item.id);
                  return (
                    <div
                      key={item.id}
                      className={`stackBoardItem${index === mediaNode.manifest.activeStackIndex ? " isActive" : ""}${isMarked ? " isMarked" : ""}`}
                      onContextMenu={(event) => onStackItemContextMenu(event, node.manifest.id, item.id)}
                    >
                      <button type="button" className="stackItemButton" onPointerDown={(event) => onDragStackImage(event, node.manifest.id, item.id)} onClick={() => onSelectStackImage(node.manifest.id, index)}>
                        {isVideoNode ? <video draggable={false} src={stackMediaUrl(mediaNode.manifest.type, mediaNode.manifest.id, item.id)} preload="metadata" /> : isAudioNode ? <span className={`audioStackThumb${item.coverUrl ? " hasCover" : ""}`} style={audioCoverStyle(item)}><Music size={18} /></span> : (
                          <img
                            draggable={false}
                            src={stackMediaUrl(mediaNode.manifest.type, mediaNode.manifest.id, item.id)}
                            alt=""
                            onError={() => onStackItemMissingChange(mediaNode.manifest.id, item.id, true)}
                            onLoad={() => onStackItemMissingChange(mediaNode.manifest.id, item.id, false)}
                          />
                        )}
                      </button>
                      <button
                        type="button"
                        className="stackSelectionToggle"
                        aria-label={isMarked ? `Remove ${mediaNode.manifest.type} selection` : `Mark ${mediaNode.manifest.type} as selected`}
                        aria-pressed={Boolean(isMarked)}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggleStackImageSelection(mediaNode.manifest.id, item.id);
                        }}
                      >
                        {isMarked ? <Check size={12} strokeWidth={3} /> : null}
                      </button>
                    </div>
                  );
                }) : <span className="stackBoardEmpty">Empty stack</span>}
              </div>
            )}
          </>
        )}
      </div>
      {active && (
        <footer className="promptPanel" onPointerDown={(event) => event.stopPropagation()}>
          <div className="inputChips">
            {orderedInputNodes.length ? orderedInputNodes.map((input) => {
              const inactive = inputChipInactive(input, imageInputs, maxImageInputs);
              return (
              <button
                type="button"
                className={`inputChip${input.type === "text" ? ` textColor-${input.color ?? "mint"}` : ""}${inactive ? " isInactive" : ""}`}
                style={input.type === "text" ? inputTextChipStyle(input) : undefined}
                key={input.id}
                draggable
                title={inactive ? "Model image input limit exceeded" : `Insert ${input.title} into prompt`}
                onDragStart={(event) => event.dataTransfer.setData("text/snarkroute-input-node", input.id)}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  moveInputChip(event.dataTransfer.getData("text/snarkroute-input-node"), input.id);
                }}
                onClick={() => insertInputToken(input)}
              >
                <InputChipThumb input={input} />
              </button>
            ); }) : <span className="inputChip isEmpty">No inputs</span>}
          </div>
          <PromptComposer
            value={prompt}
            inputNodes={orderedInputNodes}
            maxImageInputs={maxImageInputs}
            insertRequest={promptInsertRequest}
            onInsertRequestHandled={() => setPromptInsertRequest(null)}
            onOpenInputPreview={(input) => input.type === "image" && onOpenPreview(input.id, input.activeStackIndex ?? 0, input.title)}
            onChange={setPrompt}
            onBlur={() => onSavePrompt(node.manifest.id, prompt)}
          />
          <div className="promptMeta">
            <div className="modelPicker">
              <button
                type="button"
                className="modelPickerButton"
                aria-label={`Choose ${mediaKind} model: ${selectedModel.title}`}
                title={selectedModel.title}
                onClick={() => onToggleModelSearch(node.manifest.id)}
              >
                <ModelLogoImage logo={selectedModelLogo} />
              </button>
              {modelSearchOpen && (
                <div className="modelMenu" onPointerDown={(event) => event.stopPropagation()}>
                  <input
                    value={modelQuery}
                    placeholder="Search model"
                    onChange={(event) => setModelQuery(event.currentTarget.value)}
                  />
                  <div className="modelMenuList" data-canvas-wheel-scroll>
                    {visibleModels.map(({ model, providers }) => (
                      <button key={model.id} type="button" onClick={() => onSelectModel(node.manifest.id, { modelId: model.id, executionProvider: model.providerId, fallbackAllowed: true })}>
                <ModelLogoImage logo={modelLogoForOption(model)} />
                        <span>
                          <strong>{model.title}</strong>
                          <small>{modelDisplayId(model)}{providers.length > 1 ? ` - ${providers.map(providerDisplayName).join(", ")}` : ""}</small>
                          {model.fundsWarning ? <small className="fundsWarning">{model.fundsWarning}</small> : null}
                        </span>
                      </button>
                    ))}
                    {visibleModels.length === 0 ? (
                      <div className="modelMenuEmpty">
                        <span>Нет подключённых моделей для этого типа артефакта</span>
                        <button type="button" onClick={onOpenModels}>Открыть панель моделей</button>
                      </div>
                    ) : null}
                  </div>
                </div>
              )}
            </div>
            <div className="routeSettings">
              <button
                type="button"
                className="routeSettingsButton"
                aria-label={`Execution route for ${selectedModel.title}`}
                aria-expanded={routeSettingsOpen}
                onClick={() => setRouteSettingsOpen((current) => !current)}
              >
                <Wrench size={13} />
              </button>
              {routeSettingsOpen && (
                <div className="routeSettingsMenu" onPointerDown={(event) => event.stopPropagation()}>
                  <strong>{selectedModel.title}</strong>
                  <small className="routeModelId">{modelDisplayId(selectedModel)}</small>
                  <label>
                    Run via
                    <select
                      value={effectiveSelection.executionProvider}
                      onChange={(event) => onChangeRouteSettings(node.manifest.id, modelRouteSelectionForProvider(effectiveSelection, selectedRoutes, event.currentTarget.value))}
                    >
                      <option value="auto">Auto</option>
                      {selectedRoutes.map((route) => <option key={route.providerId} value={route.providerId}>{executionRouteDisplayName(route.providerId)}</option>)}
                    </select>
                  </label>
                  <label className="fallbackSetting">
                    <input
                      type="checkbox"
                      checked={effectiveSelection.fallbackAllowed}
                      onChange={(event) => onChangeRouteSettings(node.manifest.id, { ...effectiveSelection, fallbackAllowed: event.currentTarget.checked })}
                    />
                    Fallback allowed
                  </label>
                  <small>{effectiveSelection.executionProvider === "auto" ? "The gateway chooses from available routes." : effectiveSelection.fallbackAllowed ? "Fallback is allowed when supported by the gateway." : "Run strictly through this provider."}</small>
                </div>
              )}
            </div>
            <div className="generationParameters" ref={generationParametersRef}>
              <button
                type="button"
                className="generationParametersButton"
                aria-label="Generation parameters"
                aria-expanded={parametersOpen}
                disabled={parameterDefinitions.length === 0}
                title={parameterSummary}
                onClick={() => parameterDefinitions.length && setParametersOpen((current) => !current)}
              >
                {parameterSummary}
              </button>
              {parametersOpen && parameterDefinitions.length > 0 && (
                <div className="generationParametersMenu" onPointerDown={(event) => event.stopPropagation()}>
                  <strong>{selectedModel.title}</strong>
                  {durationGuidance ? <p className="generationParametersHint"><Clock3 size={14} />{durationGuidance}</p> : null}
                  {aspectRatioLockedToInput ? <p className="generationParametersHint"><ImageIcon size={14} />Aspect ratio follows the connected start frame for Kling 3.0.</p> : null}
                  {basicParameterDefinitions.map((definition) => {
                    const enabled = modelParameterEnabled(definition, generationParameters)
                      && !(aspectRatioLockedToInput && isAspectRatioParameter(definition.id));
                    return (
                      <label key={definition.id} className={`${definition.type === "text" ? "isWide" : ""}${enabled ? "" : " isDisabled"}`.trim()}>
                        {definition.label}
                        <GenerationParameterControl
                          definition={definition}
                          value={generationParameters[definition.id] ?? definition.default ?? ""}
                          disabled={!enabled}
                          onChange={(value) => setGenerationParameters((current) => ({ ...current, [definition.id]: value }))}
                        />
                      </label>
                    );
                  })}
                  {advancedParameterDefinitions.length > 0 && (
                    <details className="generationParametersAdvanced">
                      <summary>Advanced</summary>
                      {advancedParameterDefinitions.map((definition) => {
                        const enabled = modelParameterEnabled(definition, generationParameters)
                          && !(aspectRatioLockedToInput && isAspectRatioParameter(definition.id));
                        return (
                          <label key={definition.id} className={`${definition.type === "text" ? "isWide" : ""}${enabled ? "" : " isDisabled"}`.trim()}>
                            {definition.label}
                            <GenerationParameterControl
                              definition={definition}
                              value={generationParameters[definition.id] ?? definition.default ?? ""}
                              disabled={!enabled}
                              onChange={(value) => setGenerationParameters((current) => ({ ...current, [definition.id]: value }))}
                            />
                          </label>
                        );
                      })}
                    </details>
                  )}
                </div>
              )}
            </div>
            {selectedModel.fundsWarning ? <span className="fundsWarning" title={selectedModel.fundsWarning}>{selectedModel.fundsWarning}</span> : null}
            {generationFeedback ? <span className={generationFeedback.error ? "generationStatus isError" : "generationStatus"} title={generationFeedback.message}>{generationFeedback.message}</span> : null}
            <button
              type="button"
              aria-label="Run"
              disabled={!selectedModel.id || generationFeedback?.busy}
              onClick={() => {
                setRouteSettingsOpen(false);
                setParametersOpen(false);
                onRunGeneration(node.manifest.id, effectiveSelection, orderedExecutionProviders, prompt, activeInputNodes.map((input) => input.id), maxImageInputs, selectedModel.imageReferenceSyntax, generationParameters);
              }}
            >
              {generationFeedback?.busy ? <BusyGears /> : <ArrowUp size={16} />}
            </button>
          </div>
        </footer>
      )}
      {!active && (
        <footer className="passiveFooter">
          <strong>{node.manifest.title}</strong>
          <div className="stackBadge">
            <Layers3 size={14} />
            <span>{activeIndex} / {stackCount}</span>
          </div>
        </footer>
      )}
    </article>
  );
}

function VideoNodePlayer({
  src,
  nodeId,
  onVideoElement
}: {
  src: string;
  nodeId: string;
  onVideoElement: (nodeId: string, element: HTMLVideoElement | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const pendingSeekTimeRef = useRef<number | null>(null);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const updateVideoElement = React.useCallback((element: HTMLVideoElement | null) => {
    videoRef.current = element;
    onVideoElement(nodeId, element);
  }, [nodeId, onVideoElement]);

  function seek(value: number) {
    const video = videoRef.current;
    if (!video) return;
    const nextTime = clamp(value, 0, Number.isFinite(video.duration) ? video.duration : value);
    pendingSeekTimeRef.current = nextTime;
    setCurrentTime(nextTime);
    video.currentTime = nextTime;
  }

  return (
    <div className="videoNodePlayer" onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
      <video
        ref={updateVideoElement}
        src={src}
        crossOrigin="anonymous"
        preload="auto"
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          pendingSeekTimeRef.current = null;
          setDuration(Number.isFinite(video.duration) ? video.duration : 0);
          setCurrentTime(video.currentTime);
        }}
        onDurationChange={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
        onTimeUpdate={(event) => {
          if (pendingSeekTimeRef.current === null && !event.currentTarget.seeking) setCurrentTime(event.currentTarget.currentTime);
        }}
        onSeeked={(event) => {
          pendingSeekTimeRef.current = null;
          setCurrentTime(event.currentTarget.currentTime);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
      />
      <div className="videoNodeTimeline">
        <button
          type="button"
          aria-label={playing ? "Pause video" : "Play video"}
          title={playing ? "Pause" : "Play"}
          onClick={() => {
            const video = videoRef.current;
            if (!video) return;
            if (video.paused) void video.play();
            else video.pause();
          }}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <input
          type="range"
          min={0}
          max={duration || 0}
          step={0.001}
          value={Math.min(currentTime, duration || 0)}
          disabled={!duration}
          aria-label="Video position"
          onChange={(event) => seek(Number(event.currentTarget.value))}
        />
        <span>{formatVideoTime(currentTime)} / {formatVideoTime(duration)}</span>
      </div>
    </div>
  );
}

async function captureVideoElementFrame(video: HTMLVideoElement): Promise<{ dataBase64: string; currentTime: number }> {
  if (video.seeking) await waitForVideoSeek(video);
  if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !video.videoWidth || !video.videoHeight) {
    throw new Error("Wait until the current video frame is loaded.");
  }
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas frame capture is unavailable.");
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  return {
    dataBase64: canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, ""),
    currentTime: video.currentTime
  };
}

function waitForVideoSeek(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => finish(new Error("Timed out while loading the selected video frame.")), 5000);
    const onSeeked = () => finish();
    const onError = () => finish(new Error("Could not load the selected video frame."));
    function finish(error?: Error) {
      window.clearTimeout(timeout);
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve();
    }
    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
    if (!video.seeking) finish();
  });
}

function formatVideoTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.000";
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds - minutes * 60;
  return `${minutes}:${remainder.toFixed(3).padStart(6, "0")}`;
}

function formatVideoFrameTimestamp(seconds: number): string {
  return `${Math.max(0, Math.round(seconds * 1000))}ms`;
}

function DialogueEditor({
  node,
  inputNodes,
  imageInputs,
  maxImageInputs,
  selectedModel,
  selectedModelLogo,
  selectedRoutes,
  effectiveSelection,
  visibleModels,
  modelQuery,
  setModelQuery,
  modelSearchOpen,
  generationFeedback,
  promptInsertRequest,
  onInsertRequestHandled,
  onInsertInput,
  onMoveInputChip,
  onOpenInputPreview,
  onToggleModelSearch,
  onOpenModels,
  onSelectModel,
  onChangeRouteSettings,
  onRunTurn,
  onAddNote,
  onAddTextToStack
}: {
  node: TextNodeView;
  inputNodes: InputNodeChip[];
  imageInputs: InputNodeChip[];
  maxImageInputs?: number;
  selectedModel: ModelOption;
  selectedModelLogo: ModelLogo;
  selectedRoutes: ModelOption[];
  effectiveSelection: ModelRouteSelection;
  visibleModels: Array<{ model: ModelOption; providers: string[]; routes: ModelOption[] }>;
  modelQuery: string;
  setModelQuery: (value: string) => void;
  modelSearchOpen: boolean;
  generationFeedback?: GenerationFeedback;
  promptInsertRequest: { token: string; sequence: number } | null;
  onInsertRequestHandled: () => void;
  onInsertInput: (input: InputNodeChip) => void;
  onMoveInputChip: (draggedId: string, beforeId: string) => void;
  onOpenInputPreview: (input: InputNodeChip) => void;
  onToggleModelSearch: (nodeId: string) => void;
  onOpenModels: () => void;
  onSelectModel: (nodeId: string, selection: ModelRouteSelection) => void;
  onChangeRouteSettings: (nodeId: string, selection: ModelRouteSelection) => void;
  onRunTurn: (prompt: string) => Promise<boolean>;
  onAddNote: (prompt: string) => void;
  onAddTextToStack: (text: string) => void;
}) {
  const [draft, setDraft] = useState(() => readTextDialogueDraft(sessionStorage, node.manifest.id));
  const [routeSettingsOpen, setRouteSettingsOpen] = useState(false);
  const [selectionAction, setSelectionAction] = useState<{ text: string; left: number; top: number } | null>(null);
  const feedRef = useRef<HTMLDivElement | null>(null);
  const activeInputNodes = inputNodes.filter((input) => !inputChipInactive(input, imageInputs, maxImageInputs));

  function captureSelection() {
    const selection = window.getSelection();
    const text = selection?.toString().trim() ?? "";
    if (!text || !feedRef.current || !selection?.rangeCount) {
      setSelectionAction(null);
      return;
    }
    const range = selection.getRangeAt(0);
    const feed = feedRef.current;
    if (!feed.contains(range.commonAncestorContainer)) {
      setSelectionAction(null);
      return;
    }
    const rangeRects = range.getClientRects();
    const selectionRect = rangeRects[rangeRects.length - 1] ?? range.getBoundingClientRect();
    const feedRect = feed.getBoundingClientRect();
    const buttonSize = 30;
    const gap = 6;
    const visibleLeft = feed.scrollLeft;
    const visibleRight = visibleLeft + feed.clientWidth;
    const preferredLeft = selectionRect.right - feedRect.left + feed.scrollLeft + gap;
    const fallbackLeft = selectionRect.left - feedRect.left + feed.scrollLeft - buttonSize - gap;
    const left = preferredLeft + buttonSize <= visibleRight - 4
      ? preferredLeft
      : Math.max(visibleLeft + 4, fallbackLeft);
    const top = Math.min(
      feed.scrollTop + feed.clientHeight - buttonSize / 2 - 4,
      Math.max(feed.scrollTop + buttonSize / 2 + 4, selectionRect.top - feedRect.top + feed.scrollTop + selectionRect.height / 2)
    );
    setSelectionAction({ text, left, top });
  }

  useEffect(() => {
    writeTextDialogueDraft(sessionStorage, node.manifest.id, draft);
  }, [draft, node.manifest.id]);

  async function sendTurn() {
    if (!draft.trim() || !selectedModel.id || generationFeedback?.busy) return;
    const value = draft;
    setRouteSettingsOpen(false);
    if (await onRunTurn(value)) setDraft((current) => current === value ? "" : current);
  }

  function addDraftToStack() {
    if (!draft.trim()) return;
    const value = draft;
    setDraft("");
    onAddTextToStack(value);
  }

  function addNote() {
    if (!draft.trim()) return;
    const value = draft;
    setDraft("");
    onAddNote(value);
  }

  return (
    <footer className="promptPanel textPromptPanel dialoguePanel" style={{ gridTemplateRows: "minmax(120px, 1fr) 34px minmax(78px, 112px) 38px" }} onPointerDown={(event) => event.stopPropagation()}>
      <div className="dialogueFeed" ref={feedRef} style={{ minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8, padding: 8, border: "1px solid var(--line)", borderRadius: 12 }} data-canvas-wheel-scroll onMouseUp={captureSelection} onKeyUp={captureSelection}>
        {node.conversation.messages.length ? node.conversation.messages.map((message) => (
          <div key={message.id} className={`dialogueMessage dialogue-${message.role}`} style={{ display: "grid", gap: 5, padding: 8, border: `1px solid ${message.role === "assistant" ? "var(--accent)" : "var(--line)"}`, borderRadius: 8 }}>
            <div className="dialogueMessageMeta" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, color: "var(--muted)", fontSize: 11, textTransform: "uppercase" }}>
              <span>{message.role}</span>
              {message.role === "assistant" ? <button type="button" onClick={() => onAddTextToStack(conversationMessageText(message))}><Save size={13} /></button> : null}
            </div>
            <div className="dialogueMessageBody" style={{ display: "grid", gap: 7, fontSize: 12, lineHeight: 1.42, whiteSpace: "pre-wrap" }}>
              {message.content.map((part, index) => part.type === "image" ? (
                <img key={`${message.id}-${index}`} style={{ maxWidth: "100%", maxHeight: 120, objectFit: "contain", borderRadius: 6, border: "1px solid var(--line)" }} src={`${apiBase}/api/libraries/current/text-nodes/${encodeURIComponent(node.manifest.id)}/conversation/image?file=${encodeURIComponent(part.file)}`} alt={part.alt ?? ""} />
              ) : message.role === "assistant" ? (
                <DialogueMarkdown key={`${message.id}-${index}`} text={part.text} onAddTextToStack={onAddTextToStack} />
              ) : (
                <p key={`${message.id}-${index}`}>{part.text}</p>
              ))}
            </div>
          </div>
        )) : <div className="dialogueEmpty">No messages</div>}
        {selectionAction ? (
          <button
            type="button"
            className="dialogueSelectionStack"
            style={{ left: selectionAction.left, top: selectionAction.top }}
            aria-label="Add selected text to stack"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onAddTextToStack(selectionAction.text);
              setSelectionAction(null);
            }}
          >
            <Save size={13} />
          </button>
        ) : null}
      </div>
      <div className="inputChips">
        {inputNodes.length ? inputNodes.map((input) => {
          const inactive = inputChipInactive(input, imageInputs, maxImageInputs);
          return (
            <button
              type="button"
              className={`inputChip${input.type === "text" ? ` textColor-${input.color ?? "mint"}` : ""}${inactive ? " isInactive" : ""}`}
              style={input.type === "text" ? inputTextChipStyle(input) : undefined}
              key={input.id}
              draggable
              title={inactive ? "Model image input limit exceeded" : `Insert ${input.title} into dialogue`}
              onDragStart={(event) => event.dataTransfer.setData("text/snarkroute-input-node", input.id)}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                onMoveInputChip(event.dataTransfer.getData("text/snarkroute-input-node"), input.id);
              }}
              onClick={() => onInsertInput(input)}
            >
              <InputChipThumb input={input} />
            </button>
          );
        }) : <span className="inputChip isEmpty">No inputs</span>}
      </div>
      <div className="textPromptEditor">
        <PromptComposer
          value={draft}
          inputNodes={inputNodes}
          maxImageInputs={maxImageInputs}
          insertRequest={promptInsertRequest}
          onInsertRequestHandled={onInsertRequestHandled}
          onOpenInputPreview={onOpenInputPreview}
          onChange={setDraft}
          onBlur={() => undefined}
        />
        <button type="button" className="textAddStackButton dialogueDraftStackButton" aria-label="Add dialogue text to stack" title="Add all text to stack" disabled={!draft.trim()} onClick={addDraftToStack}><Save size={16} /></button>
        <button type="button" className="textAddStackButton dialogueDraftNoteButton" aria-label="Add note" title="Add note without running the model" disabled={!draft.trim()} onClick={addNote}><FileText size={16} /></button>
      </div>
      <div className="promptMeta">
        <div className="modelPicker">
          <button type="button" className="modelPickerButton" aria-label={`Choose text model: ${selectedModel.title}`} title={selectedModel.title} disabled={!selectedModel.id} onClick={() => onToggleModelSearch(node.manifest.id)}>
            <ModelLogoImage logo={selectedModelLogo} />
          </button>
          {modelSearchOpen ? (
            <div className="modelMenu" onPointerDown={(event) => event.stopPropagation()}>
              <input value={modelQuery} placeholder="Search model" onChange={(event) => setModelQuery(event.currentTarget.value)} />
              <div className="modelMenuList" data-canvas-wheel-scroll>
                {visibleModels.map(({ model, providers }) => (
                  <button key={model.id} type="button" onClick={() => onSelectModel(node.manifest.id, { modelId: model.id, executionProvider: model.providerId, fallbackAllowed: true })}>
                    <ModelLogoImage logo={modelLogoForOption(model)} />
                    <span><strong>{model.title}</strong><small>{modelDisplayId(model)}{providers.length > 1 ? ` - ${providers.map(providerDisplayName).join(", ")}` : ""}</small>{model.fundsWarning ? <small className="fundsWarning">{model.fundsWarning}</small> : null}</span>
                  </button>
                ))}
                {visibleModels.length === 0 ? <div className="modelMenuEmpty"><span>Нет подключённых текстовых моделей</span><button type="button" onClick={onOpenModels}>Открыть панель моделей</button></div> : null}
              </div>
            </div>
          ) : null}
        </div>
        <div className="routeSettings">
          <button type="button" className="routeSettingsButton" aria-label={`Execution route for ${selectedModel.title}`} aria-expanded={routeSettingsOpen} disabled={!selectedModel.id} onClick={() => setRouteSettingsOpen((current) => !current)}>
            <Wrench size={13} />
          </button>
          {routeSettingsOpen ? (
            <div className="routeSettingsMenu" onPointerDown={(event) => event.stopPropagation()}>
              <strong>{selectedModel.title}</strong>
              <small className="routeModelId">{modelDisplayId(selectedModel)}</small>
              <label>
                Run via
                <select value={effectiveSelection.executionProvider} onChange={(event) => onChangeRouteSettings(node.manifest.id, modelRouteSelectionForProvider(effectiveSelection, selectedRoutes, event.currentTarget.value))}>
                  <option value="auto">Auto</option>
                  {selectedRoutes.map((route) => <option key={route.providerId} value={route.providerId}>{executionRouteDisplayName(route.providerId)}</option>)}
                </select>
              </label>
              <label className="fallbackSetting">
                <input type="checkbox" checked={effectiveSelection.fallbackAllowed} onChange={(event) => onChangeRouteSettings(node.manifest.id, { ...effectiveSelection, fallbackAllowed: event.currentTarget.checked })} />
                Fallback allowed
              </label>
            </div>
          ) : null}
        </div>
        {activeInputNodes.length ? <span className="dialogueAttachCount">{activeInputNodes.length}</span> : null}
        {selectedModel.fundsWarning ? <span className="fundsWarning" title={selectedModel.fundsWarning}>{selectedModel.fundsWarning}</span> : null}
        {generationFeedback ? <span className={generationFeedback.error ? "generationStatus isError" : "generationStatus"} title={generationFeedback.message}>{generationFeedback.message}</span> : null}
        <button type="button" aria-label="Send" disabled={!draft.trim() || !selectedModel.id || generationFeedback?.busy} onClick={() => void sendTurn()}>
          {generationFeedback?.busy ? <BusyGears /> : <Send size={16} />}
        </button>
      </div>
    </footer>
  );
}

function DialogueMarkdown({ text, onAddTextToStack }: { text: string; onAddTextToStack: (text: string) => void }) {
  return (
    <>
      {splitMarkdownCodeBlocks(text).map((part, index) => part.kind === "code" ? (
        <pre key={index} className="dialogueCodeBlock" style={{ position: "relative", margin: 0, padding: "28px 10px 10px", overflowX: "auto", border: "1px solid var(--line)", borderRadius: 8, background: "#070a09", color: "#d7e3dc", whiteSpace: "pre" }}><button type="button" style={{ position: "absolute", top: 5, right: 5 }} onClick={() => onAddTextToStack(part.text)}><Save size={13} /></button><code>{part.text}</code></pre>
      ) : (
        <p key={index} style={{ margin: 0 }}>{part.text}</p>
      ))}
    </>
  );
}

function splitMarkdownCodeBlocks(text: string): Array<{ kind: "text" | "code"; text: string }> {
  const parts: Array<{ kind: "text" | "code"; text: string }> = [];
  const pattern = /```[^\n]*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) parts.push({ kind: "text", text: text.slice(lastIndex, index).trim() });
    parts.push({ kind: "code", text: match[1].trim() });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) parts.push({ kind: "text", text: text.slice(lastIndex).trim() });
  return parts.filter((part) => part.text);
}

function conversationMessageText(message: TextNodeConversationMessage): string {
  return message.content.filter((part): part is Extract<TextNodeConversationPart, { type: "text" }> => part.type === "text").map((part) => part.text).join("\n\n").trim();
}

function PromptComposer({
  value,
  inputNodes,
  maxImageInputs,
  insertRequest,
  onInsertRequestHandled,
  onOpenInputPreview,
  onChange,
  onBlur
}: {
  value: string;
  inputNodes: InputNodeChip[];
  maxImageInputs?: number;
  insertRequest: { token: string; sequence: number } | null;
  onInsertRequestHandled: () => void;
  onOpenInputPreview?: (input: InputNodeChip) => void;
  onChange: (value: string) => void;
  onBlur: () => void;
}) {
  const editorRef = useRef<HTMLDivElement | null>(null);
  const savedRangeRef = useRef<Range | null>(null);
  const draggingChipRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || serializePromptContent(editor) === value) return;
    renderPromptContent(editor, value, inputNodes, maxImageInputs);
  }, [inputNodes, maxImageInputs, value]);

  useEffect(() => {
    if (!insertRequest) return;
    const editor = editorRef.current;
    const input = inputForPromptToken(insertRequest.token, inputNodes);
    if (!editor || !input) return;
    insertChipAtRange(editor, input, insertRequest.token, inputNodes, maxImageInputs, savedRangeRef.current);
    onChange(serializePromptContent(editor));
    onInsertRequestHandled();
    editor.focus();
    saveEditorRange(editor, savedRangeRef);
  }, [insertRequest?.sequence]);

  return (
    <div
      className="promptTextArea promptRichEditor"
      ref={editorRef}
      role="textbox"
      aria-label="Prompt"
      contentEditable
      suppressContentEditableWarning
      onInput={(event) => {
        onChange(serializePromptContent(event.currentTarget));
        saveEditorRange(event.currentTarget, savedRangeRef);
      }}
      onBlur={() => {
        saveEditorRange(editorRef.current, savedRangeRef);
        onBlur();
      }}
      onKeyUp={() => saveEditorRange(editorRef.current, savedRangeRef)}
      onMouseUp={() => saveEditorRange(editorRef.current, savedRangeRef)}
      onDragOver={(event) => event.preventDefault()}
      onDragStart={(event) => {
        const chip = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".promptInlineChip") : null;
        const token = chip?.dataset.promptToken;
        if (token) {
          draggingChipRef.current = chip;
          event.dataTransfer.setData("text/snarkroute-prompt-token", token);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        const token = event.dataTransfer.getData("text/snarkroute-prompt-token")
          || tokenForInputId(event.dataTransfer.getData("text/snarkroute-input-node"), inputNodes);
        const input = inputForPromptToken(token, inputNodes);
        if (!input) return;
        const range = promptDropRange(event.clientX, event.clientY, editorRef.current);
        draggingChipRef.current?.remove();
        draggingChipRef.current = null;
        insertChipAtRange(event.currentTarget, input, token, inputNodes, maxImageInputs, range);
        onChange(serializePromptContent(event.currentTarget));
        saveEditorRange(event.currentTarget, savedRangeRef);
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        const chip = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".promptInlineChip") : null;
        const input = chip?.dataset.promptToken ? inputForPromptToken(chip.dataset.promptToken, inputNodes) : undefined;
        if (chip && input?.type === "text") {
          event.preventDefault();
          togglePromptTextChip(chip, input);
          saveEditorRange(editorRef.current, savedRangeRef);
          return;
        }
        if (input?.type === "image") onOpenInputPreview?.(input);
      }}
    />
  );
}

function BusyGears() {
  return (
    <span className="nodeBusyGears buttonBusyGears" aria-label="Generating">
      <Cog size={14} className="nodeBusyGearLarge" />
      <Cog size={10} className="nodeBusyGearSmall" />
    </span>
  );
}

/** The model shown on a node is the owner's explicit choice, so it may run even when paid. */
function explicitModelPermission(selection: Pick<ModelRouteSelection, "modelId">): { allowPaid: boolean } {
  return { allowPaid: Boolean(selection.modelId) };
}

function normalizedModelRouteSelection(value: string | ModelRouteSelection | undefined, fallback: ModelOption | undefined): ModelRouteSelection {
  if (value && typeof value === "object" && typeof value.modelId === "string") {
    return {
      modelId: value.modelId,
      executionProvider: value.executionProvider || "auto",
      fallbackAllowed: value.fallbackAllowed !== false
    };
  }
  if (typeof value === "string" && value) {
    const separator = value.indexOf(":");
    if (separator > 0) {
      return {
        modelId: value.slice(separator + 1),
        executionProvider: value.slice(0, separator),
        fallbackAllowed: true
      };
    }
    return { modelId: value, executionProvider: "auto", fallbackAllowed: true };
  }
  return { modelId: fallback?.id ?? "", executionProvider: "auto", fallbackAllowed: true };
}

function executionRouteDisplayName(providerId: string): string {
  const directProviders = new Set(["gemini", "openai", "anthropic", "google", "xai"]);
  const name = providerDisplayName(providerId);
  return directProviders.has(providerId.toLowerCase()) ? `${name} direct` : name;
}

function defaultGenerationParametersForNode(
  model: ModelOption,
  definitions: ModelParameterDefinition[],
  inputAspectRatio: string | undefined
): ImageGenerationParameters {
  const parameters = modelGenerationParameters(model);
  if (!inputAspectRatio) return parameters;
  for (const definition of definitions) {
    if (!isAspectRatioParameter(definition.id)) continue;
    parameters[definition.id] = supportedAspectRatio(inputAspectRatio, definition);
  }
  return parameters;
}

function isAspectRatioParameter(id: string): boolean {
  return id === "aspectRatio" || id === "aspect_ratio" || id.toLowerCase() === "aspectratio";
}

function supportedAspectRatio(aspectRatio: string, definition: ModelParameterDefinition): string {
  const options = (definition.options ?? []).map((option) => option.value);
  if (options.length === 0 || options.includes(aspectRatio)) return aspectRatio;
  const target = aspectRatioValue(aspectRatio);
  const best = options
    .map((option) => ({ option, distance: Math.abs(aspectRatioValue(option) - target) }))
    .sort((a, b) => a.distance - b.distance)[0];
  return best?.option ?? aspectRatio;
}

function aspectRatioFromInputs(inputs: InputNodeChip[]): string | undefined {
  const input = inputs.find((candidate) =>
    (candidate.type === "image" || candidate.type === "video")
    && positiveFinite(candidate.width)
    && positiveFinite(candidate.height)
  );
  if (!input || !input.width || !input.height) return undefined;
  const width = Math.round(input.width);
  const height = Math.round(input.height);
  const divisor = greatestCommonDivisor(width, height);
  return `${Math.round(width / divisor)}:${Math.round(height / divisor)}`;
}

function aspectRatioValue(value: string): number {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (!match) return 16 / 9;
  const width = Number(match[1]);
  const height = Number(match[2]);
  return positiveFinite(width) && positiveFinite(height) ? width / height : 16 / 9;
}

function greatestCommonDivisor(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y) {
    const next = x % y;
    x = y;
    y = next;
  }
  return x || 1;
}

function positiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function modelLogoForOption(model: Pick<ModelOption, "providerId" | "id" | "providerModelId" | "storedModelId" | "title" | "iconPath" | "iconKey" | "originVendor">) {
  return modelLogoForCatalogOption(model);
}

function ModelLogoImage({ logo }: { logo: ModelLogo }) {
  return (
    <img
      src={logo.src || unknownModelLogoSrc}
      alt=""
      onError={(event) => {
        if (event.currentTarget.src !== unknownModelLogoSrc) event.currentTarget.src = unknownModelLogoSrc;
      }}
    />
  );
}

function GenerationParameterControl({
  definition,
  value,
  disabled = false,
  onChange
}: {
  definition: ModelParameterDefinition;
  value: GenerationParameterValue;
  disabled?: boolean;
  onChange: (value: GenerationParameterValue) => void;
}) {
  if (definition.type === "select") {
    return (
      <select value={String(value)} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
        {(definition.options ?? []).map((option) => <option key={option.value} value={option.value}>{option.label ?? option.value}</option>)}
      </select>
    );
  }
  if (definition.type === "boolean") {
    return (
      <input
        type="checkbox"
        checked={value === true || value === "true"}
        disabled={disabled}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    );
  }
  return (
    <input
      type={definition.type}
      value={String(value)}
      min={definition.min}
      max={definition.max}
      step={definition.step}
      disabled={disabled}
      onChange={(event) => onChange(definition.type === "number" ? Number(event.currentTarget.value) : event.currentTarget.value)}
    />
  );
}

function renderPromptContent(editor: HTMLElement, value: string, inputNodes: InputNodeChip[], maxImageInputs?: number) {
  const inputById = new Map(inputNodes.map((input) => [input.id, input]));
  const imageInputs = inputNodes.filter((input) => input.type === "image");
  const fragment = document.createDocumentFragment();
  const tokenPattern = /\[\[(text|image|video|audio):([^\]]+)\]\]/g;
  let lastIndex = 0;
  for (const match of value.matchAll(tokenPattern)) {
    const index = match.index ?? 0;
    if (index > lastIndex) fragment.append(document.createTextNode(value.slice(lastIndex, index)));
    const input = inputById.get(match[2]);
    if (!input || input.type !== match[1]) {
      fragment.append(document.createTextNode(match[0]));
    } else {
      const imageIndex = imageInputs.findIndex((candidate) => candidate.id === input.id);
      const inactive = input.type === "image" && maxImageInputs !== undefined && imageIndex >= maxImageInputs;
      fragment.append(promptInlineChip(match[0], input, inactive));
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < value.length) fragment.append(document.createTextNode(value.slice(lastIndex)));
  editor.replaceChildren(fragment);
}

function promptInlineChip(token: string, input: InputNodeChip, inactive: boolean): HTMLElement {
  const chip = document.createElement("span");
  chip.className = `promptInlineChip${input.type === "text" ? ` textColor-${input.color ?? "mint"}` : ""}${inactive ? " isInactive" : ""}`;
  chip.contentEditable = "false";
  chip.draggable = true;
  chip.dataset.promptToken = token;
  chip.title = input.type === "text" ? input.text?.trim() || input.title : input.title;
  if (input.type === "text") {
    const textColor = inputTextChipColor(input);
    chip.style.setProperty("--text-node-color", textColor);
    chip.style.borderColor = textColor;
    const thumbnail = document.createElement("span");
    thumbnail.className = `textChipThumb${input.previewUrl ? " hasPreview" : ""}`;
    thumbnail.style.borderColor = textColor;
    thumbnail.style.color = textColor;
    if (input.previewUrl) thumbnail.style.backgroundImage = `linear-gradient(rgba(246, 247, 242, 0.24), rgba(246, 247, 242, 0.24)), url(${apiBase}${input.previewUrl})`;
    thumbnail.textContent = "T";
    chip.append(thumbnail);
  } else if (input.previewUrl && input.type !== "video") {
    const image = document.createElement("img");
    image.src = `${apiBase}${input.previewUrl}`;
    image.alt = "";
    chip.append(image);
  } else {
    const thumbnail = document.createElement("span");
    thumbnail.className = input.type === "text" ? `textChipThumb textColor-${input.color ?? "mint"}` : "promptInlineImageFallback";
    thumbnail.textContent = input.type === "text" ? "T" : input.type === "video" ? "V" : "I";
    chip.append(thumbnail);
  }
  return chip;
}

function togglePromptTextChip(chip: HTMLElement, input: InputNodeChip) {
  const expanded = chip.classList.toggle("isExpanded");
  chip.replaceChildren();
  if (!expanded) {
    const thumbnail = document.createElement("span");
    thumbnail.className = `textChipThumb${input.previewUrl ? " hasPreview" : ""}`;
    const textColor = inputTextChipColor(input);
    thumbnail.style.borderColor = textColor;
    thumbnail.style.color = textColor;
    if (input.previewUrl) thumbnail.style.backgroundImage = `linear-gradient(rgba(246, 247, 242, 0.24), rgba(246, 247, 242, 0.24)), url(${apiBase}${input.previewUrl})`;
    thumbnail.textContent = "T";
    chip.append(thumbnail);
    return;
  }
  const text = document.createElement("span");
  text.className = "promptInlineTextChip";
  text.textContent = input.text?.trim() || input.title;
  chip.append(text);
}

function InputChipThumb({ input }: { input: InputNodeChip }) {
  if (input.type === "text") {
    return <span className={`textChipThumb${input.previewUrl ? " hasPreview" : ""}`} style={textChipThumbStyle(input)}>T</span>;
  }
  if (input.previewUrl) return input.type === "video" ? <Video size={15} /> : input.type === "audio" ? <Music size={15} /> : <img src={`${apiBase}${input.previewUrl}`} alt="" />;
  return input.type === "image" ? <ImageIcon size={15} /> : input.type === "video" ? <Video size={15} /> : input.type === "audio" ? <Music size={15} /> : <span className="promptInlineImageFallback">I</span>;
}

function inputChipInactive(input: InputNodeChip, imageInputs: InputNodeChip[], maxImageInputs: number | undefined): boolean {
  if (input.type !== "image" || maxImageInputs === undefined) return false;
  const imageIndex = imageInputs.findIndex((candidate) => candidate.id === input.id);
  return imageIndex >= maxImageInputs;
}

function inputTextChipColor(input: InputNodeChip): string {
  return textNodeWireColor(input.color as TextNodeManifest["color"]);
}

function inputTextChipStyle(input: InputNodeChip): React.CSSProperties {
  const color = inputTextChipColor(input);
  return { "--text-node-color": color, borderColor: color, color } as React.CSSProperties;
}

function textChipThumbStyle(input: InputNodeChip): React.CSSProperties {
  const color = inputTextChipColor(input);
  const previewStyle = input.previewUrl
    ? { backgroundImage: `linear-gradient(rgba(246, 247, 242, 0.24), rgba(246, 247, 242, 0.24)), url(${apiBase}${input.previewUrl})` }
    : {};
  return { ...previewStyle, borderColor: color, color };
}

function serializePromptContent(editor: HTMLElement): string {
  return ensureTextTokenSpacing([...editor.childNodes].map((node) => serializePromptNode(node)).join(""));
}

function serializePromptNode(node: ChildNode): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
  if (!(node instanceof HTMLElement)) return "";
  if (node.dataset.promptToken) return node.dataset.promptToken;
  if (node.tagName === "BR") return "\n";
  const content = [...node.childNodes].map((child) => serializePromptNode(child)).join("");
  return node.tagName === "DIV" ? `${content}\n` : content;
}

function inputForPromptToken(token: string, inputs: InputNodeChip[]): InputNodeChip | undefined {
  const match = /^\[\[(text|image|video|audio):([^\]]+)\]\]$/.exec(token);
  return match ? inputs.find((input) => input.type === match[1] && input.id === match[2]) : undefined;
}

function tokenForInputId(inputId: string, inputs: InputNodeChip[]): string {
  const input = inputs.find((candidate) => candidate.id === inputId);
  return input ? `[[${input.type === "text" ? "text" : input.type === "video" ? "video" : input.type === "audio" ? "audio" : "image"}:${input.id}]]` : "";
}

function ensureTextTokenSpacing(value: string): string {
  return value.replace(/[ \t]*\[\[text:([^\]]+)\]\][ \t]*/g, " [[text:$1]] ");
}

function insertChipAtRange(
  editor: HTMLElement,
  input: InputNodeChip,
  token: string,
  inputs: InputNodeChip[],
  maxImageInputs: number | undefined,
  requestedRange: Range | null
) {
  const imageInputs = inputs.filter((candidate) => candidate.type === "image");
  const imageIndex = imageInputs.findIndex((candidate) => candidate.id === input.id);
  const inactive = input.type === "image" && maxImageInputs !== undefined && imageIndex >= maxImageInputs;
  const range = requestedRange && editor.contains(requestedRange.commonAncestorContainer) ? requestedRange : document.createRange();
  if (!requestedRange || !editor.contains(requestedRange.commonAncestorContainer)) {
    range.selectNodeContents(editor);
    range.collapse(false);
  }
  range.deleteContents();
  const chip = promptInlineChip(token, input, inactive);
  if (input.type === "text") {
    const fragment = document.createDocumentFragment();
    const trailingSpace = document.createTextNode(" ");
    fragment.append(document.createTextNode(" "), chip, trailingSpace);
    range.insertNode(fragment);
    range.setStartAfter(trailingSpace);
  } else {
    range.insertNode(chip);
    range.setStartAfter(chip);
  }
  range.collapse(true);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function saveEditorRange(editor: HTMLElement | null, rangeRef: React.MutableRefObject<Range | null>) {
  if (!editor) return;
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  if (range && editor.contains(range.commonAncestorContainer)) rangeRef.current = range.cloneRange();
}

function promptDropRange(clientX: number, clientY: number, editor: HTMLElement | null): Range | null {
  if (!editor) return null;
  const rangeFromPoint = (document as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint?.(clientX, clientY);
  if (rangeFromPoint && editor.contains(rangeFromPoint.commonAncestorContainer)) return rangeFromPoint;
  const caretPosition = (document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint?.(clientX, clientY);
  if (!caretPosition || !editor.contains(caretPosition.offsetNode)) return null;
  const range = document.createRange();
  range.setStart(caretPosition.offsetNode, caretPosition.offset);
  range.collapse(true);
  return range;
}

type CorrectionSettings = {
  black: number;
  midpoint: number;
  white: number;
  shadowCurve: number;
  highlightCurve: number;
  brightness: number;
  contrast: number;
};

type ImageHistogram = {
  red: number[];
  green: number[];
  blue: number[];
  luminance: number[];
};

type ImageCorrectionDraft = {
  sourceNodeId: string;
  targetNodeId?: string;
  src: string;
  title: string;
  filename: string;
  settings: CorrectionSettings;
};

const defaultCorrectionSettings: CorrectionSettings = {
  black: 0,
  midpoint: 1,
  white: 255,
  shadowCurve: 0,
  highlightCurve: 0,
  brightness: 0,
  contrast: 0
};

function ImageCorrectionPanel({
  image,
  onApply
}: {
  image: ImageCorrectionDraft;
  onApply: (dataUrl: string, settings: CorrectionSettings) => void;
}) {
  const sourceCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [settings, setSettings] = useState<CorrectionSettings>(image.settings);
  const [histogram, setHistogram] = useState<ImageHistogram>(() => emptyHistogram());
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    setSettings(image.settings);
  }, [image.settings, image.src]);

  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      const sourceCanvas = sourceCanvasRef.current;
      const previewCanvas = previewCanvasRef.current;
      if (!sourceCanvas || !previewCanvas) return;
      const maxSide = 1200;
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const width = Math.max(1, Math.round(img.naturalWidth * scale));
      const height = Math.max(1, Math.round(img.naturalHeight * scale));
      sourceCanvas.width = width;
      sourceCanvas.height = height;
      previewCanvas.width = width;
      previewCanvas.height = height;
      const context = sourceCanvas.getContext("2d", { willReadFrequently: true });
      if (!context) return;
      context.drawImage(img, 0, 0, width, height);
      try {
        setHistogram(histogramFromImageData(context.getImageData(0, 0, width, height)));
        setLoadError("");
      } catch {
        setLoadError("Histogram is unavailable for this image source.");
      }
    };
    img.onerror = () => {
      if (!cancelled) setLoadError("Could not load image for correction.");
    };
    img.src = image.src;
    return () => {
      cancelled = true;
    };
  }, [image.src]);

  useEffect(() => {
    const sourceCanvas = sourceCanvasRef.current;
    const previewCanvas = previewCanvasRef.current;
    if (!sourceCanvas || !previewCanvas || !sourceCanvas.width || !sourceCanvas.height) return;
    const sourceContext = sourceCanvas.getContext("2d", { willReadFrequently: true });
    const previewContext = previewCanvas.getContext("2d");
    if (!sourceContext || !previewContext) return;
    try {
      const sourceData = sourceContext.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
      previewContext.putImageData(applyCorrection(sourceData, settings), 0, 0);
    } catch {
      setLoadError("Correction preview is unavailable for this image source.");
    }
  }, [settings, histogram]);

  function updateSetting(key: keyof CorrectionSettings, value: number) {
    setSettings((current) => {
      const next = { ...current, [key]: value };
      if (key === "black" && next.black >= next.white) next.black = Math.max(0, next.white - 1);
      if (key === "white" && next.white <= next.black) next.white = Math.min(255, next.black + 1);
      return next;
    });
  }

  function applyAdjusted() {
    const dataUrl = previewCanvasRef.current?.toDataURL("image/png");
    if (dataUrl) onApply(dataUrl, settings);
  }

  return (
    <div className="imageCorrectionBody">
      <canvas ref={sourceCanvasRef} className="hiddenCorrectionCanvas" />
      <div className="imageCorrectionPreview">
        <canvas ref={previewCanvasRef} aria-label={image.title} />
      </div>
      <aside className="imageCorrectionControls">
        <HistogramView histogram={histogram} />
        {loadError ? <div className="imageCorrectionError">{loadError}</div> : null}
        <CurveView settings={settings} histogram={histogram} />
        <div className="correctionControlGrid">
          <CorrectionSlider label="Black" min={0} max={254} step={1} value={settings.black} onChange={(value) => updateSetting("black", value)} />
          <CorrectionSlider label="Mid" min={0.2} max={3} step={0.01} value={settings.midpoint} onChange={(value) => updateSetting("midpoint", value)} />
          <CorrectionSlider label="White" min={1} max={255} step={1} value={settings.white} onChange={(value) => updateSetting("white", value)} />
          <CorrectionSlider label="Shadows" min={-80} max={80} step={1} value={settings.shadowCurve} onChange={(value) => updateSetting("shadowCurve", value)} />
          <CorrectionSlider label="Highlights" min={-80} max={80} step={1} value={settings.highlightCurve} onChange={(value) => updateSetting("highlightCurve", value)} />
          <CorrectionSlider label="Brightness" min={-100} max={100} step={1} value={settings.brightness} onChange={(value) => updateSetting("brightness", value)} />
          <CorrectionSlider label="Contrast" min={-100} max={100} step={1} value={settings.contrast} onChange={(value) => updateSetting("contrast", value)} />
        </div>
        <button type="button" onClick={applyAdjusted}><Check size={15} /> OK</button>
        <button type="button" onClick={() => setSettings(defaultCorrectionSettings)}><RotateCcw size={15} /> Reset</button>
      </aside>
    </div>
  );
}

function CorrectionSlider({ label, min, max, step, value, onChange }: { label: string; min: number; max: number; step: number; value: number; onChange: (value: number) => void }) {
  return (
    <label className="correctionSlider">
      <span>{label}<strong>{Number.isInteger(value) ? value : value.toFixed(2)}</strong></span>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
    </label>
  );
}

function HistogramView({ histogram }: { histogram: ImageHistogram }) {
  return (
    <div className="histogramPanel" aria-label="Input levels histogram">
      <svg viewBox="0 0 256 96" role="img">
        <HistogramArea values={histogram.luminance} color="rgba(238, 238, 238, 0.88)" />
      </svg>
    </div>
  );
}

function CurveView({ settings, histogram }: { settings: CorrectionSettings; histogram: ImageHistogram }) {
  const curvePoints = Array.from({ length: 64 }, (_, index) => {
    const input = Math.round(index / 63 * 255);
    const output = correctChannel(input, settings);
    return `${index / 63 * 256},${96 - output / 255 * 96}`;
  }).join(" ");
  return (
    <div className="curvePanel" aria-label="Curves">
      <svg viewBox="0 0 256 96" role="img">
        <HistogramPolyline values={histogram.luminance} color="rgba(246, 247, 242, 0.26)" />
        <polyline points="0,96 256,0" fill="none" stroke="rgba(246, 247, 242, 0.28)" strokeWidth="1" />
        <polyline points={curvePoints} fill="none" stroke="#f4d35e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function HistogramPolyline({ values, color }: { values: number[]; color: string }) {
  const scaled = values.map((value) => Math.log1p(value));
  const max = Math.max(1, ...scaled);
  const points = scaled.map((value, index) => `${index},${96 - value / max * 92}`).join(" ");
  return <polyline points={points} fill="none" stroke={color} strokeWidth="1.4" strokeLinejoin="round" opacity="0.9" />;
}

function HistogramArea({ values, color }: { values: number[]; color: string }) {
  const smoothed = values.map((value, index) => {
    const previous = values[Math.max(0, index - 1)] ?? value;
    const next = values[Math.min(values.length - 1, index + 1)] ?? value;
    return (previous + value * 2 + next) / 4;
  });
  const sorted = [...smoothed].sort((a, b) => a - b);
  const percentile = sorted[Math.max(0, Math.floor(sorted.length * 0.985) - 1)] ?? 1;
  const max = Math.max(1, percentile);
  const points = smoothed
    .map((value, index) => `${index},${96 - Math.sqrt(Math.min(value, max) / max) * 88}`)
    .join(" ");
  return <polygon points={`0,96 ${points} 255,96`} fill={color} stroke="rgba(255, 255, 255, 0.46)" strokeWidth="0.8" />;
}

function emptyHistogram(): ImageHistogram {
  const empty = Array.from({ length: 256 }, () => 0);
  return { red: [...empty], green: [...empty], blue: [...empty], luminance: [...empty] };
}

function histogramFromImageData(imageData: ImageData): ImageHistogram {
  const histogram = emptyHistogram();
  for (let index = 0; index < imageData.data.length; index += 4) {
    const red = imageData.data[index] ?? 0;
    const green = imageData.data[index + 1] ?? 0;
    const blue = imageData.data[index + 2] ?? 0;
    histogram.red[red] += 1;
    histogram.green[green] += 1;
    histogram.blue[blue] += 1;
    histogram.luminance[Math.round(red * 0.2126 + green * 0.7152 + blue * 0.0722)] += 1;
  }
  return histogram;
}

function applyCorrection(imageData: ImageData, settings: CorrectionSettings): ImageData {
  const output = new ImageData(new Uint8ClampedArray(imageData.data), imageData.width, imageData.height);
  for (let index = 0; index < output.data.length; index += 4) {
    output.data[index] = correctChannel(output.data[index] ?? 0, settings);
    output.data[index + 1] = correctChannel(output.data[index + 1] ?? 0, settings);
    output.data[index + 2] = correctChannel(output.data[index + 2] ?? 0, settings);
  }
  return output;
}

function correctChannel(value: number, settings: CorrectionSettings): number {
  const range = Math.max(1, settings.white - settings.black);
  let normalized = clamp((value - settings.black) / range, 0, 1);
  normalized = Math.pow(normalized, settings.midpoint);
  normalized += settings.shadowCurve / 100 * (1 - normalized) * normalized;
  normalized += settings.highlightCurve / 100 * normalized * normalized;
  let corrected = normalized * 255 + settings.brightness;
  const contrastFactor = (259 * (settings.contrast + 255)) / (255 * (259 - settings.contrast));
  corrected = contrastFactor * (corrected - 128) + 128;
  return Math.round(clamp(corrected, 0, 255));
}

function StackPreview({
  preview,
  node,
  onChangeIndex,
  onMakeMain,
  onToggleSelected
}: {
  preview: { nodeId: string; title: string; index: number };
  node: ImageNodeView | VideoNodeView | AudioNodeView | undefined;
  onChangeIndex: (index: number) => void;
  onMakeMain: (nodeId: string, index: number) => void;
  onToggleSelected: (nodeId: string, stackItemId: string) => void;
}) {
  const stack = node?.manifest.stack ?? [];
  const safeIndex = stack.length ? Math.min(Math.max(preview.index, 0), stack.length - 1) : 0;
  const item = stack[safeIndex];
  const mediaUrl = item && node ? stackMediaUrl(node.manifest.type, preview.nodeId, item.id) : "";
  const isVideo = node?.manifest.type === "video";
  const isAudio = node?.manifest.type === "audio";
  const canGoPrevious = safeIndex > 0;
  const canGoNext = safeIndex < stack.length - 1;
  const isMain = node?.manifest.activeStackIndex === safeIndex;
  const isSelected = Boolean(item && node?.manifest.selectedStackItemIds?.includes(item.id));

  return (
    <>
      <div className="previewImageWrap">
        {mediaUrl ? isVideo ? <video src={mediaUrl} controls preload="metadata" /> : isAudio ? <div className={`audioPreview${item.coverUrl ? " hasCover" : ""}`} style={audioCoverStyle(item)}><Music size={48} /><audio src={mediaUrl} controls preload="metadata" /></div> : <img src={mediaUrl} alt={preview.title} /> : <div className="previewEmpty">No media</div>}
        {canGoPrevious && (
          <button className="previewHoverZone previewHoverLeft" type="button" onClick={() => onChangeIndex(safeIndex - 1)}>
            <span><ChevronLeft size={22} strokeWidth={2.4} /></span>
          </button>
        )}
        {canGoNext && (
          <button className="previewHoverZone previewHoverRight" type="button" onClick={() => onChangeIndex(safeIndex + 1)}>
            <span><ChevronRight size={22} strokeWidth={2.4} /></span>
          </button>
        )}
      </div>
      <div className="previewControls">
        <span>{stack.length ? `${safeIndex + 1} / ${stack.length}` : "0 / 0"}</span>
        {node && item ? (
          <button type="button" aria-pressed={isSelected} onClick={() => onToggleSelected(preview.nodeId, item.id)}>
            {isSelected ? "Selected" : "Select"}
          </button>
        ) : null}
        <button type="button" disabled={!item || isMain} onClick={() => onMakeMain(preview.nodeId, safeIndex)}>Make main</button>
      </div>
    </>
  );
}

function inputChipsForNode(nodeId: string, edges: CanvasEdge[], nodeById: Map<string, NodeView>): InputNodeChip[] {
  return edges
    .filter((edge) => edge.toNodeId === nodeId && edge.kind !== "collectionItem")
    .map((edge) => nodeById.get(edge.fromNodeId))
    .filter((node): node is NodeView => Boolean(node))
    .map((node) => {
      const textNode = node.manifest.type === "text" ? node as TextNodeView : null;
      const mediaNode = node.manifest.type === "image" || node.manifest.type === "video" || node.manifest.type === "audio" ? node as ImageNodeView | VideoNodeView | AudioNodeView : null;
      return {
        id: node.canvas.id,
        title: node.manifest.title,
        type: node.manifest.type,
        previewUrl: node.previewUrl,
        text: textNode ? textNode.outputText || textNode.manifest.text : undefined,
        width: mediaNode?.activeStackItem?.width,
        height: mediaNode?.activeStackItem?.height,
        color: textNode ? textNode.manifest.color : undefined,
        activeStackIndex: mediaNode?.manifest.activeStackIndex
      };
    });
}

function nodeTypeWireColor(node: NodeView | undefined): string {
  if (!node) return "#8f9aaa";
  if (node.manifest.type === "text") return textNodeWireColor(node.manifest.color);
  if (node.manifest.type === "image") return "#9fc4ff";
  if (node.manifest.type === "video") return "#f3bf45";
  if (node.manifest.type === "audio") return "#f472b6";
  if (node.manifest.type === "collection") return "#a78bfa";
  if (node.manifest.type === "library") return "#c7d2fe";
  return "#8f9aaa";
}

function textNodeWireColor(color: TextNodeManifest["color"]): string {
  if (color === "violet") return "#ff6bd6";
  if (color === "amber") return "#d8ff4f";
  if (color === "rose") return "#ff8a5b";
  return "#2dd4bf";
}

function stackMediaUrl(type: "image" | "video" | "audio", nodeId: string, stackItemId: string): string {
  return `${apiBase}/api/libraries/current/${type}-nodes/${encodeURIComponent(nodeId)}/stack/${encodeURIComponent(stackItemId)}?v=${encodeURIComponent(stackItemId)}`;
}

function stackItemMissingKey(nodeId: string, stackItemId: string): string {
  return `${nodeId}:${stackItemId}`;
}

function audioCoverStyle(item: ImageStackItem | null | undefined): React.CSSProperties | undefined {
  return item?.coverUrl ? { "--audio-cover-url": `url("${cssUrlString(item.coverUrl)}")` } as React.CSSProperties : undefined;
}

function cssUrlString(value: string): string {
  return value.replace(/["\\\n\r]/g, "");
}

function textNodeDisplayText(node: TextNodeView): string {
  if (node.stack.length === 0) return node.manifest.text;
  return node.outputText || node.manifest.text;
}

function renderNoteLinks(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const linkPattern = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|((?:https?:\/\/|www\.)[^\s<>"']*[^\s<>"'.,!?;:)\]])/gi;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(text)) !== null) {
    if (match.index > cursor) parts.push(text.slice(cursor, match.index));
    const rawUrl = match[2] ?? match[3];
    const label = match[1] ?? rawUrl;
    const href = rawUrl.startsWith("www.") ? `https://${rawUrl}` : rawUrl;
    parts.push(
      <a
        key={`${match.index}-${rawUrl}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {label}
      </a>
    );
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

function contentPreviewUrl(node: NodeView | undefined): string {
  if (!node || node.manifest.type === "text" || node.manifest.type === "library") return "";
  return node.previewUrl ? `${apiBase}${node.previewUrl}?v=${encodeURIComponent(node.activeStackItem?.id ?? node.manifest.id)}` : "";
}

async function copyImageToClipboard(src: string) {
  if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("Image clipboard is not available in this browser.");
  const response = await fetch(src);
  const sourceBlob = await response.blob();
  const blob = sourceBlob.type === "image/png" ? sourceBlob : await imageBlobAsPng(sourceBlob);
  await navigator.clipboard.write([new ClipboardItem({ [blob.type || "image/png"]: blob })]);
}

async function imageBlobAsPng(blob: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not prepare image for clipboard.");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return await new Promise((resolve, reject) => {
    canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not convert image to PNG.")), "image/png");
  });
}

function representationLabel(type: NodeRepresentationType): string {
  if (type === "image") return "Image";
  if (type === "video") return "Video";
  if (type === "audio") return "Audio";
  return "Text";
}

function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target instanceof HTMLInputElement
    || target instanceof HTMLTextAreaElement
    || target instanceof HTMLSelectElement
    || target.isContentEditable
    || Boolean(target.closest('[contenteditable="true"]'));
}

function busyFavicon(angle: number): string {
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="#111813"/><g transform="rotate(${angle} 13 13)" fill="#8fd7b5" stroke="#d8ffe9" stroke-width="1"><path d="M13 4.5 15 6l2.4-.5 1.4 2.1-.9 2.3 1.6 2v2.2l-2.3.8-.7 2.4-2.3.7-1.7-1.8-2.4.5-1.4-2.1.9-2.3-1.6-2V10l2.3-.8.7-2.4Z"/><circle cx="13" cy="12" r="3.1" fill="#111813"/></g><g transform="rotate(${-angle} 22 22)" fill="#f3bf45" stroke="#ffe785" stroke-width=".85"><path d="M22 15.3 23.5 17l2.1-.1.7 2-1.5 1.5.4 2.1-1.9.9-1.6-1.4-2.1.5-.9-1.9 1.3-1.7-.5-2.1 1.9-.9Z"/><circle cx="22" cy="19.3" r="2" fill="#111813"/></g></svg>`)}`;
}

async function downloadPreview(previewUrl: string, title: string) {
  if (!previewUrl) return;
  const response = await fetch(previewUrl);
  const blob = await response.blob();
  const video = blob.type.startsWith("video/");
  const extension = blob.type === "video/webm" ? ".webm" : blob.type === "video/quicktime" ? ".mov" : video ? ".mp4" : ".png";
  const filename = `${title || (video ? "video" : "image")}${extension}`;
  const picker = window.showSaveFilePicker;
  if (picker) {
    const handle = await picker({
      suggestedName: filename,
      types: [{ description: video ? "Video" : "Image", accept: { [blob.type || "image/png"]: video ? [extension] : [".png", ".jpg", ".jpeg", ".webp"] } }]
    });
    const writable = await handle.createWritable();
    await writable.write(blob);
    await writable.close();
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  URL.revokeObjectURL(link.href);
  link.remove();
}

function downloadBlob(blob: Blob, filename: string) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  URL.revokeObjectURL(link.href);
  link.remove();
}

function safeDownloadName(value: string): string {
  return (value || "project").replace(/[<>:"/\\|?*\u0000-\u001F]/g, "-").replace(/\s+/g, " ").trim() || "project";
}

function useStoredSetting<T extends string>(key: string, fallback: T, allowed: readonly T[]): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const stored = localStorage.getItem(key);
    if (stored === "hex" && allowed.includes("grid" as T)) return "grid" as T;
    return stored && allowed.includes(stored as T) ? stored as T : fallback;
  });

  function update(next: T) {
    localStorage.setItem(key, next);
    setValue(next);
  }

  return [value, update];
}

function useStoredJsonSetting<T>(key: string, fallback: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    const stored = localStorage.getItem(key);
    if (!stored) return fallback;
    try {
      return JSON.parse(stored) as T;
    } catch {
      return fallback;
    }
  });

  function update(next: T) {
    localStorage.setItem(key, JSON.stringify(next));
    setValue(next);
  }

  return [value, update];
}

function mapLibraryNode(library: LibrarySnapshot, nodeId: string, x: number, y: number): LibrarySnapshot {
  return {
    ...library,
    canvas: library.canvas ? {
      ...library.canvas,
      nodes: library.canvas.nodes.map((node) => node.id === nodeId ? { ...node, x, y } : node)
    } : library.canvas,
    nodes: library.nodes.map((node) => node.canvas.id === nodeId ? { ...node, canvas: { ...node.canvas, x, y } } : node)
  };
}

function mapLibraryNodes(library: LibrarySnapshot, positions: { id: string; x: number; y: number }[]): LibrarySnapshot {
  const byId = new Map(positions.map((position) => [position.id, position]));
  return {
    ...library,
    canvas: library.canvas ? {
      ...library.canvas,
      nodes: library.canvas.nodes.map((node) => {
        const position = byId.get(node.id);
        return position ? { ...node, x: position.x, y: position.y } : node;
      })
    } : library.canvas,
    nodes: library.nodes.map((node) => {
      const position = byId.get(node.canvas.id);
      return position ? { ...node, canvas: { ...node.canvas, x: position.x, y: position.y } } : node;
    })
  };
}

function canvasStyle(background: BackgroundName, viewport: CanvasViewport): React.CSSProperties {
  const scale = viewport.scale ?? 1;
  const style: React.CSSProperties = {
    backgroundPosition: `${viewport.x}px ${viewport.y}px`
  };
  if (background === "dots") style.backgroundSize = `${22 * scale}px ${22 * scale}px`;
  if (background === "grid") style.backgroundSize = `${28 * scale}px ${28 * scale}px`;
  if (background === "gears") style.backgroundSize = `${922 * scale}px ${614 * scale}px`;
  return style;
}

function canvasMiniMapNodeRect(node: CanvasNode) {
  return {
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height + nodeTitleHeight
  };
}

function canvasMiniMapBounds(
  nodes: NodeView[],
  visibleRect: { x: number; y: number; width: number; height: number },
  folderRects: Array<{ x: number; y: number; width: number; height: number }> = []
) {
  const rects = [visibleRect, ...nodes.map((node) => canvasMiniMapNodeRect(node.canvas)), ...folderRects];
  const minX = Math.min(...rects.map((rect) => rect.x));
  const minY = Math.min(...rects.map((rect) => rect.y));
  const maxX = Math.max(...rects.map((rect) => rect.x + rect.width));
  const maxY = Math.max(...rects.map((rect) => rect.y + rect.height));
  const padding = 160;
  return {
    x: minX - padding,
    y: minY - padding,
    width: Math.max(1, maxX - minX + padding * 2),
    height: Math.max(1, maxY - minY + padding * 2)
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nodeInputPoint(node: CanvasNode) {
  return { x: node.x, y: node.y + (node.type === "collection" ? node.height / 2 : nodeTitleHeight + node.height / 2) };
}

function isScrollableWheelTarget(target: EventTarget | null, boundary: Element): boolean {
  if (!(target instanceof Element)) return false;
  let element: Element | null = target;
  while (element && element !== boundary) {
    if (element.hasAttribute("data-canvas-wheel-scroll")) return true;
    if (element instanceof HTMLElement) {
      const { overflowX, overflowY } = window.getComputedStyle(element);
      const { scrollHeight, clientHeight, scrollWidth, clientWidth } = element;
      const scrollsVertically = /auto|scroll|overlay/.test(overflowY) && scrollHeight > clientHeight;
      const scrollsHorizontally = /auto|scroll|overlay/.test(overflowX) && scrollWidth > clientWidth;
      if (scrollsVertically || scrollsHorizontally) return true;
    }
    element = element.parentElement;
  }
  return false;
}

function nodeOutputPoint(node: CanvasNode) {
  return { x: node.x + node.width, y: node.y + (node.type === "collection" ? node.height / 2 : nodeTitleHeight + node.height / 2) };
}

function edgeMidpoint(edge: CanvasEdge, nodeById: Map<string, CanvasNode>): { x: number; y: number } | null {
  const from = nodeById.get(edge.fromNodeId);
  const to = nodeById.get(edge.toNodeId);
  if (!from || !to) return null;
  const start = nodeOutputPoint(from);
  const end = nodeInputPoint(to);
  return { x: (start.x + end.x) / 2, y: (start.y + end.y) / 2 };
}

function withImageCorrectionEdge(canvas: CanvasDocument, sourceNodeId: string, targetNodeId: string, settings: CorrectionSettings): CanvasDocument {
  const edges = canvas.edges ?? [];
  const hasEdge = edges.some((edge) => edge.fromNodeId === sourceNodeId && edge.toNodeId === targetNodeId);
  return {
    ...canvas,
    edges: hasEdge
      ? edges.map((edge) => edge.fromNodeId === sourceNodeId && edge.toNodeId === targetNodeId ? { ...edge, kind: "imageCorrection", correction: settings } : edge)
      : [...edges, { id: `edge_${Date.now().toString(36)}`, fromNodeId: sourceNodeId, toNodeId: targetNodeId, kind: "imageCorrection", correction: settings }]
  };
}

function withDrawingEdge(canvas: CanvasDocument, sourceNodeId: string, targetNodeId: string, drawingSourceStackItemId?: string): CanvasDocument {
  const edges = canvas.edges ?? [];
  const hasEdge = edges.some((edge) => edge.fromNodeId === sourceNodeId && edge.toNodeId === targetNodeId);
  return {
    ...canvas,
    edges: hasEdge
      ? edges.map((edge) => edge.fromNodeId === sourceNodeId && edge.toNodeId === targetNodeId ? { ...edge, kind: "drawing", drawingSourceStackItemId } : edge)
      : [...edges, { id: `edge_${Date.now().toString(36)}`, fromNodeId: sourceNodeId, toNodeId: targetNodeId, kind: "drawing", drawingSourceStackItemId }]
  };
}

function normalizedRect(x1: number, y1: number, x2: number, y2: number) {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    width: Math.abs(x2 - x1),
    height: Math.abs(y2 - y1)
  };
}

function rectIntersects(rect: { x: number; y: number; width: number; height: number }, node: CanvasNode) {
  return node.x < rect.x + rect.width && node.x + node.width > rect.x && node.y < rect.y + rect.height && node.y + node.height > rect.y;
}

function selectionRectStyle(x1: number, y1: number, x2: number, y2: number): React.CSSProperties {
  const rect = normalizedRect(x1, y1, x2, y2);
  return { left: rect.x, top: rect.y, width: rect.width, height: rect.height };
}

async function apiGet<T>(path: string): Promise<T> {
  const response = await fetchApi(path);
  if (!response.ok) throw new Error(await apiErrorMessage(response));
  return response.json() as Promise<T>;
}

async function apiPut<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchApi(path, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error(await apiErrorMessage(response));
  return response.json() as Promise<T>;
}

async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const response = await fetchApi(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok) throw await apiResponseError(response);
  return response.json() as Promise<T>;
}

async function apiResponseError(response: Response): Promise<ApiResponseError> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return new ApiResponseError(response.statusText || `HTTP ${response.status}`, response.status);
  }
  const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  const message = ["error", "message", "detail", "msg"]
    .map((key) => record[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?? (typeof parsed === "string" ? parsed : JSON.stringify(record).slice(0, 700));
  return new ApiResponseError(
    message.trim() || response.statusText || `HTTP ${response.status}`,
    response.status,
    typeof record.errorCode === "string" ? record.errorCode : undefined,
    typeof record.providerId === "string" ? record.providerId : undefined
  );
}

function apiErrorDetails(error: unknown): { errorCode?: string; providerId?: string } {
  return error instanceof ApiResponseError ? { errorCode: error.errorCode, providerId: error.providerId } : {};
}

function successfulProviderId(selection: ModelRouteSelection, availableExecutionProviders: string[]): string | undefined {
  return selection.executionProvider === "auto" ? availableExecutionProviders[0] : selection.executionProvider;
}

function dockedCollectionEdgePath(start: { x: number; y: number }, end: { x: number; y: number }) {
  const verticalApproach = Math.max(70, Math.min(180, Math.abs(end.y - start.y) * 0.4));
  return `M ${start.x} ${start.y} C ${start.x + 80} ${start.y}, ${end.x} ${end.y + verticalApproach}, ${end.x} ${end.y}`;
}

async function apiDelete<T>(path: string): Promise<T> {
  const response = await fetchApi(path, { method: "DELETE" });
  if (!response.ok) throw new Error(await apiErrorMessage(response));
  return response.json() as Promise<T>;
}

async function apiErrorMessage(response: Response): Promise<string> {
  if (response.status === 413) return localJsonUploadTooLargeMessage();
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return response.statusText || `HTTP ${response.status}`;
  }
  if (parsed && typeof parsed === "object") {
    const record = parsed as Record<string, unknown>;
    for (const key of ["error", "message", "detail", "msg"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return JSON.stringify(record).slice(0, 700);
  }
  return typeof parsed === "string" && parsed.trim() ? parsed.trim() : response.statusText || `HTTP ${response.status}`;
}

const apiUnavailableMessage = `Local API is not reachable at ${apiBase}. Start SnarkRoute with start-snarkroute.bat or run corepack pnpm start:snarkroute.`;

async function fetchApi(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(`${apiBase}${path}`, init);
  } catch (error) {
    if (error instanceof TypeError) throw new Error(apiUnavailableMessage);
    throw error;
  }
}

function fileToBase64(file: File): Promise<string> {
  assertLocalJsonUploadSize(file);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(file.size > localJsonUploadLimitBytes ? localJsonUploadTooLargeMessage(file) : "Could not read dropped image."));
    reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
    reader.readAsDataURL(file);
  });
}

function assertLocalJsonUploadSize(file: File) {
  if (file.size > localJsonUploadLimitBytes) throw new Error(localJsonUploadTooLargeMessage(file));
}

function localJsonUploadTooLargeMessage(file?: File): string {
  const fileSize = file ? ` (${formatBytes(file.size)})` : "";
  return `Image file${fileSize} is too large to insert through local JSON upload. Use an image file under ${formatBytes(localJsonUploadLimitBytes)} or import it from a local library folder.`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 10 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function clipboardImageFile(data: DataTransfer | null): File | null {
  const fromFiles = [...(data?.files ?? [])].find(isImageFile);
  if (fromFiles) return fromFiles;
  const imageItem = [...(data?.items ?? [])].find((item) => item.kind === "file" && /^image\/(png|jpeg|webp)$/i.test(item.type));
  return imageItem?.getAsFile() ?? null;
}

function pasteTargetIgnoresImageFiles(target: EventTarget | null): boolean {
  const element = target instanceof HTMLElement ? target : null;
  return Boolean(element?.closest("input, textarea, select, [contenteditable='true'], .promptRichEditor"));
}

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|webp)$/i.test(file.name);
}

function isVideoFile(file: File): boolean {
  return file.type.startsWith("video/") || /\.(mp4|webm|mov)$/i.test(file.name);
}

function isAudioFile(file: File): boolean {
  return file.type.startsWith("audio/") || /\.(mp3|wav|ogg|m4a|flac)$/i.test(file.name);
}

function isTextFile(file: File): boolean {
  return file.type.startsWith("text/") || /\.(md|txt)$/i.test(file.name);
}

function canImportNodePackageFilename(filename: string): boolean {
  return /\.snarknode$/i.test(filename) || /\.node\.json$/i.test(filename);
}

function canImportCanvasSettingsFilename(filename: string): boolean {
  return /\.snarksettings\.zip$/i.test(filename) || /\.snarkbuttons\.json$/i.test(filename);
}

function safeArchivePathSegment(filename: string): string {
  return filename.replace(/[\\/:"*?<>|]+/g, "-").replace(/^\.+/, "").trim() || "package.snarknode";
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.slice(index, index + chunkSize));
  }
  return btoa(binary);
}

function chooseLocalFolderAction(scan: LocalLibraryScanResult): "open" | "image" | "text" | "video" | "audio" | null {
  const actions: Array<{ key: "open" | "image" | "text" | "video" | "audio"; label: string }> = [
    { key: "open", label: "Open as Library" }
  ];
  if (scan.assets.some((asset) => asset.kind === "image" && /\.(png|jpe?g|webp)$/i.test(asset.relativePath))) actions.push({ key: "image", label: "Create Image Stack from folder" });
  if (scan.assets.some((asset) => asset.kind === "text" || Boolean(asset.embeddedPrompt))) actions.push({ key: "text", label: "Create Text Stack from folder" });
  if (scan.assets.some((asset) => asset.kind === "video")) actions.push({ key: "video", label: "Create Video Stack from folder" });
  if (scan.assets.some((asset) => asset.kind === "audio")) actions.push({ key: "audio", label: "Create Audio Stack from folder" });

  const message = [
    `${scan.title} contains ${scan.assets.length} artifact(s). Choose what to create:`,
    ...actions.map((action, index) => `${index + 1}. ${action.label}`),
    `${actions.length + 1}. Cancel`
  ].join("\n");
  const choice = window.prompt(message, actions.length > 1 ? "2" : "1")?.trim();
  const index = Number(choice) - 1;
  return Number.isInteger(index) && index >= 0 && index < actions.length ? actions[index].key : null;
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {window.location.pathname === "/tech-radar" ? <TechRadar /> : <App />}
  </React.StrictMode>
);
