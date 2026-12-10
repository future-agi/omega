// The drawer in the map pane (the run record, a sheet, Events or Timing): the pane child that is not its head, its canvas
// or the map's own message box (.map-run). Below 1024 px focus moves there when the drawer opens.

/** The map pane's drawer surface, or null while none is open. */
export function mapDrawerSurface(pane: HTMLElement | null | undefined): HTMLElement | null {
  return pane?.querySelector<HTMLElement>(":scope > :not(.map-head):not(.map-view):not(.map-run)") ?? null;
}
