import { describe, expect, it, vi } from "vitest";
import { render } from "ink-testing-library";
import { ChatApp, IDLE_CTRL_C_EXIT_WINDOW_MS } from "./App.js";
import { promptTakesEnter } from "./prompt-ready.test-helper.js";
import type {
  ChatTuiController,
  TuiApprovalDecision,
  TuiApprovalRequest,
  TuiEventHandlers,
  TuiStatus
} from "./types.js";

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

/** An Enter that waited while the card was drawn answers nothing, so a person's Enter comes a moment later. */
const settleInkInput = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));
/** A real timer tick — Ink needs one to parse a multi-byte arrow sequence and commit the new highlight. */
const settleKey = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

describe("ChatApp approval interaction", () => {
  it("keeps the request visible until acknowledgement and blocks a double submit", async () => {
    const acknowledgement = deferred<void>();
    const harness = approvalHarness(() => acknowledgement.promise);
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    // T4 — the decision gesture is a navigation gesture plus Enter; a bare `o` no longer decides,
    // because an approval that lands mid-sentence must not be answered by the user's prose, and the
    // overlay OPENS on `deny` so that an unread Enter cannot approve. Walk to "once" first. T4b — the
    // menu now runs least-permissive first (`deny · once`) and every key clamps, so that walk is ↓,
    // not ↑. The property under test is unchanged: a DOUBLE gesture still submits exactly once.
    stdin.write(`${ESC}[B`); // ↓ — deny → once
    await settleKey();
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r"); // T4 — Enter confirms the highlighted option; bare letters no longer decide
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submission failed: HTTP 503 temporarily unavailable"));
    expect(lastFrame() ?? "").toContain("Choose again to retry.");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    await settleInkInput();

    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("removes an externally resolved queued id without dismissing the active request", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={48} rows={20} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    const queued = lastFrame() ?? "";
    expect(queued).toContain("rm -rf tmp");
    expect(queued).toContain("next waits");
    expect(queued).not.toContain("pnpm publish");
    expect(queued).toMatch(/waiting \d+s/);
    expect(queued).not.toContain(REMOTE_REQUEST.requestedAt ?? "no-stamp");

    harness.resolveExternally("ap-2");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("1 of 2"));
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("pnpm publish");

    harness.resolveExternally("missing-id");
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
    harness.resolveExternally("ap-1");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("a bare Enter denies the visible card and then reveals the next — never a grant, never two commands", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    expect(lastFrame() ?? "").not.toContain("pnpm publish");
    await settleInkInput();

    stdin.write("\r"); // T4 — overlay opens on deny; unread Enter is the recoverable outcome
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    expect(lastFrame() ?? "").not.toContain("rm -rf tmp");
    expect(lastFrame() ?? "").not.toContain("1 of 2");
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  // ── F5 · WAIT FOR THE PERSON; AUTO-DENY ONLY WHEN THE SESSION SAYS IT IS UNATTENDED ───────────────
  it("an interactive card has no countdown and is never auto-denied", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{}} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date(Date.now() - 300_000).toISOString() });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
    expect(lastFrame() ?? "").toContain("waiting 5m");
    expect(lastFrame() ?? "").not.toContain("auto-deny");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
  });

  it("OMEGA_TUI_APPROVAL_TIMEOUT_MS opts an unattended session into the auto-deny", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} env={{ OMEGA_TUI_APPROVAL_TIMEOUT_MS: "60" }} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit({ ...REMOTE_REQUEST, requestedAt: new Date().toISOString() });
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny", "timed_out"), { timeout: 2000 });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("auto-denied after timeout"));
  });

  // ── P0 · A DECISION THE CONTROLLER NEVER ACKNOWLEDGES MUST NOT TRAP THE KEYBOARD ─────────────────
  // Measured: a remote workspace whose POST stalled left the card reading "Submitting once..." with
  // EVERY key dead — Esc and Ctrl-C included — and resolveApproval had no timeout at all.
  it("Backspaces in one read edit the text kept at the card, and the message box gets the result", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();
    stdin.write("fix the testsXYZ");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("fix the testsXYZ"));
    stdin.write("\u007f\u007f\u007f");
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("testsX"));
    expect(lastFrame() ?? "").toContain("fix the tests");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("› fix the tests");
    expect(lastFrame() ?? "").not.toContain("testsX");
  });

  it.each([
    ["the character typed after it", 1, (payload: string) => `see ${payload}`],
    ["the whole paste", 2, () => "see"],
  ])("Backspace behind a collapsed paste takes %s, and the message says so when it is sent", async (_what, presses, sent) => {
    const payload = Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n");
    const token = "[pasted 40 lines — sent in full]";
    const harness = approvalHarness(() => Promise.resolve());
    const submit = vi.fn();
    const { lastFrame, stdin } = render(
      <ChatApp controller={{ ...harness.controller, submit }} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("see ");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("› see"));
    stdin.write(`${ESC}[200~${payload}${ESC}[201~`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(token));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();
    stdin.write("x");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`${token}x`));
    stdin.write("\u007f".repeat(presses));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain(`${token}x`));
    if (presses === 2) expect(lastFrame() ?? "").not.toContain("[pasted");
    else expect(lastFrame() ?? "").toContain(token);
    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    await settleInkInput();
    stdin.write("\r");
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(String(submit.mock.calls[0]?.[0]).trimEnd()).toBe(sent(payload));
  });

  it("Esc while a decision is stuck submitting hands the card back, and a second Esc denies", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(`${ESC}[B`); // deny → once
    await settleKey();
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once..."));
    await settleKey();

    stdin.write(ESC); // stop waiting
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("you stopped waiting"));
    expect(lastFrame() ?? "").toMatch(/Choose[\s║]+again/u); // wherever the row wraps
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r"); // deny (the card opens on deny) — the controller never answers
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("was not acknowledged within"), { timeout: 2000 });
    await settleKey();
    stdin.write("\r"); // retry
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
  });

  it("Ctrl-C while a decision is stuck submitting stops the turn and dismisses the card", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {}));
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleInkInput();

    stdin.write("\r");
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(true);
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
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

  describe("Ctrl-S at a card does what it does without one", () => {
    const steered = (options: { readonly canSteer?: boolean; readonly resolve?: () => Promise<void> } = {}) => {
      const harness = approvalHarness(options.resolve ?? (() => Promise.resolve()));
      const steer = vi.fn((_text: string) => ({ registered: true, receipt: "↪ steering in" }));
      const view = render(
        <ChatApp
          controller={Object.assign(harness.controller, {
            steer,
            steerMember: vi.fn(),
            takePendingSteers: () => [],
            canSteerNow: () => options.canSteer ?? true,
          })}
          initialStatus={STATUS}
          columns={110}
          rows={40}
        />
      );
      const open = async (...cards: TuiApprovalRequest[]): Promise<void> => {
        await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
        harness.setBusy(true);
        for (const card of cards) harness.emit(card);
        await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("rm -rf tmp"));
        await settleInkInput();
      };
      return { ...harness, ...view, steer, open };
    };
    const lane: TuiApprovalRequest = { ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish", origin: "background lane bg-1 · Coder", backgroundTask: "bg-1" };

    it("sends the kept text to the turn and denies the turn's cards, never another task's, and approves nothing", async () => {
      const h = steered();
      await h.open(REMOTE_REQUEST, lane, { ...REMOTE_REQUEST, id: "ap-3", command: "pnpm install" });
      h.stdin.write("leave tmp alone");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("leave tmp alone"));
      h.stdin.write("\u0013");

      await vi.waitFor(() => expect(h.steer).toHaveBeenCalledExactlyOnceWith("leave tmp alone", "leave tmp alone"));
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"], ["ap-3", "deny"]]));
      await vi.waitFor(() => expect(h.lastFrame() ?? "").not.toContain("rm -rf tmp"));
      expect(h.lastFrame() ?? "").toContain("approval denied (ctrl-s) — nothing ran");
      expect(h.lastFrame() ?? "").toContain("pnpm publish");
      expect(h.lastFrame() ?? "").not.toContain("kept for your message");
      expect(h.interrupt).not.toHaveBeenCalled();
    });

    it("with nothing typed says so and leaves the card", async () => {
      const h = steered();
      await h.open(REMOTE_REQUEST);
      h.stdin.write("\u0013");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("nothing to steer with"));
      expect(h.lastFrame() ?? "").toContain("rm -rf tmp");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval).not.toHaveBeenCalled();
    });

    it("beside work that takes no message queues the text and leaves the card", async () => {
      const h = steered({ canSteer: false });
      await h.open(REMOTE_REQUEST);
      h.stdin.write("then run the tests");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("then run the tests"));
      h.stdin.write("\u0013");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("queued as your next turn"));
      expect(h.lastFrame() ?? "").toContain("rm -rf tmp");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval).not.toHaveBeenCalled();
    });

    it("while an approval is on its way does nothing, so it never says that a step was denied which may run", async () => {
      const h = steered({ resolve: () => new Promise<void>(() => {}) });
      await h.open(REMOTE_REQUEST);
      await new Promise((resolve) => setTimeout(resolve, 700)); // the card's keys count once it could be read
      h.stdin.write("1");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("Submitting once"));
      h.stdin.write("\u0013");
      await settleKey();
      expect(h.lastFrame() ?? "").toContain("Submitting once");
      expect(h.lastFrame() ?? "").not.toContain("approval denied");
      expect(h.steer).not.toHaveBeenCalled();
      expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "once"]]);
    });

    it("in the whole-request view of a card sends the text and denies the card", async () => {
      const h = steered();
      const detail = Array.from({ length: 60 }, (_, n) => `line ${n}`).join("\n");
      await h.open({ ...REMOTE_REQUEST, detail });
      h.stdin.write("stop");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("kept for your message"));
      h.stdin.write("\u000f");
      await vi.waitFor(() => expect(h.lastFrame() ?? "").toContain("back to the choice"));
      h.stdin.write("\u0013");
      await vi.waitFor(() => expect(h.resolveApproval.mock.calls).toEqual([["ap-1", "deny"]]));
      expect(h.steer).toHaveBeenCalledOnce();
    });
  });

  it.each([
    ["turn", {}],
    ["background task", { origin: "background lane bg-1 · Coder", backgroundTask: "bg-1" }],
  ])("Ctrl-C while an approval is on its way stops the %s and does not say that nothing ran", async (what, lane) => {
    const harness = approvalHarness(() => new Promise<void>(() => {}));
    const { stdin, lastFrame } = render(
      <ChatApp controller={Object.assign(harness.controller, { cancelBackgroundTask: vi.fn() })} initialStatus={STATUS} columns={110} rows={40} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(true);
    harness.emit({ ...REMOTE_REQUEST, ...lane });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, 700)); // the card's keys count once it could be read
    stdin.write("1");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Submitting once"));
    stdin.write("\u0003");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain(`the step may have started. Stopping the ${what}.`));
    expect(lastFrame() ?? "").not.toContain("nothing ran");
  });

  it.each([true, false])("Ctrl-C at a background task's card stops that task and nothing else (a turn runs beside it: %s)", async (busy) => {
    const cancelBackgroundTask = vi.fn();
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={Object.assign(harness.controller, { cancelBackgroundTask })} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.setBusy(busy);
    harness.emit({ ...REMOTE_REQUEST, origin: "background lane bg-1 · Coder", backgroundTask: "bg-1" });
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
    // The key line may wrap inside the card.
    expect((lastFrame() ?? "").replace(/[\s║]+/g, " ")).toContain("ctrl-c deny + stop the task");
    await settleInkInput();

    stdin.write("\u0003");
    await vi.waitFor(() => expect(cancelBackgroundTask).toHaveBeenCalledExactlyOnceWith("bg-1"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    expect(lastFrame() ?? "").toContain("Stopping the background task");
    // The other card is not this task's: it stays, and the turn goes on.
    expect(lastFrame() ?? "").toContain("pnpm publish");
    expect(harness.interrupt).not.toHaveBeenCalled();
    expect(harness.resolveApproval.mock.calls).toEqual([["ap-1", "deny", "interrupted"]]);
  });

  // Review finding — with no turn busy (an idle slash command raised the cards) there is no interrupt
  // to deny the queued cards, so dismissing them left their requests pending with nobody able to answer,
  // and the transcript claimed a turn was being stopped when none was.
  it("Ctrl-C with no turn running denies every queued card itself and does not claim to stop a turn", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 of 2"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    // esc deny is active immediately; digit shortcut hints (`1 once`) appear only once the arming window has elapsed
    expect(lastFrame() ?? "").toContain("esc deny");
    await promptTakesEnter();
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("1 once"));

    stdin.write("1");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the digit was a decision, not typing: the draft is still empty (its placeholder is showing)
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
  });

  it("a digit that lands right as the card appears is the user's text, not a decision", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write("1"); // inside the arming window: the tail of "run step 1", say
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    // …and once stray text has arrived the digits are off for this card, even after the window
    await promptTakesEnter();
    stdin.write("1");
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("11"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();

    stdin.write(`${ESC}[200~`);
    await settleInkInput();
    stdin.write("1");
    await settleInkInput();
    stdin.write(`${ESC}[201~`);
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("rm -rf tmp"));
    // the pasted text is in the draft, so the empty-draft placeholder is not showing
    expect(lastFrame() ?? "").not.toContain("type a task");
  });

  // F20 — Esc after stray typing closes the card on the FIRST press; the typing stays in the draft.
  it("Esc after stray typing denies on the first press and the typed text survives in the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    harness.emit({ ...REMOTE_REQUEST, id: "ap-2", command: "pnpm publish" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await settleKey();

    stdin.write(`${ESC}d`);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("pnpm publish"));
    await promptTakesEnter();
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
    expect(lastFrame() ?? "").toContain("pnpm publish");
  });

  // The held key of that split must never decide a card. An overlay was open when a high-risk card
  // arrived, so the card took the keys behind an arrival barrier. ESC + `1` in one read: the Esc is
  // spent handing the card the keys, and the held `1` then reached the armed card and granted "once".
  // A consent surface now reads the held key as the Alt+1 it arrived as: stray text, never consent.
  it("Esc merged with `1` over an arrival barrier hands the card the keys and grants nothing", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    stdin.write("\u0010"); // Ctrl-P opens an overlay
    await new Promise((resolve) => setTimeout(resolve, 300));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await new Promise((resolve) => setTimeout(resolve, 900));

    stdin.write(`${ESC}1`);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("rm -rf tmp");

    stdin.write(ESC); // the card is still answerable, and Esc still denies it
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).toHaveBeenCalledTimes(1);
  });

  // The same hole through a stuck submit: the card's deny was never acknowledged, the Esc of ESC + `1`
  // stops waiting and hands the card back armed, and the held `1` must not turn that deny into a grant.
  it("Esc merged with `1` while a deny is stuck submitting hands the card back and grants nothing", async () => {
    const harness = approvalHarness(() => new Promise<void>(() => {})); // never settles
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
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
    expect(lastFrame() ?? "").toContain("you stopped waiting"); // the Esc acted: the card is answerable again
    expect(lastFrame() ?? "").toContain("rm -rf tmp");
  });
});

