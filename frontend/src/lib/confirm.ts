/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Promise-based confirm — the styled replacement for window.confirm.
 *   const ok = await confirmDialog({ title: "Delete run?", … })
 * Requests serialize on a module-level tail so two confirms fired in a
 * row (e.g. "also delete the OS account?") queue instead of stacking.
 * The host (components/confirm-host.tsx) mounts once in main.tsx;
 * before that, or in tests, it falls back to the native dialog so
 * callers still get an answer. */

export interface ConfirmOptions {
  title: string
  description?: string
  confirmText?: string
  cancelText?: string
  /** renders the confirm button in the destructive variant */
  destructive?: boolean
}

export type ConfirmReq = ConfirmOptions & { resolve: (v: boolean) => void }

/** the host registers its setter here — a mutable slot because ESM
 *  exports can't be reassigned across modules */
export const confirmBus: {
  show: ((r: ConfirmReq) => void) | null
} = { show: null }

let tail: Promise<unknown> = Promise.resolve()
let inflight = 0

function issue(opts: ConfirmOptions): Promise<boolean> {
  // the executor runs synchronously, so with no dialog in flight the
  // native fallback keeps window.confirm's old sync timing
  return new Promise<boolean>((resolve) => {
    if (!confirmBus.show) {
      resolve(
        window.confirm(
          opts.title + (opts.description ? `\n\n${opts.description}` : "")
        )
      )
      return
    }
    inflight++
    confirmBus.show({
      ...opts,
      resolve: (v) => {
        inflight--
        resolve(v)
      },
    })
  })
}

export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  if (inflight === 0) return issue(opts)
  const p = tail.then(() => issue(opts))
  tail = p.catch(() => {})
  return p
}
