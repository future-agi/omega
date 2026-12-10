import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaModelSelectionError, type ModelProvider } from "@omega/core";
import { functionModel, scriptedModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import { parseRunInput } from "./durable-run.js";
import { MAIN_AGENT_ID } from "./extensions.js";
import { sessionPaths } from "./session-store.js";
import type { CreateOmegaAgentOptions, OmegaAgentEvent, OmegaAgentHandle, OmegaAgentInput } from "./types.js";

const roots: string[] = [];
const handles: OmegaAgentHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function workspace() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-invocation-model-")));
  roots.push(root); return root;
}
async function open(provider: ModelProvider, providers: readonly ModelProvider[], extra: Partial<CreateOmegaAgentOptions> = {}) {
  // Structural options/input let the tests reach assertions against the pre-feature BASE.
  const options = { provider, providers, workspaceRoot: await workspace(), persistence: "ephemeral" as const, memory: false as const, ...extra };
  const handle = await createOmegaAgent(options); handles.push(handle); return handle;
}
const selected = (task: string, model: string, sessionId?: string) => ({ task, model, ...(sessionId === undefined ? {} : { sessionId }) });
async function collect(events: AsyncIterable<OmegaAgentEvent>) {
  const received: OmegaAgentEvent[] = [];
  for await (const event of events) received.push(event);
  return received;
}
const defaults = () => functionModel({ id: "first", respond: () => "default answer" });

