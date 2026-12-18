/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Icon resolution for node defs — defs carry icon names (model stays
 * serializable), this map resolves them for panel + node chrome. */

import {
  AudioWaveform,
  Binary,
  BookOpen,
  Brackets,
  Calculator,
  CaseSensitive,
  CodeXml,
  FileJson,
  GalleryHorizontal,
  Grid3x3,
  Hexagon,
  Network,
  Orbit,
  Pi,
  Puzzle,
  Ribbon,
  Save,
  Sigma,
  Split,
  SquareTerminal,
  Stamp,
  type LucideIcon,
} from "lucide-react"

const ICONS: Record<string, LucideIcon> = {
  CaseSensitive,
  Calculator,
  Pi,
  Binary,
  Brackets,
  FileJson,
  Ribbon,
  AudioWaveform,
  CodeXml,
  Sigma,
  SquareTerminal,
  GalleryHorizontal,
  Orbit,
  Grid3x3,
  Save,
  Network,
  Stamp,
  BookOpen,
  Hexagon,
  Split,
}

export const nodeIcon = (name?: string): LucideIcon => ICONS[name ?? ""] ?? Puzzle
