# Copyright 2026 Sorcery Labs, Inc.
# SPDX-License-Identifier: Apache-2.0

"""ProLIF protein–ligand fingerprint → annotation payload for the NGL viewer.

Shared by the `sys:view:ngl` supervisor path (auto-annotations when the
wired structures carry a ligand). Runs in whatever python the node's env
points at — needs rdkit + prolif installed there.

CLI:  prolif_runtime.py <protein> <ligand|-> <resname|-> <smiles|-> <out.json>
  protein    — PDB/CIF/GRO structure file (or the complex PDB when using
               a resname)
  ligand     — ligand structure file, or "-" when extracting by resname
  resname    — HETATM resname inside the protein file ("-" = none)
  smiles     — bond-order template for pdbqt/bond-orderless ligands
  out.json   — {"rows": [...], "network": {...}} the viewer renders

Workspace-relative inputs resolve against SORCERY_WS_ROOT.
"""

from __future__ import annotations

import json
import math
import os
import re
import sys
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")

_LIGAND_EXTS = {"sdf", "mol", "mol2", "pdbqt", "pdb", "ent", "gro"}

ITYPE_COLOR = {
    "Hydrophobic": "#69d169",
    "HBAcceptor": "#5fa8d3", "HBDonor": "#5fa8d3",
    "PiStacking": "#b46ee6", "EdgeToFace": "#b46ee6",
    "PiCation": "#e67a7a", "CationPi": "#e67a7a",
    "Cationic": "#e67a7a", "Anionic": "#e67a7a",
    "VdWContact": "#9ab59a",
    "XBAcceptor": "#9bb7d4", "XBDonor": "#9bb7d4",
}
RES_CLASS = {
    "Acidic":    ("#e67a7a", {"ASP", "GLU"}),
    "Basic":     ("#4db6ac", {"LYS", "ARG"}),
    "Aliphatic": ("#69d169", {"ALA", "ILE", "LEU", "VAL", "GLY", "PRO"}),
    "Aromatic":  ("#b46ee6", {"PHE", "TYR", "TRP", "HIS"}),
    "Polar":     ("#5fa8d3", {"SER", "THR", "ASN", "GLN"}),
    "Sulfur":    ("#c8b432", {"CYS", "MET"}),
}
WEIGHT = {"PiStacking": 4, "HBDonor": 4, "HBAcceptor": 4, "PiCation": 4,
          "CationPi": 4, "Cationic": 4, "Anionic": 4, "Hydrophobic": 2,
          "VdWContact": 1}


def _res_color(label: str) -> str:
    for color, names in RES_CLASS.values():
        if label[:3].upper() in names:
            return color
    return "#888888"


def _resolve(path: str) -> str:
    """Absolute paths pass through; relative ones try SORCERY_WS_ROOT
    first (file ports carry workspace-relative strings), then cwd."""
    p = Path(path)
    if p.is_absolute():
        return str(p)
    root = os.environ.get("SORCERY_WS_ROOT", "")
    if root and (Path(root) / p).exists():
        return str(Path(root) / p)
    return str(p)


def _sniff(path: str) -> str:
    """Artifact store paths are extensionless — sniff content, then
    fall back to the extension."""
    try:
        head = Path(path).read_bytes()[:4096].decode("utf8", "replace")
    except OSError:
        head = ""
    if "@<TRIPOS>MOLECULE" in head:
        return "mol2"
    if re.search(r"^(ROOT|BRANCH|TORSDOF|REMARK VINA)", head, re.M):
        return "pdbqt"
    if "$$$$" in head:
        return "sdf"
    if re.search(r"^(ATOM  |HETATM|MODEL|HEADER|TITLE)", head, re.M):
        return "pdb"
    if "V2000" in head or "V3000" in head:
        return "mol"
    if re.match(r"^\s*\w.*\n\s*\d+\s*$", head):  # gro: title + atom count
        return "gro"
    ext = Path(path).suffix.lower().lstrip(".")
    return ext or "pdb"


