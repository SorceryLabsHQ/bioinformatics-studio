/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

'use client';

import React, { useRef } from 'react';
import { NodeViewWrapper } from '@tiptap/react';
import { Calculator, Plus, Table2, X } from 'lucide-react';
import { BlockGrip } from './NodeViews';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue,
} from '@/components/ui/select';
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from '@/components/ui/table';
import {
  UNITS, UNIT_FAMILIES, unitsOf, num, fmt, autoUnit, roundToPipette, toBase,
  solveDilution, solveMolarity, serialDilution, masterMix, odConcentration, primerTm,
  OD_FACTORS,
} from '@/lib/calc';
import type { OdType, UnitFamily, Unit } from '@/lib/calc';

const cardCls =
  'my-3 select-none overflow-hidden rounded-lg border border-border bg-card shadow-sm';
const headerCls =
  'flex h-8 items-center gap-2 border-b border-border bg-muted/50 px-2.5 text-[11px] font-medium text-muted-foreground';
const numCls = 'h-7 px-1.5 font-mono text-[11px]';
const unitTriggerCls = 'h-7 w-auto shrink-0 gap-1 px-1.5 font-mono text-[10px]';
const labelCls = 'mb-0.5 block text-[9px] font-medium tracking-wide text-muted-foreground/80';

type Inputs = Record<string, string>;
type MxRow = { name: string; vol: string };

const get = (i: Inputs, k: string, d = '') => i[k] ?? d;

