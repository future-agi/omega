/**
 * SOC-F2 chat forge (chat-forge-wiring.ts), through `omega chat` in line mode on a scripted model at 127.0.0.1, in a
 * fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. Each case fails on 8b6271a28, where the chat built its forge with no
 * store, no health, no approval, no governed seam and no tool_search sync:
 *  - F-L09-06: a tool forged in one session is restored by the next, listed by /forge, and callable;
 *    `--forged-tool-store <path>` is honoured; the team-written entries of the shared file are kept;
 *  - SW-TOOLS-02: tool_search finds a forged tool in a later turn, by name and by its description;
 *  - F-L09-05: --forge-governed prints its notice, writes its ledger under .omega and names the governed gate;
 *  - SW-TOOLS-08 (chat half): improve_tool repairs a tool that failed 3 of 3 calls and stores v2;
 *  - SURF-06 / SW-TOOLS-15 / SW-TOOLS-03 (chat half): /forge with the flag off, the /tools rows, the forge_tool card.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  LocalSandbox,
  NoopSandbox,
  OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL,
  forgedToolRecordToJson,
  makeForgedToolRecord,
  type ModelProvider,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import {
  ChatWorkspaceForgedToolStore,
  CHAT_FORGE_UNHEALTHY_MIN_CALLS,
  chatForgeStatusOf,
  readChatForgedToolNames,
  resolveChatForgedToolStorePath,
  type ChatForgeHostOptions
} from "./chat-forge-wiring.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import type { ChatCommandIo } from "./types.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiMessage } from "./tui/types.js";
import { forgeToolCardSummary } from "./forge-surface.js";
import { FORGED_TOOL_NAME_HELD_BY_FORGE_REASON, ForgedToolStore } from "./forged-tools-store.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  call,
  freshChatRoot,
  isDiagnoseRequest,
  isWriterRequest,
  runChatSession,
  startScriptedModel,
  writerReply,
  type ChatForgeSandboxRoot,
  type ScriptedModel,
  type ScriptedReply,
  type ScriptedRequest
} from "./chat-forge-scripted.test-helper.js";

const COUNT_WORDS = writerReply(
  "count_words",
  "return { words: String(input.text).trim().split(/\\s+/).filter(Boolean).length };",
  [{ name: "five", input: { text: "a b c d e" }, assertion: "equals", expected: { words: 5 } }],
  "Count the words in a text"
);

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

async function setup(prefix: string, answer: (r: ScriptedRequest) => ScriptedReply): Promise<{ root: ChatForgeSandboxRoot; model: ScriptedModel }> {
  const root = freshChatRoot(prefix);
  disposers.push(() => root.dispose());
  const model = await startScriptedModel(answer);
  disposers.push(() => model.close());
  return { root, model };
}

const last = (r: ScriptedRequest): string => r.toolResultTexts.at(-1) ?? "";
const approveAll = (): boolean => true;

/** Turn 1 forges count_words and calls it; a turn naming "previous" searches by name, then by query, then calls it. */
function searchingAgent(r: ScriptedRequest): ScriptedReply {
  if (isWriterRequest(r)) return COUNT_WORDS;
  if (isDiagnoseRequest(r)) return { text: "{}" };
  const done = r.callsSinceUser;
  if (r.lastUser.includes("previous")) {
    const searches = done.filter((name) => name === "tool_search").length;
    if (searches === 0) return call("tool_search", { names: ["count_words"] });
    if (searches === 1) return call("tool_search", { query: "count the words in a text" });
    if (!done.includes("count_words")) return call("count_words", { text: "a b c" });
    return { text: `ANSWER2: ${last(r)}` };
  }
  if (!done.includes("forge_tool")) return call("forge_tool", { capability: "count_words", reason: "No tool counts words." });
  if (!done.includes("count_words")) return call("count_words", { text: "the quick brown fox jumps" });
  return { text: `ANSWER1: ${last(r)}` };
}

const resultsOf = (model: ScriptedModel, tool: string): string[] => model.log
  .filter((entry) => entry.request.callsSinceUser.at(-1) === tool)
  .map((entry) => last(entry.request));

