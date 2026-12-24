import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolResult,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { createEventStream } from "../event-stream.js";
import { approvalDeclineReason, withoutScriptLines } from "./approval-decline-copy.js";
import { renderToolResultCard, toolResultForStdout, toToolResultRecord } from "./stream-records.js";
import type { ChatCommandIo } from "./types.js";

/** The refusal as it is without its lines for a script, and as stdout had it before there were any. */
const PLAIN =
  "no_interactive_channel: no interactive channel was available to approve this high-risk command (x).\nRerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.";
const refusal = (protectedPath: boolean, powerShell: boolean, factor?: string): string =>
  approvalDeclineReason(
    "this high-risk command (x)",
    "no_interactive_channel",
    "",
    protectedPath,
    powerShell,
    factor,
  );
const FLAG = "`--dangerously-allow-all-tools`";
const failed = (error: string): ToolResult => ({
  id: "c",
  name: "shell",
  ok: false,
  content: null,
  error,
});
const sink = (isTTY = false) => {
  const written: string[] = [];
  return {
    stream: { isTTY, write: (text: string) => written.push(text) > 0 },
    text: () => written.join(""),
  };
};

describe("what a refusal says to a script", () => {
  const cases = [
    ["a recursive delete", refusal(false, false, "recursive_force_remove"), 1],
    ["a protected path", refusal(true, false), 1],
    ["PowerShell", refusal(false, true), 1],
    ["PowerShell and a protected path", refusal(true, true, "file_write"), 2],
    ["a line too large to be checked", refusal(false, false, "too_large_to_grade"), 1],
  ] as const;

  it.each(cases)("%s: names the flag on its own line, after the refusal", (_name, text, lines) => {
    const { refusal: shown, script } = withoutScriptLines(text);
    expect(shown).toBe(PLAIN);
    // The words that core puts around the refusal of a write stay where they are.
    const around = (error: string) => `Declined: ${error} The write to a.txt did not happen.`;
    expect(withoutScriptLines(around(text))).toEqual({ refusal: around(PLAIN), script });
    expect(script).toHaveLength(lines);
    for (const line of script) expect(line.startsWith("In a script, ")).toBe(true);
    expect(text).toBe([shown, ...script].join("\n"));
  });

  it.each(cases)("%s: stdout keeps its text and stderr gets the lines, once", (_name, text) => {
    const stdout = sink();
    const stderr = sink();
    const io: ChatCommandIo = { stdout: stdout.stream, stderr: stderr.stream };
    for (const json of [false, true, false])
      expect(toolResultForStdout(io, failed(text), json)).toEqual(failed(PLAIN));
    expect(stderr.text()).toBe(`${withoutScriptLines(text).script.join("\n")}\n`);
    expect(stdout.text()).toBe("");
    expect(toToolResultRecord(failed(text))).toEqual(toToolResultRecord(failed(PLAIN)));
  });

  it.each(cases)("%s: a terminal shows the flag on the card", (_name, text, lines) => {
    const stderr = sink();
    const io: ChatCommandIo = { stdout: sink(true).stream, stderr: stderr.stream };
    const card = renderToolResultCard(toolResultForStdout(io, failed(text), false)).split("\n");
    const shown = card.filter((line) => line.startsWith("  │ In a script, "));
    expect(shown).toHaveLength(lines);
    for (const line of shown) expect(line).toContain(FLAG);
    expect(stderr.text()).toBe("");
  });

  it.each(cases)("%s: an event keeps its text", (_name, text) => {
    const rows: string[] = [];
    const event = { traceId: "t", runId: "r", timestamp: "2026-01-01T00:00:00Z" };
    const stream = createEventStream((line) => rows.push(line));
    stream.trace({ ...event, id: "s", kind: "run.started", data: {} });
    for (const [id, error] of [
      ["a", text],
      ["b", PLAIN],
    ] as const)
      stream.trace({
        ...event,
        id,
        kind: "tool.finished",
        data: { callId: "c", name: "shell", ok: false, error },
      });
    expect(rows).toHaveLength(3);
    expect(rows[1]).toBe(rows[2]);
    expect(rows[1]).toContain("ask again to see the approval card.");
  });

  it("leaves every other refusal and result as it is", () => {
    const io: ChatCommandIo = { stdout: sink().stream, stderr: sink().stream };
    for (const error of [PLAIN, `${PLAIN}\nIn a script, start it.`, "In a script, no."])
      expect(toolResultForStdout(io, failed(error), false)).toEqual(failed(error));
    const ok: ToolResult = { id: "c", name: "shell", ok: true, content: { stdout: "x" } };
    expect(toolResultForStdout(io, ok, true)).toBe(ok);
  });
});

