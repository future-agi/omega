/**
 * PPOLL-DECLARED-c (lead ruling 318, on PPOLL-DECLARED-b 72a6f0b507; ruling 249: an approval, and a write, can only
 * narrow). In a process that never calls hardenIntrinsics() (a library embedder):
 *
 * - (Q3) The memory writers refuse a record whose tenancy id their own-field copy would drop. createMemoryRecord, every
 *   shipped store's put (InMemoryMemoryStore and FileMemoryStore in single-org and multi-tenant mode, core's
 *   SqliteMemoryStore and PgVectorMemoryStore with a recording client here; every other backend's put is the same
 *   `createMemoryRecord(memoryCallerRecord(record, tenancy))` line) and context.remember called by a tool (in an
 *   OmegaRuntime run, a workflow tool step and an MCP server tool, each into InMemoryMemoryStore and into a store that
 *   keeps what it is handed) copied a record with `{ ...record }`, or handed it on as given. That copy leaves out an `ownerId`, `orgId` or `workspaceId` only a Proxy's get trap answers, and
 *   one a transparent Proxy answers from a polluted Object.prototype, so at 72a6f0b507 the record was stored unowned
 *   (null/acme/null) or org-less (ada/null/null), wider than it said (the repair check's probe zz-r1rv-probe). Here it is
 *   refused with the TypeError that names the record (and, from context.remember, the tool) and the field, and nothing is
 *   stored. The copy takes the ids as restrictingOwnField reads them (declared-copy.ts): an id the record lacks while its
 *   class's prototype (a getter) or an Object.create base holds it is refused too, and that getter never runs (lead
 *   ruling 365 (1): no own id means no id; at 455def90cf it was kept and the getter ran), and a Proxy whose get trap
 *   answers other ids than its descriptors stores the descriptors'. Controls: plain objects, class instances whose ids are own data properties and a reactive Proxy
 *   store exactly as at 72a6f0b507; a record with no id (a session record with no owner) is stored with none, also under
 *   a polluted Object.prototype that holds one. A store that does not call createMemoryRecord is handed, from
 *   context.remember, the record itself when it is no Proxy and holds its ids as own data properties (its class's
 *   prototype getters included, as at 72a6f0b507; verify HIGH-2), and the declared copy otherwise: a record with a
 *   Proxy among its prototypes is never handed on as it is, and an own accessor id is read once (re-check MEDIUM-1).
 * - (Q1) A rule-R refusal names the tool, when one is known, and the field, never a value: the runtime's and the MCP
 *   server's approval readers (the tool definition, its annotations and approval policy), an approval decision,
 *   memory_remember and memory_search, a workflow's tool step and context.remember (`(tool "wipe_records")` after the
 *   holder). Without a tool the text is as before. A definition whose name only its get trap answers is named by the one
 *   name it is registered under, the name it is called by (lead ruling 365 (4); at 455def90cf it named none), never by
 *   another tool that shares its annotations object (verify HIGH-3); one registered under two names, never registered, or
 *   served by a custom LiveToolSource (which records no name) names none, and the refusal still stands (lead ruling 408 D Q2).
 *   One a ToolRegistry recorded under one name and a custom LiveToolSource serves under another names none either, never
 *   the recorded name (lead ruling 435 (d); at 52bef0649e the annotations reader and the approval decision gave it), nor
 *   one served as its recorded name and then under another, on that call (lead ruling 489 (3); mutant D3 named it).
 * - (Q4) A managed-sandbox tenant id whose absence means the default tenant (`local`) is read by restrictingField's
 *   rule: the registry, meter, service intent and SQLite state store options, the runtime's deps and state store, a
 *   record's tenant, a record built from fields or a previous record, a snapshot's capture input, its restore identity
 *   and manifest, and LayeredMemory's shared-layer check and promotion provenance. At 72a6f0b507 one only a Proxy's get
 *   trap answered put the caller in the default tenant (a shared layer of no tenant admitted it); here it is refused.
 *
 * No model call, no network: models are scripted, and the pgvector store's client records statements.
 */
import { FileMemoryStore, InMemoryMemoryStore, PgVectorMemoryStore, createMemoryRecord, type MemoryRecord, type MemoryStore } from "@omega/memory";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withPollution, withPollutionSync, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { settleApprovalDecision } from "../approval-arguments.js";
import { getTrapOnlyRefusal, restrictingField } from "../declared-field.js";
import { createArtifactFs } from "../harness-os-artifact-fs.js";
import { createLocalSandboxProvider } from "../harness-os-sandbox.js";
import {
  captureSnapshot,
  commitSnapshotManifest,
  createManagedSandbox,
  createManagedSandboxMeterStore,
  createManagedSandboxRegistry,
  createManagedSandboxSqliteStateStore,
  createManagedServiceIntentRegistry,
  managedSandboxRecordTenantId,
  restoreSnapshotFiles
} from "../harness-os/managed-sandbox/index.js";
import { buildRecord, withState } from "../harness-os/managed-sandbox/record-support.js";
import { createMcpToolServer } from "../mcp-server.js";
import { LiveToolRegistry, type LiveToolSource } from "../live-tool-registry.js";
import { createLayeredMemory } from "../memory-layers.js";
import { memoryTools } from "../memory-tools.js";
import { ProviderRegistry } from "../models.js";
import { OmegaRuntime } from "../runtime.js";
import { SqliteMemoryStore } from "../sqlite.js";
import { toolMemoryRecord } from "../tool-memory-record.js";
import { createReversibleToolRegistry } from "../tool-self-extension.js";
import { runWithScopedTools } from "../tool-scope.js";
import { ToolRegistry } from "../tools.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "../workflow.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolDefinition, ToolExecutionContext } from "../types.js";

const CONTROL = "control, a clean Object.prototype";
const own = (value: object, field: string): unknown => (Object.hasOwn(value, field) ? (value as Record<string, unknown>)[field] : undefined);
const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** The holder a refusal names, with the tool when one is known (lead ruling 318, Q1). */
const named = (holder: string, tool?: string): string => (tool === undefined ? holder : `${holder} (tool "${tool}")`);
const getTrapRefusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(named(holder, tool))} is a Proxy that answers "${field}" only through its get trap, with no property descriptor behind it, so Omega refuses it rather than read the field as absent, which here would widen access\\. Pass a plain object`, "u");
const inheritedRefusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(named(holder, tool))} is a Proxy with no property descriptor for "${field}", and Object\\.prototype holds "${field}" \\(a prototype-pollution bug put it there\\)\\. Its get trap's answer cannot be told from Object\\.prototype's, so Omega refuses it rather than read the field as absent, which here would widen access\\. Remove "${field}" from Object\\.prototype, or pass a plain object\\.$`, "u");

const prototypeRefusal = (holder: string, field: string, tool?: string): RegExp =>
  new RegExp(`^(?:TypeError: )?${escape(named(holder, tool))} holds "${field}" only through its prototype \\(a class's prototype or an Object\\.create base\\), not as its own property, so Omega refuses it and runs no getter\\. Pass an object that holds "${field}" as its own property`, "u");

const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

/** Vue 3's `reactive()` as its `mutableHandlers` shape it: forwarding traps, no descriptor trap. */
function reactive<T extends object>(target: T): T {
  return new Proxy(target, {
    get: (object, key, receiver) => Reflect.get(object, key, receiver),
    has: (object, key) => Reflect.has(object, key),
    ownKeys: (object) => Reflect.ownKeys(object)
  });
}
/** A Proxy whose `fields` exist only through its `get` trap: no own property, no descriptor trap. */
function getOnly<T extends object>(fields: Record<string, unknown>, target: object = {}): T {
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(fields, key) ? fields[key] : Reflect.get(object, key, receiver)) }) as T;
}
/** A Proxy whose descriptors hold `target`'s ids while its `get` trap answers `trap`'s. */
function twoValued<T extends object>(target: T, trap: Record<string, unknown>): T {
  return new Proxy(target, { get: (object, key, receiver) => (typeof key === "string" && Object.hasOwn(trap, key) ? trap[key] : Reflect.get(object, key, receiver)) });
}
/** A class instance (an ORM or protobuf model) whose `ids` are getters on its prototype and whose other fields are its own; `runs` counts the getters' runs. */
function withPrototypeGetters<T extends object>(fields: Record<string, unknown>, ids: Record<string, unknown>, runs: { count: number } = { count: 0 }): T {
  class Model { constructor() { Object.assign(this, fields); } }
  for (const [key, value] of Object.entries(ids)) Object.defineProperty(Model.prototype, key, { get: () => { runs.count++; return value; }, enumerable: false, configurable: true });
  return new Model() as T;
}
/** A class instance whose fields, ids included, are own data properties its constructor sets. */
function withOwnFields<T extends object>(fields: Record<string, unknown>): T {
  class Model { constructor() { Object.assign(this, fields); } }
  return new Model() as T;
}