describe("F-L09-06: forged tools are kept between sessions", () => {
  it("session 1 forges count_words; session 2 lists it in /forge, finds it with tool_search and calls it", async () => {
    const { root, model } = await setup("socf2-keep-", searchingAgent);
    const args = ["--forge-tools", "--trust-directory", "trusted"];
    const first = await runChatSession({ root, model, args, input: ["Count the words in 'the quick brown fox jumps' with a tool."], confirm: approveAll });
    expect(first.code).toBe(0);
    const storePath = path.join(root.project, ".omega", "forged-tools.json");
    expect(existsSync(storePath)).toBe(true);
    const stored = JSON.parse(readFileSync(storePath, "utf8")) as { name: string; protocol: string; version: number }[];
    expect(stored.map((r) => [r.name, r.protocol, r.version])).toEqual([["count_words", OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL, 1]]);

    const writerCallsBefore = model.log.filter((e) => isWriterRequest(e.request)).length;
    const second = await runChatSession({ root, model, args, input: ["/forge", "Count the words in 'a b c' with the tool from the previous session."], confirm: approveAll });
    expect(second.text).toContain("count_words  v1 · restored");
    expect(second.text).toContain(`Kept between sessions in ${storePath}`);
    expect(second.text).toContain("Approval: this directory is trusted: forge_tool, improve_tool and every call of a forged tool ask first, except in full-access mode.");
    // Restored, not forged again: no writer request in session 2, and the call ran.
    expect(model.log.filter((e) => isWriterRequest(e.request)).length).toBe(writerCallsBefore);
    expect(resultsOf(model, "tool_search")[0]).toContain("\"count\":1");
    expect(resultsOf(model, "count_words").at(-1)).toBe("{\"words\":3}");
    // Every forged-tool call asked first (on-risk policy): one question per count_words call, in both sessions.
    const asked = [...first.questions, ...second.questions].filter((q) => q.command.startsWith("count_words"));
    expect(asked).toHaveLength(2);
    expect(asked.every((q) => q.risk === "high")).toBe(true);
  }, 180_000);

  it("--forged-tool-store <path> is the store, relative to the workspace", async () => {
    const { root, model } = await setup("socf2-store-", searchingAgent);
    await runChatSession({ root, model, args: ["--forge-tools", "--trust-directory", "trusted", "--forged-tool-store", "shared/tools.json"], input: ["Count the words in 'x y' with a tool."], confirm: approveAll });
    expect(readChatForgedToolNames(path.join(root.project, "shared", "tools.json"))).toEqual(["count_words"]);
    expect(existsSync(path.join(root.project, ".omega", "forged-tools.json"))).toBe(false);
    expect(existsSync(path.join(root.project, "shared", "forged-tool-health.json"))).toBe(true);
  }, 120_000);
});

describe("SW-TOOLS-02: tool_search finds a forged tool in a later turn", () => {
  it("turn 2: by name it returns count 1, and the query 'count the words in a text' ranks count_words first", async () => {
    const { root, model } = await setup("socf2-search-", searchingAgent);
    await runChatSession({
      root,
      model,
      args: ["--forge-tools", "--trust-directory", "trusted"],
      input: ["Count the words in 'the quick brown fox jumps' with a tool.", "Count the words in 'a b c' with the tool from the previous turn."],
      confirm: approveAll
    });
    const [byName, byQuery] = resultsOf(model, "tool_search").map((text) => JSON.parse(text) as { count: number; results: { name: string }[] });
    expect(byName).toMatchObject({ count: 1, results: [{ name: "count_words" }] });
    expect(byQuery!.results[0]!.name).toBe("count_words");
  }, 180_000);
});

