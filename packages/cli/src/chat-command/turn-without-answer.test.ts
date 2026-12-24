/**
 * A turn whose model keeps calling tools in place of its answer, through the real chat command: what chat prints, what
 * `/cost` counts, and how many model calls the turn may make.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createRepeatedCallStop, repeatedCallWithoutAnswer } from "../chat/repeated-call-stop.js";
import { chatCommand } from "../chat-command.js";

vi.setConfig({ testTimeout: 60_000 });

const scratch = mkdtempSync(path.join(tmpdir(), "omega-no-answer-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const USAGE = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };

/** Reads a file on every call, whatever it is told. `limit` ends a run that nothing else stops. */
class ToolLoopProvider implements ModelProvider {
  readonly id = "fixture-tool-loop";
  readonly supports = ["text"] as const;
  calls = 0;
  constructor(
    private readonly pathFor: (call: number) => string,
    private readonly limit = 40,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (!JSON.stringify(request.messages).includes("look around"))
      return { content: "VERDICT: CORRECT" };
    this.calls += 1;
    if (this.calls > this.limit) return { content: "ran away", usage: { ...USAGE } };
    return {
      content: "",
      toolCalls: [
        {
          id: `call-${this.calls}`,
          name: "file_read",
          arguments: { path: this.pathFor(this.calls) },
        },
      ],
      usage: { ...USAGE },
    };
  }
}

async function* lines(values: readonly string[]): AsyncIterable<string> {
  for (const value of values) yield value;
}

interface ChatOptions {
  stdin?: string[];
  stdinIsTty?: boolean;
  /** Stdout is a terminal. Without it, a script reads stdout. */
  terminal?: boolean;
  env?: Record<string, string>;
  onTurnStart?: (turn: number, stop: () => void) => void;
}

/** What the chat writes on stdout and on stderr. */
async function run(
  args: string[],
  provider: ModelProvider,
  options: ChatOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  for (let i = 0; i <= 60; i += 1) writeFileSync(path.join(workspace, `f${i}.txt`), `text ${i}\n`);
  const chunks: string[] = [];
  const errors: string[] = [];
  const code = await chatCommand(["--yolo", "--trust-directory", "trusted", ...args], {
    stdout: {
      ...(options.terminal === true ? { isTTY: true } : {}),
      write: (value: string) => (chunks.push(value), true),
    },
    stderr: { write: (value: string) => (errors.push(value), true) },
    isTty: options.terminal === true,
    color: false,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_NO_UPDATE_CHECK: "1",
      ...options.env,
    },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider,
    ...(options.stdin !== undefined ? { stdin: lines(options.stdin) } : {}),
    ...(options.onTurnStart !== undefined ? { onTurnStart: options.onTurnStart } : {}),
    ...(options.stdinIsTty !== undefined ? { stdinIsTty: options.stdinIsTty } : {}),
  });
  return { stdout: chunks.join(""), stderr: errors.join(""), code };
}

const chat = async (args: string[], provider: ModelProvider, options: ChatOptions = {}) =>
  (await run(args, provider, options)).stdout;

const everyFile = (call: number): string => `f${call}.txt`;

