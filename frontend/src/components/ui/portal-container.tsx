/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import * as React from "react"
import { PortalContainerContext } from "@/lib/portal-container"

/** Mount floating UI (select / dropdown / tooltip popups) inside
 *  `container` for everything below this provider. `null` = default
 *  (document.body). See lib/portal-container for why. */
export function PortalContainerProvider({
  container,
  children,
}: {
  container: HTMLElement | null
  children: React.ReactNode
}) {
  return (
    <PortalContainerContext.Provider value={container}>
      {children}
    </PortalContainerContext.Provider>
  )
}