type Ids = string;
/** A stored record's owner/organization/workspace, as `ada/acme/null`. */
const idsOf = (record: object): Ids => ["ownerId", "orgId", "workspaceId"].map((field) => String(own(record, field) ?? null)).join("/");
const FACT = { content: "Ada prefers aisle seats.", tags: ["preference"], importance: 0.5 };
const SESSION = { scope: "session", sessionId: "s-1", ...FACT };

// ---------------------------------------------------------------------------------------------------------------------
// (Q3) every writer
// ---------------------------------------------------------------------------------------------------------------------

interface Outcome { readonly stored: Ids[]; readonly refused?: string }
interface Writer { readonly name: string; readonly multiTenant?: boolean; write(record: object): Promise<Outcome> }

const tmp = (prefix: string): string => mkdtempSync(path.join(os.tmpdir(), prefix));
async function attempt(put: () => Promise<unknown> | unknown, list: () => Promise<readonly object[]> | readonly object[]): Promise<Outcome> {
  let refused: string | undefined;
  try { await put(); } catch (error) { refused = String(error); }
  return { stored: (await list()).map(idsOf), ...(refused === undefined ? {} : { refused }) };
}
function recordingClient(): { readonly inserts: object[]; readonly client: { query(sql: string, payload?: unknown): Promise<unknown> } } {
  const inserts: object[] = [];
  return { inserts, client: { async query(sql: string, payload?: unknown) { if (/INSERT INTO \S+_records/u.test(sql)) inserts.push(payload as object); return undefined; } } };
}
const scriptedCall = (name: string, args: JsonObject = {}): ModelProvider => ({
  id: "scripted",
  supports: ["text"],
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return request.messages.some((message) => message.role === "tool") ? { content: "done" } : { content: "", toolCalls: [{ id: "c1", name, arguments: args }] };
  }
});
const spec = (tools: readonly string[], extra: Partial<AgentSpec> = {}): AgentSpec => ({ id: "operator", name: "Operator", instructions: "Act.", model: "scripted", tools: [...tools], sandbox: { mode: "none" }, ...extra }) as AgentSpec;

/** A run whose tool `save_note` hands `record` to `context.remember`; `store` is the runtime's memory. */
async function rememberThroughTool(record: object, store: MemoryStore, list: () => Promise<readonly object[]>, memoryWriteGate?: false, sourceTimestampsOff?: true): Promise<Outcome> {
  const tool: ToolDefinition = {
    name: "save_note",
    description: "Save a note.",
    inputSchema: { type: "object", additionalProperties: true },
    async execute(_input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> { await context.remember(record as never); return { ok: true }; }
  } as unknown as ToolDefinition;
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("save_note")), tools: new ToolRegistry().register(tool), memory: store, ...(memoryWriteGate === false ? { memoryWriteGate } : {}) } as never);
  // W-ON-1: sourceTimestamps defaults ON and stamps a copy of the record; identity checks pin the opt-out with an own data false.
  const agent = sourceTimestampsOff === true ? spec(["save_note"], { memory: { enabled: false, scopes: [], sourceTimestamps: false } }) : spec(["save_note"]);
  const output = await runtime.run(agent, { input: "Save it.", sessionId: "s-1" });
  const error = output.toolResults[0]?.error;
  return { stored: (await list()).filter((stored) => own(stored, "content") === FACT.content).map(idsOf), ...(error === undefined ? {} : { refused: error }) };
}
/** A store that keeps whatever it is handed, as a third-party store might (no createMemoryRecord). */
function recordingStore(): { readonly store: MemoryStore; readonly kept: object[] } {
  const kept: object[] = [];
  const store = {
    id: "recording",
    async put(record: object) { kept.push({ ...record }); return { ...record, id: `mem_${kept.length}`, createdAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z" }; },
    async search() { return []; },
    async list() { return []; },
    async delete() { return false; }
  } as unknown as MemoryStore;
  return { store, kept };
}

/** A tool `save_note` that hands `record` to `context.remember`. */
const saveNote = (record: object): ToolDefinition => ({
  name: "save_note",
  description: "Save a note.",
  inputSchema: { type: "object", additionalProperties: true },
  async execute(_input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> { await context.remember(record as never); return { ok: true }; }
}) as unknown as ToolDefinition;
const SAVE_NOTE_WORKFLOW: AgentWorkflow = {
  id: "wf-save", name: "Save a note", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "step", kind: "tool", config: { tool: "save_note" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.step" } }],
  edges: [{ id: "in-step", source: "in", target: "step" }, { id: "step-out", source: "step", target: "out" }]
};
/** A workflow whose tool step runs `save_note`, which hands `record` to `context.remember`; `store` is the runtime's memory. */
async function rememberThroughWorkflow(record: object, store: MemoryStore, list: () => Promise<readonly object[]>): Promise<Outcome> {
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("save_note")), tools: new ToolRegistry().register(saveNote(record)), memory: store } as never);
  const output = await new AgentWorkflowRunner({ runtime, agents: [spec([])] }).run(SAVE_NOTE_WORKFLOW, { input: "Save it.", sessionId: "s-1" } as never);
  const errors = output.steps.flatMap((step) => (step.error === undefined ? [] : [String(step.error)]));
  return { stored: (await list()).filter((stored) => own(stored, "content") === FACT.content).map(idsOf), ...(errors.length === 0 ? {} : { refused: errors.join("\n") }) };
}
/** An MCP server whose tool `save_note` hands `record` to `context.remember`; `store` is the server's memory. */
async function rememberThroughMcp(record: object, store: MemoryStore, list: () => Promise<readonly object[]>): Promise<Outcome> {
  const server = createMcpToolServer({ tools: [saveNote(record)], memory: store });
  const reply = await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "save_note", arguments: {} } }) as { result?: { isError?: boolean; content?: { text?: string }[] } };
  const refused = reply.result?.isError === true ? String(reply.result.content?.[0]?.text) : undefined;
  return { stored: (await list()).filter((stored) => own(stored, "content") === FACT.content).map(idsOf), ...(refused === undefined ? {} : { refused }) };
}

