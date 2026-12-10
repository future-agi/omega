// A disappearing read control's focus belongs to that control, not to every descendant of its surface.
import { useLayoutEffect, useMemo, type RefCallback } from "react";

export interface FocusTabOrder {
  /**
   * Register in the region's ACTUAL Tab handler before focus. Return its unregister function;
   * undefined refuses this destination. Keep the registration until the returned cleanup runs.
   *
   * For useModalFocus/tabStops, a caller can register a descendant by leasing tabindex="0"
   * (restoring its previous attribute on cleanup). A tabindex="-1" span is NOT a stop there.
   * Merely recording the node in a separate Set does not alter that handler. A modal root is not
   * included by its own querySelectorAll: use an eligible descendant or supply a handler that
   * actually includes the root. This primitive neither replaces nor patches useModalFocus.
   */
  registerStop(destination: HTMLElement): (() => void) | undefined;
}

export interface FocusDestination {
  /** Caller supplies an accessible name and programmatic focusability; no naming/copy is fabricated.
   * Use `get element() { return ref.current; }` for a node that may mount in the removal commit: this
   * accessor is read at the first post-commit microtask, after ALL same-commit refs/layout effects,
   * whereas `{ element: ref.current }` snapshots render. Destinations in a later task are not eligible.
   */
  readonly element: HTMLElement | null;
  /** REQUIRED for a destination inside any region with custom Tab handling. Omit only for native Tab. */
  readonly tabOrder?: FocusTabOrder;
}

export interface FocusDestinationChain {
  readonly container: FocusDestination;
  /** Nearest first, supplied by the caller (for example the visible away view, not a hidden workspace). */
  readonly landmarks: readonly FocusDestination[];
}

export interface FocusCustody {
  /** Stable callback ref per surface-local control id. Register every retry/reread control separately. */
  control(id: string): RefCallback<HTMLElement>;
  /** Starts observing focus; registration also connects, so autofocus during commit is observed. */
  connect(): void;
  /** Store the committed chain without resolving it. Detach schedules its own flush, even without a parent render. */
  commit(destinations: FocusDestinationChain): void;
  /** Imperative-only synchronous handoff AFTER all mutations and ref attachments. React callers use commit instead.
   * The removal expires at the first microtask checkpoint even when this is never called.
   */
  flush(destinations: FocusDestinationChain): void;
  /** Teardown only: no focus restoration. Releases listeners, pending handoffs and custom Tab stops. */
  disconnect(): void;
}

interface Control {
  node: HTMLElement | null;
  lastFocus: EventTarget | null;
  readonly ref: RefCallback<HTMLElement>;
}
interface Removal {
  readonly node: HTMLElement;
  readonly lastFocus: EventTarget | null;
  readonly observation: number;
}

function eligible(node: HTMLElement, doc: Document): boolean {
  if (node.ownerDocument !== doc || !node.isConnected || node.closest("[hidden], [inert]") !== null
    || node.matches(":disabled") || node.closest("fieldset:disabled") !== null || node.getClientRects().length === 0) return false;
  const view = doc.defaultView;
  if (view === null) return false;
  for (let ancestor: HTMLElement | null = node; ancestor !== null; ancestor = ancestor.parentElement) {
    const style = view.getComputedStyle(ancestor);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse" || style.contentVisibility === "hidden") return false;
  }
  return true;
}

/**
 * Imperative core for a persistent surface. Ref detachment records custody, never focuses immediately:
 * the same commit may still hide/inert the surface and reveal a landmark. Each detach schedules one
 * microtask checkpoint: synchronous React commit work (including later sibling/portal host refs and
 * nested layout updates) finishes before it. This does not depend on the hook owner rerendering.
 * At that checkpoint we try the latest committed chain ONCE, then expire the removal even if no chain
 * or eligible destination exists. No timers, animation frames, later mount subscription or retry.
 * A manual DOM caller may detach just after removal in the same synchronous transaction; commit its
 * chain before the checkpoint, or call flush only after that transaction's mutations/refs are complete.
 *
 * Document-wide observation is intentional: moving outside the surface, or moving away then back to
 * body, must cancel custody just as movement to a different descendant does. No global shortcut,
 * modal isolation, display ownership, action authority or server operation is managed here.
 */