def _assign_bonds(mol, smiles: str = ""):
    """Bond-orderless formats (pdb/pdbqt/resname-extracted) need orders
    before ProLIF will fingerprint them. A SMILES template wins; else
    DetermineBonds under a few charge hypotheses — charged ligands fail
    at charge=0 (P69 needed +3)."""
    from rdkit import Chem
    from rdkit.Chem import rdDetermineBonds

    if smiles:
        tpl = Chem.MolFromSmiles(smiles)
        if tpl is None:
            raise ValueError(f"unparseable SMILES template: {smiles!r}")
        out = Chem.AssignBondOrdersFromTemplate(tpl, mol)
        if out is not None:
            return out
    for q in (0, 1, -1, 2, -2, 3, -3):
        probe = Chem.Mol(mol)
        try:
            rdDetermineBonds.DetermineBonds(probe, charge=q)
            return probe
        except Exception:
            continue
    raise ValueError("could not assign bond orders — pass a SMILES template")


def _load_ligand(path: str, smiles: str = ""):
    from rdkit import Chem

    path = _resolve(path)
    fmt = _sniff(path)
    mol = None
    if fmt == "sdf":
        for m in Chem.SDMolSupplier(path, sanitize=False, removeHs=False):
            if m is not None:
                mol = m
                break
    elif fmt == "mol2":
        mol = Chem.MolFromMol2File(path, sanitize=False, removeHs=False)
    elif fmt == "mol":
        mol = Chem.MolFromMolFile(path, sanitize=False, removeHs=False)
    elif fmt == "pdbqt":
        # keep only the ATOM/HETATM records — ROOT/BRANCH/TORSDOF aren't PDB
        pdb = "\n".join(l for l in Path(path).read_text().splitlines()
                        if l.startswith(("ATOM", "HETATM", "CONECT", "END")))
        mol = Chem.MolFromPDBBlock(pdb, sanitize=False, removeHs=False)
    elif fmt in ("pdb", "ent"):
        mol = Chem.MolFromPDBFile(path, sanitize=False, removeHs=False)
    if mol is None:
        raise ValueError(f"couldn't load ligand ({fmt}): {path}")
    if fmt in ("pdb", "ent", "pdbqt") or smiles:
        mol = _assign_bonds(mol, smiles)
    else:
        try:
            mol.UpdatePropertyCache(strict=False)
            Chem.SanitizeMol(mol)
        except Exception:
            mol = _assign_bonds(mol, smiles)
    return mol


def _extract_resname(protein_path: str, resname: str, smiles: str = ""):
    """Pull a HETATM ligand out of the protein file itself — the
    docked-complex-PDB case. When the resname occurs several times
    (multiple chains/copies), the largest single instance wins —
    merging copies would stitch two molecules into one."""
    from rdkit import Chem

    protein_path = _resolve(protein_path)
    resname = resname.strip().upper()
    groups: dict[tuple[str, str, str], list[str]] = {}
    for l in Path(protein_path).read_text().splitlines():
        if l.startswith("HETATM") and l[17:20].strip().upper() == resname:
            key = (l[21:22].strip(), l[22:26].strip(), l[26:27].strip())
            groups.setdefault(key, []).append(l)
    if not groups:
        raise ValueError(f"no HETATM residue {resname!r} in {protein_path}")
    lines = max(groups.values(), key=len)
    mol = Chem.MolFromPDBBlock("\n".join(lines) + "\nEND\n",
                               sanitize=False, removeHs=False)
    if mol is None:
        raise ValueError(f"RDKit couldn't parse residue {resname!r}")
    return _assign_bonds(mol, smiles)


def _load_protein(path: str):
    from rdkit import Chem

    path = _resolve(path)
    fmt = _sniff(path)
    if fmt == "gro":
        mol = Chem.MolFromGroFile(path, sanitize=False, removeHs=True)
    elif fmt in ("cif", "mmcif"):
        mol = Chem.MolFromMMCIFFile(path, sanitize=False, removeHs=True) \
            if hasattr(Chem, "MolFromMMCIFFile") else None
        if mol is None:
            mol = Chem.MolFromPDBFile(path, sanitize=False, removeHs=True)
    else:
        mol = Chem.MolFromPDBFile(path, sanitize=False, removeHs=True)
    if mol is None:
        raise ValueError(f"couldn't load protein: {path}")
    return mol


# ------------------------------------------------------------- fingerprint

