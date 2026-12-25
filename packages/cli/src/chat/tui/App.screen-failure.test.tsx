import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Text } from "ink";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The parts of the normal screen that fail while they are named here. */
const failing = vi.hoisted(() => new Set<string>());
const failWhenNamed = vi.hoisted(() => (name: string): void => {
  if (failing.has(name)) throw new Error(`the ${name} failed`);
});

vi.mock("./components/StatusBar.js", async (original) => ({
  ...(await original<typeof import("./components/StatusBar.js")>()),
  StatusBar: () => {
    failWhenNamed("status line");
    return <Text>the normal status line</Text>;
  },
}));
vi.mock("./components/ApprovalOverlay.js", async (original) => {
  const real = await original<typeof import("./components/ApprovalOverlay.js")>();
  return {
    ...real,
    ApprovalOverlay: (props: Parameters<typeof real.ApprovalOverlay>[0]) => {
      failWhenNamed("card");
      return <real.ApprovalOverlay {...props} />;
    },
  };
});

import { getProviderCredential, saveProviderCredential } from "../../auth/keyring.js";
import { ChatApp } from "./App.js";
import { PLAIN_SCREEN_NOTICE } from "./components/PlainChatScreen.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const flat = (text: string | undefined): string => (text ?? "").replace(/\s+/gu, " ");
const unmounts: Array<() => void> = [];
afterEach(() => {
  failing.clear();
  for (const unmount of unmounts.splice(0)) unmount();
  vi.restoreAllMocks();
});

/** The app in the middle of an answer. */
async function openDuringAnswer(
  fullscreen: boolean,
  props: Partial<Parameters<typeof ChatApp>[0]> = {},
  more: Partial<ChatTuiController> = {},
) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let on: TuiEventHandlers | undefined;
  const base = createMockTuiController({ schedule: (fn) => fn() });
  const calls = {
    submit: vi.fn(),
    interrupt: vi.fn(),
    stop: vi.fn(),
    resolveApproval: vi.fn(async () => {}),
  };
  const controller: ChatTuiController = {
    ...base,
    start: (next) => void (on = next),
    submit: calls.submit,
    interrupt: calls.interrupt,
    stop: calls.stop,
    resolveApproval: calls.resolveApproval,
    ...more,
  };
  const onRenderCrash = vi.fn();
  const app = render(
    <ChatApp
      controller={controller}
      initialStatus={{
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
      }}
      columns={90}
      rows={30}
      fullscreen={fullscreen}
      env={{ OMEGA_TUI_FULLSCREEN_MOUSE: "0" }}
      keymapStore={{ load: () => ({}), save: () => {} }}
      detectReusableLogins={() => []}
      onRenderCrash={onRenderCrash}
      {...props}
    />,
  );
  unmounts.push(() => app.unmount());
  await vi.waitFor(() => expect(on).toBeDefined());
  await pause(50);
  const handlers = on!;
  handlers.onMessage({ id: "ask", role: "user", text: "tell me the story" });
  handlers.onStatus({ busy: true, statusLabel: "thinking" });
  await pause(50);
  handlers.onStreamDelta("Once upon ");
  /** Draw the screen again, now with the named part failing. */
  const fail = async (part: string): Promise<void> => {
    failing.add(part);
    handlers.onStatus({ model: `sim-model-${part.length}` });
    await pause(80);
  };
  const type = async (...keys: string[]): Promise<void> => {
    for (const key of keys) {
      app.stdin.write(key);
      await pause(40);
    }
  };
  return { ...app, handlers, calls, onRenderCrash, fail, type, frame: () => flat(app.lastFrame()) };
}

const CARD = {
  id: "write",
  command: "note.txt",
  risk: "edit",
  kind: "file_edit",
  fromLocalGate: true,
  allowedDecisions: ["once", "session", "deny"],
  detail: "@@ new file · 1 line @@\n+one",
} as const;

