/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { PaneArea } from "@/components/panes/pane-area"

export function TerminalPanel() {
  return (
    <div data-tour="terminal" className="h-full">
      <PaneArea area="bottom" />
    </div>
  )
}
