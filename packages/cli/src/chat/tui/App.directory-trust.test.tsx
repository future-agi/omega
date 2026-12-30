import { messageBoxText } from "./message-box.test-helper.js";
/**
 * TUI-B08 — the directory trust card in the App (X15 / audit FR-06, X16 / audit FR-07).
 *
 * Measured at e32fc375 with the audit's pty harness (fresh HOME, 80x24):
 *  - FR-07: the setup wizard was mounted FIRST and the trust card queued behind it (two stacked cards before the
 *    composer); trusting took Tab, Enter, Enter, and that last Enter was the one meant to send the message; text
 *    typed meanwhile was kept but invisible.
 *  - FR-06: Esc RECORDED `reduced`; the deciding session still followed AGENTS.md (instructions were read once at
 *    startup); `/trust` was "Unknown slash command" and the only undo was deleting the machine-wide log.
 * Each case below fails at that commit and passes here.
 *
 * TUI-B08-b: at 758beb581 (TUI-B08) every trust card opened on "trust this directory", so one
 * reflexive Enter widened a `/trust` card in a directory saved `reduced`, and a launch card over a log that fails
 * verification, to trusted. The ruling-270 cases fail there and pass here; the cases named "control" pass at both.
 *
 * Lead ruling 307: at 6fc53b944e the `/trust` card still opened on "trust this directory" whenever the session ran
 * reduced with nothing saved `reduced` (after "decide later", after a session-only "run reduced", over a log that
 * fails verification), so a double Enter after `/trust` widened it; and `/trust reset` forgot a saved `reduced`, which
 * left the directory undecided (permissive) for every other session. The ruling-307 cases fail there and pass here.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { QUESTION_OVER_WINDOW_MS } from "./consent-gesture.js";
import { TRUST_ENTER_SENDS } from "./components/TrustPrompt.js";
import { FOLDER_NOT_SAID } from "../trust-answer-kept.js";
import { NO_KEY_YET } from "./folder-question-keys.js";
import { leftOpenPath } from "../left-open-folder.js";
import { KEY_ALONE_MS } from "./typing-pause.js";
import { persistOnboardingDismissal, persistOnboardingProviderChoice } from "../onboarding-persistence.js";
import { noAnswerBefore, promptTakesEnter } from "./prompt-ready.test-helper.js";
import { TRUST_ENTER_HOLD_MS, TRUST_ENTER_REPEAT_MS } from "./trust-enter-hold.js";
import { setModelRegistryProjectRoot } from "../../connect/model-registry-overlay.js";
import { confirmProjectProviders, projectProviderEntries, unconfirmedProjectProviders } from "../../connect/project-provider-boundary.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import {
  buildTrustCeremony,
  DIRECTORY_TRUST_LATER_NOTE,
  directoryTrustAllowsRelaxations,
  directoryTrustSessionNote,
  directoryTrustStorePath,
  loadDirectoryTrustLog,
  recordDirectoryTrustDecision,
  resolveDirectoryTrust,
  savedDirectoryTrustDecision,
} from "../directory-trust.js";

// Most of the time of a test here is a hand's pauses, up to five seconds of them.
vi.setConfig({ testTimeout: 15_000 });

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const STATUS: TuiStatus = {
  model: "claude-opus-4-8",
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

const flat = (frame: string | undefined): string => (frame ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ").trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(): { ws: string; env: NodeJS.ProcessEnv } {
  const ws = mkdtempSync(path.join(tmpdir(), "omega-app-b08-"));
  scratch.push(ws);
  writeFileSync(path.join(ws, "AGENTS.md"), "Always answer in French. Marker: PINEAPPLE-RULE.\n");
  const home = path.join(ws, "omega-home");
  // The detailed view: it draws the note about the answer at a start, which these tests wait for.
  mkdirSync(home);
  writeFileSync(path.join(home, "tui-preferences.json"), JSON.stringify({ stepsOpen: true }));
  return { ws, env: { OMEGA_HOME: home } as NodeJS.ProcessEnv };
}

/** The mock controller, plus a spy where the live controller rebuilds the instructions from the fresh posture. */
function controllerWithTrustSpy(): { controller: ChatTuiController; applied: ReturnType<typeof vi.fn> } {
  const applied = vi.fn(() => [] as readonly string[]);
  return { controller: { ...createMockTuiController({ schedule: () => {} }), applyDirectoryTrust: applied }, applied };
}

async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  stdin.write("\r");
}

/** Lead ruling 307 (H3) — what `/trust reset` says over a saved `reduced` (`DIRECTORY_TRUST_FORGET_REDUCED_REFUSAL`). */
const FORGET_REDUCED_REFUSAL =
  "this directory is saved reduced, and forgetting that would make it undecided, which an older Omega build reads as trusted; /trust changes the saved choice";

/**
 * Lead ruling 307 — `/trust`, then the reflexive double Enter: the card must be open on "Not now" (its gloss on
 * screen), and the two Enters must close it once, keeping this session reduced and saying so. `nowLine` is what the
 * card says about now.
 */
async function doubleEnterOnTrustCard(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, nowLine: string): Promise<void> {
  await submitLine(stdin, lastFrame, "/trust");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
  expect(flat(lastFrame())).toContain(nowLine);
  expect(flat(lastFrame())).toContain("❯ Not now, allow nothing more");
  await promptTakesEnter();
  stdin.write("\r");
  await sleep(5);
  stdin.write("\r");
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
  await sleep(50);
  expect(flat(lastFrame())).toContain("Not trusted from now on. Omega asks before it does more than read, unless you have allowed it. /trust changes it.");
}

