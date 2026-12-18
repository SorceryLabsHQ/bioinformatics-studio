/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import * as React from "react"

/* Where floating UI (select / dropdown / tooltip popups) mounts.
 * Default: document.body, as Radix does. A surface that can go
 * fullscreen provides its own element instead — the Fullscreen API
 * only paints the fullscreen element's subtree, so a body-portaled
 * popup would be invisible there. */

export const PortalContainerContext = React.createContext<HTMLElement | null>(null)

/** undefined → Radix falls back to document.body */
export function usePortalContainer(): HTMLElement | undefined {
  return React.useContext(PortalContainerContext) ?? undefined
}
