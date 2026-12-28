// "Rerun from this step" (STUDIO-10X calm rule 13, preview before you pay): one concern. Once there is something to
// rerun with (a saved setting, saved code), the server's dry run of a replay from the step about to run the node is read
// and said in plain lines (what is reused, what runs again and with which settings, what asks again, what is not
// undone); nothing has run and no model was called. Only then is the one primary offered. Changed code asks for "Run
// with the current code" first, as every fork does. The new run is a version of the turn, on its conversation.

import { useCallback, useEffect, useState, type ReactElement } from "react";
import { StudioClientError, type StudioForkPlan, type StudioForkRequest, type StudioInfo } from "@omega/studio-protocol/client";
import { useOptionalBreakpoints } from "../breakpoints/breakpoints-context.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { isRefusalWords, refusedOnAttempt } from "../connection/caller-may.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { problemLine } from "../deployment/stop-words.js";
import { stepCheckpoints, type RunModel } from "../run/run-model.js";
import { isRunExecuting } from "../run/status.js";
import { refusalWords } from "./fork-words.js";
import { ForkPreview, type ForkPreviewProps } from "./ForkPreview.js";
import { publishPlanPreview } from "./plan-preview.js";
import "./fork.css";

type Preview = ForkPreviewProps["preview"] | { readonly state: "idle" };

export interface RerunFromStepProps {
  readonly run: RunModel | undefined;
  /** The node rerun: the button names its step as the step view and the map do ("step 2 of 3"). */
  readonly nodeId: string;
  /** The step (its index among the run's checkpoints) about to run the node. */
  readonly index: number;
  /** What the rerun runs with besides the run's own (`preset`: a setting, or null for as written). */
  readonly extra: Pick<StudioForkRequest, "preset" | "reason">;
  /** Something changed and is saved: the plan is read only then. */
  readonly ready: boolean;
  /** Read the plan again when this changes (a save, a reload). */
  readonly version: string;
  readonly nameOf: (nodeId: string) => string;
  readonly openRun: (runId: string, threadId: string | null) => void;
  /** The primary is this block's (else another button on the page is, and this one is secondary). */
  readonly primary: boolean;
}

export function RerunFromStep({ run, nodeId, index, extra, ready, version, nameOf, openRun, primary }: RerunFromStepProps): ReactElement | null {
  const { connection } = useConnection();
  const savedBreakpoints = useOptionalBreakpoints()?.sendable();
  const breakpointsKey = JSON.stringify(savedBreakpoints ?? null);
  const checkpoint = run === undefined ? undefined : stepCheckpoints(run)[index];
  const [preview, setPreview] = useState<Preview>({ state: "idle" });
  const [acknowledged, setAcknowledged] = useState(false);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const extraKey = JSON.stringify(extra);
  const request = useCallback((): StudioForkRequest => {
    const bp = JSON.parse(breakpointsKey) as NonNullable<StudioForkRequest["breakpoints"]> | null;
    return {
      checkpointId: checkpoint?.id ?? "", ...(JSON.parse(extraKey) as Partial<StudioForkRequest>), ...(acknowledged ? { acknowledgeDrift: true } : {}),
      ...(bp === null ? {} : { breakpoints: bp })
    };
  }, [checkpoint?.id, extraKey, acknowledged, breakpointsKey]);
  const executing = run === undefined || isRunExecuting(run.status);
  useEffect(() => {
    if (!ready || executing || run === undefined || checkpoint === undefined) { setPreview({ state: "idle" }); return; }
    let live = true;
    setPreview({ state: "loading" });
    connection.call((api) => api.previewFork(run.runId, request())).then(
      (answer) => { if (live) setPreview({ state: "ready", plan: answer.plan }); },
      (error: unknown) => { if (live) setPreview(refused(error, connection.info)); }
    );
    return () => { live = false; };
  }, [connection, ready, executing, run?.runId, checkpoint?.id, request, version]); // eslint-disable-line react-hooks/exhaustive-deps
  // The map previews the plan while it is shown (plan-preview.ts), and draws the turn again when it goes.
  const shownPlan = preview.state === "ready" ? preview.plan : undefined;
  useEffect(() => { publishPlanPreview(shownPlan); }, [shownPlan]);
  useEffect(() => () => publishPlanPreview(undefined), []);
  if (run === undefined || checkpoint === undefined || executing) return null;
  const start = () => {
    if (starting || preview.state !== "ready") return;
    setStarting(true);
    setProblem(undefined);
    connection.call((api) => api.fork(run.runId, request(), { background: true })).then(
      (answer) => openRun(answer.run.id, answer.run.threadId),
      (error: unknown) => { setStarting(false); setProblem(stopRefusalOf(error) ?? refusedOnAttempt(error, "run", connection.info) ?? (error instanceof Error ? error.message : String(error))); }
    );
  };
  const plan: StudioForkPlan | undefined = preview.state === "ready" ? preview.plan : undefined;
  // The node's own step in this turn (its newest record), else the one after the checkpoint it runs from.
  const ran = [...(run.view?.steps ?? [])].reverse().find((step) => step.nodeId === nodeId);
  const step = (ran?.superstep ?? checkpoint.superstep + 1) + 1;
  return (
    <section className="rerun-from-step" data-testid="rerun-from-step" data-state={preview.state} aria-label="Rerun from this step">
      <h3 className="step-view-part-title">What will happen</h3>
      {preview.state === "idle" && <p className="quiet" data-testid="rerun-idle">Make a change to see what a rerun from step {step} would do.</p>}
      {preview.state !== "idle" && (
        <ForkPreview turnBegan={run?.view?.createdAt} preview={preview} acknowledged={acknowledged} acknowledge={setAcknowledged} moveTo={() => undefined} nameOf={nameOf} />
      )}
      {problem !== undefined && <p className="form-problem" role="alert">{isRefusalWords(problem) ? problem : problemLine("The rerun did not start", problem)}</p>}
      {plan !== undefined && (plan.drift.status === "ok" || acknowledged) && (
        <div className="fork-actions">
          <button type="button" className="button" data-variant={primary ? "primary" : "secondary"} aria-busy={starting} onClick={start}
            data-testid="rerun-confirm" title="Runs the steps from here again; earlier steps are reused as they were.">
            {starting ? "Starting…" : `Rerun from step ${step}`}
          </button>
        </div>
      )}
    </section>
  );
}

function refused(error: unknown, info: StudioInfo | undefined): Preview {
  const role = refusedOnAttempt(error, "run", info);
  if (role !== undefined) return { state: "refused", refusal: { text: role } };
  if (error instanceof StudioClientError && error.code === "drift_not_acknowledged") {
    const nodeIds = Array.isArray(error.details?.nodeIds) ? error.details.nodeIds.filter((id): id is string => typeof id === "string") : [];
    return { state: "drift", nodeIds, reason: typeof error.details?.reason === "string" ? error.details.reason : error.message };
  }
  if (error instanceof StudioClientError) return { state: "refused", refusal: refusalWords(error.code, error.message, error.details) };
  return { state: "refused", refusal: { text: `Something went wrong: ${error instanceof Error ? error.message : String(error)}` } };
}