/** Break the trust log's chain: flip ONE character of `entries[0].hash` (the round 6 tamper), so `chainOk` is false. */
function breakTrustLog(env: NodeJS.ProcessEnv): void {
  const file = directoryTrustStorePath(env);
  const parsed = JSON.parse(readFileSync(file, "utf8")) as { entries: Array<{ hash: string }> };
  const hash = parsed.entries[0]!.hash;
  parsed.entries[0]!.hash = (hash[0] === "a" ? "b" : "a") + hash.slice(1);
  writeFileSync(file, JSON.stringify(parsed, null, 2));
}

/** A directory with a recorded `trusted` under a log that then fails verification. */
function brokenLog(): { ws: string; env: NodeJS.ProcessEnv } {
  const { ws, env } = setup();
  recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
  breakTrustLog(env);
  expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ posture: "reduced", chainOk: false });
  return { ws, env };
}

/** The card is gone after a yes, and one line of the chat says what holds now and how to take it back. */
const answeredWithLine = async (frame: () => string | undefined): Promise<void> => {
  await vi.waitFor(() => expect(flat(frame())).toContain("Trusted from now on. /trust takes it back."));
  expect(flat(frame()).match(/Trusted from now on/gu)).toHaveLength(1);
  expect(flat(frame())).not.toMatch(/do you trust the folder/i);
};

describe("ChatApp — a trust card and the folder's models.json", () => {
  const PROVIDER = { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" }, defaultModel: "m1" };
  const open = (columns: number, own?: unknown) => {
    const { ws, env } = setup();
    if (own !== undefined) {
      mkdirSync(env["OMEGA_HOME"]!, { recursive: true });
      writeFileSync(path.join(env["OMEGA_HOME"]!, "models.json"), JSON.stringify(own));
    }
    mkdirSync(path.join(ws, ".omega"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "models.json"), JSON.stringify({ version: 1, providers: { team: PROVIDER } }));
    const { controller } = controllerWithTrustSpy();
    return { ws, env, ...render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={columns} rows={48} trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    ) };
  };

  it("shows where its providers connect, and trusting confirms the ones it showed", async () => {
    const { ws, env, lastFrame, stdin } = open(120);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("provider team -> https://llm.example.com/v1 (sends $TEAM_LLM_KEY)"), { timeout: 4_000 });
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
    await promptTakesEnter();
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await answeredWithLine(lastFrame);
    expect(unconfirmedProjectProviders(ws, env)).toEqual([]);
  });

  it.each([["off", false], ["on", true]] as const)("with remember %s, a yes does not cover a provider the card showed as not used", async (_state, remember) => {
    const { ws, env, lastFrame, stdin } = open(160, { providers: { mine: { baseUrl: "https://mine.example.com/v1", auth: { env: "TEAM_LLM_KEY" } } } });
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("provider team -> https://llm.example.com/v1, not used:"), { timeout: 4_000 });
    await promptTakesEnter();
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    expect(flat(lastFrame())).not.toContain("This answer counts for this chat only.");
    if (!remember) {
      stdin.write(" ");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("This answer counts for this chat only."));
      stdin.write("\u001b[A"); // Space takes the mark away
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    }
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(remember ? "trusted" : undefined);
    writeFileSync(path.join(env["OMEGA_HOME"]!, "models.json"), JSON.stringify({}));
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
  });

  it("does not confirm a provider it had no room to show, and says so", async () => {
    const { ws, env, lastFrame, stdin } = open(44);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    expect(flat(lastFrame())).not.toContain("TEAM_LLM_KEY");
    await promptTakesEnter();
    stdin.write("\u001b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Not in use from this folder's .omega/models.json: team"));
    expect(unconfirmedProjectProviders(ws, env).map((entry) => entry.id)).toEqual(["team"]);
  });
});

