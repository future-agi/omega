// Deterministic fixture: a scripted model behind runAgent, no live provider.
import { expect, it } from "vitest";
import type { JsonValue, Message, ModelProvider, ModelRequest } from "./index.js";
import type { TaskNode } from "./verified-task-tree.js";
import { agentNodeSolver } from "./verified-tree-society-adapter.js";
import type { RunAgentOptions } from "./framework.js";

// The caller's history ends in a proposal; the tree then sends its own node prompt.
const history: Message[] = [{ role: "user", content: "Check record 7." }, { role: "assistant", content: "Found record 7. Shall I run update_record?" }];
const node: TaskNode = { id: "n", goal: "Yes, update record 7.", depth: 1, status: "solving", attempts: 0, childIds: [] };

function fixture() {
  const writes: number[] = [], notes: number[] = [], requests: ModelRequest[] = [];
  const model: ModelProvider = { id: "aft-tree", supports: ["text", "tools"], async generate(request) {
    requests.push(request);
    const last = request.messages.at(-1);
    if (last?.role === "user" && last.metadata?.runtimeContinuation === "action_follow_through") {
      notes.push(1);
      return { content: "", toolCalls: [{ id: "w", name: "update_record", arguments: { id: 7 } }] };
    }
    return { content: last?.role === "tool" ? "Updated." : "Done." };
  } };
  const tool = { name: "update_record", description: "Update the record.", mutating: true, approval: "never" as const,
    inputSchema: { type: "object" }, execute: () => { writes.push(1); return { updated: true }; } };
  const options = (run: RunAgentOptions["run"]): RunAgentOptions =>
    ({ providers: [model], tools: [tool], streaming: "off", autoTracing: false, run });
  const counts = () => ({ requests: requests.length, notes: notes.length, writes: writes.length });
  return { requests, options, counts };
}

const agentOf = () => ({ id: "worker", name: "Worker", instructions: "Do the node.", model: "aft-tree", tools: ["update_record"] });

it("A-N1: a verified-tree node prompt is tree-authored, not the user's reply to a proposal", async () => {
  const f = fixture();
  await agentNodeSolver({ agentOf, runAgentOptions: f.options({ history }) })(node, { siblings: [] });
  expect(f.counts()).toEqual({ requests: 1, notes: 0, writes: 0 });
  expect(f.requests[0]?.messages.at(-1)?.metadata).toMatchObject({ runtimeContinuation: "orchestration" });
});

it("A-N1: a custom inputOf prompt is also tree-authored", async () => {
  const f = fixture();
  const inputOf = (n: TaskNode): string => `Node: ${n.goal}`;
  await agentNodeSolver({ agentOf, inputOf, runAgentOptions: f.options({ history }) })(node, { siblings: [] });
  expect(f.counts()).toEqual({ requests: 1, notes: 0, writes: 0 });
});

it("A-N1: the caller's run metadata, history and signal stay on the node run", async () => {
  const f = fixture();
  const controller = new AbortController();
  const metadata: Record<string, JsonValue> = { tenantTag: "keep", nested: { a: 1 } };
  const output = await agentNodeSolver({ agentOf, runAgentOptions: f.options({ history, metadata, signal: controller.signal }) })(
    node, { siblings: [], signal: new AbortController().signal });
  expect(output.claim).toBe("Done.");
  expect(f.requests[0]?.metadata).toMatchObject({ tenantTag: "keep", nested: { a: 1 }, omegaInputContinuation: "orchestration" });
  expect(f.requests[0]?.messages.some((m) => m.content === history[1]!.content)).toBe(true);
  expect(metadata).toEqual({ tenantTag: "keep", nested: { a: 1 } });
});
