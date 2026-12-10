// The WAI-ARIA menu button's keys, for every ⋯ menu on the page: one concern. ArrowDown and ArrowUp move between the
// menu's items and wrap, Home and End go to the first and last. Opening from the button with ArrowDown or ArrowUp
// lands on the first or the last item; Enter and Space on an item are the item's own click (a button).

/** The menu's items that can take focus, in order. */
export function menuItems(menu: HTMLElement | null): HTMLElement[] {
  if (menu === null) return [];
  return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]')]
    .filter((item) => !item.hasAttribute("disabled") && item.getAttribute("aria-disabled") !== "true");
}

/** Focuses the menu's first item ("first") or its last ("last"). */
export function focusMenuItem(menu: HTMLElement | null, which: "first" | "last"): void {
  const items = menuItems(menu);
  (which === "first" ? items[0] : items.at(-1))?.focus();
}

/** Moves focus inside an open menu for ArrowDown, ArrowUp, Home and End; true when the key was one of them. */
export function moveInMenu(menu: HTMLElement | null, key: string): boolean {
  const items = menuItems(menu);
  if (items.length === 0 || !["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return false;
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = key === "Home" ? 0 : key === "End" ? items.length - 1
    : key === "ArrowDown" ? (at + 1) % items.length : (at <= 0 ? items.length : at) - 1;
  items[next]!.focus();
  return true;
}