describe("F-L09-05: --forge-governed", () => {
  it("prints the notice, writes the ledger under .omega, and the forge_tool result names the governed gate", async () => {
    const { root, model } = await setup("socf2-governed-", (r) => {
      if (isWriterRequest(r)) return COUNT_WORDS;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      return !r.callsSinceUser.includes("forge_tool") ? call("forge_tool", { capability: "count_words", reason: "none" }) : { text: `ANSWER: ${last(r)}` };
    });
    const run = await runChatSession({ root, model, args: ["--forge-tools", "--forge-governed", "--trust-directory", "trusted"], input: ["Count the words in 'a b c' with a tool.", "/forge"], confirm: approveAll });
    const ledger = path.join(root.project, ".omega", "promotions.jsonl");
    expect(run.text).toContain(`--forge-governed: forged-tool adoption is decided by the promotion kernel (empowerment-probed, refusals durable at ${ledger})`);
    expect(run.text).toContain("every call of one still asks first, except in full-access mode.");
    expect(existsSync(ledger)).toBe(true);
    expect(resultsOf(model, "forge_tool")[0]).toMatch(/governed (promotion gate|admission refused it)/);
    expect(run.text).toContain(`Governed: adoption is decided by the promotion kernel; ledger ${ledger}.`);
  }, 120_000);

  it("a real launch (no injected stdout) prints the governed notice to the terminal", async () => {
    const { root, model } = await setup("socf2-governed-real-", () => ({ text: "ok" }));
    const printed: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => (printed.push(String(chunk)), true));
    try {
      await runChatSession({ root, model, args: ["--forge-tools", "--forge-governed", "--trust-directory", "trusted"], input: [], injectStdout: false });
    } finally {
      spy.mockRestore();
    }
    expect(printed.join("")).toContain("--forge-governed: forged-tool adoption is decided by the promotion kernel");
  }, 60_000);

  it("--forge-governed without --forge-tools says the forge is off", async () => {
    const { root, model } = await setup("socf2-governed-off-", () => ({ text: "ok" }));
    const run = await runChatSession({ root, model, args: ["--forge-governed", "--trust-directory", "trusted"], input: [] });
    expect(run.text).toContain("--forge-governed needs --forge-tools: the forge is off this session, so there is nothing to govern.");
  }, 60_000);
});

describe("SW-TOOLS-08 (chat half): improve_tool repairs a tool that keeps failing", () => {
  it(`a forged tool fails ${CHAT_FORGE_UNHEALTHY_MIN_CALLS} of ${CHAT_FORGE_UNHEALTHY_MIN_CALLS} calls; improve_tool answers 'repaired [count_words]' and v2 is in the store`, async () => {
    // v1 passes its test and the probe on short inputs and throws on every real (longer) text.
    const v1 = writerReply("count_words", "if (String(input.text).length > 9) throw new Error('text too long'); return { words: String(input.text).trim().split(/\\s+/).filter(Boolean).length };",
      [{ name: "five", input: { text: "a b c d e" }, assertion: "equals", expected: { words: 5 } }]);
    const { root, model } = await setup("socf2-improve-", (r) => {
      if (isWriterRequest(r)) return r.lastUser.includes("UNHEALTHY") ? COUNT_WORDS : v1;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      const done = r.callsSinceUser;
      if (r.lastUser.includes("improve")) return !done.includes("improve_tool") ? call("improve_tool", { toolName: "count_words", reason: "the user asked" }) : { text: `ANSWER: ${last(r)}` };
      if (r.lastUser.includes("Forge")) return !done.includes("forge_tool") ? call("forge_tool", { capability: "count_words", reason: "none" }) : { text: "forged" };
      // A later run offers a forged tool after its first tool turn on this base (SOC-F1 offers it from the first request).
      if (!done.includes("tool_search")) return call("tool_search", { names: ["count_words"] });
      return !done.includes("count_words") ? call("count_words", { text: r.lastUser }) : { text: `ANSWER: ${last(r)}` };
    });
    await runChatSession({
      root,
      model,
      args: ["--forge-tools", "--forge-tools-in-process", "--trust-directory", "trusted"],
      input: [
        "Forge a word counter.",
        "Count the words in 'the quick brown fox jumps' please.",
        "Count the words in 'one two three four five six' please.",
        "Count the words in 'seven eight nine ten eleven' please.",
        "improve your tools"
      ],
      confirm: approveAll
    });
    const failures = resultsOf(model, "count_words");
    expect(failures).toHaveLength(3);
    expect(failures.every((text) => text.includes("text too long"))).toBe(true);
    expect(resultsOf(model, "improve_tool")[0]).toContain("improve_tool: repaired [count_words], retired []");
    const stored = JSON.parse(readFileSync(path.join(root.project, ".omega", "forged-tools.json"), "utf8")) as { name: string; version: number; code: string }[];
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ name: "count_words", version: 2 });
    expect(stored[0]!.code).not.toContain("text too long");
  }, 240_000);
});