def _fingerprint(protein_path: str, ligand_mol):
    import prolif
    from rdkit import Chem

    pmol = _load_protein(protein_path)
    prot = prolif.Molecule(pmol)
    poses = [prolif.Molecule(ligand_mol)]
    near = prolif.get_residues_near_ligand(poses[0], prot)
    fp = prolif.Fingerprint()
    fp.run_from_iterable(poses, prot, residues=near)

    lig_conf = Chem.Mol(poses[0]).GetConformer()
    prot_conf = pmol.GetConformer()

    def xyz(conf, idx):
        try:
            p = conf.GetAtomPosition(int(idx))
            return [round(p.x, 2), round(p.y, 2), round(p.z, 2)]
        except Exception:
            return None

    rows = []
    by_res = {}
    for frame_ifp in fp.ifp.values():
        for pair, ifp in frame_ifp.items():
            res = pair[1]
            label = f"{res.name}{res.number}{res.chain or ''}"
            for itype, entries in ifp.items():
                for e in entries:
                    la = list(e["indices"]["ligand"])
                    pa = list(e["indices"]["protein"])
                    row = {
                        "residue": label,
                        "type": itype,
                        "sele": (f"{res.number}:{res.chain}" if res.chain
                                 else str(res.number)),
                        "distance": round(float(e.get("distance", 0.0)), 2),
                        "ligand_atoms": la,
                        "protein_atoms": pa,
                    }
                    lx = xyz(lig_conf, la[0]) if la else None
                    px = xyz(prot_conf, pa[0]) if pa else None
                    if lx:
                        row["ligand_xyz"] = lx
                    if px:
                        row["protein_xyz"] = px
                    rows.append(row)
                    by_res.setdefault(label, []).append(row)
        break  # first pose only
    return poses[0], rows, by_res


# ---------------------------------------------------------------- 2D layout

