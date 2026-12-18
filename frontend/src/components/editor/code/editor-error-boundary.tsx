/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Error boundary around Monaco — an editor crash must never take the
 * whole workbench down. Shows a recoverable fallback instead. */

import { Component, type ReactNode } from "react"
import { track } from "@/lib/posthog"

export class EditorErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean; message?: string }
> {
  state = { failed: false, message: undefined as string | undefined }

  static getDerivedStateFromError(error: unknown) {
    // surface the message — "Rendered more hooks…" diagnoses itself;
    // "Editor failed to load" alone sent this class of bug hunting
    return {
      failed: true,
      message: error instanceof Error ? error.message : String(error),
    }
  }

  componentDidCatch(error: unknown, info: { componentStack?: string }) {
    // the fallback hides the real stack — keep it on the console
    console.error("[editor] crashed:", error, info.componentStack ?? "")
    // boundary-caught errors aren't "unhandled" — capture_exceptions
    // never sees them, so report explicitly (message only, truncated)
    track("editor_crash", {
      error:
        (error instanceof Error ? error.message : String(error)).slice(
          0,
          200
        ),
    })
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
          <span>Editor failed to load.</span>
          {this.state.message && (
            <span className="max-w-md text-center font-mono text-[10px] text-muted-foreground/60">
              {this.state.message}
            </span>
          )}
          <button
            className="rounded border border-border px-3 py-1 text-xs hover:bg-accent"
            onClick={() => {
              /* React.lazy caches a rejected dynamic import forever —
               * resetting state just re-throws the same failure. For
               * module-fetch errors only a real reload can recover. */
              const m = this.state.message ?? ""
              if (/dynamically imported|import\(.*fetch|loading chunk/i.test(m))
                window.location.reload()
              else this.setState({ failed: false, message: undefined })
            }}
          >
            Retry
          </button>
        </div>
      )
    }
    return this.props.children
  }
}
