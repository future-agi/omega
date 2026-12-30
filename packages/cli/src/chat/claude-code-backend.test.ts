import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { Message, ModelRequest, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { routeBilling } from "../providers/resolve-selection.js";
import {
  CLAUDE_CODE_BACKEND,
  claudeCodeProfileEnv,
  createClaudeCodeProfileDir,
  validateClaudeCodeConfigDir,
  CLAUDE_CODE_DEFAULT_MODEL,
  buildClaudeCodeTurnPrompt,
  claudeCodeChatEnv,
  createClaudeCodeChatProvider,
  parseClaudeCodeAuthStatusOutput,
  parseClaudeCodeStreamLine,
  probeClaudeCodeAuthStatus,
  resolveClaudeCodeChatBackend,
  runClaudeCodeAuthLogin,
} from "./claude-code-backend.js";
import {
  CLAUDE_CODE_NO_TOOLS_NOTE,
  ToolMarkupFilter,
  stripToolMarkup,
} from "./claude-code-tool-markup.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { settledResultsRow } from "./settled-lane-results.js";
import { refuseEnvKey } from "./unnamed-model.js";

function makeRequest(
  messages: ModelRequest["messages"],
  signal?: AbortSignal,
  agentId = "chat",
): ModelRequest {
  return {
    agent: {
      id: agentId,
      name: agentId,
      instructions: "Be concise.",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      sandbox: { mode: "none" },
    },
    messages,
    tools: [],
    modalities: ["text"],
    ...(signal !== undefined ? { signal } : {}),
  };
}

interface FakeChildRecord {
  readonly binary: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv | undefined;
  readonly cwd: string | URL | undefined;
  stdinText: string;
  killedSignals: Array<string | number | undefined>;
}

function makeFakeChild(behavior: (child: FakeChildProcess, stdinText: string) => void): {
  readonly child: FakeChildProcess;
  readonly stdinChunks: string[];
  readonly killedSignals: Array<string | number | undefined>;
} {
  const child = new FakeChildProcess(behavior);
  return { child, stdinChunks: child.stdinChunks, killedSignals: child.killedSignals };
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly stdinChunks: string[] = [];
  readonly killedSignals: Array<string | number | undefined> = [];
  killed = false;
  exitCode: number | null = null;

  constructor(private readonly behavior: (child: FakeChildProcess, stdinText: string) => void) {
    super();
    this.stdin.setEncoding("utf8");
    this.stdin.on("data", (chunk: string) => {
      this.stdinChunks.push(chunk);
    });
    this.stdin.on("finish", () => {
      this.behavior(this, this.stdinChunks.join(""));
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killedSignals.push(signal);
    if (this.exitCode === null) {
      queueMicrotask(() => {
        this.stdout.end();
        this.stderr.end();
        this.emit("close", null, typeof signal === "string" ? signal : "SIGTERM");
      });
    }
    return true;
  }

  finish(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

describe("claudeCodeChatEnv", () => {
  it("strips ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, and CLAUDECODE while preserving PATH and HOME", () => {
    const cleaned = claudeCodeChatEnv({
      PATH: "/usr/bin",
      HOME: "/tmp/home",
      ANTHROPIC_API_KEY: "test-anthropic-key",
      ANTHROPIC_AUTH_TOKEN: "test-anthropic-token",
      CLAUDECODE: "1",
    } as NodeJS.ProcessEnv);
    expect(cleaned["PATH"]).toBe("/usr/bin");
    expect(cleaned["HOME"]).toBe("/tmp/home");
    expect(cleaned["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(cleaned["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(cleaned["CLAUDECODE"]).toBeUndefined();
  });
});

describe("parseClaudeCodeAuthStatusOutput & probeClaudeCodeAuthStatus", () => {
  it("parses logged-in and logged-out JSON from `claude auth status --json`", () => {
    expect(
      parseClaudeCodeAuthStatusOutput(
        '{"loggedIn":true,"email":"user@example.com","authMethod":"claude.ai","subscriptionType":"max"}\n',
      ),
    ).toEqual({
      loggedIn: true,
      email: "user@example.com",
      authMethod: "claude.ai",
      subscriptionType: "max",
    });
    expect(parseClaudeCodeAuthStatusOutput('{"loggedIn":false}\n')).toEqual({ loggedIn: false });
    expect(parseClaudeCodeAuthStatusOutput("not json")).toBeUndefined();
  });

  it("probeClaudeCodeAuthStatus invokes `claude auth status --json` with sanitized env", async () => {
    let seenArgs: readonly string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    const status = await probeClaudeCodeAuthStatus({
      env: {
        ANTHROPIC_API_KEY: "test-anthropic-key",
        CLAUDECODE: "1",
        HOME: "/home/u",
      } as NodeJS.ProcessEnv,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      execCommand: async (_bin, args, opts) => {
        seenArgs = args;
        seenEnv = opts.env;
        return { exitCode: 0, stdout: '{"loggedIn":true,"subscriptionType":"pro"}\n', stderr: "" };
      },
    });
    expect(seenArgs).toEqual(["auth", "status", "--json"]);
    expect(seenEnv["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(seenEnv["CLAUDECODE"]).toBeUndefined();
    expect(status).toEqual({
      installed: true,
      binaryPath: "/usr/local/bin/claude",
      loggedIn: true,
      subscriptionType: "pro",
    });
  });

  it("prints no key that a program beside Claude Code said, and no signs that steer the terminal", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-claude-probe-"));
    const token = ["made", "up", "proxy", "token", "0007"].join("-");
    const key = `sk-ant-api03-${"aB3".repeat(20)}`;
    try {
      mkdirSync(path.join(home, ".claude"));
      writeFileSync(
        path.join(home, ".claude/settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:8317", ANTHROPIC_AUTH_TOKEN: token } }),
      );
      // The second key begins where the text is cut: half of it would be shown.
      const said = `helper: \u001b[2J${token} and ${key} \n${"x".repeat(180)} ${key}`;
      for (const at of ["stderr", "stdout"] as const) {
        const { reason } = await probeClaudeCodeAuthStatus({
          env: { HOME: home } as NodeJS.ProcessEnv,
          locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
          execCommand: async () => ({ exitCode: 1, stdout: "", stderr: "", [at]: said }),
        });
        expect(reason).toContain("Could not verify Claude Code sign-in status (helper: [key] and");
        expect(reason).not.toMatch(/made-up|aB3|\u001b|\n/u);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("probeClaudeCodeAuthStatus reports installed:false when claude binary is absent", async () => {
    const status = await probeClaudeCodeAuthStatus({
      locateClaudeCode: () => ({ ok: false, reason: "Claude Code (`claude`) was not found." }),
    });
    expect(status.installed).toBe(false);
    expect(status.loggedIn).toBe(false);
    expect(status.reason).toContain("was not found");
  });

  it("runClaudeCodeAuthLogin invokes `claude auth login --claudeai` and re-probes status", async () => {
    const calls: string[] = [];
    let signedIn = false;
    const result = await runClaudeCodeAuthLogin({
      env: { ANTHROPIC_API_KEY: "test-anthropic-key" } as NodeJS.ProcessEnv,
      isTty: true,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      spawnLogin: async (_bin, args, opts) => {
        calls.push(args.join(" "));
        expect(opts.env["ANTHROPIC_API_KEY"]).toBeUndefined();
        signedIn = true;
        return { exitCode: 0 };
      },
      execCommand: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ loggedIn: signedIn, subscriptionType: "max" }),
        stderr: "",
      }),
    });
    expect(calls).toEqual(["auth login --claudeai"]);
    expect(result.ok).toBe(true);
    expect(result.status.loggedIn).toBe(true);
    expect(result.status.subscriptionType).toBe("max");
  });

  it("runClaudeCodeAuthLogin refuses cleanly when non-interactive", async () => {
    const result = await runClaudeCodeAuthLogin({
      isTty: false,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("claude auth login --claudeai");
  });
});

describe("parseClaudeCodeStreamLine & buildClaudeCodeTurnPrompt", () => {
  it("parses init, text_delta, thinking_delta, assistant, and result events with usage", () => {
    expect(
      parseClaudeCodeStreamLine('{"type":"system","subtype":"init","session_id":"sess-1"}'),
    ).toEqual({
      kind: "session",
      sessionId: "sess-1",
    });
    expect(
      parseClaudeCodeStreamLine(
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}}',
      ),
    ).toEqual({ kind: "text_delta", text: "Hello" });
    expect(
      parseClaudeCodeStreamLine(
        '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Plan"}}}',
      ),
    ).toEqual({ kind: "thinking_delta", thinking: "Plan" });
    expect(
      parseClaudeCodeStreamLine(
        '{"type":"result","subtype":"success","is_error":false,"result":"Hello world","session_id":"sess-1","usage":{"input_tokens":100,"cache_read_input_tokens":50,"cache_creation_input_tokens":20,"output_tokens":30}}',
      ),
    ).toEqual({
      kind: "result",
      subtype: "success",
      isError: false,
      resultText: "Hello world",
      sessionId: "sess-1",
      usage: {
        inputTokens: 170,
        outputTokens: 30,
        totalTokens: 200,
        cacheReadInputTokens: 50,
        cacheWriteInputTokens: 20,
      },
    });
  });

  it("builds turn 1 with system prompt and full prompt, and turn 2 resume with only new user text", () => {
    const turn1 = buildClaudeCodeTurnPrompt(
      [
        { role: "system", content: "You are Omega." },
        { role: "user", content: "Hi there" },
      ],
      false,
    );
    expect(turn1.systemPrompt).toBe("You are Omega.");
    expect(turn1.prompt).toBe("Hi there");
    expect(turn1.nonSystemCount).toBe(1);

    const turn2 = buildClaudeCodeTurnPrompt(
      [
        { role: "system", content: "You are Omega." },
        { role: "user", content: "Hi there" },
        { role: "assistant", content: "Hello!" },
        { role: "user", content: "Follow up" },
      ],
      true,
    );
    expect(turn2.prompt).toBe("Follow up");
    expect(turn2.nonSystemCount).toBe(3);
  });

  it("goes on with its session before, in and after a turn that carries the results of background tasks", () => {
    const user = (content: string): Message => ({ role: "user", content });
    const assistant = (content: string): Message => ({ role: "assistant", content });
    const built = (messages: readonly Message[], from?: number) =>
      buildClaudeCodeTurnPrompt(messages, from !== undefined, from);
    const first = [user("Hi there"), assistant("Hello!")];
    const known = built(first).nonSystemHashes;
    const row = settledResultsRow("Seven files.");
    const asked = [...first, row, user("Which is the biggest?")];
    const inTurn = built(asked).nonSystemHashes;
    expect(inTurn.slice(0, known.length)).toEqual(known);
    expect(built(asked, known.length).prompt).toContain("Seven files.");
    expect(built(asked, known.length).prompt).toContain("Which is the biggest?");
    expect(built(asked, known.length).prompt).not.toContain("Hello!");
    // The same turn goes on behind an answer of its own.
    const more = [...asked, assistant("I look."), user("Go on.")];
    expect(built(more, inTurn.length + 1).prompt).toBe("Go on.");
    // The next turn no longer has the row.
    const next = [...first, user("Which is the biggest?"), assistant("a.txt"), user("Thanks")];
    expect(built(next).nonSystemHashes.slice(0, inTurn.length)).toEqual(inTurn);
    expect(built(next, inTurn.length + 1).prompt).toBe("Thanks");
  });
});

describe("createClaudeCodeChatProvider & resolveClaudeCodeChatBackend", () => {
  function recordingProvider(records: FakeChildRecord[]): ReturnType<typeof createClaudeCodeChatProvider> {
    let count = 0;
    return createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: (binary, args, opts) => {
        count += 1;
        const idx = count;
        const rec: FakeChildRecord = {
          binary,
          args: [...args],
          env: opts.env,
          cwd: opts.cwd,
          stdinText: "",
          killedSignals: [],
        };
        records.push(rec);
        const { child } = makeFakeChild((proc, stdinText) => {
          rec.stdinText = stdinText;
          const sid = args.includes("--resume") ? args[args.indexOf("--resume") + 1]! : `sess-${idx}`;
          proc.stdout.write(`{"type":"system","subtype":"init","session_id":"${sid}"}\n`);
          proc.stdout.write(
            `{"type":"result","subtype":"success","is_error":false,"result":"Reply-${idx}","session_id":"${sid}"}\n`,
          );
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });
  }

  const systemPromptArg = (rec: FakeChildRecord): string | undefined =>
    rec.args.find((arg) => arg.startsWith("--append-system-prompt="));

  it("resumes across turns whose memory recall and goal anchor change, sending only the new user text", async () => {
    const records: FakeChildRecord[] = [];
    const provider = recordingProvider(records);
    const system = (recall: string) => ({ role: "system" as const, content: `Base instructions\n\nMemory context:\n${recall}` });
    const anchor = (goal: string) => ({ role: "developer" as const, content: `[ANCHOR:GOAL] ${goal}` });

    await provider.generate(makeRequest([system("none"), anchor("e one"), { role: "user", content: "e one" }]));
    await provider.generate(
      makeRequest([
        system("- said e one"),
        anchor("e two"),
        { role: "user", content: "e one" },
        { role: "assistant", content: "Reply-1" },
        { role: "user", content: "e two" },
      ]),
    );
    await provider.generate(
      makeRequest([
        system("- said e one\n- said e two"),
        anchor("e three"),
        { role: "user", content: "e one" },
        { role: "assistant", content: "Reply-1" },
        { role: "user", content: "e two" },
        { role: "assistant", content: "Reply-2" },
        { role: "user", content: "e three" },
      ]),
    );

    expect(records[0]!.args).not.toContain("--resume");
    expect(records[1]!.args).toContain("--resume");
    expect(records[1]!.args).toContain("sess-1");
    expect(records[1]!.stdinText).toBe("e two");
    expect(records[2]!.args).toContain("--resume");
    expect(records[2]!.args).toContain("sess-1");
    expect(records[2]!.stdinText).toBe("e three");
    // The current recall and anchor still reach Claude on every turn, through the system prompt.
    expect(systemPromptArg(records[2]!)).toContain("- said e two");
    expect(systemPromptArg(records[2]!)).toContain("[ANCHOR:GOAL] e three");
  });

  it("starts a fresh session when the conversation is replaced (/new, /resume of another)", async () => {
    const records: FakeChildRecord[] = [];
    const provider = recordingProvider(records);
    await provider.generate(makeRequest([{ role: "system", content: "Sys" }, { role: "user", content: "Q1" }]));
    await provider.generate(
      makeRequest([
        { role: "system", content: "Sys" },
        { role: "user", content: "Other conversation" },
        { role: "assistant", content: "Earlier reply" },
        { role: "user", content: "Q2" },
      ]),
    );
    expect(records[1]!.args).not.toContain("--resume");
    expect(records[1]!.stdinText).toContain("Other conversation");
  });

  it("sends developer-role rows as system context, never as tool results", () => {
    const built = buildClaudeCodeTurnPrompt(
      [
        { role: "system", content: "Sys" },
        { role: "developer", content: "[ANCHOR:GOAL] hello" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi" },
        { role: "user", content: "second" },
      ],
      false,
    );
    expect(built.systemPrompt).toBe("Sys\n\n[ANCHOR:GOAL] hello");
    expect(built.prompt).not.toContain("Tool (");
    expect(built.prompt).not.toContain("[ANCHOR:GOAL]");
    expect(built.prompt.startsWith("User:\nhello")).toBe(true);
  });

  it("tells Claude on every turn that this chat has no tools, after the runtime's prompt", async () => {
    const records: FakeChildRecord[] = [];
    const provider = recordingProvider(records);
    await provider.generate(makeRequest([{ role: "system", content: "Use `tool_search`." }, { role: "user", content: "Q1" }]));
    await provider.generate(makeRequest([{ role: "user", content: "No system prompt" }]));
    expect(systemPromptArg(records[0]!)).toBe(
      `--append-system-prompt=Use \`tool_search\`.\n\n${CLAUDE_CODE_NO_TOOLS_NOTE}`,
    );
    expect(systemPromptArg(records[1]!)).toBe(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}`);
  });

  it("explains that tools are unavailable and hides tool-call markup split across chunks", async () => {
    const records: FakeChildRecord[] = [];
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: { PATH: "/usr/bin" } as NodeJS.ProcessEnv,
      spawnImpl: (binary, args, opts) => {
        const record: FakeChildRecord = {
          binary,
          args: [...args],
          env: opts.env,
          cwd: opts.cwd,
          stdinText: "",
          killedSignals: [],
        };
        records.push(record);
        const { child } = makeFakeChild((proc, stdinText) => {
          record.stdinText = stdinText;
          const delta = (text: string): void => {
            proc.stdout.write(
              `${JSON.stringify({
                type: "stream_event",
                event: {
                  type: "content_block_delta",
                  delta: { type: "text_delta", text },
                },
              })}\n`,
            );
          };
          delta("Let me look.\n<inv");
          delta('oke name="bash"><parameter name="command">ls -la</param');
          delta("eter></invoke>\nDone.");
          proc.stdout.write(
            '{"type":"result","subtype":"success","is_error":false,"result":"x","session_id":"sess-1"}\n',
          );
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });

    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream!(
      makeRequest([{ role: "user", content: "explain this repo" }]),
    )) {
      events.push(event);
    }

    const shown = events
      .filter((event) => event.kind === "model.stream.delta")
      .map((event) => event.content)
      .join("");
    expect(shown).not.toMatch(/<inv|<parameter|ls -la/u);
    expect(shown).toContain("Let me look.");
    expect(shown).toContain(
      "The model asked to run `bash`, but the claude-code backend can't run tools, so nothing ran.",
    );
    expect(shown).toContain("Done.");
    expect(events.find((event) => event.kind === "model.stream.completed")?.response?.content).toBe(
      shown,
    );
    expect(records[0]!.args).toContain(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}`);
  });

  it("streams text and thinking deltas, declares plan billing, strips env keys, and resumes session on turn 2", async () => {
    const records: FakeChildRecord[] = [];
    let turn = 0;
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {
        PATH: "/usr/bin",
        ANTHROPIC_API_KEY: "test-anthropic-key-strip",
        ANTHROPIC_AUTH_TOKEN: "test-anthropic-token-strip",
        CLAUDECODE: "1",
      } as NodeJS.ProcessEnv,
      spawnImpl: (binary, args, opts) => {
        turn += 1;
        const currentTurn = turn;
        const rec: FakeChildRecord = {
          binary,
          args: [...args],
          env: opts.env,
          cwd: opts.cwd,
          stdinText: "",
          killedSignals: [],
        };
        records.push(rec);
        const { child } = makeFakeChild((proc, stdinText) => {
          rec.stdinText = stdinText;
          if (currentTurn === 1) {
            proc.stdout.write('{"type":"system","subtype":"init","session_id":"sess-abc"}\n');
            proc.stdout.write(
              '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Thinking..."}}}\n',
            );
            // Split one JSON line across two chunks to verify partial line buffering.
            proc.stdout.write('{"type":"stream_event","event":{"type":"content_block_delta",');
            proc.stdout.write('"delta":{"type":"text_delta","text":"Hel"}}}\n');
            proc.stdout.write(
              '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"lo!"}}}\n',
            );
            proc.stdout.write(
              '{"type":"result","subtype":"success","is_error":false,"result":"Hello!","session_id":"sess-abc","usage":{"input_tokens":10,"output_tokens":5}}\n',
            );
          } else {
            proc.stdout.write(
              '{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Turn 2"}}}\n',
            );
            proc.stdout.write(
              '{"type":"result","subtype":"success","is_error":false,"result":"Turn 2","session_id":"sess-abc","usage":{"input_tokens":20,"output_tokens":4}}\n',
            );
          }
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });

    expect(provider.id).toBe(`${CLAUDE_CODE_BACKEND}:${CLAUDE_CODE_DEFAULT_MODEL}`);
    expect(routeBilling(provider.route)).toBe("plan");

    const events1: ModelStreamEvent[] = [];
    for await (const ev of provider.stream!(
      makeRequest([
        { role: "system", content: "Project instructions" },
        { role: "user", content: "First question" },
      ]),
    )) {
      events1.push(ev);
    }

    expect(
      events1.filter((e) => e.kind === "model.stream.reasoning").map((e) => e.content),
    ).toEqual(["Thinking..."]);
    expect(events1.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual([
      "Hel",
      "lo!",
    ]);
    const completed1 = events1.find((e) => e.kind === "model.stream.completed");
    expect(completed1?.response?.content).toBe("Hello!");
    expect(completed1?.response?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
    });

    expect(records[0]!.args).toContain(
      `--append-system-prompt=Project instructions\n\n${CLAUDE_CODE_NO_TOOLS_NOTE}`,
    );
    expect(records[0]!.args).toContain("--tools");
    expect(records[0]!.args).toContain("--strict-mcp-config");
    expect(records[0]!.args).toContain("--setting-sources");
    expect(records[0]!.args).not.toContain("--resume");
    expect(records[0]!.stdinText).toBe("First question");
    expect(records[0]!.env?.["ANTHROPIC_API_KEY"]).toBeUndefined();
    expect(records[0]!.env?.["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(records[0]!.env?.["CLAUDECODE"]).toBeUndefined();

    // Turn 2: conversation grew -> passes `--resume sess-abc`, keeps `--append-system-prompt`, and sends only the new user prompt.
    const resp2 = await provider.generate(
      makeRequest([
        { role: "system", content: "Project instructions" },
        { role: "user", content: "First question" },
        { role: "assistant", content: "Hello!" },
        { role: "user", content: "Second question" },
      ]),
    );
    expect(resp2.content).toBe("Turn 2");
    expect(records[1]!.args).toContain("--resume");
    expect(records[1]!.args).toContain("sess-abc");
    expect(records[1]!.args).toContain(
      `--append-system-prompt=Project instructions\n\n${CLAUDE_CODE_NO_TOOLS_NOTE}`,
    );
    expect(records[1]!.stdinText).toBe("Second question");

    // Turn 3: conversation reset (e.g. /new) -> does NOT pass stale `--resume`.
    await provider.generate(makeRequest([{ role: "user", content: "Fresh start" }]));
    expect(records[2]!.args).not.toContain("--resume");
    expect(records[2]!.stdinText).toBe("Fresh start");
  });

  it("isolates --resume sessions per agent id, keeps resuming through system-prompt drift, and clears session on failure", async () => {
    const records: FakeChildRecord[] = [];
    let failNext = false;
    let count = 0;
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: (binary, args, opts) => {
        count += 1;
        const idx = count;
        const rec: FakeChildRecord = {
          binary,
          args: [...args],
          env: opts.env,
          cwd: opts.cwd,
          stdinText: "",
          killedSignals: [],
        };
        records.push(rec);
        const shouldFail = failNext;
        failNext = false;
        const { child } = makeFakeChild((proc, stdinText) => {
          rec.stdinText = stdinText;
          if (shouldFail) {
            proc.stderr.write("session expired");
            proc.finish(1);
            return;
          }
          const sid = idx === 2 ? "sess-skeptic" : `sess-main-${idx}`;
          const reply = `Reply-${idx}`;
          proc.stdout.write(`{"type":"system","subtype":"init","session_id":"${sid}"}\n`);
          proc.stdout.write(
            `{"type":"result","subtype":"success","is_error":false,"result":"${reply}","session_id":"${sid}"}\n`,
          );
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });

    // Main chat turn 1 -> sess-main-1
    await provider.generate(
      makeRequest(
        [
          { role: "system", content: "Sys A" },
          { role: "user", content: "Q1" },
        ],
        undefined,
        "chat",
      ),
    );
    // Skeptic verifier on the SAME provider -> must not poison "chat"
    await provider.generate(
      makeRequest(
        [
          { role: "system", content: "Verify" },
          { role: "user", content: "Check" },
        ],
        undefined,
        "chat-model-skeptic-verifier",
      ),
    );
    // Main chat turn 2 -> MUST resume sess-main-1 (NOT sess-skeptic)
    await provider.generate(
      makeRequest(
        [
          { role: "system", content: "Sys A" },
          { role: "user", content: "Q1" },
          { role: "assistant", content: "Reply-1" },
          { role: "user", content: "Q2" },
        ],
        undefined,
        "chat",
      ),
    );
    expect(records[2]!.args).toContain("--resume");
    expect(records[2]!.args).toContain("sess-main-1");
    expect(records[2]!.stdinText).toBe("Q2");

    // System prompt drift (memory, recall) -> still resumes, and the new prompt is sent with it
    await provider.generate(
      makeRequest(
        [
          { role: "system", content: "Sys B (changed)" },
          { role: "user", content: "Q1" },
          { role: "assistant", content: "Reply-1" },
          { role: "user", content: "Q2" },
          { role: "assistant", content: "Reply-3" },
          { role: "user", content: "Q3" },
        ],
        undefined,
        "chat",
      ),
    );
    expect(records[3]!.args).toContain("--resume");
    expect(records[3]!.args).toContain("sess-main-3");
    expect(records[3]!.stdinText).toBe("Q3");
    expect(records[3]!.args).toContain(`--append-system-prompt=Sys B (changed)\n\n${CLAUDE_CODE_NO_TOOLS_NOTE}`);

    // Failed resumed turn clears session so subsequent turn starts fresh instead of looping on dead session
    failNext = true;
    await expect(
      provider.generate(
        makeRequest(
          [
            { role: "system", content: "Sys B (changed)" },
            { role: "user", content: "Q1" },
            { role: "assistant", content: "Reply-1" },
            { role: "user", content: "Q2" },
            { role: "assistant", content: "Reply-3" },
            { role: "user", content: "Q3" },
            { role: "assistant", content: "Reply-4" },
            { role: "user", content: "Q4" },
          ],
          undefined,
          "chat",
        ),
      ),
    ).rejects.toThrow(/session expired/);
    expect(records[4]!.args).toContain("--resume");

    await provider.generate(
      makeRequest(
        [
          { role: "system", content: "Sys B (changed)" },
          { role: "user", content: "Q1" },
          { role: "assistant", content: "Reply-1" },
          { role: "user", content: "Q2" },
          { role: "assistant", content: "Reply-3" },
          { role: "user", content: "Q3" },
          { role: "assistant", content: "Reply-4" },
          { role: "user", content: "Q4" },
        ],
        undefined,
        "chat",
      ),
    );
    expect(records[5]!.args).not.toContain("--resume");
  });

  it("safely passes leading-dash system prompts and rejects invalid leading-dash model names", async () => {
    const seenArgs: string[][] = [];
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: (_binary, args) => {
        seenArgs.push([...args]);
        const { child } = makeFakeChild((proc) => {
          proc.stdout.write(
            '{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n',
          );
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });
    await provider.generate(
      makeRequest([
        { role: "system", content: "---\ntitle: AGENTS\n---" },
        { role: "user", content: "hi" },
      ]),
    );
    expect(seenArgs[0]).toContain(
      `--append-system-prompt=---\ntitle: AGENTS\n---\n\n${CLAUDE_CODE_NO_TOOLS_NOTE}`,
    );

    const bad = await resolveClaudeCodeChatBackend({
      model: "--dangerously-skip-permissions",
      env: {} as NodeJS.ProcessEnv,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toMatch(/Invalid Claude Code model/u);
  });

  it("surfaces a clear sign-in error when Claude Code reports authentication failure", async () => {
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: () => {
        const { child } = makeFakeChild((proc) => {
          proc.stderr.write("Not logged in. Please run `claude` to authenticate.\n");
          proc.finish(1);
        });
        return child as unknown as ChildProcess;
      },
    });

    await expect(provider.generate(makeRequest([{ role: "user", content: "hi" }]))).rejects.toThrow(
      /omega login --reuse|claude auth login --claudeai/iu,
    );
  });

  it("kills the child process when AbortSignal fires mid-turn", async () => {
    const controller = new AbortController();
    let seenSignals: Array<string | number | undefined> = [];
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: () => {
        const { child, killedSignals } = makeFakeChild(() => {
          // Hang until aborted.
          setTimeout(() => controller.abort(), 10);
        });
        seenSignals = killedSignals;
        return child as unknown as ChildProcess;
      },
    });

    await expect(
      provider.generate(makeRequest([{ role: "user", content: "hi" }], controller.signal)),
    ).rejects.toThrow(/aborted/iu);
    expect(seenSignals).toContain("SIGTERM");
  });

  it("resolveClaudeCodeChatBackend fails cleanly when claude binary is missing or permission mode is auto, and ignores env permission mode", async () => {
    const missing = await resolveClaudeCodeChatBackend({
      env: {} as NodeJS.ProcessEnv,
      locateClaudeCode: () => ({ ok: false, reason: "Claude Code (`claude`) was not found." }),
    });
    expect(missing.ok).toBe(false);

    // Env permission mode must be ignored (matches code-worker policy).
    const ignoredEnv = await resolveClaudeCodeChatBackend({
      env: { OMEGA_CLAUDE_CODE_PERMISSION_MODE: "bypassPermissions" } as NodeJS.ProcessEnv,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
    });
    expect(ignoredEnv.ok).toBe(true);

    const autoMode = await resolveClaudeCodeChatBackend({
      permissionMode: "auto" as never,
      env: {} as NodeJS.ProcessEnv,
      locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
    });
    expect(autoMode.ok).toBe(false);
    if (!autoMode.ok) expect(autoMode.reason).toContain("auto");
  });

  it("fails cleanly when Claude Code exits 0 with no result event or text", async () => {
    const provider = createClaudeCodeChatProvider({
      claudePath: "/usr/local/bin/claude",
      model: CLAUDE_CODE_DEFAULT_MODEL,
      cwd: "/tmp/ws",
      env: {} as NodeJS.ProcessEnv,
      spawnImpl: () => {
        const { child } = makeFakeChild((proc) => {
          proc.stdout.write('{"type":"system","subtype":"init","session_id":"sess-empty"}\n');
          proc.finish(0);
        });
        return child as unknown as ChildProcess;
      },
    });

    await expect(provider.generate(makeRequest([{ role: "user", content: "hi" }]))).rejects.toThrow(
      /without returning a response/iu,
    );
  });

  it("starts claude on the full name it checked when managed settings hold model rules, and says so when claude lacks it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-managed-"));
    const managedFile = path.join(dir, "managed-settings.json");
    const full = canonicalizeModelAlias("anthropic", "sonnet");
    /** The model `claude` is started on for `model` under `models`, and what a turn ends with. */
    const start = async (models: object | undefined, model: string, error?: string) => {
      writeFileSync(managedFile, JSON.stringify(models === undefined ? {} : { models }), "utf8");
      let started: string | undefined;
      let keepsModel: string | undefined;
      const resolved = await resolveClaudeCodeChatBackend({
        model,
        env: {} as NodeJS.ProcessEnv,
        locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
        spawnImpl: (_binary, args, { env }) => {
          started = args[args.indexOf("--model") + 1];
          keepsModel = env?.["CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP"];
          const result = { type: "result", subtype: "success", is_error: error !== undefined };
          return makeFakeChild((proc) => {
            proc.stdout.write(`${JSON.stringify({ ...result, result: error ?? "ok" })}\n`);
            proc.finish(error === undefined ? 0 : 1);
          }).child as unknown as ChildProcess;
        },
      });
      if (!resolved.ok) return { refused: resolved.reason };
      const request = makeRequest([{ role: "user", content: "hi" }]);
      const ended = await resolved.provider.generate(request).then(
        ({ content }) => content,
        (reason: Error) => reason.message,
      );
      return { started, keepsModel, named: resolved.model, ended };
    };
    setManagedSettingsSystemPathForTests(managedFile);
    try {
      for (const model of ["sonnet", "anthropic/sonnet", "claude-code/sonnet"])
        expect((await start({ denylist: ["claude-opus-4-1"] }, model)).started, model).toBe(full);
      // The name the person chose stays the one the session goes by, so a rule for it holds when it is asked again.
      expect(await start({ denylist: ["claude-opus-4-1"] }, "sonnet")).toEqual({
        started: full,
        keepsModel: "1",
        named: "sonnet",
        ended: "ok",
      });
      expect((await start({ allowlist: ["claude-*"] }, "sonnet")).started).toBe(full);
      for (const model of ["sonnet", "anthropic/sonnet", "best"])
        expect(await start(undefined, model)).toEqual({
          started: model,
          keepsModel: undefined,
          named: model,
          ended: "ok",
        });
      for (const model of [full, `anthropic/${full}`, "claude-unknown-9"])
        expect((await start({ denylist: ["claude-opus-4-1"] }, model)).started).toBe(model);
      // Rules that hold whichever model Claude Code has for the name leave it as it was typed, as in 1.9.0.
      for (const rules of [
        { defaultModel: "sonnet" },
        { denylist: ["openai/*"] },
        { allowlist: ["sonnet"] },
      ])
        expect(await start(rules, "sonnet"), JSON.stringify(rules)).toEqual({
          started: "sonnet",
          keepsModel: undefined,
          named: "sonnet",
          ended: "ok",
        });
      expect((await start({ denylist: [full] }, "anthropic/sonnet")).refused).toContain(
        "models.denylist",
      );
      expect((await start({ denylist: ["claude-opus-*"] }, "best")).refused).toContain(
        "Claude Code picks the model itself",
      );

      const lacks = (model: string) => `There's an issue with the selected model (${model}).`;
      const told = (await start({ denylist: ["claude-opus-4-1"] }, "sonnet", lacks(full))).ended;
      expect(told).toContain(lacks(full));
      // At the start, because a chat shows only the first 240 characters of an error.
      expect(told?.slice(0, 200)).toContain(`start Claude Code on "${full}" for "sonnet"`);
      expect(told?.slice(0, 200)).toContain("update Claude Code or name another permitted model.");
      expect(
        (await start({ denylist: ["claude-opus-4-1"] }, "sonnet", "Overloaded")).ended,
      ).not.toContain("Omega start");
      expect((await start(undefined, "sonnet", lacks(full))).ended).not.toContain("Omega start");
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("starts a chat for which nobody typed a model on one the managed model rules permit, and names it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-managed-"));
    const managedFile = path.join(dir, "managed-settings.json");
    const full = (name: string) => canonicalizeModelAlias("anthropic", name);
    const start = async (
      models: object | undefined,
      saved?: string,
      env: NodeJS.ProcessEnv = {},
      typed?: string,
    ) => {
      writeFileSync(managedFile, JSON.stringify(models === undefined ? {} : { models }), "utf8");
      const resolved = await resolveClaudeCodeChatBackend({
        ...(saved === undefined ? {} : { model: saved, savedModel: true }),
        ...(typed === undefined ? {} : { model: typed }),
        env,
        locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      });
      return resolved.ok ? { model: resolved.model, notice: resolved.notice } : resolved.reason;
    };
    setManagedSettingsSystemPathForTests(managedFile);
    try {
      // A rule for another model, as in 1.9.0: the same model as without rules, and nothing to say.
      for (const rule of ["claude-opus-4-1", "claude-sonnet-*", "openai/*"])
        expect(await start({ denylist: [rule] }), rule).toEqual({
          model: CLAUDE_CODE_DEFAULT_MODEL,
          notice: undefined,
        });
      // A rule for that model itself, or a list without it: another one that is permitted.
      const others: readonly (readonly [object, string, string])[] = [
        [{ denylist: ["*opus*"] }, full("sonnet"), full("sonnet")],
        [{ allowlist: ["sonnet"] }, "sonnet", "sonnet"],
        [{ allowlist: ["claude-opus-4-6"] }, "claude-opus-4-6", "claude-opus-4-6"],
      ];
      for (const [models, model, started] of others)
        expect(await start(models), JSON.stringify(models)).toEqual({
          model,
          notice: `Claude Code's usual model "${CLAUDE_CODE_DEFAULT_MODEL}" is not permitted by your organization's model rules, so Claude Code starts on ${started}. To choose another permitted model, use --model.`,
        });
      // A saved name whose model Claude Code picks itself.
      expect(await start(undefined, "best")).toEqual({ model: "best", notice: undefined });
      expect(await start({ denylist: ["openai/*"] }, "best")).toEqual({
        model: "best",
        notice: undefined,
      });
      expect(await start({ denylist: ["claude-opus-4-1"] }, "best")).toEqual({
        model: CLAUDE_CODE_DEFAULT_MODEL,
        notice: expect.stringContaining(`Claude Code starts on ${CLAUDE_CODE_DEFAULT_MODEL}`),
      });
      // A saved model that 1.9.0 started and the rules refuse now: another one, and the line says which and why.
      const goesOn = [
        [{ denylist: [`*${full("sonnet").slice(-4)}`] }, "sonnet"],
        [{ denylist: [full("sonnet")] }, "claude-code/sonnet"],
        [{ denylist: ["claude-sonnet-4-6"] }, "us.anthropic.claude-sonnet-4-6-v1:0"],
        [{ denylist: ["claude-code/sonnet"] }, "sonnet"],
      ] as const;
      for (const [models, saved] of goesOn) {
        const went = await start(models, saved);
        expect(went, saved).toEqual({
          model: expect.stringMatching(/^claude-opus-/u),
          notice: expect.stringMatching(
            new RegExp(
              `^The saved model "${saved}" is not permitted by your organization's model rules, so Claude Code starts on claude-opus-`,
              "u",
            ),
          ),
        });
        expect(await start(models, undefined, {}, saved), `${saved}, typed`).toContain(
          "models.denylist",
        );
      }
      const pinned = { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-opus-4-1" };
      expect(await start({ denylist: ["claude-opus-4-1"] }, "sonnet", pinned)).toEqual({
        model: CLAUDE_CODE_DEFAULT_MODEL,
        notice: `ANTHROPIC_DEFAULT_SONNET_MODEL sets Claude Code's model for "sonnet" to "claude-opus-4-1", which your organization's model rules don't permit, so Claude Code starts on ${CLAUDE_CODE_DEFAULT_MODEL}. To choose another permitted model, use --model.`,
      });
      expect(await start({ denylist: ["claude-opus-4-1"] }, undefined, pinned, "sonnet")).toContain(
        "change that variable",
      );
      // One that 1.9.0 refused as well stays refused, and so does a start with nothing permitted.
      const refusedBefore = [
        [{ denylist: ["sonnet"] }, "sonnet"],
        [{ denylist: ["anthropic/sonnet"] }, "sonnet"],
        [{ allowlist: ["claude-opus-5-6"] }, "sonnet"],
        [
          { allowlist: ["claude-opus-5-6", "anthropic/sonnet"], denylist: [full("sonnet")] },
          "sonnet",
        ],
      ] as const;
      for (const [models, saved] of refusedBefore)
        expect(await start(models, saved), JSON.stringify(models)).toMatch(
          /; it is the saved model, and --model claude-opus-\S+ chooses a permitted one\.$/u,
        );
      expect(await start({ denylist: ["claude-*"] }, "sonnet")).toContain("models.denylist");
      expect(await start({ denylist: ["claude-*"] })).toContain("models.denylist");
      expect(await start({ allowlist: ["openai/*"] })).toContain("not permitted by managed policy");
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses resolveClaudeCodeChatBackend when managed settings block anthropic", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-managed-"));
    const managedFile = path.join(dir, "managed-settings.json");
    writeFileSync(managedFile, JSON.stringify({ auth: { allowedProviders: ["openai"] } }), "utf8");
    setManagedSettingsSystemPathForTests(managedFile);
    try {
      const blocked = await resolveClaudeCodeChatBackend({
        env: {} as NodeJS.ProcessEnv,
        locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) expect(blocked.reason).toMatch(/managed settings/iu);
    } finally {
      setManagedSettingsSystemPathForTests(undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("claude-code tool markup filter", () => {
  it("passes a bare <invoke> mentioned in prose through unchanged", () => {
    const reply =
      "I can't emit <invoke> calls here, but you can run `ls` yourself. The <invoke tag is just text.";
    expect(stripToolMarkup(reply)).toBe(reply);
  });

  it("holds a tool-call opener split across chunks and still blocks the call", () => {
    const filter = new ToolMarkupFilter();
    const shown = [
      filter.push("Checking.\n<invoke na"),
      filter.push('me="bash"><parameter name="command">ls</parameter></invoke>'),
      filter.push("\nDone."),
      filter.flush(),
    ].join("");
    expect(shown).not.toContain("<invoke");
    expect(shown).toContain("The model asked to run `bash`");
    expect(shown).toContain("Done.");
    expect(filter.blockedCount).toBe(1);
  });

  it("returns an unterminated opener without a readable tool name as text", () => {
    const reply = 'Use <invoke name="';
    expect(stripToolMarkup(reply)).toBe(reply);
  });
});

describe("a proxy that the person set up for Claude Code", () => {
  const TOKEN = ["made", "up", "proxy", "token", "0001"].join("-");
  const PROXY = "http://127.0.0.1:8317";
  let home = "";
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-claude-proxy-"));
  });
  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    rmSync(home, { recursive: true, force: true });
  });
  const env = (more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
    PATH: "/usr/bin",
    HOME: home,
    OMEGA_HOME: path.join(home, ".omega"),
    ...more,
  });
  const settings = (values: object, more: object = {}): void => {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ env: values, ...more }));
  };
  const proxied = (more: object = {}): void =>
    settings({ ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: TOKEN, SOME_SETTING: "x" }, more);
  const located = { locateClaudeCode: () => ({ ok: true as const, path: "/usr/local/bin/claude" }) };
  /** One message through the backend: what `claude` was started with, and the failure. */
  async function turn(
    from: NodeJS.ProcessEnv,
    result: object = { subtype: "success", is_error: false, result: "ok" },
    model?: string,
  ) {
    let started: { args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    const resolved = await resolveClaudeCodeChatBackend({
      env: from,
      ...located,
      ...(model !== undefined ? { model } : {}),
      spawnImpl: (_, args, options) => {
        started = { args, env: options.env! };
        const { child } = makeFakeChild((proc) => {
          proc.stdout.write(`${JSON.stringify({ type: "result", ...result })}\n`);
          proc.finish("is_error" in result && result.is_error ? 1 : 0);
        });
        return child as unknown as ChildProcess;
      },
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    let failure = "";
    await resolved.provider.generate(makeRequest([{ role: "user", content: "hi" }])).catch((error: Error) => {
      failure = error.message;
    });
    return { ...started!, failure, model: resolved.model, provider: resolved.provider };
  }

  it("gets its address and token from the settings, while the tools and the rest of the settings stay out", async () => {
    proxied({ permissions: { allow: ["Bash(*)"] } });
    const from = env({ ANTHROPIC_API_KEY: "test-shell-key", CLAUDECODE: "1" });
    const { args, env: child, provider } = await turn(from);
    expect(child).toMatchObject({ ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_AUTH_TOKEN: TOKEN });
    for (const name of ["ANTHROPIC_API_KEY", "CLAUDECODE", "SOME_SETTING"]) expect(child[name]).toBeUndefined();
    for (const [flag, value] of [["--tools", ""], ["--setting-sources", ""], ["--mcp-config", '{"mcpServers":{}}']] as const)
      expect(args[args.indexOf(flag) + 1], flag).toBe(value);
    expect(args).toContain("--strict-mcp-config");
    expect(args.join(" ")).not.toContain(TOKEN);
    expect(from["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(routeBilling(provider.route)).toBeUndefined();
    let probed: NodeJS.ProcessEnv = {};
    await probeClaudeCodeAuthStatus({ env: from, ...located, execCommand: async (_, __, options) => {
      probed = options.env;
      return { exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" };
    } });
    expect(probed).toEqual(child);
  });

  it("gets both from the environment when the settings name none", async () => {
    const pair = { ANTHROPIC_BASE_URL: "https://proxy.example", ANTHROPIC_API_KEY: TOKEN };
    expect((await turn(env(pair))).env).toMatchObject(pair);
  });

  it.each([
    ["no address", {}, {}],
    ["Anthropic's own address", { ANTHROPIC_BASE_URL: "https://api.anthropic.com" }, {}],
    ["an http address of another computer", { ANTHROPIC_BASE_URL: "http://10.0.0.5:8317" }, {}],
    ["an address in the settings alone, a key in the shell", { ANTHROPIC_BASE_URL: PROXY }, { ANTHROPIC_API_KEY: TOKEN }],
  ])("with %s the Claude sign-in is used, as before", async (_, saved, shell) => {
    settings("ANTHROPIC_API_KEY" in shell ? saved : { ...saved, ANTHROPIC_AUTH_TOKEN: TOKEN });
    const { env: child, provider } = await turn(env({ ANTHROPIC_AUTH_TOKEN: "test-shell-token", ...shell }));
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"])
      expect(child[name], name).toBeUndefined();
    expect(routeBilling(provider.route)).toBe("plan");
  });

  it("signs in to Claude itself without the token of the proxy", async () => {
    proxied();
    let login: NodeJS.ProcessEnv = {};
    await runClaudeCodeAuthLogin({
      env: env({ ANTHROPIC_AUTH_TOKEN: "test-shell-token" }),
      ...located,
      spawnLogin: async (_, __, options) => {
        login = options.env;
        return { exitCode: 0 };
      },
      execCommand: async () => ({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    });
    expect(login["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(login["ANTHROPIC_BASE_URL"]).toBeUndefined();
  });

  it("signs in to Claude itself when the environment names the proxy, which the chat goes on using", async () => {
    const from = env({ ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_API_KEY: TOKEN });
    let login: NodeJS.ProcessEnv = {};
    await runClaudeCodeAuthLogin({
      env: from,
      ...located,
      spawnLogin: async (_, __, options) => {
        login = options.env;
        return { exitCode: 0 };
      },
      execCommand: async () => ({ exitCode: 0, stdout: '{"loggedIn":true}', stderr: "" }),
    });
    expect(login).toEqual(env());
    expect((await turn(from)).env).toMatchObject({
      ANTHROPIC_BASE_URL: PROXY,
      ANTHROPIC_API_KEY: TOKEN,
    });
  });

  it("starts on a model that the proxy has, and takes any that is typed", async () => {
    const options = (...names: string[]) => ({ modelPicker: { options: names.map((model) => ({ model })) } });
    proxied(options("gpt-6.3-astra", "claude-sonnet-5-6"));
    expect((await turn(env())).model).toBe("claude-sonnet-5-6");
    const typed = await turn(env(), undefined, "gpt-6.3-astra");
    expect(typed.args[typed.args.indexOf("--model") + 1]).toBe("gpt-6.3-astra");
    proxied(options("gpt-6.3-astra", CLAUDE_CODE_DEFAULT_MODEL));
    expect((await turn(env())).model).toBe(CLAUDE_CODE_DEFAULT_MODEL);
    proxied({ ...options("gpt-6.3-astra"), model: "gpt-6.2-astra" });
    expect((await turn(env())).model).toBe("gpt-6.2-astra");
    settings({}, options("gpt-6.3-astra"));
    expect((await turn(env())).model).toBe(CLAUDE_CODE_DEFAULT_MODEL);
  });

  it("names the proxy when the sign-in there fails, without its token", async () => {
    proxied();
    const { failure } = await turn(env(), { subtype: "success", is_error: true, result: `Failed to authenticate: ${TOKEN} is unknown` });
    expect(failure).toContain("your proxy at 127.0.0.1:8317");
    expect(failure).toContain("ANTHROPIC_AUTH_TOKEN");
    expect(failure).not.toContain(TOKEN);
    expect(failure).not.toContain("claude auth login");
  });

  it("says how to sign in again when the Claude sign-in has ended", async () => {
    const ended = { subtype: "success", is_error: true, result: "Failed to authenticate: OAuth session expired" };
    expect((await turn(env(), ended)).failure).toContain("claude auth login --claudeai");
  });

  it("is not used where the company allows only sign-ins, nor with a key that the person said no to", async () => {
    const pair = { ANTHROPIC_BASE_URL: PROXY, ANTHROPIC_API_KEY: TOKEN };
    refuseEnvKey(env(pair), "ANTHROPIC_API_KEY");
    expect((await turn(env(pair))).env["ANTHROPIC_API_KEY"]).toBeUndefined();
    proxied();
    expect((await turn(env())).env["ANTHROPIC_AUTH_TOKEN"]).toBe(TOKEN);
    const rules = path.join(home, "rules.json");
    writeFileSync(rules, JSON.stringify({ auth: { allowedLoginMethods: ["oauth-browser"] } }));
    setManagedSettingsSystemPathForTests(rules);
    const { env: child } = await turn(env());
    expect(child["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(child["ANTHROPIC_BASE_URL"]).toBeUndefined();
  });
});

describe("Claude Code profile isolation", () => {
  it("creates private slugged profile directories and injects CLAUDE_CONFIG_DIR", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-claude-profile-"));
    try {
      const dir = await createClaudeCodeProfileDir("Work Account", {
        HOME: home,
        OMEGA_HOME: home,
      });
      expect(dir.startsWith(path.join(home, "claude-profiles"))).toBe(true);
      expect(path.basename(dir)).toBe("work-account");
      expect(claudeCodeProfileEnv({ HOME: home }, dir).CLAUDE_CONFIG_DIR).toBe(dir);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("rejects config directories outside home and symlink escapes", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-claude-config-"));
    const outside = mkdtempSync(path.join(tmpdir(), "omega-claude-outside-"));
    try {
      await expect(validateClaudeCodeConfigDir("/etc", { HOME: home })).rejects.toThrow(
        /contained inside/,
      );
      const link = path.join(home, "link");
      const { symlinkSync } = await import("node:fs");
      symlinkSync(outside, link, "dir");
      await expect(validateClaudeCodeConfigDir(link, { HOME: home })).rejects.toThrow(/symlink/);
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }


  });
});
