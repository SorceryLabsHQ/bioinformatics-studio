/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* molecular structure formats the NGL viewer can load — attachment
 *  ext → ngl loader ext. The backend extractor treats these as plain
 *  text; the viewer is what makes them visual. */
const MOL_EXTS: Record<string, string> = {
  ".pdb": "pdb",
  ".ent": "pdb",
  ".cif": "cif",
  ".mmcif": "cif",
  ".mol2": "mol2",
  ".mol": "sdf",
  ".sdf": "sdf",
  ".xyz": "xyz",
  ".gro": "gro",
}

export function molExtFor(name: string): string | null {
  const i = name.lastIndexOf(".")
  return i >= 0 ? (MOL_EXTS[name.slice(i).toLowerCase()] ?? null) : null
}
