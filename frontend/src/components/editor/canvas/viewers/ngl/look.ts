/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Look presets — the stage + material knobs that decide how the whole
 * scene renders. `flat` is the historical default: it overrides
 * nothing, so specs and views saved before looks shipped render
 * exactly as they did. Studio and publication are the Mol*-inspired
 * upgrades: depth fog (NGL's stand-in for ambient occlusion), a
 * stronger key light, and glossier materials. */

import type { Option } from "./constants"
import type { SceneBg } from "./theme"

export type Look = "flat" | "studio" | "publication"

export interface LookDef {
  /** stage.setParameters payload — lighting, fog, idle sampling */
  stage: Record<string, number>
  /** material defaults merged under every main representation's params;
   *  an entry's own `options` still wins */
  material: Record<string, unknown>
  /** pins the scene background regardless of the user's SceneBg pick */
  sceneBg?: SceneBg
}

/** The vendored NGL build's own stage defaults — switching back to a
 *  look is `DEFAULT_STAGE + look.stage`, so `flat` fully reverts what
 *  studio/publication touched instead of leaving fog on. */
export const STAGE_DEFAULTS: Record<string, number> = {
  lightIntensity: 1.2,
  ambientIntensity: 0.3,
  fogNear: 50,
  fogFar: 100,
  sampleLevel: 0,
}

export const LOOKS: Record<Look, LookDef> = {
  flat: { stage: {}, material: {} },
  studio: {
    stage: {
      // brighter key light + lower ambient: more shape contrast
      lightIntensity: 1.5,
      ambientIntensity: 0.25,
      // depth cue: geometry fades toward the background across the far
      // half of the clip range
      fogNear: 55,
      fogFar: 100,
      // supersample when the scene is still → cleaner edges
      sampleLevel: 2,
    },
    // glossier than NGL's default (roughness .4): smaller, sharper
    // specular highlights on cartoons and surfaces
    material: { roughness: 0.25, metalness: 0.05 },
  },
  publication: {
    stage: {
      lightIntensity: 1.3,
      ambientIntensity: 0.35,
      fogNear: 60,
      fogFar: 100,
      sampleLevel: 3,
    },
    // flatter than studio — print favors readability over gloss
    material: { roughness: 0.45, metalness: 0 },
    sceneBg: "light",
  },
}

export const LOOK_OPTIONS: Option[] = [
  { value: "flat", label: "Flat" },
  { value: "studio", label: "Studio" },
  { value: "publication", label: "Publication" },
]

export function isLook(v: unknown): v is Look {
  return v === "flat" || v === "studio" || v === "publication"
}
