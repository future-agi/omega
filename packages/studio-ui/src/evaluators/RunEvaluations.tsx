import { useEffect, useState, type ReactElement } from "react";
import type { StudioExperimentEvaluator, StudioRunEvaluation } from "@omega/studio-protocol/client";
import { When } from "../app/when-words.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { ownOf } from "../util/shared-guards.js";

// Persisted quality evidence only: never resolve a pinned evaluator against today's registry.
type History = { readonly state: "loading" } | { readonly state: "failed"; readonly message: string } |
  { readonly state: "ready"; readonly records: readonly StudioRunEvaluation[] };

export function RunEvaluations(props: { readonly runId: string; readonly revision?: number }): ReactElement | null {
  const runId = ownOf(props, "runId");
  const revision = ownOf(props, "revision") ?? 0;
  const { connection, epoch, gate } = useConnection();
  const ready = gate?.kind === "ready";
  const [loaded, setLoaded] = useState<{ runId: string; connection: typeof connection; history: History }>();
  useEffect(() => {
    if (runId === undefined || !ready) return;
    let live = true;
    setLoaded({ runId, connection, history: { state: "loading" } });
    connection.call((api) => api.runs.listEvaluations(runId)).then(
      (result) => {
        if (live) setLoaded({ runId, connection, history: { state: "ready", records: [...(ownOf(result, "evaluations") ?? [])]
          .sort((a, b) => Date.parse(ownOf(b, "createdAt") ?? "") - Date.parse(ownOf(a, "createdAt") ?? "")) } });
      },
      (error: unknown) => {
        if (live) setLoaded({ runId, connection, history: { state: "failed", message: error instanceof Error ? error.message : String(error) } });
      }
    );
    return () => { live = false; };
  }, [connection, runId, ready, epoch, revision]);
  if (runId === undefined) return null;
  // Fence the render as well as the completion: a new target cannot briefly show the old run's results.
  const history = loaded?.runId === runId && loaded.connection === connection ? loaded.history : { state: "loading" } as const;
  return (
    <section aria-label="Saved evaluations">
      <h3>Saved evaluations</h3>
      <p className="muted">Quality results, separate from the chain check of the run record.</p>
      {history.state === "loading" && <p role="status">Loading saved evaluations…</p>}
      {history.state === "failed" && <p className="problem" role="alert">Could not load saved evaluations: {history.message}</p>}
      {history.state === "ready" && (history.records.length === 0 ? <p>No saved evaluations for this run.</p> : (
        <ol className="receipts">
          {history.records.map((record, index) => (
            <li className="receipt" data-testid="run-evaluation" key={ownOf(record, "id") ?? index}>
              <p><strong>{status(ownOf(record, "passed"))}</strong> · Score: {ownOf(record, "score")}</p>
              <p>{ownOf(record, "id")} · <When at={ownOf(record, "createdAt") ?? ""} /></p>
              <h4>Pinned evaluators</h4>
              <ul>{(ownOf(record, "evaluators") ?? []).map((evaluator, i) => (
                <li key={i}>
                  {ownOf(evaluator, "id") ?? `Evaluator ${i + 1}`} · {ownOf(evaluator, "kind")} · {provenance(evaluator)}
                  {ownOf(evaluator, "params") !== undefined && <pre>{JSON.stringify(ownOf(evaluator, "params"), null, 2)}</pre>}
                </li>
              ))}</ul>
              <h4>Judge results</h4>
              <ul>{(ownOf(record, "judges") ?? []).map((judge, i) => (
                <li key={i}>
                  <p>{ownOf(judge, "id")} · {ownOf(judge, "kind")} · {status(ownOf(judge, "passed"))} · Score: {ownOf(judge, "score")}</p>
                  <p>{ownOf(judge, "reason")}</p>
                </li>
              ))}</ul>
            </li>
          ))}
        </ol>
      ))}
    </section>
  );
}

function status(passed: boolean | undefined): string {
  return passed === true ? "Passed" : passed === false ? "Failed" : "Status unavailable";
}
function provenance(evaluator: StudioExperimentEvaluator): string {
  const source = ownOf(evaluator, "source");
  if (source === undefined) return "Inline evaluator";
  const name = ownOf(source, "name"), version = ownOf(source, "version");
  return name !== undefined && version !== undefined ? `${name} · Version ${version}` : "Provenance unavailable";
}