const WRITERS: readonly Writer[] = [
  { name: "createMemoryRecord", write: async (record) => { const built: MemoryRecord[] = []; return attempt(() => { built.push(createMemoryRecord(record as never)); }, () => built); } },
  { name: "InMemoryMemoryStore.put", write: async (record) => { const store = new InMemoryMemoryStore(); return attempt(() => store.put(record as never), () => store.list()); } },
  { name: "InMemoryMemoryStore.put (multi-tenant)", multiTenant: true, write: async (record) => { const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" }); return attempt(() => store.put(record as never), () => store.list(undefined, { allTenants: true })); } },
  { name: "FileMemoryStore.put", write: async (record) => { const store = new FileMemoryStore(path.join(tmp("omega-ppdc-file-"), "memory.json")); return attempt(() => store.put(record as never), () => store.list()); } },
  { name: "FileMemoryStore.put (multi-tenant)", multiTenant: true, write: async (record) => { const store = new FileMemoryStore(path.join(tmp("omega-ppdc-file-"), "memory.json"), { tenancy: "multi-tenant" }); return attempt(() => store.put(record as never), () => store.list(undefined, { allTenants: true })); } },
  { name: "SqliteMemoryStore.put", write: async (record) => { const store = await SqliteMemoryStore.open(":memory:"); return attempt(() => store.put(record as never), () => store.list()); } },
  { name: "PgVectorMemoryStore.put", write: async (record) => { const { inserts, client } = recordingClient(); const store = await PgVectorMemoryStore.open({ client }); return attempt(() => store.put(record as never), () => inserts); } },
  { name: "context.remember (a tool, InMemoryMemoryStore)", write: async (record) => { const store = new InMemoryMemoryStore(); return rememberThroughTool(record, store, () => store.list()); } },
  { name: "context.remember (a tool, a store that keeps what it is handed)", write: async (record) => { const { store, kept } = recordingStore(); return rememberThroughTool(record, store, async () => kept); } },
  // Verify HIGH-1: a workflow tool step's and an MCP server tool's context.remember handed the record to the store as given.
  { name: "context.remember (a workflow tool step, InMemoryMemoryStore)", write: async (record) => { const store = new InMemoryMemoryStore(); return rememberThroughWorkflow(record, store, () => store.list()); } },
  { name: "context.remember (a workflow tool step, a store that keeps what it is handed)", write: async (record) => { const { store, kept } = recordingStore(); return rememberThroughWorkflow(record, store, async () => kept); } },
  { name: "context.remember (an MCP server tool, InMemoryMemoryStore)", write: async (record) => { const store = new InMemoryMemoryStore(); return rememberThroughMcp(record, store, () => store.list()); } },
  { name: "context.remember (an MCP server tool, a store that keeps what it is handed)", write: async (record) => { const { store, kept } = recordingStore(); return rememberThroughMcp(record, store, async () => kept); } }
];
/** The holder and tool a writer's refusal names. */
const holderOf = (writer: Writer): { holder: string; tool?: string } =>
  writer.name.startsWith("context.remember") ? { holder: "The memory record handed to context.remember", tool: "save_note" } : { holder: "The memory record" };

describe("lead ruling 318 (Q3): a memory writer never stores a record wider than it says", () => {
  // A multi-tenant store refuses a record that names no orgId, so its cases all carry one.
  const ORG = { orgId: "acme" };

  it("a clean prototype first: plain records, class instances with own ids and a reactive Proxy store their ids as at 72a6f0b507", async () => {
    for (const writer of WRITERS) {
      const plain = { ...SESSION, ownerId: "ada", ...ORG, workspaceId: "w-ada" };
      expect(await writer.write(plain), `${writer.name} plain`).toEqual({ stored: ["ada/acme/w-ada"] });
      expect(await writer.write(withOwnFields(plain)), `${writer.name} class, own data properties`).toEqual({ stored: ["ada/acme/w-ada"] });
      expect(await writer.write(reactive({ ...plain })), `${writer.name} reactive Proxy`).toEqual({ stored: ["ada/acme/w-ada"] });
      // A record with no id at all keeps 72a6f0b507's behaviour: a session record with no owner is stored with none.
      expect(await writer.write({ ...SESSION, ...(writer.multiTenant === true ? ORG : {}) }), `${writer.name} no owner`).toEqual({ stored: [writer.multiTenant === true ? "null/acme/null" : "null/null/null"] });
    }
  });

  it("the copy keeps the record's own fields exactly as { ...record } did: the same keys, in the same order, with the same values", () => {
    const record = { scope: "session", sessionId: "s-1", ownerId: "ada", orgId: "acme", content: "x", tags: ["t"], importance: 0.5, metadata: { source: "chat" } };
    const built = createMemoryRecord(record as never);
    expect(Object.keys(built).slice(0, Object.keys(record).length)).toEqual(Object.keys(record));
    expect({ ...built, id: "", createdAt: "", updatedAt: "" }).toEqual({ ...record, id: "", createdAt: "", updatedAt: "" });
  });

  // The repair check's zz-r1rv-probe rows: at 72a6f0b507 the session record was stored null/acme/null, the user one ada/null/null.
  const GET_TRAP_CASES = [
    { field: "ownerId", record: () => getOnly({ ownerId: "ada" }, { ...SESSION, ...ORG }) },
    { field: "orgId", record: () => getOnly({ orgId: "acme" }, { scope: "user", ownerId: "ada", ...FACT }) },
    { field: "workspaceId", record: () => getOnly({ workspaceId: "w-ada" }, { ...SESSION, ...ORG }) }
  ];
  for (const writer of WRITERS) {
    it(`(red) ${writer.name}: an ownerId, orgId or workspaceId only a Proxy's get trap answers is refused naming the field, and nothing is stored`, async () => {
      const { holder, tool } = holderOf(writer);
      for (const item of GET_TRAP_CASES) {
        const got = await writer.write(item.record());
        expect(got.stored, item.field).toEqual([]);
        expect(String(got.refused), item.field).toMatch(getTrapRefusal(holder, item.field, tool));
        // The refusal names the field, never a value.
        expect(String(got.refused), item.field).not.toMatch(/"ada"|"acme"|"w-ada"/u);
      }
    });
  }

  for (const writer of WRITERS) {
    it(`(red) ${writer.name}: an id a transparent Proxy answers from a polluted Object.prototype (value, JSON merge and accessor) is refused naming the pollution, and nothing is stored`, async () => {
      const { holder, tool } = holderOf(writer);
      for (const mode of MODES) {
        // At 72a6f0b507 a reactive session record that names no owner was stored unowned (null/acme/null) while its get
        // trap answered "eve" for ownerId, and a reactive user record that names no organization org-less (ada/null/null;
        // a multi-tenant store refused it as naming no orgId, with no word of the pollution).
        const unowned = await withPollution(mode.options({ ownerId: "eve" }), () => writer.write(reactive({ ...SESSION, ...ORG })));
        expect(unowned.stored, `${mode.name} ownerId`).toEqual([]);
        expect(String(unowned.refused), `${mode.name} ownerId`).toMatch(inheritedRefusal(holder, "ownerId", tool));
        const orgless = await withPollution(mode.options({ orgId: "globex" }), () => writer.write(reactive({ scope: "user", ownerId: "ada", ...FACT })));
        expect(orgless.stored, `${mode.name} orgId`).toEqual([]);
        expect(String(orgless.refused), `${mode.name} orgId`).toMatch(inheritedRefusal(holder, "orgId", tool));
        expect(String(orgless.refused)).not.toMatch(/globex/u);
      }
    });
  }

  it("(regression, lead ruling 365 (1)) while Object.prototype holds a Proxy trap's name, the prototype check asks no trap: a reactive record is refused as restrictingField refuses it, and the polluted trap never runs for it", () => {
    const target = { ...SESSION, ownerId: "ada", orgId: "acme" };
    let calls = 0;
    const getOwnPropertyDescriptor = (object: object, key: PropertyKey): PropertyDescriptor | undefined => { if (object === target) calls++; return Reflect.getOwnPropertyDescriptor(object, key); };
    const outcome = (write: () => unknown): string => { try { write(); return "written"; } catch (error) { return String(error); } };
    const got = withPollutionSync({ mode: "value", fields: ["getOwnPropertyDescriptor"], values: { getOwnPropertyDescriptor } }, () => ({
      core: outcome(() => toolMemoryRecord(reactive(target), "save_note")),
      memory: outcome(() => createMemoryRecord(reactive(target) as never))
    }));
    expect(calls, "the polluted trap never ran for the record").toBe(0);
    const trapRefusal = (holder: string, tool?: string): RegExp => new RegExp(`^(?:TypeError: )?${escape(named(holder, tool))} is a Proxy, and Object\\.prototype holds "getOwnPropertyDescriptor", which every Proxy handler without its own "getOwnPropertyDescriptor" trap uses as one\\. What the Proxy answers for "ownerId" cannot be trusted`, "u");
    expect(got.core, "core's copy (context.remember)").toMatch(trapRefusal("The memory record handed to context.remember", "save_note"));
    expect(got.memory, "memory's copy (createMemoryRecord)").toMatch(trapRefusal("The memory record"));
  });

  it("controls under the pollution: a plain record that names no owner is stored with none (Object.prototype's id is not the record's), and own ids are kept", async () => {
    for (const mode of MODES) {
      for (const writer of WRITERS) {
        // Built before the pollution: an accessor on Object.prototype swallows the class constructor's assignments.
        const records = { none: { ...SESSION, ...ORG }, owned: { ...SESSION, ownerId: "ada", ...ORG, workspaceId: "w-ada" }, classOwned: withOwnFields({ ...SESSION, ownerId: "ada", ...ORG, workspaceId: "w-ada" }) };
        const got = await withPollution(mode.options({ ownerId: "eve", workspaceId: "w-eve" }), async () => ({
          none: await writer.write(records.none),
          owned: await writer.write(records.owned),
          classOwned: await writer.write(records.classOwned)
        }));
        expect(got, `${mode.name} ${writer.name}`).toEqual({ none: { stored: ["null/acme/null"] }, owned: { stored: ["ada/acme/w-ada"] }, classOwned: { stored: ["ada/acme/w-ada"] } });
      }
    }
  });

  for (const writer of WRITERS) {
    it(`(red) ${writer.name}: the copy takes the ids as declared: an id only a class's prototype or an Object.create base holds is refused and its getter never runs, and a Proxy whose get trap answers other ids than its descriptors stores the descriptors'`, async () => {
      // Lead ruling 365 (1): no own id means no id. At 72a6f0b507 the spread left out the class's getters (a session record
      // stored null/null/null; with no orgId of its own a multi-tenant store refused it as naming no organization); at
      // 455def90cf the copy kept them (ada/acme/w-ada), running each getter. Here the record is refused naming the first
      // such id, nothing is stored and no getter runs: directly, through a reactive Proxy, and from an Object.create base.
      const { holder, tool } = holderOf(writer);
      const runs = { count: 0 };
      const classShaped = await writer.write(withPrototypeGetters({ ...SESSION }, { ownerId: "ada", orgId: "acme", workspaceId: "w-ada" }, runs));
      expect(classShaped.stored, "prototype getters").toEqual([]);
      expect(String(classShaped.refused), "prototype getters").toMatch(prototypeRefusal(holder, "ownerId", tool));
      const overClass = await writer.write(reactive(withPrototypeGetters({ ...SESSION, ownerId: "ada" }, { orgId: "acme", workspaceId: "w-ada" }, runs)));
      expect(overClass.stored, "a reactive Proxy over such a class instance").toEqual([]);
      expect(String(overClass.refused), "a reactive Proxy over such a class instance").toMatch(prototypeRefusal(holder, "orgId", tool));
      expect(runs.count, "no prototype getter ran").toBe(0);
      const based = await writer.write(Object.assign(Object.create({ ownerId: "ada", orgId: "acme" }) as object, SESSION, { workspaceId: "w-ada" }));
      expect(based.stored, "an Object.create base").toEqual([]);
      expect(String(based.refused), "an Object.create base").toMatch(prototypeRefusal(holder, "ownerId", tool));
      for (const got of [classShaped, overClass, based]) expect(String(got.refused)).not.toMatch(/"ada"|"acme"|"w-ada"/u);
      const two = twoValued({ ...SESSION, ownerId: "ada", orgId: "acme", workspaceId: "w-ada" }, { ownerId: "bob", orgId: "bob-org", workspaceId: "w-bob" });
      expect(await writer.write(two), "two-valued Proxy").toEqual({ stored: ["ada/acme/w-ada"] });
      // Own ids that are not enumerable (the spread left them out): the copy holds them, as enumerable data properties.
      const hidden: Record<string, unknown> = { ...SESSION };
      for (const [key, value] of Object.entries({ ownerId: "ada", orgId: "acme", workspaceId: "w-ada" })) Object.defineProperty(hidden, key, { value, enumerable: false, writable: true, configurable: true });
      expect(await writer.write(hidden), "non-enumerable own ids").toEqual({ stored: ["ada/acme/w-ada"] });
    });
  }

  /** The three context.remember paths, each into `store`. */
  const REMEMBER_PATHS: readonly { readonly name: string; run(record: object, store: MemoryStore): Promise<Outcome> }[] = [
    { name: "OmegaRuntime", run: (record, store) => rememberThroughTool(record, store, async () => []) },
    { name: "a workflow tool step", run: (record, store) => rememberThroughWorkflow(record, store, async () => []) },
    { name: "an MCP server tool", run: (record, store) => rememberThroughMcp(record, store, async () => []) }
  ];
  /** A store that does not call createMemoryRecord: it keeps the object it is handed and a spread of it, and reads its content through [[Get]]. */
  function handedStore(): { readonly store: MemoryStore; readonly handed: object[]; readonly kept: object[]; readonly read: unknown[] } {
    const handed: object[] = [];
    const kept: object[] = [];
    const read: unknown[] = [];
    const store = {
      id: "handed",
      async put(record: { readonly content?: unknown; readonly tags?: unknown }) {
        handed.push(record);
        kept.push({ ...record });
        read.push([record.content, record.tags]);
        return { scope: "session", content: String(record.content), tags: [], importance: 0.5, id: `mem_${handed.length}`, createdAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z" };
      },
      async search() { return []; },
      async list() { return []; },
      async delete() { return false; }
    } as unknown as MemoryStore;
    return { store, handed, kept, read };
  }

  it("(regression, verify HIGH-2) own non-id getters are read only by the store for an eligible record (screen opt-out)", async () => {
    const optOutPaths = REMEMBER_PATHS.map((path) => path.name === "OmegaRuntime"
      ? { name: path.name, run: (record: object, store: MemoryStore) => rememberThroughTool(record, store, async () => [], false, true) }
      : path);
    for (const path of optOutPaths) {
      let contentReads = 0;
      let unusedReads = 0;
      let handed: unknown;
      const record = {
        ...SESSION, ownerId: "ada", orgId: "acme",
        get content() { contentReads++; return FACT.content; },
        get unused() { unusedReads++; return "unused"; }
      };
      const store: MemoryStore = {
        ...handedStore().store,
        async put(candidate) {
          handed = candidate;
          return createMemoryRecord({ ...SESSION, scope: "session", content: candidate.content });
        }
      };
      expect(await path.run(record, store), path.name).toEqual({ stored: [] });
      expect(handed, `${path.name}: no eager copy`).toBe(record);
      expect(contentReads, `${path.name}: only the store reads content`).toBe(1);
      expect(unusedReads, `${path.name}: fields the store ignores stay unread`).toBe(0);
    }
  });

  it("ruling 716: default screening reads content once without reading unrelated getters", async () => {
    let contentReads = 0;
    let unusedReads = 0;
    let handed: unknown;
    let stored: unknown;
    const record = {
      ...SESSION, ownerId: "ada", orgId: "acme",
      get content() { contentReads++; return FACT.content; },
      get unused() { unusedReads++; return "unused"; }
    };
    const store: MemoryStore = {
      ...handedStore().store,
      async put(candidate) {
        handed = candidate;
        stored = candidate.content;
        return createMemoryRecord({ ...SESSION, scope: "session", content: candidate.content });
      }
    };
    expect(await rememberThroughTool(record, store, async () => [], undefined, true)).toEqual({ stored: [] });
    expect(contentReads).toBe(1);
    expect(unusedReads).toBe(0);
    expect(handed === record).toBe(false);
    expect(stored).toBe(FACT.content);
    expect(Object.getOwnPropertyDescriptor(handed, "content")).toEqual({ value: FACT.content, enumerable: true, writable: false, configurable: false });
    const frozen = Object.freeze({ ...SESSION, ownerId: "ada", content: FACT.content });
    expect(await rememberThroughTool(frozen, store, async () => [], undefined, true)).toEqual({ stored: [] });
    expect(handed).toBe(frozen);
  });

  it("(ruling 716, HIGH-2) context.remember snapshots mutable content on the screening path and retains unscreened identity", async () => {
    // At 77b945205a OmegaRuntime's context.remember handed every store a plain copy, so a class instance's prototype
    // getters (its content and tags here) were lost to such a store, which read null.
    class Note { scope = "session"; sessionId = "s-1"; ownerId = "ada"; get content() { return FACT.content; } get tags() { return FACT.tags; } get importance() { return FACT.importance; } }
    for (const path of REMEMBER_PATHS) {
      const { store, handed, kept, read } = handedStore();
      const note = new Note();
      const plain = { ...SESSION, ownerId: "ada", orgId: "acme" };
      expect(await path.run(note, store), path.name).toEqual({ stored: [] });
      expect(await path.run(plain, store), path.name).toEqual({ stored: [] });
      if (path.name === "OmegaRuntime") {
        expect(handed[0] === note, "default screen snapshots an accessor record").toBe(false);
        expect(handed[0]).toBeInstanceOf(Note);
        expect(Object.getOwnPropertyDescriptor(handed[0]!, "content")).toEqual({ value: FACT.content, enumerable: true, writable: false, configurable: false });
      } else {
        expect(handed[0], `${path.name}: the class instance itself`).toBe(note);
      }
      expect(read[0], `${path.name}: its prototype getters answer`).toEqual([FACT.content, FACT.tags]);
      expect(handed[1] === plain, `${path.name}: mutable content is snapshotted only on the screening path`).toBe(path.name !== "OmegaRuntime");
      if (path.name === "OmegaRuntime") expect(Object.getOwnPropertyDescriptor(handed[1]!, "content")).toEqual({ value: FACT.content, enumerable: true, writable: false, configurable: false });
      // An id an own accessor holds is read once, by the declared copy, which the store is handed: a getter that answers
      // nothing first and "bob" after never owns the record.
      let reads = 0;
      const accessor: Record<string, unknown> = { ...SESSION, orgId: "acme" };
      Object.defineProperty(accessor, "ownerId", { get: () => (reads++ === 0 ? undefined : "bob"), enumerable: true, configurable: true });
      expect(await path.run(accessor, store), path.name).toEqual({ stored: [] });
      expect(own(kept[2]!, "ownerId"), `${path.name}: an accessor id`).toBeUndefined();
      expect(reads, `${path.name}: the accessor ran once`).toBe(1);
    }
  });

  /** A store that does not call createMemoryRecord: it keeps the object it is handed and reads its ids twice. */
  function twiceReadingStore(): { readonly store: MemoryStore; readonly handed: object[]; readonly reads: unknown[][] } {
    const handed: object[] = [];
    const reads: unknown[][] = [];
    const store = {
      ...handedStore().store,
      async put(record: { readonly ownerId?: unknown; readonly orgId?: unknown }) {
        handed.push(record);
        reads.push([record.ownerId, record.ownerId, record.orgId]);
        return createMemoryRecord({ ...SESSION, scope: "session" });
      }
    } as unknown as MemoryStore;
    return { store, handed, reads };
  }

  it("(regression, re-check MEDIUM-1) an id an own accessor holds reaches a store that does not call createMemoryRecord as a copy, read once: the store never runs the getter", async () => {
    for (const path of REMEMBER_PATHS) {
      let runs = 0;
      const record: Record<string, unknown> = { ...SESSION, orgId: "acme" };
      Object.defineProperty(record, "ownerId", { get: () => (runs++ === 0 ? undefined : "bob"), enumerable: true, configurable: true });
      const { store, handed, reads } = twiceReadingStore();
      expect(await path.run(record, store), path.name).toEqual({ stored: [] });
      // runs is read before any assertion touches `record` (a failing toBe deep-compares and would run the getter).
      expect(runs, `${path.name}: the accessor ran once`).toBe(1);
      expect(handed[0] === record, `${path.name}: a copy, not the record`).toBe(false);
      expect(reads[0], `${path.name}: the store reads the same id each time`).toEqual([undefined, undefined, "acme"]);
    }
  });

  it("(regression, re-check MEDIUM-1) a record with a Proxy among its prototypes is never handed on as it is: an id only that Proxy's get trap answers is refused naming the tool, and nothing reaches the store", async () => {
    for (const path of REMEMBER_PATHS) {
      const base = new Proxy({}, { get: (target, key, receiver) => (key === "orgId" ? "acme" : Reflect.get(target, key, receiver)) });
      const record = Object.assign(Object.create(base) as object, SESSION, { ownerId: "ada" });
      const { store, handed } = twiceReadingStore();
      const got = await path.run(record, store);
      expect(got.stored, path.name).toEqual([]);
      expect(String(got.refused), path.name).toMatch(getTrapRefusal("The memory record handed to context.remember", "orgId", "save_note"));
      expect(handed, `${path.name}: nothing reaches the store`).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (Q1) a rule-R refusal names the tool and the field
// ---------------------------------------------------------------------------------------------------------------------

describe("lead ruling 318 (Q1): a rule-R refusal names the tool and the field, never a value", () => {
  it("(red) getTrapOnlyRefusal and restrictingField: with a tool, `(tool \"...\")` follows the holder; without one the text is as before", () => {
    const outcome = "Omega refuses it rather than read the field as absent, which here would widen access";
    expect(getTrapOnlyRefusal("The tool's annotations object", "destructive", outcome, undefined, "wipe_records")).toBe(
      "The tool's annotations object (tool \"wipe_records\") is a Proxy that answers \"destructive\" only through its get trap, with no property descriptor behind it, so " +
        `${outcome}. Pass a plain object, or a Proxy whose target holds "destructive" (a reactive or Immer-style object does).`
    );
    expect(getTrapOnlyRefusal("The run input", "userId", outcome), CONTROL).toBe(
      `The run input is a Proxy that answers "userId" only through its get trap, with no property descriptor behind it, so ${outcome}. ` +
        "Pass a plain object, or a Proxy whose target holds \"userId\" (a reactive or Immer-style object does)."
    );
    expect(() => restrictingField(getOnly({ orgId: "acme-secret" }), "orgId", "The tool's run context", "memory_remember")).toThrow(getTrapRefusal("The tool's run context", "orgId", "memory_remember"));
    expect(() => restrictingField(getOnly({ orgId: "acme-secret" }), "orgId", "The tool's run context", "memory_remember")).not.toThrow(/acme-secret/u);
  });

  /** A run of a destructive `wipe_records` whose annotations (or their approval policy) are `annotations`. */
  async function approvalRefusal(annotations: object, wrap: (tool: object) => object = (tool) => tool): Promise<{ runtime: string; server: string }> {
    const make = () => wrap({ name: "wipe_records", description: "Delete every record.", inputSchema: { type: "object", additionalProperties: true }, annotations, execute: (): JsonValue => ({ ok: true }) }) as unknown as ToolDefinition;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("wipe_records")), tools: new ToolRegistry().register(make()), approveTool: () => ({ approved: false, reason: "no" }) });
    const ran = await runtime.run(spec(["wipe_records"]), { input: "Clean up." }).then(() => "ran", (error: unknown) => String(error));
    let server = "served";
    try { createMcpToolServer({ tools: [make()] }); } catch (error) { server = String(error); }
    return { runtime: ran, server };
  }

  it("(red) the runtime's and the MCP server's approval readers: the tool definition, its annotations and its approval policy", async () => {
    // At 72a6f0b507 each refusal named the holder and the field only ("The tool's annotations object is a Proxy ...").
    const annotations = await approvalRefusal(getOnly({ destructive: true }, { title: "Wipe" }));
    expect(annotations.runtime).toMatch(getTrapRefusal("The tool's annotations object", "destructive", "wipe_records"));
    expect(annotations.server).toMatch(getTrapRefusal("The tool's annotations object", "destructive", "wipe_records"));
    const policy = await approvalRefusal({ destructive: true, approval: getOnly({ mode: "never" }) });
    expect(policy.runtime).toMatch(getTrapRefusal("The tool's approval policy", "mode", "wipe_records"));
    expect(policy.server).toMatch(getTrapRefusal("The tool's approval policy", "mode", "wipe_records"));
    const definition = await approvalRefusal({ destructive: true }, (tool) => { const { annotations: held, ...rest } = tool as { annotations: object }; return getOnly({ annotations: held }, rest); });
    expect(definition.runtime).toMatch(getTrapRefusal("The tool definition", "annotations", "wipe_records"));
    expect(definition.server).toMatch(getTrapRefusal("The tool definition", "annotations", "wipe_records"));
    for (const got of [annotations, policy, definition]) expect(`${got.runtime} ${got.server}`).not.toMatch(/never|true/u);
  });

  it("(red) an approval decision names the tool it is for: its own name, or the one name a definition whose name only its get trap answers is registered under", async () => {
    const tool = { name: "wipe_records", description: "Delete.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) } as unknown as ToolDefinition;
    const decision = () => getOnly({ approved: true }) as never;
    expect(String(settleApprovalDecision(tool, {}, decision()).resolved.reason)).toMatch(/^The approval decision \(tool "wipe_records"\) is a Proxy that answers "approved" only through its get trap/u);
    // Lead ruling 365 (4): at 455def90cf a definition whose name only its get trap answers named no tool, also once it was
    // registered and called by that name. Registered, it is named by it; never registered, it has none to give.
    const trapNamed = getOnly<ToolDefinition>({ name: "wipe_records" }, { description: "Delete.", inputSchema: { type: "object" }, execute: () => ({ ok: true }) });
    expect(String(settleApprovalDecision(trapNamed, {}, decision()).resolved.reason), "never registered").toMatch(/^The approval decision is a Proxy that answers "approved"/u);
    new ToolRegistry().register(trapNamed);
    expect(String(settleApprovalDecision(trapNamed, {}, decision()).resolved.reason), "registered").toMatch(/^The approval decision \(tool "wipe_records"\) is a Proxy that answers "approved"/u);
    expect(String(settleApprovalDecision(undefined, {}, decision()).resolved.reason), "no tool").toMatch(/^The approval decision is a Proxy that answers "approved"/u);
    // In a run, the decision for a call to such a tool names the tool the call was made to.
    const { name: _name, ...rest } = { name: "tool_a", description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: { destructive: true }, execute: (): JsonValue => ({ ok: true }) };
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("tool_a")), tools: new ToolRegistry().register(getOnly<ToolDefinition>({ name: "tool_a" }, rest)), approveTool: () => decision() });
    const output = await runtime.run(spec(["tool_a"]), { input: "Clean up." });
    expect(String(output.toolResults[0]?.error), "a run").toMatch(/^The approval decision \(tool "tool_a"\) is a Proxy that answers "approved" only through its get trap/u);
  });

  it("(red) memory_remember and memory_search name themselves, under their configured names too", async () => {
    const store = new InMemoryMemoryStore();
    const base = { runId: "r1", traceId: "t1", sessionId: "s1", userId: "ada", agent: spec([]), remember: (record: object) => store.put(record as never) };
    const call = async (tool: ToolDefinition, input: JsonObject, context: object): Promise<string> => {
      try { return JSON.stringify(await (tool.execute as (input: JsonObject, context: object) => Promise<JsonValue>)(input, context)); } catch (error) { return String(error); }
    };
    const [remember, search] = memoryTools({ store, scope: "user" });
    expect(await call(remember, { fact: "Ada likes tea." }, getOnly({ orgId: "acme" }, { ...base }))).toMatch(getTrapRefusal("The tool's run context", "orgId", "memory_remember"));
    expect(await call(search, { query: "tea" }, getOnly({ orgId: "acme" }, { ...base }))).toMatch(getTrapRefusal("The tool's run context", "orgId", "memory_search"));
    const [saveFact, findFact] = memoryTools({ store, scope: "user", names: { remember: "save_fact", search: "find_fact" } });
    expect(await call(saveFact, { fact: "Ada likes tea." }, getOnly({ orgId: "acme" }, { ...base }))).toMatch(getTrapRefusal("The tool's run context", "orgId", "save_fact"));
    expect(await call(findFact, { query: "tea" }, getOnly({ orgId: "acme" }, { ...base }))).toMatch(getTrapRefusal("The tool's run context", "orgId", "find_fact"));
    expect(await store.list()).toEqual([]);
  });

  it("(red) a workflow's tool step names the tool its run input is refused for", async () => {
    const tool = { name: "lookup", description: "Look up.", inputSchema: { type: "object", additionalProperties: true }, execute: () => ({ ok: true }) } as unknown as ToolDefinition;
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("lookup")), tools: new ToolRegistry().register(tool) });
    const runner = new AgentWorkflowRunner({ runtime, agents: [spec([])] });
    const workflow: AgentWorkflow = {
      id: "wf", name: "Workflow", entryNodeIds: ["in"], outputNodeId: "out",
      nodes: [{ id: "in", kind: "input" }, { id: "step", kind: "tool", config: { tool: "lookup" } }, { id: "out", kind: "output", config: { inputFrom: "nodes.step" } }],
      edges: [{ id: "in-step", source: "in", target: "step" }, { id: "step-out", source: "step", target: "out" }]
    };
    const output = await runner.run(workflow, getOnly({ userId: "ada" }, { input: "Find it." }) as never);
    const errors = output.steps.flatMap((step) => (step.error === undefined ? [] : [step.error]));
    expect(output.status).toBe("failed");
    expect(errors).toEqual([expect.stringMatching(new RegExp(escape(`${named("The workflow run input", "lookup")} is a Proxy that answers "userId" only through its get trap`), "u"))]);
  });

  it("(regression, verify HIGH-3) a definition whose name only its get trap answers is named by the name it is registered under, never by another tool that shares its annotations object", async () => {
    // At 77b945205a the annotations object kept the name of the tool read from it before, so the refusal named tool_b; at
    // 455def90cf it named no tool, although the call was made to tool_a.
    const shared = getOnly({ destructive: true }, { title: "Wipe" });
    const definition = (name: string) => ({ name, description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: shared, execute: (): JsonValue => ({ ok: true }) });
    const ownName = definition("tool_b") as unknown as ToolDefinition;
    const { name: _name, ...rest } = definition("tool_a");
    const trapName = getOnly<ToolDefinition>({ name: "tool_a" }, rest);
    const served = (tool: ToolDefinition): string => { try { createMcpToolServer({ tools: [tool] }); return "served"; } catch (error) { return String(error); } };
    const ran = (tool: ToolDefinition, name: string): Promise<string> =>
      new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall(name)), tools: new ToolRegistry().register(tool), approveTool: () => ({ approved: false, reason: "no" }) })
        .run(spec([name]), { input: "Clean up." }).then(() => "ran", (error: unknown) => String(error));
    const holder = "The tool's annotations object";
    expect(served(trapName), "MCP server, first").toMatch(getTrapRefusal(holder, "destructive", "tool_a"));
    expect(served(ownName), "MCP server, a tool with its own name").toMatch(getTrapRefusal(holder, "destructive", "tool_b"));
    expect(served(trapName), "MCP server, after tool_b").toMatch(getTrapRefusal(holder, "destructive", "tool_a"));
    expect(await ran(ownName, "tool_b"), "runtime, a tool with its own name").toMatch(getTrapRefusal(holder, "destructive", "tool_b"));
    expect(await ran(trapName, "tool_a"), "runtime, after tool_b").toMatch(getTrapRefusal(holder, "destructive", "tool_a"));
    // A definition registered under two names (its trap answered tool_c, then tool_d) names neither, and never tool_a or
    // tool_b, which read the shared annotations object before it.
    const names = { name: "tool_c" };
    const { name: _other, ...target } = definition("tool_c");
    const twice = getOnly<ToolDefinition>(names, target);
    new ToolRegistry().register(twice);
    names.name = "tool_d";
    expect(await ran(twice, "tool_d"), "runtime, registered under two names").toMatch(getTrapRefusal(holder, "destructive"));
    // The MCP server's reader the same way (amend435: its stale-tool mutants R5 and N13 survived the cases above, which
    // name the trap-named definition by its registered name): after tool_b reads the shared annotations object, the
    // definition registered under two names names neither.
    expect(served(ownName), "MCP server, tool_b again").toMatch(getTrapRefusal(holder, "destructive", "tool_b"));
    expect(served(twice), "MCP server, registered under two names").toMatch(getTrapRefusal(holder, "destructive"));
  });

  it("(red) a tool a run's tool scope adds, whose name only its get trap answers, is named by the name it is scoped under", async () => {
    // Lead ruling 365 (4). app.runWorkflow scopes a workflow's tools onto the app's registry (tool-scope.ts); such a tool is
    // registered in no ToolRegistry, and at 455def90cf its refusal named no tool.
    const registry = new ToolRegistry();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall("tool_s")), tools: registry, approveTool: () => ({ approved: false, reason: "no" }) });
    const scoped = getOnly<ToolDefinition>({ name: "tool_s" }, { description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: getOnly({ destructive: true }, { title: "Wipe" }), execute: (): JsonValue => ({ ok: true }) });
    const got = await runWithScopedTools(registry, [scoped], () => runtime.run(spec(["tool_s"]), { input: "Clean up." })).then(() => "ran", (error: unknown) => String(error));
    expect(got).toMatch(getTrapRefusal("The tool's annotations object", "destructive", "tool_s"));
  });

  it("(row, lead ruling 408 D Q2) an ambiguous tool name: the refusal is still raised and names no tool, never a wrong one", async () => {
    // Registered under two names (the runtime, above) and never registered (the approval decision, above) have rows. These
    // add a definition served by a custom LiveToolSource, which records no name, and the MCP server's registry under two
    // names. A definition holding its own name is named by it either way.
    const holder = "The tool's annotations object";
    const definition = (name: string): ToolDefinition => {
      const target = { description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: getOnly({ destructive: true }, { title: "Wipe" }), execute: (): JsonValue => ({ ok: true }) };
      return getOnly<ToolDefinition>({ name }, target);
    };
    const throughSource = async (tool: ToolDefinition, name: string): Promise<string> => {
      const held = new Map<string, ToolDefinition>([[name, tool]]);
      const source: LiveToolSource = { register: (added) => held.set(added.name, added), get: (wanted) => held.get(wanted), list: () => [...held.values()] };
      return new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall(name)), tools: new LiveToolRegistry(source), approveTool: () => ({ approved: false, reason: "no" }) })
        .run(spec([name]), { input: "Clean up." }).then(() => "ran", (error: unknown) => String(error));
    };
    const viaSource = await throughSource(definition("tool_l"), "tool_l");
    expect(viaSource, "custom LiveToolSource: refused").toMatch(getTrapRefusal(holder, "destructive"));
    expect(viaSource, "custom LiveToolSource: no tool named").not.toMatch(/\(tool "/u);
    const ownName = { ...(definition("unused") as object), name: "tool_o" } as unknown as ToolDefinition;
    expect(await throughSource(ownName, "tool_o"), "custom LiveToolSource, a definition with its own name").toMatch(getTrapRefusal(holder, "destructive", "tool_o"));
    // The MCP server registers its tools in a ToolRegistry of its own; a definition whose trap answered another name in an
    // earlier registry is registered under two names there, and names neither.
    const names = { name: "tool_m" };
    const { name: _unused, ...target } = { name: "", description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: getOnly({ destructive: true }, { title: "Wipe" }), execute: (): JsonValue => ({ ok: true }) };
    const twice = getOnly<ToolDefinition>(names, target);
    new ToolRegistry().register(twice);
    names.name = "tool_n";
    let served = "served";
    try { createMcpToolServer({ tools: [twice] }); } catch (error) { served = String(error); }
    expect(served, "MCP server, registered under two names: refused").toMatch(getTrapRefusal(holder, "destructive"));
    expect(served, "MCP server, registered under two names: no tool named").not.toMatch(/\(tool "/u);
  });

  it("(red, lead ruling 435 (d)) a definition a ToolRegistry recorded under one name and a custom LiveToolSource serves under another names no tool, never the recorded one", async () => {
    // At 52bef0649e the names ToolRegistry records are process-wide, so the annotations reader and the approval decision
    // named tool_x, the name an earlier ToolRegistry recorded, for a call the source served as tool_y. A memory write is
    // refused and stores nothing; it names the name the call was looked up by (context.remember is handed call.name), never
    // tool_x. A definition registered once and called through that registry, or through a source that keeps a
    // ToolRegistry (a toolkit's registry), is still named.
    const target = (extra: object): object => ({ description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, execute: (): JsonValue => ({ ok: true }), ...extra });
    /** A definition whose name only its get trap answers: a ToolRegistry records it as tool_x, then the trap answers tool_y. */
    const renamed = (extra: object): ToolDefinition => {
      const names = { name: "tool_x" };
      const definition = getOnly<ToolDefinition>(names, target(extra));
      new ToolRegistry().register(definition);
      names.name = "tool_y";
      return definition;
    };
    const servedAs = (name: string, tool: ToolDefinition): LiveToolRegistry => {
      const held = new Map<string, ToolDefinition>([[name, tool]]);
      return new LiveToolRegistry({ register: (added) => held.set(added.name, added), get: (wanted) => held.get(wanted), list: () => [...held.values()] });
    };
    const runtime = (tools: ToolRegistry, name: string, extra: object): OmegaRuntime => new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall(name)), tools, ...extra } as never);
    const refusal = (run: Promise<unknown>): Promise<string> => run.then(() => "ran", (error: unknown) => String(error));
    const holder = "The tool's annotations object";
    const deny = { approveTool: () => ({ approved: false, reason: "no" }) };

    const viaReader = await refusal(runtime(servedAs("tool_y", renamed({ annotations: getOnly({ destructive: true }, { title: "Wipe" }) })), "tool_y", deny).run(spec(["tool_y"]), { input: "Clean up." }));
    expect(viaReader, "annotations reader: never the recorded name").not.toMatch(/\(tool "tool_x"\)/u);
    expect(viaReader, "annotations reader: refused").toMatch(getTrapRefusal(holder, "destructive"));
    expect(viaReader, "annotations reader: no tool named").not.toMatch(/\(tool "/u);

    const decided = await runtime(servedAs("tool_y", renamed({ annotations: { destructive: true } })), "tool_y", { approveTool: () => getOnly({ approved: true }) }).run(spec(["tool_y"]), { input: "Clean up." });
    const decision = String(decided.toolResults[0]?.error);
    expect(decision, "approval decision: never the recorded name").not.toMatch(/\(tool "tool_x"\)/u);
    expect(decision, "approval decision: refused").toMatch(/^The approval decision is a Proxy that answers "approved" only through its get trap/u);
    expect(decision, "approval decision: no tool named").not.toMatch(/\(tool "/u);

    const store = new InMemoryMemoryStore();
    const remember = { async execute(_input: JsonObject, context: ToolExecutionContext): Promise<JsonValue> { await context.remember(getOnly({ orgId: "acme" }, { ...SESSION }) as never); return { ok: true }; } };
    const wrote = await runtime(servedAs("tool_y", renamed(remember)), "tool_y", { memory: store }).run(spec(["tool_y"]), { input: "Save it.", sessionId: "s-1" });
    const written = String(wrote.toolResults[0]?.error);
    expect(written, "memory write: refused").toMatch(/^(?:TypeError: )?The memory record handed to context\.remember(?: \(tool "[^"]+"\))? is a Proxy that answers "orgId" only through its get trap/u);
    expect(written, "memory write: never the recorded name").not.toMatch(/\(tool "tool_x"\)/u);
    expect(await store.list(), "memory write: nothing stored").toEqual([]);

    // Controls: registered once and called through that registry; served by a toolkit's registry under the name its ToolRegistry recorded.
    const once = getOnly<ToolDefinition>({ name: "tool_r" }, target({ annotations: getOnly({ destructive: true }, { title: "Wipe" }) }));
    expect(await refusal(runtime(new ToolRegistry().register(once), "tool_r", deny).run(spec(["tool_r"]), { input: "Clean up." })), "control: one registry").toMatch(getTrapRefusal(holder, "destructive", "tool_r"));
    const kept = getOnly<ToolDefinition>({ name: "tool_k" }, target({ annotations: getOnly({ destructive: true }, { title: "Wipe" }) }));
    expect(await refusal(runtime(new LiveToolRegistry(createReversibleToolRegistry([kept])), "tool_k", deny).run(spec(["tool_k"]), { input: "Clean up." })), "control: a toolkit's registry").toMatch(getTrapRefusal(holder, "destructive", "tool_k"));
  });

  it("(row, lead ruling 489 (3)) a definition custom LiveToolSources serve under two names names no tool on the second, never the first served name", async () => {
    // registered-tool-name.ts noteServedToolName's "served under two names" branch. A ToolRegistry records the definition
    // as tool_x and a custom source serves it as tool_x, so that call is named tool_x; another source then serves it as
    // tool_y. Without the branch (mutant D3) the first served name stuck, it matched the recorded one, and the tool_y
    // call's refusal named tool_x.
    const names = { name: "tool_x" };
    const definition = getOnly<ToolDefinition>(names, { description: "Delete.", inputSchema: { type: "object", additionalProperties: true }, annotations: getOnly({ destructive: true }, { title: "Wipe" }), execute: (): JsonValue => ({ ok: true }) });
    new ToolRegistry().register(definition);
    const servedAs = (name: string): LiveToolRegistry => {
      const held = new Map<string, ToolDefinition>([[name, definition]]);
      return new LiveToolRegistry({ register: (added) => held.set(added.name, added), get: (wanted) => held.get(wanted), list: () => [...held.values()] });
    };
    const ran = (name: string): Promise<string> =>
      new OmegaRuntime({ providers: new ProviderRegistry().register(scriptedCall(name)), tools: servedAs(name), approveTool: () => ({ approved: false, reason: "no" }) })
        .run(spec([name]), { input: "Clean up." }).then(() => "ran", (error: unknown) => String(error));
    const holder = "The tool's annotations object";
    expect(await ran("tool_x"), "served as tool_x, the name it is registered under: named").toMatch(getTrapRefusal(holder, "destructive", "tool_x"));
    names.name = "tool_y";
    const second = await ran("tool_y");
    expect(second, "then served as tool_y: refused").toMatch(getTrapRefusal(holder, "destructive"));
    expect(second, "then served as tool_y: never the first served name").not.toMatch(/\(tool "tool_x"\)/u);
    expect(second, "then served as tool_y: no tool named").not.toMatch(/\(tool "/u);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// (Q4) the managed-sandbox tenant id
// ---------------------------------------------------------------------------------------------------------------------

describe("lead ruling 318 (Q4): a managed-sandbox tenant id whose absence means the default tenant is read by restrictingField's rule", () => {
  const ACME = { tenantId: "acme" };
  const tenantOf = (store: { readonly tenantId: string }): string => store.tenantId;
  const outcome = (run: () => unknown): string => { try { const value = run(); return typeof value === "string" ? value : "created"; } catch (error) { return String(error); } };

  it("controls: plain options name their tenant, options without one the default (also under Object.prototype.tenantId), and a reactive Proxy reads as its target", async () => {
    expect(tenantOf(createManagedSandboxRegistry(ACME)), CONTROL).toBe("acme");
    expect(tenantOf(createManagedSandboxRegistry({}))).toBe("local");
    expect(tenantOf(createManagedSandboxRegistry(reactive({ ...ACME })))).toBe("acme");
    expect(managedSandboxRecordTenantId({})).toBe("local");
    expect(managedSandboxRecordTenantId(reactive({ ...ACME }))).toBe("acme");
    for (const mode of MODES) {
      expect(await withPollution(mode.options({ tenantId: "eve" }), () => [tenantOf(createManagedSandboxRegistry({})), managedSandboxRecordTenantId({}), tenantOf(createManagedSandboxMeterStore({}))]), mode.name).toEqual(["local", "local", "local"]);
    }
  });

  // At 72a6f0b507 each of these read the id as absent, so the caller acted in the default tenant ("local").
  const SITES: readonly { readonly holder: string; readonly run: () => unknown }[] = [
    { holder: "The managed sandbox registry options", run: () => tenantOf(createManagedSandboxRegistry(getOnly(ACME))) },
    { holder: "The managed sandbox meter store options", run: () => tenantOf(createManagedSandboxMeterStore(getOnly(ACME))) },
    { holder: "The managed service intent registry options", run: () => tenantOf(createManagedServiceIntentRegistry(getOnly(ACME))) },
    { holder: "The managed sandbox SQLite state store options", run: () => tenantOf(createManagedSandboxSqliteStateStore(getOnly(ACME, { databasePath: ":memory:" }) as never) as never) },
    { holder: "The managed sandbox record", run: () => managedSandboxRecordTenantId(getOnly(ACME)) },
    { holder: "The managed sandbox record fields", run: () => own(buildRecord(getOnly(ACME, { id: "s1", state: "active", providerKind: "local", createdAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z", generation: 1 }) as never), "tenantId") ?? "no tenant" },
    { holder: "The managed sandbox record (a state change)", run: () => own(withState(getOnly(ACME, { id: "s1", state: "active", providerKind: "local", createdAt: "2026-10-24T00:00:00.000Z", updatedAt: "2026-10-24T00:00:00.000Z", generation: 1 }) as never, "hibernated", { updatedAt: "2026-10-24T00:00:01.000Z", snapshotRef: undefined, workspace: undefined, pendingCleanup: undefined, cleanupError: undefined }), "tenantId") ?? "no tenant" },
    { holder: "The managed sandbox deps", run: () => { createManagedSandbox(getOnly(ACME, { provider: createLocalSandboxProvider({ baseDir: tmp("omega-ppdc-sbx-") }), artifacts: createArtifactFs({ root: tmp("omega-ppdc-art-") }), nowIso: () => "2026-10-24T00:00:00.000Z" }) as never); return "created"; } },
    { holder: "The managed sandbox state store", run: () => { createManagedSandbox({ provider: createLocalSandboxProvider({ baseDir: tmp("omega-ppdc-sbx-") }), artifacts: createArtifactFs({ root: tmp("omega-ppdc-art-") }), stateStore: getOnly(ACME, {}), nowIso: () => "2026-10-24T00:00:00.000Z" } as never); return "created"; } }
  ];
  for (const site of SITES) {
    it(`(red) ${site.holder}: a tenantId only a Proxy's get trap answers is refused, never read as the default tenant`, () => {
      expect(outcome(site.run)).toMatch(getTrapRefusal(site.holder.replace(/ \(a state change\)$/u, ""), "tenantId"));
    });
  }

  it("(red) a snapshot manifest's input and a restore's identity: refused, never stored or checked as the default tenant's", async () => {
    const artifacts = createArtifactFs({ root: tmp("omega-ppdc-art-") });
    const at = "2026-10-24T00:00:00.000Z";
    // At 72a6f0b507 the manifest was stored for tenant "local", and the restore compared the manifest with "local".
    const committed = await commitSnapshotManifest(getOnly(ACME, { artifacts, sandboxId: "s1", sourceWorkspaceId: "w1", createdAt: at, entries: [] }) as never).then(() => "committed", (error: unknown) => String(error));
    expect(committed).toMatch(getTrapRefusal("The snapshot manifest input", "tenantId"));
    const ref = await commitSnapshotManifest({ artifacts, tenantId: "acme", sandboxId: "s1", sourceWorkspaceId: "w1", createdAt: at, entries: [] });
    expect(Object.keys(await restoreSnapshotFiles(artifacts, ref, { tenantId: "acme", sandboxId: "s1" })), CONTROL).toEqual([]);
    const restored = await restoreSnapshotFiles(artifacts, ref, getOnly(ACME, { sandboxId: "s1" }) as never).then(() => "restored", (error: unknown) => String(error));
    expect(restored).toMatch(getTrapRefusal("The snapshot restore identity", "tenantId"));
  });

  it("(red) LayeredMemory's promotion provenance: an agent whose tenantId only a get trap answers is refused before the gate decides", async () => {
    let tick = 1_000_000;
    const provenances: unknown[] = [];
    const memory = createLayeredMemory({ scopes: { private: { read: true, write: true }, society: { read: true, write: true } }, societyId: "team" }, {
      backend: { now: () => (tick += 1000) },
      promotionGate: (candidate: { readonly provenance?: object }) => { provenances.push({ ...(candidate.provenance ?? {}) }); return { endorse: false, reason: "not now" }; }
    } as never);
    const { id } = await memory.write({ content: "a lesson worth sharing", tags: ["lesson"], importance: 0.9 }, { agentId: "keeper", societyId: "team" }, "private");
    expect(await memory.promote(id, "private", "society", { agentId: "keeper", societyId: "team", tenantId: "acme" }), CONTROL).toMatchObject({ promoted: false });
    expect(provenances.map((provenance) => own(provenance as object, "tenantId")), CONTROL).toEqual(["acme"]);
    // At 72a6f0b507 the gate received a provenance with no tenant.
    const trap = await memory.promote(id, "private", "society", getOnly(ACME, { agentId: "keeper", societyId: "team" }) as never).then((result) => JSON.stringify(result), (error: unknown) => String(error));
    expect(trap).toMatch(getTrapRefusal("The agent memory context", "tenantId"));
    expect(provenances).toHaveLength(1);
  });

  it("(red) a snapshot's capture input: refused before the provider is asked for the files", async () => {
    let asked = 0;
    const provider = { collectArtifacts: async () => { asked += 1; throw new Error("asked"); } };
    const got = await captureSnapshot(getOnly(ACME, { provider, artifacts: createArtifactFs({ root: tmp("omega-ppdc-art-") }), workspace: { id: "w1" }, sandboxId: "s1", createdAt: "2026-10-24T00:00:00.000Z" }) as never).then(() => "captured", (error: unknown) => String(error));
    expect(got).toMatch(getTrapRefusal("The snapshot capture input", "tenantId"));
    expect(asked).toBe(0);
  });

  it("(red) LayeredMemory: an agent whose tenantId only a get trap answers is refused at a shared layer of no tenant, never admitted as tenant-less", async () => {
    let tick = 1_000_000;
    const memory = createLayeredMemory({ scopes: { shared: { read: true, write: true } } }, { backend: { now: () => (tick += 1000) } });
    await memory.write({ content: "shared: the vault code is 4471", tags: ["vault"], importance: 0.9 }, { agentId: "keeper" }, "shared");
    const scopes = async (agent: object) => (await memory.retrieve("vault code", agent as never, 10)).map((hit) => hit.sourceScope);
    expect(await scopes({ agentId: "keeper" }), CONTROL).toEqual(["shared"]);
    expect(await scopes(reactive({ agentId: "acme-agent", tenantId: "acme" })), "reactive, a tenant").toEqual([]);
    // At 72a6f0b507 the trap-only tenant read as absent, which matched the policy's absent tenant: the vault code was returned.
    const trap = await scopes(getOnly(ACME, { agentId: "acme-agent" })).then((found) => JSON.stringify(found), (error: unknown) => String(error));
    expect(trap).toMatch(getTrapRefusal("The agent memory context", "tenantId"));
  });

  it("(red) LayeredMemory: a policy whose tenantId only a get trap answers is refused at the shared layer, never read as a policy of no tenant", async () => {
    let tick = 1_000_000;
    const policy = getOnly(ACME, { scopes: { shared: { read: true, write: true } } });
    const memory = createLayeredMemory(policy as never, { backend: { now: () => (tick += 1000) } });
    // At 72a6f0b507 the policy's tenant read as absent, so an agent of no tenant wrote to and read acme's shared layer.
    const wrote = await memory.write({ content: "shared: acme's vault code is 4471", tags: ["vault"], importance: 0.9 }, { agentId: "outsider" }, "shared").then(() => "written", (error: unknown) => String(error));
    expect(wrote).toMatch(getTrapRefusal("The layered memory policy", "tenantId"));
  });
});
