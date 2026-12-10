// A control in the story that opens a region below it (a button with aria-controls and aria-expanded, as See what changed
// opening the comparison) grows its turn: the story, following its end, would scroll what opened out of sight above, so
// the tap looks dead on a phone. After such a tap the story stops following where the reader acted: where it is when the
// control is still in view, else with the control near its top (useStoryFollow's holdAt). A menu button is not one.

/** Room kept above the control shown near the story's top (px). */
const ROOM = 16;

/**
 * After a click on `target` in the story `box`: once the click's update has drawn (`schedule`, a frame), a control that
 * opened its region holds the story with the control in view. Anything else is left as it is.
 */
export function revealOpened(box: HTMLElement, target: EventTarget | null, holdAt: (top: number) => void,
  schedule: (run: () => void) => void = (run) => { requestAnimationFrame(run); }): void {
  const control = target instanceof Element ? target.closest<HTMLElement>("button[aria-controls][aria-expanded]:not([aria-haspopup])") : null;
  if (control === null || !box.contains(control)) return;
  schedule(() => {
    if (control.getAttribute("aria-expanded") !== "true" || !control.isConnected) return;
    const region = control.ownerDocument.getElementById(control.getAttribute("aria-controls") ?? "");
    if (region === null || !box.contains(region)) return;
    const frame = box.getBoundingClientRect(), shape = control.getBoundingClientRect();
    const inView = shape.top >= frame.top && shape.bottom <= frame.bottom;
    holdAt(inView ? box.scrollTop : Math.max(0, Math.floor(box.scrollTop + shape.top - frame.top - ROOM)));
  });
}
