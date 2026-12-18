# Skills — depth loaded on demand

Domain depth lives in skills, **not** in the system prompt. Each skill
is a markdown playbook loaded through the skill mechanism when a task
matches; the system prompt only carries the *index* (name + one-line
description, verbose-form), so the model knows what exists.

## Format

```md
---
name: gene-sequence-retrieval
description: Gene/mRNA/protein sequence lookup — accession-first resolution, ID verification, multi-db fallback
when: sequence retrieval by gene name or accession; NCBI/Ensembl/UniProt sequence work
---

(the step-by-step playbook — procedures like the accession-first TP53
flow go here, cut down to substance)
```

Frontmatter keys: `name`, `description` (what it teaches), `when`
(what triggers loading it). The body is the playbook itself.

## Planned seed skills

| Skill | Coverage |
|---|---|
| `gene-sequence-retrieval` | accession-first sequence retrieval, verify-before-save |
| `rnaseq-qc-pipeline` | RNA-seq workflow — QC gates before DE |
| `pubmed-literature` | literature search + evidence-tagged result formatting |
| `proteomics`, `epigenomics`, `docking` | breadth beyond sequence lookups |

The point of the split: proteomics/drug-discovery depth lands here
**without** inflating the core prompt.
