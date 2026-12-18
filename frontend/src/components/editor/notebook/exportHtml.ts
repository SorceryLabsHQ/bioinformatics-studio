/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Serialize a notebook doc (TipTap JSON) → standalone styled HTML for export/sharing. */

const esc = (s: unknown): string =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function marks(text: string, mk: any[] = []): string {
  let out = esc(text);
  for (const m of mk) {
    if (m.type === 'bold') out = `<strong>${out}</strong>`;
    else if (m.type === 'italic') out = `<em>${out}</em>`;
    else if (m.type === 'code') out = `<code>${out}</code>`;
    else if (m.type === 'strike') out = `<del>${out}</del>`;
    else if (m.type === 'link') out = `<a href="${esc(m.attrs?.href)}">${out}</a>`;
  }
  return out;
}

function inline(nodes: any[] = []): string {
  return nodes
    .map((n) => {
      if (n.type === 'text') return marks(n.text, n.marks);
      if (n.type === 'entityChip') return `<span class="chip">◆ ${esc(n.attrs?.src?.split('/').pop() || 'entity')}</span>`;
      if (n.type === 'hardBreak') return '<br/>';
      return block(n);
    })
    .join('');
}

function kvTable(obj: Record<string, unknown>, skip = /^_/): string {
  const rows = Object.entries(obj).filter(([k]) => !skip.test(k));
  if (!rows.length) return '';
  return `<table class="kv">${rows.map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</td></tr>`).join('')}</table>`;
}

function datasheetHtml(attrs: any): string {
  const cols = attrs?.columns || [];
  const rows = attrs?.rows || [];
  const head = cols.length ? `<tr><th>#</th>${cols.map((c: any, i: number) => `<th>${esc(c.title || String.fromCharCode(65 + i))}</th>`).join('')}</tr>` : '';
  const body = rows.map((r: string[], ri: number) => `<tr><td class="gutter">${ri + 1}</td>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('');
  return `<div class="blk"><div class="blk-h">Datasheet</div><table>${head}${body}</table></div>`;
}

function queryResultHtml(res: any, title: string): string {
  if (!res?.columns) return `<div class="blk"><div class="blk-h">${title}</div><p class="muted">(not run)</p></div>`;
  const head = `<tr>${res.columns.map((c: string) => `<th>${esc(c)}</th>`).join('')}</tr>`;
  const body = (res.rows || []).slice(0, 200).map((r: any[]) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('');
  return `<div class="blk"><div class="blk-h">${title}</div><table>${head}${body}</table></div>`;
}

function block(n: any): string {
  const c = n.content || [];
  switch (n.type) {
    case 'heading': {
      const l = Math.min(Math.max(n.attrs?.level || 2, 1), 4);
      return `<h${l}>${inline(c)}</h${l}>`;
    }
    case 'paragraph': return `<p>${inline(c)}</p>`;
    case 'bulletList': return `<ul>${c.map(block).join('')}</ul>`;
    case 'orderedList': return `<ol>${c.map(block).join('')}</ol>`;
    case 'listItem': return `<li>${c.map(block).join('')}</li>`;
    case 'taskList': return `<ul class="tasks">${c.map(block).join('')}</ul>`;
    case 'taskItem': {
      const done = n.attrs?.checked;
      return `<li class="${done ? 'done' : ''}"><input type="checkbox" disabled ${done ? 'checked' : ''}/> ${c.map(block).join('')}</li>`;
    }
    case 'blockquote': return `<blockquote>${c.map(block).join('')}</blockquote>`;
    case 'codeBlock': return `<pre><code>${esc(c.map((x: any) => x.text).join(''))}</code></pre>`;
    case 'horizontalRule': return '<hr/>';
    case 'table': return `<table>${c.map(block).join('')}</table>`;
    case 'tableRow': return `<tr>${c.map(block).join('')}</tr>`;
    case 'tableHeader': return `<th>${c.map(block).join('')}</th>`;
    case 'tableCell': return `<td>${c.map(block).join('')}</td>`;
    case 'datasheet': return datasheetHtml(n.attrs);
    case 'calcBlock': {
      const label = n.attrs?.calc || 'calculator';
      return `<div class="blk"><div class="blk-h">Calculator — ${esc(label)}</div>${kvTable(n.attrs?.inputs || {})}</div>`;
    }
    case 'bufferBlock': {
      return `<div class="blk"><div class="blk-h">Buffer — ${esc(n.attrs?.recipe)} (${esc(n.attrs?.volMl)} mL)</div><p class="muted">Weigh-out per recipe at export time.</p></div>`;
    }
    case 'timerBlock': {
      return `<div class="blk"><div class="blk-h">Timer — ${esc(n.attrs?.label || '')}</div><p class="muted">${Math.round((n.attrs?.totalSec || 0) / 60)} min</p></div>`;
    }
    case 'sequenceBlock': {
      return `<div class="blk"><div class="blk-h">Sequence</div><p class="muted">${esc(n.attrs?.src)}</p></div>`;
    }
    case 'fileTable': {
      const res = n.attrs?.mode === 'snapshot' ? n.attrs?.snapshot : null;
      return res ? queryResultHtml(res, `Table — ${esc(n.attrs?.src)}`) : `<div class="blk"><div class="blk-h">Table — ${esc(n.attrs?.src)}</div><p class="muted">live file reference</p></div>`;
    }
    case 'queryBlock': {
      const res = n.attrs?.mode === 'snapshot' ? n.attrs?.snapshot : null;
      const sql = n.attrs?.sql ? `<pre><code>${esc(n.attrs.sql)}</code></pre>` : '';
      return `<div class="blk"><div class="blk-h">SQL query</div>${sql}${res ? queryResultHtml(res, 'Result') : '<p class="muted">(live — result not embedded)</p>'}</div>`;
    }
    case 'dbImport': {
      const s = n.attrs?.summary;
      const tables = s?.tables?.map((t: any) => `${esc(t.table)} (${t.rows} rows)`).join(', ');
      return `<div class="blk"><div class="blk-h">CSV → Database</div><p class="muted">${esc(s?.db_path || n.attrs?.db_path || '')}${tables ? ` — ${tables}` : ''}</p></div>`;
    }
    case 'nbkImage': return `<figure class="blk"><div class="blk-h">Image</div><figcaption class="muted">${esc(n.attrs?.src)}</figcaption></figure>`;
    case 'nbkStructure': return `<div class="blk"><div class="blk-h">Structure</div><p class="muted">${esc(n.attrs?.src || n.attrs?.pdb_id || '')}</p></div>`;
    case 'nbkNodeOutput': return `<div class="blk"><div class="blk-h">Node output — ${esc(n.attrs?.title || n.attrs?.node_id)}</div><p class="muted">${n.attrs?.mode === 'snapshot' ? 'snapshot' : 'live — open the notebook to view'}</p></div>`;
    case 'nbkColumns':
      return `<div style="display:flex;gap:8px;align-items:stretch">${(n.content || []).map((col: any) => `<div style="flex:0 0 ${col.attrs?.width ?? 50}%;min-width:0">${(col.content || []).map(block).join('')}</div>`).join('')}</div>`;
    case 'nbkColumn': return c.map(block).join('');
    default: return c.length ? c.map(block).join('') : '';
  }
}

export function exportNotebookHtml(doc: any, title: string): string {
  const body = (doc?.content || []).map(block).join('\n');
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  body { font-family: -apple-system, 'Segoe UI', sans-serif; max-width: 780px; margin: 2rem auto; padding: 0 1rem; color: #1c1c1e; line-height: 1.65; font-size: 14px; }
  h1 { border-bottom: 1px solid #ddd; padding-bottom: .3em; }
  hr { border: 0; height: 2px; background: #8884; margin: 1.6em 0; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; margin: .4em 0; }
  th, td { border: 1px solid #ddd; padding: 3px 8px; text-align: left; }
  th { background: #f4f4f5; } td.gutter { background: #fafafa; color: #999; }
  code, pre { font-family: ui-monospace, Menlo, monospace; font-size: .85em; background: #f4f4f5; border-radius: 4px; }
  code { padding: 1px 5px; } pre { padding: .7em .9em; overflow-x: auto; }
  .blk { border: 1px solid #ddd; border-radius: 8px; margin: .8em 0; overflow: hidden; }
  .blk-h { background: #f4f4f5; padding: 4px 10px; font-size: 11px; font-weight: 600; color: #666; }
  .blk > p, .blk > table, .blk > pre { margin: 0; }
  .blk table { border: 0; } .blk td, .blk th { border-color: #eee; border-width: 0 0 1px; }
  .muted { color: #888; font-size: 11px; padding: 4px 10px; }
  .chip { background: #ede9fe; color: #6d28d9; border-radius: 999px; padding: 0 8px; font-size: 11px; }
  ul.tasks { list-style: none; padding-left: .4em; }
  ul.tasks li { margin: .05em 0; }
  ul.tasks li p { margin: 0; display: inline; }
  ul.tasks li.done { color: #888; text-decoration: line-through; }
  .kv td:first-child { color: #777; width: 40%; }
  .stamp { color: #999; font-size: 11px; margin-bottom: 2rem; }
</style></head><body>
<h1>${esc(title)}</h1>
<p class="stamp">Exported ${esc(new Date().toLocaleString())} — Sorcery Studio notebook</p>
${body}
</body></html>`;
}
