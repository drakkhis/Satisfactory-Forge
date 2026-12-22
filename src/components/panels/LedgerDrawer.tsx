import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignHorizontalDistributeCenter,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalDistributeCenter,
  ArrowRightLeft,
  ClipboardCheck,
  Copy,
  Cpu,
  Flame,
  Layers,
  LayoutGrid,
  Package,
  PanelRightClose,
  ShieldAlert,
  Trash2,
  Zap,
} from 'lucide-react';
import { isInGameMod, pushBuildingsToTodoList } from '../../bridge/inGameBridge';
import { getProfileAwesomeSinkName } from '../../types/profile';
import { findNodeScopePath, getScopeAtPath, useFactoryStore } from '../../store/factoryStore';
import { getCookie, setCookie } from '../../utils/cookies';
import { formatItemRateUnit } from '../../utils/search';
import { snapRational } from '../../solver/rational';
import { BuildingSettingsContent } from './BuildingSettingsContent';

type SummaryTab = 'power' | 'io' | 'machines' | 'bom';

const SUMMARY_TAB_COOKIE = 'sf_forge_ledger_tab';
const VALID_SUMMARY_TABS: readonly SummaryTab[] = ['power', 'io', 'machines', 'bom'];

function loadSavedSummaryTab(): SummaryTab {
  const v = getCookie(SUMMARY_TAB_COOKIE);
  if (v && (VALID_SUMMARY_TABS as readonly string[]).includes(v)) {
    return v as SummaryTab;
  }
  return 'power';
}