describe("surfaces: /forge, /tools and the forge_tool card", () => {
  it("with the flag off /forge says 'forge_tool: off; 0 saved tools loaded' and names the tools the forge saved here", async () => {
    const { root, model } = await setup("socf2-forge-off-", () => ({ text: "ok" }));
    const storePath = resolveChatForgedToolStorePath([], root.project).path;
    new ChatWorkspaceForgedToolStore(storePath).save([makeForgedToolRecord({ name: "count_words", description: "Count words", inputSchemaProperties: {}, code: "function count_words(input) { return 1; }" })]);
    const run = await runChatSession({ root, model, args: ["--trust-directory", "trusted"], input: ["/forge"] });
    expect(run.text).toContain("forge_tool: off; 0 saved tools loaded");
    expect(run.text).toContain("Saved by the forge in .omega/forged-tools.json: count_words; they load with --forge-tools.");
    expect(run.text).not.toContain("Tool forge: disabled");
  }, 60_000);

  it("/tools lists forge_tool, improve_tool and the forged tool; the card says adopted, or not adopted with the reason", async () => {
    const failing = writerReply("reverse_text", "return { reversed: 'wrong' };", [{ name: "ab", input: { text: "ab" }, assertion: "equals", expected: { reversed: "ba" } }]);
    const { root, model } = await setup("socf2-tools-", (r) => {
      if (isWriterRequest(r)) return /reverse/.test(r.lastUser) ? failing : COUNT_WORDS;
      if (isDiagnoseRequest(r)) return { text: "{}" };
      const want = r.lastUser.includes("Reverse") ? "reverse_text" : "count_words";
      return !r.callsSinceUser.includes("forge_tool") ? call("forge_tool", { capability: want, reason: "none" }) : { text: `ANSWER: ${last(r)}` };
    });
    const run = await runChatSession({
      root,
      model,
      args: ["--forge-tools", "--forge-tools-in-process", "--trust-directory", "trusted"],
      input: ["Count words with a tool.", "/tools --json", "Reverse 'ab' with a tool."],
      confirm: approveAll
    });
    const inventory = run.text.split("\n").find((line) => line.includes("\"protocol\":\"omega-chat-tools/v0\""));
    const rows = (JSON.parse(inventory!) as { tools: { name: string; risk: string }[] }).tools;
    for (const name of ["forge_tool", "improve_tool", "count_words"]) expect(rows.map((row) => row.name)).toContain(name);
    expect(rows.find((row) => row.name === "count_words")?.risk).toBe("high");
    expect(run.text).toContain("↳ forge_tool adopted count_words");
    expect(run.text).toMatch(/↳ forge_tool not adopted: [^\n]*failed/);
    expect(run.text).not.toContain("↳ forge_tool ok");
  }, 180_000);
});

/** A provider whose every reply is the code writer's count_words tool (the forge's only model call here). */
function writerProvider(): ModelProvider {
  const reply = (): ModelResponse => ({ content: (COUNT_WORDS as { text: string }).text });
  return {
    id: "fixture",
    supports: ["text"],
    generate: async () => reply(),
    async *stream(): AsyncIterable<ModelStreamEvent> { yield { kind: "model.stream.completed", response: reply() }; }
  } as ModelProvider;
}

function runtimeFor(io: ChatCommandIo, forgeHost?: ChatForgeHostOptions["forgeHost"]) {
  const provider = writerProvider();
  return createChatOmegaRuntime({
    args: ["--lean"],
    cfgArgs: ["--forge-tools", "--forge-tools-in-process"],
    provider,
    model: provider.id,
    tools: [],
    memory: new InMemoryMemoryStore(),
    approveTool: () => ({ approved: true }),
    sandboxFactory: () => new NoopSandbox(),
    trace: new InMemoryTraceSink(),
    isTty: false,
    json: false,
    io,
    ...(forgeHost !== undefined ? { forgeHost } : {})
  });
}

