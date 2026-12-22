import type { StoreApi } from 'zustand';
import type {
  FactoryEdge,
  FactoryGraph,
  FactoryNode,
  ResourceNodePurity,
  SavedFactoryDocument,
} from '../types/graph';
import type { ModLayerSummary, ModProfile, ModProfileId } from '../types/profile';
import type { SolverResult } from '../types/solver';
import type { AlignMode } from '../utils/alignment';
import type { SfmdDocument, SfmdImportResult } from '../utils/sfmdImporter';
import type { LayoutOptions } from '../layout/types';
import type { GameRulesSettings } from '../types/gameRules';
import type { PlannerConstraints } from '../types/plannerConstraints';

export type ColorMode = 'dark' | 'light';
export type ConnectionStyle = 'curved' | 'angled' | 'avoidance';
export type GridStyle = 'lines' | 'dots';
export type ActiveView = 'flow' | 'layout';
export type SettingsTabId = 'rules' | 'planner' | 'canvas' | 'layout';

export interface CanvasSettings {
  gridSize: number;
  snapToGrid: boolean;
  showGrid: boolean;
  gridStyle: GridStyle;
  showAlignmentGuides: boolean;
  connectionStyle: ConnectionStyle;
}

export interface ProfileSlice {
  profileId: ModProfileId;
  /** Pristine unmerged base profile (used when toggling Additional Mod layers on/off). */
  rawBaseProfile: ModProfile | null;
  /** Layer-merged profile before Game Rules (Power/Creative) are applied. */
  baseProfile: ModProfile | null;
  profile: ModProfile | null;
  profileLoading: boolean;
  profileError: string | null;
  /** Toggleable Additional Mod layers available for this build. */
  modLayerCatalog: ModLayerSummary[];
  /** Layer IDs currently merged onto the base profile. */
  enabledModLayerIds: string[];
  /** Merge error shown in the Additional Mods menu (e.g. a clash between two layers). */
  modLayerError: string | null;
  gameRules: GameRulesSettings;
  plannerConstraints: PlannerConstraints;
  selectedBeltTierId: string;
  selectedPipeTierId: string;
  maxUnlockedTier: number;
  allowAlternates: boolean;

  loadProfile: (id: ModProfileId, resetGraph?: boolean, layerIds?: string[]) => Promise<void>;
  setEnabledModLayerIds: (ids: string[]) => Promise<void>;
  updateGameRules: (patch: Partial<GameRulesSettings>) => void;
  resetGameRules: () => void;
  updatePlannerConstraints: (patch: Partial<PlannerConstraints>) => void;
  resetPlannerConstraints: () => void;
  setSelectedBeltTierId: (tierId: string) => void;
  setSelectedPipeTierId: (tierId: string) => void;
  setMaxUnlockedTier: (tier: number) => void;
  setAllowAlternates: (allow: boolean) => void;
}

export interface UiSlice {
  colorMode: ColorMode;
  leftPaneOpen: boolean;
  rightPaneOpen: boolean;
  canvasSettings: CanvasSettings;
  activeView: ActiveView;
  layoutOptions: LayoutOptions;
  selectedNodeIds: string[];
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  searchQuery: string;
  wizardOpen: boolean;
  /** When set, the wizard opens in Power Setup mode with this MW demand prefilled. */
  wizardPowerPrefillMW: number | null;
  settingsRequest: { tab: SettingsTabId; nonce: number } | null;

  setColorMode: (mode: ColorMode) => void;
  toggleColorMode: () => void;
  setLeftPaneOpen: (open: boolean) => void;
  toggleLeftPane: () => void;
  setRightPaneOpen: (open: boolean) => void;
  toggleRightPane: () => void;
  updateCanvasSettings: (patch: Partial<CanvasSettings>) => void;
  setActiveView: (view: ActiveView) => void;
  updateLayoutOptions: (patch: Partial<LayoutOptions>) => void;
  setSearchQuery: (query: string) => void;
  setWizardOpen: (open: boolean) => void;
  openPowerSetup: (demandMW: number | null) => void;
  clearWizardPowerPrefill: () => void;
  openSettingsTab: (tab: SettingsTabId) => void;
  selectNode: (id: string | null) => void;
  setSelectedNodeIds: (ids: string[]) => void;
  applyNodeSelectionChanges: (changes: Array<{ id: string; selected: boolean }>) => void;
  selectEdge: (id: string | null) => void;
}

