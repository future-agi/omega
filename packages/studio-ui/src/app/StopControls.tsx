// Stop or resume the served deployment, in the Deploy panel (app/DeployPanel.tsx) and in the sheet the workspace header's
// Stop opens (app/StopSheet.tsx). Two stops: Stop new work refuses new runs and lets running turns finish; Emergency
// stop also stops running turns (cancelInFlight). Each asks first, with focus on Keep it running. Chat shows the
// stopped line and Resume alone (chat/ChatStop.tsx). Every chunk that has them loads after the page (app/lazy-chunk.ts).
// What each read, stop and resume reports goes to the page's shared stop state (deployment/stop-state.ts), as the Deploy
// panel's inline controls did: a Resume here clears the stopped notice and the stop refusals that wait for running again.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type RefObject } from "react";
import { StudioClientError } from "@omega/studio-protocol/client";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { announceDeploymentStopChange } from "../deployments/deployments-menu.js";
import { deploymentStopObserved, deploymentStopView, publishDeploymentStop, subscribeDeploymentStop } from "../deployment/stop-state.js";
import { SheetClose } from "./chunk-frame.js";
import { serveOwnStop } from "./header-actions.js";
import { ownsModalFocus } from "./modal-stack.js";
import { useModalFocus } from "./useModalFocus.js";
import { own, servedBy, servedDeployment, stopModeOf, stoppingLine, type DeploymentStopMode } from "../deployment/stop-words.js";

export type StopMode = DeploymentStopMode;
/** Told after a stop or resume here: the other stop controls on the page read the state again. */
const changes = new EventTarget();
type Stop = "plain" | "emergency";
/** The shared stop row version a stop GET reported, or undefined (a single server, or no such field). */
function versionOf(value: unknown): number | undefined {
  const version = own(value, "version");
  return typeof version === "number" && Number.isSafeInteger(version) && version >= 0 ? version : undefined;
}
/** `version` is the shared row version a resume names, even when the server displays a local stop. */
type Halt = { mode: StopMode | null; version: number | undefined; confirming: Stop | null; busy: boolean; note: string | null; refusal: string | null };
/** Which stop is in force, in the words a stopped turn shows (Stopped before it finished). */
const IN_FORCE = {
  plain: "This deployment is stopped: new work is refused. Runs already in progress keep going. Resume it to accept new runs.",
  emergency: "This deployment is stopped: new work is refused and running turns are stopped too. Resume it to accept new runs."
} as const;
/** The line under that heading: what the two stops do, by the names of their buttons (serveOwn: under omega serve for a project). */
export const stopLead = (serveOwn: boolean): string =>
  `${serveOwn ? "Stop this server" : "Stop new work"} refuses new runs and lets running turns finish. Emergency stop also stops running turns.`;
/**
 * Under omega serve for a project (app/header-actions.ts serveOwnStop), Stop and Resume act on the serve process itself, not
 * on the project's local deployments: every label names this server, in the words of Studio's Deploy dialog (DeployPanels.tsx).
 */
const SERVE_OWN_RUNNING = "This omega serve server is accepting new runs. Stop and Resume here act on this server, not on the project's local deployments.";

export interface StopControlsProps {
  readonly project: string | null;
  /** The controls are the whole sheet: say so while the state is read, or when it cannot be. */
  readonly standalone?: boolean;
  /** Chat (chat/ChatStop.tsx): the stopped line and Resume, no stop controls. */
  readonly resumeOnly?: boolean;
  /** The mode to show when the read fails (a stopped refusal proves a stop). */
  readonly known?: StopMode | null;
  /** Hears each mode shown. */
  readonly onMode?: (mode: StopMode | null) => void;
}

