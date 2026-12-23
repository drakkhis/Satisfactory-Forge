import { useEffect, useRef, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { useFactoryStore } from '../../store/factoryStore';

/**
 * "Additional Mods" toggle menu: switches additive mod layers (e.g. Ficsit Farming) on/off
 * on top of the active base profile. Layers marked incompatible with the base profile are disabled.
 */
export function AdditionalModsMenu() {
  const profileId = useFactoryStore((s) => s.profileId);
  const rawBaseProfile = useFactoryStore((s) => s.rawBaseProfile);
  const baseProfile = useFactoryStore((s) => s.baseProfile);
  const baseName = rawBaseProfile?.name ?? baseProfile?.name;
  const catalog = useFactoryStore((s) => s.modLayerCatalog);
  const enabledIds = useFactoryStore((s) => s.enabledModLayerIds);
  const modLayerError = useFactoryStore((s) => s.modLayerError);
  const profileLoading = useFactoryStore((s) => s.profileLoading);
  const setEnabledModLayerIds = useFactoryStore((s) => s.setEnabledModLayerIds);
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (catalog.length === 0 || profileId === 'live') return null;

  const toggle = (id: string) => {
    const next = enabledIds.includes(id)
      ? enabledIds.filter((v) => v !== id)
      : [...enabledIds, id];
    void setEnabledModLayerIds(next);
  };

  return (
    <div className="relative shrink-0" ref={containerRef}>
      <button
        type="button"
        disabled={profileLoading}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-xs font-semibold cursor-pointer disabled:opacity-50"
        style={{
          backgroundColor: open ? 'var(--theme-surface-alt)' : 'var(--theme-bg)',
          borderColor: enabledIds.length > 0 ? 'var(--theme-primary)' : 'var(--theme-border)',
          color: enabledIds.length > 0 ? 'var(--theme-primary)' : 'var(--theme-text)',
        }}
        title="Additional Mods: toggle extra mods on or off for this profile"
        aria-label="Additional Mods"
        aria-expanded={open}
      >
        <Puzzle className="w-3.5 h-3.5" />
        <span className="hidden min-[1800px]:inline">Additional Mods</span>
        <span className="min-[1800px]:hidden">Mods</span>
        {enabledIds.length > 0 && (
          <span
            className="rounded-full px-1.5 text-[10px] font-bold text-white"
            style={{ backgroundColor: 'var(--theme-primary)' }}
          >
            {enabledIds.length}
          </span>
        )}
      </button>

      {open && (
        <div
          className="absolute left-0 sm:left-auto sm:right-0 top-full mt-2 w-72 max-w-[86vw] rounded-lg border p-2 shadow-2xl z-50"
          style={{
            backgroundColor: 'var(--theme-surface)',
            borderColor: 'var(--theme-border)',
            color: 'var(--theme-text)',
          }}
        >
          <div className="px-1 pb-1.5">
            <div className="text-xs font-bold">Additional Mods</div>
            <div className="text-[10px] text-[var(--theme-text-muted)]">
              Extra mods added on top of {baseName ?? 'this profile'}.
            </div>
          </div>
          <ul className="space-y-1 max-h-[60vh] overflow-y-auto pr-0.5">
            {catalog.map((layer) => {
              const compatible = layer.compatibleBaseProfiles.includes(profileId);
              const checked = compatible && enabledIds.includes(layer.id);
              return (
                <li key={layer.id}>
                  <label
                    className={`flex items-start gap-2 rounded-md px-1.5 py-1.5 text-xs ${
                      compatible ? 'cursor-pointer hover:bg-[var(--theme-surface-alt)]' : 'opacity-50'
                    }`}
                    title={
                      compatible
                        ? layer.description
                        : `${layer.name} is not compatible with ${baseName ?? profileId}.`
                    }
                  >
                    <input
                      type="checkbox"
                      className="mt-0.5"
                      checked={checked}
                      disabled={!compatible || profileLoading}
                      onChange={() => toggle(layer.id)}
                    />
                    <span className="min-w-0">
                      <span className="flex items-center gap-1.5 font-semibold">
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ backgroundColor: layer.color ?? 'var(--theme-accent)' }}
                        />
                        {layer.name}
                      </span>
                      <span className="block text-[10px] text-[var(--theme-text-muted)]">
                        {compatible
                          ? layer.description
                          : `Not compatible with ${baseName ?? profileId}.`}
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {modLayerError && (
            <div className="mt-1.5 rounded-md border border-red-500/40 bg-red-500/10 px-2 py-1 text-[10px] text-red-400">
              {modLayerError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
