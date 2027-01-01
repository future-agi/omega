/** The cost limit in the list that Down opens: one line, and Enter on it asks for another limit. Leaving it changes nothing. */
import { Box } from "ink";
import { cleanup, render } from "ink-testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { moneyLine, moneyQuestion, type VoiceUnderLimit } from "../limit-question.js";
import { ChatApp } from "./App.js";
import { QUESTION_NEW_MS } from "./consent-gesture.js";
import { createMockTuiController } from "./mock-controller.js";
import { noAnswerBefore } from "./prompt-ready.test-helper.js";
import type { ChatTuiController, TuiStatus } from "./types.js";
import { TYPING_PAUSE_MS } from "./typing-pause.js";

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => [],
  detectReusableLoginEntries: () => [],
}));

beforeEach(() => noAnswerBefore());
afterEach(cleanup);

const DOWN = "\u001b[B";
const UP = "\u001b[A";
const ENTER = "\r";
const ESC = "\u001b";
const NOW = { limitUsd: 5, spentUsd: 3.1, higherUsd: 10 };
const STATUS: TuiStatus = {
  model: "gpt-4.1",
  workspacePath: "/work/shop",
  branch: "main",
  mode: "default",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 3.1,
  costPriced: true,
  contextUsed: 76_000,
  contextMax: 200_000,
  contextSegments: {
    system: 9_000,
    pins: 0,
    history: 49_000,
    toolSchemas: 18_000,
    estimated: false,
  },
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

async function open(voice?: VoiceUnderLimit, limited = true) {
  const raiseLimit = vi.fn();
  const speakUncounted = vi.fn();
  const dismissAccessQuestion = vi.fn();
  const submit = vi.fn();
  const controller: ChatTuiController = {
    ...createMockTuiController({ schedule: () => {} }),
    start: (handlers) => handlers.onStatus({ statusLabel: "ready", busy: false }),
    submit,
    raiseLimit,
    speakUncounted,
    dismissAccessQuestion,
    money: () =>
      limited
        ? {
            line: moneyLine(NOW, voice),
            question: { ...moneyQuestion(NOW, voice), vendor: "", waits: 0, opened: true },
          }
        : undefined,
  };
  const view = render(
    <Box width={100}>
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} rows={40} env={{}} />
    </Box>,
  );
  const screen = (): string =>
    // eslint-disable-next-line no-control-regex
    (view.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/gu, "");
  const press = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      view.stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  /** Down until the line about the money is marked: it stands last, however many others the list has. */
  const toTheMoney = async (...then: string[]): Promise<void> => {
    for (let n = 0; n < 20 && !screen().includes("❯ Money:"); n += 1) await press(DOWN);
    await press(...then);
  };
  /** A question takes no answer in its first moment. */
  const seen = () =>
    new Promise((resolve) => setTimeout(resolve, QUESTION_NEW_MS + TYPING_PAUSE_MS + 50));
  await vi.waitFor(() => expect(screen()).toContain("62% left"));
  await press(DOWN);
  await vi.waitFor(() => expect(screen()).toContain("All steps of this chat"));
  return {
    screen,
    press,
    toTheMoney,
    seen,
    raiseLimit,
    speakUncounted,
    dismissAccessQuestion,
    submit,
  };
}

describe("the money under Down", () => {
  it("has one line, and Enter on it asks; leaving it changes nothing", async () => {
    const { screen, press, toTheMoney, seen, ...calls } = await open();
    expect(screen()).toContain("Money: $3.10 of $5.00");
    await toTheMoney(ENTER);
    await vi.waitFor(() =>
      expect(screen()).toContain("This chat may cost up to $5.00. $3.10 is used."),
    );
    expect(screen()).toMatch(/❯ Leave it/u);
    await seen();
    await press(ESC);
    // One step back, on the line that opened it.
    await vi.waitFor(() => expect(screen()).toContain("❯ Money: $3.10 of $5.00"));
    expect(screen()).not.toContain("This chat may cost");
    for (const call of Object.values(calls)) expect(call).not.toHaveBeenCalled();
  }, 30_000);

  it("raises the limit, also to another amount, and sends nothing", async () => {
    const { screen, press, toTheMoney, seen, raiseLimit, submit } = await open();
    await toTheMoney(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("Set another limit"));
    await seen();
    await press(UP, ENTER);
    await vi.waitFor(() => expect(screen()).toContain("How much may this chat cost?"));
    expect(raiseLimit).not.toHaveBeenCalled();
    await seen();
    await press(UP, UP, UP, ENTER);
    await vi.waitFor(() => expect(raiseLimit).toHaveBeenCalledExactlyOnceWith(20));
    await vi.waitFor(() => expect(screen()).not.toContain("How much may this chat cost?"));
    expect(submit).not.toHaveBeenCalled();
  }, 30_000);

  it("offers the voice only there, never as the marked line, and says that it is not counted", async () => {
    const { screen, press, toTheMoney, seen, speakUncounted, raiseLimit } = await open({
      silent: true,
      uncounted: false,
    });
    expect(screen()).toMatch(/Money: \$3\.10 of \$5\.00 *\n/u);
    await toTheMoney(ENTER);
    await vi.waitFor(() => expect(screen()).toContain("Read replies aloud. The voice costs extra"));
    expect(screen()).toMatch(/❯ Leave it/u);
    await seen();
    await press(UP, ENTER);
    await vi.waitFor(() => expect(speakUncounted).toHaveBeenCalledOnce());
    expect(raiseLimit).not.toHaveBeenCalled();
    cleanup();
    const speaks = await open({ silent: false, uncounted: true });
    expect(speaks.screen()).toContain("Money: $3.10 of $5.00, voice not counted");
  }, 30_000);

  it("has no such line in a chat without a limit", async () => {
    const { screen } = await open(undefined, false);
    expect(screen()).not.toContain("Money");
  }, 30_000);
});
