// The failure card (STUDIO-10X §6.9): a failed turn says where and why, and offers the fix that matches the cause. It
// never says only "Failed". The header names the step, its number, its attempt and its own time; the error is shown
// as the run recorded it, under one line naming its cause when the text states one; "What it was given" names the step
// it came from. Retry this step is the one primary action: a replay from the checkpoint before the failed step, so
// every earlier step is reused, previewed in one line from the server's dry run before anything runs (calm rule 13) and
// disabled until that plan is in. It is filled only when it is the conversation's one primary (story/primary.ts: the
// last turn's failure while nothing waits for you); an earlier turn's Retry is quiet and never takes focus. The plan is
// asked again whenever omega dev loads new code, and a save while the card is shown is said on the plan line ("Code
// reloaded after this step failed: the retry runs the new code"), so what Enter runs is never a surprise (K5). When the dry run says your code changed since this turn in steps the retry runs again,
// the same button says "Retry with your new code" (the replay acknowledges the drift); the plan line says the code
// changed in every drift case, so what it runs is never a surprise. A rate limit's stated wait is shown as recorded;
// retrying requires an explicit action, even after that wait. The card takes focus when it appears, so Enter retries;
// it takes it from the box the turn was sent from too, until someone types there again (input/send-focus.ts, K5).
// A model whose credentials were missing or refused gets Add a model as the card's primary (6.9, 6.16): the sheet opens,
// and once it has a key (or another model) the step runs again, reusing the steps before it; Retry this step stays beside
// it. The raw response of a provider that refused is never shown here (failure-cause.ts); Raw events keep it. What a tool
// was given are its call's arguments, read when they are asked for; the step's own input is what the step before said.

import { useEffect, useRef, useState, type ReactElement } from "react";
import { useNodeCalls } from "../calls/useNodeCalls.js";
import { useEntryModel } from "../add-model/useEntryModel.js";
import { useModelGateContext } from "../add-model/useModelGate.js";
import { StudioClientError, type StudioForkPlan, type StudioRunView } from "@omega/studio-protocol/client";
import { readsKeyStatus, takesKeys } from "../add-model/model-access.js";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, refusedOnAttempt, useCallerRefusal } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { useDevState } from "../drift/DevEvents.js";
import { Icon } from "../icons/icons.js";
import { typingIn } from "../input/send-focus.js";
import { ledHere } from "../interrupts/led-here.js";
import { seconds, type RunLineInput } from "../story/run-line.js";
import { ValueBlock } from "../story/ValueBlock.js";
import { answerShape, answerText } from "../render/answer-shape.js";
import { valueText } from "../render/SafeText.js";
import { credentialsNext, failureCause, failureDisplayText, nextWithoutRetry } from "./failure-cause.js";
import { pendingRetry, retriesNewCode, retryCheckpoint, retryPlanLine } from "./retry-plan.js";
import { GatewayEvidencePanel } from "../gateway-evidence/GatewayEvidence.js";
import { onlyLooks } from "../run/reader-words.js";
import "./failure.css";

export interface FailedStep {
  readonly nodeId: string;
  readonly nodeKind: string;
  readonly error: string | undefined;
  readonly attempts: number;
  /** The attempts its node declares (1 when none). */
  readonly declared: number;
  /** The step's number in the turn. */
  readonly step: number;
  readonly input: unknown;
  /** Its own time, from the run totals. */
  readonly durationMs: number | undefined;
  /** The model its node declares (`config.model`), named when the error does not name one. */
  readonly model?: string | undefined;
}

export interface FailureCardProps {
  readonly runId: string;
  readonly view: StudioRunView;
  /** The agent's name, as the Add a model sheet says it. */
  readonly agent: string;
  readonly failed: FailedStep;
  /** This failed step is the rejected gate; the turn's exact decision supplies the same words as its run line. */
  readonly rejected?: RunLineInput["rejected"];
  readonly title: (nodeId: string) => string;
  /** The server forks and replays runs (`fork` capability): Retry this step is offered. */
  readonly canRetry: boolean;
  /** A retry started: the page moves to the new version. */
  readonly onRetried: (runId: string) => void;
  /** Retry is the conversation's one filled button (and takes focus, so Enter retries). */
  readonly primary: boolean;
  /** The dry run's answer: refused (no Retry offered) or not. */
  readonly onPlan?: (refused: boolean) => void;
}

