import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { InMemoryDurableRunStore, type ToolCall } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chatCommand } from "../../chat-command.js";
import type { GitExecOptions } from "../git-exec.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/** Every `git stash create` of the chat: what it returned, and whether the turn's new file was there yet. */
const stashes = vi.hoisted(
  () => [] as { readonly snapshot: string; readonly sawNewFile: boolean }[],
);
const NEW_FILE = "added.txt";

vi.mock("../git-exec.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../git-exec.js")>();
  return {
    ...real,
    execGit: async (args: readonly string[], options: GitExecOptions): Promise<string> => {
      const out = await real.execGit(args, options);
      if (args[0] === "stash" && args[1] === "create" && options.cwd !== undefined) {
        stashes.push({
          snapshot: out.trim(),
          sawNewFile: existsSync(path.join(options.cwd, NEW_FILE)),
        });
      }
      return out;
    },
  };
});

const SIDE_AGENTS = [
  "harness-skeptic",
  "omega-executed-spec-verifier",
  "chat-model-skeptic-verifier",
];
const SKEPTIC =
  'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}';

describe("the verify receipt's snapshot of the working tree", () => {
  let workspace: string;
  let controller: ChatTuiController | undefined;
  const env = () => ({
    HOME: workspace,
    OMEGA_HOME: path.join(workspace, ".omega"),
    OMEGA_BRAIN_DIR: path.join(workspace, "brain"),
  });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8" });

  beforeEach(async () => {
    stashes.length = 0;
    workspace = await mkdtemp(path.join(tmpdir(), "omega-tui-diff-baseline-"));
    git("init", "--quiet");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    await writeFile(path.join(workspace, "kept.txt"), "one\n");
    git("add", "kept.txt");
    git("commit", "--quiet", "-m", "start");
    // Changed before the chat: the receipt must not count it as this turn's.
    await writeFile(path.join(workspace, "kept.txt"), "one\ntwo\n");
    for (const [name, value] of Object.entries(env())) vi.stubEnv(name, value);
  });
  afterEach(async () => {
    if (controller?.shutdown !== undefined) await controller.shutdown();
    else controller?.stop();
    controller = undefined;
    vi.unstubAllEnvs();
    await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  });

  it("is not taken for a turn that only answers, and is taken once, before the first write, for a turn that writes", async () => {
    const write: ToolCall = {
      id: "write-1",
      name: "file_write",
      arguments: { path: NEW_FILE, content: "new\n" },
    };
    const provider = functionModel({
      id: "fixture",
      stream: true,
      respond(request) {
        if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
        const last = JSON.stringify(request.messages.at(-1));
        return last.includes("WRITE IT") ? { toolCalls: [write] } : "Done.";
      },
    });
    const status: Partial<TuiStatus>[] = [];
    const nothing = () => {};
    const handlers: TuiEventHandlers = {
      onMessage: nothing,
      onStreamDelta: nothing,
      onStreamEnd: nothing,
      onTool: nothing,
      onThinking: nothing,
      onStatus: (item) => status.push(item),
      onApproval: (request) => controller?.resolveApproval(request.id, "once"),
      onModelOptions: nothing,
      onSocietyTree: nothing,
      onExit: nothing,
    };
    controller = createLiveTuiController({
      io: { provider, sessionStore: new InMemoryDurableRunStore(), workspace, env: env() },
      args: [
        "--model",
        "fixture",
        "--brain-dir",
        path.join(workspace, "brain"),
        "--no-society-auto",
      ],
      workspaceRoot: workspace,
    });
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    const settled = () => status.filter((item) => item.settledTurn === true).length;
    const until = (check: () => void) => vi.waitFor(check, { timeout: 30_000 });

    controller.submit("What does kept.txt hold?");
    await until(() => expect(settled()).toBe(1));
    expect(stashes).toEqual([]);

    controller.submit("WRITE IT");
    await until(() => expect(settled()).toBe(2));
    expect(existsSync(path.join(workspace, NEW_FILE))).toBe(true);
    expect(stashes).toHaveLength(1);
    expect(stashes[0]!.sawNewFile).toBe(false);
    // The snapshot holds the change made before the chat, so a diff from it shows none of it.
    expect(git("diff", "--numstat", stashes[0]!.snapshot, "--")).toBe("");
  }, 60_000);

  it("is not taken for the answers of a line-mode chat", async () => {
    let stdout = "";
    await chatCommand(["--workspace", workspace, "--backend", "echo"], {
      env: env(),
      sessionStore: new InMemoryDurableRunStore(),
      stdin: (async function* () {
        yield "first";
        yield "second";
      })(),
      stdout: { write: (text: string) => ((stdout += text), true) },
      stderr: { write: () => true },
      isTty: false,
    });
    expect(stdout).toContain("Echo: second");
    expect(stashes).toEqual([]);
  }, 60_000);
});
