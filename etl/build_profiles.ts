import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ItemForm,
  LogisticsRole,
  LogisticsTier,
  MachineCategory,
  MachineFootprint,
  ModLayer,
  ModProfile,
  ModProfileId,
  ProfileItem,
  ProfileMachine,
  ProfileRecipe,
  ProfileTheme,
} from '../src/types/profile';
import {
  WORKSPACE_ROOT,
  parseEnUsFile,
  resolveSource,
  upstreamFantisRoot,
  upstreamPepSmod,
  type EnUsItemMeta,
} from './source_paths';

const PUBLIC_PROFILES_DIR = path.join(WORKSPACE_ROOT, 'public', 'profiles');
const OVERRIDES_DIR = path.join(WORKSPACE_ROOT, 'etl', 'overrides');

/**
 * All text inputs resolve env override -> vendored etl/sources/ snapshot (see etl/source_paths.ts).
 * Icon-only sources (FantisFactory repo PNGs, PEP .smod) are optional: when unavailable (e.g. CI),
 * icons already committed under public/profiles/<id>/icons/ are reused.
 */
const SOURCES = {
  vanillaCsv: resolveSource('vanillaCsv'),
  sfPlusCsv: resolveSource('sfPlusCsv'),
  fantisCsv: resolveSource('fantisCsv'),
  fantisGlossary: resolveSource('fantisGlossary'),
  fantisIconCatalog: resolveSource('fantisIconCatalog'),
  enUsItems: resolveSource('enUsItems'),
  // optional icon sources
  pepSmod: upstreamPepSmod(),
  fantisRepoRoot: upstreamFantisRoot(),
};

