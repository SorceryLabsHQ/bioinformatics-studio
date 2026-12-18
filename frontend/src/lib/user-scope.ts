/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useChat } from "@/stores/chat"
import { useExplorer } from "@/stores/explorer"
import { usePanes } from "@/stores/panes"
import { refreshProfileSeed } from "@/components/user-avatar"
import { clearPlanCache } from "@/lib/plan"

/** Zero every module-level store that holds user-shaped state. Called on
 *  account switch so the incoming user can't see the previous user's open
 *  tabs, explorer tree, or chat sessions. Stores re-init lazily — panes
 *  re-hydrate from the new user's backend settings, explorer/chat re-fetch
 *  under the new token on mount. */
export function resetUserStores() {
  usePanes.setState({
    hydrated: false,
    areas: { editor: null, bottom: null },
    panes: {},
    focused: { editor: null, bottom: null },
    drag: null,
  })
  useExplorer.setState({
    workspaces: [],
    dirs: {},
    expanded: new Set(),
    selected: null,
    clipboard: null,
    creating: null,
    renaming: null,
    error: null,
  })
  useChat.setState({
    chats: {},
    order: [],
    active: null,
    models: [],
    hosted: [],
    wsLive: false,
  })
  /* the shared profile fetch is module-cached — without this the new
   * user would keep seeing the previous account's avatar */
  refreshProfileSeed()
  clearPlanCache()
}
