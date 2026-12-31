// Where a ⋯ menu opens: one rule for the rail's menus and the chat's. The menu sits in the page's top layer (a manual popover,
// where the browser has them) at fixed coordinates from its ⋯, so no scroll box cuts it and nothing draws over it, kept 8 px
// inside the window: right-aligned to the ⋯ (from the ⋯'s left edge when that would cross the window's left edge), below the ⋯
// when it fits, else above, else as low as it fits whole; cut to the window, and scrolled inside itself, only when taller than
// it. It follows its ⋯ when anything scrolls and when the window resizes, and is placed again when its own size changes (items added
// or a line read later while it is open), where the browser can observe that. Its place in the DOM, focus and keys stay as they were.

import { useLayoutEffect, type RefObject } from "react";

export interface MenuPlace { readonly top: number; readonly left: number; readonly maxHeight?: number }

export interface MenuBounds {
  /** Caps an upward menu to the room above its ⋯ instead of shifting down across the ⋯ or a rail footer. */
  readonly capAbove?: boolean | undefined;
  /** Optional bottom edge (such as a rail footer's top) that an upward menu clears. */
  readonly ceiling?: number | undefined;
}

export interface MenuPlaceOptions {
  /** Caps an upward menu to the room above its ⋯ when neither side fits whole. */
  readonly capAbove?: boolean | undefined;
}

/** `anchor`: the ⋯'s box; `size`: the menu's full size; `view`: the window's; `gap`: the menu's offset from the ⋯. */
export function menuPlace(
  anchor: { readonly top: number; readonly bottom: number; readonly left: number; readonly right: number },
  size: { readonly width: number; readonly height: number }, view: { readonly width: number; readonly height: number }, gap = 2, edge = 8, bounds?: MenuBounds
): MenuPlace {
  const end = anchor.right - size.width;
  const left = Math.max(edge, Math.min(end < edge ? anchor.left : end, view.width - edge - size.width));
  const fitsBelowView = size.height <= view.height - edge - anchor.bottom - gap;
  const fitsBelowCeiling = bounds?.capAbove === true && bounds.ceiling !== undefined
    ? size.height <= Math.min(view.height - edge, bounds.ceiling) - anchor.bottom - gap
    : fitsBelowView;
  const aboveEnd = bounds?.capAbove === true && bounds.ceiling !== undefined
    ? Math.min(anchor.top - gap, bounds.ceiling)
    : anchor.top - gap;
  const fitsAbove = size.height <= aboveEnd - edge;
  const fitsBelow = fitsBelowCeiling || (fitsBelowView && !fitsAbove);
  if (bounds?.capAbove === true && !fitsBelow && !fitsAbove) {
    const maxHeight = Math.max(0, aboveEnd);
    if (size.height <= maxHeight) return { top: maxHeight - size.height, left };
    return { top: 0, left, maxHeight };
  }
  const room = view.height - 2 * edge;
  if (size.height > room) return { top: edge, left, maxHeight: room };
  const top = fitsBelow ? anchor.bottom + gap : fitsAbove ? aboveEnd - size.height : view.height - edge - size.height;
  return { top, left };
}

/** Places the open `menu` from its ⋯ (`anchor`) while `open`. */
export function useMenuPlace(
  menu: RefObject<HTMLElement | null>, anchor: RefObject<HTMLElement | null>, open = true, options?: MenuPlaceOptions
): void {
  const capAbove = options?.capAbove === true;
  useLayoutEffect(() => {
    const list = menu.current;
    if (!open || list === null) return;
    if (typeof list.showPopover === "function") { list.popover = "manual"; list.showPopover(); }
    const place = () => {
      const at = anchor.current?.getBoundingClientRect();
      if (at === undefined) return;
      const foot = capAbove ? anchor.current?.closest?.(".rail")?.querySelector("footer.rail-foot")?.getBoundingClientRect() : undefined;
      const bounds: MenuBounds | undefined = capAbove
        ? { capAbove: true, ceiling: foot !== undefined && foot.height > 0 ? foot.top : undefined }
        : undefined;
      const view = { width: window.innerWidth, height: window.innerHeight };
      // Measured from the window's left edge, so its width is its own, not what room is left where it last opened.
      list.style.left = "0px";
      const height = list.scrollHeight + list.offsetHeight - list.clientHeight;
      const first = menuPlace(at, { width: list.offsetWidth, height }, view, 2, 8, bounds);
      const nextMax = first.maxHeight === undefined ? "" : `${first.maxHeight}px`;
      const maxChanged = list.style.maxHeight !== nextMax;
      list.style.maxHeight = nextMax;
      // Re-measure width after maxHeight changes so a vertical scrollbar keeps right-edge alignment.
      const where = maxChanged ? menuPlace(at, { width: list.offsetWidth, height }, view, 2, 8, bounds) : first;
      list.style.top = `${where.top}px`;
      list.style.left = `${where.left}px`;
    };
    const onScroll = (event: Event) => { if (event.target !== list) place(); };
    place();
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    const sized = typeof ResizeObserver === "function" ? new ResizeObserver(place) : undefined;
    sized?.observe(list);
    return () => { window.removeEventListener("scroll", onScroll, true); window.removeEventListener("resize", place); sized?.disconnect(); };
  }, [menu, anchor, open, capAbove]);
}