/** Stop or resume the served deployment: each control shows only for the state it can change. */
export function StopControls({ project, standalone = false, resumeOnly = false, known = null, onMode }: StopControlsProps): ReactElement | null {
  const { connection } = useConnection();
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api);
  const serving = servedBy(connection.info);
  const scope = useMemo(() => ({ live: false, busy: false, stopping: null as Stop | null }), [connection, api, serving]);
  const [view, setView] = useState<{ scope: typeof scope; halt: Halt } | null>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const halt = view?.scope === scope ? view.halt : null;
  const update = (next: Partial<Halt>) => { if (scope.live) setView((before) => ({ scope, halt: { mode: null, version: undefined, confirming: null, busy: false, note: null, refusal: null, ...(before?.scope === scope ? before.halt : {}), ...next } })); };
  /** Reads the server's state, with the known stop mode as a fallback. */
  const serveOwn = serveOwnStop(connection.info);
  const read = async (action: "stop" | "resume" | null, known: StopMode | null = null) => {
    let mode = known;
    let version: number | undefined;
    // A plain read is dropped from the shared state when a newer stop, resume or refusal was published meanwhile.
    const since = action === null ? deploymentStopObserved() : undefined;
    try {
      const state = await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return client.getDeploymentStop();
      });
      const reported = stopModeOf(state);
      if (scope.live && reported !== null) publishDeploymentStop({ mode: reported, served: true }, since);
      mode = reported ?? known;
      version = versionOf(state);
    } catch { /* Keep the known mode. */ }
    let note: string | null = null;
    if (action === "stop" && mode !== null && mode !== "running") {
      note = serveOwn ? `Stopped. New runs are refused while this server is stopped${mode === "emergency" ? ", and each running turn shows Stopped before it finished" : ""}.`
        : mode === "emergency" ? "Stopped. Each running turn shows Stopped before it finished. Resume the deployment to accept new runs."
        : "Stopped. Resume the deployment to accept new runs.";
    } else if (action === "resume" && mode !== null) {
      const who = serveOwn ? "This server" : "The deployment";
      note = mode === "running" ? `Resumed. ${who} accepts new runs again.`
        : mode === "emergency" ? "This server still reports an emergency stop. Resume again here."
          : `${who} is stopped. Resume again to accept new runs.`;
    }
    update({ mode, version, note });
  };
  /** A stop (plain or emergency), or a resume (null). */
  const act = async (stop: Stop | null) => {
    if (!scope.live || scope.busy) return;
    scope.busy = true; scope.stopping = stop;
    const version = halt?.version;
    update({ busy: true, confirming: null, note: null, refusal: null });
    try {
      const reply = await connection.call((client) => {
        if (client !== api) throw new Error("Deployment connection changed");
        return stop === "emergency" ? client.stopDeployment({ cancelInFlight: true }) : stop === "plain" ? client.stopDeployment({})
          : client.resumeDeployment(version === undefined ? {} : { version });
      });
      const replied = stopModeOf(reply);
      if (scope.live && replied !== null) publishDeploymentStop({ mode: replied, served: true });
      await read(stop !== null ? "stop" : "resume", replied);
      announceDeploymentStopChange();
    } catch (error) {
      const verb = stop !== null ? "stop" : "resume";
      const target = serveOwn ? "this server" : "the deployment";
      // A 403 reads in the role's voice (caller-may.ts), as a Stop or resume the list refuses says it; any other failure in its own words.
      update({ refusal: refusedOnAttempt(error, "deployment:stop", connection.info) ?? (error instanceof StudioClientError ? `Could not ${verb} ${target}: ${error.message}`
        : `Could not ${verb} ${target}. Check the connection and try again.`) });
      // A failed reply does not prove nothing changed: show what the server says after it.
      await read(null, halt?.mode ?? null);
    } finally { scope.busy = false; update({ busy: false }); changes.dispatchEvent(new CustomEvent("change", { detail: scope })); }
  };
  const shown = useRef(known);
  shown.current = halt?.mode ?? known;
  useEffect(() => {
    if (!serving) return;
    scope.live = true;
    void read(null, known);
    const again = (event: Event) => { if ((event as CustomEvent).detail !== scope && !scope.busy) void read(null, shown.current); };
    changes.addEventListener("change", again);
    return () => { scope.live = false; changes.removeEventListener("change", again); };
  }, [scope]);
  // A stop or resume made outside these controls (another tab, the CLI) reaches the page's shared stop state through the
  // stop reader's poll or a refusal: when it reports another mode than shown, read again (for the version a resume names).
  const shared = useSyncExternalStore(subscribeDeploymentStop, () => deploymentStopView().mode);
  useEffect(() => {
    if (!serving || !scope.live || scope.busy || shared === null || halt === null || shared === halt.mode) return;
    void read(null, shared);
  }, [shared]);
  useEffect(() => { if (halt?.confirming != null) keep.current?.focus(); }, [halt?.confirming]);
  useEffect(() => { onMode?.(halt?.mode ?? null); }, [halt?.mode]);
  if (!serving) return null;
  if (halt === null) return standalone ? <p role="status">{`Reading whether this ${serveOwn ? "server" : "deployment"} is stopped…`}</p> : null;
  if (halt.mode === null && halt.refusal === null) return standalone ? <p className="muted">{serveOwn ? "This server did not say whether it is stopped." : "This server did not say whether the deployment is stopped."}</p> : null;
  // The list's refusal of Stop and Resume, read from this connection (as useCallerRefusal reads it from the header's), is said in the controls' place.
  const refusedStop = refusedReason(connection.info, "deployment:stop");
  if (refusedStop !== null) return <div className="deploy-stop"><p className="muted">{refusedStop}</p></div>;
  const stopped = halt.mode === "plain" || halt.mode === "emergency";
  // The deployment this page is served by, by name and live revision, when omega serve names it.
  const deployment = servedDeployment(connection.info);
  const subject = deployment === null ? null : `The ${deployment.name} deployment (revision ${deployment.revision})`;
  const named = deployment !== null ? `the ${deployment.name} deployment (revision ${deployment.revision})` : project === null ? "the deployment" : `the ${project} deployment`;
  const stopWho = deployment?.name ?? project;
  const ask = (stop: Stop) => update({ confirming: stop, note: null, refusal: null });
  const stopping = halt.busy ? scope.stopping : null;
  // Chat shows nothing while the deployment runs, except what a resume here said.
  if (resumeOnly && !stopped && halt.note === null && halt.refusal === null) return null;
  return <div className="deploy-stop">
    {stopping === null && (stopped || !resumeOnly) && <p className="muted" role={resumeOnly ? "status" : undefined}>
      {halt.mode === "plain" || halt.mode === "emergency" ? (serveOwn ? `This omega serve server is stopped. New runs are refused while it is stopped${halt.mode === "emergency" ? ", and running turns are stopped too" : ""}.` : subject === null ? IN_FORCE[halt.mode] : IN_FORCE[halt.mode].replace(/^This deployment is stopped: n/u, `${subject} is stopped. N`))
        : halt.mode === "running" ? (serveOwn ? SERVE_OWN_RUNNING : subject === null ? "This deployment is accepting new runs." : `${subject} is accepting new runs.`) : ""}</p>}
    {halt.note !== null && <p role="status">{halt.note}</p>}
    {halt.refusal !== null && <p role="alert">{halt.refusal}</p>}
    {halt.busy ? <p role="status">{stopping === null ? "Resuming…" : stoppingLine(stopping)}</p>
      : (halt.mode === "running" || halt.mode === "plain") && !resumeOnly && (halt.confirming !== null ? <div>
        <p>{halt.confirming === "emergency"
          ? `Emergency stop ${serveOwn ? "this omega serve server" : named}? It refuses new runs and stops the turns running on it: each shows Stopped before it finished, and a channel reply says the same.`
          : `Stop ${serveOwn ? "this omega serve server" : `new work on ${named}`}? It refuses new runs ${serveOwn ? "while it is stopped" : "before you resume it"}. Runs already in progress keep going.`}</p>
        {halt.confirming === "emergency"
          ? <button type="button" className="button" data-variant="danger" onClick={() => void act("emergency")}>{`Stop ${serveOwn ? "this server" : "new work"} and running turns`}</button>
          : <button type="button" className="button" data-variant="danger" onClick={() => void act("plain")}>{serveOwn ? "Stop server" : stopWho === null ? "Stop it" : `Stop ${stopWho}`}</button>}
        <button ref={keep} type="button" className="button" data-variant="secondary" onClick={() => update({ confirming: null })}>Keep it running</button>
      </div> : <div className="deploy-actions">
        {/* A stop of new work can still be raised to an emergency stop. */}
        {halt.mode === "running" && <button type="button" className="button" onClick={() => ask("plain")}>{serveOwn ? "Stop this server" : "Stop new work"}</button>}
        <button type="button" className="button" onClick={() => ask("emergency")}>{serveOwn ? "Emergency stop this server" : "Emergency stop"}</button>
      </div>)}
    {!halt.busy && stopped && <button type="button" className="button" onClick={() => void act(null)}>{serveOwn ? "Resume this server" : "Resume deployment"}</button>}
  </div>;
}

/** The sheet the Stop and Deploy panels share: Close has focus, Tab stays in it, Escape closes it. */
export function ControlsSheet({ close, id, title, closeRef, children }: {
  readonly close: () => void; readonly id: string; readonly title: string; readonly closeRef?: RefObject<HTMLButtonElement>; readonly children: ReactNode;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null), own = useRef<HTMLButtonElement>(null), closeButton = closeRef ?? own;
  useModalFocus(root, close);
  useEffect(() => { if (ownsModalFocus(root.current)) closeButton.current?.focus(); }, []);
  return <div className="sheet-backdrop" onClick={close}>
    <div ref={root} className="sheet" role="dialog" aria-modal="true" aria-labelledby={id} onClick={(event) => event.stopPropagation()}>
      <header className="sheet-head"><h2 id={id} className="panel-title">{title}</h2>
        <SheetClose label="Close" close={close} buttonRef={closeButton} /></header>
      {children}
    </div>
  </div>;
}
