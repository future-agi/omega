// Read-only recovery composes the existing display owner, action authority and completion lifetime.
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { StudioClient } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { GateKind } from "../connection/gate.js";
import { projectOwnerFor } from "./project-owner.js";
import { useActionScope, useCompletionScope, useDisplayOwner } from "./read-lifetime.js";

export interface RereadToken {
  readonly owner: ReturnType<typeof useDisplayOwner>;
  readonly apiIdentity: StudioClient;
  readonly epoch: number;
  readonly projectOwner: ReturnType<typeof projectOwnerFor>;
  readonly readiness: GateKind;
  readonly target: string;
}

export type RereadOutcome<Row> =
  | { readonly state: "ready"; readonly rows: readonly Row[] }
  | { readonly state: "error"; readonly error: unknown }
  | { readonly state: "superseded" };
export type RereadState<Row> = { readonly state: "loading" } | RereadOutcome<Row>;

/** Semantic selectors only, never local status copy. `status: null` means render no local status. */
export type ReadProjection<Row> = {
  /** Last admitted ready rows for this display owner AND target, including a stream's live updates.
   * Display only: never use retained to admit actions or infer settled-empty. Only ready has current rows.
   */
  readonly retained: readonly Row[] | undefined;
} & (
  | { readonly state: "loading"; readonly busy: true; readonly empty: false; readonly status: "loading"; readonly rows: undefined }
  | { readonly state: "error"; readonly busy: false; readonly empty: false; readonly status: "error"; readonly rows: undefined; readonly error: unknown }
  | { readonly state: "ready"; readonly busy: false; readonly empty: boolean; readonly status: null; readonly rows: readonly Row[] }
  | { readonly state: "superseded"; readonly busy: false; readonly empty: false; readonly status: null; readonly rows: undefined }
);

/** Pure mapping; the hooks supply owner/target-qualified retained rows, never a consumer authority cache. */
export function projectRead<Row>(read: RereadState<Row>, retained?: readonly Row[]): ReadProjection<Row> {
  switch (read.state) {
    case "loading": return { state: "loading", busy: true, empty: false, status: "loading", rows: undefined, retained };
    case "error": return { state: "error", busy: false, empty: false, status: "error", rows: undefined, error: read.error, retained };
    case "ready": return { state: "ready", busy: false, empty: read.rows.length === 0, status: null, rows: read.rows, retained: read.rows };
    case "superseded": return { state: "superseded", busy: false, empty: false, status: null, rows: undefined, retained };
  }
}

export function sameRereadToken(captured: RereadToken, current: RereadToken): boolean {
  return captured.owner === current.owner && captured.apiIdentity === current.apiIdentity
    && captured.epoch === current.epoch && captured.projectOwner === current.projectOwner
    && captured.readiness === current.readiness && captured.target === current.target;
}

export interface RereadOptions<Row> {
  /** Existing display entity; do not include an attempt counter or a read epoch. */
  readonly entity: string;
  /** Names every request input (including modes/selection). A different request target needs a different key. */
  readonly target: string;
  /** READ ONLY. Use this captured API and pass signal to the transport; never look up a newer API or
   * perform a mutation here. Do NOT wrap in connection.call or report in a consumer catch: the primitive
   * reports current failures through connection.report before settling error; retired failures stay silent.
   */
  readonly request: (api: StudioClient, signal: AbortSignal) => Promise<readonly Row[]>;
  /** Put attempt-counter/recovery-ref updates here, not before calling reread. Never renew authority here. */
  readonly onAdmitted?: () => void;
}

export interface RereadAdmission<Row> {
  readonly token: RereadToken;
  readonly state: RereadState<Row>;
  readonly projection: ReadProjection<Row>;
  /** Includes the existing ancestor action scope, not merely the displayed token. */
  current(): boolean;
  /** Undefined is non-admission: no state/ref/counter/request effect. An admitted attempt always settles. */
  reread(): Promise<RereadOutcome<Row>> | undefined;
}

export type RereadStreamOutcome =
  | { readonly state: "ended" }
  | { readonly state: "error"; readonly error: unknown }
  | { readonly state: "superseded" };

