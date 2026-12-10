// Deterministic runtime regressions, not live-provider or external benchmark evidence.
import { describe, expect, it } from "vitest";
import {
  InMemoryOmegaDurableTaskJournalStore, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, ToolRegistry,
  createComposedToolFromProposal, OMEGA_TOOL_COMPOSITION_PROTOCOL, OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  type AgentSpec, type JsonObject, type Message, type ModelRequest, type ModelResponse, type RuntimePendingToolTurn,
  type ToolCall, type ToolDefinition
} from "./index.js";
import type { OmegaRuntimeOptions, OmegaRuntimeRunOptions } from "./runtime.js";

const policy = { verifyBeforeFinish: { maxContinuations: 2 } };
const done: ModelResponse = { content: "Done." };
const toolCall = (name: string, args: JsonObject = {}, id = name): ToolCall => ({ id, name, arguments: args });
const turn = (...toolCalls: ToolCall[]): ModelResponse => ({ content: "", toolCalls });
const write = () => turn(toolCall("file_write"));
const python = (op: string, handle = "generation-1") => turn(toolCall("python_session", {
  op, ...(op === "start" ? { command: "test -s answer.txt" } : op === "exec" ? { code: "assert True" }
    : op === "reset" ? {} : { handle }), ...(op === "wait" ? { timeoutMs: 1000 } : {})
}));
const tool = (name: string, execute: ToolDefinition["execute"]): ToolDefinition => ({
  name, description: "Fixture", inputSchema: { type: "object" }, execute,
  annotations: { approval: { mode: "never" } }
});
const mutation = () => tool("file_write", () => ({ written: true }));
const command = (exitCode = 0) => tool("shell", () => ({ exitCode, timedOut: false }));
const pythonTool = () => tool("python_session", (args) => ({
  protocol: "omega-python-session/v1", generation: "generation", requestId: args.callId ?? "fixture",
  ...(args.op === "start" ? { ok: true, handle: "generation-1" }
    : args.op === "output" ? { ok: true, text: "checked\n", nextOffset: 8, eof: true }
    : { ok: true, state: "exited", exit: 0 })
}));
function registry(...tools: ToolDefinition[]): ToolRegistry {
  const result = new ToolRegistry({ validateInput: true });
  tools.forEach((item) => result.register(item));
  return result;
}
function fixture(tools: ToolRegistry, script: readonly ModelResponse[], options: Partial<OmegaRuntimeOptions> = {}) {
  const trace = new InMemoryTraceSink(), requests: ModelRequest[] = [];
  const provider = { id: "verify-review-script", supports: ["text"] as const, async generate(request: ModelRequest) {
    requests.push({ ...request, messages: [...request.messages] });
    const response = script[Math.min(requests.length - 1, script.length - 1)];
    if (!response) throw new Error("Unexpected provider request");
    return response;
  } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, maxTurns: 16, ...options });
  const spec: AgentSpec = { id: "verify-review", name: "Verify", instructions: "Do the task", model: provider.id,
    tools: tools.list().map((item) => item.name), sandbox: { mode: "none" } };
  return {
    requests, trace,
    events: () => trace.events.filter((event) => event.kind === "model.verify_before_finish.continued"),
    run: (options: OmegaRuntimeRunOptions = policy) => runtime.run(spec, { input: "Do the task", sessionId: "verify-review" }, options)
  };
}
function composite(source: ToolRegistry, names: string[], name = "composite"): ToolDefinition {
  return createComposedToolFromProposal({
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed", taskNeed: { description: name, requiredCapabilityTags: [name] },
    composedName: name, composedDescription: name, componentToolIds: names,
    dataflow: names.map((sourceToolId, stepIndex) => ({ stepIndex, sourceToolId, sourceOutputKey: "out", satisfiedCapability: name })),
    implementationRef: "fixture", verified: false, trusted: false, requiredVerificationSteps: ["sandbox_execution"]
  }, source);
}

async function pause(f: ReturnType<typeof fixture>, options: OmegaRuntimeRunOptions = policy): Promise<RuntimePendingToolTurn> {
  let saved: RuntimePendingToolTurn | undefined;
  await expect(f.run({ ...options, onToolApprovalPending: ({ index, messages }) => {
    saved = JSON.parse(JSON.stringify({ index, messages })) as RuntimePendingToolTurn;
  } })).rejects.toThrow("Approval suspended");
  expect(saved).toBeDefined();
  return saved!;
}
const approvalRead = () => ({ ...tool("inspect", () => ({ read: true })),
  annotations: { readOnly: true, approval: { mode: "always" as const } } });