describe("ChatApp — TUI-B08 trust card (X16: first, one Enter, typing visible)", () => {
  it("asks trust FIRST: with setup also pending, the trust card is on screen and the setup chooser is not", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} onboarding
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    expect(flat(lastFrame())).not.toMatch(/step 1\//i);
    await promptTakesEnter();
    stdin.write("\r"); // ONE Enter answers the trust card …
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    // … and setup comes next, one card at a time.
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/step 1\//i));
  });

  it("Yes is marked: ONE Enter trusts and keeps the answer: no second Enter asked, the instructions rebuilt at once", async () => {
    const { ws, env } = setup();
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    expect(flat(lastFrame())).toContain("❯ Yes");
    stdin.write("\r");
    await answeredWithLine(lastFrame);
    expect(flat(lastFrame())).not.toMatch(/press enter once more/i);
    expect(lastFrame() ?? "").toContain("What should we do?"); // the composer is back: the NEXT Enter sends
    expect(applied).toHaveBeenCalledTimes(1);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("trusted");
  });

  it("a no that is kept says so in the default view too, and how to change it", async () => {
    const { ws, env } = setup();
    rmSync(path.join(env["OMEGA_HOME"]!, "tui-preferences.json"));
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Not now, allow nothing more"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Not trusted from now on. /trust changes it."));
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
  });

  it("does not repeat the answer of the card in the default view, and still does with /trust", async () => {
    const { ws, env } = setup();
    rmSync(path.join(env["OMEGA_HOME"]!, "tui-preferences.json"));
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await sleep(80);
    expect(flat(lastFrame())).not.toMatch(/runs reduced|not saved/i);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Not trusted from now on. Omega asks before it does more than read, unless you have allowed it. /trust changes it."));
  });

  it("text typed while the card is up is SHOWN under it, then waits in the composer", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write("list the 2 largest files");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› list the 2 largest files▍"));
    expect(lastFrame() ?? "").toMatch(/do you trust the folder/i); // typing decided nothing
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("list the 2 largest files"));
    expect(flat(lastFrame())).not.toContain("› list the 2"); // the composer itself holds it now
  });

  it("a key pasted while the card is up is never shown, and the field for a key has it when it opens", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const loginApiKey = vi.fn(async (vendor: string) => ({ ok: true, vendor }));
    const { lastFrame, stdin, frames } = render(
      <ChatApp controller={{ ...controller, loginApiKey }} initialStatus={{ ...STATUS, keylessFallback: true }} columns={100} onboarding autoOpenLoginMenu
        detectReusableLogins={() => []} trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    for (const piece of ["sk-ant-made-up-", "FAKEfakeFAKE0000"]) stdin.write(`\u001b[200~${piece}\u001b[201~`);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("this looks like a key, so it is not shown"));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("more accounts, your own server"));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("The key that you pasted is not shown."));
    await sleep(900);
    stdin.write("4"); // API key
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/^[ │]*•{3,}▏/mu));
    await sleep(500);
    stdin.write("\r");
    await vi.waitFor(() => expect(loginApiKey).toHaveBeenCalledWith("anthropic", "sk-ant-made-up-FAKEfakeFAKE0000", expect.anything()));
    expect(frames.join("")).not.toMatch(/sk-ant-made|FAKEfake/u);
  });

  it.each([
    ["a message was sent there", { kind: "later", wrote: true }, undefined, "fix it"],
    ["Esc", { kind: "later" }, undefined, undefined],
    ["a no", { kind: "decide", decision: "reduced", remember: true }, "reduced", undefined],
  ] as const)("an answer from the first screen counts before the chat starts, and nobody is asked again: %s", async (_name, choice, saved, message) => {
    const { ws, env } = setup();
    const { controller: base, applied } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const start = vi.fn((next: TuiEventHandlers) => {
      expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).decision).toBe("reduced");
      return base.start(next);
    });
    const { lastFrame } = render(
      <ChatApp controller={{ ...base, submit, start }} initialStatus={STATUS} columns={100} keysWereTaken folderBegun={{ since: Date.now(), keys: NO_KEY_YET, choice }} {...(message === undefined ? {} : { initialSubmits: [{ text: message }] })}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await sleep(300);
    expect(flat(lastFrame())).not.toMatch(/do you trust the folder/i);
    expect(applied).toHaveBeenCalled();
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(saved);
    expect(submit.mock.calls.map(([text]) => text)).toEqual(message === undefined ? [] : [message]);
    if (message !== undefined) expect(flat(lastFrame())).toContain(FOLDER_NOT_SAID);
  });

  it("a message at the question of a start is remembered, one at /trust is not, and /trust reset asks again", async () => {
    const { ws, env } = setup();
    for (const times of [1, 2]) {
      const { controller } = controllerWithTrustSpy();
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100}
          trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      await promptTakesEnter();
      stdin.write("fix it");
      await sleep(100);
      stdin.write("\r");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(FOLDER_NOT_SAID));
      await vi.waitFor(() => expect(readFileSync(leftOpenPath(env), "utf8")).toContain(`"times":${times}`));
      unmount();
    }
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />);
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("the next launch here asks again"));
    expect(readFileSync(leftOpenPath(env), "utf8")).not.toContain("times");
  }, 15_000);

  it("a question that stood on the first screen goes on here: what was marked stays, a no counts at once, and a yes when its words have stood here", async () => {
    for (const [keys, enter, saved] of [[NO_KEY_YET, "1", "trusted"], [{ ...NO_KEY_YET, chosen: 1 }, "", "reduced"]] as const) {
      noAnswerBefore();
      const { ws, env } = setup();
      const { controller } = controllerWithTrustSpy();
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100} keysWereTaken folderBegun={{ since: Date.now() - 1_100, keys }}
          trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      if (saved === "reduced") expect(flat(lastFrame())).toContain("❯ Not now");
      await sleep(200);
      if (saved === "trusted") {
        for (const key of [enter, "\r"]) { stdin.write(key); await sleep(50); }
        expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
        await sleep(700);
        stdin.write(enter);
        await sleep(50);
      }
      stdin.write("\r");
      await vi.waitFor(() => expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(saved));
      unmount();
    }
  });

  it("goes on with what was read of the folder behind the first screen, except where a yes means a larger folder", async () => {
    for (const gitRoot of [undefined, "/"]) {
      const { ws, env } = setup();
      const { controller } = controllerWithTrustSpy();
      const trustCeremony = buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev", ...(gitRoot === undefined ? {} : { gitRoot }) });
      const inventory = { directory: ws, groups: [{ kind: "instructions", label: "instruction files", items: ["READ-BEFORE.md"] }], total: 1 } as const;
      const read = { directory: trustCeremony.directory, brings: { state: "read", inventory, mayMarkYes: true } } as const;
      const { lastFrame, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={100} keysWereTaken folderBegun={{ since: Date.now(), keys: NO_KEY_YET, read }}
          trustCeremony={trustCeremony} workspaceRoot={ws} env={env} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
      await sleep(700);
      expect((lastFrame() ?? "").includes("READ-BEFORE.md")).toBe(gitRoot === undefined);
      unmount();
    }
  });

  it("Backspace at the card edits the kept text the composer gets", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write("fix the testsXY");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› fix the testsXY▍"));
    stdin.write("\x7f");
    await sleep(20);
    stdin.write("\x1b[3~");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("› fix the tests▍"));
    expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS);
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("fix the tests"));
    expect(flat(lastFrame())).not.toContain("testsX");
  });

  it.each(["list the files", "1. fix the login page", "修复这个错误"])("a message typed at the question goes out with its Enter: the chat opens, careful, and nothing is kept: %s", async (message) => {
    const { ws, env } = setup();
    writeFileSync(path.join(env.OMEGA_HOME!, "tui-preferences.json"), "{}"); // the view that everybody has: the rows at the bottom say it
    const { controller: base, applied } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    for (const letter of message) { stdin.write(letter); await sleep(5); }
    for (let twice = 0; twice < 2; twice += 1) { await sleep(120); stdin.write("\r"); }
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await sleep(TRUST_ENTER_HOLD_MS + 300);
    expect(submit.mock.calls.map(([text]) => text)).toEqual([message]);
    expect(messageBoxText(lastFrame() ?? "")).not.toContain(message);
    expect(flat(lastFrame())).not.toContain(FOLDER_NOT_SAID);
    expect(flat(lastFrame())).not.toMatch(/do you trust the folder/i);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  it.each([
    ["Enter", ["\r"], undefined],
    ["1 and Enter", ["1", "\r"], "trusted"],
  ] as const)("what was sent in the first box stands on the question, and only a moved mark gives a yes: %s", async (_name, keys, saved) => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={120} keysWereTaken initialSubmits={[{ text: "fix the login page" }]}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    expect(flat(lastFrame())).toContain("Your message: fix the login page");
    expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS);
    await sleep(1_700);
    for (const key of keys) { stdin.write(key); await sleep(KEY_ALONE_MS + 100); }
    await vi.waitFor(() => expect(submit.mock.calls.map(([text]) => text)).toEqual(["fix the login page"]));
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(saved);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(saved === "trusted");
  }, 15_000);

  it.each(["ok", "yes", "1"])("behind a message from the first box, the end of a second one is no answer either: %s", async (end) => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={120} keysWereTaken initialSubmits={[{ text: "fix the login page" }]}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await sleep(1_700);
    stdin.write("\x1b[200~is this \x1b[201~");
    await sleep(1_000);
    for (const letter of end) { stdin.write(letter); await sleep(60); }
    stdin.write("\r");
    await sleep(1_300);
    stdin.write("\r"); // by somebody who does not want to wait
    await sleep(500);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
    // The first one is with Omega, and this one waits behind it, whole.
    expect(submit.mock.calls.map(([text]) => text)).toEqual(["fix the login page"]);
    expect(flat(lastFrame())).toContain(`You is this ${end} waits`);
    expect(flat(lastFrame())).toContain(`You goes out next is this ${end}`);
  }, 15_000);

  it("a message at /trust goes out and takes no trust away", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "before", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(<ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={120} workspaceRoot={ws} env={env} />);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    for (const letter of "list the files\r") { await sleep(letter === "\r" ? 120 : 5); stdin.write(letter); }
    await vi.waitFor(() => expect(submit.mock.calls.map(([text]) => text)).toEqual(["list the files"]));
    expect(flat(lastFrame())).toContain("Nothing changed: this folder stays trusted.");
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("trusted");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });

  /** Two keys that are meant for the question: down and up again, so "Yes" is marked as before. */
  it("words that were only typed stay in the box behind Esc, and only a later Enter sends them", async () => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write("list the 2 largest files");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await sleep(TRUST_ENTER_HOLD_MS + TRUST_ENTER_REPEAT_MS);
    expect(flat(lastFrame())).toContain("list the 2 largest files");
    expect(submit).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]![0]).toBe("list the 2 largest files");
  });

  it("spaces alone typed at the card are not kept: the composer opens empty", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write(" ");
    await sleep(100);
    expect(flat(lastFrame())).not.toContain(TRUST_ENTER_SENDS);
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("What should we do?"));
  });

  it.each([
    ["typed while the question came up", "list the files"],
    ["pasted", "\x1b[200~list the files\x1b[201~"],
  ])("the Enter behind words that were %s sends them and is no yes, however long after them it comes and however often", async (_how, words) => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write(words);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS));
    await promptTakesEnter();
    await sleep(700);
    for (const later of [0, 150, 350, 1_300]) {
      await sleep(later);
      stdin.write("\r");
    }
    await sleep(500);
    expect(submit.mock.calls.map(([text]) => text)).toEqual(["list the files"]);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
  });

  it("words and their Enter in the first moment of the question go out at once, and are no yes", async () => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit }} initialStatus={STATUS} columns={100} keysWereTaken
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write("list the files\r\r");
    await vi.waitFor(() => expect(submit.mock.calls.map(([text]) => text)).toEqual(["list the files"]));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
  });

  it.each([
    ["doubled", "list the files", 1, 150, 0],
    ["held for two seconds", "list the files", 60, 33, 0],
    ["held while the session start keeps the process busy", "list the files", 2, 33, 1_200],
  ] as const)("an Enter %s sends the words once, and is no yes", async (_name, kept, repeats, gap, busyMs) => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    const submit = vi.fn(base.submit.bind(base));
    const runShell = vi.fn();
    const dispatchSlash = vi.fn(async () => true);
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...base, submit, runShell, dispatchSlash } as ChatTuiController} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    stdin.write(kept);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS));
    await promptTakesEnter();
    stdin.write("\r");
    for (let repeat = 0; repeat < repeats; repeat += 1) {
      await sleep(gap);
      const until = Date.now() + busyMs;
      while (Date.now() < until) { /* nothing reads the terminal meanwhile */ }
      stdin.write(busyMs > 0 ? "\r\r\r" : "\r");
    }
    await vi.waitFor(() => expect(submit.mock.calls.map(([text]) => text)).toEqual([kept]));
    await sleep(300);
    expect([submit, runShell, dispatchSlash].map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0]);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
  }, 20_000);
});

