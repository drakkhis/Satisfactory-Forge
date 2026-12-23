import { useEffect, useRef, useState } from 'react';
import { Loader2, PanelRight, Redo2, Sparkles, Undo2, Wand2 } from 'lucide-react';
import { useFactoryStore } from '../store/factoryStore';
import { getScopeAtPath } from '../store/graphOps';
import { formatActiveGameRulesBadge, isDefaultGameRules } from '../utils/gameRules';
import { usePwaInstall } from '../utils/pwa';
import {
  formatPlannerConstraintsBadge,
  isDefaultPlannerConstraints,
} from '../types/plannerConstraints';
import { DesktopTools } from './topbar/DesktopTools';
import { LogisticsTierSelectors } from './topbar/LogisticsTierSelectors';
import { MobileMenu } from './topbar/MobileMenu';
import { ProfileAndViewBar } from './topbar/ProfileAndViewBar';
import { useFactoryFileActions } from './topbar/useFactoryFileActions';

export function TopBar() {
  const pastLen = useFactoryStore((s) => s.past.length);
  const futureLen = useFactoryStore((s) => s.future.length);
  const selectedNodeIdsCount = useFactoryStore((s) => s.selectedNodeIds.length);
  const undo = useFactoryStore((s) => s.undo);
  const redo = useFactoryStore((s) => s.redo);
  const setWizardOpen = useFactoryStore((s) => s.setWizardOpen);
  const autoCompleteActiveScope = useFactoryStore((s) => s.autoCompleteActiveScope);
  const profile = useFactoryStore((s) => s.profile);
  const graph = useFactoryStore((s) => s.graph);
  const activeSubGraphPath = useFactoryStore((s) => s.activeSubGraphPath);
  const rightPaneOpen = useFactoryStore((s) => s.rightPaneOpen);
  const toggleRightPane = useFactoryStore((s) => s.toggleRightPane);
  const gameRules = useFactoryStore((s) => s.gameRules);
  const plannerConstraints = useFactoryStore((s) => s.plannerConstraints);
  const settingsRequest = useFactoryStore((s) => s.settingsRequest);

  const { fileInputRef, handleSave, handleLoadFile, openFilePicker } = useFactoryFileActions();
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const mobileMenuRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [showElevatorPhases, setShowElevatorPhases] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [autoCompleting, setAutoCompleting] = useState(false);
  const [autoCompleteToast, setAutoCompleteToast] = useState<{
    text: string;
    tone: 'ok' | 'info' | 'error';
  } | null>(null);
  const { canInstall, promptInstall } = usePwaInstall();

  const activeScope = getScopeAtPath(graph, activeSubGraphPath);
  const canAutoComplete =
    Boolean(profile) &&
    activeScope.nodes.some(
      (n) => n.kind === 'machine' || (n.kind === 'sink' && !n.isOverflowSink && Boolean(n.itemId))
    );

  const showToast = (text: string, tone: 'ok' | 'info' | 'error') => {
    setAutoCompleteToast({ text, tone });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setAutoCompleteToast(null);
      toastTimerRef.current = null;
    }, 4500);
  };

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleAutoComplete = async () => {
    if (autoCompleting) return;
    setAutoCompleting(true);
    try {
      const res = await autoCompleteActiveScope();
      showToast(res.message, res.changed ? 'ok' : 'info');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Unable to auto-complete this factory.',
        'error'
      );
    } finally {
      setAutoCompleting(false);
    }
  };

  useEffect(() => {
    if (!settingsRequest) return;
    const isDesktop = typeof window !== 'undefined' && window.innerWidth >= 1024;
    if (isDesktop) {
      setSettingsOpen(true);
      setMobileMenuOpen(false);
    } else {
      setMobileMenuOpen(true);
      setSettingsOpen(false);
    }
  }, [settingsRequest]);

  const gameRulesBadge = formatActiveGameRulesBadge(gameRules);
  const constraintsBadge = formatPlannerConstraintsBadge(plannerConstraints);
  const rulesBadge =
    [gameRulesBadge, constraintsBadge].filter((b): b is string => Boolean(b)).join(' · ') || null;
  const hasCustomConstraints = !isDefaultPlannerConstraints(plannerConstraints);
  const hasCustomRules = !isDefaultGameRules(gameRules) || hasCustomConstraints;

  useEffect(() => {
    if (!settingsOpen && !mobileMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (settingsOpen && settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
      if (
        mobileMenuOpen &&
        mobileMenuRef.current &&
        !mobileMenuRef.current.contains(e.target as Node)
      ) {
        setMobileMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSettingsOpen(false);
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [settingsOpen, mobileMenuOpen]);

  const toggleElevatorPhases = () => setShowElevatorPhases((v) => !v);

  return (
    <header
      className="min-h-13 shrink-0 flex flex-wrap lg:flex-nowrap items-center justify-between gap-x-2 gap-y-1.5 px-2 sm:px-3 lg:px-4 py-1.5 border-b select-none relative z-40"
      style={{
        backgroundColor: 'var(--theme-surface)',
        borderColor: 'var(--theme-border)',
        color: 'var(--theme-text)',
      }}
    >
      {/* Left: Catalog Toggle, Brand, Profile Switcher, and ALWAYS-VISIBLE Flow | Layout Switcher */}
      <ProfileAndViewBar />

      {/* Center: Logistics Tier Selectors (visible on xl+; also in Settings popover on lg, Layout toolbar, and tablet More menu) */}
      <LogisticsTierSelectors />

      {/* Right: Primary Actions + Desktop Tools / Tablet-Mobile Overflow Menu + Right Inspector Toggle */}
      <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
        <button
          type="button"
          disabled={!canAutoComplete || autoCompleting}
          onClick={() => void handleAutoComplete()}
          className="inline-flex items-center gap-1.5 rounded-md border px-2 sm:px-2.5 py-1.5 text-xs font-bold whitespace-nowrap transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed hover:brightness-110"
          style={{
            backgroundColor: 'var(--theme-surface-alt)',
            borderColor: canAutoComplete ? 'var(--theme-primary)' : 'var(--theme-border)',
            color: canAutoComplete ? 'var(--theme-primary)' : 'var(--theme-text-muted)',
          }}
          title={
            canAutoComplete
              ? 'Auto Complete: automatically build and wire missing upstream chains for the factory you started'
              : 'Place at least one machine or target sink on the canvas to Auto Complete'
          }
          aria-label="Auto Complete"
        >
          {autoCompleting ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          ) : (
            <Wand2 className="w-3.5 h-3.5" />
          )}
          <span className="hidden xl:inline">Auto Complete</span>
        </button>

        <button
          type="button"
          onClick={() => setWizardOpen(true)}
          className="inline-flex items-center gap-1.5 rounded-md px-2.5 sm:px-3 py-1.5 text-xs font-bold whitespace-nowrap text-white shadow hover:brightness-110 transition cursor-pointer"
          style={{ backgroundColor: 'var(--theme-primary)' }}
          title="Auto-Expand Production Chain Wizard"
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span className="hidden md:inline">Auto-Expand</span>
        </button>

        {/* Undo / Redo on sm+ */}
        <button
          type="button"
          disabled={pastLen === 0}
          onClick={undo}
          className="hidden sm:inline-flex p-2 lg:p-1.5 rounded-md border border-transparent hover:border-[var(--theme-border)] disabled:opacity-35 cursor-pointer"
          title="Undo"
          aria-label="Undo"
        >
          <Undo2 className="w-4 h-4" />
        </button>
        <button
          type="button"
          disabled={futureLen === 0}
          onClick={redo}
          className="hidden sm:inline-flex p-2 lg:p-1.5 rounded-md border border-transparent hover:border-[var(--theme-border)] disabled:opacity-35 cursor-pointer"
          title="Redo"
          aria-label="Redo"
        >
          <Redo2 className="w-4 h-4" />
        </button>

        {/* Desktop-only Inline Tools (lg+) */}
        <DesktopTools
          onSave={handleSave}
          onLoadClick={openFilePicker}
          canInstall={canInstall}
          promptInstall={promptInstall}
          settingsRef={settingsRef}
          settingsOpen={settingsOpen}
          setSettingsOpen={setSettingsOpen}
          hasCustomRules={hasCustomRules}
          rulesBadge={rulesBadge}
          showElevatorPhases={showElevatorPhases}
          onToggleElevatorPhases={toggleElevatorPhases}
        />

        {/* Tablet & Mobile Overflow Tools Menu (< lg) */}
        <MobileMenu
          containerRef={mobileMenuRef}
          open={mobileMenuOpen}
          setOpen={setMobileMenuOpen}
          onCloseSettings={() => setSettingsOpen(false)}
          onSave={handleSave}
          onLoadClick={openFilePicker}
          canInstall={canInstall}
          promptInstall={promptInstall}
          hasCustomRules={hasCustomRules}
          rulesBadge={rulesBadge}
          showElevatorPhases={showElevatorPhases}
          onToggleElevatorPhases={toggleElevatorPhases}
        />

        <input
          ref={fileInputRef}
          type="file"
          accept=".json,.sfmd,application/json,text/plain"
          onChange={handleLoadFile}
          className="hidden"
        />

        <button
          type="button"
          onClick={toggleRightPane}
          className="relative p-2 lg:p-1.5 rounded-md border transition cursor-pointer shrink-0"
          style={{
            backgroundColor: rightPaneOpen ? 'var(--theme-surface-alt)' : 'transparent',
            borderColor: rightPaneOpen ? 'var(--theme-border)' : 'transparent',
            color: rightPaneOpen ? 'var(--theme-primary)' : 'var(--theme-text-muted)',
          }}
          title={rightPaneOpen ? 'Collapse Right Inspector Pane (])' : 'Expand Right Inspector Pane (])'}
          aria-label="Toggle Right Inspector Pane"
        >
          <PanelRight className="w-4 h-4" />
          {!rightPaneOpen && selectedNodeIdsCount > 0 && (
            <span
              className="absolute top-1 right-1 w-2 h-2 rounded-full"
              style={{ backgroundColor: 'var(--theme-primary)' }}
            />
          )}
        </button>
      </div>
      {autoCompleteToast && (
        <div
          role="status"
          data-testid="autocomplete-toast"
          className="fixed top-15 right-4 z-50 max-w-sm rounded-lg border px-3 py-2 text-xs font-semibold shadow-2xl flex items-center gap-2"
          style={{
            backgroundColor: 'var(--theme-surface)',
            borderColor:
              autoCompleteToast.tone === 'error'
                ? '#ef4444'
                : autoCompleteToast.tone === 'ok'
                  ? 'var(--theme-primary)'
                  : 'var(--theme-border)',
            color: autoCompleteToast.tone === 'error' ? '#f87171' : 'var(--theme-text)',
          }}
        >
          <Wand2
            className="w-3.5 h-3.5 shrink-0"
            style={{
              color:
                autoCompleteToast.tone === 'error'
                  ? '#f87171'
                  : autoCompleteToast.tone === 'ok'
                    ? 'var(--theme-primary)'
                    : 'var(--theme-text-muted)',
            }}
          />
          <span>{autoCompleteToast.text}</span>
        </div>
      )}
    </header>
  );
}