export interface RereadStreamAttempt<Row> {
  /** Owned for the WHOLE stream, not merely startup/replay. Pass to the protocol stream. */
  readonly signal: AbortSignal;
  /** Resolves only on end, error, cancel or supersession; replay does not settle this promise. */
  readonly done: Promise<RereadStreamOutcome>;
  /** Attempt-specific: unlike the hook's current(), also rejects an older same-token reread. */
  current(): boolean;
  /** Apply a synchronous frame callback only while this exact attempt owns delivery.
   * Never await inside apply; any later async boundary must call frame/current again.
   */
  frame(apply: () => void): boolean;
  /** Call once on the protocol's replay barrier, with its completed snapshot. Does NOT end the attempt. */
  replayed(rows: readonly Row[]): boolean;
  /** Publish a live snapshot after replay; rejected before replay or after lifetime retirement. */
  update(rows: readonly Row[]): boolean;
  /** Forward a nonterminal transport failure to the existing connection reporter while this attempt
   * is current. False after retirement, for AbortError, or for the same error already reported by this
   * attempt. Does not end the stream. Terminal done rejection reports automatically through this same
   * fence; forwarding that identical error in a callback and on done reports it only once.
   */
  report(error: unknown): boolean;
  /** Dispose explicitly as silent superseded, not settled-empty or a normal end. */
  cancel(): void;
}

export interface RereadStreamOptions<Row> extends Pick<RereadOptions<Row>, "entity" | "target" | "onAdmitted"> {
  /** READ ONLY; return the actual stream.done, NEVER a promise resolved at studio.replayed.
   * Wrap every onFrame application in attempt.frame, pass attempt.signal, and call attempt.replayed
   * at the replay barrier. Use attempt.report for nonterminal failures; never connection.call/report.
   * Terminal done rejection is reported automatically if still current. Deduplication/reduction/modes
   * remain the caller's domain policy. Published rows are immutable snapshots, not a mutable accumulator.
   */
  readonly open: (api: StudioClient, attempt: RereadStreamAttempt<Row>) => { readonly done: Promise<void> };
}

export interface RereadStreamAdmission<Row> extends Omit<RereadAdmission<Row>, "reread"> {
  reread(): RereadStreamAttempt<Row> | undefined;
}

const SUPERSEDED = { state: "superseded" } as const;
interface PendingRead {
  readonly token: RereadToken;
  supersede(publish: boolean): void;
}
interface ManagedAttempt<Row, Outcome> extends PendingRead {
  readonly signal: AbortSignal;
  readonly done: Promise<Outcome>;
  current(): boolean;
  frame(apply: () => void): boolean;
  publish(state: RereadState<Row>): boolean;
  report(error: unknown): boolean;
  complete(result: Outcome, state: RereadState<Row> | undefined, abort?: boolean): void;
}

function isAbortFailure(error: unknown): boolean {
  // DOMException need not inherit Error in every realm. Unknown errors can have throwing/reentrant
  // accessors or Proxy traps: failed classification is not evidence of AbortError, nor a settlement.
  try {
    return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
  } catch { return false; }
}

