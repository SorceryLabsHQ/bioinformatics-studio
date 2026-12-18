/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Bench calculation engines — unit conversion ported from cloning-assistant,
 * formulas verified against BioLab-Calculator / benchcalc / BioConverter.
 * All functions are pure: inputs in, results out. No UI code here. */

/* ─── units (factor-table → base unit per family) ─── */

export const UNIT_FAMILIES = ['massPerVolume', 'molPerVolume', 'volume', 'mass'] as const;
export type UnitFamily = (typeof UNIT_FAMILIES)[number];

export const UNITS = {
  // mass per volume — base ng/µL (== µg/mL)
  'ng/mL': { family: 'massPerVolume', factor: 1e-3 },
  'ng/µL': { family: 'massPerVolume', factor: 1 },
  'µg/mL': { family: 'massPerVolume', factor: 1 },
  'mg/mL': { family: 'massPerVolume', factor: 1e3 },
  'µg/µL': { family: 'massPerVolume', factor: 1e3 },
  'g/L':   { family: 'massPerVolume', factor: 1e3 },
  // mol per volume — base nM
  'nM': { family: 'molPerVolume', factor: 1 },
  'µM': { family: 'molPerVolume', factor: 1e3 },
  'mM': { family: 'molPerVolume', factor: 1e6 },
  'M':  { family: 'molPerVolume', factor: 1e9 },
  // volume — base µL
  'nL': { family: 'volume', factor: 1e-3 },
  'µL': { family: 'volume', factor: 1 },
  'mL': { family: 'volume', factor: 1e3 },
  'L':  { family: 'volume', factor: 1e6 },
  // mass — base µg
  'ng': { family: 'mass', factor: 1e-3 },
  'µg': { family: 'mass', factor: 1 },
  'mg': { family: 'mass', factor: 1e3 },
  'g':  { family: 'mass', factor: 1e6 },
} as const satisfies Record<string, { family: UnitFamily; factor: number }>;

export type Unit = keyof typeof UNITS;
export type ConcentrationUnit = Unit & keyof { [K in Unit as (typeof UNITS)[K]['family'] extends 'volume' | 'mass' ? never : K]: 0 };
export type VolumeUnit = 'nL' | 'µL' | 'mL' | 'L';
export type MassUnit = 'ng' | 'µg' | 'mg' | 'g';
export type MolConcUnit = 'nM' | 'µM' | 'mM' | 'M';

export const unitsOf = (family: UnitFamily): Unit[] =>
  (Object.keys(UNITS) as Unit[]).filter((u) => UNITS[u].family === family);

export const toBase = (value: number, unit: Unit): number => value * UNITS[unit].factor;
export const fromBase = (base: number, unit: Unit): number => base / UNITS[unit].factor;
export const convert = (value: number, from: Unit, to: Unit): number | null =>
  UNITS[from].family === UNITS[to].family ? (value * UNITS[from].factor) / UNITS[to].factor : null;

export const num = (v: string | number | undefined | null): number | null => {
  if (v === undefined || v === null) return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
};

/** Significant-figure formatter — avoids 0.30000000000004 noise. */
export const fmt = (n: number, sig = 4): string => {
  if (!Number.isFinite(n)) return '—';
  if (n === 0) return '0';
  const abs = Math.abs(n);
  if (abs >= 1e6 || abs < 1e-3) return n.toExponential(2);
  return String(parseFloat(n.toPrecision(sig)));
};

/** Pick a friendly display unit for a base-unit quantity. */
export function autoUnit(baseValue: number, family: UnitFamily): { value: number; unit: Unit } {
  const us = unitsOf(family);
  // pick the largest unit whose factor keeps |value| >= 1
  let best = us[0];
  for (const u of us) {
    const v = baseValue / UNITS[u].factor;
    if (Math.abs(v) >= 1) best = u;
  }
  return { value: baseValue / UNITS[best].factor, unit: best };
}

/* ─── pipette-aware rounding (from cloning-assistant) ─── */

const roundToIncrement = (value: number, increment: number): number =>
  Math.round(Math.round(value / increment) * increment * 1e6) / 1e6;

/** Round a µL volume to what a pipette can actually dispense. */
export const roundToPipette = (microliters: number): { microliters: number; warning: boolean } => {
  if (microliters < 0.5) return { microliters: roundToIncrement(microliters, 0.1), warning: true };
  if (microliters < 10) return { microliters: roundToIncrement(microliters, 0.1), warning: false };
  if (microliters < 200) return { microliters: roundToIncrement(microliters, 1), warning: false };
  return { microliters: roundToIncrement(microliters, 100), warning: false };
};

/* ─── dilution  C1·V1 = C2·V2 ─── */

export type DilutionField = 'c1' | 'v1' | 'c2' | 'v2';

export function solveDilution(
  solve: DilutionField,
  i: { c1: number; c1u: Unit; v1: number; v1u: Unit; c2: number; c2u: Unit; v2: number; v2u: Unit },
): { value: number; unit: Unit } | null {
  const c1 = toBase(i.c1, i.c1u), v1 = toBase(i.v1, i.v1u);
  const c2 = toBase(i.c2, i.c2u), v2 = toBase(i.v2, i.v2u);
  switch (solve) {
    case 'c1': if (v1 <= 0) return null; { const b = (c2 * v2) / v1; return { value: b / UNITS[i.c1u].factor, unit: i.c1u }; }
    case 'v1': if (c1 <= 0) return null; { const b = (c2 * v2) / c1; return { value: b / UNITS[i.v1u].factor, unit: i.v1u }; }
    case 'c2': if (v2 <= 0) return null; { const b = (c1 * v1) / v2; return { value: b / UNITS[i.c2u].factor, unit: i.c2u }; }
    case 'v2': if (c2 <= 0) return null; { const b = (c1 * v1) / c2; return { value: b / UNITS[i.v2u].factor, unit: i.v2u }; }
  }
}

