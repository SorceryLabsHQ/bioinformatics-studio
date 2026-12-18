/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { vi } from "vitest"
import { DEFAULT_SITE_TYPES } from "./interactions"
import type {
  InterfaceHit,
  NglController,
  SeqChain,
  ViewerItem,
} from "./types"

/* Fixtures for the NGL UI tests: a controller whose every callback is
 * a spy, and structure items with no real NGL behind them. */

export function mkChain(name: string, resnos: number[], contact: number[] = []): SeqChain {
  return {
    name,
    residues: resnos.map((resno) => ({
      resno,
      chain: name,
      letter: "ACDEFGHIKLMNPQRSTVWY"[resno % 20],
      contact: contact.includes(resno),
    })),
  }
}

export function mkItem(over: Partial<ViewerItem> = {}): ViewerItem {
  return {
    key: 1,
    name: "alpha.pdb",
    entry: {},
    component: { autoView: vi.fn() },
    mainRepr: null,
    siteReprs: [],
    visible: true,
    representation: "cartoon",
    colorScheme: "default",
    sitesOn: false,
    siteCompound: "",
    siteTypes: [...DEFAULT_SITE_TYPES],
    siteSurface: "hydrophobicity",
    compounds: [],
    chains: [mkChain("A", [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])],
    seqSel: null,
    seqReprs: [],
    filterSele: "",
    contactAtoms: new Set(),
    assemblies: ["AU"],
    assembly: "AU",
    autoExtras: false,
    extraReprs: [],
    ...over,
  }
}

export function mkHit(over: Partial<InterfaceHit> = {}): InterfaceHit {
  return {
    id: "x-1-2",
    aItem: mkItem(),
    bItem: mkItem({ key: 2, name: "beta.pdb" }),
    aLabel: "alpha.pdb",
    bLabel: "beta.pdb",
    aSele: "@1",
    bSele: "@2",
    aCount: 40,
    bCount: 35,
    minDist: 3.24,
    aResidues: [],
    bResidues: [],
    reprs: [],
    shown: false,
    ...over,
  }
}

export function mkCtl(over: Partial<NglController> = {}): NglController {
  const items = over.items ?? [mkItem()]
  return {
    items,
    activeKey: items[0]?.key ?? null,
    setActive: vi.fn(),
    addPdb: vi.fn(async () => true),
    pdbLoading: false,
    toggleVisible: vi.fn(),
    zoomTo: vi.fn(),
    removeItem: vi.fn(),
    setRepresentation: vi.fn(),
    setColor: vi.fn(),
    setAssembly: vi.fn(),
    setSiteCompound: vi.fn(),
    toggleSites: vi.fn(),
    toggleSiteType: vi.fn(),
    setSiteSurface: vi.fn(),
    look: "flat",
    setLook: vi.fn(),
    globalRepr: "cartoon",
    globalColor: "default",
    applyReprAll: vi.fn(),
    applyColorAll: vi.fn(),
    clip: 0,
    setClip: vi.fn(),
    customs: [],
    addCustom: vi.fn(() => true),
    removeCustom: vi.fn(),
    clearCustoms: vi.fn(),
    measureOn: false,
    toggleMeasure: vi.fn(),
    measureKind: "distance",
    setMeasureKind: vi.fn(),
    measurementCount: 0,
    measurements: [],
    removeMeasurement: vi.fn(),
    clearMeasurements: vi.fn(),
    superpose: vi.fn(),
    finding: false,
    findInterfaces: vi.fn(),
    interfacesSearched: false,
    interfaces: [],
    toggleInterface: vi.fn(),
    exportInterfacesCsv: vi.fn(),
    setSeqSel: vi.fn(),
    seqIsolate: vi.fn(),
    seqHighlight: vi.fn(),
    seqHide: vi.fn(),
    seqZoom: vi.fn(),
    seqReset: vi.fn(),
    ...over,
  }
}
