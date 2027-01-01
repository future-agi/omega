import { afterEach, describe, expect, it, vi } from "vitest";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { ChatApp, IDLE_CTRL_C_EXIT_WINDOW_MS } from "./App.js";
import { WRITING_OVER_MS } from "./consent-gesture.js";
import { markYes, NO_MARKED, promptTakesEnter } from "./prompt-ready.test-helper.js";
import { KEY_ALONE_MS } from "./typing-pause.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus
} from "./types.js";

// A chat left mounted keeps its card on the screen, and the program has only one screen.
const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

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

const REMOTE_REQUEST: TuiApprovalRequest = {
  id: "ap-1",
  command: "rm -rf tmp",
  risk: "high",
  detail: "Delete generated output before rebuilding.",
  kind: "command",
  requestedAt: new Date(Date.now() - 8_000).toISOString(),
  allowedDecisions: ["once", "deny"]
};

const ESC = "\u001b";

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** A real timer tick — Ink needs one to parse a multi-byte arrow sequence and commit the new highlight. */
const settleKey = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
/** A key of the card counts once nothing has followed it. */
const alone = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, KEY_ALONE_MS + 100));

describe("ChatApp approval interaction", () => {
  it("keeps the request visible until acknowledgement and blocks a double submit", async () => {
    const acknowledgement = deferred<void>();
    const harness = approvalHarness(() => acknowledgement.promise);
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    // A double Enter still submits exactly once.
    await markYes(stdin, lastFrame);
    await promptTakesEnter();
    stdin.write("\r");
    stdin.write("\r");

    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(1));
    expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once..."));
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    acknowledgement.resolve();
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("retains a failed request with a visible retry and clears it after a successful retry", async () => {
    let attempt = 0;
    const harness = approvalHarness(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("HTTP 503 temporarily unavailable");
      }
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submission failed: HTTP 503 temporarily unavailable"));
    expect(lastFrame() ?? "").toContain("Choose again to retry.");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    await settleInkInput();

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("removes an externally resolved queued id without dismissing the active request", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={48} rows={20} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    const queued = lastFrame() ?? "";
    expect(queued).toContain("rm -rf tmp");
    const oneWaits = /1[\s│]+more[\s│]+question[\s│]+waits/u; // wherever the row wraps
    expect(queued).toMatch(oneWaits);
    expect(queued).not.toContain("pnpm publish");
    // There is no clock on a question, neither in words nor as the raw stamp.
    expect(queued).not.toMatch(/waiting \d/);
    expect(queued).not.toContain(REMOTE_REQUEST.requestedAt ?? "no-stamp");

    harness.resolveExternally("ap-2");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(oneWaits));
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("pnpm publish");

    harness.resolveExternally("missing-id");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    harness.resolveExternally("ap-1");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish"); // the one that was taken away does not come after it
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("Enter on the marked no is a no at once and reveals the next — never a grant, never two commands", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    await promptTakesEnter();
    expect(lastFrame() ?? "").toMatch(NO_MARKED);

    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    expect(lastFrame() ?? "").not.toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("more question");
    await alone();
    expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]);
    expect(lastFrame() ?? "").toContain("pnpm publish");
  });

  // ── F5 · WAIT FOR THE PERSON; AUTO-DENY ONLY WHEN THE SESSION SAYS IT IS UNATTENDED ───────────────
  it("an interactive card has no clock and no countdown, and is never auto-denied", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{}} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date(Date.now() - 300_000).toISOString() });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter(); // longer than a clock would need to appear
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toMatch(/waiting \d/);
    expect(lastFrame() ?? "").not.toContain("auto-deny");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("OMEGA_TUI_APPROVAL_TIMEOUT_MS opts an unattended session into the auto-deny", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "60" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "timed_out"), { timeout: 2000 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("auto-denied after timeout"));
  });

  // ── P0 · A DECISION THE CONTROLLER NEVER ACKNOWLEDGES MUST NOT TRAP THE KEYBOARD ─────────────────
  // Measured: a remote workspace whose POST stalled left the card reading "Submitting once..." with
  // EVERY key dead — Esc and Ctrl-C included — and resolveApproval had no timeout at all.
  it("Esc while a decision is stuck submitting hands the card back, and a second Esc denies", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    await markYes(stdin, lastFrame);
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once..."));
    await settleKey();

    stdin.write(ESC); // stop waiting
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("you stopped waiting"));
    expect(lastFrame() ?? "").toMatch(/Choose[\s║│]+again/u); // wherever the row wraps
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    await settleKey();

    stdin.write(ESC); // the card is answerable again: Esc denies
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(2);
  });

  it("an unacknowledged decision is released on its own after the submit timeout", async () => {
    let attempt = 0;
    const harness = approvalHarness(() => {
      attempt += 1;
      return attempt === 1 ? new Promise<void>(() => {}) : Promise.resolve();
    });
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} approvalSubmitTimeoutMs={80} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(ESC); // the controller never answers
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("was not acknowledged within"), { timeout: 2000 });
    await settleKey();
    stdin.write(ESC); // retry
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("Ctrl-C while a decision is stuck submitting stops the turn and dismisses the card", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {}));
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting deny..."));
    await settleKey();
    stdin.write("\u0003"); // Ctrl-C
    await vi.waitFor(() => expect(harness.interrupt).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Stopping the turn");
  });

  it("Ctrl-C at a card denies it and interrupts the turn — never a letter in the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(harness.interrupt).toHaveBeenCalledTimes(1));
    // The queued card belonged to the same turn: it is denied explicitly and dismissed, not revealed
    // and left to answer (and not left pending on the interrupt alone — see the idle case below).
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-2", "deny", "interrupted"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(2);
    expect(lastFrame() ?? "").toContain("Stopping the turn");
  });

  describe("Ctrl+S at a card does what it does without one", () => {
    const CTRL_S = "\u0013";
    const steered = (options: { readonly canSteer?: boolean; readonly resolve?: () => Promise<void> } = {}) => {
      const harness = approvalHarness(options.resolve ?? (() => Promise.resolve()));
      const steer = vi.fn((_text: string, _display?: string, _echoId?: string) => ({ registered: true, receipt: "↪ steering in" }));
      const controller = Object.assign(harness.controller, {
        steer,
        steerMember: vi.fn(),
        takePendingSteers: () => [],
        canSteerNow: () => options.canSteer ?? true,
      });
      const view = render(<ChatApp controller={controller} initialStatus={STATUS} columns={110} rows={44} />);
      const frame = (): string => view.lastFrame() ?? "";
      const open = async (before: string, ...cards: readonly TuiApprovalRequest[]): Promise<void> => {
        await vi.waitFor(() => expect(frame()).toContain("Ask anything"));
        harness.setBusy(true);
        if (before !== "") {
          view.stdin.write(before);
          await vi.waitFor(() => expect(frame()).toContain(before));
        }
        for (const card of cards) harness.emit(card);
        await vi.waitFor(() => expect(frame()).toContain("rm -rf tmp"));
        await promptTakesEnter();
      };
      return { ...harness, ...view, frame, steer, open };
    };

    it("sends the message that was begun before the card and answers the turn's questions with no, never those of a background task", async () => {
      const h = steered();
      await h.open("leave tmp alone", REMOTE_REQUEST,
        { ...REMOTE_REQUEST, id: "ap-lane", command: "pnpm publish", origin: "background lane bg-1 · Coder" },
        { ...REMOTE_REQUEST, id: "ap-beside", command: "pnpm publish", origin: "foreground", askedBy: { memberId: "m", task: "", lane: "bg-2" } },
        { ...REMOTE_REQUEST, id: "ap-3", command: "pnpm install", origin: "foreground" });
      h.stdin.write(CTRL_S);
      await vi.waitFor(() => expect(h.steer).toHaveBeenCalledOnce());
      expect(h.steer.mock.calls[0]!.slice(0, 2)).toEqual(["leave tmp alone", "leave tmp alone"]);
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"], ["ap-3", "deny"]]));
      await vi.waitFor(() => expect(h.frame()).toContain("pnpm publish")); // the next question that waits
      expect(h.frame()).toContain("approval denied (ctrl-s), 2 questions");
      expect(h.interrupt).not.toHaveBeenCalled();
    });

    it("sends the words that stand on the card, also when they alone would be a yes", async () => {
      const h = steered();
      await h.open("", REMOTE_REQUEST);
      h.stdin.write("yes");
      await settleKey();
      h.stdin.write(CTRL_S);
      await vi.waitFor(() => expect(h.steer).toHaveBeenCalledOnce());
      expect(h.steer.mock.calls[0]![0]).toBe("yes");
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]));
    });

    it("a message with a key in it waits for the yes to the key, and only then the card is answered", async () => {
      const h = steered();
      const words = `use ${["sk", "ant", "api03", "made0up1".repeat(6)].join("-")}`;
      await h.open("", REMOTE_REQUEST);
      h.stdin.write(words);
      await settleKey();
      h.stdin.write(CTRL_S);
      await vi.waitFor(() => expect(h.frame()).toMatch(/looks like a key[^]*Send it to the model/u));
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval).not.toHaveBeenCalled();
      await promptTakesEnter();
      for (let n = 0; n < 5 && !/❯ Send it/u.test(h.frame()); n += 1) {
        h.stdin.write("\u001b[B");
        await settleKey();
      }
      h.stdin.write("\r");
      await vi.waitFor(() => expect(h.steer).toHaveBeenCalledOnce());
      expect(h.steer.mock.calls[0]![0]).toBe(words);
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]));
    });

    it("a digit that was pressed just before does not answer any more", async () => {
      const h = steered();
      await h.open("", REMOTE_REQUEST);
      h.stdin.write("1");
      h.stdin.write(CTRL_S);
      await alone();
      expect(h.resolveApproval).not.toHaveBeenCalled();
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.frame()).toContain("rm -rf tmp");
    });

    it("with nothing written says so and leaves the card", async () => {
      const h = steered();
      await h.open("", REMOTE_REQUEST);
      h.stdin.write(CTRL_S);
      await vi.waitFor(() => expect(h.frame()).toMatch(/nothing to steer with/iu));
      expect(h.frame()).toContain("rm -rf tmp");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval).not.toHaveBeenCalled();
    });

    it("beside work that takes no message keeps the text as the next message and leaves the card", async () => {
      const h = steered({ canSteer: false });
      await h.open("then run the tests", REMOTE_REQUEST);
      h.stdin.write(CTRL_S);
      await settleKey();
      expect(h.frame()).toContain("rm -rf tmp");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval).not.toHaveBeenCalled();
      h.resolveExternally("ap-1");
      await vi.waitFor(() => expect(h.frame()).toContain("then run the tests"));
    });

    it("while an answer is on its way does nothing", async () => {
      const h = steered({ resolve: () => new Promise<void>(() => {}) });
      await h.open("", REMOTE_REQUEST);
      await markYes(h.stdin, h.lastFrame);
      await promptTakesEnter();
      h.stdin.write("\r");
      await vi.waitFor(() => expect(h.frame()).toContain("Submitting once"));
      h.stdin.write(CTRL_S);
      await settleKey();
      expect(h.frame()).toContain("Submitting once");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]);
    });

    it("in the opened whole request sends the text and answers with no", async () => {
      const h = steered();
      await h.open("stop", { ...REMOTE_REQUEST, detail: Array.from({ length: 60 }, (_, n) => `line ${n}`).join("\n") });
      h.stdin.write("\u000f");
      await settleKey();
      h.stdin.write(CTRL_S);
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]));
      expect(h.steer).toHaveBeenCalledOnce();
    });
  });

  // Review finding — with no turn busy (an idle slash command raised the cards) there is no interrupt
  // to deny the queued cards, so dismissing them left their requests pending with nobody able to answer,
  // and the transcript claimed a turn was being stopped when none was.
  it("Ctrl-C with no turn running denies every queued card itself and does not claim to stop a turn", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "interrupted"));
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-2", "deny", "interrupted"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    expect(lastFrame() ?? "").toContain("approval denied (ctrl-c)");
    expect(lastFrame() ?? "").not.toContain("Stopping the turn");
    expect(harness.interrupt).not.toHaveBeenCalled();
  });

  // A card that offers no deny, with no turn to stop, is refused on the card rather than dismissed. The
  // refusal must not latch the card: pressed twice, the same refusal copy used to leave every key dead.
  it("Ctrl-C at a card with no deny and no turn running is refused and leaves the card answerable", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit({ ...REMOTE_REQUEST, allowedDecisions: ["once"] });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("not supported"));
    // A second Ctrl-C inside the exit window leaves the chat from anywhere, so press again after it.
    await new Promise((resolve) => setTimeout(resolve, IDLE_CTRL_C_EXIT_WINDOW_MS + 100));
    stdin.write("\u0003");
    await settleKey();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    // Tiered default — the card opens on its only option, `once`, a highlight nobody moved, so Enter
    // grants it only once the card is ARMED (600 ms on screen). Wait that out, then answer.
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "deny");
    expect(harness.interrupt).not.toHaveBeenCalled();
  });
});

