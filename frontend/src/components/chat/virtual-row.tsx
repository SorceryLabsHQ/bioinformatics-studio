/* Copyright 2026 Sorcery Labs, Inc.
 * SPDX-License-Identifier: Apache-2.0 */

/* Scroll-windowed row — the memory bound for very long chats.

A chat that runs for weeks would otherwise keep every bubble, markdown
tree and tool card mounted in the DOM forever: hundreds of thousands
of nodes with layout+paint backing is where the browser memory goes.
This wrapper unmounts content that sits far outside the viewport and
replaces it with a placeholder at the row's last measured height, so
scroll geometry never moves and memory stays bounded no matter how
long the transcript gets. Content re-mounts as the row approaches the
viewport again — the data was never gone, only its rendering.

Three deliberate properties:

- MARGIN of slack either side means the user effectively never sees a
  placeholder, and rows they interact with (expanded tool cards,
  selections) almost never unmount — collapse only happens far away.
- content-visibility:auto rides on expanded rows too, so even the one
  initial full-mount pass skips rendering work for offscreen rows in
  browsers that support it (the `auto` intrinsic size remembers each
  row's measured height between states).
- environments without the observers (jsdom tests, ancient browsers)
  render everything — the pre-virtualization behavior, so nothing in
  the test suite needs to know this exists.

Trade-offs, accepted: browser find-in-page only covers mounted rows,
and component-local state (an expanded card) resets if the row is
scrolled far away — the same trade every virtualized chat surface
makes. */

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react"

/* px of slack beyond each viewport edge before a row collapses —
 * large enough that pop-in is invisible in normal scrolling, small
 * enough that the live set stays a few dozen rows */
const MARGIN = 1500

export function VirtualRow({
  rootRef,
  children,
}: {
  /** the scroll container — observed as the intersection root */
  rootRef: RefObject<HTMLDivElement | null>
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  /* last measured content height — drives the placeholder. In a ref,
   * not state: it changes with every resize and none of those writes
   * are render-relevant until a collapse reads it */
  const measured = useRef(0)
  const [collapsed, setCollapsed] = useState(false)
  const supported =
    typeof IntersectionObserver !== "undefined" &&
    typeof ResizeObserver !== "undefined"

  useEffect(() => {
    if (!supported) return
    const el = ref.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1]
        /* never collapse an unmeasured row — its true height is
         * unknown and a 0px placeholder would corrupt the scroll
         * geometry. Rows mount expanded, so the first layout pass
         * measures everything and this only guards the race where
         * the IO callback beats the first RO sample. */
        if (e.isIntersecting) {
          setCollapsed(false)
        } else if (measured.current > 0) {
          setCollapsed(true)
        }
      },
      {
        root: rootRef.current,
        rootMargin: `${MARGIN}px 0px ${MARGIN}px 0px`,
      }
    )
    io.observe(el)
    const ro = new ResizeObserver(() => {
      /* the wrapper's height while expanded IS the content height —
       * tool cards expanding, images settling, font swaps all land
       * here. Collapsed it equals the placeholder height, so writing
       * it back unconditionally is a harmless no-op in that state. */
      if (el.offsetHeight > 0) measured.current = el.offsetHeight
    })
    ro.observe(el)
    return () => {
      io.disconnect()
      ro.disconnect()
    }
    // rootRef is a stable object — the container outlives every row
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [supported])

  if (!supported) return <div ref={ref}>{children}</div>

  const style: CSSProperties = collapsed
    ? { height: measured.current }
    : {
        /* cheap even while mounted: the browser skips layout+paint
         * for offscreen rows; `auto` reuses the last real size as the
         * estimate once the row has rendered once, so the scrollbar
         * barely notices the skip */
        contentVisibility: "auto",
        containIntrinsicSize: `auto ${measured.current || 120}px`,
      }

  return (
    <div ref={ref} style={style}>
      {collapsed ? null : children}
    </div>
  )
}
