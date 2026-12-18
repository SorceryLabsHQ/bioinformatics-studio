# Database lookup runbooks (`db-s*`)

41 Sorcery-format runbooks (`sorcery-runbook`, format v2, typed ports) for
querying biomedical databases. Each is a small node graph: an input data node
(drug names, gene/protein/phenotype query string, etc.) → one or more database
API lookup nodes → output. Used as a real-world corpus for runbook
recommendation experiments.

## Coverage by category

- **Small molecules / chemistry** — PubChem properties, UniChem cross-reference, ChEMBL search/get (`db-s01`, `db-s04`, `db-s05`)
- **Genes / proteins** — UniProt gene entries, Ensembl symbol→sequence, NCBI Gene search/fetch (`db-s02`, `db-s06`, `db-s07`)
- **Structures** — PDB search and structure lookup/comparison (`db-s11`, `db-s0935`–`db-s0938`)
- **Disease & variants** — Monarch phenotype associations, GWAS trait–gene, disease–gene association lookups, variant lookups in population/clinical databases (`db-s08`, `db-s09`, `db-s0923`–`db-s0924`, `db-s0951`–`db-s0955`)
- **Drugs / safety** — drug label & safety information retrieval, Open Targets associations (`db-s03`, `db-s0946`–`db-s0950`)
- **Pathways & expression** — pathway enrichment lookups, gene expression atlas (`db-s0940`–`db-s0945`, `db-s0956`–`db-s0960`)
- **Literature** — PubMed search/summaries, literature evidence retrieval (`db-s0931`–`db-s0932`, `db-s10`)
