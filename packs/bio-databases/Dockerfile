# bio-databases pack image — :prod worker + seeded database runbooks
# (PubChem/UniProt/OpenTargets/ChEMBL/UniChem/Ensembl/NCBI/GWAS/Monarch).
# The pack's nodes call the backend's bio_fetchers over HTTP — no conda
# env to bake, so this layer is data-only.
#
# Build via the shared script (packs/README.md has the full contract):
#   packs/build.sh bio-databases [--bump] [--push]
ARG BASE=sorcery-studio-worker:latest
FROM $BASE
COPY workspaces.json /opt/seed/workspaces.json
COPY nodes/ /opt/seed/nodes/
COPY data/ /opt/seed/bio-databases/
