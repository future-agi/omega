import { modelSaid } from "../model-name.js";
import http from "node:http";
import { connect, createServer, type AddressInfo } from "node:net";
import { CONSENT_SHORTCUT_ARM_MS } from "./consent-gesture.js";
import { TYPING_PAUSE_MS } from "./typing-pause.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { FIELD_HINT } from "./components/choice-hint.js";
import { buildTrustCeremony } from "../directory-trust.js";
import { startModel } from "../start-default-model.js";
import { refuseEnvKey } from "../unnamed-model.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import {
  NO_PENDING_LOGIN_LINE,
  LOGIN_STOPPED,
  formatLoginTimedOutLine,
  type PendingLoginInfo,
} from "./pending-login.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type {
  ChatTuiController,
  TuiEventHandlers,
  TuiModelOption,
  TuiOAuthLoginResult,
  TuiOAuthLoginWaitHooks,
  TuiStatus,
} from "./types.js";

/**
 * The owner's report, in the App (rendered by the real Ink):
 *   (a) a browser login that waits shows ONE status line with its elapsed time and the way out; Esc on an empty
 *       prompt stops it and goes back to the plans, `/login cancel` stops it and stays in the chat, and the TUI says
 *       so; a timeout says what happened and how to retry;
 *   (b) connecting a model is findable: the prompt hint names /login while none is connected, and on a first
 *       run with nothing to talk to the ways to connect open by themselves (after the trust card, never over it).
 * A scripted controller stands in for the live one (`live-controller-oauth-cancel.test.ts` drives the real
 * flow): its `loginOAuth` reports the waiting step through `onWaiting` and settles when cancelled.
 */

const { render, cleanup } = createTrackedInkRenderer();
const scratch: string[] = [];
afterEach(() => {
  cleanup();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ESC = "\u001B";
const KEYLESS: TuiStatus = {
  model: "echo",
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
  keylessFallback: true,
};
// As the live controller lists them: the offline echo is always "configured", and is not a model to talk to.
const NOTHING_CONFIGURED: readonly TuiModelOption[] = [
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  {
    vendor: "anthropic",
    label: "Anthropic",
    defaultModel: "claude-opus-4-8",
    configured: false,
    via: "none",
  },
  { vendor: "echo", label: "echo", defaultModel: "echo", configured: true, via: "local" },
];
const CHATGPT: PendingLoginInfo = { vendor: "openai", label: "ChatGPT (OpenAI)", flow: "browser" };

const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Scripted {
  readonly controller: ChatTuiController;
  readonly calls: string[];
  /** End the waiting login as the flow does when the browser never calls back. */
  timeOut(): void;
}

function scriptedController(options: readonly TuiModelOption[] = NOTHING_CONFIGURED): Scripted {
  const calls: string[] = [];
  let settleLogin: ((result: TuiOAuthLoginResult) => void) | undefined;
  const controller: ChatTuiController = {
    start(h: TuiEventHandlers) {
      h.onModelOptions(options);
      h.onStatus({ statusLabel: "ready", busy: false });
    },
    stop() {},
    submit(text: string) {
      calls.push(`submit:${text}`);
    },
    interrupt() {},
    resolveApproval() {},
    async loginOAuth(vendor: string, hooks?: TuiOAuthLoginWaitHooks) {
      calls.push(`login:${vendor}`);
      hooks?.onProceed?.();
      hooks?.onWaiting?.(CHATGPT);
      return await new Promise<TuiOAuthLoginResult>((resolve) => {
        settleLogin = resolve;
      });
    },
    cancelOAuthLogin() {
      calls.push("cancel");
      const pending = settleLogin;
      if (pending === undefined) return { cancelled: false };
      settleLogin = undefined;
      // The real flow settles once its listener has closed: a moment later, not inside the key handler.
      setImmediate(() => pending({ ok: false, cancelled: true, reason: LOGIN_STOPPED }));
      return { cancelled: true, vendor: "openai" };
    },
  };
  return {
    controller,
    calls,
    timeOut() {
      const pending = settleLogin;
      settleLogin = undefined;
      pending?.({ ok: false, timedOut: true, reason: formatLoginTimedOutLine(CHATGPT, 300_000) });
    },
  };
}

/** Type a slash line and submit it: Esc closes the slash panel the line opened (only when one is up), then Enter. */
async function submitSlashLine(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  line: string,
): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settle();
  const panelOpen = /(?:· esc(?: dismiss)?|Esc back)[\s│─╯…]*$/mu;
  if (panelOpen.test(lastFrame() ?? "")) {
    stdin.write(ESC);
    // Return this soon after an Esc is Alt+Enter, a new line, and the time counts from when the app handles the Esc.
    // So wait until it has closed the panel, and only then for that time to pass.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(panelOpen));
    await settle(COMPOSER_ALT_ENTER_MS + 20);
  }
  stdin.write("\r");
}

/** The ways to connect a model. */
const WAYS = "more accounts, your own server"; // beside the last row: the box below says "First connect a model" too
/** Behind that row. */
const OTHERS = "Another service with its own address";
/** The guide with its six steps, which only `/getstarted` and a launch that asks for it open. */
const GUIDE = /step \d\/6/u;
/** The mark and what stands behind it. */
const marked = (frame: string | undefined): string =>
  // What was sent stands in the chat with the same mark, and what is kept for the message below the list.
  (frame ?? "")
    .split("\n")
    .filter(
      (line) => line.includes("❯") && !/back in the box after this|looks like a key/u.test(line),
    )
    .at(-1)
    ?.replace(/[❯│]/gu, "")
    .trim()
    .split(/ {2,}/u)[0] ?? "";

/** In a list that is searched: type the name, then Enter. */
async function chooseByName(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
  name: string,
): Promise<void> {
  await settle(); // the list takes keys a moment after it is drawn
  stdin.write(name);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`Search: ${name}`));
  await vi.waitFor(() =>
    expect(marked(lastFrame())).toMatch(new RegExp(`^${name.replace(/[()]/gu, "\\$&")}`, "u")),
  );
  stdin.write("\r");
}