function approvalHarness(
  resolve: (id: string, decision: TuiApprovalDecision) => void | Promise<void>
): {
  readonly controller: ChatTuiController;
  readonly resolveApproval: ReturnType<typeof vi.fn>;
  readonly interrupt: ReturnType<typeof vi.fn>;
  emit(request: TuiApprovalRequest): void;
  resolveExternally(id: string): void;
  setBusy(busy: boolean): void;
} {
  let handlers: TuiEventHandlers | undefined;
  const resolveApproval = vi.fn((id: string, decision: TuiApprovalDecision) => resolve(id, decision));
  const interrupt = vi.fn();
  const controller: ChatTuiController = {
    start(nextHandlers) {
      handlers = nextHandlers;
      handlers.onStatus({ busy: false, statusLabel: "ready" });
    },
    submit() {},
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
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
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    const { fromLocalGate: _local, ...relayed } = EDIT_REQUEST;
    harness.emit({ ...relayed, id: "ap-remote-edit" });
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-remote-edit", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-remote-edit", "once");
  });

  it("Enter on an armed high-risk command card denies it", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(REMOTE_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("rm -rf tmp"));
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "deny"));
    expect(harness.resolveApproval).not.toHaveBeenCalledWith("ap-1", "once");
  });

  // Esc and Enter that arrive together.
  for (const [name, esc] of [["bare Esc", ESC], ["Kitty Esc", "\u001b[27u"]] as const) {
    it(`${name} then Enter at a card denies that card and never approves the one behind it`, async () => {
      const harness = approvalHarness(() => Promise.resolve());
      const { lastFrame, stdin } = render(
        <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
      );
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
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
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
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

  it("typing at an edit card, then Enter, still decides nothing — the sentence goes back to the draft", async () => {
    const harness = approvalHarness(() => Promise.resolve());
    const { lastFrame, stdin } = render(
      <ChatApp controller={harness.controller} initialStatus={STATUS} columns={110} rows={30} />
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    harness.emit(EDIT_REQUEST);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("dedupe.js"));
    await promptTakesEnter();
    for (const ch of "yes") {
      stdin.write(ch);
      await settleKey();
    }
    stdin.write("\r");
    await settleKey();
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    stdin.write(ESC);
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-edit", "deny"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("yes"));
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
    await vi.waitFor(() => expect(view.lastFrame() ?? "").toContain("type a task"));
    return { harness, ...view };
  };
  const shown = (lastFrame: () => string | undefined) =>
    vi.waitFor(() => expect(lastFrame() ?? "").toContain("edit notes.md"));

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
    await promptTakesEnter();
    stdin.write("\r");
    await vi.waitFor(() => expect(harness.resolveApproval).toHaveBeenCalledWith("ap-1", "once"));
    unmount();
  });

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

  it("keys that waited while the app was busy grant nothing", async () => {
    const { harness, stdin, lastFrame, unmount } = await open();
    harness.emit(EDIT_REQUEST);
    await shown(lastFrame);
    const until = Date.now() + 900;
    while (Date.now() < until); // the card is on screen and no key is read
    stdin.write("\r");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("this card just opened"));
    expect(harness.resolveApproval).not.toHaveBeenCalled();
    unmount();
  });
});
