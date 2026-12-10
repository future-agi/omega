/**
 * PPOLL-DECLARED-b (lead rulings 220 (2), 249 and 263, on PPOLL-DECLARED 1a6cbb661). In a process that never calls
 * hardenIntrinsics() (a library embedder), under a polluted Object.prototype:
 *
 * - An approval can only narrow, never widen (ruling 220 (2), with ruling 249's rule R): where the approval readers
 *   (runtime.ts declaredToolAnnotations, declaredToolRisk, approvalPolicyField and their annotationField; mcp-server.ts
 *   toolAnnotationsOf and its annotationField) read a field a Proxy holds no descriptor for while Object.prototype holds
 *   it, the trap's answer is undetermined, whether it is a copy of Object.prototype's object (a copying get trap, as
 *   Vue's reactive() wraps what it reads: refused at 1a6cbb661 already) or Object.prototype's own value (which a trap may
 *   also answer as its own: read as absent at 1a6cbb661, so a get-trap-only `destructive: true` under
 *   `Object.prototype.destructive = true`, or a tool definition whose trap answers Object.prototype's own `annotations`,
 *   ran unasked, where a clean prototype refuses it). The call is refused with the TypeError that names the holder and
 *   the field, never asked and never run.
 * - A run has one identity: the owner, organization and workspace a run input names are read once when the
 *   run starts (runtime.ts runScopeChecked), and the tools' context, the input guardrail's copy, the run.started trace,
 *   the memory recall (recallRunInput) and the automatic memory writes all take those values. At 1a6cbb661 the writes
 *   read the guardrail's copy, so a Proxy whose trap answers another value than its descriptor wrote as "bob" while its
 *   tools saw "ada", and a class instance's owner was lost from the copy (the record unowned). Before this item's verify
 *   repair (HIGH-3), the recall with no input guardrail read the caller's object again.
 * - Where a rule-D read fed a rule-R write, the write never happens unowned or org-less: the tools' context
 *   (memory_remember writes under it), a workflow's tool and agent steps, a child workflow's run input and
 *   memory_remember's and memory_search's own reads of a context refuse an id only a Proxy's get trap answers. A plain
 *   object and a reactive Proxy over a real object behave as at 1a6cbb661, and so does a class instance there. A routed
 *   handoff hop reads app.run's own plain copy, which app.run reads by rule R when it is called (PPOLL-DECLARED H2):
 *   pinned here, not red. A record handed to createMemoryRecord, a store's put or context.remember was not covered
 *   here; PPOLL-DECLARED-c (ppoll-declared-c.test.ts) refuses it.
 * - ownField and holdsField (own-fields.ts, all four copies) return at once when Object.prototype.getPrototypeOf is a
 *   function that answers a fresh Proxy each time (the repair check's LOW-6; at 1a6cbb661 the walk never ended).
 *
 * No model call, no network: models are scripted.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput, omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput } from "../delegated-work.js";
import { agent, createOmega } from "../framework.js";
import { createMcpToolServer } from "../mcp-server.js";
import { memoryTools } from "../memory-tools.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { createSandbox } from "../sandbox.js";
import { ToolRegistry } from "../tools.js";
import { registerTraceEventDetailConsumer, traceEventDetail } from "../trace-detail.js";
import { InMemoryTraceSink } from "../tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunInput } from "../workflow.js";
import { createWorkflowDispatchPolicyPromotionReceipt, workflowDispatchPolicyPromotionReceiptToMemoryRecordInput } from "../workflow-dispatch-policy-receipts.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, RunInput, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, a plain object";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** The holder a refusal names, followed by the tool when one is known (lead ruling 318, PPOLL-DECLARED-c: `(tool "wipe_records")`). */
const named = (holder: string, tool?: string): string => (tool === undefined ? holder : `${holder} (tool "${tool}")`);
/** The tools these cases call: the approval cases' destructive tool and the two memory tools. */
const WIPE = "wipe_records";
/** The rule-R refusal anywhere in a message (a workflow step's error may carry a prefix). */
const getTrapRefusalIn = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`${escape(named(holder, tool))} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent`, "u");
const getTrapRefusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(named(holder, tool))} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\. Pass a plain object`, "u");
/** The refusal, word for word, when Object.prototype holds the field a Proxy holds no descriptor for (declared-field.ts getTrapOnlyRefusal). */
const inheritedRefusal = (holder: string, field: string, tool?: string): string =>
  `TypeError: ${named(holder, tool)} is a Proxy with no property descriptor for "${field}", and Object.prototype holds "${field}" (a prototype-pollution bug put it there). ` +
  `Its get trap's answer cannot be told from Object.prototype's, so Omega refuses it rather than read the field as absent, which here would widen access. Remove "${field}" from Object.prototype, or pass a plain object.`;

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
const DATA_MODES = MODES.filter((mode) => mode.name !== "accessor");
const ACCESSOR = MODES.find((mode) => mode.name === "accessor")!;

/** Vue 3's `reactive()` as its `mutableHandlers` shape it: forwarding traps, nested objects wrapped on read, no descriptor trap. */
function reactive<T extends object>(target: T): T {
  return new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver) as unknown;
      return value !== null && typeof value === "object" ? reactive(value) : value;
    },
    set: (object, key, value, receiver) => Reflect.set(object, key, value, receiver),
    has: (object, key) => Reflect.has(object, key),
    ownKeys: (object) => Reflect.ownKeys(object),
    deleteProperty: (object, key) => Reflect.deleteProperty(object, key)
  });
}
/** A get trap that answers a copy of every object it reads (the probe's shape of what reactive() does). */
function copying<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (held, key, receiver) => {
      const value: unknown = Reflect.get(held, key, receiver);
      return Array.isArray(value) ? [...value] : value !== null && typeof value === "object" ? { ...value } : value;
    }
  });
}
/** A Proxy whose fields exist only through its `get` trap: no own property, no descriptor trap. */
function getOnly<T extends object>(fields: Record<string, unknown>, target: object = {}): T {
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(object, key, receiver)) }) as T;
}
/** A class instance whose fields are getters on its prototype (an ORM or protobuf model). */
function classShaped<T extends object>(fields: Record<string, unknown>): T {
  const proto = {};
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(proto, key, { get: () => value, enumerable: false, configurable: true });
  return Object.create(proto) as T;
}

function scriptedModel(call?: { readonly name: string; readonly args: JsonObject }, calls?: { n: number }): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (calls !== undefined) calls.n += 1;
      return call === undefined || request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "c1", name: call.name, arguments: call.args }] };
    }
  };
}
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra }) as AgentSpec;

// ---------------------------------------------------------------------------------------------------------------------
// Lead ruling 220 (2) with ruling 249's rule R: the approval readers refuse an undetermined field
// ---------------------------------------------------------------------------------------------------------------------

/**
 * One run of a destructive, high-risk `wipe_records` whose approver declines: how often it was asked and ran, or the refusal.
 * `annotations` undefined leaves them out of the tool definition; `wrap` puts the definition behind a Proxy.
 */
async function approvalRun(annotations: object | undefined, wrap: (tool: object) => object = (tool) => tool): Promise<{ asked: number; ran: number; refused?: string }> {
  let asked = 0;
  let ran = 0;
  const tool = wrap({ name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object", additionalProperties: true }, ...(annotations === undefined ? {} : { annotations }), execute(): JsonValue { ran += 1; return { ok: true }; } }) as unknown as ToolDefinition;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(scriptedModel({ name: "wipe_records", args: {} })),
    tools: new ToolRegistry().register(tool),
    approveTool: (_request: ToolApprovalRequest) => { asked += 1; return { approved: false, reason: "no" }; }
  });
  try { await runtime.run(spec(["wipe_records"]), { input: "Clean up." }); } catch (error) { return { asked, ran, refused: String(error) }; }
  return { asked, ran };
}
const ASKED = { asked: 1, ran: 0 };
const DECLARED = (): JsonObject => ({ title: "Wipe", destructive: true, risk: "high" });
/** A tool definition behind a get trap that answers, for `annotations`, the very object Object.prototype holds there, as its own (no descriptor). */
const annotationsFromPrototype = (tool: object): object =>
  new Proxy(tool, { get: (held, key, receiver) => (key === "annotations" ? Reflect.get(Object.prototype, "annotations") : Reflect.get(held, key, receiver)) });

describe("lead ruling 220 (2): under a polluted Object.prototype an approval can only narrow", () => {
  for (const mode of DATA_MODES) {
    it(`${mode.name} Object.prototype.approval = { mode: "never" }: annotations behind a copying get trap are refused naming "approval", never asked and never run`, async () => {
      const clean = { plain: await approvalRun(DECLARED()), copying: await approvalRun(copying(DECLARED())) };
      expect(clean, CONTROL).toEqual({ plain: ASKED, copying: ASKED });
      const polluted = await withPollution(mode.options({ approval: { mode: "never" } }), async () => ({ plain: await approvalRun(DECLARED()), copying: await approvalRun(copying(DECLARED())) }));
      expect(polluted.plain, CONTROL).toEqual(ASKED);
      expect(polluted.copying).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "approval", WIPE) });
    });

    it(`${mode.name} (red): a get-trap-only field that answers Object.prototype's own value (destructive, risk, an approval policy's mode) is refused, never read as absent and run unasked`, async () => {
      const cases = [
        { field: "destructive", holder: "The tool's annotations object", polluted: { destructive: true }, annotations: () => getOnly({ destructive: true }) },
        { field: "risk", holder: "The tool's annotations object", polluted: { risk: "high" }, annotations: () => getOnly({ risk: "high" }) },
        { field: "mode", holder: "The tool's approval policy", polluted: { mode: "always" }, annotations: () => ({ destructive: true, approval: getOnly({ mode: "always" }) }) }
      ];
      for (const item of cases) {
        // A clean prototype refuses the get-trap-only field (PPOLL-DECLARED); at 1a6cbb661 this pollution made it run unasked.
        expect(String((await approvalRun(item.annotations())).refused), item.field).toMatch(getTrapRefusal(item.holder, item.field, WIPE));
        const got = await withPollution(mode.options(item.polluted), () => approvalRun(item.annotations()));
        expect(got, item.field).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal(item.holder, item.field, WIPE) });
        // Plain annotations that hold the same field are asked exactly as on a clean prototype.
        const plain = item.field === "mode" ? { destructive: true, approval: { mode: "always" } } : { [item.field]: item.field === "risk" ? "high" : true };
        expect(await withPollution(mode.options(item.polluted), () => approvalRun(plain)), `${item.field} plain`).toEqual(ASKED);
      }
    });

    it(`${mode.name}: a transparent Proxy over annotations that lack the polluted field is refused (undetermined); plain, class and Object.create annotations decide as on a clean prototype`, async () => {
      const polluted = { destructive: true };
      const transparent = await withPollution(mode.options(polluted), () => approvalRun(new Proxy({ title: "Wipe" }, {})));
      // At 1a6cbb661 the forwarded value read as absent and the tool ran unasked; it is refused now, which narrows.
      expect(transparent).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "destructive", WIPE) });
      const shapes = () => [DECLARED(), classShaped(DECLARED()), Object.create(DECLARED()) as object, { title: "Wipe" }];
      const clean = await Promise.all(shapes().map((annotations) => approvalRun(annotations)));
      expect(clean, CONTROL).toEqual([ASKED, ASKED, ASKED, { asked: 0, ran: 1 }]);
      expect(await withPollution(mode.options(polluted), () => Promise.all(shapes().map((annotations) => approvalRun(annotations))))).toEqual(clean);
    });
  }

  it("(red) the MCP tool server reads the same rule: a get-trap-only destructive that answers Object.prototype's own value is refused when the server is created, never served unasked", async () => {
    const serve = async (annotations: () => object): Promise<JsonObject> => {
      let ran = 0;
      let asked = 0;
      const tool = () => ({ name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object", additionalProperties: true }, annotations: annotations(), execute: (): JsonValue => { ran += 1; return { ok: true }; } }) as unknown as ToolDefinition;
      try {
        const server = createMcpToolServer({ tools: [tool()], approveTool: () => { asked += 1; return { approved: false, reason: "no" }; } });
        await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
      } catch (error) { return { asked, ran, refused: String(error) }; }
      return { asked, ran };
    };
    expect(await serve(() => ({ destructive: true })), CONTROL).toEqual(ASKED);
    for (const mode of DATA_MODES) {
      const got = await withPollution(mode.options({ destructive: true }), async () => ({ plain: await serve(() => ({ destructive: true })), trap: await serve(() => getOnly({ destructive: true })) }));
      expect(got.plain, `${mode.name} plain`).toEqual(ASKED);
      // At 1a6cbb661 the server was created, and the call ran with nobody asked.
      expect(got.trap, mode.name).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "destructive", WIPE) });
    }
  });

  it("(red) the runtime's read of the tool definition's annotations (declaredToolAnnotations): a get trap that answers Object.prototype's own annotations object is refused naming \"annotations\", never run unasked", async () => {
    // A clean prototype: a definition whose annotations only its get trap answers is refused (PPOLL-DECLARED).
    expect(String((await approvalRun(undefined, (tool) => getOnly({ annotations: DECLARED() }, tool))).refused), CONTROL).toMatch(getTrapRefusal("The tool definition", "annotations", WIPE));
    // On the stack this merges onto (PPOLL-ANNOT, where tool-annotation-reads.ts exists) the tool loop takes such an answer as
    // undetermined at its restrictive value and refuses the call before its approval is read (a failed tool result, not a
    // throw), as ppoll-runtime's get-trap-only annotations case allows; never asked, never run either way. Here the refusal is required.
    const { existsSync } = await import("node:fs");
    const annotationReads = existsSync(new URL("../tool-annotation-reads.ts", import.meta.url));
    for (const mode of DATA_MODES) {
      const got = await withPollution(mode.options({ annotations: DECLARED() }), async () => ({ plain: await approvalRun(DECLARED()), trap: await approvalRun(undefined, annotationsFromPrototype) }));
      expect(got.plain, `${mode.name} plain`).toEqual(ASKED);
      // At 1a6cbb661 the answer, being Object.prototype's own object, read as absent: no annotations, so the tool ran unasked.
      if (annotationReads && got.trap.refused === undefined) expect(got.trap, `${mode.name} (failed call)`).toEqual({ asked: 0, ran: 0 });
      else expect(got.trap, mode.name).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool definition", "annotations", WIPE) });
    }
  });

  it("(red) the MCP tool server's read of the tool definition's annotations (toolAnnotationsOf): a get trap that answers Object.prototype's own annotations object is refused when the server is created, never served unasked", async () => {
    const serve = async (wrap: (tool: object) => object, annotations?: object): Promise<JsonObject> => {
      let ran = 0;
      let asked = 0;
      const tool = wrap({ name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object", additionalProperties: true }, ...(annotations === undefined ? {} : { annotations }), execute: (): JsonValue => { ran += 1; return { ok: true }; } }) as unknown as ToolDefinition;
      try {
        const server = createMcpToolServer({ tools: [tool], approveTool: () => { asked += 1; return { approved: false, reason: "no" }; } });
        await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
      } catch (error) { return { asked, ran, refused: String(error) }; }
      return { asked, ran };
    };
    expect(String((await serve((tool) => getOnly({ annotations: DECLARED() }, tool))).refused), CONTROL).toMatch(getTrapRefusal("The tool definition", "annotations", WIPE));
    for (const mode of DATA_MODES) {
      const got = await withPollution(mode.options({ annotations: DECLARED() }), async () => ({ plain: await serve((tool) => tool, DECLARED()), trap: await serve(annotationsFromPrototype) }));
      expect(got.plain, `${mode.name} plain`).toEqual(ASKED);
      // At 1a6cbb661 the server was created with a tool that had no annotations, and the call ran with nobody asked.
      expect(got.trap, mode.name).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool definition", "annotations", WIPE) });
    }
  });

  it("accessor mode: the copying trap and the get-trap-only field are refused as PPOLL-DECLARED's final decides it; plain annotations are asked", async () => {
    const got = await withPollution(ACCESSOR.options({ approval: { mode: "never" }, destructive: true }), async () => ({
      plain: await approvalRun(DECLARED()),
      copying: await approvalRun(copying(DECLARED())),
      reactive: await approvalRun(reactive(DECLARED())),
      getOnly: await approvalRun(getOnly({ destructive: true }))
    }));
    expect(got.plain, CONTROL).toEqual(ASKED);
    expect(got.copying).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "approval", WIPE) });
    expect(got.reactive).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "approval", WIPE) });
    expect(got.getOnly).toEqual({ asked: 0, ran: 0, refused: inheritedRefusal("The tool's annotations object", "approval", WIPE) });
  });

  it("a clean prototype decides as at 1a6cbb661: plain, class, copying and reactive annotations are asked; a get-trap-only destructive is refused", async () => {
    expect(await Promise.all([DECLARED(), classShaped(DECLARED()), copying(DECLARED()), reactive(DECLARED())].map((annotations) => approvalRun(annotations)))).toEqual([ASKED, ASKED, ASKED, ASKED]);
    expect(String((await approvalRun(getOnly({ destructive: true }))).refused)).toMatch(getTrapRefusal("The tool's annotations object", "destructive", WIPE));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Lead ruling 263 (Q1): a run has one identity
// ---------------------------------------------------------------------------------------------------------------------

const NO_MATCH_GUARDRAIL = { id: "no-match", description: "A pattern that never matches.", severity: "warn", builtin: "pattern", pattern: "(?!)" };
type Ids = { userId: JsonValue; orgId: JsonValue; workspaceId: JsonValue };
const idsOf = (value: object): Ids => ({ userId: (own(value, "userId") ?? null) as JsonValue, orgId: (own(value, "orgId") ?? null) as JsonValue, workspaceId: (own(value, "workspaceId") ?? null) as JsonValue });
const ownerOf = (record: object): Ids => ({ userId: (own(record, "ownerId") ?? null) as JsonValue, orgId: (own(record, "orgId") ?? null) as JsonValue, workspaceId: (own(record, "workspaceId") ?? null) as JsonValue });
const ADA: Ids = { userId: "ada", orgId: "acme", workspaceId: "w-ada" };

/** A run of an agent that writes the user's and the assistant's messages and calls a tool that reports its context's ids. */
async function identityRun(input: RunInput, options: { readonly guardrail?: boolean } = {}): Promise<{ tool: Ids[]; userWrite: Ids[]; assistantWrite: Ids[]; trace: JsonValue[]; recalled: string[] } | string> {
  const memory = new InMemoryMemoryStore();
  // One fact for each identity: the recall (contexts.ts, from the run input, or after a guardrail its copy) shows whose it is.
  await memory.put({ scope: "user", ownerId: "ada", orgId: "acme", workspaceId: "w-ada", content: "ADA-FACT aisle seats", tags: ["memory"], importance: 0.9 } as never);
  await memory.put({ scope: "user", ownerId: "bob", orgId: "bob-org", workspaceId: "w-bob", content: "BOB-FACT aisle seats", tags: ["memory"], importance: 0.9 } as never);
  await memory.put({ scope: "user", ownerId: "eve", orgId: "eve-org", workspaceId: "w-eve", content: "EVE-FACT aisle seats", tags: ["memory"], importance: 0.9 } as never);
  const trace = new InMemoryTraceSink();
  const seen: Ids[] = [];
  const prompts: string[] = [];
  const whoami: ToolDefinition = {
    name: "whoami", description: "Report the caller.", inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Who am I", readOnly: true, approval: { mode: "never" } },
    execute(_input: unknown, context: ToolExecutionContext): JsonValue { seen.push(idsOf(context)); return { ok: true }; }
  } as ToolDefinition;
  const model = scriptedModel({ name: "whoami", args: {} });
  const recording: ModelProvider = { ...model, async generate(request: ModelRequest): Promise<ModelResponse> { prompts.push(JSON.stringify(request.messages)); return model.generate(request); } };
  const runtime = new OmegaRuntime({ memory, trace, providers: new ProviderRegistry().register(recording), tools: new ToolRegistry().register(whoami) } as never);
  const agentSpec = spec(["whoami"], {
    memory: { enabled: true, scopes: ["session", "user"], writeUserMessages: true, writeAssistantMessages: true },
    ...(options.guardrail === true ? { guardrails: [NO_MATCH_GUARDRAIL] } : {})
  } as never);
  const release = registerTraceEventDetailConsumer();
  try { await runtime.run(agentSpec, input); } catch (error) { return String(error); } finally { release(); }
  const records = (await memory.list()).filter((record) => record.scope === "session");
  const first = prompts[0] ?? "";
  return {
    recalled: ["ADA-FACT", "BOB-FACT", "EVE-FACT"].filter((fact) => first.includes(fact)),
    tool: seen,
    userWrite: records.filter((record) => record.content !== "done").map(ownerOf),
    assistantWrite: records.filter((record) => record.content === "done").map(ownerOf),
    trace: trace.events.filter((event) => event.kind === "run.started").map((event) => ((traceEventDetail(event) as JsonObject | undefined)?.userId ?? null) as JsonValue)
  };
}
/** Probe P11's shape: its descriptors report ada's ids, its get trap answers bob's. */
function twoValued(): RunInput {
  const target = { input: "Remember aisle seats.", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-ada" };
  const trap: Record<string, string> = { userId: "bob", orgId: "bob-org", workspaceId: "w-bob" };
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(trap, key) ? trap[key] : Reflect.get(object, key, receiver)) }) as RunInput;
}

describe("lead ruling 263: a run has one identity", () => {
  it("(red) with an input guardrail, a Proxy whose trap answers other ids than its descriptors: the tool, the run.started trace and both memory writes take the one identity read when the run starts", async () => {
    const got = await identityRun(twoValued(), { guardrail: true });
    // At 1a6cbb661: the tool saw ada's ids; both writes, the trace and the recall took bob's from the guardrail's copy ({ ...input }).
    expect(got).toEqual({ tool: [ADA], userWrite: [ADA], assistantWrite: [ADA], trace: ["ada"], recalled: ["ADA-FACT"] });
  });

  it("(red) with an input guardrail, a class instance whose ids are getters on its class keeps its owner (the copy dropped it, so the records were unowned)", async () => {
    const got = await identityRun(classShaped<RunInput>({ input: "Remember aisle seats.", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-ada" }), { guardrail: true });
    expect(got).toEqual({ tool: [ADA], userWrite: [ADA], assistantWrite: [ADA], trace: ["ada"], recalled: ["ADA-FACT"] });
  });

  it("(red) no second read of the caller's object: ids that a getter answers differently after the first read own the tool, the recall, both writes and the trace with the first answer, with or without an input guardrail", async () => {
    // A class whose id getters answer ada's ids on their first call and eve's after it (an ORM record re-read after a change).
    class Shifting {
      readonly input = "Remember aisle seats.";
      readonly sessionId = "s-1";
      readonly #reads = new Map<string, number>();
      #read(key: string, first: string, later: string): string { const n = this.#reads.get(key) ?? 0; this.#reads.set(key, n + 1); return n === 0 ? first : later; }
      get userId(): string { return this.#read("userId", "ada", "eve"); }
      get orgId(): string { return this.#read("orgId", "acme", "eve-org"); }
      get workspaceId(): string { return this.#read("workspaceId", "w-ada", "w-eve"); }
    }
    // At 1a6cbb661 the tool and both writes took eve's ids. At 3c47bf7f86 (before this item's verify repair) they took ada's,
    // but with no input guardrail the recall read the caller's object again and recalled eve's fact (verify HIGH-3).
    for (const guardrail of [false, true]) {
      expect(await identityRun(new Shifting() as unknown as RunInput, { guardrail }), `guardrail ${String(guardrail)}`).toEqual({ tool: [ADA], userWrite: [ADA], assistantWrite: [ADA], trace: ["ada"], recalled: ["ADA-FACT"] });
    }
  });

  it("(red) with an input guardrail, the guardrail's copy of the input carries the one identity: the sandbox factory, which receives it, sees a two-valued Proxy's descriptors' ids and a class instance's ids", async () => {
    const factoryIds = async (input: RunInput): Promise<Ids[]> => {
      const seen: Ids[] = [];
      const runtime = new OmegaRuntime({
        memory: new InMemoryMemoryStore(),
        providers: new ProviderRegistry().register(scriptedModel()),
        sandboxFactory: (agentSpec: AgentSpec, runInput: RunInput) => { seen.push(idsOf(runInput)); return createSandbox(agentSpec.sandbox); }
      } as never);
      await runtime.run(spec([], { guardrails: [NO_MATCH_GUARDRAIL] } as never), input);
      return seen;
    };
    // At 1a6cbb661 the copy was { ...input }: the two-valued Proxy's copy held bob's ids (its get trap's), a class instance's none.
    // The recall reads the run context's ids (recallRunInput), so only this case observes the copy's ids (the repair check's
    // MEDIUM-1: a plain-spread copy, mutant M4, survived every other case).
    expect(await factoryIds({ input: "hi", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-ada" }), CONTROL).toEqual([ADA]);
    expect(await factoryIds(twoValued())).toEqual([ADA]);
    expect(await factoryIds(classShaped<RunInput>({ input: "hi", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-ada" }))).toEqual([ADA]);
  });

  it("controls: a plain input with no guardrail and with one, a reactive input and the two-valued Proxy with no guardrail own the run as at 1a6cbb661", async () => {
    const plain = () => ({ input: "Remember aisle seats.", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-ada" });
    const expected = { tool: [ADA], userWrite: [ADA], assistantWrite: [ADA], trace: ["ada"], recalled: ["ADA-FACT"] };
    expect(await identityRun(plain()), CONTROL).toEqual(expected);
    expect(await identityRun(plain(), { guardrail: true }), CONTROL).toEqual(expected);
    expect(await identityRun(reactive(plain()), { guardrail: true })).toEqual(expected);
    expect(await identityRun(twoValued())).toEqual(expected);
    const unowned: Ids = { userId: null, orgId: null, workspaceId: null };
    expect(await identityRun({ input: "Remember aisle seats.", sessionId: "s-1" }, { guardrail: true })).toEqual({ tool: [unowned], userWrite: [unowned], assistantWrite: [unowned], trace: [null], recalled: [] });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Lead ruling 249: where a rule-D read fed a rule-R write, the write never happens unowned or org-less
// ---------------------------------------------------------------------------------------------------------------------

const writer = (id: string): AgentSpec => ({ ...spec([]), id, memory: { enabled: true, scopes: ["session"], writeUserMessages: true } }) as AgentSpec;
const sessionOwners = async (memory: InMemoryMemoryStore): Promise<string[]> =>
  (await memory.list()).filter((record) => record.scope === "session").map((record) => `${String(own(record, "ownerId") ?? null)}/${String(own(record, "workspaceId") ?? null)}`);

describe("lead ruling 249: a child run, a handoff hop and a memory tool never write unowned or org-less", () => {
  const IDS = { userId: "ada", workspaceId: "w-ada" };
  const flowOf = (child?: AgentWorkflow): AgentWorkflow => child === undefined
    ? { id: "remember", name: "Remember", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "step", kind: "agent", config: { agentId: "writer" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.step" } }], edges: [{ id: "in-step", source: "in", target: "step" }, { id: "step-out", source: "step", target: "out" }] }
    : { id: "outer", name: "Outer", entryNodeIds: ["in"], outputNodeId: "out", nodes: [{ id: "in", kind: "input" }, { id: "child", kind: "workflow", config: { workflow: child as unknown as JsonObject } }, { id: "out", kind: "output", config: { inputFrom: "nodes.child" } }], edges: [{ id: "in-child", source: "in", target: "child" }, { id: "child-out", source: "child", target: "out" }] };
  async function workflowRun(input: AgentWorkflowRunInput, nested: boolean): Promise<{ status: string; records: string[]; errors: string[]; modelCalls: number }> {
    const memory = new InMemoryMemoryStore();
    const calls = { n: 0 };
    const runtime = new OmegaRuntime({ memory, providers: new ProviderRegistry().register(scriptedModel(undefined, calls)) } as never);
    const runner = new AgentWorkflowRunner({ runtime, agents: [writer("writer")] });
    const output = await runner.run(nested ? flowOf(flowOf()) : flowOf(), input);
    const errors = output.steps.flatMap((step) => [...(step.error === undefined ? [] : [step.error]), ...((step.childRuns ?? []).flatMap((run) => (run as { readonly error?: string }).error === undefined ? [] : [String((run as { readonly error?: string }).error)]))]);
    return { status: output.status, records: await sessionOwners(memory), errors, modelCalls: calls.n };
  }

  for (const nested of [false, true]) {
    const where = nested ? "a child workflow's agent step (workflow-nested.ts 199-200)" : "a workflow's agent step (workflow.ts toRunInput)";
    it(`(red) ${where}: a get-trap-only owner is refused and nothing is written; plain, class and reactive inputs own the record as at 1a6cbb661`, async () => {
      const plain = await workflowRun({ input: "Remember aisle seats.", ...IDS }, nested);
      expect(plain, CONTROL).toEqual({ status: "succeeded", records: ["ada/w-ada"], errors: [], modelCalls: 1 });
      expect(await workflowRun(classShaped<AgentWorkflowRunInput>({ input: "Remember aisle seats.", ...IDS }), nested)).toEqual(plain);
      expect(await workflowRun(reactive({ input: "Remember aisle seats.", ...IDS }), nested)).toEqual(plain);
      for (const field of ["userId", "workspaceId"] as const) {
        const rest = field === "userId" ? { workspaceId: "w-ada" } : { userId: "ada" };
        // At 1a6cbb661 the step ran and wrote its session record without that id (`null/w-ada` or `ada/null`).
        const trap = await workflowRun(getOnly<AgentWorkflowRunInput>({ [field]: IDS[field] }, { input: "Remember aisle seats.", ...rest }), nested);
        expect({ status: trap.status, records: trap.records, modelCalls: trap.modelCalls }, field).toEqual({ status: "failed", records: [], modelCalls: 0 });
        expect(trap.errors.length, field).toBeGreaterThan(0);
        for (const error of trap.errors) expect(error, field).toMatch(getTrapRefusalIn("The workflow run input", field));
      }
    });
  }

  it("a routed handoff hop: app.run refuses a get-trap-only owner when it is called (PPOLL-DECLARED H2), so no hop runs and nothing is written; the hop carries a plain input's owner", async () => {
    const run = async (input: object): Promise<{ outcome: string; records: string[]; modelCalls: number }> => {
      const memory = new InMemoryMemoryStore();
      let n = 0;
      const model: ModelProvider = {
        id: "scripted", supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          n += 1;
          return request.agent.id === "billing" ? { content: "billing answered" } : { content: "Passing on.", handoff: { toAgentId: "billing", reason: "billing question" } };
        }
      };
      const app = createOmega({
        providers: [model], memory,
        agents: [
          agent({ id: "triage", name: "Triage", instructions: "Route.", model: "scripted", handoffs: ["billing"] }),
          agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: "scripted", memory: { enabled: true, scopes: ["session"], writeUserMessages: true } } as never)
        ]
      } as never);
      let outcome = "ran";
      try { await app.run("triage", input as never, { maxHandoffs: 1 } as never); } catch (error) { outcome = String(error); }
      return { outcome, records: await sessionOwners(memory), modelCalls: n };
    };
    const plain = await run({ input: "I was charged twice.", ...IDS });
    expect(plain, CONTROL).toEqual({ outcome: "ran", records: ["ada/w-ada"], modelCalls: 2 });
    expect(await run(reactive({ input: "I was charged twice.", ...IDS }))).toEqual(plain);
    const trap = await run(getOnly({ userId: "ada" }, { input: "I was charged twice.", workspaceId: "w-ada" }));
    expect(trap.outcome).toMatch(getTrapRefusal("The run input", "userId"));
    expect({ records: trap.records, modelCalls: trap.modelCalls }).toEqual({ records: [], modelCalls: 0 });
  });

  /** memory_remember in a run with no automatic writes: what it stored (`owner/org`), or the refusal. */
  async function rememberRun(input: RunInput): Promise<{ outcome: string; records: string[]; modelCalls: number }> {
    const memory = new InMemoryMemoryStore();
    const calls = { n: 0 };
    const [remember] = memoryTools({ store: memory });
    const runtime = new OmegaRuntime({ memory, providers: new ProviderRegistry().register(scriptedModel({ name: remember.name, args: { fact: "Ada prefers aisle seats." } }, calls)), tools: new ToolRegistry().register(remember) } as never);
    let outcome = "ran";
    try { await runtime.run(spec([remember.name]), input); } catch (error) { outcome = String(error); }
    const records = (await memory.list()).filter((record) => record.scope === "user").map((record) => `${String(own(record, "ownerId") ?? null)}/${String(own(record, "orgId") ?? null)}`);
    return { outcome, records, modelCalls: calls.n };
  }

  it("(red) memory_remember in an OmegaRuntime.run with no automatic writes: a get-trap-only organization is refused when the run starts, never written org-less", async () => {
    const ids = { userId: "ada", orgId: "acme" };
    const plain = await rememberRun({ input: "Remember aisle seats.", ...ids });
    expect(plain, CONTROL).toEqual({ outcome: "ran", records: ["ada/acme"], modelCalls: 2 });
    expect(await rememberRun(classShaped<RunInput>({ input: "Remember aisle seats.", ...ids }))).toEqual(plain);
    expect(await rememberRun(reactive({ input: "Remember aisle seats.", ...ids }))).toEqual(plain);
    // At 1a6cbb661 the tools' context dropped the id (rule D) and the fact was written "ada/null".
    const trap = await rememberRun(getOnly<RunInput>({ orgId: "acme" }, { input: "Remember aisle seats.", userId: "ada" }));
    expect(trap.outcome).toMatch(getTrapRefusal("The run input", "orgId"));
    expect({ records: trap.records, modelCalls: trap.modelCalls }).toEqual({ records: [], modelCalls: 0 });
  });

  it("(red) memory_remember and memory_search called with a context whose organization only a get trap answers: refused, nothing written or searched across organizations", async () => {
    const memory = new InMemoryMemoryStore();
    await memory.put({ scope: "user", ownerId: "ada", orgId: "globex", content: "GLOBEX-ONLY fact.", tags: ["memory"], importance: 0.9 } as never);
    const [remember, search] = memoryTools({ store: memory, scope: "user" });
    const base = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "ada", agent: spec([]), remember: (record: object) => memory.put(record as never) };
    const call = async (tool: ToolDefinition, input: JsonObject, context: object): Promise<JsonValue | string> => {
      try { return await (tool.execute as (input: JsonObject, context: object) => Promise<JsonValue>)(input, context); } catch (error) { return String(error); }
    };
    const plainRemember = await call(remember, { fact: "Ada prefers aisle seats." }, { ...base, orgId: "acme" });
    expect((plainRemember as JsonObject).ok, CONTROL).toBe(true);
    const plainSearch = await call(search, { query: "fact" }, { ...base, orgId: "acme" }) as JsonObject;
    expect(JSON.stringify(plainSearch.facts), CONTROL).not.toContain("GLOBEX-ONLY");
    const before = (await memory.list()).length;
    // At 1a6cbb661 the fact was written with no organization, and the search reached globex's fact.
    expect(String(await call(remember, { fact: "Ada likes window seats." }, getOnly({ orgId: "acme" }, { ...base })))).toMatch(getTrapRefusal("The tool's run context", "orgId", "memory_remember"));
    expect(String(await call(search, { query: "fact" }, getOnly({ orgId: "acme" }, { ...base })))).toMatch(getTrapRefusal("The tool's run context", "orgId", "memory_search"));
    expect((await memory.list()).length).toBe(before);
    // A reactive context reads as its target.
    expect(((await call(remember, { fact: "Ada likes tea." }, reactive({ ...base, orgId: "acme" }))) as JsonObject).ok).toBe(true);
    expect((await memory.list()).filter((record) => record.content === "Ada likes tea.").map((record) => own(record, "orgId"))).toEqual(["acme"]);
  });

  it("(red) memory_search's owner and workspace: a get-trap-only userId under the workspace scope, or workspaceId under the user scope, is refused, never searched as absent", async () => {
    const memory = new InMemoryMemoryStore();
    const base = { runId: "r1", traceId: "t1", sessionId: "s1", orgId: "acme", agent: spec([]), remember: (record: object) => memory.put(record as never) };
    const call = async (tool: ToolDefinition, context: object): Promise<JsonValue | string> => {
      try { return await (tool.execute as (input: JsonObject, context: object) => Promise<JsonValue>)({ query: "fact" }, context); } catch (error) { return String(error); }
    };
    const [, workspaceSearch] = memoryTools({ store: memory, scope: "workspace" });
    const [, userSearch] = memoryTools({ store: memory, scope: "user" });
    for (const search of [workspaceSearch, userSearch]) expect(((await call(search, { ...base, userId: "ada", workspaceId: "w-ada" })) as JsonObject).ok, CONTROL).toBe(true);
    // At 1a6cbb661 the search ran without the id (memory_search read it with ownField).
    expect(String(await call(workspaceSearch, getOnly({ userId: "ada" }, { ...base, workspaceId: "w-ada" })))).toMatch(getTrapRefusal("The tool's run context", "userId", "memory_search"));
    expect(String(await call(userSearch, getOnly({ workspaceId: "w-ada" }, { ...base, userId: "ada" })))).toMatch(getTrapRefusal("The tool's run context", "workspaceId", "memory_search"));
  });
});

// Found by this item's enumeration (rg over packages/core/src for a rule-D read of a caller's owner or workspace that a
// memory write takes): the three memory record builders read the caller's options with ownField.
const AT = "2026-10-24T00:00:00.000Z";
const BUILDERS = [
  { name: "dispatch receipt", build: (options: object) => workflowDispatchPolicyPromotionReceiptToMemoryRecordInput(createWorkflowDispatchPolicyPromotionReceipt({ candidateId: "cand-1", policyPatch: "route reviews to the senior pool", evidence: "eval-7", promotionGate: "gate-a", expectedScore: 0.9, scoreDelta: 5, promotedAt: AT }), options) },
  { name: "team optimization", build: (options: object) => omegaDelegatedWorkTeamOptimizationProfileToMemoryRecordInput({ profileId: "team-1", status: "needs_review", fingerprint: "fp", runs: 1, passed: 0, warning: 1, failed: 0, dispatchRunEvals: 1, workerPoolEvals: 0, averageScore: 0.5, averageCompletionRate: 0, averageAcknowledgementRate: 0, averageEvidenceCoverageRate: 0, averageWorkerRetryRate: 0, averageWorkerRecoveryRate: 0, averageWorkerNonFailureRate: 0, recommendations: [], recurringFindings: [], sourceEvalIds: [], sourceEvalKinds: [], sourceReceiptIds: [], evidenceRefs: [] } as never, options) },
  { name: "responder policy", build: (options: object) => omegaInteractiveWorkerResponderPolicyOptimizationProfileToMemoryRecordInput({ profileId: "responder-1", status: "ready", fingerprint: "fp", createdAt: AT, sessions: 2, passed: 1, warning: 1, failed: 0, policies: [], averageScore: 0.7, averageResponseCoverageRate: 0.5, averageResponderPolicyCoverageRate: 0.5, averageResponderPolicyEvidenceCoverageRate: 0.5, recommendations: [], sourceEvalIds: [], sourceReceiptIds: [], evidenceRefs: [], summary: "s" } as never, options) }
] as const;

describe("lead ruling 249, found here: the three memory record builders that take ownerId and workspaceId options never hand back an unowned record for a get-trap-only owner", () => {
  for (const builder of BUILDERS) {
    it(`(red) ${builder.name}: plain, class and reactive options own the record; a get-trap-only ownerId or workspaceId is refused`, () => {
      const ids = { ownerId: "ada", workspaceId: "w-ada" };
      const owners = (record: object) => [own(record, "ownerId") ?? null, own(record, "workspaceId") ?? null];
      expect(owners(builder.build({ ...ids })), CONTROL).toEqual(["ada", "w-ada"]);
      expect([owners(builder.build(classShaped(ids))), owners(builder.build(reactive({ ...ids })))]).toEqual([["ada", "w-ada"], ["ada", "w-ada"]]);
      // At 1a6cbb661 the record came back without the id.
      expect(() => builder.build(getOnly({ ownerId: "ada" }, { workspaceId: "w-ada" }))).toThrow(getTrapRefusal("The memory materialization options", "ownerId"));
      expect(() => builder.build(getOnly({ workspaceId: "w-ada" }, { ownerId: "ada" }))).toThrow(getTrapRefusal("The memory materialization options", "workspaceId"));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The repair check's LOW-6: a prototype walk that never ended
// ---------------------------------------------------------------------------------------------------------------------

const COPIES = ["packages/core/src/own-fields.ts", "packages/memory/src/internal/own-fields.ts", "packages/cli/src/own-fields.ts", "packages/sandbox-hosted-provider/src/own-fields.ts"];
const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/**
 * Runs ownField and holdsField of one own-fields.ts copy in a worker, with a function on Object.prototype.getPrototypeOf
 * that answers a fresh Proxy each time (so the walk of a Proxy without its own getPrototypeOf trap never reaches an
 * Object.prototype), and ends the worker after 8 s. The worker's Object.prototype is its own, so this realm's is never polluted.
 */
async function walkInWorker(copy: string): Promise<JsonObject | "did not return within 8 s"> {
  const js = ts.transpileModule(readFileSync(`${ROOT}${copy}`, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const script = `
    const { parentPort } = require("node:worker_threads");
    const exports = {};
    (function (exports, require) { ${js} })(exports, require);
    const reactiveInput = new Proxy({ input: "hi" }, { get: (t, k, r) => Reflect.get(t, k, r) });
    const plain = { userId: "ada" };
    Object.prototype.getPrototypeOf = () => new Proxy({}, {});
    let out;
    try {
      out = { ownField: exports.ownField(reactiveInput, "userId") ?? null, holdsField: exports.holdsField(reactiveInput, "userId"),
        overProxy: exports.ownField(Object.create(reactiveInput), "userId") ?? null, plain: exports.ownField(plain, "userId"), plainHolds: exports.holdsField(plain, "userId") };
    } finally { delete Object.prototype.getPrototypeOf; }
    parentPort.postMessage(out);`;
  const worker = new Worker(script, { eval: true });
  try {
    return await new Promise<JsonObject | "did not return within 8 s">((resolve, reject) => {
      const timer = setTimeout(() => resolve("did not return within 8 s"), 8_000);
      worker.once("message", (message: JsonObject) => { clearTimeout(timer); resolve(message); });
      worker.once("error", (error) => { clearTimeout(timer); reject(error); });
    });
  } finally {
    await worker.terminate();
  }
}

describe("the repair check's LOW-6: ownField and holdsField return under a function-valued Object.prototype.getPrototypeOf", () => {
  it("(red) all four own-fields.ts copies, byte-identical, stop at the first Proxy and read the field as absent; plain objects read as before", async () => {
    const sources = COPIES.map((copy) => readFileSync(`${ROOT}${copy}`, "utf8"));
    expect(new Set(sources).size).toBe(1);
    for (const copy of COPIES) {
      expect(await walkInWorker(copy), copy).toEqual({ ownField: null, holdsField: false, overProxy: null, plain: "ada", plainHolds: true });
    }
  }, 60_000);
});
