/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

declare module "diff3" {
  type Chunk =
    | { ok: string[] }
    | {
        conflict: {
          a: string[]
          aIndex: number
          o: string[]
          oIndex: number
          b: string[]
          bIndex: number
        }
      }
  /** diff3Merge(ours, origin, theirs) */
  export default function diff3Merge(
    a: string[],
    o: string[],
    b: string[]
  ): Chunk[]
}
