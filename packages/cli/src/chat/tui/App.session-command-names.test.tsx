import { messageBoxText } from "./message-box.test-helper.js";
/**
 * A skill, a saved workflow and a project command run by a name that no list of the composer holds. Typed in full,
 * such a name runs, also when it is the beginning of a built-in command: a skill `/mod` is never read as half of
 * `/model`. The chat, its session and the files are real; only the last step, running the line, is recorded.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony, recordDirectoryTrustDecision } from "../directory-trust.js";
import { admitAndSignSkill, installSkill, setSkillActive } from "../skills-registry.js";
import { readOwnSlashCommands } from "../own-slash-commands.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./live-controller.js";
import { ContextPressureProvider } from "./settle-fixture.test-helper.js";
import { isOwnSlashCommand } from "./slash-newer-commands.js";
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

async function openChat({ asksForTrust = false, starts = true } = {}) {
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
    ...(starts ? {} : { start: () => undefined }),
  };
  const { stdin, lastFrame } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={100}
      workspaceRoot={root}
      {...(asksForTrust
        ? { trustCeremony: buildTrustCeremony({ workspaceRoot: root, homeDir: "/home/dev" }) }
        : {})}
    />,
  );
  const frame = (): string => lastFrame() ?? "";
  if (asksForTrust) {
    await vi.waitFor(() => expect(frame()).toMatch(/do you trust the folder/iu));
    await new Promise((resolve) => setTimeout(resolve, 700)); // the card takes no key in its first moment
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(frame()).toMatch(/❯ Yes/u));
    await new Promise((resolve) => setTimeout(resolve, 200)); // the Enter comes after the frame that shows the choice, as fast as a hand
    stdin.write("\r");
    await vi.waitFor(() => expect(frame()).not.toMatch(/do you trust the folder/iu));
  }
  if (starts)
    await vi.waitFor(() => expect(live?.answersSlash?.("/status")).toBe(true), { timeout: 30_000 });
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  /** Type a line; the menu marks what Enter takes, and nothing (`undefined`) where Enter sends what is typed. */
  const type = async (line: string, marked: string | undefined): Promise<void> => {
    stdin.write(line);
    await vi.waitFor(
      () => {
        expect(messageBoxText(frame())).toBe(line);
        expect(frame()).toContain(marked === undefined ? "Enter sends · Esc back" : "Enter chooses · Esc back");
        if (marked === undefined) expect(frame()).not.toMatch(/^ *│ ❯ \/\S+ {2,}[^\s│]/mu);
        else expect(frame()).toContain(`❯ ${marked} `);
      },
      { timeout: 10_000 },
    );
  };
  return { sent, frame, stdin, type };
}

const FIXTURE_WORKFLOW = {
  id: "own",
  name: "Fixture",
  entryNodeIds: ["input"],
  outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "final", kind: "output", config: { inputFrom: "input" } },
  ],
  edges: [{ id: "e", source: "input", target: "final" }],
};

