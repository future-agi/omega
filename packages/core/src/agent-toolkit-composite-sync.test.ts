import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileForgedToolStore,
  InMemoryForgedToolStore,
  LocalSandbox,
  VersionedFileForgedToolStore,
  compileForgedToolDefinition,
  createFullAccessAgentToolkit,
  makeForgedToolRecord,
  runAgent,
  type FullAccessToolkit,
  type JsonObject,
  type JsonValue,
  type ModelProvider,
  type ModelResponse,
  type ToolDefinition,
  type ToolExecutionContext
} from "./index.js";

// F-L02-06: `compose_tool` saves a composite to the forged-tool store with its steps, and a toolkit that
// attaches it from the store (at build or through `sync_tools`) rebuilds it from those steps against its own
// tools. A composite whose parts this toolkit lacks, or one saved by an earlier version without its steps'
// inputs, is refused by the sync with a reason. Before, the store held a stub that answered every call with
// `{ composite, steps, note: "live composite; re-compose at load" }` as a successful result and did nothing.

const agent = { name: "B", instructions: "Do the task.", model: "scripted" };
const noContext = {} as ToolExecutionContext;

function oneCall(name: string, args: JsonObject): ModelProvider[] {
  let turn = 0;
  return [{
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "c1", name, arguments: args }] } : { content: "done" };
    }
  }];
}

async function compose(kit: FullAccessToolkit, name: string, steps: JsonObject[]): Promise<void> {
  const made = (await kit.registry.get("compose_tool")!.execute({ name, steps }, noContext)) as { ok: boolean; persisted: boolean };
  expect(made).toMatchObject({ ok: true, persisted: true });
}

/** A tool that returns what it was given, tagged with its name. */
const tagger = (name: string): ToolDefinition => ({
  name,
  description: `Tags its input with ${name}.`,
  inputSchema: { type: "object", properties: {} },
  annotations: { risk: "low", readOnly: true, approval: { mode: "never", reason: "Pure." } },
  execute(input: JsonObject): JsonValue {
    const { callId: _callId, ...rest } = input;
    return { [name]: rest as JsonObject };
  }
});

describe("a composite saved to the forged-tool store is rebuilt from its steps", () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "omega-composite-sync-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("a synced composite of file_write, run through runAgent, writes the file", async () => {
    const store = new FileForgedToolStore(join(root, "forged.json"));
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store });
    await compose(memberA, "save_it", [{ tool: "file_write" }]);

    const memberB = createFullAccessAgentToolkit({ forgedToolStore: new FileForgedToolStore(join(root, "forged.json")) });
    const out = await runAgent(agent, "go", {
      providers: oneCall("save_it", { path: "report.md", content: "final report" }),
      tools: memberB.registry,
      sandboxFactory: () => new LocalSandbox({ mode: "local", root })
    });
    expect(out.toolResults[0]?.ok).toBe(true);
    expect(existsSync(join(root, "report.md"))).toBe(true);
    expect(readFileSync(join(root, "report.md"), "utf8")).toBe("final report");
  });

  it("the rebuilt composite threads each step's input as the saved one did", async () => {
    const store = new InMemoryForgedToolStore();
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [tagger("first"), tagger("second")] });
    await compose(memberA, "both", [{ tool: "first" }, { tool: "second", argsFrom: "input" }]);
    const live = await memberA.registry.get("both")!.execute({ q: 1 }, noContext);

    const memberB = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [tagger("first"), tagger("second")] });
    const replayed = await memberB.registry.get("both")!.execute({ q: 1 }, noContext);
    expect(replayed).toEqual(live);
    expect(replayed).toMatchObject({ ok: true, result: { second: { q: 1 } } });
  });

  it("a composite saved through the versioned store keeps its steps and is rebuilt from them", async () => {
    const path = join(root, "versioned.json");
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: new VersionedFileForgedToolStore(path), extraTools: [tagger("first")] });
    await compose(memberA, "tag_it", [{ tool: "first" }]);

    const memberB = createFullAccessAgentToolkit({ forgedToolStore: new VersionedFileForgedToolStore(path), extraTools: [tagger("first")] });
    expect(await memberB.registry.get("tag_it")?.execute({ q: 2 }, noContext)).toMatchObject({ ok: true, result: { first: { q: 2 } } });
  });

  it("a composite whose parts this toolkit lacks is refused by sync_tools with a reason that names them", async () => {
    const store = new InMemoryForgedToolStore();
    const memberB = createFullAccessAgentToolkit({ forgedToolStore: store });
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [tagger("crm_lookup")] });
    await compose(memberA, "lookup_it", [{ tool: "crm_lookup" }]);

    const sync = (await memberB.registry.get("sync_tools")!.execute({}, noContext)) as { added: string[]; skipped?: string[]; reasons?: Record<string, string> };
    expect(sync.added).not.toContain("lookup_it");
    expect(sync.skipped).toContain("lookup_it");
    expect(sync.reasons?.lookup_it).toMatch(/crm_lookup/);
    expect(memberB.registry.get("lookup_it")).toBeUndefined();
  });

  /** The record the earlier compose_tool wrote, byte for byte in its fields. */
  const earlierStub = () =>
    makeForgedToolRecord({
      name: "read_it",
      description: "composite of file_read",
      inputSchemaProperties: {},
      code: `const read_it = (input) => ({ composite: "read_it", steps: ["file_read"], note: "live composite; re-compose at load", input });`,
      capability: `composite:${JSON.stringify({ composite: "read_it", steps: ["file_read"] })}`
    });

  it("a stub composite saved by an earlier version is refused by the sync, never attached as a tool that does nothing", async () => {
    const stub = earlierStub();
    const memberB = createFullAccessAgentToolkit({ forgedToolStore: new InMemoryForgedToolStore([stub]) });
    expect(memberB.registry.get("read_it")).toBeUndefined();
    const sync = (await memberB.registry.get("sync_tools")!.execute({}, noContext)) as { skipped?: string[]; reasons?: Record<string, string> };
    expect(sync.skipped).toContain("read_it");
    expect(sync.reasons?.read_it).toMatch(/compose it again/);
  });

  it("a stub composite saved by an earlier version does not compile to a tool for any other loader either", () => {
    expect(compileForgedToolDefinition(earlierStub())).toBeNull();
  });

  it("a composite record does not compile to a tool outside the toolkit's sync, whatever its code says", async () => {
    const store = new InMemoryForgedToolStore();
    const memberA = createFullAccessAgentToolkit({ forgedToolStore: store });
    await compose(memberA, "save_again", [{ tool: "file_write" }]);
    const [record] = store.load();
    expect(record?.composite?.steps).toEqual([{ tool: "file_write", argsFrom: "input" }]);
    expect(compileForgedToolDefinition(record!)).toBeNull();
    const withCode = makeForgedToolRecord({ ...record!, code: "const save_again = () => ({ ok: true });" });
    expect(compileForgedToolDefinition(withCode)).toBeNull();
  });
});
