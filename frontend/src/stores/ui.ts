/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { create } from "zustand"
import { api } from "@/lib/api"
import { subscribeWs } from "@/lib/ws"
import { track } from "@/lib/posthog"
import {
  defaultRails,
  moveItem,
  nextActive,
  normalizeRails,
  railsEqual,
  sideOf,
  type PanelItemId,
  type PanelSide,
  type RailItems,
} from "@/lib/rail-items"
import { openHubWindow } from "@/stores/hub"

/* Global UI surfaces — dialog/palette open state lives here so any
 * command (palette item, menu, keybinding) can open them without
 * threading props through the layout. */

export type SettingsSection =
  | "account" | "storage" | "appearance" | "notifications"
  | "integrations" | "remote" | "tutorials" | "logs" | "license"

export type { PanelItemId, PanelSide, RailItems }

const RAILS_SETTING = "layout.railItems"
const RAILS_LS = "sorcery-rail-items"
const NODEBAR_SETTING = "layout.nodebar"
const NODEBAR_LS = "sorcery-nodebar"

/** NODES sidebar display prefs — frontend-owned, persisted to the
 *  backend settings store so every window agrees once hydrated. */
export interface NodebarPrefs {
  /** tag pills under a custom node's description */
  showTags: boolean
  /** the description line on custom tiles — off = compact list */
  showDescription: boolean
  /** group the custom list under pack headers instead of flat */
  groupByPack: boolean
}

const NODEBAR_DEFAULTS: NodebarPrefs = {
  showTags: true,
  showDescription: true,
  groupByPack: false,
}

function readCachedNodebar(): NodebarPrefs {
  try {
    const raw = localStorage.getItem(NODEBAR_LS)
    if (raw != null) {
      const p = JSON.parse(raw) as Partial<NodebarPrefs>
      if (p && typeof p === "object") return { ...NODEBAR_DEFAULTS, ...p }
    }
  } catch {}
  return NODEBAR_DEFAULTS
}

/* fast boot read — backend hydration (syncRailItems) overwrites this
 * once the layout mounts, same contract as useSyncedValue */
function readCachedRails(): RailItems {
  try {
    const raw = localStorage.getItem(RAILS_LS)
    if (raw != null) {
      const cached = normalizeRails(JSON.parse(raw))
      if (cached) return cached
    }
  } catch {}
  return defaultRails()
}

function writeCachedRails(rails: RailItems) {
  try {
    localStorage.setItem(RAILS_LS, JSON.stringify(rails))
  } catch {}
}

interface UiState {
  settingsOpen: boolean
  /** section the dialog opens to — the account rail icon targets
   *  "account", the gear keeps the last-viewed section */
  settingsSection: SettingsSection
  paletteOpen: boolean
  /** Agents dialog — opened globally (command palette, deep links);
   *  agentsCreate lands it straight in the create form */
  agentsOpen: boolean
  agentsCreate: boolean
  addFolderInput: boolean
  /** tab id pending a dirty-close confirmation, else null */
  closingTabId: string | null
  /** node-pack upload dialog — the trigger lives on the Nodes panel
   *  title, the dialog renders inside NodesPanel */
  nodePackOpen: boolean
  /** bumped whenever custom nodes change outside the panel (the code
   *  editor's "make node" flow) so the palette reloads its list */
  nodesVersion: number
  /** studio_control prefill — the palette seeds its query from this on
   *  open ("show me the organize command"), then consumes it */
  paletteQuery: string | null
  /** NODES sidebar display prefs — persisted like railItems */
  nodebar: NodebarPrefs
  /** which items sit on each rail — user-draggable, persisted to
   *  backend settings + localStorage boot cache */
  railItems: RailItems
  /** true once the backend placement has been read (or the read
   *  failed) — gates boot-time reveals so item sides resolve against
   *  the hydrated truth, not a possibly-stale boot cache */
  railItemsHydrated: boolean
  /** the selected item per side — each panel shows its side's active */
  active: Record<PanelSide, PanelItemId>
  /** bumped when an outside action opens an item — the layout expands
   *  the panel on the signalled side even when it was collapsed */
  openSignal: { seq: number; side: PanelSide }
  /** a Tutorials-tab "Start tour" request — picked up by the mounted
   *  tutorial owner (QuickstartTour). Never cleared: seq is the
   *  monotonic dedupe key, owners init their seen-mark to the current
   *  seq so a stale request can't replay on remount. Routed through
   *  the store so callers never depend on module instances (HMR would
   *  split a module-level registry) */
  tourRequest: { id: string; seq: number } | null
  /** ask for a tutorial run — closes settings atomically with it */
  requestTour: (id: string) => void
  setSettingsOpen: (open: boolean, section?: SettingsSection) => void
  setPaletteOpen: (open: boolean) => void
  setAgentsOpen: (open: boolean) => void
  openAgents: (create?: boolean) => void
  setAddFolderInput: (open: boolean) => void
  setClosingTab: (id: string | null) => void
  setNodePackOpen: (open: boolean) => void
  bumpNodes: () => void
  setPaletteQuery: (q: string | null) => void
  setNodebar: (patch: Partial<NodebarPrefs>) => void
  /** mark an item selected on a given side — the panel body follows */
  setActive: (side: PanelSide, id: PanelItemId) => void
  /** switch to an item on whichever rail it lives on AND reveal the
   *  panel — used by actions outside the layout (a node's "Send to AI",
   *  studio_control surface selects) */
  openItem: (id: PanelItemId) => void
  /** drag-drop / context-menu move — relocate an item to a side at an
   *  insertion index. The item becomes active on the destination; if
   *  it was active on the source, the item that slid into its slot
   *  takes over. Persists the placement. */
  moveRailItem: (id: PanelItemId, side: PanelSide, index: number) => void
  /** hydration entry point — adopt a backend/local placement (already
   *  normalized), clamping each side's active to an item it holds */
  setRailItems: (rails: RailItems) => void
  /** called once by the layout — pulls the backend-saved placement
   *  and subscribes to cross-window settings.changed pushes.
   *  Returns an unsubscribe. */
  syncRailItems: () => () => void
}