// ── F24 · ONE-KEYSTROKE ANSWERS, ONLY ONCE THE CARD IS ARMED ─────────────────────────────────────────
// Live persona simulation (gpt-6-luna playing developers): people pressed → repeatedly without Enter,
// typed "once", pressed Tab, and the card sat until timeout. Claude Code and Codex answer with one key.
// A digit decides only once the card has been on screen long enough that it cannot be the tail of a
// sentence the user was typing when it appeared (the shipped arming window is 600 ms).
describe("ChatApp approval one-key answers (F24/F20)", () => {
  it("'1' approves once after the arming window, with no Enter", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    // The choices stand there from the first frame, in words and without their keys; the digit works all the same.
    expect(lastFrame() ?? "").toMatch(/^ *(?:❯ )?Yes *$/mu);
    expect(lastFrame() ?? "").toMatch(NO_MARKED);
    await promptTakesEnter();
    expect(lastFrame() ?? "").not.toMatch(/1 once|esc deny/u);

    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the digit was a decision, not typing: the draft is still empty (its placeholder is showing)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  });

  it("a digit that lands right as the card appears is not used and says so; the next one answers", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));

    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("press 1 again"));
    await promptTakesEnter();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  });

  it("the end of a message that is being typed when the card comes stays in the message, with its digit and its Enter", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    const typing = async (text: string): Promise<void> => {
      for (const ch of text) {
        stdin.write(ch);
        await new Promise((resolve) => setTimeout(resolve, 90));
      }
    };
    await typing("then run");
    harness.emit(REMOTE_REQUEST);
    await typing(" step 1");
    await typing("\r1");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("❯ then run step 11  · back in the box after this"));
    // After a pause the card has the keys, but a digit alone can still belong to the message.
    await new Promise((resolve) => setTimeout(resolve, 900));
    stdin.write("1");
    await alone();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("You were typing, so nothing was chosen. Up or Down, then Enter.");
    // Three seconds after that it answers.
    await new Promise((resolve) => setTimeout(resolve, WRITING_OVER_MS));
    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("then run step 11"));
  }, 15_000);

  it("who types when the card comes reads how it is answered, by an Enter and by an arrow, and the words come back", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    const typing = async (text: string): Promise<void> => {
      for (const ch of text) {
        stdin.write(ch);
        await new Promise((resolve) => setTimeout(resolve, 90));
      }
    };
    const HOW = "You were typing, so nothing was chosen. Up or Down, then Enter.";
    await typing("and then");
    harness.emit(REMOTE_REQUEST);
    await typing(" the docs");
    await typing("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(HOW));
    expect(lastFrame() ?? "").toContain("❯ and then the docs  · back in the box after this");
    await new Promise((resolve) => setTimeout(resolve, 200));
    stdin.write(`${ESC}[A`);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(lastFrame() ?? "").toContain(HOW);
    expect(lastFrame() ?? "").not.toMatch(/your message is kept/u);
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    stdin.write(`${ESC}[A`);
    await new Promise((resolve) => setTimeout(resolve, 200));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯ and then the docs/u));
  }, 15_000);

  it("a held 1 answers one card: it is no text for the message and no answer to the next card", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    for (let held = 0; held < 10; held += 1) {
      await new Promise((resolve) => setTimeout(resolve, 33));
      stdin.write("1");
    }
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    for (let held = 0; held < 40; held += 1) {
      await new Promise((resolve) => setTimeout(resolve, 33));
      stdin.write("1");
    }
    await alone();
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("1 is held down");
    expect(lastFrame() ?? "").not.toContain("back in the box after this");
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  }, 15_000);

  it("a sentence at a card says no and goes to Omega at once", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    for (const ch of "ok do this instead") {
      stdin.write(ch);
      await settleInkInput();
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter: no, and Omega reads this"));
    stdin.write("\r");
    await vi.waitFor(() =>
      expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "deny", undefined, "ok do this instead"]]));
    expect(harness.submit.mock.calls).toEqual([["ok do this instead"]]);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("ok do this instead"));
  });

  // F24 review (major) — a bracketed PASTE of a lone digit is not a keystroke. The app turns bracketed
  // paste on (ESC[?2004h), so a terminal wraps a pasted `1` in markers, and Ink's parser hands the card
  // `[200~`, `1`, `[201~` as three events. Measured on a real PTY before the fix: the paste ran the
  // command once.
  it("a bracketed paste of '1' at an armed card approves nothing, and the '1' goes to the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(`${ESC}[200~`);
    await settleInkInput();
    stdin.write("1");
    await settleInkInput();
    stdin.write(`${ESC}[201~`);
    stdin.write("\r");
    await alone();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the pasted text is in the draft, so the empty-draft placeholder is not showing
    expect(lastFrame() ?? "").not.toContain("Ask anything");
  });

  // F20 — Esc after stray typing closes the card on the FIRST press; the typing stays in the draft.
  it("Esc after stray typing denies on the first press and the typed text survives in the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    for (const ch of "wait no") {
      stdin.write(ch);
      await settleInkInput();
    }
    await settleKey();

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("wait no");
  });

  // Esc and the next key in ONE read reach Ink as a single Alt+key event. The card ignores
  // every Alt chord, so this used to do nothing at all. The input guard splits it: Esc denies the
  // card, and the late key cannot answer the next card (its one-key shortcuts are not armed yet).
  it("Esc merged with `d` in one read denies the card, and the late `d` does not answer the next one", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(`${ESC}d`);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    await promptTakesEnter();
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("pnpm publish");
  });

  // ESC + `1` in one read is Option and 1 on a terminal that sends Option as Esc: no yes and no no.
  it("Esc merged with `1` is that Esc: over another window it brings the card the keys, and the 1 answers nothing", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    stdin.write("\u0010"); // Ctrl-P opens an overlay
    await new Promise((resolve) => setTimeout(resolve, 300));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, 1_300));

    stdin.write(`${ESC}1`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC); // the card is still answerable, and Esc still denies it
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  it("Esc merged with `1` while a deny is stuck submitting grants nothing", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(ESC); // deny, never acknowledged
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await settleKey();

    stdin.write(`${ESC}1`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
  });
});