export function LedgerDrawer() {
  const profile = useFactoryStore((s) => s.profile);
  const rightPaneOpen = useFactoryStore((s) => s.rightPaneOpen);
  const toggleRightPane = useFactoryStore((s) => s.toggleRightPane);
  const graph = useFactoryStore((s) => s.graph);
  const activePath = useFactoryStore((s) => s.activeSubGraphPath);
  const selectedNodeIds = useFactoryStore((s) => s.selectedNodeIds);
  const selectedNodeId = useFactoryStore((s) => s.selectedNodeId);
  const solverResult = useFactoryStore((s) => s.solverResult);

  const deleteNodes = useFactoryStore((s) => s.deleteNodes);
  const duplicateSelection = useFactoryStore((s) => s.duplicateSelection);
  const alignSelectedNodes = useFactoryStore((s) => s.alignSelectedNodes);
  const tidyLayoutActiveScope = useFactoryStore((s) => s.tidyLayoutActiveScope);
  const wrapNodesInSubGraph = useFactoryStore((s) => s.wrapNodesInSubGraph);
  const setSelectedNodeIds = useFactoryStore((s) => s.setSelectedNodeIds);
  const selectEdge = useFactoryStore((s) => s.selectEdge);
  const selectNode = useFactoryStore((s) => s.selectNode);
  const openPowerSetup = useFactoryStore((s) => s.openPowerSetup);

  const [summaryTab, setSummaryTabState] = useState<SummaryTab>(() => loadSavedSummaryTab());
  const [todoStatus, setTodoStatus] = useState<string | null>(null);
  const inGame = isInGameMod();
  const setSummaryTab = (tab: SummaryTab) => {
    setCookie(SUMMARY_TAB_COOKIE, tab);
    setSummaryTabState(tab);
  };

  const scope = useMemo(() => getScopeAtPath(graph, activePath), [graph, activePath]);
  const selectedNode = useMemo(() => {
    if (!selectedNodeId) return null;
    const direct = scope.nodes.find((n) => n.id === selectedNodeId);
    if (direct) return direct;
    return findNodeScopePath(graph, selectedNodeId)?.node ?? null;
  }, [scope.nodes, selectedNodeId, graph]);

  const activeDiagnostics = useMemo(() => {
    if (!solverResult) return [];
    const list: Array<{
      edgeId: string;
      code: string;
      message: string;
      severity: 'error' | 'warning';
    }> = [];
    for (const [edgeId, diags] of Object.entries(solverResult.diagnosticsByEdge)) {
      for (const d of diags) {
        list.push({ edgeId, code: d.code, message: d.message, severity: d.severity });
      }
    }
    return list;
  }, [solverResult]);

  if (!profile || !rightPaneOpen) return null;

  const power = solverResult?.power;
  const hasVariablePower =
    power && Math.abs(power.consumedMaxMW - power.consumedMinMW) > 0.1;
  const missingCount = solverResult?.factoryIO.missingInputs.length ?? 0;

  return (
    <aside
      className="absolute lg:static inset-y-0 right-0 z-40 w-84 max-w-[88vw] shrink-0 flex flex-col border-l h-full overflow-y-auto shadow-2xl lg:shadow-none"
      style={{
        backgroundColor: 'var(--theme-surface)',
        borderColor: 'var(--theme-border)',
        color: 'var(--theme-text)',
      }}
    >
      {/* Pane Header with Collapse Control */}
      <div
        className="px-3 py-2 border-b flex items-center justify-between shrink-0"
        style={{ borderColor: 'var(--theme-border)' }}
      >
        <button
          type="button"
          onClick={toggleRightPane}
          className="p-1 -ml-1 rounded hover:bg-[var(--theme-surface-alt)] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)] cursor-pointer"
          title="Collapse Right Pane (])"
          aria-label="Collapse Right Pane"
        >
          <PanelRightClose className="w-3.5 h-3.5" />
        </button>
        <span className="text-[10px] uppercase tracking-wider font-bold text-[var(--theme-text-muted)]">
          Inspector & Factory Ledger
        </span>
      </div>

      {/* Multi-Selection Batch Actions */}
      {selectedNodeIds.length >= 2 && (
        <section
          className="p-3 border-b border-[var(--theme-border)] space-y-2 text-xs"
          style={{ backgroundColor: 'var(--theme-surface-alt)' }}
        >
          <div className="flex items-center justify-between">
            <span className="font-bold text-[var(--theme-primary)]">
              {selectedNodeIds.length} Buildings Selected
            </span>
            <button
              type="button"
              onClick={() => setSelectedNodeIds([])}
              className="text-[10px] underline text-[var(--theme-text-muted)] cursor-pointer"
            >
              Clear
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1">
            <button
              type="button"
              onClick={() => {
                wrapNodesInSubGraph(
                  selectedNodeIds,
                  `Outpost ${Math.floor(Math.random() * 90 + 10)}`
                );
                setSelectedNodeIds([]);
              }}
              className="inline-flex items-center justify-center gap-1 rounded px-1.5 py-1.5 text-[10px] font-bold text-white cursor-pointer"
              style={{ backgroundColor: 'var(--theme-primary)' }}
            >
              <Layers className="w-3 h-3" /> Outpost
            </button>
            <button
              type="button"
              onClick={duplicateSelection}
              className="inline-flex items-center justify-center gap-1 rounded border px-1.5 py-1.5 text-[10px] font-bold hover:border-[var(--theme-primary)] cursor-pointer"
              style={{ borderColor: 'var(--theme-border)' }}
              title="Duplicate Selected (Ctrl+D)"
            >
              <Copy className="w-3 h-3" /> Clone
            </button>
            <button
              type="button"
              onClick={() => deleteNodes(selectedNodeIds)}
              className="inline-flex items-center justify-center gap-1 rounded border border-red-500/40 bg-red-500/15 px-1.5 py-1.5 text-[10px] font-bold text-red-400 cursor-pointer"
            >
              <Trash2 className="w-3 h-3" /> Delete
            </button>
          </div>
          <div className="pt-1 border-t border-[var(--theme-border)] space-y-1">
            <div className="flex items-center justify-between text-[10px] text-[var(--theme-text-muted)]">
              <span className="font-semibold uppercase tracking-wider">Align &amp; Tidy</span>
              <button
                type="button"
                onClick={() => tidyLayoutActiveScope()}
                className="inline-flex items-center gap-1 font-bold text-[var(--theme-accent)] hover:underline cursor-pointer"
                title="Gently tidy and de-overlap only the selected buildings"
              >
                <LayoutGrid className="w-3 h-3" /> Tidy Selected
              </button>
            </div>
            <div className="grid grid-cols-6 gap-1">
              <button
                type="button"
                onClick={() => alignSelectedNodes('left')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Align Left Edges"
              >
                <AlignStartVertical className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => alignSelectedNodes('centerX')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Align Vertical Centers (Column)"
              >
                <AlignCenterVertical className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => alignSelectedNodes('top')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Align Top Edges"
              >
                <AlignStartHorizontal className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => alignSelectedNodes('centerY')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Align Horizontal Middles (Row)"
              >
                <AlignCenterHorizontal className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={selectedNodeIds.length < 3}
                onClick={() => alignSelectedNodes('distributeH')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] disabled:opacity-35 cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Distribute Evenly Horizontally (3+ selected)"
              >
                <AlignHorizontalDistributeCenter className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={selectedNodeIds.length < 3}
                onClick={() => alignSelectedNodes('distributeV')}
                className="flex items-center justify-center rounded border py-1 hover:border-[var(--theme-primary)] disabled:opacity-35 cursor-pointer"
                style={{ borderColor: 'var(--theme-border)', backgroundColor: 'var(--theme-surface)' }}
                title="Distribute Evenly Vertically (3+ selected)"
              >
                <AlignVerticalDistributeCenter className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* Selected Building Settings */}
      {!selectedNode && selectedNodeIds.length === 0 && (
        <section
          className="p-3 border-b border-[var(--theme-border)] text-[11px] text-[var(--theme-text-muted)] leading-relaxed"
          style={{ backgroundColor: 'var(--theme-surface-alt)' }}
        >
          <strong>Right-click</strong> a building to open its settings inline,{' '}
          <strong>Right-click</strong> empty canvas to add a node, <strong>Right-drag</strong> (or{' '}
          <strong>Shift+Click</strong> / <strong>Select Box</strong>) to multi-select, or drag from
          any port onto empty canvas to spawn &amp; wire a recipe.
        </section>
      )}

      {selectedNode && <BuildingSettingsContent nodeId={selectedNode.id} />}

      {/* Diagnostics Alert List */}
      {activeDiagnostics.length > 0 && (
        <section className="p-3 border-b border-[var(--theme-border)] space-y-1.5">
          <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-red-600 dark:text-red-400">
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Diagnostics ({activeDiagnostics.length})</span>
          </div>
          <div className="space-y-1 max-h-32 overflow-y-auto">
            {activeDiagnostics.map((d, i) => (
              <button
                key={`${d.edgeId}_${i}`}
                type="button"
                onClick={() => selectEdge(d.edgeId)}
                className={`w-full text-left rounded-md border px-2 py-1 text-[11px] flex items-start gap-1.5 cursor-pointer ${
                  d.severity === 'error'
                    ? 'bg-red-500/15 border-red-500/40 text-red-700 dark:text-red-300'
                    : 'bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-300'
                }`}
              >
                {d.severity === 'error' ? (
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                )}
                <span className="leading-snug">{d.message}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Factory Summary Tabs (Power | I/O | Machines | BOM) */}
      <div className="grid grid-cols-4 border-b border-[var(--theme-border)] text-[11px] font-bold">
        {(
          [
            { id: 'power', label: 'Power', icon: Zap },
            { id: 'io', label: missingCount > 0 ? `I/O (${missingCount})` : 'I/O', icon: ArrowRightLeft },
            { id: 'machines', label: 'Bldgs', icon: Cpu },
            { id: 'bom', label: 'BOM', icon: Package },
          ] as const
        ).map((t) => {
          const Icon = t.icon;
          const active = summaryTab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSummaryTab(t.id)}
              className={`flex items-center justify-center gap-1 py-2 border-b-2 transition-colors cursor-pointer ${
                active
                  ? 'border-[var(--theme-primary)] text-[var(--theme-primary)]'
                  : 'border-transparent text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      <div className="p-3 flex-1 space-y-2.5 text-xs">
        {summaryTab === 'power' && (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <div
                className="rounded-lg border p-2"
                style={{
                  backgroundColor: 'var(--theme-surface-alt)',
                  borderColor: 'var(--theme-border)',
                }}
              >
                <div className="text-[10px] text-[var(--theme-text-muted)]">Consumed (Avg)</div>
                <div className="text-sm font-mono font-bold">
                  {(power?.consumedAvgMW ?? 0).toFixed(1)} MW
                </div>
                {hasVariablePower && power && (
                  <div className="text-[9px] font-mono text-[var(--theme-text-muted)]">
                    Min {power.consumedMinMW.toFixed(0)} / Max {power.consumedMaxMW.toFixed(0)} MW
                  </div>
                )}
              </div>

              <div
                className="rounded-lg border p-2"
                style={{
                  backgroundColor: 'var(--theme-surface-alt)',
                  borderColor: 'var(--theme-border)',
                }}
              >
                <div className="text-[10px] text-[var(--theme-text-muted)]">Generated</div>
                <div className="text-sm font-mono font-bold text-emerald-500">
                  +{(power?.boostedGeneratedMW ?? 0).toFixed(1)} MW
                </div>
                {(power?.powerBoostPercent ?? 0) > 0 && (
                  <div className="text-[9px] font-mono text-fuchsia-600 dark:text-fuchsia-400 font-semibold">
                    +{power!.powerBoostPercent.toFixed(0)}% Augmenter Boost
                  </div>
                )}
                {(power?.boilerGeneratedMW ?? 0) > 0 && (
                  <div className="text-[9px] inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400">
                    <Flame className="w-2.5 h-2.5" /> Boilers: {power!.boilerGeneratedMW.toFixed(0)} MW
                  </div>
                )}
              </div>
            </div>

            <div className="space-y-1 px-1 text-[11px]">
              <div className="flex justify-between">
                <span className="text-[var(--theme-text-muted)]">Net Balance:</span>
                <span
                  className={`font-mono font-bold ${
                    (power?.netAvgMW ?? 0) >= 0 ? 'text-emerald-500' : 'text-[var(--theme-primary)]'
                  }`}
                >
                  {(power?.netAvgMW ?? 0) >= 0 ? '+' : ''}
                  {(power?.netAvgMW ?? 0).toFixed(1)} MW
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--theme-text-muted)]">Power Shards Needed:</span>
                <span className="font-mono font-bold text-sky-600 dark:text-sky-400">
                  {power?.totalPowerShards ?? 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--theme-text-muted)]">Somersloops Needed:</span>
                <span className="font-mono font-bold text-fuchsia-600 dark:text-fuchsia-400">
                  {power?.totalSomersloops ?? 0}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-[var(--theme-text-muted)]">
                  {getProfileAwesomeSinkName(profile)} Points:
                </span>
                <span className="font-mono font-semibold">
                  {Math.round(solverResult?.sinkPointsPerMin ?? 0).toLocaleString()} pts/m
                </span>
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                openPowerSetup(
                  (power?.consumedAvgMW ?? 0) > 0 ? Math.ceil(power!.consumedAvgMW) : null
                )
              }
              className="w-full inline-flex items-center justify-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold hover:border-[var(--theme-primary)] cursor-pointer transition"
              style={{
                backgroundColor: 'var(--theme-surface-alt)',
                borderColor: 'var(--theme-border)',
              }}
              title="Open the wizard in Power Setup mode to size generators and the fuel chain"
            >
              <Zap className="w-3.5 h-3.5" />
              Plan Power Setup
            </button>
          </div>
        )}

        {summaryTab === 'io' && (
          <div className="space-y-3">
            {/* Missing / Unmade Inputs */}
            {solverResult && solverResult.factoryIO.missingInputs.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10px] font-bold uppercase text-red-600 dark:text-red-400">
                  Missing / Starved Inputs
                </div>
                {solverResult.factoryIO.missingInputs.map((m) => {
                  const it = profile.items[m.itemId];
                  return (
                    <button
                      key={m.itemId}
                      type="button"
                      onClick={() => m.nodeIds[0] && selectNode(m.nodeIds[0])}
                      className="w-full flex items-center justify-between gap-2 rounded border border-red-500/40 bg-red-500/10 px-2 py-1 text-red-700 dark:text-red-300 cursor-pointer"
                    >
                      <span className="truncate">{it?.name ?? m.itemId}</span>
                      <span className="font-mono font-bold shrink-0">
                        -{snapRational(m.missingPerMin).formatted}
                        {formatItemRateUnit(it)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Raw Inputs */}
            <div className="space-y-1">
              <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)]">
                Raw Inputs ({solverResult?.factoryIO.inputs.length ?? 0})
              </div>
              {!solverResult || solverResult.factoryIO.inputs.length === 0 ? (
                <div className="text-[11px] text-[var(--theme-text-muted)]">No active inputs.</div>
              ) : (
                solverResult.factoryIO.inputs.map((inp) => {
                  const it = profile.items[inp.itemId];
                  return (
                    <div
                      key={inp.itemId}
                      className="flex items-center justify-between gap-2 rounded border px-2 py-1"
                      style={{
                        backgroundColor: 'var(--theme-surface-alt)',
                        borderColor: 'var(--theme-border)',
                      }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {it?.icon && (
                          <img src={it.icon} alt="" className="w-4 h-4 rounded object-contain shrink-0" />
                        )}
                        <span className="truncate">{it?.name ?? inp.itemId}</span>
                      </div>
                      <span className="font-mono font-semibold shrink-0">
                        {snapRational(inp.ratePerMin).formatted}
                        {formatItemRateUnit(it)}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            {/* Net Outputs */}
            <div className="space-y-1">
              <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)]">
                Net Outputs ({solverResult?.factoryIO.outputs.length ?? 0})
              </div>
              {!solverResult || solverResult.factoryIO.outputs.length === 0 ? (
                <div className="text-[11px] text-[var(--theme-text-muted)]">No active outputs.</div>
              ) : (
                solverResult.factoryIO.outputs.map((out) => {
                  const it = profile.items[out.itemId];
                  return (
                    <div
                      key={out.itemId}
                      className="flex items-center justify-between gap-2 rounded border px-2 py-1"
                      style={{
                        backgroundColor: 'var(--theme-surface-alt)',
                        borderColor: 'var(--theme-border)',
                      }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {it?.icon && (
                          <img src={it.icon} alt="" className="w-4 h-4 rounded object-contain shrink-0" />
                        )}
                        <span className="truncate">{it?.name ?? out.itemId}</span>
                      </div>
                      <span className="font-mono font-bold text-[var(--theme-primary)] shrink-0">
                        {snapRational(out.ratePerMin).formatted}
                        {formatItemRateUnit(it)}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {summaryTab === 'machines' && (
          <div className="space-y-1">
            {!solverResult || solverResult.machineSummary.length === 0 ? (
              <div className="text-[11px] text-[var(--theme-text-muted)]">
                Place buildings to view machine totals.
              </div>
            ) : (
              solverResult.machineSummary.map((entry) => {
                const mach = profile.machines[entry.machineId];
                return (
                  <div
                    key={entry.machineId}
                    className="flex items-center justify-between gap-2 rounded border px-2 py-1"
                    style={{
                      backgroundColor: 'var(--theme-surface-alt)',
                      borderColor: 'var(--theme-border)',
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {mach?.icon && (
                        <img src={mach.icon} alt="" className="w-4 h-4 rounded object-contain shrink-0" />
                      )}
                      <span className="truncate">{mach?.name ?? entry.machineId}</span>
                    </div>
                    <span className="font-mono font-bold shrink-0">
                      {entry.buildCount}×
                      {Math.abs(entry.exactCount - entry.buildCount) > 0.01 && (
                        <span className="text-[10px] font-normal text-[var(--theme-text-muted)]">
                          {' '}
                          ({entry.exactCount})
                        </span>
                      )}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        )}

        {summaryTab === 'bom' && (
          <div className="space-y-1">
            {inGame && solverResult && solverResult.machineSummary.length > 0 && (
              <div className="pb-1 space-y-1">
                <button
                  type="button"
                  onClick={async () => {
                    setTodoStatus('Sending…');
                    try {
                      const entries = solverResult.machineSummary
                        .filter((m) => m.buildCount > 0)
                        .map((m) => ({ machineId: m.machineId, count: m.buildCount }));
                      const res = await pushBuildingsToTodoList(entries);
                      setTodoStatus(res.message ?? `Added ${res.added} buildings to To-Do List`);
                    } catch (err) {
                      setTodoStatus(err instanceof Error ? err.message : 'Failed to update To-Do List');
                    }
                    setTimeout(() => setTodoStatus(null), 3500);
                  }}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-bold hover:border-[var(--theme-primary)] text-[var(--theme-primary)] cursor-pointer"
                  style={{
                    backgroundColor: 'var(--theme-surface-alt)',
                    borderColor: 'var(--theme-border)',
                  }}
                  title="Push this factory's building counts into Satisfactory's native HUD To-Do List"
                >
                  <ClipboardCheck className="w-3.5 h-3.5" />
                  <span>Send Buildings to To-Do List</span>
                </button>
                {todoStatus && (
                  <div className="text-[10px] text-center text-emerald-400 font-medium">
                    {todoStatus}
                  </div>
                )}
              </div>
            )}
            {!solverResult || solverResult.bom.length === 0 ? (
              <div className="text-[11px] text-[var(--theme-text-muted)]">
                Place buildings to calculate construction BOM.
              </div>
            ) : (
              solverResult.bom.map((entry) => {
                const item = profile.items[entry.itemId];
                return (
                  <div
                    key={entry.itemId}
                    className="flex items-center justify-between gap-2 rounded border px-2 py-1"
                    style={{
                      backgroundColor: 'var(--theme-surface-alt)',
                      borderColor: 'var(--theme-border)',
                    }}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {item?.icon && (
                        <img src={item.icon} alt="" className="w-4 h-4 rounded object-contain shrink-0" />
                      )}
                      <span className="truncate">{item?.name ?? entry.itemId}</span>
                    </div>
                    <span className="font-mono font-bold shrink-0">{entry.amount}</span>
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
