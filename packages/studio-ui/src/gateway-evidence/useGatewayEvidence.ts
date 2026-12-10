// Raw durable replay works even when getRun fails or replaces its RunModel after cancellation.
import { useEffect, useState } from "react";
import { useRereadStream, type RereadStreamAdmission, type RereadStreamAttempt, type RereadToken } from "../app/reread-admission.js";
import { useProject } from "../changes/ProjectProvider.js";
import { foldGatewayEvidence, type GatewayEvidenceRow } from "./gateway-evidence.js";

const EMPTY: readonly GatewayEvidenceRow[] = [];
interface Display {
  readonly token: RereadToken;
  readonly partial: readonly GatewayEvidenceRow[] | undefined;
  readonly failed: boolean;
}
function sameDisplay(before: RereadToken, now: RereadToken): boolean {
  return before.owner === now.owner && before.projectOwner === now.projectOwner && before.apiIdentity === now.apiIdentity && before.target === now.target;
}
interface Folded {
  readonly rows: readonly GatewayEvidenceRow[];
  readonly lastEventId: string;
  readonly sequence: number;
}
interface FollowController {
  readonly token: RereadToken;
  mounted: boolean;
  active: RereadStreamAttempt<GatewayEvidenceRow> | undefined;
  folded: Folded;
  stopped: boolean;
  ended: boolean;
  continueNext: boolean;
  resumeRequested: boolean;
  observed: { readonly status: string; readonly attempt: number } | undefined;
}

export function useGatewayEvidence(runId: string | undefined) {
  const [display, setDisplay] = useState<Display>();
  // One custody slot per mount, updated inside EVERY admitted open, not just the initial effect.
  const [lifetime] = useState(() => ({ current: undefined as FollowController | undefined }));
  // The same pushed status/attempt signal used by useRun (and thus RunBar), including changes in another tab.
  const changes = useProject();
  const stored = runId === undefined ? undefined : changes.project.runs[runId];
  const status = stored?.status, attemptNumber = stored?.attempt;
  const read: RereadStreamAdmission<GatewayEvidenceRow> = useRereadStream<GatewayEvidenceRow>({
    entity: `gateway-evidence:${runId ?? ""}`, target: JSON.stringify([runId ?? null]),
    open: (api, attempt) => {
      const token = read.token, controller = lifetime.current;
      // Panels do not mount without a target. A retired callback cannot reacquire a stream.
      if (runId === undefined || controller === undefined || !controller.mounted || controller.token !== token) return { done: Promise.resolve() };
      controller.active = attempt;
      const continuing = controller.continueNext;
      controller.ended = false; controller.stopped = false; controller.resumeRequested = false;
      const replacing = display !== undefined && sameDisplay(display.token, token)
        && (read.projection.retained ?? display.partial ?? EMPTY).length > 0;
      let staged: readonly GatewayEvidenceRow[] = continuing ? controller.folded.rows : EMPTY;
      let lastEventId = continuing ? controller.folded.lastEventId : "0";
      let sequence = continuing ? controller.folded.sequence : 0;
      let replayed = false, failed = false, ended = false;
      const remember = () => { controller.folded = { rows: staged, lastEventId, sequence }; };
      const publish = () => { remember(); setDisplay({ token, partial: replayed ? undefined : staged, failed }); };
      const stream = api.streamRun(runId, {
        lastEventId, signal: attempt.signal,
        onFrame: (frame) => { attempt.frame(() => {
          if (failed || ended) return;
          if (frame.event === "studio.replayed") {
            if (attempt.replayed(staged)) { replayed = true; publish(); }
            return;
          }
          if (frame.event === "studio.error") {
            failed = true; controller.stopped = true;
            // Keep prior admitted rows (or initial partial data) even if finalization never made a run view.
            if (replayed) { attempt.update(staged); publish(); }
            else if (!replacing) publish();
            else if (display !== undefined) setDisplay({ ...display, failed: true });
            // studio.error is NOT terminal to the transport. Cancel now, before EOF can reconnect it.
            try { attempt.report(new Error("Could not refresh gateway evidence.")); }
            finally { attempt.cancel(); }
            return;
          }
          if (frame.event === "studio.end") {
            ended = true; controller.ended = true;
            // Wake the status effect even when the project resume arrived before this terminal frame.
            if (replayed || !replacing) publish();
            else if (display !== undefined) setDisplay({ ...display });
            return;
          }
          if (frame.event !== "studio.model.gateway" && frame.event !== "studio.model.called") return;
          const event: unknown = JSON.parse(frame.data);
          const next = foldGatewayEvidence(staged, runId, event, ++sequence);
          // Resume only after an evidence frame actually folded here, never a later barrier/terminal id.
          if (frame.id !== undefined && frame.id !== "") lastEventId = frame.id;
          if (next === staged) { if (replayed || !replacing) remember(); return; }
          staged = next;
          if (replayed) { if (attempt.update(staged)) publish(); }
          else if (!replacing) publish();
        }); }
      });
      return stream; // Actual transport lifetime, never a promise resolved at the replay barrier.
    }
  });
  useEffect(() => {
    const before = lifetime.current;
    const same = before !== undefined && sameDisplay(before.token, read.token);
    const controller: FollowController = {
      token: read.token, mounted: true, active: undefined,
      folded: same ? before.folded : { rows: EMPTY, lastEventId: "0", sequence: 0 },
      stopped: same && before.stopped, ended: false, continueNext: false, resumeRequested: false,
      observed: status === undefined || attemptNumber === undefined ? undefined : { status, attempt: attemptNumber }
    };
    lifetime.current = controller;
    // An epoch/readiness update must not autonomously retry a terminal studio.error for the same run.
    if (runId !== undefined && !controller.stopped) read.reread();
    return () => { controller.mounted = false; controller.active?.cancel(); };
    // Stable admission identities only: a row/status update must not replace the mount's controller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.token, read.current, runId]);
  useEffect(() => {
    const controller = lifetime.current;
    if (controller === undefined || !controller.mounted || controller.token !== read.token) return;
    if (status !== undefined && attemptNumber !== undefined) {
      const before = controller.observed;
      controller.observed = { status, attempt: attemptNumber };
      // A run that executes again, or any different attempt, has evidence this follow has not read. A new attempt can be
      // first observed already settled (another tab continued it and it finished between two snapshots), as useRun's key sees.
      const executing = status === "running" || status === "queued";
      if (before !== undefined && (before.attempt !== attemptNumber || (executing && before.status !== "running" && before.status !== "queued"))) {
        controller.resumeRequested = true;
      }
    }
    if (!controller.ended || controller.stopped || !controller.resumeRequested) return;
    // Admission still owns authority. This flag only selects the retained fold/cursor for its next open.
    controller.continueNext = true;
    try { read.reread(); }
    finally { controller.continueNext = false; }
    // Only a pushed status/attempt transition after end can re-follow; no timers or polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [read.token, read.current, runId, status, attemptNumber, display]);
  const held = display !== undefined && sameDisplay(display.token, read.token) ? display : undefined;
  // Extra display qualification prevents retained primitive rows crossing an API/project replacement.
  const rows = held === undefined ? EMPTY : held.partial ?? read.projection.retained ?? EMPTY;
  return { rows: runId === undefined ? EMPTY : rows, failed: read.projection.state === "error" || held?.failed === true };
}
