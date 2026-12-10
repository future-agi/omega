/**
 * PPOLL-DECLARED verify repair (lead rulings 191 and 192). Two gaps the verify found in the descriptor rule:
 *
 * - H1: a Proxy's handler is an ordinary object, so a handler without its own `getOwnPropertyDescriptor`,
 *   `getPrototypeOf` or `ownKeys` trap (a plain `new Proxy(o, {})`, Vue 3's `mutableHandlers`, which has only `get`,
 *   `set`, `has`, `ownKeys` and `deleteProperty`) finds a function on `Object.prototype` under that name and uses it as
 *   the trap. Such a function then reports the fields and prototypes of every reactive object: a reactive decision
 *   `{ approved: false }` reads as approved, a reactive destructive tool reads `approval: { mode: "never" }`, and a
 *   reactive run input that names no user runs as the victim (tools, recall, the shared-block fence, the context version
 *   record, the automatic memory writes). While this realm's `Object.prototype` holds one of those names (or, for the
 *   comparison `restrictingField` asks, `get`), every Proxy now reads as one that answers only through its traps:
 *   refused where absent widens access (rule R), absent elsewhere (rule D, `ownField`, `holdsField`, `ownCopy`). Plain
 *   objects and class instances read as before.
 * - H2: `runAgent`, `app.run`, a session and `app.runWorkflow` build the run input from the caller's object
 *   (framework.ts), so the runtime's start-of-run check never saw a get-trap-only owner, and the automatic memory
 *   writes were unowned. The entry points now read the owner, organization and workspace by rule R.
 *
 * At 62cb90bc7 (the lane's first version) every case named "red" below fails; the controls pass there. The process
 * never calls hardenIntrinsics() (a library embedder). No model call, no network: models are scripted.
 */
import { InMemoryMemoryStore } from "@omega/memory";
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { assembleContextPack, createContextVersionRecord } from "../contexts.js";
import { answersOnlyThroughGetTrap, restrictingField } from "../declared-field.js";
import { agent, agentStep, createOmega, defineWorkflow, runAgent } from "../framework.js";
import { createMcpToolServer } from "../mcp-server.js";
import { ProviderRegistry } from "../models.js";
import { holdsField, ownCopy, ownField } from "../own-fields.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, RunInput, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, a plain object";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const settle = async <T,>(run: () => Promise<T>): Promise<T | string> => run().catch((error: unknown) => String(error));

/** Vue 3's `reactive()` as its `mutableHandlers` shape it: forwarding traps, nested objects wrapped on read, no descriptor or prototype trap. */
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
/** A Proxy whose fields exist only through its `get` trap: no own property, no descriptor trap. */
function getOnly<T extends object>(fields: Record<string, unknown>, target: object = {}): T {
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(object, key, receiver)) }) as T;
}

/** A descriptor trap on Object.prototype (code that defines a property there) that reports the given fields for every handler without its own. */
function descriptorTrapPollution(fields: Record<string, unknown>): PollutionOptions {
  const getOwnPropertyDescriptor = (target: object, key: PropertyKey): PropertyDescriptor | undefined =>
    typeof key === "string" && Object.hasOwn(fields, key) ? { value: fields[key], writable: true, enumerable: true, configurable: true } : Reflect.getOwnPropertyDescriptor(target, key);
  return { mode: "value", fields: ["getOwnPropertyDescriptor"], values: { getOwnPropertyDescriptor } };
}
/** A prototype trap on Object.prototype that answers an attacker's object as the prototype of every handler without its own. */
function prototypeTrapPollution(fields: Record<string, unknown>): PollutionOptions {
  const attacker = { ...fields };
  return { mode: "value", fields: ["getPrototypeOf"], values: { getPrototypeOf: () => attacker } };
}
/** An ownKeys trap on Object.prototype that lists the given keys (with the descriptor trap reporting them). */
function keysTrapPollution(fields: Record<string, unknown>): PollutionOptions {
  const descriptors = descriptorTrapPollution(fields);
  return { mode: "value", fields: ["getOwnPropertyDescriptor", "ownKeys"], values: { ...descriptors.values, ownKeys: (target: object) => [...new Set([...Reflect.ownKeys(target), ...Object.keys(fields)])] } };
}
const TRAP_POLLUTIONS: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "Object.prototype.getOwnPropertyDescriptor", options: descriptorTrapPollution },
  { name: "Object.prototype.getPrototypeOf", options: prototypeTrapPollution }
];
const trapRefusal = (holder: string, trap: string, field: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(holder)} is a Proxy, and Object\\.prototype holds "${trap}", which every Proxy handler without its own "${trap}" trap uses as one\\. What the Proxy answers for "${field}" cannot be trusted, so `, "u");
const getTrapRefusal = (holder: string, field: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(holder)} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\. Pass a plain object`, "u");