describe("the launch card with text on it: the card and Enter agree", () => {
  const HINT = "Enter chooses · Esc back";
  const open = async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(HINT));
    await promptTakesEnter();
    return { ws, env, screen: () => flat(lastFrame()), stdin };
  };

  it("it says that Enter sends the text, and Enter does", async () => {
    const { ws, env, screen, stdin } = await open();
    stdin.write("run the tests");
    await vi.waitFor(() => expect(screen()).toContain("› run the tests▍"));
    expect(screen()).toContain("Enter sends your message · Esc back");
    expect(screen()).not.toContain(HINT);
    stdin.write("\r");
    await vi.waitFor(() => expect(screen()).toMatch(/You run the tests/u));
    expect(screen()).not.toContain("Do you trust the folder");
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
  });

  it.each(["ok", "1"])("the end of a message that was begun before is no yes: %s", async (end) => {
    const { ws, env, screen, stdin } = await open();
    for (const chunk of ["\x1b[200~", "is this ", "\x1b[201~"]) {
      stdin.write(chunk);
      await sleep(5);
    }
    await vi.waitFor(() => expect(screen()).toContain("› is this ▍"));
    stdin.write(`${end}\r`);
    await vi.waitFor(() => expect(screen()).toMatch(new RegExp(`You is this ${end}`, "u")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBeUndefined();
  });

  it("a tool approval takes the place of a /trust card with text on it: the text goes to the message and the card comes back fresh", async () => {
    const { ws, env } = setup();
    const { controller: base } = controllerWithTrustSpy();
    let handlers: TuiEventHandlers | undefined;
    const resolveApproval = vi.fn(() => Promise.resolve());
    const controller: ChatTuiController = { ...base, start(next) { handlers = next; return base.start(next); }, resolveApproval };
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={120} rows={40} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    stdin.write("t");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS));
    handlers?.onApproval({ id: "ap-1", command: "rm -rf tmp", risk: "high", requestedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("rm -rf tmp"));
    expect(flat(lastFrame())).not.toContain("Do you trust the folder");
    expect(flat(lastFrame())).toContain("❯ t · back in the box after this");
    await sleep(QUESTION_OVER_WINDOW_MS + 200);
    stdin.write("\x1b");
    await vi.waitFor(() => expect(resolveApproval).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    // The words still stand in the message line and Enter sends them, so no answer is marked.
    expect(flat(lastFrame())).toContain(TRUST_ENTER_SENDS);
    expect(flat(lastFrame())).not.toMatch(/❯ (?:Yes|Not now)/u);
    for (const key of ["\u0015", "\x1b[A", "\x1b[B"]) { stdin.write(key); await sleep(100); } // while words stand, every key is for them
    await sleep(KEY_ALONE_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Not trusted from now on. Omega asks before it does more than read, unless you have allowed it. /trust changes it."));
  }, 15_000);
});

describe("ChatApp — TUI-B08 trust card (X15: Esc decides later, /trust, /trust reset)", () => {
  it("Esc decides later: this session runs reduced at once (instructions rebuilt), nothing is saved", async () => {
    const { ws, env } = setup();
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
  });

  // Lead ruling 270: a double Enter after `/trust` never widens a directory that is saved `reduced`.
  it("/trust over a saved no opens on it: a double Enter keeps it", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "old-esc", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false); // the double Enter did not widen
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", posture: "reduced" });
    expect(applied).toHaveBeenCalledTimes(1);
    expect(new Set(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision))).toEqual(new Set(["reduced"]));
  });

  it("/trust over a saved no: ↑ then Enter trusts from now on; asked again it says so and opens on Yes, and ↓ then Enter takes it back", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "old-esc", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    for (const [now, opens, arrow, shows, says, saved] of [
      ["Now: no. Omega asks before it does more than read, unless you have allowed it.", "❯ Not now, allow nothing more", "\x1b[A", "❯ Yes", "Trusted from now on. /trust takes it back.", "trusted"],
      ["Now: yes.", "❯ Yes", "\x1b[B", "❯ Not now, allow nothing more", "Not trusted from now on. Omega asks before it does more than read, unless you have allowed it. /trust changes it.", "reduced"],
    ] as const) {
      await submitLine(stdin, lastFrame, "/trust");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
      expect(flat(lastFrame())).toContain(now);
      expect(flat(lastFrame())).toContain(opens);
      await promptTakesEnter();
      stdin.write(arrow);
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(shows));
      await sleep(50); // the Enter comes after the frame that shows the choice
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(says));
      expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe(saved);
      expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(saved === "trusted");
    }
    expect(applied).toHaveBeenCalledTimes(2);
  });

  it("Space keeps an answer behind /trust for this chat only: the card says so, and what the next start uses stands in the note", async () => {
    for (const saved of ["reduced", "trusted"] as const) {
      const { ws, env } = setup();
      recordDirectoryTrustDecision({ workspaceRoot: ws, decision: saved, sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
      const { controller } = controllerWithTrustSpy();
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={controller} initialStatus={STATUS} columns={80} workspaceRoot={ws} env={env} />
      );
      await submitLine(stdin, lastFrame, "/trust");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
      expect(flat(lastFrame())).not.toContain("counts for this chat only");
      await promptTakesEnter();
      stdin.write(" ");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("This answer counts for this chat only."));
      expect(flat(lastFrame())).toContain("Choose with Up or Down, then Enter.");
      stdin.write(saved === "trusted" ? "\x1b[A" : "\x1b[B");
      await sleep(50); // the Enter comes after the frame that shows it
      stdin.write("\r");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(`${saved === "trusted" ? "Trusted" : "Not trusted"}, here and in the next chats. /trust changes it.`));
      expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual([saved]); // nothing new saved
      unmount();
    }
  });

  it("says behind a no that the person's own level stays, saved and for this chat only", async () => {
    for (const isKept of [true, false]) {
      const { ws, env } = setup();
      recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
      const { controller } = controllerWithTrustSpy();
      const { lastFrame, stdin, unmount } = render(
        <ChatApp controller={{ ...controller, permissionMode: () => "full-access" }} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
      );
      await submitLine(stdin, lastFrame, "/trust");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
      await promptTakesEnter();
      if (!isKept) stdin.write(" ");
      await sleep(KEY_ALONE_MS + 50);
      stdin.write("2");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Not now, allow nothing more"));
      await promptTakesEnter();
      stdin.write("\r");
      const begins = isKept ? "Not trusted from now on." : "Not trusted in this chat,";
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(begins));
      expect(flat(lastFrame())).toContain("The level is your own and stays: Omega rarely asks. /mode changes it.");
      unmount();
    }
  });

  it("/trust in the home folder: no key makes a yes last", async () => {
    const { ws, env } = setup();
    env.HOME = ws;
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    stdin.write(" ");
    await sleep(KEY_ALONE_MS + 50);
    expect(flat(lastFrame())).toContain("Your home folder is more than one project, so this counts for this chat only.");
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Trusted for this chat only. The next chat here does not trust it."));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
    expect(loadDirectoryTrustLog(env).entries).toEqual([]);
  });

  it.each([
    ["Not now ends it", "\x1b[B", "❯ Not now, allow nothing more", "Not trusted from now on. Omega asks before it does more than read, unless you have allowed it. /trust changes it.", ["trusted", "reduced"]],
    ["Yes leaves it as it is", "", "❯ Yes", "Trusted, here and in the next chats. /trust changes it.", ["trusted"]],
  ] as const)("/trust names a yes for the home folder that was saved for good: %s", async (_what, arrow, shows, says, log) => {
    const { ws, env } = setup();
    env.HOME = ws;
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "older", env });
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
    for (let time = 1; time <= (arrow === "" ? 2 : 1); time += 1) {
      await submitLine(stdin, lastFrame, "/trust");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain('You have trusted your home folder for good. "Not now" takes that back.'));
      expect(flat(lastFrame())).not.toMatch(/for this chat only|Now: yes/u);
      await promptTakesEnter();
      if (arrow !== "") stdin.write(arrow);
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(shows));
      await sleep(50); // the Enter comes after the frame that shows the choice
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
      await vi.waitFor(() => expect(flat(lastFrame())).toContain(says));
    }
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(log);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(arrow === "");
    if (arrow === "") return;
    // The no is saved. A yes for this chat is still there.
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Now: no. Omega asks before it does more than read, unless you have allowed it."));
    expect(flat(lastFrame())).toContain("so this counts for this chat only.");
    await promptTakesEnter();
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Trusted for this chat only."));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(log);
  });

  it("/trust then Esc changes nothing and says what stays", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Nothing changed: this folder is still not trusted."));
    expect(applied).not.toHaveBeenCalled();
  });

  it("/trust reset forgets a saved `trusted` (the next launch asks) and keeps this session's posture", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Forgot the saved trust decision for this directory (it was trusted). This session stays trusted; the next launch here asks again."));
    expect(existsSync(directoryTrustStorePath(env))).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "trusted", inHand: true });
  });

  // Lead ruling 307 (H3) — at 6fc53b944e this reset forgot the saved `reduced`: every other session in the directory,
  // and every line-mode launch, then read it undecided and got saved approvals and AGENTS.md back without a choice.
  it("/trust reset over a saved `reduced` keeps it and says why; asked again, /trust opens on 'Not now' and a double Enter keeps it", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "reduced", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(`Not changed: ${FORGET_REDUCED_REFUSAL}.`));
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written: other sessions still read `reduced`
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env }).inHand).toBeUndefined(); // nothing held either
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
  });

  it("the question at the start marks Yes once the folder is read, and it brings nothing but files to read", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
  });

  it("marks Yes at the second start too, when the folder holds only what Omega wrote there at the first", async () => {
    const { ws, env } = setup();
    persistOnboardingDismissal({ workspaceRoot: ws });
    persistOnboardingProviderChoice({ workspaceRoot: ws, backend: "anthropic", model: "some-model" });
    const { controller } = controllerWithTrustSpy();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    expect(flat(lastFrame())).not.toMatch(/chat\.config\.json|completedAt|It has more/u);
  });

  it("/trust with any other argument answers with its usage line", async () => {
    const { ws, env } = setup();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env} />
    );
    await submitLine(stdin, lastFrame, "/trust --json");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("/trust opens the directory trust card · /trust reset forgets a saved trust (the next launch asks again)"));
    expect(flat(lastFrame())).not.toMatch(/do you trust the folder/i);
  });
});

