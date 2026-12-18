/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

const KEY = "sorcery-analytics-consent"

export type AnalyticsConsent = "accepted" | "declined"

export function getAnalyticsConsent(): AnalyticsConsent | null {
  if (typeof window === "undefined") return null
  const v = window.localStorage.getItem(KEY)
  return v === "accepted" || v === "declined" ? v : null
}

export function setAnalyticsConsent(consent: AnalyticsConsent): void {
  if (typeof window === "undefined") return
  window.localStorage.setItem(KEY, consent)
}
