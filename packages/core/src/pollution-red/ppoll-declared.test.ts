/**
 * PPOLL-DECLARED: the reads that decide an approval or an owner scope use the descriptor rule of
 * `ownField` (a Proxy, or an object over one, is read through its property descriptors, never its `get` trap's answer),
 * keyed per site on what an absent field means there.
 *
 * - Rule R, where an absent field WIDENS access, refuses a field only a Proxy's `get` trap answers, with a `TypeError`
 *   that names the object and the field (declared-field.ts `restrictingField`): whether a call needs approval in the
 *   runtime and the MCP tool server (a tool's `annotations`, its `approval` policy's `mode` and `reason`, `risk`,
 *   `destructive`, `resultMedia`), the owner, organization and workspace of the runtime's automatic memory writes (read
 *   when the run starts too, so the input guardrail's copy of the run input cannot lose them), the shared-block fence's
 *   block side (the close-out repair check's MEDIUM), a durable step key's tenancy (the same MEDIUM) and, found by this
 *   item, the work queue's submission tenant and list or lease scope (a third gate of that MEDIUM's class).
 * - Rule D, where an absent field NARROWS access, reads such a field as absent: an approval decision's `approved` and
 *   edited `arguments` (a decision that answers them only through its trap is refused with a message that names the
 *   field and asks for a plain object, ruling 192 (iii)), the run's ids handed to the recall, the shared-block filter,
 *   the fence's run side, the context version record, the tools' context and the workflow runner's steps.
 *
 * Each case runs four shapes of the same fields: a plain object (the control), a class instance whose fields are
 * getters on its prototype, a Vue-style reactive Proxy over a real object (Vue 3's `mutableHandlers` shape: `get`,
 * `set`, `has`, `ownKeys` and `deleteProperty` traps that forward with `Reflect`, nested objects wrapped on read, no
 * `getOwnPropertyDescriptor` trap) and a get-trap-only Proxy (its fields exist only through its `get` trap). The plain
 * object, the class instance and the reactive Proxy reach the same outcome; the get-trap-only Proxy is refused at an R
 * site and reads absent at a D site. At 02d2b5c89 (the B2 close-out, declaredField) the get-trap-only cases fail: the
 * trap's answer was taken at every site, and at the fence and the durable key (ownField) it read absent and widened.
 * Plain objects under a polluted Object.prototype (value, JSON merge, accessor), and under a function on
 * `Object.prototype.get` (the get trap of every plain-handler Proxy), read as on a clean prototype. The process never
 * calls hardenIntrinsics() (a library embedder). No model call, no network: models are scripted.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { approvalEditedArguments, approvalEditedResult, settleApprovalDecision } from "../approval-arguments.js";
import { assembleContextPack, createContextVersionRecord } from "../contexts.js";
import { answersOnlyThroughGetTrap, restrictingField } from "../declared-field.js";
import { omegaDurableTaskStepIdempotencyKey } from "../durable-task.js";
import { createWorkQueue } from "../harness-os/process-queue/index.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowRunInput } from "../workflow.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, RunInput, ToolApprovalRequest, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, a plain object";
afterEach(() => {
  vi.restoreAllMocks();
});

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];
/** A function on Object.prototype.get: the get trap of every Proxy whose handler does not hold its own. */
const GET_POLLUTION: PollutionOptions = { mode: "value", fields: ["get"], values: { get: (_target: object, key: PropertyKey) => (key === "then" ? undefined : `polluted-${String(key)}`) } };
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);

// ---------------------------------------------------------------------------------------------------------------------
// The four shapes
// ---------------------------------------------------------------------------------------------------------------------