function approvalHarness(
  resolve: (id: string, decision: TuiApprovalDecision) => void | Promise<void>
): {
  readonly controller: ChatTuiController;
  readonly resolveApproval: ReturnType<typeof vi.fn>;
  readonly interrupt: ReturnType<typeof vi.fn>;
  readonly submit: ReturnType<typeof vi.fn>;
  emit(request: TuiApprovalRequest): void;
  resolveExternally(id: string): void;
  setBusy(busy: boolean): void;
} {
  let handlers: TuiEventHandlers | undefined;
  const resolveApproval = vi.fn((id: string, decision: TuiApprovalDecision) => resolve(id, decision));
  const interrupt = vi.fn();
  const submit = vi.fn();
  const controller: ChatTuiController = {
    start(nextHandlers) {
      handlers = nextHandlers;
      handlers.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit,
    interrupt,
    resolveApproval,
    stop() {
      handlers = undefined;
    }
  };
  return {
    controller,
    resolveApproval,
    interrupt,
    submit,
    emit(request) {
      handlers?.onApproval(request);
    },
    resolveExternally(id) {
      handlers?.onApprovalResolved?.(id);
    },
    setBusy(busy) {
      handlers?.onStatus({ busy, statusLabel: busy ? "working" : "ready" });
    }
  };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}

// ── TIERED DEFAULT, END TO END THROUGH THE APP ─────────────────────────────────────────────────────
// Release persona simulation: users pressed Enter on an edit card meaning "approve" and the card
// denied it (TUI-TOOL-002). An edit the gate placed inside the workspace now opens on `once`.
describe("ChatApp tiered approval default", () => {
  const EDIT_REQUEST: TuiApprovalRequest = {
    id: "ap-edit",
    command: "edit dedupe.js",
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-return [...arr];\n+return [...new Set(arr)];",
    allowedDecisions: ["deny", "once"],
    workspaceContained: true,
    // The live controller stamps its own gate's cards; the harness plays that controller.
    fromLocalGate: true
  };

  it("Enter on an armed edit card approves it once", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(EDIT_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-edit", "once"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  it("Enter on an armed edit card RELAYED from a remote agent denies it — only the local gate's cards open on once", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    const { fromLocalGate: _local, ...relayed } = EDIT_REQUEST;
    harness.emit({ ...relayed, id: "ap-remote-edit" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-remote-edit", "deny"));
    await alone();
    expect(harness.resolveApproval.mock.calls).toEqual([["ap-remote-edit", "deny"]]);
  });

  it("Enter on an armed high-risk command card denies it", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await alone();
    expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]);
  });

  // Esc and Enter that arrive together.
  for (const [name, esc] of [["bare Esc", ESC], ["Kitty Esc", "\u001b[27u"]] as const) {
    it(`${name} then Enter at a card denies that card and never approves the one behind it`, async () => {
      const harness = approvalHarness(() => Promise.resolve());
      const { lastFrame, stdin } = render(
        <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
      harness.emit(EDIT_REQUEST);
      harness.emit({ ...EDIT_REQUEST, id: "ap-next", command: "edit second.js" });
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
      await promptTakesEnter();
      stdin.write(esc);
      await settleInkInput();
      stdin.write("\r");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("second.js"));
      stdin.write("\r");
      await settleKey();
      expect(harness.resolveApproval.mock.calls).toEqual([["ap-edit", "deny"]]);
    });

    it(`${name} on a draft, then a card, then Enter: nothing is approved`, async () => {
      const harness = approvalHarness(() => Promise.resolve());
      const { lastFrame, stdin } = render(
        <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
      for (const ch of "draft") stdin.write(ch);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("draft"));
      stdin.write(esc);
      await settleInkInput();
      harness.emit(EDIT_REQUEST);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
      stdin.write("\r");
      await settleKey();
      expect(harness.resolveApproval).not.toHaveBeenCalled();
    });
  }

  it("yes and Enter at an edit card is yes, and nothing of it is left in the message", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
    harness.emit(EDIT_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await promptTakesEnter();
    for (const ch of "yes") {
      stdin.write(ch);
      await settleKey();
    }
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Enter: yes, this one time"));
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-edit", "once"]]));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Ask anything"));
  });
});

