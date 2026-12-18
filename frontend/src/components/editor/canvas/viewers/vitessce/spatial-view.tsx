/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/** File-native surface: .h5ad opens straight into the spatial viewer —
 *  the pane wraps VitessceViewer with a spec built from the tab's path
 *  and workspace. The .spatial persisted document (view_state +
 *  source in a JSON envelope) is the §12 follow-up. */
import { VitessceViewer, type SpatialSpec } from "./index"

export function SpatialView({
  tab,
}: {
  tab: { ws?: string; path?: string; [k: string]: unknown }
}) {
  const spec: SpatialSpec = {
    __spatial__: true,
    file: tab.path,
    ws: tab.ws,
  }
  return <VitessceViewer spec={spec} height="100%" ws={tab.ws} />
}