function requireSource(label: string, filePath: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[etl] Missing required source "${label}" at ${filePath}. ` +
        'Vendored snapshots live in etl/sources/ (refresh with `npm run etl:sync-sources`).'
    );
  }
  return filePath;
}

interface MachineOverride {
  category: MachineCategory;
  logisticsRole?: LogisticsRole;
  supportsPurity?: boolean;
  powerMW: number;
  powerMinMW?: number;
  powerMaxMW?: number;
  powerGeneratedMW?: number;
  somersloopSlots: number;
  aliases?: string[];
  footprint?: MachineFootprint;
  buildCost?: Array<{ itemName: string; amount: number }>;
}

interface ExtraRecipeOverride {
  id: string;
  name: string;
  aliases?: string[];
  machineName: string;
  durationSec: number;
  tier: number;
  isAlternate: boolean;
  powerGeneratedMW?: number;
  powerBoostPercent?: number;
  powerMinMW?: number;
  powerMaxMW?: number;
  inputs: Array<{ itemName: string; amount: number; form?: ItemForm }>;
  outputs: Array<{ itemName: string; amount: number; form?: ItemForm }>;
}

interface ExtractorSpecOverride {
  machineName: string;
  amountPerSec: number;
  tier: number;
  suffix: string;
}

interface MineableOreOverride {
  name: string;
  minTier: number;
}

interface RecipePatchOverride {
  inputs?: Array<{ itemName: string; amount: number; form?: ItemForm }>;
  outputs?: Array<{ itemName: string; amount: number; form?: ItemForm }>;
}

interface ProfileOverrideFile {
  id: ModProfileId;
  name: string;
  version: string;
  theme: ProfileTheme;
  logistics: {
    belts: LogisticsTier[];
    pipes: LogisticsTier[];
  };
  machines: Record<string, MachineOverride>;
  extraRecipes?: ExtraRecipeOverride[];
  /**
   * Optional profile-specific solid-ore extraction matrix (replaces the Vanilla Miner Mk.1/2/3
   * default list when provided, e.g. SF+ Modular Miner + composite ores).
   */
  oreExtraction?: {
    miners: ExtractorSpecOverride[];
    ores: MineableOreOverride[];
  };
  /** CSV recipe ClassNames or slugified recipe IDs to exclude during ingestion (e.g. duplicate/orphaned recipes). */
  excludeRecipes?: string[];
  /** Targeted I/O corrections for upstream CSV recipe typos, keyed by ClassName or recipe ID. */
  recipePatches?: Record<string, RecipePatchOverride>;
  /**
   * Items that are raw resources even though they have input-consuming producers
   * (structural rules: no non-power producers / an input-less extraction recipe).
   */
  rawResources?: string[];
  /** Items that would structurally classify as raw but must NOT be treated as raw. */
  notRawResources?: string[];
  /**
   * Fluid vs gas for m³ tokens whose form is not known from en-US.json metadata
   * or an explicit recipe `form`. The ETL fails loudly if a fluid token cannot be resolved.
   */
  itemForms?: Record<string, 'fluid' | 'gas'>;
  /** Present when this override defines a toggleable Additional Mod layer instead of a standalone profile. */
  modLayer?: {
    description: string;
    color: string;
    compatibleBaseProfiles: ModProfileId[];
  };
}

interface IconCatalogEntry {
  assetId: string;
  vanillaName: string;
  newName: string;
  thumbOld?: string;
  thumbNew?: string;
  newIconPng?: string;
}

interface GlossaryEntry {
  category: string;
  original: string;
  new: string;
  abbrev?: string;
}

/**
 * Raw-resource classification is purely structural plus explicit per-profile lists:
 *   - no non-power producers, or
 *   - produced by an input-less recipe on an extraction machine (never 0-input powered production
 *     machines such as Converter),
 *   - OR listed in the override's `rawResources` (and never if listed in `notRawResources`).
 * No name-keyword guessing.
 */
function classifyEtlRawResource(
  item: ProfileItem,
  producingRecipes: ProfileRecipe[],
  machines: Record<string, ProfileMachine>,
  explicitRaw: Set<string>,
  explicitNotRaw: Set<string>
): boolean {
  const lower = item.name.toLowerCase();
  if (explicitNotRaw.has(lower)) return false;
  if (explicitRaw.has(lower)) return true;
  if (producingRecipes.length === 0) return true;
  return producingRecipes.some(
    (r) => r.inputs.length === 0 && machines[r.machineId]?.category === 'extraction'
  );
}

/** Merge duplicate `itemId` entries in a recipe's inputs or outputs by summing their amounts. */
function mergeRecipeIngredients(
  list: Array<{ itemId: string; amount: number }>
): Array<{ itemId: string; amount: number }> {
  if (list.length <= 1) return list;
  const merged = new Map<string, number>();
  for (const entry of list) {
    merged.set(entry.itemId, (merged.get(entry.itemId) ?? 0) + entry.amount);
  }
  return Array.from(merged.entries(), ([itemId, amount]) => ({ itemId, amount }));
}

/** Generic fallback footprint per category, used only when an override has no explicit `footprint`. */
const CATEGORY_DEFAULT_FOOTPRINTS_M: Record<MachineCategory, MachineFootprint> = {
  logistics: { widthM: 6, lengthM: 8, heightM: 6 },
  extraction: { widthM: 10, lengthM: 14, heightM: 16 },
  boiler: { widthM: 12, lengthM: 16, heightM: 16 },
  power: { widthM: 16, lengthM: 20, heightM: 24 },
  production: { widthM: 10, lengthM: 14, heightM: 12 },
};

function resolveMachineFootprint(
  category: MachineCategory,
  explicit?: MachineFootprint
): { footprint: MachineFootprint; usedDefault: boolean } {
  if (explicit) return { footprint: explicit, usedDefault: false };
  return {
    footprint: CATEGORY_DEFAULT_FOOTPRINTS_M[category] ?? CATEGORY_DEFAULT_FOOTPRINTS_M.production,
    usedDefault: true,
  };
}

const NON_FACTORY_PRODUCERS = new Set([
  'Craft Bench',
  'Stone Workbench',
  'Equipment Workshop',
  'Timber Workshop',
  'Automated Workshop',
  'Build Gun',
  "Architect's Staff",
  'Recipe Helper',
]);

function slugify(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'unknown';
}

function splitBilingualLabel(raw: string): { displayName: string; alias?: string } {
  const trimmed = raw.trim();
  const match = trimmed.match(/^(.+?)\s*\[([^\]]+)\]\s*$/);
  if (match) {
    const displayName = match[1].trim();
    const alias = match[2].trim();
    if (alias && alias.toLowerCase() !== displayName.toLowerCase()) {
      return { displayName, alias };
    }
    return { displayName };
  }
  return { displayName: trimmed };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        fields.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
  }
  fields.push(cur);
  return fields;
}

function parseCsvFile(filePath: string): Array<Record<string, string>> {
  let content = fs.readFileSync(filePath, 'utf-8');
  if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  const lines = content.split(/\r?\n/).filter((l: string) => l.trim().length > 0);
  if (lines.length === 0) return [];
  const headers = parseCsvLine(lines[0]).map((h) => h.trim());
  const rows: Array<Record<string, string>> = [];
  for (let i = 1; i < lines.length; i++) {
    const vals = parseCsvLine(lines[i]);
    const row: Record<string, string> = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = (vals[j] ?? '').trim();
    }
    rows.push(row);
  }
  return rows;
}

interface ParsedToken {
  amount: number;
  isFluidOrGas: boolean;
  rawName: string;
  displayName: string;
  alias?: string;
}

function parseIngredientTokens(raw: string): ParsedToken[] {
  if (!raw || !raw.trim()) return [];
  const tokens: ParsedToken[] = [];
  for (const part of raw.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([\d.]+)\s*(x|m³)\s+(.+)$/);
    if (!m) {
      throw new Error(`Unable to parse ingredient/product token: "${trimmed}"`);
    }
    const amount = Number(m[1]);
    const isFluidOrGas = m[2] === 'm³';
    const { displayName, alias } = splitBilingualLabel(m[3]);
    tokens.push({
      amount,
      isFluidOrGas,
      rawName: m[3].trim(),
      displayName,
      alias,
    });
  }
  return tokens;
}

function loadEnUsItemMetadata(): Map<string, EnUsItemMeta> {
  const byName = new Map<string, EnUsItemMeta>();
  for (const meta of parseEnUsFile(requireSource('en-US items', SOURCES.enUsItems))) {
    byName.set(meta.displayName.toLowerCase(), meta);
  }
  return byName;
}

function loadIconCatalog(): IconCatalogEntry[] {
  // Catalog entries reference PNG paths relative to the FantisFactory repo root; those PNGs are only
  // used when that repo is available locally (otherwise committed icons are reused).
  const catalogPath = requireSource('FantisFactory icon catalog', SOURCES.fantisIconCatalog);
  const raw = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as {
    items?: IconCatalogEntry[];
  };
  return raw.items ?? [];
}

function loadGlossary(): GlossaryEntry[] {
  const glossaryPath = requireSource('FantisFactory glossary', SOURCES.fantisGlossary);
  const raw = JSON.parse(fs.readFileSync(glossaryPath, 'utf-8')) as {
    entries?: GlossaryEntry[];
  };
  return raw.entries ?? [];
}

function generateFallbackSvg(
  label: string,
  accentHex: string,
  secondaryHex: string,
  category?: MachineCategory
): string {
  const words = label
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const initials =
    words.length >= 2
      ? (words[0][0] + words[1][0]).toUpperCase()
      : (words[0]?.slice(0, 2) ?? '??').toUpperCase();
  const safeInitials = initials.replace(/&/g, '&amp;').replace(/</g, '&lt;');

  // Crisp industrial glyph overlay for machine categories
  let glyph = '';
  if (category === 'power') {
    glyph = '<path d="M35 14L21 34h10l-2 16 14-20H33l2-16z" fill="#ffffff" fill-opacity="0.92"/>';
  } else if (category === 'boiler') {
    glyph = '<path d="M32 14c5 8 11 12 11 21a11 11 0 1 1-22 0c0-6 4-11 7-15 0 4 2 6 4 6 0-5 0-9 0-12z" fill="#ffffff" fill-opacity="0.92"/>';
  } else if (category === 'extraction') {
    glyph = '<path d="M20 20h24v6l-8 10v12h-8V36l-8-10v-6z" fill="#ffffff" fill-opacity="0.9"/>';
  } else if (category === 'production') {
    glyph = '<circle cx="32" cy="32" r="9" fill="none" stroke="#ffffff" stroke-width="4" stroke-opacity="0.9"/><circle cx="32" cy="32" r="3" fill="#ffffff"/>';
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${accentHex}" stop-opacity="0.92"/>
      <stop offset="100%" stop-color="${secondaryHex}" stop-opacity="0.92"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="56" height="56" rx="12" fill="url(#g)" stroke="#ffffff" stroke-opacity="0.28" stroke-width="2"/>
  ${glyph || `<text x="32" y="40" text-anchor="middle" font-family="system-ui,sans-serif" font-size="24" font-weight="700" fill="#ffffff">${safeInitials}</text>`}
</svg>`;
}

function indexFantisExportIcons(): Map<string, string> {
  const map = new Map<string, string>();
  const exportsDir = path.join(SOURCES.fantisRepoRoot, 'assets', 'exports');
  if (!fs.existsSync(exportsDir)) return map;

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('_256.png')) {
        const m = entry.name.match(/^T_Icon_(?:HC_|Mono_)?(.+)_256\.png$/);
        if (!m) continue;
        const norm = m[1].toLowerCase().replace(/[^a-z0-9]/g, '');
        // Prefer full-color icons over HC/Mono variants
        const isVariant = entry.name.includes('_HC_') || entry.name.includes('_Mono_');
        if (!map.has(norm) || !isVariant) {
          map.set(norm, full);
        }
      }
    }
  }
  walk(exportsDir);
  return map;
}

function pickPrimaryProducer(rawProducedIn: string): { displayName: string; alias?: string } | null {
  const parts = rawProducedIn
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  for (const part of parts) {
    const parsed = splitBilingualLabel(part);
    if (!NON_FACTORY_PRODUCERS.has(parsed.displayName) && (!parsed.alias || !NON_FACTORY_PRODUCERS.has(parsed.alias))) {
      return parsed;
    }
  }
  return null;
}

function parseTier(rawTier: string, unlockedBy: string): number {
  if (rawTier && /^\d+$/.test(rawTier)) {
    return Number(rawTier);
  }
  const m = unlockedBy.match(/Tier\s+(\d+)/i);
  if (m) return Number(m[1]);
  if (/MAM/i.test(unlockedBy)) return 3;
  if (/AWESOME|Shop|Vault/i.test(unlockedBy)) return 2;
  return 0;
}