// The card opens on `once` for an edit in the workspace.
describe("ChatApp approval, and which keys answer it", () => {
  const EDIT_REQUEST: TuiApprovalRequest = {
    id: "ap-1",
    command: "edit notes.md",
    risk: "high",
    factor: "file_edit",
    kind: "file_edit",
    detail: "@@ -1,1 +1,1 @@\n-old\n+new",
    allowedDecisions: ["deny", "once"],
    workspaceContained: true,
    fromLocalGate: true
  };
  const open = async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const view = render(<ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />);
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("Ask anything"));
    return { harness, ...view };
  };
  const shown = (lastFrame: () => string | undefined) =>
    vi.waitFor(() => expect(lastFrame() ?? "").toContain("Omega wants to change notes.md"));

  it("an Enter held down since before the card grants nothing until it is let go", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    const held = setInterval(() => stdin.write("\r"), 33);
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      harness.emit(EDIT_REQUEST);
      await shown(lastFrame);
      await promptTakesEnter();
      expect(harness.resolveApproval).not.toHaveBeenCalled();
    } finally {
      clearInterval(held);
    }
    expect(lastFrame() ?? "").toContain("Enter is held down or came too fast: let go");
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    unmount();
  }, 15_000);

  it("an Enter behind the one that sent the message takes no yes while the card is new, and the next one does", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    for (const ch of "fix it") {
      stdin.write(ch);
      await settleKey();
    }
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.submit.mock.calls.flat()).toContain("fix it"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    harness.emit(EDIT_REQUEST);
    await shown(lastFrame);
    await new Promise((resolve) => setTimeout(resolve, 250)); // second tap within 500ms of the message Enter
    stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame()).toMatch(/Wait a moment, then press Enter once|too early/u);
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    unmount();
  }, 15_000);

  it("an Enter in the same read as an Esc is the Esc: the card is denied", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    harness.emit(EDIT_REQUEST);
    await shown(lastFrame);
    await promptTakesEnter();
    stdin.write(`${ESC}\r`);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(1));
    expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny");
    unmount();
  });

  it("a key pressed while the program stood still counts: the person saw the card all the while", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    harness.emit(EDIT_REQUEST);
    await shown(lastFrame);
    await settleKey();
    const until = Date.now() + 900;
    while (Date.now() < until); // the card is on screen and no key is read
    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]));
    unmount();
  });

  it("but not when a message was being typed as the card came", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    for (const ch of "then run step") {
      stdin.write(ch);
      await settleKey();
    }
    harness.emit(EDIT_REQUEST);
    await shown(lastFrame);
    const until = Date.now() + 900;
    while (Date.now() < until);
    stdin.write(" 1\r");
    await alone();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("then run step 1"));
    unmount();
  });
});
