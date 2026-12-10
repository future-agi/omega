// An agent step's answer as one message frame, for a model that does not stream. A model that streams gives `workflow.model.stream`
// deltas, and the messages modes send one frame for each. A model that answers in one piece gives none (the workflow does not record
// the runtime's synthetic stream events), so a chat client would show nothing; the answer is in the step's output when it ends, and
// this gives it as one frame then, when the step is an agent step that began and sent no delta. Resumed followers
// prime this tracker from the skipped event prefix so they neither drop a reply nor repeat a streamed one.
import { isJsonObject, type JsonObject } from "@omega/studio-protocol";
import { agentAnswerOf } from "../../chat-messages-state.js";

export interface AgentAnswer {
  readonly nodeId: string;
  readonly text: string;
  readonly callId: string;
}

/** The per-stream memory of which steps began and which streamed deltas. */
export interface AgentAnswerTracker {
  /** Sees one stored event (under its namespace) and returns the answer it completes, if any. */
  observe(ns: readonly string[] | null, event: JsonObject): AgentAnswer | undefined;
}

export function createAgentAnswerTracker(): AgentAnswerTracker {
  // key -> whether a delta came since the step began
  const open = new Map<string, boolean>();
  const keyOf = (ns: readonly string[] | null, nodeId: string) => `${ns === null ? "" : ns.join("|")}\u0000${nodeId}`;
  return {
    observe(ns, event) {
      if (typeof event.nodeId !== "string") return undefined;
      const key = keyOf(ns, event.nodeId);
      if (event.kind === "workflow.step.started") { open.set(key, false); return undefined; }
      if (event.kind === "workflow.model.stream") {
        const stream = event.modelStream;
        if (isJsonObject(stream) && (stream.kind === "model.stream.delta" || typeof stream.text === "string") && open.has(key)) open.set(key, true);
        return undefined;
      }
      if (event.kind !== "workflow.step.finished") return undefined;
      const streamed = open.get(key);
      open.delete(key);
      const metadata = event.metadata;
      if (event.nodeKind !== "agent" || streamed !== false || (isJsonObject(metadata) && metadata.langgraphNative === true)) return undefined;
      const step = isJsonObject(event.step) ? event.step : undefined;
      if (step === undefined || step.status !== "succeeded") return undefined;
      const answer = agentAnswerOf(step.output);
      return answer === undefined || answer.content === "" ? undefined : { nodeId: event.nodeId, text: answer.content, callId: answer.id };
    }
  };
}
