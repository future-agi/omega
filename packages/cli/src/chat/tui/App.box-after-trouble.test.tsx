/** After a trouble the message box holds what Enter sends, in the whole chat (map trouble). */
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessChoice } from "../ended-access.js";
import { ChatApp } from "./App.js";
import { messageBoxText } from "./message-box.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiAccessQuestion, TuiEventHandlers, TuiStatus } from "./types.js";

const DOWN = "\u001b[B";
const ESC = "\u001b";
const MESSAGE = "why is the cart slow?";
/** The Enter that is still held from before does not count for so long, and a list takes keys a moment after it is drawn. */
const counts = () => new Promise((resolve) => setTimeout(resolve, 1_300));
const STATUS: TuiStatus = {
  model: "sim-model",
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
const OTHER: AccessChoice = {
  kind: "go-on",
  label: "Go on with Groq",
  vendor: "groq",
  model: "openai/gpt-oss-120b",
};
const question = (more: Partial<TuiAccessQuestion> = {}): TuiAccessQuestion => ({
  vendor: "openai",
  choices: [
    { kind: "again", label: "Wait and try again" },
    OTHER,
    { kind: "not-now", label: "Not now" },
  ],
  waits: 1,
  inBox: MESSAGE,
  said: "HTTP 502 Bad Gateway",
  ...more,
});

const open: (() => void)[] = [];
afterEach(() => {
  for (const close of open.splice(0)) close();
});

async function chat() {
  let handlers: TuiEventHandlers | undefined;
  const repeat = vi.fn(() => handlers?.onAccessQuestion?.(undefined));
  const submit = vi.fn();
  const base = createMockTuiController({ schedule: () => {} });
  const controller = {
    ...base,
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    submit,
    repeatAfterAccessQuestion: repeat,
  } as ChatTuiController;
  const view = render(<ChatApp controller={controller} initialStatus={STATUS} columns={100} />);
  open.push(() => view.unmount());
  await vi.waitFor(() => expect(handlers).toBeDefined());
  await vi.waitFor(() => expect(view.lastFrame()).toContain("Ask anything"));
  const frame = () => view.lastFrame() ?? "";
  return {
    ...view,
    frame,
    box: () => messageBoxText(frame()),
    repeat,
    submit,
    ask: (asked: TuiAccessQuestion | undefined) => handlers!.onAccessQuestion!(asked),
    isWriting: () => handlers!.isWriting!(),
  };
}

describe("the message box after a trouble", () => {
  it("holds the message: Enter tries it again, and it is no second message", async () => {
    const { stdin, frame, box, repeat, submit, ask } = await chat();
    ask(question({ tries: 2 }));
    await vi.waitFor(() => expect(box()).toContain(MESSAGE));
    expect(frame()).toContain("tried 2 times · not sent · Enter sends it · typing takes its place");
    expect(frame()).not.toContain("How do you want to go on?");
    await counts();
    stdin.write("\r");
    await vi.waitFor(() => expect(repeat).toHaveBeenCalledTimes(1));
    expect(submit).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(box()).not.toContain(MESSAGE));
  }, 20_000);

  it("a key that is still held from before never sends it, however long, and the next press does", async () => {
    const { stdin, box, repeat, ask } = await chat();
    const held = setInterval(() => stdin.write("\r"), 30);
    ask(question());
    await vi.waitFor(() => expect(box()).toContain(MESSAGE));
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    clearInterval(held);
    expect(repeat).not.toHaveBeenCalled();
    expect(box()).toContain(MESSAGE);
    await counts();
    stdin.write("\r");
    await vi.waitFor(() => expect(repeat).toHaveBeenCalledTimes(1));
  }, 20_000);

  it("Down shows the other ways and what the service said, and Esc leads back to the message", async () => {
    const { stdin, frame, box, repeat, ask } = await chat();
    ask(question());
    await vi.waitFor(() => expect(box()).toContain(MESSAGE));
    stdin.write(DOWN);
    await vi.waitFor(() => expect(frame()).toContain("Go on with Groq"));
    expect(frame()).toContain("What the service said");
    expect(frame()).toContain("❯ Back to the message");
    expect(frame()).not.toContain("Wait and try again"); // Enter in the box does that
    await counts();
    stdin.write(ESC);
    await vi.waitFor(() => expect(box()).toContain(MESSAGE));
    await counts();
    stdin.write("\r");
    await vi.waitFor(() => expect(repeat).toHaveBeenCalledTimes(1));
  }, 20_000);

  it("what the wheel still reports when the other ways come is no text", async () => {
    const { stdin, frame, ask } = await chat();
    // Without a message in the box the ways stand there at once.
    const { inBox: _message, ...ways } = question();
    ask(ways);
    await vi.waitFor(() => expect(frame()).toContain("Go on with Groq"));
    for (let count = 0; count < 5; count += 1) {
      stdin.write("\u001b[<64;50;14M");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(frame()).toContain("Go on with Groq");
    expect(frame()).not.toContain("64;50;14");
    stdin.write("and the tax");
    await vi.waitFor(() => expect(frame()).toContain("and the tax"));
    expect(frame()).not.toContain("64;50;14");
  }, 20_000);

  it("leaves the words that are being written, and sends them", async () => {
    const { stdin, box, repeat, submit, ask, isWriting } = await chat();
    stdin.write("something else");
    await vi.waitFor(() => expect(box()).toContain("something else"));
    expect(isWriting()).toBe(true);
    ask(question());
    await counts();
    expect(box()).toContain("something else");
    expect(box()).not.toContain(MESSAGE);
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalled());
    expect(submit.mock.calls[0]![0]).toBe("something else");
    expect(repeat).not.toHaveBeenCalled();
  }, 20_000);

  it("is empty again when the question is answered in another way", async () => {
    const { box, ask } = await chat();
    ask(question());
    await vi.waitFor(() => expect(box()).toContain(MESSAGE));
    ask(undefined);
    await vi.waitFor(() => expect(box()).not.toContain(MESSAGE));
  }, 20_000);
});