/** One admission/attempt engine for finite reads AND streams. A slot is attempt custody, not a new owner. */
function useReadAttempts<Row, Outcome>(entity: string, target: string, superseded: Outcome) {
  const { connection, epoch, gate } = useConnection();
  const owner = useDisplayOwner(entity);
  const apiIdentity = connection.api;
  const projectOwner = projectOwnerFor(connection);
  const readiness = gate.kind;
  const token = useMemo<RereadToken>(() => Object.freeze({ owner, apiIdentity, epoch, projectOwner, readiness, target }),
    [owner, apiIdentity, epoch, projectOwner, readiness, target]);
  // Existing committed incarnation leases, ancestor admission and A -> B -> A retirement, unchanged.
  const action = useActionScope(true, token);
  const completion = useCompletionScope(token);
  const committed = useRef<RereadToken>();
  const active = useRef<PendingRead>();
  // Written only by an admitted publication or a committed owner/target change, never during render.
  // Separate from the transient state so loading/error/superseded cannot erase admitted display.
  const retained = useRef<{ readonly owner: RereadToken["owner"]; readonly target: string; readonly rows: readonly Row[] }>();
  const [snapshot, setSnapshot] = useState<{ readonly token: RereadToken; readonly state: RereadState<Row> }>();

  const matchesLive = useCallback(() => {
    const now = committed.current;
    return now !== undefined && sameRereadToken(token, now) && sameRereadToken(token, {
      ...now,
      apiIdentity: connection.api,
      epoch: connection.epoch,
      projectOwner: projectOwnerFor(connection),
      readiness: connection.gate.kind
    });
  }, [connection, token]);
  const current = useCallback(() => action.current() && completion.current() && matchesLive(), [action, completion, matchesLive]);

  useLayoutEffect(() => {
    committed.current = token;
    // Clear on the intervening commit, even when it issues no read: A -> B -> A cannot revive A's rows.
    if (retained.current?.owner !== token.owner || retained.current?.target !== token.target) retained.current = undefined;
    const revoke = () => {
      if (committed.current !== token || (matchesLive() && completion.current())) return;
      // State owns invalidation, not the active slot: finite completion and normal stream end release
      // that slot while leaving ready data displayed. Also notify an already superseded display so a
      // later API/owner change clears retained rows on render. Before any publication there is neither
      // a snapshot nor retained data; it already projects superseded, preserving no-op admission.
      // Publish before abort callbacks can reenter and start a newer attempt.
      setSnapshot((previous) => previous === undefined ? previous : { token, state: SUPERSEDED });
      if (active.current?.token === token) active.current.supersede(true);
    };
    // Gate publication covers readiness, epoch and observed project changes. API replacement happens
    // earlier than its probe's gate publication and has its own synchronous, additive notification.
    const stopGate = connection.subscribe(revoke);
    const stopIdentity = connection.subscribeIdentity(revoke);
    revoke();
    return () => {
      if (committed.current === token) committed.current = undefined;
      stopGate(); stopIdentity();
      // Settle without scheduling state into a replacement owner or an unmount.
      if (active.current?.token === token) active.current.supersede(false);
    };
  }, [connection, token, completion, matchesLive]);

  const begin = useCallback((): ManagedAttempt<Row, Outcome> | undefined => {
    if (!current()) return undefined; // Before controller/ref/state/counter/request effects.
    const controller = new AbortController();
    let settle!: (outcome: Outcome) => void;
    const done = new Promise<Outcome>((resolve) => { settle = resolve; });
    let settled = false;
    const reported = new Set<unknown>();
    const publishState = (state: RereadState<Row>) => {
      if (state.state === "ready") retained.current = { owner: token.owner, target: token.target, rows: state.rows };
      setSnapshot({ token, state });
    };
    const finish = (result: Outcome, state: RereadState<Row> | undefined, publish: boolean, abort: boolean) => {
      if (settled) return;
      settled = true;
      const ownsSlot = active.current === pending;
      if (ownsSlot) active.current = undefined;
      try {
        if (publish && ownsSlot && committed.current === token && state !== undefined) publishState(state);
        // Retire/publish before abort: a consumer's synchronous abort listener may start a newer attempt.
        if (abort) controller.abort();
      } finally { settle(result); }
    };
    const stillCurrent = () => {
      if (settled) return false;
      if (active.current === pending && matchesLive() && completion.current()) return true;
      finish(superseded, SUPERSEDED, true, true);
      return false;
    };
    const pending: ManagedAttempt<Row, Outcome> = {
      token, signal: controller.signal, done, current: stillCurrent,
      supersede: (publish) => finish(superseded, SUPERSEDED, publish, true),
      frame(apply) { if (!stillCurrent()) return false; apply(); return true; },
      publish(state) { if (!stillCurrent()) return false; publishState(state); return true; },
      report(error) {
        // Refuse obsolete errors before inspecting them; classification itself can synchronously
        // retire this attempt. Recheck after it, immediately at the public reporter boundary.
        if (!stillCurrent() || isAbortFailure(error) || reported.has(error)) return false;
        reported.add(error);
        if (!stillCurrent()) return false;
        try { connection.report(error); }
        catch { /* Public classification of an unknown error must not escape a discarded promise chain. */ }
        return true;
      },
      complete(result, state, abort = false) { if (stillCurrent()) finish(result, state, true, abort); }
    };
    const previous = active.current;
    active.current = pending;
    previous?.supersede(false);
    pending.publish({ state: "loading" }); // Reentry may already have superseded this slot; publish checks it.
    return pending;
  }, [connection, current, completion, matchesLive, token, superseded]);

  const state = snapshot?.token === token && matchesLive() ? snapshot.state : SUPERSEDED;
  const held = retained.current;
  const rows = held?.owner === token.owner && held.target === token.target ? held.rows : undefined;
  return { token, state, projection: projectRead(state, rows), current, begin };
}

