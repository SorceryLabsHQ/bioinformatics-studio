# rdkit pack image — :prod worker + rdkit-biostudio conda env + the
# rdkit runbook corpus + node pack. The env lands in /opt/conda/envs at
# build; the entrypoint copies it onto /data/conda-envs on first boot.
# Build: packs/build.sh rdkit [--bump] [--push]   (packs/README.md)
ARG BASE=sorcery-studio-worker:latest
FROM $BASE
RUN conda create -y -n rdkit-biostudio -c conda-forge python=3.12 rdkit \
    && conda clean -afy
COPY workspaces.json /opt/seed/workspaces.json
COPY nodes/ /opt/seed/nodes/
COPY data/ /opt/seed/rdkit/
