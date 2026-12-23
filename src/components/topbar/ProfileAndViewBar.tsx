import { ChevronDown, Grid3x3, PanelLeft, RefreshCw, Workflow } from 'lucide-react';
import { isInGameMod } from '../../bridge/inGameBridge';
import type { ModProfileId } from '../../types/profile';
import { useFactoryStore } from '../../store/factoryStore';
import { AdditionalModsMenu } from './AdditionalModsMenu';

const PROFILE_OPTIONS: Array<{ id: ModProfileId; label: string; dotColor: string }> = [
  { id: 'vanilla', label: 'Vanilla 1.2', dotColor: '#f97316' },
  { id: 'sf_plus', label: 'Satisfactory Plus', dotColor: '#14b8a6' },
  { id: 'pep', label: 'PEP', dotColor: '#0ea5e9' },
  { id: 'fantisfactory', label: 'FantisFactory', dotColor: '#b45309' },
];

export function ProfileAndViewBar() {
  const profileId = useFactoryStore((s) => s.profileId);
  const profile = useFactoryStore((s) => s.profile);
  const profileLoading = useFactoryStore((s) => s.profileLoading);
  const inGame = isInGameMod();
  const solverResult = useFactoryStore((s) => s.solverResult);
  const solving = useFactoryStore((s) => s.solving);
  const leftPaneOpen = useFactoryStore((s) => s.leftPaneOpen);
  const toggleLeftPane = useFactoryStore((s) => s.toggleLeftPane);
  const loadProfile = useFactoryStore((s) => s.loadProfile);
  const activeView = useFactoryStore((s) => s.activeView);
  const setActiveView = useFactoryStore((s) => s.setActiveView);

  return (
    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 shrink-0">
      <button
        type="button"
        onClick={toggleLeftPane}
        className="p-2 lg:p-1.5 rounded-md border transition cursor-pointer shrink-0"
        style={{
          backgroundColor: leftPaneOpen ? 'var(--theme-surface-alt)' : 'transparent',
          borderColor: leftPaneOpen ? 'var(--theme-border)' : 'transparent',
          color: leftPaneOpen ? 'var(--theme-primary)' : 'var(--theme-text-muted)',
        }}
        title={leftPaneOpen ? 'Collapse Left Catalog Pane ([)' : 'Expand Left Catalog Pane ([)'}
        aria-label="Toggle Left Catalog Pane"
      >
        <PanelLeft className="w-4 h-4" />
      </button>

      <div className="flex items-center gap-2 shrink-0">
        <div
          className="w-7 h-7 rounded-lg flex items-center justify-center font-black text-white text-sm shadow"
          style={{ backgroundColor: 'var(--theme-primary)' }}
        >
          SF
        </div>
        <div className="leading-tight hidden min-[1800px]:block">
          <div className="text-sm font-bold font-display tracking-tight">Satisfactory Forge</div>
          <div className="text-[10px] text-[var(--theme-text-muted)]">
            {solving
              ? 'Solving…'
              : solverResult
                ? `HiGHS ${solverResult.solveTimeMs.toFixed(1)} ms`
                : 'Ready'}
          </div>
        </div>
      </div>

      {/* In-Game Live Save badge vs Standalone Profile Selector */}
      {inGame ? (
        <div
          className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-semibold shrink-0"
          style={{
            backgroundColor: 'var(--theme-bg)',
            borderColor: 'var(--theme-border)',
            color: 'var(--theme-text)',
          }}
          title="Reading live recipes, machines, icons, and unlocked milestones directly from your running Satisfactory session"
        >
          <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
          <span className="truncate max-w-[160px]">{profile?.name ?? 'Live Save'}</span>
          <button
            type="button"
            disabled={profileLoading}
            onClick={() => void loadProfile('live', false)}
            className="p-0.5 rounded hover:bg-[var(--theme-surface-alt)] text-[var(--theme-text-muted)] hover:text-[var(--theme-text)] cursor-pointer disabled:opacity-50"
            title="Refresh live recipes & unlocked tiers from game"
            aria-label="Refresh Live Save Profile"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${profileLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      ) : (
        /* Unified Overhaul Mod Profile Dropdown (all screen sizes) */
        <div
          className="relative inline-flex items-center rounded-lg border shrink-0"
          style={{
            backgroundColor: 'var(--theme-bg)',
            borderColor: 'var(--theme-border)',
            color: 'var(--theme-text)',
          }}
          title="Overhaul Mod Profile: switch base game or overhaul mod"
        >
          <span
            className="pointer-events-none absolute left-2.5 w-2 h-2 rounded-full shrink-0"
            style={{
              backgroundColor:
                PROFILE_OPTIONS.find((opt) => opt.id === profileId)?.dotColor ??
                'var(--theme-primary)',
            }}
          />
          <select
            aria-label="Mod Profile"
            disabled={profileLoading}
            value={profileId}
            onChange={(e) => loadProfile(e.target.value as ModProfileId, true)}
            className="appearance-none bg-transparent pl-6 pr-6 py-1.5 text-xs font-semibold outline-none max-w-[140px] sm:max-w-[164px] cursor-pointer disabled:opacity-50"
            style={{ color: 'var(--theme-text)' }}
          >
            {PROFILE_OPTIONS.map((opt) => (
              <option
                key={opt.id}
                value={opt.id}
                style={{
                  backgroundColor: 'var(--theme-surface)',
                  color: 'var(--theme-text)',
                }}
              >
                {opt.label}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 w-3.5 h-3.5 text-[var(--theme-text-muted)]" />
        </div>
      )}

      {/* Toggleable Additional Mod layers (Farming, Power, ...) for the active base profile */}
      <AdditionalModsMenu />

      {/* View Switcher: ALWAYS visible on mobile, tablet, and desktop! */}
      <div
        className="flex items-center rounded-lg p-0.5 border shrink-0"
        style={{
          backgroundColor: 'var(--theme-bg)',
          borderColor: 'var(--theme-border)',
        }}
        role="tablist"
        aria-label="Workspace View"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeView === 'flow'}
          onClick={() => setActiveView('flow')}
          className={`inline-flex items-center gap-1 rounded-md px-2 sm:px-2.5 py-1.5 sm:py-1 text-xs font-bold transition-all cursor-pointer ${
            activeView === 'flow'
              ? 'text-white shadow-sm'
              : 'text-[var(--theme-text-muted)] hover:opacity-80'
          }`}
          style={activeView === 'flow' ? { backgroundColor: 'var(--theme-primary)' } : undefined}
          title="Flow Graph View (Recipe & Rate Simulator)"
        >
          <Workflow className="w-3.5 h-3.5" />
          <span>Flow</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeView === 'layout'}
          onClick={() => setActiveView('layout')}
          className={`inline-flex items-center gap-1 rounded-md px-2 sm:px-2.5 py-1.5 sm:py-1 text-xs font-bold transition-all cursor-pointer ${
            activeView === 'layout'
              ? 'text-white shadow-sm'
              : 'text-[var(--theme-text-muted)] hover:opacity-80'
          }`}
          style={activeView === 'layout' ? { backgroundColor: 'var(--theme-primary)' } : undefined}
          title="Schematic Layout View (abstract stage-column floorplan on 8m foundations with manifolds, balancers & BOM)"
        >
          <Grid3x3 className="w-3.5 h-3.5" />
          <span className="min-[1800px]:hidden">Schematic</span>
          <span className="hidden min-[1800px]:inline">Schematic Layout</span>
        </button>
      </div>
    </div>
  );
}
