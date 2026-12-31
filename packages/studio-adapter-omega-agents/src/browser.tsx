// Browser-only entry: no runtime import of the harness or Node modules.
import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { listInterrupts, type StudioClient, type StudioInterrupt } from "@omega/studio-protocol/client";
import type { OmegaAgentObservation } from "@omega/agent-harness/agents";
import { CallLine, PendingRequests } from "./approvals/pending-requests.js";

export { CallLine, PendingRequests };

export interface OmegaAgentObservedProps {
  readonly client: StudioClient;
  readonly runId: string | undefined;
  readonly onChat: () => void;
  readonly decision: ReactNode;
}

/** Observations, not a forecast graph. SSE replays the durable log before delivering live events. */
export function OmegaAgentObserved({ client, runId, onChat, decision }: OmegaAgentObservedProps): ReactElement {
  const [events, setEvents] = useState<readonly OmegaAgentObservation[]>([]);
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState<readonly StudioInterrupt[]>([]);
  useEffect(() => {
    setEvents([]); setProblem(undefined); setPending([]);
    if (runId === undefined) return;
    let current = true;
    const readDecisions = () => listInterrupts(client, { runId, status: "pending" }).then((result) => {
      if (current) setPending(result.interrupts);
    });
    void readDecisions().catch((error: unknown) => { if (current) setProblem(String(error)); });
    const stream = client.streamRun(runId, { onFrame(frame) {
      let raw: unknown;
      try { raw = JSON.parse(frame.data); } catch { return; }
      const observation = observationOf(raw);
      if (observation !== undefined) setEvents((previous) => previous.some((item) => item.id === observation.id) ? previous : [...previous, observation]);
    } });
    void stream.done.then(readDecisions).catch((error: unknown) => {
      if (current) setProblem(error instanceof Error ? error.message : String(error));
    });
    return () => { current = false; stream.close(); };
  }, [client, runId]);
  const truncation = outputTruncationOf(events);
  const latestTodos = [...events].reverse().find((event) => event.kind === "todo.updated");
  const todos = Array.isArray(latestTodos?.data.items) ? latestTodos.data.items : [];
  return <main className="home" data-testid="omega-agent-observed" style={{ overflow: "auto", padding: 24 }}>
    <button type="button" className="link-button" onClick={onChat}>Back to Chat</button>
    <h1>Observed execution</h1>
    <p className="muted">Only events emitted by this Omega Agents handle. There is no static decision graph.</p>
    {runId === undefined && <p>Send a message in Chat to observe a run.</p>}
    {problem !== undefined && <p role="alert">{problem}</p>}
    {truncation !== undefined && <p role="status" data-testid="omega-agent-output-truncation">
      {truncation.reason === "byte_limit"
        ? `Output cut at ${truncation.limitBytes} bytes (of ${truncation.originalBytes})`
        : <>The answer was cut at the model's output limit (provider stop: <code>{truncation.providerStopReason}</code>).</>}
    </p>}
    {/* What waits for the person comes first, with its decision; what has happened stands under it. */}
    {pending.map((interrupt) => <section key={interrupt.id} aria-label="Exact guarded requests" data-testid="omega-agent-approval-requests" style={{ marginBottom: 24 }}>
      <h2>{interrupt.label}</h2>
      <PendingRequests input={interrupt.input} />
    </section>)}
    {decision}
    <section aria-label="Plan and todos" data-testid="omega-agent-todos">
      <h2>Plan and todos</h2>
      {todos.length === 0 ? <p className="muted">No todo update observed.</p> : <ul>{todos.map((item, index) => {
        const todo = item as { id?: string; title?: string; status?: string };
        return <li key={todo.id ?? index}>{todo.title} · {Object.hasOwn(todo, "status") ? todo.status : undefined}</li>;
      })}</ul>}
    </section>
    <section aria-label="Observed events">
      <h2>Tool and child timeline</h2>
      <ol>{events.map((event) => <li key={event.id} data-testid="omega-agent-event" data-event-id={event.id}>
        <strong>{event.kind}</strong> · {agentLabelOf(event)} · <code>{event.id}</code>
        <details><summary>Event data</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(event.data, null, 2)}</pre></details>
      </li>)}</ol>
    </section>
  </main>;
}

/**
 * Who an event belongs to: the delegation path, else the agent the observation names (a requesting specialist or the
 * active handoff target), else "main". A delegation's own start/finish name the target, not the actor.
 */
export function agentLabelOf(event: OmegaAgentObservation): string {
  if (event.agentPath.length > 0) return event.agentPath.join(" / ");
  const named = ["model", "tool.started", "tool.finished", "approval.requested"].includes(event.kind) && typeof event.data.agent === "string" && event.data.agent !== "";
  return named ? event.data.agent as string : "main";
}

/** Why an answer was cut: the provider's output limit, or Omega's byte cap with the kept and original sizes. */
export type OmegaAgentOutputTruncation =
  | { readonly reason: "output_limit"; readonly providerStopReason: string }
  | { readonly reason: "byte_limit"; readonly limitBytes: number; readonly keptBytes: number; readonly originalBytes: number; readonly providerStopReason?: string };

/** The answer cut (R605: the provider's output-limit stop, or Omega's byte cap) the run's finished observation carries, or undefined: read, never inferred. */
export function outputTruncationOf(events: readonly OmegaAgentObservation[]): OmegaAgentOutputTruncation | undefined {
  const finished = [...events].reverse().find((event) => event.kind === "run.finished");
  const value: unknown = finished?.data.outputTruncation;
  if (value === null || typeof value !== "object") return undefined;
  const field = (key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const reason = field("reason");
  const stop = field("providerStopReason");
  if (reason === "byte_limit") {
    const limitBytes = field("limitBytes"), keptBytes = field("keptBytes"), originalBytes = field("originalBytes");
    if (typeof limitBytes !== "number" || typeof keptBytes !== "number" || typeof originalBytes !== "number") return undefined;
    return { reason, limitBytes, keptBytes, originalBytes, ...(typeof stop === "string" ? { providerStopReason: stop } : {}) };
  }
  if (reason !== "output_limit" || typeof stop !== "string") return undefined;
  return { reason: "output_limit", providerStopReason: stop };
}

export function observationOf(value: unknown): OmegaAgentObservation | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const event = value as { kind?: unknown; metadata?: { observation?: unknown } };
  if (event.kind !== "studio.omega-agent.observation") return undefined;
  const o = event.metadata?.observation as Partial<OmegaAgentObservation> | undefined;
  if (o?.protocol !== "omega-agents-observation/v1" || typeof o.id !== "string" || typeof o.kind !== "string" ||
    !Array.isArray(o.agentPath) || o.data === null || typeof o.data !== "object") return undefined;
  return o as OmegaAgentObservation;
}
