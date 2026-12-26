/**
 * SOC-EXEC-VERIFIER-CONFINE: `omega chat` announces OMEGA_SOCIETY_VERIFY_UNCONFINED at startup,
 * in line mode (on stderr with `--json`) and in the full-screen chat, naming what the team's execution check then runs
 * and with which access, and says nothing when it is off. Any other value is refused: line mode stops at startup with
 * the named error, and the full-screen chat says so at startup. Outcome-only: the text the operator sees and the error.
 * No model call is made.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { chatCommand } from "../chat-command.js";
import { societyVerifyUnconfinedNotice } from "../society/execution-verifier.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage } from "./tui/types.js";

const VAR = "OMEGA_SOCIETY_VERIFY_UNCONFINED";
const NOTICE = societyVerifyUnconfinedNotice({ [VAR]: "1" })!;
const REFUSED = `${VAR} must be 1, 0, empty or unset, got "yes"`;

class QuietProvider implements ModelProvider {
  readonly id = "fixture-quiet";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "ok" };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    yield { kind: "model.stream.completed", response: { content: "ok" } };
  }
}

const scratch = mkdtempSync(path.join(tmpdir(), "omega-verify-notice-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Line-mode chat that reads `/exit` and stops: everything it printed. */
async function lineModeStartup(args: readonly string[], extraEnv: Readonly<Record<string, string>>): Promise<string> {
  const { code, text } = await lineModeRun(args, extraEnv);
  expect(code, text).toBe(0);
  return text;
}

/** Line-mode chat that reads `/exit`: its exit code and what it printed. Rejects when chat refuses to start. */
async function lineModeRun(args: readonly string[], extraEnv: Readonly<Record<string, string>>, chunks: string[] = []): Promise<{ code: number; text: string }> {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  async function* lines(): AsyncIterable<string> {
    yield "/exit";
  }
  const code = await chatCommand(["--backend", "ollama", "--model", "qwen2.5:3b", ...args], {
    stdout: { write: (value: string) => (chunks.push(value), true) },
    stdin: lines(),
    isTty: false,
    color: false,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_NO_UPDATE_CHECK: "1", ...extraEnv },
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    provider: new QuietProvider()
  });
  return { code, text: chunks.join("") };
}

describe("line-mode chat startup", () => {
  it(`prints the notice once when ${VAR}=1`, async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      // Nobody sits at this chat, so what is no answer goes to stderr.
      expect(await lineModeStartup([], { [VAR]: "1" })).not.toContain(VAR);
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(written.split(NOTICE)).toHaveLength(2);
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);

  it("says nothing about it when the variable is unset or 0", async () => {
    for (const env of [{}, { [VAR]: "0" }]) expect(await lineModeStartup([], env)).not.toContain(VAR);
  }, 60_000);

  it("refuses any other value at startup with the named error, and prints no notice", async () => {
    const printed: string[] = [];
    const error = await lineModeRun([], { [VAR]: "yes" }, printed).then(
      () => undefined,
      (reason: unknown) => reason as Error
    );
    expect(error?.name).toBe("SocietyVerifyUnconfinedValueError");
    expect(error?.message).toBe(REFUSED);
    expect(printed.join("")).not.toContain(VAR);
  }, 60_000);

  it("with --json, keeps stdout to records and prints the notice once on stderr", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await lineModeStartup(["--json"], { [VAR]: "1" })).not.toContain(VAR);
      const written = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
      expect(written.split(NOTICE)).toHaveLength(2);
    } finally {
      stderr.mockRestore();
    }
  }, 60_000);
});

const started: { controller: ChatTuiController; workspaceRoot: string }[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  while (started.length > 0) {
    const entry = started.pop()!;
    if (entry.controller.shutdown !== undefined) await entry.controller.shutdown();
    else entry.controller.stop();
    await rm(entry.workspaceRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});

/** The full-screen controller, started: the system messages it showed. */
async function fullScreenStartup(): Promise<string[]> {
  const workspaceRoot = mkdtempSync(path.join(scratch, "tui-"));
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  vi.stubEnv("OMEGA_HOME", path.join(workspaceRoot, ".omega-home"));
  const messages: TuiMessage[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (m) => messages.push(m),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {}
  };
  const controller = createLiveTuiController({
    io: { provider: new QuietProvider(), memory: new InMemoryMemoryStore(), workspace: workspaceRoot },
    args: ["--model", "fixture", "--no-society-auto"],
    workspaceRoot
  });
  started.push({ controller, workspaceRoot });
  await controller.start(handlers);
  return messages.filter((m) => m.role === "system").map((m) => m.text);
}

describe("full-screen chat startup", () => {
  it(`shows the notice as a system message when ${VAR}=1`, async () => {
    vi.stubEnv(VAR, "1");
    const system = await fullScreenStartup();
    expect(system.filter((text) => text === NOTICE)).toHaveLength(1);
  }, 60_000);

  it("says at startup that any other value is refused, and still starts", async () => {
    vi.stubEnv(VAR, "yes");
    const system = await fullScreenStartup();
    expect(system.filter((text) => text.includes(VAR))).toEqual([
      `⚠ ${REFUSED}: a team run that would check its answers fails until you change it.`
    ]);
  }, 60_000);

  it("shows nothing about it when the variable is unset", async () => {
    vi.stubEnv(VAR, "");
    const system = await fullScreenStartup();
    expect(system.some((text) => text.includes(VAR))).toBe(false);
  }, 60_000);
});
