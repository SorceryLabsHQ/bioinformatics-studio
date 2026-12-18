/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

import { useEffect, useState } from "react"

import { getAnalyticsConsent } from "@/lib/analytics-consent"
import { applyAnalyticsConsent } from "@/lib/posthog"

/**
 * Analytics consent gate — shown once until the user picks. Capture is
 * opted out by default (lib/posthog.ts); nothing fires before a choice.
 */
export function ConsentBanner() {
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    setVisible(getAnalyticsConsent() === null)
  }, [])

  if (!visible) return null

  const choose = (consent: "accepted" | "declined") => {
    applyAnalyticsConsent(consent)
    setVisible(false)
  }

  return (
    <div className="fixed inset-x-4 bottom-4 z-[100] mx-auto max-w-xl rounded-lg border border-border bg-popover p-4 text-popover-foreground shadow-xl">
      <p className="text-[10px] font-medium uppercase tracking-[0.2em] text-muted-foreground">
        Privacy
      </p>
      <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
        Help improve Sorcery Studio by sharing optional, privacy-conscious
        analytics. With your permission, we use cookies and similar storage
        to understand feature usage, performance, and errors. If session
        replay is enabled, inputs are masked; we do not intentionally collect
        file contents, research data, chat contents, passwords, or free-text
        input. Analytics remain off unless you opt in. See our{" "}
        <a
          href="https://www.sorcery-labs.com/privacy"
          target="_blank"
          rel="noreferrer"
          className="underline underline-offset-2 hover:text-foreground"
        >
          privacy policy
        </a>
        .
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => choose("accepted")}
          className="rounded-md bg-primary px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-primary-foreground transition-colors hover:bg-primary/90"
        >
          Accept
        </button>
        <button
          type="button"
          onClick={() => choose("declined")}
          className="rounded-md border border-border px-3 py-1.5 text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground transition-colors hover:text-foreground"
        >
          Decline
        </button>
      </div>
    </div>
  )
}