describe("Omega Agents per-invocation model selection", () => {
  it("run selects the second scripted provider and the next run retains the handle default", async () => {
    const first = scriptedModel({ id: "first", turns: ["default answer"] });
    const second = scriptedModel({ id: "second", turns: ["selected answer"] });
    const handle = await open(first, [second]);
    expect(await handle.run(selected("Choose another model", second.id))).toMatchObject({ status: "completed", output: "selected answer" });
    expect(first.calls).toBe(0); expect(second.calls).toBe(1);
    expect(second.requests[0]?.agent.model).toBe(second.id);
    expect(handle.modelId).toBe(first.id);
    expect(await handle.run("Use the default again")).toMatchObject({ status: "completed", output: "default answer" });
    expect(first.calls).toBe(1); expect(second.calls).toBe(1);
  });

  it("stream selects the second provider for model events and the finish result", async () => {
    const first = defaults();
    const second = scriptedModel({ id: "second", stream: true, turns: ["streamed selected answer"] });
    const handle = await open(first, [second]);
    const events = await collect(handle.stream(selected("Stream with another model", second.id)));
    expect(events.at(-1)).toMatchObject({ type: "finish", result: { status: "completed", output: "streamed selected answer" } });
    expect(events.some((event) => event.type === "model" && event.event.kind === "model.stream.delta")).toBe(true);
    expect(second.requests[0]?.agent.model).toBe(second.id);
    expect(first.calls).toBe(0); expect(second.calls).toBe(1);
    expect((await handle.run("Default after stream")).output).toBe("default answer");
  });

  it("run rejects an unknown model with model_unknown before provider calls or session creation", async () => {
    const first = defaults();
    const second = scriptedModel({ id: "second", turns: ["unused"] });
    const handle = await open(first, [second], { persistence: "local" });
    await expect(handle.run(selected("Do not run", "missing", "unknown"))).rejects.toBeInstanceOf(OmegaModelSelectionError);
    await expect(handle.run(selected("Do not run", "missing", "unknown"))).rejects.toMatchObject({ code: "model_unknown", model: "missing" });
    expect(first.calls).toBe(0); expect(second.calls).toBe(0);
    expect(await readdir(handle.workspaceRoot)).toEqual([]);
    expect((await handle.run("Still usable")).output).toBe("default answer");
  });

  it("stream rejects an unknown model before emitting start or creating a session", async () => {
    const first = defaults();
    const handle = await open(first, [], { persistence: "local" });
    const events: OmegaAgentEvent[] = [];
    const consume = async () => { for await (const event of handle.stream(selected("Do not stream", "missing"))) events.push(event); };
    await expect(consume()).rejects.toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown", model: "missing" });
    expect(events).toEqual([]); expect(first.calls).toBe(0);
    expect(await readdir(handle.workspaceRoot)).toEqual([]);
  });

  it("run and stream reject malformed model values before effects", async () => {
    const first = defaults();
    const handle = await open(first, [], { persistence: "local" });
    for (const model of [null, 42, false, "", " \t\n", [], {}]) {
      const input = { task: "Do not run", model } as unknown as OmegaAgentInput;
      await expect(handle.run(input)).rejects.toThrow("model must be a non-empty string");
      await expect(collect(handle.stream(input))).rejects.toThrow("model must be a non-empty string");
    }
    expect(first.calls).toBe(0); expect(await readdir(handle.workspaceRoot)).toEqual([]);
  });

  it("parseRunInput retains a validated model for both task and durable resume inputs", () => {
    expect(parseRunInput(selected("task", "second"), false)).toMatchObject({ task: "task", model: "second" });
    const resume = { sessionId: "pending", resume: { approvalId: "approval", decisions: { write: true } }, model: "second" };
    expect(parseRunInput(resume, true)).toMatchObject({ ...resume, task: "" });
    expect(() => parseRunInput({ ...resume, model: false } as unknown as OmegaAgentInput, true)).toThrow("model must be a non-empty string");
  });

  it("changes an existing named session model for one invocation while preserving its history and identity", async () => {
    const first = defaults();
    const second = scriptedModel({ id: "second", turns: ["selected answer"] });
    const handle = await open(first, [second], { persistence: "local" });
    expect((await handle.run({ task: "Start conversation", sessionId: "pinned" })).status).toBe("completed");
    const state = sessionPaths(handle.workspaceRoot, "pinned").state;
    const before = JSON.parse(await readFile(state, "utf8"));
    await expect(handle.run(selected("Change model", second.id, "pinned"))).resolves.toMatchObject({ status: "completed", output: "selected answer", session: { restoredMessages: 2 } });
    expect(JSON.parse(await readFile(state, "utf8"))).toMatchObject({ config: before.config, fingerprint: before.fingerprint });
    expect(first.calls).toBe(1); expect(second.calls).toBe(1);
    expect((await handle.run({ task: "Continue with default", sessionId: "pinned" })).output).toBe("default answer");
  });

  it("a fresh session uses an invocation override without pinning subsequent invocations to it", async () => {
    const first = defaults();
    const second = scriptedModel({ id: "second", turns: ["selected one", "selected two"] });
    const handle = await open(first, [second], { persistence: "local" });
    expect((await handle.run(selected("Start selected", second.id, "alternate"))).output).toBe("selected one");
    const state = JSON.parse(await readFile(sessionPaths(handle.workspaceRoot, "alternate").state, "utf8"));
    expect(state.config.modelId).toBe(first.id);
    expect((await handle.run(selected("Continue selected", second.id, "alternate"))).output).toBe("selected two");
    expect((await handle.run("Start default")).output).toBe("default answer");
    expect(handle.modelId).toBe(first.id); expect(first.calls).toBe(1); expect(second.calls).toBe(2);
    expect((await handle.run({ task: "Default again", sessionId: "alternate" })).output).toBe("default answer");
  });

  it("charges the selected provider through the invocation spend ledger", async () => {
    const first = defaults();
    const second = scriptedModel({ id: "second", billing: "paid", honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 10 },
      turns: [{ content: "metered selected answer", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }] });
    const handle = await open(first, [second], { maxTokens: 100, maxUsd: 1,
      priceTable: { second: { inputPerMillionUsd: 1, outputPerMillionUsd: 2 } } });
    const result = await handle.run(selected("Account for selected usage", second.id));
    expect(result).toMatchObject({ status: "completed", output: "metered selected answer", spend: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
    expect(result.spend?.usd).toBeCloseTo(0.00002, 12);
    expect(second.requests[0]?.maxOutputTokens).toBe(90); expect(first.calls).toBe(0);
  });

  it("uses the selected provider for compaction summaries and subsequent main calls", async () => {
    const first = defaults();
    let turn = 0;
    const second = functionModel({ id: "second", respond: (request) => {
      if (request.metadata?.purpose === "omega-agents-compaction") return "SUMMARY: facts 0..3 were read";
      const index = turn++;
      return index < 8 ? { toolCalls: [{ id: `read-${index}`, name: "file_read", arguments: { path: `fact-${index}.txt` } }] } : "selected summary answer";
    } });
    const handle = await open(first, [second], { maxModelCalls: 12, context: { compaction: { atMessages: 12, keepRecentMessages: 4 } } });
    for (let index = 0; index < 8; index++) await writeFile(path.join(handle.workspaceRoot, `fact-${index}.txt`), `fact-${index}=${"x".repeat(20)}${index}\n`);
    const result = await handle.run(selected("Read the facts and report", second.id));
    expect(result).toMatchObject({ status: "completed", output: "selected summary answer" });
    expect(result.context?.summarizerCalls).toBeGreaterThan(0);
    expect(second.requests.some((request) => request.metadata?.purpose === "omega-agents-compaction")).toBe(true);
    expect(second.requests.every((request) => request.agent.model === second.id)).toBe(true);
    expect(first.calls).toBe(0);
  });

  it("uses the selected provider for delegation and parent integration", async () => {
    const first = defaults();
    const second = functionModel({ id: "second", respond: (request, { call }) => {
      if (request.agent.id !== MAIN_AGENT_ID) return "selected child answer";
      return call === 1 ? { toolCalls: [{ id: "delegate", name: "omega_delegate", arguments: { agent: "reader", task: "Read the evidence" } }] } : "selected parent answer";
    } });
    const handle = await open(first, [second], { delegation: { subagents: [{ name: "reader", description: "Read", instructions: "Read only", tools: [] }] } });
    const result = await handle.run(selected("Delegate then integrate", second.id));
    expect(result).toMatchObject({ status: "completed", output: "selected parent answer", delegations: [{ status: "completed" }] });
    expect(second.requests).toHaveLength(3);
    expect(second.requests.some((request) => request.agent.id !== MAIN_AGENT_ID)).toBe(true);
    expect(second.requests.every((request) => request.agent.model === second.id)).toBe(true);
    expect(first.calls).toBe(0);
  });

  it("uses the selected provider throughout native handoff control transfer", async () => {
    const first = defaults();
    const second = functionModel({ id: "second", respond: (request) => request.agent.id === MAIN_AGENT_ID
      ? { content: "Transfer", handoff: { toAgentId: "reader", reason: "Read the evidence" } } : "selected handoff answer" });
    const handle = await open(first, [second], { handoffs: { specialists: [{ name: "reader", description: "Read", instructions: "Read only", tools: [] }] } });
    const result = await handle.run(selected("Transfer to the reader", second.id));
    expect(result).toMatchObject({ status: "completed", output: "selected handoff answer", activeAgent: "reader" });
    expect(second.requests.map((request) => request.agent.id)).toEqual([MAIN_AGENT_ID, "reader"]);
    expect(second.requests.every((request) => request.agent.model === second.id)).toBe(true);
    expect(first.calls).toBe(0);
  });
});