/** `/login` → ChatGPT: the scripted browser login starts waiting. */
async function startChatGptLogin(
  stdin: { write: (s: string) => void },
  lastFrame: () => string | undefined,
): Promise<void> {
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/login");
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
  await settle();
  await chooseByName(stdin, lastFrame, "ChatGPT");
}

describe("a waiting browser login: visible status, Esc and /login cancel, honest timeout", () => {
  it("shows one status line while it waits; Esc on an empty prompt cancels it, the TUI says so, and the ways to connect are there again", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() => expect(calls).toContain("login:openai"));
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toMatch(
        /Your turn: sign in to ChatGPT in the browser · \ds · Esc stops/u,
      ),
    );
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Stopped. Nothing was changed."));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    expect(marked(lastFrame())).toBe("ChatGPT");
    expect(flat(lastFrame())).not.toContain("Your turn");
    // Nothing else happened with that Esc: no message was sent and no draft was rewound.
    expect(calls.filter((call) => call.startsWith("submit:"))).toEqual([]);
  });

  it("`/login cancel` stops it too, and stays in the chat", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("Your turn: sign in to ChatGPT in the browser"),
    );
    await settle();
    await submitSlashLine(stdin, lastFrame, "/login cancel");
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Stopped. Nothing was changed."));
    expect(flat(lastFrame())).toContain("/login to start again.");
    expect(flat(lastFrame())).not.toContain("Your turn");
    expect(flat(lastFrame())).not.toContain(WAYS);
  });

  it("`/login cancel` with nothing waiting says so and opens no menu", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    await submitSlashLine(stdin, lastFrame, "/login cancel");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(NO_PENDING_LOGIN_LINE));
    expect(calls).toEqual(["cancel"]);
    expect(flat(lastFrame())).not.toContain(WAYS);
  });

  it("a login that runs out of time says what happened and how to try again, and the status line goes", async () => {
    const scripted = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={scripted.controller} initialStatus={KEYLESS} columns={120} />,
    );
    await startChatGptLogin(stdin, lastFrame);
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("Your turn: sign in to ChatGPT in the browser"),
    );
    scripted.timeOut();
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain(
        "Nobody signed in within 5 minutes. Nothing was changed.",
      ),
    );
    expect(flat(lastFrame())).not.toContain("Your turn");
  });
});

describe("a waiting browser login during first-run setup", () => {
  it("the ways to connect stand aside while it waits, so Esc stops the login, and only the login", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await new Promise((resolve) => setTimeout(resolve, CONSENT_SHORTCUT_ARM_MS + 200)); // the menu opened by itself
    stdin.write("1"); // ChatGPT
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("Your turn: sign in to ChatGPT in the browser"),
    );
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(flat(lastFrame())).not.toContain(WAYS);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Stopped. Nothing was changed."));
    // One Esc is one step: back to the ways to connect, never to the setup guide, which nobody opened.
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(WAYS));
    await settle();
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(flat(lastFrame())).not.toContain("won't auto-open again");
  });

  it("a login started from a later setup step comes back to that step, not the start (progress is kept)", async () => {
    const step = "Omega needs a model to answer";
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Your terminal agent"));
    await settle();
    stdin.write("\r"); // → the login step
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(step));
    await settle();
    stdin.write("\r"); // its marked line opens the ways to connect
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await settle();
    stdin.write("1"); // ChatGPT
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("Your turn: sign in to ChatGPT in the browser"),
    );
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(calls).toContain("cancel"));
    for (const back of [WAYS]) {
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain(back));
      await settle();
      stdin.write(ESC);
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(step));
    expect(lastFrame() ?? "").not.toContain(WAYS);
    expect(lastFrame() ?? "").toContain("step 2/6");
  });
});

