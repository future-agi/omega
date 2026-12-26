/** A hint about a call names it by what identifies it: no request holds the arguments of a long call a second time. */
import { describe, expect, it } from "vitest";
import { briefArguments, briefStep } from "./brief-step.js";
import { ProviderRegistry } from "./models.js";
import { RuntimeCuriosity } from "./runtime-curiosity.js";
import { RuntimeToolSkill } from "./runtime-tool-skill.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, Message, ToolCall } from "./types.js";

const call = (name: string, args: JsonObject): ToolCall => ({ id: name, name, arguments: args });
const named = (...calls: ToolCall[]): string => {
  const args = (value: unknown): string => JSON.stringify(value);
  return briefStep(calls.map((one) => `${one.name}:${args(one.arguments)}`).join("|"), calls, args);
};
const long = "some words of a long file\n".repeat(4_000);

describe("the name of a step", () => {
  it("is the step itself when it is short", () => {
    expect(named(call("file_read", { path: "a.txt" }), call("file_list", {}))).toBe(
      'file_read:{"path":"a.txt"}|file_list:{}',
    );
    expect(briefArguments('{"path":"a.txt"}', { path: "a.txt" })).toBe('{"path":"a.txt"}');
  });

  it.each<[ToolCall, string]>([
    [call("file_write", { content: long, path: "docs/a.md" }), "file_write docs/a.md"],
    [call("edit_file", { file_path: "src/b.ts", oldString: long }), "edit_file src/b.ts"],
    [call("shell", { command: `python3 - "a b"\n${long}` }), 'shell python3 - "a b"'],
    [
      call("shell", { command: "bash", args: ["-c", `echo one\n${long}`] }),
      "shell bash -c echo one",
    ],
    [call("shell", { command: "word ".repeat(1_000) }), `shell ${"word ".repeat(24).trimEnd()} …`],
    [call("remember", { text: long }), "remember some words of a long file"],
    [call("send", { body: { text: long } }), "send"],
  ])("names a long call by its file, the first line of its command or the like", (one, name) => {
    const { length } = JSON.stringify(one.arguments);
    expect(named(one)).toBe(`${name} (${length} characters)`);
  });

  it("holds no part of a word that is too long", () => {
    const word = `made-up-${"x".repeat(400)}`;
    for (const args of [
      { command: `curl -H ${word}` },
      { command: word },
      { query: word },
      { path: word },
    ])
      expect(named(call("tool", args))).not.toContain("made-up");
  });

  it("names five calls of a step and counts the others", () => {
    const step = Array.from({ length: 12 }, (_, at) =>
      call("file_read", { path: `file-${at}.txt` }),
    );
    expect(named(...step)).toBe(
      `${[0, 1, 2, 3, 4].map((at) => `file_read:{"path":"file-${at}.txt"}`).join("|")}|7 more`,
    );
  });
});

/** The requests of a run whose model makes these calls, one in each step. A write below `docs/` fails. */
async function requestsOf(
  steps: readonly ToolCall[],
  hints: Partial<OmegaRuntimeOptions>,
): Promise<string[]> {
  const requests: string[] = [];
  const tool = (name: string, execute: (input: JsonObject) => Promise<JsonObject>) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} } as const,
    execute,
  });
  const runtime = new OmegaRuntime({
    maxTurns: 30,
    ...hints,
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate({ messages }: { readonly messages: readonly Message[] }) {
        requests.push(JSON.stringify(messages));
        const next = steps[requests.length - 1];
        if (next === undefined) return { content: "done" };
        return { content: "", toolCalls: [{ ...next, id: `call-${requests.length}` }] };
      },
    }),
    tools: new ToolRegistry()
      .register(
        tool("file_write", async (input) => {
          if (String(input.path).startsWith("docs/")) throw new Error("no such folder");
          return { written: true };
        }),
      )
      .register(tool("file_read", async (input) => ({ read: String(input.path) }))),
  });
  await runtime.run(
    {
      id: "hint",
      name: "Hint",
      model: "scripted",
      instructions: "Do it.",
      tools: ["file_write", "file_read"],
      sandbox: { mode: "none" },
    },
    { input: "Write the file." },
  );
  return requests;
}

describe("a request behind a long call that failed", () => {
  const write = (path: string): ToolCall => call("file_write", { content: long, path });
  const reads = [1, 2, 3].map((at) => call("file_read", { path: `${at}.txt` }));
  const line = JSON.stringify(long).slice(1, 60);

  it.each<[string, Partial<OmegaRuntimeOptions>, string]>([
    ["[CURIOSITY]", { curiosity: new RuntimeCuriosity({ baseSeed: 1 }) }, "file_write docs/a.md ("],
    ["[TOOL-SKILL]", { toolSkill: new RuntimeToolSkill() }, "on args `docs/a.md ("],
  ])(
    "%s names the file, and the text stands there once for each call",
    async (hint, maker, name) => {
      const steps = [
        write("docs/a.md"),
        write("docs/a.md"),
        write("docs/a.md"),
        write("a.md"),
        ...reads,
      ];
      const requests = await requestsOf([...steps, write("docs/a.md"), ...reads], maker);
      expect(requests.length).toBeGreaterThan(8);
      expect(requests.some((request) => request.includes(hint))).toBe(true);
      expect(requests.some((request) => request.includes(name))).toBe(true);
      for (const request of requests) {
        const calls = request.split('"name":"file_write"').length - 1;
        expect(request.length).toBeLessThan((calls + 0.2) * JSON.stringify(long).length + 20_000);
        if (calls === 0) expect(request).not.toContain(line);
      }
    },
  );
});