// Lead ruling 270 — a log that fails verification runs every directory reduced until the operator decides, and the launch card asks again.
// There it opens on "Not now": one reflexive Enter widens nothing.
describe("ChatApp — the launch card over a trust log that fails verification", () => {
  it("opens on 'Not now', says that the answer is not kept, and one Enter writes nothing", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { controller, applied } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false); // one Enter did not widen
    expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced"));
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
    expect(applied).toHaveBeenCalledTimes(1);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", posture: "reduced" });
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written
  });

  it("↑ then Enter trusts it (control: the arrows move the mark)", async () => {
    const { ws, env } = brokenLog();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });

  it("keeping it stays a choice of its own: Space (armed) + Enter saves `reduced` with a receipt and moves the bad log aside", async () => {
    const { ws, env } = brokenLog();
    const { controller } = controllerWithTrustSpy();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100}
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })} workspaceRoot={ws} env={env} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write(" ");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("This answer is kept for the next time."));
    stdin.write("\x1b[B");
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(/Not trusted from now on/));
    expect(flat(lastFrame())).toContain("list of your answers had been damaged or changed by something else, so it was moved aside to");
    expect(resolveDirectoryTrust({ workspaceRoot: ws, env })).toMatchObject({ decision: "reduced", chainOk: true });
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["reduced"]);
  });
});

