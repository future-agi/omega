/** A helper can work in a checkout of its own. A page it reads is kept there, and is no change of the helper. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, LocalSandbox } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  prepareBackgroundWorktree,
  reasonToKeepWorktree,
  summarizeBackgroundWorktree,
  sweepStaleBackgroundWorktrees,
} from "./background-worktrees.js";
import { type ChatToolRuntime, createChatToolRuntime } from "./tool-runtime.js";

let repo = "";
let runtime: ChatToolRuntime;

beforeEach(async () => {
  vi.stubEnv("OMEGA_WEB_FETCH_ALLOWED_DOMAINS", "fixture.example");
  repo = mkdtempSync(path.join(tmpdir(), "omega-page-helper-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo });
  git("init", "-q");
  writeFileSync(path.join(repo, "a.txt"), "one\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  runtime = await createChatToolRuntime({
    provider: new EchoModelProvider(),
    config: {},
    workspaceRoot: repo,
    io: {
      fetch: (async () =>
        new Response('{"value":42}', {
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    },
    json: true,
    isTty: false,
    buildBaseTools: () => [],
    loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
    discoverPlatformTools: async () => ({ tools: [], notes: [] }),
    mayKeepPage: () => true,
  });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await runtime.dispose();
  await sweepStaleBackgroundWorktrees({ workspaceRoot: repo, maxAgeMs: -1 });
  rmSync(repo, { recursive: true, force: true });
});

const pagesIn = (folder: string): readonly string[] => {
  const pages = path.join(folder, ".omega-artifacts", "web-fetch");
  return existsSync(pages) ? readdirSync(pages) : [];
};

async function read(tool: string, folder: string): Promise<void> {
  const url = "https://fixture.example/a.json";
  await runtime.tools
    .find(({ name }) => name === tool)
    ?.execute(tool === "web_fetch" ? { url } : { requests: [{ url }] }, {
      sandbox: new LocalSandbox({ mode: "local", root: folder, confineShell: "off" }),
      runId: "r",
      agentId: "a",
      turn: 1,
    } as never);
}

describe.each(["web_fetch", "web_fetch_many"])("a page that a helper reads with %s", (tool) => {
  it("stays in the helper's own checkout and is no change of it", async () => {
    const made = await prepareBackgroundWorktree({
      workspaceRoot: repo,
      sessionId: "s-page",
      taskId: "bg-1",
    });
    if (!made.ok) throw new Error(made.reason);
    await read(tool, made.worktree.path);
    expect(pagesIn(made.worktree.path)).toHaveLength(1);
    expect(existsSync(path.join(repo, ".omega-artifacts"))).toBe(false);
    expect(await summarizeBackgroundWorktree(made.worktree)).toMatchObject({
      status: "",
      changedPaths: [],
    });
    expect(await reasonToKeepWorktree({ worktree: made.worktree })).toBeUndefined();
  });

  it("goes into the project when the reader works there", async () => {
    await read(tool, repo);
    expect(pagesIn(repo)).toHaveLength(1);
  });
});