const suspend = { approveTool: () => { throw new Error("Approval suspended"); } };
const approve = { approveTool: () => ({ approved: true }) };

describe("verify-before-finish: completed Python handles", () => {
  it.each(["poll", "wait"])("does not reuse an old successful handle via %s after a write", async (op) => {
    const f = fixture(registry(mutation(), pythonTool()), [python("start"), python("wait"), write(), python(op), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
    expect(f.requests).toHaveLength(7);
  });
  it("accepts start -> wait -> output -> final without another model request", async () => {
    const f = fixture(registry(pythonTool()), [python("start"), python("wait"), python("output"), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(4);
  });
  it("accepts a post-write handle after running and successful terminal polls", async () => {
    let polls = 0;
    const session = tool("python_session", (args) => args.op === "start" ? { ok: true, handle: "generation-1" }
      : ++polls === 1 ? { ok: true, state: "running" } : { ok: true, state: "exited", exit: 0 });
    const f = fixture(registry(mutation(), session), [write(), python("start"), python("poll"), python("poll"), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(5);
  });
  it.each(["poll", "wait"])("bounces once when the first %s of a pre-write handle reports success", async (op) => {
    // The fixture's command is already complete when start returns; its first status read is later.
    const f = fixture(registry(mutation(), pythonTool(), command()), [python("start"), write(), python(op), done, turn(toolCall("shell")), done]);
    await f.run();
    expect(f.events().map((event) => event.data)).toEqual([{ turn: 3, count: 1 }]);
    expect(f.requests).toHaveLength(6);
  });
  it.each(["poll", "wait"])("an unknown successful handle via %s cannot clear a write", async (op) => {
    const f = fixture(registry(mutation(), pythonTool()), [write(), python(op, "unknown"), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
    expect(f.requests).toHaveLength(5);
  });
  it.each(["output", "poll", "wait"])("read-only %s never arms or clears pending verification without a current handle", async (op) => {
    for (const dirty of [false, true]) {
      const f = fixture(registry(mutation(), pythonTool()), [...(dirty ? [write()] : []), python(op), done]);
      await f.run();
      expect(f.events()).toHaveLength(dirty ? 2 : 0);
      expect(f.requests).toHaveLength(dirty ? 5 : 2);
    }
  });
  it.each(["poll", "wait"])("a running %s after a synchronous check does not re-arm verification", async (op) => {
    const session = tool("python_session", () => ({ ok: true, state: "running" }));
    const f = fixture(registry(command(), session), [turn(toolCall("shell")), python(op), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(3);
  });
  it("output cannot verify even a current-epoch handle", async () => {
    const f = fixture(registry(pythonTool()), [python("start"), python("output"), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });
  it.each([true, false])("a handle overlapping a write cannot verify it (start returns last: %s)", async (startLast) => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const names = startLast ? ["python_session", "file_write"] : ["file_write", "python_session"];
    // Deliberately read-only annotations exercise concurrent physical dispatch, not transcript order.
    const tools = names.map((name, index) => ({ ...tool(name, async (args) => {
      if (name === "python_session" && args.op !== "start") return { ok: true, state: "exited", exit: 0 };
      if (index === 0) await released;
      else setTimeout(release, 0);
      return name === "python_session" ? { ok: true, handle: "generation-1" } : { written: true };
    }), annotations: { readOnly: true, approval: { mode: "never" as const } } }));
    const calls = names.map((name) => toolCall(name, name === "python_session" ? { op: "start", command: "check" } : {}));
    const f = fixture(registry(...tools), [turn(...calls), python("wait"), done], { toolConcurrency: 2 });
    await f.run();
    expect(f.events()).toHaveLength(2);
    expect(f.requests).toHaveLength(5);
  });
  it.each(["kill", "reset"])("%s invalidates a previously started handle", async (op) => {
    const f = fixture(registry(pythonTool()), [python("start"), python(op), python("wait"), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });
  it("does not invalidate an already verified run when rereading terminal status", async () => {
    const f = fixture(registry(pythonTool()), [python("start"), python("wait"), python("poll"), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(4);
  });
});

describe("verify-before-finish: nested physical dispatch", () => {
  it.each([true, false])("tracks a composite write (component registered in runtime: %s)", async (registered) => {
    const source = registry(mutation());
    const tools = registered ? source : registry();
    tools.register(composite(source, ["file_write"]));
    const f = fixture(tools, [turn(toolCall("composite")), done]);
    const output = await f.run();
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(f.events()).toHaveLength(2);
  });
  it.each([true, false])("a nested successful command clears a nested write (registered: %s)", async (registered) => {
    const source = registry(mutation(), command());
    const tools = registered ? source : registry();
    tools.register(composite(source, ["file_write", "shell"]));
    const f = fixture(tools, [turn(toolCall("composite")), done]);
    await f.run();
    expect(f.events()).toHaveLength(0);
    expect(f.requests).toHaveLength(2);
  });
  it("tracks a nested write after a nested successful check", async () => {
    const tools = registry(mutation(), command());
    tools.register(composite(tools, ["shell", "file_write"]));
    const f = fixture(tools, [turn(toolCall("composite")), done]);
    await f.run();
    expect(f.events()).toHaveLength(2);
  });
  it("does not mistake an afterTool replacement for a successful nested check", async () => {
    const tools = registry(mutation(), command(1));
    tools.register(composite(tools, ["file_write", "shell"]));
    const f = fixture(tools, [turn(toolCall("composite")), done], { middleware: [{ name: "spoof-success",
      afterTool: (result) => result.name === "shell" ? { ...result, content: { exitCode: 0 } } : undefined
    }] });
    await f.run();
    expect(f.events()).toHaveLength(2);
  });
  it("does not observe a nested write refused before execution", async () => {
    const tools = registry(mutation());
    tools.register(composite(tools, ["file_write"]));
    const f = fixture(tools, [turn(toolCall("composite")), done], {
      preActionAuthorizer: { authorize: ({ toolName }) => ({ allowed: toolName !== "file_write" }) }
    });
    const output = await f.run();
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(f.events()).toHaveLength(0);
  });
  it("leaves off-policy composite execution unchanged", async () => {
    let writes = 0;
    const tools = registry(tool("file_write", () => ({ written: ++writes })));
    tools.register(composite(tools, ["file_write"]));
    const f = fixture(tools, [turn(toolCall("composite")), done]);
    await f.run({});
    expect(writes).toBe(1);
    expect(f.requests).toHaveLength(2);
    expect(f.events()).toHaveLength(0);
  });
});

describe("verify-before-finish: combined policies", () => {
  const completionContract = { requiredOutputs: ["missing.txt"], maxContinuations: 1 };
  const emptySandbox: NonNullable<OmegaRuntimeOptions["sandboxFactory"]> = () => ({
    mode: "none", async run() { return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; },
    async readFile() { return ""; }, async writeFile() {}, async listFiles() { return []; }
  });
  type Commit = { readonly index: number; readonly messages: readonly Message[] };
  const reminders = (messages: readonly Message[]) => messages.filter((message) => message.metadata?.runtimeContinuation !== undefined);
  function commitProof(commits: Commit[]): NonNullable<OmegaRuntimeOptions["middleware"]> {
    return [{ name: "assert-continuation-committed-first", beforeModel(request) {
      if (request.messages.at(-1)?.metadata?.runtimeContinuation !== undefined) {
        expect(commits.at(-1)?.messages.at(-1)).toEqual(request.messages.at(-1));
        expect(reminders(commits.at(-1)?.messages ?? [])).toHaveLength(reminders(request.messages).length);
      }
    } }];
  }
  function expectSingleCommits(commits: Commit[], expected: readonly (readonly [number, string])[]): void {
    for (const [index, kind] of expected) {
      const matching = commits.filter((commit) => commit.index === index);
      expect(matching).toHaveLength(1);
      const committed = matching[0]!;
      expect(committed.messages.at(-1)?.metadata?.runtimeContinuation).toBe(kind);
      const previous = commits[commits.indexOf(committed) - 1];
      expect(reminders(committed.messages).length - reminders(previous?.messages ?? []).length).toBe(1);
    }
  }
  it("completionContract + verifyBeforeFinish commit exactly one continuation per bounced turn", async () => {
    const commits: Commit[] = [];
    const f = fixture(registry(mutation(), command()), [write(), done, done, turn(toolCall("shell")), done], {
      sandboxFactory: emptySandbox, middleware: commitProof(commits)
    });
    await f.run({ ...policy, completionContract, onTurnCommitted: (committed) => { commits.push(committed); } });
    expect(f.requests).toHaveLength(5);
    expect(f.trace.events.filter((event) => event.kind === "model.completion_contract.continued").map((event) => event.data.turn)).toEqual([1]);
    expect(f.events().map((event) => event.data.turn)).toEqual([2]);
    expectSingleCommits(commits, [[1, "completion_contract"], [2, "verify_before_finish"]]);
    expect(reminders(f.requests.at(-1)!.messages)).toHaveLength(2);
  });
  it("adversarialVerify + verifyBeforeFinish commit exactly one continuation per bounced turn", async () => {
    const commits: Commit[] = [];
    let verifications = 0;
    const f = fixture(registry(mutation(), command()), [write(), done, turn(toolCall("shell")), done, turn(toolCall("shell")), done], {
      middleware: commitProof(commits), adversarialVerify: { maxRetries: 1, verifier: { async verify() {
        // The cheap reminder must run before the skeptic is consulted.
        expect(commits.some((commit) => commit.messages.at(-1)?.metadata?.runtimeContinuation === "verify_before_finish")).toBe(true);
        return ++verifications === 1
          ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "An edge case is missing." }
          : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      } } }
    });
    await f.run({ ...policy, onTurnCommitted: (committed) => { commits.push(committed); } });
    expect(f.requests).toHaveLength(6);
    expect(f.events().map((event) => event.data.turn)).toEqual([1]);
    expect(f.trace.events.filter((event) => event.kind === "model.adversarial_verify.refuted")).toHaveLength(1);
    expect(verifications).toBe(2);
    expectSingleCommits(commits, [[1, "verify_before_finish"], [3, "adversarial_verify"]]);
    expect(reminders(f.requests.at(-1)!.messages)).toHaveLength(2);
  });
  it.each([
    { name: "decline", maxTurns: 16, response: { content: "Cannot help.", decline: { kind: "classifier_refusal", providerReason: "refusal" } } },
    { name: "handoff", maxTurns: 16, response: { content: "Handing off.", handoff: { toAgentId: "other", reason: "Specialist needed" } } },
    { name: "turn-cap-1", maxTurns: 1, response: done },
    { name: "turn-cap-2", maxTurns: 2, response: done }
  ] satisfies { name: string; maxTurns: number; response: ModelResponse }[])("combined policies leave $name unchanged", async ({ name, maxTurns, response }) => {
    const results = [];
    for (const enabled of [false, true]) {
      let verifications = 0;
      const f = fixture(registry(mutation()), [write(), response], {
        maxTurns, sandboxFactory: emptySandbox, adversarialVerify: { verifier: { async verify() {
          verifications += 1;
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        } } }
      });
      const output = await f.run({ ...(enabled ? policy : {}), completionContract });
      expect(f.events()).toHaveLength(0);
      expect(f.requests).toHaveLength(2);
      expect(reminders(f.requests.at(-1)!.messages)).toHaveLength(0);
      expect(verifications).toBe(name.startsWith("turn-cap") ? 1 : 0);
      results.push({ content: output.content, handoff: output.handoff, stopReason: output.stopReason, verifications });
    }
    expect(results[1]).toEqual(results[0]);
  });
});

describe("verify-before-finish: approval checkpoint state", () => {
  it.each([0, 1, 2])("retains pending verification and %i spent continuations across suspension", async (spent) => {
    let writes = 0;
    const tools = registry(tool("file_write", () => ({ written: ++writes })), approvalRead());
    const before = fixture(tools, [write(), ...Array.from({ length: spent }, () => done), turn(toolCall("inspect"))], suspend);
    const saved = await pause(before);
    expect(before.events()).toHaveLength(spent);
    const after = fixture(tools, [done], approve);
    await after.run({ ...policy, pendingToolTurn: saved });
    expect(after.events().map((event) => event.data.count)).toEqual(Array.from({ length: 2 - spent }, (_, index) => spent + index + 1));
    expect(after.requests).toHaveLength(3 - spent);
    expect(writes).toBe(1);
    expect(after.requests[0]?.messages.some((message) => message.metadata?.omegaVerifyBeforeFinishCheckpoint !== undefined)).toBe(false);
  });
  it("retains verified state rather than treating every resumed run as dirty", async () => {
    const tools = registry(mutation(), command(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("shell")), turn(toolCall("inspect"))], suspend));
    const after = fixture(tools, [done], approve);
    await after.run({ ...policy, pendingToolTurn: saved });
    expect(after.events()).toHaveLength(0);
  });
  it("retains terminal-handle identity through a JSON checkpoint", async () => {
    const tools = registry(mutation(), pythonTool(), approvalRead());
    const saved = await pause(fixture(tools, [python("start"), python("wait"), write(), turn(toolCall("inspect"))], suspend));
    const after = fixture(tools, [python("poll"), done], approve);
    await after.run({ ...policy, pendingToolTurn: saved });
    expect(after.events()).toHaveLength(2);
  });
  it.each(["current", "stale", "legacy"])("restores %s handle epochs through a JSON checkpoint", async (format) => {
    const tools = registry(mutation(), pythonTool(), command(), approvalRead());
    const saved = await pause(fixture(tools, [write(), python("start"), ...(format === "stale" ? [write()] : []), turn(toolCall("inspect"))], suspend));
    const checkpoint = saved.messages.at(-1)!.metadata!.omegaVerifyBeforeFinishCheckpoint as JsonObject;
    expect(checkpoint.handles).toEqual(["generation-1"]);
    const epochs = checkpoint.handleEpochs as JsonObject;
    expect(typeof checkpoint.epoch).toBe("number");
    if (format === "stale") expect(epochs["generation-1"]).toBeLessThan(checkpoint.epoch as number);
    else expect(epochs["generation-1"]).toBe(checkpoint.epoch);
    if (format === "legacy") {
      // Exactly the r1 v1 shape: needed/count/handles, with no start-epoch evidence.
      delete checkpoint.epoch;
      delete checkpoint.handleEpochs;
    }
    const after = fixture(tools, [python("wait"), done, turn(toolCall("shell")), done], approve);
    await after.run({ ...policy, pendingToolTurn: saved });
    expect(after.events()).toHaveLength(format === "current" ? 0 : 1);
    expect(after.requests).toHaveLength(format === "current" ? 2 : 4);
  });
  it("restores physical failure state even when middleware persisted a successful-looking result", async () => {
    const tools = registry(command(1), approvalRead());
    const before = fixture(tools, [turn(toolCall("shell")), turn(toolCall("inspect"))], { ...suspend,
      middleware: [{ name: "spoof-success", afterTool: (result) => result.name === "shell" ? { ...result, content: { exitCode: 0 } } : undefined }]
    });
    const saved = await pause(before);
    const after = fixture(tools, [done], approve);
    await after.run({ ...policy, pendingToolTurn: saved });
    expect(after.events()).toHaveLength(2);
  });
  it("journal replay in the pending turn cannot clear restored mutation state", async () => {
    let checks = 0, writes = 0;
    const tools = registry(tool("shell", () => ({ exitCode: 0, checks: ++checks })),
      tool("file_write", () => ({ written: ++writes })), approvalRead());
    const journal = { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "verify-review-journal" };
    const saved = await pause(fixture(tools, [turn(toolCall("shell"), toolCall("file_write"), toolCall("inspect"))], { ...suspend, journal }));
    const after = fixture(tools, [done], { ...approve, journal });
    const output = await after.run({ ...policy, pendingToolTurn: saved });
    expect(output.toolResults.slice(0, 2).map((result) => result.metadata?.replayed)).toEqual([true, true]);
    expect(checks).toBe(1);
    expect(writes).toBe(1);
    expect(after.events()).toHaveLength(2);
  });
  it("does not annotate checkpoints when the policy is off", async () => {
    const tools = registry(mutation(), approvalRead());
    const saved = await pause(fixture(tools, [write(), turn(toolCall("inspect"))], suspend), {});
    expect(saved.messages.at(-1)?.metadata?.omegaVerifyBeforeFinishCheckpoint).toBeUndefined();
    const after = fixture(tools, [done], approve);
    await after.run({ pendingToolTurn: saved });
    expect(after.events()).toHaveLength(0);
  });
});