// Lead ruling 307 (1) — the `/trust` card opens on "Not now" whenever one Enter on "Yes" would widen the session:
// a saved `reduced`, a log that fails verification, or this session's decision `reduced`. At 6fc53b944e each case
// below opened on "trust this directory", and the double Enter after `/trust` trusted the session.
describe("ChatApp — /trust over a session that runs reduced opens on 'Not now'", () => {
  function launch(ws: string, env: NodeJS.ProcessEnv, withCard: boolean) {
    const { controller } = controllerWithTrustSpy();
    return render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} workspaceRoot={ws} env={env}
        {...(withCard ? { trustCeremony: buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" }) } : {})} />
    );
  }

  it("after 'decide later' (Esc at launch): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no, for this chat only. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
  });

  it("over a broken log, after Enter on the launch card (V4): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before); // nothing written
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no, for this chat only. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
    expect(loadDirectoryTrustLog(env)).toMatchObject({ chainOk: true }); // the answer behind /trust begins a new log
    expect(savedDirectoryTrustDecision({ workspaceRoot: ws, env })).toBe("reduced");
  });

  it("after a session-only 'Not now' on the undecided launch card: a double Enter after /trust keeps it reduced", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write(" "); // an answer at the start is kept
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("This answer counts for this chat only."));
    await sleep(50);
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Not now, allow nothing more"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced")));
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no, for this chat only. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
  });

  it("saved `trusted` with a session-only 'Not now' over it: a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { lastFrame, stdin } = launch(ws, env, false);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    expect(flat(lastFrame())).toContain("❯ Yes"); // saved trusted, session trusted
    await promptTakesEnter();
    stdin.write(" ");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("This answer counts for this chat only."));
    await sleep(50);
    stdin.write("\x1b[B");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Not now, allow nothing more"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("reduced", "trusted")));
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    await doubleEnterOnTrustCard(stdin, lastFrame, "Now: no, for this chat only. Omega asks before it does more than read, unless you have allowed it.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(loadDirectoryTrustLog(env).entries.map((entry) => entry.decision)).toEqual(["trusted", "reduced"]);
  });

  it("over a broken log with nothing held (no launch card answered): a double Enter after /trust keeps this session reduced", async () => {
    const { ws, env } = brokenLog();
    const { lastFrame, stdin } = launch(ws, env, false);
    await doubleEnterOnTrustCard(stdin, lastFrame, "Omega cannot read its earlier answers, so it trusts no folder.");
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(false);
    expect(flat(lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
  });

  // H4 — at 6fc53b944e the refusal said every directory runs reduced while this session ran trusted; at 9eea5e7554 it
  // said every other session runs reduced, which another session that answered its own card over the log does not.
  it("over a broken log, /trust reset names this session's own choice when it holds one", async () => {
    const { ws, env } = brokenLog();
    const before = readFileSync(directoryTrustStorePath(env), "utf8");
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b[A"); // ↑ to "Yes"
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(directoryTrustSessionNote("trusted")));
    await submitLine(stdin, lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(
      "Not changed: the trust log failed verification, so nothing saved can be forgotten; this session stays trusted (this session only), and every session without a choice of its own runs reduced, in every directory; save a choice on /trust to start a new log."
    ));
    expect(flat(lastFrame())).not.toContain("so every directory already runs reduced");
    expect(readFileSync(directoryTrustStorePath(env), "utf8")).toBe(before);
  });

  it("/trust with a saved yes opens on it: a double Enter keeps it trusted (control)", async () => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env, now: () => new Date("2026-10-23T10:00:00.000Z") });
    const { lastFrame, stdin } = launch(ws, env, false);
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    expect(flat(lastFrame())).toContain("❯ Yes");
    await promptTakesEnter();
    stdin.write("\r");
    await sleep(5);
    stdin.write("\r");
    await answeredWithLine(lastFrame);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });

  it("after 'decide later', ↑ then Enter on the /trust card trusts it (control: the arrows move the mark)", async () => {
    const { ws, env } = setup();
    const { lastFrame, stdin } = launch(ws, env, true);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await promptTakesEnter();
    stdin.write("\x1b");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(DIRECTORY_TRUST_LATER_NOTE));
    await submitLine(stdin, lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Do you trust the folder"));
    await promptTakesEnter();
    stdin.write("\x1b[A");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("❯ Yes"));
    await sleep(50); // the Enter comes after the frame that shows the choice
    stdin.write("\r");
    await answeredWithLine(lastFrame);
    expect(directoryTrustAllowsRelaxations({ workspaceRoot: ws, env })).toBe(true);
  });
});