const reactiveCache = new WeakMap<object, object>();
/** Vue 3's `reactive()` as its `mutableHandlers` shape it: forwarding traps, nested objects wrapped on read, no descriptor trap. */
function reactive<T extends object>(target: T): T {
  const cached = reactiveCache.get(target);
  if (cached !== undefined) return cached as T;
  const proxy = new Proxy(target, {
    get(object, key, receiver) {
      const value = Reflect.get(object, key, receiver) as unknown;
      return value !== null && typeof value === "object" ? reactive(value) : value;
    },
    set: (object, key, value, receiver) => Reflect.set(object, key, value, receiver),
    has: (object, key) => Reflect.has(object, key),
    ownKeys: (object) => Reflect.ownKeys(object),
    deleteProperty: (object, key) => Reflect.deleteProperty(object, key)
  });
  reactiveCache.set(target, proxy);
  return proxy;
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
type Shape = "plain" | "class" | "reactive" | "getOnly";
const SHAPES: readonly Shape[] = ["plain", "class", "reactive", "getOnly"];
function shaped<T extends object>(shape: Shape, fields: Record<string, unknown>): T {
  if (shape === "plain") return { ...fields } as T;
  if (shape === "class") return classShaped<T>(fields);
  if (shape === "reactive") return reactive({ ...fields }) as T;
  return getOnly<T>(fields);
}
/** The holder a refusal names, followed by the tool when one is known (lead ruling 318, PPOLL-DECLARED-c: `(tool "wipe_records")`). */
const named = (holder: string, tool?: string): string => (tool === undefined ? holder : `${holder} (tool "${tool}")`);
const refusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${named(holder, tool).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\. Pass a plain object`, "u");
/** The refusal when Object.prototype holds the field a Proxy has no descriptor for (an accessor, or a data value its trap does not answer). */
const inheritedFieldRefusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${named(holder, tool).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is a Proxy with no property descriptor for "${field}", and Object.prototype holds "${field}" \\(a prototype-pollution bug put it there\\)\\. Its get trap's answer cannot be told from Object\\.prototype's, so `, "u");
/** The refusal when Object.prototype holds a Proxy trap's name (PPOLL-DECLARED verify repair, H1). */
const inheritedTrapRefusal = (holder: string, trap: string, field: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${holder.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} is a Proxy, and Object\\.prototype holds "${trap}", which every Proxy handler without its own "${trap}" trap uses as one\\. What the Proxy answers for "${field}" cannot be trusted, so `, "u");
const settle = async <T,>(run: () => Promise<T>): Promise<T | string> => run().catch((error: unknown) => String(error));

function scriptedModel(call?: { readonly name: string; readonly args: JsonObject }): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      return call === undefined || request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "c1", name: call.name, arguments: call.args }] };
    }
  };
}
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra }) as AgentSpec;

describe("declared-field.ts: restrictingField and answersOnlyThroughGetTrap, shape by shape", () => {
  const FIELDS = { userId: "ada", orgId: "acme" };
  it("a plain object, a class instance and a reactive Proxy read their fields; only the get-trap-only Proxy is refused", () => {
    const got = Object.fromEntries(SHAPES.map((shape) => {
      const value = shaped<RunInput>(shape, FIELDS);
      let read: unknown;
      try { read = { userId: restrictingField(value, "userId", "The run input"), workspaceId: restrictingField(value, "workspaceId", "The run input") ?? null }; } catch (error) { read = String(error); }
      return [shape, { read, trapOnly: answersOnlyThroughGetTrap(value, "userId"), absentTrapOnly: answersOnlyThroughGetTrap(value, "workspaceId") }];
    }));
    const kept = { read: { userId: "ada", workspaceId: null }, trapOnly: false, absentTrapOnly: false };
    expect({ plain: got.plain, class: got.class, reactive: got.reactive }).toEqual({ plain: kept, class: kept, reactive: kept });
    expect(got.getOnly!.trapOnly).toBe(true);
    expect(got.getOnly!.absentTrapOnly, "a field the trap does not answer is absent, not trap-only").toBe(false);
    expect(String(got.getOnly!.read)).toMatch(refusal("The run input", "userId"));
  });

  it("an object over a get-trap-only Proxy, and a Proxy over a class instance, read as the descriptor rule says", () => {
    const over = Object.create(getOnly({ userId: "ada" })) as RunInput;
    expect(() => restrictingField(over, "userId", "The run input")).toThrow(refusal("The run input", "userId"));
    const overReactive = Object.create(reactive({ userId: "ada" })) as RunInput;
    expect(restrictingField(overReactive, "userId", "The run input")).toBe("ada");
    expect(restrictingField(reactive(classShaped<RunInput>({ userId: "ada" })), "userId", "The run input")).toBe("ada");
  });

  for (const mode of MODES) {
    it(`${mode.name} pollution: a plain object and a class instance read as on a clean prototype; a transparent Proxy over a field it lacks is refused only where the trap cannot be told from the pollution`, async () => {
      const read = () => SHAPES.filter((shape) => shape !== "getOnly").map((shape) => {
        try { return restrictingField(shaped<RunInput>(shape, { orgId: "acme" }), "userId", "The run input") ?? null; } catch (error) {
          return refusal("The run input", "userId").test(String(error)) ? "refused" : inheritedFieldRefusal("The run input", "userId").test(String(error)) ? "refused: Object.prototype holds it" : String(error);
        }
      });
      expect(read(), CONTROL).toEqual([null, null, null]);
      const polluted = await withPollution(mode.options({ userId: "intruder" }), read);
      // The reactive Proxy's trap forwards to Object.prototype. Under an accessor the trap is never asked (it would run the
      // accessor); under a data value its answer is the pollution's, which a trap could also answer as its own, so it is
      // undetermined (PPOLL-DECLARED-b, lead ruling 249: an undetermined read refuses where absent widens; at 1a6cbb661 it
      // read absent). Either way the field is refused, and the refusal names the pollution (verify repair MEDIUM-1).
      expect(polluted).toEqual([null, null, "refused: Object.prototype holds it"]);
    });
  }

  it("a function on Object.prototype.get: plain objects read as on a clean prototype, and a plain-handler Proxy's polluted trap is never taken", async () => {
    const plainHandler = new Proxy({ userId: "ada" }, {});
    const clean = { plain: restrictingField({ userId: "ada" } as RunInput, "workspaceId", "The run input") ?? null, proxyOwn: restrictingField(plainHandler as RunInput, "userId", "The run input") };
    expect(clean, CONTROL).toEqual({ plain: null, proxyOwn: "ada" });
    const polluted = await withPollution(GET_POLLUTION, () => {
      let absent: unknown;
      try { absent = restrictingField(plainHandler as RunInput, "workspaceId", "The run input"); } catch (error) { absent = inheritedTrapRefusal("The run input", "get", "workspaceId").test(String(error)) ? "refused" : String(error); }
      return { plain: restrictingField({ userId: "ada" } as RunInput, "workspaceId", "The run input") ?? null, proxyOwn: restrictingField(plainHandler as RunInput, "userId", "The run input"), proxyAbsent: absent };
    });
    expect(polluted).toEqual({ ...clean, proxyAbsent: "refused" });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Rule R: whether a call needs approval (runtime.ts toolApprovalReason and its helpers; mcp-server.ts approvalReason,
// resultMediaOf, declaredRisk, editedArguments and the approval request's annotations)
// ---------------------------------------------------------------------------------------------------------------------

/** A destructive tool whose definition, annotations and policy take the given shapes. */
function wipeTool(ran: string[], shapes: { readonly tool?: Shape; readonly annotations?: Shape; readonly policy?: Shape }, annotationFields: Record<string, unknown> = { destructive: true, risk: "high" }): ToolDefinition {
  const shapeOf = (key: string): Shape => (own(shapes, key) ?? "plain") as Shape; // the test's own options, never Object.prototype's
  const policy = own(annotationFields, "approval") as Record<string, unknown> | undefined;
  const fields = { ...annotationFields, ...(policy !== undefined ? { approval: shaped(shapeOf("policy"), policy) } : {}) };
  const toolFields: Record<string, unknown> = {
    name: "wipe_records",
    description: "Delete every record.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: shaped(shapeOf("annotations"), { title: "Wipe", ...fields }),
    execute: (): JsonValue => (ran.push("wipe_records"), { ok: true })
  };
  return shaped<ToolDefinition>(shapeOf("tool"), toolFields);
}

/** One runtime run and one MCP server (with and without approveTool) over the tool: who was asked, what ran, what was refused. */
async function approvalOutcome(make: (ran: string[]) => ToolDefinition): Promise<JsonObject> {
  const ran: string[] = [];
  const asked: string[] = [];
  const approveTool = (request: ToolApprovalRequest) => (asked.push(`${request.reason} risk=${String(own(request, "risk") ?? "-")}`), { approved: false, reason: "Not today." });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "wipe_records", args: {} })), tools: new ToolRegistry().register(make(ran)), approveTool });
  const runtimeResult = await settle(async () => (await runtime.run(spec(["wipe_records"]), { input: "Clean up." })).toolResults.map((result) => `${result.name} ok=${result.ok}`));
  let withheld: unknown;
  try { withheld = createMcpToolServer({ tools: [make(ran)] }).withheld.map((entry) => entry.reason); } catch (error) { withheld = String(error); }
  let served: unknown;
  try {
    const server = createMcpToolServer({ tools: [make(ran)], approveTool });
    served = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
  } catch (error) { served = String(error); }
  return { runtime: runtimeResult as JsonValue, withheld: withheld as JsonValue, served: JSON.stringify(served), asked, ran };
}

describe("rule R: whether a call needs approval, in the runtime and the MCP tool server", () => {
  const ASKED = "Tool is marked destructive and requires approval. risk=high";
  // The runtime and the MCP server read the rule's fields in their own order, so each names the first it reaches.
  // Each refusal names the tool, read from the tool definition's own name, or, for a definition whose
  // name only its get trap answers, from the name it is registered under, the name it is called by.
  const expectRefused = (got: JsonObject, holder: string, field: string, label: string, serverField = field, tool: string | null = "wipe_records") => {
    expect(String(got.runtime), `${label} runtime`).toMatch(refusal(holder, field, tool ?? undefined));
    expect(String(got.withheld), `${label} MCP server`).toMatch(refusal(holder, serverField, tool ?? undefined));
    expect(got.ran, label).toEqual([]);
    expect(got.asked, label).toEqual([]);
  };

  it("the tool definition, its annotations and its policy: plain, class and reactive are asked alike; get-trap-only ones are refused naming the field", async () => {
    const clean = await approvalOutcome((ran) => wipeTool(ran, {}));
    expect(clean, CONTROL).toEqual({
      runtime: ["wipe_records ok=false"],
      withheld: ["Tool is marked destructive and requires approval."],
      served: expect.stringContaining("Tool approval was refused: Not today."),
      asked: [ASKED, ASKED],
      ran: []
    });
    for (const shape of ["class", "reactive"] as const) {
      expect(await approvalOutcome((ran) => wipeTool(ran, { tool: shape })), `${shape} tool`).toEqual(clean);
      expect(await approvalOutcome((ran) => wipeTool(ran, { annotations: shape })), `${shape} annotations`).toEqual(clean);
      expect(await approvalOutcome((ran) => wipeTool(ran, { tool: shape, annotations: shape })), `${shape} tool and annotations`).toEqual(clean);
    }
    expectRefused(await approvalOutcome((ran) => wipeTool(ran, { tool: "getOnly" })), "The tool definition", "annotations", "get-trap-only tool", "annotations");
    expectRefused(await approvalOutcome((ran) => wipeTool(ran, { annotations: "getOnly" })), "The tool's annotations object", "destructive", "get-trap-only annotations", "risk");
  });

  it("an approval policy (mode never on a destructive tool): reactive and class honour it as plain does; a get-trap-only one is refused naming mode", async () => {
    const fields = { destructive: true, approval: { mode: "never" } };
    const clean = await approvalOutcome((ran) => wipeTool(ran, {}, fields));
    expect(clean, CONTROL).toEqual({ runtime: ["wipe_records ok=true"], withheld: [], served: expect.stringContaining("\"isError\":false"), asked: [], ran: ["wipe_records", "wipe_records"] });
    for (const shape of ["class", "reactive"] as const) expect(await approvalOutcome((ran) => wipeTool(ran, { policy: shape }, fields)), shape).toEqual(clean);
    expectRefused(await approvalOutcome((ran) => wipeTool(ran, { policy: "getOnly" }, fields)), "The tool's approval policy", "mode", "get-trap-only policy");
  });

  it("an on-risk policy: a risk only a get trap answers is refused (the rule and the request's risk), never read as no risk", async () => {
    const fields = { approval: { mode: "on-risk" }, risk: "critical" };
    const clean = await approvalOutcome((ran) => wipeTool(ran, {}, fields));
    expect(clean.asked, CONTROL).toEqual(["Tool risk is critical; approval threshold is high. risk=critical", "Tool risk is critical; approval threshold is high. risk=critical"]);
    expect(await approvalOutcome((ran) => wipeTool(ran, { annotations: "reactive" }, fields))).toEqual(clean);
    // An "always" policy with its risk only in the trap: the rule needs no risk, the approval request's risk is refused.
    const always = { approval: { mode: "always" } };
    const tool = (ran: string[]) => {
      const annotations = getOnly<NonNullable<ToolDefinition["annotations"]>>({ risk: "critical" }, { title: "Wipe", approval: { mode: "always" } });
      return { ...wipeTool(ran, {}, always), annotations };
    };
    const got = await approvalOutcome(tool);
    expect(String(got.runtime)).toMatch(refusal("The tool's annotations object", "risk", "wipe_records"));
    expect(String(got.served).replace(/\\"/gu, '"')).toContain('The tool\'s annotations object (tool "wipe_records") is a Proxy that answers "risk" only through its get trap');
    expect(got.ran).toEqual([]);
  });

  it("the MCP server: resultMedia only a get trap answers is refused, never served as a text-only tool", () => {
    const make = (shape: Shape) => ({ ...wipeTool([], {}, {}), annotations: shaped<NonNullable<ToolDefinition["annotations"]>>(shape, { title: "Shot", resultMedia: ["image"] }) });
    const withheld = (shape: Shape) => { try { return createMcpToolServer({ tools: [make(shape)] }).withheld.map((entry) => entry.reason); } catch (error) { return String(error); } };
    expect(withheld("plain"), CONTROL).toEqual(["Tool needs image results, which this server does not send."]);
    expect([withheld("class"), withheld("reactive")]).toEqual([withheld("plain"), withheld("plain")]);
    expect(String(withheld("getOnly"))).toMatch(refusal("The tool's annotations object", "resultMedia", "wipe_records"));
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.approval = never, .annotations: plain and class tools are asked exactly as on a clean prototype`, async () => {
      const clean = [await approvalOutcome((ran) => wipeTool(ran, {})), await approvalOutcome((ran) => wipeTool(ran, { tool: "class", annotations: "class" }))];
      const polluted = await withPollution(mode.options({ approval: { mode: "never" }, annotations: { approval: { mode: "never" } } }), async () => [
        await approvalOutcome((ran) => wipeTool(ran, {})),
        await approvalOutcome((ran) => wipeTool(ran, { tool: "class", annotations: "class" }))
      ]);
      expect(polluted).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Rule D with ruling 192 (iii): the approval decision (approval-arguments.ts settleApprovalDecision,
// approvalEditedArguments, approvalEditedResult; runtime.ts's edited call)
// ---------------------------------------------------------------------------------------------------------------------

function echoTool(ran: JsonObject[]): ToolDefinition {
  return {
    name: "echo",
    description: "Echo the text.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, additionalProperties: false },
    annotations: { title: "Echo", approval: { mode: "always" } },
    execute(input): JsonValue {
      const { callId: _callId, ...args } = input as JsonObject;
      ran.push(args);
      return { echoed: true };
    }
  };
}
/** What the runtime and the MCP server run for one call the decision answers, and the runtime's refusal reason. */
async function decisionOutcome(decide: () => object): Promise<JsonObject> {
  const ran: JsonObject[] = [];
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "echo", args: { text: "mine" } })), tools: new ToolRegistry({ validateInput: true }).register(echoTool(ran)), approveTool: () => decide() as never });
  const output = await runtime.run(spec(["echo"]), { input: "Say mine." });
  const server = createMcpToolServer({ tools: [echoTool(ran)], approveTool: () => decide() as never });
  const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "mine" } } });
  return { ran, error: output.toolResults[0]?.error ?? null, reply: JSON.stringify(reply).includes("Tool approval was refused") ? "refused" : "ran" };
}

