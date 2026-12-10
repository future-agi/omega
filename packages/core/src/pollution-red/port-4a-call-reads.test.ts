/**
 * PPOLL-B2-R4A-b: the reads of a tool call that port round 4a moved or added, which the B2 line's own
 * reads do not reach, never take a field from Object.prototype: eleven reads in four files. With a field set on
 * Object.prototype, and no own property of that name on the call's input, the approval decision, the step tool's
 * annotations or the refusal's group, at 575040b06 (PPOLL-B2-R4A, port 4a's gates):
 *
 * - F1: fetch_url (fetch-url-tool.ts, L02-F01) took an inherited `url` when its call named none, and fetched it; and
 *   an inherited `timeoutSec` set curl's `--max-time`;
 * - A1n: a composite's step in a run (nested-tool-call.ts, the runtime's runner) ran with `Object.prototype.arguments`
 *   instead of the arguments the composite passed it;
 * - A1m: a composite's step called through the MCP tool server (mcp-server.ts, its runner) did the same;
 * - R1: the runtime tool journal's refusal (durable-task-epoch-tenancy.ts, `operation: "tool_replay"`) named an
 *   inherited owner, workspace and session as the run's own;
 * - NR: a composite's step refused with no reason, in a run and through the MCP tool server (both runners), was
 *   reported refused for `Object.prototype.reason`, in the text the model or the client reads;
 * - NQ: the MCP tool server asked its approver about a composite's step with an inherited `risk`, or with inherited
 *   `annotations` for a step with none.
 *
 * Each case runs its scenario on a clean Object.prototype first (the control, labelled), then under the pollution, and
 * expects the clean outcome again. At 575040b06 every polluted half fails and every control passes; the class and base
 * object cases pass there, and NR and NQ also fail at the lane's first commit 1a968c35c. The process does
 * not call hardenIntrinsics() (a library embedder, P-POLL B2 spec R57-2). No model call: models are scripted. Network:
 * only the server this file starts on 127.0.0.1; the sandbox runs curl only when its connection target is 127.0.0.1
 * and records any other target instead.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readsAt, traceInheritedReads, withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { makeCompositeTool } from "../agent-toolkit-compose.js";
import { createBaselineBashTools } from "../baseline-bash-tools.js";
import { OmegaDurableTaskEpochTenancyError } from "../durable-task-epoch-tenancy.js";
import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "../durable-task-journal-store.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { LocalSandbox } from "../sandbox.js";
import { defineTool, ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelResponse, RunInput, Sandbox, SandboxRunCommand, ToolApprovalDecision, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, clean prototype";

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

let base: string;
let root: string;
let server: Server;
let port: number;
const hits: string[] = [];

beforeAll(async () => {
  base = mkdtempSync(join(tmpdir(), "p-poll-port-4a-calls-"));
  root = join(base, "workspace");
  mkdirSync(root);
  server = createServer((req, res) => {
    // A constant body: under the trace's inherited url accessor, Node's IncomingMessage assigns its url through it.
    hits.push(req.method ?? "");
    res.end("LOOPBACK-PAGE");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
  rmSync(base, { recursive: true, force: true });
});

it("this process has not frozen its intrinsics, as a library embedder that never calls hardenIntrinsics()", () => {
  expect(Object.isFrozen(Object.prototype)).toBe(false);
});

// ---------------------------------------------------------------------------------------------------------------------
// F1: fetch_url's input (fetch-url-tool.ts requireUrl and optNumber)
// ---------------------------------------------------------------------------------------------------------------------

/** A LocalSandbox that runs curl only against 127.0.0.1 and records every run's URL and --max-time, and any other target. */
function recordingSandbox(runs: string[], stopped: string[]): Sandbox {
  const real = new LocalSandbox({ mode: "local", root });
  return Object.create(real, {
    run: {
      value: async (request: SandboxRunCommand) => {
        const args = request.args ?? [];
        runs.push(`${args[3] ?? ""} --max-time ${args[4] ?? ""}`);
        const pinned = args.find((arg) => /^::.+:$/u.test(arg))?.slice(2, -1);
        if (pinned === "127.0.0.1") return real.run(request);
        stopped.push(pinned ?? args[3] ?? "");
        return { exitCode: 7, stdout: "", stderr: "curl: (7) tripwire: this test runs curl against 127.0.0.1 only", timedOut: false };
      }
    }
  }) as Sandbox;
}