describe("finding where to connect a model", () => {
  it("with no model connected, the prompt hint names /login and the row below says that there is none", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("First connect a model: /login"));
    expect(flat(lastFrame())).toContain("no model yet");
    expect(flat(lastFrame())).not.toContain("offline echo");
  });

  it("with a model connected, the prompt hint stays the plain one", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...KEYLESS, model: "gpt-5.5", keylessFallback: false }}
        columns={100}
      />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Ask anything"));
    expect(flat(lastFrame())).not.toContain("/login to connect a model");
  });

  it("the last line of /model opens the ways to connect, and Esc there comes back to the models", async () => {
    const { controller } = scriptedController([
      { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: true, via: "env" },
      {
        vendor: "anthropic",
        label: "Anthropic",
        defaultModel: "claude-opus-4-8",
        configured: false,
        via: "none",
      },
    ]);
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...KEYLESS, model: "gpt-5.5", keylessFallback: false, vendor: "openai" }}
        columns={100}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    await settle();
    stdin.write("\u001b[A"); // Up on the first line goes to the last one
    await vi.waitFor(() => expect(marked(lastFrame())).toBe("Connect another account or service"));
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
  });

  it("first run with nothing to talk to: the ways to connect open by themselves; Esc gives the message box", async () => {
    const { controller } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    await settle();
    stdin.write(ESC);
    await vi.waitFor(() =>
      expect(lastFrame() ?? "").toMatch(/Ask anything|First connect a model/u),
    );
    expect(lastFrame() ?? "").not.toContain(WAYS);
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("a login of another program, or a server of this computer, that was found is a line of that menu", async () => {
    const { controller } = scriptedController([
      ...NOTHING_CONFIGURED,
      {
        vendor: "ollama",
        label: "Ollama (local)",
        defaultModel: "qwen3:4b",
        configured: true,
        via: "local",
      },
    ]);
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => ["codex", "claude-code"]}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    expect(lastFrame() ?? "").toContain("found on this computer: your ChatGPT plan");
    expect(lastFrame() ?? "").toContain("runs on this computer");
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("without the first-run decision (setup dismissed before, or a login exists) setup opens as before", async () => {
    const { controller } = scriptedController();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} onboarding />,
    );
    await vi.waitFor(() => expect(flat(lastFrame())).toMatch(GUIDE));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain(WAYS);
  });

  it("the directory-trust card is asked first; the ways to connect open only once it is answered", async () => {
    const ws = mkdtempSync(path.join(tmpdir(), "omega-app-first-login-"));
    scratch.push(ws);
    const env = { OMEGA_HOME: path.join(ws, "omega-home") } as NodeJS.ProcessEnv;
    const { controller } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        trustCeremony={buildTrustCeremony({ workspaceRoot: ws, homeDir: "/home/dev" })}
        workspaceRoot={ws}
        env={env}
      />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/do you trust the folder/i));
    await settle(150);
    expect(lastFrame() ?? "").not.toContain(WAYS);
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/do you trust the folder/i));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
  });
});