/**
 * What a step was given, as the value it is: a tool result it was handed reads as what that tool returned (the result's
 * id, name and timing are the runtime's, read in Raw; calm rule 9), any other value as its JSON.
 */
export function givenText(input: unknown): string {
  const isResult = typeof input === "object" && input !== null && !Array.isArray(input)
    && typeof (input as Record<string, unknown>).name === "string" && typeof (input as Record<string, unknown>).ok === "boolean" && "content" in input;
  if (!isResult) return valueText(input);
  const content = (input as { content: unknown }).content;
  return typeof content === "string" ? answerText(answerShape(content)) || content : valueText(content);
}

// `unavailable`: the agent cannot run here now (its code no longer loads): no Retry and no line here, since the
// composer's place says why and what brings Retry back (failure/CannotRunBar.tsx); never the server's "cannot be forked".
type Plan = { readonly state: "loading" } | { readonly state: "ready"; readonly plan: StudioForkPlan; readonly checkpointId: string }
  | { readonly state: "refused"; readonly message: string } | { readonly state: "unavailable" };

/** What a failed tool was given: the arguments of its last call, or what the step before said where they were not kept. */
function ToolGiven({ runId, nodeId, input }: { readonly runId: string; readonly nodeId: string; readonly input: unknown }): ReactElement {
  const { calls, problem } = useNodeCalls(runId, nodeId, false, "");
  if (calls === undefined && problem === undefined) return <p className="quiet" role="status">Reading what it was given…</p>;
  const last = calls?.calls.filter((item) => item.kind === "tool").at(-1);
  if (last?.kind === "tool" && last.call.arguments !== null) return <ValueBlock label="Given" text={valueText(last.call.arguments)} />;
  return <>
    <p className="quiet" data-testid="failure-given-before">The arguments of its call were not kept. This is what the step before it gave:</p>
    <ValueBlock label="Given" text={givenText(input)} />
  </>;
}

