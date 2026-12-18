/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import type { ComponentType } from "react"
import {
  Blocks,
  Container,
  Folder,
  Network,
  SplinePointer,
} from "lucide-react"
import { FileExplorer } from "@/components/explorer/file-explorer"
import { ExperimentsPanel } from "@/components/experiments/experiments-panel"
import { NodesPanel } from "@/components/nodes/nodes-panel"
import { NodesHeaderAction } from "@/components/nodes/nodes-header-action"
import { PackageManager } from "@/components/packages/package-manager"
import { ChatPanel } from "@/components/chat/chat-panel"
import type { PanelItemId } from "@/lib/rail-items"

/* The one registry for every rail item — an item's icon, tooltip,
 * panel title, and body are side-agnostic now that items can live on
 * either rail. Rails render `icon`, PanelSurface renders
 * `surface`/`body`, studio_control surfaces use `label`/`keywords`. */

import { BLogoIcon } from "@/components/b-logo-icon"

export interface PanelItem {
  id: PanelItemId
  icon: ComponentType<{ className?: string }>
  /** rail tooltip + a11y label */
  label: string
  /** panel title row */
  title: string
  /** renders the whole panel incl. its own header (chat's tab strip) */
  surface?: ComponentType
  /** body under the standard title row — undefined → placeholder */
  body?: ComponentType
  /** optional action on the title row's right edge */
  headerAction?: ComponentType
  /** optional bubble on the rail button's far corner (unread counts) */
  badge?: ComponentType
}

export const PANEL_ITEMS: Record<PanelItemId, PanelItem> = {
  files: {
    id: "files",
    icon: Folder,
    label: "Files",
    title: "File Explorer",
    body: FileExplorer,
  },
  nodes: {
    id: "nodes",
    icon: SplinePointer,
    label: "Nodes",
    title: "Nodes",
    body: NodesPanel,
    headerAction: NodesHeaderAction,
  },
  packages: {
    id: "packages",
    icon: Container,
    label: "Package Manager",
    title: "Package Manager",
    body: PackageManager,
  },
  hub: {
    id: "hub",
    icon: Blocks,
    label: "Extension Hub",
    title: "Extension Hub",
    /* pure launcher — no panel surface. selectItem + openItem both
     * intercept "hub" and open the standalone hub window instead. */
  },
  experiments: {
    id: "experiments",
    icon: Network,
    label: "Experiments",
    title: "Experiments",
    body: ExperimentsPanel,
  },
  chat: {
    id: "chat",
    icon: BLogoIcon,
    label: "Chat",
    title: "Chat",
    surface: ChatPanel,
  },
}
