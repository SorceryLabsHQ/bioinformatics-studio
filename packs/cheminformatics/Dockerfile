# cheminformatics pack — one image carrying the whole drug-discovery
# toolset: rdkit + docking + qsar node packs (each pinned to its
# own baked conda env via spec env.python) and the flattened runbook
# corpora as seeded workspace folders.
#
# Base is the LOCAL docking image (contributes the docking-biostudio env);
# /opt/seed is wiped and re-laid flat so nothing stale survives from it.
# Switch FROM to the ECR URI when pushing.
FROM sorcery-worker:docking

RUN rm -rf /opt/seed

# qsar-biostudio — mirrors qsar/install.sh PKGS
RUN conda create -y -n qsar-biostudio -c conda-forge \
      rdkit scikit-learn pandas matplotlib numpy \
    && conda clean -afy

# rdkit-biostudio — mirrors rdkit/install.sh
RUN conda create -y -n rdkit-biostudio -c conda-forge \
      python=3.12 rdkit \
    && conda clean -afy

COPY workspaces.json /opt/seed/workspaces.json
COPY data/ /opt/seed/
COPY nodes/ /opt/seed/nodes/