/** One fetch_url call with `input`, from a toolkit that may reach 127.0.0.1: what it returned or threw, and what curl was asked. */
async function fetchWith(input: JsonObject): Promise<JsonObject> {
  const runs: string[] = [];
  const stopped: string[] = [];
  const fetchUrl = createBaselineBashTools({ loginShell: false, fetchUrlAllow: { hosts: ["127.0.0.1"] } }).find((tool) => tool.name === "fetch_url")!;
  const outcome = await Promise.resolve(fetchUrl.execute(input, { sandbox: recordingSandbox(runs, stopped) } as unknown as ToolExecutionContext)).then(
    (value) => { const { ok, status, body } = value as JsonObject; return { ok: ok ?? null, status: status ?? null, body: body ?? null } as JsonObject; },
    (error: Error) => ({ threw: `${error.name}: ${error.message}` })
  );
  return { outcome, runs, stopped };
}

describe("PPOLL-B2-R4A-b F1: fetch_url reads its input fields as the call holds them, never from Object.prototype", () => {
  for (const mode of MODES) {
    it(`a call that names no url fetches no inherited one (${mode.name})`, async () => {
      const inherited = `http://127.0.0.1:${port}/admin`;
      const before = hits.length;
      const clean = await fetchWith({});
      expect(clean, CONTROL).toEqual({ outcome: { threw: "Error: 'url' must be a non-empty string" }, runs: [], stopped: [] });
      expect(await withPollution(mode.options({ url: inherited }), () => fetchWith({}))).toEqual(clean);
      expect(hits.length).toBe(before);
    });

    it(`a call that names no timeoutSec gets fetch_url's default --max-time of 30 s, not an inherited one (${mode.name})`, async () => {
      const url = `http://127.0.0.1:${port}/page`;
      const clean = await fetchWith({ url });
      expect(clean, CONTROL).toEqual({ outcome: { ok: true, status: "ok", body: "LOOPBACK-PAGE" }, runs: [`${url} --max-time 30`], stopped: [] });
      expect(await withPollution(mode.options({ timeoutSec: 900 }), () => fetchWith({ url }))).toEqual(clean);
    });
  }

  it("trace: fetch_url makes no inherited read of url or timeoutSec", async () => {
    const run = async () => [await fetchWith({}), await fetchWith({ url: `http://127.0.0.1:${port}/traced` })];
    const clean = await run();
    expect(clean[1]!.outcome, CONTROL).toEqual({ ok: true, status: "ok", body: "LOOPBACK-PAGE" });
    const traced = await traceInheritedReads(["url", "timeoutSec"], run, { values: { url: `http://127.0.0.1:${port}/admin`, timeoutSec: 900 } });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual(clean);
    expect(readsAt(traced.reads, "fetch-url-tool.ts").map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A1n and A1m: a composite's step arguments (nested-tool-call.ts and mcp-server.ts, the two nested runners)
// ---------------------------------------------------------------------------------------------------------------------

const INHERITED_ARGUMENTS = { arguments: { text: "inherited" } };

/** `echo_text`: records the arguments it ran with; no approval needed. */
function echoTool(seen: JsonValue[]): ToolDefinition {
  return defineTool({
    name: "echo_text", description: "Echo the text.", inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never", reason: "Echoing changes nothing." } },
    execute(input): JsonValue { const { callId: _callId, ...rest } = input as JsonObject; seen.push(rest); return { ok: true }; }
  });
}

/**
 * A run in which the model calls the composite `echo_all` (one step, `echo_text`, given the composite's input) with
 * `{ text: "model" }`, and its approver edits that call to `{ text: "mine" }`. The edit is the decision's own field, so
 * the composite runs with `{ text: "mine" }` on this base too, where the runtime's read of a direct call's approved
 * arguments still goes through the chain (PPOLL-RUNTIME fixes that read on the B2 line). The step itself needs no
 * approval: the runtime's runner gets "Approval not required.", a decision with no `arguments`, so what the step runs
 * with is nested-tool-call.ts's read alone.
 */
async function compositeInRun(): Promise<JsonValue[]> {
  const seen: JsonValue[] = [];
  const echo = echoTool(seen);
  const composite = makeCompositeTool(new ToolRegistry().register(echo), "echo_all", "Echo all.", [{ tool: "echo_text", argsFrom: "input" }]);
  let turn = 0;
  const model: ModelProvider = {
    id: "scripted", supports: ["text"],
    async generate(): Promise<ModelResponse> { turn += 1; return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: "echo_all", arguments: { text: "model" } }] } : { content: "done" }; }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(echo).register(composite),
    approvalRequired: (tool) => (tool?.name === "echo_all" ? "The composite is reviewed." : undefined),
    approveTool: (request) => (request.toolName === "echo_all" ? { approved: true, arguments: { text: "mine" } } : { approved: false, reason: "only the composite is asked" })
  });
  const spec: AgentSpec = { id: "echoer", name: "Echoer", instructions: "Echo.", model: "scripted", tools: ["echo_text", "echo_all"] };
  await runtime.run(spec, { input: "go" } as RunInput);
  return seen;
}

/** The MCP tool server, called with `echo_all` and `{ text: "mine" }`: what its step ran with, and any error. */
async function compositeThroughMcp(): Promise<JsonObject> {
  const seen: JsonValue[] = [];
  const echo = echoTool(seen);
  const composite = makeCompositeTool(new ToolRegistry().register(echo), "echo_all", "Echo all.", [{ tool: "echo_text", argsFrom: "input" }]);
  const server = createMcpToolServer({ tools: [echo, composite] });
  const reply = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo_all", arguments: { text: "mine" } } })) as JsonObject | undefined;
  return { seen, error: (reply !== undefined && Object.hasOwn(reply, "error") ? reply.error : null) ?? null };
}

describe("PPOLL-B2-R4A-b A1n and A1m: a composite's step runs with the arguments it was given, never Object.prototype.arguments", () => {
  for (const mode of MODES) {
    it(`A1n: in a run, the runtime's runner runs the step with the composite's arguments (${mode.name})`, async () => {
      const clean = await compositeInRun();
      expect(clean, CONTROL).toEqual([{ text: "mine" }]);
      expect(await withPollution(mode.options(INHERITED_ARGUMENTS), compositeInRun)).toEqual(clean);
    });

    it(`A1m: through the MCP tool server, its runner runs the step with the composite's arguments (${mode.name})`, async () => {
      const clean = await compositeThroughMcp();
      expect(clean, CONTROL).toEqual({ seen: [{ text: "mine" }], error: null });
      expect(await withPollution(mode.options(INHERITED_ARGUMENTS), compositeThroughMcp)).toEqual(clean);
    });
  }

  it("trace: neither nested runner reads an approval's arguments through Object.prototype", async () => {
    const run = async () => ({ inRun: await compositeInRun(), mcp: await compositeThroughMcp() });
    const clean = await run();
    expect(clean, CONTROL).toEqual({ inRun: [{ text: "mine" }], mcp: { seen: [{ text: "mine" }], error: null } });
    const traced = await traceInheritedReads(["arguments"], run, { values: INHERITED_ARGUMENTS });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual(clean);
    expect([
      ...readsAt(traced.reads, "nested-tool-call.ts", "runNestedRuntimeToolCall"),
      ...readsAt(traced.reads, "mcp-server.ts", "runNestedCall")
    ].map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// R1: the tool-replay refusal text (durable-task-epoch-tenancy.ts toolReplayRefusalMessage)
// ---------------------------------------------------------------------------------------------------------------------

const INHERITED_IDS = { ownerId: "victim", workspaceId: "w-victim", sessionId: "s-victim" };
const refusalText = (key: string, ids: string) =>
  `Refusing to replay a tool call of durable task app-journal epoch runtime: the entry under key ${key} records another organization, user, workspace or session than this run's (${ids}), so nothing was replayed or run. ` +
  "The runtime journal keys each tool call by its run's orgId, userId, workspaceId and sessionId. Check what wrote that entry, and give each task its own journal runId.";

/**
 * A run naming only `orgId: "org-2"` whose journal entry, under the key the run computes, records another organization:
 * the first run journals the entry, and the second reads it through a store that answers it with `metadata.tenancy`
 * naming `org-other`. Returns the second run's refusal text and the entry's key.
 */
async function refusedRun(): Promise<{ readonly message: string; readonly key: string }> {
  const lookup = defineTool({ name: "lookup", description: "Look up.", inputSchema: { type: "object", additionalProperties: true }, annotations: { readOnly: true }, execute: (): JsonValue => ({ ok: true }) });
  let turn = 0;
  const model: ModelProvider = {
    id: "scripted", supports: ["text"],
    async generate(): Promise<ModelResponse> { turn += 1; return turn % 2 === 1 ? { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] } : { content: "done" }; }
  };
  const store = new InMemoryOmegaDurableTaskJournalStore();
  const forged: OmegaDurableTaskJournalStore = {
    save: (record) => store.save(record),
    list: (filter) => store.list(filter),
    get: async (key) => { const entry = await store.get(key); return entry === undefined ? undefined : { ...entry, metadata: { ...entry.metadata, tenancy: { orgId: "org-other" } } }; }
  };
  const spec: AgentSpec = { id: "looker", name: "Looker", instructions: "Look it up.", model: "scripted", tools: ["lookup"] };
  const runtimeWith = (journalStore: OmegaDurableTaskJournalStore) => new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(lookup), journal: { store: journalStore, runId: "app-journal" } });
  await runtimeWith(store).run(spec, { input: "go", orgId: "org-2" } as RunInput);
  const [entry] = await store.list({ taskId: "app-journal" });
  const message = await runtimeWith(forged).run(spec, { input: "go", orgId: "org-2" } as RunInput).then(
    () => "the second run was not refused",
    (error: unknown) => (error instanceof OmegaDurableTaskEpochTenancyError ? error.message : `other: ${String(error)}`)
  );
  return { message, key: entry?.idempotencyKey ?? "(no entry)" };
}

describe("PPOLL-B2-R4A-b R1: the tool-replay refusal names only the run's own ids, never inherited ones", () => {
  for (const mode of MODES) {
    it(`a refusal built for a run that names only an organization (${mode.name})`, async () => {
      const message = () => new OmegaDurableTaskEpochTenancyError("tool_replay", "app-journal", "runtime", "mixed", [{ orgId: "org-2", idempotencyKeys: ["dtsk-k"] }], []).message;
      expect(message(), CONTROL).toBe(refusalText("dtsk-k", "organization org-2"));
      expect(await withPollution(mode.options(INHERITED_IDS), async () => message())).toBe(refusalText("dtsk-k", "organization org-2"));
    });

    it(`the runtime's refusal of a run that names only an organization (${mode.name})`, async () => {
      const clean = await refusedRun();
      expect(clean.key, CONTROL).toMatch(/^dtsk-[0-9a-f]{24}$/u);
      expect(clean.message, CONTROL).toBe(refusalText(clean.key, "organization org-2"));
      const polluted = await withPollution(mode.options(INHERITED_IDS), refusedRun);
      expect(polluted).toEqual(clean);
    });
  }

  it("the refusal still names ids the group holds itself, or through its class or base object", () => {
    class Group {
      readonly orgId = "org-2";
      readonly idempotencyKeys = ["dtsk-k"];
      get ownerId(): string { return "ada"; }
    }
    const fromBase = Object.assign(Object.create({ workspaceId: "w-1", sessionId: "s-1" }) as object, { orgId: "org-2", idempotencyKeys: ["dtsk-k"] });
    const own = { orgId: "org-2", ownerId: "ada", workspaceId: "w-1", sessionId: "s-1", idempotencyKeys: ["dtsk-k"] };
    const message = (group: object) => new OmegaDurableTaskEpochTenancyError("tool_replay", "app-journal", "runtime", "mixed", [group as never], []).message;
    expect(message(new Group())).toBe(refusalText("dtsk-k", "organization org-2, owner ada"));
    expect(message(fromBase)).toBe(refusalText("dtsk-k", "organization org-2, workspace w-1, session s-1"));
    expect(message(own)).toBe(refusalText("dtsk-k", "organization org-2, owner ada, workspace w-1, session s-1"));
  });

  it("trace: the refusal text makes no inherited read of the run's ids", async () => {
    const run = async () => (await refusedRun()).message;
    const clean = await run();
    const traced = await traceInheritedReads(Object.keys(INHERITED_IDS), run, { values: INHERITED_IDS });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toBe(clean);
    expect(readsAt(traced.reads, "durable-task-epoch-tenancy.ts", "toolReplayRefusalMessage").map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// NR and NQ: a composite step's approval (nested-tool-call.ts and mcp-server.ts, the two nested runners' refusal text,
// and the MCP tool server's approval request for a step)
// ---------------------------------------------------------------------------------------------------------------------

const STEP_REFUSED = "gated_all stopped at step 1, 'gated': its approval was refused (no reason given). No step ran.";
const INHERITED_REASON = { reason: "INHERITED-REASON" };

/** `gated`: a destructive step that asks on every call and names no reason of its own; it records each run. */
function gatedTool(ran: string[], annotations: ToolDefinition["annotations"] = { destructive: true, approval: { mode: "always" } }): ToolDefinition {
  return defineTool({
    name: "gated", description: "Gated.", inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    annotations,
    execute(): JsonValue { ran.push("gated"); return { ok: true }; }
  });
}

/** `plain`: a step with no annotations at all; it records each run. */
function plainTool(ran: string[]): ToolDefinition {
  return defineTool({
    name: "plain", description: "Plain.", inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    execute(): JsonValue { ran.push("plain"); return { ok: true }; }
  });
}

/**
 * A refusal with no reason and no prototype. On this base the runtime's and the server's settling of a decision
 * (approval-arguments.ts settleApprovalDecision) still read its fields through the chain; the B2 line reads them with
 * declaredField, and a decision with no prototype has no chain to read. So what the refusal text says is the nested
 * runner's own read alone.
 */
const bareRefusal = (): ToolApprovalDecision => Object.assign(Object.create(null) as object, { approved: false }) as ToolApprovalDecision;

/** What an approver was asked about a step: the request's own fields only, "(none)" for one it does not hold. */
function askedAbout(request: ToolApprovalRequest): JsonObject {
  const own = (key: string): JsonValue => (Object.hasOwn(request, key) ? ((request as unknown as JsonObject)[key] ?? null) : "(none)");
  return { toolName: request.toolName, reason: own("reason"), risk: own("risk"), annotations: own("annotations") };
}

/** The text and isError of an MCP tools/call reply, read from its JSON copy (own fields only). */
function mcpReply(reply: unknown): JsonObject {
  const json = JSON.parse(JSON.stringify(reply ?? null)) as { result?: { content?: { text?: string }[]; isError?: boolean } } | null;
  const result = json !== null && Object.hasOwn(json, "result") ? json.result! : undefined;
  return { text: result?.content?.map((part) => part.text ?? "").join("\n") ?? null, isError: result !== undefined && Object.hasOwn(result, "isError") ? result.isError! : null };
}

/**
 * A run in which the model calls the composite `gated_all` (one step, `gated`, given the composite's input). The
 * approver approves the composite and answers the step with `stepDecision`. Returns what the model read back and
 * which steps ran.
 */
async function gatedInRun(stepDecision: () => ToolApprovalDecision): Promise<JsonObject> {
  const ran: string[] = [];
  const gated = gatedTool(ran);
  const composite = makeCompositeTool(new ToolRegistry().register(gated), "gated_all", "Gate all.", [{ tool: "gated", argsFrom: "input" }]);
  const toolResults: string[] = [];
  let turn = 0;
  const model: ModelProvider = {
    id: "scripted", supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      turn += 1;
      if (turn > 1) for (const message of request.messages) if (message.role === "tool") toolResults.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name: "gated_all", arguments: { text: "x" } }] } : { content: "done" };
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry().register(gated).register(composite),
    approveTool: (request) => (request.toolName === "gated_all" ? { approved: true } : stepDecision())
  });
  const spec: AgentSpec = { id: "gater", name: "Gater", instructions: "Gate.", model: "scripted", tools: ["gated", "gated_all"] };
  await runtime.run(spec, { input: "go" } as RunInput);
  return { toolResults, ran };
}

/** The MCP tool server, called with the composite of `step` and `{ text: "x" }`: its reply, which steps ran, and what the approver was asked about the step. */
async function compositeOfStepThroughMcp(step: (ran: string[]) => ToolDefinition, stepDecision: () => ToolApprovalDecision, unannotatedTools?: "ask"): Promise<JsonObject> {
  const ran: string[] = [];
  const asked: JsonObject[] = [];
  const tool = step(ran);
  const composite = makeCompositeTool(new ToolRegistry().register(tool), `${tool.name}_all`, "All of it.", [{ tool: tool.name, argsFrom: "input" }]);
  const server = createMcpToolServer({
    tools: [tool, composite],
    ...(unannotatedTools !== undefined ? { unannotatedTools } : {}),
    approveTool: (request) => {
      if (request.toolName === composite.name) return { approved: true };
      asked.push(askedAbout(request));
      return stepDecision();
    }
  });
  const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: composite.name, arguments: { text: "x" } } });
  return { ...mcpReply(reply), ran, asked };
}

const gatedThroughMcp = (stepDecision: () => ToolApprovalDecision) => compositeOfStepThroughMcp((ran) => gatedTool(ran), stepDecision);

/**
 * The server's reply and which steps ran, without what the approver was asked. The request's `reason` comes from the
 * server's approval rule (approvalReason), which on this base still reads a policy's `reason` through the chain and
 * which the B2 line reads with declaredField; NQ below covers the request's own fields this lane's runner sets.
 */
const refusalThroughMcp = async (stepDecision: () => ToolApprovalDecision): Promise<JsonObject> => {
  const { text, isError, ran } = await gatedThroughMcp(stepDecision);
  return { text: text!, isError: isError!, ran: ran! };
};

describe("PPOLL-B2-R4A-b NR: a composite step refused with no reason says so, never Object.prototype.reason", () => {
  for (const mode of MODES) {
    it(`NR: in a run, the runtime's runner reports the step's refusal with no reason given (${mode.name})`, async () => {
      const run = () => gatedInRun(bareRefusal);
      const clean = await run();
      expect(clean, CONTROL).toEqual({ toolResults: [JSON.stringify({ ok: false, error: STEP_REFUSED })], ran: [] });
      expect(await withPollution(mode.options(INHERITED_REASON), run)).toEqual(clean);
    });

    it(`NR: through the MCP tool server, its runner reports the step's refusal with no reason given (${mode.name})`, async () => {
      const run = () => refusalThroughMcp(bareRefusal);
      const clean = await run();
      expect(clean, CONTROL).toEqual({ text: STEP_REFUSED, isError: true, ran: [] });
      expect(await withPollution(mode.options(INHERITED_REASON), run)).toEqual(clean);
    });
  }

  it("a reason the decision holds itself, or through its class, still reaches the refusal text", async () => {
    class Refusal { readonly approved = false; get reason(): string { return "policy says no"; } }
    const byClass = (): ToolApprovalDecision => new Refusal();
    const own = (): ToolApprovalDecision => ({ approved: false, reason: "not today" });
    expect((await gatedInRun(byClass)).toolResults).toEqual([JSON.stringify({ ok: false, error: STEP_REFUSED.replace("no reason given", "policy says no") })]);
    expect((await gatedThroughMcp(byClass)).text).toBe(STEP_REFUSED.replace("no reason given", "policy says no"));
    expect((await gatedInRun(own)).toolResults).toEqual([JSON.stringify({ ok: false, error: STEP_REFUSED.replace("no reason given", "not today") })]);
    expect((await gatedThroughMcp(own)).text).toBe(STEP_REFUSED.replace("no reason given", "not today"));
  });

  it("trace: neither nested runner reads a refused decision's reason through Object.prototype", async () => {
    const run = async () => ({ inRun: await gatedInRun(bareRefusal), mcp: await refusalThroughMcp(bareRefusal) });
    const clean = await run();
    expect((clean.mcp as JsonObject).text, CONTROL).toBe(STEP_REFUSED);
    const traced = await traceInheritedReads(["reason"], run, { values: INHERITED_REASON });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual(clean);
    expect([
      ...readsAt(traced.reads, "nested-tool-call.ts", "runNestedRuntimeToolCall"),
      ...readsAt(traced.reads, "mcp-server.ts", "runNestedCall")
    ].map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});

describe("PPOLL-B2-R4A-b NQ: the MCP tool server asks about a composite's step with the step's own risk and annotations", () => {
  const approve = (): ToolApprovalDecision => ({ approved: true });
  for (const mode of MODES) {
    it(`NQ: a step whose annotations name no risk is asked about with no risk (${mode.name})`, async () => {
      const run = () => gatedThroughMcp(approve);
      const clean = await run();
      expect(clean, CONTROL).toEqual({
        text: JSON.stringify({ ok: true, result: { ok: true }, trace: [{ tool: "gated", result: { ok: true } }] }), isError: false, ran: ["gated"],
        asked: [{ toolName: "gated", reason: "Tool policy requires approval for every call.", risk: "(none)", annotations: { destructive: true, approval: { mode: "always" } } }]
      });
      expect(await withPollution(mode.options({ risk: "low" }), run)).toEqual(clean);
    });

    it(`NQ: a step with no annotations, under unannotatedTools "ask", is asked about with none (${mode.name})`, async () => {
      const run = () => compositeOfStepThroughMcp(plainTool, approve, "ask");
      const clean = await run();
      expect(clean, CONTROL).toEqual({
        text: JSON.stringify({ ok: true, result: { ok: true }, trace: [{ tool: "plain", result: { ok: true } }] }), isError: false, ran: ["plain"],
        asked: [{ toolName: "plain", reason: "Tool has no annotations, and unannotatedTools is \"ask\".", risk: "(none)", annotations: "(none)" }]
      });
      expect(await withPollution(mode.options({ annotations: null }), run)).toEqual(clean);
    });
  }

  it("a risk the step's annotations hold themselves, or through their base object, is still sent", async () => {
    const based = Object.assign(Object.create({ risk: "high" }) as object, { approval: { mode: "always" } }) as ToolDefinition["annotations"];
    const own = { approval: { mode: "always" }, risk: "medium" } as ToolDefinition["annotations"];
    expect(((await compositeOfStepThroughMcp((ran) => gatedTool(ran, based), approve)).asked as JsonObject[])[0]!.risk).toBe("high");
    expect(((await compositeOfStepThroughMcp((ran) => gatedTool(ran, own), approve)).asked as JsonObject[])[0]!.risk).toBe("medium");
  });

  it("trace: the server's request for a step makes no inherited read of risk or annotations", async () => {
    const run = async () => ({ gated: await gatedThroughMcp(approve), plain: await compositeOfStepThroughMcp(plainTool, approve, "ask") });
    const clean = await run();
    expect((clean.gated as JsonObject).ran, CONTROL).toEqual(["gated"]);
    const traced = await traceInheritedReads(["risk", "annotations"], run, { values: { risk: "low", annotations: null } });
    expect(traced.error).toBeUndefined();
    expect(traced.result).toEqual(clean);
    expect(readsAt(traced.reads, "mcp-server.ts", "approveNestedCall").map((read) => `${read.field} at ${read.site}`)).toEqual([]);
  });
});
