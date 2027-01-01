import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  agent,
  createCoreAgentToolkit,
  createOmega,
  LocalSandbox,
  type JsonObject,
  type ModelProvider,
  type ToolCall,
  type ToolDefinition,
} from "./index.js";

// Every call logs when it starts and ends. A started call stays open until as many calls are open as the test looks for,
// and otherwise for a while, so a call that may join does, however slow the machine is.

const root = mkdtempSync(path.join(tmpdir(), "omega-overlap-"));
writeFileSync(path.join(root, "a.txt"), "alpha\n");
writeFileSync(path.join(root, "b.md"), "beta\n");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function logged(tools: readonly ToolDefinition[], wanted: number) {
  const log: string[] = [];
  let open: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let atOnce = 0;
  let mostAtOnce = 0;
  const release = () => {
    clearTimeout(timer);
    const waiting = open;
    open = [];
    for (const go of waiting) go();
  };
  const hold = (): Promise<void> =>
    new Promise((resolve) => {
      open.push(resolve);
      clearTimeout(timer);
      timer = setTimeout(release, 400);
      if (open.length >= wanted) release();
    });
  const wrapped = tools.map((tool) => ({
    ...tool,
    execute: async (input: JsonObject, context: Parameters<ToolDefinition["execute"]>[1]) => {
      const name = `${tool.name} ${String(input.name ?? input.pattern ?? input.path ?? input.command)}`;
      log.push(`+${name}`);
      atOnce += 1;
      mostAtOnce = Math.max(mostAtOnce, atOnce);
      await hold();
      const result = await tool.execute(input, context);
      atOnce -= 1;
      log.push(`-${name}`);
      return result;
    },
  })) as ToolDefinition[];
  return { log, wrapped, most: () => mostAtOnce };
}

async function run(
  wanted: ReadonlyArray<readonly [string, JsonObject]>,
  extra: readonly ToolDefinition[] = [],
  options: JsonObject = {},
  openAtOnce = 2,
) {
  const toolkit = createCoreAgentToolkit({
    permissionEnforcement: false,
    allowNetwork: false,
    shellApproval: { mode: "never", reason: "test" },
    editApproval: { mode: "never", reason: "test" },
  });
  const names = new Set([...wanted.map(([name]) => name)]);
  const { log, wrapped, most } = logged(
    [...toolkit, ...extra].filter(({ name }) => names.has(name)),
    openAtOnce,
  );
  const toolCalls: ToolCall[] = wanted.map(([name, args], index) => ({
    id: `call-${index}`,
    name,
    arguments: args,
  }));
  let results: string[] = [];
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(request) {
      const answered = request.messages.filter(({ role }) => role === "tool");
      if (answered.length === 0) return { content: "", toolCalls };
      results = answered.map(
        ({ toolCallId, content }) => `${toolCallId} ${typeof content === "string" ? content : ""}`,
      );
      return { content: "done" };
    },
  };
  const app = createOmega({
    autoTracing: false,
    providers: [provider],
    sandboxFactory: () => new LocalSandbox(root),
    agents: [agent({ id: "a", name: "A", instructions: "Go.", model: "scripted", tools: wrapped })],
    toolConcurrency: 4,
    ...options,
  });
  await app.run("go");
  return { log, results, most: most() };
}

describe("the searches of one turn", () => {
  it("overlap with the other searches, four at a time, and answer in the order they were asked", async () => {
    const wanted = [
      ["find_files", { name: "*.txt" }],
      ["grep", { pattern: "alpha" }],
      ["find_files", { name: "*.md" }],
      ["grep", { pattern: "beta" }],
      ["find_files", { name: "*.none" }],
      ["grep", { pattern: "nothing" }],
    ] as const;
    const { results, most } = await run(wanted, [], {}, 4);
    expect(most).toBe(4);
    expect(results.map((result) => result.split(" ")[0])).toEqual(
      wanted.map((_, index) => `call-${index}`),
    );
    expect(results[0]).toContain("a.txt");
    expect(results[1]).toContain("alpha");
    expect(results[2]).toContain("b.md");
    expect(results[3]).toContain("beta");
  });

  it("overlap with file_read only when results are not screened", async () => {
    // Screened, a flagged result can make a later file_read of the turn ask first, so each waits for the calls before it.
    const wanted = [
      ["find_files", { name: "*.txt" }],
      ["file_read", { path: "a.txt" }],
      ["file_read", { path: "b.md" }],
    ] as const;
    expect((await run(wanted)).most).toBe(1);
    expect((await run(wanted, [], { screenUntrustedToolResults: false }, 3)).most).toBe(3);
  });

  it("run an exact repeat after the call it repeats, which still says that nothing changed", async () => {
    const { log, results } = await run([
      ["find_files", { name: "*.txt", path: "." }],
      ["find_files", { path: ".", name: "*.txt" }],
    ]);
    expect(log).toEqual([
      "+find_files *.txt",
      "-find_files *.txt",
      "+find_files *.txt",
      "-find_files *.txt",
    ]);
    expect(results[1]).toContain("unchangedSincePriorCall");
  });

  it("never overlap with an edit or a command, and see what it changed", async () => {
    const { log, results } = await run([
      ["find_files", { name: "*.new" }],
      ["shell", { command: "touch c.new" }],
      ["find_files", { name: "*.new" }],
      ["edit_file", { path: "a.txt", oldString: "alpha", newString: "gamma" }],
      ["file_read", { path: "a.txt" }],
    ]);
    const order = [
      "find_files *.new",
      "shell touch c.new",
      "find_files *.new",
      "edit_file a.txt",
      "file_read a.txt",
    ];
    expect(log).toEqual(order.flatMap((name) => [`+${name}`, `-${name}`]));
    expect(results[0]).not.toContain('c.new"');
    expect(results[2]).toContain("c.new");
    expect(results[4]).toContain("gamma");
  });

  it("stay in order beside a call that may change state in a batch", async () => {
    const counter = {
      name: "count_up",
      description: "Counts.",
      inputSchema: { type: "object", properties: { name: { type: "string" } } },
      isConcurrencySafe: () => true,
      execute: async () => ({ ok: true }),
    } as unknown as ToolDefinition;
    const { log } = await run(
      [
        ["find_files", { name: "*.txt" }],
        ["count_up", { name: "1" }],
        ["find_files", { name: "*.md" }],
      ],
      [counter],
      { screenUntrustedToolResults: false },
    );
    expect(log.map((entry) => entry[0]).join("")).toBe("+-+-+-");
  });
});
