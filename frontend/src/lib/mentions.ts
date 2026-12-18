/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Inline mention grammar — mentions live IN the draft text where they
   were placed: @tool("db_query"), @file("data/x.csv#L12-40"), …
   The token is the single source of truth for every producer —
   @-picker, Cmd+L add-to-chat, canvas Send-to-AI — the badge row is
   derived by parsing the draft, the wire meta is the same parse, and
   the model reads the literal token mid-sentence. */

import type { MessageMeta } from "@/lib/api"

export type Mention = NonNullable<MessageMeta["mentions"]>[number]

/* second quoted arg is optional payload text (e.g. the excerpt a
   * notebook selection was made on) — it rides inside the token so it
   * isn't loose draft text; m[2] is always the clean id */
export const MENTION_RE =
  /@(file|tool|skill|node|workflow|notebook|database|run|env|chat|graph|agent)\("([^"]*)"(?:,\s*"([^"]*)")?\)/g

export const tokenFor = (type: string, id: string, extra?: string) =>
  `@${type}("${id.replace(/"/g, "")}"${extra ? `, "${extra.replace(/"/g, "'")}"` : ""})`

/* append a mention token to a draft — space-separated, deduped by
   literal so the same Cmd+L twice doesn't stack the text */
export function appendToken(draft: string, token: string): string {
  if (draft.includes(token)) return draft
  const base = draft.trimEnd()
  return base ? `${base} ${token}` : token
}
