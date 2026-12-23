import { useFactoryStore } from '../../store/factoryStore';

export function LogisticsTierSelectors() {
  const profile = useFactoryStore((s) => s.profile);
  const selectedBeltTierId = useFactoryStore((s) => s.selectedBeltTierId);
  const selectedPipeTierId = useFactoryStore((s) => s.selectedPipeTierId);
  const setSelectedBeltTierId = useFactoryStore((s) => s.setSelectedBeltTierId);
  const setSelectedPipeTierId = useFactoryStore((s) => s.setSelectedPipeTierId);

  if (!profile) return null;

  return (
    <div className="hidden min-[1480px]:flex items-center gap-2 text-xs shrink-0">
      <label className="flex items-center gap-1">
        <span className="text-[var(--theme-text-muted)] font-medium">Belt:</span>
        <select
          value={selectedBeltTierId}
          onChange={(e) => setSelectedBeltTierId(e.target.value)}
          className="rounded-md border px-2 py-1 text-xs font-medium outline-none max-w-[128px] min-[1800px]:max-w-[165px]"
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

      <label className="flex items-center gap-1">
        <span className="text-[var(--theme-text-muted)] font-medium">Pipe:</span>
        <select
          value={selectedPipeTierId}
          onChange={(e) => setSelectedPipeTierId(e.target.value)}
          className="rounded-md border px-2 py-1 text-xs font-medium outline-none max-w-[120px] min-[1800px]:max-w-[155px]"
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
  );
}
