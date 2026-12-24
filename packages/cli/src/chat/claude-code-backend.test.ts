import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import type { ModelRequest, ModelStreamEvent } from "@omega/core";
import { describe, expect, it } from "vitest";
import { routeBilling } from "../providers/resolve-selection.js";
import {
  CLAUDE_CODE_BACKEND,
  CLAUDE_CODE_DEFAULT_MODEL,
  CLAUDE_CODE_NO_TOOLS_NOTE,
  buildClaudeCodeTurnPrompt,
  claudeCodeChatEnv,
  createClaudeCodeChatProvider,
  parseClaudeCodeAuthStatusOutput,
  parseClaudeCodeStreamLine,
  probeClaudeCodeAuthStatus,
  resolveClaudeCodeChatBackend,
  runClaudeCodeAuthLogin,
} from "./claude-code-backend.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";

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

  it("tells Claude on every turn that this chat has no tools, ahead of the runtime's prompt", async () => {
    const records: FakeChildRecord[] = [];
    const provider = recordingProvider(records);
    await provider.generate(makeRequest([{ role: "system", content: "Use `tool_search`." }, { role: "user", content: "Q1" }]));
    await provider.generate(makeRequest([{ role: "user", content: "No system prompt" }]));
    expect(systemPromptArg(records[0]!)).toBe(
      `--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}\n\nUse \`tool_search\`.`,
    );
    expect(systemPromptArg(records[1]!)).toBe(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}`);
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

    expect(records[0]!.args).toContain(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}\n\nProject instructions`);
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
    expect(records[1]!.args).toContain(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}\n\nProject instructions`);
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
    expect(records[3]!.args).toContain(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}\n\nSys B (changed)`);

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
    expect(seenArgs[0]).toContain(`--append-system-prompt=${CLAUDE_CODE_NO_TOOLS_NOTE}\n\n---\ntitle: AGENTS\n---`);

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
