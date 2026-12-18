/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Labs plan lookup for upsell surfaces (the model picker's locked
 * cloud rows). The plan lives on the Firestore users/{uid} doc — read
 * through /api/profile/labs with the owner's firebase token, same path
 * the settings dialog uses. One in-flight fetch per uid, shared by every
 * mounted consumer; a doc with no plan reads as "free". */

import { useEffect, useState } from "react"
import { api } from "@/lib/api"
import { firebaseIdToken } from "@/lib/firebase"

export const PLAN_TTL_MS = 60_000
const RETRY_MS = 15_000
let cache: {
  uid: string
  p: Promise<Entitlement | null>
  expiresAt: number
  pending: boolean
} | null = null

export function clearPlanCache() {
  cache = null
}

export type Entitlement = { plan: string; credits: number | null }

/** Plan + spendable credit balance in one cached read — the balance is
 *  what actually gates hosted models (a free-plan user with purchased
 *  or granted topups can spend them; a paid user at zero can't). */
export function fetchEntitlement(
  uid: string,
  force = false
): Promise<Entitlement | null> {
  if (cache?.uid === uid && (cache.pending || (!force && cache.expiresAt > Date.now())))
    return cache.p
  const p = firebaseIdToken()
    .then((t) => (t ? api.labsProfile(t) : null))
    /* a doc without a plan field is a free account — the plan badge in
     * settings reads it the same way */
    .then((r) => {
      if (!r) return null
      const bal = (r as { entitlement?: { balance?: unknown } | null })
        .entitlement?.balance
      return {
        plan: String(r.doc?.plan ?? "free"),
        credits: typeof bal === "number" ? bal : null,
      }
    })
    .catch(() => null)
    .then((ent) => {
      if (cache === entry) {
        entry.pending = false
        entry.expiresAt = ent == null ? 0 : Date.now() + PLAN_TTL_MS
      }
      return ent
    })
  const entry = { uid, p, expiresAt: 0, pending: true }
  cache = entry
  return p
}

/** Back-compat plan-only view of fetchEntitlement. The derived
 *  promise is memoized per entitlement promise so deduped callers see
 *  the identical object (the cache contract fetchPlan always had). */
const planMemo = new WeakMap<Promise<Entitlement | null>, Promise<string | null>>()
export function fetchPlan(uid: string, force = false): Promise<string | null> {
  const p = fetchEntitlement(uid, force)
  let d = planMemo.get(p)
  if (!d) {
    d = p.then((e) => (e ? e.plan : null))
    planMemo.set(p, d)
  }
  return d
}

/** The user's Labs plan — "free" or any admin-defined paid plan id
 *  ("pro", "student", "enterprise", custom ids…) — null while loading
 *  or when the read fails. A local account (no linked firebase uid)
 *  can't hold a paid entitlement → "free". */
export function useEntitlement(
  uid: string | null | undefined
): Entitlement | null {
  const key = uid ?? null
  const local: Entitlement = { plan: "free", credits: null }
  const [st, setSt] = useState<{ uid: string | null; ent: Entitlement | null }>({
    uid: key,
    ent: key ? null : local,
  })
  /* uid change → derived reset during render (the sanctioned pattern,
   * no effect cascade) */
  if (st.uid !== key) setSt({ uid: key, ent: key ? null : local })
  useEffect(() => {
    if (!key) return
    let live = true
    let request = 0
    const pull = (force = false) => {
      const current = ++request
      void fetchEntitlement(key, force).then((ent) => {
        if (live && request === current)
          setSt((s) => (s.uid === key ? { uid: key, ent } : s))
      })
    }
    const focus = () => pull(true)
    const visible = () => {
      if (document.visibilityState === "visible") pull(true)
    }
    pull()
    const timer = setInterval(() => pull(), RETRY_MS)
    window.addEventListener("focus", focus)
    document.addEventListener("visibilitychange", visible)
    return () => {
      live = false
      clearInterval(timer)
      window.removeEventListener("focus", focus)
      document.removeEventListener("visibilitychange", visible)
    }
  }, [key])
  return st.ent
}

export function usePlan(uid: string | null | undefined): string | null {
  return useEntitlement(uid)?.plan ?? null
}

/** Paid = resolved AND not "free" — matches the relay's PlanGate rule.
 *  null (loading/fetch failed/unlinked) counts as free so the upsell
 *  stays fail-closed; plan ids are admin-defined in labs' plans/
 *  catalog so no fixed list can be checked here. */
export function isPaidPlan(plan: string | null): boolean {
  return plan !== null && plan !== "free"
}