describe("typing when the ways to connect open by themselves", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const open = async () => {
    const { controller } = scriptedController();
    const saved: string[] = [];
    const consoles = vi.fn(async () => ({ url: "https://console.example" }));
    Object.assign(controller, {
      openAnthropicConsole: consoles,
      loginApiKey: async (vendor: string, key: string) => {
        saved.push(`${vendor} ${key}`);
        return { ok: true };
      },
    });
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        onboarding
        autoOpenLoginMenu
        detectReusableLogins={() => []}
      />,
    );
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(WAYS));
    const type = async (text: string, gap: number): Promise<void> => {
      for (const key of text) {
        view.stdin.write(key);
        await pause(gap);
      }
    };
    return { ...view, saved, consoles, type };
  };

  it.each([0, 500, 700, 900, 1_300])(
    "a sentence that begins with a digit %i ms after the menu starts no sign-in and saves nothing",
    async (delay) => {
      const { lastFrame, stdin, saved, consoles, type } = await open();
      await pause(delay);
      await type("3 bugs to fix\r", 40);
      await pause(TYPING_PAUSE_MS + 150);
      expect(consoles).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      expect(lastFrame()).toContain(WAYS);
      stdin.write(ESC);
      await vi.waitFor(() => expect(lastFrame()).not.toContain(WAYS));
      expect(flat(lastFrame())).toContain("3 bugs to fix");
      expect(flat(lastFrame())).not.toMatch(GUIDE);
    },
  );

  it("a key typed right after a sentence does not choose, also when the menu has been on screen for long", async () => {
    const { lastFrame, stdin, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 150);
    stdin.write("\u001b[C"); // any key, just before the digit
    await pause(TYPING_PAUSE_MS / 3);
    stdin.write("3");
    await pause(TYPING_PAUSE_MS + 150);
    expect(consoles).not.toHaveBeenCalled();
    expect(lastFrame()).toContain("What you type is your message. Enter sends it.");
    expect(lastFrame()).not.toContain("Its address");
  });

  it("a digit pressed alone chooses its line, and a pasted key is saved by its own Enter", async () => {
    const { lastFrame, stdin, saved, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("7");
    await vi.waitFor(() => expect(lastFrame()).toContain(OTHERS));
    await chooseByName(stdin, lastFrame, "Anthropic Console");
    await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
    expect(consoles).toHaveBeenCalledTimes(1);
    stdin.write("\u001b[200~sk-ant-fake\u001b[201~");
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(flat(lastFrame())).toContain("Press Enter again to save the key"),
    );
    expect(saved).toEqual([]);
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toBe("anthropic sk-ant-fake");
  });

  it("a service with its own address is one of the ways: its questions stand in the place of the message box, and Esc goes back one by one", async () => {
    const { lastFrame, stdin } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("7");
    await vi.waitFor(() => expect(marked(lastFrame())).toBe(OTHERS));
    await pause(CONSENT_SHORTCUT_ARM_MS + 100);
    stdin.write("\r");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("Its address, for example"));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(lastFrame()).not.toContain(WAYS);
    stdin.write(ESC);
    await vi.waitFor(() => expect(marked(lastFrame())).toBe(OTHERS));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() => expect(marked(lastFrame())).toBe("Something else"));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() =>
      expect(lastFrame()).toMatch(/Ask anything|First connect a model/u),
    );
    expect(flat(lastFrame())).not.toMatch(GUIDE);
  });

  it("Esc in the key field goes one step back, to the ways to connect", async () => {
    const { lastFrame, stdin, saved } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
    await pause(TYPING_PAUSE_MS + 100);
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame()).toContain(WAYS));
    expect(marked(lastFrame())).toBe("API key");
    expect(lastFrame()).not.toContain(FIELD_HINT);
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(saved).toEqual([]);
  });

  const KEY = "sk-fake-0123456789abcdef";
  const pasted = (text: string): string => `\u001b[200~${text}\u001b[201~`;

  it.each(
    [50, 150, 250, 350, 500].flatMap(
      (gap) =>
        [
          [gap, "marked"],
          [gap, "unmarked"],
        ] as const,
    ),
  )(
    "a key pasted %i ms after the digit of its line is hidden and saved by its own Enter (%s)",
    async (gap, kind) => {
      const { frames, lastFrame, stdin, saved } = await open();
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("4");
      await pause(gap);
      stdin.write(kind === "marked" ? pasted(KEY) : KEY);
      await vi.waitFor(() => expect(lastFrame()).toContain("•"));
      await pause(TYPING_PAUSE_MS + 100);
      stdin.write("\r");
      // A bare `sk-` belongs to several companies, so nothing is saved before the person names one.
      await vi.waitFor(() => expect(lastFrame()).toContain("Which company is this key from?"));
      expect(saved).toEqual([]);
      await chooseByName(stdin, lastFrame, "DeepSeek");
      await vi.waitFor(() => expect(saved).toEqual([`deepseek ${KEY}`]));
      expect(frames.join("")).not.toContain("sk-fake");
    },
  );

  it.each([
    ["a marked paste with a word before it", [pasted(`Bearer ${KEY}`)]],
    ["a paste with a word before it", [`Bearer ${KEY}`]],
    ["a paste with a word behind it", [`${KEY} (new)`]],
    ["typed with one space in it", [..."sk-fake 0123456789abcdef"]],
    ["a few words, then a paste", ["a ", "b ", KEY]],
    ["a sentence", [..." bugs to fix"]],
    ["a sentence in pieces", ["bug", "s to", " fix"]],
  ])(
    "text with a space in the key field is not saved and never shown, with Enter or with Esc: %s",
    async (_name, reads) => {
      for (const last of ["\r", ESC]) {
        const { frames, lastFrame, stdin, saved, unmount } = await open();
        await pause(CONSENT_SHORTCUT_ARM_MS + 400);
        stdin.write("4");
        await vi.waitFor(() => expect(lastFrame()).toContain(FIELD_HINT));
        for (const read of reads) {
          stdin.write(read);
          await pause(10);
        }
        await pause(TYPING_PAUSE_MS + 100);
        stdin.write(last);
        if (last === "\r") {
          await vi.waitFor(() => expect(flat(lastFrame())).toContain("A key has no spaces"));
          stdin.write(ESC);
        }
        await vi.waitFor(() => expect(lastFrame()).toContain(WAYS));
        await pause(150);
        stdin.write(ESC);
        await vi.waitFor(() =>
          expect(lastFrame()).toMatch(/Ask anything|First connect a model/u),
        );
        expect(saved).toEqual([]);
        expect(frames.join("")).not.toMatch(/sk-fake|0123456789|bugs/u);
        unmount();
      }
    },
  );

  it.each([120, 290])(
    "a sentence typed with %i ms between its keys stays a message",
    async (gap) => {
      const { lastFrame, saved, consoles, type } = await open();
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      await type("1 bug to fix", gap);
      await pause(TYPING_PAUSE_MS + 100);
      expect(lastFrame()).toContain(WAYS);
      expect(flat(lastFrame())).toContain("1 bug to fix");
      expect(consoles).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
    },
    20_000,
  );

  it("a sentence stays text when the machine is busy after its first digit", async () => {
    const { lastFrame, stdin, saved, consoles } = await open();
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    const terminal = createServer((socket) => {
      socket.on("data", (typed) => stdin.write(String(typed)));
    });
    await new Promise<void>((ready) => {
      terminal.listen(0, "127.0.0.1", ready);
    });
    const typing = connect((terminal.address() as AddressInfo).port, "127.0.0.1");
    try {
      typing.write("3");
      await pause(100);
      await new Promise<void>((done) => {
        // Drawing keeps the chat busy here: the menu's timer is then due before the text that waits is read.
        setImmediate(() => {
          typing.write(" bugs to fix");
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, TYPING_PAUSE_MS + 100);
          done();
        });
      });
      await pause(TYPING_PAUSE_MS + 200);
      expect(consoles).not.toHaveBeenCalled();
      expect(saved).toEqual([]);
      expect(lastFrame()).toContain(WAYS);
      expect(flat(lastFrame())).toContain("3 bugs to fix");
    } finally {
      typing.destroy();
      terminal.close();
    }
  });
});

