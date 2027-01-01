import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildTrustCeremony } from "../directory-trust.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  createGitTestWorkspace,
  createPressureController,
  lastUserText,
  registerSettleCleanup,
  runSettleCleanups,
} from "./settle-fixture.test-helper.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { TRUST_ENTER_HOLD_MS, TRUST_ENTER_REPEAT_MS } from "./trust-enter-hold.js";
import type { TuiStatus } from "./types.js";

// The launch menu looks for sign-ins of other command-line tools; the machine running the test must not add its own.
vi.mock("../reusable-login.js", async (original) => ({
  ...(await original<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
}));

const { render, cleanup } = createTrackedInkRenderer();
afterEach(async () => {
  cleanup();
  setManagedSettingsSystemPathForTests(undefined);
  await runSettleCleanups();
});

const STATUS: TuiStatus = {
  model: "fixture",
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
const ENTER = "\r";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const REPEAT_MS = 33;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** The launch card, with `waiting` sent before the session is ready. */
async function openCard(waiting: readonly string[]) {
  const workspaceRoot = await createGitTestWorkspace("omega-trust-held-");
  await writeFile(path.join(workspaceRoot, "AGENTS.md"), "Answer briefly.\n");
  const { controller, provider } = await createPressureController({
    autoFold: false,
    workspaceRoot,
  });
  const managed = path.join(process.env.OMEGA_HOME!, "managed.json");
  await writeFile(managed, JSON.stringify({ modes: { allowedModes: ["default", "plan"] } }));
  setManagedSettingsSystemPathForTests(managed);
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={120}
      rows={50}
      trustCeremony={buildTrustCeremony({ workspaceRoot, homeDir: "/home/dev" })}
      workspaceRoot={workspaceRoot}
      env={{ OMEGA_HOME: process.env.OMEGA_HOME } as NodeJS.ProcessEnv}
      initialSubmits={waiting.map((text) => ({ text }))}
    />,
  );
  const screen = (): string => (lastFrame() ?? "").replace(/[│╭╮╰╯─]/gu, " ").replace(/\s+/gu, " ");
  await vi.waitFor(() => expect(screen()).toMatch(/do you trust the folder/i));
  let holding: ReturnType<typeof setInterval> | undefined;
  const release = (): void => clearInterval(holding);
  registerSettleCleanup(async () => release());
  return {
    screen,
    press: (key: string): void => stdin.write(key),
    /** Choose the answer at the card, and keep Enter down. */
    async answerHoldingEnter(answer: "trust" | "no"): Promise<void> {
      await promptTakesEnter();
      if (answer === "no") {
        stdin.write(DOWN);
        await sleep(50);
      } else {
        // A key for the question, so that the Enter behind it is one too and does not send what waits.
        for (const key of [DOWN, UP]) {
          stdin.write(key);
          await sleep(50);
        }
      }
      stdin.write(ENTER);
      holding = setInterval(() => stdin.write(ENTER), REPEAT_MS);
    },
    release,
    sent: (): string[] => provider.requests.map(lastUserText),
  };
}

const settled = (): Promise<void> => sleep(TRUST_ENTER_HOLD_MS + TRUST_ENTER_REPEAT_MS + 300);

/** In the message box, below the name; the card names the same words as "Your message". */
const inTheBox = (words: string): RegExp => new RegExp(`You (?:│ )?${words.replace(/[/.?]/gu, "\\$&")}`, "u");

describe("Enter held on the trust card while waiting messages come back to the composer", () => {
  it.each([
    { refused: "/mode full-access", answer: "trust" },
    { refused: "/mode full-access", answer: "no" },
    { refused: "/add-dir --write /", answer: "no" },
  ] as const)(
    "sends nothing until it is pressed again: $refused refused, answer $answer",
    async ({ refused, answer }) => {
      const app = await openCard([refused, "first question", "second question"]);
      await app.answerHoldingEnter(answer);
      const box = inTheBox("first question second question");
      await vi.waitFor(() => expect(app.screen()).toMatch(box), { timeout: 30_000 });
      await settled();
      expect(app.sent()).toEqual([]);
      expect(app.screen()).toMatch(box);

      app.release();
      await settled();
      expect(app.sent()).toEqual([]);
      app.press(ENTER);
      await vi.waitFor(() => expect(app.sent()).toHaveLength(1), { timeout: 20_000 });
      expect(app.sent()[0]).toContain("first question\nsecond question");
    },
    90_000,
  );

  it.each([
    { waiting: ["first question", "/stop"], box: ["first question"] },
    { waiting: ["/fixx the login bug"], box: ["/fixx the login bug"] },
    {
      waiting: ["/fixx the login bug", "/mode full-access", "first question"],
      box: ["first question", "/fixx the login bug"],
    },
  ])(
    "sends nothing of $box when $waiting wait",
    async ({ waiting, box }) => {
      const app = await openCard(waiting);
      await app.answerHoldingEnter("trust");
      const shown = inTheBox(box.join(" "));
      await vi.waitFor(() => expect(app.screen()).toMatch(shown), { timeout: 30_000 });
      await settled();
      expect(app.sent()).toEqual([]);
      expect(app.screen()).toMatch(shown);
    },
    90_000,
  );

  it("ends when the person edits the text that came back", async () => {
    const app = await openCard(["/mode full-access", "first question"]);
    await app.answerHoldingEnter("trust");
    // Its row stands there before that too, while it waits for the session.
    await vi.waitFor(() => expect(app.screen()).toMatch(/You first question back in the box/u), {
      timeout: 30_000,
    });
    app.release();
    app.press("!");
    await vi.waitFor(() => expect(app.screen()).toMatch(/first question ?!/u));
    app.press(ENTER);
    await vi.waitFor(() => expect(app.sent()).toHaveLength(1), { timeout: 20_000 });
    expect(app.sent()[0]).toContain("!");
  }, 90_000);
});
