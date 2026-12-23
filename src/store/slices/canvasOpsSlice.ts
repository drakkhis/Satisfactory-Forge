import type { FactoryGraph } from '../../types/graph';
import { alignNodesInScope } from '../../utils/alignment';
import { autoLayoutGraph, tidyLayoutGraph } from '../../utils/layout';
import { autoCompleteFactoryScope } from '../../wizard/autoComplete';
import {
  cloneFragmentWithFreshIds,
  collectDownstreamNodeIds,
  collectUpstreamNodeIds,
  findNodeScopePath,
  getScopeAtPath,
  updateScopeAtPath,
} from '../graphOps';
import { buildDeadlockDemoGraph, buildStarterGraph } from '../starterGraphs';
import type { CanvasOpsSlice, StoreGet, StoreSet } from '../types';

let clipboardFragment: FactoryGraph | null = null;

export function createCanvasOpsSlice(set: StoreSet, get: StoreGet): CanvasOpsSlice {
  return {
    autoScaleUpstreamOfNode: (nodeId) => {
      const s = get();
      const solvedNodes = s.solverResult?.nodes;
      const activeScope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      const targetPath = activeScope.nodes.some((n) => n.id === nodeId)
        ? s.activeSubGraphPath
        : findNodeScopePath(s.graph, nodeId)?.path ?? s.activeSubGraphPath;

      const nextGraph = updateScopeAtPath(s.graph, targetPath, (scope) => {
        const upstreamIds = collectUpstreamNodeIds(scope, nodeId);
        if (upstreamIds.size === 0) return scope;
        return {
          ...scope,
          nodes: scope.nodes.map((n) => {
            if (n.id === nodeId && n.kind === 'machine' && n.autoScale) {
              const solvedCount = solvedNodes?.[n.id]?.computedMachineCount;
              const bakedCount =
                solvedCount && solvedCount > 0
                  ? s.plannerConstraints.noUnderclocking
                    ? Math.max(1, Math.ceil(solvedCount - 1e-5))
                    : Math.round(solvedCount * 1000) / 1000
                  : n.machineCount || 1;
              return {
                ...n,
                autoScale: false,
                machineCount: bakedCount,
              };
            }
            if (!upstreamIds.has(n.id)) return n;
            if (n.kind === 'machine') {
              return {
                ...n,
                autoScale: true,
                machineCount: n.machineCount > 0 ? n.machineCount : 1,
              };
            }
            if (n.kind === 'source') {
              // Never touch resources locked to a fixed limit!
              if (n.locked) return n;
              return { ...n, autoSupply: true };
            }
            return n;
          }),
        };
      });
      if (nextGraph !== s.graph) {
        get().commitGraph(nextGraph);
      }
    },

    lockUpstreamAutoScaleOfNode: (nodeId) => {
      const s = get();
      const solvedNodes = s.solverResult?.nodes;
      const activeScope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      const targetPath = activeScope.nodes.some((n) => n.id === nodeId)
        ? s.activeSubGraphPath
        : findNodeScopePath(s.graph, nodeId)?.path ?? s.activeSubGraphPath;

      const nextGraph = updateScopeAtPath(s.graph, targetPath, (scope) => {
        const upstreamIds = collectUpstreamNodeIds(scope, nodeId);
        if (upstreamIds.size === 0) return scope;
        return {
          ...scope,
          nodes: scope.nodes.map((n) => {
            if (!upstreamIds.has(n.id)) return n;
            if (n.kind === 'machine' && n.autoScale) {
              const solvedCount = solvedNodes?.[n.id]?.computedMachineCount;
              const bakedCount =
                solvedCount && solvedCount > 0
                  ? s.plannerConstraints.noUnderclocking
                    ? Math.max(1, Math.ceil(solvedCount - 1e-5))
                    : Math.round(solvedCount * 1000) / 1000
                  : n.machineCount || 1;
              return {
                ...n,
                autoScale: false,
                machineCount: bakedCount,
              };
            }
            if (n.kind === 'source' && n.autoSupply && !n.locked) {
              const solvedOut = solvedNodes?.[n.id]?.outputRates[n.itemId];
              return {
                ...n,
                autoSupply: false,
                ratePerMin:
                  solvedOut && solvedOut > 0
                    ? Math.round(solvedOut * 1000) / 1000
                    : n.ratePerMin,
              };
            }
            return n;
          }),
        };
      });
      if (nextGraph !== s.graph) {
        get().commitGraph(nextGraph);
      }
    },

    autoScaleDownstreamOfNode: (nodeId) => {
      const s = get();
      const solvedNodes = s.solverResult?.nodes;
      const profile = s.profile;
      const activeScope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      const targetPath = activeScope.nodes.some((n) => n.id === nodeId)
        ? s.activeSubGraphPath
        : findNodeScopePath(s.graph, nodeId)?.path ?? s.activeSubGraphPath;

      const nextGraph = updateScopeAtPath(s.graph, targetPath, (scope) => {
        const startNode = scope.nodes.find((n) => n.id === nodeId);
        const downstreamIds = collectDownstreamNodeIds(scope, nodeId);
        if (!startNode || downstreamIds.size === 0) return scope;

        // Track items supplied/produced along the anchor's downstream chain so we never turn on
        // autoSupply/autoScale for a parallel supplier of the same item (which would bypass this anchor).
        const downstreamProducedItems = new Set<string>();
        if (startNode.kind === 'source') {
          downstreamProducedItems.add(startNode.itemId);
        } else if (startNode.kind === 'machine' && profile) {
          const startRec = profile.recipes[startNode.recipeId];
          if (startRec) {
            for (const o of startRec.outputs) downstreamProducedItems.add(o.itemId);
          }
        }
        for (const n of scope.nodes) {
          if (downstreamIds.has(n.id) && n.kind === 'machine' && profile) {
            const rec = profile.recipes[n.recipeId];
            if (rec) {
              for (const o of rec.outputs) downstreamProducedItems.add(o.itemId);
            }
          }
        }

        // Collect co-ingredient upstream nodes feeding downstream machines (e.g. Coal/Limestone in a
        // multi-ingredient chain) so unlocked sibling inputs scale up with the anchor while locked limits hold.
        const coUpstreamIds = new Set<string>();
        for (const n of scope.nodes) {
          if (downstreamIds.has(n.id) && n.kind === 'machine') {
            for (const uid of collectUpstreamNodeIds(scope, n.id)) {
              if (uid !== nodeId && !downstreamIds.has(uid)) {
                coUpstreamIds.add(uid);
              }
            }
          }
        }

        return {
          ...scope,
          nodes: scope.nodes.map((n) => {
            if (n.id === nodeId) {
              if (n.kind === 'source') {
                return {
                  ...n,
                  autoSupply: false,
                  locked: true,
                };
              }
              if (n.kind === 'machine' && n.autoScale) {
                const solvedCount = solvedNodes?.[n.id]?.computedMachineCount;
                const bakedCount =
                  solvedCount && solvedCount > 0
                    ? s.plannerConstraints.noUnderclocking
                      ? Math.max(1, Math.ceil(solvedCount - 1e-5))
                      : Math.round(solvedCount * 1000) / 1000
                    : n.machineCount || 1;
                return {
                  ...n,
                  autoScale: false,
                  machineCount: bakedCount,
                };
              }
              return n;
            }

            if (downstreamIds.has(n.id)) {
              if (n.kind === 'machine') {
                return {
                  ...n,
                  autoScale: true,
                  machineCount: n.machineCount > 0 ? n.machineCount : 1,
                };
              }
              return n;
            }

            if (coUpstreamIds.has(n.id)) {
              if (n.kind === 'source') {
                // Recalculate all other co-ingredient resources (even if previously locked) to match
                // the edited supply anchor; only guard against parallel sources of the same anchored item
                // that would bypass this supply node's cap.
                if (downstreamProducedItems.has(n.itemId)) return n;
                return { ...n, locked: false, autoSupply: true };
              }
              if (n.kind === 'machine' && profile) {
                const rec = profile.recipes[n.recipeId];
                // Never make a parallel producer of an item already supplied by the anchored chain unlimited
                if (!rec || rec.outputs.some((o) => downstreamProducedItems.has(o.itemId))) return n;
                return {
                  ...n,
                  autoScale: true,
                  machineCount: n.machineCount > 0 ? n.machineCount : 1,
                };
              }
            }

            return n;
          }),
        };
      });
      if (nextGraph !== s.graph) {
        get().commitGraph(nextGraph);
      }
    },

    lockDownstreamAutoScaleOfNode: (nodeId) => {
      const s = get();
      const solvedNodes = s.solverResult?.nodes;
      const activeScope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      const targetPath = activeScope.nodes.some((n) => n.id === nodeId)
        ? s.activeSubGraphPath
        : findNodeScopePath(s.graph, nodeId)?.path ?? s.activeSubGraphPath;

      const nextGraph = updateScopeAtPath(s.graph, targetPath, (scope) => {
        const downstreamIds = collectDownstreamNodeIds(scope, nodeId);
        if (downstreamIds.size === 0) return scope;

        const coUpstreamIds = new Set<string>();
        for (const n of scope.nodes) {
          if (downstreamIds.has(n.id) && n.kind === 'machine') {
            for (const uid of collectUpstreamNodeIds(scope, n.id)) {
              if (uid !== nodeId && !downstreamIds.has(uid)) {
                coUpstreamIds.add(uid);
              }
            }
          }
        }

        const affectedIds = new Set<string>([...downstreamIds, ...coUpstreamIds]);

        return {
          ...scope,
          nodes: scope.nodes.map((n) => {
            if (!affectedIds.has(n.id)) return n;
            if (n.kind === 'machine' && n.autoScale) {
              const solvedCount = solvedNodes?.[n.id]?.computedMachineCount;
              const bakedCount =
                solvedCount && solvedCount > 0
                  ? s.plannerConstraints.noUnderclocking
                    ? Math.max(1, Math.ceil(solvedCount - 1e-5))
                    : Math.round(solvedCount * 1000) / 1000
                  : n.machineCount || 1;
              return {
                ...n,
                autoScale: false,
                machineCount: bakedCount,
              };
            }
            if (n.kind === 'source' && n.autoSupply && !n.locked) {
              const solvedOut = solvedNodes?.[n.id]?.outputRates[n.itemId];
              return {
                ...n,
                autoSupply: false,
                ratePerMin:
                  solvedOut && solvedOut > 0
                    ? Math.round(solvedOut * 1000) / 1000
                    : n.ratePerMin,
              };
            }
            return n;
          }),
        };
      });
      if (nextGraph !== s.graph) {
        get().commitGraph(nextGraph);
      }
    },

    tidyLayoutActiveScope: (measuredDims) => {
      const s = get();
      const targetIds = s.selectedNodeIds.length >= 2 ? s.selectedNodeIds : undefined;
      get().updateActiveScope(
        (scope) =>
          tidyLayoutGraph(scope, {
            gridSize: s.canvasSettings.gridSize,
            snapToGrid: s.canvasSettings.snapToGrid,
            measuredDims,
            targetNodeIds: targetIds,
          }),
        true
      );
    },

    alignSelectedNodes: (mode, measuredDims) => {
      const s = get();
      if (s.selectedNodeIds.length < 2) return;
      get().updateActiveScope(
        (scope) =>
          alignNodesInScope(
            scope,
            s.selectedNodeIds,
            mode,
            s.canvasSettings.gridSize,
            s.canvasSettings.snapToGrid,
            measuredDims
          ),
        true
      );
    },

    autoLayoutActiveScope: () => {
      const gridSize = get().canvasSettings.gridSize;
      get().updateActiveScope((scope) => autoLayoutGraph(scope, gridSize), true);
    },

    autoCompleteActiveScope: async () => {
      const s = get();
      const scope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      if (!s.profile) {
        return {
          graph: scope,
          changed: false,
          addedNodesCount: 0,
          addedEdgesCount: 0,
          wiredExistingCount: 0,
          addedOverflowSinksCount: 0,
          completedItems: [],
          message: 'Profile is still loading.',
        };
      }

      const result = await autoCompleteFactoryScope(s.profile, scope, {
        maxTier: s.maxUnlockedTier,
        allowAlternates: s.allowAlternates,
        constraints: s.plannerConstraints,
        solverResult: s.solverResult,
      });

      if (result.changed) {
        // Re-read current state in case anything shifted during async HiGHS planning
        const latest = get();
        const nextGraph = updateScopeAtPath(latest.graph, latest.activeSubGraphPath, () => result.graph);
        latest.commitGraph(nextGraph);
      }

      return result;
    },

    copySelection: () => {
      const s = get();
      if (s.selectedNodeIds.length === 0) return;
      let targetScope = getScopeAtPath(s.graph, s.activeSubGraphPath);
      const idSet = new Set(s.selectedNodeIds);
      let nodes = targetScope.nodes.filter((n) => idSet.has(n.id));
      if (nodes.length === 0 && s.selectedNodeIds.length === 1) {
        const found = findNodeScopePath(s.graph, s.selectedNodeIds[0]);
        if (found) {
          targetScope = getScopeAtPath(s.graph, found.path);
          nodes = targetScope.nodes.filter((n) => idSet.has(n.id));
        }
      }
      const edges = targetScope.edges.filter((e) => idSet.has(e.source) && idSet.has(e.target));
      if (nodes.length > 0) {
        clipboardFragment = { nodes, edges };
      }
    },

    pasteClipboard: () => {
      if (!clipboardFragment || clipboardFragment.nodes.length === 0) return;
      const cloned = cloneFragmentWithFreshIds(clipboardFragment, 48);
      get().updateActiveScope(
        (scope) => ({
          nodes: [...scope.nodes, ...cloned.nodes],
          edges: [...scope.edges, ...cloned.edges],
        }),
        true
      );
      // Shift clipboard reference slightly so repeated pastes cascade nicely
      clipboardFragment = cloned;
      get().setSelectedNodeIds(cloned.nodes.map((n) => n.id));
    },

    duplicateSelection: () => {
      get().copySelection();
      get().pasteClipboard();
    },

    clearCanvas: () => {
      get().commitGraph({ nodes: [], edges: [] });
      set({ activeSubGraphPath: [], selectedNodeIds: [], selectedNodeId: null, selectedEdgeId: null });
    },

    resetToStarter: () => {
      const profile = get().profile;
      if (!profile) return;
      get().commitGraph(buildStarterGraph(profile));
      set({ activeSubGraphPath: [], selectedNodeIds: [], selectedNodeId: null, selectedEdgeId: null });
    },

    loadDeadlockDemo: () => {
      const profile = get().profile;
      if (!profile) return;
      const demo = buildDeadlockDemoGraph(profile);
      get().commitGraph(demo);
      set({ activeSubGraphPath: [], selectedNodeIds: [], selectedNodeId: null, selectedEdgeId: null });
    },
  };
}
