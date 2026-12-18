# RDKit Runbook Index — what each is for & how common the workflow is in practice

Workspace: `runbook/rdkit/` — 45 runbooks (15 short / 15 medium / 15 long), 189 nodes total.

**Frequency scale** — how often the underlying task shows up in real medicinal-chem / computational-chem day-to-day:
★★★ = near-daily routine · ★★ = regular, project-level · ★ = occasional / niche

## Short — single-purpose utilities (2 nodes each)

| Runbook | What it does | Real-life frequency | Typical use |
|---|---|---|---|
| `rd-s01-library-reformat` | Read SMILES library → write SDF | ★★★ | Every project start; converting vendor/corporate decks between formats |
| `rd-s02-compound-profile` | SMILES → descriptors (MW, logP, TPSA, HBD/HBA…) | ★★★ | First look at any new compound or series |
| `rd-s03-qed-check` | QED drug-likeness score | ★★★ | Quick triage of hits and proposed analogs |
| `rd-s04-pains-screen` | Filter-catalog (PAINS etc.) screen | ★★★ | Standard gate before believing any hit |
| `rd-s05-tautomer-scan` | Enumerate tautomers | ★★★ | Before docking, registration, or SAR claims |
| `rd-s06-stereo-expand` | Enumerate stereoisomers | ★★ | Handling unspecified stereocenters in decks & virtual libraries |
| `rd-s07-format-convert` | Convert molecule format (SMILES/MolBlock/SDF…) | ★★★ | Constant glue work between tools |
| `rd-s08-structure-draw` | Depict molecule to image | ★★ | Figures for reports, ELNs, decks |
| `rd-s09-gasteiger-charges` | Gasteiger partial charges | ★ | Quick electrostatics sanity checks; largely superseded by QM/RESP in production |
| `rd-s10-hydrogen-handling` | Add / remove explicit Hs | ★★★ | Routine prep before 3D work, hashing, or substructure matching |
| `rd-s11-desc-fingerprint` | Descriptors + Morgan ECFP4 fingerprint (aspirin) | ★★★ | Paired 1D/2D profile of a single compound |
| `rd-s12-qed-3d-shape` | QED + 3D shape descriptors (caffeine) | ★★ | Drug-likeness plus shape sanity in one pass |
| `rd-s13-tautomer-stereo` | Tautomer enum (ibuprofen) + stereo enum (naproxen) | ★★★ | The two standard enumeration checks side by side |
| `rd-s14-scaffold-fragment` | Murcko scaffold (diclofenac) + RECAP fragments (aspirin) | ★★ | Scaffold extraction and fragmentation utilities paired |
| `rd-s15-conformer-chiral-fp` | ETKDG conformer (ibuprofen) + chiral Morgan FP (diclofenac) | ★★ | 3D generation and chirality-aware hashing |

## Medium — focused analysis tasks (3–5 nodes)

| Runbook | What it does | Real-life frequency | Typical use |
|---|---|---|---|
| `rd-m01-library-clustering` | Read library → cluster (Butina) → grid | ★★★ | Library triage, picking diverse subsets, spotting series |
| `rd-m02-analog-finder` | Similarity search vs a query + fingerprints | ★★★ | Nearest-neighbor lookup around a hit — core med-chem reflex |
| `rd-m03-conformer-export-reload` | Generate conformer → export → re-read → cluster | ★★ | Round-trip QC of 3D artifacts before downstream docking/shape work |
| `rd-m04-scaffold-scan` | Murcko scaffolds + substructure scan of a series | ★★★ | Series classification, scaffold hopping prep |
| `rd-m05-amide-coupling` | Reaction SMARTS run (amide coupling) + product QC | ★★ | Enumerating make-on-demand analog sets — very common in med-chem |
| `rd-m06-salt-standardize` | Salt stripping / standardization + hash | ★★★ | Deduplication & registration hygiene; every curated dataset needs it |
| `rd-m07-brics-elaboration` | BRICS fragment → rebuild | ★★ | Fragment-based lead generation, library design |
| `rd-m08-series-mcs` | Maximum common substructure of a series | ★★ | Defining the series core for R-group analysis |
| `rd-m09-similarity-map` | Similarity matrix over library + grid | ★★ | Visualizing library structure-space before selection |
| `rd-m10-shape-profile` | Conformer + 3D descriptors + viewer spec | ★★ | Shape/property profiling ahead of shape-screening |
| `rd-m11-fragment-rebuild` | RECAP fragment → BRICS rebuild chain (benzamide) | ★★ | Synthon extraction and recombination on a single seed |
| `rd-m12-property-panel` | Descriptors + QED + Murcko for one compound (diclofenac) | ★★★ | The standard one-compound property panel |
| `rd-m13-tautomer-desc-panel` | Tautomer enum (caffeine) + descriptor battery (theophylline) | ★★ | Tautomer behavior next to static properties |
| `rd-m14-stereo-fp-panel` | Stereo enum (naproxen) + Morgan FP (ibuprofen) | ★★ | Stereo handling paired with fingerprint hashing |
| `rd-m15-mcs-pair` | MCS of benzamide vs 4-fluorobenzamide (via pair adapter) | ★★ | Two-molecule core comparison |

