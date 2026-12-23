import { useEffect, useState } from 'react';
import type React from 'react';
import { Settings } from 'lucide-react';
import { useFactoryStore, type SettingsTabId } from '../../store/factoryStore';
import { CanvasSettingsTab } from './CanvasSettingsTab';
import { GameRulesTab } from './GameRulesTab';
import { LayoutSettingsTab } from './LayoutSettingsTab';
import { PlannerConstraintsTab } from './PlannerConstraintsTab';

export interface SettingsPopoverProps {
  containerRef: React.RefObject<HTMLDivElement>;
  open: boolean;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  hasCustomRules: boolean;
  rulesBadge: string | null;
  showElevatorPhases: boolean;
  onToggleElevatorPhases: () => void;
}

/** Desktop Settings Popover (Game Rules + Planner + Canvas + Layout). */
export function SettingsPopover({
  containerRef,
  open,
  setOpen,
  hasCustomRules,
  rulesBadge,
  showElevatorPhases,
  onToggleElevatorPhases,
}: SettingsPopoverProps) {
  const profile = useFactoryStore((s) => s.profile);
  const selectedBeltTierId = useFactoryStore((s) => s.selectedBeltTierId);
  const selectedPipeTierId = useFactoryStore((s) => s.selectedPipeTierId);
  const setSelectedBeltTierId = useFactoryStore((s) => s.setSelectedBeltTierId);
  const setSelectedPipeTierId = useFactoryStore((s) => s.setSelectedPipeTierId);
  const settingsRequest = useFactoryStore((s) => s.settingsRequest);

  const [settingsTab, setSettingsTab] = useState<SettingsTabId>('rules');

  useEffect(() => {
    if (!settingsRequest) return;
    setSettingsTab(settingsRequest.tab);
  }, [settingsRequest]);

  const tabButton = (id: SettingsTabId, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={settingsTab === id}
      onClick={() => setSettingsTab(id)}
      className={`flex-1 rounded-md py-1 px-1 text-[11px] font-bold transition cursor-pointer whitespace-nowrap ${
        settingsTab === id
          ? 'text-white shadow-sm'
          : 'text-[var(--theme-text-muted)] hover:opacity-80'
      }`}
      style={settingsTab === id ? { backgroundColor: 'var(--theme-primary)' } : undefined}
    >
      {label}
    </button>
  );

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="relative inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-semibold hover:border-[var(--theme-primary)] cursor-pointer"
        style={{
          backgroundColor: open
            ? 'var(--theme-surface-alt)'
            : hasCustomRules
              ? 'rgba(245, 158, 11, 0.14)'
              : 'transparent',
          borderColor: open
            ? 'var(--theme-primary)'
            : hasCustomRules
              ? 'rgba(245, 158, 11, 0.55)'
              : 'var(--theme-border)',
          color: open ? 'var(--theme-primary)' : hasCustomRules ? '#f59e0b' : 'var(--theme-text)',
        }}
        title={
          rulesBadge
            ? `Active Rules & Constraints: ${rulesBadge} (click to edit)`
            : 'Settings (Game Rules, Planner, Canvas & Layout)'
        }
        aria-label="Settings"
      >
        <Settings className="w-3.5 h-3.5" />
        <span className="hidden min-[1680px]:inline">{rulesBadge ? rulesBadge : 'Settings'}</span>
        {hasCustomRules && (
          <span className="min-[1680px]:hidden w-2 h-2 rounded-full bg-amber-400 shrink-0" />
        )}
      </button>

      {open && (
        <div
          data-testid="settings-popover"
          className="absolute right-0 top-full mt-2 z-50 w-[22rem] max-w-[92vw] max-h-[82dvh] overflow-y-auto rounded-xl border shadow-2xl p-3 space-y-3 text-xs"
          style={{
            backgroundColor: 'var(--theme-surface)',
            borderColor: 'var(--theme-border)',
            color: 'var(--theme-text)',
          }}
        >
          <div
            role="tablist"
            aria-label="Settings Sections"
            className="flex items-center rounded-lg p-0.5 border gap-0.5"
            style={{
              backgroundColor: 'var(--theme-bg)',
              borderColor: 'var(--theme-border)',
            }}
          >
            {tabButton('rules', 'Rules')}
            {tabButton('planner', 'Planner')}
            {tabButton('canvas', 'Canvas')}
            {tabButton('layout', 'Layout')}
          </div>

          {settingsTab === 'rules' ? (
            <GameRulesTab
              showElevatorPhases={showElevatorPhases}
              onToggleElevatorPhases={onToggleElevatorPhases}
            />
          ) : settingsTab === 'planner' ? (
            <PlannerConstraintsTab />
          ) : settingsTab === 'layout' ? (
            <LayoutSettingsTab />
          ) : (
            <>
              {profile && (
                <div className="min-[1480px]:hidden space-y-2 pb-2 border-b border-[var(--theme-border)]">
                  <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--theme-text-muted)]">
                    Max Belt &amp; Pipe Tiers
                  </div>
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-[var(--theme-text-muted)]">Belt:</span>
                    <select
                      value={selectedBeltTierId}
                      onChange={(e) => setSelectedBeltTierId(e.target.value)}
                      className="flex-1 rounded-md border px-2 py-1 text-xs font-medium outline-none"
                      style={{
                        backgroundColor: 'var(--theme-surface-alt)',
                        borderColor: 'var(--theme-border)',
                        color: 'var(--theme-text)',
                      }}
                    >
                      {profile.logistics.belts.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.name} ({b.ratePerMin}/m)
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex items-center justify-between gap-2">
                    <span className="text-[var(--theme-text-muted)]">Pipe:</span>
                    <select
                      value={selectedPipeTierId}
                      onChange={(e) => setSelectedPipeTierId(e.target.value)}
                      className="flex-1 rounded-md border px-2 py-1 text-xs font-medium outline-none"
                      style={{
                        backgroundColor: 'var(--theme-surface-alt)',
                        borderColor: 'var(--theme-border)',
                        color: 'var(--theme-text)',
                      }}
                    >
                      {profile.logistics.pipes.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.ratePerMin} m³/m)
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              <CanvasSettingsTab onCloseSettings={() => setOpen(false)} />
            </>
          )}
        </div>
      )}
    </div>
  );
}
