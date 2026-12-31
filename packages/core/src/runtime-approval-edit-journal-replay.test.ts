import { EDITED_CALL_NOTE } from "./approval-arguments.js";
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./index.js";
import type { AgentSpec, JsonObject, ModelRequest, ToolApprovalDecision } from "./types.js";

// A call an approver edited is journaled beside the result of the call that ran with the edit. A run
// started again with the same journal answers the call from the journal and tells the model it was edited.

const agent: AgentSpec = {
  id: "release-bot",
  name: "Release bot",
  model: "scripted",
  instructions: "Deploy what you are asked to.",
  tools: ["deploy"],
  sandbox: { mode: "none" }
};

const edit = (): ToolApprovalDecision => ({
  approved: true,
  reason: "Ship the hotfix.",
  reviewerId: "r1",
  arguments: { version: "2.4.1", environment: "staging" }
});
const plain = (): ToolApprovalDecision => ({ approved: true });

function build(store: InMemoryOmegaDurableTaskJournalStore, approveTool: () => ToolApprovalDecision, ran: JsonObject[]) {
  const requests: ModelRequest[] = [];
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        requests.push(request);
        return requests.length === 1
          ? { content: "", toolCalls: [{ id: `call-${ran.length}`, name: "deploy", arguments: { version: "2.4.0", environment: "prod" } }] }
          : { content: "Done." };
      }
    }),
    tools: new ToolRegistry().register({
      name: "deploy",
      description: "Deploy a version to an environment.",
      inputSchema: {
        type: "object",
        properties: { version: { type: "string" }, environment: { type: "string", enum: ["staging", "prod"] } },
        required: ["version", "environment"],
        additionalProperties: false
      },
      annotations: { approval: { mode: "always" } },
      execute(input) {
        const { callId: _callId, ...args } = input as JsonObject;
        ran.push(args);
        return { deployed: true };
      }
    }),
    trace,
    maxTurns: 4,
    approveTool,
    journal: { store, runId: "deploy-2.4.0" }
  });
  const toolMessage = () => {
    const content = requests[1]?.messages.find((message) => message.role === "tool")?.content;
    return JSON.parse(String(content)) as JsonObject;
  };
  const answered: JsonObject[] = [];
  const onToolResult = (_result: unknown, { call }: { readonly call: { readonly arguments: JsonObject } }) => { answered.push(call.arguments); };
  return { trace, toolMessage, answered, run: () => runtime.run(agent, { input: "Deploy 2.4.0 to prod." }, { onToolResult }) };
}

async function twice(approveTool: () => ToolApprovalDecision, store = new InMemoryOmegaDurableTaskJournalStore()) {
  const ran: JsonObject[] = [];
  const first = build(store, approveTool, ran);
  await first.run();
  const second = build(store, approveTool, ran);
  const run = await second.run();
  return { ran, store, first, second, run };
}

describe("a replayed edited call", () => {
  it("a run started again with the same journal tells the model the replayed call was edited", async () => {
    const { ran, second } = await twice(edit);
    expect(ran).toHaveLength(1);
    expect(second.toolMessage()).toEqual({
      approval: "edited",
      note: EDITED_CALL_NOTE,
      reason: "Ship the hotfix.",
      arguments: { version: "2.4.1", environment: "staging" },
      result: { deployed: true }
    });
  });

  it("gives onToolResult the call that ran, in the first run and in the replayed one", async () => {
    const { first, second } = await twice(edit);
    expect(first.answered).toEqual([{ version: "2.4.1", environment: "staging" }]);
    expect(second.answered).toEqual([{ version: "2.4.1", environment: "staging" }]);
  });

  it("the replayed result carries the edit by key", async () => {
    const { run } = await twice(edit);
    expect(run.toolResults[0]?.metadata).toMatchObject({
      replayed: true,
      approval: { required: true, approved: true, argumentsEdited: true, changedArgumentKeys: ["environment", "version"], reviewerId: "r1" }
    });
  });

  it("tool.replayed records argumentsEdited and changedArgumentKeys, and no argument values", async () => {
    const { second } = await twice(edit);
    const event = second.trace.events.find((e) => e.kind === "tool.replayed");
    expect(event?.data.argumentsEdited).toBe(true);
    expect(event?.data.changedArgumentKeys).toEqual(["environment", "version"]);
    expect(JSON.stringify(event?.data)).not.toContain("2.4.1");
    expect(JSON.stringify(event?.data)).not.toContain("staging");
  });

  it("the journal keeps the step keyed by the model's call, with the approver's edit beside the result", async () => {
    const { store } = await twice(edit);
    const [step] = await store.list();
    expect((step!.input as JsonObject).arguments).toEqual({ version: "2.4.0", environment: "prod" });
    expect(step!.metadata).toMatchObject({
      approvalEdit: {
        arguments: { version: "2.4.1", environment: "staging" },
        reason: "Ship the hotfix.",
        changedArgumentKeys: ["environment", "version"]
      }
    });
  });

  it("an unedited approved call replays the bare result", async () => {
    const { run, second } = await twice(plain);
    expect(second.answered).toEqual([{ version: "2.4.0", environment: "prod" }]);
    expect(second.toolMessage()).toEqual({ deployed: true });
    expect(run.toolResults[0]?.metadata?.replayed).toBe(true);
    expect(run.toolResults[0]?.metadata?.approval).toBeUndefined();
  });

  it("a journal entry saved without an approvalEdit replays the bare result", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    await twice(edit, store);
    const [step] = await store.list();
    const { approvalEdit: _drop, ...rest } = (step!.metadata ?? {}) as JsonObject;
    const old = new InMemoryOmegaDurableTaskJournalStore();
    const { fingerprint: _f1, ...oldBase } = step!;
    await old.save({ ...oldBase, metadata: rest } as never);
    const { second } = await twice(edit, old);
    expect(second.toolMessage()).toEqual({ deployed: true });
  });

  it("a malformed approvalEdit replays bare and does not throw", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    await twice(edit, store);
    const [step] = await store.list();
    const bad = new InMemoryOmegaDurableTaskJournalStore();
    const { fingerprint: _f2, ...badBase } = step!;
    await bad.save({ ...badBase, metadata: { ...(step!.metadata ?? {}), approvalEdit: { arguments: "nope" } } } as never);
    const { second } = await twice(edit, bad);
    expect(second.toolMessage()).toEqual({ deployed: true });
  });
});
