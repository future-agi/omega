// Lightweight signal for opening the conversations rail without pulling ThreadsRail into the initial bundle.
export const RAIL_OPEN_EVENT = "omega-studio-rail-open";

/** Opens the rail of the page (an answer's ⋯ > Show conversations). */
export function requestRailOpen(): void {
  window.dispatchEvent(new Event(RAIL_OPEN_EVENT));
}