/* ─── molarity  mass = C · MW · V ─── */

export type MolarityField = 'mass' | 'conc' | 'vol' | 'mw';

export function solveMolarity(
  solve: MolarityField,
  i: { mw: number; conc: number; concU: MolConcUnit; vol: number; volU: VolumeUnit; mass: number; massU: MassUnit },
): { value: number; unit: string } | null {
  const cM = toBase(i.conc, i.concU) / 1e9;   // nM → M
  const vL = toBase(i.vol, i.volU) / 1e6;     // µL → L
  const mG = toBase(i.mass, i.massU) / 1e6;   // µg → g
  switch (solve) {
    case 'mass': {
      if (i.mw <= 0 || cM <= 0 || vL <= 0) return null;
      const g = cM * i.mw * vL;
      return { value: (g * 1e6) / UNITS[i.massU].factor, unit: i.massU };
    }
    case 'conc': {
      if (i.mw <= 0 || vL <= 0) return null;
      const c = mG / (i.mw * vL); // M
      return { value: (c * 1e9) / UNITS[i.concU].factor, unit: i.concU };
    }
    case 'vol': {
      if (i.mw <= 0 || cM <= 0) return null;
      const v = mG / (i.mw * cM); // L
      return { value: (v * 1e6) / UNITS[i.volU].factor, unit: i.volU };
    }
    case 'mw': {
      if (cM <= 0 || vL <= 0) return null;
      return { value: mG / (cM * vL), unit: 'g/mol' };
    }
  }
}

/* ─── serial dilution ─── */

export function serialDilution(i: {
  stock: number; stockU: Unit; factor: number; transferUl: number; steps: number;
}): { step: number; cumulative: number; conc: number; concU: Unit; diluentUl: number }[] {
  const rows = [];
  const baseStock = toBase(i.stock, i.stockU);
  const diluentUl = i.transferUl * (i.factor - 1);
  for (let s = 1; s <= i.steps; s++) {
    const cumulative = Math.pow(i.factor, s);
    const concBase = baseStock / cumulative;
    const disp = autoUnit(concBase, UNITS[i.stockU].family);
    rows.push({ step: s, cumulative, conc: disp.value, concU: disp.unit, diluentUl });
  }
  return rows;
}

/* ─── PCR master mix ─── */

export function masterMix(i: {
  rows: { name: string; perRxn: number }[];
  rxns: number; overagePct: number; rxnVolUl: number;
}): {
  components: { name: string; perRxn: number; total: number }[];
  waterPerRxn: number; waterTotal: number; totalVol: number;
} {
  const mult = i.rxns * (1 + i.overagePct / 100);
  const components = i.rows
    .filter((r) => r.name.trim() || r.perRxn > 0)
    .map((r) => ({ name: r.name || 'Component', perRxn: r.perRxn, total: r.perRxn * mult }));
  const sumFixed = i.rows.reduce((s, r) => s + (r.perRxn || 0), 0);
  const waterPerRxn = Math.max(i.rxnVolUl - sumFixed, 0);
  return {
    components,
    waterPerRxn,
    waterTotal: waterPerRxn * mult,
    totalVol: i.rxnVolUl * mult,
  };
}

/* ─── OD260 concentration ─── */

export const OD_FACTORS = { dsDNA: 50, ssDNA: 33, RNA: 40, oligo: 33 } as const;
export type OdType = keyof typeof OD_FACTORS;

export function odConcentration(i: { a260: number; dilution: number; type: OdType; a280?: number | null }): {
  ngUl: number; ratio: number | null; purity: string | null;
} {
  const ngUl = i.a260 * OD_FACTORS[i.type] * (i.dilution || 1);
  let ratio: number | null = null;
  let purity: string | null = null;
  if (i.a280 && i.a280 > 0) {
    ratio = i.a260 / i.a280;
    const lo = i.type === 'RNA' ? 1.9 : 1.7;
    const hi = i.type === 'RNA' ? 2.1 : 1.9;
    purity = ratio < lo ? 'low — possible protein contamination' : ratio > hi ? 'high — check for RNA/ethanol carryover' : 'good';
  }
  return { ngUl, ratio, purity };
}

/* ─── primer Tm ─── */

export function primerTm(seq: string, saltMm = 50): {
  n: number; a: number; t: number; g: number; c: number;
  gcPct: number; wallace: number; salted: number | null; recommended: number; method: string;
} | null {
  const cleaned = seq.toUpperCase().replace(/[^ACGTU]/g, '');
  const n = cleaned.length;
  if (!n) return null;
  const a = (cleaned.match(/A/g) || []).length;
  const t = (cleaned.match(/[TU]/g) || []).length;
  const g = (cleaned.match(/G/g) || []).length;
  const c = (cleaned.match(/C/g) || []).length;
  const gc = g + c;
  const gcPct = (gc / n) * 100;
  const wallace = 2 * (a + t) + 4 * gc;
  let salted: number | null = null;
  if (n >= 6) {
    const saltM = saltMm / 1000;
    salted = 64.9 + (41 * (gc - 16.4)) / n + (saltM > 0 ? 16.6 * Math.log10(saltM / 0.05) : 0);
  }
  const useWallace = n < 14;
  return {
    n, a, t, g, c, gcPct, wallace, salted,
    recommended: useWallace ? wallace : (salted ?? wallace),
    method: useWallace ? 'Wallace rule' : 'Salt-adjusted',
  };
}
