/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

export { cn } from "cn"

import { toast } from "sonner"

/** Clipboard write — the API rejects on non-secure contexts and denied
 *  permission, so failures surface as a toast instead of silently. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    toast.error("Couldn't copy to clipboard")
  }
}
