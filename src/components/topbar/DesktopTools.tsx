import type React from 'react';
import { AlertOctagon, Download, LayoutGrid, Moon, Smartphone, Sun, Trash2, Upload } from 'lucide-react';
import { useFactoryStore } from '../../store/factoryStore';
import { SettingsPopover } from './SettingsPopover';

export interface DesktopToolsProps {
  onSave: () => void;
  onLoadClick: () => void;
  canInstall: boolean;
  promptInstall: () => Promise<void>;
  settingsRef: React.RefObject<HTMLDivElement>;
  settingsOpen: boolean;
  setSettingsOpen: React.Dispatch<React.SetStateAction<boolean>>;
  hasCustomRules: boolean;
  rulesBadge: string | null;
  showElevatorPhases: boolean;
  onToggleElevatorPhases: () => void;
}

/** Desktop-only Inline Tools (lg+). */
export function DesktopTools({
  onSave,
  onLoadClick,
  canInstall,
  promptInstall,
  settingsRef,
  settingsOpen,
  setSettingsOpen,
  hasCustomRules,
  rulesBadge,
  showElevatorPhases,
  onToggleElevatorPhases,
}: DesktopToolsProps) {
  const loadDeadlockDemo = useFactoryStore((s) => s.loadDeadlockDemo);
  const tidyLayoutActiveScope = useFactoryStore((s) => s.tidyLayoutActiveScope);
  const colorMode = useFactoryStore((s) => s.colorMode);
  const toggleColorMode = useFactoryStore((s) => s.toggleColorMode);
  const clearCanvas = useFactoryStore((s) => s.clearCanvas);

  return (
    <div className="hidden lg:flex items-center gap-1">
      <button
        type="button"
        onClick={loadDeadlockDemo}
        className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-semibold whitespace-nowrap hover:bg-red-500/15 text-red-400 border-red-500/40 cursor-pointer"
        title="Load a cyclic loopback deadlock sample for the active profile"
      >
        <AlertOctagon className="w-3.5 h-3.5" />
        <span className="hidden min-[1960px]:inline">Deadlock Demo</span>
      </button>

      <button
        type="button"
        onClick={() => tidyLayoutActiveScope()}
        className="p-1.5 rounded-md border border-transparent hover:border-[var(--theme-border)] cursor-pointer"
        title="Tidy Layout (nudges your buildings into aligned rows/columns & resolves overlaps while preserving your arrangement; tidies selection if 2+ selected)"
      >
        <LayoutGrid className="w-4 h-4" />
      </button>

      <div className="h-5 w-px bg-[var(--theme-border)] mx-0.5" />

      <button
        type="button"
        onClick={onSave}
        className="p-1.5 rounded-md border border-transparent hover:border-[var(--theme-border)] cursor-pointer"
        title="Save Factory JSON"
      >
        <Download className="w-4 h-4" />
      </button>
      <button
        type="button"
        onClick={onLoadClick}
        className="p-1.5 rounded-md border border-transparent hover:border-[var(--theme-border)] cursor-pointer"
        title="Load Factory (.json or Satisfactory Modeler .sfmd)"
      >
        <Upload className="w-4 h-4" />
      </button>

      {/* Desktop Settings Popover (1.2 Game Rules + Canvas Settings) */}
      <SettingsPopover
        containerRef={settingsRef}
        open={settingsOpen}
        setOpen={setSettingsOpen}
        hasCustomRules={hasCustomRules}
        rulesBadge={rulesBadge}
        showElevatorPhases={showElevatorPhases}
        onToggleElevatorPhases={onToggleElevatorPhases}
      />

      <button
        type="button"
        onClick={toggleColorMode}
        className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-semibold hover:border-[var(--theme-primary)] cursor-pointer"
        style={{
          backgroundColor: 'var(--theme-surface-alt)',
          borderColor: 'var(--theme-border)',
        }}
        title={colorMode === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
        aria-label={colorMode === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
      >
        {colorMode === 'dark' ? (
          <Sun className="w-3.5 h-3.5 text-amber-400" />
        ) : (
          <Moon className="w-3.5 h-3.5 text-indigo-500" />
        )}
      </button>

      <button
        type="button"
        onClick={clearCanvas}
        className="p-1.5 rounded-md border border-transparent hover:border-red-500/40 hover:text-red-400 cursor-pointer"
        title="Clear Canvas"
      >
        <Trash2 className="w-4 h-4" />
      </button>

      {canInstall && (
        <button
          type="button"
          onClick={() => void promptInstall()}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-1.5 text-xs font-semibold whitespace-nowrap hover:border-[var(--theme-primary)] cursor-pointer"
          style={{
            backgroundColor: 'var(--theme-surface-alt)',
            borderColor: 'var(--theme-border)',
            color: 'var(--theme-primary)',
          }}
          title="Install Satisfactory Forge as an offline app"
        >
          <Smartphone className="w-3.5 h-3.5" />
          <span className="hidden min-[1960px]:inline">Install App</span>
        </button>
      )}
    </div>
  );
}