describe("a turn that used every round and gave no answer", () => {
  const USED = "the turn used all 2 rounds that --max-turns allows";
  const RAISE = "Raise --max-turns to give it more.";

  it("names --max-turns in a one-shot", async () => {
    const provider = new ToolLoopProvider(everyFile);
    const { stdout } = await run(["--max-turns", "2", "look around"], provider, { terminal: true });
    expect(stdout).toContain(
      `✗ The message failed: ${USED}, and the model called another tool instead of answering`,
    );
    expect(stdout).toContain(`Fix: ${RAISE}`);
    expect(stdout).not.toContain("required final-response turn");
  });

  it("keeps the words of 1.9.0 on the stdout of a script's one-shot, and names --max-turns on stderr", async () => {
    const provider = new ToolLoopProvider(everyFile);
    const { stdout, stderr } = await run(["--max-turns", "2", "look around"], provider);
    expect(stdout).toMatch(
      /✗ The message failed: The model called a tool during the required final-response turn \d+\.\n {2}Fix: Fix the cause above, then run this command again\.\n/u,
    );
    expect(stdout).not.toContain("--max-turns");
    expect(stderr).toContain(
      `  ${USED}, and the model called another tool instead of answering.\n  Fix: ${RAISE}\n`,
    );
  });

  it("names it at a terminal, and offers /retry to a person at the prompt", async () => {
    const { stdout } = await run(
      ["--no-tui", "--max-turns", "2"],
      new ToolLoopProvider(everyFile),
      {
        stdin: ["look around"],
        stdinIsTty: true,
        terminal: true,
      },
    );
    const text = stdout.replace(/\s+/gu, " ");
    expect(text).toContain(`Turn failed: ${USED}`);
    expect(text).toContain(RAISE);
    expect(text).not.toContain("Details withheld");
    expect(text).toContain("/retry --json");
  });

  it("names it on the stderr of a piped chat, whose stdout is as in 1.9.0, and counts the tokens", async () => {
    const provider = new ToolLoopProvider(everyFile);
    const { stdout, stderr } = await run(["--max-turns", "2"], provider, {
      stdin: ["look around", "/cost --json"],
    });
    expect(stdout).toContain("  Turn failed.\n  Use /retry --json to preview the last request.\n");
    expect(stdout).toContain("  Details withheld.\n");
    expect(stdout).not.toContain("--max-turns");
    expect(stderr).toContain(`  ${USED}`);
    expect(stderr).toContain(`  ${RAISE}\n`);
    expect(stdout).toMatch(/resume: omega chat --continue \(or --session chat-/u);
    expect(stdout).toContain(
      `"cost":{"protocol":"omega-chat-cost/v0","inputTokens":${100 * provider.calls},"outputTokens":${10 * provider.calls},"priced":false`,
    );
  });

  const THROWN = /^The model called a tool during the required final-response turn \d+\.$/u;

  it.each([
    ["a one-shot", ["look around"], undefined],
    ["a piped chat", [], ["look around"]],
  ] as const)(
    "%s with --json keeps the error of 1.9.0 and names the reason in a field of its own",
    async (_name, prompt, stdin) => {
      const provider = new ToolLoopProvider(everyFile);
      const { stdout, stderr } = await run(["--json", "--max-turns", "2", ...prompt], provider, {
        ...(stdin !== undefined ? { stdin: [...stdin] } : {}),
      });
      const record = stdout
        .split("\n")
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .find((entry) => entry.error !== undefined);
      expect(record.error).toMatch(THROWN);
      expect(record.recovery.cause?.detail ?? record.recovery.failure.detail).toMatch(THROWN);
      expect(record.noAnswer).toEqual({
        kind: "turn-limit",
        detail: `${USED}, and the model called another tool instead of answering`,
        fix: RAISE,
      });
      expect(stderr).toContain(
        `omega chat: turn 1 failed: ${record.noAnswer.detail}. ${RAISE} The JSON record's "noAnswer" field has this too.\n`,
      );
    },
  );

  it("an event stream keeps the error of 1.9.0, and stderr names the reason", async () => {
    const provider = new ToolLoopProvider(everyFile);
    const { stdout, stderr } = await run(
      ["--json", "--events", "--max-turns", "2", "look around"],
      provider,
    );
    expect(stdout).toMatch(
      /"The model called a tool during the required final-response turn \d+\."/u,
    );
    expect(stdout).not.toContain("--max-turns allows");
    expect(stderr).toContain(
      `omega chat: turn 1 failed: ${USED}, and the model called another tool instead of answering. ${RAISE}\n`,
    );
  });

  it("counts the tokens of a turn that was stopped", async () => {
    let stop = (): void => undefined;
    const provider = new ToolLoopProvider((call) => {
      if (call === 3) stop();
      return `f${call}.txt`;
    });
    const text = await chat([], provider, {
      stdin: ["look around", "/cost --json"],
      onTurnStart: (_turn, abort) => (stop = abort),
    });
    expect(provider.calls).toBe(3);
    // The call under way when the turn was stopped still answered, with its tokens: it was billed too.
    expect(text).toContain(
      '"cost":{"protocol":"omega-chat-cost/v0","inputTokens":300,"outputTokens":30,"priced":false',
    );
  });
});

describe("a model that repeats one call without end", () => {
  const sameFile = (): string => "f1.txt";
  const REPEATED = "the model made the same file_read call 16 times with the same result";
  const OTHERWISE = "to let it go on, word the request differently, or pick another model.";
  const FIX = `Run \`omega chat --continue -p "continue"\` ${OTHERWISE}`;
  const FIX_AT_PROMPT = `Type continue in this session ${OTHERWISE}`;
  const atPrompt: ChatOptions = { stdin: ["look around"], stdinIsTty: true, terminal: true };
  const reads = (stdout: string): number =>
    stdout.split("\n").filter((line) => line.endsWith(" → 1 line")).length;

  it.each([
    ["a one-shot", ["look around"], undefined],
    ["a piped chat", [], ["look around"]],
  ] as const)(
    "%s ends as in 1.9.0: sixteen requests, no answer, exit 0, and the reason on stderr",
    async (_name, prompt, stdin) => {
      const provider = new ToolLoopProvider(sameFile);
      const { stdout, stderr, code } = await run([...prompt], provider, {
        ...(stdin !== undefined ? { stdin: [...stdin] } : {}),
      });
      expect(provider.calls).toBe(16);
      expect(code).toBe(0);
      expect(reads(stdout)).toBe(16);
      expect(stdout).not.toMatch(/✗|failed|stopped|skipped|the same file_read call/u);
      expect(stderr).toContain(`omega chat: ${REPEATED} and gave no answer. ${FIX}\n`);
    },
  );

  it("keeps the --json record of 1.9.0 and names the reason in a field of its own", async () => {
    const provider = new ToolLoopProvider(sameFile);
    const { stdout, stderr, code } = await run(["--json", "look around"], provider);
    const record = JSON.parse(stdout.split("\n").find((line) => line.startsWith('{"turn"')) ?? "");
    expect(provider.calls).toBe(16);
    expect(code).toBe(0);
    expect(record.content).toBe("");
    expect(record.error).toBeUndefined();
    expect(record.recovery).toBeUndefined();
    expect(record.toolResults).toHaveLength(16);
    expect(record.toolResults.every((result: { ok: boolean }) => result.ok)).toBe(true);
    expect(record.noAnswer).toEqual({
      kind: "repeated-call",
      detail: `${REPEATED} and gave no answer`,
      fix: FIX,
    });
    expect(stderr).toContain(`${REPEATED} and gave no answer. ${FIX} The JSON record's "noAnswer"`);
  });

  it("completes the event stream of 1.9.0 and names the reason on stderr", async () => {
    const provider = new ToolLoopProvider(sameFile);
    const { stdout, stderr, code } = await run(["--json", "--events", "look around"], provider);
    expect(provider.calls).toBe(16);
    expect(code).toBe(0);
    expect(stdout).toContain('"turn.completed"');
    expect(stdout).not.toContain("turn.failed");
    expect(stderr).toContain(`omega chat: ${REPEATED} and gave no answer. ${FIX}\n`);
  });

  it.each([
    ["at the prompt", [], atPrompt, FIX_AT_PROMPT],
    ["of a one-shot", ["-p", "look around"], { terminal: true }, FIX],
  ] as const)(
    "says so on the terminal %s, with no further request",
    async (_name, args, options, fix) => {
      const provider = new ToolLoopProvider(sameFile);
      const { stdout, code } = await run([...args], provider, options);
      expect(provider.calls).toBe(16);
      expect(code).toBe(0);
      expect(stdout).toContain(
        `✗ The turn ended without an answer: ${REPEATED} and gave no answer.\n  Fix: ${fix}\n`,
      );
    },
  );

  it("is stopped at the prompt with --lean too, where 1.9.0 went on", async () => {
    const provider = new ToolLoopProvider(sameFile);
    const { stdout } = await run(["--lean"], provider, atPrompt);
    // Sixteen rounds, the answer Omega asks for, and core's one retry of it.
    expect(provider.calls).toBe(18);
    const text = stdout.replace(/\s+/gu, " ");
    expect(text).toContain(
      `Turn failed: ${REPEATED}, and called a tool again instead of answering. ${FIX_AT_PROMPT}`,
    );
  });

  it("answers when it heeds the last notice, or the request without tools", async () => {
    const heeds = new ToolLoopProvider(sameFile, 15);
    const answered = await run([], heeds, atPrompt);
    expect(heeds.calls).toBe(16);
    expect(answered.stdout).toContain("ran away");
    expect(answered.stdout + answered.stderr).not.toContain("the same file_read call");
    const late = new ToolLoopProvider(sameFile, 16);
    const { stdout } = await run(["--lean"], late, atPrompt);
    expect(late.calls).toBe(17);
    expect(stdout).toContain("ran away");
    expect(stdout).toContain(`  stopped: ${REPEATED}\n`);
  });

  /** Looks at the state of a build in two places, in turn, until the state is another. */
  class PollingProvider implements ModelProvider {
    readonly id = "fixture-polling";
    readonly supports = ["text"] as const;
    calls = 0;
    readonly notices: string[] = [];
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const seen = JSON.stringify(request.messages);
      if (!seen.includes("look around")) return { content: "VERDICT: CORRECT" };
      if (seen.includes("tool convergence guard")) this.notices.push(`call ${this.calls + 1}`);
      this.calls += 1;
      if (this.calls > 60) return { content: "The build is ready.", usage: { ...USAGE } };
      const file = this.calls % 2 === 1 ? "f1.txt" : "f2.txt";
      return {
        content: "",
        toolCalls: [{ id: `call-${this.calls}`, name: "file_read", arguments: { path: file } }],
        usage: { ...USAGE },
      };
    }
  }

  it.each([
    ["-p", ["-p", "look around"], false],
    ["--lean", ["--lean", "look around"], false],
    ["--json", ["--json", "look around"], false],
    ["-p at a terminal", ["-p", "look around"], true],
    ["--lean -p at a terminal", ["--lean", "-p", "look around"], true],
  ])("lets a script wait for a build as long as 1.9.0 did (%s)", async (_name, args, terminal) => {
    const provider = new PollingProvider();
    const { stdout, stderr, code } = await run(args, provider, { terminal });
    expect(provider.calls).toBe(61);
    expect(provider.notices).toEqual([]);
    expect(code).toBe(0);
    expect(stdout).toContain("The build is ready.");
    expect(stdout).not.toContain("noAnswer");
    expect(stderr).not.toContain("the same file_read call");
  });

  it("names the used rounds, not the repeats, when --max-turns ends a script that waits", async () => {
    const { stdout, stderr, code } = await run(
      ["--lean", "--max-turns", "20", "look around"],
      new ToolLoopProvider(sameFile),
    );
    expect(code).toBe(1);
    expect(stdout).toContain("required final-response turn");
    expect(stderr).toContain("the turn used all 20 rounds that --max-turns allows");
    expect(stderr).not.toContain("the same file_read call");
  });

  it("leaves alone different calls, and a guard that is off or advisory", async () => {
    const calls = async (
      pathFor: (call: number) => string,
      env: Record<string, string> = {},
    ): Promise<number> => {
      const provider = new ToolLoopProvider(pathFor, 24);
      await chat(["--lean"], provider, { ...atPrompt, env });
      return provider.calls;
    };
    expect(await calls(everyFile)).toBe(25);
    expect(await calls(sameFile, { OMEGA_TOOL_REPETITION_GUARD: "off" })).toBe(25);
    expect(await calls(sameFile, { OMEGA_TOOL_REPETITION_GUARD: "advisory" })).toBe(25);
  });

  it("counts only while nothing new happens: a check rerun after each edit is no loop, two calls in turn are", () => {
    const run = (
      guard: ReturnType<typeof createRepeatedCallStop>,
      name: string,
      args: { [key: string]: string },
    ) =>
      guard.record({ id: "1", name, arguments: args }, { id: "1", name, ok: true, content: "ok" });
    const working = createRepeatedCallStop({}, { script: false });
    for (let i = 0; i < 40; i += 1) {
      run(working, "file_write", { path: "a.ts", content: `v${i}` });
      expect(run(working, "shell", { command: "npx tsc --noEmit" })).toBeUndefined();
    }
    expect(working.stopped).toBeUndefined();
    const looping = createRepeatedCallStop({}, { script: false });
    let calls = 0;
    while (looping.stopped === undefined && calls < 100) {
      run(looping, "shell", { command: calls % 2 === 0 ? "git status" : "git diff" });
      calls += 1;
    }
    expect(calls).toBeLessThan(60);
  });

  it("prints a tool name the model made up without its control characters", () => {
    const guard = createRepeatedCallStop({}, { script: false });
    const call = { id: "1", name: "x\u001b]0;title\u0007y", arguments: {} };
    for (let i = 0; i < 16; i += 1)
      guard.record(call, {
        id: "1",
        name: call.name,
        ok: false,
        content: null,
        error: "no such tool",
      });
    expect(guard.stopped?.times).toBe(16);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the test
    expect(repeatedCallWithoutAnswer(guard.stopped!).detail).not.toMatch(/[\u0000-\u001f\u007f]/u);
  });
});