export function FailureCard({ runId, view, agent, failed, rejected, title, canRetry, onRetried, primary: filled, onPlan }: FailureCardProps): ReactElement {
  const { connection } = useConnection();
  const savedBreakpoints = useOptionalBreakpoints()?.sendable();
  const breakpointsKey = JSON.stringify(savedBreakpoints ?? null);
  // New code loaded (a file was saved): the dry run is asked again, so the plan and the button say what Enter runs now.
  const { generation } = useDevState();
  // A credentials failure whose error names no model (a token exchange) is said with the entry's one model, when it has one.
  // A person's rejection reason is not a crash to classify, even when it mentions a timeout or code that won't load.
  const named = failureCause(rejected === undefined ? failed.error : undefined, failed.nodeKind, failed.model);
  const entryModel = useEntryModel(view.entryId, named.kind === "credentials" && named.model === undefined);
  const cause = entryModel === undefined ? named : failureCause(failed.error, failed.nodeKind, entryModel);
  const modelGate = useModelGateContext();
  const checkpoint = retryCheckpoint(view.checkpoints, failed.nodeId);
  const [plan, setPlan] = useState<Plan>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [given, setGiven] = useState(false);
  const primary = useRef<HTMLButtonElement>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const led = ledHere(view, failed.nodeId);
  // A caller the server's list refuses a run is not offered Retry: it shows off, with the reason, and no dry run is asked.
  const refused = useCallerRefusal("run");

  useEffect(() => {
    if (!canRetry || refused !== null || checkpoint === undefined) return;
    let alive = true;
    setPlan({ state: "loading" });
    const bp = JSON.parse(breakpointsKey) as import("@omega/studio-protocol/client").StudioBreakpoints | null;
    connection.call((api) => api.previewFork(runId, { checkpointId: checkpoint.id, ...(bp === null ? {} : { breakpoints: bp }) })).then(
      (preview) => { if (alive) setPlan({ state: "ready", plan: preview.plan, checkpointId: checkpoint.id }); },
      (error: unknown) => {
        if (!alive) return;
        if (error instanceof StudioClientError && error.code === "entry_unavailable") setPlan({ state: "unavailable" });
        else setPlan({ state: "refused", message: refusedOnAttempt(error, "run", connection.info) ?? (error instanceof Error ? error.message : String(error)) });
      }
    );
    return () => { alive = false; };
  }, [connection, runId, checkpoint?.id, canRetry, generation, refused, breakpointsKey]);
  useEffect(() => { onPlan?.(plan.state === "refused" || plan.state === "unavailable" || refused !== null); }, [onPlan, plan.state, refused]);

  const retry = () => {
    if (!canRetry || refused !== null || checkpoint === undefined || plan.state !== "ready" || plan.checkpointId !== checkpoint.id || busy) return;
    setBusy(true); setProblem(undefined);
    const bp = JSON.parse(breakpointsKey) as import("@omega/studio-protocol/client").StudioBreakpoints | null;
    connection.call((api) => api.fork(runId, {
      checkpointId: plan.checkpointId, reason: retryLabel,
      ...(plan.plan.drift.status === "warn" ? { acknowledgeDrift: true } : {}),
      ...(bp === null ? {} : { breakpoints: bp })
    }, { background: true })).then(
      (result) => onRetried(result.run.id),
      // A stopped deployment's refusal says how to resume; a refusal for the caller's role (403) is said in the one reason, in place.
      (error: unknown) => setProblem(stopRefusalOf(error) ?? refusedOnAttempt(error, "run", connection.info) ?? (error instanceof StudioClientError ? error.message : `omega dev did not start the retry: ${error instanceof Error ? error.message : String(error)}`))
    ).finally(() => setBusy(false));
  };

  // A model added from this card asks for the retry; it runs once the dry run's plan is in (pendingRetry).
  const [retryAsked, setRetryAsked] = useState(false);
  const nextRetry = pendingRetry(retryAsked, plan.state, busy);
  useEffect(() => {
    if (nextRetry === "none" || nextRetry === "wait") return;
    setRetryAsked(false);
    if (nextRetry === "run") retry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nextRetry]);
  // Credentials missing or refused, and omega dev can take a key here: Add a model leads, then the step runs again.
  const entryId = view.entryId;
  const canAdd = cause.kind === "credentials" && modelGate.addModel !== undefined && entryId !== null && canRetry && checkpoint !== undefined
    && plan.state !== "refused" && plan.state !== "unavailable";
  const addModel = () => {
    if (asking || modelGate.addModel === undefined || entryId === null) return;
    setAsking(true);
    modelGate.addModel({ id: entryId, label: agent }).then((go) => { if (go) setRetryAsked(true); }, (error: unknown) => {
      setProblem(`omega dev did not say what this agent needs: ${error instanceof Error ? error.message : String(error)}`);
    }).finally(() => setAsking(false));
  };
  // A server that reads credential status but takes no key (omega serve) is a deployment: its environment holds them.
  const capabilities = connection.info?.capabilities;
  const advice = cause.kind === "credentials" ? credentialsNext(canAdd, readsKeyStatus(capabilities) && !takesKeys(capabilities)) : cause.next;
  const next = advice !== undefined && (!canRetry || checkpoint === undefined || plan.state === "refused") ? nextWithoutRetry(advice) : advice;

  // Enter does the card's primary: it takes focus once it can act (Add a model at once; Retry once its plan is in),
  // unless someone is typing. The box this turn was sent from, untouched since, is not someone typing (send-focus.ts, K5).
  useEffect(() => {
    if (!filled || (!canAdd && plan.state !== "ready")) return;
    if (!typingIn(document.activeElement)) (canAdd ? addButton : primary).current?.focus({ preventScroll: true });
  }, [plan.state, filled, canAdd]);

  // Your code changed since this turn (the dry run says so): the retry runs the new code, and its button says that.
  const newCode = plan.state === "ready" && retriesNewCode(plan.plan);
  const retryLabel = rejected !== undefined ? "Ask again" : newCode ? "Retry with your new code" : "Retry this step";
  const why = rejected?.reason?.trim() ?? "";
  const rejectionText = rejected?.by === undefined ? "Rejected." : `Rejected by ${rejected.by}${why === "" ? "." : `: ${why}`}`;
  // omega dev loaded code again while this card was shown (a save): the retry runs that code. The dry run names changed
  // steps only when the graph's shape changed, so a fix inside a tool is said here, never claimed for a step.
  const shownAt = useRef(generation);
  const reloaded = generation > shownAt.current && !(plan.state === "ready" && plan.plan.drift.status === "warn");
  const attempt = failed.declared > 1 && failed.declared >= failed.attempts ? `attempt ${failed.attempts} of ${failed.declared}` : failed.attempts > 1 ? `attempt ${failed.attempts}` : undefined;
  const head = [`step ${failed.step}`, attempt, failed.durationMs === undefined ? undefined : seconds(failed.durationMs)].filter(Boolean).join(" · ");
  return (
    <section className="failure-card" data-testid="failure-card" data-step-node={failed.nodeId} data-cause={cause.kind}>
      <header className="failure-head">
        <Icon name="cross" size={16} />
        <strong>{title(failed.nodeId)} {rejected === undefined ? "failed" : "was rejected"}</strong>
        <span className="quiet">· {head}</span>
      </header>
      <div className="failure-body">
        {cause.headline !== undefined && <p className="failure-cause" data-testid="failure-cause">{cause.headline}</p>}
        <p className="failure-text" data-testid="failure-error">{rejected === undefined ? failureDisplayText(failed.error, cause) : rejectionText}</p>
        {rejected === undefined && <GatewayEvidencePanel runId={runId} nodeId={failed.nodeId} onlyRecorded />}
        {failed.input !== undefined && failed.input !== null && (
          <div className="failure-given">
            <button type="button" className="text-button" aria-expanded={given} onClick={() => setGiven(!given)} data-testid="failure-given-toggle">
              {given ? "Hide" : "Show"} what it was given{led === undefined || failed.nodeKind === "tool" ? "" : ` (from ${led.step === 0 ? (onlyLooks() ? "the input" : "your input") : title(led.nodeId)})`}
            </button>
            {given && (failed.nodeKind === "tool" ? <ToolGiven runId={runId} nodeId={failed.nodeId} input={failed.input} /> : <ValueBlock label="Given" text={givenText(failed.input)} />)}
          </div>
        )}
        {canRetry && checkpoint !== undefined && plan.state !== "refused" && plan.state !== "unavailable" && (
          <div className="failure-actions">
            {canAdd && (
              <button ref={addButton} type="button" className="button" data-variant={filled ? "primary" : "secondary"} data-testid="failure-add-model"
                disabled={asking || busy} aria-busy={asking} onClick={addModel}>Add a model</button>
            )}
            <button ref={primary} type="button" className="button" data-variant={filled && !canAdd ? "primary" : "secondary"} data-testid="retry-step"
              disabled={plan.state !== "ready" || busy || refused !== null} title={refused ?? (plan.state === "loading" ? "Working out what a retry runs…" : undefined)} aria-busy={busy} onClick={retry}>
              {retryLabel}
            </button>
          </div>
        )}
        {plan.state === "ready" && canRetry && (
          <p className="failure-plan quiet" data-testid="retry-plan">
            {retryPlanLine(plan.plan, title)}{reloaded && <span data-testid="retry-reloaded"> Code reloaded after this step failed: the retry runs the new code.</span>}
          </p>
        )}
        {plan.state === "loading" && canRetry && checkpoint !== undefined && <p className="failure-plan quiet">{refused !== null ? <RefusedNote reason={refused} /> : "Working out what a retry runs…"}</p>}
        {plan.state === "refused" && canRetry && <p className="failure-plan quiet" data-testid="retry-refused">
          {isRefusalWords(plan.message) ? plan.message : `This step can't be retried from here: ${plan.message}`}</p>}
        {next !== undefined && <p className="failure-next quiet" data-testid="failure-next">{next}</p>}
        {problem !== undefined && <p className="problem" role="alert" data-testid="retry-problem">{problem}</p>}
      </div>
    </section>
  );
}