describe("after every way in", () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  afterEach(() => vi.unstubAllEnvs());
  interface Company {
    readonly standard?: string;
    readonly models?: readonly string[];
    readonly signsIn?: string;
    /** What saving a key comes to, in place of a key that works. */
    readonly answers?: (
      vendor: string,
      wait: { onWaiting(line: string): void } | undefined,
    ) => Promise<object | undefined>;
  }
  /** A chat that lists what was connected, and answers with it once a model is bound, as the live one does. */
  const connecting = (setup: boolean, company: Company = {}) => {
    const { controller, calls } = scriptedController();
    let handlers: TuiEventHandlers | undefined;
    const connected: TuiModelOption[] = [];
    /** The service of the test: it is listed once the chat has saved it. */
    const ownVendor = { name: "" };
    const optionsNow = (): readonly TuiModelOption[] => [
      ...connected,
      ...NOTHING_CONFIGURED.filter((option) =>
        connected.every(({ vendor }) => vendor !== option.vendor),
      ),
    ];
    const listed = () => handlers?.onModelOptions(optionsNow());
    const bind = (vendor: string, model: string) => {
      calls.push(`bind:${vendor}/${model}`);
      handlers?.onStatus({
        model,
        vendor,
        providerId: vendor,
        keylessFallback: false,
        statusLabel: "model switched",
      });
      return { model, vendor, providerId: vendor };
    };
    const start = controller.start.bind(controller);
    const home = mkdtempSync(path.join(tmpdir(), "omega-connecting-"));
    scratch.push(home);
    vi.stubEnv("OMEGA_HOME", home);
    Object.assign(controller, {
      modelOptionsNow: optionsNow,
      start: (given: TuiEventHandlers) => {
        handlers = given;
        return start(given);
      },
      loginApiKey: async (
        vendor: string,
        _key: string,
        wait?: { onWaiting(line: string): void },
      ) => {
        const answer = await company.answers?.(vendor, wait);
        if (answer !== undefined) return answer;
        connected.push({
          vendor,
          label: vendor === "openai" ? "OpenAI" : "Anthropic",
          defaultModel: company.standard ?? "claude-opus-5-6",
          configured: true,
          via: "connect",
        });
        listed();
        return {
          ok: true,
          vendor,
          ...(company.models !== undefined ? { models: company.models } : {}),
        };
      },
      ...(company.signsIn === undefined
        ? {}
        : {
            loginOAuth: async (vendor: string) => {
              connected.push({
                vendor,
                label: company.signsIn!,
                defaultModel: company.standard!,
                configured: true,
                via: "connect",
              });
              listed();
              return { ok: true, vendor, models: company.models };
            },
          }),
      refreshModelOptions: () => {
        if (
          ownVendor.name !== "" &&
          connected.length === 0 &&
          existsSync(path.join(home, "models.json"))
        )
          connected.push({
            vendor: ownVendor.name,
            label: ownVendor.name,
            defaultModel: "gpt-6.3-astra",
            configured: true,
            via: "connect",
          });
        listed();
      },
      completeOnboarding: async (vendor: string, model?: string) => {
        const bound = bind(
          vendor,
          model ?? connected.find((option) => option.vendor === vendor)!.defaultModel,
        );
        return {
          ok: true,
          backend: vendor,
          model: bound.model,
          completedAt: "2026-12-26T00:00:00Z",
          providerId: vendor,
        };
      },
      switchModel: async (vendor: string, model?: string) => ({
        ok: true,
        ...bind(
          vendor,
          model ?? connected.find((option) => option.vendor === vendor)!.defaultModel,
        ),
      }),
    });
    const view = render(
      <ChatApp
        controller={controller}
        initialStatus={KEYLESS}
        columns={100}
        detectReusableLogins={() => []}
        workspaceRoot={home}
        env={{ ...process.env, HOME: home, OMEGA_HOME: home }}
        {...(setup ? { onboarding: true, autoOpenLoginMenu: true } : {})}
      />,
    );
    const sees = (text: string) => vi.waitFor(() => expect(view.lastFrame() ?? "").toContain(text));
    const pasteKey = async (key: string): Promise<void> => {
      await sees(FIELD_HINT);
      view.stdin.write(`\u001b[200~${key}\u001b[201~`);
      await pause(TYPING_PAUSE_MS + 100);
      view.stdin.write("\r");
    };
    return { ...view, calls, sees, pasteKey, ownVendor, home: () => home };
  };

  /** What the settings and the memory of this home say about the model of the next start. */
  const nextStart = (home: string): readonly unknown[] =>
    [
      path.join(home, ".omega", "chat.config.json"),
      path.join(home, "config.json"),
      path.join(home, "default-model-notices.json"),
    ].map((file) =>
      existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : undefined,
    );

  it("a saved key: Omega takes the marked model and says who answers, no list comes between", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey, frames, home } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Opus 5.6 answers. /model changes it.");
    await sees("Ask anything");
    expect(calls.filter((call) => call.startsWith("bind:"))).toEqual([
      "bind:anthropic/claude-opus-5-6",
    ]);
    await vi.waitFor(() => expect(lastFrame()).not.toContain("no model yet"));
    expect(flat(lastFrame())).not.toMatch(GUIDE);
    expect(frames.join("")).not.toContain("Choose a model");
    expect(frames.join("")).not.toContain("sk-ant-fake");
    // Nobody chose Omega's own model, so it is not written down: the next default takes its place by itself.
    const [project, person, remembered] = nextStart(home());
    for (const settings of [project, person]) {
      expect(settings).toMatchObject({ backend: "anthropic" });
      expect(settings).not.toHaveProperty("model");
    }
    // But it is remembered, so the next start does not call it a new default.
    expect(remembered).toMatchObject({ anthropic: "claude-opus-5-6" });
  });

  it.each([true, false])(
    "an account with no model for a chat: its list opens, and Esc is one step back to the ways to connect, then to the chat (first start: %s)",
    async (setup) => {
      const { lastFrame, stdin, calls, sees, pasteKey } = connecting(setup, {
        models: ["whisper-1"],
      });
      if (!setup) {
        await sees("First connect a model: /login");
        await submitSlashLine(stdin, lastFrame, "/login");
      }
      await sees(WAYS);
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("4");
      await pasteKey("sk-ant-fake-key-000");
      await sees("Anthropic is connected.");
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write(ESC);
      await sees(WAYS);
      expect(marked(lastFrame())).toBe("API key");
      expect(lastFrame()).not.toContain("Choose a model");
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write(ESC);
      await sees("First choose a model: /model");
      expect(lastFrame()).not.toContain(WAYS);
      expect(lastFrame()).toContain("no model yet");
      expect(calls.filter((call) => call.startsWith("bind:"))).toEqual([]);
    },
  );

  it("takes the newest model that this key can use, never one that ends soon, and remembers it for the next start without calling it chosen", async () => {
    const { stdin, calls, sees, pasteKey, home } = connecting(true, {
      standard: "gpt-4o",
      models: ["gpt-4o", "gpt-4o-2024-08-06", "gpt-5.5", "gpt-6.3-astra", "whisper-1"],
    });
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-proj-made-up-key-0001");
    await sees("GPT 6.3 Astra answers. ");
    expect(calls).toEqual(["bind:openai/gpt-6.3-astra"]);
    const [project, person, remembered] = nextStart(home());
    for (const settings of [project, person]) {
      expect(settings).toMatchObject({ backend: "openai" });
      expect(settings).not.toHaveProperty("model");
    }
    expect(remembered).toMatchObject({ instead: { openai: { model: "gpt-6.3-astra" } } });
    expect(startModel("openai", "apiKey", { OMEGA_HOME: home() })).toBe("gpt-6.3-astra");
  });

  it("a message after Esc leads to the models of the account that is connected already, not to the ways to connect one", async () => {
    const { stdin, calls, sees, pasteKey } = connecting(true, { models: ["whisper-1"] });
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Anthropic is connected.");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write(ESC);
    await sees("First choose a model: /model");
    stdin.write("hello");
    await sees("hello");
    await settle();
    stdin.write("\r");
    await sees("Anthropic is connected.");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    expect(calls).toEqual(["submit:hello"]);
    stdin.write("claude-new"); // the company's own list does not name it
    await sees("Use the name claude-new");
    stdin.write("\u001b[B");
    await sees("❯ Use the name claude-new");
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:hello", "bind:anthropic/claude-new"]));
  }, 20_000);

  it("a message sent while the ways to connect stand open goes out with the model, and the next words are not glued to it", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("what is this project?");
    await sees("Enter sends it.");
    await pause(100);
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toEqual(["submit:what is this project?"]));
    await sees("Your message goes out after this.");
    await sees(WAYS);
    stdin.write("own");
    await sees("own  · back in the box after this");
    expect(flat(lastFrame())).not.toContain("project?own");
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    for (const _ of [1, 2, 3]) {
      stdin.write("\u001b[B");
      await pause(30);
    }
    await vi.waitFor(() => expect(marked(lastFrame())).toBe("API key"));
    stdin.write("\r");
    await pasteKey("sk-ant-fake-key-000");
    await vi.waitFor(() =>
      expect(calls).toEqual(["submit:what is this project?", "bind:anthropic/claude-opus-5-6"]),
    );
  });

  it.each(["the field for a key", "the message box"])(
    "a key typed letter by letter at the ways to connect is not in the message box afterwards: %s",
    async (goesTo) => {
      const { lastFrame, stdin, frames, sees } = connecting(true);
      const typed = ["sk-ant", "made", "up", "FAKE0000"].join("-");
      await sees(WAYS);
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      for (const letter of typed) {
        stdin.write(letter);
        await pause(12);
      }
      await sees("this looks like a key, so it is not shown");
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      if (goesTo === "the message box") {
        stdin.write(ESC);
        await sees("What you typed looks like a key, so it was not kept.");
        await sees("First connect a model: /login");
      } else {
        for (const _ of [1, 2, 3]) {
          stdin.write("\u001b[B");
          await pause(30);
        }
        await vi.waitFor(() => expect(marked(lastFrame())).toBe("API key"));
        stdin.write("\r");
        await sees(`${"•".repeat(typed.length)}▏`);
      }
      expect(frames.join("")).not.toContain("made-up");
      expect(frames.join("")).not.toContain("FAKE0000");
    },
  );

  it("/model has the whole list then, and what is chosen there first is for every folder", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey, home } = connecting(true);
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-ant-fake-key-000");
    await sees("Opus 5.6 answers. /model changes it.");
    await submitSlashLine(stdin, lastFrame, "/model");
    await sees("Choose a model");
    expect(marked(lastFrame())).toMatch(/^Opus 5\.6/u);
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(marked(lastFrame())).not.toMatch(/^Opus 5\.6/u));
    const name = marked(lastFrame()).split(/ {2,}/u)[0]!;
    stdin.write("\r");
    await sees(`✓ ${name} answers from now on.`);
    const second = calls.at(-1)!.replace("bind:anthropic/", "");
    expect(modelSaid(second)).toBe(name);
    // The next start uses it, here and in every other folder.
    for (const file of [
      path.join(home(), ".omega", "chat.config.json"),
      path.join(home(), "config.json"),
    ]) {
      expect(JSON.parse(readFileSync(file, "utf8")), file).toMatchObject({
        backend: "anthropic",
        model: second,
      });
    }
  });

  it("a GitHub Copilot sign-in: the best one of the models that GitHub lists for that very account", async () => {
    const { lastFrame, stdin, sees, calls } = connecting(true, {
      signsIn: "GitHub Copilot",
      standard: "claude-sonnet-5.6",
      models: ["gemini-4-hydrogen", "claude-sonnet-5.5", "claude-sonnet-5.6"],
    });
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("3");
    await sees("Sonnet 5.6 answers. /model changes it.");
    expect(calls).toContain("bind:github-copilot/claude-sonnet-5.6");
  });

  it("a service with its own address: the same, with what the service itself says it has", async () => {
    const service = http.createServer((request, response) => {
      const takesKey = request.headers.authorization === "Bearer made-up-key-0001";
      const good = request.url === "/v1/models" && takesKey;
      response.writeHead(good ? 200 : takesKey ? 400 : 401, { "content-type": "application/json" });
      response.end(
        JSON.stringify(good ? { data: [{ id: "gpt-5.5" }, { id: "gpt-6.3-astra" }] } : {}),
      );
    });
    await new Promise<void>((ready) => {
      service.listen(0, "127.0.0.1", ready);
    });
    try {
      const { port } = service.address() as AddressInfo;
      const { stdin, calls, sees, frames, ownVendor } = connecting(true);
      ownVendor.name = `local-${port}`;
      await sees(WAYS);
      await pause(CONSENT_SHORTCUT_ARM_MS + 400);
      stdin.write("7");
      await sees(OTHERS);
      await pause(CONSENT_SHORTCUT_ARM_MS + 100);
      stdin.write("\r");
      await sees("Its address, for example");
      stdin.write(`127.0.0.1:${port}`);
      await sees(`127.0.0.1:${port}▏`);
      stdin.write("\r");
      await sees("The key for");
      stdin.write("\u001b[200~made-up-key-0001\u001b[201~");
      await sees("•");
      stdin.write("\r");
      await sees("GPT 6.3 Astra answers. /model changes it.");
      await sees("Ask anything");
      expect(calls.filter((call) => call.startsWith("bind:"))).toEqual([
        `bind:local-${port}/gpt-6.3-astra`,
      ]);
      expect(frames.join("")).not.toContain("made-up-key");
    } finally {
      await new Promise((closed) => service.close(closed));
    }
  });

  const REFUSED = { ok: false, notice: "This key is not accepted.", keyRefused: true };
  it.each<[string, string, NonNullable<Company["answers"]>]>([
    [
      "that is refused after a wait",
      REFUSED.notice,
      async (vendor, wait) => {
        wait?.onWaiting("Omega keeps trying. Esc stops waiting.");
        await pause(1_200);
        return { ...REFUSED, vendor };
      },
    ],
    ["that is refused at once", REFUSED.notice, async (vendor) => ({ ...REFUSED, vendor })],
    [
      "that cannot be saved",
      "Pick another way",
      async () => {
        throw new Error("disk full");
      },
    ],
  ])("after a key %s, a message asks for a model again", async (_how, said, answers) => {
    const { stdin, lastFrame, sees, pasteKey } = connecting(false, { answers });
    await sees("First connect a model: /login");
    await submitSlashLine(stdin, lastFrame, "/login");
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-ant-fake-key-000");
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(said), { timeout: 5_000 });
    // Back to the message box, through the field or the ways to connect that stand there.
    for (let steps = 0; steps < 3 && !flat(lastFrame()).includes("/login"); steps += 1) {
      await pause(900);
      stdin.write(ESC);
      await pause(400);
    }
    await sees("First connect a model: /login");
    stdin.write("hello");
    await sees("hello");
    await settle();
    stdin.write("\r");
    await sees(WAYS);
  });

  it("a message that was sent before any model was connected goes out with the model that Omega takes", async () => {
    const { lastFrame, stdin, calls, sees, pasteKey } = connecting(false);
    await sees("First connect a model");
    stdin.write("hello");
    await sees("hello");
    await settle();
    stdin.write("\r");
    await sees(WAYS);
    await pause(CONSENT_SHORTCUT_ARM_MS + 400);
    stdin.write("4");
    await pasteKey("sk-ant-fake-key-000");
    await vi.waitFor(() =>
      expect(calls).toEqual(["submit:hello", "bind:anthropic/claude-opus-5-6"]),
    );
    await sees("Ask anything");
    expect(lastFrame()).not.toContain("Choose a model");
  });
});

