/**
 * A skill, a saved workflow and a project command run by a name that no list of the composer holds. Typed in full,
 * such a name runs, also when it is the beginning of a built-in command: a skill `/mod` is never read as half of
 * `/model`. The chat, its session and the files are real; only the last step, running the line, is recorded.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordDirectoryTrustDecision } from "../directory-trust.js";
import { admitAndSignSkill, installSkill, setSkillActive } from "../skills-registry.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { ContextPressureProvider } from "./settle-fixture.test-helper.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

/** Never read the developer's real home for saved logins (see App.test.tsx). */
vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const STATUS: TuiStatus = {
  model: "fixture-model",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};
const { render, cleanup } = createTrackedInkRenderer();
let root = "";
let home = "";
let live: ChatTuiController | undefined;

function write(file: string, body: unknown): void {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), JSON.stringify(body));
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-names-ws-"));
  home = mkdtempSync(path.join(tmpdir(), "omega-names-home-"));
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("OMEGA_BRAIN_DIR", path.join(home, "brain"));
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture",
    env: { OMEGA_HOME: home },
  });
  const signed = admitAndSignSkill(
    {
      name: "mod",
      version: "1.0.0",
      description: "A skill whose name begins another command",
      instructions: "Say hello.",
      tools: [],
    },
    undefined,
  );
  if (!signed.ok) throw new Error(signed.blockedReason);
  installSkill({ workspaceRoot: root, sessionId: "fixture", artifact: signed.artifact });
  write(".omega/workflows/stat.workflow.json", {
    id: "stat",
    name: "Fixture",
    entryNodeIds: ["input"],
    outputNodeId: "final",
    nodes: [
      { id: "input", kind: "input" },
      { id: "final", kind: "output", config: { inputFrom: "input" } },
    ],
    edges: [{ id: "e", source: "input", target: "final" }],
  });
  write(".omega/slash-commands/one.json", { name: "sum", prompt: "Say hello." });
  write(".omega/slash-commands/two.json", { name: "summary", prompt: "Say hello." });
});
afterEach(async () => {
  await cleanup();
  await live?.shutdown?.();
  live = undefined;
  vi.unstubAllEnvs();
  for (const dir of [root, home])
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
});

async function openChat() {
  const sent: string[] = [];
  live = createLiveTuiController({
    io: {
      provider: new ContextPressureProvider(),
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      workspace: root,
    },
    args: ["--model", "gemini-3.5-flash", "--no-society-auto", "--max-retries", "0"],
    workspaceRoot: root,
  });
  expect(live.answersSlash?.("/status"), "nothing is answered before the session started").toBe(
    false,
  );
  const controller: ChatTuiController = {
    ...live,
    dispatchSlash: (line: string) => {
      sent.push(line);
    },
  };
  const { stdin, lastFrame } = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={root} />,
  );
  const frame = (): string => lastFrame() ?? "";
  await vi.waitFor(() => expect(live?.answersSlash?.("/status")).toBe(true), { timeout: 30_000 });
  await vi.waitFor(() => expect(frame()).toContain("type a task"));
  /** Type a line; the row under the composer names what Enter will do. */
  const type = async (line: string, hint: string): Promise<void> => {
    stdin.write(line);
    await vi.waitFor(() => expect(frame()).toContain(hint), { timeout: 10_000 });
  };
  return { sent, frame, stdin, type };
}

describe("names only the session knows", () => {
  it("a skill, a workflow and a project command run as typed, and half a name still runs the highlighted one", async () => {
    const { sent, frame, stdin, type } = await openChat();
    for (const line of ["/mod", "/stat"]) {
      await type(line, "⏎ run typed");
      stdin.write("\r");
      await vi.waitFor(() => expect(sent.at(-1)).toBe(line));
    }
    stdin.write("/user:sum");
    await vi.waitFor(() => expect(frame()).toContain("/user:sum"));
    expect(frame()).not.toContain("No command /user:sum");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/mod", "/stat", "/user:sum"]));

    await type("/mode", "⏎ run /mode");
    stdin.write("\u0015");
    await type("/mod", "⏎ run typed");
    stdin.write("\t"); // Tab completes the highlighted command, as before
    await vi.waitFor(() => expect(frame()).toMatch(/› \/mode[l]?(?!\S)/u));
    expect(sent).toHaveLength(3);
    stdin.write("\u0015");

    setSkillActive({ workspaceRoot: root, sessionId: "fixture", name: "mod", active: false });
    await new Promise((resolve) => setTimeout(resolve, 550)); // an answer holds for half a second
    await type("/mod", "⏎ run /mode"); // no longer a command: half a name again
  }, 90_000);
});