describe("names only the session knows", () => {
  it("a skill, a workflow and a project command run as typed, and half a name still runs the highlighted one", async () => {
    const { sent, frame, stdin, type } = await openChat();
    for (const line of ["/mod", "/stat"]) {
      await type(line, undefined);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent.at(-1)).toBe(line));
    }
    stdin.write("/user:sum");
    await vi.waitFor(() => expect(frame()).toContain("/user:sum"));
    expect(frame()).not.toContain("There is no /user:sum");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/mod", "/stat", "/user:sum"]));

    await type("/mode", "/mode");
    stdin.write("\u0015");
    await type("/mod", undefined);
    stdin.write("\t"); // Tab completes the highlighted command, as before
    await vi.waitFor(() => expect(messageBoxText(frame())).toMatch(/^\/model?$/u));
    expect(sent).toHaveLength(3);
    stdin.write("\u0015");

    setSkillActive({ workspaceRoot: root, sessionId: "fixture", name: "mod", active: false });
    await type("/mod", "/model"); // no longer a command: half a name again
  }, 90_000);

  it("a project command that comes, changes or goes while the chat is open is so in the menu at the next /", async () => {
    const { frame, stdin, type } = await openChat();
    const menu = async (text: string, isThere: boolean): Promise<void> => {
      await type("/user:", "/user:sum");
      await vi.waitFor(() =>
        isThere ? expect(frame()).toContain(text) : expect(frame()).not.toContain(text),
      );
      stdin.write("\u0015");
      await vi.waitFor(() => expect(frame()).not.toContain("/user:"));
    };
    await menu("/user:three", false);
    write(".omega/slash-commands/three.json", { name: "three", summary: "First words", prompt: "Hi" });
    await menu("First words", true);
    write(".omega/slash-commands/three.json", { name: "three", summary: "Other words", prompt: "Hi" });
    await menu("Other words", true);
    rmSync(path.join(root, ".omega/slash-commands/three.json"));
    await menu("/user:three", false);

    recordDirectoryTrustDecision({
      workspaceRoot: root,
      decision: "reduced",
      sessionId: "another window",
      env: { OMEGA_HOME: home },
    });
    stdin.write("/user:");
    await vi.waitFor(() => expect(frame()).toContain("There is no"));
    expect(frame()).not.toContain("/user:sum");
  }, 90_000);

  it("typed before the session has started, a skill and a workflow run as typed too", async () => {
    write(".omega/workflows/connecto.workflow.json", FIXTURE_WORKFLOW);
    const { sent, stdin, type } = await openChat({ starts: false });
    for (const line of ["/mod", "/stat", "/connecto"]) {
      await type(line, undefined);
      stdin.write("\r");
      await vi.waitFor(() => expect(sent.at(-1)).toBe(line));
    }
    await type("/connec", "/connect "); // half a name still runs the highlighted one
  }, 90_000);

  it("in a folder trusted at the start card, a workflow typed before the session has started runs as typed", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home);
    const { sent, stdin, type } = await openChat({ asksForTrust: true, starts: false });
    await type("/stat", undefined);
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/stat"]));
  }, 90_000);

  it("an own /pr runs at the first Enter, and the menu shows the built-in beside it as /omega:pr", async () => {
    const signed = admitAndSignSkill(
      {
        name: "pr",
        version: "1.0.0",
        description: "My own way",
        instructions: "Do it.",
        tools: [],
      },
      undefined,
    );
    if (!signed.ok) throw new Error(signed.blockedReason);
    installSkill({ workspaceRoot: root, sessionId: "fixture", artifact: signed.artifact });
    const { sent, frame, stdin, type } = await openChat();
    await type("/pr", "/pr ");
    expect(frame()).toMatch(/❯ \/pr .*Skill: My own way/u);
    expect(frame()).toMatch(/omega:pr .*Omega · push/u);
    expect(frame()).not.toContain("/privacy");
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/pr"]));

    await type("/pr", "/pr ");
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(frame()).toContain("❯ /omega:pr "));
    stdin.write("\r");
    await vi.waitFor(() => expect(sent).toEqual(["/pr", "/omega:pr"]));

    await type("/omega:p", "/omega:pr");
    stdin.write("\u0015");
    setSkillActive({ workspaceRoot: root, sessionId: "fixture", name: "pr", active: false });
    await type("/pr", "/pr ");
    await vi.waitFor(() => expect(frame()).not.toContain("Skill: My own way"));
    stdin.write("\r"); // the built-in's own first Enter again: it only fills in
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent).toEqual(["/pr", "/omega:pr"]);
  }, 90_000);

  it("a workflow of the repository does not take /secret, and the chat says so; an own skill does, and its row says what it is", async () => {
    write(".omega/workflows/secret.workflow.json", FIXTURE_WORKFLOW);
    const first = await openChat();
    await vi.waitFor(() =>
      expect(first.frame()).toContain("skipped secret.workflow.json (workspace)"),
    );
    await first.type("/secret NAME", undefined);
    first.stdin.write("\r");
    await vi.waitFor(() => expect(first.frame()).toMatch(/Paste the value of NAME/u));
    expect(first.sent).toEqual([]);
    await cleanup();
    await live?.shutdown?.();

    const signed = admitAndSignSkill(
      {
        name: "secret",
        version: "1.0.0",
        description: "Keeps one",
        instructions: "Do it.",
        tools: [],
      },
      undefined,
    );
    if (!signed.ok) throw new Error(signed.blockedReason);
    installSkill({ workspaceRoot: root, sessionId: "fixture", artifact: signed.artifact });
    const own = await openChat();
    await own.type("/secret", "/secret");
    await vi.waitFor(() => expect(own.frame()).toContain("Yours, not Omega's secret field"));
    own.stdin.write(" NAME");
    await vi.waitFor(() => expect(own.frame()).toContain("/secret NAME"));
    own.stdin.write("\r");
    await vi.waitFor(() => expect(own.sent).toEqual(["/secret NAME"]));
    own.stdin.write("/omega:secret NAME");
    await vi.waitFor(() => expect(own.frame()).toContain("/omega:secret NAME"));
    own.stdin.write("\r");
    await vi.waitFor(() => expect(own.frame()).toMatch(/Paste the value of NAME/u));
  }, 90_000);

  it("in a folder that is trusted at the start card, the menu names the workflow that runs", async () => {
    rmSync(home, { recursive: true, force: true });
    mkdirSync(home);
    write(".omega/workflows/pr.workflow.json", FIXTURE_WORKFLOW);
    const { frame, type } = await openChat({ asksForTrust: true });
    await type("/pr", "/pr ");
    expect(frame()).toMatch(/❯ \/pr .*Workflow: Fixture \(workspace\)/u);
    expect(frame()).toContain("omega:pr");
  }, 90_000);

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a project folder that cannot be read is one without skills: the commands are listed",
    async () => {
      const { type, stdin } = await openChat({ starts: false });
      chmodSync(path.join(root, ".omega"), 0o000);
      try {
        await new Promise((resolve) => setTimeout(resolve, 700));
        await type("/pr", "/pr ");
        stdin.write("\u0015");
        expect(isOwnSlashCommand("/pr")).toBe(false);
        expect(readOwnSlashCommands(root, process.env)).toBeDefined();
      } finally {
        chmodSync(path.join(root, ".omega"), 0o700);
      }
    },
    90_000,
  );
});
