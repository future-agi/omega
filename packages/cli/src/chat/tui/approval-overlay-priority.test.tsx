import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp } from "./App.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import { markYes, NO_MARKED, promptTakesEnter } from "./prompt-ready.test-helper.js";
import { QUESTION_OVER_WINDOW_MS } from "./consent-gesture.js";
import { MOUSE_DISABLE, MOUSE_ENABLE } from "./mouse.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiModelOption,
  TuiStatus
} from "./types.js";

/**
 * P1 — an approval raised while another overlay is open used to rank BELOW nine of them in the render
 * chain (palette, wizard, model/session picker, process panel, configurator, auth, api-key, mcp-secret),
 * so it was never mounted and the turn blocked invisibly. These tests pin where it goes now.
 */

const STATUS: TuiStatus = {
  model: "workspace",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const REQUEST: TuiApprovalRequest = {
  id: "ap-1",
  command: "rm -rf tmp",
  risk: "high",
  requestedAt: new Date().toISOString()
};

/** The first row of the card for {@link REQUEST}. */
const ASKED = "Omega wants to run rm -rf tmp";

const ESC = "\u001b";
const UP = `${ESC}[A`;
const CTRL_C = "\u0003";
const CTRL_P = "\u0010";
const CTRL_T = "\u0014";

const settleKey = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A small catalog so `/model` opens its vendor list, whose footer offers 1-9 quick picks. */
const MODELS: readonly TuiModelOption[] = [
  { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect" },
  { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false, via: "none" },
  { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: false, via: "none" }
];

function harness(options: { readonly models?: readonly TuiModelOption[] } = {}): {
  readonly controller: ChatTuiController;
  readonly resolveApproval: ReturnType<typeof vi.fn>;
  readonly interrupt: ReturnType<typeof vi.fn>;
  readonly cancelBackgroundTask: ReturnType<typeof vi.fn>;
  readonly stored: Array<{ name: string; value: string }>;
  emit(request: TuiApprovalRequest): void;
  setBusy(busy: boolean): void;
} {
  let handlers: TuiEventHandlers | undefined;
  const stored: Array<{ name: string; value: string }> = [];
  const resolveApproval = vi.fn((_id: string, _decision: TuiApprovalDecision) => Promise.resolve());
  const interrupt = vi.fn();
  const cancelBackgroundTask = vi.fn();
  const controller: ChatTuiController = {
    start(next) {
      handlers = next;
      if (options.models !== undefined) { handlers.onModelOptions(options.models); }
      handlers.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit() {},
    interrupt,
    resolveApproval,
    listProcesses: () => [{ id: "bg-1", kind: "background-task", label: "long build", status: "running" }],
    cancelBackgroundTask,
    storeMcpSecret(name: string, value: string) {
      stored.push({ name, value });
    },
    stop() {
      handlers = undefined;
    }
  };
  return {
    controller,
    resolveApproval,
    interrupt,
    cancelBackgroundTask,
    stored,
    emit(request) {
      handlers?.onApproval(request);
    },
    setBusy(busy) {
      handlers?.onStatus({ busy, statusLabel: busy ? "working" : "ready" });
    }
  };
}

async function submitSlashLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleKey();
  // Esc closes the slash panel the line opened (every panel's footer ends "· esc" / "· esc dismiss").
  // With no panel on screen nothing owns the key, and an idle Esc clears the draft like any other
  // (flow-slash-discovery), so it is pressed only over a panel. The panel paints a frame after the text.
  const panel = /(?:· esc(?: dismiss)?|Esc back)[\s─…╯│]*$/mu;
  if (panel.test(lastFrame() ?? "")) {
    stdin.write(ESC); // dismiss the slash menu
  }
  // The Enter waits until the Esc is taken: right behind it, on a busy machine, the two are Alt+Enter, a new line.
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(panel));
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

describe("approval overlay priority", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("an approval raised while the command palette is open preempts it and is answerable", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    const palette = lastFrame() ?? "";

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain(ASKED);
    expect(palette).not.toContain("rm -rf tmp");
  });

  // The keys on their way were aimed at the window underneath: ↑⏎ in a list must not walk the card
  // from "No" up to a yes. The card takes keys only after a longer moment, and says so.
  it("↑⏎ meant for the palette answers nothing", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(UP);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("too early, this had only just opened"));
    await settleKey();
    stdin.write("\r");
    await sleep(QUESTION_OVER_WINDOW_MS);
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toMatch(NO_MARKED);
    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
  });

  it("who goes on with two keys in turn is told to rest, and an arrow and Enter behind that rest answer", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    for (let turn = 0; turn < 7; turn += 1) {
      stdin.write(turn % 2 === 0 ? `${ESC}[B` : "\r");
      await sleep(500);
    }
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("That was too fast. Wait a second, then Up or Down, then Enter.");
    await sleep(1_000);
    stdin.write(UP);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ Yes"));
    await sleep(400);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
  }, 15_000);

  it("↑⏎ meant for /manage answers nothing", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/manage");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What do you want to look at?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(UP);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("too early, this had only just opened"));
    await settleKey();
    stdin.write("\r");
    await sleep(QUESTION_OVER_WINDOW_MS);
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toMatch(NO_MARKED);
    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
  });

  it("an approval over the plain composer takes keys sooner (up to Yes, then Enter)", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
  });

  // Review finding — the /ps panel's App-level key handler stayed live under the card that took over
  // from it, so the `c` of a sentence typed at the card (and Ctrl-C, which Ink delivers as `c`) killed
  // the selected background task. Measured before the fix: 4 cancels for "check" + Ctrl-C.
  it("typing and Ctrl-C at a card over the process panel never cancel the selected process; the panel returns", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long build"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    for (const ch of "check") {
      stdin.write(ch);
      await settleKey();
    }
    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(h.interrupt).toHaveBeenCalledTimes(1));
    expect(h.cancelBackgroundTask).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("cancelled background task");
    // The panel was never closed underneath: it is back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("long build");
  });

  // PTY flow f0007: a person who had read the card over /ps for two minutes pressed Esc, and that Esc was not used.
  it("an approval over /ps that has stood for its moment takes the FIRST Esc; the panel returns after", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/ps");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("long build"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain(ASKED);
    expect(lastFrame() ?? "").toMatch(NO_MARKED);
    await sleep(QUESTION_OVER_WINDOW_MS + 200);

    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(lastFrame() ?? "").not.toContain("too early");
    expect(h.cancelBackgroundTask).not.toHaveBeenCalled();
    // The panel underneath was never closed: it comes back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("long build");
  }, 15_000);

  // The model and session pickers take 1-9 as quick picks. A `2` for such a list that lands as the card comes, or while
  // the person still presses keys for the list, must not become a session grant; once the card has stood for its moment, it counts.
  it("a digit for the /model picker answers no card that came over it; a digit at the card that has stood there does", async () => {
    const h = harness({ models: MODELS });
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/model");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
    expect(lastFrame() ?? "").toContain("Opus 4.8");

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await sleep(QUESTION_OVER_WINDOW_MS / 2);
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("press 1 again"));
    await sleep(QUESTION_OVER_WINDOW_MS + 200);
    expect(h.resolveApproval).not.toHaveBeenCalled();

    stdin.write("1");
    await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    // The picker underneath was never touched: it is back once the card is gone.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Choose a model"));
  }, 15_000);

  // Ctrl-C is "deny + stop", the safe direction whatever it was aimed at, so it never waits.
  it("Ctrl-C as the first key on a preempting card denies it and stops the turn", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(CTRL_C);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    expect(h.interrupt).toHaveBeenCalledTimes(1);
  });

  it("Esc after typing at a preempting card denies on the FIRST press and keeps the typing", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    for (const ch of "hold on") {
      stdin.write(ch);
      await settleKey();
    }

    await sleep(QUESTION_OVER_WINDOW_MS);
    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(h.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the palette underneath comes back; closing it shows the typing waiting in the draft
    await settleKey();
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("hold on"));
  });

  it("only the first card of a takeover waits longer; the next card takes the arrows and Enter as meant", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_P);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("What should we do?"));
    h.setBusy(true);
    h.emit(REQUEST);
    h.emit({ ...REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await sleep(QUESTION_OVER_WINDOW_MS + 200);
    stdin.write(ESC); // deny the first card
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    await sleep(QUESTION_OVER_WINDOW_MS / 2);

    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-2", "once"));
  });

  // A SECRET prompt keeps the keyboard: preempting it would route the rest of the key into the card's
  // stray-text path — the composer draft, and the next model turn. The approval is a banner instead.
  it("an approval waiting behind the masked secret prompt is a banner and never receives the secret", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    await submitSlashLine(stdin, lastFrame, "/mcp key NOTION_TOKEN");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Paste the value of NOTION_TOKEN"));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega is blocked — an approval is waiting: rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Paste the value of NOTION_TOKEN");

    stdin.write("sk-secret-9");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("•"));
    stdin.write("\r"); // save the secret: it goes to the store, not anywhere else
    await vi.waitFor(() => expect(h.stored).toEqual([{ name: "NOTION_TOKEN", value: "sk-secret-9" }]));

    // The overlay closed; the card now owns the keys, and nothing of the secret reached it or the draft.
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ASKED));
    expect(lastFrame() ?? "").not.toContain("sk-secret-9");
    expect(lastFrame() ?? "").not.toContain("Omega is blocked");
    expect(h.resolveApproval).not.toHaveBeenCalled();
  });

  // The setup wizard keeps its step state only while mounted, so a card does not take over from it: it
  // waits behind a banner, and is answerable once the wizard is finished or dismissed.
  it("an approval raised during the setup wizard is a banner above it, then the card once the wizard closes", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(
      <ChatApp controller={h.controller} initialStatus={STATUS} onboarding columns={110} rows={30} detectReusableLogins={() => []} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/setup|model/iu));
    const wizard = lastFrame() ?? "";

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega is blocked — an approval is waiting: rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain(ASKED);
    expect(wizard).not.toContain("rm -rf tmp");
    await settleKey();

    stdin.write(ESC); // the wizard's key: it closes the wizard, it does not answer the card
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(ASKED));
    expect(lastFrame() ?? "").not.toContain("Omega is blocked");
    expect(h.resolveApproval).not.toHaveBeenCalled();
  });

  // flow-pager-approval-race (f0023.1) — the card replaced the Ctrl-T pager while the person was reading
  // it. Their pager keys reached the card: `q` went into the hidden draft (and later to the model), and
  // because that counted as "typing at the card", the Esc meant to close the pager DENIED the command
  // (F20). Keys typed for the pager must never become draft text or a decision.
  it("pager keys at a card that replaced the transcript pager never type into the draft or decide", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_T);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/transcript · \d+ entr/u));

    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("q"); // meant to close the pager
    await sleep(250);
    expect(lastFrame() ?? "").toContain("q closed the transcript under this card");
    stdin.write(ESC); // also meant for the pager
    await sleep(250);
    stdin.write("q"); // "close the pager that reappears"
    await sleep(400);
    stdin.write("\r"); // aimed at the composer: it decides nothing here
    await sleep(300);
    expect(h.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    // Now the person answers the card deliberately: up to "Yes", Enter.
    await sleep(QUESTION_OVER_WINDOW_MS);
    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(h.resolveApproval).toHaveBeenCalledTimes(1);
    // The pager's q closed the pager underneath; the composer is back, and nothing was typed into it.
    h.setBusy(false);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    expect(lastFrame() ?? "").not.toMatch(/❯ q\b/u);
  });

  it("a card that replaced the pager still takes a deny: Esc well after the last pager key denies", async () => {
    const h = harness();
    const { lastFrame, stdin } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
    stdin.write(CTRL_T);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/transcript · \d+ entr/u));
    h.setBusy(true);
    h.emit(REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    stdin.write("j"); // a pager scroll key
    await settleKey();
    expect(h.resolveApproval).not.toHaveBeenCalled();
    await sleep(QUESTION_OVER_WINDOW_MS + 300);
    stdin.write(ESC);
    await vi.waitFor(() => expect(h.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
  }, 15_000);

  // P2 — mouse reporting stayed on under a preempting card, so wheel reports reached it as text
  // (`[<65;10;5M`) and landed in the draft. The pointer is released while the card is shown.
  it("turns terminal mouse reporting off while an approval covers the transcript pager", async () => {
    const stdout = process.stdout as NodeJS.WriteStream & { isTTY?: boolean };
    const wasTty = stdout.isTTY;
    const writes: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    stdout.isTTY = true;
    // No descriptor: the TTY-channel disable falls back to the spied stdout.write, never the runner's terminal.
    const originalFd = Object.getOwnPropertyDescriptor(process.stdout, "fd");
    Object.defineProperty(process.stdout, "fd", { value: undefined, configurable: true });
    try {
      const h = harness();
      const { lastFrame, stdin, unmount } = render(<ChatApp controller={h.controller} initialStatus={STATUS} columns={110} rows={30} />);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("What should we do?"));
      stdin.write(CTRL_T);
      await vi.waitFor(() => expect(writes).toContain(MOUSE_ENABLE));
      const beforeCard = writes.filter((w) => w === MOUSE_DISABLE).length;

      h.setBusy(true);
      h.emit(REQUEST);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
      await vi.waitFor(() => expect(writes.filter((w) => w === MOUSE_DISABLE).length).toBe(beforeCard + 1));
      unmount();
    } finally {
      stdout.isTTY = wasTty;
      if (originalFd !== undefined) Object.defineProperty(process.stdout, "fd", originalFd);
      else delete (process.stdout as { fd?: number }).fd;
    }
  });
});
