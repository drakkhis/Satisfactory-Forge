import type { LayoutOptions } from '../../layout/types';
import {
  isCompactViewport,
  loadActiveView,
  loadCanvasSettings,
  loadColorMode,
  loadLayoutOptions,
  loadPaneState,
  saveActiveView,
  saveCanvasSettings,
  saveColorMode,
  saveLayoutOptions,
  savePaneState,
} from '../persistence';
import type { CanvasSettings, ColorMode, StoreGet, StoreSet, UiSlice } from '../types';
import { applyProfileTheme } from './profileSlice';

export function createUiSlice(set: StoreSet, get: StoreGet): UiSlice {
  const initialPanes = loadPaneState();

  return {
    colorMode: loadColorMode(),
    leftPaneOpen: initialPanes.left,
    rightPaneOpen: initialPanes.right,
    canvasSettings: loadCanvasSettings(),
    activeView: loadActiveView(),
    layoutOptions: loadLayoutOptions(),
    selectedNodeIds: [],
    selectedNodeId: null,
    selectedEdgeId: null,
    searchQuery: '',
    wizardOpen: false,
    wizardPowerPrefillMW: null,
    settingsRequest: null,

    setColorMode: (mode) => {
      saveColorMode(mode);
      set({ colorMode: mode });
      applyProfileTheme(get().profile, mode);
    },

    toggleColorMode: () => {
      const next: ColorMode = get().colorMode === 'dark' ? 'light' : 'dark';
      get().setColorMode(next);
    },

    setLeftPaneOpen: (open) => {
      const compact = isCompactViewport();
      const nextRight = compact && open ? false : get().rightPaneOpen;
      if (!compact) savePaneState(open, nextRight);
      set({ leftPaneOpen: open, rightPaneOpen: nextRight });
    },

    toggleLeftPane: () => {
      const next = !get().leftPaneOpen;
      get().setLeftPaneOpen(next);
    },

    setRightPaneOpen: (open) => {
      const compact = isCompactViewport();
      const nextLeft = compact && open ? false : get().leftPaneOpen;
      if (!compact) savePaneState(nextLeft, open);
      set({ leftPaneOpen: nextLeft, rightPaneOpen: open });
    },

    toggleRightPane: () => {
      const next = !get().rightPaneOpen;
      get().setRightPaneOpen(next);
    },

    updateCanvasSettings: (patch) => {
      const current = get().canvasSettings;
      const next: CanvasSettings = {
        ...current,
        ...patch,
        gridSize:
          patch.gridSize !== undefined && Number.isFinite(patch.gridSize)
            ? Math.max(20, Math.min(320, Math.round(patch.gridSize)))
            : current.gridSize,
      };
      saveCanvasSettings(next);
      set({ canvasSettings: next });
    },

    setActiveView: (view) => {
      saveActiveView(view);
      set({ activeView: view });
    },

    updateLayoutOptions: (patch) => {
      const next: LayoutOptions = {
        ...get().layoutOptions,
        ...patch,
      };
      saveLayoutOptions(next);
      set({ layoutOptions: next });
    },

    setSearchQuery: (query) => set({ searchQuery: query }),
    setWizardOpen: (open) => set({ wizardOpen: open }),
    openPowerSetup: (demandMW) =>
      set({ wizardOpen: true, wizardPowerPrefillMW: demandMW }),
    clearWizardPowerPrefill: () => set({ wizardPowerPrefillMW: null }),
    openSettingsTab: (tab) =>
      set((s) => ({
        settingsRequest: { tab, nonce: (s.settingsRequest?.nonce ?? 0) + 1 },
      })),

    selectNode: (id) =>
      set((s) => ({
        selectedNodeIds: id ? [id] : [],
        selectedNodeId: id,
        selectedEdgeId: id ? null : s.selectedEdgeId,
      })),

    setSelectedNodeIds: (ids) => {
      const unique = Array.from(new Set(ids));
      set((s) => ({
        selectedNodeIds: unique,
        selectedNodeId: unique.length === 1 ? unique[0] : null,
        selectedEdgeId: unique.length > 0 ? null : s.selectedEdgeId,
      }));
    },

    applyNodeSelectionChanges: (changes) => {
      if (changes.length === 0) return;
      set((s) => {
        const next = new Set(s.selectedNodeIds);
        for (const ch of changes) {
          if (ch.selected) next.add(ch.id);
          else next.delete(ch.id);
        }
        const arr = Array.from(next);
        return {
          selectedNodeIds: arr,
          selectedNodeId: arr.length === 1 ? arr[0] : null,
          selectedEdgeId: arr.length > 0 ? null : s.selectedEdgeId,
        };
      });
    },

    selectEdge: (id) =>
      set((s) => ({
        selectedEdgeId: id,
        selectedNodeIds: id ? [] : s.selectedNodeIds,
        selectedNodeId: id ? null : s.selectedNodeId,
      })),
  };
}
