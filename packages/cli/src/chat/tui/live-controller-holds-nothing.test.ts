/**
 * The start of a real chat session, and its first message, wait for no program with the event loop held: a key that is pressed then is
 * read. And the start gives the loop its turns between its parts. Counted, not timed, so a slow machine changes nothing.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, type ModelProvider, type ModelStreamEvent } from "@omega/core";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { currentGitBranchAsync, resetGitBranchCacheForTests } from "../git-branch.js";
import { createLiveTuiController } from "./live-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiMessage, TuiStatus } from "./types.js";

// Set in Node's own module: `@omega/core` is loaded beside the tests and would not see a mock.
const childProcess = createRequire(import.meta.url)(
  "node:child_process",
) as typeof import("node:child_process");
const waitedFor: string[] = [];
const real = {
  spawnSync: childProcess.spawnSync,
  execFileSync: childProcess.execFileSync,
  execSync: childProcess.execSync,
};
for (const name of ["spawnSync", "execFileSync", "execSync"] as const)
  Object.assign(childProcess, {
    [name]: (...given: [string, ...unknown[]]) => {
      waitedFor.push(
        [given[0], ...(Array.isArray(given[1]) ? given[1].slice(0, 3) : [])]
          .join(" ")
          .slice(0, 100),
      );
      return (real[name] as (...all: unknown[]) => unknown)(...given);
    },
  });
syncBuiltinESMExports();
afterAll(() => {
  Object.assign(childProcess, real);
  syncBuiltinESMExports();
});

class Answers implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate(): Promise<{ content: string }> {
    return { content: "All good." };
  }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate();
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

let root: string;
let home: string;
let controller: ChatTuiController | undefined;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-holds-ws-"));
  home = await mkdtemp(path.join(tmpdir(), "omega-holds-home-"));
  execFileSync("git", ["-C", root, "init", "--quiet"], { stdio: "ignore" });
  await writeFile(path.join(home, "config.json"), "{}");
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture",
    env: { OMEGA_HOME: home },
  });
  resetGitBranchCacheForTests();
});
afterEach(async () => {
  await controller?.shutdown?.();
  controller = undefined;
  for (const dir of [root, home])
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

it("a start and its first message", { timeout: 120_000 }, async () => {
  await currentGitBranchAsync(root); // the launch reads it before it makes the session
  const messages: TuiMessage[] = [];
  const status: Partial<TuiStatus>[] = [];
  const handlers: TuiEventHandlers = {
    onMessage: (message) => void messages.push(message),
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onStatus: (next) => void status.push(next),
    onApproval: () => {},
    onModelOptions: () => {},
    onExit: () => {},
  };
  const live = createLiveTuiController({
    io: {
      provider: new Answers(),
      memory: new InMemoryMemoryStore(),
      workspace: root,
      env: { ...process.env, OMEGA_HOME: home, OMEGA_BRAIN_DIR: path.join(home, "brain") },
    },
    args: ["--model", "fixture", "--max-retries", "0", "--no-society-auto"],
    workspaceRoot: root,
  });
  controller = live;
  let turns = 0;
  let counts = true;
  const next = (): void => {
    turns += 1;
    if (counts) setImmediate(next);
  };
  waitedFor.length = 0;
  setImmediate(next);
  await live.start(handlers);
  counts = false;
  expect(status.at(-1)?.statusLabel).not.toBe("error"); // a start that fails early would count nothing
  expect(messages.map((message) => message.text).join("\n")).not.toMatch(
    /Startup failed|not started/u,
  );
  expect(waitedFor).toEqual([]);
  expect(turns).toBeGreaterThan(20);

  live.submit("hello there");
  await vi.waitFor(() => expect(status.some((one) => one.settledTurn === true)).toBe(true), {
    timeout: 60_000,
  });
  expect(messages.some((message) => message.text.includes("All good."))).toBe(true);
  expect(waitedFor).toEqual([]);
});
