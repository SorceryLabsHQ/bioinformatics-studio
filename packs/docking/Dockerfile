# docking pack image — :prod worker + docking-biostudio conda env
# (vina/meeko/openbabel/prody/prolif — mirrors install.sh PKGS) +
# the docking runbook corpus + node pack. Nodes conda-activate the
# env themselves; the python pin covers python-language nodes.
# Build: packs/build.sh docking [--bump] [--push]   (packs/README.md)
ARG BASE=sorcery-studio-worker:latest
FROM $BASE
RUN conda create -y -n docking-biostudio -c conda-forge \
      vina "meeko>=0.8" rdkit openbabel "prody>=2.5" prolif \
      pandas matplotlib ipython \
    && conda clean -afy
COPY workspaces.json /opt/seed/workspaces.json
COPY nodes/ /opt/seed/nodes/
COPY data/ /opt/seed/docking/
