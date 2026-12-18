/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

// NOTE: the stores are imported lazily inside initPostHog — a top-level
// import would pull auth/api side effects into every module that only
// wants track() (and into node-env tests without localStorage).

// Loads posthog-js lazily and wires view/auth tracking. No-op unless
// VITE_POSTHOG_KEY is set — dev builds stay silent unless the key is
// provided (e.g. pointing at a self-hosted instance via VITE_POSTHOG_HOST).
//
// "Pages" in this SPA are the active rail panels (files, nodes, packages,
// hub, experiments, chat) — a $pageview fires whenever either side's active
// panel changes, with `view`/`side` as event properties since the URL never
// changes. Rules: never send free-text PII — ids, enums, booleans only.
//
// ── event catalog ─────────────────────────────────────────────────────
// Every event below is an explicit track() call — autocapture is OFF, so
// this table IS the complete list of product signals. When adding an
// event, add it here. Props must be ids/enums/booleans — no free text.
//
//   event                props                                   why it matters
//   user_logged_in       desktop                                auth funnel; web vs desktop split
//   login_failed         via, mode                              auth friction — signup vs login + email vs provider
//   $pageview            view, side                             which rail panels get used (files/nodes/hub/chat...)
//   settings_opened      section                                which settings surfaces users reach for
//   ── activation funnel (first-session health) ──
//   tour_started         tour                                   first-run + replayed tutorials
//   tour_completed       —                                      activation — the tour actually finished
//   tour_abandoned       step, total                            WHERE the tour loses people
//   tour_declined        tour                                   welcome prompt refused — onboarding disinterest
//   node_added           kind                                   which blocks users build with (canvas funnel step)
//   ── core usage ──
//   chat_message_sent    model, mode, has_attachments/,        core loop usage + adoption of mentions/skills
//                        mentions, skills                       (text content NEVER sent)
//   chat_turn_end        duration_s, tools                      turn latency + tool-call volume (model health)
//   chat_error           model, mode                            send failures — backend/model trouble signal
//   agent_created        —                                      agents adoption — created vs actually run
//   agent_run_started    agent_id, fired_by                     agent usage; manual vs scheduled/triggered split
//   agent_run_finished   agent_id, fired_by, status             run success rate — the reliability red flag
//   flow_run_started     solo, node_ref                         pipeline runs; solo=true = user debugging one node
//   flow_run_finished    status, stage, duration_s              run outcome + latency; stage=cast = never started
//   ── paid features ──
//   remote_access_toggled enabled                               paid remote feature adoption
//   remote_toggle_failed enabled                                relay/backend failures on the paid gate
//   remote_pair_qr_shown —                                      pairing flow reached (QR minted)
//   remote_pair_failed   —                                      pairing mint failures
//   ── feedback loops ──
//   review_submitted     prompt_id                              survey response rate
//   review_dismissed     prompt_id, action                      survey fatigue — snooze vs hard-dismiss split
//   feedback_sent        kind                                   help-menu asks: question / feature / reach
//   ── ambient ──
//   ui_click             target                                 tagged buttons only — data-track="name" on
//                                                               the element opts it in (see click delegate)
//   file_opened          ext                                    which file types the workbench actually sees
//   terminal_opened      —                                      terminal engagement
//   tab_opened           kind                                   non-file viewer usage (notebooks, viewers...)
//   command_used         command                                palette discoverability — dead commands surface here
//   pack_installed       pack_id, kind                          hub/package adoption — which packs users want
//   hub_searched         results, has_query                   browse volume + zero-result rate (never query text)
//   hub_pack_viewed      pack_id                              browse-to-install funnel middle step
//   hub_scrolled         depth_pct, total                     how far down the list users scroll (25% buckets)
//   editor_crash         error                                 error-boundary catches in the canvas editor
//   $exception (auto)    stack                                 unhandled errors + rejections → Error Tracking
//   $rageclick, $dead_click (auto)                              frustration signals — where users get stuck
// ─────────────────────────────────────────────────────────────────────

import { getAnalyticsConsent, setAnalyticsConsent } from "@/lib/analytics-consent"

let initPromise: Promise<void> | null = null

type PosthogClient = typeof import("posthog-js").default
let client: PosthogClient | null = null
// fired before posthog-js finishes its lazy import get replayed on init —
// capped so a keyless build never grows the queue
const pending: [string, Record<string, unknown> | undefined][] = []

/** Feature-usage signal — ids/enums/booleans only, never free-text.
 *  Safe to call anywhere: no-ops until initPostHog() lands the key. */