const paste = (text: string): string => `\u001b[200~${text}\u001b[201~`;
/** Made up, and different in each test: what was pasted once is known from then on. */
const known = (end: string): string => ["sk", "ant", "api03", "made0up1".repeat(6) + end].join("-");
const plain = (end: string): string => "aB3dE5gH7jK9".repeat(4).slice(0, 32 - end.length) + end;
const refused = question({
  choices: [
    { kind: "sign-in", label: "Enter another key here", account: false },
    { kind: "not-now", label: "Not now" },
  ],
  said: "HTTP 401",
});

describe("a key that is pasted after a refused one", () => {
  it.each([
    [
      "behind a word",
      [" and the cart", paste(known("a1"))],
      "made0up1",
      "slow? and the cartsk-••••••",
    ],
    [
      "behind a word, a key without a form",
      [" and why is", paste(plain("1a2b"))],
      "7jK9aB3d",
      "and why is••••••",
    ],
    [
      "behind a name",
      [" use MISTRAL_API_KEY=", paste(plain("2b3c"))],
      "7jK9aB3d",
      "use MISTRAL_API_KEY=••••••",
    ],
    ["alone, without a form", [paste(plain("4d5e"))], "7jK9aB3d", "••••••"],
    ["over two lines", [" ", paste(`${known("b2")}\n9made0up1`)], "made0up1", "slow? sk-••••••"],
  ] as const)(
    "is hidden and asked about: %s",
    async (_where, pieces, secret, shown) => {
      const { stdin, frame, box, submit, ask } = await chat();
      ask(refused);
      await vi.waitFor(() => expect(box()).toContain(MESSAGE));
      await counts();
      for (const piece of pieces) {
        stdin.write(piece);
        await new Promise((resolve) => setTimeout(resolve, 80));
      }
      await vi.waitFor(() => expect(frame()).toContain(shown));
      expect(frame()).not.toContain(secret);
      await counts();
      stdin.write("\r");
      await vi.waitFor(() => expect(frame()).toMatch(/Send it to the model\?/u));
      expect(submit).not.toHaveBeenCalled();
    },
    20_000,
  );
});
