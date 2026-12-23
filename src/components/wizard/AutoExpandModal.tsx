import { useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Check,
  Gauge,
  Layers,
  Loader2,
  Lock,
  Play,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useFactoryStore } from '../../store/factoryStore';
import {
  formatItemRateUnit,
  getDisplayAlias,
  getMaxProfileTier,
  searchItems,
} from '../../utils/search';
import { solverClient } from '../../solver/workerClient';
import {
  getRelevantRawResourcesForTargets,
  type WizardPlanMode,
  type WizardPlanResult,
} from '../../wizard/planner';
import { snapRational } from '../../solver/rational';

interface TargetOutputRow {
  itemId: string;
  ratePerMin: number;
  preferredRecipeId?: string;
}

export function AutoExpandModal() {
  const profile = useFactoryStore((s) => s.profile);
  const wizardOpen = useFactoryStore((s) => s.wizardOpen);
  const storeMaxTier = useFactoryStore((s) => s.maxUnlockedTier);
  const storeAllowAlts = useFactoryStore((s) => s.allowAlternates);

  const setWizardOpen = useFactoryStore((s) => s.setWizardOpen);
  const insertGraphFragment = useFactoryStore((s) => s.insertGraphFragment);

  const [itemSearch, setItemSearch] = useState('');
  const [targetOutputs, setTargetOutputs] = useState<TargetOutputRow[]>([]);
  const [activeTargetId, setActiveTargetId] = useState('');
  const [planMode, setPlanMode] = useState<WizardPlanMode>('target_output');
  const [resourceBudgets, setResourceBudgets] = useState<
    Array<{ itemId: string; ratePerMin: number }>
  >([]);
  const [bannedResourceIds, setBannedResourceIds] = useState<string[]>([]);
  const [strictResourceBudget, setStrictResourceBudget] = useState(false);
  const [showLimitsInTargetMode, setShowLimitsInTargetMode] = useState(false);
  const [maxTier, setMaxTier] = useState(storeMaxTier);
  const [allowAlternates, setAllowAlternates] = useState(storeAllowAlts);
  const [wrapAsOutpost, setWrapAsOutpost] = useState(false);
  const [outpostName, setOutpostName] = useState('');

  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [tierNotice, setTierNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<WizardPlanResult | null>(null);

  const maxProfileTier = useMemo(() => (profile ? getMaxProfileTier(profile) : 10), [profile]);

  // Minimum unlock tier per craftable item (preferring Standard recipe tier so normal recipes always unlock cleanly)
  const itemUnlockTierMap = useMemo(() => {
    const stdMin = new Map<string, number>();
    const anyMin = new Map<string, number>();
    if (!profile) return { stdMin, anyMin };
    for (const r of Object.values(profile.recipes)) {
      const m = profile.machines[r.machineId];
      if (!m || m.category === 'power') continue;
      for (const o of r.outputs) {
        const prevAny = anyMin.get(o.itemId);
        if (prevAny === undefined || r.tier < prevAny) anyMin.set(o.itemId, r.tier);
        if (!r.isAlternate) {
          const prevStd = stdMin.get(o.itemId);
          if (prevStd === undefined || r.tier < prevStd) stdMin.set(o.itemId, r.tier);
        }
      }
    }
    return { stdMin, anyMin };
  }, [profile]);

  const getRequiredTierForItem = (itemId: string): number =>
    itemUnlockTierMap.stdMin.get(itemId) ?? itemUnlockTierMap.anyMin.get(itemId) ?? 0;

  const craftableItems = useMemo(() => {
    if (!profile) return [];
    const producedSet = new Set<string>(itemUnlockTierMap.anyMin.keys());
    return searchItems(profile, itemSearch).filter((it) => producedSet.has(it.id));
  }, [profile, itemSearch, itemUnlockTierMap]);

  // Initialize default target item when modal opens or profile switches
  useEffect(() => {
    if (!wizardOpen || !profile) return;
    const cap = getMaxProfileTier(profile);
    const validExisting = targetOutputs.filter((t) => Boolean(profile.items[t.itemId]));
    let nextTargets = validExisting;
    if (nextTargets.length === 0) {
      const defaultId = craftableItems[0]?.id ?? Object.keys(profile.items)[0] ?? '';
      nextTargets = defaultId ? [{ itemId: defaultId, ratePerMin: 30 }] : [];
      setTargetOutputs(nextTargets);
      setActiveTargetId(defaultId);
    } else {
      if (validExisting.length !== targetOutputs.length) {
        setTargetOutputs(nextTargets);
      }
      if (!activeTargetId || !nextTargets.some((t) => t.itemId === activeTargetId)) {
        setActiveTargetId(nextTargets[0]?.itemId ?? '');
      }
    }
    const maxReqTier = nextTargets.reduce(
      (acc, t) => Math.max(acc, getRequiredTierForItem(t.itemId)),
      0
    );
    const baseTier = Math.min(storeMaxTier, cap);
    if (maxReqTier > baseTier) {
      setMaxTier(Math.min(maxReqTier, cap));
      setTierNotice(
        `Tier raised to ≤ ${Math.min(maxReqTier, cap)} so standard recipes for your selected target(s) are available.`
      );
    } else {
      setMaxTier(baseTier);
      setTierNotice(null);
    }
    setAllowAlternates(storeAllowAlts);
    const targetIdSet = new Set(nextTargets.map((t) => t.itemId));
    setResourceBudgets((prev) =>
      prev.filter((row) => Boolean(profile.items[row.itemId]) && !targetIdSet.has(row.itemId))
    );
    setBannedResourceIds((prev) =>
      prev.filter((id) => Boolean(profile.items[id]) && !targetIdSet.has(id))
    );
    setPreview(null);
    setPlanError(null);
  }, [wizardOpen, profile, storeMaxTier, storeAllowAlts]);

  const targetIdSet = useMemo(
    () => new Set(targetOutputs.map((t) => t.itemId)),
    [targetOutputs]
  );

  const activeTargetRow = useMemo(
    () => targetOutputs.find((t) => t.itemId === activeTargetId) ?? targetOutputs[0] ?? null,
    [targetOutputs, activeTargetId]
  );

  const focusedItemId = activeTargetRow?.itemId ?? '';
  const focusedPreferredRecipeId = activeTargetRow?.preferredRecipeId ?? '';

  const preferredRecipeByItem = useMemo(() => {
    const map: Record<string, string> = {};
    for (const t of targetOutputs) {
      if (t.preferredRecipeId) map[t.itemId] = t.preferredRecipeId;
    }
    return Object.keys(map).length > 0 ? map : undefined;
  }, [targetOutputs]);

  const candidateRecipes = useMemo(() => {
    if (!profile || !focusedItemId) return [];
    return Object.values(profile.recipes)
      .filter((r) => {
        const m = profile.machines[r.machineId];
        return (
          m &&
          m.category !== 'power' &&
          r.outputs.some((o) => o.itemId === focusedItemId) &&
          r.tier <= maxTier &&
          (allowAlternates || !r.isAlternate)
        );
      })
      .sort((a, b) => {
        if (a.isAlternate !== b.isAlternate) return a.isAlternate ? 1 : -1;
        if (a.tier !== b.tier) return a.tier - b.tier;
        return a.name.localeCompare(b.name);
      });
  }, [profile, focusedItemId, maxTier, allowAlternates]);

  const relevantRawResources = useMemo(() => {
    if (!profile || targetOutputs.length === 0) return [];
    return getRelevantRawResourcesForTargets(
      profile,
      targetOutputs.map((t) => t.itemId),
      maxTier,
      allowAlternates,
      preferredRecipeByItem
    );
  }, [profile, targetOutputs, maxTier, allowAlternates, preferredRecipeByItem]);

  const budgetableItemGroups = useMemo(() => {
    if (!profile) return { raw: [], intermediates: [] };
    const alreadyAdded = new Set([
      ...resourceBudgets.map((b) => b.itemId),
      ...bannedResourceIds,
    ]);
    const allItems = Object.values(profile.items).filter(
      (it) => !targetIdSet.has(it.id) && !alreadyAdded.has(it.id)
    );
    const raw = allItems
      .filter((it) => it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    const intermediates = allItems
      .filter((it) => !it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { raw, intermediates };
  }, [profile, targetIdSet, resourceBudgets, bannedResourceIds]);

  const bannableItemGroups = useMemo(() => {
    if (!profile) return { raw: [], intermediates: [] };
    const bannedSetLocal = new Set(bannedResourceIds);
    const allItems = Object.values(profile.items).filter(
      (it) => !targetIdSet.has(it.id) && !bannedSetLocal.has(it.id)
    );
    const raw = allItems
      .filter((it) => it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    const intermediates = allItems
      .filter((it) => !it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { raw, intermediates };
  }, [profile, targetIdSet, bannedResourceIds]);

  const lockedTarget = useMemo(() => {
    if (!profile) return null;
    for (const t of targetOutputs) {
      const reqTier = getRequiredTierForItem(t.itemId);
      const hasAny = Object.values(profile.recipes).some((r) => {
        const m = profile.machines[r.machineId];
        return (
          m &&
          m.category !== 'power' &&
          r.outputs.some((o) => o.itemId === t.itemId) &&
          r.tier <= maxTier &&
          (allowAlternates || !r.isAlternate)
        );
      });
      if (!hasAny && reqTier > maxTier) {
        return { itemId: t.itemId, requiredTier: reqTier };
      }
    }
    return null;
  }, [profile, targetOutputs, maxTier, allowAlternates, itemUnlockTierMap]);

  if (!wizardOpen || !profile) return null;

  const focusedItem = focusedItemId ? profile.items[focusedItemId] : undefined;

  const getDefaultBudgetRate = (itemId: string): number => {
    const it = profile.items[itemId];
    return it && it.form !== 'solid' ? 300 : 120;
  };

  const validBudgetEntries = resourceBudgets.filter(
    (b) =>
      !targetIdSet.has(b.itemId) &&
      !bannedResourceIds.includes(b.itemId) &&
      Number.isFinite(b.ratePerMin) &&
      b.ratePerMin > 0
  );

  const validBannedIds = bannedResourceIds.filter((id) => !targetIdSet.has(id));

  const ensureTierForTargets = (nextTargets: TargetOutputRow[]) => {
    const maxReq = nextTargets.reduce(
      (acc, t) => Math.max(acc, getRequiredTierForItem(t.itemId)),
      0
    );
    if (maxReq > maxTier) {
      const nextTier = Math.min(maxReq, maxProfileTier);
      setMaxTier(nextTier);
      setTierNotice(
        `Auto-raised Tier filter to ≤ ${nextTier} so standard recipes for all selected targets are unlocked.`
      );
      return nextTier;
    }
    return maxTier;
  };

  const syncBudgetsForTargets = (nextTargets: TargetOutputRow[], nextTier: number) => {
    const nextTargetIds = nextTargets.map((t) => t.itemId);
    const nextSet = new Set(nextTargetIds);
    setBannedResourceIds((prev) => prev.filter((id) => !nextSet.has(id)));
    const nextRelevant = getRelevantRawResourcesForTargets(
      profile,
      nextTargetIds,
      nextTier,
      allowAlternates
    );
    const nextRelevantSet = new Set(nextRelevant.map((r) => r.itemId));
    setResourceBudgets((prev) => {
      const filtered = prev.filter((b) => !nextSet.has(b.itemId));
      if (planMode !== 'maximize_output') return filtered;
      if (filtered.some((b) => nextRelevantSet.has(b.itemId))) {
        return filtered;
      }
      const primary = nextRelevant[0];
      return primary
        ? [{ itemId: primary.itemId, ratePerMin: getDefaultBudgetRate(primary.itemId) }]
        : filtered;
    });
  };

  // Click on item row: if already in targets, focus it; otherwise replace the active target row (or add first)
  const selectOrFocusTargetItem = (nextId: string) => {
    setPreview(null);
    setPlanError(null);
    if (targetOutputs.some((t) => t.itemId === nextId)) {
      setActiveTargetId(nextId);
      return;
    }
    const nextTargets: TargetOutputRow[] =
      targetOutputs.length === 0
        ? [{ itemId: nextId, ratePerMin: planMode === 'maximize_output' ? 1 : 30 }]
        : targetOutputs.map((t) =>
            t.itemId === focusedItemId
              ? { itemId: nextId, ratePerMin: t.ratePerMin, preferredRecipeId: undefined }
              : t
          );
    setTargetOutputs(nextTargets);
    setActiveTargetId(nextId);
    const nextTier = ensureTierForTargets(nextTargets);
    syncBudgetsForTargets(nextTargets, nextTier);
  };

  // Explicit "+" button: append an additional target item alongside existing targets!
  const addAdditionalTargetItem = (nextId: string) => {
    setPreview(null);
    setPlanError(null);
    if (targetOutputs.some((t) => t.itemId === nextId)) {
      setActiveTargetId(nextId);
      return;
    }
    const defaultRate = planMode === 'maximize_output' ? 1 : 10;
    const nextTargets: TargetOutputRow[] = [
      ...targetOutputs,
      { itemId: nextId, ratePerMin: defaultRate },
    ];
    setTargetOutputs(nextTargets);
    setActiveTargetId(nextId);
    const nextTier = ensureTierForTargets(nextTargets);
    syncBudgetsForTargets(nextTargets, nextTier);
  };

  const removeTargetItem = (itemId: string) => {
    if (targetOutputs.length <= 1) return;
    const nextTargets = targetOutputs.filter((t) => t.itemId !== itemId);
    setTargetOutputs(nextTargets);
    if (activeTargetId === itemId) {
      setActiveTargetId(nextTargets[0]?.itemId ?? '');
    }
    setPreview(null);
    setPlanError(null);
  };

  const updateTargetRate = (itemId: string, ratePerMin: number) => {
    setTargetOutputs((prev) =>
      prev.map((t) => (t.itemId === itemId ? { ...t, ratePerMin } : t))
    );
    setPreview(null);
    setPlanError(null);
  };

  const updateTargetPreferredRecipe = (itemId: string, recipeId: string) => {
    setTargetOutputs((prev) =>
      prev.map((t) =>
        t.itemId === itemId ? { ...t, preferredRecipeId: recipeId || undefined } : t
      )
    );
    setPreview(null);
    setPlanError(null);
  };

  const addBudgetItem = (itemId: string) => {
    if (!itemId || targetIdSet.has(itemId)) return;
    setBannedResourceIds((prev) => prev.filter((id) => id !== itemId));
    setResourceBudgets((prev) => {
      if (prev.some((b) => b.itemId === itemId)) return prev;
      return [...prev, { itemId, ratePerMin: getDefaultBudgetRate(itemId) }];
    });
    setShowLimitsInTargetMode(true);
    setPreview(null);
    setPlanError(null);
  };

  const banResourceItem = (itemId: string) => {
    if (!itemId || targetIdSet.has(itemId)) return;
    setResourceBudgets((prev) => prev.filter((b) => b.itemId !== itemId));
    setBannedResourceIds((prev) => (prev.includes(itemId) ? prev : [...prev, itemId]));
    setShowLimitsInTargetMode(true);
    setPreview(null);
    setPlanError(null);
  };

  const unbanResourceItem = (itemId: string) => {
    setBannedResourceIds((prev) => prev.filter((id) => id !== itemId));
    setPreview(null);
    setPlanError(null);
  };

  const addAllRequiredResources = () => {
    const standardRaws = relevantRawResources.filter((r) => r.fromStandardPath);
    const toAdd = standardRaws.length > 0 ? standardRaws : relevantRawResources.slice(0, 6);
    setResourceBudgets((prev) => {
      const existing = new Set(prev.map((b) => b.itemId));
      const additions = toAdd
        .filter((r) => !existing.has(r.itemId) && !targetIdSet.has(r.itemId))
        .map((r) => ({ itemId: r.itemId, ratePerMin: getDefaultBudgetRate(r.itemId) }));
      return [...prev, ...additions];
    });
    setShowLimitsInTargetMode(true);
    setPreview(null);
    setPlanError(null);
  };

  const updateBudgetRate = (itemId: string, ratePerMin: number) => {
    setResourceBudgets((prev) =>
      prev.map((b) => (b.itemId === itemId ? { ...b, ratePerMin } : b))
    );
    setPreview(null);
    setPlanError(null);
  };

  const removeBudgetItem = (itemId: string) => {
    setResourceBudgets((prev) => prev.filter((b) => b.itemId !== itemId));
    setPreview(null);
    setPlanError(null);
  };

  const switchPlanMode = (nextMode: WizardPlanMode) => {
    setPlanMode(nextMode);
    setPreview(null);
    setPlanError(null);
    if (nextMode === 'maximize_output') {
      const relevantSet = new Set(relevantRawResources.map((r) => r.itemId));
      const hasRelevant = resourceBudgets.some(
        (b) => !targetIdSet.has(b.itemId) && b.ratePerMin > 0 && relevantSet.has(b.itemId)
      );
      if (resourceBudgets.length === 0 || (!hasRelevant && relevantRawResources.length > 0)) {
        const standardRaws = relevantRawResources.filter((r) => r.fromStandardPath);
        const seedList =
          targetOutputs.length > 1 && standardRaws.length > 0
            ? standardRaws.slice(0, 4)
            : relevantRawResources.slice(0, 1);
        if (seedList.length > 0) {
          setResourceBudgets(
            seedList.map((r) => ({ itemId: r.itemId, ratePerMin: getDefaultBudgetRate(r.itemId) }))
          );
        }
      }
    }
  };

  const runPlan = async (overrideMode?: WizardPlanMode) => {
    if (targetOutputs.length === 0) return;
    const effectiveMode = overrideMode ?? planMode;
    setPlanning(true);
    setPlanError(null);
    try {
      const budgetMap: Record<string, number> = {};
      for (const row of validBudgetEntries) {
        budgetMap[row.itemId] = row.ratePerMin;
      }
      const hasBudgets = Object.keys(budgetMap).length > 0;
      const primary = targetOutputs[0];
      const result = await solverClient.plan(profile, {
        targetItemId: primary.itemId,
        targetRatePerMin: primary.ratePerMin,
        targetOutputs: targetOutputs.map((t) => ({
          itemId: t.itemId,
          ratePerMin: Math.max(0.01, t.ratePerMin || 1),
        })),
        maxTier,
        allowAlternates,
        mode: effectiveMode,
        resourceBudgets: hasBudgets ? budgetMap : undefined,
        bannedResourceIds: validBannedIds.length > 0 ? validBannedIds : undefined,
        strictResourceBudget: hasBudgets ? strictResourceBudget : false,
        preferredRecipeByItem,
        constraints: useFactoryStore.getState().plannerConstraints,
      });
      if (overrideMode) {
        setPlanMode(overrideMode);
      }
      setPreview(result);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : String(err));
      setPreview(null);
    } finally {
      setPlanning(false);
    }
  };

  const handleComputePlan = () => void runPlan();

  const handleInsert = () => {
    if (!preview) return;
    const defaultOutpostLabel =
      preview.summary.targetOutputs.length === 1
        ? `${profile.items[preview.summary.targetItemId]?.name ?? 'Production'} (${snapRational(preview.summary.targetRatePerMin).formatted}/m)`
        : `Multi-Item Factory (${preview.summary.targetOutputs.length} outputs)`;
    const label = wrapAsOutpost ? outpostName.trim() || defaultOutpostLabel : undefined;
    insertGraphFragment(preview.graph, label);
    setWizardOpen(false);
  };

  const isMultiTarget = targetOutputs.length > 1;
  const limitsPanelOpen =
    planMode === 'maximize_output' ||
    showLimitsInTargetMode ||
    resourceBudgets.length > 0 ||
    bannedResourceIds.length > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div
        className="w-full max-w-3xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[92vh]"
        style={{
          backgroundColor: 'var(--theme-surface)',
          borderColor: 'var(--theme-border)',
          color: 'var(--theme-text)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-3.5 border-b"
          style={{
            backgroundColor: 'var(--theme-surface-alt)',
            borderColor: 'var(--theme-border)',
          }}
        >
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-[var(--theme-primary)]" />
            <div>
              <h2 className="text-sm font-bold font-display">Auto-Expand Production Chain Wizard</h2>
              <p className="text-[11px] text-[var(--theme-text-muted)]">
                Multi-item LP factory optimizer + resource limits + Dagre auto-layout ({profile.name})
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setWizardOpen(false)}
            className="p-1.5 rounded-lg hover:bg-[var(--theme-surface)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Left column: Item Search + Catalog */}
            <div className="space-y-1.5 flex flex-col">
              <div className="flex items-center justify-between gap-2">
                <label className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                  Target Items (Bilingual Search)
                </label>
                <span className="text-[10px] text-[var(--theme-text-muted)]">
                  Click row or <strong className="text-[var(--theme-text)]">+</strong> to add
                </span>
              </div>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--theme-text-muted)]" />
                <input
                  type="text"
                  value={itemSearch}
                  onChange={(e) => setItemSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && craftableItems.length > 0) {
                      e.preventDefault();
                      selectOrFocusTargetItem(craftableItems[0].id);
                    }
                  }}
                  placeholder="Filter items or [vanilla aliases]…"
                  className="w-full rounded-md border pl-8 pr-2.5 py-1.5 text-xs outline-none focus:border-[var(--theme-primary)]"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                />
              </div>
              <div
                role="listbox"
                aria-label="Target Item"
                className="h-56 overflow-y-auto rounded-md border p-1 space-y-0.5 text-xs"
                style={{
                  backgroundColor: 'var(--theme-bg)',
                  borderColor: 'var(--theme-border)',
                }}
              >
                {craftableItems.length === 0 ? (
                  <div className="px-2 py-4 text-center text-[11px] text-[var(--theme-text-muted)]">
                    No matching craftable items.
                  </div>
                ) : (
                  craftableItems.map((it) => {
                    const alias = getDisplayAlias(it.aliases);
                    const itemTier = getRequiredTierForItem(it.id);
                    const isFocused = it.id === focusedItemId;
                    const isInTargets = targetIdSet.has(it.id);
                    return (
                      <div key={it.id} className="flex items-center gap-1">
                        <button
                          type="button"
                          role="option"
                          aria-selected={isFocused}
                          onClick={() => selectOrFocusTargetItem(it.id)}
                          className={`flex-1 min-w-0 flex items-center justify-between gap-2 rounded px-2 py-1 text-left transition cursor-pointer ${
                            isFocused
                              ? 'text-white font-semibold'
                              : isInTargets
                                ? 'bg-emerald-500/15 text-emerald-200 font-medium'
                                : 'hover:bg-[var(--theme-surface-alt)] text-[var(--theme-text)]'
                          }`}
                          style={
                            isFocused ? { backgroundColor: 'var(--theme-primary)' } : undefined
                          }
                        >
                          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                            {it.icon && (
                              <img
                                src={it.icon}
                                alt=""
                                className="w-4 h-4 object-contain shrink-0"
                              />
                            )}
                            <span className="truncate">
                              {it.name}
                              {alias ? (
                                <span
                                  className={
                                    isFocused ? ' opacity-85' : ' text-[var(--theme-text-muted)]'
                                  }
                                >
                                  {' '}
                                  [{alias}]
                                </span>
                              ) : null}
                            </span>
                          </span>
                          <span
                            className={`shrink-0 font-mono text-[10px] px-1 py-0.5 rounded ${
                              isFocused
                                ? 'bg-black/20 text-white'
                                : 'bg-[var(--theme-surface)] text-[var(--theme-text-muted)]'
                            }`}
                          >
                            T{itemTier}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => addAdditionalTargetItem(it.id)}
                          disabled={isInTargets}
                          aria-label={`Add ${it.name} target`}
                          title={
                            isInTargets
                              ? `${it.name} is already in Target Outputs`
                              : `Add ${it.name} as an additional target output`
                          }
                          className={`shrink-0 p-1 rounded border transition ${
                            isInTargets
                              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 cursor-default'
                              : 'border-[var(--theme-border)] bg-[var(--theme-surface)] text-[var(--theme-text-muted)] hover:border-[var(--theme-primary)] hover:text-[var(--theme-primary)] cursor-pointer'
                          }`}
                        >
                          {isInTargets ? (
                            <Check className="w-3 h-3" />
                          ) : (
                            <Plus className="w-3 h-3" />
                          )}
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Active Target Outputs List */}
              <div
                data-testid="wizard-targets-list"
                className="rounded-lg border p-2.5 space-y-2 mt-1"
                style={{
                  backgroundColor: 'var(--theme-bg)',
                  borderColor: 'var(--theme-border)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[var(--theme-text)]">
                    Target Outputs ({targetOutputs.length})
                  </span>
                  <span className="text-[10px] text-[var(--theme-text-muted)]">
                    {planMode === 'target_output'
                      ? 'Desired rate / min'
                      : isMultiTarget
                        ? 'Relative output ratio'
                        : 'Maximized from resources'}
                  </span>
                </div>

                <div className="space-y-1.5 max-h-36 overflow-y-auto pr-0.5">
                  {targetOutputs.map((row) => {
                    const it = profile.items[row.itemId];
                    const unit = formatItemRateUnit(it);
                    const isFocused = row.itemId === focusedItemId;
                    return (
                      <div
                        key={row.itemId}
                        onClick={() => setActiveTargetId(row.itemId)}
                        className={`flex items-center gap-1.5 rounded-md border px-2 py-1 cursor-pointer transition ${
                          isFocused
                            ? 'border-[var(--theme-primary)]'
                            : 'border-[var(--theme-border)] hover:border-[var(--theme-text-muted)]'
                        }`}
                        style={{ backgroundColor: 'var(--theme-surface)' }}
                      >
                        {it?.icon && (
                          <img
                            src={it.icon}
                            alt=""
                            className="w-4 h-4 object-contain shrink-0"
                          />
                        )}
                        <span
                          className="text-[11px] font-semibold truncate flex-1 min-w-0"
                          title={it?.name ?? row.itemId}
                        >
                          {it?.name ?? row.itemId}
                        </span>
                        {(planMode === 'target_output' || isMultiTarget) && (
                          <>
                            <input
                              type="number"
                              min={0.1}
                              max={100000}
                              step="any"
                              aria-label={
                                planMode === 'target_output'
                                  ? `${it?.name ?? row.itemId} target rate`
                                  : `${it?.name ?? row.itemId} output ratio`
                              }
                              value={row.ratePerMin || ''}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) =>
                                updateTargetRate(
                                  row.itemId,
                                  Math.max(0.1, Number(e.target.value) || 0.1)
                                )
                              }
                              className="w-18 rounded border px-1.5 py-0.5 text-right text-xs font-mono font-bold outline-none focus:border-[var(--theme-primary)]"
                              style={{
                                backgroundColor: 'var(--theme-bg)',
                                borderColor: 'var(--theme-border)',
                              }}
                            />
                            <span className="text-[10px] font-mono text-[var(--theme-text-muted)] shrink-0">
                              {planMode === 'target_output' ? unit : '×'}
                            </span>
                          </>
                        )}
                        {targetOutputs.length > 1 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeTargetItem(row.itemId);
                            }}
                            aria-label={`Remove ${it?.name ?? row.itemId} target`}
                            title={`Remove ${it?.name ?? row.itemId}`}
                            className="p-0.5 rounded text-[var(--theme-text-muted)] hover:text-red-400 cursor-pointer shrink-0"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
                {planMode === 'maximize_output' && isMultiTarget && (
                  <p className="text-[10px] leading-snug text-[var(--theme-text-muted)]">
                    Set the relative share (<strong>×</strong>) for each item (e.g. <code>2</code>{' '}
                    and <code>1</code> makes twice as much of the first item) — the optimizer scales
                    all outputs together to max out your resources.
                  </p>
                )}
              </div>
            </div>

            {/* Right column: Mode, Resource Limits, Tier/Alternates, Recipe Preview, Outpost */}
            <div className="space-y-3">
              {/* Planning Mode Toggle */}
              <div className="space-y-1">
                <span className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                  Planning Mode
                </span>
                <div
                  role="tablist"
                  aria-label="Planning Mode"
                  className="grid grid-cols-2 gap-1 rounded-lg border p-0.5"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={planMode === 'target_output'}
                    onClick={() => switchPlanMode('target_output')}
                    className={`rounded-md px-2 py-1 text-[11px] font-semibold transition cursor-pointer ${
                      planMode === 'target_output'
                        ? 'text-white shadow-xs'
                        : 'text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]'
                    }`}
                    style={
                      planMode === 'target_output'
                        ? { backgroundColor: 'var(--theme-primary)' }
                        : undefined
                    }
                  >
                    Target Output
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={planMode === 'maximize_output'}
                    onClick={() => switchPlanMode('maximize_output')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition cursor-pointer ${
                      planMode === 'maximize_output'
                        ? 'text-white shadow-xs'
                        : 'text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]'
                    }`}
                    style={
                      planMode === 'maximize_output'
                        ? { backgroundColor: 'var(--theme-primary)' }
                        : undefined
                    }
                  >
                    <Gauge className="w-3 h-3" />
                    <span>From Resources</span>
                  </button>
                </div>
              </div>

              {/* Resource Limits Panel (required in From Resources, optional in Target Output) */}
              {!limitsPanelOpen ? (
                <button
                  type="button"
                  onClick={() => setShowLimitsInTargetMode(true)}
                  className="w-full flex items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2 text-[11px] font-medium text-[var(--theme-text-muted)] hover:border-[var(--theme-primary)] hover:text-[var(--theme-text)] cursor-pointer transition"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Lock className="w-3.5 h-3.5 text-[var(--theme-primary)]" />
                    <span>Resource Limits &amp; Banned Resources (Optional)</span>
                  </span>
                  <Plus className="w-3.5 h-3.5" />
                </button>
              ) : (
                <div
                  data-testid="wizard-resource-limits"
                  className="rounded-lg border p-2.5 space-y-2"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-[var(--theme-text)]">
                      {planMode === 'maximize_output'
                        ? 'Dedicated Resource Limits'
                        : 'Resource Limits (Optional Caps)'}
                    </span>
                    <div className="flex items-center gap-1.5">
                      {relevantRawResources.length > 0 && (
                        <button
                          type="button"
                          onClick={addAllRequiredResources}
                          className="text-[10px] font-semibold text-[var(--theme-accent)] hover:underline cursor-pointer"
                          title="Add all required raw resources for your target items"
                        >
                          + Add Required
                        </button>
                      )}
                      {planMode === 'target_output' &&
                        resourceBudgets.length === 0 &&
                        bannedResourceIds.length === 0 && (
                        <button
                          type="button"
                          onClick={() => setShowLimitsInTargetMode(false)}
                          className="text-[10px] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)] cursor-pointer"
                        >
                          Hide
                        </button>
                      )}
                    </div>
                  </div>

                  {resourceBudgets.length === 0 ? (
                    <div className="rounded border border-dashed border-[var(--theme-border)] px-2 py-2 text-[11px] text-[var(--theme-text-muted)] text-center">
                      {planMode === 'maximize_output'
                        ? 'Pick resources below to cap supply and calculate the optimal max factory.'
                        : 'Add any resource caps below — the optimizer picks recipes that stay within your limits.'}
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-36 overflow-y-auto pr-0.5">
                      {resourceBudgets.map((row) => {
                        const it = profile.items[row.itemId];
                        const unit = formatItemRateUnit(it);
                        return (
                          <div
                            key={row.itemId}
                            className="flex items-center gap-1.5 rounded-md border px-2 py-1"
                            style={{
                              backgroundColor: 'var(--theme-surface)',
                              borderColor: 'var(--theme-border)',
                            }}
                          >
                            {it?.icon && (
                              <img
                                src={it.icon}
                                alt=""
                                className="w-4 h-4 object-contain shrink-0"
                              />
                            )}
                            <span
                              className="text-[11px] font-medium truncate flex-1 min-w-0"
                              title={it?.name ?? row.itemId}
                            >
                              {it?.name ?? row.itemId}
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={100000}
                              step="any"
                              aria-label={`${it?.name ?? row.itemId} dedicated rate`}
                              value={row.ratePerMin || ''}
                              onChange={(e) =>
                                updateBudgetRate(row.itemId, Math.max(0, Number(e.target.value) || 0))
                              }
                              className="w-18 rounded border px-1.5 py-0.5 text-right text-xs font-mono font-bold outline-none focus:border-[var(--theme-primary)]"
                              style={{
                                backgroundColor: 'var(--theme-bg)',
                                borderColor: 'var(--theme-border)',
                              }}
                            />
                            <span className="text-[10px] font-mono text-[var(--theme-text-muted)] shrink-0">
                              {unit}
                            </span>
                            <button
                              type="button"
                              onClick={() => banResourceItem(row.itemId)}
                              aria-label={`Ban ${it?.name ?? row.itemId}`}
                              title={`Ban ${it?.name ?? row.itemId} (plan around using alternate recipes)`}
                              className="p-0.5 rounded text-[var(--theme-text-muted)] hover:text-rose-400 cursor-pointer shrink-0"
                            >
                              <Ban className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => removeBudgetItem(row.itemId)}
                              title={`Remove ${it?.name ?? row.itemId}`}
                              className="p-0.5 rounded text-[var(--theme-text-muted)] hover:text-red-400 cursor-pointer shrink-0"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {/* Quick-add chips for relevant raw resources not yet added or banned */}
                  {(() => {
                    const addedSet = new Set([
                      ...resourceBudgets.map((b) => b.itemId),
                      ...bannedResourceIds,
                    ]);
                    const unaddedRelevant = relevantRawResources.filter(
                      (r) => !addedSet.has(r.itemId)
                    );
                    if (unaddedRelevant.length === 0) return null;
                    return (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {unaddedRelevant.slice(0, 8).map((r) => {
                          const it = profile.items[r.itemId];
                          return (
                            <button
                              key={r.itemId}
                              type="button"
                              onClick={() => addBudgetItem(r.itemId)}
                              className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium hover:border-[var(--theme-primary)] hover:text-[var(--theme-primary)] cursor-pointer transition"
                              style={{
                                backgroundColor: 'var(--theme-surface)',
                                borderColor: 'var(--theme-border)',
                              }}
                              title={
                                r.fromStandardPath
                                  ? `Add required raw resource (${it?.name})`
                                  : `Add alternate-path raw resource (${it?.name})`
                              }
                            >
                              <Plus className="w-2.5 h-2.5" />
                              {it?.icon && (
                                <img
                                  src={it.icon}
                                  alt=""
                                  className="w-3 h-3 object-contain shrink-0"
                                />
                              )}
                              <span>{it?.name ?? r.itemId}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })()}

                  {/* Add any raw resource or intermediate item */}
                  <select
                    aria-label="Add dedicated resource or intermediate"
                    value=""
                    onChange={(e) => {
                      if (e.target.value) addBudgetItem(e.target.value);
                    }}
                    className="w-full rounded-md border px-2 py-1 text-[11px]"
                    style={{
                      backgroundColor: 'var(--theme-surface)',
                      borderColor: 'var(--theme-border)',
                    }}
                  >
                    <option value="">+ Add raw resource or intermediate…</option>
                    {budgetableItemGroups.raw.length > 0 && (
                      <optgroup label="Raw Resources">
                        {budgetableItemGroups.raw.map((it) => (
                          <option key={it.id} value={it.id}>
                            {it.name} ({formatItemRateUnit(it)})
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {budgetableItemGroups.intermediates.length > 0 && (
                      <optgroup label="Craftable Intermediates (use as supply)">
                        {budgetableItemGroups.intermediates.map((it) => (
                          <option key={it.id} value={it.id}>
                            {it.name} ({formatItemRateUnit(it)})
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>

                  {resourceBudgets.length > 0 && (
                    <label className="flex items-center gap-2 pt-0.5 cursor-pointer text-[11px]">
                      <input
                        type="checkbox"
                        checked={strictResourceBudget}
                        onChange={(e) => {
                          setStrictResourceBudget(e.target.checked);
                          setPreview(null);
                          setPlanError(null);
                        }}
                        className="accent-[var(--theme-primary)]"
                      />
                      <span>Restrict to listed resources only (no extra raw ores)</span>
                    </label>
                  )}

                  {/* Banned Resources / Items (plan around via alternate recipes) */}
                  <div
                    data-testid="wizard-banned-resources"
                    className="pt-2 border-t border-[var(--theme-border)] space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-rose-300">
                        <Ban className="w-3 h-3" />
                        <span>Banned Resources ({validBannedIds.length})</span>
                      </span>
                      <span className="text-[10px] text-[var(--theme-text-muted)]">
                        Finds alternate paths without these
                      </span>
                    </div>

                    {validBannedIds.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {validBannedIds.map((id) => {
                          const it = profile.items[id];
                          return (
                            <span
                              key={`ban-${id}`}
                              className="inline-flex items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-200"
                            >
                              {it?.icon && (
                                <img
                                  src={it.icon}
                                  alt=""
                                  className="w-3 h-3 object-contain shrink-0"
                                />
                              )}
                              <span>{it?.name ?? id}</span>
                              <button
                                type="button"
                                onClick={() => unbanResourceItem(id)}
                                aria-label={`Unban ${it?.name ?? id}`}
                                title={`Remove ${it?.name ?? id} ban`}
                                className="hover:text-white cursor-pointer"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    )}

                    <select
                      aria-label="Ban a resource or intermediate"
                      value=""
                      onChange={(e) => {
                        if (e.target.value) banResourceItem(e.target.value);
                      }}
                      className="w-full rounded-md border px-2 py-1 text-[11px]"
                      style={{
                        backgroundColor: 'var(--theme-surface)',
                        borderColor: 'var(--theme-border)',
                      }}
                    >
                      <option value="">⊘ Ban a resource or item (e.g. Bauxite, Crude Oil, Screws)…</option>
                      {bannableItemGroups.raw.length > 0 && (
                        <optgroup label="Raw Resources">
                          {bannableItemGroups.raw.map((it) => (
                            <option key={it.id} value={it.id}>
                              {it.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {bannableItemGroups.intermediates.length > 0 && (
                        <optgroup label="Craftable Intermediates (e.g. Screw)">
                          {bannableItemGroups.intermediates.map((it) => (
                            <option key={it.id} value={it.id}>
                              {it.name}
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>

                    {validBannedIds.length > 0 && !allowAlternates && (
                      <div className="flex items-center justify-between gap-2 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
                        <span>Enable Alternate Recipes so the optimizer can route around bans.</span>
                        <button
                          type="button"
                          onClick={() => {
                            setAllowAlternates(true);
                            setPreview(null);
                            setPlanError(null);
                          }}
                          className="shrink-0 rounded bg-amber-500 px-1.5 py-0.5 font-bold text-slate-950 cursor-pointer"
                        >
                          Enable
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-[var(--theme-text-muted)]">
                  <span>Unlocked Milestone Tier</span>
                  <span className="font-bold text-[var(--theme-text)]">
                    Tier ≤ {Math.min(maxTier, maxProfileTier)}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={maxProfileTier}
                  value={Math.min(maxTier, maxProfileTier)}
                  onChange={(e) => {
                    setMaxTier(Number(e.target.value));
                    setTierNotice(null);
                    setPreview(null);
                    setPlanError(null);
                  }}
                  className="w-full accent-[var(--theme-primary)]"
                />
                {tierNotice && (
                  <p className="text-[10px] text-sky-400 leading-snug">{tierNotice}</p>
                )}
              </div>

              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={allowAlternates}
                  onChange={(e) => {
                    setAllowAlternates(e.target.checked);
                    setPreview(null);
                    setPlanError(null);
                  }}
                  className="accent-[var(--theme-primary)]"
                />
                <span>Allow Alternate Recipes</span>
              </label>

              {lockedTarget ? (
                <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-300 flex items-center justify-between gap-2">
                  <span>
                    <strong>{profile.items[lockedTarget.itemId]?.name}</strong> unlocks at{' '}
                    <strong>Tier {lockedTarget.requiredTier}</strong> (currently Tier ≤ {maxTier}).
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMaxTier(Math.min(lockedTarget.requiredTier, maxProfileTier));
                      setTierNotice(null);
                      setPlanError(null);
                      setPreview(null);
                    }}
                    className="shrink-0 rounded px-2 py-1 text-[10px] font-bold bg-amber-500 text-slate-950 cursor-pointer hover:opacity-90"
                  >
                    Set Tier {lockedTarget.requiredTier}
                  </button>
                </div>
              ) : (
                candidateRecipes.length > 0 &&
                activeTargetRow &&
                (() => {
                  const previewRecipe =
                    (focusedPreferredRecipeId ? profile.recipes[focusedPreferredRecipeId] : null) ??
                    candidateRecipes[0];
                  const previewMachine = previewRecipe
                    ? profile.machines[previewRecipe.machineId]
                    : undefined;
                  const targetOutEntry = previewRecipe?.outputs.find(
                    (o) => o.itemId === focusedItemId
                  );
                  const targetOutRate100 =
                    previewRecipe && targetOutEntry
                      ? (targetOutEntry.amount / previewRecipe.durationSec) * 60
                      : 0;
                  const previewMachinesNeeded =
                    targetOutRate100 > 0 ? activeTargetRow.ratePerMin / targetOutRate100 : 0;

                  const formatTargetRateOption = (r: (typeof candidateRecipes)[number]) => {
                    const out = r.outputs.find((o) => o.itemId === focusedItemId) ?? r.outputs[0];
                    if (!out) return '';
                    const rate = (out.amount / r.durationSec) * 60;
                    const it = profile.items[out.itemId];
                    return ` — ${snapRational(rate).formatted}${formatItemRateUnit(it)} @ 100%`;
                  };

                  return (
                    <div className="space-y-2">
                      <label className="block space-y-1">
                        <span className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                          Preferred Recipe for {focusedItem?.name ?? 'Target'} (Optional)
                        </span>
                        <select
                          value={focusedPreferredRecipeId}
                          onChange={(e) =>
                            updateTargetPreferredRecipe(focusedItemId, e.target.value)
                          }
                          className="w-full rounded-md border px-2 py-1.5 text-xs"
                          style={{
                            backgroundColor: 'var(--theme-bg)',
                            borderColor: 'var(--theme-border)',
                          }}
                        >
                          <option value="">
                            {allowAlternates
                              ? 'Auto-select optimal recipe'
                              : `Standard: ${candidateRecipes[0].name}${formatTargetRateOption(candidateRecipes[0])}`}
                          </option>
                          {candidateRecipes.map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.name} ({profile.machines[r.machineId]?.name})
                              {formatTargetRateOption(r)} · T{r.tier}
                              {r.isAlternate ? ' [ALT]' : ' [Standard]'}
                            </option>
                          ))}
                        </select>
                      </label>

                      {previewRecipe && (
                        <div
                          className="rounded-lg border px-2.5 py-2 space-y-1.5 text-[11px]"
                          style={{
                            backgroundColor: 'var(--theme-bg)',
                            borderColor: 'var(--theme-border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-1.5 min-w-0 font-semibold text-[var(--theme-text)]">
                              {previewMachine?.icon && (
                                <img
                                  src={previewMachine.icon}
                                  alt=""
                                  className="w-4 h-4 object-contain shrink-0"
                                />
                              )}
                              <span className="truncate">
                                1× {previewMachine?.name ?? 'Machine'} @ 100%
                              </span>
                            </span>
                            <span className="font-mono text-[10px] text-[var(--theme-text-muted)] shrink-0">
                              {previewRecipe.durationSec}s
                              {previewMachine && previewMachine.powerMW > 0
                                ? ` · ${previewMachine.powerMW} MW`
                                : ''}
                            </span>
                          </div>

                          <div className="space-y-0.5 text-[10px] font-mono">
                            {previewRecipe.outputs.map((out) => {
                              const it = profile.items[out.itemId];
                              const rate = (out.amount / previewRecipe.durationSec) * 60;
                              const isTarget = out.itemId === focusedItemId;
                              return (
                                <div
                                  key={`out-${out.itemId}`}
                                  className="flex items-center justify-between gap-2"
                                >
                                  <span
                                    className={`inline-flex items-center gap-1 min-w-0 truncate ${
                                      isTarget
                                        ? 'font-bold text-[var(--theme-primary)]'
                                        : 'text-[var(--theme-text-muted)]'
                                    }`}
                                  >
                                    <span>Out:</span>
                                    {it?.icon && (
                                      <img
                                        src={it.icon}
                                        alt=""
                                        className="w-3.5 h-3.5 object-contain shrink-0"
                                      />
                                    )}
                                    <span className="truncate">{it?.name ?? out.itemId}</span>
                                  </span>
                                  <span
                                    className={`shrink-0 ${
                                      isTarget
                                        ? 'font-bold text-[var(--theme-primary)]'
                                        : 'text-[var(--theme-text)]'
                                    }`}
                                  >
                                    {snapRational(rate).formatted}
                                    {formatItemRateUnit(it)}
                                  </span>
                                </div>
                              );
                            })}
                            {previewRecipe.inputs.map((inp) => {
                              const it = profile.items[inp.itemId];
                              const rate = (inp.amount / previewRecipe.durationSec) * 60;
                              return (
                                <div
                                  key={`in-${inp.itemId}`}
                                  className="flex items-center justify-between gap-2 text-[var(--theme-text-muted)]"
                                >
                                  <span className="inline-flex items-center gap-1 min-w-0 truncate">
                                    <span>In:</span>
                                    {it?.icon && (
                                      <img
                                        src={it.icon}
                                        alt=""
                                        className="w-3.5 h-3.5 object-contain shrink-0"
                                      />
                                    )}
                                    <span className="truncate">{it?.name ?? inp.itemId}</span>
                                  </span>
                                  <span className="shrink-0">
                                    {snapRational(rate).formatted}
                                    {formatItemRateUnit(it)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>

                          {planMode === 'target_output' && targetOutRate100 > 0 && (
                            <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--theme-border)] text-[10px]">
                              <span className="text-[var(--theme-text-muted)]">
                                At target ({snapRational(activeTargetRow.ratePerMin).formatted}
                                {formatItemRateUnit(focusedItem)}):{' '}
                                <strong className="font-mono text-[var(--theme-text)]">
                                  {snapRational(previewMachinesNeeded).formatted}×
                                </strong>
                              </span>
                              {Math.abs(activeTargetRow.ratePerMin - targetOutRate100) > 1e-3 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    updateTargetRate(
                                      focusedItemId,
                                      Math.round(targetOutRate100 * 1000) / 1000
                                    )
                                  }
                                  className="font-semibold text-[var(--theme-accent)] hover:underline cursor-pointer shrink-0"
                                  title="Set target output rate to match 1 machine at 100%"
                                >
                                  Use 1× ({snapRational(targetOutRate100).formatted})
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()
              )}

              <div className="pt-1 space-y-1.5 border-t border-[var(--theme-border)]">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={wrapAsOutpost}
                    onChange={(e) => setWrapAsOutpost(e.target.checked)}
                    className="accent-[var(--theme-primary)]"
                  />
                  <span className="inline-flex items-center gap-1 font-medium">
                    <Layers className="w-3.5 h-3.5 text-[var(--theme-primary)]" />
                    Wrap generated chain in a Sub-Graph Outpost
                  </span>
                </label>
                {wrapAsOutpost && (
                  <input
                    type="text"
                    value={outpostName}
                    onChange={(e) => setOutpostName(e.target.value)}
                    placeholder={
                      isMultiTarget
                        ? `Multi-Item Factory (${targetOutputs.length} outputs)`
                        : `${focusedItem?.name ?? 'Outpost'} (${
                            preview
                              ? snapRational(preview.summary.targetRatePerMin).formatted
                              : planMode === 'maximize_output'
                                ? 'Max'
                                : activeTargetRow?.ratePerMin ?? 30
                          }/min)`
                    }
                    className="w-full rounded-md border px-2.5 py-1 text-xs"
                    style={{
                      backgroundColor: 'var(--theme-bg)',
                      borderColor: 'var(--theme-border)',
                    }}
                  />
                )}
              </div>
            </div>
          </div>

          {planError && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-red-400 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <span>{planError}</span>
              {planMode === 'target_output' && validBudgetEntries.length > 0 && (
                <button
                  type="button"
                  onClick={() => void runPlan('maximize_output')}
                  className="shrink-0 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white px-2.5 py-1 text-[11px] font-bold cursor-pointer"
                >
                  Build Max Optimal Plan
                </button>
              )}
            </div>
          )}

          {/* Plan Preview */}
          {preview && (
            <div
              className="rounded-xl border p-3.5 space-y-3"
              style={{
                backgroundColor: 'var(--theme-surface-alt)',
                borderColor: 'var(--theme-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <span className="font-bold text-xs uppercase tracking-wider text-[var(--theme-primary)]">
                  Calculated Production Plan
                </span>
                <span className="text-[11px] font-mono text-[var(--theme-text-muted)]">
                  {preview.graph.nodes.length} nodes • {preview.graph.edges.length} belts/pipes
                </span>
              </div>

              {(preview.summary.mode === 'maximize_output' ||
                preview.summary.targetOutputs.length > 1) && (
                <div
                  data-testid="wizard-max-output-banner"
                  className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 space-y-1.5"
                >
                  <div className="text-[11px] font-semibold text-emerald-300">
                    {preview.summary.mode === 'maximize_output'
                      ? preview.summary.targetOutputs.length > 1
                        ? 'Max Achievable Factory Outputs'
                        : 'Max Achievable Output'
                      : `Planned Outputs (${preview.summary.targetOutputs.length} items)`}
                  </div>
                  <div className="flex flex-wrap gap-x-4 gap-y-1">
                    {preview.summary.targetOutputs.map((out) => {
                      const it = profile.items[out.itemId];
                      return (
                        <span
                          key={out.itemId}
                          className="inline-flex items-center gap-1.5 font-mono text-sm font-bold text-emerald-200"
                        >
                          {it?.icon && (
                            <img
                              src={it.icon}
                              alt=""
                              className="w-4 h-4 object-contain shrink-0"
                            />
                          )}
                          <span>
                            {snapRational(out.ratePerMin).formatted}
                            {formatItemRateUnit(it)}
                          </span>
                          <span className="text-xs font-sans font-semibold text-emerald-300/90">
                            {it?.name ?? out.itemId}
                          </span>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                    {validBudgetEntries.length > 0 ? 'Capped & Raw Inputs' : 'Raw Inputs'}
                  </div>
                  <div className="space-y-1">
                    {preview.summary.rawInputs.map((r) => {
                      const it = profile.items[r.itemId];
                      const isLimiting = preview.summary.limitingResourceIds.includes(r.itemId);
                      const unit = formatItemRateUnit(it);
                      return (
                        <div
                          key={r.itemId}
                          className="flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="inline-flex items-center gap-1 min-w-0 truncate">
                            <span className="truncate">{it?.name ?? r.itemId}</span>
                            {isLimiting && (
                              <span className="shrink-0 rounded bg-amber-500/20 px-1 py-0.2 text-[9px] font-bold uppercase text-amber-300">
                                Maxed
                              </span>
                            )}
                          </span>
                          <span className="font-mono font-semibold shrink-0">
                            {snapRational(r.ratePerMin).formatted}
                            {r.budgetPerMin !== undefined
                              ? ` / ${snapRational(r.budgetPerMin).formatted}`
                              : ''}
                            {unit}
                          </span>
                        </div>
                      );
                    })}
                    {validBudgetEntries
                      .filter(
                        (b) => !preview.summary.rawInputs.some((r) => r.itemId === b.itemId)
                      )
                      .map((unused) => {
                        const it = profile.items[unused.itemId];
                        return (
                          <div
                            key={`unused-${unused.itemId}`}
                            className="flex items-center justify-between gap-2 text-[11px] text-[var(--theme-text-muted)]"
                          >
                            <span className="truncate">{it?.name ?? unused.itemId}</span>
                            <span className="font-mono shrink-0">
                              0 / {snapRational(unused.ratePerMin).formatted}
                              {formatItemRateUnit(it)}
                            </span>
                          </div>
                        );
                      })}
                  </div>
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                    Machines ({preview.summary.selectedRecipes.length} stages)
                  </div>
                  <div className="space-y-1 max-h-28 overflow-y-auto">
                    {preview.summary.selectedRecipes.map((sr) => {
                      const rec = profile.recipes[sr.recipeId];
                      const mach = rec ? profile.machines[rec.machineId] : undefined;
                      return (
                        <div
                          key={sr.recipeId}
                          className="flex items-center justify-between text-[11px]"
                        >
                          <span className="truncate">
                            {rec?.name} ({mach?.name})
                          </span>
                          <span className="font-mono font-bold text-[var(--theme-primary)]">
                            {snapRational(sr.machineCount).formatted}×
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex items-center justify-end gap-2 px-5 py-3 border-t"
          style={{
            backgroundColor: 'var(--theme-surface-alt)',
            borderColor: 'var(--theme-border)',
          }}
        >
          <button
            type="button"
            onClick={() => setWizardOpen(false)}
            className="rounded-lg border px-3.5 py-1.5 text-xs font-semibold hover:bg-[var(--theme-surface)] cursor-pointer"
            style={{ borderColor: 'var(--theme-border)' }}
          >
            Cancel
          </button>

          <button
            type="button"
            disabled={
              planning ||
              targetOutputs.length === 0 ||
              Boolean(lockedTarget) ||
              (planMode === 'maximize_output' && validBudgetEntries.length === 0)
            }
            onClick={handleComputePlan}
            className="inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-xs font-bold hover:border-[var(--theme-primary)] disabled:opacity-50 cursor-pointer"
            style={{
              backgroundColor: 'var(--theme-surface)',
              borderColor: 'var(--theme-border)',
            }}
          >
            {planning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Play className="w-3.5 h-3.5" />
            )}
            <span>Calculate Chain</span>
          </button>

          <button
            type="button"
            disabled={!preview}
            onClick={handleInsert}
            className="inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-bold text-white shadow disabled:opacity-40 cursor-pointer"
            style={{ backgroundColor: 'var(--theme-primary)' }}
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>Insert onto Canvas</span>
          </button>
        </div>
      </div>
    </div>
  );
}
