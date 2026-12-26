// A key stands for a button: `a` for Approve, `r` for Reject (one concern). It may press only what the person has in front of
// them. In a low window the card opens with its question alone in view, and a payment could be approved before a line of it was
// read. So a key whose button is out of view brings the card to it first, with the beginning of what is asked where both fit.

/** The room kept around what is brought into view. */
const GAP = 8;

interface Span {
  readonly top: number;
  readonly bottom: number;
}

const scrolls = (element: Element): boolean =>
  /(auto|scroll)/.test(getComputedStyle(element).overflowY) &&
  element.scrollHeight > element.clientHeight;

/** What of the page can be seen where `element` is: the window, less what each box around it cuts off, less the card's sticky head. */
function viewAt(element: Element, around: Element | null = element.parentElement): Span {
  let top = 0;
  let bottom = window.innerHeight;
  for (let at = around; at !== null && at !== document.body; at = at.parentElement) {
    if (!/(auto|scroll|hidden|clip)/.test(getComputedStyle(at).overflowY)) continue;
    const box = at.getBoundingClientRect();
    top = Math.max(top, box.top);
    bottom = Math.min(bottom, box.bottom);
  }
  const head = element.closest(".decision-card")?.querySelector(".decision-head");
  if (head != null && getComputedStyle(head).position === "sticky")
    top = Math.max(top, head.getBoundingClientRect().bottom);
  return { top, bottom };
}

/** Whether the whole of `part` is in view. */
export function inView(part: Element): boolean {
  const view = viewAt(part);
  const box = part.getBoundingClientRect();
  return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
}

/** Whether more than half of `part` is in view. */
export function mostlyInView(part: Element): boolean {
  const view = viewAt(part);
  const box = part.getBoundingClientRect();
  return (
    Math.min(box.bottom, view.bottom) - Math.max(box.top, view.top) > (box.bottom - box.top) / 2
  );
}

const shown = (part: Element | null | undefined): part is Element =>
  part != null && part.getClientRects().length > 0;

/** A shift of so little is no bringing into view: the card stood there already. */
const SHIFT = 4;

/**
 * Scrolls so that `button` is in view with all of `asked` from its beginning; where that does not fit, with the line that says it
 * in `brief`, and where even that does not, with that line and more than half of the button. Else the button alone and whole; where
 * it does not fit whole, the line alone: half a button without the line would be pressed unread. No further than it needs.
 * Says whether that brought anything into view.
 */
export function bringIntoView(
  button: Element,
  asked: Element | null | undefined,
  brief?: Element | null,
): boolean {
  const was = button.getBoundingClientRect();
  let scroller = button.parentElement;
  while (scroller !== null && !scrolls(scroller)) scroller = scroller.parentElement;
  if (scroller !== null) {
    // From the scroller on: a box in it that clips, as the card does, moves along.
    const view = viewAt(button, scroller);
    const room = view.bottom - view.top;
    const whole = was.bottom - was.top;
    const above = (part: Element | null | undefined, need: number): number | undefined => {
      if (!shown(part)) return undefined;
      const at = part.getBoundingClientRect().top;
      return at <= was.top && was.top + need - at <= room ? at : undefined;
    };
    const top =
      above(asked, whole) ?? above(brief, whole) ?? above(brief, whole / 2 + 1) ?? was.top;
    if (whole <= room || top < was.top || !shown(brief)) {
      const end = Math.min(was.bottom, Math.max(top + room, was.top));
      const gap = Math.max(0, Math.min(GAP, (room - (end - top)) / 2));
      if (end + gap > view.bottom) scroller.scrollTop += end + gap - view.bottom;
      else if (top - gap < view.top) scroller.scrollTop -= view.top - (top - gap);
    } else {
      // The line alone, at the end of the view: nothing of the button shows under it.
      scroller.scrollTop += brief.getBoundingClientRect().bottom - view.bottom;
    }
  }
  if (scroller === null && !inView(button)) button.scrollIntoView?.({ block: "nearest" });
  return Math.abs(button.getBoundingClientRect().top - was.top) > SHIFT;
}

/**
 * Whether a key may press `button` now; where not, it brings it into view instead. While the line that says in `brief` what the
 * button does is shown but out of view, no key presses it, whatever else is in view. Where the button can come no further in,
 * more than half of it is enough.
 */
export function keyPresses(
  button: Element,
  asked: Element | null | undefined,
  brief: Element | null | undefined,
): boolean {
  const said = !shown(brief) || inView(brief);
  if (said && inView(button)) return true;
  return !bringIntoView(button, asked, brief) && said && mostlyInView(button);
}