export interface SubGraphSlice {
  activeSubGraphPath: string[];

  enterSubGraph: (subGraphId: string) => void;
  navigateToBreadcrumb: (depth: number) => void;
  setActiveSubGraphPath: (path: string[], keepSelection?: boolean) => void;
  wrapNodesInSubGraph: (nodeIds: string[], label: string) => void;
  exposePortOnCurrentSubGraph: (
    direction: 'input' | 'output',
    internalNodeId: string,
    itemId: string,
    label: string,
    internalHandleId?: string,
    targetPath?: string[]
  ) => void;
  removeSubGraphPort: (subGraphId: string, portId: string) => void;
  insertGraphFragment: (fragment: FactoryGraph, wrapAsSubGraphLabel?: string) => void;
}

export interface GraphSlice {
  graph: FactoryGraph;
  past: FactoryGraph[];
  future: FactoryGraph[];

  commitGraph: (nextGraph: FactoryGraph) => void;
  updateActiveScope: (updater: (scope: FactoryGraph) => FactoryGraph, recordHistory?: boolean) => void;
  moveNodesInActiveScope: (
    positions: Map<string, { x: number; y: number }>,
    commitHistoryFrom?: FactoryGraph | null
  ) => void;
  addNode: (node: FactoryNode) => void;
  addMachineByRecipe: (
    recipeId: string,
    position?: { x: number; y: number },
    purity?: ResourceNodePurity
  ) => void;
  updateNode: (nodeId: string, patch: Partial<FactoryNode>) => void;
  deleteNode: (nodeId: string) => void;
  deleteNodes: (nodeIds: string[]) => void;
  addEdge: (edge: FactoryEdge) => void;
  updateEdge: (edgeId: string, patch: Partial<FactoryEdge>) => void;
  deleteEdge: (edgeId: string) => void;
  applyDiagnosticFix: (
    action: 'INSERT_PRIORITY_MERGER' | 'INSERT_OVERFLOW_SINK',
    targetEdgeId: string,
    itemId: string,
    targetNodeId?: string
  ) => void;
  undo: () => void;
  redo: () => void;
}

export interface CanvasOpsSlice {
  autoScaleUpstreamOfNode: (nodeId: string) => void;
  lockUpstreamAutoScaleOfNode: (nodeId: string) => void;
  autoScaleDownstreamOfNode: (nodeId: string) => void;
  lockDownstreamAutoScaleOfNode: (nodeId: string) => void;
  tidyLayoutActiveScope: (measuredDims?: Record<string, { width: number; height: number }>) => void;
  alignSelectedNodes: (
    mode: AlignMode,
    measuredDims?: Record<string, { width: number; height: number }>
  ) => void;
  autoLayoutActiveScope: () => void;
  copySelection: () => void;
  pasteClipboard: () => void;
  duplicateSelection: () => void;
  clearCanvas: () => void;
  resetToStarter: () => void;
  loadDeadlockDemo: () => void;
}

export interface DocumentSlice {
  factoryName: string;
  solverResult: SolverResult | null;
  solving: boolean;

  setFactoryName: (name: string) => void;
  exportDocument: () => SavedFactoryDocument;
  importDocument: (doc: SavedFactoryDocument) => Promise<void>;
  importSfmdDocument: (doc: SfmdDocument, name?: string) => SfmdImportResult;
  runSolve: () => void;
}

export type FactoryStoreState = ProfileSlice &
  UiSlice &
  SubGraphSlice &
  GraphSlice &
  CanvasOpsSlice &
  DocumentSlice;

export type FactoryState = FactoryStoreState;

export type StoreSet = StoreApi<FactoryStoreState>['setState'];
export type StoreGet = StoreApi<FactoryStoreState>['getState'];

export interface StoreSliceContext {
  scheduleSolve: () => void;
  scheduleAutosave: () => void;
}