/**
 * No automatic request and no authority renewal. Before the first admitted read (and after revocation),
 * the quiescent projection is superseded, never loading/empty. Only a completed admitted read is ready.
 * projection.retained survives superseded, replacement loading and error for the same owner/target.
 * It is display-only: actions needing read data still require ready state AND their existing admission
 * scope. A target or display-owner change clears it; every newer admitted ready replaces it, even [].
 *
 * Use state/projection for rendering, not an unguarded .then(setState) on an outcome. Outcomes describe
 * an attempt, not permission to write into a later owner. request/onAdmitted are trusted read-only code;
 * this hook never calls probe, useKey, connection.call, a mutation or a display-retarget setter. It calls
 * the existing connection.report only for current non-AbortError failures, before error settlement.
 * That public reporter alone decides whether to schedule its authoritative probe; no gate is invented.
 * No automatic effect is supplied. For an initial-read effect, keep request/onAdmitted stable and use
 * the captured callback; do not late-bind a retired callback to new ownership inputs.
 */
export function useRereadAdmission<Row>({ entity, target, request, onAdmitted }: RereadOptions<Row>): RereadAdmission<Row> {
  const { begin, token, state, projection, current } = useReadAttempts<Row, RereadOutcome<Row>>(entity, target, SUPERSEDED);
  const reread = useCallback((): Promise<RereadOutcome<Row>> | undefined => {
    const attempt = begin();
    if (attempt === undefined) return undefined;
    const complete = (result: RereadOutcome<Row>) => attempt.complete(result, result);
    const fail = (error: unknown) => {
      try { attempt.report(error); }
      finally { complete({ state: "error", error }); }
    };
    try {
      if (attempt.current()) {
        onAdmitted?.();
        if (attempt.current()) {
          // Consume rejections even after an ignored abort/late completion; captured API only.
          void Promise.resolve(request(token.apiIdentity, attempt.signal)).then(
            (rows) => complete({ state: "ready", rows }),
            fail
          );
        }
      }
    } catch (error) { fail(error); }
    return attempt.done;
  }, [begin, token, request, onAdmitted]);
  return { token, state, projection, current, reread };
}

/**
 * A replay barrier completes a snapshot, not the stream. Lifetime custody and frame admission remain
 * active until stream.done, disposal, supersession or unmount. Latest admitted attempt wins, including
 * same-token rereads; no per-consumer counter or polling owner is needed. Every frame must use the
 * supplied attempt, never the hook-level current(), which only answers render-token admission.
 *
 * Typical open callback: start the captured API stream with attempt.signal; on each frame call
 * attempt.frame(() => { reduceFrame(); if (isReplayBarrier) attempt.replayed(rows); else attempt.update(rows); });
 * Return the real transport {done}. Maintain replay accumulation locally until the explicit barrier;
 * transport EOF before that barrier is an error, never an invented ready-empty result. Async reducers
 * must re-enter attempt.frame at each application boundary. Do not await inside a frame callback.
 */
export function useRereadStream<Row>({ entity, target, open, onAdmitted }: RereadStreamOptions<Row>): RereadStreamAdmission<Row> {
  const { begin, token, state, projection, current } = useReadAttempts<Row, RereadStreamOutcome>(entity, target, SUPERSEDED);
  const reread = useCallback((): RereadStreamAttempt<Row> | undefined => {
    const managed = begin();
    if (managed === undefined) return undefined;
    let replayed = false;
    const attempt: RereadStreamAttempt<Row> = {
      signal: managed.signal, done: managed.done, current: managed.current, frame: managed.frame, report: managed.report,
      replayed(rows) {
        if (replayed || !managed.current()) return false;
        replayed = true;
        return managed.publish({ state: "ready", rows });
      },
      update: (rows) => managed.current() && replayed && managed.publish({ state: "ready", rows }),
      cancel: () => managed.supersede(true)
    };
    const fail = (error: unknown) => {
      try { managed.report(error); }
      finally { managed.complete({ state: "error", error }, { state: "error", error }, true); }
    };
    try {
      if (managed.current()) {
        onAdmitted?.();
        if (managed.current()) {
          const stream = open(token.apiIdentity, attempt);
          void Promise.resolve(stream.done).then(() => {
            if (!managed.current()) return;
            if (!replayed) fail(new Error("Stream ended before its replay barrier"));
            else managed.complete({ state: "ended" }, undefined, true);
          }, fail);
        }
      }
    } catch (error) { fail(error); }
    return attempt;
  }, [begin, token, open, onAdmitted]);
  return { token, state, projection, current, reread };
}