function buildProfile(
  overridePath: string,
  csvPath: string,
  enUsMeta: Map<string, EnUsItemMeta>,
  iconCatalog: IconCatalogEntry[],
  glossary: GlossaryEntry[],
  fantisExportIcons: Map<string, string>,
  opts: { bucket?: 'profiles' | 'mods'; skipWrite?: boolean } = {}
): ModProfile {
  const override = JSON.parse(fs.readFileSync(overridePath, 'utf-8')) as ProfileOverrideFile;
  const bucket = opts.bucket ?? 'profiles';
  const profileDir = path.join(WORKSPACE_ROOT, 'public', bucket, override.id);
  const iconsDir = path.join(profileDir, 'icons');
  fs.mkdirSync(iconsDir, { recursive: true });

  // Index icons from FantisFactory's normalized 96x96 icon catalog
  const iconByVanilla = new Map<string, string>();
  const iconByNew = new Map<string, string>();
  for (const entry of iconCatalog) {
    if (entry.thumbOld) {
      const p = path.join(SOURCES.fantisRepoRoot, entry.thumbOld);
      if (fs.existsSync(p)) iconByVanilla.set(entry.vanillaName.toLowerCase(), p);
    }
    if (entry.thumbNew) {
      const p = path.join(SOURCES.fantisRepoRoot, entry.thumbNew);
      if (fs.existsSync(p)) iconByNew.set(entry.newName.toLowerCase(), p);
    } else if (entry.newIconPng) {
      const p = path.join(SOURCES.fantisRepoRoot, entry.newIconPng);
      if (fs.existsSync(p)) iconByNew.set(entry.newName.toLowerCase(), p);
    }
  }

  // Index glossary aliases for FantisFactory
  const glossaryAliasesByNew = new Map<string, Set<string>>();
  if (override.id === 'fantisfactory') {
    for (const g of glossary) {
      if (!g.new || !g.original) continue;
      const key = g.new.trim().toLowerCase();
      if (!glossaryAliasesByNew.has(key)) glossaryAliasesByNew.set(key, new Set());
      glossaryAliasesByNew.get(key)!.add(g.original.trim());
      if (g.abbrev && g.abbrev.trim()) {
        glossaryAliasesByNew.get(key)!.add(g.abbrev.trim());
      }
    }
  }

  const rows = parseCsvFile(requireSource(`${override.id} recipes CSV`, csvPath));
  const items: Record<string, ProfileItem> = {};
  const itemIdByLowerName = new Map<string, string>();
  const machines: Record<string, ProfileMachine> = {};
  const machineIdByLowerName = new Map<string, string>();
  const recipes: Record<string, ProfileRecipe> = {};
  const overrideFile = path.relative(WORKSPACE_ROOT, overridePath);

  // Explicit per-profile metadata (replaces former name-keyword heuristics)
  const itemFormByLowerName = new Map<string, ItemForm>();
  for (const [name, form] of Object.entries(override.itemForms ?? {})) {
    if (form !== 'fluid' && form !== 'gas') {
      throw new Error(`[${override.id}] ${overrideFile} itemForms["${name}"] must be "fluid" or "gas" (got "${form}")`);
    }
    itemFormByLowerName.set(name.toLowerCase(), form);
  }
  const usedItemForms = new Set<string>();
  const explicitRaw = new Set((override.rawResources ?? []).map((n) => n.toLowerCase()));
  const explicitNotRaw = new Set((override.notRawResources ?? []).map((n) => n.toLowerCase()));
  const footprintFallbacks: string[] = [];

  /** Resolve fluid vs gas for an m³ token: itemForms override -> en-US meta -> loud failure. */
  function resolveFluidForm(cleanName: string, aliases: string[], meta?: EnUsItemMeta): ItemForm {
    for (const n of [cleanName, ...aliases]) {
      const f = itemFormByLowerName.get(n.toLowerCase());
      if (f) {
        usedItemForms.add(n.toLowerCase());
        return f;
      }
    }
    if (meta && meta.form !== 'solid') return meta.form;
    throw new Error(
      `[${override.id}] Cannot resolve fluid/gas form for m³ item "${cleanName}": it has no en-US.json ` +
        `fluid/gas metadata and no explicit recipe "form". Add it to "itemForms" in ${overrideFile}.`
    );
  }

  // Extract official PEP icons from Platform_Expansion_Program .smod if building the standalone PEP profile
  const pepIconByLowerName = new Map<string, Buffer>();
  if (override.id === 'pep' && fs.existsSync(SOURCES.pepSmod)) {
    const pepIconMap: Record<string, string> = {
      'atmosphere collector': 'Resources/Blender/Icons/Other/SKBK_Icon_AtmosphereHarvester.png',
      'science processor': 'Resources/Blender/Icons/Other/SKBK_Icon_ScienceFacility.png',
      'cooked science': 'Resources/Blender/Icons/Science/Icon_Science.png',
      'iron node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Iron.png',
      'copper node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Copper.png',
      'limestone node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Limestone.png',
      'coal node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Coal.png',
      'caterium node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Caterium.png',
      'raw quartz node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_RawQuartz.png',
      'sulfur node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Sulfur.png',
      'bauxite node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Bauxite.png',
      'uranium node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Uranium.png',
      'sam node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_SAM.png',
      'biomass node fragment': 'Resources/Blender/Icons/Nodes/SKBK_Icon_Fragment_Biomass.png',
    };
    for (const [label, entryPath] of Object.entries(pepIconMap)) {
      try {
        const buf = execFileSync('unzip', ['-p', SOURCES.pepSmod, entryPath], {
          maxBuffer: 10 * 1024 * 1024,
        });
        if (buf.length > 0) pepIconByLowerName.set(label, buf);
      } catch {
        // Fallback to generated SVG if unzip unavailable
      }
    }
  }

  function resolveIconAsset(
    id: string,
    displayName: string,
    aliases: string[] = [],
    machineCategory?: MachineCategory
  ): string {
    const pepBuf = pepIconByLowerName.get(displayName.toLowerCase());
    if (pepBuf) {
      const destName = `${id}.png`;
      const destPath = path.join(iconsDir, destName);
      fs.writeFileSync(destPath, pepBuf);
      return `/${bucket}/${override.id}/icons/${destName}`;
    }

    let sourcePng: string | undefined;
    if (override.id === 'fantisfactory') {
      sourcePng = iconByNew.get(displayName.toLowerCase());
      if (!sourcePng) {
        const candidates = [
          displayName,
          ...aliases,
          displayName.replace(/^Pressurized\s+/i, ''),
          displayName === 'Arcane Tribute Altar' ? 'Guild Tribute Kiln' : '',
          displayName === 'Guild Shaping Mill' ? 'Timber Sawmill' : '',
          displayName === 'Celestial Transmutation Altar' ? 'Celestial Altar' : '',
          displayName === 'Firetube Steam Boiler' ? 'Steam Boiler' : '',
          displayName === 'Brass Steam Turbine' ? 'Steam Turbine' : '',
          displayName === 'Alchemical Fuel Dynamo' ? 'Aether Combustion Engine' : '',
          displayName === 'Astral Power Conduit' ? 'Astral Power Augmenter' : '',
          displayName === 'Timber-Frame Auger' ? 'TimberAuger_Mk1' : '',
          displayName === 'Deep-Core Drill Mk.2' ? 'DeepCoreDrill' : '',
        ].filter(Boolean);
        for (const c of candidates) {
          const norm = c.toLowerCase().replace(/[^a-z0-9]/g, '');
          sourcePng = fantisExportIcons.get(norm);
          if (sourcePng) break;
        }
      }
      if (!sourcePng) {
        for (const a of [displayName, ...aliases]) {
          sourcePng = iconByVanilla.get(a.toLowerCase());
          if (sourcePng) break;
        }
      }
    } else {
      sourcePng = iconByVanilla.get(displayName.toLowerCase());
    }

    if (sourcePng && fs.existsSync(sourcePng)) {
      const destName = `${id}.png`;
      const destPath = path.join(iconsDir, destName);
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(sourcePng, destPath);
      }
      return `/${bucket}/${override.id}/icons/${destName}`;
    }

    // External icon sources unavailable (e.g. CI) or no match: reuse a previously committed PNG
    // so icon paths never change just because the upstream repos are absent.
    {
      const destName = `${id}.png`;
      if (fs.existsSync(path.join(iconsDir, destName))) {
        return `/${bucket}/${override.id}/icons/${destName}`;
      }
    }

    // Generate deterministic lightweight SVG badge fallback so there are ZERO broken icons
    const destName = `${id}.svg`;
    const destPath = path.join(iconsDir, destName);
    const svg = generateFallbackSvg(
      displayName,
      override.theme.primary,
      override.theme.accent,
      machineCategory
    );
    fs.writeFileSync(destPath, svg, 'utf-8');
    return `/${bucket}/${override.id}/icons/${destName}`;
  }

  function ensureItem(
    displayName: string,
    isFluidOrGasToken: boolean,
    alias?: string,
    explicitForm?: ItemForm,
    allowPromoteToFluid = true
  ): string {
    const cleanName = displayName.trim();
    const lower = cleanName.toLowerCase();
    const existingId = itemIdByLowerName.get(lower);
    if (existingId) {
      const item = items[existingId];
      if (alias && alias.toLowerCase() !== lower) {
        const set = new Set(item.aliases ?? []);
        set.add(alias);
        item.aliases = Array.from(set);
      }
      if (explicitForm) {
        item.form = explicitForm;
      } else if (allowPromoteToFluid && isFluidOrGasToken && item.form === 'solid') {
        const meta =
          enUsMeta.get(lower) ??
          (item.aliases ?? []).map((a) => enUsMeta.get(a.toLowerCase())).find(Boolean);
        item.form = resolveFluidForm(cleanName, item.aliases ?? [], meta);
      }
      return existingId;
    }

    let id = slugify(cleanName);
    if (items[id] && items[id].name.toLowerCase() !== lower) {
      let suffix = 2;
      while (items[`${id}_${suffix}`]) suffix++;
      id = `${id}_${suffix}`;
    }

    const aliasSet = new Set<string>();
    if (alias && alias.toLowerCase() !== lower) aliasSet.add(alias);
    const gl = glossaryAliasesByNew.get(lower);
    if (gl) {
      for (const a of gl) {
        if (a.toLowerCase() !== lower) aliasSet.add(a);
      }
    }

    const aliasList = Array.from(aliasSet);
    const meta =
      enUsMeta.get(lower) ??
      aliasList.map((a) => enUsMeta.get(a.toLowerCase())).find(Boolean);

    const form: ItemForm =
      explicitForm ??
      (isFluidOrGasToken ? resolveFluidForm(cleanName, aliasList, meta) : meta?.form ?? 'solid');

    const sinkPoints = meta?.sinkPoints ?? (form === 'solid' ? 10 : 0);
    const stackSize = meta?.stackSize ?? (form === 'solid' ? 100 : 50000);
    const icon = resolveIconAsset(`item_${id}`, cleanName, aliasList);

    items[id] = {
      id,
      name: cleanName,
      ...(aliasList.length > 0 ? { aliases: aliasList } : {}),
      form,
      sinkPoints,
      stackSize,
      icon,
    };
    itemIdByLowerName.set(lower, id);
    return id;
  }

  // First pass: index raw Building cost tokens without materializing items/icons for unused
  // decorative/FICSMAS buildings (resolved lazily inside ensureMachine only for real machines).
  const buildingCostTokensByLowerName = new Map<
    string,
    ReturnType<typeof parseIngredientTokens>
  >();
  for (const row of rows) {
    if (row.RecipeCategory !== 'Building') continue;
    const { displayName, alias } = splitBilingualLabel(row.RecipeName);
    const ingTokens = parseIngredientTokens(row.Ingredients);
    if (ingTokens.length > 0) {
      buildingCostTokensByLowerName.set(displayName.toLowerCase(), ingTokens);
      if (alias) buildingCostTokensByLowerName.set(alias.toLowerCase(), ingTokens);
    }
  }

  function ensureMachine(displayName: string, alias?: string): string {
    const cleanName = displayName.trim();
    const lower = cleanName.toLowerCase();
    const existingId = machineIdByLowerName.get(lower);
    if (existingId) {
      if (alias && alias.toLowerCase() !== lower) {
        const m = machines[existingId];
        const set = new Set(m.aliases ?? []);
        set.add(alias);
        m.aliases = Array.from(set);
      }
      return existingId;
    }

    const id = slugify(cleanName);
    const ov =
      override.machines[cleanName] ??
      (alias ? override.machines[alias] : undefined);

    const aliasSet = new Set<string>();
    if (alias && alias.toLowerCase() !== lower) aliasSet.add(alias);
    if (ov?.aliases) {
      for (const a of ov.aliases) {
        if (a.toLowerCase() !== lower) aliasSet.add(a);
      }
    }
    const gl = glossaryAliasesByNew.get(lower);
    if (gl) {
      for (const a of gl) {
        if (a.toLowerCase() !== lower) aliasSet.add(a);
      }
    }
    const aliasList = Array.from(aliasSet);

    const rawCostTokens =
      buildingCostTokensByLowerName.get(lower) ??
      aliasList.map((a) => buildingCostTokensByLowerName.get(a.toLowerCase())).find(Boolean);
    let buildCost = rawCostTokens
      ? mergeRecipeIngredients(
          rawCostTokens.map((t) => ({
            itemId: ensureItem(t.displayName, t.isFluidOrGas, t.alias),
            amount: t.amount,
          }))
        )
      : [];

    if (buildCost.length === 0 && ov?.buildCost) {
      buildCost = ov.buildCost.map((c) => ({
        itemId: ensureItem(c.itemName, false),
        amount: c.amount,
      }));
    }

    const category = ov?.category ?? 'production';
    // Purity support is explicit metadata only (no name-regex fallback).
    const supportsPurity = ov?.supportsPurity ?? false;
    const icon = resolveIconAsset(`machine_${id}`, cleanName, aliasList, category);
    const { footprint, usedDefault } = resolveMachineFootprint(category, ov?.footprint);
    if (usedDefault) footprintFallbacks.push(`${cleanName} (${category})`);

    machines[id] = {
      id,
      name: cleanName,
      ...(aliasList.length > 0 ? { aliases: aliasList } : {}),
      category,
      ...(ov?.logisticsRole ? { logisticsRole: ov.logisticsRole } : {}),
      ...(supportsPurity ? { supportsPurity: true } : {}),
      powerMW: ov?.powerMW ?? 15,
      ...(ov?.powerMinMW !== undefined ? { powerMinMW: ov.powerMinMW } : {}),
      ...(ov?.powerMaxMW !== undefined ? { powerMaxMW: ov.powerMaxMW } : {}),
      ...(ov?.powerGeneratedMW !== undefined ? { powerGeneratedMW: ov.powerGeneratedMW } : {}),
      somersloopSlots: ov?.somersloopSlots ?? 0,
      buildCost,
      footprint,
      icon,
    };
    machineIdByLowerName.set(lower, id);
    return id;
  }

  // Register all machines defined in overrides so extractors/power/boilers/sink always exist
  for (const [mName] of Object.entries(override.machines)) {
    ensureMachine(mName);
  }

  // Second pass: ingest all production/boiler recipes from CSV
  const excludedRecipeKeys = new Map<string, string>();
  for (const rawKey of override.excludeRecipes ?? []) {
    excludedRecipeKeys.set(rawKey.toLowerCase(), rawKey);
  }
  const matchedExcludeKeys = new Set<string>();

  const recipePatchMap = new Map<string, { rawKey: string; patch: RecipePatchOverride }>();
  for (const [rawKey, patch] of Object.entries(override.recipePatches ?? {})) {
    recipePatchMap.set(rawKey.toLowerCase(), { rawKey, patch });
  }
  const matchedPatchKeys = new Set<string>();

  const resolveOverrideIngredients = (
    list: Array<{ itemName: string; amount: number; form?: ItemForm }>
  ) =>
    mergeRecipeIngredients(
      list.map((entry) => {
        const existing = itemIdByLowerName.get(entry.itemName.toLowerCase());
        const isFluidOrGas =
          entry.form === 'fluid' ||
          entry.form === 'gas' ||
          (existing ? items[existing].form !== 'solid' : false);
        return {
          itemId: ensureItem(entry.itemName, isFluidOrGas, undefined, entry.form, false),
          amount: entry.amount,
        };
      })
    );

  for (const row of rows) {
    if (row.RecipeCategory === 'Building' || row.RecipeCategory === 'FICSMAS') continue;
    const producer = pickPrimaryProducer(row.ProducedIn);
    if (!producer) continue;

    const durationSec = Number(row.CraftTimeSeconds);
    if (!Number.isFinite(durationSec) || durationSec <= 0) continue;

    const { displayName, alias } = splitBilingualLabel(row.RecipeName);
    const baseId = row.ClassName ? slugify(row.ClassName) : slugify(displayName);

    const classKey = (row.ClassName || '').toLowerCase();
    const idKey = baseId.toLowerCase();
    if (excludedRecipeKeys.has(classKey)) {
      matchedExcludeKeys.add(classKey);
      continue;
    }
    if (excludedRecipeKeys.has(idKey)) {
      matchedExcludeKeys.add(idKey);
      continue;
    }

    const machineId = ensureMachine(producer.displayName, producer.alias);
    const inTokens = parseIngredientTokens(row.Ingredients);
    const outTokens = parseIngredientTokens(row.Products);
    if (inTokens.length === 0 && outTokens.length === 0) continue;

    let inputs = mergeRecipeIngredients(
      inTokens.map((t) => ({
        itemId: ensureItem(t.displayName, t.isFluidOrGas, t.alias),
        amount: t.amount,
      }))
    );
    let outputs = mergeRecipeIngredients(
      outTokens.map((t) => ({
        itemId: ensureItem(t.displayName, t.isFluidOrGas, t.alias),
        amount: t.amount,
      }))
    );

    const patchEntry = recipePatchMap.get(classKey) ?? recipePatchMap.get(idKey);
    if (patchEntry) {
      matchedPatchKeys.add(recipePatchMap.has(classKey) ? classKey : idKey);
      if (patchEntry.patch.inputs) {
        inputs = resolveOverrideIngredients(patchEntry.patch.inputs);
      }
      if (patchEntry.patch.outputs) {
        outputs = resolveOverrideIngredients(patchEntry.patch.outputs);
      }
    }

    // MAM unlocks Compacted Coal & Polyester Fabric have "Alternate_" in internal class name
    // in Satisfactory 1.0+, but IsAlternate=False in en-US.json. Keep consistent across all profiles!
    const isMamNonAlt =
      row.ClassName === 'Recipe_Alternate_EnrichedCoal_C' ||
      row.ClassName === 'Recipe_Alternate_PolyesterFabric_C';
    const isAlternate =
      !isMamNonAlt &&
      (row.IsAlternate.toLowerCase() === 'true' ||
        row.RecipeCategory === 'Alternate' ||
        displayName.startsWith('Alternate:'));

    let recipeId = baseId;
    let dup = 2;
    while (recipes[recipeId]) {
      recipeId = `${baseId}_${dup++}`;
    }

    const powerMinMW = row.VariablePowerMinMW ? Number(row.VariablePowerMinMW) : undefined;
    const powerMaxMW = row.VariablePowerMaxMW ? Number(row.VariablePowerMaxMW) : undefined;
    const tier = parseTier(row.TechTier, row.UnlockedBy);

    const aliasList: string[] = [];
    if (alias && alias.toLowerCase() !== displayName.toLowerCase()) {
      aliasList.push(alias);
    }

    recipes[recipeId] = {
      id: recipeId,
      name: displayName,
      ...(aliasList.length > 0 ? { aliases: aliasList } : {}),
      machineId,
      durationSec,
      isAlternate,
      tier,
      inputs,
      outputs,
      ...(powerMinMW !== undefined && Number.isFinite(powerMinMW) ? { powerMinMW } : {}),
      ...(powerMaxMW !== undefined && Number.isFinite(powerMaxMW) ? { powerMaxMW } : {}),
      ...(row.UnlockedBy ? { unlockedBy: row.UnlockedBy } : {}),
    };
  }

  for (const [k, rawKey] of excludedRecipeKeys) {
    if (!matchedExcludeKeys.has(k)) {
      throw new Error(
        `[${override.id}] ${overrideFile} excludeRecipes entry "${rawKey}" did not match any CSV recipe`
      );
    }
  }
  for (const [k, { rawKey }] of recipePatchMap) {
    if (!matchedPatchKeys.has(k)) {
      throw new Error(
        `[${override.id}] ${overrideFile} recipePatches entry "${rawKey}" did not match any CSV recipe`
      );
    }
  }

  // Third pass: ingest extra recipes from overrides (Generators, Steam Turbines, Boilers, Extractors)
  for (const extra of override.extraRecipes ?? []) {
    const machineId = ensureMachine(extra.machineName);
    const inputs = resolveOverrideIngredients(extra.inputs);
    const outputs = resolveOverrideIngredients(extra.outputs);

    recipes[extra.id] = {
      id: extra.id,
      name: extra.name,
      ...(extra.aliases && extra.aliases.length > 0 ? { aliases: extra.aliases } : {}),
      machineId,
      durationSec: extra.durationSec,
      isAlternate: extra.isAlternate,
      tier: extra.tier,
      inputs,
      outputs,
      ...(extra.powerMinMW !== undefined ? { powerMinMW: extra.powerMinMW } : {}),
      ...(extra.powerMaxMW !== undefined ? { powerMaxMW: extra.powerMaxMW } : {}),
      ...(extra.powerGeneratedMW !== undefined ? { powerGeneratedMW: extra.powerGeneratedMW } : {}),
      ...(extra.powerBoostPercent !== undefined ? { powerBoostPercent: extra.powerBoostPercent } : {}),
    };
  }

  // Ensure complete Miner Mk.1/2/3 extraction coverage for all standard mineable solid ores present in the profile
  // (resolved by primary name OR alias so overhaul mods like FantisFactory get Timber-Frame Auger / Deep-Core Drill / Runed Deep-Bore too!)
  const findMachineByNameOrAlias = (canonicalName: string): string | undefined => {
    const target = canonicalName.toLowerCase();
    const direct = machineIdByLowerName.get(target);
    if (direct) return direct;
    for (const m of Object.values(machines)) {
      if (m.name.toLowerCase() === target) return m.id;
      if (m.aliases?.some((a) => a.toLowerCase() === target)) return m.id;
    }
    return undefined;
  };
  const findItemByNameOrAlias = (canonicalName: string): string | undefined => {
    const target = canonicalName.toLowerCase();
    const direct = itemIdByLowerName.get(target);
    if (direct) return direct;
    for (const it of Object.values(items)) {
      if (it.name.toLowerCase() === target) return it.id;
      if (it.aliases?.some((a) => a.toLowerCase() === target)) return it.id;
    }
    return undefined;
  };

  const DEFAULT_MINEABLE_SOLID_ORES: MineableOreOverride[] = [
    { name: 'Iron Ore', minTier: 0 },
    { name: 'Copper Ore', minTier: 0 },
    { name: 'Limestone', minTier: 0 },
    { name: 'Coal', minTier: 3 },
    { name: 'Caterium Ore', minTier: 2 },
    { name: 'Raw Quartz', minTier: 2 },
    { name: 'Sulfur', minTier: 2 },
    { name: 'Bauxite', minTier: 7 },
    { name: 'Uranium', minTier: 8 },
    { name: 'SAM', minTier: 3 },
  ];
  const DEFAULT_MINER_SPECS: ExtractorSpecOverride[] = [
    { machineName: 'Miner Mk.1', amountPerSec: 1, tier: 0, suffix: 'mk1' },
    { machineName: 'Miner Mk.2', amountPerSec: 2, tier: 4, suffix: 'mk2' },
    { machineName: 'Miner Mk.3', amountPerSec: 4, tier: 8, suffix: 'mk3' },
  ];
  const mineableOres = override.oreExtraction?.ores ?? DEFAULT_MINEABLE_SOLID_ORES;
  const minerSpecs = override.oreExtraction?.miners ?? DEFAULT_MINER_SPECS;
  const hasExplicitOreExtraction = Boolean(override.oreExtraction);

  for (const spec of minerSpecs) {
    const mId = findMachineByNameOrAlias(spec.machineName);
    if (!mId) {
      if (hasExplicitOreExtraction) {
        throw new Error(
          `[${override.id}] ${overrideFile} oreExtraction references unknown miner "${spec.machineName}"`
        );
      }
      continue;
    }
    const machDisplay = machines[mId].name;
    for (const ore of mineableOres) {
      const oreId = findItemByNameOrAlias(ore.name);
      if (!oreId) {
        if (hasExplicitOreExtraction) {
          throw new Error(
            `[${override.id}] ${overrideFile} oreExtraction references unknown ore "${ore.name}"`
          );
        }
        continue;
      }
      const alreadyHas = Object.values(recipes).some(
        (r) =>
          r.machineId === mId &&
          r.inputs.length === 0 &&
          r.outputs.length === 1 &&
          r.outputs[0].itemId === oreId
      );
      if (alreadyHas) continue;
      const recId = `ext_miner_${spec.suffix}_${slugify(ore.name)}`;
      if (recipes[recId]) continue;
      const oreDisplay = items[oreId].name;
      const recName = `Extract ${oreDisplay} (${machDisplay})`;
      const vanillaAlias = `Extract ${ore.name} (${spec.machineName})`;
      recipes[recId] = {
        id: recId,
        name: recName,
        ...(vanillaAlias.toLowerCase() !== recName.toLowerCase() ? { aliases: [vanillaAlias] } : {}),
        machineId: mId,
        durationSec: 1,
        isAlternate: false,
        tier: Math.max(spec.tier, ore.minTier),
        inputs: [],
        outputs: [{ itemId: oreId, amount: spec.amountPerSec }],
      };
    }
  }

  // Every purity-capable extractor must end up with at least one extraction recipe
  // (guards against overhaul extractors silently missing their ore recipes).
  for (const m of Object.values(machines)) {
    if (m.category !== 'extraction' || !m.supportsPurity) continue;
    const count = Object.values(recipes).filter((r) => r.machineId === m.id).length;
    if (count === 0) {
      throw new Error(
        `[${override.id}] Extraction machine "${m.name}" has supportsPurity=true but ZERO extraction recipes. ` +
          `Add extraRecipes for it in ${overrideFile} or give it a vanilla miner alias covered by MINER_SPECS.`
      );
    }
  }

  // Prune any orphan items not referenced by any recipe or machine buildCost (keeps profile lean & fast!)
  const referencedItems = new Set<string>();
  for (const r of Object.values(recipes)) {
    for (const i of r.inputs) referencedItems.add(i.itemId);
    for (const o of r.outputs) referencedItems.add(o.itemId);
  }
  for (const m of Object.values(machines)) {
    for (const c of m.buildCost) referencedItems.add(c.itemId);
  }
  for (const itemId of Object.keys(items)) {
    if (!referencedItems.has(itemId)) {
      delete items[itemId];
    }
  }

  // Precompute isRawResource per item at ETL time so runtime Wizard has zero mod-specific string lists
  const nonPowerProducersByItem = new Map<string, ProfileRecipe[]>();
  for (const r of Object.values(recipes)) {
    const mach = machines[r.machineId];
    if (!mach || mach.category === 'power') continue;
    for (const o of r.outputs) {
      if (!nonPowerProducersByItem.has(o.itemId)) nonPowerProducersByItem.set(o.itemId, []);
      nonPowerProducersByItem.get(o.itemId)!.push(r);
    }
  }
  for (const item of Object.values(items)) {
    if (
      classifyEtlRawResource(
        item,
        nonPowerProducersByItem.get(item.id) ?? [],
        machines,
        explicitRaw,
        explicitNotRaw
      )
    ) {
      item.isRawResource = true;
    }
  }

  // Explicit metadata lists must reference real items (catch typos / stale entries loudly)
  const finalItemNames = new Set(Object.values(items).map((i) => i.name.toLowerCase()));
  for (const [label, names] of [
    ['rawResources', override.rawResources ?? []],
    ['notRawResources', override.notRawResources ?? []],
  ] as const) {
    for (const n of names) {
      if (!finalItemNames.has(n.toLowerCase())) {
        throw new Error(`[${override.id}] ${overrideFile} ${label} lists unknown item "${n}"`);
      }
    }
  }
  for (const n of Object.keys(override.itemForms ?? {})) {
    if (!usedItemForms.has(n.toLowerCase())) {
      throw new Error(
        `[${override.id}] ${overrideFile} itemForms["${n}"] was never needed (unknown item, or already resolved by en-US metadata / recipe form) — remove it`
      );
    }
  }
  if (footprintFallbacks.length > 0) {
    console.warn(
      `⚠ WARNING [${override.id}] ${footprintFallbacks.length} machine(s) use the generic category-default footprint ` +
        `(add "footprint" to their entry in ${overrideFile}): ${footprintFallbacks.join(', ')}`
    );
  }

  // Propagate effective dependency tiers across ALL non-power recipes (fixes MAM Tier-3 stamping
  // on late-game chains like Rocket Fuel, Radio Control Unit, Alien Power Matrix, and FaxIT Disks,
  // while keeping Hard-Drive Alternates >= their machine, primary standard output, and inputs).
  const nonPowerRecipes = Object.values(recipes).filter((r) => {
    const mach = machines[r.machineId];
    return Boolean(mach && mach.category !== 'power');
  });
  const stdNonPowerRecipes = nonPowerRecipes.filter((r) => !r.isAlternate);
  const altNonPowerRecipes = nonPowerRecipes.filter((r) => r.isAlternate);

  // Phase 1: Bellman-Ford fixpoint over standard (non-alternate) recipes so multi-hop MAM chains
  // converge to `max(recipe.tier, max(minTier(input)))` without cycle divergence.
  const minStdItemTier = new Map<string, number>();
  for (const item of Object.values(items)) {
    if (item.isRawResource) {
      minStdItemTier.set(item.id, 0);
    }
  }
  for (let pass = 0; pass < stdNonPowerRecipes.length + 2; pass++) {
    let changed = false;
    for (const r of stdNonPowerRecipes) {
      if (r.inputs.some((inp) => !minStdItemTier.has(inp.itemId))) continue;
      let inputFloor = 0;
      for (const inp of r.inputs) {
        const t = minStdItemTier.get(inp.itemId)!;
        if (t > inputFloor) inputFloor = t;
      }
      const effTier = Math.max(r.tier, inputFloor);
      for (const out of r.outputs) {
        const prev = minStdItemTier.get(out.itemId);
        if (prev === undefined || effTier < prev) {
          minStdItemTier.set(out.itemId, effTier);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (const r of stdNonPowerRecipes) {
    let inputFloor = 0;
    for (const inp of r.inputs) {
      const t = minStdItemTier.get(inp.itemId);
      if (t !== undefined && t > inputFloor) inputFloor = t;
    }
    r.tier = Math.max(r.tier, inputFloor);
  }

  // Phase 2: Clamp Hard-Drive Alternates to >= machine tier & primary standard output tier, then
  // run an all-recipes fixpoint so alternates (and standard packagers of alt-only fluids) also
  // satisfy `r.tier >= max(minTier(input))`.
  const minMachineTier = new Map<string, number>();
  const minStdPrimaryItemTier = new Map<string, number>();
  for (const r of stdNonPowerRecipes) {
    const prevM = minMachineTier.get(r.machineId);
    if (prevM === undefined || r.tier < prevM) {
      minMachineTier.set(r.machineId, r.tier);
    }
    const primaryOut = r.outputs[0];
    if (primaryOut) {
      const prevP = minStdPrimaryItemTier.get(primaryOut.itemId);
      if (prevP === undefined || r.tier < prevP) {
        minStdPrimaryItemTier.set(primaryOut.itemId, r.tier);
      }
    }
  }
  for (const r of altNonPowerRecipes) {
    const machineFloor = minMachineTier.get(r.machineId) ?? 0;
    const primaryId = r.outputs[0]?.itemId ?? '';
    const primaryOutFloor =
      minStdPrimaryItemTier.get(primaryId) ?? minStdItemTier.get(primaryId) ?? 0;
    r.tier = Math.max(r.tier, machineFloor, primaryOutFloor);
  }

  const minAllItemTier = new Map<string, number>(minStdItemTier);
  for (let pass = 0; pass < nonPowerRecipes.length + 2; pass++) {
    let changed = false;
    for (const r of nonPowerRecipes) {
      if (r.inputs.some((inp) => !minAllItemTier.has(inp.itemId))) continue;
      let inputFloor = 0;
      for (const inp of r.inputs) {
        const t = minAllItemTier.get(inp.itemId)!;
        if (t > inputFloor) inputFloor = t;
      }
      const effTier = Math.max(r.tier, inputFloor);
      for (const out of r.outputs) {
        const prev = minAllItemTier.get(out.itemId);
        if (prev === undefined || effTier < prev) {
          minAllItemTier.set(out.itemId, effTier);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  for (const r of nonPowerRecipes) {
    let inputFloor = 0;
    for (const inp of r.inputs) {
      const t = r.isAlternate
        ? minAllItemTier.get(inp.itemId)
        : (minStdItemTier.get(inp.itemId) ?? minAllItemTier.get(inp.itemId));
      if (t !== undefined && t > inputFloor) inputFloor = t;
    }
    r.tier = Math.max(r.tier, inputFloor);
  }
  // Re-assert minAlt >= minStd in case a standard recipe with an alt-only input was raised above.
  for (const r of stdNonPowerRecipes) {
    const primaryOut = r.outputs[0];
    if (primaryOut) {
      const prevP = minStdPrimaryItemTier.get(primaryOut.itemId);
      if (prevP === undefined || r.tier < prevP) {
        minStdPrimaryItemTier.set(primaryOut.itemId, r.tier);
      }
    }
  }
  for (const r of altNonPowerRecipes) {
    const primaryId = r.outputs[0]?.itemId ?? '';
    const primaryOutFloor = minStdPrimaryItemTier.get(primaryId) ?? 0;
    if (primaryOutFloor > r.tier) r.tier = primaryOutFloor;
  }

  // Referential integrity check (fail fast if anything is dangling)
  for (const r of Object.values(recipes)) {
    if (!machines[r.machineId]) {
      throw new Error(`[${override.id}] Recipe "${r.id}" references missing machine "${r.machineId}"`);
    }
    for (const i of [...r.inputs, ...r.outputs]) {
      if (!items[i.itemId]) {
        throw new Error(`[${override.id}] Recipe "${r.id}" references missing item "${i.itemId}"`);
      }
    }
  }
  for (const m of Object.values(machines)) {
    for (const c of m.buildCost) {
      if (!items[c.itemId]) {
        throw new Error(`[${override.id}] Machine "${m.id}" buildCost references missing item "${c.itemId}"`);
      }
    }
  }

  const profile: ModProfile = {
    id: override.id,
    name: override.name,
    version: override.version,
    theme: override.theme,
    items,
    machines,
    recipes,
    logistics: override.logistics,
  };

  if (!opts.skipWrite) {
    // Prune orphaned icons under public/<bucket>/<id>/icons/ not referenced by any final item or machine
    const keepIcons = new Set(
      [...Object.values(items), ...Object.values(machines)]
        .map((r) => (r.icon ? path.basename(r.icon) : ''))
        .filter(Boolean)
    );
    let prunedIcons = 0;
    if (fs.existsSync(iconsDir)) {
      for (const file of fs.readdirSync(iconsDir)) {
        if (!keepIcons.has(file)) {
          fs.rmSync(path.join(iconsDir, file));
          prunedIcons++;
        }
      }
    }
    if (prunedIcons > 0) {
      console.log(`  Pruned ${prunedIcons} orphaned icon(s) from public/${bucket}/${override.id}/icons/`);
    }
    fs.writeFileSync(path.join(profileDir, 'profile.json'), JSON.stringify(profile, null, 2), 'utf-8');
  }
  return profile;
}

function main() {
  console.log('Loading shared metadata (en-US items, icon catalog, FantisFactory glossary)...');
  for (const [k, v] of Object.entries(SOURCES)) {
    const rel = path.relative(WORKSPACE_ROOT, v);
    console.log(`  ${k}: ${rel.startsWith('..') ? v : rel}${fs.existsSync(v) ? '' : '  (unavailable)'}`);
  }
  const enUsMeta = loadEnUsItemMetadata();
  const iconCatalog = loadIconCatalog();
  const glossary = loadGlossary();
  const fantisExportIcons = indexFantisExportIcons();
  console.log(
    `Loaded ${enUsMeta.size} en-US items, ${iconCatalog.length} icon catalog entries, ${glossary.length} glossary entries, ${fantisExportIcons.size} export PNGs.`
  );
  if (!fs.existsSync(SOURCES.fantisRepoRoot) || !fs.existsSync(SOURCES.pepSmod)) {
    console.log('  (optional icon sources unavailable: reusing committed icons in public/profiles/*/icons/)');
  }

  const specs: Array<{ id: ModProfileId; override: string; csv: string }> = [
    { id: 'vanilla', override: path.join(OVERRIDES_DIR, 'vanilla.json'), csv: SOURCES.vanillaCsv },
    { id: 'sf_plus', override: path.join(OVERRIDES_DIR, 'sf_plus.json'), csv: SOURCES.sfPlusCsv },
    { id: 'pep', override: path.join(OVERRIDES_DIR, 'pep.json'), csv: SOURCES.vanillaCsv },
    { id: 'fantisfactory', override: path.join(OVERRIDES_DIR, 'fantisfactory.json'), csv: SOURCES.fantisCsv },
  ];

  for (const spec of specs) {
    const profile = buildProfile(
      spec.override,
      spec.csv,
      enUsMeta,
      iconCatalog,
      glossary,
      fantisExportIcons
    );
    const aliasCount = Object.values(profile.items).filter((i) => (i.aliases?.length ?? 0) > 0).length;
    console.log(
      `✓ Built [${profile.id}] "${profile.name}": ${Object.keys(profile.items).length} items (${aliasCount} with aliases), ${Object.keys(profile.machines).length} machines, ${Object.keys(profile.recipes).length} recipes.`
    );
  }

  // Toggleable Additional Mod layers: build the mod on top of a base CSV, then store only its own
  // items/machines/recipes (delta) so the app can merge any compatible layer onto any base profile.
  const MODS_DIR = path.join(WORKSPACE_ROOT, 'public', 'mods');
  const layerSpecs: Array<{ id: string; override: string; csv: string; baseProfileId: ModProfileId }> = [
    {
      id: 'refined_power',
      override: path.join(OVERRIDES_DIR, 'refined_power.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
    {
      id: 'ficsitfarming',
      override: path.join(OVERRIDES_DIR, 'ficsitfarming.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
    {
      id: 'fluid_extras',
      override: path.join(OVERRIDES_DIR, 'fluid_extras.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
    {
      id: 'waste_shielding',
      override: path.join(OVERRIDES_DIR, 'waste_shielding.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
    {
      id: 'vanilla_greenhouse',
      override: path.join(OVERRIDES_DIR, 'vanilla_greenhouse.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
    {
      id: 'repan_oil',
      override: path.join(OVERRIDES_DIR, 'repan_oil.json'),
      csv: SOURCES.vanillaCsv,
      baseProfileId: 'vanilla',
    },
  ];
  const layerCatalog: Array<Omit<ModLayer, 'items' | 'machines' | 'recipes'>> = [];
  for (const spec of layerSpecs) {
    const override = JSON.parse(fs.readFileSync(spec.override, 'utf-8')) as ProfileOverrideFile;
    if (!override.modLayer) {
      throw new Error(`[etl] Mod layer override ${spec.override} is missing its "modLayer" metadata block`);
    }
    for (const compat of override.modLayer.compatibleBaseProfiles) {
      if (!specs.some((s) => s.id === compat)) {
        throw new Error(`[etl] Mod layer "${override.id}" lists unknown base profile "${compat}"`);
      }
    }
    const combined = buildProfile(
      spec.override,
      spec.csv,
      enUsMeta,
      iconCatalog,
      glossary,
      fantisExportIcons,
      { bucket: 'mods', skipWrite: true }
    );
    const base = JSON.parse(
      fs.readFileSync(path.join(PUBLIC_PROFILES_DIR, spec.baseProfileId, 'profile.json'), 'utf-8')
    ) as ModProfile;
    const layerDir = path.join(MODS_DIR, override.id);
    fs.mkdirSync(layerDir, { recursive: true });
    const keep = <T extends { id: string }>(all: Record<string, T>, baseAll: Record<string, T>) =>
      Object.fromEntries(Object.entries(all).filter(([id]) => !(id in baseAll)));
    const layer: ModLayer = {
      id: override.id,
      name: override.name,
      version: override.version,
      description: override.modLayer.description,
      color: override.modLayer.color,
      compatibleBaseProfiles: override.modLayer.compatibleBaseProfiles,
      items: keep(combined.items, base.items),
      machines: keep(combined.machines, base.machines),
      recipes: keep(combined.recipes, base.recipes),
    };
    // Prune icons written for base-profile records: a layer keeps only its own icons.
    const keepIcons = new Set(
      [...Object.values(layer.items), ...Object.values(layer.machines)].map((r) =>
        path.basename(r.icon)
      )
    );
    const iconsDir = path.join(layerDir, 'icons');
    if (fs.existsSync(iconsDir)) {
      for (const file of fs.readdirSync(iconsDir)) {
        if (!keepIcons.has(file)) fs.rmSync(path.join(iconsDir, file));
      }
    }
    fs.writeFileSync(path.join(layerDir, 'layer.json'), JSON.stringify(layer, null, 2), 'utf-8');
    const { items: _i, machines: _m, recipes: _r, ...summary } = layer;
    layerCatalog.push(summary);
    console.log(
      `✓ Built mod layer [${layer.id}] "${layer.name}": ${Object.keys(layer.items).length} items, ${Object.keys(layer.machines).length} machines, ${Object.keys(layer.recipes).length} recipes (delta over ${spec.baseProfileId}).`
    );
  }
  fs.mkdirSync(MODS_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(MODS_DIR, 'index.json'),
    JSON.stringify({ layers: layerCatalog }, null, 2),
    'utf-8'
  );
}

main();