export function track(event: string, props?: Record<string, unknown>): void {
  if (client) client.capture(event, props)
  else if (pending.length < 50) pending.push([event, props])
}

export function initPostHog(): Promise<void> | null {
  if (typeof window === "undefined") return null
  if (import.meta.env.VITE_POSTHOG_ENABLED === "0") return null
  const key = import.meta.env.VITE_POSTHOG_KEY as string | undefined
  if (!key) return null
  const requireConsent = import.meta.env.VITE_POSTHOG_REQUIRE_CONSENT !== "0"
  if (requireConsent && getAnalyticsConsent() !== "accepted") return null
  if (initPromise) return initPromise

  const recordEnabled = import.meta.env.VITE_POSTHOG_RECORD === "1"

  initPromise = Promise.all([
    import("posthog-js"),
    import("@/stores/auth"),
    import("@/stores/ui"),
  ]).then(([{ default: posthog }, { useAuth }, { useUi }]) => {
    client = posthog
    posthog.init(key, {
      api_host:
        (import.meta.env.VITE_POSTHOG_HOST as string | undefined) ??
        "https://us.i.posthog.com",
      autocapture: false,
      capture_dead_clicks: import.meta.env.VITE_POSTHOG_DEAD_CLICKS === "1",
      rageclick: import.meta.env.VITE_POSTHOG_RAGECLICK === "1",
      capture_exceptions: import.meta.env.VITE_POSTHOG_EXCEPTIONS === "1",
      capture_pageview: false,
      // Explicitly disable session recording so remote project flags in
      // PostHog Cloud cannot turn screen recording back on silently.
      disable_session_recording: !recordEnabled,
      ...(recordEnabled
        ? {
            session_recording: {
              maskAllInputs: true,
              maskTextSelector: "[data-ph-mask]",
            },
          }
        : {}),
      person_profiles: "identified_only",
      persistence: "localStorage+cookie",
      opt_out_capturing_by_default: requireConsent,
    })
    if (!requireConsent || getAnalyticsConsent() === "accepted") {
      posthog.opt_in_capturing()
      for (const [event, props] of pending.splice(0)) posthog.capture(event, props)
    }


    /* Opt-in click tracking: elements carrying data-track="name" emit
     * ui_click — the middle ground between dead autocapture (everything,
     * with text leaks) and explicit track() calls (code-only). Tag a
     * button/link to count its clicks; nothing else is captured. */
    document.addEventListener(
      "click",
      (e) => {
        const el = (e.target as Element | null)?.closest?.("[data-track]")
        const target = el?.getAttribute("data-track")
        if (target) track("ui_click", { target })
      },
      true
    )

    const emitView = (view: string, side: string) =>
      posthog.capture("$pageview", {
        $current_url: `sorcery-studio://app/${view}`,
        view,
        side,
      })

    // initial pageview for the panels visible at boot, then every switch
    const initial = useUi.getState().active
    emitView(initial.left, "left")
    if (initial.right !== initial.left) emitView(initial.right, "right")
    useUi.subscribe((s, prev) => {
      if (s.active.left !== prev.active.left) emitView(s.active.left, "left")
      if (s.active.right !== prev.active.right)
        emitView(s.active.right, "right")
    })

    useAuth.subscribe((s, prev) => {
      if (s.status === "authed" && s.user && prev.user?.id !== s.user.id) {
        posthog.identify(s.user.firebase_uid ?? s.user.id, {
          is_admin: s.user.is_admin,
          desktop: s.desktop,
        })
        posthog.capture("user_logged_in", { desktop: s.desktop })
      } else if (s.status === "anon" && prev.user) {
        posthog.reset()
      }
    })
    // already signed in when posthog finished loading (async import)
    const auth = useAuth.getState()
    if (auth.status === "authed" && auth.user) {
      posthog.identify(auth.user.firebase_uid ?? auth.user.id, {
        is_admin: auth.user.is_admin,
        desktop: auth.desktop,
      })
    }
  })
  return initPromise
}

/** Record the user's choice and apply it to posthog (lazy — inits if
 *  needed so a late "accept" still starts capturing). */
export function applyAnalyticsConsent(consent: "accepted" | "declined"): void {
  setAnalyticsConsent(consent)
  if (consent === "accepted") {
    if (client) {
      client.opt_in_capturing()
      for (const [event, props] of pending.splice(0)) client.capture(event, props)
    } else {
      void initPostHog()
    }
  } else {
    pending.length = 0
    client?.opt_out_capturing()
    client?.reset()
  }
}