function UnitSelect({ family, value, onChange }: { family: UnitFamily; value: string; onChange: (u: string) => void }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className={unitTriggerCls}><SelectValue /></SelectTrigger>
      <SelectContent>
        {unitsOf(family).map((u) => <SelectItem key={u} value={u} className="font-mono text-xs">{u}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}

function Field({ label, value, onChange, family, unit, onUnit, computed, placeholder }: {
  label: string; value: string; onChange?: (v: string) => void;
  family?: UnitFamily; unit?: string; onUnit?: (u: string) => void;
  computed?: string | null; placeholder?: string;
}) {
  const isComputed = computed !== undefined;
  return (
    <div className="min-w-0">
      <label className={labelCls}>{label}{isComputed ? ' ✦' : ''}</label>
      <div className="flex items-center gap-1">
        {isComputed ? (
          <div className={`${numCls} flex w-full min-w-0 items-center rounded-md border border-primary/40 bg-primary/10 font-semibold text-primary`}>
            {computed || '—'}
          </div>
        ) : (
          <Input
            className={numCls}
            inputMode="decimal"
            placeholder={placeholder}
            value={value}
            onChange={(e) => onChange?.(e.target.value)}
            onKeyDown={(e) => e.stopPropagation()}
          />
        )}
        {family && unit && onUnit && <UnitSelect family={family} value={unit} onChange={onUnit} />}
      </div>
    </div>
  );
}

function ResultLine({ label, value, hint, warn }: { label: string; value: string; hint?: string; warn?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 rounded-md px-2 py-1 ${warn ? 'bg-amber-500/10' : 'bg-muted/60'}`}>
      <span className="text-[10px] text-muted-foreground">{label}</span>
      <span className="text-right">
        <span className={`font-mono text-[12px] font-semibold ${warn ? 'text-amber-600 dark:text-amber-400' : 'text-foreground'}`}>{value}</span>
        {hint && <span className="ml-1.5 text-[9px] text-muted-foreground">{hint}</span>}
      </span>
    </div>
  );
}

function MiniTable({ head, rows }: { head: string[]; rows: (string | React.ReactNode)[][] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {head.map((h, i) => <TableHead key={i} className="h-6 px-2 text-[10px] font-semibold">{h}</TableHead>)}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r, i) => (
          <TableRow key={i}>
            {r.map((c, j) => <TableCell key={j} className="px-2 py-0.5 font-mono text-[10.5px]">{c}</TableCell>)}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const volDisp = (ul: number) => {
  const a = autoUnit(ul, 'volume');
  return `${fmt(a.value)} ${a.unit}`;
};

const pipetteDisp = (ul: number) => {
  const r = roundToPipette(ul);
  return { text: volDisp(r.microliters), warning: r.warning };
};

/* ─── the node view ─── */

export const CALC_TYPES: { id: string; label: string }[] = [
  { id: 'dilution', label: 'Dilution (C₁V₁=C₂V₂)' },
  { id: 'molarity', label: 'Molarity / mass' },
  { id: 'serial', label: 'Serial dilution' },
  { id: 'mastermix', label: 'PCR master mix' },
  { id: 'od', label: 'OD260 concentration' },
  { id: 'tm', label: 'Primer Tm' },
  { id: 'convert', label: 'Unit converter' },
];

export function CalcBody({ calc, inputs, set, summaryRef }: {
  calc: string;
  inputs: Inputs;
  set: (k: string, v: string) => void;
  summaryRef?: React.MutableRefObject<{ label: string; value: string } | null>;
}) {
  if (summaryRef) summaryRef.current = null;
  let body: React.ReactNode = null;

  if (calc === 'dilution' || calc === 'molarity') {
    const isDil = calc === 'dilution';
    const solveKey = '_solve';
    const solve = get(inputs, solveKey, isDil ? 'v1' : 'mass');

    const fields = isDil
      ? [
          { k: 'c1', label: 'Stock conc. C₁', fam: 'molPerVolume' as UnitFamily, uk: 'c1u', defU: 'µM', grouped: true },
          { k: 'v1', label: 'Stock vol. V₁', fam: 'volume' as UnitFamily, uk: 'v1u', defU: 'µL' },
          { k: 'c2', label: 'Final conc. C₂', fam: 'molPerVolume' as UnitFamily, uk: 'c2u', defU: 'µM', grouped: true },
          { k: 'v2', label: 'Final vol. V₂', fam: 'volume' as UnitFamily, uk: 'v2u', defU: 'µL' },
        ]
      : [
          { k: 'mw', label: 'Mol. weight', fam: undefined, uk: '', defU: '', suffix: 'g/mol' },
          { k: 'conc', label: 'Concentration', fam: 'molPerVolume' as UnitFamily, uk: 'concU', defU: 'mM' },
          { k: 'vol', label: 'Volume', fam: 'volume' as UnitFamily, uk: 'volU', defU: 'mL' },
          { k: 'mass', label: 'Mass', fam: 'mass' as UnitFamily, uk: 'massU', defU: 'mg' },
        ];

    // dilution allows mass/vol concentration units too — use grouped list
    const concUnits = (uk: string, defU: string) => get(inputs, uk, defU);

    let solved: { value: number; unit: string } | null = null;
    let solvedErr: string | null = null;
    try {
      if (isDil) {
        const need = (k: string) => num(get(inputs, k)) ?? 0;
        solved = solveDilution(solve as any, {
          c1: need('c1'), c1u: concUnits('c1u', 'µM') as Unit,
          v1: need('v1'), v1u: concUnits('v1u', 'µL') as Unit,
          c2: need('c2'), c2u: concUnits('c2u', 'µM') as Unit,
          v2: need('v2'), v2u: concUnits('v2u', 'µL') as Unit,
        });
      } else {
        const need = (k: string) => num(get(inputs, k)) ?? 0;
        solved = solveMolarity(solve as any, {
          mw: need('mw'),
          conc: need('conc'), concU: concUnits('concU', 'mM') as any,
          vol: need('vol'), volU: concUnits('volU', 'mL') as any,
          mass: need('mass'), massU: concUnits('massU', 'mg') as any,
        });
      }
    } catch {
      solvedErr = 'Check inputs';
    }
    if (summaryRef && solved) {
      const f = fields.find((x) => x.k === solve);
      summaryRef.current = {
        label: `${isDil ? 'Dilution' : 'Molarity'} — ${f?.label || solve}`,
        value: `${fmt(solved.value)} ${solved.unit}`,
      };
    }

    body = (
      <div className="px-2.5 py-2">
        <div className="mb-1.5 flex items-center gap-1.5 text-[9px] text-muted-foreground">
          solve for
          <Select value={solve} onValueChange={(v) => set(solveKey, v)}>
            <SelectTrigger className="h-6 w-auto gap-1 px-1.5 text-[10px]"><SelectValue /></SelectTrigger>
            <SelectContent>
              {fields.map((f) => <SelectItem key={f.k} value={f.k} className="text-xs">{f.label}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
          {fields.map((f) => (
            <Field
              key={f.k}
              label={f.label + ((f as any).suffix ? ` (${(f as any).suffix})` : '')}
              value={get(inputs, f.k)}
              onChange={(v) => set(f.k, v)}
              family={f.fam}
              unit={f.uk ? concUnits(f.uk, f.defU) : undefined}
              onUnit={f.uk ? (u) => set(f.uk, u) : undefined}
              computed={solve === f.k ? (solved ? `${fmt(solved.value)} ${solved.unit}` : solvedErr || '—') : undefined}
            />
          ))}
        </div>
        {isDil && solve === 'v1' && solved && (
          <div className="mt-1.5 space-y-0.5">
            <ResultLine
              label="Pipette"
              value={pipetteDisp(toBase(solved.value, concUnits('v1u', 'µL') as Unit)).text}
              warn={pipetteDisp(toBase(solved.value, concUnits('v1u', 'µL') as Unit)).warning}
              hint={pipetteDisp(toBase(solved.value, concUnits('v1u', 'µL') as Unit)).warning ? 'below reliable pipette range' : undefined}
            />
            <ResultLine
              label="Diluent to add"
              value={volDisp(Math.max(toBase(num(get(inputs, 'v2')) ?? 0, concUnits('v2u', 'µL') as Unit) - toBase(solved.value, concUnits('v1u', 'µL') as Unit), 0))}
            />
          </div>
        )}
      </div>
    );
  } else if (calc === 'serial') {
    const stock = num(get(inputs, 'stock')) ?? 0;
    const stockU = get(inputs, 'stockU', 'µM') as Unit;
    const factor = num(get(inputs, 'factor')) ?? 10;
    const transfer = num(get(inputs, 'transfer')) ?? 100;
    const steps = Math.min(Math.max(num(get(inputs, 'steps')) ?? 8, 1), 24);
    const rows = stock > 0 && factor > 1 ? serialDilution({ stock, stockU, factor, transferUl: transfer, steps }) : [];
    if (summaryRef && rows.length) {
      const last = rows[rows.length - 1];
      summaryRef.current = { label: `Serial dilution — tube ${last.step}`, value: `${fmt(last.conc)} ${last.concU}` };
    }
    body = (
      <div className="px-2.5 py-2">
        <div className="grid grid-cols-4 gap-x-3 gap-y-1.5">
          <Field label="Stock conc." value={get(inputs, 'stock')} onChange={(v) => set('stock', v)} family="molPerVolume" unit={stockU} onUnit={(u) => set('stockU', u)} />
          <Field label="Fold (e.g. 10)" value={get(inputs, 'factor')} onChange={(v) => set('factor', v)} />
          <Field label="Transfer µL" value={get(inputs, 'transfer')} onChange={(v) => set('transfer', v)} />
          <Field label="Steps" value={get(inputs, 'steps')} onChange={(v) => set('steps', v)} />
        </div>
        {rows.length > 0 && (
          <div className="mt-2 max-h-48 overflow-auto rounded-md border border-border/60">
            <MiniTable
              head={['Tube', 'Dilution', 'Conc.', 'Transfer → diluent']}
              rows={rows.map((r) => [
                String(r.step),
                `1:${fmt(r.cumulative)}`,
                `${fmt(r.conc)} ${r.concU}`,
                `${fmt(transfer)} µL → ${fmt(r.diluentUl)} µL`,
              ])}
            />
          </div>
        )}
        {rows.length === 0 && <div className="mt-1.5 text-[10px] text-muted-foreground">Enter a stock concentration and fold ≥ 2.</div>}
      </div>
    );
  } else if (calc === 'mastermix') {
    const rows: MxRow[] = (inputs._rows as any) || [
      { name: '2× Master mix', vol: '12.5' },
      { name: 'Fwd primer (10 µM)', vol: '1' },
      { name: 'Rev primer (10 µM)', vol: '1' },
      { name: 'Template DNA', vol: '1' },
    ];
    const setRows = (r: MxRow[]) => set('_rows', r as any);
    const rxns = num(get(inputs, 'rxns')) ?? 1;
    const overage = num(get(inputs, 'overage')) ?? 10;
    const rxnVol = num(get(inputs, 'rxnVol')) ?? 25;
    const res = masterMix({
      rows: rows.map((r) => ({ name: r.name, perRxn: num(r.vol) ?? 0 })),
      rxns, overagePct: overage, rxnVolUl: rxnVol,
    });
    if (summaryRef && rxns >= 1 && rxnVol > 0) {
      summaryRef.current = { label: `Master mix — ${fmt(rxns)} rxns`, value: `${fmt(res.totalVol)} µL total` };
    }
    body = (
      <div className="px-2.5 py-2">
        <div className="mb-1.5 grid grid-cols-3 gap-x-3">
          <Field label="Reactions" value={get(inputs, 'rxns')} onChange={(v) => set('rxns', v)} />
          <Field label="Overage %" value={get(inputs, 'overage')} onChange={(v) => set('overage', v)} />
          <Field label="Vol / rxn µL" value={get(inputs, 'rxnVol')} onChange={(v) => set('rxnVol', v)} />
        </div>
        <div className="space-y-0.5">
          {rows.map((r, i) => (
            <div key={i} className="flex items-center gap-1">
              <Input className={`${numCls} flex-[2]`} placeholder="Component" value={r.name}
                onChange={(e) => { const n = [...rows]; n[i] = { ...n[i], name: e.target.value }; setRows(n); }}
                onKeyDown={(e) => e.stopPropagation()} />
              <Input className={`${numCls} flex-1`} inputMode="decimal" placeholder="µL/rxn" value={r.vol}
                onChange={(e) => { const n = [...rows]; n[i] = { ...n[i], vol: e.target.value }; setRows(n); }}
                onKeyDown={(e) => e.stopPropagation()} />
              <Button type="button" variant="ghost" size="icon" className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                onClick={() => setRows(rows.filter((_, j) => j !== i))}><X className="h-3 w-3" /></Button>
            </div>
          ))}
          <div className="flex items-center gap-1 text-muted-foreground">
            <span className="flex h-7 flex-[2] items-center rounded-md border border-dashed border-border px-1.5 font-mono text-[11px] italic">Nuclease-free water</span>
            <span className="flex h-7 flex-1 items-center rounded-md border border-dashed border-border px-1.5 font-mono text-[11px]">{fmt(res.waterPerRxn)} (auto)</span>
            <span className="w-6" />
          </div>
        </div>
        <Button type="button" variant="outline" size="sm"
          className="mt-1 h-6 gap-1 px-2 text-[10px] text-muted-foreground"
          onClick={() => setRows([...rows, { name: '', vol: '' }])}>
          <Plus className="h-2.5 w-2.5" /> component
        </Button>
        {rxns >= 1 && rxnVol > 0 && (
          <div className="mt-2 rounded-md border border-border/60">
            <MiniTable
              head={['Component', 'µL/rxn', `Total ×${fmt(rxns * (1 + overage / 100))}`]}
              rows={[
                ...res.components.map((c) => [c.name, fmt(c.perRxn), fmt(c.total)]),
                ['Water', fmt(res.waterPerRxn), fmt(res.waterTotal)],
                ['Σ total', fmt(rxnVol), fmt(res.totalVol)],
              ]}
            />
          </div>
        )}
      </div>
    );
  } else if (calc === 'od') {
    const a260 = num(get(inputs, 'a260')) ?? 0;
    const a280 = num(get(inputs, 'a280'));
    const df = num(get(inputs, 'df')) ?? 1;
    const type = (get(inputs, 'type', 'dsDNA') as keyof typeof OD_FACTORS);
    const res = a260 > 0 ? odConcentration({ a260, dilution: df, type, a280 }) : null;
    if (summaryRef && res) {
      summaryRef.current = { label: `${type} concentration`, value: `${fmt(res.ngUl)} ng/µL` };
    }
    body = (
      <div className="px-2.5 py-2">
        <div className="grid grid-cols-4 gap-x-3 gap-y-1.5">
          <Field label="A260" value={get(inputs, 'a260')} onChange={(v) => set('a260', v)} />
          <Field label="A280 (opt.)" value={get(inputs, 'a280')} onChange={(v) => set('a280', v)} />
          <Field label="Dilution ×" value={get(inputs, 'df')} onChange={(v) => set('df', v)} />
          <div>
            <label className={labelCls}>Type</label>
            <Select value={type} onValueChange={(v) => set('type', v)}>
              <SelectTrigger className={`${unitTriggerCls} w-full`}><SelectValue /></SelectTrigger>
              <SelectContent>
                {Object.keys(OD_FACTORS).map((t) => (
                  <SelectItem key={t} value={t} className="text-xs">{t} (×{OD_FACTORS[t as OdType]})</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        {res && (
          <div className="mt-1.5 space-y-0.5">
            <ResultLine label="Concentration" value={`${fmt(res.ngUl)} ng/µL`} hint={`= ${fmt(res.ngUl)} µg/mL`} />
            {res.ratio !== null && (
              <ResultLine label="A260/A280" value={fmt(res.ratio, 3)} hint={res.purity || ''} warn={res.purity !== 'good'} />
            )}
          </div>
        )}
      </div>
    );
  } else if (calc === 'tm') {
    const salt = num(get(inputs, 'salt')) ?? 50;
    const res = primerTm(get(inputs, 'seq'), salt);
    if (summaryRef && res) {
      summaryRef.current = { label: 'Primer Tm', value: `${fmt(res.recommended, 3)} °C` };
    }
    body = (
      <div className="px-2.5 py-2">
        <label className={labelCls}>Primer sequence (5′→3′)</label>
        <Textarea
          className="min-h-[40px] resize-y px-2 py-1 font-mono text-[11px] uppercase"
          placeholder="ATGCGTACGTTAGC…"
          value={get(inputs, 'seq')}
          onChange={(e) => set('seq', e.target.value)}
          onKeyDown={(e) => e.stopPropagation()}
        />
        <div className="mt-1 w-28">
          <Field label="Salt (mM)" value={get(inputs, 'salt')} onChange={(v) => set('salt', v)} />
        </div>
        {res && (
          <div className="mt-1.5 space-y-0.5">
            <ResultLine label={`Tm — ${res.method}`} value={`${fmt(res.recommended, 3)} °C`} />
            <ResultLine label="Wallace (2·AT+4·GC)" value={`${fmt(res.wallace, 3)} °C`} />
            <ResultLine label="Salt-adjusted" value={res.salted !== null ? `${fmt(res.salted, 3)} °C` : 'n/a (n<6)'} />
            <ResultLine label="Length / GC" value={`${res.n} nt · ${fmt(res.gcPct, 3)}%`} hint={`A${res.a} T${res.t} G${res.g} C${res.c}`} />
          </div>
        )}
      </div>
    );
  } else if (calc === 'convert') {
    const unit = get(inputs, 'unit', 'µM') as Unit;
    const value = num(get(inputs, 'value'));
    const fam = UNITS[unit]?.family as UnitFamily | undefined;
    const equivalents = value !== null && fam
      ? unitsOf(fam).map((u) => ({ u, v: (value * UNITS[unit].factor) / UNITS[u].factor }))
      : [];
    if (summaryRef && value !== null && fam) {
      const a = autoUnit(value * UNITS[unit].factor, fam);
      summaryRef.current = { label: `${fmt(value)} ${unit}`, value: `${fmt(a.value)} ${a.unit}` };
    }
    body = (
      <div className="px-2.5 py-2">
        <div className="grid grid-cols-2 gap-x-3">
          <Field label="Value" value={get(inputs, 'value')} onChange={(v) => set('value', v)} />
          <div>
            <label className={labelCls}>Unit</label>
            <Select value={unit} onValueChange={(v) => set('unit', v)}>
              <SelectTrigger className={`${unitTriggerCls} w-full`}><SelectValue /></SelectTrigger>
              <SelectContent>
                {UNIT_FAMILIES.map((f) => (
                  <SelectGroup key={f}>
                    <SelectLabel className="text-[9px] uppercase tracking-wide">{f}</SelectLabel>
                    {unitsOf(f).map((u) => <SelectItem key={u} value={u} className="font-mono text-xs">{u}</SelectItem>)}
                  </SelectGroup>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        {equivalents.length > 0 && (
          <div className="mt-1.5 space-y-0.5">
            {equivalents.map((e) => (
              <ResultLine key={e.u} label={e.u} value={fmt(e.v, 5)} />
            ))}
          </div>
        )}
      </div>
    );
  }

  return <>{body}</>;
}

/* ─── notebook node view — card + type picker + send-to-datasheet ─── */

export function CalcView({ node, updateAttributes, editor, getPos }: any) {
  const calc: string = node.attrs.calc || 'dilution';
  const inputs: Inputs = node.attrs.inputs || {};
  const set = (k: string, v: string) => updateAttributes({ inputs: { ...inputs, [k]: v } });
  const summaryRef = useRef<{ label: string; value: string } | null>(null);

  const sendToSheet = () => {
    const s = summaryRef.current;
    if (!s || !editor) return;
    let targetPos = -1;
    let target: any = null;
    const pos = typeof getPos === 'function' ? getPos() : -1;
    editor.state.doc.descendants((n: any, p: number) => {
      if (targetPos === -1 && n.type.name === 'datasheet' && p > pos) {
        targetPos = p;
        target = n;
        return false;
      }
      return true;
    });
    if (target && targetPos >= 0) {
      const cols = (target.attrs.columns?.length || 0) >= 2
        ? target.attrs.columns
        : [{ title: 'Item', type: 'text' }, { title: 'Value', type: 'text' }];
      const rows = [...(target.attrs.rows || []), [s.label, s.value]];
      editor.chain().command(({ tr }: any) => {
        tr.setNodeMarkup(targetPos, undefined, { ...target.attrs, columns: cols, rows });
        return true;
      }).run();
    } else {
      editor.chain().insertContentAt(pos + node.nodeSize, {
        type: 'datasheet',
        attrs: {
          columns: [{ title: 'Item', type: 'text' }, { title: 'Value', type: 'text' }],
          rows: [[s.label, s.value]],
        },
      }).run();
    }
  };

  return (
    <NodeViewWrapper className={cardCls} data-drag-handle contentEditable={false}>
      <div className={headerCls}>
        <BlockGrip />
        <Calculator className="h-3 w-3 text-muted-foreground" />
        <Select value={calc} onValueChange={(v) => updateAttributes({ calc: v })}>
          <SelectTrigger className="h-6 w-auto gap-1 border-transparent bg-transparent px-1 text-[11px] font-medium shadow-none hover:border-border">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CALC_TYPES.map((t) => <SelectItem key={t.id} value={t.id} className="text-xs">{t.label}</SelectItem>)}
          </SelectContent>
        </Select>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="ml-auto h-6 gap-1 px-1.5 text-[9px] text-muted-foreground"
          title="Append the result as a row in the next datasheet (or create one below)"
          onClick={sendToSheet}
        >
          <Table2 className="h-2.5 w-2.5" /> → datasheet
        </Button>
      </div>
      <CalcBody calc={calc} inputs={inputs} set={set} summaryRef={summaryRef} />
    </NodeViewWrapper>
  );
}

