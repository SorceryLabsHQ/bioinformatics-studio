/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Shared edit context — element renderers are pure props, so the
 * stage injects {tabId, slideId} here for interactive affordances
 * (table cell editing) without prop-drilling through ElementView.
 * SlideThumb leaves the default → editing affordances stay inert. */

import { createContext } from "react"

export const EditCtx = createContext<{ tabId: string; slideId: string; scale: number }>({
  tabId: "",
  slideId: "",
  scale: 1,
})
