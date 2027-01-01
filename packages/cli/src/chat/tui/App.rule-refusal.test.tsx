import { afterEach, expect, it, vi } from "vitest";
import { useOwnOmegaHome } from "../own-omega-home.test-helper.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { ChatTuiController, TuiStatus } from "./types.js";

useOwnOmegaHome();

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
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
const REFUSAL =
  "Blocked by managed settings: the model in use. Nothing was sent. Choose another one.";
const settle = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 30));

/** An Enter right behind the return of a message sends nothing yet: so long until the next one counts. */
const backForAWhile = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1_300));

/** A chat whose model the rules refuse while `state.refusal` is set. Each command calls `state.onCommand`. */
function chat() {
  const state = { refusal: REFUSAL as string | undefined, onCommand: (): void => {} };
  const sent: string[] = [];
  const commands: string[] = [];
  const controller: ChatTuiController = Object.assign(
    Object.create(createMockTuiController({ schedule: (run) => run() })) as ChatTuiController,
    {
      modelRuleRefusal: () => state.refusal,
      submit: (text: string) => void sent.push(text),
      dispatchSlash: (text: string) => {
        commands.push(text);
        state.onCommand();
      },
      switchModel: async (vendor: string, model = "") => {
        commands.push(`switch to ${vendor} ${model}`);
        state.onCommand();
        return { ok: true, vendor, model, providerId: model, liveRebound: true };
      },
    },
  );
  const view = render(
    <ChatApp controller={controller} initialStatus={STATUS} columns={120} rows={40} />,
  );
  const frame = (): string => view.lastFrame() ?? "";
  const shows = (text: string) => vi.waitFor(() => expect(frame()).toContain(text));
  const enter = async (): Promise<void> => {
    await settle();
    view.stdin.write("\r");
    await settle();
  };
  const type = async (text: string): Promise<void> => {
    view.stdin.write(text);
    await shows(text);
  };
  const key = (text: string): void => {
    view.stdin.write(text);
  };
  return { state, sent, commands, frame, shows, enter, type, key };
}

it("keeps a message in the box while the rules do not allow the model, and sends it once they do", async () => {
  const { state, sent, commands, frame, shows, enter, type } = chat();
  await shows("Ask anything");
  await type("fix the parser");
  await enter();
  await vi.waitFor(() => expect(frame()).toContain("Nothing was sent."));
  expect(sent).toEqual([]);
  expect(frame().split("fix the parser")).toHaveLength(2); // in the box, and not as a message of the chat
  state.refusal = undefined;
  await backForAWhile();
  await enter();
  await vi.waitFor(() => expect(sent).toEqual(["fix the parser"]));
  state.refusal = REFUSAL;
  await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
  await type("/status"); // a command that asks no model still runs
  await enter();
  await vi.waitFor(() => expect(commands.join()).toContain("/status"));
});

it("a command typed in its place chooses another model, and the message comes back", async () => {
  const { state, sent, commands, frame, shows, enter, type } = chat();
  state.onCommand = () => {
    state.refusal = undefined;
  };
  await shows("Ask anything");
  await type("please fix the parser");
  await enter();
  await shows("not sent: this model is not permitted");
  expect(frame()).not.toContain("a key is in this message");
  await type("/model anthropic claude-opus-4-8");
  expect(frame()).not.toContain("please fix the parser");
  await enter();
  await vi.waitFor(() => expect(commands).toEqual(["switch to anthropic claude-opus-4-8"]));
  await shows("please fix the parser");
  expect(sent).toEqual([]);
  await enter();
  await vi.waitFor(() => expect(sent).toEqual(["please fix the parser"]));
});

it("while the model stays refused the box is free for a command, and a second message joins the first", async () => {
  const { state, sent, commands, frame, shows, enter, type, key } = chat();
  await shows("Ask anything");
  await type("first words");
  await enter();
  await shows("not sent:");
  await type("/");
  await vi.waitFor(() => expect(frame()).not.toContain("first words"));
  key("\u007f"); // deleted again: the message is what the person wants to see
  await shows("first words");
  await type("/status");
  await enter();
  await vi.waitFor(() => expect(commands).toEqual(["/status"]));
  await settle();
  expect(frame()).not.toContain("first words");
  await type("second words");
  await enter();
  await shows("first words");
  expect(frame()).toContain("second words");
  state.refusal = undefined;
  await backForAWhile();
  await enter();
  await vi.waitFor(() => expect(sent).toEqual(["first words\nsecond words"]));
});

const LINES = Array.from({ length: 12 }, (_, at) => `line ${at + 1} of the paste`).join("\n");
it.each([
  ["a typed message", "two words", "two words", "two words"],
  ["a paste", `\u001b[200~${LINES}\u001b[201~`, "pasted lines", LINES],
])(
  "%s stays in the box however often Enter is pressed, and goes out whole once it may",
  async (_what, input, shown, whole) => {
    const { state, sent, frame, shows, enter, key } = chat();
    await shows("Ask anything");
    key(input);
    await shows(shown);
    for (let press = 1; press <= 4; press += 1) {
      await enter();
      expect(frame(), `after ${press} times Enter`).toContain(shown);
      expect(frame(), `after ${press} times Enter`).toMatch(/not sent:|came back just now/u);
    }
    key("\r"); // faster than the screen is drawn
    key("\r");
    await settle();
    key("and more");
    await shows("and more");
    expect(frame()).not.toContain(shown); // typing takes its place, as the row below the box says
    await enter();
    await shows("not sent:");
    expect(frame()).toContain(shown); // and now both are there
    expect(sent).toEqual([]);
    state.refusal = undefined;
    await backForAWhile();
    await enter();
    await vi.waitFor(() => expect(sent).toEqual([`${whole}\nand more`]));
    expect(frame()).not.toContain("not sent:");
  },
);
