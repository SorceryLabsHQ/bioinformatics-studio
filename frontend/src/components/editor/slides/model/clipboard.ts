/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* In-memory element clipboard — shared across slides AND editor tabs
 * (copy in deck A, paste into deck B). Not the OS clipboard: Cmd+C on a
 * shape would otherwise serialize rendered DOM to text/html and Cmd+V
 * would dump that markup into whatever had focus (or nowhere). Deep
 * clones on both write and read so a paste can never alias live deck
 * state. */

import type { SlideElement } from "./types"

interface Clip {
  els: SlideElement[]
  /** slide the elements came from — same-slide paste offsets like
   *  duplicate; cross-slide keeps the original position */
  fromSlide?: string
}

let clip: Clip | undefined

const clone = (e: SlideElement): SlideElement =>
  JSON.parse(JSON.stringify(e)) as SlideElement

export function clipSet(els: SlideElement[], fromSlide?: string): void {
  clip = { els: els.map(clone), fromSlide }
}

export function clipGet(): Clip | undefined {
  return clip ? { ...clip, els: clip.els.map(clone) } : undefined
}
