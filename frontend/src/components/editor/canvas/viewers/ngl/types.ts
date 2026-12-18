/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { SiteSurface } from "./interactions"
import type { Look } from "./look"
import type { MeasureKind } from "./measure"

/* Shared shapes for the NGL viewer. The scene itself lives in NGL
 * objects (components / representations) held by ViewerItem; the UI
 * components read those items and call back through NglController —
 * they never touch the stage directly. */

export interface NGLStructureEntry {
  /* source — exactly one should be set:
   *   file_url   fetchable URL (rcsb link, pre-registered, …)
   *   file_path  workspace-relative path, served via the files API
   *   pdb_id     pulled straight from RCSB */
  file_url?: string; file_path?: string; pdb_id?: string
  /** explicit loader format — "auto"/absent sniffs it off the source */
  file_type?: string
  name?: string
  /* scene defaults */
  representation?: string; color_scheme?: string
  /** extra addRepresentation params — sit above the look's material */
  options?: { [k: string]: unknown }

  /* — display state — written by snapshot captures (send-to-notebook)
   * so a spec replays the view the user had, not just the file — */
  /** hidden at load */
  visible?: boolean
  /** binding-site pocket view on at load */
  sites_on?: boolean
  /** ligand sele the pocket scopes to (e.g. "501:A"); "" = all */
  site_compound?: string
  /** INTERACTIONS keys enabled in the pocket; absent → default set */
  site_types?: string[]
  /** pocket surface — hydrophobicity tint, gold fill, or hidden */
  site_surface?: SiteSurface
  /** isolate/hide filter applied to mainRepr (sequence dock) */
  filter_sele?: string
  /** force the auto preset on/off at load — `true` keeps the extras
   *  even beside an explicit `representation` (backend specs always
   *  carry one); absent → on only when no representation is named */
  auto_preset?: boolean
  /** snapshot captures record whether the auto extras were on screen —
   *  a merged saved entry always has a representation, which would
   *  otherwise flip the preset off */
  auto_extras?: boolean
  /** biomolDict key — "AU", "BU1", …; invalid → AU */
  assembly?: string
  /** ProLIF role hint — "auto" classifies by file type, "protein" /
   *  "ligand" force it for the fingerprint */
  role?: string
  /** SMILES bond-order template — pdbqt poses / resname extraction */
  smiles?: string
  /** resname of a ligand embedded in this file (HETATM, e.g. "STI") —
   *  the fingerprint splits it out of the protein */
  ligand_resname?: string
}

export interface SeqResidue {
  resno: number
  chain: string
  letter: string
  /** within 5 Å of the active ligand/compound */
  contact: boolean
}

export interface SeqChain {
  name: string
  residues: SeqResidue[]
}

/** a residue range on one chain (inclusive, either order) */
export interface SeqSel {
  chain: string
  a: number
  b: number
}

export interface ViewerItem {
  key: number
  name: string
  entry: NGLStructureEntry
  component: any
  mainRepr: any
  siteReprs: any[]
  visible: boolean
  representation: string
  colorScheme: string
  sitesOn: boolean
  /** '' = all ligands */
  siteCompound: string
  /** enabled contact types drawn in the pocket view */
  siteTypes: string[]
  /** pocket surface style around the site */
  siteSurface: SiteSurface
  compounds: { label: string; sele: string }[]
  chains: SeqChain[]
  seqSel: SeqSel | null
  seqReprs: any[]
  /** active isolate/hide selection on mainRepr */
  filterSele: string
  /** atom indices within 5 Å of active ligand(s) */
  contactAtoms: Set<number>
  /** biomolDict keys: AU, BU1, BU2, ... */
  assemblies: string[]
  assembly: string
  /** whether the auto-preset extras were applied at load */
  autoExtras: boolean
  /** non-polymer reprs added by the auto preset (ligands, ions) */
  extraReprs: any[]
}

export interface InterfaceHit {
  id: string
  aItem: ViewerItem
  bItem: ViewerItem
  aLabel: string
  bLabel: string
  /** '@atomIndex,...' selection scoped to aItem's structure */
  aSele: string
  bSele: string
  aCount: number
  bCount: number
  minDist: number
  aResidues: string[]
  bResidues: string[]
  reprs: { item: ViewerItem; repr: any }[]
  shown: boolean
}

/** a user "highlight selection" applied across every structure */
export interface CustomSelection {
  id: number
  sele: string
  repr: string
  reprs: { item: ViewerItem; repr: any }[]
}

export type PanelTab = "scene" | "style" | "analyze"

/** one drawn measurement — distance (2 atoms), angle (3), dihedral (4) */
export interface Measurement {
  id: number
  kind: MeasureKind
  atoms: number[]
  item: ViewerItem
  repr: any
}

/** Everything the UI may read or do. Built once per render in the
 *  viewer; components stay presentational. */
export interface NglController {
  items: ViewerItem[]
  activeKey: number | null
  setActive: (key: number) => void

  // scene
  addPdb: (rawId: string) => Promise<boolean>
  pdbLoading: boolean
  toggleVisible: (item: ViewerItem) => void
  zoomTo: (item: ViewerItem) => void
  removeItem: (item: ViewerItem) => void
  setRepresentation: (item: ViewerItem, repr: string) => void
  setColor: (item: ViewerItem, color: string) => void
  setAssembly: (item: ViewerItem, name: string) => void
  setSiteCompound: (item: ViewerItem, sele: string) => void
  toggleSites: (item: ViewerItem) => void
  toggleSiteType: (item: ViewerItem, key: string) => void
  setSiteSurface: (item: ViewerItem, s: SiteSurface) => void

  // style
  look: Look
  setLook: (look: Look) => void
  globalRepr: string
  globalColor: string
  applyReprAll: (repr: string) => void
  applyColorAll: (color: string) => void
  clip: number
  setClip: (v: number) => void
  customs: CustomSelection[]
  addCustom: (sele: string, repr: string) => boolean
  removeCustom: (id: number) => void
  clearCustoms: () => void

  // analyze
  measureOn: boolean
  toggleMeasure: () => void
  /** what the next pick sequence builds — distance (2), angle (3),
   *  dihedral (4) */
  measureKind: MeasureKind
  setMeasureKind: (k: MeasureKind) => void
  measurementCount: number
  measurements: Measurement[]
  removeMeasurement: (id: number) => void
  clearMeasurements: () => void
  superpose: (aKey: string, bKey: string, seqGuided: boolean) => void
  finding: boolean
  findInterfaces: () => void
  interfacesSearched: boolean
  interfaces: InterfaceHit[]
  toggleInterface: (hit: InterfaceHit) => void
  exportInterfacesCsv: () => void

  // sequence
  setSeqSel: (item: ViewerItem, sel: SeqSel | null) => void
  seqIsolate: (item: ViewerItem) => void
  seqHighlight: (item: ViewerItem) => void
  seqHide: (item: ViewerItem) => void
  seqZoom: (item: ViewerItem) => void
  seqReset: (item: ViewerItem) => void
}