describe("createChatOmegaRuntime's forge, by host", () => {
  it("the full-screen terminal's host shape (a workspace, no writeNote): the store is the workspace's, and nothing is written to stdout", async () => {
    const root = freshChatRoot("socf2-tui-host-");
    disposers.push(() => root.dispose());
    // The workspace's `.omega/forged-tools.json` is opened only in a trusted folder.
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "socf2-tui-host-trust", env: process.env });
    // The governed notice exists here; with no writeNote and no injected stdout it must not reach this process's stdout
    // (the full-screen terminal owns the screen).
    const spy = vi.spyOn(process.stdout, "write");
    const runtime = runtimeFor({ env: { ...process.env, OMEGA_FORGE_GOVERNED: "1" } }, { workspaceRoot: root.project });
    const writes = spy.mock.calls.map((args) => String(args[0])).filter((text) => text.includes("forge-governed"));
    spy.mockRestore();
    const forged = await runtime.app.runtime.tools.get("forge_tool")!.execute({ capability: "count_words", reason: "none" }, {} as never);
    expect(forged).toMatchObject({ adopted: true });
    expect(readChatForgedToolNames(path.join(root.project, ".omega", "forged-tools.json"))).toEqual(["count_words"]);
    expect(writes).toEqual([]);
    expect(chatForgeStatusOf(runtime.app.runtime.toolForgeEngine)?.storePath).toBe(path.join(root.project, ".omega", "forged-tools.json"));
  });

  it("the full-screen terminal names its workspace to the forge: /forge says the tools are kept in its store", async () => {
    const root = freshChatRoot("socf2-tui-");
    disposers.push(() => root.dispose());
    // The workspace's `.omega/forged-tools.json` is opened only in a trusted folder.
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "socf2-tui-trust", env: process.env });
    const messages: TuiMessage[] = [];
    const handlers: TuiEventHandlers = {
      onMessage: (m) => messages.push(m), onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
      onStatus: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
    };
    // A real launch injects no io.workspace: the controller's workspaceRoot is the only place the directory is named.
    const controller = createLiveTuiController({
      io: { provider: writerProvider(), memory: new InMemoryMemoryStore() },
      args: ["--model", "fixture", "--forge-tools", "--no-society-roster-seed"],
      workspaceRoot: root.project
    });
    disposers.push(async () => { await (controller.shutdown?.() ?? controller.stop()); });
    await controller.start(handlers);
    controller.dispatchSlash!("/forge");
    const store = path.join(root.project, ".omega", "forged-tools.json");
    await vi.waitFor(() => expect(messages.some((m) => m.role === "system" && m.text.includes(`Kept between sessions in ${store}`))).toBe(true), { timeout: 30_000 });
  }, 60_000);

  it("a host that names no workspace gets a session-only forge: no store, and no file in the current directory", async () => {
    const before = existsSync(path.join(process.cwd(), ".omega", "forged-tools.json"));
    const runtime = runtimeFor({});
    const forged = await runtime.app.runtime.tools.get("forge_tool")!.execute({ capability: "count_words", reason: "none" }, {} as never);
    expect(forged).toMatchObject({ adopted: true });
    expect(chatForgeStatusOf(runtime.app.runtime.toolForgeEngine)?.storePath).toBeUndefined();
    expect(existsSync(path.join(process.cwd(), ".omega", "forged-tools.json"))).toBe(before);
  });
});