describe("a chat with no model connected", () => {
  it("the menu a first message opens takes the text still being typed as text, never as a choice", async () => {
    const { controller, calls } = scriptedController();
    const { lastFrame, stdin } = render(
      <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
    stdin.write("hello");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hello"));
    await settle();
    stdin.write("\r");
    await vi.waitFor(() => expect(calls).toContain("submit:hello"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(WAYS));
    for (const key of ["2", " ", "f", "i", "l", "e", "s"]) stdin.write(key);
    await settle(TYPING_PAUSE_MS + 200);
    expect(flat(lastFrame())).toContain(WAYS);
    expect(lastFrame()).not.toContain(FIELD_HINT);
    expect(calls).toEqual(["submit:hello"]);
    stdin.write(ESC);
    await vi.waitFor(() => expect(flat(lastFrame())).toContain("2 files"));
  });

  it("after a no to a key of the environment, the setup guide offers to connect a model, and does not call that key connected", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-refused-key-"));
    scratch.push(home);
    const env = { ...process.env, OMEGA_HOME: home, OPENAI_API_KEY: "fake-env-key" };
    const withKey: readonly TuiModelOption[] = NOTHING_CONFIGURED.map((option) =>
      option.vendor === "openai" ? { ...option, configured: true, via: "env" } : option,
    );
    const open = async (): Promise<string> => {
      const { lastFrame, stdin } = render(
        <ChatApp
          controller={scriptedController(withKey).controller}
          initialStatus={KEYLESS}
          columns={100}
          env={env}
          onboarding
        />,
      );
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("step 1/6"));
      await settle();
      stdin.write("\r");
      await vi.waitFor(() => expect(flat(lastFrame())).toContain("step 2/6"));
      return flat(lastFrame());
    };
    expect(await open()).toContain("OpenAI is connected.");
    refuseEnvKey(env, "OPENAI_API_KEY");
    const after = await open();
    expect(after).toContain("Connect a model");
    expect(after).not.toContain("OpenAI");
  });
});

