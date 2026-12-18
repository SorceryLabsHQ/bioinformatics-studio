/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Buffer / solution recipe library + weigh-out engine.
 * amounts are per litre of final solution. unit 'g' = weigh solid, 'mL' = pipette stock/liquid. */

export interface BufferComponent {
  name: string;
  perL: number;
  unit: 'g' | 'mL';
  note?: string;
}

export interface BufferRecipe {
  id: string;
  name: string;
  components: BufferComponent[];
  note?: string;
}

export const BUFFER_RECIPES: BufferRecipe[] = [
  {
    id: 'pbs1x', name: 'PBS 1×',
    components: [
      { name: 'NaCl', perL: 8, unit: 'g' },
      { name: 'KCl', perL: 0.2, unit: 'g' },
      { name: 'Na₂HPO₄', perL: 1.44, unit: 'g' },
      { name: 'KH₂PO₄', perL: 0.24, unit: 'g' },
    ],
    note: 'pH 7.4, adjust with HCl/NaOH if needed',
  },
  {
    id: 'pbs10x', name: 'PBS 10×',
    components: [
      { name: 'NaCl', perL: 80, unit: 'g' },
      { name: 'KCl', perL: 2, unit: 'g' },
      { name: 'Na₂HPO₄', perL: 14.4, unit: 'g' },
      { name: 'KH₂PO₄', perL: 2.4, unit: 'g' },
    ],
    note: 'Dilute 1:10 before use',
  },
  {
    id: 'tae50x', name: 'TAE 50×',
    components: [
      { name: 'Tris base', perL: 242, unit: 'g' },
      { name: 'Glacial acetic acid', perL: 57.1, unit: 'mL' },
      { name: '0.5 M EDTA pH 8.0', perL: 100, unit: 'mL' },
    ],
    note: 'Dilute 1:50 → 40 mM Tris-acetate, 1 mM EDTA',
  },
  {
    id: 'tbe10x', name: 'TBE 10×',
    components: [
      { name: 'Tris base', perL: 108, unit: 'g' },
      { name: 'Boric acid', perL: 55, unit: 'g' },
      { name: '0.5 M EDTA pH 8.0', perL: 40, unit: 'mL' },
    ],
    note: 'Dilute 1:10 → 89 mM Tris-borate, 2 mM EDTA',
  },
  {
    id: 'tbs1x', name: 'TBS 1×',
    components: [
      { name: 'Tris base', perL: 2.42, unit: 'g', note: '20 mM' },
      { name: 'NaCl', perL: 8.77, unit: 'g', note: '150 mM' },
    ],
    note: 'pH 7.6 with HCl',
  },
  {
    id: 'tbst', name: 'TBST',
    components: [
      { name: 'Tris base', perL: 2.42, unit: 'g', note: '20 mM' },
      { name: 'NaCl', perL: 8.77, unit: 'g', note: '150 mM' },
      { name: 'Tween-20', perL: 1, unit: 'mL', note: '0.1%' },
    ],
  },
  {
    id: 'te', name: 'TE buffer',
    components: [
      { name: 'Tris base', perL: 1.21, unit: 'g', note: '10 mM' },
      { name: 'EDTA·Na₂·2H₂O', perL: 0.37, unit: 'g', note: '1 mM' },
    ],
    note: 'pH 8.0 — for DNA storage',
  },
  {
    id: 'tris1m', name: 'Tris-HCl 1 M pH 8.0',
    components: [{ name: 'Tris base', perL: 121.1, unit: 'g' }],
    note: 'Stock solution — titrate to pH 8.0 with conc. HCl',
  },
  {
    id: 'edta05', name: 'EDTA 0.5 M pH 8.0',
    components: [{ name: 'EDTA·Na₂·2H₂O', perL: 186.1, unit: 'g' }],
    note: 'EDTA only dissolves as pH approaches 8.0 — add NaOH pellets slowly',
  },
  {
    id: 'lb', name: 'LB medium',
    components: [
      { name: 'Tryptone', perL: 10, unit: 'g' },
      { name: 'Yeast extract', perL: 5, unit: 'g' },
      { name: 'NaCl', perL: 10, unit: 'g' },
    ],
    note: 'Autoclave 20 min',
  },
  {
    id: 'soc', name: 'SOC medium',
    components: [
      { name: 'Tryptone', perL: 20, unit: 'g' },
      { name: 'Yeast extract', perL: 5, unit: 'g' },
      { name: 'NaCl', perL: 0.5, unit: 'g' },
      { name: 'KCl', perL: 0.186, unit: 'g', note: '2.5 mM' },
      { name: 'MgCl₂·6H₂O', perL: 2.03, unit: 'g', note: '10 mM' },
      { name: 'Glucose', perL: 3.6, unit: 'g', note: '20 mM — add after autoclaving, sterile-filtered' },
    ],
  },
  {
    id: 'sdspage10x', name: 'SDS-PAGE running buffer 10×',
    components: [
      { name: 'Tris base', perL: 30.3, unit: 'g', note: '250 mM' },
      { name: 'Glycine', perL: 144, unit: 'g', note: '1.92 M' },
      { name: 'SDS', perL: 10, unit: 'g', note: '1%' },
    ],
    note: 'Dilute 1:10 — do not adjust pH',
  },
  {
    id: 'transfer10x', name: 'Transfer buffer 10× (wet)',
    components: [
      { name: 'Tris base', perL: 30.3, unit: 'g' },
      { name: 'Glycine', perL: 144, unit: 'g' },
    ],
    note: 'At 1× add 20% methanol before use',
  },
  {
    id: 'loading6x', name: 'DNA loading dye 6×',
    components: [
      { name: 'Glycerol', perL: 300, unit: 'mL', note: '30%' },
      { name: 'Bromophenol blue', perL: 2.5, unit: 'g', note: '0.25%' },
      { name: 'Xylene cyanol FF', perL: 2.5, unit: 'g', note: '0.25%' },
    ],
    note: 'Store at 4 °C or −20 °C',
  },
];

export function weighOut(recipe: BufferRecipe, volMl: number): { name: string; amount: number; unit: 'g' | 'mL' | 'mg'; note?: string }[] {
  const f = volMl / 1000;
  return recipe.components.map((c) => {
    const amount = c.perL * f;
    // display solids < 1 g as mg for readability
    if (c.unit === 'g' && amount < 1) return { name: c.name, amount: amount * 1000, unit: 'mg', note: c.note };
    return { name: c.name, amount, unit: c.unit, note: c.note };
  });
}
