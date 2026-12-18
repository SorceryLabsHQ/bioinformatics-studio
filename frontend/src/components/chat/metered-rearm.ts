/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Free-plan re-arm — a metered model can stay armed on a chat (picked
 * while the plan was paid, or before the entitlement resolved). The
 * picker locks those rows and guardedSend already refuses to run them,
 * but leaving one armed means the composer keeps presenting a model
 * the account can't use. This hook re-arms the chat to the first
 * runnable row as soon as a RESOLVED free entitlement meets a metered
 * armed model. setModel also persists the user-scope agent.model
 * default, so new chats stop inheriting the metered pick. */

import { useEffect, useRef } from "react"
import { useChat } from "@/stores/chat"
import type { AgentModelInfo } from "@/lib/api"

/** the fallback a metered armed model re-arms to on a free plan — the
 *  first catalog row a credit-less account can actually run (free rows
 *  plus unflagged bare names, same rule as the picker's usable list).
 *  null when the armed row isn't metered or no usable fallback exists. */
export function meteredRearmTarget(
  models: AgentModelInfo[],
  armed: string | null | undefined
): string | null {
  if (!armed) return null
  const info = models.find((m) => m.name === armed)
  if (info?.free !== false) return null
  const fallback = models.find((m) => m.free !== false)
  return fallback ? fallback.name : null
}

/** `resolved` must be false while the entitlement is still loading —
 *  re-arming in that window would clobber a paid user's pick before
 *  the plan reads back pro. One attempt per (session, armed) pair: a
 *  failed patch doesn't loop, and the user can still pick manually. */
export function useMeteredRearm(
  sessionId: string,
  armed: string | null | undefined,
  freePlan: boolean,
  resolved: boolean
) {
  const models = useChat((s) => s.models)
  const attempted = useRef<string | null>(null)
  useEffect(() => {
    if (!resolved || !freePlan) return
    const target = meteredRearmTarget(models, armed)
    if (!target) return
    const key = `${sessionId}:${armed}`
    if (attempted.current === key) return
    attempted.current = key
    void useChat.getState().setModel(sessionId, target)
  }, [models, armed, sessionId, freePlan, resolved])
}
