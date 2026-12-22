# Satisfactory Forge

A 100% client-side, multi-mod **Satisfactory 1.2+ Factory Modeler & Flow Simulator** built with React, TypeScript, XYFlow, Zustand, and HiGHS WASM running in a dedicated Web Worker.

**Live App:** https://drakkhis.github.io/Satisfactory-Forge/

## Supported Mod Profiles
Switch instantaneously between standalone mod profiles with zero UI branching (all recipes, machines, boilers, themes, logistics tiers, and bilingual aliases are normalized into a unified `ModProfile` schema at ETL time):

- **Vanilla 1.2** — Base Satisfactory 1.2 (`152` items, `22` machines, `282` recipes)
- **Satisfactory Plus (`SF+`)** — Standalone Satisfactory Plus (`342` items, `34` machines, `578` recipes)
- **PEP (Platform Expansion Program)** — Standalone PEP 1.1.5 (`165` items, `21` machines, `296` recipes)
- **FantisFactory** — Standalone FantisFactory with bilingual `[Vanilla]` search aliases and Steam/Mithril/Arcane Boilers (`157` items, `24` machines, `318` recipes)

## Additional Mods
Use the **Additional Mods** button next to the profile selector to toggle extra mod layers on or off for the active base profile. Layers are stored under `public/mods/<id>/layer.json`, built by the ETL from `etl/overrides/<id>.json`, and merged onto the base profile when the app loads. Each layer lists the base profiles it works with.

- **Refined Power** — Wind/Water/Solar/Hydro Dams, Modular Power steam boilers/turbines/generators, Micro & Modular Reactors, and Thorium/Deanium fuel chains (`23` items, `19` machines, `51` recipes). Works with Vanilla 1.2.
- **Ficsit Farming** — Dirt mining, Seed Extractor, Crop/Mycelia/Tree Plots, Composter, Cooking Hub and 10 crops (`34` items, `6` machines, `65` recipes). Works with Vanilla 1.2 and PEP; not offered on SF+, which has its own farming.
- **Fluid Extras** — Compact 50 m³/min Mini Water Extractor (3.5 MW) and smart A.I. Fluid Packer (`2` machines, `25` recipes). Works with Vanilla 1.2 and PEP.
- **Waste Shielding** — Lead refinement, nuclear waste shielding, bioremediation, and 35+ alternate recipes (`8` items, `43` recipes). Works with Vanilla 1.2 and PEP.
- **Vanilla Green House** — Automated Greenhouse for Leaves, Wood, Mycelia, Paleberry, Beryl Nut, and Bacon Agaric (`5` items, `1` machine, `8` recipes). Works with Vanilla 1.2 and PEP.
- **RePan - Oil** — 38 ContentLib alternate oil, petrochemical, and nuclear processing recipes (`38` recipes). Works with Vanilla 1.2 and PEP.

## Key Features
- **HiGHS WASM Flow Simulator (Web Worker):** Tarjan SCC decomposition, overclocking, Somersloop `2×` output / `4×` power scaling, variable MW ranges, power/boiler ledgers, and bounded iterative max-min splitter fairness.
- **Deadlock Inspector ("Why Is It Zero?"):** Detects cyclic loopback deadlocks (e.g. Alumina water loopback >50%), backed-up multi-output byproducts, starved inputs, and belt/pipe throughput overloads with **1-click Priority Merger / Overflow Sink fixes**.
- **First-Class Sub-Graphs (Outposts):** Group nodes into nested Sub-Graphs, double-click to drill down with breadcrumb navigation, and view rolled-up boundary rates, MW, and health on collapsed macro-nodes.
- **Auto-Expand Production Chain Wizard:** Stateless LP recipe-selection planner + Dagre auto-layout that drops fully wired chains (or wrapped Outpost Sub-Graphs) directly onto the canvas. Includes a **Power Setup** mode that sizes generators for a target MW (or the current factory demand) and plans the full fuel, water, and byproduct chain behind them.
- **Power Setup Planner:** Pick a generator recipe and a target MW. The wizard adds the generator bank plus its fuel chain, raw inputs, and overflow sinks. Fuel-free sources (geothermal, solar, wind, unfueled augmenters) drop only the generators. An estimated fuel-chain power use and net output are shown before inserting.
- **JSON Save/Load & Undo/Redo:** Portable factory documents tagged with `profileId` and schema version.

## Development
```bash
npm install
npm run dev      # Start local dev server
npm test         # Run all Vitest schema, solver, store, and E2E tests
npm run build    # Type-check and build static site into dist/
npm run etl      # Rebuild public/profiles/*/profile.json from local mod datasets
```
