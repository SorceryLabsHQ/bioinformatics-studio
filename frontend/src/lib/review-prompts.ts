/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Review prompts — the question sets the floating ReviewCard shows.
 * Prompts are admin-published from Firestore (review_prompts/{id} via
 * getActiveReviewPrompt); there is NO built-in set — when nothing is
 * published the card simply doesn't render. `id` is the
 * dismissal/submission key — publish a new id to re-ask everyone. */

export type ReviewQuestion = {
  id: string
  prompt: string
} & (
  | { kind: "rating" } /* 1–5 stars */
  | { kind: "choice"; options: string[] } /* pick one */
  | { kind: "text"; placeholder?: string } /* free text, always optional */
)

export interface ReviewPrompt {
  id: string
  title: string
  questions: ReviewQuestion[]
}
