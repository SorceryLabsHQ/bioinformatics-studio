/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useChat } from "@/stores/chat"
import { useAgent } from "@/stores/agent"

/** Init shared by the chat panel and the standalone chat window —
 *  history and live-turn stores hydrate together. */
export function initChat(): Promise<void> {
  return Promise.all([
    useChat.getState().init(),
    useAgent.getState().init(),
  ]).then(() => {})
}