export const useUi = create<UiState>((set, get) => ({
  settingsOpen: false,
  settingsSection: "appearance",
  paletteOpen: false,
  agentsOpen: false,
  agentsCreate: false,
  addFolderInput: false,
  closingTabId: null,
  nodePackOpen: false,
  nodesVersion: 0,
  paletteQuery: null,
  railItems: readCachedRails(),
  railItemsHydrated: false,
  active: { left: "files", right: "chat" },
  openSignal: { seq: 0, side: "right" },
  tourRequest: null,
  requestTour: (id) =>
    set((s) => ({
      settingsOpen: false,
      tourRequest: { id, seq: (s.tourRequest?.seq ?? 0) + 1 },
    })),
  setSettingsOpen: (settingsOpen, section) =>
    set((s) => {
      if (settingsOpen && !s.settingsOpen)
        track("settings_opened", { section: section ?? s.settingsSection })
      return {
        settingsOpen,
        settingsSection: section ?? s.settingsSection,
      }
    }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setAgentsOpen: (agentsOpen) =>
    set(agentsOpen ? { agentsOpen } : { agentsOpen, agentsCreate: false }),
  openAgents: (create = false) =>
    set({ agentsOpen: true, agentsCreate: create }),
  setAddFolderInput: (addFolderInput) => set({ addFolderInput }),
  setClosingTab: (closingTabId) => set({ closingTabId }),
  setNodePackOpen: (nodePackOpen) => set({ nodePackOpen }),
  bumpNodes: () => set((s) => ({ nodesVersion: s.nodesVersion + 1 })),
  setPaletteQuery: (paletteQuery) => set({ paletteQuery }),
  nodebar: readCachedNodebar(),
  setNodebar: (patch) =>
    set((s) => {
      const nodebar = { ...s.nodebar, ...patch }
      try {
        localStorage.setItem(NODEBAR_LS, JSON.stringify(nodebar))
      } catch {}
      api.setSetting(NODEBAR_SETTING, nodebar).catch(() => {})
      return { nodebar }
    }),
  setActive: (side, id) =>
    set((s) => ({ active: { ...s.active, [side]: id } })),
  openItem: (id) => {
    // hub is a launcher, not a panel — deep links open its window too
    if (id === "hub") {
      openHubWindow()
      return
    }
    set((s) => {
      const side = sideOf(s.railItems, id)
      return {
        active: { ...s.active, [side]: id },
        openSignal: { seq: s.openSignal.seq + 1, side },
      }
    })
  },
  moveRailItem: (id, side, index) =>
    set((s) => {
      const next = moveItem(s.railItems, id, side, index)
      if (next === s.railItems) return s
      const fromSide = sideOf(s.railItems, id)
      let active = s.active
      if (fromSide !== side) {
        // hub has no surface — it can sit on either rail but there's
        // nothing to activate, so the destination keeps its panel
        if (id !== "hub") active = { ...active, [side]: id }
        if (active[fromSide] === id) {
          const replacement = nextActive(
            next[fromSide],
            s.railItems[fromSide].indexOf(id),
          )
          if (replacement) active = { ...active, [fromSide]: replacement }
        }
      }
      // persist — user-scope preference, same contract as sidebarPin.
      // localStorage is the boot cache; the backend is the truth.
      writeCachedRails(next)
      api.setSetting(RAILS_SETTING, next).catch(() => {})
      return { ...s, railItems: next, active }
    }),
  setRailItems: (rails) =>
    set((s) => {
      if (railsEqual(rails, s.railItems)) return s
      writeCachedRails(rails)
      const active = { ...s.active }
      for (const side of ["left", "right"] as PanelSide[]) {
        const list = rails[side]
        // "hub" can live on a rail but is never a valid active surface —
        // an old saved layout holding it gets clamped to the next item
        if (!list.includes(active[side]) || active[side] === "hub") {
          active[side] = list.find((i) => i !== "hub") ?? active[side]
        }
      }
      return { ...s, railItems: rails, active }
    }),
  syncRailItems: () => {
    api
      .getSetting(RAILS_SETTING)
      .then((r) => {
        const parsed = normalizeRails(r?.value)
        if (parsed) get().setRailItems(parsed)
      })
      .catch(() => {})
      .finally(() => set({ railItemsHydrated: true }))
    return subscribeWs((ev) => {
      if (ev.type !== "settings.changed") return
      const d = ev.data as { key: string; value: unknown; scope?: string }
      if (d.key !== RAILS_SETTING || d.scope === "workspace") return
      const parsed = normalizeRails(d.value)
      if (parsed) get().setRailItems(parsed)
    })
  },
}))