## Long — multi-step pipelines (6–7 nodes)

| Runbook | What it does | Real-life frequency | Typical use |
|---|---|---|---|
| `rd-l01-virtual-triage` | Read → similarity search → descriptors → QED → grid → SDF | ★★★ | The canonical hit-triage funnel on any new screening deck |
| `rd-l02-salt-to-parent` | Standardize → hash → descriptors → Murcko → depict | ★★★ | Full standardization pass — first step of nearly every curation pipeline |
| `rd-l03-hit-expansion` | Fragment → BRICS rebuild → substructure filter → similarity → grid | ★★ | Expanding a hit into an analog set |
| `rd-l04-3d-alignment` | Conformers → 3D descriptors → align → viewer → re-read | ★★ | Shape/pose comparison vs a reference; note: needs identical heavy-atom+H skeletons (rdMolAlign.GetBestRMS) |
| `rd-l05-tautomer-profile` | Enumerate tautomers → standardize → descriptors → QED → Murcko | ★★ | Tautomer-aware profiling of ionizable/tautomer-prone series |
| `rd-l06-sar-prep` | Read series → substructure → MCS → Murcko → similarity → grid | ★★★ | Preparing a series for SAR tables and R-group analysis |
| `rd-l07-filter-triage` | Read → similarity → filter catalogs → QED → SDF | ★★★ | Triage with PAINS/reactive/aggregator filters — standard hit-list hygiene |
| `rd-l08-3d-qc-chain` | Conformer → 3D descriptors → viewer → re-read → depict | ★★ | QC chain validating 3D generation round-trips |
| `rd-l09-synthesis-qc` | Run reaction → substructure check → descriptors → depict → SDF | ★★ | Pre-synthesis sanity check of a proposed product |
| `rd-l10-diversity-report` | Read → cluster → similarity matrix → grid → SDF | ★★★ | Diversity analysis & representative selection for any library |
| `rd-l11-multi-ligand-panel` | Descriptors/QED/FP/scaffold across three ligands | ★★★ | Multi-compound profiling in one pass |
| `rd-l12-fragment-expansion` | Fragment → BRICS rebuild + Murcko bookkeeping | ★★ | Hit expansion with series-core tracking |
| `rd-l13-cluster-library` | library.smi → adapter → Butina clustering | ★★★ | Direct file-to-cluster diversity pass |
| `rd-l14-enum-shape-panel` | Tautomer + stereo + 3D shape across three ligands | ★★ | Enumeration and shape profiling combined |
| `rd-l15-fragment-cluster` | Fragment → BRICS rebuild → cluster products | ★★ | Expanded library organized into series |

## Summary

- **Most common in real life:** library reformatting/standardization, descriptor profiling, QED/PAINS triage, similarity search, clustering/diversity, tautomer handling — the short set plus l01/l02/l06/l07/l10/l11/l13 mirror the daily med-chem toolkit.
- **Project-level:** reaction enumeration, BRICS expansion, MCS/scaffold analysis, 3D alignment & conformer QC.
- **Niche:** Gasteiger charges (mostly legacy), structure drawing as a standalone step.
- The short→medium→long layering is itself realistic: utilities compose into focused analyses, which compose into triage/curation pipelines.
- The s11–s15 / m11–m15 / l11–l15 batch (added later) favors explicit input nodes wired per consumer — separate literal inputs rather than shared hubs.

*Known run issues on record: `rd-l04` alignment fails when ref/probe skeletons differ (GetBestRMS substructure match); `rd-l10` grid node needs its output directory to exist.*