describe.each([
  ["line by line", false],
  ["full screen", true],
])("a part of the screen that keeps failing (%s)", (_name, fullscreen) => {
  it("costs the normal screen, not the answer: it goes on in plain text and takes the next message", async () => {
    const chat = await openDuringAnswer(fullscreen);
    await chat.fail("status line");
    expect(chat.onRenderCrash.mock.calls.map((call) => call[2])).toEqual([true, true]);
    expect(chat.frame()).toContain(PLAIN_SCREEN_NOTICE);
    chat.handlers.onStreamDelta("a time.");
    await pause(80);
    expect(chat.frame()).toContain("Once upon a time.");
    chat.handlers.onMessage({
      id: "answer",
      role: "assistant",
      text: "Once upon a time. The end.",
    });
    chat.handlers.onStatus({ busy: false, statusLabel: "ready" });
    await pause(80);
    expect(chat.frame()).toContain("The end.");
    expect(chat.frame()).toContain("-- ready");
    await pause(700);
    await chat.type("m", "o", "r", "e", "\r");
    await vi.waitFor(() => expect(chat.calls.submit).toHaveBeenCalledExactlyOnceWith("more"));
    expect(chat.calls.stop).not.toHaveBeenCalled();
  });

  it("leaves an open question about an action open, with its card and its rules", async () => {
    const chat = await openDuringAnswer(fullscreen);
    chat.handlers.onApproval(CARD);
    await pause(80);
    await chat.fail("status line");
    expect(chat.frame()).toContain(PLAIN_SCREEN_NOTICE);
    expect(chat.frame()).toContain("note.txt");
    await chat.type("\r"); // was on its way when the screen changed
    await pause(100);
    expect(chat.calls.resolveApproval).not.toHaveBeenCalled();
    await pause(700);
    await chat.type("1");
    await vi.waitFor(() => expect(chat.calls.resolveApproval).toHaveBeenCalledOnce());
    expect(chat.calls.resolveApproval.mock.calls[0]).toEqual(
      expect.arrayContaining(["write", "once"]),
    );
  });

  it("answers no for a card that cannot be drawn, and says so", async () => {
    const chat = await openDuringAnswer(fullscreen);
    failing.add("card");
    chat.handlers.onApproval(CARD);
    await vi.waitFor(() => expect(chat.calls.resolveApproval).toHaveBeenCalledOnce());
    expect(chat.calls.resolveApproval.mock.calls[0]).toEqual(["write", "deny", "interrupted"]);
    await vi.waitFor(() => expect(chat.frame()).toContain("the answer was no and nothing ran"));
  });
});

describe("the keys on the plain screen", () => {
  it("Ctrl-C stops the running answer", async () => {
    const chat = await openDuringAnswer(false);
    await chat.fail("status line");
    await chat.type("\u0003");
    expect(chat.calls.interrupt).toHaveBeenCalledOnce();
    expect(chat.calls.stop).not.toHaveBeenCalled();
  });

  it("the text being written stays, and a menu that was open does not take the keys", async () => {
    const chat = await openDuringAnswer(false);
    await chat.type("h", "a", "l", "f");
    await chat.type("\u0010"); // Ctrl-P: the command menu
    await chat.fail("status line");
    expect(chat.frame()).toContain("> half_");
    expect(chat.frame()).toContain("A menu or form is open that this plain screen cannot show");
    await chat.type("!");
    expect(chat.frame()).toContain("> half!_");
  });
});

it("while the setup guide is open nothing runs yet, so the second failure closes the chat", async () => {
  const chat = await openDuringAnswer(false, { onboarding: true });
  await chat.fail("status line");
  expect(chat.onRenderCrash.mock.calls.map((call) => call[2])).toEqual([true, false]);
  expect(chat.frame()).toContain("omega chat crashed");
});

describe("what the normal screen had open when it failed", () => {
  it("a sign-out question no longer hears a y, and keeps the stored key", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-screen-failure-"));
    unmounts.push(() => rmSync(home, { recursive: true, force: true }));
    const env = {
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_TUI_FULLSCREEN_MOUSE: "0",
    };
    saveProviderCredential(
      { provider: "anthropic", authMethod: "api_key", accessToken: "fake-stored-key" },
      env,
    );
    const chat = await openDuringAnswer(false, { env });
    chat.handlers.onStatus({ busy: false, statusLabel: "ready" });
    await pause(50);
    await chat.type("/logout anthropic", "\r");
    await vi.waitFor(() => expect(chat.frame()).toContain("Confirm sign-out"));
    await chat.fail("status line");
    await pause(1_200);
    await chat.type("y");
    expect(chat.frame()).toContain("> y_");
    expect(getProviderCredential("anthropic", env)?.accessToken).toBe("fake-stored-key");
  });

  it("a form that reads a key: the chat closes, so the rest of the key is not typed into a message", async () => {
    const chat = await openDuringAnswer(false, {}, { storeMcpSecret: vi.fn() });
    await chat.type("/secret FAKE_TOKEN", "\r");
    await vi.waitFor(() => expect(chat.frame()).toContain("the value stays hidden"));
    await chat.fail("status line");
    expect(chat.onRenderCrash.mock.calls.map((call) => call[2])).toEqual([true, false]);
  });

  it("a command that opens a menu names the way back once; the next message is sent as usual", async () => {
    const chat = await openDuringAnswer(false);
    chat.handlers.onStatus({ busy: false, statusLabel: "ready" });
    await chat.fail("status line");
    await pause(750);
    await chat.type("/model", "\r");
    await vi.waitFor(() =>
      expect(chat.frame()).toContain("A menu or form is open that this plain screen cannot show"),
    );
    await pause(300);
    await chat.type("hello", "\r");
    await vi.waitFor(() => expect(chat.calls.submit).toHaveBeenCalledExactlyOnceWith("hello"));
    expect(chat.frame()).not.toContain("A menu or form is open");
  });
});