describe("chat-forge-wiring units", () => {
  it("the workspace store keeps the full-screen terminal's team-written entries when it saves", () => {
    const root = freshChatRoot("socf2-store-unit-");
    disposers.push(() => root.dispose());
    const file = path.join(root.project, ".omega", "forged-tools.json");
    const team = { name: "token_bucket_admit", description: "team tool", code: "function run(input){ return 1; }", tests: [{ name: "t", input: {}, expected: 1 }], testResultDigest: "abc" };
    new ChatWorkspaceForgedToolStore(file).save([]);
    writeFileSync(file, JSON.stringify([team]));
    const store = new ChatWorkspaceForgedToolStore(file);
    expect(store.load()).toEqual([]);
    store.save([makeForgedToolRecord({ name: "count_words", description: "Count words", inputSchemaProperties: {}, code: "function count_words(){return 1;}" })]);
    const entries = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
    expect(entries[0]).toEqual(team);
    expect(entries[1]).toMatchObject(forgedToolRecordToJson(store.load()[0]!));
  });

  it("the full-screen terminal's team-tool store neither attaches nor reports the forge's records", () => {
    const root = freshChatRoot("socf2-tui-store-");
    disposers.push(() => root.dispose());
    const file = path.join(root.project, ".omega", "forged-tools.json");
    new ChatWorkspaceForgedToolStore(file).save([makeForgedToolRecord({ name: "count_words", description: "Count words", inputSchemaProperties: {}, code: "function count_words(){return 1;}" })]);
    const tui = new ForgedToolStore(file);
    expect(tui.load()).toEqual([]);
    expect(tui.lastNotAttached).toEqual([]);
  });

  // Verify HIGH-1: the team store's save rebuilt the file from its own admission check, which refuses code that names
  // `.omega` or `globalThis`, and let a team tool replace a forge record of the same name.
  describe("the full-screen terminal's team-tool save keeps every forge record as it is", () => {
    const forgeRecord = (name: string, code: string) => makeForgedToolRecord({ name, description: `${name} for the test`, inputSchemaProperties: {}, code });
    const teamTool = (name: string) => ({ name, description: "adds a and b", code: "function run(input){ return input.a + input.b; }", tests: [{ name: "adds 2 and 3", input: { a: 2, b: 3 }, expected: 5 }] });
    const forgeEntries = (file: string): unknown[] => (JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[]).filter((entry) => entry["protocol"] === OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL);
    const setUp = (prefix: string) => {
      const root = freshChatRoot(prefix);
      disposers.push(() => root.dispose());
      const sandboxRoot = path.join(root.root, "sandbox");
      mkdirSync(sandboxRoot);
      return { file: path.join(root.project, ".omega", "forged-tools.json"), sandbox: new LocalSandbox({ mode: "local", root: sandboxRoot, inheritEnv: false }) };
    };

    it("records its admission check refuses stay, a team tool named like a forge record is refused before its tests run, another is saved", async () => {
      const { file, sandbox } = setUp("socf2-tui-store-save-");
      new ChatWorkspaceForgedToolStore(file).save([
        forgeRecord("count_words", "function count_words(input) { return 1; }"),
        forgeRecord("read_notes", "function read_notes(input) { return '.omega/notes.md'; }"),
        forgeRecord("fetch_page", "async function fetch_page(input) { return (await globalThis.fetch(input.url)).status; }"),
        forgeRecord("rotate", "function rotate(input) { return 0; }")
      ]);
      const before = forgeEntries(file);
      const asked: string[] = [];
      const result = await new ForgedToolStore(file).add([teamTool("rotate"), teamTool("sum_pair")], sandbox, { approve: async (tool) => { asked.push(tool.name); return { approved: true as const }; } });
      expect(new ChatWorkspaceForgedToolStore(file).load().map((record) => record.name)).toEqual(["count_words", "read_notes", "fetch_page", "rotate"]);
      expect(forgeEntries(file)).toEqual(before);
      expect(new ForgedToolStore(file).load().map((tool) => tool.name)).toEqual(["sum_pair"]);
      expect(asked).toEqual(["sum_pair"]);
      expect(result.saved).toEqual([{ name: "sum_pair", tests: 1 }]);
      expect(result.refused).toEqual([{ name: "rotate", reason: FORGED_TOOL_NAME_HELD_BY_FORGE_REASON }]);
    }, 30_000);

    it("a name the forge adopts while the team tool's tests run is refused at the write, and the forge record stays", async () => {
      const { file, sandbox } = setUp("socf2-tui-store-late-");
      const forgeStore = new ChatWorkspaceForgedToolStore(file);
      forgeStore.save([forgeRecord("count_words", "function count_words(input) { return 1; }")]);
      const approve = async () => {
        forgeStore.save([...forgeStore.load(), forgeRecord("late_pair", "function late_pair(input) { return 2; }")]);
        return { approved: true as const };
      };
      const result = await new ForgedToolStore(file).add([teamTool("late_pair")], sandbox, { approve });
      expect(result).toEqual({ saved: [], refused: [{ name: "late_pair", reason: FORGED_TOOL_NAME_HELD_BY_FORGE_REASON }] });
      expect(forgeStore.load().map((record) => record.name)).toEqual(["count_words", "late_pair"]);
      expect(new ForgedToolStore(file).load()).toEqual([]);
    }, 30_000);
  });

  it("forgeToolCardSummary reads adopted and the reason", () => {
    expect(forgeToolCardSummary("forge_tool", { ok: true, adopted: true, hint: "[TOOL-FORGE] Forged + adopted a new tool \"count_words\" for x" })).toBe("adopted count_words");
    expect(forgeToolCardSummary("forge_tool", { ok: true, adopted: false, message: "forge_tool: ran for \"x\" but did not adopt a tool: forge budget spent (3)." })).toBe("not adopted: forge budget spent (3)");
    expect(forgeToolCardSummary("improve_tool", { ok: true, message: "improve_tool: repaired [a], retired []." })).toBe("repaired [a], retired []");
    expect(forgeToolCardSummary("file_read", { adopted: true })).toBeUndefined();
  });
});