it("/logout never makes a Google account the default provider: the chat cannot run on it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-logout-default-"));
  scratch.push(home);
  const store = new OmegaConnectStore({ dir: home });
  const secret = new RedactedSecret("placeholder-value");
  await store.setCredential({ vendor: "google", authMode: "oauth", secret });
  await store.setCredential({ vendor: "groq", authMode: "apiKey", secret });
  await store.setCredential({ vendor: "openai", authMode: "apiKey", secret });
  const config = path.join(home, "config.json");
  writeFileSync(config, JSON.stringify({ backend: "openai" }));
  const { controller } = scriptedController();
  const { lastFrame, stdin } = render(
    <ChatApp
      controller={controller}
      initialStatus={KEYLESS}
      columns={100}
      env={{ HOME: home, OMEGA_HOME: home }}
    />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/logout openai");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Remove the key?"));
  await promptTakesEnter();
  stdin.write("\u001b[B");
  stdin.write("\r");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain("Deleted from this computer"));
  expect((JSON.parse(readFileSync(config, "utf8")) as { backend?: unknown }).backend).toBe("groq");
});

it("/login takes a name people type, such as chatgpt, for its provider", async () => {
  const { controller } = scriptedController();
  const { lastFrame, stdin } = render(
    <ChatApp controller={controller} initialStatus={KEYLESS} columns={100} />,
  );
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain("First connect a model"));
  await submitSlashLine(stdin, lastFrame, "/login chatgpt");
  await vi.waitFor(() => expect(flat(lastFrame())).toContain('connect "openai"'));
  expect(flat(lastFrame())).not.toContain("Unsupported vendor");
});
