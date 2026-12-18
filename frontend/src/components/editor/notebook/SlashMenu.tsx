/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

'use client';

import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ReactRenderer } from '@tiptap/react';
import { File, SquareSlash } from 'lucide-react';

export interface SlashItem {
  title: string;
  subtitle?: string;
  icon?: React.ComponentType<{ className?: string }>;
  [key: string]: unknown;
}

interface ListProps {
  items: SlashItem[];
  command: (item: SlashItem) => void;
  query?: string;
}

/** Section header shown when the item group changes mid-list (like the AI chat menu). */
const groupOf = (item: SlashItem): string | null => {
  if (item.title.startsWith('Calc:')) return 'Calculators';
  if (item.title.startsWith('Protocol:')) return 'Protocols';
  return null;
};

export const SlashMenuList = forwardRef<{ onKeyDown: (e: { event: KeyboardEvent }) => boolean }, ListProps>(
  (props, ref) => {
    const [index, setIndex] = useState(0);
    const listRef = useRef<HTMLDivElement>(null);
    // latest values for the imperative key handler (it's invoked by
    // ProseMirror outside React's render cycle)
    const live = useRef({ index: 0, items: props.items, command: props.command });
    live.current = { index, items: props.items, command: props.command };

    // reset the highlight only when the list CONTENT changes — the host
    // hands over a fresh array on every update, which must not undo arrows
    const itemsKey = props.items.map((i) => i.title).join('\u0000');
    useEffect(() => setIndex(0), [itemsKey]);

    // Keep the keyboard-selected item inside the visible scroll area
    useEffect(() => {
      listRef.current
        ?.querySelector(`[data-idx="${index}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    }, [index]);

    useImperativeHandle(ref, () => ({
      onKeyDown: ({ event }: { event: KeyboardEvent }) => {
        const { index: cur, items, command } = live.current;
        const n = items.length;
        if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
          event.preventDefault();
          if (!n) return true;
          const next = event.key === 'ArrowUp' ? (cur + n - 1) % n : (cur + 1) % n;
          live.current.index = next;
          setIndex(next);
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          const item = items[cur];
          if (!item) return false;
          event.preventDefault();
          command(item);
          return true;
        }
        return false;
      },
    }), []);

    const query = (props as any).query || '';

    return (
      <div className="w-72 rounded-lg border border-border bg-popover shadow-md">
        <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5">
          <SquareSlash className="h-3.5 w-3.5 shrink-0 opacity-50" />
          <span className="flex h-5 items-center text-xs text-muted-foreground">
            {query ? `/${query}` : 'Type to filter…'}
          </span>
        </div>
        <div
          ref={listRef}
          className="nbk-slash-scroll max-h-[280px] overscroll-contain overflow-y-auto p-1"
          onWheel={(e) => e.stopPropagation()}
        >
          {!props.items.length && (
            <div className="flex items-center p-4 text-xs text-muted-foreground">No matches</div>
          )}
          {props.items.map((item, i) => {
            const Icon = item.icon || File;
            const group = groupOf(item);
            const showHeader = group && (i === 0 || groupOf(props.items[i - 1]) !== group);
            return (
              <React.Fragment key={i}>
                {showHeader && (
                  <div className="px-2 pb-0.5 pt-1.5 text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                    {group}
                  </div>
                )}
                <button
                  type="button"
                  data-idx={i}
                  className={`flex w-full items-center gap-2 rounded-sm px-2 py-1 text-left outline-none transition-colors hover:bg-accent ${
                    i === index ? 'bg-accent' : ''
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    props.command(item);
                  }}
                  onMouseMove={() => i !== index && setIndex(i)}
                >
                  <Icon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                    {item.title}
                  </span>
                  {item.subtitle && (
                    <span className="ml-auto max-w-[45%] shrink-0 truncate text-[10px] text-muted-foreground/60">
                      {item.subtitle}
                    </span>
                  )}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      </div>
    );
  }
);
SlashMenuList.displayName = 'SlashMenuList';

export function renderSlashMenu() {
  let renderer: ReactRenderer | null = null;
  let popup: HTMLDivElement | null = null;
  let lastRect: DOMRect | null = null;

  const place = (rect?: DOMRect | null) => {
    if (!popup) return;
    if (rect) lastRect = rect;
    if (!lastRect) return;
    const menuH = popup.offsetHeight || 260;
    const menuW = popup.offsetWidth || 256;
    let top = lastRect.bottom + 6;
    // Flip above the caret when the menu would overflow the viewport bottom
    if (top + menuH > window.innerHeight - 8) {
      top = Math.max(8, lastRect.top - menuH - 6);
    }
    const left = Math.min(Math.max(8, lastRect.left), window.innerWidth - menuW - 8);
    popup.style.top = `${top}px`;
    popup.style.left = `${left}px`;
  };

  return {
    onStart: (props: any) => {
      renderer = new ReactRenderer(SlashMenuList as any, {
        props,
        editor: props.editor,
      });
      popup = document.createElement('div');
      popup.style.position = 'fixed';
      popup.style.zIndex = '9999';
      popup.appendChild(renderer.element as HTMLElement);
      document.body.appendChild(popup);
      place(props.clientRect?.());
      requestAnimationFrame(() => place());
    },
    onUpdate: (props: any) => {
      renderer?.updateProps(props);
      place(props.clientRect?.());
    },
    onKeyDown: (props: any) => {
      if (props.event.key === 'Escape') {
        props.event.preventDefault();
        return true;
      }
      return (renderer?.ref as any)?.onKeyDown?.(props) ?? false;
    },
    onExit: () => {
      popup?.remove();
      popup = null;
      renderer?.destroy();
      renderer = null;
    },
  };
}