describe("omega chat with a refused command and nobody to ask", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-script-lines-"));
    vi.stubEnv("OMEGA_HOME", path.join(root, "home"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const run = async (args: readonly string[], commands: readonly string[]) => {
    const requests: ModelRequest[] = [];
    const calls = commands.map((command, at) => ({
      id: `call-${String(at)}`,
      name: "shell",
      arguments: { command },
    }));
    const answer = (request: ModelRequest): ModelResponse => {
      requests.push(request);
      return request.messages.some(({ role }) => role === "assistant")
        ? { content: "done" }
        : { content: "", toolCalls: calls };
    };
    const provider: ModelProvider = {
      id: "fixture-tools",
      supports: ["text"],
      generate: async (request) => answer(request),
      async *stream(request): AsyncIterable<ModelStreamEvent> {
        const response = answer(request);
        for (const toolCall of response.toolCalls ?? [])
          yield { kind: "model.stream.tool_call", toolCall };
        if (response.content === "done")
          yield { kind: "model.stream.delta", content: response.content };
        yield { kind: "model.stream.completed", response };
      },
    };
    const stdout = sink();
    const stderr = sink();
    const exit = await chatCommand(
      ["--model", "fixture-tools", "--trust-directory", "trusted", ...args],
      {
        stdout: stdout.stream,
        stderr: stderr.stream,
        isTty: false,
        provider,
        workspace: root,
        stdin: (async function* () {
          yield "delete them";
          yield "/exit";
        })(),
      },
    );
    return { exit, stdout: stdout.text(), stderr: stderr.text(), told: JSON.stringify(requests) };
  };

  const modes = [[], ["--json"], ["--json", "--events"]];
  const refused = [
    ["aws s3 rm --recursive s3://b", "aws s3 rm --recursive s3://c"],
    ["ls > log.txt"],
    ["ls > a.txt", "ls > b.txt"],
  ];
  it.each(modes.flatMap((args) => refused.map((commands) => ({ args, commands }))))(
    "$args, $commands: stdout is without the line, stderr has it once, the model reads it",
    async ({ args, commands }) => {
      const { exit, stdout, stderr, told } = await run(args, commands);
      expect(exit).toBe(0);
      if (!args.includes("--events"))
        expect(stdout.split("ask again to see the approval card.").length).toBeGreaterThan(
          commands.length,
        );
      expect(stdout).not.toContain("In a script");
      expect(stderr.split("In a script, start `omega chat` with").length - 1).toBe(1);
      expect(told).toContain("In a script, start `omega chat` with");
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "a line too large to be checked: stderr names a file and the flag, and with either it runs",
    async () => {
      const words = "some ordinary words ";
      const table = JSON.stringify(
        [1, 2, 3, 4, 5].map((id) => ({ id, title: words.repeat(15), text: words.repeat(23) })),
      );
      writeFileSync(path.join(root, "table.json"), table);
      writeFileSync(
        path.join(root, "read.js"),
        "const a = process.argv[2]; const t = a.endsWith('.json') ? require('fs').readFileSync(a, 'utf8') : a;\nconsole.log('rows' + '-read ' + JSON.parse(t).length);\n",
      );
      const quoted = `node read.js '${table}'`;
      const refusedOne = await run([], [quoted]);
      expect(refusedOne.stderr).toBe(
        "In a script, pass the text in a file, or use `--dangerously-allow-all-tools`, which approves every tool call: this command is too large to be checked.\n",
      );
      expect(refusedOne.told).not.toContain("rows-read 5");
      const flag = "--dangerously-allow-all-tools";
      expect((await run([], ["node read.js table.json"])).told).toContain("rows-read 5");
      expect((await run([flag], [quoted])).told).toContain("rows-read 5");
    },
    60_000,
  );
});
