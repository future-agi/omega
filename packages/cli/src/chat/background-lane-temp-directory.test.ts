import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  SANDBOX_TEMP_DIRECTORY_PREFIX,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolDefinition,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

// Lead ruling 369 N-2 (R1-CORE-SANDBOX-RECONCILE): a background task that runs in a git worktree of its own (`/bg`)
// builds a LocalSandbox for its run, with a private temp directory (core's default since lead ruling 295). That
// directory is deleted when the task settles, not kept until the process exits. Outcome-only: the lane's one command
// writes $TMPDIR/x and reports the directory; once the task has settled, the directory is gone.
//
// The host's TMPDIR, where the directory and the lane's worktree are made, is a scratch directory of this file's own.
// On Linux the command names an XDG_RUNTIME_DIR, so the private directory is not withheld under the rootless-podman rule.

const created: string[] = [];
let savedTmpdir: string | undefined;
let host = "";
let commandEnv: Record<string, string> = {};

beforeEach(() => {
  host = mkdtempSync(path.join(tmpdir(), "omega-bg-lane-temp-"));
  created.push(host);
  commandEnv = process.platform === "linux" ? { XDG_RUNTIME_DIR: mkdtempSync(path.join(host, "runtime-")) } : {};
  savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = host;
});

afterEach(() => {
  if (savedTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedTmpdir;
  for (const directory of created.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Worktrees and `omega/chat/*` branches the lane added, removed after the test. */
function removeLaneWorktrees(workspaceRoot: string): void {
  const records = git(workspaceRoot, ["worktree", "list", "--porcelain"]).split("\n\n").slice(1);
  for (const record of records) {
    const lines = record.split("\n");
    const worktree = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch refs/heads/".length);
    try { if (worktree !== undefined) git(workspaceRoot, ["worktree", "remove", "--force", worktree]); } catch { /* best effort */ }
    try { if (branch?.startsWith("omega/chat/") === true) git(workspaceRoot, ["branch", "-D", branch]); } catch { /* best effort */ }
  }
  try { git(workspaceRoot, ["worktree", "prune"]); } catch { /* the repository is deleted below */ }
}

/** One call of `lane_temp_probe`, then "Done.". */
class ProbeOnceProvider implements ModelProvider {
  readonly id = "bg-lane-temp-probe";
  readonly supports = ["text"] as const;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.messages.some((message) => message.role === "tool")) return { content: "Done." };
    return { content: "", toolCalls: [{ id: "probe", name: "lane_temp_probe", arguments: {} }] };
  }
}

describe.skipIf(process.platform === "win32")("background lane temp directory (lead ruling 369 N-2)", () => {
  it("deletes an isolated-worktree lane's private temp directory when the task settles", async () => {
    const workspaceRoot = mkdtempSync(path.join(host, "workspace-"));
    git(workspaceRoot, ["init", "--quiet"]);
    git(workspaceRoot, ["config", "user.email", "bg-lane-temp@example.invalid"]);
    git(workspaceRoot, ["config", "user.name", "Background lane temp test"]);
    git(workspaceRoot, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);

    const seen: { directory: string; wrote: boolean }[] = [];
    const probe: ToolDefinition = {
      name: "lane_temp_probe",
      description: "Writes $TMPDIR/x and prints the temp directory a command sees.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true, risk: "low" },
      async execute(_input, context) {
        const result = await context.sandbox.run({
          command: process.execPath,
          args: ["-e", "const fs = require('fs'); const p = require('path').join(process.env.TMPDIR, 'x'); fs.writeFileSync(p, 'lane'); process.stdout.write(process.env.TMPDIR + '|' + fs.existsSync(p))"],
          env: commandEnv,
        });
        const [directory = "", wrote] = result.stdout.split("|");
        seen.push({ directory, wrote: wrote === "true" && existsSync(path.join(directory, "x")) });
        return { ok: result.exitCode === 0, stderr: result.stderr };
      },
    };
    const provider = new ProbeOnceProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [probe] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "fixture", model: provider.id, tools: [probe.name] };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "bg-lane-temp-session", workspaceId: "bg-lane-temp-project" },
      metadata: { chatSessionId: "bg-lane-temp-session", projectId: "bg-lane-temp-project" },
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [probe],
      io: {},
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "bg-lane-temp-session",
      projectId: "bg-lane-temp-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      approvedCommandPrefixes: () => [],
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 10))),
      subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Record the temp directory." }],
    });

    try {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "record the temp directory" });
      expect(started).toMatchObject({ ok: true, id: "bg-1" });
      expect(started.worktree?.path).toBeDefined();
      await runtime.tasks[0]?.promise;
      expect(runtime.tasks[0]?.status, runtime.tasks[0]?.error).toBe("done");

      expect(seen).toHaveLength(1);
      const { directory, wrote } = seen[0]!;
      expect(wrote).toBe(true);
      expect(path.dirname(directory)).toBe(path.resolve(host));
      expect(path.basename(directory).startsWith(SANDBOX_TEMP_DIRECTORY_PREFIX)).toBe(true);
      // The lane's sandbox was disposed when its run ended: its temp directory, and the file in it, are gone.
      expect(existsSync(directory)).toBe(false);
    } finally {
      try {
        await runtime.shutdown();
      } finally {
        removeLaneWorktrees(workspaceRoot);
      }
    }
  }, 60_000);
});