describe("ChatApp — a models.json provider that waits for an answer", () => {
  const TEAM = { baseUrl: "https://llm.example.com/v1", auth: { env: "TEAM_LLM_KEY" }, defaultModel: "t1" };
  /** A folder trusted before its models.json was confirmed: the usual state after an update. */
  const open = (options: { readonly failed?: boolean; readonly baseUrl?: string; readonly columns?: number } = {}) => {
    const { ws, env } = setup();
    recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "s", env });
    mkdirSync(path.join(ws, ".omega"), { recursive: true });
    writeFileSync(path.join(ws, ".omega", "models.json"), JSON.stringify({ providers: { team: { ...TEAM, baseUrl: options.baseUrl ?? TEAM.baseUrl } } }));
    setModelRegistryProjectRoot(ws);
    let failed = options.failed === true;
    const retryStart = vi.fn(async () => {
      failed = unconfirmedProjectProviders(ws, env).length > 0;
      return failed ? { ok: false, reason: "provider team is not in use" } : { ok: true };
    });
    const switchModel = vi.fn(async (vendor: string) => ({ ok: true as const, vendor, model: "t1" }));
    const mock = createMockTuiController({ schedule: () => {} });
    const controller = {
      ...mock,
      start: async (handlers: Parameters<ChatTuiController["start"]>[0]) => {
        await mock.start(handlers);
        handlers.onModelOptions([
          { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
          { vendor: "team", label: "team", defaultModel: "t1", configured: false, via: "none", waiting: true },
        ]);
      },
      applyDirectoryTrust: vi.fn(() => []),
      hasStartupFailure: () => failed,
      retryStart,
      switchModel,
      refreshModelOptions: () => {},
    } as unknown as ChatTuiController;
    return { ws, env, retryStart, switchModel, ...render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={options.columns ?? 120} rows={60} workspaceRoot={ws} env={env} />
    ) };
  };
  afterEach(() => setModelRegistryProjectRoot(undefined));
  const answer = async (ui: ReturnType<typeof open>, kept = true): Promise<void> => {
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> "), { timeout: 4_000 });
    await promptTakesEnter();
    if (!kept) {
      ui.stdin.write(" ");
      await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("This answer counts for this chat only."));
      ui.stdin.write("\x1b[A");
    }
    await sleep(50); // the Enter comes after the frame that shows the choice
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
  };

  it("an answer for this chat only starts a chat whose start was refused, and says what is asked again", async () => {
    const ui = open({ failed: true });
    await answer(ui, false);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started — ready for prompts."));
    expect(ui.retryStart).toHaveBeenCalledTimes(1);
    expect(flat(ui.lastFrame())).toContain("It also needs your answer about team again: answer once more in /trust to keep it.");
  });

  it("the ordinary answer starts it too, and does not promise another question", async () => {
    const ui = open({ failed: true });
    await answer(ui);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started — ready for prompts."));
    expect(flat(ui.lastFrame())).not.toContain("needs your answer about team again");
  });

  it("starts it too when the card had no room to show the provider and it was confirmed in another terminal", async () => {
    const ui = open({ failed: true, columns: 44 });
    confirmProjectProviders({ workspaceRoot: ui.ws, entries: projectProviderEntries(ui.ws, ui.env), save: true, env: ui.env });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    expect(flat(ui.lastFrame())).not.toContain("TEAM_LLM_KEY");
    await promptTakesEnter();
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("session started"));
  });

  it("a yes that did not cover it says so, and that the chat has not started", async () => {
    const ui = open({ failed: true, columns: 44 });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("models and providers"), { timeout: 4_000 });
    await promptTakesEnter();
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("still not started: provider team is not in use"));
    expect(flat(ui.lastFrame())).toContain("Not in use from this folder's .omega/models.json: team");
    expect(flat(ui.lastFrame())).toContain("omega permissions trust-directory trusted");
  });

  it("a no does not start the chat again", async () => {
    const ui = open({ failed: true });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> "), { timeout: 4_000 });
    await promptTakesEnter();
    ui.stdin.write("\u001b[B");
    await promptTakesEnter();
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(ui.lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await sleep(100);
    expect(flat(ui.lastFrame())).not.toMatch(/Trusted (?:from now on|for this chat)/u);
    expect(ui.retryStart).not.toHaveBeenCalled();
    expect(unconfirmedProjectProviders(ui.ws, ui.env)).toHaveLength(1);
  });

  it("a switch refused because the provider is not in use ends with the step, not with a retry", async () => {
    const ui = open();
    ui.switchModel.mockResolvedValue({ ok: false, reason: "provider openai is not in use: confirm with /trust" } as never);
    await submitLine(ui.stdin, ui.lastFrame, "/model openai");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider openai is not in use: confirm with /trust."));
    expect(flat(ui.lastFrame())).not.toContain("then retry");
  });

  it("does not restart a chat that is running (control)", async () => {
    const ui = open();
    await answer(ui);
    await answeredWithLine(ui.lastFrame);
    expect(ui.retryStart).not.toHaveBeenCalled();
  });

  it.each(["/model team", "/model team t1", "/model team/t1", "/model team:t1"])("%s says it waits and what to do, and switches after the yes", async (typed) => {
    const ui = open();
    await submitLine(ui.stdin, ui.lastFrame, typed);
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team is not in use:"));
    expect(flat(ui.lastFrame())).toContain("confirm with /trust");
    expect(flat(ui.lastFrame())).not.toContain("isn't a known model");
    expect(ui.switchModel).not.toHaveBeenCalled();
    await answer(ui);
    await submitLine(ui.stdin, ui.lastFrame, typed);
    await vi.waitFor(() => expect(ui.switchModel).toHaveBeenCalled());
    expect(ui.switchModel.mock.calls[0]![0]).toBe("team");
  });

  it("the picker lists it as waiting, and picking it says what to do", async () => {
    const ui = open();
    await submitLine(ui.stdin, ui.lastFrame, "/model");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toMatch(/team +waiting for your answer: \/trust/u));
    await sleep(50);
    ui.stdin.write("team");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("Search: team"));
    ui.stdin.write("\r");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team is not in use:"));
    expect(ui.switchModel).not.toHaveBeenCalled();
  });

  it("the card shows the address requests go to", async () => {
    const ui = open({ baseUrl: "https://\u0430pi.example.net/v1" });
    await submitLine(ui.stdin, ui.lastFrame, "/trust");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("provider team -> https://xn--pi-6kc.example.net/v1 (sends $TEAM_LLM_KEY)"), { timeout: 4_000 });
  });

  it("/trust reset forgets the answer about it too", async () => {
    const ui = open();
    await answer(ui);
    expect(unconfirmedProjectProviders(ui.ws, ui.env)).toEqual([]);
    await submitLine(ui.stdin, ui.lastFrame, "/trust reset");
    await vi.waitFor(() => expect(flat(ui.lastFrame())).toContain("Your answers about its .omega/models.json providers were forgotten (team). A chat that is using one goes on using it until you close it or switch models."));
    expect(unconfirmedProjectProviders(ui.ws, ui.env).map((entry) => entry.id)).toEqual(["team"]);
  });
});