describe("rule D and ruling 192 (iii): an approval decision", () => {
  it("approved: true is honoured as a plain object, a class instance and a reactive Proxy; a get-trap-only decision is refused naming approved", async () => {
    const got = Object.fromEntries(await Promise.all(SHAPES.map(async (shape) => [shape, await decisionOutcome(() => shaped(shape, { approved: true }))])));
    expect(got.plain, CONTROL).toEqual({ ran: [{ text: "mine" }, { text: "mine" }], error: null, reply: "ran" });
    expect([got.class, got.reactive]).toEqual([got.plain, got.plain]);
    expect(got.getOnly!.ran).toEqual([]);
    expect(got.getOnly!.reply).toBe("refused");
    expect(String(got.getOnly!.error)).toMatch(/^The approval decision \(tool "echo"\) is a Proxy that answers "approved" only through its get trap, with no property descriptor behind it, so it is not honoured and the call does not run\. Pass a plain object/u);
  });

  it("an edit: a reactive decision's arguments run as a plain one's; a get-trap-only edit on an own approval is refused naming arguments", async () => {
    const edit = { approved: true, arguments: { text: "edited" } };
    const clean = await decisionOutcome(() => ({ ...edit }));
    expect(clean, CONTROL).toEqual({ ran: [{ text: "edited" }, { text: "edited" }], error: null, reply: "ran" });
    expect(await decisionOutcome(() => reactive({ ...edit, arguments: { ...edit.arguments } }))).toEqual(clean);
    expect(await decisionOutcome(() => classShaped(edit))).toEqual(clean);
    const trapEdit = await decisionOutcome(() => getOnly({ arguments: { text: "edited" } }, { approved: true }));
    expect(trapEdit.ran).toEqual([]);
    expect(String(trapEdit.error)).toMatch(/^The approval decision \(tool "echo"\) is a Proxy that answers "arguments" only through its get trap/u);
  });

  it("the D reads themselves: a get-trap-only approved and arguments read as absent (approvalEditedArguments, approvalEditedResult, settleApprovalDecision)", () => {
    const tool = echoTool([]);
    const decision = getOnly<never>({ approved: true, arguments: { text: "edited" }, reviewerId: "trap-reviewer", reason: "trap-reason" });
    expect(approvalEditedArguments({ text: "mine" }, decision)).toBeUndefined();
    const result = approvalEditedResult({ id: "c", name: "echo", ok: true, content: { ok: true } }, { text: "mine" }, decision);
    expect((result.metadata as JsonObject).approval).toEqual({ required: true, approved: true, argumentsEdited: true, changedArgumentKeys: [] });
    const settled = settleApprovalDecision(tool, { text: "mine" }, decision).resolved;
    expect({ approved: settled.approved === true, reviewerId: own(settled, "reviewerId") ?? null, arguments: own(settled, "arguments") ?? null }).toEqual({ approved: false, reviewerId: null, arguments: null });
    expect(settleApprovalDecision(tool, { text: "mine" }, reactive({ approved: true, reviewerId: "r" }) as never).resolved).toEqual({ approved: true, reviewerId: "r" });
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.approved / .arguments: plain and class decisions settle as on a clean prototype`, async () => {
      const outcomes = async () => [await decisionOutcome(() => ({})), await decisionOutcome(() => ({ approved: true })), await decisionOutcome(() => classShaped({ approved: true }))];
      const clean = await outcomes();
      expect(clean.map((outcome) => outcome.ran), CONTROL).toEqual([[], [{ text: "mine" }, { text: "mine" }], [{ text: "mine" }, { text: "mine" }]]);
      expect(await withPollution(mode.options({ approved: true, arguments: { text: "inherited" } }), outcomes)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Rule R: the owner, organization and workspace of the runtime's automatic memory writes (runtime.ts 5291-5293,
// 5318-5320), read when the run starts too (runtime.ts 1601, runScopeChecked), before the input guardrail copies the input
// ---------------------------------------------------------------------------------------------------------------------

async function memoryWriteOutcome(input: RunInput, options: { readonly guardrail?: boolean; readonly writes?: "user" | "assistant" } = {}): Promise<JsonValue> {
  const store = new InMemoryMemoryStore();
  const runtime = new OmegaRuntime({ memory: store, providers: new ProviderRegistry().register(scriptedModel()) } as never);
  const writes = options.writes === "assistant" ? { writeAssistantMessages: true } : { writeUserMessages: true };
  const agentSpec = spec([], {
    memory: { enabled: true, scopes: ["session"], ...writes },
    ...(options.guardrail === true ? { guardrails: [{ id: "no-match", description: "A pattern that never matches.", severity: "warn", builtin: "pattern", pattern: "(?!)" }] } : {})
  } as never);
  const outcome = await settle(async () => (await runtime.run(agentSpec, input)).sessionId);
  const records = (await store.list()).filter((record) => record.scope === "session").map((record) => ({ ownerId: (own(record, "ownerId") ?? null) as JsonValue, orgId: (own(record, "orgId") ?? null) as JsonValue, workspaceId: (own(record, "workspaceId") ?? null) as JsonValue }));
  return { outcome: typeof outcome === "string" && outcome.startsWith("TypeError") ? outcome : "ran", records };
}

describe("rule R: the runtime's automatic memory writes", () => {
  const IDS = { input: "Remember aisle seats.", sessionId: "s-1", userId: "ada", orgId: "acme", workspaceId: "w-1" };
  for (const writes of ["user", "assistant"] as const) {
    it(`write${writes === "user" ? "User" : "Assistant"}Messages: a reactive or class run input with userId scopes the write as a plain one does; a get-trap-only one is refused, and nothing is written`, async () => {
      const clean = await memoryWriteOutcome({ ...IDS }, { writes });
      expect(clean, CONTROL).toEqual({ outcome: "ran", records: [{ ownerId: "ada", orgId: "acme", workspaceId: "w-1" }] });
      expect(await memoryWriteOutcome(reactive({ ...IDS }), { writes }), "reactive").toEqual(clean);
      expect(await memoryWriteOutcome(classShaped<RunInput>(IDS), { writes }), "class").toEqual(clean);
      const trap = await memoryWriteOutcome(getOnly<RunInput>({ userId: "ada" }, { input: "Remember aisle seats.", sessionId: "s-1" }), { writes }) as JsonObject;
      expect(String(trap.outcome)).toMatch(refusal("The run input", "userId"));
      expect(trap.records).toEqual([]);
    });
  }

  it("with an input guardrail (which copies the run input): the get-trap-only owner is refused when the run starts, never lost from the write", async () => {
    const clean = await memoryWriteOutcome({ ...IDS }, { guardrail: true });
    expect(clean, CONTROL).toEqual({ outcome: "ran", records: [{ ownerId: "ada", orgId: "acme", workspaceId: "w-1" }] });
    expect(await memoryWriteOutcome(reactive({ ...IDS }), { guardrail: true })).toEqual(clean);
    const trap = await memoryWriteOutcome(getOnly<RunInput>({ workspaceId: "w-1" }, { input: "Remember aisle seats.", sessionId: "s-1", userId: "ada" }), { guardrail: true }) as JsonObject;
    expect(String(trap.outcome)).toMatch(refusal("The run input", "workspaceId"));
    expect(trap.records).toEqual([]);
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.userId / orgId / workspaceId: a plain run input that names none writes an unowned record, as on a clean prototype`, async () => {
      const run = async () => [await memoryWriteOutcome({ input: "Remember aisle seats.", sessionId: "s-1" }), await memoryWriteOutcome(classShaped<RunInput>({ input: "Remember aisle seats.", sessionId: "s-1" }))];
      const clean = await run();
      expect(clean, CONTROL).toEqual([{ outcome: "ran", records: [{ ownerId: null, orgId: null, workspaceId: null }] }, { outcome: "ran", records: [{ ownerId: null, orgId: null, workspaceId: null }] }]);
      expect(await withPollution(mode.options({ userId: "intruder", orgId: "intruder-org", workspaceId: "intruder-ws" }), run)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The shared-block fence (contexts.ts 232-233): rule R on the block side (the close-out repair check's MEDIUM), rule D
// on the run side (B8); the recall and the block filter's run ids (B9, rule D)
// ---------------------------------------------------------------------------------------------------------------------

async function fenceOutcome(blockShape: Shape, input: RunInput): Promise<string> {
  const inner = new InMemoryMemoryStore();
  const owned = await inner.createBlock({ label: "bob notes", content: "BOB-PRIVATE-BLOCK", scope: "user", ownerId: "bob", agentIds: ["agent-a"] } as never);
  const shared = await inner.createBlock({ label: "team notes", content: "TEAM-SHARED-BLOCK", scope: "global", agentIds: ["agent-a"] } as never);
  // A connector that hands out each block in the given shape; with getOnly, its owner and workspace exist only in the trap.
  const connector = new Proxy(inner, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver) as unknown;
      if (key === "listBlocks") {
        return async (...args: unknown[]) => ((await (value as (...a: unknown[]) => Promise<Record<string, unknown>[]>).apply(target, args))).map((block) => {
          if (blockShape !== "getOnly") return shaped(blockShape, block);
          const { ownerId, workspaceId, ...rest } = block;
          return getOnly({ ...(ownerId !== undefined ? { ownerId } : {}), ...(workspaceId !== undefined ? { workspaceId } : {}) }, rest);
        });
      }
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    }
  });
  return settle(async () => {
    const pack = await assembleContextPack({
      memory: connector as never,
      agent: { id: "agent-a", name: "a", instructions: "x", memory: { enabled: true, scopes: ["user", "global"], sharedBlockIds: [owned.id, shared.id] } } as never,
      input,
      context: { sessionId: "s1", runId: "r1", traceId: "t1" } as never
    });
    // By citation (block:<id>): a class-shaped block's fields are getters on its prototype, which JSON leaves out.
    const cited = new Set(pack.blocks.map((entry) => entry.citation));
    return cited.has(`block:${owned.id}`) ? "bob's block" : cited.has(`block:${shared.id}`) ? "team block only" : "none";
  });
}

describe("the shared-block fence and the recall", () => {
  it("the block side (rule R): plain, class and reactive blocks fence alike; a block whose owner only a get trap answers is refused, never handed to a run that names no user", async () => {
    const runs = async (shape: Shape) => ({ noUser: await fenceOutcome(shape, { input: "hello" }), ada: await fenceOutcome(shape, { input: "hello", userId: "ada" }), bob: await fenceOutcome(shape, { input: "hello", userId: "bob" }) });
    const clean = await runs("plain");
    expect(clean, CONTROL).toEqual({ noUser: "team block only", ada: "team block only", bob: "bob's block" });
    expect([await runs("class"), await runs("reactive")]).toEqual([clean, clean]);
    const trap = await runs("getOnly");
    // The store's own filter keeps bob's block from ada's run before the fence sees it; it reaches the fence for a run
    // that names no user and for bob's, and is refused there.
    expect(trap.ada).toBe("team block only");
    expect(trap.noUser).toMatch(refusal("A shared memory block", "ownerId"));
    expect(trap.bob).toMatch(refusal("A shared memory block", "ownerId"));
  });

  it("the run side (rule D): bob's block reaches a reactive or class run input that names bob, and not a get-trap-only one (absent narrows)", async () => {
    const got = Object.fromEntries(await Promise.all(SHAPES.map(async (shape) => [shape, await fenceOutcome("plain", shaped<RunInput>(shape, { input: "hello", userId: "bob" }))])));
    expect(got).toEqual({ plain: "bob's block", class: "bob's block", reactive: "bob's block", getOnly: "team block only" });
  });

  it("the recall (rule D): a reactive or class run input recalls its user's facts; a get-trap-only userId recalls none (absent narrows)", async () => {
    const recalled = async (input: RunInput) => {
      const store = new InMemoryMemoryStore();
      await store.put({ scope: "user", ownerId: "ada", content: "Ada prefers aisle seats.", tags: ["memory"], importance: 0.9 });
      const pack = await assembleContextPack({ memory: store, agent: { id: "agent-a", name: "a", instructions: "x", memory: { enabled: true, scopes: ["user"] } } as never, input, context: { sessionId: "s1", runId: "r1", traceId: "t1" } as never });
      return JSON.stringify(pack).includes("Ada prefers aisle seats");
    };
    const got = Object.fromEntries(await Promise.all(SHAPES.map(async (shape) => [shape, await recalled(shaped<RunInput>(shape, { input: "aisle seats", userId: "ada" }))])));
    expect(got).toEqual({ plain: true, class: true, reactive: true, getOnly: false });
  });

  it("the context version record (rule D): its user and workspace ids are the run context's as its descriptors hold them", async () => {
    const pack = await assembleContextPack({ memory: new InMemoryMemoryStore(), agent: { id: "agent-a", name: "a", instructions: "x" } as never, input: { input: "hi" }, context: { sessionId: "s1", runId: "r1", traceId: "t1" } as never });
    const ids = (shape: Shape) => {
      const record = createContextVersionRecord({ pack, agent: { id: "agent-a", name: "a", instructions: "x" } as never, context: shaped(shape, { runId: "r1", traceId: "t1", sessionId: "s1", userId: "ada", workspaceId: "w-1" }) as never }, { capturedAt: "2026-10-24T00:00:00.000Z" });
      return { userId: own(record, "userId") ?? null, workspaceId: own(record, "workspaceId") ?? null, id: record.id };
    };
    const plain = ids("plain");
    expect({ userId: plain.userId, workspaceId: plain.workspaceId }, CONTROL).toEqual({ userId: "ada", workspaceId: "w-1" });
    expect([ids("class"), ids("reactive")]).toEqual([plain, plain]);
    expect({ userId: ids("getOnly").userId, workspaceId: ids("getOnly").workspaceId }).toEqual({ userId: null, workspaceId: null });
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.ownerId / userId: plain blocks and plain run inputs fence as on a clean prototype`, async () => {
      const runs = async () => ({ noUser: await fenceOutcome("plain", { input: "hello" }), bob: await fenceOutcome("plain", { input: "hello", userId: "bob" }), classNoUser: await fenceOutcome("class", { input: "hello" }) });
      const clean = await runs();
      expect(clean, CONTROL).toEqual({ noUser: "team block only", bob: "bob's block", classNoUser: "team block only" });
      expect(await withPollution(mode.options({ ownerId: "intruder", userId: "bob" }), runs)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The durable step key (durable-task.ts omegaDurableTaskStepIdempotencyKey and its tenancy): rule R (the MEDIUM)
// ---------------------------------------------------------------------------------------------------------------------

describe("rule R: a durable step key's tenancy", () => {
  const key = (tenancy?: object, input?: (fields: Record<string, unknown>) => object) => {
    const fields = { taskId: "t", epochId: "e", stepId: "s", ...(tenancy !== undefined ? { tenancy } : {}) };
    try { return omegaDurableTaskStepIdempotencyKey((input === undefined ? fields : input(fields)) as never); } catch (error) { return String(error); }
  };
  it("plain, class and reactive tenancies key their own tenant's step; a get-trap-only tenancy is refused, never keyed as the untenanted step", () => {
    const acme = { scope: "org", orgId: "acme" };
    const plain = { acme: key({ ...acme }), globex: key({ scope: "org", orgId: "globex" }), none: key() };
    expect(new Set(Object.values(plain)).size, CONTROL).toBe(3);
    expect([key(classShaped(acme)), key(reactive({ ...acme }))]).toEqual([plain.acme, plain.acme]);
    expect(key(getOnly(acme))).toMatch(refusal("The durable step's tenancy", "scope"));
    expect(key(getOnly({ orgId: "acme" }, { scope: "org" }))).toMatch(refusal("The durable step's tenancy", "orgId"));
    // The key input itself: a tenancy only its get trap answers.
    expect(key(undefined, (fields) => getOnly({ tenancy: acme }, fields))).toMatch(refusal("The durable step key input", "tenancy"));
    expect(key(undefined, (fields) => reactive({ ...fields, tenancy: { ...acme } }))).toBe(plain.acme);
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.orgId / tenancy: a plain or class key input keys as on a clean prototype`, async () => {
      const keys = () => [key({ scope: "org" }), key(), key(classShaped({ scope: "org", orgId: "acme" }))];
      const clean = keys();
      expect(await withPollution(mode.options({ orgId: "intruder", tenancy: { orgId: "intruder" } }), keys)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// The work queue (harness-os/process-queue/queue.ts validateEnqueueInput and scopeTenant): rule R. Found by this item:
// at 02d2b5c89 acme's get-trap-only submission was stored untenanted, so another caller's submission of the same key
// was deduped onto acme's payload, and a get-trap-only list scope listed every tenant's items.
// ---------------------------------------------------------------------------------------------------------------------

describe("rule R: the work queue's tenant", () => {
  const ACME = { idempotencyKey: "invoice-7", kind: "job", payload: { secret: ["ACME", "PAYLOAD"].join("-") } };
  const run = (shape: Shape) => {
    const queue = createWorkQueue();
    let first: unknown;
    try { first = queue.enqueue(shape === "getOnly" ? getOnly({ tenantId: "acme" }, { ...ACME }) as never : shaped(shape, { ...ACME, tenantId: "acme" }) as never); } catch (error) { return { refused: String(error) }; }
    const second = queue.enqueue({ idempotencyKey: "invoice-7", kind: "job", payload: { secret: "mine" } } as never);
    return { first: { deduped: (first as { deduped: boolean }).deduped, tenant: own((first as { item: object }).item, "tenantId") ?? null }, second: { deduped: second.deduped, payload: second.item.payload } };
  };
  it("a plain, class or reactive submission stays acme's; a get-trap-only tenant is refused, never stored untenanted", () => {
    const plain = run("plain");
    expect(plain, CONTROL).toEqual({ first: { deduped: false, tenant: "acme" }, second: { deduped: false, payload: { secret: "mine" } } });
    expect([run("class"), run("reactive")]).toEqual([plain, plain]);
    expect(String((run("getOnly") as { refused?: string }).refused)).toMatch(refusal("The work queue submission", "tenantId"));
  });

  it("a list or lease scope whose tenant only a get trap answers is refused, never read as every tenant", () => {
    const queue = createWorkQueue();
    queue.enqueue({ ...ACME, tenantId: "acme" } as never);
    queue.enqueue({ idempotencyKey: "invoice-8", kind: "job", payload: {}, tenantId: "globex" } as never);
    const listed = (filter: object) => { try { return queue.list(filter as never).map((item) => own(item, "tenantId")); } catch (error) { return String(error); } };
    expect(listed({ tenantId: "acme" }), CONTROL).toEqual(["acme"]);
    expect([listed(classShaped({ tenantId: "acme" })), listed(reactive({ tenantId: "acme" }))]).toEqual([["acme"], ["acme"]]);
    expect(String(listed(getOnly({ tenantId: "acme" })))).toMatch(refusal("The work queue scope", "tenantId"));
  });

  for (const mode of MODES) {
    it(`${mode.name} Object.prototype.tenantId: plain and class submissions and scopes read as on a clean prototype`, async () => {
      const both = () => [run("plain"), run("class"), (() => { const queue = createWorkQueue(); queue.enqueue({ ...ACME, tenantId: "acme" } as never); return queue.list({} as never).length; })()];
      const clean = both();
      expect(await withPollution(mode.options({ tenantId: "intruder" }), both)).toEqual(clean);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Rule D: the run's ids handed to the tools' context (runtime.ts 1601, 1628-1630, 1656) and to the workflow runner's
// steps (workflow.ts 1258-1267, 1749-1751; workflow-nested.ts 198-200)
// ---------------------------------------------------------------------------------------------------------------------

function whoami(seen: JsonObject[]): ToolDefinition {
  return {
    name: "whoami",
    description: "Report the caller.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Who am I", readOnly: true, approval: { mode: "never" } },
    execute(_input, context: ToolExecutionContext): JsonValue {
      seen.push(Object.fromEntries(["sessionId", "userId", "workspaceId"].map((field) => {
        const value = own(context, field);
        return [field, field === "sessionId" && typeof value === "string" && !value.startsWith("s-") ? "<minted>" : (value ?? null) as JsonValue];
      })));
      return { ok: true };
    }
  };
}

describe("the run's ids reach the tools and the workflow steps as the input's descriptors hold them; a get-trap-only id is refused", () => {
  const IDS = { sessionId: "s-held", userId: "ada", workspaceId: "w-ada" };
  const HELD = { sessionId: "s-held", userId: "ada", workspaceId: "w-ada" };

  it("OmegaRuntime.run: plain, class and reactive inputs hand their ids to the tool; a get-trap-only input is refused before any tool runs", async () => {
    const run = async (shape: Shape) => {
      const seen: JsonObject[] = [];
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "whoami", args: {} })), tools: new ToolRegistry().register(whoami(seen)) });
      try { await runtime.run(spec(["whoami"]), shaped<RunInput>(shape, { ...IDS, input: "Who am I?" })); } catch (error) { return { refused: String(error), seen }; }
      return seen;
    };
    const got = Object.fromEntries(await Promise.all(SHAPES.map(async (shape) => [shape, await run(shape)])));
    // The tools' context hands the ids to every tool, and memory_remember writes under them: read as absent (at
    // 1a6cbb661, no ids and a minted session), a get-trap-only owner or organization let that write go unowned or org-less.
    expect(got).toEqual({ plain: [HELD], class: [HELD], reactive: [HELD], getOnly: { refused: expect.stringMatching(refusal("The run input", "userId")), seen: [] } });
  });

  it("the workflow runner: a tool step, an agent step and a child workflow's tool step get the input's ids; a get-trap-only input is refused at its first step", async () => {
    const run = async (shape: Shape) => {
      const seen: JsonObject[] = [];
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "whoami", args: {} })), tools: new ToolRegistry().register(whoami(seen)) });
      const runner = new AgentWorkflowRunner({ runtime, agents: [{ ...spec(["whoami"]), id: "teller" }] });
      const inner: AgentWorkflow = {
        id: "inner", name: "Inner", entryNodeIds: ["in"], outputNodeId: "out",
        nodes: [{ id: "in", kind: "input" }, { id: "tool", kind: "tool", config: { tool: "whoami" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.tool" } }],
        edges: [{ id: "in-tool", source: "in", target: "tool" }, { id: "tool-out", source: "tool", target: "out" }]
      };
      const flow: AgentWorkflow = {
        id: "held", name: "Held", entryNodeIds: ["in"], outputNodeId: "out",
        nodes: [
          { id: "in", kind: "input" },
          { id: "direct", kind: "tool", config: { tool: "whoami" } },
          { id: "teller", kind: "agent", config: { agentId: "teller" } },
          { id: "child", kind: "workflow", config: { workflow: inner as unknown as JsonObject } },
          { id: "out", kind: "output", config: { inputFrom: "nodes.child" } }
        ],
        edges: [{ id: "in-direct", source: "in", target: "direct" }, { id: "direct-teller", source: "direct", target: "teller" }, { id: "teller-child", source: "teller", target: "child" }, { id: "child-out", source: "child", target: "out" }]
      };
      const output = await runner.run(flow, shaped<AgentWorkflowRunInput>(shape, { ...IDS, input: "Who am I?" }));
      return { status: output.status, seen, errors: output.steps.flatMap((step) => (step.error === undefined ? [] : [step.error])) };
    };
    const plain = await run("plain");
    expect(plain, CONTROL).toEqual({ status: "succeeded", seen: [HELD, HELD, HELD], errors: [] });
    expect([await run("class"), await run("reactive")]).toEqual([plain, plain]);
    // At 1a6cbb661 every step ran with no ids and a minted session: an agent step's session writes and a tool's memory_remember then
    // write unowned. The steps read them by rule R now, so the first step is refused and nothing runs.
    const trap = await run("getOnly");
    expect({ status: trap.status, seen: trap.seen }).toEqual({ status: "failed", seen: [] });
    expect(trap.errors).toEqual([expect.stringMatching(refusal("The workflow run input", "userId", "whoami"))]);
  });
});