export function createFocusCustody(doc: Document | undefined): FocusCustody {
  const controls = new Map<string, Control>();
  let removals: Removal[] = [];
  let observation = 0;
  let connected = false;
  let destinations: FocusDestinationChain | undefined;
  let checkpoint: object | undefined;
  const schedule = () => {
    if (checkpoint !== undefined) return;
    const ticket = {};
    checkpoint = ticket;
    queueMicrotask(() => {
      if (checkpoint !== ticket) return;
      checkpoint = undefined;
      if (destinations !== undefined) custody.flush(destinations);
      else removals = []; // Missing chain expires too; a later commit cannot reclaim this control.
    });
  };
  let tabLease: { readonly node: HTMLElement; readonly order: FocusTabOrder; readonly release: () => void } | undefined;
  const observe = (target: EventTarget | null) => {
    observation += 1;
    for (const record of controls.values()) record.lastFocus = target;
  };
  const onFocusIn = (event: FocusEvent) => { observe(event.target); };
  const onFocusOut = (event: FocusEvent) => {
    // Some DOMs emit a null-related blur for an already detached node. That is removal, not movement.
    // A connected node's explicit blur, or ANY other focus movement, still cancels custody.
    if (event.relatedTarget === null && (removals.some(({ node }) => node === event.target && !node.isConnected)
      || [...controls.values()].some(({ node }) => node !== null && node === event.target && !node.isConnected))) return;
    observe(event.relatedTarget);
  };
  const releaseTabStop = () => {
    const previous = tabLease;
    tabLease = undefined;
    previous?.release();
  };
  const connect = () => {
    if (connected || doc === undefined) return;
    connected = true;
    observe(doc.activeElement);
    doc.addEventListener("focusin", onFocusIn, true);
    doc.addEventListener("focusout", onFocusOut, true);
  };
  const stillOwns = (removal: Removal) => connected && doc !== undefined
    && removal.lastFocus === removal.node && removal.observation === observation
    && (doc.activeElement === removal.node || (doc.activeElement === doc.body && !removal.node.isConnected));

  const custody: FocusCustody = {
    control(id) {
      const held = controls.get(id);
      if (held !== undefined) return held.ref;
      const record: Control = {
        node: null, lastFocus: null,
        ref(node) {
          if (node !== null && node.ownerDocument !== doc) return;
          if (node === record.node) return;
          if (node !== null) connect();
          const previous = record.node;
          if (previous !== null && connected && doc !== undefined && record.lastFocus === previous
            && (doc.activeElement === previous || (doc.activeElement === doc.body && !previous.isConnected))) {
            removals.push({ node: previous, lastFocus: record.lastFocus, observation });
          }
          if (previous !== null && connected) schedule();
          record.node = node;
          if (node !== null) {
            // React can detach and reattach an unchanged host node. That is not control removal.
            removals = removals.filter((removal) => removal.node !== node);
            record.lastFocus = doc?.activeElement ?? null;
          }
        }
      };
      controls.set(id, record);
      return record.ref;
    },
    connect,
    commit(chain) {
      connect();
      destinations = chain; // Commit-only write: an abandoned render never installs its chain.
      schedule(); // Also releases a Tab stop that became hidden during a parent commit.
    },
    flush(chain) {
      checkpoint = undefined; // An explicit same-transaction flush consumes the queued opportunity too.
      const pending = removals;
      removals = [];
      if (!connected || doc === undefined) return;
      for (const removal of pending) {
        if (!stillOwns(removal)) continue;
        for (const destination of [chain.container, ...chain.landmarks]) {
          const node = destination.element;
          if (node === null || !eligible(node, doc)) continue;
          if (!stillOwns(removal)) break;
          const order = destination.tabOrder;
          if (tabLease?.node !== node || tabLease.order !== order) {
            releaseTabStop();
            if (order !== undefined) {
              const release = order.registerStop(node);
              if (release === undefined) continue;
              tabLease = { node, order, release };
            }
          }
          // A custom registration callback may have moved focus or changed visibility. It is not authority.
          if (!stillOwns(removal)) { releaseTabStop(); break; }
          if (!eligible(node, doc)) { releaseTabStop(); continue; }
          node.focus({ preventScroll: true });
          if (doc.activeElement === node) break;
          releaseTabStop();
        }
      }
      // Pending removals are one-commit opportunities, never a deferred autofocus subscription.
      if (tabLease !== undefined && !eligible(tabLease.node, doc)) releaseTabStop();
    },
    disconnect() {
      if (connected && doc !== undefined) {
        doc.removeEventListener("focusin", onFocusIn, true);
        doc.removeEventListener("focusout", onFocusOut, true);
      }
      connected = false;
      checkpoint = undefined;
      destinations = undefined;
      removals = [];
      observe(null);
      releaseTabStop();
    }
  };
  return custody;
}

/**
 * Keep this hook on a surface that outlives its controls. Attach custody.control("stable-id") as each
 * control's ref. Supply destination nodes from the current committed DOM (stable callback refs or
 * persistent nodes); pass the current chain each render. Layout only commits the chain, never resolves
 * its getters. The detach-triggered microtask runs after the whole synchronous commit, before the next
 * rendering opportunity, including child-only updates and later sibling/portal refs in this document.
 * A destination mounted asynchronously after that checkpoint is intentionally too late. Keep a stable
 * named fallback available in the removal commit (for example a code section, not a lazy editor).
 * No completion effect should call focus separately. Custom Tab destinations MUST supply
 * FocusTabOrder.registerStop wired into the region's real handler; native Tab needs no registration.
 */
export function useFocusCustody(destinations: FocusDestinationChain, doc: Document | undefined = typeof document === "undefined" ? undefined : document): FocusCustody {
  const custody = useMemo(() => createFocusCustody(doc), [doc]);
  useLayoutEffect(() => { custody.commit(destinations); });
  useLayoutEffect(() => () => custody.disconnect(), [custody]);
  return custody;
}

const gateTabOrder: FocusTabOrder = { registerStop: () => () => undefined }; // Gate inputs/buttons already belong to its Tab handler.
const awayTabOrder: FocusTabOrder = {
  registerStop(node) {
    const tab = node.getAttribute("tabindex"), name = node.getAttribute("aria-label");
    node.setAttribute("tabindex", "0");
    node.setAttribute("aria-label", name ?? node.querySelector?.("h1")?.textContent ?? "Studio");
    return () => {
      if (tab === null) node.removeAttribute("tabindex"); else node.setAttribute("tabindex", tab);
      if (name === null) node.removeAttribute("aria-label"); else node.setAttribute("aria-label", name);
    };
  }
};
const byTestId = (id: string): HTMLElement | null => typeof document === "undefined" ? null : document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

/** Where focus goes when a read surface leaves while the away view or the gate shows: nearest first (the away view, the gate's key, its primary). */
export const AWAY_LANDMARKS: readonly FocusDestination[] = [
  { get element() { return byTestId("away-view"); }, tabOrder: awayTabOrder },
  { get element() { return byTestId("gate-key"); }, tabOrder: gateTabOrder },
  { get element() { return byTestId("gate-primary"); }, tabOrder: gateTabOrder }
];
