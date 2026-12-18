/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Local-draft → hub publish jobs. Owned here (not the dialog) so closing
 * the Publish dialog mid-flight does not cancel the request — the fetch
 * keeps running and we toast on settle. */

import { create } from "zustand"
import { toast } from "sonner"
import {
  api,
  ApiError,
  type HubLocalPublishDone,
  type HubLocalPublishEvent,
} from "@/lib/api"
import { bustBrowseCache } from "@/components/hub/browse-tab"

export type PublishTask = {
  /** local draft name */
  name: string
  version: string
  status: "running" | "done" | "error"
  phase: string
  message: string
  /** node i/n when phase === node */
  i?: number
  n?: number
  startedAt: number
  result?: HubLocalPublishDone
  error?: string
}

interface PublishesState {
  /** key = local draft name */
  tasks: Record<string, PublishTask>
  start: (args: {
    name: string
    version: string
    changelog: string
  }) => Promise<HubLocalPublishDone>
  clear: (name: string) => void
}

function phaseLabel(ev: HubLocalPublishEvent): string {
  if (ev.message) return ev.message
  switch (ev.phase) {
    case "create":
      return "Creating package on hub…"
    case "manifest":
      return "Updating metadata…"
    case "readme":
      return "Uploading README…"
    case "install":
      return "Uploading install.sh…"
    case "icon":
      return "Uploading icon…"
    case "node":
      return ev.i && ev.n
        ? `Pushing node ${ev.i}/${ev.n}${ev.name ? `: ${ev.name}` : ""}`
        : "Pushing nodes…"
    case "tag":
      return "Tagging release…"
    case "done":
      return "Published"
    case "error":
      return "Publish failed"
    default:
      return "Publishing…"
  }
}

export const usePublishes = create<PublishesState>((set, get) => ({
  tasks: {},

  clear: (name) =>
    set((s) => {
      const tasks = { ...s.tasks }
      delete tasks[name]
      return { tasks }
    }),

  start: async ({ name, version, changelog }) => {
    const existing = get().tasks[name]
    if (existing?.status === "running") {
      throw new ApiError(409, {
        detail: `Publish of ${name} is already running`,
      })
    }
    set((s) => ({
      tasks: {
        ...s.tasks,
        [name]: {
          name,
          version,
          status: "running",
          phase: "create",
          message: `Publishing ${name} v${version}…`,
          startedAt: Date.now(),
        },
      },
    }))

    const patch = (p: Partial<PublishTask>) =>
      set((s) => {
        const cur = s.tasks[name]
        if (!cur) return s
        return { tasks: { ...s.tasks, [name]: { ...cur, ...p } } }
      })

    try {
      const result = await api.hubLocalPublish(
        name,
        version,
        changelog,
        (ev) => {
          patch({
            phase: ev.phase,
            message: phaseLabel(ev),
            i: ev.i,
            n: ev.n,
          })
        },
      )
      bustBrowseCache()
      patch({
        status: "done",
        phase: "done",
        message: result.message ?? `Published ${result.id} v${result.version}`,
        result,
      })
      toast.success(
        `Published ${result.id} v${result.version}`,
        { description: `${result.nodes} nodes tagged on the hub` },
      )
      return result
    } catch (e) {
      const msg =
        e instanceof ApiError ? e.message : "Publish failed"
      patch({ status: "error", phase: "error", message: msg, error: msg })
      toast.error(`Publish failed: ${msg}`)
      throw e
    }
  },
}))
