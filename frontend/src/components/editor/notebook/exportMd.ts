/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Serialize a notebook doc (TipTap JSON) → Markdown. */

const escCell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

function marks(text: string, mk: any[] = []): string {
  let out = text;
  for (const m of mk) {
    if (m.type === 'bold') out = `**${out}**`;
    else if (m.type === 'italic') out = `*${out}*`;
    else if (m.type === 'code') out = `\`${out}\``;
    else if (m.type === 'strike') out = `~~${out}~~`;
    else if (m.type === 'link') out = `[${out}](${m.attrs?.href || ''})`;
  }
  return out;
}

function inline(nodes: any[] = []): string {
  return nodes
    .map((n) => {
      if (n.type === 'text') return marks(n.text, n.marks);
      if (n.type === 'entityChip') return `**◆ ${n.attrs?.src?.split('/').pop() || 'entity'}**`;
      if (n.type === 'hardBreak') return '  \n';
      return block(n);
    })
    .join('');
}

function mdTable(headers: string[], rows: string[][]): string {
  if (!headers.length) return '';
  const head = `| ${headers.map(escCell).join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${r.map(escCell).join(' | ')} |`).join('\n');
  return `${head}\n${sep}\n${body}`;
}

function block(n: any): string {
  const c = n.content || [];
  switch (n.type) {
    case 'heading': return `${'#'.repeat(Math.min(Math.max(n.attrs?.level || 2, 1), 6))} ${inline(c)}\n`;
    case 'paragraph': return `${inline(c)}\n`;
    case 'bulletList': return c.map((x: any) => listItem(x, '- ')).join('');
    case 'orderedList': return c.map((x: any, i: number) => listItem(x, `${i + 1}. `)).join('');
    case 'listItem': return `${inline(n.content?.[0]?.content || [])}\n`;
    case 'taskList': return c.map((x: any) => listItem(x, `- [${x.attrs?.checked ? 'x' : ' '}] `)).join('');
    case 'taskItem': return `- [${n.attrs?.checked ? 'x' : ' '}] ${inline(n.content?.[0]?.content || [])}\n`;
    case 'blockquote': return `> ${c.map(block).join('').replace(/\n/g, '\n> ')}\n`;
    case 'codeBlock': return `\`\`\`\n${c.map((x: any) => x.text).join('')}\n\`\`\`\n`;
    case 'horizontalRule': return '\n---\n';
    case 'table': {
      const rows: string[][] = c.map((r: any) =>
        (r.content || []).map((cell: any) =>
          (cell.content || []).map((p: any) => inline(p.content)).join(' ').trim()
        )
      );
      return rows.length ? `\n${mdTable(rows[0], rows.slice(1))}\n` : '';
    }
    case 'datasheet': {
      const cols = n.attrs?.columns || [];
      const headers = ['#', ...cols.map((x: any, i: number) => x.title || String.fromCharCode(65 + i))];
      const rows = (n.attrs?.rows || []).map((r: string[], i: number) => [String(i + 1), ...r.map(String)]);
      return `\n**Datasheet**\n\n${mdTable(headers, rows)}\n`;
    }
    case 'calcBlock': {
      const inputs = Object.entries(n.attrs?.inputs || {}).filter(([k]) => !k.startsWith('_'));
      const rows = inputs.map(([k, v]) => [k, typeof v === 'object' ? JSON.stringify(v) : String(v)]);
      return `\n**Calculator — ${n.attrs?.calc}**\n\n${mdTable(['input', 'value'], rows)}\n`;
    }
    case 'bufferBlock': return `\n> 🧪 **Buffer** — ${n.attrs?.recipe}, make ${n.attrs?.volMl} mL\n`;
    case 'timerBlock': return `\n> ⏱ **Timer** — ${n.attrs?.label || ''} (${Math.round((n.attrs?.totalSec || 0) / 60)} min)\n`;
    case 'sequenceBlock': return `\n> 🧬 **Sequence** — \`${n.attrs?.src}\`\n`;
    case 'fileTable': return mdOrNote(n.attrs, `Table — \`${n.attrs?.src}\``);
    case 'queryBlock': {
      const sql = n.attrs?.sql ? `\n\`\`\`sql\n${n.attrs.sql}\n\`\`\`\n` : '';
      const res = n.attrs?.mode === 'snapshot' ? n.attrs?.snapshot : null;
      const tbl = res?.columns
        ? mdTable(res.columns, (res.rows || []).slice(0, 100).map((r: any[]) => r.map(String)))
        : '_live — result not embedded_';
      return `\n**SQL query**\n${sql}\n${tbl}\n`;
    }
    case 'dbImport': {
      const s = n.attrs?.summary;
      const tables = s?.tables?.map((t: any) => `\`${t.table}\` (${t.rows} rows)`).join(', ');
      return `\n> 💾 **CSV → Database** — \`${s?.db_path || n.attrs?.db_path || ''}\`${tables ? ` — ${tables}` : ''}\n`;
    }
    case 'nbkImage': return `\n![image](${n.attrs?.src})\n`;
    case 'nbkStructure': return `\n> 🔬 **Structure** — \`${n.attrs?.src || n.attrs?.pdb_id || ''}\`\n`;
    case 'nbkNodeOutput': return `\n> ▶ **Node output** — ${n.attrs?.title || n.attrs?.node_id} _(${n.attrs?.mode === 'snapshot' ? 'snapshot' : 'live'})_\n`;
    default: return c.length ? c.map(block).join('') : '';
  }
}

function listItem(n: any, prefix: string): string {
  const inner = (n.content || [])
    .map((x: any) => (x.type === 'paragraph' ? inline(x.content) : block(x)))
    .join('\n');
  return `${prefix}${inner}\n`;
}

function mdOrNote(attrs: any, title: string): string {
  const res = attrs?.mode === 'snapshot' ? attrs?.snapshot : null;
  if (!res?.columns) return `\n**${title}** — _live file reference_\n`;
  return `\n**${title}**\n\n${mdTable(res.columns, (res.rows || []).slice(0, 200).map((r: any[]) => r.map(String)))}\n`;
}

/** Markdown for the doc's blocks only (no title/export header). */
export function notebookBodyMd(doc: any): string {
  return (doc?.content || []).map(block).join('\n');
}

export function exportNotebookMd(doc: any, title: string): string {
  return `# ${title}\n\n_Exported ${new Date().toLocaleString()} — Sorcery Studio notebook_\n\n${notebookBodyMd(doc)}`;
}