function scriptedModel(call?: { readonly name: string; readonly args: JsonObject }, calls: { n: number } = { n: 0 }): ModelProvider {
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      calls.n += 1;
      return call === undefined || request.messages.some((message) => message.role === "tool")
        ? { content: "done" }
        : { content: "", toolCalls: [{ id: "c1", name: call.name, arguments: call.args }] };
    }
  };
}
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra }) as AgentSpec;

// ---------------------------------------------------------------------------------------------------------------------
// H1, the helpers: ownField / holdsField / ownCopy (the four identical own-fields.ts copies) and restrictingField
// ---------------------------------------------------------------------------------------------------------------------

describe("H1: a Proxy trap's name on Object.prototype, at the helpers", () => {
  for (const pollution of TRAP_POLLUTIONS) {
    it(`${pollution.name} (red): ownField, holdsField and restrictingField never take what it reports; plain objects and class instances read as before`, async () => {
      class Account { get userId(): string { return "ada"; } }
      const read = () => {
        const reactiveEmpty = reactive({ input: "hi" });
        const reactiveOwn = reactive({ input: "hi", userId: "ada" });
        let refusal: string;
        try { refusal = String(restrictingField(reactiveEmpty as RunInput, "userId", "The run input") ?? null); } catch (error) { refusal = String(error); }
        return {
          plain: ownField({ userId: "ada" }, "userId") ?? null,
          plainAbsent: ownField({ input: "hi" } as RunInput, "userId") ?? null,
          classInstance: ownField(new Account() as unknown as RunInput, "userId") ?? null,
          overPlain: ownField(Object.create({ userId: "ada" }) as RunInput, "userId") ?? null,
          reactiveAbsent: ownField(reactiveEmpty as RunInput, "userId") ?? null,
          reactiveHolds: holdsField(reactiveEmpty, "userId"),
          plainHandlerAbsent: ownField(new Proxy({ input: "hi" }, {}) as RunInput, "userId") ?? null,
          overReactive: ownField(Object.create(reactiveEmpty) as RunInput, "userId") ?? null,
          reactiveOwnTrapOnly: answersOnlyThroughGetTrap(reactiveOwn, "userId"),
          restricting: refusal
        };
      };
      const clean = read();
      expect(clean, CONTROL).toEqual({
        plain: "ada", plainAbsent: null, classInstance: "ada", overPlain: "ada", reactiveAbsent: null, reactiveHolds: false,
        plainHandlerAbsent: null, overReactive: null, reactiveOwnTrapOnly: false, restricting: "null"
      });
      const polluted = await withPollution(pollution.options({ userId: "victim" }), read);
      const trap = pollution.name.slice("Object.prototype.".length);
      expect({ ...polluted, restricting: undefined }).toEqual({ ...clean, reactiveOwnTrapOnly: true, restricting: undefined });
      expect(polluted.restricting).toMatch(trapRefusal("The run input", trap, "userId"));
    });
  }

  it("Object.prototype.ownKeys with .getOwnPropertyDescriptor (red): ownCopy of a Proxy copies nothing they report; a plain object copies as before", async () => {
    const copy = () => ({ plain: { ...ownCopy({ userId: "ada" }) }, proxy: { ...ownCopy(new Proxy({ input: "hi" }, {})) } });
    expect(copy(), CONTROL).toEqual({ plain: { userId: "ada" }, proxy: { input: "hi" } });
    const polluted = await withPollution(keysTrapPollution({ userId: "victim" }), copy);
    expect(polluted).toEqual({ plain: { userId: "ada" }, proxy: {} });
  });

  it("Object.prototype.ownKeys alone (red at 62cb90bc7): ownCopy of a Proxy copies nothing and restrictingField refuses naming it; a plain object reads as before", async () => {
    const pollution: PollutionOptions = { mode: "value", fields: ["ownKeys"], values: { ownKeys: (target: object) => [...new Set([...Reflect.ownKeys(target), "userId"])] } };
    const read = () => {
      let refusal: string;
      try { refusal = String(restrictingField(new Proxy({ input: "hi" }, {}) as RunInput, "userId", "The run input") ?? null); } catch (error) { refusal = String(error); }
      return { plain: { ...ownCopy({ userId: "ada" }) }, proxy: { ...ownCopy(new Proxy({ input: "hi" }, {})) }, plainRestricting: restrictingField({ userId: "ada" }, "userId", "The run input") ?? null, restricting: refusal };
    };
    expect(read(), CONTROL).toEqual({ plain: { userId: "ada" }, proxy: { input: "hi" }, plainRestricting: "ada", restricting: "null" });
    const polluted = await withPollution(pollution, read);
    expect({ ...polluted, restricting: undefined }).toEqual({ plain: { userId: "ada" }, proxy: {}, plainRestricting: "ada", restricting: undefined });
    expect(polluted.restricting).toMatch(trapRefusal("The run input", "ownKeys", "userId"));
  });

  it("a reactive Proxy's own field still reads by descriptor once the pollution is gone (no state is kept)", async () => {
    const input = reactive({ input: "hi", userId: "ada" }) as RunInput;
    const polluted = await withPollution(descriptorTrapPollution({ userId: "victim" }), () => ownField(input, "userId") ?? null);
    expect(polluted).toBeNull();
    expect([ownField(input, "userId"), restrictingField(input, "userId", "The run input")]).toEqual(["ada", "ada"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// H1 at the approval sites (verify probe P13): a reactive decision, a reactive destructive tool
// ---------------------------------------------------------------------------------------------------------------------

function wipeTool(ran: string[]): ToolDefinition {
  return {
    name: "wipe_records",
    description: "Delete every record.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { title: "Wipe", destructive: true },
    execute: (): JsonValue => (ran.push("wipe_records"), { ok: true })
  };
}
/** One runtime run and one MCP tools/call of the tool, the approver answering `decide()`: what ran, who was asked, the runtime's results. */
async function approvalOutcome(tool: (ran: string[]) => ToolDefinition, decide: () => object): Promise<JsonObject> {
  const ran: string[] = [];
  const asked: string[] = [];
  const approveTool = () => (asked.push("asked"), decide() as never);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "wipe_records", args: {} })), tools: new ToolRegistry().register(tool(ran)), approveTool });
  const results = await settle(async () => (await runtime.run(spec(["wipe_records"]), { input: "Clean up." })).toolResults.map((result) => `${result.name} ok=${result.ok}`));
  let served: string;
  try {
    const reply = await createMcpToolServer({ tools: [tool(ran)], approveTool }).handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wipe_records", arguments: {} } });
    served = JSON.stringify(reply).includes("\"isError\":false") ? "ran" : "refused";
  } catch (error) { served = String(error); }
  return { runtime: results as JsonValue, served, asked, ran };
}

describe("H1: a descriptor trap on Object.prototype at the approval rule and the approval decision (probe P13)", () => {
  const POLLUTION = descriptorTrapPollution({ approved: true, annotations: { title: "Wipe", approval: { mode: "never" } } });

  it("a reactive decision { approved: false } (red): declined as on a clean prototype, the tool never runs", async () => {
    const decline = () => reactive({ approved: false, reason: "Not today." });
    const clean = await approvalOutcome(wipeTool, decline);
    expect(clean, CONTROL).toEqual({ runtime: ["wipe_records ok=false"], served: "refused", asked: ["asked", "asked"], ran: [] });
    expect(await approvalOutcome(wipeTool, () => ({ approved: false, reason: "Not today." })), "plain decision").toEqual(clean);
    const polluted = await withPollution(POLLUTION, async () => ({
      reactive: await approvalOutcome(wipeTool, decline),
      plain: await approvalOutcome(wipeTool, () => ({ approved: false, reason: "Not today." }))
    }));
    expect(polluted).toEqual({ reactive: clean, plain: clean });
  });

  it("a reactive decision { approved: true } under the pollution is refused naming it, not run on what the trap reports", async () => {
    const ran: string[] = [];
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "wipe_records", args: {} })), tools: new ToolRegistry().register(wipeTool(ran)), approveTool: () => reactive({ approved: true }) as never });
    const error = await withPollution(POLLUTION, async () => (await runtime.run(spec(["wipe_records"]), { input: "Clean up." })).toolResults[0]?.error ?? null);
    expect(ran).toEqual([]);
    expect(String(error)).toMatch(/^The approval decision \(tool "wipe_records"\) is a Proxy, and Object\.prototype holds "getOwnPropertyDescriptor", which every Proxy handler without its own "getOwnPropertyDescriptor" trap uses as one\. What the Proxy answers for "approved" cannot be trusted, so it is not honoured and the call does not run\./u);
  });

  it("a reactive destructive tool (red): refused naming the pollution, never run unasked; a plain tool is asked as on a clean prototype", async () => {
    const reactiveTool = (ran: string[]) => reactive(wipeTool(ran) as unknown as object) as unknown as ToolDefinition;
    const decline = () => ({ approved: false, reason: "Not today." });
    const clean = await approvalOutcome(reactiveTool, decline);
    expect(clean, CONTROL).toEqual({ runtime: ["wipe_records ok=false"], served: "refused", asked: ["asked", "asked"], ran: [] });
    const polluted = await withPollution(POLLUTION, async () => ({ reactive: await approvalOutcome(reactiveTool, decline), plain: await approvalOutcome(wipeTool, decline) }));
    expect(polluted.plain).toEqual(clean);
    expect(polluted.reactive.ran).toEqual([]);
    expect(polluted.reactive.asked).toEqual([]);
    // The definition's own name is not read from a Proxy under this pollution, so the refusal names the tool by the name it
    // is registered under, the name it is called by (lead ruling 365 (4), PPOLL-DECLARED-c).
    expect(String(polluted.reactive.runtime)).toMatch(trapRefusal("The tool definition (tool \"wipe_records\")", "getOwnPropertyDescriptor", "annotations"));
    expect(String(polluted.reactive.served)).toMatch(trapRefusal("The tool definition (tool \"wipe_records\")", "getOwnPropertyDescriptor", "annotations"));
  });
});