def _network(ligand_mol, rows, by_res):
    """RDKit depiction + badge/link layout as structured data — the
    React side renders it (badges draggable, lines follow)."""
    from rdkit import Chem
    from rdkit.Chem import rdDepictor
    from rdkit.Chem.Draw import rdMolDraw2D

    lig = Chem.Mol(ligand_mol)
    for a in lig.GetAtoms():
        a.SetIntProp("_pose_idx", a.GetIdx())
    dmol = Chem.RemoveHs(lig)
    rdDepictor.Compute2DCoords(dmol)

    W = H = 700
    drawer = rdMolDraw2D.MolDraw2DSVG(W, H)
    drawer.DrawMolecule(dmol)
    drawer.FinishDrawing()
    mol_svg = drawer.GetDrawingText()

    # ProLIF indexes the explicit-H pose; the drawing drops Hs — reroute
    # H contacts to their bonded heavy atom (what LigNetwork does)
    pose2draw = {a.GetIntProp("_pose_idx"): a.GetIdx()
                 for a in dmol.GetAtoms()}
    heavy_of = {}
    for a in lig.GetAtoms():
        i = a.GetIdx()
        if i in pose2draw:
            heavy_of[i] = pose2draw[i]
            continue
        for nb in a.GetNeighbors():
            if nb.GetIdx() in pose2draw:
                heavy_of[i] = pose2draw[nb.GetIdx()]
                break
    xy = {i: (drawer.GetDrawCoords(i).x, drawer.GetDrawCoords(i).y)
          for i in range(dmol.GetNumAtoms())}
    cx = sum(p[0] for p in xy.values()) / len(xy)
    cy = sum(p[1] for p in xy.values()) / len(xy)

    # badge ellipse — natural angle per contacted-atom centroid, pushed
    # apart only on collision, angular order preserved (no line crossing)
    items = []
    for resid, hits in by_res.items():
        lig_idx = sorted({heavy_of[j] for h in hits for j in h["ligand_atoms"]
                          if j in heavy_of})
        if lig_idx:
            ax0 = sum(xy[j][0] for j in lig_idx) / len(lig_idx)
            ay0 = sum(xy[j][1] for j in lig_idx) / len(lig_idx)
            items.append((math.atan2(ay0 - cy, ax0 - cx), resid))
    items.sort()

    ex = max(abs(x - cx) for x, y in xy.values())
    ey = max(abs(y - cy) for x, y in xy.values())
    RX, RY = ex + 140, ey + 120
    n = len(items)
    MIN_GAP = 0.42

    base = items[0][0]
    angs = [t - base for t, _ in items]
    out = []
    for t in angs:
        out.append(t if not out else max(t, out[-1] + MIN_GAP))
    if n < 2 or out[-1] - out[0] > 2 * math.pi - MIN_GAP:
        out = [2 * math.pi * k / n for k in range(n)]
    else:
        out = [a - (out[0] + out[-1] - angs[0] - angs[-1]) / 2 for a in out]
    pos = {resid: (cx + RX * math.cos(a + base), cy + RY * math.sin(a + base))
           for (_, resid), a in zip(items, out)}

    links, badges, rings = [], [], []
    for _, resid in items:
        bx, by = pos[resid]
        hits = by_res[resid]
        strong = [h for h in hits if WEIGHT.get(h["type"], 1) > 1]
        seen = set()
        for h in strong or hits:
            col = ITYPE_COLOR.get(h["type"], "#999999")
            for j in h["ligand_atoms"]:
                if j not in heavy_of or (h["type"], heavy_of[j]) in seen:
                    continue
                seen.add((h["type"], heavy_of[j]))
                ax_, ay_ = xy[heavy_of[j]]
                links.append({"res": resid, "x1": round(ax_, 1),
                              "y1": round(ay_, 1), "x2": round(bx, 1),
                              "y2": round(by, 1), "color": col})
                rings.append({"res": resid, "cx": round(ax_, 1),
                              "cy": round(ay_, 1), "color": col})
        w = 14 + 9.2 * len(resid)
        badges.append({"res": resid, "x": round(bx, 1), "y": round(by, 1),
                       "w": round(w), "color": _res_color(resid)})

    PAD, LEGH = 55, 110
    vx, vy = cx - RX - PAD, cy - RY - PAD
    VW, VH = 2 * (RX + PAD), 2 * (RY + PAD) + LEGH

    # legend — residue classes present, then the strong interaction types
    leg_res, lx_, ly_ = [], vx + 14, vy + VH - LEGH + 30
    for name, (col, _) in RES_CLASS.items():
        if any(_res_color(r) == col for r in by_res):
            w = 16 + 8.4 * len(name)
            leg_res.append({"name": name, "color": col,
                            "x": round(lx_), "y": round(ly_), "w": round(w)})
            lx_ += w + 14
    ly_ += 36
    lx_ = vx + 14
    leg_types = []
    for t in dict.fromkeys(r["type"] for r in rows
                           if WEIGHT.get(r["type"], 1) > 1):
        col = ITYPE_COLOR.get(t, "#999999")
        leg_types.append({"name": t, "color": col,
                          "x": round(lx_), "y": round(ly_)})
        lx_ += 32 + 7.4 * len(t) + 22

    info = {}
    for resid, hits in by_res.items():
        m = re.match(r"([A-Z]+)(\d+)([A-Z]?)$", resid)
        num, chain = (m.group(2), m.group(3)) if m else (resid, "")
        info[resid] = {
            "sele": f"{num}:{chain}" if chain else num,
            "contacts": [[h["type"], h["distance"]] for h in hits],
        }

    return {
        "mol_svg": mol_svg, "mol_w": W, "mol_h": H,
        "viewBox": [round(vx), round(vy), round(VW), round(VH)],
        "badges": badges, "links": links, "rings": rings,
        "legend": {"residues": leg_res, "types": leg_types},
        "info": info,
    }


# -------------------------------------------------------------------- entry

def run(protein: str, ligand: str = "", resname: str = "",
        smiles: str = "") -> dict:
    """Full pipeline → {"rows", "network"} — what spec.annotations carries."""
    if resname:
        lig_mol = _extract_resname(protein, resname, smiles)
    else:
        lig_mol = _load_ligand(ligand, smiles)
    pose, rows, by_res = _fingerprint(protein, lig_mol)
    if not rows:
        return {"rows": [], "network": None}
    return {"rows": rows,
            "network": _network(pose, rows, by_res)}


def main(argv: list[str]) -> int:
    protein, ligand, resname, smiles, out = argv[1:6]
    none = lambda s: "" if s in ("", "-") else s
    try:
        payload = run(protein, none(ligand), none(resname), none(smiles))
    except Exception as e:
        print(f"prolif_runtime: {e}", file=sys.stderr)
        return 3
    Path(out).write_text(json.dumps(payload))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
