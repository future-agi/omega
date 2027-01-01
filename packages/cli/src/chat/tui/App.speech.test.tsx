/** A reply that is read aloud through OpenAI's Realtime API: what it cost, what it said, and the ways to stop it. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RealtimeSpeechStub, sockets, voice } from "../../realtime-speech.test-helper.js";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const played = vi.hoisted(() => [] as string[]);
/** Set: a sound lasts until it is stopped. */
const sound = vi.hoisted(() => ({ lasts: false }));
vi.mock("./speech-output.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./speech-output.js")>();
  return {
    ...actual,
    createTuiSpeechOutput: (options: Parameters<typeof actual.createTuiSpeechOutput>[0]) =>
      actual.createTuiSpeechOutput({
        ...options,
        playAudio: async (_audio, contentType, signal) => {
          played.push(contentType);
          if (sound.lasts)
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
        },
      }),
  };
});

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sockets.length = 0;
  played.length = 0;
  sound.lasts = false;
  voice.status = "completed";
});

const MODEL = "gpt-realtime-2.1-mini";
const ARGS = [
  "--speech-output",
  "--speech-base-url",
  "https://api.openai.com/v1",
  "--speech-model",
  MODEL,
];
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

async function open(
  says: string | undefined,
  extra: Partial<ChatTuiController> = {},
  flags: readonly string[] = [],
) {
  voice.says = says;
  vi.stubGlobal("WebSocket", RealtimeSpeechStub);
  let handlers: TuiEventHandlers | undefined;
  const costs: Parameters<NonNullable<ChatTuiController["addSpeechCost"]>>[0][] = [];
  const controller = {
    start(h: TuiEventHandlers) {
      handlers = h;
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    submit() {},
    interrupt() {},
    resolveApproval() {},
    stop() {},
    addSpeechCost: (cost: (typeof costs)[number]) => costs.push(cost),
    ...extra,
  } as unknown as ChatTuiController;
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={STATUS}
      columns={110}
      speechArgs={[...ARGS, ...flags]}
      env={{ OMEGA_SPEECH_API_KEY: "test" }}
    />,
  );
  await vi.waitFor(() => expect(app.lastFrame() ?? "").toContain("Ask anything"));
  let replies = 0;
  return {
    ...app,
    costs,
    frame: () => (app.lastFrame() ?? "").replace(/\s+/gu, " "),
    status: (status: Partial<TuiStatus>) => handlers!.onStatus(status),
    reply: (text: string) =>
      handlers!.onMessage({ id: `a-final-${++replies}`, role: "assistant", text }),
  };
}

describe("a reply that is read aloud", () => {
  it("counts what it cost, plays it, and says nothing more when the voice read the text", async () => {
    const app = await open("Deploy at five.");
    app.reply("Deploy at **five**.");
    await vi.waitFor(() => expect(played).toEqual(["audio/wav"]));
    expect(sockets[0]?.sent[1]?.response?.instructions).toMatch(/Deploy at five\.$/u);
    // 100 of text at $0.60, 10 of text out at $2.40 and 50 of sound at $20 per million.
    expect(app.costs).toEqual([
      {
        model: MODEL,
        usage: expect.objectContaining({
          inputTokens: 100,
          outputTokens: 60,
          costUsd: expect.closeTo(0.001084, 9),
        }),
      },
    ]);
    expect(app.frame()).not.toContain("The voice");
  });

  it("names the place where the voice said something else", async () => {
    const app = await open("Deploy at nine.");
    app.reply("Deploy at five.");
    await vi.waitFor(() =>
      expect(app.frame()).toContain('it said "Deploy at nine." for "Deploy at five."'),
    );
  });

  it("says why it can not be spoken, such as for a voice that is not there", async () => {
    const app = await open("Hello.", {}, ["--speech-voice", "nova"]);
    app.reply("Hello.");
    await vi.waitFor(() =>
      expect(app.frame()).toContain("Not read aloud: OpenAI's new voice service"),
    );
    expect(app.frame()).toMatch(/has no voice "nova"\.\s+Set\s+--speech-voice\s+to\s+one/u);
    expect(sockets).toEqual([]);
  });

  it("counts a reply that was cut off, for it is paid", async () => {
    voice.status = "incomplete";
    const app = await open("Deploy at");
    app.reply("Deploy at five.");
    await vi.waitFor(() =>
      expect(app.frame()).toContain("did not speak the whole text: incomplete"),
    );
    expect(app.costs).toEqual([
      { model: MODEL, usage: expect.objectContaining({ costUsd: expect.closeTo(0.001084, 9) }) },
    ]);
    expect(played).toEqual([]);
  });

  it.each([
    ["Esc", "\u001B"],
    ["Ctrl-C", "\u0003"],
  ])("ends with %s, and what waits is not asked for", async (_name, key) => {
    const app = await open(undefined);
    app.reply("First.");
    app.reply("Second.");
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(2));
    app.stdin.write(key);
    await vi.waitFor(() => expect(sockets[0]?.closed).toBe(true));
    expect(sockets[0]?.sent.at(-1)?.type).toBe("response.cancel");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([sockets.length, played.length]).toEqual([1, 0]);
    expect(app.costs).toEqual([
      { model: MODEL, usage: expect.objectContaining({ outputTokens: 1 }) },
    ]); // the 10 ms that came
    expect(app.frame()).not.toContain("Not read aloud");
  });

  it("takes one Esc for the voice alone, and the next one stops the work", async () => {
    sound.lasts = true;
    const interrupt = vi.fn();
    const app = await open("Deploy at five.", { interrupt });
    app.reply("Deploy at five.");
    await vi.waitFor(() => expect(played).toHaveLength(1));
    app.status({ busy: true, statusLabel: "working" });
    app.stdin.write("\u001B");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(interrupt).not.toHaveBeenCalled();
    app.stdin.write("\u001B");
    await vi.waitFor(() => expect(interrupt).toHaveBeenCalledOnce());
  });

  it("ends when the chat closes, so the connection does not hold the program", async () => {
    const app = await open(undefined);
    app.reply("First.");
    await vi.waitFor(() => expect(sockets[0]?.sent).toHaveLength(2));
    app.unmount();
    await vi.waitFor(() => expect(sockets[0]?.closed).toBe(true));
  });

  it("asks for no sound once the chat may spend no more", async () => {
    const app = await open("Hello.", { maySpeak: () => false });
    app.reply("Hello.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sockets).toEqual([]);
  });
});
