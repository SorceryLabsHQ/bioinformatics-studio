# RDKit→DiffDock Runbook Index — what each is for

Workspace: `runbook/rdkit-docking/` — 24 runbooks (10 short / 9 medium / 8 long, incl. 3 `sv` variants).

RDKit handles ligand prep/property work (`sorcerylab/rdkit` pack); DiffDock handles pose prediction (`packdev/diffdock` pack). The combo variants wire a real RDKit→DiffDock data edge: `Convert Molecule Format` → `DiffDock: Predict Pose` (`ligand_description`), then `Confidence Ranking` and (medium/long) `PoseBusters` on `top_pose`.

All DiffDock predict nodes are set to CPU smoke mode (`require_gpu:false`, `dry_run:true`) — flip those params to run real inference.

## Short — prep + single dock

| Runbook | What it does |
|---|---|
| `rdk-dk-s01-qed-gate` | QED gate before docking (pre-existing) |
| `rdk-dk-s02-standardize-prepare` | Standardize + prepare ligand (pre-existing) |
| `rdk-dk-s03-tautomer-prepare` | Tautomer-aware ligand prep (pre-existing) |
| `rdk-dk-s04-descriptor-prepare` | Descriptor prep for docking inputs (pre-existing) |
| `rdk-dk-s05-smiles-to-dock` | SMILES → Convert → Predict → Rank (aspirin, 6lu7) |
| `rdk-dk-s06-desc-dock` | Descriptors + convert→predict→rank (diclofenac) |
| `rdk-dk-s07-qed-dock` | QED + convert→predict→rank (caffeine) |
| `rdk-dk-s08-conformer-dock` | ETKDG conformer → molblock → convert → predict → rank (ibuprofen) |
| `rdk-dk-s09-tautomer-dock` | Tautomer enum → canonical tautomer → predict → rank (ibuprofen) |
| `rdk-dk-sv01-smiles-to-dock` | SMILES→dock variant (pre-existing) |

## Medium — property branch + dock + PoseBusters

| Runbook | What it does |
|---|---|
| `rdk-dk-m01-triage-dock` | Triage then dock (pre-existing) |
| `rdk-dk-m02-conformer-dock` | Conformer then dock (pre-existing) |
| `rdk-dk-m03-pose-descriptors` | Descriptors on docked poses (pre-existing) |
| `rdk-dk-m04-desc-dock-pb` | Descriptors + predict→rank→PoseBusters (diclofenac) |
| `rdk-dk-m05-qed-dock-pb` | QED + predict→rank→PoseBusters (caffeine) |
| `rdk-dk-m06-tautomer-dock-pb` | Tautomer enum + predict→rank→PoseBusters (ibuprofen) |
| `rdk-dk-m07-stereo-dock-pb` | Stereo enum → first-isomer adapter → predict→rank→PoseBusters (naproxen) |
| `rdk-dk-m08-conformer-dock-pb` | Conformer → molblock → predict→rank→PoseBusters (ibuprofen) |
| `rdk-dk-sv02-std-screen` | Standardize + screen variant (pre-existing) |

## Long — multi-step prep chains into docking

| Runbook | What it does |
|---|---|
| `rdk-dk-l01-virtual-screen` | Virtual screening flow (pre-existing) |
| `rdk-dk-l02-sar-dock` | SAR-series docking (pre-existing) |
| `rdk-dk-l03-expansion-dock` | Hit expansion then dock (pre-existing) |
| `rdk-dk-l04-expansion-dock-pb` | RECAP fragment → BRICS rebuild → first product → predict→rank→PoseBusters (benzamide seed) |
| `rdk-dk-l05-tautomer-panel-dock` | Tautomer + QED + descriptors → predict→rank→PoseBusters (ibuprofen) |
| `rdk-dk-l06-stereo-panel-dock` | Stereo + descriptors + QED → predict→rank→PoseBusters (naproxen) |
| `rdk-dk-l07-fragment-cluster-dock` | Fragment → rebuild → cluster + first product → predict→rank→PoseBusters (aspirin seed) |
| `rdk-dk-l08-library-cluster-dock` | library.smi → adapter → cluster + representative → predict→rank→PoseBusters |
| `rdk-dk-sv03-std-conf-prep` | Standardize + conformer prep variant (pre-existing) |

## Notes

- Outputs land under `data/rdkit-docking-dataset/outputs/<variant-id>/` (`ranked.csv`, `rank_summary.json`, `posebusters_report.csv`, `posebusters_summary.json`).
- List→scalar handoffs (stereoisomer/product lists → single dock ligand) go through small adapter script nodes; file→list handoffs (.smi) likewise.
- Receptor for all new variants: `data/docking-dataset/inputs/receptors/6lu7_protein.pdb` (Mpro).