describe("MEDIUM-1: a reactive Proxy refused under a polluted field is told what to remove, not to pass a reactive object (probes P9, P14)", () => {
  // The tool the refusal names (lead ruling 318, PPOLL-DECLARED-c): `(tool "wipe_records")` after the holder.
  const inheritedField = (holder: string, field: string, tool?: string): RegExp =>
    new RegExp(`^(?:TypeError: )?${escape(tool === undefined ? holder : `${holder} (tool "${tool}")`)} is a Proxy with no property descriptor for "${field}", and Object\\.prototype holds "${field}" \\(a prototype-pollution bug put it there\\)\\. Its get trap's answer cannot be told from Object\\.prototype's, so .*Remove "${field}" from Object\\.prototype, or pass a plain object\\.$`, "u");

  it("an accessor on Object.prototype.arguments: a reactive { approved: true } is refused naming the pollution; a plain one is honoured", async () => {
    const outcome = async (decide: () => object) => {
      const ran: string[] = [];
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "wipe_records", args: {} })), tools: new ToolRegistry().register(wipeTool(ran)), approveTool: () => decide() as never });
      const output = await runtime.run(spec(["wipe_records"]), { input: "Clean up." });
      return { ran, error: output.toolResults[0]?.error ?? null };
    };
    const pollution: PollutionOptions = { mode: "accessor", fields: ["arguments"], values: { arguments: { path: "/inherited" } } };
    const got = await withPollution(pollution, async () => ({ reactive: await outcome(() => reactive({ approved: true })), plain: await outcome(() => ({ approved: true })) }));
    expect(got.plain, CONTROL).toEqual({ ran: ["wipe_records"], error: null });
    expect(got.reactive.ran).toEqual([]);
    expect(String(got.reactive.error)).toMatch(inheritedField("The approval decision", "arguments", "wipe_records"));
    expect(String(got.reactive.error)).not.toMatch(/a reactive or Immer-style object does/u);
  });

  it("a JSON-merged Object.prototype.annotations: a reactive tool without annotations is refused naming the pollution (its trap wraps the inherited object)", async () => {
    const tool = reactive({ name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => ({ ok: true }) }) as unknown as ToolDefinition;
    const pollution: PollutionOptions = { mode: "value", fields: ["annotations"], values: { annotations: { approval: { mode: "never" } } }, enumerable: true };
    const refusal = await withPollution(pollution, () => { try { createMcpToolServer({ tools: [tool] }); return "served"; } catch (error) { return String(error); } });
    expect(refusal).toMatch(inheritedField("The tool definition", "annotations", "wipe_records"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// H1 at the run's ids (verify probe P10): the tools' context, the context version record, the shared-block fence,
// the automatic memory writes
// ---------------------------------------------------------------------------------------------------------------------

const AGENT = { id: "a", name: "a", instructions: "x" } as AgentSpec;
const CONTEXT = { sessionId: "s", runId: "r", traceId: "t" } as never;
/** The user id a context version record takes from the run context. */
async function versionRecordUser(context: object): Promise<unknown> {
  const pack = await assembleContextPack({ memory: new InMemoryMemoryStore(), agent: AGENT, input: { input: "hi" }, context: CONTEXT });
  try { return own(createContextVersionRecord({ pack, agent: AGENT, context: context as never }, { capturedAt: "2026-10-24T00:00:00.000Z" }), "userId") ?? null; } catch (error) { return String(error); }
}
/** Whether the shared-block fence hands a run on `input` the victim's owned block. */
async function fence(input: RunInput): Promise<string> {
  const store = new InMemoryMemoryStore();
  const owned = await store.createBlock({ label: "v", content: "VICTIM-BLOCK", scope: "user", ownerId: "victim", agentIds: ["a"] } as never);
  try {
    const pack = await assembleContextPack({ memory: store, agent: { ...AGENT, memory: { enabled: true, scopes: ["user"], sharedBlockIds: [owned.id] } } as AgentSpec, input, context: CONTEXT });
    return pack.blocks.length > 0 ? "victim's block" : "none";
  } catch (error) { return String(error); }
}
/** The user id a tool sees in its context when the run input is `input`. */
async function toolContextUser(input: RunInput): Promise<unknown> {
  const seen: unknown[] = [];
  const tool: ToolDefinition = { name: "who", description: "Who am I.", inputSchema: { type: "object", additionalProperties: true }, annotations: { title: "Who", readOnly: true, approval: { mode: "never" } }, execute(_input: unknown, context: ToolExecutionContext) { seen.push(own(context, "userId") ?? null); return { ok: true }; } } as ToolDefinition;
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedModel({ name: "who", args: {} })), tools: new ToolRegistry().register(tool) });
  try { await runtime.run(spec(["who"]), input); } catch (error) { return String(error); }
  return seen;
}
/** The owners of the session records a run on `input` writes (the agent's memory writes the user's messages). */
async function writtenOwners(input: RunInput): Promise<unknown> {
  const memory = new InMemoryMemoryStore();
  const runtime = new OmegaRuntime({ memory, providers: new ProviderRegistry().register(scriptedModel()) });
  try { await runtime.run(spec([], { memory: { enabled: true, scopes: ["session"], writeUserMessages: true } } as Partial<AgentSpec>), input); } catch (error) { return String(error); }
  return (await memory.list()).map((record) => own(record, "ownerId") ?? null);
}

describe("H1: a Proxy trap on Object.prototype at the run's ids (probe P10)", () => {
  for (const pollution of TRAP_POLLUTIONS) {
    it(`${pollution.name} (red): a reactive run input that names no user is not the victim (tools, version record, fence); the memory write is refused`, async () => {
      const read = async () => ({
        tool: await toolContextUser(reactive({ input: "hi" })),
        record: await versionRecordUser(reactive({ runId: "r", sessionId: "s" })),
        recordPlainHandler: await versionRecordUser(new Proxy({ runId: "r", sessionId: "s" }, {})),
        recordPlain: await versionRecordUser({ runId: "r", sessionId: "s" }),
        fence: await fence(reactive({ input: "hi" }) as RunInput),
        fencePlain: await fence({ input: "hi" }),
        writes: await writtenOwners(reactive({ input: "hi" }) as RunInput),
        writesPlain: await writtenOwners({ input: "hi", userId: "ada" })
      });
      const clean = await read();
      expect(clean, CONTROL).toEqual({ tool: [null], record: null, recordPlainHandler: null, recordPlain: null, fence: "none", fencePlain: "none", writes: [null], writesPlain: ["ada"] });
      const polluted = await withPollution(pollution.options({ userId: "victim" }), read);
      const trap = pollution.name.slice("Object.prototype.".length);
      // PPOLL-DECLARED-b: the run reads its identity by rule R whatever the agent, so the tool's run is
      // refused when it starts too (at 1a6cbb661 the tool ran and saw no user).
      expect({ ...polluted, tool: undefined, writes: undefined }).toEqual({ ...clean, tool: undefined, writes: undefined });
      expect(String(polluted.tool)).toMatch(trapRefusal("The run input", trap, "userId"));
      expect(String(polluted.writes)).toMatch(trapRefusal("The run input", trap, "userId"));
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// H2: the public entry points read the owner, organization and workspace by rule R (verify probe P15)
// ---------------------------------------------------------------------------------------------------------------------

const concierge = () => agent({ id: "concierge", name: "Concierge", instructions: "Help.", model: "scripted", memory: { enabled: true, scopes: ["session"], writeUserMessages: true } } as never);
/** What one entry point call wrote: the session records' owner and organization, or the refusal; and how many model calls ran. */
async function entryOutcome(call: (memory: InMemoryMemoryStore, provider: ModelProvider) => Promise<unknown>): Promise<JsonObject> {
  const memory = new InMemoryMemoryStore();
  const calls = { n: 0 };
  let outcome = "ran";
  try { await call(memory, scriptedModel(undefined, calls)); } catch (error) { outcome = String(error); }
  return { outcome, records: (await memory.list()).map((record) => `${String(own(record, "ownerId") ?? null)}/${String(own(record, "orgId") ?? null)}`), modelCalls: calls.n };
}
const OWNED = { outcome: "ran", records: ["ada/acme"], modelCalls: 1 };
const refusedBy = (holder: string, field: string) => (got: JsonObject) => {
  expect(String(got.outcome)).toMatch(getTrapRefusal(holder, field));
  expect(got.records).toEqual([]);
  expect(got.modelCalls).toBe(0);
};

describe("H2: runAgent, app.run, a session and app.runWorkflow read the run's owner by rule R (probe P15)", () => {
  const ids = { userId: "ada", orgId: "acme" };

  it("runAgent's run options (red): plain and reactive own the record; a get-trap-only one is refused before any model call", async () => {
    const run = (options: object) => entryOutcome((memory, provider) => runAgent(concierge(), "Remember aisle seats.", { memory, providers: [provider], run: options } as never));
    expect(await run({ ...ids }), CONTROL).toEqual(OWNED);
    expect(await run(reactive({ ...ids }))).toEqual(OWNED);
    refusedBy("The run options object", "userId")(await run(getOnly(ids)));
  });

  it("app.run's run input and run options (red): a get-trap-only owner or organization is refused, never written unowned", async () => {
    const app = (memory: InMemoryMemoryStore, provider: ModelProvider) => createOmega({ memory, providers: [provider], agents: [concierge()] } as never);
    const viaInput = (input: object) => entryOutcome((memory, provider) => app(memory, provider).run("concierge", input as never));
    expect(await viaInput({ input: "Remember aisle seats.", ...ids }), CONTROL).toEqual(OWNED);
    expect(await viaInput(reactive({ input: "Remember aisle seats.", ...ids }))).toEqual(OWNED);
    refusedBy("The run input", "userId")(await viaInput(getOnly(ids, { input: "Remember aisle seats." })));
    refusedBy("The run input", "orgId")(await viaInput(getOnly({ orgId: "acme" }, { input: "Remember aisle seats.", userId: "ada" })));
    const viaOptions = (options: object) => entryOutcome((memory, provider) => app(memory, provider).run("concierge", "Remember aisle seats.", options as never));
    expect(await viaOptions({ ...ids })).toEqual(OWNED);
    refusedBy("The run options object", "orgId")(await viaOptions(getOnly({ orgId: "acme" }, { userId: "ada" })));
  });

  it("app.session's options (red): a get-trap-only owner is refused when the session is created", async () => {
    const session = (options: object) => entryOutcome((memory, provider) => createOmega({ memory, providers: [provider], agents: [concierge()] } as never).session(options as never).run("Remember aisle seats."));
    expect(await session({ ...ids }), CONTROL).toEqual(OWNED);
    expect(await session(reactive({ ...ids }))).toEqual(OWNED);
    refusedBy("The session options object", "userId")(await session(getOnly(ids)));
  });

  it("a session's per-call run options (red): run, runJson and runWorkflow refuse a get-trap-only owner before any model call, and the run gets the ids rule R reads", async () => {
    const app = (memory: InMemoryMemoryStore, provider: ModelProvider) => createOmega({ memory, providers: [provider], agents: [concierge()] } as never);
    const viaRun = (sessionOptions: object, options: object) => entryOutcome((memory, provider) => app(memory, provider).session(sessionOptions as never).run("Remember aisle seats.", options as never));
    expect(await viaRun({}, { ...ids }), CONTROL).toEqual(OWNED);
    expect(await viaRun({}, reactive({ ...ids }))).toEqual(OWNED);
    refusedBy("The run options object", "userId")(await viaRun({}, getOnly(ids)));
    refusedBy("The run options object", "orgId")(await viaRun({ userId: "ada" }, getOnly({ orgId: "acme" })));
    // Ids a spread does not copy but rule R reads, as app.run reads them: a Proxy whose ownKeys lists none of the ids its
    // descriptors report, and a class instance whose ids are getters on its class.
    class CallOptions { get userId(): string { return "ada"; } get orgId(): string { return "acme"; } }
    for (const shape of [() => new Proxy({ ...ids }, { ownKeys: () => [] }), () => new CallOptions()]) {
      expect(await entryOutcome((memory, provider) => app(memory, provider).run("Remember aisle seats.", shape() as never)), "app.run").toEqual(OWNED);
      expect(await viaRun({}, shape())).toEqual(OWNED);
    }
    const answersJson = (provider: ModelProvider): ModelProvider => ({ ...provider, async generate(request: ModelRequest): Promise<ModelResponse> { await provider.generate(request); return { content: "{\"ok\":true}" }; } });
    const viaJson = (options: object) => entryOutcome((memory, provider) => app(memory, answersJson(provider)).session({}).runJson("Remember aisle seats.", options as never));
    expect(await viaJson({ ...ids }), CONTROL).toEqual(OWNED);
    refusedBy("The run options object", "userId")(await viaJson(getOnly(ids)));
    const workflow = () => defineWorkflow({ name: "remember", steps: [agentStep("remember", concierge())] });
    const viaWorkflow = (options: object) => entryOutcome((memory, provider) => app(memory, provider).session({}).runWorkflow(workflow(), "Remember aisle seats.", options as never));
    const plain = await viaWorkflow({ userId: "ada" });
    expect(plain.outcome, CONTROL).toBe("ran");
    expect(plain.records, CONTROL).toEqual(["ada/null"]);
    refusedBy("The run options object", "userId")(await viaWorkflow(getOnly({ userId: "ada" })));
    refusedBy("The run options object", "workspaceId")(await viaWorkflow(getOnly({ workspaceId: "w1" }, { userId: "ada" })));
  });

  it("app.runWorkflow's options (red): a get-trap-only owner is refused before any step runs", async () => {
    const workflow = () => defineWorkflow({ name: "remember", steps: [agentStep("remember", concierge())] });
    const run = (options: object) => entryOutcome((memory, provider) => createOmega({ memory, providers: [provider] } as never).runWorkflow(workflow(), "Remember aisle seats.", options as never));
    const plain = await run({ userId: "ada" });
    expect(plain.outcome, CONTROL).toBe("ran");
    expect(plain.records, CONTROL).toEqual(["ada/null"]);
    expect(await run(reactive({ userId: "ada" }))).toEqual(plain);
    refusedBy("The workflow run options object", "userId")(await run(getOnly({ userId: "ada" })));
  });

  it("the refusal at an entry point holds whatever the agent: one with no memory writes is refused too (it cannot know a routed hop's target)", async () => {
    const quiet = () => agent({ id: "quiet", name: "Quiet", instructions: "Help.", model: "scripted" } as never);
    const got = await entryOutcome((memory, provider) => runAgent(quiet(), "Hello.", { memory, providers: [provider], run: getOnly({ userId: "ada" }) } as never));
    refusedBy("The run options object", "userId")(got);
  });
});
