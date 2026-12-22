import { useEffect, useMemo, useState } from 'react';
import { Gauge, Layers, Loader2, Play, Plus, Search, Sparkles, Trash2, X, Zap } from 'lucide-react';
import { useFactoryStore } from '../../store/factoryStore';
import {
  formatItemRateUnit,
  getDisplayAlias,
  getMaxProfileTier,
  searchItems,
} from '../../utils/search';
import { solverClient } from '../../solver/workerClient';
import {
  getRelevantRawResources,
  type WizardPlanMode,
  type WizardPlanResult,
} from '../../wizard/planner';
import {
  getRecipeGeneratedMW,
  listPowerRecipes,
  type PowerPlanResult,
} from '../../wizard/powerPlanner';
import { snapRational } from '../../solver/rational';

type WizardUiMode = WizardPlanMode | 'power_setup';

export function AutoExpandModal() {
  const profile = useFactoryStore((s) => s.profile);
  const wizardOpen = useFactoryStore((s) => s.wizardOpen);
  const storeMaxTier = useFactoryStore((s) => s.maxUnlockedTier);
  const storeAllowAlts = useFactoryStore((s) => s.allowAlternates);

  const solverResult = useFactoryStore((s) => s.solverResult);
  const wizardPowerPrefillMW = useFactoryStore((s) => s.wizardPowerPrefillMW);

  const setWizardOpen = useFactoryStore((s) => s.setWizardOpen);
  const clearWizardPowerPrefill = useFactoryStore((s) => s.clearWizardPowerPrefill);
  const insertGraphFragment = useFactoryStore((s) => s.insertGraphFragment);

  const [itemSearch, setItemSearch] = useState('');
  const [targetItemId, setTargetItemId] = useState('');
  const [planMode, setPlanMode] = useState<WizardUiMode>('target_output');
  const [targetRate, setTargetRate] = useState(30);
  const [resourceBudgets, setResourceBudgets] = useState<
    Array<{ itemId: string; ratePerMin: number }>
  >([]);
  const [maxTier, setMaxTier] = useState(storeMaxTier);
  const [allowAlternates, setAllowAlternates] = useState(storeAllowAlts);
  const [preferredRecipeId, setPreferredRecipeId] = useState('');
  const [wrapAsOutpost, setWrapAsOutpost] = useState(false);
  const [outpostName, setOutpostName] = useState('');

  const [planning, setPlanning] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [tierNotice, setTierNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<WizardPlanResult | null>(null);

  // Power Setup mode state
  const [powerRecipeId, setPowerRecipeId] = useState('');
  const [powerTargetMW, setPowerTargetMW] = useState(300);
  const [powerPreview, setPowerPreview] = useState<PowerPlanResult | null>(null);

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
    if (wizardPowerPrefillMW !== null) {
      setPlanMode('power_setup');
      setPowerTargetMW(wizardPowerPrefillMW > 0 ? Math.ceil(wizardPowerPrefillMW) : 300);
      setPowerPreview(null);
      clearWizardPowerPrefill();
    }
    const cap = getMaxProfileTier(profile);
    let nextTarget = targetItemId;
    if (!nextTarget || !profile.items[nextTarget]) {
      nextTarget = craftableItems[0]?.id ?? Object.keys(profile.items)[0] ?? '';
      setTargetItemId(nextTarget);
      setPreferredRecipeId('');
    }
    const reqTier = nextTarget ? getRequiredTierForItem(nextTarget) : 0;
    const baseTier = Math.min(storeMaxTier, cap);
    if (reqTier > baseTier) {
      setMaxTier(Math.min(reqTier, cap));
      setTierNotice(
        `Tier raised to ≤ ${Math.min(reqTier, cap)} so standard recipes for ${profile.items[nextTarget]?.name ?? nextTarget} are available.`
      );
    } else {
      setMaxTier(baseTier);
      setTierNotice(null);
    }
    setAllowAlternates(storeAllowAlts);
    setResourceBudgets((prev) => prev.filter((row) => Boolean(profile.items[row.itemId]) && row.itemId !== nextTarget));
    setPreview(null);
    setPlanError(null);
  }, [wizardOpen, profile, storeMaxTier, storeAllowAlts, wizardPowerPrefillMW, clearWizardPowerPrefill]);

  const candidateRecipes = useMemo(() => {
    if (!profile || !targetItemId) return [];
    return Object.values(profile.recipes)
      .filter((r) => {
        const m = profile.machines[r.machineId];
        return (
          m &&
          m.category !== 'power' &&
          r.outputs.some((o) => o.itemId === targetItemId) &&
          r.tier <= maxTier &&
          (allowAlternates || !r.isAlternate)
        );
      })
      .sort((a, b) => {
        // Always list Standard recipes first, then Alternates, sorted by tier & name
        if (a.isAlternate !== b.isAlternate) return a.isAlternate ? 1 : -1;
        if (a.tier !== b.tier) return a.tier - b.tier;
        return a.name.localeCompare(b.name);
      });
  }, [profile, targetItemId, maxTier, allowAlternates]);

  const powerRecipes = useMemo(() => {
    if (!profile) return [];
    return listPowerRecipes(profile, maxTier, allowAlternates);
  }, [profile, maxTier, allowAlternates]);

  useEffect(() => {
    if (!profile) return;
    if (!powerRecipeId || !powerRecipes.some((r) => r.id === powerRecipeId)) {
      setPowerRecipeId(powerRecipes[0]?.id ?? '');
      setPowerPreview(null);
    }
  }, [profile, powerRecipes, powerRecipeId]);

  const filteredPowerRecipes = useMemo(() => {
    const q = itemSearch.trim().toLowerCase();
    if (!profile || !q) return powerRecipes;
    return powerRecipes.filter((r) => {
      const m = profile.machines[r.machineId];
      return (
        r.name.toLowerCase().includes(q) ||
        (m?.name.toLowerCase().includes(q) ?? false)
      );
    });
  }, [profile, powerRecipes, itemSearch]);

  const selectedPowerRecipe = powerRecipeId ? profile?.recipes[powerRecipeId] : undefined;

  const relevantRawResources = useMemo(() => {
    if (!profile || !targetItemId) return [];
    return getRelevantRawResources(
      profile,
      targetItemId,
      maxTier,
      allowAlternates,
      preferredRecipeId || undefined
    );
  }, [profile, targetItemId, maxTier, allowAlternates, preferredRecipeId]);

  const budgetableItemGroups = useMemo(() => {
    if (!profile) return { raw: [], intermediates: [] };
    const alreadyAdded = new Set(resourceBudgets.map((b) => b.itemId));
    const allItems = Object.values(profile.items).filter(
      (it) => it.id !== targetItemId && !alreadyAdded.has(it.id)
    );
    const raw = allItems
      .filter((it) => it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    const intermediates = allItems
      .filter((it) => !it.isRawResource)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { raw, intermediates };
  }, [profile, targetItemId, resourceBudgets]);

  const requiredTargetTier = targetItemId ? getRequiredTierForItem(targetItemId) : 0;
  const targetLockedByTier = Boolean(targetItemId) && candidateRecipes.length === 0 && requiredTargetTier > maxTier;

  if (!wizardOpen || !profile) return null;

  const targetItem = profile.items[targetItemId];

  const getDefaultBudgetRate = (itemId: string): number => {
    const it = profile.items[itemId];
    return it && it.form !== 'solid' ? 300 : 120;
  };

  const validBudgetEntries = resourceBudgets.filter(
    (b) => b.itemId !== targetItemId && Number.isFinite(b.ratePerMin) && b.ratePerMin > 0
  );

  const addBudgetItem = (itemId: string) => {
    if (!itemId || itemId === targetItemId) return;
    setResourceBudgets((prev) => {
      if (prev.some((b) => b.itemId === itemId)) return prev;
      return [...prev, { itemId, ratePerMin: getDefaultBudgetRate(itemId) }];
    });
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

  const switchPlanMode = (nextMode: WizardUiMode) => {
    setPlanMode(nextMode);
    setPreview(null);
    setPowerPreview(null);
    setPlanError(null);
    if (nextMode === 'maximize_output') {
      const relevantSet = new Set(relevantRawResources.map((r) => r.itemId));
      const hasRelevant = resourceBudgets.some(
        (b) => b.itemId !== targetItemId && b.ratePerMin > 0 && relevantSet.has(b.itemId)
      );
      if (resourceBudgets.length === 0 || (!hasRelevant && relevantRawResources.length > 0)) {
        const primary = relevantRawResources[0];
        if (primary) {
          setResourceBudgets([
            { itemId: primary.itemId, ratePerMin: getDefaultBudgetRate(primary.itemId) },
          ]);
        }
      }
    }
  };

  const handleComputePlan = async () => {
    if (!profile) return;
    if (planMode === 'power_setup') {
      if (!powerRecipeId) {
        setPlanError('Pick a power generator source first.');
        return;
      }
      setPlanning(true);
      setPlanError(null);
      try {
        const result = await solverClient.planPower(profile, {
          generatorRecipeId: powerRecipeId,
          targetMW: powerTargetMW,
          maxTier,
          allowAlternates,
          constraints: useFactoryStore.getState().plannerConstraints,
        });
        setPowerPreview(result);
        setPreview(null);
      } catch (err) {
        setPlanError(err instanceof Error ? err.message : String(err));
        setPowerPreview(null);
      } finally {
        setPlanning(false);
      }
      return;
    }
    if (!targetItemId) return;
    setPlanning(true);
    setPlanError(null);
    try {
      const budgetMap: Record<string, number> = {};
      if (planMode === 'maximize_output') {
        for (const row of validBudgetEntries) {
          budgetMap[row.itemId] = row.ratePerMin;
        }
      }
      const result = await solverClient.plan(profile, {
        targetItemId,
        targetRatePerMin: targetRate,
        maxTier,
        allowAlternates,
        mode: planMode,
        resourceBudgets: planMode === 'maximize_output' ? budgetMap : undefined,
        preferredRecipeByItem: preferredRecipeId
          ? { [targetItemId]: preferredRecipeId }
          : undefined,
        constraints: useFactoryStore.getState().plannerConstraints,
      });
      setPreview(result);
      setPowerPreview(null);
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : String(err));
      setPreview(null);
    } finally {
      setPlanning(false);
    }
  };

  const selectTargetItem = (nextId: string) => {
    setTargetItemId(nextId);
    setPreferredRecipeId('');
    setPreview(null);
    setPlanError(null);
    const reqTier = getRequiredTierForItem(nextId);
    let nextTier = maxTier;
    if (reqTier > maxTier) {
      nextTier = Math.min(reqTier, maxProfileTier);
      setMaxTier(nextTier);
      setTierNotice(
        `Auto-raised Tier filter to ≤ ${nextTier} so standard recipes for ${profile.items[nextId]?.name ?? nextId} are unlocked.`
      );
    } else {
      setTierNotice(null);
    }

    if (planMode === 'maximize_output') {
      const nextRelevant = getRelevantRawResources(profile, nextId, nextTier, allowAlternates);
      const nextRelevantSet = new Set(nextRelevant.map((r) => r.itemId));
      setResourceBudgets((prev) => {
        const filtered = prev.filter((b) => b.itemId !== nextId);
        // Preserve existing dedicated resources if at least one is relevant to the newly picked target
        // (lets players compare multiple products using the same ore budget!).
        if (filtered.some((b) => nextRelevantSet.has(b.itemId))) {
          return filtered;
        }
        const primary = nextRelevant[0];
        return primary
          ? [{ itemId: primary.itemId, ratePerMin: getDefaultBudgetRate(primary.itemId) }]
          : filtered;
      });
    }
  };

  const handleInsert = () => {
    if (planMode === 'power_setup') {
      if (!powerPreview) return;
      const mw = snapRational(powerPreview.summary.actualMW).formatted;
      const label = wrapAsOutpost
        ? outpostName.trim() || `Power Setup (${mw} MW)`
        : undefined;
      insertGraphFragment(powerPreview.graph, label);
      setWizardOpen(false);
      return;
    }
    if (!preview) return;
    const rateForLabel = snapRational(preview.summary.targetRatePerMin).formatted;
    const label = wrapAsOutpost
      ? outpostName.trim() || `${targetItem?.name ?? 'Production'} (${rateForLabel}/m)`
      : undefined;
    insertGraphFragment(preview.graph, label);
    setWizardOpen(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
      <div
        className="w-full max-w-2xl rounded-2xl border shadow-2xl overflow-hidden flex flex-col max-h-[90vh]"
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
                Stateless LP recipe planner + Dagre auto-layout ({profile.name})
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
          {/* Item Search + Selection */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                {planMode === 'power_setup'
                  ? 'Power Generator (filter with search)'
                  : 'Target Item (Bilingual Search)'}
              </label>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--theme-text-muted)]" />
                <input
                  type="text"
                  value={itemSearch}
                  onChange={(e) => setItemSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && craftableItems.length > 0) {
                      e.preventDefault();
                      selectTargetItem(craftableItems[0].id);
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
                className="h-44 overflow-y-auto rounded-md border p-1 space-y-0.5 text-xs"
                style={{
                  backgroundColor: 'var(--theme-bg)',
                  borderColor: 'var(--theme-border)',
                }}
              >
                {planMode === 'power_setup' ? (
                  filteredPowerRecipes.length === 0 ? (
                    <div className="px-2 py-4 text-center text-[11px] text-[var(--theme-text-muted)]">
                      No generators unlocked at this tier.
                    </div>
                  ) : (
                    filteredPowerRecipes.map((r) => {
                      const genMW = getRecipeGeneratedMW(profile, r);
                      const m = profile.machines[r.machineId];
                      const isSelected = r.id === powerRecipeId;
                      return (
                        <button
                          key={r.id}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onClick={() => {
                            setPowerRecipeId(r.id);
                            setPowerPreview(null);
                            setPlanError(null);
                          }}
                          className={`w-full flex items-center justify-between gap-2 rounded px-2 py-1 text-left transition cursor-pointer ${
                            isSelected
                              ? 'text-white font-semibold'
                              : 'hover:bg-[var(--theme-surface-alt)] text-[var(--theme-text)]'
                          }`}
                          style={
                            isSelected ? { backgroundColor: 'var(--theme-primary)' } : undefined
                          }
                        >
                          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
                            {m?.icon && (
                              <img
                                src={m.icon}
                                alt=""
                                className="w-4 h-4 object-contain shrink-0"
                              />
                            )}
                            <span className="truncate">{r.name}</span>
                          </span>
                          <span
                            className={`shrink-0 font-mono text-[10px] px-1 py-0.5 rounded ${
                              isSelected
                                ? 'bg-black/20 text-white'
                                : 'bg-[var(--theme-surface)] text-[var(--theme-text-muted)]'
                            }`}
                          >
                            {snapRational(genMW).formatted} MW
                          </span>
                        </button>
                      );
                    })
                  )
                ) : craftableItems.length === 0 ? (
                  <div className="px-2 py-4 text-center text-[11px] text-[var(--theme-text-muted)]">
                    No matching craftable items.
                  </div>
                ) : (
                  craftableItems.map((it) => {
                    const alias = getDisplayAlias(it.aliases);
                    const itemTier = getRequiredTierForItem(it.id);
                    const isSelected = it.id === targetItemId;
                    return (
                      <button
                        key={it.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => selectTargetItem(it.id)}
                        className={`w-full flex items-center justify-between gap-2 rounded px-2 py-1 text-left transition cursor-pointer ${
                          isSelected
                            ? 'text-white font-semibold'
                            : 'hover:bg-[var(--theme-surface-alt)] text-[var(--theme-text)]'
                        }`}
                        style={
                          isSelected
                            ? { backgroundColor: 'var(--theme-primary)' }
                            : undefined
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
                                  isSelected
                                    ? ' opacity-85'
                                    : ' text-[var(--theme-text-muted)]'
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
                            isSelected
                              ? 'bg-black/20 text-white'
                              : 'bg-[var(--theme-surface)] text-[var(--theme-text-muted)]'
                          }`}
                        >
                          T{itemTier}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div className="space-y-3">
              {/* Planning Mode Toggle */}
              <div className="space-y-1">
                <span className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                  Planning Mode
                </span>
                <div
                  role="tablist"
                  aria-label="Planning Mode"
                  className="grid grid-cols-3 gap-1 rounded-lg border p-0.5"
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
                  <button
                    type="button"
                    role="tab"
                    aria-selected={planMode === 'power_setup'}
                    onClick={() => switchPlanMode('power_setup')}
                    className={`inline-flex items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-semibold transition cursor-pointer ${
                      planMode === 'power_setup'
                        ? 'text-white shadow-xs'
                        : 'text-[var(--theme-text-muted)] hover:text-[var(--theme-text)]'
                    }`}
                    style={
                      planMode === 'power_setup'
                        ? { backgroundColor: 'var(--theme-primary)' }
                        : undefined
                    }
                  >
                    <Zap className="w-3 h-3" />
                    <span>Power</span>
                  </button>
                </div>
              </div>

              {planMode === 'power_setup' ? (
                <div
                  className="rounded-lg border p-2.5 space-y-2"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-[var(--theme-text)]">
                      Target Power (MW)
                    </span>
                    {solverResult && solverResult.power.consumedAvgMW > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setPowerTargetMW(Math.ceil(solverResult.power.consumedAvgMW));
                          setPowerPreview(null);
                        }}
                        className="text-[10px] font-semibold text-[var(--theme-accent)] hover:underline cursor-pointer shrink-0"
                      >
                        Use current demand (
                        {snapRational(solverResult.power.consumedAvgMW).formatted} MW)
                      </button>
                    )}
                  </div>
                  <input
                    type="number"
                    min={1}
                    max={1000000}
                    step={10}
                    aria-label="Target Power MW"
                    value={powerTargetMW}
                    onChange={(e) => {
                      setPowerTargetMW(Math.max(1, Number(e.target.value) || 0));
                      setPowerPreview(null);
                    }}
                    className="w-full rounded-md border px-2.5 py-1.5 text-sm font-mono font-bold"
                    style={{
                      backgroundColor: 'var(--theme-surface)',
                      borderColor: 'var(--theme-border)',
                    }}
                  />
                  {selectedPowerRecipe ? (
                    <p className="text-[10px] leading-snug text-[var(--theme-text-muted)]">
                      Builds {snapRational(getRecipeGeneratedMW(profile, selectedPowerRecipe)).formatted}{' '}
                      MW per generator.{' '}
                      {selectedPowerRecipe.inputs.length === 0
                        ? 'No fuel or water needed.'
                        : 'Fuel and water chains are planned automatically.'}
                    </p>
                  ) : (
                    <p className="text-[10px] leading-snug text-amber-400">
                      No generator recipe is unlocked at Tier ≤ {maxTier}. Raise the tier slider.
                    </p>
                  )}
                </div>
              ) : planMode === 'target_output' ? (
                <label className="block space-y-1">
                  <span className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                    Target Output Rate ({formatItemRateUnit(targetItem)})
                  </span>
                  <input
                    type="number"
                    min={0.5}
                    max={10000}
                    step={5}
                    value={targetRate}
                    onChange={(e) => {
                      setTargetRate(Math.max(0.5, Number(e.target.value) || 10));
                      setPreview(null);
                    }}
                    className="w-full rounded-md border px-2.5 py-1.5 text-sm font-mono font-bold"
                    style={{
                      backgroundColor: 'var(--theme-bg)',
                      borderColor: 'var(--theme-border)',
                    }}
                  />
                </label>
              ) : (
                <div
                  className="rounded-lg border p-2.5 space-y-2"
                  style={{
                    backgroundColor: 'var(--theme-bg)',
                    borderColor: 'var(--theme-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-[var(--theme-text)]">
                      Dedicated Resources
                    </span>
                    <span className="text-[10px] text-[var(--theme-text-muted)]">
                      Max downstream output
                    </span>
                  </div>

                  {resourceBudgets.length === 0 ? (
                    <div className="rounded border border-dashed border-[var(--theme-border)] px-2 py-2 text-[11px] text-[var(--theme-text-muted)] text-center">
                      Pick a resource below to cap supply and maximize{' '}
                      <strong>{targetItem?.name ?? 'output'}</strong>.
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

                  {/* Quick-add chips for relevant raw resources not yet added */}
                  {(() => {
                    const addedSet = new Set(resourceBudgets.map((b) => b.itemId));
                    const unaddedRelevant = relevantRawResources.filter(
                      (r) => !addedSet.has(r.itemId)
                    );
                    if (unaddedRelevant.length === 0) return null;
                    return (
                      <div className="flex flex-wrap gap-1 pt-0.5">
                        {unaddedRelevant.slice(0, 6).map((r) => {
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

                  <p className="text-[10px] leading-snug text-[var(--theme-text-muted)]">
                    Caps these inputs and computes the max{' '}
                    <strong>{targetItem?.name ?? 'target'}</strong> rate downstream. Unlisted raw
                    resources are pulled as needed.
                  </p>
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

              {planMode !== 'power_setup' && targetLockedByTier ? (
                <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-300 flex items-center justify-between gap-2">
                  <span>
                    <strong>{targetItem?.name}</strong> unlocks at{' '}
                    <strong>Tier {requiredTargetTier}</strong> (currently Tier ≤ {maxTier}).
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setMaxTier(Math.min(requiredTargetTier, maxProfileTier));
                      setTierNotice(null);
                      setPlanError(null);
                      setPreview(null);
                    }}
                    className="shrink-0 rounded px-2 py-1 text-[10px] font-bold bg-amber-500 text-slate-950 cursor-pointer hover:opacity-90"
                  >
                    Set Tier {requiredTargetTier}
                  </button>
                </div>
              ) : (
                planMode !== 'power_setup' && candidateRecipes.length > 0 && (() => {
                  const previewRecipe =
                    (preferredRecipeId ? profile.recipes[preferredRecipeId] : null) ??
                    candidateRecipes[0];
                  const previewMachine = previewRecipe
                    ? profile.machines[previewRecipe.machineId]
                    : undefined;
                  const targetOutEntry = previewRecipe?.outputs.find(
                    (o) => o.itemId === targetItemId
                  );
                  const targetOutRate100 =
                    previewRecipe && targetOutEntry
                      ? (targetOutEntry.amount / previewRecipe.durationSec) * 60
                      : 0;
                  const previewMachinesNeeded =
                    targetOutRate100 > 0 ? targetRate / targetOutRate100 : 0;

                  const formatTargetRateOption = (r: (typeof candidateRecipes)[number]) => {
                    const out = r.outputs.find((o) => o.itemId === targetItemId) ?? r.outputs[0];
                    if (!out) return '';
                    const rate = (out.amount / r.durationSec) * 60;
                    const it = profile.items[out.itemId];
                    return ` — ${snapRational(rate).formatted}${formatItemRateUnit(it)} @ 100%`;
                  };

                  return (
                    <div className="space-y-2">
                      <label className="block space-y-1">
                        <span className="text-[11px] font-semibold text-[var(--theme-text-muted)]">
                          Preferred Target Recipe (Optional)
                        </span>
                        <select
                          value={preferredRecipeId}
                          onChange={(e) => {
                            setPreferredRecipeId(e.target.value);
                            setPreview(null);
                            setPlanError(null);
                          }}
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
                              const isTarget = out.itemId === targetItemId;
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
                                At target ({snapRational(targetRate).formatted}
                                {formatItemRateUnit(targetItem)}):{' '}
                                <strong className="font-mono text-[var(--theme-text)]">
                                  {snapRational(previewMachinesNeeded).formatted}×
                                </strong>
                              </span>
                              {Math.abs(targetRate - targetOutRate100) > 1e-3 && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setTargetRate(Math.round(targetOutRate100 * 1000) / 1000);
                                    setPreview(null);
                                  }}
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
                    placeholder={`${targetItem?.name ?? 'Outpost'} (${
                      preview
                        ? snapRational(preview.summary.targetRatePerMin).formatted
                        : planMode === 'maximize_output'
                          ? 'Max'
                          : targetRate
                    }/min)`}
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
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 p-2.5 text-red-400">
              {planError}
            </div>
          )}

          {/* Plan Preview */}
          {preview && planMode !== 'power_setup' && (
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

              {preview.summary.mode === 'maximize_output' && (
                <div
                  data-testid="wizard-max-output-banner"
                  className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2"
                >
                  <span className="text-[11px] font-semibold text-emerald-300">
                    Max Achievable Output
                  </span>
                  <span className="inline-flex items-center gap-1.5 font-mono text-sm font-bold text-emerald-200">
                    {targetItem?.icon && (
                      <img
                        src={targetItem.icon}
                        alt=""
                        className="w-4 h-4 object-contain shrink-0"
                      />
                    )}
                    <span>
                      {snapRational(preview.summary.targetRatePerMin).formatted}
                      {formatItemRateUnit(targetItem)}
                    </span>
                    <span className="text-xs font-sans font-semibold text-emerald-300/90">
                      {targetItem?.name ?? preview.summary.targetItemId}
                    </span>
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                    {preview.summary.mode === 'maximize_output'
                      ? 'Dedicated & Raw Inputs'
                      : 'Raw Inputs'}
                  </div>
                  <div className="space-y-1">
                    {preview.summary.rawInputs.map((r) => {
                      const it = profile.items[r.itemId];
                      const isLimiting = preview.summary.limitingResourceIds.includes(r.itemId);
                      const unit = formatItemRateUnit(it);
                      return (
                        <div key={r.itemId} className="flex items-center justify-between gap-2 text-[11px]">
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
                    {preview.summary.mode === 'maximize_output' &&
                      validBudgetEntries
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
                        <div key={sr.recipeId} className="flex items-center justify-between text-[11px]">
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

          {/* Power Setup Preview */}
          {powerPreview && planMode === 'power_setup' && (
            <div
              className="rounded-xl border p-3.5 space-y-3"
              style={{
                backgroundColor: 'var(--theme-surface-alt)',
                borderColor: 'var(--theme-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <span className="font-bold text-xs uppercase tracking-wider text-[var(--theme-primary)]">
                  Calculated Power Setup
                </span>
                <span className="text-[11px] font-mono text-[var(--theme-text-muted)]">
                  {powerPreview.graph.nodes.length} nodes • {powerPreview.graph.edges.length} belts/pipes
                </span>
              </div>

              <div
                data-testid="wizard-power-banner"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2"
              >
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-300">
                  <Zap className="w-3.5 h-3.5" />
                  {snapRational(powerPreview.summary.generatorCount).formatted}×{' '}
                  {profile.machines[powerPreview.summary.generatorMachineId]?.name ?? 'Generator'}
                  {' '}({snapRational(powerPreview.summary.generatorMWEach).formatted} MW each)
                </span>
                <span className="font-mono text-sm font-bold text-emerald-200">
                  {snapRational(powerPreview.summary.actualMW).formatted} MW
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="space-y-2">
                  <div>
                    <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                      Fuel Inputs
                    </div>
                    {powerPreview.summary.fuelInputs.length === 0 ? (
                      <div className="text-[11px] text-[var(--theme-text-muted)]">
                        None (fuel-free generator)
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {powerPreview.summary.fuelInputs.map((f) => {
                          const it = profile.items[f.itemId];
                          return (
                            <div key={f.itemId} className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="truncate">{it?.name ?? f.itemId}</span>
                              <span className="font-mono font-semibold shrink-0">
                                {snapRational(f.ratePerMin).formatted}
                                {formatItemRateUnit(it)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  <div>
                    <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                      Raw Inputs
                    </div>
                    {powerPreview.summary.rawInputs.length === 0 ? (
                      <div className="text-[11px] text-[var(--theme-text-muted)]">None</div>
                    ) : (
                      <div className="space-y-1">
                        {powerPreview.summary.rawInputs.map((r) => {
                          const it = profile.items[r.itemId];
                          return (
                            <div key={r.itemId} className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="truncate">{it?.name ?? r.itemId}</span>
                              <span className="font-mono font-semibold shrink-0">
                                {snapRational(r.ratePerMin).formatted}
                                {formatItemRateUnit(it)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  {powerPreview.summary.byproducts.length > 0 && (
                    <div>
                      <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                        Byproducts (to Overflow Sinks)
                      </div>
                      <div className="space-y-1">
                        {powerPreview.summary.byproducts.map((b) => {
                          const it = profile.items[b.itemId];
                          return (
                            <div key={b.itemId} className="flex items-center justify-between gap-2 text-[11px]">
                              <span className="truncate">{it?.name ?? b.itemId}</span>
                              <span className="font-mono font-semibold shrink-0">
                                {snapRational(b.ratePerMin).formatted}
                                {formatItemRateUnit(it)}
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-[10px] font-bold uppercase text-[var(--theme-text-muted)] mb-1">
                    Machines ({powerPreview.summary.selectedRecipes.length + 1} stages)
                  </div>
                  <div className="space-y-1 max-h-36 overflow-y-auto">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="truncate">
                        {powerPreview.summary.generatorName} (
                        {profile.machines[powerPreview.summary.generatorMachineId]?.name ?? 'Generator'})
                      </span>
                      <span className="font-mono font-bold text-emerald-400">
                        {snapRational(powerPreview.summary.generatorCount).formatted}×
                      </span>
                    </div>
                    {powerPreview.summary.selectedRecipes.map((sr) => {
                      const rec = profile.recipes[sr.recipeId];
                      const mach = rec ? profile.machines[rec.machineId] : undefined;
                      return (
                        <div key={sr.recipeId} className="flex items-center justify-between text-[11px]">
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
                  <div className="mt-2 pt-2 border-t border-[var(--theme-border)] space-y-0.5 text-[10px] text-[var(--theme-text-muted)]">
                    <div className="flex justify-between">
                      <span>Fuel chain power use (est.)</span>
                      <span className="font-mono">
                        {powerPreview.summary.estimatedFuelChainMW.toFixed(1)} MW
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>Estimated net output</span>
                      <span className="font-mono font-semibold text-emerald-400">
                        +{powerPreview.summary.estimatedNetMW.toFixed(1)} MW
                      </span>
                    </div>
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
              (planMode === 'power_setup'
                ? !powerRecipeId || powerTargetMW <= 0
                : !targetItemId ||
                  targetLockedByTier ||
                  (planMode === 'maximize_output' && validBudgetEntries.length === 0))
            }
            onClick={handleComputePlan}
            className="inline-flex items-center gap-1.5 rounded-lg border px-3.5 py-1.5 text-xs font-bold hover:border-[var(--theme-primary)] disabled:opacity-50 cursor-pointer"
            style={{
              backgroundColor: 'var(--theme-surface)',
              borderColor: 'var(--theme-border)',
            }}
          >
            {planning ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
            <span>{planMode === 'power_setup' ? 'Calculate Power Setup' : 'Calculate Chain'}</span>
          </button>

          <button
            type="button"
            disabled={planMode === 'power_setup' ? !powerPreview : !preview}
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
